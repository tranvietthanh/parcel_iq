"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAuth, SignInButton } from "@clerk/nextjs";
import { useApiClient } from "@/lib/api";
import { CheckIcon } from "@/components/ui/icons";
import Badge, { type BadgeTone } from "@/components/ui/Badge";
import Button from "@/components/ui/Button";
import Spinner from "@/components/ui/Spinner";
import { Turnstile, type TurnstileInstance } from "@marsidev/react-turnstile";

type RequestedItem = {
  property_id: string;
  address: string;
  state: string;
  report_id: string;
  report_status: string;
  requested_at: string | null;
  ready_at: string | null;
  has_downloaded_before: boolean;
  slug: string | null;
};

type Pagination = {
  page: number;
  page_size: number;
  total_count: number;
  total_pages: number;
};

type RequestedResponse = {
  items: RequestedItem[];
  pagination: Pagination;
};

type SavedProperty = {
  id: string;
  address: string;
  state: string;
  slug: string | null;
};

const STATUS_CONFIG: Record<string, { label: string; tone: BadgeTone }> = {
  READY: { label: "Ready", tone: "success" },
  PROCESSING: { label: "Processing", tone: "brand" },
  QUEUING: { label: "Queued", tone: "warning" },
  FAILED: { label: "Failed", tone: "danger" },
};

function StatusBadge({ status }: { status: string }) {
  const config = STATUS_CONFIG[status] ?? { label: status, tone: "neutral" as const };
  const isInProgress = status === "PROCESSING" || status === "QUEUING";
  return (
    <Badge tone={config.tone}>
      {isInProgress && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" aria-hidden="true" />}
      {config.label}
    </Badge>
  );
}

function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="rounded-2xl border border-dashed border-line px-6 py-14 text-center">
      <p className="font-medium text-zinc-900 dark:text-white">{title}</p>
      {hint && <p className="mt-1 text-sm text-muted">{hint}</p>}
      <Link
        href="/"
        className="mt-5 inline-flex rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-brand-hover"
      >
        Search properties
      </Link>
    </div>
  );
}

function Loading() {
  return (
    <div className="flex items-center justify-center py-16">
      <Spinner />
    </div>
  );
}

const viewLink =
  "inline-flex items-center rounded-lg px-2.5 py-1.5 text-sm font-medium text-brand hover:bg-brand-soft";

function RequestedTab() {
  const api = useApiClient();
  const [data, setData] = useState<RequestedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<{ propertyId: string; message: string } | null>(null);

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

  const load = useCallback(async (p: number, silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api.get<RequestedResponse>(
        `/api/properties/my/requested?page=${p}&page_size=20`
      );
      setData(res);
    } catch (err) {
      console.error("Failed to load requested properties", err);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    load(page);
  }, [load, page]);

  // Background polling when any item is in QUEUING or PROCESSING state
  useEffect(() => {
    if (!data) return;
    const hasInFlight = data.items.some(
      (item) => item.report_status === "QUEUING" || item.report_status === "PROCESSING"
    );
    if (!hasInFlight) return;

    const interval = setInterval(() => {
      load(page, true);
    }, 6000);

    return () => clearInterval(interval);
  }, [data, load, page]);

  const handleRetry = async (propertyId: string) => {
    if (retryingId) return;
    setRetryingId(propertyId);
    setRetryError(null);

    // Optimistically mark this item as QUEUING
    setData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        items: prev.items.map((item) =>
          item.property_id === propertyId
            ? { ...item, report_status: "QUEUING" }
            : item
        ),
      };
    });

    try {
      const token = consumeTurnstileToken();
      await api.post(
        `/api/properties/${propertyId}/request-scrape`,
        {},
        token ? { "X-Turnstile-Token": token } : undefined
      );
      // Refresh list to sync with server
      await load(page, true);
    } catch (err: unknown) {
      console.error("Failed to retry property report", err);
      const message = err instanceof Error ? err.message : "Failed to retry. Please try again.";
      setRetryError({ propertyId, message });
      // Revert back to FAILED on error
      setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          items: prev.items.map((item) =>
            item.property_id === propertyId
              ? { ...item, report_status: "FAILED" }
              : item
          ),
        };
      });
    } finally {
      setRetryingId(null);
    }
  };

  if (loading) return <Loading />;

  if (!data || data.items.length === 0) {
    return (
      <EmptyState
        title="No reports requested yet"
        hint="Search for a property and request a report. It shows up here, and we email you when it's ready."
      />
    );
  }

  return (
    <div>
      <div className="overflow-hidden rounded-2xl border border-line bg-surface">
        <div
          aria-hidden="true"
          className="hidden grid-cols-[minmax(0,1fr)_9rem_8rem_7rem] gap-4 border-b border-line bg-surface-muted px-4 py-2.5 text-xs font-medium text-muted md:grid"
        >
          <span>Property</span>
          <span>Status</span>
          <span>Requested</span>
          <span className="text-right">Action</span>
        </div>
        <ul className="divide-y divide-line">
          {data.items.map((item) => {
            const inFlight = item.report_status === "QUEUING" || item.report_status === "PROCESSING";
            return (
              <li
                key={item.report_id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 py-3.5 transition-colors hover:bg-surface-muted/60 md:grid-cols-[minmax(0,1fr)_9rem_8rem_7rem]"
              >
                <div className="col-span-2 min-w-0 md:col-span-1">
                  <p className="font-medium leading-snug text-zinc-900 dark:text-white">{item.address}</p>
                  <p className="text-xs text-muted">
                    {item.state}
                    {item.has_downloaded_before && (
                      <span className="ml-2 inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                        <CheckIcon className="h-3.5 w-3.5" />
                        Downloaded
                      </span>
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 md:block">
                  <StatusBadge status={item.report_status} />
                  {item.report_status === "READY" && item.ready_at && (
                    <p className="text-xs text-muted md:mt-1">
                      Ready {new Date(item.ready_at).toLocaleDateString("en-AU")}
                    </p>
                  )}
                  {item.requested_at && (
                    <p className="text-xs text-muted md:hidden">
                      Requested {new Date(item.requested_at).toLocaleDateString("en-AU", { dateStyle: "medium" })}
                    </p>
                  )}
                </div>
                <p className="hidden text-xs text-muted md:block">
                  {item.requested_at
                    ? new Date(item.requested_at).toLocaleDateString("en-AU", { dateStyle: "medium" })
                    : "—"}
                </p>
                <div className="flex flex-col items-end justify-self-end">
                  {item.report_status === "READY" && item.slug && (
                    <Link href={`/property/${item.slug}`} className={viewLink}>
                      View →
                    </Link>
                  )}
                  {item.report_status === "FAILED" && (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleRetry(item.property_id)}
                        loading={retryingId === item.property_id}
                        title="Retry processing for this property"
                      >
                        {retryingId === item.property_id ? <span>Retrying…</span> : <span>Retry</span>}
                      </Button>
                      {retryError?.propertyId === item.property_id && (
                        <p role="alert" className="mt-1 max-w-[12rem] truncate text-xs text-red-600 dark:text-red-400" title={retryError.message}>
                          {retryError.message}
                        </p>
                      )}
                    </>
                  )}
                  {inFlight && <span className="text-xs text-muted">Working on it</span>}
                </div>
              </li>
            );
          })}
        </ul>
      </div>

      {/* Invisible Turnstile widget for verification tokens */}
      <Turnstile
        ref={turnstileRef}
        siteKey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? ""}
        options={{ size: "invisible" }}
        onSuccess={(token) => {
          turnstileTokenRef.current = token;
        }}
        onError={() => {
          turnstileTokenRef.current = null;
        }}
        onExpire={() => {
          turnstileTokenRef.current = null;
        }}
      />

      {/* Pagination */}
      {data.pagination.total_pages > 1 && (
        <div className="mt-4 flex items-center justify-between text-sm text-muted">
          <span>
            {(page - 1) * 20 + 1}–{Math.min(page * 20, data.pagination.total_count)} of{" "}
            {data.pagination.total_count}
          </span>
          <div className="flex gap-2">
            {page > 1 && (
              <button
                onClick={() => setPage((p) => p - 1)}
                className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium hover:bg-surface-muted"
              >
                ← Prev
              </button>
            )}
            {page < data.pagination.total_pages && (
              <button
                onClick={() => setPage((p) => p + 1)}
                className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium hover:bg-surface-muted"
              >
                Next →
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function SavedTab() {
  const api = useApiClient();
  const [saved, setSaved] = useState<SavedProperty[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api.get<SavedProperty[] | { items: SavedProperty[] }>("/api/saved")
      .then((res) => {
        if (Array.isArray(res)) {
          setSaved(res);
        } else if (res && Array.isArray((res as { items?: SavedProperty[] }).items)) {
          setSaved((res as { items: SavedProperty[] }).items);
        } else {
          setSaved([]);
        }
      })
      .catch((err) => {
        console.error("Failed to load saved properties", err);
        setSaved([]);
      })
      .finally(() => setLoading(false));
  }, [api]);

  if (loading) return <Loading />;

  if (!saved || saved.length === 0) {
    return <EmptyState title="No saved properties yet." hint="Save a property from its report to keep it here." />;
  }

  return (
    <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
      {saved.map((p) => (
        <li key={p.id} className="flex items-center justify-between gap-4 px-4 py-3.5 transition-colors hover:bg-surface-muted/60">
          <div className="min-w-0">
            <p className="font-medium leading-snug text-zinc-900 dark:text-white">{p.address}</p>
            <p className="text-xs text-muted">{p.state}</p>
          </div>
          {p.slug && (
            <Link href={`/property/${p.slug}`} className={`${viewLink} shrink-0`}>
              View →
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}

export default function MyPropertiesPage() {
  const { isSignedIn, isLoaded } = useAuth();
  const [activeTab, setActiveTab] = useState<"requested" | "saved">("requested");

  if (!isLoaded) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-8">
        <Loading />
      </main>
    );
  }

  if (!isSignedIn) {
    return (
      <main className="mx-auto max-w-md px-4 py-20 text-center">
        <h1 className="mb-3 text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">My Properties</h1>
        <p className="mb-6 text-muted">Sign in to view your requested and saved properties.</p>
        <SignInButton mode="modal">
          <Button size="lg">Sign In</Button>
        </SignInButton>
      </main>
    );
  }

  const tabClass = (active: boolean) =>
    `rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors ${
      active
        ? "bg-surface text-zinc-900 shadow-sm dark:text-white"
        : "text-muted hover:text-zinc-800 dark:hover:text-zinc-200"
    }`;

  return (
    <main className="mx-auto max-w-4xl px-4 pb-24 pt-8">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <h1 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">My Properties</h1>
        <div className="inline-flex rounded-xl bg-surface-muted p-1" role="group" aria-label="Show">
          <button
            id="tab-requested"
            type="button"
            aria-pressed={activeTab === "requested"}
            onClick={() => setActiveTab("requested")}
            className={tabClass(activeTab === "requested")}
          >
            Requested
          </button>
          <button
            id="tab-saved"
            type="button"
            aria-pressed={activeTab === "saved"}
            onClick={() => setActiveTab("saved")}
            className={tabClass(activeTab === "saved")}
          >
            Saved
          </button>
        </div>
      </div>

      {activeTab === "requested" && <RequestedTab />}
      {activeTab === "saved" && <SavedTab />}
    </main>
  );
}
