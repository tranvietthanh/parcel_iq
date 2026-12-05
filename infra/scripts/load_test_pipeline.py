#!/usr/bin/env python3
"""Load-test harness for the ingestion pipeline (Phase 7).

Dispatches N scrape tasks, samples queue depths and report statuses every
10 seconds, then prints per-stage p50/p95 and an extrapolated reports/day
figure recorded as a **local upper bound** (compose does not enforce the K8s
resource limits).

Safety:
  * ``--target prod`` is refused unless ``--confirm-prod`` is also passed.
  * ``--dry-run`` selects properties and prints the plan without dispatching.

Usage:
  python load_test_pipeline.py --count 100 --dry-run
  python load_test_pipeline.py --count 500 --state VIC
  make load-test-pipeline count=500

Environment:
  DATABASE_URL  libpq DSN (``postgresql+psycopg2://`` prefix is stripped)
  REDIS_URL     Celery broker (default redis://localhost:6379/0)
"""

from __future__ import annotations

import argparse
import csv
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import psycopg2
import psycopg2.extras
import redis as redis_lib

QUEUE_DATA = "data_acquisition_queue"
QUEUE_LLM = "llm_processing_queue"
TERMINAL_STATUSES = ("READY", "FAILED")
DEFAULT_INTERVAL_SECONDS = 10
DEFAULT_TIMEOUT_SECONDS = 4 * 3600

SELECT_CANDIDATES_SQL = """
SELECT
    p.id::text                                   AS property_id,
    p.gnaf_pid,
    p.address_string,
    p.state,
    ST_Y(p.geom::geometry)                       AS latitude,
    ST_X(p.geom::geometry)                       AS longitude,
    COALESCE(z.name, 'UNKNOWN')                  AS lga_name
FROM properties p
LEFT JOIN property_reports pr ON pr.property_id = p.id
LEFT JOIN spatial_zones z ON z.id = p.lga_id AND z.zone_type = 'LGA'
WHERE pr.id IS NULL
  AND p.state = %(state)s
ORDER BY random()
LIMIT %(limit)s
"""

STATUS_COUNTS_SQL = """
SELECT status, count(*) AS n
FROM property_reports
WHERE property_id = ANY(%(ids)s::uuid[])
GROUP BY status
"""

STAGE_TIMINGS_SQL = """
SELECT
    pr.id::text AS report_id,
    pr.status,
    EXTRACT(EPOCH FROM (pr.scrape_started_at - pr.queued_at))          AS queue_seconds,
    EXTRACT(EPOCH FROM (pr.scrape_finished_at - pr.scrape_started_at)) AS scrape_seconds,
    EXTRACT(EPOCH FROM (pr.llm_started_at - pr.scrape_finished_at))    AS dispatch_seconds,
    EXTRACT(EPOCH FROM (pr.llm_finished_at - pr.llm_started_at))       AS llm_seconds,
    EXTRACT(EPOCH FROM (pr.llm_finished_at - pr.queued_at))            AS total_seconds
FROM property_reports pr
WHERE pr.property_id = ANY(%(ids)s::uuid[])
"""


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--count", type=int, default=100, help="reports to dispatch")
    parser.add_argument("--state", default="VIC", help="property state filter")
    parser.add_argument(
        "--property-ids-file",
        type=Path,
        default=None,
        help="reuse an existing list of property IDs (one per line) instead of selecting",
    )
    parser.add_argument(
        "--target",
        choices=("local", "staging", "prod"),
        default="local",
        help="deployment the broker/DB point at (default: local)",
    )
    parser.add_argument(
        "--confirm-prod",
        action="store_true",
        help="required in addition to --target prod",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="select and print the plan without dispatching anything",
    )
    parser.add_argument(
        "--interval",
        type=int,
        default=DEFAULT_INTERVAL_SECONDS,
        help="sampling interval in seconds (default: 10)",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=DEFAULT_TIMEOUT_SECONDS,
        help="give up sampling after this many seconds (default: 14400)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="CSV output path (default: load-test-<timestamp>.csv in cwd)",
    )
    args = parser.parse_args(argv)

    if args.target == "prod" and not args.confirm_prod:
        parser.error("--target prod requires --confirm-prod; refusing to run")
    if args.count < 1:
        parser.error("--count must be >= 1")
    return args


def dsn() -> str:
    url = os.environ.get(
        "DATABASE_URL",
        "postgresql+psycopg2://parceliq:devpassword@localhost:5432/parceliq",
    )
    return url.replace("postgresql+psycopg2://", "postgresql://")


def redis_url() -> str:
    return os.environ.get("REDIS_URL", "redis://localhost:6379/0")


def select_properties(conn, args) -> list[dict]:
    """Return the property rows to dispatch, or a printed plan in dry-run."""
    if args.property_ids_file:
        ids = [
            line.strip()
            for line in args.property_ids_file.read_text().splitlines()
            if line.strip() and not line.startswith("#")
        ][: args.count]
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                """
                SELECT
                    p.id::text AS property_id, p.gnaf_pid, p.address_string,
                    p.state, ST_Y(p.geom::geometry) AS latitude,
                    ST_X(p.geom::geometry) AS longitude,
                    COALESCE(z.name, 'UNKNOWN') AS lga_name
                FROM properties p
                LEFT JOIN spatial_zones z ON z.id = p.lga_id AND z.zone_type = 'LGA'
                WHERE p.id = ANY(%(ids)s::uuid[])
                """,
                {"ids": ids},
            )
            return cur.fetchall()

    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(SELECT_CANDIDATES_SQL, {"state": args.state, "limit": args.count})
        return cur.fetchall()


def dispatch(properties: list[dict]) -> list[str]:
    """Send every property to the scraper queue; return the property IDs."""
    from celery import Celery

    app = Celery(set_as_current=False, broker=redis_url())
    for prop in properties:
        app.send_task(
            "scraper_worker.tasks.scrape_property",
            kwargs={
                "property_id": prop["property_id"],
                "gnaf_pid": prop.get("gnaf_pid"),
                "address_string": prop.get("address_string"),
                "latitude": float(prop["latitude"]) if prop.get("latitude") is not None else None,
                "longitude": float(prop["longitude"]) if prop.get("longitude") is not None else None,
                "lga_name": prop.get("lga_name"),
                "state": prop.get("state"),
                "priority": 5,
            },
            queue=QUEUE_DATA,
        )
    return [p["property_id"] for p in properties]


def sample_once(rdb, conn, ids: list[str]) -> dict:
    """One sampling row: queue depths + status counts for the dispatched set."""
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(STATUS_COUNTS_SQL, {"ids": ids})
        counts = {row["status"]: row["n"] for row in cur.fetchall()}
    row = {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "data_queue_depth": int(rdb.llen(QUEUE_DATA) or 0),
        "llm_queue_depth": int(rdb.llen(QUEUE_LLM) or 0),
        "queued": counts.get("QUEUING", 0),
        "processing": counts.get("PROCESSING", 0),
        "ready": counts.get("READY", 0),
        "failed": counts.get("FAILED", 0),
    }
    return row


def wait_for_drain(rdb, conn, ids: list[str], interval: int, timeout: int, out_path: Path) -> list[dict]:
    """Sample every ``interval`` seconds until terminal or timeout."""
    samples: list[dict] = []
    started = time.monotonic()
    fieldnames = None
    with out_path.open("w", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=[])  # fieldnames set on first row
        while True:
            row = sample_once(rdb, conn, ids)
            row["elapsed_s"] = round(time.monotonic() - started, 1)
            samples.append(row)
            if fieldnames is None:
                fieldnames = list(row.keys())
                writer.fieldnames = fieldnames
                writer.writeheader()
            writer.writerow(row)
            fh.flush()

            terminal = row["ready"] + row["failed"]
            print(
                f"[{row['elapsed_s']:>7.1f}s] data_q={row['data_queue_depth']} "
                f"llm_q={row['llm_queue_depth']} ready={row['ready']} "
                f"failed={row['failed']} processing={row['processing']} queued={row['queued']}",
                flush=True,
            )
            if terminal >= len(ids):
                break
            if time.monotonic() - started > timeout:
                print(f"Timed out after {timeout}s with {len(ids) - terminal} reports unfinished.")
                break
            time.sleep(interval)
    return samples


def percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round(pct * (len(ordered) - 1)))))
    return ordered[idx]


def stage_summary(conn, ids: list[str]) -> dict:
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(STAGE_TIMINGS_SQL, {"ids": ids})
        rows = cur.fetchall()
    summary = {}
    for stage in ("queue_seconds", "scrape_seconds", "dispatch_seconds", "llm_seconds", "total_seconds"):
        values = [float(r[stage]) for r in rows if r[stage] is not None]
        summary[stage] = {
            "n": len(values),
            "p50": percentile(values, 0.50),
            "p95": percentile(values, 0.95),
        }
    return summary


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    conn = psycopg2.connect(dsn())
    rdb = redis_lib.from_url(redis_url(), decode_responses=True)

    print(f"target={args.target} dry_run={args.dry_run} count={args.count} state={args.state}")
    properties = select_properties(conn, args)
    if not properties:
        print(
            f"No candidate properties found for state={args.state} without an existing "
            "report. Seed data first (make import-gnaf / create-properties)."
        )
        return 1
    print(f"Selected {len(properties)} properties.")

    if args.dry_run:
        for prop in properties[:10]:
            print(f"  would dispatch {prop['property_id']}  {prop.get('address_string')}")
        if len(properties) > 10:
            print(f"  ... and {len(properties) - 10} more")
        print(
            f"Plan: dispatch to '{QUEUE_DATA}', sample every {args.interval}s "
            f"until all reach {TERMINAL_STATUSES} or {args.timeout}s elapse."
        )
        print("Dry run complete — nothing was dispatched.")
        return 0

    ids = dispatch(properties)
    print(f"Dispatched {len(ids)} tasks. Sampling every {args.interval}s...")

    out_path = args.output or Path(f"load-test-{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}.csv")
    wait_for_drain(rdb, conn, ids, args.interval, args.timeout, out_path)

    summary = stage_summary(conn, ids)
    print("\n=== Stage timings (dispatched reports) ===")
    for stage, stats in summary.items():
        p50 = f"{stats['p50']:.1f}s" if stats["p50"] is not None else "—"
        p95 = f"{stats['p95']:.1f}s" if stats["p95"] is not None else "—"
        print(f"  {stage:<18} n={stats['n']:<4} p50={p50:<9} p95={p95}")

    with conn.cursor() as cur:
        cur.execute(
            "SELECT count(*) FROM property_reports WHERE property_id = ANY(%s::uuid[]) AND status='READY'",
            (ids,),
        )
        ready = cur.fetchone()[0]
    if ready:
        # Upper bound: compose applies no K8s CPU/memory limits.
        last_elapsed = None
        with out_path.open() as fh:
            rows = list(csv.DictReader(fh))
        if rows:
            last_elapsed = float(rows[-1]["elapsed_s"])
        if last_elapsed and last_elapsed > 0:
            per_day = ready / last_elapsed * 86400
            print(
                f"\nREADY={ready}/{len(ids)} in {last_elapsed:.0f}s → "
                f"~{per_day:,.0f} reports/day (LOCAL UPPER BOUND — K8s limits not enforced)"
            )
    print(f"CSV written to {out_path}")
    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())