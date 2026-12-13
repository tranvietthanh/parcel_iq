"use client";

import { SignInButton, useAuth } from "@clerk/nextjs";
import Button from "@/components/ui/Button";
import { LockIcon } from "@/components/ui/icons";

/**
 * Shown to guests in place of the sections the API only returns to
 * signed-in users. Signing in is free, so the call to action says so.
 */
export default function LockedInsights() {
  const { isSignedIn, isLoaded } = useAuth();
  if (!isLoaded || isSignedIn) return null;

  return (
    <section
      aria-labelledby="locked-insights-heading"
      className="relative overflow-hidden rounded-xl border border-line"
    >
      <div className="select-none space-y-2 p-4 blur-[3px]" aria-hidden="true">
        <div className="h-3 w-1/3 rounded bg-zinc-200 dark:bg-zinc-700" />
        <div className="h-2.5 w-11/12 rounded bg-zinc-200 dark:bg-zinc-700" />
        <div className="h-2.5 w-4/5 rounded bg-zinc-200 dark:bg-zinc-700" />
        <div className="h-2.5 w-2/3 rounded bg-zinc-200 dark:bg-zinc-700" />
        <div className="mt-4 grid grid-cols-3 gap-2">
          <div className="h-10 rounded bg-zinc-100 dark:bg-zinc-800" />
          <div className="h-10 rounded bg-zinc-100 dark:bg-zinc-800" />
          <div className="h-10 rounded bg-zinc-100 dark:bg-zinc-800" />
        </div>
      </div>
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-surface/85 p-4 text-center">
        <span className="rounded-full bg-brand-soft p-2 text-brand-ink">
          <LockIcon className="h-4 w-4" />
        </span>
        <h3 id="locked-insights-heading" className="text-sm font-semibold text-zinc-900 dark:text-white">
          Sign in free to see the AI summary, trends and investment scenarios
        </h3>
        <SignInButton mode="modal">
          <Button size="sm">Sign in free</Button>
        </SignInButton>
      </div>
    </section>
  );
}
