"use client";

import { useState } from "react";
import { useAuth, SignInButton } from "@clerk/nextjs";
import Link from "next/link";
import { useApiClient } from "@/lib/api";
import Button from "@/components/ui/Button";
import Spinner from "@/components/ui/Spinner";
import { CheckIcon } from "@/components/ui/icons";

const CREDIT_PURCHASE_ENABLED =
  process.env.NEXT_PUBLIC_CREDIT_PURCHASE_ENABLED === "true";

// Preset credit bundles — $1 AUD per credit
const BUNDLES = [
  { credits: 5, label: "Starter", highlight: false },
  { credits: 10, label: "Popular", highlight: true },
  { credits: 25, label: "Pro", highlight: false },
  { credits: 50, label: "Power", highlight: false },
] as const;

const MIN_CREDITS = 5;

type CheckoutResponse = {
  checkout_url: string;
  order_id: string;
  credits: number;
  total_aud: number;
};

function BuyCreditsSection() {
  const api = useApiClient();
  const [selected, setSelected] = useState<number>(10);
  const [custom, setCustom] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveCredits = custom !== "" ? parseInt(custom, 10) || 0 : selected;
  const isValid = effectiveCredits >= MIN_CREDITS;

  async function handleCheckout() {
    if (!isValid) return;
    setLoading(true);
    setError(null);
    try {
      const { checkout_url } = await api.post<CheckoutResponse>(
        "/api/credits/checkout",
        { credits: effectiveCredits }
      );
      window.location.href = checkout_url;
    } catch (err: unknown) {
      const detail = (err as { detail?: string })?.detail;
      setError(detail ?? "Failed to start checkout. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <p className="mb-3 text-sm font-medium text-zinc-900 dark:text-white">How many credits?</p>
      <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {BUNDLES.map((b) => {
          const active = effectiveCredits === b.credits && custom === "";
          return (
            <button
              key={b.credits}
              type="button"
              id={`bundle-${b.credits}`}
              aria-pressed={active}
              onClick={() => { setSelected(b.credits); setCustom(""); }}
              className={`relative rounded-xl border px-3 py-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                active
                  ? "border-brand bg-brand text-white shadow-sm"
                  : "border-line bg-surface text-zinc-800 hover:border-brand/50 dark:text-zinc-100"
              }`}
            >
              {b.highlight && (
                <span className={`absolute -top-2 left-1/2 -translate-x-1/2 rounded-full px-2 py-px text-[10px] font-semibold ${active ? "bg-white text-brand-ink" : "bg-brand-soft text-brand-ink"}`}>
                  Popular
                </span>
              )}
              <span className="block text-base font-bold">{b.credits}</span>
              <span className={`text-xs ${active ? "text-white/80" : "text-muted"}`}>${b.credits} AUD</span>
            </button>
          );
        })}
      </div>

      <div className="mb-4">
        <label htmlFor="custom-credits" className="mb-1 block text-xs font-medium text-muted">
          Or enter an amount
        </label>
        <div className="flex items-center gap-2">
          <input
            id="custom-credits"
            type="number"
            inputMode="numeric"
            min={MIN_CREDITS}
            step={1}
            placeholder={`Min ${MIN_CREDITS}`}
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            className="w-28 rounded-lg border border-line bg-surface px-3 py-2 text-sm text-zinc-900 placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand dark:text-white"
          />
          <span className="text-sm text-muted">
            credits = ${effectiveCredits >= MIN_CREDITS ? effectiveCredits : "—"} AUD
          </span>
        </div>
      </div>

      {error && (
        <p role="alert" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-400">
          {error}
        </p>
      )}

      <Button
        id="checkout-btn"
        block
        size="lg"
        onClick={handleCheckout}
        disabled={!isValid}
        loading={loading}
      >
        {loading
          ? "Redirecting to checkout…"
          : isValid
          ? `Buy ${effectiveCredits} credit${effectiveCredits !== 1 ? "s" : ""} for $${effectiveCredits} AUD`
          : `Minimum ${MIN_CREDITS} credits`}
      </Button>

      <p className="mt-3 text-xs text-muted">
        Secure checkout with Stripe. Credits are non-refundable.
      </p>
    </div>
  );
}

type Tier = {
  name: string;
  price: string;
  priceNote: string;
  who: string;
  features: string[];
  highlight?: boolean;
};

const TIERS: Tier[] = [
  {
    name: "Guest",
    price: "Free",
    priceNote: "No account needed",
    who: "Checking a property or two",
    features: [
      "Schools, zoning, flood and bushfire risk, internet type",
      "3 lite PDF reports a day",
      "Lite reports hold the raw public data",
    ],
  },
  {
    name: "Free account",
    price: "Free",
    priceNote: "Sign in with email or Google",
    who: "Buyers and renters comparing homes",
    features: [
      "AI summary, area trends and investment scenarios",
      "Free daily credits for full PDF reports",
      "Save properties and track the reports you asked for",
      "An email when a report you asked for is ready",
    ],
    highlight: true,
  },
  {
    name: "Credit top-up",
    price: "$1 AUD",
    priceNote: "per credit, minimum 5",
    who: "Agents and power users",
    features: [
      "More full PDF reports than the daily limit",
      "Purchased credits never expire",
      "Used only after your daily credits run out",
      "Batch downloads for a list of addresses are coming",
    ],
  },
];

const FAQS: { q: string; a: string }[] = [
  {
    q: "What is the difference between the lite and full report?",
    a: "The lite report is the raw data we collect from public sources. The full report adds the AI analysis: a summary, area trends and investment scenarios.",
  },
  {
    q: "How do daily credits work?",
    a: "A free account gets credits every day to download full reports. They reset at midnight AEST and unused ones don't roll over.",
  },
  {
    q: "Does downloading the same report again cost a credit?",
    a: "Yes. Each full PDF download uses 1 credit, including a repeat download of a report you already have.",
  },
  {
    q: "Do purchased credits expire?",
    a: "No. Credits you buy stay in your account until you use them, and they are only used once your daily credits are gone.",
  },
];

function TierCard({ tier }: { tier: Tier }) {
  return (
    <div
      className={`flex flex-col rounded-2xl border bg-surface p-6 shadow-sm ${
        tier.highlight ? "border-brand ring-1 ring-brand" : "border-line"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-zinc-900 dark:text-white">{tier.name}</h2>
        {tier.highlight && (
          <span className="rounded-full bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand-ink">Most people</span>
        )}
      </div>
      <p className="mt-3 text-3xl font-bold tracking-tight text-zinc-900 dark:text-white">{tier.price}</p>
      <p className="text-sm text-muted">{tier.priceNote}</p>
      <p className="mt-4 text-sm font-medium text-zinc-700 dark:text-zinc-200">{tier.who}</p>
      <ul className="mt-3 space-y-2 text-sm text-zinc-700 dark:text-zinc-300">
        {tier.features.map((f) => (
          <li key={f} className="flex items-start gap-2">
            <CheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
            {f}
          </li>
        ))}
      </ul>
    </div>
  );
}

function TopUpPanel() {
  const { isSignedIn, isLoaded } = useAuth();

  if (!CREDIT_PURCHASE_ENABLED) {
    return (
      <div className="rounded-xl bg-surface-muted px-4 py-3 text-sm text-zinc-700 dark:text-zinc-300">
        <span className="font-medium text-zinc-900 dark:text-white">Coming soon.</span> Buying credits is not open yet. Your free daily credits still work as normal.
      </div>
    );
  }
  if (!isLoaded) {
    return (
      <div className="flex justify-center py-6">
        <Spinner />
      </div>
    );
  }
  if (!isSignedIn) {
    return (
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-zinc-700 dark:text-zinc-300">Sign in to buy credits. They go straight into your account.</p>
        <SignInButton mode="modal">
          <Button id="signin-to-buy-btn">Sign in to buy credits</Button>
        </SignInButton>
      </div>
    );
  }
  return <BuyCreditsSection />;
}

export default function CreditsPageClient() {
  return (
    <main className="mx-auto max-w-5xl px-4 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto mb-10 max-w-2xl text-center">
        <h1 className="text-3xl font-bold tracking-tight text-zinc-900 sm:text-4xl dark:text-white">
          Free to look, credits for more reports
        </h1>
        <p className="mt-3 text-muted">
          Every property report is free to view. A free account adds the AI analysis and daily credits for full PDFs. Top up only if you need more.
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        {TIERS.map((t) => (
          <TierCard key={t.name} tier={t} />
        ))}
      </div>

      <section aria-labelledby="topup-title" className="mx-auto mt-10 max-w-2xl rounded-2xl border border-line bg-surface p-6 shadow-sm">
        <h2 id="topup-title" className="text-lg font-semibold text-zinc-900 dark:text-white">
          Top up credits
        </h2>
        <p className="mb-5 mt-1 text-sm text-muted">
          $1 AUD per credit, minimum 5. One credit downloads one full PDF report.
        </p>
        <TopUpPanel />
      </section>

      <section aria-labelledby="faq-title" className="mx-auto mt-12 max-w-2xl">
        <h2 id="faq-title" className="mb-4 text-lg font-semibold text-zinc-900 dark:text-white">
          Questions
        </h2>
        <div className="divide-y divide-line rounded-2xl border border-line bg-surface">
          {FAQS.map((f) => (
            <details key={f.q} className="group px-5 py-4">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-sm font-medium text-zinc-900 dark:text-white">
                {f.q}
                <span aria-hidden="true" className="text-muted transition-transform group-open:rotate-45">+</span>
              </summary>
              <p className="mt-2 text-sm text-zinc-700 dark:text-zinc-300">{f.a}</p>
            </details>
          ))}
        </div>
        <p className="mt-6 text-center text-xs text-muted">
          See the reports you asked for in{" "}
          <Link href="/my-properties" className="underline hover:text-zinc-700 dark:hover:text-zinc-200">
            My Properties
          </Link>
          .
        </p>
      </section>
    </main>
  );
}
