import { LIFE_DIMENSIONS } from "@/engine/life/dimensions";
import {
  minDistanceToPolygon as distancePointToPolygon,
  planMassing,
  type MassingPlan,
} from "./planMassing";
import {
  planMassingFacades,
  type MassingFacadePlan,
  type PlannedFacadeInstance,
} from "./planMassingFacades";
import { hash01, surroundingsHomeCentre } from "./planSurroundings";
import type { EnrichmentLayer } from "./schema";
import {
  boundsOverlap2d,
  computeRoadJunctionHulls,
  dedupeConsecutivePolylinePoints,
  getCachedStructureSidewalks,
  offsetPolyline,
  resolveRoadStructure,
  resolveSidewalkWidths,
  ribbonQuadToTriangulatedPolygons,
  ROAD_VEHICLE_CLEARANCE_METRES,
  roadSurfaceRenderElevation,
  SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
  SpatialGrid,
  WORLD_GROUND_SURFACE_Y,
} from "@/engine/world/streetStyling";
import {
  polygonsOf,
  signedRingArea,
  surfaceBounds,
  surfaceContains,
  surfaceIntersects,
} from "@/world/geometry";
import type { PolygonGeometry, Position2, RoadClass, RoadSegment, WorldData } from "@/world/schema";
import { assessWallHeight } from "@/world/wallHeight";

export const URBAN_INFILL_ALGO_VERSION = "v1" as const;
export const INFILL_FACADE_PROTRUSION_METRES = 0.05;
const ENVELOPE_FLOAT32_PAD_METRES = 1e-4;
const OUTER_RING_MIN_RADIUS_METRES = 180;
const DISK_RADIUS_METRES = 280;
const SEGMENT_END_MARGIN_METRES = 1.0;
const SLOT_GAP_METRES = 0.15;
const SIDEWALK_BACK_CLEARANCE_METRES = 0.25;
const WALKER_FALLBACK_KERB_OFFSET_METRES = 1.25;
const MIN_WIDTH_METRES = 4.0;
const MAX_WIDTH_METRES = 5.5;
const MIN_DEPTH_METRES = 12.0;
const MAX_DEPTH_METRES = 16.0;
const FLOOR_HEIGHT_METRES = 3.2;
const DEFAULT_HOME_EXCLUSION_METRES = 12;
const DEFAULT_HOME_DOMINANCE_METRES = 30;
const DEFAULT_HOME_MAX_LEVELS = 3;

const BODY_PALETTE = ["#d6d3cb", "#c8c5bd", "#dfdcd4", "#bdbab2", "#cbc8c0"] as const;
const SHUTTER_PALETTE = ["#464a4d", "#525659", "#3d4144"] as const;
const BAND_PALETTE = ["#b8b5ad", "#a8a59e", "#c2bfb7"] as const;

export type UrbanInfillSector =
  | "NW_across_cvl"
  | "SW_across_cvl"
  | "NW_outer_180_280"
  | "SW_outer_180_280"
  | "NE_outer_180_280"
  | "SE_outer_180_280";

export type UrbanInfillRejectionReason =
  | "outsideMaskOrDisk"
  | "insideHomeExclusion"
  | "hitsJunction"
  | "hitsRoadOrSidewalk"
  | "hitsBuildingOrLot"
  | "hitsPreviousInfill"
  | "belowDominanceCap";

export interface UrbanInfillMask {
  readonly id: string;
  readonly sector: UrbanInfillSector;
  readonly minRadiusMetres?: number;
  readonly polygon: PolygonGeometry;
}

export interface PlannedInfillBuilding {
  readonly localId: string;
  readonly roadId: string;
  readonly roadClass: RoadClass;
  readonly sector: UrbanInfillSector;
  readonly maskId: string;
  readonly geometry: PolygonGeometry;
  readonly center: Position2;
  readonly facadeFrontCenter: Position2;
  readonly outwardNormal: Position2;
  readonly angle: number;
  readonly width: number;
  readonly depth: number;
  readonly floors: 2 | 3 | 4;
  readonly heightMetres: number;
  readonly bodyColor: string;
  readonly shutterColor: string;
  readonly bandColor: string;
  readonly origin: "estimated_infill";
  readonly provenance: {
    readonly source: "synthetic";
    readonly quality: "synthetic";
  };
}

export interface UrbanInfillPlan {
  readonly algoVersion: typeof URBAN_INFILL_ALGO_VERSION;
  readonly origin: "estimated_infill";
  readonly seed: number;
  readonly items: PlannedInfillBuilding[];
  readonly countsBySector: Record<UrbanInfillSector, number>;
  readonly countsByRejection: Record<UrbanInfillRejectionReason, number>;
}

function closedRectPolygon(
  points: readonly [Position2, Position2, Position2, Position2],
): PolygonGeometry {
  const closed: Position2[] = [points[0], points[1], points[2], points[3], points[0]];
  if (signedRingArea(closed) < 0) {
    return {
      type: "Polygon",
      coordinates: [[points[0], points[3], points[2], points[1], points[0]]],
    };
  }
  return { type: "Polygon", coordinates: [closed] };
}

function boxMask(
  id: string,
  sector: UrbanInfillSector,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): UrbanInfillMask {
  return {
    id,
    sector,
    ...(sector.endsWith("_outer_180_280") ? { minRadiusMetres: OUTER_RING_MIN_RADIUS_METRES } : {}),
    polygon: closedRectPolygon([
      [minX, minZ],
      [maxX, minZ],
      [maxX, maxZ],
      [minX, maxZ],
    ]),
  };
}

// Frontage masks can extend into the focal block's bounding box. The placement checks below exclude the home radius and the actual surveyed footprints.
// The reviewed masks also avoid school courtyards and divided boulevard medians.
export const REVIEWED_URBAN_INFILL_MASKS: readonly UrbanInfillMask[] = [
  {
    id: "mask-nw-cvl-south",
    sector: "NW_across_cvl",
    polygon: {
      type: "Polygon",
      coordinates: [
        [
          [-174, -76],
          [-54, -76],
          [-32, 14],
          [-174, 14],
          [-174, -76],
        ],
      ],
    },
  },
  boxMask("mask-nw-cvl-north-west", "NW_across_cvl", -174, -172, -145, -94),
  boxMask("mask-nw-cvl-north-east", "NW_across_cvl", -104, -172, -40, -94),
  boxMask("mask-nw-cvl-north-cap", "NW_across_cvl", -145, -172, -104, -142),
  {
    id: "mask-sw-cvl-block",
    sector: "SW_across_cvl",
    polygon: {
      type: "Polygon",
      coordinates: [
        [
          [-174, 26],
          [-62, 26],
          [-62, 56],
          [-10, 56],
          [-10, 145],
          [-174, 145],
          [-174, 26],
        ],
      ],
    },
  },
  boxMask("mask-nw-outer-north", "NW_outer_180_280", -260, -245, -80, -182),
  boxMask("mask-nw-outer-west", "NW_outer_180_280", -260, -182, -188, -82),
  boxMask("mask-sw-outer", "SW_outer_180_280", -255, 152, -8, 268),
  boxMask("mask-se-outer-south", "SE_outer_180_280", 15, 178, 255, 272),
  boxMask("mask-se-outer-east", "SE_outer_180_280", 178, 24, 265, 178),
  boxMask("mask-ne-outer-north", "NE_outer_180_280", 90, -255, 255, -185),
  boxMask("mask-ne-outer-mid-west", "NE_outer_180_280", 178, -185, 213, -8),
  boxMask("mask-ne-outer-mid-east", "NE_outer_180_280", 242, -185, 266, -8),
];

const round2 = (value: number) => Math.round(value * 100) / 100;
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const round6 = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface InfillFrame {
  readonly cos: number;
  readonly sin: number;
  readonly ox: number;
  readonly oz: number;
  readonly frontCenter: Position2;
  readonly shellPoly: PolygonGeometry;
  readonly envelopePoly: PolygonGeometry;
  readonly envelopeCorners: readonly [Position2, Position2, Position2, Position2];
}

export function computeInfillFrame(
  center: Position2,
  angle: number,
  width: number,
  depth: number,
  outwardSign: 1 | -1,
): InfillFrame {
  const cos = round6(Math.cos(angle));
  const sin = round6(Math.sin(angle));
  const ox = round6(sin * outwardSign);
  const oz = round6(-cos * outwardSign);
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const cx = center[0];
  const cz = center[1];
  const pt = (along: number, out: number): Position2 => [
    round6(cx + cos * along + ox * out),
    round6(cz + sin * along + oz * out),
  ];
  const c0 = pt(-hw, hd);
  const c1 = pt(hw, hd);
  const c2 = pt(hw, -hd);
  const c3 = pt(-hw, -hd);
  const pad = ENVELOPE_FLOAT32_PAD_METRES;
  const eFront = hd + INFILL_FACADE_PROTRUSION_METRES + pad;
  const eBack = -hd - pad;
  const e0 = pt(-hw - pad, eFront);
  const e1 = pt(hw + pad, eFront);
  const e2 = pt(hw + pad, eBack);
  const e3 = pt(-hw - pad, eBack);
  return {
    cos,
    sin,
    ox,
    oz,
    frontCenter: pt(0, hd),
    shellPoly: closedRectPolygon([c0, c1, c2, c3]),
    envelopePoly: closedRectPolygon([e0, e1, e2, e3]),
    envelopeCorners: [e0, e1, e2, e3],
  };
}

export function infillItemFrame(
  item: Pick<PlannedInfillBuilding, "center" | "angle" | "width" | "depth" | "outwardNormal">,
): InfillFrame {
  const sin = Math.sin(item.angle);
  const cos = Math.cos(item.angle);
  const dot = item.outwardNormal[0] * sin - item.outwardNormal[1] * cos;
  const outwardSign: 1 | -1 = dot >= 0 ? 1 : -1;
  return computeInfillFrame(item.center, item.angle, item.width, item.depth, outwardSign);
}

interface IndexedPolygon {
  polygon: PolygonGeometry;
  bounds: ReturnType<typeof surfaceBounds>;
}

interface IndexedBridge {
  polygon: PolygonGeometry;
  bounds: ReturnType<typeof surfaceBounds>;
  deckY: number;
  topY: number;
}

function forEachRibbonStripPolygon(
  edgeA: readonly Position2[],
  edgeB: readonly Position2[],
  visit: (polygon: PolygonGeometry) => void,
) {
  for (let i = 0; i < edgeA.length - 1; i += 1) {
    for (const { polygon } of ribbonQuadToTriangulatedPolygons(
      edgeA[i]!,
      edgeA[i + 1]!,
      edgeB[i + 1]!,
      edgeB[i]!,
    )) {
      visit(polygon);
    }
  }
}

function buildBridgeGrid(world: WorldData) {
  const grid = new SpatialGrid<IndexedBridge>();
  const insertBridgePolygon = (polygon: PolygonGeometry, deckY: number, topY: number) => {
    if (topY < WORLD_GROUND_SURFACE_Y) return;
    const bounds = surfaceBounds(polygon);
    grid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, {
      polygon,
      bounds,
      deckY,
      topY,
    });
  };
  for (const road of world.roads) {
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (resolveRoadStructure(road) === "surface" || pts.length < 2) continue;
    const width = road.carriagewayWidth ?? 0;
    if (width <= 0) continue;
    const deckY = roadSurfaceRenderElevation(road);
    const topY = deckY + ROAD_VEHICLE_CLEARANCE_METRES;
    if (topY < WORLD_GROUND_SURFACE_Y) continue;
    const half = width / 2;
    const left = offsetPolyline(pts, half);
    const right = offsetPolyline(pts, -half);
    forEachRibbonStripPolygon(left, right, (polygon) => insertBridgePolygon(polygon, deckY, topY));
  }
  for (const piece of getCachedStructureSidewalks(world)) {
    const topY = piece.renderY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES;
    if (topY < WORLD_GROUND_SURFACE_Y) continue;
    grid.insert(piece.bounds.minX, piece.bounds.minZ, piece.bounds.maxX, piece.bounds.maxZ, {
      polygon: piece.polygon,
      bounds: piece.bounds,
      deckY: piece.renderY,
      topY,
    });
  }
  for (const hull of computeRoadJunctionHulls(world.roads)) {
    if (resolveRoadStructure(hull.dominantRoad) === "surface") continue;
    const topY = hull.renderY + ROAD_VEHICLE_CLEARANCE_METRES;
    if (topY < WORLD_GROUND_SURFACE_Y) continue;
    grid.insert(hull.bounds.minX, hull.bounds.minZ, hull.bounds.maxX, hull.bounds.maxZ, {
      polygon: hull.polygon,
      bounds: hull.bounds,
      deckY: hull.renderY,
      topY,
    });
  }
  return grid;
}

function reservedRoadSideCorridorWidth(
  road: RoadSegment,
  carriagewayWidth: number,
  resolvedSideWidth: number,
): number {
  const rawSide = road.sidewalkWidths;
  const graphSidewalkWidth =
    !rawSide || !Number.isFinite(rawSide[0]) || !Number.isFinite(rawSide[1])
      ? carriagewayWidth >= 5
        ? 1.4
        : 0.8
      : Math.max(0, (rawSide[0] + rawSide[1]) / 2);
  const fallbackWalkerCorridor =
    Math.max(WALKER_FALLBACK_KERB_OFFSET_METRES, graphSidewalkWidth * 0.65) +
    LIFE_DIMENSIONS.pedestrian.halfWidth;
  return Math.max(resolvedSideWidth, fallbackWalkerCorridor);
}

function buildRoadAndSidewalkGrid(roads: readonly RoadSegment[]) {
  const grid = new SpatialGrid<IndexedPolygon>();
  const insertPolygon = (polygon: PolygonGeometry) => {
    const bounds = surfaceBounds(polygon);
    grid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, { polygon, bounds });
  };
  for (const road of roads) {
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (resolveRoadStructure(road) !== "surface" || pts.length < 2) continue;
    const width = road.carriagewayWidth ?? 0;
    if (width <= 0) continue;
    const half = width / 2;
    const resolved = resolveSidewalkWidths(road);
    const leftCorridor = reservedRoadSideCorridorWidth(road, width, resolved.leftMax);
    const rightCorridor = reservedRoadSideCorridorWidth(road, width, resolved.rightMax);
    const left = offsetPolyline(pts, half);
    const right = offsetPolyline(pts, -half);
    forEachRibbonStripPolygon(left, right, insertPolygon);
    forEachRibbonStripPolygon(offsetPolyline(pts, half + leftCorridor), left, insertPolygon);
    forEachRibbonStripPolygon(right, offsetPolyline(pts, -(half + rightCorridor)), insertPolygon);
  }
  return grid;
}

function anyIntersect(
  grid: SpatialGrid<IndexedPolygon>,
  poly: PolygonGeometry,
  bounds: ReturnType<typeof surfaceBounds>,
): boolean {
  for (const item of grid.queryBounds(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ)) {
    if (!boundsOverlap2d(bounds, item.bounds)) continue;
    if (surfaceIntersects(poly, item.polygon)) return true;
  }
  return false;
}

interface IndexedObstacle {
  polygon: PolygonGeometry;
  bounds: ReturnType<typeof surfaceBounds>;
  minY: number;
}

function intersectsObstacle(
  grid: SpatialGrid<IndexedObstacle>,
  poly: PolygonGeometry,
  bounds: ReturnType<typeof surfaceBounds>,
  heightMetres: number,
): boolean {
  for (const item of grid.queryBounds(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ)) {
    if (heightMetres < item.minY - 1.1 || !boundsOverlap2d(bounds, item.bounds)) continue;
    if (surfaceIntersects(poly, item.polygon)) return true;
  }
  return false;
}

function intersectsBridge(
  grid: SpatialGrid<IndexedBridge>,
  poly: PolygonGeometry,
  bounds: ReturnType<typeof surfaceBounds>,
  heightMetres: number,
): boolean {
  for (const item of grid.queryBounds(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ)) {
    if (!boundsOverlap2d(bounds, item.bounds) || item.topY < WORLD_GROUND_SURFACE_Y) continue;
    if (heightMetres >= item.deckY - 1.1 && surfaceIntersects(poly, item.polygon)) return true;
  }
  return false;
}

function facadeInstanceFootprint(inst: PlannedFacadeInstance): PolygonGeometry | null {
  if (
    !Number.isFinite(inst.x) ||
    !Number.isFinite(inst.z) ||
    !Number.isFinite(inst.sx) ||
    !Number.isFinite(inst.sz) ||
    inst.sx <= 0 ||
    inst.sz <= 0
  ) {
    return null;
  }
  const cosA = Math.cos(inst.angle);
  const sinA = Math.sin(inst.angle);
  const hx = inst.sx * 0.5;
  const hz = inst.sz * 0.5;
  const corner = (lx: number, lz: number): Position2 => [
    inst.x + cosA * lx + sinA * lz,
    inst.z - sinA * lx + cosA * lz,
  ];
  return closedRectPolygon([corner(-hx, -hz), corner(hx, -hz), corner(hx, hz), corner(-hx, hz)]);
}

function indexInfillObstacles(
  world: WorldData,
  enrichment?: EnrichmentLayer | null,
  massingPlan?: MassingPlan | null,
  facadePlan?: MassingFacadePlan | null,
) {
  const roadAndSidewalkGrid = buildRoadAndSidewalkGrid(world.roads);
  const bridgeGrid = buildBridgeGrid(world);
  const junctionGrid = new SpatialGrid<IndexedPolygon>();
  for (const hull of computeRoadJunctionHulls(world.roads)) {
    if (resolveRoadStructure(hull.dominantRoad) !== "surface") continue;
    junctionGrid.insert(hull.bounds.minX, hull.bounds.minZ, hull.bounds.maxX, hull.bounds.maxZ, {
      polygon: hull.polygon,
      bounds: hull.bounds,
    });
  }

  const obstacleGrid = new SpatialGrid<IndexedObstacle>();
  const insertSurface = (geometry: WorldData["buildings"][number]["geometry"], minY: number) => {
    for (const polygon of polygonsOf(geometry)) {
      if (!polygon.coordinates.some((ring) => ring.length > 0)) continue;
      const bounds = surfaceBounds(polygon);
      obstacleGrid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, {
        polygon,
        bounds,
        minY,
      });
    }
  };
  const resolvedMassingPlan =
    massingPlan !== undefined ? massingPlan : enrichment ? planMassing(world, enrichment) : null;
  const massingSourceIds = new Set(resolvedMassingPlan?.items.map((item) => item.sourceBuildingId));
  const buildingById = new Map(world.buildings.map((b) => [b.localId, b]));
  for (const building of world.buildings) {
    if (building.hidden) continue;
    // Courtyards are classified open space, even inside an approved frontage mask.
    for (const polygon of polygonsOf(building.geometry)) {
      for (const hole of polygon.coordinates.slice(1)) {
        insertSurface({ type: "Polygon", coordinates: [hole] }, 0);
      }
    }
    const fallbackBaseY = building.baseElevation ?? 0;
    const elements = building.parts?.length ? building.parts : [building];
    for (const el of elements) {
      insertSurface(el.geometry, el.baseElevation ?? fallbackBaseY);
    }
    if (
      building.parts?.length &&
      !massingSourceIds.has(building.localId) &&
      assessWallHeight(building, Boolean(world.manifest.isSynthetic)).status === "unknown"
    ) {
      insertSurface(building.geometry, fallbackBaseY);
    }
  }
  for (const lot of world.lots) {
    insertSurface(lot.geometry, 0);
  }
  if (resolvedMassingPlan) {
    for (const item of resolvedMassingPlan.items) {
      const sourceBuilding = buildingById.get(item.sourceBuildingId);
      if (!sourceBuilding || sourceBuilding.hidden) continue;
      insertSurface(item.footprint, sourceBuilding.baseElevation ?? 0);
    }
  }
  const resolvedFacadePlan =
    facadePlan !== undefined
      ? facadePlan
      : enrichment && resolvedMassingPlan
        ? planMassingFacades(world, enrichment, resolvedMassingPlan)
        : null;
  if (resolvedFacadePlan) {
    for (const inst of resolvedFacadePlan.instances) {
      const footprint = facadeInstanceFootprint(inst);
      if (footprint) insertSurface(footprint, 0);
    }
  }
  return { roadAndSidewalkGrid, bridgeGrid, junctionGrid, obstacleGrid };
}

export function planUrbanInfill(
  world: WorldData,
  enrichment?: EnrichmentLayer | null,
  options?: {
    masks?: readonly UrbanInfillMask[];
    massingPlan?: MassingPlan | null;
    facadePlan?: MassingFacadePlan | null;
  },
): UrbanInfillPlan {
  const seed = enrichment?.generator.seed ?? 20261202;
  const homeCentre = surroundingsHomeCentre(world);
  const homeExclusionRadius = Math.max(
    DEFAULT_HOME_EXCLUSION_METRES,
    enrichment?.generator.homeExclusionRadius ?? DEFAULT_HOME_EXCLUSION_METRES,
  );
  const homeDominanceRadius =
    enrichment?.generator.homeDominanceRadius ?? DEFAULT_HOME_DOMINANCE_METRES;
  const maxDominanceLevels = Math.max(
    0,
    Math.min(
      4,
      Math.floor(enrichment?.generator.homeMaxNeighbourLevels ?? DEFAULT_HOME_MAX_LEVELS),
    ),
  );
  const masks = (options?.masks ?? REVIEWED_URBAN_INFILL_MASKS).map((mask) => ({
    mask,
    bounds: surfaceBounds(mask.polygon),
  }));

  const { roadAndSidewalkGrid, bridgeGrid, junctionGrid, obstacleGrid } = indexInfillObstacles(
    world,
    enrichment,
    options?.massingPlan,
    options?.facadePlan,
  );

  const acceptedGrid = new SpatialGrid<IndexedPolygon>();
  const items: PlannedInfillBuilding[] = [];
  const countsBySector: Record<UrbanInfillSector, number> = {
    NW_across_cvl: 0,
    SW_across_cvl: 0,
    NW_outer_180_280: 0,
    SW_outer_180_280: 0,
    NE_outer_180_280: 0,
    SE_outer_180_280: 0,
  };
  const countsByRejection: Record<UrbanInfillRejectionReason, number> = {
    outsideMaskOrDisk: 0,
    insideHomeExclusion: 0,
    hitsJunction: 0,
    hitsRoadOrSidewalk: 0,
    hitsBuildingOrLot: 0,
    hitsPreviousInfill: 0,
    belowDominanceCap: 0,
  };

  const sortedRoads = [...world.roads].sort((a, b) => compareIds(a.localId, b.localId));
  for (const road of sortedRoads) {
    const width = road.carriagewayWidth ?? 0;
    if (resolveRoadStructure(road) !== "surface" || road.polylineENU.length < 2 || width <= 0) {
      continue;
    }
    const half = width / 2;
    const resolvedSidewalks = resolveSidewalkWidths(road);
    const pts = road.polylineENU;

    for (let segIdx = 0; segIdx < pts.length - 1; segIdx += 1) {
      const a = pts[segIdx]!;
      const b = pts[segIdx + 1]!;
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (segLen < SEGMENT_END_MARGIN_METRES * 2 + MIN_WIDTH_METRES) continue;
      const ux = (b[0] - a[0]) / segLen;
      const uz = (b[1] - a[1]) / segLen;
      const angle = round3(Math.atan2(uz, ux));
      const endLimit = segLen - SEGMENT_END_MARGIN_METRES;

      for (const side of [-1, 1] as const) {
        const sideTag = side > 0 ? "L" : "R";
        const nx = -uz * side;
        const nz = ux * side;
        const sidewalkWidth = side > 0 ? resolvedSidewalks.leftMax : resolvedSidewalks.rightMax;
        const reservedCorridor = reservedRoadSideCorridorWidth(road, width, sidewalkWidth);
        const frontOffset = half + reservedCorridor + SIDEWALK_BACK_CLEARANCE_METRES;

        let cursor = SEGMENT_END_MARGIN_METRES;
        let slotIdx = 0;
        while (cursor + MIN_WIDTH_METRES <= endLimit + 1e-6) {
          const slotKey = `${seed}|${URBAN_INFILL_ALGO_VERSION}|${road.localId}|s${segIdx}|${sideTag}|${slotIdx}`;
          const slotWidth = round2(
            MIN_WIDTH_METRES + hash01(`${slotKey}|w`) * (MAX_WIDTH_METRES - MIN_WIDTH_METRES),
          );
          if (cursor + slotWidth > endLimit + 1e-6) break;
          const slotDepth = round2(
            MIN_DEPTH_METRES + hash01(`${slotKey}|d`) * (MAX_DEPTH_METRES - MIN_DEPTH_METRES),
          );
          const rawFloors = Math.min(4, 2 + Math.floor(hash01(`${slotKey}|f`) * 3)) as 2 | 3 | 4;

          const sMid = cursor + slotWidth * 0.5;
          const dMid = frontOffset + slotDepth * 0.5;
          const center: Position2 = [
            round3(a[0] + ux * sMid + nx * dMid),
            round3(a[1] + uz * sMid + nz * dMid),
          ];
          const frame = computeInfillFrame(center, angle, slotWidth, slotDepth, side);
          const { shellPoly: rectPoly, envelopePoly, envelopeCorners } = frame;
          const envelopeBounds = surfaceBounds(envelopePoly);

          const advanceSlot = () => {
            cursor = round3(cursor + slotWidth + SLOT_GAP_METRES);
            slotIdx += 1;
          };

          const minEnvelopeRadius = distancePointToPolygon(homeCentre, envelopePoly);
          let maxCornerRadius = 0;
          for (const [x, z] of envelopeCorners) {
            const radius = Math.hypot(x - homeCentre[0], z - homeCentre[1]);
            if (radius > maxCornerRadius) maxCornerRadius = radius;
          }
          const matchedMask =
            maxCornerRadius <= DISK_RADIUS_METRES
              ? masks.find(({ bounds, mask }) => {
                  const minRadius =
                    mask.minRadiusMetres ??
                    (mask.sector.endsWith("_outer_180_280") ? OUTER_RING_MIN_RADIUS_METRES : 0);
                  return (
                    minEnvelopeRadius >= minRadius &&
                    boundsOverlap2d(envelopeBounds, bounds) &&
                    surfaceContains(mask.polygon, envelopePoly)
                  );
                })?.mask
              : undefined;
          if (!matchedMask) {
            countsByRejection.outsideMaskOrDisk += 1;
            advanceSlot();
            continue;
          }

          if (minEnvelopeRadius <= homeExclusionRadius) {
            countsByRejection.insideHomeExclusion += 1;
            advanceSlot();
            continue;
          }

          const distToHome = Math.hypot(center[0] - homeCentre[0], center[1] - homeCentre[1]);
          let floors = rawFloors;
          if (distToHome < homeDominanceRadius) {
            if (maxDominanceLevels < 2) {
              countsByRejection.belowDominanceCap += 1;
              advanceSlot();
              continue;
            }
            floors = Math.min(rawFloors, maxDominanceLevels) as 2 | 3 | 4;
          }

          const heightMetres = round2(floors * FLOOR_HEIGHT_METRES);

          if (anyIntersect(junctionGrid, envelopePoly, envelopeBounds)) {
            countsByRejection.hitsJunction += 1;
            advanceSlot();
            continue;
          }
          if (
            anyIntersect(roadAndSidewalkGrid, envelopePoly, envelopeBounds) ||
            intersectsBridge(bridgeGrid, envelopePoly, envelopeBounds, heightMetres)
          ) {
            countsByRejection.hitsRoadOrSidewalk += 1;
            advanceSlot();
            continue;
          }
          if (intersectsObstacle(obstacleGrid, envelopePoly, envelopeBounds, heightMetres)) {
            countsByRejection.hitsBuildingOrLot += 1;
            advanceSlot();
            continue;
          }
          if (anyIntersect(acceptedGrid, envelopePoly, envelopeBounds)) {
            countsByRejection.hitsPreviousInfill += 1;
            advanceSlot();
            continue;
          }

          const bodyColor =
            BODY_PALETTE[
              Math.floor(hash01(`${slotKey}|bc`) * BODY_PALETTE.length) % BODY_PALETTE.length
            ]!;
          const shutterColor =
            SHUTTER_PALETTE[
              Math.floor(hash01(`${slotKey}|sc`) * SHUTTER_PALETTE.length) % SHUTTER_PALETTE.length
            ]!;
          const bandColor =
            BAND_PALETTE[
              Math.floor(hash01(`${slotKey}|fc`) * BAND_PALETTE.length) % BAND_PALETTE.length
            ]!;

          items.push({
            localId: `infill-${URBAN_INFILL_ALGO_VERSION}-${road.localId}-s${segIdx}-${sideTag}-${slotIdx}`,
            roadId: road.localId,
            roadClass: road.roadClass,
            sector: matchedMask.sector,
            maskId: matchedMask.id,
            geometry: rectPoly,
            center,
            facadeFrontCenter: frame.frontCenter,
            outwardNormal: [frame.ox, frame.oz],
            angle,
            width: slotWidth,
            depth: slotDepth,
            floors,
            heightMetres,
            bodyColor,
            shutterColor,
            bandColor,
            origin: "estimated_infill",
            provenance: { source: "synthetic", quality: "synthetic" },
          });
          acceptedGrid.insert(
            envelopeBounds.minX,
            envelopeBounds.minZ,
            envelopeBounds.maxX,
            envelopeBounds.maxZ,
            {
              polygon: envelopePoly,
              bounds: envelopeBounds,
            },
          );
          countsBySector[matchedMask.sector] += 1;
          advanceSlot();
        }
      }
    }
  }

  return {
    algoVersion: URBAN_INFILL_ALGO_VERSION,
    origin: "estimated_infill",
    seed,
    items,
    countsBySector,
    countsByRejection,
  };
}
