"use client";

import { ArrowLeft, LocateFixed, MapPin, Navigation, PersonStanding, Route } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, postJson } from "@/lib/client-api";
import { directionsUrl } from "@/lib/format";
import { coarsen, haversineMiles, isInPilotBounds, zipToPoint, type Point } from "@/lib/geo";
import type { Key } from "@/lib/i18n/dictionary";
import type { ListingView } from "@/lib/types";
import { distanceFromRoute, MAX_FIX_ERROR_METERS, type DirectionsRoute, type RouteMode, type WalkPosition } from "@/lib/walking";
import { useI18n } from "./I18nProvider";
import { useSearch } from "./SearchProvider";

const WalkMap = dynamic(() => import("./WalkMap"), {
  ssr: false,
  loading: () => <div aria-hidden className="h-[min(57dvh,560px)] min-h-64 rounded-2xl bg-mint" />,
});

const secondary = "inline-flex min-h-11 items-center justify-center gap-2 rounded-full border border-line bg-paper px-4 text-sm font-bold text-ink hover:bg-mint disabled:opacity-50";
const primary = "inline-flex min-h-11 items-center justify-center gap-2 rounded-full bg-forest px-5 text-sm font-bold text-white hover:bg-forest-dark disabled:opacity-50";
const MAX_ESTIMATE_METERS = 2_500;
const MAX_ESTIMATE_ROUTE_METERS = 1_000;
type RouteOrigin = "zip" | "estimate" | "live";

export function ListingRoute({ listing, mode }: { listing: ListingView; mode: RouteMode }) {
  const { t, lang } = useI18n();
  const { tags } = useSearch();
  const driving = mode === "drive";
  const [zip, setZip] = useState(tags.zip ?? "");
  const [route, setRoute] = useState<DirectionsRoute | null>(null);
  const [routeOrigin, setRouteOrigin] = useState<RouteOrigin>("zip");
  const [position, setPosition] = useState<WalkPosition | null>(null);
  const [walking, setWalking] = useState(false);
  const [following, setFollowing] = useState(false);
  const [tilted, setTilted] = useState(false);
  const [offRoute, setOffRoute] = useState(false);
  const [weakSignal, setWeakSignal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<Key | null>(null);
  const requestId = useRef(0);
  const routeRef = useRef<DirectionsRoute | null>(null);
  const { id, lat, lng } = listing;

  const invalidateRouteRequest = useCallback(() => { requestId.current++; }, []);
  useEffect(() => invalidateRouteRequest, [invalidateRouteRequest]);

  const loadRoute = useCallback(async (origin: Point, originType: RouteOrigin) => {
    const current = ++requestId.current;
    setBusy(true);
    setError(null);
    try {
      const next = await postJson<DirectionsRoute>(driving ? "/api/driving-route" : "/api/walking-route", {
        listingId: id,
        origin: { lat: origin.lat, lng: origin.lng },
      });
      if (current !== requestId.current) return;
      routeRef.current = originType === "live" ? next : null;
      setRoute(next);
      setRouteOrigin(originType);
      setOffRoute(false);
    } catch (reason) {
      if (current === requestId.current) {
        const noRoute = reason instanceof ApiError && reason.status === 422;
        setError(driving ? (noRoute ? "drive.noRoute" : "drive.routeError") : (noRoute ? "walk.noRoute" : "walk.routeError"));
      }
    } finally {
      if (current === requestId.current) setBusy(false);
    }
  }, [driving, id]);

  useEffect(() => {
    if (!walking) return;
    let active = true;
    let firstFix = true;
    let offRouteFixes = 0;
    let comparedRoute: DirectionsRoute | null = null;
    let previous: WalkPosition | null = null;
    const tracker = navigator.geolocation.watchPosition(
      ({ coords }) => {
        if (!active) return;
        const next = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy, heading: coords.heading };
        const goodFix = next.accuracy <= MAX_FIX_ERROR_METERS;
        setWeakSignal(!goodFix);
        if (!goodFix) {
          previous = null;
          const usableEstimate = next.accuracy <= MAX_ESTIMATE_METERS && isInPilotBounds(next);
          setPosition(usableEstimate ? next : null);
          offRouteFixes = 0;
          setOffRoute(false);
          return;
        }
        const movedMeters = previous ? haversineMiles(previous, next) * 1609.344 : Infinity;
        if (movedMeters >= 3 || Math.abs(next.accuracy - (previous?.accuracy ?? 0)) >= 5) {
          setPosition(next);
          previous = next;
        }

        if (firstFix) {
          firstFix = false;
          if (haversineMiles(next, { lat, lng }) > 0.015) {
            void loadRoute(next, "live");
          } else {
            invalidateRouteRequest();
            setRoute(null);
            setBusy(false);
            setError(null);
          }
        }
        const current = routeRef.current;
        if (current !== comparedRoute) {
          offRouteFixes = 0;
          comparedRoute = current;
        }
        const outside = current && distanceFromRoute(next, current.coordinates) > Math.max(55, next.accuracy * 2);
        offRouteFixes = outside ? offRouteFixes + 1 : 0;
        setOffRoute(offRouteFixes >= 3);
      },
      (failure) => {
        if (!active) return;
        if (failure.code === 1) {
          invalidateRouteRequest();
          setBusy(false);
          setWalking(false);
          setFollowing(false);
          setTilted(false);
          setPosition(null);
          setError("walk.locationDenied");
        } else {
          previous = null;
          offRouteFixes = 0;
          setOffRoute(false);
          setPosition(null);
          setWeakSignal(true);
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 12_000 },
    );
    return () => {
      active = false;
      navigator.geolocation.clearWatch(tracker);
    };
  }, [invalidateRouteRequest, lat, lng, loadRoute, walking]);

  const pauseFollow = useCallback(() => setFollowing(false), []);

  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || locating) return;
    const origin = zipToPoint(zip.trim());
    if (!origin) {
      setError("walk.zipError");
      return;
    }
    void loadRoute(origin, "zip");
  }

  function previewFromDevice() {
    if (!navigator.geolocation) {
      setError("drive.locationError");
      return;
    }
    const current = ++requestId.current;
    setLocating(true);
    setError(null);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        if (current !== requestId.current) return;
        setLocating(false);
        const point = coarsen({ lat: coords.latitude, lng: coords.longitude });
        if (coords.accuracy > MAX_ESTIMATE_ROUTE_METERS || !isInPilotBounds(point)) {
          setError("drive.locationError");
          return;
        }
        void loadRoute(point, "estimate");
      },
      () => {
        if (current !== requestId.current) return;
        setLocating(false);
        setError("drive.locationError");
      },
      { maximumAge: 0, timeout: 8_000 },
    );
  }

  function start() {
    if (!navigator.geolocation) {
      setError("walk.locationDenied");
      return;
    }
    routeRef.current = null;
    setRoute(null);
    setError(null);
    setWeakSignal(false);
    setWalking(true);
    setFollowing(true);
    setTilted(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function end() {
    invalidateRouteRequest();
    routeRef.current = null;
    setWalking(false);
    setFollowing(false);
    setTilted(false);
    setBusy(false);
    setPosition(null);
    setRoute(null);
    setOffRoute(false);
    setWeakSignal(false);
    setError(null);
  }

  const estimate = position && weakSignal ? position : null;
  const atDestination = position && !weakSignal && haversineMiles(position, listing) * 1609.344 < Math.max(25, position.accuracy);
  const routeMap = <WalkMap destination={listing} route={route} position={position} tilted={tilted} following={following} onPan={pauseFollow} label={t(driving ? "drive.map" : "walk.map")} />;

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 px-4 pb-8 pt-5 sm:px-6">
      <Link href={`/listing/${id}`} className="inline-flex min-h-11 items-center gap-2 rounded-full px-2 text-sm font-bold text-forest">
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden /> {t("walk.back")}
      </Link>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-semibold text-ink">{t(driving ? "drive.title" : "walk.title")}</h1>
          <p className="mt-1 font-bold text-ink">{listing.name}</p>
          <p className="flex items-center gap-1.5 text-sm text-muted">
            <MapPin className="h-4 w-4 shrink-0" aria-hidden /> {listing.address}, {listing.city}
          </p>
        </div>
        <button type="button" className={secondary} onClick={() => setTilted((value) => !value)}>
          {t(tilted ? "walk.switch2d" : "walk.switch3d")}
        </button>
      </header>
      {listing.geoApprox && <p className="rounded-xl bg-amber-soft px-4 py-2 text-sm text-ink">{t("walk.approx")}</p>}
      {!driving && routeMap}
      <div className="space-y-3 rounded-2xl border border-line bg-paper p-4 shadow-card">
        <div className="flex flex-wrap items-center gap-2" aria-live="polite">
          {locating && <p className="text-sm text-muted">{t("walk.locating")}</p>}
          {busy && <p className="text-sm text-muted">{t(driving ? "drive.routing" : "walk.routing")}</p>}
          {!busy && !locating && route && (
            <p className="inline-flex items-center gap-2 font-bold text-ink">
              <Route className="h-5 w-5 text-ai" aria-hidden />
              {t("walk.summary", {
                minutes: Math.max(1, Math.round(route.durationSeconds / 60)),
                miles: new Intl.NumberFormat(lang, { maximumFractionDigits: 2 }).format(route.distanceMeters / 1609.344),
              })}
              {routeOrigin !== "live" && <span className="text-xs font-medium text-muted">{t(routeOrigin === "zip" ? "walk.fromZip" : "walk.fromEstimate")}</span>}
            </p>
          )}
          {walking && !position && !weakSignal && <p className="text-sm text-muted">{t("walk.locating")}</p>}
          {walking && weakSignal && (
            <p className="text-sm text-muted">
              {estimate ? t("walk.estimate", { meters: Math.ceil(estimate.accuracy) }) : t("walk.weak")}
            </p>
          )}
          {walking && atDestination && <p className="text-sm font-bold text-forest">{t("walk.near")}</p>}
          {walking && offRoute && !atDestination && <p className="text-sm text-ink">{t("walk.offRoute")}</p>}
          {error && <p role="alert" className="text-sm font-medium text-danger">{t(error)}</p>}
        </div>
        {walking ? (
          <div className="flex flex-wrap gap-2">
            {position && !following && (
              <button className={secondary} type="button" onClick={() => setFollowing(true)}>
                <LocateFixed className="h-4 w-4" aria-hidden /> {t("walk.recenter")}
              </button>
            )}
            {estimate && estimate.accuracy <= MAX_ESTIMATE_ROUTE_METERS && (!route || routeOrigin !== "live") && (
              <button className={secondary} type="button" disabled={busy} onClick={() => void loadRoute(estimate, "estimate")}>
                {t("walk.previewEstimate")}
              </button>
            )}
            {position && !weakSignal && !atDestination && (offRoute || !route || routeOrigin !== "live") && (
              <button className={primary} type="button" disabled={busy} onClick={() => void loadRoute(position, "live")}>
                {t("walk.update")}
              </button>
            )}
            <button className={secondary} type="button" onClick={end}>{t("walk.end")}</button>
          </div>
        ) : (
          <>
            <form onSubmit={preview} className="flex flex-wrap items-end gap-2">
              <label className="grid gap-1 text-sm font-medium text-ink">
                {t("walk.zip")}
                <input
                  className="h-11 w-32 rounded-xl border border-line bg-cream px-3"
                  value={zip}
                  onChange={(event) => setZip(event.target.value)}
                  inputMode="numeric"
                  maxLength={5}
                  autoComplete="off"
                  required
                />
              </label>
              <button type="submit" className={secondary} disabled={busy || locating}>{t(driving ? "drive.preview" : "walk.preview")}</button>
            </form>
            <p className="text-sm text-muted">{t(driving ? "drive.privacy" : "walk.privacy")}</p>
            {driving ? (
              <button type="button" className={primary} disabled={busy || locating} onClick={previewFromDevice}>
                <LocateFixed className="h-5 w-5" aria-hidden /> {t("drive.useLocation")}
              </button>
            ) : (
              <button type="button" className={primary} disabled={busy} onClick={start}>
                <PersonStanding className="h-5 w-5" aria-hidden /> {t("walk.start")}
              </button>
            )}
          </>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
          <a href={directionsUrl(listing) + (driving ? "&travelmode=driving" : "&travelmode=walking")} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-2 text-sm font-bold text-forest underline">
            <Navigation className="h-4 w-4" aria-hidden /> {t("walk.external")}
          </a>
          <a href="https://openrouteservice.org/" target="_blank" rel="noopener noreferrer" className="text-xs text-muted underline">
            {t(driving ? "drive.attribution" : "walk.attribution")}
          </a>
        </div>
      </div>
      {driving && routeMap}
    </div>
  );
}
