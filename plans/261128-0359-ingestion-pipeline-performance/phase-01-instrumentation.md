---
title: "Phase 1: Instrumentation & Baseline"
status: in-progress
priority: P1
effort: "1d"
dependencies: []
---

# Phase 1: Instrumentation & Baseline

## Goal

Record queue-wait, scrape and LLM durations for every report so every later change is judged against measured data instead of estimates.

## Why this is first

The pipeline has no stage timing (`property_reports` only has `created_at`/`updated_at`). Without this phase, Phases 2–7 cannot prove improvement, and the capacity decision in Phase 7 has no baseline.

## Files to Create / Modify

- Create: `shared/db-migrations/versions/0XX_add_report_stage_timings.py` (use the next revision after the current head)
- Modify: `services/scraper-worker/app/services/db.py` (`mark_report_processing`, `save_scrape_results`)
- Modify: `services/scraper-worker/app/tasks.py`
- Modify: `services/llm-parser-worker/app/tasks.py`
- Modify: `services/public-api/app/routers/properties.py` (set `queued_at` in the QUEUING upsert)
- Create: `infra/scripts/report_stage_timings.sql`
- Create: `docs/runbooks/pipeline-baseline.md`

## Tasks & Steps

1. Find the current Alembic head and create the migration with `alembic revision -m "add_report_stage_timings"` from `shared/db-migrations`.
2. Add nullable `TIMESTAMPTZ` columns: `queued_at`, `scrape_started_at`, `scrape_finished_at`, `llm_started_at`, `llm_finished_at`. Do not backfill; older rows stay NULL.
3. Add an index on `(status, updated_at)` if `EXPLAIN` on the `check_dlq` query shows a sequential scan.
4. In the public-api upsert that writes `status='QUEUING'`, set `queued_at = NOW()` **and null the other four timing columns** alongside the existing `raw_scraped_data = NULL` reset. A re-scrape that fails part-way must not leave a previous run's `scrape_finished_at` in place, or the baseline query computes a negative duration.
5. Set `scrape_started_at` at the top of `scrape_property` and `scrape_finished_at` inside `save_scrape_results` after the commit.
6. Set `llm_started_at` **after** `wait_for_token()` returns and immediately before the provider call, so rate-limit waiting is not counted as LLM time. Set `llm_finished_at` after the `property_reports` update commits.
7. Create `infra/scripts/report_stage_timings.sql`: a view or query computing `scrape_seconds`, `llm_seconds`, `total_seconds` and `queue_seconds` for the last N reports, with p50/p95.
8. Run 20 real reports and record the baseline table (stage p50/p95, provider model) in `docs/runbooks/pipeline-baseline.md`.
9. Record the **completion-token distribution** (`usage.completion_tokens` p50/p95/p99, plus the largest observed value) in the same document. Phase 3 derives `LLM_MAX_OUTPUT_TOKENS` from it, so this number is a Phase 3 input, not trivia.

## Verification

```bash
cd shared/db-migrations && uv run alembic upgrade head
cd services/scraper-worker && uv run pytest tests/unit -q
cd services/llm-parser-worker && uv run pytest tests/unit -q
psql "$DATABASE_URL" -f infra/scripts/report_stage_timings.sql
```

- The query returns non-NULL `scrape_seconds` and `llm_seconds` for the 20 sampled reports.
- `queue_seconds + scrape_seconds + llm_seconds` reconciles with `total_seconds` within 2 seconds.
- `docs/runbooks/pipeline-baseline.md` contains the recorded numbers.

## Risks

- **Hot-table write overhead.** Five nullable column updates per report are negligible, but do not add triggers; set values in the existing UPDATE statements.
- **Clock skew between pods.** All timestamps use `NOW()` from Postgres, not Python, so durations stay consistent.
- **Baseline collected on an idle system.** Record concurrency and replica counts alongside the numbers so Phase 7 compares like with like.

## Success Criteria

- [x] Migration applied and reversible (`downgrade` drops the columns).
- [x] Timings populated by both workers without changing report status transitions.
- [x] Re-requesting a report nulls all five timing columns before the new run starts.
- [ ] Baseline table committed to `docs/runbooks/pipeline-baseline.md`, including the completion-token p50/p95/p99 distribution.

## Verification results (2026-12-05)

- Migration `029_add_report_stage_timings`: `alembic upgrade head` (028 → 029) and `downgrade -1` both applied cleanly against local Postgres; the five columns appear and drop.
- Scraper timings: `tests/integration/test_report_timings.py` (live Postgres) proves PROCESSING → `scrape_started_at`, save → `scrape_finished_at` without a status change, failure → FAILED.
- LLM timings: `tests/unit/test_tasks.py::test_provider_call_runs_without_an_open_transaction` proves `llm_started_at` is stamped and committed immediately before the provider call; existing tests still assert the unchanged status-transition SQL.
- Re-request reset: `tests/unit/test_dispatch_lock.py::TestUpsertCycleReset` pins the upsert SQL (four timing columns NULL, `queued_at = NOW()`).
- **Blocked:** the 20-report baseline table and completion-token distribution need live provider keys and a populated pipeline (`docs/runbooks/pipeline-baseline.md` §3–4 remain "not yet measured").
