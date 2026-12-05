"""Phase 1 integration tests: stage timings written by the scraper worker.

These run against a real Postgres and prove the instrumentation contract:

- ``mark_report_processing`` stamps ``scrape_started_at`` and keeps the
  status transition to PROCESSING intact;
- ``save_scrape_results`` stamps ``scrape_finished_at`` *after* the data
  commit and does not change the status;
- ``mark_report_failed`` transitions to FAILED without disturbing timings.

The LLM worker's stamps are covered by its unit suite
(``test_provider_call_runs_without_an_open_transaction``).

Skipped automatically when the database is unreachable or has no seeded
property without a report to use as a fixture.
"""

from __future__ import annotations

import psycopg2
import psycopg2.extras
import pytest

from app.config import settings
from app.services.db import (
    acquire_db_connection,
    mark_report_failed,
    mark_report_processing,
    release_db_connection,
    save_scrape_results,
)


def _dsn() -> str:
    return settings.DATABASE_URL.replace("postgresql+psycopg2://", "postgresql://")


def _db_reachable() -> bool:
    try:
        psycopg2.connect(_dsn(), connect_timeout=3).close()
        return True
    except Exception:
        return False


pytestmark = pytest.mark.skipif(
    not _db_reachable(),
    reason="Postgres unreachable — start it with `make infra-up`",
)


def _pick_property_without_report() -> str | None:
    conn = psycopg2.connect(_dsn())
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT p.id::text
                FROM properties p
                LEFT JOIN property_reports pr ON pr.property_id = p.id
                WHERE pr.id IS NULL
                LIMIT 1
                """
            )
            row = cur.fetchone()
            return row[0] if row else None
    finally:
        conn.close()


def _fetch_report(conn, property_id: str) -> dict:
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(
            """
            SELECT status, scrape_started_at, scrape_finished_at,
                   llm_started_at, llm_finished_at
            FROM property_reports
            WHERE property_id = %s
            """,
            (property_id,),
        )
        return dict(cur.fetchone())


def test_scraper_stage_timings_and_status_transitions():
    property_id = _pick_property_without_report()
    if property_id is None:
        pytest.skip("no seeded property without a report")

    conn = acquire_db_connection()
    try:
        report_id = mark_report_processing(conn, property_id)

        row = _fetch_report(conn, property_id)
        assert row["status"] == "PROCESSING"
        assert row["scrape_started_at"] is not None
        assert row["scrape_finished_at"] is None
        # The LLM stage is untouched by the scraper worker.
        assert row["llm_started_at"] is None
        assert row["llm_finished_at"] is None

        save_scrape_results(conn, property_id, report_id, {"zoning": {}}, "test-scraper")

        row = _fetch_report(conn, property_id)
        assert row["status"] == "PROCESSING"  # save does not transition status
        assert row["scrape_finished_at"] is not None
        assert row["scrape_finished_at"] >= row["scrape_started_at"]

        mark_report_failed(conn, property_id, "integration-test failure")

        row = _fetch_report(conn, property_id)
        assert row["status"] == "FAILED"
        assert row["scrape_finished_at"] is not None
    finally:
        # The test created the only report for this property; remove it so the
        # property stays a candidate for the next run.
        with conn.cursor() as cur:
            cur.execute(
                "DELETE FROM property_reports WHERE property_id = %s", (property_id,)
            )
            conn.commit()
        release_db_connection(conn)
