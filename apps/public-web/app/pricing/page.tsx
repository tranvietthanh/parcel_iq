import type { Metadata } from "next";
import SiteHeader from "@/components/layout/SiteHeader";
import CreditsPageClient from "./CreditsPageClient";

export const metadata: Metadata = {
  title: "Pricing and credits — OZ Property Report",
  description:
    "Free property reports, free daily credits with an account, and credit top-ups for power users. Purchased credits never expire.",
};

export default function CreditsPage() {
  return (
    <>
      <SiteHeader />
      <CreditsPageClient />
    </>
  );
}
