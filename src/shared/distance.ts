/**
 * distance.ts — Straight-line distance between two places and how it is
 * written, shared by every view that shows one: "800 m", "5.2 km", "23 km".
 */

const EARTH_RADIUS_M = 6371008.8;

type Place = { latitude: number; longitude: number };

export function distanceMeters(a: Place, b: Place): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

export function formatDistance(meters: number): string {
  const tens = Math.round(meters / 10) * 10;
  if (tens < 1000) return `${tens} m`;
  const km = meters / 1000;
  return `${km < 9.95 ? Number(km.toFixed(1)) : Math.round(km)} km`;
}
