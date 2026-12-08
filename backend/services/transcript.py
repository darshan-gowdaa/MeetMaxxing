"""
Transcript ingestion service — normalizes extension caption data
into a consistent speaker-tagged, timestamped format.
"""

import asyncio
from datetime import UTC, datetime
import time
import uuid

from ..core.database import get_meeting_record, get_supabase_admin
from ..core.redis_client import (
    append_transcript_chunk,
    get_full_transcript,
    is_memory_fallback,
)
from ..core.utils import generate_meeting_title, is_valid_uuid

_CHECKPOINT_INTERVAL_SECONDS = 20.0
_CHECKPOINT_CHUNK_STRIDE = 5
_last_checkpoint: dict[str, tuple[float, int]] = {}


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
    normalized = {
        "id": str(uuid.uuid4()),
        "speaker": speaker,
        "text": str(raw_text).strip(),
        "timestamp_ms": max(0, _safe_int(raw.get("timestamp_ms"), 0)),
        "meeting_id": raw.get("meeting_id") or "",
        "platform": raw.get("platform") or "google_meet",
        "ingested_at": datetime.now(UTC).isoformat(),
    }
    utt_id = raw.get("utterance_id") or raw.get("utteranceId")
    if utt_id:
        normalized["utterance_id"] = str(utt_id)
    return normalized


async def ingest_chunk(
    raw_chunk: dict, on_ai_chunk_ready=None, org_id: str | None = None
) -> dict:
    """Normalize and store a single transcript chunk to Redis."""
    chunk = normalize_chunk(raw_chunk)
    if chunk["meeting_id"] and chunk["text"]:
        chunk["source"] = "dom"
        await append_transcript_chunk(chunk["meeting_id"], chunk, org_id=org_id)

        if is_memory_fallback():
            try:
                await checkpoint_transcript_to_db(
                    chunk["meeting_id"], org_id=org_id, force=False
                )
            except Exception:
                pass

        if on_ai_chunk_ready:
            import asyncio

            if asyncio.iscoroutinefunction(on_ai_chunk_ready):
                await on_ai_chunk_ready(chunk)
            else:
                on_ai_chunk_ready(chunk)

    return chunk


_checkpoint_locks: dict[str, asyncio.Lock] = {}
_checkpoint_locks_loop: object = None
_create_locks: dict[str, asyncio.Lock] = {}
_create_locks_loop: object = None


def _get_scoped_lock(
    store: dict[str, asyncio.Lock], loop_attr: str, key: str
) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    prev_loop = globals()[loop_attr]
    if prev_loop is not loop:
        store.clear()
        globals()[loop_attr] = loop
    lock = store.get(key)
    if lock is None:
        lock = asyncio.Lock()
        store[key] = lock
    return lock


async def checkpoint_transcript_to_db(
    meeting_id: str, org_id: str | None = None, force: bool = False
) -> bool:
    """Persist live transcript to Supabase under a per-meeting lock, preserving refined items."""
    import asyncio

    if not meeting_id:
        return False

    now = time.monotonic()
    key = f"{org_id or ''}:{meeting_id}"
    last_ts, last_count = _last_checkpoint.get(key, (0.0, 0))
    if (
        not force
        and (now - last_ts) < _CHECKPOINT_INTERVAL_SECONDS
        and (last_count % _CHECKPOINT_CHUNK_STRIDE) != (_CHECKPOINT_CHUNK_STRIDE - 1)
    ):
        _last_checkpoint[key] = (last_ts, last_count + 1)
        return False

    async with _get_scoped_lock(_checkpoint_locks, "_checkpoint_locks_loop", key):
        utterances = await get_full_transcript(meeting_id, org_id=org_id)
        if not utterances:
            return False

        supabase = get_supabase_admin()
        target_uuid = meeting_id
        existing_row = None
        if not is_valid_uuid(meeting_id):
            existing_row = await asyncio.to_thread(
                lambda: get_meeting_record(
                    supabase, meeting_id, org_id, active_only=True
                )
            )
            if existing_row and existing_row.get("id"):
                target_uuid = existing_row["id"]
            else:
                return False
        else:
            existing_row = await asyncio.to_thread(
                lambda: get_meeting_record(
                    supabase, target_uuid, org_id, active_only=True
                )
            )
            if not existing_row:
                return False

        existing_data = existing_row.get("transcript_data") or []
        refined_items = [
            c
            for c in existing_data
            if isinstance(c, dict) and c.get("source") == "refined"
        ]
        payload = utterances + refined_items if refined_items else utterances

        def _update():
            q = (
                supabase.table("meetings")
                .update({"transcript_data": payload})
                .eq("id", target_uuid)
                .eq("status", "active")
            )
            if org_id:
                q = q.eq("org_id", org_id)
            return q.execute()

        await asyncio.to_thread(_update)
        _last_checkpoint[key] = (now, 0)
        return True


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


def _parse_iso_utc(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=UTC)
    except Exception:
        return None


def _close_stale_active_meetings_sync(
    supabase, org_id: str, user_id: str, max_age_hours: int = 8
) -> list[dict]:
    """Close abandoned active meetings older than max_age_hours and return still-active rows."""
    q = (
        supabase.table("meetings")
        .select("*")
        .eq("org_id", org_id)
        .eq("status", "active")
    )
    if user_id:
        q = q.eq("user_id", user_id)
    res = q.order("start_at", desc=True).limit(200).execute()
    rows = res.data or []
    now = datetime.now(UTC)
    still_active = []
    for row in rows:
        started = _parse_iso_utc(row.get("start_at") or row.get("created_at"))
        age_hours = (now - started).total_seconds() / 3600 if started else 0
        if started and age_hours > max_age_hours and row.get("id"):
            next_status = "completed" if row.get("transcript_data") else "no_transcript"
            if user_id and row.get("user_id") and row.get("user_id") != user_id:
                still_active.append(row)
                continue
            try:
                supabase.table("meetings").update(
                    {
                        "status": next_status,
                        "end_at": row.get("end_at") or now.isoformat(),
                    }
                ).eq("id", row["id"]).eq("org_id", org_id).eq(
                    "status", "active"
                ).execute()
            except Exception:
                pass
        else:
            still_active.append(row)
    return still_active


def _matches_meet_code(row: dict, clean_code: str) -> bool:
    """Match by google_meet_link when present or fallback canonical 'Meet - <code>' title."""
    if not clean_code:
        return False
    return (
        row.get("google_meet_link") == clean_code
        or row.get("title") == f"Meet - {clean_code}"
    )


async def get_active_meeting(
    org_id: str, user_id: str, meet_code: str = ""
) -> dict | None:
    """Return the most recent active meeting for the user/org, optionally filtered by Meet code."""
    import asyncio

    supabase = get_supabase_admin()
    clean_code = (
        meet_code.strip().replace("https://meet.google.com/", "").strip("/")
        if meet_code
        else ""
    )
    try:
        active_rows = await asyncio.to_thread(
            lambda: _close_stale_active_meetings_sync(supabase, org_id, user_id)
        )
    except Exception:
        return None

    for row in active_rows:
        if user_id and row.get("user_id") and row.get("user_id") != user_id:
            continue
        if clean_code and not _matches_meet_code(row, clean_code):
            continue
        return row
    return None


async def create_meeting_record(
    org_id: str,
    user_id: str,
    title: str,
    attendees: list[str],
    google_meet_link: str = "",
) -> dict:
    """Create a meeting record in Supabase (reusing an existing active row for the same Meet code)."""
    import asyncio
    from ..core.redis_client import clear_meeting_alias, set_meeting_alias

    final_title = generate_meeting_title(title, google_meet_link)
    clean_code = (
        google_meet_link.strip().replace("https://meet.google.com/", "").strip("/")
    )

    supabase = get_supabase_admin()
    lock_key = f"{org_id}:{clean_code or user_id}"
    async with _get_scoped_lock(_create_locks, "_create_locks_loop", lock_key):
        if clean_code:
            try:
                active_rows = await asyncio.to_thread(
                    lambda: _close_stale_active_meetings_sync(supabase, org_id, user_id)
                )
                for row in active_rows:
                    if (
                        _matches_meet_code(row, clean_code)
                        and not row.get("end_at")
                        and (
                            not user_id
                            or not row.get("user_id")
                            or row.get("user_id") == user_id
                        )
                        and row.get("id")
                    ):
                        await set_meeting_alias(row["id"], clean_code, org_id=org_id)
                        return row
            except Exception:
                pass

        meeting_id = str(uuid.uuid4())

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
            elif clean_code and ("23505" in str(e) or "duplicate" in str(e).lower()):
                existing = await get_active_meeting(
                    org_id=org_id, user_id=user_id, meet_code=clean_code
                )
                if existing:
                    await set_meeting_alias(existing["id"], clean_code, org_id=org_id)
                    return existing
                raise
            else:
                raise

        if clean_code:
            await clear_meeting_alias(clean_code, "", org_id=org_id)
            await set_meeting_alias(meeting_id, clean_code, org_id=org_id)

        return result.data[0] if result.data else {}
