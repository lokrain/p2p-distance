// geo-utils.ts

export interface GeoPoint {
  lat: number; // degrees [-90,90]
  lon: number; // degrees [-180,180) preferred but not strictly required on input
}

const MIN_LAT = -85;
const MAX_LAT = 85;

/**
 * Clamp latitude to a safe range so we avoid numeric garbage near poles.
 */
export function clampLat(lat: number): number {
  if (lat < MIN_LAT) return MIN_LAT;
  if (lat > MAX_LAT) return MAX_LAT;
  return lat;
}

/**
 * Normalize longitude to [-180,180).
 */
export function normalizeLon(lon: number): number {
  return ((lon + 540) % 360) - 180;
}

/**
 * Normalize a point (clamp lat, wrap lon).
 */
export function normalizePoint(p: GeoPoint): GeoPoint {
  return {
    lat: clampLat(p.lat),
    lon: normalizeLon(p.lon),
  };
}

/**
 * Arithmetic centroid of a set of geographic points in lat/lon degrees.
 * Assumes polygon is not spanning the globe. Used for recentring UI polygons.
 * If list is empty returns {lat:0, lon:0}.
 */
export function calculateGeoCentroid(points: ReadonlyArray<GeoPoint>): GeoPoint {
  if (points.length === 0) return { lat: 0, lon: 0 };

  let sumLat = 0;
  let sumLon = 0;
  for (const p of points) {
    sumLat += p.lat;
    sumLon += p.lon;
  }

  const lat = sumLat / points.length;
  const lon = sumLon / points.length;

  return normalizePoint({ lat, lon });
}

/**
 * Haversine distance between two GeoPoints in meters.
 * Uses WGS84 mean radius approximation. Good for display/debug.
 */
export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const R = 6371008.8; // mean Earth radius [m]

  const lat1 = degToRad(a.lat);
  const lat2 = degToRad(b.lat);
  const dLat = lat2 - lat1;
  const dLon = degToRad(b.lon - a.lon);

  const s =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  return R * c;
}

function degToRad(d: number): number {
  return (d * Math.PI) / 180;
}
