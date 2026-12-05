#!/usr/bin/env python
"""Probe an OpenAI-compatible endpoint for the features this worker relies on.

This script is NOT run by the ingestion plan. It exists so that turning on
``LLM_JSON_MODE`` later is a verified, one-line config change instead of a
guess. It makes a small number of real (billed) requests.

Usage:
    cd services/llm-parser-worker
    uv run python scripts/verify_provider_capabilities.py
    uv run python scripts/verify_provider_capabilities.py --max-tokens 32

Exit code 0 means every probe was accepted. Exit code 1 means at least one was
rejected (the response body is printed so you can see why).
"""

from __future__ import annotations

import argparse
import json
import os
import sys

# Allow --help to work without production credentials: app.config validates
# itself on import and refuses to boot with empty keys in production mode.
os.environ.setdefault("ENVIRONMENT", "development")

import requests  # noqa: E402

from app.config import settings  # noqa: E402

PROBES: list[tuple[str, dict]] = [
    ("temperature=0.0", {"temperature": 0.0}),
    ("max_tokens", {"max_tokens": 16}),
    ("response_format=json_object", {"response_format": {"type": "json_object"}}),
]


def _post(api_base: str, api_key: str, model: str, extra: dict, timeout: int):
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": "Reply with a single JSON object."},
            {"role": "user", "content": 'Return {"ok": true}.'},
        ],
        "max_tokens": 16,
        "n": 1,
        **extra,
    }
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    return requests.post(
        f"{api_base.rstrip('/')}/chat/completions",
        json=payload,
        headers=headers,
        timeout=timeout,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check which request features the configured OpenAI-compatible "
        "endpoint accepts. Makes real, billed requests.",
    )
    parser.add_argument(
        "--base-url",
        default=settings.OPENAI_BASE_URL,
        help="API base URL (default: OPENAI_BASE_URL)",
    )
    parser.add_argument(
        "--model",
        default=settings.OPENAI_MODEL,
        help="Model name (default: OPENAI_MODEL)",
    )
    parser.add_argument(
        "--api-key",
        default=settings.OPENAI_API_KEY,
        help="API key (default: OPENAI_API_KEY)",
    )
    parser.add_argument("--timeout", type=int, default=60, help="Per-request timeout in seconds")
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit the result as JSON instead of a table",
    )
    args = parser.parse_args(argv)

    results: dict[str, dict] = {}
    failures = 0

    for name, extra in PROBES:
        try:
            resp = _post(args.base_url, args.api_key, args.model, extra, args.timeout)
        except requests.RequestException as exc:
            results[name] = {"accepted": False, "error": str(exc)}
            failures += 1
            continue

        accepted = resp.status_code < 400
        entry: dict = {"accepted": accepted, "status": resp.status_code}
        if not accepted:
            failures += 1
            entry["error"] = resp.text[:300]
        results[name] = entry

    if args.json:
        print(json.dumps(results, indent=2))
    else:
        print(f"Endpoint: {args.base_url}")
        print(f"Model:    {args.model}")
        print()
        for name, entry in results.items():
            verdict = "ACCEPTED" if entry["accepted"] else "REJECTED"
            print(f"  {name:<32} {verdict} (HTTP {entry.get('status', 'n/a')})")
            if "error" in entry:
                print(f"      {entry['error']}")
        print()
        if failures:
            print(
                f"{failures} probe(s) rejected. Leave LLM_JSON_MODE=false unless "
                "response_format=json_object is accepted."
            )
        else:
            print("All probes accepted. LLM_JSON_MODE=true is safe to enable.")

    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
