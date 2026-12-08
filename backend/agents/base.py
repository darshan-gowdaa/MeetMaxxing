"""Shared OOP agent base classes, RAG template workflow, and cooldown caches."""

from abc import ABC, abstractmethod
import asyncio
import json
import re
import time
from typing import Any

from cachetools import TTLCache
from loguru import logger

from ..core.utils import parse_json_clean


class CooldownResultCache:
    """Bounded org-scoped cooldown cache for periodic / rate-guarded agents."""

    def __init__(self, maxsize: int = 1000, ttl: float = 3600.0) -> None:
        self.results: TTLCache[str, dict] = TTLCache(maxsize=maxsize, ttl=ttl)
        self.times: TTLCache[str, float] = TTLCache(maxsize=maxsize, ttl=ttl)
        self.counts: TTLCache[str, int] = TTLCache(maxsize=maxsize, ttl=ttl)
        self.unchanged: TTLCache[str, int] = TTLCache(maxsize=maxsize, ttl=ttl)

    @staticmethod
    def scoped_key(meeting_id: str, org_id: str | None) -> str:
        return f"{org_id}:{meeting_id}" if org_id else meeting_id

    def get(self, key: str) -> dict | None:
        return self.results.get(key)

    def set(
        self, key: str, result: dict, count: int | None = None, ts: float | None = None
    ) -> None:
        self.results[key] = result
        self.times[key] = ts if ts is not None else time.time()
        if count is not None:
            self.counts[key] = count


class BaseAgent(ABC):
    """Abstract base class for MeetMaxxing AI agents."""

    name: str = "BaseAgent"
    system_prompt: str = ""
    temperature: float = 0.3
    max_tokens: int = 600
    response_format_json: bool = True
    bypass_cache: bool = False

    @staticmethod
    async def run_db(fn: Any) -> Any:
        return await asyncio.to_thread(fn)

    @staticmethod
    def extract_text(raw_text: Any) -> str:
        """Unwrap structured AI-refined dialog JSON if embedded inside chunk text."""
        text = raw_text or ""
        if not isinstance(text, str):
            return str(text)
        stripped = text.strip()
        if stripped.startswith("["):
            try:
                parsed = json.loads(text)
                if isinstance(parsed, list):
                    parts = [
                        (
                            item.get("text")
                            or item.get("utterance")
                            or item.get("raw_text")
                            or item.get("refined_text")
                            or ""
                        )
                        if isinstance(item, dict)
                        else str(item)
                        for item in parsed
                    ]
                    joined = " ".join(p for p in parts if p)
                    if joined:
                        return joined
            except Exception:
                pass
        elif stripped.startswith("{"):
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict):
                    if isinstance(parsed.get("dialog_turn"), list):
                        return " ".join(
                            t.get("refined_text") or t.get("raw_text") or ""
                            for t in parsed["dialog_turn"]
                            if t.get("refined_text") or t.get("raw_text")
                        )
                    return str(parsed.get("text") or parsed.get("utterance") or text)
            except Exception:
                pass
        return text

    @classmethod
    def format_timestamped_transcript(
        cls,
        chunks: list[dict[str, Any]],
        empty_text: str = "No transcript yet.",
        unwrap_json: bool = False,
    ) -> str:
        if not chunks:
            return empty_text
        lines = []
        for chunk in chunks:
            raw_ts = chunk.get("timestamp_ms")
            try:
                ts = max(0, int(raw_ts if raw_ts is not None else 0))
            except (TypeError, ValueError):
                ts = 0
            mins = ts // 60000
            secs = (ts % 60000) // 1000
            text = (
                cls.extract_text(chunk.get("text", ""))
                if unwrap_json
                else (chunk.get("text") or "")
            )
            lines.append(
                f"[{mins:02d}:{secs:02d}] {chunk.get('speaker') or 'Unknown'}: {text}"
            )
        return "\n".join(lines) if lines else empty_text

    async def call_llm_json(
        self,
        prompt: str,
        *,
        user_id: str | None = None,
        system_instruction: str | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        bypass_cache: bool | None = None,
    ) -> tuple[dict[str, Any], str, str]:
        """Call fallback/BYOK router with JSON output and parse into a dict."""
        from ..core.llm_fallback import generate_content_with_fallback

        raw, powered_by = await generate_content_with_fallback(
            prompt=prompt,
            system_instruction=(
                system_instruction
                if system_instruction is not None
                else self.system_prompt
            ),
            temperature=temperature if temperature is not None else self.temperature,
            max_tokens=max_tokens if max_tokens is not None else self.max_tokens,
            response_format_json=self.response_format_json,
            bypass_cache=bypass_cache
            if bypass_cache is not None
            else self.bypass_cache,
            user_id=user_id,
        )
        parsed = parse_json_clean(raw or "{}")
        return (parsed if isinstance(parsed, dict) else {}), (raw or ""), powered_by

    @abstractmethod
    async def run(self, **kwargs: Any) -> dict[str, Any]:
        """Execute this agent's primary workflow."""


class BaseRagAgent(BaseAgent):
    """Template method base for RAG Q&A agents with groundedness guardrail checks."""

    temperature = 0.2
    max_tokens = 1024
    error_answer = "An error occurred while querying knowledge. Please try again."
    include_total_retrieved = False

    def _format_context_item(self, idx: int, r: Any) -> tuple[str, dict[str, Any]]:
        raise NotImplementedError

    def _build_context_block(
        self, results: list[Any]
    ) -> tuple[str, list[dict[str, Any]]]:
        lines, sources = [], []
        for i, r in enumerate(results):
            line, src = self._format_context_item(i, r)
            lines.append(line)
            sources.append(src)
        return "\n\n".join(lines), sources

    @abstractmethod
    async def retrieve(
        self, question: str, org_id: str, user_id: str, filters: dict[str, Any]
    ) -> tuple[list[Any], dict[str, Any]]:
        """Return (vector_results, extra_meta)."""

    @abstractmethod
    def build_prompt(
        self, question: str, context_block: str, extra: dict[str, Any]
    ) -> str:
        """Assemble grounded prompt for the retrieved context."""

    def empty_response(self, extra: dict[str, Any]) -> dict[str, Any] | None:
        return None

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        question: str = kwargs["question"]
        org_id: str = kwargs["org_id"]
        user_id: str = kwargs["user_id"]
        filters: dict[str, Any] = kwargs.get("filters") or {}

        results, extra = await self.retrieve(question, org_id, user_id, filters)
        early = self.empty_response(extra)
        if early is not None and not results:
            return early

        context_block, sources = self._build_context_block(results)
        prompt = self.build_prompt(question, context_block, extra)

        try:
            result, raw, powered_by = await self.call_llm_json(prompt, user_id=user_id)
            if isinstance(result, dict) and result.get("error"):
                raise RuntimeError(str(result.get("error")))
            if not result or "_raw" in result:
                fallback_text = (
                    result.get("_raw") if isinstance(result, dict) else ""
                ) or raw.strip()
                result = {
                    "answer": fallback_text or self.error_answer,
                    "confidence": "low",
                    "sources_used": [],
                }
        except Exception as exc:
            logger.warning("[RAG Agent] Failed generating answer: {}", exc)
            out: dict[str, Any] = {
                "answer": self.error_answer,
                "confidence": "low",
                "sources": sources,
                "powered_by": "MeetMaxxing AI",
            }
            if self.include_total_retrieved:
                out["total_retrieved"] = len(results)
            return out

        used_indices = result.get("sources_used", list(range(len(sources))))
        if not isinstance(used_indices, list):
            used_indices = []
        cited_sources = [
            sources[i]
            for i in used_indices
            if isinstance(i, int) and not isinstance(i, bool) and 0 <= i < len(sources)
        ]

        from ..services.guardrails import validate_memory_output

        guardrail_res = await validate_memory_output(
            answer=result.get("answer", ""), sources=cited_sources
        )
        final_answer = guardrail_res.cleaned_output.get(
            "answer", result.get("answer", "")
        )
        final_answer = re.sub(r"\[Context\s*[\d,\s]*\]", "", final_answer).strip()

        out = {
            "answer": final_answer,
            "confidence": result.get("confidence", "low"),
            "sources": cited_sources,
            "powered_by": powered_by or "MeetMaxxing AI",
            "guardrail_score": guardrail_res.score,
            "guardrail_valid": guardrail_res.valid,
        }
        if self.include_total_retrieved:
            out["total_retrieved"] = len(results) + int(extra.get("meetings_count", 0))
        return out
