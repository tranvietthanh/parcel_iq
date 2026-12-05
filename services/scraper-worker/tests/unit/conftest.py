"""Unit-test fixtures.

Adapter tests mock ``acquire_db_connection`` but not the matching release, so
an autouse fixture replaces the real pool release with a mock. This keeps the
tests hermetic (no attempt to reach Postgres) without changing production code.
Tests that assert on release can still inspect the module attribute.
"""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest


@pytest.fixture(autouse=True)
def _mock_adapter_db_release(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.adapters.national import abs_census, nbnco

    monkeypatch.setattr(abs_census, "release_db_connection", MagicMock())
    monkeypatch.setattr(nbnco, "release_db_connection", MagicMock())
