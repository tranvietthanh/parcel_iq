"""Unit tests for the OpenAI-compatible provider adapter.

Covers the truncation/empty-content guards that keep a reasoning model whose
`reasoning_tokens` exhaust `max_tokens` from being mistaken for a validation
error (which used to trigger pointless retries).
"""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest
import requests

from app.services.providers.anthropic_provider import AnthropicClient
from app.services.providers.base import LlmProvider
from app.services.providers.google_provider import GoogleAIClient
from app.services.providers.openai_provider import OpenAIClient


def _ok_response(content: str = '{"ok": true}') -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    resp.json.return_value = {
        "choices": [{"finish_reason": "stop", "message": {"content": content}}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5},
    }
    return resp


def _error_response(status: int, headers: dict | None = None) -> MagicMock:
    resp = MagicMock()
    resp.status_code = status
    resp.headers = headers or {}
    resp.text = "provider error body"
    resp.raise_for_status.side_effect = requests.HTTPError(f"{status} error")
    return resp


class TestOpenAIProvider:
    def test_implements_llm_provider(self) -> None:
        """OpenAIClient must inherit from LlmProvider and expose model_name."""
        client = OpenAIClient(api_key="test-key", model="glm-5.4")
        assert isinstance(client, LlmProvider)
        assert client.model_name == "glm-5.4"

    @patch("requests.Session.post")
    def test_request_payload_sends_max_tokens(self, mock_post: MagicMock) -> None:
        """The requested max_tokens must reach the API payload."""
        mock_post.return_value = _ok_response()

        client = OpenAIClient(api_key="test-key", model="glm-5.4")
        result = client.generate_json("system", "user", max_tokens=32000)

        assert result == '{"ok": true}'
        call_args, call_kwargs = mock_post.call_args
        assert call_args[0] == "https://api.openai.com/v1/chat/completions"
        payload = call_kwargs["json"]
        assert payload["model"] == "glm-5.4"
        assert payload["max_tokens"] == 32000
        assert payload["temperature"] == 0.0

    def test_default_max_tokens_is_the_derived_floor(self) -> None:
        """The default budget is the plan's floor until the p99 baseline exists."""
        import inspect

        sig = inspect.signature(OpenAIClient.generate_json)
        assert sig.parameters["max_tokens"].default == 8000

    @patch("requests.Session.post")
    def test_response_format_omitted_by_default(self, mock_post: MagicMock) -> None:
        """The default request shape must not change (JSON mode ships off)."""
        mock_post.return_value = _ok_response()

        OpenAIClient(api_key="k", model="m").generate_json("system", "user")

        payload = mock_post.call_args.kwargs["json"]
        assert "response_format" not in payload

    @patch("requests.Session.post")
    def test_response_format_included_when_requested(self, mock_post: MagicMock) -> None:
        """JSON mode must reach the request payload when explicitly enabled."""
        mock_post.return_value = _ok_response()

        OpenAIClient(api_key="k", model="m").generate_json(
            "system", "user", response_format={"type": "json_object"}
        )

        payload = mock_post.call_args.kwargs["json"]
        assert payload["response_format"] == {"type": "json_object"}

    @patch("app.services.providers.openai_provider.time.sleep")
    @patch("requests.Session.post")
    def test_429_is_retried_in_process(
        self, mock_post: MagicMock, mock_sleep: MagicMock
    ) -> None:
        """A single 429 followed by 200 must succeed without raising."""
        mock_post.side_effect = [_error_response(429), _ok_response()]

        client = OpenAIClient(api_key="k", model="m")
        assert client.generate_json("system", "user") == '{"ok": true}'
        assert mock_post.call_count == 2
        mock_sleep.assert_called_once()

    @patch("app.services.providers.openai_provider.time.sleep")
    @patch("requests.Session.post")
    def test_retry_honours_retry_after(
        self, mock_post: MagicMock, mock_sleep: MagicMock
    ) -> None:
        mock_post.side_effect = [_error_response(503, {"Retry-After": "7"}), _ok_response()]

        OpenAIClient(api_key="k", model="m").generate_json("system", "user")

        mock_sleep.assert_called_once_with(7.0)

    @patch("app.services.providers.openai_provider.time.sleep")
    @patch("requests.Session.post")
    def test_retry_exhaustion_raises_original_error(
        self, mock_post: MagicMock, mock_sleep: MagicMock
    ) -> None:
        """After the final attempt the original HTTPError must surface."""
        mock_post.side_effect = [_error_response(502), _error_response(502)]

        client = OpenAIClient(api_key="k", model="m")
        with pytest.raises(requests.HTTPError):
            client.generate_json("system", "user")

        assert mock_post.call_count == 2
        mock_sleep.assert_called_once()

    @patch("app.services.providers.openai_provider.time.sleep")
    @patch("requests.Session.post")
    def test_deterministic_4xx_is_not_retried(
        self, mock_post: MagicMock, mock_sleep: MagicMock
    ) -> None:
        """A 400 is a request bug, not a transient failure — fail immediately."""
        mock_post.return_value = _error_response(400)

        client = OpenAIClient(api_key="k", model="m")
        with pytest.raises(requests.HTTPError):
            client.generate_json("system", "user")

        assert mock_post.call_count == 1
        mock_sleep.assert_not_called()

    @patch("requests.Session.post")
    def test_truncation_raises_provider_truncated(self, mock_post: MagicMock) -> None:
        """finish_reason=length must raise PROVIDER_TRUNCATED, not return partial JSON."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "choices": [{"finish_reason": "length", "message": {"content": '{"incomplete": "js'}}],
            "usage": {
                "completion_tokens": 3000,
                "completion_tokens_details": {"reasoning_tokens": 2943},
            },
        }
        mock_post.return_value = mock_resp

        client = OpenAIClient(api_key="test-key", model="glm-5.4")
        with pytest.raises(RuntimeError, match="PROVIDER_TRUNCATED: openai finish_reason=length"):
            client.generate_json("system", "user", max_tokens=3000)

    @patch("requests.Session.post")
    def test_empty_content_raises_provider_no_content(self, mock_post: MagicMock) -> None:
        """A completion with no content must raise PROVIDER_NO_CONTENT."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "choices": [{"finish_reason": "stop", "message": {"content": ""}}],
        }
        mock_post.return_value = mock_resp

        client = OpenAIClient(api_key="test-key", model="glm-5.4")
        with pytest.raises(RuntimeError, match="PROVIDER_NO_CONTENT"):
            client.generate_json("system", "user")

    @patch("requests.Session.post")
    def test_missing_choices_raises(self, mock_post: MagicMock) -> None:
        """An empty choices array must raise rather than silently return None."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {"choices": []}
        mock_post.return_value = mock_resp

        client = OpenAIClient(api_key="test-key", model="glm-5.4")
        with pytest.raises(RuntimeError, match="No choices returned"):
            client.generate_json("system", "user")


class TestProviderContractParity:
    """All providers must accept the shared generate_json signature."""

    @pytest.mark.parametrize(
        "client_factory",
        [
            lambda: OpenAIClient(api_key="k", model="m"),
            lambda: AnthropicClient(api_key="k", model="m"),
            lambda: GoogleAIClient(api_key="k", model="m"),
        ],
    )
    def test_response_format_keyword_is_accepted(self, client_factory) -> None:
        import inspect

        sig = inspect.signature(client_factory().generate_json)
        assert "response_format" in sig.parameters
        assert sig.parameters["response_format"].default is None
        assert sig.parameters["max_tokens"].default == 8000

    @patch("requests.Session.post")
    def test_anthropic_ignores_response_format(self, mock_post: MagicMock) -> None:
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "stop_reason": "end_turn",
            "content": [{"type": "text", "text": '{"ok": true}'}],
        }
        mock_post.return_value = mock_resp

        result = AnthropicClient(api_key="k", model="m").generate_json(
            "system", "user", response_format={"type": "json_object"}
        )

        assert result == '{"ok": true}'
        assert "response_format" not in mock_post.call_args.kwargs["json"]

    @patch("requests.Session.post")
    def test_google_ignores_response_format(self, mock_post: MagicMock) -> None:
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "candidates": [
                {"finishReason": "STOP", "content": {"parts": [{"text": '{"ok": true}'}]}}
            ]
        }
        mock_post.return_value = mock_resp

        result = GoogleAIClient(api_key="k", model="m").generate_json(
            "system", "user", response_format={"type": "json_object"}
        )

        assert result == '{"ok": true}'
        assert "response_format" not in mock_post.call_args.kwargs["json"]
