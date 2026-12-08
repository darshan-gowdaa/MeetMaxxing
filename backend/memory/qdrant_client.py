"""
Qdrant memory client for MeetMaxxing.

Collection: meetmaxxing_memories
- Single collection, all memory types differentiated by payload `memory_type`
- Payload indexes on: org_id, user_id, meeting_id, memory_type, meeting_date
  for fast metadata filtering without relying solely on vector similarity
"""

import asyncio
import collections
import hashlib
import time
import warnings

warnings.filterwarnings("ignore", category=UserWarning)

from qdrant_client import AsyncQdrantClient
from qdrant_client import models as qmodels

from ..core.config import settings
from .schemas import MemoryFilter, MemoryPoint, MemoryResult

_client: AsyncQdrantClient | None = None
_collection_ensured = False
_client_loop: asyncio.AbstractEventLoop | None = None
_is_fallback: bool = False
_fallback_since: float = 0.0
_FALLBACK_RETRY_SECONDS = 30


async def get_qdrant() -> AsyncQdrantClient:
    global _client, _collection_ensured, _client_loop, _is_fallback, _fallback_since
    loop = asyncio.get_running_loop()
    retry_remote = (
        _is_fallback
        and settings.QDRANT_URL not in [":memory:", "memory", "local"]
        and (time.time() - _fallback_since) >= _FALLBACK_RETRY_SECONDS
    )
    if _client is None or _client_loop is not loop or retry_remote:
        # Async clients are bound to the event loop that created them. When the
        # loop changes (per-test event loops, or a worker thread's own
        # loop), recreate the client instead of reusing a loop-bound one — which
        # would otherwise raise "Event loop is closed".
        _client = None
        _collection_ensured = False
        _is_fallback = False
        _client_loop = loop
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            if settings.QDRANT_URL in [":memory:", "memory"]:
                _client = AsyncQdrantClient(
                    location=":memory:", check_compatibility=False
                )
            elif settings.QDRANT_URL == "local":
                _client = AsyncQdrantClient(
                    path="./qdrant_data", check_compatibility=False
                )
            else:
                _client = AsyncQdrantClient(
                    url=settings.QDRANT_URL,
                    api_key=settings.QDRANT_API_KEY or None,
                    check_compatibility=False,
                    timeout=3.0,
                )

    if not _collection_ensured:
        try:
            await _ensure_collection_internal(_client)
            _collection_ensured = True
            _is_fallback = False
        except Exception as e:
            if settings.QDRANT_URL not in [":memory:", "memory"]:
                from loguru import logger

                logger.warning(
                    "[Qdrant] Remote Qdrant at {} failed ({}); falling back to in-memory store for {}s.",
                    settings.QDRANT_URL,
                    e,
                    _FALLBACK_RETRY_SECONDS,
                )
                _client = AsyncQdrantClient(
                    location=":memory:", check_compatibility=False
                )
                await _ensure_collection_internal(_client)
                _collection_ensured = True
                _is_fallback = True
                _fallback_since = time.time()
            else:
                _collection_ensured = False
                raise

    return _client


async def _ensure_collection_internal(client: AsyncQdrantClient) -> None:
    collection_name = settings.QDRANT_COLLECTION

    existing = await client.get_collections()
    names = [c.name for c in existing.collections]

    if collection_name not in names:
        # Create collection with named dense + sparse vectors for hybrid search
        await client.create_collection(
            collection_name=collection_name,
            vectors_config={
                "dense": qmodels.VectorParams(
                    size=settings.EMBEDDING_DIM,
                    distance=qmodels.Distance.COSINE,
                )
            },
            sparse_vectors_config={"sparse": qmodels.SparseVectorParams()},
            optimizers_config=qmodels.OptimizersConfigDiff(
                indexing_threshold=20_000,
            ),
        )

    # Always (re-)apply payload indexes — idempotent for matching types,
    # needed to migrate existing collections to updated index types (e.g. DATETIME).
    indexed_fields = [
        ("org_id", qmodels.PayloadSchemaType.KEYWORD),
        ("user_id", qmodels.PayloadSchemaType.KEYWORD),
        ("meeting_id", qmodels.PayloadSchemaType.KEYWORD),
        ("memory_type", qmodels.PayloadSchemaType.KEYWORD),
        (
            "meeting_date",
            qmodels.PayloadSchemaType.DATETIME,
        ),  # DATETIME enables range (gte/lte) queries
        ("speaker_id", qmodels.PayloadSchemaType.KEYWORD),
        ("speaker_name", qmodels.PayloadSchemaType.KEYWORD),
        ("topic", qmodels.PayloadSchemaType.KEYWORD),
        ("priority", qmodels.PayloadSchemaType.INTEGER),
    ]
    import warnings

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)

        async def _create_index(f_name, s_type):
            try:
                await client.create_payload_index(
                    collection_name=collection_name,
                    field_name=f_name,
                    field_schema=s_type,
                )
            except Exception:
                pass

        await asyncio.gather(*[_create_index(f, s) for f, s in indexed_fields])
    _collection_ensured = True


async def upsert_memories(points: list[MemoryPoint]) -> None:
    """Batch upsert memory points into Qdrant."""
    valid_points = [
        p for p in points if p is not None and getattr(p, "vector", None) is not None
    ]
    if not valid_points:
        return
    await ensure_collection()
    client = await get_qdrant()

    qdrant_points = []
    for p in valid_points:
        # Generate simple hash-based sparse vector from the text content
        words = p.text.lower().split()
        freq = collections.Counter(words)

        # Deduplicate and sort sparse indices
        sparse_dict = {}
        for w, v in freq.items():
            idx = int(hashlib.md5(w.encode()).hexdigest(), 16) % 1000000
            sparse_dict[idx] = sparse_dict.get(idx, 0) + float(v)

        sorted_items = sorted(sparse_dict.items())
        sparse_indices = [k for k, _ in sorted_items]
        sparse_values = [v for _, v in sorted_items]

        vector_dict = {
            "dense": p.vector,
            "sparse": qmodels.SparseVector(
                indices=sparse_indices, values=sparse_values
            ),
        }

        qdrant_points.append(
            qmodels.PointStruct(
                id=p.id,
                vector=vector_dict,
                payload=p.to_payload(),
            )
        )

    # Batch upsert in chunks of 64 points to avoid payload timeouts
    BATCH_SIZE = 64
    for i in range(0, len(qdrant_points), BATCH_SIZE):
        batch = qdrant_points[i : i + BATCH_SIZE]
        await client.upsert(
            collection_name=settings.QDRANT_COLLECTION,
            points=batch,
            wait=True,
        )


async def search_memories(
    query_vector: list[float],
    memory_filter: MemoryFilter,
    limit: int = 8,
) -> list[MemoryResult]:
    """
    Vector similarity search with mandatory metadata filtering.
    org_id filter is ALWAYS enforced — never cross-contaminate orgs.
    """
    await ensure_collection()
    client = await get_qdrant()

    must_conditions = [
        qmodels.FieldCondition(
            key="org_id",
            match=qmodels.MatchValue(value=memory_filter.org_id),
        )
    ]

    if memory_filter.user_id:
        must_conditions.append(
            qmodels.FieldCondition(
                key="user_id",
                match=qmodels.MatchValue(value=memory_filter.user_id),
            )
        )
    if memory_filter.meeting_id:
        if isinstance(memory_filter.meeting_id, list):
            must_conditions.append(
                qmodels.FieldCondition(
                    key="meeting_id",
                    match=qmodels.MatchAny(any=memory_filter.meeting_id),
                )
            )
        else:
            must_conditions.append(
                qmodels.FieldCondition(
                    key="meeting_id",
                    match=qmodels.MatchValue(value=memory_filter.meeting_id),
                )
            )
    if memory_filter.speaker_id:
        must_conditions.append(
            qmodels.FieldCondition(
                key="speaker_id",
                match=qmodels.MatchValue(value=memory_filter.speaker_id),
            )
        )
    if memory_filter.speaker_name:
        if isinstance(memory_filter.speaker_name, list):
            must_conditions.append(
                qmodels.FieldCondition(
                    key="speaker_name",
                    match=qmodels.MatchAny(any=memory_filter.speaker_name),
                )
            )
        else:
            must_conditions.append(
                qmodels.FieldCondition(
                    key="speaker_name",
                    match=qmodels.MatchValue(value=memory_filter.speaker_name),
                )
            )
    if memory_filter.memory_type:
        must_conditions.append(
            qmodels.FieldCondition(
                key="memory_type",
                match=qmodels.MatchValue(value=memory_filter.memory_type.value),
            )
        )
    if memory_filter.topic:
        must_conditions.append(
            qmodels.FieldCondition(
                key="topic",
                match=qmodels.MatchValue(value=memory_filter.topic),
            )
        )
    if memory_filter.date_from:
        d_from = memory_filter.date_from
        if "T" not in d_from:
            d_from = f"{d_from}T00:00:00Z"
        must_conditions.append(
            qmodels.FieldCondition(
                key="meeting_date",
                range=qmodels.DatetimeRange(gte=d_from),
            )
        )
    if memory_filter.date_to:
        d_to = memory_filter.date_to
        if "T" not in d_to:
            d_to = f"{d_to}T23:59:59Z"
        must_conditions.append(
            qmodels.FieldCondition(
                key="meeting_date",
                range=qmodels.DatetimeRange(lte=d_to),
            )
        )

    # Create a simple sparse vector query using term frequencies
    # Crude hash-based BM25 approximation for hybrid search
    query_str = memory_filter.query_text or memory_filter.topic or "query"
    words = query_str.lower().split()
    freq = collections.Counter(words)
    sparse_dict: dict[int, float] = {}
    for w, v in freq.items():
        idx = int(hashlib.md5(w.encode()).hexdigest(), 16) % 1000000
        sparse_dict[idx] = sparse_dict.get(idx, 0) + float(v)

    sorted_items = sorted(sparse_dict.items())
    sparse_indices = [k for k, _ in sorted_items]
    sparse_values = [v for _, v in sorted_items]

    prefetch_filter = qmodels.Filter(must=must_conditions) if must_conditions else None

    prefetch = [
        qmodels.Prefetch(
            query=query_vector,
            using="dense",
            limit=limit,
            filter=prefetch_filter,
        ),
        qmodels.Prefetch(
            query=qmodels.SparseVector(indices=sparse_indices, values=sparse_values),
            using="sparse",
            limit=limit,
            filter=prefetch_filter,
        ),
    ]

    results = await client.query_points(
        collection_name=settings.QDRANT_COLLECTION,
        prefetch=prefetch,
        query=qmodels.FusionQuery(fusion=qmodels.Fusion.RRF),
        query_filter=qmodels.Filter(must=must_conditions),
        limit=limit,
        with_payload=True,
    )

    return [
        MemoryResult(
            id=str(r.id),
            score=r.score,
            text=r.payload.get("text", ""),
            meeting_id=r.payload.get("meeting_id", ""),
            meeting_date=r.payload.get("meeting_date", ""),
            speaker_name=r.payload.get("speaker_name", ""),
            memory_type=r.payload.get("memory_type", ""),
            topic=r.payload.get("topic", ""),
        )
        for r in results.points
    ]


async def delete_meeting_memories(meeting_id: str, org_id: str) -> None:
    """Remove all memory points for a given meeting (e.g., if meeting deleted)."""
    client = await get_qdrant()
    await client.delete(
        collection_name=settings.QDRANT_COLLECTION,
        points_selector=qmodels.FilterSelector(
            filter=qmodels.Filter(
                must=[
                    qmodels.FieldCondition(
                        key="meeting_id",
                        match=qmodels.MatchValue(value=meeting_id),
                    ),
                    qmodels.FieldCondition(
                        key="org_id",
                        match=qmodels.MatchValue(value=org_id),
                    ),
                ]
            )
        ),
    )


async def ensure_collection(force: bool = False) -> None:
    global _collection_ensured
    if _collection_ensured and not force:
        return
    client = await get_qdrant()
    await _ensure_collection_internal(client)
    _collection_ensured = True
