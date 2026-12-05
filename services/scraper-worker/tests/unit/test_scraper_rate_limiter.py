"""Tests for the per-host scraper rate limiter.

The important property is *independence*: exhausting host A must not block
host B. The old limiter used a single global bucket, so one slow portal
serialised every adapter in the scrape.
"""

from __future__ import annotations

import pytest

from app.config import settings
from app.services import scraper_rate_limiter as limiter


class _FakePipeline:
    """Minimal in-memory stand-in for a redis-py WATCH/MULTI pipeline."""

    def __init__(self, store: dict):
        self._store = store
        self._pending: list[tuple[str, object]] = []

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def watch(self, *keys):  # noqa: ARG002 - signature parity with redis-py
        return None

    def get(self, key):
        return self._store.get(key)

    def multi(self):
        return None

    def set(self, key, value):
        self._pending.append((key, value))

    def execute(self):
        for key, value in self._pending:
            self._store[key] = value
        self._pending = []
        return []


class _FakeRedis:
    def __init__(self):
        self.store: dict = {}

    def pipeline(self):
        return _FakePipeline(self.store)


@pytest.fixture()
def fake_redis(monkeypatch):
    fake = _FakeRedis()
    monkeypatch.setattr(limiter, "redis_client", fake)
    return fake


@pytest.fixture()
def one_rpm(monkeypatch):
    monkeypatch.setattr(settings, "SCRAPER_HOST_RPM", {"default": 1, "a": 1, "b": 1})
    monkeypatch.setattr(settings, "SCRAPER_MAX_RPM", 1)


def test_hosts_have_independent_buckets(fake_redis, one_rpm, monkeypatch):
    """Exhausting host A leaves host B's bucket untouched and immediately usable."""
    # If the limiter tried to sleep, the test would hang — fail loudly instead.
    monkeypatch.setattr(
        limiter.time,
        "sleep",
        lambda secs: pytest.fail(f"limiter slept {secs}s; host B should be free"),
    )

    limiter.wait_for_token("a")
    assert fake_redis.store["scraper:rate_limit:a:tokens"] == 0
    assert "scraper:rate_limit:b:tokens" not in fake_redis.store

    # Host B still has its own full bucket, so this returns without sleeping.
    limiter.wait_for_token("b")
    assert fake_redis.store["scraper:rate_limit:b:tokens"] == 0


def test_bucket_keys_are_per_host():
    assert limiter._keys("vicplan.example") == (
        "scraper:rate_limit:vicplan.example:tokens",
        "scraper:rate_limit:vicplan.example:last_refill",
    )


def test_unlisted_host_falls_back_to_default_entry(monkeypatch):
    monkeypatch.setattr(settings, "SCRAPER_HOST_RPM", {"default": 12})
    monkeypatch.setattr(settings, "SCRAPER_MAX_RPM", 20)
    assert limiter.rpm_for_host("unlisted.example") == 12


def test_unlisted_host_falls_back_to_max_rpm_without_default(monkeypatch):
    monkeypatch.setattr(settings, "SCRAPER_HOST_RPM", {})
    monkeypatch.setattr(settings, "SCRAPER_MAX_RPM", 20)
    assert limiter.rpm_for_host("unlisted.example") == 20


def test_explicit_host_entry_wins(monkeypatch):
    monkeypatch.setattr(settings, "SCRAPER_HOST_RPM", {"default": 20, "slow.example": 5})
    assert limiter.rpm_for_host("slow.example") == 5


def test_no_host_exceeds_twenty_rpm_by_default():
    """Guard rail: the shipped default config must not raise any host's rate."""
    assert settings.SCRAPER_HOST_RPM.get("default") == 20
    for host, rpm in settings.SCRAPER_HOST_RPM.items():
        assert rpm <= settings.SCRAPER_MAX_RPM, (
            f"{host} is configured above the compliance ceiling "
            f"({rpm} > {settings.SCRAPER_MAX_RPM})"
        )
