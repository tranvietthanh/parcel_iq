---
title: "Phase 5: Dispatch Idempotency & Backpressure"
status: completed
priority: P2
effort: "1d"
dependencies: [1]
---

# Phase 5: Dispatch Idempotency & Backpressure

## Goal

Guarantee one scrape and one parse per property cycle, stop the DLQ from re-dispatching live tasks, and keep the monthly state refresh from flooding the queue.

## Files to Create / Modify

- Modify: `services/public-api/app/routers/properties.py` (dispatch lock, before the upsert)
- Modify: `services/scraper-worker/app/tasks.py` (retry reuses existing scrape data)
- Modify: `services/scraper-worker/app/services/db.py` (`has_raw_scraped_data` helper)
- Modify: `services/llm-parser-worker/app/tasks.py` (both DLQ thresholds **and** `trigger_state_refresh` backpressure)
- Create: `services/scraper-worker/tests/unit/test_task_idempotency.py`
- Create: `services/llm-parser-worker/tests/unit/test_dlq.py`

## Tasks & Steps

1. Add a Redis dispatch lock **immediately after the terminal-status guard and before the `ON CONFLICT` upsert**. That upsert nulls `raw_scraped_data` and `llm_parsed_insights` (`properties.py:~443–462`), so a lock placed later lets two concurrent requests both pass the guard, both wipe the stored scrape, and only then race for one lock. Pre-generate `task_id = str(uuid4())`, then `SET scrape:lock:{property_id} {task_id} NX EX 900`, and pass the same value as `task_id=` to `send_task`. If the lock is not acquired, return the current report status instead of dispatching. Release it in a `try/except` around `send_task` so a broker failure does not block the property for 15 minutes.
2. Release the lock in `scrape_property` on completion and on final failure (not on retry).
3. On `scrape_property` retry, check whether the report already has `raw_scraped_data`. If it does, skip adapter execution and go straight to LLM dispatch. This makes retries cheap and prevents a second scrape of the same property.
4. Raise the DLQ threshold from 10 to 20 minutes — and change **both** occurrences, not one. `check_dlq` has two queries at `tasks.py:422` (retry select) and `tasks.py:462` (mark exhausted as FAILED); missing the second one marks a still-running report FAILED.
   The real bound is not "one attempt ≈ 9 minutes". `wait_for_token` raises at 240s and the provider timeout is 300s, so an attempt is 540s — *under* 10 minutes. The overrun comes from the retry gap: `task_default_retry_delay=65` (`celery_app.py:24`) puts attempt + delay at 605s. Worst case is therefore attempt (540) + delay (65) = 605s, and attempt 2 refreshes `updated_at` at its start. 20 minutes comfortably covers that chain. Do **not** add a heartbeat column: it couples the rate limiter to the task and buys nothing beyond the corrected threshold.
5. Rewrite `trigger_state_refresh` **in `services/llm-parser-worker/app/tasks.py:334`** (not the scraper worker) to dispatch in windows of the existing `STATE_REFRESH_BATCH_SIZE` (already 500 at `tasks.py:37` — do not add a second constant), then check `LLEN` on `data_acquisition_queue` and `llm_processing_queue`; when either exceeds `REFRESH_MAX_QUEUE_DEPTH` (default 5000), sleep with backoff until it drains.
6. Add tests: lock contention returns existing status; a broker failure releases the lock; two concurrent requests for a report whose stored scrape is present leave `raw_scraped_data` intact; retry with existing raw data skips adapters; DLQ ignores a report updated 15 minutes ago and fails one at 25 minutes; refresh pauses above the depth threshold.

## Verification

```bash
cd services/scraper-worker && uv run pytest tests/unit -q
cd services/llm-parser-worker && uv run pytest tests/unit -q
```

- Two concurrent `request-scrape` calls for one property produce one queued task **and leave the stored `raw_scraped_data` intact**.
- A forced retry with existing `raw_scraped_data` makes zero adapter calls.
- A report with `updated_at` 15 minutes old is not re-dispatched, and one at 25 minutes is.
- A simulated refresh with a full queue pauses and resumes after draining, using `STATE_REFRESH_BATCH_SIZE`.

## Risks

- **Lock leak on worker death.** The 900s TTL bounds it. A dead scrape worker's task is redelivered by Celery (`task_acks_late=True`, `task_reject_on_worker_lost=True`), so the scrape still runs; the stale lock only delays a *new user request* for that property, which correctly reports "processing".
- **Lock released too early or too late.** Releasing on retry would allow a duplicate dispatch mid-retry; releasing only at the end means a crash holds the lock for the full TTL. Release on completion and final failure only, as specified.
- **Broker failure after lock acquisition.** The `try/except` release prevents a stuck property; test it explicitly.
- **Backpressure could stall a legitimate refresh.** Log queue depth and sleep duration; make the threshold configurable.

## Success Criteria

- [x] One in-flight task per property per cycle, enforced by test.
- [x] A duplicate request cannot wipe an existing stored scrape.
- [x] Retries reuse scraped data.
- [x] Both DLQ queries use the same 20-minute threshold.
- [x] State refresh respects a configurable queue-depth ceiling and reuses `STATE_REFRESH_BATCH_SIZE`.

## Verification results (2026-12-05)

- `test_dispatch_lock.py`: lock-before-upsert, contention returns the in-flight status without touching the upsert, broker failure releases the exact lock task id, Redis outage fails open.
- `test_task_idempotency.py`: retries reuse the stored scrape and skip adapters, dispatch to the LLM queue, and release the lock only on completion or final failure.
- `test_dlq.py`: both queries share `DLQ_STUCK_AFTER` (20 minutes); refresh pauses above `REFRESH_MAX_QUEUE_DEPTH` and checks at `STATE_REFRESH_BATCH_SIZE` boundaries.
- Post-review correction: the admin `force-scrape` route now uses the same lock-before-upsert contract as the public API (409 on contention, release on broker failure), resets every timing column except `queued_at`, and its three tests cover dispatch, contention and broker failure. This keeps `report_stage_timings` negative durations at zero.
- Post-review correction: the LLM stage carries the cycle marker. `parse_with_llm` returns early when `raw_scraped_data` is NULL (superseded), and READY/FAILED/`llm_finished_at` updates are guarded by `queued_at`, so an older parse cannot overwrite or fail a newer cycle. `_stamp_llm_started` also refreshes `updated_at`, and the repair path heartbeats again so the DLQ sweep cannot re-dispatch a live parse.
