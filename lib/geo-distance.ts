// geo-distance.ts
//
// Purpose: minimal distance from point → polygon boundary on WGS84,
// plus the closest boundary point. No "inside" classification.
// Antimeridian-safe. Great-circle-ish accurate because we build a local
// ENU plane for each edge.
//
// Public API: pointToPolygonBoundarySnap()
// Usage in canvas: draw dashed line from user point to closestBoundaryPoint,
// format boundaryDistanceMeters.
//
// Requires: GeoPoint from geo-utils.ts

import type { GeoPoint } from "./geo-utils";

// WGS84 constants
const WGS84_A = 6378137.0;
const WGS84_F = 1.0 / 298.257223563;
const WGS84_E2 = WGS84_F * (2.0 - WGS84_F);
const WGS84_B = WGS84_A * (1.0 - WGS84_F);
const WGS84_EP2 =
  (WGS84_A * WGS84_A - WGS84_B * WGS84_B) / (WGS84_B * WGS84_B);

interface ENUPoint {
  e: number; // east (m)
  n: number; // north (m)
  u: number; // up (m)
}

interface ECEFPoint {
  x: number;
  y: number;
  z: number;
}

interface ENUBasis {
  eHat: [number, number, number];
  nHat: [number, number, number];
  uHat: [number, number, number];
}

export interface BoundarySnapResult {
  boundaryDistanceMeters: number;
  closestBoundaryPoint: GeoPoint; // lon normalized to [-180,180)
}

/**
 * Main entry.
 *
 * polygon:
 *   - The polygon ring you render. Unmodified. Not explicitly closed.
 *   - Can cross the antimeridian.
 *
 * Returns:
 *   - boundaryDistanceMeters: shortest distance from P to polygon boundary, meters
 *   - closestBoundaryPoint: that snapped boundary point in lon/lat (normalized lon)
 *
 * Behavior:
 *   - We do NOT care if P is inside or not. We always compute min boundary distance.
 *   - We locally "unwrap" polygon longitudes around P to avoid 300° edges.
 *   - You should render the ORIGINAL polygon. Do NOT render the unwrapped working ring.
 */
export function pointToPolygonBoundarySnap(
  P: GeoPoint,
  polygon: ReadonlyArray<GeoPoint>,
): BoundarySnapResult {
  if (polygon.length < 2) {
    // Degenerate polyline or single point case
    const { distanceMeters, closestPoint } = distancePointToPolylineMeters(P, polygon);
    return {
      boundaryDistanceMeters: distanceMeters,
      closestBoundaryPoint: normalizeLonLat(closestPoint),
    };
  }

  // Build local working ring (antimeridian-stable) for this query point.
  const ring = unwrapRingCumulative(polygon, P.lon);

  // Scan all edges, keep best
  let bestD2 = Number.POSITIVE_INFINITY;
  let bestPoint = P;

  for (let i = 0; i < ring.length; i++) {
    const A = ring[i];
    const B = ring[(i + 1) % ring.length];
    const res = edgeDistanceSquaredAndClosestPointEllipsoid(P, A, B);
    if (res.distanceSquared < bestD2) {
      bestD2 = res.distanceSquared;
      bestPoint = res.closestPoint;
    }
  }

  return {
    boundaryDistanceMeters: Math.sqrt(bestD2),
    closestBoundaryPoint: normalizeLonLat(bestPoint),
  };
}

/**
 * Polyline fallback: min distance from P to each segment of `line`.
 */
export function distancePointToPolylineMeters(
  P: GeoPoint,
  line: ReadonlyArray<GeoPoint>,
): { distanceMeters: number; closestPoint: GeoPoint } {
  if (line.length === 0) {
    return { distanceMeters: 0, closestPoint: P };
  }
  if (line.length === 1) {
    const r = edgeDistanceSquaredAndClosestPointEllipsoid(P, line[0], line[0]);
    return {
      distanceMeters: Math.sqrt(r.distanceSquared),
      closestPoint: r.closestPoint,
    };
  }

  let bestD2 = Number.POSITIVE_INFINITY;
  let bestPt = P;

  for (let i = 0; i + 1 < line.length; i++) {
    const A = line[i];
    const B = line[i + 1];
    const r = edgeDistanceSquaredAndClosestPointEllipsoid(P, A, B);
    if (r.distanceSquared < bestD2) {
      bestD2 = r.distanceSquared;
      bestPt = r.closestPoint;
    }
  }

  return { distanceMeters: Math.sqrt(bestD2), closestPoint: bestPt };
}

/* ---------------------------------------------------------
   Antimeridian unwrap for numeric stability
   - We walk the ring in order so each edge delta lon ≤ 180°
   - We NEVER render this ring.
--------------------------------------------------------- */
function unwrapRingCumulative(
  ring: ReadonlyArray<GeoPoint>,
  lonRef: number,
): GeoPoint[] {
  if (ring.length === 0) return [];

  const out: GeoPoint[] = new Array(ring.length);

  // anchor first vertex near lonRef
  let lon0 = ring[0].lon;
  let d0 = lon0 - lonRef;
  if (d0 > 180) lon0 -= 360;
  else if (d0 <= -180) lon0 += 360;
  out[0] = { lat: ring[0].lat, lon: lon0 };

  // follow edges, keep continuity
  for (let i = 1; i < ring.length; i++) {
    let lon = ring[i].lon;
    const prevLon = out[i - 1].lon;

    // snap lon close to prevLon by whole-360 shifts
    const shift = Math.round((prevLon - lon) / 360);
    lon += 360 * shift;

    const delta = lon - prevLon;
    if (delta > 180) lon -= 360;
    else if (delta <= -180) lon += 360;

    out[i] = { lat: ring[i].lat, lon };
  }

  return out;
}

/* ---------------------------------------------------------
   Edge distance using local ENU plane
--------------------------------------------------------- */
function edgeDistanceSquaredAndClosestPointEllipsoid(
  P: GeoPoint,
  A: GeoPoint,
  B: GeoPoint,
): { distanceSquared: number; closestPoint: GeoPoint } {
  // pick midpoint of edge to define tangent plane
  const midLat = 0.5 * (A.lat + B.lat);
  const midLon = 0.5 * (A.lon + B.lon);

  const M_ecef = geodeticToECEF(midLat, midLon, 0);
  const basis = enuBasis(midLat, midLon);

  const P_en = projectToENU(P.lat, P.lon, M_ecef, basis);
  const A_en = projectToENU(A.lat, A.lon, M_ecef, basis);
  const B_en = projectToENU(B.lat, B.lon, M_ecef, basis);

  const { d2, closestENU } = pointSegmentClosestPoint2DwithU(P_en, A_en, B_en);

  const closestLL = enuToGeodetic(closestENU, M_ecef, basis);
  return { distanceSquared: d2, closestPoint: closestLL };
}

/* ---------------------------------------------------------
   ENU / ECEF math
--------------------------------------------------------- */
function geodeticToECEF(latDeg: number, lonDeg: number, hMeters: number): ECEFPoint {
  const lat = degToRad(latDeg);
  const lon = degToRad(lonDeg);

  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);

  // radius of curvature in prime vertical
  const N =
    WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);

  return {
    x: (N + hMeters) * cosLat * cosLon,
    y: (N + hMeters) * cosLat * sinLon,
    z: (N * (1.0 - WGS84_E2) + hMeters) * sinLat,
  };
}

function enuBasis(latDeg: number, lonDeg: number): ENUBasis {
  const lat = degToRad(latDeg);
  const lon = degToRad(lonDeg);

  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);

  // Up ~ surface normal
  const uHat: [number, number, number] = [cosLat * cosLon, cosLat * sinLon, sinLat];
  // East
  const eHat: [number, number, number] = [-sinLon, cosLon, 0.0];
  // North
  const nHat: [number, number, number] = [
    -sinLat * cosLon,
    -sinLat * sinLon,
    cosLat,
  ];

  return { eHat, nHat, uHat };
}

function projectToENU(
  latDeg: number,
  lonDeg: number,
  M: ECEFPoint,
  basis: ENUBasis,
): ENUPoint {
  const Q = geodeticToECEF(latDeg, lonDeg, 0);

  const dX = Q.x - M.x;
  const dY = Q.y - M.y;
  const dZ = Q.z - M.z;

  const e = dX * basis.eHat[0] + dY * basis.eHat[1] + dZ * basis.eHat[2];
  const n = dX * basis.nHat[0] + dY * basis.nHat[1] + dZ * basis.nHat[2];
  const u = dX * basis.uHat[0] + dY * basis.uHat[1] + dZ * basis.uHat[2];

  return { e, n, u };
}

function enuToGeodetic(
  enu: ENUPoint,
  M: ECEFPoint,
  basis: ENUBasis,
): GeoPoint {
  const X =
    M.x +
    enu.e * basis.eHat[0] +
    enu.n * basis.nHat[0] +
    enu.u * basis.uHat[0];

  const Y =
    M.y +
    enu.e * basis.eHat[1] +
    enu.n * basis.nHat[1] +
    enu.u * basis.uHat[1];

  const Z =
    M.z +
    enu.e * basis.eHat[2] +
    enu.n * basis.nHat[2] +
    enu.u * basis.uHat[2];

  const { latDeg, lonDeg } = ecefToGeodetic(X, Y, Z);
  return normalizeLonLat({ lat: latDeg, lon: lonDeg });
}

/**
 * Bowring-style closed-form ECEF→geodetic.
 */
function ecefToGeodetic(
  X: number,
  Y: number,
  Z: number,
): { latDeg: number; lonDeg: number; hMeters: number } {
  const p = Math.sqrt(X * X + Y * Y);
  const lon = Math.atan2(Y, X);

  const theta = Math.atan2(Z * WGS84_A, p * WGS84_B);
  const st = Math.sin(theta);
  const ct = Math.cos(theta);

  const lat = Math.atan2(
    Z + WGS84_EP2 * WGS84_B * st * st * st,
    p - WGS84_E2 * WGS84_A * ct * ct * ct,
  );

  const sinLat = Math.sin(lat);
  const N =
    WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const h = p / Math.cos(lat) - N;

  return {
    latDeg: radToDeg(lat),
    lonDeg: radToDeg(lon),
    hMeters: h,
  };
}

/* ---------------------------------------------------------
   Closest point on a 2D segment in ENU
--------------------------------------------------------- */
function pointSegmentClosestPoint2DwithU(
  P: ENUPoint,
  A: ENUPoint,
  B: ENUPoint,
): { d2: number; closestENU: ENUPoint } {
  const ABx = B.e - A.e;
  const ABy = B.n - A.n;
  const APx = P.e - A.e;
  const APy = P.n - A.n;

  const denom = ABx * ABx + ABy * ABy;

  let t = 0;
  if (denom !== 0) {
    t = (APx * ABx + APy * ABy) / denom;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }

  const Ce = A.e + t * (B.e - A.e);
  const Cn = A.n + t * (B.n - A.n);
  const Cu = A.u + t * (B.u - A.u);

  const dx = P.e - Ce;
  const dy = P.n - Cn;
  const d2 = dx * dx + dy * dy;

  return { d2, closestENU: { e: Ce, n: Cn, u: Cu } };
}

/* ---------------------------------------------------------
   Utils
--------------------------------------------------------- */
function normalizeLonLat(p: GeoPoint): GeoPoint {
  let lon = p.lon;
  lon = ((lon + 540) % 360) - 180; // wrap to [-180,180)
  return { lat: p.lat, lon };
}

function degToRad(d: number): number {
  return (d * Math.PI) / 180;
}

function radToDeg(r: number): number {
  return (r * 180) / Math.PI;
}
