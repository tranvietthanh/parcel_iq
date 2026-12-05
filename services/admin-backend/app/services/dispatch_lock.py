"""Redis-backed per-property dispatch lock.

Guarantees one in-flight scrape per property per cycle. The lock is acquired by
the public API **before** the ``property_reports`` upsert that clears
``raw_scraped_data``, so two concurrent requests cannot both wipe a stored
scrape and only then race for a single dispatch.

The lock value is the Celery task ID. Release is compare-and-delete, so a late
release from an older task cannot delete a newer run's lock.
"""

from __future__ import annotations

import logging

import redis.asyncio as redis

from app.config import settings

logger = logging.getLogger(__name__)

# The lock must outlive the worst-case scrape (adapters + retries). The DLQ
# threshold is 20 minutes, so 15 minutes is a conservative upper bound; the TTL
# only matters if a worker dies and never releases.
DISPATCH_LOCK_TTL_SECONDS = 900

_RELEASE_SCRIPT = """
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
else
    return 0
end
"""

_client: redis.Redis | None = None


def get_redis() -> redis.Redis:
    """Return the process-local async Redis client (created lazily)."""
    global _client
    if _client is None:
        _client = redis.from_url(settings.REDIS_URL, decode_responses=True)
    return _client


def _lock_key(property_id: str) -> str:
    return f"scrape:lock:{property_id}"


async def acquire_dispatch_lock(property_id: str, task_id: str) -> bool:
    """Try to take the dispatch lock for ``property_id``.

    Returns ``True`` when acquired. Fails open on a Redis error: Celery also
    needs Redis to dispatch, so a broken Redis would fail the request anyway,
    and refusing to serve would be worse than a best-effort duplicate guard.
    """
    try:
        acquired = await get_redis().set(
            _lock_key(property_id),
            task_id,
            nx=True,
            ex=DISPATCH_LOCK_TTL_SECONDS,
        )
        return bool(acquired)
    except Exception:
        logger.exception(
            "Dispatch lock unavailable for property %s — proceeding without it",
            property_id,
        )
        return True


async def release_dispatch_lock(property_id: str, task_id: str) -> None:
    """Release the lock only if this task still owns it."""
    try:
        await get_redis().eval(_RELEASE_SCRIPT, 1, _lock_key(property_id), task_id)
    except Exception:
        logger.exception(
            "Could not release dispatch lock for property %s", property_id
        )
