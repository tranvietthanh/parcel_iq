import type { ReactNode } from "react";
import SiteHeader from "@/components/layout/SiteHeader";

// The page has its own Sign In prompt, so the header leaves its one out.
export default function MyPropertiesLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SiteHeader showSignIn={false} />
      {children}
    </>
  );
}
