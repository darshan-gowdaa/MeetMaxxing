"""
WebSocket + REST endpoint for live transcript ingestion from Chrome extension.
Handles both text chunks and base64 audio chunks (transcribed via Gemini multimodal).
"""

import asyncio
import base64
import json
import uuid

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from loguru import logger
from pydantic import BaseModel

from ..agents.orchestrator import AgentTrigger, dispatch
from ..core.auth import get_current_user, get_user_from_token
from ..core.database import (
    get_meeting_record,
    get_supabase_admin,
    require_scoped_meeting,
)
from ..core.redis_client import is_memory_fallback
from ..services.transcript import (
    checkpoint_transcript_to_db,
    create_meeting_record,
    get_active_meeting,
    ingest_chunk,
)

router = APIRouter(prefix="/ingest", tags=["transcript"])

# Application-level WebSocket close code for unauthenticated connections.
# 4401 sits in the 4000-4999 app range (RFC 6455 reserves 1000-4999) and is a
# widely-used convention for "unauthorized".
WS_CLOSE_UNAUTHORIZED = 4401
WS_PROTOCOL_NAME = "meetmaxxing"

# Active WebSocket connections: meeting_id → set of WebSocket connections
_active_connections: dict[str, set[WebSocket]] = {}


class TranscriptChunk(BaseModel):
    meeting_id: str
    speaker: str
    text: str
    timestamp_ms: int = 0
    platform: str = "google_meet"


class StartMeetingRequest(BaseModel):
    title: str = "Untitled Meeting"
    attendees: list[str] = []
    meet_code: str | None = None
    google_meet_link: str | None = None


def _require_scoped_meeting(meeting_id: str, org_id: str, user_id: str = "") -> dict:
    """Delegate to shared org-scoped meeting verification."""
    return require_scoped_meeting(meeting_id, org_id, user_id, create_if_missing=True)


@router.get("/realtime/{meeting_id}")
@router.post("/realtime/{meeting_id}")
async def get_realtime_insights(
    meeting_id: str,
    force: bool = True,
    user: dict = Depends(get_current_user),
):
    """On-demand generation of suggestions, next question, and late-join recap."""
    _require_scoped_meeting(meeting_id, user["org_id"], user["user_id"])
    logger.info(
        "[MeetMaxxing REST] [ON-DEMAND] On-demand realtime insights requested for meeting {} (force={})...",
        meeting_id,
        force,
    )
    result = await dispatch(
        AgentTrigger.REALTIME_TICK,
        {
            "meeting_id": meeting_id,
            "force": force,
            "user_id": user["user_id"],
            "context": {"org_id": user["org_id"], "user_id": user["user_id"]},
        },
    )
    return result


@router.get("/late-recap/{meeting_id}")
async def get_late_recap(
    meeting_id: str,
    force: bool = False,
    user: dict = Depends(get_current_user),
):
    """Generates an executive late join recap."""
    _require_scoped_meeting(meeting_id, user["org_id"], user["user_id"])
    logger.info(
        "[MeetMaxxing REST] [RECAP] Late join recap requested for {}", meeting_id
    )
    result = await dispatch(
        AgentTrigger.LATE_JOIN_RECAP,
        {
            "meeting_id": meeting_id,
            "force": force,
            "user_id": user["user_id"],
            "org_id": user["org_id"],
        },
    )
    return result


@router.get("/active")
async def get_active_meeting_endpoint(
    meet_code: str = "",
    user: dict = Depends(get_current_user),
):
    """Return active meeting for this user/org, optionally filtered by Meet code."""
    record = await get_active_meeting(
        org_id=user["org_id"],
        user_id=user["user_id"],
        meet_code=meet_code,
    )
    if not record:
        return {"meeting": None}
    return {
        "meeting": {
            "id": record.get("id"),
            "title": record.get("title"),
            "google_meet_link": record.get("google_meet_link"),
            "start_at": record.get("start_at"),
            "status": record.get("status"),
        }
    }


@router.post("/start")
async def start_meeting(
    req: StartMeetingRequest,
    user: dict = Depends(get_current_user),
):
    """Create a new meeting record and return meeting_id for the extension."""
    meet_code = req.meet_code or req.google_meet_link or ""
    record = await create_meeting_record(
        org_id=user["org_id"],
        user_id=user["user_id"],
        title=req.title,
        attendees=req.attendees,
        google_meet_link=meet_code,
    )
    return {"meeting_id": record.get("id"), "status": "active"}


async def _broadcast_chunk(meeting_id: str, chunk: dict) -> None:
    """Broadcast chunk payload to connected sockets and prune dead connections."""
    conns = _active_connections.get(meeting_id)
    if not conns:
        return
    dead = []
    for ws in list(conns):
        try:
            await ws.send_json({"type": "live_caption_chunk", "chunk": chunk})
        except Exception:
            dead.append(ws)
    for ws in dead:
        conns.discard(ws)
    if not conns:
        _active_connections.pop(meeting_id, None)


@router.post("/transcript")
async def ingest_transcript_chunk(
    chunk: TranscriptChunk,
    user: dict = Depends(get_current_user),
):
    """REST fallback for transcript ingestion (used if WebSocket unavailable)."""
    _require_scoped_meeting(
        chunk.meeting_id, user.get("org_id", ""), user.get("user_id", "")
    )
    logger.debug(
        "[MeetMaxxing REST Ingest] [AUDIO] {}: <audio chunk received>", chunk.speaker
    )
    result = await ingest_chunk(chunk.model_dump(), org_id=user.get("org_id"))
    if result.get("text"):
        await _broadcast_chunk(chunk.meeting_id, result)
    return {"status": "ingested", "chunk_id": result.get("id")}


class AudioChunkRequest(BaseModel):
    meeting_id: str
    audio_base64: str
    mime_type: str = "audio/webm"


@router.post("/audio")
async def ingest_audio_chunk(
    req: AudioChunkRequest,
    user: dict = Depends(get_current_user),
):
    """
    Receive a base64-encoded audio chunk from the Chrome extension tab capture.
    Transcribe using Gemini multimodal, store transcript, return copilot update.
    """
    _require_scoped_meeting(
        req.meeting_id, user.get("org_id", ""), user.get("user_id", "")
    )
    from google import genai
    from google.genai import types as genai_types

    from ..core.config import settings

    transcript_text = ""
    try:
        audio_bytes = base64.b64decode(req.audio_base64)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid base64 audio data")

    try:
        client = genai.Client(api_key=settings.GEMINI_API_KEY)
        # generate_content is synchronous — offload so it doesn't block the event loop.
        response = await asyncio.to_thread(
            client.models.generate_content,
            model=settings.GEMINI_FLASH_MODEL,
            contents=[
                genai_types.Part.from_bytes(data=audio_bytes, mime_type=req.mime_type),
                "Transcribe this meeting audio exactly as spoken. Return only the raw transcript text with speaker labels if distinguishable (format: 'Speaker: text'). No commentary.",
            ],
        )
        transcript_text = response.text.strip() if response.text else ""
    except Exception as e:
        err_msg = str(e)
        logger.warning(
            "[MeetMaxxing Audio Ingest] [WARN] Gemini audio transcription failed ({}). Checking Groq fallback...",
            e,
        )
        groq_key = getattr(settings, "GROQ_API_KEY", "")
        if groq_key and groq_key.strip():
            try:
                import httpx

                ext = "webm" if "webm" in req.mime_type else "wav"
                files = {"file": (f"chunk.{ext}", audio_bytes, req.mime_type)}
                data = {
                    "model": "whisper-large-v3",
                    "prompt": "Meeting conversation transcription:",
                }
                async with httpx.AsyncClient(timeout=15.0) as http_client:
                    res = await http_client.post(
                        "https://api.groq.com/openai/v1/audio/transcriptions",
                        headers={"Authorization": f"Bearer {groq_key.strip()}"},
                        files=files,
                        data=data,
                    )
                    if res.status_code == 200:
                        transcript_text = res.json().get("text", "").strip()
                        logger.info(
                            "[MeetMaxxing Audio Ingest] [SUCCESS] Groq Whisper fallback succeeded! Transcribed {} chars.",
                            len(transcript_text),
                        )
                    else:
                        logger.error(
                            "[MeetMaxxing Audio Ingest] [ERROR] Groq Whisper error: {}",
                            res.status_code,
                        )
            except Exception as groq_err:
                logger.error(
                    "[MeetMaxxing Audio Ingest] [ERROR] Groq Whisper exception: {}",
                    groq_err,
                )
        if not transcript_text:
            return {
                "status": "skipped",
                "reason": err_msg or "Transcription failed",
                "copilot_update": None,
            }

    if not transcript_text:
        return {"status": "empty", "copilot_update": None}

    logger.debug(
        "[MeetMaxxing Audio Ingest] [TRANSCRIBED] Transcribed audio ({} chars)",
        len(transcript_text),
    )

    # Store each line as a transcript chunk
    for line in transcript_text.splitlines():
        line = line.strip()
        if not line:
            continue
        # Parse "Speaker: text" format
        if ": " in line:
            speaker, text = line.split(": ", 1)
        else:
            speaker, text = "Participant", line
        chunk_data = {
            "meeting_id": req.meeting_id,
            "speaker": speaker.strip(),
            "text": text.strip(),
            "timestamp_ms": 0,
            "platform": "google_meet",
        }
        clean_chunk = await ingest_chunk(chunk_data, org_id=user.get("org_id"))
        if clean_chunk.get("text"):
            await _broadcast_chunk(req.meeting_id, clean_chunk)

    return {
        "status": "transcribed",
        "transcript": transcript_text,
        "copilot_update": None,
    }


@router.websocket("/ws/{meeting_id}")
async def transcript_websocket(websocket: WebSocket, meeting_id: str):
    """
    WebSocket endpoint for live transcript streaming from extension.
    Client sends: JSON transcript chunks
    Server receives live audio/text chunks and broadcasts to connected clients.
    AI insights run ON DEMAND when explicitly requested via button click.

    Authentication: the extension authenticates by sending the Supabase JWT as
    a `?token=` query param (browsers cannot set an Authorization header on
    WebSocket upgrades). As a fallback for clients that cannot append query
    params, the token may also be supplied in a `Sec-WebSocket-Protocol`
    subprotocol slot. Unauthenticated connections are rejected with a clean
    close (code 4401) before `accept()`.
    """
    token = websocket.query_params.get("token")

    # Fallback: token carried as a second `Sec-WebSocket-Protocol` subprotocol.
    # Format negotiated by the client: "meetmaxxing, <token>".
    if not token:
        requested = websocket.headers.get("sec-websocket-protocol") or ""
        for part in requested.split(","):
            part = part.strip()
            if part and part != WS_PROTOCOL_NAME:
                token = part
                break

    try:
        user = await get_user_from_token(token or "")
        _require_scoped_meeting(meeting_id, user["org_id"], user["user_id"])
    except HTTPException:
        logger.warning(
            "[MeetMaxxing WS] [AUTH] Rejected unauthorized or unauthenticated connection for meeting {}",
            meeting_id,
        )
        await websocket.close(code=WS_CLOSE_UNAUTHORIZED, reason="Unauthorized")
        return

    # Echo the harmless protocol name back (never the token) if the client
    # requested the subprotocol handshake, so the upgrade succeeds cleanly.
    requested_protocols = (websocket.headers.get("sec-websocket-protocol") or "").split(
        ","
    )
    if any(p.strip() == WS_PROTOCOL_NAME for p in requested_protocols):
        await websocket.accept(subprotocol=WS_PROTOCOL_NAME)
    else:
        await websocket.accept()
    logger.info(
        "[MeetMaxxing WS] [CONNECT] Client connected for meeting {} (user={})",
        meeting_id,
        user["user_id"],
    )

    # Register connection
    if meeting_id not in _active_connections:
        _active_connections[meeting_id] = set()
    _active_connections[meeting_id].add(websocket)

    try:
        while True:
            try:
                data = await websocket.receive_text()
            except KeyError:
                await websocket.send_json({"error": "text frame required"})
                continue
            try:
                raw = json.loads(data)
            except (json.JSONDecodeError, TypeError):
                await websocket.send_json({"error": "invalid JSON format"})
                continue
            if not isinstance(raw, dict):
                await websocket.send_json({"error": "JSON object required"})
                continue
            if raw.get("type") == "ping":
                await websocket.send_json({"type": "pong"})
                continue

            raw["meeting_id"] = meeting_id
            logger.debug(
                "[MeetMaxxing WS Ingest] [MSG] {}: <text chunk received>",
                raw.get("speaker", "Speaker"),
            )

            async def broadcast_ai_chunk(ai_chunk):
                await _broadcast_chunk(meeting_id, ai_chunk)

            clean_chunk = await ingest_chunk(
                raw, on_ai_chunk_ready=broadcast_ai_chunk, org_id=user.get("org_id")
            )

            # Acknowledge receipt
            await websocket.send_json({"type": "ack", "chunk_id": str(uuid.uuid4())})

    except WebSocketDisconnect:
        pass
    finally:
        _active_connections.get(meeting_id, set()).discard(websocket)
        if not _active_connections.get(meeting_id):
            _active_connections.pop(meeting_id, None)
        if is_memory_fallback():
            try:
                await checkpoint_transcript_to_db(
                    meeting_id, org_id=user.get("org_id"), force=True
                )
            except Exception:
                pass
