-- Per-stage ingestion timings for property_reports.
--
-- All timestamps are written by Postgres NOW() (never by a pod clock), so the
-- durations below are skew-free across replicas.
--
-- Usage (psql needs a libpq DSN, i.e. strip the SQLAlchemy driver suffix):
--   psql "${DATABASE_URL_SYNC/postgresql+psycopg2:\/\//postgresql:\/\/}" \
--        -v n=100 -f infra/scripts/report_stage_timings.sql
--
-- Stage boundaries:
--   queue      queued_at          -> scrape_started_at   (waiting for a worker)
--   scrape     scrape_started_at  -> scrape_finished_at  (adapters + enrichment)
--   dispatch   scrape_finished_at -> llm_started_at      (Celery hop to the LLM queue)
--   llm        llm_started_at     -> llm_finished_at     (provider call + validation)
--
-- `total_seconds` is wall clock (queued_at -> llm_finished_at) and therefore
-- equals queue + scrape + dispatch + llm exactly. Any mismatch means a clock
-- was written outside Postgres.

CREATE OR REPLACE VIEW report_stage_timings AS
SELECT
    pr.id,
    pr.property_id,
    pr.status,
    pr.llm_model_version,
    pr.queued_at,
    pr.scrape_started_at,
    pr.scrape_finished_at,
    pr.llm_started_at,
    pr.llm_finished_at,
    EXTRACT(EPOCH FROM (pr.scrape_started_at - pr.queued_at))          AS queue_seconds,
    EXTRACT(EPOCH FROM (pr.scrape_finished_at - pr.scrape_started_at)) AS scrape_seconds,
    EXTRACT(EPOCH FROM (pr.llm_started_at - pr.scrape_finished_at))    AS dispatch_seconds,
    EXTRACT(EPOCH FROM (pr.llm_finished_at - pr.llm_started_at))       AS llm_seconds,
    EXTRACT(EPOCH FROM (pr.llm_finished_at - pr.queued_at))            AS total_seconds
FROM property_reports pr
WHERE pr.queued_at IS NOT NULL;

-- Raw per-report rows for the most recent N completed reports.
--   psql ... -v n=100 -f infra/scripts/report_stage_timings.sql
\if :{?n}
\else
    \set n 100
\endif

SELECT *
FROM report_stage_timings
WHERE llm_finished_at IS NOT NULL
ORDER BY llm_finished_at DESC
LIMIT :n;

-- Stage percentiles for the same window. p50/p95 are the numbers the plan's
-- capacity decision and LLM_MAX_OUTPUT_TOKENS derivation are based on.
WITH recent AS (
    SELECT *
    FROM report_stage_timings
    WHERE llm_finished_at IS NOT NULL
    ORDER BY llm_finished_at DESC
    LIMIT :n
)
SELECT
    count(*)                                                        AS reports,
    round(percentile_cont(0.5)  WITHIN GROUP (ORDER BY queue_seconds)::numeric, 2)    AS queue_p50,
    round(percentile_cont(0.95) WITHIN GROUP (ORDER BY queue_seconds)::numeric, 2)    AS queue_p95,
    round(percentile_cont(0.5)  WITHIN GROUP (ORDER BY scrape_seconds)::numeric, 2)   AS scrape_p50,
    round(percentile_cont(0.95) WITHIN GROUP (ORDER BY scrape_seconds)::numeric, 2)   AS scrape_p95,
    round(percentile_cont(0.5)  WITHIN GROUP (ORDER BY dispatch_seconds)::numeric, 2) AS dispatch_p50,
    round(percentile_cont(0.95) WITHIN GROUP (ORDER BY dispatch_seconds)::numeric, 2) AS dispatch_p95,
    round(percentile_cont(0.5)  WITHIN GROUP (ORDER BY llm_seconds)::numeric, 2)      AS llm_p50,
    round(percentile_cont(0.95) WITHIN GROUP (ORDER BY llm_seconds)::numeric, 2)      AS llm_p95,
    round(percentile_cont(0.5)  WITHIN GROUP (ORDER BY total_seconds)::numeric, 2)    AS total_p50,
    round(percentile_cont(0.95) WITHIN GROUP (ORDER BY total_seconds)::numeric, 2)    AS total_p95
FROM recent;

-- Reconciliation check: every completed report must satisfy
--   queue + scrape + dispatch + llm == total  (within 0.01s of float rounding).
WITH recent AS (
    SELECT *
    FROM report_stage_timings
    WHERE llm_finished_at IS NOT NULL
    ORDER BY llm_finished_at DESC
    LIMIT :n
)
SELECT
    count(*) FILTER (
        WHERE abs(
            (queue_seconds + scrape_seconds + dispatch_seconds + llm_seconds) - total_seconds
        ) > 0.01
    ) AS unreconciled_reports,
    count(*) FILTER (WHERE queue_seconds < 0 OR scrape_seconds < 0 OR llm_seconds < 0)
        AS negative_duration_reports
FROM recent;
