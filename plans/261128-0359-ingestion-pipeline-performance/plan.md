---
title: "Ingestion Pipeline Performance Hardening"
description: "Instrument the scrape/LLM pipeline, stop redundant outbound and LLM work, and verify 5k reports/day on one replica before launch."
status: pending
priority: P1
effort: 6d
branch: main
tags: [backend, infra, database, performance]
blockedBy: []
blocks: []
created: 2026-11-28
---

# Ingestion Pipeline Performance Hardening

## Overview

Make the data-ingestion and LLM-parsing pipeline measurable, cheaper and fast enough for 500–5,000 reports/day before launch. The parser model is DeepSeek V4.1 Flash or an equivalent OpenAI-compatible endpoint, reached through the existing `OpenAIClient` with a custom `OPENAI_BASE_URL`.

## Baseline evidence (verified in this repo)

- LLM worker: 1 replica, `--concurrency 2`, one synchronous provider call per report (`services/llm-parser-worker/Dockerfile`, `infra/k8s/apps/llm-parser-worker.yaml:7`).
- Scraper: 1 replica, concurrency 3, one shared 20 RPM bucket for all outbound HTTP (`services/scraper-worker/app/config.py:32`, `app/adapters/base.py:62`).
- `NbnCoAdapter` runs for every property (`app/adapters/registry.py:39`) despite being documented as decommissioned.
- The LLM is asked to re-derive zoning, overlays, flood/bushfire, NBN, ABS demographics and ROI scenarios that adapters already return structured (`app/prompts/user_prompt.py`, `app/tasks.py:147`).
- No stage-level timing exists: only `created_at`/`updated_at` (`shared/db-migrations/versions/005_create_property_reports.py:43`).
- `check_dlq` re-dispatches PROCESSING reports older than 10 minutes (`app/tasks.py:422`), while a live task can legitimately run ~9 minutes (`wait_for_token(max_wait_seconds=240)` + provider `timeout=300`).
- Council browser adapters launch a new Chromium per property (`app/adapters/browser_base.py:57`); no `data_source_configs` rows are seeded, so this path is currently dormant.

## Load-bearing assumptions

1. A flash-tier model returns in well under 35s per call. **If false**, Phase 7's capacity branch re-opens concurrency; the plan still holds because the assembler removes most calls.
2. Most launch properties have no council config, so council text is usually absent. **If false**, the LLM gate helps less but remains correct.
3. Deterministic ROI is acceptable to product and legal (confirmed by the user). **If reversed**, Phase 4 keeps the LLM path and only the timing/rate-limit work lands.
4. `LlmOutput` stays shape-compatible so `apps/public-web` needs no change (`components/property/PropertyDetail.tsx:738–743`).
5. The provider endpoint is not verified live in this plan, so JSON mode ships off by default. **If false** (the endpoint does support it), turning it on is a one-line config change after running the verification script.

## Extension trace

Two credible next variants share the boundaries this plan creates:

- **A second state adapter (NSW).** It must implement `BaseAdapter.scrape()` and return normalized `raw_scraped_data` keys. The assembler consumes only those normalized keys, so Phase 4's module and `tasks.py` stay unchanged. Proven by the Phase 4 unit tests that build `LlmOutput` from a fixture with no provider-specific fields.
- **A second LLM provider.** It must implement `LlmProvider.generate_json()`. Phase 3 adds `response_format` to that contract once, so `tasks.py` and the repair loop stay provider-agnostic. Proven by the Phase 3 tests running against a fake provider.

No registry, factory or plugin layer is added for either; the existing ones are reused.

## Phases

| # | Phase | Status |
|---|-------|--------|
| 1 | [Instrumentation & Baseline](./phase-01-instrumentation.md) | Pending |
| 2 | [Scraper Outbound Efficiency](./phase-02-scraper-outbound-efficiency.md) | Pending |
| 3 | [Provider Hardening](./phase-03-provider-hardening.md) | Pending |
| 4 | [Deterministic Assembly & LLM Gating](./phase-04-deterministic-assembly.md) | Pending |
| 5 | [Dispatch Idempotency & Backpressure](./phase-05-dispatch-idempotency.md) | Pending |
| 6 | [Connection Reuse](./phase-06-connection-reuse.md) | Pending |
| 7 | [Load Verification & Capacity Decision](./phase-07-load-verification.md) | Pending |

## Dependencies

- Phase 1 blocks every later phase (measurement baseline and the timing columns their tests read).
- Phase 3 blocks Phase 4 (JSON mode and the repair loop are the LLM path Phase 4 gates).
- Phases 5 and 6 are independent of 2–4 and may run in parallel.
- Phase 7 runs last.

## Execution

All seven phases run in one implementation pass, in numeric order. Phases 5 and 6 are independent of 2–4, so they may be interleaved if that shortens the critical path, but they must not start before Phase 1 (their tests read the timing columns).

## Non-goals

New state adapters, council portal work, a shared Chromium pool, a review/manual queue, replacing Celery, multi-region, any admin ingress, and a new LLM provider class.

## Success criteria

- [ ] Stage timings recorded and reconciled for the last 100 reports.
- [ ] A property with no council text completes READY with zero LLM tokens.
- [ ] `NbnCoAdapter` absent from the default adapter run.
- [ ] 500-report burst drains to zero queue depth on local compose.
- [ ] Throughput recorded as a local upper bound with the K8s-limit gap documented.
- [ ] No duplicate `property_reports` writes or duplicate LLM calls per property.
- [ ] Fewer than 1% of LLM calls reach Celery retry.

## Red Team Review

**Session 1 — self-review during drafting (5 fixes).**

| Persona | Finding | Resolution |
|---|---|---|
| Assumptions | The 5k/day claim depends on the share of properties that have council text; if admins seed council configs, the LLM gate helps less. | Phase 7 samples a representative mix and the success criterion is qualified accordingly. |
| Assumptions | `LlmOutput` needs `roi_scenarios`, but no price/rent data source exists. | Phase 4 returns a disclaimer-only block; verified `RoiScenariosSection.tsx` handles empty scenarios. |
| Failure | Merging model output over assembler output lets a hallucination overwrite authoritative zoning. | Phase 4 enforces a field whitelist (3 narrative keys only) plus a test that a hostile provider cannot change deterministic values. |
| Failure | `llm_started_at` set before `wait_for_token()` would count rate-limit waiting as LLM time. | Phase 1 sets it after token acquisition. |
| Failure | A heartbeat column would couple the rate limiter to the task for no gain. | Dropped; Phase 5 raises the DLQ threshold to 20 minutes, which exceeds the corrected worst case. |
| Failure | A broker failure after lock acquisition would block a property for 15 minutes. | Phase 5 releases the lock in a `try/except` around `send_task`, with a test. |
| Scope | Phase 6 is the least urgent at concurrency 3/2. | Kept (full scope requested) but marked P2 and independent, so it can land last. |
| Security | The repair loop could log raw model output containing council-text PII. | Phase 3 logs only the validation message and a truncated, redacted excerpt. |
| Security | A load-test script could be pointed at production. | Phase 7 requires an explicit `--target` and `--confirm-prod` for production. |

**Session 2 — four-lens adversarial review against source (15 fixes).**
Full report: [`reports/red-team-review.md`](./reports/red-team-review.md). 34 claims checked, 28 verified, 6 failed.

| # | Severity | Fix applied |
|---|---|---|
| 1 | Critical | Phase 5 pointed at the wrong service: `trigger_state_refresh` is at `services/llm-parser-worker/app/tasks.py:334`; reuse the existing `STATE_REFRESH_BATCH_SIZE`. |
| 2 | Critical | Phase 4 mapped schools to `infrastructure` (needs invented `description`); corrected to `education` / `SchoolEntry`, with `infrastructure` always `[]`. |
| 3 | High | Phase 3 now updates all three `generate_json` implementations, not just OpenAI, so `LLM_PROVIDER=anthropic\|google` cannot raise `TypeError`. |
| 4 | High | Phase 5 acquires the lock before the upsert that nulls `raw_scraped_data`, with a pre-generated `task_id`. |
| 5 | High | Phase 4 no longer claims `confidence.py` "still works"; it now excludes data-less sections, because empty `infrastructure` scored `0.0` and dragged `overall_confidence` to MEDIUM. |
| 6 | High | Phase 6 creates the pool lazily per PID, or via `worker_process_init`, to survive Celery prefork. |
| 7 | High | Phase 3 derives `LLM_MAX_OUTPUT_TOKENS` from the Phase 1 p99 instead of guessing 8,000, because truncation is a non-retryable FAILED. |
| 8 | Medium | Phase 3 removes the existing `Raw: {raw_json_str[:500]}` from the error path, which was persisting model output to `error_message`. |
| 9 | Medium | Phase 5 corrects the DLQ rationale (540s attempt + 65s retry delay = 605s) and changes both 10-minute queries (`tasks.py:422`, `:462`). |
| 10 | Medium | Phase 2 ships per-host buckets at the existing 20 RPM; any increase is a compliance decision in `docs/07-legal-compliance.md`. |
| 11 | Medium | Phase 1 nulls all five timing columns on re-request, preventing negative durations. |
| 12 | Medium | Phase 6 uses an explicit `DB_POOL_MAX_CONN`; `WORKER_CONCURRENCY` does not exist in the LLM worker. |
| 13 | Medium | Phase 4 adds an explicit confidence table for all seven sections, all required under `strict=True`. |
| 14 | Low | Phase 7 verification matches the local-compose upper-bound decision. |
| 15 | Low | Phases 5 and 6 declare `dependencies: [1]`, matching the stated execution order. |

Rejected: "JSON-mode precondition unverified" (it ships off, so the concern is moot); "Phase 4's whitelist is redundant under `extra: forbid`" (`extra: forbid` is top-level only, so nested overwrite is a real risk).

## Validation Log

**Session 1 — 2026-11-28**

| # | Question | Decision | Propagation |
|---|---|---|---|
| 1 | Deterministic ROI with no valuation source | Disclaimer-only at launch | Phase 4 task 2, risks and success criteria; calculator implemented and tested but unwired |
| 2 | Load-test target | Local `docker-compose.yml` only | Phase 7 steps 3–4, risks, success criteria; results recorded as an upper bound |
| 3 | Execution shape | All seven phases in one run | New `## Execution` section; numeric order, 5/6 may interleave |
| 4 | Provider capability verification | No live check | Phase 3 defaults `LLM_JSON_MODE=false`; adds `verify_provider_capabilities.py` for later; plan.md assumption 5 |

**Session 2 — 2026-11-28 (red-team gate)**

Four hostile lenses (Security Adversary / Failure Mode Analyst / Assumption Destroyer / Scope & Complexity Critic), each paired with a verification role (Fact Checker / Flow Tracer / Scope Auditor / Contract Verifier). Subagent delegation was unavailable, so the review ran inline with the same evidence standard.

Outcome: 15 findings accepted, 2 rejected, all 15 applied to the phases. Six fact-check failures corrected:

1. Phase 5 → `trigger_state_refresh` is in the LLM worker, not the scraper.
2. Phase 4 → schools belong in `education`, not `infrastructure`.
3. Phase 4 → `confidence.py` does not "still work" with an empty infrastructure list.
4. Phase 6 → `WORKER_CONCURRENCY` does not exist in the LLM worker.
5. Phase 5 → there are two DLQ thresholds, not one.
6. Phase 3 → three `generate_json` implementations, not one.

Decision recorded with the user: **all 15 applied**, and the token budget is **derived from the Phase 1 p99** rather than fixed at 8,000.

Whole-plan sweep: 7 phases, 32 tracked tasks, all cross-links resolve, phase frontmatter dependencies now match the execution order in this document.

<!-- slug: ingestion-pipeline-performance -->
