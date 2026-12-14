import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import PropertyDetail from "@/components/property/PropertyDetail";
import NarrativeSection from "@/components/property/NarrativeSection";
import TrendAnalysisSection from "@/components/property/TrendAnalysisSection";
import InfrastructureList from "@/components/property/InfrastructureList";
import RoiScenariosSection from "@/components/property/RoiScenariosSection";
import type { PropertyDetail as PropertyDetailType } from "@/types";

let mockPropertyData: PropertyDetailType | null = null;
let mockIsLoading = false;

vi.mock("@/hooks/useProperty", () => ({
  useProperty: () => ({
    property: mockPropertyData,
    isLoading: mockIsLoading,
    mutate: vi.fn(),
  }),
}));

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({
    isSignedIn: true,
    isLoaded: true,
    getToken: vi.fn().mockResolvedValue("mock_token"),
  }),
  useUser: () => ({
    user: { id: "user_123" },
    isLoaded: true,
  }),
  SignInButton: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/lib/api", () => ({
  useApiClient: () => ({
    get: vi.fn(),
    post: vi.fn(),
  }),
}));

vi.mock("@marsidev/react-turnstile", () => ({
  Turnstile: () => null,
}));

describe("PropertyDetail with Enriched LLM Data", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPropertyData = null;
    mockIsLoading = false;
    localStorage.setItem("ack_general_disclaimer", "true");
  });

  it("renders all 4 new sections when enriched data is present", async () => {
    mockPropertyData = {
      id: "prop-123",
      address: "10 Innovation Way, Clayton VIC 3168",
      state: "VIC",
      report_status: "READY",
      latitude: -37.9,
      longitude: 145.1,
      education: null,
      connectivity: null,
      risk_factors: null,
      zoning_and_planning: null,
      demographic_snapshot: null,
      narrative: {
        executive_summary: "High capital growth potential near employment clusters.",
        zoning_summary: "Commercial 1 zone allowing high-density residential.",
      },
      demographic_trend_analysis: {
        population_momentum: "ACCELERATING",
        population_momentum_note: "Rapid population expansion driven by tech jobs.",
        overall_investment_signal: "POSITIVE",
      },
      infrastructure: [
        {
          type: "TRANSPORT",
          description: "Suburban Rail Loop East station construction",
          distance_km: 0.6,
          expected_completion_year: 2035,
        },
      ],
      roi_scenarios: {
        disclaimer: "Returns are simulated and not guaranteed under Australian financial law.",
        scenarios: [
          {
            label: "Base",
            gross_yield_percent: 4.8,
            net_yield_percent: 3.9,
            annual_cash_flow_aud: 6500,
            assumptions: {
              weekly_rent_aud: 650,
              interest_rate_percent: 6.2,
            },
          },
        ],
      },
    };

    await act(async () => {
      render(<PropertyDetail propertyId="prop-123" />);
    });

    // Narrative Section
    expect(screen.getByText("AI Investment Narrative")).toBeInTheDocument();
    // The executive summary moves to the AI summary card at the top.
    expect(screen.getByText("AI summary")).toBeInTheDocument();
    expect(screen.queryByText("Executive Summary")).toBeNull();
    expect(screen.getByText("Zoning & Development Potential")).toBeInTheDocument();
    expect(
      screen.getByText("High capital growth potential near employment clusters.")
    ).toBeInTheDocument();

    // Trend Analysis Section
    expect(screen.getByText("Demographic Trend Analysis")).toBeInTheDocument();
    expect(screen.getByText("Population Momentum")).toBeInTheDocument();
    expect(screen.getByText("ACCELERATING")).toBeInTheDocument();

    // Infrastructure Section
    expect(screen.getByText("Nearby Infrastructure & Pipeline")).toBeInTheDocument();
    expect(
      screen.getByText("Suburban Rail Loop East station construction")
    ).toBeInTheDocument();
    expect(screen.getByText("Est. 2035")).toBeInTheDocument();

    // ROI Scenarios Section
    expect(
      screen.getByText("Projected ROI & Cash Flow Scenarios")
    ).toBeInTheDocument();
    expect(screen.getByText("Base Case")).toBeInTheDocument();
    expect(screen.getByText("4.80%")).toBeInTheDocument();
    expect(
      screen.getByText(/Returns are simulated and not guaranteed/)
    ).toBeInTheDocument();
  });

  it("omits the 4 new sections when data is absent/null (e.g. unauthenticated response)", async () => {
    mockPropertyData = {
      id: "prop-123",
      address: "10 Innovation Way, Clayton VIC 3168",
      state: "VIC",
      report_status: "READY",
      latitude: -37.9,
      longitude: 145.1,
      education: null,
      connectivity: { nbn_tech_type: "FTTP" },
      risk_factors: null,
      zoning_and_planning: null,
      demographic_snapshot: null,
      narrative: null,
      demographic_trend_analysis: null,
      infrastructure: null,
      roi_scenarios: null,
    };

    await act(async () => {
      render(<PropertyDetail propertyId="prop-123" />);
    });

    expect(screen.getByText("Internet")).toBeInTheDocument();
    // Once in the key facts at the top and once in the Internet section.
    expect(screen.getAllByText("FTTP")).toHaveLength(2);
    expect(screen.queryByText("AI Investment Narrative")).not.toBeInTheDocument();
    expect(screen.queryByText("Demographic Trend Analysis")).not.toBeInTheDocument();
    expect(screen.queryByText("Nearby Infrastructure & Pipeline")).not.toBeInTheDocument();
    expect(screen.queryByText("Projected ROI & Cash Flow Scenarios")).not.toBeInTheDocument();
  });
});

describe("Individual Section Components", () => {
  it("NarrativeSection returns null when empty", () => {
    const { container } = render(<NarrativeSection narrative={{}} />);
    expect(container.firstChild).toBeNull();
  });

  it("TrendAnalysisSection renders badges and notes properly", () => {
    render(
      <TrendAnalysisSection
        analysis={{
          population_momentum: "ACCELERATING",
          population_momentum_note: "Population growing steadily.",
          overall_investment_signal: "POSITIVE",
        }}
      />
    );
    expect(screen.getByText("ACCELERATING")).toBeInTheDocument();
    expect(screen.getByText("Population growing steadily.")).toBeInTheDocument();
  });

  it("InfrastructureList renders items and skips when empty", () => {
    const { container: emptyContainer } = render(
      <InfrastructureList infrastructure={[]} />
    );
    expect(emptyContainer.firstChild).toBeNull();

    render(
      <InfrastructureList
        infrastructure={[
          {
            type: "HEALTH",
            description: "New Clayton Community Hospital",
            distance_km: 1.2,
            source_url: "https://example.com/hospital",
          },
        ]}
      />
    );
    expect(screen.getByText("HEALTH")).toBeInTheDocument();
    expect(screen.getByText("New Clayton Community Hospital")).toBeInTheDocument();
    expect(screen.getByText("Source")).toHaveAttribute(
      "href",
      "https://example.com/hospital"
    );
  });

  it("RoiScenariosSection renders scenario metrics and prominent disclaimer", () => {
    render(
      <RoiScenariosSection
        roiScenarios={{
          disclaimer: "Mandatory AFSL disclaimer: past performance is not indicative of future returns.",
          scenarios: [
            {
              label: "Conservative",
              gross_yield_percent: 3.5,
              net_yield_percent: 2.8,
              annual_cash_flow_aud: 3200,
              assumptions: {
                interest_rate_percent: 6.8,
                weekly_rent_aud: 550,
              },
            },
          ],
        }}
      />
    );
    expect(screen.getByText("Conservative Case")).toBeInTheDocument();
    expect(screen.getByText("3.50%")).toBeInTheDocument();
    expect(screen.getByText("2.80%")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent(
      "Mandatory AFSL disclaimer"
    );
  });
});

describe("PropertyDetail disclaimer", () => {
  it("shows the report straight away with an inline disclaimer, no acknowledgement gate", () => {
    localStorage.removeItem("ack_general_disclaimer");
    mockPropertyData = {
      id: "prop-456",
      address: "1 Test Street, Richmond VIC 3121",
      state: "VIC",
      report_status: "READY",
      latitude: -37.8,
      longitude: 145.0,
      zoning_and_planning: { zoning_code: "GRZ1", zoning_label: "General Residential" },
    } as unknown as PropertyDetailType;
    render(<PropertyDetail propertyId="prop-456" mode="page" />);

    expect(screen.getByText("1 Test Street, Richmond VIC 3121")).toBeInTheDocument();
    expect(screen.getAllByText("GRZ1").length).toBeGreaterThan(0);
    expect(screen.queryByText(/I understand/i)).toBeNull();
    expect(screen.getByText(/General information only/i)).toBeInTheDocument();
  });
});

describe("PropertyDetail panel", () => {
  it("titles the panel with the address, hides empty values and closes on Escape", async () => {
    mockPropertyData = {
      id: "prop-789",
      address: "5 Example Road, Clayton VIC 3168",
      state: "VIC",
      report_status: "READY",
      latitude: -37.9,
      longitude: 145.1,
      connectivity: { nbn_tech_type: "FTTP", nbn_service_status: "N/A" },
      risk_factors: { flood_risk: "Unknown", bushfire_risk: null },
      demographic_snapshot: {
        total_population: 12345,
        median_age: null,
        population_growth_pct_yoy: 2.345,
        house_price_growth_pct_yoy: "N/A",
      },
    } as unknown as PropertyDetailType;
    const onClose = vi.fn();
    await act(async () => {
      render(<PropertyDetail propertyId="prop-789" onClose={onClose} />);
    });

    expect(screen.getByRole("dialog", { name: "5 Example Road, Clayton VIC 3168" })).toBeInTheDocument();
    expect(screen.queryByText("Property Details")).toBeNull();
    expect(screen.queryByText("N/A")).toBeNull();
    expect(screen.queryByText(/N\/A%/)).toBeNull();
    expect(screen.queryByText("Service status")).toBeNull();
    // Missing risk ratings show as Unknown instead of being left out.
    const keyFacts = screen.getByRole("list", { name: "Key facts" });
    expect(keyFacts).toHaveTextContent("FloodUnknown");
    expect(keyFacts).toHaveTextContent("BushfireUnknown");
    expect(screen.getByText("12,345")).toBeInTheDocument();
    expect(screen.getByText("+2.3%")).toBeInTheDocument();
    expect(screen.queryByText("Median age")).toBeNull();
    expect(screen.getByRole("button", { name: "Close panel" })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("button", { name: "Close panel" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("PropertyDetail risks", () => {
  it("shows unknown flood and bushfire ratings with a note to check with the council", async () => {
    mockPropertyData = {
      id: "prop-321",
      address: "9 Sample Lane, Kew VIC 3101",
      state: "VIC",
      report_status: "READY",
      latitude: -37.8,
      longitude: 145.0,
      risk_factors: { flood: { risk: null }, bushfire: { risk: "LOW" } },
    } as unknown as PropertyDetailType;
    await act(async () => {
      render(<PropertyDetail propertyId="prop-321" mode="page" />);
    });

    expect(screen.getByRole("heading", { name: "Risks" })).toBeInTheDocument();
    expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0);
    expect(screen.getAllByText("LOW").length).toBeGreaterThan(0);
    expect(screen.getByText(/check with the local council/i)).toBeInTheDocument();
  });
});
