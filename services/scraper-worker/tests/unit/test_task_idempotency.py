"""Phase 5 tests: dispatch idempotency on the scraper-worker side.

Covers the worker half of the one-scrape-per-property-cycle guarantee:

- a retry with a stored scrape dispatches the LLM parse without re-running
  adapters;
- the dispatch lock is released on completion and on final failure, but
  never on an intermediate retry (a retry is the same run).
"""

from __future__ import annotations

from contextlib import ExitStack, contextmanager
from unittest.mock import MagicMock, patch

import pytest

from app.tasks import scrape_property


def _run_task(retries: int, **overrides) -> dict:
    """Call ``scrape_property.run`` with a synthetic retry count.

    ``.run()`` does not push a request context, so the task reads its lazily
    created ``_default_request``. Setting ``retries``/``id`` on it is how a
    unit test simulates a redelivered task.
    """
    kwargs = dict(
        property_id="prop-001",
        gnaf_pid="GAVIC411711364",
        address_string="1 Smith St, Melbourne VIC 3000",
        latitude=-37.8136,
        longitude=144.9631,
        lga_name="Melbourne",
        state="VIC",
    )
    kwargs.update(overrides)

    request = scrape_property._get_request()
    request.retries = retries
    request.id = f"task-{retries}"
    try:
        return scrape_property.run(**kwargs)
    finally:
        request.retries = 0
        request.id = None


# The task imports these lazily inside the function body, so patching the
# source module attributes is what the task actually sees.
_COMMON_PATCHES = [
    patch("app.services.db.acquire_db_connection"),
    patch("app.services.db.release_db_connection"),
    patch("app.services.db.get_council_config", return_value=None),
    patch("app.services.db.mark_report_processing", return_value="report-id-123"),
    patch("app.services.db.mark_report_failed"),
    patch("app.services.db.get_report_scrape_state", return_value=(None, False)),
    patch("app.services.dispatch_lock.release_dispatch_lock"),
    patch("app.celery_app.celery_app.send_task"),
    patch("app.adapters.runner.run_adapters_parallel", return_value=[]),
    patch("app.adapters.runner.merge_adapter_results", return_value={}),
    patch("app.tasks.enrich_property_with_schools", return_value=None),
    patch("app.utils.pii.strip_pii_from_scraped_data", side_effect=lambda d: d),
    patch("app.services.minio_client.store_raw_scrape", return_value="key.json"),
    patch("app.services.db.save_scrape_results"),
]


@contextmanager
def _enter(patches):
    """Enter every patch, yielding a dict of mocks keyed by target name."""
    with ExitStack() as stack:
        yield {p.attribute: stack.enter_context(p) for p in patches}


class TestRetryReusesStoredScrape:
    def test_retry_with_existing_raw_data_skips_adapters(self):
        with _enter(_COMMON_PATCHES) as m:
            m["get_report_scrape_state"].return_value = ("rep-9", True)

            result = _run_task(retries=1)

        assert result == {
            "property_id": "prop-001",
            "report_id": "rep-9",
            "status": "PROCESSING",
            "reused_scrape": True,
        }
        # No re-scrape: the stored data is reused as is.
        m["mark_report_processing"].assert_not_called()
        m["run_adapters_parallel"].assert_not_called()
        # The LLM parse is dispatched against the existing report.
        m["send_task"].assert_called_once_with(
            "app.tasks.parse_with_llm",
            kwargs={
                "property_id": "prop-001",
                "property_report_id": "rep-9",
                "address_string": "1 Smith St, Melbourne VIC 3000",
            },
            queue="llm_processing_queue",
        )
        # The run finished, so its lock is released.
        m["release_dispatch_lock"].assert_called_once_with("prop-001", "task-1")


class TestLockReleaseSemantics:
    def test_lock_released_on_completion(self):
        with _enter(_COMMON_PATCHES) as m:
            _run_task(retries=0)

        m["release_dispatch_lock"].assert_called_once_with("prop-001", "task-0")

    def test_lock_not_released_on_intermediate_retry(self):
        """A mid-run failure keeps the lock: the retry is still the same run,
        and releasing would let a concurrent user request start a duplicate
        scrape (and wipe the stored data) while the retry is in flight."""
        with _enter(_COMMON_PATCHES) as m:
            m["mark_report_processing"].side_effect = RuntimeError("DB down")

            with pytest.raises(Exception):
                # self.retry() has no broker in unit tests; whatever it
                # raises (Retry or a connection error) proves the task bailed.
                _run_task(retries=0)

        m["release_dispatch_lock"].assert_not_called()
        m["mark_report_failed"].assert_not_called()

    def test_lock_released_on_final_failure(self):
        with _enter(_COMMON_PATCHES) as m:
            m["mark_report_processing"].side_effect = RuntimeError("DB down")

            with pytest.raises(Exception):
                _run_task(retries=3)  # >= max_retries (3)

        m["mark_report_failed"].assert_called_once()
        m["release_dispatch_lock"].assert_called_once_with("prop-001", "task-3")


class TestDispatchLockModule:
    """The worker-side release helper must never raise into the task."""

    def test_release_swallows_redis_errors(self):
        from app.services import dispatch_lock

        mock_redis = MagicMock()
        mock_redis.eval.side_effect = ConnectionError("redis down")
        with patch.object(dispatch_lock, "redis_client", mock_redis):
            # Must not raise: a Redis outage must not fail a completed scrape.
            dispatch_lock.release_dispatch_lock("prop-001", "task-1")

        mock_redis.eval.assert_called_once()

    def test_release_skipped_without_task_id(self):
        from app.services import dispatch_lock

        mock_redis = MagicMock()
        with patch.object(dispatch_lock, "redis_client", mock_redis):
            dispatch_lock.release_dispatch_lock("prop-001", None)

        mock_redis.eval.assert_not_called()