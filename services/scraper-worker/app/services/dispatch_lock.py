"""Redis helpers for the scraper worker's per-property dispatch lock.

The public API acquires ``scrape:lock:{property_id}`` with the Celery task ID
as its value. The worker releases that same lock when the scrape finishes (or
finally fails), and never on a retry — a retry is still the same run and must
keep excluding new user requests.
"""

from __future__ import annotations

import logging

import redis as redis_lib

from app.config import settings

logger = logging.getLogger(__name__)

redis_client = redis_lib.from_url(settings.REDIS_URL, decode_responses=True)

# Compare-and-delete: only the owner (matching task ID) may release the lock.
_RELEASE_SCRIPT = """
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
else
    return 0
end
"""


def _lock_key(property_id: str) -> str:
    return f"scrape:lock:{property_id}"


def release_dispatch_lock(property_id: str, task_id: str | None) -> None:
    """Release the dispatch lock if ``task_id`` still owns it.

    Never raises: a Redis outage must not turn a completed scrape into a
    failed task. The TTL eventually frees the lock.
    """
    if not task_id:
        return
    try:
        redis_client.eval(_RELEASE_SCRIPT, 1, _lock_key(property_id), str(task_id))
    except Exception:
        logger.exception("Could not release dispatch lock for property %s", property_id)
