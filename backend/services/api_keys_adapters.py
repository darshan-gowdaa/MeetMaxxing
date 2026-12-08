"""
Provider adapters, model caching, and HTTP error normalization for BYOK API Keys.
"""

import asyncio
import json
import math
import os
import re
import time
from typing import Any

import httpx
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
    return ("", "")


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
            "Google Gemini is unavailable from the server location. Verifying via backup route or browser.",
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
        clean_detail = parsed_msg or "Provider rejected this key or request."
        return (
            "invalid",
            "provider_error_400",
            clean_detail[:180],
        )
    return (
        "invalid",
        f"provider_error_{status_code}",
        "Provider verification failed. Please check the key and try again.",
    )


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
    "safeguard",
    "prompt-guard",
    "compound",
    "playai",
    "speech",
    "veo",
    "lyria",
    "robotics",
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


def rank_model_intelligence(
    model_id: str, context_window: int | None = None
) -> tuple[float, str]:
    """
    Score and classify a model's intelligence tier for UX sorting (Artificial Analysis /
    frontier benchmarks rubric: reasoning > flagship > balanced > compact).
    """
    mid = (model_id or "").lower()
    score = 45.0

    # Tier signals
    if any(
        k in mid
        for k in (
            "o3-pro",
            "o3",
            "o4",
            "gpt-5",
            "claude-opus-4",
            "claude-4",
            "gemini-2.5-pro",
            "gemini-3",
            "deepseek-r1",
            "deepseek-reasoner",
        )
    ):
        score = 94.0
    elif any(
        k in mid
        for k in (
            "o1",
            "claude-3-7",
            "claude-sonnet-4",
            "gpt-4.1",
            "gemini-2.5-flash",
            "sonar-reasoning-pro",
            "qwen3-235b",
            "llama-4-maverick",
        )
    ):
        score = 86.0
    elif any(
        k in mid
        for k in (
            "gpt-4o",
            "claude-3-5-sonnet",
            "claude-3-opus",
            "deepseek-v3",
            "deepseek-chat",
            "mistral-large",
            "llama-3.3-70b",
            "sonar-pro",
            "sonar-reasoning",
            "llama-4-scout",
        )
    ):
        score = 78.0
    elif any(
        k in mid
        for k in (
            "gemini-2.0-flash",
            "gemini-1.5-pro",
            "qwen-2.5-72b",
            "qwen-qwq",
            "mixtral-8x22b",
            "gpt-4-turbo",
            "command-r-plus",
        )
    ):
        score = 68.0
    elif any(
        k in mid
        for k in (
            "gpt-4o-mini",
            "gpt-4.1-mini",
            "claude-3-5-haiku",
            "claude-3-haiku",
            "mistral-medium",
            "sonar",
            "gemini-1.5-flash",
            "gemma-3-27b",
        )
    ):
        score = 56.0
    elif any(k in mid for k in ("nano", "lite", "mini", "8b", "7b", "3b", "1b")):
        score = 35.0

    # Modifiers
    if "reasoning" in mid or "thinking" in mid or "reasoner" in mid:
        score += 4.5
    if "opus" in mid or "ultra" in mid or "pro" in mid:
        score += 4.0
    elif "sonnet" in mid or "large" in mid or "versatile" in mid:
        score += 2.5
    elif "flash-lite" in mid or "nano" in mid:
        score -= 8.0
    elif "mini" in mid or "haiku" in mid or "small" in mid or "flash" in mid:
        score -= 2.5

    # Version & parameter boost
    ver_match = re.search(r"(\d+)\.(\d+)", mid)
    if ver_match:
        score += min(
            4.0, (float(ver_match.group(1)) * 0.4 + float(ver_match.group(2)) * 0.15)
        )
    param_match = re.search(r"(?:^|[-_/])(\d+(?:\.\d+)?)b(?=$|[-_/])", mid)
    if param_match:
        params_b = float(param_match.group(1))
        if params_b > 0:
            score += min(8.0, math.log10(max(params_b, 1.0)) * 3.0)
    if context_window and context_window > 0:
        score += min(2.0, math.log10(max(context_window, 1000)) * 0.25)

    # Demote dated snapshot duplicates and previews slightly behind stable canonical models
    if re.search(r"-\d{4}-\d{2}-\d{2}|-\d{8}|-exp|-preview", mid):
        score -= 1.0

    if score >= 88:
        tier = "Frontier"
    elif score >= 76:
        tier = "Flagship"
    elif score >= 60:
        tier = "Balanced"
    else:
        tier = "Fast"
    return round(score, 2), tier


def get_gemini_relay_url() -> str:
    """Return optional US-region relay URL for bypassing regional Gemini blocks."""
    explicit = os.getenv("GEMINI_RELAY_URL", "").strip()
    if explicit:
        return explicit
    from ..core.config import settings

    if settings.ENVIRONMENT.lower() in ("production", "prod"):
        base = (
            (settings.FRONTEND_URL or "https://meetmaxxing.vercel.app")
            .strip()
            .rstrip("/")
        )
        if base.startswith("https://"):
            return f"{base}/api/gemini"
        return "https://meetmaxxing.vercel.app/api/gemini"
    return ""


async def call_gemini_via_relay(
    path: str,
    key: str,
    *,
    method: str = "POST",
    json_body: dict[str, Any] | None = None,
    timeout: float = 10.0,
    client: httpx.AsyncClient | None = None,
) -> httpx.Response | None:
    """Forward a Gemini v1beta REST call via the US-region Vercel relay when configured."""
    relay_url = get_gemini_relay_url()
    if not relay_url:
        return None
    clean_key = (key or "").strip().strip('"').strip("'")
    payload = {"path": path.lstrip("/"), "method": method.upper(), "body": json_body}
    headers = {"x-goog-api-key": clean_key, "Content-Type": "application/json"}
    try:
        if client is not None:
            return await client.post(
                relay_url, headers=headers, json=payload, timeout=timeout
            )
        async with httpx.AsyncClient(timeout=timeout) as temp_client:
            return await temp_client.post(relay_url, headers=headers, json=payload)
    except Exception as exc:
        logger.debug("[Gemini Relay] Relay request failed for {}: {}", path, exc)
        return None


def sort_and_enrich_models(models: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Attach intelligence score + tier and sort highest intelligence first."""
    enriched = []
    for m in models:
        score, tier = rank_model_intelligence(m.get("id", ""), m.get("context_window"))
        enriched.append({**m, "intelligence_score": score, "intelligence_tier": tier})
    enriched.sort(
        key=lambda m: (-float(m.get("intelligence_score") or 0), m.get("name", ""))
    )
    return enriched


class ProviderAdapter:
    id: str = ""
    name: str = ""
    docs_url: str = ""
    pattern: str = ".*"
    pricing: str = "Paid"

    async def validate(self, key: str) -> ValidationResult:
        """Returns ValidationResult (unpacks as status, safe_error_message)"""
        raise NotImplementedError

    async def fetch_models(self, key: str, verify: bool = False) -> list[dict]:
        """Fetch available chat/completion models from provider."""
        return []


class HttpProviderAdapter(ProviderAdapter):
    """Template-method HTTP adapter shared across REST-based BYOK providers."""

    check_url: str = ""
    models_url: str = ""
    chat_url: str = ""
    auth_header: str = "Bearer {}"
    validation_method: str = "GET"
    models_list_key: str = "data"
    max_probe_candidates: int = 16
    probe_concurrency: int = 5
    probe_timeout: float = 4.0
    total_verify_timeout: float = 12.0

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

    def _probe_request(
        self, key: str, model_id: str
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        """Return (url, headers, json_payload) for a 1-token chat completion ping."""
        payload: dict[str, Any] = {
            "model": model_id,
            "messages": [{"role": "user", "content": "hi"}],
        }
        if (
            re.match(
                r"^(o1|o3|o4|gpt-5|gpt-oss|qwen3|deepseek-r1|deepseek-reasoner)",
                model_id.lower(),
            )
            or "thinking" in model_id.lower()
        ):
            payload["max_completion_tokens"] = 16
        else:
            payload["max_tokens"] = 4
        return self.chat_url, self._request_headers(key), payload

    async def probe_model(
        self, client: httpx.AsyncClient, key: str, model_entry: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, str]:
        if not self.chat_url:
            return model_entry, ""
        url, headers, payload = self._probe_request(key, model_entry["id"])
        t0 = time.perf_counter()
        try:
            r = await client.post(url, headers=headers, json=payload)
            latency_ms = round((time.perf_counter() - t0) * 1000)
            if r.status_code == 200:
                return {**model_entry, "verified": True, "latency_ms": latency_ms}, ""
            _status, err_code, _ = _normalize_http_response(r.status_code, r.text)
            if r.status_code == 429 and err_code == "rate_limit_exceeded":
                return {**model_entry, "verified": True, "latency_ms": latency_ms}, ""
            return None, err_code
        except Exception:
            return None, "timeout"

    async def verify_models(
        self, key: str, models: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        if not models or not self.chat_url:
            return models
        candidates = models[: self.max_probe_candidates]
        sem = asyncio.Semaphore(self.probe_concurrency)
        saw_location_block = False

        async with httpx.AsyncClient(timeout=self.probe_timeout) as client:

            async def _run(entry: dict[str, Any]) -> dict[str, Any] | None:
                nonlocal saw_location_block
                async with sem:
                    verified_entry, err_code = await self.probe_model(
                        client, key, entry
                    )
                    if err_code == "location_unsupported":
                        saw_location_block = True
                    return verified_entry

            tasks = [asyncio.create_task(_run(m)) for m in candidates]
            done, pending = await asyncio.wait(tasks, timeout=self.total_verify_timeout)
            for p in pending:
                p.cancel()
            results = []
            for t in done:
                if not t.cancelled() and t.exception() is None:
                    res = t.result()
                    if res is not None:
                        results.append(res)
        if results:
            return sort_and_enrich_models(results)
        if saw_location_block:
            raise RuntimeError("LOCATION_UNSUPPORTED")
        return []

    async def _fetch_models_response(
        self, url: str, headers: dict[str, str], key: str
    ) -> httpx.Response:
        return await self._send_request(url, headers, method="GET", timeout=10.0)

    async def fetch_models(self, key: str, verify: bool = False) -> list[dict]:
        base_url = self.models_url or self.check_url
        if not base_url:
            return []
        url = self._request_url(base_url, key)
        headers = self._request_headers(key)
        r = await self._fetch_models_response(url, headers, key)
        if r.status_code != 200:
            _, _, err_msg = _normalize_http_response(r.status_code, r.text)
            raise RuntimeError(
                err_msg
                or f"Could not load models from {self.name or self.id} right now."
            )
        data = r.json()
        raw_list = data.get(self.models_list_key, []) if isinstance(data, dict) else []
        models = []
        for item in raw_list:
            parsed = self._parse_model_item(item)
            if parsed:
                models.append(parsed)
        ranked = sort_and_enrich_models(models)
        if verify:
            return await self.verify_models(key, ranked)
        return ranked


class OpenAIAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "openai",
        "OpenAI",
        "https://platform.openai.com/docs",
        "^sk-.*",
    )
    check_url = "https://api.openai.com/v1/models"
    models_url = "https://api.openai.com/v1/models"
    chat_url = "https://api.openai.com/v1/chat/completions"


class AnthropicAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "anthropic",
        "Anthropic",
        "https://docs.claude.com",
        "^sk-ant-.*",
    )
    check_url = "https://api.anthropic.com/v1/models"
    chat_url = "https://api.anthropic.com/v1/messages"

    def _request_headers(self, key: str) -> dict[str, str]:
        return {"x-api-key": key, "anthropic-version": "2023-06-01"}

    def _probe_request(
        self, key: str, model_id: str
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        return (
            self.chat_url,
            self._request_headers(key),
            {
                "model": model_id,
                "max_tokens": 1,
                "messages": [{"role": "user", "content": "hi"}],
            },
        )


class GoogleAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "google",
        "Google Gemini",
        "https://ai.google.dev/docs",
        "^(AIza|AQ\\.).*",
    )
    check_url = "https://generativelanguage.googleapis.com/v1beta/models"
    chat_url = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    models_list_key = "models"
    pricing = "Free Tier"
    max_probe_candidates = 12
    probe_concurrency = 4

    @staticmethod
    def _clean_key(key: str) -> str:
        return (key or "").strip().strip('"').strip("'")

    def _request_headers(self, key: str) -> dict[str, str]:
        return {"x-goog-api-key": self._clean_key(key)}

    def _request_url(self, base_url: str, key: str) -> str:
        return base_url

    def _probe_request(
        self, key: str, model_id: str
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        return (
            f"https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent",
            {
                "Content-Type": "application/json",
                "x-goog-api-key": self._clean_key(key),
            },
            {
                "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
                "generationConfig": {"maxOutputTokens": 4},
            },
        )

    async def validate(self, key: str) -> ValidationResult:
        t0 = time.perf_counter()
        result = await super().validate(key)
        if result.error_code == "location_unsupported":
            relay_res = await call_gemini_via_relay(
                "models", key, method="GET", timeout=8.0
            )
            if relay_res is not None:
                status, err_code, err_msg = _normalize_http_response(
                    relay_res.status_code, relay_res.text
                )
                latency_ms = round((time.perf_counter() - t0) * 1000)
                return ValidationResult(
                    status, err_msg, error_code=err_code, latency_ms=latency_ms
                )
        return result

    async def _fetch_models_response(
        self, url: str, headers: dict[str, str], key: str
    ) -> httpx.Response:
        r = await super()._fetch_models_response(url, headers, key)
        if r.status_code != 200:
            _, err_code, _ = _normalize_http_response(r.status_code, r.text)
            if err_code == "location_unsupported":
                relay_res = await call_gemini_via_relay(
                    "models", key, method="GET", timeout=10.0
                )
                if relay_res is not None:
                    return relay_res
        return r

    async def probe_model(
        self, client: httpx.AsyncClient, key: str, model_entry: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, str]:
        verified_entry, err_code = await super().probe_model(client, key, model_entry)
        if err_code == "location_unsupported":
            _, _, payload = self._probe_request(key, model_entry["id"])
            t0 = time.perf_counter()
            relay_res = await call_gemini_via_relay(
                f"models/{model_entry['id']}:generateContent",
                key,
                method="POST",
                json_body=payload,
                timeout=self.probe_timeout,
                client=client,
            )
            if relay_res is not None:
                latency_ms = round((time.perf_counter() - t0) * 1000)
                if relay_res.status_code == 200:
                    return {
                        **model_entry,
                        "verified": True,
                        "latency_ms": latency_ms,
                    }, ""
                _, relay_err, _ = _normalize_http_response(
                    relay_res.status_code, relay_res.text
                )
                if relay_res.status_code == 429 and relay_err == "rate_limit_exceeded":
                    return {
                        **model_entry,
                        "verified": True,
                        "latency_ms": latency_ms,
                    }, ""
                return None, relay_err
        return verified_entry, err_code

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
    chat_url = "https://openrouter.ai/api/v1/chat/completions"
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
    chat_url = "https://api.groq.com/openai/v1/chat/completions"
    pricing = "Free Tier"
    max_probe_candidates = 10
    probe_concurrency = 4
    probe_timeout = 3.5
    total_verify_timeout = 9.0

    def _parse_model_item(self, item: Any) -> dict[str, Any] | None:
        if isinstance(item, dict) and item.get("active") is False:
            return None
        return super()._parse_model_item(item)

    def _probe_request(
        self, key: str, model_id: str
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        return (
            self.chat_url,
            self._request_headers(key),
            {
                "model": model_id,
                "messages": [{"role": "user", "content": "hi"}],
                "max_completion_tokens": 16,
            },
        )


class PerplexityAdapter(HttpProviderAdapter):
    id, name, docs_url, pattern = (
        "perplexity",
        "Perplexity",
        "https://docs.perplexity.ai",
        "^pplx-.*",
    )
    check_url = "https://api.perplexity.ai/chat/completions"
    models_url = "https://api.perplexity.ai/models"
    chat_url = "https://api.perplexity.ai/chat/completions"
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
    chat_url = "https://api.mistral.ai/v1/chat/completions"
    pricing = "Free Tier"


class DeepSeekAdapter(HttpProviderAdapter):
    id, name, docs_url, check_url = (
        "deepseek",
        "DeepSeek",
        "https://platform.deepseek.com",
        "https://api.deepseek.com/models",
    )
    models_url = "https://api.deepseek.com/models"
    chat_url = "https://api.deepseek.com/chat/completions"


class CustomAdapter(ProviderAdapter):
    id, name, docs_url = "custom", "Custom", ""

    async def validate(self, key: str) -> ValidationResult:
        if key and len(key.strip()) > 0:
            return ValidationResult("valid", "", latency_ms=0)
        return ValidationResult(
            "invalid",
            "Please enter an API key.",
            error_code="invalid_key",
            latency_ms=0,
        )

    async def fetch_models(self, key: str, verify: bool = False) -> list[dict]:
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
