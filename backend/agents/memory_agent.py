"""Memory Agent — answers cross-meeting and live-meeting natural language queries."""

import asyncio
import logging
from typing import Any

from ..memory.embeddings import embed_query
from ..memory.qdrant_client import search_memories
from ..memory.schemas import MemoryFilter, MemoryType
from .base import BaseRagAgent

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT = """You are MeetMaxxing's Memory Agent, a conversational AI chatbot. You answer questions about the current meeting or past meetings using ONLY the provided context.

Rules:
- Answer naturally and conversationally using proper grammar and tenses (e.g., "Emit owes you ₹50,000...").
- Format all currency and large numbers using the Indian numbering format (e.g., ₹50,000, 1,00,000).
- Answer ONLY based on context chunks or live transcript provided. Never invent facts.
- Do NOT include citations like [Context 0] in your answer text. The system will handle citations automatically.
- If the context is insufficient to answer, say "I couldn't find relevant information in the current or past meetings."
- Format your response as STRICTLY valid JSON. Do not use unescaped quotes inside the answer string. Do NOT include markdown code blocks or ```json wrappers. Just raw JSON:

{
  "answer": "Your conversational answer here...",
  "confidence": "high|medium|low",
  "sources_used": [0, 1, 2]
}"""

_PRIORITY_WEIGHTS = {
    MemoryType.DECISION: 1.5,
    MemoryType.ACTION_ITEM: 1.3,
    MemoryType.KEY_TOPIC: 1.2,
    MemoryType.TRANSCRIPT_CHUNK: 1.0,
    MemoryType.TRANSCRIPT: 1.0,
}


def _rerank_results(results: list[Any]) -> list[Any]:
    scored = []
    for r in results:
        if r.score <= 0.0:
            continue
        try:
            mem_type = MemoryType(r.memory_type)
        except (ValueError, KeyError):
            mem_type = None
        scored.append((r.score * _PRIORITY_WEIGHTS.get(mem_type, 1.0), r))
    scored.sort(key=lambda x: x[0], reverse=True)
    return [r for _, r in scored[:6]]


class MemoryAgent(BaseRagAgent):
    """Cross-meeting RAG agent combining Qdrant memories, DB summaries, and live transcript."""

    name = "MemoryAgent"
    system_prompt = _SYSTEM_PROMPT
    error_answer = "An error occurred while querying memory. Please try again."
    include_total_retrieved = True

    def _format_context_item(self, idx: int, r: Any) -> tuple[str, dict[str, Any]]:
        line = (
            f"[Context {idx}] Meeting {r.meeting_id} ({r.meeting_date}) "
            f"— {r.speaker_name}\n{r.text}"
        )
        src = {
            "index": idx,
            "meeting_id": r.meeting_id,
            "meeting_date": r.meeting_date,
            "speaker_name": r.speaker_name,
            "memory_type": r.memory_type,
            "excerpt": f"{r.text[:200]}..." if len(r.text) > 200 else r.text,
            "score": round(r.score, 3),
        }
        return line, src

    async def retrieve(
        self, question: str, org_id: str, user_id: str, filters: dict[str, Any]
    ) -> tuple[list[Any], dict[str, Any]]:
        mem_filter = MemoryFilter(
            org_id=org_id,
            user_id=filters.get("user_id") or user_id,
            meeting_id=filters.get("meeting_id"),
            speaker_id=filters.get("speaker_id", ""),
            topic=filters.get("topic", ""),
            query_text=question,
            date_from=filters.get("date_from", ""),
            date_to=filters.get("date_to", ""),
        )
        if mt := filters.get("memory_type"):
            try:
                mem_filter.memory_type = MemoryType(mt)
            except ValueError:
                pass

        async def _fetch_qdrant() -> list[Any]:
            try:
                q_vec = await embed_query(question, user_id=user_id)
                raw_res = await search_memories(
                    query_vector=q_vec, memory_filter=mem_filter, limit=15
                )
                return _rerank_results(raw_res)
            except Exception as e:
                logger.warning(
                    "Vector search unavailable; falling back to database context: %s",
                    e,
                )
                return []

        async def _fetch_supabase() -> list[dict[str, Any]]:
            try:
                from ..core.database import get_supabase_admin

                supabase = get_supabase_admin()
                res = await self.run_db(
                    lambda: (
                        supabase.table("meetings")
                        .select(
                            "id, title, start_at, summary, decisions, attendees, status"
                        )
                        .eq("org_id", org_id)
                        .eq("status", "completed")
                        .order("start_at", desc=True)
                        .limit(8)
                        .execute()
                    )
                )
                return res.data or []
            except Exception as e:
                logger.warning(
                    f"Could not fetch meetings from DB for memory context: {e}"
                )
                return []

        async def _fetch_live_transcript() -> str:
            target_ids = filters.get("current_meeting_id")
            if not target_ids:
                return ""
            if isinstance(target_ids, str):
                target_ids = [target_ids]
            valid_ids = [m for m in target_ids if m and m != "global"]
            if not valid_ids:
                return ""
            from ..core.redis_client import get_full_transcript

            transcripts = await asyncio.gather(
                *[get_full_transcript(m, org_id=org_id) for m in valid_ids],
                return_exceptions=True,
            )
            section = ""
            for utts in transcripts:
                if isinstance(utts, list) and utts:
                    formatted = "\n".join(
                        f"{u.get('speaker', 'Speaker')}: {u.get('text', '')}"
                        for u in utts
                    )
                    section += (
                        "\n\n--- LIVE TRANSCRIPT FOR CURRENT MEETING ---\n"
                        f"{formatted}\n--- END OF LIVE TRANSCRIPT ---\n"
                    )
            return section

        results, meetings_list, live_section = await asyncio.gather(
            _fetch_qdrant(), _fetch_supabase(), _fetch_live_transcript()
        )

        lines = []
        for m in meetings_list:
            dec_text = "; ".join(
                d.get("text", "") for d in (m.get("decisions") or []) if d.get("text")
            )
            entry = (
                f"[Meeting: {m.get('title') or 'Untitled Meeting'} | "
                f"Date: {(m.get('start_at') or '')[:10]} | "
                f"Attendees: {', '.join(m.get('attendees') or [])}]\n"
                f"Summary: {m.get('summary') or ''}"
            )
            if dec_text:
                entry += f"\nDecisions: {dec_text}"
            lines.append(entry)

        return results, {
            "meetings_context": "\n\n".join(lines),
            "meetings_count": len(meetings_list),
            "live_section": live_section,
        }

    def empty_response(self, extra: dict[str, Any]) -> dict[str, Any] | None:
        if extra.get("meetings_context") or extra.get("live_section"):
            return None
        return {
            "answer": "I couldn't find relevant information in your past meetings.",
            "confidence": "low",
            "sources": [],
        }

    def build_prompt(
        self, question: str, context_block: str, extra: dict[str, Any]
    ) -> str:
        meetings_ctx = extra.get("meetings_context", "")
        db_section = (
            f"\n\n--- ALL PAST MEETING SUMMARIES (from database) ---\n"
            f"{meetings_ctx}\n--- END OF MEETING SUMMARIES ---\n"
            if meetings_ctx
            else ""
        )
        return (
            f"Question: {question}\n\n"
            "Retrieved semantic context from past meetings (most relevant chunks):\n"
            f"{context_block or '(No semantic matches found)'}"
            f"{db_section}\n"
            f"{extra.get('live_section', '')}\n"
            "Answer the question conversationally based solely on the context above.\n"
            "You MUST format your response as a valid JSON object. Ensure all quotes inside strings are properly escaped. "
            "Do NOT include markdown code blocks or ```json wrappers. Just raw JSON:\n"
            '{{\n  "answer": "...",\n  "confidence": "high|medium|low",\n  "sources_used": [0, 1, 2]\n}}'
        )


_AGENT = MemoryAgent()
_build_context_block = _AGENT._build_context_block


async def run_memory_agent(
    question: str,
    org_id: str,
    user_id: str,
    filters: dict | None = None,
) -> dict:
    return await _AGENT.run(
        question=question, org_id=org_id, user_id=user_id, filters=filters
    )
