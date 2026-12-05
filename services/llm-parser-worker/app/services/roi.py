"""Deterministic ROI scenario builder.

The model used to invent three ROI scenarios from thin air. No per-property
valuation or rental source is connected, so at launch this module returns a
**disclaimer-only** block: no scenario, no invented number.

The three-scenario calculator is implemented and unit-tested behind the same
entry point so the seam is proven. When a valuation source is connected, only
the input mapping changes — ``build_roi_scenarios(RoiInputs(...))`` starts
returning scenarios and nothing else in the pipeline moves.

Source: docs/07-legal-compliance.md (AFSL risk — no advice, no projections).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

from app.schemas.llm_output import RoiScenario, RoiScenarios, ScenarioAssumptions

logger = logging.getLogger(__name__)

# Shown when no input source exists. Must be >= 10 characters (schema rule) and
# must explain *why* the section is empty so it does not read as a bug.
ROI_DISCLAIMER = (
    "ROI scenarios require a per-property valuation and rental estimate. "
    "No valuation data source is connected for this report, so no scenarios are "
    "shown. This output is factual data only and does not constitute financial "
    "advice. Past performance is not indicative of future results."
)

# Explicit, documented calculator assumptions. They are constants, not hidden
# magic numbers, and the calculator is only reachable through RoiInputs.
BASE_INTEREST_RATE_PERCENT = 6.0
BASE_VACANCY_RATE_PERCENT = 3.0
BASE_MAINTENANCE_PERCENT = 1.0
DEFAULT_LOAN_TO_VALUE_RATIO = 0.8

# (label, rent multiplier, interest-rate delta in percentage points)
_SCENARIO_SHAPE: tuple[tuple[str, float, float], ...] = (
    ("Conservative", 0.85, 1.0),
    ("Base", 1.0, 0.0),
    ("Optimistic", 1.10, -0.5),
)


@dataclass(frozen=True)
class RoiInputs:
    """Inputs the calculator needs. All are per-property facts, never guesses."""

    property_price_aud: int
    weekly_rent_aud: int
    council_rates_annual_aud: int = 0
    insurance_annual_aud: int = 0
    loan_to_value_ratio: float = DEFAULT_LOAN_TO_VALUE_RATIO


def _build_scenario(
    label: str,
    inputs: RoiInputs,
    rent_multiplier: float,
    interest_rate_percent: float,
) -> RoiScenario:
    """Compute one scenario from explicit inputs. Pure arithmetic, no I/O."""
    price = inputs.property_price_aud
    weekly_rent = round(inputs.weekly_rent_aud * rent_multiplier)

    annual_rent = weekly_rent * 52
    gross_yield = annual_rent / price * 100

    vacancy_loss = annual_rent * BASE_VACANCY_RATE_PERCENT / 100
    maintenance_cost = price * BASE_MAINTENANCE_PERCENT / 100
    holding_costs = inputs.council_rates_annual_aud + inputs.insurance_annual_aud

    net_operating_income = annual_rent - vacancy_loss
    net_yield = (net_operating_income - maintenance_cost - holding_costs) / price * 100

    loan_amount = price * inputs.loan_to_value_ratio
    interest_cost = loan_amount * interest_rate_percent / 100
    annual_cash_flow = net_operating_income - maintenance_cost - holding_costs - interest_cost

    return RoiScenario(
        label=label,
        assumptions=ScenarioAssumptions(
            interest_rate_percent=interest_rate_percent,
            weekly_rent_aud=weekly_rent,
            vacancy_rate_percent=BASE_VACANCY_RATE_PERCENT,
            maintenance_percent=BASE_MAINTENANCE_PERCENT,
            council_rates_annual_aud=inputs.council_rates_annual_aud,
            insurance_annual_aud=inputs.insurance_annual_aud,
        ),
        gross_yield_percent=round(gross_yield, 2),
        net_yield_percent=round(net_yield, 2),
        annual_cash_flow_aud=round(annual_cash_flow),
    )


def build_roi_scenarios(inputs: RoiInputs | None = None) -> RoiScenarios:
    """Return the ROI block for a report.

    With no ``inputs`` (the launch state) the block is disclaimer-only. With
    valid inputs it returns exactly three scenarios.
    """
    if inputs is None:
        logger.info("ROI_SCENARIOS_SKIPPED: reason=no_valuation_source")
        return RoiScenarios(disclaimer=ROI_DISCLAIMER, scenarios=[])

    if inputs.property_price_aud <= 0 or inputs.weekly_rent_aud <= 0:
        logger.warning(
            "ROI_SCENARIOS_SKIPPED: reason=invalid_inputs price=%s rent=%s",
            inputs.property_price_aud,
            inputs.weekly_rent_aud,
        )
        return RoiScenarios(disclaimer=ROI_DISCLAIMER, scenarios=[])

    scenarios = [
        _build_scenario(
            label,
            inputs,
            rent_multiplier=rent_multiplier,
            interest_rate_percent=BASE_INTEREST_RATE_PERCENT + rate_delta,
        )
        for label, rent_multiplier, rate_delta in _SCENARIO_SHAPE
    ]
    return RoiScenarios(disclaimer=ROI_DISCLAIMER, scenarios=scenarios)
