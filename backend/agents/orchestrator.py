"""OOP Agent orchestrator routing AgentTriggers cleanly via registry map."""

from collections.abc import Awaitable, Callable
from enum import Enum
import time
from typing import Any, ClassVar

from loguru import logger


class AgentTrigger(str, Enum):
    MEETING_END = "meeting_end"
    REALTIME_TICK = "realtime_tick"
    LATE_JOIN_RECAP = "late_join_recap"
    SEND_EMAIL = "send_email"
    SCHEDULE_FOLLOWUP = "schedule_followup"
    MEMORY_QUERY = "memory_query"
    DOCS_QA = "docs_qa"


async def _handle_meeting_end(payload: dict[str, Any]) -> dict[str, Any]:
    from .summary_agent import run_summary_agent

    return await run_summary_agent(
        meeting_id=payload.get("meeting_id", ""),
        title=payload.get("title", ""),
        attendees=payload.get("attendees", []),
        utterances=payload.get("utterances"),
        user_id=payload.get("user_id", ""),
        org_id=payload.get("org_id"),
        summary_style=payload.get("summary_style", "concise"),
        language=payload.get("language", "en"),
        extract_actions=payload.get("extract_actions", True),
    )


async def _handle_realtime_tick(payload: dict[str, Any]) -> dict[str, Any]:
    from .realtime_agent import run_realtime_agent

    context = dict(payload.get("context") or {})
    if payload.get("org_id") and not context.get("org_id"):
        context["org_id"] = payload["org_id"]
    return await run_realtime_agent(
        meeting_id=payload.get("meeting_id", ""),
        context=context or None,
        force=payload.get("force", False),
        user_id=payload.get("user_id", ""),
    )


async def _handle_late_join(payload: dict[str, Any]) -> dict[str, Any]:
    from .late_join_agent import generate_late_join_recap

    return await generate_late_join_recap(
        meeting_id=payload.get("meeting_id", ""),
        force=payload.get("force", False),
        user_id=payload.get("user_id", ""),
        org_id=payload.get("org_id"),
    )


async def _handle_send_email(payload: dict[str, Any]) -> dict[str, Any]:
    from .email_agent import run_email_agent

    return await run_email_agent(
        meeting_id=payload.get("meeting_id", ""),
        meeting_title=payload.get("meeting_title", ""),
        attendees=payload.get("attendees", []),
        summary=payload.get("summary", ""),
        action_items=payload.get("action_items", []),
        decisions=payload.get("decisions", []),
        send_immediately=payload.get("send_immediately", True),
        to_email=payload.get("to_email", ""),
        user_id=payload.get("user_id", ""),
        summary_output=payload.get("summary_output"),
    )


async def _handle_schedule_followup(payload: dict[str, Any]) -> dict[str, Any]:
    from .scheduler_agent import run_scheduler_agent

    return await run_scheduler_agent(
        summary_output=payload.get("summary", {}),
        attendee_emails=payload.get("attendees", []),
        calendar_token=payload.get("token", {}),
        org_id=payload.get("org_id", ""),
        user_id=payload.get("user_id", ""),
        default_duration=payload.get("default_duration", 30),
        user_timezone=payload.get("user_timezone", "UTC"),
    )


async def _handle_memory_query(payload: dict[str, Any]) -> dict[str, Any]:
    from .memory_agent import run_memory_agent

    return await run_memory_agent(
        question=payload.get("question", ""),
        org_id=payload.get("org_id", ""),
        user_id=payload.get("user_id", ""),
        filters=payload.get("filters"),
    )


async def _handle_docs_qa(payload: dict[str, Any]) -> dict[str, Any]:
    from .docs_qa_agent import run_docs_qa_agent

    return await run_docs_qa_agent(
        question=payload.get("question", ""),
        org_id=payload.get("org_id", ""),
        user_id=payload.get("user_id", ""),
        filters=payload.get("filters"),
    )


class AgentOrchestrator:
    """Registry-driven trigger dispatcher."""

    HANDLERS: ClassVar[
        dict[AgentTrigger, Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]]
    ] = {
        AgentTrigger.MEETING_END: _handle_meeting_end,
        AgentTrigger.REALTIME_TICK: _handle_realtime_tick,
        AgentTrigger.LATE_JOIN_RECAP: _handle_late_join,
        AgentTrigger.SEND_EMAIL: _handle_send_email,
        AgentTrigger.SCHEDULE_FOLLOWUP: _handle_schedule_followup,
        AgentTrigger.MEMORY_QUERY: _handle_memory_query,
        AgentTrigger.DOCS_QA: _handle_docs_qa,
    }

    @classmethod
    async def dispatch(
        cls, trigger: AgentTrigger, payload: dict[str, Any]
    ) -> dict[str, Any]:
        handler = cls.HANDLERS.get(trigger)
        if not handler:
            logger.error("[Orchestrator] Unknown trigger: {}", trigger)
            return {"error": "This action is not supported right now."}
        t0 = time.time()
        try:
            res = await handler(payload)
            logger.info(
                "[Orchestrator] Trigger {} completed in {}s",
                trigger,
                round(time.time() - t0, 2),
            )
            return res
        except Exception as e:
            logger.exception("[Orchestrator] Error dispatching {}: {}", trigger, e)
            return {"error": "Something went wrong. Please try again in a moment."}


dispatch = AgentOrchestrator.dispatch
