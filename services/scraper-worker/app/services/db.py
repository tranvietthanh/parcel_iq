"""Synchronous database helpers for Celery tasks.

Uses psycopg2 (sync) since Celery tasks are synchronous.

Connections come from a **process-local** pool created lazily on first use.
Celery's prefork pool imports this module in the parent process before forking,
so a pool built at import time would be duplicated into every child with shared
file descriptors (``OperationalError: another command is already in progress``).
The PID guard below creates a fresh pool in each child instead.
"""

from __future__ import annotations

import logging
import os

import psycopg2
import psycopg2.extras
import psycopg2.pool

from app.config import settings

logger = logging.getLogger(__name__)

_pool: psycopg2.pool.SimpleConnectionPool | None = None
_pool_pid: int | None = None


def _get_pool() -> psycopg2.pool.SimpleConnectionPool:
    """Return the pool for *this* process, creating it if needed.

    The PID check is mandatory: a pool inherited across ``fork()`` shares
    sockets with the parent and corrupts under concurrent use.
    """
    global _pool, _pool_pid

    pid = os.getpid()
    if _pool is None or _pool_pid != pid:
        if _pool is not None:
            # Inherited from the parent process: do not close it here, the
            # descriptors belong to the parent. Just drop the reference.
            logger.info("Creating a fresh DB pool for forked worker pid=%s", pid)
        _pool = psycopg2.pool.SimpleConnectionPool(
            minconn=1,
            maxconn=settings.DB_POOL_MAX_CONN,
            dsn=settings.psycopg2_dsn,
            cursor_factory=psycopg2.extras.RealDictCursor,
        )
        _pool_pid = pid
    return _pool


def acquire_db_connection():
    """Check out a pooled connection.

    A ``SELECT 1`` liveness probe runs on checkout; a dead connection (e.g.
    after a Postgres restart) is discarded and one reconnect is attempted.
    Callers must return the connection with :func:`release_db_connection`.
    """
    pool = _get_pool()
    conn = pool.getconn()

    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
        conn.rollback()
        return conn
    except psycopg2.Error:
        logger.warning("Discarding dead pooled connection; reconnecting once")
        try:
            pool.putconn(conn, close=True)
        except Exception:
            pass
        conn = pool.getconn()
        conn.rollback()
        return conn


def release_db_connection(conn) -> None:
    """Roll back any open transaction and return ``conn`` to the pool."""
    if conn is None:
        return
    try:
        conn.rollback()
    except Exception:
        # A connection that cannot roll back is broken; close it so the pool
        # does not hand it out again.
        try:
            _get_pool().putconn(conn, close=True)
        except Exception:
            pass
        return
    try:
        _get_pool().putconn(conn)
    except Exception:
        logger.exception("Could not return DB connection to the pool")


def get_db_connection():
    """Deprecated alias for :func:`acquire_db_connection`.

    Kept so existing call sites keep working during migration. New code must
    use ``acquire_db_connection`` and release the connection.
    """
    return acquire_db_connection()


def get_council_config(db, lga_name: str, state: str) -> dict | None:
    """Look up the council adapter config from ``data_source_configs``.

    Returns
    -------
    Dict with ``adapter_name``, ``base_url``, ``config`` keys — or ``None``
    if no enabled config exists for this LGA.
    """
    with db.cursor() as cur:
        cur.execute(
            """SELECT adapter_name, base_url, config
               FROM data_source_configs
               WHERE lga_name = %s
                 AND state = %s
                 AND enabled = TRUE
               LIMIT 1""",
            (lga_name, state),
        )
        row = cur.fetchone()
        return dict(row) if row else None


def get_report_scrape_state(db, property_id: str) -> tuple[str | None, bool]:
    """Return ``(report_id, has_raw_scraped_data)`` for the latest report.

    Used on a retry: if the previous attempt already stored the scrape, the
    retry must dispatch the LLM parse directly instead of scraping again.
    """
    with db.cursor() as cur:
        cur.execute(
            """SELECT id::text AS report_id,
                      raw_scraped_data IS NOT NULL AS has_raw
               FROM property_reports
               WHERE property_id = %s
               ORDER BY created_at DESC
               LIMIT 1""",
            (property_id,),
        )
        row = cur.fetchone()
        if not row:
            return None, False
        return row["report_id"], bool(row["has_raw"])


def mark_report_processing(db, property_id: str) -> str:
    """Update the report status to PROCESSING and stamp ``scrape_started_at``.

    Returns the report ID (UUID as string).
    """
    with db.cursor() as cur:
        cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (property_id,))

        cur.execute(
            """
            INSERT INTO property_reports (property_id, status, scrape_started_at, updated_at)
            VALUES (%s, 'PROCESSING', NOW(), NOW())
            ON CONFLICT (property_id) DO UPDATE
            SET status = 'PROCESSING',
                error_message = NULL,
                scrape_started_at = NOW(),
                updated_at = NOW()
            RETURNING id
            """,
            (property_id,),
        )
        row = cur.fetchone()
        if not row:
            raise RuntimeError(
                f"Failed to create/update property_reports row for property_id={property_id}"
            )
        report_id = row["id"]
        db.commit()
        return str(report_id)


def save_scrape_results(
    db,
    property_id: str,
    report_id: str,
    merged_data: dict,
    scraper_version: str,
) -> None:
    """Update the property_reports row with scraped data.

    Status stays PROCESSING. ``scrape_finished_at`` is stamped after the
    commit so the measured scrape stage ends when the data is visible.
    """
    import json

    with db.cursor() as cur:
        cur.execute(
            """UPDATE property_reports
               SET raw_scraped_data = %s,
                   scraper_version = %s,
                   updated_at = NOW()
               WHERE id = %s""",
            (json.dumps(merged_data), scraper_version, report_id),
        )
        cur.execute(
            "UPDATE properties SET last_scraped_at = NOW() WHERE id = %s",
            (property_id,),
        )
        db.commit()

    with db.cursor() as cur:
        cur.execute(
            "UPDATE property_reports SET scrape_finished_at = NOW() WHERE id = %s",
            (report_id,),
        )
        db.commit()


def mark_report_failed(db, property_id: str, error_message: str) -> None:
    """Mark the latest report for a property as FAILED."""
    with db.cursor() as cur:
        cur.execute(
            """UPDATE property_reports
               SET status = 'FAILED',
                   error_message = %s,
                   updated_at = NOW()
               WHERE property_id = %s
                 AND status IN ('QUEUING', 'PROCESSING')
               """,
            (error_message, property_id),
        )
        db.commit()


def update_property_nbn_loc_id(db, property_id: str, nbn_loc_id: str) -> None:
    """Persist the resolved NBN Location ID on the properties row.

    This is intentionally simple: overwrite `nbn_loc_id` and touch
    `updated_at` so other workers can re-use the locId without re-resolving.
    """
    with db.cursor() as cur:
        cur.execute(
            "UPDATE properties SET nbn_loc_id = %s, updated_at = NOW() WHERE id = %s",
            (nbn_loc_id, property_id),
        )
        db.commit()
