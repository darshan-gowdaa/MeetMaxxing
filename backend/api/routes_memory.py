"""Cross-meeting memory query endpoint."""

from fastapi import APIRouter, Depends
from loguru import logger
from pydantic import BaseModel

from ..agents.memory_agent import run_memory_agent
from ..core.auth import get_current_user
from ..core.database import get_supabase_admin
from .base import ScopedSupabaseRepo

router = APIRouter(prefix="/memory", tags=["memory"])


class MemoryQueryRequest(BaseModel):
    question: str
    filters: dict | None = None
    speaker_id: str = ""
    topic: str = ""
    date_from: str = ""
    date_to: str = ""
    memory_type: str = ""  # transcript | decision | relationship

    def build_filters(self) -> dict:
        merged = dict(self.filters or {})
        for field_name in (
            "speaker_id",
            "topic",
            "date_from",
            "date_to",
            "memory_type",
        ):
            val = getattr(self, field_name)
            if val:
                merged[field_name] = val
        return merged


@router.post("/query")
async def query_memory(
    req: MemoryQueryRequest,
    user: dict = Depends(get_current_user),
):
    """Natural-language cross-meeting memory query."""
    filters = req.build_filters()
    if filters.get("current_meeting_id"):
        ScopedSupabaseRepo(get_supabase_admin(), user).check_meeting_ids_access(
            filters["current_meeting_id"]
        )

    logger.info(
        "Memory Query Debug -> question: {}, user_id: {}, org_id: {}",
        req.question,
        user["user_id"],
        user["org_id"],
    )
    return await run_memory_agent(
        question=req.question,
        org_id=user["org_id"],
        user_id=user["user_id"],
        filters=filters or None,
    )
