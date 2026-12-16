"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SignInButton, useAuth, useUser } from "@clerk/nextjs";
import { Turnstile } from "@marsidev/react-turnstile";
import Spinner from "@/components/ui/Spinner";
import Button from "@/components/ui/Button";
import { AlertIcon, CloseIcon } from "@/components/ui/icons";
import { useApiClient } from "@/lib/api";
import { useProperty } from "@/hooks/useProperty";
import { useTurnstileToken } from "@/hooks/useTurnstileToken";
import { getPropertyFacts, hasInsights, hasItems, hasReportContent } from "@/lib/propertyFacts";
import type { PropertyDetail as PropertyDetailData, RequestScrapeResponse } from "@/types";
import NarrativeSection from "@/components/property/NarrativeSection";
import TrendAnalysisSection from "@/components/property/TrendAnalysisSection";
import InfrastructureList from "@/components/property/InfrastructureList";
import RoiScenariosSection from "@/components/property/RoiScenariosSection";
import LockedInsights from "@/components/property/LockedInsights";
import ReportDownloadBar from "@/components/property/ReportDownloadBar";
import ReportProgress, { reportStep } from "@/components/property/ReportProgress";
import PropertyTabs, { type PropertyTab } from "@/components/property/PropertyTabs";
import {
  InternetSection,
  KeyFacts,
  LocalAreaSection,
  ReportDisclaimer,
  RisksSection,
  SchoolsSection,
  SummaryCard,
  ZoningSection,
  hasRisks,
  hasSchools,
  hasZoning,
} from "@/components/property/PropertySections";

type PropertyDetailProps = {
  propertyId: string | null;
  mode?: "panel" | "page";
  onClose?: () => void;
};

const MAX_POLLS = 60;
const POLL_MS = 10000;

/** Keeps only the parts that have something to show. */
function compact(nodes: (ReactNode | false | null | undefined)[]): ReactNode[] {
  return nodes.filter(Boolean) as ReactNode[];
}

export default function PropertyDetail({
  propertyId,
  mode = "panel",
  onClose,
}: PropertyDetailProps) {
  const { property, isLoading, mutate } = useProperty(propertyId, "detail");
  const data = property as PropertyDetailData | null;
  const api = useApiClient();
  const { isSignedIn } = useAuth();
  const { user } = useUser();
  const turnstile = useTurnstileToken();

  const [requestingData, setRequestingData] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [scrapeRequested, setScrapeRequested] = useState(false);
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const pollCountRef = useRef(0);

  // Panel focus: move focus into the panel when it opens, give it back to
  // whatever opened it when it closes, and let Escape close it from anywhere.
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const panelOpen = mode === "panel" && Boolean(propertyId);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!panelOpen) return;
    if (!panelRef.current?.contains(document.activeElement)) {
      returnFocusRef.current = document.activeElement as HTMLElement | null;
    }
    closeButtonRef.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !panelRef.current?.contains(event.target as Node)) {
        const target = event.target as HTMLElement | null;
        // Leave Escape to text fields (the search box clears itself with it).
        if (target && ["INPUT", "TEXTAREA"].includes(target.tagName)) return;
        onCloseRef.current?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      returnFocusRef.current?.focus?.({ preventScroll: true });
      returnFocusRef.current = null;
    };
  }, [panelOpen]);

  const isProcessing =
    !!data?.report_status && ["QUEUING", "PROCESSING"].includes(data.report_status);
  const isFailed = data?.report_status === "FAILED";
  const hasDetailData = hasReportContent(data);
  const reportReady = hasDetailData && !isProcessing;

  // Poll while we wait on a report: either the server says it's processing, or
  // we just asked for one and the server status hasn't caught up yet.
  const shouldPoll = (isProcessing || scrapeRequested) && !hasDetailData && !isFailed;

  useEffect(() => {
    if (!shouldPoll) {
      pollCountRef.current = 0;
      setPollTimedOut(false);
      return;
    }
    const interval = setInterval(() => {
      if (pollCountRef.current >= MAX_POLLS) {
        clearInterval(interval);
        setPollTimedOut(true);
        return;
      }
      pollCountRef.current += 1;
      mutate();
    }, POLL_MS);
    return () => clearInterval(interval);
  }, [shouldPoll, mutate]);

  // Once the server reaches a final status, drop the local "just requested" flag.
  useEffect(() => {
    if (data?.report_status === "READY" || data?.report_status === "FAILED") {
      setScrapeRequested(false);
    }
  }, [data?.report_status]);

  useEffect(() => {
    setScrapeRequested(false);
    setRequestError(null);
  }, [propertyId]);

  const requestPropertyData = async () => {
    if (!propertyId) return;
    setRequestingData(true);
    setRequestError(null);
    try {
      const token = turnstile.consume();
      const response = await api.post<RequestScrapeResponse>(
        `/api/properties/${propertyId}/request-scrape`,
        {},
        token ? { "X-Turnstile-Token": token } : undefined,
      );
      if (response.status === "queued" || response.status === "processing") {
        setScrapeRequested(true);
      }
      // Refetch now so the status comes from the server, not the first poll.
      mutate();
    } catch (error) {
      console.error("Failed to request property data:", error);
      setRequestError("We couldn't request the report. Please try again.");
    } finally {
      setRequestingData(false);
    }
  };

  const facts = useMemo(() => (data ? getPropertyFacts(data) : null), [data]);
  const guestWithoutInsights = !isSignedIn && !!data && !hasInsights(data);

  // ── Status cards ──────────────────────────────────────────────────────────

  const waiting = (isProcessing || scrapeRequested) && !hasDetailData && !isFailed;

  const statusCard = data && (
    <>
      {!hasDetailData && !waiting && !isFailed && (
        <div className="rounded-xl border-2 border-dashed border-line bg-surface-muted p-6 text-center">
          <p className="mb-4 text-sm text-zinc-600 dark:text-zinc-400">
            We haven&apos;t built a report for this address yet. Request one and we&apos;ll
            collect schools, internet, zoning and risk information for it.
          </p>
          <Button onClick={requestPropertyData} loading={requestingData}>
            {requestingData ? "Requesting…" : "Request a report"}
          </Button>
        </div>
      )}

      {waiting && (
        <div className="space-y-4 rounded-xl border border-brand/30 bg-brand-soft p-5">
          <div className="flex items-start gap-3">
            {!pollTimedOut && <Spinner />}
            <div>
              <h3 className="font-semibold text-zinc-900 dark:text-white">
                {pollTimedOut ? "Still working on it" : "Building your report"}
              </h3>
              <p className="mt-1 text-sm text-zinc-700 dark:text-zinc-300">
                {pollTimedOut
                  ? "This is taking longer than usual. Please check back in a few minutes."
                  : "We're collecting the property information. This usually takes 2 to 5 minutes."}
              </p>
            </div>
          </div>
          <ReportProgress current={reportStep(data.report_status, scrapeRequested)} />
          {!isSignedIn ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium text-zinc-900 dark:text-white">
                Sign in to get an email when it&apos;s ready.
              </p>
              <SignInButton mode="modal">
                <Button size="sm">Sign in</Button>
              </SignInButton>
            </div>
          ) : (
            <p className="text-sm font-medium text-zinc-900 dark:text-white">
              We&apos;ll email you
              {user?.primaryEmailAddress?.emailAddress
                ? ` at ${user.primaryEmailAddress.emailAddress}`
                : ""}{" "}
              when your report is ready.
            </p>
          )}
        </div>
      )}

      {isProcessing && hasDetailData && (
        <p className="text-xs text-brand-ink">We&apos;re updating this report…</p>
      )}

      {isFailed && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-5 dark:border-red-900 dark:bg-red-950/50">
          <div className="flex items-start gap-3">
            <AlertIcon className="mt-0.5 h-5 w-5 flex-shrink-0 text-red-600 dark:text-red-400" />
            <div>
              <h3 className="font-semibold text-red-900 dark:text-red-100">
                We couldn&apos;t build this report
              </h3>
              <p className="mt-1 text-sm text-red-800 dark:text-red-200">
                Something went wrong while collecting the property data. Please try again.
              </p>
              <Button variant="danger" className="mt-3" onClick={requestPropertyData} loading={requestingData}>
                {requestingData ? "Requesting…" : "Try again"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {requestError && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {requestError}
        </p>
      )}
    </>
  );

  // ── Report sections ───────────────────────────────────────────────────────

  let report: ReactNode = null;
  if (data && facts && hasDetailData) {
    const summaryOrTeaser = facts.summary ? (
      <SummaryCard key="summary" summary={facts.summary} />
    ) : (
      guestWithoutInsights && <LockedInsights key="locked" />
    );
    // The summary sits at the top, so the narrative section only shows the rest.
    const narrativeHasMore = Object.entries(data.narrative ?? {}).some(
      ([key, value]) => key !== "executive_summary" && typeof value === "string" && value.trim() !== "",
    );
    const narrative = data.narrative && narrativeHasMore && (
      <NarrativeSection key="narrative" narrative={data.narrative} omit={["executive_summary"]} />
    );
    const trends = data.demographic_trend_analysis && (
      <TrendAnalysisSection key="trends" analysis={data.demographic_trend_analysis} />
    );
    const infrastructure = data.infrastructure && data.infrastructure.length > 0 && (
      <InfrastructureList key="infrastructure" infrastructure={data.infrastructure} />
    );
    const roi = data.roi_scenarios && (
      <RoiScenariosSection key="roi" roiScenarios={data.roi_scenarios} />
    );

    if (mode === "page") {
      report = (
        <div className="space-y-6">
          {compact([
            summaryOrTeaser,
            <SchoolsSection key="schools" facts={facts} />,
            <InternetSection key="internet" facts={facts} />,
            <RisksSection key="risks" facts={facts} />,
            <ZoningSection key="zoning" facts={facts} />,
            <LocalAreaSection key="area" facts={facts} />,
            narrative,
            trends,
            infrastructure,
            roi,
          ])}
        </div>
      );
    } else {
      const candidates: PropertyTab[] = [
        {
          id: "overview",
          label: "Overview",
          content: compact([
            summaryOrTeaser,
            hasItems(facts.internet) && <InternetSection key="internet" facts={facts} />,
          ]),
        },
        {
          id: "schools",
          label: "Schools",
          content: compact([hasSchools(facts) && <SchoolsSection key="schools" facts={facts} />]),
        },
        {
          id: "planning",
          label: "Planning",
          content: compact([
            hasZoning(facts) && <ZoningSection key="zoning" facts={facts} />,
            hasRisks(facts) && <RisksSection key="risks" facts={facts} />,
          ]),
        },
        {
          id: "area",
          label: "Area",
          content: compact([
            hasItems(facts.localArea) && <LocalAreaSection key="area" facts={facts} />,
            trends,
            infrastructure,
          ]),
        },
        {
          id: "investing",
          label: "Investing",
          content: compact([narrative, roi]),
        },
      ];
      const tabs = candidates.filter((tab) => (tab.content as ReactNode[]).length > 0);
      report =
        tabs.length > 1 ? (
          <PropertyTabs key={data.id} tabs={tabs} />
        ) : (
          <div className="space-y-6">{tabs[0]?.content}</div>
        );
    }
  }

  const content = (
    <div className="space-y-5 p-4">
      <Turnstile {...turnstile.widgetProps} />

      {isLoading && !data && (
        <div className="flex items-center justify-center py-12">
          <Spinner />
        </div>
      )}

      {!isLoading && !data && (
        <p className="py-8 text-center text-sm text-muted">
          {propertyId ? "Report not available" : "No property selected"}
        </p>
      )}

      {data && facts && (
        <>
          {mode === "page" && (
            <div>
              <h2 className="text-xl font-bold text-zinc-900 dark:text-white">{data.address}</h2>
              {data.state && <p className="text-sm text-muted">{data.state}</p>}
            </div>
          )}
          <KeyFacts facts={facts.keyFacts} />
          {statusCard}
          {report}
          {hasDetailData && <ReportDisclaimer />}
          {mode === "page" && hasDetailData && (
            <ReportDownloadBar
              propertyId={data.id}
              reportReady={reportReady}
              unavailableHint="Downloads open once the update finishes."
              consumeTurnstileToken={turnstile.consume}
            />
          )}
        </>
      )}
    </div>
  );

  if (mode === "page") {
    return content;
  }

  const isOpen = Boolean(propertyId);
  const panelTitle = data?.address ?? (isLoading ? "Loading property…" : "Property");

  return (
    <div
      ref={panelRef}
      className={`fixed inset-x-0 bottom-8 z-40 flex max-h-[85dvh] flex-col rounded-t-2xl border-t border-line bg-surface shadow-2xl transition-transform duration-300 sm:inset-x-auto sm:right-0 sm:top-0 sm:max-h-none sm:w-full sm:max-w-md sm:rounded-none sm:border-l sm:border-t-0 ${
        isOpen
          ? "translate-y-0 sm:translate-x-0"
          : "translate-y-[calc(100%+2rem)] sm:translate-x-full sm:translate-y-0"
      }`}
      role="dialog"
      aria-labelledby="property-panel-title"
      aria-hidden={!isOpen}
      inert={!isOpen}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose?.();
      }}
    >
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2
            id="property-panel-title"
            className="truncate text-base font-semibold text-zinc-900 dark:text-white"
            title={data?.address ?? undefined}
          >
            {panelTitle}
          </h2>
          {data?.state && <p className="text-xs text-muted">{data.state}</p>}
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          onClick={onClose}
          className="shrink-0 rounded-md p-1 text-muted hover:bg-surface-muted hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand dark:hover:text-white"
          aria-label="Close panel"
        >
          <CloseIcon className="h-5 w-5" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{content}</div>
      {data && hasDetailData && (
        <ReportDownloadBar
          propertyId={data.id}
          reportReady={reportReady}
          unavailableHint="Downloads open once the update finishes."
          consumeTurnstileToken={turnstile.consume}
          variant="sticky"
        />
      )}
    </div>
  );
}
