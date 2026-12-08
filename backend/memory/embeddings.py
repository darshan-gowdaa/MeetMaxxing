import asyncio
import collections

from google import genai
from google.genai import types as genai_types
from loguru import logger

from ..core.config import settings
from ..services.api_keys_adapters import call_gemini_via_relay

_client: genai.Client | None = None
_PLACEHOLDER_KEYS = frozenset({"", "your-gemini-api-key", "mock-key"})


def _get_client() -> genai.Client:
    global _client
    if _client is None:
        _client = genai.Client(api_key=settings.GEMINI_API_KEY)
    return _client


def _is_location_blocked(exc: Exception) -> bool:
    low = str(exc).lower()
    return (
        "location is not supported" in low
        or "failed_precondition" in low
        or "country, region, or territory not supported" in low
    )


async def _fallback_vector(text: str) -> list[float]:
    raise RuntimeError("GEMINI_API_KEY is not set. Cannot generate embeddings.")


# Simple in-memory LRU cache for embeddings
_embed_cache: collections.OrderedDict[str, list[float]] = collections.OrderedDict()
CACHE_MAX_SIZE = 1000


def _get_from_cache(cache_key: str) -> list[float] | None:
    if cache_key in _embed_cache:
        _embed_cache.move_to_end(cache_key)
        return _embed_cache[cache_key]
    return None


def _set_in_cache(cache_key: str, vector: list[float]) -> None:
    if cache_key in _embed_cache:
        _embed_cache.move_to_end(cache_key)
    _embed_cache[cache_key] = vector
    if len(_embed_cache) > CACHE_MAX_SIZE:
        _embed_cache.popitem(last=False)


async def _relay_embed_one(text: str, task_type: str) -> list[float] | None:
    model_id = settings.GEMINI_EMBEDDING_MODEL.removeprefix("models/")
    body = {
        "model": f"models/{model_id}",
        "content": {"parts": [{"text": text}]},
        "taskType": task_type,
        "outputDimensionality": settings.EMBEDDING_DIM,
    }
    res = await call_gemini_via_relay(
        f"models/{model_id}:embedContent",
        settings.GEMINI_API_KEY,
        method="POST",
        json_body=body,
        timeout=12.0,
    )
    if res is not None and res.status_code == 200:
        values = (res.json().get("embedding") or {}).get("values")
        if isinstance(values, list) and values:
            return values
    return None


async def _relay_embed_batch(
    texts: list[str], task_type: str
) -> list[list[float]] | None:
    model_id = settings.GEMINI_EMBEDDING_MODEL.removeprefix("models/")
    body = {
        "requests": [
            {
                "model": f"models/{model_id}",
                "content": {"parts": [{"text": t}]},
                "taskType": task_type,
                "outputDimensionality": settings.EMBEDDING_DIM,
            }
            for t in texts
        ]
    }
    res = await call_gemini_via_relay(
        f"models/{model_id}:batchEmbedContents",
        settings.GEMINI_API_KEY,
        method="POST",
        json_body=body,
        timeout=15.0,
    )
    if res is not None and res.status_code == 200:
        embs = res.json().get("embeddings") or []
        if isinstance(embs, list) and len(embs) == len(texts):
            vectors = [e.get("values") for e in embs if isinstance(e, dict)]
            if len(vectors) == len(texts) and all(vectors):
                return vectors
    return None


async def _embed_single(text: str, *, task_type: str, cache_key: str) -> list[float]:
    cached = _get_from_cache(cache_key)
    if cached:
        return cached

    if not settings.GEMINI_API_KEY or settings.GEMINI_API_KEY in _PLACEHOLDER_KEYS:
        vec = await _fallback_vector(text)
        _set_in_cache(cache_key, vec)
        return vec

    client = _get_client()
    cfg = genai_types.EmbedContentConfig(
        task_type=task_type,
        output_dimensionality=settings.EMBEDDING_DIM,
    )
    try:
        result = await client.aio.models.embed_content(
            model=settings.GEMINI_EMBEDDING_MODEL,
            contents=text,
            config=cfg,
        )
        vec = result.embeddings[0].values
    except Exception as async_exc:
        if _is_location_blocked(async_exc):
            vec = await _relay_embed_one(text, task_type)
            if vec is None:
                raise async_exc
        else:
            try:
                result = await asyncio.to_thread(
                    client.models.embed_content,
                    model=settings.GEMINI_EMBEDDING_MODEL,
                    contents=text,
                    config=cfg,
                )
                vec = result.embeddings[0].values
            except Exception as sync_exc:
                if _is_location_blocked(sync_exc):
                    vec = await _relay_embed_one(text, task_type)
                    if vec is None:
                        raise sync_exc
                else:
                    raise

    _set_in_cache(cache_key, vec)
    return vec


async def embed_text(text: str) -> list[float]:
    """Embed a single text string using Gemini gemini-embedding-001."""
    return await _embed_single(text, task_type="RETRIEVAL_DOCUMENT", cache_key=text)


async def embed_query(text: str) -> list[float]:
    """Embed a query string (different task_type for better retrieval recall)."""
    return await _embed_single(
        text, task_type="RETRIEVAL_QUERY", cache_key=f"query:{text}"
    )


async def embed_batch(texts: list[str]) -> list[list[float]]:
    """Batch embed multiple texts in parallel (for post-meeting processing)."""
    if not texts:
        return []

    results: list[list[float] | None] = [None] * len(texts)
    uncached_texts: list[str] = []
    uncached_indices: list[int] = []

    for i, t in enumerate(texts):
        cached = _get_from_cache(t)
        if cached:
            results[i] = cached
        else:
            uncached_texts.append(t)
            uncached_indices.append(i)

    if not uncached_texts:
        return [r for r in results if r is not None]

    if not settings.GEMINI_API_KEY or settings.GEMINI_API_KEY in _PLACEHOLDER_KEYS:
        for i, idx in enumerate(uncached_indices):
            vec = await _fallback_vector(uncached_texts[i])
            results[idx] = vec
            _set_in_cache(uncached_texts[i], vec)
        return [r for r in results if r is not None]

    client = _get_client()
    cfg = genai_types.EmbedContentConfig(
        task_type="RETRIEVAL_DOCUMENT",
        output_dimensionality=settings.EMBEDDING_DIM,
    )
    batch_size = 20
    batches = [
        (uncached_texts[i : i + batch_size], uncached_indices[i : i + batch_size])
        for i in range(0, len(uncached_texts), batch_size)
    ]

    async def _process_batch(b_texts: list[str], b_indices: list[int]) -> None:
        vectors: list[list[float]] | None = None
        try:
            res = await client.aio.models.embed_content(
                model=settings.GEMINI_EMBEDDING_MODEL,
                contents=b_texts,
                config=cfg,
            )
            vectors = [emb.values for emb in res.embeddings]
        except Exception as async_exc:
            if _is_location_blocked(async_exc):
                vectors = await _relay_embed_batch(b_texts, "RETRIEVAL_DOCUMENT")
            else:
                try:
                    res = await asyncio.to_thread(
                        client.models.embed_content,
                        model=settings.GEMINI_EMBEDDING_MODEL,
                        contents=b_texts,
                        config=cfg,
                    )
                    vectors = [emb.values for emb in res.embeddings]
                except Exception as sync_exc:
                    if _is_location_blocked(sync_exc):
                        vectors = await _relay_embed_batch(
                            b_texts, "RETRIEVAL_DOCUMENT"
                        )
                    else:
                        logger.warning("[Embeddings] Batch embed failed: {}", sync_exc)

        if vectors and len(vectors) == len(b_indices):
            for j, vec in enumerate(vectors):
                results[b_indices[j]] = vec
                _set_in_cache(b_texts[j], vec)
            return

        for j, idx in enumerate(b_indices):
            try:
                vec = await _fallback_vector(b_texts[j])
                results[idx] = vec
                _set_in_cache(b_texts[j], vec)
            except Exception:
                pass

    await asyncio.gather(*[_process_batch(b_t, b_idx) for b_t, b_idx in batches])
    return results


def chunk_transcript(
    chunks: list[dict], window_size: int = 8, overlap: int = 2
) -> list[dict]:
    """
    Group raw utterance chunks into overlapping 8-12 sentence / ~1-minute segments
    for cohesive Qdrant vector storage.
    """
    if not chunks:
        return []

    segments = []
    step = max(1, window_size - overlap)
    for i in range(0, len(chunks), step):
        window = chunks[i : i + window_size]
        if not window:
            continue

        lines = [
            f"[{c.get('speaker', 'Participant')}]: {c.get('text', '').strip()}"
            for c in window
            if c.get("text", "").strip()
        ]
        if not lines:
            continue

        text_block = "\n".join(lines)
        start_ms = window[0].get("timestamp_ms", 0)
        end_ms = window[-1].get("timestamp_ms", start_ms)
        speakers = list(dict.fromkeys(c.get("speaker", "Participant") for c in window))

        segments.append(
            {
                "text": text_block,
                "speaker": ", ".join(speakers),
                "start_ms": start_ms,
                "end_ms": end_ms,
            }
        )
        if i + window_size >= len(chunks):
            break

    return segments
