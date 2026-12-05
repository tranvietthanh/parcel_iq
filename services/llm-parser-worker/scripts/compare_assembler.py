#!/usr/bin/env python
"""Compare deterministic assembly against the stored LLM output.

For the N most recent completed reports, this script:

1. loads ``raw_scraped_data`` and ``llm_parsed_insights``;
2. runs :func:`assemble_llm_output` against the raw data;
3. diffs the two structures field by field;
4. computes ``overall_confidence`` for the stored output and for the assembled
   output, so the Phase 4 confidence change is measured rather than assumed.

Output is written to ``plans/261128-0359-ingestion-pipeline-performance/reports/assembler-comparison.md``.

Usage:
    cd services/llm-parser-worker
    uv run python scripts/compare_assembler.py --limit 20
    uv run python scripts/compare_assembler.py --limit 20 --output /tmp/cmp.md
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from app.schemas.llm_output import LlmOutput
from app.services.assembler import assemble_llm_output
from app.services.db import get_db_connection
from parceliq_types.confidence import compute_confidence

DEFAULT_OUTPUT = (
    Path(__file__).resolve().parents[3]
    / "plans"
    / "261128-0359-ingestion-pipeline-performance"
    / "reports"
    / "assembler-comparison.md"
)


def _load_reports(limit: int) -> list[dict]:
    db = get_db_connection()
    try:
        with db.cursor() as cur:
            cur.execute(
                """SELECT
                       pr.id::text             AS report_id,
                       pr.property_id::text    AS property_id,
                       p.address_string,
                       pr.raw_scraped_data,
                       pr.llm_parsed_insights,
                       pr.overall_confidence,
                       pr.llm_model_version
                   FROM property_reports pr
                   JOIN properties p ON p.id = pr.property_id
                   WHERE pr.status = 'READY'
                     AND pr.raw_scraped_data IS NOT NULL
                     AND pr.llm_parsed_insights IS NOT NULL
                   ORDER BY pr.updated_at DESC
                   LIMIT %s""",
                (limit,),
            )
            return cur.fetchall()
    finally:
        db.close()


def _diff(expected: Any, actual: Any, path: str = "") -> list[tuple[str, Any, Any]]:
    """Return (path, expected, actual) for every leaf that differs."""
    diffs: list[tuple[str, Any, Any]] = []

    if isinstance(expected, dict) and isinstance(actual, dict):
        for key in sorted(set(expected) | set(actual)):
            diffs.extend(
                _diff(expected.get(key), actual.get(key), f"{path}.{key}".lstrip("."))
            )
        return diffs

    if isinstance(expected, list) and isinstance(actual, list):
        if len(expected) != len(actual):
            diffs.append((f"{path}.length", len(expected), len(actual)))
        for index, (left, right) in enumerate(zip(expected, actual)):
            diffs.extend(_diff(left, right, f"{path}[{index}]"))
        return diffs

    if expected != actual:
        diffs.append((path, expected, actual))
    return diffs


def _overall_for(payload: dict | None) -> str:
    if not payload:
        return "n/a"
    try:
        output = LlmOutput.model_validate(payload)
    except Exception:
        return "invalid"
    return compute_confidence(output).overall


def build_report(rows: list[dict], limit: int) -> str:
    lines: list[str] = [
        "# Deterministic assembler comparison",
        "",
        f"Generated: {datetime.now(timezone.utc).isoformat(timespec='seconds')}",
        f"Window: {len(rows)} most recent READY reports (requested {limit})",
        "",
    ]

    if not rows:
        lines.extend(
            [
                "> **No comparable reports.** The database returned zero READY reports "
                "with both `raw_scraped_data` and `llm_parsed_insights`. Run the "
                "pipeline against real properties, then re-run this script.",
                "",
            ]
        )
        return "\n".join(lines)

    field_counts: Counter[str] = Counter()
    confidence_changes: Counter[str] = Counter()
    narratives_only = 0

    lines.extend(
        [
            "## Per-report result",
            "",
            "| Report | Stored confidence | Assembled confidence | Changed fields | Narrative-only? |",
            "|---|---|---|---|---|",
        ]
    )

    for row in rows:
        raw = row["raw_scraped_data"]
        stored = row["llm_parsed_insights"]
        if isinstance(raw, str):
            raw = json.loads(raw)
        if isinstance(stored, str):
            stored = json.loads(stored)

        assembled = assemble_llm_output(raw).model_dump()
        diffs = _diff(stored, assembled)

        # Narrative, subdivision/conflict and education summary are expected to
        # differ; anything else is a real divergence.
        material = [
            path
            for path, _, _ in diffs
            if not path.startswith(("narrative", "zoning_and_planning.subdivision_potential",
                                    "zoning_and_planning.conflict_note",
                                    "education.nearby_schools_summary",
                                    "roi_scenarios"))
        ]
        for path, _, _ in material:
            field_counts[path] += 1

        stored_confidence = _overall_for(stored)
        assembled_confidence = _overall_for(assembled)
        if stored_confidence != assembled_confidence:
            confidence_changes[f"{stored_confidence} -> {assembled_confidence}"] += 1
        if not material:
            narratives_only += 1

        lines.append(
            f"| `{row['report_id'][:8]}` | {stored_confidence} | "
            f"{assembled_confidence} | {len(material)} | "
            f"{'yes' if not material else 'no'} |"
        )

    lines.extend(
        [
            "",
            "## Aggregate",
            "",
            f"- Reports compared: **{len(rows)}**",
            f"- Reports with only expected narrative differences: **{narratives_only}/{len(rows)}**",
            f"- `overall_confidence` changes: "
            + (", ".join(f"{k} ({v})" for k, v in confidence_changes.items()) or "none"),
            "",
        ]
    )

    if field_counts:
        lines.extend(
            [
                "### Materially divergent fields",
                "",
                "| Field | Reports |",
                "|---|---|",
            ]
        )
        for path, count in field_counts.most_common():
            lines.append(f"| `{path}` | {count} |")
        lines.extend(
            [
                "",
                "Any field above needs a written justification before launch. The only "
                "acceptable divergences are narrative fields the assembler intentionally "
                "leaves `null`.",
                "",
            ]
        )
    else:
        lines.extend(
            [
                "### Materially divergent fields",
                "",
                "None. Every deterministic field agrees with the stored model output.",
                "",
            ]
        )

    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limit", type=int, default=20, help="Reports to compare")
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help=f"Markdown output path (default: {DEFAULT_OUTPUT})",
    )
    args = parser.parse_args(argv)

    try:
        rows = _load_reports(args.limit)
    except Exception as exc:  # pragma: no cover - environment dependent
        print(f"Could not load reports: {exc}", file=sys.stderr)
        return 1

    report = build_report(rows, args.limit)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(report)
    print(f"Wrote {args.output} ({len(rows)} reports)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
