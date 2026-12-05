---
title: "Phase 4: Deterministic Assembly & LLM Gating"
status: in-progress
priority: P1
effort: "2d"
dependencies: [3]
---

# Phase 4: Deterministic Assembly & LLM Gating

## Goal

Build the `LlmOutput` shape from already-structured scrape data in Python, and call the LLM only when genuinely unstructured council text exists.

## Why

The model currently re-extracts zoning, overlays, flood/bushfire, NBN and ABS demographics that adapters already return as JSON, and invents three ROI scenarios. For a property with no council config that call adds nothing but latency, cost and fabrication risk.

## Verified constraint

`apps/public-web/components/property/RoiScenariosSection.tsx` returns `null` when `scenarios` is empty and no disclaimer exists, and renders the disclaimer when present. A disclaimer-only ROI block (`{"disclaimer": "...", "scenarios": []}`) is therefore safe with **no frontend change**. `RoiScenarios`' validator only requires a disclaimer of at least 10 characters.

## Files to Create / Modify

- Create: `services/llm-parser-worker/app/services/assembler.py`
- Create: `services/llm-parser-worker/app/services/roi.py`
- Modify: `services/llm-parser-worker/app/tasks.py` (gate + merge)
- Modify: `shared/py-types/parceliq_types/confidence.py` (ignore sections with no source)
- Create: `services/llm-parser-worker/scripts/compare_assembler.py`
- Create: `services/llm-parser-worker/tests/unit/test_assembler.py`
- Create: `services/llm-parser-worker/tests/unit/test_roi.py`
- Create: `services/llm-parser-worker/tests/fixtures/raw_scrape_*.json`

## Tasks & Steps

1. Write `assembler.py` with a single public function `assemble_llm_output(raw_data: dict) -> LlmOutput`. It maps:
   - `zoning_and_planning` from `zoning_code`, `zoning_label`, `lga_name`, `overlays[*].code`, `heritage_overlay`. **`heritage_overlay` maps to `heritage_area`** — that is the field name on `ZoningAndPlanning` (`llm_output.py:43`).
   - `risk_factors.flood` / `.bushfire` from `flood_risk` / `bushfire_risk`, wrapped as `RiskEntry(risk=..., detail=..., confidence_score=...)`. `crime_density` stays `null` with `confidence_score = 0.0` (known data gap, per `AGENTS.md`).
   - `connectivity` from the `nbn` dict (`tech_type` → `nbn_tech_type`, `service_status`, `tech_change_status`, `target_eligibility_quarter`), mapped to the `Literal` enum; unknown values become `null`.
   - `demographic_snapshot` from `demographics.latest` plus `demographics.lga_name` / `latest_year`, with `source` from `demographics.source`.
   - **`education` from `nearby_schools`** — this is the correct target, not `infrastructure`. The enrichment returns `{"schools_by_type": {...}, "total_count", "search_radius_km"}` (`schools_enrichment.py:144–148`), and each school already carries `name`, `distance_km`, `in_catchment`, `enrolments`, `sector` — exactly `SchoolEntry` (`llm_output.py:168–175`). Map `schools_by_type["Primary"]` → `primary_schools` and `["Secondary"]` → `secondary_schools`; anything else is dropped. Leave `nearby_schools_summary` `null` (narrative is a model concern).
   - `infrastructure` stays `[]`. There is no transport, health or commercial data source, and `InfrastructureItem` requires a free-text `description` that only the model can write. Do not synthesise one.
   - `roi_scenarios` from `roi.py`.
2. Apply this confidence table to **every** section — all `confidence_score` fields are required under `strict=True`, so an omitted value fails validation:

   | Section | Source | `confidence_score` |
   |---|---|---|
   | `zoning_and_planning` | `zoning_code` present | `1.0` |
   | `zoning_and_planning` | `zoning_code` absent | `0.0` |
   | `risk_factors.flood` | `flood_risk` classifier output | `0.8` |
   | `risk_factors.bushfire` | `bushfire_risk` classifier output | `0.8` |
   | `risk_factors.crime_density` | no source | `0.0` |
   | `connectivity` | NBN `tech_type` present | `1.0` |
   | `connectivity` | absent | `0.0` |
   | `demographic_snapshot` | ABS `latest` non-empty | `1.0` |
   | `demographic_snapshot` | absent | `0.0` |
   | `education` | schools found | `1.0` |
   | `education` | no schools | `0.0` |
   | each `InfrastructureItem` | n/a (list is always empty) | — |
3. Write `roi.py` with `build_roi_scenarios(inputs) -> RoiScenarios`. At launch the output is **disclaimer-only** (`{"disclaimer": "<legal text>", "scenarios": []}`) because no data source provides per-property price or rent. Implement and unit-test the three-scenario calculator behind the same function so the seam is proven and switching on a valuation source later changes only the input mapping — do not wire it to invented values. Log a machine-readable reason when inputs are absent. **Never invent an assumption.**
4. Change `compute_confidence()` in `shared/py-types/parceliq_types/confidence.py` to average **only sections that carry data**. Today it scores an empty `infrastructure` list as `0.0` and includes it in the mean (`confidence.py:38–42`), so replacing LLM-hallucinated infrastructure with `[]` would drop a well-sourced report from HIGH (≥0.85) to MEDIUM (≥0.65). Skip a section when it has no data at all — an empty list, or a block whose primary fields are all `null` — rather than skipping on score, so a genuinely low-confidence but present value still counts. Assert the intended `overall` value for all four fixtures.
   **Blast radius is one caller:** `compute_confidence` is imported only by `services/llm-parser-worker/app/schemas/confidence.py` (re-export) and called at `app/tasks.py:164`; the public API does not import it. Update `tests/unit/test_confidence_scoring.py` expectations accordingly.
5. In `parse_with_llm`, branch after loading `raw_scraped_data`:
   - If `council_planning_applications_text` and `council_meeting_minutes_text` are both empty → use the assembler, skip the provider entirely, and do not call `record_llm_request()`.
   - Otherwise → build the prompt with the deterministic sections pre-filled and ask the model only for what requires reading council text. Merge with a **path whitelist**; the model may write exactly these and nothing else:
     - `zoning_and_planning.subdivision_potential`
     - `zoning_and_planning.conflict_note`
     - `education.nearby_schools_summary`
     - `narrative.*`
     - `infrastructure` — only here, because council text can legitimately describe a new transport or health project. Every item must carry a `source_url` pointing at the council document; drop any item without one. On the deterministic (no-council-text) path `infrastructure` stays `[]`.
     The model must never write `zoning_code`, `zoning_label`, `lga_name`, `overlays`, `heritage_area`, `flood`, `bushfire`, `crime_density`, `connectivity` or `demographic_snapshot`. Any attempt is dropped and logged.
6. Write `compare_assembler.py`: load the 20 most recent reports, run the assembler against stored `raw_scraped_data`, diff against stored `llm_parsed_insights`, and write `plans/.../reports/assembler-comparison.md` with per-field agreement **and the `overall_confidence` for each report before and after**, so the confidence change is measured rather than assumed.
7. Review the comparison. Fields where the model was materially better are documented; the only acceptable divergences are narrative fields the assembler intentionally leaves `null`.
8. Add fixtures covering: VIC with full zoning + ABS + NBN + schools; NSW with generic state adapter (all nulls); property with no council text; property with council text.
9. Add a test asserting the whitelist: a fake provider returning a modified `zoning_code` must leave the deterministic value intact.

## Verification

```bash
cd services/llm-parser-worker && uv run pytest tests/unit -q
cd services/llm-parser-worker && uv run python scripts/compare_assembler.py --limit 20
```

- `assemble_llm_output()` produces a schema-valid `LlmOutput` for all four fixtures.
- The VIC fixture populates `education.primary_schools` / `.secondary_schools` from `schools_by_type`, and `infrastructure` is `[]`.
- Every section's `confidence_score` matches the table in task 2, and `overall_confidence` is `HIGH` for the fully-sourced VIC fixture (this is the regression guard).
- A no-council-text fixture completes the task with the provider call count unchanged at zero (assert via a fake provider that raises if called).
- `roi.py` with missing inputs returns empty `scenarios` and a non-empty disclaimer; the calculator path returns three scenarios whose maths is asserted against hand-computed values (unit test only — no runtime source supplies inputs at launch).
- The 20-report comparison is reviewed and committed, and confirms launch reports carry a disclaimer-only ROI block.

## Risks

- **Judgement loss.** `subdivision_potential`, `conflict_note` and the education summary genuinely need the model; the gate only removes the call when there is no council text, so these stay model-produced where they can exist. `infrastructure` is empty on the deterministic path by design, and on the council path it is accepted only with a `source_url`.
- **Confidence regression.** `compute_confidence()` currently averages empty `infrastructure` as `0.0`. If the scoring is not changed in the same phase, well-sourced reports fall from HIGH to MEDIUM. Task 4 and the before/after column in the comparison report exist to catch this.
- **Divergent numbers versus historical reports.** Expected: deterministic ROI is the point. Record the comparison so the change is auditable.
- **Enum mismatch on NBN tech type.** Unknown values must map to `null`, not raise; test the mapping table.
- **Missing ROI inputs.** `estimated_value`/`estimated_rent` are known gaps, so launch output is disclaimer-only by decision. The calculator is tested but unwired; that is one accepted piece of code with no runtime caller, and it exists so a future valuation source changes only the input mapping.
- **Empty ROI may read as "no data".** The disclaimer text should say scenarios require a valuation source, so the section is informative rather than looking broken.

## Success Criteria

- [x] A property with no council text completes READY with zero provider calls.
- [x] Deterministic sections are schema-valid and carry the provenance confidence defined in task 2.
- [x] Schools populate `education`; `infrastructure` is empty on the no-council-text path rather than fabricated.
- [ ] `overall_confidence` does not regress against the 20-report baseline.
- [x] ROI never invents an input; launch output is disclaimer-only because no input source exists.
- [x] The ROI calculator is unit-tested and reachable only through an explicit input mapping.
- [ ] The 20-report comparison report is committed and reviewed.
- [x] A provider that tries to overwrite a deterministic field cannot change it (test).
- [x] `LlmOutput` schema and frontend contract unchanged.

## Verification results (2026-12-05)

- `test_no_council_text_completes_without_any_provider_call` proves the zero-provider-call path.
- `test_assembler.py`: schema-valid output (all states), VIC education populated with infrastructure empty, provenance confidence, no fabricated NSW sections, ROI disclaimer-only; `TestMergeWhitelist` proves a model cannot overwrite or wipe deterministic fields.
- `test_roi.py` covers the calculator and the never-invents-inputs behaviour; ROI is deliberately unwired at launch.
- The shared `parceliq_types/llm_output.py` schema is unchanged (only the internal `confidence.py` scoring changed); the app `schemas/llm_output.py` shim merely re-exports the existing `Education`/`SchoolEntry` types, so the schema and frontend contract are intact.
- **Blocked:** the `overall_confidence` regression check and the 20-report assembler comparison need live data (`scripts/compare_assembler.py --limit 20`).
