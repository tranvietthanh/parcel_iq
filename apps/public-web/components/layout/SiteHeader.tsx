import Link from "next/link";
import BrandMark from "@/components/layout/BrandMark";
import { UserAvatar } from "@/components/auth/AuthGuard";

/** Top bar for the pages outside the map: logo, a way back to the map, account. */
export default function SiteHeader({ showSignIn = true }: { showSignIn?: boolean }) {
  return (
    <header className="sticky top-0 z-40 border-b border-line bg-surface/90 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-5xl items-center gap-3 px-4">
        <BrandMark />
        <nav aria-label="Main" className="ml-auto flex items-center gap-2">
          <Link
            href="/"
            className="hidden rounded-full px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-surface-muted sm:inline-flex dark:text-zinc-200"
          >
            Map
          </Link>
          <UserAvatar showSignIn={showSignIn} />
        </nav>
      </div>
    </header>
  );
}
