"use client";

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useApiClient } from "@/lib/api";
import type { SearchSuggestion } from "@/types";
import Spinner from "@/components/ui/Spinner";

type SearchOmniboxProps = {
  onSelect: (result: SearchSuggestion) => void;
};

const DEBOUNCE_MS = 300;
const MIN_QUERY_LENGTH = 2;
const SEARCH_TYPE_PRIORITY: Record<string, number> = {
  SUBURB: 0,
  SCHOOL_CATCHMENT: 1,
  ADDRESS: 2,
};

/** Friendly label and icon for each backend suggestion type. */
const TYPE_META: Record<string, { label: string; icon: "pin" | "area" | "school" }> = {
  ADDRESS: { label: "Address", icon: "pin" },
  SUBURB: { label: "Suburb", icon: "area" },
  LGA: { label: "Council area", icon: "area" },
  SCHOOL_CATCHMENT: { label: "School zone", icon: "school" },
  SCHOOL: { label: "School", icon: "school" },
};

export function getSuggestionTypeLabel(type: string): string {
  return (
    TYPE_META[type]?.label ??
    type
      .toLowerCase()
      .split("_")
      .map((word, i) => (i === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word))
      .join(" ")
  );
}

function TypeIcon({ type }: { type: string }) {
  const icon = TYPE_META[type]?.icon ?? "pin";
  const common = "h-4 w-4 shrink-0 text-zinc-400 dark:text-zinc-500";
  if (icon === "area") {
    return (
      <svg className={common} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden="true">
        <path d="M3 6.5 7.5 4l5 2.5L17 4v9.5L12.5 16l-5-2.5L3 16z" strokeLinejoin="round" />
        <path d="M7.5 4v9.5M12.5 6.5V16" />
      </svg>
    );
  }
  if (icon === "school") {
    return (
      <svg className={common} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden="true">
        <path d="M2 7.5 10 4l8 3.5-8 3.5z" strokeLinejoin="round" />
        <path d="M5.5 9.2V13c1.2 1.2 2.8 1.8 4.5 1.8s3.3-.6 4.5-1.8V9.2" />
      </svg>
    );
  }
  return (
    <svg className={common} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden="true">
      <path d="M10 17.5s5.5-4.6 5.5-9.2a5.5 5.5 0 1 0-11 0c0 4.6 5.5 9.2 5.5 9.2z" />
      <circle cx="10" cy="8.3" r="2" />
    </svg>
  );
}

/**
 * Unified search input: address, suburb, postcode, LGA name, school name.
 * Keyboard: ArrowUp/ArrowDown move the highlight, Enter picks, Escape closes.
 */
export default function SearchOmnibox({ onSelect }: SearchOmniboxProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchSuggestion[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const api = useApiClient();

  const search = useCallback(
    async (q: string) => {
      const requestId = ++requestRef.current;
      if (q.trim().length < MIN_QUERY_LENGTH) {
        setResults([]);
        setIsOpen(false);
        setHasSearched(false);
        setIsLoading(false);
        return;
      }
      setIsLoading(true);
      try {
        const response = await api.get<{ suggestions: SearchSuggestion[] }>(
          `/api/search?q=${encodeURIComponent(q)}`,
        );
        if (requestId !== requestRef.current) return; // a newer search is in flight
        const suggestions = (response.suggestions || [])
          .map((suggestion, index) => ({ suggestion, index }))
          .sort((a, b) => {
            const aPriority = SEARCH_TYPE_PRIORITY[a.suggestion.type] ?? 99;
            const bPriority = SEARCH_TYPE_PRIORITY[b.suggestion.type] ?? 99;

            if (aPriority !== bPriority) {
              return aPriority - bPriority;
            }

            // Preserve backend-provided relevance order within the same type.
            return a.index - b.index;
          })
          .map((entry) => entry.suggestion);
        setResults(suggestions);
        setActiveIndex(suggestions.length > 0 ? 0 : -1);
        setHasSearched(true);
        setIsOpen(true);
      } catch {
        if (requestId !== requestRef.current) return;
        setResults([]);
        setHasSearched(true);
        setIsOpen(true);
      } finally {
        if (requestId === requestRef.current) setIsLoading(false);
      }
    },
    [api],
  );

  const handleChange = (value: string) => {
    setQuery(value);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => search(value), DEBOUNCE_MS);
  };

  const handleSelect = (result: SearchSuggestion) => {
    setQuery(result.label);
    setIsOpen(false);
    setActiveIndex(-1);
    onSelect(result);
  };

  const handleClear = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    requestRef.current += 1;
    setQuery("");
    setResults([]);
    setIsOpen(false);
    setHasSearched(false);
    setIsLoading(false);
    setActiveIndex(-1);
    inputRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      if (isOpen) {
        event.preventDefault();
        setIsOpen(false);
      } else if (query) {
        handleClear();
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!isOpen && results.length > 0) {
        setIsOpen(true);
        return;
      }
      if (results.length === 0) return;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => (current + step + results.length) % results.length);
      return;
    }
    if (event.key === "Enter" && isOpen && activeIndex >= 0 && results[activeIndex]) {
      event.preventDefault();
      handleSelect(results[activeIndex]);
    }
  };

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const showNoResults = isOpen && hasSearched && !isLoading && results.length === 0;
  const activeId = activeIndex >= 0 ? `${listboxId}-option-${activeIndex}` : undefined;

  return (
    <div className="relative w-full max-w-xl">
      <div className="relative">
        <svg
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          aria-hidden="true"
        >
          <circle cx="9" cy="9" r="5.5" />
          <path d="m13.2 13.2 3.3 3.3" strokeLinecap="round" />
        </svg>
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => handleChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            if (results.length > 0) setIsOpen(true);
          }}
          onBlur={() => setIsOpen(false)}
          placeholder="Search an address, suburb or school"
          className="w-full rounded-xl border border-zinc-200 bg-white py-2.5 pl-9 pr-16 text-base shadow-sm outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-200 sm:text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-white dark:focus:ring-blue-900"
          aria-label="Search properties"
          role="combobox"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-activedescendant={isOpen ? activeId : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
        />
        <div className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1">
          {isLoading && <Spinner size="sm" />}
          {query && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleClear}
              className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              aria-label="Clear search"
            >
              <svg className="h-4 w-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
                <path d="m6 6 8 8M14 6l-8 8" strokeLinecap="round" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {isOpen && results.length > 0 && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Search suggestions"
          className="absolute z-50 mt-1.5 max-h-72 w-full overflow-auto rounded-xl border border-zinc-200 bg-white py-1 shadow-lg dark:border-zinc-700 dark:bg-zinc-900"
        >
          {results.map((result, index) => {
            const key = result.property_id || result.zone_id || `${index}`;
            const isActive = index === activeIndex;
            return (
              <li
                key={key}
                id={`${listboxId}-option-${index}`}
                role="option"
                aria-selected={isActive}
                className={`flex cursor-pointer items-center gap-2.5 px-3 py-2.5 text-sm ${
                  isActive ? "bg-blue-50 dark:bg-zinc-800" : "hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
                }`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => handleSelect(result)}
              >
                <TypeIcon type={result.type} />
                <span className="min-w-0 flex-1 truncate text-zinc-900 dark:text-zinc-100">
                  {result.label}
                </span>
                <span className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400">
                  {getSuggestionTypeLabel(result.type)}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {showNoResults && (
        <div
          role="status"
          className="absolute z-50 mt-1.5 w-full rounded-xl border border-zinc-200 bg-white px-3 py-3 text-sm text-zinc-500 shadow-lg dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400"
        >
          No matches for &ldquo;{query.trim()}&rdquo;. Try a street name, suburb or postcode.
        </div>
      )}
    </div>
  );
}
