"""Email Agent — drafts and dispatches HTML meeting summary emails via Resend."""

import html
import logging
import re
from typing import Any

import resend

from ..core.config import settings
from ..core.database import get_supabase_admin
from ..core.utils import is_valid_uuid
from .base import BaseAgent

logger = logging.getLogger(__name__)


def _render_html_table(
    headers: tuple[str, ...],
    rows_data: list[tuple[str, ...]],
    empty_msg: str,
    margin_bottom: str = "",
) -> str:
    if not rows_data:
        return (
            f"<p style='color:#718096;font-style:italic;'>{html.escape(empty_msg)}</p>"
        )
    ths = "".join(
        f"<th style='padding:8px;text-align:left'>{html.escape(h)}</th>"
        for h in headers
    )
    trs = "".join(
        "<tr>"
        + "".join(
            f"<td style='padding:8px;border-bottom:1px solid #e2e8f0'>{html.escape(cell)}</td>"
            for cell in row
        )
        + "</tr>"
        for row in rows_data
    )
    style = f"width:100%;border-collapse:collapse;font-size:14px;{margin_bottom}"
    return f"<table style='{style}'><thead><tr style='background:#f8fafc'>{ths}</tr></thead><tbody>{trs}</tbody></table>"


class EmailAgent(BaseAgent):
    name = "EmailAgent"

    @staticmethod
    def format_decisions_html(decisions: list[Any]) -> str:
        rows = [
            (
                (
                    str(item.get("text", "")),
                    str(item.get("decided_by", "Team")),
                    str((item.get("confidence") or "high").capitalize()),
                )
                if isinstance(item, dict)
                else (str(item), "Team", "High")
            )
            for item in decisions
        ]
        return _render_html_table(
            ("Decision", "Decided By", "Confidence"),
            rows,
            "No formal decisions recorded.",
            margin_bottom="margin-bottom:20px;",
        )

    @staticmethod
    def format_action_items_html(items: list[Any]) -> str:
        rows = [
            (
                (
                    str(item.get("text") or item.get("description") or ""),
                    str(item.get("owner") or item.get("owner_name") or "Unassigned"),
                    str((item.get("priority") or "medium").capitalize()),
                    str(item.get("due_date") or "Not specified"),
                )
                if isinstance(item, dict)
                else (str(item), "Unassigned", "Medium", "Not specified")
            )
            for item in items
        ]
        return _render_html_table(
            ("Task", "Owner", "Priority", "Due"),
            rows,
            "No action items recorded.",
        )

    @classmethod
    def build_email_html(
        cls,
        meeting_title: str,
        summary: str,
        action_items: list[Any],
        decisions: list[Any],
        meeting_id: str,
    ) -> str:
        safe_title = html.escape(str(meeting_title or "Meeting Summary"))
        escaped_summary = html.escape(str(summary or "No summary available."))
        summary_html = re.sub(
            r"\*\*(.*?)\*\*", r"<strong>\1</strong>", escaped_summary
        ).replace("\n", "<br>")
        dashboard_url = f"{settings.FRONTEND_URL}/meetings/{meeting_id}"
        return f"""<!DOCTYPE html>
<html>
<body style="font-family:system-ui,sans-serif;color:#1a202c;background:#f7fafc;margin:0;padding:0">
<div style="max-width:600px;margin:32px auto;background:#fff;border-radius:12px;box-shadow:0 2px 8px rgba(0,0,0,.08);overflow:hidden">
  <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:32px 40px">
    <h1 style="color:#fff;margin:0;font-size:24px">Meeting Summary</h1>
    <p style="color:rgba(255,255,255,.85);margin:8px 0 0">{safe_title}</p>
  </div>
  <div style="padding:32px 40px">
    <h2 style="font-size:16px;color:#4a5568;text-transform:uppercase;letter-spacing:.05em">Summary</h2>
    <p style="color:#2d3748;line-height:1.7">{summary_html}</p>
    <h2 style="font-size:16px;color:#4a5568;text-transform:uppercase;letter-spacing:.05em;margin-top:28px">Key Decisions</h2>
    {cls.format_decisions_html(decisions)}
    <h2 style="font-size:16px;color:#4a5568;text-transform:uppercase;letter-spacing:.05em;margin-top:28px">Action Items</h2>
    {cls.format_action_items_html(action_items)}
    <div style="margin-top:32px;text-align:center">
      <a href="{dashboard_url}" style="background:#667eea;color:#fff;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600">View Full Dashboard →</a>
    </div>
  </div>
  <div style="padding:16px 40px;background:#f7fafc;border-top:1px solid #e2e8f0;text-align:center">
    <p style="color:#718096;font-size:12px;margin:0">Sent by MeetMaxxing — your AI meeting copilot</p>
  </div>
</div>
</body>
</html>"""

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        meeting_id: str = kwargs["meeting_id"]
        summary_output: dict | None = kwargs.get("summary_output")
        summary: str = kwargs.get("summary") or (
            summary_output.get("summary", "") if summary_output else ""
        )
        action_items = kwargs.get("action_items") or (
            summary_output.get("action_items", []) if summary_output else []
        )
        decisions = kwargs.get("decisions") or (
            summary_output.get("decisions", []) if summary_output else []
        )
        meeting_title: str = kwargs.get("meeting_title") or (
            summary_output.get("title", "Meeting Summary") if summary_output else ""
        )
        send_immediately: bool = bool(kwargs.get("send_immediately", True))
        recipient_email: str = kwargs.get("to_email", "")
        user_id: str = kwargs.get("user_id", "")

        if not recipient_email or is_valid_uuid(recipient_email):
            lookup_id = user_id or recipient_email
            if lookup_id:
                try:
                    supabase = get_supabase_admin()
                    res = await self.run_db(
                        lambda: (
                            supabase.table("users")
                            .select("email")
                            .eq("id", lookup_id)
                            .single()
                            .execute()
                        )
                    )
                    if res.data and res.data.get("email"):
                        recipient_email = res.data["email"]
                except Exception as e:
                    logger.warning(
                        "[Email Agent] Could not resolve email for user_id %s: %s",
                        lookup_id,
                        e,
                    )

        if not recipient_email or "@" not in recipient_email:
            logger.warning("[Email Agent] No valid recipient email — skipping send.")
            return {
                "sent": False,
                "reason": "No valid recipient email.",
                "draft_saved": True,
            }

        if not settings.RESEND_API_KEY or settings.RESEND_API_KEY in {
            "",
            "your-resend-key",
        }:
            return {
                "sent": False,
                "draft_saved": True,
                "reason": "Email delivery is not configured yet.",
                "to": recipient_email,
            }

        html_body = self.build_email_html(
            meeting_title or "Meeting Summary",
            summary,
            action_items,
            decisions,
            meeting_id,
        )
        if not send_immediately:
            return {
                "sent": False,
                "draft_saved": True,
                "draft": {
                    "subject": f"Meeting Summary: {meeting_title}",
                    "body": html_body,
                },
            }

        try:
            resend.api_key = settings.RESEND_API_KEY
            result = await self.run_db(
                lambda: resend.Emails.send(
                    {
                        "from": settings.RESEND_FROM_EMAIL,
                        "to": [recipient_email],
                        "subject": f"Meeting Summary: {meeting_title or 'Your Meeting'}",
                        "html": html_body,
                    }
                )
            )
            logger.info(
                "[Email Agent] Email sent → %s (id: %s)",
                recipient_email,
                result.get("id"),
            )
            return {
                "sent": True,
                "resend_id": result.get("id"),
                "to": recipient_email,
            }
        except Exception as e:
            logger.error("[Email Agent] Failed to send email: %s", e)
            return {
                "sent": False,
                "error": "Unable to send the summary email right now.",
                "to": recipient_email,
            }


_AGENT = EmailAgent()
_format_decisions_html = EmailAgent.format_decisions_html
_format_action_items_html = EmailAgent.format_action_items_html
_build_email_html = EmailAgent.build_email_html


async def run_email_agent(
    meeting_id: str,
    meeting_title: str = "",
    attendees: list[str] | None = None,
    summary: str = "",
    action_items: list | None = None,
    decisions: list | None = None,
    send_immediately: bool = True,
    to_email: str = "",
    user_id: str = "",
    summary_output: dict | None = None,
) -> dict:
    return await _AGENT.run(
        meeting_id=meeting_id,
        meeting_title=meeting_title,
        attendees=attendees,
        summary=summary,
        action_items=action_items,
        decisions=decisions,
        send_immediately=send_immediately,
        to_email=to_email,
        user_id=user_id,
        summary_output=summary_output,
    )
