/**
 * Report sections shared by the map panel and the SEO property page.
 *
 * No hooks and no browser APIs, so these render on the server for the SEO
 * page and inside the client panel alike.
 */
import type { ReactNode } from "react";
import Badge from "@/components/ui/Badge";
import { FieldList } from "@/components/ui/Field";
import { SparkleIcon } from "@/components/ui/icons";
import { hasItems, type KeyFact, type PropertyFacts } from "@/lib/propertyFacts";

const sectionTitle = "mb-3 text-sm font-semibold text-zinc-900 dark:text-white";

function Section({
  title,
  headingLevel = 3,
  children,
}: {
  title: string;
  headingLevel?: 2 | 3;
  children: ReactNode;
}) {
  const Heading = headingLevel === 2 ? "h2" : "h3";
  return (
    <section>
      <Heading className={sectionTitle}>{title}</Heading>
      {children}
    </section>
  );
}

type SectionProps = { facts: PropertyFacts; headingLevel?: 2 | 3 };

export function KeyFacts({ facts }: { facts: KeyFact[] }) {
  if (facts.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Key facts">
      {facts.map((fact) => (
        <li key={fact.label}>
          <Badge tone={fact.tone} className="py-1">
            <span className="font-normal opacity-80">{fact.label}</span>
            <span className="font-semibold">{fact.value}</span>
          </Badge>
        </li>
      ))}
    </ul>
  );
}

export function SummaryCard({ summary }: { summary: string }) {
  return (
    <section
      aria-labelledby="ai-summary-heading"
      className="rounded-xl border border-brand/20 bg-brand-soft/60 p-4"
    >
      <h3
        id="ai-summary-heading"
        className="mb-1.5 flex items-center gap-1.5 text-sm font-semibold text-brand-ink"
      >
        <SparkleIcon className="h-4 w-4" />
        AI summary
      </h3>
      <p className="text-sm leading-relaxed text-zinc-700 dark:text-zinc-200">{summary}</p>
    </section>
  );
}

export function hasSchools(facts: PropertyFacts) {
  const { summary, primary, secondary } = facts.schools;
  return Boolean(summary) || primary.length > 0 || secondary.length > 0;
}

export function SchoolsSection({ facts, headingLevel }: SectionProps) {
  if (!hasSchools(facts)) return null;
  const { summary, primary, secondary } = facts.schools;
  const list = (label: string, names: string[]) =>
    names.length > 0 && (
      <div>
        <p className="mb-1 text-xs font-medium text-muted">{label}</p>
        <ul className="space-y-1">
          {names.map((name, idx) => (
            <li key={`${label}-${idx}`} className="text-sm text-zinc-700 dark:text-zinc-300">
              {name}
            </li>
          ))}
        </ul>
      </div>
    );
  return (
    <Section title="Schools" headingLevel={headingLevel}>
      {summary && <p className="mb-3 text-sm text-zinc-600 dark:text-zinc-400">{summary}</p>}
      <div className="grid grid-cols-1 gap-3">
        {list("Primary", primary)}
        {list("Secondary", secondary)}
      </div>
    </Section>
  );
}

export function InternetSection({ facts, headingLevel }: SectionProps) {
  if (!hasItems(facts.internet)) return null;
  return (
    <Section title="Internet" headingLevel={headingLevel}>
      <FieldList items={facts.internet} />
    </Section>
  );
}

export function hasRisks(facts: PropertyFacts) {
  return facts.risks.length > 0;
}

export function RisksSection({ facts, headingLevel }: SectionProps) {
  if (!hasRisks(facts)) return null;
  const anyUnknown = facts.risks.some((risk) => !risk.known);
  return (
    <Section title="Risks" headingLevel={headingLevel}>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
        {facts.risks.map((risk) => (
          <div key={risk.label}>
            <dt className="text-xs text-muted">{risk.label}</dt>
            <dd className="mt-1">
              <Badge tone={risk.tone}>{risk.value}</Badge>
            </dd>
          </div>
        ))}
      </dl>
      {anyUnknown && (
        <p className="mt-3 text-xs text-muted">
          We couldn&apos;t find a rating for this address. Check with the local council before
          relying on it.
        </p>
      )}
    </Section>
  );
}

export function hasZoning(facts: PropertyFacts) {
  return hasItems(facts.zoning) || facts.overlays.length > 0;
}

export function ZoningSection({ facts, headingLevel }: SectionProps) {
  if (!hasZoning(facts)) return null;
  return (
    <Section title="Zoning and planning" headingLevel={headingLevel}>
      <FieldList items={facts.zoning} />
      {facts.overlays.length > 0 && (
        <ul className="mt-3 space-y-2">
          {facts.overlays.map((overlay, idx) => (
            <li
              key={`overlay-${idx}`}
              className="flex items-start gap-2 text-sm text-zinc-700 dark:text-zinc-300"
            >
              {overlay.code && <Badge tone="brand">{overlay.code}</Badge>}
              <span>{overlay.summary}</span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

export function LocalAreaSection({ facts, headingLevel }: SectionProps) {
  if (!hasItems(facts.localArea)) return null;
  return (
    <Section title="Local area" headingLevel={headingLevel}>
      <FieldList items={facts.localArea} />
    </Section>
  );
}

export function ReportDisclaimer() {
  return (
    <details className="group rounded-lg bg-surface-muted px-3 py-2 text-xs text-muted">
      <summary className="cursor-pointer list-none">
        General information only, not financial, legal or investment advice.{" "}
        <span className="underline underline-offset-2 group-open:hidden">Details</span>
      </summary>
      <p className="mt-2 leading-relaxed">
        OZ Property Report aggregates data from publicly available sources and does not
        guarantee its accuracy, completeness, or timeliness. This report does not
        constitute financial, legal, or investment advice. Always seek independent
        professional advice before making investment decisions. OZ Property Report
        accepts no liability for decisions made based on this information.
      </p>
    </details>
  );
}
