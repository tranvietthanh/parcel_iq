"""Tests for deterministic assembly and the model-merge whitelist."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.schemas.llm_output import InfrastructureItem, LlmOutput, Narrative
from app.services.assembler import assemble_llm_output, merge_model_output

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"


def _load(name: str) -> dict:
    with open(FIXTURES / f"raw_scrape_{name}.json") as fh:
        return json.load(fh)


FIXTURE_NAMES = ["vic_full", "nsw_null", "no_council_text", "with_council_text"]


class TestAssemble:
    @pytest.mark.parametrize("name", FIXTURE_NAMES)
    def test_produces_schema_valid_output(self, name: str) -> None:
        output = assemble_llm_output(_load(name))
        assert isinstance(output, LlmOutput)
        # Round-trip through the strict schema exactly as the task persists it.
        LlmOutput.model_validate_json(output.model_dump_json())

    def test_vic_fixture_populates_education_and_keeps_infrastructure_empty(self) -> None:
        output = assemble_llm_output(_load("vic_full"))

        assert [s.name for s in output.education.primary_schools] == [
            "Hawthorn Primary School"
        ]
        assert [s.name for s in output.education.secondary_schools] == [
            "Boroondara Park Secondary College"
        ]
        assert output.education.primary_schools[0].in_catchment is True
        assert output.infrastructure == []

    def test_vic_fixture_confidence_matches_provenance_table(self) -> None:
        output = assemble_llm_output(_load("vic_full"))

        assert output.zoning_and_planning.confidence_score == 1.0
        assert output.risk_factors.flood.confidence_score == 0.8
        assert output.risk_factors.bushfire.confidence_score == 0.8
        assert output.risk_factors.crime_density.confidence_score == 0.0
        assert output.connectivity.confidence_score == 1.0
        assert output.demographic_snapshot.confidence_score == 1.0
        assert output.education.confidence_score == 1.0

    def test_vic_fixture_is_high_confidence(self) -> None:
        from parceliq_types.confidence import compute_confidence

        result = compute_confidence(assemble_llm_output(_load("vic_full")))
        assert result.overall == "HIGH"

    def test_nsw_fixture_has_no_fabricated_sections(self) -> None:
        output = assemble_llm_output(_load("nsw_null"))

        assert output.zoning_and_planning.zoning_code is None
        assert output.zoning_and_planning.overlays == []
        assert output.risk_factors.flood.risk is None
        assert output.connectivity.nbn_tech_type is None
        assert output.education.primary_schools == []
        assert output.infrastructure == []

    def test_unknown_nbn_tech_type_becomes_null(self) -> None:
        raw = _load("vic_full")
        raw["nbn"]["tech_type"] = "WIRELESS 5G"
        assert assemble_llm_output(raw).connectivity.nbn_tech_type is None

    def test_heritage_overlay_maps_to_heritage_area(self) -> None:
        raw = _load("vic_full")
        raw["heritage_overlay"] = True
        assert assemble_llm_output(raw).zoning_and_planning.heritage_area is True

    def test_roi_is_disclaimer_only(self) -> None:
        output = assemble_llm_output(_load("vic_full"))
        assert output.roi_scenarios.scenarios == []
        assert len(output.roi_scenarios.disclaimer) >= 10


class TestMergeWhitelist:
    def _base_and_model(self) -> tuple[LlmOutput, LlmOutput]:
        base = assemble_llm_output(_load("vic_full"))
        return base, base.model_copy(deep=True)

    def test_model_cannot_overwrite_zoning(self) -> None:
        base, model = self._base_and_model()
        model.zoning_and_planning.zoning_code = "HACKED"
        model.zoning_and_planning.zoning_label = "Hacked Zone"

        merged = merge_model_output(base, model)

        assert merged.zoning_and_planning.zoning_code == "GRZ1"
        assert merged.zoning_and_planning.zoning_label.startswith("General Residential")

    def test_model_cannot_overwrite_connectivity_or_demographics(self) -> None:
        base, model = self._base_and_model()
        model.connectivity.nbn_tech_type = "HFC"
        model.demographic_snapshot.total_population = 1

        merged = merge_model_output(base, model)

        assert merged.connectivity.nbn_tech_type == "FTTP"
        assert merged.demographic_snapshot.total_population == 171000

    def test_model_cannot_wipe_schools(self) -> None:
        base, model = self._base_and_model()
        model.education.primary_schools = []
        model.education.nearby_schools_summary = "Strong school catchment."

        merged = merge_model_output(base, model)

        assert merged.education.primary_schools == base.education.primary_schools
        assert merged.education.nearby_schools_summary == "Strong school catchment."

    def test_model_can_write_whitelisted_zoning_notes(self) -> None:
        base, model = self._base_and_model()
        model.zoning_and_planning.subdivision_potential = "Two-lot subdivision feasible."
        model.zoning_and_planning.conflict_note = "Flood overlay constrains the rear lot."

        merged = merge_model_output(base, model)

        assert merged.zoning_and_planning.subdivision_potential == "Two-lot subdivision feasible."
        assert merged.zoning_and_planning.conflict_note == "Flood overlay constrains the rear lot."

    def test_model_can_write_narrative(self) -> None:
        base, model = self._base_and_model()
        model.narrative = Narrative(executive_summary="A well-serviced inner suburb.")

        merged = merge_model_output(base, model)

        assert merged.narrative.executive_summary == "A well-serviced inner suburb."

    def test_infrastructure_requires_a_source_url(self) -> None:
        base, model = self._base_and_model()
        model.infrastructure = [
            InfrastructureItem(
                type="TRANSPORT",
                description="Proposed tram extension",
                source_url="https://council.example.gov.au/da/123",
                confidence_score=0.9,
            ),
            InfrastructureItem(
                type="HEALTH",
                description="Invented hospital",
                source_url=None,
                confidence_score=0.9,
            ),
        ]

        merged = merge_model_output(base, model)

        assert len(merged.infrastructure) == 1
        assert merged.infrastructure[0].description == "Proposed tram extension"

    def test_none_model_values_do_not_clear_deterministic_fields(self) -> None:
        base, model = self._base_and_model()
        model.zoning_and_planning.subdivision_potential = None
        model.narrative = None

        merged = merge_model_output(base, model)

        assert merged.zoning_and_planning.subdivision_potential is None
        assert merged.narrative is None
