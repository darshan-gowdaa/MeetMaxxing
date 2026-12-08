"""
Provider adapters, model caching, and HTTP error normalization for BYOK API Keys.
"""

import json
import re
import time
from typing import Any
import httpx
from pydantic import BaseModel
from loguru import logger


class ValidationResult(tuple):
    """Backwards-compatible result that unpacks as (status, error_message)."""

    status: str
    error_message: str
    error_code: str
    latency_ms: int

    def __new__(
        cls,
        status: str,
        error_message: str = "",
        error_code: str = "",
        latency_ms: int = 0,
    ):
        obj = super().__new__(cls, (status, error_message))
        obj.status = status
        obj.error_message = error_message
        obj.error_code = error_code
        obj.latency_ms = latency_ms
        return obj

    @property
    def valid(self) -> bool:
        return self.status == "valid"


def _extract_error_message(body_text: str) -> tuple[str, str]:
    """Parse structured provider JSON error cleanly without raw JSON slices."""
    raw = (body_text or "").strip()
    if not raw:
        return ("", "")
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            err = parsed.get("error")
            if isinstance(err, dict):
                status = str(err.get("status") or err.get("code") or "")
                msg = str(err.get("message") or "").strip()
                return (msg, status)
            msg = str(parsed.get("message") or parsed.get("detail") or "").strip()
            status = str(parsed.get("status") or parsed.get("code") or "")
            if msg:
                return (msg, status)
    except Exception:
        pass
    collapsed = re.sub(r"\s+", " ", raw)
    return (collapsed[:180], "")


def _normalize_http_response(status_code: int, body_text: str) -> tuple[str, str, str]:
    """Returns (status, error_code, error_message) based on HTTP status and response body."""
    if status_code == 200:
        return ("valid", "", "")
    if status_code == 401:
        return ("invalid", "invalid_key", "Unauthorized API key.")
    if status_code == 403:
        return ("invalid", "invalid_key", "Forbidden or invalid API key.")
    if status_code == 429:
        lowered = body_text.lower()
        if any(
            k in lowered
            for k in [
                "insufficient_quota",
                "quota",
                "credit",
                "billing",
                "resource_exhausted",
                "balance",
                "exceeded your current quota",
            ]
        ):
            return (
                "rate_limited",
                "insufficient_quota",
                "Provider quota exhausted or credit balance insufficient.",
            )
        return (
            "rate_limited",
            "rate_limit_exceeded",
            "Rate limit exceeded. Please try again later.",
        )
    if status_code in (502, 503, 504):
        return (
            "unavailable",
            "provider_unavailable",
            "Provider service temporarily unavailable.",
        )
    parsed_msg, parsed_status = _extract_error_message(body_text)
    lowered = f"{parsed_msg} {parsed_status} {body_text}".lower()
    if any(
        marker in lowered
        for marker in (
            "user location is not supported",
            "location is not supported for the api use",
            "country, region, or territory not supported",
        )
    ):
        return (
            "unavailable",
            "location_unsupported",
            "Google Gemini API blocked the API server location (User location is not supported for the API use).",
        )
    if status_code == 400:
        if any(
            k in lowered
            for k in (
                "api_key_invalid",
                "key not valid",
                "invalid api key",
                "incorrect api key",
                "invalid_api_key",
            )
        ):
            return ("invalid", "invalid_key", "Invalid API key.")
        clean_detail = parsed_msg or "Bad request rejected by provider."
        return (
            "invalid",
            "provider_error_400",
            f"Provider error 400: {clean_detail[:180]}",
        )
    return ("invalid", f"provider_error_{status_code}", f"Provider error {status_code}")


def _normalize_exception(e: Exception) -> tuple[str, str, str]:
    """Returns (status, error_code, error_message) for network exceptions."""
    if isinstance(e, httpx.TimeoutException):
        return ("unavailable", "timeout", "Request timed out.")
    return ("unavailable", "provider_unavailable", "Network or provider unavailable.")


EXCLUDED_MODEL_PATTERNS = (
    "embedding",
    "embed",
    "whisper",
    "tts",
    "dall-e",
    "moderation",
    "davinci",
    "babbage",
    "curie",
    "ada",
    "canary",
    "realtime-preview",
    "transcription",
    "audio",
    "imagen",
    "rerank",
    "guard",
    "clip",
    "search",
    "similarity",
    "orpheus",
)


def is_chat_model(model_id: str, raw_info: dict | None = None) -> bool:
    """Filter to ensure model is suitable for chat/completions."""
    mid = model_id.lower()
    if any(k in mid for k in EXCLUDED_MODEL_PATTERNS):
        return False
    if raw_info and isinstance(raw_info, dict):
        methods = raw_info.get("supportedGenerationMethods")
        if methods and "generateContent" not in methods:
            return False
    return True


KNOWN_MODEL_TITLES: dict[str, str] = {
    "gpt-4o": "GPT-4o",
    "gpt-4o-mini": "GPT-4o Mini",
    "gpt-4-turbo": "GPT-4 Turbo",
    "gpt-4": "GPT-4",
    "o1": "o1",
    "o1-mini": "o1-mini",
    "o1-preview": "o1-preview",
    "o3-mini": "o3-mini",
    "claude-3-7-sonnet-latest": "Claude 3.7 Sonnet",
    "claude-3-5-sonnet-latest": "Claude 3.5 Sonnet",
    "claude-3-5-sonnet": "Claude 3.5 Sonnet",
    "claude-3-5-haiku-latest": "Claude 3.5 Haiku",
    "claude-3-5-haiku": "Claude 3.5 Haiku",
    "claude-3-opus-latest": "Claude 3 Opus",
    "gemini-2.5-flash": "Gemini 2.5 Flash",
    "gemini-2.5-pro": "Gemini 2.5 Pro",
    "gemini-1.5-flash": "Gemini 1.5 Flash",
    "gemini-1.5-pro": "Gemini 1.5 Pro",
    "sonar": "Sonar",
    "sonar-pro": "Sonar Pro",
    "deepseek-chat": "DeepSeek Chat",
    "deepseek-reasoner": "DeepSeek Reasoner (R1)",
}


def format_model_name(model_id: str, raw_name: str | None = None) -> str:
    """Produce clean human-readable model name."""
    if raw_name and raw_name != model_id and not raw_name.startswith("models/"):
        return raw_name
    mid_low = model_id.lower().strip()
    if mid_low in KNOWN_MODEL_TITLES:
        return KNOWN_MODEL_TITLES[mid_low]
    name = model_id
    if name.startswith("models/"):
        name = name.replace("models/", "")
    parts = name.replace("-", " ").replace("_", " ").split()
    capitalized = []
    for p in parts:
        pl = p.lower()
        if pl in ("gpt", "ai", "llm", "api") or (
            any(c.isdigit() for c in p) and any(c.isalpha() for c in p) and len(p) <= 5
        ):
            capitalized.append(p.upper())
        elif any(c.isdigit() for c in p):
            capitalized.append(p.capitalize())
        else:
            capitalized.append(p.capitalize())
    return " ".join(capitalized)


# In-memory 10-minute cache for models per provider & key hash: cache_key -> (timestamp, models)
_MODELS_CACHE: dict[str, tuple[float, list[dict]]] = {}
_MODELS_CACHE_TTL = 600.0  # 10 minutes


def get_cached_models(cache_key: str) -> list[dict] | None:
    now = time.time()
    if cache_key in _MODELS_CACHE:
        ts, models = _MODELS_CACHE[cache_key]
        if now - ts < _MODELS_CACHE_TTL:
            return models
    return None


def set_cached_models(cache_key: str, models: list[dict]) -> None:
    _MODELS_CACHE[cache_key] = (time.time(), models)


class ProviderAdapter:
    id: str = ""
    name: str = ""
    docs_url: str = ""
    pattern: str = ".*"
    pricing: str = "Paid"

    async def validate(self, key: str) -> ValidationResult:
        """Returns ValidationResult (unpacks as status, safe_error_message)"""
        raise NotImplementedError

    async def fetch_models(self, key: str) -> list[dict]:
        """Fetch available chat/completion models from provider."""
        return []


class HttpProviderAdapter(ProviderAdapter):
    """Template-method HTTP adapter shared across REST-based BYOK providers."""

    check_url: str = ""
    models_url: str = ""
    auth_header: str = "Bearer {}"
    validation_method: str = "GET"
    models_list_key: str = "data"

    def _request_headers(self, key: str) -> dict[str, str]:
        return (
            {"Authorization": self.auth_header.format(key)} if self.auth_header else {}
        )

    def _request_url(self, base_url: str, key: str) -> str:
        return base_url

    def _validation_json(self) -> dict[str, Any] | None:
        return None

    def _parse_model_item(self, item: Any) -> dict[str, Any] | None:
        mid = item.get("id") if isinstance(item, dict) else str(item)
        if not mid or not is_chat_model(mid, item if isinstance(item, dict) else None):
            return None
        disp = (
            item.get("display_name") or item.get("name")
            if isinstance(item, dict)
            else None
        )
        model_entry: dict[str, Any] = {
            "id": mid,
            "name": format_model_name(mid, disp),
        }
        cw = (
            item.get("context_window") or item.get("context_length")
            if isinstance(item, dict)
            else None
        )
        if cw:
            model_entry["context_window"] = int(cw)
        return model_entry

    async def _send_request(
        self,
        url: str,
        headers: dict[str, str],
        *,
        method: str = "GET",
        json_body: dict[str, Any] | None = None,
        timeout: float = 5.0,
        force_ipv4: bool = False,
    ) -> httpx.Response:
        client_kwargs: dict[str, Any] = {"timeout": timeout}
        if force_ipv4:
            client_kwargs["transport"] = httpx.AsyncHTTPTransport(
                local_address="0.0.0.0"
            )
        async with httpx.AsyncClient(**client_kwargs) as client:
            if method == "POST":
                return await client.post(url, headers=headers, json=json_body)
            return await client.get(url, headers=headers)

    async def validate(self, key: str) -> ValidationResult:
        t0 = time.perf_counter()
        url = self._request_url(self.check_url, key)
        headers = self._request_headers(key)
        try:
            r = await self._send_request(
                url,
                headers,
                method=self.validation_method,
                json_body=self._validation_json(),
                timeout=5.0,
            )
            status, err_code, err_msg = _normalize_http_response(r.status_code, r.text)
            if err_code == "location_unsupported":
                try:
                    r_v4 = await self._send_request(
                        url,
                        headers,
                        method=self.validation_method,
                        json_body=self._validation_json(),
                        timeout=5.0,
                        force_ipv4=True,
                    )
                    s4, c4, m4 = _normalize_http_response(r_v4.status_code, r_v4.text)
                    if c4 != "location_unsupported":
                        status, err_code, err_msg = s4, c4, m4
                except OSError:
                    pass
            latency_ms = round((time.perf_counter() - t0) * 1000)
            return ValidationResult(
                status, err_msg, error_code=err_code, latency_ms=latency_ms
            )
        except Exception as e:
            latency_ms = round((time.perf_counter() - t0) * 1000)
            status, err_code, err_msg = _normalize_exception(e)
            return ValidationResult(
                status, err_msg, error_code=err_code, latency_ms=latency_ms
            )

    async def fetch_models(self, key: str) -> list[dict]:
        base_url = self.models_url or self.check_url
        if not base_url:
            return []
        url = self._request_url(base_url, key)
        headers = self._request_headers(key)
        r = await self._send_request(url, headers, method="GET", timeout=10.0)
        if r.status_code != 200:
            _, _, err_msg = _normalize_http_response(r.status_code, r.text)
            raise RuntimeError(
                err_msg or f"{self.name or self.id} returned HTTP {r.status_code}"
            )
        data = r.json()
        raw_list = data.get(self.models_list_key, []) if isinstance(data, dict) else []
        models = []
        for item in raw_list:
            parsed = self._parse_model_item(item)
            if parsed:
                models.append(parsed)
        return models


class OpenAIAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "openai",
        "OpenAI",
        "https://platform.openai.com/docs",
        "^sk-.*",
    )
    check_url = "https://api.openai.com/v1/models"
    models_url = "https://api.openai.com/v1/models"


class AnthropicAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "anthropic",
        "Anthropic",
        "https://docs.claude.com",
        "^sk-ant-.*",
    )
    check_url = "https://api.anthropic.com/v1/models"

    def _request_headers(self, key: str) -> dict[str, str]:
        return {"x-api-key": key, "anthropic-version": "2023-06-01"}


class GoogleAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "google",
        "Google Gemini",
        "https://ai.google.dev/docs",
        "^AIza.*",
    )
    check_url = "https://generativelanguage.googleapis.com/v1beta/models"
    models_list_key = "models"
    pricing = "Free Tier"

    def _request_headers(self, key: str) -> dict[str, str]:
        return {}

    def _request_url(self, base_url: str, key: str) -> str:
        return f"{base_url}?key={key}"

    def _parse_model_item(self, item: Any) -> dict[str, Any] | None:
        raw_name = item.get("name", "") if isinstance(item, dict) else str(item)
        mid = (
            raw_name.replace("models/", "")
            if raw_name.startswith("models/")
            else raw_name
        )
        if not mid or not is_chat_model(mid, item if isinstance(item, dict) else None):
            return None
        disp = item.get("displayName") if isinstance(item, dict) else None
        model_entry: dict[str, Any] = {
            "id": mid,
            "name": format_model_name(mid, disp),
        }
        cw = item.get("inputTokenLimit") if isinstance(item, dict) else None
        if cw:
            model_entry["context_window"] = int(cw)
        return model_entry


class OpenRouterAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "openrouter",
        "OpenRouter",
        "https://openrouter.ai/docs",
        "^sk-or-v1-.*",
    )
    check_url = "https://openrouter.ai/api/v1/auth/key"
    models_url = "https://openrouter.ai/api/v1/models"
    pricing = "Free Tier"

    def _parse_model_item(self, item: Any) -> dict[str, Any] | None:
        mid = item.get("id") if isinstance(item, dict) else None
        if not mid or not is_chat_model(mid, item):
            return None
        model_entry: dict[str, Any] = {
            "id": mid,
            "name": item.get("name") or format_model_name(mid),
        }
        cw = item.get("context_length")
        if cw:
            model_entry["context_window"] = int(cw)
        return model_entry


class GroqAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern, check_url = (
        "groq",
        "Groq",
        "https://console.groq.com/docs",
        "^gsk_.*",
        "https://api.groq.com/openai/v1/models",
    )
    models_url = "https://api.groq.com/openai/v1/models"
    pricing = "Free Tier"


class PerplexityAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "perplexity",
        "Perplexity",
        "https://docs.perplexity.ai",
        "^pplx-.*",
    )
    check_url = "https://api.perplexity.ai/chat/completions"
    models_url = "https://api.perplexity.ai/models"
    validation_method = "POST"

    def _validation_json(self) -> dict[str, Any] | None:
        return {"model": "sonar", "messages": [{"role": "user", "content": "ping"}]}


class MistralAdapter(HttpProviderAdapter):
    id, name, docs_url, check_url = (
        "mistral",
        "Mistral AI",
        "https://docs.mistral.ai",
        "https://api.mistral.ai/v1/models",
    )
    models_url = "https://api.mistral.ai/v1/models"
    pricing = "Free Tier"


class DeepSeekAdapter(HttpProviderAdapter):
    id, name, docs_url, check_url = (
        "deepseek",
        "DeepSeek",
        "https://platform.deepseek.com",
        "https://api.deepseek.com/models",
    )
    models_url = "https://api.deepseek.com/models"


class CustomAdapter(ProviderAdapter):
    id, name, docs_url = "custom", "Custom", ""

    async def validate(self, key: str) -> ValidationResult:
        if key and len(key.strip()) > 0:
            return ValidationResult("valid", "", latency_ms=0)
        return ValidationResult(
            "invalid", "Empty key provided.", error_code="invalid_key", latency_ms=0
        )

    async def fetch_models(self, key: str) -> list[dict]:
        return []


REGISTRY: dict[str, ProviderAdapter] = {
    p.id: p()
    for p in [
        OpenAIAdapter,
        AnthropicAdapter,
        GoogleAdapter,
        OpenRouterAdapter,
        GroqAdapter,
        PerplexityAdapter,
        MistralAdapter,
        DeepSeekAdapter,
        CustomAdapter,
    ]
}
