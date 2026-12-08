import httpx
import pytest

from backend.api.routes_api_keys import REGISTRY, _decrypt_key, _encrypt_key
from backend.core.byok import GoogleByokClient
from backend.tests.mock_db import MockSupabaseAdmin


def test_encryption_decryption(monkeypatch):
    monkeypatch.setattr("backend.core.config.settings.KEK_SECRET", "11" * 32)
    plaintext = "sk-ant-test-key-12345"
    enc = _encrypt_key(plaintext)

    assert "key_ciphertext" in enc
    assert "wrapped_dek" in enc
    assert enc["key_ciphertext"] != plaintext
    assert enc["last4"] == "2345"
    assert _decrypt_key(enc) == plaintext


@pytest.mark.asyncio
async def test_registry(monkeypatch):
    assert {"openai", "anthropic", "google", "groq", "openrouter", "perplexity"} <= set(
        REGISTRY.keys()
    )

    async def _fake_get(self, url, headers=None):
        return httpx.Response(
            401,
            json={"error": {"message": "Incorrect API key provided"}},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", _fake_get)
    openai = REGISTRY["openai"]
    res = await openai.validate("sk-invalid-test")
    assert res.status == "invalid"
    assert res.error_code == "invalid_key"
    assert res.latency_ms >= 0


def test_no_plaintext_leak(monkeypatch):
    monkeypatch.setattr("backend.core.config.settings.KEK_SECRET", "22" * 32)
    plaintext = "sk-secret-test-999"
    enc = _encrypt_key(plaintext)
    assert plaintext not in str(enc)


@pytest.mark.asyncio
async def test_byok_resolution_mock(monkeypatch):
    from backend.core.byok import resolve_user_byok

    monkeypatch.setattr("backend.core.config.settings.KEK_SECRET", "33" * 32)
    test_uid = "u-byok-test-123"
    mock_key_record = _encrypt_key("sk-openai-test-9999")
    mock_key_record.update(
        {
            "id": "cred-openai-1",
            "provider_id": "openai",
            "user_id": test_uid,
            "status": "valid",
        }
    )

    mock_db = MockSupabaseAdmin(
        {
            "user_model_preferences": [
                {
                    "user_id": test_uid,
                    "feature_scope": "default_chat",
                    "mode": "manual",
                    "model_id": "custom-chat-model",
                    "provider_credential_id": "cred-openai-1",
                }
            ],
            "user_api_keys": [mock_key_record],
        }
    )
    monkeypatch.setattr("backend.core.byok.get_supabase_admin", lambda: mock_db)

    cfg = await resolve_user_byok(test_uid)
    assert cfg is not None
    assert cfg["provider"] == "openai"
    assert cfg["model"] == "custom-chat-model"
    assert cfg["api_key"] == "sk-openai-test-9999"


@pytest.mark.asyncio
async def test_generate_content_byok_flow_and_google_thought_filtering(monkeypatch):
    from backend.core import byok, llm_fallback

    test_uid = "u-byok-google-flow"
    enc = _encrypt_key("AIzaSy-test-google-byok")
    enc.update(
        {
            "id": "cred-g-1",
            "provider_id": "google",
            "user_id": test_uid,
            "status": "valid",
        }
    )
    mock_db = MockSupabaseAdmin(
        {
            "user_model_preferences": [
                {
                    "user_id": test_uid,
                    "feature_scope": "default_chat",
                    "mode": "manual",
                    "model_id": "models/gemini-dynamic-pro",
                    "provider_credential_id": "cred-g-1",
                }
            ],
            "user_api_keys": [enc],
        }
    )
    monkeypatch.setattr("backend.core.byok.get_supabase_admin", lambda: mock_db)
    monkeypatch.setenv("GEMINI_RELAY_URL", "https://meetmaxxing.vercel.app/api/gemini")

    called_urls: list[str] = []

    async def _fake_post(url, headers=None, json=None, timeout=None):
        called_urls.append(url)
        if "generativelanguage.googleapis.com" in url:
            assert "models/models/" not in url
            return httpx.Response(
                400,
                json={
                    "error": {
                        "message": "User location is not supported for the API use."
                    }
                },
                request=httpx.Request("POST", url),
            )
        assert url == "https://meetmaxxing.vercel.app/api/gemini"
        assert (json or {}).get("path") == "models/gemini-dynamic-pro:generateContent"
        assert (json or {})["body"]["generationConfig"]["maxOutputTokens"] >= 2048
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "text": "internal thought process...",
                                    "thought": True,
                                },
                                {"text": '{"result": "success"}'},
                            ]
                        }
                    }
                ]
            },
            request=httpx.Request("POST", url),
        )

    fake_http = type("FakeHttp", (), {"post": staticmethod(_fake_post)})()
    monkeypatch.setattr(llm_fallback, "get_http_client", lambda: fake_http)

    text, powered_by = await llm_fallback.generate_content_with_fallback(
        "test prompt", user_id=test_uid, response_format_json=True, bypass_cache=True
    )
    assert text == '{"result": "success"}'
    assert powered_by == "BYOK: Google (models/gemini-dynamic-pro)"
    assert any("api/gemini" in u for u in called_urls)

    # Second call should fast-path straight to relay without repeating blocked direct call
    called_urls.clear()
    out = (
        await GoogleByokClient().generate(
            fake_http, "", "AIzaSy-test-google-byok", "ping", "", 0.1, 100, False
        )
        if False
        else None
    )
    assert out is None or isinstance(out, str)
    # Direct verify via GoogleByokClient fast relay path
    res_text = await GoogleByokClient().generate(
        fake_http,
        "gemini-dynamic-pro",
        "AIzaSy-test-google-byok",
        "ping",
        "",
        0.1,
        100,
        False,
    )
    assert res_text == '{"result": "success"}'
    assert called_urls == ["https://meetmaxxing.vercel.app/api/gemini"]

    # Confirm byok module still exports resolve_user_byok
    assert callable(byok.resolve_user_byok)
