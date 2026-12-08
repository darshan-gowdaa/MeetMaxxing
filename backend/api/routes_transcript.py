"""WebSocket + REST endpoints for live transcript and audio ingestion."""

import asyncio
import base64
import json
import uuid

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from loguru import logger
from pydantic import BaseModel

from ..agents.orchestrator import AgentTrigger, dispatch
from ..core.auth import get_current_user, get_user_from_token
from ..core.config import settings
from ..core.database import require_scoped_meeting
from ..core.redis_client import is_memory_fallback
from ..services.transcript import (
    checkpoint_transcript_to_db,
    create_meeting_record,
    get_active_meeting,
    ingest_chunk,
)

router = APIRouter(prefix="/ingest", tags=["transcript"])

WS_CLOSE_UNAUTHORIZED = 4401
WS_PROTOCOL_NAME = "meetmaxxing"


class ConnectionManager:
    """Manages active per-meeting WebSocket connections and chunk broadcasts."""

    def __init__(self) -> None:
        self.connections: dict[str, set[WebSocket]] = {}

    def add(self, meeting_id: str, websocket: WebSocket) -> None:
        self.connections.setdefault(meeting_id, set()).add(websocket)

    def discard(self, meeting_id: str, websocket: WebSocket) -> None:
        conns = self.connections.get(meeting_id)
        if not conns:
            return
        conns.discard(websocket)
        if not conns:
            self.connections.pop(meeting_id, None)

    async def broadcast(self, meeting_id: str, chunk: dict) -> None:
        conns = self.connections.get(meeting_id)
        if not conns:
            return
        dead = []
        for ws in list(conns):
            try:
                await ws.send_json({"type": "live_caption_chunk", "chunk": chunk})
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.discard(meeting_id, ws)


_manager = ConnectionManager()
# Preserved alias for backwards compatibility with existing callers/tests.
_active_connections = _manager.connections


async def _broadcast_chunk(meeting_id: str, chunk: dict) -> None:
    await _manager.broadcast(meeting_id, chunk)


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


class AudioChunkRequest(BaseModel):
    meeting_id: str
    audio_base64: str
    mime_type: str = "audio/webm"


class AudioTranscriptionService:
    """Encapsulates Gemini multimodal + relay + Groq Whisper fallback transcription."""

    @staticmethod
    async def transcribe(audio_bytes: bytes, mime_type: str) -> tuple[str, str]:
        import base64
        from google import genai
        from google.genai import types as genai_types
        from ..services.api_keys_adapters import call_gemini_via_relay

        prompt = "Transcribe this meeting audio exactly as spoken. Return only the raw transcript text with speaker labels if distinguishable (format: 'Speaker: text'). No commentary."
        err_msg = ""
        from ..core.byok import resolve_provider_models
        from ..services.api_keys_adapters import (
            extract_gemini_text,
            is_google_direct_blocked,
            mark_google_direct_blocked,
        )

        active_model = (
            (settings.GEMINI_FLASH_MODEL or "").strip().removeprefix("models/")
        )
        if not active_model and settings.GEMINI_API_KEY:
            discovered_gemini = await resolve_provider_models(
                "google", settings.GEMINI_API_KEY
            )
            active_model = next(
                (m for m in discovered_gemini if "flash" in m.lower()), ""
            ) or (discovered_gemini[0] if discovered_gemini else "")

        if active_model and settings.GEMINI_API_KEY:
            relay_payload = {
                "contents": [
                    {
                        "role": "user",
                        "parts": [
                            {
                                "inlineData": {
                                    "mimeType": mime_type,
                                    "data": base64.b64encode(audio_bytes).decode(),
                                }
                            },
                            {"text": prompt},
                        ],
                    }
                ]
            }
            if is_google_direct_blocked():
                relay_res = await call_gemini_via_relay(
                    f"models/{active_model}:generateContent",
                    settings.GEMINI_API_KEY,
                    method="POST",
                    json_body=relay_payload,
                    timeout=15.0,
                )
                if relay_res is not None and relay_res.status_code == 200:
                    text = extract_gemini_text(relay_res.json())
                    if text:
                        return text, ""
            else:
                try:
                    client = genai.Client(api_key=settings.GEMINI_API_KEY)
                    response = await asyncio.to_thread(
                        client.models.generate_content,
                        model=active_model,
                        contents=[
                            genai_types.Part.from_bytes(
                                data=audio_bytes, mime_type=mime_type
                            ),
                            prompt,
                        ],
                    )
                    text = response.text.strip() if response.text else ""
                    if text:
                        return text, ""
                except Exception as exc:
                    err_msg = str(exc)
                    low = err_msg.lower()
                    if (
                        "location is not supported" in low
                        or "failed_precondition" in low
                    ):
                        mark_google_direct_blocked()
                        relay_res = await call_gemini_via_relay(
                            f"models/{active_model}:generateContent",
                            settings.GEMINI_API_KEY,
                            method="POST",
                            json_body=relay_payload,
                            timeout=15.0,
                        )
                        if relay_res is not None and relay_res.status_code == 200:
                            text = extract_gemini_text(relay_res.json())
                            if text:
                                return text, ""
                    logger.warning(
                        "[MeetMaxxing Audio Ingest] [WARN] Gemini audio transcription failed ({}). Checking Groq fallback...",
                        exc,
                    )

        groq_key = (getattr(settings, "GROQ_API_KEY", "") or "").strip()
        if groq_key:
            try:
                import httpx

                ext = "webm" if "webm" in mime_type else "wav"
                async with httpx.AsyncClient(timeout=15.0) as http_client:
                    models_res = await http_client.get(
                        "https://api.groq.com/openai/v1/models",
                        headers={"Authorization": f"Bearer {groq_key}"},
                        timeout=4.0,
                    )
                    whisper_model = ""
                    if models_res.status_code == 200:
                        whisper_ids = [
                            m.get("id", "")
                            for m in (models_res.json().get("data") or [])
                            if isinstance(m, dict)
                            and m.get("active") is not False
                            and "whisper" in str(m.get("id", "")).lower()
                        ]
                        whisper_model = next(
                            (w for w in whisper_ids if "turbo" in w), ""
                        ) or (whisper_ids[0] if whisper_ids else "")
                    if whisper_model:
                        res = await http_client.post(
                            "https://api.groq.com/openai/v1/audio/transcriptions",
                            headers={"Authorization": f"Bearer {groq_key}"},
                            files={"file": (f"chunk.{ext}", audio_bytes, mime_type)},
                            data={
                                "model": whisper_model,
                                "prompt": "Meeting conversation transcription:",
                            },
                        )
                        if res.status_code == 200:
                            text = res.json().get("text", "").strip()
                            logger.info(
                                "[MeetMaxxing Audio Ingest] [SUCCESS] Groq Whisper fallback succeeded! Transcribed {} chars.",
                                len(text),
                            )
                            return text, ""
                        logger.error(
                            "[MeetMaxxing Audio Ingest] [ERROR] Groq Whisper error: {}",
                            res.status_code,
                        )
            except Exception as groq_err:
                logger.error(
                    "[MeetMaxxing Audio Ingest] [ERROR] Groq Whisper exception: {}",
                    groq_err,
                )
        return "", err_msg


class TranscriptWebSocketSession:
    """Authenticates and streams live transcript messages for a single WebSocket client."""

    def __init__(self, websocket: WebSocket, meeting_id: str) -> None:
        self.ws = websocket
        self.meeting_id = meeting_id
        self.user: dict = {}

    def _extract_token(self) -> str:
        token = self.ws.query_params.get("token") or ""
        if token:
            return token
        requested = self.ws.headers.get("sec-websocket-protocol") or ""
        for part in requested.split(","):
            cleaned = part.strip()
            if cleaned and cleaned != WS_PROTOCOL_NAME:
                return cleaned
        return ""

    async def authenticate_and_accept(self) -> bool:
        token = self._extract_token()
        try:
            self.user = await get_user_from_token(token)
            _require_scoped_meeting(
                self.meeting_id, self.user["org_id"], self.user["user_id"]
            )
        except HTTPException:
            logger.warning(
                "[MeetMaxxing WS] [AUTH] Rejected unauthorized or unauthenticated connection for meeting {}",
                self.meeting_id,
            )
            await self.ws.close(code=WS_CLOSE_UNAUTHORIZED, reason="Unauthorized")
            return False
        except Exception as exc:
            logger.error(
                "[MeetMaxxing WS] [INIT] Failed meeting setup for {}: {}",
                self.meeting_id,
                exc,
            )
            await self.ws.close(code=1011, reason="Meeting setup failed")
            return False

        protocols = (self.ws.headers.get("sec-websocket-protocol") or "").split(",")
        if any(p.strip() == WS_PROTOCOL_NAME for p in protocols):
            await self.ws.accept(subprotocol=WS_PROTOCOL_NAME)
        else:
            await self.ws.accept()
        logger.info(
            "[MeetMaxxing WS] [CONNECT] Client connected for meeting {} (user={})",
            self.meeting_id,
            self.user["user_id"],
        )
        return True

    async def run(self) -> None:
        if not await self.authenticate_and_accept():
            return
        _manager.add(self.meeting_id, self.ws)
        try:
            while True:
                try:
                    data = await self.ws.receive_text()
                except KeyError:
                    await self.ws.send_json({"error": "Invalid message format"})
                    continue
                try:
                    raw = json.loads(data)
                except (json.JSONDecodeError, TypeError):
                    await self.ws.send_json({"error": "Invalid message format"})
                    continue
                if not isinstance(raw, dict):
                    await self.ws.send_json({"error": "Invalid message format"})
                    continue
                if raw.get("type") == "ping":
                    await self.ws.send_json({"type": "pong"})
                    continue

                raw["meeting_id"] = self.meeting_id
                logger.debug(
                    "[MeetMaxxing WS Ingest] [MSG] {}: <text chunk received>",
                    raw.get("speaker", "Speaker"),
                )

                async def broadcast_ai_chunk(ai_chunk):
                    await _manager.broadcast(self.meeting_id, ai_chunk)

                await ingest_chunk(
                    raw,
                    on_ai_chunk_ready=broadcast_ai_chunk,
                    org_id=self.user.get("org_id"),
                )
                await self.ws.send_json({"type": "ack", "chunk_id": str(uuid.uuid4())})
        except WebSocketDisconnect:
            pass
        finally:
            _manager.discard(self.meeting_id, self.ws)
            if is_memory_fallback():
                try:
                    await checkpoint_transcript_to_db(
                        self.meeting_id, org_id=self.user.get("org_id"), force=True
                    )
                except Exception:
                    pass


def _require_scoped_meeting(meeting_id: str, org_id: str, user_id: str = "") -> dict:
    """Delegate to shared org-scoped meeting verification."""
    return require_scoped_meeting(meeting_id, org_id, user_id, create_if_missing=True)


@router.get("/realtime/{meeting_id}")
@router.post("/realtime/{meeting_id}")
async def get_realtime_insights(
    meeting_id: str, force: bool = True, user: dict = Depends(get_current_user)
):
    """On-demand generation of suggestions, next question, and late-join recap."""
    _require_scoped_meeting(meeting_id, user["org_id"], user["user_id"])
    return await dispatch(
        AgentTrigger.REALTIME_TICK,
        {
            "meeting_id": meeting_id,
            "force": force,
            "user_id": user["user_id"],
            "context": {"org_id": user["org_id"], "user_id": user["user_id"]},
        },
    )


@router.get("/late-recap/{meeting_id}")
async def get_late_recap(
    meeting_id: str, force: bool = False, user: dict = Depends(get_current_user)
):
    """Generates an executive late join recap."""
    _require_scoped_meeting(meeting_id, user["org_id"], user["user_id"])
    return await dispatch(
        AgentTrigger.LATE_JOIN_RECAP,
        {
            "meeting_id": meeting_id,
            "force": force,
            "user_id": user["user_id"],
            "org_id": user["org_id"],
        },
    )


@router.get("/active")
async def get_active_meeting_endpoint(
    meet_code: str = "", user: dict = Depends(get_current_user)
):
    """Return active meeting for this user/org, optionally filtered by Meet code."""
    record = await get_active_meeting(
        org_id=user["org_id"], user_id=user["user_id"], meet_code=meet_code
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
    req: StartMeetingRequest, user: dict = Depends(get_current_user)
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


@router.post("/transcript")
async def ingest_transcript_chunk(
    chunk: TranscriptChunk, user: dict = Depends(get_current_user)
):
    """REST fallback for transcript ingestion (used if WebSocket unavailable)."""
    _require_scoped_meeting(
        chunk.meeting_id, user.get("org_id", ""), user.get("user_id", "")
    )
    result = await ingest_chunk(chunk.model_dump(), org_id=user.get("org_id"))
    if result.get("text"):
        await _manager.broadcast(chunk.meeting_id, result)
    return {"status": "ingested", "chunk_id": result.get("id")}


@router.post("/audio")
async def ingest_audio_chunk(
    req: AudioChunkRequest, user: dict = Depends(get_current_user)
):
    """Transcribe base64 audio via Gemini multimodal with Groq Whisper fallback."""
    _require_scoped_meeting(
        req.meeting_id, user.get("org_id", ""), user.get("user_id", "")
    )
    try:
        audio_bytes = base64.b64decode(req.audio_base64)
    except Exception:
        raise HTTPException(status_code=400, detail="Could not read audio clip.")

    transcript_text, err_msg = await AudioTranscriptionService.transcribe(
        audio_bytes, req.mime_type
    )
    if not transcript_text:
        return (
            {
                "status": "skipped",
                "reason": "Audio transcription is temporarily unavailable.",
                "copilot_update": None,
            }
            if err_msg
            else {"status": "empty", "copilot_update": None}
        )

    for line in transcript_text.splitlines():
        cleaned = line.strip()
        if not cleaned:
            continue
        speaker, text = (
            cleaned.split(": ", 1) if ": " in cleaned else ("Participant", cleaned)
        )
        chunk_data = {
            "meeting_id": req.meeting_id,
            "speaker": speaker.strip(),
            "text": text.strip(),
            "timestamp_ms": 0,
            "platform": "google_meet",
        }
        clean_chunk = await ingest_chunk(chunk_data, org_id=user.get("org_id"))
        if clean_chunk.get("text"):
            await _manager.broadcast(req.meeting_id, clean_chunk)

    return {
        "status": "transcribed",
        "transcript": transcript_text,
        "copilot_update": None,
    }


@router.websocket("/ws/{meeting_id}")
async def transcript_websocket(websocket: WebSocket, meeting_id: str):
    """WebSocket endpoint for live transcript streaming from extension."""
    await TranscriptWebSocketSession(websocket, meeting_id).run()
