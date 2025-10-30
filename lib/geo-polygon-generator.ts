import type { GeoPoint } from "./geo-utils";
import type { PolygonType } from "./polygon-types";
import { calculateGeoCentroid } from "./geo-utils";

interface ViewportBounds {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

const MIN_LAT = -85;
const MAX_LAT = 85;

/**
 * Generate a polygon in geographic coordinates that takes up ~70% of viewport.
 * The returned polygon is NOT closed (last point != first point). Caller can close if needed.
 */
export function generateGeoPolygon(
  pointCount: number,
  type: PolygonType,
  viewportCenter: GeoPoint,
  viewportBounds?: ViewportBounds
): GeoPoint[] {
  const { latRange, lonRange } = computeRanges(viewportBounds);

  let rawPoints: GeoPoint[];

  switch (type) {
    case "convex":
      rawPoints = generateConvexPolygon(pointCount, latRange, lonRange);
      break;
    case "star":
      rawPoints = generateStarPolygon(pointCount, latRange, lonRange);
      break;
    case "self-intersecting":
      rawPoints = generateSelfIntersectingPolygon(pointCount, latRange, lonRange);
      break;
    case "random":
      rawPoints = generateRandomSimplePolygon(pointCount, latRange, lonRange);
      break;
    case "simple":
    default:
      rawPoints = generateBlobbySimplePolygon(pointCount, latRange, lonRange);
      break;
  }

  // Recentering
  const centroid = calculateGeoCentroid(rawPoints);
  const offsetLat = viewportCenter.lat - centroid.lat;
  const offsetLon = normalizeLon(viewportCenter.lon - centroid.lon);

  const shifted = rawPoints.map((p) => ({
    lat: clampLat(p.lat + offsetLat),
    lon: normalizeLon(p.lon + offsetLon),
  }));

  return shifted;
}

/* ---------------- internal helpers ---------------- */

function computeRanges(view?: ViewportBounds): { latRange: number; lonRange: number } {
  if (view) {
    const latRange = (view.maxLat - view.minLat) * 0.7;
    const lonRange = (view.maxLon - view.minLon) * 0.7;
    return { latRange, lonRange };
  } else {
    // fallback approx ~1000km box
    return { latRange: 10, lonRange: 10 };
  }
}

function clampLat(lat: number): number {
  if (lat < MIN_LAT) return MIN_LAT;
  if (lat > MAX_LAT) return MAX_LAT;
  return lat;
}

function normalizeLon(lon: number): number {
  // wrap to [-180,180)
  return ((lon + 540) % 360) - 180;
}

/**
 * "simple": organic, mostly convex-ish but allows mild concavity.
 * Deterministic radial walk with jittered radius.
 */
function generateBlobbySimplePolygon(pointCount: number, latRange: number, lonRange: number): GeoPoint[] {
  const pts: GeoPoint[] = [];
  const rLat = latRange / 2.5;
  const rLon = lonRange / 2.5;

  for (let i = 0; i < pointCount; i++) {
    const angle = (i / pointCount) * Math.PI * 2;
    const radiusVariation = 0.8 + Math.random() * 0.4; // [0.8,1.2]
    pts.push({
      lat: Math.cos(angle) * rLat * radiusVariation,
      lon: Math.sin(angle) * rLon * radiusVariation,
    });
  }

  return pts;
}

/**
 * "convex": true convex polygon.
 *
 * Approach:
 * 1. Sample random points in an ellipse.
 * 2. Compute convex hull (monotone chain).
 * 3. If hull has fewer than 3 points, resample fallback.
 */
function generateConvexPolygon(pointCount: number, latRange: number, lonRange: number): GeoPoint[] {
  // oversample so hull is not tiny
  const samples: GeoPoint[] = [];
  const rLat = latRange / 2.5;
  const rLon = lonRange / 2.5;

  const sampleCount = Math.max(pointCount * 3, pointCount + 5);

  for (let i = 0; i < sampleCount; i++) {
    // random radius in ellipse
    const theta = Math.random() * 2 * Math.PI;
    const rad = Math.sqrt(Math.random()); // bias outward
    const lat = Math.cos(theta) * rLat * rad;
    const lon = Math.sin(theta) * rLon * rad;
    samples.push({ lat, lon });
  }

  const hull = convexHull(samples);

  if (hull.length >= 3) {
    return resampleRingEvenly(hull, pointCount);
  }

  // Fallback: radial simple
  return generateBlobbySimplePolygon(pointCount, latRange, lonRange);
}

/**
 * "star": alternating outer/inner radius. Always simple but concave.
 */
function generateStarPolygon(pointCount: number, latRange: number, lonRange: number): GeoPoint[] {
  const pts: GeoPoint[] = [];
  const outerLat = latRange / 2.5;
  const outerLon = lonRange / 2.5;
  const innerLat = outerLat * 0.4;
  const innerLon = outerLon * 0.4;

  // star uses 2x points
  for (let i = 0; i < pointCount * 2; i++) {
    const angle = (i / (pointCount * 2)) * 2 * Math.PI - Math.PI / 2;
    const isOuter = (i & 1) === 0;
    const rLat = isOuter ? outerLat : innerLat;
    const rLon = isOuter ? outerLon : innerLon;
    pts.push({
      lat: Math.cos(angle) * rLat,
      lon: Math.sin(angle) * rLon,
    });
  }

  return pts;
}

/**
 * "self-intersecting": deliberately invalid (like a bow/knot).
 * For testing robustness, not geography.
 */
function generateSelfIntersectingPolygon(pointCount: number, latRange: number, lonRange: number): GeoPoint[] {
  const pts: GeoPoint[] = [];
  const rLat = latRange / 2.5;
  const rLon = lonRange / 2.5;

  // create a "star polygon" index pattern (skip step)
  const step = Math.floor(pointCount / 2) + 1;
  for (let i = 0; i < pointCount; i++) {
    const k = (i * step) % pointCount;
    const angle = (k / pointCount) * 2 * Math.PI;
    const radiusVariation = 0.7 + Math.random() * 0.5; // [0.7,1.2]
    pts.push({
      lat: Math.cos(angle) * rLat * radiusVariation,
      lon: Math.sin(angle) * rLon * radiusVariation,
    });
  }

  return pts;
}

/**
 * "random": random scatter made simple by ordering points radially
 * around centroid to avoid self-intersection.
 */
function generateRandomSimplePolygon(pointCount: number, latRange: number, lonRange: number): GeoPoint[] {
  const raw: GeoPoint[] = [];
  for (let i = 0; i < pointCount; i++) {
    raw.push({
      lat: (Math.random() - 0.5) * latRange,
      lon: (Math.random() - 0.5) * lonRange,
    });
  }

  // order points by angle around their centroid
  const c = calculateGeoCentroid(raw);
  raw.sort((a, b) => {
    const angA = Math.atan2(a.lon - c.lon, a.lat - c.lat);
    const angB = Math.atan2(b.lon - c.lon, b.lat - c.lat);
    return angA - angB;
  });

  return raw;
}

/* ---------------- geometry utils for convex ---------------- */

/**
 * Convex hull via monotone chain in (lon,lat) plane.
 * Returns hull in counterclockwise order without repeating first point.
 */
function convexHull(points: GeoPoint[]): GeoPoint[] {
  if (points.length <= 1) return points.slice();

  // Sort by lon then lat to make hull deterministic
  const pts = points
    .slice()
    .sort((a, b) => (a.lon === b.lon ? a.lat - b.lat : a.lon - b.lon));

  const lower: GeoPoint[] = [];
  for (const p of pts) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0
    ) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: GeoPoint[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0
    ) {
      upper.pop();
    }
    upper.push(p);
  }

  // remove last of each list (duplicate endpoints)
  lower.pop();
  upper.pop();

  const hull = lower.concat(upper);
  return hull;
}

/**
 * 2D cross product sign of OA x OB with O=A0, A=A1, B=A2 in lon/lat plane.
 */
function cross(o: GeoPoint, a: GeoPoint, b: GeoPoint): number {
  const x1 = a.lon - o.lon;
  const y1 = a.lat - o.lat;
  const x2 = b.lon - o.lon;
  const y2 = b.lat - o.lat;
  return x1 * y2 - y1 * x2;
}

/**
 * Take a polygon ring and resample approximately `targetCount` evenly spaced along perimeter.
 * Keeps shape convex.
 */
function resampleRingEvenly(ring: GeoPoint[], targetCount: number): GeoPoint[] {
  if (ring.length === 0) return [];
  if (ring.length <= targetCount) return ring.slice();

  // perimeter distances
  const closed = ring.concat([ring[0]]);
  const segLens: number[] = [];
  let total = 0;
  for (let i = 0; i < closed.length - 1; i++) {
    const a = closed[i];
    const b = closed[i + 1];
    const dx = b.lon - a.lon;
    const dy = b.lat - a.lat;
    const d = Math.sqrt(dx * dx + dy * dy);
    segLens.push(d);
    total += d;
  }

  // desired step
  const step = total / targetCount;
  const out: GeoPoint[] = [];

  let cursorDist = 0;
  let segIdx = 0;
  let segPos = 0; // distance along current segment

  for (let k = 0; k < targetCount; k++) {
    const wantDist = k * step;

    while (cursorDist + (segLens[segIdx] - segPos) < wantDist) {
      cursorDist += segLens[segIdx] - segPos;
      segIdx = (segIdx + 1) % (closed.length - 1);
      segPos = 0;
    }

    const remain = wantDist - cursorDist;
    const t = segLens[segIdx] === 0 ? 0 : (segPos + remain) / segLens[segIdx];

    const a = closed[segIdx];
    const b = closed[segIdx + 1];
    out.push({
      lat: a.lat + (b.lat - a.lat) * t,
      lon: a.lon + (b.lon - a.lon) * t,
    });

    segPos += remain;
  }

  return out;
}
