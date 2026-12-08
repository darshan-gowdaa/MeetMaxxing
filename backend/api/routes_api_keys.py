"""API Keys management endpoints backed by modular BYOK key service."""

import asyncio
from datetime import UTC, datetime
import hashlib
import time
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from loguru import logger
from pydantic import BaseModel

from ..core.auth import get_current_user
from ..core.byok import (
    decrypt_key as _decrypt_key,
    encrypt_key as _encrypt_key,
    invalidate_user_byok_cache,
    resolve_user_byok,
)
from ..core.database import get_supabase_admin
from ..services.api_keys_adapters import (
    EXCLUDED_MODEL_PATTERNS,
    KNOWN_MODEL_TITLES,
    REGISTRY,
    _MODELS_CACHE,
    _MODELS_CACHE_TTL,
    AnthropicAdapter,
    CustomAdapter,
    DeepSeekAdapter,
    GoogleAdapter,
    GroqAdapter,
    HttpProviderAdapter,
    MistralAdapter,
    OpenAIAdapter,
    OpenRouterAdapter,
    PerplexityAdapter,
    ProviderAdapter,
    ValidationResult,
    _normalize_exception,
    _normalize_http_response,
    format_model_name,
    get_cached_models,
    is_chat_model,
    set_cached_models,
)

__all__ = [
    "EXCLUDED_MODEL_PATTERNS",
    "KNOWN_MODEL_TITLES",
    "REGISTRY",
    "_MODELS_CACHE",
    "_MODELS_CACHE_TTL",
    "AnthropicAdapter",
    "CustomAdapter",
    "DeepSeekAdapter",
    "GoogleAdapter",
    "GroqAdapter",
    "HttpProviderAdapter",
    "MistralAdapter",
    "OpenAIAdapter",
    "OpenRouterAdapter",
    "PerplexityAdapter",
    "ProviderAdapter",
    "ValidationResult",
    "_decrypt_key",
    "_encrypt_key",
    "_normalize_exception",
    "_normalize_http_response",
    "format_model_name",
    "get_cached_models",
    "get_supabase_admin",
    "is_chat_model",
    "router",
    "set_cached_models",
]

router = APIRouter(prefix="/api-keys", tags=["api_keys"])


class ProviderKeyPayload(BaseModel):
    provider_id: str
    api_key: str = ""
    key: str = ""

    def require_valid(self) -> tuple[str, str]:
        pid = (self.provider_id or "").strip().lower()
        secret = (self.api_key or self.key or "").strip()
        if not pid or not secret:
            raise HTTPException(400, "Missing provider_id or api_key")
        return pid, secret


PreflightTestRequest = ProviderKeyPayload
FetchModelsRequest = ProviderKeyPayload


class ApiKeyManager:
    """Encapsulates key status persistence, validation unpacking, and model cache lookups."""

    @staticmethod
    async def validate_with_provider(
        provider: Any, secret: str
    ) -> tuple[str, str, str, int]:
        t0 = time.perf_counter()
        if provider and hasattr(provider, "validate"):
            val_res = await provider.validate(secret)
            status = getattr(val_res, "status", val_res[0])
            err_code = getattr(val_res, "error_code", "") or ""
            err_msg = getattr(
                val_res, "error_message", val_res[1] if len(val_res) > 1 else ""
            )
            latency_ms = getattr(
                val_res, "latency_ms", round((time.perf_counter() - t0) * 1000)
            )
            return status, err_code, err_msg, latency_ms
        return (
            "valid" if provider else "invalid",
            "",
            "" if provider else "Unknown provider",
            round((time.perf_counter() - t0) * 1000),
        )

    @staticmethod
    def persist_key_status(
        supabase: Any, key_id: str, status: str, error_msg: str
    ) -> None:
        supabase.table("user_api_keys").update(
            {
                "status": status,
                "last_checked_at": datetime.now(UTC).isoformat(),
                "last_error_message_safe": error_msg if status != "valid" else None,
            }
        ).eq("id", key_id).execute()

    @staticmethod
    async def fetch_models_cached(
        provider: Any, provider_id: str, secret: str
    ) -> list[dict]:
        cache_key = f"{provider_id}:{hashlib.sha256(secret.encode()).hexdigest()[:16]}"
        cached = get_cached_models(cache_key)
        if cached is not None:
            return cached
        try:
            models = await provider.fetch_models(secret)
            set_cached_models(cache_key, models)
            return models
        except Exception as exc:
            logger.error(
                "[BYOK] Error fetching models for provider {}: {}", provider_id, exc
            )
            raise HTTPException(502, f"Failed to fetch models from provider: {exc}")


async def async_status_check(
    key_id: str,
    provider_id: str,
    plaintext_key: str,
    *,
    preserve_if_location_blocked: bool = False,
):
    provider = REGISTRY.get(provider_id)
    status, err_code, error_msg, _ = await ApiKeyManager.validate_with_provider(
        provider, plaintext_key
    )
    if preserve_if_location_blocked and err_code == "location_unsupported":
        return
    try:
        supabase = get_supabase_admin()
        await asyncio.to_thread(
            ApiKeyManager.persist_key_status, supabase, key_id, status, error_msg
        )
    except Exception as exc:
        logger.warning("[BYOK] Background status update failed for {}: {}", key_id, exc)


@router.post("/test")
async def test_key_preflight(
    req: PreflightTestRequest, user: dict = Depends(get_current_user)
):
    """Transient preflight check testing key in-memory without persisting to DB."""
    provider_id, api_key = req.require_valid()
    provider = REGISTRY.get(provider_id)
    if not provider:
        return {
            "valid": False,
            "status": "invalid",
            "latency_ms": 0,
            "error_code": "unknown_provider",
            "error": f"Unknown provider: {provider_id}",
        }
    try:
        (
            status,
            err_code,
            err_msg,
            latency_ms,
        ) = await ApiKeyManager.validate_with_provider(provider, api_key)
        return {
            "valid": status == "valid",
            "status": status,
            "latency_ms": latency_ms,
            "error_code": err_code or None,
            "error": err_msg or None,
        }
    except Exception as exc:
        logger.error("[BYOK] Preflight test error: {}", exc)
        status, err_code, err_msg = _normalize_exception(exc)
        return {
            "valid": False,
            "status": status,
            "latency_ms": 0,
            "error_code": err_code,
            "error": err_msg,
        }


@router.post("/models")
async def post_fetch_models(
    req: FetchModelsRequest, user: dict = Depends(get_current_user)
):
    """Fetch available models with an unsaved key during preflight modal testing."""
    provider_id, api_key = req.require_valid()
    provider = REGISTRY.get(provider_id)
    if not provider:
        raise HTTPException(404, f"Unknown provider: {provider_id}")
    return {
        "models": await ApiKeyManager.fetch_models_cached(
            provider, provider_id, api_key
        )
    }


async def _fetch_user_models_for_provider(provider_id: str, user_id: str) -> dict:
    pid = provider_id.strip().lower()
    provider = REGISTRY.get(pid)
    if not provider:
        raise HTTPException(404, f"Unknown provider: {pid}")

    res = (
        get_supabase_admin()
        .table("user_api_keys")
        .select("*")
        .eq("user_id", user_id)
        .eq("provider_id", pid)
        .neq("status", "invalid")
        .execute()
    )
    keys = res.data or []
    if not keys:
        raise HTTPException(404, f"No active API key found for provider '{pid}'")

    ordered_keys = sorted(
        keys, key=lambda k: bool(k.get("is_default_for_provider")), reverse=True
    )
    plaintext_key = None
    for key_record in ordered_keys:
        try:
            plaintext_key = _decrypt_key(key_record)
            break
        except Exception as exc:
            logger.warning(
                "[BYOK] Key {} failed decrypt during model fetch: {}",
                key_record.get("id"),
                exc,
            )
    if plaintext_key is None:
        raise HTTPException(
            400,
            "Saved key could not be verified under active encryption config. Save a fresh key.",
        )
    return {
        "models": await ApiKeyManager.fetch_models_cached(provider, pid, plaintext_key)
    }


@router.get("/models")
async def get_models_by_query(provider_id: str, user: dict = Depends(get_current_user)):
    """Fetch available models for a provider using user's saved key (query param)."""
    return await _fetch_user_models_for_provider(provider_id, user["user_id"])


@router.get("/{provider_id}/models")
async def get_models_by_path(provider_id: str, user: dict = Depends(get_current_user)):
    """Fetch available models for a provider using user's saved key (path param)."""
    return await _fetch_user_models_for_provider(provider_id, user["user_id"])


@router.get("/")
async def list_keys(user: dict = Depends(get_current_user)):
    res = (
        get_supabase_admin()
        .table("user_api_keys")
        .select(
            "id, provider_id, label, last4, status, last_checked_at, last_error_message_safe, is_default_for_provider"
        )
        .eq("user_id", user["user_id"])
        .execute()
    )
    return {"api_keys": res.data or []}


@router.post("/")
async def add_key(
    data: dict,
    background_tasks: BackgroundTasks,
    user: dict = Depends(get_current_user),
):
    provider_id = str(data.get("provider_id") or "").strip().lower()
    key = data.get("key")
    if not provider_id or not key:
        raise HTTPException(400, "Missing data")

    try:
        raw_label = (data.get("label") or "").strip()
        label = (
            raw_label
            or f"{provider_id.capitalize()} Key {datetime.now().strftime('%b %d %H:%M')}"
        )
        browser_verified = bool(
            data.get("browser_verified") and provider_id == "google"
        )

        enc_data = _encrypt_key(key)
        enc_data.update(
            {
                "user_id": user["user_id"],
                "provider_id": provider_id,
                "label": label,
                "status": "valid" if browser_verified else "unchecked",
                **(
                    {"last_checked_at": datetime.now(UTC).isoformat()}
                    if browser_verified
                    else {}
                ),
            }
        )
        res = (
            get_supabase_admin()
            .table("user_api_keys")
            .upsert(enc_data, on_conflict="user_id,provider_id,label")
            .execute()
        )
        key_record = res.data[0]
        background_tasks.add_task(
            async_status_check,
            key_record["id"],
            provider_id,
            key,
            preserve_if_location_blocked=browser_verified,
        )
        invalidate_user_byok_cache(user["user_id"])
        return {
            "api_key": {
                k: v
                for k, v in key_record.items()
                if k not in {"key_ciphertext", "iv", "auth_tag", "wrapped_dek"}
            }
        }
    except Exception as exc:
        logger.error("Error adding key: {}", exc)
        raise HTTPException(500, "Internal Error while saving key")


@router.post("/{key_id}/check-status")
async def check_status(key_id: str, user: dict = Depends(get_current_user)):
    supabase = get_supabase_admin()
    res = (
        supabase.table("user_api_keys")
        .select("*")
        .eq("id", key_id)
        .eq("user_id", user["user_id"])
        .execute()
    )
    if not res.data:
        raise HTTPException(404, "Not found")

    try:
        pt = _decrypt_key(res.data[0])
    except Exception as exc:
        logger.warning("[BYOK] Check-status decrypt mismatch for {}: {}", key_id, exc)
        err_msg = "Saved credential is no longer valid under the active encryption key."
        ApiKeyManager.persist_key_status(supabase, key_id, "invalid", err_msg)
        invalidate_user_byok_cache(user["user_id"])
        return {"status": "invalid", "error": err_msg, "latency_ms": 0}

    provider = REGISTRY.get(res.data[0]["provider_id"])
    status, _err_code, err, latency_ms = await ApiKeyManager.validate_with_provider(
        provider, pt
    )
    ApiKeyManager.persist_key_status(supabase, key_id, status, err)
    invalidate_user_byok_cache(user["user_id"])
    return {"status": status, "error": err, "latency_ms": latency_ms}


@router.delete("/{key_id}")
async def delete_key(key_id: str, user: dict = Depends(get_current_user)):
    get_supabase_admin().table("user_api_keys").delete().eq("id", key_id).eq(
        "user_id", user["user_id"]
    ).execute()
    invalidate_user_byok_cache(user["user_id"])
    return {"status": "deleted"}


@router.get("/providers")
async def get_providers():
    return {
        "providers": [
            {
                "id": p.id,
                "name": p.name,
                "docs_url": p.docs_url,
                "pattern": p.pattern,
                "pricing": p.pricing,
            }
            for p in REGISTRY.values()
        ]
    }


@router.get("/model-preferences")
async def get_model_preferences(user: dict = Depends(get_current_user)):
    res = (
        get_supabase_admin()
        .table("user_model_preferences")
        .select("*")
        .eq("user_id", user["user_id"])
        .eq("feature_scope", "default_chat")
        .execute()
    )
    data = dict(res.data[0]) if res.data else {"mode": "manual", "model_id": ""}
    byok_cfg = await resolve_user_byok(user["user_id"])
    if byok_cfg:
        data["active_label"] = (
            f"BYOK: {byok_cfg['provider'].capitalize()} ({byok_cfg['model'] or 'default'})"
        )
        data["is_byok"] = True
        data["resolved_provider"] = byok_cfg["provider"]
    else:
        data["active_label"] = (
            "MeetMaxxing AI (Default)"
            if data.get("mode", "manual") == "smart"
            else "MeetMaxxing AI (No key connected)"
        )
        data["is_byok"] = False
        data["resolved_provider"] = "default"
    return data


@router.patch("/model-preferences")
async def update_model_preferences(
    updates: dict, user: dict = Depends(get_current_user)
):
    data: dict[str, Any] = {"user_id": user["user_id"], "feature_scope": "default_chat"}
    if updates.get("mode"):
        data["mode"] = updates["mode"]
    if updates.get("model_id") is not None:
        data["model_id"] = updates["model_id"]
    if updates.get("provider_credential_id") is not None:
        data["provider_credential_id"] = updates["provider_credential_id"] or None

    res = (
        get_supabase_admin()
        .table("user_model_preferences")
        .upsert(data, on_conflict="user_id,feature_scope")
        .execute()
    )
    invalidate_user_byok_cache(user["user_id"])
    return res.data[0] if res.data else {}
