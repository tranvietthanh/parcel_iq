"""Unit tests for the OpenAI-compatible provider adapter.

Covers the truncation/empty-content guards that keep a reasoning model whose
`reasoning_tokens` exhaust `max_tokens` from being mistaken for a validation
error (which used to trigger pointless retries).
"""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from app.services.providers.base import LlmProvider
from app.services.providers.openai_provider import OpenAIClient


class TestOpenAIProvider:
    def test_implements_llm_provider(self) -> None:
        """OpenAIClient must inherit from LlmProvider and expose model_name."""
        client = OpenAIClient(api_key="test-key", model="glm-5.4")
        assert isinstance(client, LlmProvider)
        assert client.model_name == "glm-5.4"

    @patch("requests.Session.post")
    def test_request_payload_sends_max_tokens(self, mock_post: MagicMock) -> None:
        """The requested max_tokens must reach the API payload."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "choices": [{"finish_reason": "stop", "message": {"content": '{"ok": true}'}}]
        }
        mock_post.return_value = mock_resp

        client = OpenAIClient(api_key="test-key", model="glm-5.4")
        result = client.generate_json("system", "user", max_tokens=32000)

        assert result == '{"ok": true}'
        call_args, call_kwargs = mock_post.call_args
        assert call_args[0] == "https://api.openai.com/v1/chat/completions"
        payload = call_kwargs["json"]
        assert payload["model"] == "glm-5.4"
        assert payload["max_tokens"] == 32000
        assert payload["temperature"] == 0.0

    def test_default_max_tokens_leaves_room_for_reasoning(self) -> None:
        """The default budget must exceed a reasoning model's thinking cost."""
        import inspect

        sig = inspect.signature(OpenAIClient.generate_json)
        assert sig.parameters["max_tokens"].default == 32000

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
