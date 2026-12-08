"""Realtime Agent — rolling live-meeting assistance with adaptive cooldown cache."""

import time
from typing import Any

from loguru import logger

from ..core.config import settings
from ..core.redis_client import get_transcript_window
from .base import BaseAgent, CooldownResultCache

_CACHE = CooldownResultCache(maxsize=1000, ttl=3600)
_last_call_times = _CACHE.times
_last_results = _CACHE.results
_last_chunk_counts = _CACHE.counts
_consecutive_unchanged = _CACHE.unchanged

_SYSTEM_PROMPT = """You are MeetMaxxing, an AI meeting copilot giving LIVE assistance to the speaker in a meeting.

Your job:
1. SUGGESTIONS ("What to answer") — 1-2 precise, direct, and actionable talking points the user should say right now in response to the current discussion. Must be extremely concise. Even if conversation is in early stages or brief, formulate helpful, context-relevant talking points.
2. RISKS — Flag any red flags or blockers in the conversation (1-2 max). If none, return empty array.
3. NEXT_QUESTIONS ("Suggestion of what to Ask") — Exactly 2 highly strategic, thought-provoking questions to ask next to advance the meeting.

CRITICAL RULES:
- Ground suggestions and questions in the actual conversation context or meeting topic.
- Do NOT invent commitments or names not in the text.
- If conversation is just beginning, suggest good opening remarks or agenda clarification.
- Never return empty suggestions or empty next_questions.

Respond ONLY in valid JSON matching this exact schema:
{
  "suggestions": ["...", "..."],
  "risks": ["..."],
  "next_questions": ["...", "..."]
}"""


def _normalize_list(value: Any, fallback: list[str]) -> list[str]:
    items = [value] if isinstance(value, str) else list(value or [])
    cleaned = [str(item).strip() for item in items if item and str(item).strip()]
    return cleaned or fallback


class RealtimeAgent(BaseAgent):
    name = "RealtimeAgent"
    system_prompt = _SYSTEM_PROMPT
    max_tokens = 600

    async def _fetch_uploaded_overview(
        self, org_id: str | None, meeting_id: str
    ) -> str:
        if not org_id:
            return ""
        try:
            from ..memory.embeddings import embed_text
            from ..memory.qdrant_client import search_memories
            from ..memory.schemas import MemoryFilter, MemoryType

            q_vec = await embed_text("meeting context overview")
            mem_filter = MemoryFilter(
                org_id=org_id,
                meeting_id=meeting_id,
                memory_type=MemoryType.KEY_TOPIC,
                topic="uploaded_context",
                query_text="meeting context overview",
            )
            context_res = await search_memories(
                query_vector=q_vec, memory_filter=mem_filter, limit=3
            )
            if context_res:
                return "\n\nUploaded Meeting Context Documents:\n" + "\n".join(
                    r.text for r in context_res
                )
        except Exception as e:
            logger.debug("[Realtime Agent] Could not fetch uploaded context: {}", e)
        return ""

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        meeting_id: str = kwargs["meeting_id"]
        context: dict | None = kwargs.get("context")
        force: bool = bool(kwargs.get("force", False))
        user_id: str | None = kwargs.get("user_id") or (context or {}).get("user_id")
        org_id: str | None = (context or {}).get("org_id") or None
        cache_key = _CACHE.scoped_key(meeting_id, org_id)

        raw_chunks = await get_transcript_window(
            meeting_id, last_n=settings.REALTIME_WINDOW_MINUTES * 20, org_id=org_id
        )
        dom_chunks = [c for c in raw_chunks if c.get("source") != "audio"]
        chunks = dom_chunks or raw_chunks

        if not chunks:
            try:
                from ..core.database import get_meeting_record, get_supabase_admin

                m_rec = await self.run_db(
                    lambda: get_meeting_record(get_supabase_admin(), meeting_id, org_id)
                )
                if m_rec and m_rec.get("transcript_data"):
                    chunks = list(m_rec["transcript_data"])
            except Exception:
                pass

        chunks = chunks[-(settings.REALTIME_WINDOW_MINUTES * 10) :]
        if not chunks:
            return {
                "meeting_id": meeting_id,
                "suggestions": [
                    "Listening for spoken speech... Turn on Google Meet Captions (CC) or enable audio capture to begin real-time AI analysis."
                ],
                "risks": [],
                "next_questions": [
                    "What is the main agenda or target outcome for today's call?",
                    "Are all required stakeholders present or do we need to sync asynchronously?",
                ],
                "transcript_chunks": 0,
                "powered_by": "MeetMaxxing AI",
            }

        now = time.time()
        last_time = _CACHE.times.get(cache_key, 0.0)
        last_count = _CACHE.counts.get(cache_key, 0)
        if len(chunks) == last_count:
            _CACHE.unchanged[cache_key] = _CACHE.unchanged.get(cache_key, 0) + 1
        else:
            _CACHE.unchanged[cache_key] = 0

        adaptive_delay = 45.0 if _CACHE.unchanged.get(cache_key, 0) >= 3 else 28.0
        cached = _CACHE.get(cache_key)
        if cached and (
            (
                not force
                and (now - last_time < adaptive_delay or len(chunks) == last_count)
            )
            or (force and now - last_time < 6.0)
        ):
            return cached

        transcript_text = self.format_timestamped_transcript(chunks)
        context_block = ""
        if context:
            context_block = (
                f"Meeting context:\n"
                f"- Title: {context.get('title', 'Unknown')}\n"
                f"- Attendees: {', '.join(context.get('attendees', []))}\n"
                f"- Agenda: {context.get('agenda', 'None provided')}\n\n"
            )
        uploaded_context = await self._fetch_uploaded_overview(org_id, meeting_id)
        prompt = f"{context_block}{uploaded_context}\nNew transcript utterances:\n{transcript_text}"

        try:
            result, _, powered_by = await self.call_llm_json(
                prompt, bypass_cache=force, user_id=user_id
            )
            if isinstance(result, dict) and result.get("error"):
                raise RuntimeError(str(result.get("error")))
        except Exception as e:
            logger.error("[Realtime Agent] LLM failed: {}", e)
            if cached and cached.get("suggestions"):
                return cached
            return {
                "meeting_id": meeting_id,
                "error": "Suggestions are temporarily unavailable. Please try again in a moment.",
                "suggestions": [],
                "risks": [],
                "next_questions": [],
                "transcript_chunks": len(chunks),
                "powered_by": "MeetMaxxing AI",
            }

        from ..services.guardrails import validate_realtime_output

        raw_suggs = _normalize_list(result.get("suggestions"), [])
        validated_suggs = validate_realtime_output(raw_suggs, transcript_text)
        res = {
            "meeting_id": meeting_id,
            "suggestions": _normalize_list(
                validated_suggs,
                [
                    "Acknowledge the points made so far and ask the speaker to elaborate on next steps.",
                    "Summarize key takeaways to ensure team alignment before moving to the next topic.",
                ],
            ),
            "risks": _normalize_list(result.get("risks"), []),
            "next_questions": _normalize_list(
                result.get("next_questions") or result.get("next_question"),
                [
                    "What is the expected timeline and primary owner for this milestone?",
                    "Are there any immediate blockers or dependencies we need to resolve?",
                ],
            ),
            "transcript_chunks": len(chunks),
            "powered_by": powered_by or "MeetMaxxing AI",
        }
        _CACHE.set(cache_key, res, count=len(chunks), ts=now)
        return res


_AGENT = RealtimeAgent()
_format_window = BaseAgent.format_timestamped_transcript


async def run_realtime_agent(
    meeting_id: str,
    context: dict | None = None,
    force: bool = False,
    user_id: str | None = None,
) -> dict:
    return await _AGENT.run(
        meeting_id=meeting_id, context=context, force=force, user_id=user_id
    )
