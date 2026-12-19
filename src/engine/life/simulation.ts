import type { SurfaceGeometry, WorldData } from "@/world/schema";
import type { MassingPlan, PlannedMassingItem } from "@/world/enrichment/planMassing";
import { estimatedStreetSolids } from "@/world/enrichment/focalLandmarks";
import { junctionTrafficRoads } from "@/world/enrichment/boulevard";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import {
  createPitchedRoofPrism,
  pitchedRoofSliceAt,
  renderedBuildingElementTopElevation,
  renderedRoofAllowance,
  type PitchedRoofPrism,
  type VerticalMassingElement,
} from "@/world/geometry";
import { assessWallHeight } from "@/world/wallHeight";
import { buildLifeGraph, type LifeEdge, type LifeGraph } from "./graph";
import {
  LIFE_DIMENSIONS,
  orientedBoxOverlapsPolygon,
  orientedBoxesSeparated,
  type LifeKind,
} from "./dimensions";
import {
  buildRoutingNetwork,
  computeSignalApproachState,
  createSignalConnectorEntrySResolver,
  isNodeInSignalIntersection,
  isWalkerKind,
  laneReverseYieldMinS,
  resolveWalkerSurfaceElevation,
  samplePieceChain,
  terminalApproachAxis,
  type ConnectorFilterFn,
  type CurvePiece,
  type DirectedLane,
  type LanePoseOut,
  type PieceChainSampleMetaOut,
  type RoutingNetwork,
  type SafePoseFn,
  type SignalIntersectionConfig,
  type TransitionLink,
} from "./routing";
import {
  createRoadSurfaceIndex,
  getCachedRaisedSidewalkElevationIndex,
  getCachedRoadSurfaceIndex,
  hasGroundLayerGrades,
  isDeeplyImmutableWorld,
  isElevatedFootprintStepSupported,
  isInterpolatedFootprintSupported,
  MAX_SUPPORT_SURFACE_STEP_METRES,
  ROAD_AGENT_LIFT_METRES,
  isRaisedRoadDeck,
  roadDisplayElevation,
  roadSurfaceRenderElevation,
  sampleRoadCarriagewayAxesForBox,
  sampleRoadSurfaceElevation,
  SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
  SIDEWALK_RISE_METRES,
  WORLD_GROUND_SURFACE_Y,
  groundSurfaceElevation,
  type RoadSignalAxisResolver,
  type RoadSurfaceIndex,
} from "@/engine/world/streetStyling";

type RoutingConnector = RoutingNetwork["connectors"][number];

export type { LifeKind } from "./dimensions";
export type LifeTier = "low" | "mid" | "high" | "ultra";

export interface LifeAgent {
  id: number;
  kind: LifeKind;
  x: number;
  z: number;
  y: number;
  rotation: number;
  speed: number;
  targetSpeed: number;
  edge: number;
  distance: number;
  fade: number;
  active: boolean;
  seed: number;
  direction: number;
  ending: boolean;
  transitions: number;
  junction: number;
  committedJunction?: number;
  committedConnectorLength?: number;
  committedConnectorCrosswalk?: boolean;
  plannedTargetEdge?: number;
  waitTicks?: number;
  blockedAltTargetEdge?: number;
}

export interface LifeSettings {
  speed?: 0 | 1 | 4;
  tier?: LifeTier;
  density?: number;
  visible?: boolean;
  fps?: number;
  hour?: number;
  weather?: "sunny" | "cloudy" | "rain" | "storm";
  festival?: string;
  floodLevel?: number;
  hideEstimatedSidewalks?: boolean;
}

export interface LifeDiagnostics {
  agentCount: number;
  activeAgentCount?: number;
  simulatedSeconds: number;
  droppedCatchup: number;
  graphEnabled: boolean;
  disabledReason?: string;
  tier: LifeTier;
  fps: number;
  edgeTransitions?: number;
  altLinkSignalBlocks?: number;
  altLinkSwitches?: number;
}

export interface LifeGenerationProfile {
  motorbikeToCarRatio: number;
  pedestriansPer100m: number;
  coreFocusRadius?: number;
  signalIntersection?: SignalIntersectionConfig;
  massingPlan?: MassingPlan | null | undefined;
}

export type SignalLightState = "green" | "yellow" | "red";

export interface TrafficSignalPhase {
  phaseIndex: 0 | 1 | 2 | 3;
  ns: SignalLightState;
  ew: SignalLightState;
}

const SIGNAL_CYCLE_SECONDS = 24;
const SIGNAL_PHASES: readonly [
  TrafficSignalPhase,
  TrafficSignalPhase,
  TrafficSignalPhase,
  TrafficSignalPhase,
] = [
  Object.freeze({ phaseIndex: 0, ns: "green", ew: "red" }),
  Object.freeze({ phaseIndex: 1, ns: "yellow", ew: "red" }),
  Object.freeze({ phaseIndex: 2, ns: "red", ew: "green" }),
  Object.freeze({ phaseIndex: 3, ns: "red", ew: "yellow" }),
];

export function resolveTrafficSignalPhase(clockSeconds: number): TrafficSignalPhase {
  const t =
    (((Number.isFinite(clockSeconds) ? clockSeconds : 0) % SIGNAL_CYCLE_SECONDS) +
      SIGNAL_CYCLE_SECONDS) %
    SIGNAL_CYCLE_SECONDS;
  if (t < 10) return SIGNAL_PHASES[0];
  if (t < 12) return SIGNAL_PHASES[1];
  if (t < 22) return SIGNAL_PHASES[2];
  return SIGNAL_PHASES[3];
}

export interface LifeSimulation {
  readonly graph: LifeGraph;
  readonly agents: LifeAgent[];
  readonly clock: number;
  readonly diagnostics: LifeDiagnostics;
  update(dt: number, settings?: LifeSettings): void;
  dispose(): void;
}

const caps: Record<LifeTier, number> = { low: 60, mid: 200, high: 800, ultra: 2000 };
const SIM_FIXED_DT = 1 / 30;
const fixed = SIM_FIXED_DT;
const LANE_STEP_CAP_METRES = 0.233;
const EXIT_FADE_STEP_CAP_METRES = 0.23;
const EXIT_FADE_DECAY_RATE = 5;
export const PERIMETER_EXIT_FADE_TRAVEL_METRES =
  Math.ceil(1 / (EXIT_FADE_DECAY_RATE * SIM_FIXED_DT)) * EXIT_FADE_STEP_CAP_METRES +
  LANE_STEP_CAP_METRES;
const BASE_NON_PEDESTRIAN_PER_100M = 5.5;
const MAX_HEADING_DELTA_RAD = ((120 * Math.PI) / 180) * fixed;
const FOLLOW_MIN_GAP = 0.45;
const FOLLOW_TIME_HEADWAY = 0.8;
const SERVICE_BRAKE = 2.5;
const ACCEL_RATE = 2.5;
const AGENT_GRID_CELL = 14;
const AGENT_GRID_SIZE = 1024;
const agentGridBucket = (gx: number, gz: number) => ((gx & 31) << 5) | (gz & 31);

const MODE_LANE = 0;
const MODE_CONN = 1;
const MODE_EXIT_FADE = 2;
const MODE_DORMANT = 3;

const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(b, n));
const isAnimal = (kind: LifeKind) => kind === "dog" || kind === "cat" || kind === "chicken";

const wrapAngle = (a: number): number => {
  let d = (a + Math.PI) % (Math.PI * 2);
  if (d < 0) d += Math.PI * 2;
  return d - Math.PI;
};

const stepHeading = (current: number, target: number, walker: boolean): number => {
  const diff = wrapAngle(target - current);
  const maxDelta = walker ? MAX_HEADING_DELTA_RAD * 2 : MAX_HEADING_DELTA_RAD;
  if (Math.abs(diff) <= maxDelta) return target;
  return wrapAngle(current + clamp(diff, -maxDelta, maxDelta));
};

const ptSegDistSq = (
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const abx = bx - ax;
  const abz = bz - az;
  const abLenSq = abx * abx + abz * abz;
  if (abLenSq <= 1e-10) {
    const dx = px - ax;
    const dz = pz - az;
    return dx * dx + dz * dz;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / abLenSq));
  const dx = px - (ax + t * abx);
  const dz = pz - (az + t * abz);
  return dx * dx + dz * dz;
};

const segSegDistSq = (
  ax0: number,
  az0: number,
  ax1: number,
  az1: number,
  bx0: number,
  bz0: number,
  bx1: number,
  bz1: number,
): number => {
  const dax = ax1 - ax0;
  const daz = az1 - az0;
  const dbx = bx1 - bx0;
  const dbz = bz1 - bz0;
  const c1 = dax * (bz0 - az0) - daz * (bx0 - ax0);
  const c2 = dax * (bz1 - az0) - daz * (bx1 - ax0);
  const c3 = dbx * (az0 - bz0) - dbz * (ax0 - bx0);
  const c4 = dbx * (az1 - bz0) - dbz * (ax1 - bx0);
  if (((c1 > 0 && c2 < 0) || (c1 < 0 && c2 > 0)) && ((c3 > 0 && c4 < 0) || (c3 < 0 && c4 > 0))) {
    return 0;
  }
  if (
    Math.abs(c1) <= 1e-7 &&
    Math.abs(c2) <= 1e-7 &&
    Math.max(ax0, ax1) >= Math.min(bx0, bx1) - 1e-7 &&
    Math.max(bx0, bx1) >= Math.min(ax0, ax1) - 1e-7 &&
    Math.max(az0, az1) >= Math.min(bz0, bz1) - 1e-7 &&
    Math.max(bz0, bz1) >= Math.min(az0, az1) - 1e-7
  ) {
    return 0;
  }
  return Math.min(
    ptSegDistSq(ax0, az0, bx0, bz0, bx1, bz1),
    ptSegDistSq(ax1, az1, bx0, bz0, bx1, bz1),
    ptSegDistSq(bx0, bz0, ax0, az0, ax1, az1),
    ptSegDistSq(bx1, bz1, ax0, az0, ax1, az1),
  );
};

const connectorsConflict = (
  cA: RoutingConnector,
  kindA: LifeKind,
  cB: RoutingConnector,
  kindB: LifeKind,
  startPos = 0,
  maxSegA = 4,
): boolean => {
  const startJ = Math.min(4, Math.max(0, Math.floor(startPos)));
  if (startJ >= 4) return false;
  const firstT = Math.max(0, startPos - startJ);
  const dimsA = LIFE_DIMENSIONS[kindA];
  const dimsB = LIFE_DIMENSIONS[kindB];
  const extraA = isWalkerKind(kindA) ? SIDEWALK_RISE_METRES : 0;
  const extraB = isWalkerKind(kindB) ? SIDEWALK_RISE_METRES : 0;
  if (
    cA.maxY + extraA + dimsA.height <= cB.minY + 0.05 ||
    cB.maxY + extraB + dimsB.height <= cA.minY + 0.05
  ) {
    return false;
  }
  const pad = dimsA.collisionRadius + dimsB.collisionRadius + 0.2;
  if (
    cA.maxX + pad < cB.minX ||
    cB.maxX + pad < cA.minX ||
    cA.maxZ + pad < cB.minZ ||
    cB.maxZ + pad < cA.minZ
  ) {
    return false;
  }
  const latThreshSq = (dimsA.halfWidth + dimsB.halfWidth + 0.25) ** 2;
  const crossThreshSq = pad * pad;
  for (let i = 0; i < maxSegA; i++) {
    const t0 = i / 4;
    const t1 = (i + 1) / 4;
    const ay0 = cA.y0 + (cA.y1 - cA.y0) * t0;
    const ay1 = cA.y0 + (cA.y1 - cA.y0) * t1;
    const aSegMinY = Math.min(ay0, ay1);
    const aSegMaxY = Math.max(ay0, ay1) + extraA + dimsA.height;
    const ax0 = cA.pts[i * 2]!;
    const az0 = cA.pts[i * 2 + 1]!;
    const ax1 = cA.pts[(i + 1) * 2]!;
    const az1 = cA.pts[(i + 1) * 2 + 1]!;
    const axMin = (ax0 < ax1 ? ax0 : ax1) - pad;
    const axMax = (ax0 > ax1 ? ax0 : ax1) + pad;
    const azMin = (az0 < az1 ? az0 : az1) - pad;
    const azMax = (az0 > az1 ? az0 : az1) + pad;
    const atx = cA.tans[i * 2]!;
    const atz = cA.tans[i * 2 + 1]!;
    for (let j = startJ; j < 4; j++) {
      const u0 = (j + (j === startJ ? firstT : 0)) / 4;
      const u1 = (j + 1) / 4;
      const by0 = cB.y0 + (cB.y1 - cB.y0) * u0;
      const by1 = cB.y0 + (cB.y1 - cB.y0) * u1;
      const bSegMinY = Math.min(by0, by1);
      const bSegMaxY = Math.max(by0, by1) + extraB + dimsB.height;
      if (aSegMaxY <= bSegMinY + 0.05 || bSegMaxY <= aSegMinY + 0.05) continue;
      let bx0 = cB.pts[j * 2]!;
      let bz0 = cB.pts[j * 2 + 1]!;
      const bx1 = cB.pts[(j + 1) * 2]!;
      const bz1 = cB.pts[(j + 1) * 2 + 1]!;
      if (j === startJ && firstT > 0) {
        bx0 += (bx1 - bx0) * firstT;
        bz0 += (bz1 - bz0) * firstT;
      }
      if (
        (bx0 > bx1 ? bx0 : bx1) < axMin ||
        (bx0 < bx1 ? bx0 : bx1) > axMax ||
        (bz0 > bz1 ? bz0 : bz1) < azMin ||
        (bz0 < bz1 ? bz0 : bz1) > azMax
      ) {
        continue;
      }
      const dSq = segSegDistSq(ax0, az0, ax1, az1, bx0, bz0, bx1, bz1);
      if (dSq >= crossThreshSq) continue;
      const dot = Math.abs(atx * cB.tans[j * 2]! + atz * cB.tans[j * 2 + 1]!);
      if (dot > 0.92) {
        if (dSq < latThreshSq) return true;
      } else {
        return true;
      }
    }
  }
  return false;
};

export const lifeRadius = (kind: LifeKind) => LIFE_DIMENSIONS[kind].collisionRadius;

const defaultKinds: LifeKind[] = [
  "motorbike",
  "motorbike",
  "motorbike",
  "pedestrian",
  "pedestrian",
  "car",
  "pedestrian",
  "bicycle",
  "motorbike",
  "car",
  "bus",
  "tricycle",
  "pedestrian",
  "vendor",
  "dog",
  "cat",
  "chicken",
];

function buildLifeRoster(profile?: LifeGenerationProfile | undefined): {
  roster: LifeKind[];
  hasPedestrians: boolean;
  pedestriansPer100m: number | null;
} {
  if (!profile) {
    return { roster: defaultKinds, hasPedestrians: true, pedestriansPer100m: null };
  }
  const ratio = clamp(
    Number.isFinite(profile.motorbikeToCarRatio) ? profile.motorbikeToCarRatio : 2.5,
    1,
    20,
  );
  const pedsPer100m = clamp(
    Number.isFinite(profile.pedestriansPer100m) ? profile.pedestriansPer100m : 3,
    0,
    30,
  );
  const carSlots = 2;
  const motorbikeSlots = Math.max(2, Math.round(carSlots * ratio));
  const supportKinds: LifeKind[] = [
    "bus",
    "tricycle",
    "bicycle",
    "vendor",
    "dog",
    "cat",
    "chicken",
  ];
  const nonPedSlots = motorbikeSlots + carSlots + supportKinds.length;
  const pedSlots =
    pedsPer100m <= 0
      ? 0
      : Math.max(1, Math.round((nonPedSlots * pedsPer100m) / BASE_NON_PEDESTRIAN_PER_100M));
  const groups: Array<{ kind: LifeKind; count: number }> = [
    { kind: "motorbike", count: motorbikeSlots },
    { kind: "car", count: carSlots },
    ...(pedSlots > 0 ? [{ kind: "pedestrian" as const, count: pedSlots }] : []),
    ...supportKinds.map((kind) => ({ kind, count: 1 })),
  ];
  const slots: Array<{ kind: LifeKind; position: number; order: number }> = [];
  groups.forEach(({ kind, count }, order) => {
    for (let slot = 0; slot < count; slot++) {
      slots.push({ kind, position: (slot + 0.5) / count, order });
    }
  });
  slots.sort((a, b) => a.position - b.position || a.order - b.order);
  return {
    roster: slots.map((slot) => slot.kind),
    hasPedestrians: pedSlots > 0,
    pedestriansPer100m: pedsPer100m,
  };
}

export function isBoxDisjoint(
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number } | null,
  x: number,
  z: number,
  radiusX: number,
  radiusZ = radiusX,
): boolean {
  if (!bounds) return false;
  if (x + radiusX < bounds.minX) return true;
  if (x - radiusX > bounds.maxX) return true;
  if (z + radiusZ < bounds.minZ) return true;
  if (z - radiusZ > bounds.maxZ) return true;
  return false;
}

interface SafePoseSolid {
  id: number;
  geometry: SurfaceGeometry;
  hasBounds: boolean;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  hasObb: boolean;
  obbCx: number;
  obbCz: number;
  obbCos: number;
  obbSin: number;
  obbHalfL: number;
  obbHalfW: number;
  minY: number;
  maxY: number;
  roofPrism?: PitchedRoofPrism;
}

const SAFE_POSE_OBB_PAD = 1e-5;

function buildSafePoseSolid(
  id: number,
  geometry: SurfaceGeometry,
  minY: number,
  maxY: number,
  roofPrism?: PitchedRoofPrism,
): SafePoseSolid {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let hasVerts = false;
  let edgeDx = 0;
  let edgeDz = 0;
  let maxEdgeLenSq = 0;

  if (geometry.type === "Polygon") {
    const rings = geometry.coordinates;
    const outer = rings[0];
    if (outer && outer.length >= 2) {
      for (let i = 0; i < outer.length; i++) {
        const a = outer[i]!;
        const b = outer[(i + 1) % outer.length]!;
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const lenSq = dx * dx + dz * dz;
        if (lenSq > maxEdgeLenSq) {
          maxEdgeLenSq = lenSq;
          edgeDx = dx;
          edgeDz = dz;
        }
      }
    }
    for (let ri = 0; ri < rings.length; ri++) {
      const ring = rings[ri]!;
      for (let vi = 0; vi < ring.length; vi++) {
        const pt = ring[vi]!;
        const px = pt[0];
        const pz = pt[1];
        hasVerts = true;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }
    }
  } else {
    const polys = geometry.coordinates;
    const outer = polys[0]?.[0];
    if (outer && outer.length >= 2) {
      for (let i = 0; i < outer.length; i++) {
        const a = outer[i]!;
        const b = outer[(i + 1) % outer.length]!;
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const lenSq = dx * dx + dz * dz;
        if (lenSq > maxEdgeLenSq) {
          maxEdgeLenSq = lenSq;
          edgeDx = dx;
          edgeDz = dz;
        }
      }
    }
    for (let pi = 0; pi < polys.length; pi++) {
      const rings = polys[pi]!;
      for (let ri = 0; ri < rings.length; ri++) {
        const ring = rings[ri]!;
        for (let vi = 0; vi < ring.length; vi++) {
          const pt = ring[vi]!;
          const px = pt[0];
          const pz = pt[1];
          hasVerts = true;
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (pz < minZ) minZ = pz;
          if (pz > maxZ) maxZ = pz;
        }
      }
    }
  }

  const hasBounds =
    hasVerts &&
    Number.isFinite(minX) &&
    Number.isFinite(maxX) &&
    Number.isFinite(minZ) &&
    Number.isFinite(maxZ);

  let hasObb = false;
  let obbCx = 0;
  let obbCz = 0;
  let obbCos = 1;
  let obbSin = 0;
  let obbHalfL = 0;
  let obbHalfW = 0;
  if (hasBounds && !roofPrism && maxEdgeLenSq > 1e-12) {
    const invLen = 1 / Math.sqrt(maxEdgeLenSq);
    const cb = edgeDx * invLen;
    const sb = edgeDz * invLen;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    if (geometry.type === "Polygon") {
      const rings = geometry.coordinates;
      for (let ri = 0; ri < rings.length; ri++) {
        const ring = rings[ri]!;
        for (let vi = 0; vi < ring.length; vi++) {
          const pt = ring[vi]!;
          const u = pt[0] * cb + pt[1] * sb;
          const v = -pt[0] * sb + pt[1] * cb;
          if (u < minU) minU = u;
          if (u > maxU) maxU = u;
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
      }
    } else {
      const polys = geometry.coordinates;
      for (let pi = 0; pi < polys.length; pi++) {
        const rings = polys[pi]!;
        for (let ri = 0; ri < rings.length; ri++) {
          const ring = rings[ri]!;
          for (let vi = 0; vi < ring.length; vi++) {
            const pt = ring[vi]!;
            const u = pt[0] * cb + pt[1] * sb;
            const v = -pt[0] * sb + pt[1] * cb;
            if (u < minU) minU = u;
            if (u > maxU) maxU = u;
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
          }
        }
      }
    }
    const midU = 0.5 * (minU + maxU);
    const midV = 0.5 * (minV + maxV);
    obbCx = midU * cb - midV * sb;
    obbCz = midU * sb + midV * cb;
    obbCos = cb;
    obbSin = sb;
    obbHalfL = 0.5 * (maxU - minU) + SAFE_POSE_OBB_PAD;
    obbHalfW = 0.5 * (maxV - minV) + SAFE_POSE_OBB_PAD;
    hasObb =
      Number.isFinite(obbCx) &&
      Number.isFinite(obbCz) &&
      Number.isFinite(obbHalfL) &&
      Number.isFinite(obbHalfW);
  }

  return {
    id,
    geometry,
    hasBounds,
    minX,
    maxX,
    minZ,
    maxZ,
    hasObb,
    obbCx,
    obbCz,
    obbCos,
    obbSin,
    obbHalfL,
    obbHalfW,
    minY,
    maxY,
    ...(roofPrism ? { roofPrism } : {}),
  };
}

export function createWorldSafePose(
  world: WorldData,
  massingPlan?: MassingPlan | null,
): SafePoseFn {
  const solidBounds: SafePoseSolid[] = [];
  const pushSolid = (
    geometry: SurfaceGeometry,
    minY: number,
    maxY: number,
    roofPrism?: PitchedRoofPrism,
  ) => {
    solidBounds.push(buildSafePoseSolid(solidBounds.length, geometry, minY, maxY, roofPrism));
  };
  const pushSolidWithRoof = (
    geometry: SurfaceGeometry,
    baseY: number,
    topY: number,
    eaveY: number,
    roofPrism?: PitchedRoofPrism,
  ) => {
    if (roofPrism) {
      if (eaveY > baseY + 1e-4) {
        pushSolid(geometry, baseY, eaveY);
      }
      pushSolid(geometry, eaveY, topY, roofPrism);
    } else {
      pushSolid(geometry, baseY, topY);
    }
  };
  let massingBySource: Map<string, PlannedMassingItem[]> | null = null;
  if (massingPlan?.items.length) {
    massingBySource = new Map();
    for (const item of massingPlan.items) {
      const bucket = massingBySource.get(item.sourceBuildingId);
      if (bucket) bucket.push(item);
      else massingBySource.set(item.sourceBuildingId, [item]);
    }
  }
  const syntheticWorld = Boolean(world.manifest.isSynthetic);
  for (const building of world.buildings) {
    if (building.hidden) continue;
    const fallbackBaseY = building.baseElevation ?? 0;
    const hasUnknownParentHeight = assessWallHeight(building, syntheticWorld).status === "unknown";
    const massingItems = hasUnknownParentHeight
      ? massingBySource?.get(building.localId)
      : undefined;
    if (massingItems && massingItems.length > 0) {
      for (const item of massingItems) {
        const baseY = fallbackBaseY;
        const eaveY = baseY + item.wallHeight;
        const roofAllowance = renderedRoofAllowance(item.footprint, item.roofType, undefined, true);
        const topY = eaveY + roofAllowance;
        const roofPrism = createPitchedRoofPrism(item.footprint, eaveY, item.roofType, undefined);
        pushSolidWithRoof(item.footprint, baseY, topY, eaveY, roofPrism);
      }
      continue;
    }
    const elements: readonly VerticalMassingElement[] = building.parts?.length
      ? hasUnknownParentHeight
        ? [building, ...building.parts]
        : building.parts
      : [building];
    for (const el of elements) {
      const { baseY, topY, heightKnown } = renderedBuildingElementTopElevation(
        el,
        fallbackBaseY,
        Infinity,
        building.roofColor,
        syntheticWorld,
      );
      const roofAllowance = heightKnown
        ? renderedRoofAllowance(
            el.geometry,
            el.roofType,
            el.roofHeight,
            false,
            Boolean(el.roofColor ?? building.roofColor),
          )
        : 0;
      const eaveY = heightKnown ? topY - roofAllowance : Infinity;
      const roofPrism = heightKnown
        ? createPitchedRoofPrism(el.geometry, eaveY, el.roofType, el.roofHeight)
        : undefined;
      pushSolidWithRoof(el.geometry, baseY, topY, eaveY, roofPrism);
    }
  }
  for (const solid of estimatedStreetSolids(world, massingPlan)) {
    pushSolid(solid.footprint, solid.minY, solid.maxY);
  }
  const lotMaxY =
    WORLD_GROUND_SURFACE_Y +
    Math.max(
      SIDEWALK_RISE_METRES + SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
      LIFE_DIMENSIONS.bus.height,
    );
  for (const lot of world.lots) {
    pushSolid(lot.geometry, WORLD_GROUND_SURFACE_Y - 0.5, lotMaxY);
  }
  if (solidBounds.length === 0) return () => true;
  const gridCell = 6;
  const invGridCell = 1 / gridCell;
  const unboundedSolids: SafePoseSolid[] = [];
  let worldMinX = Infinity;
  let worldMaxX = -Infinity;
  let worldMinZ = Infinity;
  let worldMaxZ = -Infinity;
  let boundedCount = 0;
  for (let i = 0; i < solidBounds.length; i++) {
    const entry = solidBounds[i]!;
    if (!entry.hasBounds) {
      unboundedSolids.push(entry);
      continue;
    }
    boundedCount++;
    if (entry.minX < worldMinX) worldMinX = entry.minX;
    if (entry.maxX > worldMaxX) worldMaxX = entry.maxX;
    if (entry.minZ < worldMinZ) worldMinZ = entry.minZ;
    if (entry.maxZ > worldMaxZ) worldMaxZ = entry.maxZ;
  }
  const gridMinGx = boundedCount > 0 ? Math.floor(worldMinX * invGridCell) : 0;
  const gridMaxGx = boundedCount > 0 ? Math.floor(worldMaxX * invGridCell) : -1;
  const gridMinGz = boundedCount > 0 ? Math.floor(worldMinZ * invGridCell) : 0;
  const gridMaxGz = boundedCount > 0 ? Math.floor(worldMaxZ * invGridCell) : -1;
  const gridSpanX = gridMaxGx - gridMinGx + 1;
  const gridSpanZ = gridMaxGz - gridMinGz + 1;
  const useFlatGrid =
    boundedCount > 0 && gridSpanX > 0 && gridSpanZ > 0 && gridSpanX * gridSpanZ <= 250000;
  const flatGrid: (SafePoseSolid[] | undefined)[] | null = useFlatGrid
    ? new Array<SafePoseSolid[] | undefined>(gridSpanX * gridSpanZ)
    : null;
  const solidGrid = useFlatGrid ? null : new Map<number, Map<number, SafePoseSolid[]>>();
  for (let i = 0; i < solidBounds.length; i++) {
    const entry = solidBounds[i]!;
    if (!entry.hasBounds) continue;
    const minGx = Math.floor(entry.minX * invGridCell);
    const maxGx = Math.floor(entry.maxX * invGridCell);
    const minGz = Math.floor(entry.minZ * invGridCell);
    const maxGz = Math.floor(entry.maxZ * invGridCell);
    if (flatGrid) {
      for (let gx = minGx; gx <= maxGx; gx++) {
        const rowOffset = (gx - gridMinGx) * gridSpanZ;
        for (let gz = minGz; gz <= maxGz; gz++) {
          const idx = rowOffset + (gz - gridMinGz);
          const bucket = flatGrid[idx];
          if (bucket) bucket.push(entry);
          else flatGrid[idx] = [entry];
        }
      }
    } else if (solidGrid) {
      for (let gx = minGx; gx <= maxGx; gx++) {
        let col = solidGrid.get(gx);
        if (!col) {
          col = new Map<number, SafePoseSolid[]>();
          solidGrid.set(gx, col);
        }
        for (let gz = minGz; gz <= maxGz; gz++) {
          const bucket = col.get(gz);
          if (bucket) bucket.push(entry);
          else col.set(gz, [entry]);
        }
      }
    }
  }
  const seenStamp = new Int32Array(solidBounds.length);
  let stamp = 0;

  const hitSolid = (
    entry: SafePoseSolid,
    x: number,
    z: number,
    rotation: number,
    ca: number,
    sa: number,
    halfLength: number,
    halfWidth: number,
    hx: number,
    hz: number,
    agentMinY: number | undefined,
    agentMaxY: number | undefined,
  ) => {
    if (
      agentMinY !== undefined &&
      agentMaxY !== undefined &&
      (entry.maxY <= agentMinY - 0.01 || entry.minY >= agentMaxY + 0.01)
    ) {
      return false;
    }
    if (
      entry.hasBounds &&
      (x + hx < entry.minX || x - hx > entry.maxX || z + hz < entry.minZ || z - hz > entry.maxZ)
    ) {
      return false;
    }
    if (entry.hasObb) {
      const dx = entry.obbCx - x;
      const dz = entry.obbCz - z;
      const cb = entry.obbCos;
      const sb = entry.obbSin;
      const absDot = Math.abs(ca * cb + sa * sb);
      const absCross = Math.abs(ca * sb - sa * cb);
      if (
        Math.abs(dx * ca + dz * sa) >
          halfLength + entry.obbHalfL * absDot + entry.obbHalfW * absCross ||
        Math.abs(-dx * sa + dz * ca) >
          halfWidth + entry.obbHalfL * absCross + entry.obbHalfW * absDot ||
        Math.abs(dx * cb + dz * sb) > halfLength * absDot + halfWidth * absCross + entry.obbHalfL ||
        Math.abs(-dx * sb + dz * cb) > halfLength * absCross + halfWidth * absDot + entry.obbHalfW
      ) {
        return false;
      }
    }
    if (entry.roofPrism) {
      const sliceY =
        agentMinY !== undefined
          ? Math.max(entry.roofPrism.eaveY, agentMinY - 0.01)
          : entry.roofPrism.eaveY;
      const slice = pitchedRoofSliceAt(entry.roofPrism, sliceY);
      if (!slice) return false;
      return orientedBoxOverlapsPolygon(x, z, rotation, halfLength, halfWidth, slice.coordinates);
    }
    if (entry.geometry.type === "Polygon") {
      return orientedBoxOverlapsPolygon(
        x,
        z,
        rotation,
        halfLength,
        halfWidth,
        entry.geometry.coordinates,
      );
    }
    for (const poly of entry.geometry.coordinates) {
      if (orientedBoxOverlapsPolygon(x, z, rotation, halfLength, halfWidth, poly)) return true;
    }
    return false;
  };

  return (
    x: number,
    z: number,
    rotation: number,
    kind: LifeKind,
    deckY?: number,
    footY?: number,
  ) => {
    const dims = LIFE_DIMENSIONS[kind];
    if (flatGrid && unboundedSolids.length === 0) {
      const rMax = dims.collisionRadius;
      if (
        x + rMax < worldMinX ||
        x - rMax > worldMaxX ||
        z + rMax < worldMinZ ||
        z - rMax > worldMaxZ
      ) {
        return true;
      }
      let cMinGx = Math.floor((x - rMax) * invGridCell) - gridMinGx;
      let cMaxGx = Math.floor((x + rMax) * invGridCell) - gridMinGx;
      let cMinGz = Math.floor((z - rMax) * invGridCell) - gridMinGz;
      let cMaxGz = Math.floor((z + rMax) * invGridCell) - gridMinGz;
      if (cMinGx < 0) cMinGx = 0;
      if (cMaxGx >= gridSpanX) cMaxGx = gridSpanX - 1;
      if (cMinGz < 0) cMinGz = 0;
      if (cMaxGz >= gridSpanZ) cMaxGz = gridSpanZ - 1;
      if (cMinGx === cMaxGx && cMinGz === cMaxGz) {
        const bucket = flatGrid[cMinGx * gridSpanZ + cMinGz];
        if (!bucket) return true;
        const hasFootY = footY !== undefined && Number.isFinite(footY);
        const hasDeckY = deckY !== undefined && Number.isFinite(deckY);
        const agentMinY = hasFootY ? footY : hasDeckY ? deckY : undefined;
        const agentMaxY = hasFootY
          ? footY + dims.height
          : hasDeckY
            ? deckY + (isWalkerKind(kind) ? SIDEWALK_RISE_METRES : 0) + dims.height
            : undefined;
        const ca = Math.cos(rotation);
        const sa = Math.sin(rotation);
        const absC = Math.abs(ca);
        const absS = Math.abs(sa);
        const hx = dims.halfLength * absC + dims.halfWidth * absS;
        const hz = dims.halfLength * absS + dims.halfWidth * absC;
        for (let i = 0; i < bucket.length; i += 1) {
          if (
            hitSolid(
              bucket[i]!,
              x,
              z,
              rotation,
              ca,
              sa,
              dims.halfLength,
              dims.halfWidth,
              hx,
              hz,
              agentMinY,
              agentMaxY,
            )
          ) {
            return false;
          }
        }
        return true;
      }
      let hasAnyBucket = false;
      for (let gx = cMinGx; gx <= cMaxGx && !hasAnyBucket; gx++) {
        const rowOffset = gx * gridSpanZ;
        for (let gz = cMinGz; gz <= cMaxGz; gz++) {
          if (flatGrid[rowOffset + gz]) {
            hasAnyBucket = true;
            break;
          }
        }
      }
      if (!hasAnyBucket) return true;
    }

    const hasFootY = footY !== undefined && Number.isFinite(footY);
    const hasDeckY = deckY !== undefined && Number.isFinite(deckY);
    const agentMinY = hasFootY ? footY : hasDeckY ? deckY : undefined;
    const agentMaxY = hasFootY
      ? footY + dims.height
      : hasDeckY
        ? deckY + (isWalkerKind(kind) ? SIDEWALK_RISE_METRES : 0) + dims.height
        : undefined;
    const ca = Math.cos(rotation);
    const sa = Math.sin(rotation);
    const absC = Math.abs(ca);
    const absS = Math.abs(sa);
    const hx = dims.halfLength * absC + dims.halfWidth * absS;
    const hz = dims.halfLength * absS + dims.halfWidth * absC;
    for (let i = 0; i < unboundedSolids.length; i += 1) {
      if (
        hitSolid(
          unboundedSolids[i]!,
          x,
          z,
          rotation,
          ca,
          sa,
          dims.halfLength,
          dims.halfWidth,
          hx,
          hz,
          agentMinY,
          agentMaxY,
        )
      ) {
        return false;
      }
    }
    if (boundedCount === 0) return true;
    if (flatGrid) {
      let minGx = Math.floor((x - hx) * invGridCell) - gridMinGx;
      let maxGx = Math.floor((x + hx) * invGridCell) - gridMinGx;
      let minGz = Math.floor((z - hz) * invGridCell) - gridMinGz;
      let maxGz = Math.floor((z + hz) * invGridCell) - gridMinGz;
      if (maxGx < 0 || minGx >= gridSpanX || maxGz < 0 || minGz >= gridSpanZ) return true;
      if (minGx < 0) minGx = 0;
      if (maxGx >= gridSpanX) maxGx = gridSpanX - 1;
      if (minGz < 0) minGz = 0;
      if (maxGz >= gridSpanZ) maxGz = gridSpanZ - 1;
      if (minGx === maxGx && minGz === maxGz) {
        const bucket = flatGrid[minGx * gridSpanZ + minGz];
        if (bucket) {
          for (let i = 0; i < bucket.length; i += 1) {
            if (
              hitSolid(
                bucket[i]!,
                x,
                z,
                rotation,
                ca,
                sa,
                dims.halfLength,
                dims.halfWidth,
                hx,
                hz,
                agentMinY,
                agentMaxY,
              )
            ) {
              return false;
            }
          }
        }
        return true;
      }
      if (++stamp === 0x7fffffff) {
        seenStamp.fill(0);
        stamp = 1;
      }
      for (let gx = minGx; gx <= maxGx; gx++) {
        const rowOffset = gx * gridSpanZ;
        for (let gz = minGz; gz <= maxGz; gz++) {
          const bucket = flatGrid[rowOffset + gz];
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i += 1) {
            const entry = bucket[i]!;
            if (seenStamp[entry.id] === stamp) continue;
            seenStamp[entry.id] = stamp;
            if (
              hitSolid(
                entry,
                x,
                z,
                rotation,
                ca,
                sa,
                dims.halfLength,
                dims.halfWidth,
                hx,
                hz,
                agentMinY,
                agentMaxY,
              )
            ) {
              return false;
            }
          }
        }
      }
      return true;
    }
    const minGx = Math.floor((x - hx) * invGridCell);
    const maxGx = Math.floor((x + hx) * invGridCell);
    const minGz = Math.floor((z - hz) * invGridCell);
    const maxGz = Math.floor((z + hz) * invGridCell);
    if (minGx === maxGx && minGz === maxGz) {
      const bucket = solidGrid!.get(minGx)?.get(minGz);
      if (bucket) {
        for (let i = 0; i < bucket.length; i += 1) {
          if (
            hitSolid(
              bucket[i]!,
              x,
              z,
              rotation,
              ca,
              sa,
              dims.halfLength,
              dims.halfWidth,
              hx,
              hz,
              agentMinY,
              agentMaxY,
            )
          ) {
            return false;
          }
        }
      }
      return true;
    }
    if (++stamp === 0x7fffffff) {
      seenStamp.fill(0);
      stamp = 1;
    }
    for (let gx = minGx; gx <= maxGx; gx++) {
      const col = solidGrid!.get(gx);
      if (!col) continue;
      for (let gz = minGz; gz <= maxGz; gz++) {
        const bucket = col.get(gz);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const entry = bucket[i]!;
          if (seenStamp[entry.id] === stamp) continue;
          seenStamp[entry.id] = stamp;
          if (
            hitSolid(
              entry,
              x,
              z,
              rotation,
              ca,
              sa,
              dims.halfLength,
              dims.halfWidth,
              hx,
              hz,
              agentMinY,
              agentMaxY,
            )
          ) {
            return false;
          }
        }
      }
    }
    return true;
  };
}

const NULL_MASSING_CACHE_KEY = Object.freeze({});
const cachedLifeGraphs = new WeakMap<WorldData, LifeGraph>();
const cachedWorldSafePoses = new WeakMap<WorldData, WeakMap<object, SafePoseFn>>();

interface CachedRoutingBundle {
  readonly safeAt: SafePoseFn;
  readonly routing: RoutingNetwork;
  getCoreDirectedIds(kind: LifeKind): readonly number[] | undefined;
}

const cachedRoutingBundles = new WeakMap<
  WorldData,
  WeakMap<object, Map<string, CachedRoutingBundle>>
>();

function getCachedLifeGraph(world: WorldData): LifeGraph {
  if (!isDeeplyImmutableWorld(world)) return buildLifeGraph(world);
  let graph = cachedLifeGraphs.get(world);
  if (!graph) {
    graph = buildLifeGraph(world);
    cachedLifeGraphs.set(world, graph);
  }
  return graph;
}

function getCachedWorldSafePose(world: WorldData, massingPlan?: MassingPlan | null): SafePoseFn {
  if (!isDeeplyImmutableWorld(world)) return createWorldSafePose(world, massingPlan);
  let byMassing = cachedWorldSafePoses.get(world);
  if (!byMassing) {
    byMassing = new WeakMap<object, SafePoseFn>();
    cachedWorldSafePoses.set(world, byMassing);
  }
  const key: object = massingPlan ?? NULL_MASSING_CACHE_KEY;
  let safePose = byMassing.get(key);
  if (!safePose) {
    safePose = createWorldSafePose(world, massingPlan);
    byMassing.set(key, safePose);
  }
  return safePose;
}

function signalIntersectionCacheKey(signalIntersection?: SignalIntersectionConfig): string {
  if (!signalIntersection) return "none";
  return `${signalIntersection.centerX},${signalIntersection.centerZ},${signalIntersection.innerRadius},${signalIntersection.elevationLayer ?? 0},${signalIntersection.structure ?? "surface"}`;
}

interface SignalEdgeAxisEntry {
  readonly edge: LifeEdge;
  readonly axis: 1 | 2;
}

const MIN_VIABLE_CROSSWALK_WINDOW_S = 1.25;
const isUnprotectableTwoPhaseCrosswalk = (mask: number): boolean =>
  (mask & 3) === 3 || (mask & 4) !== 0;

const computeBriskCrossSpeed = (
  minVCap: number,
  walkerLaneCruise: number,
  wet: boolean,
  floodScale: number,
): number => {
  const crossCruise = Math.max(walkerLaneCruise, 1.75 * (wet ? 0.85 : 1) * floodScale);
  const effVCap = Math.max(minVCap, Math.min(crossCruise, minVCap * 1.55));
  return Math.min(crossCruise, effVCap);
};

const computeCrosswalkCutoffForSpeeds = (
  clearDistance: number,
  laneGap: number,
  speed: number,
  approachSpeed: number,
  crossSpeed: number,
): number => {
  const effApproach = Math.max(0.2, approachSpeed);
  const effCross = Math.max(0.2, crossSpeed);
  const approachTime = laneGap / effApproach;
  const dv = Math.max(0, effCross - speed);
  const accelLoss = (0.5 * dv * dv) / (ACCEL_RATE * effCross);
  const clearTime = approachTime + clearDistance / effCross + accelLoss + 0.5;
  return Math.min(8.0, 12.0 - clearTime);
};

const computeCrosswalkAdmissionCutoff = (
  clearDistance: number,
  minVCap: number,
  laneGap: number,
  speed: number,
  walkerLaneCruise: number,
  wet: boolean,
  floodScale: number,
): number =>
  computeCrosswalkCutoffForSpeeds(
    clearDistance,
    laneGap,
    speed,
    walkerLaneCruise,
    computeBriskCrossSpeed(minVCap, walkerLaneCruise, wet, floodScale),
  );

interface WorldSignalNetworkContext {
  readonly signalSurfaces: RoadSurfaceIndex | null;
  readonly roadRenderYByEdge: Float64Array;
  readonly roadDisplayYByEdge: Float64Array;
  readonly roadLayerByEdge: Int32Array;
  readonly graphPhysicalDeg: Int32Array;
  readonly signalNode: Uint8Array;
  readonly signalAxis: Uint8Array;
  readonly resolveConnectorExpectedDeck: (
    fromEdgeIdx: number,
    toEdgeIdx: number,
    frac: number,
    out?: ExpectedDeckOut,
  ) => ExpectedDeckOut;
  readonly resolveSignalRoadAxis: (toNode: number) => RoadSignalAxisResolver;
  readonly resolveOwnNodeSignalRoadAxis: (
    node: number,
    excludeEdgeId?: number,
  ) => RoadSignalAxisResolver;
  readonly sampleConnectorCrosswalkProfile: (
    kind: LifeKind,
    pieces: readonly CurvePiece[],
    length: number,
    fromEdgeIdx: number,
    toEdgeIdx: number,
    toNode: number,
  ) => { mask: number; clearDistance: number; lastBoxHitS: number };
  readonly evaluateWalkerConnectorLandingSignal: (
    kind: LifeKind,
    toNode: number,
    pieces: readonly CurvePiece[],
    length: number,
    toEdgeId: number,
    toLaneFromNode: number,
    toLaneToNode: number,
    toLanePieces: readonly CurvePiece[],
    entryS: number,
  ) => { toNodeLandingMask: number; unprotectableEndpoint: boolean };
  readonly allowConnector: ConnectorFilterFn | undefined;
  readonly resolveConnectorEntryS: ReturnType<typeof createSignalConnectorEntrySResolver>;
}

const cachedWorldSignalContexts = new WeakMap<WorldData, Map<string, WorldSignalNetworkContext>>();

function buildWorldSignalNetworkContext(
  world: WorldData,
  graph: LifeGraph,
  physicalSurfaces: RoadSurfaceIndex | null,
  signalIntersection: SignalIntersectionConfig | undefined,
): WorldSignalNetworkContext {
  const roadSurfaceIndex =
    physicalSurfaces && signalIntersection && world === HOME_NEIGHBORHOOD
      ? createRoadSurfaceIndex({ ...world, roads: junctionTrafficRoads(world) })
      : physicalSurfaces;
  const roadById = new Map(world.roads.map((road) => [road.localId, road]));
  const roadRenderYByEdge = Float64Array.from(graph.edges, (edge) => {
    const road = roadById.get(edge.roadId);
    return road ? roadSurfaceRenderElevation(road) : 0.02;
  });
  const roadDisplayYByEdge = Float64Array.from(graph.edges, (edge) => {
    const road = roadById.get(edge.roadId);
    return road ? roadDisplayElevation(road) : 0.02;
  });
  const roadLayerByEdge = Int32Array.from(graph.edges, (edge) => {
    return roadById.get(edge.roadId)?.elevationLayer ?? 0;
  });
  const resolveConnectorExpectedDeck = (
    fromEdgeIdx: number,
    toEdgeIdx: number,
    frac: number,
    out?: ExpectedDeckOut,
  ): ExpectedDeckOut => {
    const target = out ?? { expectedRoadY: 0, expectedLayer: 0, unequalConn: false };
    const y0 =
      fromEdgeIdx >= 0 && fromEdgeIdx < roadRenderYByEdge.length
        ? roadRenderYByEdge[fromEdgeIdx]!
        : 0.02;
    const physY0 =
      fromEdgeIdx >= 0 && fromEdgeIdx < roadDisplayYByEdge.length
        ? roadDisplayYByEdge[fromEdgeIdx]!
        : y0;
    const fromLayer =
      fromEdgeIdx >= 0 && fromEdgeIdx < roadLayerByEdge.length ? roadLayerByEdge[fromEdgeIdx]! : 0;
    if (toEdgeIdx < 0 || toEdgeIdx === fromEdgeIdx) {
      target.expectedRoadY = y0;
      target.expectedLayer = fromLayer;
      target.unequalConn = false;
      return target;
    }
    const y1 =
      toEdgeIdx >= 0 && toEdgeIdx < roadRenderYByEdge.length ? roadRenderYByEdge[toEdgeIdx]! : y0;
    const physY1 =
      toEdgeIdx >= 0 && toEdgeIdx < roadDisplayYByEdge.length
        ? roadDisplayYByEdge[toEdgeIdx]!
        : physY0;
    const toLayer =
      toEdgeIdx >= 0 && toEdgeIdx < roadLayerByEdge.length
        ? roadLayerByEdge[toEdgeIdx]!
        : fromLayer;
    const unequalConn = Math.abs(physY1 - physY0) > 1e-6 || toLayer !== fromLayer;
    if (!unequalConn && y0 === y1) {
      target.expectedRoadY = y0;
      target.expectedLayer = fromLayer;
      target.unequalConn = false;
      return target;
    }
    const clampedFrac = Math.max(0, Math.min(1, frac));
    target.expectedRoadY = clampedFrac === 1 ? y1 : y0 + (y1 - y0) * clampedFrac;
    target.expectedLayer =
      fromLayer === toLayer ? fromLayer : clampedFrac < 0.5 ? fromLayer : toLayer;
    target.unequalConn = unequalConn;
    return target;
  };

  const { graphPhysicalDeg, signalNode, signalAxis } = computeSignalApproachState(
    graph,
    signalIntersection,
  );
  const isSignalNodeWithDeg = (nodeId: number, deg: number): boolean => {
    if (!signalIntersection || deg < 3) return false;
    const node = graph.nodes[nodeId];
    if (!node) return false;
    return isNodeInSignalIntersection(node, signalIntersection);
  };
  const signalEdgesByNodeAndRoad = new Map<number, Map<string, SignalEdgeAxisEntry[]>>();
  const signalEdgesByRoad = new Map<string, SignalEdgeAxisEntry[]>();
  const recordSignalEdgeAxis = (nodeId: number, edge: LifeEdge, axis: 1 | 2) => {
    let byRoad = signalEdgesByNodeAndRoad.get(nodeId);
    if (!byRoad) {
      byRoad = new Map<string, SignalEdgeAxisEntry[]>();
      signalEdgesByNodeAndRoad.set(nodeId, byRoad);
    }
    const entry: SignalEdgeAxisEntry = { edge, axis };
    const nodeBucket = byRoad.get(edge.roadId);
    if (nodeBucket) nodeBucket.push(entry);
    else byRoad.set(edge.roadId, [entry]);
    const roadBucket = signalEdgesByRoad.get(edge.roadId);
    if (roadBucket) roadBucket.push(entry);
    else signalEdgesByRoad.set(edge.roadId, [entry]);
  };
  if (signalIntersection) {
    for (const edge of graph.edges) {
      if (signalNode[edge.to]) {
        recordSignalEdgeAxis(edge.to, edge, terminalApproachAxis(graph, edge, 1));
      }
      if (signalNode[edge.from]) {
        recordSignalEdgeAxis(edge.from, edge, terminalApproachAxis(graph, edge, -1));
      }
    }
  }
  const matchSignalEntriesForSegment = (
    entries: readonly SignalEdgeAxisEntry[] | undefined,
    ax?: number,
    az?: number,
    bx?: number,
    bz?: number,
    qx?: number,
    qz?: number,
    excludeEdgeId = -1,
  ): 1 | 2 | 3 | null => {
    if (!entries || entries.length === 0) return null;
    if (ax === undefined || az === undefined || bx === undefined || bz === undefined) {
      let mask = 0;
      for (const entry of entries) {
        if (excludeEdgeId >= 0 && entry.edge.id === excludeEdgeId) continue;
        mask |= entry.axis;
      }
      return mask === 0 ? null : (mask as 1 | 2 | 3);
    }
    const sdx = bx - ax;
    const sdz = bz - az;
    const sLen = Math.hypot(sdx, sdz);
    if (sLen <= 1e-6) return null;
    const ux = sdx / sLen;
    const uz = sdz / sLen;
    const nx = -uz;
    const nz = ux;
    const qT = qx !== undefined && qz !== undefined ? (qx - ax) * ux + (qz - az) * uz : sLen * 0.5;
    let bestDist = Infinity;
    let bestMask = 0;
    for (const entry of entries) {
      if (excludeEdgeId >= 0 && entry.edge.id === excludeEdgeId) continue;
      const pts = entry.edge.points;
      const nPts = pts.length / 2;
      let edgeMinDist = Infinity;
      for (let i = 0; i < nPts - 1; i++) {
        const px = pts[i * 2]!;
        const pz = pts[i * 2 + 1]!;
        const ex = pts[(i + 1) * 2]!;
        const ez = pts[(i + 1) * 2 + 1]!;
        const latP = Math.abs((px - ax) * nx + (pz - az) * nz);
        const latE = Math.abs((ex - ax) * nx + (ez - az) * nz);
        if (latP > 0.05 || latE > 0.05) continue;
        const tP = (px - ax) * ux + (pz - az) * uz;
        const tE = (ex - ax) * ux + (ez - az) * uz;
        const ovStart = Math.max(0, Math.min(tP, tE));
        const ovEnd = Math.min(sLen, Math.max(tP, tE));
        if (ovEnd - ovStart <= 1e-3) continue;
        const distAlong = qT < ovStart ? ovStart - qT : qT > ovEnd ? qT - ovEnd : 0;
        if (distAlong < edgeMinDist) edgeMinDist = distAlong;
      }
      if (!Number.isFinite(edgeMinDist)) continue;
      if (edgeMinDist < bestDist - 1e-4) {
        bestDist = edgeMinDist;
        bestMask = entry.axis;
      } else if (Math.abs(edgeMinDist - bestDist) <= 1e-4) {
        bestMask |= entry.axis;
      }
    }
    return bestMask === 0 ? null : (bestMask as 1 | 2 | 3);
  };
  const resolveSignalRoadAxis =
    (toNode: number): RoadSignalAxisResolver =>
    (roadId, ax, az, bx, bz, qx, qz) =>
      matchSignalEntriesForSegment(
        signalEdgesByNodeAndRoad.get(toNode)?.get(roadId),
        ax,
        az,
        bx,
        bz,
        qx,
        qz,
      ) ?? matchSignalEntriesForSegment(signalEdgesByRoad.get(roadId), ax, az, bx, bz, qx, qz);
  const resolveOwnNodeSignalRoadAxis =
    (node: number, excludeEdgeId = -1): RoadSignalAxisResolver =>
    (roadId, ax, az, bx, bz, qx, qz) =>
      matchSignalEntriesForSegment(
        signalEdgesByNodeAndRoad.get(node)?.get(roadId),
        ax,
        az,
        bx,
        bz,
        qx,
        qz,
        excludeEdgeId,
      ) ?? 0;

  const crossPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const crossDeckOut: ExpectedDeckOut = {
    expectedRoadY: 0,
    expectedLayer: 0,
    unequalConn: false,
  };
  const crossDiscardMeta: PieceChainSampleMetaOut = {
    pieceIndex: 0,
    vCapUpcoming: Infinity,
    distToNextCurve: Infinity,
  };
  const sampleConnectorCrosswalkProfile = (
    kind: LifeKind,
    pieces: readonly CurvePiece[],
    length: number,
    fromEdgeIdx: number,
    toEdgeIdx: number,
    toNode: number,
  ): { mask: number; clearDistance: number; lastBoxHitS: number } => {
    if (!roadSurfaceIndex || length <= 0.05) {
      return { mask: 0, clearDistance: 0, lastBoxHitS: 0 };
    }
    const dims = LIFE_DIMENSIONS[kind];
    const resolveAxis =
      signalIntersection && toNode >= 0 ? resolveSignalRoadAxis(toNode) : undefined;
    const steps = Math.max(4, Math.ceil(length / 0.25));
    const stepLen = length / steps;
    const sampleHalfLength = stepLen * 0.5 + dims.halfLength;
    const sampleHalfWidth = dims.halfWidth;
    let mask = 0;
    let lastHitS = 0;
    let lastBoxHitS = 0;
    let endMask = 0;
    for (let i = 0; i <= steps; i++) {
      if (i < steps) {
        const sMid = (i + 0.5) * stepLen;
        samplePieceChain(pieces, sMid, crossPose, crossDiscardMeta);
        const stepDeck = resolveConnectorExpectedDeck(
          fromEdgeIdx,
          toEdgeIdx,
          sMid / length,
          crossDeckOut,
        );
        const sampleMask = sampleRoadCarriagewayAxesForBox(
          roadSurfaceIndex,
          crossPose.x,
          crossPose.z,
          crossPose.angle,
          sampleHalfLength,
          sampleHalfWidth,
          stepDeck.expectedRoadY,
          stepDeck.expectedLayer,
          resolveAxis,
        );
        if (sampleMask !== 0) {
          mask |= sampleMask;
          lastHitS = (i + 1) * stepLen;
        }
      }
      const sExact = i === steps ? length : i * stepLen;
      samplePieceChain(pieces, sExact, crossPose, crossDiscardMeta);
      const exactDeck = resolveConnectorExpectedDeck(
        fromEdgeIdx,
        toEdgeIdx,
        sExact / length,
        crossDeckOut,
      );
      const exactMask = sampleRoadCarriagewayAxesForBox(
        roadSurfaceIndex,
        crossPose.x,
        crossPose.z,
        crossPose.angle,
        dims.halfLength,
        dims.halfWidth,
        exactDeck.expectedRoadY,
        exactDeck.expectedLayer,
        resolveAxis,
      );
      if (exactMask !== 0) {
        mask |= exactMask;
        lastBoxHitS = sExact;
        if (i === steps) {
          endMask = exactMask;
          lastHitS = length;
        }
      }
    }
    const clearDistance =
      mask !== 0
        ? endMask !== 0
          ? length + dims.halfLength
          : Math.min(length, lastHitS + dims.halfLength)
        : 0;
    return { mask, clearDistance, lastBoxHitS };
  };
  const evaluateWalkerConnectorLandingSignal = (
    kind: LifeKind,
    toNode: number,
    pieces: readonly CurvePiece[],
    length: number,
    toEdgeId: number,
    toLaneFromNode: number,
    toLaneToNode: number,
    toLanePieces: readonly CurvePiece[],
    entryS: number,
  ): { toNodeLandingMask: number; unprotectableEndpoint: boolean } => {
    if (!roadSurfaceIndex || !signalIntersection || toLanePieces.length === 0) {
      return { toNodeLandingMask: 0, unprotectableEndpoint: false };
    }
    const dims = LIFE_DIMENSIONS[kind];
    const connEndPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    samplePieceChain(pieces, length, connEndPose, crossDiscardMeta);
    const landPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    samplePieceChain(toLanePieces, entryS, landPose, crossDiscardMeta);
    const landDeck = resolveConnectorExpectedDeck(toEdgeId, -1, 0, crossDeckOut);
    const stepAngle = stepHeading(connEndPose.angle, landPose.angle, true);
    let toNodeLandingMask = 0;
    if (toNode >= 0 && signalNode[toNode]) {
      const resolveToNode = resolveSignalRoadAxis(toNode);
      for (const ang of [landPose.angle, stepAngle]) {
        toNodeLandingMask |= sampleRoadCarriagewayAxesForBox(
          roadSurfaceIndex,
          landPose.x,
          landPose.z,
          ang,
          dims.halfLength,
          dims.halfWidth,
          landDeck.expectedRoadY,
          landDeck.expectedLayer,
          resolveToNode,
        );
      }
    }
    let unprotectableEndpoint = false;
    for (const epNode of [toLaneFromNode, toLaneToNode]) {
      if (epNode < 0 || epNode === toNode || !signalNode[epNode]) continue;
      const epMask = sampleRoadCarriagewayAxesForBox(
        roadSurfaceIndex,
        landPose.x,
        landPose.z,
        landPose.angle,
        dims.halfLength,
        dims.halfWidth,
        landDeck.expectedRoadY,
        landDeck.expectedLayer,
        resolveOwnNodeSignalRoadAxis(epNode),
      );
      if (isUnprotectableTwoPhaseCrosswalk(epMask)) {
        unprotectableEndpoint = true;
        break;
      }
    }
    return { toNodeLandingMask, unprotectableEndpoint };
  };
  const allowConnector: ConnectorFilterFn | undefined = signalIntersection
    ? ({
        kind,
        fromEdgeId,
        toEdgeId,
        toNode,
        toNodeDeg,
        pieces,
        length,
        minVCap,
        toLaneFromNode,
        toLaneToNode,
        toLanePieces,
        entryS,
      }) => {
        if (!isWalkerKind(kind)) return true;
        const landingSignal = evaluateWalkerConnectorLandingSignal(
          kind,
          toNode,
          pieces,
          length,
          toEdgeId,
          toLaneFromNode,
          toLaneToNode,
          toLanePieces,
          entryS,
        );
        if (landingSignal.unprotectableEndpoint) return false;
        if (!isSignalNodeWithDeg(toNode, toNodeDeg)) return true;
        const cw = sampleConnectorCrosswalkProfile(
          kind,
          pieces,
          length,
          fromEdgeId,
          toEdgeId,
          toNode,
        );
        const combinedMask = cw.mask | landingSignal.toNodeLandingMask;
        if (combinedMask === 0) return true;
        if (isUnprotectableTwoPhaseCrosswalk(combinedMask)) return false;
        const stopLaneGap = LIFE_DIMENSIONS[kind].halfLength + 0.25;
        const effectiveClear =
          landingSignal.toNodeLandingMask !== 0
            ? length + LIFE_DIMENSIONS[kind].halfLength
            : cw.clearDistance;
        return (
          computeCrosswalkAdmissionCutoff(effectiveClear, minVCap, stopLaneGap, 0, 1.15, false, 1) >
          MIN_VIABLE_CROSSWALK_WINDOW_S
        );
      }
    : undefined;
  const resolveConnectorEntryS = createSignalConnectorEntrySResolver(graph, signalIntersection, {
    signalNode,
    signalAxis,
  });

  return {
    signalSurfaces: roadSurfaceIndex,
    roadRenderYByEdge,
    roadDisplayYByEdge,
    roadLayerByEdge,
    graphPhysicalDeg,
    signalNode,
    signalAxis,
    resolveConnectorExpectedDeck,
    resolveSignalRoadAxis,
    resolveOwnNodeSignalRoadAxis,
    sampleConnectorCrosswalkProfile,
    evaluateWalkerConnectorLandingSignal,
    allowConnector,
    resolveConnectorEntryS,
  };
}

function getCachedWorldSignalNetworkContext(
  world: WorldData,
  graph: LifeGraph,
  roadSurfaceIndex: RoadSurfaceIndex | null,
  signalIntersection: SignalIntersectionConfig | undefined,
): WorldSignalNetworkContext {
  if (!isDeeplyImmutableWorld(world)) {
    return buildWorldSignalNetworkContext(world, graph, roadSurfaceIndex, signalIntersection);
  }
  const key = `${graph.enabled ? 1 : 0}|${signalIntersectionCacheKey(signalIntersection)}`;
  let byKey = cachedWorldSignalContexts.get(world);
  if (!byKey) {
    byKey = new Map<string, WorldSignalNetworkContext>();
    cachedWorldSignalContexts.set(world, byKey);
  }
  let ctx = byKey.get(key);
  if (!ctx) {
    ctx = buildWorldSignalNetworkContext(world, graph, roadSurfaceIndex, signalIntersection);
    byKey.set(key, ctx);
  }
  return ctx;
}

export type ExpectedDeckOut = {
  expectedRoadY: number;
  expectedLayer: number;
  unequalConn: boolean;
};

type SurfaceElevationOut = {
  deckY: number;
  agentY: number;
};

export interface WalkerSupportContext {
  readonly routing: RoutingNetwork;
  readonly dCount: number;
  readonly roadRenderYByEdge: ArrayLike<number>;
  readonly roadLayerByEdge: ArrayLike<number>;
  readonly sidewalkIndex: ReturnType<typeof getCachedRaisedSidewalkElevationIndex> | null;
  readonly roadSurfaceIndex: ReturnType<typeof getCachedRoadSurfaceIndex> | null;
  readonly resolveConnectorExpectedDeck: (
    fromEdgeIdx: number,
    toEdgeIdx: number,
    frac: number,
    out?: ExpectedDeckOut,
  ) => ExpectedDeckOut;
  readonly includeEstimatedSidewalks: boolean;
}

export function createWalkerSupportChecks(context: WalkerSupportContext) {
  const connectorDeckOut: ExpectedDeckOut = {
    expectedRoadY: 0,
    expectedLayer: 0,
    unequalConn: false,
  };
  const connectorSupportDeck = (conn: RoutingNetwork["connectors"][number], s: number) => {
    const deck = context.resolveConnectorExpectedDeck(
      conn.fromEdgeId,
      conn.toEdgeId,
      conn.length > 0 ? s / conn.length : 0,
      connectorDeckOut,
    );
    return { y: deck.expectedRoadY, layer: deck.expectedLayer };
  };

  const confidenceLaneSupportCache = new Map<LifeKind, Uint8Array>();
  const confidenceConnSupportCache = new Map<LifeKind, Uint8Array>();
  const supportPoseA: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const supportPoseB: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const supportChainMeta: PieceChainSampleMetaOut = {
    pieceIndex: 0,
    vCapUpcoming: Infinity,
    distToNextCurve: Infinity,
  };

  const isWalkerLaneSupported = (kind: LifeKind, dId: number): boolean => {
    if (context.includeEstimatedSidewalks || !isWalkerKind(kind)) return true;
    if (context.dCount > 0 && context.routing.forKind(kind).suitableDir[dId] !== 1) return false;
    const edgeIdx = dId >> 1;
    const expectedRoadY = context.roadRenderYByEdge[edgeIdx] ?? 0.02;
    const expectedLayer = context.roadLayerByEdge[edgeIdx] ?? 0;
    if (
      !isRaisedRoadDeck(expectedLayer, expectedRoadY) &&
      !hasGroundLayerGrades(context.roadSurfaceIndex)
    ) {
      return true;
    }
    if (!context.roadSurfaceIndex || !context.sidewalkIndex) return true;
    let cache = confidenceLaneSupportCache.get(kind);
    if (!cache) {
      cache = new Uint8Array(Math.max(1, context.dCount));
      confidenceLaneSupportCache.set(kind, cache);
    }
    const cached = cache[dId]!;
    if (cached !== 0) return cached === 1;
    const lane = context.routing.forKind(kind).lanes[dId];
    if (!lane) {
      cache[dId] = 2;
      return false;
    }
    const dims = LIFE_DIMENSIONS[kind];
    const validatedStart = Math.max(
      0,
      Math.min(lane.trimStart, lane.isPerimeterEntry ? lane.portalEntryS : lane.trimStart),
    );
    const validatedEnd = Math.min(
      lane.length,
      Math.max(lane.stopLineS, lane.length - lane.trimEnd, lane.isPerimeterExit ? lane.exitS : 0),
    );
    let supported = validatedEnd >= validatedStart;
    for (const piece of lane.pieces) {
      if (!supported) break;
      const pLo = Math.max(validatedStart, piece.sStart);
      const pHi = Math.min(validatedEnd, piece.sEnd);
      if (pHi < pLo - 1e-6) continue;
      if (piece.kind === 0) {
        samplePieceChain(lane.pieces, pLo, supportPoseA, supportChainMeta);
        samplePieceChain(lane.pieces, pHi, supportPoseB, supportChainMeta);
        supported = isElevatedFootprintStepSupported(
          context.sidewalkIndex,
          context.roadSurfaceIndex,
          supportPoseA.x,
          supportPoseA.z,
          supportPoseA.tx,
          supportPoseA.tz,
          supportPoseB.x,
          supportPoseB.z,
          supportPoseB.tx,
          supportPoseB.tz,
          dims.halfLength,
          dims.halfWidth,
          expectedRoadY,
          expectedLayer,
          false,
          false,
          true,
        );
      } else {
        const subLen = Math.max(0, pHi - pLo);
        const steps = Math.max(1, Math.ceil(subLen / 0.15));
        samplePieceChain(lane.pieces, pLo, supportPoseA, supportChainMeta);
        let prevX = supportPoseA.x;
        let prevZ = supportPoseA.z;
        let prevTx = supportPoseA.tx;
        let prevTz = supportPoseA.tz;
        for (let i = 1; i <= steps; i += 1) {
          const s = pLo + (subLen * i) / steps;
          samplePieceChain(lane.pieces, s, supportPoseB, supportChainMeta);
          if (
            !isElevatedFootprintStepSupported(
              context.sidewalkIndex,
              context.roadSurfaceIndex,
              prevX,
              prevZ,
              prevTx,
              prevTz,
              supportPoseB.x,
              supportPoseB.z,
              supportPoseB.tx,
              supportPoseB.tz,
              dims.halfLength,
              dims.halfWidth,
              expectedRoadY,
              expectedLayer,
              false,
              false,
              true,
            )
          ) {
            supported = false;
            break;
          }
          prevX = supportPoseB.x;
          prevZ = supportPoseB.z;
          prevTx = supportPoseB.tx;
          prevTz = supportPoseB.tz;
        }
      }
    }
    cache[dId] = supported ? 1 : 2;
    return supported;
  };

  const isWalkerConnSupported = (kind: LifeKind, connId: number): boolean => {
    if (context.includeEstimatedSidewalks || !isWalkerKind(kind)) return true;
    const conn = context.routing.connectors[connId];
    if (!conn) return false;
    const y0 = context.roadRenderYByEdge[conn.fromEdgeId] ?? 0.02;
    const y1 = context.roadRenderYByEdge[conn.toEdgeId] ?? 0.02;
    const l0 = context.roadLayerByEdge[conn.fromEdgeId] ?? 0;
    const l1 = context.roadLayerByEdge[conn.toEdgeId] ?? 0;
    if (
      !isRaisedRoadDeck(l0, y0) &&
      !isRaisedRoadDeck(l1, y1) &&
      !hasGroundLayerGrades(context.roadSurfaceIndex)
    ) {
      return true;
    }
    if (!context.roadSurfaceIndex || !context.sidewalkIndex) return true;
    let cache = confidenceConnSupportCache.get(kind);
    if (!cache) {
      cache = new Uint8Array(Math.max(1, context.routing.connectors.length));
      confidenceConnSupportCache.set(kind, cache);
    }
    const cached = cache[connId]!;
    if (cached !== 0) return cached === 1;
    const dims = LIFE_DIMENSIONS[kind];
    const totalLen = conn.length;
    const elevSteps = totalLen > 1e-6 ? Math.ceil(Math.abs(y1 - y0) / 0.1) : 1;
    const steps = Math.max(1, Math.ceil(totalLen / 0.15), elevSteps);
    samplePieceChain(conn.pieces, 0, supportPoseA, supportChainMeta);
    let prevS = 0;
    let prevX = supportPoseA.x;
    let prevZ = supportPoseA.z;
    let prevTx = supportPoseA.tx;
    let prevTz = supportPoseA.tz;
    let supported = true;
    for (let i = 1; i <= steps; i += 1) {
      const s = (totalLen * i) / steps;
      samplePieceChain(conn.pieces, s, supportPoseB, supportChainMeta);
      if (
        !isInterpolatedFootprintSupported(
          context.sidewalkIndex,
          context.roadSurfaceIndex,
          { x: prevX, z: prevZ, tx: prevTx, tz: prevTz },
          supportPoseB,
          dims.halfLength,
          dims.halfWidth,
          (t) => connectorSupportDeck(conn, prevS + (s - prevS) * t),
          true,
          false,
          (totalLen * 0.5 - prevS) / (s - prevS),
        )
      ) {
        supported = false;
        break;
      }
      prevS = s;
      prevX = supportPoseB.x;
      prevZ = supportPoseB.z;
      prevTx = supportPoseB.tx;
      prevTz = supportPoseB.tz;
    }
    cache[connId] = supported ? 1 : 2;
    return supported;
  };

  const resetCache = () => {
    confidenceLaneSupportCache.clear();
    confidenceConnSupportCache.clear();
  };
  return { isWalkerLaneSupported, isWalkerConnSupported, connectorSupportDeck, resetCache };
}

export interface LeaderAheadOut {
  bestGap: number;
  bestSpeed: number;
}

export interface LeaderAheadContext {
  readonly agents: readonly Pick<LifeAgent, "active" | "kind">[];
  readonly laneHead: ArrayLike<number>;
  readonly laneNext: ArrayLike<number>;
  readonly connNodeHead: ArrayLike<number>;
  readonly connNodeNext: ArrayLike<number>;
  readonly slotMode: ArrayLike<number>;
  readonly slotConnId: ArrayLike<number>;
  readonly snapS: ArrayLike<number>;
  readonly snapSpeed: ArrayLike<number>;
}

export function findLeaderAhead(
  context: LeaderAheadContext,
  routing: RoutingNetwork,
  agentId: number,
  agentKind: LifeKind,
  dId: number,
  s: number,
  link: TransitionLink | null,
  lookahead: number,
  out: LeaderAheadOut = { bestGap: Infinity, bestSpeed: 0 },
): LeaderAheadOut {
  const selfHalfLen = LIFE_DIMENSIONS[agentKind].halfLength;
  const walkerSelf = isWalkerKind(agentKind);
  let bestGap = Infinity;
  let bestSpeed = 0;
  const {
    agents,
    laneHead,
    laneNext,
    connNodeHead,
    connNodeNext,
    slotMode,
    slotConnId,
    snapS,
    snapSpeed,
  } = context;

  for (let o = laneHead[dId]!; o !== -1; o = laneNext[o]!) {
    if (o === agentId) continue;
    const otherKind = agents[o]!.kind;
    if (otherKind === "vendor" || isWalkerKind(otherKind) !== walkerSelf) continue;
    const ds = snapS[o]! - s;
    if (ds <= 0 || ds > lookahead) continue;
    const gap = ds - selfHalfLen - LIFE_DIMENSIONS[otherKind].halfLength;
    if (gap < bestGap) {
      bestGap = gap;
      bestSpeed = snapSpeed[o]!;
    }
  }

  if (link) {
    const curLane = routing.forKind(agentKind).lanes[dId]!;
    if (!curLane.isPerimeterExit) {
      const distToConn = Math.max(0, link.fromS - s);
      const conn = routing.connectors[link.connectorId]!;
      if (distToConn < lookahead) {
        for (let o = connNodeHead[curLane.toNode]!; o !== -1; o = connNodeNext[o]!) {
          if (o === agentId || !agents[o]!.active || slotMode[o] !== MODE_CONN) continue;
          if (slotConnId[o] !== link.connectorId) continue;
          const otherKind = agents[o]!.kind;
          if (otherKind === "vendor" || isWalkerKind(otherKind) !== walkerSelf) continue;
          const ds = distToConn + snapS[o]!;
          if (ds <= 0 || ds > lookahead) continue;
          const gap = ds - selfHalfLen - LIFE_DIMENSIONS[otherKind].halfLength;
          if (gap < bestGap) {
            bestGap = gap;
            bestSpeed = snapSpeed[o]!;
          }
        }
      }
      if (distToConn + conn.length < lookahead) {
        for (let o = laneHead[link.toDId]!; o !== -1; o = laneNext[o]!) {
          if (o === agentId) continue;
          const otherKind = agents[o]!.kind;
          if (otherKind === "vendor" || isWalkerKind(otherKind) !== walkerSelf) continue;
          const dsIntoNext = snapS[o]! - link.entryS;
          if (dsIntoNext < -1.0) continue;
          const ds = distToConn + conn.length + dsIntoNext;
          if (ds <= 0 || ds > lookahead) continue;
          const gap = ds - selfHalfLen - LIFE_DIMENSIONS[otherKind].halfLength;
          if (gap < bestGap) {
            bestGap = gap;
            bestSpeed = snapSpeed[o]!;
          }
        }
      }
    }
  }
  out.bestGap = bestGap;
  out.bestSpeed = bestSpeed;
  return out;
}

export function createLifeSimulation(
  world: WorldData,
  seed = 1,
  profile?: LifeGenerationProfile | undefined,
  massingPlan?: MassingPlan | null | undefined,
  initialTier: LifeTier = "mid",
): LifeSimulation {
  const { roster, hasPedestrians, pedestriansPer100m } = buildLifeRoster(profile);
  const graph = getCachedLifeGraph(world);
  const discardChainMeta: PieceChainSampleMetaOut = {
    pieceIndex: 0,
    vCapUpcoming: Infinity,
    distToNextCurve: Infinity,
  };
  const surfaceDeckOut: ExpectedDeckOut = {
    expectedRoadY: 0,
    expectedLayer: 0,
    unequalConn: false,
  };
  const agentDeckOut: ExpectedDeckOut = {
    expectedRoadY: 0,
    expectedLayer: 0,
    unequalConn: false,
  };
  const rotateDeckOut: ExpectedDeckOut = {
    expectedRoadY: 0,
    expectedLayer: 0,
    unequalConn: false,
  };
  const rerouteDeckOut: ExpectedDeckOut = {
    expectedRoadY: 0,
    expectedLayer: 0,
    unequalConn: false,
  };
  const connStepDeckOut: ExpectedDeckOut = {
    expectedRoadY: 0,
    expectedLayer: 0,
    unequalConn: false,
  };
  const agentSurfaceOut: SurfaceElevationOut = { deckY: 0, agentY: 0 };
  const rerouteCurSurfaceOut: SurfaceElevationOut = { deckY: 0, agentY: 0 };
  const rerouteLandSurfaceOut: SurfaceElevationOut = { deckY: 0, agentY: 0 };
  const crossPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };

  const sidewalkIndex = graph.enabled ? getCachedRaisedSidewalkElevationIndex(world) : null;
  let includeEstimatedSidewalks = true;
  const roadSurfaceIndex = graph.enabled ? getCachedRoadSurfaceIndex(world) : null;
  const agents: LifeAgent[] = [];
  const unplacedPedestrians: LifeAgent[] = [];
  const effectiveMassingPlan = massingPlan ?? profile?.massingPlan;

  const coreRadius =
    profile?.coreFocusRadius &&
    Number.isFinite(profile.coreFocusRadius) &&
    profile.coreFocusRadius > 0
      ? profile.coreFocusRadius
      : null;

  const signalIntersection = profile?.signalIntersection;
  const signalContext = getCachedWorldSignalNetworkContext(
    world,
    graph,
    roadSurfaceIndex,
    signalIntersection,
  );
  const {
    roadRenderYByEdge,
    roadLayerByEdge,
    graphPhysicalDeg,
    signalNode,
    signalAxis,
    resolveConnectorExpectedDeck,
    resolveSignalRoadAxis,
    resolveOwnNodeSignalRoadAxis,
    sampleConnectorCrosswalkProfile,
    evaluateWalkerConnectorLandingSignal,
    allowConnector,
    resolveConnectorEntryS,
  } = signalContext;

  const createRoutingBundle = (
    bundleMassingPlan: MassingPlan | null | undefined,
    useEstimatedSidewalks: boolean,
  ): CachedRoutingBundle => {
    const safePose = getCachedWorldSafePose(world, bundleMassingPlan);
    const builtRouting = buildRoutingNetwork(
      graph,
      safePose,
      coreRadius,
      world,
      allowConnector,
      resolveConnectorEntryS,
      useEstimatedSidewalks,
    );
    const builtCoreDirectedIds = new Map<LifeKind, number[]>();
    const getCoreDirectedIds = (kind: LifeKind): readonly number[] | undefined => {
      if (coreRadius === null) return undefined;
      let list = builtCoreDirectedIds.get(kind);
      if (list === undefined) {
        const kr = builtRouting.forKind(kind);
        list = [];
        for (const dId of kr.spawnableDIds) {
          const edge = graph.edges[kr.lanes[dId]!.edgeId]!;
          const fn = graph.nodes[edge.from]!;
          const tn = graph.nodes[edge.to]!;
          if (Math.hypot((fn.x + tn.x) * 0.5, (fn.z + tn.z) * 0.5) <= coreRadius) {
            list.push(dId);
          }
        }
        builtCoreDirectedIds.set(kind, list);
      }
      return list;
    };
    return {
      safeAt: safePose,
      routing: builtRouting,
      getCoreDirectedIds,
    };
  };

  const getOrBuildRoutingBundle = (
    bundleMassingPlan: MassingPlan | null | undefined,
    useEstimatedSidewalks = true,
  ): CachedRoutingBundle => {
    if (!isDeeplyImmutableWorld(world)) {
      return createRoutingBundle(bundleMassingPlan, useEstimatedSidewalks);
    }
    let byMassing = cachedRoutingBundles.get(world);
    if (!byMassing) {
      byMassing = new WeakMap<object, Map<string, CachedRoutingBundle>>();
      cachedRoutingBundles.set(world, byMassing);
    }
    const massingKey: object = bundleMassingPlan ?? NULL_MASSING_CACHE_KEY;
    let byConfig = byMassing.get(massingKey);
    if (!byConfig) {
      byConfig = new Map<string, CachedRoutingBundle>();
      byMassing.set(massingKey, byConfig);
    }
    const configKey = `${useEstimatedSidewalks ? 1 : 0}|${coreRadius ?? "none"}|${signalIntersectionCacheKey(signalIntersection)}`;
    let cached = byConfig.get(configKey);
    if (!cached) {
      cached = createRoutingBundle(bundleMassingPlan, useEstimatedSidewalks);
      byConfig.set(configKey, cached);
    }
    return cached;
  };

  const normalBundle = getOrBuildRoutingBundle(effectiveMassingPlan, true);
  let confidenceBundle: CachedRoutingBundle | null = null;
  let safeAt = normalBundle.safeAt;
  let routing = normalBundle.routing;
  let getCoreDirectedIds = normalBundle.getCoreDirectedIds;
  const dCount = routing.dCount;

  const slotRosterRank = new Uint16Array(caps.ultra);
  const slotMode = new Uint8Array(caps.ultra).fill(MODE_DORMANT);
  const slotDId = new Int32Array(caps.ultra);
  const slotS = new Float32Array(caps.ultra);
  const slotPlannedLink = new Int32Array(caps.ultra).fill(-1);
  const slotConnId = new Int32Array(caps.ultra).fill(-1);
  const slotTargetDId = new Int32Array(caps.ultra).fill(-1);
  const slotTargetS = new Float32Array(caps.ultra);
  const slotWaitTicks = new Uint16Array(caps.ultra);
  const slotYieldTicks = new Uint16Array(caps.ultra);
  const slotRetire = new Uint8Array(caps.ultra);
  const slotDormantTick = new Int32Array(caps.ultra).fill(-1);
  const slotConnNode = new Int32Array(caps.ultra).fill(-1);
  const slotPostCrossNode = new Int32Array(caps.ultra).fill(-1);
  const extraPostCrossNodes = new Map<number, number[]>();
  const slotApproachSpeed = new Float32Array(caps.ultra);
  const slotCrossSpeed = new Float32Array(caps.ultra);
  const slotConnTouchedRoad = new Uint8Array(caps.ultra);
  const slotConnOnRoad = new Uint8Array(caps.ultra);
  const slotConnHeld = new Uint8Array(caps.ultra);
  const slotConnHeldMask = new Uint8Array(caps.ultra);

  const laneHead = new Int32Array(Math.max(1, dCount)).fill(-1);
  const laneNext = new Int32Array(caps.ultra).fill(-1);
  const dirtyLanes = new Int32Array(Math.max(1, dCount));
  let dirtyLaneCount = 0;
  const gridHead = new Int32Array(AGENT_GRID_SIZE).fill(-1);
  const neighborCells = new Uint16Array(gridHead.length * 9);
  const occupiedNeighbors = new Uint16Array(gridHead.length);
  for (let gx = 0; gx < 32; gx++) {
    for (let gz = 0; gz < 32; gz++) {
      const center = agentGridBucket(gx, gz);
      for (let dx = -1; dx <= 1; dx++)
        for (let dz = -1; dz <= 1; dz++)
          neighborCells[center * 9 + (dx + 1) * 3 + dz + 1] = agentGridBucket(gx + dx, gz + dz);
    }
  }

  const gridNext = new Int32Array(caps.ultra).fill(-1);
  const connNodeHead = new Int32Array(Math.max(1, graph.nodes.length)).fill(-1);
  const connNodeNext = new Int32Array(caps.ultra).fill(-1);
  const dirtyConnNodes = new Int32Array(Math.max(1, graph.nodes.length));
  let dirtyConnNodeCount = 0;
  const pushConnNode = (node: number, id: number) => {
    if (connNodeHead[node] === -1) {
      dirtyConnNodes[dirtyConnNodeCount++] = node;
    }
    connNodeNext[id] = connNodeHead[node]!;
    connNodeHead[node] = id;
  };
  const activeCrosswalkAxisMask = new Uint8Array(Math.max(1, graph.nodes.length));
  const snapDId = new Int32Array(caps.ultra).fill(-1);
  const snapS = new Float32Array(caps.ultra);
  const snapSpeed = new Float32Array(caps.ultra);
  const nodeBestWaiter = new Int32Array(Math.max(1, graph.nodes.length)).fill(-1);
  const nodeBestWaitTicks = new Uint16Array(Math.max(1, graph.nodes.length));
  const nodeBestWaiterConn = new Int32Array(Math.max(1, graph.nodes.length)).fill(-1);
  const dirtyNodeWaiters = new Int32Array(Math.max(1, graph.nodes.length));
  let dirtyNodeWaiterCount = 0;
  const exitLaneBestWaiter = new Int32Array(Math.max(1, dCount)).fill(-1);
  const exitLaneBestWaitTicks = new Uint16Array(Math.max(1, dCount));
  const exitLaneDirtyMark = new Uint8Array(Math.max(1, dCount));
  const dirtyExitLanes = new Int32Array(Math.max(1, dCount));
  let dirtyExitLaneCount = 0;
  const signalWalkerIds = new Int32Array(caps.ultra);
  const longWaiterCandidateIds = new Int32Array(caps.ultra);
  const longWaiterIds = new Int32Array(caps.ultra);
  const longWaiterLinkIdx = new Int32Array(caps.ultra);
  const longWaiterCrosswalkClear = new Uint8Array(caps.ultra);
  const longWaiterExitY = new Float32Array(caps.ultra);
  const readyWalkHead = new Int32Array(Math.max(1, graph.nodes.length)).fill(-1);
  const readyWalkNext = new Int32Array(caps.ultra).fill(-1);
  const readyWalkConn = new Int32Array(caps.ultra).fill(-1);
  const readyWalkNarrow = new Uint8Array(caps.ultra);
  const dirtyReadyWalkNodes = new Int32Array(Math.max(1, graph.nodes.length));
  let dirtyReadyWalkNodeCount = 0;
  let hasNodeBestWaiter = false;
  let hasExitLaneReservation = false;
  const isControlledNode = (node: number) =>
    routing.physicalDeg[node]! > 2 || routing.physicalDeg[node]! === 1;
  const insertAgentGrid = (id: number, x: number, z: number) => {
    const b = agentGridBucket(Math.floor(x / AGENT_GRID_CELL), Math.floor(z / AGENT_GRID_CELL));
    if (gridHead[b] === -1) {
      for (let k = 0; k < 9; k++) {
        const center = neighborCells[b * 9 + k]!;
        occupiedNeighbors[center] = occupiedNeighbors[center]! | (1 << (8 - k));
      }
    }
    gridNext[id] = gridHead[b]!;
    gridHead[b] = id;
  };

  let state = seed >>> 0;
  const random = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };

  let accumulator = 0;
  let clock = 0;
  let tickCount = 0;
  let disposed = false;
  let density = 1;
  let requestedTier: LifeTier = initialTier;
  let populatedTier: LifeTier | null = null;
  let fps = 60;

  const diagnostics: LifeDiagnostics = {
    agentCount: 0,
    activeAgentCount: 0,
    simulatedSeconds: 0,
    droppedCatchup: 0,
    graphEnabled: graph.enabled,
    tier: initialTier,
    fps: 60,
    edgeTransitions: 0,
    altLinkSignalBlocks: 0,
    altLinkSwitches: 0,
  };
  if (graph.disabledReason) diagnostics.disabledReason = graph.disabledReason;

  const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const stepChainMeta: PieceChainSampleMetaOut = {
    pieceIndex: 0,
    vCapUpcoming: Infinity,
    distToNextCurve: Infinity,
  };
  const stepLeaderOut: LeaderAheadOut = { bestGap: Infinity, bestSpeed: 0 };
  const leaderAheadContext: LeaderAheadContext = {
    agents,
    laneHead,
    laneNext,
    connNodeHead,
    connNodeNext,
    slotMode,
    slotConnId,
    snapS,
    snapSpeed,
  };
  const connectorCrosswalkProfileCache = new WeakMap<
    RoutingNetwork["connectors"][number],
    { kind: LifeKind; node: number; mask: number; clearDistance: number; lastBoxHitS: number }
  >();
  const crosswalkProfile = (
    kind: LifeKind,
    connId: number,
    toNode: number,
  ): { mask: number; clearDistance: number; lastBoxHitS: number } => {
    const conn = routing.connectors[connId];
    if (!roadSurfaceIndex || !conn) {
      return { mask: 0, clearDistance: 0, lastBoxHitS: 0 };
    }
    const cached = connectorCrosswalkProfileCache.get(conn);
    if (cached && cached.kind === kind && cached.node === toNode) return cached;
    const profileEntry = {
      kind,
      node: toNode,
      ...sampleConnectorCrosswalkProfile(
        kind,
        conn.pieces,
        conn.length,
        conn.fromEdgeId,
        conn.toEdgeId,
        toNode,
      ),
    };
    connectorCrosswalkProfileCache.set(conn, profileEntry);
    return profileEntry;
  };
  const isCrosswalkConnector = (kind: LifeKind, connId: number, toNode: number): boolean =>
    crosswalkProfile(kind, connId, toNode).mask !== 0;

  const walkerPoseCarriagewayMask = (
    kind: LifeKind,
    x: number,
    z: number,
    rotation: number,
    expectedRoadY: number,
    expectedLayer: number,
    node: number,
    axisResolver?: RoadSignalAxisResolver,
  ): number => {
    if (!signalContext.signalSurfaces) return 0;
    const dims = LIFE_DIMENSIONS[kind];
    return sampleRoadCarriagewayAxesForBox(
      signalContext.signalSurfaces,
      x,
      z,
      rotation,
      dims.halfLength,
      dims.halfWidth,
      expectedRoadY,
      expectedLayer,
      signalIntersection && node >= 0 ? (axisResolver ?? resolveSignalRoadAxis(node)) : undefined,
    );
  };

  const walkerDeckForAgent = (agent: LifeAgent, out: ExpectedDeckOut = agentDeckOut) => {
    const connId = slotConnId[agent.id]!;
    const conn =
      slotMode[agent.id] === MODE_CONN && connId >= 0 ? routing.connectors[connId] : undefined;
    return conn
      ? resolveConnectorExpectedDeck(
          conn.fromEdgeId,
          conn.toEdgeId,
          conn.length > 0 ? slotS[agent.id]! / conn.length : 0,
          out,
        )
      : resolveConnectorExpectedDeck(slotDId[agent.id]! >> 1, -1, 0, out);
  };

  const walkerOnCarriagewayMask = (agent: LifeAgent, node: number): number => {
    const deck = walkerDeckForAgent(agent);
    return walkerPoseCarriagewayMask(
      agent.kind,
      agent.x,
      agent.z,
      agent.rotation,
      deck.expectedRoadY,
      deck.expectedLayer,
      node,
    );
  };

  const walkerOnOwnNodeCarriagewayMask = (
    agent: LifeAgent,
    node: number,
    excludeEdgeId = -1,
  ): number => {
    const deck = walkerDeckForAgent(agent);
    return walkerPoseCarriagewayMask(
      agent.kind,
      agent.x,
      agent.z,
      agent.rotation,
      deck.expectedRoadY,
      deck.expectedLayer,
      node,
      resolveOwnNodeSignalRoadAxis(node, excludeEdgeId),
    );
  };

  const maxAgentRadius = Math.max(...Object.values(LIFE_DIMENSIONS).map((d) => d.collisionRadius));
  const roomAt = (
    agent: LifeAgent | null,
    kind: LifeKind,
    x: number,
    z: number,
    rotation: number,
    minGap = 0.12,
    ignoreMoving = false,
    candidateY?: number,
  ) => {
    const dims = LIFE_DIMENSIONS[kind];
    const radiusSelf = dims.collisionRadius;
    const maxReach = radiusSelf + maxAgentRadius + minGap;
    const cgx = Math.floor(x / AGENT_GRID_CELL);
    const cgz = Math.floor(z / AGENT_GRID_CELL);
    const center = agentGridBucket(cgx, cgz);
    let occupied = occupiedNeighbors[center]!;
    // A vehicle can cross a cell boundary after the grid is built and before this query.
    while (occupied) {
      const bit = 31 - Math.clz32(occupied & -occupied);
      occupied &= occupied - 1;
      const bucket = neighborCells[center * 9 + bit]!;
      for (let o = gridHead[bucket]!; o !== -1; o = gridNext[o]!) {
        const other = agents[o]!;
        if (other === agent || !other.active) continue;
        if (ignoreMoving && other.speed > 0.35) continue;
        const dx = other.x - x;
        const dz = other.z - z;
        if (Math.abs(dx) >= maxReach || Math.abs(dz) >= maxReach) continue;
        const otherDims = LIFE_DIMENSIONS[other.kind];
        if (
          candidateY !== undefined &&
          (candidateY + dims.height <= other.y + 0.05 ||
            other.y + otherDims.height <= candidateY + 0.05)
        ) {
          continue;
        }
        const reach = radiusSelf + otherDims.collisionRadius + minGap;
        if (dx * dx + dz * dz >= reach * reach) continue;
        if (
          !orientedBoxesSeparated(
            x,
            z,
            rotation,
            dims.halfLength,
            dims.halfWidth,
            other.x,
            other.z,
            other.rotation,
            otherDims.halfLength,
            otherDims.halfWidth,
            minGap,
          )
        ) {
          return false;
        }
      }
    }
    return true;
  };

  const syncPublicEdgeDist = (agent: LifeAgent, dId: number, sMeters: number) => {
    const edge = graph.edges[dId >> 1]!;
    const dir = dId & 1 ? -1 : 1;
    const lane = routing.forKind(agent.kind).lanes[dId]!;
    const frac = lane.length > 1e-4 ? clamp(sMeters / lane.length, 0, 1) : 0;
    agent.edge = edge.id;
    agent.direction = dir;
    agent.distance = dir > 0 ? frac * edge.length : (1 - frac) * edge.length;
  };

  const chooseLinkIndex = (agent: LifeAgent, dId: number): number => {
    const kr = routing.forKind(agent.kind);
    const list = kr.transitions[dId]!;
    if (list.length === 0) return -1;
    if (!includeEstimatedSidewalks && isWalkerKind(agent.kind)) {
      const supported: number[] = [];
      for (let idx = 0; idx < list.length; idx++) {
        if (isWalkerTransitionSupported(agent.kind, list[idx]!)) {
          supported.push(idx);
        }
      }
      if (supported.length === 0) return -1;
      if (supported.length === 1) return supported[0]!;
      if (
        slotRetire[agent.id]! ||
        (coreRadius !== null &&
          Math.hypot(graph.nodes[kr.lanes[dId]!.toNode]!.x, graph.nodes[kr.lanes[dId]!.toNode]!.z) >
            coreRadius - 10)
      ) {
        let best = supported[0]!;
        for (let i = 1; i < supported.length; i++) {
          const idx = supported[i]!;
          if (list[idx]!.rankDelta < list[best]!.rankDelta) best = idx;
        }
        if (list[best]!.rankDelta < 0) return best;
      }
      const topBand = supported.length > 2 ? 2 : supported.length;
      return supported[(agent.id + agent.transitions) % topBand]!;
    }
    if (list.length === 1) return 0;
    if (
      slotRetire[agent.id]! ||
      (coreRadius !== null &&
        Math.hypot(graph.nodes[kr.lanes[dId]!.toNode]!.x, graph.nodes[kr.lanes[dId]!.toNode]!.z) >
          coreRadius - 10)
    ) {
      let best = 0;
      for (let idx = 1; idx < list.length; idx++) {
        if (list[idx]!.rankDelta < list[best]!.rankDelta) best = idx;
      }
      if (list[best]!.rankDelta < 0) return best;
    }
    const topBand = list.length > 2 ? 2 : list.length;
    return (agent.id + agent.transitions) % topBand;
  };

  const setPlannedLink = (agent: LifeAgent, dId: number, linkIdx: number) => {
    slotPlannedLink[agent.id] = linkIdx;
    if (dCount === 0 || linkIdx < 0) {
      agent.plannedTargetEdge = -1;
      return;
    }
    const kr = routing.forKind(agent.kind);
    const link = kr.transitions[dId]?.[linkIdx];
    const targetLane = link ? kr.lanes[link.toDId] : undefined;
    agent.plannedTargetEdge = targetLane ? targetLane.edgeId : -1;
  };

  const setCommittedJunction = (agent: LifeAgent, nodeId: number, connId: number) => {
    const id = agent.id;
    if (slotConnNode[id] !== nodeId) {
      slotConnNode[id] = nodeId;
      pushConnNode(nodeId, id);
    }
    slotConnId[id] = connId;
    slotConnTouchedRoad[id] = 0;
    slotConnOnRoad[id] = 0;
    slotConnHeld[id] = 0;
    slotConnHeldMask[id] = 0;
    agent.committedJunction = nodeId;
    agent.committedConnectorLength = connId >= 0 ? (routing.connectors[connId]?.length ?? 0) : 0;
    agent.committedConnectorCrosswalk =
      connId >= 0 && isWalkerKind(agent.kind)
        ? isCrosswalkConnector(agent.kind, connId, nodeId)
        : false;
  };

  const clearCommittedJunction = (agent: LifeAgent) => {
    slotConnNode[agent.id] = -1;
    slotConnId[agent.id] = -1;
    slotApproachSpeed[agent.id] = 0;
    slotCrossSpeed[agent.id] = 0;
    slotConnTouchedRoad[agent.id] = 0;
    slotConnOnRoad[agent.id] = 0;
    slotConnHeld[agent.id] = 0;
    slotConnHeldMask[agent.id] = 0;
    agent.committedJunction = -1;
    agent.committedConnectorLength = 0;
    agent.committedConnectorCrosswalk = false;
  };

  const resolveSurfaceAtDeck = (
    kind: LifeKind,
    fromEdgeIdx: number,
    toEdgeIdx: number,
    frac: number,
    x: number,
    z: number,
    out: SurfaceElevationOut = agentSurfaceOut,
  ): SurfaceElevationOut => {
    const { expectedRoadY, expectedLayer, unequalConn } = resolveConnectorExpectedDeck(
      fromEdgeIdx,
      isWalkerKind(kind) ? toEdgeIdx : -1,
      frac,
      surfaceDeckOut,
    );
    if (isWalkerKind(kind)) {
      return resolveWalkerSurfaceElevation(
        x,
        z,
        expectedRoadY,
        expectedLayer,
        unequalConn,
        sidewalkIndex,
        roadSurfaceIndex,
        groundSurfaceElevation(roadSurfaceIndex),
        includeEstimatedSidewalks,
        out,
      );
    }
    const sampledRoadY = roadSurfaceIndex
      ? sampleRoadSurfaceElevation(roadSurfaceIndex, x, z, expectedRoadY, expectedLayer, true)
      : null;
    const surfaceY = sampledRoadY ?? expectedRoadY;
    out.deckY = surfaceY;
    out.agentY = surfaceY + ROAD_AGENT_LIFT_METRES;
    return out;
  };

  const isElevatedStepSupported = (
    kind: LifeKind,
    ax: number,
    az: number,
    aHeading: number,
    bx: number,
    bz: number,
    bHeading: number,
    expectedRoadY: number,
    expectedLayer: number,
    allowCarriagewayForWalker = false,
  ): boolean => {
    const walker = isWalkerKind(kind);
    if (!roadSurfaceIndex || (walker && !sidewalkIndex)) return true;
    if (
      !isRaisedRoadDeck(expectedLayer, expectedRoadY) &&
      (!walker || !hasGroundLayerGrades(roadSurfaceIndex))
    ) {
      return true;
    }
    const dims = LIFE_DIMENSIONS[kind];
    return isElevatedFootprintStepSupported(
      walker ? sidewalkIndex : null,
      roadSurfaceIndex,
      ax,
      az,
      Math.cos(aHeading),
      Math.sin(aHeading),
      bx,
      bz,
      Math.cos(bHeading),
      Math.sin(bHeading),
      dims.halfLength,
      dims.halfWidth,
      expectedRoadY,
      expectedLayer,
      walker ? allowCarriagewayForWalker : "carriageway",
      includeEstimatedSidewalks,
      true,
    );
  };

  const {
    isWalkerLaneSupported,
    isWalkerConnSupported,
    connectorSupportDeck,
    resetCache: resetWalkerSupportCache,
  } = createWalkerSupportChecks({
    get routing() {
      return routing;
    },
    dCount,
    roadRenderYByEdge,
    roadLayerByEdge,
    sidewalkIndex,
    roadSurfaceIndex,
    resolveConnectorExpectedDeck,
    get includeEstimatedSidewalks() {
      return includeEstimatedSidewalks;
    },
  });

  const isWalkerTransitionSupported = (kind: LifeKind, link: TransitionLink): boolean =>
    includeEstimatedSidewalks ||
    !isWalkerKind(kind) ||
    (isWalkerLaneSupported(kind, link.toDId) && isWalkerConnSupported(kind, link.connectorId));

  const elevStepPoseA: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const elevStepPoseB: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const isElevatedLaneIntervalSupported = (
    kind: LifeKind,
    lane: ReturnType<RoutingNetwork["forKind"]>["lanes"][number],
    fromS: number,
    toS: number,
    startHeading: number,
    endHeading: number,
    expectedRoadY: number,
    expectedLayer: number,
  ): boolean => {
    const walker = isWalkerKind(kind);
    const raised = isRaisedRoadDeck(expectedLayer, expectedRoadY);
    if (!roadSurfaceIndex || (walker && !sidewalkIndex)) return true;
    if (!raised && (!walker || !hasGroundLayerGrades(roadSurfaceIndex))) return true;
    const validatedStart = Math.max(
      0,
      Math.min(lane.trimStart, lane.isPerimeterEntry ? lane.portalEntryS : lane.trimStart),
    );
    const validatedEnd = Math.min(
      lane.length,
      Math.max(lane.stopLineS, lane.length - lane.trimEnd, lane.isPerimeterExit ? lane.exitS : 0),
    );
    const loS = Math.min(fromS, toS);
    const hiS = Math.max(fromS, toS);
    if (
      routing.forKind(kind).suitableDir[lane.dId] === 1 &&
      loS >= validatedStart - 1e-6 &&
      hiS <= validatedEnd + 1e-6
    ) {
      if (!isWalkerLaneSupported(kind, lane.dId)) return false;
      samplePieceChain(lane.pieces, fromS, elevStepPoseA, discardChainMeta);
      samplePieceChain(lane.pieces, toS, elevStepPoseB, discardChainMeta);
      const startLag = Math.abs(
        Math.atan2(
          Math.sin(startHeading - elevStepPoseA.angle),
          Math.cos(startHeading - elevStepPoseA.angle),
        ),
      );
      const endLag = Math.abs(
        Math.atan2(
          Math.sin(endHeading - elevStepPoseB.angle),
          Math.cos(endHeading - elevStepPoseB.angle),
        ),
      );
      if (startLag <= 1e-3 && endLag <= 1e-3) return true;
    }
    const span = Math.abs(toS - fromS);
    if (span <= 0.15) {
      samplePieceChain(lane.pieces, fromS, elevStepPoseA, discardChainMeta);
      samplePieceChain(lane.pieces, toS, elevStepPoseB, discardChainMeta);
      return isElevatedStepSupported(
        kind,
        elevStepPoseA.x,
        elevStepPoseA.z,
        startHeading,
        elevStepPoseB.x,
        elevStepPoseB.z,
        endHeading,
        expectedRoadY,
        expectedLayer,
      );
    }
    const steps = Math.max(1, Math.ceil(span / 0.15));
    samplePieceChain(lane.pieces, fromS, elevStepPoseA, discardChainMeta);
    let prevX = elevStepPoseA.x;
    let prevZ = elevStepPoseA.z;
    let prevHeading = startHeading;
    for (let i = 1; i <= steps; i += 1) {
      const s = fromS + ((toS - fromS) * i) / steps;
      samplePieceChain(lane.pieces, s, elevStepPoseB, discardChainMeta);
      const nextHeading =
        i === steps
          ? endHeading
          : wrapAngle(startHeading + wrapAngle(endHeading - startHeading) * (i / steps));
      if (
        !isElevatedStepSupported(
          kind,
          prevX,
          prevZ,
          prevHeading,
          elevStepPoseB.x,
          elevStepPoseB.z,
          nextHeading,
          expectedRoadY,
          expectedLayer,
        )
      ) {
        return false;
      }
      prevX = elevStepPoseB.x;
      prevZ = elevStepPoseB.z;
      prevHeading = nextHeading;
    }
    return true;
  };

  const isElevatedConnectorIntervalSupported = (
    kind: LifeKind,
    connId: number,
    fromS: number,
    toS: number,
    startHeading: number,
    endHeading: number,
  ): boolean => {
    const conn = routing.connectors[connId]!;
    const y0 = roadRenderYByEdge[conn.fromEdgeId] ?? 0.02;
    const y1 = roadRenderYByEdge[conn.toEdgeId] ?? 0.02;
    const l0 = roadLayerByEdge[conn.fromEdgeId] ?? 0;
    const l1 = roadLayerByEdge[conn.toEdgeId] ?? 0;
    const walker = isWalkerKind(kind);
    if (
      !isRaisedRoadDeck(l0, y0) &&
      !isRaisedRoadDeck(l1, y1) &&
      (!walker || !hasGroundLayerGrades(roadSurfaceIndex))
    ) {
      return isWalkerConnSupported(kind, connId);
    }
    if (!roadSurfaceIndex || (walker && !sidewalkIndex)) return true;
    if (isWalkerConnSupported(kind, connId)) {
      samplePieceChain(conn.pieces, fromS, elevStepPoseA, discardChainMeta);
      samplePieceChain(conn.pieces, toS, elevStepPoseB, discardChainMeta);
      const startLag = Math.abs(wrapAngle(startHeading - elevStepPoseA.angle));
      const endLag = Math.abs(wrapAngle(endHeading - elevStepPoseB.angle));
      if (startLag <= 1e-3 && endLag <= 1e-3) return true;
    }
    const totalLen = conn.length;
    const span = Math.abs(toS - fromS);
    const elevSteps =
      totalLen > 1e-6 ? Math.ceil((Math.abs(y1 - y0) * (span / totalLen)) / 0.1) : 1;
    const steps = Math.max(1, Math.ceil(span / 0.15), elevSteps);
    samplePieceChain(conn.pieces, fromS, elevStepPoseA, discardChainMeta);
    let prevS = fromS;
    let prevX = elevStepPoseA.x;
    let prevZ = elevStepPoseA.z;
    let prevHeading = startHeading;
    for (let i = 1; i <= steps; i += 1) {
      const s = fromS + ((toS - fromS) * i) / steps;
      samplePieceChain(conn.pieces, s, elevStepPoseB, discardChainMeta);
      const nextHeading =
        i === steps
          ? endHeading
          : wrapAngle(startHeading + wrapAngle(endHeading - startHeading) * (i / steps));
      if (
        !isInterpolatedFootprintSupported(
          walker ? sidewalkIndex : null,
          roadSurfaceIndex,
          { x: prevX, z: prevZ, tx: Math.cos(prevHeading), tz: Math.sin(prevHeading) },
          {
            x: elevStepPoseB.x,
            z: elevStepPoseB.z,
            tx: Math.cos(nextHeading),
            tz: Math.sin(nextHeading),
          },
          LIFE_DIMENSIONS[kind].halfLength,
          LIFE_DIMENSIONS[kind].halfWidth,
          (t) => connectorSupportDeck(conn, prevS + (s - prevS) * t),
          walker ? true : "carriageway",
          includeEstimatedSidewalks,
          (totalLen * 0.5 - prevS) / (s - prevS),
        )
      )
        return false;
      prevS = s;
      prevX = elevStepPoseB.x;
      prevZ = elevStepPoseB.z;
      prevHeading = nextHeading;
    }
    return true;
  };

  const resolveAgentSurface = (
    kind: LifeKind,
    mode: number,
    dId: number,
    sMeters: number,
    x: number,
    z: number,
    connId = -1,
    targetDId = -1,
    out: SurfaceElevationOut = agentSurfaceOut,
  ): SurfaceElevationOut => {
    const conn = mode === MODE_CONN && connId >= 0 ? routing.connectors[connId] : undefined;
    const frac = conn && conn.length > 0 ? sMeters / conn.length : 0;
    const toEdgeIdx = mode === MODE_CONN && connId >= 0 && targetDId >= 0 ? targetDId >> 1 : -1;
    return resolveSurfaceAtDeck(kind, dId >> 1, toEdgeIdx, frac, x, z, out);
  };

  const canStepToHeight = (agent: LifeAgent, y: number) =>
    !isWalkerKind(agent.kind) || Math.abs(y - agent.y) <= MAX_SUPPORT_SURFACE_STEP_METRES + 1e-10;

  const movementSurface: SurfaceElevationOut = { deckY: 0, agentY: 0 };
  const sampleMovementAt = (
    agent: LifeAgent,
    path: DirectedLane | RoutingConnector,
    s: number,
  ): boolean => {
    samplePieceChain(path.pieces, s, pose, discardChainMeta);
    if ("dId" in path) {
      resolveSurfaceAtDeck(agent.kind, path.edgeId, -1, 0, pose.x, pose.z, movementSurface);
    } else {
      resolveSurfaceAtDeck(
        agent.kind,
        path.fromEdgeId,
        path.toEdgeId,
        path.length > 0 ? s / path.length : 0,
        pose.x,
        pose.z,
        movementSurface,
      );
    }
    return canStepToHeight(agent, movementSurface.agentY);
  };

  const sampleMovement = (
    agent: LifeAgent,
    path: DirectedLane | RoutingConnector,
    fromS: number,
    requestedS: number,
    limitS = path.length,
  ): number | null => {
    let blockedS = Math.min(requestedS, limitS);
    // Preserve residual travel only after the current leg reaches its handoff.
    if (sampleMovementAt(agent, path, blockedS)) return requestedS;
    let reachableS = fromS;
    for (let cut = 0; cut < 24; cut++) {
      const midS = (reachableS + blockedS) * 0.5;
      if (!sampleMovementAt(agent, path, midS)) {
        blockedS = midS;
      } else {
        if (movementSurface.agentY !== agent.y) return midS;
        reachableS = midS;
      }
    }
    return sampleMovementAt(agent, path, reachableS) ? reachableS : null;
  };

  const commitAgentPose = (
    agent: LifeAgent,
    mode: number,
    dId: number,
    sMeters: number,
    x: number,
    z: number,
    angle: number,
    connId = -1,
    targetDId = -1,
    targetS = 0,
    precomputedAgentY?: number,
  ) => {
    slotMode[agent.id] = mode;
    slotDId[agent.id] = dId;
    slotS[agent.id] = sMeters;
    if (mode !== MODE_LANE || slotConnNode[agent.id]! < 0 || connId >= 0) {
      slotConnId[agent.id] = connId;
    }
    slotTargetDId[agent.id] = targetDId;
    slotTargetS[agent.id] = targetS;
    agent.x = x;
    agent.z = z;
    agent.rotation = angle;
    agent.y =
      precomputedAgentY ??
      resolveAgentSurface(agent.kind, mode, dId, sMeters, x, z, connId, targetDId).agentY;
    if (mode === MODE_CONN && connId >= 0) {
      const lane = routing.forKind(agent.kind).lanes[dId]!;
      agent.junction = lane.toNode;
    } else {
      agent.junction = -1;
      syncPublicEdgeDist(agent, dId, sMeters);
    }
  };

  const addPostCrosswalkNode = (id: number, node: number) => {
    if (node < 0 || slotPostCrossNode[id] === node) return;
    if (slotPostCrossNode[id]! < 0) {
      slotPostCrossNode[id] = node;
      return;
    }
    let extra = extraPostCrossNodes.get(id);
    if (!extra) {
      extra = [];
      extraPostCrossNodes.set(id, extra);
    }
    if (!extra.includes(node)) extra.push(node);
  };

  const clearPostCrosswalkNodes = (id: number) => {
    slotPostCrossNode[id] = -1;
    extraPostCrossNodes.delete(id);
  };

  const deactivateAgent = (agent: LifeAgent) => {
    const id = agent.id;
    agent.active = false;
    agent.fade = 0;
    agent.ending = false;
    agent.speed = 0;
    agent.targetSpeed = 0;
    agent.junction = -1;
    clearPostCrosswalkNodes(id);
    clearCommittedJunction(agent);
    if (dCount > 0) setPlannedLink(agent, slotDId[id]!, -1);
    else agent.plannedTargetEdge = -1;
    slotMode[id] = MODE_DORMANT;
    slotDormantTick[id] = tickCount;
    slotWaitTicks[id] = 0;
    slotYieldTicks[id] = 0;
    agent.waitTicks = 0;
    agent.blockedAltTargetEdge = -1;
  };

  const refreshPostCrosswalkOccupancy = (agent: LifeAgent) => {
    const id = agent.id;
    const postNode = slotPostCrossNode[id]!;
    const extra = extraPostCrossNodes.size > 0 ? extraPostCrossNodes.get(id) : undefined;
    if (postNode < 0 && !extra) return;
    if (!agent.active || !isWalkerKind(agent.kind)) {
      clearPostCrosswalkNodes(id);
      return;
    }
    if (postNode >= 0) {
      const livePostMask = walkerOnCarriagewayMask(agent, postNode);
      if (livePostMask !== 0) {
        activeCrosswalkAxisMask[postNode] = activeCrosswalkAxisMask[postNode]! | livePostMask;
      } else {
        slotPostCrossNode[id] = -1;
      }
    }
    if (extra) {
      let writeIdx = 0;
      for (let i = 0; i < extra.length; i++) {
        const node = extra[i]!;
        const livePostMask = walkerOnCarriagewayMask(agent, node);
        if (livePostMask !== 0) {
          activeCrosswalkAxisMask[node] = activeCrosswalkAxisMask[node]! | livePostMask;
          extra[writeIdx++] = node;
        }
      }
      extra.length = writeIdx;
      if (slotPostCrossNode[id]! < 0 && extra.length > 0) {
        slotPostCrossNode[id] = extra.pop()!;
      }
      if (extra.length === 0) extraPostCrossNodes.delete(id);
    }
  };

  interface ResolvedConnectorLanding {
    clampedLandedS: number;
    nextMode: number;
    heading: number;
    clampedAtSignalStop: boolean;
    landRoadY: number;
    landLayer: number;
  }

  const recordWalkerNodeSignalOccupancy = (
    agent: LifeAgent,
    node: number,
    x = agent.x,
    z = agent.z,
    heading = agent.rotation,
    roadY?: number,
    layer?: number,
    axisResolver?: RoadSignalAxisResolver,
    trackPostNode = true,
  ) => {
    if (node < 0 || !signalNode[node]) return;
    let resolvedRoadY = roadY;
    let resolvedLayer = layer;
    if (resolvedRoadY === undefined || resolvedLayer === undefined) {
      const deck = walkerDeckForAgent(agent);
      resolvedRoadY = deck.expectedRoadY;
      resolvedLayer = deck.expectedLayer;
    }
    const postMask = walkerPoseCarriagewayMask(
      agent.kind,
      x,
      z,
      heading,
      resolvedRoadY,
      resolvedLayer,
      node,
      axisResolver,
    );
    if (postMask !== 0) {
      if (trackPostNode) addPostCrosswalkNode(agent.id, node);
      activeCrosswalkAxisMask[node] = activeCrosswalkAxisMask[node]! | postMask;
    }
  };

  const resolveConnectorLandingPose = (
    agent: LifeAgent,
    nextLane: ReturnType<RoutingNetwork["forKind"]>["lanes"][number],
    toDId: number,
    minEntryS: number,
    landedS: number,
    initialHeading: number,
    landPose: LanePoseOut,
    signalPhase: ReturnType<typeof resolveTrafficSignalPhase> | null,
    prevTravel = 0,
    allowWalkerLandingPose?: (
      x: number,
      z: number,
      heading: number,
      roadY: number,
      layer: number,
    ) => boolean,
  ): ResolvedConnectorLanding | null => {
    const walker = isWalkerKind(agent.kind);
    let nextMode =
      nextLane.isPerimeterExit && landedS >= nextLane.exitS ? MODE_EXIT_FADE : MODE_LANE;
    const landEdgeIdx = toDId >> 1;
    const landRoadY = roadRenderYByEdge[landEdgeIdx] ?? 0.02;
    const landLayer = roadLayerByEdge[landEdgeIdx] ?? 0;
    let clampedLandedS =
      nextMode === MODE_EXIT_FADE &&
      isRaisedRoadDeck(landLayer, landRoadY) &&
      landedS > Math.max(minEntryS, nextLane.exitS)
        ? Math.max(minEntryS, nextLane.exitS)
        : landedS;
    let clampedAtSignalStop = false;
    if (!walker && nextMode === MODE_LANE && !nextLane.isPerimeterExit) {
      const kr = routing.forKind(agent.kind);
      const nextFromS = kr.transitions[toDId]?.[0]?.fromS ?? nextLane.stopLineS;
      const halfStopMargin = LIFE_DIMENSIONS[agent.kind].halfLength + 0.25;
      const nextStopS = Math.max(0.1, Math.min(nextLane.stopLineS, nextFromS) - halfStopMargin);
      const nextAx = signalAxis[toDId]!;
      const heldByDownstreamSignal =
        signalPhase !== null &&
        nextAx !== 0 &&
        ((signalNode[nextLane.toNode] === 1 &&
          (activeCrosswalkAxisMask[nextLane.toNode]! & (nextAx | 4)) !== 0) ||
          (nextAx === 1 ? signalPhase.ns : signalPhase.ew) !== "green");
      if (minEntryS > nextStopS + 1e-4 && heldByDownstreamSignal) {
        return null;
      }
      if (heldByDownstreamSignal && minEntryS <= nextStopS + 1e-4 && clampedLandedS > nextStopS) {
        clampedLandedS = nextStopS;
        clampedAtSignalStop = true;
      } else if (isControlledNode(nextLane.toNode)) {
        const nextCommitS = Math.max(0.1, nextFromS - halfStopMargin);
        if (minEntryS <= nextCommitS + 1e-4 && clampedLandedS > nextCommitS) {
          clampedLandedS = nextCommitS;
        }
      }
    }
    if (clampedLandedS !== landedS) {
      samplePieceChain(nextLane.pieces, clampedLandedS, landPose, discardChainMeta);
    }
    if (walker && clampedLandedS > minEntryS) {
      const surface = resolveAgentSurface(
        agent.kind,
        nextMode,
        toDId,
        clampedLandedS,
        landPose.x,
        landPose.z,
      );
      if (!canStepToHeight(agent, surface.agentY)) {
        clampedLandedS = minEntryS;
        nextMode =
          nextLane.isPerimeterExit && minEntryS >= nextLane.exitS ? MODE_EXIT_FADE : MODE_LANE;
        samplePieceChain(nextLane.pieces, minEntryS, landPose, discardChainMeta);
      }
    }
    let heading =
      clampedLandedS !== landedS
        ? stepHeading(agent.rotation, landPose.angle, walker)
        : initialHeading;
    if (
      walker &&
      allowWalkerLandingPose &&
      clampedLandedS > minEntryS + 1e-4 &&
      !allowWalkerLandingPose(landPose.x, landPose.z, heading, landRoadY, landLayer)
    ) {
      samplePieceChain(nextLane.pieces, minEntryS, elevStepPoseA, discardChainMeta);
      const entryHeading = stepHeading(agent.rotation, elevStepPoseA.angle, walker);
      if (
        allowWalkerLandingPose(elevStepPoseA.x, elevStepPoseA.z, entryHeading, landRoadY, landLayer)
      ) {
        clampedLandedS = minEntryS;
        nextMode =
          nextLane.isPerimeterExit && clampedLandedS >= nextLane.exitS ? MODE_EXIT_FADE : MODE_LANE;
        samplePieceChain(nextLane.pieces, clampedLandedS, landPose, discardChainMeta);
        heading = entryHeading;
        clampedAtSignalStop = true;
      }
    }
    if (
      isRaisedRoadDeck(landLayer, landRoadY) ||
      (walker && hasGroundLayerGrades(roadSurfaceIndex))
    ) {
      samplePieceChain(nextLane.pieces, minEntryS, elevStepPoseA, discardChainMeta);
      const entryX = elevStepPoseA.x;
      const entryZ = elevStepPoseA.z;
      const entryHeading = stepHeading(agent.rotation, elevStepPoseA.angle, walker);
      const landedSpan = Math.max(0, clampedLandedS - minEntryS);
      const intervalStartHeading =
        prevTravel + landedSpan > 1e-6
          ? wrapAngle(
              agent.rotation +
                wrapAngle(heading - agent.rotation) * (prevTravel / (prevTravel + landedSpan)),
            )
          : entryHeading;
      if (
        !isElevatedLaneIntervalSupported(
          agent.kind,
          nextLane,
          minEntryS,
          clampedLandedS,
          intervalStartHeading,
          heading,
          landRoadY,
          landLayer,
        )
      ) {
        if (
          clampedLandedS > minEntryS + 1e-4 &&
          isElevatedStepSupported(
            agent.kind,
            entryX,
            entryZ,
            entryHeading,
            entryX,
            entryZ,
            entryHeading,
            landRoadY,
            landLayer,
          )
        ) {
          clampedLandedS = minEntryS;
          nextMode =
            nextLane.isPerimeterExit && clampedLandedS >= nextLane.exitS
              ? MODE_EXIT_FADE
              : MODE_LANE;
          samplePieceChain(nextLane.pieces, clampedLandedS, landPose, discardChainMeta);
          heading = entryHeading;
        } else {
          return null;
        }
      }
    }
    return {
      clampedLandedS,
      nextMode,
      heading,
      clampedAtSignalStop,
      landRoadY,
      landLayer,
    };
  };

  const tryLandFromConnector = (
    agent: LifeAgent,
    crossedNode: number,
    nextLane: ReturnType<RoutingNetwork["forKind"]>["lanes"][number],
    toDId: number,
    landing: ResolvedConnectorLanding,
    landPose: LanePoseOut,
  ): boolean => {
    const walker = isWalkerKind(agent.kind);
    const { clampedLandedS, nextMode, heading, clampedAtSignalStop, landRoadY, landLayer } =
      landing;
    const surf = resolveAgentSurface(
      agent.kind,
      nextMode,
      toDId,
      clampedLandedS,
      landPose.x,
      landPose.z,
    );
    const surfDeckY = surf.deckY;
    const surfAgentY = surf.agentY;
    if (
      !canStepToHeight(agent, surfAgentY) ||
      !safeAt(
        landPose.x,
        landPose.z,
        heading,
        agent.kind,
        surfDeckY,
        walker ? surfAgentY : undefined,
      ) ||
      !roomAt(agent, agent.kind, landPose.x, landPose.z, heading, 0.12, false, surfAgentY)
    ) {
      return false;
    }
    const id = agent.id;
    const prevEdge = slotDId[id]! >> 1;
    const nextEdge = toDId >> 1;
    if (nextEdge !== prevEdge) {
      agent.transitions++;
      diagnostics.edgeTransitions!++;
    }
    clearCommittedJunction(agent);
    slotWaitTicks[id] = 0;
    if (nextMode === MODE_EXIT_FADE) {
      agent.ending = true;
      setPlannedLink(agent, toDId, -1);
    } else {
      setPlannedLink(agent, toDId, nextLane.isPerimeterExit ? -1 : chooseLinkIndex(agent, toDId));
    }
    commitAgentPose(
      agent,
      nextMode,
      toDId,
      clampedLandedS,
      landPose.x,
      landPose.z,
      heading,
      -1,
      -1,
      0,
      surfAgentY,
    );
    if (clampedAtSignalStop) {
      agent.speed = 0;
      agent.targetSpeed = 0;
    }
    if (walker) {
      refreshPostCrosswalkOccupancy(agent);
      recordWalkerNodeSignalOccupancy(
        agent,
        crossedNode,
        landPose.x,
        landPose.z,
        heading,
        landRoadY,
        landLayer,
      );
      if (nextLane.fromNode !== crossedNode) {
        recordWalkerNodeSignalOccupancy(
          agent,
          nextLane.fromNode,
          landPose.x,
          landPose.z,
          heading,
          landRoadY,
          landLayer,
          resolveOwnNodeSignalRoadAxis(nextLane.fromNode),
          true,
        );
      }
      if (nextLane.toNode !== crossedNode && nextLane.toNode !== nextLane.fromNode) {
        recordWalkerNodeSignalOccupancy(
          agent,
          nextLane.toNode,
          landPose.x,
          landPose.z,
          heading,
          landRoadY,
          landLayer,
          resolveOwnNodeSignalRoadAxis(nextLane.toNode),
          true,
        );
      }
    } else {
      clearPostCrosswalkNodes(id);
    }
    return true;
  };

  const spawnAtPortal = (agent: LifeAgent): boolean => {
    const kr = routing.forKind(agent.kind);
    const portals = kr.entryDIds;
    if (portals.length === 0) return false;

    const startIdx = Math.floor(random() * portals.length);
    for (let t = 0; t < portals.length; t++) {
      const dId = portals[(startIdx + t) % portals.length]!;
      if (!isWalkerLaneSupported(agent.kind, dId)) continue;
      const lane = kr.lanes[dId]!;
      const entryS = lane.portalEntryS;
      samplePieceChain(lane.pieces, entryS, pose, discardChainMeta);
      const surf = resolveAgentSurface(agent.kind, MODE_LANE, dId, entryS, pose.x, pose.z);
      if (
        !safeAt(
          pose.x,
          pose.z,
          pose.angle,
          agent.kind,
          surf.deckY,
          isWalkerKind(agent.kind) ? surf.agentY : undefined,
        )
      )
        continue;
      if (!roomAt(agent, agent.kind, pose.x, pose.z, pose.angle, 0.35, false, surf.agentY))
        continue;
      if (!includeEstimatedSidewalks && isWalkerKind(agent.kind)) {
        const spawnEdgeIdx = dId >> 1;
        const spawnRoadY = roadRenderYByEdge[spawnEdgeIdx] ?? 0.02;
        const spawnLayer = roadLayerByEdge[spawnEdgeIdx] ?? 0;
        if (
          !isElevatedStepSupported(
            agent.kind,
            pose.x,
            pose.z,
            pose.angle,
            pose.x,
            pose.z,
            pose.angle,
            spawnRoadY,
            spawnLayer,
          )
        ) {
          continue;
        }
      }

      agent.active = true;
      agent.fade = 0.05;
      agent.speed = 0;
      agent.targetSpeed = 0;
      agent.ending = false;
      slotRetire[agent.id] = 0;
      slotWaitTicks[agent.id] = 0;
      slotYieldTicks[agent.id] = 0;
      agent.waitTicks = 0;
      agent.blockedAltTargetEdge = -1;
      clearPostCrosswalkNodes(agent.id);
      clearCommittedJunction(agent);
      setPlannedLink(agent, dId, lane.isPerimeterExit ? -1 : chooseLinkIndex(agent, dId));
      commitAgentPose(
        agent,
        MODE_LANE,
        dId,
        entryS,
        pose.x,
        pose.z,
        pose.angle,
        -1,
        -1,
        0,
        surf.agentY,
      );
      insertAgentGrid(agent.id, pose.x, pose.z);
      return true;
    }
    return false;
  };

  const placeInitial = (agent: LifeAgent): boolean => {
    const kr = routing.forKind(agent.kind);
    const pool = kr.spawnableDIds;
    if (pool.length === 0) return false;
    const corePool = getCoreDirectedIds(agent.kind) ?? pool;
    const tries = Math.max(32, pool.length * 2);
    const coreBudget = Math.floor(tries * 0.85);

    for (let t = 0; t < tries; t++) {
      const useCore = corePool.length > 0 && t < coreBudget;
      const dId = useCore
        ? corePool[Math.floor(random() * corePool.length)]!
        : pool[Math.floor(random() * pool.length)]!;
      if (!isWalkerLaneSupported(agent.kind, dId)) continue;
      const lane = kr.lanes[dId]!;
      const dims = LIFE_DIMENSIONS[agent.kind];
      if (agent.kind === "vendor") {
        if (lane.pieces.length !== 1 || lane.length < 16) continue;
        const pedLane = routing.forKind("pedestrian").lanes[dId]!;
        if (
          Math.abs(pedLane.offset - lane.offset) <
          dims.halfWidth + LIFE_DIMENSIONS.pedestrian.halfWidth + 0.16
        ) {
          continue;
        }
      }
      const links = kr.transitions[dId]!;
      let minFromS = lane.length;
      for (const link of links) {
        if (link.fromS < minFromS) minFromS = link.fromS;
      }
      const minS = Math.max(0.2, lane.trimStart + dims.halfLength + 0.35);
      const maxS = Math.min(lane.exitS - 0.5, minFromS - dims.halfLength - 0.35);
      if (maxS <= minS) continue;
      const sMeters = minS + random() * (maxS - minS);
      samplePieceChain(lane.pieces, sMeters, pose, discardChainMeta);
      const surf = resolveAgentSurface(agent.kind, MODE_LANE, dId, sMeters, pose.x, pose.z);
      if (
        !safeAt(
          pose.x,
          pose.z,
          pose.angle,
          agent.kind,
          surf.deckY,
          isWalkerKind(agent.kind) ? surf.agentY : undefined,
        )
      )
        continue;
      if (!roomAt(agent, agent.kind, pose.x, pose.z, pose.angle, 0.12, false, surf.agentY))
        continue;
      if (!includeEstimatedSidewalks && isWalkerKind(agent.kind)) {
        const spawnEdgeIdx = dId >> 1;
        const spawnRoadY = roadRenderYByEdge[spawnEdgeIdx] ?? 0.02;
        const spawnLayer = roadLayerByEdge[spawnEdgeIdx] ?? 0;
        if (
          !isElevatedStepSupported(
            agent.kind,
            pose.x,
            pose.z,
            pose.angle,
            pose.x,
            pose.z,
            pose.angle,
            spawnRoadY,
            spawnLayer,
          )
        ) {
          continue;
        }
      }

      agent.active = true;
      agent.fade = 1;
      agent.speed = 0;
      agent.targetSpeed = 0;
      agent.ending = false;
      slotRetire[agent.id] = 0;
      slotWaitTicks[agent.id] = 0;
      slotYieldTicks[agent.id] = 0;
      agent.waitTicks = 0;
      agent.blockedAltTargetEdge = -1;
      clearPostCrosswalkNodes(agent.id);
      clearCommittedJunction(agent);
      setPlannedLink(
        agent,
        dId,
        agent.kind === "vendor" || lane.isPerimeterExit ? -1 : chooseLinkIndex(agent, dId),
      );
      commitAgentPose(
        agent,
        MODE_LANE,
        dId,
        sMeters,
        pose.x,
        pose.z,
        pose.angle,
        -1,
        -1,
        0,
        surf.agentY,
      );
      insertAgentGrid(agent.id, pose.x, pose.z);
      return true;
    }
    slotMode[agent.id] = MODE_DORMANT;
    slotDormantTick[agent.id] = tickCount;
    clearPostCrosswalkNodes(agent.id);
    clearCommittedJunction(agent);
    agent.plannedTargetEdge = -1;
    agent.waitTicks = 0;
    agent.blockedAltTargetEdge = -1;
    agent.active = false;
    agent.fade = 0;
    return false;
  };

  const populate = (tier: LifeTier) => {
    agents.length = 0;
    unplacedPedestrians.length = 0;
    gridHead.fill(-1);
    occupiedNeighbors.fill(0);
    gridNext.fill(-1);
    slotMode.fill(MODE_DORMANT);
    slotPlannedLink.fill(-1);
    slotConnId.fill(-1);
    slotConnNode.fill(-1);
    slotPostCrossNode.fill(-1);
    extraPostCrossNodes.clear();
    slotApproachSpeed.fill(0);
    slotCrossSpeed.fill(0);
    slotConnTouchedRoad.fill(0);
    slotConnOnRoad.fill(0);
    slotConnHeld.fill(0);
    slotConnHeldMask.fill(0);
    slotWaitTicks.fill(0);
    slotYieldTicks.fill(0);
    slotRetire.fill(0);
    slotDormantTick.fill(-1);
    populatedTier = tier;
    if (!graph.enabled || density === 0) return;

    let totalRoad = 0;
    for (const edge of graph.edges) totalRoad += edge.length;
    const rawTarget =
      pedestriansPer100m === null
        ? Math.round(totalRoad / 16)
        : Math.round((totalRoad / 100) * (BASE_NON_PEDESTRIAN_PER_100M + pedestriansPer100m));
    const count = Math.min(caps[tier], Math.max(8, rawTarget));
    for (let i = 0; i < count; i++) {
      let kind = roster[i % roster.length]!;
      if (tier === "low" && isAnimal(kind)) kind = hasPedestrians ? "pedestrian" : "bicycle";
      const agent: LifeAgent = {
        id: agents.length,
        kind,
        x: 0,
        z: 0,
        y: 0.036,
        rotation: 0,
        speed: 0,
        targetSpeed: 0,
        edge: 0,
        distance: 0,
        fade: 1,
        active: false,
        seed: Math.floor(random() * 0xffffffff),
        direction: 1,
        ending: false,
        transitions: 0,
        junction: -1,
        committedJunction: -1,
        committedConnectorLength: 0,
        committedConnectorCrosswalk: false,
        plannedTargetEdge: -1,
        waitTicks: 0,
        blockedAltTargetEdge: -1,
      };
      if (!placeInitial(agent)) {
        const canReturn =
          !includeEstimatedSidewalks &&
          (kind === "pedestrian" || routing.forKind(kind).spawnableDIds.length === 0);
        if (!canReturn || normalBundle.routing.forKind(kind).spawnableDIds.length === 0) {
          if (kind === "pedestrian") unplacedPedestrians.push(agent);
          continue;
        }
        deactivateAgent(agent);
      }
      slotRosterRank[agent.id] = agent.id;
      agents.push(agent);
    }
  };

  populate(initialTier);

  const schedule = (agent: LifeAgent, hour: number) =>
    agent.kind === "vendor"
      ? hour >= 6 && hour < 20
      : agent.kind === "chicken"
        ? hour >= 5 && hour < 18
        : !isAnimal(agent.kind) || (hour >= 5 && hour < 21);

  const isDownstreamSignalEntryClear = (
    kind: LifeKind,
    fromDId: number,
    link: TransitionLink,
  ): boolean => {
    const kr = routing.forKind(kind);
    const fromLane = kr.lanes[fromDId]!;
    const nextLane = kr.lanes[link.toDId]!;
    if (nextLane.isPerimeterExit || signalNode[nextLane.toNode] !== 1) {
      return true;
    }
    const nextFromS = kr.transitions[link.toDId]?.[0]?.fromS ?? nextLane.stopLineS;
    const nextStopS = Math.max(
      0.1,
      Math.min(nextLane.stopLineS, nextFromS) - LIFE_DIMENSIONS[kind].halfLength - 0.25,
    );
    if (link.entryS <= nextStopS + 1e-4) {
      return true;
    }
    const fromAx = signalAxis[fromDId]!;
    const nextAx = signalAxis[link.toDId]!;
    const oppositeSignalAxes =
      signalNode[fromLane.toNode] === 1 && fromAx !== 0 && nextAx !== 0 && fromAx !== nextAx;
    if (oppositeSignalAxes) {
      return false;
    }
    if (nextAx !== 0) {
      if ((activeCrosswalkAxisMask[nextLane.toNode]! & (nextAx | 4)) !== 0) return false;
      const nextPhase = resolveTrafficSignalPhase(clock);
      const nextAspect = nextAx === 1 ? nextPhase.ns : nextPhase.ew;
      const tInHalf = ((clock % 12) + 12) % 12;
      if (nextAspect !== "green" || tInHalf >= 8.0) return false;
    }
    return true;
  };

  const isNextMedianClear = (
    agentId: number,
    kind: LifeKind,
    walker: boolean,
    fromDId: number,
    link: TransitionLink,
  ): boolean => {
    if (walker) return true;
    const kr = routing.forKind(kind);
    const nextLane = kr.lanes[link.toDId]!;
    if (nextLane.isPerimeterExit || !isControlledNode(nextLane.toNode)) {
      return true;
    }
    if (!isDownstreamSignalEntryClear(kind, fromDId, link)) {
      return false;
    }
    const usable = nextLane.length - nextLane.trimStart - nextLane.trimEnd;
    if (usable < LIFE_DIMENSIONS[kind].length + 1.5) {
      for (let o = laneHead[link.toDId]!; o !== -1; o = laneNext[o]!) {
        if (o !== agentId && agents[o]!.active && !isWalkerKind(agents[o]!.kind)) return false;
      }
    }
    if (nextLane.length < Math.max(10.0, LIFE_DIMENSIONS[kind].length + 3.0)) {
      for (let o = connNodeHead[nextLane.toNode]!; o !== -1; o = connNodeNext[o]!) {
        if (
          o !== agentId &&
          agents[o]!.active &&
          slotConnHeld[o] === 0 &&
          !isWalkerKind(agents[o]!.kind)
        ) {
          return false;
        }
      }
    }
    return true;
  };

  const otherStartSeg = (o: number, otherConn: RoutingConnector, otherKind: LifeKind): number => {
    if (slotMode[o] !== MODE_CONN || otherConn.length <= 1e-4) return 0;
    const rearS = slotS[o]! - LIFE_DIMENSIONS[otherKind].halfLength - 0.5;
    if (rearS <= 0) return 0;
    const pos = (4 * rearS) / otherConn.length;
    return isWalkerKind(otherKind) ? Math.min(4, pos) : Math.min(3, Math.floor(pos));
  };

  const connectorSweepsAgent = (
    c: RoutingConnector,
    kind: LifeKind,
    target: LifeAgent,
    minGap = 0.2,
    minS = 0,
  ): boolean => {
    const dims = LIFE_DIMENSIONS[kind];
    const targetDims = LIFE_DIMENSIONS[target.kind];
    const extra = isWalkerKind(kind) ? SIDEWALK_RISE_METRES : 0.004;
    const minCandY =
      isWalkerKind(kind) && c.minY <= 0.5 ? Math.min(c.minY, WORLD_GROUND_SURFACE_Y) : c.minY;
    if (
      c.maxY + extra + dims.height <= target.y + 0.05 ||
      target.y + targetDims.height <= minCandY + 0.05
    ) {
      return false;
    }
    const reach = lifeRadius(kind) + lifeRadius(target.kind) + minGap;
    if (
      target.x < c.minX - reach ||
      target.x > c.maxX + reach ||
      target.z < c.minZ - reach ||
      target.z > c.maxZ + reach
    ) {
      return false;
    }
    const step = Math.min(0.25, Math.max(0.1, dims.halfLength * 0.5));
    const startS = Math.max(0, minS);
    if (startS > c.length) return false;
    for (let s = startS; ; s += step) {
      const ds = Math.min(s, c.length);
      samplePieceChain(c.pieces, ds, crossPose, discardChainMeta);
      const frac = c.length > 0 ? ds / c.length : 0;
      const candY = resolveSurfaceAtDeck(
        kind,
        c.fromEdgeId,
        c.toEdgeId,
        frac,
        crossPose.x,
        crossPose.z,
      ).agentY;
      if (
        candY + dims.height > target.y + 0.05 &&
        target.y + targetDims.height > candY + 0.05 &&
        !orientedBoxesSeparated(
          crossPose.x,
          crossPose.z,
          crossPose.angle,
          dims.halfLength,
          dims.halfWidth,
          target.x,
          target.z,
          target.rotation,
          targetDims.halfLength,
          targetDims.halfWidth,
          minGap,
        )
      ) {
        return true;
      }
      if (ds >= c.length) break;
    }
    return false;
  };

  const isCrossNodeClear = (agent: LifeAgent, node: number, link: TransitionLink): boolean => {
    const c = routing.connectors[link.connectorId]!;
    const gx0 = Math.floor((c.minX - 6.5) / AGENT_GRID_CELL) - 1;
    let gx1 = Math.floor((c.maxX + 6.5) / AGENT_GRID_CELL) + 1;
    const gz0 = Math.floor((c.minZ - 6.5) / AGENT_GRID_CELL) - 1;
    let gz1 = Math.floor((c.maxZ + 6.5) / AGENT_GRID_CELL) + 1;
    if (gx1 - gx0 > 31) gx1 = gx0 + 31;
    if (gz1 - gz0 > 31) gz1 = gz0 + 31;
    const selfDId = slotDId[agent.id]!;
    const selfLane = routing.forKind(agent.kind).lanes[selfDId]!;
    const nextLaneTo = routing.forKind(agent.kind).lanes[link.toDId]!.toNode;
    const p0 = c.pieces[0];
    const movesForward = !p0 || (c.endX - c.pts[0]!) * p0.t0x + (c.endZ - c.pts[1]!) * p0.t0z >= 0;
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let o = gridHead[agentGridBucket(gx, gz)]!; o !== -1; o = gridNext[o]!) {
          if (o === agent.id) continue;
          const other = agents[o]!;
          if (!other.active) continue;
          if (slotConnNode[o] === node) continue;
          const otherConnId = slotConnId[o]!;
          if (slotConnNode[o]! < 0 || otherConnId < 0) continue;
          if (slotConnHeld[o] === 1) {
            if (connectorSweepsAgent(c, agent.kind, other, 0.2)) return false;
            continue;
          }
          if (
            movesForward &&
            ((slotMode[o] === MODE_CONN && slotTargetDId[o] === selfDId) ||
              (slotConnNode[o] === selfLane.fromNode && nextLaneTo !== selfLane.fromNode))
          ) {
            continue;
          }
          const otherConn = routing.connectors[otherConnId]!;
          if (
            connectorsConflict(
              c,
              agent.kind,
              otherConn,
              other.kind,
              otherStartSeg(o, otherConn, other.kind),
            )
          ) {
            return false;
          }
        }
      }
    }
    return true;
  };

  const yieldsToReadyCrosswalk = (
    agent: LifeAgent,
    node: number,
    link: TransitionLink,
  ): boolean => {
    if (dirtyReadyWalkNodeCount === 0 || !signalNode[node] || readyWalkHead[node]! === -1) {
      return false;
    }
    const walker = isWalkerKind(agent.kind);
    const incoming = routing.connectors[link.connectorId]!;
    const wait = slotWaitTicks[agent.id]!;
    for (let w = readyWalkHead[node]!; w !== -1; w = readyWalkNext[w]!) {
      if (slotConnNode[w]! >= 0 && slotConnHeld[w] === 0) continue;
      const wConnId = readyWalkConn[w]!;
      if (wConnId < 0) continue;
      if (
        walker &&
        (slotConnHeld[w] !== 1 || slotConnNode[w] !== node || wConnId === link.connectorId)
      )
        continue;
      if (wait >= 150 && slotWaitTicks[w]! < 75 && readyWalkNarrow[w] === 0) continue;
      const wConn = routing.connectors[wConnId]!;
      const otherKind = agents[w]!.kind;
      const start = walker ? otherStartSeg(w, wConn, otherKind) : 0;
      if (connectorsConflict(incoming, agent.kind, wConn, otherKind, start)) {
        return true;
      }
    }
    return false;
  };

  const isExitLaneReservedByOther = (agent: LifeAgent, link: TransitionLink): boolean => {
    if (
      !hasExitLaneReservation ||
      isWalkerKind(agent.kind) ||
      link.toDId < 0 ||
      link.toDId >= dCount
    ) {
      return false;
    }
    const exitWaiterId = exitLaneBestWaiter[link.toDId]!;
    return exitWaiterId >= 0 && exitWaiterId !== agent.id;
  };

  const tryClaimExitLaneReservation = (
    id: number,
    kind: LifeKind,
    toDId: number,
    waitTicks: number,
  ): void => {
    if (toDId < 0 || toDId >= dCount) return;
    const targetLane = routing.forKind(kind).lanes[toDId]!;
    if (!targetLane.isPerimeterExit && targetLane.length < LIFE_DIMENSIONS[kind].length + 0.5) {
      return;
    }
    const prevExitBest = exitLaneBestWaiter[toDId]!;
    const prevExitTicks = exitLaneBestWaitTicks[toDId]!;
    if (
      prevExitBest < 0 ||
      waitTicks > prevExitTicks ||
      (waitTicks === prevExitTicks && id < prevExitBest)
    ) {
      if (exitLaneDirtyMark[toDId] === 0) {
        exitLaneDirtyMark[toDId] = 1;
        dirtyExitLanes[dirtyExitLaneCount++] = toDId;
      }
      exitLaneBestWaiter[toDId] = id;
      exitLaneBestWaitTicks[toDId] = waitTicks;
      hasExitLaneReservation = true;
    }
  };

  const yieldsToNodeWaiter = (agent: LifeAgent, node: number, link: TransitionLink): boolean => {
    if (isExitLaneReservedByOther(agent, link)) {
      return true;
    }
    if (!hasNodeBestWaiter) return false;
    const wId = nodeBestWaiter[node]!;
    if (wId < 0 || wId === agent.id) return false;
    const wConnId = nodeBestWaiterConn[node]!;
    if (wConnId < 0) return true;
    const waiter = agents[wId]!;
    return connectorsConflict(
      routing.connectors[link.connectorId]!,
      agent.kind,
      routing.connectors[wConnId]!,
      waiter.kind,
      0,
    );
  };

  const isWalkerConnectorInteriorClear = (
    agent: LifeAgent,
    conn: RoutingConnector,
    minS = 0,
  ): boolean => {
    if (conn.length <= 0.6) return true;
    const steps = Math.max(2, Math.ceil(conn.length / 0.6));
    for (let i = 1; i < steps; i++) {
      const sSample = (conn.length * i) / steps;
      if (minS > 0 && sSample <= minS + 0.2) continue;
      samplePieceChain(conn.pieces, sSample, crossPose, discardChainMeta);
      const frac = conn.length > 0 ? sSample / conn.length : 0;
      const candY = resolveSurfaceAtDeck(
        agent.kind,
        conn.fromEdgeId,
        conn.toEdgeId,
        frac,
        crossPose.x,
        crossPose.z,
      ).agentY;
      if (
        !roomAt(agent, agent.kind, crossPose.x, crossPose.z, crossPose.angle, 0.12, true, candY)
      ) {
        return false;
      }
    }
    return true;
  };

  const walkersFitExit = (lane: DirectedLane, kind: LifeKind, other: LifeKind) =>
    lane.isPerimeterExit ||
    !isControlledNode(lane.toNode) ||
    lane.length - lane.trimStart - lane.trimEnd >=
      LIFE_DIMENSIONS[kind].length + LIFE_DIMENSIONS[other].length + 1.0;

  const walkerConflictSegments = (
    conn: RoutingConnector,
    startS: number,
    otherConn: RoutingConnector,
    other: LifeAgent,
  ): number => {
    if (
      !isWalkerKind(other.kind) ||
      conn.length < 6 ||
      other.speed <= 0.25 ||
      slotWaitTicks[other.id] !== 0 ||
      Math.hypot(conn.endX - otherConn.endX, conn.endZ - otherConn.endZ) >= 0.75
    )
      return 4;
    const remaining =
      slotMode[other.id] === MODE_CONN
        ? Math.max(0, otherConn.length - slotS[other.id]!)
        : otherConn.length + 0.75;
    // The final quarter is shared only if the leading walker clears it before this walker reaches it.
    const timeToMerge = (conn.length * 0.75 - startS) / 1.75;
    return remaining / other.speed + 1.0 < timeToMerge ? 3 : 4;
  };

  const canEnterJunction = (agent: LifeAgent, node: number, link: TransitionLink): boolean => {
    const walker = isWalkerKind(agent.kind);
    if (walker && !includeEstimatedSidewalks && !isWalkerTransitionSupported(agent.kind, link)) {
      return false;
    }
    if (!walker && !isDownstreamSignalEntryClear(agent.kind, slotDId[agent.id]!, link)) {
      return false;
    }
    if (!isControlledNode(node)) return true;
    const c = routing.connectors[link.connectorId]!;
    const degNode = routing.physicalDeg[node]!;
    const dims = LIFE_DIMENSIONS[agent.kind];
    const targetLane = routing.forKind(agent.kind).lanes[link.toDId]!;
    const targetLaneUsable = targetLane.length - targetLane.trimStart - targetLane.trimEnd;

    for (let o = connNodeHead[node]!; o !== -1; o = connNodeNext[o]!) {
      if (o === agent.id || !agents[o]!.active) continue;
      if ((slotMode[o] !== MODE_CONN && slotMode[o] !== MODE_LANE) || slotConnNode[o] !== node) {
        continue;
      }
      const otherConnId = slotConnId[o]!;
      if (otherConnId < 0) continue;
      if (slotConnHeld[o] === 1 && otherConnId !== link.connectorId) {
        if (connectorSweepsAgent(c, agent.kind, agents[o]!, 0.2)) return false;
        continue;
      }
      if (degNode === 1) return false;
      const other = agents[o]!;
      const walkerTargetFitsPlatoon = walker && walkersFitExit(targetLane, agent.kind, other.kind);
      if (
        otherConnId === link.connectorId &&
        slotMode[o] === MODE_CONN &&
        isWalkerKind(other.kind) === walker &&
        other.speed > 0.25 &&
        slotWaitTicks[o]! === 0 &&
        slotS[o]! >= dims.halfLength + LIFE_DIMENSIONS[other.kind].halfLength + 1.2 &&
        (walker
          ? walkerTargetFitsPlatoon
          : targetLaneUsable >= dims.length + LIFE_DIMENSIONS[other.kind].length + 2.5)
      ) {
        continue;
      }
      const otherConn = routing.connectors[otherConnId]!;
      const maxSegA = walkerTargetFitsPlatoon ? walkerConflictSegments(c, 0, otherConn, other) : 4;
      if (
        connectorsConflict(
          c,
          agent.kind,
          otherConn,
          other.kind,
          otherStartSeg(o, otherConn, other.kind),
          maxSegA,
        )
      ) {
        return false;
      }
    }

    if (yieldsToReadyCrosswalk(agent, node, link)) return false;

    if (
      !roomAt(
        agent,
        agent.kind,
        c.endX,
        c.endZ,
        c.endAngle,
        walker ? 0.15 : 0.2,
        false,
        resolveAgentSurface(agent.kind, MODE_LANE, link.toDId, link.entryS, c.endX, c.endZ).agentY,
      )
    ) {
      return false;
    }
    if (walker && !isWalkerConnectorInteriorClear(agent, c)) {
      return false;
    }
    if (!isNextMedianClear(agent.id, agent.kind, walker, slotDId[agent.id]!, link)) {
      return false;
    }
    return isCrossNodeClear(agent, node, link);
  };

  const hasSameBandLeader = (
    agentId: number,
    agentKind: LifeKind,
    dId: number,
    s: number,
  ): boolean => {
    const walkerSelf = isWalkerKind(agentKind);
    for (let o = laneHead[dId]!; o !== -1; o = laneNext[o]!) {
      if (o === agentId) continue;
      const otherKind = agents[o]!.kind;
      if (otherKind === "vendor" || isWalkerKind(otherKind) !== walkerSelf) continue;
      if (snapS[o]! > s) return true;
    }
    return false;
  };

  const noteLaneWait = (
    agent: LifeAgent,
    curS: number,
    minBackS: number,
    skipWait: boolean,
    blockedBySpace: boolean,
  ) => {
    const id = agent.id;
    if (skipWait) return;
    const nextWait = Math.min(60000, slotWaitTicks[id]! + 1);
    slotWaitTicks[id] = nextWait;
    if (slotConnNode[id]! >= 0) {
      if (blockedBySpace && nextWait >= 30) {
        clearCommittedJunction(agent);
      }
      return;
    }
    if (nextWait < 45 || curS <= minBackS + 0.1) return;
    if (blockedBySpace) {
      slotYieldTicks[id] = 25;
      return;
    }
    const dims = LIFE_DIMENSIONS[agent.kind];
    const minForwardDot = -dims.halfLength;
    const hx = Math.cos(agent.rotation);
    const hz = Math.sin(agent.rotation);
    const cgx = Math.floor(agent.x / AGENT_GRID_CELL);
    const cgz = Math.floor(agent.z / AGENT_GRID_CELL);
    for (let dxCell = -1; dxCell <= 1; dxCell++) {
      for (let dzCell = -1; dzCell <= 1; dzCell++) {
        for (
          let o = gridHead[agentGridBucket(cgx + dxCell, cgz + dzCell)]!;
          o !== -1;
          o = gridNext[o]!
        ) {
          if (o === id || !agents[o]!.active || slotMode[o] !== MODE_CONN) continue;
          if (slotWaitTicks[o]! < 25) continue;
          const other = agents[o]!;
          const otherDims = LIFE_DIMENSIONS[other.kind];
          if (
            agent.y + dims.height <= other.y + 0.05 ||
            other.y + otherDims.height <= agent.y + 0.05
          ) {
            continue;
          }
          const dx = other.x - agent.x;
          const dz = other.z - agent.z;
          if (dx * dx + dz * dz <= 25 && dx * hx + dz * hz >= minForwardDot) {
            slotYieldTicks[id] = 25;
            return;
          }
        }
      }
    }
  };

  const step = (dt: number, settings: LifeSettings) => {
    tickCount++;
    const hour = Number.isFinite(settings.hour) ? clamp(settings.hour!, 0, 24) : 12;
    const timeDensity =
      hour < 5 || hour >= 23
        ? 0.35
        : coreRadius !== null
          ? hour >= 6 && hour < 22
            ? 1
            : 0.75
          : (hour >= 6 && hour < 9) || (hour >= 16 && hour < 19)
            ? 1
            : 0.75;
    const wet = settings.weather === "rain" || settings.weather === "storm";
    const floodScale = clamp(1 - (settings.floodLevel ?? 0) * 0.55, 0.2, 1);
    const walkerLaneCruise = 1.15 * (wet ? 0.78 : 1) * floodScale;
    const briskCrossSpeedFor = (conn: RoutingConnector): number =>
      computeBriskCrossSpeed(conn.minVCap, walkerLaneCruise, wet, floodScale);
    const desired = Math.ceil(agents.length * density * timeDensity * (wet ? 0.85 : 1));
    const signalPhase =
      profile?.signalIntersection !== undefined ? resolveTrafficSignalPhase(clock) : null;
    const crosswalkAdmissionCutoff = (
      curS: number,
      stopS: number,
      activeLink: TransitionLink,
      speed: number,
      cw: { mask: number; clearDistance: number },
      dryFallback = false,
    ): number => {
      const conn = routing.connectors[activeLink.connectorId];
      if (!conn) return -1;
      const laneGap = Math.max(0, activeLink.fromS - Math.max(curS, stopS - 3.0));
      const effCruise = dryFallback ? Math.max(walkerLaneCruise, 1.15) : walkerLaneCruise;
      const effWet = dryFallback ? false : wet;
      const effFloodScale = dryFallback ? 1 : floodScale;
      return computeCrosswalkAdmissionCutoff(
        cw.clearDistance,
        conn.minVCap,
        laneGap,
        speed,
        effCruise,
        effWet,
        effFloodScale,
      );
    };
    const isInfeasibleSignalCrosswalk = (
      kind: LifeKind,
      stopS: number,
      laneToNode: number,
      activeLink: TransitionLink | null,
      walker: boolean,
    ): boolean => {
      if (!signalPhase || !walker || !signalNode[laneToNode] || !activeLink) return false;
      const cw = crosswalkProfile(kind, activeLink.connectorId, laneToNode);
      const nextLane = routing.forKind(kind).lanes[activeLink.toDId];
      const conn = routing.connectors[activeLink.connectorId];
      const landingSignal =
        nextLane && conn
          ? evaluateWalkerConnectorLandingSignal(
              kind,
              laneToNode,
              conn.pieces,
              conn.length,
              nextLane.edgeId,
              nextLane.fromNode,
              nextLane.toNode,
              nextLane.pieces,
              activeLink.entryS,
            )
          : { toNodeLandingMask: 0, unprotectableEndpoint: false };
      if (landingSignal.unprotectableEndpoint) return true;
      const combinedMask = cw.mask | landingSignal.toNodeLandingMask;
      if (combinedMask === 0) return false;
      if (isUnprotectableTwoPhaseCrosswalk(combinedMask)) return true;
      const effectiveProfile =
        conn && landingSignal.toNodeLandingMask !== 0
          ? {
              mask: combinedMask,
              clearDistance: Math.max(
                cw.clearDistance,
                conn.length + LIFE_DIMENSIONS[kind].halfLength,
              ),
            }
          : cw;
      return (
        crosswalkAdmissionCutoff(stopS, stopS, activeLink, 0, effectiveProfile) <=
        MIN_VIABLE_CROSSWALK_WINDOW_S
      );
    };
    const needsDryCrosswalkFallback = (
      kind: LifeKind,
      lane: { stopLineS: number; toNode: number },
      list: readonly TransitionLink[],
      walker: boolean,
      halfLength: number,
    ): boolean => {
      if (
        !signalPhase ||
        !walker ||
        !signalNode[lane.toNode] ||
        (!wet && floodScale >= 1) ||
        list.length === 0
      ) {
        return false;
      }
      let hasDryViable = false;
      for (let i = 0; i < list.length; i++) {
        const candLink = list[i]!;
        if (!includeEstimatedSidewalks && !isWalkerTransitionSupported(kind, candLink)) {
          continue;
        }
        const candStopS = Math.max(
          0.1,
          Math.min(lane.stopLineS, candLink.fromS) - halfLength - 0.25,
        );
        if (!isInfeasibleSignalCrosswalk(kind, candStopS, lane.toNode, candLink, walker)) {
          return false;
        }
        const cw = crosswalkProfile(kind, candLink.connectorId, lane.toNode);
        if (
          cw.mask !== 0 &&
          !isUnprotectableTwoPhaseCrosswalk(cw.mask) &&
          crosswalkAdmissionCutoff(candStopS, candStopS, candLink, 0, cw, true) >
            MIN_VIABLE_CROSSWALK_WINDOW_S
        ) {
          hasDryViable = true;
        }
      }
      return hasDryViable;
    };
    const lockCrosswalkPace = (
      id: number,
      kind: LifeKind,
      toNode: number,
      link: TransitionLink,
      walker: boolean,
      dryFallback: boolean,
    ) => {
      if (!walker || !signalNode[toNode] || !isCrosswalkConnector(kind, link.connectorId, toNode)) {
        slotApproachSpeed[id] = 0;
        slotCrossSpeed[id] = 0;
        return;
      }
      const conn = routing.connectors[link.connectorId]!;
      slotApproachSpeed[id] = dryFallback ? Math.max(walkerLaneCruise, 1.15) : walkerLaneCruise;
      slotCrossSpeed[id] = dryFallback
        ? computeBriskCrossSpeed(conn.minVCap, 1.15, false, 1)
        : briskCrossSpeedFor(conn);
    };
    const isHeldBySignal = (
      kind: LifeKind,
      dId: number,
      curS: number,
      stopS: number,
      laneToNode: number,
      activeLink: TransitionLink | null,
      walker: boolean,
      speed: number,
      dryFallback = false,
    ): boolean => {
      if (!signalPhase) return false;
      if (!walker) {
        const ax = signalAxis[dId]!;
        if (ax === 0) return false;
        if (signalNode[laneToNode] && (activeCrosswalkAxisMask[laneToNode]! & (ax | 4)) !== 0) {
          return true;
        }
        const aspect = ax === 1 ? signalPhase.ns : signalPhase.ew;
        return aspect === "red" || (aspect === "yellow" && (stopS - curS > 3.0 || speed < 1.5));
      }
      if (!signalNode[laneToNode] || !activeLink) {
        return false;
      }
      const cw = crosswalkProfile(kind, activeLink.connectorId, laneToNode);
      if (cw.mask === 0) return false;
      const tInHalf = ((clock % 12) + 12) % 12;
      if (isUnprotectableTwoPhaseCrosswalk(cw.mask)) {
        return signalPhase.ns !== "red" || signalPhase.ew !== "red" || tInHalf >= 8.0;
      }
      const walkAspect = (cw.mask & 1) !== 0 ? signalPhase.ew : signalPhase.ns;
      if (walkAspect !== "green") return true;
      return tInHalf >= crosswalkAdmissionCutoff(curS, stopS, activeLink, speed, cw, dryFallback);
    };
    const isConnCrosswalkWindowOpen = (
      id: number,
      cNode: number,
      cId: number,
      curS: number,
      speed: number,
      cw: { mask: number; clearDistance: number },
      axisMask: number = cw.mask,
      minClearS = 0,
    ): boolean => {
      if (!signalPhase || !signalNode[cNode] || axisMask === 0) return true;
      if (isUnprotectableTwoPhaseCrosswalk(axisMask)) return false;
      const conn = routing.connectors[cId];
      if (!conn) return false;
      const tInHalf = ((clock % 12) + 12) % 12;
      const walkAspect = (axisMask & 1) !== 0 ? signalPhase.ew : signalPhase.ns;
      if (walkAspect !== "green") return false;
      const effCross = Math.max(briskCrossSpeedFor(conn), slotCrossSpeed[id]!);
      const remClear = Math.max(0, Math.max(cw.clearDistance, minClearS) - curS);
      const cutoff = computeCrosswalkCutoffForSpeeds(remClear, 0, speed, effCross, effCross);
      return tInHalf < cutoff;
    };
    const isWalkerSignalAxisStepAllowed = (
      agent: LifeAgent,
      node: number,
      candX: number,
      candZ: number,
      candHeading: number,
      expectedRoadY: number,
      expectedLayer: number,
      axisResolver?: RoadSignalAxisResolver,
      alreadyCrossedSignalAxisMask = 0,
    ): boolean => {
      if (!signalPhase || node < 0 || !signalNode[node]) return true;
      let curMask: number;
      if (axisResolver) {
        const curDeck = walkerDeckForAgent(agent);
        curMask = walkerPoseCarriagewayMask(
          agent.kind,
          agent.x,
          agent.z,
          agent.rotation,
          curDeck.expectedRoadY,
          curDeck.expectedLayer,
          node,
          axisResolver,
        );
      } else {
        curMask = walkerOnCarriagewayMask(agent, node);
      }
      const nextMask = walkerPoseCarriagewayMask(
        agent.kind,
        candX,
        candZ,
        candHeading,
        expectedRoadY,
        expectedLayer,
        node,
        axisResolver,
      );
      const addedMask = nextMask & ~curMask;
      if (addedMask === 0) return true;
      if (isUnprotectableTwoPhaseCrosswalk(addedMask)) return false;
      const walkAspect = (addedMask & 1) !== 0 ? signalPhase.ew : signalPhase.ns;
      if (walkAspect !== "green") return false;
      if ((alreadyCrossedSignalAxisMask & addedMask) === addedMask) return true;
      const tInHalf = ((clock % 12) + 12) % 12;
      const effCross = Math.max(walkerLaneCruise, 1.75 * (wet ? 0.85 : 1) * floodScale);
      const cutoff = computeCrosswalkCutoffForSpeeds(
        LIFE_DIMENSIONS[agent.kind].length + 0.5,
        0,
        agent.speed,
        effCross,
        effCross,
      );
      return tInHalf < cutoff;
    };
    const areWalkerLaneSignalEndpointsAllowed = (
      agent: LifeAgent,
      fromNode: number,
      toNode: number,
      candX: number,
      candZ: number,
      candHeading: number,
      expectedRoadY: number,
      expectedLayer: number,
      excludeNode = -1,
      ownNodeExcludeEdgeId?: number,
      alreadyCrossedSignalAxisMask = 0,
    ): boolean => {
      const resolverFor = (node: number) =>
        ownNodeExcludeEdgeId === undefined
          ? undefined
          : resolveOwnNodeSignalRoadAxis(node, ownNodeExcludeEdgeId);
      return (
        (fromNode < 0 ||
          fromNode === excludeNode ||
          !signalNode[fromNode] ||
          isWalkerSignalAxisStepAllowed(
            agent,
            fromNode,
            candX,
            candZ,
            candHeading,
            expectedRoadY,
            expectedLayer,
            resolverFor(fromNode),
            alreadyCrossedSignalAxisMask,
          )) &&
        (toNode < 0 ||
          toNode === excludeNode ||
          toNode === fromNode ||
          !signalNode[toNode] ||
          isWalkerSignalAxisStepAllowed(
            agent,
            toNode,
            candX,
            candZ,
            candHeading,
            expectedRoadY,
            expectedLayer,
            resolverFor(toNode),
            alreadyCrossedSignalAxisMask,
          ))
      );
    };
    const recordWalkerLaneSignalOccupancy = (
      agent: LifeAgent,
      fromNode: number,
      toNode: number,
      excludeNode = -1,
      ownNodeExcludeEdgeId?: number,
      trackPostNode = true,
    ) => {
      const resolverFor = (node: number) =>
        ownNodeExcludeEdgeId === undefined
          ? undefined
          : resolveOwnNodeSignalRoadAxis(node, ownNodeExcludeEdgeId);
      if (fromNode !== excludeNode) {
        recordWalkerNodeSignalOccupancy(
          agent,
          fromNode,
          agent.x,
          agent.z,
          agent.rotation,
          undefined,
          undefined,
          resolverFor(fromNode),
          trackPostNode,
        );
      }
      if (toNode !== excludeNode && toNode !== fromNode) {
        recordWalkerNodeSignalOccupancy(
          agent,
          toNode,
          agent.x,
          agent.z,
          agent.rotation,
          undefined,
          undefined,
          resolverFor(toNode),
          trackPostNode,
        );
      }
    };
    const hasUnprotectableEndpointSignalMask = (
      agent: LifeAgent,
      fromNode: number,
      toNode: number,
      candX: number,
      candZ: number,
      candHeading: number,
      expectedRoadY: number,
      expectedLayer: number,
      excludeNode = -1,
      ownNodeExcludeEdgeId?: number,
    ): boolean => {
      if (!signalPhase) return false;
      for (const epNode of [fromNode, toNode]) {
        if (epNode < 0 || epNode === excludeNode || !signalNode[epNode]) continue;
        const resolver = resolveOwnNodeSignalRoadAxis(epNode, ownNodeExcludeEdgeId);
        const curDeck = walkerDeckForAgent(agent);
        const curMask = walkerPoseCarriagewayMask(
          agent.kind,
          agent.x,
          agent.z,
          agent.rotation,
          curDeck.expectedRoadY,
          curDeck.expectedLayer,
          epNode,
          resolver,
        );
        const nextMask = walkerPoseCarriagewayMask(
          agent.kind,
          candX,
          candZ,
          candHeading,
          expectedRoadY,
          expectedLayer,
          epNode,
          resolver,
        );
        if (isUnprotectableTwoPhaseCrosswalk(nextMask & ~curMask)) return true;
      }
      return false;
    };
    const evaluateWalkerConnExitSignal = (
      agent: LifeAgent,
      cNode: number,
      cId: number,
      curS: number,
      curRoadMask: number,
      cw: { mask: number; clearDistance: number; lastBoxHitS: number },
      connLength: number,
      nextLane: ReturnType<RoutingNetwork["forKind"]>["lanes"][number],
      candX: number,
      candZ: number,
      candHeading: number,
      candRoadY: number,
      candLayer: number,
      alreadyCrossedConnAxis: number,
    ) => {
      const dims = LIFE_DIMENSIONS[agent.kind];
      let addedMask = 0;
      let entryMask = 0;
      let cNodeOpen = true;
      let cNodeUnprotectable = false;
      if (cNode >= 0 && signalPhase && signalNode[cNode]) {
        const nextMask = walkerPoseCarriagewayMask(
          agent.kind,
          candX,
          candZ,
          candHeading,
          candRoadY,
          candLayer,
          cNode,
        );
        addedMask = nextMask & ~curRoadMask;
        if (addedMask !== 0) {
          entryMask = curRoadMask === 0 ? addedMask | cw.mask : addedMask;
          cNodeUnprotectable = isUnprotectableTwoPhaseCrosswalk(entryMask);
          cNodeOpen = isConnCrosswalkWindowOpen(
            agent.id,
            cNode,
            cId,
            curS,
            agent.speed,
            cw,
            entryMask,
            connLength + dims.halfLength,
          );
        }
      }
      const endpointsAllowed =
        !signalPhase ||
        areWalkerLaneSignalEndpointsAllowed(
          agent,
          nextLane.fromNode,
          nextLane.toNode,
          candX,
          candZ,
          candHeading,
          candRoadY,
          candLayer,
          cNode,
          -1,
          alreadyCrossedConnAxis,
        );
      return { addedMask, entryMask, cNodeOpen, cNodeUnprotectable, endpointsAllowed };
    };
    const tryRotateWalkerInPlace = (
      agent: LifeAgent,
      nextHeading: number,
      cNode: number,
      curRoadMask: number,
      nextLane: ReturnType<RoutingNetwork["forKind"]>["lanes"][number],
      ownNodeExcludeEdgeId: number,
    ): boolean => {
      const id = agent.id;
      const curDeck = walkerDeckForAgent(agent, rotateDeckOut);
      const curSurf = resolveAgentSurface(
        agent.kind,
        MODE_CONN,
        slotDId[id]!,
        slotS[id]!,
        agent.x,
        agent.z,
        slotConnId[id]!,
        slotTargetDId[id]!,
      );
      if (
        !safeAt(agent.x, agent.z, nextHeading, agent.kind, curSurf.deckY, curSurf.agentY) ||
        !roomAt(agent, agent.kind, agent.x, agent.z, nextHeading, 0.12, false, curSurf.agentY) ||
        !isElevatedStepSupported(
          agent.kind,
          agent.x,
          agent.z,
          agent.rotation,
          agent.x,
          agent.z,
          nextHeading,
          curDeck.expectedRoadY,
          curDeck.expectedLayer,
          true,
        )
      ) {
        return false;
      }
      if (signalPhase) {
        if (cNode >= 0 && signalNode[cNode]) {
          const rotatedMask = walkerPoseCarriagewayMask(
            agent.kind,
            agent.x,
            agent.z,
            nextHeading,
            curDeck.expectedRoadY,
            curDeck.expectedLayer,
            cNode,
          );
          if ((rotatedMask & ~curRoadMask) !== 0) return false;
        }
        const alreadyCrossed = cNode >= 0 && signalNode[cNode] ? curRoadMask : 0;
        if (
          !areWalkerLaneSignalEndpointsAllowed(
            agent,
            nextLane.fromNode,
            nextLane.toNode,
            agent.x,
            agent.z,
            nextHeading,
            curDeck.expectedRoadY,
            curDeck.expectedLayer,
            cNode,
            ownNodeExcludeEdgeId,
            alreadyCrossed,
          )
        ) {
          return false;
        }
      }
      agent.rotation = nextHeading;
      agent.targetSpeed = 0;
      agent.speed = 0;
      slotWaitTicks[id] = 0;
      return true;
    };
    const reroutePose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    const rerouteWalkerFromUnsafeConn = (
      agent: LifeAgent,
      kr: ReturnType<RoutingNetwork["forKind"]>,
      fromDId: number,
      cNode: number,
      cId: number,
      targetDId: number,
      curS: number,
      curRoadMask: number,
    ): boolean => {
      const candidates: Array<{ candDId: number; candS: number }> = [];
      for (const link of kr.transitions[fromDId] ?? []) {
        if (link.connectorId !== cId && link.toDId !== targetDId) {
          candidates.push({ candDId: link.toDId, candS: link.entryS });
        }
      }
      if (curS <= LANE_STEP_CAP_METRES && dCount > 0) {
        const revDId = fromDId ^ 1;
        if (revDId !== targetDId && revDId >= 0 && revDId < kr.lanes.length) {
          const revLane = kr.lanes[revDId]!;
          candidates.push({ candDId: revDId, candS: Math.max(0, revLane.trimStart) });
        }
      }
      const curDeck = walkerDeckForAgent(agent, rerouteDeckOut);
      const curSurf = resolveAgentSurface(
        agent.kind,
        MODE_CONN,
        fromDId,
        curS,
        agent.x,
        agent.z,
        cId,
        targetDId,
        rerouteCurSurfaceOut,
      );
      const curAgentY = agent.y;
      for (const { candDId, candS } of candidates) {
        if (!kr.suitableDir[candDId]) continue;
        if (!includeEstimatedSidewalks && !isWalkerLaneSupported(agent.kind, candDId)) continue;
        const candLane = kr.lanes[candDId];
        if (!candLane) continue;
        samplePieceChain(candLane.pieces, candS, reroutePose, discardChainMeta);
        const dist = Math.hypot(reroutePose.x - agent.x, reroutePose.z - agent.z);
        if (dist > LANE_STEP_CAP_METRES) continue;
        const recoveryHeading = stepHeading(agent.rotation, reroutePose.angle, true);
        const altLanding = resolveConnectorLandingPose(
          agent,
          candLane,
          candDId,
          candS,
          candS,
          recoveryHeading,
          reroutePose,
          signalPhase,
          0,
        );
        if (!altLanding) continue;
        if (
          (isRaisedRoadDeck(curDeck.expectedLayer, curDeck.expectedRoadY) ||
            isRaisedRoadDeck(altLanding.landLayer, altLanding.landRoadY) ||
            hasGroundLayerGrades(roadSurfaceIndex)) &&
          !isElevatedStepSupported(
            agent.kind,
            agent.x,
            agent.z,
            agent.rotation,
            reroutePose.x,
            reroutePose.z,
            altLanding.heading,
            altLanding.landRoadY,
            altLanding.landLayer,
            false,
          )
        ) {
          continue;
        }
        const sig = evaluateWalkerConnExitSignal(
          agent,
          cNode,
          cId,
          curS,
          curRoadMask,
          { mask: 0, clearDistance: 0, lastBoxHitS: 0 },
          0,
          candLane,
          reroutePose.x,
          reroutePose.z,
          altLanding.heading,
          altLanding.landRoadY,
          altLanding.landLayer,
          cNode >= 0 && signalNode[cNode] ? curRoadMask : 0,
        );
        if (
          sig.addedMask !== 0 ||
          !sig.cNodeOpen ||
          sig.cNodeUnprotectable ||
          !sig.endpointsAllowed ||
          hasUnprotectableEndpointSignalMask(
            agent,
            candLane.fromNode,
            candLane.toNode,
            reroutePose.x,
            reroutePose.z,
            altLanding.heading,
            altLanding.landRoadY,
            altLanding.landLayer,
            cNode,
          )
        ) {
          continue;
        }
        const landSurf = resolveAgentSurface(
          agent.kind,
          altLanding.nextMode,
          candDId,
          altLanding.clampedLandedS,
          reroutePose.x,
          reroutePose.z,
          -1,
          -1,
          rerouteLandSurfaceOut,
        );
        const steps = Math.max(2, Math.ceil(dist / 0.05));
        let pathOk = true;
        for (let k = 1; k < steps; k++) {
          const frac = k / steps;
          const sx = agent.x + (reroutePose.x - agent.x) * frac;
          const sz = agent.z + (reroutePose.z - agent.z) * frac;
          const sHeading = wrapAngle(
            agent.rotation + wrapAngle(altLanding.heading - agent.rotation) * frac,
          );
          const sSafeDeckY = curSurf.deckY + (landSurf.deckY - curSurf.deckY) * frac;
          const sSignalRoadY =
            curDeck.expectedRoadY + (altLanding.landRoadY - curDeck.expectedRoadY) * frac;
          const sAgentY = curAgentY + (landSurf.agentY - curAgentY) * frac;
          if (
            !safeAt(sx, sz, sHeading, agent.kind, sSafeDeckY, sAgentY) ||
            !roomAt(agent, agent.kind, sx, sz, sHeading, 0.12, false, sAgentY)
          ) {
            pathOk = false;
            break;
          }
          const stepSig = evaluateWalkerConnExitSignal(
            agent,
            cNode,
            cId,
            curS,
            curRoadMask,
            { mask: 0, clearDistance: 0, lastBoxHitS: 0 },
            0,
            candLane,
            sx,
            sz,
            sHeading,
            sSignalRoadY,
            altLanding.landLayer,
            cNode >= 0 && signalNode[cNode] ? curRoadMask : 0,
          );
          if (
            stepSig.addedMask !== 0 ||
            !stepSig.cNodeOpen ||
            stepSig.cNodeUnprotectable ||
            !stepSig.endpointsAllowed ||
            hasUnprotectableEndpointSignalMask(
              agent,
              candLane.fromNode,
              candLane.toNode,
              sx,
              sz,
              sHeading,
              sSignalRoadY,
              altLanding.landLayer,
              cNode,
            )
          ) {
            pathOk = false;
            break;
          }
        }
        if (!pathOk) continue;
        if (tryLandFromConnector(agent, cNode, candLane, candDId, altLanding, reroutePose)) {
          return true;
        }
      }
      return false;
    };
    const holdWalkerInUnsafeConn = (
      agent: LifeAgent,
      cNode: number,
      liveRoadMask: number,
      fromLane: ReturnType<RoutingNetwork["forKind"]>["lanes"][number],
      nextLane: ReturnType<RoutingNetwork["forKind"]>["lanes"][number],
      holdMask: number | null,
    ) => {
      const id = agent.id;
      if (holdMask !== null && cNode >= 0 && signalNode[cNode]) {
        slotConnHeld[id] = 1;
        slotConnHeldMask[id] = holdMask;
      }
      agent.targetSpeed = 0;
      agent.speed = 0;
      slotWaitTicks[id] = 0;
      if (cNode >= 0 && signalNode[cNode] && liveRoadMask !== 0) {
        activeCrosswalkAxisMask[cNode] = activeCrosswalkAxisMask[cNode]! | liveRoadMask;
      }
      if (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id)) {
        refreshPostCrosswalkOccupancy(agent);
      }
      if (fromLane.fromNode !== cNode) {
        recordWalkerNodeSignalOccupancy(
          agent,
          fromLane.fromNode,
          agent.x,
          agent.z,
          agent.rotation,
          undefined,
          undefined,
          resolveOwnNodeSignalRoadAxis(fromLane.fromNode, fromLane.edgeId),
          false,
        );
      }
      recordWalkerLaneSignalOccupancy(
        agent,
        nextLane.fromNode,
        nextLane.toNode,
        cNode,
        nextLane.edgeId,
        false,
      );
    };
    const canResumeHeldWalkerConn = (
      agent: LifeAgent,
      cNode: number,
      cId: number,
      targetDId: number,
      targetS: number,
    ): boolean => {
      const conn = routing.connectors[cId];
      if (!conn) return false;
      if (isControlledNode(cNode)) {
        const exitLane = routing.forKind(agent.kind).lanes[targetDId]!;
        for (let o = connNodeHead[cNode]!; o !== -1; o = connNodeNext[o]!) {
          if (o === agent.id || !agents[o]!.active) continue;
          if (
            (slotMode[o] !== MODE_CONN && slotMode[o] !== MODE_LANE) ||
            slotConnNode[o] !== cNode
          ) {
            continue;
          }
          const otherConnId = slotConnId[o]!;
          if (otherConnId < 0 || otherConnId === cId) continue;
          const other = agents[o]!;
          if (slotConnHeld[o] === 1) {
            if (connectorSweepsAgent(conn, agent.kind, other, 0.2, slotS[agent.id]! + 0.1)) {
              return false;
            }
            continue;
          }
          const otherConn = routing.connectors[otherConnId]!;
          if (
            connectorsConflict(
              conn,
              agent.kind,
              otherConn,
              other.kind,
              otherStartSeg(o, otherConn, other.kind),
              walkersFitExit(exitLane, agent.kind, other.kind)
                ? walkerConflictSegments(conn, slotS[agent.id]!, otherConn, other)
                : 4,
            )
          ) {
            return false;
          }
        }
      }
      return (
        roomAt(
          agent,
          agent.kind,
          conn.endX,
          conn.endZ,
          conn.endAngle,
          0.15,
          true,
          resolveAgentSurface(agent.kind, MODE_LANE, targetDId, targetS, conn.endX, conn.endZ)
            .agentY,
        ) &&
        isWalkerConnectorInteriorClear(agent, conn, slotS[agent.id]!) &&
        isCrossNodeClear(agent, cNode, {
          fromDId: slotDId[agent.id]!,
          connectorId: cId,
          toDId: targetDId,
          fromS: 0,
          entryS: targetS,
          rankDelta: 0,
          score: 0,
          sameRoad: false,
          dotHeading: 1,
        })
      );
    };

    for (let i = 0; i < dirtyLaneCount; i++) {
      laneHead[dirtyLanes[i]!] = -1;
    }
    dirtyLaneCount = 0;
    gridHead.fill(-1);
    occupiedNeighbors.fill(0);
    for (let i = 0; i < dirtyConnNodeCount; i++) {
      connNodeHead[dirtyConnNodes[i]!] = -1;
    }
    dirtyConnNodeCount = 0;
    activeCrosswalkAxisMask.fill(0);
    for (let i = 0; i < dirtyReadyWalkNodeCount; i++) {
      readyWalkHead[dirtyReadyWalkNodes[i]!] = -1;
    }
    dirtyReadyWalkNodeCount = 0;
    for (let i = 0; i < dirtyNodeWaiterCount; i++) {
      const n = dirtyNodeWaiters[i]!;
      nodeBestWaiter[n] = -1;
      nodeBestWaitTicks[n] = 0;
      nodeBestWaiterConn[n] = -1;
    }
    dirtyNodeWaiterCount = 0;
    hasNodeBestWaiter = false;
    for (let i = 0; i < dirtyExitLaneCount; i++) {
      const d = dirtyExitLanes[i]!;
      exitLaneBestWaiter[d] = -1;
      exitLaneBestWaitTicks[d] = 0;
      exitLaneDirtyMark[d] = 0;
    }
    dirtyExitLaneCount = 0;
    hasExitLaneReservation = false;

    const agentCount = agents.length;
    let signalWalkerCount = 0;
    let longWaiterCandidateCount = 0;
    for (let ai = 0; ai < agentCount; ai++) {
      const agent = agents[ai]!;
      const id = agent.id;
      snapDId[id] = slotDId[id]!;
      snapS[id] = slotS[id]!;
      snapSpeed[id] = agent.speed;
      agent.blockedAltTargetEdge = -1;
      if (!agent.active) continue;
      insertAgentGrid(id, agent.x, agent.z);
      const modeNow = slotMode[id]!;
      if (modeNow === MODE_LANE && dCount > 0) {
        const dId = slotDId[id]!;
        if (laneHead[dId] === -1) {
          dirtyLanes[dirtyLaneCount++] = dId;
        }
        laneNext[id] = laneHead[dId]!;
        laneHead[dId] = id;
        if (agent.kind !== "vendor" && slotConnNode[id]! < 0 && slotWaitTicks[id]! >= 75) {
          longWaiterCandidateIds[longWaiterCandidateCount++] = id;
        }
      }
      if (
        (modeNow === MODE_CONN || modeNow === MODE_LANE) &&
        slotConnNode[id]! >= 0 &&
        slotConnId[id]! >= 0
      ) {
        const node = slotConnNode[id]!;
        pushConnNode(node, id);
        if (isWalkerKind(agent.kind)) {
          const cw = crosswalkProfile(agent.kind, slotConnId[id]!, node);
          const liveRoadMask = walkerOnCarriagewayMask(agent, node);
          const onRoadNow = liveRoadMask !== 0;
          if (modeNow === MODE_CONN) {
            slotConnOnRoad[id] = liveRoadMask;
            if (onRoadNow) {
              slotConnTouchedRoad[id] = 1;
              if (slotConnHeld[id] === 1 && (slotConnHeldMask[id]! & ~liveRoadMask) === 0) {
                slotConnHeld[id] = 0;
                slotConnHeldMask[id] = 0;
              }
            }
            const remainingPlannedMask = cw.mask & ~liveRoadMask;
            if (
              slotConnHeld[id] === 0 &&
              remainingPlannedMask !== 0 &&
              slotS[id]! < (slotConnTouchedRoad[id] === 0 ? cw.clearDistance : cw.lastBoxHitS)
            ) {
              const checkMask = liveRoadMask === 0 ? cw.mask : remainingPlannedMask;
              if (
                !isConnCrosswalkWindowOpen(
                  id,
                  node,
                  slotConnId[id]!,
                  slotS[id]!,
                  agent.speed,
                  cw,
                  checkMask,
                  slotS[id]! + LIFE_DIMENSIONS[agent.kind].halfLength,
                )
              ) {
                slotConnHeld[id] = 1;
                slotConnHeldMask[id] = remainingPlannedMask;
              }
            }
          }
          if (liveRoadMask !== 0) {
            activeCrosswalkAxisMask[node] = activeCrosswalkAxisMask[node]! | liveRoadMask;
          }
          if (
            cw.mask !== 0 &&
            ((onRoadNow && (modeNow !== MODE_CONN || slotConnHeld[id] === 0)) ||
              (modeNow === MODE_CONN &&
                slotConnHeld[id] === 0 &&
                slotS[id]! <
                  (slotConnTouchedRoad[id] === 0 ? cw.clearDistance + 0.05 : cw.lastBoxHitS)))
          ) {
            activeCrosswalkAxisMask[node] = activeCrosswalkAxisMask[node]! | cw.mask;
          }
        }
      }
      if (isWalkerKind(agent.kind)) {
        if (signalPhase && dCount > 0) {
          const lanes = routing.forKind(agent.kind).lanes;
          if (modeNow === MODE_LANE || modeNow === MODE_EXIT_FADE) {
            const lane = lanes[slotDId[id]!]!;
            if (signalNode[lane.toNode] && lane.toNode !== slotConnNode[id]) {
              const liveToMask = walkerOnOwnNodeCarriagewayMask(agent, lane.toNode);
              if (liveToMask !== 0) {
                activeCrosswalkAxisMask[lane.toNode] =
                  activeCrosswalkAxisMask[lane.toNode]! | liveToMask;
              }
            }
            if (
              signalNode[lane.fromNode] &&
              lane.fromNode !== slotConnNode[id] &&
              lane.fromNode !== lane.toNode
            ) {
              const liveFromMask = walkerOnOwnNodeCarriagewayMask(agent, lane.fromNode);
              if (liveFromMask !== 0) {
                activeCrosswalkAxisMask[lane.fromNode] =
                  activeCrosswalkAxisMask[lane.fromNode]! | liveFromMask;
              }
            }
          } else if (modeNow === MODE_CONN) {
            const fromLane = lanes[slotDId[id]!]!;
            if (signalNode[fromLane.fromNode] && fromLane.fromNode !== slotConnNode[id]) {
              const liveFromMask = walkerOnOwnNodeCarriagewayMask(
                agent,
                fromLane.fromNode,
                fromLane.edgeId,
              );
              if (liveFromMask !== 0) {
                activeCrosswalkAxisMask[fromLane.fromNode] =
                  activeCrosswalkAxisMask[fromLane.fromNode]! | liveFromMask;
              }
            }
            if (slotTargetDId[id]! >= 0) {
              const targetLane = lanes[slotTargetDId[id]!]!;
              if (
                signalNode[targetLane.toNode] &&
                targetLane.toNode !== slotConnNode[id] &&
                targetLane.toNode !== fromLane.fromNode
              ) {
                const liveTargetMask = walkerOnOwnNodeCarriagewayMask(
                  agent,
                  targetLane.toNode,
                  targetLane.edgeId,
                );
                if (liveTargetMask !== 0) {
                  activeCrosswalkAxisMask[targetLane.toNode] =
                    activeCrosswalkAxisMask[targetLane.toNode]! | liveTargetMask;
                }
              }
            }
          }
          if (
            (modeNow === MODE_CONN &&
              slotConnHeld[id] === 1 &&
              slotConnNode[id]! >= 0 &&
              slotConnId[id]! >= 0 &&
              signalNode[slotConnNode[id]!]) ||
            (modeNow === MODE_LANE && slotConnNode[id]! < 0 && slotYieldTicks[id]! === 0)
          ) {
            signalWalkerIds[signalWalkerCount++] = id;
          }
        }
        if (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id)) {
          refreshPostCrosswalkOccupancy(agent);
        }
      }
    }

    if (signalWalkerCount > 0) {
      for (let si = 0; si < signalWalkerCount; si++) {
        const id = signalWalkerIds[si]!;
        const agent = agents[id]!;
        if (slotMode[id] === MODE_CONN) {
          const cNode = slotConnNode[id]!;
          const cId = slotConnId[id]!;
          if (
            !includeEstimatedSidewalks &&
            (!isWalkerConnSupported(agent.kind, cId) ||
              slotTargetDId[id]! < 0 ||
              !isWalkerLaneSupported(agent.kind, slotTargetDId[id]!))
          ) {
            continue;
          }
          const cw = crosswalkProfile(agent.kind, cId, cNode);
          const curRoadMask = slotConnOnRoad[id]!;
          const heldMask = slotConnHeldMask[id]! & ~curRoadMask || cw.mask & ~curRoadMask;
          if (heldMask === 0) continue;
          if (
            !isConnCrosswalkWindowOpen(
              id,
              cNode,
              cId,
              slotS[id]!,
              agent.speed,
              cw,
              heldMask,
              slotS[id]! + LIFE_DIMENSIONS[agent.kind].halfLength,
            )
          ) {
            continue;
          }
          readyWalkConn[id] = cId;
          readyWalkNarrow[id] = 1;
          if (readyWalkHead[cNode] === -1) {
            dirtyReadyWalkNodes[dirtyReadyWalkNodeCount++] = cNode;
          }
          readyWalkNext[id] = readyWalkHead[cNode]!;
          readyWalkHead[cNode] = id;
          continue;
        }
        const dId = slotDId[id]!;
        const kr = routing.forKind(agent.kind);
        const lane = kr.lanes[dId]!;
        const node = lane.toNode;
        if (lane.isPerimeterExit || !signalNode[node] || !isControlledNode(node)) continue;
        const curS = slotS[id]!;
        if (hasSameBandLeader(id, agent.kind, dId, curS)) continue;
        const list = kr.transitions[dId]!;
        let linkIdx = slotPlannedLink[id]!;
        if (linkIdx < 0 || linkIdx >= list.length) {
          linkIdx = !includeEstimatedSidewalks
            ? chooseLinkIndex(agent, dId)
            : list.length > 0
              ? 0
              : -1;
        }
        if (linkIdx < 0) continue;
        const planned = list[linkIdx]!;
        if (!includeEstimatedSidewalks && !isWalkerTransitionSupported(agent.kind, planned)) {
          continue;
        }
        const cw = crosswalkProfile(agent.kind, planned.connectorId, node);
        if (cw.mask === 0) continue;
        const halfLength = LIFE_DIMENSIONS[agent.kind].halfLength;
        const dryFallback = needsDryCrosswalkFallback(agent.kind, lane, list, true, halfLength);
        const stopS = Math.max(0.1, Math.min(lane.stopLineS, planned.fromS) - halfLength - 0.25);
        const commitS = Math.max(0.1, planned.fromS - halfLength - 0.25);
        if (curS < commitS - 1.5) continue;
        if (
          isHeldBySignal(
            agent.kind,
            dId,
            curS,
            stopS,
            node,
            planned,
            true,
            agent.speed,
            dryFallback,
          )
        )
          continue;
        const pConn = routing.connectors[planned.connectorId]!;
        if (
          !roomAt(
            agent,
            agent.kind,
            pConn.endX,
            pConn.endZ,
            pConn.endAngle,
            0.15,
            true,
            resolveAgentSurface(
              agent.kind,
              MODE_LANE,
              planned.toDId,
              planned.entryS,
              pConn.endX,
              pConn.endZ,
            ).agentY,
          )
        )
          continue;
        if (!isWalkerConnectorInteriorClear(agent, pConn)) continue;
        readyWalkConn[id] = planned.connectorId;
        readyWalkNarrow[id] =
          crosswalkAdmissionCutoff(curS, stopS, planned, agent.speed, cw, dryFallback) < 7.99
            ? 1
            : 0;
        if (readyWalkHead[node] === -1) {
          dirtyReadyWalkNodes[dirtyReadyWalkNodeCount++] = node;
        }
        readyWalkNext[id] = readyWalkHead[node]!;
        readyWalkHead[node] = id;
      }
    }

    let longWaiterCount = 0;
    for (let li = 0; li < longWaiterCandidateCount; li++) {
      const id = longWaiterCandidateIds[li]!;
      const agent = agents[id]!;
      const waitTicks = slotWaitTicks[id]!;

      const dId = slotDId[id]!;
      const kr = routing.forKind(agent.kind);
      const lane = kr.lanes[dId]!;
      if (lane.isPerimeterExit || !isControlledNode(lane.toNode)) continue;

      const curS = slotS[id]!;
      if (hasSameBandLeader(id, agent.kind, dId, curS)) continue;

      const walker = isWalkerKind(agent.kind);
      const list = kr.transitions[dId]!;
      let linkIdx = slotPlannedLink[id]!;
      if (linkIdx < 0 || linkIdx >= list.length) {
        linkIdx =
          walker && !includeEstimatedSidewalks
            ? chooseLinkIndex(agent, dId)
            : list.length > 0
              ? 0
              : -1;
      }
      if (linkIdx < 0) continue;

      const planned = list[linkIdx]!;
      const halfLength = LIFE_DIMENSIONS[agent.kind].halfLength;
      const dryFallback = needsDryCrosswalkFallback(agent.kind, lane, list, walker, halfLength);
      const stopS = Math.max(0.1, Math.min(lane.stopLineS, planned.fromS) - halfLength - 0.25);
      if (
        isHeldBySignal(
          agent.kind,
          dId,
          curS,
          stopS,
          lane.toNode,
          planned,
          walker,
          agent.speed,
          dryFallback,
        )
      ) {
        continue;
      }

      const commitS = Math.max(0.1, planned.fromS - halfLength - 0.25);
      if (curS < commitS - 3.0) continue;

      const plannedConn = routing.connectors[planned.connectorId]!;
      const plannedSurface = resolveAgentSurface(
        agent.kind,
        MODE_LANE,
        planned.toDId,
        planned.entryS,
        plannedConn.endX,
        plannedConn.endZ,
      );
      const plannedExitY = plannedSurface.agentY;
      const plannedExitDeckY = plannedSurface.deckY;
      const plannedCrosswalkClear = !yieldsToReadyCrosswalk(agent, lane.toNode, planned);
      // Reserve a shared exit lane for the longest-waiting vehicle head so shorter vehicles on other branches cannot cut ahead as exit room opens.
      if (
        !walker &&
        plannedCrosswalkClear &&
        isDownstreamSignalEntryClear(agent.kind, dId, planned) &&
        safeAt(
          plannedConn.endX,
          plannedConn.endZ,
          plannedConn.endAngle,
          agent.kind,
          plannedExitDeckY,
        )
      ) {
        tryClaimExitLaneReservation(id, agent.kind, planned.toDId, waitTicks);
      }
      longWaiterIds[longWaiterCount] = id;
      longWaiterLinkIdx[longWaiterCount] = linkIdx;
      longWaiterCrosswalkClear[longWaiterCount] = plannedCrosswalkClear ? 1 : 0;
      longWaiterExitY[longWaiterCount] = plannedExitY;
      longWaiterCount++;
    }

    for (let wi = 0; wi < longWaiterCount; wi++) {
      const id = longWaiterIds[wi]!;
      const agent = agents[id]!;
      const waitTicks = slotWaitTicks[id]!;
      const dId = slotDId[id]!;
      const kr = routing.forKind(agent.kind);
      const lane = kr.lanes[dId]!;
      const curS = slotS[id]!;
      const walker = isWalkerKind(agent.kind);
      const list = kr.transitions[dId]!;
      const linkIdx = longWaiterLinkIdx[wi]!;
      const planned = list[linkIdx]!;
      const halfLength = LIFE_DIMENSIONS[agent.kind].halfLength;
      const dryFallback = needsDryCrosswalkFallback(agent.kind, lane, list, walker, halfLength);
      const exitPad = walker ? 0.15 : 0.2;
      const plannedConn = routing.connectors[planned.connectorId]!;
      const plannedExitY = longWaiterExitY[wi]!;
      const plannedCrosswalkClear = longWaiterCrosswalkClear[wi] === 1;
      let waiterConnId = planned.connectorId;
      let feasible =
        !isExitLaneReservedByOther(agent, planned) &&
        (!walker ||
          includeEstimatedSidewalks ||
          isWalkerTransitionSupported(agent.kind, planned)) &&
        plannedCrosswalkClear &&
        isNextMedianClear(id, agent.kind, walker, dId, planned) &&
        roomAt(
          agent,
          agent.kind,
          plannedConn.endX,
          plannedConn.endZ,
          plannedConn.endAngle,
          exitPad,
          true,
          plannedExitY,
        ) &&
        isCrossNodeClear(agent, lane.toNode, planned);
      if (!feasible && list.length > 1) {
        for (let alt = 1; alt < list.length; alt++) {
          const altLink = list[(linkIdx + alt) % list.length]!;
          if (isExitLaneReservedByOther(agent, altLink)) {
            continue;
          }
          const altStopS = Math.max(
            0.1,
            Math.min(lane.stopLineS, altLink.fromS) - halfLength - 0.25,
          );
          const altCommitS = Math.max(0.1, altLink.fromS - halfLength - 0.25);
          if (curS < altCommitS - 3.0) {
            continue;
          }
          if (
            isHeldBySignal(
              agent.kind,
              dId,
              curS,
              altStopS,
              lane.toNode,
              altLink,
              walker,
              agent.speed,
              dryFallback,
            )
          ) {
            agent.blockedAltTargetEdge = altLink.toDId >> 1;
            diagnostics.altLinkSignalBlocks!++;
            continue;
          }
          const altConn = routing.connectors[altLink.connectorId]!;
          if (
            (!walker ||
              includeEstimatedSidewalks ||
              isWalkerTransitionSupported(agent.kind, altLink)) &&
            !yieldsToReadyCrosswalk(agent, lane.toNode, altLink) &&
            isNextMedianClear(id, agent.kind, walker, dId, altLink) &&
            roomAt(
              agent,
              agent.kind,
              altConn.endX,
              altConn.endZ,
              altConn.endAngle,
              exitPad,
              true,
              resolveAgentSurface(
                agent.kind,
                MODE_LANE,
                altLink.toDId,
                altLink.entryS,
                altConn.endX,
                altConn.endZ,
              ).agentY,
            ) &&
            isCrossNodeClear(agent, lane.toNode, altLink)
          ) {
            feasible = true;
            waiterConnId = altLink.connectorId;
            break;
          }
        }
      }
      if (feasible) {
        const node = lane.toNode;
        const prevBest = nodeBestWaiter[node]!;
        const prevTicks = nodeBestWaitTicks[node]!;
        if (prevBest < 0 || waitTicks > prevTicks || (waitTicks === prevTicks && id < prevBest)) {
          if (prevBest < 0) {
            dirtyNodeWaiters[dirtyNodeWaiterCount++] = node;
          }
          nodeBestWaiter[node] = id;
          nodeBestWaitTicks[node] = waitTicks;
          nodeBestWaiterConn[node] = waiterConnId;
          hasNodeBestWaiter = true;
        }
      }
    }

    for (let ai = 0; ai < agentCount; ai++) {
      const agent = agents[ai]!;
      const id = agent.id;
      const mode = slotMode[id]!;
      const eligible = slotRosterRank[id]! < desired && schedule(agent, hour);
      const walker = isWalkerKind(agent.kind);

      if (agent.kind === "vendor") {
        if (!eligible) {
          agent.targetSpeed = 0;
          agent.speed = 0;
          agent.fade = Math.max(0, agent.fade - 5 * dt);
          if (agent.fade === 0 && agent.active) {
            agent.active = false;
            clearPostCrosswalkNodes(id);
            slotMode[id] = MODE_DORMANT;
            slotDormantTick[id] = tickCount;
          }
          continue;
        }
        if (!agent.active) {
          if (tickCount > slotDormantTick[id]!) placeInitial(agent);
          continue;
        }
        if (
          agent.fade < 0.01 &&
          !roomAt(agent, agent.kind, agent.x, agent.z, agent.rotation, 0.12, false, agent.y)
        ) {
          continue;
        }
        agent.fade = Math.min(1, agent.fade + dt * 3);
        continue;
      }

      if (!eligible) slotRetire[id] = 1;
      else if (mode === MODE_LANE || mode === MODE_CONN) slotRetire[id] = 0;

      if (mode === MODE_DORMANT || !agent.active) {
        if (eligible && tickCount > slotDormantTick[id]!) {
          const kr = routing.forKind(agent.kind);
          if (kr.entryDIds.length > 0) {
            spawnAtPortal(agent);
          } else {
            const firstLane = kr.spawnableDIds[0];
            // A spawnable lane has negative exit rank only on a network without exits.
            if (firstLane !== undefined && (walker || kr.exitRank[firstLane]! < 0)) {
              placeInitial(agent);
            }
          }
        }
        continue;
      }

      if (mode === MODE_EXIT_FADE) {
        agent.ending = true;
        agent.targetSpeed = 0;
        agent.speed = Math.max(0, agent.speed - 4 * dt);
        agent.fade = Math.max(0, agent.fade - EXIT_FADE_DECAY_RATE * dt);

        const dId = slotDId[id]!;
        const lane = routing.forKind(agent.kind).lanes[dId]!;
        const advance = Math.min(EXIT_FADE_STEP_CAP_METRES, agent.speed * dt);
        const nextS = sampleMovement(
          agent,
          lane,
          slotS[id]!,
          Math.min(lane.length, slotS[id]! + advance),
        );
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        const exitEdgeIdx = dId >> 1;
        const exitRoadY = roadRenderYByEdge[exitEdgeIdx] ?? 0.02;
        const exitLayer = roadLayerByEdge[exitEdgeIdx] ?? 0;
        const surf = movementSurface;
        if (
          advance > 0 &&
          nextS !== null &&
          (!walker ||
            areWalkerLaneSignalEndpointsAllowed(
              agent,
              lane.fromNode,
              lane.toNode,
              pose.x,
              pose.z,
              heading,
              exitRoadY,
              exitLayer,
            )) &&
          isElevatedLaneIntervalSupported(
            agent.kind,
            lane,
            slotS[id]!,
            nextS,
            agent.rotation,
            heading,
            exitRoadY,
            exitLayer,
          ) &&
          safeAt(
            pose.x,
            pose.z,
            heading,
            agent.kind,
            surf.deckY,
            walker ? surf.agentY : undefined,
          ) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading, 0.12, false, surf.agentY)
        ) {
          commitAgentPose(
            agent,
            MODE_EXIT_FADE,
            dId,
            nextS,
            pose.x,
            pose.z,
            heading,
            -1,
            -1,
            0,
            surf.agentY,
          );
          if (walker && (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id))) {
            refreshPostCrosswalkOccupancy(agent);
          }
          if (walker) {
            recordWalkerLaneSignalOccupancy(agent, lane.fromNode, lane.toNode);
          }
        } else {
          agent.speed = 0;
        }

        if (agent.fade <= 0.001) {
          deactivateAgent(agent);
        }
        continue;
      }

      if (
        agent.fade < 0.01 &&
        !roomAt(agent, agent.kind, agent.x, agent.z, agent.rotation, 0.12, false, agent.y)
      ) {
        continue;
      }
      agent.fade = Math.min(1, agent.fade + dt * 3);

      const dims = LIFE_DIMENSIONS[agent.kind];
      const base = walker
        ? 1.15
        : agent.kind === "bicycle"
          ? 3
          : agent.kind === "bus"
            ? 4.5
            : agent.kind === "car"
              ? 6
              : 7;
      const laneForPause =
        mode === MODE_LANE && dCount > 0 && agent.kind === "pedestrian"
          ? routing.forKind(agent.kind).lanes[slotDId[id]!]
          : undefined;
      const pauseAllowed =
        laneForPause !== undefined &&
        slotS[id]! >= laneForPause.trimStart + 1.5 &&
        !(signalNode[laneForPause.toNode] === 1 && slotS[id]! >= laneForPause.stopLineS - 3.0);
      const waitAtCrossing =
        pauseAllowed &&
        slotConnNode[id]! < 0 &&
        slotWaitTicks[id]! < 30 &&
        Math.floor(clock + (agent.seed % 17)) % 15 < 3;
      const cruise = waitAtCrossing
        ? 0
        : walker
          ? walkerLaneCruise
          : base * (wet ? 0.78 : 1) * floodScale;

      if (mode === MODE_CONN) {
        const cId = slotConnId[id]!;
        const conn = routing.connectors[cId]!;
        const curS = slotS[id]!;
        const cNode = slotConnNode[id]!;
        const targetDId = slotTargetDId[id]!;
        const targetS = slotTargetS[id]!;
        if (walker && cNode >= 0) {
          const liveRoadMask =
            cId >= 0 ? slotConnOnRoad[id]! : walkerOnCarriagewayMask(agent, cNode);
          if (cId < 0) {
            slotConnOnRoad[id] = liveRoadMask;
            if (liveRoadMask !== 0) {
              slotConnTouchedRoad[id] = 1;
              activeCrosswalkAxisMask[cNode] = activeCrosswalkAxisMask[cNode]! | liveRoadMask;
            }
          }
          if (signalPhase && signalNode[cNode]) {
            const cw = crosswalkProfile(agent.kind, cId, cNode);
            const remainingPlannedMask = cw.mask & ~liveRoadMask;
            const heldMask = slotConnHeldMask[id]! & ~liveRoadMask;
            if (slotConnHeld[id] === 1) {
              const resumeMask = heldMask !== 0 ? heldMask : remainingPlannedMask;
              if (resumeMask !== 0 && isUnprotectableTwoPhaseCrosswalk(resumeMask)) {
                const krConn = routing.forKind(agent.kind);
                const fromLaneConn = krConn.lanes[slotDId[id]!]!;
                const nextLaneConn = krConn.lanes[targetDId]!;
                const nearExit = curS + 1e-4 >= conn.length;
                if (nearExit) {
                  samplePieceChain(nextLaneConn.pieces, targetS, pose, discardChainMeta);
                } else {
                  samplePieceChain(
                    conn.pieces,
                    Math.min(conn.length, curS + LANE_STEP_CAP_METRES),
                    pose,
                    discardChainMeta,
                  );
                }
                if (Math.abs(wrapAngle(pose.angle - agent.rotation)) > 1e-3) {
                  const alignHeading = stepHeading(agent.rotation, pose.angle, true);
                  if (
                    tryRotateWalkerInPlace(
                      agent,
                      alignHeading,
                      cNode,
                      liveRoadMask,
                      nextLaneConn,
                      nearExit ? -1 : nextLaneConn.edgeId,
                    )
                  ) {
                    if (Math.abs(wrapAngle(pose.angle - alignHeading)) <= 1e-3) {
                      slotConnHeld[id] = 0;
                      slotConnHeldMask[id] = 0;
                    }
                    continue;
                  }
                }
                if (
                  !rerouteWalkerFromUnsafeConn(
                    agent,
                    krConn,
                    slotDId[id]!,
                    cNode,
                    cId,
                    targetDId,
                    curS,
                    liveRoadMask,
                  )
                ) {
                  holdWalkerInUnsafeConn(
                    agent,
                    cNode,
                    liveRoadMask,
                    fromLaneConn,
                    nextLaneConn,
                    resumeMask,
                  );
                }
                continue;
              }
              if (
                resumeMask !== 0 &&
                !isConnCrosswalkWindowOpen(
                  id,
                  cNode,
                  cId,
                  curS,
                  agent.speed,
                  cw,
                  resumeMask,
                  curS + dims.halfLength,
                )
              ) {
                agent.targetSpeed = 0;
                agent.speed = 0;
                slotWaitTicks[id] = 0;
                continue;
              }
              if (
                resumeMask !== 0 &&
                !canResumeHeldWalkerConn(agent, cNode, cId, targetDId, targetS)
              ) {
                agent.targetSpeed = 0;
                agent.speed = 0;
                slotWaitTicks[id] = Math.min(60000, slotWaitTicks[id]! + 1);
                continue;
              }
              slotConnHeld[id] = 0;
              slotConnHeldMask[id] = 0;
              activeCrosswalkAxisMask[cNode] =
                activeCrosswalkAxisMask[cNode]! | liveRoadMask | cw.mask | resumeMask;
            } else {
              const upcomingCarriageway =
                remainingPlannedMask !== 0 &&
                curS < (slotConnTouchedRoad[id] === 0 ? cw.clearDistance : cw.lastBoxHitS);
              if (
                upcomingCarriageway &&
                !isConnCrosswalkWindowOpen(
                  id,
                  cNode,
                  cId,
                  curS,
                  agent.speed,
                  cw,
                  liveRoadMask === 0 ? cw.mask : remainingPlannedMask,
                  curS + dims.halfLength,
                )
              ) {
                if (isUnprotectableTwoPhaseCrosswalk(remainingPlannedMask)) {
                  const krConn = routing.forKind(agent.kind);
                  if (
                    !rerouteWalkerFromUnsafeConn(
                      agent,
                      krConn,
                      slotDId[id]!,
                      cNode,
                      cId,
                      targetDId,
                      curS,
                      liveRoadMask,
                    )
                  ) {
                    holdWalkerInUnsafeConn(
                      agent,
                      cNode,
                      liveRoadMask,
                      krConn.lanes[slotDId[id]!]!,
                      krConn.lanes[targetDId]!,
                      remainingPlannedMask,
                    );
                  }
                  continue;
                }
                slotConnHeld[id] = 1;
                slotConnHeldMask[id] = remainingPlannedMask;
                agent.targetSpeed = 0;
                agent.speed = 0;
                slotWaitTicks[id] = 0;
                continue;
              }
            }
          } else if (slotConnHeld[id] === 1) {
            slotConnHeld[id] = 0;
            slotConnHeldMask[id] = 0;
          }
        }
        const briskJunctionCross =
          walker &&
          cNode >= 0 &&
          (conn.length > 5.0 || isCrosswalkConnector(agent.kind, cId, cNode));
        let wantSpeed = briskJunctionCross
          ? Math.max(briskCrossSpeedFor(conn), slotCrossSpeed[id]!)
          : Math.min(cruise, conn.minVCap);

        const look = Math.max(6, conn.length - curS + 4);
        if (cNode >= 0) {
          for (let o = connNodeHead[cNode]!; o !== -1; o = connNodeNext[o]!) {
            if (o === id || !agents[o]!.active || slotMode[o] !== MODE_CONN) continue;
            if (slotConnId[o] !== cId || snapS[o]! <= curS) continue;
            const otherKind = agents[o]!.kind;
            if (otherKind === "vendor" || isWalkerKind(otherKind) !== walker) continue;
            const ds = snapS[o]! - curS;
            if (ds > 0 && ds < look) {
              const gap = ds - dims.halfLength - LIFE_DIMENSIONS[otherKind].halfLength;
              const vFol = Math.max(
                0,
                Math.sqrt(
                  Math.max(
                    0,
                    (SERVICE_BRAKE * FOLLOW_TIME_HEADWAY) ** 2 +
                      snapSpeed[o]! * snapSpeed[o]! +
                      2 * SERVICE_BRAKE * (gap - FOLLOW_MIN_GAP),
                  ),
                ) -
                  SERVICE_BRAKE * FOLLOW_TIME_HEADWAY,
              );
              if (vFol < wantSpeed) wantSpeed = vFol;
            }
          }
        }
        for (let o = laneHead[targetDId]!; o !== -1; o = laneNext[o]!) {
          if (o === id) continue;
          const otherKind = agents[o]!.kind;
          if (otherKind === "vendor" || isWalkerKind(otherKind) !== walker) continue;
          if (snapS[o]! < targetS - 0.5) continue;
          const ds = conn.length - curS + (snapS[o]! - targetS);
          if (ds > 0 && ds < look) {
            const gap = ds - dims.halfLength - LIFE_DIMENSIONS[otherKind].halfLength;
            const vFol = Math.max(
              0,
              Math.sqrt(
                Math.max(
                  0,
                  (SERVICE_BRAKE * FOLLOW_TIME_HEADWAY) ** 2 +
                    snapSpeed[o]! * snapSpeed[o]! +
                    2 * SERVICE_BRAKE * (gap - FOLLOW_MIN_GAP),
                ),
              ) -
                SERVICE_BRAKE * FOLLOW_TIME_HEADWAY,
            );
            if (vFol < wantSpeed) wantSpeed = vFol;
          }
        }

        agent.targetSpeed = wantSpeed;
        agent.speed = clamp(
          agent.speed + clamp(wantSpeed - agent.speed, -SERVICE_BRAKE * dt, ACCEL_RATE * dt),
          0,
          7,
        );
        const budget = Math.min(LANE_STEP_CAP_METRES, agent.speed * dt);
        if (budget <= 1e-5) {
          slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
          continue;
        }

        const nextS = sampleMovement(agent, conn, curS, curS + budget);
        if (nextS === null) {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
          continue;
        }
        const nextLane = routing.forKind(agent.kind).lanes[targetDId]!;
        if (nextS < conn.length) {
          const heading = stepHeading(agent.rotation, pose.angle, walker);
          const nextDeck = resolveConnectorExpectedDeck(
            conn.fromEdgeId,
            conn.toEdgeId,
            conn.length > 0 ? nextS / conn.length : 0,
            connStepDeckOut,
          );
          const curRoadMask = slotConnOnRoad[id]!;
          const nextMask =
            walker && cNode >= 0 && (curRoadMask === 0 || Boolean(signalPhase && signalNode[cNode]))
              ? walkerPoseCarriagewayMask(
                  agent.kind,
                  pose.x,
                  pose.z,
                  heading,
                  nextDeck.expectedRoadY,
                  nextDeck.expectedLayer,
                  cNode,
                )
              : 0;
          const addedMask = nextMask & ~curRoadMask;
          if (walker && cNode >= 0 && addedMask !== 0 && signalPhase && signalNode[cNode]) {
            const cw = crosswalkProfile(agent.kind, cId, cNode);
            const entryMask = curRoadMask === 0 ? addedMask | cw.mask : addedMask;
            if (
              !isConnCrosswalkWindowOpen(
                id,
                cNode,
                cId,
                curS,
                agent.speed,
                cw,
                entryMask,
                Math.min(conn.length, nextS + dims.halfLength),
              )
            ) {
              if (isUnprotectableTwoPhaseCrosswalk(entryMask)) {
                if (Math.abs(wrapAngle(pose.angle - heading)) > 1e-3) {
                  const alignedMask = walkerPoseCarriagewayMask(
                    agent.kind,
                    pose.x,
                    pose.z,
                    pose.angle,
                    nextDeck.expectedRoadY,
                    nextDeck.expectedLayer,
                    cNode,
                  );
                  const alignedEntryMask =
                    curRoadMask === 0
                      ? (alignedMask & ~curRoadMask) | cw.mask
                      : alignedMask & ~curRoadMask;
                  if (
                    !isUnprotectableTwoPhaseCrosswalk(alignedEntryMask) &&
                    tryRotateWalkerInPlace(
                      agent,
                      heading,
                      cNode,
                      curRoadMask,
                      nextLane,
                      nextLane.edgeId,
                    )
                  ) {
                    continue;
                  }
                }
                const krConn = routing.forKind(agent.kind);
                if (
                  !rerouteWalkerFromUnsafeConn(
                    agent,
                    krConn,
                    slotDId[id]!,
                    cNode,
                    cId,
                    targetDId,
                    curS,
                    curRoadMask,
                  )
                ) {
                  holdWalkerInUnsafeConn(
                    agent,
                    cNode,
                    curRoadMask,
                    krConn.lanes[slotDId[id]!]!,
                    nextLane,
                    entryMask,
                  );
                }
                continue;
              }
              slotConnHeld[id] = 1;
              slotConnHeldMask[id] = entryMask;
              agent.targetSpeed = 0;
              agent.speed = 0;
              slotWaitTicks[id] = 0;
              continue;
            }
          }
          if (
            walker &&
            signalPhase &&
            !areWalkerLaneSignalEndpointsAllowed(
              agent,
              nextLane.fromNode,
              nextLane.toNode,
              pose.x,
              pose.z,
              heading,
              nextDeck.expectedRoadY,
              nextDeck.expectedLayer,
              cNode,
              nextLane.edgeId,
              cNode >= 0 && signalNode[cNode] ? curRoadMask : 0,
            )
          ) {
            if (
              hasUnprotectableEndpointSignalMask(
                agent,
                nextLane.fromNode,
                nextLane.toNode,
                pose.x,
                pose.z,
                heading,
                nextDeck.expectedRoadY,
                nextDeck.expectedLayer,
                cNode,
                nextLane.edgeId,
              )
            ) {
              if (
                Math.abs(wrapAngle(pose.angle - heading)) > 1e-3 &&
                !hasUnprotectableEndpointSignalMask(
                  agent,
                  nextLane.fromNode,
                  nextLane.toNode,
                  pose.x,
                  pose.z,
                  pose.angle,
                  nextDeck.expectedRoadY,
                  nextDeck.expectedLayer,
                  cNode,
                  nextLane.edgeId,
                ) &&
                tryRotateWalkerInPlace(
                  agent,
                  heading,
                  cNode,
                  curRoadMask,
                  nextLane,
                  nextLane.edgeId,
                )
              ) {
                continue;
              }
              const krConn = routing.forKind(agent.kind);
              if (
                !rerouteWalkerFromUnsafeConn(
                  agent,
                  krConn,
                  slotDId[id]!,
                  cNode,
                  cId,
                  targetDId,
                  curS,
                  curRoadMask,
                )
              ) {
                holdWalkerInUnsafeConn(
                  agent,
                  cNode,
                  curRoadMask,
                  krConn.lanes[slotDId[id]!]!,
                  nextLane,
                  null,
                );
              }
              continue;
            }
            agent.targetSpeed = 0;
            agent.speed = 0;
            slotWaitTicks[id] = 0;
            continue;
          }
          const surf = movementSurface;
          if (
            isElevatedConnectorIntervalSupported(
              agent.kind,
              cId,
              curS,
              nextS,
              agent.rotation,
              heading,
            ) &&
            safeAt(
              pose.x,
              pose.z,
              heading,
              agent.kind,
              surf.deckY,
              walker ? surf.agentY : undefined,
            ) &&
            roomAt(agent, agent.kind, pose.x, pose.z, heading, 0.12, false, surf.agentY)
          ) {
            commitAgentPose(
              agent,
              MODE_CONN,
              slotDId[id]!,
              nextS,
              pose.x,
              pose.z,
              heading,
              cId,
              targetDId,
              targetS,
              surf.agentY,
            );
            slotConnOnRoad[id] = nextMask;
            if (nextMask !== 0) {
              slotConnTouchedRoad[id] = 1;
              if (cNode >= 0) {
                activeCrosswalkAxisMask[cNode] = activeCrosswalkAxisMask[cNode]! | nextMask;
              }
            }
            if (walker && (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id))) {
              refreshPostCrosswalkOccupancy(agent);
            }
            if (walker) {
              recordWalkerLaneSignalOccupancy(
                agent,
                nextLane.fromNode,
                nextLane.toNode,
                cNode,
                nextLane.edgeId,
                false,
              );
            }
            slotWaitTicks[id] = 0;
          } else {
            agent.speed = Math.max(0, agent.speed - 9 * dt);
            slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
          }
        } else {
          const residual = nextS - conn.length;
          const landedS = Math.min(nextLane.length, targetS + residual);
          samplePieceChain(nextLane.pieces, landedS, pose, discardChainMeta);
          const rawHeading = stepHeading(agent.rotation, pose.angle, walker);
          const curRoadMask = walker && cNode >= 0 ? slotConnOnRoad[id]! : 0;
          const alreadyCrossedConnAxis = cNode >= 0 && signalNode[cNode] ? curRoadMask : 0;
          const cwExit =
            walker && cNode >= 0 && signalPhase && signalNode[cNode]
              ? crosswalkProfile(agent.kind, cId, cNode)
              : { mask: 0, clearDistance: 0, lastBoxHitS: 0 };
          let landing = resolveConnectorLandingPose(
            agent,
            nextLane,
            targetDId,
            targetS,
            landedS,
            rawHeading,
            pose,
            signalPhase,
            Math.max(0, conn.length - curS),
            walker && signalPhase
              ? (candX, candZ, candHeading, candRoadY, candLayer) => {
                  const ev = evaluateWalkerConnExitSignal(
                    agent,
                    cNode,
                    cId,
                    curS,
                    curRoadMask,
                    cwExit,
                    conn.length,
                    nextLane,
                    candX,
                    candZ,
                    candHeading,
                    candRoadY,
                    candLayer,
                    alreadyCrossedConnAxis,
                  );
                  return ev.cNodeOpen && ev.endpointsAllowed;
                }
              : undefined,
          );
          if (!landing) {
            agent.speed = Math.max(0, agent.speed - 9 * dt);
            slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
            continue;
          }
          if (walker && signalPhase) {
            let sig = evaluateWalkerConnExitSignal(
              agent,
              cNode,
              cId,
              curS,
              curRoadMask,
              cwExit,
              conn.length,
              nextLane,
              pose.x,
              pose.z,
              landing.heading,
              landing.landRoadY,
              landing.landLayer,
              alreadyCrossedConnAxis,
            );
            if (
              (!sig.cNodeOpen || !sig.endpointsAllowed) &&
              landing.clampedLandedS > targetS + 1e-4
            ) {
              samplePieceChain(nextLane.pieces, targetS, pose, discardChainMeta);
              const exactRawHeading = stepHeading(agent.rotation, pose.angle, walker);
              const exactLanding = resolveConnectorLandingPose(
                agent,
                nextLane,
                targetDId,
                targetS,
                targetS,
                exactRawHeading,
                pose,
                signalPhase,
                Math.max(0, conn.length - curS),
              );
              if (!exactLanding) {
                agent.speed = Math.max(0, agent.speed - 9 * dt);
                slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
                continue;
              }
              landing = { ...exactLanding, clampedAtSignalStop: true };
              sig = evaluateWalkerConnExitSignal(
                agent,
                cNode,
                cId,
                curS,
                curRoadMask,
                cwExit,
                conn.length,
                nextLane,
                pose.x,
                pose.z,
                landing.heading,
                landing.landRoadY,
                landing.landLayer,
                alreadyCrossedConnAxis,
              );
            }
            if (!sig.cNodeOpen || !sig.endpointsAllowed) {
              const endpointUnprotectable =
                !sig.endpointsAllowed &&
                hasUnprotectableEndpointSignalMask(
                  agent,
                  nextLane.fromNode,
                  nextLane.toNode,
                  pose.x,
                  pose.z,
                  landing.heading,
                  landing.landRoadY,
                  landing.landLayer,
                  cNode,
                );
              if (sig.cNodeUnprotectable || endpointUnprotectable) {
                if (Math.abs(wrapAngle(pose.angle - landing.heading)) > 1e-3) {
                  const alignedSig = evaluateWalkerConnExitSignal(
                    agent,
                    cNode,
                    cId,
                    curS,
                    curRoadMask,
                    cwExit,
                    conn.length,
                    nextLane,
                    pose.x,
                    pose.z,
                    pose.angle,
                    landing.landRoadY,
                    landing.landLayer,
                    alreadyCrossedConnAxis,
                  );
                  const alignedEndpointUnprotectable = hasUnprotectableEndpointSignalMask(
                    agent,
                    nextLane.fromNode,
                    nextLane.toNode,
                    pose.x,
                    pose.z,
                    pose.angle,
                    landing.landRoadY,
                    landing.landLayer,
                    cNode,
                  );
                  if (
                    !alignedSig.cNodeUnprotectable &&
                    !alignedEndpointUnprotectable &&
                    tryRotateWalkerInPlace(agent, landing.heading, cNode, curRoadMask, nextLane, -1)
                  ) {
                    continue;
                  }
                }
                const krConn = routing.forKind(agent.kind);
                if (
                  !rerouteWalkerFromUnsafeConn(
                    agent,
                    krConn,
                    slotDId[id]!,
                    cNode,
                    cId,
                    targetDId,
                    curS,
                    curRoadMask,
                  )
                ) {
                  holdWalkerInUnsafeConn(
                    agent,
                    cNode,
                    curRoadMask,
                    krConn.lanes[slotDId[id]!]!,
                    nextLane,
                    sig.cNodeUnprotectable || !sig.cNodeOpen ? sig.entryMask : null,
                  );
                }
                continue;
              }
              if (!sig.cNodeOpen) {
                slotConnHeld[id] = 1;
                slotConnHeldMask[id] = sig.entryMask;
              }
              agent.targetSpeed = 0;
              agent.speed = 0;
              slotWaitTicks[id] = 0;
              continue;
            }
          }
          const landedAdvance = Math.max(0, landing.clampedLandedS - targetS);
          const connRem = Math.max(0, conn.length - curS);
          const handoffHeading =
            connRem + landedAdvance > 1e-6
              ? wrapAngle(
                  agent.rotation +
                    wrapAngle(landing.heading - agent.rotation) *
                      (connRem / (connRem + landedAdvance)),
                )
              : landing.heading;
          if (
            !isElevatedConnectorIntervalSupported(
              agent.kind,
              cId,
              curS,
              conn.length,
              agent.rotation,
              handoffHeading,
            )
          ) {
            agent.speed = Math.max(0, agent.speed - 9 * dt);
            slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
            continue;
          }
          if (!tryLandFromConnector(agent, cNode, nextLane, targetDId, landing, pose)) {
            agent.speed = Math.max(0, agent.speed - 9 * dt);
            slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
          }
        }
        continue;
      }

      // MODE_LANE
      const kr = routing.forKind(agent.kind);
      const dId = slotDId[id]!;
      const lane = kr.lanes[dId]!;
      const curS = slotS[id]!;
      const list = kr.transitions[dId]!;

      let linkIdx = slotPlannedLink[id]!;
      if (!lane.isPerimeterExit && (linkIdx < 0 || linkIdx >= list.length)) {
        linkIdx = list.length > 0 ? chooseLinkIndex(agent, dId) : -1;
        setPlannedLink(agent, dId, linkIdx);
      } else if (
        !lane.isPerimeterExit &&
        walker &&
        !includeEstimatedSidewalks &&
        linkIdx >= 0 &&
        linkIdx < list.length &&
        !isWalkerTransitionSupported(agent.kind, list[linkIdx]!)
      ) {
        clearCommittedJunction(agent);
        linkIdx = chooseLinkIndex(agent, dId);
        setPlannedLink(agent, dId, linkIdx);
      }

      const initialLink = !lane.isPerimeterExit && linkIdx >= 0 ? list[linkIdx]! : null;
      let committed =
        initialLink !== null &&
        isControlledNode(lane.toNode) &&
        slotConnNode[id] === lane.toNode &&
        slotConnId[id] === initialLink.connectorId;

      if (!committed && slotRetire[id]! && kr.exitRank[dId]! < 0) {
        commitAgentPose(agent, MODE_EXIT_FADE, dId, curS, agent.x, agent.z, agent.rotation);
        agent.ending = true;
        slotWaitTicks[id] = 0;
        slotYieldTicks[id] = 0;
        continue;
      }

      const dryFallback = needsDryCrosswalkFallback(
        agent.kind,
        lane,
        list,
        walker,
        dims.halfLength,
      );
      const initialStopS = initialLink
        ? Math.max(0.1, Math.min(lane.stopLineS, initialLink.fromS) - dims.halfLength - 0.25)
        : 0;
      const initialInfeasibleCrosswalk =
        curS >= initialStopS - 3.0 &&
        isInfeasibleSignalCrosswalk(agent.kind, initialStopS, lane.toNode, initialLink, walker);
      const initialControlled = initialLink !== null && isControlledNode(lane.toNode);
      const holdsInitialExitReservation =
        hasExitLaneReservation &&
        !walker &&
        initialLink !== null &&
        initialLink.toDId >= 0 &&
        initialLink.toDId < dCount &&
        exitLaneBestWaiter[initialLink.toDId] === id;
      if (
        !committed &&
        initialLink &&
        list.length > 1 &&
        (initialInfeasibleCrosswalk ||
          (slotWaitTicks[id]! >= 30 &&
            !isHeldBySignal(
              agent.kind,
              dId,
              curS,
              initialStopS,
              lane.toNode,
              initialLink,
              walker,
              agent.speed,
              dryFallback,
            ) &&
            (!holdsInitialExitReservation ||
              !canEnterJunction(agent, lane.toNode, initialLink) ||
              (initialControlled && yieldsToNodeWaiter(agent, lane.toNode, initialLink)))))
      ) {
        let switched = false;
        let fallbackFeasibleIdx = -1;
        for (let alt = 1; alt < list.length; alt++) {
          const candIdx = (linkIdx + alt) % list.length;
          const candLink = list[candIdx]!;
          if (
            walker &&
            !includeEstimatedSidewalks &&
            !isWalkerTransitionSupported(agent.kind, candLink)
          ) {
            continue;
          }
          const candStopS = Math.max(
            0.1,
            Math.min(lane.stopLineS, candLink.fromS) - dims.halfLength - 0.25,
          );
          if (
            fallbackFeasibleIdx < 0 &&
            initialInfeasibleCrosswalk &&
            curS <= candStopS + 0.5 &&
            !isInfeasibleSignalCrosswalk(agent.kind, candStopS, lane.toNode, candLink, walker)
          ) {
            fallbackFeasibleIdx = candIdx;
          }
          if (
            isHeldBySignal(
              agent.kind,
              dId,
              curS,
              candStopS,
              lane.toNode,
              candLink,
              walker,
              agent.speed,
              dryFallback,
            )
          ) {
            agent.blockedAltTargetEdge = candLink.toDId >> 1;
            diagnostics.altLinkSignalBlocks!++;
            continue;
          }
          if (
            !isExitLaneReservedByOther(agent, candLink) &&
            canEnterJunction(agent, lane.toNode, candLink) &&
            (!holdsInitialExitReservation ||
              !initialControlled ||
              !yieldsToNodeWaiter(agent, lane.toNode, candLink))
          ) {
            linkIdx = candIdx;
            setPlannedLink(agent, dId, candIdx);
            if (hasNodeBestWaiter && nodeBestWaiter[lane.toNode] === id) {
              nodeBestWaiterConn[lane.toNode] = candLink.connectorId;
            }
            if (!walker && initialLink.toDId !== candLink.toDId) {
              if (
                hasExitLaneReservation &&
                initialLink.toDId >= 0 &&
                initialLink.toDId < dCount &&
                exitLaneBestWaiter[initialLink.toDId] === id
              ) {
                exitLaneBestWaiter[initialLink.toDId] = -1;
                exitLaneBestWaitTicks[initialLink.toDId] = 0;
              }
              const waitTicks = slotWaitTicks[id]!;
              const candCommitS = Math.max(0.1, candLink.fromS - dims.halfLength - 0.25);
              if (
                waitTicks >= 75 &&
                initialControlled &&
                curS >= candCommitS - 3.0 &&
                !hasSameBandLeader(id, agent.kind, dId, curS)
              ) {
                tryClaimExitLaneReservation(id, agent.kind, candLink.toDId, waitTicks);
              }
            }
            diagnostics.altLinkSwitches!++;
            switched = true;
            break;
          }
        }
        if (!switched && fallbackFeasibleIdx >= 0) {
          linkIdx = fallbackFeasibleIdx;
          setPlannedLink(agent, dId, fallbackFeasibleIdx);
          diagnostics.altLinkSwitches!++;
        }
      }

      const activeLink = !lane.isPerimeterExit && linkIdx >= 0 ? list[linkIdx]! : null;
      const stopS = Math.max(
        0.1,
        Math.min(lane.stopLineS, activeLink ? activeLink.fromS : lane.stopLineS) -
          dims.halfLength -
          0.25,
      );
      committed =
        activeLink !== null &&
        isControlledNode(lane.toNode) &&
        slotConnNode[id] === lane.toNode &&
        slotConnId[id] === activeLink.connectorId;
      if (
        committed &&
        walker &&
        signalPhase &&
        signalNode[lane.toNode] &&
        activeLink &&
        isCrosswalkConnector(agent.kind, activeLink.connectorId, lane.toNode)
      ) {
        const cw = crosswalkProfile(agent.kind, activeLink.connectorId, lane.toNode);
        const remMask = cw.mask & ~walkerOnCarriagewayMask(agent, lane.toNode);
        if (remMask !== 0) {
          const tInHalf = ((clock % 12) + 12) % 12;
          const walkAspect = (remMask & 1) !== 0 ? signalPhase.ew : signalPhase.ns;
          const conn = routing.connectors[activeLink.connectorId];
          const effApproach = Math.max(
            dryFallback ? Math.max(walkerLaneCruise, 1.15) : walkerLaneCruise,
            slotApproachSpeed[id]!,
          );
          const effCross = conn
            ? Math.max(
                dryFallback
                  ? computeBriskCrossSpeed(conn.minVCap, 1.15, false, 1)
                  : briskCrossSpeedFor(conn),
                slotCrossSpeed[id]!,
              )
            : 0;
          const lockedCutoff = conn
            ? computeCrosswalkCutoffForSpeeds(
                cw.clearDistance,
                Math.max(0, activeLink.fromS - curS),
                agent.speed,
                effApproach,
                effCross,
              )
            : -1;
          const stillCleared =
            conn !== undefined &&
            !isUnprotectableTwoPhaseCrosswalk(remMask) &&
            walkAspect === "green" &&
            tInHalf < lockedCutoff + 0.05;
          if (!stillCleared) {
            clearCommittedJunction(agent);
            committed = false;
          }
        }
      }
      if (
        committed &&
        !walker &&
        signalPhase &&
        signalNode[lane.toNode] &&
        activeLink &&
        isHeldBySignal(
          agent.kind,
          dId,
          curS,
          stopS,
          lane.toNode,
          activeLink,
          false,
          agent.speed,
          dryFallback,
        )
      ) {
        const ax = signalAxis[dId]!;
        const crosswalkBlocked = (activeCrosswalkAxisMask[lane.toNode]! & (ax | 4)) !== 0;
        if (
          crosswalkBlocked ||
          curS <= stopS + 0.25 ||
          agent.speed < 1.5 ||
          slotWaitTicks[id]! > 0
        ) {
          clearCommittedJunction(agent);
          committed = false;
        }
      }
      const minBackS = laneReverseYieldMinS(lane, routing.physicalDeg, dims.halfLength);
      if (!committed && slotYieldTicks[id]! > 0) {
        slotYieldTicks[id] = slotYieldTicks[id]! - 1;
        agent.targetSpeed = 0;
        agent.speed = 0;
        const requestedBackS = Math.max(minBackS, curS - 0.06);
        const backS =
          requestedBackS < curS - 1e-4 ? sampleMovement(agent, lane, curS, requestedBackS) : null;
        if (backS !== null) {
          const backEdgeIdx = dId >> 1;
          const backRoadY = roadRenderYByEdge[backEdgeIdx] ?? 0.02;
          const backLayer = roadLayerByEdge[backEdgeIdx] ?? 0;
          const reverseSignalAllowed =
            !walker ||
            !signalPhase ||
            ((!signalNode[lane.fromNode] ||
              isWalkerSignalAxisStepAllowed(
                agent,
                lane.fromNode,
                pose.x,
                pose.z,
                agent.rotation,
                backRoadY,
                backLayer,
              )) &&
              (!signalNode[lane.toNode] ||
                lane.toNode === lane.fromNode ||
                isWalkerSignalAxisStepAllowed(
                  agent,
                  lane.toNode,
                  pose.x,
                  pose.z,
                  agent.rotation,
                  backRoadY,
                  backLayer,
                )));
          const surf = movementSurface;
          if (
            reverseSignalAllowed &&
            isElevatedStepSupported(
              agent.kind,
              agent.x,
              agent.z,
              agent.rotation,
              pose.x,
              pose.z,
              agent.rotation,
              backRoadY,
              backLayer,
            ) &&
            safeAt(
              pose.x,
              pose.z,
              agent.rotation,
              agent.kind,
              surf.deckY,
              walker ? surf.agentY : undefined,
            ) &&
            roomAt(agent, agent.kind, pose.x, pose.z, agent.rotation, 0.12, false, surf.agentY)
          ) {
            commitAgentPose(
              agent,
              MODE_LANE,
              dId,
              backS,
              pose.x,
              pose.z,
              agent.rotation,
              -1,
              -1,
              0,
              surf.agentY,
            );
            if (walker && signalPhase) {
              if (signalNode[lane.toNode]) {
                const liveMask = walkerOnOwnNodeCarriagewayMask(agent, lane.toNode);
                if (liveMask !== 0) {
                  activeCrosswalkAxisMask[lane.toNode] =
                    activeCrosswalkAxisMask[lane.toNode]! | liveMask;
                }
              }
              if (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id)) {
                refreshPostCrosswalkOccupancy(agent);
              }
              if (signalNode[lane.fromNode] && lane.fromNode !== lane.toNode) {
                const liveFromMask = walkerOnOwnNodeCarriagewayMask(agent, lane.fromNode);
                if (liveFromMask !== 0) {
                  addPostCrosswalkNode(id, lane.fromNode);
                  activeCrosswalkAxisMask[lane.fromNode] =
                    activeCrosswalkAxisMask[lane.fromNode]! | liveFromMask;
                }
              }
            }
          }
        }
        continue;
      }
      const limitS = lane.isPerimeterExit
        ? lane.exitS
        : activeLink
          ? activeLink.fromS
          : lane.length;

      const chainMeta = samplePieceChain(lane.pieces, curS, pose, stepChainMeta);
      let vCurve = Number.isFinite(pose.vCap) ? pose.vCap : Infinity;
      if (Number.isFinite(chainMeta.vCapUpcoming)) {
        const approachV = Math.sqrt(
          chainMeta.vCapUpcoming ** 2 + 2 * SERVICE_BRAKE * chainMeta.distToNextCurve,
        );
        if (approachV < vCurve) vCurve = approachV;
      }
      if (activeLink) {
        const conn = routing.connectors[activeLink.connectorId]!;
        if (Number.isFinite(conn.minVCap)) {
          const dConn = Math.max(0, activeLink.fromS - curS);
          const connApproach = Math.sqrt(conn.minVCap ** 2 + 2 * SERVICE_BRAKE * dConn);
          if (connApproach < vCurve) vCurve = connApproach;
        }
      }

      const lookahead = Math.max(
        12,
        agent.speed * FOLLOW_TIME_HEADWAY +
          (agent.speed * agent.speed) / (2 * SERVICE_BRAKE) +
          dims.length,
      );
      const { bestGap, bestSpeed } = findLeaderAhead(
        leaderAheadContext,
        routing,
        id,
        agent.kind,
        dId,
        curS,
        activeLink,
        lookahead,
        stepLeaderOut,
      );
      let vFollow = Infinity;
      if (bestGap < Infinity) {
        const bt = SERVICE_BRAKE * FOLLOW_TIME_HEADWAY;
        vFollow = Math.max(
          0,
          Math.sqrt(
            Math.max(
              0,
              bt * bt + bestSpeed * bestSpeed + 2 * SERVICE_BRAKE * (bestGap - FOLLOW_MIN_GAP),
            ),
          ) - bt,
        );
      }

      let waitingAtRed = false;
      let vStop = Infinity;
      if (
        !committed &&
        isHeldBySignal(
          agent.kind,
          dId,
          curS,
          stopS,
          lane.toNode,
          activeLink,
          walker,
          agent.speed,
          dryFallback,
        )
      ) {
        waitingAtRed = true;
        vStop = Math.sqrt(2 * SERVICE_BRAKE * Math.max(0, stopS - curS));
      }

      const controlledTarget = activeLink !== null && isControlledNode(lane.toNode);
      const downstreamSignalHold =
        !walker &&
        activeLink !== null &&
        !isDownstreamSignalEntryClear(agent.kind, dId, activeLink);
      const commitS = activeLink
        ? Math.max(0.1, activeLink.fromS - dims.halfLength - 0.25)
        : limitS;
      const yieldS = Math.max(0.1, limitS - 0.05);
      let mustYield = false;
      if (!committed && !waitingAtRed && controlledTarget && activeLink) {
        if (
          curS >= commitS - 3.0 &&
          (!canEnterJunction(agent, lane.toNode, activeLink) ||
            yieldsToNodeWaiter(agent, lane.toNode, activeLink))
        ) {
          mustYield = true;
          const vY = Math.sqrt(2 * SERVICE_BRAKE * Math.max(0, commitS - curS));
          if (vY < vStop) vStop = vY;
        }
      } else if (!committed && !waitingAtRed && !controlledTarget && downstreamSignalHold) {
        if (curS >= yieldS - 3.0) {
          const vY = Math.sqrt(2 * SERVICE_BRAKE * Math.max(0, yieldS - curS));
          if (vY < vStop) vStop = vY;
        }
      }

      const laneCruise =
        !waitAtCrossing && walker
          ? committed
            ? Math.max(cruise, slotApproachSpeed[id]!)
            : dryFallback && curS >= stopS - 3.0
              ? Math.max(cruise, 1.15)
              : cruise
          : cruise;
      const targetSpeed = Math.min(laneCruise, vCurve, vFollow, vStop);
      agent.targetSpeed = targetSpeed;
      agent.speed = clamp(
        agent.speed + clamp(targetSpeed - agent.speed, -SERVICE_BRAKE * dt, ACCEL_RATE * dt),
        0,
        7,
      );

      let budget = Math.min(LANE_STEP_CAP_METRES, agent.speed * dt);
      if (waitingAtRed) {
        if (curS + budget >= stopS) {
          budget = Math.max(0, stopS - curS);
          agent.speed = 0;
        }
      }
      if (mustYield && activeLink) {
        if (curS + budget >= commitS && curS <= commitS + 0.5) {
          budget = Math.max(0, commitS - curS);
          agent.speed = 0;
        }
      } else if (!committed && !waitingAtRed && !controlledTarget && downstreamSignalHold) {
        if (curS + budget >= yieldS && curS <= yieldS + 0.5) {
          budget = Math.max(0, yieldS - curS);
          agent.speed = 0;
        }
      }

      if (budget <= 1e-5) {
        noteLaneWait(
          agent,
          curS,
          minBackS,
          waitingAtRed || waitAtCrossing || downstreamSignalHold,
          false,
        );
        continue;
      }

      const laneEdgeIdx = dId >> 1;
      const laneRoadY = roadRenderYByEdge[laneEdgeIdx] ?? 0.02;
      const laneLayer = roadLayerByEdge[laneEdgeIdx] ?? 0;
      const nextS = sampleMovement(agent, lane, curS, curS + budget, limitS);
      if (nextS === null) {
        agent.speed = Math.max(0, agent.speed - 9 * dt);
        noteLaneWait(agent, curS, minBackS, waitingAtRed || waitAtCrossing, true);
        continue;
      }
      if (nextS < limitS) {
        const canWalkerAdvanceLaneStep = (
          candX: number,
          candZ: number,
          candHeading: number,
        ): boolean => {
          if (!walker || !signalPhase) return true;
          if (signalNode[lane.toNode]) {
            if (activeLink) {
              const curRoadMask = walkerOnCarriagewayMask(agent, lane.toNode);
              const nextMask = walkerPoseCarriagewayMask(
                agent.kind,
                candX,
                candZ,
                candHeading,
                laneRoadY,
                laneLayer,
                lane.toNode,
              );
              const addedMask = nextMask & ~curRoadMask;
              if (addedMask !== 0) {
                const cw = crosswalkProfile(agent.kind, activeLink.connectorId, lane.toNode);
                const checkMask = curRoadMask === 0 ? addedMask | cw.mask : addedMask;
                if (
                  !isConnCrosswalkWindowOpen(
                    id,
                    lane.toNode,
                    activeLink.connectorId,
                    0,
                    agent.speed,
                    cw,
                    checkMask,
                    Math.max(dims.halfLength, cw.clearDistance),
                  )
                ) {
                  return false;
                }
              }
            } else if (
              !isWalkerSignalAxisStepAllowed(
                agent,
                lane.toNode,
                candX,
                candZ,
                candHeading,
                laneRoadY,
                laneLayer,
              )
            ) {
              return false;
            }
          }
          if (
            signalNode[lane.fromNode] &&
            lane.fromNode !== lane.toNode &&
            !isWalkerSignalAxisStepAllowed(
              agent,
              lane.fromNode,
              candX,
              candZ,
              candHeading,
              laneRoadY,
              laneLayer,
            )
          ) {
            return false;
          }
          return true;
        };
        let pendingCommit = false;
        if (!committed && controlledTarget && activeLink && nextS > commitS) {
          const allowCross =
            !waitingAtRed &&
            canEnterJunction(agent, lane.toNode, activeLink) &&
            !yieldsToNodeWaiter(agent, lane.toNode, activeLink);
          if (allowCross) {
            pendingCommit = true;
          } else {
            let blockedBySignalStep = false;
            const approachS =
              commitS > curS + 1e-4 ? sampleMovement(agent, lane, curS, commitS) : null;
            if (approachS !== null) {
              const heading = stepHeading(agent.rotation, pose.angle, walker);
              const surf = movementSurface;
              const laneStepSignalAllowed = canWalkerAdvanceLaneStep(pose.x, pose.z, heading);
              blockedBySignalStep = !laneStepSignalAllowed;
              if (
                laneStepSignalAllowed &&
                isElevatedLaneIntervalSupported(
                  agent.kind,
                  lane,
                  curS,
                  approachS,
                  agent.rotation,
                  heading,
                  laneRoadY,
                  laneLayer,
                ) &&
                safeAt(
                  pose.x,
                  pose.z,
                  heading,
                  agent.kind,
                  surf.deckY,
                  walker ? surf.agentY : undefined,
                ) &&
                roomAt(agent, agent.kind, pose.x, pose.z, heading, 0.12, false, surf.agentY)
              ) {
                commitAgentPose(
                  agent,
                  MODE_LANE,
                  dId,
                  approachS,
                  pose.x,
                  pose.z,
                  heading,
                  -1,
                  -1,
                  0,
                  surf.agentY,
                );
                if (walker && (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id))) {
                  refreshPostCrosswalkOccupancy(agent);
                }
                if (walker && signalNode[lane.toNode]) {
                  const liveMask = walkerOnOwnNodeCarriagewayMask(agent, lane.toNode);
                  if (liveMask !== 0) {
                    activeCrosswalkAxisMask[lane.toNode] =
                      activeCrosswalkAxisMask[lane.toNode]! | liveMask;
                  }
                }
                if (walker && signalNode[lane.fromNode] && lane.fromNode !== lane.toNode) {
                  const liveFromMask = walkerOnOwnNodeCarriagewayMask(agent, lane.fromNode);
                  if (liveFromMask !== 0) {
                    addPostCrosswalkNode(id, lane.fromNode);
                    activeCrosswalkAxisMask[lane.fromNode] =
                      activeCrosswalkAxisMask[lane.fromNode]! | liveFromMask;
                  }
                }
              }
            }
            agent.speed = Math.max(0, agent.speed - 9 * dt);
            noteLaneWait(
              agent,
              curS,
              minBackS,
              waitingAtRed || waitAtCrossing || blockedBySignalStep,
              false,
            );
            continue;
          }
        }
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        if (!canWalkerAdvanceLaneStep(pose.x, pose.z, heading)) {
          if (committed) {
            clearCommittedJunction(agent);
            committed = false;
          }
          agent.targetSpeed = 0;
          agent.speed = 0;
          noteLaneWait(agent, curS, minBackS, true, false);
          continue;
        }
        const surf = movementSurface;
        if (
          isElevatedLaneIntervalSupported(
            agent.kind,
            lane,
            curS,
            nextS,
            agent.rotation,
            heading,
            laneRoadY,
            laneLayer,
          ) &&
          safeAt(
            pose.x,
            pose.z,
            heading,
            agent.kind,
            surf.deckY,
            walker ? surf.agentY : undefined,
          ) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading, 0.12, false, surf.agentY)
        ) {
          if (pendingCommit && activeLink) {
            setCommittedJunction(agent, lane.toNode, activeLink.connectorId);
            lockCrosswalkPace(id, agent.kind, lane.toNode, activeLink, walker, dryFallback);
            committed = true;
          }
          commitAgentPose(
            agent,
            MODE_LANE,
            dId,
            nextS,
            pose.x,
            pose.z,
            heading,
            -1,
            -1,
            0,
            surf.agentY,
          );
          slotWaitTicks[id] = 0;
          if (walker && (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id))) {
            refreshPostCrosswalkOccupancy(agent);
          }
          if (walker && !activeLink) {
            recordWalkerLaneSignalOccupancy(agent, lane.fromNode, lane.toNode);
          } else {
            if (walker && signalNode[lane.toNode]) {
              const liveMask = walkerOnOwnNodeCarriagewayMask(agent, lane.toNode);
              if (liveMask !== 0) {
                activeCrosswalkAxisMask[lane.toNode] =
                  activeCrosswalkAxisMask[lane.toNode]! |
                  liveMask |
                  (committed && activeLink
                    ? crosswalkProfile(agent.kind, activeLink.connectorId, lane.toNode).mask
                    : 0);
              }
            }
            if (walker && signalNode[lane.fromNode] && lane.fromNode !== lane.toNode) {
              const liveFromMask = walkerOnOwnNodeCarriagewayMask(agent, lane.fromNode);
              if (liveFromMask !== 0) {
                addPostCrosswalkNode(id, lane.fromNode);
                activeCrosswalkAxisMask[lane.fromNode] =
                  activeCrosswalkAxisMask[lane.fromNode]! | liveFromMask;
              }
            }
          }
        } else {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, waitingAtRed || waitAtCrossing, true);
        }
        continue;
      }

      // Reached limitS
      if (lane.isPerimeterExit) {
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        if (
          walker &&
          signalPhase &&
          !areWalkerLaneSignalEndpointsAllowed(
            agent,
            lane.fromNode,
            lane.toNode,
            pose.x,
            pose.z,
            heading,
            laneRoadY,
            laneLayer,
          )
        ) {
          agent.targetSpeed = 0;
          agent.speed = 0;
          noteLaneWait(agent, curS, minBackS, true, false);
          continue;
        }
        const surf = movementSurface;
        if (
          isElevatedLaneIntervalSupported(
            agent.kind,
            lane,
            curS,
            lane.exitS,
            agent.rotation,
            heading,
            laneRoadY,
            laneLayer,
          ) &&
          safeAt(
            pose.x,
            pose.z,
            heading,
            agent.kind,
            surf.deckY,
            walker ? surf.agentY : undefined,
          ) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading, 0.12, false, surf.agentY)
        ) {
          commitAgentPose(
            agent,
            MODE_EXIT_FADE,
            dId,
            lane.exitS,
            pose.x,
            pose.z,
            heading,
            -1,
            -1,
            0,
            surf.agentY,
          );
          agent.ending = true;
          slotWaitTicks[id] = 0;
          slotYieldTicks[id] = 0;
          if (walker && (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id))) {
            refreshPostCrosswalkOccupancy(agent);
          }
          if (walker) {
            recordWalkerLaneSignalOccupancy(agent, lane.fromNode, lane.toNode);
          }
        } else {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, false, true);
        }
        continue;
      }

      if (!activeLink) {
        if (walker && !includeEstimatedSidewalks) {
          commitAgentPose(agent, MODE_EXIT_FADE, dId, curS, agent.x, agent.z, agent.rotation);
          agent.ending = true;
          slotWaitTicks[id] = 0;
          slotYieldTicks[id] = 0;
          continue;
        }
        agent.speed = 0;
        noteLaneWait(agent, curS, minBackS, false, false);
        continue;
      }

      if (
        !committed &&
        (waitingAtRed ||
          !canEnterJunction(agent, lane.toNode, activeLink) ||
          (controlledTarget && yieldsToNodeWaiter(agent, lane.toNode, activeLink)))
      ) {
        agent.speed = Math.max(0, agent.speed - 9 * dt);
        noteLaneWait(agent, curS, minBackS, waitingAtRed || downstreamSignalHold, false);
        continue;
      }

      const conn = routing.connectors[activeLink.connectorId]!;
      const nextLane = kr.lanes[activeLink.toDId]!;
      const rem = sampleMovement(agent, conn, 0, nextS - limitS);
      if (rem === null) {
        agent.speed = Math.max(0, agent.speed - 9 * dt);
        noteLaneWait(agent, curS, minBackS, waitAtCrossing, true);
        continue;
      }
      if (rem < conn.length) {
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        const curRoadMask = walker ? walkerOnCarriagewayMask(agent, lane.toNode) : 0;
        const remDeck = resolveConnectorExpectedDeck(
          conn.fromEdgeId,
          conn.toEdgeId,
          conn.length > 0 ? rem / conn.length : 0,
          connStepDeckOut,
        );
        const entryMask = walker
          ? walkerPoseCarriagewayMask(
              agent.kind,
              pose.x,
              pose.z,
              heading,
              remDeck.expectedRoadY,
              remDeck.expectedLayer,
              lane.toNode,
            )
          : 0;
        const addedMask = entryMask & ~curRoadMask;
        if (walker && signalPhase && signalNode[lane.toNode] && addedMask !== 0) {
          const cw = crosswalkProfile(agent.kind, activeLink.connectorId, lane.toNode);
          const checkMask = curRoadMask === 0 ? addedMask | cw.mask : addedMask;
          if (
            !isConnCrosswalkWindowOpen(
              id,
              lane.toNode,
              activeLink.connectorId,
              rem,
              agent.speed,
              cw,
              checkMask,
              Math.min(conn.length, rem + dims.halfLength),
            )
          ) {
            clearCommittedJunction(agent);
            agent.targetSpeed = 0;
            agent.speed = 0;
            noteLaneWait(agent, curS, minBackS, true, false);
            continue;
          }
        }
        const alreadyCrossedLaneAxis = signalNode[lane.toNode] ? curRoadMask : 0;
        if (
          walker &&
          signalPhase &&
          (!areWalkerLaneSignalEndpointsAllowed(
            agent,
            lane.fromNode,
            -1,
            pose.x,
            pose.z,
            heading,
            remDeck.expectedRoadY,
            remDeck.expectedLayer,
            lane.toNode,
            lane.edgeId,
            alreadyCrossedLaneAxis,
          ) ||
            !areWalkerLaneSignalEndpointsAllowed(
              agent,
              nextLane.fromNode,
              nextLane.toNode,
              pose.x,
              pose.z,
              heading,
              remDeck.expectedRoadY,
              remDeck.expectedLayer,
              lane.toNode,
              nextLane.edgeId,
              alreadyCrossedLaneAxis,
            ))
        ) {
          clearCommittedJunction(agent);
          agent.targetSpeed = 0;
          agent.speed = 0;
          noteLaneWait(agent, curS, minBackS, true, false);
          continue;
        }
        const surf = movementSurface;
        const totalStep = Math.max(1e-6, limitS - curS + rem);
        const headingAtLimit = wrapAngle(
          agent.rotation + wrapAngle(heading - agent.rotation) * ((limitS - curS) / totalStep),
        );
        if (
          isElevatedLaneIntervalSupported(
            agent.kind,
            lane,
            curS,
            limitS,
            agent.rotation,
            headingAtLimit,
            laneRoadY,
            laneLayer,
          ) &&
          isElevatedConnectorIntervalSupported(
            agent.kind,
            activeLink.connectorId,
            0,
            rem,
            headingAtLimit,
            heading,
          ) &&
          safeAt(
            pose.x,
            pose.z,
            heading,
            agent.kind,
            surf.deckY,
            walker ? surf.agentY : undefined,
          ) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading, 0.12, false, surf.agentY)
        ) {
          if (!committed) {
            setCommittedJunction(agent, lane.toNode, activeLink.connectorId);
            lockCrosswalkPace(id, agent.kind, lane.toNode, activeLink, walker, dryFallback);
          }
          slotConnHeld[id] = 0;
          slotConnHeldMask[id] = 0;
          slotConnOnRoad[id] = entryMask;
          slotConnTouchedRoad[id] = curRoadMask !== 0 || entryMask !== 0 ? 1 : 0;
          if (walker && lane.toNode >= 0) {
            if (entryMask !== 0) {
              activeCrosswalkAxisMask[lane.toNode] =
                activeCrosswalkAxisMask[lane.toNode]! | entryMask;
            }
            const cw = crosswalkProfile(agent.kind, activeLink.connectorId, lane.toNode);
            if (cw.mask !== 0 && (entryMask !== 0 || rem < cw.clearDistance + 0.05)) {
              activeCrosswalkAxisMask[lane.toNode] =
                activeCrosswalkAxisMask[lane.toNode]! | cw.mask;
            }
          }
          slotWaitTicks[id] = 0;
          commitAgentPose(
            agent,
            MODE_CONN,
            dId,
            rem,
            pose.x,
            pose.z,
            heading,
            activeLink.connectorId,
            activeLink.toDId,
            activeLink.entryS,
            surf.agentY,
          );
          if (walker && (slotPostCrossNode[id]! >= 0 || extraPostCrossNodes.has(id))) {
            refreshPostCrosswalkOccupancy(agent);
          }
          if (walker) {
            recordWalkerLaneSignalOccupancy(
              agent,
              lane.fromNode,
              -1,
              lane.toNode,
              lane.edgeId,
              false,
            );
            recordWalkerLaneSignalOccupancy(
              agent,
              nextLane.fromNode,
              nextLane.toNode,
              lane.toNode,
              nextLane.edgeId,
              false,
            );
          }
        } else {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, waitAtCrossing, true);
        }
      } else {
        const landedS = Math.min(nextLane.length, activeLink.entryS + (rem - conn.length));
        samplePieceChain(nextLane.pieces, landedS, pose, discardChainMeta);
        const rawHeading = stepHeading(agent.rotation, pose.angle, walker);
        const curRoadMask = walker ? walkerOnCarriagewayMask(agent, lane.toNode) : 0;
        const alreadyCrossedLaneAxis = signalNode[lane.toNode] ? curRoadMask : 0;
        const cwFastExit =
          walker && signalPhase && signalNode[lane.toNode]
            ? crosswalkProfile(agent.kind, activeLink.connectorId, lane.toNode)
            : { mask: 0, clearDistance: 0, lastBoxHitS: 0 };
        const fastLandingSignalAllowed = (
          candX: number,
          candZ: number,
          candHeading: number,
          candRoadY: number,
          candLayer: number,
        ): boolean => {
          const ev = evaluateWalkerConnExitSignal(
            agent,
            lane.toNode,
            activeLink.connectorId,
            conn.length,
            curRoadMask,
            cwFastExit,
            conn.length,
            nextLane,
            candX,
            candZ,
            candHeading,
            candRoadY,
            candLayer,
            alreadyCrossedLaneAxis,
          );
          if (!ev.cNodeOpen || !ev.endpointsAllowed) return false;
          return areWalkerLaneSignalEndpointsAllowed(
            agent,
            lane.fromNode,
            -1,
            candX,
            candZ,
            candHeading,
            candRoadY,
            candLayer,
            lane.toNode,
            -1,
            alreadyCrossedLaneAxis,
          );
        };
        let landing = resolveConnectorLandingPose(
          agent,
          nextLane,
          activeLink.toDId,
          activeLink.entryS,
          landedS,
          rawHeading,
          pose,
          signalPhase,
          Math.max(0, limitS - curS) + conn.length,
          walker && signalPhase ? fastLandingSignalAllowed : undefined,
        );
        if (!landing) {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, waitAtCrossing, true);
          continue;
        }
        if (
          walker &&
          signalPhase &&
          !fastLandingSignalAllowed(
            pose.x,
            pose.z,
            landing.heading,
            landing.landRoadY,
            landing.landLayer,
          ) &&
          landing.clampedLandedS > activeLink.entryS + 1e-4
        ) {
          samplePieceChain(nextLane.pieces, activeLink.entryS, pose, discardChainMeta);
          const exactRawHeading = stepHeading(agent.rotation, pose.angle, walker);
          const exactLanding = resolveConnectorLandingPose(
            agent,
            nextLane,
            activeLink.toDId,
            activeLink.entryS,
            activeLink.entryS,
            exactRawHeading,
            pose,
            signalPhase,
            Math.max(0, limitS - curS) + conn.length,
          );
          if (!exactLanding) {
            agent.speed = Math.max(0, agent.speed - 9 * dt);
            noteLaneWait(agent, curS, minBackS, waitAtCrossing, true);
            continue;
          }
          landing = { ...exactLanding, clampedAtSignalStop: true };
        }
        if (
          walker &&
          signalPhase &&
          !fastLandingSignalAllowed(
            pose.x,
            pose.z,
            landing.heading,
            landing.landRoadY,
            landing.landLayer,
          )
        ) {
          clearCommittedJunction(agent);
          agent.targetSpeed = 0;
          agent.speed = 0;
          noteLaneWait(agent, curS, minBackS, true, false);
          continue;
        }
        const laneSpan = Math.max(0, limitS - curS);
        const landedAdvance = Math.max(0, landing.clampedLandedS - activeLink.entryS);
        const totalSpan = Math.max(1e-6, laneSpan + conn.length + landedAdvance);
        const headingAtLimit = wrapAngle(
          agent.rotation + wrapAngle(landing.heading - agent.rotation) * (laneSpan / totalSpan),
        );
        const headingAtConnEnd = wrapAngle(
          agent.rotation +
            wrapAngle(landing.heading - agent.rotation) * ((laneSpan + conn.length) / totalSpan),
        );
        if (
          !isElevatedLaneIntervalSupported(
            agent.kind,
            lane,
            curS,
            limitS,
            agent.rotation,
            headingAtLimit,
            laneRoadY,
            laneLayer,
          ) ||
          !isElevatedConnectorIntervalSupported(
            agent.kind,
            activeLink.connectorId,
            0,
            conn.length,
            headingAtLimit,
            headingAtConnEnd,
          )
        ) {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, waitAtCrossing, true);
          continue;
        }
        if (tryLandFromConnector(agent, lane.toNode, nextLane, activeLink.toDId, landing, pose)) {
          if (walker) {
            recordWalkerLaneSignalOccupancy(agent, lane.fromNode, -1, lane.toNode, -1, true);
          }
        } else {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, waitAtCrossing, true);
        }
      }
    }
    for (const agent of agents) {
      agent.waitTicks = agent.active ? slotWaitTicks[agent.id]! : 0;
    }
  };

  const syncAgentDiagnostics = () => {
    let activeCount = 0;
    for (const agent of agents) {
      if (agent.active && agent.fade >= 0.05) activeCount += 1;
    }
    diagnostics.agentCount = agents.length;
    diagnostics.activeAgentCount = activeCount;
  };

  return {
    graph,
    agents,
    get clock() {
      return clock;
    },
    get diagnostics() {
      return diagnostics;
    },
    update(dt, settings = {}) {
      if (disposed) return;
      includeEstimatedSidewalks = !settings.hideEstimatedSidewalks;
      const prevRouting = routing;
      const targetBundle = !includeEstimatedSidewalks
        ? (confidenceBundle ??= getOrBuildRoutingBundle(null, false))
        : normalBundle;
      const routingChanged = targetBundle.routing !== routing;
      if (routingChanged) {
        routing = targetBundle.routing;
        getCoreDirectedIds = targetBundle.getCoreDirectedIds;
        safeAt = targetBundle.safeAt;
        resetWalkerSupportCache();
      }
      if (Number.isFinite(settings.density)) density = clamp(settings.density!, 0, 1);
      requestedTier = settings.tier ?? requestedTier;
      fps = Number.isFinite(settings.fps) ? clamp(settings.fps!, 1, 240) : fps;
      const tier =
        fps < 24
          ? "low"
          : requestedTier === "ultra" && fps < 40
            ? "high"
            : requestedTier === "high" && fps < 40
              ? "mid"
              : requestedTier;
      if (tier !== populatedTier || (density > 0 && agents.length === 0)) {
        diagnostics.tier = tier;
        populate(tier);
      } else if (
        routingChanged &&
        density > 0 &&
        unplacedPedestrians.length > 0 &&
        routing.forKind("pedestrian").spawnableDIds.length > 0
      ) {
        const survivorCount = agents.length;
        let survivor = 0;
        let rank = 0;
        for (const agent of unplacedPedestrians) {
          // A deferred ID counts the retained slots preceding that roster request.
          while (survivor < agent.id) slotRosterRank[survivor++] = rank++;
          agent.id = agents.length;
          slotRosterRank[agent.id] = rank++;
          deactivateAgent(agent);
          agents.push(agent);
        }
        while (survivor < survivorCount) slotRosterRank[survivor++] = rank++;
        unplacedPedestrians.length = 0;
      }
      if (density === 0) agents.length = 0;
      if (routingChanged) {
        for (const agent of agents) {
          if (!agent.active) continue;
          const { id, kind, x, z, rotation } = agent;
          const mode = slotMode[id]!;
          const dId = slotDId[id]!;
          const onConnector = mode === MODE_CONN;
          const routeDId = onConnector ? slotTargetDId[id]! : dId;
          const kr = routing.forKind(kind);
          const lane = kr.lanes[routeDId];
          const walker = isWalkerKind(kind);
          if (
            !lane ||
            kr.suitableDir[routeDId] !== 1 ||
            ((!walker || onConnector) &&
              mode !== MODE_EXIT_FADE &&
              !lane.isPerimeterExit &&
              kr.continuable[routeDId] !== 1) ||
            !isWalkerLaneSupported(kind, routeDId)
          ) {
            deactivateAgent(agent);
            continue;
          }

          if (onConnector) {
            const previous = prevRouting.connectors[slotConnId[id]!];
            if (!previous) {
              deactivateAgent(agent);
              continue;
            }
            const links = kr.transitions[dId]!;
            const previousStart = previous.pieces[0]!;
            let matchedIdx = -1;
            for (let idx = 0; idx < links.length; idx++) {
              const candidate = links[idx]!;
              if (candidate.toDId !== routeDId) continue;
              const connector = routing.connectors[candidate.connectorId]!;
              const start = connector.pieces[0]!;
              if (
                Math.abs(connector.length - previous.length) <= 1e-3 &&
                Math.hypot(start.p0x - previousStart.p0x, start.p0z - previousStart.p0z) <= 1e-3 &&
                Math.hypot(connector.endX - previous.endX, connector.endZ - previous.endZ) <= 1e-3
              ) {
                matchedIdx = idx;
                break;
              }
            }
            const matched = matchedIdx >= 0 ? links[matchedIdx] : undefined;
            if (!matched || (walker && !isWalkerConnSupported(kind, matched.connectorId))) {
              deactivateAgent(agent);
              continue;
            }
            slotConnId[id] = matched.connectorId;
            slotTargetS[id] = matched.entryS;
            setPlannedLink(agent, dId, matchedIdx);
            agent.committedConnectorLength = routing.connectors[matched.connectorId]!.length;
            agent.committedConnectorCrosswalk =
              walker && isCrosswalkConnector(kind, matched.connectorId, slotConnNode[id]!);
          } else {
            samplePieceChain(lane.pieces, slotS[id]!, pose, discardChainMeta);
            const aligned = Math.hypot(pose.x - x, pose.z - z) <= 0.05;
            if (!aligned) {
              deactivateAgent(agent);
              continue;
            }
            if (mode === MODE_LANE) {
              if (slotConnNode[id]! >= 0) clearCommittedJunction(agent);
              const needsLink = kind !== "vendor" && !lane.isPerimeterExit;
              const index = needsLink && kr.continuable[dId] ? chooseLinkIndex(agent, dId) : -1;
              const departureS = lane.isPerimeterExit
                ? lane.exitS
                : kr.transitions[dId]![index]?.fromS;
              if (
                walker &&
                kind !== "vendor" &&
                (departureS === undefined || slotS[id]! > departureS + 1e-6)
              ) {
                setPlannedLink(agent, dId, -1);
                slotMode[id] = MODE_EXIT_FADE;
                agent.ending = true;
              } else {
                setPlannedLink(agent, dId, index);
              }
            }
          }

          const surface = resolveAgentSurface(
            kind,
            mode,
            dId,
            slotS[id]!,
            x,
            z,
            slotConnId[id]!,
            slotTargetDId[id]!,
          );
          if (!safeAt(x, z, rotation, kind, surface.deckY, walker ? surface.agentY : undefined)) {
            deactivateAgent(agent);
            continue;
          }
          if (walker && !includeEstimatedSidewalks) {
            const deck = walkerDeckForAgent(agent);
            if (
              !isElevatedStepSupported(
                kind,
                x,
                z,
                rotation,
                x,
                z,
                rotation,
                deck.expectedRoadY,
                deck.expectedLayer,
                onConnector,
              )
            ) {
              deactivateAgent(agent);
              continue;
            }
          }
          agent.y = surface.agentY;
        }
      }
      diagnostics.fps = fps;
      if (settings.visible === false || settings.speed === 0) {
        if (settings.visible === false) accumulator = 0;
        syncAgentDiagnostics();
        return;
      }
      const safeDt = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.25);
      accumulator += safeDt * (settings.speed === 4 ? 4 : 1);
      let steps = 0;
      while (accumulator + 1e-10 >= fixed && steps < 12) {
        step(fixed, settings);
        accumulator = Math.max(0, accumulator - fixed);
        clock += fixed;
        steps++;
      }
      syncAgentDiagnostics();
      diagnostics.simulatedSeconds = clock;
      if (accumulator >= fixed) {
        diagnostics.droppedCatchup += accumulator;
        accumulator = 0;
      }
    },
    dispose() {
      disposed = true;
      agents.length = 0;
      unplacedPedestrians.length = 0;
      slotMode.fill(MODE_DORMANT);
      slotConnNode.fill(-1);
      slotConnId.fill(-1);
      slotPostCrossNode.fill(-1);
      extraPostCrossNodes.clear();
      slotConnTouchedRoad.fill(0);
      slotConnOnRoad.fill(0);
      slotConnHeld.fill(0);
      slotConnHeldMask.fill(0);
      slotPlannedLink.fill(-1);
      diagnostics.agentCount = 0;
      diagnostics.activeAgentCount = 0;
    },
  };
}
