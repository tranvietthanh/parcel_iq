import type { Metadata } from "next";
import { Inter } from "next/font/google";
import Link from "next/link";
import { ClerkProvider } from "@clerk/nextjs";
import { AfterSignInClaimEffect } from "@/components/auth/AfterSignInClaimEffect";
import "./globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "OZ Property Report — Property Intelligence for Investors",
  description:
    "Aggregated property data, risk analysis, and investment insights for Australian real estate.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <ClerkProvider
      publishableKey={process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY}
      signInUrl="/sign-in"
      signUpUrl="/sign-up"
      signInFallbackRedirectUrl="/"
      signUpFallbackRedirectUrl="/"
    >
      <html lang="en">
        <body className={`${inter.variable} font-sans antialiased`}>
          <AfterSignInClaimEffect />
          {children}
          {/* One line, always 32px tall: the map layout reserves exactly this height. */}
          <footer className="fixed bottom-0 left-0 right-0 z-50 flex h-8 items-center justify-center gap-1 overflow-hidden whitespace-nowrap border-t border-zinc-200/70 bg-white/90 px-4 text-xs text-zinc-500 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/90 dark:text-zinc-400">
            <span className="truncate">
              General information only, not financial, legal or investment advice.
            </span>
            <span className="mx-1 shrink-0" aria-hidden="true">·</span>
            <Link href="/terms-of-service" className="shrink-0 underline underline-offset-2 hover:text-zinc-900 dark:hover:text-white transition-colors">Terms</Link>
            <span className="mx-1 shrink-0" aria-hidden="true">·</span>
            <Link href="/privacy-policy" className="shrink-0 underline underline-offset-2 hover:text-zinc-900 dark:hover:text-white transition-colors">Privacy</Link>
          </footer>
        </body>
      </html>
    </ClerkProvider>
  );
}
