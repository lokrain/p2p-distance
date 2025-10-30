"use client";

import type React from "react";
import {
  useRef,
  useEffect,
  useState,
  useCallback,
  useImperativeHandle,
  forwardRef,
} from "react";

import type { GeoPoint } from "@/lib/geo-utils";
import { calculateGeoCentroid, haversineMeters } from "@/lib/geo-utils";
import { pointToPolygonBoundarySnap } from "@/lib/geo-distance";

const POINT_RADIUS = 6;
const DRAG_COOLDOWN_MS = 200;

// Web Mercator max latitude (beyond this projection blows up)
const MAX_MERCATOR_LAT = 85.05112878;

interface ViewportBounds {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

interface Viewport {
  offsetX: number;
  offsetY: number;
  scale: number;
}

type DraggingState =
  | { type: "user"; index: number }
  | { type: "polygon"; index: number }
  | { type: "centroid" }
  | null;

export interface GeoPolygonCanvasRef {
  getCurrentViewport: () => {
    center: GeoPoint;
    bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
  };
}

interface GeoPolygonCanvasProps {
  polygonPoints: GeoPoint[];
  userPoints: GeoPoint[];
  onCanvasClick: (point: GeoPoint) => void;
  onPointUpdate: (index: number, point: GeoPoint) => void;
  onPolygonVertexUpdate: (index: number, point: GeoPoint) => void;
  onPointRemove?: (index: number) => void;
  onViewportReady?: (viewport: {
    center: GeoPoint;
    scale: number;
    bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
  }) => void;
  onViewportChange?: (viewport: {
    center: GeoPoint;
    scale: number;
    bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
  }) => void;
}

/* ------------------------------------------------------------------
   Web Mercator projection helpers
   lat -> y:
     yNorm = (1 - ln(tan(lat)+sec(lat))/π)/2
     (lat in radians, clamped to ±85.05112878)
   lon -> x:
     xNorm = (lon + 180)/360
   Then scale xNorm,yNorm to [0,width]x[0,height].

   Inverse:
     lon = xNorm*360 - 180
     latRad = atan(sinh(π*(1-2*yNorm)))
-------------------------------------------------------------------*/

function clampMercatorLat(latDeg: number): number {
  if (latDeg > MAX_MERCATOR_LAT) return MAX_MERCATOR_LAT;
  if (latDeg < -MAX_MERCATOR_LAT) return -MAX_MERCATOR_LAT;
  return latDeg;
}

function geoToScreenRaw(
  geo: GeoPoint,
  width: number,
  height: number,
): { x: number; y: number } {
  const lonNorm = (geo.lon + 180) / 360;

  const latClamped = clampMercatorLat(geo.lat);
  const latRad = (latClamped * Math.PI) / 180;
  // mercator Y in [0,1]
  const yNorm =
    (1 -
      Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) /
    2;

  const x = lonNorm * width;
  const y = yNorm * height;
  return { x, y };
}

function screenToGeoRaw(
  pt: { x: number; y: number },
  width: number,
  height: number,
): GeoPoint {
  const xNorm = pt.x / width;
  const yNorm = pt.y / height;

  const lon = xNorm * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * yNorm)));
  const lat = (latRad * 180) / Math.PI;

  return { lat, lon };
}

/**
 * Format meters → nice label.
 */
function formatDistance(meters: number): string {
  if (meters < 1000) {
    return `${meters.toFixed(1)} m`;
  }
  return `${(meters / 1000).toFixed(2)} km`;
}

/**
 * Prevent the dashed measurement segment from jumping across ±180.
 * If point P and snap Q differ in longitude by >180°, wrap Q by ±360.
 * This is purely visual. Does not mutate data.
 */
function adjustLonForVisual(p: GeoPoint, q: GeoPoint): GeoPoint {
  let qLon = q.lon;
  const dLon = qLon - p.lon;
  if (dLon > 180) qLon -= 360;
  else if (dLon < -180) qLon += 360;
  return { lat: q.lat, lon: qLon };
}

export const GeoPolygonCanvas = forwardRef<GeoPolygonCanvasRef, GeoPolygonCanvasProps>(
  (
    {
      polygonPoints,
      userPoints,
      onCanvasClick,
      onPointUpdate,
      onPolygonVertexUpdate,
      onPointRemove,
      onViewportReady,
      onViewportChange,
    },
    ref,
  ) => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    const [hoveredPointIndex, setHoveredPointIndex] = useState<number | null>(
      null,
    );
    const [draggingState, setDraggingState] = useState<DraggingState>(null);
    const [hoveredPolygonVertex, setHoveredPolygonVertex] = useState<number | null>(
      null,
    );
    const [hoveredCentroid, setHoveredCentroid] = useState(false);

    const [viewport, setViewport] = useState<Viewport>({
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    });

    const [isPanning, setIsPanning] = useState(false);
    const [lastPanPos, setLastPanPos] = useState<{ x: number; y: number } | null>(
      null,
    );

    const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
    const [mapImage, setMapImage] = useState<HTMLImageElement | null>(null);

    const [lastCentroidPos, setLastCentroidPos] = useState<GeoPoint | null>(
      null,
    );

    const [isInitialized, setIsInitialized] = useState(false);
    const [lastDragEndTime, setLastDragEndTime] = useState<number>(0);

    // default viewport center (~Bulgaria)
    const [desiredCenter] = useState<GeoPoint>({ lat: 42.7, lon: 25.5 });
    const [desiredScale] = useState<number>(3);

    const lastDimensionChangeTime = useRef<number>(0);
    const dimensionStabilityTimer = useRef<NodeJS.Timeout | null>(null);

    /* ---------------- Background world raster ---------------- */
    useEffect(() => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = "/world-map-atlas-subtle-beige-vintage-style.jpg";
      img.onload = () => setMapImage(img);
    }, []);

    /* ---------------- Coordinate transforms w/ pan+zoom -------- */
    const screenToWorld = useCallback(
      (screenX: number, screenY: number): GeoPoint => {
        const worldX = (screenX - viewport.offsetX) / viewport.scale;
        const worldY = (screenY - viewport.offsetY) / viewport.scale;
        return screenToGeoRaw(
          { x: worldX, y: worldY },
          dimensions.width,
          dimensions.height,
        );
      },
      [viewport, dimensions],
    );

    const worldToScreen = useCallback(
      (geo: GeoPoint) => {
        const worldPos = geoToScreenRaw(geo, dimensions.width, dimensions.height);
        return {
          x: worldPos.x * viewport.scale + viewport.offsetX,
          y: worldPos.y * viewport.scale + viewport.offsetY,
        };
      },
      [viewport, dimensions],
    );

    /* ---------------- Visible bounds for parent ---------------- */
    const getVisibleBounds = useCallback((): ViewportBounds => {
      if (dimensions.width === 0 || dimensions.height === 0) {
        return {
          minLat: -MAX_MERCATOR_LAT,
          maxLat: MAX_MERCATOR_LAT,
          minLon: -180,
          maxLon: 180,
        };
      }

      const topLeft = screenToWorld(0, 0);
      const bottomRight = screenToWorld(dimensions.width, dimensions.height);

      return {
        minLat: Math.max(-MAX_MERCATOR_LAT, Math.min(topLeft.lat, bottomRight.lat)),
        maxLat: Math.min(MAX_MERCATOR_LAT, Math.max(topLeft.lat, bottomRight.lat)),
        minLon: Math.max(-180, Math.min(topLeft.lon, bottomRight.lon)),
        maxLon: Math.min(180, Math.max(topLeft.lon, bottomRight.lon)),
      };
    }, [dimensions, screenToWorld]);

    /* ---------------- Initial viewport setup ------------------- */
    useEffect(() => {
      if (dimensions.width > 0 && dimensions.height > 0 && !isInitialized) {
        const centerScreen = geoToScreenRaw(
          desiredCenter,
          dimensions.width,
          dimensions.height,
        );
        const offsetX =
          dimensions.width / 2 - centerScreen.x * desiredScale;
        const offsetY =
          dimensions.height / 2 - centerScreen.y * desiredScale;

        const newViewport = {
          offsetX,
          offsetY,
          scale: desiredScale,
        };

        setViewport(newViewport);

        lastDimensionChangeTime.current = Date.now();

        if (dimensionStabilityTimer.current) {
          clearTimeout(dimensionStabilityTimer.current);
        }

        // defer firing onViewportReady until layout stabilizes
        dimensionStabilityTimer.current = setTimeout(() => {
          const timeSinceLast = Date.now() - lastDimensionChangeTime.current;
          if (timeSinceLast >= 500) {
            setIsInitialized(true);

            if (onViewportReady) {
              const screenToWorldDirect = (sx: number, sy: number): GeoPoint => {
                const wX = (sx - newViewport.offsetX) / newViewport.scale;
                const wY = (sy - newViewport.offsetY) / newViewport.scale;
                return screenToGeoRaw(
                  { x: wX, y: wY },
                  dimensions.width,
                  dimensions.height,
                );
              };

              const tl = screenToWorldDirect(0, 0);
              const br = screenToWorldDirect(dimensions.width, dimensions.height);

              const bounds = {
                minLat: Math.max(-MAX_MERCATOR_LAT, Math.min(tl.lat, br.lat)),
                maxLat: Math.min(MAX_MERCATOR_LAT, Math.max(tl.lat, br.lat)),
                minLon: Math.max(-180, Math.min(tl.lon, br.lon)),
                maxLon: Math.min(180, Math.max(tl.lon, br.lon)),
              };

              onViewportReady({
                center: desiredCenter,
                scale: desiredScale,
                bounds,
              });
            }
          }
        }, 550);
      }

      return () => {
        if (dimensionStabilityTimer.current) {
          clearTimeout(dimensionStabilityTimer.current);
        }
      };
    }, [
      dimensions,
      desiredCenter,
      desiredScale,
      isInitialized,
      onViewportReady,
    ]);

    /* ---------------- Pan/zoom constraints --------------------- */
    const constrainViewport = useCallback(
      (next: Viewport): Viewport => {
        if (dimensions.width === 0 || dimensions.height === 0) return next;

        // clamp zoom
        const minZoom = 1; // don't allow seeing "beyond the world"
        const constrainedScale = Math.max(minZoom, Math.min(10, next.scale));

        // In mercator, our "world" in raw space is [0..width] x [0..height]
        const worldWidthPx = dimensions.width * constrainedScale;
        const worldHeightPx = dimensions.height * constrainedScale;

        const maxOffsetX = 0;
        const minOffsetX = dimensions.width - worldWidthPx;
        const maxOffsetY = 0;
        const minOffsetY = dimensions.height - worldHeightPx;

        let newOffsetX = next.offsetX;
        let newOffsetY = next.offsetY;

        if (worldWidthPx > dimensions.width) {
          newOffsetX = Math.max(minOffsetX, Math.min(maxOffsetX, newOffsetX));
        } else {
          newOffsetX = (dimensions.width - worldWidthPx) / 2;
        }

        if (worldHeightPx > dimensions.height) {
          newOffsetY = Math.max(minOffsetY, Math.min(maxOffsetY, newOffsetY));
        } else {
          newOffsetY = (dimensions.height - worldHeightPx) / 2;
        }

        return {
          offsetX: newOffsetX,
          offsetY: newOffsetY,
          scale: constrainedScale,
        };
      },
      [dimensions],
    );

    /* ---------------- Scroll zoom handler ---------------------- */
    const handleWheel = useCallback(
      (e: WheelEvent) => {
        e.preventDefault();
        const canvas = canvasRef.current;
        if (!canvas) return;

        const rect = canvas.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;
        const mouseY = e.clientY - rect.top;

        // geo before zoom
        const worldBefore = screenToWorld(mouseX, mouseY);

        const zoomFactor = e.deltaY > 0 ? 0.9 : 1.1;
        const newScale = viewport.scale * zoomFactor;

        // world coords after zoom at same screen pixel
        const wXAfter = (mouseX - viewport.offsetX) / newScale;
        const wYAfter = (mouseY - viewport.offsetY) / newScale;
        const worldAfter = screenToGeoRaw(
          { x: wXAfter, y: wYAfter },
          dimensions.width,
          dimensions.height,
        );

        const beforePx = geoToScreenRaw(
          worldBefore,
          dimensions.width,
          dimensions.height,
        );
        const afterPx = geoToScreenRaw(
          worldAfter,
          dimensions.width,
          dimensions.height,
        );

        const newOffsetX =
          viewport.offsetX + (afterPx.x - beforePx.x) * newScale;
        const newOffsetY =
          viewport.offsetY + (afterPx.y - beforePx.y) * newScale;

        const constrained = constrainViewport({
          offsetX: newOffsetX,
          offsetY: newOffsetY,
          scale: newScale,
        });

        setViewport(constrained);
      },
      [viewport, screenToWorld, dimensions, constrainViewport],
    );

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      canvas.addEventListener("wheel", handleWheel, { passive: false });
      return () => canvas.removeEventListener("wheel", handleWheel);
    }, [handleWheel]);

    /* ---------------- Click-to-add handler --------------------- */
    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLCanvasElement>) => {
        if (isPanning || e.button === 2) return;

        const timeSinceLastDrag = Date.now() - lastDragEndTime;
        if (timeSinceLastDrag < DRAG_COOLDOWN_MS) return;

        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const screenX = e.clientX - rect.left;
        const screenY = e.clientY - rect.top;
        const geoPos = screenToWorld(screenX, screenY);

        // Block click if we hit polygon vertex (<50 m)
        for (let i = 0; i < polygonPoints.length; i++) {
          if (haversineMeters(polygonPoints[i], geoPos) < 50) return;
        }

        // Block click if we hit existing user marker
        for (let i = 0; i < userPoints.length; i++) {
          if (haversineMeters(userPoints[i], geoPos) < 50) return;
        }

        onCanvasClick(geoPos);
      },
      [
        isPanning,
        lastDragEndTime,
        polygonPoints,
        userPoints,
        onCanvasClick,
        screenToWorld,
      ],
    );

    /* ---------------- Mouse move: hover / drag / pan ----------- */
    const handleMouseMove = useCallback(
      (e: React.MouseEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!canvas) return;

        const rect = canvas.getBoundingClientRect();
        const screenX = e.clientX - rect.left;
        const screenY = e.clientY - rect.top;

        // PAN (right button hold)
        if (isPanning && lastPanPos) {
          const dx = screenX - lastPanPos.x;
          const dy = screenY - lastPanPos.y;

          const constrained = constrainViewport({
            ...viewport,
            offsetX: viewport.offsetX + dx,
            offsetY: viewport.offsetY + dy,
            scale: viewport.scale,
          });

          setViewport(constrained);
          setLastPanPos({ x: screenX, y: screenY });
          return;
        }

        const geoPos = screenToWorld(screenX, screenY);

        // DRAG active: move whichever we're dragging
        if (draggingState) {
          if (draggingState.type === "user") {
            onPointUpdate(draggingState.index, geoPos);
          } else if (draggingState.type === "polygon") {
            onPolygonVertexUpdate(draggingState.index, geoPos);
          } else if (
            draggingState.type === "centroid" &&
            lastCentroidPos
          ) {
            // dragging centroid moves whole polygon
            const dLat = geoPos.lat - lastCentroidPos.lat;
            const dLon = geoPos.lon - lastCentroidPos.lon;
            polygonPoints.forEach((p, idx) => {
              onPolygonVertexUpdate(idx, {
                lat: p.lat + dLat,
                lon: p.lon + dLon,
              });
            });
            setLastCentroidPos(geoPos);
          }
          return;
        }

        // NO DRAG: HOVER logic (show grab cursor + tooltip targets)
        if (polygonPoints.length > 0) {
          const centroid = calculateGeoCentroid(polygonPoints);
          if (haversineMeters(centroid, geoPos) < 50) {
            setHoveredCentroid(true);
            setHoveredPolygonVertex(null);
            setHoveredPointIndex(null);
            return;
          }
        }
        setHoveredCentroid(false);

        let polyHit: number | null = null;
        for (let i = 0; i < polygonPoints.length; i++) {
          if (haversineMeters(polygonPoints[i], geoPos) < 50) {
            polyHit = i;
            break;
          }
        }
        setHoveredPolygonVertex(polyHit);

        let userHit: number | null = null;
        if (polyHit === null) {
          for (let i = 0; i < userPoints.length; i++) {
            if (haversineMeters(userPoints[i], geoPos) < 50) {
              userHit = i;
              break;
            }
          }
        }
        setHoveredPointIndex(userHit);
      },
      [
        isPanning,
        lastPanPos,
        constrainViewport,
        viewport,
        draggingState,
        lastCentroidPos,
        polygonPoints,
        userPoints,
        onPointUpdate,
        onPolygonVertexUpdate,
        screenToWorld,
      ],
    );

    /* ---------------- Mouse down: start drag / start pan ------- */
    const handleMouseDown = useCallback(
      (e: React.MouseEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!canvas) return;

        const rect = canvas.getBoundingClientRect();
        const screenX = e.clientX - rect.left;
        const screenY = e.clientY - rect.top;

        // right click -> start pan
        if (e.button === 2) {
          setIsPanning(true);
          setLastPanPos({ x: screenX, y: screenY });
          e.preventDefault();
          return;
        }

        // LEFT click -> check draggable targets in priority order:
        const geoPos = screenToWorld(screenX, screenY);

        // centroid drag
        if (polygonPoints.length > 0) {
          const centroid = calculateGeoCentroid(polygonPoints);
          if (haversineMeters(centroid, geoPos) < 50) {
            setDraggingState({ type: "centroid" });
            setLastCentroidPos(centroid);
            return;
          }
        }

        // polygon vertex drag
        for (let i = 0; i < polygonPoints.length; i++) {
          if (haversineMeters(polygonPoints[i], geoPos) < 50) {
            setDraggingState({ type: "polygon", index: i });
            return;
          }
        }

        // user point drag
        for (let i = 0; i < userPoints.length; i++) {
          if (haversineMeters(userPoints[i], geoPos) < 50) {
            setDraggingState({ type: "user", index: i });
            return;
          }
        }
      },
      [polygonPoints, userPoints, screenToWorld],
    );

    /* ---------------- Mouse up / leave cleanup ----------------- */
    const handleMouseUp = useCallback(() => {
      if (draggingState !== null) {
        setLastDragEndTime(Date.now());
      }
      setDraggingState(null);
      setIsPanning(false);
      setLastPanPos(null);
      setLastCentroidPos(null);
    }, [draggingState]);

    const handleMouseLeave = useCallback(() => {
      setHoveredPointIndex(null);
      setHoveredPolygonVertex(null);
      setHoveredCentroid(false);
      setDraggingState(null);
      setIsPanning(false);
      setLastPanPos(null);
      setLastCentroidPos(null);
    }, []);

    /* ---------------- Right click remove user point  ----------- */
    const handleContextMenu = useCallback(
      (e: React.MouseEvent<HTMLCanvasElement>) => {
        e.preventDefault();
        if (!onPointRemove) return;

        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();

        const screenX = e.clientX - rect.left;
        const screenY = e.clientY - rect.top;
        const geoPos = screenToWorld(screenX, screenY);

        // Only remove user points, not polygon vertices/centroid
        for (let i = 0; i < userPoints.length; i++) {
          if (haversineMeters(userPoints[i], geoPos) < 50) {
            onPointRemove(i);
            return;
          }
        }
      },
      [onPointRemove, userPoints, screenToWorld],
    );

    /* ---------------- Cursor style + tooltip text -------------- */
    const getCursorStyle = () => {
      if (isPanning) return "grabbing";
      if (draggingState) return "grabbing";
      if (
        hoveredPointIndex !== null ||
        hoveredPolygonVertex !== null ||
        hoveredCentroid
      )
        return "grab";
      return "crosshair";
    };

    const getTooltipContent = () => {
      if (hoveredCentroid && polygonPoints.length > 0) {
        const c = calculateGeoCentroid(polygonPoints);
        return `Centroid - Lat: ${c.lat.toFixed(4)}°, Lon: ${c.lon.toFixed(
          4,
        )}°`;
      }
      if (
        hoveredPointIndex !== null &&
        hoveredPointIndex < userPoints.length
      ) {
        const pt = userPoints[hoveredPointIndex];
        if (pt) {
          return `Lat: ${pt.lat.toFixed(4)}°, Lon: ${pt.lon.toFixed(4)}°`;
        }
      }
      if (
        hoveredPolygonVertex !== null &&
        hoveredPolygonVertex < polygonPoints.length
      ) {
        const pt = polygonPoints[hoveredPolygonVertex];
        if (pt) {
          return `Lat: ${pt.lat.toFixed(4)}°, Lon: ${pt.lon.toFixed(4)}°`;
        }
      }
      return null;
    };

    const tooltipContent = getTooltipContent();

    /* ---------------- Resize observer -------------------------- */
    const resizeCanvas = useCallback(() => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const rect = container.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;

      canvas.width = rect.width * dpr;
      canvas.height = rect.height * dpr;
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;

      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.scale(dpr, dpr);
      }

      setDimensions({ width: rect.width, height: rect.height });
      lastDimensionChangeTime.current = Date.now();
    }, []);

    useEffect(() => {
      resizeCanvas();
      window.addEventListener("resize", resizeCanvas);
      return () => window.removeEventListener("resize", resizeCanvas);
    }, [resizeCanvas]);

    /* ---------------- Notify parent on viewport change ---------- */
    useEffect(() => {
      if (!isInitialized) return;
      if (!onViewportChange) return;

      const centerX = dimensions.width / 2;
      const centerY = dimensions.height / 2;
      const center = screenToWorld(centerX, centerY);
      const bounds = getVisibleBounds();

      onViewportChange({
        center,
        scale: viewport.scale,
        bounds,
      });
    }, [
      viewport,
      dimensions,
      isInitialized,
      getVisibleBounds,
      screenToWorld,
      onViewportChange,
    ]);

    /* ---------------- Main draw loop --------------------------- */
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas || dimensions.width === 0) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const rect = canvas.getBoundingClientRect();
      ctx.clearRect(0, 0, rect.width, rect.height);

      ctx.save();

      /* --- world raster background --- */
      if (mapImage) {
        ctx.globalAlpha = 0.15;
        const mapWidth = dimensions.width * viewport.scale;
        const mapHeight = dimensions.height * viewport.scale;
        ctx.drawImage(
          mapImage,
          viewport.offsetX,
          viewport.offsetY,
          mapWidth,
          mapHeight,
        );
        ctx.globalAlpha = 1;
      }

      /* --- world outline (±85.0511, ±180) --- */
      const worldTop: GeoPoint = { lat: MAX_MERCATOR_LAT, lon: -180 };
      const worldRight: GeoPoint = { lat: MAX_MERCATOR_LAT, lon: 180 };
      const worldBottom: GeoPoint = { lat: -MAX_MERCATOR_LAT, lon: 180 };
      const worldLeft: GeoPoint = { lat: -MAX_MERCATOR_LAT, lon: -180 };

      const topLeft = worldToScreen(worldTop);
      const topRight = worldToScreen(worldRight);
      const bottomRight = worldToScreen(worldBottom);
      const bottomLeft = worldToScreen(worldLeft);

      ctx.beginPath();
      ctx.moveTo(topLeft.x, topLeft.y);
      ctx.lineTo(topRight.x, topRight.y);
      ctx.lineTo(bottomRight.x, bottomRight.y);
      ctx.lineTo(bottomLeft.x, bottomLeft.y);
      ctx.closePath();
      ctx.strokeStyle = "oklch(0.65 0.19 45)";
      ctx.lineWidth = 4;
      ctx.stroke();

      /* --- graticule lines: parallels & meridians --- */
      ctx.strokeStyle = "oklch(0.7 0.01 264 / 0.3)";
      ctx.lineWidth = 0.5;

      for (let lat = -80; lat <= 80; lat += 20) {
        const sGeo: GeoPoint = { lat, lon: -180 };
        const eGeo: GeoPoint = { lat, lon: 180 };
        const s = worldToScreen(sGeo);
        const e2 = worldToScreen(eGeo);

        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(e2.x, e2.y);
        ctx.stroke();
      }

      for (let lon = -180; lon <= 180; lon += 30) {
        const sGeo: GeoPoint = { lat: -80, lon };
        const eGeo: GeoPoint = { lat: 80, lon };
        const s = worldToScreen(sGeo);
        const e2 = worldToScreen(eGeo);

        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(e2.x, e2.y);
        ctx.stroke();
      }

      // Equator / Prime Meridian emphasis
      ctx.strokeStyle = "oklch(0.6 0.02 264 / 0.4)";
      ctx.lineWidth = 1;

      const eqStart = worldToScreen({ lat: 0, lon: -180 });
      const eqEnd = worldToScreen({ lat: 0, lon: 180 });
      ctx.beginPath();
      ctx.moveTo(eqStart.x, eqStart.y);
      ctx.lineTo(eqEnd.x, eqEnd.y);
      ctx.stroke();

      const pmStart = worldToScreen({ lat: -80, lon: 0 });
      const pmEnd = worldToScreen({ lat: 80, lon: 0 });
      ctx.beginPath();
      ctx.moveTo(pmStart.x, pmStart.y);
      ctx.lineTo(pmEnd.x, pmEnd.y);
      ctx.stroke();

      /* --- polygon region (fill, outline, handles, centroid) --- */
      if (polygonPoints.length > 0) {
        // polygon fill/outline
        ctx.beginPath();
        const firstScreen = worldToScreen(polygonPoints[0]);
        ctx.moveTo(firstScreen.x, firstScreen.y);
        for (let i = 1; i < polygonPoints.length; i++) {
          const sp = worldToScreen(polygonPoints[i]);
          ctx.lineTo(sp.x, sp.y);
        }
        ctx.closePath();
        ctx.fillStyle = "oklch(0.45 0.15 264 / 0.15)";
        ctx.fill();
        ctx.strokeStyle = "oklch(0.45 0.15 264)";
        ctx.lineWidth = 2;
        ctx.stroke();

        // polygon vertices
        polygonPoints.forEach((p, idx) => {
          const sp = worldToScreen(p);
          const isHovered = idx === hoveredPolygonVertex;
          const isDragging =
            draggingState?.type === "polygon" &&
            draggingState.index === idx;

          ctx.beginPath();
          ctx.arc(sp.x, sp.y, isHovered || isDragging ? 6 : 4, 0, Math.PI * 2);
          ctx.fillStyle =
            isHovered || isDragging
              ? "oklch(0.55 0.18 264)"
              : "oklch(0.45 0.15 264)";
          ctx.fill();
          ctx.strokeStyle = "oklch(0.98 0.002 264)";
          ctx.lineWidth = 2;
          ctx.stroke();
        });

        // centroid marker
        const centroid = calculateGeoCentroid(polygonPoints);
        const cScr = worldToScreen(centroid);
        const isCentroidHovered = hoveredCentroid;
        const isCentroidDragging = draggingState?.type === "centroid";

        ctx.beginPath();
        ctx.arc(
          cScr.x,
          cScr.y,
          isCentroidHovered || isCentroidDragging ? 8 : 6,
          0,
          Math.PI * 2,
        );
        ctx.fillStyle = isCentroidHovered || isCentroidDragging
          ? "oklch(0.65 0.18 145)"
          : "oklch(0.6 0.15 145)";
        ctx.fill();
        ctx.strokeStyle = "oklch(0.98 0.002 264)";
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cScr.x, cScr.y, 2, 0, Math.PI * 2);
        ctx.fillStyle = "oklch(0.98 0.002 264)";
        ctx.fill();
      }

      /* --- user points + dashed distance to polygon boundary ---- */
      userPoints.forEach((p, idx) => {
        const isHovered = idx === hoveredPointIndex;
        const isDragging =
          draggingState?.type === "user" &&
          draggingState.index === idx;

        const pScr = worldToScreen(p);

        if (polygonPoints.length > 0) {
          // distance + snap on boundary
          const snapRes = pointToPolygonBoundarySnap(p, polygonPoints);
          const closestLL = snapRes.closestBoundaryPoint;
          const visualClosest = adjustLonForVisual(p, closestLL);

          const snapScr = worldToScreen(visualClosest);

          // dashed line
          ctx.beginPath();
          ctx.moveTo(pScr.x, pScr.y);
          ctx.lineTo(snapScr.x, snapScr.y);
          ctx.strokeStyle = isHovered || isDragging
            ? "oklch(0.6 0.12 200 / 0.8)"
            : "oklch(0.6 0.12 200 / 0.4)";
          ctx.lineWidth = isHovered || isDragging ? 2 : 1.5;
          ctx.setLineDash([5, 5]);
          ctx.stroke();
          ctx.setLineDash([]);

          // snap marker
          ctx.beginPath();
          ctx.arc(
            snapScr.x,
            snapScr.y,
            isHovered || isDragging ? 5 : 4,
            0,
            Math.PI * 2,
          );
          ctx.fillStyle = "oklch(0.6 0.12 200)";
          ctx.fill();
          ctx.strokeStyle = "oklch(0.98 0.002 264)";
          ctx.lineWidth = 2;
          ctx.stroke();

          // distance label at midpoint
          const midX = (pScr.x + snapScr.x) / 2;
          const midY = (pScr.y + snapScr.y) / 2;
          const label = formatDistance(snapRes.boundaryDistanceMeters);

          ctx.font = isHovered || isDragging
            ? '13px "Geist Mono", monospace'
            : '12px "Geist Mono", monospace';
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";

          const metrics = ctx.measureText(label);
          const padding = 6;
          const bgWidth = metrics.width + padding * 2;
          const bgHeight = isHovered || isDragging ? 22 : 20;

          ctx.fillStyle = isHovered || isDragging
            ? "oklch(0.25 0.02 264 / 0.85)"
            : "oklch(0.3 0.02 264 / 0.75)";
          ctx.fillRect(
            midX - bgWidth / 2,
            midY - bgHeight / 2,
            bgWidth,
            bgHeight,
          );

          ctx.fillStyle = "oklch(0.98 0.002 264)";
          ctx.fillText(label, midX, midY);
        }

        // finally the user point marker itself
        ctx.beginPath();
        ctx.arc(pScr.x, pScr.y, POINT_RADIUS, 0, Math.PI * 2);
        ctx.fillStyle = isHovered || isDragging
          ? "oklch(0.75 0.12 145 / 0.7)"
          : "oklch(0.75 0.12 145 / 0.5)";
        ctx.fill();
        ctx.strokeStyle = isHovered || isDragging
          ? "oklch(0.5 0.15 145)"
          : "oklch(0.55 0.13 145)";
        ctx.lineWidth = 2;
        ctx.stroke();
      });

      ctx.restore();
    }, [
      polygonPoints,
      userPoints,
      hoveredPointIndex,
      hoveredPolygonVertex,
      hoveredCentroid,
      draggingState,
      viewport,
      dimensions,
      worldToScreen,
      mapImage,
    ]);

    /* ---------------- expose viewport via ref ------------------ */
    useImperativeHandle(ref, () => ({
      getCurrentViewport: () => {
        const centerX = dimensions.width / 2;
        const centerY = dimensions.height / 2;
        const center = screenToWorld(centerX, centerY);
        const bounds = getVisibleBounds();
        return { center, bounds };
      },
    }));

    /* ---------------- render root + tooltip -------------------- */
    return (
      <div ref={containerRef} className="relative h-full w-full select-none">
        <canvas
          ref={canvasRef}
          onClick={handleClick}
          onMouseMove={handleMouseMove}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseLeave}
          onContextMenu={handleContextMenu}
          className="h-full w-full"
          style={{ cursor: getCursorStyle() }}
        />
        {tooltipContent && (
          <div className="pointer-events-none absolute left-4 top-4 rounded-md bg-background/90 px-3 py-2 font-mono text-sm text-foreground shadow-lg backdrop-blur-sm">
            {tooltipContent}
          </div>
        )}
      </div>
    );
  },
);

GeoPolygonCanvas.displayName = "GeoPolygonCanvas";
