import json
import time

import redis.asyncio as aioredis

from .config import settings

_pool: aioredis.ConnectionPool | None = None
_redis_instance: aioredis.Redis | None = None
_memory_store: dict[str, list[str]] = {}
_is_fallback: bool = False
_fallback_since: float = 0.0

TRANSCRIPT_TTL = 60 * 60 * 8  # 8 hours
# Retry a real Redis connection this long after a failed ping, instead of
# latching onto the in-memory fallback for the whole process lifetime.
_FALLBACK_RETRY_SECONDS = 30


def is_memory_fallback() -> bool:
    """Return True when transcript storage currently relies on in-process MemoryRedis."""
    return bool(_is_fallback or settings.REDIS_URL in ["memory", "local", ""])


class MemoryRedis:
    """In-process fallback when Redis is unavailable."""

    async def get(self, key: str) -> str | None:
        val = _memory_store.get(key)
        if isinstance(val, list):
            return val[0] if val else None
        return val

    async def set(self, key: str, value: str, ex: int | None = None) -> bool:
        _memory_store[key] = value
        return True

    async def rpush(self, key: str, value: str) -> int:
        if key not in _memory_store or not isinstance(_memory_store[key], list):
            _memory_store[key] = []
        _memory_store[key].append(value)
        return len(_memory_store[key])

    async def rpop(self, key: str) -> str | None:
        if (
            key in _memory_store
            and isinstance(_memory_store[key], list)
            and _memory_store[key]
        ):
            return _memory_store[key].pop()
        return None

    async def lrange(self, key: str, start: int, end: int) -> list[str]:
        items = _memory_store.get(key, [])
        if not isinstance(items, list):
            return []
        return items[start:] if end == -1 else items[start : end + 1]

    async def expire(self, key: str, ttl: int) -> bool:
        return True  # TTL not tracked in memory fallback

    async def delete(self, key: str) -> int:
        return 1 if _memory_store.pop(key, None) is not None else 0


def _get_pool() -> aioredis.ConnectionPool:
    global _pool
    if _pool is None:
        _pool = aioredis.ConnectionPool.from_url(
            settings.REDIS_URL,
            password=settings.REDIS_PASSWORD or None,
            decode_responses=True,
            max_connections=20,
            socket_connect_timeout=1.0,
        )
    return _pool


async def _get_redis() -> aioredis.Redis | MemoryRedis:
    """Return a Redis client, falling back to MemoryRedis on connection failure."""
    global _is_fallback, _fallback_since, _redis_instance
    if settings.REDIS_URL in ["memory", "local", ""]:
        return MemoryRedis()
    if _is_fallback and (time.time() - _fallback_since) < _FALLBACK_RETRY_SECONDS:
        return MemoryRedis()
    if _redis_instance is not None and not _is_fallback:
        return _redis_instance
    try:
        r = aioredis.Redis(connection_pool=_get_pool())
        await r.ping()
        _is_fallback = False
        _redis_instance = r
        return r
    except Exception:
        _is_fallback = True
        _fallback_since = time.time()
        _redis_instance = None
        return MemoryRedis()


def _key_prefix(org_id: str | None) -> str:
    """Return optional org-namespace prefix for tenant isolation in Redis."""
    return f"{org_id}:" if org_id else ""


async def set_meeting_alias(id1: str, id2: str, org_id: str | None = None) -> None:
    """Link UUID meeting ID and Google Meet code alias in Redis."""
    if not id1 or not id2 or id1 == id2:
        return
    r = await _get_redis()
    prefix = _key_prefix(org_id)
    await r.set(f"meeting_alias:{prefix}{id1}", id2, ex=TRANSCRIPT_TTL)
    await r.set(f"meeting_alias:{prefix}{id2}", id1, ex=TRANSCRIPT_TTL)


async def clear_meeting_alias(
    id1: str, id2: str = "", org_id: str | None = None
) -> None:
    """Remove Redis meeting alias and stale code transcript buffer so rejoined rooms start clean."""
    r = await _get_redis()
    prefix = _key_prefix(org_id)
    for mid in (id1, id2):
        if not mid:
            continue
        alias_key = f"meeting_alias:{prefix}{mid}"
        existing_alias = await r.get(alias_key)
        await r.delete(alias_key)
        if existing_alias:
            await r.delete(f"meeting_alias:{prefix}{existing_alias}")
    # Also drop bare code-keyed transcript buffer when explicitly clearing a meet code
    if id1 and "-" in id1 and len(id1) < 32:
        await r.delete(f"transcript:{prefix}{id1}")
    if id2 and "-" in id2 and len(id2) < 32:
        await r.delete(f"transcript:{prefix}{id2}")


async def append_transcript_chunk(
    meeting_id: str, chunk: dict, org_id: str | None = None
) -> None:
    """Append a serialized transcript chunk to the live meeting Redis list with deduplication."""
    r = await _get_redis()
    prefix = _key_prefix(org_id)
    key = f"transcript:{prefix}{meeting_id}"
    chunk_json = json.dumps(chunk)

    last_raw = await r.lrange(key, -1, -1)
    if last_raw:
        try:
            last_item = json.loads(last_raw[0])
            same_utt = bool(
                chunk.get("utterance_id")
                and last_item.get("utterance_id") == chunk.get("utterance_id")
            )
            if same_utt or last_item.get("speaker") == chunk.get("speaker"):
                last_text = last_item.get("text", "").strip()
                new_text = chunk.get("text", "").strip()
                if not same_utt and (
                    last_text == new_text or last_text.startswith(new_text)
                ):
                    return
                if same_utt and last_text == new_text:
                    return
                if (
                    same_utt
                    or new_text.startswith(last_text)
                    or (
                        len(new_text) > len(last_text)
                        and new_text[:15] == last_text[:15]
                    )
                ):
                    # Strictly replace only the immediate last element
                    if isinstance(r, MemoryRedis):
                        if _memory_store.get(key):
                            _memory_store[key][-1] = chunk_json
                    else:
                        pipe = r.pipeline(transaction=True)
                        pipe.rpop(key)
                        pipe.rpush(key, chunk_json)
                        pipe.expire(key, TRANSCRIPT_TTL)
                        await pipe.execute()
                    await r.expire(key, TRANSCRIPT_TTL)

                    alias = await r.get(f"meeting_alias:{prefix}{meeting_id}")
                    if alias:
                        alias_key = f"transcript:{prefix}{alias}"
                        if isinstance(r, MemoryRedis):
                            if _memory_store.get(alias_key):
                                _memory_store[alias_key][-1] = chunk_json
                        else:
                            pipe = r.pipeline(transaction=True)
                            pipe.rpop(alias_key)
                            pipe.rpush(alias_key, chunk_json)
                            pipe.expire(alias_key, TRANSCRIPT_TTL)
                            await pipe.execute()
                    return
        except Exception:
            pass

    await r.rpush(key, chunk_json)
    await r.expire(key, TRANSCRIPT_TTL)

    # Mirror to alias key if one exists
    alias = await r.get(f"meeting_alias:{prefix}{meeting_id}")
    if alias:
        await r.rpush(f"transcript:{prefix}{alias}", chunk_json)
        await r.expire(f"transcript:{prefix}{alias}", TRANSCRIPT_TTL)


async def get_transcript_window(
    meeting_id: str, last_n: int = 50, org_id: str | None = None
) -> list[dict]:
    """Fetch last N transcript chunks for the rolling window."""
    r = await _get_redis()
    prefix = _key_prefix(org_id)
    key = f"transcript:{prefix}{meeting_id}"
    raw = await r.lrange(key, -last_n, -1)
    if not raw:
        alias = await r.get(f"meeting_alias:{prefix}{meeting_id}")
        if alias:
            raw = await r.lrange(f"transcript:{prefix}{alias}", -last_n, -1)
    return [json.loads(item) for item in raw]


async def get_full_transcript(meeting_id: str, org_id: str | None = None) -> list[dict]:
    """Fetch entire transcript from Redis (used at meeting end)."""
    r = await _get_redis()
    prefix = _key_prefix(org_id)
    key = f"transcript:{prefix}{meeting_id}"
    raw = await r.lrange(key, 0, -1)
    if not raw:
        alias = await r.get(f"meeting_alias:{prefix}{meeting_id}")
        if alias:
            raw = await r.lrange(f"transcript:{prefix}{alias}", 0, -1)
    return [json.loads(item) for item in raw]


async def store_pending_oauth_grant(
    grant_id: str, payload: dict, ttl: int = 180
) -> None:
    """Store short-lived single-use OAuth token payload pending authenticated finalization."""
    r = await _get_redis()
    await r.set(f"oauth_grant:{grant_id}", json.dumps(payload), ex=ttl)


async def consume_pending_oauth_grant(grant_id: str) -> dict | None:
    """Atomically fetch and delete a pending OAuth grant if present."""
    if not grant_id:
        return None
    r = await _get_redis()
    key = f"oauth_grant:{grant_id}"
    raw = await r.get(key)
    if not raw:
        return None
    await r.delete(key)
    try:
        return json.loads(raw)
    except Exception:
        return None
