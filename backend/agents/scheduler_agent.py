"""Scheduler Agent — auto-schedules follow-up Google Calendar events."""

from datetime import UTC, datetime, timedelta
import json
import logging
from typing import Any

from ..services.calendar_service import create_calendar_event
from .base import BaseAgent

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT = """You are MeetMaxxing's Scheduler Agent. Given a meeting summary and follow-up intent,
determine the optimal next meeting details.

Rules:
- Suggest a date 3-7 business days from today unless the transcript mentions a specific date.
- Default duration: 30 minutes for check-ins, 60 minutes for reviews.
- Include all attendees from the current meeting unless specifically excluded.
- Write a clear, professional calendar event description summarizing what needs to be discussed.

Respond ONLY in JSON:
{
  "title": "Follow-up: [topic]",
  "description": "...",
  "duration_minutes": 30,
  "start_datetime_iso": "YYYY-MM-DDTHH:MM:SSZ or null",
  "suggested_date_offset_days": 5,
  "attendees": ["email1@example.com"],
  "reminder_minutes_before": [10, 1440],
  "has_explicit_date_time": false
}"""


class SchedulerAgent(BaseAgent):
    name = "SchedulerAgent"
    system_prompt = _SYSTEM_PROMPT
    max_tokens = 600

    @staticmethod
    def _resolve_start_dt(event_plan: dict[str, Any]) -> datetime:
        iso_start = event_plan.get("start_datetime_iso")
        if iso_start:
            try:
                event_start = datetime.fromisoformat(iso_start.replace("Z", "+00:00"))
            except (ValueError, TypeError):
                event_start = (datetime.now(UTC) + timedelta(days=5)).replace(
                    hour=10, minute=0, second=0, microsecond=0
                )
        else:
            try:
                offset_days = int(event_plan.get("suggested_date_offset_days") or 5)
            except (TypeError, ValueError):
                offset_days = 5
            event_start = (datetime.now(UTC) + timedelta(days=offset_days)).replace(
                hour=10, minute=0, second=0, microsecond=0
            )
        if event_start.weekday() == 5:
            event_start += timedelta(days=2)
        elif event_start.weekday() == 6:
            event_start += timedelta(days=1)
        return event_start

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        summary_output: dict = kwargs["summary_output"]
        attendee_emails: list[str] = kwargs["attendee_emails"]
        calendar_token: dict = kwargs["calendar_token"]
        user_id: str = kwargs.get("user_id", "")
        default_duration: int = int(kwargs.get("default_duration", 30) or 30)
        user_timezone: str = kwargs.get("user_timezone", "UTC") or "UTC"

        follow_up = summary_output.get("follow_up", {})
        if not follow_up.get("required", False):
            return {
                "scheduled": False,
                "reason": "No follow-up required per summary agent.",
            }

        suggested_topic = follow_up.get("suggested_topic", "Follow-up meeting")
        suggested_attendees = follow_up.get("suggested_attendees", attendee_emails)
        meeting_summary = summary_output.get("summary", "")
        prompt = (
            f"Today is: {datetime.now(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')}\n"
            f"User Preferred Duration: {default_duration} minutes\n"
            f"User Timezone: {user_timezone}\n"
            f"Suggested topic: {suggested_topic}\n"
            f"Meeting summary:\n{meeting_summary}\n\n"
            f"Action items:\n{json.dumps(summary_output.get('action_items', []), indent=2)}\n\n"
            f"Attendees to include: {', '.join(suggested_attendees or attendee_emails)}\n\n"
            "Determine optimal follow-up meeting details."
        )

        try:
            event_plan, _, powered_by = await self.call_llm_json(
                prompt, user_id=user_id
            )
        except Exception:
            return {
                "scheduled": False,
                "reason": "Unable to schedule follow-up automatically.",
            }

        event_start = self._resolve_start_dt(event_plan)
        try:
            chosen_duration = int(
                event_plan.get("duration_minutes") or default_duration
            )
        except (TypeError, ValueError):
            chosen_duration = default_duration
        final_attendees = list(
            set(
                (event_plan.get("attendees") or [])
                + (suggested_attendees or attendee_emails)
            )
        )

        calendar_payload = {
            "summary": event_plan.get("title", f"Follow-up: {suggested_topic}"),
            "description": event_plan.get("description", meeting_summary[:500]),
            "start": {"dateTime": event_start.isoformat(), "timeZone": "UTC"},
            "end": {
                "dateTime": (
                    event_start + timedelta(minutes=chosen_duration)
                ).isoformat(),
                "timeZone": "UTC",
            },
            "attendees": [{"email": e} for e in final_attendees if "@" in e],
            "reminders": {
                "useDefault": False,
                "overrides": [
                    {"method": "popup", "minutes": m}
                    for m in event_plan.get("reminder_minutes_before", [10, 1440])
                ],
            },
        }

        if not event_plan.get("has_explicit_date_time") and not event_plan.get(
            "suggested_date_offset_days"
        ):
            return {
                "scheduled": False,
                "needs_user_input": True,
                "suggested_payload": calendar_payload,
                "reason": "No explicit date/time or suggested offset mentioned in meeting.",
            }

        try:
            result = await create_calendar_event(calendar_payload, calendar_token)
            logger.info(
                f"[Scheduler Agent] Successfully scheduled event using {powered_by}"
            )
            return {
                "scheduled": True,
                "event_id": result.get("id"),
                "event_link": result.get("htmlLink"),
                "event_summary": calendar_payload["summary"],
                "start_time": event_start.isoformat(),
                "attendees": final_attendees,
                "powered_by": powered_by,
            }
        except Exception as e:
            logger.error(f"[Scheduler Agent] Failed to create calendar event: {e}")
            return {
                "scheduled": False,
                "reason": "Could not add follow-up event to Google Calendar.",
            }


_AGENT = SchedulerAgent()


async def run_scheduler_agent(
    summary_output: dict,
    attendee_emails: list[str],
    calendar_token: dict,
    org_id: str,
    user_id: str = "",
    default_duration: int = 30,
    user_timezone: str = "UTC",
) -> dict:
    return await _AGENT.run(
        summary_output=summary_output,
        attendee_emails=attendee_emails,
        calendar_token=calendar_token,
        org_id=org_id,
        user_id=user_id,
        default_duration=default_duration,
        user_timezone=user_timezone,
    )
