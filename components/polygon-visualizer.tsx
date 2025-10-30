"use client"

import { useState, useCallback, useRef } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { GeoPolygonCanvas, type GeoPolygonCanvasRef } from "@/components/geo-polygon-canvas"
import { generateGeoPolygon } from "@/lib/geo-polygon-generator"
import type { PolygonType } from "@/lib/polygon-types"
import type { GeoPoint } from "@/lib/geo-utils"

export function PolygonVisualizer() {
  const [pointCount, setPointCount] = useState(16)
  const [polygonType, setPolygonType] = useState<PolygonType>("convex")
  const [polygonPoints, setPolygonPoints] = useState<GeoPoint[]>([])
  const [userPoints, setUserPoints] = useState<GeoPoint[]>([])
  const [viewportCenter, setViewportCenter] = useState<GeoPoint>({ lat: 42.7, lon: 25.5 })
  const [viewportBounds, setViewportBounds] = useState<
    { minLat: number; maxLat: number; minLon: number; maxLon: number } | undefined
  >(undefined)

  const canvasRef = useRef<GeoPolygonCanvasRef>(null)

  const handleViewportReady = useCallback(
    (viewport: {
      center: GeoPoint
      scale: number
      bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number }
    }) => {
      setViewportCenter(viewport.center)
      setViewportBounds(viewport.bounds)
      const points = generateGeoPolygon(pointCount, polygonType, viewport.center, viewport.bounds)
      setPolygonPoints(points)
    },
    [pointCount, polygonType],
  )

  const handleViewportChange = useCallback(
    (viewport: {
      center: GeoPoint
      scale: number
      bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number }
    }) => {
      setViewportCenter(viewport.center)
      setViewportBounds(viewport.bounds)
    },
    [],
  )

  const handleGenerate = useCallback(() => {
    if (canvasRef.current) {
      const currentViewport = canvasRef.current.getCurrentViewport()
      const points = generateGeoPolygon(pointCount, polygonType, currentViewport.center, currentViewport.bounds)
      setPolygonPoints(points)
    } else {
      // Fallback to stored viewport if canvas ref not available
      const points = generateGeoPolygon(pointCount, polygonType, viewportCenter, viewportBounds)
      setPolygonPoints(points)
    }
  }, [pointCount, polygonType, viewportCenter, viewportBounds])

  const handleCanvasClick = useCallback((point: GeoPoint) => {
    setUserPoints((prev) => [...prev, point])
  }, [])

  const handlePointUpdate = useCallback((index: number, point: GeoPoint) => {
    setUserPoints((prev) => {
      const newPoints = [...prev]
      newPoints[index] = point
      return newPoints
    })
  }, [])

  const handleClearPoints = useCallback(() => {
    setUserPoints([])
  }, [])

  const handlePolygonVertexUpdate = useCallback((index: number, point: GeoPoint) => {
    setPolygonPoints((prev) => {
      const newPoints = [...prev]
      newPoints[index] = point
      return newPoints
    })
  }, [])

  const handlePointRemove = useCallback((index: number) => {
    setUserPoints((prev) => prev.filter((_, i) => i !== index))
  }, [])

  return (
    <div className="flex h-screen flex-col">
      {/* Navbar with title and controls */}
      <div className="flex items-center gap-4 border-b bg-background px-6 py-4">
        <h1 className="font-mono text-xl font-bold">Points to Polygon Distance</h1>

        <div className="ml-auto flex items-center gap-3">
          <Label htmlFor="point-count" className="text-sm">
            Points:
          </Label>
          <Input
            id="point-count"
            type="number"
            min={3}
            max={20}
            value={pointCount}
            onChange={(e) => setPointCount(Math.max(3, Number.parseInt(e.target.value) || 3))}
            className="w-20 font-mono"
          />

          <Label htmlFor="polygon-type" className="text-sm">
            Type:
          </Label>
          <Select value={polygonType} onValueChange={(value) => setPolygonType(value as PolygonType)}>
            <SelectTrigger id="polygon-type" className="w-40 font-mono">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="simple">Simple</SelectItem>
              <SelectItem value="convex">Convex</SelectItem>
              <SelectItem value="star">Star</SelectItem>
              <SelectItem value="self-intersecting">Self-Intersecting</SelectItem>
              <SelectItem value="random">Random</SelectItem>
            </SelectContent>
          </Select>

          <Button onClick={handleGenerate} className="font-mono">
            Generate
          </Button>

          {userPoints.length > 0 && (
            <Button onClick={handleClearPoints} variant="outline" className="font-mono bg-transparent">
              Clear ({userPoints.length})
            </Button>
          )}
        </div>
      </div>

      {/* Canvas takes remaining space */}
      <div className="flex-1 overflow-hidden">
        <GeoPolygonCanvas
          ref={canvasRef}
          polygonPoints={polygonPoints}
          userPoints={userPoints}
          onCanvasClick={handleCanvasClick}
          onPointUpdate={handlePointUpdate}
          onPolygonVertexUpdate={handlePolygonVertexUpdate}
          onPointRemove={handlePointRemove}
          onViewportReady={handleViewportReady}
          onViewportChange={handleViewportChange}
        />
      </div>
    </div>
  )
}
