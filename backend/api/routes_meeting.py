"""Meeting management endpoints — end meeting, reprocess, calendar follow-up, transcript refinement."""

from datetime import UTC, datetime, timedelta
import logging
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field

from ..core.auth import get_current_user
from ..core.database import (
    get_meeting_record,
    get_supabase_admin,
    require_scoped_meeting,
)
from ..core.utils import parse_json_clean
from ..services.calendar_service import create_calendar_event
from ..services.meeting_pipeline import run_end_pipeline
from .base import ScopedSupabaseRepo

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/meeting", tags=["meeting"])

# Export alias preserved for tests and background task patching.
_run_end_pipeline = run_end_pipeline


class EndMeetingRequest(BaseModel):
    title: str = ""
    attendees: list[str] = []
    max_participants: int = Field(default=1, ge=1, le=100)
    calendar_token: dict | None = None


class ScheduleFollowupRequest(BaseModel):
    start_datetime_iso: str
    duration_minutes: int = Field(default=30, ge=5, le=1440)
    title: str
    description: str
    attendees: list[str]


class TranscriptRefiner:
    """Encapsulates LLM prompt building and merge formatting for transcript cleanup."""

    _SYSTEM_RULES = (
        "You are an expert transcription editor. Review the following raw meeting transcript.\n"
        "Your task is to produce a CLEARED, REFINED, and HIGHLY READABLE transcript.\n"
        "CRITICAL RULES:\n"
        "1. MERGE duplicate or stuttered sentences completely.\n"
        "2. REMOVE ALL filler words (e.g., um, uh, like, you know, sort of).\n"
        "3. COMBINE consecutive utterances by the same speaker into a single fluent paragraph where appropriate.\n"
        "4. FIX grammar, correct obvious diarization (speaker) errors, and make it read like a professional script.\n"
        "5. PRESERVE all original meaning, decisions, and context. Do NOT summarize; just clean it perfectly.\n\n"
        'Output ONLY a JSON object with a single key "transcript" containing an array of objects, '
        "each containing: speaker, timestamp_ms, text.\n\nRaw transcript:\n"
    )

    @classmethod
    async def refine(
        cls, transcript_data: list[dict[str, Any]], user_id: str
    ) -> list[dict[str, Any]]:
        from ..core.llm_fallback import generate_content_with_fallback

        raw_text = "\n".join(
            f"[{t.get('timestamp_ms', 0)}ms] {t.get('speaker', 'Unknown')}: {t.get('text', '')}"
            for t in transcript_data
        )
        refined_json_str, _ = await generate_content_with_fallback(
            cls._SYSTEM_RULES + raw_text,
            response_format_json=True,
            bypass_cache=True,
            max_tokens=8192,
            user_id=user_id,
        )
        if not refined_json_str:
            raise ValueError("Failed to get response from AI providers")

        parsed = parse_json_clean(refined_json_str)
        if isinstance(parsed, dict) and "transcript" in parsed:
            refined_list = parsed["transcript"]
        elif isinstance(parsed, list):
            refined_list = parsed
        else:
            raise ValueError("LLM did not return a valid list or transcript object")
        if not isinstance(refined_list, list):
            raise TypeError("LLM did not return a list inside transcript")

        for item in refined_list:
            item["source"] = "refined"
        raw_chunks = [t for t in transcript_data if t.get("source") != "refined"]
        for chunk in raw_chunks:
            if not chunk.get("source"):
                chunk["source"] = "dom"
        return raw_chunks + refined_list


def _queue_end_pipeline(
    background_tasks: BackgroundTasks,
    *,
    meeting_id: str,
    title: str,
    attendees: list[str],
    max_participants: int,
    calendar_token: dict | None,
    user: dict[str, Any],
) -> None:
    background_tasks.add_task(
        _run_end_pipeline,
        meeting_id=meeting_id,
        title=title,
        attendees=attendees,
        max_participants=max_participants,
        calendar_token=calendar_token,
        org_id=user["org_id"],
        user_id=user["user_id"],
    )


@router.post("/{meeting_id}/end")
async def end_meeting(
    meeting_id: str,
    req: EndMeetingRequest,
    background_tasks: BackgroundTasks,
    user: dict = Depends(get_current_user),
):
    """Trigger meeting-end post-processing pipeline."""
    rec = require_scoped_meeting(
        meeting_id, user["org_id"], user["user_id"], create_if_missing=True
    )
    canonical_id = rec.get("id") or meeting_id
    if rec.get("status") == "processing":
        return {"status": "processing", "meeting_id": canonical_id}
    supabase = get_supabase_admin()
    try:
        if rec and rec.get("id"):
            upd = (
                supabase.table("meetings")
                .update(
                    {
                        "status": "processing",
                        "end_at": rec.get("end_at") or datetime.now(UTC).isoformat(),
                    }
                )
                .eq("id", rec["id"])
                .eq("org_id", user["org_id"])
                .execute()
            )
            if getattr(upd, "data", None) == []:
                latest = get_meeting_record(supabase, rec["id"], user["org_id"])
                if latest and latest.get("status") == "processing":
                    return {"status": "processing", "meeting_id": canonical_id}
    except Exception:
        pass

    _queue_end_pipeline(
        background_tasks,
        meeting_id=canonical_id,
        title=req.title,
        attendees=req.attendees,
        max_participants=req.max_participants,
        calendar_token=req.calendar_token,
        user=user,
    )
    return {"status": "processing", "meeting_id": canonical_id}


@router.post("/{meeting_id}/reprocess")
async def reprocess_meeting(
    meeting_id: str,
    background_tasks: BackgroundTasks,
    user: dict = Depends(get_current_user),
):
    """Re-trigger the summary pipeline for a stuck/failed meeting."""
    supabase = get_supabase_admin()
    repo = ScopedSupabaseRepo(supabase, user)
    rec = repo.get_meeting_or_404(meeting_id)
    target_id = rec.get("id") or meeting_id
    if rec.get("status") == "processing":
        return {"status": "reprocessing", "meeting_id": target_id}
    supabase.table("meetings").update({"status": "processing"}).eq("id", target_id).eq(
        "org_id", user["org_id"]
    ).execute()

    attendees = rec.get("attendees") or []
    _queue_end_pipeline(
        background_tasks,
        meeting_id=target_id,
        title=rec.get("title", ""),
        attendees=attendees,
        max_participants=len(attendees) or 1,
        calendar_token=None,
        user=user,
    )
    return {"status": "reprocessing", "meeting_id": target_id}


@router.post("/{meeting_id}/schedule_followup")
async def schedule_followup(
    meeting_id: str,
    req: ScheduleFollowupRequest,
    user: dict = Depends(get_current_user),
):
    """Explicitly schedule a follow-up meeting using user's calendar token."""
    supabase = get_supabase_admin()
    repo = ScopedSupabaseRepo(supabase, user)
    calendar_token = await repo.get_calendar_token(required=True)

    try:
        event_start = datetime.fromisoformat(
            req.start_datetime_iso.replace("Z", "+00:00")
        )
    except ValueError:
        raise HTTPException(
            status_code=400, detail="Please choose a valid date and time."
        )

    event_end = event_start + timedelta(minutes=req.duration_minutes)
    start_utc = event_start if event_start.tzinfo else event_start.replace(tzinfo=UTC)
    end_utc = event_end if event_end.tzinfo else event_end.replace(tzinfo=UTC)
    calendar_payload = {
        "summary": req.title,
        "description": req.description,
        "start": {
            "dateTime": start_utc.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "timeZone": "UTC",
        },
        "end": {
            "dateTime": end_utc.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "timeZone": "UTC",
        },
        "attendees": [{"email": e} for e in req.attendees if "@" in e],
    }

    try:
        result = await create_calendar_event(calendar_payload, calendar_token)
    except Exception as exc:
        logger.error(f"Failed to create explicit calendar event: {exc}")
        raise HTTPException(
            status_code=500,
            detail="Could not schedule the follow-up meeting. Please try again.",
        )

    schedule_result = {
        "scheduled": True,
        "status": "scheduled",
        "event_id": result.get("id"),
        "event_link": result.get("htmlLink"),
        "html_link": result.get("htmlLink"),
        "event_summary": req.title,
        "start_time": event_start.isoformat(),
        "attendees": req.attendees,
    }
    meeting = get_meeting_record(supabase, meeting_id, user["org_id"])
    target_id = meeting["id"] if meeting else meeting_id
    await repo.update_scoped(
        "meetings", target_id, {"scheduling_result": schedule_result}
    )
    return {"status": "success", "scheduling_result": schedule_result}


@router.post("/{meeting_id}/refine_transcript")
async def refine_transcript(
    meeting_id: str,
    user: dict = Depends(get_current_user),
):
    """Refine the transcript using AI, merging safely with any newly ingested utterances."""
    from ..services.transcript import _checkpoint_locks, _get_scoped_lock

    supabase = get_supabase_admin()
    repo = ScopedSupabaseRepo(supabase, user)
    meeting = repo.get_meeting_or_404(meeting_id)
    if meeting.get("status") == "processing":
        raise HTTPException(
            status_code=409,
            detail="Summary is still finishing. Please try again in a moment.",
        )
    target_id = meeting.get("id") or meeting_id
    transcript_data = meeting.get("transcript_data") or []
    if not transcript_data:
        raise HTTPException(
            status_code=400, detail="No transcript data is available yet."
        )

    try:
        combined = await TranscriptRefiner.refine(transcript_data, user["user_id"])
        lock_key = f"{user['org_id']}:{target_id}"
        async with _get_scoped_lock(
            _checkpoint_locks, "_checkpoint_locks_loop", lock_key
        ):
            fresh = get_meeting_record(supabase, target_id, user["org_id"]) or {}
            latest_raw = [
                c
                for c in (fresh.get("transcript_data") or [])
                if isinstance(c, dict) and c.get("source") != "refined"
            ]
            if latest_raw:
                existing_ids = {
                    c.get("id")
                    for c in combined
                    if isinstance(c, dict)
                    and c.get("source") != "refined"
                    and c.get("id")
                }
                for item in latest_raw:
                    if item.get("id") and item.get("id") not in existing_ids:
                        if not item.get("source"):
                            item["source"] = "dom"
                        combined.append(item)
            await repo.update_scoped(
                "meetings", target_id, {"transcript_data": combined}
            )
        return {"status": "success", "transcript_data": combined}
    except HTTPException:
        raise
    except Exception as exc:
        logger.error(f"Failed to refine transcript: {exc}")
        raise HTTPException(
            status_code=500, detail="Could not refine transcript right now."
        )
