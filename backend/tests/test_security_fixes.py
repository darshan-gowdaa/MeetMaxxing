"""Security regression tests for cross-tenant isolation, OAuth hardening, and SSRF controls."""

import pytest
from fastapi.testclient import TestClient

from backend.core.auth import get_current_user
from backend.core.redis_client import append_transcript_chunk, get_full_transcript
from backend.main import app
from backend.tests.mock_db import MockSupabaseAdmin

VICTIM_MEETING_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
VICTIM_ORG = "org-victim-999"
ATTACKER_ORG = "org-attacker-111"


@pytest.fixture
def security_client(monkeypatch):
    store = {
        "meetings": [
            {
                "id": VICTIM_MEETING_ID,
                "org_id": VICTIM_ORG,
                "user_id": "victim-user-1",
                "title": "Confidential Board Call",
                "google_meet_link": "sec-test-call",
                "status": "active",
            }
        ],
        "users": [
            {"id": "attacker-user-1", "org_id": ATTACKER_ORG, "email": "a@example.com"}
        ],
    }
    mock_db = MockSupabaseAdmin(store)
    app.dependency_overrides[get_current_user] = lambda: {
        "user_id": "attacker-user-1",
        "id": "attacker-user-1",
        "org_id": ATTACKER_ORG,
        "email": "a@example.com",
    }
    monkeypatch.setattr("backend.core.database.get_supabase_admin", lambda: mock_db)
    monkeypatch.setattr(
        "backend.api.routes_meeting.get_supabase_admin", lambda: mock_db
    )
    monkeypatch.setattr("backend.api.routes_memory.get_supabase_admin", lambda: mock_db)
    monkeypatch.setattr(
        "backend.api.routes_settings.get_supabase_admin", lambda: mock_db
    )
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.pop(get_current_user, None)


def test_end_meeting_blocks_cross_org_uuid_and_code(security_client):
    r1 = security_client.post(
        f"/meeting/{VICTIM_MEETING_ID}/end",
        json={"title": "Hijack", "attendees": []},
    )
    assert r1.status_code == 403

    r2 = security_client.post(
        "/meeting/sec-test-call/end",
        json={"title": "Hijack", "attendees": []},
    )
    assert r2.status_code == 403


def test_context_chat_and_memory_query_block_cross_org(security_client):
    r1 = security_client.post(
        "/context/chat",
        json={"meeting_id": VICTIM_MEETING_ID, "query": "leak transcript"},
    )
    assert r1.status_code == 403

    r2 = security_client.post(
        "/memory/query",
        json={
            "question": "leak live transcript",
            "filters": {"current_meeting_id": VICTIM_MEETING_ID},
        },
    )
    assert r2.status_code == 403


def test_settings_blocks_internal_slack_webhook_ssrf(security_client):
    for bad_url in (
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8000/internal",
        "http://[::1]:8000/admin",
        "http://10.0.0.5/hook",
        "http://localhost/webhook",
        "file:///etc/passwd",
    ):
        resp = security_client.patch(
            "/api/settings/",
            json={"integrations": {"slack_webhook": bad_url}},
        )
        assert resp.status_code == 400, (
            f"Expected 400 for {bad_url}, got {resp.status_code}"
        )


@pytest.mark.asyncio
async def test_redis_transcript_namespaced_by_org():
    await append_transcript_chunk(
        "shared-room-id",
        {"speaker": "Victim", "text": "Top secret M&A price"},
        org_id=VICTIM_ORG,
    )
    attacker_view = await get_full_transcript("shared-room-id", org_id=ATTACKER_ORG)
    victim_view = await get_full_transcript("shared-room-id", org_id=VICTIM_ORG)
    assert attacker_view == []
    assert len(victim_view) == 1
    assert victim_view[0]["text"] == "Top secret M&A price"
