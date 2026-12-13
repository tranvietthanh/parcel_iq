"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { useApiClient } from "@/lib/api";

export type WalletSummary = {
  daily_remaining: number;
  daily_grant?: number;
  purchased_balance: number;
  total_spendable: number;
};

export type PrecheckResult = {
  is_duplicate_download: boolean;
  previous_download_at: string | null;
  spendable_credits: number;
};

export const ANON_LITE_DAILY_LIMIT = 3;

type Options = {
  propertyId: string | null;
  /** The report exists and is not being rebuilt, so PDFs can be made. */
  reportReady: boolean;
  /** Takes the current Turnstile token for one request. */
  consumeTurnstileToken: () => string | null;
};

function filenameFrom(header: string | null): string | null {
  if (!header) return null;
  const match = /filename="?([^";]+)"?/i.exec(header);
  return match?.[1] ?? null;
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function anonStorageKey() {
  const todayAu = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(
    new Date(),
  );
  return `anon_lite_downloads_${todayAu}`;
}

function readAnonIds(): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(anonStorageKey()) ?? "[]");
    return Array.isArray(ids) ? Array.from(new Set(ids.map(String))) : [];
  } catch {
    return [];
  }
}

/**
 * Everything the download buttons need: the credit wallet, the guest lite
 * quota, the lite PDF, and the full PDF with its duplicate-download check.
 * Shared by the map panel and the SEO property page.
 */
export function useReportDownload({ propertyId, reportReady, consumeTurnstileToken }: Options) {
  const api = useApiClient();
  const { isSignedIn, getToken } = useAuth();

  const [wallet, setWallet] = useState<WalletSummary | null>(null);
  const [liteUsedToday, setLiteUsedToday] = useState(0);
  const [liteLimitReached, setLiteLimitReached] = useState(false);
  const [liteLoading, setLiteLoading] = useState(false);
  const [liteError, setLiteError] = useState<string | null>(null);
  const [fullLoading, setFullLoading] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);
  const [duplicate, setDuplicate] = useState<PrecheckResult | null>(null);

  // Clear messages from the previous property.
  useEffect(() => {
    setLiteError(null);
    setFullError(null);
    setDuplicate(null);
  }, [propertyId]);

  useEffect(() => {
    if (!propertyId || isSignedIn || typeof window === "undefined") {
      setLiteLimitReached(false);
      return;
    }
    const ids = readAnonIds();
    setLiteUsedToday(ids.length);
    setLiteLimitReached(ids.length >= ANON_LITE_DAILY_LIMIT && !ids.includes(propertyId));
  }, [propertyId, isSignedIn]);

  const refreshWallet = useCallback(async () => {
    if (!isSignedIn) return;
    try {
      setWallet(await api.get<WalletSummary>("/api/credits/me"));
    } catch {
      // Non-fatal: the balance just isn't shown.
    }
  }, [isSignedIn, api]);

  useEffect(() => {
    refreshWallet();
  }, [refreshWallet]);

  const downloadLite = useCallback(async () => {
    if (!propertyId || isSignedIn || liteLimitReached || !reportReady) return;
    setLiteError(null);
    setLiteLoading(true);
    try {
      const token = consumeTurnstileToken();
      const response = await fetch(`/api/properties/${propertyId}/lite-report/pdf`, {
        method: "GET",
        headers: {
          Accept: "application/pdf",
          ...(token ? { "X-Turnstile-Token": token } : {}),
        },
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        setLiteError(err.detail ?? "We couldn't make the lite report. Please try again.");
        return;
      }
      saveBlob(
        await response.blob(),
        filenameFrom(response.headers.get("content-disposition")) ??
          `property-lite-${propertyId}.pdf`,
      );
      const ids = readAnonIds();
      if (!ids.includes(propertyId)) ids.push(propertyId);
      localStorage.setItem(anonStorageKey(), JSON.stringify(ids));
      setLiteUsedToday(ids.length);
      setLiteLimitReached(ids.length >= ANON_LITE_DAILY_LIMIT);
    } catch {
      setLiteError("Something went wrong. Please try again.");
    } finally {
      setLiteLoading(false);
    }
  }, [propertyId, isSignedIn, liteLimitReached, reportReady, consumeTurnstileToken]);

  const runFullDownload = useCallback(async () => {
    if (!propertyId || !isSignedIn || !reportReady) return;
    setFullLoading(true);
    setFullError(null);
    try {
      const token = await getToken();
      const response = await fetch(`/api/properties/${propertyId}/full/pdf`, {
        method: "POST",
        headers: {
          Accept: "application/pdf",
          // One key per attempt: retries of this download are charged at most once.
          "Idempotency-Key": crypto.randomUUID(),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (response.status === 403) {
        const err = await response.json().catch(() => ({}));
        setFullError(err.detail ?? "Not enough credits. Check your balance and try again.");
        return;
      }
      if (!response.ok) {
        setFullError("Download failed. Please try again.");
        return;
      }
      saveBlob(
        await response.blob(),
        filenameFrom(response.headers.get("content-disposition")) ??
          `property-full-${propertyId}.pdf`,
      );
      await refreshWallet();
    } catch (error) {
      console.error("Failed to download full report:", error);
      setFullError("Something went wrong. Please try again.");
    } finally {
      setFullLoading(false);
      setDuplicate(null);
    }
  }, [propertyId, isSignedIn, reportReady, getToken, refreshWallet]);

  /** Checks for an earlier download first, so a repeat costs a credit only on purpose. */
  const downloadFull = useCallback(async () => {
    if (!propertyId || !isSignedIn || !reportReady) return;
    setFullError(null);
    try {
      const precheck = await api.get<PrecheckResult>(`/api/properties/${propertyId}/full/precheck`);
      if (precheck?.is_duplicate_download) {
        setDuplicate(precheck);
        return;
      }
    } catch {
      // The check is a courtesy; go ahead without it.
    }
    await runFullDownload();
  }, [propertyId, isSignedIn, reportReady, api, runFullDownload]);

  const cancelDuplicate = useCallback(() => setDuplicate(null), []);

  return {
    isSignedIn: Boolean(isSignedIn),
    wallet,
    lite: {
      usedToday: liteUsedToday,
      limit: ANON_LITE_DAILY_LIMIT,
      limitReached: liteLimitReached,
      loading: liteLoading,
      error: liteError,
      download: downloadLite,
    },
    full: {
      loading: fullLoading,
      error: fullError,
      download: downloadFull,
      duplicate,
      confirmDuplicate: runFullDownload,
      cancelDuplicate,
    },
  };
}
