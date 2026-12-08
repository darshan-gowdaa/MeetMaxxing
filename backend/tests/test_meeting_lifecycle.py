"""Regression tests for meeting lifecycle synchronization and stale active cleanup."""

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from backend.core.auth import get_current_user
from backend.main import app


class LifecycleMockTable:
    def __init__(self, name: str, data_store: dict):
        self.name = name
        self.store = data_store
        self._filters: list[tuple[str, str]] = []
        self._order_col: str | None = None
        self._order_desc: bool = False
        self._limit: int | None = None
        self._action = "select"
        self._payload = None

    def select(self, *cols, count=None):
        self._action = "select"
        return self

    def insert(self, data: dict):
        self._action = "insert"
        self._payload = dict(data)
        return self

    def update(self, data: dict):
        self._action = "update"
        self._payload = dict(data)
        return self

    def eq(self, col: str, val):
        self._filters.append((col, str(val)))
        return self

    def order(self, col: str, desc: bool = False):
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def range(self, start: int, end: int):
        return self

    def execute(self):
        rows = self.store.setdefault(self.name, [])
        filters = list(self._filters)
        self._filters.clear()

        def matches(row):
            return all(str(row.get(col, "")) == str(val) for col, val in filters)

        class Result:
            def __init__(self, data):
                self.data = data
                self.count = len(data)

        if self._action == "insert":
            rows.append(self._payload)
            return Result([dict(self._payload)])

        if self._action == "update":
            updated = []
            for r in rows:
                if matches(r):
                    r.update(self._payload)
                    updated.append(dict(r))
            return Result(updated)

        matched = [dict(r) for r in rows if matches(r)]
        if self._order_col:
            matched.sort(
                key=lambda x: str(x.get(self._order_col, "")), reverse=self._order_desc
            )
        if self._limit is not None:
            matched = matched[: self._limit]
        return Result(matched)


class LifecycleMockSupabase:
    def __init__(self, store: dict):
        self.store = store

    def table(self, name: str):
        return LifecycleMockTable(name, self.store)


@pytest.fixture
def lifecycle_client(monkeypatch):
    now = datetime.now(UTC)
    store = {
        "meetings": [
            {
                "id": "aaaaaaaa-1111-2222-3333-444444444444",
                "org_id": "org-1",
                "user_id": "user-1",
                "title": "Meet - old-zombie-call",
                "google_meet_link": "old-zombie-call",
                "status": "active",
                "start_at": (now - timedelta(hours=12)).isoformat(),
                "end_at": None,
                "transcript_data": None,
            },
            {
                "id": "bbbbbbbb-1111-2222-3333-444444444444",
                "org_id": "org-1",
                "user_id": "user-1",
                "title": "Meet - abc-defg-hij",
                "google_meet_link": "abc-defg-hij",
                "status": "active",
                "start_at": (now - timedelta(minutes=10)).isoformat(),
                "end_at": None,
                "transcript_data": None,
            },
        ]
    }
    db = LifecycleMockSupabase(store)
    app.dependency_overrides[get_current_user] = lambda: {
        "user_id": "user-1",
        "id": "user-1",
        "org_id": "org-1",
        "email": "user1@example.com",
    }
    monkeypatch.setattr("backend.core.database.get_supabase_admin", lambda: db)
    monkeypatch.setattr("backend.services.transcript.get_supabase_admin", lambda: db)
    monkeypatch.setattr("backend.api.routes_meeting.get_supabase_admin", lambda: db)
    monkeypatch.setattr("backend.api.routes_dashboard.get_supabase_admin", lambda: db)
    with TestClient(app) as client:
        yield client, store
    app.dependency_overrides.pop(get_current_user, None)


def test_start_reuses_recent_active_meeting_and_closes_stale(lifecycle_client):
    client, store = lifecycle_client
    resp = client.post(
        "/ingest/start",
        json={"title": "Meet - abc-defg-hij", "meet_code": "abc-defg-hij"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["meeting_id"] == "bbbbbbbb-1111-2222-3333-444444444444"
    # No duplicate active row created
    assert len(store["meetings"]) == 2
    # Stale >8h zombie meeting auto-closed
    zombie = next(
        m for m in store["meetings"] if m["google_meet_link"] == "old-zombie-call"
    )
    assert zombie["status"] == "no_transcript"
    assert zombie["end_at"] is not None


def test_get_active_meeting_filters_by_meet_code(lifecycle_client):
    client, _ = lifecycle_client
    resp = client.get("/ingest/active?meet_code=abc-defg-hij")
    assert resp.status_code == 200
    assert resp.json()["meeting"]["id"] == "bbbbbbbb-1111-2222-3333-444444444444"

    miss = client.get("/ingest/active?meet_code=xyz-uvwx-yz")
    assert miss.status_code == 200
    assert miss.json()["meeting"] is None


def test_dashboard_list_closes_stale_active_meeting(lifecycle_client):
    client, _ = lifecycle_client
    resp = client.get("/dashboard/meetings")
    assert resp.status_code == 200
    meetings = {m["id"]: m for m in resp.json()["meetings"]}
    assert meetings["aaaaaaaa-1111-2222-3333-444444444444"]["status"] == "no_transcript"
    assert meetings["bbbbbbbb-1111-2222-3333-444444444444"]["status"] == "active"


def test_end_meeting_sets_end_at_immediately(lifecycle_client, monkeypatch):
    client, store = lifecycle_client
    # Avoid executing full async LLM/Supabase background pipeline in unit test
    monkeypatch.setattr(
        "backend.api.routes_meeting._run_end_pipeline", lambda **kwargs: None
    )
    resp = client.post(
        "/meeting/bbbbbbbb-1111-2222-3333-444444444444/end",
        json={"title": "Meet - abc-defg-hij", "attendees": [], "max_participants": 2},
    )
    assert resp.status_code == 200
    row = next(
        m
        for m in store["meetings"]
        if m["id"] == "bbbbbbbb-1111-2222-3333-444444444444"
    )
    assert row["status"] == "processing"
    assert row["end_at"] is not None


@pytest.mark.asyncio
async def test_redis_utterance_id_replaces_revision_in_place():
    from backend.core.redis_client import append_transcript_chunk, get_full_transcript
    from backend.services.transcript import normalize_chunk

    m_id = "test-utt-replace-1"
    c1 = normalize_chunk(
        {
            "meeting_id": m_id,
            "utteranceId": "utt_1_1",
            "speaker": "Alice",
            "text": "We gonna ship it",
            "timestamp_ms": 1000,
        }
    )
    c2 = normalize_chunk(
        {
            "meeting_id": m_id,
            "utterance_id": "utt_1_1",
            "speaker": "Alice",
            "text": "We are going to ship it now",
            "timestamp_ms": 1500,
        }
    )
    await append_transcript_chunk(m_id, c1, org_id="org-utt")
    await append_transcript_chunk(m_id, c2, org_id="org-utt")

    stored = await get_full_transcript(m_id, org_id="org-utt")
    assert len(stored) == 1
    assert stored[0]["text"] == "We are going to ship it now"
