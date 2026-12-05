"""Phase 1 + 5 tests: the public-api ``request-scrape`` route lifecycle.

The dispatch lock (Phase 5) is acquired **before** the ``property_reports``
upsert that clears ``raw_scraped_data``, so two concurrent requests cannot
both wipe a stored scrape and only then race for one dispatch. The upsert
itself (Phase 1) resets the run cycle: every stage-timing column except
``queued_at`` is nulled so a re-request cannot inherit the previous run's
timings. These tests call the route function directly with a mocked
DB/Redis/Celery; the slowapi limiter is disabled for the duration.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from starlette.requests import Request

from app.core.rate_limit import limiter
from app.routers.properties import request_property_scrape


@pytest.fixture(autouse=True)
def _disable_rate_limiter(monkeypatch):
    """Call the route directly; skip the per-IP Redis limit check."""
    monkeypatch.setattr(limiter, "enabled", False)


def _make_request() -> Request:
    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "POST",
        "path": "/api/properties/x/request-scrape",
        "raw_path": b"/api/properties/x/request-scrape",
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 54321),
        "server": ("testserver", 80),
        "scheme": "http",
        "root_path": "",
    }
    return Request(scope)


PROPERTY_ROW = {
    "id": "11111111-1111-1111-1111-111111111111",
    "gnaf_pid": "GAVIC411711364",
    "address_string": "1 Smith St, Melbourne VIC 3000",
    "state": "VIC",
    "lga_id": 42,
    "latitude": -37.8136,
    "longitude": 144.9631,
}


def _make_db(*fetchrow_results):
    db = MagicMock()
    db.fetchrow = AsyncMock(side_effect=list(fetchrow_results))
    db.fetchval = AsyncMock(return_value=uuid4())
    db.execute = AsyncMock()
    return db


async def _call(db, *, acquire_result=True):
    """Invoke the route with the standard patch set; return (result, mocks)."""
    property_id = UUID(PROPERTY_ROW["id"])
    with (
        patch("app.routers.properties.verify_turnstile", new=AsyncMock()),
        patch(
            "app.routers.properties.get_or_create_anon_id",
            new=AsyncMock(return_value="anon-1"),
        ),
        patch(
            "app.routers.properties.acquire_dispatch_lock",
            new=AsyncMock(return_value=acquire_result),
        ) as mock_acquire,
        patch(
            "app.routers.properties.release_dispatch_lock", new=AsyncMock()
        ) as mock_release,
        patch("app.routers.properties.celery_app.send_task") as mock_send,
    ):
        result = await request_property_scrape(
            request=_make_request(),
            response=MagicMock(),
            property_id=property_id,
            current_user=None,
            db=db,
        )
    return result, {
        "acquire": mock_acquire,
        "release": mock_release,
        "send": mock_send,
    }


class TestLockContention:
    async def test_lock_not_acquired_returns_existing_status_without_dispatch(self):
        """A concurrent request sees the in-flight report and must not touch
        the upsert (which would null ``raw_scraped_data``) or dispatch."""
        current = {"id": uuid4(), "status": "PROCESSING"}
        # fetchrow #1: no existing report yet; #2: property row;
        # #3: LGA name; #4 (contention path): the in-flight report.
        db = _make_db(
            None,
            PROPERTY_ROW,
            {"name": "Melbourne"},
            current,
        )

        result, mocks = await _call(db, acquire_result=False)

        assert result["status"] == "processing"
        assert result["report_status"] == "PROCESSING"
        assert result["report_id"] == str(current["id"])
        mocks["send"].assert_not_called()
        # The loser of the lock race must not release the winner's lock.
        mocks["release"].assert_not_called()
        # Only the reads above ran — no upsert, no timing-column wipe.
        db.fetchval.assert_not_called()


class TestBrokerFailure:
    async def test_broker_failure_releases_the_held_lock(self):
        """The try/except around send_task must release the lock, otherwise a
        broker blip blocks the property for the full 15-minute TTL."""
        db = _make_db(None, PROPERTY_ROW, {"name": "Melbourne"})
        property_id = UUID(PROPERTY_ROW["id"])

        with (
            patch("app.routers.properties.verify_turnstile", new=AsyncMock()),
            patch(
                "app.routers.properties.get_or_create_anon_id",
                new=AsyncMock(return_value="anon-1"),
            ),
            patch(
                "app.routers.properties.acquire_dispatch_lock",
                new=AsyncMock(return_value=True),
            ) as mock_acquire,
            patch(
                "app.routers.properties.release_dispatch_lock", new=AsyncMock()
            ) as mock_release,
            patch(
                "app.routers.properties.celery_app.send_task",
                side_effect=ConnectionError("broker down"),
            ),
        ):
            with pytest.raises(ConnectionError):
                await request_property_scrape(
                    request=_make_request(),
                    response=MagicMock(),
                    property_id=property_id,
                    current_user=None,
                    db=db,
                )

        # Released with the exact task ID the lock was acquired with.
        lock_task_id = mock_acquire.await_args.args[1]
        mock_release.assert_awaited_once_with(str(property_id), lock_task_id)


class TestHappyPath:
    async def test_dispatch_uses_lock_task_id_and_queues(self):
        db = _make_db(None, PROPERTY_ROW, {"name": "Melbourne"})

        result, mocks = await _call(db, acquire_result=True)

        assert result["status"] == "queued"
        lock_task_id = mocks["acquire"].await_args.args[1]
        # The same pre-generated ID is the lock value and the Celery task ID,
        # so the worker can release exactly this run's lock.
        mocks["send"].assert_called_once()
        assert mocks["send"].call_args.kwargs["task_id"] == lock_task_id
        # Success path does not release early; the worker releases on
        # completion (see scraper-worker test_task_idempotency.py).
        mocks["release"].assert_not_called()


class TestUpsertCycleReset:
    """Phase 1: a re-request starts a new ingestion cycle.

    The upsert must null every stage-timing column except ``queued_at``
    (which is re-stamped) and clear the previous run's derived data; a
    leftover ``scrape_finished_at`` would make the baseline query compute a
    negative stage duration.
    """

    async def test_upsert_resets_timing_columns_and_derived_data(self):
        db = _make_db(None, PROPERTY_ROW, {"name": "Melbourne"})
        property_id = UUID(PROPERTY_ROW["id"])

        with (
            patch("app.routers.properties.verify_turnstile", new=AsyncMock()),
            patch(
                "app.routers.properties.get_or_create_anon_id",
                new=AsyncMock(return_value="anon-1"),
            ),
            patch(
                "app.routers.properties.acquire_dispatch_lock",
                new=AsyncMock(return_value=True),
            ),
            patch("app.routers.properties.release_dispatch_lock", new=AsyncMock()),
            patch("app.routers.properties.celery_app.send_task"),
        ):
            await request_property_scrape(
                request=_make_request(),
                response=MagicMock(),
                property_id=property_id,
                current_user=None,
                db=db,
            )

        db.fetchval.assert_awaited_once()
        sql = db.fetchval.await_args.args[0]
        # Four timing columns are nulled; queued_at is re-stamped, not nulled.
        for column in (
            "scrape_started_at",
            "scrape_finished_at",
            "llm_started_at",
            "llm_finished_at",
        ):
            assert f"{column} = NULL" in sql, f"upsert must reset {column}"
        assert "queued_at = NOW()" in sql
        assert "scrape_started_at = NOW()" not in sql
        # Derived data from the previous run is cleared with the cycle.
        assert "raw_scraped_data = NULL" in sql
        assert "llm_parsed_insights = NULL" in sql
        assert "overall_confidence = NULL" in sql
        assert "error_message = NULL" in sql


class TestAcquireFailsOpen:
    async def test_redis_error_proceeds_without_lock(self):
        """Celery needs Redis to dispatch anyway; refusing to serve on a lock
        outage would be worse than a best-effort duplicate guard."""
        from app.services import dispatch_lock

        mock_redis = MagicMock()
        mock_redis.set.side_effect = ConnectionError("redis down")
        with patch.object(dispatch_lock, "get_redis", return_value=mock_redis):
            acquired = await dispatch_lock.acquire_dispatch_lock("prop-1", "task-1")

        assert acquired is True