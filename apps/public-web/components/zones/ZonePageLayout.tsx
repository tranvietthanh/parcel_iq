import React from "react";

type ZonePageLayoutProps = {
  mapSlot: React.ReactNode;
  detailSlot: React.ReactNode;
};

export default function ZonePageLayout({
  mapSlot,
  detailSlot,
}: ZonePageLayoutProps) {
  return (
    <div className="flex flex-col lg:flex-row h-full w-full">
      {/* Map Section */}
      <div className="h-[50vh] lg:h-full lg:flex-1 relative">{mapSlot}</div>
      {/* Detail Panel Section */}
      <div className="h-[50vh] overflow-y-auto border-t border-line bg-surface pb-8 lg:h-full lg:w-[28rem] lg:border-l lg:border-t-0">
        {detailSlot}
      </div>
    </div>
  );
}
