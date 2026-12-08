"""
Unit and integration tests for BYOK API Keys preflight testing, error normalization,
dynamic model fetching, and key resolution.
"""

from unittest.mock import MagicMock
import httpx
import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.core.auth import get_current_user
from backend.core.byok import (
    encrypt_key,
    resolve_user_byok,
    invalidate_user_byok_cache,
)
from backend.api.routes_api_keys import (
    REGISTRY,
    _MODELS_CACHE,
    _normalize_http_response,
    _normalize_exception,
    is_chat_model,
    format_model_name,
)

client = TestClient(app)
TEST_USER = {"user_id": "test-user-byok-preflight", "org_id": "test-org"}


@pytest.fixture(autouse=True)
def clean_caches():
    _MODELS_CACHE.clear()
    invalidate_user_byok_cache(TEST_USER["user_id"])
    app.dependency_overrides[get_current_user] = lambda: TEST_USER
    yield
    _MODELS_CACHE.clear()
    invalidate_user_byok_cache(TEST_USER["user_id"])
    app.dependency_overrides.pop(get_current_user, None)


# ---------------------------------------------------------------------------
# 1. Error Normalization Unit Tests
# ---------------------------------------------------------------------------


def test_normalize_http_responses():
    # 200 OK
    status, code, _msg = _normalize_http_response(200, "{}")
    assert status == "valid"
    assert code == ""

    # 401 Invalid Key
    status, code, _msg = _normalize_http_response(
        401, '{"error": {"message": "Incorrect API key"}}'
    )
    assert status == "invalid"
    assert code == "invalid_key"

    # 429 Quota Exhausted
    status, code, _msg = _normalize_http_response(
        429, '{"error": {"code": "insufficient_quota", "message": "Quota exceeded"}}'
    )
    assert status == "rate_limited"
    assert code == "insufficient_quota"

    # 429 Rate Limit Exceeded
    status, code, _msg = _normalize_http_response(
        429,
        '{"error": {"code": "rate_limit_exceeded", "message": "Too many requests"}}',
    )
    assert status == "rate_limited"
    assert code == "rate_limit_exceeded"

    # 503 / 504 Provider Unavailable
    status, code, _msg = _normalize_http_response(503, "Service Unavailable")
    assert status == "unavailable"
    assert code == "provider_unavailable"

    status, code, _msg = _normalize_http_response(504, "Gateway Timeout")
    assert status == "unavailable"
    assert code == "provider_unavailable"


def test_normalize_exceptions():
    timeout_err = httpx.ReadTimeout("Read timed out")
    status, code, _msg = _normalize_exception(timeout_err)
    assert status == "unavailable"
    assert code == "timeout"

    connect_err = httpx.ConnectError("Failed to connect")
    status, code, _msg = _normalize_exception(connect_err)
    assert status == "unavailable"
    assert code == "provider_unavailable"


# ---------------------------------------------------------------------------
# 2. Preflight Test Endpoint (POST /api-keys/test)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_preflight_valid_key(monkeypatch):
    """Verify preflight returns 200 with valid status and latency measurement."""

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=200,
            json={"data": [{"id": "gpt-4o"}]},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.post(
        "/api-keys/test",
        json={"provider_id": "openai", "api_key": "sk-test-valid-key"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["valid"] is True
    assert data["status"] == "valid"
    assert isinstance(data["latency_ms"], int)
    assert data["latency_ms"] >= 0
    assert data["error_code"] is None
    assert data["error"] is None


@pytest.mark.asyncio
async def test_preflight_invalid_key_401(monkeypatch):
    """Verify 401 from provider normalizes to invalid_key."""

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=401,
            json={"error": {"message": "Invalid API key"}},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.post(
        "/api-keys/test",
        json={"provider_id": "openai", "api_key": "sk-bad-key"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["valid"] is False
    assert data["status"] == "invalid"
    assert data["error_code"] == "invalid_key"


@pytest.mark.asyncio
async def test_preflight_quota_exhausted_429(monkeypatch):
    """Verify 429 quota exhaustion normalizes to insufficient_quota."""

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=429,
            json={
                "error": {
                    "code": "insufficient_quota",
                    "message": "You exceeded your current quota.",
                }
            },
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.post(
        "/api-keys/test",
        json={"provider_id": "openai", "api_key": "sk-quota-key"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["valid"] is False
    assert data["status"] == "rate_limited"
    assert data["error_code"] == "insufficient_quota"


@pytest.mark.asyncio
async def test_preflight_rate_limit_429(monkeypatch):
    """Verify standard 429 normalizes to rate_limit_exceeded."""

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=429,
            json={
                "error": {
                    "code": "rate_limit_exceeded",
                    "message": "Requests per min reached.",
                }
            },
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.post(
        "/api-keys/test",
        json={"provider_id": "openai", "api_key": "sk-rate-key"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["valid"] is False
    assert data["status"] == "rate_limited"
    assert data["error_code"] == "rate_limit_exceeded"


@pytest.mark.asyncio
async def test_preflight_provider_unavailable_503(monkeypatch):
    """Verify 503 normalizes to provider_unavailable."""

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=503,
            text="Service Unavailable",
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.post(
        "/api-keys/test",
        json={"provider_id": "groq", "api_key": "gsk_test"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["valid"] is False
    assert data["status"] == "unavailable"
    assert data["error_code"] == "provider_unavailable"


@pytest.mark.asyncio
async def test_preflight_timeout(monkeypatch):
    """Verify client timeout normalizes to timeout."""

    async def mock_get(self, url, headers=None):
        raise httpx.ReadTimeout("Timed out reading from server")

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.post(
        "/api-keys/test",
        json={"provider_id": "openai", "api_key": "sk-timeout-key"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["valid"] is False
    assert data["status"] == "unavailable"
    assert data["error_code"] == "timeout"


def test_preflight_validation_inputs():
    # Missing provider_id or api_key -> 400
    r1 = client.post("/api-keys/test", json={"provider_id": "", "api_key": ""})
    assert r1.status_code == 400

    # Unknown provider
    r2 = client.post(
        "/api-keys/test",
        json={"provider_id": "nonexistent_provider", "api_key": "sk-123"},
    )
    assert r2.status_code == 200
    assert r2.json()["valid"] is False
    assert r2.json()["error_code"] == "unknown_provider"


# ---------------------------------------------------------------------------
# 3. Dynamic Models Endpoints & Filtering (POST /api-keys/models)
# ---------------------------------------------------------------------------


def test_model_filtering_helpers():
    assert is_chat_model("gpt-4o") is True
    assert is_chat_model("claude-3-5-sonnet") is True
    assert is_chat_model("text-embedding-3-small") is False
    assert is_chat_model("whisper-1") is False
    assert is_chat_model("dall-e-3") is False
    assert is_chat_model("text-moderation-latest") is False

    assert format_model_name("gpt-4o") == "GPT-4o"
    assert format_model_name("llama-3.3-70b-versatile") == "Llama 3.3 70B Versatile"


@pytest.mark.asyncio
async def test_post_fetch_models_filters_and_caches(monkeypatch):
    call_count = 0

    async def mock_get(self, url, headers=None):
        nonlocal call_count
        call_count += 1
        return httpx.Response(
            status_code=200,
            json={
                "data": [
                    {"id": "gpt-4o", "context_window": 128000},
                    {"id": "text-embedding-3-large"},
                    {"id": "whisper-1"},
                    {"id": "dall-e-3"},
                    {"id": "gpt-4o-mini", "context_window": 128000},
                ]
            },
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    # First call - fetches from provider
    res = client.post(
        "/api-keys/models",
        json={"provider_id": "openai", "api_key": "sk-mock-key"},
    )
    assert res.status_code == 200
    data = res.json()
    models = data["models"]
    model_ids = [m["id"] for m in models]
    assert "gpt-4o" in model_ids
    assert "gpt-4o-mini" in model_ids
    assert "text-embedding-3-large" not in model_ids
    assert "whisper-1" not in model_ids
    assert "dall-e-3" not in model_ids
    assert call_count == 1

    # Second call - in-memory 10-minute cache should return without calling mock_get again
    res2 = client.post(
        "/api-keys/models",
        json={"provider_id": "openai", "api_key": "sk-mock-key"},
    )
    assert res2.status_code == 200
    assert len(res2.json()["models"]) == len(models)
    assert call_count == 1  # No extra HTTP request


# ---------------------------------------------------------------------------
# 4. User Models Endpoint with Saved Keys (GET /api-keys/{provider_id}/models)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_user_models_saved_key(monkeypatch):
    app.dependency_overrides[get_current_user] = lambda: TEST_USER

    mock_key = encrypt_key("sk-saved-openai-key")
    mock_key.update(
        {
            "id": "key-default-1",
            "user_id": TEST_USER["user_id"],
            "provider_id": "openai",
            "is_default_for_provider": True,
            "status": "valid",
        }
    )

    class MockQuery:
        def __init__(self, data):
            self.data = list(data)

        def select(self, *a, **kw):
            return self

        def eq(self, col, val):
            self.data = [r for r in self.data if str(r.get(col)) == str(val)]
            return self

        def neq(self, col, val):
            self.data = [r for r in self.data if str(r.get(col)) != str(val)]
            return self

        def execute(self):
            return self

    class MockSupabase:
        def table(self, name: str):
            if name == "user_api_keys":
                return MockQuery([mock_key])
            return MockQuery([])

    monkeypatch.setattr(
        "backend.api.routes_api_keys.get_supabase_admin", lambda: MockSupabase()
    )

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=200,
            json={"data": [{"id": "gpt-4o"}]},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.get("/api-keys/openai/models")
    assert res.status_code == 200
    data = res.json()
    assert [m["id"] for m in data["models"]] == ["gpt-4o"]
    assert "intelligence_score" in data["models"][0]


# ---------------------------------------------------------------------------
# 5. POST /api-keys/ Auto-generate Label When Empty
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_add_key_auto_generates_label(monkeypatch):
    app.dependency_overrides[get_current_user] = lambda: TEST_USER
    captured_data = {}

    class MockTable:
        def upsert(self, data, on_conflict=None):
            captured_data.update(data)
            return self

        def update(self, data):
            captured_data.update(data)
            return self

        def eq(self, *a, **kw):
            return self

        def select(self, *a, **kw):
            return self

        def execute(self):
            return MagicMock(data=[{"id": "new-k1", **captured_data}])

    class MockSupabase:
        def table(self, name: str):
            return MockTable()

    monkeypatch.setattr(
        "backend.api.routes_api_keys.get_supabase_admin", lambda: MockSupabase()
    )

    # Empty label
    res = client.post(
        "/api-keys/",
        json={"provider_id": "openai", "key": "sk-openai-test-key", "label": ""},
    )
    assert res.status_code == 200
    label = captured_data.get("label", "")
    assert label.startswith("Openai Key")
    assert len(label) > 10

    app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# 6. POST /api-keys/{key_id}/check-status Returns latency_ms
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_check_status_returns_latency_ms(monkeypatch):
    app.dependency_overrides[get_current_user] = lambda: TEST_USER

    mock_key = encrypt_key("sk-openai-ping-key")
    mock_key.update(
        {
            "id": "key-ping-1",
            "user_id": TEST_USER["user_id"],
            "provider_id": "openai",
            "status": "unchecked",
        }
    )

    class MockTable:
        def select(self, *a, **kw):
            return self

        def eq(self, *a, **kw):
            return self

        def update(self, *a, **kw):
            return self

        def execute(self):
            return MagicMock(data=[mock_key])

    class MockSupabase:
        def table(self, name: str):
            return MockTable()

    monkeypatch.setattr(
        "backend.api.routes_api_keys.get_supabase_admin", lambda: MockSupabase()
    )

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=200,
            json={"data": [{"id": "gpt-4o"}]},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.post("/api-keys/key-ping-1/check-status")
    assert res.status_code == 200
    data = res.json()
    assert data["status"] == "valid"
    assert "latency_ms" in data
    assert isinstance(data["latency_ms"], int)
    assert data["latency_ms"] >= 0

    app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# 7. resolve_user_byok Selection Respects Defaults & Preferences
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_resolve_user_byok_respects_is_default(monkeypatch):
    """When multiple keys exist for a provider, select key marked is_default_for_provider."""
    k1 = encrypt_key("sk-key-regular")
    k1.update(
        {
            "id": "key-reg-1",
            "user_id": TEST_USER["user_id"],
            "provider_id": "openai",
            "is_default_for_provider": False,
            "status": "valid",
        }
    )

    k2 = encrypt_key("sk-key-default")
    k2.update(
        {
            "id": "key-def-2",
            "user_id": TEST_USER["user_id"],
            "provider_id": "openai",
            "is_default_for_provider": True,
            "status": "valid",
        }
    )

    class MockQuery:
        def __init__(self, data):
            self.data = list(data)

        def select(self, *a, **kw):
            return self

        def eq(self, col, val):
            self.data = [r for r in self.data if str(r.get(col)) == str(val)]
            return self

        def neq(self, col, val):
            self.data = [r for r in self.data if str(r.get(col)) != str(val)]
            return self

        def execute(self):
            return self

    class MockSupabase:
        def table(self, name: str):
            if name == "user_model_preferences":
                return MockQuery(
                    [
                        {
                            "user_id": TEST_USER["user_id"],
                            "feature_scope": "default_chat",
                            "mode": "manual",
                            "model_id": "gpt-4o",
                        }
                    ]
                )
            if name == "user_api_keys":
                # k1 comes first, but k2 is marked default
                return MockQuery([k1, k2])
            return MockQuery([])

    monkeypatch.setattr("backend.core.byok.get_supabase_admin", lambda: MockSupabase())

    cfg = await resolve_user_byok(TEST_USER["user_id"])
    assert cfg is not None
    assert cfg["provider"] == "openai"
    # Must select k2 (sk-key-default), not k1
    assert cfg["api_key"] == "sk-key-default"


@pytest.mark.asyncio
async def test_resolve_user_byok_respects_provider_credential_id(monkeypatch):
    """When provider_credential_id is set in preferences, use that specific key."""
    k1 = encrypt_key("sk-key-regular")
    k1.update(
        {
            "id": "key-reg-1",
            "user_id": TEST_USER["user_id"],
            "provider_id": "openai",
            "is_default_for_provider": False,
            "status": "valid",
        }
    )

    k2 = encrypt_key("sk-key-default")
    k2.update(
        {
            "id": "key-def-2",
            "user_id": TEST_USER["user_id"],
            "provider_id": "openai",
            "is_default_for_provider": True,
            "status": "valid",
        }
    )

    class MockQuery:
        def __init__(self, data):
            self.data = list(data)

        def select(self, *a, **kw):
            return self

        def eq(self, col, val):
            self.data = [r for r in self.data if str(r.get(col)) == str(val)]
            return self

        def neq(self, col, val):
            self.data = [r for r in self.data if str(r.get(col)) != str(val)]
            return self

        def execute(self):
            return self

    class MockSupabase:
        def table(self, name: str):
            if name == "user_model_preferences":
                # User explicitly selected key-reg-1 over default key-def-2
                return MockQuery(
                    [
                        {
                            "user_id": TEST_USER["user_id"],
                            "feature_scope": "default_chat",
                            "mode": "manual",
                            "model_id": "gpt-4o",
                            "provider_credential_id": "key-reg-1",
                        }
                    ]
                )
            if name == "user_api_keys":
                return MockQuery([k2, k1])
            return MockQuery([])

    monkeypatch.setattr("backend.core.byok.get_supabase_admin", lambda: MockSupabase())

    cfg = await resolve_user_byok(TEST_USER["user_id"])
    assert cfg is not None
    assert cfg["provider"] == "openai"
    # Must select k1 as explicitly specified by provider_credential_id
    assert cfg["api_key"] == "sk-key-regular"


def test_get_kek_deterministic_and_passphrase_support(monkeypatch):
    from backend.core.byok import encrypt_key, decrypt_key, get_kek
    from backend.core.config import settings

    # Empty KEK_SECRET derives stably from server secret
    monkeypatch.setattr(settings, "KEK_SECRET", "")
    monkeypatch.setattr(settings, "APP_SECRET_KEY", "persistent-app-secret-xyz")
    k1 = get_kek()
    k2 = get_kek()
    assert len(k1) == 32
    assert k1 == k2

    # Non-hex passphrase is hashed rather than silently falling back to all-zeros
    monkeypatch.setattr(settings, "KEK_SECRET", "my-custom-passphrase")
    k_phrase = get_kek()
    assert len(k_phrase) == 32
    assert k_phrase != b"0" * 32
    rec = encrypt_key("AQ.Ab8RN6-sample-google-key")
    assert decrypt_key(rec) == "AQ.Ab8RN6-sample-google-key"


def test_check_status_handles_undecryptable_key_without_400(monkeypatch):
    from fastapi.testclient import TestClient
    from backend.main import app
    from backend.core.auth import get_current_user

    stored_updates = []

    class MockQuery:
        def __init__(self, data=None):
            self.data = data or []

        def select(self, *a, **kw):
            return self

        def update(self, payload):
            stored_updates.append(payload)
            return self

        def eq(self, *a, **kw):
            return self

        def execute(self):
            return self

    class MockSupabase:
        def table(self, name: str):
            return MockQuery(
                [
                    {
                        "id": "stale-key-1",
                        "user_id": TEST_USER["user_id"],
                        "provider_id": "google",
                        "wrapped_dek": "00" * 44,
                        "iv": "00" * 12,
                        "key_ciphertext": "00" * 16,
                        "auth_tag": "00" * 16,
                    }
                ]
            )

    app.dependency_overrides[get_current_user] = lambda: TEST_USER
    monkeypatch.setattr(
        "backend.api.routes_api_keys.get_supabase_admin", lambda: MockSupabase()
    )
    try:
        client = TestClient(app)
        res = client.post("/api-keys/stale-key-1/check-status")
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "invalid"
        assert "cannot be decrypted" not in body["error"].lower()
        assert stored_updates and stored_updates[0]["status"] == "invalid"
    finally:
        app.dependency_overrides.pop(get_current_user, None)


def test_preflight_location_unsupported_400(monkeypatch):
    """400 FAILED_PRECONDITION location block maps to location_unsupported without raw JSON leak."""

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=400,
            json={
                "error": {
                    "code": 400,
                    "message": "User location is not supported for the API use.",
                    "status": "FAILED_PRECONDITION",
                }
            },
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)

    res = client.post(
        "/api-keys/test",
        json={"provider_id": "google", "api_key": "AIzaSy-test-key"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["valid"] is False
    assert data["status"] == "unavailable"
    assert data["error_code"] == "location_unsupported"
    assert '"status":' not in (data["error"] or "")
    assert "location" in (data["error"] or "").lower()

    # Non-location 400 JSON extracts readable message cleanly without raw HTTP codes
    status, code, msg = _normalize_http_response(
        400,
        '{"error": {"code": 400, "message": "Model quota tier disabled.", "status": "INVALID_ARGUMENT"}}',
    )
    assert status == "invalid"
    assert code == "provider_error_400"
    assert msg == "Model quota tier disabled."


@pytest.mark.asyncio
async def test_models_intelligence_sort_and_live_verify(monkeypatch):
    """?verify=true probes models concurrently and excludes failing/inaccessible models."""

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=200,
            json={
                "data": [
                    {"id": "gpt-4o-mini", "context_window": 128000},
                    {"id": "o3", "context_window": 200000},
                    {"id": "gpt-4o-dead", "context_window": 128000},
                    {"id": "gpt-4o", "context_window": 128000},
                ]
            },
            request=httpx.Request("GET", url),
        )

    async def mock_post(self, url, headers=None, json=None):
        mid = (json or {}).get("model")
        if mid == "gpt-4o-dead":
            return httpx.Response(
                404,
                json={"error": {"message": "Not found"}},
                request=httpx.Request("POST", url),
            )
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "hi"}}]},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)
    monkeypatch.setattr(httpx.AsyncClient, "post", mock_post)

    res = client.post(
        "/api-keys/models?verify=true",
        json={"provider_id": "openai", "api_key": "sk-verify-test"},
    )
    assert res.status_code == 200
    models = res.json()["models"]
    ids = [m["id"] for m in models]
    assert "gpt-4o-dead" not in ids
    assert ids[0] == "o3"
    assert ids.index("gpt-4o") < ids.index("gpt-4o-mini")
    assert all(m.get("verified") is True and "intelligence_tier" in m for m in models)


@pytest.mark.asyncio
async def test_groq_filters_compound_safeguard_and_uses_max_completion_tokens(
    monkeypatch,
):
    """GroqAdapter skips inactive/compound/safeguard/whisper/tts and uses max_completion_tokens."""
    probed_payloads = []

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            status_code=200,
            json={
                "data": [
                    {"id": "groq/compound", "active": True, "context_window": 131072},
                    {
                        "id": "openai/gpt-oss-safeguard-20b",
                        "active": True,
                        "context_window": 131072,
                    },
                    {"id": "whisper-large-v3-turbo", "active": True},
                    {"id": "canopylabs/orpheus-v1-english", "active": True},
                    {"id": "old-decommissioned", "active": False},
                    {"id": "qwen/qwen3-32b", "active": True, "context_window": 131072},
                    {
                        "id": "llama-3.3-70b-versatile",
                        "active": True,
                        "context_window": 128000,
                    },
                ]
            },
            request=httpx.Request("GET", url),
        )

    async def mock_post(self, url, headers=None, json=None):
        probed_payloads.append(json)
        return httpx.Response(
            status_code=200,
            json={"choices": [{"message": {"content": "ok"}}]},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)
    monkeypatch.setattr(httpx.AsyncClient, "post", mock_post)

    res = client.post(
        "/api-keys/models?verify=true",
        json={"provider_id": "groq", "api_key": "gsk_test_groq_key"},
    )
    assert res.status_code == 200
    ids = [m["id"] for m in res.json()["models"]]
    assert "groq/compound" not in ids
    assert "openai/gpt-oss-safeguard-20b" not in ids
    assert "whisper-large-v3-turbo" not in ids
    assert "canopylabs/orpheus-v1-english" not in ids
    assert "old-decommissioned" not in ids
    assert "llama-3.3-70b-versatile" in ids
    assert "qwen/qwen3-32b" in ids
    assert probed_payloads and all(
        "max_completion_tokens" in p and "max_tokens" not in p for p in probed_payloads
    )


@pytest.mark.asyncio
async def test_gemini_location_block_falls_back_via_relay(monkeypatch):
    """When GEMINI_RELAY_URL is configured, location_unsupported paginates models transparently via relay."""
    monkeypatch.setenv("GEMINI_RELAY_URL", "https://meetmaxxing.vercel.app/api/gemini")
    direct_hits = 0

    async def mock_get(self, url, headers=None):
        nonlocal direct_hits
        direct_hits += 1
        return httpx.Response(
            status_code=400,
            json={
                "error": {
                    "code": 400,
                    "message": "User location is not supported for the API use.",
                    "status": "FAILED_PRECONDITION",
                }
            },
            request=httpx.Request("GET", url),
        )

    async def mock_post(self, url, headers=None, json=None, timeout=None):
        assert url == "https://meetmaxxing.vercel.app/api/gemini"
        path = (json or {}).get("path", "")
        if path.startswith("models?"):
            if "pageToken=p2" in path:
                return httpx.Response(
                    status_code=200,
                    json={
                        "models": [
                            {
                                "name": "models/gemini-3.8-flash",
                                "displayName": "Gemini 3.8 Flash",
                                "supportedGenerationMethods": ["generateContent"],
                                "inputTokenLimit": 1048576,
                            }
                        ]
                    },
                    request=httpx.Request("POST", url),
                )
            return httpx.Response(
                status_code=200,
                json={
                    "models": [
                        {
                            "name": "models/gemini-2.5-flash",
                            "displayName": "Gemini 2.5 Flash",
                            "supportedGenerationMethods": ["generateContent"],
                            "inputTokenLimit": 1000000,
                        }
                    ],
                    "nextPageToken": "p2",
                },
                request=httpx.Request("POST", url),
            )
        return httpx.Response(
            status_code=400,
            json={
                "error": {
                    "code": 400,
                    "message": "User location is not supported for the API use.",
                }
            },
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)
    monkeypatch.setattr(httpx.AsyncClient, "post", mock_post)

    res = client.post(
        "/api-keys/test",
        json={"provider_id": "google", "api_key": "AIzaSy-relay-test-key"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["valid"] is True
    assert data["status"] == "valid"

    # Once geo-block is memoized, fetch skips blocked direct calls and collects all pages via relay
    models_res = client.post(
        "/api-keys/models?verify=false",
        json={"provider_id": "google", "api_key": "AIzaSy-relay-test-key"},
    )
    assert models_res.status_code == 200
    assert {m["id"] for m in models_res.json()["models"]} == {
        "gemini-3.8-flash",
        "gemini-2.5-flash",
    }
    assert direct_hits == 2

    # Non-AIza Google key (e.g., AQ. vertex/express format or quoted whitespace) passes cleanly
    res_aq = client.post(
        "/api-keys/test",
        json={"provider_id": "google", "api_key": ' "AQ.Ab8RN6-test.key.value" '},
    )
    assert res_aq.status_code == 200
    assert res_aq.json()["valid"] is True


@pytest.mark.asyncio
async def test_embeddings_location_block_falls_back_via_relay(monkeypatch):
    """Embeddings seamlessly use Vercel US-East relay when Render Singapore hits FAILED_PRECONDITION."""
    from backend.memory import embeddings

    embeddings._embed_cache.clear()
    monkeypatch.setenv("GEMINI_RELAY_URL", "https://meetmaxxing.vercel.app/api/gemini")
    monkeypatch.setattr(
        "backend.core.config.settings.GEMINI_API_KEY", "AIzaSy-embed-test"
    )

    class _BlockedAsyncModels:
        async def embed_content(self, **_kwargs):
            raise RuntimeError(
                "400 FAILED_PRECONDITION. {'error': {'code': 400, 'message': 'User location is not supported for the API use.'}}"
            )

    class _BlockedClient:
        aio = type("Aio", (), {"models": _BlockedAsyncModels()})()

    monkeypatch.setattr(embeddings, "_get_client", lambda: _BlockedClient())

    async def mock_post(self, url, headers=None, json=None, timeout=None):
        assert url == "https://meetmaxxing.vercel.app/api/gemini"
        path = (json or {}).get("path", "")
        if path.endswith(":embedContent"):
            return httpx.Response(
                200,
                json={"embedding": {"values": [0.1, 0.2, 0.3]}},
                request=httpx.Request("POST", url),
            )
        if path.endswith(":batchEmbedContents"):
            return httpx.Response(
                200,
                json={"embeddings": [{"values": [0.4, 0.5]}, {"values": [0.6, 0.7]}]},
                request=httpx.Request("POST", url),
            )
        return httpx.Response(400, json={}, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx.AsyncClient, "post", mock_post)

    vec = await embeddings.embed_query("what was decided in Monday sync?")
    assert vec == [0.1, 0.2, 0.3]

    batch = await embeddings.embed_batch(["first chunk", "second chunk"])
    assert batch == [[0.4, 0.5], [0.6, 0.7]]


@pytest.mark.asyncio
async def test_google_excludes_transcribe_and_uses_thinking_headroom(monkeypatch):
    """GoogleAdapter filters transcribe/native-audio models and probes with >=256 maxOutputTokens."""
    probe_payloads = []

    async def mock_get(self, url, headers=None):
        return httpx.Response(
            200,
            json={
                "models": [
                    {
                        "name": "models/gemini-3.5-transcribe",
                        "displayName": "Gemini 3.5 Transcribe",
                        "supportedGenerationMethods": ["generateContent"],
                        "inputTokenLimit": 98304,
                    },
                    {
                        "name": "models/gemini-2.5-flash-native-audio-preview",
                        "displayName": "Gemini 2.5 Native Audio",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-2.5-flash",
                        "displayName": "Gemini 2.5 Flash",
                        "supportedGenerationMethods": ["generateContent"],
                        "inputTokenLimit": 1048576,
                    },
                    {
                        "name": "models/gemini-2.5-pro",
                        "displayName": "Gemini 2.5 Pro",
                        "supportedGenerationMethods": ["generateContent"],
                        "inputTokenLimit": 1048576,
                    },
                ]
            },
            request=httpx.Request("GET", url),
        )

    async def mock_post(self, url, headers=None, json=None):
        probe_payloads.append(json)
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": "hi"}]}}]},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)
    monkeypatch.setattr(httpx.AsyncClient, "post", mock_post)

    res = client.post(
        "/api-keys/models?verify=true",
        json={"provider_id": "google", "api_key": "AIzaSy-gemini-models-test"},
    )
    assert res.status_code == 200
    ids = [m["id"] for m in res.json()["models"]]
    assert "gemini-3.5-transcribe" not in ids
    assert "gemini-2.5-flash-native-audio-preview" not in ids
    assert ids == ["gemini-2.5-pro", "gemini-2.5-flash"]
    assert probe_payloads and all(
        (p.get("generationConfig") or {}).get("maxOutputTokens", 0) >= 256
        for p in probe_payloads
    )


@pytest.mark.asyncio
async def test_byok_resolver_handles_multiple_keys_without_silent_fallback(monkeypatch):
    """In manual mode with 2 keys and blank or obsolete transcribe model, BYOK still resolves user key."""
    uid = "multi-key-byok-user"
    invalidate_user_byok_cache(uid)
    enc_google = encrypt_key("AIzaSy-user-google-1234")
    enc_groq = encrypt_key("gsk_user_groq_5678")

    class _MockTable:
        def __init__(self, name):
            self.name = name

        def select(self, *_):
            return self

        def eq(self, *_):
            return self

        def neq(self, *_):
            return self

        def execute(self):
            if self.name == "user_model_preferences":
                return MagicMock(
                    data=[
                        {
                            "user_id": uid,
                            "mode": "manual",
                            "model_id": "gemini-3.5-transcribe",
                            "provider_credential_id": None,
                        }
                    ]
                )
            return MagicMock(
                data=[
                    {
                        "id": "cred-google",
                        "provider_id": "google",
                        "status": "valid",
                        "is_default_for_provider": True,
                        **enc_google,
                    },
                    {
                        "id": "cred-groq",
                        "provider_id": "groq",
                        "status": "valid",
                        "is_default_for_provider": False,
                        **enc_groq,
                    },
                ]
            )

    mock_supa = MagicMock()
    mock_supa.table.side_effect = _MockTable
    monkeypatch.setattr("backend.core.byok.get_supabase_admin", lambda: mock_supa)

    cfg = await resolve_user_byok(uid)
    assert cfg is not None
    assert cfg["model"] == ""
    assert cfg["provider"] == "google"


@pytest.mark.asyncio
async def test_manual_mode_never_silently_falls_back_to_system_pool(monkeypatch):
    """When manual BYOK mode fails or lacks an active key, MeetMaxxing AI system pool must NEVER execute."""
    from backend.core import llm_fallback

    uid = "manual-no-leak-user"
    enc_google = encrypt_key("AIzaSy-manual-broken-key")
    enc_google.update(
        {
            "id": "cred-broken-google",
            "user_id": uid,
            "provider_id": "google",
            "is_default_for_provider": True,
            "status": "valid",
        }
    )

    from backend.tests.mock_db import MockSupabaseAdmin

    mock_db = MockSupabaseAdmin(
        {
            "user_model_preferences": [
                {
                    "user_id": uid,
                    "feature_scope": "default_chat",
                    "mode": "manual",
                    "model_id": "gemini-dynamic-flash",
                    "provider_credential_id": "cred-broken-google",
                }
            ],
            "user_api_keys": [enc_google],
        }
    )
    monkeypatch.setattr("backend.core.byok.get_supabase_admin", lambda: mock_db)
    monkeypatch.setattr("backend.core.config.settings.GEMINI_API_KEY", "sys-key")
    monkeypatch.setattr("backend.core.config.settings.GROQ_API_KEY", "gsk_sys")

    system_invoked = []

    async def _fail_if_called(*_args, **_kwargs):
        system_invoked.append(True)
        return ("SYSTEM RESPONSE", "MeetMaxxing AI (Gemini)")

    for tier in llm_fallback._ROUTER.providers:
        monkeypatch.setattr(tier, "execute", _fail_if_called)

    async def _fake_post(url, headers=None, json=None, timeout=None):
        return httpx.Response(
            403,
            json={"error": {"message": "Permission denied"}},
            request=httpx.Request("POST", url),
        )

    async def _fake_get(url, headers=None, timeout=None):
        return httpx.Response(403, json={}, request=httpx.Request("GET", url))

    fake_http = type(
        "FakeHttp",
        (),
        {"post": staticmethod(_fake_post), "get": staticmethod(_fake_get)},
    )()
    monkeypatch.setattr(llm_fallback, "get_http_client", lambda: fake_http)

    _text, powered_by = await llm_fallback.generate_content_with_fallback(
        "semantic search", user_id=uid, response_format_json=True, bypass_cache=True
    )
    assert system_invoked == []
    assert "MeetMaxxing AI" not in powered_by
    assert powered_by == "BYOK: Google (Unavailable)"


@pytest.mark.asyncio
async def test_google_429_rpm_vs_limit_zero_and_gemma_compatibility(monkeypatch):
    """Distinguish transient RPM 429 from limit:0 quota and fold system prompt cleanly for Gemma."""
    from backend.core.byok import GoogleByokClient

    _, code_rpm, _ = _normalize_http_response(
        429,
        '{"error":{"message":"Quota exceeded for quota metric Generate Content API requests per minute","status":"RESOURCE_EXHAUSTED"}}',
    )
    assert code_rpm == "rate_limit_exceeded"

    _, code_zero, _ = _normalize_http_response(
        429,
        '{"error":{"message":"Quota exceeded for metric free_tier_requests, limit: 0","status":"RESOURCE_EXHAUSTED"}}',
    )
    assert code_zero == "insufficient_quota"

    sent_bodies = []

    async def _fake_post(url, headers=None, json=None, timeout=None):
        sent_bodies.append(json)
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": "gemma answer"}]}}]},
            request=httpx.Request("POST", url),
        )

    fake_http = type("FakeHttp", (), {"post": staticmethod(_fake_post)})()
    reply = await GoogleByokClient().generate(
        fake_http,
        "gemma-3-27b-it",
        "AIzaSy-test",
        "Summarize",
        "You are concise.",
        0.2,
        200,
        True,
    )
    assert reply == "gemma answer"
    assert "systemInstruction" not in sent_bodies[0]
    assert "responseMimeType" not in sent_bodies[0]["generationConfig"]
    assert "You are concise." in sent_bodies[0]["contents"][0]["parts"][0]["text"]


@pytest.mark.asyncio
async def test_embeddings_prefer_google_byok_key(monkeypatch):
    from backend.memory import embeddings

    embeddings._embed_cache.clear()
    used_keys: list[str] = []

    async def _fake_google_key(uid: str | None):
        return "AIzaSyByokUserKey1234567890" if uid == "user-google-byok" else None

    class _FakeGenaiClient:
        def __init__(self, api_key: str):
            self.api_key = api_key
            self.aio = MagicMock()

            async def _embed_content(**kwargs):
                used_keys.append(self.api_key)
                emb = MagicMock()
                emb.values = [0.25, 0.75]
                res = MagicMock()
                res.embeddings = [emb]
                return res

            self.aio.models.embed_content = _embed_content

    monkeypatch.setattr(embeddings, "resolve_user_google_key", _fake_google_key)
    monkeypatch.setattr(embeddings.genai, "Client", _FakeGenaiClient)

    vec = await embeddings.embed_query(
        "byok semantic search", user_id="user-google-byok"
    )
    assert vec == [0.25, 0.75]
    assert used_keys == ["AIzaSyByokUserKey1234567890"]
