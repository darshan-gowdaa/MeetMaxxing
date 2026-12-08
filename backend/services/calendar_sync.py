"""Google Calendar synchronization helpers, OAuth codec/service, and repository."""

import asyncio
import base64
from datetime import UTC, datetime, timedelta
import hashlib
import hmac
import inspect
import json
import logging
import secrets
import time
from typing import Any
import urllib.parse

from fastapi import HTTPException, Request
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field

from ..core.config import settings
from ..core.database import get_meeting_record
from ..core.redis_client import consume_pending_oauth_grant, store_pending_oauth_grant

DEFAULT_CALENDAR_PREFERENCES = {
    "auto_schedule_followups": True,
    "followup_mode": "prompt",  # "prompt" or "auto"
    "lead_days": 3,
    "time_block_actions": True,
    "context_sync": True,
}

_ALLOWED_REDIRECT_HOSTS = {
    "meetmaxxing-api.onrender.com",
    "localhost",
    "localhost:8000",
    "127.0.0.1",
    "127.0.0.1:8000",
}


class CalendarPreferencesRequest(BaseModel):
    auto_schedule_followups: bool = True
    followup_mode: str = "prompt"
    lead_days: int = Field(default=3, ge=1, le=14)
    time_block_actions: bool = True
    context_sync: bool = True


class OAuthStateCodec:
    """Signs, validates, and sanitizes OAuth redirect URIs, origins, and HMAC state tokens."""

    @staticmethod
    def resolve_redirect_uri(
        request: Request, client_redirect_uri: str | None = None
    ) -> str:
        if client_redirect_uri:
            parsed = urllib.parse.urlparse(client_redirect_uri)
            if parsed.netloc in _ALLOWED_REDIRECT_HOSTS and parsed.path in {
                "/calendar/callback",
                "/api/calendar/callback",
            }:
                return client_redirect_uri

        host = (
            request.headers.get("x-forwarded-host")
            or request.headers.get("host")
            or request.url.netloc
        )
        if any(h in host for h in ("localhost", "127.0.0.1")):
            return f"http://{host}/calendar/callback"
        if "onrender.com" in host:
            return f"https://{host}/calendar/callback"
        return (
            settings.GOOGLE_REDIRECT_URI
            or "https://meetmaxxing-api.onrender.com/calendar/callback"
        )

    @staticmethod
    def sanitize_frontend_origin(origin: str | None) -> str:
        default_parsed = urllib.parse.urlparse(
            settings.FRONTEND_URL or "https://meetmaxxing.vercel.app"
        )
        default_origin = (
            f"{default_parsed.scheme}://{default_parsed.netloc}".rstrip("/")
            if default_parsed.scheme and default_parsed.netloc
            else "https://meetmaxxing.vercel.app"
        )
        allowed = {"https://meetmaxxing.vercel.app", default_origin}
        if settings.ENVIRONMENT not in ("production", "prod"):
            allowed.update({"http://localhost:3000", "http://127.0.0.1:3000"})
        if not origin:
            return default_origin
        parsed = urllib.parse.urlparse(origin.strip())
        candidate = (
            f"{parsed.scheme.lower()}://{parsed.netloc.lower()}".rstrip("/")
            if parsed.scheme and parsed.netloc
            else ""
        )
        if candidate in allowed or (
            parsed.scheme.lower() == "https"
            and parsed.netloc.lower().startswith("meetmaxxing-")
            and parsed.netloc.lower().endswith(".vercel.app")
        ):
            return candidate
        return default_origin

    @staticmethod
    def compute_sig(
        user_id: str,
        redirect_uri: str,
        frontend_origin: str,
        nonce: str,
        exp: int,
    ) -> str:
        key = (settings.APP_SECRET_KEY or "fallback-secret").encode()
        msg = f"{user_id}:{redirect_uri}:{frontend_origin}:{nonce}:{exp}".encode()
        return hmac.new(key, msg, hashlib.sha256).hexdigest()[:32]

    @classmethod
    def encode(
        cls,
        user_id: str,
        redirect_uri: str,
        frontend_origin: str,
    ) -> str:
        nonce = secrets.token_urlsafe(16)
        exp = int(time.time()) + 600
        payload = {
            "user_id": user_id,
            "redirect_uri": redirect_uri,
            "frontend_origin": frontend_origin,
            "nonce": nonce,
            "exp": exp,
            "sig": cls.compute_sig(user_id, redirect_uri, frontend_origin, nonce, exp),
        }
        return base64.urlsafe_b64encode(json.dumps(payload).encode()).decode()

    @classmethod
    def decode(cls, state: str) -> dict:
        if not state:
            return {}
        try:
            padded = state + "=" * (-len(state) % 4)
            payload = json.loads(
                base64.urlsafe_b64decode(padded.encode()).decode("utf-8")
            )
            if not isinstance(payload, dict):
                return {}
            sig = payload.get("sig")
            user_id = payload.get("user_id")
            redirect_uri = payload.get("redirect_uri")
            frontend_origin = payload.get("frontend_origin")
            nonce = payload.get("nonce")
            exp = payload.get("exp")
            if (
                not all(
                    isinstance(v, str)
                    for v in (sig, user_id, redirect_uri, frontend_origin, nonce)
                )
                or not user_id
                or not isinstance(exp, int)
            ):
                return {}
            if exp < int(time.time()):
                logging.warning("OAuth state expired")
                return {}
            expected = cls.compute_sig(
                user_id, redirect_uri, frontend_origin, nonce, exp
            )
            if not hmac.compare_digest(sig, expected):
                logging.warning(
                    "OAuth state HMAC signature mismatch — possible tampering"
                )
                return {}
            payload["frontend_origin"] = cls.sanitize_frontend_origin(frontend_origin)
            return payload
        except Exception:
            return {}


class CalendarUserRepository:
    """Supabase data-access object for user calendar tokens and meeting scheduling results."""

    def __init__(self, supabase: Any) -> None:
        self.supabase = supabase

    def get_user_row(
        self, user_id: str, cols: str = "calendar_token"
    ) -> dict[str, Any]:
        res = self.supabase.table("users").select(cols).eq("id", user_id).execute()
        return res.data[0] if res.data else {}

    def save_token(self, user_id: str, token: dict[str, Any] | None) -> None:
        self.supabase.table("users").update({"calendar_token": token}).eq(
            "id", user_id
        ).execute()

    def save_scheduling_result(self, meeting_id: str, payload: dict[str, Any]) -> None:
        try:
            self.supabase.table("meetings").update({"scheduling_result": payload}).eq(
                "id", meeting_id
            ).execute()
        except Exception as e:
            logging.warning(
                f"Could not persist scheduling_result (column may be missing): {e}"
            )


class GoogleCalendarOAuthService:
    """Handles Calendar OAuth diagnostics, connect prep, callback staging, and finalization."""

    @staticmethod
    def diagnostics(request: Request) -> dict[str, Any]:
        cid = settings.GOOGLE_CLIENT_ID or ""
        return {
            "status": (
                "configured"
                if bool(cid and settings.GOOGLE_CLIENT_SECRET)
                else "incomplete"
            ),
            "active_redirect_uri": OAuthStateCodec.resolve_redirect_uri(request),
            "configured_redirect_uri": settings.GOOGLE_REDIRECT_URI,
            "required_authorized_redirect_uris": [
                "https://meetmaxxing-api.onrender.com/calendar/callback",
                "https://meetmaxxing-api.onrender.com/api/calendar/callback",
                "http://localhost:8000/calendar/callback",
                "http://localhost:8000/api/calendar/callback",
            ],
            "google_cloud_console_url": "https://console.cloud.google.com/apis/credentials",
        }

    @staticmethod
    def prepare_auth(
        request: Request,
        user_id: str,
        redirect_uri: str | None = None,
        frontend_origin: str | None = None,
    ) -> tuple[str, str]:
        effective_redirect = OAuthStateCodec.resolve_redirect_uri(request, redirect_uri)
        raw_frontend = (
            frontend_origin
            or request.headers.get("origin")
            or request.headers.get("referer")
            or settings.FRONTEND_URL
            or "https://meetmaxxing.vercel.app"
        )
        effective_frontend = OAuthStateCodec.sanitize_frontend_origin(raw_frontend)
        state = OAuthStateCodec.encode(user_id, effective_redirect, effective_frontend)
        return state, effective_redirect

    @staticmethod
    def _oauth_error_response(
        is_browser: bool, frontend_origin: str, query_err: str, detail: str
    ) -> RedirectResponse:
        if is_browser:
            return RedirectResponse(
                url=f"{frontend_origin}/settings/integrations/google-calendar?calendar_error={urllib.parse.quote(query_err)}",
                status_code=302,
            )
        raise HTTPException(status_code=400, detail=detail)

    @classmethod
    async def handle_callback(
        cls,
        request: Request,
        code: str | None,
        error: str | None,
        state: str,
        supabase: Any,
        exchange_fn: Any,
    ) -> RedirectResponse | dict:
        state_data = OAuthStateCodec.decode(state)
        user_id = state_data.get("user_id")
        stored_redirect = state_data.get(
            "redirect_uri"
        ) or OAuthStateCodec.resolve_redirect_uri(request)
        frontend_origin = OAuthStateCodec.sanitize_frontend_origin(
            state_data.get("frontend_origin")
        )
        is_browser = "text/html" in request.headers.get("accept", "")

        if error:
            logging.warning(f"Google OAuth callback returned error: {error}")
            return cls._oauth_error_response(
                is_browser,
                frontend_origin,
                error,
                "Calendar connection was canceled or denied.",
            )
        if not user_id:
            logging.warning(
                "Google OAuth callback rejected invalid or missing signed state"
            )
            return cls._oauth_error_response(
                is_browser,
                frontend_origin,
                "invalid_state",
                "Your calendar connection link expired. Please try connecting again.",
            )
        if not code:
            return cls._oauth_error_response(
                is_browser,
                frontend_origin,
                "missing_code",
                "Calendar authorization was incomplete. Please try connecting again.",
            )

        try:
            sig = inspect.signature(exchange_fn)
            kwargs: dict[str, Any] = {}
            if "redirect_uri" in sig.parameters:
                kwargs["redirect_uri"] = stored_redirect
            if "code_verifier" in sig.parameters and state_data.get("code_verifier"):
                kwargs["code_verifier"] = state_data["code_verifier"]
            tokens = await exchange_fn(code, **kwargs)
        except Exception as e:
            logging.error(f"Failed to exchange calendar code: {e}")
            return cls._oauth_error_response(
                is_browser,
                frontend_origin,
                "auth_failed",
                "Calendar connection failed. Please try connecting again.",
            )

        tokens_to_store = dict(tokens)
        tokens_to_store.setdefault("last_synced_at", datetime.now(UTC).isoformat())
        grant_id = secrets.token_urlsafe(24)
        await store_pending_oauth_grant(
            grant_id, {"user_id": user_id, "tokens": tokens_to_store}, ttl=180
        )

        if is_browser:
            return RedirectResponse(
                url=f"{frontend_origin}/settings/integrations/google-calendar?calendar=pending&grant={urllib.parse.quote(grant_id)}",
                status_code=302,
            )
        return {
            "status": "pending",
            "grant_id": grant_id,
            "message": "Confirm calendar connection to finish setup.",
        }

    @staticmethod
    async def finalize_auth(grant_id: str, user: dict, supabase: Any) -> dict[str, Any]:
        grant = await consume_pending_oauth_grant(grant_id)
        if not grant:
            raise HTTPException(
                status_code=400,
                detail="Your calendar connection link expired. Please try again.",
            )
        if grant.get("user_id") != user.get("user_id"):
            raise HTTPException(
                status_code=403,
                detail="This calendar session belongs to a different account.",
            )

        tokens_to_store = grant.get("tokens") or {}
        repo = CalendarUserRepository(supabase)
        await asyncio.to_thread(repo.save_token, user["user_id"], tokens_to_store)
        return {
            "status": "connected",
            "message": "Google Calendar connected successfully",
            "token_preview": {
                "has_refresh": bool(tokens_to_store.get("refresh_token"))
            },
        }


class CalendarEventService:
    """Calendar event formatting, template URL generation, and follow-up orchestration."""

    @staticmethod
    def build_gcal_url(
        title: str,
        details: str,
        start_dt: datetime | None,
        duration_minutes: int = 60,
        attendees: list[str] | None = None,
    ) -> str:
        if start_dt is None:
            start_dt = (datetime.now(UTC) + timedelta(days=1)).replace(
                hour=10, minute=0, second=0, microsecond=0
            )
        end_dt = start_dt + timedelta(minutes=duration_minutes)
        fmt = lambda dt: dt.strftime("%Y%m%dT%H%M%SZ")
        params: dict[str, str] = {
            "action": "TEMPLATE",
            "text": title,
            "details": details[:1500],
            "dates": f"{fmt(start_dt)}/{fmt(end_dt)}",
        }
        if attendees:
            params["add"] = ",".join(attendees)
        return f"https://calendar.google.com/calendar/render?{urllib.parse.urlencode(params)}"

    @staticmethod
    def build_event_details(meeting: dict, meeting_id: str) -> tuple[str, str]:
        follow_up = meeting.get("follow_up") or {}
        topic = follow_up.get("suggested_topic")
        title = f"Follow-up: {topic or meeting.get('title') or 'Meeting'}"
        summary_text = meeting.get("summary") or "No summary available."
        ai_lines = "\n".join(
            f"• {a.get('description', a.get('text', ''))} (Owner: {a.get('owner_name', 'Unassigned')})"
            for a in (meeting.get("action_items") or [])[:10]
        )
        details = f"Meeting Summary:\n{summary_text}"
        if ai_lines:
            details += f"\n\nAction Items:\n{ai_lines}"
        details += f"\n\nDashboard: {settings.FRONTEND_URL}/meetings/{meeting_id}"
        return title, details

    @staticmethod
    def parse_start_dt(meeting: dict) -> datetime | None:
        if meeting.get("end_at"):
            try:
                end = datetime.fromisoformat(meeting["end_at"].replace("Z", "+00:00"))
                return (end + timedelta(days=1)).replace(
                    hour=10, minute=0, second=0, microsecond=0
                )
            except Exception:
                pass
        return None

    @classmethod
    def generate_fallback_result(
        cls, repo: CalendarUserRepository, meeting: dict, meeting_id: str
    ) -> dict[str, str]:
        title, details = cls.build_event_details(meeting, meeting_id)
        gcal_url = cls.build_gcal_url(
            title=title,
            details=details,
            start_dt=cls.parse_start_dt(meeting),
            attendees=meeting.get("attendees") or [],
        )
        result = {"status": "gcal_url_generated", "html_link": gcal_url}
        repo.save_scheduling_result(meeting.get("id", meeting_id), result)
        return {
            "status": "gcal_url_generated",
            "html_link": gcal_url,
            "gcal_url": gcal_url,
        }


def get_user_calendar_status(supabase, user: dict) -> dict:
    calendar_token = None
    user_email = user.get("email")
    try:
        row = CalendarUserRepository(supabase).get_user_row(
            user["user_id"], "calendar_token, email"
        )
        if row:
            calendar_token = row.get("calendar_token")
            user_email = user_email or row.get("email")
    except Exception as e:
        logging.warning(
            f"Error checking calendar status for {user.get('user_id')}: {e}"
        )

    is_connected = bool(
        isinstance(calendar_token, dict)
        and (calendar_token.get("access_token") or calendar_token.get("refresh_token"))
    )
    if not is_connected:
        return {
            "connected": False,
            "email": None,
            "last_synced_at": None,
            "preferences": DEFAULT_CALENDAR_PREFERENCES,
        }

    raw_prefs = calendar_token.get("preferences")
    return {
        "connected": True,
        "email": calendar_token.get("email") or user_email,
        "last_synced_at": calendar_token.get("last_synced_at")
        or calendar_token.get("synced_at"),
        "preferences": (
            dict(DEFAULT_CALENDAR_PREFERENCES, **raw_prefs)
            if isinstance(raw_prefs, dict)
            else DEFAULT_CALENDAR_PREFERENCES
        ),
    }


def build_add_url_response(supabase, meeting_id: str, org_id: str) -> dict:
    meeting = get_meeting_record(supabase, meeting_id, org_id)
    if not meeting:
        raise HTTPException(status_code=404, detail="Meeting not found")
    return CalendarEventService.generate_fallback_result(
        CalendarUserRepository(supabase), meeting, meeting_id
    )


def save_user_calendar_preferences(supabase, user_id: str, preferences: dict) -> dict:
    repo = CalendarUserRepository(supabase)
    row = repo.get_user_row(user_id, "calendar_token")
    if not row or not row.get("calendar_token"):
        raise HTTPException(status_code=400, detail="Google Calendar is not connected")
    token_dict = dict(row["calendar_token"])
    token_dict["preferences"] = preferences
    repo.save_token(user_id, token_dict)
    return {"status": "updated", "preferences": preferences}


def disconnect_user_calendar(supabase, user_id: str) -> dict:
    try:
        CalendarUserRepository(supabase).save_token(user_id, None)
    except Exception as e:
        logging.error(f"Error disconnecting calendar for {user_id}: {e}")
        raise HTTPException(status_code=500, detail="Failed to disconnect calendar")
    return {"success": True}


async def schedule_calendar_followup(supabase, meeting_id: str, user: dict) -> dict:
    meeting = get_meeting_record(supabase, meeting_id, user["org_id"])
    if not meeting:
        raise HTTPException(status_code=404, detail="Meeting not found")

    repo = CalendarUserRepository(supabase)
    calendar_token = None
    try:
        row = await asyncio.to_thread(
            repo.get_user_row, user["user_id"], "calendar_token"
        )
        calendar_token = row.get("calendar_token")
    except Exception:
        pass

    if calendar_token and calendar_token.get("access_token"):
        try:
            from ..agents.scheduler_agent import run_scheduler_agent

            return await run_scheduler_agent(
                summary_output={
                    "summary": meeting.get("summary", ""),
                    "decisions": meeting.get("decisions", []),
                    "action_items": meeting.get("action_items", []),
                    "follow_up": meeting.get(
                        "follow_up", {"required": True, "suggested_topic": "Follow-up"}
                    ),
                },
                attendee_emails=meeting.get("attendees", []),
                calendar_token=calendar_token,
                org_id=user["org_id"],
            )
        except Exception:
            pass

    fallback = await asyncio.to_thread(
        CalendarEventService.generate_fallback_result, repo, meeting, meeting_id
    )
    fallback["message"] = (
        "No Google Calendar OAuth token. Click the link to add this event to your Google Calendar."
    )
    return fallback


# ─── Backwards-Compatible Module Facades ──────────────────────────────────────
build_gcal_url = CalendarEventService.build_gcal_url
build_event_details = CalendarEventService.build_event_details
parse_start_dt = CalendarEventService.parse_start_dt
resolve_redirect_uri = OAuthStateCodec.resolve_redirect_uri
_sanitize_frontend_origin = OAuthStateCodec.sanitize_frontend_origin
_compute_state_sig = OAuthStateCodec.compute_sig
decode_state = OAuthStateCodec.decode
get_oauth_diagnostics = GoogleCalendarOAuthService.diagnostics
prepare_calendar_auth = GoogleCalendarOAuthService.prepare_auth
handle_calendar_callback = GoogleCalendarOAuthService.handle_callback
finalize_calendar_auth = GoogleCalendarOAuthService.finalize_auth
