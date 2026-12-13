import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import SearchOmnibox, { getSuggestionTypeLabel } from "@/components/map/SearchOmnibox";

const mockGet = vi.fn();

vi.mock("@/lib/api", () => ({
  useApiClient: () => ({ get: mockGet, post: vi.fn() }),
}));

const suggestions = [
  {
    type: "ADDRESS",
    label: "12 Sample Street, Richmond VIC",
    property_id: "p1",
    zone_id: null,
    coordinates: [145, -37.8],
    bbox: null,
    slug: "12-sample-street",
    zone_state: "VIC",
  },
  {
    type: "SUBURB",
    label: "Richmond VIC",
    property_id: null,
    zone_id: "z1",
    coordinates: null,
    bbox: [144.9, -37.83, 145.01, -37.81],
    slug: "richmond",
    zone_state: "VIC",
  },
];

async function typeAndWait(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
  await act(async () => {
    vi.advanceTimersByTime(350);
  });
  await act(async () => {});
}

describe("SearchOmnibox", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockGet.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows friendly type labels instead of backend codes, suburbs first", async () => {
    mockGet.mockResolvedValue({ suggestions });
    render(<SearchOmnibox onSelect={vi.fn()} />);
    await typeAndWait(screen.getByRole("combobox"), "rich");

    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveTextContent("Richmond VIC");
    expect(options[0]).toHaveTextContent("Suburb");
    expect(options[1]).toHaveTextContent("Address");
    expect(screen.queryByText("SCHOOL_CATCHMENT")).toBeNull();
    expect(getSuggestionTypeLabel("SCHOOL_CATCHMENT")).toBe("School zone");
    expect(getSuggestionTypeLabel("SOME_NEW_TYPE")).toBe("Some new type");
  });

  it("moves the highlight with arrow keys and picks with Enter", async () => {
    mockGet.mockResolvedValue({ suggestions });
    const onSelect = vi.fn();
    render(<SearchOmnibox onSelect={onSelect} />);
    const input = screen.getByRole("combobox");
    await typeAndWait(input, "rich");

    expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ property_id: "p1" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("says when nothing matches and clears with the clear button", async () => {
    mockGet.mockResolvedValue({ suggestions: [] });
    render(<SearchOmnibox onSelect={vi.fn()} />);
    const input = screen.getByRole("combobox") as HTMLInputElement;
    await typeAndWait(input, "zzzz");

    expect(screen.getByRole("status")).toHaveTextContent("No matches");
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input.value).toBe("");
    expect(screen.queryByRole("status")).toBeNull();
  });
});
