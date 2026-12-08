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

    def insert(self, data):
        self._action = "insert"
        self._payload = list(data) if isinstance(data, list) else dict(data)
        return self

    def update(self, data: dict):
        self._action = "update"
        self._payload = dict(data)
        return self

    def delete(self):
        self._action = "delete"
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
            to_insert = (
                self._payload if isinstance(self._payload, list) else [self._payload]
            )
            inserted = [dict(item) for item in to_insert]
            rows.extend(inserted)
            return Result(inserted)

        if self._action == "delete":
            deleted = [dict(r) for r in rows if matches(r)]
            self.store[self.name] = [r for r in rows if not matches(r)]
            return Result(deleted)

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


@pytest.mark.asyncio
async def test_run_end_pipeline_reprocess_idempotent_and_status_preservation(
    monkeypatch,
):
    from types import SimpleNamespace
    from backend.services import meeting_pipeline

    m_uuid = "cccccccc-1111-2222-3333-444444444444"
    store = {
        "meetings": [
            {
                "id": m_uuid,
                "org_id": "org-1",
                "user_id": "user-1",
                "title": "Meet - reproc-test",
                "status": "processing",
                "transcript_data": [
                    {
                        "speaker": "Alice",
                        "text": "Let us ship the release cleanly today with full test coverage.",
                        "timestamp_ms": 1000,
                    },
                    {
                        "speaker": "Bob",
                        "text": "Agreed, I will run the migration script right after review.",
                        "timestamp_ms": 2000,
                    },
                ],
            }
        ],
        "action_items": [
            {
                "id": "stale-ai-1",
                "meeting_id": m_uuid,
                "org_id": "org-1",
                "description": "Old action item from prior run",
            }
        ],
        "users": [],
    }
    db = LifecycleMockSupabase(store)

    monkeypatch.setattr(meeting_pipeline, "get_supabase_admin", lambda: db)
    monkeypatch.setattr(
        meeting_pipeline,
        "ensure_meeting_record",
        lambda *_a, **_kw: store["meetings"][0],
    )
    monkeypatch.setattr(
        meeting_pipeline, "persist_transcript_to_db", lambda *a, **kw: _async_noop()
    )

    async def _async_noop(*_a, **_kw):
        return None

    async def _fake_get_full_transcript(*_a, **_kw):
        return []

    async def _fake_dispatch(trigger, payload):
        return {
            "summary": "Release plan aligned and migration assigned.",
            "title": "Release Alignment Sync",
            "decisions": [],
            "action_items": [
                {"text": "Run migration script", "owner": "Bob", "priority": "high"}
            ],
            "follow_up": {},
        }

    async def _fake_validate(summary, _raw):
        return SimpleNamespace(cleaned_output=summary, score=0.95)

    deleted_calls = []
    upserted_batches = []

    async def _fake_delete_memories(mid, oid):
        deleted_calls.append((mid, oid))

    async def _fake_upsert_memories(points):
        upserted_batches.append(points)

    async def _fake_embed_batch(texts):
        return [[0.1] * 8 for _ in texts]

    monkeypatch.setattr(
        meeting_pipeline, "get_full_transcript", _fake_get_full_transcript
    )
    monkeypatch.setattr(meeting_pipeline, "dispatch", _fake_dispatch)
    monkeypatch.setattr(meeting_pipeline, "validate_summary_output", _fake_validate)
    monkeypatch.setattr(
        meeting_pipeline, "delete_meeting_memories", _fake_delete_memories
    )
    monkeypatch.setattr(meeting_pipeline, "upsert_memories", _fake_upsert_memories)
    monkeypatch.setattr(meeting_pipeline, "embed_batch", _fake_embed_batch)

    await meeting_pipeline.run_end_pipeline(
        meeting_id=m_uuid,
        title="Meet - reproc-test",
        attendees=[],
        max_participants=2,
        calendar_token=None,
        org_id="org-1",
        user_id="user-1",
    )
    await meeting_pipeline.run_end_pipeline(
        meeting_id=m_uuid,
        title="Meet - reproc-test",
        attendees=[],
        max_participants=2,
        calendar_token=None,
        org_id="org-1",
        user_id="user-1",
    )

    # Prior stale action item + duplicate from first run must both be cleared
    assert len(store["action_items"]) == 1
    assert store["action_items"][0]["description"] == "Run migration script"
    assert deleted_calls == [(m_uuid, "org-1"), (m_uuid, "org-1")]
    assert len(upserted_batches) == 2
    assert store["meetings"][0]["status"] == "completed"

    # Empty transcript preserves "no_transcript"
    store["meetings"][0]["transcript_data"] = []
    await meeting_pipeline.run_end_pipeline(
        meeting_id=m_uuid,
        title="Meet - reproc-test",
        attendees=[],
        max_participants=1,
        calendar_token=None,
        org_id="org-1",
        user_id="user-1",
    )
    assert store["meetings"][0]["status"] == "no_transcript"

    # Exception in pipeline preserves "failed" instead of "completed"
    async def _boom(*_a, **_kw):
        raise RuntimeError("LLM unavailable")

    store["meetings"][0]["transcript_data"] = [
        {"speaker": "Alice", "text": "Testing error status"}
    ]
    monkeypatch.setattr(meeting_pipeline, "dispatch", _boom)
    await meeting_pipeline.run_end_pipeline(
        meeting_id=m_uuid,
        title="Meet - reproc-test",
        attendees=[],
        max_participants=1,
        calendar_token=None,
        org_id="org-1",
        user_id="user-1",
    )
    assert store["meetings"][0]["status"] == "failed"


@pytest.mark.asyncio
async def test_qdrant_fallback_recovers_after_cooldown(monkeypatch):
    from backend.memory import qdrant_client

    orig_url = qdrant_client.settings.QDRANT_URL
    monkeypatch.setattr(
        qdrant_client.settings, "QDRANT_URL", "https://qdrant.example.com"
    )
    qdrant_client._client = None
    qdrant_client._collection_ensured = False
    qdrant_client._is_fallback = False
    qdrant_client._fallback_since = 0.0

    created = []

    class DummyQdrant:
        def __init__(self, location=None, url=None, **_kw):
            self.tag = "memory" if location == ":memory:" else "remote"
            created.append(self.tag)

    attempts = {"remote": 0}

    async def _fake_ensure(client):
        if client.tag == "remote" and attempts["remote"] == 0:
            attempts["remote"] += 1
            raise ConnectionError("Qdrant cold start")

    monkeypatch.setattr(qdrant_client, "AsyncQdrantClient", DummyQdrant)
    monkeypatch.setattr(qdrant_client, "_ensure_collection_internal", _fake_ensure)

    # First call fails remote and enters :memory: fallback
    c1 = await qdrant_client.get_qdrant()
    assert c1.tag == "memory"
    assert qdrant_client._is_fallback is True

    # Within retry window -> stays in fallback without recreating remote
    c2 = await qdrant_client.get_qdrant()
    assert c2 is c1

    # Past 30s retry window -> retries remote and recovers
    qdrant_client._fallback_since -= qdrant_client._FALLBACK_RETRY_SECONDS + 1
    c3 = await qdrant_client.get_qdrant()
    assert c3.tag == "remote"
    assert qdrant_client._is_fallback is False
    assert created == ["remote", "memory", "remote"]
    qdrant_client._client = None
    qdrant_client._collection_ensured = False
    qdrant_client._is_fallback = False
    qdrant_client.settings.QDRANT_URL = orig_url


@pytest.mark.asyncio
async def test_memory_redis_checkpoints_active_transcript_to_db(monkeypatch):
    from backend.core import redis_client
    from backend.services import transcript

    m_uuid = "dddddddd-1111-2222-3333-444444444444"
    store = {
        "meetings": [
            {
                "id": m_uuid,
                "org_id": "org-cp",
                "user_id": "user-cp",
                "status": "active",
                "transcript_data": None,
            }
        ]
    }
    db = LifecycleMockSupabase(store)
    monkeypatch.setattr(transcript, "get_supabase_admin", lambda: db)
    monkeypatch.setattr(transcript, "is_memory_fallback", lambda: True)
    transcript._last_checkpoint.clear()
    redis_client._memory_store.clear()

    await transcript.ingest_chunk(
        {"meeting_id": m_uuid, "speaker": "Alice", "text": "Checkpoint line 1"},
        org_id="org-cp",
    )
    ok = await transcript.checkpoint_transcript_to_db(
        m_uuid, org_id="org-cp", force=True
    )
    assert ok is True
    assert len(store["meetings"][0]["transcript_data"]) == 1
    assert store["meetings"][0]["transcript_data"][0]["text"] == "Checkpoint line 1"

    # Once completed/refined, active-only checkpoint must not clobber transcript_data
    store["meetings"][0]["status"] = "completed"
    await transcript.ingest_chunk(
        {"meeting_id": m_uuid, "speaker": "Alice", "text": "Late chunk after end"},
        org_id="org-cp",
    )
    await transcript.checkpoint_transcript_to_db(m_uuid, org_id="org-cp", force=True)
    assert len(store["meetings"][0]["transcript_data"]) == 1


@pytest.mark.asyncio
async def test_rejoin_ended_meet_code_creates_new_row_and_allows_second_account(
    monkeypatch,
):
    from backend.core import database, redis_client
    from backend.services import transcript

    store = {
        "meetings": [
            {
                "id": "11111111-1111-2222-3333-444444444444",
                "org_id": "org-a",
                "user_id": "user-a",
                "title": "Meet - shared-room-xyz",
                "google_meet_link": "shared-room-xyz",
                "status": "completed",
                "start_at": (datetime.now(UTC) - timedelta(hours=1)).isoformat(),
                "end_at": (datetime.now(UTC) - timedelta(minutes=10)).isoformat(),
            }
        ]
    }
    db = LifecycleMockSupabase(store)
    monkeypatch.setattr(database, "get_supabase_admin", lambda: db)
    monkeypatch.setattr(transcript, "get_supabase_admin", lambda: db)
    redis_client._memory_store.clear()

    # Seed leftover Call 1 chunk on bare meet code alias
    await redis_client.append_transcript_chunk(
        "shared-room-xyz",
        {"speaker": "Alice", "text": "Old call line"},
        org_id="org-a",
    )

    # Same user rejoins ended Meet code -> creates NEW row and clears stale alias/chunks
    new_row = await transcript.create_meeting_record(
        org_id="org-a",
        user_id="user-a",
        title="Meet - shared-room-xyz",
        attendees=[],
        google_meet_link="shared-room-xyz",
    )
    assert new_row["id"] != "11111111-1111-2222-3333-444444444444"
    assert len(store["meetings"]) == 2
    assert (
        await redis_client.get_full_transcript("shared-room-xyz", org_id="org-a") == []
    )

    # Concurrent second account calling /ingest/start on active shared room gets its own UUID
    acct_b_live = await transcript.create_meeting_record(
        org_id="org-b",
        user_id="user-b",
        title="Meet - shared-room-xyz",
        attendees=[],
        google_meet_link="shared-room-xyz",
    )
    assert acct_b_live["id"] != new_row["id"]
    assert acct_b_live["org_id"] == "org-b"

    # Once org-a's meeting ends, require_scoped_meeting on the room code also creates a fresh org-c row without 403
    for m in store["meetings"]:
        if m["org_id"] in {"org-a", "org-b"}:
            m["status"] = "completed"
    acct_c_row = database.require_scoped_meeting(
        "shared-room-xyz",
        org_id="org-c",
        user_id="user-c",
        create_if_missing=True,
    )
    assert acct_c_row["org_id"] == "org-c"
    assert acct_c_row["user_id"] == "user-c"
    assert len(store["meetings"]) == 4


@pytest.mark.asyncio
async def test_get_active_meeting_beyond_20_org_rows(monkeypatch):
    from backend.services import transcript

    now = datetime.now(UTC)
    store = {
        "meetings": [
            {
                "id": f"00000000-0000-0000-0000-{i:012d}",
                "org_id": "org-big",
                "user_id": "other-user",
                "google_meet_link": f"other-{i}",
                "status": "active",
                "start_at": (now - timedelta(minutes=i)).isoformat(),
            }
            for i in range(25)
        ]
    }
    target_row = {
        "id": "99999999-9999-9999-9999-999999999999",
        "org_id": "org-big",
        "user_id": "target-user",
        "google_meet_link": "target-meet-abc",
        "status": "active",
        "start_at": (now - timedelta(hours=1)).isoformat(),
    }
    store["meetings"].append(target_row)
    db = LifecycleMockSupabase(store)
    monkeypatch.setattr(transcript, "get_supabase_admin", lambda: db)

    found = await transcript.get_active_meeting(
        org_id="org-big", user_id="target-user", meet_code="target-meet-abc"
    )
    assert found is not None
    assert found["id"] == target_row["id"]


class MissingColumnError(RuntimeError):
    """Simulated PostgREST 42703 missing column error."""


class MissingGoogleMeetLinkTable(LifecycleMockTable):
    """Simulates production schema where `meetings.google_meet_link` column is absent."""

    def select(self, *cols, count=None):
        joined = ",".join(str(c) for c in cols)
        if "google_meet_link" in joined:
            raise MissingColumnError(
                "{'message': 'column meetings.google_meet_link does not exist', 'code': '42703'}"
            )
        return super().select(*cols, count=count)

    def eq(self, col: str, val):
        if col == "google_meet_link":
            self._raise_42703 = True
        return super().eq(col, val)

    def execute(self):
        if getattr(self, "_raise_42703", False):
            self._raise_42703 = False
            self._filters.clear()
            raise MissingColumnError(
                "{'message': 'column meetings.google_meet_link does not exist', 'code': '42703'}"
            )
        return super().execute()


class MissingColumnMockSupabase:
    def __init__(self, store: dict):
        self.store = store

    def table(self, name: str):
        return MissingGoogleMeetLinkTable(name, self.store)


@pytest.mark.asyncio
async def test_missing_google_meet_link_column_fallbacks(monkeypatch):
    from backend.core import database
    from backend.services import transcript

    row = {
        "id": "cccc1111-2222-3333-4444-555566667777",
        "org_id": "org-live",
        "user_id": "user-live",
        "title": "Meet - fym-eawh-xru",
        "status": "active",
        "start_at": datetime.now(UTC).isoformat(),
    }
    store = {"meetings": [row]}
    db = MissingColumnMockSupabase(store)
    monkeypatch.setattr(database, "get_supabase_admin", lambda: db)
    monkeypatch.setattr(transcript, "get_supabase_admin", lambda: db)
    monkeypatch.setattr("backend.api.routes_dashboard.get_supabase_admin", lambda: db)

    assert (
        database.get_meeting_record(db, "fym-eawh-xru", org_id="org-live")["id"]
        == row["id"]
    )

    active = await transcript.get_active_meeting(
        org_id="org-live", user_id="user-live", meet_code="fym-eawh-xru"
    )
    assert active is not None and active["id"] == row["id"]

    app.dependency_overrides[get_current_user] = lambda: {
        "user_id": "user-live",
        "id": "user-live",
        "org_id": "org-live",
        "email": "live@example.com",
    }
    try:
        with TestClient(app) as client:
            resp = client.get(
                "/dashboard/meetings",
                headers={"Origin": "https://meetmaxxing.vercel.app"},
            )
            assert resp.status_code == 200
            assert resp.json()["meetings"][0]["id"] == row["id"]
            assert (
                resp.headers.get("access-control-allow-origin")
                == "https://meetmaxxing.vercel.app"
            )
    finally:
        app.dependency_overrides.pop(get_current_user, None)
