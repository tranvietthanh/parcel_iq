# Pipeline Baseline & Capacity Record

Owner: backend/infra
Plan: [`plans/261128-0359-ingestion-pipeline-performance`](../../plans/261128-0359-ingestion-pipeline-performance/plan.md)

This runbook holds the measured numbers the ingestion pipeline's performance
decisions are based on. It is the single place where the Phase 1 baseline,
the derived token budget and the Phase 7 capacity decision live.

---

## 1. What is measured

`property_reports` gained five nullable `TIMESTAMPTZ` columns (migration `029`):

| Column | Written by | Meaning |
|---|---|---|
| `queued_at` | public-api `request_property_scrape` upsert | The request was accepted and `QUEUING` was written |
| `scrape_started_at` | scraper `mark_report_processing` | The scrape worker picked the report up |
| `scrape_finished_at` | scraper `save_scrape_results` | All adapters, school enrichment and PII stripping completed |
| `llm_started_at` | llm `parse_with_llm`, **after** `wait_for_token()` | The provider call is about to start |
| `llm_finished_at` | llm `parse_with_llm`, after the `READY` update commits | The report is visible to users |

Every value is written with Postgres `NOW()`, never a pod clock, so durations
are comparable across replicas. `llm_started_at` is deliberately stamped
*after* the rate-limit wait — otherwise a saturated token bucket would be
reported as provider latency.

Derived stages (`report_stage_timings` view):

```
queue     = scrape_started_at - queued_at
scrape    = scrape_finished_at - scrape_started_at
dispatch  = llm_started_at - scrape_finished_at
llm       = llm_finished_at - llm_started_at
total     = llm_finished_at - queued_at      -- == queue + scrape + dispatch + llm
```

## 2. Collecting a baseline

```bash
# 1. Apply the migration
cd shared/db-migrations && uv run alembic upgrade head

# 2. Run real reports through the pipeline (requests, admin bulk trigger, or
#    the load harness in Phase 7). Collect at least 20 completed reports.

# 3. Read the numbers (psql needs a libpq DSN, not the SQLAlchemy one)
psql "${DATABASE_URL_SYNC/postgresql+psycopg2:\/\//postgresql:\/\/}" \
     -v n=100 -f infra/scripts/report_stage_timings.sql
```

The script prints per-report rows, stage p50/p95, and a reconciliation row
(`unreconciled_reports` must be `0`; `negative_duration_reports` must be `0`).

Completion-token distribution is logged by the OpenAI-compatible provider:

```bash
kubectl -n ozpropertyreport logs deploy/llm-parser-worker \
  | grep 'openai usage' | sed -E 's/.*completion_tokens=([0-9]+).*/\1/' \
  | sort -n | awk '{a[NR]=$1} END {print "n="NR, "p50="a[int(NR*0.5)], "p95="a[int(NR*0.95)], "p99="a[int(NR*0.99)], "max="a[NR]}'
```

Record the concurrency and replica counts with the numbers — a baseline
collected at `--concurrency 2` is not comparable to one collected at 8.

## 3. Baseline (Phase 1) — NOT YET RECORDED

> **Status: pending live data.** The implementation in this plan is complete,
> but no provider key, seeded property data or council configs were available
> in the implementation environment, so the 20-report sample has not been
> taken. The table below must be filled before the Phase 3 token budget and the
> Phase 7 capacity decision are treated as evidence.

| Metric | p50 | p95 | p99 | max |
|---|---|---|---|---|
| `queue_seconds` | — | — | — | — |
| `scrape_seconds` | — | — | — | — |
| `dispatch_seconds` | — | — | — | — |
| `llm_seconds` | — | — | — | — |
| `total_seconds` | — | — | — | — |
| `completion_tokens` | — | — | — | — |

Recorded at: replicas `scraper=1`, `llm=1`; `--concurrency` 3 / 2; provider
model `________`; date `________`.

Reconciliation: `unreconciled_reports = ____`, `negative_duration_reports = ____`.

## 4. Derived LLM token budget (Phase 3 input)

Rule: `LLM_MAX_OUTPUT_TOKENS = ceil(1.5 × p99(completion_tokens))`, floor `8,000`.

| Input | Value |
|---|---|
| p99 completion tokens | not yet measured |
| 1.5 × p99 | not yet measured |
| Applied budget | **8,000 (floor)** |

The floor is what ships until the baseline exists. Truncation is a
non-retryable `FAILED` (`PROVIDER_TRUNCATED`), so when the baseline is taken:

1. compute `ceil(1.5 × p99)`;
2. set it in `infra/k8s/configmap.yaml` (`LLM_MAX_OUTPUT_TOKENS`);
3. redeploy the LLM worker;
4. update this table.

`LLM_MAX_OUTPUT_TOKENS` remains an env var, so no code change is needed.

## 5. Post-change numbers (Phase 2–6) — NOT YET RECORDED

Re-run §2 after the changes land and record the delta. The success criterion is
a lower `scrape_seconds` p50 than the baseline (NBN adapter off, per-host
buckets, connection reuse) and a lower `llm_seconds` p50 plus a provider call
count of **zero** for properties with no council text.

| Metric | Baseline p50 | After p50 | Delta |
|---|---|---|---|
| `scrape_seconds` | — | — | — |
| `llm_seconds` | — | — | — |
| `total_seconds` | — | — | — |
| provider calls / report | — | — | — |

## 6. Capacity decision (Phase 7)

Run the harness against local compose (`make infra-up`, both workers running,
seeded properties):

```bash
make load-test-pipeline count=100             # select, dispatch, sample
make load-test-pipeline count=500 state=VIC   # the plan's burst
# inspect the plan without dispatching:
cd infra/scripts && uv run python load_test_pipeline.py --count 100 --dry-run
```

`infra/scripts/load_test_pipeline.py` selects properties that have no report,
dispatches `scraper_worker.tasks.scrape_property` to `data_acquisition_queue`,
samples queue depth and status counts every 10 s, and writes
`load-test-<timestamp>.csv`. It finishes with per-stage p50/p95 and an
extrapolated reports/day figure. `--property-ids-file` reuses a fixed list;
`--target prod` refuses to run unless `--confirm-prod` is also passed.

Measurement runs on local compose, so results are an **upper bound**. Local
compose does not apply the K8s resource limits:

| Deployment | CPU request | CPU limit | Memory request | Memory limit |
|---|---|---|---|---|
| `scraper-worker` | 200m | 1000m | 384Mi | 1Gi |
| `llm-parser-worker` | 100m | 500m | 128Mi | 512Mi |

A local run therefore says "the code path can do X/day", not "one pod does
X/day". A staging run that enforces the limits is a follow-up.

| Observation | Decision |
|---|---|
| LLM p95 > 35s and the LLM stage is the top contributor | Raise LLM worker concurrency or replicas |
| Scrape stage dominates and outbound calls dominate | Confirm per-host politeness first (no rate increase without a compliance sign-off in `docs/07-legal-compliance.md`), then add a replica |
| Queue depth returns to zero well before the burst ends | No capacity change; ship as is |
| Provider 429s above 1% | Lower request rate or raise quota |

### Decision — NOT YET RECORDED

| Field | Value |
|---|---|
| 500-report burst result | pending |
| Extrapolated reports/day (local upper bound) | pending |
| K8s-limit gap noted? | yes (table above) |
| Chosen decision | pending |
| Justification | pending |

No replica or concurrency change may be made without a filled row here.
