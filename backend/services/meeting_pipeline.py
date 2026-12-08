"""Post-meeting processing pipeline with OOP template stages and concurrent hooks."""

from abc import ABC, abstractmethod
import asyncio
from dataclasses import dataclass, field
from datetime import UTC, datetime
import logging
import re
from typing import Any, ClassVar
import urllib.parse
import uuid

import httpx

from ..agents.orchestrator import AgentTrigger, dispatch
from ..core.database import (
    ensure_meeting_record,
    get_meeting_record,
    get_supabase_admin,
)
from ..core.redis_client import (
    compare_and_clear_meeting_alias,
    get_full_transcript,
)
from ..core.utils import generate_meeting_title, is_valid_uuid
from ..memory.embeddings import chunk_transcript, embed_batch
from ..memory.qdrant_client import delete_meeting_memories, upsert_memories
from ..memory.schemas import MemoryPoint, MemoryType
from ..services.guardrails import validate_summary_output
from ..services.transcript import persist_transcript_to_db

logger = logging.getLogger(__name__)

_GENERIC_TITLES = frozenset(
    {"untitled meeting", "google meet", "google meet session", "meeting"}
)
_VALID_PRIORITIES = frozenset({"high", "medium", "low"})


@dataclass
class PipelineContext:
    """Shared execution state passed cleanly across `MeetingEndPipeline` stages and hooks."""

    meeting_id: str
    title: str
    attendees: list[str]
    max_participants: int
    calendar_token: dict | None
    org_id: str
    user_id: str
    supabase: Any
    target_id: str = ""
    canonical_id: str = ""
    google_code: str | None = None
    meeting_row: dict[str, Any] = field(default_factory=dict)
    utterances: list[dict[str, Any]] = field(default_factory=list)
    prefs: dict[str, Any] = field(default_factory=dict)
    summary: dict[str, Any] = field(default_factory=dict)
    final_summary: dict[str, Any] = field(default_factory=dict)
    guardrail_score: float = 1.0
    final_title: str = "Untitled Meeting"
    today: str = field(default_factory=lambda: datetime.now(UTC).date().isoformat())


class PostMeetingHook(ABC):
    """Observer hook executed concurrently once summary + database persistence finish."""

    @abstractmethod
    async def execute(self, ctx: PipelineContext) -> None:
        """Run one independent post-meeting side effect."""


class MemoryIndexHook(PostMeetingHook):
    async def execute(self, ctx: PipelineContext) -> None:
        chunks = chunk_transcript(ctx.utterances)
        decisions_list = ctx.final_summary.get("decisions") or []
        texts_to_embed = [c["text"] for c in chunks] if chunks else []
        dec_texts = [d["text"] for d in decisions_list if d.get("text")]

        all_vectors = await embed_batch(texts_to_embed + dec_texts)
        chunk_vectors = all_vectors[: len(texts_to_embed)]
        dec_vectors = all_vectors[len(texts_to_embed) :]

        memory_points: list[MemoryPoint] = [
            MemoryPoint(
                id=str(uuid.uuid4()),
                vector=vec,
                text=chunk["text"],
                org_id=ctx.org_id,
                user_id=ctx.user_id,
                meeting_id=ctx.canonical_id,
                memory_type=MemoryType.TRANSCRIPT_CHUNK,
                meeting_date=ctx.today,
                speaker_name=chunk.get("speaker_name", ""),
                timestamp_ms=chunk.get("timestamp_ms", 0),
            )
            for chunk, vec in zip(chunks or [], chunk_vectors)
        ]

        for dec, vec in zip(decisions_list, dec_vectors):
            if not vec:
                continue
            memory_points.append(
                MemoryPoint(
                    id=str(uuid.uuid4()),
                    vector=vec,
                    text=dec.get("text", ""),
                    org_id=ctx.org_id,
                    user_id=ctx.user_id,
                    meeting_id=ctx.canonical_id,
                    memory_type=MemoryType.DECISION,
                    meeting_date=ctx.today,
                    speaker_name=dec.get("decided_by", ""),
                    priority=2 if dec.get("confidence") == "high" else 1,
                )
            )

        try:
            await delete_meeting_memories(ctx.canonical_id, ctx.org_id)
        except Exception as del_err:
            logger.warning(
                f"Failed clearing prior Qdrant memories for {ctx.canonical_id}: {del_err}"
            )

        if memory_points:
            await upsert_memories(memory_points)


class FollowupScheduleHook(PostMeetingHook):
    async def execute(self, ctx: PipelineContext) -> None:
        token = ctx.calendar_token
        if not token:
            try:
                user_res = await MeetingEndPipeline.run_db(
                    lambda: (
                        ctx.supabase.table("users")
                        .select("calendar_token")
                        .eq("id", ctx.user_id)
                        .single()
                        .execute()
                    )
                )
                if user_res.data:
                    token = user_res.data.get("calendar_token")
            except Exception:
                token = None

        if not ctx.final_summary.get("follow_up", {}).get("required"):
            return

        try:
            if not token or not token.get("access_token"):
                result: dict[str, Any] = {
                    "status": "skipped",
                    "reason": (
                        "Connect Google Calendar in Settings to enable automatic scheduling and invites."
                    ),
                }
            else:
                result = await dispatch(
                    AgentTrigger.SCHEDULE_FOLLOWUP,
                    {
                        "summary": ctx.final_summary,
                        "attendees": ctx.attendees,
                        "token": token,
                        "org_id": ctx.org_id,
                        "user_id": ctx.user_id,
                        "default_duration": int(
                            ctx.prefs.get("default_meeting_duration", 30) or 30
                        ),
                        "user_timezone": str(ctx.prefs.get("timezone", "UTC") or "UTC"),
                    },
                )
            await MeetingEndPipeline.run_db(
                lambda: (
                    ctx.supabase.table("meetings")
                    .update({"scheduling_result": result})
                    .eq("id", ctx.canonical_id)
                    .execute()
                )
            )
        except Exception as e:
            logger.warning(f"Could not persist scheduling_result: {e}")


class RecapEmailHook(PostMeetingHook):
    async def execute(self, ctx: PipelineContext) -> None:
        if not bool(ctx.prefs.get("email", True)):
            logger.info(
                f"Skipping recap email for {ctx.user_id} (email notifications disabled in settings)"
            )
            return

        email_result = await dispatch(
            AgentTrigger.SEND_EMAIL,
            {
                "meeting_id": ctx.canonical_id,
                "meeting_title": ctx.final_title,
                "attendees": ctx.attendees,
                "summary": ctx.final_summary.get("summary", ""),
                "action_items": ctx.final_summary.get("action_items") or [],
                "send_immediately": True,
                "to_email": ctx.user_id,
                "user_id": ctx.user_id,
            },
        )
        if email_result.get("sent"):
            logger.info("Email sent successfully to user.")
        else:
            logger.warning(f"Email send result: {email_result}")


class SlackRecapHook(PostMeetingHook):
    async def execute(self, ctx: PipelineContext) -> None:
        slack_webhook = (ctx.prefs.get("integrations") or {}).get("slack_webhook") or ""
        if not slack_webhook:
            return
        try:
            parsed_hook = urllib.parse.urlparse(slack_webhook)
            if parsed_hook.scheme != "https" or parsed_hook.netloc != "hooks.slack.com":
                logger.warning("Blocked invalid non-Slack webhook URL")
                return

            actions_list = [
                f"• *{ai.get('text', '')}* (Owner: _{ai.get('owner', 'Unassigned')}_)"
                for ai in (ctx.final_summary.get("action_items") or [])[:5]
            ]
            decisions_list = [
                f"• {d.get('text', '')}" if isinstance(d, dict) else f"• {d}"
                for d in (ctx.final_summary.get("decisions") or [])[:3]
            ]
            slack_payload = {
                "text": f"📋 *Meeting Recap: {ctx.final_title}*",
                "blocks": [
                    {
                        "type": "header",
                        "text": {
                            "type": "plain_text",
                            "text": f"📋 {ctx.final_title[:150]}",
                        },
                    },
                    {
                        "type": "section",
                        "text": {
                            "type": "mrkdwn",
                            "text": f"*Summary:*\n{ctx.final_summary.get('summary', 'Meeting completed.')[:1000]}",
                        },
                    },
                    {
                        "type": "section",
                        "fields": [
                            {
                                "type": "mrkdwn",
                                "text": f"*Decisions:*\n{chr(10).join(decisions_list) or '_No formal decisions logged._'}",
                            },
                            {
                                "type": "mrkdwn",
                                "text": f"*Key Action Items:*\n{chr(10).join(actions_list) or '_No immediate action items._'}",
                            },
                        ],
                    },
                ],
            }
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.post(slack_webhook, json=slack_payload)
                if resp.status_code < 400:
                    logger.info("Slack webhook recap delivered successfully.")
                else:
                    logger.warning(f"Slack webhook returned status {resp.status_code}")
        except Exception as slack_err:
            logger.warning(f"Failed to deliver Slack notification: {slack_err}")


class MeetingEndPipeline:
    """Orchestrates end-of-meeting transcript merge, AI summary, DB save, and post-hooks."""

    DEFAULT_HOOKS: tuple[PostMeetingHook, ...] = (
        MemoryIndexHook(),
        FollowupScheduleHook(),
        RecapEmailHook(),
        SlackRecapHook(),
    )

    @staticmethod
    async def run_db(fn: Any) -> Any:
        return await asyncio.to_thread(fn)

    async def _merge_transcripts(self, ctx: PipelineContext) -> None:
        utterances: list[dict[str, Any]] = []
        for lookup_key in (ctx.meeting_id, ctx.google_code, ctx.target_id):
            if not lookup_key:
                continue
            utterances = await get_full_transcript(lookup_key, org_id=ctx.org_id)
            if utterances:
                break

        old = ctx.meeting_row.get("transcript_data") or []
        if utterances and old:
            seen_ids = {u.get("id") for u in old if isinstance(u, dict) and u.get("id")}
            merged = list(old)
            for idx, u in enumerate(utterances):
                if not isinstance(u, dict):
                    continue
                uid = u.get("id") or f"u-{idx}-{u.get('timestamp_ms', 0)}"
                if uid not in seen_ids:
                    seen_ids.add(uid)
                    merged.append({**u, "id": uid})
            utterances = merged
        elif not utterances and old:
            utterances = list(old)

        if utterances:
            ai_times = {
                u.get("timestamp_ms")
                for u in utterances
                if u.get("source") == "audio" and (u.get("timestamp_ms") or 0) > 0
            }
            if ai_times:
                utterances = [
                    u
                    for u in utterances
                    if u.get("source") == "audio"
                    or u.get("timestamp_ms") not in ai_times
                ]

        ctx.utterances = utterances
        if ctx.target_id and utterances:
            await persist_transcript_to_db(ctx.target_id, utterances, org_id=ctx.org_id)
        elif not utterances:
            logger.warning(
                f"No utterances found for meeting {ctx.meeting_id}, proceeding with empty transcript to ensure summary generation."
            )
            if ctx.target_id and is_valid_uuid(ctx.target_id):
                await self.run_db(
                    lambda: (
                        ctx.supabase.table("meetings")
                        .update({"status": "no_transcript"})
                        .eq("id", ctx.target_id)
                        .eq("org_id", ctx.org_id)
                        .execute()
                    )
                )

    async def _load_user_prefs(self, ctx: PipelineContext) -> None:
        if not ctx.user_id:
            return
        try:
            res = await self.run_db(
                lambda: (
                    ctx.supabase.table("users")
                    .select("notifications")
                    .eq("id", ctx.user_id)
                    .execute()
                )
            )
            if res.data:
                ctx.prefs = res.data[0].get("notifications") or {}
        except Exception as e:
            logger.warning(f"Could not load user settings for meeting pipeline: {e}")

    async def _resolve_title(
        self, ctx: PipelineContext, final_sum_text: str, fallback_title: str
    ) -> str:
        total_words = sum(len(str(u.get("text", "")).split()) for u in ctx.utterances)
        lowered = final_sum_text.lower()
        too_short = (
            len(ctx.utterances) < 2
            or total_words < 15
            or not final_sum_text
            or any(
                s in lowered
                for s in (
                    "brief with limited context",
                    "too brief",
                    "no transcript",
                    "error generating summary",
                )
            )
        )
        if too_short:
            return fallback_title

        ai_title = (ctx.final_summary.get("title") or "").strip().strip('"').strip("'")
        if not ai_title or ai_title.lower() in _GENERIC_TITLES:
            try:
                from ..core.llm_fallback import generate_content_with_fallback

                decisions_snippet = "; ".join(
                    d.get("text", "") if isinstance(d, dict) else str(d)
                    for d in (ctx.final_summary.get("decisions") or [])[:3]
                )
                prompt = (
                    "Generate a single concise, professional 3-6 word title for this meeting based on its summary.\n"
                    f"Summary: {final_sum_text}\n"
                    f"Decisions: {decisions_snippet or 'None'}\n"
                    "Do not use generic words like 'Meeting' or 'Google Meet'.\n"
                    "Return ONLY the title string, no quotes, no markdown, no other text."
                )
                gen_title, _ = await generate_content_with_fallback(
                    prompt=prompt, temperature=0.3, max_tokens=30, user_id=ctx.user_id
                )
                if gen_title and gen_title.strip():
                    ai_title = gen_title.strip().strip('"').strip("'")
            except Exception as title_err:
                logger.warning(f"Failed to generate fallback AI title: {title_err}")

        return ai_title or fallback_title

    async def _persist_meeting_and_actions(
        self, ctx: PipelineContext, fallback_title: str
    ) -> None:
        if not ctx.target_id:
            return

        final_sum_text = (
            ctx.final_summary.get("summary")
            or ctx.final_summary.get("executive_summary")
            or ctx.final_summary.get("recap")
            or ""
        )
        if not final_sum_text and "error" in ctx.summary:
            final_sum_text = "Unable to generate a summary right now. You can retry from the meeting page."
        if not final_sum_text:
            final_sum_text = "The meeting was brief with limited context, but it has been successfully logged."

        latest_row = await self.run_db(
            lambda: get_meeting_record(ctx.supabase, ctx.target_id, ctx.org_id)
        )
        if not latest_row and is_valid_uuid(ctx.target_id):
            logger.info(
                "[Pipeline] Meeting %s deleted mid-pipeline; skipping final persistence.",
                ctx.target_id,
            )
            ctx.summary["deleted_mid_pipeline"] = True
            return

        existing_title = (latest_row or {}).get("title") or ""
        if (
            existing_title
            and existing_title.lower() not in _GENERIC_TITLES
            and not existing_title.startswith("Meet - ")
            and existing_title != fallback_title
        ):
            ctx.final_title = existing_title
        else:
            ctx.final_title = await self._resolve_title(
                ctx, final_sum_text, fallback_title
            )
        has_error = bool(ctx.summary.get("error"))
        final_status = (
            "no_transcript"
            if not ctx.utterances
            else ("failed" if has_error else "completed")
        )

        participants = set(ctx.attendees or [])
        if ctx.meeting_row.get("attendees"):
            participants.update(ctx.meeting_row["attendees"])
        for u in ctx.utterances:
            spk = u.get("speaker")
            if spk and spk not in {"Unknown", "System", ""}:
                participants.add(spk)
        attendees_list = list(participants)
        for i in range(len(attendees_list) + 1, ctx.max_participants + 1):
            attendees_list.append(f"Participant {i}")

        await self.run_db(
            lambda: (
                ctx.supabase.table("meetings")
                .update(
                    {
                        "title": ctx.final_title,
                        "summary": final_sum_text,
                        "attendees": attendees_list,
                        "decisions": ctx.final_summary.get("decisions", []),
                        "follow_up": ctx.final_summary.get("follow_up", {}),
                        "guardrail_score": ctx.guardrail_score,
                        "status": final_status,
                    }
                )
                .eq("id", ctx.target_id)
                .eq("org_id", ctx.org_id)
                .execute()
            )
        )

        try:
            items: list[dict[str, Any]] = []
            for ai in ctx.final_summary.get("action_items") or []:
                if not isinstance(ai, dict):
                    continue
                description = str(ai.get("text") or "").strip()
                if not description:
                    continue
                raw_prio = str(ai.get("priority") or "medium").strip().lower()
                raw_due = ai.get("due_date")
                due_date = (
                    raw_due
                    if raw_due
                    and re.match(r"^\d{4}-\d{2}-\d{2}$", str(raw_due).strip())
                    else None
                )
                items.append(
                    {
                        "id": str(uuid.uuid4()),
                        "meeting_id": ctx.target_id,
                        "org_id": ctx.org_id,
                        "description": description,
                        "owner_name": str(ai.get("owner") or "Unassigned").strip()
                        or "Unassigned",
                        "priority": raw_prio
                        if raw_prio in _VALID_PRIORITIES
                        else "medium",
                        "due_date": due_date,
                        "status": "open",
                    }
                )
            await self.run_db(
                lambda: (
                    ctx.supabase.table("action_items")
                    .delete()
                    .eq("meeting_id", ctx.target_id)
                    .eq("org_id", ctx.org_id)
                    .execute()
                )
            )
            if items:
                await self.run_db(
                    lambda: ctx.supabase.table("action_items").insert(items).execute()
                )
        except Exception as e:
            logger.error(f"Failed to batch insert action items: {e}")

    _PIPELINE_LOCKS: ClassVar[dict[str, asyncio.Lock]] = {}
    _PIPELINE_LOCKS_LOOP: ClassVar[Any] = None

    @classmethod
    def _get_lock(cls, target_id: str) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        if cls._PIPELINE_LOCKS_LOOP is not loop:
            cls._PIPELINE_LOCKS.clear()
            cls._PIPELINE_LOCKS_LOOP = loop
        lock = cls._PIPELINE_LOCKS.get(target_id)
        if lock is None:
            lock = asyncio.Lock()
            cls._PIPELINE_LOCKS[target_id] = lock
        return lock

    async def run(self, ctx: PipelineContext) -> None:
        lock_key = f"{ctx.org_id}:{ctx.meeting_id}"
        async with self._get_lock(lock_key):
            await self._run_locked(ctx)

    async def _run_locked(self, ctx: PipelineContext) -> None:
        try:
            ctx.meeting_row = ensure_meeting_record(
                ctx.supabase, ctx.meeting_id, ctx.org_id, ctx.user_id, ctx.title
            )
            ctx.target_id = ctx.meeting_row.get("id") or ctx.meeting_id
            ctx.canonical_id = ctx.target_id or ctx.meeting_id
            ctx.google_code = ctx.meeting_row.get("google_meet_link") or (
                ctx.meeting_id if not is_valid_uuid(ctx.meeting_id) else None
            )

            if ctx.target_id and is_valid_uuid(ctx.target_id):
                try:
                    await self.run_db(
                        lambda: (
                            ctx.supabase.table("meetings")
                            .update({"status": "processing"})
                            .eq("id", ctx.target_id)
                            .eq("org_id", ctx.org_id)
                            .execute()
                        )
                    )
                except Exception:
                    pass

            await self._merge_transcripts(ctx)

            if ctx.google_code:
                m = re.search(
                    r"([a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3})", ctx.google_code.lower()
                )
                if m:
                    ctx.google_code = m.group(1)

            fallback_title = generate_meeting_title(
                ctx.title or ctx.meeting_row.get("title", ""), ctx.google_code
            )
            await self._load_user_prefs(ctx)

            logger.info(
                f"Dispatching MEETING_END for {ctx.meeting_id} with {len(ctx.utterances)} utterances"
            )
            ctx.summary = await dispatch(
                AgentTrigger.MEETING_END,
                {
                    "meeting_id": ctx.canonical_id,
                    "title": fallback_title,
                    "attendees": ctx.attendees,
                    "utterances": ctx.utterances,
                    "user_id": ctx.user_id,
                    "org_id": ctx.org_id,
                    "summary_style": ctx.prefs.get("summary_style") or "concise",
                    "language": ctx.prefs.get("language") or "en",
                    "extract_actions": bool(
                        ctx.prefs.get("auto_extract_actions", True)
                    ),
                },
            )
            logger.info(f"Dispatch MEETING_END returned for {ctx.meeting_id}")

            if ctx.summary.get("error"):
                logger.error(f"Failed to generate summary: {ctx.summary['error']}")
                ctx.summary["summary"] = (
                    "Unable to generate a summary right now. You can retry from the meeting page."
                )

            raw_transcript = ctx.summary.pop("raw_transcript", "")
            guardrail_result = await validate_summary_output(
                ctx.summary, raw_transcript
            )
            ctx.final_summary = guardrail_result.cleaned_output
            ctx.guardrail_score = guardrail_result.score

            await self._persist_meeting_and_actions(ctx, fallback_title)
            if ctx.summary.get("deleted_mid_pipeline"):
                return

            await asyncio.gather(
                *(hook.execute(ctx) for hook in self.DEFAULT_HOOKS),
                return_exceptions=True,
            )
            if ctx.google_code or ctx.target_id:
                try:
                    await compare_and_clear_meeting_alias(
                        ctx.google_code or "", ctx.target_id or "", org_id=ctx.org_id
                    )
                except Exception:
                    pass
        except Exception as e:
            logger.error(
                f"Error in run_end_pipeline for meeting {ctx.meeting_id}: {e}",
                exc_info=True,
            )
            try:
                fail_id = ctx.target_id or ctx.meeting_id
                if fail_id and is_valid_uuid(fail_id):
                    await self.run_db(
                        lambda: (
                            ctx.supabase.table("meetings")
                            .update(
                                {
                                    "status": "failed",
                                    "summary": (
                                        "An error occurred while generating the meeting "
                                        "summary. Please try again later."
                                    ),
                                }
                            )
                            .eq("id", fail_id)
                            .execute()
                        )
                    )
            except Exception as inner_e:
                logger.error(
                    f"Failed to update error status for {ctx.meeting_id}: {inner_e}"
                )


async def run_end_pipeline(
    meeting_id: str,
    title: str,
    attendees: list[str],
    max_participants: int,
    calendar_token: dict | None,
    org_id: str,
    user_id: str,
) -> None:
    """Background task — full post-meeting processing pipeline."""
    logger.info(f"[MeetMaxxing END PIPELINE] Starting pipeline for {meeting_id}...")
    ctx = PipelineContext(
        meeting_id=meeting_id,
        title=title,
        attendees=attendees,
        max_participants=max_participants,
        calendar_token=calendar_token,
        org_id=org_id,
        user_id=user_id,
        supabase=get_supabase_admin(),
        final_title=title or "Untitled Meeting",
    )
    await MeetingEndPipeline().run(ctx)
