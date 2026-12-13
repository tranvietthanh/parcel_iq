import type { PropertyDetail } from "@/types";
import Badge from "@/components/ui/Badge";
import { getPropertyFacts, hasReportContent } from "@/lib/propertyFacts";
import {
  InternetSection,
  KeyFacts,
  LocalAreaSection,
  ReportDisclaimer,
  RisksSection,
  SchoolsSection,
  SummaryCard,
  ZoningSection,
} from "@/components/property/PropertySections";
import NarrativeSection from "@/components/property/NarrativeSection";
import TrendAnalysisSection from "@/components/property/TrendAnalysisSection";
import InfrastructureList from "@/components/property/InfrastructureList";
import RoiScenariosSection from "@/components/property/RoiScenariosSection";
import LockedInsights from "@/components/property/LockedInsights";
import ReportDownloadBar from "@/components/property/ReportDownloadBar";

type PropertySeoContentProps = {
  property: PropertyDetail;
};

/**
 * The property report as server-rendered HTML for search engines, using the
 * same sections as the map panel so both read the same.
 */
export default function PropertySeoContent({ property }: PropertySeoContentProps) {
  const facts = getPropertyFacts(property);
  const isProcessing =
    !!property.report_status && ["QUEUING", "PROCESSING"].includes(property.report_status);
  const hasReport = property.report_status === "READY" && hasReportContent(property);

  return (
    <article
      className="flex min-h-full flex-col gap-6 bg-surface p-5 text-zinc-800 dark:text-zinc-200"
      aria-label={`Property details for ${property.address}`}
    >
      <header className="space-y-3">
        <div className="flex items-center gap-2">
          <Badge tone="brand">Property report</Badge>
          {property.state && <Badge>{property.state.toUpperCase()}</Badge>}
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
          {property.address}
        </h1>
        {hasReport && <KeyFacts facts={facts.keyFacts} />}
      </header>

      {hasReport ? (
        <>
          {facts.summary ? <SummaryCard summary={facts.summary} /> : <LockedInsights />}
          <SchoolsSection facts={facts} headingLevel={2} />
          <InternetSection facts={facts} headingLevel={2} />
          <RisksSection facts={facts} headingLevel={2} />
          <ZoningSection facts={facts} headingLevel={2} />
          <LocalAreaSection facts={facts} headingLevel={2} />
          {property.narrative && (
            <NarrativeSection narrative={property.narrative} omit={["executive_summary"]} />
          )}
          {property.demographic_trend_analysis && (
            <TrendAnalysisSection analysis={property.demographic_trend_analysis} />
          )}
          {property.infrastructure && property.infrastructure.length > 0 && (
            <InfrastructureList infrastructure={property.infrastructure} />
          )}
          {property.roi_scenarios && <RoiScenariosSection roiScenarios={property.roi_scenarios} />}
          <ReportDisclaimer />
          <ReportDownloadBar propertyId={property.id} reportReady={!isProcessing} />
        </>
      ) : (
        <p className="rounded-xl border border-line bg-surface-muted p-4 text-sm text-muted">
          The report for this address isn&apos;t ready yet.
        </p>
      )}
    </article>
  );
}
