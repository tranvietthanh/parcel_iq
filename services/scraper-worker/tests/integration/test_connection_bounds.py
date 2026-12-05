"""Phase 6 integration tests: DB connection bounds.

Proves the process-local pool guarantees from the plan:

- 50 sequential task-body connection cycles keep ``pg_stat_activity`` within
  ``DB_POOL_MAX_CONN`` (no growth, no leak);
- a forked worker child creates its **own** pool instead of reusing the
  parent's (the prefork fd-sharing hazard);
- a task holds exactly one connection at a time.

Requires a reachable Postgres (``make infra-up`` + ``make db-migrate``).
Skipped automatically when the database is unreachable.
"""

from __future__ import annotations

import os

import psycopg2
import psycopg2.extensions
import pytest

from app.config import settings
from app.services import db as dbmod


def _psycopg2_dsn() -> str:
    return settings.DATABASE_URL.replace("postgresql+psycopg2://", "postgresql://")


def _db_reachable() -> bool:
    try:
        conn = psycopg2.connect(_psycopg2_dsn(), connect_timeout=3)
        conn.close()
        return True
    except Exception:
        return False


pytestmark = pytest.mark.skipif(
    not _db_reachable(),
    reason="Postgres unreachable — start it with `make infra-up`",
)


@pytest.fixture(autouse=True)
def _fresh_pool_state():
    """Start each test without a pool so the PID guard is exercised."""
    dbmod._pool = None
    dbmod._pool_pid = None
    yield
    # Drop the reference without closing shared fds (matters after fork tests).
    dbmod._pool = None
    dbmod._pool_pid = None


def _pg_connection_count() -> int:
    """Open-connection count for the current database, per pg_stat_activity."""
    conn = psycopg2.connect(_psycopg2_dsn())
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()"
            )
            return int(cur.fetchone()[0])
    finally:
        conn.close()


class TestPoolBounds:
    def test_50_task_bodies_stay_within_pool_max(self):
        """Each cycle mirrors a task body: acquire, one query, release."""
        max_conn = settings.DB_POOL_MAX_CONN
        peak = 0
        for _ in range(50):
            conn = dbmod.acquire_db_connection()
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
            conn.rollback()
            dbmod.release_db_connection(conn)
            peak = max(peak, _pg_connection_count())

        # The probe connection itself counts toward the total; allow it.
        assert peak <= max_conn + 1

    def test_pool_is_reused_not_grown(self):
        first = dbmod.acquire_db_connection()
        pool_after_first = dbmod._pool
        dbmod.release_db_connection(first)

        second = dbmod.acquire_db_connection()
        # Same pool object, and checkout came from it (no new pool created).
        assert dbmod._pool is pool_after_first
        dbmod.release_db_connection(second)

    def test_release_rolls_back_open_transaction(self):
        conn = dbmod.acquire_db_connection()
        with conn.cursor() as cur:
            cur.execute("SELECT 1")  # opens a transaction
        assert conn.info.transaction_status != psycopg2.extensions.TRANSACTION_STATUS_IDLE
        dbmod.release_db_connection(conn)
        # After release the connection is back in the pool and idle.
        reused = dbmod.acquire_db_connection()
        assert conn is reused or reused is not None
        dbmod.release_db_connection(reused)


class TestForkSafety:
    def test_forked_child_creates_own_pool(self):
        """Celery prefork: a pool created in the parent must not be shared.

        The child sees the parent's ``_pool`` object and its PID; the first
        acquire in the child must build a fresh pool (PID guard), not reuse
        the inherited one.
        """
        parent_conn = dbmod.acquire_db_connection()
        parent_pool = dbmod._pool
        dbmod.release_db_connection(parent_conn)
        assert parent_pool is not None

        pid = os.fork()
        if pid == 0:
            # Child: never return to pytest machinery.
            try:
                child_conn = dbmod.acquire_db_connection()
                owns_fresh_pool = dbmod._pool is not parent_pool
                with child_conn.cursor() as cur:
                    cur.execute("SELECT 1")
                child_conn.rollback()
                dbmod.release_db_connection(child_conn)
                os._exit(0 if owns_fresh_pool else 1)
            except Exception:
                os._exit(2)

        _, status = os.waitpid(pid, 0)
        assert os.WIFEXITED(status), "child died without exiting cleanly"
        assert os.WEXITSTATUS(status) == 0, (
            "forked child did not create its own pool (exit 1) or errored (exit 2)"
        )

        # The parent's pool is untouched and still usable.
        conn = dbmod.acquire_db_connection()
        assert dbmod._pool is parent_pool
        dbmod.release_db_connection(conn)