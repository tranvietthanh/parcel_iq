"""029_add_report_stage_timings.py - Add per-stage timing columns to property_reports

Revision ID: 029
Revises: 028
Create Date: 2026-12-01
"""
from typing import Sequence, Union

from alembic import op

revision: str = "029"
down_revision: Union[str, None] = "028"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Stage timings for the ingestion pipeline. All nullable and never
    # backfilled: rows written before this migration simply have no timing.
    # Values are always written with NOW() so durations are computed from a
    # single clock (Postgres), never from per-pod Python clocks.
    op.execute("ALTER TABLE property_reports ADD COLUMN queued_at TIMESTAMPTZ")
    op.execute("ALTER TABLE property_reports ADD COLUMN scrape_started_at TIMESTAMPTZ")
    op.execute("ALTER TABLE property_reports ADD COLUMN scrape_finished_at TIMESTAMPTZ")
    op.execute("ALTER TABLE property_reports ADD COLUMN llm_started_at TIMESTAMPTZ")
    op.execute("ALTER TABLE property_reports ADD COLUMN llm_finished_at TIMESTAMPTZ")

    # `check_dlq` filters on status + updated_at; the existing indexes cover
    # `status` alone and `property_id, created_at`. This composite keeps the
    # stuck-report scan off a sequential scan as the table grows.
    op.execute(
        "CREATE INDEX idx_reports_status_updated_at ON property_reports (status, updated_at)"
    )


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS idx_reports_status_updated_at")
    op.execute("ALTER TABLE property_reports DROP COLUMN IF EXISTS llm_finished_at")
    op.execute("ALTER TABLE property_reports DROP COLUMN IF EXISTS llm_started_at")
    op.execute("ALTER TABLE property_reports DROP COLUMN IF EXISTS scrape_finished_at")
    op.execute("ALTER TABLE property_reports DROP COLUMN IF EXISTS scrape_started_at")
    op.execute("ALTER TABLE property_reports DROP COLUMN IF EXISTS queued_at")
