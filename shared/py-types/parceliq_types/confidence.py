"""Confidence scoring for LLM-parsed property reports.

Computes per-field and overall confidence scores, and determines
whether a report requires admin review before being shown to users.

Schema source: docs/06-llm-parser-worker.md §8, docs/04-database.md §5
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from parceliq_types.llm_output import LlmOutput


@dataclass
class ConfidenceResult:
    """Result of confidence scoring for a single property report."""

    overall: str  # "HIGH", "MEDIUM", "LOW"
    scores: dict  # Per-field scores + overall_avg


def _has_value(value: Any) -> bool:
    """Return True when a field carries data rather than an empty placeholder."""
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, (list, tuple, set, dict)):
        return len(value) > 0
    return True


def _block_has_data(block: Any, *, exclude: tuple[str, ...] = ()) -> bool:
    """Return True when any non-excluded field on ``block`` carries data.

    Used to skip a whole section from the average when the pipeline had no
    source for it. This is deliberately *not* score-based: a section with real
    data and a low confidence still counts, while a section that is empty only
    because no data source exists does not.
    """
    fields = getattr(type(block), "model_fields", {})
    for field in fields:
        if field in exclude or field == "confidence_score":
            continue
        if _has_value(getattr(block, field)):
            return True
    return False


def compute_confidence(output: LlmOutput) -> ConfidenceResult:
    """Compute confidence scores from LLM output.

    Rules:
    - overall: HIGH (≥0.85), MEDIUM (≥0.65), LOW (<0.65)
    - Sections with no data at all are excluded from the average, so a missing
      optional source (crime density, infrastructure, education) cannot drag a
      well-sourced report down. A present-but-low-confidence section still
      counts.
    """
    zoning = output.zoning_and_planning
    flood = output.risk_factors.flood
    bushfire = output.risk_factors.bushfire
    crime = output.risk_factors.crime_density
    connectivity = output.connectivity
    demographics = output.demographic_snapshot
    education = output.education

    infrastructure_score = (
        sum(i.confidence_score for i in output.infrastructure) / len(output.infrastructure)
        if output.infrastructure
        else 0.0
    )

    scores = {
        "zoning_and_planning": zoning.confidence_score,
        "flood": flood.confidence_score,
        "bushfire": bushfire.confidence_score,
        "crime_density": crime.confidence_score,
        "connectivity": connectivity.confidence_score,
        "demographics": demographics.confidence_score,
        "infrastructure": infrastructure_score,
        "education": education.confidence_score if education is not None else 0.0,
    }

    # Only sections backed by a real data source contribute to the average.
    present: dict[str, bool] = {
        "zoning_and_planning": _block_has_data(
            zoning, exclude=("subdivision_potential", "conflict_note")
        ),
        "flood": _block_has_data(flood),
        "bushfire": _block_has_data(bushfire),
        "crime_density": _block_has_data(crime),
        "connectivity": _block_has_data(connectivity),
        "demographics": _block_has_data(demographics),
        "infrastructure": bool(output.infrastructure),
        "education": education is not None and _block_has_data(education),
    }

    contributing = [scores[name] for name, has_data in present.items() if has_data]
    avg = sum(contributing) / len(contributing) if contributing else 0.0

    overall = "HIGH" if avg >= 0.85 else "MEDIUM" if avg >= 0.65 else "LOW"

    return ConfidenceResult(
        overall=overall,
        scores={
            **scores,
            "overall_avg": round(avg, 3),
        },
    )
