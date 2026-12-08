"""Summary Agent — generates structured meeting intelligence after call end."""

from typing import Any

from ..core.redis_client import get_full_transcript
from .base import BaseAgent

_SYSTEM_PROMPT = """You are MeetMaxxing's Summary Agent. You extract structured meeting intelligence from transcripts.

Produce:
1. TITLE: A concise, professional, highly relevant 3-6 word title summarizing the meeting topic/outcomes. Do NOT use generic words like "Meeting" or "Google Meet". If the meeting is very short, empty, or lacks context, output empty string "".
2. SUMMARY: A clear 3-5 sentence executive summary of the meeting.
3. KEY_TOPICS: List of 2-5 main topics or tags discussed.
4. DECISIONS: List of decisions made. Each must have: text, decided_by (speaker name from transcript or "Team"), confidence (high/medium).
5. ACTION_ITEMS: List of tasks assigned. Each must have: text, owner (exact speaker name from transcript or "Unassigned"), due_date (if mentioned in YYYY-MM-DD or relative string, else null), priority (high/medium/low).
6. FOLLOW_UP: A follow-up intent object — does this meeting imply a next meeting or follow-up? Include: required (bool), suggested_topic, suggested_attendees.

CRITICAL RULES:
- EVEN IF THE MEETING IS EXTREMELY SHORT OR CONTAINS ONLY A FEW WORDS, YOU MUST PROVIDE A 'summary'. (e.g., 'The meeting was brief with limited context.').
- Granularity: Break down grouped or list-like tasks into separate, individual action items.
- Every decision must cite the exact speaker name from the transcript. If unclear, use "Team".
- Every action item must cite an owner from the transcript. Never invent owners.
- Dates/deadlines must be as stated in transcript — never assume.
- If a decision is ambiguous or debated without conclusion, mark confidence "medium".
- Do NOT fabricate commitments that aren't clearly stated.

Respond ONLY in this exact JSON schema. Do NOT include markdown code blocks or ```json wrappers. Just raw JSON:
{
  "title": "3-6 word descriptive topic title or empty if short/no context",
  "summary": "...",
  "key_topics": ["Topic 1", "Topic 2"],
  "decisions": [
    {"text": "...", "decided_by": "...", "confidence": "high|medium"}
  ],
  "action_items": [
    {"text": "...", "owner": "...", "due_date": null, "priority": "high|medium|low"}
  ],
  "follow_up": {
    "required": true,
    "suggested_topic": "...",
    "suggested_attendees": ["..."]
  }
}"""


class SummaryAgent(BaseAgent):
    name = "SummaryAgent"
    system_prompt = _SYSTEM_PROMPT
    max_tokens = 4096
    bypass_cache = True

    @staticmethod
    def build_system_prompt(
        summary_style: str = "concise",
        language: str = "en",
        extract_actions: bool = True,
    ) -> str:
        style_notes = {
            "detailed": "- SUMMARY STYLE: Provide an in-depth, comprehensive multi-paragraph summary covering all discussions, context, arguments, and outcomes.",
            "action-focused": "- SUMMARY STYLE: Provide a high-density, action-oriented briefing strictly prioritizing deliverables, owners, timeline constraints, and decisions.",
        }
        additions = [
            style_notes.get(
                summary_style,
                "- SUMMARY STYLE: Provide a clear, high-level 3-5 sentence executive summary.",
            )
        ]
        if language and language.lower() not in {"en", "english"}:
            additions.append(
                f"- LANGUAGE REQUIREMENT: Produce all descriptive output fields (title, summary, key_topics, decisions.text, action_items.text) in the target language code '{language}'."
            )
        if not extract_actions:
            additions.append(
                "- ACTION ITEMS: Action item extraction is disabled by user settings. Return an empty list for 'action_items': []."
            )
        return (
            _SYSTEM_PROMPT
            + "\n\nUSER CONFIGURATION DIRECTIVES:\n"
            + "\n".join(additions)
        )

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        meeting_id: str = kwargs["meeting_id"]
        title: str = kwargs.get("title", "")
        attendees: list[str] | None = kwargs.get("attendees")
        utterances: list[dict] | None = kwargs.get("utterances")
        user_id: str | None = kwargs.get("user_id")
        org_id: str | None = kwargs.get("org_id")
        summary_style: str = kwargs.get("summary_style", "concise")
        language: str = kwargs.get("language", "en")
        extract_actions: bool = bool(kwargs.get("extract_actions", True))

        if not utterances:
            utterances = await get_full_transcript(meeting_id, org_id=org_id)

        transcript_text = self.format_timestamped_transcript(
            utterances, empty_text="No transcript available.", unwrap_json=True
        )
        prompt = (
            f"Meeting: {title or 'Untitled'}\n"
            f"Attendees: {', '.join(attendees or []) or 'Unknown'}\n"
            f"Duration: {len(utterances)} utterances recorded\n\n"
            f"Full transcript:\n{transcript_text}\n\n"
            "Extract the structured meeting intelligence as per instructions."
        )

        try:
            result, _, powered_by = await self.call_llm_json(
                prompt,
                system_instruction=self.build_system_prompt(
                    summary_style, language, extract_actions
                ),
                user_id=user_id,
            )
            result.setdefault("title", "")
            result.setdefault(
                "summary",
                "The meeting was too brief or context was limited, but it has been successfully logged.",
            )
            result.setdefault("decisions", [])
            result.setdefault("action_items", [])
            if not extract_actions:
                result["action_items"] = []
            result.setdefault("follow_up", {"required": False})
            result["powered_by"] = powered_by
        except Exception as e:
            result = {
                "title": "",
                "summary": "An error occurred while generating the meeting summary. Please try reprocessing.",
                "decisions": [],
                "action_items": [],
                "follow_up": {"required": False},
                "error": str(e)[:200],
                "powered_by": "All LLM Fallbacks Failed",
            }

        result["meeting_id"] = meeting_id
        result["utterance_count"] = len(utterances)
        result["raw_transcript"] = transcript_text
        return result


_AGENT = SummaryAgent()
_build_system_prompt = SummaryAgent.build_system_prompt


def _format_full_transcript(utterances: list[dict]) -> str:
    return SummaryAgent.format_timestamped_transcript(
        utterances, empty_text="No transcript available.", unwrap_json=True
    )


async def run_summary_agent(
    meeting_id: str,
    title: str = "",
    attendees: list[str] | None = None,
    utterances: list[dict] | None = None,
    user_id: str | None = None,
    org_id: str | None = None,
    summary_style: str = "concise",
    language: str = "en",
    extract_actions: bool = True,
) -> dict:
    return await _AGENT.run(
        meeting_id=meeting_id,
        title=title,
        attendees=attendees,
        utterances=utterances,
        user_id=user_id,
        org_id=org_id,
        summary_style=summary_style,
        language=language,
        extract_actions=extract_actions,
    )
