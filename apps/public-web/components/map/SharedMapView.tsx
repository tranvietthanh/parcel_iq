"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import type mapboxgl from "mapbox-gl";
import MapContainer, { PIN_COLOURS } from "@/components/map/MapContainer";
import SearchOmnibox from "@/components/map/SearchOmnibox";
import PropertyDetail from "@/components/property/PropertyDetail";
import Toast from "@/components/ui/Toast";
import { UserAvatar } from "@/components/auth/AuthGuard";
import ZoneLayer from "@/components/map/ZoneLayer";
import WelcomeCard from "@/components/map/WelcomeCard";
import BrandMark from "@/components/layout/BrandMark";
import { useMapBounds } from "@/hooks/useMapBounds";
import { usePropertySearch } from "@/hooks/usePropertySearch";
import type { SearchSuggestion } from "@/types";

type SharedMapViewProps = {
  initialPropertyId?: string | null;
  initialBbox?: [number, number, number, number] | null;
  initialCoordinates?: [number, number] | null;
  zoneOverlay?: {
    id: string;
    geojson: GeoJSON.FeatureCollection;
    color?: string;
  } | null;
  zoneId?: string | null;
};

export default function SharedMapView({
  initialPropertyId = null,
  initialBbox = null,
  initialCoordinates = null,
  zoneOverlay = null,
  zoneId = null,
}: SharedMapViewProps) {
  const router = useRouter();
  const { bbox, setMap } = useMapBounds();
  const { results, isFetching } = usePropertySearch(bbox, undefined, zoneId || undefined);
  const [selectedId, setSelectedId] = useState<string | null>(initialPropertyId);
  const [mapInstance, setMapInstance] = useState<mapboxgl.Map | null>(null);

  const handleMapReady = useCallback(
    (map: mapboxgl.Map) => {
      setMapInstance(map);
      setMap(map);
    },
    [setMap],
  );

  // Follow a new initialPropertyId from the route (adjusting state during
  // render rather than in an effect avoids an extra render pass).
  const [prevInitialId, setPrevInitialId] = useState(initialPropertyId);
  if (initialPropertyId !== prevInitialId) {
    setPrevInitialId(initialPropertyId);
    if (initialPropertyId) setSelectedId(initialPropertyId);
  }

  const handlePinClick = useCallback((propertyId: string, slug?: string) => {
    setSelectedId(propertyId);
    if (slug) {
      window.history.pushState(null, "", `/property/${slug}`);
    }
  }, []);

  const handleSearchSelect = useCallback(
    (result: SearchSuggestion) => {
      // Zone navigations use router.push to trigger a full server component
      // re-render — the new zone's overlay and filtered properties need to
      // be fetched server-side.
      if (result.type === "SUBURB" && result.slug && result.zone_state) {
        router.push(`/suburb/${result.zone_state.toLowerCase()}/${result.slug}`);
        return;
      }
      if (result.type === "SCHOOL_CATCHMENT" && result.slug && result.zone_state) {
        router.push(`/school/${result.zone_state.toLowerCase()}/${result.slug}`);
        return;
      }

      // Address navigations stay client-side — just pan the map and open the panel.
      if (!mapInstance) return;

      if (result.bbox) {
        const [west, south, east, north] = result.bbox;
        mapInstance.fitBounds(
          [
            [west, south],
            [east, north],
          ],
          { padding: 50 },
        );
      } else if (result.coordinates) {
        const [longitude, latitude] = result.coordinates;
        mapInstance.flyTo({
          center: [longitude, latitude],
          zoom: 16,
        });
      }

      if (result.type === "ADDRESS") {
        setSelectedId(result.property_id);
      }

      if (result.type === "ADDRESS" && result.slug) {
        window.history.pushState(null, "", `/property/${result.slug}`);
      }
    },
    [mapInstance, router],
  );

  const panelOpen = Boolean(selectedId);
  const closePanel = useCallback(() => setSelectedId(null), []);

  return (
    // display: contents keeps the layout as before; the attribute lets CSS
    // move the map controls clear of the property panel while it is open.
    <div className="contents" data-panel-open={panelOpen ? "true" : "false"}>
      <MapContainer
        pins={results}
        onMapReady={handleMapReady}
        onPinClick={handlePinClick}
        initialBbox={initialBbox}
        initialCoordinates={initialCoordinates}
      />
      <div
        className={`absolute left-4 right-4 top-4 z-30 flex items-center gap-2 transition-[right] duration-300 ${panelOpen ? "sm:right-[29rem]" : ""}`}
      >
        <BrandMark
          compactOnMobile
          className="h-11 rounded-xl border border-line bg-surface px-2.5 shadow-sm sm:px-3"
        />
        <div className="min-w-0 flex-1 lg:max-w-[30rem]">
          <SearchOmnibox onSelect={handleSearchSelect} />
        </div>
        <div className="ml-auto shrink-0">
          <UserAvatar compact={panelOpen} />
        </div>
      </div>
      {isFetching && (
        <div
          role="status"
          className="pointer-events-none absolute left-1/2 top-20 z-20 -translate-x-1/2 rounded-full bg-zinc-900/85 px-3 py-1 text-xs font-medium text-white shadow-md backdrop-blur"
        >
          Loading properties…
        </div>
      )}
      <div className="absolute bottom-4 left-4 z-20 rounded-xl border border-line bg-surface/95 px-3 py-2 text-xs text-zinc-700 shadow-sm backdrop-blur dark:text-zinc-200">
        <p className="sr-only">Map key</p>
        <ul className="space-y-1">
          <li className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full ring-2 ring-white" style={{ backgroundColor: PIN_COLOURS.reportReady }} aria-hidden="true" />
            Report ready
          </li>
          <li className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full ring-2 ring-white" style={{ backgroundColor: PIN_COLOURS.onRequest }} aria-hidden="true" />
            Report on request
          </li>
        </ul>
      </div>
      <WelcomeCard hidden={panelOpen || Boolean(initialPropertyId)} />
      <PropertyDetail
        propertyId={selectedId}
        onClose={closePanel}
        mode="panel"
      />
      {zoneOverlay && (
        <ZoneLayer
          map={mapInstance}
          id={zoneOverlay.id}
          geojson={zoneOverlay.geojson}
          color={zoneOverlay.color}
        />
      )}
      <Toast />
    </div>
  );
}
