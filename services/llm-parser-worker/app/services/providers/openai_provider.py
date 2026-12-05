"""OpenAI-compatible LLM provider implementation.

Works with the official OpenAI API and any OpenAI-compatible endpoint
(DeepSeek, vLLM, LiteLLM, ...) by overriding ``OPENAI_BASE_URL``.
"""

from __future__ import annotations

import logging
import random
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import requests

from app.config import settings
from app.services.providers.base import LlmProvider

logger = logging.getLogger(__name__)

# Transient statuses worth retrying in-process before handing the failure back
# to Celery. 4xx other than 429 are deterministic and are raised immediately.
RETRYABLE_STATUS_CODES = frozenset({429, 500, 502, 503, 504})

# Base delay for exponential backoff, in seconds.
_BACKOFF_BASE_SECONDS = 1.0


def _retry_after_seconds(resp: requests.Response) -> float | None:
    """Parse a ``Retry-After`` header (delta-seconds or HTTP-date)."""
    raw = (resp.headers or {}).get("Retry-After")
    if not raw:
        return None
    raw = raw.strip()
    try:
        return max(0.0, float(raw))
    except ValueError:
        pass
    try:
        when = parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        return None
    if when is None:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return max(0.0, (when - datetime.now(timezone.utc)).total_seconds())


def _backoff_seconds(attempt: int, resp: requests.Response | None = None) -> float:
    """Return the delay before the next attempt.

    Honours ``Retry-After`` when present, otherwise exponential backoff with
    jitter so concurrent workers do not retry in lockstep.
    """
    if resp is not None:
        retry_after = _retry_after_seconds(resp)
        if retry_after is not None:
            return retry_after
    base = _BACKOFF_BASE_SECONDS * (2**attempt)
    return base + random.uniform(0, base / 2)


class OpenAIClient(LlmProvider):
    """Lightweight OpenAI client using the Chat Completions endpoint.

    The client intentionally keeps the interface small: a single
    `generate_json` method returning the assistant response text.
    """

    def __init__(self, api_key: str, model: str, api_base: str = "https://api.openai.com/v1"):
        self.api_key = api_key or ""
        self.model = model
        self.model_name = model
        self.api_base = api_base.rstrip("/")
        self.session = requests.Session()
        # Set headers when API key is present; requests will still work
        # without an API key (the request will simply fail with 401).
        if self.api_key:
            self.session.headers.update(
                {
                    "Authorization": f"Bearer {self.api_key}",
                    "Content-Type": "application/json",
                }
            )

    def _post_with_retry(self, url: str, payload: dict) -> requests.Response:
        """POST with in-process retries for transient provider failures.

        Raises the original ``HTTPError`` after the final attempt so the Celery
        task still has a fallback. Deterministic 4xx responses are raised on the
        first attempt.
        """
        attempts = max(1, settings.LLM_PROVIDER_MAX_ATTEMPTS)
        for attempt in range(attempts):
            resp = self.session.post(url, json=payload, timeout=300)
            is_last = attempt == attempts - 1

            if resp.status_code in RETRYABLE_STATUS_CODES and not is_last:
                delay = _backoff_seconds(attempt, resp)
                logger.warning(
                    "OpenAI transient %s (attempt %d/%d), retrying in %.1fs",
                    resp.status_code,
                    attempt + 1,
                    attempts,
                    delay,
                )
                time.sleep(delay)
                continue

            try:
                resp.raise_for_status()
            except requests.HTTPError:
                logger.error("OpenAI API error %s: %s", resp.status_code, resp.text)
                raise
            return resp

        # Unreachable: the final iteration either returns or raises.
        raise RuntimeError("OpenAI request retry loop exited without a response")

    def generate_json(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        temperature: float = 0.0,
        max_tokens: int = 8000,
        response_format: dict | None = None,
    ) -> str:
        """Call OpenAI Chat Completions and return assistant content as string.

        Args:
            system_prompt: System-level instructions for the model.
            user_prompt: User prompt containing the scraped data and instructions.
            temperature: Sampling temperature.
            max_tokens: Maximum tokens in completion response. Derived from the
                observed completion-token p99 (see docs/runbooks/pipeline-baseline.md).
            response_format: Optional ``{"type": "json_object"}`` request. Only
                sent when provided, so the default path is unchanged.

        Returns:
            The assistant reply as a plain string (expected to be JSON).
        """
        url = f"{self.api_base}/chat/completions"
        payload = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": temperature,
            "max_tokens": max_tokens,
            "n": 1,
        }
        if response_format is not None:
            payload["response_format"] = response_format

        logger.debug("OpenAI request model=%s size=%d", self.model, len(user_prompt))
        resp = self._post_with_retry(url, payload)

        data = resp.json()
        choice = (data.get("choices") or [None])[0]
        if not choice:
            raise RuntimeError("No choices returned from OpenAI API")

        # Usage instrumentation: the Phase 1 baseline needs the completion-token
        # distribution to derive LLM_MAX_OUTPUT_TOKENS. One line per report is
        # cheap and is the only place the provider reports its own token spend.
        usage = data.get("usage") or {}
        logger.info(
            "openai usage model=%s prompt_tokens=%s completion_tokens=%s",
            self.model,
            usage.get("prompt_tokens"),
            usage.get("completion_tokens"),
        )

        # A truncated completion is deterministic — retrying the same prompt
        # cannot produce valid JSON. Surface it distinctly so callers can fail
        # fast instead of burning more reasoning budget.
        finish_reason = choice.get("finish_reason")
        if finish_reason == "length":
            details = usage.get("completion_tokens_details") or {}
            raise RuntimeError(
                "PROVIDER_TRUNCATED: openai finish_reason=length "
                f"(completion_tokens={usage.get('completion_tokens')}, "
                f"reasoning_tokens={details.get('reasoning_tokens')}) — "
                "raise LLM_MAX_OUTPUT_TOKENS or shrink the prompt"
            )

        # Chat Completions: assistant text is under `choice['message']['content']`.
        message = choice.get("message") or {}
        content = message.get("content")
        if content is None:
            # Fall back to older `text` field for compatibility
            content = choice.get("text", "")
        if not content.strip():
            raise RuntimeError(
                f"PROVIDER_NO_CONTENT: openai finish_reason={finish_reason} "
                "(model returned empty content)"
            )
        return content
