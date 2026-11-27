"""
Cross-meeting memory query endpoint.
"""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from loguru import logger

from ..agents.memory_agent import run_memory_agent
from ..core.auth import get_current_user
from ..core.database import get_meeting_record, get_supabase_admin

router = APIRouter(prefix="/memory", tags=["memory"])


class MemoryQueryRequest(BaseModel):
    question: str
    filters: dict | None = None
    # Optional direct filters for quick access
    speaker_id: str = ""
    topic: str = ""
    date_from: str = ""
    date_to: str = ""
    memory_type: str = ""  # transcript | decision | relationship


@router.post("/query")
async def query_memory(
    req: MemoryQueryRequest,
    user: dict = Depends(get_current_user),
):
    """
    Natural-language cross-meeting memory query.

    Examples:
    - "What did the client say about pricing in the last 3 meetings?"
    - "What's pending with Rahul?"
    - "What was decided about the API design?"
    """
    # Merge explicit filter fields into filters dict
    filters = dict(req.filters or {})
    if filters.get("current_meeting_id"):
        raw_ids = filters["current_meeting_id"]
        id_list = [raw_ids] if isinstance(raw_ids, str) else list(raw_ids)
        supabase = get_supabase_admin()
        for m_id in id_list:
            if not m_id or m_id == "global":
                continue
            existing = get_meeting_record(supabase, m_id)
            if (
                existing
                and existing.get("org_id") != user["org_id"]
                and existing.get("user_id") != user["user_id"]
            ):
                raise HTTPException(status_code=403, detail="Access denied to meeting")
    if req.speaker_id:
        filters["speaker_id"] = req.speaker_id
    if req.topic:
        filters["topic"] = req.topic
    if req.date_from:
        filters["date_from"] = req.date_from
    if req.date_to:
        filters["date_to"] = req.date_to
    if req.memory_type:
        filters["memory_type"] = req.memory_type

    logger.info(
        "Memory Query Debug -> question: {}, user_id: {}, org_id: {}",
        req.question,
        user["user_id"],
        user["org_id"],
    )
    result = await run_memory_agent(
        question=req.question,
        org_id=user["org_id"],
        user_id=user["user_id"],
        filters=filters or None,
    )
    return result
