"use client"

import type React from "react"

import { useRef, useEffect, useState, useCallback } from "react"
import type { Point } from "@/lib/polygon-types"
import { calculateDistanceToPolygon } from "@/lib/distance-calculator"

const POINT_RADIUS = 3

interface PolygonCanvasProps {
  polygonPoints: Point[]
  userPoints: Point[]
  onCanvasClick: (point: Point) => void
  onBoundsChange: (bounds: { width: number; height: number }) => void
  onPointUpdate: (index: number, point: Point) => void
  onPolygonVertexUpdate: (index: number, point: Point) => void
}

interface Viewport {
  offsetX: number
  offsetY: number
  scale: number
}

type DraggingState = { type: "user"; index: number } | { type: "polygon"; index: number } | null

export function PolygonCanvas({
  polygonPoints,
  userPoints,
  onCanvasClick,
  onBoundsChange,
  onPointUpdate,
  onPolygonVertexUpdate,
}: PolygonCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [hoveredPointIndex, setHoveredPointIndex] = useState<number | null>(null)
  const [draggingState, setDraggingState] = useState<DraggingState>(null)
  const [hoveredPolygonVertex, setHoveredPolygonVertex] = useState<number | null>(null)
  const [viewport, setViewport] = useState<Viewport>({ offsetX: 0, offsetY: 0, scale: 1 })
  const [isPanning, setIsPanning] = useState(false)
  const [lastPanPos, setLastPanPos] = useState<Point | null>(null)

  const screenToWorld = useCallback(
    (screenX: number, screenY: number): Point => {
      return {
        x: (screenX - viewport.offsetX) / viewport.scale,
        y: (screenY - viewport.offsetY) / viewport.scale,
      }
    },
    [viewport],
  )

  const worldToScreen = useCallback(
    (worldX: number, worldY: number): Point => {
      return {
        x: worldX * viewport.scale + viewport.offsetX,
        y: worldY * viewport.scale + viewport.offsetY,
      }
    },
    [viewport],
  )

  const resizeCanvas = useCallback(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    if (!canvas || !container) return

    const rect = container.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1

    canvas.width = rect.width * dpr
    canvas.height = rect.height * dpr
    canvas.style.width = `${rect.width}px`
    canvas.style.height = `${rect.height}px`

    const ctx = canvas.getContext("2d")
    if (ctx) {
      ctx.scale(dpr, dpr)
    }

    onBoundsChange({ width: rect.width, height: rect.height })
  }, [onBoundsChange])

  useEffect(() => {
    resizeCanvas()
    window.addEventListener("resize", resizeCanvas)
    return () => window.removeEventListener("resize", resizeCanvas)
  }, [resizeCanvas])

useEffect(() => {
  const canvas = canvasRef.current;
  if (!canvas || dimensions.width === 0) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const rect = canvas.getBoundingClientRect();
  ctx.clearRect(0, 0, rect.width, rect.height);

  ctx.save();

  // --- background raster map ---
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

  // --- world outline in Web Mercator bounds (±85.0511°, ±180°) ---
  const MAX_MERCATOR_LAT = 85.05112878;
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

  // --- graticule: parallels + meridians ---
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

  // emphasize equator and prime meridian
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

  // --- polygon region (fill, outline, handles, centroid) ---
  if (polygonPoints.length > 0) {
    // 1. main polygon path
    ctx.beginPath();
    const firstScreen = worldToScreen(polygonPoints[0]);
    ctx.moveTo(firstScreen.x, firstScreen.y);
    for (let i = 1; i < polygonPoints.length; i++) {
      const sp = worldToScreen(polygonPoints[i]);
      ctx.lineTo(sp.x, sp.y);
    }
    ctx.closePath();

    // 2. fill with even-odd rule to avoid ugly blobs on self-intersection
    ctx.fillStyle = "oklch(0.45 0.15 264 / 0.15)";
    ctx.fill("evenodd");

    // 3. stroke outer boundary thicker
    ctx.strokeStyle = "oklch(0.45 0.15 264)";
    ctx.lineWidth = 2;
    ctx.stroke();

    // 4. stroke each raw edge thin and semi-transparent
    ctx.save();
    ctx.strokeStyle = "oklch(0.45 0.15 264 / 0.4)";
    ctx.lineWidth = 1;
    for (let i = 0; i < polygonPoints.length; i++) {
      const a = polygonPoints[i];
      const b = polygonPoints[(i + 1) % polygonPoints.length];
      const aScr = worldToScreen(a);
      const bScr = worldToScreen(b);
      ctx.beginPath();
      ctx.moveTo(aScr.x, aScr.y);
      ctx.lineTo(bScr.x, bScr.y);
      ctx.stroke();
    }
    ctx.restore();

    // 5. vertex handles
    polygonPoints.forEach((p, idx) => {
      const sp = worldToScreen(p);
      const isHovered = idx === hoveredPolygonVertex;
      const isDragging =
        draggingState?.type === "polygon" &&
        draggingState.index === idx;

      ctx.beginPath();
      ctx.arc(
        sp.x,
        sp.y,
        isHovered || isDragging ? 6 : 4,
        0,
        Math.PI * 2,
      );
      ctx.fillStyle =
        isHovered || isDragging
          ? "oklch(0.55 0.18 264)"
          : "oklch(0.45 0.15 264)";
      ctx.fill();
      ctx.strokeStyle = "oklch(0.98 0.002 264)";
      ctx.lineWidth = 2;
      ctx.stroke();
    });

    // 6. centroid handle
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
    ctx.fillStyle =
      isCentroidHovered || isCentroidDragging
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

  // --- user points + dashed distance to polygon boundary ---
  userPoints.forEach((p, idx) => {
    const isHovered = idx === hoveredPointIndex;
    const isDragging =
      draggingState?.type === "user" &&
      draggingState.index === idx;

    const pScr = worldToScreen(p);

    if (polygonPoints.length > 0) {
      // nearest boundary snap on ellipsoid
      const snapRes = pointToPolygonBoundarySnap(p, polygonPoints);
      const closestLL = snapRes.closestBoundaryPoint;

      // avoid antimeridian jump in visualization
      const visualClosest = (() => {
        let qLon = closestLL.lon;
        const dLon = qLon - p.lon;
        if (dLon > 180) qLon -= 360;
        else if (dLon < -180) qLon += 360;
        return { lat: closestLL.lat, lon: qLon };
      })();

      const snapScr = worldToScreen(visualClosest);

      // dashed connector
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

      // snap point marker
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

      // label
      const midX = (pScr.x + snapScr.x) / 2;
      const midY = (pScr.y + snapScr.y) / 2;
      const distLabel = (() => {
        const m = snapRes.boundaryDistanceMeters;
        if (m < 1000) return `${m.toFixed(1)} m`;
        return `${(m / 1000).toFixed(2)} km`;
      })();

      ctx.font = isHovered || isDragging
        ? '13px "Geist Mono", monospace'
        : '12px "Geist Mono", monospace';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      const metrics = ctx.measureText(distLabel);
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
      ctx.fillText(distLabel, midX, midY);
    }

    // user point marker
    ctx.beginPath();
    ctx.arc(pScr.x, pScr.y, 6, 0, Math.PI * 2);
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


  const handleWheel = useCallback(
    (e: WheelEvent) => {
      e.preventDefault()
      const canvas = canvasRef.current
      if (!canvas) return

      const rect = canvas.getBoundingClientRect()
      const mouseX = e.clientX - rect.left
      const mouseY = e.clientY - rect.top

      const worldPosBefore = screenToWorld(mouseX, mouseY)

      const zoomFactor = e.deltaY > 0 ? 0.9 : 1.1
      const newScale = Math.max(0.1, Math.min(10, viewport.scale * zoomFactor))

      const worldPosAfter = {
        x: (mouseX - viewport.offsetX) / newScale,
        y: (mouseY - viewport.offsetY) / newScale,
      }

      const newOffsetX = viewport.offsetX + (worldPosAfter.x - worldPosBefore.x) * newScale
      const newOffsetY = viewport.offsetY + (worldPosAfter.y - worldPosBefore.y) * newScale

      setViewport({
        offsetX: newOffsetX,
        offsetY: newOffsetY,
        scale: newScale,
      })
    },
    [viewport, screenToWorld],
  )

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    canvas.addEventListener("wheel", handleWheel, { passive: false })
    return () => canvas.removeEventListener("wheel", handleWheel)
  }, [handleWheel])

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (isPanning || e.button === 2) return

      const canvas = canvasRef.current
      if (!canvas) return

      const rect = canvas.getBoundingClientRect()
      const screenX = e.clientX - rect.left
      const screenY = e.clientY - rect.top
      const worldPos = screenToWorld(screenX, screenY)

      for (let i = 0; i < polygonPoints.length; i++) {
        const point = polygonPoints[i]
        const distance = Math.sqrt((point.x - worldPos.x) ** 2 + (point.y - worldPos.y) ** 2)
        if (distance <= 6 / viewport.scale) {
          return
        }
      }

      // Check if clicking on an existing user point
      let clickedOnPoint = false
      for (let i = 0; i < userPoints.length; i++) {
        const point = userPoints[i]
        const distance = Math.sqrt((point.x - worldPos.x) ** 2 + (point.y - worldPos.y) ** 2)
        if (distance <= POINT_RADIUS / viewport.scale) {
          clickedOnPoint = true
          break
        }
      }

      // Only add new point if not clicking on existing point
      if (!clickedOnPoint) {
        onCanvasClick(worldPos)
      }
    },
    [onCanvasClick, userPoints, polygonPoints, isPanning, screenToWorld, viewport.scale],
  )

  const handleMouseMove = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas) return

      const rect = canvas.getBoundingClientRect()
      const screenX = e.clientX - rect.left
      const screenY = e.clientY - rect.top

      if (isPanning && lastPanPos) {
        const dx = screenX - lastPanPos.x
        const dy = screenY - lastPanPos.y
        setViewport((prev) => ({
          ...prev,
          offsetX: prev.offsetX + dx,
          offsetY: prev.offsetY + dy,
        }))
        setLastPanPos({ x: screenX, y: screenY })
        return
      }

      const worldPos = screenToWorld(screenX, screenY)

      if (draggingState) {
        if (draggingState.type === "user") {
          onPointUpdate(draggingState.index, worldPos)
        } else if (draggingState.type === "polygon") {
          onPolygonVertexUpdate(draggingState.index, worldPos)
        }
        return
      }

      let foundPolygonVertex: number | null = null
      for (let i = 0; i < polygonPoints.length; i++) {
        const point = polygonPoints[i]
        const distance = Math.sqrt((point.x - worldPos.x) ** 2 + (point.y - worldPos.y) ** 2)
        if (distance <= 6 / viewport.scale) {
          foundPolygonVertex = i
          break
        }
      }

      setHoveredPolygonVertex(foundPolygonVertex)

      // Check if hovering over any user point
      let foundUserPoint: number | null = null
      if (foundPolygonVertex === null) {
        for (let i = 0; i < userPoints.length; i++) {
          const point = userPoints[i]
          const distance = Math.sqrt((point.x - worldPos.x) ** 2 + (point.y - worldPos.y) ** 2)
          if (distance <= POINT_RADIUS / viewport.scale) {
            foundUserPoint = i
            break
          }
        }
      }

      setHoveredPointIndex(foundUserPoint)
    },
    [
      userPoints,
      polygonPoints,
      draggingState,
      onPointUpdate,
      onPolygonVertexUpdate,
      isPanning,
      lastPanPos,
      screenToWorld,
      viewport.scale,
    ],
  )

  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas) return

      const rect = canvas.getBoundingClientRect()
      const screenX = e.clientX - rect.left
      const screenY = e.clientY - rect.top

      if (e.button === 2) {
        setIsPanning(true)
        setLastPanPos({ x: screenX, y: screenY })
        e.preventDefault()
        return
      }

      const worldPos = screenToWorld(screenX, screenY)

      for (let i = 0; i < polygonPoints.length; i++) {
        const point = polygonPoints[i]
        const distance = Math.sqrt((point.x - worldPos.x) ** 2 + (point.y - worldPos.y) ** 2)
        if (distance <= 6 / viewport.scale) {
          setDraggingState({ type: "polygon", index: i })
          return
        }
      }

      // Check if clicking on a user point to start dragging
      for (let i = 0; i < userPoints.length; i++) {
        const point = userPoints[i]
        const distance = Math.sqrt((point.x - worldPos.x) ** 2 + (point.y - worldPos.y) ** 2)
        if (distance <= POINT_RADIUS / viewport.scale) {
          setDraggingState({ type: "user", index: i })
          break
        }
      }
    },
    [userPoints, polygonPoints, screenToWorld, viewport.scale],
  )

  const handleMouseUp = useCallback(() => {
    setDraggingState(null)
    setIsPanning(false)
    setLastPanPos(null)
  }, [])

  const handleMouseLeave = useCallback(() => {
    setHoveredPointIndex(null)
    setHoveredPolygonVertex(null)
    setDraggingState(null)
    setIsPanning(false)
    setLastPanPos(null)
  }, [])

  const handleContextMenu = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault()
  }, [])

  const getCursorStyle = () => {
    if (isPanning) return "grabbing"
    if (draggingState) return "grabbing"
    if (hoveredPointIndex !== null || hoveredPolygonVertex !== null) return "grab"
    return "crosshair"
  }

  return (
    <div ref={containerRef} className="h-full w-full">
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
    </div>
  )
}
