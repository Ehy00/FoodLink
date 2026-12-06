"use client";

import "maplibre-gl/dist/maplibre-gl.css";
import { LngLatBounds, Map, NavigationControl, setWorkerUrl, type GeoJSONSource } from "maplibre-gl";
import { useEffect, useRef, useState } from "react";
import type { Point } from "@/lib/geo";
import { MAX_FIX_ERROR_METERS, type DirectionsRoute, type WalkPosition } from "@/lib/walking";
import { useI18n } from "./I18nProvider";

type Props = {
  destination: Point;
  route: DirectionsRoute | null;
  position: WalkPosition | null;
  tilted: boolean;
  following: boolean;
  onPan: () => void;
  label: string;
};

export default function WalkMap({ destination, route, position, tilted, following, onPan, label }: Props) {
  const { t } = useI18n();
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<Map | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const { lat, lng } = destination;

  useEffect(() => {
    if (!container.current) return;
    let instance: Map;
    try {
      // Use the bundled worker URL so it stays on the FoodLink origin.
      setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url).href);
      instance = new Map({
        container: container.current,
        style: "https://tiles.openfreemap.org/styles/liberty",
        center: [lng, lat],
        zoom: 16,
        maxPitch: 65,
        scrollZoom: false,
      });
    } catch {
      const frame = requestAnimationFrame(() => setStatus("error"));
      return () => cancelAnimationFrame(frame);
    }

    map.current = instance;
    instance.addControl(new NavigationControl({ visualizePitch: true }), "top-right");
    const timer = window.setTimeout(() => setStatus("error"), 15_000);
    instance.once("load", () => {
      window.clearTimeout(timer);
      instance.addSource("walk-path", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      instance.addLayer({
        id: "walk-path",
        type: "line",
        source: "walk-path",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#5145d6", "line-width": 5 },
      });
      instance.addSource("walk-destination", { type: "geojson", data: { type: "Point", coordinates: [lng, lat] } });
      instance.addLayer({
        id: "walk-destination",
        type: "circle",
        source: "walk-destination",
        paint: { "circle-color": "#1f6b45", "circle-radius": 8, "circle-stroke-width": 3, "circle-stroke-color": "#fff" },
      });
      instance.addSource("walk-position", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      instance.addLayer({
        id: "walk-accuracy",
        type: "fill",
        source: "walk-position",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: { "fill-color": "#2563eb", "fill-opacity": 0.18, "fill-outline-color": "#2563eb" },
      });
      instance.addLayer({
        id: "walk-position",
        type: "circle",
        source: "walk-position",
        filter: ["==", ["geometry-type"], "Point"],
        paint: { "circle-color": "#2563eb", "circle-radius": 8, "circle-stroke-width": 3, "circle-stroke-color": "#fff" },
      });
      setStatus("ready");
    });
    instance.on("movestart", (event) => {
      if (event.originalEvent) onPan();
    });
    return () => {
      window.clearTimeout(timer);
      instance.remove();
      map.current = null;
    };
  }, [lat, lng, onPan]);

  useEffect(() => {
    if (status !== "ready" || !map.current) return;
    const instance = map.current;
    const source = instance.getSource<GeoJSONSource>("walk-path");
    if (!source) return;
    if (!route) {
      source.setData({ type: "FeatureCollection", features: [] });
      return;
    }
    source.setData({ type: "LineString", coordinates: route.coordinates });
  }, [route, status]);

  useEffect(() => {
    if (status !== "ready" || !map.current) return;
    const instance = map.current;
    const source = instance.getSource<GeoJSONSource>("walk-position");
    if (!source) return;
    if (!position) {
      source.setData({ type: "FeatureCollection", features: [] });
      return;
    }
    const latRadius = position.accuracy / 111_320;
    const lngRadius = latRadius / Math.max(0.01, Math.cos((position.lat * Math.PI) / 180));
    const ring = Array.from({ length: 33 }, (_, index) => {
      const angle = (index % 32) * Math.PI / 16;
      return [position.lng + Math.cos(angle) * lngRadius, position.lat + Math.sin(angle) * latRadius];
    });
    source.setData({
      type: "FeatureCollection",
      features: [
        { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } },
        { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [position.lng, position.lat] } },
      ],
    });
  }, [position, status]);

  useEffect(() => {
    if (status !== "ready" || !map.current) return;
    const instance = map.current;
    if (instance.getLayer("building-3d")) {
      instance.setLayoutProperty("building-3d", "visibility", tilted ? "visible" : "none");
    }
    instance.easeTo({ pitch: tilted ? 55 : 0, bearing: tilted ? instance.getBearing() : 0, duration: 450 });
  }, [tilted, status]);

  useEffect(() => {
    if (status !== "ready" || following || !route || !map.current) return;
    if (position) return; // Leave the camera where the resident panned during a walk.
    const bounds = new LngLatBounds([lng, lat], [lng, lat]);
    for (const coordinate of route.coordinates) bounds.extend(coordinate);
    map.current.fitBounds(bounds, { padding: 52, maxZoom: 17, duration: 650 });
  }, [following, lat, lng, position, route, status]);

  useEffect(() => {
    if (status !== "ready" || !position || !following) return;
    const precise = position.accuracy <= MAX_FIX_ERROR_METERS;
    map.current?.easeTo({
      center: [position.lng, position.lat],
      zoom: precise ? 17.5 : 17.5 - Math.log2(position.accuracy / MAX_FIX_ERROR_METERS),
      pitch: tilted ? 55 : 0,
      ...(precise && tilted && position.heading !== null ? { bearing: position.heading } : {}),
      duration: 600,
    });
  }, [position, following, tilted, status]);

  return (
    <div className="relative h-[min(57dvh,560px)] min-h-64 overflow-hidden rounded-2xl border border-line bg-mint shadow-card">
      <div ref={container} className="h-full w-full" aria-label={label} />
      {status !== "ready" && (
        <p role="status" className="absolute inset-x-4 bottom-7 rounded-xl bg-paper p-3 text-center text-sm font-medium text-ink">
          {t(status === "error" ? "walk.mapError" : "walk.mapLoading")}
        </p>
      )}
    </div>
  );
}
