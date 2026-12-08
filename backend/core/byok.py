"""BYOK encryption, credential resolution, and OOP provider dispatch strategies."""

from abc import ABC, abstractmethod
import asyncio
from dataclasses import dataclass, field
import hashlib
import os
import time
from typing import Any

from cachetools import TTLCache
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import httpx
from loguru import logger

from .config import settings
from .database import get_supabase_admin

_BYOK_CACHE: TTLCache[str, tuple[float, dict[str, Any] | None, str]] = TTLCache(
    maxsize=1000, ttl=30.0
)
_CACHE_TTL_SECONDS = 30.0
_BYOK_EPOCHS: dict[str, int] = {}


class KeyEnvelopeCrypto:
    """AES-GCM envelope encryption/decryption for user API credentials."""

    @staticmethod
    def derive_fallback_kek() -> bytes:
        seed = (
            settings.SUPABASE_SERVICE_ROLE_KEY
            or settings.SUPABASE_JWT_SECRET
            or settings.APP_SECRET_KEY
        )
        if seed and seed != "change-me-in-production":
            return hashlib.sha256(f"meetmaxxing:kek:v1:{seed}".encode()).digest()
        return b"0" * 32

    @classmethod
    def get_kek(cls) -> bytes:
        raw = (settings.KEK_SECRET or "").strip().strip('"').strip("'")
        if raw and set(raw) != {"0"}:
            try:
                parsed = bytes.fromhex(raw)
                if len(parsed) in (16, 24, 32):
                    return parsed
            except ValueError:
                pass
            return hashlib.sha256(raw.encode()).digest()
        return cls.derive_fallback_kek()

    @classmethod
    def encrypt(cls, plaintext_key: str) -> dict:
        dek = AESGCM.generate_key(bit_length=256)
        iv = os.urandom(12)
        ct_with_tag = AESGCM(dek).encrypt(iv, plaintext_key.encode(), None)

        iv_kek = os.urandom(12)
        wrapped_dek = AESGCM(cls.get_kek()).encrypt(iv_kek, dek, None)
        return {
            "key_ciphertext": ct_with_tag[:-16].hex(),
            "iv": iv.hex(),
            "auth_tag": ct_with_tag[-16:].hex(),
            "wrapped_dek": (iv_kek + wrapped_dek).hex(),
            "kms_key_id": "local_kek_v1",
            "last4": plaintext_key[-4:] if len(plaintext_key) > 4 else plaintext_key,
        }

    @classmethod
    def decrypt(cls, record: dict) -> str:
        wrapped = bytes.fromhex(record["wrapped_dek"])
        dek = AESGCM(cls.get_kek()).decrypt(wrapped[:12], wrapped[12:], None)
        ct = bytes.fromhex(record["key_ciphertext"]) + bytes.fromhex(record["auth_tag"])
        return AESGCM(dek).decrypt(bytes.fromhex(record["iv"]), ct, None).decode()


class ByokResolver:
    """Resolves user model preference + decrypted credential using ordered selection priority."""

    @staticmethod
    def infer_provider(model_id: str) -> str:
        """Infer provider only from explicit namespace conventions, avoiding hardcoded model lists."""
        m = model_id.lower().strip()
        if not m:
            return ""
        if m.startswith("openrouter/") or m.endswith(":free"):
            return "openrouter"
        if m.startswith("models/"):
            return "google"
        return ""

    @staticmethod
    def _pick_default(records: list[dict[str, Any]]) -> dict[str, Any] | None:
        if not records:
            return None
        return next(
            (k for k in records if k.get("is_default_for_provider")),
            records[0],
        )

    @classmethod
    def _select_credential(
        cls,
        keys: list[dict[str, Any]],
        provider_id: str,
        pref_credential_id: str | None,
    ) -> tuple[dict[str, Any] | None, str]:
        by_cred = (
            next((k for k in keys if k.get("id") == pref_credential_id), None)
            if pref_credential_id
            else None
        )
        # Honor explicit saved credential selection first unless a distinct provider prefix overrides it
        if by_cred and (not provider_id or by_cred.get("provider_id") == provider_id):
            return by_cred, by_cred.get("provider_id", provider_id)

        if provider_id:
            match = cls._pick_default(
                [k for k in keys if k.get("provider_id") == provider_id]
            )
            if match:
                return match, provider_id

        if by_cred:
            return by_cred, by_cred.get("provider_id", "")

        fallback_key = cls._pick_default(keys)
        if fallback_key:
            return fallback_key, fallback_key.get("provider_id", "")

        return None, provider_id

    @classmethod
    async def resolve_with_mode(
        cls, user_id: str | None
    ) -> tuple[dict[str, Any] | None, str]:
        if not user_id:
            return None, "smart"

        now = time.time()
        epoch = _BYOK_EPOCHS.get(user_id, 0)
        if user_id in _BYOK_CACHE:
            ts, cached_val, cached_mode = _BYOK_CACHE[user_id]
            if now - ts < _CACHE_TTL_SECONDS:
                return cached_val, cached_mode

        try:
            supabase = get_supabase_admin()
            pref_res = await asyncio.to_thread(
                lambda: (
                    supabase.table("user_model_preferences")
                    .select("*")
                    .eq("user_id", user_id)
                    .eq("feature_scope", "default_chat")
                    .execute()
                )
            )
            prefs = pref_res.data[0] if pref_res.data else None
            mode = (prefs.get("mode") or "smart") if prefs else "smart"
            if not prefs or mode != "manual":
                if _BYOK_EPOCHS.get(user_id, 0) == epoch:
                    _BYOK_CACHE[user_id] = (now, None, mode)
                return None, mode

            chosen_model = (prefs.get("model_id") or "").strip()
            if chosen_model:
                from ..services.api_keys_adapters import is_chat_model

                if not is_chat_model(chosen_model):
                    chosen_model = ""
            pref_cred_id = prefs.get("provider_credential_id")
            inferred = cls.infer_provider(chosen_model)

            keys_res = await asyncio.to_thread(
                lambda: (
                    supabase.table("user_api_keys")
                    .select("*")
                    .eq("user_id", user_id)
                    .neq("status", "invalid")
                    .execute()
                )
            )
            keys = keys_res.data or []
            target, resolved_provider = cls._select_credential(
                keys, inferred, pref_cred_id
            )
            if not target:
                if _BYOK_EPOCHS.get(user_id, 0) == epoch:
                    _BYOK_CACHE[user_id] = (now, None, "manual")
                return None, "manual"

            resolved = {
                "provider": resolved_provider or target.get("provider_id", "custom"),
                "model": chosen_model,
                "api_key": decrypt_key(target),
            }
            if _BYOK_EPOCHS.get(user_id, 0) == epoch:
                _BYOK_CACHE[user_id] = (now, resolved, "manual")
            return resolved, "manual"
        except Exception as e:
            logger.warning("[BYOK] Failed to resolve user key: {}", e)
            return None, "smart"

    @classmethod
    async def resolve(cls, user_id: str | None) -> dict[str, Any] | None:
        cfg, _ = await cls.resolve_with_mode(user_id)
        return cfg


class ByokClientStrategy(ABC):
    """Strategy interface for invoking a user's external LLM credential."""

    @abstractmethod
    async def generate(
        self,
        http_client: httpx.AsyncClient,
        model: str,
        api_key: str,
        prompt: str,
        system_instruction: str,
        temperature: float,
        max_tokens: int,
        response_format_json: bool,
    ) -> str | None:
        """Invoke provider API and return trimmed text or None."""


async def resolve_provider_models(
    provider: str,
    api_key: str,
    *,
    exclude: set[str] | None = None,
) -> list[str]:
    """Dynamically fetch & cache ranked chat model IDs for a BYOK provider without hardcoding."""
    from ..services.api_keys_adapters import (
        REGISTRY,
        get_cached_models,
        set_cached_models,
    )

    adapter = REGISTRY.get(provider)
    if not adapter or not api_key:
        return []
    key_hash = hashlib.sha256(api_key.strip().encode()).hexdigest()[:16]
    cache_key = f"byok:{provider}:listed:{key_hash}"
    models = get_cached_models(cache_key)
    if models is None:
        try:
            models = await adapter.fetch_models(api_key, verify=False)
            if models:
                set_cached_models(cache_key, models)
        except Exception as exc:
            logger.debug(
                "[BYOK] Dynamic model discovery failed for {}: {}", provider, exc
            )
            models = []
    skip = {m.strip().removeprefix("models/") for m in (exclude or set()) if m}
    out: list[str] = []
    for entry in models or []:
        mid = str(entry.get("id") or "").strip().removeprefix("models/")
        if mid and mid not in skip:
            out.append(mid)
    return out


@dataclass(frozen=True)
class OpenAICompatByokClient(ByokClientStrategy):
    """Unified strategy for OpenAI-compatible BYOK endpoints."""

    url: str
    provider_tag: str
    timeout: float = 12.0
    supports_json_mode: bool = True
    strip_openrouter_prefix: bool = False
    extra_headers: dict[str, str] = field(default_factory=dict)

    async def generate(
        self,
        http_client: httpx.AsyncClient,
        model: str,
        api_key: str,
        prompt: str,
        system_instruction: str,
        temperature: float,
        max_tokens: int,
        response_format_json: bool,
    ) -> str | None:
        from .llm_fallback import _build_messages, _call_openai_compat

        selected_model = (model or "").strip()
        if self.strip_openrouter_prefix:
            if selected_model.startswith("openrouter/"):
                selected_model = selected_model.replace("openrouter/", "", 1)
            if selected_model == "auto":
                selected_model = ""
        if not selected_model:
            provider_id = self.provider_tag.removesuffix("-byok")
            discovered = await resolve_provider_models(provider_id, api_key)
            if not discovered:
                return None
            selected_model = discovered[0]

        return await _call_openai_compat(
            http_client=http_client,
            url=self.url,
            key=api_key,
            model=selected_model,
            messages=_build_messages(system_instruction, prompt),
            temperature=temperature,
            max_tokens=max_tokens,
            response_format_json=response_format_json and self.supports_json_mode,
            extra_headers=self.extra_headers or None,
            provider=self.provider_tag,
            timeout=self.timeout,
        )


class AnthropicByokClient(ByokClientStrategy):
    """Strategy for Anthropic Messages API."""

    async def generate(
        self,
        http_client: httpx.AsyncClient,
        model: str,
        api_key: str,
        prompt: str,
        system_instruction: str,
        temperature: float,
        max_tokens: int,
        response_format_json: bool,
    ) -> str | None:
        selected_model = (model or "").strip()
        if not selected_model:
            discovered = await resolve_provider_models("anthropic", api_key)
            if not discovered:
                return None
            selected_model = discovered[0]
        payload: dict[str, Any] = {
            "model": selected_model,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "messages": [{"role": "user", "content": prompt}],
        }
        if system_instruction:
            payload["system"] = system_instruction

        res = await http_client.post(
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": api_key.strip(),
                "anthropic-version": "2023-06-01",
                "Content-Type": "application/json",
            },
            json=payload,
            timeout=14.0,
        )
        if res.status_code == 200:
            content = res.json().get("content", [])
            if content and isinstance(content, list):
                return content[0].get("text", "").strip()
        logger.warning(
            "[BYOK Anthropic] status {}: {}", res.status_code, res.text[:160]
        )
        return None


class GoogleByokClient(ByokClientStrategy):
    """Strategy for Google Gemini REST/SDK with geo-block relay bypass and thinking extraction."""

    @staticmethod
    def _build_rest_body(
        clean_model: str,
        prompt: str,
        system_instruction: str,
        temperature: float,
        max_tokens: int,
        response_format_json: bool,
    ) -> dict[str, Any]:
        is_gemma = "gemma" in clean_model.lower()
        effective_prompt = (
            f"{system_instruction}\n\n{prompt}"
            if (is_gemma and system_instruction)
            else prompt
        )
        body: dict[str, Any] = {
            "contents": [{"role": "user", "parts": [{"text": effective_prompt}]}],
            # Ensure ample headroom so internal reasoning tokens never truncate visible text
            "generationConfig": {
                "temperature": temperature,
                "maxOutputTokens": max(max_tokens, 2048),
            },
        }
        if system_instruction and not is_gemma:
            body["systemInstruction"] = {"parts": [{"text": system_instruction}]}
        if response_format_json and not is_gemma:
            body["generationConfig"]["responseMimeType"] = "application/json"
        return body

    async def generate(
        self,
        http_client: httpx.AsyncClient,
        model: str,
        api_key: str,
        prompt: str,
        system_instruction: str,
        temperature: float,
        max_tokens: int,
        response_format_json: bool,
    ) -> str | None:
        from ..services.api_keys_adapters import (
            _normalize_http_response,
            call_gemini_via_relay,
            extract_gemini_text,
            is_google_direct_blocked,
            mark_google_direct_blocked,
        )

        clean_key = api_key.strip().strip('"').strip("'")
        clean_model = (model or "").strip().removeprefix("models/")
        if not clean_model:
            discovered = await resolve_provider_models("google", clean_key)
            if not discovered:
                return None
            clean_model = discovered[0]

        rest_body = self._build_rest_body(
            clean_model,
            prompt,
            system_instruction,
            temperature,
            max_tokens,
            response_format_json,
        )

        # Fast-path straight to US relay when server region is already known geo-blocked
        if is_google_direct_blocked():
            relay_res = await call_gemini_via_relay(
                f"models/{clean_model}:generateContent",
                clean_key,
                method="POST",
                json_body=rest_body,
                timeout=16.0,
                client=http_client,
            )
            if relay_res is not None:
                if relay_res.status_code == 200:
                    text = extract_gemini_text(relay_res.json())
                    if text:
                        return text
                logger.warning(
                    "[BYOK Gemini Relay] model={} status={}: {}",
                    clean_model,
                    relay_res.status_code,
                    (relay_res.text or "")[:180],
                )
            return None

        # Try direct Google REST v1beta first (single hop, uniform schema, skips thought parts)
        rest_url = f"https://generativelanguage.googleapis.com/v1beta/models/{clean_model}:generateContent"
        try:
            r_res = await http_client.post(
                rest_url,
                headers={
                    "x-goog-api-key": clean_key,
                    "Content-Type": "application/json",
                },
                json=rest_body,
                timeout=14.0,
            )
            if r_res.status_code == 200:
                text = extract_gemini_text(r_res.json())
                if text:
                    return text
            _, err_code, _ = _normalize_http_response(r_res.status_code, r_res.text)
            if err_code == "location_unsupported":
                mark_google_direct_blocked()
                relay_res = await call_gemini_via_relay(
                    f"models/{clean_model}:generateContent",
                    clean_key,
                    method="POST",
                    json_body=rest_body,
                    timeout=16.0,
                    client=http_client,
                )
                if relay_res is not None:
                    if relay_res.status_code == 200:
                        text = extract_gemini_text(relay_res.json())
                        if text:
                            return text
                    logger.warning(
                        "[BYOK Gemini Relay] model={} status={}: {}",
                        clean_model,
                        relay_res.status_code,
                        (relay_res.text or "")[:180],
                    )
            else:
                logger.warning(
                    "[BYOK Gemini REST] model={} status={}: {}",
                    clean_model,
                    r_res.status_code,
                    (r_res.text or "")[:180],
                )
        except Exception as ge:
            logger.warning("[BYOK Gemini REST] model={} failed: {!r}", clean_model, ge)
        return None


BYOK_CLIENTS: dict[str, ByokClientStrategy] = {
    "openai": OpenAICompatByokClient(
        url="https://api.openai.com/v1/chat/completions",
        provider_tag="openai-byok",
        timeout=12.0,
    ),
    "groq": OpenAICompatByokClient(
        url="https://api.groq.com/openai/v1/chat/completions",
        provider_tag="groq-byok",
    ),
    "openrouter": OpenAICompatByokClient(
        url="https://openrouter.ai/api/v1/chat/completions",
        provider_tag="openrouter-byok",
        strip_openrouter_prefix=True,
        extra_headers={
            "HTTP-Referer": "https://meetmaxxing.vercel.app",
            "X-Title": "MeetMaxxing",
        },
    ),
    "deepseek": OpenAICompatByokClient(
        url="https://api.deepseek.com/chat/completions",
        provider_tag="deepseek-byok",
        timeout=12.0,
    ),
    "mistral": OpenAICompatByokClient(
        url="https://api.mistral.ai/v1/chat/completions",
        provider_tag="mistral-byok",
    ),
    "perplexity": OpenAICompatByokClient(
        url="https://api.perplexity.ai/chat/completions",
        provider_tag="perplexity-byok",
        supports_json_mode=False,
    ),
    "anthropic": AnthropicByokClient(),
    "google": GoogleByokClient(),
}


# ─── Backwards-Compatible Module Facades ──────────────────────────────────────
_derive_fallback_kek = KeyEnvelopeCrypto.derive_fallback_kek
get_kek = KeyEnvelopeCrypto.get_kek
encrypt_key = KeyEnvelopeCrypto.encrypt
decrypt_key = KeyEnvelopeCrypto.decrypt
_infer_provider_from_model = ByokResolver.infer_provider
resolve_user_byok = ByokResolver.resolve
resolve_user_byok_with_mode = ByokResolver.resolve_with_mode


async def resolve_user_google_key(user_id: str | None) -> str | None:
    """Return user's Google BYOK API key when BYOK mode resolves to Google."""
    if not user_id:
        return None
    cfg = await resolve_user_byok(user_id)
    if cfg and cfg.get("provider") == "google" and cfg.get("api_key"):
        return str(cfg["api_key"])
    return None


def invalidate_user_byok_cache(user_id: str) -> None:
    """Purge cached BYOK status when settings change."""
    _BYOK_EPOCHS[user_id] = _BYOK_EPOCHS.get(user_id, 0) + 1
    _BYOK_CACHE.pop(user_id, None)


async def call_byok_provider(
    http_client: httpx.AsyncClient,
    provider: str,
    model: str,
    api_key: str,
    prompt: str,
    system_instruction: str = "",
    temperature: float = 0.3,
    max_tokens: int = 600,
    response_format_json: bool = False,
) -> str | None:
    """Dispatch BYOK LLM call via the registered strategy for `provider`."""
    strategy = BYOK_CLIENTS.get((provider or "").lower())
    if not strategy:
        return None
    try:
        return await strategy.generate(
            http_client=http_client,
            model=model,
            api_key=api_key,
            prompt=prompt,
            system_instruction=system_instruction,
            temperature=temperature,
            max_tokens=max_tokens,
            response_format_json=response_format_json,
        )
    except Exception as e:
        logger.warning("[BYOK] Failed to call provider {}: {}", provider, e)
        return None
