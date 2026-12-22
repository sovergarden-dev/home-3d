import { LIFE_DIMENSIONS } from "@/engine/life/dimensions";
import {
  EPSILON,
  convexIntersectionArea,
  convexSurfacePieces,
  cleanConvexPolygon,
  createPitchedRoofPrism,
  isSimpleRing,
  pitchedRoofSliceAt,
  partitionConvexDomain,
  type PlanarCut,
  pointInPolygon,
  pointInPolygonXZ,
  createConvexIntersectionAreaSampler,
  polygonsHaveAreaOverlap,
  polygonsOf,
  renderedBuildingElementTopElevation,
  renderedRoofAllowance,
  ringEdges,
  segmentsIntersect,
  signedRingArea,
  subtractConvexPolygon,
  surfaceBounds,
  surfaceIntersects,
  surfaceToConvexPieces,
  triangulateSimplePolygon,
  type PitchedRoofPrism,
  type VerticalMassingElement,
} from "@/world/geometry";
import { assessWallHeight } from "@/world/wallHeight";
import type {
  Building,
  PolygonGeometry,
  Position2,
  QualityStatus,
  RoadClass,
  RoadSegment,
  SurfaceGeometry,
  WorldData,
} from "@/world/schema";

type StreetSurfaceStyleClass =
  | "primary_asphalt"
  | "secondary_asphalt"
  | "residential_asphalt"
  | "service_pavement"
  | "alley_concrete"
  | "surveyed_concrete"
  | "surveyed_paving";

interface RoadSurfaceStyle {
  styleClass: StreetSurfaceStyleClass;
  color: string;
  roughness: number;
  metalness: number;
  polygonOffsetFactor: number;
  polygonOffsetUnits: number;
}

export type ProceduralStreetTrimKind = "inferred_sidewalk" | "curb" | "lane_marking" | "alley_trim";

export interface StreetTrimQuad {
  roadId: string;
  kind: ProceduralStreetTrimKind;
  y: number;
  aLeft: Position2;
  aRight: Position2;
  bLeft: Position2;
  bRight: Position2;
}

export interface ProceduralStreetTrimPlan {
  origin: "estimated_procedural";
  quads: StreetTrimQuad[];
  countsByKind: Record<ProceduralStreetTrimKind, number>;
  styledRoadCounts: Record<StreetSurfaceStyleClass, number>;
}

export const STREET_TRIM_MATERIALS: Record<ProceduralStreetTrimKind, { readonly color: string }> = {
  inferred_sidewalk: { color: "#b8ab96" },
  curb: { color: "#d8d0c1" },
  lane_marking: { color: "#e6dcc5" },
  alley_trim: { color: "#6e6b62" },
};

const ROAD_DOMINANCE_BY_CLASS: Record<RoadClass, number> = {
  primary: 6,
  secondary: 5,
  residential: 4,
  unknown: 3,
  service: 2,
  alley: 1,
};

const ROAD_SURFACE_ELEVATION_OFFSET_BY_CLASS: Record<RoadClass, number> = {
  alley: -0.012,
  service: -0.008,
  unknown: -0.004,
  residential: 0,
  secondary: 0.006,
  primary: 0.012,
};

const SIDEWALK_WIDTH_TIERS: Partial<Record<RoadClass, readonly number[]>> = {
  primary: [1.8, 1.1],
  secondary: [1.5, 0.95],
  residential: [1.2, 0.8],
};

export const WORLD_GROUND_SURFACE_Y = -0.02;
const DEFAULT_ROAD_DECK_Y = 0.02;
export const RAISED_ROAD_DECK_THRESHOLD_METRES = 0.12;

export function isRaisedRoadDeck(elevationLayer: number, roadRenderY: number): boolean {
  return (
    elevationLayer !== 0 ||
    Math.abs(roadRenderY - WORLD_GROUND_SURFACE_Y) > RAISED_ROAD_DECK_THRESHOLD_METRES
  );
}

export const SIDEWALK_RISE_METRES = 0.14;
export const BRIDGE_SIDEWALK_RISE_METRES = 0.1;
export const SIDEWALK_CURB_WIDTH_METRES = 0.18;
export const SIDEWALK_RAMP_LENGTH_METRES = 0.6;
const SIDEWALK_RAMP_END_OFFSET_METRES = 0.002;
const SIDEWALK_SUBSTRATE_OFFSET_METRES = -0.04;
const ROAD_NODE_TOLERANCE_METRES = 0.001;

const SPATIAL_CELL_METRES = 24;
const ALLEY_TRIM_WIDTH_METRES = 0.14;
const STEP_TARGET_METRES = 3.0;
const SIDEWALK_STEP_METRES = 1.5;
const MIN_SIDEWALK_RUN_METRES = 1.5;
const MIN_SOURCE_SIDEWALK_RUN_METRES = 0.05;
const MIN_SUBDIVIDED_SLICE_METRES = 0.45;
const MIN_ALLEY_TRIM_RUN_METRES = 1.5;
const JUNCTION_NODE_RADIUS_METRES = 1.0;
const LANE_MARK_JUNCTION_CLEARANCE_METRES = 3.6;
const LANE_MARK_END_MARGIN_METRES = 2.4;
const SAME_ELEVATION_TOLERANCE_METRES = 0.5;
const ROAD_CLASS_SURFACE_OFFSETS = Object.values(ROAD_SURFACE_ELEVATION_OFFSET_BY_CLASS);
const ROAD_CLASS_SURFACE_SPAN_METRES =
  Math.max(...ROAD_CLASS_SURFACE_OFFSETS) - Math.min(...ROAD_CLASS_SURFACE_OFFSETS);
// Tallest step between adjoining support surfaces an agent may take: one kerb between two decks
// whose class surface offsets differ the most, plus flush-ramp and round3 slack. Anything taller
// is a cliff with no connecting surface.
export const MAX_SUPPORT_SURFACE_STEP_METRES =
  SIDEWALK_RISE_METRES + ROAD_CLASS_SURFACE_SPAN_METRES + SIDEWALK_RAMP_END_OFFSET_METRES + 0.004;
export const ROAD_AGENT_LIFT_METRES = 0.004;
export const SIDEWALK_PEDESTRIAN_HEADROOM_METRES = 2.2;
export const ROAD_VEHICLE_CLEARANCE_METRES = LIFE_DIMENSIONS.bus.height;
const ELEVATION_TIE_EPSILON_METRES = 1e-4;

function decksVerticallyConflict(
  sidewalkLayer: number,
  sidewalkRoadY: number,
  deckLayer: number,
  deckY: number,
  sidewalkMinY = sidewalkRoadY + SIDEWALK_SUBSTRATE_OFFSET_METRES,
  sidewalkTopY = sidewalkRoadY + SIDEWALK_RISE_METRES,
): boolean {
  if (
    sidewalkLayer === deckLayer &&
    Math.abs(deckY - sidewalkRoadY) <= SAME_ELEVATION_TOLERANCE_METRES
  ) {
    return true;
  }
  return (
    sidewalkMinY <= deckY + ROAD_VEHICLE_CLEARANCE_METRES + 0.01 &&
    deckY <= sidewalkTopY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES + 0.01
  );
}

function sidewalksVerticallyConflict(
  aLayer: number,
  aRoadY: number,
  aMinY: number,
  aTopY: number,
  bLayer: number,
  bRoadY: number,
  bMinY: number,
  bTopY: number,
): boolean {
  if (aLayer === bLayer && Math.abs(aRoadY - bRoadY) <= SAME_ELEVATION_TOLERANCE_METRES) {
    return true;
  }
  return (
    aMinY <= bTopY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES + 0.01 &&
    bMinY <= aTopY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES + 0.01
  );
}

function isConnectedCrossingSurface(
  sidewalkLayer: number,
  sidewalkRoadY: number,
  otherLayer: number,
  otherRenderY: number,
  otherStructure: "surface" | "bridge" | "tunnel",
): boolean {
  return (
    otherStructure === "surface" &&
    otherLayer === sidewalkLayer &&
    Math.abs(otherRenderY - sidewalkRoadY) <= SAME_ELEVATION_TOLERANCE_METRES
  );
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;
const roundPoint = (point: Position2): Position2 => [round3(point[0]), round3(point[1])];
const round6 = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
const roundPoint6 = (point: Position2): Position2 => [round6(point[0]), round6(point[1])];

function normalizedVector(vector: Position2): Position2 {
  const length = Math.hypot(vector[0], vector[1]);
  return length > 0 ? [vector[0] / length, vector[1] / length] : [0, 0];
}

export function dedupeConsecutivePolylinePoints(
  points: readonly Position2[],
  eps = 1e-6,
): Position2[] {
  const out: Position2[] = [];
  for (const point of points) {
    const prev = out.at(-1);
    if (!prev || Math.hypot(point[0] - prev[0], point[1] - prev[1]) > eps) {
      out.push(point);
    }
  }
  return out;
}

export function offsetPolyline(points: readonly Position2[], offset: number): Position2[] {
  return points.map((point, index) => {
    let previous = point;
    for (let i = index - 1; i >= 0; i -= 1) {
      const candidate = points[i]!;
      if (Math.hypot(point[0] - candidate[0], point[1] - candidate[1]) > 1e-6) {
        previous = candidate;
        break;
      }
    }
    let next = point;
    for (let i = index + 1; i < points.length; i += 1) {
      const candidate = points[i]!;
      if (Math.hypot(candidate[0] - point[0], candidate[1] - point[1]) > 1e-6) {
        next = candidate;
        break;
      }
    }
    const before = normalizedVector([point[0] - previous[0], point[1] - previous[1]]);
    const after = normalizedVector([next[0] - point[0], next[1] - point[1]]);
    const beforeNormal: Position2 = [-before[1], before[0]];
    const afterNormal: Position2 = [-after[1], after[0]];
    const miter = normalizedVector([
      beforeNormal[0] + afterNormal[0],
      beforeNormal[1] + afterNormal[1],
    ]);
    const denominator = Math.abs(miter[0] * afterNormal[0] + miter[1] * afterNormal[1]);
    const miterLength =
      denominator > 1e-6
        ? Math.min(Math.abs(offset) / denominator, Math.abs(offset) * 4)
        : Math.abs(offset);
    const sign = offset < 0 ? -1 : 1;
    return [
      point[0] + miter[0] * miterLength * sign,
      point[1] + miter[1] * miterLength * sign,
    ] as Position2;
  });
}

export interface RoadEndpoint {
  road: RoadSegment;
  atStart: boolean;
  point: Position2;
}

export interface RoadJunctionHull {
  hull: Position2[];
  polygon: PolygonGeometry;
  dominantRoad: RoadSegment;
  renderY: number;
  endpoints: RoadEndpoint[];
  bounds: ReturnType<typeof surfaceBounds>;
}

function cross2d(a: Position2, b: Position2, c: Position2) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function convexHull(points: readonly Position2[]): Position2[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const unique = sorted.filter(
    (point, index) =>
      index === 0 ||
      Math.hypot(point[0] - sorted[index - 1]![0], point[1] - sorted[index - 1]![1]) > 1e-8,
  );
  if (unique.length < 3) return unique;

  const lower: Position2[] = [];
  unique.forEach((point) => {
    while (lower.length >= 2 && cross2d(lower.at(-2)!, lower.at(-1)!, point) <= 1e-8) {
      lower.pop();
    }
    lower.push(point);
  });

  const upper: Position2[] = [];
  [...unique].reverse().forEach((point) => {
    while (upper.length >= 2 && cross2d(upper.at(-2)!, upper.at(-1)!, point) <= 1e-8) {
      upper.pop();
    }
    upper.push(point);
  });
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

export function computeRoadJunctionHulls(roads: readonly RoadSegment[]): RoadJunctionHull[] {
  const endpointGroups: RoadEndpoint[][] = [];
  const endpointBuckets = new Map<string, Set<RoadEndpoint[]>>();
  const cellKey = (x: number, z: number) => `${x}:${z}`;
  const sortedRoads = [...roads].sort((a, b) => compareIds(a.localId, b.localId));

  const hullPtsByRoad = new Map<string, Position2[]>();
  for (const road of sortedRoads) {
    // Explicit bridge/tunnel arms stay hull-free per roadJunction.test.ts; inferred bridges (structure undefined, elevationLayer > 0) keep isolated hulls.
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (
      pts.length < 2 ||
      !road.carriagewayWidth ||
      (road.structure !== undefined && road.structure !== "surface") ||
      resolveRoadStructure(road) === "tunnel"
    ) {
      continue;
    }
    hullPtsByRoad.set(road.localId, pts);

    for (const atStart of [true, false] as const) {
      const point = atStart ? pts[0]! : pts.at(-1)!;
      const cellX = Math.floor(point[0] / ROAD_NODE_TOLERANCE_METRES);
      const cellZ = Math.floor(point[1] / ROAD_NODE_TOLERANCE_METRES);
      let matchingGroup: RoadEndpoint[] | undefined;
      const seenGroups = new Set<RoadEndpoint[]>();

      for (let offsetX = -1; offsetX <= 1 && !matchingGroup; offsetX += 1) {
        for (let offsetZ = -1; offsetZ <= 1 && !matchingGroup; offsetZ += 1) {
          const candidates = endpointBuckets.get(cellKey(cellX + offsetX, cellZ + offsetZ));
          if (!candidates) continue;
          for (const candidate of candidates) {
            if (seenGroups.has(candidate)) continue;
            seenGroups.add(candidate);
            const anchor = candidate[0]!.point;
            if (
              Math.hypot(point[0] - anchor[0], point[1] - anchor[1]) <= ROAD_NODE_TOLERANCE_METRES
            ) {
              matchingGroup = candidate;
              break;
            }
          }
        }
      }

      const endpoint: RoadEndpoint = { road, atStart, point };
      if (!matchingGroup) {
        matchingGroup = [endpoint];
        endpointGroups.push(matchingGroup);
      } else {
        matchingGroup.push(endpoint);
      }

      const key = cellKey(cellX, cellZ);
      const bucket = endpointBuckets.get(key) ?? new Set<RoadEndpoint[]>();
      bucket.add(matchingGroup);
      endpointBuckets.set(key, bucket);
    }
  }

  const hulls: RoadJunctionHull[] = [];
  for (const endpoints of endpointGroups) {
    if (endpoints.length < 2) continue;
    const byLayerAndStructure = new Map<string, RoadEndpoint[]>();
    for (const endpoint of endpoints) {
      const key = `${resolveRoadStructure(endpoint.road)}:${endpoint.road.elevationLayer}`;
      const layerEndpoints = byLayerAndStructure.get(key) ?? [];
      layerEndpoints.push(endpoint);
      byLayerAndStructure.set(key, layerEndpoints);
    }

    for (const layerEndpoints of byLayerAndStructure.values()) {
      const elevationGroups: Array<{ y: number; endpoints: RoadEndpoint[] }> = [];
      for (const endpoint of layerEndpoints) {
        const y = roadDisplayElevation(endpoint.road);
        const elevationGroup = elevationGroups.find(
          (candidate) => Math.abs(candidate.y - y) <= ROAD_NODE_TOLERANCE_METRES,
        );
        if (elevationGroup) elevationGroup.endpoints.push(endpoint);
        else elevationGroups.push({ y, endpoints: [endpoint] });
      }

      for (const { endpoints: sameElevationEndpoints } of elevationGroups) {
        if (sameElevationEndpoints.length < 2) continue;
        const boundaryPoints: Position2[] = [];
        for (const { road, atStart } of sameElevationEndpoints) {
          const pts =
            hullPtsByRoad.get(road.localId) ?? dedupeConsecutivePolylinePoints(road.polylineENU);
          const halfWidth = road.carriagewayWidth! / 2;
          const left = offsetPolyline(pts, halfWidth);
          const right = offsetPolyline(pts, -halfWidth);
          const endpointIndex = atStart ? 0 : pts.length - 1;
          const leftPoint = left[endpointIndex];
          const rightPoint = right[endpointIndex];
          if (leftPoint && rightPoint) boundaryPoints.push(leftPoint, rightPoint);
        }

        const hull = convexHull(boundaryPoints);
        if (hull.length < 3) continue;
        const polygon: PolygonGeometry = { type: "Polygon", coordinates: [[...hull, hull[0]!]] };
        if (Math.abs(signedRingArea(polygon.coordinates[0]!)) < 1e-3) continue;

        const dominantEndpoint = sameElevationEndpoints.reduce((best, candidate) => {
          const bestRank = roadDominanceRank(best.road);
          const candidateRank = roadDominanceRank(candidate.road);
          if (candidateRank !== bestRank) return candidateRank > bestRank ? candidate : best;
          const bw = best.road.carriagewayWidth ?? 0;
          const cw = candidate.road.carriagewayWidth ?? 0;
          if (cw !== bw) return cw > bw ? candidate : best;
          return compareIds(candidate.road.localId, best.road.localId) < 0 ? candidate : best;
        });

        hulls.push({
          hull,
          polygon,
          dominantRoad: dominantEndpoint.road,
          renderY: roadSurfaceRenderElevation(dominantEndpoint.road),
          endpoints: sameElevationEndpoints,
          bounds: surfaceBounds(polygon),
        });
      }
    }
  }
  return hulls;
}

export type SidewalkOrigin = "source" | "estimated_procedural";

export interface SidewalkWidthResolution {
  origin: SidewalkOrigin;
  leftTiers: readonly number[];
  rightTiers: readonly number[];
  leftMax: number;
  rightMax: number;
}

export function resolveRoadStructure(
  road: Pick<RoadSegment, "structure" | "elevationLayer">,
): "surface" | "bridge" | "tunnel" {
  if (road.structure === "tunnel" || (road.structure === undefined && road.elevationLayer < 0)) {
    return "tunnel";
  }
  if (road.structure === "bridge" || (road.structure === undefined && road.elevationLayer > 0)) {
    return "bridge";
  }
  return "surface";
}

function isSourcedSidewalkQuality(quality: QualityStatus): boolean {
  return quality === "verified" || quality === "source_only" || quality === "synthetic";
}

export function resolveSidewalkWidths(road: RoadSegment): SidewalkWidthResolution {
  if (road.sidewalkWidths !== undefined) {
    const [leftRaw, rightRaw] = road.sidewalkWidths;
    const leftMax =
      typeof leftRaw === "number" && Number.isFinite(leftRaw) && leftRaw > 0 ? leftRaw : 0;
    const rightMax =
      typeof rightRaw === "number" && Number.isFinite(rightRaw) && rightRaw > 0 ? rightRaw : 0;
    const origin: SidewalkOrigin = isSourcedSidewalkQuality(
      road.attributes?.["sidewalkWidths"]?.quality ?? road.provenance.quality,
    )
      ? "source"
      : "estimated_procedural";
    return {
      origin,
      leftTiers: leftMax > 0 ? [leftMax] : [],
      rightTiers: rightMax > 0 ? [rightMax] : [],
      leftMax,
      rightMax,
    };
  }
  const structure = resolveRoadStructure(road);
  const width = road.carriagewayWidth ?? 0;
  const tiers =
    structure === "surface" && width >= 5 ? (SIDEWALK_WIDTH_TIERS[road.roadClass] ?? []) : [];
  const maxWidth = tiers[0] ?? 0;
  return {
    origin: "estimated_procedural",
    leftTiers: tiers,
    rightTiers: tiers,
    leftMax: maxWidth,
    rightMax: maxWidth,
  };
}

export function roadDominanceRank(road: RoadSegment): number {
  return ROAD_DOMINANCE_BY_CLASS[road.roadClass] ?? 1;
}

export function roadDisplayElevation(road: RoadSegment): number {
  const structuralLayer =
    road.structure === "tunnel"
      ? Math.min(road.elevationLayer, -1)
      : road.structure === "bridge"
        ? Math.max(road.elevationLayer, 1)
        : road.elevationLayer;
  return road.baseElevation ?? DEFAULT_ROAD_DECK_Y + structuralLayer * 4.5;
}

export function roadSurfaceRenderElevation(road: RoadSegment): number {
  const base = roadDisplayElevation(road);
  if (road.baseElevation !== undefined) return base;
  return round3(base + (ROAD_SURFACE_ELEVATION_OFFSET_BY_CLASS[road.roadClass] ?? 0));
}

// Residential unknown/asphalt preserves #67716c (roughness 0.92, offset -1) required by weather/junction contracts.
export function resolveRoadSurfaceStyle(road: RoadSegment): RoadSurfaceStyle {
  if (road.surface === "concrete") {
    const isAlley = road.roadClass === "alley";
    return {
      styleClass: isAlley ? "alley_concrete" : "surveyed_concrete",
      color: "#8b887e",
      roughness: 0.92,
      metalness: 0,
      polygonOffsetFactor: isAlley ? -0.25 : -1,
      polygonOffsetUnits: isAlley ? -0.25 : -1,
    };
  }
  if (road.surface === "paving") {
    return {
      styleClass: "surveyed_paving",
      color: "#9c846c",
      roughness: 0.92,
      metalness: 0,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    };
  }
  if (road.surface === "asphalt") {
    if (road.roadClass === "primary") {
      return {
        styleClass: "primary_asphalt",
        color: "#57605c",
        roughness: 0.92,
        metalness: 0,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      };
    }
    if (road.roadClass === "secondary") {
      return {
        styleClass: "secondary_asphalt",
        color: "#5f6864",
        roughness: 0.92,
        metalness: 0,
        polygonOffsetFactor: -1.5,
        polygonOffsetUnits: -1.5,
      };
    }
    return {
      styleClass: "residential_asphalt",
      color: "#67716c",
      roughness: 0.92,
      metalness: 0,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    };
  }

  switch (road.roadClass) {
    case "primary":
      return {
        styleClass: "primary_asphalt",
        color: "#57605c",
        roughness: 0.92,
        metalness: 0,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      };
    case "secondary":
      return {
        styleClass: "secondary_asphalt",
        color: "#5f6864",
        roughness: 0.92,
        metalness: 0,
        polygonOffsetFactor: -1.5,
        polygonOffsetUnits: -1.5,
      };
    case "residential":
    case "unknown":
      return {
        styleClass: "residential_asphalt",
        color: "#67716c",
        roughness: 0.92,
        metalness: 0,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      };
    case "service":
      return {
        styleClass: "service_pavement",
        color: "#767b75",
        roughness: 0.92,
        metalness: 0,
        polygonOffsetFactor: -0.5,
        polygonOffsetUnits: -0.5,
      };
    case "alley":
      return {
        styleClass: "alley_concrete",
        color: "#8b887e",
        roughness: 0.92,
        metalness: 0,
        polygonOffsetFactor: -0.25,
        polygonOffsetUnits: -0.25,
      };
  }
}

const EMPTY_GRID_RESULTS: readonly never[] = Object.freeze([]);

interface SpatialCell<T> {
  items: T[];
  ids: number[];
}

export class SpatialGrid<T> {
  private readonly columns = new Map<number, Map<number, SpatialCell<T>>>();
  private readonly itemIds: Map<T, number> | null;
  private nextId = 0;
  private seenStamp = new Int32Array(64);
  private stamp = 0;

  constructor(
    private readonly cellMetres = SPATIAL_CELL_METRES,
    uniqueInserts = false,
  ) {
    this.itemIds = uniqueInserts ? null : new Map<T, number>();
  }

  private acquireStamp(): number {
    if (this.seenStamp.length < this.nextId) {
      let nextLen = this.seenStamp.length;
      while (nextLen < this.nextId) nextLen *= 2;
      this.seenStamp = new Int32Array(nextLen);
      this.stamp = 0;
    }
    if (this.stamp === 0x7fffffff) {
      this.seenStamp.fill(0);
      this.stamp = 0;
    }
    return ++this.stamp;
  }

  insert(minX: number, minZ: number, maxX: number, maxZ: number, item: T) {
    let id: number;
    if (this.itemIds === null) {
      id = this.nextId++;
    } else {
      const existing = this.itemIds.get(item);
      if (existing === undefined) {
        id = this.nextId++;
        this.itemIds.set(item, id);
      } else {
        id = existing;
      }
    }
    const startX = Math.floor(minX / this.cellMetres);
    const endX = Math.floor(maxX / this.cellMetres);
    const startZ = Math.floor(minZ / this.cellMetres);
    const endZ = Math.floor(maxZ / this.cellMetres);
    for (let x = startX; x <= endX; x++) {
      let column = this.columns.get(x);
      if (!column) {
        column = new Map<number, SpatialCell<T>>();
        this.columns.set(x, column);
      }
      for (let z = startZ; z <= endZ; z++) {
        const cell = column.get(z);
        if (cell) {
          cell.items.push(item);
          cell.ids.push(id);
        } else {
          column.set(z, { items: [item], ids: [id] });
        }
      }
    }
  }

  queryXZ(x: number, z: number): readonly T[] {
    return (
      this.columns.get(Math.floor(x / this.cellMetres))?.get(Math.floor(z / this.cellMetres))
        ?.items ?? EMPTY_GRID_RESULTS
    );
  }

  queryPoint(point: Position2): readonly T[] {
    return this.queryXZ(point[0], point[1]);
  }

  querySurfaceBounds(minX: number, minZ: number, maxX: number, maxZ: number): readonly T[] {
    const startX = Math.floor(minX / this.cellMetres);
    const endX = Math.floor(maxX / this.cellMetres);
    const startZ = Math.floor(minZ / this.cellMetres);
    const endZ = Math.floor(maxZ / this.cellMetres);
    if (startX === endX && startZ === endZ)
      return this.columns.get(startX)?.get(startZ)?.items ?? EMPTY_GRID_RESULTS;
    let firstCell: SpatialCell<T> | null = null;
    let out: T[] | null = null;
    let stamp = 0;
    let stamps: Int32Array | null = null;
    for (let x = startX; x <= endX; x++) {
      const column = this.columns.get(x);
      if (!column) continue;
      for (let z = startZ; z <= endZ; z++) {
        const cell = column.get(z);
        if (!cell || cell.items.length === 0) continue;
        if (!firstCell) {
          firstCell = cell;
        } else {
          if (!out) {
            stamp = this.acquireStamp();
            stamps = this.seenStamp;
            out = [];
            const fItems = firstCell.items;
            const fIds = firstCell.ids;
            for (let i = 0; i < fItems.length; i++) {
              const id = fIds[i]!;
              if (stamps[id] !== stamp) {
                stamps[id] = stamp;
                out.push(fItems[i]!);
              }
            }
          }
          const cItems = cell.items;
          const cIds = cell.ids;
          for (let i = 0; i < cItems.length; i++) {
            const id = cIds[i]!;
            if (stamps![id] !== stamp) {
              stamps![id] = stamp;
              out.push(cItems[i]!);
            }
          }
        }
      }
    }
    if (out) return out;
    return firstCell ? firstCell.items : EMPTY_GRID_RESULTS;
  }

  querySurfaceBoundsInto(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    entries: T[],
    start: number,
  ): number {
    const startX = Math.floor(minX / this.cellMetres);
    const endX = Math.floor(maxX / this.cellMetres);
    const startZ = Math.floor(minZ / this.cellMetres);
    const endZ = Math.floor(maxZ / this.cellMetres);
    if (startX === endX && startZ === endZ) {
      const cell = this.columns.get(startX)?.get(startZ);
      if (!cell) return start;
      const items = cell.items;
      let end = start;
      for (let i = 0; i < items.length; i++) entries[end++] = items[i]!;
      return end;
    }
    let firstCell: SpatialCell<T> | null = null;
    let end = start;
    let stamp = 0;
    let stamps: Int32Array | null = null;
    for (let x = startX; x <= endX; x++) {
      const column = this.columns.get(x);
      if (!column) continue;
      for (let z = startZ; z <= endZ; z++) {
        const cell = column.get(z);
        if (!cell || cell.items.length === 0) continue;
        if (!firstCell) {
          firstCell = cell;
        } else {
          if (!stamps) {
            stamp = this.acquireStamp();
            stamps = this.seenStamp;
            const fItems = firstCell.items;
            const fIds = firstCell.ids;
            for (let i = 0; i < fItems.length; i++) {
              const id = fIds[i]!;
              if (stamps[id] !== stamp) {
                stamps[id] = stamp;
                entries[end++] = fItems[i]!;
              }
            }
          }
          const cItems = cell.items;
          const cIds = cell.ids;
          for (let i = 0; i < cItems.length; i++) {
            const id = cIds[i]!;
            if (stamps[id] !== stamp) {
              stamps[id] = stamp;
              entries[end++] = cItems[i]!;
            }
          }
        }
      }
    }
    if (!stamps && firstCell) {
      const items = firstCell.items;
      for (let i = 0; i < items.length; i++) entries[end++] = items[i]!;
    }
    return end;
  }

  queryBounds(minX: number, minZ: number, maxX: number, maxZ: number): T[] {
    const startX = Math.floor(minX / this.cellMetres);
    const endX = Math.floor(maxX / this.cellMetres);
    const startZ = Math.floor(minZ / this.cellMetres);
    const endZ = Math.floor(maxZ / this.cellMetres);
    if (startX === endX && startZ === endZ) {
      const cell = this.columns.get(startX)?.get(startZ);
      return cell ? cell.items.slice() : [];
    }
    let firstCell: SpatialCell<T> | null = null;
    let out: T[] | null = null;
    let stamp = 0;
    let stamps: Int32Array | null = null;
    for (let x = startX; x <= endX; x++) {
      const column = this.columns.get(x);
      if (!column) continue;
      for (let z = startZ; z <= endZ; z++) {
        const cell = column.get(z);
        if (!cell || cell.items.length === 0) continue;
        if (!firstCell) {
          firstCell = cell;
        } else {
          if (!out) {
            stamp = this.acquireStamp();
            stamps = this.seenStamp;
            out = [];
            const fItems = firstCell.items;
            const fIds = firstCell.ids;
            for (let i = 0; i < fItems.length; i++) {
              const id = fIds[i]!;
              if (stamps[id] !== stamp) {
                stamps[id] = stamp;
                out.push(fItems[i]!);
              }
            }
          }
          const cItems = cell.items;
          const cIds = cell.ids;
          for (let i = 0; i < cItems.length; i++) {
            const id = cIds[i]!;
            if (stamps![id] !== stamp) {
              stamps![id] = stamp;
              out.push(cItems[i]!);
            }
          }
        }
      }
    }
    if (out) return out;
    return firstCell ? firstCell.items.slice() : [];
  }
}

export function boundsOverlap2d(
  a: { minX: number; minZ: number; maxX: number; maxZ: number },
  b: { minX: number; minZ: number; maxX: number; maxZ: number },
): boolean {
  return !(a.maxX < b.minX || b.maxX < a.minX || a.maxZ < b.minZ || b.maxZ < a.minZ);
}

interface IndexedSegment {
  roadId: string;
  structure: "surface" | "bridge" | "tunnel";
  halfWidth: number;
  y: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  a: Position2;
  b: Position2;
  ux: number;
  uz: number;
  length: number;
}

interface IndexedJunction {
  point: Position2;
  y: number;
}

function closestPointOnSegment(
  point: Position2,
  a: Position2,
  b: Position2,
): { closest: Position2; distance: number; t: number } {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lengthSq = dx * dx + dz * dz;
  const t =
    lengthSq === 0
      ? 0
      : Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSq));
  const closest: Position2 = [a[0] + t * dx, a[1] + t * dz];
  return { closest, distance: Math.hypot(point[0] - closest[0], point[1] - closest[1]), t };
}

function isSmoothContinuation(
  a: Position2,
  b: Position2,
  ux: number,
  uz: number,
  halfWidth: number,
  other: IndexedSegment,
): boolean {
  if (other.halfWidth > halfWidth + 0.25) return false;
  const startSharedA = Math.hypot(a[0] - other.a[0], a[1] - other.a[1]) <= JUNCTION_NODE_TOLERANCE;
  const startSharedB = Math.hypot(a[0] - other.b[0], a[1] - other.b[1]) <= JUNCTION_NODE_TOLERANCE;
  if (startSharedA || startSharedB) {
    const outX = startSharedA ? other.ux : -other.ux;
    const outZ = startSharedA ? other.uz : -other.uz;
    if (ux * outX + uz * outZ < -0.7) return true;
  }
  const endSharedA = Math.hypot(b[0] - other.a[0], b[1] - other.a[1]) <= JUNCTION_NODE_TOLERANCE;
  const endSharedB = Math.hypot(b[0] - other.b[0], b[1] - other.b[1]) <= JUNCTION_NODE_TOLERANCE;
  if (endSharedA || endSharedB) {
    const outX = endSharedA ? other.ux : -other.ux;
    const outZ = endSharedA ? other.uz : -other.uz;
    if (-ux * outX + -uz * outZ < -0.7) return true;
  }
  return false;
}

const JUNCTION_NODE_TOLERANCE = 0.5;

function quadPoints(
  a: Position2,
  ux: number,
  uz: number,
  tStart: number,
  tEnd: number,
  leftOffset: number,
  rightOffset: number,
): { aLeft: Position2; aRight: Position2; bLeft: Position2; bRight: Position2 } {
  const nx = -uz;
  const nz = ux;
  const startX = a[0] + ux * tStart;
  const startZ = a[1] + uz * tStart;
  const endX = a[0] + ux * tEnd;
  const endZ = a[1] + uz * tEnd;
  return {
    aLeft: [startX + nx * leftOffset, startZ + nz * leftOffset],
    aRight: [startX + nx * rightOffset, startZ + nz * rightOffset],
    bLeft: [endX + nx * leftOffset, endZ + nz * leftOffset],
    bRight: [endX + nx * rightOffset, endZ + nz * rightOffset],
  };
}

function emptyStyledCounts(): Record<StreetSurfaceStyleClass, number> {
  return {
    primary_asphalt: 0,
    secondary_asphalt: 0,
    residential_asphalt: 0,
    service_pavement: 0,
    alley_concrete: 0,
    surveyed_concrete: 0,
    surveyed_paving: 0,
  };
}

const compareIds = (first: string, second: string) =>
  first < second ? -1 : first > second ? 1 : 0;

export function planProceduralStreetTrim(
  world: WorldData,
  laneCounts?: ReadonlyMap<string, 1 | 2 | 3>,
): ProceduralStreetTrimPlan {
  const styledRoadCounts = emptyStyledCounts();
  const countsByKind: Record<ProceduralStreetTrimKind, number> = {
    inferred_sidewalk: 0,
    curb: 0,
    lane_marking: 0,
    alley_trim: 0,
  };

  const sortedRoads = [...world.roads].sort((first, second) =>
    compareIds(first.localId, second.localId),
  );
  for (const road of sortedRoads) {
    if (dedupeConsecutivePolylinePoints(road.polylineENU).length < 2 || !road.carriagewayWidth) {
      continue;
    }
    styledRoadCounts[resolveRoadSurfaceStyle(road).styleClass] += 1;
  }

  const segmentGrid = new SpatialGrid<IndexedSegment>();
  const endpoints: Array<{
    roadId: string;
    point: Position2;
    outX: number;
    outZ: number;
    y: number;
  }> = [];

  for (const road of sortedRoads) {
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (pts.length < 2 || !road.carriagewayWidth || road.carriagewayWidth <= 0) continue;
    const structure = resolveRoadStructure(road);
    const halfWidth = road.carriagewayWidth / 2;
    const y = roadDisplayElevation(road);
    for (let index = 0; index < pts.length - 1; index += 1) {
      const a = pts[index]!;
      const b = pts[index + 1]!;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length <= 1e-6) continue;
      const ux = (b[0] - a[0]) / length;
      const uz = (b[1] - a[1]) / length;
      const pad = halfWidth + 4.5;
      const segMinX = Math.min(a[0], b[0]) - pad;
      const segMinZ = Math.min(a[1], b[1]) - pad;
      const segMaxX = Math.max(a[0], b[0]) + pad;
      const segMaxZ = Math.max(a[1], b[1]) + pad;
      segmentGrid.insert(segMinX, segMinZ, segMaxX, segMaxZ, {
        roadId: road.localId,
        structure,
        halfWidth,
        y,
        minX: segMinX,
        minZ: segMinZ,
        maxX: segMaxX,
        maxZ: segMaxZ,
        a,
        b,
        ux,
        uz,
        length,
      });
    }
    const first = pts[0]!;
    const second = pts[1]!;
    const startLen = Math.hypot(second[0] - first[0], second[1] - first[1]);
    if (startLen > 1e-6) {
      endpoints.push({
        roadId: road.localId,
        point: first,
        outX: (second[0] - first[0]) / startLen,
        outZ: (second[1] - first[1]) / startLen,
        y,
      });
    }
    const last = pts[pts.length - 1]!;
    const prev = pts[pts.length - 2]!;
    const endLen = Math.hypot(last[0] - prev[0], last[1] - prev[1]);
    if (endLen > 1e-6) {
      endpoints.push({
        roadId: road.localId,
        point: last,
        outX: (prev[0] - last[0]) / endLen,
        outZ: (prev[1] - last[1]) / endLen,
        y,
      });
    }
  }

  const junctionGrid = new SpatialGrid<IndexedJunction>();
  for (const endpoint of endpoints) {
    const shared = endpoints.filter(
      (other) =>
        Math.abs(other.y - endpoint.y) <= SAME_ELEVATION_TOLERANCE_METRES &&
        Math.hypot(other.point[0] - endpoint.point[0], other.point[1] - endpoint.point[1]) <=
          JUNCTION_NODE_RADIUS_METRES,
    );
    const sharpTurn =
      shared.length === 2 &&
      shared[0]!.outX * shared[1]!.outX + shared[0]!.outZ * shared[1]!.outZ > -0.75;
    const touchesInterior = segmentGrid.queryPoint(endpoint.point).some((seg) => {
      if (seg.roadId === endpoint.roadId) return false;
      if (Math.abs(seg.y - endpoint.y) > SAME_ELEVATION_TOLERANCE_METRES) return false;
      const hit = closestPointOnSegment(endpoint.point, seg.a, seg.b);
      return hit.distance <= JUNCTION_NODE_RADIUS_METRES && hit.t > 0.04 && hit.t < 0.96;
    });
    if (shared.length >= 3 || sharpTurn || touchesInterior) {
      const r = LANE_MARK_JUNCTION_CLEARANCE_METRES;
      junctionGrid.insert(
        endpoint.point[0] - r,
        endpoint.point[1] - r,
        endpoint.point[0] + r,
        endpoint.point[1] + r,
        { point: endpoint.point, y: endpoint.y },
      );
    }
  }

  const quads: StreetTrimQuad[] = [];
  const pushQuad = (
    roadId: string,
    kind: ProceduralStreetTrimKind,
    y: number,
    coords: { aLeft: Position2; aRight: Position2; bLeft: Position2; bRight: Position2 },
  ) => {
    quads.push({
      roadId,
      kind,
      y: round3(y),
      aLeft: roundPoint(coords.aLeft),
      aRight: roundPoint(coords.aRight),
      bLeft: roundPoint(coords.bLeft),
      bRight: roundPoint(coords.bRight),
    });
    countsByKind[kind] += 1;
  };

  for (const road of sortedRoads) {
    const width = road.carriagewayWidth ?? 0;
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (pts.length < 2 || width <= 0) continue;
    const structure = resolveRoadStructure(road);
    const half = width / 2;
    const roadY = roadDisplayElevation(road);
    const roadRenderY = roadSurfaceRenderElevation(road);

    const mappedLanes = laneCounts?.get(road.localId);
    if (
      structure !== "tunnel" &&
      mappedLanes !== 1 &&
      width >= 7 &&
      (road.roadClass === "primary" || road.roadClass === "secondary")
    ) {
      const oneWay = road.direction === "forward" || road.direction === "reverse";
      const lanes = mappedLanes ?? (oneWay && width >= 11 ? 3 : 2);
      const offsets = lanes === 3 ? [-width / 6, width / 6] : [0];
      const dashLen = oneWay ? 3.6 : 4.0;
      const gapLen = oneWay ? 5.4 : 5.5;
      const markHalfWidth = oneWay ? 0.08 : 0.09;
      const period = dashLen + gapLen;

      let totalLength = 0;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const p0 = pts[i]!;
        const p1 = pts[i + 1]!;
        totalLength += Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      }

      if (totalLength >= LANE_MARK_END_MARGIN_METRES * 2 + 1.4) {
        let travelled = 0;
        for (let segIdx = 0; segIdx < pts.length - 1; segIdx += 1) {
          const a = pts[segIdx]!;
          const b = pts[segIdx + 1]!;
          const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (segLen < 1.4) {
            travelled += segLen;
            continue;
          }
          const ux = (b[0] - a[0]) / segLen;
          const uz = (b[1] - a[1]) / segLen;
          const segStartGlobal = travelled;
          const segEndGlobal = travelled + segLen;
          const firstCycle = Math.max(
            0,
            Math.floor((segStartGlobal - LANE_MARK_END_MARGIN_METRES) / period),
          );

          for (let cycle = firstCycle; ; cycle += 1) {
            const globalDashStart = LANE_MARK_END_MARGIN_METRES + cycle * period;
            if (
              globalDashStart >= Math.min(segEndGlobal, totalLength - LANE_MARK_END_MARGIN_METRES)
            )
              break;
            const globalDashEnd = Math.min(
              globalDashStart + dashLen,
              totalLength - LANE_MARK_END_MARGIN_METRES,
            );
            const localStart = Math.max(0.35, globalDashStart - segStartGlobal);
            const localEnd = Math.min(segLen - 0.35, globalDashEnd - segStartGlobal);
            if (localEnd - localStart < 1.4) continue;

            const localMid = (localStart + localEnd) / 2;
            const midPoint: Position2 = [a[0] + ux * localMid, a[1] + uz * localMid];
            const nearJunction = junctionGrid
              .queryPoint(midPoint)
              .some(
                (j) =>
                  Math.abs(j.y - roadY) <= SAME_ELEVATION_TOLERANCE_METRES &&
                  Math.hypot(midPoint[0] - j.point[0], midPoint[1] - j.point[1]) <
                    LANE_MARK_JUNCTION_CLEARANCE_METRES,
              );
            if (nearJunction) continue;

            const dashSamples: Position2[] = [
              [a[0] + ux * localStart, a[1] + uz * localStart],
              midPoint,
              [a[0] + ux * localEnd, a[1] + uz * localEnd],
            ];
            const crossesOtherCarriageway = dashSamples.some((sample) =>
              segmentGrid.queryPoint(sample).some((other) => {
                if (other.roadId === road.localId) return false;
                if (Math.abs(other.y - roadY) > SAME_ELEVATION_TOLERANCE_METRES) return false;
                if (isSmoothContinuation(a, b, ux, uz, half, other)) return false;
                return (
                  closestPointOnSegment(sample, other.a, other.b).distance < other.halfWidth + 0.25
                );
              }),
            );
            if (crossesOtherCarriageway) continue;

            for (const offset of offsets) {
              pushQuad(
                road.localId,
                "lane_marking",
                roadRenderY + 0.012,
                quadPoints(
                  a,
                  ux,
                  uz,
                  localStart,
                  localEnd,
                  offset + markHalfWidth,
                  offset - markHalfWidth,
                ),
              );
            }
          }
          travelled += segLen;
        }
      }
    }

    if (
      structure === "surface" &&
      road.roadClass === "alley" &&
      road.surface !== "asphalt" &&
      width >= 2.2
    ) {
      for (let segIdx = 0; segIdx < pts.length - 1; segIdx += 1) {
        const a = pts[segIdx]!;
        const b = pts[segIdx + 1]!;
        const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (segLen < MIN_ALLEY_TRIM_RUN_METRES) continue;
        const ux = (b[0] - a[0]) / segLen;
        const uz = (b[1] - a[1]) / segLen;
        const stepCount = Math.max(1, Math.ceil(segLen / STEP_TARGET_METRES));
        const stepLen = segLen / stepCount;

        for (const side of [1, -1] as const) {
          const leftOff = side === 1 ? half : -(half - ALLEY_TRIM_WIDTH_METRES);
          const rightOff = side === 1 ? half - ALLEY_TRIM_WIDTH_METRES : -half;
          const probeOff =
            side === 1
              ? half - ALLEY_TRIM_WIDTH_METRES * 0.5
              : -(half - ALLEY_TRIM_WIDTH_METRES * 0.5);
          const nx = -uz;
          const nz = ux;
          let runStart = 0;
          let active = false;

          const flushAlleyRun = (runEnd: number) => {
            if (!active || runEnd - runStart < MIN_ALLEY_TRIM_RUN_METRES) return;
            pushQuad(
              road.localId,
              "alley_trim",
              roadRenderY + 0.003,
              quadPoints(a, ux, uz, runStart, runEnd, leftOff, rightOff),
            );
          };

          for (let step = 0; step < stepCount; step += 1) {
            const t0 = step * stepLen;
            const t1 = (step + 1) * stepLen;
            const tMid = (t0 + t1) / 2;
            const probes: Position2[] = [
              Math.min(t1, t0 + 0.15),
              tMid,
              Math.max(t0, t1 - 0.15),
            ].map((sampleT) => [
              a[0] + ux * sampleT + nx * probeOff,
              a[1] + uz * sampleT + nz * probeOff,
            ]);
            const blocked = probes.some((probe) =>
              segmentGrid.queryPoint(probe).some((other) => {
                if (other.roadId === road.localId || other.structure !== "surface") return false;
                if (Math.abs(other.y - roadY) > SAME_ELEVATION_TOLERANCE_METRES) return false;
                if (isSmoothContinuation(a, b, ux, uz, half, other)) return false;
                return (
                  closestPointOnSegment(probe, other.a, other.b).distance < other.halfWidth + 0.1
                );
              }),
            );

            if (!blocked && !active) {
              runStart = t0;
              active = true;
            } else if (blocked && active) {
              flushAlleyRun(t0);
              active = false;
            }
          }
          flushAlleyRun(segLen);
        }
      }
    }
  }

  return {
    origin: "estimated_procedural",
    quads,
    countsByKind,
    styledRoadCounts,
  };
}

export interface RaisedSidewalkSeamSample {
  readonly frac: number;
  readonly topY: number;
}

export interface RaisedSidewalkPoint {
  readonly inner: readonly [number, number];
  readonly curb: readonly [number, number];
  readonly outer: readonly [number, number];
  readonly topY: number;
  readonly seamProfile?: readonly RaisedSidewalkSeamSample[];
}

export interface RaisedSidewalkQuadStrip {
  isCurb: boolean;
  a0: Position2;
  yA0: number;
  a1: Position2;
  yA1: number;
  b1: Position2;
  yB1: number;
  b0: Position2;
  yB0: number;
}

function clonePos2(p: readonly [number, number]): Position2 {
  return [p[0], p[1]];
}

export function raisedSidewalkPointTopYAt(pt: RaisedSidewalkPoint, frac: number): number {
  const profile = pt.seamProfile;
  if (!profile || profile.length === 0) return pt.topY;
  const clamped = Math.max(0, Math.min(1, frac));
  if (clamped <= profile[0]!.frac + 1e-6) return profile[0]!.topY;
  for (let i = 0; i < profile.length - 1; i += 1) {
    const a = profile[i]!;
    const b = profile[i + 1]!;
    if (clamped <= b.frac + 1e-6) {
      const span = b.frac - a.frac;
      if (span <= 1e-6) return b.topY;
      const u = Math.max(0, Math.min(1, (clamped - a.frac) / span));
      return a.topY + (b.topY - a.topY) * u;
    }
  }
  return profile[profile.length - 1]!.topY;
}

export function raisedSidewalkPointPosAt(
  pt: RaisedSidewalkPoint,
  frac: number,
  curbFrac: number,
): Position2 {
  if (frac <= 1e-6) return clonePos2(pt.inner);
  if (frac >= 1 - 1e-6) return clonePos2(pt.outer);
  if (curbFrac > 1e-6 && curbFrac < 1 - 1e-6) {
    if (Math.abs(frac - curbFrac) <= 1e-6) return clonePos2(pt.curb);
    if (frac < curbFrac) return lerp2(pt.inner, pt.curb, frac / curbFrac);
    return lerp2(pt.curb, pt.outer, (frac - curbFrac) / (1 - curbFrac));
  }
  return lerp2(pt.inner, pt.outer, frac);
}

export function raisedSidewalkPointSpanY(pt: RaisedSidewalkPoint): { minY: number; maxY: number } {
  const profile = pt.seamProfile;
  if (!profile || profile.length === 0) return { minY: pt.topY, maxY: pt.topY };
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of profile) {
    if (s.topY < minY) minY = s.topY;
    if (s.topY > maxY) maxY = s.topY;
  }
  return { minY, maxY };
}

export function raisedSidewalkSegmentStrips(
  p0: RaisedSidewalkPoint,
  p1: RaisedSidewalkPoint,
  curbFrac: number,
): RaisedSidewalkQuadStrip[] {
  const hasCurb = curbFrac > 1e-6 && curbFrac < 1 - 1e-6;
  if (!p0.seamProfile?.length && !p1.seamProfile?.length) {
    if (!hasCurb) {
      return [
        {
          isCurb: false,
          a0: clonePos2(p0.inner),
          yA0: p0.topY,
          a1: clonePos2(p1.inner),
          yA1: p1.topY,
          b1: clonePos2(p1.outer),
          yB1: p1.topY,
          b0: clonePos2(p0.outer),
          yB0: p0.topY,
        },
      ];
    }
    return [
      {
        isCurb: true,
        a0: clonePos2(p0.inner),
        yA0: p0.topY,
        a1: clonePos2(p1.inner),
        yA1: p1.topY,
        b1: clonePos2(p1.curb),
        yB1: p1.topY,
        b0: clonePos2(p0.curb),
        yB0: p0.topY,
      },
      {
        isCurb: false,
        a0: clonePos2(p0.curb),
        yA0: p0.topY,
        a1: clonePos2(p1.curb),
        yA1: p1.topY,
        b1: clonePos2(p1.outer),
        yB1: p1.topY,
        b0: clonePos2(p0.outer),
        yB0: p0.topY,
      },
    ];
  }

  const rawFracs: number[] = [0, 1];
  if (hasCurb) rawFracs.push(curbFrac);
  for (const s of p0.seamProfile ?? []) rawFracs.push(s.frac);
  for (const s of p1.seamProfile ?? []) rawFracs.push(s.frac);
  const fracs = dedupeSeamFracs(rawFracs, curbFrac, 1e-4);
  const strips: RaisedSidewalkQuadStrip[] = [];
  for (let i = 0; i < fracs.length - 1; i += 1) {
    const fL = fracs[i]!;
    const fR = fracs[i + 1]!;
    if (fR - fL <= 1e-6) continue;
    strips.push({
      isCurb: hasCurb && fR <= curbFrac + 1e-4,
      a0: raisedSidewalkPointPosAt(p0, fL, curbFrac),
      yA0: raisedSidewalkPointTopYAt(p0, fL),
      a1: raisedSidewalkPointPosAt(p1, fL, curbFrac),
      yA1: raisedSidewalkPointTopYAt(p1, fL),
      b1: raisedSidewalkPointPosAt(p1, fR, curbFrac),
      yB1: raisedSidewalkPointTopYAt(p1, fR),
      b0: raisedSidewalkPointPosAt(p0, fR, curbFrac),
      yB0: raisedSidewalkPointTopYAt(p0, fR),
    });
  }
  return strips;
}

export interface RaisedSidewalkRun {
  readonly id: string;
  readonly roadId: string;
  readonly roadClass: RoadClass;
  readonly elevationLayer: number;
  readonly side: 1 | -1;
  readonly origin: "source" | "estimated_procedural";
  readonly width: number;
  readonly curbWidth: number;
  readonly roadRenderY: number;
  readonly deckTopY: number;
  readonly substrateY: number;
  readonly startRampMetres: number;
  readonly endRampMetres: number;
  readonly points: readonly RaisedSidewalkPoint[];
  readonly bounds: {
    readonly minX: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxZ: number;
  };
}

export interface RaisedSidewalkPlan {
  readonly origin: "mixed" | "source" | "estimated_procedural" | "none";
  readonly runs: readonly RaisedSidewalkRun[];
  readonly countsByOrigin: { readonly source: number; readonly estimated_procedural: number };
}

interface IndexedPolygonObstacle {
  polygon: PolygonGeometry;
  bounds: { minX: number; minZ: number; maxX: number; maxZ: number };
  minY: number;
  maxY: number;
  roofPrism?: PitchedRoofPrism;
  convexPieces?: Array<{
    verts: Position2[];
    polygon: PolygonGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }>;
}

interface IndexedRoadQuad {
  roadId: string;
  segIdx: number;
  structure: "surface" | "bridge" | "tunnel";
  elevationLayer: number;
  renderY: number;
  halfWidth: number;
  a: Position2;
  b: Position2;
  ux: number;
  uz: number;
  sidewalkOrigin: "source" | "estimated_procedural";
  leftSidewalkTiers: readonly number[];
  rightSidewalkTiers: readonly number[];
  polygon: PolygonGeometry;
  convexFace: Position2[] | null;
  bounds: { minX: number; minZ: number; maxX: number; maxZ: number };
}

interface SidewalkSlice {
  segIdx: number;
  t0: number;
  t1: number;
  segLen: number;
  ux: number;
  uz: number;
  width: number;
  in0: Position2;
  in1: Position2;
  out0: Position2;
  out1: Position2;
  curb0: Position2;
  curb1: Position2;
  startBlock: "none" | "road" | "obstacle";
  endBlock: "none" | "road" | "obstacle";
  startBlockSource?: "carriageway" | "sidewalk" | undefined;
  endBlockSource?: "carriageway" | "sidewalk" | undefined;
  startBlockTargetTopY?: number | undefined;
  endBlockTargetTopY?: number | undefined;
}

function dedupeSeamFracs(raw: readonly number[], curbFrac: number, tol: number): number[] {
  const hasCurb = curbFrac > 1e-6 && curbFrac < 1 - 1e-6;
  const sorted = [...raw].map((v) => Math.max(0, Math.min(1, v))).sort((a, b) => a - b);
  const out: number[] = [];
  for (const val of sorted) {
    if (hasCurb && Math.abs(val - curbFrac) <= tol) {
      if (out.length === 0 || Math.abs(out[out.length - 1]! - curbFrac) > 1e-6) {
        out.push(curbFrac);
      }
      continue;
    }
    if (Math.abs(val) <= tol) {
      if (out.length === 0 || out[out.length - 1]! > 1e-6) out.push(0);
      continue;
    }
    if (Math.abs(1 - val) <= tol) {
      if (out.length === 0 || 1 - out[out.length - 1]! > 1e-6) out.push(1);
      continue;
    }
    const prev = out[out.length - 1];
    if (prev !== undefined && Math.abs(val - prev) <= tol) continue;

    out.push(val);
  }
  if (out.length === 0 || out[0]! > 1e-6) out.unshift(0);
  else out[0] = 0;
  if (out[out.length - 1]! < 1 - 1e-6) out.push(1);
  else out[out.length - 1] = 1;
  return out;
}

function segmentIntersectionParams(
  a0: Position2,
  a1: Position2,
  b0: Position2,
  b1: Position2,
): { t: number; u: number } | null {
  const dx1 = a1[0] - a0[0];
  const dz1 = a1[1] - a0[1];
  const dx2 = b1[0] - b0[0];
  const dz2 = b1[1] - b0[1];
  const den = dx1 * dz2 - dz1 * dx2;
  if (Math.abs(den) <= 1e-12) return null;
  const rx = b0[0] - a0[0];
  const rz = b0[1] - a0[1];
  const t = (rx * dz2 - rz * dx2) / den;
  const u = (rx * dz1 - rz * dx1) / den;
  if (t >= -1e-6 && t <= 1 + 1e-6 && u >= -1e-6 && u <= 1 + 1e-6) {
    return { t: Math.max(0, Math.min(1, t)), u: Math.max(0, Math.min(1, u)) };
  }
  return null;
}

interface IndexedSeamTriangle {
  a: Position2;
  ya: number;
  b: Position2;
  yb: number;
  c: Position2;
  yc: number;
}

function lerp2(a: readonly [number, number], b: readonly [number, number], u: number): Position2 {
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
}

function makeClosedQuad(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
  d: readonly [number, number],
): PolygonGeometry {
  return {
    type: "Polygon",
    coordinates: [[clonePos2(a), clonePos2(b), clonePos2(c), clonePos2(d), clonePos2(a)]],
  };
}

function pointOnCollinearSegment(point: Position2, start: Position2, end: Position2): boolean {
  const cross =
    (end[0] - start[0]) * (point[1] - start[1]) - (end[1] - start[1]) * (point[0] - start[0]);
  return (
    Math.abs(cross) <= EPSILON &&
    point[0] >= Math.min(start[0], end[0]) - EPSILON &&
    point[0] <= Math.max(start[0], end[0]) + EPSILON &&
    point[1] >= Math.min(start[1], end[1]) - EPSILON &&
    point[1] <= Math.max(start[1], end[1]) + EPSILON
  );
}

function segmentIntersectionInclusive(
  p1: Position2,
  p2: Position2,
  p3: Position2,
  p4: Position2,
): Position2 | null {
  if (!segmentsIntersect(p1, p2, p3, p4)) return null;
  const dx1 = p2[0] - p1[0];
  const dz1 = p2[1] - p1[1];
  const dx2 = p4[0] - p3[0];
  const dz2 = p4[1] - p3[1];
  const den = dx1 * dz2 - dz1 * dx2;
  if (Math.abs(den) > 1e-12) {
    const rx = p3[0] - p1[0];
    const rz = p3[1] - p1[1];
    const t = (rx * dz2 - rz * dx2) / den;
    const u = (rx * dz1 - rz * dx1) / den;
    if (t >= -1e-6 && t <= 1 + 1e-6 && u >= -1e-6 && u <= 1 + 1e-6) {
      const clampedT = Math.min(1, Math.max(0, t));
      return [p1[0] + clampedT * dx1, p1[1] + clampedT * dz1];
    }
  }
  if (pointOnCollinearSegment(p1, p3, p4)) return p1;
  if (pointOnCollinearSegment(p2, p3, p4)) return p2;
  if (pointOnCollinearSegment(p3, p1, p2)) return p3;
  if (pointOnCollinearSegment(p4, p1, p2)) return p4;
  return null;
}

function isNonDegenerateTriangle(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
): boolean {
  if (samePos2(a, b) || samePos2(b, c) || samePos2(c, a)) return false;
  const twiceArea = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return Math.abs(twiceArea) > 2e-6;
}

function nonDegenerateTriangle(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
): PolygonGeometry | null {
  if (!isNonDegenerateTriangle(a, b, c)) return null;
  const ring: Position2[] = [clonePos2(a), clonePos2(b), clonePos2(c), clonePos2(a)];
  return { type: "Polygon", coordinates: [ring] };
}

export function ribbonQuadToSimplePolygons(
  aL: Position2,
  bL: Position2,
  bR: Position2,
  aR: Position2,
): PolygonGeometry[] {
  const quad = makeClosedQuad(aL, bL, bR, aR);
  const ring = quad.coordinates[0]!;
  if (isSimpleRing(ring)) {
    return Math.abs(signedRingArea(ring)) > 1e-6 ? [quad] : [];
  }
  const collect = (tris: Array<PolygonGeometry | null>): PolygonGeometry[] =>
    tris.filter((tri): tri is PolygonGeometry => tri !== null);
  const cross1 = segmentIntersectionInclusive(aL, bL, bR, aR);
  if (cross1) {
    return collect([nonDegenerateTriangle(aL, cross1, aR), nonDegenerateTriangle(bL, bR, cross1)]);
  }
  const cross2 = segmentIntersectionInclusive(bL, bR, aR, aL);
  if (cross2) {
    return collect([nonDegenerateTriangle(aL, bL, cross2), nonDegenerateTriangle(cross2, bR, aR)]);
  }
  return collect([nonDegenerateTriangle(aL, bL, bR), nonDegenerateTriangle(aL, bR, aR)]);
}

export interface SimpleRibbonPolygon {
  polygon: PolygonGeometry;
  triangles: Array<[Position2, Position2, Position2]>;
}

export function ribbonQuadToTriangulatedPolygons(
  aL: Position2,
  bL: Position2,
  bR: Position2,
  aR: Position2,
): SimpleRibbonPolygon[] {
  const result: SimpleRibbonPolygon[] = [];
  for (const polygon of ribbonQuadToSimplePolygons(aL, bL, bR, aR)) {
    const outer = polygon.coordinates[0];
    if (!outer || outer.length < 4) continue;
    const triangles: Array<[Position2, Position2, Position2]> = [];
    for (const tri of triangulateSimplePolygon(outer)) {
      if (tri.length !== 3) continue;
      const ring: Position2[] = [tri[0]!, tri[1]!, tri[2]!, tri[0]!];
      if (Math.abs(signedRingArea(ring)) > 1e-6) {
        triangles.push([tri[0]!, tri[1]!, tri[2]!]);
      }
    }
    if (triangles.length > 0) {
      result.push({ polygon, triangles });
    }
  }
  return result;
}

function quadBoundsOf(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
  d: readonly [number, number],
): { minX: number; minZ: number; maxX: number; maxZ: number } {
  const ax = a[0],
    az = a[1];
  const bx = b[0],
    bz = b[1];
  const cx = c[0],
    cz = c[1];
  const dx = d[0],
    dz = d[1];
  return {
    minX: Math.min(ax, bx, cx, dx),
    minZ: Math.min(az, bz, cz, dz),
    maxX: Math.max(ax, bx, cx, dx),
    maxZ: Math.max(az, bz, cz, dz),
  };
}

function samePos2(a: readonly [number, number], b: readonly [number, number]): boolean {
  return Math.abs(a[0] - b[0]) <= EPSILON && Math.abs(a[1] - b[1]) <= EPSILON;
}

function isSimpleQuad(a: Position2, b: Position2, c: Position2, d: Position2): boolean {
  if (samePos2(a, b) || samePos2(b, c) || samePos2(c, d) || samePos2(d, a)) return false;
  return !segmentsIntersect(a, b, c, d) && !segmentsIntersect(b, c, d, a);
}

function convexQuadFaceInto(
  a: Position2,
  b: Position2,
  c: Position2,
  d: Position2,
  out: [Position2, Position2, Position2, Position2],
): [Position2, Position2, Position2, Position2] | null {
  const t0 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if (!Number.isFinite(t0) || Math.abs(t0) <= EPSILON) return null;
  const t1 = (c[0] - b[0]) * (d[1] - b[1]) - (c[1] - b[1]) * (d[0] - b[0]);
  if (!Number.isFinite(t1) || Math.abs(t1) <= EPSILON || t1 * t0 < 0) return null;
  const t2 = (d[0] - c[0]) * (a[1] - c[1]) - (d[1] - c[1]) * (a[0] - c[0]);
  if (!Number.isFinite(t2) || Math.abs(t2) <= EPSILON || t2 * t0 < 0) return null;
  const t3 = (a[0] - d[0]) * (b[1] - d[1]) - (a[1] - d[1]) * (b[0] - d[0]);
  if (!Number.isFinite(t3) || Math.abs(t3) <= EPSILON || t3 * t0 < 0) return null;
  if (t0 < 0) {
    out[0] = d;
    out[1] = c;
    out[2] = b;
    out[3] = a;
  } else {
    out[0] = a;
    out[1] = b;
    out[2] = c;
    out[3] = d;
  }
  return out;
}

function convexQuadFace(
  a: Position2,
  b: Position2,
  c: Position2,
  d: Position2,
): Position2[] | null {
  return convexQuadFaceInto(a, b, c, d, [a, b, c, d]);
}

function convexQuadSeparatedFromConvex(
  ccwQuad: readonly [Position2, Position2, Position2, Position2],
  other: readonly Position2[],
): boolean {
  const n = other.length;
  for (let e = 0; e < 4; e += 1) {
    const p = ccwQuad[e]!;
    const q = ccwQuad[(e + 1) & 3]!;
    const dx = q[0] - p[0];
    const dz = q[1] - p[1];
    const px = p[0];
    const pz = p[1];
    let allOutside = true;
    for (let i = 0; i < n; i += 1) {
      const v = other[i]!;
      if (dx * (v[1] - pz) - dz * (v[0] - px) > 0) {
        allOutside = false;
        break;
      }
    }
    if (allOutside) return true;
  }
  return false;
}

function convexPolygonFace(polygon: PolygonGeometry): Position2[] | null {
  if (polygon.coordinates.length !== 1) return null;
  const ring = polygon.coordinates[0];
  if (!ring || ring.length < 4 || ring.length > 5) return null;
  const closed = samePos2(ring[0]!, ring[ring.length - 1]!);
  const n = closed ? ring.length - 1 : ring.length;
  if (n !== 3 && n !== 4) return null;
  let orientation = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const c = ring[(i + 2) % n]!;
    const turn = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (!Number.isFinite(turn) || Math.abs(turn) <= EPSILON || turn * orientation < 0) return null;
    orientation = turn;
  }
  const pts: Position2[] = [];
  if (orientation < 0) {
    for (let i = n - 1; i >= 0; i--) pts.push(ring[i]!);
  } else {
    for (let i = 0; i < n; i++) pts.push(ring[i]!);
  }
  return pts;
}

function pointOnClosedSegment2d(
  p: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
): boolean {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= 1e-12) return false;
  const cross = Math.abs(dx * (p[1] - a[1]) - dz * (p[0] - a[0]));
  if (cross > 1e-7 * Math.sqrt(lenSq)) return false;
  const dot = (p[0] - a[0]) * dx + (p[1] - a[1]) * dz;
  return dot >= -1e-7 * lenSq && dot <= (1 + 1e-7) * lenSq;
}

function pointInSimpleQuadXZ(
  x: number,
  z: number,
  q0: Position2,
  q1: Position2,
  q2: Position2,
  q3: Position2,
): boolean {
  let inside = false;
  for (let i = 0; i < 4; i += 1) {
    const p = i === 0 ? q3 : i === 1 ? q0 : i === 2 ? q1 : q2;
    const cur = i === 0 ? q0 : i === 1 ? q1 : i === 2 ? q2 : q3;
    const px = p[0];
    const pz = p[1];
    const cx = cur[0];
    const cz = cur[1];
    if (
      x >= (px < cx ? px : cx) - EPSILON &&
      x <= (px > cx ? px : cx) + EPSILON &&
      z >= (pz < cz ? pz : cz) - EPSILON &&
      z <= (pz > cz ? pz : cz) + EPSILON &&
      Math.abs((cx - px) * (z - pz) - (cz - pz) * (x - px)) <= EPSILON
    ) {
      return true;
    }
    if (cz > z !== pz > z && x < ((px - cx) * (z - cz)) / (pz - cz) + cx) {
      inside = !inside;
    }
  }
  return inside;
}

function quadIntersectsPolygonFast(
  q0: Position2,
  q1: Position2,
  q2: Position2,
  q3: Position2,
  qBounds: { minX: number; minZ: number; maxX: number; maxZ: number },
  poly: PolygonGeometry,
  polyBounds: { minX: number; minZ: number; maxX: number; maxZ: number },
): boolean {
  const qMinX = qBounds.minX - EPSILON;
  const qMaxX = qBounds.maxX + EPSILON;
  const qMinZ = qBounds.minZ - EPSILON;
  const qMaxZ = qBounds.maxZ + EPSILON;
  if (
    qMaxX < polyBounds.minX ||
    polyBounds.maxX < qMinX ||
    qMaxZ < polyBounds.minZ ||
    polyBounds.maxZ < qMinZ
  ) {
    return false;
  }
  for (let r = 0; r < poly.coordinates.length; r += 1) {
    const ring = poly.coordinates[r]!;
    const count =
      ring.length > 1 && samePos2(ring[0]!, ring[ring.length - 1]!) ? ring.length - 1 : ring.length;
    if (count < 2) continue;
    for (let i = 0; i < count; i += 1) {
      const b1 = ring[i]!;
      const b2 = ring[i + 1 === count ? 0 : i + 1]!;
      const b1x = b1[0];
      const b2x = b2[0];
      if ((b1x < b2x ? b1x : b2x) > qMaxX || (b1x > b2x ? b1x : b2x) < qMinX) continue;
      const b1z = b1[1];
      const b2z = b2[1];
      if ((b1z < b2z ? b1z : b2z) > qMaxZ || (b1z > b2z ? b1z : b2z) < qMinZ) continue;
      if (
        segmentsIntersect(q0, q1, b1, b2) ||
        segmentsIntersect(q1, q2, b1, b2) ||
        segmentsIntersect(q2, q3, b1, b2) ||
        segmentsIntersect(q3, q0, b1, b2)
      ) {
        return true;
      }
    }
  }
  if (pointInPolygonXZ(q0[0], q0[1], poly)) return true;
  const outer = poly.coordinates[0];
  const probe = outer && outer.length > 0 ? outer[0] : undefined;
  return Boolean(probe && pointInSimpleQuadXZ(probe[0], probe[1], q0, q1, q2, q3));
}

function buildBuildingObstacleGrid(
  buildings: readonly Building[],
  isSynthetic: boolean,
  grid = new SpatialGrid<IndexedPolygonObstacle>(10, true),
): SpatialGrid<IndexedPolygonObstacle> {
  const insertSurface = (
    surface: WorldData["buildings"][number]["geometry"],
    minY: number,
    maxY: number,
    roofPrism?: PitchedRoofPrism,
  ) => {
    for (const polygon of polygonsOf(surface)) {
      if (!polygon.coordinates.some((ring) => ring.length > 0)) continue;
      const bounds = surfaceBounds(polygon);
      grid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, {
        polygon,
        bounds,
        minY,
        maxY,
        ...(roofPrism ? { roofPrism } : {}),
      });
    }
  };
  for (const b of buildings) {
    if (b.hidden) continue;
    const fallbackBaseY = b.baseElevation ?? 0;
    const hasUnknownParentHeight = assessWallHeight(b, isSynthetic).status === "unknown";
    const elements: readonly VerticalMassingElement[] = b.parts?.length
      ? hasUnknownParentHeight
        ? [b, ...b.parts]
        : b.parts
      : [b];
    for (const el of elements) {
      const {
        baseY: minY,
        topY: maxY,
        heightKnown,
      } = renderedBuildingElementTopElevation(
        el,
        fallbackBaseY,
        Infinity,
        b.roofColor,
        isSynthetic,
      );
      const roofAllowance = heightKnown
        ? renderedRoofAllowance(
            el.geometry,
            el.roofType,
            el.roofHeight,
            false,
            Boolean(el.roofColor ?? b.roofColor),
          )
        : 0;
      const eaveY = heightKnown ? maxY - roofAllowance : Infinity;
      const roofPrism = heightKnown
        ? createPitchedRoofPrism(el.geometry, eaveY, el.roofType, el.roofHeight)
        : undefined;
      if (roofPrism) {
        if (eaveY > minY + 1e-4) {
          insertSurface(el.geometry, minY, eaveY);
        }
        insertSurface(el.geometry, eaveY, maxY, roofPrism);
      } else {
        insertSurface(el.geometry, minY, maxY);
      }
    }
  }
  return grid;
}

function buildObstacleGrid(world: WorldData): SpatialGrid<IndexedPolygonObstacle> {
  const grid = buildBuildingObstacleGrid(world.buildings, Boolean(world.manifest.isSynthetic));
  for (const lot of world.lots) {
    for (const polygon of polygonsOf(lot.geometry)) {
      if (!polygon.coordinates.some((ring) => ring.length > 0)) continue;
      const bounds = surfaceBounds(polygon);
      grid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, {
        polygon,
        bounds,
        minY: WORLD_GROUND_SURFACE_Y - 0.5,
        maxY: WORLD_GROUND_SURFACE_Y + SIDEWALK_RISE_METRES + SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
      });
    }
  }
  return grid;
}

function surfaceToBlockerPieces(geom: SurfaceGeometry): Array<{
  verts: Position2[];
  polygon: PolygonGeometry;
  bounds: ReturnType<typeof surfaceBounds>;
}> {
  const pieces: Array<{
    verts: Position2[];
    polygon: PolygonGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }> = [];
  for (const rawPiece of surfaceToConvexPieces(geom)) {
    const verts = cleanConvexPolygon(rawPiece);
    if (verts.length < 3 || Math.abs(signedRingArea(verts)) <= 1e-5) continue;
    const polygon: PolygonGeometry = {
      type: "Polygon",
      coordinates: [[...verts, verts[0]!]],
    };
    pieces.push({ verts, polygon, bounds: surfaceBounds(polygon) });
  }
  return pieces;
}

function obstacleIntersectsQuadAtElevation(
  obs: IndexedPolygonObstacle,
  q0: Position2,
  q1: Position2,
  q2: Position2,
  q3: Position2,
  quadBounds: { minX: number; minZ: number; maxX: number; maxZ: number },
  minY: number,
  maxY: number,
): boolean {
  if (obs.maxY < minY || obs.minY > maxY) return false;
  if (!boundsOverlap2d(quadBounds, obs.bounds)) return false;
  if (obs.roofPrism) {
    const geom = pitchedRoofSliceAt(obs.roofPrism, Math.max(obs.roofPrism.eaveY, minY));
    if (!geom) return false;
    const geomBounds = surfaceBounds(geom);
    if (!boundsOverlap2d(quadBounds, geomBounds)) return false;
    return quadIntersectsPolygonFast(q0, q1, q2, q3, quadBounds, geom, geomBounds);
  }
  return quadIntersectsPolygonFast(q0, q1, q2, q3, quadBounds, obs.polygon, obs.bounds);
}

export interface StructureSidewalkPiece {
  readonly roadId: string;
  readonly structure: "bridge" | "tunnel";
  readonly side: 1 | -1;
  readonly origin: SidewalkOrigin;
  readonly elevationLayer: number;
  readonly roadRenderY: number;
  readonly renderY: number;
  readonly segAx: number;
  readonly segAz: number;
  readonly segBx: number;
  readonly segBz: number;
  readonly polygon: PolygonGeometry;
  readonly bounds: ReturnType<typeof surfaceBounds>;
  readonly triangles: Array<[Position2, Position2, Position2]>;
}

function fanTriangulateConvex(
  verts: readonly Position2[],
): Array<[Position2, Position2, Position2]> {
  const triangles: Array<[Position2, Position2, Position2]> = [];
  for (let i = 1; i < verts.length - 1; i += 1) {
    const a = verts[0]!;
    const b = verts[i]!;
    const c = verts[i + 1]!;
    if (Math.abs(signedRingArea([a, b, c])) > 1e-6) {
      triangles.push([a, b, c]);
    }
  }
  return triangles;
}

export function planStructureSidewalks(
  roads: readonly RoadSegment[],
  sourceSurfaceBlockers?: readonly RaisedSidewalkRun[],
  buildings?: readonly Building[],
  isSynthetic = false,
): StructureSidewalkPiece[] {
  const sortedCandidates = [...roads]
    .map((road) => ({
      road,
      structure: resolveRoadStructure(road),
      sidewalk: resolveSidewalkWidths(road),
    }))
    .filter(
      (
        entry,
      ): entry is {
        road: RoadSegment;
        structure: "bridge" | "tunnel";
        sidewalk: SidewalkWidthResolution;
      } =>
        entry.structure !== "surface" &&
        dedupeConsecutivePolylinePoints(entry.road.polylineENU).length >= 2 &&
        (entry.road.carriagewayWidth ?? 0) > 0 &&
        (entry.sidewalk.leftMax > 0 || entry.sidewalk.rightMax > 0),
    )
    .sort(
      (first, second) =>
        Number(second.sidewalk.origin === "source") - Number(first.sidewalk.origin === "source") ||
        roadDominanceRank(second.road) - roadDominanceRank(first.road) ||
        compareIds(first.road.localId, second.road.localId),
    );
  if (sortedCandidates.length === 0) return [];
  const buildingGrid =
    buildings && buildings.length > 0 ? buildBuildingObstacleGrid(buildings, isSynthetic) : null;

  const carriagewayGrid = new SpatialGrid<{
    elevationLayer: number;
    renderY: number;
    verts: Position2[];
    polygon: PolygonGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }>();
  for (const road of roads) {
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (pts.length < 2 || !road.carriagewayWidth || road.carriagewayWidth <= 0) {
      continue;
    }
    const half = road.carriagewayWidth / 2;
    const left = offsetPolyline(pts, half);
    const right = offsetPolyline(pts, -half);
    const renderY = roadSurfaceRenderElevation(road);
    for (let i = 0; i < pts.length - 1; i += 1) {
      for (const { triangles } of ribbonQuadToTriangulatedPolygons(
        left[i]!,
        left[i + 1]!,
        right[i + 1]!,
        right[i]!,
      )) {
        for (const tri of triangles) {
          const verts = cleanConvexPolygon(tri);
          if (verts.length < 3 || Math.abs(signedRingArea(verts)) <= 1e-5) continue;
          const polyGeom: PolygonGeometry = {
            type: "Polygon",
            coordinates: [[...verts, verts[0]!]],
          };
          const bounds = surfaceBounds(polyGeom);
          carriagewayGrid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, {
            elevationLayer: road.elevationLayer,
            renderY,
            verts,
            polygon: polyGeom,
            bounds,
          });
        }
      }
    }
  }

  const hullGrid = new SpatialGrid<{
    elevationLayer: number;
    renderY: number;
    verts: Position2[];
    polygon: PolygonGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }>();
  for (const hull of computeRoadJunctionHulls(roads)) {
    const verts = cleanConvexPolygon(hull.hull);
    if (verts.length < 3 || Math.abs(signedRingArea(verts)) <= 1e-5) continue;
    hullGrid.insert(hull.bounds.minX, hull.bounds.minZ, hull.bounds.maxX, hull.bounds.maxZ, {
      elevationLayer: hull.dominantRoad.elevationLayer,
      renderY: hull.renderY,
      verts,
      polygon: hull.polygon,
      bounds: hull.bounds,
    });
  }

  const sourceSurfaceGrid = sourceSurfaceBlockers?.some((run) => run.origin === "source")
    ? new SpatialGrid<{
        elevationLayer: number;
        roadRenderY: number;
        minY: number;
        topY: number;
        verts: Position2[];
        polygon: PolygonGeometry;
        bounds: ReturnType<typeof surfaceBounds>;
      }>()
    : null;
  if (sourceSurfaceGrid && sourceSurfaceBlockers) {
    for (const run of sourceSurfaceBlockers) {
      if (run.origin !== "source" || run.points.length < 2) continue;
      for (let k = 0; k < run.points.length - 1; k += 1) {
        const p0 = run.points[k]!;
        const p1 = run.points[k + 1]!;
        for (const { triangles } of ribbonQuadToTriangulatedPolygons(
          clonePos2(p0.outer),
          clonePos2(p1.outer),
          clonePos2(p1.inner),
          clonePos2(p0.inner),
        )) {
          for (const tri of triangles) {
            const verts = cleanConvexPolygon(tri);
            if (verts.length < 3 || Math.abs(signedRingArea(verts)) <= 1e-5) continue;
            const polyGeom: PolygonGeometry = {
              type: "Polygon",
              coordinates: [[...verts, verts[0]!]],
            };
            const bounds = surfaceBounds(polyGeom);
            sourceSurfaceGrid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, {
              elevationLayer: run.elevationLayer,
              roadRenderY: run.roadRenderY,
              minY: run.substrateY,
              topY: run.deckTopY,
              verts,
              polygon: polyGeom,
              bounds,
            });
          }
        }
      }
    }
  }

  const emittedGrid = new SpatialGrid<{
    elevationLayer: number;
    roadRenderY: number;
    renderY: number;
    verts: Position2[];
    polygon: PolygonGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }>();
  const piecesOut: StructureSidewalkPiece[] = [];

  for (const { road, structure, sidewalk } of sortedCandidates) {
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (pts.length < 2) continue;
    const half = road.carriagewayWidth! / 2;
    const left = offsetPolyline(pts, half);
    const right = offsetPolyline(pts, -half);
    const roadRenderY = roadSurfaceRenderElevation(road);
    const renderY = round3(roadRenderY + BRIDGE_SIDEWALK_RISE_METRES);

    const sides: Array<{ side: 1 | -1; outerEdge: Position2[]; innerEdge: Position2[] }> = [];
    if (sidewalk.leftMax > 0) {
      sides.push({
        side: 1,
        outerEdge: offsetPolyline(pts, half + sidewalk.leftMax),
        innerEdge: left,
      });
    }
    if (sidewalk.rightMax > 0) {
      sides.push({
        side: -1,
        outerEdge: right,
        innerEdge: offsetPolyline(pts, -(half + sidewalk.rightMax)),
      });
    }

    for (const { side, outerEdge, innerEdge } of sides) {
      for (let i = 0; i < pts.length - 1; i += 1) {
        const segA = pts[i]!;
        const segB = pts[i + 1]!;
        for (const { triangles } of ribbonQuadToTriangulatedPolygons(
          outerEdge[i]!,
          outerEdge[i + 1]!,
          innerEdge[i + 1]!,
          innerEdge[i]!,
        )) {
          for (const tri of triangles) {
            const initVerts = cleanConvexPolygon(tri);
            if (initVerts.length < 3 || Math.abs(signedRingArea(initVerts)) <= 1e-5) continue;
            const initPoly: PolygonGeometry = {
              type: "Polygon",
              coordinates: [[...initVerts, initVerts[0]!]],
            };
            const initBounds = surfaceBounds(initPoly);
            const blockers: Array<{
              verts: Position2[];
              polygon: PolygonGeometry;
              bounds: ReturnType<typeof surfaceBounds>;
            }> = [];
            for (const other of carriagewayGrid.queryBounds(
              initBounds.minX - 0.01,
              initBounds.minZ - 0.01,
              initBounds.maxX + 0.01,
              initBounds.maxZ + 0.01,
            )) {
              if (
                decksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  other.elevationLayer,
                  other.renderY,
                  roadRenderY,
                  renderY,
                )
              ) {
                blockers.push({ verts: other.verts, polygon: other.polygon, bounds: other.bounds });
              }
            }
            for (const hull of hullGrid.queryBounds(
              initBounds.minX - 0.01,
              initBounds.minZ - 0.01,
              initBounds.maxX + 0.01,
              initBounds.maxZ + 0.01,
            )) {
              if (
                decksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  hull.elevationLayer,
                  hull.renderY,
                  roadRenderY,
                  renderY,
                )
              ) {
                blockers.push({ verts: hull.verts, polygon: hull.polygon, bounds: hull.bounds });
              }
            }
            for (const prevSw of emittedGrid.queryBounds(
              initBounds.minX - 0.01,
              initBounds.minZ - 0.01,
              initBounds.maxX + 0.01,
              initBounds.maxZ + 0.01,
            )) {
              if (
                sidewalksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  roadRenderY,
                  renderY,
                  prevSw.elevationLayer,
                  prevSw.roadRenderY,
                  prevSw.roadRenderY,
                  prevSw.renderY,
                )
              ) {
                blockers.push({
                  verts: prevSw.verts,
                  polygon: prevSw.polygon,
                  bounds: prevSw.bounds,
                });
              }
            }
            if (sidewalk.origin === "estimated_procedural" && sourceSurfaceGrid) {
              for (const src of sourceSurfaceGrid.queryBounds(
                initBounds.minX - 0.01,
                initBounds.minZ - 0.01,
                initBounds.maxX + 0.01,
                initBounds.maxZ + 0.01,
              )) {
                if (
                  sidewalksVerticallyConflict(
                    road.elevationLayer,
                    roadRenderY,
                    roadRenderY,
                    renderY,
                    src.elevationLayer,
                    src.roadRenderY,
                    src.minY,
                    src.topY,
                  )
                ) {
                  blockers.push({ verts: src.verts, polygon: src.polygon, bounds: src.bounds });
                }
              }
            }
            if (buildingGrid) {
              const minClearY = roadRenderY;
              const maxClearY = renderY + LIFE_DIMENSIONS.pedestrian.height;
              for (const obs of buildingGrid.queryBounds(
                initBounds.minX - 0.01,
                initBounds.minZ - 0.01,
                initBounds.maxX + 0.01,
                initBounds.maxZ + 0.01,
              )) {
                if (obs.maxY <= minClearY + 1e-4 || obs.minY >= maxClearY - 1e-4) continue;
                const geom = obs.roofPrism
                  ? pitchedRoofSliceAt(obs.roofPrism, Math.max(obs.roofPrism.eaveY, minClearY))
                  : obs.polygon;
                if (!geom) continue;
                const geomBounds = obs.roofPrism ? surfaceBounds(geom) : obs.bounds;
                if (!boundsOverlap2d(initBounds, geomBounds)) continue;
                const obsPieces = obs.roofPrism
                  ? surfaceToBlockerPieces(geom)
                  : (obs.convexPieces ??= surfaceToBlockerPieces(geom));
                for (const obsPiece of obsPieces) {
                  if (boundsOverlap2d(initBounds, obsPiece.bounds)) {
                    blockers.push(obsPiece);
                  }
                }
              }
            }

            let surviving: Position2[][] = [initVerts];
            for (const blocker of blockers) {
              if (surviving.length === 0) break;
              const nextSurviving: Position2[][] = [];
              for (const piece of surviving) {
                const piecePoly: PolygonGeometry = {
                  type: "Polygon",
                  coordinates: [[...piece, piece[0]!]],
                };
                if (
                  !boundsOverlap2d(surfaceBounds(piecePoly), blocker.bounds) ||
                  !polygonsHaveAreaOverlap(piecePoly, blocker.polygon)
                ) {
                  nextSurviving.push(piece);
                  continue;
                }
                for (const cut of subtractConvexPolygon(piece, blocker.verts)) {
                  if (cut.length >= 3 && Math.abs(signedRingArea(cut)) > 1e-5) {
                    nextSurviving.push(cut);
                  }
                }
              }
              surviving = nextSurviving;
            }

            for (const verts of surviving) {
              const pieceTriangles = fanTriangulateConvex(verts);
              if (pieceTriangles.length === 0) continue;
              const polygon: PolygonGeometry = {
                type: "Polygon",
                coordinates: [[...verts, verts[0]!]],
              };
              const bounds = surfaceBounds(polygon);
              piecesOut.push({
                roadId: road.localId,
                structure,
                side,
                origin: sidewalk.origin,
                elevationLayer: road.elevationLayer,
                roadRenderY,
                renderY,
                segAx: segA[0],
                segAz: segA[1],
                segBx: segB[0],
                segBz: segB[1],
                polygon,
                bounds,
                triangles: pieceTriangles,
              });
              emittedGrid.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, {
                elevationLayer: road.elevationLayer,
                roadRenderY,
                renderY,
                verts,
                polygon,
                bounds,
              });
            }
          }
        }
      }
    }
  }
  return piecesOut;
}

export function planRaisedSidewalks(world: WorldData): RaisedSidewalkPlan {
  const sortedRoads = [...world.roads].sort(
    (first, second) =>
      Number(resolveSidewalkWidths(second).origin === "source") -
        Number(resolveSidewalkWidths(first).origin === "source") ||
      roadDominanceRank(second) - roadDominanceRank(first) ||
      compareIds(first.localId, second.localId),
  );
  const dedupedPtsByRoad = sortedRoads.map((road) =>
    dedupeConsecutivePolylinePoints(road.polylineENU),
  );
  const quadConvexArea = createConvexIntersectionAreaSampler(4, 16);
  const obstacleGrid = buildObstacleGrid(world);
  const roadQuadGrid = new SpatialGrid<IndexedRoadQuad>(SPATIAL_CELL_METRES, true);
  const hullGrid = new SpatialGrid<RoadJunctionHull>(SPATIAL_CELL_METRES, true);
  type EmittedSidewalkEntry = {
    roadId: string;
    structure: "surface" | "bridge" | "tunnel";
    elevationLayer: number;
    renderY: number;
    deckTopY: number;
    minY: number;
    topY: number;
    polygon: PolygonGeometry;
    convexFace: Position2[] | null;
    bounds: ReturnType<typeof surfaceBounds>;
    triangles: IndexedSeamTriangle[];
  };
  const emittedSidewalkGrid = new SpatialGrid<EmittedSidewalkEntry>(10, true);
  const obsScratch: IndexedPolygonObstacle[] = [];
  const roadScratch: IndexedRoadQuad[] = [];
  const hullScratch: RoadJunctionHull[] = [];
  const swScratch: EmittedSidewalkEntry[] = [];
  type SameSideRawEntry = {
    segIdx: number;
    polygon: PolygonGeometry;
    convexFace: Position2[] | null;
    bounds: ReturnType<typeof surfaceBounds>;
  };
  const rawScratch: SameSideRawEntry[] = [];
  const SLICE_OK = Object.freeze({ ok: true as const, blockReason: "none" as const });
  const SLICE_BLOCK_ROAD = Object.freeze({ ok: false as const, blockReason: "road" as const });
  const SLICE_BLOCK_OBSTACLE = Object.freeze({
    ok: false as const,
    blockReason: "obstacle" as const,
  });
  const scratchInA: Position2 = [0, 0];
  const scratchInB: Position2 = [0, 0];
  const scratchOutA: Position2 = [0, 0];
  const scratchOutB: Position2 = [0, 0];
  const scratchCurbA: Position2 = [0, 0];
  const scratchCurbB: Position2 = [0, 0];
  const scratchObsOutA: Position2 = [0, 0];
  const scratchObsOutB: Position2 = [0, 0];
  const scratchBounds = { minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
  const scratchObsBounds = { minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
  const scratchConvex4: [Position2, Position2, Position2, Position2] = [
    scratchInA,
    scratchInB,
    scratchOutB,
    scratchOutA,
  ];
  const endpoints: Array<{
    roadId: string;
    atStart: boolean;
    point: Position2;
    outX: number;
    outZ: number;
    elevationLayer: number;
    y: number;
    renderY: number;
  }> = [];

  for (let roadIdx = 0; roadIdx < sortedRoads.length; roadIdx += 1) {
    const road = sortedRoads[roadIdx]!;
    const structure = resolveRoadStructure(road);
    const pts = dedupedPtsByRoad[roadIdx]!;
    if (pts.length < 2 || !road.carriagewayWidth || road.carriagewayWidth <= 0) {
      continue;
    }
    const halfWidth = road.carriagewayWidth / 2;
    const roadRes = resolveSidewalkWidths(road);
    const y = roadDisplayElevation(road);
    const renderY = roadSurfaceRenderElevation(road);
    const left = offsetPolyline(pts, halfWidth);
    const right = offsetPolyline(pts, -halfWidth);
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len <= 1e-6) continue;
      for (const polygon of ribbonQuadToSimplePolygons(
        left[i]!,
        left[i + 1]!,
        right[i + 1]!,
        right[i]!,
      )) {
        const bounds = surfaceBounds(polygon);
        roadQuadGrid.insert(bounds.minX - 2, bounds.minZ - 2, bounds.maxX + 2, bounds.maxZ + 2, {
          roadId: road.localId,
          segIdx: i,
          structure,
          elevationLayer: road.elevationLayer,
          renderY,
          halfWidth,
          a,
          b,
          ux: (b[0] - a[0]) / len,
          uz: (b[1] - a[1]) / len,
          sidewalkOrigin: roadRes.origin,
          leftSidewalkTiers: roadRes.leftTiers,
          rightSidewalkTiers: roadRes.rightTiers,
          polygon,
          convexFace: convexPolygonFace(polygon),
          bounds,
        });
      }
    }
    if (structure === "surface") {
      const first = pts[0]!;
      const second = pts[1]!;
      const sLen = Math.hypot(second[0] - first[0], second[1] - first[1]);
      if (sLen > 1e-6) {
        endpoints.push({
          roadId: road.localId,
          atStart: true,
          point: first,
          outX: (second[0] - first[0]) / sLen,
          outZ: (second[1] - first[1]) / sLen,
          elevationLayer: road.elevationLayer,
          y,
          renderY,
        });
      }
      const last = pts[pts.length - 1]!;
      const prev = pts[pts.length - 2]!;
      const eLen = Math.hypot(last[0] - prev[0], last[1] - prev[1]);
      if (eLen > 1e-6) {
        endpoints.push({
          roadId: road.localId,
          atStart: false,
          point: last,
          outX: (prev[0] - last[0]) / eLen,
          outZ: (prev[1] - last[1]) / eLen,
          elevationLayer: road.elevationLayer,
          y,
          renderY,
        });
      }
    }
  }

  const insertStructurePiecesIntoGrid = (pieces: readonly StructureSidewalkPiece[]) => {
    for (const piece of pieces) {
      const pieceTriangles: IndexedSeamTriangle[] = piece.triangles.map(([a, b, c]) => ({
        a,
        ya: piece.renderY,
        b,
        yb: piece.renderY,
        c,
        yc: piece.renderY,
      }));
      emittedSidewalkGrid.insert(
        piece.bounds.minX,
        piece.bounds.minZ,
        piece.bounds.maxX,
        piece.bounds.maxZ,
        {
          roadId: piece.roadId,
          structure: piece.structure,
          elevationLayer: piece.elevationLayer,
          renderY: piece.roadRenderY,
          deckTopY: piece.renderY,
          minY: piece.roadRenderY,
          topY: piece.renderY,
          polygon: piece.polygon,
          convexFace: convexPolygonFace(piece.polygon),
          bounds: piece.bounds,
          triangles: pieceTriangles,
        },
      );
    }
  };
  const structurePieces = planStructureSidewalks(
    sortedRoads,
    undefined,
    world.buildings,
    Boolean(world.manifest.isSynthetic),
  );
  insertStructurePiecesIntoGrid(structurePieces.filter((piece) => piece.origin === "source"));
  let estimatedBridgeInserted = false;

  for (const hull of computeRoadJunctionHulls(sortedRoads)) {
    hullGrid.insert(hull.bounds.minX, hull.bounds.minZ, hull.bounds.maxX, hull.bounds.maxZ, hull);
  }

  const crossingEndpointDeckY = new Map<string, number>();
  for (const ep of endpoints) {
    const shared = endpoints.filter(
      (other) =>
        other.elevationLayer === ep.elevationLayer &&
        Math.abs(other.y - ep.y) <= SAME_ELEVATION_TOLERANCE_METRES &&
        Math.hypot(other.point[0] - ep.point[0], other.point[1] - ep.point[1]) <=
          JUNCTION_NODE_RADIUS_METRES,
    );
    const nonCollinear =
      shared.length === 2 &&
      shared[0]!.outX * shared[1]!.outX + shared[0]!.outZ * shared[1]!.outZ > -0.75;
    const blockingInteriorSegs = roadQuadGrid.queryPoint(ep.point).filter((seg) => {
      if (seg.structure !== "surface") return false;
      if (seg.roadId === ep.roadId) return false;
      if (seg.elevationLayer !== ep.elevationLayer) return false;
      if (Math.abs(seg.renderY - ep.y) > SAME_ELEVATION_TOLERANCE_METRES) return false;
      const hit = closestPointOnSegment(ep.point, seg.a, seg.b);
      return hit.distance <= seg.halfWidth + 0.5 && hit.t > 0.02 && hit.t < 0.98;
    });
    if (shared.length >= 3 || nonCollinear || blockingInteriorSegs.length > 0) {
      const deckCandidates = [
        ...shared.filter((other) => other.roadId !== ep.roadId).map((other) => other.renderY),
        ...blockingInteriorSegs.map((seg) => seg.renderY),
      ];
      crossingEndpointDeckY.set(
        `${ep.roadId}:${ep.atStart ? 0 : 1}`,
        deckCandidates.length > 0 ? Math.max(...deckCandidates) : ep.renderY,
      );
    }
  }

  const runs: RaisedSidewalkRun[] = [];
  const countsByOrigin = { source: 0, estimated_procedural: 0 };

  for (let roadIdx = 0; roadIdx < sortedRoads.length; roadIdx += 1) {
    const road = sortedRoads[roadIdx]!;
    const width = road.carriagewayWidth ?? 0;
    const pts = dedupedPtsByRoad[roadIdx]!;
    if (resolveRoadStructure(road) !== "surface" || pts.length < 2 || width <= 0) {
      continue;
    }
    const resolution = resolveSidewalkWidths(road);
    if (resolution.leftTiers.length === 0 && resolution.rightTiers.length === 0) continue;
    if (resolution.origin === "estimated_procedural" && !estimatedBridgeInserted) {
      estimatedBridgeInserted = true;
      const sourceSurfaceRuns = runs.filter((run) => run.origin === "source");
      const estBridgePieces = (
        sourceSurfaceRuns.length > 0
          ? planStructureSidewalks(
              sortedRoads,
              sourceSurfaceRuns,
              world.buildings,
              Boolean(world.manifest.isSynthetic),
            )
          : structurePieces
      ).filter((piece) => piece.origin === "estimated_procedural");
      insertStructurePiecesIntoGrid(estBridgePieces);
    }

    const half = width / 2;
    const roadY = roadDisplayElevation(road);
    const roadRenderY = roadSurfaceRenderElevation(road);
    const deckTopY = round3(roadRenderY + SIDEWALK_RISE_METRES);
    const substrateY = round3(roadRenderY + SIDEWALK_SUBSTRATE_OFFSET_METRES);

    for (const side of [1, -1] as const) {
      const tiers = side === 1 ? resolution.leftTiers : resolution.rightTiers;
      if (tiers.length === 0) continue;

      const innerPts = offsetPolyline(pts, side * half);
      const tierOuterPts = new Map<number, Position2[]>();
      const tierCurbPts = new Map<number, Position2[]>();
      for (const candidateW of tiers) {
        const curbW = Math.min(SIDEWALK_CURB_WIDTH_METRES, candidateW * 0.45);
        tierOuterPts.set(candidateW, offsetPolyline(pts, side * (half + candidateW)));
        tierCurbPts.set(candidateW, offsetPolyline(pts, side * (half + curbW)));
      }

      const sameSideRawGrid = pts.length >= 3 ? new SpatialGrid<SameSideRawEntry>(10, true) : null;

      const classifySlice = (
        segIdx: number,
        t0: number,
        t1: number,
        segLen: number,
        ux: number,
        uz: number,
        candidateW: number,
        rampContact?: PolygonGeometry,
      ): {
        ok: boolean;
        blockReason: "none" | "road" | "obstacle";
        blockSource?: "carriageway" | "sidewalk";
        blockTargetTopY?: number;
        rampContact?: PolygonGeometry;
      } => {
        const u0 = t0 / segLen;
        const u1 = t1 / segLen;
        const inP0 = innerPts[segIdx]!;
        const inP1 = innerPts[segIdx + 1]!;
        const inAx = inP0[0] + (inP1[0] - inP0[0]) * u0;
        const inAz = inP0[1] + (inP1[1] - inP0[1]) * u0;
        const inBx = inP0[0] + (inP1[0] - inP0[0]) * u1;
        const inBz = inP0[1] + (inP1[1] - inP0[1]) * u1;
        const outerPts = tierOuterPts.get(candidateW)!;
        const outP0 = outerPts[segIdx]!;
        const outP1 = outerPts[segIdx + 1]!;
        const outAx = outP0[0] + (outP1[0] - outP0[0]) * u0;
        const outAz = outP0[1] + (outP1[1] - outP0[1]) * u0;
        const outBx = outP0[0] + (outP1[0] - outP0[0]) * u1;
        const outBz = outP0[1] + (outP1[1] - outP0[1]) * u1;
        if (
          (inBx - inAx) * ux + (inBz - inAz) * uz <= 1e-4 ||
          (outBx - outAx) * ux + (outBz - outAz) * uz <= 1e-4
        ) {
          return SLICE_BLOCK_ROAD;
        }
        const twiceFullArea =
          inAx * inBz -
          inBx * inAz +
          inBx * outBz -
          outBx * inBz +
          outBx * outAz -
          outAx * outBz +
          outAx * inAz -
          inAx * outAz;
        if (Math.abs(twiceFullArea * 0.5) < 1e-4) return SLICE_BLOCK_ROAD;

        scratchInA[0] = inAx;
        scratchInA[1] = inAz;
        scratchInB[0] = inBx;
        scratchInB[1] = inBz;
        scratchOutB[0] = outBx;
        scratchOutB[1] = outBz;
        scratchOutA[0] = outAx;
        scratchOutA[1] = outAz;
        if (!isSimpleQuad(scratchInA, scratchInB, scratchOutB, scratchOutA)) {
          return SLICE_BLOCK_ROAD;
        }
        const obsOuterFrac = 1 + 0.005 / candidateW;
        const obsOutBx = inBx + (outBx - inBx) * obsOuterFrac;
        const obsOutBz = inBz + (outBz - inBz) * obsOuterFrac;
        const obsOutAx = inAx + (outAx - inAx) * obsOuterFrac;
        const obsOutAz = inAz + (outAz - inAz) * obsOuterFrac;
        const obsMinX = Math.min(inAx, inBx, obsOutBx, obsOutAx);
        const obsMinZ = Math.min(inAz, inBz, obsOutBz, obsOutAz);
        const obsMaxX = Math.max(inAx, inBx, obsOutBx, obsOutAx);
        const obsMaxZ = Math.max(inAz, inBz, obsOutBz, obsOutAz);

        const obsCount = obstacleGrid.querySurfaceBoundsInto(
          obsMinX,
          obsMinZ,
          obsMaxX,
          obsMaxZ,
          obsScratch,
          0,
        );
        if (obsCount > 0) {
          scratchObsOutB[0] = obsOutBx;
          scratchObsOutB[1] = obsOutBz;
          scratchObsOutA[0] = obsOutAx;
          scratchObsOutA[1] = obsOutAz;
          scratchObsBounds.minX = obsMinX;
          scratchObsBounds.minZ = obsMinZ;
          scratchObsBounds.maxX = obsMaxX;
          scratchObsBounds.maxZ = obsMaxZ;
          const obsMaxY = deckTopY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES;
          for (let oi = 0; oi < obsCount; oi += 1) {
            if (
              obstacleIntersectsQuadAtElevation(
                obsScratch[oi]!,
                scratchInA,
                scratchInB,
                scratchObsOutB,
                scratchObsOutA,
                scratchObsBounds,
                substrateY,
                obsMaxY,
              )
            ) {
              return SLICE_BLOCK_OBSTACLE;
            }
          }
        }

        scratchBounds.minX = Math.min(inAx, inBx, outBx, outAx);
        scratchBounds.minZ = Math.min(inAz, inBz, outBz, outAz);
        scratchBounds.maxX = Math.max(inAx, inBx, outBx, outAx);
        scratchBounds.maxZ = Math.max(inAz, inBz, outBz, outAz);
        const emittedConvex = convexQuadFaceInto(
          scratchInA,
          scratchInB,
          scratchOutB,
          scratchOutA,
          scratchConvex4,
        );
        let emittedQuad: PolygonGeometry | undefined;
        const getEmittedQuad = () =>
          (emittedQuad ??= makeClosedQuad(scratchInA, scratchInB, scratchOutB, scratchOutA));
        let emittedTopTriangles: PolygonGeometry[] | undefined;
        let curbComputed = false;
        let curbPartitionChecked = false;
        let curbPartitionInside = false;
        const ensureCurbEndpoints = () => {
          if (!curbComputed) {
            curbComputed = true;
            const curbPts = tierCurbPts.get(candidateW)!;
            const cP0 = curbPts[segIdx]!;
            const cP1 = curbPts[segIdx + 1]!;
            scratchCurbA[0] = cP0[0] + (cP1[0] - cP0[0]) * u0;
            scratchCurbA[1] = cP0[1] + (cP1[1] - cP0[1]) * u0;
            scratchCurbB[0] = cP0[0] + (cP1[0] - cP0[0]) * u1;
            scratchCurbB[1] = cP0[1] + (cP1[1] - cP0[1]) * u1;
          }
        };
        const isCurbPartitionInside = () => {
          if (!curbPartitionChecked) {
            curbPartitionChecked = true;
            if (emittedConvex !== null) {
              ensureCurbEndpoints();
              curbPartitionInside =
                pointOnClosedSegment2d(scratchCurbA, scratchInA, scratchOutA) &&
                pointOnClosedSegment2d(scratchCurbB, scratchInB, scratchOutB);
            }
          }
          return curbPartitionInside;
        };

        const segA = pts[segIdx]!;
        const tMid = (t0 + t1) * 0.5;
        const centerMidX = segA[0] + ux * tMid;
        const centerMidZ = segA[1] + uz * tMid;
        const sideNx = -uz * side;
        const sideNz = ux * side;
        const isEstimatedResolution = resolution.origin === "estimated_procedural";
        const candidateW2 = candidateW * 2;

        const roadCount = roadQuadGrid.querySurfaceBoundsInto(
          scratchBounds.minX - 2,
          scratchBounds.minZ - 2,
          scratchBounds.maxX + 2,
          scratchBounds.maxZ + 2,
          roadScratch,
          0,
        );
        for (let ri = 0; ri < roadCount; ri += 1) {
          const other = roadScratch[ri]!;
          if (
            !decksVerticallyConflict(
              road.elevationLayer,
              roadRenderY,
              other.elevationLayer,
              other.renderY,
              substrateY,
              deckTopY,
            )
          ) {
            continue;
          }
          if (boundsOverlap2d(scratchBounds, other.bounds)) {
            let overlapsRoad = false;
            if (
              other.polygon === rampContact &&
              surfaceIntersects(getEmittedQuad(), other.polygon)
            ) {
              overlapsRoad = true;
            } else if (emittedConvex && other.convexFace) {
              const area = convexQuadSeparatedFromConvex(emittedConvex, other.convexFace)
                ? 0
                : quadConvexArea(emittedConvex, other.convexFace);
              if (area > 1e-4 + 1e-8) {
                overlapsRoad = true;
              } else if (area < 1e-4 - 1e-8 && isCurbPartitionInside()) {
                overlapsRoad = false;
              } else {
                ensureCurbEndpoints();
                overlapsRoad =
                  polygonsHaveAreaOverlap(getEmittedQuad(), other.polygon) ||
                  (emittedTopTriangles ??= [
                    nonDegenerateTriangle(scratchInA, scratchInB, scratchCurbB),
                    nonDegenerateTriangle(scratchInA, scratchCurbB, scratchCurbA),
                    nonDegenerateTriangle(scratchCurbA, scratchCurbB, scratchOutB),
                    nonDegenerateTriangle(scratchCurbA, scratchOutB, scratchOutA),
                  ].filter((tri): tri is PolygonGeometry => tri !== null)).some((tri) =>
                    polygonsHaveAreaOverlap(tri, other.polygon),
                  );
              }
            } else {
              ensureCurbEndpoints();
              overlapsRoad =
                polygonsHaveAreaOverlap(getEmittedQuad(), other.polygon) ||
                (emittedTopTriangles ??= [
                  nonDegenerateTriangle(scratchInA, scratchInB, scratchCurbB),
                  nonDegenerateTriangle(scratchInA, scratchCurbB, scratchCurbA),
                  nonDegenerateTriangle(scratchCurbA, scratchCurbB, scratchOutB),
                  nonDegenerateTriangle(scratchCurbA, scratchOutB, scratchOutA),
                ].filter((tri): tri is PolygonGeometry => tri !== null)).some((tri) =>
                  polygonsHaveAreaOverlap(tri, other.polygon),
                );
            }
            if (overlapsRoad) {
              return isConnectedCrossingSurface(
                road.elevationLayer,
                roadRenderY,
                other.elevationLayer,
                other.renderY,
                other.structure,
              )
                ? {
                    ok: false,
                    blockReason: "road",
                    blockSource: "carriageway",
                    ...(isRaisedRoadDeck(road.elevationLayer, roadRenderY) ||
                    isRaisedRoadDeck(other.elevationLayer, other.renderY)
                      ? { rampContact: other.polygon }
                      : {}),
                    blockTargetTopY: round3(other.renderY + SIDEWALK_RAMP_END_OFFSET_METRES),
                  }
                : SLICE_BLOCK_OBSTACLE;
            }
          }
          if (
            isEstimatedResolution &&
            other.sidewalkOrigin === "estimated_procedural" &&
            other.structure === "surface" &&
            other.roadId !== road.localId &&
            other.elevationLayer === road.elevationLayer &&
            Math.abs(other.renderY - roadRenderY) <= SAME_ELEVATION_TOLERANCE_METRES &&
            Math.abs(ux * other.ux + uz * other.uz) > 0.7
          ) {
            const maxMedianDist = half + other.halfWidth + candidateW2;
            const segDx = other.b[0] - other.a[0];
            const segDz = other.b[1] - other.a[1];
            const segLenSq = segDx * segDx + segDz * segDz;
            const projT =
              segLenSq === 0
                ? 0
                : Math.max(
                    0,
                    Math.min(
                      1,
                      ((centerMidX - other.a[0]) * segDx + (centerMidZ - other.a[1]) * segDz) /
                        segLenSq,
                    ),
                  );
            const closestX = other.a[0] + projT * segDx;
            const closestZ = other.a[1] + projT * segDz;
            const dpx = closestX - centerMidX;
            const dpz = closestZ - centerMidZ;
            const distSq = dpx * dpx + dpz * dpz;
            if (distSq < maxMedianDist * maxMedianDist) {
              const sideDot = dpx * sideNx + dpz * sideNz;
              if (sideDot > 0.2) {
                const otherFacingDot = -dpx * -other.uz + -dpz * other.ux;
                const otherFacingTiers =
                  otherFacingDot >= 0 ? other.leftSidewalkTiers : other.rightSidewalkTiers;
                if (otherFacingTiers.length > 0) {
                  const medianGap = Math.hypot(dpx, dpz) - half - other.halfWidth;
                  if (medianGap < candidateW2) {
                    return SLICE_BLOCK_ROAD;
                  }
                }
              }
            }
          }
        }

        const hullCount = hullGrid.querySurfaceBoundsInto(
          scratchBounds.minX,
          scratchBounds.minZ,
          scratchBounds.maxX,
          scratchBounds.maxZ,
          hullScratch,
          0,
        );
        for (let hi = 0; hi < hullCount; hi += 1) {
          const hull = hullScratch[hi]!;
          if (
            !decksVerticallyConflict(
              road.elevationLayer,
              roadRenderY,
              hull.dominantRoad.elevationLayer,
              hull.renderY,
              substrateY,
              deckTopY,
            )
          ) {
            continue;
          }
          if (!boundsOverlap2d(scratchBounds, hull.bounds)) continue;
          let overlapsHull = false;
          if (hull.polygon === rampContact && surfaceIntersects(getEmittedQuad(), hull.polygon)) {
            overlapsHull = true;
          } else if (emittedConvex && hull.hull.length <= 16) {
            const area = convexQuadSeparatedFromConvex(emittedConvex, hull.hull)
              ? 0
              : quadConvexArea(emittedConvex, hull.hull);
            if (Math.abs(area - 1e-4) > 1e-8) overlapsHull = area > 1e-4;
            else overlapsHull = polygonsHaveAreaOverlap(getEmittedQuad(), hull.polygon);
          } else {
            overlapsHull = polygonsHaveAreaOverlap(getEmittedQuad(), hull.polygon);
          }
          if (overlapsHull) {
            return isConnectedCrossingSurface(
              road.elevationLayer,
              roadRenderY,
              hull.dominantRoad.elevationLayer,
              hull.renderY,
              resolveRoadStructure(hull.dominantRoad),
            )
              ? {
                  ok: false,
                  blockReason: "road",
                  blockSource: "carriageway",
                  ...(isRaisedRoadDeck(road.elevationLayer, roadRenderY) ||
                  isRaisedRoadDeck(hull.dominantRoad.elevationLayer, hull.renderY)
                    ? { rampContact: hull.polygon }
                    : {}),
                  blockTargetTopY: round3(hull.renderY + SIDEWALK_RAMP_END_OFFSET_METRES),
                }
              : SLICE_BLOCK_OBSTACLE;
          }
        }

        const prevSwCount = emittedSidewalkGrid.querySurfaceBoundsInto(
          scratchBounds.minX,
          scratchBounds.minZ,
          scratchBounds.maxX,
          scratchBounds.maxZ,
          swScratch,
          0,
        );
        for (let pi = 0; pi < prevSwCount; pi += 1) {
          const prevSw = swScratch[pi]!;
          if (
            !sidewalksVerticallyConflict(
              road.elevationLayer,
              roadRenderY,
              substrateY,
              deckTopY,
              prevSw.elevationLayer,
              prevSw.renderY,
              prevSw.minY,
              prevSw.topY,
            )
          ) {
            continue;
          }
          if (!boundsOverlap2d(scratchBounds, prevSw.bounds)) continue;
          let overlapsPrev = false;
          if (emittedConvex && prevSw.convexFace) {
            const area = convexQuadSeparatedFromConvex(emittedConvex, prevSw.convexFace)
              ? 0
              : quadConvexArea(emittedConvex, prevSw.convexFace);
            if (Math.abs(area - 1e-4) > 1e-8) overlapsPrev = area > 1e-4;
            else overlapsPrev = polygonsHaveAreaOverlap(getEmittedQuad(), prevSw.polygon);
          } else {
            overlapsPrev = polygonsHaveAreaOverlap(getEmittedQuad(), prevSw.polygon);
          }
          if (overlapsPrev) {
            const connectedCrossing =
              prevSw.roadId !== road.localId &&
              isConnectedCrossingSurface(
                road.elevationLayer,
                roadRenderY,
                prevSw.elevationLayer,
                prevSw.renderY,
                prevSw.structure,
              );
            return connectedCrossing
              ? {
                  ok: false,
                  blockReason: "road",
                  blockSource: "sidewalk" as const,
                  blockTargetTopY: prevSw.deckTopY,
                }
              : SLICE_BLOCK_OBSTACLE;
          }
        }

        if (sameSideRawGrid) {
          const sameSideCount = sameSideRawGrid.querySurfaceBoundsInto(
            scratchBounds.minX,
            scratchBounds.minZ,
            scratchBounds.maxX,
            scratchBounds.maxZ,
            rawScratch,
            0,
          );
          for (let si = 0; si < sameSideCount; si += 1) {
            const prevRaw = rawScratch[si]!;
            if (prevRaw.segIdx === segIdx) continue;
            if (!boundsOverlap2d(scratchBounds, prevRaw.bounds)) continue;
            let overlapsRaw = false;
            if (emittedConvex && prevRaw.convexFace) {
              const area = convexQuadSeparatedFromConvex(emittedConvex, prevRaw.convexFace)
                ? 0
                : quadConvexArea(emittedConvex, prevRaw.convexFace);
              if (Math.abs(area - 1e-4) > 1e-8) overlapsRaw = area > 1e-4;
              else overlapsRaw = polygonsHaveAreaOverlap(getEmittedQuad(), prevRaw.polygon);
            } else {
              overlapsRaw = polygonsHaveAreaOverlap(getEmittedQuad(), prevRaw.polygon);
            }
            if (overlapsRaw) {
              return SLICE_BLOCK_OBSTACLE;
            }
          }
        }

        return SLICE_OK;
      };

      const rawSlices: SidewalkSlice[] = [];
      const evalInterval = (
        segIdx: number,
        t0: number,
        t1: number,
        segLen: number,
        ux: number,
        uz: number,
        depth: number,
      ): {
        slices: SidewalkSlice[];
        blockAtStart: "none" | "road" | "obstacle";
        blockAtEnd: "none" | "road" | "obstacle";
        blockAtStartSource?: "carriageway" | "sidewalk" | undefined;
        blockAtEndSource?: "carriageway" | "sidewalk" | undefined;
        blockAtStartTargetTopY?: number | undefined;
        blockAtEndTargetTopY?: number | undefined;
      } => {
        let lastReason: "none" | "road" | "obstacle" = "obstacle";
        let lastSource: "carriageway" | "sidewalk" | undefined;
        let lastTargetTopY: number | undefined;
        for (const candidateW of tiers) {
          const verdict = classifySlice(segIdx, t0, t1, segLen, ux, uz, candidateW);
          if (verdict.ok) {
            const u0 = t0 / segLen;
            const u1 = t1 / segLen;
            const outerPts = tierOuterPts.get(candidateW)!;
            const curbPts = tierCurbPts.get(candidateW)!;
            return {
              slices: [
                {
                  segIdx,
                  t0,
                  t1,
                  segLen,
                  ux,
                  uz,
                  width: candidateW,
                  in0: lerp2(innerPts[segIdx]!, innerPts[segIdx + 1]!, u0),
                  in1: lerp2(innerPts[segIdx]!, innerPts[segIdx + 1]!, u1),
                  out0: lerp2(outerPts[segIdx]!, outerPts[segIdx + 1]!, u0),
                  out1: lerp2(outerPts[segIdx]!, outerPts[segIdx + 1]!, u1),
                  curb0: lerp2(curbPts[segIdx]!, curbPts[segIdx + 1]!, u0),
                  curb1: lerp2(curbPts[segIdx]!, curbPts[segIdx + 1]!, u1),
                  startBlock: "none",
                  endBlock: "none",
                },
              ],
              blockAtStart: "none",
              blockAtEnd: "none",
            };
          }
          lastReason = verdict.blockReason;
          lastSource = verdict.blockSource;
          lastTargetTopY = verdict.blockTargetTopY;
        }
        if (depth >= 2 || t1 - t0 < MIN_SUBDIVIDED_SLICE_METRES * 2) {
          return {
            slices: [],
            blockAtStart: lastReason,
            blockAtEnd: lastReason,
            blockAtStartSource: lastSource,
            blockAtEndSource: lastSource,
            blockAtStartTargetTopY: lastTargetTopY,
            blockAtEndTargetTopY: lastTargetTopY,
          };
        }
        const mid = (t0 + t1) * 0.5;
        const leftHalf = evalInterval(segIdx, t0, mid, segLen, ux, uz, depth + 1);
        const rightHalf = evalInterval(segIdx, mid, t1, segLen, ux, uz, depth + 1);
        const combined = [...leftHalf.slices, ...rightHalf.slices];
        if (leftHalf.blockAtEnd !== "none" && rightHalf.slices.length > 0) {
          const firstRight = rightHalf.slices[0]!;
          if (firstRight.startBlock === "none") {
            firstRight.startBlock = leftHalf.blockAtEnd;
            firstRight.startBlockSource = leftHalf.blockAtEndSource;
            firstRight.startBlockTargetTopY = leftHalf.blockAtEndTargetTopY;
          }
        }
        if (rightHalf.blockAtStart !== "none" && leftHalf.slices.length > 0) {
          const lastLeft = leftHalf.slices[leftHalf.slices.length - 1]!;
          if (lastLeft.endBlock === "none") {
            lastLeft.endBlock = rightHalf.blockAtStart;
            lastLeft.endBlockSource = rightHalf.blockAtStartSource;
            lastLeft.endBlockTargetTopY = rightHalf.blockAtStartTargetTopY;
          }
        }
        return {
          slices: combined,
          blockAtStart: leftHalf.blockAtStart,
          blockAtEnd: rightHalf.blockAtEnd,
          blockAtStartSource: leftHalf.blockAtStartSource,
          blockAtEndSource: rightHalf.blockAtEndSource,
          blockAtStartTargetTopY: leftHalf.blockAtStartTargetTopY,
          blockAtEndTargetTopY: rightHalf.blockAtEndTargetTopY,
        };
      };

      let pendingStartBlock: "none" | "road" | "obstacle" = "none";
      let pendingStartBlockSource: "carriageway" | "sidewalk" | undefined;
      let pendingStartBlockTargetTopY: number | undefined;
      let pendingBlockSegIdx = -1;
      let pendingBlockEndT = 0;

      for (let segIdx = 0; segIdx < pts.length - 1; segIdx += 1) {
        const a = pts[segIdx]!;
        const b = pts[segIdx + 1]!;
        const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (segLen <= 1e-4) continue;
        const ux = (b[0] - a[0]) / segLen;
        const uz = (b[1] - a[1]) / segLen;
        const stepCount = Math.max(1, Math.ceil(segLen / SIDEWALK_STEP_METRES));
        const stepLen = segLen / stepCount;
        const segSlices: SidewalkSlice[] = [];

        for (let step = 0; step < stepCount; step += 1) {
          const t0 = step * stepLen;
          const t1 = step === stepCount - 1 ? segLen : (step + 1) * stepLen;
          const res = evalInterval(segIdx, t0, t1, segLen, ux, uz, 0);
          if (res.slices.length === 0) {
            const prevSlice = rawSlices[rawSlices.length - 1];
            if (
              prevSlice &&
              prevSlice.endBlock === "none" &&
              ((prevSlice.segIdx === segIdx && Math.abs(prevSlice.t1 - t0) < 1e-3) ||
                (prevSlice.segIdx + 1 === segIdx &&
                  t0 <= 1e-4 &&
                  Math.abs(prevSlice.t1 - prevSlice.segLen) <= 1e-4))
            ) {
              prevSlice.endBlock = res.blockAtStart;
              prevSlice.endBlockSource = res.blockAtStartSource;
              prevSlice.endBlockTargetTopY = res.blockAtStartTargetTopY;
            }
            if (res.blockAtEnd !== "none") {
              pendingStartBlock = res.blockAtEnd;
              pendingStartBlockSource = res.blockAtEndSource;
              pendingStartBlockTargetTopY = res.blockAtEndTargetTopY;
              pendingBlockSegIdx = segIdx;
              pendingBlockEndT = t1;
            } else {
              pendingStartBlock = "none";
              pendingStartBlockSource = undefined;
              pendingStartBlockTargetTopY = undefined;
            }
            continue;
          }
          const firstSl = res.slices[0]!;
          const contiguousSameSeg =
            pendingBlockSegIdx === segIdx && Math.abs(pendingBlockEndT - firstSl.t0) < 1e-3;
          const contiguousPrevSeg = pendingBlockSegIdx + 1 === segIdx && firstSl.t0 <= 1e-4;
          if (firstSl.startBlock === "none" && (contiguousSameSeg || contiguousPrevSeg)) {
            firstSl.startBlock = pendingStartBlock;
            firstSl.startBlockSource = pendingStartBlockSource;
            firstSl.startBlockTargetTopY = pendingStartBlockTargetTopY;
          }
          if (res.blockAtStart !== "none" && rawSlices.length > 0) {
            const prevSlice = rawSlices[rawSlices.length - 1]!;
            if (
              prevSlice.endBlock === "none" &&
              ((prevSlice.segIdx === segIdx && Math.abs(prevSlice.t1 - t0) < 1e-3) ||
                (prevSlice.segIdx + 1 === segIdx &&
                  t0 <= 1e-4 &&
                  Math.abs(prevSlice.t1 - prevSlice.segLen) <= 1e-4))
            ) {
              prevSlice.endBlock = res.blockAtStart;
              prevSlice.endBlockSource = res.blockAtStartSource;
              prevSlice.endBlockTargetTopY = res.blockAtStartTargetTopY;
            }
          }
          for (const sl of res.slices) {
            rawSlices.push(sl);
            segSlices.push(sl);
          }
          pendingStartBlock = res.blockAtEnd;
          pendingStartBlockSource = res.blockAtEndSource;
          pendingStartBlockTargetTopY = res.blockAtEndTargetTopY;
          pendingBlockSegIdx = segIdx;
          pendingBlockEndT = t1;
        }

        for (let i = 0; i < segSlices.length; i += 1) {
          const sl = segSlices[i]!;
          const prevInSeg = i > 0 ? segSlices[i - 1]! : null;
          const nextInSeg = i + 1 < segSlices.length ? segSlices[i + 1]! : null;
          const outerPts = tierOuterPts.get(sl.width)!;
          const curbPts = tierCurbPts.get(sl.width)!;

          // Resolve a raised ramp toe to the precision of the emitted vertices; a sub-mm air gap
          // here would put the walker on the fallback plane between genuinely adjoining decks.
          if (sl.endBlock !== "none") {
            const maxT = nextInSeg ? nextInSeg.t0 : sl.segLen;
            if (maxT - sl.t1 > 1e-3) {
              let lo = sl.t1;
              let hi = Math.min(maxT, sl.t1 + SIDEWALK_STEP_METRES);
              let boundaryBlock: "none" | "road" | "obstacle" = sl.endBlock;
              let boundarySource = sl.endBlockSource;
              let boundaryTargetTopY = sl.endBlockTargetTopY;
              const hiVerdict = classifySlice(
                sl.segIdx,
                sl.t0,
                hi,
                sl.segLen,
                sl.ux,
                sl.uz,
                sl.width,
              );
              if (hiVerdict.ok) {
                lo = hi;
              } else {
                boundaryBlock = hiVerdict.blockReason;
                boundarySource = hiVerdict.blockSource;
                boundaryTargetTopY = hiVerdict.blockTargetTopY;
                for (let iter = 0; iter < (hiVerdict.rampContact ? 24 : 12); iter += 1) {
                  const mid = (lo + hi) * 0.5;
                  const verdict = classifySlice(
                    sl.segIdx,
                    sl.t0,
                    mid,
                    sl.segLen,
                    sl.ux,
                    sl.uz,
                    sl.width,
                    hiVerdict.rampContact,
                  );
                  if (verdict.ok) lo = mid;
                  else {
                    hi = mid;
                    boundaryBlock = verdict.blockReason;
                    boundarySource = verdict.blockSource;
                    boundaryTargetTopY = verdict.blockTargetTopY;
                  }
                }
              }
              if (
                lo > sl.t1 + 1e-4 &&
                classifySlice(sl.segIdx, sl.t0, lo, sl.segLen, sl.ux, sl.uz, sl.width).ok
              ) {
                sl.t1 = lo;
                const u1 = lo / sl.segLen;
                sl.in1 = lerp2(innerPts[sl.segIdx]!, innerPts[sl.segIdx + 1]!, u1);
                sl.out1 = lerp2(outerPts[sl.segIdx]!, outerPts[sl.segIdx + 1]!, u1);
                sl.curb1 = lerp2(curbPts[sl.segIdx]!, curbPts[sl.segIdx + 1]!, u1);
                const clearAtMax = hiVerdict.ok && Math.abs(lo - maxT) <= 1e-4;
                sl.endBlock = clearAtMax ? "none" : boundaryBlock;
                sl.endBlockSource = clearAtMax ? undefined : boundarySource;
                sl.endBlockTargetTopY = clearAtMax ? undefined : boundaryTargetTopY;
              }
            }
          }

          if (sl.startBlock !== "none") {
            const minT = prevInSeg ? prevInSeg.t1 : 0;
            if (sl.t0 - minT > 1e-3) {
              let hi = sl.t0;
              let lo = Math.max(minT, sl.t0 - SIDEWALK_STEP_METRES);
              let boundaryBlock: "none" | "road" | "obstacle" = sl.startBlock;
              let boundarySource = sl.startBlockSource;
              let boundaryTargetTopY = sl.startBlockTargetTopY;
              const loVerdict = classifySlice(
                sl.segIdx,
                lo,
                sl.t1,
                sl.segLen,
                sl.ux,
                sl.uz,
                sl.width,
              );
              if (loVerdict.ok) {
                hi = lo;
              } else {
                boundaryBlock = loVerdict.blockReason;
                boundarySource = loVerdict.blockSource;
                boundaryTargetTopY = loVerdict.blockTargetTopY;
                for (let iter = 0; iter < (loVerdict.rampContact ? 24 : 12); iter += 1) {
                  const mid = (lo + hi) * 0.5;
                  const verdict = classifySlice(
                    sl.segIdx,
                    mid,
                    sl.t1,
                    sl.segLen,
                    sl.ux,
                    sl.uz,
                    sl.width,
                    loVerdict.rampContact,
                  );
                  if (verdict.ok) hi = mid;
                  else {
                    lo = mid;
                    boundaryBlock = verdict.blockReason;
                    boundarySource = verdict.blockSource;
                    boundaryTargetTopY = verdict.blockTargetTopY;
                  }
                }
              }
              if (
                hi < sl.t0 - 1e-4 &&
                classifySlice(sl.segIdx, hi, sl.t1, sl.segLen, sl.ux, sl.uz, sl.width).ok
              ) {
                sl.t0 = hi;
                const u0 = hi / sl.segLen;
                sl.in0 = lerp2(innerPts[sl.segIdx]!, innerPts[sl.segIdx + 1]!, u0);
                sl.out0 = lerp2(outerPts[sl.segIdx]!, outerPts[sl.segIdx + 1]!, u0);
                sl.curb0 = lerp2(curbPts[sl.segIdx]!, curbPts[sl.segIdx + 1]!, u0);
                const clearAtMin = loVerdict.ok && Math.abs(hi - minT) <= 1e-4;
                sl.startBlock = clearAtMin ? "none" : boundaryBlock;
                sl.startBlockSource = clearAtMin ? undefined : boundarySource;
                sl.startBlockTargetTopY = clearAtMin ? undefined : boundaryTargetTopY;
              }
            }
          }
        }

        if (sameSideRawGrid) {
          for (const sl of segSlices) {
            const slPoly = makeClosedQuad(sl.in0, sl.in1, sl.out1, sl.out0);
            const slBounds = quadBoundsOf(sl.in0, sl.in1, sl.out1, sl.out0);
            sameSideRawGrid.insert(slBounds.minX, slBounds.minZ, slBounds.maxX, slBounds.maxZ, {
              segIdx: sl.segIdx,
              polygon: slPoly,
              convexFace: convexQuadFace(sl.in0, sl.in1, sl.out1, sl.out0),
              bounds: slBounds,
            });
          }
        }
      }

      const grouped: SidewalkSlice[][] = [];
      for (const slice of rawSlices) {
        const currentGroup = grouped[grouped.length - 1];
        const prev = currentGroup?.[currentGroup.length - 1];
        const sameSegCont =
          prev &&
          prev.segIdx === slice.segIdx &&
          Math.abs(prev.t1 - slice.t0) <= 1e-4 &&
          Math.abs(prev.width - slice.width) <= 1e-4;
        const nextSegJoin =
          prev &&
          prev.segIdx + 1 === slice.segIdx &&
          Math.abs(prev.t1 - prev.segLen) <= 1e-4 &&
          slice.t0 <= 1e-4 &&
          Math.abs(prev.width - slice.width) <= 1e-4 &&
          prev.ux * slice.ux + prev.uz * slice.uz > 0.25 &&
          Math.hypot(prev.in1[0] - slice.in0[0], prev.in1[1] - slice.in0[1]) < 0.05 &&
          Math.hypot(prev.out1[0] - slice.out0[0], prev.out1[1] - slice.out0[1]) < 0.2;
        if (sameSegCont || nextSegJoin) {
          currentGroup!.push(slice);
        } else {
          grouped.push([slice]);
        }
      }

      let runIndex = 0;
      for (const group of grouped) {
        const firstSlice = group[0]!;
        const lastSlice = group[group.length - 1]!;
        const basePoints: Array<{ inner: Position2; curb: Position2; outer: Position2 }> = [
          { inner: firstSlice.in0, curb: firstSlice.curb0, outer: firstSlice.out0 },
        ];
        for (const sl of group) {
          const prevPt = basePoints[basePoints.length - 1]!;
          if (Math.hypot(sl.in1[0] - prevPt.inner[0], sl.in1[1] - prevPt.inner[1]) > 1e-4) {
            basePoints.push({ inner: sl.in1, curb: sl.curb1, outer: sl.out1 });
          }
        }
        if (basePoints.length < 2) continue;

        let totalRunLen = 0;
        const cumDist = [0];
        for (let i = 1; i < basePoints.length; i += 1) {
          totalRunLen += Math.hypot(
            basePoints[i]!.inner[0] - basePoints[i - 1]!.inner[0],
            basePoints[i]!.inner[1] - basePoints[i - 1]!.inner[1],
          );
          cumDist.push(totalRunLen);
        }
        const minRunLength =
          resolution.origin === "source" ? MIN_SOURCE_SIDEWALK_RUN_METRES : MIN_SIDEWALK_RUN_METRES;
        if (totalRunLen < minRunLength) continue;

        const atRoadStart = firstSlice.segIdx === 0 && firstSlice.t0 <= 1e-4;
        const atRoadEnd =
          lastSlice.segIdx === pts.length - 2 && lastSlice.t1 >= lastSlice.segLen - 1e-4;
        const endpointStartDeckY = atRoadStart
          ? crossingEndpointDeckY.get(`${road.localId}:0`)
          : undefined;
        const endpointEndDeckY = atRoadEnd
          ? crossingEndpointDeckY.get(`${road.localId}:1`)
          : undefined;

        const swWidth = firstSlice.width;
        const curbWidth = round3(Math.min(SIDEWALK_CURB_WIDTH_METRES, swWidth * 0.45));
        const curbFrac = swWidth > 1e-6 ? curbWidth / swWidth : 0;

        const resolveEndpointSeamProfile = (
          edgeInner: Position2,
          edgeOuter: Position2,
          adjInner: Position2,
          endpointDeckY: number | undefined,
          blockReason: "none" | "road" | "obstacle",
          blockSource: "carriageway" | "sidewalk" | undefined,
          carriagewayTargetY: number,
        ): { uniformTopY?: number; profile?: RaisedSidewalkSeamSample[] } | null => {
          const outDx = edgeInner[0] - adjInner[0];
          const outDz = edgeInner[1] - adjInner[1];
          const outLen = Math.hypot(outDx, outDz);
          if (outLen <= 1e-6) return null;
          const outX = outDx / outLen;
          const outZ = outDz / outLen;
          const pad = 0.06;
          const eMinX = Math.min(edgeInner[0], edgeOuter[0]) - pad;
          const eMaxX = Math.max(edgeInner[0], edgeOuter[0]) + pad;
          const eMinZ = Math.min(edgeInner[1], edgeOuter[1]) - pad;
          const eMaxZ = Math.max(edgeInner[1], edgeOuter[1]) + pad;
          const nearbySw = emittedSidewalkGrid
            .querySurfaceBounds(eMinX, eMinZ, eMaxX, eMaxZ)
            .filter(
              (prevSw) =>
                prevSw.roadId !== road.localId &&
                isConnectedCrossingSurface(
                  road.elevationLayer,
                  roadRenderY,
                  prevSw.elevationLayer,
                  prevSw.renderY,
                  prevSw.structure,
                ) &&
                !(
                  prevSw.bounds.maxX < eMinX ||
                  eMaxX < prevSw.bounds.minX ||
                  prevSw.bounds.maxZ < eMinZ ||
                  eMaxZ < prevSw.bounds.minZ
                ),
            );
          if (nearbySw.length === 0) return null;

          const edgeDx = edgeOuter[0] - edgeInner[0];
          const edgeDz = edgeOuter[1] - edgeInner[1];
          const edgeLenSq = edgeDx * edgeDx + edgeDz * edgeDz;
          if (edgeLenSq <= 1e-8) return null;

          const rawFracs: number[] = [0, 1];
          if (curbFrac > 1e-6 && curbFrac < 1 - 1e-6) rawFracs.push(curbFrac);

          for (const probeD of [0.005, 0.025]) {
            const pA: Position2 = [edgeInner[0] + outX * probeD, edgeInner[1] + outZ * probeD];
            const pB: Position2 = [edgeOuter[0] + outX * probeD, edgeOuter[1] + outZ * probeD];
            for (const prevSw of nearbySw) {
              for (const tri of prevSw.triangles) {
                const triEdges: Array<[Position2, Position2]> = [
                  [tri.a, tri.b],
                  [tri.b, tri.c],
                  [tri.c, tri.a],
                ];
                for (const [e0, e1] of triEdges) {
                  const hit = segmentIntersectionParams(pA, pB, e0, e1);
                  if (hit && hit.t > 1e-4 && hit.t < 1 - 1e-4) {
                    rawFracs.push(hit.t);
                  }
                }
                for (const v of [tri.a, tri.b, tri.c]) {
                  const uProj =
                    ((v[0] - edgeInner[0]) * edgeDx + (v[1] - edgeInner[1]) * edgeDz) / edgeLenSq;
                  if (uProj > 1e-4 && uProj < 1 - 1e-4) {
                    const px = edgeInner[0] + edgeDx * uProj;
                    const pz = edgeInner[1] + edgeDz * uProj;
                    if (Math.hypot(v[0] - px, v[1] - pz) <= pad) {
                      rawFracs.push(uProj);
                    }
                  }
                }
              }
            }
          }

          const fracs = dedupeSeamFracs(rawFracs, curbFrac, 1e-3);
          const sampleTriAt = (px: number, pz: number): number | null => {
            let best: number | null = null;
            for (const prevSw of nearbySw) {
              for (const tri of prevSw.triangles) {
                const y = barycentricTriangleY(px, pz, tri.a, tri.ya, tri.b, tri.yb, tri.c, tri.yc);
                if (y !== null && (best === null || y > best)) {
                  best = y;
                }
              }
            }
            return best;
          };

          const sampleNeighborY = (u: number): number | null => {
            const basePt = lerp2(edgeInner, edgeOuter, u);
            const nudgeFracs = [u];
            if (u < 1 - 1e-3) nudgeFracs.push(Math.min(1, u + 1e-3));
            if (u > 1e-3) nudgeFracs.push(Math.max(0, u - 1e-3));
            for (const d of [0.002, 0.01, 0.025, 0.045]) {
              for (const nf of nudgeFracs) {
                const pt = nf === u ? basePt : lerp2(edgeInner, edgeOuter, nf);
                const hit = sampleTriAt(pt[0] + outX * d, pt[1] + outZ * d);
                if (hit !== null) return hit;
              }
            }
            return null;
          };

          const sampled = fracs.map((f) => ({ frac: f, y: sampleNeighborY(f) }));
          const valid = sampled.filter(
            (item): item is { frac: number; y: number } => item.y !== null,
          );
          if (valid.length === 0) return null;

          const facesCarriageway =
            endpointDeckY !== undefined ||
            (blockReason === "road" && blockSource === "carriageway");
          const filled: RaisedSidewalkSeamSample[] = sampled.map((item) => {
            if (item.y !== null) {
              return { frac: round6(item.frac), topY: round3(item.y) };
            }
            if (facesCarriageway) {
              return { frac: round6(item.frac), topY: round3(carriagewayTargetY) };
            }
            let bestSample = valid[0]!;
            let bestDist = Math.abs(item.frac - bestSample.frac);
            for (let idx = 1; idx < valid.length; idx += 1) {
              const cand = valid[idx]!;
              const dist = Math.abs(item.frac - cand.frac);
              if (dist < bestDist) {
                bestDist = dist;
                bestSample = cand;
              }
            }
            return { frac: round6(item.frac), topY: round3(bestSample.y) };
          });

          let minSampleY = Infinity;
          let maxSampleY = -Infinity;
          for (const s of filled) {
            if (s.topY < minSampleY) minSampleY = s.topY;
            if (s.topY > maxSampleY) maxSampleY = s.topY;
          }
          if (maxSampleY - minSampleY <= 1e-4) {
            return { uniformTopY: round3(filled[0]!.topY) };
          }

          const pruned: RaisedSidewalkSeamSample[] = [];
          for (let i = 0; i < filled.length; i += 1) {
            const cur = filled[i]!;
            const isProtected =
              cur.frac <= 1e-6 ||
              cur.frac >= 1 - 1e-6 ||
              (curbFrac > 1e-6 && curbFrac < 1 - 1e-6 && Math.abs(cur.frac - curbFrac) <= 1e-4);
            if (isProtected || pruned.length === 0 || i === filled.length - 1) {
              pruned.push(cur);
              continue;
            }
            const prev = pruned[pruned.length - 1]!;
            const next = filled[i + 1]!;
            const span = next.frac - prev.frac;
            if (span <= 1e-6) continue;
            const interp = prev.topY + ((next.topY - prev.topY) * (cur.frac - prev.frac)) / span;
            if (Math.abs(cur.topY - interp) > 1e-4) {
              pruned.push(cur);
            }
          }
          return { profile: pruned };
        };

        const startPt0 = basePoints[0]!;
        const startPt1 = basePoints[1]!;
        const endPtLast = basePoints[basePoints.length - 1]!;
        const endPtPrev = basePoints[basePoints.length - 2]!;
        const defaultStartRampEndY =
          firstSlice.startBlock === "road"
            ? (firstSlice.startBlockTargetTopY ??
              round3(roadRenderY + SIDEWALK_RAMP_END_OFFSET_METRES))
            : round3((endpointStartDeckY ?? roadRenderY) + SIDEWALK_RAMP_END_OFFSET_METRES);
        const defaultEndRampEndY =
          lastSlice.endBlock === "road"
            ? (lastSlice.endBlockTargetTopY ??
              round3(roadRenderY + SIDEWALK_RAMP_END_OFFSET_METRES))
            : round3((endpointEndDeckY ?? roadRenderY) + SIDEWALK_RAMP_END_OFFSET_METRES);

        const startCarriagewayTargetY =
          firstSlice.startBlock === "road" &&
          firstSlice.startBlockSource === "carriageway" &&
          firstSlice.startBlockTargetTopY !== undefined
            ? firstSlice.startBlockTargetTopY
            : round3((endpointStartDeckY ?? roadRenderY) + SIDEWALK_RAMP_END_OFFSET_METRES);
        const endCarriagewayTargetY =
          lastSlice.endBlock === "road" &&
          lastSlice.endBlockSource === "carriageway" &&
          lastSlice.endBlockTargetTopY !== undefined
            ? lastSlice.endBlockTargetTopY
            : round3((endpointEndDeckY ?? roadRenderY) + SIDEWALK_RAMP_END_OFFSET_METRES);

        const startSeam = resolveEndpointSeamProfile(
          startPt0.inner,
          startPt0.outer,
          startPt1.inner,
          endpointStartDeckY,
          firstSlice.startBlock,
          firstSlice.startBlockSource,
          startCarriagewayTargetY,
        );
        const endSeam = resolveEndpointSeamProfile(
          endPtLast.inner,
          endPtLast.outer,
          endPtPrev.inner,
          endpointEndDeckY,
          lastSlice.endBlock,
          lastSlice.endBlockSource,
          endCarriagewayTargetY,
        );

        const startRampEndY =
          startSeam?.uniformTopY ??
          (startSeam?.profile
            ? startSeam.profile[startSeam.profile.length - 1]!.topY
            : defaultStartRampEndY);
        const endRampEndY =
          endSeam?.uniformTopY ??
          (endSeam?.profile
            ? endSeam.profile[endSeam.profile.length - 1]!.topY
            : defaultEndRampEndY);

        const needsStartRamp =
          (firstSlice.startBlock === "road" ||
            endpointStartDeckY !== undefined ||
            startSeam !== null) &&
          (startSeam?.profile !== undefined || Math.abs(startRampEndY - deckTopY) > 1e-4);
        const needsEndRamp =
          (lastSlice.endBlock === "road" || endpointEndDeckY !== undefined || endSeam !== null) &&
          (endSeam?.profile !== undefined || Math.abs(endRampEndY - deckTopY) > 1e-4);

        const startRampMetres = needsStartRamp
          ? round3(Math.min(SIDEWALK_RAMP_LENGTH_METRES, totalRunLen * 0.3))
          : 0;
        const endRampMetres = needsEndRamp
          ? round3(Math.min(SIDEWALK_RAMP_LENGTH_METRES, totalRunLen * 0.3))
          : 0;

        const buildRunGeometry = (sRamp: number, eRamp: number) => {
          const targetSplits = new Set<number>([0, totalRunLen]);
          for (const d of cumDist) targetSplits.add(d);
          if (sRamp > 0) targetSplits.add(sRamp);
          if (eRamp > 0) targetSplits.add(totalRunLen - eRamp);
          const sortedDists = [...targetSplits].sort((a, b) => a - b);

          const topYAt = (s: number) => {
            if (sRamp > 0 && s < sRamp - 1e-5) {
              return round3(startRampEndY + (deckTopY - startRampEndY) * (s / sRamp));
            }
            if (eRamp > 0 && s > totalRunLen - eRamp + 1e-5) {
              return round3(endRampEndY + (deckTopY - endRampEndY) * ((totalRunLen - s) / eRamp));
            }
            return deckTopY;
          };

          const seamValues = [
            deckTopY,
            ...(sRamp > 0
              ? startSeam?.profile
                ? startSeam.profile.map((p) => p.topY)
                : [startRampEndY]
              : []),
            ...(eRamp > 0
              ? endSeam?.profile
                ? endSeam.profile.map((p) => p.topY)
                : [endRampEndY]
              : []),
          ];
          const candidateSubstrateY = round3(
            Math.min(
              substrateY,
              ...seamValues.map((y) => round3(y + SIDEWALK_SUBSTRATE_OFFSET_METRES)),
            ),
          );
          const candidateMaxTopY = round3(Math.max(...seamValues));

          const candidatePoints: RaisedSidewalkPoint[] = [];
          let segCursor = 0;
          for (let distIdx = 0; distIdx < sortedDists.length; distIdx += 1) {
            const s = sortedDists[distIdx]!;
            if (candidatePoints.length > 0 && Math.abs(s - sortedDists[distIdx - 1]!) < 1e-4) {
              continue;
            }
            while (segCursor < cumDist.length - 2 && s > cumDist[segCursor + 1]! + 1e-6) {
              segCursor += 1;
            }
            const sA = cumDist[segCursor]!;
            const sB = cumDist[segCursor + 1]!;
            const u = sB > sA + 1e-6 ? Math.max(0, Math.min(1, (s - sA) / (sB - sA))) : 0;
            const pA = basePoints[segCursor]!;
            const pB = basePoints[segCursor + 1]!;
            let pointSeamProfile: RaisedSidewalkSeamSample[] | undefined;
            if (sRamp > 0 && startSeam?.profile && s < sRamp - 1e-5) {
              const uRamp = Math.max(0, Math.min(1, s / sRamp));
              pointSeamProfile =
                uRamp <= 1e-6
                  ? startSeam.profile.map((sample) => ({ frac: sample.frac, topY: sample.topY }))
                  : startSeam.profile.map((sample) => ({
                      frac: sample.frac,
                      topY: round3(sample.topY + (deckTopY - sample.topY) * uRamp),
                    }));
            } else if (eRamp > 0 && endSeam?.profile && s > totalRunLen - eRamp + 1e-5) {
              const uRamp = Math.max(0, Math.min(1, (totalRunLen - s) / eRamp));
              pointSeamProfile =
                uRamp <= 1e-6
                  ? endSeam.profile.map((sample) => ({ frac: sample.frac, topY: sample.topY }))
                  : endSeam.profile.map((sample) => ({
                      frac: sample.frac,
                      topY: round3(sample.topY + (deckTopY - sample.topY) * uRamp),
                    }));
            }
            candidatePoints.push({
              inner: roundPoint6(lerp2(pA.inner, pB.inner, u)),
              curb: roundPoint6(lerp2(pA.curb, pB.curb, u)),
              outer: roundPoint6(lerp2(pA.outer, pB.outer, u)),
              topY: pointSeamProfile
                ? pointSeamProfile[pointSeamProfile.length - 1]!.topY
                : topYAt(s),
              ...(pointSeamProfile ? { seamProfile: pointSeamProfile } : {}),
            });
          }
          return {
            runPoints: candidatePoints,
            runSubstrateY: candidateSubstrateY,
            runMaxTopY: candidateMaxTopY,
          };
        };

        const runQuadsClear = (
          points: readonly RaisedSidewalkPoint[],
          runSubY: number,
        ): boolean => {
          const obsOuterFrac = 1 + 0.005 / swWidth;
          for (let i = 0; i < points.length - 1; i += 1) {
            const p0 = points[i]!;
            const p1 = points[i + 1]!;
            scratchInA[0] = p0.inner[0];
            scratchInA[1] = p0.inner[1];
            scratchInB[0] = p1.inner[0];
            scratchInB[1] = p1.inner[1];
            scratchOutB[0] = p1.outer[0];
            scratchOutB[1] = p1.outer[1];
            scratchOutA[0] = p0.outer[0];
            scratchOutA[1] = p0.outer[1];
            const in0 = scratchInA;
            const in1 = scratchInB;
            const out1 = scratchOutB;
            const out0 = scratchOutA;
            const quadMaxTopY = Math.max(
              raisedSidewalkPointSpanY(p0).maxY,
              raisedSidewalkPointSpanY(p1).maxY,
            );
            const obsOut1x = in1[0] + (out1[0] - in1[0]) * obsOuterFrac;
            const obsOut1z = in1[1] + (out1[1] - in1[1]) * obsOuterFrac;
            const obsOut0x = in0[0] + (out0[0] - in0[0]) * obsOuterFrac;
            const obsOut0z = in0[1] + (out0[1] - in0[1]) * obsOuterFrac;
            scratchObsBounds.minX = Math.min(in0[0], in1[0], obsOut1x, obsOut0x);
            scratchObsBounds.minZ = Math.min(in0[1], in1[1], obsOut1z, obsOut0z);
            scratchObsBounds.maxX = Math.max(in0[0], in1[0], obsOut1x, obsOut0x);
            scratchObsBounds.maxZ = Math.max(in0[1], in1[1], obsOut1z, obsOut0z);
            const obsCount = obstacleGrid.querySurfaceBoundsInto(
              scratchObsBounds.minX,
              scratchObsBounds.minZ,
              scratchObsBounds.maxX,
              scratchObsBounds.maxZ,
              obsScratch,
              0,
            );
            if (obsCount > 0) {
              scratchObsOutB[0] = obsOut1x;
              scratchObsOutB[1] = obsOut1z;
              scratchObsOutA[0] = obsOut0x;
              scratchObsOutA[1] = obsOut0z;
              const obsMaxY = quadMaxTopY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES;
              for (let oi = 0; oi < obsCount; oi += 1) {
                if (
                  obstacleIntersectsQuadAtElevation(
                    obsScratch[oi]!,
                    in0,
                    in1,
                    scratchObsOutB,
                    scratchObsOutA,
                    scratchObsBounds,
                    runSubY,
                    obsMaxY,
                  )
                ) {
                  return false;
                }
              }
            }
            scratchBounds.minX = Math.min(in0[0], in1[0], out1[0], out0[0]);
            scratchBounds.minZ = Math.min(in0[1], in1[1], out1[1], out0[1]);
            scratchBounds.maxX = Math.max(in0[0], in1[0], out1[0], out0[0]);
            scratchBounds.maxZ = Math.max(in0[1], in1[1], out1[1], out0[1]);
            const quadConvex = convexQuadFaceInto(in0, in1, out1, out0, scratchConvex4);
            let quadPoly: PolygonGeometry | undefined;
            const getQuadPoly = () => (quadPoly ??= makeClosedQuad(in0, in1, out1, out0));
            const prevSwCount = emittedSidewalkGrid.querySurfaceBoundsInto(
              scratchBounds.minX,
              scratchBounds.minZ,
              scratchBounds.maxX,
              scratchBounds.maxZ,
              swScratch,
              0,
            );
            for (let pi = 0; pi < prevSwCount; pi += 1) {
              const prevSw = swScratch[pi]!;
              if (
                !sidewalksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  runSubY,
                  quadMaxTopY,
                  prevSw.elevationLayer,
                  prevSw.renderY,
                  prevSw.minY,
                  prevSw.topY,
                ) ||
                !boundsOverlap2d(scratchBounds, prevSw.bounds)
              ) {
                continue;
              }
              if (quadConvex && prevSw.convexFace) {
                const area = convexQuadSeparatedFromConvex(quadConvex, prevSw.convexFace)
                  ? 0
                  : quadConvexArea(quadConvex, prevSw.convexFace);
                if (area > 1e-4 + 1e-8) return false;
                if (area < 1e-4 - 1e-8) continue;
              }
              if (polygonsHaveAreaOverlap(getQuadPoly(), prevSw.polygon)) {
                return false;
              }
            }
            let quadTopTriangles: PolygonGeometry[] | undefined;
            let curbInsideChecked = false;
            let curbInside = false;
            const isRunCurbInside = () => {
              if (!curbInsideChecked) {
                curbInsideChecked = true;
                if (quadConvex !== null) {
                  curbInside =
                    pointOnClosedSegment2d(p0.curb, in0, out0) &&
                    pointOnClosedSegment2d(p1.curb, in1, out1);
                }
              }
              return curbInside;
            };
            const roadCount = roadQuadGrid.querySurfaceBoundsInto(
              scratchBounds.minX,
              scratchBounds.minZ,
              scratchBounds.maxX,
              scratchBounds.maxZ,
              roadScratch,
              0,
            );
            for (let ri = 0; ri < roadCount; ri += 1) {
              const other = roadScratch[ri]!;
              if (
                !decksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  other.elevationLayer,
                  other.renderY,
                  runSubY,
                  quadMaxTopY,
                ) ||
                !boundsOverlap2d(scratchBounds, other.bounds)
              ) {
                continue;
              }
              if (quadConvex && other.convexFace) {
                const area = convexQuadSeparatedFromConvex(quadConvex, other.convexFace)
                  ? 0
                  : quadConvexArea(quadConvex, other.convexFace);
                if (area > 1e-4 + 1e-8) return false;
                if (area < 1e-4 - 1e-8 && isRunCurbInside()) continue;
              }
              if (
                polygonsHaveAreaOverlap(getQuadPoly(), other.polygon) ||
                (quadTopTriangles ??= [
                  nonDegenerateTriangle(in0, in1, p1.curb),
                  nonDegenerateTriangle(in0, p1.curb, p0.curb),
                  nonDegenerateTriangle(p0.curb, p1.curb, out1),
                  nonDegenerateTriangle(p0.curb, out1, out0),
                ].filter((tri): tri is PolygonGeometry => tri !== null)).some((tri) =>
                  polygonsHaveAreaOverlap(tri, other.polygon),
                )
              ) {
                return false;
              }
            }
            const hullCount = hullGrid.querySurfaceBoundsInto(
              scratchBounds.minX,
              scratchBounds.minZ,
              scratchBounds.maxX,
              scratchBounds.maxZ,
              hullScratch,
              0,
            );
            for (let hi = 0; hi < hullCount; hi += 1) {
              const hull = hullScratch[hi]!;
              if (
                !decksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  hull.dominantRoad.elevationLayer,
                  hull.renderY,
                  runSubY,
                  quadMaxTopY,
                ) ||
                !boundsOverlap2d(scratchBounds, hull.bounds)
              ) {
                continue;
              }
              if (quadConvex && hull.hull.length <= 16) {
                const area = convexQuadSeparatedFromConvex(quadConvex, hull.hull)
                  ? 0
                  : quadConvexArea(quadConvex, hull.hull);
                if (area > 1e-4 + 1e-8) return false;
                if (area < 1e-4 - 1e-8) continue;
              }
              if (polygonsHaveAreaOverlap(getQuadPoly(), hull.polygon)) {
                return false;
              }
            }
          }
          return true;
        };

        const rampCandidates: Array<readonly [number, number]> = [[startRampMetres, endRampMetres]];
        if (startRampMetres > 0 && endRampMetres > 0) {
          rampCandidates.push([startRampMetres, 0], [0, endRampMetres]);
        }
        if (startRampMetres > 0 || endRampMetres > 0) {
          rampCandidates.push([0, 0]);
        }

        let acceptedRun:
          | {
              startRamp: number;
              endRamp: number;
              runPoints: RaisedSidewalkPoint[];
              runSubstrateY: number;
              runMaxTopY: number;
            }
          | undefined;
        for (const [sRamp, eRamp] of rampCandidates) {
          const built = buildRunGeometry(sRamp, eRamp);
          if (built.runPoints.length < 2) continue;
          if (
            (built.runSubstrateY >= substrateY - 1e-6 && built.runMaxTopY <= deckTopY + 1e-6) ||
            runQuadsClear(built.runPoints, built.runSubstrateY)
          ) {
            acceptedRun = {
              startRamp: sRamp,
              endRamp: eRamp,
              ...built,
            };
            break;
          }
        }
        if (!acceptedRun) continue;

        const {
          startRamp: finalStartRamp,
          endRamp: finalEndRamp,
          runPoints,
          runSubstrateY,
          runMaxTopY,
        } = acceptedRun;

        let minX = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxZ = -Infinity;
        for (const pt of runPoints) {
          for (const [x, z] of [pt.inner, pt.outer]) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
          }
        }

        runs.push({
          id: `${road.localId}:s${side}:${runIndex++}`,
          roadId: road.localId,
          roadClass: road.roadClass,
          elevationLayer: road.elevationLayer,
          side,
          origin: resolution.origin,
          width: swWidth,
          curbWidth,
          roadRenderY,
          deckTopY,
          substrateY: runSubstrateY,
          startRampMetres: finalStartRamp,
          endRampMetres: finalEndRamp,
          points: runPoints,
          bounds: { minX, minZ, maxX, maxZ },
        });
        const hasCurbStrip = curbFrac > 1e-6 && curbFrac < 1 - 1e-6;
        for (let i = 0; i < runPoints.length - 1; i += 1) {
          const rp0 = runPoints[i]!;
          const rp1 = runPoints[i + 1]!;
          const quadPoly = makeClosedQuad(rp0.inner, rp1.inner, rp1.outer, rp0.outer);
          const quadBounds = quadBoundsOf(rp0.inner, rp1.inner, rp1.outer, rp0.outer);
          const quadRing = quadPoly.coordinates[0]!;
          const triangles: IndexedSeamTriangle[] = [];
          if (!rp0.seamProfile?.length && !rp1.seamProfile?.length) {
            const y0 = rp0.topY;
            const y1 = rp1.topY;
            const pushQuadTris = (
              a0: readonly [number, number],
              a1: readonly [number, number],
              b1: readonly [number, number],
              b0: readonly [number, number],
            ) => {
              if (isNonDegenerateTriangle(a0, a1, b1)) {
                triangles.push({
                  a: a0 as Position2,
                  ya: y0,
                  b: a1 as Position2,
                  yb: y1,
                  c: b1 as Position2,
                  yc: y1,
                });
              }
              if (isNonDegenerateTriangle(a0, b1, b0)) {
                triangles.push({
                  a: a0 as Position2,
                  ya: y0,
                  b: b1 as Position2,
                  yb: y1,
                  c: b0 as Position2,
                  yc: y0,
                });
              }
            };
            if (hasCurbStrip) {
              pushQuadTris(rp0.inner, rp1.inner, rp1.curb, rp0.curb);
              pushQuadTris(rp0.curb, rp1.curb, rp1.outer, rp0.outer);
            } else {
              pushQuadTris(rp0.inner, rp1.inner, rp1.outer, rp0.outer);
            }
          } else {
            for (const strip of raisedSidewalkSegmentStrips(rp0, rp1, curbFrac)) {
              if (isNonDegenerateTriangle(strip.a0, strip.a1, strip.b1)) {
                triangles.push({
                  a: strip.a0,
                  ya: strip.yA0,
                  b: strip.a1,
                  yb: strip.yA1,
                  c: strip.b1,
                  yc: strip.yB1,
                });
              }
              if (isNonDegenerateTriangle(strip.a0, strip.b1, strip.b0)) {
                triangles.push({
                  a: strip.a0,
                  ya: strip.yA0,
                  b: strip.b1,
                  yb: strip.yB1,
                  c: strip.b0,
                  yc: strip.yB0,
                });
              }
            }
          }
          emittedSidewalkGrid.insert(
            quadBounds.minX,
            quadBounds.minZ,
            quadBounds.maxX,
            quadBounds.maxZ,
            {
              roadId: road.localId,
              structure: "surface",
              elevationLayer: road.elevationLayer,
              renderY: roadRenderY,
              deckTopY,
              minY: runSubstrateY,
              topY: runMaxTopY,
              polygon: quadPoly,
              convexFace: convexQuadFace(quadRing[0]!, quadRing[1]!, quadRing[2]!, quadRing[3]!),
              bounds: quadBounds,
              triangles,
            },
          );
        }
        countsByOrigin[resolution.origin] += 1;
      }
    }
  }

  const origin: RaisedSidewalkPlan["origin"] =
    countsByOrigin.source > 0 && countsByOrigin.estimated_procedural > 0
      ? "mixed"
      : countsByOrigin.source > 0
        ? "source"
        : countsByOrigin.estimated_procedural > 0
          ? "estimated_procedural"
          : "none";

  return { origin, runs, countsByOrigin };
}

interface SidewalkFace {
  poly: PolygonGeometry;
  e0x: number;
  e0z: number;
  e0dx: number;
  e0dz: number;
  e0tol: number;
  e1x: number;
  e1z: number;
  e1dx: number;
  e1dz: number;
  e1tol: number;
  e2x: number;
  e2z: number;
  e2dx: number;
  e2dz: number;
  e2tol: number;
  bounds: ReturnType<typeof surfaceBounds>;
  a: Position2;
  y: number;
  roadRenderY: number;
  slopeX: number;
  slopeZ: number;
  minY: number;
  maxY: number;
}

interface IndexedSidewalkQuad {
  faces: SidewalkFace[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  maxTopY: number;
  sloped: boolean;
  origin: "source" | "estimated_procedural";
  elevationLayer: number;
  roadRenderY: number;
}

function faceHeight(face: SidewalkFace, x: number, z: number): number {
  return face.y + face.slopeX * (x - face.a[0]) + face.slopeZ * (z - face.a[1]);
}

function sidewalkFace(
  roadRenderY: number,
  a: Position2,
  y: number,
  b: Position2,
  by: number,
  c: Position2,
  cy: number,
): SidewalkFace[] {
  const ux = b[0] - a[0],
    uz = b[1] - a[1],
    vx = c[0] - a[0],
    vz = c[1] - a[1];
  const det = ux * vz - uz * vx;
  if (Math.abs(det) <= 1e-9) return [];
  // Make the sampler's barycentric boundary tolerance explicit in the spatial index and seam geometry.
  const e = Math.min(
    1e-6,
    1e-3 /
      Math.max(1, 2 * Math.hypot(ux, uz), 2 * Math.hypot(vx, vz), 2 * Math.hypot(vx - ux, vz - uz)),
  );
  const p0: Position2 = [
    a[0] + e * (a[0] - b[0] + (a[0] - c[0])),
    a[1] + e * (a[1] - b[1] + (a[1] - c[1])),
  ];
  const p1: Position2 = [
    b[0] + e * (b[0] - c[0] + (b[0] - a[0])),
    b[1] + e * (b[1] - c[1] + (b[1] - a[1])),
  ];
  const p2: Position2 = [
    c[0] + e * (c[0] - a[0] + (c[0] - b[0])),
    c[1] + e * (c[1] - a[1] + (c[1] - b[1])),
  ];
  const poly: PolygonGeometry = { type: "Polygon", coordinates: [[p0, p1, p2, p0]] };
  const winding = Math.sign(det);
  const dx0 = winding * (p1[0] - p0[0]);
  const dz0 = winding * (p1[1] - p0[1]);
  const dx1 = winding * (p2[0] - p1[0]);
  const dz1 = winding * (p2[1] - p1[1]);
  const dx2 = winding * (p0[0] - p2[0]);
  const dz2 = winding * (p0[1] - p2[1]);
  const slopeX = ((by - y) * vz - (cy - y) * uz) / det;
  const slopeZ = (ux * (cy - y) - vx * (by - y)) / det;
  const y0 = y + slopeX * (p0[0] - a[0]) + slopeZ * (p0[1] - a[1]);
  const y1 = y + slopeX * (p1[0] - a[0]) + slopeZ * (p1[1] - a[1]);
  const y2 = y + slopeX * (p2[0] - a[0]) + slopeZ * (p2[1] - a[1]);
  return [
    {
      e0x: p0[0],
      e0z: p0[1],
      e0dx: dx0,
      e0dz: dz0,
      e0tol: SUPPORT_POINT_BOUNDARY_METRES * Math.hypot(dx0, dz0),
      e1x: p1[0],
      e1z: p1[1],
      e1dx: dx1,
      e1dz: dz1,
      e1tol: SUPPORT_POINT_BOUNDARY_METRES * Math.hypot(dx1, dz1),
      e2x: p2[0],
      e2z: p2[1],
      e2dx: dx2,
      e2dz: dz2,
      e2tol: SUPPORT_POINT_BOUNDARY_METRES * Math.hypot(dx2, dz2),
      poly,
      bounds: {
        minX: Math.min(p0[0], p1[0], p2[0]),
        minZ: Math.min(p0[1], p1[1], p2[1]),
        maxX: Math.max(p0[0], p1[0], p2[0]),
        maxZ: Math.max(p0[1], p1[1], p2[1]),
      },
      a,
      y,
      roadRenderY,
      slopeX,
      slopeZ,
      minY: Math.min(y0, y1, y2),
      maxY: Math.max(y0, y1, y2),
    },
  ];
}

declare const raisedSidewalkElevationIndexBrand: unique symbol;

export interface RaisedSidewalkElevationIndex {
  readonly [raisedSidewalkElevationIndexBrand]?: never;
}

interface DeckBoundsBox {
  layer: number;
  minY: number;
  maxY: number;
  minCrossY: number;
  maxCrossY: number;
  minSupportY: number;
  maxSupportY: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  hasSource: boolean;
  hasEstimated: boolean;
}

function recordDeckBox(
  buckets: Map<string, DeckBoundsBox>,
  layer: number,
  roadRenderY: number,
  minCrossY: number,
  maxCrossY: number,
  minSupportY: number,
  maxSupportY: number,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  isEstimated: boolean,
  groupId?: string,
) {
  const bucketY = Math.floor(roadRenderY / SAME_ELEVATION_TOLERANCE_METRES);
  const key =
    groupId && (layer !== 0 || isRaisedRoadDeck(layer, roadRenderY))
      ? `${layer}:${bucketY}:${groupId}`
      : `${layer}:${bucketY}`;
  const pad = 0.02;
  const existing = buckets.get(key);
  if (existing) {
    if (roadRenderY < existing.minY) existing.minY = roadRenderY;
    if (roadRenderY > existing.maxY) existing.maxY = roadRenderY;
    if (minCrossY < existing.minCrossY) existing.minCrossY = minCrossY;
    if (maxCrossY > existing.maxCrossY) existing.maxCrossY = maxCrossY;
    if (minSupportY < existing.minSupportY) existing.minSupportY = minSupportY;
    if (maxSupportY > existing.maxSupportY) existing.maxSupportY = maxSupportY;
    if (minX - pad < existing.minX) existing.minX = minX - pad;
    if (minZ - pad < existing.minZ) existing.minZ = minZ - pad;
    if (maxX + pad > existing.maxX) existing.maxX = maxX + pad;
    if (maxZ + pad > existing.maxZ) existing.maxZ = maxZ + pad;
    if (isEstimated) existing.hasEstimated = true;
    else existing.hasSource = true;
  } else {
    buckets.set(key, {
      layer,
      minY: roadRenderY,
      maxY: roadRenderY,
      minCrossY,
      maxCrossY,
      minSupportY,
      maxSupportY,
      minX: minX - pad,
      minZ: minZ - pad,
      maxX: maxX + pad,
      maxZ: maxZ + pad,
      hasSource: !isEstimated,
      hasEstimated: isEstimated,
    });
  }
}

function accumulateSupportFootBand(
  boxes: readonly DeckBoundsBox[] | undefined,
  y: number,
  layer: number,
  includeEstimated: boolean,
  band: { minFootY: number; maxFootY: number },
) {
  if (!boxes) {
    band.minFootY = -Infinity;
    band.maxFootY = Infinity;
    return;
  }
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i]!;
    if (!includeEstimated && !b.hasSource) continue;
    if (
      b.layer === layer &&
      b.maxY >= y - SAME_ELEVATION_TOLERANCE_METRES &&
      b.minY <= y + SAME_ELEVATION_TOLERANCE_METRES
    ) {
      if (b.minSupportY < band.minFootY) band.minFootY = b.minSupportY;
      if (b.maxSupportY > band.maxFootY) band.maxFootY = b.maxSupportY;
    }
  }
}

function deckBoxesHaveCrossing(
  boxes: readonly DeckBoundsBox[] | undefined,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  y0: number,
  layer0: number,
  y1: number,
  layer1: number,
  includeEstimated: boolean,
  minFootY = -Infinity,
  maxFootY = Infinity,
): boolean {
  if (!boxes) return true;
  const maxHeadY = maxFootY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES;
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i]!;
    if (!includeEstimated && !b.hasSource) continue;
    if (
      b.layer === layer0 &&
      b.layer === layer1 &&
      Math.abs(b.minY - y0) <= SAME_ELEVATION_TOLERANCE_METRES &&
      Math.abs(b.maxY - y0) <= SAME_ELEVATION_TOLERANCE_METRES &&
      Math.abs(b.minY - y1) <= SAME_ELEVATION_TOLERANCE_METRES &&
      Math.abs(b.maxY - y1) <= SAME_ELEVATION_TOLERANCE_METRES
    ) {
      continue;
    }
    if (b.maxCrossY <= minFootY || b.minCrossY >= maxHeadY) continue;
    if (b.maxX >= minX && b.minX <= maxX && b.maxZ >= minZ && b.minZ <= maxZ) {
      return true;
    }
  }
  return false;
}

const raisedSidewalkIndexGrids = new WeakMap<
  RaisedSidewalkElevationIndex,
  SpatialGrid<IndexedSidewalkQuad>
>();
const raisedSidewalkIndexDeckBoxes = new WeakMap<
  RaisedSidewalkElevationIndex,
  readonly DeckBoundsBox[]
>();

function barycentricTriangleY(
  px: number,
  pz: number,
  a: Position2,
  ay: number,
  b: Position2,
  by: number,
  c: Position2,
  cy: number,
): number | null {
  const v0x = b[0] - a[0];
  const v0z = b[1] - a[1];
  const v1x = c[0] - a[0];
  const v1z = c[1] - a[1];
  const denom = v0x * v1z - v1x * v0z;
  if (Math.abs(denom) <= 1e-9) return null;
  const v2x = px - a[0];
  const v2z = pz - a[1];
  const u = (v2x * v1z - v1x * v2z) / denom;
  const v = (v0x * v2z - v2x * v0z) / denom;
  const w = 1 - u - v;
  if (u < -1e-6 || v < -1e-6 || w < -1e-6) return null;
  const cw = Math.max(0, w);
  const cu = Math.max(0, u);
  const cv = Math.max(0, v);
  const sum = cw + cu + cv;
  return sum > 0 ? (cw * ay + cu * by + cv * cy) / sum : null;
}

const SIDEWALK_CONTACT_METRES = ROAD_NODE_TOLERANCE_METRES;

interface SidewalkEdge {
  isEndCap: boolean;
  a: Position2;
  b: Position2;
  ya: number;
  yb: number;
  inside: Position2;
  run: RaisedSidewalkRun;
}

function sidewalkContactFaces(cap: SidewalkEdge, edge: SidewalkEdge, dx: number, dz: number) {
  const wx = cap.b[0] - cap.a[0],
    wz = cap.b[1] - cap.a[1];
  const ex = edge.b[0] - edge.a[0],
    ez = edge.b[1] - edge.a[1];
  const det = wx * dz - wz * dx;
  const towards = ex * dz - ez * dx;
  const inside = ex * (edge.inside[1] - edge.a[1]) - ez * (edge.inside[0] - edge.a[0]);
  if (Math.abs(det) < 1e-12 || towards * inside <= 0) return [];
  const ox = edge.a[0] - cap.a[0],
    oz = edge.a[1] - cap.a[1];
  const u = (ox * dz - oz * dx) / det,
    du = towards / det;
  const v = (wx * oz - wz * ox) / det,
    dv = (wx * ez - wz * ex) / det;
  let lo = 0,
    hi = 1;
  const clip = (start: number, delta: number, min: number, max: number) => {
    if (Math.abs(delta) < 1e-14) return start >= min && start <= max;
    const a = (min - start) / delta,
      b = (max - start) / delta;
    lo = Math.max(lo, Math.min(a, b));
    hi = Math.min(hi, Math.max(a, b));
    return hi > lo;
  };
  const dy = edge.yb - edge.ya,
    capDy = cap.yb - cap.ya;
  if (
    !clip(u, du, 0, 1) ||
    !clip(v, dv, 0, SIDEWALK_CONTACT_METRES) ||
    !clip(
      edge.ya - cap.ya - capDy * u,
      dy - capDy * du,
      -SIDEWALK_CONTACT_METRES,
      SIDEWALK_CONTACT_METRES,
    )
  )
    return [];
  const project = (t: number): Position2 => [
    cap.a[0] + (u + du * t) * wx,
    cap.a[1] + (u + du * t) * wz,
  ];
  const a = project(lo),
    b = project(hi);
  const c = lerp2(edge.a, edge.b, hi),
    d = lerp2(edge.a, edge.b, lo);
  const ay = cap.ya + (u + du * lo) * capDy,
    by = cap.ya + (u + du * hi) * capDy;
  return [
    ...sidewalkFace(cap.run.roadRenderY, a, ay, b, by, c, edge.ya + hi * dy),
    ...sidewalkFace(cap.run.roadRenderY, a, ay, c, edge.ya + hi * dy, d, edge.ya + lo * dy),
  ];
}

export function createRaisedSidewalkElevationIndex(
  plan: RaisedSidewalkPlan,
): RaisedSidewalkElevationIndex {
  const grid = new SpatialGrid<IndexedSidewalkQuad>(SIDEWALK_STEP_METRES, true);
  const edges = new SpatialGrid<SidewalkEdge>(4, true);
  const deckBuckets = new Map<string, DeckBoundsBox>();
  const caps: Array<{ edge: SidewalkEdge; dx: number; dz: number }> = [];
  const addFaces = (faces: SidewalkFace[], run: RaisedSidewalkRun, origin = run.origin) => {
    if (faces.length === 0) return;
    let minX = Infinity,
      minZ = Infinity,
      maxX = -Infinity,
      maxZ = -Infinity,
      minFaceY = Infinity,
      maxFaceY = -Infinity;
    for (let i = 0; i < faces.length; i += 1) {
      const f = faces[i]!;
      const fb = f.bounds;
      if (fb.minX < minX) minX = fb.minX;
      if (fb.minZ < minZ) minZ = fb.minZ;
      if (fb.maxX > maxX) maxX = fb.maxX;
      if (fb.maxZ > maxZ) maxZ = fb.maxZ;
      if (f.minY < minFaceY) minFaceY = f.minY;
      if (f.maxY > maxFaceY) maxFaceY = f.maxY;
    }
    grid.insert(minX - EPSILON, minZ - EPSILON, maxX + EPSILON, maxZ + EPSILON, {
      faces,
      minX: minX - EPSILON,
      minZ: minZ - EPSILON,
      maxX: maxX + EPSILON,
      maxZ: maxZ + EPSILON,
      maxTopY: maxFaceY,
      sloped: maxFaceY - minFaceY > 1e-9,
      origin,
      elevationLayer: run.elevationLayer,
      roadRenderY: run.roadRenderY,
    });
    recordDeckBox(
      deckBuckets,
      run.elevationLayer,
      run.roadRenderY,
      minFaceY,
      maxFaceY,
      minFaceY,
      maxFaceY,
      minX - EPSILON,
      minZ - EPSILON,
      maxX + EPSILON,
      maxZ + EPSILON,
      origin === "estimated_procedural",
      run.roadId,
    );
  };
  const addEdge = (
    a: Position2,
    ya: number,
    b: Position2,
    yb: number,
    inside: Position2,
    run: RaisedSidewalkRun,
    cap = false,
  ) => {
    const edge = { isEndCap: cap, a, ya, b, yb, inside, run };
    const minX = Math.min(a[0], b[0]) - EPSILON;
    const minZ = Math.min(a[1], b[1]) - EPSILON;
    const maxX = Math.max(a[0], b[0]) + EPSILON;
    const maxZ = Math.max(a[1], b[1]) + EPSILON;
    edges.insert(minX, minZ, maxX, maxZ, edge);
    if (cap) {
      const dx = a[0] - inside[0],
        dz = a[1] - inside[1],
        len = Math.hypot(dx, dz);
      if (len > EPSILON) caps.push({ edge, dx: dx / len, dz: dz / len });
    }
  };
  const addStrip = (
    run: RaisedSidewalkRun,
    a0: Position2,
    yA0: number,
    a1: Position2,
    yA1: number,
    b1: Position2,
    yB1: number,
    b0: Position2,
    yB0: number,
    isFirstStrip: boolean,
    isLastStrip: boolean,
    isFirstSeg: boolean,
    isLastSeg: boolean,
  ) => {
    const f1 = sidewalkFace(run.roadRenderY, a0, yA0, a1, yA1, b1, yB1);
    const f2 = sidewalkFace(run.roadRenderY, a0, yA0, b1, yB1, b0, yB0);
    if (f1.length && f2.length) addFaces([f1[0]!, f2[0]!], run);
    else if (f1.length) addFaces(f1, run);
    else if (f2.length) addFaces(f2, run);
    if (isFirstStrip) addEdge(a0, yA0, a1, yA1, b1, run);
    if (isLastStrip) addEdge(b0, yB0, b1, yB1, a1, run);
    if (isFirstSeg) addEdge(a0, yA0, b0, yB0, a1, run, true);
    if (isLastSeg) addEdge(a1, yA1, b1, yB1, a0, run, true);
  };
  for (const run of plan.runs) {
    const curbFrac = run.width > 1e-6 ? run.curbWidth / run.width : 0;
    const hasCurb = curbFrac > 1e-6 && curbFrac < 1 - 1e-6;
    const lastSeg = run.points.length - 2;
    for (let i = 0; i <= lastSeg; i++) {
      const p0 = run.points[i]!;
      const p1 = run.points[i + 1]!;
      const isFirstSeg = i === 0;
      const isLastSeg = i === lastSeg;
      if (!p0.seamProfile?.length && !p1.seamProfile?.length) {
        if (hasCurb) {
          addStrip(
            run,
            p0.inner as Position2,
            p0.topY,
            p1.inner as Position2,
            p1.topY,
            p1.curb as Position2,
            p1.topY,
            p0.curb as Position2,
            p0.topY,
            true,
            false,
            isFirstSeg,
            isLastSeg,
          );
          addStrip(
            run,
            p0.curb as Position2,
            p0.topY,
            p1.curb as Position2,
            p1.topY,
            p1.outer as Position2,
            p1.topY,
            p0.outer as Position2,
            p0.topY,
            false,
            true,
            isFirstSeg,
            isLastSeg,
          );
        } else {
          addStrip(
            run,
            p0.inner as Position2,
            p0.topY,
            p1.inner as Position2,
            p1.topY,
            p1.outer as Position2,
            p1.topY,
            p0.outer as Position2,
            p0.topY,
            true,
            true,
            isFirstSeg,
            isLastSeg,
          );
        }
      } else {
        const strips = raisedSidewalkSegmentStrips(p0, p1, curbFrac);
        for (let j = 0; j < strips.length; j++) {
          const s = strips[j]!;
          addStrip(
            run,
            s.a0,
            s.yA0,
            s.a1,
            s.yA1,
            s.b1,
            s.yB1,
            s.b0,
            s.yB0,
            j === 0,
            j === strips.length - 1,
            isFirstSeg,
            isLastSeg,
          );
        }
      }
    }
  }
  // Clipping can stop a fraction of a millimetre short of a neighbour. Only the facing, height-matched overlap supports a walker.
  for (const { edge: cap, dx, dz } of caps) {
    const minX = Math.min(cap.a[0], cap.b[0]) - SIDEWALK_CONTACT_METRES;
    const minZ = Math.min(cap.a[1], cap.b[1]) - SIDEWALK_CONTACT_METRES;
    const maxX = Math.max(cap.a[0], cap.b[0]) + SIDEWALK_CONTACT_METRES;
    const maxZ = Math.max(cap.a[1], cap.b[1]) + SIDEWALK_CONTACT_METRES;
    for (const edge of edges.querySurfaceBounds(minX, minZ, maxX, maxZ)) {
      if (edge.isEndCap) continue;
      if (
        edge.run === cap.run ||
        edge.run.elevationLayer !== cap.run.elevationLayer ||
        Math.abs(edge.run.roadRenderY - cap.run.roadRenderY) > ELEVATION_TIE_EPSILON_METRES
      )
        continue;
      const origin =
        cap.run.origin === "source" && edge.run.origin === "source"
          ? "source"
          : "estimated_procedural";
      addFaces(sidewalkContactFaces(cap, edge, dx, dz), cap.run, origin);
    }
  }
  const index: RaisedSidewalkElevationIndex = Object.freeze({});
  raisedSidewalkIndexGrids.set(index, grid);
  raisedSidewalkIndexDeckBoxes.set(index, [...deckBuckets.values()]);
  return index;
}

function sampleRaisedSidewalkFace(
  index: RaisedSidewalkElevationIndex,
  x: number,
  z: number,
  expectedRoadY?: number,
  expectedLayer?: number,
  includeEstimated = true,
): SidewalkFace | null {
  const grid = raisedSidewalkIndexGrids.get(index);
  if (!grid) return null;
  const quads = grid.queryXZ(x, z);
  const qLen = quads.length;
  if (qLen === 0) return null;
  let closest = Infinity;
  let maxMatchedDy = -1;
  let best: SidewalkFace | null = null;
  let bestY = -Infinity;
  // Single pass handles every non-overlapping or tied deck; fall back to pass 1 only if a tighter deck appears after a wider match.
  for (let qi = 0; qi < qLen; qi += 1) {
    const q = quads[qi]!;
    if (x < q.minX || x > q.maxX || z < q.minZ || z > q.maxZ) continue;
    if (!includeEstimated && q.origin === "estimated_procedural") continue;
    if (expectedLayer !== undefined && q.elevationLayer !== expectedLayer) continue;
    const dy = expectedRoadY === undefined ? 0 : Math.abs(q.roadRenderY - expectedRoadY);
    if (dy > SAME_ELEVATION_TOLERANCE_METRES || dy > closest + ELEVATION_TIE_EPSILON_METRES)
      continue;
    if (
      best !== null &&
      closest === 0 &&
      (q.sloped
        ? q.maxTopY + 1e-4 < bestY
        : q.maxTopY < bestY || (q.maxTopY === bestY && q.roadRenderY <= best.roadRenderY))
    ) {
      continue;
    }
    const faces = q.faces;
    for (let fi = 0; fi < faces.length; fi += 1) {
      const face = faces[fi]!;
      if (!supportPointInFace(x, z, face)) continue;
      if (dy < closest) closest = dy;
      if (dy > maxMatchedDy) maxMatchedDy = dy;
      const height = faceHeight(face, x, z);
      if (height > bestY || (height === bestY && best && face.roadRenderY > best.roadRenderY)) {
        best = face;
        bestY = height;
      }
    }
  }
  if (closest === Infinity || maxMatchedDy <= closest + ELEVATION_TIE_EPSILON_METRES) {
    return best;
  }
  best = null;
  bestY = -Infinity;
  const maxAllowedDy = closest + ELEVATION_TIE_EPSILON_METRES;
  for (let qi = 0; qi < qLen; qi += 1) {
    const q = quads[qi]!;
    if (x < q.minX || x > q.maxX || z < q.minZ || z > q.maxZ) continue;
    if (!includeEstimated && q.origin === "estimated_procedural") continue;
    if (expectedLayer !== undefined && q.elevationLayer !== expectedLayer) continue;
    const dy = expectedRoadY === undefined ? 0 : Math.abs(q.roadRenderY - expectedRoadY);
    if (dy > maxAllowedDy) continue;
    const faces = q.faces;
    for (let fi = 0; fi < faces.length; fi += 1) {
      const face = faces[fi]!;
      if (!supportPointInFace(x, z, face)) continue;
      const height = faceHeight(face, x, z);
      if (height > bestY || (height === bestY && best && face.roadRenderY > best.roadRenderY)) {
        best = face;
        bestY = height;
      }
    }
  }
  return best;
}

export function sampleRaisedSidewalkElevation(
  index: RaisedSidewalkElevationIndex,
  x: number,
  z: number,
  expectedRoadY?: number,
  expectedLayer?: number,
  includeEstimated = true,
): number | null {
  const face = sampleRaisedSidewalkFace(
    index,
    x,
    z,
    expectedRoadY,
    expectedLayer,
    includeEstimated,
  );
  return face ? faceHeight(face, x, z) : null;
}

const deeplyImmutableWorlds = new WeakSet<WorldData>();

function deepFreezePlain<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) deepFreezePlain(value[i]);
  } else {
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (Object.prototype.hasOwnProperty.call(record, key)) deepFreezePlain(record[key]);
    }
  }
  return value;
}

function isDeeplyImmutablePlain(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value !== "object") return true;
  if (seen.has(value)) return true;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return false;
  if (!Object.isFrozen(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < value.length; i += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc || desc.get || desc.set) return false;
      if (!isDeeplyImmutablePlain(desc.value, seen)) return false;
    }
    if (keys.length !== value.length + 1) {
      for (const key of keys) {
        if (key === "length") continue;
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc || desc.get || desc.set) return false;
        if (!isDeeplyImmutablePlain(desc.value, seen)) return false;
      }
    }
    return true;
  }
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || desc.get || desc.set) return false;
    if (!isDeeplyImmutablePlain(desc.value, seen)) return false;
  }
  return true;
}

export function isDeeplyImmutableWorld(world: WorldData): boolean {
  if (deeplyImmutableWorlds.has(world)) return true;
  if (
    !Object.isFrozen(world) ||
    !Object.isFrozen(world.roads) ||
    !Object.isFrozen(world.buildings) ||
    !Object.isFrozen(world.lots)
  ) {
    return false;
  }
  if (!isDeeplyImmutablePlain(world, new Set<object>())) return false;
  deeplyImmutableWorlds.add(world);
  return true;
}

const frozenRaisedSidewalksCache = new WeakMap<WorldData, RaisedSidewalkPlan>();
const frozenRaisedSidewalkIndexCache = new WeakMap<WorldData, RaisedSidewalkElevationIndex>();
const frozenStructureSidewalksCache = new WeakMap<WorldData, StructureSidewalkPiece[]>();

export function getCachedStructureSidewalks(world: WorldData): StructureSidewalkPiece[] {
  const compute = () => {
    const hasStructureCandidate = world.roads.some((road) => {
      if (
        resolveRoadStructure(road) === "surface" ||
        dedupeConsecutivePolylinePoints(road.polylineENU).length < 2 ||
        !road.carriagewayWidth ||
        road.carriagewayWidth <= 0
      ) {
        return false;
      }
      const res = resolveSidewalkWidths(road);
      return res.leftMax > 0 || res.rightMax > 0;
    });
    if (!hasStructureCandidate) return [];
    const hasEstimatedStructure = world.roads.some((road) => {
      if (resolveRoadStructure(road) === "surface") return false;
      const res = resolveSidewalkWidths(road);
      return res.origin === "estimated_procedural" && (res.leftMax > 0 || res.rightMax > 0);
    });
    const hasSourceSurface = world.roads.some((road) => {
      if (resolveRoadStructure(road) !== "surface") return false;
      const res = resolveSidewalkWidths(road);
      return res.origin === "source" && (res.leftMax > 0 || res.rightMax > 0);
    });
    const sourceSurfaceRuns =
      hasEstimatedStructure && hasSourceSurface
        ? getCachedRaisedSidewalks(world).runs.filter((run) => run.origin === "source")
        : undefined;
    return planStructureSidewalks(
      world.roads,
      sourceSurfaceRuns,
      world.buildings,
      Boolean(world.manifest.isSynthetic),
    );
  };
  if (isDeeplyImmutableWorld(world)) {
    const cached = frozenStructureSidewalksCache.get(world);
    if (cached) return cached;
    const computed = deepFreezePlain(compute());
    frozenStructureSidewalksCache.set(world, computed);
    return computed;
  }
  return compute();
}

export function getCachedRaisedSidewalks(
  world: WorldData,
  prepared?: RaisedSidewalkPlan,
): RaisedSidewalkPlan {
  if (isDeeplyImmutableWorld(world)) {
    const cached = frozenRaisedSidewalksCache.get(world);
    if (cached) return cached;
    const computed = deepFreezePlain(prepared ?? planRaisedSidewalks(world));
    frozenRaisedSidewalksCache.set(world, computed);
    return computed;
  }
  return planRaisedSidewalks(world);
}

export function getCachedRaisedSidewalkElevationIndex(
  world: WorldData,
): RaisedSidewalkElevationIndex {
  if (isDeeplyImmutableWorld(world)) {
    const cached = frozenRaisedSidewalkIndexCache.get(world);
    if (cached) return cached;
    const index = createRaisedSidewalkElevationIndex(getCachedRaisedSidewalks(world));
    frozenRaisedSidewalkIndexCache.set(world, index);
    return index;
  }
  return createRaisedSidewalkElevationIndex(getCachedRaisedSidewalks(world));
}

export type RoadSignalAxisResolver = (
  roadId: string,
  segAx?: number,
  segAz?: number,
  segBx?: number,
  segBz?: number,
  queryX?: number,
  queryZ?: number,
) => 0 | 1 | 2 | 3 | null;

interface SignalHullPiece {
  vertices: Position2[];
  covers: readonly IndexedRoadSurface[];
}

interface ConvexPolyEdges {
  readonly count: 3 | 4;
  readonly e0x: number;
  readonly e0z: number;
  readonly e0dx: number;
  readonly e0dz: number;
  readonly e0tol: number;
  readonly e1x: number;
  readonly e1z: number;
  readonly e1dx: number;
  readonly e1dz: number;
  readonly e1tol: number;
  readonly e2x: number;
  readonly e2z: number;
  readonly e2dx: number;
  readonly e2dz: number;
  readonly e2tol: number;
  readonly e3x: number;
  readonly e3z: number;
  readonly e3dx: number;
  readonly e3dz: number;
  readonly e3tol: number;
}

function buildConvexPolyEdges(poly: PolygonGeometry): ConvexPolyEdges | undefined {
  if (poly.coordinates.length !== 1) return undefined;
  const ring = poly.coordinates[0];
  if (!ring || ring.length < 4 || ring.length > 5) return undefined;
  const closed = samePos2(ring[0]!, ring[ring.length - 1]!);
  const n = closed ? ring.length - 1 : ring.length;
  if (n !== 3 && n !== 4) return undefined;
  let orientation = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const c = ring[(i + 2) % n]!;
    const turn = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (!Number.isFinite(turn) || Math.abs(turn) <= EPSILON || turn * orientation < 0)
      return undefined;
    orientation = turn;
  }
  const w = orientation > 0 ? 1 : -1;
  const p0 = ring[0]!;
  const p1 = ring[1]!;
  const p2 = ring[2]!;
  const p3 = n === 4 ? ring[3]! : p0;
  const dx0 = w * (p1[0] - p0[0]);
  const dz0 = w * (p1[1] - p0[1]);
  const dx1 = w * (p2[0] - p1[0]);
  const dz1 = w * (p2[1] - p1[1]);
  const dx2 = w * (p3[0] - p2[0]);
  const dz2 = w * (p3[1] - p2[1]);
  const dx3 = n === 4 ? w * (p0[0] - p3[0]) : 0;
  const dz3 = n === 4 ? w * (p0[1] - p3[1]) : 0;
  return {
    count: n,
    e0x: p0[0],
    e0z: p0[1],
    e0dx: dx0,
    e0dz: dz0,
    e0tol: SUPPORT_POINT_BOUNDARY_METRES * Math.hypot(dx0, dz0),
    e1x: p1[0],
    e1z: p1[1],
    e1dx: dx1,
    e1dz: dz1,
    e1tol: SUPPORT_POINT_BOUNDARY_METRES * Math.hypot(dx1, dz1),
    e2x: p2[0],
    e2z: p2[1],
    e2dx: dx2,
    e2dz: dz2,
    e2tol: SUPPORT_POINT_BOUNDARY_METRES * Math.hypot(dx2, dz2),
    e3x: p3[0],
    e3z: p3[1],
    e3dx: dx3,
    e3dz: dz3,
    e3tol: n === 4 ? SUPPORT_POINT_BOUNDARY_METRES * Math.hypot(dx3, dz3) : 0,
  };
}

interface IndexedRoadSurface {
  signalPieces?: Position2[][];
  hullPieces?: SignalHullPiece[];
  convexEdges?: ConvexPolyEdges;
  roadId?: string;
  segAx?: number;
  segAz?: number;
  segBx?: number;
  segBz?: number;
  hullEndpoints?: readonly {
    readonly roadId: string;
    readonly ax: number;
    readonly az: number;
    readonly bx: number;
    readonly bz: number;
    readonly axis: 0 | 1 | 2;
  }[];
  poly: PolygonGeometry;
  bounds: { minX: number; minZ: number; maxX: number; maxZ: number };
  elevationLayer: number;
  roadRenderY: number;
  renderY: number;
  isCarriageway: boolean;
  carriagewayAxis: 0 | 1 | 2 | 3;
  sidewalkOrigin?: SidewalkOrigin;
}

declare const roadSurfaceIndexBrand: unique symbol;

export interface RoadSurfaceIndex {
  readonly [roadSurfaceIndexBrand]?: never;
}

const roadSurfaceIndexGrids = new WeakMap<RoadSurfaceIndex, SpatialGrid<IndexedRoadSurface>>();
const roadSurfaceIndexDeckBoxes = new WeakMap<RoadSurfaceIndex, readonly DeckBoundsBox[]>();
const signalQueryStorage = new WeakMap<
  RoadSurfaceIndex,
  {
    entries: IndexedRoadSurface[];
    used: number;
    box: [Position2, Position2, Position2, Position2];
    intersectionArea: ReturnType<typeof createConvexIntersectionAreaSampler>;
  }
>();
const groundByIndex = new WeakMap<RoadSurfaceIndex, { elevation: number; graded: boolean }>();

function groundProfile(world: WorldData) {
  let highest = WORLD_GROUND_SURFACE_Y;
  let lowest = Infinity;
  let hasGrade = false;
  for (const road of world.roads) {
    if (
      road.elevationLayer !== 0 ||
      road.polylineENU.length < 2 ||
      (road.carriagewayWidth ?? 0) <= 0
    )
      continue;
    const y = roadSurfaceRenderElevation(road);
    const widths = resolveSidewalkWidths(road);
    const rise =
      Math.max(widths.leftMax, widths.rightMax) > 0 ? SIDEWALK_RISE_METRES : ROAD_AGENT_LIFT_METRES;
    highest = Math.max(highest, round3(y + rise));
    lowest = Math.min(lowest, y + ROAD_AGENT_LIFT_METRES);
    if (road.baseElevation !== undefined || resolveRoadStructure(road) !== "surface")
      hasGrade = true;
  }
  // In a flat scene the ground plane is procedural. Its visual offset must not turn a kerb into an impassable step.
  const elevation = hasGrade
    ? WORLD_GROUND_SURFACE_Y
    : Math.max(
        WORLD_GROUND_SURFACE_Y,
        round3(highest - MAX_SUPPORT_SURFACE_STEP_METRES - ROAD_AGENT_LIFT_METRES),
      );
  const floor = elevation + ROAD_AGENT_LIFT_METRES;
  const graded =
    hasGrade ||
    Math.max(highest, floor) - Math.min(lowest, floor) > MAX_SUPPORT_SURFACE_STEP_METRES + 1e-10;
  return { elevation, graded };
}

export function groundSurfaceElevation(index: RoadSurfaceIndex | null): number {
  return (index && groundByIndex.get(index)?.elevation) ?? WORLD_GROUND_SURFACE_Y;
}

export function hasGroundLayerGrades(index: RoadSurfaceIndex | null): boolean {
  return index !== null && groundByIndex.get(index)?.graded === true;
}

function insertPolylineStripSurface(
  grid: SpatialGrid<IndexedRoadSurface>,
  deckBuckets: Map<string, DeckBoundsBox>,
  roadId: string,
  centerline: readonly Position2[],
  edgeA: readonly Position2[],
  edgeB: readonly Position2[],
  elevationLayer: number,
  roadRenderY: number,
  renderY: number,
  isCarriageway: boolean,
  sidewalkOrigin?: SidewalkOrigin,
) {
  for (let i = 0; i < edgeA.length - 1; i += 1) {
    const segA = centerline[i]!;
    const segB = centerline[i + 1]!;
    let carriagewayAxis: 0 | 1 | 2 = 0;
    if (isCarriageway) {
      const dx = edgeA[i + 1]![0] + edgeB[i + 1]![0] - edgeA[i]![0] - edgeB[i]![0];
      const dz = edgeA[i + 1]![1] + edgeB[i + 1]![1] - edgeA[i]![1] - edgeB[i]![1];
      carriagewayAxis = Math.abs(dz) >= Math.abs(dx) ? 1 : 2;
    }
    for (const poly of ribbonQuadToSimplePolygons(
      edgeA[i]!,
      edgeA[i + 1]!,
      edgeB[i + 1]!,
      edgeB[i]!,
    )) {
      const bounds = surfaceBounds(poly);
      const convexEdges = buildConvexPolyEdges(poly);
      grid.insert(bounds.minX - 0.01, bounds.minZ - 0.01, bounds.maxX + 0.01, bounds.maxZ + 0.01, {
        roadId,
        ...(isCarriageway
          ? { signalPieces: convexSurfacePieces(poly).map(cleanConvexPolygon) }
          : {}),
        ...(convexEdges ? { convexEdges } : {}),
        segAx: segA[0],
        segAz: segA[1],
        segBx: segB[0],
        segBz: segB[1],
        poly,
        bounds,
        elevationLayer,
        roadRenderY,
        renderY,
        isCarriageway,
        carriagewayAxis,
        ...(sidewalkOrigin === undefined ? {} : { sidewalkOrigin }),
      });
      recordDeckBox(
        deckBuckets,
        elevationLayer,
        roadRenderY,
        renderY,
        renderY,
        renderY + ROAD_AGENT_LIFT_METRES,
        renderY + ROAD_AGENT_LIFT_METRES,
        bounds.minX - 0.01,
        bounds.minZ - 0.01,
        bounds.maxX + 0.01,
        bounds.maxZ + 0.01,
        !isCarriageway && sidewalkOrigin === "estimated_procedural",
        roadId,
      );
    }
  }
}

export function createRoadSurfaceIndex(world: WorldData): RoadSurfaceIndex {
  const grid = new SpatialGrid<IndexedRoadSurface>(SIDEWALK_STEP_METRES, true);
  const deckBuckets = new Map<string, DeckBoundsBox>();
  let surfaceCapacity = 0;
  let maxSignalVertices = 4;
  for (const road of world.roads) {
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (pts.length < 2 || !road.carriagewayWidth || road.carriagewayWidth <= 0) {
      continue;
    }
    const half = road.carriagewayWidth / 2;
    const renderY = roadSurfaceRenderElevation(road);
    const left = offsetPolyline(pts, half);
    const right = offsetPolyline(pts, -half);
    surfaceCapacity += 2 * (pts.length - 1);
    insertPolylineStripSurface(
      grid,
      deckBuckets,
      road.localId,
      pts,
      left,
      right,
      road.elevationLayer,
      renderY,
      renderY,
      true,
    );
  }
  for (const piece of getCachedStructureSidewalks(world)) {
    surfaceCapacity++;
    const convexEdges = buildConvexPolyEdges(piece.polygon);
    grid.insert(
      piece.bounds.minX - 0.01,
      piece.bounds.minZ - 0.01,
      piece.bounds.maxX + 0.01,
      piece.bounds.maxZ + 0.01,
      {
        roadId: piece.roadId,
        ...(convexEdges ? { convexEdges } : {}),
        segAx: piece.segAx,
        segAz: piece.segAz,
        segBx: piece.segBx,
        segBz: piece.segBz,
        poly: piece.polygon,
        bounds: piece.bounds,
        elevationLayer: piece.elevationLayer,
        roadRenderY: piece.roadRenderY,
        renderY: piece.renderY,
        isCarriageway: false,
        carriagewayAxis: 0,
        sidewalkOrigin: piece.origin,
      },
    );
    recordDeckBox(
      deckBuckets,
      piece.elevationLayer,
      piece.roadRenderY,
      piece.renderY,
      piece.renderY,
      piece.renderY + ROAD_AGENT_LIFT_METRES,
      piece.renderY + ROAD_AGENT_LIFT_METRES,
      piece.bounds.minX - 0.01,
      piece.bounds.minZ - 0.01,
      piece.bounds.maxX + 0.01,
      piece.bounds.maxZ + 0.01,
      piece.origin === "estimated_procedural",
      piece.roadId,
    );
  }
  for (const hull of computeRoadJunctionHulls(world.roads)) {
    const hullEndpoints: Array<{
      roadId: string;
      ax: number;
      az: number;
      bx: number;
      bz: number;
      axis: 0 | 1 | 2;
    }> = [];
    let axisMask: 0 | 1 | 2 | 3 = 0;
    for (const { road, atStart } of hull.endpoints) {
      const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
      const a = atStart ? pts[0] : pts[pts.length - 2];
      const b = atStart ? pts[1] : pts[pts.length - 1];
      if (!a || !b) continue;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const epAxis: 0 | 1 | 2 =
        Math.hypot(dx, dz) > 1e-6 ? (Math.abs(dz) >= Math.abs(dx) ? 1 : 2) : 0;
      axisMask = (axisMask | epAxis) as 0 | 1 | 2 | 3;
      hullEndpoints.push({
        roadId: road.localId,
        ax: a[0],
        az: a[1],
        bx: b[0],
        bz: b[1],
        axis: epAxis,
      });
    }
    const strips = grid
      .queryBounds(hull.bounds.minX, hull.bounds.minZ, hull.bounds.maxX, hull.bounds.maxZ)
      .filter(
        (entry) =>
          entry.signalPieces &&
          entry.elevationLayer === hull.dominantRoad.elevationLayer &&
          boundsOverlap2d(entry.bounds, hull.bounds),
      );
    let pieces: SignalHullPiece[] = convexSurfacePieces(hull.polygon).map((vertices) => ({
      vertices: cleanConvexPolygon(vertices),
      covers: [],
    }));
    for (const strip of strips) {
      for (const clipper of strip.signalPieces!) {
        const next: SignalHullPiece[] = [];
        for (const part of pieces) {
          const outside = subtractConvexPolygon(part.vertices, clipper, (vertices) => {
            // A different deck can fall outside the query's elevation band while the hull qualifies.
            if (strip.roadRenderY !== hull.renderY) {
              next.push({ vertices, covers: [...part.covers, strip] });
            }
          });
          for (const vertices of outside) next.push({ vertices, covers: part.covers });
        }
        pieces = next;
      }
      if (!pieces.length) break;
    }
    for (const part of pieces) {
      maxSignalVertices = Math.max(maxSignalVertices, part.vertices.length);
    }
    surfaceCapacity++;
    const hullConvexEdges = buildConvexPolyEdges(hull.polygon);
    grid.insert(
      hull.bounds.minX - 0.01,
      hull.bounds.minZ - 0.01,
      hull.bounds.maxX + 0.01,
      hull.bounds.maxZ + 0.01,
      {
        hullEndpoints,
        hullPieces: pieces,
        ...(hullConvexEdges ? { convexEdges: hullConvexEdges } : {}),
        poly: hull.polygon,
        bounds: hull.bounds,
        elevationLayer: hull.dominantRoad.elevationLayer,
        roadRenderY: hull.renderY,
        renderY: hull.renderY,
        isCarriageway: true,
        carriagewayAxis: axisMask,
      },
    );
    recordDeckBox(
      deckBuckets,
      hull.dominantRoad.elevationLayer,
      hull.renderY,
      hull.renderY,
      hull.renderY,
      hull.renderY + ROAD_AGENT_LIFT_METRES,
      hull.renderY + ROAD_AGENT_LIFT_METRES,
      hull.bounds.minX - 0.01,
      hull.bounds.minZ - 0.01,
      hull.bounds.maxX + 0.01,
      hull.bounds.maxZ + 0.01,
      false,
      hull.dominantRoad.localId,
    );
  }
  const index: RoadSurfaceIndex = Object.freeze({});
  groundByIndex.set(index, groundProfile(world));
  roadSurfaceIndexGrids.set(index, grid);
  roadSurfaceIndexDeckBoxes.set(index, [...deckBuckets.values()]);
  signalQueryStorage.set(index, {
    entries: new Array<IndexedRoadSurface>(surfaceCapacity),
    used: 0,
    box: [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ],
    intersectionArea: createConvexIntersectionAreaSampler(4, maxSignalVertices),
  });
  return index;
}

type RoadSurfaceFilterMode = "any" | "carriageway" | "bridgeSidewalk";

function roadSurfaceEntryMatchesMeta(
  entry: IndexedRoadSurface,
  expectedRoadY: number | undefined,
  expectedLayer: number | undefined,
  surfaceMode: RoadSurfaceFilterMode,
  includeEstimatedSidewalks = true,
): boolean {
  if (surfaceMode === "carriageway" && !entry.isCarriageway) return false;
  if (surfaceMode === "bridgeSidewalk" && entry.isCarriageway) return false;
  if (
    !entry.isCarriageway &&
    !includeEstimatedSidewalks &&
    entry.sidewalkOrigin === "estimated_procedural"
  ) {
    return false;
  }
  return matchesRoadDeck(entry.roadRenderY, entry.elevationLayer, expectedRoadY, expectedLayer);
}

export function matchesRoadDeck(
  roadY: number,
  layer: number,
  expectedRoadY: number | undefined,
  expectedLayer: number | undefined,
): boolean {
  if (expectedLayer !== undefined && layer !== expectedLayer) return false;
  if (
    expectedRoadY !== undefined &&
    Math.abs(roadY - expectedRoadY) > SAME_ELEVATION_TOLERANCE_METRES
  ) {
    return false;
  }
  return true;
}

const SUPPORT_POINT_BOUNDARY_METRES = 1e-11;

function supportPointInFace(x: number, z: number, f: SidewalkFace): boolean {
  const b = f.bounds;
  if (x < b.minX - EPSILON || x > b.maxX + EPSILON || z < b.minZ - EPSILON || z > b.maxZ + EPSILON)
    return false;
  const c0 = f.e0dx * (z - f.e0z) - f.e0dz * (x - f.e0x);
  if (Math.abs(c0) <= f.e0tol) return supportPointInPolygon(x, z, f.poly, b);
  const c1 = f.e1dx * (z - f.e1z) - f.e1dz * (x - f.e1x);
  if (Math.abs(c1) <= f.e1tol) return supportPointInPolygon(x, z, f.poly, b);
  const c2 = f.e2dx * (z - f.e2z) - f.e2dz * (x - f.e2x);
  if (Math.abs(c2) <= f.e2tol) return supportPointInPolygon(x, z, f.poly, b);
  return c0 >= 0 && c1 >= 0 && c2 >= 0;
}

function supportPointInConvexPoly(
  x: number,
  z: number,
  ce: ConvexPolyEdges,
  poly: PolygonGeometry,
  bounds: ReturnType<typeof surfaceBounds>,
): boolean {
  if (
    x < bounds.minX - EPSILON ||
    x > bounds.maxX + EPSILON ||
    z < bounds.minZ - EPSILON ||
    z > bounds.maxZ + EPSILON
  )
    return false;
  const c0 = ce.e0dx * (z - ce.e0z) - ce.e0dz * (x - ce.e0x);
  if (Math.abs(c0) <= ce.e0tol) return supportPointInPolygon(x, z, poly, bounds);
  const c1 = ce.e1dx * (z - ce.e1z) - ce.e1dz * (x - ce.e1x);
  if (Math.abs(c1) <= ce.e1tol) return supportPointInPolygon(x, z, poly, bounds);
  const c2 = ce.e2dx * (z - ce.e2z) - ce.e2dz * (x - ce.e2x);
  if (Math.abs(c2) <= ce.e2tol) return supportPointInPolygon(x, z, poly, bounds);
  if (ce.count === 3) return c0 >= 0 && c1 >= 0 && c2 >= 0;
  const c3 = ce.e3dx * (z - ce.e3z) - ce.e3dz * (x - ce.e3x);
  if (Math.abs(c3) <= ce.e3tol) return supportPointInPolygon(x, z, poly, bounds);
  return c0 >= 0 && c1 >= 0 && c2 >= 0 && c3 >= 0;
}

function supportPointInPolygon(
  x: number,
  z: number,
  poly: PolygonGeometry,
  bounds: ReturnType<typeof surfaceBounds>,
): boolean {
  if (
    x < bounds.minX - EPSILON ||
    x > bounds.maxX + EPSILON ||
    z < bounds.minZ - EPSILON ||
    z > bounds.maxZ + EPSILON
  )
    return false;
  return pointInPolygonXZ(x, z, poly, SUPPORT_POINT_BOUNDARY_METRES);
}

function roadSurfaceMatchesEntry(
  entry: IndexedRoadSurface,
  x: number,
  z: number,
  expectedRoadY: number | undefined,
  expectedLayer: number | undefined,
  surfaceMode: RoadSurfaceFilterMode,
  includeEstimatedSidewalks = true,
): boolean {
  if (
    !roadSurfaceEntryMatchesMeta(
      entry,
      expectedRoadY,
      expectedLayer,
      surfaceMode,
      includeEstimatedSidewalks,
    )
  ) {
    return false;
  }
  return entry.convexEdges
    ? supportPointInConvexPoly(x, z, entry.convexEdges, entry.poly, entry.bounds)
    : supportPointInPolygon(x, z, entry.poly, entry.bounds);
}

function accumulateCarriagewayMask(
  mask: number,
  entry: IndexedRoadSurface,
  resolveRoadAxis?: RoadSignalAxisResolver,
  queryX?: number,
  queryZ?: number,
): number {
  if (entry.hullEndpoints !== undefined && resolveRoadAxis) {
    if (entry.hullEndpoints.length === 0) {
      return mask | (entry.carriagewayAxis === 0 ? 4 : entry.carriagewayAxis);
    }
    for (let i = 0; i < entry.hullEndpoints.length; i++) {
      const ep = entry.hullEndpoints[i]!;
      const resolved = resolveRoadAxis(ep.roadId, ep.ax, ep.az, ep.bx, ep.bz, queryX, queryZ);
      if (resolved === 0) continue;
      const axis = resolved ?? ep.axis;
      mask |= axis === 1 || axis === 2 || axis === 3 ? axis : 4;
    }
    return mask;
  }
  const resolved =
    entry.roadId !== undefined && resolveRoadAxis
      ? resolveRoadAxis(
          entry.roadId,
          entry.segAx,
          entry.segAz,
          entry.segBx,
          entry.segBz,
          queryX,
          queryZ,
        )
      : null;
  if (resolved === 0) return mask;
  const axis = resolved ?? entry.carriagewayAxis;
  if (axis === 1 || axis === 2 || axis === 3) return mask | axis;
  return mask | 4;
}

export function sampleRoadCarriagewayAxes(
  index: RoadSurfaceIndex,
  x: number,
  z: number,
  expectedRoadY?: number,
  expectedLayer?: number,
  resolveRoadAxis?: RoadSignalAxisResolver,
): number {
  const grid = roadSurfaceIndexGrids.get(index);
  if (!grid) return 0;
  let stripMask = 0;
  let hullMask = 0;
  for (const entry of grid.queryXZ(x, z)) {
    if (!roadSurfaceMatchesEntry(entry, x, z, expectedRoadY, expectedLayer, "carriageway"))
      continue;
    if (entry.roadId !== undefined) {
      stripMask = accumulateCarriagewayMask(stripMask, entry, resolveRoadAxis, x, z);
    } else {
      hullMask = accumulateCarriagewayMask(hullMask, entry, resolveRoadAxis, x, z);
    }
  }
  return stripMask !== 0 ? stripMask : hullMask;
}

function signalPieceBoundary(
  piece: Position2[] | SignalHullPiece,
  expectedRoadY: number | undefined,
  expectedLayer: number | undefined,
): Position2[] | null {
  if (Array.isArray(piece)) return piece;
  for (let i = 0; i < piece.covers.length; i++) {
    if (roadSurfaceEntryMatchesMeta(piece.covers[i]!, expectedRoadY, expectedLayer, "carriageway"))
      return null;
  }
  return piece.vertices;
}

export function sampleRoadCarriagewayAxesForBox(
  index: RoadSurfaceIndex,
  cx: number,
  cz: number,
  angle: number,
  halfLength: number,
  halfWidth: number,
  expectedRoadY?: number,
  expectedLayer?: number,
  resolveRoadAxis?: RoadSignalAxisResolver,
): number {
  if (halfLength <= 0 || halfWidth <= 0) {
    return sampleRoadCarriagewayAxes(index, cx, cz, expectedRoadY, expectedLayer, resolveRoadAxis);
  }
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const fx = c * halfLength;
  const fz = s * halfLength;
  const sx = -s * halfWidth;
  const sz = c * halfWidth;
  const grid = roadSurfaceIndexGrids.get(index);
  if (!grid) return 0;
  const radiusX = Math.abs(fx) + Math.abs(sx),
    radiusZ = Math.abs(fz) + Math.abs(sz);
  const minX = cx - radiusX;
  const minZ = cz - radiusZ;
  const maxX = cx + radiusX;
  const maxZ = cz + radiusZ;
  const storage = signalQueryStorage.get(index)!;
  const start = storage.used;
  const end = grid.querySurfaceBoundsInto(minX, minZ, maxX, maxZ, storage.entries, start);
  storage.used = end;
  let mask = 0;
  try {
    for (let pass = 0; pass < 2; pass++) {
      for (let i = start; i < end; i++) {
        const entry = storage.entries[i]!;
        const pieces = pass === 0 ? entry.signalPieces : entry.hullPieces;
        const bounds = entry.bounds;
        if (
          !pieces ||
          bounds.maxX < minX ||
          bounds.minX > maxX ||
          bounds.maxZ < minZ ||
          bounds.minZ > maxZ ||
          !roadSurfaceEntryMatchesMeta(entry, expectedRoadY, expectedLayer, "carriageway")
        )
          continue;
        const next = accumulateCarriagewayMask(mask, entry, resolveRoadAxis, cx, cz);
        if (next === mask) continue;
        // Nested resolver calls finish before the shared box and clipping buffers become live.
        const box = storage.box;
        box[0][0] = cx + fx - sx;
        box[0][1] = cz + fz - sz;
        box[1][0] = cx + fx + sx;
        box[1][1] = cz + fz + sz;
        box[2][0] = cx - fx + sx;
        box[2][1] = cz - fz + sz;
        box[3][0] = cx - fx - sx;
        box[3][1] = cz - fz - sz;
        let area = 0;
        for (let j = 0; j < pieces.length; j++) {
          const boundary = signalPieceBoundary(pieces[j]!, expectedRoadY, expectedLayer);
          if (!boundary) continue;
          area += storage.intersectionArea(box, boundary);
          if (area > 1e-4) {
            mask = next;
            break;
          }
        }
      }
    }
    return mask;
  } finally {
    storage.used = start;
  }
}

function sampleRoadSurfaceByFilter(
  index: RoadSurfaceIndex,
  x: number,
  z: number,
  expectedRoadY: number | undefined,
  expectedLayer: number | undefined,
  surfaceMode: RoadSurfaceFilterMode,
  includeEstimatedSidewalks = true,
): IndexedRoadSurface | null {
  const grid = roadSurfaceIndexGrids.get(index);
  if (!grid) return null;
  const entries = grid.queryXZ(x, z);
  const eLen = entries.length;
  if (eLen === 0) return null;
  let best: IndexedRoadSurface | null = null;
  let closest = Infinity;
  let maxMatchedDy = -1;
  for (let i = 0; i < eLen; i += 1) {
    const entry = entries[i]!;
    const dy = expectedRoadY === undefined ? 0 : Math.abs(entry.roadRenderY - expectedRoadY);
    if (dy > closest + ELEVATION_TIE_EPSILON_METRES) continue;
    if (
      best !== null &&
      closest === 0 &&
      (entry.renderY < best.renderY ||
        (entry.renderY === best.renderY && (!entry.isCarriageway || best.isCarriageway)))
    ) {
      continue;
    }
    if (
      !roadSurfaceMatchesEntry(
        entry,
        x,
        z,
        expectedRoadY,
        expectedLayer,
        surfaceMode,
        includeEstimatedSidewalks,
      )
    )
      continue;
    if (dy < closest) closest = dy;
    if (dy > maxMatchedDy) maxMatchedDy = dy;
    if (
      best === null ||
      entry.renderY > best.renderY ||
      (entry.renderY === best.renderY && entry.isCarriageway && !best.isCarriageway)
    ) {
      best = entry;
    }
  }
  if (closest === Infinity || maxMatchedDy <= closest + ELEVATION_TIE_EPSILON_METRES) {
    return best;
  }
  best = null;
  const maxAllowedDy = closest + ELEVATION_TIE_EPSILON_METRES;
  for (let i = 0; i < eLen; i += 1) {
    const entry = entries[i]!;
    const dy = expectedRoadY === undefined ? 0 : Math.abs(entry.roadRenderY - expectedRoadY);
    if (dy > maxAllowedDy) continue;
    if (
      !roadSurfaceMatchesEntry(
        entry,
        x,
        z,
        expectedRoadY,
        expectedLayer,
        surfaceMode,
        includeEstimatedSidewalks,
      )
    )
      continue;
    if (
      best === null ||
      entry.renderY > best.renderY ||
      (entry.renderY === best.renderY && entry.isCarriageway && !best.isCarriageway)
    ) {
      best = entry;
    }
  }
  return best;
}

export function sampleRoadSurfaceElevation(
  index: RoadSurfaceIndex,
  x: number,
  z: number,
  expectedRoadY?: number,
  expectedLayer?: number,
  carriagewayOnly = false,
  includeEstimatedSidewalks = true,
): number | null {
  return (
    sampleRoadSurfaceByFilter(
      index,
      x,
      z,
      expectedRoadY,
      expectedLayer,
      carriagewayOnly ? "carriageway" : "any",
      includeEstimatedSidewalks,
    )?.renderY ?? null
  );
}

export function sampleBridgeSidewalkElevation(
  index: RoadSurfaceIndex,
  x: number,
  z: number,
  expectedRoadY?: number,
  expectedLayer?: number,
  includeEstimatedSidewalks = true,
): number | null {
  return (
    sampleRoadSurfaceByFilter(
      index,
      x,
      z,
      expectedRoadY,
      expectedLayer,
      "bridgeSidewalk",
      includeEstimatedSidewalks,
    )?.renderY ?? null
  );
}

export interface WalkerSupportSurface {
  kind: "sidewalk" | "bridgeSidewalk" | "carriageway";
  // Road deck the surface belongs to and the top a walker stands on.
  deckY: number;
  surfaceY: number;
  agentY: number;
  slopeX: number;
  slopeZ: number;
}

export interface WalkerSupportElevationOut {
  deckY: number;
  agentY: number;
}

export function sampleWalkerSupportElevation(
  sidewalkIndex: RaisedSidewalkElevationIndex | null,
  roadSurfaceIndex: RoadSurfaceIndex | null,
  x: number,
  z: number,
  expectedRoadY: number,
  expectedLayer: number,
  includeEstimatedSidewalks: boolean,
  out: WalkerSupportElevationOut,
): boolean {
  const face = sidewalkIndex
    ? sampleRaisedSidewalkFace(
        sidewalkIndex,
        x,
        z,
        expectedRoadY,
        expectedLayer,
        includeEstimatedSidewalks,
      )
    : null;
  if (face) {
    out.deckY = face.roadRenderY;
    out.agentY = faceHeight(face, x, z);
    return true;
  }
  if (!roadSurfaceIndex) return false;
  const entry = sampleRoadSurfaceByFilter(
    roadSurfaceIndex,
    x,
    z,
    expectedRoadY,
    expectedLayer,
    "any",
    includeEstimatedSidewalks,
  );
  if (!entry) return false;
  out.deckY = entry.roadRenderY;
  out.agentY = entry.renderY + ROAD_AGENT_LIFT_METRES;
  return true;
}

// Single source of truth for the surface a walker stands on: runtime placement and elevated
// support validation both resolve through it, so validation cannot accept a seam runtime snaps across.
export function sampleWalkerSupportSurface(
  sidewalkIndex: RaisedSidewalkElevationIndex | null,
  roadSurfaceIndex: RoadSurfaceIndex | null,
  x: number,
  z: number,
  expectedRoadY: number,
  expectedLayer: number,
  includeEstimatedSidewalks = true,
  out?: WalkerSupportSurface,
): WalkerSupportSurface | null {
  const face = sidewalkIndex
    ? sampleRaisedSidewalkFace(
        sidewalkIndex,
        x,
        z,
        expectedRoadY,
        expectedLayer,
        includeEstimatedSidewalks,
      )
    : null;
  if (face) {
    const y = faceHeight(face, x, z);
    if (out) {
      out.kind = "sidewalk";
      out.deckY = face.roadRenderY;
      out.surfaceY = y;
      out.agentY = y;
      out.slopeX = face.slopeX;
      out.slopeZ = face.slopeZ;
      return out;
    }
    return {
      kind: "sidewalk",
      deckY: face.roadRenderY,
      surfaceY: y,
      agentY: y,
      slopeX: face.slopeX,
      slopeZ: face.slopeZ,
    };
  }
  if (!roadSurfaceIndex) return null;
  const entry = sampleRoadSurfaceByFilter(
    roadSurfaceIndex,
    x,
    z,
    expectedRoadY,
    expectedLayer,
    "any",
    includeEstimatedSidewalks,
  );
  if (!entry) return null;
  const kind = entry.isCarriageway ? "carriageway" : "bridgeSidewalk";
  const agentY = entry.renderY + ROAD_AGENT_LIFT_METRES;
  if (out) {
    out.kind = kind;
    out.deckY = entry.roadRenderY;
    out.surfaceY = entry.renderY;
    out.agentY = agentY;
    out.slopeX = 0;
    out.slopeZ = 0;
    return out;
  }
  return {
    kind,
    deckY: entry.roadRenderY,
    surfaceY: entry.renderY,
    agentY,
    slopeX: 0,
    slopeZ: 0,
  };
}

export function segmentIntervalsInPolygon(
  a: Position2,
  b: Position2,
  poly: PolygonGeometry,
): Array<[number, number]> {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const segLenSq = dx * dx + dz * dz;
  if (segLenSq <= 1e-12) return [];
  const segLen = Math.sqrt(segLenSq);
  const ts: number[] = [0, 1];
  for (const ring of poly.coordinates) {
    for (const [c, d] of ringEdges(ring)) {
      const rx = d[0] - c[0];
      const rz = d[1] - c[1];
      const den = dx * rz - dz * rx;
      const qpx = c[0] - a[0];
      const qpz = c[1] - a[1];
      if (Math.abs(den) <= 1e-12) {
        if (Math.abs(qpx * dz - qpz * dx) <= 1e-8 * segLen) {
          const t0 = ((c[0] - a[0]) * dx + (c[1] - a[1]) * dz) / segLenSq;
          const t1 = ((d[0] - a[0]) * dx + (d[1] - a[1]) * dz) / segLenSq;
          if (t0 > 1e-9 && t0 < 1 - 1e-9) ts.push(t0);
          if (t1 > 1e-9 && t1 < 1 - 1e-9) ts.push(t1);
        }
        continue;
      }
      const t = (qpx * rz - qpz * rx) / den;
      const u = (qpx * dz - qpz * dx) / den;
      if (t > 1e-9 && t < 1 - 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) {
        ts.push(Math.max(0, Math.min(1, t)));
      }
    }
  }
  ts.sort((p, q) => p - q);
  const uniq: number[] = [];
  for (const t of ts) {
    if (uniq.length === 0 || t - uniq[uniq.length - 1]! > 1e-9) uniq.push(t);
  }
  const covered: Array<[number, number]> = [];
  for (let i = 0; i < uniq.length - 1; i += 1) {
    const t0 = uniq[i]!;
    const t1 = uniq[i + 1]!;
    const tMid = (t0 + t1) * 0.5;
    if (pointInPolygon([a[0] + dx * tMid, a[1] + dz * tMid], poly)) {
      const prev = covered[covered.length - 1];
      if (prev && t0 - prev[1] <= 1e-9) prev[1] = t1;
      else covered.push([t0, t1]);
    }
  }
  return covered;
}

type ElevatedSupportMode = boolean | "carriageway";

type SupportBounds = ReturnType<typeof surfaceBounds>;
interface SupportCandidate {
  poly: PolygonGeometry;
  bounds: SupportBounds;
  face?: SidewalkFace;
  carries: boolean;
  minY: number;
  maxY: number;
}

interface SupportDeck {
  y: number;
  layer: number;
}

function supportBounds(domain: readonly Position2[], pad = EPSILON): SupportBounds {
  let minX = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxZ = -Infinity;
  for (const [x, z] of domain) {
    minX = Math.min(minX, x);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxZ = Math.max(maxZ, z);
  }
  return { minX: minX - pad, minZ: minZ - pad, maxX: maxX + pad, maxZ: maxZ + pad };
}

function collectSupportCandidates(
  sw: RaisedSidewalkElevationIndex | null,
  rs: RoadSurfaceIndex,
  bounds: SupportBounds,
  deck: SupportDeck,
  support: ElevatedSupportMode,
  estimated: boolean,
): SupportCandidate[] {
  const { minX, minZ, maxX, maxZ } = bounds;
  const result: SupportCandidate[] = [];
  if (sw && support !== "carriageway") {
    for (const q of raisedSidewalkIndexGrids.get(sw)?.queryBounds(minX, minZ, maxX, maxZ) ?? []) {
      if (
        (!estimated && q.origin === "estimated_procedural") ||
        !matchesRoadDeck(q.roadRenderY, q.elevationLayer, deck.y, deck.layer)
      )
        continue;
      for (const face of q.faces) {
        if (!boundsOverlap2d(bounds, face.bounds)) continue;
        // A ramp can extend well beyond the sweep. Only its local height range constrains this step.
        const minX = Math.max(bounds.minX, face.bounds.minX - EPSILON);
        const maxX = Math.min(bounds.maxX, face.bounds.maxX + EPSILON);
        const minZ = Math.max(bounds.minZ, face.bounds.minZ - EPSILON);
        const maxZ = Math.min(bounds.maxZ, face.bounds.maxZ + EPSILON);
        const lower = faceHeight(
          face,
          face.slopeX >= 0 ? minX : maxX,
          face.slopeZ >= 0 ? minZ : maxZ,
        );
        const upper = faceHeight(
          face,
          face.slopeX >= 0 ? maxX : minX,
          face.slopeZ >= 0 ? maxZ : minZ,
        );
        result.push({
          poly: face.poly,
          bounds: { minX, minZ, maxX, maxZ },
          carries: true,
          minY: Math.max(face.minY, lower),
          maxY: Math.min(face.maxY, upper),
          face,
        });
      }
    }
  }
  for (const entry of roadSurfaceIndexGrids.get(rs)?.queryBounds(minX, minZ, maxX, maxZ) ?? []) {
    if (
      !boundsOverlap2d(bounds, entry.bounds) ||
      !roadSurfaceEntryMatchesMeta(
        entry,
        deck.y,
        deck.layer,
        support === "carriageway" ? "carriageway" : "any",
        estimated,
      )
    )
      continue;
    const y = entry.renderY + ROAD_AGENT_LIFT_METRES;
    result.push({
      poly: entry.poly,
      bounds: entry.bounds,
      carries: support !== false || !entry.isCarriageway,
      minY: y,
      maxY: y,
    });
  }
  return result;
}

function onCandidate(c: SupportCandidate, pt: Position2): boolean {
  return c.face
    ? supportPointInFace(pt[0], pt[1], c.face)
    : supportPointInPolygon(pt[0], pt[1], c.poly, c.bounds);
}

function supportCandidateContains(c: SupportCandidate, pt: Position2): boolean {
  return c.carries && onCandidate(c, pt);
}

function candidateHeight(candidate: SupportCandidate, x: number, z: number): number {
  return candidate.face ? faceHeight(candidate.face, x, z) : candidate.minY;
}

function surfacesWithinStep(
  a: SupportCandidate,
  b: SupportCandidate,
  bounds: SupportBounds,
  maxStep: number,
): boolean {
  if (a.maxY - b.minY <= maxStep && b.maxY - a.minY <= maxStep) return true;
  const minX = Math.max(bounds.minX, a.bounds.minX - EPSILON, b.bounds.minX - EPSILON);
  const minZ = Math.max(bounds.minZ, a.bounds.minZ - EPSILON, b.bounds.minZ - EPSILON);
  const maxX = Math.min(bounds.maxX, a.bounds.maxX + EPSILON, b.bounds.maxX + EPSILON);
  const maxZ = Math.min(bounds.maxZ, a.bounds.maxZ + EPSILON, b.bounds.maxZ + EPSILON);
  if (minX > maxX || minZ > maxZ) return true;

  // The difference of two planes has its extrema at opposite corners of the overlap box.
  const risingX = (a.face?.slopeX ?? 0) >= (b.face?.slopeX ?? 0);
  const risingZ = (a.face?.slopeZ ?? 0) >= (b.face?.slopeZ ?? 0);
  const difference = (x: number, z: number) => candidateHeight(a, x, z) - candidateHeight(b, x, z);
  return (
    difference(risingX ? minX : maxX, risingZ ? minZ : maxZ) >= -maxStep &&
    difference(risingX ? maxX : minX, risingZ ? maxZ : minZ) <= maxStep
  );
}

function cellCenter(cell: Position2[]): Position2 {
  const center: Position2 = [0, 0];
  for (const p of cell) {
    center[0] += p[0] / cell.length;
    center[1] += p[1] / cell.length;
  }
  return center;
}

function convexCandidateContains(c: SupportCandidate, domain: readonly Position2[]): boolean {
  if (!domain.every((pt) => supportCandidateContains(c, pt))) return false;
  if (c.face) return true;
  const ring = c.poly.coordinates[0]!;
  if (c.poly.coordinates.length !== 1) return false;
  let sign = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i]!,
      b = ring[i + 1]!,
      d = ring[(i + 2) % (ring.length - 1)]!;
    const cross = (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]);
    if (cross !== 0 && sign && Math.sign(cross) !== sign) return false;
    if (cross !== 0) sign = Math.sign(cross);
  }
  return true;
}

function surfaceBoundaryCuts(
  bounds: SupportBounds,
  surfaces: readonly { poly: PolygonGeometry }[],
): PlanarCut[] {
  const cuts: PlanarCut[] = [];
  for (const { poly } of surfaces) {
    for (const ring of poly.coordinates) {
      for (const [p, q] of ringEdges(ring)) {
        if (
          Math.max(p[0], q[0]) < bounds.minX ||
          Math.min(p[0], q[0]) > bounds.maxX ||
          Math.max(p[1], q[1]) < bounds.minZ ||
          Math.min(p[1], q[1]) > bounds.maxZ
        )
          continue;
        const dx = q[0] - p[0];
        const dz = q[1] - p[1];
        const len = Math.hypot(dx, dz);
        if (len) cuts.push(([x, z]) => ((z - p[1]) * dx - (x - p[0]) * dz) / len);
      }
    }
  }
  return cuts;
}

function addSupportHeightCuts(cuts: PlanarCut[], candidates: readonly SupportCandidate[]) {
  for (let i = 0; i < candidates.length; i++) {
    const a = candidates[i]!.face;
    if (!a) continue;
    for (let j = i + 1; j < candidates.length; j++) {
      const b = candidates[j]!.face;
      if (!b || !boundsOverlap2d(a.bounds, b.bounds) || a.minY > b.maxY || b.minY > a.maxY)
        continue;
      const norm = Math.hypot(a.slopeX - b.slopeX, a.slopeZ - b.slopeZ);
      if (norm) cuts.push(([x, z]) => (faceHeight(a, x, z) - faceHeight(b, x, z)) / norm);
    }
  }
}
// On each cell the set of covering faces and their height ordering are fixed.
// The runtime winner is affine there, so its limiting heights are attained at the vertices.
// Edges and single points are cells too: their winner need not match either open side.
function supportedDomain(
  sw: RaisedSidewalkElevationIndex | null,
  rs: RoadSurfaceIndex,
  domain: Position2[],
  decks: readonly SupportDeck[],
  support: ElevatedSupportMode,
  estimated: boolean,
  allowGround = false,
): boolean {
  const bounds = supportBounds(domain);
  const groups = decks.map((deck) =>
    collectSupportCandidates(sw, rs, bounds, deck, support, estimated),
  );
  const needsCover = decks.map((d) => !allowGround || isRaisedRoadDeck(d.layer, d.y));
  if (groups.some((group, i) => needsCover[i] && !group.some((c) => c.carries))) return false;
  const firstGroup = groups[0]!;
  const commonCoverage = groups.every(
    (group) =>
      group === firstGroup ||
      (group.length === firstGroup.length && group.every((c, i) => c.poly === firstGroup[i]!.poly)),
  );
  const candidates = commonCoverage ? firstGroup : groups.flat();
  const groundAgentY = groundSurfaceElevation(rs) + ROAD_AGENT_LIFT_METRES;
  const maxStep = MAX_SUPPORT_SURFACE_STEP_METRES + 1e-10;
  let minY = Infinity,
    maxY = -Infinity;
  for (const c of candidates) {
    minY = Math.min(minY, c.minY);
    maxY = Math.max(maxY, c.maxY);
  }
  for (let i = 0; i < decks.length; i++) {
    if (needsCover[i]) continue;
    const ground = support === "carriageway" ? decks[i]!.y + ROAD_AGENT_LIFT_METRES : groundAgentY;
    minY = Math.min(minY, ground);
    maxY = Math.max(maxY, ground);
  }
  const withinStep = maxY - minY <= maxStep;
  if (
    withinStep &&
    groups.every((g, i) => !needsCover[i] || g.some((c) => convexCandidateContains(c, domain)))
  )
    return true;
  for (let i = 0; i < groups.length; i++) {
    if (
      needsCover[i] &&
      domain.some((p) => !groups[i]!.some((c) => supportCandidateContains(c, p)))
    )
      return false;
  }
  const cuts = surfaceBoundaryCuts(bounds, candidates);
  // With identical coverage at each deck, only an exposed edge can meet bare ground.
  if (
    support !== "carriageway" &&
    !needsCover.some(Boolean) &&
    commonCoverage &&
    candidates.every((a, i) =>
      candidates.every((b, j) => j <= i || surfacesWithinStep(a, b, bounds, maxStep)),
    )
  ) {
    const safeGround = partitionConvexDomain(domain, cuts).every((cell) => {
      const center = cellCenter(cell);
      if (candidates.some((c) => onCandidate(c, center))) return true;
      return cell.every((p) =>
        candidates.every((c) => {
          return (
            !onCandidate(c, p) || Math.abs(candidateHeight(c, p[0], p[1]) - groundAgentY) <= maxStep
          );
        }),
      );
    });
    if (safeGround) return true;
  }
  if (!withinStep) addSupportHeightCuts(cuts, candidates);
  const ranges = new Map<Position2, { minY: number; maxY: number }>();
  const accept = (pt: Position2, vertices: Position2[]): boolean => {
    const [x, z] = pt;
    for (let i = 0; i < decks.length; i++) {
      if (needsCover[i] && !groups[i]!.some((c) => supportCandidateContains(c, pt))) return false;
      if (withinStep) continue;
      const d = decks[i]!;
      const placed =
        support === "carriageway"
          ? null
          : sampleWalkerSupportSurface(sw, rs, x, z, d.y, d.layer, estimated);
      const roadY =
        support === "carriageway" ? sampleRoadSurfaceElevation(rs, x, z, d.y, d.layer, true) : null;
      const y =
        placed?.agentY ??
        (roadY !== null
          ? roadY + ROAD_AGENT_LIFT_METRES
          : support === "carriageway" && !needsCover[i]
            ? d.y + ROAD_AGENT_LIFT_METRES
            : null);
      if (y === null && needsCover[i]) return false;
      for (const v of vertices) {
        let range = ranges.get(v);
        if (!range) {
          range = { minY: Infinity, maxY: -Infinity };
          ranges.set(v, range);
        }
        const limit =
          (y ?? groundAgentY) +
          (placed?.slopeX ?? 0) * (v[0] - x) +
          (placed?.slopeZ ?? 0) * (v[1] - z);
        range.minY = Math.min(range.minY, limit);
        range.maxY = Math.max(range.maxY, limit);
        if (range.maxY - range.minY > maxStep) return false;
      }
    }
    return true;
  };
  const seen = new Set<Position2>();
  for (const cell of partitionConvexDomain(domain, cuts)) {
    if (!accept(cellCenter(cell), cell)) return false;
    for (let i = 0; i < cell.length; i++) {
      const p = cell[i]!,
        q = cell[(i + 1) % cell.length]!;
      if (!seen.has(p)) {
        if (!accept(p, [p])) return false;
        seen.add(p);
      }
      if (cell.length > 2 && !accept(lerp2(p, q, 0.5), [p, q])) return false;
    }
  }
  return true;
}

export function isElevatedSegmentContinuouslySupported(
  sidewalkIndex: RaisedSidewalkElevationIndex | null,
  roadSurfaceIndex: RoadSurfaceIndex,
  a: Position2,
  b: Position2,
  expectedRoadY: number,
  expectedLayer: number,
  support: ElevatedSupportMode,
  includeEstimatedSidewalks = true,
): boolean {
  return supportedDomain(
    sidewalkIndex,
    roadSurfaceIndex,
    a[0] === b[0] && a[1] === b[1] ? [a] : [a, b],
    [{ y: expectedRoadY, layer: expectedLayer }],
    support,
    includeEstimatedSidewalks,
  );
}

function convexSupportDomain(points: Position2[]): Position2[] {
  const sorted = points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (pts: Position2[]) => {
    const hull: Position2[] = [];
    for (const p of pts) {
      const last = hull.at(-1);
      if (last && last[0] === p[0] && last[1] === p[1]) continue;
      while (hull.length >= 2) {
        const a = hull.at(-2)!,
          b = hull.at(-1)!;
        if ((b[0] - a[0]) * (p[1] - a[1]) > (b[1] - a[1]) * (p[0] - a[0])) break;
        hull.pop();
      }
      hull.push(p);
    }
    return hull;
  };
  const lower = half(sorted);
  if (lower.length === 1) return lower;
  return [...lower.slice(0, -1), ...half(sorted.reverse()).slice(0, -1)];
}

interface SupportPose {
  x: number;
  z: number;
  tx: number;
  tz: number;
}
function footprintCorners(p: SupportPose, hl: number, hw: number): Position2[] {
  return (hl ? [-hl, hl] : [0]).flatMap((l) =>
    (hw ? [-hw, hw] : [0]).map((w): Position2 => [
      p.x + p.tx * l - p.tz * w,
      p.z + p.tz * l + p.tx * w,
    ]),
  );
}

export function isElevatedFootprintStepSupported(
  sidewalkIndex: RaisedSidewalkElevationIndex | null,
  roadSurfaceIndex: RoadSurfaceIndex,
  ax: number,
  az: number,
  atx: number,
  atz: number,
  bx: number,
  bz: number,
  btx: number,
  btz: number,
  halfLength: number,
  halfWidth: number,
  expectedRoadY: number,
  expectedLayer: number,
  support: boolean | "carriageway",
  includeEstimatedSidewalks = true,
  allowGround = false,
): boolean {
  const hl = Math.max(0, halfLength - 1e-3);
  const hw = Math.max(0, halfWidth - 1e-3);
  const check = (points: Position2[]) =>
    supportedDomain(
      sidewalkIndex,
      roadSurfaceIndex,
      convexSupportDomain(points),
      [{ y: expectedRoadY, layer: expectedLayer }],
      support,
      includeEstimatedSidewalks,
      allowGround,
    );
  return checkFootprintSweep(ax, az, atx, atz, bx, bz, btx, btz, hl, hw, check);
}

function checkFootprintSweep(
  ax: number,
  az: number,
  atx: number,
  atz: number,
  bx: number,
  bz: number,
  btx: number,
  btz: number,
  hl: number,
  hw: number,
  check: (points: Position2[]) => boolean,
): boolean {
  const dx = bx - ax;
  const dz = bz - az;
  const headingChanged = Math.abs(atx - btx) > 1e-6 || Math.abs(atz - btz) > 1e-6;
  const checkRotatingSweep = (localCorners: readonly Position2[]): boolean => {
    const aAngle = Math.atan2(atz, atx);
    const bAngle = Math.atan2(btz, btx);
    const dAngle = Math.atan2(Math.sin(bAngle - aAngle), Math.cos(bAngle - aAngle));
    let maxRadius = 0;
    for (const [lx, lz] of localCorners) {
      maxRadius = Math.max(maxRadius, Math.hypot(lx, lz));
    }
    const maxStepAngle = maxRadius > 1e-6 ? Math.min(0.08, Math.sqrt(0.004 / maxRadius)) : 0.08;
    const steps = Math.max(1, Math.ceil(Math.abs(dAngle) / maxStepAngle));
    const halfAbsStep = (Math.abs(dAngle) / steps) * 0.5;
    const radialFactor = 1 - Math.cos(halfAbsStep);
    const tanFactor = Math.max(0, halfAbsStep - Math.sin(halfAbsStep));
    for (let k = 0; k < steps; k += 1) {
      const t0 = k / steps;
      const t1 = (k + 1) / steps;
      const ang0 = aAngle + dAngle * t0;
      const ang1 = aAngle + dAngle * t1;
      const angMid = (ang0 + ang1) * 0.5;
      const c0 = Math.cos(ang0);
      const s0 = Math.sin(ang0);
      const c1 = Math.cos(ang1);
      const s1 = Math.sin(ang1);
      const cMid = Math.cos(angMid);
      const sMid = Math.sin(angMid);
      const cx0 = ax + dx * t0;
      const cz0 = az + dz * t0;
      const cx1 = ax + dx * t1;
      const cz1 = az + dz * t1;
      const hullPts: Position2[] = [];
      for (const [lx, lz] of localCorners) {
        const p0x = cx0 + c0 * lx - s0 * lz;
        const p0z = cz0 + s0 * lx + c0 * lz;
        const p1x = cx1 + c1 * lx - s1 * lz;
        const p1z = cz1 + s1 * lx + c1 * lz;
        const vmx = cMid * lx - sMid * lz;
        const vmz = sMid * lx + cMid * lz;
        const rx = vmx * radialFactor;
        const rz = vmz * radialFactor;
        const tx = -vmz * tanFactor;
        const tz = vmx * tanFactor;
        hullPts.push(
          [p0x - tx, p0z - tz],
          [p0x + tx, p0z + tz],
          [p0x + rx - tx, p0z + rz - tz],
          [p0x + rx + tx, p0z + rz + tz],
          [p1x - tx, p1z - tz],
          [p1x + tx, p1z + tz],
          [p1x + rx - tx, p1z + rz - tz],
          [p1x + rx + tx, p1z + rz + tz],
        );
      }
      if (!check(hullPts)) return false;
    }
    return true;
  };
  if (!headingChanged || (!hl && !hw))
    return check([
      ...footprintCorners({ x: ax, z: az, tx: atx, tz: atz }, hl, hw),
      ...footprintCorners({ x: bx, z: bz, tx: btx, tz: btz }, hl, hw),
    ]);
  return checkRotatingSweep(footprintCorners({ x: 0, z: 0, tx: 1, tz: 0 }, hl, hw));
}

export function hasCrossingDeckInBounds(
  sw: RaisedSidewalkElevationIndex | null,
  rs: RoadSurfaceIndex | null,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  y0: number,
  layer0: number,
  y1: number,
  layer1: number,
  estimated: boolean,
): boolean {
  const rsBoxes = rs ? roadSurfaceIndexDeckBoxes.get(rs) : undefined;
  const swBoxes = sw ? raisedSidewalkIndexDeckBoxes.get(sw) : undefined;
  let minFootY = -Infinity;
  let maxFootY = Infinity;
  if (rs && y0 === y1 && layer0 === layer1) {
    const band = { minFootY: Infinity, maxFootY: -Infinity };
    if (!isRaisedRoadDeck(layer0, y0)) {
      const groundY = groundSurfaceElevation(rs) + ROAD_AGENT_LIFT_METRES;
      band.minFootY = groundY;
      band.maxFootY = groundY;
    }
    accumulateSupportFootBand(rsBoxes, y0, layer0, estimated, band);
    if (sw) accumulateSupportFootBand(swBoxes, y0, layer0, estimated, band);
    if (band.minFootY <= band.maxFootY) {
      minFootY = band.minFootY;
      maxFootY = band.maxFootY;
    }
  }
  if (
    rs &&
    deckBoxesHaveCrossing(
      rsBoxes,
      minX,
      minZ,
      maxX,
      maxZ,
      y0,
      layer0,
      y1,
      layer1,
      estimated,
      minFootY,
      maxFootY,
    )
  ) {
    return true;
  }
  if (
    sw &&
    deckBoxesHaveCrossing(
      swBoxes,
      minX,
      minZ,
      maxX,
      maxZ,
      y0,
      layer0,
      y1,
      layer1,
      estimated,
      minFootY,
      maxFootY,
    )
  ) {
    return true;
  }
  return false;
}

export function isWalkerLaneStepClear(
  sw: RaisedSidewalkElevationIndex | null,
  rs: RoadSurfaceIndex,
  a: SupportPose,
  b: SupportPose,
  halfLength: number,
  halfWidth: number,
  expectedRoadY: number,
  expectedLayer: number,
  estimated: boolean,
): boolean {
  const grid = roadSurfaceIndexGrids.get(rs);
  if (!grid) return true;
  const pad = Math.hypot(halfLength, halfWidth) + 0.01;
  const minX = Math.min(a.x, b.x) - pad;
  const minZ = Math.min(a.z, b.z) - pad;
  const maxX = Math.max(a.x, b.x) + pad;
  const maxZ = Math.max(a.z, b.z) + pad;
  const rsBoxes = roadSurfaceIndexDeckBoxes.get(rs);
  const swBoxes = sw !== null ? raisedSidewalkIndexDeckBoxes.get(sw) : undefined;
  const band = { minFootY: Infinity, maxFootY: -Infinity };
  if (!isRaisedRoadDeck(expectedLayer, expectedRoadY)) {
    const groundY = groundSurfaceElevation(rs) + ROAD_AGENT_LIFT_METRES;
    band.minFootY = groundY;
    band.maxFootY = groundY;
  }
  accumulateSupportFootBand(rsBoxes, expectedRoadY, expectedLayer, estimated, band);
  if (sw !== null) {
    accumulateSupportFootBand(swBoxes, expectedRoadY, expectedLayer, estimated, band);
  }
  const minFootY = band.minFootY <= band.maxFootY ? band.minFootY : -Infinity;
  const maxFootY = band.minFootY <= band.maxFootY ? band.maxFootY : Infinity;
  const rsHasCrossing = deckBoxesHaveCrossing(
    rsBoxes,
    minX,
    minZ,
    maxX,
    maxZ,
    expectedRoadY,
    expectedLayer,
    expectedRoadY,
    expectedLayer,
    estimated,
    minFootY,
    maxFootY,
  );
  const swHasCrossing =
    sw !== null &&
    deckBoxesHaveCrossing(
      swBoxes,
      minX,
      minZ,
      maxX,
      maxZ,
      expectedRoadY,
      expectedLayer,
      expectedRoadY,
      expectedLayer,
      estimated,
      minFootY,
      maxFootY,
    );
  if (!rsHasCrossing && !swHasCrossing) return true;
  const crossings: (IndexedRoadSurface | SidewalkFace)[] = [];
  if (rsHasCrossing) {
    const roadEntries = grid.querySurfaceBounds(minX, minZ, maxX, maxZ);
    for (let i = 0; i < roadEntries.length; i += 1) {
      const entry = roadEntries[i]!;
      if (
        !matchesRoadDeck(entry.roadRenderY, entry.elevationLayer, expectedRoadY, expectedLayer) &&
        roadSurfaceEntryMatchesMeta(entry, undefined, undefined, "any", estimated)
      ) {
        crossings.push(entry);
      }
    }
  }
  const sidewalkGrid = swHasCrossing ? raisedSidewalkIndexGrids.get(sw!) : undefined;
  if (sidewalkGrid) {
    const swQuads = sidewalkGrid.querySurfaceBounds(minX, minZ, maxX, maxZ);
    for (let i = 0; i < swQuads.length; i += 1) {
      const quad = swQuads[i]!;
      if (!estimated && quad.origin === "estimated_procedural") continue;
      if (matchesRoadDeck(quad.roadRenderY, quad.elevationLayer, expectedRoadY, expectedLayer))
        continue;
      crossings.push(...quad.faces);
    }
  }
  if (!crossings.length) return true;
  const deck = { y: expectedRoadY, layer: expectedLayer };
  const groundY = groundSurfaceElevation(rs) + ROAD_AGENT_LIFT_METRES;
  const headroom = SIDEWALK_PEDESTRIAN_HEADROOM_METRES;
  const clear = (points: Position2[]): boolean => {
    const domain = convexSupportDomain(points);
    const bounds = supportBounds(domain);
    const intersecting = crossings.filter((entry) => {
      if (!boundsOverlap2d(bounds, entry.bounds)) return false;
      const pieces = "signalPieces" in entry ? entry.signalPieces : undefined;
      return (pieces ?? convexSurfacePieces(entry.poly)).some(
        (piece) => convexIntersectionArea(domain, piece) > 0,
      );
    });
    if (!intersecting.length) return true;
    const supports = collectSupportCandidates(sw, rs, bounds, deck, false, estimated);
    const conflicts = intersecting.filter((crossing) => {
      const low = "renderY" in crossing ? crossing.renderY : crossing.minY;
      const high = "renderY" in crossing ? crossing.renderY : crossing.maxY;
      return (
        (!isRaisedRoadDeck(expectedLayer, expectedRoadY) &&
          high > groundY &&
          low < groundY + headroom) ||
        supports.some((surface) => high > surface.minY && low < surface.maxY + headroom)
      );
    });
    if (!conflicts.length) return true;
    const cuts = surfaceBoundaryCuts(bounds, [...supports, ...conflicts]);
    addSupportHeightCuts(cuts, supports);
    for (const cell of partitionConvexDomain(domain, cuts)) {
      const center = cellCenter(cell);
      for (const crossing of conflicts) {
        if (!supportPointInPolygon(center[0], center[1], crossing.poly, crossing.bounds)) continue;
        const surface = sampleWalkerSupportSurface(
          sw,
          rs,
          center[0],
          center[1],
          expectedRoadY,
          expectedLayer,
          estimated,
        );
        const y = surface?.agentY ?? groundY;
        let minGap = Infinity;
        let maxGap = -Infinity;
        for (const [x, z] of cell) {
          const footY =
            y + (surface?.slopeX ?? 0) * (x - center[0]) + (surface?.slopeZ ?? 0) * (z - center[1]);
          const crossingY = "renderY" in crossing ? crossing.renderY : faceHeight(crossing, x, z);
          const gap = crossingY - footY;
          minGap = Math.min(minGap, gap);
          maxGap = Math.max(maxGap, gap);
        }
        if (maxGap > 0 && minGap < headroom) return false;
      }
    }
    return true;
  };
  return checkFootprintSweep(
    a.x,
    a.z,
    a.tx,
    a.tz,
    b.x,
    b.z,
    b.tx,
    b.tz,
    halfLength,
    halfWidth,
    clear,
  );
}
// A changing expected deck can switch the runtime winner even where no surface edge is crossed.
// Split at every eligibility, tie and layer boundary; validate both limits and the exact handoff.
export function isInterpolatedFootprintSupported(
  sw: RaisedSidewalkElevationIndex | null,
  rs: RoadSurfaceIndex,
  a: SupportPose,
  b: SupportPose,
  halfLength: number,
  halfWidth: number,
  deckAt: (t: number) => SupportDeck,
  support: ElevatedSupportMode,
  estimated: boolean,
  layerCut?: number,
  checks: "support" | "headroom" | "both" = "support",
): boolean {
  const start = deckAt(0),
    end = deckAt(1);
  const constantDeck = start.y === end.y && start.layer === end.layer;
  const staticStep = (
    p: SupportPose,
    q: SupportPose,
    d: SupportDeck,
    seamDecks?: readonly SupportDeck[],
  ): boolean => {
    if (
      checks !== "support" &&
      !isWalkerLaneStepClear(sw, rs, p, q, halfLength, halfWidth, d.y, d.layer, estimated)
    )
      return false;
    if (checks === "headroom") return true;
    if (seamDecks) {
      return supportedDomain(
        sw,
        rs,
        convexSupportDomain(
          footprintCorners(p, Math.max(0, halfLength - 1e-3), Math.max(0, halfWidth - 1e-3)),
        ),
        seamDecks,
        support,
        estimated,
        true,
      );
    }
    return isElevatedFootprintStepSupported(
      sw,
      rs,
      p.x,
      p.z,
      p.tx,
      p.tz,
      q.x,
      q.z,
      q.tx,
      q.tz,
      halfLength,
      halfWidth,
      d.y,
      d.layer,
      support,
      estimated,
      true,
    );
  };
  if (constantDeck) return staticStep(a, b, start);
  const cuts = new Set([0, 1]);
  if (layerCut !== undefined && layerCut > 0 && layerCut < 1) cuts.add(layerCut);
  const dy = end.y - start.y;
  const addHeight = (y: number) => {
    const t = (y - start.y) / dy;
    if (t > 0 && t < 1) cuts.add(t);
  };
  if (dy) {
    addHeight(WORLD_GROUND_SURFACE_Y - RAISED_ROAD_DECK_THRESHOLD_METRES);
    addHeight(WORLD_GROUND_SURFACE_Y + RAISED_ROAD_DECK_THRESHOLD_METRES);
    const { minX, minZ, maxX, maxZ } = supportBounds(
      [
        [a.x, a.z],
        [b.x, b.z],
      ],
      Math.hypot(halfLength, halfWidth) + 0.01,
    );
    const ys = new Set<number>();
    const addDeck = (height: number, layer: number) => {
      if (
        (layer !== start.layer && layer !== end.layer) ||
        height < Math.min(start.y, end.y) - SAME_ELEVATION_TOLERANCE_METRES ||
        height > Math.max(start.y, end.y) + SAME_ELEVATION_TOLERANCE_METRES
      )
        return;
      ys.add(height);
      addHeight(height - SAME_ELEVATION_TOLERANCE_METRES);
      addHeight(height + SAME_ELEVATION_TOLERANCE_METRES);
    };
    for (const entry of roadSurfaceIndexGrids.get(rs)?.queryBounds(minX, minZ, maxX, maxZ) ?? []) {
      addDeck(entry.roadRenderY, entry.elevationLayer);
    }
    if (sw && support !== "carriageway")
      for (const q of raisedSidewalkIndexGrids.get(sw)?.queryBounds(minX, minZ, maxX, maxZ) ?? [])
        addDeck(q.roadRenderY, q.elevationLayer);
    const heights = [...ys];
    for (let i = 0; i < heights.length; i++)
      for (let j = 0; j < i; j++) {
        const mid = (heights[i]! + heights[j]!) * 0.5;
        addHeight(mid - ELEVATION_TIE_EPSILON_METRES / 2);
        addHeight(mid + ELEVATION_TIE_EPSILON_METRES / 2);
      }
  }
  const times = [...cuts].sort((p, q) => p - q);
  const aAngle = Math.atan2(a.tz, a.tx);
  const delta = Math.atan2(a.tx * b.tz - a.tz * b.tx, a.tx * b.tx + a.tz * b.tz);
  const poseAt = (t: number): SupportPose =>
    t === 0
      ? a
      : t === 1
        ? b
        : {
            x: a.x + (b.x - a.x) * t,
            z: a.z + (b.z - a.z) * t,
            tx: Math.cos(aAngle + delta * t),
            tz: Math.sin(aAngle + delta * t),
          };
  let last: SupportDeck | undefined;
  for (let i = 0; i < times.length; i++) {
    const t = times[i]!,
      next = times[i + 1],
      exact = deckAt(t),
      pose = poseAt(t);
    const after = next === undefined ? undefined : deckAt((t + next) / 2);
    const states = [...(last ? [last] : []), exact, ...(after ? [after] : [])];
    if (!staticStep(pose, pose, exact, states)) return false;
    if (next !== undefined && after && !staticStep(pose, poseAt(next), after)) return false;
    last = after;
  }
  return true;
}

const frozenRoadSurfaceIndexCache = new WeakMap<WorldData, RoadSurfaceIndex>();

export function getCachedRoadSurfaceIndex(world: WorldData): RoadSurfaceIndex {
  if (isDeeplyImmutableWorld(world)) {
    const cached = frozenRoadSurfaceIndexCache.get(world);
    if (cached) return cached;
    const index = createRoadSurfaceIndex(world);
    frozenRoadSurfaceIndexCache.set(world, index);
    return index;
  }
  return createRoadSurfaceIndex(world);
}
