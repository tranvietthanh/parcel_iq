# Red Team Review — Ingestion Pipeline Performance Hardening

**Date:** 2026-11-28
**Plan:** `plans/261128-0359-ingestion-pipeline-performance/`
**Method:** Four lenses applied inline (subagent delegation failed on usage limits). Every claim checked against source with `grep`/`read`.

Reviewers: Security Adversary (fact check), Failure Mode Analyst (flow trace), Assumption Destroyer (scope audit), Scope & Complexity Critic (contract verify).

---

## Adjudication summary

| # | Severity | Phase | Finding | Verdict |
|---|---|---|---|---|
| 1 | Critical | 5 | `trigger_state_refresh` is in the LLM worker, not the scraper | Accept |
| 2 | Critical | 4 | Schools mapped to `infrastructure` instead of `education` | Accept |
| 3 | High | 3 | Abstract-method change omits 2 of 3 providers | Accept |
| 4 | High | 5 | Lock acquired after the destructive upsert | Accept |
| 5 | High | 4 | Empty `infrastructure` drags `overall_confidence` to MEDIUM | Accept |
| 6 | High | 6 | Pool will corrupt across Celery prefork | Accept |
| 7 | High | 3 | 8,000-token budget can turn slow reports into FAILED | Accept |
| 8 | Medium | 3 | Existing `Raw:` PII-in-error path is not fixed | Accept |
| 9 | Medium | 5 | DLQ rationale wrong; two 10-minute queries, not one | Accept |
| 10 | Medium | 2 | VicPlan raised to 60 RPM with no compliance basis | Accept |
| 11 | Medium | 1 | Re-scrape leaves stale timing columns | Accept |
| 12 | Medium | 6 | `WORKER_CONCURRENCY` does not exist in the LLM worker | Accept |
| 13 | Medium | 4 | No confidence values defined for flood/bushfire | Accept |
| 14 | Low | 7 | Verification still demands 5,000/day on one replica | Accept |
| 15 | Low | 5, 6 | Frontmatter `dependencies: []` contradicts plan.md | Accept |

Rejected: "JSON-mode precondition unverified" (ships off, coherent); "Phase 4 whitelist is redundant under `extra: forbid`" (`extra` is top-level only; nested overwrite is real).

---

## Findings

### Finding 1 — Critical — Phase 5 edits the wrong service

**Location:** Phase 5, "Files to Create / Modify", task 5.
**Flaw:** `trigger_state_refresh` and its batch constant live in the **LLM parser worker**, not the scraper worker. The plan tells the implementer to add refresh backpressure to `services/scraper-worker/app/tasks.py`, where no such function exists.
**Evidence:**
- `services/llm-parser-worker/app/tasks.py:334` — `def trigger_state_refresh(self, state: str) -> dict:`
- `services/llm-parser-worker/app/tasks.py:37` — `STATE_REFRESH_BATCH_SIZE = 500`
- Phase 5 lists `services/scraper-worker/app/tasks.py` "(retry reuse, refresh backpressure)" and gives the LLM worker's `tasks.py` only "(DLQ threshold)".

**Second defect in the same step:** `REFRESH_BATCH_SIZE` (default 500) duplicates the existing `STATE_REFRESH_BATCH_SIZE = 500`. Two constants for one knob will drift.
**Failure scenario:** Implementer opens the scraper worker, finds no `trigger_state_refresh`, and either aborts or adds a second refresh path in the wrong service. Meanwhile the monthly VIC/NSW refresh (`celery_app.py:35–50`) still floods `data_acquisition_queue` unbounded.
**Fix:** Point task 5 at `services/llm-parser-worker/app/tasks.py`, reuse `STATE_REFRESH_BATCH_SIZE`, and add only `REFRESH_MAX_QUEUE_DEPTH`.

---

### Finding 2 — Critical — Phase 4 maps schools to the wrong schema field

**Location:** Phase 4, task 1, bullet 5.
**Flaw:** The plan maps `nearby_schools` into `infrastructure` as `InfrastructureItem` entries with `type="EDUCATION"`. `LlmOutput` has a purpose-built `education: Education` field whose `SchoolEntry` matches the scraped shape exactly. `InfrastructureItem` requires a free-text `description` that no adapter supplies — so the assembler would have to invent it, contradicting "never invent an assumption". The data is also grouped, not flat.
**Evidence:**
- `shared/py-types/parceliq_types/llm_output.py:168–182` — `SchoolEntry(name, distance_km, in_catchment, enrolments, sector)`; `Education(nearby_schools_summary, primary_schools, secondary_schools)`
- `shared/py-types/parceliq_types/llm_output.py:65–71` — `InfrastructureItem` requires `type` and `description`
- `services/scraper-worker/app/services/schools_enrichment.py:144–148` — returns `{"schools_by_type": {...}, "total_count", "search_radius_km"}`, grouped by `school_type`
**Failure scenario:** Every report with schools carries fabricated `description` text in `infrastructure`, while `education` stays `null`. The frontend's `InfrastructureList` renders invented prose as fact.
**Fix:** Map `schools_by_type["Primary"]` / `["Secondary"]` → `education.primary_schools` / `.secondary_schools`; set `infrastructure: []` unless a real transport/health source exists.

---

### Finding 3 — High — Phase 3 changes an abstract method but lists one of three implementations

**Location:** Phase 3, task 1 and "Files to Create / Modify".
**Flaw:** `generate_json` is abstract in the base class and implemented by three providers. The plan adds `response_format` to the contract and calls it from `tasks.py`, but lists only `openai_provider.py`. `tasks.py:147` would raise `TypeError: generate_json() got an unexpected keyword argument 'response_format'` whenever `LLM_PROVIDER=anthropic` or `google`.
**Evidence:**
- `app/services/providers/base.py:14`
- `app/services/providers/openai_provider.py:37`
- `app/services/providers/anthropic_provider.py:24`
- `app/services/providers/google_provider.py:29`
- `app/tasks.py:147` — the only production call site
**Failure scenario:** An operator switches provider via env var (a supported, documented path) and every report fails at the provider call.
**Fix:** Add `response_format: dict | None = None` to all three implementations (ignored where unsupported), or pass the kwarg only inside the OpenAI client.

---

### Finding 4 — High — The Phase 5 lock is taken after the destructive upsert

**Location:** Phase 5, task 1.
**Flaw:** The plan says `SET ... NX EX 900` "before `send_task`". By then `request_property_scrape` has already run its damaging write. Two concurrent requests for a property with no report (or a FAILED one) both pass the status guard, both execute the `ON CONFLICT` upsert that nulls `raw_scraped_data` and `llm_parsed_insights`, and only then does one win the lock. Separately, `<task_id>` cannot be known before `send_task` is called.
**Evidence:**
- `services/public-api/app/routers/properties.py:371–379` — early return only for `QUEUING`/`PROCESSING`
- `services/public-api/app/routers/properties.py:~443–462` — upsert sets `status='QUEUING'`, `raw_scraped_data = NULL`, `llm_parsed_insights = NULL`
- `services/public-api/app/routers/properties.py:~464` — `send_task`
**Failure scenario:** A user double-clicks Request Report on a FAILED property. Both requests null the stored scrape and dispatch; the duplicate scrape runs twice, doubling outbound calls — the exact cost the phase exists to prevent.
**Fix:** Acquire the lock immediately after the status guard and before the upsert, using a pre-generated UUID passed as `task_id=` to `send_task`. Treat contention as "already in progress". The public API already has `REDIS_URL` (`app/config.py:20`), so no new dependency.

---

### Finding 5 — High — Deterministic assembly silently downgrades `overall_confidence`

**Location:** Phase 4, task 3 ("Keep `confidence.py` unchanged … so `compute_confidence()` still works").
**Flaw:** `compute_confidence` averages seven sections and scores an **empty** `infrastructure` list as `0.0`. The LLM currently returns a non-empty (hallucinated) infrastructure list; the assembler returns `[]`. The average therefore drops by up to 1/7 ≈ 0.14, moving a typical report from HIGH (≥0.85) to MEDIUM (≥0.65) and changing the stored `overall_confidence` and `confidence_scores`.
**Evidence:**
- `shared/py-types/parceliq_types/confidence.py:38–42` — `sum(...) / len(...) if output.infrastructure else 0.0`
- `shared/py-types/parceliq_types/confidence.py:44–47` — HIGH threshold 0.85
- Phase 4 risk list does not mention confidence regression.
**Failure scenario:** A VIC report with perfect zoning, ABS and NBN still renders MEDIUM because two sections (crime, infrastructure) are structurally empty. Users see lower confidence than the data deserves; the Phase 4 comparison will flag it as an unexplained difference.
**Fix:** Change the scoring to average only sections that have a source (exclude empty lists / null blocks), or assign an explicit provenance confidence to every section. Either way, state the intended `overall_confidence` for the four fixtures and assert it in a test.

---

### Finding 6 — High — The Phase 6 pool will corrupt across Celery prefork

**Location:** Phase 6, task 1.
**Flaw:** "Add a `psycopg2.pool.SimpleConnectionPool` **per process** in each worker's `db.py`" does not say *when*. `db.py` is imported before Celery forks its worker children. A pool created at import time is duplicated into every child with shared file descriptors, which produces `OperationalError`/protocol corruption under concurrent use. No `worker_pool` override exists, so the default prefork pool is what runs.
**Evidence:**
- `services/llm-parser-worker/app/celery_app.py:7–25` — no `worker_pool` setting
- `services/scraper-worker/app/celery_app.py` — same
- `services/scraper-worker/app/services/db.py:1–27` — currently no module-level connection, so the hazard is introduced by this phase
**Failure scenario:** Under load, two prefork children interleave on the same socket and Postgres returns "another command is already in progress"; the retry storm masks it as a provider problem.
**Fix:** Create the pool lazily on first use in the child, guarded by PID (`if _pool is None or _pid != os.getpid(): _pool = SimpleConnectionPool(...)`), or initialise it from Celery's `worker_process_init` signal. Add a test that asserts distinct pool objects across a fork.

---

### Finding 7 — High — The 8,000-token budget can convert "slow" into "failed"

**Location:** Phase 3, task 3.
**Flaw:** 8,000 is asserted, not measured. `LlmOutput` carries ~40 optional demographic fields plus `demographic_trend_analysis`, `education`, `narrative` and `roi_scenarios`; a full report can legitimately exceed 8k completion tokens. Truncation is **not retried** — `PROVIDER_TRUNCATED` fails the report outright. So guessing low trades a latency win for a deterministic FAILED status.
**Evidence:**
- `shared/py-types/parceliq_types/llm_output.py:185–201` — schema breadth
- `app/tasks.py:256–273` — `PROVIDER_TRUNCATED` branch sets `status='FAILED'` and re-raises, explicitly non-retryable
- `app/config.py:25–29` — current 32000 with a comment about reasoning tokens only
**Failure scenario:** A property with full ABS time series and council text produces a 9k-token response; every such report fails permanently and the user must re-request after an operator raises the setting.
**Fix:** Derive the value from the Phase 1 baseline (`usage.completion_tokens` p99) and set it to ~1.5× that, with 8,000 as a documented floor only if the baseline confirms it. Record the observed distribution in `pipeline-baseline.md`.

---

### Finding 8 — Medium — The existing PII-in-error path is not fixed

**Location:** Phase 3, task 5 and the Security row in plan.md's Red Team table.
**Flaw:** The plan promises "log only the validation message and a truncated, redacted excerpt — never the full model output". But `parse_with_llm` already embeds the first 500 characters of raw model output in a `ValueError`, and the exception handler persists `err_msg[:1000]` into `property_reports.error_message`. The plan's redaction covers only the *new* repair-loop log line and leaves the existing persistence path untouched.
**Evidence:**
- `app/tasks.py:160` — `f"LLM output failed Pydantic validation: {e}\nRaw: {raw_json_str[:500]}"`
- `app/tasks.py:~380–390` — `error_message=%s` with `err_msg[:1000]`
**Failure scenario:** Council-text fragments containing names or addresses are stored in the DB and surfaced in the admin console, which is precisely the PII risk the plan claims to close.
**Fix:** Drop `Raw:` from the raised message, and redact before persisting `error_message`. Add an assertion in the Phase 3 test that the persisted message contains no model body.

---

### Finding 9 — Medium — DLQ rationale is wrong, and there are two 10-minute queries

**Location:** Phase 5, task 4.
**Flaw:** The stated bound is incorrect. `wait_for_token` *raises* at 240s (`rate_limiter.py:32,42`), so one attempt is 240 + 300 = 540s — under the 10-minute window on its own. The overrun comes from the retry gap: `task_default_retry_delay=65` (`celery_app.py:24`) makes attempt + delay = 605s, marginally beyond 600s. Also, `check_dlq` contains **two** interval queries, and the plan says "the threshold" as though there were one; the second marks still-running reports FAILED.
**Evidence:**
- `app/services/rate_limiter.py:32,42` — `max_wait_seconds: int = 240`, raises on timeout
- `app/services/providers/openai_provider.py:71` — `timeout=300`
- `app/celery_app.py:24` — `task_default_retry_delay=65`
- `app/tasks.py:422` — retry select
- `app/tasks.py:462` — exhaust-and-fail update
**Failure scenario:** A live task is briefly marked FAILED by `:462`, then overwrites itself to READY when it finishes — a transient FAILED that can trigger a user-facing "failed" state and a duplicate email path. The wrong rationale also invites someone to choose 11 minutes as "enough".
**Fix:** State the real bound (attempt + retry delay), raise **both** intervals to 20 minutes, and keep the no-heartbeat decision.

---

### Finding 10 — Medium — VicPlan raised to 60 RPM with no compliance basis

**Location:** Phase 2, task 3.
**Flaw:** The example `SCRAPER_HOST_RPM` triples the request rate to `mapshare.vic.gov.au` (60 vs the current global 20). That is a scraping-politeness decision owned by `docs/07-legal-compliance.md`, not an incidental config default. The plan's throughput win is already available from removing NBN and de-serialising hosts at the *current* per-host rate.
**Evidence:**
- Phase 2 task 3 — `{"abs": 30, "vicplan": 60, "nbnco": 20, "council": 10, "default": 20}`
- `services/scraper-worker/app/config.py:32` — `SCRAPER_MAX_RPM: int = 20`
- `docs/07-legal-compliance.md` — owns scraping compliance
**Failure scenario:** Launch-time traffic to a state planning portal at 3× the rate that was previously deemed acceptable, with no recorded approval.
**Fix:** Ship per-host buckets defaulting to 20 RPM for every host (preserving the existing politeness ceiling per host), and treat any increase as a separate compliance decision with a documented sign-off.

---

### Finding 11 — Medium — Re-scrape leaves stale timing columns

**Location:** Phase 1, tasks 2 and 4.
**Flaw:** The plan adds five nullable columns and sets `queued_at` in the QUEUING upsert, but the upsert does not clear the other four. A re-scrape that fails after `scrape_started_at` is refreshed leaves the previous run's `scrape_finished_at` in place, producing a negative or inflated `scrape_seconds` in the baseline query.
**Evidence:**
- `services/public-api/app/routers/properties.py:~443–462` — upsert nulls data fields, not timings
- Phase 1 task 2 — "Do not backfill; older rows stay NULL" (says nothing about resetting on re-request)
**Failure scenario:** Phase 7's p95 is computed over rows mixing a new start with an old finish, so the capacity decision is made on corrupted numbers.
**Fix:** Null all five timing columns in the QUEUING upsert, alongside `raw_scraped_data = NULL`.

---

### Finding 12 — Medium — `WORKER_CONCURRENCY` does not exist in the LLM worker

**Location:** Phase 6, task 1.
**Flaw:** `maxconn=WORKER_CONCURRENCY + 2` works only in the scraper. The LLM worker has no such setting; its concurrency is supplied by the Dockerfile `--concurrency 2`.
**Evidence:**
- `services/scraper-worker/app/config.py:30` — `WORKER_CONCURRENCY: int = 1`
- `services/llm-parser-worker/app/config.py` — no `WORKER_CONCURRENCY`
- `services/llm-parser-worker/Dockerfile` — `--concurrency 2`
**Failure scenario:** `AttributeError` on the first connection in the LLM worker, or a pool sized 2 when concurrency is 2 — accidentally correct today, wrong the moment concurrency changes.
**Fix:** Add an explicit `DB_POOL_MAX_CONN` per service (default 5) and keep it independent of process count.

---

### Finding 13 — Medium — Phase 4 defines confidence for only two of seven sections

**Location:** Phase 4, task 1.
**Flaw:** The assembler must supply `confidence_score` on `ZoningAndPlanning`, `RiskEntry` (flood, bushfire), `CrimeDensityEntry`, `Connectivity`, `DemographicSnapshot` and every `InfrastructureItem` — all required fields under `strict=True`. The plan gives values only for zoning (1.0/0.0) and demographics (1.0).
**Evidence:**
- `llm_output.py:19,25,46,62,71,137` — required `confidence_score`
- `llm_output.py:191` — `model_config = {"strict": True, "extra": "forbid"}`
- Phase 4 task 1 — values specified for zoning and demographics only
**Failure scenario:** The assembler either raises a validation error on every fixture or the implementer invents plausible-looking numbers, which is the fabrication the phase is meant to remove.
**Fix:** Add an explicit confidence table to Phase 4 covering all seven sections, tied to data provenance (e.g. direct API value 1.0, classifier-derived 0.8, absent 0.0) and assert it in the fixture tests.

---

### Finding 14 — Low — Phase 7 verification contradicts the local-compose decision

**Location:** Phase 7, Verification bullets.
**Flaw:** After the user chose local compose with results treated as an upper bound, the verification still requires "Extrapolated throughput is ≥5,000 reports/day on one replica". Success criteria elsewhere were softened; this line was not.
**Evidence:** Phase 7 verification bullet 4 vs Phase 7 success criteria bullet 3 and plan.md success criteria bullet 5.
**Fix:** Change the verification bullet to "throughput recorded as a local upper bound with the K8s-limit gap documented".

---

### Finding 15 — Low — Frontmatter dependencies contradict plan.md

**Location:** Phase 5 and Phase 6 frontmatter (`dependencies: []`) vs plan.md `## Execution`.
**Flaw:** plan.md says Phases 5/6 "must not start before Phase 1 (their tests read the timing columns)", but both declare no dependencies. `ak plan` and any executor reading frontmatter will treat them as immediately runnable.
**Evidence:** `phase-05-dispatch-idempotency.md:6`, `phase-06-connection-reuse.md:6`, `plan.md:68`.
**Fix:** Set `dependencies: [1]` on both.

---

## Verification results

**Claims checked:** 34

**VERIFIED (28):**
- `wait_for_token()` has exactly one call site (`app/adapters/base.py:62`) — signature change is cheap
- `SCRAPER_MAX_RPM: int = 20` (`config.py:32`)
- All adapter HTTP routes through `fetch_json`, so per-host bucketing covers ABS, NBN and VicPlan
- `NbnCoAdapter` in `NATIONAL_ADAPTERS` (`registry.py:39`); `test_registry.py:33` asserts `>= 2`
- Council text keys are exactly `council_planning_applications_text` / `council_meeting_minutes_text`
- `demographics.latest` exists (`abs_census.py:483`)
- NBN keys `tech_type` / `service_status` / `tech_change_status` / `target_eligibility_quarter` (`nbnco.py:165–174`)
- `mark_report_processing` and `save_scrape_results` exist in scraper `db.py:52,82`
- `property_reports` has no timing columns beyond `created_at`/`updated_at`
- All HTTP in `enrich_property_with_schools` is DB-only, no outbound call
- K8s limits: scraper 200m/384Mi → 1000m/1Gi; LLM 100m/128Mi → 500m/512Mi
- `RoiScenariosSection` returns null only when `scenarios` is empty **and** no disclaimer (`:53`); a disclaimer-only block renders
- `PropertyDetail.tsx:738–743` renders `roi_scenarios` and `infrastructure` defensively
- `RoiScenarios` validator requires disclaimer ≥ 10 chars
- `.env.example` exists in both services
- public-api has `REDIS_URL` and a Redis-backed limiter, so the dispatch lock needs no new dependency
- No `data_source_configs` rows are seeded by any migration or infra script (only admin CRUD) — council path is dormant
- `abs_census.py:172` opens a second connection; the `except` at `:230` returns without closing it — the leak is real

**FAILED (6):**
- Phase 5: `trigger_state_refresh` is at `services/llm-parser-worker/app/tasks.py:334`, not the scraper
- Phase 4: `nearby_schools` maps to `education`, not `infrastructure`
- Phase 4: `confidence.py` "still works" — it does not; empty infrastructure scores 0.0
- Phase 6: `WORKER_CONCURRENCY` absent from the LLM worker config
- Phase 5: one DLQ threshold — there are two (`tasks.py:422` and `:462`)
- Phase 3: only one of three `generate_json` implementations listed

**UNVERIFIED (0)** — every remaining claim was resolvable from source.