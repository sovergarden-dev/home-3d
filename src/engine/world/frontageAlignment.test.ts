import { describe, expect, it } from "vitest";
import { EASTERN_CARRIAGEWAY } from "@/world/enrichment/boulevard";
import { planFocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { getHomeMassingPlan } from "@/world/enrichment/homeSurroundings";
import {
  pointInPolygon,
  surfaceBounds,
  surfaceIntersectionArea,
  surfaceContains,
  surfacePartitionCovers,
  validateSurfaceGeometry,
} from "@/world/geometry";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { footprintWalls } from "./houseGeometry";
import {
  boundsOverlap2d,
  computeRoadJunctionHulls,
  dedupeConsecutivePolylinePoints,
  offsetPolyline,
  resolveRoadStructure,
  resolveSidewalkWidths,
  ribbonQuadToSimplePolygons,
} from "./streetStyling";
import { getHomeUrbanInfillPlan } from "@/world/enrichment/homeInfill";
import type { PolygonGeometry, SurfaceGeometry } from "@/world/schema";

it("keeps every street-level wall behind the full surface carriageway, walkway and junction", () => {
  const world = HOME_NEIGHBORHOOD;
  const massing = getHomeMassingPlan()!;
  const plan = planFocalLandmarks(world, massing)!;
  const streets: PolygonGeometry[] = [];
  for (const road of world.roads) {
    if (!road.carriagewayWidth || resolveRoadStructure(road) !== "surface") continue;
    const line = dedupeConsecutivePolylinePoints(road.polylineENU);
    const widths = resolveSidewalkWidths(road);
    const left = offsetPolyline(line, road.carriagewayWidth / 2 + widths.leftMax);
    const right = offsetPolyline(line, -road.carriagewayWidth / 2 - widths.rightMax);
    for (let i = 1; i < line.length; i++) {
      streets.push(...ribbonQuadToSimplePolygons(left[i - 1]!, left[i]!, right[i]!, right[i - 1]!));
    }
  }
  for (const junction of computeRoadJunctionHulls(world.roads)) {
    if (resolveRoadStructure(junction.dominantRoad) === "surface") streets.push(junction.polygon);
  }
  const ribbons = streets.map((geometry) => ({ geometry, bounds: surfaceBounds(geometry) }));
  function overlaps(geometry: SurfaceGeometry) {
    const bounds = surfaceBounds(geometry);
    return ribbons.some(
      (strip) =>
        boundsOverlap2d(bounds, strip.bounds) &&
        surfaceIntersectionArea(geometry, strip.geometry) > 0.0001,
    );
  }
  expect(massing.items.filter((item) => overlaps(item.footprint)).length).toBeGreaterThan(200);
  const footprints = massing.items.map((item) => {
    const surface = plan.streetMassing.get(item.sourceBuildingId)?.footprint ?? item.footprint;
    if (surface !== item.footprint) {
      expect(validateSurfaceGeometry(surface)).toEqual([]);
      expect(surfaceContains(item.footprint, surface)).toBe(true);
    }
    return surface;
  });
  const massingIds = new Set(massing.items.map((item) => item.sourceBuildingId));
  for (const building of world.buildings) {
    if (
      building.hidden ||
      massingIds.has(building.localId) ||
      plan.yardFrontages.has(building.localId)
    )
      continue;
    const current = plan.streetBuildings.get(building.localId) ?? building;
    footprints.push(current.geometry);
    if (current.parts) {
      expect(
        surfacePartitionCovers(
          current.geometry,
          current.parts.map((part) => part.geometry),
        ),
      ).toBe(true);
    }
  }
  footprints.push(
    plan.bankCorner.footprint,
    plan.bankWing.footprint,
    plan.portal.footprint,
    plan.hall.footprint,
    plan.lobby.footprint,
    plan.service.footprint,
  );
  for (const shell of plan.frontages.shells) if (shell.minY < 2.2) footprints.push(shell.footprint);
  for (const item of getHomeUrbanInfillPlan(massing)!.items) footprints.push(item.geometry);
  expect(footprints.reduce((count, shape) => count + Number(overlaps(shape)), 0)).toBe(0);
});

describe("east-side shopfronts", () => {
  it("keeps the street walls parallel and behind the full walk while retaining the rear lots", () => {
    const world = HOME_NEIGHBORHOOD;
    const massing = getHomeMassingPlan()!;
    const plan = planFocalLandmarks(world, massing)!;
    const road = world.roads.find((r) => r.localId === EASTERN_CARRIAGEWAY)!;
    const [start, end] = road.polylineENU;
    const heading = Math.atan2(end![1] - start![1], end![0] - start![0]);
    const offset = (x: number, z: number) =>
      (z - start![1]) * Math.cos(heading) - (x - start![0]) * Math.sin(heading);
    const setbacks: number[] = [];
    const sources = new Map(
      world.buildings.map((building) => [building.localId, building.geometry]),
    );
    for (const item of massing.items) sources.set(item.sourceBuildingId, item.footprint);
    expect(plan.easternRow.size).toBe(6);
    expect(plan.easternMassing.size).toBe(6);
    const surfaces = [
      ...Array.from(plan.easternRow.values(), (building) => ({
        id: building.localId,
        geometry: building.geometry,
      })),
      ...Array.from(plan.easternMassing.values(), (item) => ({
        id: item.sourceBuildingId,
        geometry: item.footprint,
      })),
    ];
    for (const { id, geometry } of surfaces) {
      const source = sources.get(id)!;
      expect(validateSurfaceGeometry(geometry)).toHaveLength(0);
      expect(surfaceContains(source, geometry)).toBe(true);
      const walls = footprintWalls(geometry);
      const rearOffset = (shape: typeof geometry) =>
        Math.max(...footprintWalls(shape).map(({ ax, az }) => offset(ax, az)));
      expect(rearOffset(geometry)).toBeCloseTo(rearOffset(source), 6);
      const front = walls.filter(({ nx }) => nx < -0.9);
      expect(front).toHaveLength(1);
      setbacks.push(offset(front[0]!.ax, front[0]!.az), offset(front[0]!.bx, front[0]!.bz));
      const { midX, midZ, nx, nz } = front[0]!;
      for (const distance of [0.1, 1.8]) {
        expect(pointInPolygon([midX + nx * distance, midZ + nz * distance], plan.pavement)).toBe(
          true,
        );
      }
    }
    expect(Math.min(...setbacks)).toBeGreaterThanOrEqual(
      road.carriagewayWidth! / 2 + resolveSidewalkWidths(road).rightMax,
    );
    expect(Math.max(...setbacks) - Math.min(...setbacks)).toBeLessThan(0.001);
    for (const { geometry, parts } of plan.easternRow.values()) {
      if (parts)
        expect(
          surfacePartitionCovers(
            geometry,
            parts.map((p) => p.geometry),
          ),
        ).toBe(true);
    }
  });
});
