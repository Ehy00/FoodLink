import type { Point } from "./geo";

export const MAX_FIX_ERROR_METERS = 50;

export type WalkCoordinate = [lng: number, lat: number];

export type RouteMode = "walk" | "drive";

export interface DirectionsRoute {
  coordinates: WalkCoordinate[];
  distanceMeters: number;
  durationSeconds: number;
}

export interface WalkPosition extends Point {
  accuracy: number;
  heading: number | null;
}

/** Local projection for comparing a GPS fix with nearby walking segments. */
export function distanceFromRoute(point: Point, coordinates: WalkCoordinate[]): number {
  const metersPerLongitude = 111_320 * Math.cos((point.lat * Math.PI) / 180);
  const offset = ([lng, lat]: WalkCoordinate) => [
    (lng - point.lng) * metersPerLongitude,
    (lat - point.lat) * 111_320,
  ];
  let closest = Infinity;
  for (let i = 1; i < coordinates.length; i++) {
    const [x, y] = offset(coordinates[i - 1]);
    const [endX, endY] = offset(coordinates[i]);
    const dx = endX - x;
    const dy = endY - y;
    const lengthSquared = dx * dx + dy * dy;
    const fraction = lengthSquared ? Math.max(0, Math.min(1, -(x * dx + y * dy) / lengthSquared)) : 0;
    closest = Math.min(closest, Math.hypot(x + fraction * dx, y + fraction * dy));
  }
  return closest;
}
