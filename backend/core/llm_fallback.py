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

# Shared connection-pooled client — closed at process exit
_http_client: httpx.AsyncClient | None = None
_http_client_loop: asyncio.AbstractEventLoop | None = None
_gemini_client: Any = None
_gemini_client_key: str = ""
_DISCOVERED_MODELS_CACHE: TTLCache[str, list[str]] = TTLCache(maxsize=16, ttl=600.0)
_openrouter_credits_low_until: float = 0.0

_NON_CHAT_TOKENS = (
    "whisper",
    "orpheus",
    "tts",
    "guard",
    "safeguard",
    "gpt-oss",
    "safeguard",
    "prompt-guard",
    "compound",
    "embed",
    "moderation",
    "image",
    "vision-preview",
)
# Exclude compound & safeguard alongside legacy non-chat tokens without dropping general chat gpt-oss models.
_NON_CHAT_TOKENS = (
    "whisper",
    "orpheus",
    "tts",
    "guard",
    "safeguard",
    "compound",
    "embed",
    "moderation",
    "image",
    "vision-preview",
)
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


async def _discover_groq_models(http_client: httpx.AsyncClient, key: str) -> list[str]:
    """Query enabled Groq models for the active key and return chat-capable IDs."""
    cache_key = f"groq:{hash(key.strip())}"
    cached = _DISCOVERED_MODELS_CACHE.get(cache_key)
    if cached is not None:
        return cached
    preferred = [
        "openai/gpt-oss-120b",
        "openai/gpt-oss-20b",
        "llama-3.3-70b-versatile",
        "qwen/qwen3-32b",
        "meta-llama/llama-4-maverick-17b-128e-instruct",
        "llama-3.1-8b-instant",
    ]
    try:
        res = await http_client.get(
            "https://api.groq.com/openai/v1/models",
            headers={"Authorization": f"Bearer {key.strip()}"},
            timeout=4.0,
        )
        if res.status_code == 200:
            raw = res.json().get("data", [])
            active = [
                m["id"]
                for m in raw
                if isinstance(m, dict)
                and m.get("id")
                and m.get("active") is not False
                and not any(tok in m["id"].lower() for tok in _NON_CHAT_TOKENS)
            ]
            if active:
                ordered = [m for m in preferred if m in active]
                ordered.extend(m for m in active if m not in ordered)
                result = ordered[:4]
                _DISCOVERED_MODELS_CACHE[cache_key] = result
                return result
    except Exception as e:
        logger.debug("[LLM Fallback] Groq model discovery failed: {}", e)
    return [
        "llama-3.3-70b-versatile",
        "openai/gpt-oss-120b",
        "llama-3.1-8b-instant",
    ]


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
    """Invoke any OpenAI-compatible chat completions endpoint."""
    m_low = (model or "").lower()
    use_completion_param = "api.groq.com" in url or m_low.startswith(
        (
            "o1",
            "o3",
            "o4",
            "gpt-5",
            "gpt-oss",
            "qwen3",
            "deepseek-r1",
            "deepseek-reasoner",
        )
    )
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
        if res.status_code == 200:
            text = (
                res.json().get("choices", [{}])[0].get("message", {}).get("content", "")
            )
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
    """User-owned BYOK tier resolved dynamically on demand."""

    async def execute(self, req: FallbackRequest) -> tuple[str, str] | None:
        if not req.user_id:
            return None
        try:
            from .byok import call_byok_provider, resolve_user_byok

            byok_cfg = await resolve_user_byok(req.user_id)
            if not byok_cfg:
                return None
            b_provider = byok_cfg["provider"]
            b_model = byok_cfg["model"]
            logger.info(
                "[LLM BYOK] Routing request to user key for provider={}, model={}",
                b_provider,
                b_model,
            )
            byok_text = await call_byok_provider(
                http_client=req.http_client,
                provider=b_provider,
                model=b_model,
                api_key=byok_cfg["api_key"],
                prompt=req.prompt,
                system_instruction=req.system_instruction,
                temperature=req.temperature,
                max_tokens=req.max_tokens,
                response_format_json=req.response_format_json,
            )
            if byok_text:
                return (
                    byok_text,
                    f"BYOK: {b_provider.capitalize()} ({b_model or 'default'})",
                )
            logger.warning(
                "[LLM BYOK] User key for {} failed; falling back to MeetMaxxing AI default pool.",
                b_provider,
            )
        except Exception as byok_err:
            logger.warning(
                "[LLM BYOK] Error in BYOK resolution/execution: {}", byok_err
            )
        return None


class GeminiFallbackProvider(FallbackProvider):
    provider_id = "gemini"
    display_name = "Gemini"

    def _get_api_key(self) -> str:
        return settings.GEMINI_API_KEY

    async def _invoke(
        self, req: FallbackRequest, key: str, errors: list[str]
    ) -> tuple[str, str] | None:
        global _gemini_client, _gemini_client_key
        try:
            from google import genai
            from google.genai import types as genai_types

            if _gemini_client is None or _gemini_client_key != key:
                _gemini_client = genai.Client(api_key=key)
                _gemini_client_key = key
            client = _gemini_client

            config_kwargs: dict[str, Any] = {
                "temperature": req.temperature,
                "max_output_tokens": req.max_tokens,
            }
            if req.system_instruction:
                config_kwargs["system_instruction"] = req.system_instruction
            if req.response_format_json:
                config_kwargs["response_mime_type"] = "application/json"

            models = list(
                dict.fromkeys(
                    [
                        settings.GEMINI_FLASH_MODEL,
                        "gemini-flash-lite-latest",
                        "gemini-flash-latest",
                    ]
                )
            )
            for g_model in models:
                try:
                    try:
                        response = await asyncio.wait_for(
                            client.aio.models.generate_content(
                                model=g_model,
                                contents=req.prompt,
                                config=genai_types.GenerateContentConfig(
                                    **config_kwargs
                                ),
                            ),
                            timeout=10.0,
                        )
                    except (RuntimeError, NotImplementedError) as re:
                        if "event loop" not in str(re).lower():
                            raise
                        loop = asyncio.get_running_loop()
                        response = await asyncio.wait_for(
                            loop.run_in_executor(
                                None,
                                lambda m=g_model: client.models.generate_content(
                                    model=m,
                                    contents=req.prompt,
                                    config=genai_types.GenerateContentConfig(
                                        **config_kwargs
                                    ),
                                ),
                            ),
                            timeout=10.0,
                        )
                    if response and response.text:
                        rate_limiter.record_success(self.provider_id)
                        return (
                            response.text.strip(),
                            f"MeetMaxxing AI (Gemini - {g_model})",
                        )
                    errors.append(f"Gemini ({g_model}): empty response")
                except Exception as inner_e:
                    err_str = str(inner_e)
                    err_desc = f"{type(inner_e).__name__}: {err_str[:150] or type(inner_e).__name__}"
                    if (
                        "location is not supported" in err_str.lower()
                        or "failed_precondition" in err_str.lower()
                    ):
                        from ..services.api_keys_adapters import call_gemini_via_relay

                        rest_body: dict[str, Any] = {
                            "contents": [
                                {"role": "user", "parts": [{"text": req.prompt}]}
                            ],
                            "generationConfig": {
                                "temperature": req.temperature,
                                "maxOutputTokens": req.max_tokens,
                            },
                        }
                        if req.system_instruction:
                            rest_body["systemInstruction"] = {
                                "parts": [{"text": req.system_instruction}]
                            }
                        if req.response_format_json:
                            rest_body["generationConfig"]["responseMimeType"] = (
                                "application/json"
                            )
                        clean_model = g_model.removeprefix("models/")
                        relay_res = await call_gemini_via_relay(
                            f"models/{clean_model}:generateContent",
                            key,
                            method="POST",
                            json_body=rest_body,
                            timeout=10.0,
                            client=req.http_client,
                        )
                        if relay_res is not None and relay_res.status_code == 200:
                            cands = relay_res.json().get("candidates", [])
                            parts = (
                                cands[0].get("content", {}).get("parts", [])
                                if cands
                                else []
                            )
                            if parts and parts[0].get("text"):
                                rate_limiter.record_success(self.provider_id)
                                return (
                                    parts[0]["text"].strip(),
                                    f"MeetMaxxing AI (Gemini - {g_model})",
                                )
                        errors.append(f"Gemini ({g_model}): location blocked")
                        break
                    errors.append(f"Gemini ({g_model}): {err_desc}")
                    logger.warning(
                        "[LLM Fallback] Gemini ({}) failed: {}", g_model, err_desc
                    )
                    if "429" in err_str or "RESOURCE_EXHAUSTED" in err_str:
                        rate_limiter.record_failure(self.provider_id, is_quota=True)
                        break
        except Exception as e:
            errors.append(f"Gemini: {type(e).__name__}: {e}")
            if "429" in str(e) or "RESOURCE_EXHAUSTED" in str(e):
                rate_limiter.record_failure(self.provider_id, is_quota=True)
            logger.debug("[LLM Fallback] Gemini failed: {}", e)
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
    _PAID_MODELS = (
        "google/gemini-2.5-flash",
        "meta-llama/llama-3.3-70b-instruct",
        "deepseek/deepseek-chat",
    )
    _FREE_MODELS = (
        "openrouter/free",
        "google/gemma-4-26b-a4b-it:free",
        "google/gemma-4-31b-it:free",
    )

    def _get_api_key(self) -> str:
        return settings.OPENROUTER_API_KEY

    @staticmethod
    def _is_free(model: str) -> bool:
        return model.endswith(":free") or model == "openrouter/free"

    async def _models_for_request(self, req: FallbackRequest, key: str) -> list[str]:
        if time.time() < _openrouter_credits_low_until:
            return list(self._FREE_MODELS)
        return list(self._PAID_MODELS + self._FREE_MODELS)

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
        return ["sonar"]

    def _use_json_format(self, req: FallbackRequest, model: str) -> bool:
        return False

    def _effective_max_tokens(self, req: FallbackRequest) -> int:
        return max(req.max_tokens, 30)

    def _label_for_model(self, model: str) -> str:
        return "MeetMaxxing AI (Perplexity Sonar)"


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
        errors: list[str], response_format_json: bool
    ) -> tuple[str, str]:
        is_rate_limit = any("429" in e or "RESOURCE_EXHAUSTED" in e for e in errors)
        err_msg = (
            "AI requests are temporarily busy. Please wait a moment and try again."
            if is_rate_limit
            else "AI assistant is temporarily unavailable. Please try again shortly."
        )
        if not response_format_json:
            return err_msg, "MeetMaxxing AI"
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
        return json.dumps(fallback_payload), "MeetMaxxing AI"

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

        result = await self.byok.execute(req)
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
