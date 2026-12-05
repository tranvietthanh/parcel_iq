"""Synchronous database helpers for the LLM parser worker.

Uses psycopg2 (sync) since Celery workers run synchronously.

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


def _dsn() -> str:
    # Strip the +psycopg2 suffix if present (pydantic-settings may include it)
    return settings.DATABASE_URL.replace("postgresql+psycopg2://", "postgresql://")


def _get_pool() -> psycopg2.pool.SimpleConnectionPool:
    """Return the pool for *this* process, creating it if needed."""
    global _pool, _pool_pid

    pid = os.getpid()
    if _pool is None or _pool_pid != pid:
        if _pool is not None:
            logger.info("Creating a fresh DB pool for forked worker pid=%s", pid)
        _pool = psycopg2.pool.SimpleConnectionPool(
            minconn=1,
            maxconn=settings.DB_POOL_MAX_CONN,
            dsn=_dsn(),
            cursor_factory=psycopg2.extras.RealDictCursor,
        )
        _pool_pid = pid
    return _pool


def acquire_db_connection():
    """Check out a pooled connection with a liveness probe.

    A dead connection (e.g. after a Postgres restart) is discarded and one
    reconnect is attempted. Callers must return it with
    :func:`release_db_connection`.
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
    """Deprecated alias for :func:`acquire_db_connection`."""
    return acquire_db_connection()
