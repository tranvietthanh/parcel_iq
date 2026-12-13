import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent, within } from "@testing-library/react";
import PropertyDetail from "@/components/property/PropertyDetail";
import ReportProgress, { reportStep } from "@/components/property/ReportProgress";
import type { PropertyDetail as PropertyDetailType } from "@/types";

const mocks = vi.hoisted(() => ({
  property: null as unknown,
  signedIn: true,
  apiGet: vi.fn(),
}));

vi.mock("@/hooks/useProperty", () => ({
  useProperty: () => ({ property: mocks.property, isLoading: false, mutate: vi.fn() }),
}));

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({
    isSignedIn: mocks.signedIn,
    isLoaded: true,
    getToken: vi.fn().mockResolvedValue("mock_token"),
  }),
  useUser: () => ({ user: { id: "user_123" }, isLoaded: true }),
  SignInButton: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/lib/api", () => ({
  useApiClient: () => ({ get: mocks.apiGet, post: vi.fn() }),
}));

vi.mock("@marsidev/react-turnstile", () => ({ Turnstile: () => null }));

const baseProperty = {
  id: "prop-1",
  address: "7 Sample Street, Werribee VIC 3030",
  state: "VIC",
  report_status: "READY",
  latitude: -37.9,
  longitude: 144.6,
  education: { primary_schools: [{ name: "Werribee Primary", distance_km: 0.8 }] },
  connectivity: { nbn_tech_type: "FTTP" },
  risk_factors: { flood_risk: "Low", bushfire_risk: "High" },
  zoning_and_planning: { zoning_code: "GRZ1", zoning_label: "General Residential", heritage_area: false },
  demographic_snapshot: { total_population: 50000 },
  narrative: { executive_summary: "A steady growth suburb." },
  demographic_trend_analysis: null,
  roi_scenarios: null,
  infrastructure: null,
} as unknown as PropertyDetailType;

beforeEach(() => {
  mocks.property = null;
  mocks.signedIn = true;
  mocks.apiGet.mockReset();
  mocks.apiGet.mockResolvedValue({ daily_remaining: 2, purchased_balance: 3, total_spendable: 5 });
  localStorage.clear();
});

describe("Property panel layout", () => {
  it("shows key facts and the AI summary first, with the rest in tabs", async () => {
    mocks.property = baseProperty;
    await act(async () => {
      render(<PropertyDetail propertyId="prop-1" />);
    });

    const facts = screen.getByRole("list", { name: "Key facts" });
    expect(within(facts).getByText("GRZ1")).toBeInTheDocument();
    expect(within(facts).getByText("Low").parentElement).toHaveClass("bg-emerald-50");
    expect(within(facts).getByText("High").parentElement).toHaveClass("bg-red-50");
    expect(within(facts).getByText("1 nearby")).toBeInTheDocument();

    expect(screen.getByText("A steady growth suburb.")).toBeVisible();

    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
    // No investing data came back, so that tab is left out.
    expect(tabs).toEqual(["Overview", "Schools", "Planning", "Area"]);
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Zoning and planning")).not.toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Planning" }));
    expect(screen.getByText("Zoning and planning")).toBeVisible();
    expect(screen.getByText("Does not apply")).toBeVisible();

    fireEvent.keyDown(screen.getByRole("tab", { name: "Planning" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Area" })).toHaveFocus();
    expect(screen.getByText("Local area")).toBeVisible();
  });

  it("shows guests the sign-in teaser and the lite download", async () => {
    mocks.signedIn = false;
    mocks.property = { ...baseProperty, narrative: null };
    await act(async () => {
      render(<PropertyDetail propertyId="prop-1" />);
    });

    expect(
      screen.getByText("Sign in free to see the AI summary, trends and investment scenarios"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Lite report/ })).toBeEnabled();
    expect(screen.getByText(/Free lite downloads today: 0 of 3/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in for full report" })).toBeInTheDocument();
  });

  it("shows the credit balance and asks before a repeat download", async () => {
    mocks.property = baseProperty;
    await act(async () => {
      render(<PropertyDetail propertyId="prop-1" />);
    });
    expect(screen.getByText("5 credits")).toBeInTheDocument();

    mocks.apiGet.mockResolvedValueOnce({
      is_duplicate_download: true,
      previous_download_at: "2026-12-01T00:00:00Z",
      spendable_credits: 5,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Full report · 1 credit/ }));
    });

    const dialog = screen.getByRole("alertdialog", { name: "You've downloaded this before" });
    expect(dialog).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows progress steps while a report is being built", async () => {
    mocks.property = {
      ...baseProperty,
      report_status: "PROCESSING",
      education: null,
      connectivity: null,
      risk_factors: null,
      zoning_and_planning: null,
      demographic_snapshot: null,
      narrative: null,
    };
    await act(async () => {
      render(<PropertyDetail propertyId="prop-1" />);
    });

    expect(screen.getByText("Building your report")).toBeInTheDocument();
    const steps = screen.getByRole("list", { name: "Report progress" });
    expect(within(steps).getByText("Collecting data").closest("li")).toHaveAttribute(
      "aria-current",
      "step",
    );
    // Nothing to download until the report exists.
    expect(screen.queryByRole("region", { name: "Download report" })).toBeNull();
  });
});

describe("reportStep", () => {
  it("maps report statuses to steps", () => {
    expect(reportStep(null, false)).toBe(-1);
    expect(reportStep(null, true)).toBe(0);
    expect(reportStep("QUEUING", false)).toBe(0);
    expect(reportStep("PROCESSING", false)).toBe(1);
    expect(reportStep("READY", false)).toBe(2);
  });

  it("marks every step done once the report is ready", () => {
    render(<ReportProgress current={2} />);
    expect(screen.queryByText("1")).toBeNull();
    expect(screen.queryByRole("listitem", { current: "step" })).toBeNull();
  });
});
