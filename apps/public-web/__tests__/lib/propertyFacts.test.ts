import { describe, it, expect } from "vitest";
import { getPropertyFacts, hasInsights, riskTone } from "@/lib/propertyFacts";
import type { PropertyDetail } from "@/types";

describe("riskTone", () => {
  it("colours risk ratings", () => {
    expect(riskTone("Low")).toBe("success");
    expect(riskTone("Very low")).toBe("success");
    expect(riskTone("Moderate")).toBe("warning");
    expect(riskTone("HIGH")).toBe("danger");
    expect(riskTone("Overlay present")).toBe("neutral");
  });
});

describe("getPropertyFacts", () => {
  const property = {
    id: "p",
    address: "1 Test St",
    state: "VIC",
    report_status: "READY",
    latitude: null,
    longitude: null,
    education: {
      primary_schools: [{ name: "A Primary", distance_km: 1.234 }],
      secondary_schools: [{ name: "B College" }],
    },
    connectivity: { nbn_technology: "HFC", nbn_status: "N/A" },
    risk_factors: { flood: { risk: "Unknown" }, bushfire_risk: "Low" },
    zoning_and_planning: {
      zoning_code: "NRZ1",
      lga_name: "Wyndham",
      overlays: [{ code: "DDO1", summary: null }, { code: "N/A", summary: "" }],
    },
    demographic_snapshot: { total_population: "1234", median_age: "N/A" },
  } as unknown as PropertyDetail;

  it("reads values and leaves placeholders out of the key facts, except risks", () => {
    const facts = getPropertyFacts(property);
    expect(facts.schools.primary).toEqual(["A Primary · 1.2 km"]);
    expect(facts.schools.secondary).toEqual(["B College"]);
    expect(facts.keyFacts.map((fact) => `${fact.label}: ${fact.value}`)).toEqual([
      "Zoning: NRZ1",
      "Flood: Unknown",
      "Bushfire: Low",
      "NBN: HFC",
      "Schools: 2 nearby",
    ]);
    expect(facts.overlays).toEqual([{ code: "DDO1", summary: "Overlay applies" }]);
    expect(facts.zoning.find((item) => item.label === "Council")?.value).toBe("Wyndham");
    expect(facts.localArea[0].value).toBe("1,234");
    expect(facts.summary).toBeNull();
    expect(hasInsights(property)).toBe(false);
  });

  it("shows a missing flood or bushfire rating as Unknown", () => {
    const facts = getPropertyFacts(property);
    expect(facts.risks).toEqual([
      { label: "Flood", value: "Unknown", tone: "neutral", known: false },
      { label: "Bushfire", value: "Low", tone: "success", known: true },
    ]);

    const nullRisks = getPropertyFacts({
      ...property,
      risk_factors: { flood: { risk: null }, bushfire: { risk: null } },
    } as unknown as PropertyDetail);
    expect(nullRisks.risks.map((risk) => risk.value)).toEqual(["Unknown", "Unknown"]);
  });

  it("leaves risks out when the report has no risk data yet", () => {
    const facts = getPropertyFacts({ ...property, risk_factors: null } as unknown as PropertyDetail);
    expect(facts.risks).toEqual([]);
    expect(facts.keyFacts.some((fact) => fact.label === "Flood")).toBe(false);
  });
});
