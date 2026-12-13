import type { ReactNode } from "react";

const EMPTY_TEXT = new Set(["", "n/a", "na", "null", "undefined", "unknown", "-", "—"]);

/**
 * True when a value is worth showing. Missing values and placeholders like
 * "N/A" or "Unknown" count as empty, so the UI can hide them instead of
 * printing filler.
 */
export function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return !EMPTY_TEXT.has(value.trim().toLowerCase());
  return true;
}

/** "+2.4%" / "-1.1%" from a number or numeric string, or null when empty. */
export function formatPercent(value: unknown, digits = 1): string | null {
  if (!hasValue(value)) return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(digits)}%`;
}

export type FieldItem = { label: string; value: ReactNode | unknown };

/**
 * A two-column list of label/value pairs that leaves out empty values.
 * Renders nothing when every value is empty.
 */
export function FieldList({ items, className = "" }: { items: FieldItem[]; className?: string }) {
  const shown = items.filter((item) => hasValue(item.value));
  if (shown.length === 0) return null;
  return (
    <dl className={`grid grid-cols-2 gap-x-4 gap-y-3 text-sm ${className}`}>
      {shown.map((item) => (
        <div key={item.label}>
          <dt className="text-xs text-muted">{item.label}</dt>
          <dd className="mt-0.5 font-medium text-zinc-900 dark:text-white">
            {typeof item.value === "object" ? (item.value as ReactNode) : String(item.value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
