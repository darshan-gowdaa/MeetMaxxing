"""
Transcript ingestion service — normalizes extension caption data
into a consistent speaker-tagged, timestamped format.
"""

import uuid
from datetime import UTC, datetime

from ..core.database import get_supabase_admin
from ..core.redis_client import append_transcript_chunk
from ..core.utils import generate_meeting_title, is_valid_uuid


def _safe_int(val, default: int = 0) -> int:
    try:
        return int(val if val is not None else default)
    except (TypeError, ValueError):
        return default


def normalize_chunk(raw: dict) -> dict:
    """
    Normalize raw caption data from Chrome extension into
    consistent transcript chunk format.
    """
    raw_speaker = raw.get("speaker")
    speaker = (
        str(raw_speaker).strip() if raw_speaker is not None else ""
    ) or "Unknown Speaker"
    raw_text = raw.get("text") or raw.get("utterance") or raw.get("raw_text") or ""
    return {
        "id": str(uuid.uuid4()),
        "speaker": speaker,
        "text": str(raw_text).strip(),
        "timestamp_ms": max(0, _safe_int(raw.get("timestamp_ms"), 0)),
        "meeting_id": raw.get("meeting_id") or "",
        "platform": raw.get("platform") or "google_meet",
        "ingested_at": datetime.now(UTC).isoformat(),
    }


async def ingest_chunk(
    raw_chunk: dict, on_ai_chunk_ready=None, org_id: str | None = None
) -> dict:
    """Normalize and store a single transcript chunk to Redis."""
    chunk = normalize_chunk(raw_chunk)
    if chunk["meeting_id"] and chunk["text"]:
        chunk["source"] = "dom"
        await append_transcript_chunk(chunk["meeting_id"], chunk, org_id=org_id)

        if on_ai_chunk_ready:
            import asyncio

            if asyncio.iscoroutinefunction(on_ai_chunk_ready):
                await on_ai_chunk_ready(chunk)
            else:
                on_ai_chunk_ready(chunk)

    return chunk


async def persist_transcript_to_db(
    meeting_id: str, utterances: list[dict], org_id: str | None = None
) -> None:
    """Persist full transcript to Supabase after meeting ends."""
    import asyncio
    from ..core.database import get_meeting_record

    supabase = get_supabase_admin()
    target_uuid = meeting_id
    if not is_valid_uuid(meeting_id):
        record = await asyncio.to_thread(
            lambda: get_meeting_record(supabase, meeting_id, org_id)
        )
        if record and record.get("id"):
            target_uuid = record["id"]
        else:
            return

    def _update():
        q = (
            supabase.table("meetings")
            .update(
                {
                    "transcript_data": utterances,
                    "end_at": datetime.now(UTC).isoformat(),
                }
            )
            .eq("id", target_uuid)
        )
        if org_id:
            q = q.eq("org_id", org_id)
        return q.execute()

    await asyncio.to_thread(_update)


async def create_meeting_record(
    org_id: str,
    user_id: str,
    title: str,
    attendees: list[str],
    google_meet_link: str = "",
) -> dict:
    """Create a meeting record in Supabase and return it."""
    import asyncio
    from ..core.redis_client import set_meeting_alias

    final_title = generate_meeting_title(title, google_meet_link)
    clean_code = (
        google_meet_link.strip().replace("https://meet.google.com/", "").strip("/")
    )

    meeting_id = str(uuid.uuid4())
    supabase = get_supabase_admin()

    insert_data = {
        "id": meeting_id,
        "org_id": org_id,
        "user_id": user_id,
        "title": final_title,
        "attendees": attendees,
        "start_at": datetime.now(UTC).isoformat(),
        "status": "active",
    }
    if clean_code:
        insert_data["google_meet_link"] = clean_code

    try:
        result = await asyncio.to_thread(
            lambda: supabase.table("meetings").insert(insert_data).execute()
        )
    except Exception as e:
        if "google_meet_link" in str(e):
            insert_data.pop("google_meet_link", None)
            result = await asyncio.to_thread(
                lambda: supabase.table("meetings").insert(insert_data).execute()
            )
        else:
            raise

    if clean_code:
        await set_meeting_alias(meeting_id, clean_code, org_id=org_id)

    return result.data[0] if result.data else {}
