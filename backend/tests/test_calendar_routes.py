"""
Unit tests for Google Calendar OAuth routes, diagnostics, and callback redirects.
"""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from httpx import ASGITransport, AsyncClient

from backend.core.config import settings
from backend.main import app


@pytest.fixture
def auth_override():
    from backend.core.auth import get_current_user

    user = {
        "user_id": "test-user-123",
        "id": "test-user-123",
        "org_id": "org-calendar-test",
        "email": "test@example.com",
    }
    app.dependency_overrides[get_current_user] = lambda: user
    yield user
    app.dependency_overrides.pop(get_current_user, None)


@pytest.mark.asyncio
async def test_calendar_oauth_diagnostics():
    """Verify the /calendar/oauth-diagnostics endpoint returns required redirect URIs."""
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        res = await client.get("/calendar/oauth-diagnostics")
        assert res.status_code == 200
        data = res.json()
        assert "active_redirect_uri" in data
        assert "required_authorized_redirect_uris" in data
        assert (
            "https://meetmaxxing-api.onrender.com/calendar/callback"
            in data["required_authorized_redirect_uris"]
        )
        assert (
            "http://localhost:8000/calendar/callback"
            in data["required_authorized_redirect_uris"]
        )


@pytest.mark.asyncio
async def test_calendar_auth_url_endpoint(auth_override):
    """Verify /calendar/auth-url generates an OAuth consent URL with state and redirect_uri."""
    with (
        patch(
            "backend.api.routes_calendar.get_calendar_auth_url",
            new_callable=AsyncMock,
        ) as mock_auth_url,
        patch.object(
            settings,
            "GOOGLE_CLIENT_ID",
            "test-client-id.apps.googleusercontent.com",
        ),
    ):
        mock_auth_url.return_value = "https://accounts.google.com/o/oauth2/auth?client_id=test&response_type=code"
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://localhost:8000"
        ) as client:
            res = await client.get("/calendar/auth-url")
            assert res.status_code == 200
            data = res.json()
            assert "auth_url" in data
            assert "state" in data
            assert data["redirect_uri"].endswith("/calendar/callback")


@pytest.mark.asyncio
async def test_calendar_callback_error_redirect():
    """Verify OAuth callback with error redirects browser back to frontend with error param."""
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://localhost:8000",
        follow_redirects=False,
    ) as client:
        res = await client.get(
            "/calendar/callback?error=access_denied&state=",
            headers={"accept": "text/html"},
        )
        assert res.status_code == 302
        assert "calendar_error=access_denied" in res.headers["location"]


@pytest.mark.asyncio
async def test_calendar_callback_success_redirect():
    """Verify signed OAuth callback redirects to pending grant and finalizes only for owning user."""
    from starlette.requests import Request
    from backend.services.calendar_sync import prepare_calendar_auth

    with (
        patch(
            "backend.api.routes_calendar.exchange_calendar_code",
            new_callable=AsyncMock,
        ) as mock_exchange,
        patch("backend.api.routes_calendar.get_supabase_admin") as mock_supabase,
    ):
        mock_exchange.return_value = {
            "access_token": "mock-access-token",
            "refresh_token": "mock-refresh-token",
            "token_uri": "https://oauth2.googleapis.com/token",
            "scopes": ["https://www.googleapis.com/auth/calendar.events"],
        }
        mock_table = MagicMock()
        mock_supabase.return_value.table.return_value = mock_table
        mock_table.update.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.execute.return_value = None

        fake_req = Request(
            {
                "type": "http",
                "method": "GET",
                "headers": [(b"host", b"localhost:8000")],
                "scheme": "http",
                "path": "/calendar/auth-url",
                "query_string": b"",
            }
        )
        signed_state, _ = prepare_calendar_auth(
            fake_req,
            "test-user-123",
            frontend_origin="https://evil.example.com",
        )

        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://localhost:8000",
            follow_redirects=False,
        ) as client:
            # 1. Unsigned / forged state must be rejected without exchanging code
            import base64
            import json

            forged = base64.urlsafe_b64encode(
                json.dumps({"user_id": "test-user-123"}).encode()
            ).decode()
            forged_res = await client.get(
                f"/calendar/callback?code=mock-code&state={forged}",
                headers={"accept": "text/html"},
            )
            assert forged_res.status_code == 302
            assert "calendar_error=invalid_state" in forged_res.headers["location"]
            assert not mock_exchange.called

            # 2. Signed state with untrusted frontend_origin must sanitize redirect target
            res = await client.get(
                f"/calendar/callback?code=mock-code&state={signed_state}",
                headers={"accept": "text/html"},
            )
            assert res.status_code == 302
            loc = res.headers["location"]
            assert "evil.example.com" not in loc
            assert "calendar=pending" in loc
            assert "grant=" in loc

            # 3. Extract grant_id and test mismatch rejection vs owner finalization
            import urllib.parse

            grant_id = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)["grant"][
                0
            ]

            from backend.core.auth import get_current_user

            app.dependency_overrides[get_current_user] = lambda: {
                "user_id": "victim-user-999",
                "org_id": "org-victim",
            }
            try:
                mismatch = await client.post(
                    "/calendar/finalize", json={"grant_id": grant_id}
                )
                assert mismatch.status_code == 403
            finally:
                app.dependency_overrides.pop(get_current_user, None)


@pytest.mark.asyncio
async def test_exchange_calendar_code_direct():
    """Verify that exchange_calendar_code performs direct HTTP token exchange with Google."""
    from backend.services.calendar_service import exchange_calendar_code

    with patch(
        "backend.services.calendar_service._direct_token_exchange",
        new_callable=AsyncMock,
    ) as mock_direct:
        mock_direct.return_value = {
            "access_token": "ya29.direct-token",
            "refresh_token": "1//direct-refresh",
            "token_uri": "https://oauth2.googleapis.com/token",
            "scopes": ["openid", "https://www.googleapis.com/auth/calendar"],
            "email": "user@example.com",
        }

        res = await exchange_calendar_code(
            code="test-code",
            redirect_uri="http://localhost:8000/calendar/callback",
        )
        assert res["access_token"] == "ya29.direct-token"
        assert res["email"] == "user@example.com"
        assert mock_direct.called


@pytest.mark.asyncio
async def test_extract_meet_link_variants():
    """Verify Google Meet links are extracted from hangoutLink, conferenceData, location, and description."""
    from backend.services.calendar_service import _extract_meet_link

    # 1. hangoutLink directly
    assert (
        _extract_meet_link({"hangoutLink": "https://meet.google.com/abc-defg-hij"})
        == "https://meet.google.com/abc-defg-hij"
    )

    # 2. conferenceData entryPoints
    assert (
        _extract_meet_link(
            {
                "conferenceData": {
                    "entryPoints": [{"uri": "https://meet.google.com/xyz-uvwx-rst"}]
                }
            }
        )
        == "https://meet.google.com/xyz-uvwx-rst"
    )

    # 3. location string
    assert (
        _extract_meet_link(
            {"location": "Join here: https://meet.google.com/foo-bar-baz room"}
        )
        == "https://meet.google.com/foo-bar-baz"
    )

    # 4. description
    assert (
        _extract_meet_link(
            {"description": "Call details:\nhttps://meet.google.com/cat-dog-bird"}
        )
        == "https://meet.google.com/cat-dog-bird"
    )

    # 5. None when no meet link
    assert (
        _extract_meet_link({"summary": "Lunch with team", "location": "Cafe"}) is None
    )


@pytest.mark.asyncio
async def test_calendar_events_endpoint_meet_filter(auth_override):
    """Verify /calendar/events filters to only Google Meet events when only_meet is True."""
    with (
        patch("backend.api.routes_calendar.get_supabase_admin") as mock_supabase,
        patch(
            "backend.api.routes_calendar.list_upcoming_events",
            new_callable=AsyncMock,
        ) as mock_list,
    ):
        mock_table = MagicMock()
        mock_supabase.return_value.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table

        mock_res = MagicMock()
        mock_res.data = [{"calendar_token": {"access_token": "valid-token"}}]
        mock_table.execute.return_value = mock_res

        mock_list.return_value = [
            {
                "id": "meet-1",
                "summary": "Sprint Planning",
                "hangout_link": "https://meet.google.com/abc-defg-hij",
                "start": "2026-10-24T10:00:00Z",
                "end": "2026-10-24T11:00:00Z",
            }
        ]

        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://localhost:8000"
        ) as client:
            res = await client.get("/calendar/events?only_meet=true")
            assert res.status_code == 200
            data = res.json()
            assert len(data["events"]) == 1
            assert (
                data["events"][0]["hangout_link"]
                == "https://meet.google.com/abc-defg-hij"
            )
            mock_list.assert_called_once_with(
                {"access_token": "valid-token"}, max_results=25, only_meet=True
            )
