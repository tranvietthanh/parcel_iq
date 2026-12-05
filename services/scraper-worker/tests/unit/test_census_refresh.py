"""Connection-ownership tests for the ABS census refresh task."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest


def test_census_refresh_releases_pooled_connection_on_failure():
    """The failure path used to close a pooled connection, leaking a slot."""
    from app.tasks_census_refresh import refresh_abs_census_complete

    with (
        patch("app.tasks_census_refresh.acquire_db_connection") as mock_acquire,
        patch("app.tasks_census_refresh.release_db_connection") as mock_release,
        patch(
            "app.tasks_census_refresh.count_cached_regional_data",
            side_effect=RuntimeError("ABS unavailable"),
        ),
        patch.object(
            refresh_abs_census_complete,
            "retry",
            side_effect=RuntimeError("retrying"),
        ),
    ):
        with pytest.raises(RuntimeError, match="retrying"):
            refresh_abs_census_complete.run(delete_existing=True)

    mock_acquire.assert_called_once()
    mock_release.assert_called_once_with(mock_acquire.return_value)
    mock_acquire.return_value.close.assert_not_called()
