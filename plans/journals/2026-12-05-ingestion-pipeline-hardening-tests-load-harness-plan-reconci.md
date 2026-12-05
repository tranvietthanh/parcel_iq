---
title: "Ingestion pipeline hardening: tests, load harness, plan reconciliation"
date: 2026-12-05
summary: "Closed the remaining test/harness gaps for plan 261128-0359; 31/40 plan tasks verified, live-data measurements blocked."
---

# Ingestion pipeline hardening: tests, load harness, plan reconciliation

## What happened

Continued `/ak-cook` on the accepted plan `plans/261128-0359-ingestion-pipeline-performance/` (Phases 1–6 were already coded in the working tree). This run closed the remaining test/harness gaps:

- `services/scraper-worker/tests/unit/test_national_adapters.py`: `TestAbsCensusConnectionOwnership` proves the ABS adapter releases a self-opened connection when `_fetch_lga_data` raises, and never acquires/releases a task-owned `_db`.
- `services/scraper-worker/tests/integration/test_connection_bounds.py`: 50 acquire/query/release cycles keep `pg_stat_activity` within `DB_POOL_MAX_CONN`; the PID guard gives a forked child its own pool; release rolls back an open transaction.
- `services/scraper-worker/tests/integration/test_report_timings.py`: live-Postgres proof that `mark_report_processing` stamps `scrape_started_at`, `save_scrape_results` stamps `scrape_finished_at` without changing status, and failure transitions to FAILED.
- `services/llm-parser-worker/tests/unit/test_tasks.py`: `test_provider_call_runs_without_an_open_transaction` shows the `llm_started_at` stamp is committed immediately before the provider call.
- `services/public-api/tests/unit/test_dispatch_lock.py`: `TestUpsertCycleReset` pins the re-request upsert (four timing columns NULL, `queued_at = NOW()`).
- `infra/scripts/load_test_pipeline.py` + `make load-test-pipeline`: Phase 7 harness (select → dispatch → sample → p50/p95 → reports/day upper bound; `--dry-run` and prod guard). Added `celery[redis]`/`redis` deps to `infra/scripts/pyproject.toml`.
- Docs: capability probe documented in `docs/06-llm-parser-worker.md` §5 (also fixed a stray duplicate fence); harness documented in `docs/runbooks/pipeline-baseline.md` §6.

Also fixed stale patches after the Phase 6 DB rename (`get_db_connection` → `acquire_db_connection`) and missing `release_db_connection` patches in the scraper task tests.

Verification: llm 164 passed; scraper 102 unit + 5 integration; public-api 56; migration 029 upgrade/downgrade/upgrade verified against local Postgres; `report_stage_timings.sql` runs (0 rows — no live traffic yet).

Plan reconciled: 31/40 tasks, 2/7 phases completed (5 and 6). The 9 unchecked items are the live-data ones: 20-report baseline, scrape-time improvement, p99 token budget, <1% Celery-retry rate, confidence regression, 20-report assembler comparison, 500-report burst, throughput, capacity decision.

## Decision

Do not fabricate live baseline or burst numbers — the runbook sections stay flagged as pending. Leave the known data gaps (`crime_density`, `estimated_value`, `estimated_rent`) alone; ROI stays disclaimer-only and unwired. No application code was changed for this plan in this run — only tests, the load harness, docs and plan state.

## Next steps

- With provider keys and seeded data: `make load-test-pipeline count=20` to fill `pipeline-baseline.md` §3–4, derive `LLM_MAX_OUTPUT_TOKENS`, then the 500-report burst and capacity decision (§5–6).
- Run `scripts/verify_provider_capabilities.py` against the real endpoint before enabling `LLM_JSON_MODE`.
- Working tree remains uncommitted; `main` is 2 commits ahead of origin.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.

## Pre-push review (2026-12-05, later)

A fresh-context review of the whole working tree returned NO-GO. All findings
were reproduced and fixed before the push:

1. **Critical — pool exhaustion.** `VicPlanAdapter` and `tasks_census_refresh`
   still called `db.close()` on connections that are now pooled. psycopg2 only
   frees a slot on `putconn`, so the 6th VIC scrape in a worker process wedged
   the pool. Both paths now call `release_db_connection`, with new
   `TestVicPlanConnectionOwnership` and `test_census_refresh.py` coverage.
2. **Shared connection across threads.** `scrape_property` injected
   `job["_db"]` into adapters that run in a `ThreadPoolExecutor`; a psycopg2
   connection is not thread-safe, and ABS/NBN both commit/rollback it. The
   injection is removed; each adapter acquires and releases its own connection.
3. **Repair bypassed the limiter.** The repair call now re-checks the daily
   quota and takes a second rate-limit token.
4. **DLQ could re-dispatch a live parse.** `_stamp_llm_started` now refreshes
   `updated_at`, and the repair path heartbeats again; each provider call is
   bounded at 600s, well under the 20-minute sweep.
5. **Admin re-scrape bypassed the cycle contract.** The admin route now uses
   the same lock-before-upsert as the public API, returns 409 on contention,
   releases on broker failure, and resets the timing columns.
6. **Stale parse could overwrite a newer cycle.** `parse_with_llm` returns
   early when `raw_scraped_data` is NULL, and the READY/FAILED/finished
   updates are guarded by `queued_at`.

Staging: all new files are untracked, so the commit must be `git add -A` (not
`commit -am`); the 029 migration must be applied before deploying.

Pre-existing, unrelated: two tests in `tests/integration/test_adapter_tasks.py`
fail identically on `HEAD` and on this tree because the first test write-through
caches VicPlan data in the local Postgres and the error-path test then reads it.

## Ship (2026-12-05)

Pushed directly to `main` as `3dc4747` (`f359005..3dc4747`), no force. The two
earlier local commits (`8bd7044` celery beat, `22d4c60` LLM truncation fix)
rode along. Working tree clean and level with `origin/main`.

Final suites on the pushed revision: llm-parser 167, scraper 105 (+5 relevant
integration: connection bounds, report timings), public-api 56, admin-backend
43. The 029 migration was verified locally (upgrade → downgrade → upgrade).
Deploy note: apply migration 029 before rolling the new images.

## Deployment (2026-12-05)

Deployed `3dc4747` to the K3s cluster as tag `1.1.8` via the standard
`make build-docker` + `make deploy` path (7 images, `ghcr.io/tranvietthanh`).
Migration `029` ran as `job/db-migrate` and completed; `alembic_version=029`
and all five timing columns are present. All deployments rolled out and pods
are Running on `1.1.8`; `/api/health` returns `{"status":"ok","db":"connected"}`.
New config is live (`LLM_JSON_MODE=false`, `LLM_PROVIDER_MAX_ATTEMPTS=2`,
`SCRAPER_HOST_RPM={"default":20}`, `ENABLE_NBN_ADAPTER=false`) and the beat
scheduler is firing `check_dlq`. No error-pattern lines in the service logs.
