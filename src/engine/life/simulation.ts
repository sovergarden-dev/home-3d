import type { SurfaceGeometry, WorldData } from "@/world/schema";
import { surfaceBounds } from "@/world/geometry";
import { buildLifeGraph, type LifeGraph } from "./graph";
import {
  LIFE_DIMENSIONS,
  orientedBoxBounds,
  orientedBoxOverlapsPolygon,
  orientedBoxesSeparated,
  type LifeKind,
} from "./dimensions";
import {
  buildRoutingNetwork,
  isWalkerKind,
  samplePieceChain,
  type LanePoseOut,
  type RoutingNetwork,
  type TransitionLink,
} from "./routing";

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
}

export interface LifeDiagnostics {
  agentCount: number;
  simulatedSeconds: number;
  droppedCatchup: number;
  graphEnabled: boolean;
  disabledReason?: string;
  tier: LifeTier;
  fps: number;
  edgeTransitions?: number;
}

export interface LifeGenerationProfile {
  motorbikeToCarRatio: number;
  pedestriansPer100m: number;
  coreFocusRadius?: number;
  signalIntersection?: {
    centerX: number;
    centerZ: number;
    innerRadius: number;
  };
}

export type SignalLightState = "green" | "yellow" | "red";

export interface TrafficSignalPhase {
  phaseIndex: 0 | 1 | 2 | 3;
  ns: SignalLightState;
  ew: SignalLightState;
}

const SIGNAL_CYCLE_SECONDS = 24;

export function resolveTrafficSignalPhase(clockSeconds: number): TrafficSignalPhase {
  const t =
    (((Number.isFinite(clockSeconds) ? clockSeconds : 0) % SIGNAL_CYCLE_SECONDS) +
      SIGNAL_CYCLE_SECONDS) %
    SIGNAL_CYCLE_SECONDS;
  if (t < 10) return { phaseIndex: 0, ns: "green", ew: "red" };
  if (t < 12) return { phaseIndex: 1, ns: "yellow", ew: "red" };
  if (t < 22) return { phaseIndex: 2, ns: "red", ew: "green" };
  return { phaseIndex: 3, ns: "red", ew: "yellow" };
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
const fixed = 1 / 30;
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
  startJ = 0,
): boolean => {
  const dimsA = LIFE_DIMENSIONS[kindA];
  const dimsB = LIFE_DIMENSIONS[kindB];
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
  for (let i = 0; i < 4; i++) {
    const ax0 = cA.pts[i * 2]!;
    const az0 = cA.pts[i * 2 + 1]!;
    const ax1 = cA.pts[(i + 1) * 2]!;
    const az1 = cA.pts[(i + 1) * 2 + 1]!;
    const atx = cA.tans[i * 2]!;
    const atz = cA.tans[i * 2 + 1]!;
    for (let j = startJ; j < 4; j++) {
      const dSq = segSegDistSq(
        ax0,
        az0,
        ax1,
        az1,
        cB.pts[j * 2]!,
        cB.pts[j * 2 + 1]!,
        cB.pts[(j + 1) * 2]!,
        cB.pts[(j + 1) * 2 + 1]!,
      );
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

export function createLifeSimulation(
  world: WorldData,
  seed = 1,
  profile?: LifeGenerationProfile | undefined,
): LifeSimulation {
  const { roster, hasPedestrians, pedestriansPer100m } = buildLifeRoster(profile);
  const graph = buildLifeGraph(world);
  const agents: LifeAgent[] = [];
  const solids: SurfaceGeometry[] = [];
  for (const building of world.buildings) {
    if (!building.hidden) {
      solids.push(building.geometry);
      for (const part of building.parts ?? []) solids.push(part.geometry);
    }
  }
  for (const lot of world.lots) solids.push(lot.geometry);

  const solidBounds = solids.map((geometry) => {
    const rings = geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat();
    return {
      geometry,
      bounds: rings.some((ring) => ring.length > 0) ? surfaceBounds(geometry) : null,
    };
  });
  const gridCell = 24;
  const solidGrid = new Map<string, typeof solidBounds>();
  const unboundedSolids: typeof solidBounds = [];
  for (const entry of solidBounds) {
    if (!entry.bounds) {
      unboundedSolids.push(entry);
      continue;
    }
    const minGx = Math.floor(entry.bounds.minX / gridCell);
    const maxGx = Math.floor(entry.bounds.maxX / gridCell);
    const minGz = Math.floor(entry.bounds.minZ / gridCell);
    const maxGz = Math.floor(entry.bounds.maxZ / gridCell);
    for (let gx = minGx; gx <= maxGx; gx++) {
      for (let gz = minGz; gz <= maxGz; gz++) {
        const key = `${gx}:${gz}`;
        const bucket = solidGrid.get(key);
        if (bucket) bucket.push(entry);
        else solidGrid.set(key, [entry]);
      }
    }
  }

  const hitSolid = (
    entry: (typeof solidBounds)[number],
    x: number,
    z: number,
    rotation: number,
    halfLength: number,
    halfWidth: number,
    agentBounds: { minX: number; minZ: number; maxX: number; maxZ: number },
  ) => {
    if (isBoxDisjoint(entry.bounds, x, z, agentBounds.maxX - x, agentBounds.maxZ - z)) {
      return false;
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

  const safeAt = (x: number, z: number, rotation: number, kind: LifeKind) => {
    const dims = LIFE_DIMENSIONS[kind];
    const bounds = orientedBoxBounds(x, z, rotation, dims.halfLength, dims.halfWidth);
    for (const entry of unboundedSolids) {
      if (hitSolid(entry, x, z, rotation, dims.halfLength, dims.halfWidth, bounds)) return false;
    }
    const minGx = Math.floor(bounds.minX / gridCell);
    const maxGx = Math.floor(bounds.maxX / gridCell);
    const minGz = Math.floor(bounds.minZ / gridCell);
    const maxGz = Math.floor(bounds.maxZ / gridCell);
    for (let gx = minGx; gx <= maxGx; gx++) {
      for (let gz = minGz; gz <= maxGz; gz++) {
        const bucket = solidGrid.get(`${gx}:${gz}`);
        if (!bucket) continue;
        for (const entry of bucket) {
          if (hitSolid(entry, x, z, rotation, dims.halfLength, dims.halfWidth, bounds)) {
            return false;
          }
        }
      }
    }
    return true;
  };

  const coreRadius =
    profile?.coreFocusRadius &&
    Number.isFinite(profile.coreFocusRadius) &&
    profile.coreFocusRadius > 0
      ? profile.coreFocusRadius
      : null;

  const routing = buildRoutingNetwork(graph, safeAt, coreRadius);
  const precomputedKinds = new Set<LifeKind>([
    ...roster,
    hasPedestrians ? "pedestrian" : "bicycle",
  ]);
  for (const kind of precomputedKinds) routing.forKind(kind);

  const dCount = routing.dCount;
  const signalAxis = new Uint8Array(dCount); // 0 = none, 1 = ns, 2 = ew
  if (profile?.signalIntersection) {
    const { centerX, centerZ, innerRadius } = profile.signalIntersection;
    for (const edge of graph.edges) {
      if (edge.length < 14) continue;
      const fromNode = graph.nodes[edge.from]!;
      const toNode = graph.nodes[edge.to]!;
      const dFrom = Math.hypot(fromNode.x - centerX, fromNode.z - centerZ);
      const dTo = Math.hypot(toNode.x - centerX, toNode.z - centerZ);
      const axCode = Math.abs(toNode.z - fromNode.z) >= Math.abs(toNode.x - fromNode.x) ? 1 : 2;
      if (edge.direction !== "reverse" && dFrom > innerRadius && dTo <= innerRadius) {
        signalAxis[edge.id * 2] = axCode;
      }
      if (edge.direction !== "forward" && dTo > innerRadius && dFrom <= innerRadius) {
        signalAxis[edge.id * 2 + 1] = axCode;
      }
    }
  }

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

  const laneHead = new Int32Array(Math.max(1, dCount)).fill(-1);
  const laneNext = new Int32Array(caps.ultra).fill(-1);
  const gridHead = new Int32Array(AGENT_GRID_SIZE).fill(-1);
  const gridNext = new Int32Array(caps.ultra).fill(-1);
  const connNodeHead = new Int32Array(Math.max(1, graph.nodes.length)).fill(-1);
  const connNodeNext = new Int32Array(caps.ultra).fill(-1);
  const snapDId = new Int32Array(caps.ultra).fill(-1);
  const snapS = new Float32Array(caps.ultra);
  const snapSpeed = new Float32Array(caps.ultra);
  const nodeBestWaiter = new Int32Array(Math.max(1, graph.nodes.length)).fill(-1);
  const nodeBestWaitTicks = new Uint16Array(Math.max(1, graph.nodes.length));
  const isControlledNode = (node: number) =>
    routing.physicalDeg[node]! > 2 || routing.physicalDeg[node]! === 1;
  const insertAgentGrid = (id: number, x: number, z: number) => {
    const b = agentGridBucket(Math.floor(x / AGENT_GRID_CELL), Math.floor(z / AGENT_GRID_CELL));
    gridNext[id] = gridHead[b]!;
    gridHead[b] = id;
  };

  const coreDirectedIds = new Map<LifeKind, number[]>();
  if (coreRadius !== null) {
    for (const kind of precomputedKinds) {
      const kr = routing.forKind(kind);
      const list: number[] = [];
      for (const dId of kr.spawnableDIds) {
        const edge = graph.edges[kr.lanes[dId]!.edgeId]!;
        const fn = graph.nodes[edge.from]!;
        const tn = graph.nodes[edge.to]!;
        if (Math.hypot((fn.x + tn.x) * 0.5, (fn.z + tn.z) * 0.5) <= coreRadius) {
          list.push(dId);
        }
      }
      coreDirectedIds.set(kind, list);
    }
  }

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
  let requestedTier: LifeTier = "mid";
  let populatedTier: LifeTier | null = null;
  let fps = 60;

  const diagnostics: LifeDiagnostics = {
    agentCount: 0,
    simulatedSeconds: 0,
    droppedCatchup: 0,
    graphEnabled: graph.enabled,
    tier: "mid",
    fps: 60,
    edgeTransitions: 0,
  };
  if (graph.disabledReason) diagnostics.disabledReason = graph.disabledReason;

  const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };

  const roomAt = (
    agent: LifeAgent | null,
    kind: LifeKind,
    x: number,
    z: number,
    rotation: number,
    minGap = 0.12,
    ignoreMoving = false,
  ) => {
    const dims = LIFE_DIMENSIONS[kind];
    const radiusSelf = lifeRadius(kind);
    const cgx = Math.floor(x / AGENT_GRID_CELL);
    const cgz = Math.floor(z / AGENT_GRID_CELL);
    for (let dxCell = -1; dxCell <= 1; dxCell++) {
      for (let dzCell = -1; dzCell <= 1; dzCell++) {
        for (
          let o = gridHead[agentGridBucket(cgx + dxCell, cgz + dzCell)]!;
          o !== -1;
          o = gridNext[o]!
        ) {
          const other = agents[o]!;
          if (other === agent || !other.active) continue;
          if (ignoreMoving && other.speed > 0.35) continue;
          const otherDims = LIFE_DIMENSIONS[other.kind];
          const reach = radiusSelf + lifeRadius(other.kind) + minGap;
          const dx = other.x - x;
          const dz = other.z - z;
          if (Math.abs(dx) >= reach || Math.abs(dz) >= reach) continue;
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
    if (mode === MODE_CONN && connId >= 0) {
      const lane = routing.forKind(agent.kind).lanes[dId]!;
      agent.junction = lane.toNode;
    } else {
      agent.junction = -1;
      syncPublicEdgeDist(agent, dId, sMeters);
    }
  };

  const spawnAtPortal = (agent: LifeAgent): boolean => {
    const kr = routing.forKind(agent.kind);
    const portals = kr.entryDIds;
    if (portals.length === 0) return false;

    const startIdx = Math.floor(random() * portals.length);
    for (let t = 0; t < portals.length; t++) {
      const dId = portals[(startIdx + t) % portals.length]!;
      const lane = kr.lanes[dId]!;
      const entryS = lane.portalEntryS;
      samplePieceChain(lane.pieces, entryS, pose);
      if (!safeAt(pose.x, pose.z, pose.angle, agent.kind)) continue;
      if (!roomAt(agent, agent.kind, pose.x, pose.z, pose.angle, 0.35)) continue;

      agent.active = true;
      agent.fade = 0.05;
      agent.speed = 0;
      agent.targetSpeed = 0;
      agent.ending = false;
      slotRetire[agent.id] = 0;
      slotWaitTicks[agent.id] = 0;
      slotYieldTicks[agent.id] = 0;
      slotConnNode[agent.id] = -1;
      slotPlannedLink[agent.id] = lane.isPerimeterExit ? -1 : chooseLinkIndex(agent, dId);
      commitAgentPose(agent, MODE_LANE, dId, entryS, pose.x, pose.z, pose.angle);
      insertAgentGrid(agent.id, pose.x, pose.z);
      return true;
    }
    return false;
  };

  const placeInitial = (agent: LifeAgent): boolean => {
    const kr = routing.forKind(agent.kind);
    const pool = kr.spawnableDIds;
    if (pool.length === 0) return false;
    const corePool = coreDirectedIds.get(agent.kind) ?? pool;
    const tries = Math.max(32, pool.length * 2);
    const coreBudget = Math.floor(tries * 0.85);

    for (let t = 0; t < tries; t++) {
      const useCore = corePool.length > 0 && t < coreBudget;
      const dId = useCore
        ? corePool[Math.floor(random() * corePool.length)]!
        : pool[Math.floor(random() * pool.length)]!;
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
      samplePieceChain(lane.pieces, sMeters, pose);
      if (!safeAt(pose.x, pose.z, pose.angle, agent.kind)) continue;
      if (!roomAt(agent, agent.kind, pose.x, pose.z, pose.angle)) continue;

      agent.active = true;
      agent.fade = 1;
      agent.speed = 0;
      agent.targetSpeed = 0;
      agent.ending = false;
      slotRetire[agent.id] = 0;
      slotWaitTicks[agent.id] = 0;
      slotYieldTicks[agent.id] = 0;
      slotConnNode[agent.id] = -1;
      slotPlannedLink[agent.id] =
        agent.kind === "vendor" || lane.isPerimeterExit ? -1 : chooseLinkIndex(agent, dId);
      commitAgentPose(agent, MODE_LANE, dId, sMeters, pose.x, pose.z, pose.angle);
      insertAgentGrid(agent.id, pose.x, pose.z);
      return true;
    }
    slotMode[agent.id] = MODE_DORMANT;
    slotDormantTick[agent.id] = tickCount;
    agent.active = false;
    agent.fade = 0;
    return false;
  };

  const populate = (tier: LifeTier) => {
    agents.length = 0;
    gridHead.fill(-1);
    gridNext.fill(-1);
    slotMode.fill(MODE_DORMANT);
    slotPlannedLink.fill(-1);
    slotConnId.fill(-1);
    slotConnNode.fill(-1);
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
      };
      if (placeInitial(agent)) agents.push(agent);
    }
  };

  populate("mid");

  const schedule = (agent: LifeAgent, hour: number) =>
    agent.kind === "vendor"
      ? hour >= 6 && hour < 20
      : agent.kind === "chicken"
        ? hour >= 5 && hour < 18
        : !isAnimal(agent.kind) || (hour >= 5 && hour < 21);

  const isNextMedianClear = (kind: LifeKind, walker: boolean, link: TransitionLink): boolean => {
    if (walker) return true;
    const nextLane = routing.forKind(kind).lanes[link.toDId]!;
    if (
      nextLane.isPerimeterExit ||
      !isControlledNode(nextLane.toNode) ||
      nextLane.length >= Math.max(10.0, LIFE_DIMENSIONS[kind].length + 3.0)
    ) {
      return true;
    }
    for (let o = connNodeHead[nextLane.toNode]!; o !== -1; o = connNodeNext[o]!) {
      if (agents[o]!.active && !isWalkerKind(agents[o]!.kind)) return false;
    }
    return true;
  };

  const otherStartSeg = (o: number, otherConn: RoutingConnector, otherKind: LifeKind): number => {
    if (slotMode[o] !== MODE_CONN || otherConn.length <= 1e-4) return 0;
    const rearS = slotS[o]! - LIFE_DIMENSIONS[otherKind].halfLength - 0.5;
    if (rearS <= 0) return 0;
    return Math.min(3, Math.floor((4 * rearS) / otherConn.length));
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
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let o = gridHead[agentGridBucket(gx, gz)]!; o !== -1; o = gridNext[o]!) {
          if (o === agent.id) continue;
          const other = agents[o]!;
          if (!other.active) continue;
          if (slotConnNode[o] === node) continue;
          const otherConnId = slotConnId[o]!;
          if (slotConnNode[o]! < 0 || otherConnId < 0) continue;
          if (
            (slotMode[o] === MODE_CONN && slotTargetDId[o] === selfDId) ||
            (slotConnNode[o] === selfLane.fromNode && nextLaneTo !== selfLane.fromNode)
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

  const canEnterJunction = (agent: LifeAgent, node: number, link: TransitionLink): boolean => {
    if (!isControlledNode(node)) return true;
    const c = routing.connectors[link.connectorId]!;
    const walker = isWalkerKind(agent.kind);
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
      if (degNode === 1) return false;
      const other = agents[o]!;
      if (
        otherConnId === link.connectorId &&
        slotMode[o] === MODE_CONN &&
        isWalkerKind(other.kind) === walker &&
        other.speed > 0.25 &&
        slotWaitTicks[o]! === 0 &&
        slotS[o]! >= dims.halfLength + LIFE_DIMENSIONS[other.kind].halfLength + 1.2 &&
        (walker || targetLaneUsable >= dims.length + LIFE_DIMENSIONS[other.kind].length + 2.5)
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

    if (!roomAt(agent, agent.kind, c.endX, c.endZ, c.endAngle, walker ? 0.15 : 0.2)) {
      return false;
    }
    if (!isNextMedianClear(agent.kind, walker, link)) {
      return false;
    }
    return isCrossNodeClear(agent, node, link);
  };

  const leaderAhead = (
    agentId: number,
    agentKind: LifeKind,
    dId: number,
    s: number,
    link: TransitionLink | null,
    lookahead: number,
  ) => {
    const dims = LIFE_DIMENSIONS[agentKind];
    const walkerSelf = isWalkerKind(agentKind);
    let bestGap = Infinity;
    let bestSpeed = 0;
    const kr = routing.forKind(agentKind);
    const curLane = kr.lanes[dId]!;

    for (let o = laneHead[dId]!; o !== -1; o = laneNext[o]!) {
      if (o === agentId) continue;
      const otherKind = agents[o]!.kind;
      if (otherKind === "vendor" || isWalkerKind(otherKind) !== walkerSelf) continue;
      const ds = snapS[o]! - s;
      if (ds <= 0 || ds > lookahead) continue;
      const gap = ds - dims.halfLength - LIFE_DIMENSIONS[otherKind].halfLength;
      if (gap < bestGap) {
        bestGap = gap;
        bestSpeed = snapSpeed[o]!;
      }
    }

    if (link && !curLane.isPerimeterExit) {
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
          const gap = ds - dims.halfLength - LIFE_DIMENSIONS[otherKind].halfLength;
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
          const gap = ds - dims.halfLength - LIFE_DIMENSIONS[otherKind].halfLength;
          if (gap < bestGap) {
            bestGap = gap;
            bestSpeed = snapSpeed[o]!;
          }
        }
      }
    }
    return { bestGap, bestSpeed };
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
    if (skipWait) {
      slotWaitTicks[id] = 0;
      return;
    }
    const nextWait = Math.min(60000, slotWaitTicks[id]! + 1);
    slotWaitTicks[id] = nextWait;
    if (slotConnNode[id]! >= 0) {
      if (blockedBySpace && nextWait >= 30) {
        slotConnNode[id] = -1;
        slotConnId[id] = -1;
      }
      return;
    }
    if (nextWait < 45 || curS <= minBackS + 0.1) return;
    if (blockedBySpace) {
      slotYieldTicks[id] = 25;
      return;
    }
    const minForwardDot = -LIFE_DIMENSIONS[agent.kind].halfLength;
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
    const desired = Math.ceil(agents.length * density * timeDensity * (wet ? 0.85 : 1));
    const signalPhase =
      profile?.signalIntersection !== undefined ? resolveTrafficSignalPhase(clock) : null;

    if (dCount > 0) laneHead.fill(-1);
    gridHead.fill(-1);
    connNodeHead.fill(-1);
    nodeBestWaiter.fill(-1);
    nodeBestWaitTicks.fill(0);

    for (const agent of agents) {
      const id = agent.id;
      snapDId[id] = slotDId[id]!;
      snapS[id] = slotS[id]!;
      snapSpeed[id] = agent.speed;
      if (!agent.active) continue;
      insertAgentGrid(id, agent.x, agent.z);
      if (slotMode[id] === MODE_LANE && dCount > 0) {
        const dId = slotDId[id]!;
        laneNext[id] = laneHead[dId]!;
        laneHead[dId] = id;
      }
      if (
        (slotMode[id] === MODE_CONN || slotMode[id] === MODE_LANE) &&
        slotConnNode[id]! >= 0 &&
        slotConnId[id]! >= 0
      ) {
        const node = slotConnNode[id]!;
        connNodeNext[id] = connNodeHead[node]!;
        connNodeHead[node] = id;
      }
    }

    for (const agent of agents) {
      const id = agent.id;
      if (!agent.active || slotMode[id] !== MODE_LANE || dCount === 0) continue;
      if (agent.kind === "vendor" || slotConnNode[id]! >= 0) continue;
      const waitTicks = slotWaitTicks[id]!;
      if (waitTicks < 75) continue;

      const dId = slotDId[id]!;
      const kr = routing.forKind(agent.kind);
      const lane = kr.lanes[dId]!;
      if (lane.isPerimeterExit || !isControlledNode(lane.toNode)) continue;

      const curS = slotS[id]!;
      if (hasSameBandLeader(id, agent.kind, dId, curS)) continue;

      const walker = isWalkerKind(agent.kind);
      if (signalPhase && !walker && signalAxis[dId]! > 0) {
        const aspect = signalAxis[dId]! === 1 ? signalPhase.ns : signalPhase.ew;
        const stopS = Math.max(0.1, lane.stopLineS - LIFE_DIMENSIONS[agent.kind].halfLength - 0.25);
        if (
          curS <= stopS + 0.5 &&
          (aspect === "red" || (aspect === "yellow" && stopS - curS > 3.0))
        ) {
          continue;
        }
      }

      const list = kr.transitions[dId]!;
      let linkIdx = slotPlannedLink[id]!;
      if (linkIdx < 0 || linkIdx >= list.length) linkIdx = list.length > 0 ? 0 : -1;
      if (linkIdx < 0) continue;

      const planned = list[linkIdx]!;
      const commitS = Math.max(0.1, planned.fromS - LIFE_DIMENSIONS[agent.kind].halfLength - 0.25);
      if (curS < commitS - 3.0) continue;

      const exitPad = walker ? 0.15 : 0.2;
      const plannedConn = routing.connectors[planned.connectorId]!;
      let feasible =
        isNextMedianClear(agent.kind, walker, planned) &&
        roomAt(
          agent,
          agent.kind,
          plannedConn.endX,
          plannedConn.endZ,
          plannedConn.endAngle,
          exitPad,
          true,
        ) &&
        isCrossNodeClear(agent, lane.toNode, planned);
      if (!feasible && list.length > 1) {
        for (let alt = 1; alt < list.length; alt++) {
          const altLink = list[(linkIdx + alt) % list.length]!;
          const altConn = routing.connectors[altLink.connectorId]!;
          if (
            isNextMedianClear(agent.kind, walker, altLink) &&
            roomAt(
              agent,
              agent.kind,
              altConn.endX,
              altConn.endZ,
              altConn.endAngle,
              exitPad,
              true,
            ) &&
            isCrossNodeClear(agent, lane.toNode, altLink)
          ) {
            feasible = true;
            break;
          }
        }
      }
      if (feasible) {
        const node = lane.toNode;
        const prevBest = nodeBestWaiter[node]!;
        const prevTicks = nodeBestWaitTicks[node]!;
        if (prevBest < 0 || waitTicks > prevTicks || (waitTicks === prevTicks && id < prevBest)) {
          nodeBestWaiter[node] = id;
          nodeBestWaitTicks[node] = waitTicks;
        }
      }
    }

    for (const agent of agents) {
      const id = agent.id;
      const mode = slotMode[id]!;
      const eligible = agent.id < desired && schedule(agent, hour);
      const walker = isWalkerKind(agent.kind);

      if (agent.kind === "vendor") {
        if (!eligible) {
          agent.targetSpeed = 0;
          agent.speed = 0;
          agent.fade = Math.max(0, agent.fade - 5 * dt);
          if (agent.fade === 0 && agent.active) {
            agent.active = false;
            slotMode[id] = MODE_DORMANT;
            slotDormantTick[id] = tickCount;
          }
          continue;
        }
        if (!agent.active) {
          if (tickCount > slotDormantTick[id]!) placeInitial(agent);
          continue;
        }
        if (agent.fade < 0.01 && !roomAt(agent, agent.kind, agent.x, agent.z, agent.rotation)) {
          continue;
        }
        agent.fade = Math.min(1, agent.fade + dt * 3);
        continue;
      }

      if (!eligible) slotRetire[id] = 1;
      else if (mode === MODE_LANE || mode === MODE_CONN) slotRetire[id] = 0;

      if (mode === MODE_DORMANT || !agent.active) {
        if (eligible && tickCount > slotDormantTick[id]!) {
          spawnAtPortal(agent);
        }
        continue;
      }

      if (mode === MODE_EXIT_FADE) {
        agent.ending = true;
        agent.targetSpeed = 0;
        agent.speed = Math.max(0, agent.speed - 4 * dt);
        agent.fade = Math.max(0, agent.fade - 5 * dt);

        const dId = slotDId[id]!;
        const lane = routing.forKind(agent.kind).lanes[dId]!;
        const advance = Math.min(0.23, agent.speed * dt);
        const nextS = Math.min(lane.length, slotS[id]! + advance);
        samplePieceChain(lane.pieces, nextS, pose);
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        if (
          advance > 0 &&
          safeAt(pose.x, pose.z, heading, agent.kind) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading)
        ) {
          commitAgentPose(agent, MODE_EXIT_FADE, dId, nextS, pose.x, pose.z, heading);
        }

        if (agent.fade <= 0.001) {
          agent.active = false;
          agent.fade = 0;
          agent.ending = false;
          agent.speed = 0;
          agent.junction = -1;
          slotConnNode[id] = -1;
          slotConnId[id] = -1;
          slotMode[id] = MODE_DORMANT;
          slotDormantTick[id] = tickCount;
          slotWaitTicks[id] = 0;
          slotYieldTicks[id] = 0;
        }
        continue;
      }

      if (agent.fade < 0.01 && !roomAt(agent, agent.kind, agent.x, agent.z, agent.rotation)) {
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
      const waitAtCrossing =
        mode === MODE_LANE &&
        slotConnNode[id]! < 0 &&
        slotWaitTicks[id]! < 30 &&
        agent.kind === "pedestrian" &&
        Math.floor(clock + (agent.seed % 17)) % 15 < 3;
      const cruise = waitAtCrossing
        ? 0
        : base * (wet ? 0.78 : 1) * clamp(1 - (settings.floodLevel ?? 0) * 0.55, 0.2, 1);

      if (mode === MODE_CONN) {
        const cId = slotConnId[id]!;
        const conn = routing.connectors[cId]!;
        const curS = slotS[id]!;
        let wantSpeed = Math.min(cruise, conn.minVCap);
        const targetDId = slotTargetDId[id]!;
        const targetS = slotTargetS[id]!;

        const look = Math.max(6, conn.length - curS + 4);
        const cNode = slotConnNode[id]!;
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
        const budget = Math.min(0.233, agent.speed * dt);
        if (budget <= 1e-5) {
          slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
          continue;
        }

        const nextS = curS + budget;
        if (nextS < conn.length) {
          samplePieceChain(conn.pieces, nextS, pose);
          const heading = stepHeading(agent.rotation, pose.angle, walker);
          if (
            safeAt(pose.x, pose.z, heading, agent.kind) &&
            roomAt(agent, agent.kind, pose.x, pose.z, heading)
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
            );
            slotWaitTicks[id] = 0;
          } else {
            agent.speed = Math.max(0, agent.speed - 9 * dt);
            slotWaitTicks[id] = waitAtCrossing ? 0 : Math.min(60000, slotWaitTicks[id]! + 1);
          }
        } else {
          const residual = nextS - conn.length;
          const kr = routing.forKind(agent.kind);
          const nextLane = kr.lanes[targetDId]!;
          const landedS = Math.min(nextLane.length, targetS + residual);
          samplePieceChain(nextLane.pieces, landedS, pose);
          const heading = stepHeading(agent.rotation, pose.angle, walker);
          if (
            safeAt(pose.x, pose.z, heading, agent.kind) &&
            roomAt(agent, agent.kind, pose.x, pose.z, heading)
          ) {
            const prevEdge = slotDId[id]! >> 1;
            const nextEdge = targetDId >> 1;
            if (nextEdge !== prevEdge) {
              agent.transitions++;
              diagnostics.edgeTransitions!++;
            }
            slotConnNode[id] = -1;
            slotConnId[id] = -1;
            slotWaitTicks[id] = 0;
            if (nextLane.isPerimeterExit && landedS >= nextLane.exitS) {
              agent.ending = true;
              slotPlannedLink[id] = -1;
              commitAgentPose(agent, MODE_EXIT_FADE, targetDId, landedS, pose.x, pose.z, heading);
            } else {
              slotPlannedLink[id] = nextLane.isPerimeterExit
                ? -1
                : chooseLinkIndex(agent, targetDId);
              commitAgentPose(agent, MODE_LANE, targetDId, landedS, pose.x, pose.z, heading);
            }
          } else {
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
        slotPlannedLink[id] = linkIdx;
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

      if (
        !committed &&
        !lane.isPerimeterExit &&
        linkIdx >= 0 &&
        slotWaitTicks[id]! >= 30 &&
        list.length > 1
      ) {
        for (let alt = 1; alt < list.length; alt++) {
          const candIdx = (linkIdx + alt) % list.length;
          if (canEnterJunction(agent, lane.toNode, list[candIdx]!)) {
            linkIdx = candIdx;
            slotPlannedLink[id] = candIdx;
            break;
          }
        }
      }

      const activeLink = !lane.isPerimeterExit && linkIdx >= 0 ? list[linkIdx]! : null;
      committed =
        activeLink !== null &&
        isControlledNode(lane.toNode) &&
        slotConnNode[id] === lane.toNode &&
        slotConnId[id] === activeLink.connectorId;
      const minBackS = lane.length < 16 ? 0.2 : Math.max(0.2, lane.trimStart);
      if (!committed && slotYieldTicks[id]! > 0) {
        slotYieldTicks[id] = slotYieldTicks[id]! - 1;
        agent.targetSpeed = 0;
        agent.speed = 0;
        const backS = Math.max(minBackS, curS - 0.06);
        if (backS < curS - 1e-4) {
          samplePieceChain(lane.pieces, backS, pose);
          if (
            safeAt(pose.x, pose.z, agent.rotation, agent.kind) &&
            roomAt(agent, agent.kind, pose.x, pose.z, agent.rotation)
          ) {
            commitAgentPose(agent, MODE_LANE, dId, backS, pose.x, pose.z, agent.rotation);
          }
        }
        continue;
      }
      const limitS = lane.isPerimeterExit
        ? lane.exitS
        : activeLink
          ? activeLink.fromS
          : lane.length;

      const chainMeta = samplePieceChain(lane.pieces, curS, pose);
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
      const { bestGap, bestSpeed } = leaderAhead(id, agent.kind, dId, curS, activeLink, lookahead);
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
      const ax = signalAxis[dId]!;
      const stopS = Math.max(
        0.1,
        Math.min(lane.stopLineS, activeLink ? activeLink.fromS : lane.stopLineS) -
          dims.halfLength -
          0.25,
      );
      if (!committed && signalPhase && !walker && ax > 0) {
        const aspect = ax === 1 ? signalPhase.ns : signalPhase.ew;
        if (
          curS <= stopS + 0.5 &&
          (aspect === "red" || (aspect === "yellow" && stopS - curS > 3.0))
        ) {
          waitingAtRed = true;
          vStop = Math.sqrt(2 * SERVICE_BRAKE * Math.max(0, stopS - curS));
        }
      }

      const controlledTarget = activeLink !== null && isControlledNode(lane.toNode);
      const commitS = activeLink
        ? Math.max(0.1, activeLink.fromS - dims.halfLength - 0.25)
        : limitS;
      const nodeWaiter = controlledTarget ? nodeBestWaiter[lane.toNode]! : -1;
      let mustYield = false;
      if (!committed && !waitingAtRed && controlledTarget && activeLink) {
        if (
          curS >= commitS - 3.0 &&
          (!canEnterJunction(agent, lane.toNode, activeLink) ||
            (nodeWaiter >= 0 && nodeWaiter !== id))
        ) {
          mustYield = true;
          const vY = Math.sqrt(2 * SERVICE_BRAKE * Math.max(0, commitS - curS));
          if (vY < vStop) vStop = vY;
        }
      }

      const targetSpeed = Math.min(cruise, vCurve, vFollow, vStop);
      agent.targetSpeed = targetSpeed;
      agent.speed = clamp(
        agent.speed + clamp(targetSpeed - agent.speed, -SERVICE_BRAKE * dt, ACCEL_RATE * dt),
        0,
        7,
      );

      let budget = Math.min(0.233, agent.speed * dt);
      if (waitingAtRed && ax > 0) {
        if (curS + budget >= stopS && curS <= stopS + 0.5) {
          budget = Math.max(0, stopS - curS);
          agent.speed = 0;
        }
      }
      if (mustYield && activeLink) {
        if (curS + budget >= commitS && curS <= commitS + 0.5) {
          budget = Math.max(0, commitS - curS);
          agent.speed = 0;
        }
      }

      if (budget <= 1e-5) {
        noteLaneWait(agent, curS, minBackS, waitingAtRed || waitAtCrossing, false);
        continue;
      }

      const nextS = curS + budget;
      if (nextS < limitS) {
        if (!committed && controlledTarget && activeLink && nextS > commitS) {
          const allowCross =
            !waitingAtRed &&
            canEnterJunction(agent, lane.toNode, activeLink) &&
            (nodeWaiter < 0 || nodeWaiter === id);
          if (allowCross) {
            slotConnNode[id] = lane.toNode;
            slotConnId[id] = activeLink.connectorId;
            connNodeNext[id] = connNodeHead[lane.toNode]!;
            connNodeHead[lane.toNode] = id;
            committed = true;
          } else {
            if (commitS > curS + 1e-4) {
              samplePieceChain(lane.pieces, commitS, pose);
              const heading = stepHeading(agent.rotation, pose.angle, walker);
              if (
                safeAt(pose.x, pose.z, heading, agent.kind) &&
                roomAt(agent, agent.kind, pose.x, pose.z, heading)
              ) {
                commitAgentPose(agent, MODE_LANE, dId, commitS, pose.x, pose.z, heading);
              }
            }
            agent.speed = Math.max(0, agent.speed - 9 * dt);
            noteLaneWait(agent, curS, minBackS, waitingAtRed || waitAtCrossing, false);
            continue;
          }
        }
        samplePieceChain(lane.pieces, nextS, pose);
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        if (
          safeAt(pose.x, pose.z, heading, agent.kind) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading)
        ) {
          commitAgentPose(agent, MODE_LANE, dId, nextS, pose.x, pose.z, heading);
          slotWaitTicks[id] = 0;
        } else {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, waitingAtRed || waitAtCrossing, true);
        }
        continue;
      }

      // Reached limitS
      if (lane.isPerimeterExit) {
        samplePieceChain(lane.pieces, lane.exitS, pose);
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        if (
          safeAt(pose.x, pose.z, heading, agent.kind) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading)
        ) {
          commitAgentPose(agent, MODE_EXIT_FADE, dId, lane.exitS, pose.x, pose.z, heading);
          agent.ending = true;
          slotWaitTicks[id] = 0;
          slotYieldTicks[id] = 0;
        } else {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, false, true);
        }
        continue;
      }

      if (!activeLink) {
        agent.speed = 0;
        noteLaneWait(agent, curS, minBackS, false, false);
        continue;
      }

      if (
        !committed &&
        (waitingAtRed ||
          !canEnterJunction(agent, lane.toNode, activeLink) ||
          (controlledTarget && nodeWaiter >= 0 && nodeWaiter !== id))
      ) {
        agent.speed = Math.max(0, agent.speed - 9 * dt);
        noteLaneWait(agent, curS, minBackS, waitingAtRed, false);
        continue;
      }

      const rem = nextS - limitS;
      const conn = routing.connectors[activeLink.connectorId]!;
      if (rem < conn.length) {
        samplePieceChain(conn.pieces, rem, pose);
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        if (
          safeAt(pose.x, pose.z, heading, agent.kind) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading)
        ) {
          if (slotConnNode[id] !== lane.toNode) {
            slotConnNode[id] = lane.toNode;
            connNodeNext[id] = connNodeHead[lane.toNode]!;
            connNodeHead[lane.toNode] = id;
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
          );
        } else {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, waitAtCrossing, true);
        }
      } else {
        const nextLane = kr.lanes[activeLink.toDId]!;
        const landedS = Math.min(nextLane.length, activeLink.entryS + (rem - conn.length));
        samplePieceChain(nextLane.pieces, landedS, pose);
        const heading = stepHeading(agent.rotation, pose.angle, walker);
        if (
          safeAt(pose.x, pose.z, heading, agent.kind) &&
          roomAt(agent, agent.kind, pose.x, pose.z, heading)
        ) {
          const prevEdge = dId >> 1;
          const nextEdge = activeLink.toDId >> 1;
          if (nextEdge !== prevEdge) {
            agent.transitions++;
            diagnostics.edgeTransitions!++;
          }
          slotConnNode[id] = -1;
          slotConnId[id] = -1;
          slotWaitTicks[id] = 0;
          if (nextLane.isPerimeterExit && landedS >= nextLane.exitS) {
            agent.ending = true;
            slotPlannedLink[id] = -1;
            commitAgentPose(
              agent,
              MODE_EXIT_FADE,
              activeLink.toDId,
              landedS,
              pose.x,
              pose.z,
              heading,
            );
          } else {
            slotPlannedLink[id] = nextLane.isPerimeterExit
              ? -1
              : chooseLinkIndex(agent, activeLink.toDId);
            commitAgentPose(agent, MODE_LANE, activeLink.toDId, landedS, pose.x, pose.z, heading);
          }
        } else {
          agent.speed = Math.max(0, agent.speed - 9 * dt);
          noteLaneWait(agent, curS, minBackS, waitAtCrossing, true);
        }
      }
    }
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
      }
      if (density === 0) agents.length = 0;
      diagnostics.agentCount = agents.length;
      diagnostics.fps = fps;
      if (settings.visible === false) {
        accumulator = 0;
        return;
      }
      if (settings.speed === 0) return;
      const safeDt = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.25);
      accumulator += safeDt * (settings.speed === 4 ? 4 : 1);
      let steps = 0;
      while (accumulator + 1e-10 >= fixed && steps < 12) {
        step(fixed, settings);
        accumulator = Math.max(0, accumulator - fixed);
        clock += fixed;
        steps++;
      }
      diagnostics.simulatedSeconds = clock;
      if (accumulator >= fixed) {
        diagnostics.droppedCatchup += accumulator;
        accumulator = 0;
      }
    },
    dispose() {
      disposed = true;
      agents.length = 0;
      slotMode.fill(MODE_DORMANT);
      diagnostics.agentCount = 0;
    },
  };
}
