---
title: "Phase 2: Scraper Outbound Efficiency"
status: in-progress
priority: P1
effort: "0.5d"
dependencies: [1]
---

# Phase 2: Scraper Outbound Efficiency

## Goal

Stop spending outbound calls on the decommissioned NBN adapter and replace the single global 20 RPM bucket with per-host limits that also cover browser navigation.

## Why this ranks first for throughput

At ~5–7 outbound calls per property against one shared 20 RPM bucket, the ceiling is roughly 3 properties/min (~4,300/day). Removing NBN's 2 calls and de-serialising hosts lifts the ceiling to roughly 7,000–9,600/day without adding a pod.

## Files to Create / Modify

- Modify: `services/scraper-worker/app/config.py` (add `ENABLE_NBN_ADAPTER`, `SCRAPER_HOST_RPM`)
- Modify: `services/scraper-worker/app/adapters/runner.py` (filter national adapters)
- Modify: `services/scraper-worker/app/services/scraper_rate_limiter.py` (per-host buckets)
- Modify: `services/scraper-worker/app/adapters/base.py` (`fetch_json` passes the host)
- Modify: `services/scraper-worker/app/adapters/browser_base.py` (throttle navigation and PDF fetches)
- Modify: `services/scraper-worker/app/adapters/council/{tech_one,objective,generic_html}.py` (throttle before `page.goto`)
- Modify: `infra/k8s/configmap.yaml`
- Modify: `services/scraper-worker/.env.example` (if present)
- Create/Modify: `services/scraper-worker/tests/unit/test_scraper_rate_limiter.py`, `tests/unit/test_runner.py`

## Tasks & Steps

1. Add `ENABLE_NBN_ADAPTER: bool = False` to scraper settings. Keep `NbnCoAdapter` in `NATIONAL_ADAPTERS` but filter it out in `run_adapters_parallel` when the flag is false — this preserves the registry as the single mapping while making the default explicit. Do not remove it from the registry: `tests/unit/test_registry.py:33` asserts the list has at least two entries.
2. Change `wait_for_token()` to `wait_for_token(host: str)`; key Redis state as `scraper:rate_limit:{host}:tokens` and `:last_refill`.
3. Add `SCRAPER_HOST_RPM` as a JSON env var parsed into a dict. **Every host defaults to the existing 20 RPM**, e.g. `{"default": 20}`; an unlisted host falls back to `SCRAPER_MAX_RPM`. Do **not** ship higher per-host values. The throughput win comes from removing NBN and de-serialising hosts, not from raising the rate: at 20 RPM per host, VicPlan's 3 calls per property still yield ~6.7 properties/min (~9,600/day), which already clears the 5,000/day target. Any value above 20 RPM is a scraping-politeness decision owned by `docs/07-legal-compliance.md` and requires a recorded sign-off, not a config default.
4. In `BaseAdapter.fetch_json`, derive the host with `urllib.parse.urlparse(url).hostname` and pass it to `wait_for_token`.
5. In `BaseBrowserAdapter`, call `wait_for_token("council")` before each `page.goto`, each PDF fetch, and each form submit in the council subclasses.
6. Update the configmap with the new keys. Keep `SCRAPER_MAX_RPM` as the fallback so existing deployments do not break.
7. Add unit tests: two hosts draw from independent buckets; NBN is excluded when the flag is false and included when true; the browser base calls the throttle.

## Verification

```bash
cd services/scraper-worker && uv run pytest tests/unit -q
```

- `test_runner.py` asserts `NbnCoAdapter` is absent from the default task list and present when `ENABLE_NBN_ADAPTER=true`.
- A rate-limiter test shows host A exhausting its bucket without blocking host B.
- A manual scrape of 5 properties logs zero `places.nbnco.net.au` requests (grep the worker logs).
- Phase 1 timings show `scrape_seconds` p50 reduced versus baseline.

## Risks

- **Per-host limits weaken the single global politeness guarantee.** The old bucket capped *total* outbound rate; per-host buckets cap each host separately, so aggregate traffic rises when several hosts are in flight. This is why every host stays at 20 RPM in this phase: the aggregate only rises to the sum of individually-safe rates, each of which was already the accepted ceiling. Raising any single host is a compliance change, not a tuning change.
- **Browser throttling slows first-page loads for council adapters.** This is intended: it is both a compliance fix and a queue-stability fix. Since no council configs are seeded, it has no launch impact.
- **Registry behaviour change.** The flag is read at task time, not import time, so changing it does not require a pod restart only if settings are re-read; confirm and document the restart requirement.

## Success Criteria

- [x] NBN adapter does not run by default; a test proves both states.
- [x] Rate limiting is per host and covers Playwright navigation.
- [x] No per-host rate exceeds the existing 20 RPM without a recorded compliance sign-off.
- [x] Configmap and `.env.example` document the new variables.
- [ ] Measured `scrape_seconds` improves against the Phase 1 baseline.

## Verification results (2026-12-05)

- `tests/unit/test_runner.py` covers `ENABLE_NBN_ADAPTER` off (default) and on; config, configmap and `.env.example` all say `false`.
- `tests/unit/test_scraper_rate_limiter.py` proves per-host buckets and that no default host exceeds 20 RPM; `browser_base.py` (Playwright) and both council adapters call `wait_for_token()`.
- Configmap + `.env.example` document `SCRAPER_MAX_RPM`, `SCRAPER_HOST_RPM`, `ENABLE_NBN_ADAPTER`.
- **Blocked:** the measured `scrape_seconds` improvement needs the Phase 1 baseline (live run).
