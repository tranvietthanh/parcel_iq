# ParcelIQ — Architecture Review

**Date:** 2026-11-25
**Scope:** Hot spots of the last 12 commits — `services/llm-parser-worker`, `services/public-api`, `services/admin-backend`, `services/scraper-worker`, `apps/public-web`, `shared/pdf-renderer`, `shared/py-types`, configuration surfaces
**Visual report:** [`architecture_review_25112026.html`](./architecture_review_25112026.html) — before/after diagrams per candidate
**Total findings:** 8 deepening candidates (`ARCH-1`…`ARCH-8`) + 8 flagged defects (`DEF-1`…`DEF-8`)
**Method:** Static analysis only. No tests run, no services started, no runtime behaviour observed. Line numbers refer to the working tree at `f359005` **plus uncommitted edits** (LLM worker token budget, Makefile, K8s configmap, untracked beat manifest).

Vocabulary follows the shared design language: **module** (anything with an interface and an implementation), **interface** (everything a caller must know, not just signatures), **depth** (behaviour per unit of interface learned), **seam** (where behaviour can be altered without editing there), **adapter**, **leverage**, **locality**. The **deletion test** asks: if this module vanished, would complexity vanish (pass-through) or reappear across N callers (earning its keep)?

Standing decisions respected (not re-litigated here): four-state report lifecycle; post-download credit debit and its accepted race; ledger + wallet snapshot; admin Server Actions with no ingress; lite-for-anonymous / credits-at-download product model; no vendor SDKs; ABC-plus-registry provider convention; no CI/CD pipeline. Sources: `openspec/changes/archive/*/design.md`, `plans/260905-2319-ingestion-report-improvements/plan.md`. There is no `GLOSSARY.md` and no `docs/adr/`.

---

## Table of Contents

1. [Finding Index](#finding-index)
2. [Deepening Candidates](#deepening-candidates)
   - [ARCH-1 · Give the report document a typed seam](#arch-1--give-the-report-document-a-typed-seam--strong)
   - [ARCH-2 · Give the report lifecycle one module](#arch-2--give-the-report-lifecycle-one-module--strong)
   - [ARCH-3 · Type the provider seam's error contract](#arch-3--type-the-provider-seams-error-contract--worth-exploring)
   - [ARCH-4 · Make the LLM budget one interface](#arch-4--make-the-llm-budget-one-interface--worth-exploring)
   - [ARCH-5 · Collapse the report PDF protocol into one module](#arch-5--collapse-the-report-pdf-protocol-into-one-module--strong)
   - [ARCH-6 · One full report download module on the web](#arch-6--one-full-report-download-module-on-the-web--strong)
   - [ARCH-7 · Make settings one module with derived surfaces](#arch-7--make-settings-one-module-with-derived-surfaces--worth-exploring)
   - [ARCH-8 · Delete the pass-throughs the deletion test condemns](#arch-8--delete-the-pass-throughs-the-deletion-test-condemns--strong)
3. [Flagged Defects](#flagged-defects)
4. [Follow-up Action Plan](#follow-up-action-plan)
5. [Decisions Needed Before Starting](#decisions-needed-before-starting)
6. [Positive Observations](#positive-observations)

---

## Finding Index

| ID | Finding | Strength / Severity | Dependency category |
|---|---|---|---|
| ARCH-1 | Report document crosses four readers as an untyped dict | Strong | in-process |
| ARCH-2 | Report lifecycle enacted by 11 SQL sites in 4 services | Strong | ports & adapters |
| ARCH-3 | Provider error contract is a set of message prefixes | Worth exploring | mock |
| ARCH-4 | LLM budget protocol lives in the caller; bucket duplicated | Worth exploring | ports & adapters |
| ARCH-5 | PDF cache protocol re-implemented at 3 sites; two lite paths | Strong | local-substitutable |
| ARCH-6 | Full report download implemented twice; warning in one copy | Strong | in-process |
| ARCH-7 | Settings: four classes plus an `os.getenv` path; drift unchecked | Worth exploring | in-process |
| ARCH-8 | Re-export shims and unused helpers add hops, absorb nothing | Strong | in-process |
| DEF-1 | `check_dlq` defeats the midnight quota retry | High (latent at defaults) | — |
| DEF-2 | `retry_count` never reset; permanent DLQ ineligibility | High | — |
| DEF-3 | Lite PDF: no escaping, crashing format specs, wrong schools shape, no tests | High | — |
| DEF-4 | `REPORT_PDF_BUCKET` has two different defaults | Medium | — |
| DEF-5 | `DAILY_GRANT` ledger entries never written; pre-flight skips day reset | Medium | — |
| DEF-6 | `admin_activity_log` written by one router only | Medium | — |
| DEF-7 | `"429"` substring classifier; inert Celery conf keys asserted by a test | Low | — |
| DEF-8 | Removed state-refresh task survives; robots/throttle gaps in `BaseAdapter` | Low | — |

---

## Deepening Candidates

### ARCH-1 · Give the report document a typed seam — **Strong**

**Files:**
`shared/py-types/parceliq_types/llm_output.py` (201 ln), `scraped_data.py` (42 ln, **0 importers**) ·
`services/public-api/app/schemas/property.py:10-31` · `app/routers/properties.py:491-730` · `app/routers/saved.py:16,100-125` ·
`services/admin-backend/app/routers/reports.py:139-178` ·
`apps/public-web/types/index.ts:92-109` · `components/property/PropertyDetail.tsx` · `components/property/PropertySeoContent.tsx` ·
`shared/pdf-renderer/pdf_renderer/full_report.py`, `lite_report.py`

**Evidence:**

```python
# services/public-api/app/schemas/property.py:19-27 — every section is a bag
education: dict | None = None
connectivity: dict | None = None
risk_factors: dict | None = None
zoning_and_planning: dict | None = None
demographic_snapshot: dict | None = None
```

```ts
// apps/public-web/types/index.ts:100-104 — the same bags on the client
education: Record<string, unknown> | null;
connectivity: Record<string, unknown> | null;
```

- `parceliq_types` is imported **only** by `llm-parser-worker` (its `app/schemas` shims, two scripts, two tests). Zero imports in public-api, admin-backend, scraper-worker, pdf-renderer — despite `docs/01-system-architecture.md:472` claiming public-api and admin-backend read these models.
- Defensive-construct counts (`??`, `String(`, `asRecord/asList`, `Array.isArray`): the four sections typed in the parity commit (Narrative, Trend, ROI, Infrastructure; 567 ln) carry **3**; the two renderers of the five untyped sections (1092 ln) carry **97**.
- Shape mismatch with silent data loss: `lite_report.py:310-312` expects `nearby_schools` as a list; `scraper-worker/app/tasks.py:132` + `services/schools_enrichment.py:139` write `{"schools_by_type": …, "total_count": …}`. The lite schools section therefore always renders "No school data available".
- `saved.py:16` imports `_build_detail_sections, _normalize_insights` — private helpers of another router.

**Problem:** The report document crosses four readers as an untyped dict, so each reader re-derives its shape and guards against every historical variant.

**Deepening:** Make the shared models the seam. Validate once on read, project typed sections inside one module, and derive or check the TS types from it. Readers hold types, not guesses.

**Wins:** locality — shape decided in one module; leverage — one model, four readers; ~97 client guards become unnecessary; the interface becomes the test surface; silent shape mismatches become errors; matches the documented architecture.

**Deletion test:** Deleting the guards reappears complexity at four readers. Deleting the shared model today changes nothing — it is already bypassed, which is precisely the defect.

- [ ] Follow-up: agree the section types, then move projection behind them (see [plan](#follow-up-action-plan)).

---

### ARCH-2 · Give the report lifecycle one module — **Strong**

**Files:**
`services/public-api/app/routers/properties.py:442-461` · `services/admin-backend/app/routers/properties.py:427-430` ·
`services/scraper-worker/app/services/db.py:52-124` ·
`services/llm-parser-worker/app/tasks.py:122,173-190,246,265,296,313,457` and `:404-475` (`check_dlq`) · `app/celery_app.py:44-47` ·
`shared/db-migrations/versions/005,020,023`

**Evidence — 11 hand-written transition sites in 4 services:**

| Service | Site | Transition |
|---|---|---|
| public-api | `properties.py:445-455` | `QUEUING` upsert; clears 5 columns, **not** `retry_count` |
| admin-backend | `properties.py:427-430` | `QUEUING` upsert; different column set |
| scraper-worker | `db.py:62-68` | `PROCESSING` upsert; clears `error_message` |
| scraper-worker | `db.py:115-121` | `FAILED`, guarded by `status IN ('QUEUING','PROCESSING')` |
| llm-parser-worker | `tasks.py:122` | `PROCESSING` |
| llm-parser-worker | `tasks.py:173-180` | `READY` |
| llm-parser-worker | `tasks.py:246,265,296,313` | `FAILED` ×4, unguarded, verbatim copies |
| llm-parser-worker | `tasks.py:457` | `FAILED` (DLQ exhaustion) |

```python
# services/llm-parser-worker/app/tasks.py:434 — the only writer of retry_count
SET retry_count = retry_count + 1,
```

**Problem:** A four-state lifecycle is enacted by hand-written SQL in four services with no module owning it; the two recovery mechanisms (DLQ re-dispatch and quota countdown) contradict each other (DEF-1).

**Deepening:** One lifecycle module behind a small interface of named events (`queue`, `start`, `ready`, `fail`, `recover`). Callers name an event; the module owns the SQL, the guards, the counter reset and the recovery policy.

**Wins:** locality — one place for status rules; recovery and retry stop colliding; `retry_count` reset becomes possible; tests assert transitions instead of scanning SQL text; two divergent upserts become one.

**Constraint:** Migration `020_single_report_per_property` supersedes the spec's "retain the old FAILED row". Keep one row per property; this candidate is about *who writes it*, not cardinality.

- [ ] Follow-up: fix DEF-1 and DEF-2 first on an independent track; then extract the module.

---

### ARCH-3 · Type the provider seam's error contract — **Worth exploring**

**Files:** `services/llm-parser-worker/app/services/providers/base.py:13-21` · `openai_provider.py` (108 ln) · `anthropic_provider.py` (82 ln) · `google_provider.py` (91 ln) · `app/tasks.py:232,258,277`

**Evidence:**

```python
# base.py:13-21 — the whole interface; no Raises section
def generate_json(self, system_prompt: str, user_prompt: str, *,
                  temperature: float = 0.0, max_tokens: int = 32000) -> str: ...
```

```python
# tasks.py:232 — the real contract, discovered only here
if "RATE_LIMIT" in err_msg or "429" in err_msg:
```

- ~25 lines of HTTP plumbing repeated per adapter (`session.post(timeout=300)`, `raise_for_status` + log, `resp.json()`): openai 71-78, anthropic 58-65, google 65-72. ~15 lines genuinely vary.
- Drift: `max_tokens` default 32000 (base, openai) vs 8192 (anthropic, google); auth on session (openai 29-35) vs per-request headers (anthropic 44-48, google 50-53); empty result coded `PROVIDER_NO_CANDIDATES` (google 76) vs uncoded `"No choices returned from OpenAI API"` (openai 81).
- `temperature` is never passed at any of the 4 non-test call sites.
- `PROVIDER_NO_CANDIDATES` and the uncoded OpenAI empty case fall through to generic retry (3×) while `PROVIDER_NO_CONTENT` is terminal.

**Problem:** The interface documents no error modes, so the contract is a set of message prefixes shared by hand; adapters pick strings to satisfy the classifier and the classifier encodes per-provider semantics. The leak runs both ways.

**Deepening:** Declare typed errors on the base (`RateLimited`, `Truncated`, `NoContent`, `Blocked`), move the repeated plumbing into it, leave only what varies per adapter. Three adapters already justify the seam.

**Wins:** interface shrinks while the base absorbs plumbing; the `"429"` false positive (DEF-7) becomes impossible; retryable-vs-terminal decided once; the 20 adapter tests keep their single patch point (`requests.Session.post`); 429/5xx/timeout become testable.

- [ ] Follow-up: design the error taxonomy with ARCH-2's failure policy so classification lives in one place.

---

### ARCH-4 · Make the LLM budget one interface — **Worth exploring**

**Files:** `services/llm-parser-worker/app/services/rate_limiter.py` (119 ln) · `app/tasks.py:142-152` ·
`services/scraper-worker/app/services/scraper_rate_limiter.py:27-63` · `app/adapters/base.py:60-66` ·
`services/admin-backend/app/routers/stats.py:24-37` · `app/config.py:43`

**Evidence:**

```python
# app/tasks.py:142-152 — the protocol lives in the caller's ordering
if is_daily_quota_exhausted(): raise RuntimeError(...)
wait_for_token()
raw_json_str = llm_client.generate_json(...)
record_llm_request()
```

```python
# rate_limiter.py:101 — the ordering rule is a docstring
"""Call ONLY after a successful provider response — counts real usage."""
```

```python
# admin-backend/app/routers/stats.py:26-29 — the key name copied by hand
today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
key = f"llm:daily_count:{today}"
daily_limit = settings.LLM_DAILY_QUOTA
```

- `get_daily_usage()` (`rate_limiter.py:111`) has **0 production callers**; admin-backend re-implements it.
- The WATCH/MULTI token bucket is duplicated in scraper-worker (37 ln, unbounded wait); its docstring admits "similar to the LLM worker's rate limiter".
- Three failure policies for one dependency: quota check fails open (`rate_limiter.py:94-96`); LLM bucket fails closed; `BaseAdapter.fetch_json` proceeds unthrottled when the limiter raises.
- `services/public-api/app/core/rate_limit.py` is unrelated (inbound slowapi keyed by verified Clerk `sub` or IP) — do not merge it with this.

**Problem:** Four functions whose correct order is documented only in a docstring and enforced only by the caller; the same bucket exists twice; a second service couples to a Redis key name.

**Deepening:** One interface that reserves, calls and records (`with budget(): …`), plus `usage()` so admin-backend stops reading Redis by hand. The scraper bucket becomes the same module with a different key.

**Wins:** the interface is the test surface; ordering can no longer be got wrong at a call site; bucket written once; one failure policy; call-order tests become behaviour tests.

**Decide first:** at the defaults the quota is unreachable — 60 RPM × 1440 min = 86,400 < `LLM_DAILY_QUOTA=100000`. Deepening an inert guard is wasted unless the quota is meant to bind. Respect the deliberate `llm_quota`/`gemini_quota` dual-emit window until it closes.

- [ ] Follow-up: decide whether the daily quota should bind; then extract.

---

### ARCH-5 · Collapse the report PDF protocol into one module — **Strong**

**Files:** `shared/pdf-renderer/pdf_renderer/full_report.py` (1471 ln) · `lite_report.py` (415 ln) · `storage.py` (85 ln) ·
`services/public-api/app/routers/properties.py:132-147,280-306` · `services/admin-backend/app/routers/reports.py:146-195` ·
`services/admin-backend/app/services/report_pdf_storage.py` (24-line re-export)

**Evidence — the same five steps at three call sites:**

```python
# public-api properties.py:294-306 (full); :132-147 (lite); admin reports.py:180-195
object_key = build_report_pdf_object_key(str(report_id), "full")
exists = await run_in_threadpool(report_pdf_exists, object_key)
if exists: pdf_data = await run_in_threadpool(get_report_pdf_bytes, object_key)
else:
    pdf_data = await run_in_threadpool(generate_report_pdf_bytes, ...)
    await run_in_threadpool(put_report_pdf_bytes, object_key, pdf_data)
```

- Enrichment with `_raw_demographics_time_series` and `_property_location` copied verbatim: public-api 280-291, admin 168-178. JSONB `str → dict` normalisation duplicated: public-api `_normalize_insights` 491-506, admin 146-166.
- Escaping landed in one of two modules: `_esc` has 17 uses in `full_report.py`, **0** in `lite_report.py`, which feeds raw values to `Paragraph` at `:200`, `:220`, `:328` (DEF-3).
- Scaffolding copied between the two: 14 colour constants, `make_styles` (diff 13 of 92 lines), header/footer, doc template, `divider`, `section_title`, `two_col_table`.
- Two lite implementations: `generate_lite_pdf_bytes(raw_data, address)` (the anonymous production path) and `generate_report_pdf_bytes(..., variant="lite")` (admin path + tests). **No test imports the former.**
- `storage.py` reads `os.getenv("REPORT_PDF_BUCKET", …)` five times and holds a manual `_RENDERER_VERSION = "v2"` bump.

**Problem:** The renderer's interface is a five-step cache protocol that three call sites re-implement, and "lite" has two implementations with different safety properties.

**Deepening:** One module taking `(report_id, variant)` that owns normalise, enrich, key, cache, render, escape and store. A MinIO stand-in makes it testable end to end.

**Wins:** locality — escaping fixed once; one lite path; cache version bump in one place; tests hit one interface; delete a 24-line re-export shim.

- [ ] Follow-up: fold DEF-3 into this work so the escaping fix and its tests land together.

---

### ARCH-6 · One full report download module on the web — **Strong**

**Files:** `apps/public-web/components/property/PropertyDetail.tsx` (854 ln · 12 `useState` · 5 `useEffect`) ·
`components/property/PropertyDownloadActions.tsx` (218 ln · 6 `useState`) · `PropertySeoContent.tsx:235` · `components/map/SharedMapView.tsx:122` ·
`lib/api.ts` · `lib/api-server.ts` · `app/my-properties/page.tsx:334-341`

**Evidence — the same flow written twice:**

| Block | PropertyDetail | PropertyDownloadActions |
|---|---|---|
| `getFilenameFromContentDisposition` | 37-41 | 17-21 (verbatim) |
| `consumeTurnstileToken` + Turnstile widget | 174-181, 459-466 | 63-67, 147-154 |
| anonymous lite quota (localStorage) | 277, 357 | 43, 94 |
| lite download | 326-369 | 69-104 |
| wallet fetch | 286-294 (`api.get`) | 50-59 (raw `fetch`) |
| **precheck + duplicate warning modal** | 421-443, 61-113 | **absent** |
| full download | 373-419 | 106-143 |

- `PropertyDownloadActions` is rendered only by `PropertySeoContent.tsx:235` (the property permalink page); `PropertyDetail` by the map panel. The spec's "duplicate downloads SHALL show a warning before debit" therefore holds on one entry point only.
- `WalletSummary` declared twice with different fields (4 vs 2). 9 of 11 `fetch(` sites bypass both client modules.
- `GET /api/saved` returns a bare array (`saved.py:88`) while the client expected `{items}`; commit `9900d5b` made the client accept both shapes instead of fixing the contract. The Requested tab uses `{items, pagination}` — two envelope conventions in one page.
- `Idempotency-Key: crypto.randomUUID()` is generated per click in both copies, so the server's idempotency guard never deduplicates anything in practice.

**Problem:** Two modules implement the same download flow and a product rule lives in only one of them.

**Deepening:** One download module owning precheck, warning, quota, turnstile and wallet; both entry points call it. `PropertyDetail` stays (the SEO design's non-goal); only the flow moves.

**Wins:** locality — the warning rule once; ~200 duplicated lines removed; quota logic 4 sites → 1; one response envelope per endpoint; the flow becomes testable without rendering.

- [ ] Follow-up: extract the module; add a test asserting the warning on both entry points.

---

### ARCH-7 · Make settings one module with derived surfaces — **Worth exploring**

**Files:** `services/public-api/app/config.py` (105 ln) · `services/llm-parser-worker/app/config.py` (87) · `services/admin-backend/app/config.py` (76) · `services/scraper-worker/app/config.py` (63) ·
`shared/pdf-renderer/pdf_renderer/storage.py:22,41,54,66,79` · `.env.example` · `services/*/.env.example` · `infra/k8s/secrets.example.yaml` · `infra/k8s/configmap.yaml`

**Evidence:**

```python
# identical in all four Settings classes
model_config = {"env_file": ".env", "extra": "ignore"}
```

- Same validator name `_reject_insecure_defaults_in_production`, same `"devpassword" in self.DATABASE_URL` check, same `DATABASE_URL`/`REDIS_URL` defaults, same `asyncpg_dsn`/`psycopg2_dsn` replace trick.
- `ENVIRONMENT` defaults to `"production"` in public-api and llm-parser-worker but `"development"` in admin-backend and scraper-worker — the fail-closed decision is opt-out in two services and opt-in in two. (In-cluster the configmap sets it uniformly.)
- A fifth config path bypasses Settings: `storage.py` reads `os.getenv` five times. `admin-backend/app/config.py:36-40` admits its image-enrichment fields exist "for documentation and discoverability only".
- `REPORT_PDF_BUCKET`: code default `property-reports`, admin default `property-report-pdfs`, public-api `.env.example` `property-reports` (DEF-4).
- **Live proof:** the uncommitted `LLM_MAX_OUTPUT_TOKENS` change landed in `app/config.py:29` and `infra/k8s/configmap.yaml:26` only — absent from root `.env.example`, the worker's `.env.example`, `secrets.example.yaml` and docs. `extra:"ignore"` means nothing complains. The ingestion plan's red team logged this exact failure mode for an earlier env-var rename.

**Problem:** Adding one setting means editing up to six surfaces by hand, and a fifth config path bypasses Settings entirely.

**Deepening:** One settings base with per-service fields and one safety policy; derive the example surfaces from the declarations and check agreement with a local test or make target.

**Wins:** locality — one safety policy; one default per knob; drift becomes a test failure; the renderer stops reading `os.getenv`; a new setting is one edit, not six.

**Constraint:** "no CI/CD pipeline" is a standing non-goal of the K8s deployment design — the agreement check must be local, not a pipeline gate. `secrets.example.yaml` is a human reference only (the secret is applied via `--from-env-file=.env`).

- [ ] Follow-up: add the drift check first (cheap, catches the current gap), then unify the base.

---

### ARCH-8 · Delete the pass-throughs the deletion test condemns — **Strong**

**Files / evidence:**

| Module | Lines | Callers | Deletion test |
|---|---|---|---|
| `public-api/app/services/property_service.py` | 16 | 0 | complexity vanishes |
| `public-api/app/services/email_service.py` | 31 | 0 | vanishes; the worker's copy is the live one |
| `public-api/app/routers/properties.py::_transform_raw_data_for_pdf` | 43 | 0 | vanishes |
| `public-api/app/routers/properties.py::_build_teaser` | 30 | 0 (+6 tests) | kept alive only by its tests; reads `risk_factors.flood_risk`, a shape the API no longer produces |
| `public-api/app/core/credits.py::_reconcile_day` | 25 | 0 | its SQL is inlined at 2 sites instead |
| `public-api/app/core/credits.py::_advisory_lock_key` | 10 | 0 | "documentation purposes only" |
| `llm-worker/app/services/llm_client.py` | 7 | 3 | a name for a name; 13 patch sites; a test asserts the shim is a shim |
| `admin-backend/app/services/report_pdf_storage.py` | 24 | 1 | pure re-export |
| `shared/py-types/parceliq_types/scraped_data.py` | 42 | 0 | use it (ARCH-1) or delete it |

Also: `providers/__init__.py:26-45` is an if-chain that bypasses its own registry, and `:47` is an unreachable `raise`. A provider name is enumerated in five code places (config `Literal`, three validator branches, registry, if-chain, `scripts/verify_llm_live.py:75-97`).

**Problem:** Re-export shims and unused helpers add hops and patch targets without absorbing complexity.

**Deepening:** Delete what has no callers, collapse the shims, table-drive the registry so a provider name lives in one place.

**Wins:** interface shrinks immediately; fewer places to look per concept; 13 patch targets become 1; tests stop asserting shims are shims; cheap and reversible.

**Time-gated:** the `gemini_quota` dual-emit and its alias are a deliberate compatibility window — leave until it closes. The public-api email copy is dead, so deleting it does not revisit the decision to duplicate.

- [ ] Follow-up: do this in the same pass as ARCH-1.

---

## Flagged Defects

Verified by reading; none executed. These are fix tracks, not refactor prerequisites (except where noted).

### DEF-1 · `check_dlq` defeats the midnight quota retry — **High** (latent at default config)

`services/llm-parser-worker/app/tasks.py:277-291` vs `:404-475`; beat every 15 min at `celery_app.py:44-47`.
A quota-stalled report stays `PROCESSING`; the touch at `:280-285` buys 10 minutes while the countdown is up to 24 h. `check_dlq` re-dispatches it every ~15 min, increments `retry_count` to 5, then marks it `FAILED` ("Exhausted DLQ retries"). The queued midnight copies still fire: up to ~6 paid LLM calls and up to ~6 emails for one report.
Latent while the quota is unreachable (ARCH-4). Note beat has **no committed manifest**; the untracked `infra/k8s/apps/llm-parser-beat.yaml` adds one. Without beat, stuck `PROCESSING` reports are never recovered at all — the opposite failure.
**Direction:** one recovery owner (ARCH-2); make the DLQ aware of pending countdown retries, or store the retry ETA on the row.

### DEF-2 · `retry_count` never reset — **High**

`tasks.py:434` is the only writer; `public-api/app/routers/properties.py:442-461` clears five columns on re-request but not this one. After five lifetime DLQ retries a property is permanently ineligible for recovery; a crashed worker leaves it `PROCESSING` forever. The `READY` update (`:173-190`) also leaves a stale `error_message`.
**Direction:** reset on re-request and on `READY`, inside the lifecycle module.

### DEF-3 · Lite PDF: no escaping, crashing formats, wrong shape, no tests — **High**

`shared/pdf-renderer/pdf_renderer/lite_report.py:200,220,263,328,329`.
No XML escaping on the anonymous path (`Paragraph(str(v))`, raw address, raw school name). `f"{…:,}"` and `f"{…:.2f}"` raise on `None` or string values. Expects `nearby_schools` as a list while the scraper writes a dict, so the schools section never renders. Zero tests import `generate_lite_pdf_bytes`; the "lite" test exercises `full_report`'s variant instead.
**Direction:** fold into ARCH-5; add a test for the production lite path with malformed and None values.

### DEF-4 · `REPORT_PDF_BUCKET` has two different defaults — **Medium**

`storage.py:22,41,54,66,79` default `property-reports`; `admin-backend/app/config.py:33` default `property-report-pdfs`; `public-api/.env.example:43` uses the former, root/admin examples and `secrets.example.yaml:44` the latter. Locally, admin cache invalidation can target a different bucket than public-api reads. In-cluster both read the same secret, so production is consistent.
**Direction:** one default, one source (ARCH-7).

### DEF-5 · `DAILY_GRANT` never written; pre-flight skips the day reset — **Medium**

`public-api/app/core/credits.py:305-350` (`grant_daily_credits`) has no callers, so daily grants never appear in the ledger although the spec requires every credit movement logged. `get_spendable_credits` (`:66-83`) does not reconcile the AU day, so the download pre-flight can 403 after midnight until `/credits/me` reconciles.
**Direction:** call the grant during reconciliation; reconcile inside every read path. Outside the deepening candidates; the credit flows were previously reviewed as sound, so treat these as new observations to confirm.

### DEF-6 · `admin_activity_log` written by one router only — **Medium**

`services/admin-backend/app/routers/data_sources.py:122,200,240` are the only writers, though `X-Admin-User-Id` is plumbed through every Server Action (`lib/admin-action.ts`). Report deletion, force-scrape and credit top-up are not audited.
**Direction:** log at the request seam (dependency/middleware), not per router.

### DEF-7 · `"429"` substring classifier; inert Celery conf keys — **Low**

`llm-worker/app/tasks.py:232` matches any message containing `429` (e.g. a price in a validation error). `celery_app.py:25-26` sets `task_default_retry_delay` / `task_max_retries`, which Celery 5.6.2 never reads (verified by grepping the installed package); `tests/unit/test_celery_config.py:50-54` asserts them anyway. The decorator values are the live ones.
**Direction:** typed errors (ARCH-3); delete the inert conf keys and their test.

### DEF-8 · Removed state-refresh survives; robots/throttle gaps — **Low**

`llm-worker/app/tasks.py:328-392` (`trigger_state_refresh`) and its two beat entries survive although the on-demand design's Decision 7 removed them. Robots compliance is enforced on the browser/council path only (`browser_base.py`, `council/generic_html.py`), not in `BaseAdapter.fetch_json`, which also proceeds unthrottled when the limiter raises (`base.py:60-66`).
**Direction:** delete the task and entries, or record why they stay; decide whether robots belongs in the base.

---

## Follow-up Action Plan

Sequenced so each step is independently shippable. Checkboxes are the tracking surface; update them as work lands.

**P0 — defect track, no refactor required**
- [ ] DEF-1: stop `check_dlq` re-dispatching reports with a pending quota countdown; add a regression test for the collision.
- [ ] DEF-2: reset `retry_count` on re-request and on `READY`; clear stale `error_message`.
- [ ] DEF-3: escaping + safe formatting + schools shape in the production lite path; first tests for `generate_lite_pdf_bytes`.

**P1 — the typed seam (top recommendation)**
- [ ] ARCH-1: agree section types; validate on read; project inside one module; derive/check TS types.
- [ ] ARCH-8: delete zero-caller helpers and shims in the same pass; table-drive the provider registry.
- [ ] ARCH-6: extract the web download module; assert the duplicate warning on both entry points.

**P2 — consolidate the writers**
- [ ] ARCH-5: one PDF module owning the cache protocol; one lite path; cache-version bump in one place.
- [ ] ARCH-2: extract the lifecycle module now that DEF-1/DEF-2 are fixed.

**P3 — policy and config**
- [ ] ARCH-3: typed provider errors + shared plumbing (design together with ARCH-2's failure policy).
- [ ] ARCH-4: decide quota binding first; then one budget interface; retire the hand-copied Redis key in admin-backend.
- [ ] ARCH-7: add the settings-drift check (catches the current `LLM_MAX_OUTPUT_TOKENS` gap), then unify the base.
- [ ] DEF-4, DEF-5, DEF-6, DEF-7, DEF-8: fold into the above where they share a seam; otherwise small standalone fixes.

**Suggested first move:** ARCH-1 + ARCH-8 together. The model already exists and the architecture doc already claims it is shared, so this makes code match documented design; it is in-process, testable without a network, and it shrinks ARCH-5 and ARCH-6 as a side effect.

---

## Decisions Needed Before Starting

1. **Should the LLM daily quota bind?** At defaults it cannot be reached (86,400 < 100,000). ARCH-4 and DEF-1's urgency both depend on this answer.
2. **When does the `gemini_quota` dual-emit window close?** ARCH-8's deletions and ARCH-4's admin coupling are time-gated on it.
3. **One recovery owner:** DLQ re-dispatch vs countdown retry — which survives? (ARCH-2 / DEF-1.)
4. **Keep `trigger_state_refresh`?** The on-demand design removed it; beat is only now getting a manifest. Delete or record the reason.
5. **Robots in `BaseAdapter`?** Compliance is currently per-adapter on the browser path only (DEF-8); legal-compliance doc claims "before every scrape".

---

## Positive Observations

Worth preserving as patterns:

- **`build_user_prompt`** (`llm-worker/app/prompts/user_prompt.py`): 676 lines behind `(address, raw_data) -> str`, 26 tests, zero patches. A genuinely deep module.
- **`LlmOutput` + `compute_confidence`** (`shared/py-types`): 23 tests through the interface, zero patches. The model is sound; the defect is that readers bypass it (ARCH-1).
- **Adapter tests' seam choice:** the 20 provider-adapter tests patch only `requests.Session.post` — the right seam for a true third party.
- **`adminAction`** (`apps/admin-web/lib/admin-action.ts`): fail-closed token check, Clerk session + org verification, actor forwarding and error normalisation in 61 lines. Deep for its size; keep it as the mandated seam.
- **`debit_credit`** (`public-api/app/core/credits.py:187-302`): advisory lock, idempotency guard, day reconciliation, daily-first ordering and ledger write behind one boolean-returning interface. The duplication is in the *other* paths, not here.
- **Parameterised SQL throughout** and `LEFT JOIN LATERAL … LIMIT 1` for latest-per-property: correct, index-friendly patterns.
- **Migration discipline:** sequential, down-revision-linked Alembic migrations with explicit `downgrade()`.

---

*Review produced from static analysis of the working tree. No runtime testing performed. Companion visual report: [`architecture_review_25112026.html`](./architecture_review_25112026.html).*