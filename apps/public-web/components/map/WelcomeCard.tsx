"use client";

import { useCallback, useSyncExternalStore } from "react";
import Link from "next/link";
import Button from "@/components/ui/Button";
import { CloseIcon } from "@/components/ui/icons";

export const WELCOME_DISMISSED_KEY = "ozpr_welcome_dismissed";

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function isDismissed() {
  try {
    return window.localStorage.getItem(WELCOME_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * A short first-visit note on the map: what you can look up and what is free.
 * Hidden on the server and until the browser says it hasn't been dismissed,
 * so it never flashes for returning visitors.
 */
export default function WelcomeCard({ hidden = false }: { hidden?: boolean }) {
  const dismissed = useSyncExternalStore(subscribe, isDismissed, () => true);

  const dismiss = useCallback(() => {
    try {
      window.localStorage.setItem(WELCOME_DISMISSED_KEY, "1");
    } catch {
      // Private mode: the card just comes back next visit.
    }
    listeners.forEach((l) => l());
  }, []);

  if (dismissed || hidden) return null;

  return (
    <section
      aria-labelledby="welcome-title"
      className="absolute bottom-24 left-4 right-4 z-20 rounded-2xl border border-line bg-surface/95 p-4 shadow-lg backdrop-blur sm:right-auto sm:w-80"
    >
      <button
        type="button"
        onClick={dismiss}
        aria-label="Close welcome"
        className="absolute right-2 top-2 rounded-lg p-1.5 text-muted hover:bg-surface-muted"
      >
        <CloseIcon className="h-4 w-4" />
      </button>
      <h2 id="welcome-title" className="pr-6 text-sm font-semibold text-zinc-900 dark:text-white">
        Check any property in seconds
      </h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">
        Search an address or tap a pin to see schools, zoning, flood and bushfire risk, and the internet type.
      </p>
      <ul className="mt-3 space-y-1.5 text-xs text-zinc-600 dark:text-zinc-300">
        <li>
          <span className="font-medium text-zinc-900 dark:text-white">Free:</span> view reports and download 3 lite PDFs a day.
        </li>
        <li>
          <span className="font-medium text-zinc-900 dark:text-white">Free account:</span> the AI summary, trends and full PDFs with daily credits.
        </li>
      </ul>
      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" onClick={dismiss}>
          Got it
        </Button>
        <Link href="/pricing" className="rounded-lg px-2 py-1.5 text-xs font-medium text-brand hover:underline">
          See what&apos;s included
        </Link>
      </div>
    </section>
  );
}
