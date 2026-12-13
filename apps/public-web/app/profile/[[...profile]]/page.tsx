import { UserProfile } from "@clerk/nextjs";
import type { Metadata } from "next";
import SiteHeader from "@/components/layout/SiteHeader";

export const metadata: Metadata = {
  title: "Profile — OZ Property Report",
};

export default function ProfilePage() {
  return (
    <div className="min-h-screen bg-surface-muted">
      <SiteHeader />
      <div className="flex justify-center px-4 pb-20 pt-8">
        <UserProfile path="/profile" />
      </div>
    </div>
  );
}
