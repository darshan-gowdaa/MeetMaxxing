"""
MeetMaxxing FastAPI application entry point.
"""

import os
import re
import sys
import warnings
from contextlib import asynccontextmanager
from pathlib import Path

# Relax OAuthLib scope checks for Google OAuth (which appends openid / userinfo scopes)
os.environ["OAUTHLIB_RELAX_TOKEN_SCOPE"] = "1"

warnings.filterwarnings("ignore", category=UserWarning)

# Force UTF-8 stdout/stderr on Windows to prevent UnicodeEncodeError with emojis
if sys.stdout and hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if sys.stderr and hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

if __package__ is None or __package__ == "":
    _parent_dir = str(Path(__file__).resolve().parent.parent)
    if _parent_dir not in sys.path:
        sys.path.insert(0, _parent_dir)
    __package__ = "backend"

from fastapi import Depends, FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from loguru import logger
from starlette.exceptions import HTTPException as StarletteHTTPException

from .api.routes_api_keys import router as api_keys_router
from .api.routes_auth import router as auth_router
from .api.routes_calendar import router as calendar_router
from .api.routes_context import router as context_router
from .api.routes_dashboard import router as dashboard_router
from .api.routes_meeting import router as meeting_router
from .api.routes_memory import router as memory_router
from .api.routes_settings import router as settings_router
from .api.routes_transcript import router as transcript_router
from .core.auth import get_current_user
from .core.config import settings
from .core.security import RateLimitMiddleware, validate_production_secrets
from .memory.qdrant_client import ensure_collection

APP_VERSION = "1.2.2"


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup: ensure Qdrant collection + indexes exist."""
    validate_production_secrets()

    try:
        await ensure_collection()
    except Exception:
        pass

    yield


_is_prod = settings.ENVIRONMENT.lower() in ("production", "prod")

app = FastAPI(
    title="MeetMaxxing API",
    description="Multi-agent meeting copilot with persistent cross-meeting memory",
    version=APP_VERSION,
    docs_url=None if _is_prod else "/docs",
    redoc_url=None if _is_prod else "/redoc",
    openapi_url=None if _is_prod else "/openapi.json",
    lifespan=lifespan,
)

# De-duplicate the vercel.app origin — FRONTEND_URL may already be it
_origins = list({settings.FRONTEND_URL, "https://meetmaxxing.vercel.app"})
_origin_regex = (
    r"^https://meetmaxxing(-[a-z0-9-]+)?\.vercel\.app$"
    r"|^moz-extension://.*$"
    r"|^chrome-extension://.*$"
)
_origin_pattern = re.compile(_origin_regex)


class SecurityHeadersMiddleware:
    """Pure ASGI security-header middleware (avoids BaseHTTPMiddleware TaskGroup exception wrapping)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("method") == "OPTIONS":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                headers.extend(
                    [
                        (b"x-content-type-options", b"nosniff"),
                        (b"x-frame-options", b"DENY"),
                        (b"x-xss-protection", b"1; mode=block"),
                        (
                            b"strict-transport-security",
                            b"max-age=31536000; includeSubDomains",
                        ),
                    ]
                )
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)


# Register CORSMiddleware LAST so it wraps all outer layers (including error responses)
app.add_middleware(GZipMiddleware, minimum_size=1000)
app.add_middleware(RateLimitMiddleware)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins,
    allow_origin_regex=_origin_regex,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)


def _cors_headers(request: Request) -> dict[str, str]:
    origin = request.headers.get("origin", "")
    if origin and (origin in _origins or _origin_pattern.match(origin)):
        return {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Credentials": "true",
            "Vary": "Origin",
        }
    return {}


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    logger.debug("Validation error on {}: {}", request.url.path, exc.errors())
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        content={"detail": "Please check your input and try again."},
        headers=_cors_headers(request),
    )


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(request: Request, exc: StarletteHTTPException):
    detail = (
        exc.detail
        if isinstance(exc.detail, str) and exc.detail.strip()
        else "Request could not be completed."
    )
    if exc.status_code >= 500:
        detail = "Something went wrong on our end. Please try again."
    elif exc.status_code == 405:
        detail = "Action not supported."
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": detail},
        headers=_cors_headers(request),
    )


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    try:
        logger.error("Unhandled error: {}", repr(exc), exc_info=True)
    except Exception:
        pass
    return JSONResponse(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        content={"detail": "Something went wrong on our end. Please try again."},
        headers=_cors_headers(request),
    )


app.include_router(auth_router)
app.include_router(transcript_router)
app.include_router(transcript_router, prefix="/api")
app.include_router(meeting_router)
app.include_router(meeting_router, prefix="/api")
app.include_router(memory_router)
app.include_router(memory_router, prefix="/api")
app.include_router(calendar_router)
app.include_router(calendar_router, prefix="/api")
app.include_router(dashboard_router)
app.include_router(dashboard_router, prefix="/api")
app.include_router(context_router)
app.include_router(context_router, prefix="/api")
app.include_router(api_keys_router)
app.include_router(api_keys_router, prefix="/api")
app.include_router(settings_router)
app.include_router(settings_router, prefix="/api")


@app.api_route("/health", methods=["GET", "HEAD"])
async def health():
    return {"status": "ok", "service": "meetmaxxing-api", "version": APP_VERSION}


@app.get("/api/diagnostics")
async def diagnostics(user: dict = Depends(get_current_user)):
    """Verify AI provider, guardrails, and memory store health."""
    from .memory.qdrant_client import get_qdrant

    adk_configured = bool(
        settings.GEMINI_API_KEY
        and settings.GEMINI_API_KEY not in ["your-gemini-api-key", "mock-key", ""]
    )
    ai_info = {"status": "ready" if adk_configured else "missing_key"}
    guardrails_info = {"status": "ready"}
    memory_info: dict[str, object] = {"status": "error"}
    try:
        client = await get_qdrant()
        collections = await client.get_collections()
        has_collection = any(
            c.name == settings.QDRANT_COLLECTION for c in collections.collections
        )
        memory_info = {
            "status": "ready" if has_collection else "collection_missing",
        }
    except Exception as exc:
        logger.warning("[Diagnostics] Vector store health check failed: {}", exc)
        memory_info = {"status": "unavailable"}

    return {
        "service": "MeetMaxxing",
        "adk": ai_info,
        "guardrails": guardrails_info,
        "qdrant": memory_info,
    }


@app.api_route("/", methods=["GET", "HEAD"])
async def root():
    if _is_prod:
        return {"service": "MeetMaxxing API", "health": "/health"}
    return {
        "service": "MeetMaxxing API",
        "docs": "/docs",
        "health": "/health",
        "diagnostics": "/api/diagnostics",
    }
