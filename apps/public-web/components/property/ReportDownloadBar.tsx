"use client";

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { SignInButton } from "@clerk/nextjs";
import { Turnstile } from "@marsidev/react-turnstile";
import Button from "@/components/ui/Button";
import { AlertIcon, DownloadIcon } from "@/components/ui/icons";
import { useReportDownload, type PrecheckResult } from "@/hooks/useReportDownload";
import { useTurnstileToken } from "@/hooks/useTurnstileToken";

type ReportDownloadBarProps = {
  propertyId: string;
  reportReady: boolean;
  /** Why downloads are off, shown when reportReady is false. */
  unavailableHint?: string;
  /** Use a Turnstile widget the parent already renders. */
  consumeTurnstileToken?: () => string | null;
  /** "sticky" pins the bar to the bottom of a scrolling panel. */
  variant?: "sticky" | "inline";
};

function DuplicateWarningModal({
  precheck,
  onConfirm,
  onCancel,
}: {
  precheck: PrecheckResult;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const prevDate = precheck.previous_download_at
    ? new Date(precheck.previous_download_at).toLocaleDateString("en-AU", { dateStyle: "medium" })
    : null;
  const credits = precheck.spendable_credits;

  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  // Rendered on <body> so the dialog covers the page, not just the panel.
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="duplicate-download-title"
        className="w-full max-w-md rounded-xl border border-line bg-surface p-6 shadow-2xl"
      >
        <div className="mb-4 flex items-start gap-3">
          <span className="mt-0.5 rounded-full bg-amber-50 p-2 text-amber-600 dark:bg-amber-950/60 dark:text-amber-400">
            <AlertIcon className="h-5 w-5" />
          </span>
          <div>
            <h2 id="duplicate-download-title" className="text-lg font-semibold text-zinc-900 dark:text-white">
              You&apos;ve downloaded this before
            </h2>
            {prevDate && <p className="mt-1 text-sm text-muted">Last downloaded on {prevDate}</p>}
          </div>
        </div>
        <p className="mb-6 text-sm text-zinc-600 dark:text-zinc-300">
          Downloading again will use <strong className="text-zinc-900 dark:text-white">1 credit</strong>.
          You have{" "}
          <span className="font-semibold text-emerald-600 dark:text-emerald-400">
            {credits} credit{credits !== 1 ? "s" : ""}
          </span>{" "}
          available.
        </p>
        <div className="flex gap-3">
          <Button ref={cancelRef} variant="outline" block onClick={onCancel}>
            Cancel
          </Button>
          <Button block onClick={onConfirm}>
            Download again
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The download actions for a property report: full PDF for signed-in users
 * (1 credit), lite PDF for guests (3 a day), with the credit balance.
 */
export default function ReportDownloadBar({
  propertyId,
  reportReady,
  unavailableHint = "Downloads open once the report is ready.",
  consumeTurnstileToken,
  variant = "inline",
}: ReportDownloadBarProps) {
  const ownTurnstile = useTurnstileToken();
  const { isSignedIn, wallet, lite, full } = useReportDownload({
    propertyId,
    reportReady,
    consumeTurnstileToken: consumeTurnstileToken ?? ownTurnstile.consume,
  });

  const outOfCredits = isSignedIn && wallet?.total_spendable === 0;
  const liteLeft = Math.max(0, lite.limit - lite.usedToday);
  const error = full.error ?? lite.error;

  const shell =
    variant === "sticky"
      ? "sticky bottom-0 z-10 border-t border-line bg-surface/95 px-4 py-3 backdrop-blur"
      : "rounded-xl border border-line p-3";

  return (
    <div className={shell} aria-label="Download report" role="region">
      {!consumeTurnstileToken && <Turnstile {...ownTurnstile.widgetProps} />}

      {full.duplicate && (
        <DuplicateWarningModal
          precheck={full.duplicate}
          onConfirm={full.confirmDuplicate}
          onCancel={full.cancelDuplicate}
        />
      )}

      {isSignedIn ? (
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1 text-xs text-muted">
            {wallet ? (
              <>
                <span className="font-semibold text-zinc-900 dark:text-white">
                  {wallet.total_spendable} credit{wallet.total_spendable !== 1 ? "s" : ""}
                </span>{" "}
                available
                {outOfCredits && (
                  <>
                    {" · "}
                    <Link href="/pricing" className="font-medium text-brand-ink underline underline-offset-2">
                      Top up
                    </Link>
                  </>
                )}
              </>
            ) : (
              "Full report uses 1 credit"
            )}
          </div>
          <Button
            id="download-full-report-btn"
            onClick={full.download}
            disabled={!reportReady}
            loading={full.loading}
          >
            {!full.loading && <DownloadIcon className="h-4 w-4" />}
            {full.loading ? "Downloading…" : "Full report · 1 credit"}
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex gap-2">
            <Button
              variant="outline"
              className="flex-1"
              onClick={lite.download}
              disabled={!reportReady || lite.limitReached}
              loading={lite.loading}
            >
              {!lite.loading && <DownloadIcon className="h-4 w-4" />}
              Lite report
            </Button>
            <SignInButton mode="modal">
              <Button className="flex-1">Sign in for full report</Button>
            </SignInButton>
          </div>
          <p className="text-xs text-muted">
            {lite.limitReached
              ? "You've used today's 3 free lite reports. Sign in for more."
              : `Free lite downloads today: ${lite.usedToday} of ${lite.limit} (${liteLeft} left)`}
          </p>
        </div>
      )}

      {!reportReady && <p className="mt-2 text-xs text-muted">{unavailableHint}</p>}

      {error && (
        <div role="alert" className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950/50">
          <p className="text-xs text-red-700 dark:text-red-300">{error}</p>
          {error.toLowerCase().includes("credit") && (
            <Link
              href="/pricing"
              className="mt-1 inline-block text-xs font-medium text-red-600 underline hover:text-red-500 dark:text-red-400"
            >
              View credit options
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
