import type { ReactNode } from "react";

export type BadgeTone = "neutral" | "brand" | "success" | "warning" | "danger";

const toneStyles: Record<BadgeTone, string> = {
  neutral: "bg-surface-muted text-zinc-700 dark:text-zinc-200",
  brand: "bg-brand-soft text-brand-ink",
  success: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
  warning: "bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300",
  danger: "bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300",
};

/** Small rounded label for a status or category. */
export default function Badge({
  tone = "neutral",
  children,
  className = "",
}: {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${toneStyles[tone]} ${className}`}
    >
      {children}
    </span>
  );
}
