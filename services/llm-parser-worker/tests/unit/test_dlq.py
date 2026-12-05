"""Phase 5 tests: DLQ threshold and state-refresh backpressure.

Covers:

- ``check_dlq`` uses the 20-minute stuck threshold in **both** queries (the
  retry select and the mark-exhausted update), so a report updated 15 minutes
  ago is left alone while one at 25 minutes is retried or failed;
- ``trigger_state_refresh`` pauses when an ingestion queue exceeds
  ``REFRESH_MAX_QUEUE_DEPTH`` and resumes once it drains, dispatching in
  ``STATE_REFRESH_BATCH_SIZE`` windows.
"""

from __future__ import annotations

import re
from unittest.mock import MagicMock, patch

from app.tasks import (
    DLQ_STUCK_AFTER,
    MAX_DLQ_RETRIES,
    STATE_REFRESH_BATCH_SIZE,
    check_dlq,
    trigger_state_refresh,
)


def _interval_minutes(interval: str) -> float:
    """Parse a Postgres interval literal like ``'20 minutes'`` into minutes."""
    match = re.match(r"(\d+)\s*minutes?", interval)
    assert match, f"unexpected interval literal: {interval!r}"
    return float(match.group(1))


class FakeCursor:
    """Minimal cursor that emulates the DLQ/refresh queries' filtering.

    ``reports`` is a list of dicts with ``age_minutes`` and ``retry_count``;
    the SELECT applies the same predicate as the production SQL
    (``updated_at < NOW() - %s::interval AND retry_count < %s``), so the test
    exercises the threshold value the task actually passes.
    """

    def __init__(self, state: dict):
        self._state = state
        self._rows: list[dict] = []
        self.rowcount = 0
        self.itersize = 0
        self.executed: list[tuple[str, tuple]] = []

    # context manager
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    # iteration for the named state-refresh cursor
    def __iter__(self):
        return iter(self._rows)

    def execute(self, sql: str, params=None):
        params = tuple(params or ())
        norm = " ".join(sql.split())
        self.executed.append((norm, params))
        self._state.setdefault("executed", []).append((norm, params))

        if norm.startswith("SELECT") and "property_reports" in norm:
            threshold = _interval_minutes(params[0])
            self._rows = [
                r
                for r in self._state["reports"]
                if r["age_minutes"] > threshold and r["retry_count"] < params[1]
            ]
        elif "retry_count = retry_count + 1" in norm:
            for r in self._state["reports"]:
                if r["report_id"] == params[0]:
                    r["retry_count"] += 1
                    r["age_minutes"] = 0.0  # updated_at = NOW()
        elif "SET status = 'FAILED'" in norm:
            threshold = _interval_minutes(params[0])
            self._rows = []
            self.rowcount = sum(
                1
                for r in self._state["reports"]
                if r["age_minutes"] > threshold and r["retry_count"] >= params[1]
            )
        elif "FROM properties p" in norm:  # state-refresh cursor
            self._rows = self._state.get("properties", [])

    def fetchall(self):
        return list(self._rows)


class FakeDB:
    def __init__(self, state: dict):
        self._state = state
        self.committed = 0

    def cursor(self, name=None):
        return FakeCursor(self._state)

    def commit(self):
        self.committed += 1


def _report(report_id: str, age_minutes: float, retry_count: int = 0) -> dict:
    return {
        "report_id": report_id,
        "property_id": f"prop-{report_id}",
        "address_string": f"{report_id} Smith St",
        "age_minutes": age_minutes,
        "retry_count": retry_count,
    }


def _run_dlq(reports: list[dict]):
    db = FakeDB({"reports": reports})
    with (
        patch("app.tasks.acquire_db_connection", return_value=db),
        patch("app.tasks.release_db_connection"),
        patch("app.tasks.parse_with_llm") as mock_parse,
    ):
        result = check_dlq.run()
    return result, db, mock_parse


class TestDlqThreshold:
    def test_threshold_constant_is_20_minutes(self):
        assert DLQ_STUCK_AFTER == "20 minutes"

    def test_both_queries_receive_the_same_threshold(self):
        """The retry select and the mark-exhausted update must agree; missing
        the second query marks a still-running report FAILED."""
        result, db, _ = _run_dlq([])
        assert result == {"retried": 0, "failed": 0}

        intervals = [p[0] for _, p in _all_executed(db) if p]
        assert intervals.count(DLQ_STUCK_AFTER) >= 2

    def test_report_updated_15_minutes_ago_is_not_redispatched(self):
        result, _, mock_parse = _run_dlq([_report("r1", age_minutes=15)])
        assert result["retried"] == 0
        mock_parse.apply_async.assert_not_called()

    def test_report_updated_25_minutes_ago_is_redispatched(self):
        result, _, mock_parse = _run_dlq([_report("r1", age_minutes=25)])
        assert result["retried"] == 1
        mock_parse.apply_async.assert_called_once_with(
            kwargs={
                "property_id": "prop-r1",
                "property_report_id": "r1",
                "address_string": "r1 Smith St",
            },
        )

    def test_exhausted_report_is_marked_failed_not_redispatched(self):
        result, _, mock_parse = _run_dlq(
            [_report("r1", age_minutes=25, retry_count=MAX_DLQ_RETRIES)]
        )
        assert result["retried"] == 0
        assert result["failed"] == 1
        mock_parse.apply_async.assert_not_called()

    def test_fresh_report_is_untouched(self):
        result, db, _ = _run_dlq([_report("r1", age_minutes=1)])
        assert result == {"retried": 0, "failed": 0}


def _all_executed(db: FakeDB):
    """Every (sql, params) pair the task executed on its connections."""
    return db._state.get("executed", [])


class TestStateRefreshBackpressure:
    def _run_refresh(self, property_count: int, depths):
        """ depths: list of (data_depth, llm_depth) returned per poll. """
        properties = [
            {
                "property_id": f"p{i}",
                "gnaf_pid": f"PID{i}",
                "address_string": f"{i} Smith St",
                "latitude": -37.8,
                "longitude": 144.9,
                "lga_name": "Melbourne",
                "state": "VIC",
            }
            for i in range(property_count)
        ]
        db = FakeDB({"properties": properties})
        mock_sleep = MagicMock()
        with (
            patch("app.tasks.acquire_db_connection", return_value=db),
            patch("app.tasks.release_db_connection"),
            patch("app.tasks._queue_depths", side_effect=list(depths)),
            patch("app.tasks.time.sleep", mock_sleep),
            patch("app.tasks.celery_app.send_task") as mock_send,
        ):
            result = trigger_state_refresh.run(state="VIC")
        return result, mock_sleep, mock_send

    def test_dispatches_every_property(self):
        result, _, mock_send = self._run_refresh(10, [(0, 0)] * 5)
        assert result == {"state": "VIC", "dispatched": 10}
        assert mock_send.call_count == 10

    def test_pauses_above_depth_threshold_and_resumes(self):
        # 500 properties reach exactly one batch boundary. Over the threshold
        # twice, then drained: the task must sleep between polls and dispatch
        # everything once headroom returns.
        over = (999_999, 0)
        result, mock_sleep, mock_send = self._run_refresh(
            STATE_REFRESH_BATCH_SIZE, [over, over, (0, 0)]
        )
        assert result["dispatched"] == STATE_REFRESH_BATCH_SIZE
        assert mock_send.call_count == STATE_REFRESH_BATCH_SIZE
        assert mock_sleep.call_count == 2

    def test_backpressure_only_between_batches(self):
        """Headroom is checked at batch boundaries, not per property."""
        count = STATE_REFRESH_BATCH_SIZE + 1
        result, mock_sleep, mock_send = self._run_refresh(count, [(0, 0)] * 10)
        assert result["dispatched"] == count
        assert mock_send.call_count == count
        # One boundary check at 500 dispatched; depths stayed low, no sleeps.
        mock_sleep.assert_not_called()