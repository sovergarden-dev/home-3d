import {
  boundsOverlap2d,
  computeRoadJunctionHulls,
  dedupeConsecutivePolylinePoints,
  offsetPolyline,
  resolveRoadStructure,
  resolveSidewalkWidths,
  ribbonQuadToSimplePolygons,
  SpatialGrid,
} from "@/engine/world/streetStyling";
import {
  partitionConvexDomain,
  polygonsOf,
  ringWithoutClosure,
  signedRingArea,
  surfaceBounds,
  surfaceCentroid,
  surfaceIntersectionArea,
  validateSurfaceGeometry,
} from "../geometry";
import type { Building, PolygonGeometry, SurfaceGeometry, WorldData } from "../schema";
import type { MassingPlan, PlannedMassingItem } from "./planMassing";
import type { planEasternFrontages } from "./frontageAlignment";
import type { MassingFacadePlan } from "./planMassingFacades";
import { footprintWalls, type WallSegment } from "@/engine/world/houseGeometry";

interface Corridor {
  geometry: PolygonGeometry;
  bounds: ReturnType<typeof surfaceBounds>;
}

const FACADE_ALLOWANCE = 0.1;
const MIN_OVERLAP = 1e-7;

function streetCorridors(world: WorldData) {
  const grid = new SpatialGrid<Corridor>(20, true);
  const paving: PolygonGeometry[] = [];
  function insert(geometry: PolygonGeometry) {
    const bounds = surfaceBounds(geometry);
    grid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, { geometry, bounds });
  }
  for (const road of world.roads) {
    if (!road.carriagewayWidth || resolveRoadStructure(road) !== "surface") continue;
    const line = dedupeConsecutivePolylinePoints(road.polylineENU);
    const half = road.carriagewayWidth / 2;
    const widths = resolveSidewalkWidths(road);
    const left = offsetPolyline(line, half + widths.leftMax + FACADE_ALLOWANCE);
    const right = offsetPolyline(line, -half - widths.rightMax - FACADE_ALLOWANCE);
    const kerbLeft = widths.leftMax ? offsetPolyline(line, half) : null;
    const kerbRight = widths.rightMax ? offsetPolyline(line, -half) : null;
    for (let i = 1; i < line.length; i++) {
      for (const polygon of ribbonQuadToSimplePolygons(
        left[i - 1]!,
        left[i]!,
        right[i]!,
        right[i - 1]!,
      )) {
        insert(polygon);
      }
      if (kerbLeft)
        paving.push(
          ...ribbonQuadToSimplePolygons(left[i - 1]!, left[i]!, kerbLeft[i]!, kerbLeft[i - 1]!),
        );
      if (kerbRight)
        paving.push(
          ...ribbonQuadToSimplePolygons(kerbRight[i - 1]!, kerbRight[i]!, right[i]!, right[i - 1]!),
        );
    }
  }
  for (const junction of computeRoadJunctionHulls(world.roads)) {
    if (resolveRoadStructure(junction.dominantRoad) === "surface") insert(junction.polygon);
  }
  return { grid, paving };
}

// Extend the street edge that preserves the most floor space. A cut at a junction can face either street.
function cutFront(polygon: PolygonGeometry, corridor: PolygonGeometry, trim: number) {
  const [outer, ...holes] = polygon.coordinates;
  const ring = ringWithoutClosure(outer!);
  const edges = ringWithoutClosure(corridor.coordinates[0]!);
  const orientation = Math.sign(signedRingArea(edges));
  let best: PolygonGeometry | undefined;
  let largest = 0;
  for (let i = 0; i < edges.length; i++) {
    const [ax, az] = edges[i]!;
    const [bx, bz] = edges[(i + 1) % edges.length]!;
    const dx = bx - ax;
    const dz = bz - az;
    const scale = orientation / Math.hypot(dx, dz);
    const [, kept] = partitionConvexDomain(ring, [
      ([x, z]) => ((x - ax) * dz - (z - az) * dx) * scale - trim,
    ]);
    if (!kept || kept.length < 3) continue;
    const area = Math.abs(signedRingArea(kept));
    if (area <= largest) continue;
    const candidate: PolygonGeometry = {
      type: "Polygon",
      coordinates: [[...kept, kept[0]!], ...holes],
    };
    if (validateSurfaceGeometry(candidate).length) continue;
    best = candidate;
    largest = area;
  }
  return best ?? polygon;
}

export function planStreetSetbacks(
  world: WorldData,
  massing: MassingPlan,
  east: ReturnType<typeof planEasternFrontages>,
  shopRow: string,
) {
  const { grid, paving } = streetCorridors(world);
  function fitPolygon(polygon: PolygonGeometry, trim = 0) {
    const bounds = surfaceBounds(polygon);
    const candidates = grid.querySurfaceBounds(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ);
    const cuts = [];
    for (const entry of candidates) {
      if (!boundsOverlap2d(bounds, entry.bounds)) continue;
      const area = surfaceIntersectionArea(polygon, entry.geometry);
      if (area > MIN_OVERLAP) cuts.push({ area, geometry: entry.geometry });
    }
    cuts.sort((a, b) => b.area - a.area);
    let current = polygon;
    for (const { geometry } of cuts) {
      if (current !== polygon && surfaceIntersectionArea(current, geometry) <= MIN_OVERLAP)
        continue;
      current = cutFront(current, geometry, trim);
    }
    return current;
  }
  function fit(geometry: SurfaceGeometry, trim: number): SurfaceGeometry {
    if (geometry.type === "Polygon") return fitPolygon(geometry, trim);
    const polygons = polygonsOf(geometry);
    const fitted = polygons.map((polygon) => fitPolygon(polygon, trim));
    if (fitted.every((polygon, i) => polygon === polygons[i])) return geometry;
    return { type: "MultiPolygon", coordinates: fitted.map((polygon) => polygon.coordinates) };
  }
  const streetMassing = new Map<string, PlannedMassingItem>(east.easternMassing);
  const streetBuildings = new Map<string, Building>(east.easternRow);
  const sources = new Set<string>();
  for (const planned of massing.items) {
    const id = planned.sourceBuildingId;
    sources.add(id);
    const item = streetMassing.get(id) ?? planned;
    const footprint = fit(item.footprint, id === shopRow ? 0.35 : 0);
    if (footprint === item.footprint) continue;
    streetMassing.set(id, { ...item, footprint, position: surfaceCentroid(footprint) });
  }
  for (const original of world.buildings) {
    if (original.hidden || sources.has(original.localId)) continue;
    const building = streetBuildings.get(original.localId) ?? original;
    const geometry = fit(building.geometry, 0.32);
    if (geometry === building.geometry) continue;
    streetBuildings.set(original.localId, {
      ...building,
      geometry,
      ...(building.parts && {
        parts: building.parts.map((part) => ({ ...part, geometry: fit(part.geometry, 0.32) })),
      }),
    });
  }
  return { streetBuildings, streetMassing, paving, fitPolygon };
}

function closestWall(geometry: SurfaceGeometry, x: number, z: number, nx: number, nz: number) {
  let score = Infinity;
  let closest: WallSegment | undefined;
  for (const wall of footprintWalls(geometry, false)) {
    const alignment = nx * wall.nx + nz * wall.nz;
    if (alignment < 0.5) continue;
    const distance = Math.hypot(wall.midX - x, wall.midZ - z);
    const cost = distance + 10 * (1 - alignment);
    if (cost < score) {
      score = cost;
      closest = wall;
    }
  }
  return closest;
}

const facadeCache = new WeakMap<
  MassingFacadePlan,
  { fronts: ReadonlyMap<string, PlannedMassingItem>; plan: MassingFacadePlan }
>();

export function alignStreetFacades(
  facadePlan: MassingFacadePlan,
  massing: MassingPlan,
  fronts: ReadonlyMap<string, PlannedMassingItem>,
): MassingFacadePlan {
  const cached = facadeCache.get(facadePlan);
  if (cached?.fronts === fronts) return cached.plan;
  const source = new Map(massing.items.map((item) => [item.localId, item.footprint]));
  const instances = facadePlan.instances.map((sourceInstance) => {
    const instance =
      sourceInstance.kind === "shop_awning"
        ? { ...sourceInstance, y: sourceInstance.y + 0.1 }
        : sourceInstance;
    const moved = fronts.get(instance.sourceBuildingId);
    const original = source.get(instance.massingId);
    if (!moved || !original) return instance;
    const nx = -Math.sin(instance.angle);
    const nz = -Math.cos(instance.angle);
    const from = closestWall(original, instance.x, instance.z, nx, nz);
    if (!from) return instance;
    const to = closestWall(moved.footprint, from.midX, from.midZ, from.nx, from.nz);
    if (!to) return instance;
    const depth = (instance.x - from.midX) * from.nx + (instance.z - from.midZ) * from.nz;
    return {
      ...instance,
      x: to.midX + depth * to.nx,
      z: to.midZ + depth * to.nz,
      sx: Math.min(instance.sx, to.length * 0.95),
      angle: to.yaw,
    };
  });
  const plan = { ...facadePlan, instances };
  facadeCache.set(facadePlan, { fronts, plan });
  return plan;
}
