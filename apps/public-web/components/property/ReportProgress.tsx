import { CheckIcon } from "@/components/ui/icons";

/**
 * Where a requested report is: requested, collecting data, ready.
 *
 * The backend reports QUEUING and PROCESSING, so these are the steps it can
 * actually tell apart.
 */
export const REPORT_STEPS = ["Requested", "Collecting data", "Ready"] as const;

export function reportStep(status: string | null | undefined, requested: boolean): number {
  if (status === "READY") return 2;
  if (status === "PROCESSING") return 1;
  if (status === "QUEUING" || requested) return 0;
  return -1;
}

export default function ReportProgress({ current }: { current: number }) {
  return (
    <ol className="flex items-center gap-2" aria-label="Report progress">
      {REPORT_STEPS.map((label, idx) => {
        const done = idx < current || (idx === current && idx === REPORT_STEPS.length - 1);
        const active = idx === current && !done;
        return (
          <li key={label} className="flex flex-1 items-center gap-2" aria-current={active ? "step" : undefined}>
            <span
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                done
                  ? "bg-brand text-white"
                  : active
                    ? "border-2 border-brand bg-surface text-brand-ink"
                    : "border border-line bg-surface text-muted"
              }`}
            >
              {done ? (
                <CheckIcon className="h-3.5 w-3.5" />
              ) : active ? (
                <span className="h-2 w-2 animate-pulse rounded-full bg-brand" aria-hidden="true" />
              ) : (
                idx + 1
              )}
            </span>
            <span
              className={`text-xs ${active || done ? "font-medium text-zinc-900 dark:text-white" : "text-muted"}`}
            >
              {label}
            </span>
            {idx < REPORT_STEPS.length - 1 && (
              <span
                className={`h-px flex-1 ${idx < current ? "bg-brand" : "bg-line"}`}
                aria-hidden="true"
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}
