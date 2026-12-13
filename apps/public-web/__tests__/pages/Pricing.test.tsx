import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import CreditsPageClient from "@/app/pricing/CreditsPageClient";

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ isSignedIn: false, isLoaded: true }),
  SignInButton: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/lib/api", () => ({
  useApiClient: () => ({ get: vi.fn(), post: vi.fn() }),
}));

describe("Pricing page", () => {
  it("shows the three ways to use OZ Property Report", () => {
    render(<CreditsPageClient />);
    expect(screen.getByRole("heading", { name: "Guest" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Free account" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Credit top-up" })).toBeInTheDocument();
    expect(screen.getByText("Purchased credits never expire")).toBeInTheDocument();
  });

  it("explains lite and full reports in the questions", () => {
    render(<CreditsPageClient />);
    expect(screen.getByText("What is the difference between the lite and full report?")).toBeInTheDocument();
    expect(screen.getByText(/The full report adds the AI analysis/)).toBeInTheDocument();
  });

  it("says buying is coming soon while purchases are switched off", () => {
    render(<CreditsPageClient />);
    expect(screen.getByText(/Buying credits is not open yet/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Buy \d+ credit/ })).not.toBeInTheDocument();
  });
});
