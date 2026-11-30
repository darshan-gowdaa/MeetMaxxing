"""
Realtime Agent — runs on a rolling timer during live meetings.

Trigger: Every REALTIME_CADENCE_SECONDS while meeting is active
Input:   Last N minutes of transcript (rolling window from Redis)
Output:  {suggestions: [], risks: [], next_question: str}
Model:   Gemini Flash (fast + cheap for frequent calls)
Governed by Lyzr light guardrail
"""

import time
from cachetools import TTLCache
from loguru import logger

from ..core.config import settings
from ..core.redis_client import get_transcript_window
from ..core.utils import parse_json_clean

# In-process state bounded by TTLCache (evicts stale meetings after 1 hour)
_last_call_times: TTLCache[str, float] = TTLCache(maxsize=1000, ttl=3600)
_last_results: TTLCache[str, dict] = TTLCache(maxsize=1000, ttl=3600)
_last_chunk_counts: TTLCache[str, int] = TTLCache(maxsize=1000, ttl=3600)
_consecutive_unchanged: TTLCache[str, int] = TTLCache(maxsize=1000, ttl=3600)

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


def _format_window(chunks: list[dict]) -> str:
    """Format transcript chunks into readable text for the LLM."""
    if not chunks:
        return "No transcript yet."
    lines = []
    for chunk in chunks:
        raw_ts = chunk.get("timestamp_ms")
        try:
            ts = max(0, int(raw_ts if raw_ts is not None else 0))
        except (TypeError, ValueError):
            ts = 0
        mins = ts // 60000
        secs = (ts % 60000) // 1000
        lines.append(
            f"[{mins:02d}:{secs:02d}] {chunk.get('speaker') or 'Unknown'}: {chunk.get('text') or ''}"
        )
    return "\n".join(lines)


async def run_realtime_agent(
    meeting_id: str,
    context: dict | None = None,
    force: bool = False,
    user_id: str | None = None,
) -> dict:
    """
    Main entry point — fetch rolling window, call fallback pipeline, return suggestions.
    context: optional dict with meeting title, attendees, agenda for richer suggestions.
    """
    user_id = user_id or (context or {}).get("user_id")
    org_id = (context or {}).get("org_id") or None
    cache_key = f"{org_id}:{meeting_id}" if org_id else meeting_id
    raw_chunks = await get_transcript_window(
        meeting_id,
        last_n=settings.REALTIME_WINDOW_MINUTES * 20,
        org_id=org_id,
    )
    # Prefer DOM caption chunks; if none, use audio-transcribed chunks as fallback
    dom_chunks = [c for c in raw_chunks if c.get("source") != "audio"]
    chunks = dom_chunks if dom_chunks else raw_chunks

    # Fall back to DB transcript_data if Redis rolling window is empty
    if not chunks:
        try:
            from ..core.database import get_meeting_record, get_supabase_admin

            m_rec = get_meeting_record(get_supabase_admin(), meeting_id, org_id)
            if m_rec and m_rec.get("transcript_data"):
                chunks = list(m_rec.get("transcript_data") or [])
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
    last_time = _last_call_times.get(cache_key, 0.0)
    last_count = _last_chunk_counts.get(cache_key, 0)

    if len(chunks) == last_count:
        _consecutive_unchanged[cache_key] = _consecutive_unchanged.get(cache_key, 0) + 1
    else:
        _consecutive_unchanged[cache_key] = 0

    unchanged_count = _consecutive_unchanged.get(cache_key, 0)
    adaptive_delay = 45.0 if unchanged_count >= 3 else 28.0

    if not force and (now - last_time < adaptive_delay or len(chunks) == last_count):
        if cache_key in _last_results:
            return _last_results[cache_key]
    if force and (now - last_time < 6.0):
        if cache_key in _last_results:
            return _last_results[cache_key]

    transcript_text = _format_window(chunks)

    context_block = ""
    if context:
        context_block = (
            f"Meeting context:\n"
            f"- Title: {context.get('title', 'Unknown')}\n"
            f"- Attendees: {', '.join(context.get('attendees', []))}\n"
            f"- Agenda: {context.get('agenda', 'None provided')}\n\n"
        )

    # Fetch uploaded context documents scoped to the meeting's org
    uploaded_context = ""
    try:
        from ..memory.embeddings import embed_text
        from ..memory.qdrant_client import search_memories
        from ..memory.schemas import MemoryFilter, MemoryType

        org_id = (context or {}).get("org_id", "")
        if org_id:
            # use document embedding cache for meeting context overview query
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
                uploaded_context = (
                    "\n\nUploaded Meeting Context Documents:\n"
                    + "\n".join(r.text for r in context_res)
                )
    except Exception as e:
        logger.debug("[Realtime Agent] Could not fetch uploaded context: {}", e)

    prompt = f"{context_block}{uploaded_context}\nNew transcript utterances:\n{transcript_text}"

    try:
        from ..core.llm_fallback import generate_content_with_fallback

        raw, powered_by = await generate_content_with_fallback(
            prompt=prompt,
            system_instruction=_SYSTEM_PROMPT,
            response_format_json=True,
            bypass_cache=force,
            max_tokens=600,
            user_id=user_id,
        )
        result = parse_json_clean(raw or "{}")
        if not isinstance(result, dict):
            result = {}
        result["powered_by"] = powered_by
    except Exception as e:
        logger.error("[Realtime Agent] LLM failed: {}", e)
        if cache_key in _last_results and _last_results[cache_key].get("suggestions"):
            return _last_results[cache_key]
        return {
            "meeting_id": meeting_id,
            "error": "AI temporarily unavailable. Insights will auto-refresh shortly.",
            "suggestions": ["Listening for conversation updates..."],
            "risks": [],
            "next_questions": ["Waiting for discussion context..."],
            "transcript_chunks": len(chunks),
            "powered_by": "Error",
        }

    from ..services.guardrails import validate_realtime_output

    raw_suggs = result.get("suggestions") or []
    if isinstance(raw_suggs, str):
        raw_suggs = [raw_suggs]
    validated_suggs = validate_realtime_output(raw_suggs, transcript_text)

    # Intelligent fallback if LLM returned empty list
    final_suggs = [str(s).strip() for s in validated_suggs if s and str(s).strip()]
    if not final_suggs:
        final_suggs = [
            "Acknowledge the points made so far and ask the speaker to elaborate on next steps.",
            "Summarize key takeaways to ensure team alignment before moving to the next topic.",
        ]

    raw_risks = result.get("risks") or []
    if isinstance(raw_risks, str):
        raw_risks = [raw_risks]

    raw_nq = result.get("next_questions") or result.get("next_question") or []
    if isinstance(raw_nq, str):
        raw_nq = [raw_nq]
    final_nq = [str(q).strip() for q in raw_nq if q and str(q).strip()]
    if not final_nq:
        final_nq = [
            "What is the expected timeline and primary owner for this milestone?",
            "Are there any immediate blockers or dependencies we need to resolve?",
        ]

    res = {
        "meeting_id": meeting_id,
        "suggestions": final_suggs,
        "risks": [str(r).strip() for r in raw_risks if r and str(r).strip()],
        "next_questions": final_nq,
        "transcript_chunks": len(chunks),
        "powered_by": result.get("powered_by", "Unknown API"),
    }
    _last_call_times[cache_key] = now
    _last_chunk_counts[cache_key] = len(chunks)
    _last_results[cache_key] = res
    return res
