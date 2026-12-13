"use client";

import {
  SignedIn,
  SignedOut,
  SignInButton,
  UserButton,
  useAuth,
} from "@clerk/nextjs";
import Link from "next/link";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useApiClient } from "@/lib/api";
import Button from "@/components/ui/Button";

type AuthGuardProps = {
  children: ReactNode;
  fallback?: ReactNode;
};

/**
 * Wraps content that requires authentication.
 * Shows sign-in prompt when user is not authenticated.
 */
export default function AuthGuard({ children, fallback }: AuthGuardProps) {
  return (
    <>
      <SignedIn>{children}</SignedIn>
      <SignedOut>
        {fallback ?? (
          <div className="flex flex-col items-center justify-center gap-4 py-12">
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Sign in to access this content
            </p>
            <SignInButton mode="modal">
              <Button>Sign in</Button>
            </SignInButton>
          </div>
        )}
      </SignedOut>
    </>
  );
}

type WalletSummary = {
  daily_remaining: number;
  purchased_balance: number;
  total_spendable: number;
};

const pill =
  "flex items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-surface px-3 py-1.5 text-sm font-medium text-zinc-700 shadow-sm transition hover:bg-surface-muted dark:text-zinc-200";

function CreditIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className={className} aria-hidden="true">
      <path d="M8.75 11.25a.75.75 0 0 0-1.5 0v.5h-.5a.75.75 0 0 0 0 1.5h.5v.5a.75.75 0 0 0 1.5 0v-.5h.5a.75.75 0 0 0 0-1.5h-.5v-.5Z" />
      <path
        fillRule="evenodd"
        d="M1 4.75C1 3.784 1.784 3 2.75 3h10.5c.966 0 1.75.784 1.75 1.75v6.5A1.75 1.75 0 0 1 13.25 13H2.75A1.75 1.75 0 0 1 1 11.25v-6.5Zm1.75-.25a.25.25 0 0 0-.25.25v6.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25v-6.5a.25.25 0 0 0-.25-.25H2.75Z"
        clipRule="evenodd"
      />
    </svg>
  );
}

function HomeIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-4 w-4" aria-hidden="true">
      <path d="M8.5 1.6a.75.75 0 0 0-1 0l-6 5.25A.75.75 0 0 0 2 8.15V13.5c0 .69.56 1.25 1.25 1.25h2.5a.75.75 0 0 0 .75-.75v-3h3v3c0 .41.34.75.75.75h2.5c.69 0 1.25-.56 1.25-1.25V8.15a.75.75 0 0 0 .5-1.3l-6-5.25Z" />
    </svg>
  );
}

function NavLinks({ className = "" }: { className?: string }) {
  const { isSignedIn } = useAuth();
  const api = useApiClient();
  const [credits, setCredits] = useState<number | null>(null);

  useEffect(() => {
    if (!isSignedIn) return;
    let cancelled = false;
    api
      .get<WalletSummary>("/api/credits/me")
      .then((w) => {
        if (!cancelled) setCredits(w.total_spendable);
      })
      .catch(() => {
        // non-fatal — badge just won't show a number
      });
    return () => {
      cancelled = true;
    };
  }, [isSignedIn, api]);

  return (
    <div className={`items-center gap-1 ${className}`}>
      <Link href="/my-properties" className={pill}>
        My Properties
      </Link>
      <Link
        href="/pricing"
        className="flex items-center gap-1.5 whitespace-nowrap rounded-full border border-brand/20 bg-brand-soft px-3 py-1.5 text-sm font-medium text-brand-ink shadow-sm transition hover:border-brand/40"
      >
        <CreditIcon />
        {credits !== null ? (
          <span>
            {credits} credit{credits !== 1 ? "s" : ""}
          </span>
        ) : (
          <span>Credits</span>
        )}
      </Link>
    </div>
  );
}

/**
 * Account controls for the top bars.
 * Signed in: My Properties and the credit balance (from md up, unless
 * compact), and the account menu, which also links to both on phones.
 * Signed out: Pricing (from md up) and Sign in.
 */
export function UserAvatar({
  compact = false,
  showSignIn = true,
}: {
  compact?: boolean;
  /** Leave out Sign in where the page already offers it. */
  showSignIn?: boolean;
}) {
  const wide = compact ? "hidden" : "hidden md:flex";
  return (
    <div className="flex items-center gap-2">
      <SignedIn>
        <NavLinks className={wide} />
        <UserButton userProfileUrl="/profile" userProfileMode="navigation" afterSignOutUrl="/">
          <UserButton.MenuItems>
            <UserButton.Link label="My Properties" labelIcon={<HomeIcon />} href="/my-properties" />
            <UserButton.Link label="Credits and pricing" labelIcon={<CreditIcon className="h-4 w-4" />} href="/pricing" />
          </UserButton.MenuItems>
        </UserButton>
      </SignedIn>
      <SignedOut>
        <Link href="/pricing" className={`${pill} ${wide}`}>
          Pricing
        </Link>
        {showSignIn && (
        <SignInButton mode="modal">
          <button type="button" className={pill}>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-3.5 w-3.5" aria-hidden="true">
              <path d="M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM12.735 14c.618 0 1.093-.561.872-1.139a6.002 6.002 0 0 0-11.215 0c-.22.578.254 1.139.872 1.139h9.47Z" />
            </svg>
            Sign in
          </button>
        </SignInButton>
        )}
      </SignedOut>
    </div>
  );
}
