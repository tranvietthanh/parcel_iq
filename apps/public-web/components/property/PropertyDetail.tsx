"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SignInButton, useAuth, useUser } from "@clerk/nextjs";
import { Turnstile, type TurnstileInstance } from "@marsidev/react-turnstile";
import Spinner from "@/components/ui/Spinner";
import Button from "@/components/ui/Button";
import Badge from "@/components/ui/Badge";
import { FieldList, formatPercent, hasValue } from "@/components/ui/Field";
import { AlertIcon, CloseIcon } from "@/components/ui/icons";
import { formatNumber } from "@/lib/format";
import { useApiClient } from "@/lib/api";
import { useProperty } from "@/hooks/useProperty";
import type {
  PropertyDetail as PropertyDetailData,
  RequestScrapeResponse,
} from "@/types";
import NarrativeSection from "@/components/property/NarrativeSection";
import TrendAnalysisSection from "@/components/property/TrendAnalysisSection";
import InfrastructureList from "@/components/property/InfrastructureList";
import RoiScenariosSection from "@/components/property/RoiScenariosSection";

type PropertyDetailProps = {
  propertyId: string | null;
  mode?: "panel" | "page";
  onClose?: () => void;
};

type WalletSummary = {
  daily_remaining: number;
  daily_grant: number;
  purchased_balance: number;
  total_spendable: number;
};

type PrecheckResult = {
  is_duplicate_download: boolean;
  previous_download_at: string | null;
  spendable_credits: number;
};

function getFilenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const match = /filename="?([^";]+)"?/i.exec(header);
  return match?.[1] ?? null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function asList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
}

// ── Duplicate-download warning modal ─────────────────────────────────────────

type DuplicateWarningModalProps = {
  previousDownloadAt: string | null;
  spendableCredits: number;
  onConfirm: () => void;
  onCancel: () => void;
};

function DuplicateWarningModal({
  previousDownloadAt,
  spendableCredits,
  onConfirm,
  onCancel,
}: DuplicateWarningModalProps) {
  const prevDate = previousDownloadAt
    ? new Date(previousDownloadAt).toLocaleDateString("en-AU", { dateStyle: "medium" })
    : null;
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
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
            {prevDate && (
              <p className="mt-1 text-sm text-muted">Last downloaded on {prevDate}</p>
            )}
          </div>
        </div>
        <p className="mb-6 text-sm text-zinc-600 dark:text-zinc-300">
          Downloading again will use{" "}
          <strong className="text-zinc-900 dark:text-white">1 credit</strong>.
          You currently have{" "}
          <span className="font-semibold text-emerald-600 dark:text-emerald-400">
            {spendableCredits} credit{spendableCredits !== 1 ? "s" : ""}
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
    </div>
  );
}

// ── Credit balance badge ──────────────────────────────────────────────────────

function CreditBadge({ wallet }: { wallet: WalletSummary }) {
  const isZero = wallet.total_spendable === 0;

  return (
    <div
      className={`flex items-center justify-between rounded-lg border px-3 py-2 text-xs ${
        isZero
          ? "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/50 dark:bg-amber-950/30 dark:text-amber-300"
          : "border-zinc-200 bg-zinc-50 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800/50 dark:text-zinc-200"
      }`}
    >
      <div className="flex items-center gap-1.5">
        <span
          className={`h-2 w-2 rounded-full ${isZero ? "bg-amber-500" : "bg-emerald-500"}`}
          aria-hidden="true"
        />
        <span>Credits available:</span>
        <strong className="font-semibold">{wallet.total_spendable}</strong>
        <span className="text-zinc-400 dark:text-zinc-500">
          ({wallet.daily_remaining} daily + {wallet.purchased_balance} purchased)
        </span>
      </div>
      {isZero && (
        <a
          href="/pricing"
          className="font-medium text-amber-700 underline hover:text-amber-800 dark:text-amber-400"
        >
          Top up
        </a>
      )}
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export default function PropertyDetail({
  propertyId,
  mode = "panel",
  onClose,
}: PropertyDetailProps) {
  const { property, isLoading, mutate } = useProperty(propertyId, "detail");
  const data = property as PropertyDetailData | null;
  const api = useApiClient();
  const { isSignedIn, getToken } = useAuth();
  const { user } = useUser();

  const [requestingData, setRequestingData] = useState(false);
  const [scrapeRequested, setScrapeRequested] = useState(false);
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const [liteDownloadsUsedToday, setLiteDownloadsUsedToday] = useState(0);
  const [anonLiteLimitReached, setAnonLiteLimitReached] = useState(false);
  const pollCountRef = useRef(0);
  const turnstileRef = useRef<TurnstileInstance>(null);
  const turnstileTokenRef = useRef<string | null>(null);

  const consumeTurnstileToken = (): string | null => {
    const token = turnstileTokenRef.current;
    if (token) {
      turnstileTokenRef.current = null;
      turnstileRef.current?.reset();
    }
    return token;
  };

  // Credit state
  const [wallet, setWallet] = useState<WalletSummary | null>(null);
  const [downloadLoading, setDownloadLoading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [liteDownloadError, setLiteDownloadError] = useState<string | null>(null);

  // Duplicate-download modal state
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [precheckResult, setPrecheckResult] = useState<PrecheckResult | null>(null);
  const closeDuplicateModal = useCallback(() => setShowDuplicateModal(false), []);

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
    !!data?.report_status &&
    ["QUEUING", "PROCESSING"].includes(data.report_status);

  const isFailed = data?.report_status === "FAILED";

  const hasDetailData = useMemo(() => {
    if (!data) return false;
    return Boolean(
      data.education ||
        data.connectivity ||
        data.risk_factors ||
        data.zoning_and_planning ||
        data.demographic_snapshot ||
        data.narrative ||
        data.demographic_trend_analysis ||
        data.roi_scenarios ||
        (data.infrastructure && data.infrastructure.length > 0)
    );
  }, [data]);

  const reportsUnavailable = !hasDetailData || isProcessing;

  // Poll whenever we're waiting on data — either the server already reports
  // PROCESSING, or we just requested a scrape locally (scrapeRequested) and the
  // server status hasn't caught up yet. Gating on isProcessing alone left a
  // freshly-requested property stuck on "Data Being Processed" forever, because
  // nothing re-fetched until the cached report_status happened to be PROCESSING.
  const shouldPoll =
    (isProcessing || scrapeRequested) && !hasDetailData && !isFailed;

  useEffect(() => {
    if (!shouldPoll) {
      pollCountRef.current = 0;
      setPollTimedOut(false);
      return;
    }
    const MAX_POLLS = 60;
    const interval = setInterval(() => {
      if (pollCountRef.current >= MAX_POLLS) {
        clearInterval(interval);
        setPollTimedOut(true);
        return;
      }
      pollCountRef.current += 1;
      mutate();
    }, 10000);
    return () => clearInterval(interval);
  }, [shouldPoll, mutate]);

  // Once the server reaches a terminal status, drop the local "just requested"
  // flag so the processing screen can't linger after data is ready or failed.
  useEffect(() => {
    if (data?.report_status === "READY" || data?.report_status === "FAILED") {
      setScrapeRequested(false);
    }
  }, [data?.report_status]);

  // Reset on property change
  useEffect(() => {
    if (!propertyId || typeof window === "undefined") {
      setScrapeRequested(false);
      setDownloadError(null);
      setLiteDownloadError(null);
      setPrecheckResult(null);
      return;
    }
    setScrapeRequested(false);
    setDownloadError(null);
    setLiteDownloadError(null);
    setPrecheckResult(null);
  }, [propertyId]);

  // Anonymous lite download quota tracking (localStorage)
  useEffect(() => {
    if (!propertyId || isSignedIn || typeof window === "undefined") {
      setAnonLiteLimitReached(false);
      return;
    }
    const todayAu = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Australia/Sydney",
    }).format(new Date());
    const storageKey = `anon_lite_downloads_${todayAu}`;
    const raw = localStorage.getItem(storageKey);
    const ids = raw ? (JSON.parse(raw) as string[]) : [];
    const uniqueIds = Array.from(new Set(ids));
    setLiteDownloadsUsedToday(uniqueIds.length);
    setAnonLiteLimitReached(uniqueIds.length >= 3 && !uniqueIds.includes(propertyId));
  }, [propertyId, isSignedIn]);

  // Fetch credit wallet when signed in
  const fetchWallet = useCallback(async () => {
    if (!isSignedIn) return;
    try {
      const summary = await api.get<WalletSummary>("/api/credits/me");
      setWallet(summary);
    } catch {
      // Non-fatal — wallet badge just won't show
    }
  }, [isSignedIn, api]);

  useEffect(() => {
    fetchWallet();
  }, [fetchWallet]);

  const requestPropertyData = async () => {
    if (!propertyId) return;
    setRequestingData(true);
    try {
      const token = consumeTurnstileToken();
      const response = await api.post<RequestScrapeResponse>(
        `/api/properties/${propertyId}/request-scrape`,
        {},
        token ? { "X-Turnstile-Token": token } : undefined,
      );
      if (response.status === "queued" || response.status === "processing") {
        setScrapeRequested(true);
        // Refetch now so report_status flips to PROCESSING and polling continues
        // from real server state rather than waiting on the first 10s tick.
        mutate();
      }
      if (response.status === "ready") {
        mutate();
      }
    } catch (error) {
      console.error("Failed to request property data:", error);
    } finally {
      setRequestingData(false);
    }
  };

  const handleLiteDownload = async () => {
    if (!data || isSignedIn || anonLiteLimitReached) return;
    setLiteDownloadError(null);
    try {
      const token = consumeTurnstileToken();
      const response = await fetch(`/api/properties/${data.id}/lite-report/pdf`, {
        method: "GET",
        headers: {
          Accept: "application/pdf",
          ...(token ? { "X-Turnstile-Token": token } : {}),
        },
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        setLiteDownloadError(err.detail ?? "Failed to generate lite report. Please try again.");
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download =
        getFilenameFromContentDisposition(response.headers.get("content-disposition")) ??
        `property-lite-${data.id}.pdf`;
      anchor.click();
      URL.revokeObjectURL(url);

      if (typeof window !== "undefined") {
        const todayAu = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Australia/Sydney",
        }).format(new Date());
        const storageKey = `anon_lite_downloads_${todayAu}`;
        const raw = localStorage.getItem(storageKey);
        const ids = raw ? (JSON.parse(raw) as string[]) : [];
        if (!ids.includes(data.id)) ids.push(data.id);
        localStorage.setItem(storageKey, JSON.stringify(ids));
        const uniqueIds = Array.from(new Set(ids));
        setLiteDownloadsUsedToday(uniqueIds.length);
        setAnonLiteLimitReached(uniqueIds.length >= 3);
      }
    } catch {
      setLiteDownloadError("An unexpected error occurred. Please try again.");
    }
  };

  // ── Full download with credit check + duplicate modal ──────────────────────

  const executeFullDownload = async () => {
    if (!data || !isSignedIn || reportsUnavailable) return;
    setDownloadLoading(true);
    setDownloadError(null);
    try {
      const token = await getToken();
      const response = await fetch(`/api/properties/${data.id}/full/pdf`, {
        method: "POST",
        headers: {
          Accept: "application/pdf",
          // Stable per attempt: retries of this download are charged at most once.
          "Idempotency-Key": crypto.randomUUID(),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });

      if (response.status === 403) {
        const err = await response.json().catch(() => ({ detail: "Insufficient credits." }));
        setDownloadError(err.detail ?? "Insufficient credits. Please check your balance and try again.");
        return;
      }

      if (!response.ok) {
        setDownloadError("Download failed. Please try again.");
        return;
      }

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download =
        getFilenameFromContentDisposition(response.headers.get("content-disposition")) ??
        `property-full-${data.id}.pdf`;
      anchor.click();
      URL.revokeObjectURL(url);

      // Refresh wallet to show updated balance
      await fetchWallet();
    } catch (error) {
      console.error("Failed to download full report:", error);
      setDownloadError("An unexpected error occurred. Please try again.");
    } finally {
      setDownloadLoading(false);
      setShowDuplicateModal(false);
    }
  };

  const handleFullDownloadClick = async () => {
    if (!data || !isSignedIn || reportsUnavailable) return;
    setDownloadError(null);

    // Run precheck to detect duplicate downloads
    try {
      const precheck = await api.get<PrecheckResult>(
        `/api/properties/${data.id}/full/precheck`,
      );
      setPrecheckResult(precheck);

      if (precheck.is_duplicate_download) {
        // Show warning modal before deducting a credit
        setShowDuplicateModal(true);
        return;
      }
    } catch {
      // Precheck failure is non-fatal — proceed with download
      setPrecheckResult(null);
    }

    await executeFullDownload();
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  const education = asRecord(data?.education);
  const connectivity = asRecord(data?.connectivity);
  const riskFactors = asRecord(data?.risk_factors);
  const zoning = asRecord(data?.zoning_and_planning);
  const demographics = asRecord(data?.demographic_snapshot);

  const primarySchools = asList(education?.primary_schools).slice(0, 5);
  const secondarySchools = asList(education?.secondary_schools).slice(0, 5);
  const overlays = asList(zoning?.overlays).slice(0, 6);

  const schoolLine = (school: Record<string, unknown>) => {
    const distance = Number(school.distance_km);
    return Number.isFinite(distance) && school.distance_km != null
      ? `${String(school.name ?? "Unnamed school")} · ${distance.toFixed(1)} km`
      : String(school.name ?? "Unnamed school");
  };

  const connectivityItems = [
    { label: "NBN technology", value: connectivity?.nbn_tech_type ?? connectivity?.nbn_technology },
    { label: "Service status", value: connectivity?.nbn_service_status ?? connectivity?.nbn_status },
  ];
  const riskItems = [
    { label: "Flood", value: asRecord(riskFactors?.flood)?.risk ?? riskFactors?.flood_risk },
    { label: "Bushfire", value: asRecord(riskFactors?.bushfire)?.risk ?? riskFactors?.bushfire_risk },
  ];
  const zoningItems = [
    { label: "Zoning code", value: zoning?.zoning_code },
    { label: "Zone", value: zoning?.zoning_label },
  ];
  const population = Number(demographics?.total_population);
  const demographicItems = [
    {
      label: "Population",
      value: hasValue(demographics?.total_population) && Number.isFinite(population)
        ? formatNumber(population)
        : null,
    },
    { label: "Median age", value: demographics?.median_age },
    { label: "Population growth (yearly)", value: formatPercent(demographics?.population_growth_pct_yoy) },
    { label: "House price growth (yearly)", value: formatPercent(demographics?.house_price_growth_pct_yoy) },
  ];
  const anyFilled = (items: { value: unknown }[]) => items.some((item) => hasValue(item.value));
  const visibleOverlays = overlays.filter((overlay) => hasValue(overlay.code) || hasValue(overlay.summary));

  const sectionTitle = "mb-3 text-sm font-semibold text-zinc-900 dark:text-white";

  const content = (
    <div className="p-4">
      <Turnstile
        ref={turnstileRef}
        siteKey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? ""}
        options={{ appearance: "interaction-only", size: "invisible", execution: "render" }}
        onSuccess={(token) => { turnstileTokenRef.current = token; }}
        onError={() => { turnstileTokenRef.current = null; }}
        onExpire={() => { turnstileTokenRef.current = null; }}
      />

      {showDuplicateModal && precheckResult && (
        <DuplicateWarningModal
          previousDownloadAt={precheckResult.previous_download_at}
          spendableCredits={precheckResult.spendable_credits}
          onConfirm={executeFullDownload}
          onCancel={closeDuplicateModal}
        />
      )}

      {isLoading && (
        <div className="flex items-center justify-center py-12">
          <Spinner />
        </div>
      )}

      {!isLoading && !data && (
        <p className="py-8 text-center text-sm text-muted">
          {propertyId ? "Report not available" : "No property selected"}
        </p>
      )}

      {data && (
        <>
          <div className="space-y-6">
            {(mode === "page" || isProcessing) && (
              <div>
                {mode === "page" && (
                  <>
                    <h3 className="text-xl font-bold text-zinc-900 dark:text-white">
                      {data.address}
                    </h3>
                    {data.state && <p className="text-sm text-muted">{data.state}</p>}
                  </>
                )}
                {isProcessing && (
                  <p className="mt-2 text-xs text-brand-ink">
                    Property data is being processed…
                  </p>
                )}
              </div>
            )}

            {!hasDetailData && !isProcessing && !scrapeRequested && !isFailed && (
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

            {(isProcessing || scrapeRequested) && !hasDetailData && !isFailed && (
              <div className="rounded-xl border border-brand/30 bg-brand-soft p-5">
                <div className="flex items-start gap-3">
                  {!pollTimedOut && <Spinner />}
                  <div>
                    <h4 className="font-semibold text-zinc-900 dark:text-white">
                      {pollTimedOut ? "Still working on it" : "Building your report"}
                    </h4>
                    <p className="mt-1 text-sm text-zinc-700 dark:text-zinc-300">
                      {pollTimedOut
                        ? "This is taking longer than usual. Please check back in a few minutes."
                        : "We're collecting the property information. This usually takes 2 to 5 minutes."}
                    </p>
                    <div className="mt-4">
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
                          We&apos;ll email you{user?.primaryEmailAddress?.emailAddress ? ` at ${user.primaryEmailAddress.emailAddress}` : ""} when your report is ready.
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {isFailed && (
              <div className="rounded-xl border border-red-200 bg-red-50 p-5 dark:border-red-900 dark:bg-red-950/50">
                <div className="flex items-start gap-3">
                  <AlertIcon className="mt-0.5 h-5 w-5 flex-shrink-0 text-red-600 dark:text-red-400" />
                  <div>
                    <h4 className="font-semibold text-red-900 dark:text-red-100">We couldn&apos;t build this report</h4>
                    <p className="mt-1 text-sm text-red-800 dark:text-red-200">
                      Something went wrong while collecting the property data. Please try again.
                    </p>
                    <Button
                      variant="danger"
                      className="mt-3"
                      onClick={requestPropertyData}
                      loading={requestingData}
                    >
                      {requestingData ? "Requesting…" : "Try again"}
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {education && (hasValue(education.nearby_schools_summary) || primarySchools.length > 0 || secondarySchools.length > 0) && (
              <section>
                <h4 className={sectionTitle}>Schools</h4>
                {typeof education.nearby_schools_summary === "string" && hasValue(education.nearby_schools_summary) && (
                  <p className="mb-3 text-sm text-zinc-600 dark:text-zinc-400">{education.nearby_schools_summary}</p>
                )}
                <div className="grid grid-cols-1 gap-3">
                  {primarySchools.length > 0 && (
                    <div>
                      <p className="mb-1 text-xs font-medium text-muted">Primary</p>
                      <ul className="space-y-1">
                        {primarySchools.map((school, idx) => (
                          <li key={`primary-${idx}`} className="text-sm text-zinc-700 dark:text-zinc-300">
                            {schoolLine(school)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {secondarySchools.length > 0 && (
                    <div>
                      <p className="mb-1 text-xs font-medium text-muted">Secondary</p>
                      <ul className="space-y-1">
                        {secondarySchools.map((school, idx) => (
                          <li key={`secondary-${idx}`} className="text-sm text-zinc-700 dark:text-zinc-300">
                            {schoolLine(school)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </section>
            )}

            {connectivity && anyFilled(connectivityItems) && (
              <section>
                <h4 className={sectionTitle}>Internet</h4>
                <FieldList items={connectivityItems} />
              </section>
            )}

            {riskFactors && anyFilled(riskItems) && (
              <section>
                <h4 className={sectionTitle}>Risks</h4>
                <FieldList items={riskItems} />
              </section>
            )}

            {zoning && (anyFilled(zoningItems) || visibleOverlays.length > 0) && (
              <section>
                <h4 className={sectionTitle}>Zoning and planning</h4>
                <FieldList items={zoningItems} />
                {visibleOverlays.length > 0 && (
                  <ul className="mt-3 space-y-2">
                    {visibleOverlays.map((overlay, idx) => (
                      <li key={`overlay-${idx}`} className="flex items-start gap-2 text-sm text-zinc-700 dark:text-zinc-300">
                        {hasValue(overlay.code) && <Badge tone="brand">{String(overlay.code)}</Badge>}
                        <span>{hasValue(overlay.summary) ? String(overlay.summary) : "Overlay applies"}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {demographics && anyFilled(demographicItems) && (
              <section>
                <h4 className={sectionTitle}>Local area</h4>
                <FieldList items={demographicItems} />
              </section>
            )}

            {data?.narrative && (
              <NarrativeSection narrative={data.narrative} />
            )}

            {data?.demographic_trend_analysis && (
              <TrendAnalysisSection analysis={data.demographic_trend_analysis} />
            )}

            {data?.infrastructure && data.infrastructure.length > 0 && (
              <InfrastructureList infrastructure={data.infrastructure} />
            )}

            {data?.roi_scenarios && (
              <RoiScenariosSection roiScenarios={data.roi_scenarios} />
            )}

        </div>

          <details className="group mt-6 mb-3 rounded-lg bg-surface-muted px-3 py-2 text-xs text-muted">
            <summary className="cursor-pointer list-none">
              General information only, not financial, legal or investment advice.{" "}
              <span className="underline underline-offset-2 group-open:hidden">Details</span>
            </summary>
            <p className="mt-2 leading-relaxed">
              OZ Property Report aggregates data from publicly available sources and does not
              guarantee its accuracy, completeness, or timeliness. This report does not
              constitute financial, legal, or investment advice. Always seek independent
              professional advice before making investment decisions. OZ Property Report
              accepts no liability for decisions made based on this information.
            </p>
          </details>

          {/* ── Download actions — always visible once data is loaded ─── */}
          <div className="space-y-3 rounded-xl border border-line p-3">

            {/* Credit balance badge — shown to signed-in users */}
            {isSignedIn && wallet && (
              <CreditBadge wallet={wallet} />
            )}

            {!isSignedIn && (
              <>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  Sign in to download full reports using your daily free credits.
                </p>
                <p className="text-xs text-muted">
                  Free lite downloads today: {liteDownloadsUsedToday} of 3
                </p>
                <Button
                  variant="outline"
                  block
                  onClick={handleLiteDownload}
                  disabled={anonLiteLimitReached || !data?.report_status || isProcessing}
                >
                  Download lite report
                </Button>
                {liteDownloadError && (
                  <p className="text-xs text-red-600 dark:text-red-400">{liteDownloadError}</p>
                )}
                {(!data?.report_status || isProcessing) && (
                  <p className="text-xs text-muted">
                    {isProcessing ? "The lite report will be ready once processing finishes." : "Request a report above to enable the lite download."}
                  </p>
                )}
              </>
            )}

            {isSignedIn ? (
              <Button
                id="download-full-report-btn"
                block
                onClick={handleFullDownloadClick}
                disabled={reportsUnavailable}
                loading={downloadLoading}
              >
                {downloadLoading ? "Downloading…" : "Download full report (1 credit)"}
              </Button>
            ) : (
              <SignInButton mode="modal">
                <Button block>Sign in to download full report</Button>
              </SignInButton>
            )}

            {downloadError && (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/50">
                <p className="text-xs text-red-700 dark:text-red-300">{downloadError}</p>
                {downloadError.toLowerCase().includes("credit") && (
                  <a
                    href="/pricing"
                    className="mt-1 inline-block text-xs font-medium text-red-600 underline hover:text-red-500 dark:text-red-400"
                  >
                    View credit options
                  </a>
                )}
              </div>
            )}

            {reportsUnavailable && isSignedIn && (
              <p className="text-xs text-muted">
                The full report can be downloaded once the property data is ready.
              </p>
            )}
          </div>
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
      className={`fixed right-0 top-0 z-40 h-full w-full max-w-md transform overflow-y-auto border-l border-line bg-surface pb-10 shadow-xl transition-transform duration-300 ${
        isOpen ? "translate-x-0" : "translate-x-full"
      }`}
      role="dialog"
      aria-labelledby="property-panel-title"
      aria-hidden={!isOpen}
      inert={!isOpen}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !showDuplicateModal) onClose?.();
      }}
    >
      <div className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-line bg-surface/95 px-4 py-3 backdrop-blur">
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
      {content}
    </div>
  );
}
