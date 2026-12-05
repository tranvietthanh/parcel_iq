"""Deterministic assembly of :class:`LlmOutput` from structured scrape data.

Adapters already return zoning, overlays, flood/bushfire classification, NBN
connectivity, ABS demographics and nearby schools as structured JSON. Asking a
language model to re-derive those values added latency, cost and fabrication
risk without adding information.

``assemble_llm_output`` builds the full ``LlmOutput`` from that JSON with no
provider call. ``merge_model_output`` then lets a model contribute only the
parts that genuinely require reading council text, and nothing else.

Confidence values follow the plan's table: a section sourced from an adapter is
``1.0`` (classifier output ``0.8``), a section with no source is ``0.0``.
``compute_confidence`` skips sections that carry no data at all, so an empty
``infrastructure`` list cannot drag a well-sourced report down.
"""

from __future__ import annotations

import logging
from typing import Any

from app.schemas.llm_output import (
    Connectivity,
    CrimeDensityEntry,
    DemographicSnapshot,
    Education,
    InfrastructureItem,
    LlmOutput,
    Narrative,
    OverlayEntry,
    RiskEntry,
    RiskFactors,
    SchoolEntry,
    ZoningAndPlanning,
)
from app.services.roi import build_roi_scenarios

logger = logging.getLogger(__name__)

# Confidence assigned to each deterministic source.
CONFIDENCE_DIRECT = 1.0
CONFIDENCE_CLASSIFIER = 0.8
CONFIDENCE_ABSENT = 0.0

# NBN's API returns human-readable technology names; the schema uses a Literal.
_NBN_TECH_MAP: dict[str, str] = {
    "FTTP": "FTTP",
    "FIBRE TO THE PREMISES": "FTTP",
    "HFC": "HFC",
    "HYBRID FIBRE COAXIAL": "HFC",
    "FTTN": "FTTN",
    "FIBRE TO THE NODE": "FTTN",
    "FTTB": "FTTB",
    "FIBRE TO THE BUILDING": "FTTB",
    "FTTC": "FTTC",
    "FIBRE TO THE CURB": "FTTC",
    "FTTC/N": "FTTC",
    "WIRELESS": "WIRELESS",
    "FIXED WIRELESS": "WIRELESS",
    "SATELLITE": "SATELLITE",
}

# Risk classifiers emit exactly these values; anything else becomes null.
_RISK_VALUES = {"NONE", "LOW", "MEDIUM", "HIGH"}

# Demographic fields copied straight from `demographics.latest`.
_DEMOGRAPHIC_PASSTHROUGH: tuple[str, ...] = (
    "total_population",
    "population_density_per_sqkm",
    "population_growth_pct_yoy",
    "population_cagr_5yr_pct",
    "primary_household_type",
    "total_fertility_rate",
    "children_enrolled_preschool",
    "net_internal_migration",
    "net_overseas_migration",
    "overseas_migration_arrivals",
    "total_businesses",
    "business_count_growth_pct_yoy",
    "net_business_entries",
    "established_house_median_price_aud",
    "house_price_growth_pct_yoy",
    "house_price_cagr_5yr_pct",
    "attached_dwelling_median_price_aud",
    "established_house_transfers_count",
    "attached_dwelling_transfers_count",
    "total_dwelling_approvals",
    "dwelling_approvals_growth_pct_yoy",
    "private_house_approvals",
    "total_building_approvals_value_aud_millions",
    "solar_panel_installations",
    "median_age",
    "median_household_weekly_income_aud",
    "owner_occupier_percent",
    "dva_age_pension_recipients",
    "dva_service_pension_recipients",
)

# `demographics.latest` uses a few different names for the same snapshot field.
_DEMOGRAPHIC_ALIASES: dict[str, str] = {
    "median_age_persons_years": "median_age",
}


def _as_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _as_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _risk_literal(value: Any) -> str | None:
    if isinstance(value, str):
        candidate = value.strip().upper()
        if candidate in _RISK_VALUES:
            return candidate
    return None


def _nbn_tech_literal(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    return _NBN_TECH_MAP.get(value.strip().upper())


def _build_overlays(raw_overlays: Any) -> list[OverlayEntry]:
    entries: list[OverlayEntry] = []
    if not isinstance(raw_overlays, list):
        return entries
    for overlay in raw_overlays:
        if not isinstance(overlay, dict):
            continue
        code = overlay.get("code")
        if not isinstance(code, str) or not code:
            continue
        entries.append(
            OverlayEntry(
                code=code,
                severity=_as_int(overlay.get("severity")),
                family=overlay.get("family") if isinstance(overlay.get("family"), str) else None,
                summary=overlay.get("summary") or overlay.get("description"),
            )
        )
    return entries


def _build_zoning(raw: dict) -> ZoningAndPlanning:
    zoning_code = raw.get("zoning_code")
    overlays = _build_overlays(raw.get("overlays"))
    heritage = raw.get("heritage_overlay")
    return ZoningAndPlanning(
        zoning_code=zoning_code if isinstance(zoning_code, str) else None,
        zoning_label=raw.get("zoning_label") if isinstance(raw.get("zoning_label"), str) else None,
        lga_name=raw.get("lga_name") if isinstance(raw.get("lga_name"), str) else None,
        epi_name=raw.get("epi_name") if isinstance(raw.get("epi_name"), str) else None,
        epi_type=raw.get("epi_type") if isinstance(raw.get("epi_type"), str) else None,
        overlays=overlays,
        heritage_area=heritage if isinstance(heritage, bool) else None,
        subdivision_potential=None,
        conflict_note=None,
        confidence_score=CONFIDENCE_DIRECT if zoning_code else CONFIDENCE_ABSENT,
    )


def _overlay_detail(raw: dict) -> str | None:
    """Explain which overlays drove a risk classification, for auditability."""
    codes = [
        overlay.get("code")
        for overlay in (raw.get("overlays") or [])
        if isinstance(overlay, dict) and isinstance(overlay.get("code"), str)
    ]
    if not codes:
        return None
    return "Derived from planning overlays: " + ", ".join(codes)


def _build_risk_entry(raw: dict, key: str) -> RiskEntry:
    risk = _risk_literal(raw.get(key))
    return RiskEntry(
        risk=risk,
        detail=_overlay_detail(raw) if risk is not None else None,
        confidence_score=CONFIDENCE_CLASSIFIER if risk is not None else CONFIDENCE_ABSENT,
    )


def _build_risk_factors(raw: dict) -> RiskFactors:
    return RiskFactors(
        flood=_build_risk_entry(raw, "flood_risk"),
        bushfire=_build_risk_entry(raw, "bushfire_risk"),
        # Known external data gap (see AGENTS.md): no crime source is connected.
        crime_density=CrimeDensityEntry(
            rating=None,
            detail=None,
            confidence_score=CONFIDENCE_ABSENT,
        ),
    )


def _build_connectivity(raw: dict) -> Connectivity:
    nbn = raw.get("nbn")
    nbn = nbn if isinstance(nbn, dict) else {}
    tech_type = _nbn_tech_literal(nbn.get("tech_type"))
    return Connectivity(
        nbn_tech_type=tech_type,
        nbn_service_status=nbn.get("service_status")
        if isinstance(nbn.get("service_status"), str)
        else None,
        nbn_tech_change_status=nbn.get("tech_change_status")
        if isinstance(nbn.get("tech_change_status"), str)
        else None,
        nbn_target_eligibility_quarter=nbn.get("target_eligibility_quarter")
        if isinstance(nbn.get("target_eligibility_quarter"), str)
        else None,
        confidence_score=CONFIDENCE_DIRECT if tech_type else CONFIDENCE_ABSENT,
    )


def _build_demographics(raw: dict) -> DemographicSnapshot:
    demographics = raw.get("demographics")
    demographics = demographics if isinstance(demographics, dict) else {}
    latest = demographics.get("latest")
    latest = latest if isinstance(latest, dict) else {}

    values: dict[str, Any] = {
        field: latest.get(field)
        for field in _DEMOGRAPHIC_PASSTHROUGH
        if latest.get(field) is not None
    }
    for source_key, target_key in _DEMOGRAPHIC_ALIASES.items():
        if latest.get(source_key) is not None:
            values[target_key] = latest[source_key]

    # Numeric coercion: ABS returns numbers, but JSON round-trips can produce
    # strings and the schema is strict about types.
    int_fields = {
        "total_population",
        "children_enrolled_preschool",
        "net_internal_migration",
        "net_overseas_migration",
        "overseas_migration_arrivals",
        "total_businesses",
        "net_business_entries",
        "established_house_median_price_aud",
        "attached_dwelling_median_price_aud",
        "established_house_transfers_count",
        "attached_dwelling_transfers_count",
        "total_dwelling_approvals",
        "private_house_approvals",
        "solar_panel_installations",
        "median_household_weekly_income_aud",
        "dva_age_pension_recipients",
        "dva_service_pension_recipients",
    }
    for field in int_fields & values.keys():
        values[field] = _as_int(values[field])
    if "median_age" in values:
        values["median_age"] = _as_float(values["median_age"])
    if "total_building_approvals_value_aud_millions" in values:
        values["total_building_approvals_value_aud_millions"] = _as_float(
            values["total_building_approvals_value_aud_millions"]
        )

    return DemographicSnapshot(
        **values,
        lga_name=demographics.get("lga_name")
        if isinstance(demographics.get("lga_name"), str)
        else None,
        reference_year=_as_int(demographics.get("latest_year")),
        source=demographics.get("source") if isinstance(demographics.get("source"), str) else None,
        confidence_score=CONFIDENCE_DIRECT if latest else CONFIDENCE_ABSENT,
    )


def _build_school_entries(schools: Any) -> list[SchoolEntry]:
    entries: list[SchoolEntry] = []
    if not isinstance(schools, list):
        return entries
    for school in schools:
        if not isinstance(school, dict):
            continue
        name = school.get("name")
        if not isinstance(name, str) or not name:
            continue
        entries.append(
            SchoolEntry(
                name=name,
                distance_km=_as_float(school.get("distance_km")) or 0.0,
                in_catchment=bool(school.get("in_catchment")),
                enrolments=_as_int(school.get("enrolments")),
                sector=school.get("sector") if isinstance(school.get("sector"), str) else None,
            )
        )
    return entries


def _build_education(raw: dict) -> Education:
    nearby = raw.get("nearby_schools")
    nearby = nearby if isinstance(nearby, dict) else {}
    by_type = nearby.get("schools_by_type")
    by_type = by_type if isinstance(by_type, dict) else {}

    primary = _build_school_entries(by_type.get("Primary"))
    secondary = _build_school_entries(by_type.get("Secondary"))

    return Education(
        nearby_schools_summary=None,
        primary_schools=primary,
        secondary_schools=secondary,
        confidence_score=CONFIDENCE_DIRECT if (primary or secondary) else CONFIDENCE_ABSENT,
    )


def assemble_llm_output(raw_data: dict) -> LlmOutput:
    """Build a complete, schema-valid ``LlmOutput`` from scraped JSON.

    Pure function: no network, no database, no provider. ``infrastructure`` is
    always empty — there is no transport/health/commercial source, and
    ``InfrastructureItem`` requires a free-text description only a model can
    write from a source document.
    """
    raw = raw_data if isinstance(raw_data, dict) else {}

    return LlmOutput(
        zoning_and_planning=_build_zoning(raw),
        risk_factors=_build_risk_factors(raw),
        connectivity=_build_connectivity(raw),
        infrastructure=[],
        roi_scenarios=build_roi_scenarios(),
        demographic_snapshot=_build_demographics(raw),
        demographic_trend_analysis=None,
        education=_build_education(raw),
        narrative=None,
    )


# ── Model merge with a path whitelist ──────────────────────────────────────
#
# The model may write exactly these paths and nothing else:
#   zoning_and_planning.subdivision_potential
#   zoning_and_planning.conflict_note
#   education.nearby_schools_summary
#   infrastructure[*]   — only items carrying a source_url
#   narrative.*
#
# Everything else is deterministic and wins unconditionally.

_WHITELISTED_NARRATIVE_FIELDS = tuple(Narrative.model_fields.keys())


def _dropped_deterministic_overrides(base: LlmOutput, model: LlmOutput) -> list[str]:
    """Return the deterministic paths the model tried to change."""
    dropped: list[str] = []

    b_zoning = base.zoning_and_planning
    m_zoning = model.zoning_and_planning
    for field in ("zoning_code", "zoning_label", "lga_name", "epi_name", "epi_type", "heritage_area"):
        if getattr(m_zoning, field) is not None and getattr(m_zoning, field) != getattr(b_zoning, field):
            dropped.append(f"zoning_and_planning.{field}")
    if [o.code for o in m_zoning.overlays] and [o.code for o in m_zoning.overlays] != [
        o.code for o in b_zoning.overlays
    ]:
        dropped.append("zoning_and_planning.overlays")

    for risk_name in ("flood", "bushfire"):
        base_risk = getattr(base.risk_factors, risk_name)
        model_risk = getattr(model.risk_factors, risk_name)
        if model_risk.risk is not None and model_risk.risk != base_risk.risk:
            dropped.append(f"risk_factors.{risk_name}.risk")

    if (
        model.risk_factors.crime_density.rating is not None
        and model.risk_factors.crime_density.rating != base.risk_factors.crime_density.rating
    ):
        dropped.append("risk_factors.crime_density.rating")

    for field in Connectivity.model_fields:
        if field == "confidence_score":
            continue
        if getattr(model.connectivity, field) is not None and getattr(
            model.connectivity, field
        ) != getattr(base.connectivity, field):
            dropped.append(f"connectivity.{field}")

    for field in DemographicSnapshot.model_fields:
        if field == "confidence_score":
            continue
        if getattr(model.demographic_snapshot, field) is not None and getattr(
            model.demographic_snapshot, field
        ) != getattr(base.demographic_snapshot, field):
            dropped.append(f"demographic_snapshot.{field}")

    if model.education is not None:
        if (
            model.education.primary_schools
            and model.education.primary_schools != base.education.primary_schools
        ):
            dropped.append("education.primary_schools")
        if (
            model.education.secondary_schools
            and model.education.secondary_schools != base.education.secondary_schools
        ):
            dropped.append("education.secondary_schools")

    return dropped


def merge_model_output(base: LlmOutput, model: LlmOutput) -> LlmOutput:
    """Overlay the model's whitelisted fields onto the deterministic output.

    A hostile or confused model cannot change an authoritative value: every
    attempt is dropped and logged.
    """
    merged = base.model_copy(deep=True)

    if model.zoning_and_planning.subdivision_potential is not None:
        merged.zoning_and_planning.subdivision_potential = (
            model.zoning_and_planning.subdivision_potential
        )
    if model.zoning_and_planning.conflict_note is not None:
        merged.zoning_and_planning.conflict_note = (
            model.zoning_and_planning.conflict_note
        )

    model_summary = (
        model.education.nearby_schools_summary if model.education is not None else None
    )
    if model_summary is not None:
        if merged.education is None:
            merged.education = Education(
                nearby_schools_summary=model_summary,
                primary_schools=[],
                secondary_schools=[],
                confidence_score=CONFIDENCE_ABSENT,
            )
        else:
            merged.education.nearby_schools_summary = model_summary

    # Council text can legitimately describe a new transport or health project,
    # but only with a source URL pointing at the council document.
    sourced_infrastructure = [
        item for item in model.infrastructure if isinstance(item, InfrastructureItem) and item.source_url
    ]
    if sourced_infrastructure:
        merged.infrastructure = sourced_infrastructure
    for item in model.infrastructure:
        if not item.source_url:
            logger.info(
                "Dropped infrastructure item without source_url: type=%s", item.type
            )

    if model.narrative is not None:
        merged.narrative = model.narrative

    dropped = _dropped_deterministic_overrides(base, model)
    if dropped:
        logger.warning(
            "Dropped model overrides of deterministic fields: %s", ", ".join(dropped)
        )

    return merged


__all__ = [
    "assemble_llm_output",
    "merge_model_output",
    "_WHITELISTED_NARRATIVE_FIELDS",
]
