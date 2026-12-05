---
title: Ingestion pipeline performance plan
date: 2026-11-28
summary: "Advisory diagnosis of scraper/LLM pipeline bottlenecks, then a 7-phase plan to instrument, de-serialize outbound calls, gate the LLM and verify capacity."
---

# Ingestion pipeline performance plan

## What happened

Deep-dived the data-ingestion and LLM-parser pipeline, then turned the accepted advice into an executable plan at `plans/261128-0359-ingestion-pipeline-performance/`.

Verified findings from source, not docs:

- LLM worker is 1 replica at `--concurrency 2`; scraper is 1 replica at concurrency 3.
- One shared 20 RPM bucket governs all scraper outbound HTTP (`app/adapters/base.py:62`), so ABS, NBN and VicPlan serialise each other. Browser navigation bypasses it entirely.
- `NbnCoAdapter` still runs for every property (`app/adapters/registry.py:39`) despite being documented as decommissioned.
- The LLM is asked to re-derive zoning, overlays, flood/bushfire, NBN and ABS demographics that adapters already return as structured JSON, and to invent three ROI scenarios.
- No stage timing exists: only `created_at`/`updated_at` on `property_reports`.
- `check_dlq` re-dispatches at 10 minutes while a live task can legitimately run ~9 minutes (`wait_for_token` 240s + provider timeout 300s).

## Decision

The parser model is DeepSeek V4.1 Flash or equivalent, reached through the existing `OpenAIClient` with `OPENAI_BASE_URL`. That demotes LLM concurrency from the top bottleneck to "only if measured latency exceeds 35s", and promotes scraper outbound efficiency to the first throughput lever.

Four validation decisions were taken: deterministic ROI ships disclaimer-only until a valuation source exists; the load test runs on local docker-compose and is recorded as an upper bound; all seven phases run in one pass; the provider endpoint is not verified live, so `LLM_JSON_MODE` defaults to false with a verification script provided.

The plan was red-teamed before handoff. Five defects were fixed in the draft: `llm_started_at` counting rate-limit wait, model output able to overwrite deterministic zoning, a heartbeat column that coupled the limiter to the task, a lock leak on broker failure, and raw model output in logs.

## Next steps

Implement with `/ak-cook plans/261128-0359-ingestion-pipeline-performance/plan.md`. Phase 1 (timing migration) gates the measurement in Phase 7. Phase 4 needs the 20-report assembler comparison reviewed before it is trusted.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
