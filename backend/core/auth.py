import hashlib
import time
import httpx
from cachetools import TTLCache
from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jose import jwt
from loguru import logger

bearer_scheme = HTTPBearer(auto_error=False)

# Short TTL cache for validated user tokens to eliminate repeated remote auth latency
# SHA256(token) -> (expires_at, user_dict)
_TOKEN_CACHE: TTLCache[str, tuple[float, dict]] = TTLCache(maxsize=512, ttl=60.0)
_TOKEN_CACHE_TTL = 60.0  # seconds
_TOKEN_CACHE_MAX = 512

# JWKS cache for Supabase asymmetric tokens (ES256/RS256)
_JWKS_CACHE: TTLCache[str, list[dict]] = TTLCache(maxsize=4, ttl=3600.0)


async def _get_supabase_jwks(supabase_url: str) -> list[dict]:
    base = (supabase_url or "").strip().rstrip("/")
    if not base or "your-project" in base:
        return []
    cached = _JWKS_CACHE.get(base)
    if cached is not None:
        return cached
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            res = await client.get(f"{base}/auth/v1/.well-known/jwks.json")
            if res.status_code == 200:
                keys = res.json().get("keys") or []
                if isinstance(keys, list) and keys:
                    _JWKS_CACHE[base] = keys
                    return keys
    except Exception as e:
        logger.debug("[Auth] Failed fetching Supabase JWKS: {}", type(e).__name__)
    return []


def _prune_token_cache() -> None:
    """Evict expired entries; also cap total size to prevent unbounded growth."""
    now = time.time()
    expired_keys = [k for k, (exp, _) in list(_TOKEN_CACHE.items()) if now >= exp]
    for k in expired_keys:
        _TOKEN_CACHE.pop(k, None)


async def get_user_from_token(token: str) -> dict:
    """Validate a Supabase JWT and return the user payload.

    Shared by the REST dependency (`get_current_user`) and the WebSocket
    endpoint, which cannot use the Bearer header and receives the token via
    query param or `Sec-WebSocket-Protocol` subprotocol instead.
    """
    if not token:
        raise HTTPException(status_code=401, detail="Authentication required")

    now = time.time()
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    _prune_token_cache()
    cached = _TOKEN_CACHE.get(token_hash)
    if cached and now < cached[0]:
        return cached[1]

    # Fast path: locally verify JWT signature via HS256 secret or Supabase JWKS (ES256/RS256)
    from .config import settings

    try:
        header = jwt.get_unverified_header(token)
        alg = str(header.get("alg") or "").upper()
        kid = header.get("kid")
        payload = None

        if alg == "HS256" and settings.SUPABASE_JWT_SECRET:
            payload = jwt.decode(
                token,
                settings.SUPABASE_JWT_SECRET,
                algorithms=["HS256"],
                audience="authenticated",
                options={"verify_aud": True},
            )
        elif alg in ("ES256", "RS256", "EDDSA") and settings.SUPABASE_URL:
            jwks = await _get_supabase_jwks(settings.SUPABASE_URL)
            matching = next((k for k in jwks if (not kid or k.get("kid") == kid)), None)
            if matching:
                payload = jwt.decode(
                    token,
                    matching,
                    algorithms=[alg],
                    audience="authenticated",
                    options={"verify_aud": True},
                )

        if isinstance(payload, dict) and payload.get("sub"):
            user_id = payload["sub"]
            org_id = (payload.get("app_metadata") or {}).get("org_id", user_id)
            user_info = {
                "user_id": user_id,
                "org_id": org_id,
                "email": payload.get("email"),
            }
            exp_claim = payload.get("exp")
            cache_ttl = (
                min(_TOKEN_CACHE_TTL, max(1.0, float(exp_claim) - now))
                if exp_claim
                else _TOKEN_CACHE_TTL
            )
            if cache_ttl >= 1.0:
                _TOKEN_CACHE[token_hash] = (now + cache_ttl, user_info)
            return user_info
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token expired")
    except Exception as e:
        logger.debug("[Auth] Local JWT decode failed, trying remote: {}", e)

    try:
        import asyncio
        from .database import get_supabase

        supabase = get_supabase()

        # Non-blocking threadpool fallback to Supabase Auth API
        user_resp = await asyncio.to_thread(supabase.auth.get_user, token)
        if not user_resp or not user_resp.user:
            logger.warning("[Auth] Supabase returned no user for token")
            raise HTTPException(status_code=401, detail="Invalid token")

        user = user_resp.user

        try:
            payload = jwt.decode(
                token, "", options={"verify_signature": False, "verify_aud": False}
            )
            org_id = (
                (payload.get("app_metadata") or {}).get("org_id", user.id)
                if isinstance(payload, dict)
                else user.id
            )
        except Exception:
            org_id = user.id

        user_info = {"user_id": user.id, "org_id": org_id, "email": user.email}
        exp_claim = (
            payload.get("exp")
            if "payload" in locals() and isinstance(payload, dict)
            else None
        )
        cache_ttl = (
            min(_TOKEN_CACHE_TTL, max(1.0, float(exp_claim) - now))
            if exp_claim
            else _TOKEN_CACHE_TTL
        )
        if cache_ttl >= 1.0:
            _TOKEN_CACHE[token_hash] = (now + cache_ttl, user_info)
        return user_info
    except HTTPException:
        raise
    except Exception as e:
        logger.warning("[Auth] JWT validation failed: {}", type(e).__name__)
        raise HTTPException(status_code=401, detail="Invalid token")


async def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
) -> dict:
    """Validate Supabase JWT token and return user payload."""
    if credentials is None:
        raise HTTPException(status_code=401, detail="Authentication required")

    return await get_user_from_token(credentials.credentials)
