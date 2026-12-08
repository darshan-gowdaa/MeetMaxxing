"""Late-Join Agent — generates executive catch-up recaps for active calls."""

import logging
import time
from typing import Any

from ..core.redis_client import get_full_transcript
from .base import BaseAgent, CooldownResultCache

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT = """You are MeetMaxxing's Late-Join Agent. The user just asked for an executive recap of the meeting so far.
Analyze the transcript and provide a highly refined, concise summary covering:
- The main current topic.
- Key decisions made so far.
- Who said what (brief highlights).

Keep it extremely brief and professional. Do NOT output unnecessary details. Return ONLY a valid JSON object matching this schema. Do NOT include markdown code blocks or ```json wrappers. Just raw JSON:
{
  "recap": "2-3 sentences max.",
  "current_topic": "...",
  "key_decisions_so_far": ["...", "..."],
  "who_said_what": ["Speaker A: ...", "Speaker B: ..."]
}"""

_CACHE = CooldownResultCache(maxsize=500, ttl=300)
_last_recaps = _CACHE.results
_last_recap_times = _CACHE.times


def _format_transcript(chunks: list[dict[str, Any]]) -> str:
    if not chunks:
        return "No transcript yet."
    if len(chunks) > 80:
        older, recent = chunks[:-40], chunks[-40:]
        speakers = {c.get("speaker", "Speaker") for c in older}
        step = max(1, len(older) // 10)
        excerpts = [
            f"{c.get('speaker', 'Speaker')}: {c.get('text', '')[:80]}"
            for c in older[::step][:10]
        ]
        older_summary = (
            f"[Earlier {len(older)} utterances across {', '.join(speakers)}:\n"
            + "\n".join(excerpts)
            + "\n]"
        )
        recent_lines = "\n".join(
            f"{c.get('speaker', 'Unknown')}: {c.get('text', '')}" for c in recent
        )
        return f"{older_summary}\n{recent_lines}"
    return "\n".join(
        f"{c.get('speaker', 'Unknown')}: {c.get('text', '')}" for c in chunks
    )


class LateJoinAgent(BaseAgent):
    name = "LateJoinAgent"
    system_prompt = _SYSTEM_PROMPT
    max_tokens = 800

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        meeting_id: str = kwargs["meeting_id"]
        force: bool = bool(kwargs.get("force", False))
        user_id: str | None = kwargs.get("user_id")
        org_id: str | None = kwargs.get("org_id")

        now = time.time()
        cache_key = _CACHE.scoped_key(meeting_id, org_id)
        cached = _CACHE.get(cache_key)
        if not force and cached and (now - _CACHE.times.get(cache_key, 0.0) < 120):
            return cached

        chunks = await get_full_transcript(meeting_id, org_id=org_id)
        if not chunks:
            return {
                "recap": "No speech captured yet. Enable Captions (CC) in Google Meet.",
                "key_decisions_so_far": [],
                "current_topic": "Waiting for meeting to start...",
                "who_said_what": [],
            }

        prompt = (
            "Generate a late join recap for the following transcript:\n\n"
            f"{_format_transcript(chunks)}"
        )
        try:
            result, _, powered_by = await self.call_llm_json(
                prompt, bypass_cache=force, user_id=user_id
            )
            if isinstance(result, dict) and result.get("error"):
                raise RuntimeError(str(result.get("error")))
            if not result.get("recap") or "_raw" in result:
                result = {
                    "recap": "Meeting in progress. Ask another quick recap in a moment.",
                    "key_decisions_so_far": [],
                    "current_topic": "General Discussion",
                    "who_said_what": [],
                }
            else:
                _CACHE.set(cache_key, result, ts=now)
            result["powered_by"] = powered_by or "MeetMaxxing AI"
            return result
        except Exception as e:
            logger.error(f"[Late Join Agent] Error: {e}")
            return {
                "recap": "Unable to generate a recap right now. Please try again in a moment.",
                "key_decisions_so_far": [],
                "current_topic": "In progress",
                "who_said_what": [],
            }


_AGENT = LateJoinAgent()


async def generate_late_join_recap(
    meeting_id: str,
    force: bool = False,
    user_id: str | None = None,
    org_id: str | None = None,
) -> dict:
    return await _AGENT.run(
        meeting_id=meeting_id, force=force, user_id=user_id, org_id=org_id
    )
