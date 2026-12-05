---
title: "Phase 6: Connection Reuse"
status: completed
priority: P2
effort: "0.5d"
dependencies: [1]
---

# Phase 6: Connection Reuse

## Goal

Use one bounded, process-local connection pool per worker and stop adapters from opening (and leaking) their own connections.

## Files to Create / Modify

- Modify: `services/scraper-worker/app/services/db.py` (pool + `release_db_connection`)
- Modify: `services/llm-parser-worker/app/services/db.py` (pool + `release_db_connection`)
- Modify: `services/scraper-worker/app/config.py` (`DB_POOL_MAX_CONN`)
- Modify: `services/llm-parser-worker/app/config.py` (`DB_POOL_MAX_CONN`)
- Modify: `services/scraper-worker/app/tasks.py` (release in `finally`)
- Modify: `services/llm-parser-worker/app/tasks.py` (release in `finally`)
- Modify: `services/scraper-worker/app/adapters/national/abs_census.py` (use the task connection, fix the leak)
- Modify: `services/scraper-worker/app/adapters/national/nbnco.py` (use the task connection)
- Create: `services/scraper-worker/tests/integration/test_connection_bounds.py`

## Tasks & Steps

1. Add a `psycopg2.pool.SimpleConnectionPool` **created lazily in each worker child process**, not at module import. Celery runs the prefork pool by default (neither `celery_app.py` overrides `worker_pool`), and `db.py` is imported before the fork; a pool built at import time is duplicated into every child with shared file descriptors, which produces `OperationalError: another command is already in progress` under concurrency. Guard creation with a PID check — `if _pool is None or _pool_pid != os.getpid(): _pool = SimpleConnectionPool(...)` — or initialise from Celery's `worker_process_init` signal. Size it with an explicit `DB_POOL_MAX_CONN` setting (default 5); do **not** derive it from `WORKER_CONCURRENCY`, which exists only in the scraper (`services/scraper-worker/app/config.py:30`) and not in the LLM worker.
2. Replace `get_db_connection()` with `acquire_db_connection()` that checks out from the pool, and add `release_db_connection(conn)` that rolls back any open transaction and returns it. Keep `get_db_connection()` as a thin alias during migration to avoid a flag day.
3. In both tasks, replace `db.close()` in `finally` with `release_db_connection(db)`.
4. Pass the task connection to adapters through the job dict (`job["_db"]`), and have `AbsCensusAdapter` and `NbnCoAdapter` use it instead of calling `get_db_connection()`.
5. Fix `abs_census.py`: the current `db = get_db_connection()` at line 172 is not closed on the exception path at line 231. Use `try/finally` with `release_db_connection`, and do not release a connection the caller owns.
6. Add tests: an integration test that runs 50 sequential task bodies and asserts `pg_stat_activity` stays within `DB_POOL_MAX_CONN`; a unit test that a forked child creates its own pool object rather than reusing the parent's (`assert child_pool is not parent_pool`).

## Verification

```bash
cd services/scraper-worker && uv run pytest tests/unit -q && uv run pytest tests/integration -q
cd services/llm-parser-worker && uv run pytest tests/unit -q
```

- The integration test asserts bounded connection count and no growth across 50 tasks.
- A unit test asserts `AbsCensusAdapter` releases its connection when `_fetch_lga_data` raises.
- `psql -c "select count(*) from pg_stat_activity where datname='parceliq'"` is stable during a scrape run.

## Risks

- **Forked pool sharing.** The highest-risk item in this phase: a pool created before Celery forks is shared across children. The PID guard or `worker_process_init` initialisation is mandatory, and the fork test proves it.
- **Stale connections after a Postgres restart.** `SimpleConnectionPool` does not validate liveness; add a `SELECT 1` check on checkout with one reconnect retry.
- **Pool exhaustion deadlock** if a task holds two connections. Enforce one connection per task and assert it in the integration test.
- **Long-lived idle transactions.** Always roll back before releasing; the provider call must not run inside an open transaction.

## Success Criteria

- [x] Connection count is bounded by `DB_POOL_MAX_CONN` under load.
- [x] Each forked worker child has its own pool (test).
- [x] No adapter opens a second connection.
- [x] The ABS exception path releases its connection.
- [x] No task holds a transaction open across a provider call.

## Verification results (2026-12-05)

- `tests/integration/test_connection_bounds.py` (live Postgres): 50 task-body cycles keep `pg_stat_activity` within `DB_POOL_MAX_CONN`; the PID guard gives a forked child its own pool; release rolls back an open transaction.
- `TestAbsCensusConnectionOwnership`: the ABS adapter releases the connection it opened when `_fetch_lga_data` raises, and never acquires or releases when the task supplies `_db`; NBN follows the same own-or-reuse pattern.
- `test_provider_call_runs_without_an_open_transaction`: `llm_started_at` is stamped and committed immediately before the provider call, so no transaction spans it.
- Post-review correction: the task no longer injects `job["_db"]`. `run_adapters_parallel` runs adapters in a `ThreadPoolExecutor`, and a psycopg2 connection/transaction is not thread-safe, so ABS/NBN now acquire their own pooled connection for the duration of their own work (each already had an `owns_db` path).
- Post-review correction: `VicPlanAdapter` (cache read, cache write-through and the `finally` cleanup) and `tasks_census_refresh` now call `release_db_connection` instead of `db.close()`. `close()` returns no slot to `SimpleConnectionPool`, so every VIC scrape used to leak one slot and wedge the pool after `DB_POOL_MAX_CONN`. `TestVicPlanConnectionOwnership` and `test_census_refresh.py` cover the cache-hit, error and task-failure paths.
