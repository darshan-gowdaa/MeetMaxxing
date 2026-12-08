"""Dashboard endpoints — meeting list, summaries, action items, title suggestions."""

import logging
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query

from ..core.auth import get_current_user
from ..core.database import get_meeting_record, get_supabase_admin
from ..core.utils import parse_json_clean
from ..memory.qdrant_client import delete_meeting_memories
from .base import ScopedSupabaseRepo

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/dashboard", tags=["dashboard"])

_MEETING_LIST_COLUMNS = (
    "id, title, start_at, end_at, summary, status, attendees, guardrail_score"
)
_PRIORITY_ORDER = {"high": 0, "medium": 1, "low": 2}
_STATUS_ORDER = {"open": 0, "in_progress": 1, "done": 2}


class TitleSuggestionService:
    """Encapsulates LLM prompt building and deterministic fallback title synthesis."""

    _SYSTEM_PROMPT = (
        "You are an executive meeting assistant. "
        "Generate 3 concise, professional, highly relevant titles (3-6 words each) for this meeting. "
        "Return ONLY raw JSON with keys 'suggested_title' and 'alternatives' (a list of 3 strings)."
    )

    @classmethod
    async def suggest(
        cls,
        meeting: dict[str, Any],
        payload_data: dict[str, Any],
        user_id: str | None,
    ) -> dict[str, Any]:
        summary = (payload_data.get("summary") or meeting.get("summary") or "").strip()
        decisions = payload_data.get("decisions")
        if decisions is None:
            decisions = meeting.get("decisions") or []
        action_items = payload_data.get("action_items")
        if action_items is None:
            action_items = meeting.get("action_items") or []
        meet_code = (
            payload_data.get("meet_code")
            or payload_data.get("google_meet_link")
            or meeting.get("google_meet_link")
            or ""
        )
        current_title = (
            payload_data.get("current_title")
            or payload_data.get("title")
            or meeting.get("title")
            or ""
        )
        if not isinstance(decisions, list):
            decisions = []
        if not isinstance(action_items, list):
            action_items = []

        decisions_str = "; ".join(
            d.get("text") if isinstance(d, dict) else str(d) for d in decisions[:3]
        )
        actions_str = "; ".join(
            a.get("description") if isinstance(a, dict) else str(a)
            for a in action_items[:3]
        )
        user_prompt = (
            f"Meeting Context:\nCurrent Title: {current_title}\n"
            f"Summary: {summary or 'Brief technical or sync meeting.'}\n"
            f"Key Decisions: {decisions_str or 'None'}\n"
            f"Action Items: {actions_str or 'None'}\n\n"
            "Generate 3 professional, engaging title options.\n"
            "Title 1 should be the most descriptive recommended title.\n"
            "Title 2 should focus on outcomes or actions.\n"
            "Title 3 should be concise (2-4 words).\n"
            "Do not include generic words like 'Meeting' or raw codes.\n"
            'Respond in raw JSON: {"suggested_title": "...", "alternatives": ["...", "...", "..."]}'
        )

        suggested_title = ""
        alternatives: list[str] = []
        try:
            from ..core.llm_fallback import generate_content_with_fallback

            raw_text, _ = await generate_content_with_fallback(
                prompt=user_prompt,
                system_instruction=cls._SYSTEM_PROMPT,
                temperature=0.4,
                max_tokens=150,
                response_format_json=True,
                user_id=user_id,
            )
            data = parse_json_clean(raw_text)
            if isinstance(data, dict):
                suggested_title = str(data.get("suggested_title") or "").strip()
                alts = data.get("alternatives")
                if isinstance(alts, list):
                    alternatives = [
                        str(a).strip() for a in alts if a and isinstance(a, str)
                    ]
        except Exception as exc:
            logger.warning(f"[SuggestTitle] LLM fallback error: {exc}")

        if not suggested_title:
            suggested_title = cls._fallback_title(summary, current_title, meet_code)
        if not alternatives:
            alternatives = [suggested_title]
            if summary and suggested_title != "Team Discussion & Sync":
                alternatives.extend(["Strategic Sync & Action Items", "Project Review"])
            else:
                alternatives.extend(["Weekly Standup", "Technical Sync"])
        if suggested_title not in alternatives:
            alternatives.insert(0, suggested_title)
        return {"suggested_title": suggested_title, "alternatives": alternatives[:3]}

    @staticmethod
    def _fallback_title(summary: str, current_title: str, meet_code: str) -> str:
        if summary:
            first_sent = summary.split(".")[0].strip()
            return first_sent[:47] + "..." if len(first_sent) > 50 else first_sent
        if current_title and current_title != "Untitled Meeting":
            return current_title
        if meet_code:
            clean = meet_code.replace("https://meet.google.com/", "").strip("/")
            return f"Sync: {clean}" if clean else "Team Discussion & Sync"
        return "Team Discussion & Sync"


def _query_meetings_page(supabase: Any, org_id: str, limit: int, offset: int) -> Any:
    return (
        supabase.table("meetings")
        .select(_MEETING_LIST_COLUMNS, count="exact")
        .eq("org_id", org_id)
        .order("start_at", desc=True)
        .range(offset, offset + limit - 1)
        .execute()
    )


@router.get("/meetings")
async def list_meetings(
    limit: int = Query(1000, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(get_current_user),
):
    """List meetings for the authenticated user's org, newest first."""
    supabase = get_supabase_admin()
    repo = ScopedSupabaseRepo(supabase, user)
    result = await repo.run(
        lambda: _query_meetings_page(supabase, user["org_id"], limit, offset)
    )
    rows = result.data or []
    if any(r.get("status") == "active" for r in rows):
        from ..services.transcript import _close_stale_active_meetings_sync

        try:
            await repo.run(
                lambda: _close_stale_active_meetings_sync(
                    supabase, user["org_id"], user.get("user_id", "")
                )
            )
            result = await repo.run(
                lambda: _query_meetings_page(supabase, user["org_id"], limit, offset)
            )
            rows = result.data or []
        except Exception:
            pass

    return {
        "meetings": rows,
        "total": result.count if result.count is not None else len(rows),
    }


@router.get("/meetings/{meeting_id}")
async def get_meeting_detail(meeting_id: str, user: dict = Depends(get_current_user)):
    """Full meeting detail including transcript, decisions, and sorted action items."""
    supabase = get_supabase_admin()
    repo = ScopedSupabaseRepo(supabase, user)
    meeting = repo.get_meeting_or_404(meeting_id)
    target_id = meeting["id"]

    actions = await repo.run(
        lambda: (
            supabase.table("action_items")
            .select("*")
            .eq("meeting_id", target_id)
            .execute()
        )
    )
    sorted_actions = sorted(
        actions.data or [],
        key=lambda a: (
            _STATUS_ORDER.get(a.get("status", "open"), 9),
            _PRIORITY_ORDER.get((a.get("priority") or "medium").lower(), 9),
        ),
    )
    return {**meeting, "action_items": sorted_actions}


@router.get("/action-items")
async def list_action_items(
    status: str = Query("open", pattern="^(open|in_progress|done|all)$"),
    user: dict = Depends(get_current_user),
):
    """List all action items across meetings, filterable by status."""
    supabase = get_supabase_admin()
    repo = ScopedSupabaseRepo(supabase, user)
    query = (
        supabase.table("action_items")
        .select("*, meetings(title, start_at)")
        .eq("org_id", user["org_id"])
        .order("created_at", desc=True)
    )
    if status != "all":
        query = query.eq("status", status)
    result = await repo.run(query.execute)
    return {"action_items": result.data or []}


@router.patch("/action-items/{item_id}")
async def update_action_item(
    item_id: str, updates: dict, user: dict = Depends(get_current_user)
):
    """Update action item fields (status, priority, due_date, owner_name)."""
    allowed = {"status", "due_date", "owner_name", "priority"}
    safe_updates = {k: v for k, v in updates.items() if k in allowed}
    if "priority" in safe_updates:
        safe_updates["priority"] = (safe_updates["priority"] or "medium").lower()
    valid_statuses = {"open", "in_progress", "done"}
    if "status" in safe_updates and safe_updates["status"] not in valid_statuses:
        raise HTTPException(
            status_code=400,
            detail="Please choose a valid status: open, in progress, or done.",
        )
    if not safe_updates:
        raise HTTPException(status_code=400, detail="No valid fields to update")
    return await ScopedSupabaseRepo(get_supabase_admin(), user).update_scoped(
        "action_items", item_id, safe_updates
    )


@router.patch("/meetings/{meeting_id}")
async def update_meeting(
    meeting_id: str, updates: dict, user: dict = Depends(get_current_user)
):
    """Update meeting details (e.g. title, summary)."""
    supabase = get_supabase_admin()
    repo = ScopedSupabaseRepo(supabase, user)
    meeting = get_meeting_record(supabase, meeting_id, user["org_id"])
    target_id = meeting["id"] if meeting else meeting_id
    safe_updates = {k: v for k, v in updates.items() if k in {"title", "summary"}}
    if not safe_updates:
        raise HTTPException(status_code=400, detail="No valid fields to update")
    return await repo.update_scoped("meetings", target_id, safe_updates)


@router.delete("/meetings/{meeting_id}")
async def delete_meeting(meeting_id: str, user: dict = Depends(get_current_user)):
    """Delete a meeting and its associated records."""
    supabase = get_supabase_admin()
    repo = ScopedSupabaseRepo(supabase, user)
    meeting = repo.get_meeting_or_404(meeting_id)
    target_id = meeting["id"]

    await repo.run(
        lambda: (
            supabase.table("action_items")
            .delete()
            .eq("meeting_id", target_id)
            .eq("org_id", user["org_id"])
            .execute()
        )
    )
    await repo.run(
        lambda: (
            supabase.table("meetings")
            .delete()
            .eq("id", target_id)
            .eq("org_id", user["org_id"])
            .execute()
        )
    )
    try:
        await delete_meeting_memories(target_id, user["org_id"])
    except Exception as exc:
        logger.warning(f"Could not delete memories from Qdrant: {exc}")
    return {"status": "deleted"}


@router.post("/meetings/{meeting_id}/suggest-title")
async def suggest_meeting_title(
    meeting_id: str,
    payload: dict | None = Body(default=None),
    user: dict = Depends(get_current_user),
):
    """Generate intelligent meeting titles from meeting summary and discussion context."""
    repo = ScopedSupabaseRepo(get_supabase_admin(), user)
    meeting = repo.resolve_meeting_with_access_check(meeting_id, required=False)
    payload_data = payload if isinstance(payload, dict) else {}
    has_payload_context = any(
        payload_data.get(k)
        for k in (
            "summary",
            "current_title",
            "title",
            "meet_code",
            "google_meet_link",
            "decisions",
        )
    )
    if not meeting and not has_payload_context:
        raise HTTPException(status_code=404, detail="Meeting not found")
    return await TitleSuggestionService.suggest(
        meeting or {}, payload_data, repo.user_id or None
    )
