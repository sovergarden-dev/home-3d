import { LIFE_DIMENSIONS } from "@/engine/life/dimensions";
import {
  EPSILON,
  cleanConvexPolygon,
  createPitchedRoofPrism,
  isSimpleRing,
  pitchedRoofSliceAt,
  partitionConvexDomain,
  type PlanarCut,
  pointInPolygon,
  polygonHasUncoveredOverlap,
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
// Tallest step between adjoining support surfaces an agent may take: one kerb between two decks
// whose class surface offsets differ the most, plus flush-ramp and round3 slack. Anything taller
// is a cliff with no connecting surface.
export const MAX_SUPPORT_SURFACE_STEP_METRES =
  SIDEWALK_RISE_METRES +
  (Math.max(...ROAD_CLASS_SURFACE_OFFSETS) - Math.min(...ROAD_CLASS_SURFACE_OFFSETS)) +
  SIDEWALK_RAMP_END_OFFSET_METRES +
  0.004;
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
  return road.baseElevation ?? 0.02 + structuralLayer * 4.5;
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

export class SpatialGrid<T> {
  private readonly cells = new Map<string, T[]>();

  insert(minX: number, minZ: number, maxX: number, maxZ: number, item: T) {
    const startX = Math.floor(minX / SPATIAL_CELL_METRES);
    const endX = Math.floor(maxX / SPATIAL_CELL_METRES);
    const startZ = Math.floor(minZ / SPATIAL_CELL_METRES);
    const endZ = Math.floor(maxZ / SPATIAL_CELL_METRES);
    for (let x = startX; x <= endX; x += 1) {
      for (let z = startZ; z <= endZ; z += 1) {
        const key = `${x}:${z}`;
        const bucket = this.cells.get(key);
        if (bucket) bucket.push(item);
        else this.cells.set(key, [item]);
      }
    }
  }

  queryPoint(point: Position2): readonly T[] {
    return (
      this.cells.get(
        `${Math.floor(point[0] / SPATIAL_CELL_METRES)}:${Math.floor(point[1] / SPATIAL_CELL_METRES)}`,
      ) ?? []
    );
  }

  queryBounds(minX: number, minZ: number, maxX: number, maxZ: number): T[] {
    const startX = Math.floor(minX / SPATIAL_CELL_METRES);
    const endX = Math.floor(maxX / SPATIAL_CELL_METRES);
    const startZ = Math.floor(minZ / SPATIAL_CELL_METRES);
    const endZ = Math.floor(maxZ / SPATIAL_CELL_METRES);
    const seen = new Set<T>();
    for (let x = startX; x <= endX; x += 1) {
      for (let z = startZ; z <= endZ; z += 1) {
        for (const item of this.cells.get(`${x}:${z}`) ?? []) seen.add(item);
      }
    }
    return [...seen];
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

function distanceSqToSegment(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lengthSq = dx * dx + dz * dz;
  const t =
    lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lengthSq));
  const rx = px - (ax + t * dx);
  const rz = pz - (az + t * dz);
  return rx * rx + rz * rz;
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

export function planProceduralStreetTrim(world: WorldData): ProceduralStreetTrimPlan {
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

    if (
      structure !== "tunnel" &&
      width >= 7 &&
      (road.roadClass === "primary" || road.roadClass === "secondary")
    ) {
      const oneWay = road.direction === "forward" || road.direction === "reverse";
      const offsets = oneWay && width >= 11 ? [-width / 6, width / 6] : [0];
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
    if (hasCurb && val > curbFrac && Math.abs(val - curbFrac) <= tol) continue;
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

function nonDegenerateTriangle(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
): PolygonGeometry | null {
  const ring: Position2[] = [clonePos2(a), clonePos2(b), clonePos2(c), clonePos2(a)];
  return isSimpleRing(ring) && Math.abs(signedRingArea(ring)) > 1e-6
    ? { type: "Polygon", coordinates: [ring] }
    : null;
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

function buildBuildingObstacleGrid(
  buildings: readonly Building[],
  isSynthetic: boolean,
  grid = new SpatialGrid<IndexedPolygonObstacle>(),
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
  quad: PolygonGeometry,
  quadBounds: { minX: number; minZ: number; maxX: number; maxZ: number },
  minY: number,
  maxY: number,
): boolean {
  if (obs.maxY < minY || obs.minY > maxY) return false;
  if (!boundsOverlap2d(quadBounds, obs.bounds)) return false;
  const geom = obs.roofPrism
    ? pitchedRoofSliceAt(obs.roofPrism, Math.max(obs.roofPrism.eaveY, minY))
    : obs.polygon;
  if (!geom) return false;
  if (obs.roofPrism && !boundsOverlap2d(quadBounds, surfaceBounds(geom))) return false;
  return surfaceIntersects(quad, geom);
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
  const obstacleGrid = buildObstacleGrid(world);
  const roadQuadGrid = new SpatialGrid<IndexedRoadQuad>();
  const hullGrid = new SpatialGrid<RoadJunctionHull>();
  const emittedSidewalkGrid = new SpatialGrid<{
    roadId: string;
    structure: "surface" | "bridge" | "tunnel";
    elevationLayer: number;
    renderY: number;
    deckTopY: number;
    minY: number;
    topY: number;
    polygon: PolygonGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
    triangles: IndexedSeamTriangle[];
  }>();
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

  for (const road of sortedRoads) {
    const structure = resolveRoadStructure(road);
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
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

  for (const road of sortedRoads) {
    const width = road.carriagewayWidth ?? 0;
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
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

      const sameSideRawGrid =
        pts.length >= 3
          ? new SpatialGrid<{
              segIdx: number;
              polygon: PolygonGeometry;
              bounds: ReturnType<typeof surfaceBounds>;
            }>()
          : null;

      const classifySlice = (
        segIdx: number,
        t0: number,
        t1: number,
        segLen: number,
        ux: number,
        uz: number,
        candidateW: number,
      ): {
        ok: boolean;
        blockReason: "none" | "road" | "obstacle";
        blockSource?: "carriageway" | "sidewalk";
        blockTargetTopY?: number;
      } => {
        const u0 = t0 / segLen;
        const u1 = t1 / segLen;
        const inA = lerp2(innerPts[segIdx]!, innerPts[segIdx + 1]!, u0);
        const inB = lerp2(innerPts[segIdx]!, innerPts[segIdx + 1]!, u1);
        const outerPts = tierOuterPts.get(candidateW)!;
        const outA = lerp2(outerPts[segIdx]!, outerPts[segIdx + 1]!, u0);
        const outB = lerp2(outerPts[segIdx]!, outerPts[segIdx + 1]!, u1);
        const curbPts = tierCurbPts.get(candidateW)!;
        const curbA = lerp2(curbPts[segIdx]!, curbPts[segIdx + 1]!, u0);
        const curbB = lerp2(curbPts[segIdx]!, curbPts[segIdx + 1]!, u1);
        if (
          (inB[0] - inA[0]) * ux + (inB[1] - inA[1]) * uz <= 1e-4 ||
          (outB[0] - outA[0]) * ux + (outB[1] - outA[1]) * uz <= 1e-4
        ) {
          return { ok: false, blockReason: "road" };
        }
        const fullArea = Math.abs(signedRingArea([inA, inB, outB, outA, inA]));
        if (fullArea < 1e-4) return { ok: false, blockReason: "road" };

        const emittedQuad = makeClosedQuad(inA, inB, outB, outA);
        if (!isSimpleRing(emittedQuad.coordinates[0]!)) {
          return { ok: false, blockReason: "road" };
        }
        const emittedBounds = surfaceBounds(emittedQuad);
        const emittedTopTriangles = [
          nonDegenerateTriangle(inA, inB, curbB),
          nonDegenerateTriangle(inA, curbB, curbA),
          nonDegenerateTriangle(curbA, curbB, outB),
          nonDegenerateTriangle(curbA, outB, outA),
        ].filter((tri): tri is PolygonGeometry => tri !== null);

        const obsOuterFrac = 1 + 0.005 / candidateW;
        const obsQuad = makeClosedQuad(
          inA,
          inB,
          lerp2(inB, outB, obsOuterFrac),
          lerp2(inA, outA, obsOuterFrac),
        );
        const obsBounds = surfaceBounds(obsQuad);

        for (const obs of obstacleGrid.queryBounds(
          obsBounds.minX,
          obsBounds.minZ,
          obsBounds.maxX,
          obsBounds.maxZ,
        )) {
          if (
            obstacleIntersectsQuadAtElevation(
              obs,
              obsQuad,
              obsBounds,
              substrateY,
              deckTopY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
            )
          ) {
            return { ok: false, blockReason: "obstacle" };
          }
        }

        const segA = pts[segIdx]!;
        const segB = pts[segIdx + 1]!;
        const tMid = (t0 + t1) * 0.5;
        const centerMid: Position2 = [segA[0] + ux * tMid, segA[1] + uz * tMid];
        const sideNx = -uz * side;
        const sideNz = ux * side;

        for (const other of roadQuadGrid.queryBounds(
          emittedBounds.minX - 2,
          emittedBounds.minZ - 2,
          emittedBounds.maxX + 2,
          emittedBounds.maxZ + 2,
        )) {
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
          if (
            boundsOverlap2d(emittedBounds, other.bounds) &&
            (polygonsHaveAreaOverlap(emittedQuad, other.polygon) ||
              emittedTopTriangles.some((tri) => polygonsHaveAreaOverlap(tri, other.polygon)))
          ) {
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
                  blockTargetTopY: round3(other.renderY + SIDEWALK_RAMP_END_OFFSET_METRES),
                }
              : { ok: false, blockReason: "obstacle" };
          }
          if (
            other.structure === "surface" &&
            other.roadId !== road.localId &&
            other.elevationLayer === road.elevationLayer &&
            Math.abs(other.renderY - roadRenderY) <= SAME_ELEVATION_TOLERANCE_METRES &&
            Math.abs(ux * other.ux + uz * other.uz) > 0.7
          ) {
            const proj = closestPointOnSegment(centerMid, other.a, other.b);
            const sideDot =
              (proj.closest[0] - centerMid[0]) * sideNx + (proj.closest[1] - centerMid[1]) * sideNz;
            if (
              sideDot > 0.2 &&
              resolution.origin === "estimated_procedural" &&
              other.sidewalkOrigin === "estimated_procedural"
            ) {
              const otherFacingDot =
                (centerMid[0] - proj.closest[0]) * -other.uz +
                (centerMid[1] - proj.closest[1]) * other.ux;
              const otherFacingTiers =
                otherFacingDot >= 0 ? other.leftSidewalkTiers : other.rightSidewalkTiers;
              if (otherFacingTiers.length > 0) {
                const medianGap = proj.distance - half - other.halfWidth;
                if (medianGap < candidateW * 2 && candidateW > medianGap * 0.5 - 0.04) {
                  return { ok: false, blockReason: "road" };
                }
              }
            }
          }
        }

        for (const hull of hullGrid.queryBounds(
          emittedBounds.minX,
          emittedBounds.minZ,
          emittedBounds.maxX,
          emittedBounds.maxZ,
        )) {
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
          if (!boundsOverlap2d(emittedBounds, hull.bounds)) continue;
          if (polygonsHaveAreaOverlap(emittedQuad, hull.polygon)) {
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
                  blockTargetTopY: round3(hull.renderY + SIDEWALK_RAMP_END_OFFSET_METRES),
                }
              : { ok: false, blockReason: "obstacle" };
          }
        }

        for (const prevSw of emittedSidewalkGrid.queryBounds(
          emittedBounds.minX,
          emittedBounds.minZ,
          emittedBounds.maxX,
          emittedBounds.maxZ,
        )) {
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
          if (!boundsOverlap2d(emittedBounds, prevSw.bounds)) continue;
          if (polygonsHaveAreaOverlap(emittedQuad, prevSw.polygon)) {
            const connectedCrossing =
              prevSw.roadId !== road.localId &&
              isConnectedCrossingSurface(
                road.elevationLayer,
                roadRenderY,
                prevSw.elevationLayer,
                prevSw.renderY,
                prevSw.structure,
              );
            return {
              ok: false,
              blockReason: connectedCrossing ? "road" : "obstacle",
              ...(connectedCrossing
                ? { blockSource: "sidewalk" as const, blockTargetTopY: prevSw.deckTopY }
                : {}),
            };
          }
        }

        if (sameSideRawGrid) {
          const unpaddedQuad = makeClosedQuad(inA, inB, outB, outA);
          const unpaddedBounds = surfaceBounds(unpaddedQuad);
          for (const prevRaw of sameSideRawGrid.queryBounds(
            unpaddedBounds.minX,
            unpaddedBounds.minZ,
            unpaddedBounds.maxX,
            unpaddedBounds.maxZ,
          )) {
            if (prevRaw.segIdx === segIdx) continue;
            if (
              boundsOverlap2d(unpaddedBounds, prevRaw.bounds) &&
              polygonsHaveAreaOverlap(unpaddedQuad, prevRaw.polygon)
            ) {
              return { ok: false, blockReason: "obstacle" };
            }
          }
        }

        return { ok: true, blockReason: "none" };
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
                for (let iter = 0; iter < 12; iter += 1) {
                  const mid = (lo + hi) * 0.5;
                  const verdict = classifySlice(
                    sl.segIdx,
                    sl.t0,
                    mid,
                    sl.segLen,
                    sl.ux,
                    sl.uz,
                    sl.width,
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
                for (let iter = 0; iter < 12; iter += 1) {
                  const mid = (lo + hi) * 0.5;
                  const verdict = classifySlice(
                    sl.segIdx,
                    mid,
                    sl.t1,
                    sl.segLen,
                    sl.ux,
                    sl.uz,
                    sl.width,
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
            const slBounds = surfaceBounds(slPoly);
            sameSideRawGrid.insert(slBounds.minX, slBounds.minZ, slBounds.maxX, slBounds.maxZ, {
              segIdx: sl.segIdx,
              polygon: slPoly,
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
            .queryBounds(eMinX, eMinZ, eMaxX, eMaxZ)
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
            const quadPoly = makeClosedQuad(p0.inner, p1.inner, p1.outer, p0.outer);
            const quadBounds = surfaceBounds(quadPoly);
            const quadMaxTopY = Math.max(
              raisedSidewalkPointSpanY(p0).maxY,
              raisedSidewalkPointSpanY(p1).maxY,
            );
            const obsQuad = makeClosedQuad(
              p0.inner,
              p1.inner,
              lerp2(p1.inner, p1.outer, obsOuterFrac),
              lerp2(p0.inner, p0.outer, obsOuterFrac),
            );
            const obsBounds = surfaceBounds(obsQuad);
            for (const obs of obstacleGrid.queryBounds(
              obsBounds.minX,
              obsBounds.minZ,
              obsBounds.maxX,
              obsBounds.maxZ,
            )) {
              if (
                obstacleIntersectsQuadAtElevation(
                  obs,
                  obsQuad,
                  obsBounds,
                  runSubY,
                  quadMaxTopY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
                )
              ) {
                return false;
              }
            }
            for (const prevSw of emittedSidewalkGrid.queryBounds(
              quadBounds.minX,
              quadBounds.minZ,
              quadBounds.maxX,
              quadBounds.maxZ,
            )) {
              if (
                sidewalksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  runSubY,
                  quadMaxTopY,
                  prevSw.elevationLayer,
                  prevSw.renderY,
                  prevSw.minY,
                  prevSw.topY,
                ) &&
                boundsOverlap2d(quadBounds, prevSw.bounds) &&
                polygonsHaveAreaOverlap(quadPoly, prevSw.polygon)
              ) {
                return false;
              }
            }
            const quadTopTriangles = [
              nonDegenerateTriangle(p0.inner, p1.inner, p1.curb),
              nonDegenerateTriangle(p0.inner, p1.curb, p0.curb),
              nonDegenerateTriangle(p0.curb, p1.curb, p1.outer),
              nonDegenerateTriangle(p0.curb, p1.outer, p0.outer),
            ].filter((tri): tri is PolygonGeometry => tri !== null);
            for (const other of roadQuadGrid.queryBounds(
              quadBounds.minX,
              quadBounds.minZ,
              quadBounds.maxX,
              quadBounds.maxZ,
            )) {
              if (
                decksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  other.elevationLayer,
                  other.renderY,
                  runSubY,
                  quadMaxTopY,
                ) &&
                boundsOverlap2d(quadBounds, other.bounds) &&
                (polygonsHaveAreaOverlap(quadPoly, other.polygon) ||
                  quadTopTriangles.some((tri) => polygonsHaveAreaOverlap(tri, other.polygon)))
              ) {
                return false;
              }
            }
            for (const hull of hullGrid.queryBounds(
              quadBounds.minX,
              quadBounds.minZ,
              quadBounds.maxX,
              quadBounds.maxZ,
            )) {
              if (
                decksVerticallyConflict(
                  road.elevationLayer,
                  roadRenderY,
                  hull.dominantRoad.elevationLayer,
                  hull.renderY,
                  runSubY,
                  quadMaxTopY,
                ) &&
                boundsOverlap2d(quadBounds, hull.bounds) &&
                polygonsHaveAreaOverlap(quadPoly, hull.polygon)
              ) {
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
        for (let i = 0; i < runPoints.length - 1; i += 1) {
          const rp0 = runPoints[i]!;
          const rp1 = runPoints[i + 1]!;
          const quadPoly = makeClosedQuad(rp0.inner, rp1.inner, rp1.outer, rp0.outer);
          const quadBounds = surfaceBounds(quadPoly);
          const triangles: IndexedSeamTriangle[] = [];
          for (const strip of raisedSidewalkSegmentStrips(rp0, rp1, curbFrac)) {
            if (nonDegenerateTriangle(strip.a0, strip.a1, strip.b1)) {
              triangles.push({
                a: strip.a0,
                ya: strip.yA0,
                b: strip.a1,
                yb: strip.yA1,
                c: strip.b1,
                yc: strip.yB1,
              });
            }
            if (nonDegenerateTriangle(strip.a0, strip.b1, strip.b0)) {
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
  bounds: ReturnType<typeof surfaceBounds>;
  a: Position2;
  y: number;
  slopeX: number;
  slopeZ: number;
  minY: number;
  maxY: number;
}

interface IndexedSidewalkQuad {
  faces: SidewalkFace[];
  origin: "source" | "estimated_procedural";
  elevationLayer: number;
  roadRenderY: number;
}

function faceHeight(face: SidewalkFace, x: number, z: number): number {
  return face.y + face.slopeX * (x - face.a[0]) + face.slopeZ * (z - face.a[1]);
}

function sidewalkFace(a: Position2, y: number, b: Position2, by: number, c: Position2, cy: number): SidewalkFace[] {
  const ux = b[0] - a[0], uz = b[1] - a[1], vx = c[0] - a[0], vz = c[1] - a[1];
  const det = ux * vz - uz * vx;
  if (Math.abs(det) <= 1e-9) return [];
  // Make the sampler's barycentric boundary tolerance explicit in the spatial index and seam geometry.
  const e = Math.min(1e-6, 1e-3 / Math.max(1, 2 * Math.hypot(ux, uz), 2 * Math.hypot(vx, vz), 2 * Math.hypot(vx - ux, vz - uz)));
  const extended = (p: Position2, q: Position2, r: Position2): Position2 =>
    [p[0] + e * ((p[0] - q[0]) + (p[0] - r[0])), p[1] + e * ((p[1] - q[1]) + (p[1] - r[1]))];
  const ring = [extended(a,b,c), extended(b,c,a), extended(c,a,b)];
  const poly: PolygonGeometry = {type: "Polygon", coordinates: [[...ring, ring[0]!]]};
  const face = {poly, bounds: surfaceBounds(poly), a, y, slopeX: ((by - y) * vz - (cy - y) * uz) / det,
    slopeZ: (ux * (cy - y) - vx * (by - y)) / det, minY: 0, maxY: 0};
  const ys = ring.map(([x,z]) => faceHeight(face,x,z));
  face.minY = Math.min(...ys);
  face.maxY = Math.max(...ys);
  return [face];
}

declare const raisedSidewalkElevationIndexBrand: unique symbol;

export interface RaisedSidewalkElevationIndex {
  readonly [raisedSidewalkElevationIndexBrand]?: never;
}

const raisedSidewalkIndexGrids = new WeakMap<
  RaisedSidewalkElevationIndex,
  SpatialGrid<IndexedSidewalkQuad>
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

export function createRaisedSidewalkElevationIndex(
  plan: RaisedSidewalkPlan,
): RaisedSidewalkElevationIndex {
  const grid = new SpatialGrid<IndexedSidewalkQuad>();
  for (const run of plan.runs) {
    const curbFrac = run.width > 1e-6 ? run.curbWidth / run.width : 0;
    for (let i = 0; i < run.points.length - 1; i += 1) {
      const p0 = run.points[i]!;
      const p1 = run.points[i + 1]!;
      for (const strip of raisedSidewalkSegmentStrips(p0, p1, curbFrac)) {
        const faces = [
          ...sidewalkFace(strip.a0, strip.yA0, strip.a1, strip.yA1, strip.b1, strip.yB1),
          ...sidewalkFace(strip.a0, strip.yA0, strip.b1, strip.yB1, strip.b0, strip.yB0),
        ];
        if (faces.length === 0) continue;
        grid.insert(
          Math.min(...faces.map(f => f.bounds.minX)) - EPSILON,
          Math.min(...faces.map(f => f.bounds.minZ)) - EPSILON,
          Math.max(...faces.map(f => f.bounds.maxX)) + EPSILON,
          Math.max(...faces.map(f => f.bounds.maxZ)) + EPSILON,
          { faces, origin: run.origin, elevationLayer: run.elevationLayer, roadRenderY: run.roadRenderY },
        );
      }
    }
  }
  const index: RaisedSidewalkElevationIndex = Object.freeze({});
  raisedSidewalkIndexGrids.set(index, grid);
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
  const pt: Position2 = [x,z];
  let best: SidewalkFace | null = null;
  let bestY = -Infinity, bestDy = Infinity;
  for (const q of grid.queryPoint(pt)) {
    if (!includeEstimated && q.origin === "estimated_procedural") continue;
    if (expectedLayer !== undefined && q.elevationLayer !== expectedLayer) continue;
    const dy = expectedRoadY === undefined ? 0 : Math.abs(q.roadRenderY - expectedRoadY);
    if (dy > SAME_ELEVATION_TOLERANCE_METRES || dy > bestDy + ELEVATION_TIE_EPSILON_METRES) continue;
    let quadFace: SidewalkFace | null = null, quadY = -Infinity;
    for (const face of q.faces) {
      if (!supportPointInPolygon(pt, face.poly, face.bounds)) continue;
      const height = faceHeight(face,x,z);
      if (height > quadY) { quadFace = face; quadY = height; }
    }
    if (quadFace && (dy < bestDy - ELEVATION_TIE_EPSILON_METRES || quadY > bestY)) {
      best = quadFace;
      bestY = quadY;
      bestDy = dy;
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
  const face = sampleRaisedSidewalkFace(index, x,z, expectedRoadY, expectedLayer, includeEstimated);
  return face ? faceHeight(face,x,z) : null;
}

const deeplyImmutableWorlds = new WeakSet<WorldData>();

function deepFreezePlain<T>(value: T, seen = new Set<object>()): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && !desc.get && !desc.set) {
      deepFreezePlain(desc.value, seen);
    }
  }
  return Object.freeze(value);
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

function isDeeplyImmutableWorld(world: WorldData): boolean {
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

export function getCachedRaisedSidewalks(world: WorldData): RaisedSidewalkPlan {
  if (isDeeplyImmutableWorld(world)) {
    const cached = frozenRaisedSidewalksCache.get(world);
    if (cached) return cached;
    const computed = deepFreezePlain(planRaisedSidewalks(world));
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

interface IndexedRoadSurface {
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

function insertPolylineStripSurface(
  grid: SpatialGrid<IndexedRoadSurface>,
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
      grid.insert(bounds.minX - 0.01, bounds.minZ - 0.01, bounds.maxX + 0.01, bounds.maxZ + 0.01, {
        roadId,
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
    }
  }
}

export function createRoadSurfaceIndex(world: WorldData): RoadSurfaceIndex {
  const grid = new SpatialGrid<IndexedRoadSurface>();
  for (const road of world.roads) {
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (pts.length < 2 || !road.carriagewayWidth || road.carriagewayWidth <= 0) {
      continue;
    }
    const half = road.carriagewayWidth / 2;
    const renderY = roadSurfaceRenderElevation(road);
    const left = offsetPolyline(pts, half);
    const right = offsetPolyline(pts, -half);
    insertPolylineStripSurface(
      grid,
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
    grid.insert(
      piece.bounds.minX - 0.01,
      piece.bounds.minZ - 0.01,
      piece.bounds.maxX + 0.01,
      piece.bounds.maxZ + 0.01,
      {
        roadId: piece.roadId,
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
    grid.insert(
      hull.bounds.minX - 0.01,
      hull.bounds.minZ - 0.01,
      hull.bounds.maxX + 0.01,
      hull.bounds.maxZ + 0.01,
      {
        hullEndpoints,
        poly: hull.polygon,
        bounds: hull.bounds,
        elevationLayer: hull.dominantRoad.elevationLayer,
        roadRenderY: hull.renderY,
        renderY: hull.renderY,
        isCarriageway: true,
        carriagewayAxis: axisMask,
      },
    );
  }
  const index: RoadSurfaceIndex = Object.freeze({});
  roadSurfaceIndexGrids.set(index, grid);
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
  if (expectedLayer !== undefined && entry.elevationLayer !== expectedLayer) return false;
  if (
    expectedRoadY !== undefined &&
    Math.abs(entry.roadRenderY - expectedRoadY) > SAME_ELEVATION_TOLERANCE_METRES
  ) {
    return false;
  }
  return true;
}

function supportPointInPolygon(pt: Position2, poly: PolygonGeometry, bounds: ReturnType<typeof surfaceBounds>): boolean {
  if (pt[0] < bounds.minX - EPSILON || pt[0] > bounds.maxX + EPSILON ||
      pt[1] < bounds.minZ - EPSILON || pt[1] > bounds.maxZ + EPSILON) return false;
  return pointInPolygon(pt, poly, 1e-11);
}

function roadSurfaceMatchesEntry(
  entry: IndexedRoadSurface,
  pt: Position2,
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
  return supportPointInPolygon(pt, entry.poly, entry.bounds);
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
    for (const ep of entry.hullEndpoints) {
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
  const pt: Position2 = [x, z];
  let stripMask = 0;
  let hullMask = 0;
  for (const entry of grid.queryPoint(pt)) {
    if (!roadSurfaceMatchesEntry(entry, pt, expectedRoadY, expectedLayer, "carriageway")) continue;
    if (entry.roadId !== undefined) {
      stripMask = accumulateCarriagewayMask(stripMask, entry, resolveRoadAxis, x, z);
    } else {
      hullMask = accumulateCarriagewayMask(hullMask, entry, resolveRoadAxis, x, z);
    }
  }
  return stripMask !== 0 ? stripMask : hullMask;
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
  const boxPoly = makeClosedQuad(
    [cx + fx - sx, cz + fz - sz],
    [cx + fx + sx, cz + fz + sz],
    [cx - fx + sx, cz - fz + sz],
    [cx - fx - sx, cz - fz - sz],
  );
  const grid = roadSurfaceIndexGrids.get(index);
  if (!grid) return 0;
  const boxBounds = surfaceBounds(boxPoly);
  let mask = 0;
  const coveringStrips: PolygonGeometry[] = [];
  const candidateHulls: IndexedRoadSurface[] = [];
  for (const entry of grid.queryBounds(
    boxBounds.minX,
    boxBounds.minZ,
    boxBounds.maxX,
    boxBounds.maxZ,
  )) {
    if (!roadSurfaceEntryMatchesMeta(entry, expectedRoadY, expectedLayer, "carriageway")) continue;
    if (!boundsOverlap2d(boxBounds, entry.bounds)) continue;
    if (entry.roadId !== undefined) {
      coveringStrips.push(entry.poly);
      if (polygonsHaveAreaOverlap(boxPoly, entry.poly)) {
        mask = accumulateCarriagewayMask(mask, entry, resolveRoadAxis, cx, cz);
      }
    } else {
      candidateHulls.push(entry);
    }
  }
  for (const hull of candidateHulls) {
    const nextMask = accumulateCarriagewayMask(mask, hull, resolveRoadAxis, cx, cz);
    if (nextMask === mask) continue;
    if (
      coveringStrips.length === 0
        ? polygonsHaveAreaOverlap(boxPoly, hull.poly)
        : polygonHasUncoveredOverlap(boxPoly, hull.poly, coveringStrips)
    ) {
      mask = nextMask;
    }
  }
  return mask;
}

function sampleRoadSurfaceByFilter(
  index: RoadSurfaceIndex,
  x: number,
  z: number,
  expectedRoadY: number | undefined,
  expectedLayer: number | undefined,
  surfaceMode: RoadSurfaceFilterMode,
  includeEstimatedSidewalks = true,
): number | null {
  const grid = roadSurfaceIndexGrids.get(index);
  if (!grid) return null;
  const pt: Position2 = [x, z];
  let bestY: number | null = null;
  let bestDy = Infinity;
  for (const entry of grid.queryPoint(pt)) {
    if (
      !roadSurfaceMatchesEntry(
        entry,
        pt,
        expectedRoadY,
        expectedLayer,
        surfaceMode,
        includeEstimatedSidewalks,
      )
    ) {
      continue;
    }
    if (expectedRoadY !== undefined) {
      const dy = Math.abs(entry.roadRenderY - expectedRoadY);
      if (
        bestY === null ||
        dy < bestDy - ELEVATION_TIE_EPSILON_METRES ||
        (Math.abs(dy - bestDy) <= ELEVATION_TIE_EPSILON_METRES && entry.renderY > bestY)
      ) {
        bestDy = dy;
        bestY = entry.renderY;
      }
    } else if (bestY === null || entry.renderY > bestY) {
      bestY = entry.renderY;
    }
  }
  return bestY;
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
  return sampleRoadSurfaceByFilter(
    index,
    x,
    z,
    expectedRoadY,
    expectedLayer,
    carriagewayOnly ? "carriageway" : "any",
    includeEstimatedSidewalks,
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
  return sampleRoadSurfaceByFilter(
    index,
    x,
    z,
    expectedRoadY,
    expectedLayer,
    "bridgeSidewalk",
    includeEstimatedSidewalks,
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
): WalkerSupportSurface | null {
  const face = sidewalkIndex ? sampleRaisedSidewalkFace(sidewalkIndex,x,z,expectedRoadY,expectedLayer,includeEstimatedSidewalks) : null;
  if (face) {
    const y = faceHeight(face,x,z);
    return { kind: "sidewalk", deckY: y - SIDEWALK_RISE_METRES, surfaceY:y, agentY:y, slopeX:face.slopeX, slopeZ:face.slopeZ };
  }
  if (!roadSurfaceIndex) return null;
  const carriagewayY = sampleRoadSurfaceElevation(
    roadSurfaceIndex,
    x,
    z,
    expectedRoadY,
    expectedLayer,
    true,
  );
  const bridgeSidewalkY = sampleBridgeSidewalkElevation(
    roadSurfaceIndex,
    x,
    z,
    expectedRoadY,
    expectedLayer,
    includeEstimatedSidewalks,
  );
  if (bridgeSidewalkY !== null) {
    const bridgeDeckY = bridgeSidewalkY - BRIDGE_SIDEWALK_RISE_METRES;
    if (carriagewayY !== null) {
      const bridgeDy = Math.abs(bridgeDeckY - expectedRoadY);
      const carriagewayDy = Math.abs(carriagewayY - expectedRoadY);
      const bridgeWins =
        bridgeDy < carriagewayDy - ELEVATION_TIE_EPSILON_METRES ||
        (Math.abs(bridgeDy - carriagewayDy) <= ELEVATION_TIE_EPSILON_METRES &&
          bridgeSidewalkY > carriagewayY);
      if (!bridgeWins) {
        return { kind: "carriageway", deckY: carriagewayY, surfaceY: carriagewayY, agentY: carriagewayY + ROAD_AGENT_LIFT_METRES, slopeX:0, slopeZ:0 };
      }
    }
    return { kind: "bridgeSidewalk", deckY: bridgeDeckY, surfaceY: bridgeSidewalkY, agentY:bridgeSidewalkY + ROAD_AGENT_LIFT_METRES, slopeX:0,slopeZ:0 };
  }
  if (carriagewayY !== null) {
    return { kind: "carriageway", deckY: carriagewayY, surfaceY: carriagewayY, agentY: carriagewayY + ROAD_AGENT_LIFT_METRES, slopeX:0, slopeZ:0 };
  }
  return null;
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

// A surface the runtime sampler may stand an agent on somewhere inside a support query.
interface SupportSurfaceCandidate {
  poly: PolygonGeometry;
  // Sloped sidewalk quads are sampled per triangle, so their seams follow the triangles.
  quad: IndexedSidewalkQuad | null;
  // Whether the support mode lets this surface carry the agent (walker lanes exclude carriageways).
  coversSupport: boolean;
  minY: number;
  maxY: number;
}

type SupportSurfaceSampler = (x: number, z: number) => number | null;

function collectSupportSurfaceCandidates(
  sidewalkIndex: RaisedSidewalkElevationIndex | null,
  roadSurfaceIndex: RoadSurfaceIndex,
  queryBounds: { minX: number; minZ: number; maxX: number; maxZ: number },
  expectedRoadY: number,
  expectedLayer: number,
  support: ElevatedSupportMode,
  includeEstimatedSidewalks: boolean,
): SupportSurfaceCandidate[] | null {
  const rsGrid = roadSurfaceIndexGrids.get(roadSurfaceIndex);
  if (!rsGrid) return null;
  const candidates: SupportSurfaceCandidate[] = [];
  const swGrid = sidewalkIndex ? raisedSidewalkIndexGrids.get(sidewalkIndex) : undefined;
  if (support !== "carriageway" && swGrid) {
    for (const q of swGrid.queryBounds(
      queryBounds.minX,
      queryBounds.minZ,
      queryBounds.maxX,
      queryBounds.maxZ,
    )) {
      if (!includeEstimatedSidewalks && q.origin === "estimated_procedural") continue;
      if (q.elevationLayer !== expectedLayer) continue;
      if (Math.abs(q.roadRenderY - expectedRoadY) > SAME_ELEVATION_TOLERANCE_METRES) continue;
      if (!boundsOverlap2d(queryBounds, q.bounds)) continue;
      candidates.push({
        poly: q.poly,
        quad: q,
        coversSupport: true,
        minY: Math.min(q.yA0, q.yA1, q.yB1, q.yB0),
        maxY: Math.max(q.yA0, q.yA1, q.yB1, q.yB0),
      });
    }
  }
  // Walkers are placed on any matching road surface at runtime, so every one of them can seam.
  const seamMode: RoadSurfaceFilterMode = support === "carriageway" ? "carriageway" : "any";
  for (const entry of rsGrid.queryBounds(
    queryBounds.minX,
    queryBounds.minZ,
    queryBounds.maxX,
    queryBounds.maxZ,
  )) {
    if (
      !roadSurfaceEntryMatchesMeta(
        entry,
        expectedRoadY,
        expectedLayer,
        seamMode,
        includeEstimatedSidewalks,
      )
    ) {
      continue;
    }
    if (!boundsOverlap2d(queryBounds, entry.bounds)) continue;
    candidates.push({
      poly: entry.poly,
      quad: null,
      coversSupport: support !== false || !entry.isCarriageway,
      minY: entry.renderY,
      maxY: entry.renderY,
    });
  }
  return candidates;
}

function createSupportSurfaceSampler(
  sidewalkIndex: RaisedSidewalkElevationIndex | null,
  roadSurfaceIndex: RoadSurfaceIndex,
  expectedRoadY: number,
  expectedLayer: number,
  support: ElevatedSupportMode,
  includeEstimatedSidewalks: boolean,
): SupportSurfaceSampler {
  if (support === "carriageway") {
    return (x, z) =>
      sampleRoadSurfaceElevation(roadSurfaceIndex, x, z, expectedRoadY, expectedLayer, true);
  }
  return (x, z) =>
    sampleWalkerSupportSurface(
      sidewalkIndex,
      roadSurfaceIndex,
      x,
      z,
      expectedRoadY,
      expectedLayer,
      includeEstimatedSidewalks,
    )?.surfaceY ?? null;
}

// No two candidate surfaces differ by more than one supported step, so no seam can exceed it.
function supportCandidatesWithinStep(candidates: readonly SupportSurfaceCandidate[]): boolean {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const candidate of candidates) {
    if (candidate.minY < minY) minY = candidate.minY;
    if (candidate.maxY > maxY) maxY = candidate.maxY;
  }
  return maxY - minY <= MAX_SUPPORT_SURFACE_STEP_METRES;
}

function supportCandidateSeamPolygons(candidate: SupportSurfaceCandidate): PolygonGeometry[] {
  const q = candidate.quad;
  if (!q) return [candidate.poly];
  return [
    { type: "Polygon", coordinates: [[q.a0, q.a1, q.b1, q.a0]] },
    { type: "Polygon", coordinates: [[q.a0, q.b1, q.b0, q.a0]] },
  ];
}

// The sampled surface is continuous between consecutive candidate boundaries, so comparing the
// samples on either side of every boundary finds each height step along the segment exactly.
function isSegmentSupportHeightContinuous(
  candidates: readonly SupportSurfaceCandidate[],
  sampleSurfaceY: SupportSurfaceSampler,
  a: Position2,
  b: Position2,
): boolean {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const segLen = Math.hypot(dx, dz);
  if (segLen <= 1e-6) return true;
  const cuts: number[] = [0, 1];
  for (const candidate of candidates) {
    for (const seamPoly of supportCandidateSeamPolygons(candidate)) {
      for (const [lo, hi] of segmentIntervalsInPolygon(a, b, seamPoly)) {
        cuts.push(lo, hi);
      }
    }
  }
  cuts.sort((p, q) => p - q);
  const inset = SUPPORT_SEAM_PROBE_INSET_METRES / segLen;
  let prevY: number | null = null;
  let spanStart = 0;
  for (const spanEnd of cuts) {
    const span = spanEnd - spanStart;
    if (span <= 1e-9) continue;
    const probe = Math.min(inset, span * 0.25);
    const entryT = spanStart + probe;
    const exitT = spanEnd - probe;
    const sampledEntryY = sampleSurfaceY(a[0] + dx * entryT, a[1] + dz * entryT);
    const sampledExitY = sampleSurfaceY(a[0] + dx * exitT, a[1] + dz * exitT);
    const entryY = sampledEntryY ?? sampledExitY;
    if (
      entryY !== null &&
      prevY !== null &&
      Math.abs(entryY - prevY) > MAX_SUPPORT_SURFACE_STEP_METRES
    ) {
      return false;
    }
    prevY = sampledExitY ?? entryY ?? prevY;
    spanStart = spanEnd;
  }
  return true;
}

function segmentCrossingPoint(
  a: Position2,
  b: Position2,
  c: Position2,
  d: Position2,
): Position2 | null {
  const rx = b[0] - a[0];
  const rz = b[1] - a[1];
  const sx = d[0] - c[0];
  const sz = d[1] - c[1];
  const den = rx * sz - rz * sx;
  if (Math.abs(den) <= 1e-12) return null;
  const t = ((c[0] - a[0]) * sz - (c[1] - a[1]) * sx) / den;
  const u = ((c[0] - a[0]) * rz - (c[1] - a[1]) * rx) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [a[0] + rx * t, a[1] + rz * t];
}

// Height steps inside a polygon run along candidate boundaries and vary linearly between the
// points where those boundaries end, cross each other or leave the polygon. Checking the
// polygon outline and the surface around every such interior point therefore bounds them all.
function isPolygonSupportHeightContinuous(
  candidates: readonly SupportSurfaceCandidate[],
  sampleSurfaceY: SupportSurfaceSampler,
  poly: PolygonGeometry,
  polyBounds: { minX: number; minZ: number; maxX: number; maxZ: number },
): boolean {
  for (const ring of poly.coordinates) {
    for (const [p, q] of ringEdges(ring)) {
      if (!isSegmentSupportHeightContinuous(candidates, sampleSurfaceY, p, q)) return false;
    }
  }
  const seamEdges: Array<readonly [Position2, Position2]> = [];
  for (const candidate of candidates) {
    for (const seamPoly of supportCandidateSeamPolygons(candidate)) {
      for (const ring of seamPoly.coordinates) {
        for (const [p, q] of ringEdges(ring)) {
          if (
            Math.max(p[0], q[0]) < polyBounds.minX ||
            Math.min(p[0], q[0]) > polyBounds.maxX ||
            Math.max(p[1], q[1]) < polyBounds.minZ ||
            Math.min(p[1], q[1]) > polyBounds.maxZ
          ) {
            continue;
          }
          seamEdges.push([p, q]);
        }
      }
    }
  }
  const isContinuousAround = (vertex: Position2): boolean => {
    if (!pointInPolygon(vertex, poly)) return true;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < 8; k += 1) {
      const angle = (k + 0.5) * (Math.PI / 4);
      const probe: Position2 = [
        vertex[0] + Math.cos(angle) * SUPPORT_VERTEX_PROBE_RADIUS_METRES,
        vertex[1] + Math.sin(angle) * SUPPORT_VERTEX_PROBE_RADIUS_METRES,
      ];
      if (!pointInPolygon(probe, poly)) continue;
      const y = sampleSurfaceY(probe[0], probe[1]);
      if (y === null) continue;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return maxY - minY <= MAX_SUPPORT_SURFACE_STEP_METRES;
  };
  for (let i = 0; i < seamEdges.length; i += 1) {
    const [p, q] = seamEdges[i]!;
    if (!isContinuousAround(p)) return false;
    for (let j = i + 1; j < seamEdges.length; j += 1) {
      const [r, s] = seamEdges[j]!;
      const crossing = segmentCrossingPoint(p, q, r, s);
      if (crossing && !isContinuousAround(crossing)) return false;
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
  support: boolean | "carriageway",
  includeEstimatedSidewalks = true,
): boolean {
  const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (segLen <= 1e-6) {
    if (support === "carriageway") {
      return (
        sampleRoadSurfaceElevation(
          roadSurfaceIndex,
          a[0],
          a[1],
          expectedRoadY,
          expectedLayer,
          true,
        ) !== null
      );
    }
    if (sidewalkIndex !== null) {
      const swY = sampleRaisedSidewalkElevation(
        sidewalkIndex,
        a[0],
        a[1],
        expectedRoadY,
        expectedLayer,
        includeEstimatedSidewalks,
      );
      if (swY !== null) return true;
    }
    const deckY = support
      ? sampleRoadSurfaceElevation(
          roadSurfaceIndex,
          a[0],
          a[1],
          expectedRoadY,
          expectedLayer,
          false,
          includeEstimatedSidewalks,
        )
      : sampleBridgeSidewalkElevation(
          roadSurfaceIndex,
          a[0],
          a[1],
          expectedRoadY,
          expectedLayer,
          includeEstimatedSidewalks,
        );
    return deckY !== null;
  }
  const segBounds = {
    minX: Math.min(a[0], b[0]) - 0.01,
    minZ: Math.min(a[1], b[1]) - 0.01,
    maxX: Math.max(a[0], b[0]) + 0.01,
    maxZ: Math.max(a[1], b[1]) + 0.01,
  };
  const candidates = collectSupportSurfaceCandidates(
    sidewalkIndex,
    roadSurfaceIndex,
    segBounds,
    expectedRoadY,
    expectedLayer,
    support,
    includeEstimatedSidewalks,
  );
  if (!candidates) return false;
  const intervals: Array<[number, number]> = [];
  for (const candidate of candidates) {
    if (candidate.coversSupport) intervals.push(...segmentIntervalsInPolygon(a, b, candidate.poly));
  }
  if (intervals.length === 0) return false;
  intervals.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const gapTol = Math.min(1e-3, 1e-3 / Math.max(segLen, 1));
  let covered = 0;
  for (const [lo, hi] of intervals) {
    if (lo > covered + gapTol) return false;
    if (hi > covered) covered = hi;
    if (covered >= 1 - gapTol) break;
  }
  if (covered < 1 - gapTol) return false;
  if (supportCandidatesWithinStep(candidates)) return true;
  return isSegmentSupportHeightContinuous(
    candidates,
    createSupportSurfaceSampler(
      sidewalkIndex,
      roadSurfaceIndex,
      expectedRoadY,
      expectedLayer,
      support,
      includeEstimatedSidewalks,
    ),
    a,
    b,
  );
}

function convexHullPolygon(points: readonly Position2[]): PolygonGeometry | null {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const uniq: Position2[] = [];
  for (const pt of sorted) {
    const prev = uniq[uniq.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-9) {
      uniq.push([pt[0], pt[1]]);
    }
  }
  if (uniq.length < 3) return null;
  const cross = (o: Position2, a: Position2, b: Position2) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Position2[] = [];
  for (const p of uniq) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 1e-10
    ) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Position2[] = [];
  for (let i = uniq.length - 1; i >= 0; i -= 1) {
    const p = uniq[i]!;
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 1e-10
    ) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = [...lower, ...upper];
  if (hull.length < 3) return null;
  hull.push([hull[0]![0], hull[0]![1]]);
  return Math.abs(signedRingArea(hull)) > 1e-8 ? { type: "Polygon", coordinates: [hull] } : null;
}

function isElevatedPolygonCovered(
  sidewalkIndex: RaisedSidewalkElevationIndex | null,
  roadSurfaceIndex: RoadSurfaceIndex,
  poly: PolygonGeometry,
  expectedRoadY: number,
  expectedLayer: number,
  support: boolean | "carriageway",
  includeEstimatedSidewalks = true,
): boolean {
  const polyBounds = surfaceBounds(poly);
  const candidates = collectSupportSurfaceCandidates(
    sidewalkIndex,
    roadSurfaceIndex,
    polyBounds,
    expectedRoadY,
    expectedLayer,
    support,
    includeEstimatedSidewalks,
  );
  if (!candidates) return false;
  const coverings: PolygonGeometry[] = [];
  for (const candidate of candidates) {
    if (candidate.coversSupport) coverings.push(candidate.poly);
  }
  if (coverings.length === 0 || polygonHasUncoveredOverlap(poly, poly, coverings, 1e-4)) {
    return false;
  }
  if (supportCandidatesWithinStep(candidates)) return true;
  return isPolygonSupportHeightContinuous(
    candidates,
    createSupportSurfaceSampler(
      sidewalkIndex,
      roadSurfaceIndex,
      expectedRoadY,
      expectedLayer,
      support,
      includeEstimatedSidewalks,
    ),
    poly,
    polyBounds,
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
): boolean {
  const segOk = (p0: Position2, p1: Position2): boolean =>
    isElevatedSegmentContinuouslySupported(
      sidewalkIndex,
      roadSurfaceIndex,
      p0,
      p1,
      expectedRoadY,
      expectedLayer,
      support,
      includeEstimatedSidewalks,
    );
  if (!segOk([ax, az], [bx, bz])) return false;
  const hl = Math.max(0, halfLength - 1e-3);
  const hw = Math.max(0, halfWidth - 1e-3);
  if (hl <= 0 && hw <= 0) return true;
  const dx = bx - ax;
  const dz = bz - az;
  const moved = Math.hypot(dx, dz) > 1e-6;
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
      const subHull = convexHullPolygon(hullPts);
      if (
        !subHull ||
        !isElevatedPolygonCovered(
          sidewalkIndex,
          roadSurfaceIndex,
          subHull,
          expectedRoadY,
          expectedLayer,
          support,
          includeEstimatedSidewalks,
        )
      ) {
        return false;
      }
    }
    return true;
  };
  if (hl <= 0) {
    const aLeft: Position2 = [ax - atz * hw, az + atx * hw];
    const aRight: Position2 = [ax + atz * hw, az - atx * hw];
    const bLeft: Position2 = [bx - btz * hw, bz + btx * hw];
    const bRight: Position2 = [bx + btz * hw, bz - btx * hw];
    if (
      !segOk(aLeft, bLeft) ||
      !segOk(aRight, bRight) ||
      !segOk(bLeft, bRight) ||
      (moved && !segOk(aLeft, aRight))
    ) {
      return false;
    }
    if (headingChanged) {
      return checkRotatingSweep([
        [0, hw],
        [0, -hw],
      ]);
    }
    if (moved) {
      const hull = convexHullPolygon([aLeft, aRight, bLeft, bRight]);
      if (
        hull &&
        !isElevatedPolygonCovered(
          sidewalkIndex,
          roadSurfaceIndex,
          hull,
          expectedRoadY,
          expectedLayer,
          support,
          includeEstimatedSidewalks,
        )
      ) {
        return false;
      }
    }
    return true;
  }
  if (hw <= 0) {
    const aFront: Position2 = [ax + atx * hl, az + atz * hl];
    const aRear: Position2 = [ax - atx * hl, az - atz * hl];
    const bFront: Position2 = [bx + btx * hl, bz + btz * hl];
    const bRear: Position2 = [bx - btx * hl, bz - btz * hl];
    if (
      !segOk(aFront, bFront) ||
      !segOk(aRear, bRear) ||
      !segOk(bRear, bFront) ||
      (moved && !segOk(aRear, aFront))
    ) {
      return false;
    }
    if (headingChanged) {
      return checkRotatingSweep([
        [hl, 0],
        [-hl, 0],
      ]);
    }
    if (moved) {
      const hull = convexHullPolygon([aFront, aRear, bFront, bRear]);
      if (
        hull &&
        !isElevatedPolygonCovered(
          sidewalkIndex,
          roadSurfaceIndex,
          hull,
          expectedRoadY,
          expectedLayer,
          support,
          includeEstimatedSidewalks,
        )
      ) {
        return false;
      }
    }
    return true;
  }
  const flA: Position2 = [ax + atx * hl - atz * hw, az + atz * hl + atx * hw];
  const frA: Position2 = [ax + atx * hl + atz * hw, az + atz * hl - atx * hw];
  const rlA: Position2 = [ax - atx * hl - atz * hw, az - atz * hl + atx * hw];
  const rrA: Position2 = [ax - atx * hl + atz * hw, az - atz * hl - atx * hw];
  const flB: Position2 = [bx + btx * hl - btz * hw, bz + btz * hl + btx * hw];
  const frB: Position2 = [bx + btx * hl + btz * hw, bz + btz * hl - btx * hw];
  const rlB: Position2 = [bx - btx * hl - btz * hw, bz - btz * hl + btx * hw];
  const rrB: Position2 = [bx - btx * hl + btz * hw, bz - btz * hl - btx * hw];
  const straightForward =
    Math.abs(atx - btx) <= 1e-6 &&
    Math.abs(atz - btz) <= 1e-6 &&
    dx * atx + dz * atz >= -1e-6 &&
    Math.abs(dx * atz - dz * atx) <= 1e-4;
  if (straightForward) {
    return (
      segOk([ax - atx * hl, az - atz * hl], [bx + btx * hl, bz + btz * hl]) &&
      segOk(rlA, flB) &&
      segOk(rrA, frB) &&
      segOk(flB, frB) &&
      segOk(rlA, rrA) &&
      (!moved || (segOk(flA, frA) && segOk(rlB, rrB))) &&
      isElevatedPolygonCovered(
        sidewalkIndex,
        roadSurfaceIndex,
        makeClosedQuad(flB, frB, rrA, rlA),
        expectedRoadY,
        expectedLayer,
        support,
        includeEstimatedSidewalks,
      )
    );
  }
  if (
    !segOk(flA, flB) ||
    !segOk(frA, frB) ||
    !segOk(rlA, rlB) ||
    !segOk(rrA, rrB) ||
    !segOk(flB, frB) ||
    !segOk(rlB, rrB) ||
    !segOk(rlB, flB) ||
    !segOk(rrB, frB)
  ) {
    return false;
  }
  if (
    (moved || headingChanged) &&
    (!segOk(flA, frA) || !segOk(rlA, rrA) || !segOk(rlA, flA) || !segOk(rrA, frA))
  ) {
    return false;
  }
  if (!headingChanged) {
    const swept = convexHullPolygon([flA, frA, rrA, rlA, flB, frB, rrB, rlB]);
    return (
      swept !== null &&
      isElevatedPolygonCovered(
        sidewalkIndex,
        roadSurfaceIndex,
        swept,
        expectedRoadY,
        expectedLayer,
        support,
        includeEstimatedSidewalks,
      )
    );
  }
  return checkRotatingSweep([
    [hl, hw],
    [hl, -hw],
    [-hl, -hw],
    [-hl, hw],
  ]);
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
