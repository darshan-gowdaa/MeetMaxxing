"""
Provider adapters, model caching, and HTTP error normalization for BYOK API Keys.
"""

import asyncio
from contextvars import ContextVar
import json
import math
import os
import re
import time
from typing import Any

import httpx
from loguru import logger

# Request-scoped diagnostic message populated when active model probing returns no working models
_VERIFY_ERROR_HINT: ContextVar[str] = ContextVar("verify_error_hint", default="")


def get_verify_error_hint() -> str:
    return _VERIFY_ERROR_HINT.get("")


def clear_verify_error_hint() -> None:
    _VERIFY_ERROR_HINT.set("")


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
        is_zero_or_billing = any(
            k in lowered
            for k in (
                "limit: 0",
                '"limit": 0',
                "insufficient_quota",
                "credit",
                "billing",
                "balance",
                "per day",
                "per_day",
                "exceeded your current quota",
            )
        )
        is_rate_burst = any(
            k in lowered
            for k in (
                "rate limit",
                "rate_limit",
                "per minute",
                "rpm",
                "too many requests",
            )
        )
        if (
            is_zero_or_billing
            or ("quota" in lowered and not is_rate_burst)
            or (
                "resource_exhausted" in lowered
                and not is_rate_burst
                and "per minute" not in lowered
            )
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
    if status_code == 402:
        parsed_msg, _ = _extract_error_message(body_text)
        return (
            "rate_limited",
            "insufficient_quota",
            parsed_msg[:180]
            or "Billing credits or Pay-As-You-Go plan required in provider console.",
        )
    if status_code == 422:
        parsed_msg, _ = _extract_error_message(body_text)
        return (
            "invalid",
            "provider_error_422",
            parsed_msg[:180] or "Provider rejected request parameters.",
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
    "transcribe",
    "native-audio",
    "deep-research",
    "computer-use",
    "nano-banana",
    "bisociative",
    "audio",
    "imagen",
    "-image",
    "image-preview",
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
    "-live",
    "-ocr",
    "voxtral-mini-transcribe",
    "voxtral-small-transcribe",
    "voxtral-mini-realtime",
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
        caps = raw_info.get("capabilities")
        if isinstance(caps, dict) and caps.get("completion_chat") is False:
            return False
    return True


KNOWN_MODEL_TITLES: dict[str, str] = {}


def format_model_name(model_id: str, raw_name: str | None = None) -> str:
    """Produce clean human-readable model name dynamically from model ID."""
    if raw_name and raw_name != model_id and not raw_name.startswith("models/"):
        return raw_name
    name = (model_id or "").strip().removeprefix("models/")
    mid_low = name.lower()
    if (
        mid_low.startswith("o")
        and len(mid_low) <= 12
        and "-" in mid_low
        or re.fullmatch(r"o\d+", mid_low)
    ):
        # Preserve canonical lowercase 'o' prefix on OpenAI reasoning IDs (e.g. o3, o4-mini)
        parts = name.replace("_", "-").split("-")
        return "-".join(
            p.lower() if re.fullmatch(r"o\d+", p.lower()) else p.capitalize()
            for p in parts
        )
    parts = name.replace("_", " ").split()
    out: list[str] = []
    for chunk in parts:
        sub = chunk.split("-")
        if sub and sub[0].lower() == "gpt" and len(sub) > 1:
            tail = [
                s.lower()
                if s.lower().endswith("o") and any(c.isdigit() for c in s)
                else (
                    s.upper()
                    if re.fullmatch(r"\d+[a-z]{1,2}", s.lower())
                    else s.capitalize()
                )
                for s in sub[1:]
            ]
            # Keep compact "GPT-4o" / "GPT-4.1" family hyphenation, capitalize trailing adjectives
            out.append("GPT-" + tail[0])
            out.extend(tail[1:])
            continue
        for p in sub:
            pl = p.lower()
            if pl in ("gpt", "ai", "llm", "api"):
                out.append(p.upper())
            elif pl.startswith("gpt"):
                out.append("GPT" + p[3:])
            elif re.fullmatch(r"\d+[a-z]{1,2}", pl):
                out.append(pl if pl.endswith("o") else pl.upper())
            else:
                out.append(p.capitalize())
    return " ".join(out)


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
    Algorithmically score and classify any model's intelligence tier using architecture,
    generation numbers, parameter scale, and live API context metadata (zero hardcoded model names).
    """
    mid = (model_id or "").lower().removeprefix("models/")
    score = 52.0

    # OpenAI-style numbered reasoning series (o1, o3, o4, ...)
    o_series = re.search(r"(?:^|[/\-_])o(\d+)(?:$|[.\-_])", mid)
    if o_series:
        score = max(score, 80.0 + min(20.0, int(o_series.group(1)) * 4.5))

    # Family generation / version progression (handles 2.5, 3-7, 3.8, 4, 5, etc.)
    ver_match = re.search(r"(?:^|[/\-_a-z])(\d+)(?:[.\-_](\d+))?(?:$|[.\-_a-z])", mid)
    if ver_match and not o_series:
        major = int(ver_match.group(1))
        minor = int(ver_match.group(2) or 0)
        if major <= 20:
            score += min(22.0, major * 4.2 + minor * 1.1)

    # Parameter count scale parsed dynamically (e.g. 8b, 32b, 70b, 120b, 405b)
    param_match = re.search(r"(?:^|[\-_/@])(\d+(?:\.\d+)?)b(?=$|[\-_/:@])", mid)
    if param_match:
        params_b = float(param_match.group(1))
        if params_b > 0:
            score += min(14.0, math.log10(max(params_b, 1.0)) * 5.2)

    # Role / capability tier signals (generic architectural tokens)
    if any(t in mid for t in ("reasoning", "reasoner", "thinking", "-r1")):
        score += 12.0
    if any(t in mid for t in ("opus", "ultra", "pro", "max", "heavy")):
        score += 10.0
    elif any(t in mid for t in ("sonnet", "large", "versatile", "maverick", "chat")):
        score += 6.0
    elif any(t in mid for t in ("balanced", "medium", "scout", "plus")):
        score += 2.5
    elif "flash-lite" in mid or any(
        t in mid for t in ("nano", "micro", "tiny", "lite")
    ):
        score -= 10.0
    elif "flash" in mid:
        score -= 1.5
    elif any(t in mid for t in ("mini", "haiku", "small", "instant")):
        score -= 8.0

    # Live context window signal from provider API metadata
    if context_window and context_window > 0:
        score += min(5.0, math.log10(max(context_window / 1000.0, 1.0)) * 1.6)

    # Slight tiebreak demotion for snapshots, previews, and experimental variants
    if re.search(r"-\d{4}-\d{2}-\d{2}|-\d{8}|-exp|-preview", mid):
        score -= 1.0

    if score >= 82.0:
        tier = "Frontier"
    elif score >= 70.0:
        tier = "Flagship"
    elif score >= 58.0:
        tier = "Balanced"
    else:
        tier = "Fast"
    return round(score, 2), tier


_GOOGLE_DIRECT_BLOCKED_UNTIL: float = 0.0


def is_google_direct_blocked() -> bool:
    """Return True briefly after direct Google API calls returned FAILED_PRECONDITION geo-block."""
    return bool(get_gemini_relay_url()) and time.time() < _GOOGLE_DIRECT_BLOCKED_UNTIL


def mark_google_direct_blocked(ttl_seconds: float = 300.0) -> None:
    """Skip doomed direct Google hops temporarily when relay is available."""
    global _GOOGLE_DIRECT_BLOCKED_UNTIL
    _GOOGLE_DIRECT_BLOCKED_UNTIL = time.time() + ttl_seconds


def reset_google_direct_block() -> None:
    global _GOOGLE_DIRECT_BLOCKED_UNTIL
    _GOOGLE_DIRECT_BLOCKED_UNTIL = 0.0


def extract_gemini_text(payload: Any) -> str:
    """Extract final user-visible text from Gemini REST/SDK responses, skipping thinking parts."""
    if not isinstance(payload, dict):
        return ""
    candidates = payload.get("candidates") or []
    if not candidates or not isinstance(candidates[0], dict):
        return ""
    parts = (candidates[0].get("content") or {}).get("parts") or []
    visible = [
        p.get("text", "")
        for p in parts
        if isinstance(p, dict) and not p.get("thought") and p.get("text")
    ]
    return "".join(visible).strip()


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
    timeout: float = 12.0,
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
        logger.debug("[Gemini Relay] Relay request failed for {}: {!r}", path, exc)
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
        clean = (key or "").strip()
        return (
            {"Authorization": self.auth_header.format(clean)}
            if self.auth_header
            else {}
        )

    def _request_url(self, base_url: str, key: str) -> str:
        return base_url

    def _validation_json(self) -> dict[str, Any] | None:
        return None

    def _parse_model_item(self, item: Any) -> dict[str, Any] | None:
        if isinstance(item, dict) and item.get("archived") is True:
            return None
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
            item.get("context_window")
            or item.get("context_length")
            or item.get("max_context_length")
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
        self, key: str, model_id: str, *, use_completion_tokens: bool = False
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        """Return (url, headers, json_payload) for a minimal chat completion ping."""
        token_key = "max_completion_tokens" if use_completion_tokens else "max_tokens"
        payload: dict[str, Any] = {
            "model": model_id,
            "messages": [{"role": "user", "content": "hi"}],
            token_key: 16,
        }
        return self.chat_url, self._request_headers(key), payload

    def _select_probe_candidates(
        self, models: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """Return candidate slice to actively probe during key verification."""
        return models[: self.max_probe_candidates]

    async def probe_model(
        self, client: httpx.AsyncClient, key: str, model_entry: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, str]:
        if not self.chat_url:
            return model_entry, ""
        url, headers, payload = self._probe_request(key, model_entry["id"])
        t0 = time.perf_counter()
        try:
            r = await client.post(url, headers=headers, json=payload)
            if (
                r.status_code == 400
                and "max_completion_tokens" in (r.text or "").lower()
            ):
                _, _, alt_payload = self._probe_request(
                    key, model_entry["id"], use_completion_tokens=True
                )
                r = await client.post(url, headers=headers, json=alt_payload)
            latency_ms = round((time.perf_counter() - t0) * 1000)
            if r.status_code == 200:
                return {**model_entry, "verified": True, "latency_ms": latency_ms}, ""
            _status, err_code, _ = _normalize_http_response(r.status_code, r.text)
            if r.status_code == 429 and err_code == "rate_limit_exceeded":
                return {**model_entry, "verified": True, "latency_ms": latency_ms}, ""
            return None, err_code
        except Exception:
            return None, "timeout"

    async def verify_models_with_status(
        self, key: str, models: list[dict[str, Any]]
    ) -> tuple[list[dict[str, Any]], str]:
        _VERIFY_ERROR_HINT.set("")
        if not models or not self.chat_url:
            return models, ""
        candidates = self._select_probe_candidates(models)
        sem = asyncio.Semaphore(self.probe_concurrency)
        saw_location_block = False
        err_counts: dict[str, int] = {}

        async with httpx.AsyncClient(timeout=self.probe_timeout) as client:

            async def _run(entry: dict[str, Any]) -> dict[str, Any] | None:
                nonlocal saw_location_block
                async with sem:
                    verified_entry, err_code = await self.probe_model(
                        client, key, entry
                    )
                    if err_code:
                        err_counts[err_code] = err_counts.get(err_code, 0) + 1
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
            _VERIFY_ERROR_HINT.set("")
            return sort_and_enrich_models(results), ""
        if saw_location_block:
            raise RuntimeError("LOCATION_UNSUPPORTED")
        if err_counts.get("insufficient_quota"):
            hint = f"{self.name or self.id} billing credits or quota exhausted. Check billing/tier in your {self.name or self.id} console."
            _VERIFY_ERROR_HINT.set(hint)
            return [], hint
        if err_counts.get("invalid_key"):
            hint = f"{self.name or self.id} rejected chat access for this key. Verify permissions and billing in your console."
            _VERIFY_ERROR_HINT.set(hint)
            return [], hint
        if err_counts.get("timeout"):
            hint = f"{self.name or self.id} connection test timed out. Click Ping & Refresh to try again."
            _VERIFY_ERROR_HINT.set(hint)
            return [], hint
        return [], ""

    async def verify_models(
        self, key: str, models: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        verified, _ = await self.verify_models_with_status(key, models)
        return verified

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
    max_probe_candidates = 30
    probe_concurrency = 5
    probe_timeout = 8.0
    total_verify_timeout = 22.0

    @staticmethod
    def _clean_key(key: str) -> str:
        return (key or "").strip().strip('"').strip("'")

    def _request_headers(self, key: str) -> dict[str, str]:
        return {"x-goog-api-key": self._clean_key(key)}

    def _request_url(self, base_url: str, key: str) -> str:
        return base_url

    def _probe_request(
        self, key: str, model_id: str, *, use_completion_tokens: bool = False
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        clean_id = model_id.removeprefix("models/")
        return (
            f"https://generativelanguage.googleapis.com/v1beta/models/{clean_id}:generateContent",
            {
                "Content-Type": "application/json",
                "x-goog-api-key": self._clean_key(key),
            },
            {
                "contents": [{"role": "user", "parts": [{"text": "hi"}]}],
                # Gemini 2.5/3 thinking tokens share maxOutputTokens budget
                "generationConfig": {"maxOutputTokens": 1024},
            },
        )

    async def validate(self, key: str) -> ValidationResult:
        t0 = time.perf_counter()
        if is_google_direct_blocked():
            relay_res = await call_gemini_via_relay(
                "models?pageSize=10", key, method="GET", timeout=10.0
            )
            if relay_res is not None:
                status, err_code, err_msg = _normalize_http_response(
                    relay_res.status_code, relay_res.text
                )
                latency_ms = round((time.perf_counter() - t0) * 1000)
                return ValidationResult(
                    status, err_msg, error_code=err_code, latency_ms=latency_ms
                )
        result = await super().validate(key)
        if result.error_code == "location_unsupported":
            mark_google_direct_blocked()
            relay_res = await call_gemini_via_relay(
                "models?pageSize=10", key, method="GET", timeout=10.0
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
        if is_google_direct_blocked():
            qs = url.split("?", 1)[1] if "?" in url else "pageSize=1000"
            relay_res = await call_gemini_via_relay(
                f"models?{qs}" if qs else "models", key, method="GET", timeout=12.0
            )
            if relay_res is not None:
                return relay_res
        r = await super()._fetch_models_response(url, headers, key)
        if r.status_code != 200:
            _, err_code, _ = _normalize_http_response(r.status_code, r.text)
            if err_code == "location_unsupported":
                mark_google_direct_blocked()
                qs = url.split("?", 1)[1] if "?" in url else "pageSize=1000"
                relay_res = await call_gemini_via_relay(
                    f"models?{qs}" if qs else "models", key, method="GET", timeout=12.0
                )
                if relay_res is not None:
                    return relay_res
        return r

    async def fetch_models(self, key: str, verify: bool = False) -> list[dict]:
        headers = self._request_headers(key)
        models: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        page_token: str | None = None

        for _ in range(5):
            qs = "pageSize=1000"
            if page_token:
                qs = f"{qs}&pageToken={page_token}"
            url = f"{self.models_url or self.check_url}?{qs}"
            r = await self._fetch_models_response(url, headers, key)
            if r.status_code != 200:
                _, _, err_msg = _normalize_http_response(r.status_code, r.text)
                raise RuntimeError(
                    err_msg or f"Could not load models from {self.name} right now."
                )
            data = r.json()
            raw_list = (
                data.get(self.models_list_key, []) if isinstance(data, dict) else []
            )
            for item in raw_list:
                parsed = self._parse_model_item(item)
                if parsed and parsed["id"] not in seen_ids:
                    seen_ids.add(parsed["id"])
                    models.append(parsed)
            page_token = data.get("nextPageToken") if isinstance(data, dict) else None
            if not page_token:
                break

        ranked = sort_and_enrich_models(models)
        if verify:
            return await self.verify_models(key, ranked)
        return ranked

    async def _probe_via_relay(
        self,
        client: httpx.AsyncClient,
        key: str,
        model_entry: dict[str, Any],
        payload: dict[str, Any],
    ) -> tuple[dict[str, Any] | None, str]:
        clean_id = model_entry["id"].removeprefix("models/")
        t0 = time.perf_counter()
        relay_res = await call_gemini_via_relay(
            f"models/{clean_id}:generateContent",
            key,
            method="POST",
            json_body=payload,
            timeout=self.probe_timeout,
            client=client,
        )
        if relay_res is None:
            return None, "location_unsupported"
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

    async def probe_model(
        self, client: httpx.AsyncClient, key: str, model_entry: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, str]:
        _, _, payload = self._probe_request(key, model_entry["id"])
        if is_google_direct_blocked():
            return await self._probe_via_relay(client, key, model_entry, payload)
        verified_entry, err_code = await super().probe_model(client, key, model_entry)
        if err_code == "location_unsupported":
            mark_google_direct_blocked()
            return await self._probe_via_relay(client, key, model_entry, payload)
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
        pricing_info = (
            item.get("pricing") if isinstance(item.get("pricing"), dict) else {}
        )
        is_free = (
            str(pricing_info.get("prompt", "")).strip() in ("0", "0.0")
            and str(pricing_info.get("completion", "")).strip() in ("0", "0.0")
        ) or mid.endswith(":free")
        model_entry: dict[str, Any] = {
            "id": mid,
            "name": item.get("name") or format_model_name(mid),
            "is_free": is_free,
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
    max_probe_candidates = 12
    probe_concurrency = 4
    probe_timeout = 4.0
    total_verify_timeout = 10.0

    def _parse_model_item(self, item: Any) -> dict[str, Any] | None:
        if isinstance(item, dict) and item.get("active") is False:
            return None
        return super()._parse_model_item(item)

    def _probe_request(
        self, key: str, model_id: str, *, use_completion_tokens: bool = True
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

    async def fetch_models(self, key: str, verify: bool = False) -> list[dict]:
        """Discover Perplexity models via direct /models or public OpenRouter catalog."""
        headers = self._request_headers(key)
        models: list[dict[str, Any]] = []
        try:
            r = await self._send_request(
                self.models_url, headers, method="GET", timeout=8.0
            )
            if r.status_code == 200:
                raw_list = r.json().get(self.models_list_key, [])
                for item in raw_list:
                    parsed = self._parse_model_item(item)
                    if parsed:
                        models.append(parsed)
        except Exception:
            pass

        if not models:
            try:
                pub = await self._send_request(
                    "https://openrouter.ai/api/v1/models", {}, method="GET", timeout=8.0
                )
                if pub.status_code == 200:
                    for item in pub.json().get("data", []):
                        mid = item.get("id", "") if isinstance(item, dict) else ""
                        if not mid.startswith("perplexity/"):
                            continue
                        local_id = mid.removeprefix("perplexity/")
                        if is_chat_model(local_id, item):
                            entry: dict[str, Any] = {
                                "id": local_id,
                                "name": format_model_name(local_id),
                            }
                            if item.get("context_length"):
                                entry["context_window"] = int(item["context_length"])
                            models.append(entry)
            except Exception:
                pass

        ranked = sort_and_enrich_models(models)
        if verify and ranked:
            return await self.verify_models(key, ranked)
        return ranked

    async def validate(self, key: str) -> ValidationResult:
        t0 = time.perf_counter()
        discovered = await self.fetch_models(key, verify=False)
        probe_model_id = discovered[0]["id"] if discovered else ""
        payload = (
            {"model": probe_model_id, "messages": [{"role": "user", "content": "ping"}]}
            if probe_model_id
            else {"messages": [{"role": "user", "content": "ping"}]}
        )
        try:
            r = await self._send_request(
                self.check_url,
                self._request_headers(key),
                method="POST",
                json_body=payload,
                timeout=6.0,
            )
            status, err_code, err_msg = _normalize_http_response(r.status_code, r.text)
            # If Perplexity rejects missing/unlisted probe model with 400 after auth succeeded, still test auth semantics cleanly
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
    # Mistral Free/Experiment keys enforce 1 RPS; avoid 5-wide burst saturation.
    max_probe_candidates = 10
    probe_concurrency = 2
    probe_timeout = 8.0
    total_verify_timeout = 22.0

    def _request_headers(self, key: str) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {(key or '').strip()}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }

    def _parse_model_item(self, item: Any) -> dict[str, Any] | None:
        if isinstance(item, dict):
            caps = item.get("capabilities")
            if isinstance(caps, dict) and caps.get("completion_chat") is False:
                return None
            if item.get("archived") is True:
                return None
        return super()._parse_model_item(item)

    def _select_probe_candidates(
        self, models: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """Prioritize rolling -latest aliases and distinct families ahead of snapshots."""
        latest_or_named = [
            m
            for m in models
            if m.get("id", "").endswith("-latest")
            or not re.search(r"-\d{4}(?:-\d{2})?$", m.get("id", ""))
        ]
        snapshots = [m for m in models if m not in latest_or_named]
        ordered = latest_or_named + snapshots
        return ordered[: self.max_probe_candidates]

    def _probe_request(
        self, key: str, model_id: str, *, use_completion_tokens: bool = False
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        # Mistral strictly rejects max_completion_tokens (422) and needs extra headroom for Magistral thinking.
        is_reasoning = "magistral" in (model_id or "").lower()
        return (
            self.chat_url,
            self._request_headers(key),
            {
                "model": model_id,
                "messages": [{"role": "user", "content": "hi"}],
                "max_tokens": 64 if is_reasoning else 16,
            },
        )

    async def probe_model(
        self, client: httpx.AsyncClient, key: str, model_entry: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, str]:
        url, headers, payload = self._probe_request(key, model_entry["id"])
        t0 = time.perf_counter()
        try:
            r = await client.post(url, headers=headers, json=payload)
            # Respect Mistral's 1 RPS / transient burst limiter with a brief single backoff before failing.
            if r.status_code == 429:
                _, err_code, _ = _normalize_http_response(r.status_code, r.text)
                if err_code == "rate_limit_exceeded":
                    await asyncio.sleep(0.75)
                    r = await client.post(url, headers=headers, json=payload)
            latency_ms = round((time.perf_counter() - t0) * 1000)
            if r.status_code == 200:
                return {**model_entry, "verified": True, "latency_ms": latency_ms}, ""
            _status, err_code, _ = _normalize_http_response(r.status_code, r.text)
            if r.status_code == 429 and err_code == "rate_limit_exceeded":
                return {**model_entry, "verified": True, "latency_ms": latency_ms}, ""
            logger.debug(
                "[Mistral Probe] model={} status={} code={} body={}",
                model_entry["id"],
                r.status_code,
                err_code,
                (r.text or "")[:160],
            )
            return None, err_code
        except Exception:
            return None, "timeout"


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
