import json
from contextlib import ExitStack
from unittest.mock import MagicMock, patch

import pytest
from celery.exceptions import MaxRetriesExceededError


def _make_task_mocks(user_row=None):
    """Return (mock_db, mock_cursor, mock_parsed_llm) for parse_with_llm tests."""
    mock_db = MagicMock()
    mock_conn = mock_db.return_value
    mock_cursor = mock_conn.cursor.return_value.__enter__.return_value
    mock_cursor.fetchone.side_effect = [
        {
            "raw_scraped_data": {
                "some": "data",
                # Council text is present so existing tests exercise the
                # provider path. The deterministic (no-text) path has its own
                # test that asserts the provider is never called.
                "council_planning_applications_text": "DA-2024-0001: Approved.",
            }
        },
        user_row,
    ]
    mock_parsed_llm = MagicMock()
    mock_parsed_llm.model_dump.return_value = {"parsed": "ok"}
    return mock_db, mock_cursor, mock_parsed_llm


def _task_patches(mock_db, mock_parsed_llm):
    from app.schemas.confidence import ConfidenceResult

    return [
        patch("app.tasks.acquire_db_connection", mock_db),
        patch("app.tasks.build_user_prompt", return_value="prompt"),
        patch("app.tasks.llm_client.generate_json", return_value='{"parsed": "ok"}'),
        patch("app.tasks.LlmOutput.model_validate_json", return_value=mock_parsed_llm),
        patch("app.tasks.merge_model_output", return_value=mock_parsed_llm),
        patch(
            "app.tasks.compute_confidence",
            return_value=ConfidenceResult(scores={"overall_avg": 0.9}, overall="HIGH"),
        ),
        patch("app.tasks.is_daily_quota_exhausted", return_value=False),
        patch("app.tasks.wait_for_token", return_value=None),
        patch("app.tasks.record_llm_request", return_value=None),
    ]


def test_parse_with_llm_sends_email():
    """Email is sent when a user email is found after READY transition."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks(
        user_row={"email": "test@example.com", "slug": "123-fake-st"}
    )

    patches = _task_patches(mock_db, mock_parsed_llm)
    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        mock_send_email = stack.enter_context(patch("app.services.email.send_report_ready_email"))
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    mock_send_email.assert_called_once_with(
        to_email="test@example.com",
        address="123 Fake St",
        slug="123-fake-st",
    )


def test_parse_with_llm_no_email_when_no_user():
    """Email is NOT sent when no user requested the report."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks(user_row=None)

    patches = _task_patches(mock_db, mock_parsed_llm)
    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        mock_send_email = stack.enter_context(patch("app.services.email.send_report_ready_email"))
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    mock_send_email.assert_not_called()


def test_parse_with_llm_email_failure_is_non_fatal():
    """A Resend API failure during email send does not raise from parse_with_llm."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks(
        user_row={"email": "test@example.com", "slug": "123-fake-st"}
    )

    patches = _task_patches(mock_db, mock_parsed_llm)
    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        stack.enter_context(
            patch(
                "app.services.email.send_report_ready_email",
                side_effect=Exception("Resend down"),
            )
        )
        # Should not raise
        parse_with_llm("prop_1", "rep_1", "123 Fake St")


def test_parse_with_llm_redacts_credentials_in_error_message():
    """Any credential matching key=, api_key=, or Bearer must be redacted
    in error_message and logs.
    """
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks()
    raw_secret = "AIzaSyD-secret-key-12345678"
    raw_ant_secret = "sk-ant-api03-abcdef1234567890"
    raw_bearer_token = "sk-proj-openai-secret-token-12345678"

    patches = _task_patches(mock_db, mock_parsed_llm)
    # Force llm_client.generate_json to raise with embedded API key
    patches[2] = patch(
        "app.tasks.llm_client.generate_json",
        side_effect=RuntimeError(
            f"HTTP 500: API failed with key={raw_secret}, api_key={raw_ant_secret}, "
            f"and Authorization: Bearer {raw_bearer_token}"
        ),
    )

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        stack.enter_context(patch.object(parse_with_llm, "max_retries", 3))
        stack.enter_context(patch.object(parse_with_llm.request, "retries", 3))
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    # Find the UPDATE query executed on failure
    execute_calls = mock_cursor.execute.call_args_list
    failed_call = next(
        (call for call in execute_calls if "status='FAILED'" in call[0][0]),
        None,
    )
    assert failed_call is not None, "Expected an UPDATE setting status='FAILED'"
    error_param = failed_call[0][1][0]

    assert raw_secret not in error_param
    assert raw_ant_secret not in error_param
    assert raw_bearer_token not in error_param
    assert "key=[REDACTED]" in error_param
    assert "api_key=[REDACTED]" in error_param
    assert "Bearer [REDACTED]" in error_param


def test_parse_with_llm_calls_rate_limiter_and_records_on_success():
    """Rate limiter token is requested and quota recorded on success."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks()
    patches = _task_patches(mock_db, mock_parsed_llm)

    with ExitStack() as stack:
        for p in patches[:6]:
            stack.enter_context(p)
        mock_is_exhausted = stack.enter_context(
            patch("app.tasks.is_daily_quota_exhausted", return_value=False)
        )
        mock_wait_token = stack.enter_context(patch("app.tasks.wait_for_token"))
        mock_record_quota = stack.enter_context(patch("app.tasks.record_llm_request"))

        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    mock_is_exhausted.assert_called_once()
    mock_wait_token.assert_called_once()
    mock_record_quota.assert_called_once()


def test_parse_with_llm_does_not_record_quota_on_failure():
    """Failed provider call must not record/increment quota."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks()
    patches = _task_patches(mock_db, mock_parsed_llm)
    patches[2] = patch(
        "app.tasks.llm_client.generate_json",
        side_effect=RuntimeError("Provider 500 error"),
    )

    with ExitStack() as stack:
        for p in patches[:6]:
            stack.enter_context(p)
        stack.enter_context(patch("app.tasks.is_daily_quota_exhausted", return_value=False))
        stack.enter_context(patch("app.tasks.wait_for_token"))
        mock_record_quota = stack.enter_context(patch("app.tasks.record_llm_request"))
        stack.enter_context(patch.object(parse_with_llm, "max_retries", 3))
        stack.enter_context(patch.object(parse_with_llm.request, "retries", 3))

        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    mock_record_quota.assert_not_called()


def test_parse_with_llm_rate_limit_updates_timestamp_before_retry():
    """When rate limited, updated_at is bumped in DB before retry."""
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks()
    patches = _task_patches(mock_db, mock_parsed_llm)
    # wait_for_token times out
    patches[7] = patch(
        "app.tasks.wait_for_token",
        side_effect=RuntimeError("RATE_LIMIT: token wait exceeded max_wait_seconds"),
    )

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        mock_retry = stack.enter_context(
            patch.object(parse_with_llm, "retry", side_effect=RuntimeError("retrying"))
        )

        with pytest.raises(RuntimeError, match="retrying"):
            parse_with_llm("prop_1", "rep_1", "123 Fake St")

    mock_retry.assert_called_once()
    # Check that updated_at=NOW() was executed before retry
    execute_calls = mock_cursor.execute.call_args_list
    bump_call = next(
        (
            call
            for call in execute_calls
            if "UPDATE property_reports SET updated_at=NOW() WHERE id=%s" in call[0][0]
        ),
        None,
    )
    assert bump_call is not None, "Expected an UPDATE bumping updated_at=NOW()"


def test_parse_with_llm_daily_quota_exceeded_retries_with_midnight_countdown():
    """Daily quota exhaustion calculates countdown until midnight and bumps updated_at."""
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks()
    patches = _task_patches(mock_db, mock_parsed_llm)
    patches[6] = patch("app.tasks.is_daily_quota_exhausted", return_value=True)

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        mock_retry = stack.enter_context(
            patch.object(parse_with_llm, "retry", side_effect=RuntimeError("quota retry"))
        )

        with pytest.raises(RuntimeError, match="quota retry"):
            parse_with_llm("prop_1", "rep_1", "123 Fake St")

    mock_retry.assert_called_once()
    retry_kwargs = mock_retry.call_args[1]
    assert retry_kwargs["max_retries"] == 24
    assert retry_kwargs["countdown"] > 0
    assert retry_kwargs["countdown"] <= 86400

    execute_calls = mock_cursor.execute.call_args_list
    bump_call = next(
        (
            call
            for call in execute_calls
            if "UPDATE property_reports SET updated_at=NOW() WHERE id=%s" in call[0][0]
        ),
        None,
    )
    assert bump_call is not None, "Expected an UPDATE bumping updated_at=NOW()"


def test_parse_with_llm_daily_quota_exhaustion_marks_report_failed():
    """When daily quota retries are exhausted (MaxRetriesExceededError), report is marked FAILED."""
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks()
    patches = _task_patches(mock_db, mock_parsed_llm)
    patches[6] = patch("app.tasks.is_daily_quota_exhausted", return_value=True)

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        stack.enter_context(
            patch.object(
                parse_with_llm,
                "retry",
                side_effect=MaxRetriesExceededError("Can't retry anymore"),
            )
        )

        with pytest.raises(MaxRetriesExceededError):
            parse_with_llm("prop_1", "rep_1", "123 Fake St")

    execute_calls = mock_cursor.execute.call_args_list
    failed_call = next(
        (call for call in execute_calls if "status='FAILED'" in call[0][0]),
        None,
    )
    assert failed_call is not None, "Expected an UPDATE setting status='FAILED'"
    error_param = failed_call[0][1][0]
    assert "DAILY_QUOTA_EXCEEDED" in error_param


def test_parse_with_llm_truncation_is_non_retryable():
    """A truncated provider response must fail immediately rather than retry.

    Retrying is pointless (same prompt, same budget) and costs another full
    reasoning budget, so the report is marked FAILED on the first attempt.
    """
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks()
    patches = _task_patches(mock_db, mock_parsed_llm)
    patches[2] = patch(
        "app.tasks.llm_client.generate_json",
        side_effect=RuntimeError(
            "PROVIDER_TRUNCATED: openai finish_reason=length "
            "(completion_tokens=3000, reasoning_tokens=2943)"
        ),
    )

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        mock_retry = stack.enter_context(patch.object(parse_with_llm, "retry"))

        with pytest.raises(RuntimeError, match="PROVIDER_TRUNCATED"):
            parse_with_llm("prop_1", "rep_1", "123 Fake St")

    mock_retry.assert_not_called()

    execute_calls = mock_cursor.execute.call_args_list
    failed_call = next(
        (call for call in execute_calls if "status='FAILED'" in call[0][0]),
        None,
    )
    assert failed_call is not None, "Expected an UPDATE setting status='FAILED'"
    assert "PROVIDER_TRUNCATED" in failed_call[0][1][0]


def test_parse_with_llm_passes_configured_output_token_budget():
    """The configured LLM_MAX_OUTPUT_TOKENS must be forwarded to the provider."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks()
    patches = _task_patches(mock_db, mock_parsed_llm)

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        stack.enter_context(patch("app.tasks.settings.LLM_MAX_OUTPUT_TOKENS", 32000))
        mock_generate = stack.enter_context(
            patch(
                "app.tasks.llm_client.generate_json",
                return_value='{"parsed": "ok"}',
            )
        )
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    assert mock_generate.call_args.kwargs["max_tokens"] == 32000


def test_parse_with_llm_rate_limit_exhaustion_marks_report_failed():
    """When rate-limit retries are exhausted (MaxRetriesExceededError), report is marked FAILED."""
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks()
    patches = _task_patches(mock_db, mock_parsed_llm)
    patches[7] = patch(
        "app.tasks.wait_for_token",
        side_effect=RuntimeError("RATE_LIMIT: token wait exceeded max_wait_seconds"),
    )

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        stack.enter_context(
            patch.object(
                parse_with_llm,
                "retry",
                side_effect=MaxRetriesExceededError("Rate limit retries exhausted"),
            )
        )

        with pytest.raises(MaxRetriesExceededError):
            parse_with_llm("prop_1", "rep_1", "123 Fake St")

    execute_calls = mock_cursor.execute.call_args_list
    failed_call = next(
        (call for call in execute_calls if "status='FAILED'" in call[0][0]),
        None,
    )
    assert failed_call is not None, "Expected an UPDATE setting status='FAILED'"
    error_param = failed_call[0][1][0]
    assert "RATE_LIMIT" in error_param


# ── Repair loop and PII-safe error handling ────────────────────────────────

RAW_MODEL_MARKER = "SECRET_COUNCIL_APPLICANT_NAME_XYZ"


def _repair_patches(mock_db, mock_parsed, generate_mock, validate_side_effect):
    """Patches for the validation/repair path.

    Returns a dict of context managers so each test can enter them in order.
    """
    from app.schemas.confidence import ConfidenceResult

    return {
        "db": patch("app.tasks.acquire_db_connection", mock_db),
        "prompt": patch("app.tasks.build_user_prompt", return_value="prompt"),
        "generate": patch("app.tasks.llm_client.generate_json", generate_mock),
        "validate": patch(
            "app.tasks.LlmOutput.model_validate_json", side_effect=validate_side_effect
        ),
        "merge": patch("app.tasks.merge_model_output", return_value=mock_parsed),
        "confidence": patch(
            "app.tasks.compute_confidence",
            return_value=ConfidenceResult(scores={"overall_avg": 0.9}, overall="HIGH"),
        ),
        "quota": patch("app.tasks.is_daily_quota_exhausted", return_value=False),
        "token": patch("app.tasks.wait_for_token", return_value=None),
        "record": patch("app.tasks.record_llm_request", return_value=None),
    }


def test_parse_with_llm_repairs_exactly_once():
    """Invalid JSON → one repair call → valid output succeeds."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks()
    generate_mock = MagicMock(return_value=f'{{"raw": "{RAW_MODEL_MARKER}"}}')

    patches = _repair_patches(
        mock_db, mock_parsed_llm, generate_mock, [ValueError("bad json"), mock_parsed_llm]
    )
    with ExitStack() as stack:
        for ctx in patches.values():
            stack.enter_context(ctx)
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    assert generate_mock.call_count == 2
    repair_prompt = generate_mock.call_args_list[1].args[1]
    assert "REPAIR REQUIRED" in repair_prompt
    assert "bad json" in repair_prompt


def test_parse_with_llm_does_not_repair_more_than_once():
    """Invalid JSON twice must stop after one repair, not loop."""
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks()
    generate_mock = MagicMock(return_value=f'{{"raw": "{RAW_MODEL_MARKER}"}}')

    patches = _repair_patches(
        mock_db, mock_parsed_llm, generate_mock, [ValueError("bad"), ValueError("still bad")]
    )
    with ExitStack() as stack:
        for ctx in patches.values():
            stack.enter_context(ctx)
        stack.enter_context(patch.object(parse_with_llm, "max_retries", 3))
        stack.enter_context(patch.object(parse_with_llm.request, "retries", 3))
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    assert generate_mock.call_count == 2

    execute_calls = mock_cursor.execute.call_args_list
    failed_call = next(
        (call for call in execute_calls if "status='FAILED'" in call[0][0]),
        None,
    )
    assert failed_call is not None, "Expected an UPDATE setting status='FAILED'"
    error_param = failed_call[0][1][0]
    # The raw model body must never be persisted into error_message.
    assert RAW_MODEL_MARKER not in error_param
    assert "Raw:" not in error_param
    assert "failed Pydantic validation after repair" in error_param


def test_validation_failure_log_has_no_raw_body_in_production(caplog):
    """Production logs must not contain raw model output (council-text PII)."""
    import logging

    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks()
    generate_mock = MagicMock(return_value=f'{{"raw": "{RAW_MODEL_MARKER}"}}')

    patches = _repair_patches(
        mock_db, mock_parsed_llm, generate_mock, [ValueError("bad"), ValueError("still bad")]
    )
    with ExitStack() as stack:
        for ctx in patches.values():
            stack.enter_context(ctx)
        stack.enter_context(patch("app.tasks.settings.ENVIRONMENT", "production"))
        stack.enter_context(patch.object(parse_with_llm, "max_retries", 3))
        stack.enter_context(patch.object(parse_with_llm.request, "retries", 3))
        with caplog.at_level(logging.DEBUG):
            parse_with_llm("prop_1", "rep_1", "123 Fake St")

    assert RAW_MODEL_MARKER not in caplog.text
    assert "excerpt withheld" in caplog.text


def test_validation_summary_excludes_input_values():
    """Pydantic's default repr echoes input values; our summary must not."""
    from pydantic import BaseModel, ValidationError

    from app.tasks import _summarise_validation_error

    class _Model(BaseModel):
        count: int

    try:
        _Model.model_validate({"count": RAW_MODEL_MARKER})
    except ValidationError as exc:
        summary = _summarise_validation_error(exc)

    assert RAW_MODEL_MARKER not in summary
    assert "count" in summary


def test_json_mode_payload_is_off_by_default():
    """LLM_JSON_MODE must not be sent to the provider unless enabled."""
    from app.tasks import _response_format

    assert _response_format() is None


def test_json_mode_payload_when_enabled():
    from app.tasks import _response_format

    with patch("app.tasks.settings.LLM_JSON_MODE", True):
        assert _response_format() == {"type": "json_object"}


# ── Deterministic assembly gate (Phase 4) ──────────────────────────────────

NO_COUNCIL_RAW = {
    "zoning_code": "GRZ1",
    "zoning_label": "General Residential Zone - Schedule 1",
    "lga_name": "Boroondara",
    "flood_risk": "LOW",
    "bushfire_risk": "NONE",
    "nbn": {"tech_type": "FTTP", "service_status": "available"},
    "demographics": {"latest": {"total_population": 171000}},
    "nearby_schools": {
        "schools_by_type": {
            "Primary": [
                {
                    "name": "Hawthorn Primary School",
                    "distance_km": 0.6,
                    "in_catchment": True,
                    "enrolments": 420,
                    "sector": "Government",
                }
            ]
        }
    },
    "council_planning_applications_text": None,
    "council_meeting_minutes_text": "",
}


def test_no_council_text_completes_without_any_provider_call():
    """A property with no council text must complete READY with zero LLM calls."""
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, _ = _make_task_mocks()
    mock_cursor.fetchone.side_effect = [
        {"raw_scraped_data": NO_COUNCIL_RAW},
        None,  # no requesting user -> no email
    ]

    generate = MagicMock(side_effect=AssertionError("provider must not be called"))
    record = MagicMock()
    patches = _task_patches(mock_db, MagicMock())
    patches[2] = patch("app.tasks.llm_client.generate_json", generate)
    patches[8] = patch("app.tasks.record_llm_request", record)

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    generate.assert_not_called()
    record.assert_not_called()

    # The deterministic sections were persisted, not a provider response.
    execute_calls = mock_cursor.execute.call_args_list
    ready_call = next(
        (call for call in execute_calls if "llm_parsed_insights" in call[0][0]),
        None,
    )
    assert ready_call is not None, "Expected the READY upsert"
    persisted = json.loads(ready_call[0][1][0])
    assert persisted["zoning_and_planning"]["zoning_code"] == "GRZ1"
    assert persisted["infrastructure"] == []


def test_council_text_merges_model_output_over_deterministic_sections():
    """With council text, the model output is merged over the deterministic base."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks()
    merged = MagicMock()
    merged.model_dump.return_value = {"merged": True}

    patches = _task_patches(mock_db, mock_parsed_llm)
    patches[4] = patch("app.tasks.merge_model_output", return_value=merged)

    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        merge_mock = stack.enter_context(
            patch("app.tasks.merge_model_output", return_value=merged)
        )
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    merge_mock.assert_called_once()
    deterministic, model_output = merge_mock.call_args.args
    assert deterministic.zoning_and_planning.zoning_code is None
    assert model_output is mock_parsed_llm


# ── Transaction scope (Phase 6) ─────────────────────────────────────────────


def test_provider_call_runs_without_an_open_transaction():
    """The provider call must happen outside a DB transaction.

    ``llm_started_at`` is stamped and committed immediately before the
    network call; holding the transaction from the earlier SELECT open across
    a multi-second provider request would pin a snapshot and a pooled
    connection. Record the DB event log and assert the last event before the
    provider call is that commit.
    """
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks(user_row=None)
    events: list[str] = []

    def _record_execute(sql, *args, **kwargs):
        events.append("SQL:" + " ".join(sql.split()))

    mock_cursor.execute.side_effect = _record_execute
    mock_db.return_value.commit.side_effect = lambda: events.append("COMMIT")

    def _record_provider(*args, **kwargs):
        events.append("PROVIDER")
        return '{"parsed": "ok"}'

    with ExitStack() as stack:
        for p in _task_patches(mock_db, mock_parsed_llm):
            stack.enter_context(p)
        # Entered last, so this overrides the default generate_json patch.
        stack.enter_context(
            patch("app.tasks.llm_client.generate_json", side_effect=_record_provider)
        )
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    provider_idx = events.index("PROVIDER")
    assert events[provider_idx - 1] == "COMMIT"
    assert "llm_started_at" in events[provider_idx - 2]


def test_repair_takes_a_second_rate_limit_token_and_requeries_quota():
    """A repair is a second billed request: it must not bypass the limiter."""
    from app.tasks import parse_with_llm

    mock_db, _, mock_parsed_llm = _make_task_mocks()
    generate_mock = MagicMock(return_value='{"parsed": "ok"}')
    patches = _repair_patches(
        mock_db,
        mock_parsed_llm,
        generate_mock,
        [ValueError("bad json"), mock_parsed_llm],
    )

    with ExitStack() as stack:
        for ctx in patches.values():
            stack.enter_context(ctx)
        token_mock = stack.enter_context(patch("app.tasks.wait_for_token", return_value=None))
        quota_mock = stack.enter_context(
            patch("app.tasks.is_daily_quota_exhausted", return_value=False)
        )
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    assert generate_mock.call_count == 2
    # One token for the first call, one for the repair.
    assert token_mock.call_count == 2
    assert quota_mock.call_count >= 2


def test_superseded_cycle_returns_before_calling_the_provider():
    """A newer request wipes raw_scraped_data; the stale task must stop."""
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks()
    mock_cursor.fetchone.side_effect = [
        {"raw_scraped_data": None, "queued_at": "2026-01-01T00:00:00Z"}
    ]
    generate_mock = MagicMock(return_value='{"parsed": "ok"}')

    with ExitStack() as stack:
        for p in _task_patches(mock_db, mock_parsed_llm):
            stack.enter_context(p)
        generate_mock = stack.enter_context(
            patch("app.tasks.llm_client.generate_json", generate_mock)
        )
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    generate_mock.assert_not_called()
    assert not any(
        "status='READY'" in call.args[0] for call in mock_cursor.execute.call_args_list
    )


def test_superseded_ready_update_does_not_stamp_finish_or_send_email():
    """If the cycle marker changed, the READY update matches zero rows."""
    from app.tasks import parse_with_llm

    mock_db, mock_cursor, mock_parsed_llm = _make_task_mocks(
        user_row={"email": "test@example.com", "slug": "123-fake-st"}
    )
    mock_cursor.fetchone.side_effect = [
        {
            "raw_scraped_data": {
                "council_planning_applications_text": "DA-2024-0001: Approved."
            },
            "queued_at": "2026-01-01T00:00:00Z",
        },
        {"email": "test@example.com", "slug": "123-fake-st"},
    ]
    # Zero rows touched by the guarded READY update.
    mock_cursor.rowcount = 0

    with ExitStack() as stack:
        for p in _task_patches(mock_db, mock_parsed_llm):
            stack.enter_context(p)
        send_email = stack.enter_context(
            patch("app.services.email.send_report_ready_email")
        )
        parse_with_llm("prop_1", "rep_1", "123 Fake St")

    send_email.assert_not_called()
    assert not any(
        "llm_finished_at" in call.args[0] for call in mock_cursor.execute.call_args_list
    )
