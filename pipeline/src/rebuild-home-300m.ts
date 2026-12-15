// Pure offline builder for the 300 m real-world neighborhood package.
// Reads ONLY committed inputs in pipeline/data/home-300m/ and src/world/data/homeNeighborhood.georef.json.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  convexPiecesUnionArea,
  convexSurfacePieces,
  createPitchedRoofPrism,
  isAxisAlignedRectangle,
  pitchedRoofSliceAt,
  pointInPolygon,
  polygonsOf,
  renderedBuildingElementTopElevation,
  renderedRoofAllowance,
  ringWithoutClosure,
  signedRingArea,
  surfaceArea,
  surfaceAreaIntersects,
  surfaceBounds,
  surfaceCentroid,
  surfaceIntersectionArea,
  surfaceIntersects,
  surfacePairIntersectionUnionArea,
  surfaceToConvexPieces,
  surfaceUnionArea,
  surfaceUnionMetrics,
  triangulateSimplePolygon,
  validateSurfaceGeometry,
  type PitchedRoofPrism,
  type VerticalMassingElement,
} from "../../src/world/geometry";
import { LIFE_DIMENSIONS, type LifeKind } from "../../src/engine/life/dimensions";
import { buildLifeGraph } from "../../src/engine/life/graph";
import {
  buildRoutingNetwork,
  createSignalConnectorEntrySResolver,
  HOME_SIGNAL_INTERSECTION,
  laneReverseYieldMinS,
  sampleCurvePiece,
  samplePieceChain,
  type CurvePiece,
  type SignalIntersectionConfig,
} from "../../src/engine/life/routing";
import { PERIMETER_EXIT_FADE_TRAVEL_METRES } from "../../src/engine/life/simulation";
import {
  computeRoadJunctionHulls,
  createRoadSurfaceIndex,
  dedupeConsecutivePolylinePoints,
  isElevatedFootprintStepSupported,
  isRaisedRoadDeck,
  offsetPolyline,
  planRaisedSidewalks,
  planStructureSidewalks,
  raisedSidewalkSegmentStrips,
  resolveRoadStructure,
  ribbonQuadToTriangulatedPolygons,
  ROAD_VEHICLE_CLEARANCE_METRES,
  roadDisplayElevation,
  roadSurfaceRenderElevation,
  SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
  WORLD_GROUND_SURFACE_Y,
} from "../../src/engine/world/streetStyling";
import {
  minDistanceToPolygon,
  planMassing,
  type PlannedMassingItem,
} from "../../src/world/enrichment/planMassing";
import { G1_PACKAGE_SHA256, type EnrichmentLayer } from "../../src/world/enrichment/schema";
import { parseWorldPackage } from "../../src/world/package";
import { parsePackageGeoreference } from "../../src/world/packageGeoreference";
import type {
  Building,
  LinearRing,
  PolygonGeometry,
  Position2,
  RoadSegment,
  SurfaceGeometry,
  WorldData,
  WorldPackage,
  WorldSourceMetadata,
} from "../../src/world/schema";
import { validateWorld } from "../../src/world/validate";
import { assessWallHeight } from "../../src/world/wallHeight";
import {
  conflationBuildingsOverlap,
  conflateWorlds,
  type ConflationBuildingVolume,
  type ConflationOptions,
  type ConflationResult,
  type ConflationRule,
} from "./conflate";
import { CLIP_SNAP_GRID_METRES, expandConvexPolygon, subtractConvexBlockers } from "./clip-polygon";
import { stableLocalId } from "./identity";
import { decodeHomeSource } from "./home-source-offsets";
import type { GeodeticPoint } from "../../src/geo/enu";
import {
  normalizeGeoJsonSource,
  type GeoJsonFeature,
  type GeoJsonFeatureCollection,
} from "./normalize";
import { osmOverpassToGeoJsonWithDiagnostics, type OsmOverpassSnapshot } from "./osm";

const PRE_PR_HOME_58_SHA256 = "29ff79f01050d310f13d61aebe0bfd3b7b4c8cca9b3706da37cccaaffd2af4ac";
const PRE_PR_FOCAL_BUILDINGS_SHA256 =
  "87e1a6afedc88d05bc19ec4eb2955197f80da8accbd383f042a164ca43dd1bf8";
const PRE_PR_GEOREF_ORIGIN_SHA256 =
  "4771a38dee0f7b198589babfc1371690a27efbb1edaa66a44402461731413acd";
const DATASET_REVISION = "h6-osm-overture-focal-300m-2026-12-02";
const EXPECTED_OSM_SNAPSHOT_SOURCE = "OpenStreetMap API v0.6 map.json";
const EXPECTED_OSM_SNAPSHOT_LICENCE = "ODbL-1.0";
const DISK_RADIUS_METRES = 300;
const HOME_EXCLUSION_RADIUS_METRES = 12;
const OPEN_BUILDINGS_MIN_CONFIDENCE = 0.7;
const OPEN_BUILDINGS_MAX_CONFIDENCE = 1;
const ROAD_OVERLAP_FRACTION_CAP = 0.35;
const BRIDGE_SIDEWALK_OVERLAP_AREA_EPSILON_M2 = 1e-4;
const ALLEY_LANE_OVERLAP_AREA_MIN_M2 = 1.0;
const LANE_GRID_CELL_METRES = 24;
const BRIDGE_UNDER_CLEARANCE_METRES = 1.1;
const BRIDGE_OVER_CLEARANCE_METRES = 4.5;
const ROAD_CLIP_CLEARANCE_METRES = 0.05;
const ROAD_CLIP_MIN_RETAINED_FRACTION = 0.25;
const PARTY_WALL_TRIM_OVERLAP_FRACTION_MAX = 0.25;
const PARTY_WALL_TRIM_CLEARANCE_METRES = 0.02;
const PARTY_WALL_TRIM_MIN_CUMULATIVE_FRACTION = 0.5;
const RECOVERED_MIN_AREA_M2 = 14;
const RECOVERED_MIN_WIDTH_METRES = 1.8;
const RECOVERED_MIN_NECK_METRES = 0.5;
const PARTY_WALL_TRIM_MAX_ITERATIONS = 12;
const DEFAULT_MAX_ESTIMATED_BUILDING_HEIGHT_METRES = 17.2;
const VEHICLE_KINDS: readonly LifeKind[] = ["motorbike", "car", "bus", "tricycle", "bicycle"];
const CANONICAL_EXTRACTION_POLICY = {
  queryHalfSizeMetres: 350,
  retainDiskRadiusMetres: DISK_RADIUS_METRES,
  openBuildingsMinConfidence: OPEN_BUILDINGS_MIN_CONFIDENCE,
  roadQuarantineRule:
    "centroidInsideRoad || unionRoadOverlapFraction >= 0.35 || bridgeSidewalkOverlapAreaM2 > 1e-4 || nonAlleyOrServiceVehicleLaneOrConnectorHit || (anyVehicleLaneOrConnectorHit && unionRoadOverlapAreaM2 >= 1.0)",
  roadClipRecovery: {
    clearanceMetres: ROAD_CLIP_CLEARANCE_METRES,
    minAreaM2: RECOVERED_MIN_AREA_M2,
    minRetainedFraction: ROAD_CLIP_MIN_RETAINED_FRACTION,
    minOrientedWidthMetres: RECOVERED_MIN_WIDTH_METRES,
    minLocalNeckMetres: RECOVERED_MIN_NECK_METRES,
    snapGridMetres: CLIP_SNAP_GRID_METRES,
  },
  partyWallTrimRecovery: {
    maxOverlapFraction: PARTY_WALL_TRIM_OVERLAP_FRACTION_MAX,
    clearanceMetres: PARTY_WALL_TRIM_CLEARANCE_METRES,
    minAreaM2: RECOVERED_MIN_AREA_M2,
    minCumulativeRetainedFraction: PARTY_WALL_TRIM_MIN_CUMULATIVE_FRACTION,
    minOrientedWidthMetres: RECOVERED_MIN_WIDTH_METRES,
    minLocalNeckMetres: RECOVERED_MIN_NECK_METRES,
    snapGridMetres: CLIP_SNAP_GRID_METRES,
  },
  homeExclusionRadiusMetres: HOME_EXCLUSION_RADIUS_METRES,
  precedence: ["survey", "osm", "overture", "open_buildings"],
};

function maxEstimatedBuildingHeight(enrichment: EnrichmentLayer): number {
  const { levelsWeights, roofWeights, floorHeight } = enrichment.generator.massing;
  let maxLevels = 1;
  for (let i = 0; i < levelsWeights.length; i += 1) {
    if ((levelsWeights[i] ?? 0) > 0) maxLevels = i + 1;
  }
  let maxRoofHeight = 0.16;
  if ((roofWeights.corrugated ?? 0) > 0) maxRoofHeight = Math.max(maxRoofHeight, 4.0);
  if ((roofWeights.terrace_tum ?? 0) > 0) maxRoofHeight = Math.max(maxRoofHeight, 2.26);
  return maxLevels * floorHeight + maxRoofHeight;
}

interface StripTriangle {
  pts: [Position2, Position2, Position2];
  bounds: ReturnType<typeof surfaceBounds>;
  ys?: [number, number, number];
}

export interface RoadStrip {
  roadId: string;
  structure: "surface" | "bridge" | "tunnel";
  surfaceKind?: "carriageway" | "bridge_sidewalk";
  deckY: number;
  minDeckY?: number;
  maxDeckY?: number;
  substrateY?: number;
  bounds: ReturnType<typeof surfaceBounds>;
  polygon: PolygonGeometry;
  triangles: StripTriangle[];
}

interface RoadIntrusionInfo {
  centroidInside: boolean;
  totalOverlapArea: number;
  overlapFraction: number;
  bridgeSidewalkOverlapArea: number;
}

interface VehicleLaneSample {
  id: number;
  x0: number;
  z0: number;
  a0: number;
  x1: number;
  z1: number;
  a1: number;
  pad: number;
  alignedLine: boolean;
  polygon: PolygonGeometry | null;
  kind: LifeKind;
  isAlley: boolean;
  structure: "surface" | "bridge" | "tunnel";
  minDeckY: number;
  maxDeckY: number;
  bounds: ReturnType<typeof surfaceBounds>;
}

const MAX_VEHICLE_LINEAR_SPAN_METRES = 24;
const MAX_VEHICLE_CURVE_STEP_METRES = 1.6;
const MAX_VEHICLE_SLOPE_STEP_METRES = 0.8;
const MIN_VEHICLE_CURVE_STEP_METRES = 0.05;
const MAX_VEHICLE_SWEEP_ANGLE_DELTA_RAD = 0.08;

function orientedBoxCorners(
  cx: number,
  cz: number,
  angle: number,
  halfLength: number,
  halfWidth: number,
): Position2[] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const fx = c * halfLength;
  const fz = s * halfLength;
  const sx = -s * halfWidth;
  const sz = c * halfWidth;
  return [
    [cx + fx + sx, cz + fz + sz],
    [cx + fx - sx, cz + fz - sz],
    [cx - fx - sx, cz - fz - sz],
    [cx - fx + sx, cz - fz + sz],
  ];
}

function convexHull2d(points: readonly Position2[]): Position2[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const unique: Position2[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const pt = sorted[i]!;
    const prev = unique[unique.length - 1];
    if (!prev || (pt[0] - prev[0]) ** 2 + (pt[1] - prev[1]) ** 2 > 1e-18) {
      unique.push(pt);
    }
  }
  if (unique.length < 3) return unique;
  const cross = (a: Position2, b: Position2, c: Position2) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const lower: Position2[] = [];
  for (let i = 0; i < unique.length; i++) {
    const pt = unique[i]!;
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2]!, lower[lower.length - 1]!, pt) <= 1e-9
    ) {
      lower.pop();
    }
    lower.push(pt);
  }
  const upper: Position2[] = [];
  for (let i = unique.length - 1; i >= 0; i -= 1) {
    const pt = unique[i]!;
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2]!, upper[upper.length - 1]!, pt) <= 1e-9
    ) {
      upper.pop();
    }
    upper.push(pt);
  }
  lower.pop();
  upper.pop();
  for (let i = 0; i < upper.length; i++) lower.push(upper[i]!);
  return lower;
}

function wrapAngleDelta(a: number, b: number): number {
  let d = (b - a + Math.PI) % (Math.PI * 2);
  if (d < 0) d += Math.PI * 2;
  return d - Math.PI;
}

function materializeVehicleLanePolygon(sample: VehicleLaneSample): PolygonGeometry | null {
  if (sample.polygon) return sample.polygon;
  const dims = LIFE_DIMENSIONS[sample.kind];
  let hull: Position2[];
  if (sample.alignedLine) {
    const c = Math.cos(sample.a0);
    const s = Math.sin(sample.a0);
    const fx = c * dims.halfLength;
    const fz = s * dims.halfLength;
    const sx = -s * dims.halfWidth;
    const sz = c * dims.halfWidth;
    hull = [
      [sample.x1 + fx + sx, sample.z1 + fz + sz],
      [sample.x1 + fx - sx, sample.z1 + fz - sz],
      [sample.x0 - fx - sx, sample.z0 - fz - sz],
      [sample.x0 - fx + sx, sample.z0 - fz + sz],
    ];
  } else {
    const hl = dims.halfLength + sample.pad;
    const hw = dims.halfWidth + sample.pad;
    hull = convexHull2d([
      ...orientedBoxCorners(sample.x0, sample.z0, sample.a0, hl, hw),
      ...orientedBoxCorners(sample.x1, sample.z1, sample.a1, hl, hw),
    ]);
    if (hull.length < 3) return null;
  }
  const polygon: PolygonGeometry = { type: "Polygon", coordinates: [[...hull, hull[0]!]] };
  sample.polygon = polygon;
  return polygon;
}

interface FilterStats {
  features: {
    input: number;
    belowMinConfidence: number;
    normalizedInput: number;
  };
  input: number;
  kept: number;
  clippedRecovered: number;
  partyWallTrimmed: number;
  dropped: {
    outside300m: number;
    invalidGeometry: number;
    roadIntrusion: number;
    focalOverlap: number;
    homeExclusion: number;
  };
}

function sha256(text: string | Buffer) {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
}

// One nanometre covers the measured host libm variation in the ECEF → ENU projection.
export const HOST_FLOAT_NOISE_TOLERANCE_METRES = 1e-9;

export function packagesMatchWithinFloatNoise(pinned: unknown, rebuilt: WorldPackage): boolean {
  const isProjected = ({ provenance: { source } }: Pick<Building, "provenance">) =>
    source === "osm" || source === "overture" || source === "open_buildings";
  type PackagePath = readonly (string | number)[];
  const isProjectedVertex = (path: PackagePath) => {
    const [root, collection, index, ...fields] = path;
    if (root !== "world" || collection !== "buildings" || typeof index !== "number") return false;
    const building = rebuilt.world.buildings[index];
    if (!building || !isProjected(building)) return false;
    let shape = building.geometry;
    if (fields[0] === "parts") {
      const part = typeof fields[1] === "number" ? building.parts?.[fields[1]] : undefined;
      if (!part || !isProjected(part)) return false;
      shape = part.geometry;
      fields.splice(0, 2);
    }
    const [geometry, coordinates, ...indices] = fields;
    const dimensions = shape.type === "Polygon" ? 2 : 3;
    return (
      geometry === "geometry" &&
      coordinates === "coordinates" &&
      indices.length === dimensions &&
      indices.every((i) => typeof i === "number")
    );
  };
  const matches = (a: unknown, b: unknown, path: PackagePath = []): boolean => {
    if (typeof a === "number") return Number.isFinite(a) && a === b;
    if (a === null || typeof a !== "object") return a === b;
    if (b === null || typeof b !== "object") return false;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      if (isProjectedVertex(path)) {
        for (let i = 0; i < b.length; i += 1) {
          if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return false;
          if (Math.abs(b[i] - a[i]) > HOST_FLOAT_NOISE_TOLERANCE_METRES) return false;
        }
        return true;
      }
      return b.every((v, i) => matches(a[i], v, [...path, i]));
    }
    const entries = Object.entries(a);
    const other = Object.entries(b);
    return (
      entries.length === other.length &&
      entries.every(([k, v], i) => k === other[i]![0] && matches(v, other[i]![1], [...path, k]))
    );
  };
  return matches(pinned, rebuilt);
}

export function hashEnrichmentMassingInputs(enrichment: EnrichmentLayer): string {
  return sha256(
    canonicalJson({
      generator: enrichment.generator,
      buildingFacts: enrichment.buildingFacts,
    }),
  );
}

function hashGeorefOrigin(origin: {
  latitude: number;
  longitude: number;
  altitude?: number;
}): string {
  const clean = (value: number) => (Object.is(value, -0) ? 0 : value);
  return sha256(
    canonicalJson({
      latitude: clean(origin.latitude),
      longitude: clean(origin.longitude),
      ...(origin.altitude === undefined ? {} : { altitude: clean(origin.altitude) }),
    }),
  );
}

function makeBounds(points: readonly Position2[]): ReturnType<typeof surfaceBounds> {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minZ, maxX, maxZ };
}

function ensureCcwOpen(ring: readonly Position2[]): Position2[] {
  const open =
    ring.length > 1 &&
    Math.hypot(ring[0]![0] - ring.at(-1)![0], ring[0]![1] - ring.at(-1)![1]) <= 1e-9
      ? ring.slice(0, -1)
      : [...ring];
  return signedRingArea(open) < 0 ? [...open].reverse() : open;
}

function cleanConvexPoly(pts: readonly Position2[]): Position2[] {
  const out: Position2[] = [];
  for (const pt of pts) {
    const prev = out.at(-1);
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-9) {
      out.push(pt);
    }
  }
  if (
    out.length > 1 &&
    Math.hypot(out[0]![0] - out.at(-1)![0], out[0]![1] - out.at(-1)![1]) <= 1e-9
  ) {
    out.pop();
  }
  if (out.length < 3 || Math.abs(signedRingArea(out)) <= 1e-9) return [];
  return out;
}

function clipConvexHalfPlane(
  poly: readonly Position2[],
  a: Position2,
  b: Position2,
  keepLeft: boolean,
): Position2[] {
  if (poly.length < 3) return [];
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const sideVal = (p: Position2) => dx * (p[1] - a[1]) - dz * (p[0] - a[0]);
  const isIn = (v: number) => (keepLeft ? v >= -1e-10 : v <= 1e-10);
  const out: Position2[] = [];
  for (let i = 0; i < poly.length; i += 1) {
    const prev = poly[(i - 1 + poly.length) % poly.length]!;
    const cur = poly[i]!;
    const vPrev = sideVal(prev);
    const vCur = sideVal(cur);
    const inPrev = isIn(vPrev);
    const inCur = isIn(vCur);
    const crossEdge = () => {
      const denom = vPrev - vCur;
      if (Math.abs(denom) <= 1e-14) return cur;
      const t = Math.max(0, Math.min(1, vPrev / denom));
      return [prev[0] + t * (cur[0] - prev[0]), prev[1] + t * (cur[1] - prev[1])] as Position2;
    };
    if (inCur) {
      if (!inPrev) out.push(crossEdge());
      out.push(cur);
    } else if (inPrev) {
      out.push(crossEdge());
    }
  }
  return cleanConvexPoly(out);
}

function clipTriangleMinY(
  pts: readonly [Position2, Position2, Position2],
  ys: readonly [number, number, number],
  minY: number,
): Position2[] {
  if (Math.min(ys[0], ys[1], ys[2]) >= minY - 1e-9) return [...pts];
  if (Math.max(ys[0], ys[1], ys[2]) < minY - 1e-9) return [];
  const poly = [
    { pt: pts[0], y: ys[0] },
    { pt: pts[1], y: ys[1] },
    { pt: pts[2], y: ys[2] },
  ];
  const out: Array<{ pt: Position2; y: number }> = [];
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const aIn = a.y >= minY - 1e-9;
    const bIn = b.y >= minY - 1e-9;
    const intersect = () => {
      const denom = b.y - a.y;
      const t = Math.abs(denom) <= 1e-12 ? 0.5 : Math.max(0, Math.min(1, (minY - a.y) / denom));
      return {
        pt: [a.pt[0] + (b.pt[0] - a.pt[0]) * t, a.pt[1] + (b.pt[1] - a.pt[1]) * t] as Position2,
        y: minY,
      };
    };
    if (aIn && bIn) {
      out.push(b);
    } else if (aIn && !bIn) {
      out.push(intersect());
    } else if (!aIn && bIn) {
      out.push(intersect());
      out.push(b);
    }
  }
  return cleanConvexPoly(out.map((item) => item.pt));
}

function interpolateTriangleY(
  pts: readonly [Position2, Position2, Position2],
  ys: readonly [number, number, number],
  p: Position2,
): number {
  const [a, b, c] = pts;
  const det = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
  if (Math.abs(det) <= 1e-12) return Math.max(ys[0], ys[1], ys[2]);
  const w0 = ((b[1] - c[1]) * (p[0] - c[0]) + (c[0] - b[0]) * (p[1] - c[1])) / det;
  const w1 = ((c[1] - a[1]) * (p[0] - c[0]) + (a[0] - c[0]) * (p[1] - c[1])) / det;
  const w2 = 1 - w0 - w1;
  return w0 * ys[0] + w1 * ys[1] + w2 * ys[2];
}

function subtractTriangleFromConvex(
  convex: readonly Position2[],
  tri: readonly [Position2, Position2, Position2],
): Position2[][] {
  const outsidePieces: Position2[][] = [];
  let remaining = [...convex];
  for (let i = 0; i < 3; i += 1) {
    const edgeA = tri[i]!;
    const edgeB = tri[(i + 1) % 3]!;
    const outside = clipConvexHalfPlane(remaining, edgeA, edgeB, false);
    if (outside.length >= 3) outsidePieces.push(outside);
    remaining = clipConvexHalfPlane(remaining, edgeA, edgeB, true);
    if (remaining.length < 3) break;
  }
  return outsidePieces;
}

function ringCoveredByStrips(ring: LinearRing, strips: readonly RoadStrip[]): number {
  const ringArea = Math.abs(signedRingArea(ring));
  if (ringArea <= 1e-9) return 0;
  let uncovered = triangulateSimplePolygon(ring)
    .map((tri) => ensureCcwOpen(tri))
    .filter((tri) => tri.length >= 3 && Math.abs(signedRingArea(tri)) > 1e-9);
  for (const strip of strips) {
    for (const sTri of strip.triangles) {
      if (uncovered.length === 0) break;
      const nextUncovered: Position2[][] = [];
      for (const piece of uncovered) {
        if (!boundsOverlap(makeBounds(piece), sTri.bounds)) {
          nextUncovered.push(piece);
          continue;
        }
        nextUncovered.push(...subtractTriangleFromConvex(piece, sTri.pts));
      }
      uncovered = nextUncovered;
    }
  }
  const uncoveredArea = uncovered.reduce((sum, piece) => sum + Math.abs(signedRingArea(piece)), 0);
  return Math.max(0, Math.min(ringArea, ringArea - uncoveredArea));
}

function buildSurfaceTriangles(geometry: SurfaceGeometry): StripTriangle[] {
  const triangles: StripTriangle[] = [];
  for (const poly of polygonsOf(geometry)) {
    const [outer, ...holes] = poly.coordinates;
    if (!outer || outer.length < 4 || Math.abs(signedRingArea(outer)) <= 1e-6) continue;
    let pieces: Position2[][] = triangulateSimplePolygon(outer)
      .map((tri) => ensureCcwOpen(tri))
      .filter((tri) => tri.length === 3 && Math.abs(signedRingArea(tri)) > 1e-8);
    for (const hole of holes) {
      if (hole.length < 4 || Math.abs(signedRingArea(hole)) <= 1e-6) continue;
      const holeTris = triangulateSimplePolygon(hole)
        .map((tri) => ensureCcwOpen(tri))
        .filter((tri) => tri.length === 3 && Math.abs(signedRingArea(tri)) > 1e-8);
      for (const hTri of holeTris) {
        const hBounds = makeBounds(hTri);
        const hTuple = hTri as [Position2, Position2, Position2];
        const next: Position2[][] = [];
        for (const piece of pieces) {
          if (!boundsOverlap(makeBounds(piece), hBounds)) {
            next.push(piece);
            continue;
          }
          for (const sub of subtractTriangleFromConvex(piece, hTuple)) {
            for (let k = 1; k < sub.length - 1; k += 1) {
              const tri = ensureCcwOpen([sub[0]!, sub[k]!, sub[k + 1]!]);
              if (tri.length === 3 && Math.abs(signedRingArea(tri)) > 1e-8) next.push(tri);
            }
          }
        }
        pieces = next;
        if (pieces.length === 0) break;
      }
    }
    for (const piece of pieces) {
      const pts = piece as [Position2, Position2, Position2];
      triangles.push({ pts, bounds: makeBounds(pts) });
    }
  }
  return triangles;
}

interface BuildingBridgeVolume {
  partId?: string;
  geometry: SurfaceGeometry;
  bounds: ReturnType<typeof surfaceBounds>;
  baseY: number;
  topY: number;
  eaveY?: number;
  roofPrism?: PitchedRoofPrism;
  triangles?: StripTriangle[];
}

function buildingBridgeVolumes(
  building: Building,
  maxEstimatedHeight = DEFAULT_MAX_ESTIMATED_BUILDING_HEIGHT_METRES,
): BuildingBridgeVolume[] {
  const fallbackBaseY = building.baseElevation ?? 0;
  if (building.parts?.length) {
    return building.parts.map((part) =>
      renderedElementVolume(
        part,
        fallbackBaseY,
        building.roofColor,
        part.localId,
        maxEstimatedHeight,
      ),
    );
  }
  return [
    renderedElementVolume(
      building,
      fallbackBaseY,
      building.roofColor,
      undefined,
      maxEstimatedHeight,
    ),
  ];
}

function volumeForClearanceEnvelope(
  vol: BuildingBridgeVolume,
  minClearY: number,
  maxClearY: number,
): BuildingBridgeVolume | null {
  if (vol.topY < minClearY || vol.baseY > maxClearY) return null;
  if (!vol.roofPrism) return vol;
  const eaveY = vol.eaveY ?? vol.topY;
  if (eaveY > vol.baseY + 1e-4 && eaveY >= minClearY) return vol;
  const sliceY = Math.max(vol.roofPrism.eaveY, minClearY);
  const sliced = pitchedRoofSliceAt(vol.roofPrism, sliceY);
  if (!sliced) return null;
  return {
    ...(vol.partId ? { partId: vol.partId } : {}),
    geometry: sliced,
    bounds: surfaceBounds(sliced),
    baseY: vol.baseY,
    topY: vol.topY,
    ...(vol.eaveY !== undefined ? { eaveY: vol.eaveY } : {}),
    ...(vol.roofPrism ? { roofPrism: vol.roofPrism } : {}),
  };
}

function clipStripToVolumes(
  strip: RoadStrip,
  collidingVolumes: BuildingBridgeVolume[],
): RoadStrip | null {
  const clippedTriangles: StripTriangle[] = [];
  for (const volume of collidingVolumes) {
    if (!boundsOverlap(volume.bounds, strip.bounds)) continue;
    const volTris = (volume.triangles ??= buildSurfaceTriangles(volume.geometry));
    for (const sTri of strip.triangles) {
      let basePoly: Position2[] = sTri.pts;
      if (
        strip.surfaceKind === "bridge_sidewalk" &&
        sTri.ys &&
        Math.max(...sTri.ys) > Math.min(...sTri.ys) + 1e-6
      ) {
        basePoly = clipTriangleMinY(
          sTri.pts,
          sTri.ys,
          volume.baseY - SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
        );
        if (basePoly.length < 3) continue;
      }
      for (const vTri of volTris) {
        if (!boundsOverlap(sTri.bounds, vTri.bounds)) continue;
        let clipped: Position2[] = basePoly;
        for (let i = 0; i < 3; i += 1) {
          clipped = clipConvexHalfPlane(clipped, vTri.pts[i]!, vTri.pts[(i + 1) % 3]!, true);
          if (clipped.length < 3) break;
        }
        if (clipped.length < 3) continue;
        for (let k = 1; k < clipped.length - 1; k += 1) {
          const tri = ensureCcwOpen([clipped[0]!, clipped[k]!, clipped[k + 1]!]);
          if (tri.length === 3 && Math.abs(signedRingArea(tri)) > 1e-8) {
            const pts = tri as [Position2, Position2, Position2];
            clippedTriangles.push({ pts, bounds: makeBounds(pts) });
          }
        }
      }
    }
  }
  if (clippedTriangles.length === 0) return null;
  return { ...strip, triangles: clippedTriangles };
}

function pushStripPolygon(
  strips: RoadStrip[],
  roadId: string,
  structure: "surface" | "bridge" | "tunnel",
  deckY: number,
  polygon: PolygonGeometry,
  precomputedTriangles?: ReadonlyArray<[Position2, Position2, Position2]>,
  surfaceKind: "carriageway" | "bridge_sidewalk" = "carriageway",
) {
  const outer = polygon.coordinates[0];
  if (!outer || outer.length < 4 || Math.abs(signedRingArea(outer)) <= 1e-6) return;
  const rawTriangles = precomputedTriangles ?? triangulateSimplePolygon(outer);
  const triangles = rawTriangles
    .map((tri) => ensureCcwOpen([...tri]) as [Position2, Position2, Position2])
    .filter((tri) => tri.length === 3 && Math.abs(signedRingArea(tri)) > 1e-8)
    .map((pts) => ({ pts, bounds: makeBounds(pts) }));
  if (triangles.length === 0) return;
  strips.push({
    roadId,
    structure,
    surfaceKind,
    deckY,
    bounds: surfaceBounds(polygon),
    polygon,
    triangles,
  });
}

export function buildRoadStrips(roads: readonly RoadSegment[]): RoadStrip[] {
  const strips: RoadStrip[] = [];
  for (const road of roads) {
    const structure = resolveRoadStructure(road);
    const deckY = roadDisplayElevation(road);
    if (structure === "tunnel" && deckY + ROAD_VEHICLE_CLEARANCE_METRES < WORLD_GROUND_SURFACE_Y) {
      continue;
    }
    const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
    if (pts.length < 2 || !road.carriagewayWidth || road.carriagewayWidth <= 0) {
      continue;
    }
    const halfWidth = road.carriagewayWidth / 2;
    const left = offsetPolyline(pts, halfWidth);
    const right = offsetPolyline(pts, -halfWidth);
    for (let i = 0; i < pts.length - 1; i += 1) {
      for (const { polygon, triangles } of ribbonQuadToTriangulatedPolygons(
        left[i]!,
        left[i + 1]!,
        right[i + 1]!,
        right[i]!,
      )) {
        pushStripPolygon(strips, road.localId, structure, deckY, polygon, triangles);
      }
    }
  }
  for (const piece of planStructureSidewalks(roads)) {
    if (
      piece.structure === "tunnel" &&
      piece.renderY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES < WORLD_GROUND_SURFACE_Y
    ) {
      continue;
    }
    pushStripPolygon(
      strips,
      piece.roadId,
      piece.structure,
      piece.renderY,
      piece.polygon,
      piece.triangles,
      "bridge_sidewalk",
    );
  }
  const elevatedSurfaceRoadIds = new Set(
    roads
      .filter(
        (road) =>
          resolveRoadStructure(road) === "surface" &&
          isRaisedRoadDeck(road.elevationLayer ?? 0, roadSurfaceRenderElevation(road)),
      )
      .map((road) => road.localId),
  );
  if (elevatedSurfaceRoadIds.size > 0) {
    const elevatedSurfaceWorld: WorldData = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "elevated-surface-sidewalks",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: false,
        chunks: [],
        assetHashes: {},
        licences: [],
        sources: [],
        coverage: { quality: "inferred", sourceCount: 1 },
      },
      roads: [...roads],
      buildings: [],
      lots: [],
    };
    for (const run of planRaisedSidewalks(elevatedSurfaceWorld).runs) {
      if (!elevatedSurfaceRoadIds.has(run.roadId) || run.points.length < 2) continue;
      const curbFrac = run.width > 1e-6 ? run.curbWidth / run.width : 0;
      for (let i = 0; i < run.points.length - 1; i += 1) {
        const p0 = run.points[i]!;
        const p1 = run.points[i + 1]!;
        for (const quad of raisedSidewalkSegmentStrips(p0, p1, curbFrac)) {
          const emittedTris: Array<{
            pts: [Position2, Position2, Position2];
            ys: [number, number, number];
          }> = [
            { pts: [quad.a0, quad.a1, quad.b1], ys: [quad.yA0, quad.yA1, quad.yB1] },
            { pts: [quad.a0, quad.b1, quad.b0], ys: [quad.yA0, quad.yB1, quad.yB0] },
          ];
          for (const tri of emittedTris) {
            const area2 = signedRingArea(tri.pts);
            if (Math.abs(area2) <= 1e-8) continue;
            const orderedPts: [Position2, Position2, Position2] =
              area2 >= 0
                ? [tri.pts[0], tri.pts[1], tri.pts[2]]
                : [tri.pts[0], tri.pts[2], tri.pts[1]];
            const orderedYs: [number, number, number] =
              area2 >= 0 ? [tri.ys[0], tri.ys[1], tri.ys[2]] : [tri.ys[0], tri.ys[2], tri.ys[1]];
            const triMinY = Math.min(orderedYs[0], orderedYs[1], orderedYs[2]);
            const triMaxY = Math.max(orderedYs[0], orderedYs[1], orderedYs[2]);
            const triBounds = makeBounds(orderedPts);
            const polygon: PolygonGeometry = {
              type: "Polygon",
              coordinates: [[orderedPts[0], orderedPts[1], orderedPts[2], orderedPts[0]]],
            };
            strips.push({
              roadId: run.roadId,
              structure: "surface",
              surfaceKind: "bridge_sidewalk",
              deckY: triMaxY,
              minDeckY: triMinY,
              maxDeckY: triMaxY,
              substrateY: run.substrateY,
              bounds: triBounds,
              polygon,
              triangles: [{ pts: orderedPts, bounds: triBounds, ys: orderedYs }],
            });
          }
        }
      }
    }
  }
  for (const hull of computeRoadJunctionHulls(roads)) {
    const structure = resolveRoadStructure(hull.dominantRoad);
    const deckY = roadDisplayElevation(hull.dominantRoad);
    if (structure === "tunnel" && deckY + ROAD_VEHICLE_CLEARANCE_METRES < WORLD_GROUND_SURFACE_Y) {
      continue;
    }
    pushStripPolygon(strips, hull.dominantRoad.localId, structure, deckY, hull.polygon);
  }
  return strips;
}

export function buildVehicleLaneSamples(
  roads: readonly RoadSegment[],
  options?: { signalIntersection?: SignalIntersectionConfig },
) {
  const activeRoads = roads.filter((road) => {
    if (resolveRoadStructure(road) !== "tunnel") return true;
    return (
      roadSurfaceRenderElevation(road) + ROAD_VEHICLE_CLEARANCE_METRES >= WORLD_GROUND_SURFACE_Y
    );
  });
  const roadById = new Map(activeRoads.map((road) => [road.localId, road]));
  const roadWorld: WorldData = {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "road-quarantine-probe",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: [],
      sources: [],
      coverage: { quality: "inferred", sourceCount: 1 },
    },
    roads: [...activeRoads],
    buildings: [],
    lots: [],
  };
  const graph = buildLifeGraph(roadWorld);
  const resolveConnectorEntryS = createSignalConnectorEntrySResolver(
    graph,
    options?.signalIntersection,
  );
  const routing = buildRoutingNetwork(
    graph,
    () => true,
    200,
    roadWorld,
    undefined,
    resolveConnectorEntryS,
  );
  const roadSurfaceIndex = createRoadSurfaceIndex(roadWorld);
  const grid = new Map<string, VehicleLaneSample[]>();
  const pose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  let nextSampleId = 0;

  const insertSweptSpan = (
    x0: number,
    z0: number,
    a0: number,
    x1: number,
    z1: number,
    a1: number,
    pad: number,
    kind: LifeKind,
    halfLength: number,
    halfWidth: number,
    isAlley: boolean,
    structure: "surface" | "bridge" | "tunnel",
    minDeckY: number,
    maxDeckY: number,
    alignedLine: boolean,
  ) => {
    let minX: number;
    let maxX: number;
    let minZ: number;
    let maxZ: number;
    if (alignedLine) {
      const c0 = Math.abs(Math.cos(a0));
      const s0 = Math.abs(Math.sin(a0));
      const ex = c0 * halfLength + s0 * halfWidth;
      const ez = s0 * halfLength + c0 * halfWidth;
      minX = Math.min(x0, x1) - ex;
      maxX = Math.max(x0, x1) + ex;
      minZ = Math.min(z0, z1) - ez;
      maxZ = Math.max(z0, z1) + ez;
    } else {
      const hl = halfLength + pad;
      const hw = halfWidth + pad;
      const ex0 = Math.abs(Math.cos(a0)) * hl + Math.abs(Math.sin(a0)) * hw;
      const ez0 = Math.abs(Math.sin(a0)) * hl + Math.abs(Math.cos(a0)) * hw;
      const ex1 = Math.abs(Math.cos(a1)) * hl + Math.abs(Math.sin(a1)) * hw;
      const ez1 = Math.abs(Math.sin(a1)) * hl + Math.abs(Math.cos(a1)) * hw;
      minX = Math.min(x0 - ex0, x1 - ex1);
      maxX = Math.max(x0 + ex0, x1 + ex1);
      minZ = Math.min(z0 - ez0, z1 - ez1);
      maxZ = Math.max(z0 + ez0, z1 + ez1);
    }
    const sample: VehicleLaneSample = {
      id: nextSampleId++,
      x0,
      z0,
      a0,
      x1,
      z1,
      a1,
      pad,
      alignedLine,
      polygon: null,
      kind,
      isAlley,
      structure,
      minDeckY,
      maxDeckY,
      bounds: { minX, minZ, maxX, maxZ },
    };
    const gx0 = Math.floor(minX / LANE_GRID_CELL_METRES);
    const gx1 = Math.floor(maxX / LANE_GRID_CELL_METRES);
    const gz0 = Math.floor(minZ / LANE_GRID_CELL_METRES);
    const gz1 = Math.floor(maxZ / LANE_GRID_CELL_METRES);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const key = `${gx}:${gz}`;
        const bucket = grid.get(key);
        if (bucket) bucket.push(sample);
        else grid.set(key, [sample]);
      }
    }
  };

  const pieceAt = (pieces: readonly CurvePiece[], midS: number): CurvePiece | undefined => {
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (midS >= piece.sStart - 1e-6 && midS <= piece.sEnd + 1e-6) return piece;
    }
    return pieces[pieces.length - 1];
  };

  const insertChainSweeps = (
    pieces: readonly CurvePiece[],
    startS: number,
    endS: number,
    kind: LifeKind,
    dims: (typeof LIFE_DIMENSIONS)[LifeKind],
    isAlley: boolean,
    structure: "surface" | "bridge" | "tunnel",
    deckYAt: (s: number) => number,
    angleOverrideAt?: (s: number, sampledAngle: number) => number,
    extraAnchors: readonly number[] = [],
  ) => {
    const rawAnchors = [startS, endS];
    for (const piece of pieces) {
      if (piece.sEnd > startS + 1e-6 && piece.sEnd < endS - 1e-6) {
        rawAnchors.push(piece.sEnd);
      }
    }
    for (const anchor of extraAnchors) {
      if (anchor > startS + 1e-6 && anchor < endS - 1e-6) {
        rawAnchors.push(anchor);
      }
    }
    rawAnchors.sort((a, b) => a - b);
    const anchors: number[] = [];
    for (const a of rawAnchors) {
      if (anchors.length === 0 || a - anchors[anchors.length - 1]! > 1e-6) anchors.push(a);
    }
    if (anchors.length === 0) return;

    const sampleStation = (piece: CurvePiece | undefined, s: number) => {
      if (piece) sampleCurvePiece(piece, s - piece.sStart, pose);
      else samplePieceChain(pieces, s, pose);
      return {
        s,
        x: pose.x,
        z: pose.z,
        tx: pose.tx,
        tz: pose.tz,
        angle: angleOverrideAt ? angleOverrideAt(s, pose.angle) : pose.angle,
        deckY: deckYAt(s),
      };
    };

    if (anchors.length === 1) {
      const st = sampleStation(pieceAt(pieces, anchors[0]!), anchors[0]!);
      insertSweptSpan(
        st.x,
        st.z,
        st.angle,
        st.x,
        st.z,
        st.angle,
        0,
        kind,
        dims.halfLength,
        dims.halfWidth,
        isAlley,
        structure,
        st.deckY,
        st.deckY,
        true,
      );
      return;
    }

    const emitSubdividedSpan = (
      piece: CurvePiece | undefined,
      st0: ReturnType<typeof sampleStation>,
      st1: ReturnType<typeof sampleStation>,
    ) => {
      const dA = wrapAngleDelta(st0.angle, st1.angle);
      const geomDA = wrapAngleDelta(Math.atan2(st0.tz, st0.tx), Math.atan2(st1.tz, st1.tx));
      const absDA = Math.abs(dA);
      const absGeomDA = Math.abs(geomDA);
      if (
        st1.s - st0.s > MIN_VEHICLE_CURVE_STEP_METRES &&
        Math.max(absDA, absGeomDA) > MAX_VEHICLE_SWEEP_ANGLE_DELTA_RAD
      ) {
        const mid = sampleStation(piece, (st0.s + st1.s) * 0.5);
        emitSubdividedSpan(piece, st0, mid);
        emitSubdividedSpan(piece, mid, st1);
        return;
      }
      const ds = Math.max(0, st1.s - st0.s);
      const radius = Math.hypot(dims.halfLength, dims.halfWidth);
      let pad: number;
      if (piece?.kind === 0 && absDA <= 1e-9) {
        pad = 0;
      } else if (absGeomDA >= Math.PI / 2 || absDA >= Math.PI / 2) {
        pad = 0.5 * ds + radius * Math.min(2, absDA);
      } else {
        const denom = st0.tx * st1.tz - st0.tz * st1.tx;
        if (Math.abs(denom) <= 1e-7) {
          pad = ds * absGeomDA + radius * absDA;
        } else {
          const dx = st1.x - st0.x;
          const dz = st1.z - st0.z;
          const u = (dx * st1.tz - dz * st1.tx) / denom;
          const v = (st0.tx * dz - st0.tz * dx) / denom;
          if (u > 0 && v > 0) {
            const qx = st0.x + u * st0.tx;
            const qz = st0.z + u * st0.tz;
            const sagitta =
              0.5 * Math.hypot(qx - (st0.x + st1.x) * 0.5, qz - (st0.z + st1.z) * 0.5);
            if (absDA <= 1e-9) {
              pad = sagitta;
            } else {
              const chord = Math.hypot(dx, dz);
              const rotErr = (radius * absDA * absDA) / 8;
              const asym = Math.abs(Math.sqrt(v) - Math.sqrt(u)) / (Math.sqrt(v) + Math.sqrt(u));
              const paramErr = (asym + (absDA * absDA) / 12) * chord;
              pad = rotErr + sagitta + paramErr;
            }
          } else {
            pad = 0.5 * ds + radius * Math.min(2, absDA);
          }
        }
      }
      insertSweptSpan(
        st0.x,
        st0.z,
        st0.angle,
        st1.x,
        st1.z,
        st1.angle,
        pad,
        kind,
        dims.halfLength,
        dims.halfWidth,
        isAlley,
        structure,
        Math.min(st0.deckY, st1.deckY),
        Math.max(st0.deckY, st1.deckY),
        false,
      );
    };

    for (let i = 0; i < anchors.length - 1; i += 1) {
      const segA = anchors[i]!;
      const segB = anchors[i + 1]!;
      const p = pieceAt(pieces, (segA + segB) * 0.5);
      const deckA = deckYAt(segA);
      const deckB = deckYAt(segB);
      const sloped = Math.abs(deckB - deckA) > 0.1;
      if (p?.kind === 0 && !angleOverrideAt && !sloped) {
        const subCount = Math.max(1, Math.ceil((segB - segA) / MAX_VEHICLE_LINEAR_SPAN_METRES));
        for (let k = 0; k < subCount; k += 1) {
          const s0 = k === 0 ? segA : segA + ((segB - segA) * k) / subCount;
          const s1 = k + 1 === subCount ? segB : segA + ((segB - segA) * (k + 1)) / subCount;
          sampleCurvePiece(p, s0 - p.sStart, pose);
          const x0 = pose.x;
          const z0 = pose.z;
          const angle = pose.angle;
          sampleCurvePiece(p, s1 - p.sStart, pose);
          const d0 = deckYAt(s0);
          const d1 = deckYAt(s1);
          insertSweptSpan(
            x0,
            z0,
            angle,
            pose.x,
            pose.z,
            angle,
            0,
            kind,
            dims.halfLength,
            dims.halfWidth,
            isAlley,
            structure,
            Math.min(d0, d1),
            Math.max(d0, d1),
            true,
          );
        }
        continue;
      }
      const step = sloped ? MAX_VEHICLE_SLOPE_STEP_METRES : MAX_VEHICLE_CURVE_STEP_METRES;
      const subCount = Math.max(1, Math.ceil((segB - segA) / step));
      let prev = sampleStation(p, segA);
      for (let k = 1; k <= subCount; k += 1) {
        const next = sampleStation(
          p,
          k === subCount ? segB : segA + ((segB - segA) * k) / subCount,
        );
        emitSubdividedSpan(p, prev, next);
        prev = next;
      }
    }
  };

  for (const kind of VEHICLE_KINDS) {
    const dims = LIFE_DIMENSIONS[kind];
    const kr = routing.forKind(kind);
    const minIncomingEntryS = new Float64Array(routing.dCount).fill(Infinity);
    const maxIncomingEntryS = new Float64Array(routing.dCount).fill(-Infinity);
    const maxOutgoingFromS = new Float64Array(routing.dCount).fill(-Infinity);
    const minOutgoingFromS = new Float64Array(routing.dCount).fill(Infinity);
    const connMetaMap = new Map<
      number,
      {
        isAlley: boolean;
        structure: "surface" | "bridge" | "tunnel";
        fromDeckY: number;
        toDeckY: number;
      }
    >();
    for (let d = 0; d < routing.dCount; d++) {
      if (!kr.suitableDir[d]) continue;
      const lane = kr.lanes[d]!;
      const edge = graph.edges[lane.edgeId]!;
      const edgeRoad = roadById.get(edge.roadId);
      const structure: "surface" | "bridge" | "tunnel" = edgeRoad
        ? resolveRoadStructure(edgeRoad)
        : "surface";
      const deckY = edgeRoad ? roadSurfaceRenderElevation(edgeRoad) : 0.02;
      const isAlley = edge.roadClass === "alley" || edge.roadClass === "service";
      for (const link of kr.transitions[d] ?? []) {
        if (!kr.suitableDir[link.toDId]) continue;
        if (link.fromS > maxOutgoingFromS[d]!) maxOutgoingFromS[d] = link.fromS;
        if (link.fromS < minOutgoingFromS[d]!) minOutgoingFromS[d] = link.fromS;
        if (link.entryS < minIncomingEntryS[link.toDId]!) {
          minIncomingEntryS[link.toDId] = link.entryS;
        }
        if (link.entryS > maxIncomingEntryS[link.toDId]!) {
          maxIncomingEntryS[link.toDId] = link.entryS;
        }
        const toEdge = graph.edges[kr.lanes[link.toDId]!.edgeId]!;
        const toRoad = roadById.get(toEdge.roadId);
        const toStructure: "surface" | "bridge" | "tunnel" = toRoad
          ? resolveRoadStructure(toRoad)
          : "surface";
        const toDeckY = toRoad ? roadSurfaceRenderElevation(toRoad) : 0.02;
        const linkAlley =
          isAlley && (toEdge.roadClass === "alley" || toEdge.roadClass === "service");
        const linkStructure: "surface" | "bridge" | "tunnel" =
          structure === toStructure
            ? structure
            : structure === "tunnel" || toStructure === "tunnel"
              ? "tunnel"
              : "surface";
        connMetaMap.set(link.connectorId, {
          isAlley: linkAlley,
          structure: linkStructure,
          fromDeckY: deckY,
          toDeckY,
        });
      }
    }
    const spawnableSet = new Set(kr.spawnableDIds);
    for (let d = 0; d < routing.dCount; d++) {
      if (!kr.suitableDir[d]) continue;
      const lane = kr.lanes[d]!;
      const edge = graph.edges[lane.edgeId]!;
      const edgeRoad = roadById.get(edge.roadId);
      const structure: "surface" | "bridge" | "tunnel" = edgeRoad
        ? resolveRoadStructure(edgeRoad)
        : "surface";
      const deckY = edgeRoad ? roadSurfaceRenderElevation(edgeRoad) : 0.02;
      const isAlley = edge.roadClass === "alley" || edge.roadClass === "service";
      let startS = minIncomingEntryS[d]!;
      if (lane.isPerimeterEntry && lane.portalEntryS < startS) startS = lane.portalEntryS;
      if (spawnableSet.has(d)) {
        const minFromS = Math.min(lane.length, minOutgoingFromS[d]!);
        const spawnMinS = Math.max(0.2, lane.trimStart + dims.halfLength + 0.35);
        const spawnMaxS = Math.min(lane.exitS - 0.5, minFromS - dims.halfLength - 0.35);
        if (spawnMaxS > spawnMinS && spawnMinS < startS) startS = spawnMinS;
      }
      if (!Number.isFinite(startS)) startS = lane.trimStart;
      let endS = maxOutgoingFromS[d]!;
      if (lane.isPerimeterExit) {
        const fadeBaseS = Math.min(lane.length, Math.max(lane.exitS, maxIncomingEntryS[d]!));
        let fadeEndS = Math.min(lane.length, fadeBaseS + PERIMETER_EXIT_FADE_TRAVEL_METRES);
        if (edgeRoad && isRaisedRoadDeck(edgeRoad.elevationLayer, deckY) && fadeEndS > fadeBaseS) {
          const prevPose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
          const nextPose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
          samplePieceChain(lane.pieces, fadeBaseS, prevPose);
          let supportedS = fadeBaseS;
          for (let s = fadeBaseS + 0.05; ; s += 0.05) {
            const ds = Math.min(s, fadeEndS);
            samplePieceChain(lane.pieces, ds, nextPose);
            if (
              !isElevatedFootprintStepSupported(
                null,
                roadSurfaceIndex,
                prevPose.x,
                prevPose.z,
                prevPose.tx,
                prevPose.tz,
                nextPose.x,
                nextPose.z,
                nextPose.tx,
                nextPose.tz,
                dims.halfLength,
                dims.halfWidth,
                deckY,
                edgeRoad.elevationLayer,
                "carriageway",
              )
            ) {
              break;
            }
            supportedS = ds;
            prevPose.x = nextPose.x;
            prevPose.z = nextPose.z;
            prevPose.tx = nextPose.tx;
            prevPose.tz = nextPose.tz;
            if (ds >= fadeEndS) break;
          }
          fadeEndS = supportedS;
        }
        if (fadeEndS > endS) endS = fadeEndS;
      }
      if (!Number.isFinite(endS)) endS = lane.length - lane.trimEnd;
      startS = Math.max(0, startS);
      endS = Math.min(lane.length, endS);
      if (endS < startS) continue;
      const forwardStartS = startS;
      const minBackS = laneReverseYieldMinS(lane, routing.physicalDeg, dims.halfLength);
      const forwardStartPose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
      const isRaisedDeck = Boolean(edgeRoad && isRaisedRoadDeck(edgeRoad.elevationLayer, deckY));
      if (minBackS < forwardStartS) {
        if (edgeRoad && isRaisedDeck) {
          samplePieceChain(lane.pieces, forwardStartS, forwardStartPose);
          const prevPose = { ...forwardStartPose };
          const nextPose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
          let supportedBackS = forwardStartS;
          for (let s = forwardStartS - 0.06; ; s -= 0.06) {
            const ds = Math.max(minBackS, s);
            samplePieceChain(lane.pieces, ds, nextPose);
            if (
              !isElevatedFootprintStepSupported(
                null,
                roadSurfaceIndex,
                prevPose.x,
                prevPose.z,
                forwardStartPose.tx,
                forwardStartPose.tz,
                nextPose.x,
                nextPose.z,
                forwardStartPose.tx,
                forwardStartPose.tz,
                dims.halfLength,
                dims.halfWidth,
                deckY,
                edgeRoad.elevationLayer,
                "carriageway",
              )
            ) {
              break;
            }
            supportedBackS = ds;
            prevPose.x = nextPose.x;
            prevPose.z = nextPose.z;
            if (ds <= minBackS) break;
          }
          startS = supportedBackS;
        } else {
          startS = minBackS;
        }
      }
      insertChainSweeps(
        lane.pieces,
        startS,
        endS,
        kind,
        dims,
        isAlley,
        structure,
        () => deckY,
        isRaisedDeck
          ? (ds, sampledAngle) => (ds < forwardStartS ? forwardStartPose.angle : sampledAngle)
          : undefined,
        isRaisedDeck ? [forwardStartS] : [],
      );
    }
    for (const [connId, meta] of connMetaMap) {
      const conn = routing.connectors[connId];
      if (!conn || conn.length <= 0) continue;
      const interpolateDeckY = conn.length > 0 && Math.abs(meta.toDeckY - meta.fromDeckY) > 1e-6;
      insertChainSweeps(
        conn.pieces,
        0,
        conn.length,
        kind,
        dims,
        meta.isAlley,
        meta.structure,
        (ds) =>
          interpolateDeckY
            ? meta.fromDeckY + (meta.toDeckY - meta.fromDeckY) * (ds / conn.length)
            : meta.fromDeckY,
      );
    }
  }
  return grid;
}

function intersectsDisk300(geometry: SurfaceGeometry): boolean {
  return polygonsOf(geometry).some(
    (polygon) => minDistanceToPolygon([0, 0], polygon) <= DISK_RADIUS_METRES,
  );
}

function boundsOverlap(
  a: ReturnType<typeof surfaceBounds>,
  b: ReturnType<typeof surfaceBounds>,
): boolean {
  return !(a.maxX < b.minX || b.maxX < a.minX || a.maxZ < b.minZ || b.maxZ < a.minZ);
}

function unionVolumeBounds(
  volumes: readonly BuildingBridgeVolume[],
  fallback: ReturnType<typeof surfaceBounds>,
) {
  if (volumes.length === 0) return fallback;
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const vol of volumes) {
    if (vol.bounds.minX < minX) minX = vol.bounds.minX;
    if (vol.bounds.minZ < minZ) minZ = vol.bounds.minZ;
    if (vol.bounds.maxX > maxX) maxX = vol.bounds.maxX;
    if (vol.bounds.maxZ > maxZ) maxZ = vol.bounds.maxZ;
  }
  return { minX, minZ, maxX, maxZ };
}

export function measureRoadIntrusion(
  building: Building,
  roadStrips: readonly RoadStrip[],
  maxEstimatedHeight = DEFAULT_MAX_ESTIMATED_BUILDING_HEIGHT_METRES,
  explicitVolumes?: readonly BuildingBridgeVolume[],
): RoadIntrusionInfo {
  const volumes = explicitVolumes
    ? [...explicitVolumes]
    : buildingBridgeVolumes(building, maxEstimatedHeight);
  const hasParts = Boolean(building.parts?.length || explicitVolumes);
  const preBounds = hasParts
    ? unionVolumeBounds(volumes, surfaceBounds(building.geometry))
    : surfaceBounds(building.geometry);
  const hasSlopedOverlappingStrip = roadStrips.some(
    (strip) =>
      boundsOverlap(preBounds, strip.bounds) &&
      (strip.maxDeckY ?? strip.deckY) > (strip.minDeckY ?? strip.deckY) + 1e-6,
  );
  const useVolumeClipping =
    hasParts || volumes.some((v) => Boolean(v.roofPrism)) || hasSlopedOverlappingStrip;
  const bounds = preBounds;
  const { area, centroid } = hasParts
    ? surfaceUnionMetrics(volumes.map((v) => v.geometry))
    : { area: surfaceArea(building.geometry), centroid: surfaceCentroid(building.geometry) };
  const centroidOnBuildingSurface = volumes.some((v) =>
    polygonsOf(v.geometry).some((poly) => pointInPolygon(centroid, poly)),
  );
  let centroidInside = false;
  const hittingStrips: RoadStrip[] = [];
  const hittingBridgeSidewalkStrips: RoadStrip[] = [];
  const clippedPartTriangles: StripTriangle[] = [];
  const clippedBridgeSidewalkTriangles: StripTriangle[] = [];

  for (const strip of roadStrips) {
    if (!boundsOverlap(bounds, strip.bounds)) continue;
    const stripMinDeckY = strip.minDeckY ?? strip.deckY;
    const stripMaxDeckY = strip.maxDeckY ?? strip.deckY;
    const stripBottomRefY =
      strip.substrateY !== undefined ? Math.min(strip.substrateY, stripMinDeckY) : stripMinDeckY;
    const clearanceBottomY = stripBottomRefY - BRIDGE_UNDER_CLEARANCE_METRES;
    const clearanceTopY =
      strip.surfaceKind === "bridge_sidewalk"
        ? stripMaxDeckY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES
        : strip.structure === "tunnel"
          ? stripMaxDeckY + ROAD_VEHICLE_CLEARANCE_METRES
          : stripMaxDeckY + BRIDGE_OVER_CLEARANCE_METRES;
    const collidingVolumes: BuildingBridgeVolume[] = [];
    for (const v of volumes) {
      const active = volumeForClearanceEnvelope(v, clearanceBottomY, clearanceTopY);
      if (active && boundsOverlap(active.bounds, strip.bounds)) {
        collidingVolumes.push(active);
      }
    }
    if (collidingVolumes.length === 0) continue;
    if (centroidOnBuildingSurface && pointInPolygon(centroid, strip.polygon)) {
      const centroidMinBaseY =
        strip.surfaceKind === "bridge_sidewalk" &&
        stripMaxDeckY > stripMinDeckY + 1e-6 &&
        strip.triangles[0]?.ys
          ? interpolateTriangleY(strip.triangles[0].pts, strip.triangles[0].ys, centroid) +
            SIDEWALK_PEDESTRIAN_HEADROOM_METRES
          : clearanceTopY;
      if (
        collidingVolumes.some(
          (v) =>
            v.baseY <= centroidMinBaseY + 1e-9 &&
            polygonsOf(v.geometry).some((poly) => pointInPolygon(centroid, poly)),
        )
      ) {
        centroidInside = true;
      }
    }
    if (!useVolumeClipping) {
      hittingStrips.push(strip);
      if (strip.surfaceKind === "bridge_sidewalk") {
        hittingBridgeSidewalkStrips.push(strip);
      }
    } else {
      const clipped = clipStripToVolumes(strip, collidingVolumes);
      if (clipped) {
        clippedPartTriangles.push(...clipped.triangles);
        if (strip.surfaceKind === "bridge_sidewalk") {
          clippedBridgeSidewalkTriangles.push(...clipped.triangles);
        }
      }
    }
  }
  const measureUnclippedStripsArea = (strips: readonly RoadStrip[]) => {
    if (strips.length === 0) return 0;
    let coveredArea = 0;
    for (const poly of polygonsOf(building.geometry)) {
      const [outer, ...holes] = poly.coordinates;
      if (!outer) continue;
      let covered = ringCoveredByStrips(outer, strips);
      for (const hole of holes) {
        covered -= ringCoveredByStrips(hole, strips);
      }
      coveredArea += Math.max(0, covered);
    }
    return coveredArea;
  };
  const totalOverlapArea = !useVolumeClipping
    ? measureUnclippedStripsArea(hittingStrips)
    : clippedPartTriangles.length > 0
      ? convexPiecesUnionArea(clippedPartTriangles.map((t) => t.pts))
      : 0;
  const bridgeSidewalkOverlapArea = !useVolumeClipping
    ? measureUnclippedStripsArea(hittingBridgeSidewalkStrips)
    : clippedBridgeSidewalkTriangles.length > 0
      ? convexPiecesUnionArea(clippedBridgeSidewalkTriangles.map((t) => t.pts))
      : 0;
  const overlapFraction = area > 0 ? Math.min(1, totalOverlapArea / area) : 0;
  return { centroidInside, totalOverlapArea, overlapFraction, bridgeSidewalkOverlapArea };
}

export function checkVehicleLaneIntrusion(
  building: Building,
  sampleGrid: ReadonlyMap<string, readonly VehicleLaneSample[]>,
  maxEstimatedHeight = DEFAULT_MAX_ESTIMATED_BUILDING_HEIGHT_METRES,
  explicitVolumes?: readonly BuildingBridgeVolume[],
): { hitsNonAlley: boolean; hitsAny: boolean } {
  const volumes = explicitVolumes
    ? [...explicitVolumes]
    : buildingBridgeVolumes(building, maxEstimatedHeight);
  const bounds =
    building.parts?.length || explicitVolumes
      ? unionVolumeBounds(volumes, surfaceBounds(building.geometry))
      : surfaceBounds(building.geometry);
  const gx0 = Math.floor(bounds.minX / LANE_GRID_CELL_METRES);
  const gx1 = Math.floor(bounds.maxX / LANE_GRID_CELL_METRES);
  const gz0 = Math.floor(bounds.minZ / LANE_GRID_CELL_METRES);
  const gz1 = Math.floor(bounds.maxZ / LANE_GRID_CELL_METRES);
  const seen = new Set<number>();
  let hitsAny = false;

  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gz = gz0; gz <= gz1; gz++) {
      for (const sample of sampleGrid.get(`${gx}:${gz}`) ?? []) {
        if (seen.has(sample.id)) continue;
        seen.add(sample.id);
        if (!boundsOverlap(bounds, sample.bounds)) continue;
        const dims = LIFE_DIMENSIONS[sample.kind];
        const clearanceBottomY = sample.minDeckY - BRIDGE_UNDER_CLEARANCE_METRES;
        const clearanceTopY =
          sample.structure === "tunnel"
            ? sample.maxDeckY + dims.height
            : sample.maxDeckY + Math.max(BRIDGE_OVER_CLEARANCE_METRES, dims.height);
        for (const vol of volumes) {
          const active = volumeForClearanceEnvelope(vol, clearanceBottomY, clearanceTopY);
          if (!active || !boundsOverlap(active.bounds, sample.bounds)) {
            continue;
          }
          const samplePolygon = materializeVehicleLanePolygon(sample);
          if (samplePolygon && surfaceIntersects(samplePolygon, active.geometry)) {
            hitsAny = true;
            if (!sample.isAlley) return { hitsNonAlley: true, hitsAny: true };
            break;
          }
        }
      }
    }
  }
  return { hitsNonAlley: false, hitsAny };
}

function hashFocalBuildings(buildings: readonly Building[]): string {
  const sorted = [...buildings].sort((a, b) => a.localId.localeCompare(b.localId));
  return sha256(JSON.stringify(sorted));
}

function buildingGeometries(building: Building): SurfaceGeometry[] {
  return building.parts?.length
    ? [building.geometry, ...building.parts.map((part) => part.geometry)]
    : [building.geometry];
}

function hitsProtectedFocal(
  building: Building,
  focalBounds: ReadonlyArray<{
    geometry: SurfaceGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }>,
): boolean {
  for (const geometry of buildingGeometries(building)) {
    const bounds = surfaceBounds(geometry);
    for (const focal of focalBounds) {
      if (!boundsOverlap(bounds, focal.bounds)) continue;
      if (surfaceIntersectionArea(geometry, focal.geometry) > 1e-4) return true;
    }
  }
  return false;
}

function withinHomeExclusion(building: Building): boolean {
  return buildingGeometries(building).some((geometry) =>
    polygonsOf(geometry).some(
      (poly) => minDistanceToPolygon([0, 0], poly) <= HOME_EXCLUSION_RADIUS_METRES,
    ),
  );
}

function withInferredGeometryAttribute(building: Building, geometry: SurfaceGeometry): Building {
  return {
    ...building,
    geometry,
    attributes: {
      ...(building.attributes ?? {}),
      geometry: { ...building.provenance, quality: "inferred" },
    },
  };
}

function passesStrictZeroRoadIntrusion(
  building: Building,
  roadStrips: readonly RoadStrip[],
  laneSamples: ReadonlyMap<string, readonly VehicleLaneSample[]>,
  maxEstimatedHeight: number,
  explicitVolumes?: readonly BuildingBridgeVolume[],
): boolean {
  const roadInfo = measureRoadIntrusion(building, roadStrips, maxEstimatedHeight, explicitVolumes);
  if (
    roadInfo.centroidInside ||
    roadInfo.totalOverlapArea > BRIDGE_SIDEWALK_OVERLAP_AREA_EPSILON_M2 ||
    roadInfo.bridgeSidewalkOverlapArea > BRIDGE_SIDEWALK_OVERLAP_AREA_EPSILON_M2
  ) {
    return false;
  }
  const laneHit = checkVehicleLaneIntrusion(
    building,
    laneSamples,
    maxEstimatedHeight,
    explicitVolumes,
  );
  return !laneHit.hitsNonAlley && !laneHit.hitsAny;
}

function collectCollidingRoadAndLaneBlockers(
  building: Building,
  roadStrips: readonly RoadStrip[],
  laneSamples: ReadonlyMap<string, readonly VehicleLaneSample[]>,
  maxEstimatedHeight: number,
  rejectNonSurfaceStructures = false,
): Position2[][] | null {
  const volumes = buildingBridgeVolumes(building, maxEstimatedHeight);
  const bounds = unionVolumeBounds(volumes, surfaceBounds(building.geometry));
  const blockers: Position2[][] = [];

  for (const strip of roadStrips) {
    if (!boundsOverlap(bounds, strip.bounds)) continue;
    const stripMinDeckY = strip.minDeckY ?? strip.deckY;
    const stripMaxDeckY = strip.maxDeckY ?? strip.deckY;
    const stripBottomRefY =
      strip.substrateY !== undefined ? Math.min(strip.substrateY, stripMinDeckY) : stripMinDeckY;
    const clearanceBottomY = stripBottomRefY - BRIDGE_UNDER_CLEARANCE_METRES;
    const clearanceTopY =
      strip.surfaceKind === "bridge_sidewalk"
        ? stripMaxDeckY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES
        : strip.structure === "tunnel"
          ? stripMaxDeckY + ROAD_VEHICLE_CLEARANCE_METRES
          : stripMaxDeckY + BRIDGE_OVER_CLEARANCE_METRES;
    const collidingVolumes = volumes
      .map((v) => volumeForClearanceEnvelope(v, clearanceBottomY, clearanceTopY))
      .filter((v): v is BuildingBridgeVolume =>
        Boolean(v && boundsOverlap(v.bounds, strip.bounds)),
      );
    if (collidingVolumes.length === 0) continue;

    const isNonSurfaceStructure =
      strip.structure !== "surface" || strip.surfaceKind === "bridge_sidewalk";
    for (const sTri of strip.triangles) {
      if (!boundsOverlap(bounds, sTri.bounds)) continue;
      if (
        strip.surfaceKind === "bridge_sidewalk" &&
        sTri.ys &&
        Math.max(...sTri.ys) > Math.min(...sTri.ys) + 1e-6
      ) {
        const minBaseY = Math.min(...collidingVolumes.map((v) => v.baseY));
        const sliced = clipTriangleMinY(
          sTri.pts,
          sTri.ys,
          minBaseY - SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
        );
        if (sliced.length >= 3) {
          if (
            rejectNonSurfaceStructures &&
            isNonSurfaceStructure &&
            collidingVolumes.some((v) =>
              surfaceIntersects(v.geometry, {
                type: "Polygon",
                coordinates: [[...sliced, sliced[0]!]],
              }),
            )
          ) {
            return null;
          }
          blockers.push(sliced);
        }
      } else {
        if (
          rejectNonSurfaceStructures &&
          isNonSurfaceStructure &&
          collidingVolumes.some((v) =>
            surfaceIntersects(v.geometry, {
              type: "Polygon",
              coordinates: [[...sTri.pts, sTri.pts[0]!]],
            }),
          )
        ) {
          return null;
        }
        blockers.push([...sTri.pts]);
      }
    }
  }

  const gx0 = Math.floor(bounds.minX / LANE_GRID_CELL_METRES);
  const gx1 = Math.floor(bounds.maxX / LANE_GRID_CELL_METRES);
  const gz0 = Math.floor(bounds.minZ / LANE_GRID_CELL_METRES);
  const gz1 = Math.floor(bounds.maxZ / LANE_GRID_CELL_METRES);
  const seen = new Set<number>();

  for (let gx = gx0; gx <= gx1; gx += 1) {
    for (let gz = gz0; gz <= gz1; gz += 1) {
      for (const sample of laneSamples.get(`${gx}:${gz}`) ?? []) {
        if (seen.has(sample.id)) continue;
        seen.add(sample.id);
        if (!boundsOverlap(bounds, sample.bounds)) continue;
        const dims = LIFE_DIMENSIONS[sample.kind];
        const clearanceBottomY = sample.minDeckY - BRIDGE_UNDER_CLEARANCE_METRES;
        const clearanceTopY =
          sample.structure === "tunnel"
            ? sample.maxDeckY + dims.height
            : sample.maxDeckY + Math.max(BRIDGE_OVER_CLEARANCE_METRES, dims.height);
        for (const vol of volumes) {
          const active = volumeForClearanceEnvelope(vol, clearanceBottomY, clearanceTopY);
          if (!active || !boundsOverlap(active.bounds, sample.bounds)) continue;
          const samplePolygon = materializeVehicleLanePolygon(sample);
          if (samplePolygon && surfaceIntersects(samplePolygon, active.geometry)) {
            if (rejectNonSurfaceStructures && sample.structure !== "surface") return null;
            const open = ringWithoutClosure(samplePolygon.coordinates[0] ?? []);
            if (open.length >= 3) blockers.push(open);
            break;
          }
        }
      }
    }
  }

  return blockers;
}

export function tryRecoverRoadClippedBuilding(
  building: Building,
  roadStrips: readonly RoadStrip[],
  laneSamples: ReadonlyMap<string, readonly VehicleLaneSample[]>,
  focalBounds: ReadonlyArray<{
    geometry: SurfaceGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }>,
  maxEstimatedHeight = DEFAULT_MAX_ESTIMATED_BUILDING_HEIGHT_METRES,
): Building | null {
  if (building.hidden || building.parts?.length) return null;
  const origArea = surfaceArea(building.geometry);
  if (origArea < RECOVERED_MIN_AREA_M2) return null;
  const rawBlockers = collectCollidingRoadAndLaneBlockers(
    building,
    roadStrips,
    laneSamples,
    maxEstimatedHeight,
    true,
  );
  if (!rawBlockers || rawBlockers.length === 0) return null;
  const expandedBlockers = rawBlockers.map((b) =>
    expandConvexPolygon(b, ROAD_CLIP_CLEARANCE_METRES),
  );
  const clipped = subtractConvexBlockers(building.geometry, expandedBlockers, {
    rawBlockers,
    minComponentArea: RECOVERED_MIN_AREA_M2,
    minComponentWidth: RECOVERED_MIN_WIDTH_METRES,
    minComponentNeck: RECOVERED_MIN_NECK_METRES,
  });
  if (
    !clipped ||
    clipped.keptArea < RECOVERED_MIN_AREA_M2 ||
    clipped.keptArea < origArea * ROAD_CLIP_MIN_RETAINED_FRACTION ||
    !intersectsDisk300(clipped.geometry)
  ) {
    return null;
  }
  const candidate = withInferredGeometryAttribute(building, clipped.geometry);
  if (hitsProtectedFocal(candidate, focalBounds) || withinHomeExclusion(candidate)) {
    return null;
  }
  if (!passesStrictZeroRoadIntrusion(candidate, roadStrips, laneSamples, maxEstimatedHeight)) {
    return null;
  }
  return candidate;
}

interface PartyWallTrimResult {
  tiers: Building[][];
  trimmedTierCounts: number[];
  trimmedAgainstById: Map<string, string[]>;
}

/**
 * Cascade-safe pre-conflation party-wall trim: freezes priority on raw valid geometry, trims only
 * against finalized non-suppressed survivors, and enforces the cumulative Stage 1+2 area floor.
 */
export function applyPartyWallTrim(
  baseTiers: readonly (readonly Building[])[],
  rawOrigAreaById: ReadonlyMap<string, number>,
  suppressedIds: ReadonlySet<string>,
  requiredReviewPairKeys: ReadonlySet<string>,
  roadStrips: readonly RoadStrip[],
  laneSamples: ReadonlyMap<string, readonly VehicleLaneSample[]>,
  focalBounds: ReadonlyArray<{
    geometry: SurfaceGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }>,
  maxEstimatedHeight = DEFAULT_MAX_ESTIMATED_BUILDING_HEIGHT_METRES,
): PartyWallTrimResult {
  const pairKey = (a: string, b: string) => (a < b ? `${a}::${b}` : `${b}::${a}`);
  const orderedEntries: Array<{ tierIndex: number; building: Building; origArea: number }> = [];
  baseTiers.forEach((tierBuildings, tierIndex) => {
    for (const building of tierBuildings) {
      orderedEntries.push({
        tierIndex,
        building,
        origArea: rawOrigAreaById.get(building.localId) ?? surfaceArea(building.geometry),
      });
    }
  });
  orderedEntries.sort(
    (a, b) =>
      a.tierIndex - b.tierIndex ||
      b.origArea - a.origArea ||
      a.building.localId.localeCompare(b.building.localId),
  );

  const acceptedSurvivors: Array<{
    building: Building;
    bounds: ReturnType<typeof surfaceBounds>;
    volumes: BuildingBridgeVolume[];
    pieces: Position2[][];
  }> = [];
  const trimmedById = new Map<string, Building>();
  const trimmedTierCounts = baseTiers.map(() => 0);
  const trimmedAgainstById = new Map<string, string[]>();

  const pushSurvivor = (building: Building) => {
    const volumes = buildingBridgeVolumes(building, maxEstimatedHeight);
    acceptedSurvivors.push({
      building,
      bounds: unionVolumeBounds(volumes, surfaceBounds(building.geometry)),
      volumes,
      pieces: polygonsOf(building.geometry).flatMap((poly) => convexSurfacePieces(poly)),
    });
  };

  for (const entry of orderedEntries) {
    const b = entry.building;
    if (b.hidden || suppressedIds.has(b.localId)) continue;
    if (entry.tierIndex === 0 || b.parts?.length) {
      pushSurvivor(b);
      continue;
    }

    const bVolumes = buildingBridgeVolumes(b, maxEstimatedHeight);
    const bBounds = unionVolumeBounds(bVolumes, surfaceBounds(b.geometry));
    const bStage1Area = surfaceArea(b.geometry);

    let hasHeavyConflict = false;
    const partyWallBlockers: typeof acceptedSurvivors = [];
    for (const survivor of acceptedSurvivors) {
      if (!boundsOverlap(bBounds, survivor.bounds)) continue;
      const verticalHit = bVolumes.some((vb) =>
        survivor.volumes.some((vs) => verticalRangesOverlap(vb.baseY, vb.topY, vs.baseY, vs.topY)),
      );
      if (!verticalHit) continue;
      const ovArea = surfaceIntersectionArea(b.geometry, survivor.building.geometry);
      if (ovArea <= 1e-4) continue;
      if (
        requiredReviewPairKeys.has(pairKey(b.localId, survivor.building.localId)) ||
        ovArea / bStage1Area >= PARTY_WALL_TRIM_OVERLAP_FRACTION_MAX
      ) {
        hasHeavyConflict = true;
        break;
      }
      partyWallBlockers.push(survivor);
    }

    if (hasHeavyConflict) continue;
    if (partyWallBlockers.length === 0) {
      pushSurvivor(b);
      continue;
    }

    const totalRawOverlapArea =
      partyWallBlockers.length === 1
        ? surfaceIntersectionArea(b.geometry, partyWallBlockers[0]!.building.geometry)
        : surfacePairIntersectionUnionArea(
            partyWallBlockers.map((s) => [b.geometry, s.building.geometry] as const),
          );
    if (totalRawOverlapArea >= bStage1Area * PARTY_WALL_TRIM_OVERLAP_FRACTION_MAX) {
      continue;
    }

    const rawNeighborPieces = partyWallBlockers.flatMap((s) => s.pieces);
    const expandedNeighborPieces = rawNeighborPieces.map((p) =>
      expandConvexPolygon(p, PARTY_WALL_TRIM_CLEARANCE_METRES),
    );
    const roadBlockers = passesStrictZeroRoadIntrusion(
      b,
      roadStrips,
      laneSamples,
      maxEstimatedHeight,
    )
      ? []
      : collectCollidingRoadAndLaneBlockers(b, roadStrips, laneSamples, maxEstimatedHeight, true);
    if (!roadBlockers) continue;
    const expandedRoadBlockers = roadBlockers.map((p) =>
      expandConvexPolygon(p, ROAD_CLIP_CLEARANCE_METRES),
    );
    const clipped = subtractConvexBlockers(
      b.geometry,
      [...expandedNeighborPieces, ...expandedRoadBlockers],
      {
        rawBlockers: [...rawNeighborPieces, ...roadBlockers],
        minComponentArea: RECOVERED_MIN_AREA_M2,
        minComponentWidth: RECOVERED_MIN_WIDTH_METRES,
        minComponentNeck: RECOVERED_MIN_NECK_METRES,
      },
    );
    if (
      !clipped ||
      clipped.keptArea < RECOVERED_MIN_AREA_M2 ||
      clipped.keptArea < entry.origArea * PARTY_WALL_TRIM_MIN_CUMULATIVE_FRACTION ||
      !intersectsDisk300(clipped.geometry)
    ) {
      continue;
    }

    const candidate = withInferredGeometryAttribute(b, clipped.geometry);
    if (hitsProtectedFocal(candidate, focalBounds) || withinHomeExclusion(candidate)) {
      continue;
    }
    if (!passesStrictZeroRoadIntrusion(candidate, roadStrips, laneSamples, maxEstimatedHeight)) {
      continue;
    }
    const candBounds = surfaceBounds(candidate.geometry);
    const stillOverlapsSurvivor = acceptedSurvivors.some(
      (s) =>
        boundsOverlap(candBounds, s.bounds) &&
        surfaceIntersectionArea(candidate.geometry, s.building.geometry) > 1e-4,
    );
    if (stillOverlapsSurvivor) continue;

    trimmedById.set(b.localId, candidate);
    trimmedTierCounts[entry.tierIndex] = (trimmedTierCounts[entry.tierIndex] ?? 0) + 1;
    trimmedAgainstById.set(
      b.localId,
      partyWallBlockers.map((s) => s.building.localId),
    );
    pushSurvivor(candidate);
  }

  return {
    tiers: baseTiers.map((tier) => tier.map((b) => trimmedById.get(b.localId) ?? b)),
    trimmedTierCounts,
    trimmedAgainstById,
  };
}

function filterTier(
  buildings: readonly Building[],
  roadStrips: readonly RoadStrip[],
  laneSamples: ReadonlyMap<string, readonly VehicleLaneSample[]>,
  focalBounds: ReadonlyArray<{
    geometry: SurfaceGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }>,
  featureCounts: {
    input: number;
    belowMinConfidence: number;
    normalizedInput: number;
  },
  maxEstimatedHeight = DEFAULT_MAX_ESTIMATED_BUILDING_HEIGHT_METRES,
): { kept: Building[]; stats: FilterStats; rawOrigAreaById: Map<string, number> } {
  const ordered = [...buildings].sort((a, b) => a.localId.localeCompare(b.localId));
  const kept: Building[] = [];
  const rawOrigAreaById = new Map<string, number>();
  const stats: FilterStats = {
    features: { ...featureCounts },
    input: buildings.length,
    kept: 0,
    clippedRecovered: 0,
    partyWallTrimmed: 0,
    dropped: {
      outside300m: 0,
      invalidGeometry: 0,
      roadIntrusion: 0,
      focalOverlap: 0,
      homeExclusion: 0,
    },
  };

  for (const building of ordered) {
    const geometries = buildingGeometries(building);
    if (!geometries.some((geometry) => intersectsDisk300(geometry))) {
      stats.dropped.outside300m += 1;
      continue;
    }
    if (geometries.some((geometry) => validateSurfaceGeometry(geometry).length > 0)) {
      stats.dropped.invalidGeometry += 1;
      continue;
    }
    if (hitsProtectedFocal(building, focalBounds)) {
      stats.dropped.focalOverlap += 1;
      continue;
    }
    if (withinHomeExclusion(building)) {
      stats.dropped.homeExclusion += 1;
      continue;
    }
    const origArea = surfaceArea(building.geometry);
    const roadInfo = measureRoadIntrusion(building, roadStrips, maxEstimatedHeight);
    const laneHit = checkVehicleLaneIntrusion(building, laneSamples, maxEstimatedHeight);
    if (
      roadInfo.centroidInside ||
      roadInfo.overlapFraction >= ROAD_OVERLAP_FRACTION_CAP ||
      roadInfo.bridgeSidewalkOverlapArea > BRIDGE_SIDEWALK_OVERLAP_AREA_EPSILON_M2 ||
      laneHit.hitsNonAlley ||
      (laneHit.hitsAny && roadInfo.totalOverlapArea >= ALLEY_LANE_OVERLAP_AREA_MIN_M2)
    ) {
      const recovered = tryRecoverRoadClippedBuilding(
        building,
        roadStrips,
        laneSamples,
        focalBounds,
        maxEstimatedHeight,
      );
      if (recovered) {
        stats.clippedRecovered += 1;
        kept.push(recovered);
        rawOrigAreaById.set(building.localId, origArea);
      } else {
        stats.dropped.roadIntrusion += 1;
      }
      continue;
    }
    kept.push(building);
    rawOrigAreaById.set(building.localId, origArea);
  }

  stats.kept = kept.length;
  return { kept, stats, rawOrigAreaById };
}

function summarizeBuildings(buildings: readonly Building[]) {
  const ringCounts = { "0_180": 0, "180_280": 0, "280_300": 0, crossing_gt300_centroid: 0 };
  const ringAreasM2 = { "0_180": 0, "180_280": 0, "280_300": 0, crossing_gt300_centroid: 0 };
  const bySource: Record<string, number> = {};
  const quadrantsAll = { NE: 0, NW: 0, SE: 0, SW: 0 };
  const quadrantsCore180 = { NE: 0, NW: 0, SE: 0, SW: 0 };
  const round2 = (n: number) => Math.round(n * 100) / 100;

  for (const b of buildings) {
    bySource[b.provenance.source] = (bySource[b.provenance.source] ?? 0) + 1;
    const [cx, cz] = surfaceCentroid(b.geometry);
    const radius = Math.hypot(cx, cz);
    const area = surfaceArea(b.geometry);
    const ringKey =
      radius <= 180
        ? "0_180"
        : radius <= 280
          ? "180_280"
          : radius <= 300
            ? "280_300"
            : "crossing_gt300_centroid";
    ringCounts[ringKey] += 1;
    ringAreasM2[ringKey] += area;
    const qKey =
      cx >= 0 && cz <= 0 ? "NE" : cx < 0 && cz <= 0 ? "NW" : cx >= 0 && cz > 0 ? "SE" : "SW";
    quadrantsAll[qKey] += 1;
    if (radius <= 180) quadrantsCore180[qKey] += 1;
  }
  return {
    total: buildings.length,
    bySource,
    ringCounts,
    ringAreasM2: {
      "0_180": round2(ringAreasM2["0_180"]),
      "180_280": round2(ringAreasM2["180_280"]),
      "280_300": round2(ringAreasM2["280_300"]),
      crossing_gt300_centroid: round2(ringAreasM2.crossing_gt300_centroid),
    },
    quadrantsCore180,
    quadrantsAll,
  };
}

function wrapTierWorld(
  revision: string,
  source: WorldSourceMetadata,
  roads: RoadSegment[],
  buildings: Building[],
): WorldData {
  return {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: revision,
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: [source.licence],
      sources: [source],
      coverage: { quality: roads.length > 0 ? "inferred" : "source_only", sourceCount: 1 },
    },
    roads,
    buildings,
    lots: [],
  };
}

function verticalRangesOverlap(minA: number, maxA: number, minB: number, maxB: number): boolean {
  return maxA > minB + 1e-4 && maxB > minA + 1e-4;
}

function subGeometryForVerticalRange(
  vol: BuildingBridgeVolume,
  isRoof: boolean,
  yLo: number,
): SurfaceGeometry | null {
  if (!isRoof) return vol.geometry;
  return vol.roofPrism ? pitchedRoofSliceAt(vol.roofPrism, yLo + 1e-4) : null;
}

function renderedElementVolume(
  el: VerticalMassingElement,
  fallbackBaseY: number,
  parentRoofColor: string | undefined,
  partId?: string,
  maxEstimatedHeight = Infinity,
): BuildingBridgeVolume {
  const { baseY, topY, heightKnown } = renderedBuildingElementTopElevation(
    el,
    fallbackBaseY,
    maxEstimatedHeight,
    parentRoofColor,
  );
  const roofAllowance = heightKnown
    ? renderedRoofAllowance(
        el.geometry,
        el.roofType,
        el.roofHeight,
        false,
        Boolean(el.roofColor ?? parentRoofColor),
      )
    : 0;
  const eaveY = heightKnown ? topY - roofAllowance : topY;
  const roofPrism = heightKnown
    ? createPitchedRoofPrism(el.geometry, eaveY, el.roofType, el.roofHeight)
    : undefined;
  return {
    ...(partId ? { partId } : {}),
    geometry: el.geometry,
    bounds: surfaceBounds(el.geometry),
    baseY,
    topY,
    eaveY: roofPrism ? eaveY : topY,
    ...(roofPrism ? { roofPrism } : {}),
  };
}

function massingItemToVolume(item: PlannedMassingItem, baseY: number): ConflationBuildingVolume {
  const eaveY = baseY + item.wallHeight;
  const roofAllowance = renderedRoofAllowance(item.footprint, item.roofType, undefined, true);
  const roofPrism = createPitchedRoofPrism(item.footprint, eaveY, item.roofType, undefined);
  const hasPitchedRoof = item.roofType === "corrugated" && roofAllowance > 0;
  return {
    geometry: item.footprint,
    bounds: surfaceBounds(item.footprint),
    baseY,
    topY: eaveY + roofAllowance,
    eaveY: roofPrism ? eaveY : eaveY + roofAllowance,
    ...(roofPrism ? { roofPrism } : {}),
    hasPitchedRoof,
  };
}

function buildMassingBySource(
  world: WorldData,
  enrichmentTemplate: EnrichmentLayer,
): Map<string, PlannedMassingItem[]> {
  const massing = planMassing(world, enrichmentTemplate);
  const bySource = new Map<string, PlannedMassingItem[]>();
  for (const item of massing.items) {
    const list = bySource.get(item.sourceBuildingId);
    if (list) list.push(item);
    else bySource.set(item.sourceBuildingId, [item]);
  }
  return bySource;
}

function buildMassingOverrideVolumeResolver(
  tierWorlds: readonly WorldData[],
  enrichmentTemplate: EnrichmentLayer,
): (building: Building) => readonly ConflationBuildingVolume[] | undefined {
  const combinedWorld: WorldData = {
    ...tierWorlds[0]!,
    roads: tierWorlds.flatMap((w) => w.roads),
    lots: tierWorlds.flatMap((w) => w.lots),
    buildings: tierWorlds.flatMap((w) => w.buildings),
  };
  const massingBySource = buildMassingBySource(combinedWorld, enrichmentTemplate);
  return (building: Building) => {
    if (!building.parts?.length) return undefined;
    const items = massingBySource.get(building.localId);
    if (!items?.length) return undefined;
    const baseY = building.baseElevation ?? 0;
    return items.map((item) => massingItemToVolume(item, baseY));
  };
}

function renderedBuildingVolumes(
  building: Building,
  massingBySource: ReadonlyMap<string, readonly PlannedMassingItem[]>,
): BuildingBridgeVolume[] {
  const massingItems = massingBySource.get(building.localId);
  if (massingItems?.length) {
    const baseY = building.baseElevation ?? 0;
    return massingItems.map((item) => massingItemToVolume(item, baseY));
  }
  const fallbackBaseY = building.baseElevation ?? 0;
  if (building.parts?.length) {
    return building.parts.map((part) =>
      renderedElementVolume(part, fallbackBaseY, building.roofColor, part.localId),
    );
  }
  return [renderedElementVolume(building, fallbackBaseY, building.roofColor)];
}

function renderedVolumesPairOverlap(
  va: BuildingBridgeVolume,
  vb: BuildingBridgeVolume,
  requireAreaOverlap = false,
): boolean {
  const intersects = requireAreaOverlap ? surfaceAreaIntersects : surfaceIntersects;
  if (
    !verticalRangesOverlap(va.baseY, va.topY, vb.baseY, vb.topY) ||
    !boundsOverlap(va.bounds, vb.bounds) ||
    !intersects(va.geometry, vb.geometry)
  ) {
    return false;
  }
  if (!va.roofPrism && !vb.roofPrism) return true;
  const vaEaveY = va.eaveY ?? va.topY;
  const vbEaveY = vb.eaveY ?? vb.topY;
  const bandsA: Array<{ minY: number; maxY: number; isRoof: boolean }> = [];
  if (vaEaveY > va.baseY + 1e-4) {
    bandsA.push({ minY: va.baseY, maxY: vaEaveY, isRoof: false });
  }
  if (va.roofPrism && va.topY > vaEaveY + 1e-4) {
    bandsA.push({ minY: vaEaveY, maxY: va.topY, isRoof: true });
  }
  const bandsB: Array<{ minY: number; maxY: number; isRoof: boolean }> = [];
  if (vbEaveY > vb.baseY + 1e-4) {
    bandsB.push({ minY: vb.baseY, maxY: vbEaveY, isRoof: false });
  }
  if (vb.roofPrism && vb.topY > vbEaveY + 1e-4) {
    bandsB.push({ minY: vbEaveY, maxY: vb.topY, isRoof: true });
  }
  for (const ba of bandsA) {
    for (const bb of bandsB) {
      if (!verticalRangesOverlap(ba.minY, ba.maxY, bb.minY, bb.maxY)) continue;
      const yLo = Math.max(ba.minY, bb.minY);
      const geomA = subGeometryForVerticalRange(va, ba.isRoof, yLo);
      const geomB = subGeometryForVerticalRange(vb, bb.isRoof, yLo);
      if (geomA && geomB && intersects(geomA, geomB)) return true;
    }
  }
  return false;
}

function renderedVolumeListsOverlap(
  volumesA: readonly BuildingBridgeVolume[],
  volumesB: readonly BuildingBridgeVolume[],
  requireAreaOverlap = false,
): boolean {
  return volumesA.some((va) =>
    volumesB.some((vb) => renderedVolumesPairOverlap(va, vb, requireAreaOverlap)),
  );
}

export function renderedVolumesOverlap(
  a: Building,
  b: Building,
  massingBySource: ReadonlyMap<string, readonly PlannedMassingItem[]>,
): boolean {
  return renderedVolumeListsOverlap(
    renderedBuildingVolumes(a, massingBySource),
    renderedBuildingVolumes(b, massingBySource),
  );
}

// A keep-both rule asserts that both endpoints survive as separately rendered entities, so each
// must still be drawn and their rendered volumes must not collide. Hidden buildings draw nothing,
// and procedural massing replaces every explicit part of its building, so neither is rendered.
export function assertKeepBothRulesRenderSeparately(
  rules: ReadonlyArray<
    Pick<ConflationRule, "primaryBuildingId" | "duplicateBuildingId" | "action">
  >,
  buildings: readonly Building[],
  massingBySource: ReadonlyMap<string, readonly PlannedMassingItem[]>,
): void {
  const buildingById = new Map(buildings.map((building) => [building.localId, building]));
  const partById = new Map<string, { parent: Building; volume: BuildingBridgeVolume }>();
  for (const building of buildings) {
    const fallbackBaseY = building.baseElevation ?? 0;
    for (const part of building.parts ?? []) {
      partById.set(part.localId, {
        parent: building,
        volume: renderedElementVolume(part, fallbackBaseY, building.roofColor, part.localId),
      });
    }
  }
  const resolveRenderedTarget = (id: string) => {
    const partEntry = partById.get(id);
    if (partEntry) {
      const { parent } = partEntry;
      if (parent.hidden || massingBySource.get(parent.localId)?.length) return null;
      return { partId: id, owner: parent, volumes: [partEntry.volume] };
    }
    const building = buildingById.get(id);
    if (!building || building.hidden) return null;
    return {
      partId: null,
      owner: building,
      volumes: renderedBuildingVolumes(building, massingBySource),
    };
  };
  for (const rule of rules) {
    if (rule.action !== "keep-both") continue;
    const fail = () =>
      new Error(
        `REBUILD_KEEP_BOTH_RENDERED_OVERLAP:${rule.primaryBuildingId}::${rule.duplicateBuildingId}`,
      );
    const targetA = resolveRenderedTarget(rule.primaryBuildingId);
    const targetB = resolveRenderedTarget(rule.duplicateBuildingId);
    if (!targetA || !targetB || rule.primaryBuildingId === rule.duplicateBuildingId) throw fail();
    if (targetA.owner.localId !== targetB.owner.localId) {
      if (renderedVolumeListsOverlap(targetA.volumes, targetB.volumes, false)) throw fail();
      continue;
    }
    if (targetA.partId !== null && targetB.partId !== null) {
      if (renderedVolumeListsOverlap(targetA.volumes, targetB.volumes, true)) {
        throw fail();
      }
      continue;
    }
    const partTarget = targetA.partId !== null ? targetA : targetB;
    // A building cannot be kept beside itself.
    if (partTarget.partId === null) throw fail();
    // A part kept beside its own building must clear every other volume that building renders.
    const siblingVolumes = renderedBuildingVolumes(partTarget.owner, massingBySource).filter(
      (vol) => vol.partId !== partTarget.partId,
    );
    if (
      !siblingVolumes.length ||
      renderedVolumeListsOverlap(partTarget.volumes, siblingVolumes, true)
    )
      throw fail();
  }
}

export function assertNoFinalRenderedOverlaps(
  buildings: readonly Building[],
  massingBySource: ReadonlyMap<string, readonly PlannedMassingItem[]>,
): void {
  const active = buildings
    .filter((building) => !building.hidden)
    .map((building) => {
      const volumes = renderedBuildingVolumes(building, massingBySource);
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      for (const vol of volumes) {
        if (vol.bounds.minX < minX) minX = vol.bounds.minX;
        if (vol.bounds.minZ < minZ) minZ = vol.bounds.minZ;
        if (vol.bounds.maxX > maxX) maxX = vol.bounds.maxX;
        if (vol.bounds.maxZ > maxZ) maxZ = vol.bounds.maxZ;
      }
      return { building, volumes, bounds: { minX, minZ, maxX, maxZ } };
    });
  for (let i = 0; i < active.length; i += 1) {
    const first = active[i]!;
    for (let a = 0; a < first.volumes.length; a += 1) {
      const va = first.volumes[a]!;
      for (let b = a + 1; b < first.volumes.length; b += 1) {
        const vb = first.volumes[b]!;
        if (boundsOverlap(va.bounds, vb.bounds) && renderedVolumesPairOverlap(va, vb, true)) {
          throw new Error(
            `REBUILD_FINAL_RENDERED_OVERLAP:${va.partId ?? first.building.localId}::${vb.partId ?? first.building.localId}`,
          );
        }
      }
    }
    for (let j = i + 1; j < active.length; j += 1) {
      const second = active[j]!;
      if (
        boundsOverlap(first.bounds, second.bounds) &&
        renderedVolumeListsOverlap(first.volumes, second.volumes, true)
      ) {
        throw new Error(
          `REBUILD_FINAL_RENDERED_OVERLAP:${first.building.localId}::${second.building.localId}`,
        );
      }
    }
  }
}

function canSeparateViaMassingInset(
  a: Building,
  b: Building,
  enrichmentTemplate: EnrichmentLayer,
): boolean {
  const dummyWorld: WorldData = {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "inset-check",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: [],
      coverage: { quality: "source_only", sourceCount: 1 },
    },
    roads: [],
    lots: [],
    buildings: [a, b],
  };
  const layer: EnrichmentLayer = {
    ...enrichmentTemplate,
    generator: { ...enrichmentTemplate.generator, homeExclusionRadius: 0 },
  };
  const bySource = buildMassingBySource(dummyWorld, layer);
  return !renderedVolumesOverlap(a, b, bySource);
}

export interface StaleConflationRule {
  primaryBuildingId: string;
  duplicateBuildingId: string;
  action: "suppress" | "keep-both";
  reason: string;
  staleCode:
    | "CONFLATE_RULE_TARGET_NOT_FOUND"
    | "CONFLATE_STALE_SUPPRESS_RULE"
    | "CONFLATE_STALE_KEEP_BOTH_RULE"
    | "CONFLATE_KEEP_BOTH_NOT_SEPARABLE"
    | "CONFLATE_PRIMARY_ALREADY_REMOVED";
}

function assertValidConflationRuleEntry(rule: unknown): asserts rule is ConflationRule {
  if (
    !rule ||
    typeof rule !== "object" ||
    Array.isArray(rule) ||
    typeof (rule as ConflationRule).primaryBuildingId !== "string" ||
    typeof (rule as ConflationRule).duplicateBuildingId !== "string" ||
    typeof (rule as ConflationRule).reason !== "string" ||
    !(rule as ConflationRule).reason.trim()
  ) {
    throw new Error("CONFLATE_REASON_REQUIRED");
  }
  const action =
    (rule as ConflationRule).action === undefined ? "suppress" : (rule as ConflationRule).action;
  if (action !== "suppress" && action !== "keep-both") {
    throw new Error("CONFLATE_RULE_ACTION_INVALID");
  }
  if (
    (rule as ConflationRule).allowNonOverlapping !== undefined &&
    typeof (rule as ConflationRule).allowNonOverlapping !== "boolean"
  ) {
    throw new Error("CONFLATE_RULE_FLAG_INVALID");
  }
}

function sameConflationDecision(a: ConflationRule, b: ConflationRule): boolean {
  return (
    a.primaryBuildingId === b.primaryBuildingId &&
    a.duplicateBuildingId === b.duplicateBuildingId &&
    (a.action ?? "suppress") === (b.action ?? "suppress") &&
    Boolean(a.allowNonOverlapping) === Boolean(b.allowNonOverlapping)
  );
}

export function generateValidatedCandidateRules(
  tierWorlds: WorldData[],
  enrichmentTemplate: EnrichmentLayer,
  requiredReviewPairs?: ReadonlyArray<readonly [string, string]>,
  explicitRules?: ReadonlyArray<ConflationRule>,
  protectedSurvivorIds?: ReadonlySet<string>,
  staleRulesOut?: StaleConflationRule[],
  remainingPartReviewPairs?: ReadonlyArray<readonly [string, string]>,
): ConflationRule[] {
  const resolveBuildingVolumes = buildMassingOverrideVolumeResolver(tierWorlds, enrichmentTemplate);
  const rankMap = new Map<string, number>();
  const buildingById = new Map<
    string,
    { sourceIndex: number; building: Building; syntheticWorld: boolean }
  >();
  const ranked: Array<{ sourceIndex: number; area: number; id: string }> = [];
  tierWorlds.forEach((world, sourceIndex) => {
    const syntheticWorld = Boolean(world.manifest.isSynthetic);
    for (const building of world.buildings) {
      buildingById.set(building.localId, { sourceIndex, building, syntheticWorld });
      const massedVolumes = resolveBuildingVolumes(building);
      ranked.push({
        sourceIndex,
        area: massedVolumes?.length
          ? massedVolumes.length === 1
            ? surfaceArea(massedVolumes[0]!.geometry)
            : surfaceUnionArea(massedVolumes.map((vol) => vol.geometry))
          : building.parts?.length
            ? surfaceUnionArea(building.parts.map((part) => part.geometry))
            : surfaceArea(building.geometry),
        id: building.localId,
      });
    }
  });
  ranked.sort(
    (a, b) => a.sourceIndex - b.sourceIndex || b.area - a.area || a.id.localeCompare(b.id),
  );
  ranked.forEach((entry, index) => rankMap.set(entry.id, index));

  const pairKey = (a: string, b: string) => (a < b ? `${a}::${b}` : `${b}::${a}`);
  const activeRequiredPairs: Array<readonly [string, string]> = [];
  const requiredReviewKeys = new Set<string>();
  const requiredReviewEndpoints = new Set<string>();
  for (const [idA, idB] of requiredReviewPairs ?? []) {
    if (!buildingById.has(idA) || !buildingById.has(idB)) continue;
    const key = pairKey(idA, idB);
    if (requiredReviewKeys.has(key)) continue;
    requiredReviewKeys.add(key);
    requiredReviewEndpoints.add(idA);
    requiredReviewEndpoints.add(idB);
    activeRequiredPairs.push([idA, idB]);
  }
  const explicitRuleByKey = new Map<string, ConflationRule>();
  const suppressedReviewEndpoints = new Set<string>();
  const seededDuplicateTargets = new Set<string>();
  for (const rule of explicitRules ?? []) {
    assertValidConflationRuleEntry(rule);
    const action = rule.action === undefined ? "suppress" : rule.action;
    if (rule.primaryBuildingId === rule.duplicateBuildingId) {
      throw new Error("CONFLATE_RULE_SELF_REFERENCE");
    }
    const primaryEntry = buildingById.get(rule.primaryBuildingId);
    const duplicateEntry = buildingById.get(rule.duplicateBuildingId);
    if (!primaryEntry || !duplicateEntry) {
      staleRulesOut?.push({
        primaryBuildingId: rule.primaryBuildingId,
        duplicateBuildingId: rule.duplicateBuildingId,
        action,
        reason: rule.reason,
        staleCode: "CONFLATE_RULE_TARGET_NOT_FOUND",
      });
      continue;
    }
    if (primaryEntry.sourceIndex > duplicateEntry.sourceIndex) {
      throw new Error("CONFLATE_RULE_SOURCE_ROLE_INVALID");
    }
    const key = pairKey(rule.primaryBuildingId, rule.duplicateBuildingId);
    const existing = explicitRuleByKey.get(key);
    if (existing) {
      if (!sameConflationDecision(existing, rule)) {
        if (requiredReviewKeys.has(key)) {
          throw new Error(`REBUILD_CONFLICTING_OSM_REVIEW_RULE:${key}`);
        }
        throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
      }
      continue;
    }
    const overlaps = conflationBuildingsOverlap(primaryEntry.building, duplicateEntry.building, {
      primarySynthetic: primaryEntry.syntheticWorld,
      duplicateSynthetic: duplicateEntry.syntheticWorld,
      resolveBuildingVolumes,
    });
    if (action === "suppress") {
      if (protectedSurvivorIds?.has(rule.duplicateBuildingId)) {
        staleRulesOut?.push({
          primaryBuildingId: rule.primaryBuildingId,
          duplicateBuildingId: rule.duplicateBuildingId,
          action,
          reason: rule.reason,
          staleCode: "CONFLATE_PRIMARY_ALREADY_REMOVED",
        });
        continue;
      }
      if (rule.allowNonOverlapping !== true && !overlaps) {
        staleRulesOut?.push({
          primaryBuildingId: rule.primaryBuildingId,
          duplicateBuildingId: rule.duplicateBuildingId,
          action,
          reason: rule.reason,
          staleCode: "CONFLATE_STALE_SUPPRESS_RULE",
        });
        continue;
      }
      if (seededDuplicateTargets.has(rule.duplicateBuildingId)) {
        throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
      }
      seededDuplicateTargets.add(rule.duplicateBuildingId);
      if (requiredReviewEndpoints.has(rule.duplicateBuildingId)) {
        suppressedReviewEndpoints.add(rule.duplicateBuildingId);
      }
    } else {
      if (
        overlaps &&
        !canSeparateViaMassingInset(
          primaryEntry.building,
          duplicateEntry.building,
          enrichmentTemplate,
        )
      ) {
        staleRulesOut?.push({
          primaryBuildingId: rule.primaryBuildingId,
          duplicateBuildingId: rule.duplicateBuildingId,
          action,
          reason: rule.reason,
          staleCode: "CONFLATE_KEEP_BOTH_NOT_SEPARABLE",
        });
        continue;
      }
      if (!overlaps && !requiredReviewKeys.has(key)) {
        staleRulesOut?.push({
          primaryBuildingId: rule.primaryBuildingId,
          duplicateBuildingId: rule.duplicateBuildingId,
          action,
          reason: rule.reason,
          staleCode: "CONFLATE_STALE_KEEP_BOTH_RULE",
        });
        continue;
      }
    }
    explicitRuleByKey.set(key, rule);
  }
  for (const rule of explicitRuleByKey.values()) {
    const action = rule.action ?? "suppress";
    if (seededDuplicateTargets.has(rule.primaryBuildingId)) {
      throw new Error("CONFLATE_PRIMARY_ALREADY_REMOVED");
    }
    if (action === "keep-both" && seededDuplicateTargets.has(rule.duplicateBuildingId)) {
      throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
    }
  }
  const missingPartReviewPairs = (remainingPartReviewPairs ?? []).filter(
    ([idA, idB]) => !seededDuplicateTargets.has(idA) && !seededDuplicateTargets.has(idB),
  );
  const missingBuildingReviewPairs = activeRequiredPairs.filter(
    ([idA, idB]) =>
      !suppressedReviewEndpoints.has(idA) &&
      !suppressedReviewEndpoints.has(idB) &&
      !explicitRuleByKey.has(pairKey(idA, idB)),
  );
  const missingReviewPairs = [...missingPartReviewPairs, ...missingBuildingReviewPairs];
  if (missingReviewPairs.length > 0) {
    throw new Error(
      `REBUILD_UNRESOLVED_OSM_REVIEW:${JSON.stringify(missingReviewPairs.slice(0, 5))}`,
    );
  }

  const rules: ConflationRule[] = [...explicitRuleByKey.values()].map((r) => ({ ...r }));
  const seededExplicitRuleKeys = new Set(explicitRuleByKey.keys());
  const maxPasses = Math.max(buildingById.size * 4, 64);

  const orientCandidate = (aId: string, bId: string): [string, string] => {
    const infoA = buildingById.get(aId)!;
    const infoB = buildingById.get(bId)!;
    if (infoA.sourceIndex === infoB.sourceIndex) {
      if (protectedSurvivorIds?.size) {
        const aProtected = protectedSurvivorIds.has(aId);
        const bProtected = protectedSurvivorIds.has(bId);
        if (aProtected !== bProtected) {
          return aProtected ? [aId, bId] : [bId, aId];
        }
      }
      const aHasParts = Boolean(infoA.building.parts?.length);
      const bHasParts = Boolean(infoB.building.parts?.length);
      if (aHasParts !== bHasParts) {
        return aHasParts ? [aId, bId] : [bId, aId];
      }
    }
    return (rankMap.get(aId) ?? 0) <= (rankMap.get(bId) ?? 0) ? [aId, bId] : [bId, aId];
  };
  const isSameProvider = (
    a: { sourceIndex: number; building: Building },
    b: { sourceIndex: number; building: Building },
  ) =>
    a.sourceIndex === b.sourceIndex ||
    a.building.provenance.source === b.building.provenance.source;
  const conflateOptions: ConflationOptions = {
    autoResolveReciprocal: true,
    canKeepBoth: (a: Building, b: Building) => canSeparateViaMassingInset(a, b, enrichmentTemplate),
    resolveBuildingVolumes,
    ...(protectedSurvivorIds?.size ? { protectedSurvivorIds } : {}),
  };

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const check = conflateWorlds(tierWorlds, rules, conflateOptions);
    const nonSeparable = check.report.unresolved.filter((candidate) => {
      const [aId, bId] = candidate.buildingIds;
      const infoA = buildingById.get(aId)!;
      const infoB = buildingById.get(bId)!;
      if (!isSameProvider(infoA, infoB)) return true;
      return !canSeparateViaMassingInset(infoA.building, infoB.building, enrichmentTemplate);
    });
    if (nonSeparable.length === 0) break;

    nonSeparable.sort((a, b) => {
      const [pa, da] = orientCandidate(a.buildingIds[0], a.buildingIds[1]);
      const [pb, db] = orientCandidate(b.buildingIds[0], b.buildingIds[1]);
      return (
        (rankMap.get(pa) ?? 0) - (rankMap.get(pb) ?? 0) ||
        (rankMap.get(da) ?? 0) - (rankMap.get(db) ?? 0)
      );
    });

    const suppressed = new Set<string>();
    const protectedWinners = new Set<string>(protectedSurvivorIds);
    const existingPairs = new Set<string>();
    for (const r of rules) {
      protectedWinners.add(r.primaryBuildingId);
      if (r.action === "keep-both") protectedWinners.add(r.duplicateBuildingId);
      else suppressed.add(r.duplicateBuildingId);
      existingPairs.add(
        r.primaryBuildingId < r.duplicateBuildingId
          ? `${r.primaryBuildingId}::${r.duplicateBuildingId}`
          : `${r.duplicateBuildingId}::${r.primaryBuildingId}`,
      );
    }

    let added = 0;
    for (const candidate of nonSeparable) {
      const [primaryId, dupId] = orientCandidate(
        candidate.buildingIds[0],
        candidate.buildingIds[1],
      );
      const key = primaryId < dupId ? `${primaryId}::${dupId}` : `${dupId}::${primaryId}`;
      if (
        existingPairs.has(key) ||
        suppressed.has(primaryId) ||
        suppressed.has(dupId) ||
        protectedWinners.has(dupId)
      ) {
        continue;
      }
      const infoA = buildingById.get(primaryId)!;
      const infoB = buildingById.get(dupId)!;
      if (infoB.building.parts?.length) continue;
      const sameSource = isSameProvider(infoA, infoB);
      rules.push({
        primaryBuildingId: primaryId,
        duplicateBuildingId: dupId,
        reason: sameSource
          ? `same-source overlap larger/lower-id retained (overlap=${(candidate.overlapArea ?? 0).toFixed(4)} m2, iou=${candidate.boundsIou.toFixed(3)})`
          : `higher-tier-source wins partial/1-to-many overlap (iou=${candidate.boundsIou.toFixed(3)})`,
      });
      protectedWinners.add(primaryId);
      suppressed.add(dupId);
      existingPairs.add(key);
      added += 1;
    }

    if (added === 0) {
      for (const candidate of nonSeparable) {
        const [primaryId, dupId] = orientCandidate(
          candidate.buildingIds[0],
          candidate.buildingIds[1],
        );
        const key = primaryId < dupId ? `${primaryId}::${dupId}` : `${dupId}::${primaryId}`;
        if (
          existingPairs.has(key) ||
          suppressed.has(primaryId) ||
          suppressed.has(dupId) ||
          !protectedWinners.has(dupId) ||
          protectedSurvivorIds?.has(dupId)
        ) {
          continue;
        }
        const infoA = buildingById.get(primaryId)!;
        const infoB = buildingById.get(dupId)!;
        if (infoB.building.parts?.length) continue;
        const sameSource = isSameProvider(infoA, infoB);
        for (let i = rules.length - 1; i >= 0; i -= 1) {
          const existingRule = rules[i]!;
          const existingAction = existingRule.action ?? "suppress";
          const conflictsWinner =
            existingRule.primaryBuildingId === dupId ||
            (existingAction === "keep-both" && existingRule.duplicateBuildingId === dupId);
          if (!conflictsWinner) continue;
          const existingKey = pairKey(
            existingRule.primaryBuildingId,
            existingRule.duplicateBuildingId,
          );
          if (sameSource && seededExplicitRuleKeys.has(existingKey)) continue;
          if (seededExplicitRuleKeys.delete(existingKey)) {
            staleRulesOut?.push({
              primaryBuildingId: existingRule.primaryBuildingId,
              duplicateBuildingId: existingRule.duplicateBuildingId,
              action: existingAction,
              reason: existingRule.reason,
              staleCode: "CONFLATE_PRIMARY_ALREADY_REMOVED",
            });
          }
          rules.splice(i, 1);
        }
        if (
          rules.some(
            (r) =>
              r.primaryBuildingId === dupId ||
              ((r.action ?? "suppress") === "keep-both" && r.duplicateBuildingId === dupId),
          )
        ) {
          continue;
        }
        rules.push({
          primaryBuildingId: primaryId,
          duplicateBuildingId: dupId,
          reason: sameSource
            ? `same-source overlap larger/lower-id retained (overlap=${(candidate.overlapArea ?? 0).toFixed(4)} m2, iou=${candidate.boundsIou.toFixed(3)})`
            : `higher-tier-source wins partial/1-to-many overlap (iou=${candidate.boundsIou.toFixed(3)})`,
        });
        added = 1;
        break;
      }
    }
    if (added === 0) break;
  }

  const decidedPairs = new Set<string>();
  for (const r of rules) {
    decidedPairs.add(
      r.primaryBuildingId < r.duplicateBuildingId
        ? `${r.primaryBuildingId}::${r.duplicateBuildingId}`
        : `${r.duplicateBuildingId}::${r.primaryBuildingId}`,
    );
  }
  const afterSuppress = conflateWorlds(tierWorlds, rules, conflateOptions);
  for (const candidate of afterSuppress.report.unresolved) {
    const [primaryId, dupId] = orientCandidate(candidate.buildingIds[0], candidate.buildingIds[1]);
    const key = primaryId < dupId ? `${primaryId}::${dupId}` : `${dupId}::${primaryId}`;
    if (decidedPairs.has(key)) continue;
    const infoA = buildingById.get(primaryId)!;
    const infoB = buildingById.get(dupId)!;
    if (
      !isSameProvider(infoA, infoB) ||
      !canSeparateViaMassingInset(infoA.building, infoB.building, enrichmentTemplate)
    ) {
      throw new Error(`CANDIDATE_KEEP_BOTH_NOT_SEPARABLE:${primaryId}::${dupId}`);
    }
    rules.push({
      primaryBuildingId: primaryId,
      duplicateBuildingId: dupId,
      action: "keep-both",
      reason: `same-source party-wall graze separated by massing inset (overlap=${(candidate.overlapArea ?? 0).toFixed(4)} m2)`,
    });
    decidedPairs.add(key);
  }

  const finalCheck = conflateWorlds(tierWorlds, rules, conflateOptions);
  if (finalCheck.report.unresolved.length > 0) {
    throw new Error(
      `CANDIDATE_RULES_INCOMPLETE:${JSON.stringify(finalCheck.report.unresolved.slice(0, 5))}`,
    );
  }
  return rules.sort(
    (a, b) =>
      a.primaryBuildingId.localeCompare(b.primaryBuildingId) ||
      a.duplicateBuildingId.localeCompare(b.duplicateBuildingId),
  );
}

export const PRIVATE_FILE_MODE = 0o600;
export const DEFAULT_PUBLISHED_FILE_MODE = 0o644;

function isValidPosixMode(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0o777;
}

function hasOwnerReadBit(mode: number): boolean {
  return (mode & 0o400) !== 0;
}

interface WriteJournalTarget {
  targetPath: string;
  tmpPath: string;
  backupBase64: string | null;
  backupMode?: number | null;
}

interface WriteJournalDocument {
  version: 1;
  targets: WriteJournalTarget[];
}

export function writeExclusiveTempFile(
  filePath: string,
  data: string | Uint8Array,
  mode = PRIVATE_FILE_MODE,
  options?: { fchmodFd?: (fd: number, fileMode: number) => void },
) {
  const fd = openSync(
    filePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    PRIVATE_FILE_MODE,
  );
  let writeDone = false;
  try {
    writeFileSync(fd, data);
    (options?.fchmodFd ?? fchmodSync)(fd, mode);
    fsyncSync(fd);
    writeDone = true;
  } finally {
    closeSync(fd);
    if (!writeDone) {
      rmSync(filePath, { force: true });
    }
  }
}

export interface SyncDirectoryDeps {
  openDir?: (dirPath: string, flags: number) => number;
  fsyncFd?: (fd: number) => void;
  closeFd?: (fd: number) => void;
  platform?: NodeJS.Platform;
}

export function syncDirectory(dirPath: string, deps?: SyncDirectoryDeps) {
  const openDir = deps?.openDir ?? openSync;
  const fsyncFd = deps?.fsyncFd ?? fsyncSync;
  const closeFd = deps?.closeFd ?? closeSync;
  const platform = deps?.platform ?? process.platform;
  let dirFd: number | null = null;
  try {
    try {
      dirFd = openDir(dirPath, fsConstants.O_RDONLY);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (platform === "win32" && code === "EISDIR") {
        return;
      }
      throw error;
    }
    try {
      fsyncFd(dirFd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const unsupported =
        code === "EINVAL" ||
        code === "ENOTSUP" ||
        code === "EROFS" ||
        (platform === "win32" && code === "EPERM");
      if (!unsupported) {
        throw error;
      }
    }
  } finally {
    if (dirFd !== null) {
      try {
        closeFd(dirFd);
      } catch {
        // Best-effort close for directory fd.
      }
    }
  }
}

interface SqliteLockDatabase {
  exec(sql: string): void;
  close(): void;
}

type SqliteLockDatabaseCtor = new (
  path: string,
  options?: { create?: boolean },
) => SqliteLockDatabase;

const requireModule = createRequire(import.meta.url);

const activeProcessRebuildLocks = new Set<string>();
const rebuildLockPathByDb = new WeakMap<SqliteLockDatabase, string>();

function acquireRebuildLock(lockPath: string): SqliteLockDatabase {
  const resolvedLockPath = path.resolve(lockPath);
  if (activeProcessRebuildLocks.has(resolvedLockPath)) {
    throw new Error("REBUILD_LOCK_BUSY");
  }
  mkdirSync(path.dirname(resolvedLockPath), { recursive: true });
  let stat: ReturnType<typeof lstatSync> | null = null;
  try {
    stat = lstatSync(resolvedLockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  if (stat && !stat.isFile()) {
    throw new Error("REBUILD_LOCK_INVALID");
  }
  const { Database } = requireModule("bun:sqlite") as { Database: SqliteLockDatabaseCtor };
  const db = new Database(resolvedLockPath, { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec("BEGIN EXCLUSIVE;");
    activeProcessRebuildLocks.add(resolvedLockPath);
    rebuildLockPathByDb.set(db, resolvedLockPath);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Best-effort close after busy/failed acquisition.
    }
    const code = (error as { code?: string })?.code;
    const msg = error instanceof Error ? error.message : String(error);
    if (
      code === "SQLITE_BUSY" ||
      msg.includes("SQLITE_BUSY") ||
      msg.includes("database is locked")
    ) {
      throw new Error("REBUILD_LOCK_BUSY");
    }
    throw error;
  }
}

function releaseRebuildLock(db: SqliteLockDatabase) {
  const resolvedLockPath = rebuildLockPathByDb.get(db);
  if (resolvedLockPath) {
    activeProcessRebuildLocks.delete(resolvedLockPath);
    rebuildLockPathByDb.delete(db);
  }
  try {
    db.exec("ROLLBACK;");
  } catch {
    // Ignore if transaction already closed.
  }
  try {
    db.close();
  } catch {
    // Best-effort close during teardown.
  }
}

export function sweepTargetTempFiles(
  targetPaths: Iterable<string>,
  options?: { syncDir?: (dirPath: string) => void },
): boolean {
  let removedAny = false;
  const dirtyDirs = new Set<string>();
  const targetsByDir = new Map<string, string[]>();
  for (const targetPath of targetPaths) {
    const resolvedTarget = path.resolve(targetPath);
    const dir = path.dirname(resolvedTarget);
    const base = path.basename(resolvedTarget);
    const list = targetsByDir.get(dir);
    if (list) list.push(base);
    else targetsByDir.set(dir, [base]);
  }
  for (const [dir, targetBases] of targetsByDir) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const matchesTargetTemp = targetBases.some((base) => {
        const tmpPrefix = `${base}.tmp.`;
        const repairTmpPrefix = `${base}.repair.tmp.`;
        const restorePrefix = `${base}.restore.`;
        return (
          (entry.startsWith(tmpPrefix) &&
            /^\d+\.(?:\d+(?:\.[0-9a-f]{12})?|[0-9a-f]{12})$/.test(entry.slice(tmpPrefix.length))) ||
          (entry.startsWith(repairTmpPrefix) &&
            /^\d+\.[0-9a-f]{12}$/.test(entry.slice(repairTmpPrefix.length))) ||
          (entry.startsWith(restorePrefix) &&
            /^\d+\.\d+\.[0-9a-f]{12}$/.test(entry.slice(restorePrefix.length)))
        );
      });
      if (!matchesTargetTemp) continue;
      const full = path.join(dir, entry);
      if (lstatSync(full).isFile()) {
        rmSync(full, { force: true });
        removedAny = true;
        dirtyDirs.add(dir);
      }
    }
  }
  const syncFn = options?.syncDir ?? syncDirectory;
  for (const dir of dirtyDirs) syncFn(dir);
  return removedAny;
}

function sweepOrphanWriteTemps(
  resolvedJournalPath: string,
  allowedNormalized: ReadonlySet<string>,
  keepModeMarkers = false,
): boolean {
  let removedAny = false;
  const dirtyDirs = new Set<string>();
  const journalDir = path.dirname(resolvedJournalPath);
  const journalTmpPrefix = `${path.basename(resolvedJournalPath)}.tmp.`;
  const modePrefix = `${path.basename(resolvedJournalPath)}.mode.`;
  if (existsSync(journalDir)) {
    for (const entry of readdirSync(journalDir)) {
      if (
        (entry.startsWith(journalTmpPrefix) &&
          /^\d+\.[0-9a-f]{12}$/.test(entry.slice(journalTmpPrefix.length))) ||
        (!keepModeMarkers &&
          entry.startsWith(modePrefix) &&
          /^[a-f0-9]{64}\.\d+\.[0-7]{3}$/.test(entry.slice(modePrefix.length)))
      ) {
        const full = path.join(journalDir, entry);
        if (lstatSync(full).isFile()) {
          rmSync(full, { force: true });
          removedAny = true;
          dirtyDirs.add(journalDir);
        }
      }
    }
  }
  for (const dir of dirtyDirs) syncDirectory(dir);
  if (sweepTargetTempFiles(allowedNormalized)) {
    removedAny = true;
  }
  return removedAny;
}

function assertDistinctWritePaths(resolvedPaths: readonly string[]) {
  const destinations = new Set<string>();
  for (const name of resolvedPaths) {
    const canonical = path.join(realpathSync(path.dirname(name)), path.basename(name));
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    if (destinations.has(key)) throw new Error("REBUILD_WRITE_PATH_COLLISION");
    destinations.add(key);
  }
}

export function recoverWriteJournal(
  journalPath: string,
  allowedTargetPaths: ReadonlySet<string>,
  options?: {
    fchmodFd?: (fd: number, fileMode: number) => void;
    syncDir?: (dirPath: string) => void;
    preserveTargetModes?: boolean;
    skipMatchingRestores?: boolean;
    validateEntries?: (
      entries: ReadonlyArray<{ targetPath: string; backupBytes: Buffer | null }>,
    ) => void;
    discardInvalidBackup?: (entry: {
      targetPath: string;
      backupBytes: Buffer | null;
      backupMode: number | null;
      targetMode: number | null;
    }) => boolean;
  },
): boolean {
  const syncDir = options?.syncDir ?? syncDirectory;
  const resolvedJournalPath = path.resolve(journalPath);
  const allowedNormalized = new Set([...allowedTargetPaths].map((p) => path.resolve(p)));
  if (!existsSync(resolvedJournalPath)) {
    return sweepOrphanWriteTemps(resolvedJournalPath, allowedNormalized);
  }
  const journalStat = lstatSync(resolvedJournalPath);
  if (!journalStat.isFile()) {
    throw new Error("REBUILD_WRITE_JOURNAL_INVALID");
  }
  if (process.platform !== "win32" && (journalStat.mode & 0o022) !== 0) {
    throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
  }
  let parsed: unknown;
  let journalText: string;
  try {
    journalText = readFileSync(resolvedJournalPath, "utf8");
    parsed = JSON.parse(journalText);
  } catch {
    throw new Error("REBUILD_WRITE_JOURNAL_INVALID");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("REBUILD_WRITE_JOURNAL_INVALID");
  }
  const doc = parsed as Partial<WriteJournalDocument>;
  if (doc.version !== 1 || !Array.isArray(doc.targets)) {
    throw new Error("REBUILD_WRITE_JOURNAL_INVALID");
  }
  const seenTargets = new Set<string>();
  const validatedEntries = doc.targets.map((entry) => {
    const validModeField =
      entry?.backupMode === undefined ||
      entry?.backupMode === null ||
      isValidPosixMode(entry?.backupMode);
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.targetPath !== "string" ||
      !entry.targetPath ||
      typeof entry.tmpPath !== "string" ||
      !entry.tmpPath ||
      !validModeField ||
      (entry.backupBase64 === null &&
        entry.backupMode !== undefined &&
        entry.backupMode !== null) ||
      (entry.backupBase64 !== null &&
        (typeof entry.backupBase64 !== "string" ||
          entry.backupBase64.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.backupBase64)))
    ) {
      throw new Error("REBUILD_WRITE_JOURNAL_INVALID");
    }
    const resolvedTarget = path.resolve(entry.targetPath);
    if (!allowedNormalized.has(resolvedTarget)) {
      throw new Error("REBUILD_WRITE_JOURNAL_PATH_FORBIDDEN");
    }
    if (seenTargets.has(resolvedTarget)) {
      throw new Error("REBUILD_WRITE_JOURNAL_INVALID");
    }
    seenTargets.add(resolvedTarget);

    const resolvedTmp = path.resolve(entry.tmpPath);
    const expectedPrefix = `${resolvedTarget}.tmp.`;
    if (
      path.dirname(resolvedTmp) !== path.dirname(resolvedTarget) ||
      !resolvedTmp.startsWith(expectedPrefix) ||
      !/^\d+\.\d+(?:\.[0-9a-f]{12})?$/.test(resolvedTmp.slice(expectedPrefix.length))
    ) {
      throw new Error("REBUILD_WRITE_JOURNAL_TMP_INVALID");
    }
    const target = lstatSync(resolvedTarget, { throwIfNoEntry: false });
    const backupMode = entry.backupMode ?? null;
    if (
      (target && (!target.isFile() || !hasOwnerReadBit(target.mode))) ||
      (backupMode !== null && !hasOwnerReadBit(backupMode))
    ) {
      throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    }
    return {
      resolvedTarget,
      target,
      restored: false,
      backupBytes: entry.backupBase64 !== null ? Buffer.from(entry.backupBase64, "base64") : null,
      backupMode,
    };
  });

  assertDistinctWritePaths([resolvedJournalPath, ...seenTargets]);
  options?.validateEntries?.(
    validatedEntries.map((item) => ({
      targetPath: item.resolvedTarget,
      backupBytes: item.backupBytes,
    })),
  );

  const modeMarkers: string[] = [];
  let restoringMissingTarget = false;
  const journalHash =
    options?.preserveTargetModes && process.platform !== "win32" ? sha256(journalText) : undefined;
  for (const [index, item] of validatedEntries.entries()) {
    if (
      item.backupBytes !== null &&
      options?.discardInvalidBackup?.({
        targetPath: item.resolvedTarget,
        backupBytes: item.backupBytes,
        backupMode: item.backupMode,
        targetMode: item.target ? item.target.mode & 0o777 : null,
      })
    ) {
      item.backupBytes = null;
      item.backupMode = null;
    }
    if (item.backupBytes === null) continue;
    if (!options?.preserveTargetModes && !options?.skipMatchingRestores) continue;
    const { target } = item;
    if (options?.preserveTargetModes) {
      if (!target) restoringMissingTarget = true;
      const privateMode = (item.backupMode ?? PRIVATE_FILE_MODE) & PRIVATE_FILE_MODE;
      if (journalHash && item.backupMode !== privateMode) {
        // The empty marker binds the restricted mode to this exact journal without duplicating its backups.
        const marker =
          resolvedJournalPath +
          ".mode." +
          journalHash +
          "." +
          index +
          "." +
          privateMode.toString(8).padStart(3, "0");
        const existing = lstatSync(marker, { throwIfNoEntry: false });
        if (
          existing &&
          (!existing.isFile() || existing.size !== 0 || (existing.mode & 0o077) !== 0)
        ) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        if (existing || !target) {
          modeMarkers.push(marker);
          item.backupMode = privateMode;
        }
      }
      if (target && item.backupMode !== null && item.backupMode !== (target.mode & 0o777)) {
        throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      }
      item.backupMode = target ? target.mode & 0o777 : privateMode;
    }
    const restoreMode = item.backupMode ?? DEFAULT_PUBLISHED_FILE_MODE;
    const modeMask = process.platform === "win32" ? 0o200 : 0o777;
    item.restored =
      target !== undefined &&
      (target.mode & modeMask) === (restoreMode & modeMask) &&
      target.size === item.backupBytes.length &&
      readFileSync(item.resolvedTarget).equals(item.backupBytes);
  }

  sweepOrphanWriteTemps(resolvedJournalPath, seenTargets, true);
  for (const marker of modeMarkers) {
    if (!existsSync(marker)) writeExclusiveTempFile(marker, "", PRIVATE_FILE_MODE, options);
  }
  if (restoringMissingTarget || modeMarkers.length) syncDir(path.dirname(resolvedJournalPath));

  const reversed = [...validatedEntries].reverse();
  const targetDirs = new Set<string>();
  for (let i = 0; i < reversed.length; i += 1) {
    const entry = reversed[i]!;
    targetDirs.add(path.dirname(entry.resolvedTarget));
    if (entry.restored) continue;
    if (entry.backupBytes !== null) {
      const restoreTmp = `${entry.resolvedTarget}.restore.${process.pid}.${i}.${randomBytes(6).toString("hex")}`;
      const restoreMode = entry.backupMode ?? DEFAULT_PUBLISHED_FILE_MODE;
      try {
        writeExclusiveTempFile(restoreTmp, entry.backupBytes, restoreMode, {
          ...(options?.fchmodFd ? { fchmodFd: options.fchmodFd } : {}),
        });
        renameSync(restoreTmp, entry.resolvedTarget);
      } finally {
        rmSync(restoreTmp, { force: true });
      }
    } else if (existsSync(entry.resolvedTarget) && lstatSync(entry.resolvedTarget).isFile()) {
      rmSync(entry.resolvedTarget, { force: true });
    }
  }
  for (const dir of targetDirs) syncDir(dir);
  rmSync(resolvedJournalPath, { force: true });
  syncDir(path.dirname(resolvedJournalPath));
  if (modeMarkers.length) {
    for (const marker of modeMarkers) rmSync(marker, { force: true });
    syncDir(path.dirname(resolvedJournalPath));
  }
  sweepTargetTempFiles([...allowedNormalized].filter((target) => !seenTargets.has(target)));
  return true;
}

function statRegularTarget(targetPath: string) {
  const stat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("REBUILD_TARGET_NOT_FILE");
  if (stat && !hasOwnerReadBit(stat.mode)) throw new Error("REBUILD_TARGET_NOT_OWNER_READABLE");
  return stat;
}

export function writeFilesAtomically(
  targets: ReadonlyArray<{
    path: string;
    content: string;
    modeIfMissing?: number | null;
    isValidBackup?: (bytes: Buffer) => boolean;
  }>,
  journalPath?: string,
  options?: {
    renameFile?: typeof renameSync;
    syncDir?: (dirPath: string) => void;
    fchmodFd?: (fd: number, fileMode: number) => void;
    preserveTargetModes?: boolean;
    skipMatchingRestores?: boolean;
    validateEntries?: NonNullable<Parameters<typeof recoverWriteJournal>[2]>["validateEntries"];
  },
) {
  if (targets.length === 0) return;
  const renameFile = options?.renameFile ?? renameSync;
  const syncDir = options?.syncDir ?? syncDirectory;
  const nonce = randomBytes(6).toString("hex");
  const resolvedJournalPath = path.resolve(journalPath ?? `${targets[0]!.path}.write-journal.json`);
  const journalDir = path.dirname(resolvedJournalPath);
  assertDistinctWritePaths([
    resolvedJournalPath,
    ...targets.map((target) => path.resolve(target.path)),
  ]);
  if (lstatSync(resolvedJournalPath, { throwIfNoEntry: false })) {
    throw new Error("REBUILD_PENDING_WRITE_RECOVERY");
  }
  const journalTmpPath = `${resolvedJournalPath}.tmp.${process.pid}.${nonce}`;
  const staged = targets.map((target, idx) => {
    const resolvedTarget = path.resolve(target.path);
    const targetStat = statRegularTarget(resolvedTarget);
    const targetMode = targetStat ? targetStat.mode & 0o777 : null;
    const publishMode = targetMode ?? target.modeIfMissing ?? DEFAULT_PUBLISHED_FILE_MODE;
    if (!isValidPosixMode(publishMode) || !hasOwnerReadBit(publishMode)) {
      throw new Error("REBUILD_TARGET_MODE_INVALID");
    }
    let backup = targetStat ? readFileSync(resolvedTarget) : null;
    if (backup !== null && target.isValidBackup && !target.isValidBackup(backup)) {
      backup = null;
    }
    return {
      targetPath: resolvedTarget,
      tmpPath: `${resolvedTarget}.tmp.${process.pid}.${idx}.${nonce}`,
      content: target.content,
      backupBase64: backup?.toString("base64") ?? null,
      backupMode: backup === null ? null : targetMode,
      publishMode,
    };
  });
  const allowedTargetPaths = new Set(staged.map((item) => item.targetPath));
  const targetDirs = new Set(staged.map((item) => path.dirname(item.targetPath)));
  const journalDoc: WriteJournalDocument = {
    version: 1,
    targets: staged.map((item) => ({
      targetPath: item.targetPath,
      tmpPath: item.tmpPath,
      backupBase64: item.backupBase64,
      backupMode: item.backupMode,
    })),
  };
  const tempWriteOpts = options?.fchmodFd ? { fchmodFd: options.fchmodFd } : undefined;
  let journalCommitted = false;
  let publishing = false;
  const stagedPaths: string[] = [];
  try {
    // Install and sync the journal before staging any target temps so crashes during staging stay recoverable.
    writeExclusiveTempFile(
      journalTmpPath,
      `${JSON.stringify(journalDoc)}\n`,
      PRIVATE_FILE_MODE,
      tempWriteOpts,
    );
    renameFile(journalTmpPath, resolvedJournalPath);
    journalCommitted = true;
    syncDir(journalDir);
    for (const item of staged) {
      writeExclusiveTempFile(item.tmpPath, item.content, item.publishMode, tempWriteOpts);
      stagedPaths.push(item.tmpPath);
    }
    publishing = true;
    for (const item of staged) {
      renameFile(item.tmpPath, item.targetPath);
    }
    for (const dir of targetDirs) syncDir(dir);
    rmSync(resolvedJournalPath, { force: true });
  } catch (error) {
    if (journalCommitted) {
      try {
        if (publishing) {
          recoverWriteJournal(resolvedJournalPath, allowedTargetPaths, {
            ...tempWriteOpts,
            preserveTargetModes: options?.preserveTargetModes ?? false,
            skipMatchingRestores: options?.skipMatchingRestores ?? false,
            ...(options?.validateEntries ? { validateEntries: options.validateEntries } : {}),
          });
        } else {
          for (const stagedPath of stagedPaths) rmSync(stagedPath, { force: true });
          for (const dir of new Set(stagedPaths.map((p) => path.dirname(p)))) syncDir(dir);
          rmSync(resolvedJournalPath, { force: true });
          syncDir(journalDir);
        }
      } catch (rollbackError) {
        const origMsg = error instanceof Error ? error.message : String(error);
        const rbMsg =
          rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(`REBUILD_ROLLBACK_FAILED:${origMsg}:rollback=${rbMsg}`, { cause: error });
      }
    } else {
      try {
        rmSync(journalTmpPath, { force: true });
      } catch {
        // Best-effort cleanup of temp journal file during failure.
      }
    }
    throw error;
  }
  try {
    syncDir(journalDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`REBUILD_POST_COMMIT_SYNC_FAILED:${detail}`, { cause: error });
  }
}

function writeTargetFileAtomically(targetPath: string, content: string, tmpIndex = 0) {
  const resolvedTarget = path.resolve(targetPath);
  const targetStat = statRegularTarget(resolvedTarget);
  const targetDir = path.dirname(resolvedTarget);
  mkdirSync(targetDir, { recursive: true });
  const publishMode = targetStat ? targetStat.mode & 0o777 : DEFAULT_PUBLISHED_FILE_MODE;
  const tmpPath = `${resolvedTarget}.tmp.${process.pid}.${tmpIndex}.${randomBytes(6).toString("hex")}`;
  writeExclusiveTempFile(tmpPath, content, publishMode);
  try {
    renameSync(tmpPath, resolvedTarget);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp target file after failed rename.
    }
    throw error;
  }
  syncDirectory(targetDir);
}

export function resolveRebuildLockPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), "pipeline/cache/home-300m-rebuild.lock.sqlite");
}

export function withRebuildLock<T>(lockPath: string, fn: () => PromiseLike<T>): Promise<T>;
export function withRebuildLock<T>(lockPath: string, fn: () => T): T;
export function withRebuildLock(lockPath: string, fn: () => unknown): unknown {
  const lock = acquireRebuildLock(lockPath);
  const release = () => releaseRebuildLock(lock);
  let asyncResult = false;
  try {
    const result = fn();
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      "then" in result &&
      typeof result.then === "function"
    ) {
      const pending = Promise.resolve(result).finally(release);
      asyncResult = true;
      return pending;
    }
    return result;
  } finally {
    if (!asyncResult) release();
  }
}

export async function withRebuildLockAsync<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  return withRebuildLock(lockPath, fn);
}

const DEFAULT_REBUILD_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export function rebuildHome300m(options?: {
  writeCandidates?: boolean;
  allowUnpinnedInputs?: boolean;
  updateManifest?: boolean;
  repairCanonicalPackage?: boolean;
  // Require this host to reproduce the package bit for bit instead of reconciling float noise.
  exactFloats?: boolean;
  rootDir?: string;
  syncDir?: (dirPath: string) => void;
}) {
  const syncDir = options?.syncDir ?? syncDirectory;
  if (options?.writeCandidates && options?.updateManifest) {
    throw new Error("REBUILD_INCOMPATIBLE_FLAGS");
  }
  if (options?.repairCanonicalPackage && (options?.writeCandidates || options?.updateManifest)) {
    throw new Error("REBUILD_INCOMPATIBLE_FLAGS");
  }
  if (options?.allowUnpinnedInputs && !options?.writeCandidates) {
    throw new Error("REBUILD_ALLOW_UNPINNED_REQUIRES_CANDIDATES");
  }
  const repoRoot = options?.rootDir ? path.resolve(options.rootDir) : DEFAULT_REBUILD_ROOT;
  const inputDir = path.join(repoRoot, "pipeline/data/home-300m");
  const georefPath = path.join(repoRoot, "src/world/data/homeNeighborhood.georef.json");
  const enrichmentPath = path.join(repoRoot, "src/world/data/homeNeighborhood.enrichment.json");
  const outputPackagePath = path.join(repoRoot, "src/world/data/homeNeighborhood.json");
  const rulesPath = path.join(inputDir, "conflation-rules.json");
  const candidatesPath = path.join(inputDir, "conflation-rules.candidates.json");
  const manifestOutPath = path.join(inputDir, "manifest.json");
  const writeJournalPath = path.join(inputDir, ".rebuild-write-journal.json");
  const candidatesJournalPath = path.join(inputDir, ".candidates-write-journal.json");
  const lockPath = resolveRebuildLockPath(repoRoot);
  const manifestRecoveryPinPath = path.join(
    repoRoot,
    "pipeline/cache/home-300m-manifest-recovery-pin.json",
  );
  const resolvedOutputPackagePath = path.resolve(outputPackagePath);
  const resolvedGeorefPath = path.resolve(georefPath);
  const resolvedManifestOutPath = path.resolve(manifestOutPath);
  const resolvedCandidatesPath = path.resolve(candidatesPath);
  const resolvedOsmInputPath = path.resolve(inputDir, "osm-buildings-350m.offsets.json");
  const canonicalOutputPaths = new Set([
    resolvedOutputPackagePath,
    resolvedGeorefPath,
    resolvedManifestOutPath,
  ]);
  const candidateOutputPaths = new Set([resolvedCandidatesPath]);
  const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);
  const isFocalRevision = (value: unknown): value is string =>
    typeof value === "string" && /^h\d+-osm-[a-z]+-focal-\d+m-\d{4}-\d{2}-\d{2}$/.test(value);
  const REQUIRED_MANIFEST_INPUT_KEYS = [
    "focalAndRoadsSha256",
    "osmBuildingsSha256",
    "overtureMsSha256",
    "openBuildingsSha256",
    "conflationRulesSha256",
    "enrichmentMassingInputsSha256",
  ] as const;
  const writeManifestRecoveryPin = (
    expectedPackageSha256: string,
    manifestBytes: Buffer | null,
  ) => {
    const pinDir = path.dirname(manifestRecoveryPinPath);
    mkdirSync(pinDir, { recursive: true });
    const pinTmp = `${manifestRecoveryPinPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    const pinContent = `${JSON.stringify(
      {
        version: 1,
        packageSha256: expectedPackageSha256,
        manifestSha256: manifestBytes === null ? null : sha256(manifestBytes),
      },
      null,
      2,
    )}\n`;
    writeExclusiveTempFile(pinTmp, pinContent, PRIVATE_FILE_MODE);
    try {
      renameSync(pinTmp, manifestRecoveryPinPath);
    } catch (error) {
      try {
        rmSync(pinTmp, { force: true });
      } catch {
        // Best-effort cleanup of temp recovery pin on rename error.
      }
      throw error;
    }
    syncDir(pinDir);
  };
  const removeManifestRecoveryPin = () => {
    if (!existsSync(manifestRecoveryPinPath)) return;
    rmSync(manifestRecoveryPinPath, { force: true });
    syncDir(path.dirname(manifestRecoveryPinPath));
  };
  const validateCanonicalJournalEntries = (
    entries: ReadonlyArray<{ targetPath: string; backupBytes: Buffer | null }>,
    recoveryAnchor?: {
      expectedPackageSha256: string;
      requiresManifestEntry: boolean;
      expectedPreTransactionManifestSha256: string | null | undefined;
    },
  ) => {
    const hasPkgBackup = entries.some(
      (entry) => entry.targetPath === resolvedOutputPackagePath && entry.backupBytes !== null,
    );
    const hasGeorefBackup = entries.some(
      (entry) => entry.targetPath === resolvedGeorefPath && entry.backupBytes !== null,
    );
    const hasManifestEntry = entries.some((entry) => entry.targetPath === resolvedManifestOutPath);
    if (
      entries.length === 0 ||
      (recoveryAnchor?.requiresManifestEntry && !hasManifestEntry) ||
      (hasManifestEntry && (!hasPkgBackup || !hasGeorefBackup))
    ) {
      throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    }
    let restoredPkgWorld: WorldData | undefined;
    let restoredPkgSha: string | undefined;
    let restoredGeorefSha: string | undefined;
    let restoredManifest: Record<string, unknown> | undefined;
    let restoredManifestSha: string | undefined;
    let restoredManifestRawSha: string | undefined;
    for (const entry of entries) {
      if (entry.backupBytes === null) {
        if (
          entry.targetPath === resolvedManifestOutPath &&
          hasPkgBackup &&
          hasGeorefBackup &&
          (!recoveryAnchor || recoveryAnchor.expectedPreTransactionManifestSha256 === null)
        ) {
          continue;
        }
        throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      }
      const text = entry.backupBytes.toString("utf8");
      if (entry.targetPath === resolvedOutputPackagePath) {
        const parsedPkg = parseWorldPackage(text);
        if (!parsedPkg.ok || !validateWorld(parsedPkg.world).valid) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        const home58 = parsedPkg.world.buildings.find((b) => b.localId === "building-focal-home");
        if (!home58 || sha256(JSON.stringify(home58)) !== PRE_PR_HOME_58_SHA256) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        const focals = parsedPkg.world.buildings.filter((b) => b.provenance.source === "survey");
        if (focals.length !== 15 || hashFocalBuildings(focals) !== PRE_PR_FOCAL_BUILDINGS_SHA256) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        restoredPkgWorld = parsedPkg.world;
        try {
          restoredPkgSha = sha256(JSON.stringify(JSON.parse(text)));
        } catch {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
      } else if (entry.targetPath === resolvedGeorefPath) {
        const parsedGeoref = parsePackageGeoreference(text);
        if (
          !parsedGeoref ||
          hashGeorefOrigin(parsedGeoref.origin) !== PRE_PR_GEOREF_ORIGIN_SHA256
        ) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        restoredGeorefSha = parsedGeoref.packageSha256;
      } else if (entry.targetPath === resolvedManifestOutPath) {
        let parsedManifest: unknown;
        try {
          parsedManifest = JSON.parse(text);
        } catch {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        const m = parsedManifest;
        if (
          !isPlainRecord(m) ||
          typeof m["packageSha256"] !== "string" ||
          !/^[0-9a-f]{64}$/.test(m["packageSha256"]) ||
          m["home58Sha256"] !== PRE_PR_HOME_58_SHA256 ||
          !isPlainRecord(m["inputs"]) ||
          !isPlainRecord(m["inputReleases"]) ||
          !isPlainRecord(m["extractionPolicy"])
        ) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        restoredManifest = m;
        restoredManifestSha = m["packageSha256"];
        restoredManifestRawSha = sha256(entry.backupBytes);
      }
    }
    if (
      restoredPkgSha !== undefined &&
      restoredGeorefSha !== undefined &&
      restoredPkgSha !== restoredGeorefSha
    ) {
      throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    }
    const anchorSha = restoredPkgSha ?? restoredGeorefSha;
    if (
      restoredManifestSha !== undefined &&
      anchorSha !== undefined &&
      restoredManifestSha !== anchorSha
    ) {
      throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    }
    if (recoveryAnchor) {
      if (anchorSha === undefined || anchorSha !== recoveryAnchor.expectedPackageSha256) {
        throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      }
      if (restoredManifest !== undefined) {
        if (
          !restoredPkgWorld ||
          restoredManifest["packageSha256"] !== recoveryAnchor.expectedPackageSha256 ||
          restoredManifest["datasetRevision"] !== restoredPkgWorld.manifest.datasetRevision ||
          restoredManifest["roads"] !== restoredPkgWorld.roads.length ||
          restoredManifest["lots"] !== restoredPkgWorld.lots.length ||
          canonicalJson(restoredManifest["buildings"]) !==
            canonicalJson(summarizeBuildings(restoredPkgWorld.buildings)) ||
          !isPlainRecord(restoredManifest["filters"]) ||
          !isPlainRecord(restoredManifest["conflation"])
        ) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        const restoredInputs = restoredManifest["inputs"] as Record<string, unknown>;
        const restoredReleases = restoredManifest["inputReleases"] as Record<string, unknown>;
        for (const key of REQUIRED_MANIFEST_INPUT_KEYS) {
          const val = restoredInputs[key];
          if (typeof val !== "string" || !/^[0-9a-f]{64}$/.test(val)) {
            throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
          }
        }
        const osmSource = restoredPkgWorld.manifest.sources?.find((s) => s.kind === "osm");
        const msSource = restoredPkgWorld.manifest.sources?.find((s) => s.kind === "overture");
        const gobSource = restoredPkgWorld.manifest.sources?.find(
          (s) => s.kind === "open_buildings",
        );
        if (
          !isFocalRevision(restoredReleases["focalExtractedFromRevision"]) ||
          typeof restoredReleases["osmFetchedAt"] !== "string" ||
          restoredReleases["osmFetchedAt"] !== osmSource?.observedAt ||
          osmSource?.revision !== `osm-api-0.6-${restoredReleases["osmFetchedAt"]}` ||
          typeof restoredReleases["overtureMsRelease"] !== "string" ||
          restoredReleases["overtureMsRelease"] !== msSource?.revision ||
          typeof restoredReleases["openBuildingsRelease"] !== "string" ||
          restoredReleases["openBuildingsRelease"] !== gobSource?.revision
        ) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        // Authenticate historical policy bytes, not their equality to the current policy.
        if (restoredManifestRawSha !== recoveryAnchor.expectedPreTransactionManifestSha256) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
      }
    }
    if (
      restoredPkgSha !== undefined &&
      restoredGeorefSha === undefined &&
      existsSync(resolvedGeorefPath)
    ) {
      const diskGeoref = parsePackageGeoreference(readFileSync(resolvedGeorefPath, "utf8"));
      if (
        diskGeoref &&
        (diskGeoref.packageSha256 !== restoredPkgSha ||
          hashGeorefOrigin(diskGeoref.origin) !== PRE_PR_GEOREF_ORIGIN_SHA256)
      ) {
        throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      }
    }
    if (
      restoredGeorefSha !== undefined &&
      restoredPkgSha === undefined &&
      existsSync(resolvedOutputPackagePath)
    ) {
      try {
        const diskPkgText = readFileSync(resolvedOutputPackagePath, "utf8");
        const parsedDiskPkg = parseWorldPackage(diskPkgText);
        if (
          parsedDiskPkg.ok &&
          sha256(JSON.stringify(JSON.parse(diskPkgText))) !== restoredGeorefSha
        ) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
      } catch (err) {
        if (err instanceof Error && err.message === "REBUILD_WRITE_JOURNAL_UNTRUSTED") throw err;
      }
    }
  };
  const readInput = (fileName: string) => readFileSync(path.join(inputDir, fileName), "utf8");
  const parseOvertureRelease = (
    raw: GeoJsonFeatureCollection & { release?: unknown; licence?: unknown },
    sourceLabel: string,
    expectedLicence: string,
    expectedDataset: string,
  ) => {
    const release = typeof raw.release === "string" ? raw.release.trim() : "";
    if (!/^\d{4}-\d{2}-\d{2}\.\d+$/.test(release)) {
      throw new Error(`REBUILD_INPUT_RELEASE_MISSING:${sourceLabel}`);
    }
    const licence = typeof raw.licence === "string" ? raw.licence.trim() : "";
    if (licence !== expectedLicence) {
      throw new Error(`REBUILD_INPUT_LICENCE_MISMATCH:${sourceLabel}`);
    }
    for (const feature of raw.features) {
      const dataset = feature.properties?.["primary_dataset"];
      if (dataset !== undefined && dataset !== expectedDataset) {
        throw new Error(sourceLabel + " dataset mismatch");
      }
    }
    return { release, releaseDate: release.replace(/\.\d+$/, ""), licence };
  };
  const readRebuildInputsSnapshot = (allowMissingRules: boolean, origin: GeodeticPoint) => {
    const enrichmentTemplate = JSON.parse(readFileSync(enrichmentPath, "utf8")) as EnrichmentLayer;
    const focalRaw = readInput("focal-survey-and-roads.json");
    const readSource = (name: string) => decodeHomeSource(readInput(name), origin);
    const osmRawText = readSource("osm-buildings-350m.offsets.json");
    const msRawText = readSource("overture-ms-350m.offsets.json");
    const gobRawText = readSource("open-buildings-350m.offsets.json");
    if (!allowMissingRules && !existsSync(rulesPath)) {
      throw new Error("REBUILD_CONFLATION_RULES_MISSING");
    }
    const rulesRawText = existsSync(rulesPath) ? readInput("conflation-rules.json") : "[]";
    const actualInputHashes = {
      focalAndRoadsSha256: sha256(focalRaw),
      osmBuildingsSha256: sha256(osmRawText),
      overtureMsSha256: sha256(msRawText),
      openBuildingsSha256: sha256(gobRawText),
      conflationRulesSha256: sha256(rulesRawText),
      enrichmentMassingInputsSha256: hashEnrichmentMassingInputs(enrichmentTemplate),
    };
    const focalData = JSON.parse(focalRaw) as {
      extractedFromRevision?: unknown;
      roads: RoadSegment[];
      focalBuildings: Building[];
    };
    const focalExtractedFromRevision =
      typeof focalData.extractedFromRevision === "string"
        ? focalData.extractedFromRevision.trim()
        : "";
    if (!isFocalRevision(focalExtractedFromRevision)) {
      throw new Error("REBUILD_INPUT_RELEASE_MISSING:focal");
    }
    const osmSnapshot = JSON.parse(osmRawText) as OsmOverpassSnapshot & {
      fetchedAt?: unknown;
      source?: unknown;
      licence?: unknown;
    };
    const osmFetchedAt =
      typeof osmSnapshot.fetchedAt === "string" ? osmSnapshot.fetchedAt.trim() : "";
    if (!osmFetchedAt) {
      throw new Error("REBUILD_INPUT_RELEASE_MISSING:osm");
    }
    const osmSource = typeof osmSnapshot.source === "string" ? osmSnapshot.source.trim() : "";
    if (osmSource !== EXPECTED_OSM_SNAPSHOT_SOURCE) {
      throw new Error("REBUILD_INPUT_SOURCE_MISMATCH:osm");
    }
    const osmLicence = typeof osmSnapshot.licence === "string" ? osmSnapshot.licence.trim() : "";
    if (osmLicence !== EXPECTED_OSM_SNAPSHOT_LICENCE) {
      throw new Error("REBUILD_INPUT_LICENCE_MISMATCH:osm");
    }
    const msCollection = JSON.parse(msRawText) as GeoJsonFeatureCollection & {
      release?: unknown;
      licence?: unknown;
    };
    const gobCollection = JSON.parse(gobRawText) as GeoJsonFeatureCollection & {
      release?: unknown;
      licence?: unknown;
    };
    const msRelease = parseOvertureRelease(
      msCollection,
      "overtureMs",
      "ODbL-1.0",
      "Microsoft ML Buildings",
    );
    const gobRelease = parseOvertureRelease(
      gobCollection,
      "openBuildings",
      "CC-BY-4.0",
      "Google Open Buildings",
    );
    const actualInputReleases = {
      focalExtractedFromRevision,
      osmFetchedAt,
      overtureMsRelease: msRelease.release,
      openBuildingsRelease: gobRelease.release,
    };
    return {
      enrichmentTemplate,
      actualInputHashes,
      actualInputReleases,
      focalData,
      osmSnapshot: osmSnapshot as OsmOverpassSnapshot & {
        fetchedAt: string;
        source: string;
        licence: string;
      },
      osmFetchedAt,
      osmLicence,
      msCollection,
      gobCollection,
      msRelease,
      gobRelease,
      rulesRawText,
    };
  };
  const readCanonicalRecoveryAnchor = (startingTransaction = false) => {
    try {
      const parsedEnrichment = JSON.parse(readFileSync(enrichmentPath, "utf8")) as {
        basePackageSha256?: unknown;
      };
      if (
        typeof parsedEnrichment?.basePackageSha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(parsedEnrichment.basePackageSha256)
      ) {
        throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      }
      const expectedPackageSha256 = parsedEnrichment.basePackageSha256;
      let diskManifestRawSha: string | undefined;
      if (existsSync(manifestOutPath)) {
        try {
          const diskManifestBytes = readFileSync(manifestOutPath);
          const diskManifest = JSON.parse(diskManifestBytes.toString("utf8")) as unknown;
          // Multi-file manifest journals only exist when packageSha256 changes, so matching basePackageSha256 identifies pre-rename state.
          if (
            isPlainRecord(diskManifest) &&
            diskManifest["packageSha256"] === expectedPackageSha256
          ) {
            diskManifestRawSha = sha256(diskManifestBytes);
          }
        } catch {
          // Interrupted/corrupt manifest on disk falls back to independent recovery pin.
        }
      }
      // Only the writer observing the pre-state may turn absence into an authenticated tombstone.
      let expectedPreTransactionManifestSha256: string | null | undefined =
        startingTransaction && !existsSync(manifestOutPath) ? null : diskManifestRawSha;
      const hasRecoveryPin = existsSync(manifestRecoveryPinPath);
      if (hasRecoveryPin) {
        const pinRaw = JSON.parse(readFileSync(manifestRecoveryPinPath, "utf8")) as unknown;
        if (
          !isPlainRecord(pinRaw) ||
          pinRaw["version"] !== 1 ||
          pinRaw["packageSha256"] !== expectedPackageSha256 ||
          (pinRaw["manifestSha256"] !== null &&
            (typeof pinRaw["manifestSha256"] !== "string" ||
              !/^[0-9a-f]{64}$/.test(pinRaw["manifestSha256"])))
        ) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        if (diskManifestRawSha !== undefined && diskManifestRawSha !== pinRaw["manifestSha256"]) {
          throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
        }
        expectedPreTransactionManifestSha256 = pinRaw["manifestSha256"];
      }
      return {
        expectedPackageSha256,
        requiresManifestEntry:
          hasRecoveryPin || diskManifestRawSha === undefined || startingTransaction,
        expectedPreTransactionManifestSha256,
      };
    } catch {
      throw new Error("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    }
  };
  const isValidCandidateRulesJson = (bytes: Buffer): boolean => {
    try {
      return Array.isArray(JSON.parse(bytes.toString("utf8")));
    } catch {
      return false;
    }
  };

  const canonicalRecovery: NonNullable<Parameters<typeof recoverWriteJournal>[2]> = {
    preserveTargetModes: true,
    validateEntries: (entries) =>
      validateCanonicalJournalEntries(entries, readCanonicalRecoveryAnchor()),
    ...(options?.syncDir ? { syncDir } : {}),
  };

  return withRebuildLock(lockPath, () => {
    if (options?.writeCandidates) {
      if (existsSync(writeJournalPath)) {
        throw new Error("REBUILD_PENDING_CANONICAL_RECOVERY");
      }
      sweepTargetTempFiles([resolvedOsmInputPath]);
    } else {
      const hadJournal = existsSync(writeJournalPath);
      recoverWriteJournal(writeJournalPath, canonicalOutputPaths, canonicalRecovery);
      if (existsSync(manifestRecoveryPinPath)) {
        if (!hadJournal) {
          syncDir(path.dirname(writeJournalPath));
        }
        removeManifestRecoveryPin();
      }
      sweepTargetTempFiles([resolvedOsmInputPath]);
      if (!options?.repairCanonicalPackage && !existsSync(resolvedOutputPackagePath)) {
        throw new Error("REBUILD_CANONICAL_PACKAGE_MISSING");
      }
    }
    sweepTargetTempFiles([manifestRecoveryPinPath]);

    if (options?.repairCanonicalPackage) {
      statRegularTarget(resolvedOutputPackagePath);
      statRegularTarget(resolvedGeorefPath);
    }

    const parsedGeoref = parsePackageGeoreference(readFileSync(georefPath, "utf8"));
    if (!parsedGeoref) {
      throw new Error("REBUILD_GEOREF_INVALID");
    }
    if (hashGeorefOrigin(parsedGeoref.origin) !== PRE_PR_GEOREF_ORIGIN_SHA256) {
      throw new Error("REBUILD_GEOREF_ORIGIN_MISMATCH");
    }
    const georef = parsedGeoref;
    const allowMissingRules = Boolean(options?.writeCandidates && options?.allowUnpinnedInputs);
    const {
      enrichmentTemplate,
      actualInputHashes,
      actualInputReleases,
      focalData,
      osmSnapshot,
      osmFetchedAt,
      osmLicence,
      msCollection,
      gobCollection,
      msRelease,
      gobRelease,
      rulesRawText,
    } = readRebuildInputsSnapshot(allowMissingRules, georef.origin);

    let unchangedUpdateInputs = false;
    if (options?.updateManifest) {
      const enrichmentPin = enrichmentTemplate.basePackageSha256;
      if (
        typeof enrichmentPin !== "string" ||
        !/^[0-9a-f]{64}$/.test(enrichmentPin) ||
        georef.packageSha256 !== enrichmentPin
      ) {
        throw new Error("REBUILD_ENRICHMENT_PIN_DESYNC");
      }
      let diskPkgSha: string;
      try {
        diskPkgSha = sha256(JSON.stringify(JSON.parse(readFileSync(outputPackagePath, "utf8"))));
      } catch {
        throw new Error("REBUILD_ENRICHMENT_PIN_DESYNC");
      }
      if (diskPkgSha !== enrichmentPin) {
        throw new Error("REBUILD_ENRICHMENT_PIN_DESYNC");
      }
      if (existsSync(manifestOutPath)) {
        let existingManifest: unknown;
        try {
          existingManifest = JSON.parse(readFileSync(manifestOutPath, "utf8"));
        } catch {
          throw new Error("REBUILD_ENRICHMENT_PIN_DESYNC");
        }
        if (
          !isPlainRecord(existingManifest) ||
          typeof existingManifest["packageSha256"] !== "string" ||
          existingManifest["packageSha256"] !== enrichmentPin
        ) {
          throw new Error("REBUILD_ENRICHMENT_PIN_DESYNC");
        }
        unchangedUpdateInputs =
          canonicalJson(existingManifest["inputs"]) === canonicalJson(actualInputHashes) &&
          canonicalJson(existingManifest["inputReleases"]) === canonicalJson(actualInputReleases) &&
          canonicalJson(existingManifest["extractionPolicy"]) ===
            canonicalJson(CANONICAL_EXTRACTION_POLICY);
      }
    }

    const requirePinnedInputs =
      !options?.updateManifest && !(options?.writeCandidates && options?.allowUnpinnedInputs);

    const pinnedManifest =
      requirePinnedInputs && existsSync(manifestOutPath)
        ? (JSON.parse(readFileSync(manifestOutPath, "utf8")) as Record<string, unknown> & {
            packageSha256?: string;
            inputs?: Record<string, string>;
            inputReleases?: Record<string, string>;
          })
        : null;

    if (requirePinnedInputs) {
      if (!pinnedManifest) {
        throw new Error("REBUILD_MANIFEST_MISSING");
      }
      if (
        !pinnedManifest.inputs ||
        typeof pinnedManifest.inputs !== "object" ||
        !pinnedManifest.inputReleases ||
        typeof pinnedManifest.inputReleases !== "object" ||
        typeof pinnedManifest.packageSha256 !== "string" ||
        !pinnedManifest.packageSha256
      ) {
        throw new Error("REBUILD_MANIFEST_INVALID");
      }
      const pinnedInputs = pinnedManifest.inputs;
      for (const [key, actual] of Object.entries(actualInputHashes)) {
        if (pinnedInputs[key] !== actual) {
          throw new Error(`REBUILD_INPUT_HASH_MISMATCH:${key}`);
        }
      }
    }

    const focalHome = focalData.focalBuildings.find((b) => b.localId === "building-focal-home");
    if (!focalHome || sha256(JSON.stringify(focalHome)) !== PRE_PR_HOME_58_SHA256) {
      throw new Error("FOCAL_HOME_58_PRE_CHECK_FAILED");
    }
    if (
      focalData.focalBuildings.length !== 15 ||
      hashFocalBuildings(focalData.focalBuildings) !== PRE_PR_FOCAL_BUILDINGS_SHA256
    ) {
      throw new Error("FOCAL_BUILDINGS_PRE_CHECK_FAILED");
    }

    if (requirePinnedInputs && pinnedManifest?.inputReleases) {
      for (const [key, actual] of Object.entries(actualInputReleases)) {
        if (pinnedManifest.inputReleases[key] !== actual) {
          throw new Error(`REBUILD_INPUT_RELEASE_MISMATCH:${key}`);
        }
      }
    }

    const osmConverted = osmOverpassToGeoJsonWithDiagnostics(osmSnapshot);
    const osmBlockingDiagnostics = osmConverted.diagnostics.filter((d) => d.severity !== "review");
    if (osmBlockingDiagnostics.length > 0) {
      throw new Error(`OSM_DIAGNOSTICS_PRESENT:${JSON.stringify(osmBlockingDiagnostics)}`);
    }
    const osmReviewDiagnostics = osmConverted.diagnostics.filter((d) => d.severity === "review");
    for (const diagnostic of osmReviewDiagnostics) {
      if (diagnostic.code !== "STANDALONE_OUTER_REQUIRES_REVIEW" || !diagnostic.memberId) {
        throw new Error(`OSM_DIAGNOSTICS_PRESENT:${JSON.stringify([diagnostic])}`);
      }
    }
    const osmFeatureByRawId = new Map<string, GeoJsonFeature>();
    for (const feature of osmConverted.collection.features) {
      if (feature.id !== undefined && feature.id !== null) {
        osmFeatureByRawId.set(String(feature.id).trim(), feature);
      }
    }

    const osmNormalized = normalizeGeoJsonSource(osmConverted.collection, {
      origin: georef.origin,
      datasetRevision: "osm-300m",
      source: {
        kind: "osm",
        namespace: "osm-300m-primary",
        revision: `osm-api-0.6-${osmFetchedAt}`,
        licence: osmLicence,
        observedAt: osmFetchedAt,
      },
    });
    const msNormalized = normalizeGeoJsonSource(msCollection, {
      origin: georef.origin,
      datasetRevision: "overture-ms-300m",
      source: {
        kind: "overture",
        namespace: `overture-${msRelease.releaseDate}`,
        revision: msRelease.release,
        licence: msRelease.licence,
      },
    });
    const gobConfidentFeatures: GeoJsonFeatureCollection["features"] = [];
    let gobDroppedConfidence = 0;
    for (const feature of gobCollection.features) {
      const conf = feature.properties?.["confidence"];
      if (
        typeof conf === "number" &&
        Number.isFinite(conf) &&
        conf >= OPEN_BUILDINGS_MIN_CONFIDENCE &&
        conf <= OPEN_BUILDINGS_MAX_CONFIDENCE
      ) {
        gobConfidentFeatures.push(feature);
      } else {
        gobDroppedConfidence += 1;
      }
    }
    const gobNormalized = normalizeGeoJsonSource(
      { type: "FeatureCollection", features: gobConfidentFeatures },
      {
        origin: georef.origin,
        datasetRevision: "open-buildings-300m",
        source: {
          kind: "open_buildings",
          namespace: `overture-${gobRelease.releaseDate}-open-buildings`,
          revision: gobRelease.release,
          licence: gobRelease.licence,
        },
      },
    );

    const roadStrips = buildRoadStrips(focalData.roads);
    const laneSamples = buildVehicleLaneSamples(focalData.roads, {
      signalIntersection: HOME_SIGNAL_INTERSECTION,
    });
    const estimatedHeightCap = maxEstimatedBuildingHeight(enrichmentTemplate);
    const focalBounds = focalData.focalBuildings.flatMap((building) =>
      buildingGeometries(building).map((geometry) => ({
        geometry,
        bounds: surfaceBounds(geometry),
      })),
    );

    const osmFiltered = filterTier(
      osmNormalized.buildings,
      roadStrips,
      laneSamples,
      focalBounds,
      {
        input: osmConverted.collection.features.length,
        belowMinConfidence: 0,
        normalizedInput: osmConverted.collection.features.length,
      },
      estimatedHeightCap,
    );
    const osmKeptIds = new Set(osmFiltered.kept.map((building) => building.localId));
    const osmKeptPartParentByPartId = new Map<string, Building>();
    for (const building of osmFiltered.kept) {
      for (const part of building.parts ?? []) {
        osmKeptPartParentByPartId.set(part.localId, building);
      }
    }
    const resolveNormalizedOsmEntity = (feat: GeoJsonFeature) => {
      const partTag = feat.properties?.["building:part"];
      const isPart = partTag !== undefined && partTag !== "no";
      const localId = stableLocalId(isPart ? "part" : "building", feat, "osm", "osm-300m-primary");
      const active = isPart ? osmKeptPartParentByPartId.has(localId) : osmKeptIds.has(localId);
      return { localId, isPart, active };
    };
    const requiredReviewPairs: Array<[string, string]> = [];
    const requiredPartReviewPairs: Array<[string, string]> = [];
    for (const diagnostic of osmReviewDiagnostics) {
      const relationFeature = osmFeatureByRawId.get(diagnostic.elementId);
      const memberFeature = osmFeatureByRawId.get(diagnostic.memberId!);
      if (!relationFeature || !memberFeature) {
        throw new Error(
          `REBUILD_UNRESOLVED_OSM_REVIEW_MISSING_FEATURE:${diagnostic.elementId}::${diagnostic.memberId}`,
        );
      }
      const relationEntity = resolveNormalizedOsmEntity(relationFeature);
      const memberEntity = resolveNormalizedOsmEntity(memberFeature);
      if (!relationEntity.active || !memberEntity.active) continue;
      if (!relationEntity.isPart && !memberEntity.isPart) {
        requiredReviewPairs.push([relationEntity.localId, memberEntity.localId]);
      } else {
        requiredPartReviewPairs.push([relationEntity.localId, memberEntity.localId]);
      }
    }
    const msFiltered = filterTier(
      msNormalized.buildings,
      roadStrips,
      laneSamples,
      focalBounds,
      {
        input: msCollection.features.length,
        belowMinConfidence: 0,
        normalizedInput: msCollection.features.length,
      },
      estimatedHeightCap,
    );
    const gobFiltered = filterTier(
      gobNormalized.buildings,
      roadStrips,
      laneSamples,
      focalBounds,
      {
        input: gobCollection.features.length,
        belowMinConfidence: gobDroppedConfidence,
        normalizedInput: gobConfidentFeatures.length,
      },
      estimatedHeightCap,
    );

    const allTierBuildingById = new Map<string, Building>();
    const allTierPartParentByPartId = new Map<string, Building>();
    const allTierPartById = new Map<
      string,
      { parent: Building; part: NonNullable<Building["parts"]>[number] }
    >();
    const allTierIndexByEntityId = new Map<string, number>();
    [focalData.focalBuildings, osmFiltered.kept, msFiltered.kept, gobFiltered.kept].forEach(
      (tierBuildings, tierIndex) => {
        for (const building of tierBuildings) {
          if (!allTierBuildingById.has(building.localId)) {
            allTierBuildingById.set(building.localId, building);
          }
          if (!allTierIndexByEntityId.has(building.localId)) {
            allTierIndexByEntityId.set(building.localId, tierIndex);
          }
          for (const part of building.parts ?? []) {
            if (!allTierPartParentByPartId.has(part.localId)) {
              allTierPartParentByPartId.set(part.localId, building);
              allTierPartById.set(part.localId, { parent: building, part });
            }
            if (!allTierIndexByEntityId.has(part.localId)) {
              allTierIndexByEntityId.set(part.localId, tierIndex);
            }
          }
        }
      },
    );

    const focalSourceMeta: WorldSourceMetadata = {
      namespace: "owner-focal-block-2026-11",
      kind: "survey",
      revision: "2026-11-28",
      licence: "Owner-Authorized",
    };
    const osmSourceMeta = osmNormalized.manifest.sources![0]!;
    const msSourceMeta = msNormalized.manifest.sources![0]!;
    const gobSourceMeta = gobNormalized.manifest.sources![0]!;

    const parsedRules = JSON.parse(rulesRawText) as unknown;
    if (!Array.isArray(parsedRules)) throw new Error("REBUILD_CONFLATION_RULES_INVALID");
    const isPartRule = (rule: ConflationRule) =>
      allTierPartParentByPartId.has(rule.primaryBuildingId) ||
      allTierPartParentByPartId.has(rule.duplicateBuildingId) ||
      rule.primaryBuildingId.startsWith("part-") ||
      rule.duplicateBuildingId.startsWith("part-");
    const explicitPartRules: ConflationRule[] = [];
    const explicitBuildingRules: ConflationRule[] = [];
    for (const rawRule of parsedRules) {
      assertValidConflationRuleEntry(rawRule);
      if (isPartRule(rawRule)) {
        explicitPartRules.push(rawRule);
      } else {
        explicitBuildingRules.push(rawRule);
      }
    }

    const partPairKey = (a: string, b: string) => (a < b ? `${a}::${b}` : `${b}::${a}`);
    const partRuleByKey = new Map<string, ConflationRule>();
    const suppressedPartTargets = new Set<string>();
    const protectedPartRuleSurvivorIds = new Set<string>();
    const stalePartRules: Array<{
      primaryBuildingId: string;
      duplicateBuildingId: string;
      action: "suppress" | "keep-both";
      reason: string;
      staleCode: "CONFLATE_RULE_TARGET_NOT_FOUND" | "CONFLATE_STALE_SUPPRESS_RULE";
    }> = [];
    const ownerBuildingIdForEntity = (id: string) =>
      allTierPartParentByPartId.get(id)?.localId ?? id;
    const entityExistsInAnyTier = (id: string) =>
      allTierBuildingById.has(id) || allTierPartParentByPartId.has(id);
    const preSuppressionMassingBySource = buildMassingBySource(
      wrapTierWorld("all-part-rules", osmSourceMeta, focalData.roads, [
        ...focalData.focalBuildings,
        ...osmFiltered.kept,
        ...msFiltered.kept,
        ...gobFiltered.kept,
      ]),
      enrichmentTemplate,
    );
    const preSuppressionBuildingById = new Map<string, Building>(
      [
        ...focalData.focalBuildings,
        ...osmFiltered.kept,
        ...msFiltered.kept,
        ...gobFiltered.kept,
      ].map((building) => [building.localId, structuredClone(building)]),
    );
    const partRuleTargetVolumes = (
      id: string,
      siblingOwnerId?: string,
      excludedIds?: ReadonlySet<string>,
      forSurvivor = false,
      massingMap: ReadonlyMap<
        string,
        readonly PlannedMassingItem[]
      > = preSuppressionMassingBySource,
      sourceBuildings: ReadonlyMap<string, Building> = allTierBuildingById,
    ): BuildingBridgeVolume[] => {
      const partEntry = allTierPartById.get(id);
      if (partEntry) {
        if (excludedIds?.has(id) || (forSurvivor && excludedIds?.has(partEntry.parent.localId))) {
          return [];
        }
        if (forSurvivor && massingMap.get(partEntry.parent.localId)?.length) return [];
        return [
          renderedElementVolume(
            partEntry.part,
            partEntry.parent.baseElevation ?? 0,
            partEntry.parent.roofColor,
            partEntry.part.localId,
          ),
        ];
      }
      const building = sourceBuildings.get(id);
      if (!building || excludedIds?.has(id)) return [];
      const fallbackBaseY = building.baseElevation ?? 0;
      if (massingMap.get(building.localId)?.length) {
        return renderedBuildingVolumes(building, massingMap);
      }
      const survivingParts = (building.parts ?? []).filter(
        (part) => !excludedIds?.has(part.localId),
      );
      if (building.localId === siblingOwnerId || survivingParts.length === 0) {
        return [renderedElementVolume(building, fallbackBaseY, building.roofColor)];
      }
      const vols = survivingParts.map((part) =>
        renderedElementVolume(part, fallbackBaseY, building.roofColor, part.localId),
      );
      if (assessWallHeight(building, false).status === "unknown") {
        vols.push(renderedElementVolume(building, fallbackBaseY, building.roofColor));
      }
      return vols;
    };
    const partRuleVolumesOverlap = (
      volumesA: readonly BuildingBridgeVolume[],
      volumesB: readonly BuildingBridgeVolume[],
    ): boolean =>
      volumesA.some((va) => volumesB.some((vb) => renderedVolumesPairOverlap(va, vb, true)));
    for (const rule of explicitPartRules) {
      assertValidConflationRuleEntry(rule);
      const action = rule.action === undefined ? "suppress" : rule.action;
      if (rule.primaryBuildingId === rule.duplicateBuildingId) {
        throw new Error("CONFLATE_RULE_SELF_REFERENCE");
      }
      if (
        !entityExistsInAnyTier(rule.primaryBuildingId) ||
        !entityExistsInAnyTier(rule.duplicateBuildingId)
      ) {
        if (options?.writeCandidates) {
          stalePartRules.push({
            primaryBuildingId: rule.primaryBuildingId,
            duplicateBuildingId: rule.duplicateBuildingId,
            action,
            reason: rule.reason,
            staleCode: "CONFLATE_RULE_TARGET_NOT_FOUND",
          });
          continue;
        }
        throw new Error("CONFLATE_RULE_TARGET_NOT_FOUND");
      }
      const primaryTierIndex = allTierIndexByEntityId.get(rule.primaryBuildingId)!;
      const dupTierIndex = allTierIndexByEntityId.get(rule.duplicateBuildingId)!;
      if (primaryTierIndex > dupTierIndex || (action === "suppress" && dupTierIndex === 0)) {
        throw new Error("CONFLATE_RULE_SOURCE_ROLE_INVALID");
      }
      if (action === "suppress" && rule.allowNonOverlapping !== true) {
        const primaryOwnerId = allTierPartById.get(rule.primaryBuildingId)?.parent.localId;
        const dupOwnerId = allTierPartById.get(rule.duplicateBuildingId)?.parent.localId;
        const primaryVols = partRuleTargetVolumes(
          rule.primaryBuildingId,
          dupOwnerId,
          undefined,
          true,
        );
        const dupVols = partRuleTargetVolumes(
          rule.duplicateBuildingId,
          primaryOwnerId,
          undefined,
          false,
        );
        if (!partRuleVolumesOverlap(primaryVols, dupVols)) {
          if (options?.writeCandidates) {
            stalePartRules.push({
              primaryBuildingId: rule.primaryBuildingId,
              duplicateBuildingId: rule.duplicateBuildingId,
              action,
              reason: rule.reason,
              staleCode: "CONFLATE_STALE_SUPPRESS_RULE",
            });
            continue;
          }
          throw new Error("CONFLATE_STALE_SUPPRESS_RULE");
        }
      }
      const key = partPairKey(rule.primaryBuildingId, rule.duplicateBuildingId);
      const existing = partRuleByKey.get(key);
      if (existing) {
        if (!sameConflationDecision(existing, rule)) {
          throw new Error(`REBUILD_CONFLICTING_OSM_REVIEW_RULE:${key}`);
        }
        continue;
      }
      partRuleByKey.set(key, rule);
      if (action === "suppress") {
        if (suppressedPartTargets.has(rule.duplicateBuildingId)) {
          throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
        }
        suppressedPartTargets.add(rule.duplicateBuildingId);
      } else {
        protectedPartRuleSurvivorIds.add(ownerBuildingIdForEntity(rule.duplicateBuildingId));
      }
      protectedPartRuleSurvivorIds.add(ownerBuildingIdForEntity(rule.primaryBuildingId));
    }
    let validatedPartRules = [...partRuleByKey.values()].map((rule) => ({ ...rule }));
    for (const rule of validatedPartRules) {
      const action = rule.action ?? "suppress";
      if (
        suppressedPartTargets.has(rule.primaryBuildingId) ||
        (action === "suppress" && protectedPartRuleSurvivorIds.has(rule.duplicateBuildingId))
      ) {
        throw new Error("CONFLATE_PRIMARY_ALREADY_REMOVED");
      }
      if (action === "keep-both" && suppressedPartTargets.has(rule.duplicateBuildingId)) {
        throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
      }
    }
    const isPartSuppressRuleValidOnSurvivors = (rule: ConflationRule): boolean => {
      const action = rule.action ?? "suppress";
      if (action !== "suppress" || rule.allowNonOverlapping === true) return true;
      const primaryOwnerId = allTierPartById.get(rule.primaryBuildingId)?.parent.localId;
      const dupOwnerId = allTierPartById.get(rule.duplicateBuildingId)?.parent.localId;
      const primaryVols = partRuleTargetVolumes(
        rule.primaryBuildingId,
        dupOwnerId,
        suppressedPartTargets,
        true,
      );
      const dupExcluded = new Set(suppressedPartTargets);
      dupExcluded.delete(rule.duplicateBuildingId);
      const dupVols = partRuleTargetVolumes(
        rule.duplicateBuildingId,
        primaryOwnerId,
        dupExcluded,
        false,
      );
      return partRuleVolumesOverlap(primaryVols, dupVols);
    };
    while (true) {
      const staleIndices: number[] = [];
      for (let i = 0; i < validatedPartRules.length; i += 1) {
        const rule = validatedPartRules[i]!;
        if (!isPartSuppressRuleValidOnSurvivors(rule)) {
          if (!options?.writeCandidates) {
            throw new Error("CONFLATE_STALE_SUPPRESS_RULE");
          }
          staleIndices.push(i);
        }
      }
      if (staleIndices.length === 0) break;
      const staleSet = new Set(staleIndices);
      const nextValidated: typeof validatedPartRules = [];
      for (let i = 0; i < validatedPartRules.length; i += 1) {
        const rule = validatedPartRules[i]!;
        if (staleSet.has(i)) {
          partRuleByKey.delete(partPairKey(rule.primaryBuildingId, rule.duplicateBuildingId));
          suppressedPartTargets.delete(rule.duplicateBuildingId);
          stalePartRules.push({
            primaryBuildingId: rule.primaryBuildingId,
            duplicateBuildingId: rule.duplicateBuildingId,
            action: "suppress",
            reason: rule.reason,
            staleCode: "CONFLATE_STALE_SUPPRESS_RULE",
          });
        } else {
          nextValidated.push(rule);
        }
      }
      validatedPartRules = nextValidated;
      protectedPartRuleSurvivorIds.clear();
      for (const survivingRule of validatedPartRules) {
        if ((survivingRule.action ?? "suppress") === "keep-both") {
          protectedPartRuleSurvivorIds.add(
            ownerBuildingIdForEntity(survivingRule.duplicateBuildingId),
          );
        }
        protectedPartRuleSurvivorIds.add(ownerBuildingIdForEntity(survivingRule.primaryBuildingId));
      }
    }
    const remainingPartReviewPairs = requiredPartReviewPairs.filter(
      ([idA, idB]) =>
        !suppressedPartTargets.has(idA) &&
        !suppressedPartTargets.has(idB) &&
        !partRuleByKey.has(partPairKey(idA, idB)),
    );
    if (suppressedPartTargets.size > 0) {
      for (const tierBuildings of [osmFiltered.kept, msFiltered.kept, gobFiltered.kept]) {
        for (const building of tierBuildings) {
          if (!suppressedPartTargets.has(building.localId) || !building.parts?.length) continue;
          const remainingParts = building.parts.filter(
            (part) => !suppressedPartTargets.has(part.localId),
          );
          if (remainingParts.length > 0) {
            throw new Error(
              `REBUILD_SUPPRESSED_BUILDING_HAS_PARTS:${building.localId}:${remainingParts.map((part) => part.localId).join(",")}`,
            );
          }
        }
      }
      osmFiltered.kept = osmFiltered.kept.filter((b) => !suppressedPartTargets.has(b.localId));
      msFiltered.kept = msFiltered.kept.filter((b) => !suppressedPartTargets.has(b.localId));
      gobFiltered.kept = gobFiltered.kept.filter((b) => !suppressedPartTargets.has(b.localId));
      for (const tierBuildings of [osmFiltered.kept, msFiltered.kept, gobFiltered.kept]) {
        for (const b of tierBuildings) {
          if (!b.parts?.length) continue;
          const remainingParts = b.parts.filter((part) => !suppressedPartTargets.has(part.localId));
          if (remainingParts.length > 0) b.parts = remainingParts;
          else delete b.parts;
        }
      }
    }
    const activeRequiredReviewPairs =
      suppressedPartTargets.size > 0
        ? requiredReviewPairs.filter(
            ([idA, idB]) => !suppressedPartTargets.has(idA) && !suppressedPartTargets.has(idB),
          )
        : requiredReviewPairs;

    const rawOrigAreaById = new Map<string, number>();
    for (const b of focalData.focalBuildings) {
      rawOrigAreaById.set(b.localId, surfaceArea(b.geometry));
    }
    for (const [id, area] of osmFiltered.rawOrigAreaById) rawOrigAreaById.set(id, area);
    for (const [id, area] of msFiltered.rawOrigAreaById) rawOrigAreaById.set(id, area);
    for (const [id, area] of gobFiltered.rawOrigAreaById) rawOrigAreaById.set(id, area);

    const baseStage1Tiers: readonly (readonly Building[])[] = [
      focalData.focalBuildings,
      osmFiltered.kept,
      msFiltered.kept,
      gobFiltered.kept,
    ];
    const requiredReviewPairKeys = new Set(
      activeRequiredReviewPairs.map(([a, b]) => (a < b ? `${a}::${b}` : `${b}::${a}`)),
    );
    const makeTierWorlds = (tiers: readonly (readonly Building[])[]) => [
      wrapTierWorld("focal", focalSourceMeta, focalData.roads, [...tiers[0]!]),
      wrapTierWorld("osm", osmSourceMeta, [], [...tiers[1]!]),
      wrapTierWorld("ms", msSourceMeta, [], [...tiers[2]!]),
      wrapTierWorld("gob", gobSourceMeta, [], [...tiers[3]!]),
    ];

    const preConflationBuildingById = new Map<string, Building>();
    for (const tierBuildings of baseStage1Tiers) {
      for (const building of tierBuildings) {
        if (!preConflationBuildingById.has(building.localId)) {
          preConflationBuildingById.set(building.localId, building);
        }
      }
    }
    for (const rule of explicitBuildingRules) {
      if ((rule.action ?? "suppress") !== "suppress") continue;
      const target = preConflationBuildingById.get(rule.duplicateBuildingId);
      if (target?.parts?.length) {
        throw new Error(
          `REBUILD_SUPPRESSED_BUILDING_HAS_PARTS:${target.localId}:${target.parts.map((part) => part.localId).join(",")}`,
        );
      }
    }

    const staleBuildingRules: StaleConflationRule[] = [];
    let suppressedIds = new Set<string>(
      options?.writeCandidates
        ? []
        : explicitBuildingRules
            .filter((r) => (r.action ?? "suppress") === "suppress")
            .map((r) => r.duplicateBuildingId),
    );
    let trimmedResult: PartyWallTrimResult | null = null;
    let tierWorlds: WorldData[] = [];
    let rules: ConflationRule[] = explicitBuildingRules;
    let conflated: ConflationResult | null = null;
    let converged = false;

    for (let iter = 0; iter < PARTY_WALL_TRIM_MAX_ITERATIONS; iter += 1) {
      staleBuildingRules.length = 0;
      trimmedResult = applyPartyWallTrim(
        baseStage1Tiers,
        rawOrigAreaById,
        suppressedIds,
        requiredReviewPairKeys,
        roadStrips,
        laneSamples,
        focalBounds,
        estimatedHeightCap,
      );
      tierWorlds = makeTierWorlds(trimmedResult.tiers);
      rules = options?.writeCandidates
        ? generateValidatedCandidateRules(
            tierWorlds,
            enrichmentTemplate,
            activeRequiredReviewPairs,
            explicitBuildingRules,
            protectedPartRuleSurvivorIds,
            staleBuildingRules,
            remainingPartReviewPairs,
          )
        : explicitBuildingRules;
      conflated = conflateWorlds(tierWorlds, rules, {
        autoResolveReciprocal: true,
        canKeepBoth: (a, b) => canSeparateViaMassingInset(a, b, enrichmentTemplate),
        resolveBuildingVolumes: buildMassingOverrideVolumeResolver(tierWorlds, enrichmentTemplate),
        ...(protectedPartRuleSurvivorIds.size > 0
          ? { protectedSurvivorIds: protectedPartRuleSurvivorIds }
          : {}),
      });
      const nextSuppressed = new Set<string>(
        conflated.report.resolved
          .filter((res) => (res.action ?? "suppress") === "suppress")
          .map((res) => res.duplicateBuildingId),
      );
      const sameSet =
        nextSuppressed.size === suppressedIds.size &&
        [...nextSuppressed].every((id) => suppressedIds.has(id));
      if (sameSet) {
        converged = true;
        break;
      }
      suppressedIds = nextSuppressed;
    }
    if (!converged || !conflated || !trimmedResult) {
      throw new Error("REBUILD_PARTY_WALL_TRIM_DID_NOT_CONVERGE");
    }
    for (const [trimmedId, trimmerIds] of trimmedResult.trimmedAgainstById) {
      if (trimmerIds.some((tid) => suppressedIds.has(tid))) {
        throw new Error(`REBUILD_PARTY_WALL_GHOST_CHIP:${trimmedId}`);
      }
    }
    osmFiltered.stats.partyWallTrimmed = trimmedResult.trimmedTierCounts[1] ?? 0;
    msFiltered.stats.partyWallTrimmed = trimmedResult.trimmedTierCounts[2] ?? 0;
    gobFiltered.stats.partyWallTrimmed = trimmedResult.trimmedTierCounts[3] ?? 0;
    for (const tw of tierWorlds) {
      for (const building of tw.buildings) {
        preConflationBuildingById.set(building.localId, building);
      }
    }
    const candidateOutputRules = options?.writeCandidates
      ? [...validatedPartRules, ...rules]
      : rules;
    for (const resolution of conflated.report.resolved) {
      if ((resolution.action ?? "suppress") !== "suppress") continue;
      const target = preConflationBuildingById.get(resolution.duplicateBuildingId);
      if (target?.parts?.length) {
        throw new Error(
          `REBUILD_SUPPRESSED_BUILDING_HAS_PARTS:${target.localId}:${target.parts.map((part) => part.localId).join(",")}`,
        );
      }
    }
    const validatedExplicitBuildingSuppressed = new Set(
      (options?.writeCandidates ? explicitBuildingRules : rules)
        .filter((r) => (r.action ?? "suppress") === "suppress")
        .filter((r) =>
          conflated.report.resolved.some(
            (res) =>
              (res.action ?? "suppress") === "suppress" &&
              res.primaryBuildingId === r.primaryBuildingId &&
              res.duplicateBuildingId === r.duplicateBuildingId,
          ),
        )
        .map((r) => r.duplicateBuildingId),
    );
    const unresolvedPartReviewPairs = remainingPartReviewPairs.filter(
      ([idA, idB]) =>
        !validatedExplicitBuildingSuppressed.has(idA) &&
        !validatedExplicitBuildingSuppressed.has(idB),
    );
    const decidedBuildingPairs = new Set(
      rules.map((r) =>
        r.primaryBuildingId < r.duplicateBuildingId
          ? `${r.primaryBuildingId}::${r.duplicateBuildingId}`
          : `${r.duplicateBuildingId}::${r.primaryBuildingId}`,
      ),
    );
    const unresolvedBuildingReviewPairs = activeRequiredReviewPairs.filter(([idA, idB]) => {
      if (
        validatedExplicitBuildingSuppressed.has(idA) ||
        validatedExplicitBuildingSuppressed.has(idB)
      ) {
        return false;
      }
      const key = idA < idB ? `${idA}::${idB}` : `${idB}::${idA}`;
      return !decidedBuildingPairs.has(key);
    });
    if (unresolvedPartReviewPairs.length > 0) {
      throw new Error(
        `REBUILD_UNRESOLVED_OSM_REVIEW:${JSON.stringify(unresolvedPartReviewPairs.slice(0, 5))}`,
      );
    }
    if (conflated.report.unresolved.length > 0) {
      throw new Error(
        `REBUILD_UNRESOLVED_CONFLATION:${JSON.stringify(conflated.report.unresolved.slice(0, 5))}`,
      );
    }
    if (unresolvedBuildingReviewPairs.length > 0) {
      throw new Error(
        `REBUILD_UNRESOLVED_OSM_REVIEW:${JSON.stringify(unresolvedBuildingReviewPairs.slice(0, 5))}`,
      );
    }

    conflated.world.buildings.sort((a, b) => a.localId.localeCompare(b.localId));
    conflated.world.manifest = {
      schemaVersion: "1.0",
      datasetRevision: DATASET_REVISION,
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: ["ODbL-1.0", "CC-BY-4.0", "Owner-Authorized"],
      sources: [osmSourceMeta, msSourceMeta, gobSourceMeta, focalSourceMeta],
      coverage: { quality: "inferred", sourceCount: 4 },
    };

    const pkg: WorldPackage = {
      manifest: structuredClone(conflated.world.manifest),
      world: conflated.world,
      centerConfirmation: {
        status: "provisionally-accepted",
        provenance: { source: "owner", method: "explicit-user-confirmation" },
      },
    };

    const rebuiltPkgJson = JSON.stringify(pkg);
    let serializedPkg = rebuiltPkgJson;
    // Only independently pinned inputs and output may serve as a projection reference.
    // A changed input or extraction policy always uses the freshly built coordinates.
    if (
      !options?.exactFloats &&
      ((requirePinnedInputs && pinnedManifest?.packageSha256 === georef.packageSha256) ||
        unchangedUpdateInputs) &&
      (georef.packageSha256 === G1_PACKAGE_SHA256 ||
        georef.packageSha256 === enrichmentTemplate.basePackageSha256) &&
      sha256(rebuiltPkgJson) !== georef.packageSha256
    ) {
      try {
        const pinnedPkg: unknown = JSON.parse(readFileSync(outputPackagePath, "utf8"));
        const pinnedJson = JSON.stringify(pinnedPkg);
        if (
          sha256(pinnedJson) === georef.packageSha256 &&
          packagesMatchWithinFloatNoise(pinnedPkg, JSON.parse(rebuiltPkgJson) as WorldPackage)
        ) {
          serializedPkg = pinnedJson;
        }
      } catch {
        // A missing or unreadable package has nothing to reconcile with.
      }
    }
    const parsedCheck = parseWorldPackage(serializedPkg);
    if (!parsedCheck.ok) throw new Error(`REBUILD_PARSE_FAILED:${parsedCheck.errorCode}`);
    const valCheck = validateWorld(parsedCheck.world);
    if (!valCheck.valid) {
      throw new Error(`REBUILD_VALIDATE_FAILED:${JSON.stringify(valCheck.issues.slice(0, 5))}`);
    }
    const builtHome58 = parsedCheck.world.buildings.find(
      (b) => b.localId === "building-focal-home",
    );
    if (!builtHome58 || sha256(JSON.stringify(builtHome58)) !== PRE_PR_HOME_58_SHA256) {
      throw new Error("FOCAL_HOME_58_POST_CHECK_FAILED");
    }
    const surveyBuildings = parsedCheck.world.buildings.filter(
      (b) => b.provenance.source === "survey",
    );
    if (surveyBuildings.length !== 15) {
      throw new Error(`FOCAL_SURVEY_COUNT_MISMATCH:${surveyBuildings.length}`);
    }
    if (hashFocalBuildings(surveyBuildings) !== PRE_PR_FOCAL_BUILDINGS_SHA256) {
      throw new Error("FOCAL_BUILDINGS_POST_CHECK_FAILED");
    }

    const builtById = new Map(parsedCheck.world.buildings.map((b) => [b.localId, b]));
    const massingBySource = buildMassingBySource(parsedCheck.world, enrichmentTemplate);
    const builtPartById = new Map<string, { parent: Building; volume: BuildingBridgeVolume }>();
    for (const building of parsedCheck.world.buildings) {
      const fallbackBaseY = building.baseElevation ?? 0;
      for (const part of building.parts ?? []) {
        builtPartById.set(part.localId, {
          parent: building,
          volume: renderedElementVolume(part, fallbackBaseY, building.roofColor, part.localId),
        });
      }
    }
    assertKeepBothRulesRenderSeparately(
      [...rules, ...validatedPartRules],
      parsedCheck.world.buildings,
      massingBySource,
    );
    for (const rule of validatedPartRules) {
      if ((rule.action ?? "suppress") !== "suppress" || rule.allowNonOverlapping === true) {
        continue;
      }
      const primaryPartEntry = builtPartById.get(rule.primaryBuildingId);
      const primaryBuilding = builtById.get(rule.primaryBuildingId);
      let primaryVols: BuildingBridgeVolume[] = [];
      if (primaryPartEntry) {
        primaryVols = massingBySource.get(primaryPartEntry.parent.localId)?.length
          ? []
          : [primaryPartEntry.volume];
      } else if (primaryBuilding && !primaryBuilding.hidden) {
        primaryVols = renderedBuildingVolumes(primaryBuilding, massingBySource);
      }
      const primaryOwnerId = primaryPartEntry?.parent.localId;
      const dupExcluded = new Set(suppressedPartTargets);
      dupExcluded.delete(rule.duplicateBuildingId);
      const dupVols = partRuleTargetVolumes(
        rule.duplicateBuildingId,
        primaryOwnerId,
        dupExcluded,
        false,
        massingBySource,
        preSuppressionBuildingById,
      );
      if (dupVols.length === 0 || !renderedVolumeListsOverlap(primaryVols, dupVols, true)) {
        throw new Error("CONFLATE_STALE_SUPPRESS_RULE");
      }
    }
    for (const rule of rules) {
      if ((rule.action ?? "suppress") !== "suppress" || rule.allowNonOverlapping === true) {
        continue;
      }
      const primary = builtById.get(rule.primaryBuildingId);
      if (!primary || primary.hidden) {
        throw new Error("CONFLATE_STALE_SUPPRESS_RULE");
      }
      if (primary.parts?.length && massingBySource.get(primary.localId)?.length) {
        const dup = preConflationBuildingById.get(rule.duplicateBuildingId);
        if (!dup) throw new Error("CONFLATE_STALE_SUPPRESS_RULE");
        const primaryVols = renderedBuildingVolumes(primary, massingBySource);
        const dupVols = renderedBuildingVolumes(dup, preSuppressionMassingBySource);
        if (!renderedVolumeListsOverlap(primaryVols, dupVols, false)) {
          throw new Error("CONFLATE_STALE_SUPPRESS_RULE");
        }
      }
    }
    assertNoFinalRenderedOverlaps(parsedCheck.world.buildings, massingBySource);
    for (const building of parsedCheck.world.buildings) {
      if (building.provenance.source === "survey" || building.hidden) continue;
      const renderedVolumes = renderedBuildingVolumes(building, massingBySource);
      const roadInfo = measureRoadIntrusion(
        building,
        roadStrips,
        estimatedHeightCap,
        renderedVolumes,
      );
      const laneHit = checkVehicleLaneIntrusion(
        building,
        laneSamples,
        estimatedHeightCap,
        renderedVolumes,
      );
      if (
        roadInfo.centroidInside ||
        roadInfo.overlapFraction >= ROAD_OVERLAP_FRACTION_CAP ||
        roadInfo.bridgeSidewalkOverlapArea > BRIDGE_SIDEWALK_OVERLAP_AREA_EPSILON_M2 ||
        laneHit.hitsNonAlley ||
        (laneHit.hitsAny && roadInfo.totalOverlapArea >= ALLEY_LANE_OVERLAP_AREA_MIN_M2)
      ) {
        throw new Error(`REBUILD_FINAL_MASSING_ROAD_INTRUSION:${building.localId}`);
      }
      if (
        building.attributes?.["geometry"]?.quality === "inferred" &&
        (!passesStrictZeroRoadIntrusion(building, roadStrips, laneSamples, estimatedHeightCap) ||
          !passesStrictZeroRoadIntrusion(
            building,
            roadStrips,
            laneSamples,
            estimatedHeightCap,
            renderedVolumes,
          ))
      ) {
        throw new Error(`REBUILD_FINAL_RECOVERED_ROAD_INTRUSION:${building.localId}`);
      }
    }

    const packageSha256 = sha256(JSON.stringify(JSON.parse(serializedPkg)));
    if (
      requirePinnedInputs &&
      (georef.packageSha256 !== packageSha256 ||
        (pinnedManifest?.packageSha256 !== undefined &&
          pinnedManifest.packageSha256 !== packageSha256))
    ) {
      throw new Error(`REBUILD_OUTPUT_HASH_MISMATCH:${packageSha256}`);
    }
    const serializedGeoref = `${JSON.stringify({ schemaVersion: "1.0", packageSha256, origin: georef.origin }, null, 2)}\n`;

    const summary = {
      datasetRevision: DATASET_REVISION,
      packageSha256,
      home58Sha256: PRE_PR_HOME_58_SHA256,
      roads: parsedCheck.world.roads.length,
      lots: parsedCheck.world.lots.length,
      buildings: summarizeBuildings(parsedCheck.world.buildings),
      filters: {
        osm: osmFiltered.stats,
        overtureMs: msFiltered.stats,
        openBuildings: gobFiltered.stats,
      },
      conflation: {
        resolvedCount: conflated.report.resolved.length + validatedPartRules.length,
        unresolvedCount: conflated.report.unresolved.length,
      },
      inputs: actualInputHashes,
      inputReleases: actualInputReleases,
      extractionPolicy: structuredClone(CANONICAL_EXTRACTION_POLICY),
    };
    if (
      requirePinnedInputs &&
      pinnedManifest &&
      canonicalJson(pinnedManifest) !== canonicalJson(summary)
    ) {
      throw new Error("REBUILD_MANIFEST_SUMMARY_MISMATCH");
    }
    if (options?.writeCandidates) {
      const candidateRecovery = { skipMatchingRestores: true, syncDir };
      let modeIfMissing: number | null = null;
      recoverWriteJournal(candidatesJournalPath, candidateOutputPaths, {
        ...candidateRecovery,
        discardInvalidBackup({ targetPath, backupBytes, backupMode, targetMode }) {
          if (
            targetPath !== resolvedCandidatesPath ||
            backupBytes === null ||
            isValidCandidateRulesJson(backupBytes)
          ) {
            return false;
          }
          modeIfMissing = backupMode === null ? targetMode : backupMode & (targetMode ?? 0o777);
          return true;
        },
      });
      writeFilesAtomically(
        [
          {
            path: candidatesPath,
            content: `${JSON.stringify(candidateOutputRules, null, 2)}\n`,
            modeIfMissing,
            isValidBackup: isValidCandidateRulesJson,
          },
        ],
        candidatesJournalPath,
        candidateRecovery,
      );
      return {
        mode: "write-candidates" as const,
        candidatesPath,
        candidateRuleCount: candidateOutputRules.length,
        stalePartRules,
        staleBuildingRules,
        datasetRevision: DATASET_REVISION,
        packageSha256,
        home58Sha256: PRE_PR_HOME_58_SHA256,
        roads: parsedCheck.world.roads.length,
        lots: parsedCheck.world.lots.length,
        buildings: summarizeBuildings(parsedCheck.world.buildings),
        conflation: {
          resolvedCount: conflated.report.resolved.length + validatedPartRules.length,
          unresolvedCount: conflated.report.unresolved.length,
        },
      };
    }
    const writeTargets: Array<{ path: string; content: string }> = [
      { path: outputPackagePath, content: serializedPkg },
      { path: georefPath, content: serializedGeoref },
    ];
    if (options?.updateManifest) {
      writeTargets.push({
        path: manifestOutPath,
        content: `${JSON.stringify(summary, null, 2)}\n`,
      });
    }
    const assertRegularFileTargets = (
      targets: ReadonlyArray<{ path: string; content: string }>,
    ) => {
      for (const target of targets) statRegularTarget(path.resolve(target.path));
    };
    const writeChangedTargetsAtomically = (
      targets: ReadonlyArray<{ path: string; content: string }>,
    ) => {
      assertRegularFileTargets(targets);
      for (const [idx, target] of targets.entries()) {
        if (!existsSync(target.path) || readFileSync(target.path, "utf8") !== target.content) {
          writeTargetFileAtomically(target.path, target.content, idx);
        }
      }
    };
    const backupEntries = writeTargets.map((target) => {
      const resolved = path.resolve(target.path);
      return {
        targetPath: resolved,
        backupBytes: existsSync(resolved) ? readFileSync(resolved) : null,
      };
    });
    if (options?.repairCanonicalPackage) {
      let existingHealthy = true;
      try {
        validateCanonicalJournalEntries(backupEntries);
      } catch (error) {
        if (error instanceof Error && error.message === "REBUILD_WRITE_JOURNAL_UNTRUSTED") {
          existingHealthy = false;
        } else {
          throw error;
        }
      }
      if (!existingHealthy) {
        const pkgStat = statRegularTarget(resolvedOutputPackagePath);
        statRegularTarget(resolvedGeorefPath);
        let preservedDamagedPath: string | null = null;
        if (pkgStat) {
          const damagedBytes = readFileSync(resolvedOutputPackagePath);
          const quarantineDir = path.join(repoRoot, "pipeline/cache");
          mkdirSync(quarantineDir, { recursive: true });
          preservedDamagedPath = path.join(
            quarantineDir,
            `damaged-homeNeighborhood-${Date.now()}-${randomBytes(4).toString("hex")}.json`,
          );
          writeExclusiveTempFile(preservedDamagedPath, damagedBytes, PRIVATE_FILE_MODE);
          syncDirectory(quarantineDir);
        }
        writeTargetFileAtomically(resolvedOutputPackagePath, serializedPkg);
        if (
          !existsSync(resolvedGeorefPath) ||
          readFileSync(resolvedGeorefPath, "utf8") !== serializedGeoref
        ) {
          validateCanonicalJournalEntries([
            {
              targetPath: resolvedGeorefPath,
              backupBytes: existsSync(resolvedGeorefPath) ? readFileSync(resolvedGeorefPath) : null,
            },
          ]);
          writeTargetFileAtomically(resolvedGeorefPath, serializedGeoref, 1);
        }
        return {
          ...summary,
          repairedPackage: true as const,
          preservedDamagedPath,
        };
      }
      validateCanonicalJournalEntries(backupEntries);
      writeChangedTargetsAtomically(writeTargets);
      return {
        ...summary,
        repairedPackage: false as const,
        preservedDamagedPath: null,
      };
    }
    validateCanonicalJournalEntries(backupEntries);
    assertRegularFileTargets(writeTargets);
    const hasChangedTarget = writeTargets.some(
      (target) => !existsSync(target.path) || readFileSync(target.path, "utf8") !== target.content,
    );
    if (!hasChangedTarget) {
      return summary;
    }
    if (!options?.updateManifest || packageSha256 === enrichmentTemplate.basePackageSha256) {
      writeChangedTargetsAtomically(writeTargets);
    } else {
      validateCanonicalJournalEntries(backupEntries, readCanonicalRecoveryAnchor(true));
      const manifestBackup = backupEntries.find(
        (entry) => entry.targetPath === resolvedManifestOutPath,
      );
      writeManifestRecoveryPin(enrichmentTemplate.basePackageSha256, manifestBackup!.backupBytes);
      let journalDeletionDurable = false;
      try {
        writeFilesAtomically(writeTargets, writeJournalPath, canonicalRecovery);
        journalDeletionDurable = true;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const unconfirmedJournalDelete =
          msg.startsWith("REBUILD_POST_COMMIT_SYNC_FAILED:") ||
          msg.startsWith("REBUILD_ROLLBACK_FAILED:");
        if (!unconfirmedJournalDelete && !existsSync(writeJournalPath)) {
          journalDeletionDurable = true;
        }
        throw error;
      } finally {
        if (journalDeletionDurable) {
          removeManifestRecoveryPin();
        }
      }
    }
    return summary;
  });
}

export function runRebuildCli(args: readonly string[], rootDir: string) {
  let writeCandidates = false;
  let allowUnpinnedInputs = false;
  let updateManifest = false;
  let repairCanonicalPackage = false;
  let exactFloats = false;
  for (const arg of args) {
    if (arg === "--write-candidates") writeCandidates = true;
    else if (arg === "--allow-unpinned-inputs") allowUnpinnedInputs = true;
    else if (arg === "--update-manifest") updateManifest = true;
    else if (arg === "--repair-package") repairCanonicalPackage = true;
    else if (arg === "--exact-floats") exactFloats = true;
    else throw new Error("Unknown rebuild option");
  }
  const summary = rebuildHome300m({
    rootDir,
    writeCandidates,
    allowUnpinnedInputs,
    updateManifest,
    repairCanonicalPackage,
    exactFloats,
  });
  const report = {
    datasetRevision: summary.datasetRevision,
    packageSha256: summary.packageSha256,
    home58Sha256: summary.home58Sha256,
    roads: summary.roads,
    lots: summary.lots,
    buildings: summary.buildings,
    conflation: summary.conflation,
    ...("repairedPackage" in summary ? { repairedPackage: summary.repairedPackage } : {}),
  };
  const output =
    "mode" in summary && summary.mode === "write-candidates"
      ? {
          mode: summary.mode,
          candidateRuleCount: summary.candidateRuleCount,
          stalePartRuleCount: summary.stalePartRules.length,
          staleBuildingRuleCount: summary.staleBuildingRules.length,
          stalePartRules: summary.stalePartRules.map(({ staleCode }) => ({ staleCode })),
          staleBuildingRules: summary.staleBuildingRules.map(({ staleCode }) => ({ staleCode })),
          ...report,
        }
      : report;
  console.log(JSON.stringify(output, null, 2));
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  runRebuildCli(process.argv.slice(2), DEFAULT_REBUILD_ROOT);
}
