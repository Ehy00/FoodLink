"use client";

import { ArrowUpRight, MapPin } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import type { ListingView } from "@/lib/types";
import { useI18n } from "./I18nProvider";

const MapView = dynamic(() => import("./MapView"), {
  ssr: false,
  loading: () => <div className="h-40 motion-safe:animate-pulse bg-mint" aria-hidden />,
});

export function HomeMapCard({ listings }: { listings: ListingView[] }) {
  const { t } = useI18n();

  return (
    <section aria-labelledby="food-map-title" className="overflow-hidden rounded-[26px] border border-mint-line bg-paper shadow-card">
      <div className="flex items-start gap-3 bg-gradient-to-br from-mint to-paper px-4 py-3.5 sm:px-5">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[14px] bg-forest text-white shadow-card">
          <MapPin className="h-5 w-5" aria-hidden />
        </span>
        <div>
          <h2 id="food-map-title" className="font-display text-lg font-semibold leading-tight text-ink">{t("home.map.title")}</h2>
          <p className="mt-1 text-sm leading-snug text-muted">{t("home.map.description")}</p>
        </div>
      </div>
      {listings.length > 0 && (
        <div className="mx-4 overflow-hidden rounded-2xl border border-line sm:mx-5">
          <MapView listings={listings} origin={null} className="h-40" locked />
        </div>
      )}
      <div className="px-4 py-3 sm:px-5">
        <Link href="/map" className="flex min-h-11 items-center justify-between gap-3 rounded-xl bg-forest px-4 text-sm font-bold text-white transition hover:bg-forest-dark">
          {t("home.map.open")}
          <ArrowUpRight className="h-4 w-4 shrink-0 rtl:-scale-x-100" aria-hidden />
        </Link>
      </div>
    </section>
  );
}
