---
title: "Phase 7: Load Verification & Capacity Decision"
status: in-progress
priority: P1
effort: "0.5d"
dependencies: [1, 2, 3, 4, 5, 6]
---

# Phase 7: Load Verification & Capacity Decision

## Goal

Prove the pipeline can carry 5,000 reports/day, and decide any capacity change from measured data rather than assumption. Measurement runs on local compose, so the result is an upper bound; the K8s resource limits are recorded alongside it and a staging run is a follow-up, not part of this plan.

## Files to Create / Modify

- Create: `infra/scripts/load_test_pipeline.py`
- Modify: `Makefile` (add a `load-test-pipeline` target)
- Modify: `docs/runbooks/pipeline-baseline.md` (post-change numbers and decision)
- Modify: `docs/10-testing-strategy.md` (document the load test)

## Tasks & Steps

1. Write `infra/scripts/load_test_pipeline.py`:
   - Accepts `--count`, `--state`, `--property-ids-file`, `--dry-run`, and `--target {local,staging,prod}`.
   - Refuses `--target prod` unless `--confirm-prod` is also passed, so the default cannot touch production.
   - Selects N property IDs that have no report, or reuses a provided list.
   - Dispatches `scraper_worker.tasks.scrape_property` with `priority`.
   - Samples every 10s: `LLEN data_acquisition_queue`, `LLEN llm_processing_queue`, counts by `status`, and the Phase 1 stage timings.
   - Writes `load-test-<timestamp>.csv` and prints p50/p95 per stage plus reports/day extrapolated from the run.
2. Add the `load-test-pipeline` Makefile target with safe defaults (`count=100`).
3. Run a 100-report burst against the local `docker-compose.yml` services and confirm the system drains to zero queue depth. Do not target staging or production in this plan.
4. Run a 500-report burst locally and record throughput, p50/p95 per stage, provider call count and token totals. Treat the result as an **upper bound**: local compose does not apply the K8s CPU/memory limits (`scraper-worker` 200m/384Mi request, 1Gi limit; `llm-parser-worker` 100m/128Mi request, 512Mi limit), so record the headroom and note the gap.
5. Fill the decision table in `docs/runbooks/pipeline-baseline.md`:

   | Observation | Decision |
   |---|---|
   | LLM p95 > 35s and LLM stage is the top contributor | Raise LLM worker concurrency or replicas |
   | Scrape stage is the top contributor and outbound calls dominate | Confirm per-host politeness first (no rate increase without a compliance sign-off in `docs/07-legal-compliance.md`), then add a replica |
   | Queue depth returns to zero well before the burst ends | No capacity change; ship as is |
   | Provider 429s above 1% | Lower request rate or raise quota |

6. Record the final decision and the numbers that justified it. Do not add replicas without a row in this table.

## Verification

```bash
python infra/scripts/load_test_pipeline.py --count 100 --dry-run
make load-test-pipeline count=500
```

- The 100-report run drains to zero queue depth.
- The 500-report run produces a CSV and a summary with per-stage p50/p95.
- The decision table is filled with measured values.
- Extrapolated throughput is recorded as a local upper bound with the K8s-limit gap documented; if it falls below 5,000 reports/day even as an upper bound, the plan records the specific capacity change required.

## Risks

- **Load testing against production.** Never run this against production; the script requires an explicit `--target` and `--confirm-prod`.
- **Local results are an upper bound.** Docker Compose does not enforce the K8s resource limits, so measured throughput may exceed what one pod sustains. Record the difference and revisit on staging before committing to a launch capacity number.
- **Provider spend during the test.** A 500-report burst on a flash model is cheap but not free; confirm the daily quota headroom first and use `--dry-run` to validate the harness.
- **Non-representative property mix.** Sample across LGAs and states so council-configured and non-configured properties are both represented.
- **Cold caches inflate the first run.** Run 100 reports to warm VicPlan/ABS caches, then measure the 500-report burst.

## Success Criteria

- [x] Load-test script and Make target exist and are documented.
- [ ] 500-report burst drains to zero queue depth on local compose.
- [ ] Throughput is recorded as a local upper bound, with the K8s-limit gap noted, or the required capacity change is recorded with evidence.
- [ ] `docs/runbooks/pipeline-baseline.md` contains before/after numbers and the decision.

## Verification results (2026-12-05)

- `infra/scripts/load_test_pipeline.py` + `make load-test-pipeline`: `--help`, the `--target prod` guard, `make -n`, and a `--dry-run` against the seeded DB all verified. Usage documented in `docs/runbooks/pipeline-baseline.md` §6.
- **Blocked:** the 500-report burst, the extrapolated reports/day figure and the capacity decision need running workers plus provider keys (`pipeline-baseline.md` §5–6 remain pending).
