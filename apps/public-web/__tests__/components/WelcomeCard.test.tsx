import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import WelcomeCard, { WELCOME_DISMISSED_KEY } from "@/components/map/WelcomeCard";

describe("WelcomeCard", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("shows on a first visit", () => {
    render(<WelcomeCard />);
    expect(screen.getByRole("heading", { name: "Check any property in seconds" })).toBeInTheDocument();
    expect(screen.getByText(/3 lite PDFs a day/)).toBeInTheDocument();
  });

  it("goes away for good once dismissed", () => {
    const { unmount } = render(<WelcomeCard />);
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(screen.queryByRole("heading", { name: "Check any property in seconds" })).not.toBeInTheDocument();
    expect(window.localStorage.getItem(WELCOME_DISMISSED_KEY)).toBe("1");

    unmount();
    render(<WelcomeCard />);
    expect(screen.queryByRole("heading", { name: "Check any property in seconds" })).not.toBeInTheDocument();
  });

  it("closes with the X button too", () => {
    render(<WelcomeCard />);
    fireEvent.click(screen.getByRole("button", { name: "Close welcome" }));
    expect(screen.queryByRole("heading", { name: "Check any property in seconds" })).not.toBeInTheDocument();
  });

  it("stays hidden while a property is open", () => {
    render(<WelcomeCard hidden />);
    expect(screen.queryByRole("heading", { name: "Check any property in seconds" })).not.toBeInTheDocument();
  });
});
