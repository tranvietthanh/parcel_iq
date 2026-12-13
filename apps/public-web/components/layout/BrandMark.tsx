import Link from "next/link";

/** The OZ Property Report logo and name, linking home. */
export default function BrandMark({
  compactOnMobile = false,
  className = "",
}: {
  /** Show just the icon below the sm breakpoint. */
  compactOnMobile?: boolean;
  className?: string;
}) {
  return (
    <Link
      href="/"
      aria-label="OZ Property Report home"
      className={`flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight text-zinc-900 dark:text-white ${className}`}
    >
      <svg className="h-6 w-6 shrink-0" viewBox="0 0 64 64" aria-hidden="true">
        <rect width="64" height="64" rx="14" fill="#2447f5" />
        <path d="M32 13c-9.4 0-17 7.4-17 16.6C15 41.8 32 53 32 53s17-11.2 17-23.4C49 20.4 41.4 13 32 13z" fill="#fff" />
        <path d="M24 31.5 32 25l8 6.5V39H24z" fill="#2447f5" />
      </svg>
      <span className={compactOnMobile ? "hidden sm:inline" : undefined}>
        OZ <span className="font-normal text-muted">Property Report</span>
      </span>
    </Link>
  );
}
