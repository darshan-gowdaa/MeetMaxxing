import sys
from pathlib import Path

# Ensure the repo root (parent of backend/) is importable so that
# `from backend.main import app` works when pytest is run from backend/.
# conftest.py lives at backend/tests/conftest.py, so the repo root is 3 parents up.
_repo_root = str(Path(__file__).resolve().parent.parent.parent)
if _repo_root not in sys.path:
    sys.path.insert(0, _repo_root)

import pytest
from fastapi.testclient import TestClient

from backend.main import app


@pytest.fixture(autouse=True)
def reset_global_test_state():
    """Reset module-level caches, circuit breakers, and overrides before and after every test."""
    from backend.api import routes_api_keys
    from backend.core import auth, byok, llm_fallback, redis_client
    from backend.memory import embeddings
    from backend.services import api_keys_adapters

    def _clear():
        byok._BYOK_CACHE.clear()
        byok._BYOK_EPOCHS.clear()
        api_keys_adapters._MODELS_CACHE.clear()
        api_keys_adapters.reset_google_direct_block()
        routes_api_keys._BROWSER_VERIFIED_MODELS.clear()
        llm_fallback._DISCOVERED_MODELS_CACHE.clear()
        llm_fallback._openrouter_credits_low_until = 0.0
        llm_fallback.rate_limiter.health.clear()
        llm_fallback.rate_limiter.buckets.clear()
        llm_fallback.rate_limiter.cache.clear()
        embeddings._embed_cache.clear()
        embeddings._client = None
        redis_client._memory_store.clear()
        auth._TOKEN_CACHE.clear()
        app.dependency_overrides.clear()

    _clear()
    yield
    _clear()


@pytest.fixture
def client():
    with TestClient(app) as client:
        yield client
