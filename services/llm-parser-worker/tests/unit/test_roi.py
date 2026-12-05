"""Tests for the deterministic ROI scenario builder."""

from __future__ import annotations

from app.services.roi import RoiInputs, build_roi_scenarios


def test_missing_inputs_returns_disclaimer_only() -> None:
    result = build_roi_scenarios()

    assert result.scenarios == []
    assert "valuation" in result.disclaimer.lower()
    assert "not constitute financial advice" in result.disclaimer.lower()


def test_invalid_inputs_return_disclaimer_only() -> None:
    result = build_roi_scenarios(
        RoiInputs(property_price_aud=0, weekly_rent_aud=600)
    )
    assert result.scenarios == []


def test_calculator_returns_three_scenarios_with_hand_computed_math() -> None:
    result = build_roi_scenarios(
        RoiInputs(
            property_price_aud=1_000_000,
            weekly_rent_aud=600,
            council_rates_annual_aud=2_000,
            insurance_annual_aud=1_500,
        )
    )

    assert [s.label for s in result.scenarios] == ["Conservative", "Base", "Optimistic"]
    assert result.disclaimer

    base = result.scenarios[1]
    # 600 * 52 = 31,200 annual rent -> 3.12% gross yield.
    assert base.gross_yield_percent == 3.12
    # (31,200 - 936 vacancy - 10,000 maintenance - 3,500 holding) / 1M = 1.68%
    assert base.net_yield_percent == 1.68
    # 30,264 NOI - 10,000 - 3,500 - 48,000 interest = -31,236
    assert base.annual_cash_flow_aud == -31_236
    assert base.assumptions.weekly_rent_aud == 600
    assert base.assumptions.interest_rate_percent == 6.0

    conservative = result.scenarios[0]
    assert conservative.assumptions.weekly_rent_aud == 510
    assert conservative.assumptions.interest_rate_percent == 7.0

    optimistic = result.scenarios[2]
    assert optimistic.assumptions.weekly_rent_aud == 660
    assert optimistic.assumptions.interest_rate_percent == 5.5


def test_calculator_never_invents_inputs() -> None:
    """Every number in a scenario must come from the explicit input mapping."""
    result = build_roi_scenarios(
        RoiInputs(
            property_price_aud=800_000,
            weekly_rent_aud=500,
            council_rates_annual_aud=1_800,
            insurance_annual_aud=1_200,
        )
    )

    for scenario in result.scenarios:
        assert scenario.assumptions.weekly_rent_aud > 0
        assert scenario.assumptions.interest_rate_percent > 0
        assert scenario.assumptions.council_rates_annual_aud == 1_800
        assert scenario.assumptions.insurance_annual_aud == 1_200
