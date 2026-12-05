"""Tests for base adapter."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from app.adapters.base import BaseAdapter
from app.adapters.browser_base import BaseBrowserAdapter, COUNCIL_RATE_HOST


class ConcreteAdapter(BaseAdapter):
    """Concrete implementation for testing."""

    def scrape(self, job: dict) -> dict:
        return {"test": True}


class TestBaseAdapter:
    """Tests for the BaseAdapter abstract class."""

    def test_concrete_adapter_scrape(self, sample_job: dict):
        adapter = ConcreteAdapter()
        result = adapter.scrape(sample_job)
        assert result == {"test": True}

    def test_adapter_stores_base_url_and_config(self):
        adapter = ConcreteAdapter(
            base_url="https://example.com",
            config={"key": "value"},
        )
        assert adapter.base_url == "https://example.com"
        assert adapter.config == {"key": "value"}

    def test_adapter_defaults(self):
        adapter = ConcreteAdapter()
        assert adapter.base_url == ""
        assert adapter.config == {}

    @patch("app.adapters.base.httpx.request")
    def test_fetch_json_success(self, mock_request: MagicMock):
        mock_resp = MagicMock()
        mock_resp.json.return_value = {"data": "test"}
        mock_resp.raise_for_status = MagicMock()
        mock_request.return_value = mock_resp

        adapter = ConcreteAdapter()
        result = adapter.fetch_json("https://api.example.com/data")
        assert result == {"data": "test"}
        
        # Verify it was called with default GET method
        mock_request.assert_called_once()
        call_kwargs = mock_request.call_args.kwargs
        assert call_kwargs["method"] == "GET"
        assert call_kwargs["url"] == "https://api.example.com/data"

    @patch("app.adapters.base.httpx.request")
    def test_fetch_json_retries_on_failure(self, mock_request: MagicMock):
        mock_request.side_effect = [
            Exception("timeout"),
            Exception("timeout"),
            MagicMock(
                json=MagicMock(return_value={"ok": True}),
                raise_for_status=MagicMock(),
            ),
        ]

        adapter = ConcreteAdapter()
        result = adapter.fetch_json("https://api.example.com/data")
        assert result == {"ok": True}
        assert mock_request.call_count == 3

    @patch("app.adapters.base.wait_for_token")
    @patch("app.adapters.base.httpx.request")
    def test_fetch_json_throttles_the_target_host(
        self, mock_request: MagicMock, mock_wait: MagicMock
    ):
        """The rate limiter must be keyed on the URL's host, not a global bucket."""
        mock_request.return_value = MagicMock(
            json=MagicMock(return_value={"ok": True}),
            raise_for_status=MagicMock(),
        )

        ConcreteAdapter().fetch_json("https://api.vicplan.example/path")

        mock_wait.assert_called_once_with("api.vicplan.example")


class _ConcreteBrowserAdapter(BaseBrowserAdapter):
    def _run_scrape(self, page, job):  # noqa: ARG002
        return {}


class TestBrowserAdapterThrottling:
    """Council navigation must go through the shared council bucket."""

    @patch("app.adapters.browser_base.wait_for_token")
    def test_goto_acquires_a_council_token(self, mock_wait: MagicMock):
        page = MagicMock()
        _ConcreteBrowserAdapter()._goto(page, "https://council.example/planning")

        mock_wait.assert_called_once_with(COUNCIL_RATE_HOST)
        page.goto.assert_called_once_with("https://council.example/planning")

    @patch("app.adapters.browser_base.wait_for_token")
    def test_pdf_fetch_acquires_a_council_token(self, mock_wait: MagicMock):
        page = MagicMock()
        page.context.request.get.return_value.body.return_value = b"%PDF-1.4"

        with patch("app.services.minio_client.store_raw_pdf"), patch(
            "app.utils.pdf_extract.extract_text_from_pdf_bytes", return_value="text"
        ):
            _ConcreteBrowserAdapter()._extract_pdf(
                "https://council.example/minutes.pdf", "prop-1", page
            )

        mock_wait.assert_called_once_with(COUNCIL_RATE_HOST)

    @patch("app.adapters.browser_base.wait_for_token")
    def test_throttle_failure_does_not_break_navigation(self, mock_wait: MagicMock):
        mock_wait.side_effect = RuntimeError("redis down")
        page = MagicMock()

        _ConcreteBrowserAdapter()._goto(page, "https://council.example/planning")

        page.goto.assert_called_once()
