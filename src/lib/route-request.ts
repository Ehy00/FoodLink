import { z } from "zod";
import { getListingView } from "@/lib/db/listings";
import { haversineMiles, isInPilotBounds } from "@/lib/geo";
import { checkSameOrigin, fail, json, rateLimit, readJson } from "@/lib/security/http";
import { idParam, pointSchema } from "@/lib/validation";
import type { DirectionsRoute, RouteMode } from "@/lib/walking";

const requestSchema = z.object({ listingId: idParam, origin: pointSchema });
const routeSchema = z.object({
  features: z.array(z.object({
    geometry: z.object({
      type: z.literal("LineString"),
      coordinates: z.array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)])).min(2).max(10_000),
    }),
    properties: z.object({
      summary: z.object({ distance: z.number().nonnegative(), duration: z.number().nonnegative() }),
    }),
  })).min(1),
});

export async function requestListingRoute(request: Request, mode: RouteMode): Promise<Response> {
  const blocked = checkSameOrigin(request) ?? rateLimit(request, { limit: 6, windowMs: 60_000 }, "listing-route");
  if (blocked) return blocked;

  const walking = mode === "walk";
  const profile = walking ? "foot-walking" : "driving-car";
  const label = walking ? "walking" : "driving";
  const routeName = walking ? "Walking routes" : "Driving routes";
  const unavailable = `${routeName} are temporarily unavailable.`;
  const key = process.env.OPENROUTESERVICE_API_KEY?.trim();
  if (!key) {
    console.warn("Routing is missing Openrouteservice configuration");
    return fail(503, unavailable);
  }

  const body = await readJson(request, requestSchema);
  if (body.response) return body.response;
  const { origin, listingId } = body.data;
  if (!isInPilotBounds(origin)) return fail(422, `The starting point is outside the ${label} pilot area.`);

  try {
    const listing = await getListingView(listingId);
    if (!listing) return fail(404, "Listing not found.");
    if (!isInPilotBounds(listing) || (walking && haversineMiles(origin, listing) > 15)) {
      return fail(422, `This ${walking ? "walk" : "drive"} is outside the ${label} pilot area.`);
    }

    const response = await fetch(`https://api.heigit.org/openrouteservice/v2/directions/${profile}/geojson`, {
      method: "POST",
      headers: { Authorization: key, "Content-Type": "application/json" },
      body: JSON.stringify({
        coordinates: [[origin.lng, origin.lat], [listing.lng, listing.lat]],
        instructions: false,
      }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 404) return fail(422, `No ${label} route was found.`);
    if (response.status === 429) return fail(503, `${routeName} are temporarily busy.`);
    if (!response.ok) {
      console.warn("Openrouteservice request failed", { status: response.status });
      return fail(502, unavailable);
    }

    const parsed = routeSchema.safeParse(await response.json());
    if (!parsed.success) {
      console.warn("Openrouteservice returned an unexpected route format");
      return fail(502, unavailable);
    }
    const { geometry, properties } = parsed.data.features[0];
    const route: DirectionsRoute = {
      coordinates: geometry.coordinates,
      durationSeconds: properties.summary.duration,
      distanceMeters: properties.summary.distance,
    };
    return json(route);
  } catch {
    console.warn("Route request could not be completed", { mode });
    return fail(502, unavailable);
  }
}
