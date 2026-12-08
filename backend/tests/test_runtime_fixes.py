"""Regression tests for ES256 JWKS auth, HEAD health checks, and LLM fallback routing."""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient
from jose import jwt

from backend.core import auth, llm_fallback
from backend.main import app


def test_head_root_and_health_return_200():
    with TestClient(app) as client:
        assert client.head("/").status_code == 200
        assert client.head("/health").status_code == 200


@pytest.mark.asyncio
async def test_es256_jwks_local_verification(monkeypatch):
    private_key = ec.generate_private_key(ec.SECP256R1())
    pub_nums = private_key.public_key().public_numbers()

    import base64

    def _b64u(n: int) -> str:
        raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    jwk = {
        "kid": "test-es256-kid",
        "kty": "EC",
        "alg": "ES256",
        "crv": "P-256",
        "x": _b64u(pub_nums.x),
        "y": _b64u(pub_nums.y),
    }

    from cryptography.hazmat.primitives import serialization

    pem = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    token = jwt.encode(
        {
            "sub": "user-es256-1",
            "aud": "authenticated",
            "email": "es256@example.com",
            "app_metadata": {"org_id": "org-es256"},
            "exp": int((datetime.now(UTC) + timedelta(minutes=10)).timestamp()),
        },
        pem,
        algorithm="ES256",
        headers={"kid": "test-es256-kid"},
    )

    auth._TOKEN_CACHE.clear()
    monkeypatch.setattr(
        "backend.core.config.settings.SUPABASE_URL", "https://demo.supabase.co"
    )
    monkeypatch.setattr(auth, "_get_supabase_jwks", AsyncMock(return_value=[jwk]))

    # Remote fallback must NOT be needed when local ES256 JWKS succeeds
    user = await auth.get_user_from_token(token)
    assert user["user_id"] == "user-es256-1"
    assert user["org_id"] == "org-es256"


@pytest.mark.asyncio
async def test_openrouter_402_jumps_to_free_model(monkeypatch):
    llm_fallback._openrouter_credits_low_until = 0.0
    llm_fallback.rate_limiter.health.clear()
    llm_fallback.rate_limiter.buckets.clear()

    monkeypatch.setattr("backend.core.config.settings.GEMINI_API_KEY", "")
    monkeypatch.setattr("backend.core.config.settings.OPENROUTER_API_KEY", "sk-or-test")
    monkeypatch.setattr("backend.core.config.settings.GROQ_API_KEY", "")
    monkeypatch.setattr("backend.core.config.settings.PERPLEXITY_API_KEY", "")

    calls = []

    async def fake_post(url, headers=None, json=None, timeout=None):
        model = json["model"]
        calls.append(model)
        resp = MagicMock()
        if model == "openrouter/free":
            resp.status_code = 200
            resp.json.return_value = {"choices": [{"message": {"content": "Title OK"}}]}
        else:
            resp.status_code = 402
            resp.text = "Insufficient credits"
        return resp

    fake_client = MagicMock()
    fake_client.post = AsyncMock(side_effect=fake_post)
    monkeypatch.setattr(llm_fallback, "get_http_client", lambda: fake_client)

    text, provider = await llm_fallback.generate_content_with_fallback(
        "Suggest title", bypass_cache=True
    )
    assert text == "Title OK"
    assert "openrouter/free" in provider
    # Paid model #1 triggers 402, remaining paid models skipped cleanly
    assert calls == ["google/gemini-2.5-flash", "openrouter/free"]


@pytest.mark.asyncio
async def test_groq_discovers_enabled_models(monkeypatch):
    llm_fallback._DISCOVERED_MODELS_CACHE.clear()
    llm_fallback.rate_limiter.health.clear()
    llm_fallback.rate_limiter.buckets.clear()

    monkeypatch.setattr("backend.core.config.settings.GEMINI_API_KEY", "")
    monkeypatch.setattr("backend.core.config.settings.OPENROUTER_API_KEY", "")
    monkeypatch.setattr("backend.core.config.settings.GROQ_API_KEY", "gsk_test")
    monkeypatch.setattr("backend.core.config.settings.PERPLEXITY_API_KEY", "")

    async def fake_get(url, headers=None, timeout=None):
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = {
            "data": [
                {"id": "whisper-large-v3"},
                {"id": "openai/gpt-oss-20b"},
            ]
        }
        return resp

    async def fake_post(url, headers=None, json=None, timeout=None):
        assert json["model"] == "openai/gpt-oss-20b"
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = {"choices": [{"message": {"content": "Groq OK"}}]}
        return resp

    fake_client = MagicMock()
    fake_client.get = AsyncMock(side_effect=fake_get)
    fake_client.post = AsyncMock(side_effect=fake_post)
    monkeypatch.setattr(llm_fallback, "get_http_client", lambda: fake_client)

    text, provider = await llm_fallback.generate_content_with_fallback(
        "Suggest title", bypass_cache=True
    )
    assert text == "Groq OK"
    assert "openai/gpt-oss-20b" in provider


def test_cors_headers_preserved_on_unhandled_500(monkeypatch):
    monkeypatch.setattr(
        "backend.api.routes_dashboard.get_supabase_admin",
        lambda: (_ for _ in ()).throw(RuntimeError("Simulated Supabase failure")),
    )
    app.dependency_overrides[
        __import__("backend.core.auth", fromlist=["get_current_user"]).get_current_user
    ] = lambda: {
        "user_id": "u-500",
        "id": "u-500",
        "org_id": "o-500",
        "email": "e@x.com",
    }
    try:
        with TestClient(app, raise_server_exceptions=False) as client:
            resp = client.get(
                "/dashboard/meetings",
                headers={"Origin": "https://meetmaxxing.vercel.app"},
            )
            assert resp.status_code == 500
            assert (
                resp.headers.get("access-control-allow-origin")
                == "https://meetmaxxing.vercel.app"
            )
    finally:
        app.dependency_overrides.pop(
            __import__(
                "backend.core.auth", fromlist=["get_current_user"]
            ).get_current_user,
            None,
        )
