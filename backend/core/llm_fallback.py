"""Multi-provider LLM router with OOP fallback strategies, circuit breaking, and caching."""

from abc import ABC, abstractmethod
import asyncio
from dataclasses import dataclass, field
import json
import time
from typing import Any, ClassVar

import httpx
from cachetools import TTLCache
from loguru import logger

from .config import settings
from .rate_limiter import rate_limiter

_http_client: httpx.AsyncClient | None = None
_http_client_loop: asyncio.AbstractEventLoop | None = None
_DISCOVERED_MODELS_CACHE: TTLCache[str, list[dict[str, Any]]] = TTLCache(
    maxsize=32, ttl=600.0
)
_openrouter_credits_low_until: float = 0.0

_PLACEHOLDER_KEYS = frozenset(
    {
        "",
        "your-gemini-api-key",
        "mock-key",
        "your-groq-key",
        "your-openrouter-key",
        "your-perplexity-key",
    }
)


def get_http_client() -> httpx.AsyncClient:
    global _http_client, _http_client_loop
    loop = asyncio.get_running_loop()
    if _http_client is None or _http_client.is_closed or _http_client_loop is not loop:
        # httpx.AsyncClient is loop-bound; recreate if the running loop changed.
        _http_client = httpx.AsyncClient(
            timeout=httpx.Timeout(connect=3.0, read=20.0, write=5.0, pool=5.0)
        )
        _http_client_loop = loop
    return _http_client


def _is_placeholder(key: str) -> bool:
    return not key or key.strip() in _PLACEHOLDER_KEYS


def _build_messages(system_instruction: str, prompt: str) -> list[dict]:
    msgs = []
    if system_instruction:
        msgs.append({"role": "system", "content": system_instruction})
    msgs.append({"role": "user", "content": prompt})
    return msgs


async def _discover_models_via_http(
    provider_id: str, http_client: httpx.AsyncClient, key: str
) -> list[dict[str, Any]]:
    """Dynamically fetch, filter, and intelligence-sort models for a fallback provider."""
    from ..services.api_keys_adapters import REGISTRY, sort_and_enrich_models

    cache_key = f"{provider_id}:{hash(key.strip())}"
    cached = _DISCOVERED_MODELS_CACHE.get(cache_key)
    if cached is not None:
        return cached

    adapter = REGISTRY.get(provider_id)
    if not adapter:
        return []

    parsed: list[dict[str, Any]] = []
    try:
        if provider_id == "openrouter":
            res = await http_client.get(
                "https://openrouter.ai/api/v1/models",
                headers={"Authorization": f"Bearer {key.strip()}"},
                timeout=6.0,
            )
            if res.status_code == 200:
                for item in res.json().get("data", []):
                    p = adapter._parse_model_item(item)
                    if p:
                        parsed.append(p)
        elif provider_id == "groq":
            res = await http_client.get(
                "https://api.groq.com/openai/v1/models",
                headers={"Authorization": f"Bearer {key.strip()}"},
                timeout=5.0,
            )
            if res.status_code == 200:
                for item in res.json().get("data", []):
                    p = adapter._parse_model_item(item)
                    if p:
                        parsed.append(p)
        elif provider_id == "perplexity":
            res = await http_client.get(
                "https://api.perplexity.ai/models",
                headers={"Authorization": f"Bearer {key.strip()}"},
                timeout=5.0,
            )
            if res.status_code == 200:
                for item in res.json().get("data", []):
                    p = adapter._parse_model_item(item)
                    if p:
                        parsed.append(p)
            if not parsed:
                parsed = await adapter.fetch_models(key, verify=False)
        else:
            parsed = await adapter.fetch_models(key, verify=False)
    except Exception as e:
        logger.debug("[LLM Fallback] {} model discovery failed: {}", provider_id, e)

    ranked = sort_and_enrich_models(parsed) if parsed else []
    if ranked:
        _DISCOVERED_MODELS_CACHE[cache_key] = ranked
    return ranked


async def _discover_groq_models(http_client: httpx.AsyncClient, key: str) -> list[str]:
    """Query enabled Groq models for the active key and return ranked chat IDs."""
    ranked = await _discover_models_via_http("groq", http_client, key)
    return [m["id"] for m in ranked[:6]]


async def _call_openai_compat_detailed(
    http_client: httpx.AsyncClient,
    url: str,
    key: str,
    model: str,
    messages: list[dict],
    temperature: float,
    max_tokens: int,
    response_format_json: bool,
    extra_headers: dict | None = None,
    provider: str = "",
    timeout: float = 8.0,
) -> tuple[str | None, int | None, str | None]:
    """Invoke any OpenAI-compatible chat completions endpoint with adaptive parameter fallback."""
    use_completion_param = "api.groq.com" in url
    payload: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
        ("max_completion_tokens" if use_completion_param else "max_tokens"): max_tokens,
    }
    if response_format_json:
        payload["response_format"] = {"type": "json_object"}

    headers = {
        "Authorization": f"Bearer {key.strip()}",
        "Content-Type": "application/json",
    }
    if extra_headers:
        headers.update(extra_headers)

    try:
        res = await http_client.post(
            url, headers=headers, json=payload, timeout=timeout
        )
        # Adapt automatically for reasoning/newer OpenAI models that reject max_tokens or custom temperature
        if res.status_code == 400:
            low_body = (res.text or "").lower()
            retried_payload = dict(payload)
            changed = False
            if "max_completion_tokens" in low_body and "max_tokens" in retried_payload:
                retried_payload["max_completion_tokens"] = retried_payload.pop(
                    "max_tokens"
                )
                changed = True
            elif (
                "max_tokens" in low_body and "max_completion_tokens" in retried_payload
            ):
                retried_payload["max_tokens"] = retried_payload.pop(
                    "max_completion_tokens"
                )
                changed = True
            if "temperature" in low_body and "temperature" in retried_payload:
                retried_payload.pop("temperature", None)
                changed = True
            if changed:
                res = await http_client.post(
                    url, headers=headers, json=retried_payload, timeout=timeout
                )

        if res.status_code == 200:
            raw_content = (
                res.json().get("choices", [{}])[0].get("message", {}).get("content", "")
            )
            if isinstance(raw_content, list):
                text = "".join(
                    str(part.get("text", ""))
                    for part in raw_content
                    if isinstance(part, dict)
                    and part.get("type") != "thinking"
                    and part.get("text")
                )
            else:
                text = str(raw_content or "")
            return (
                (text.strip() if text else None),
                200,
                (None if text and text.strip() else "Empty completion"),
            )
        err_preview = res.text[:150]
        if res.status_code == 429:
            rate_limiter.record_failure(provider)
            logger.warning("[LLM Fallback] {} rate limited (429)", provider)
        else:
            logger.warning(
                "[LLM Fallback] {} error {}: {}",
                provider,
                res.status_code,
                err_preview,
            )
        return None, res.status_code, f"HTTP {res.status_code}: {err_preview}"
    except Exception as e:
        logger.warning("[LLM Fallback] {} network error: {}", provider, e)
        return None, None, f"{type(e).__name__}: {e}"


async def _call_openai_compat(
    http_client: httpx.AsyncClient,
    url: str,
    key: str,
    model: str,
    messages: list[dict],
    temperature: float,
    max_tokens: int,
    response_format_json: bool,
    extra_headers: dict | None = None,
    provider: str = "",
    timeout: float = 8.0,
) -> str | None:
    text, _, _ = await _call_openai_compat_detailed(
        http_client,
        url,
        key,
        model,
        messages,
        temperature,
        max_tokens,
        response_format_json,
        extra_headers=extra_headers,
        provider=provider,
        timeout=timeout,
    )
    return text


@dataclass(frozen=True)
class FallbackRequest:
    prompt: str
    system_instruction: str
    temperature: float
    max_tokens: int
    response_format_json: bool
    user_id: str | None
    http_client: httpx.AsyncClient
    messages: list[dict] = field(init=False)

    def __post_init__(self) -> None:
        object.__setattr__(
            self, "messages", _build_messages(self.system_instruction, self.prompt)
        )


class FallbackProvider(ABC):
    """Base strategy for a single provider tier inside `LLMRouter`."""

    provider_id: str = ""
    display_name: str = ""

    def _get_api_key(self) -> str:
        return ""

    async def execute(
        self, req: FallbackRequest, errors: list[str]
    ) -> tuple[str, str] | None:
        key = self._get_api_key()
        if _is_placeholder(key) or not await rate_limiter.acquire(
            self.provider_id, wait=False
        ):
            errors.append(f"{self.display_name}: skipped (no key or degraded)")
            return None
        return await self._invoke(req, key, errors)

    @abstractmethod
    async def _invoke(
        self, req: FallbackRequest, key: str, errors: list[str]
    ) -> tuple[str, str] | None:
        """Attempt generation and return (text, provider_label) on success."""


class ByokFallbackProvider:
    """User-owned BYOK tier resolved dynamically on demand; never silently leaks manual mode."""

    async def execute(self, req: FallbackRequest) -> tuple[tuple[str, str] | None, str]:
        if not req.user_id:
            return None, "smart"
        try:
            from . import byok as byok_mod

            if byok_mod.resolve_user_byok is not byok_mod.ByokResolver.resolve:
                byok_cfg = await byok_mod.resolve_user_byok(req.user_id)
                mode = "manual" if byok_cfg else "smart"
            else:
                byok_cfg, mode = await byok_mod.resolve_user_byok_with_mode(req.user_id)

            if mode != "manual":
                return None, mode
            if not byok_cfg:
                return None, "manual"

            b_provider = byok_cfg["provider"]
            b_model = (byok_cfg.get("model") or "").strip()
            b_key = byok_cfg["api_key"]

            candidate_models: list[str] = []
            if b_model:
                candidate_models.append(b_model)
            discovered = await byok_mod.resolve_provider_models(
                b_provider, b_key, exclude=set(candidate_models)
            )
            candidate_models.extend(discovered[:2])
            if not candidate_models:
                candidate_models.append("")

            for attempt_model in candidate_models:
                logger.info(
                    "[LLM BYOK] Routing request to user key for provider={}, model={}",
                    b_provider,
                    attempt_model or "auto",
                )
                byok_text = await byok_mod.call_byok_provider(
                    http_client=req.http_client,
                    provider=b_provider,
                    model=attempt_model,
                    api_key=b_key,
                    prompt=req.prompt,
                    system_instruction=req.system_instruction,
                    temperature=req.temperature,
                    max_tokens=req.max_tokens,
                    response_format_json=req.response_format_json,
                )
                if byok_text:
                    label_model = attempt_model or b_model or "default"
                    return (
                        byok_text,
                        f"BYOK: {b_provider.capitalize()} ({label_model})",
                    ), "manual"
            logger.warning(
                "[LLM BYOK] All candidate models failed on user {} key in manual mode.",
                b_provider,
            )
            return None, f"manual:{b_provider}"
        except Exception as byok_err:
            logger.warning(
                "[LLM BYOK] Error in BYOK resolution/execution: {}", byok_err
            )
            return None, "manual"


class GeminiFallbackProvider(FallbackProvider):
    provider_id = "gemini"
    display_name = "Gemini"

    def _get_api_key(self) -> str:
        return settings.GEMINI_API_KEY

    async def _invoke(
        self, req: FallbackRequest, key: str, errors: list[str]
    ) -> tuple[str, str] | None:
        from .byok import GoogleByokClient
        from ..services.api_keys_adapters import (
            _normalize_http_response,
            call_gemini_via_relay,
            extract_gemini_text,
            is_google_direct_blocked,
            mark_google_direct_blocked,
        )

        clean_key = key.strip().strip('"').strip("'")
        discovered = [
            m["id"]
            for m in await _discover_models_via_http(
                "google", req.http_client, clean_key
            )
        ]
        # Prefer balanced/flash models first for lower latency in the system fallback pool
        flash_first = [m for m in discovered if "flash" in m.lower()]
        others = [m for m in discovered if m not in flash_first]
        configured = (settings.GEMINI_FLASH_MODEL or "").strip().removeprefix("models/")
        candidates = list(
            dict.fromkeys(([configured] if configured else []) + flash_first + others)
        )[:4]
        if not candidates:
            errors.append("Gemini: no live chat models discovered")
            return None

        for g_model in candidates:
            clean_model = g_model.removeprefix("models/")
            rest_body = GoogleByokClient._build_rest_body(
                clean_model,
                req.prompt,
                req.system_instruction,
                req.temperature,
                req.max_tokens,
                req.response_format_json,
            )
            try:
                res: httpx.Response | None = None
                if is_google_direct_blocked():
                    res = await call_gemini_via_relay(
                        f"models/{clean_model}:generateContent",
                        clean_key,
                        method="POST",
                        json_body=rest_body,
                        timeout=12.0,
                        client=req.http_client,
                    )
                else:
                    res = await req.http_client.post(
                        f"https://generativelanguage.googleapis.com/v1beta/models/{clean_model}:generateContent",
                        headers={
                            "x-goog-api-key": clean_key,
                            "Content-Type": "application/json",
                        },
                        json=rest_body,
                        timeout=12.0,
                    )
                    if res.status_code != 200:
                        _, err_code, _ = _normalize_http_response(
                            res.status_code, res.text
                        )
                        if err_code == "location_unsupported":
                            mark_google_direct_blocked()
                            relay_res = await call_gemini_via_relay(
                                f"models/{clean_model}:generateContent",
                                clean_key,
                                method="POST",
                                json_body=rest_body,
                                timeout=12.0,
                                client=req.http_client,
                            )
                            if relay_res is not None:
                                res = relay_res

                if res is None:
                    errors.append(f"Gemini ({clean_model}): relay unavailable")
                    continue
                if res.status_code == 200:
                    text = extract_gemini_text(res.json())
                    if text:
                        rate_limiter.record_success(self.provider_id)
                        return text, f"MeetMaxxing AI (Gemini - {clean_model})"
                    errors.append(f"Gemini ({clean_model}): empty response")
                    continue
                _, err_code, err_msg = _normalize_http_response(
                    res.status_code, res.text
                )
                errors.append(
                    f"Gemini ({clean_model}): HTTP {res.status_code} {err_msg}"
                )
                if err_code in ("insufficient_quota", "rate_limit_exceeded"):
                    rate_limiter.record_failure(self.provider_id, is_quota=True)
                    break
            except Exception as inner_e:
                errors.append(
                    f"Gemini ({clean_model}): {type(inner_e).__name__}: {inner_e}"
                )
                logger.warning(
                    "[LLM Fallback] Gemini ({}) failed: {!r}", clean_model, inner_e
                )
        return None


class OpenAICompatFallbackProvider(FallbackProvider):
    """Shared execution skeleton for OpenRouter, Groq, and Perplexity pools."""

    url: str = ""
    timeout: float = 8.0
    extra_headers: dict[str, str] | None = None

    async def _models_for_request(self, req: FallbackRequest, key: str) -> list[str]:
        return []

    def _use_json_format(self, req: FallbackRequest, model: str) -> bool:
        return req.response_format_json

    def _effective_max_tokens(self, req: FallbackRequest) -> int:
        return req.max_tokens

    def _label_for_model(self, model: str) -> str:
        return f"MeetMaxxing AI ({self.display_name} - {model})"

    def _on_failed_attempt(
        self,
        model: str,
        status_code: int | None,
        err_detail: str | None,
    ) -> None:
        pass

    async def _invoke(
        self, req: FallbackRequest, key: str, errors: list[str]
    ) -> tuple[str, str] | None:
        models = await self._models_for_request(req, key)
        max_tokens = self._effective_max_tokens(req)
        had_quota_err = False

        for m in models:
            if not self._should_attempt_model(m):
                continue
            try:
                text, status_code, err_detail = await _call_openai_compat_detailed(
                    req.http_client,
                    self.url,
                    key,
                    m,
                    req.messages,
                    req.temperature,
                    max_tokens,
                    self._use_json_format(req, m),
                    extra_headers=self.extra_headers,
                    provider=self.provider_id,
                    timeout=self.timeout,
                )
                if text:
                    rate_limiter.record_success(self.provider_id)
                    return text, self._label_for_model(m)
                if err_detail:
                    errors.append(f"{self.display_name} ({m}): {err_detail}")
                if status_code in (401, 402, 429) or (
                    err_detail and "quota" in err_detail.lower()
                ):
                    had_quota_err = True
                self._on_failed_attempt(m, status_code, err_detail)
            except Exception as e:
                errors.append(f"{self.display_name} ({m}): {e}")

        rate_limiter.record_failure(self.provider_id, is_quota=had_quota_err)
        return None

    def _should_attempt_model(self, model: str) -> bool:
        return True


class OpenRouterFallbackProvider(OpenAICompatFallbackProvider):
    provider_id = "openrouter"
    display_name = "OpenRouter"
    url = "https://openrouter.ai/api/v1/chat/completions"
    timeout = 8.0
    extra_headers: ClassVar[dict[str, str]] = {
        "HTTP-Referer": "https://meetmaxxing.vercel.app",
        "X-Title": "MeetMaxxing",
    }

    def _get_api_key(self) -> str:
        return settings.OPENROUTER_API_KEY

    @staticmethod
    def _is_free(model: str) -> bool:
        return model.endswith(":free") or model == "openrouter/free"

    async def _models_for_request(self, req: FallbackRequest, key: str) -> list[str]:
        discovered = await _discover_models_via_http("openrouter", req.http_client, key)
        free_ids = [
            m["id"] for m in discovered if m.get("is_free") or self._is_free(m["id"])
        ]
        if "openrouter/free" not in free_ids:
            free_ids.insert(0, "openrouter/free")
        if time.time() < _openrouter_credits_low_until:
            return free_ids[:5]
        paid_ids = [m["id"] for m in discovered if m["id"] not in free_ids]
        return paid_ids[:3] + free_ids[:3]

    def _should_attempt_model(self, model: str) -> bool:
        return time.time() >= _openrouter_credits_low_until or self._is_free(model)

    def _use_json_format(self, req: FallbackRequest, model: str) -> bool:
        return req.response_format_json and not self._is_free(model)

    def _on_failed_attempt(
        self, model: str, status_code: int | None, err_detail: str | None
    ) -> None:
        global _openrouter_credits_low_until
        if status_code == 402:
            _openrouter_credits_low_until = time.time() + 3600.0


class GroqFallbackProvider(OpenAICompatFallbackProvider):
    provider_id = "groq"
    display_name = "Groq"
    url = "https://api.groq.com/openai/v1/chat/completions"
    timeout = 6.0

    def _get_api_key(self) -> str:
        return settings.GROQ_API_KEY

    async def _models_for_request(self, req: FallbackRequest, key: str) -> list[str]:
        return await _discover_groq_models(req.http_client, key)


class PerplexityFallbackProvider(OpenAICompatFallbackProvider):
    provider_id = "perplexity"
    display_name = "Perplexity"
    url = "https://api.perplexity.ai/chat/completions"
    timeout = 7.0

    def _get_api_key(self) -> str:
        return settings.PERPLEXITY_API_KEY

    async def _models_for_request(self, req: FallbackRequest, key: str) -> list[str]:
        discovered = await _discover_models_via_http("perplexity", req.http_client, key)
        return [m["id"] for m in discovered[:3]]

    def _use_json_format(self, req: FallbackRequest, model: str) -> bool:
        return False

    def _effective_max_tokens(self, req: FallbackRequest) -> int:
        return max(req.max_tokens, 30)

    def _label_for_model(self, model: str) -> str:
        return f"MeetMaxxing AI (Perplexity - {model})"


class LLMRouter:
    """Orchestrates cached lookup, BYOK tier, default fallback chain, and error payloads."""

    def __init__(self) -> None:
        self.byok = ByokFallbackProvider()
        self.providers: tuple[FallbackProvider, ...] = (
            GeminiFallbackProvider(),
            OpenRouterFallbackProvider(),
            GroqFallbackProvider(),
            PerplexityFallbackProvider(),
        )

    @staticmethod
    def _error_response(
        errors: list[str],
        response_format_json: bool,
        *,
        label: str = "MeetMaxxing AI",
        custom_message: str | None = None,
    ) -> tuple[str, str]:
        is_rate_limit = any("429" in e or "RESOURCE_EXHAUSTED" in e for e in errors)
        err_msg = custom_message or (
            "AI requests are temporarily busy. Please wait a moment and try again."
            if is_rate_limit
            else "AI assistant is temporarily unavailable. Please try again shortly."
        )
        if not response_format_json:
            return err_msg, label
        fallback_payload = {
            "error": err_msg,
            "error_type": "QUOTA_EXCEEDED" if is_rate_limit else "UNAVAILABLE",
            "recap": err_msg,
            "key_decisions_so_far": [],
            "current_topic": "In progress",
            "who_said_what": [],
            "suggestions": [],
            "next_questions": [],
            "summary": err_msg,
            "decisions": [],
            "action_items": [],
            "follow_up": {"required": False, "reason": "No follow-up needed"},
        }
        return json.dumps(fallback_payload), label

    async def generate(
        self,
        prompt: str,
        system_instruction: str = "",
        temperature: float = 0.3,
        max_tokens: int = 600,
        response_format_json: bool = False,
        cache_ttl: int = 300,
        bypass_cache: bool = False,
        user_id: str | None = None,
    ) -> tuple[str, str]:
        cache_key = f"{user_id or 'global'}:{system_instruction}:{response_format_json}:{prompt}"
        if not bypass_cache:
            cached = await rate_limiter.get_cached_response(
                cache_key, "fallback", temperature
            )
            if cached:
                return cached["text"], cached["provider"]

        req = FallbackRequest(
            prompt=prompt,
            system_instruction=system_instruction,
            temperature=temperature,
            max_tokens=max_tokens,
            response_format_json=response_format_json,
            user_id=user_id,
            http_client=get_http_client(),
        )
        errors: list[str] = []

        result, byok_mode = await self.byok.execute(req)
        if not result and byok_mode.startswith("manual"):
            # Respect explicit Custom Key (BYOK) preference: never silently spend or show MeetMaxxing AI
            provider_hint = (
                byok_mode.split(":", 1)[1].capitalize() if ":" in byok_mode else ""
            )
            label = (
                f"BYOK: {provider_hint} (Unavailable)"
                if provider_hint
                else "BYOK (Key Required)"
            )
            msg = (
                f"Your {provider_hint} API key could not respond right now. Check your key or select another model in API Key Settings."
                if provider_hint
                else "Custom Key mode is active, but no active API key is configured. Add or verify a key in API Key Settings."
            )
            return self._error_response(
                [label],
                response_format_json,
                label=label,
                custom_message=msg,
            )

        if not result:
            for provider in self.providers:
                result = await provider.execute(req, errors)
                if result:
                    break

        if result:
            text, label = result
            await rate_limiter.set_cached_response(
                cache_key,
                "fallback",
                temperature,
                {"text": text, "provider": label},
                cache_ttl,
            )
            return text, label

        logger.error("[LLM Fallback] All providers failed: {}", " | ".join(errors))
        return self._error_response(errors, response_format_json)


_ROUTER = LLMRouter()


async def generate_content_with_fallback(
    prompt: str,
    system_instruction: str = "",
    temperature: float = 0.3,
    max_tokens: int = 600,
    response_format_json: bool = False,
    cache_ttl: int = 300,
    bypass_cache: bool = False,
    user_id: str | None = None,
) -> tuple[str, str]:
    """Route an LLM prompt across BYOK and fallback providers with caching."""
    return await _ROUTER.generate(
        prompt=prompt,
        system_instruction=system_instruction,
        temperature=temperature,
        max_tokens=max_tokens,
        response_format_json=response_format_json,
        cache_ttl=cache_ttl,
        bypass_cache=bypass_cache,
        user_id=user_id,
    )
