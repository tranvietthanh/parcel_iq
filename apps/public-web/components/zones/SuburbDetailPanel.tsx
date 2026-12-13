import Link from "next/link";
import { auth } from "@clerk/nextjs/server";
import { serverApiRequest } from "@/lib/api-server";
import { formatCurrency, formatNumber } from "@/lib/format";
import type { ZoneSummary } from "@/types";
import Badge from "@/components/ui/Badge";

type SuburbDetailPanelProps = {
  zoneId: string;
  zoneName: string;
  state: string;
};

export default async function SuburbDetailPanel({
  zoneId,
  zoneName,
  state,
}: SuburbDetailPanelProps) {
  let summary: ZoneSummary | null = null;
  let error: string | null = null;

  try {
    const { getToken } = await auth();
    summary = await serverApiRequest<ZoneSummary>(
      `/api/zones/${zoneId}/summary`,
      getToken,
    );
  } catch (err) {
    console.error("Error fetching zone summary:", err);
    error = "Unable to load suburb statistics at this time.";
  }

  if (error || !summary) {
    return (
      <div className="p-6">
        <h1 className="mb-3 text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
          {zoneName}, {state.toUpperCase()}
        </h1>
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300">
          {error || "Data is currently unavailable."}
        </p>
      </div>
    );
  }

  const { census_stats: c, nearby_schools } = summary;

  // Only the figures the census actually has; empty ones are left out.
  const money = (v: number | null, unit: string) => (v ? `${formatCurrency(v)}/${unit}` : null);
  const pct = (v: number | null) => (v ? `${v}%` : null);
  const dec = (v: number | null) => (v ? v.toFixed(1) : null);
  const keyStats: Stat[] = c
    ? [
        { label: "Population", value: c.population ? formatNumber(c.population) : null },
        { label: "Median age", value: c.median_age ? `${c.median_age} yrs` : null },
        { label: "Median rent", value: money(c.median_weekly_rent, "wk") },
        { label: "Mortgage repayment", value: money(c.median_monthly_mortgage, "mo") },
        { label: "Household income", value: money(c.median_weekly_household_income, "wk") },
        { label: "Renting", value: pct(c.renting_pct) },
      ].filter(hasValue)
    : [];
  const moreStats: Stat[] = c
    ? [
        { label: "Family income", value: money(c.median_total_family_income, "wk") },
        { label: "Personal income", value: money(c.median_total_personal_income, "wk") },
        { label: "Household size", value: dec(c.average_household_size) },
        { label: "People per bedroom", value: dec(c.average_persons_per_bedroom) },
        { label: "Born in Australia", value: pct(c.born_in_australia_pct) },
        { label: "Born overseas", value: pct(c.born_overseas_pct) },
        { label: "English only at home", value: pct(c.language_english_only_pct) },
        { label: "Indigenous", value: pct(c.indigenous_pct) },
        { label: "Male", value: c.male_count ? formatNumber(c.male_count) : null },
        { label: "Female", value: c.female_count ? formatNumber(c.female_count) : null },
      ].filter(hasValue)
    : [];

  return (
    <div className="flex min-h-full flex-col gap-6 bg-surface p-6 text-zinc-800 dark:text-zinc-200">
      <header>
        <div className="mb-2 flex items-center gap-2">
          <Badge tone="brand">Suburb</Badge>
          <Badge>{state.toUpperCase()}</Badge>
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">{zoneName}</h1>
      </header>

      {c && (keyStats.length > 0 || moreStats.length > 0) && (
        <section aria-labelledby="suburb-people" className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 id="suburb-people" className="text-sm font-semibold text-zinc-900 dark:text-white">
              Who lives here
            </h2>
            <span className="text-xs text-muted">ABS Census 2021</span>
          </div>

          {keyStats.length > 0 && <StatGrid stats={keyStats} />}

          {moreStats.length > 0 && (
            <details className="group rounded-xl border border-line">
              <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-sm font-medium text-zinc-900 dark:text-white">
                More census figures
                <span aria-hidden="true" className="text-muted transition-transform group-open:rotate-45">+</span>
              </summary>
              <div className="px-4 pb-4">
                <StatGrid stats={moreStats} />
              </div>
            </details>
          )}

          <Bars title="Age" items={c.age_distribution} />
          <Bars title="Weekly household income" items={c.income_distribution} />
          <Bars title="Work" items={c.labour_force_distribution} />
          <Bars title="Top birthplaces" items={c.top_birth_countries} limit={5} />
        </section>
      )}

      <section aria-labelledby="suburb-schools" className="flex flex-col gap-3">
        <h2 id="suburb-schools" className="text-sm font-semibold text-zinc-900 dark:text-white">
          Schools nearby
        </h2>
        {nearby_schools.length === 0 ? (
          <p className="text-sm text-muted">No schools found within 5 km.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {nearby_schools.map((school, idx) => (
              <li
                key={`${school.name}-${idx}`}
                className="flex flex-col gap-1.5 rounded-xl border border-line bg-surface p-3 transition-colors hover:border-brand/40"
              >
                <div className="flex items-start justify-between gap-2">
                  <h3 className="line-clamp-1 text-sm font-semibold leading-snug text-zinc-900 dark:text-white">
                    {school.catchment_slug && school.catchment_state ? (
                      <Link
                        href={`/school/${school.catchment_state.toLowerCase()}/${school.catchment_slug}`}
                        className="hover:text-brand hover:underline"
                      >
                        {school.name}
                      </Link>
                    ) : (
                      school.name
                    )}
                  </h3>
                  {school.distance_km !== null && (
                    <span className="shrink-0 text-xs text-muted">{school.distance_km} km</span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                  {school.school_type && <Badge>{school.school_type}</Badge>}
                  {school.sector && <Badge tone="brand">{school.sector}</Badge>}
                  {school.enrolments ? <span>{formatNumber(school.enrolments)} students</span> : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

type Stat = { label: string; value: string | null };

function hasValue(s: Stat): s is Stat & { value: string } {
  return Boolean(s.value);
}

function StatGrid({ stats }: { stats: Stat[] }) {
  return (
    <dl className="grid grid-cols-2 gap-2">
      {stats.map((s) => (
        <div key={s.label} className="rounded-xl bg-surface-muted px-3 py-2.5">
          <dt className="text-xs text-muted">{s.label}</dt>
          <dd className="mt-0.5 text-base font-semibold text-zinc-900 dark:text-white">{s.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Bars({
  title,
  items,
  limit = 6,
}: {
  title: string;
  items: Array<{ label: string; count: number }>;
  limit?: number;
}) {
  const shown = items.filter((i) => i.count > 0).slice(0, limit);
  if (shown.length === 0) return null;
  const max = Math.max(...shown.map((i) => i.count), 1);
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-muted">{title}</h3>
      <ul className="flex flex-col gap-1.5">
        {shown.map((item) => (
          <li key={item.label} className="text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-zinc-700 dark:text-zinc-300">{item.label}</span>
              <span className="shrink-0 tabular-nums text-muted">{formatNumber(item.count)}</span>
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-muted">
              <div
                className="h-full rounded-full bg-brand/70"
                style={{ width: `${Math.max((item.count / max) * 100, 4)}%` }}
              />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
