"""
Security middleware and production hardening utilities.
"""

import time
from collections import defaultdict, deque

from fastapi import status
from fastapi.responses import JSONResponse
from loguru import logger

from .config import settings


class RateLimitMiddleware:
    """Pure ASGI sliding-window rate limiter for public and ingestion endpoints."""

    _INGESTION_LIMIT = (60, 120)
    _DEFAULT_LIMIT = (60, 300)
    _STRICT_LIMIT = (60, 30)

    _STRICT_PREFIXES = ("/api/auth/",)
    _INGESTION_PREFIXES = ("/ingest/",)

    def __init__(self, app):
        self.app = app
        self._windows: dict[str, deque[float]] = defaultdict(deque)
        self._last_pruned: float = time.time()

    @staticmethod
    def _get_header(headers: list[tuple[bytes, bytes]], name: bytes) -> str:
        for k, v in headers:
            if k.lower() == name:
                return v.decode("latin-1")
        return ""

    def _get_client_ip(self, scope: dict, headers: list[tuple[bytes, bytes]]) -> str:
        xff = self._get_header(headers, b"x-forwarded-for")
        if xff:
            return xff.split(",")[0].strip()
        client = scope.get("client")
        return client[0] if client else "unknown"

    def _limit_for(self, path: str) -> tuple[int, int]:
        for prefix in self._STRICT_PREFIXES:
            if path.startswith(prefix):
                return self._STRICT_LIMIT
        for prefix in self._INGESTION_PREFIXES:
            if path.startswith(prefix):
                return self._INGESTION_LIMIT
        return self._DEFAULT_LIMIT

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        method = scope.get("method", "GET")
        headers = scope.get("headers") or []
        if (
            method == "OPTIONS"
            or self._get_header(headers, b"upgrade").lower() == "websocket"
        ):
            await self.app(scope, receive, send)
            return

        ip = self._get_client_ip(scope, headers)
        path = scope.get("path", "/")
        window_s, max_req = self._limit_for(path)

        now = time.time()
        if now - self._last_pruned > 300.0 or len(self._windows) > 5000:
            self._last_pruned = now
            stale_ips = [
                k
                for k, timestamps in list(self._windows.items())
                if not timestamps or timestamps[-1] < now - 300.0
            ]
            for k in stale_ips:
                self._windows.pop(k, None)

        cutoff = now - window_s
        hits = self._windows[ip]
        while hits and hits[0] < cutoff:
            hits.popleft()

        if len(hits) >= max_req:
            logger.warning("Rate limit exceeded: ip={} path={}", ip, path)
            resp = JSONResponse(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                content={
                    "detail": "Too many requests right now. Please wait a moment and try again."
                },
                headers={"Retry-After": str(window_s)},
            )
            await resp(scope, receive, send)
            return

        hits.append(now)
        await self.app(scope, receive, send)


def validate_production_secrets() -> None:
    """
    Crash at startup if running in production with placeholder/insecure secrets.
    Call this from lifespan before serving any requests.
    """
    if settings.ENVIRONMENT not in ("production", "prod"):
        return

    explicit_kek = (settings.KEK_SECRET or "").strip()
    if explicit_kek and set(explicit_kek) == {"0"}:
        raise RuntimeError(
            "FATAL: KEK_SECRET is the zero-key default. "
            "Generate a random 64-char hex string and set it in your environment."
        )

    insecure_secret = settings.APP_SECRET_KEY in ("change-me-in-production", "")
    if insecure_secret:
        raise RuntimeError(
            "FATAL: APP_SECRET_KEY is the default placeholder. "
            "Set a strong random secret in your environment."
        )

    if not settings.SUPABASE_SERVICE_ROLE_KEY:
        raise RuntimeError(
            "FATAL: SUPABASE_SERVICE_ROLE_KEY is required in production."
        )
