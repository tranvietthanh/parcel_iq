/**
 * Turns a property's raw report data into the facts the UI shows.
 *
 * Pure and framework free, so the map panel (client) and the SEO property
 * page (server) read the same values the same way.
 */
import type { PropertyDetail } from "@/types";
import type { BadgeTone } from "@/components/ui/Badge";
import { formatPercent, hasValue, type FieldItem } from "@/components/ui/Field";
import { formatNumber } from "@/lib/format";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, unknown> => !!item && typeof item === "object",
  );
}

export type KeyFact = { label: string; value: string; tone: BadgeTone };

export type Overlay = { code: string | null; summary: string };

/** A flood or bushfire rating. `known` is false when the report has no rating. */
export type RiskFact = { label: string; value: string; tone: BadgeTone; known: boolean };

export type PropertyFacts = {
  schools: { summary: string | null; primary: string[]; secondary: string[] };
  internet: FieldItem[];
  risks: RiskFact[];
  zoning: FieldItem[];
  overlays: Overlay[];
  localArea: FieldItem[];
  keyFacts: KeyFact[];
  summary: string | null;
};

const anyFilled = (items: FieldItem[]) => items.some((item) => hasValue(item.value));

export const hasItems = anyFilled;

/** Colour for a risk rating: low is good news, high is a warning. */
export function riskTone(value: unknown): BadgeTone {
  const text = String(value ?? "").toLowerCase();
  if (/(very high|extreme|severe|high)/.test(text)) return "danger";
  if (/(medium|moderate)/.test(text)) return "warning";
  if (/(very low|low|none|minimal|no risk|not)/.test(text)) return "success";
  return "neutral";
}

/**
 * A missing rating shows as "Unknown" rather than being left out, so a
 * property with no flood data never reads as having no flood risk.
 */
function riskFact(label: string, value: unknown): RiskFact {
  return hasValue(value)
    ? { label, value: String(value), tone: riskTone(value), known: true }
    : { label, value: "Unknown", tone: "neutral", known: false };
}

function schoolLine(school: Record<string, unknown>): string {
  const name = hasValue(school.name) ? String(school.name) : "Unnamed school";
  const distance = Number(school.distance_km);
  return school.distance_km != null && Number.isFinite(distance)
    ? `${name} · ${distance.toFixed(1)} km`
    : name;
}

function text(value: unknown): string | null {
  return hasValue(value) ? String(value) : null;
}

export function getPropertyFacts(property: PropertyDetail): PropertyFacts {
  const education = asRecord(property.education);
  const connectivity = asRecord(property.connectivity);
  const riskFactors = asRecord(property.risk_factors);
  const zoning = asRecord(property.zoning_and_planning);
  const demographics = asRecord(property.demographic_snapshot);

  const primary = asList(education?.primary_schools).slice(0, 5).map(schoolLine);
  const secondary = asList(education?.secondary_schools).slice(0, 5).map(schoolLine);

  const nbn = connectivity?.nbn_tech_type ?? connectivity?.nbn_technology;
  const flood = asRecord(riskFactors?.flood)?.risk ?? riskFactors?.flood_risk;
  const bushfire = asRecord(riskFactors?.bushfire)?.risk ?? riskFactors?.bushfire_risk;

  const population = Number(demographics?.total_population);
  const heritage = zoning?.heritage_area;

  const overlays = asList(zoning?.overlays)
    .slice(0, 6)
    .filter((overlay) => hasValue(overlay.code) || hasValue(overlay.summary))
    .map((overlay) => ({
      code: text(overlay.code),
      summary: text(overlay.summary) ?? "Overlay applies",
    }));

  // Only once the report has risk data; before that the property has no report at all.
  const risks = riskFactors ? [riskFact("Flood", flood), riskFact("Bushfire", bushfire)] : [];

  const schoolCount = primary.length + secondary.length;
  const keyFacts: KeyFact[] = [];
  if (hasValue(zoning?.zoning_code)) {
    keyFacts.push({ label: "Zoning", value: String(zoning?.zoning_code), tone: "brand" });
  }
  for (const risk of risks) keyFacts.push({ label: risk.label, value: risk.value, tone: risk.tone });
  if (hasValue(nbn)) keyFacts.push({ label: "NBN", value: String(nbn), tone: "neutral" });
  if (schoolCount > 0) {
    keyFacts.push({
      label: "Schools",
      value: `${schoolCount} nearby`,
      tone: "neutral",
    });
  }

  return {
    schools: {
      summary: typeof education?.nearby_schools_summary === "string"
        ? text(education.nearby_schools_summary)
        : null,
      primary,
      secondary,
    },
    internet: [
      { label: "NBN technology", value: nbn },
      {
        label: "Service status",
        value: connectivity?.nbn_service_status ?? connectivity?.nbn_status,
      },
    ],
    risks,
    zoning: [
      { label: "Zoning code", value: zoning?.zoning_code },
      { label: "Zone", value: zoning?.zoning_label },
      { label: "Council", value: zoning?.lga_name },
      {
        label: "Heritage area",
        value: heritage === true ? "Applies" : heritage === false ? "Does not apply" : null,
      },
    ],
    overlays,
    localArea: [
      {
        label: "Population",
        value:
          hasValue(demographics?.total_population) && Number.isFinite(population)
            ? formatNumber(population)
            : null,
      },
      { label: "Median age", value: demographics?.median_age },
      {
        label: "Population growth (yearly)",
        value: formatPercent(demographics?.population_growth_pct_yoy),
      },
      {
        label: "House price growth (yearly)",
        value: formatPercent(demographics?.house_price_growth_pct_yoy),
      },
    ],
    keyFacts,
    summary: text(property.narrative?.executive_summary),
  };
}

/** True when any part of the report has been built for this property. */
export function hasReportContent(property: PropertyDetail | null): boolean {
  if (!property) return false;
  return Boolean(
    property.education ||
      property.connectivity ||
      property.risk_factors ||
      property.zoning_and_planning ||
      property.demographic_snapshot ||
      property.narrative ||
      property.demographic_trend_analysis ||
      property.roi_scenarios ||
      (property.infrastructure && property.infrastructure.length > 0),
  );
}

/** True when the signed-in-only sections came back (they are stripped for guests). */
export function hasInsights(property: PropertyDetail): boolean {
  return Boolean(
    property.narrative ||
      property.demographic_trend_analysis ||
      property.roi_scenarios ||
      (property.infrastructure && property.infrastructure.length > 0),
  );
}
