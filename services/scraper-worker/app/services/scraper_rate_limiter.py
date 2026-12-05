"""Redis token bucket rate limiter for scraper HTTP requests.

Buckets are **per outbound host**: hammering one council portal must not
starve VicPlan or ABS, and a single global bucket serialises every adapter in
the scrape. Each host still gets the conservative 20 RPM ceiling that was
previously applied to all traffic combined — the win is concurrency across
hosts, not a higher rate.

Shared across worker processes via Redis. Uses WATCH/MULTI for optimistic
locking, matching the LLM worker's rate limiter.
"""

from __future__ import annotations

import logging
import time

import redis as redis_lib

from app.config import settings

logger = logging.getLogger(__name__)

redis_client = redis_lib.from_url(settings.REDIS_URL, decode_responses=True)

WINDOW_SECONDS = 60

# Host used for calls that do not name a target (and for the "default" entry in
# SCRAPER_HOST_RPM).
DEFAULT_HOST = "default"


def rpm_for_host(host: str) -> int:
    """Return the configured requests/minute for ``host``.

    Resolution order: exact host entry → the ``"default"`` entry →
    ``SCRAPER_MAX_RPM``. Never returns less than 1.
    """
    per_host = settings.SCRAPER_HOST_RPM or {}
    rpm = per_host.get(host)
    if rpm is None:
        rpm = per_host.get(DEFAULT_HOST)
    if rpm is None:
        rpm = settings.SCRAPER_MAX_RPM
    return max(1, int(rpm))


def _keys(host: str) -> tuple[str, str]:
    bucket = host or DEFAULT_HOST
    return (
        f"scraper:rate_limit:{bucket}:tokens",
        f"scraper:rate_limit:{bucket}:last_refill",
    )


def wait_for_token(host: str = DEFAULT_HOST) -> None:
    """Block until a rate-limit token for ``host`` is available.

    Safe to call from multiple Celery worker processes simultaneously. Hosts
    have independent buckets, so a saturated bucket for host A never delays a
    request to host B.
    """
    max_rpm = rpm_for_host(host)
    token_key, last_refill_key = _keys(host)

    while True:
        with redis_client.pipeline() as pipe:
            try:
                pipe.watch(token_key, last_refill_key)

                tokens = int(pipe.get(token_key) or max_rpm)
                last_refill = float(pipe.get(last_refill_key) or time.time())
                now = time.time()
                elapsed = now - last_refill

                token_interval = WINDOW_SECONDS / max_rpm
                tokens_to_add = int(elapsed / token_interval)

                if tokens_to_add > 0:
                    tokens = min(max_rpm, tokens + tokens_to_add)
                    last_refill = now

                if tokens > 0:
                    pipe.multi()
                    pipe.set(token_key, tokens - 1)
                    pipe.set(last_refill_key, last_refill)
                    pipe.execute()
                    logger.debug(
                        "Scraper rate token acquired for host=%s (%d remaining)",
                        host,
                        tokens - 1,
                    )
                    return
                else:
                    sleep_secs = token_interval - (elapsed % token_interval)
                    sleep_secs = max(0.5, sleep_secs)
                    logger.debug(
                        "No scraper tokens for host=%s, sleeping %.1fs", host, sleep_secs
                    )
                    time.sleep(sleep_secs)

            except redis_lib.WatchError:
                continue
