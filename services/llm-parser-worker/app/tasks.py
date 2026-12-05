"""Celery tasks for the LLM parser worker.

Main task: :func:`parse_with_llm` — takes raw scraped data from a property
report, sends it to the configured LLM provider for structured extraction, validates with
Pydantic v2, scores confidence, and upserts results.

Scheduled tasks: :func:`trigger_state_refresh` (monthly per state),
:func:`check_dlq` (every 15 min — retries stuck reports).
"""

from __future__ import annotations

import json
import logging
import re
import time
from datetime import datetime, timedelta, timezone

from celery.exceptions import MaxRetriesExceededError

from app.celery_app import celery_app
from app.config import settings
from app.prompts.system_prompt import SYSTEM_PROMPT
from app.prompts.user_prompt import build_user_prompt
from app.schemas.confidence import compute_confidence
from app.schemas.llm_output import LlmOutput
from app.services.assembler import assemble_llm_output, merge_model_output
from app.services.db import acquire_db_connection, release_db_connection
from app.services.llm_client import llm_client
from app.services.rate_limiter import (
    is_daily_quota_exhausted,
    record_llm_request,
    redis_client,
    wait_for_token,
)

logger = logging.getLogger(__name__)

STATE_REFRESH_BATCH_SIZE = 500
MAX_DLQ_RETRIES = 5
# A live scrape attempt is bounded by 540s (rate-limit wait) + 65s retry delay
# = 605s, so a 10-minute threshold re-dispatches a task that is still running.
# The LLM stage is stamped at start and again before a repair, and each provider
# call is capped at 300s x LLM_PROVIDER_MAX_ATTEMPTS (600s), so its staleness
# stays well under this threshold. 20 minutes covers attempt + retry delay with
# headroom for both stages.
DLQ_STUCK_AFTER = "20 minutes"

# Backpressure polling.
_REFRESH_BACKOFF_INITIAL_SECONDS = 5
_REFRESH_BACKOFF_MAX_SECONDS = 60


def _seconds_until_next_utc_midnight() -> int:
    """Return number of seconds remaining until the next UTC midnight."""
    now = datetime.now(timezone.utc)
    tomorrow_midnight = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    seconds = int((tomorrow_midnight - now).total_seconds())
    return max(60, seconds)


def _queue_depths() -> tuple[int, int]:
    """Return ``(data_acquisition_queue, llm_processing_queue)`` depths."""
    try:
        return (
            int(redis_client.llen("data_acquisition_queue") or 0),
            int(redis_client.llen("llm_processing_queue") or 0),
        )
    except Exception as exc:
        # Backpressure is best-effort: a Redis blip must not abort the refresh.
        logger.warning("[REFRESH] Could not read queue depth: %s", exc)
        return 0, 0


def _wait_for_queue_headroom(state: str) -> None:
    """Block while either ingestion queue exceeds ``REFRESH_MAX_QUEUE_DEPTH``."""
    backoff = _REFRESH_BACKOFF_INITIAL_SECONDS
    while True:
        data_depth, llm_depth = _queue_depths()
        depth = max(data_depth, llm_depth)
        if depth <= settings.REFRESH_MAX_QUEUE_DEPTH:
            return
        logger.warning(
            "[REFRESH] Pausing state=%s: queue depth %d (data=%d, llm=%d) > %d; "
            "sleeping %ds",
            state,
            depth,
            data_depth,
            llm_depth,
            settings.REFRESH_MAX_QUEUE_DEPTH,
            backoff,
        )
        time.sleep(backoff)
        backoff = min(backoff * 2, _REFRESH_BACKOFF_MAX_SECONDS)


def _active_model_name() -> str:
    """Return the active LLM model name."""
    return llm_client.model_name


def _response_format() -> dict | None:
    """Provider-native JSON mode request, only when explicitly enabled.

    ``LLM_JSON_MODE`` ships off because the endpoint's support is unverified;
    an unsupported ``response_format`` is a hard request error.
    """
    return {"type": "json_object"} if settings.LLM_JSON_MODE else None


def _extract_json_payload(raw_response: str) -> str:
    """Extract a JSON object string from common LLM response wrappers.

    Handles cases like Markdown fences (```json ... ```), leading/trailing
    prose, and UTF-8 BOM. If no wrapper is detected, returns the original
    stripped response.
    """
    text = (raw_response or "").lstrip("\ufeff").strip()

    # Fast path: fully fenced response.
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
        return text.strip()

    # Embedded fenced block inside additional prose.
    fenced_match = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", text, re.IGNORECASE)
    if fenced_match:
        return fenced_match.group(1).strip()

    # Fallback: attempt to isolate the outermost JSON object.
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end != -1 and start < end:
        candidate = text[start : end + 1]
        try:
            json.loads(candidate)
            return candidate
        except Exception:
            pass

    return text


# ── Safe error rendering ───────────────────────────────────────────────────
#
# Model output can contain council-text names and addresses. It must never
# reach a log line or `property_reports.error_message`, so validation failures
# are summarised from the error structure rather than the raw body.

_EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
_PHONE_RE = re.compile(r"(?:\+?61|0)[\s-]?\d(?:[\s-]?\d){8}")


def _redact_pii(text: str) -> str:
    """Best-effort PII redaction for short strings that are about to be logged."""
    text = _EMAIL_RE.sub("[EMAIL]", text)
    text = _PHONE_RE.sub("[PHONE]", text)
    return text


def _summarise_validation_error(exc: Exception) -> str:
    """Render a validation error without echoing the offending model output.

    Pydantic's ``str(ValidationError)`` includes ``input_value=...`` for many
    error types, which would persist raw model output. Only ``loc`` and ``msg``
    are used here.
    """
    errors = getattr(exc, "errors", None)
    if callable(errors):
        try:
            parts = []
            for err in errors(include_url=False):
                loc = ".".join(str(part) for part in err.get("loc", ())) or "<root>"
                parts.append(f"{loc}: {err.get('msg', 'invalid value')}")
            if parts:
                return _redact_pii("; ".join(parts))
        except Exception:  # pragma: no cover - defensive
            pass
    return _redact_pii(f"{type(exc).__name__}: {str(exc).strip() or 'invalid output'}")[:300]


def _loggable_excerpt(text: str, limit: int = 200) -> str:
    """Return an excerpt safe to log.

    In production only the length is logged: regex redaction cannot reliably
    remove names and street addresses from council text.
    """
    text = text or ""
    if settings.ENVIRONMENT == "production":
        return f"<excerpt withheld len={len(text)}>"
    return _redact_pii(text[:limit]).replace("\n", " ")


def _has_council_text(raw_data: dict) -> bool:
    """Return True when the scrape produced any council free text.

    Council text is the only input the deterministic assembler cannot derive.
    When it is absent the provider call adds nothing, so it is skipped.
    """
    for key in (
        "council_planning_applications_text",
        "council_meeting_minutes_text",
    ):
        value = raw_data.get(key)
        if isinstance(value, str) and value.strip():
            return True
    return False


def _stamp_llm_started(db, property_report_id: str) -> None:
    """Record the start of the LLM stage using the database clock."""
    with db.cursor() as cur:
        cur.execute(
            "UPDATE property_reports SET llm_started_at=NOW(), updated_at=NOW() WHERE id=%s",
            (property_report_id,),
        )
        db.commit()


def _stamp_llm_finished(db, property_report_id: str, cycle_queued_at=None) -> None:
    """Record the end of the LLM stage after the READY update commits.

    Guarded by ``queued_at`` so a superseded task cannot stamp the timings of
    a newer cycle.
    """
    guard = " AND queued_at = %s" if cycle_queued_at is not None else ""
    params = (property_report_id,) + (
        (cycle_queued_at,) if cycle_queued_at is not None else ()
    )
    with db.cursor() as cur:
        cur.execute(
            f"UPDATE property_reports SET llm_finished_at=NOW() WHERE id=%s{guard}",
            params,
        )
        db.commit()


def _touch_report_activity(db, property_report_id: str, cycle_queued_at=None) -> None:
    """Refresh ``updated_at`` so the DLQ sweep does not re-dispatch a live parse.

    A single provider call can run for minutes; without this heartbeat a long
    parse can exceed ``DLQ_STUCK_AFTER`` and be dispatched twice.
    """
    guard = " AND queued_at = %s" if cycle_queued_at is not None else ""
    params = (property_report_id,) + (
        (cycle_queued_at,) if cycle_queued_at is not None else ()
    )
    with db.cursor() as cur:
        cur.execute(
            f"UPDATE property_reports SET updated_at=NOW() WHERE id=%s{guard}",
            params,
        )
        db.commit()


def _call_provider_with_repair(
    user_prompt: str,
    address_string: str,
    db=None,
    property_report_id: str | None = None,
    cycle_queued_at=None,
) -> LlmOutput:
    """Call the provider once, then once more with the validation error.

    Exactly one repair attempt is allowed: a second failure means the model
    cannot produce the schema for this input, and retrying again only doubles
    cost. Only the validation message and a redacted excerpt are logged — the
    raw model body may contain council-text PII.
    """
    raw_json_str = llm_client.generate_json(
        SYSTEM_PROMPT,
        user_prompt,
        max_tokens=settings.LLM_MAX_OUTPUT_TOKENS,
        response_format=_response_format(),
    )
    record_llm_request()

    try:
        return LlmOutput.model_validate_json(_extract_json_payload(raw_json_str))
    except Exception as first_exc:
        logger.warning(
            "[LLM] Validation failed for %s, attempting one repair: %s | excerpt=%s",
            address_string,
            _summarise_validation_error(first_exc),
            _loggable_excerpt(raw_json_str),
        )
        repair_prompt = (
            f"{user_prompt}\n\n"
            "---\n"
            "REPAIR REQUIRED: your previous response did not match the schema.\n"
            f"Validation errors:\n{_summarise_validation_error(first_exc)}\n"
            "Return ONLY a corrected JSON object that matches the schema. "
            "Do not include prose or Markdown fences."
        )
        # The repair is a second billed request: heartbeat the row, then take
        # another rate-limit token and re-check the daily quota.
        if db is not None and property_report_id is not None:
            _touch_report_activity(db, property_report_id, cycle_queued_at)
        if is_daily_quota_exhausted():
            raise RuntimeError(
                f"DAILY_QUOTA_EXCEEDED: {settings.LLM_DAILY_QUOTA} requests already used today"
            )
        wait_for_token()
        raw_json_str = llm_client.generate_json(
            SYSTEM_PROMPT,
            repair_prompt,
            max_tokens=settings.LLM_MAX_OUTPUT_TOKENS,
            response_format=_response_format(),
        )
        record_llm_request()
        try:
            return LlmOutput.model_validate_json(_extract_json_payload(raw_json_str))
        except Exception as second_exc:
            logger.error(
                "[LLM] Validation failed after one repair for %s: %s | excerpt=%s",
                address_string,
                _summarise_validation_error(second_exc),
                _loggable_excerpt(raw_json_str),
            )
            # The raw model body is deliberately absent from this message: it
            # is persisted into property_reports.error_message.
            raise ValueError(
                "LLM output failed Pydantic validation after repair: "
                f"{_summarise_validation_error(second_exc)}"
            ) from second_exc



# ── Main LLM parsing task ──────────────────────────────────────────────────


@celery_app.task(
    bind=True,
    name="app.tasks.parse_with_llm",
    queue="llm_processing_queue",
    max_retries=3,
    default_retry_delay=65,  # 1-min rate window + 5s buffer
    acks_late=True,
)
def parse_with_llm(
    self,
    property_id: str,
    property_report_id: str,
    address_string: str,
) -> None:
    """Parse raw scraped data with the configured provider and store insights.

    Steps:
        1. Mark report as PROCESSING
        2. Fetch raw_scraped_data from property_reports
        3. Build prompt from raw data
        4. Call provider API (blocks on rate limiter)
        5. Validate response with Pydantic v2
        6. Compute confidence scores
        7. Determine status (READY)
        8. Upsert results into property_reports
    """
    db = acquire_db_connection()
    cycle_queued_at = None
    try:
        # 1. Mark as PROCESSING
        with db.cursor() as cur:
            cur.execute(
                "UPDATE property_reports SET status='PROCESSING', updated_at=NOW() WHERE id=%s",
                (property_report_id,),
            )
            db.commit()

        # 2. Fetch raw scraped data and the cycle marker. A re-request stamps
        #    a new queued_at and wipes raw_scraped_data, so both identify
        #    whether this task still owns the report.
        with db.cursor() as cur:
            cur.execute(
                "SELECT raw_scraped_data, queued_at FROM property_reports WHERE id=%s",
                (property_report_id,),
            )
            row = cur.fetchone()
            if not row:
                raise ValueError(f"No report found for id={property_report_id}")
            raw_data: dict | None = row["raw_scraped_data"]
            cycle_queued_at = row.get("queued_at")
            # Close the (read-only) transaction before blocking on the provider.
            db.commit()

        if raw_data is None:
            logger.info(
                "[LLM] %s superseded before parse — a newer cycle owns the report",
                address_string,
            )
            return

        cycle_guard = " AND queued_at = %s" if cycle_queued_at is not None else ""
        cycle_params = (cycle_queued_at,) if cycle_queued_at is not None else ()

        # 3. Assemble the deterministic sections. Adapters already return
        #    zoning, overlays, risk classifiers, NBN, ABS demographics and
        #    schools as structured JSON; re-deriving them from a model added
        #    latency, cost and fabrication risk without adding information.
        deterministic = assemble_llm_output(raw_data)

        if _has_council_text(raw_data):
            # 4a. Council text exists: the model may refine only the whitelisted
            #     fields (subdivision/conflict notes, education summary,
            #     narrative, sourced infrastructure). Everything deterministic
            #     is authoritative and cannot be overwritten.
            user_prompt = build_user_prompt(
                address_string, raw_data, deterministic=deterministic
            )

            # Blocks until a rate-limit token is available.
            if is_daily_quota_exhausted():
                raise RuntimeError(
                    f"DAILY_QUOTA_EXCEEDED: {settings.LLM_DAILY_QUOTA} requests already used today"
                )
            wait_for_token()

            # Stamp the LLM start *after* the rate-limit wait: queueing for a
            # token is not provider latency, and counting it would make the LLM
            # stage look like the bottleneck whenever the bucket is saturated.
            _stamp_llm_started(db, property_report_id)

            model_output = _call_provider_with_repair(
                user_prompt,
                address_string,
                db,
                property_report_id,
                cycle_queued_at,
            )
            parsed = merge_model_output(deterministic, model_output)
        else:
            # 4b. No council text: the provider has nothing to add. Skip the
            #     call, the quota accounting and the rate-limit wait entirely.
            logger.info(
                "[LLM] %s → deterministic assembly (no council text, zero provider calls)",
                address_string,
            )
            _stamp_llm_started(db, property_report_id)
            parsed = deterministic

        # 6. Compute confidence scores
        confidence = compute_confidence(parsed)

        # 7. Determine final status
        new_status = "READY"
        active_model = _active_model_name()

        # 8. Upsert results into property_reports
        with db.cursor() as cur:
            cur.execute(
                """UPDATE property_reports SET
                    llm_parsed_insights = %s,
                    confidence_scores   = %s,
                    overall_confidence  = %s,
                    status              = %s,
                    llm_model_version   = %s,
                    updated_at          = NOW()
                WHERE id = %s{cycle_guard}""",
                (
                    json.dumps(parsed.model_dump()),
                    json.dumps(confidence.scores),
                    confidence.overall,
                    new_status,
                    active_model,
                    property_report_id,
                ) + cycle_params,
            )
            updated = cur.rowcount
            db.commit()

        if not updated:
            logger.info(
                "[LLM] %s superseded before READY — a newer cycle owns the report",
                address_string,
            )
            return

        # Stamp the LLM finish after the READY update commits, so the measured
        # LLM stage ends when the report becomes visible, not before.
        _stamp_llm_finished(db, property_report_id, cycle_queued_at)

        logger.info("[LLM] %s → %s (confidence=%s)", address_string, new_status, confidence.overall)

        # 9. Dispatch email notification if requested by a user
        try:
            with db.cursor() as cur:
                cur.execute(
                    """
                    SELECT u.email, p.slug FROM users u
                    JOIN property_reports pr ON pr.requested_by_user_id = u.id
                    JOIN properties p ON p.id = pr.property_id
                    WHERE pr.id = %s
                    """,
                    (property_report_id,),
                )
                user_row = cur.fetchone()

            if user_row and user_row.get("email"):
                from app.services.email import send_report_ready_email

                send_report_ready_email(
                    to_email=user_row["email"],
                    address=address_string,
                    slug=user_row["slug"],
                )
                logger.info("[LLM] Sent report ready email to %s", user_row["email"])
        except Exception as email_exc:
            logger.error("[LLM] Failed to send email for %s: %s", property_report_id, email_exc)

    except Exception as exc:
        db.rollback()
        err_msg = str(exc)
        # Redact potential API keys/credentials before logging or DB persistence
        err_msg = re.sub(
            r"(key=|api[-_]?key\"?[:=]\s*\"?|bearer\s+)[A-Za-z0-9_\-]{8,}",
            r"\1[REDACTED]",
            err_msg,
            flags=re.IGNORECASE,
        )
        # And redact PII before it is persisted to property_reports.error_message.
        err_msg = _redact_pii(err_msg)
        sanitized_exc = RuntimeError(err_msg)
        fail_guard = " AND queued_at = %s" if cycle_queued_at is not None else ""
        fail_params = (cycle_queued_at,) if cycle_queued_at is not None else ()

        if "RATE_LIMIT" in err_msg or "429" in err_msg:
            logger.warning("[LLM] Rate limited on %s. Retrying in 65s.", address_string)
            with db.cursor() as cur:
                cur.execute(
                    "UPDATE property_reports SET updated_at=NOW() WHERE id=%s",
                    (property_report_id,),
                )
                db.commit()
            try:
                raise self.retry(exc=sanitized_exc)
            except MaxRetriesExceededError:
                with db.cursor() as cur:
                    cur.execute(
                        f"""UPDATE property_reports
                           SET status=\'FAILED\', error_message=%s, updated_at=NOW()
                           WHERE id=%s{fail_guard}""",
                        (err_msg[:1000], property_report_id) + fail_params,
                    )
                    db.commit()
                logger.error(
                    "[LLM] FAILED after max rate-limit retries: %s — %s",
                    address_string,
                    err_msg,
                )
                raise

        if "PROVIDER_TRUNCATED" in err_msg or "PROVIDER_NO_CONTENT" in err_msg:
            # Deterministic provider failures: the same prompt and the same
            # token budget will fail identically, so retrying only burns
            # another full reasoning budget. Fail fast and surface the reason.
            with db.cursor() as cur:
                cur.execute(
                    f"""UPDATE property_reports
                       SET status=\'FAILED\', error_message=%s, updated_at=NOW()
                       WHERE id=%s{fail_guard}""",
                    (err_msg[:1000], property_report_id) + fail_params,
                )
                db.commit()
            logger.error(
                "[LLM] FAILED (non-retryable) %s — %s",
                address_string,
                err_msg,
            )
            raise

        if "DAILY_QUOTA_EXCEEDED" in err_msg:
            logger.warning("[LLM] Daily quota reached. Retrying %s later.", address_string)
            seconds_until_midnight = _seconds_until_next_utc_midnight()
            with db.cursor() as cur:
                cur.execute(
                    "UPDATE property_reports SET updated_at=NOW() WHERE id=%s",
                    (property_report_id,),
                )
                db.commit()
            try:
                raise self.retry(
                    exc=sanitized_exc,
                    countdown=seconds_until_midnight,
                    max_retries=24,
                )
            except MaxRetriesExceededError:
                with db.cursor() as cur:
                    cur.execute(
                        f"""UPDATE property_reports
                           SET status=\'FAILED\', error_message=%s, updated_at=NOW()
                           WHERE id=%s{fail_guard}""",
                        (err_msg[:1000], property_report_id) + fail_params,
                    )
                    db.commit()
                logger.error(
                    "[LLM] FAILED after max quota retries: %s — %s",
                    address_string,
                    err_msg,
                )
                raise

        if self.request.retries >= self.max_retries:
            # Exhausted retries — mark as FAILED
            with db.cursor() as cur:
                cur.execute(
                    f"""UPDATE property_reports
                       SET status=\'FAILED\', error_message=%s, updated_at=NOW()
                       WHERE id=%s{fail_guard}""",
                    (err_msg[:1000], property_report_id) + fail_params,
                )
                db.commit()
            logger.error("[LLM] FAILED after max retries: %s — %s", address_string, err_msg)
        else:
            raise self.retry(exc=sanitized_exc)
    finally:
        release_db_connection(db)


# ── Scheduled: monthly state refresh ───────────────────────────────────────


@celery_app.task(
    bind=True,
    name="app.tasks.trigger_state_refresh",
    queue="llm_processing_queue",
    acks_late=True,
)
def trigger_state_refresh(self, state: str) -> dict:
    """Re-scrape all properties for a given state.

    Called by Celery Beat on schedule (e.g. VIC on 1st, NSW on 8th).
    Queries all properties in the state and dispatches a
    ``scraper_worker.tasks.scrape_property`` task for each.
    """
    db = acquire_db_connection()
    try:
        with db.cursor(name="state_refresh_cursor") as cur:
            cur.itersize = STATE_REFRESH_BATCH_SIZE
            cur.execute(
                """SELECT
                    p.id::text          AS property_id,
                    p.gnaf_pid,
                    p.address_string,
                    ST_Y(p.geom)        AS latitude,
                    ST_X(p.geom)        AS longitude,
                    COALESCE(z.name, 'UNKNOWN') AS lga_name,
                    p.state
                FROM properties p
                LEFT JOIN spatial_zones z
                    ON p.lga_id = z.id AND z.zone_type = 'LGA'
                WHERE p.state = %s
                ORDER BY p.last_scraped_at ASC NULLS FIRST""",
                (state,),
            )
            dispatched = 0
            for row in cur:
                celery_app.send_task(
                    "scraper_worker.tasks.scrape_property",
                    kwargs={
                        "property_id": row["property_id"],
                        "gnaf_pid": row["gnaf_pid"],
                        "address_string": row["address_string"],
                        "latitude": float(row["latitude"]),
                        "longitude": float(row["longitude"]),
                        "lga_name": row["lga_name"],
                        "state": row["state"],
                    },
                    queue="data_acquisition_queue",
                )
                dispatched += 1
                if dispatched % STATE_REFRESH_BATCH_SIZE == 0:
                    _wait_for_queue_headroom(state)
                    logger.info(
                        "[REFRESH] Dispatched %d scrape tasks for state=%s",
                        dispatched,
                        state,
                    )

        logger.info("[REFRESH] Dispatched %d scrape tasks for state=%s", dispatched, state)
        return {"state": state, "dispatched": dispatched}

    except Exception as exc:
        logger.exception("[REFRESH] Failed to refresh state=%s: %s", state, exc)
        raise
    finally:
        release_db_connection(db)


# ── Scheduled: dead-letter queue checker ───────────────────────────────────


@celery_app.task(
    bind=True,
    name="app.tasks.check_dlq",
    queue="llm_processing_queue",
    acks_late=True,
)
def check_dlq(self) -> dict:
    """Check for stuck reports and retry them.

    Finds property_reports that have been in PROCESSING with raw data for > 20 min
    (likely lost by a crashed worker) and re-dispatches the LLM parsing task.
    """
    db = acquire_db_connection()
    try:
        with db.cursor() as cur:
            cur.execute(
                """SELECT
                    pr.id::text             AS report_id,
                    pr.property_id::text    AS property_id,
                    p.address_string
                FROM property_reports pr
                JOIN properties p ON p.id = pr.property_id
                WHERE pr.status = 'PROCESSING'
                  AND pr.raw_scraped_data IS NOT NULL
                  AND pr.updated_at < NOW() - %s::interval
                  AND pr.retry_count < %s""",
                (DLQ_STUCK_AFTER, MAX_DLQ_RETRIES),
            )
            stuck_rows = cur.fetchall()

        retried = 0
        for row in stuck_rows:
            # Update retry count
            with db.cursor() as cur:
                cur.execute(
                    """UPDATE property_reports
                       SET retry_count = retry_count + 1,
                           updated_at = NOW()
                       WHERE id=%s AND status='PROCESSING'""",
                    (row["report_id"],),
                )
                db.commit()

            # Re-dispatch LLM task
            parse_with_llm.apply_async(
                kwargs={
                    "property_id": row["property_id"],
                    "property_report_id": row["report_id"],
                    "address_string": row["address_string"],
                },
            )
            retried += 1

        if retried > 0:
            logger.warning("[DLQ] Retried %d stuck PROCESSING reports.", retried)

        with db.cursor() as cur:
            cur.execute(
                """UPDATE property_reports
                   SET status = 'FAILED',
                       error_message = 'Exhausted DLQ retries without completing LLM parse.',
                       updated_at = NOW()
                   WHERE status = 'PROCESSING'
                     AND raw_scraped_data IS NOT NULL
                     AND updated_at < NOW() - %s::interval
                     AND retry_count >= %s""",
                (DLQ_STUCK_AFTER, MAX_DLQ_RETRIES),
            )
            failed = cur.rowcount
            db.commit()

        if failed > 0:
            logger.error(
                "[DLQ] Marked %d exhausted PROCESSING reports as FAILED.",
                failed,
            )

        return {"retried": retried, "failed": failed}

    except Exception as exc:
        logger.exception("[DLQ] Check failed: %s", exc)
        raise
    finally:
        release_db_connection(db)
