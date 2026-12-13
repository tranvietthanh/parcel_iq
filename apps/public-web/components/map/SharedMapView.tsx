"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type mapboxgl from "mapbox-gl";
import MapContainer, { PIN_COLOURS } from "@/components/map/MapContainer";
import SearchOmnibox from "@/components/map/SearchOmnibox";
import PropertyDetail from "@/components/property/PropertyDetail";
import Toast from "@/components/ui/Toast";
import { UserAvatar } from "@/components/auth/AuthGuard";
import ZoneLayer from "@/components/map/ZoneLayer";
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
      <div className={`absolute left-4 right-4 top-4 z-30 flex items-center gap-2 lg:right-auto lg:w-[34rem] ${panelOpen ? "sm:right-[29rem]" : ""}`}>
        <Link
          href="/"
          aria-label="OZ Property Report home"
          className="hidden h-11 shrink-0 items-center gap-2 rounded-xl border border-zinc-200 bg-white px-3 text-sm font-semibold tracking-tight text-zinc-900 shadow-sm sm:flex dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
        >
          <svg className="h-5 w-5" viewBox="0 0 64 64" aria-hidden="true">
            <rect width="64" height="64" rx="14" fill="#2447f5" />
            <path d="M32 13c-9.4 0-17 7.4-17 16.6C15 41.8 32 53 32 53s17-11.2 17-23.4C49 20.4 41.4 13 32 13z" fill="#fff" />
            <path d="M24 31.5 32 25l8 6.5V39H24z" fill="#2447f5" />
          </svg>
          <span>
            OZ <span className="font-normal text-zinc-500 dark:text-zinc-400">Property Report</span>
          </span>
        </Link>
        <div className="min-w-0 flex-1">
          <SearchOmnibox onSelect={handleSearchSelect} />
        </div>
      </div>
      {isFetching && (
        <div
          role="status"
          className="pointer-events-none absolute left-1/2 top-28 z-20 -translate-x-1/2 rounded-full lg:top-20 bg-zinc-900/85 px-3 py-1 text-xs font-medium text-white shadow-md backdrop-blur"
        >
          Loading properties…
        </div>
      )}
      <div className="absolute bottom-4 left-4 z-20 rounded-xl border border-zinc-200 bg-white/95 px-3 py-2 text-xs text-zinc-700 shadow-sm backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/90 dark:text-zinc-200">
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
      <div className={`absolute right-4 top-[4.25rem] z-30 transition-[right] duration-300 lg:top-4 ${panelOpen ? "sm:right-[29rem]" : ""}`}>
        <UserAvatar />
      </div>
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
