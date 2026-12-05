---
title: "Phase 3: Provider Hardening"
status: in-progress
priority: P1
effort: "0.5d"
dependencies: [1]
---

# Phase 3: Provider Hardening

## Goal

Make the OpenAI-compatible client reliable, cheap and JSON-reliable against DeepSeek V4.1 Flash or an equivalent endpoint, without adding a new provider class.

## Context

`OpenAIClient` already supports a custom `OPENAI_BASE_URL` (`services/llm-parser-worker/app/config.py:33`), so DeepSeek runs today as `LLM_PROVIDER=openai`. What is missing is JSON mode, a sane token budget, in-process retry and a repair loop. The 32,000-token budget exists because a reasoning model burned it on thinking; a flash model does not.

## Files to Create / Modify

- Modify: `services/llm-parser-worker/app/services/providers/openai_provider.py`
- Modify: `services/llm-parser-worker/app/services/providers/anthropic_provider.py`
- Modify: `services/llm-parser-worker/app/services/providers/google_provider.py`
- Modify: `services/llm-parser-worker/app/services/providers/base.py` (extend the `generate_json` contract)
- Modify: `services/llm-parser-worker/app/config.py` (`LLM_JSON_MODE`, `LLM_MAX_OUTPUT_TOKENS`, `LLM_PROVIDER_MAX_ATTEMPTS`)
- Modify: `services/llm-parser-worker/app/tasks.py` (repair loop, pass `response_format`)
- Modify: `infra/k8s/configmap.yaml`, `infra/k8s/secrets.example.yaml`, `services/llm-parser-worker/.env.example`
- Modify: `services/llm-parser-worker/tests/unit/test_openai_provider.py`

## Tasks & Steps

1. Extend `LlmProvider.generate_json` with `response_format: dict | None = None` **and add the same parameter to all three implementations** (`openai_provider.py:37`, `anthropic_provider.py:24`, `google_provider.py:29`). Anthropic and Google may ignore it; they must still accept it. `tasks.py:147` is the only production call site, and it must not raise `TypeError` when `LLM_PROVIDER` is switched — that is a supported configuration today.
2. In `OpenAIClient`, include `response_format` in the payload when provided. **Default `LLM_JSON_MODE=false`** because the plan does not verify the endpoint live; enabling an unverified feature by default would trade a known-good path for an unknown one. The repair loop and Pydantic validation remain the correctness gate either way.
3. Set `LLM_MAX_OUTPUT_TOKENS` **from the Phase 1 baseline**, not from a guessed constant: use `ceil(1.5 × p99 completion_tokens)`, with a floor of 8,000. Record the observed p50/p95/p99 and the resulting budget in `docs/runbooks/pipeline-baseline.md`. This matters because truncation is a hard failure, not a retry: `PROVIDER_TRUNCATED` sets `status='FAILED'` and re-raises (`tasks.py:256–273`), so a budget set too low converts a slow report into a permanently failed one. Update the parameter default in `base.py:20` and each provider, not only `config.py:29`. Keep the `PROVIDER_TRUNCATED` fail-fast path.
4. Add in-process retry for `429`, `500`, `502`, `503`, `504`: up to `LLM_PROVIDER_MAX_ATTEMPTS` (default 2), exponential backoff with jitter, honouring `Retry-After` when present. Raise the original error after the final attempt so Celery still has a fallback.
5. In `parse_with_llm`, add a one-shot repair: if `LlmOutput.model_validate_json` fails, re-call the provider once with the validation error appended to the user prompt, then fail if it still does not validate. Log only the validation message and a truncated, redacted excerpt.
6. **Fix the existing PII leak on the validation-failure path.** `tasks.py:160` currently raises `ValueError(f"...\nRaw: {raw_json_str[:500]}")`, and the handler persists `err_msg[:1000]` into `property_reports.error_message` — so raw model output, which may contain council-text names and addresses, is stored in the database and shown in the admin console. Remove the `Raw:` fragment entirely and redact before persisting `error_message`. The repair loop must never reintroduce it.
7. Add `scripts/verify_provider_capabilities.py`: one request that reports whether `json_object`, `max_tokens` and `temperature=0.0` are accepted. It is **not run by this plan**; it is the documented way to switch `LLM_JSON_MODE` on later. Keep `max_tokens` (the OpenAI-compatible default) and do not add a `LLM_TOKEN_PARAM` abstraction for a case that has not occurred.
8. Add tests: 429 followed by success; retry exhaustion raises; repair path produces valid output on the second call; JSON-mode payload shape; a validation error log contains no raw model body; a persisted `error_message` contains no raw model body; `generate_json(..., response_format=...)` is accepted by all three provider classes.

## Verification

```bash
cd services/llm-parser-worker && uv run pytest tests/unit -q
```

- `test_openai_provider.py` asserts `response_format` appears in the request payload when `LLM_JSON_MODE=true`.
- A simulated 429→200 sequence succeeds without raising.
- A simulated invalid-JSON→valid-JSON sequence succeeds via exactly one repair call.
- An invalid-JSON→invalid-JSON sequence leaves a `property_reports.error_message` with no raw model body.
- The token budget equals `ceil(1.5 × p99)` from the Phase 1 baseline, and the derivation is recorded.
- One live report shows a smaller completion and no Celery retry in the worker log.
- `scripts/verify_provider_capabilities.py --help` runs; it is not executed against the endpoint by this plan.

## Risks

- **Endpoint differences.** The plan does not verify the endpoint live, so `LLM_JSON_MODE` ships off. If it is switched on and rejected, set it back; the repair loop and Pydantic validation still protect correctness.
- **Retry storms.** Two in-process attempts plus Celery retries could triple spend on a persistent outage. Cap total attempts and keep the existing `DAILY_QUOTA_EXCEEDED` path.
- **Repair loop doubles cost on malformed output.** Limit it to exactly one attempt and log the validation error.

## Success Criteria

- [x] JSON mode is implemented and configurable, defaulting off until the endpoint is verified.
- [ ] Token budget derived from the Phase 1 completion-token p99 and recorded.
- [x] All three provider classes accept `response_format` without raising.
- [ ] Transient provider errors are absorbed in-process; fewer than 1% reach Celery retry.
- [x] Validation failures get exactly one repair attempt.
- [x] No raw model output reaches a log line or `property_reports.error_message`.
- [x] A capability-verification script exists and is documented.
- [x] No new provider class added.

## Verification results (2026-12-05)

- `LLM_JSON_MODE` defaults to `false`; `test_openai_provider.py` proves `response_format` is omitted by default and sent when requested, and `TestProviderContractParity` proves all three providers accept the keyword.
- In-process transient retries (`RETRYABLE_STATUS_CODES`, `Retry-After`) have four passing tests in `test_openai_provider.py`.
- Exactly one repair attempt: `test_parse_with_llm_repairs_exactly_once` / `..._does_not_repair_more_than_once`.
- Raw-output safety: `RAW_MODEL_MARKER` test asserts no raw council text in logs or `error_message`.
- `scripts/verify_provider_capabilities.py` exists; `--help`/`--json` verified and usage added to `docs/06-llm-parser-worker.md` §5.
- Provider registry still has exactly OpenAI/Anthropic/Google (`test_registry_contains_all_providers`); no new provider class.
- **Blocked:** the p99-derived token-budget number and the "<1% reach Celery retry" rate need live traffic. The derivation rule and 8,000 floor are implemented (`test_default_max_tokens_is_the_derived_floor`).
- Post-review correction: the single repair attempt is a second billed request and now re-checks the daily quota and takes another rate-limit token before calling the provider (`test_repair_takes_a_second_rate_limit_token_and_requeries_quota`).
