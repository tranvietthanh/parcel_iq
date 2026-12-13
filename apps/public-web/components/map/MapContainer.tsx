"use client";

import { useCallback, useEffect, useRef } from "react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import { createMap } from "@/lib/mapbox";
import type { BBoxSearchResponse, PropertyPin } from "@/types";

/** Array results from text search (suggestions or pins) or a bbox FeatureCollection. */
type PinItem = {
  type?: string;
  id?: string;
  property_id?: string | null;
  latitude?: number;
  longitude?: number;
  coordinates?: [number, number] | null;
  estimated_value?: number | null;
  slug?: string | null;
  label?: string;
};
export type MapPinsInput = PinItem[] | BBoxSearchResponse | null | undefined;

type MapContainerProps = {
  pins: MapPinsInput;
  onMapReady: (map: mapboxgl.Map) => void;
  onPinClick: (propertyId: string, slug?: string) => void;
  initialBbox?: [number, number, number, number] | null;
  initialCoordinates?: [number, number] | null;
};

const SOURCE_ID = "properties";
const CLUSTER_LAYER = "clusters";
const CLUSTER_COUNT_LAYER = "cluster-count";
const UNCLUSTERED_LAYER = "unclustered-point";

/** Pin colours, shared with the map legend in SharedMapView. */
export const PIN_COLOURS = {
  reportReady: "#16a34a",
  onRequest: "#2447f5",
} as const;

export default function MapContainer({
  pins,
  onMapReady,
  onPinClick,
  initialBbox,
  initialCoordinates,
}: MapContainerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);

  /* ── Initialise map ──────────────────────────────────── */
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = createMap(containerRef.current, {
      bounds: initialBbox ?? undefined,
      center: initialCoordinates ?? undefined,
      zoom: initialCoordinates ? 16 : undefined,
    });

    map.addControl(new mapboxgl.NavigationControl({ showCompass: false }), "bottom-right");
    map.addControl(
      new mapboxgl.GeolocateControl({
        positionOptions: { enableHighAccuracy: true },
        trackUserLocation: false,
        showUserHeading: false,
      }),
      "bottom-right",
    );

    map.on("load", () => {
      // Add clustered source
      map.addSource(SOURCE_ID, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
        cluster: true,
        clusterMaxZoom: 13,
        clusterRadius: 50,
      });

      // Cluster circles
      map.addLayer({
        id: CLUSTER_LAYER,
        type: "circle",
        source: SOURCE_ID,
        filter: ["has", "point_count"],
        paint: {
          // Brand blue in three depths: lighter for small clusters.
          "circle-color": [
            "step",
            ["get", "point_count"],
            "#a5b4fc",
            50,
            "#6d84f8",
            200,
            "#2447f5",
          ],
          "circle-stroke-width": 2,
          "circle-stroke-color": "#ffffff",
          "circle-radius": [
            "step",
            ["get", "point_count"],
            20,
            50,
            30,
            200,
            40,
          ],
        },
      });

      // Cluster count labels
      map.addLayer({
        id: CLUSTER_COUNT_LAYER,
        type: "symbol",
        source: SOURCE_ID,
        filter: ["has", "point_count"],
        layout: {
          "text-field": ["get", "point_count_abbreviated"],
          "text-size": 12,
        },
        paint: {
          "text-color": [
            "step",
            ["get", "point_count"],
            "#1e2a78",
            50,
            "#ffffff",
          ],
        },
      });

      // Individual pins
      map.addLayer({
        id: UNCLUSTERED_LAYER,
        type: "circle",
        source: SOURCE_ID,
        filter: ["!", ["has", "point_count"]],
        paint: {
          "circle-color": [
            "case",
            ["!=", ["get", "report_status"], null],
            PIN_COLOURS.reportReady, // has a report
            PIN_COLOURS.onRequest, // no report yet
          ],
          "circle-radius": 8,
          "circle-stroke-width": 2,
          "circle-stroke-color": "#ffffff",
        },
      });

      // Click handlers
      map.on("click", UNCLUSTERED_LAYER, (e) => {
        const feature = e.features?.[0];
        if (feature?.properties?.id) {
          onPinClick(feature.properties.id as string, feature.properties.slug as string | undefined);
        }
      });

      map.on("click", CLUSTER_LAYER, (e) => {
        const features = map.queryRenderedFeatures(e.point, {
          layers: [CLUSTER_LAYER],
        });
        const clusterId = features[0]?.properties?.cluster_id;
        if (clusterId == null) return;
        const source = map.getSource(SOURCE_ID) as mapboxgl.GeoJSONSource;
        source.getClusterExpansionZoom(clusterId, (err, zoom) => {
          if (err || zoom == null) return;
          const geometry = features[0].geometry;
          if (geometry.type === "Point") {
            map.easeTo({
              center: geometry.coordinates as [number, number],
              zoom,
            });
          }
        });
      });

      const popup = new mapboxgl.Popup({
        closeButton: false,
        closeOnClick: false,
      });

      // Cursor styling and Popup
      map.on("mouseenter", UNCLUSTERED_LAYER, (e) => {
        map.getCanvas().style.cursor = "pointer";
        const feature = e.features?.[0];
        if (feature?.properties?.address && feature.geometry.type === "Point") {
          const coordinates = feature.geometry.coordinates.slice();
          while (Math.abs(e.lngLat.lng - coordinates[0]) > 180) {
            coordinates[0] += e.lngLat.lng > coordinates[0] ? 360 : -360;
          }
          // Build the label as text, never HTML: addresses come from scraped data.
          const label = document.createElement("div");
          label.className = "px-2 py-1 text-sm font-medium text-zinc-900";
          label.textContent = String(feature.properties.address);
          popup
            .setLngLat(coordinates as [number, number])
            .setDOMContent(label)
            .addTo(map);
        }
      });
      map.on("mouseleave", UNCLUSTERED_LAYER, () => {
        map.getCanvas().style.cursor = "";
        popup.remove();
      });
      map.on("mouseenter", CLUSTER_LAYER, () => {
        map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", CLUSTER_LAYER, () => {
        map.getCanvas().style.cursor = "";
      });

      mapRef.current = map;
      onMapReady(map);
    });

    return () => {
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ── Update GeoJSON data when pins change ────────────── */
  const updatePins = useCallback((data: MapPinsInput) => {
    const map = mapRef.current;
    if (!map) return;
    const source = map.getSource(SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    if (!source) return;

    // Handle both FeatureCollection (from bbox search) and PropertyPin[] (from text search)
    let pins: PropertyPin[] = [];
    if (Array.isArray(data)) {
      // Text search returns SearchResult[] - filter for ADDRESS type only
      pins = data
        .filter((item) => item.type === "ADDRESS")
        .map((item) => ({
          id: item.id || item.property_id || "",
          latitude: item.latitude || item.coordinates?.[1] || 0,
          longitude: item.longitude || item.coordinates?.[0] || 0,
          estimated_value: item.estimated_value ?? null,
          report_status: null,
          slug: item.slug || null,
          address: item.label || null,
        }));
    } else if (data && typeof data === "object" && "features" in data) {
      // Bbox search returns FeatureCollection
      pins = data.features.map((feature) => {
        const coords = (feature.geometry as { coordinates?: [number, number] })?.coordinates;
        return {
          id: feature.properties?.id,
          latitude: coords?.[1] ?? 0,
          longitude: coords?.[0] ?? 0,
          estimated_value: feature.properties?.estimated_value ?? null,
          report_status: feature.properties?.report_status ?? null,
          slug: feature.properties?.slug ?? null,
          address: feature.properties?.address ?? null,
        };
      });
    }

    source.setData({
      type: "FeatureCollection",
      features: pins.map((pin) => ({
        type: "Feature" as const,
        geometry: {
          type: "Point" as const,
          coordinates: [pin.longitude, pin.latitude],
        },
        properties: {
          id: pin.id,
          estimated_value: pin.estimated_value,
          report_status: pin.report_status,
          slug: pin.slug,
          address: pin.address,
        },
      })),
    });
  }, []);

  useEffect(() => {
    updatePins(pins);
  }, [pins, updatePins]);

  return (
    <div
      ref={containerRef}
      className="h-full w-full"
      data-testid="map-container"
    />
  );
}
