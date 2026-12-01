import type { SurfaceGeometry, WorldData } from "@/world/schema";
import { surfaceBounds } from "@/world/geometry";
import { buildLifeGraph, type LifeEdge, type LifeGraph } from "./graph";
import {
  LIFE_DIMENSIONS,
  orientedBoxBounds,
  orientedBoxOverlapsPolygon,
  orientedBoxesSeparated,
  type LifeKind,
} from "./dimensions";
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
const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(b, n));
const isWalker = (kind: LifeKind) =>
  kind === "pedestrian" ||
  kind === "vendor" ||
  kind === "dog" ||
  kind === "cat" ||
  kind === "chicken";
const isAnimal = (kind: LifeKind) => kind === "dog" || kind === "cat" || kind === "chicken";
export const lifeRadius = (kind: LifeKind) => LIFE_DIMENSIONS[kind].collisionRadius;
const defaultKinds: LifeKind[] = [
  "motorbike",
  "motorbike",
  "motorbike",
  "motorbike",
  "motorbike",
  "car",
  "car",
  "bus",
  "tricycle",
  "bicycle",
  "pedestrian",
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
const pointOnEdge = (
  edge: LifeEdge,
  distance: number,
  out: { x: number; z: number; angle: number },
  direction: number,
  kind: LifeKind,
  seed = 0,
) => {
  const d = clamp(distance, 0, edge.length);
  let i = 1;
  while (i < edge.cumulative.length - 1 && edge.cumulative[i]! < d) i++;
  const previous = i - 1,
    length = edge.cumulative[i]! - edge.cumulative[previous]! || 1;
  const t = (d - edge.cumulative[previous]!) / length;
  const ax = edge.points[previous * 2]!,
    az = edge.points[previous * 2 + 1]!,
    bx = edge.points[i * 2]!,
    bz = edge.points[i * 2 + 1]!;
  const angle = Math.atan2(bz - az, bx - ax);
  const walker = isWalker(kind);
  // Keep vehicle lanes separated across junctions instead of funneling opposite flows onto a node point.
  const taper = walker ? Math.max(0, Math.min(1, d / 2.5, (edge.length - d) / 2.5)) : 1;
  let offset = walker
    ? (edge.width / 2 + Math.max(0.35, edge.sidewalkWidth / 2)) * direction * taper
    : edge.direction !== "both"
      ? 0
      : (edge.width / 4) * direction;
  if (!walker && seed !== 0 && edge.width >= 7) {
    const laneJitter =
      edge.direction !== "both"
        ? edge.width >= 9
          ? kind === "motorbike" || kind === "bicycle"
            ? ((seed % 3) - 1) * Math.min(2.2, edge.width * 0.22)
            : ((seed % 2) * 2 - 1) * Math.min(1.4, edge.width * 0.14)
          : kind === "motorbike" || kind === "bicycle"
            ? ((seed % 2) * 2 - 1) * Math.min(1.1, edge.width * 0.16)
            : 0
        : kind === "motorbike" || kind === "bicycle"
          ? ((seed % 2) * 2 - 1) * Math.min(0.65, edge.width * 0.08)
          : 0;
    const candidate = offset + laneJitter;
    const dims = LIFE_DIMENSIONS[kind];
    const maxOffset = Math.max(0, edge.width * 0.48 - dims.halfWidth);
    const laneClear = dims.halfWidth + 0.08;
    const minOffset =
      edge.direction === "both" && direction > 0 ? Math.min(laneClear, maxOffset) : -maxOffset;
    const maxTwoWay =
      edge.direction === "both" && direction < 0 ? -Math.min(laneClear, maxOffset) : maxOffset;
    offset = clamp(candidate, minOffset, maxTwoWay);
  }
  out.x = ax + (bx - ax) * t - Math.sin(angle) * offset;
  out.z = az + (bz - az) * t + Math.cos(angle) * offset;
  out.angle = direction < 0 ? angle + Math.PI : angle;
};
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
  const graph = buildLifeGraph(world),
    agents: LifeAgent[] = [];
  const solids: SurfaceGeometry[] = [];
  for (const building of world.buildings)
    if (!building.hidden) {
      solids.push(building.geometry);
      for (const part of building.parts ?? []) solids.push(part.geometry);
    }
  // Even an empty lot remains completely free of agents and simulated constructions.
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
  const point = { x: 0, z: 0, angle: 0 };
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
  const clearances = new Map<string, boolean>();
  const suitable = (edgeIndex: number, kind: LifeKind, direction: number) => {
    const edge = graph.edges[edgeIndex]!;
    const dims = LIFE_DIMENSIONS[kind];
    if (!edge || edge.length < dims.length + 0.5) return false;
    if (!isWalker(kind)) {
      const twoWayTooNarrow = edge.direction === "both" && edge.width * 0.48 < dims.width + 0.12;
      const oneWayTooNarrow = edge.direction !== "both" && edge.width * 0.96 < dims.width + 0.16;
      if (twoWayTooNarrow || oneWayTooNarrow) return false;
      if (
        kind === "bus" &&
        (edge.width < 7 || edge.roadClass === "alley" || edge.roadClass === "service")
      ) {
        return false;
      }
    }
    if (
      (direction > 0 && edge.direction === "reverse") ||
      (direction < 0 && edge.direction === "forward")
    )
      return false;
    const key = `${edgeIndex}:${kind}:${direction}`;
    const known = clearances.get(key);
    if (known !== undefined) return known;
    let safe = true;
    for (let d = 0; ; d += Math.min(1, edge.length)) {
      const probeD = Math.min(d, edge.length);
      pointOnEdge(edge, probeD, point, direction, kind);
      if (!safeAt(point.x, point.z, point.angle, kind)) {
        safe = false;
        break;
      }
      if (probeD >= edge.length) break;
    }
    clearances.set(key, safe);
    return safe;
  };
  const precomputedKinds = new Set<LifeKind>([
    ...roster,
    hasPedestrians ? "pedestrian" : "bicycle",
  ]);
  for (let i = 0; i < graph.edges.length; i++)
    for (const kind of precomputedKinds) {
      suitable(i, kind, 1);
      suitable(i, kind, -1);
    }
  const outgoing: number[][] = Array.from({ length: graph.nodes.length }, () => []);
  for (const edge of graph.edges) {
    if (edge.direction !== "reverse") outgoing[edge.from]!.push(edge.id * 2);
    if (edge.direction !== "forward") outgoing[edge.to]!.push(edge.id * 2 + 1);
  }
  const junctionOwners = new Int32Array(graph.nodes.length).fill(-1);
  const junctionHeld = new Float32Array(graph.nodes.length);
  const stuckTime = new Float32Array(caps.ultra);
  const coreRadius =
    profile?.coreFocusRadius &&
    Number.isFinite(profile.coreFocusRadius) &&
    profile.coreFocusRadius > 0
      ? profile.coreFocusRadius
      : null;
  const coreEdgeIndices: number[] = [];
  if (coreRadius !== null) {
    for (const edge of graph.edges) {
      const fromNode = graph.nodes[edge.from]!;
      const toNode = graph.nodes[edge.to]!;
      const midX = (fromNode.x + toNode.x) * 0.5;
      const midZ = (fromNode.z + toNode.z) * 0.5;
      if (Math.hypot(midX, midZ) <= coreRadius) coreEdgeIndices.push(edge.id);
    }
  }
  const signalApproachAxis = new Map<number, "ns" | "ew">();
  if (profile?.signalIntersection) {
    const { centerX, centerZ, innerRadius } = profile.signalIntersection;
    for (const edge of graph.edges) {
      if (edge.length < 14) continue;
      const fromNode = graph.nodes[edge.from]!;
      const toNode = graph.nodes[edge.to]!;
      const dFrom = Math.hypot(fromNode.x - centerX, fromNode.z - centerZ);
      const dTo = Math.hypot(toNode.x - centerX, toNode.z - centerZ);
      const axis: "ns" | "ew" =
        Math.abs(toNode.z - fromNode.z) >= Math.abs(toNode.x - fromNode.x) ? "ns" : "ew";
      if (edge.direction !== "reverse" && dFrom > innerRadius && dTo <= innerRadius) {
        signalApproachAxis.set(edge.id * 2, axis);
      }
      if (edge.direction !== "forward" && dTo > innerRadius && dFrom <= innerRadius) {
        signalApproachAxis.set(edge.id * 2 + 1, axis);
      }
    }
  }
  const releaseJunction = (agent: LifeAgent) => {
    if (agent.junction >= 0) {
      if (junctionOwners[agent.junction] === agent.id) {
        junctionOwners[agent.junction] = -1;
        junctionHeld[agent.junction] = 0;
      }
      agent.junction = -1;
    }
  };
  let state = seed >>> 0;
  const random = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
  let accumulator = 0,
    clock = 0,
    disposed = false,
    density = 1,
    requestedTier: LifeTier = "mid",
    populatedTier: LifeTier | null = null,
    fps = 60;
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
  const roomAt = (
    agent: LifeAgent | null,
    kind: LifeKind,
    x: number,
    z: number,
    rotation: number,
  ) => {
    const dims = LIFE_DIMENSIONS[kind];
    for (const other of agents) {
      if (other === agent || !other.active) continue;
      const otherDims = LIFE_DIMENSIONS[other.kind];
      const reach = lifeRadius(kind) + lifeRadius(other.kind) + 0.12;
      const dx = other.x - x;
      const dz = other.z - z;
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
          0.12,
        )
      ) {
        return false;
      }
    }
    return true;
  };
  const place = (agent: LifeAgent, initial: boolean) => {
    const n = graph.edges.length;
    const maxTries = Math.max(32, n * 4);
    const coreBudget = Math.floor(maxTries * 0.85);
    for (let tries = 0; tries < maxTries; tries++) {
      const useCore = coreEdgeIndices.length > 0 && tries < coreBudget;
      const index = useCore
        ? coreEdgeIndices[Math.floor(random() * coreEdgeIndices.length)]!
        : Math.floor(random() * n);
      const edge = graph.edges[index]!;
      const direction =
        edge.direction === "reverse"
          ? -1
          : edge.direction === "forward"
            ? 1
            : random() < 0.5
              ? -1
              : 1;
      if (!suitable(index, agent.kind, direction)) continue;
      const distance = Math.min(edge.length - 0.1, Math.max(0.1, random() * edge.length));
      if (
        edge.length > 14 &&
        ((outgoing[edge.from]!.length > 2 && distance < 5) ||
          (outgoing[edge.to]!.length > 2 && edge.length - distance < 5))
      )
        continue;
      pointOnEdge(edge, distance, point, direction, agent.kind, agent.seed);
      if (!safeAt(point.x, point.z, point.angle, agent.kind)) {
        pointOnEdge(edge, distance, point, direction, agent.kind, 0);
        if (!safeAt(point.x, point.z, point.angle, agent.kind)) continue;
      }
      if (!roomAt(agent, agent.kind, point.x, point.z, point.angle)) continue;
      agent.edge = index;
      agent.direction = direction;
      agent.distance = distance;
      agent.x = point.x;
      agent.z = point.z;
      agent.rotation = point.angle;
      agent.speed = 0;
      agent.targetSpeed = 0;
      agent.ending = false;
      releaseJunction(agent);
      stuckTime[agent.id] = 0;
      agent.active = true;
      agent.fade = initial ? 1 : 0;
      return true;
    }
    agent.active = false;
    agent.fade = 0;
    agent.speed = 0;
    stuckTime[agent.id] = 0;
    return false;
  };
  const populate = (tier: LifeTier) => {
    agents.length = 0;
    junctionOwners.fill(-1);
    junctionHeld.fill(0);
    stuckTime.fill(0);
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
        id: i,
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
      if (place(agent, true)) agents.push(agent);
    }
  };
  populate("mid");
  const schedule = (agent: LifeAgent, hour: number) =>
    agent.kind === "vendor"
      ? hour >= 6 && hour < 20
      : agent.kind === "chicken"
        ? hour >= 5 && hour < 18
        : !isAnimal(agent.kind) || (hour >= 5 && hour < 21);
  const step = (dt: number, settings: LifeSettings) => {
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
    const signalPhase = signalApproachAxis.size > 0 ? resolveTrafficSignalPhase(clock) : null;
    for (const agent of agents) {
      if (agent.junction >= 0) {
        junctionHeld[agent.junction]! += dt;
        const node = graph.nodes[agent.junction]!;
        if (
          !agent.active ||
          Math.hypot(agent.x - node.x, agent.z - node.z) > 4.5 ||
          junctionHeld[agent.junction]! > 2.8 ||
          stuckTime[agent.id]! > 1.2
        ) {
          releaseJunction(agent);
        }
      }
      const eligible = agent.id < desired && schedule(agent, hour);
      if (!eligible || agent.ending) {
        agent.targetSpeed = 0;
        agent.speed = Math.max(0, agent.speed - 4 * dt);
        agent.fade = Math.max(0, agent.fade - 5 * dt);
        if (agent.fade === 0) {
          agent.active = false;
          releaseJunction(agent);
          stuckTime[agent.id] = 0;
          if (agent.ending && eligible) place(agent, false);
        }
        continue;
      }
      if (!agent.active) {
        place(agent, false);
        continue;
      }
      // A dormant scheduled agent may only become visible when its reserved position is clear.
      if (agent.fade < 0.01 && !roomAt(agent, agent.kind, agent.x, agent.z, agent.rotation))
        continue;
      agent.fade = Math.min(1, agent.fade + dt * 3);
      const edge = graph.edges[agent.edge]!;
      const base =
        agent.kind === "vendor"
          ? 0
          : isWalker(agent.kind)
            ? 1.15
            : agent.kind === "bicycle"
              ? 3
              : agent.kind === "bus"
                ? 4.5
                : agent.kind === "car"
                  ? 6
                  : 7;
      const waitAtCrossing =
        agent.kind === "pedestrian" && Math.floor(clock + (agent.seed % 17)) % 15 < 3;
      agent.targetSpeed = waitAtCrossing
        ? 0
        : base * (wet ? 0.78 : 1) * clamp(1 - (settings.floodLevel ?? 0) * 0.55, 0.2, 1);
      const nextNode = agent.direction > 0 ? edge.to : edge.from;
      const remaining = agent.direction > 0 ? edge.length - agent.distance : agent.distance;
      let waitingAtRed = false;
      if (signalPhase && !isWalker(agent.kind) && remaining >= 2.2 && remaining <= 7.5) {
        const directedKey = agent.edge * 2 + (agent.direction < 0 ? 1 : 0);
        const axis = signalApproachAxis.get(directedKey);
        if (axis) {
          const aspect = signalPhase[axis];
          if (aspect === "red" || (aspect === "yellow" && remaining > 3.2)) {
            agent.targetSpeed = 0;
            waitingAtRed = true;
          }
        }
      }
      let mustYield = false;
      if (remaining < 4.5 && outgoing[nextNode]!.length > 2 && agent.kind !== "vendor") {
        if (agent.junction !== nextNode) releaseJunction(agent);
        if (junctionOwners[nextNode] === -1) {
          junctionOwners[nextNode] = agent.id;
          junctionHeld[nextNode] = 0;
          agent.junction = nextNode;
        } else if (junctionOwners[nextNode] !== agent.id) {
          agent.targetSpeed = 0;
          mustYield = true;
        }
      }
      agent.speed += clamp(agent.targetSpeed - agent.speed, -6 * dt, 2.5 * dt);
      if (waitingAtRed && remaining < 3.4) {
        agent.speed = 0;
        stuckTime[agent.id] = 0;
        continue;
      }
      if (mustYield && remaining >= 1.2 && remaining < 4.2) {
        agent.speed = 0;
        stuckTime[agent.id]! += dt;
        if (stuckTime[agent.id]! > 4.5) {
          agent.ending = true;
          releaseJunction(agent);
        }
        continue;
      }
      let distance = agent.distance + agent.speed * dt * agent.direction;
      let nextEdge = agent.edge,
        nextDirection = agent.direction;
      if (distance >= edge.length || distance <= 0) {
        const node = agent.direction > 0 ? edge.to : edge.from;
        const choices = outgoing[node]!;
        let chosen = -1;
        const nodeDist = Math.hypot(graph.nodes[node]!.x, graph.nodes[node]!.z);
        if (coreRadius !== null && nodeDist > coreRadius + 55) {
          let bestDist = Infinity;
          for (let j = 0; j < choices.length; j++) {
            const encoded = choices[(j + agent.id + agent.transitions) % choices.length]!;
            const index = Math.floor(encoded / 2),
              direction = encoded % 2 ? -1 : 1;
            if (index === agent.edge || !suitable(index, agent.kind, direction)) continue;
            const candEdge = graph.edges[index]!;
            const farNode = graph.nodes[direction > 0 ? candEdge.to : candEdge.from]!;
            const farDist = Math.hypot(farNode.x, farNode.z);
            if (farDist < bestDist) {
              bestDist = farDist;
              chosen = encoded;
            }
          }
          if (chosen >= 0 && bestDist > nodeDist && nodeDist > coreRadius + 75) {
            agent.ending = true;
            agent.speed = 0;
            releaseJunction(agent);
            continue;
          }
        }
        // Deterministic rotating priority; no disconnected jump and no U-turn into a following queue.
        if (chosen < 0) {
          for (let j = 0; j < choices.length; j++) {
            const encoded = choices[(j + agent.id + agent.transitions) % choices.length]!;
            const index = Math.floor(encoded / 2),
              direction = encoded % 2 ? -1 : 1;
            if (index !== agent.edge && suitable(index, agent.kind, direction)) {
              chosen = encoded;
              break;
            }
          }
        }
        if (chosen < 0) {
          agent.ending = true;
          agent.speed = 0;
          releaseJunction(agent);
          continue;
        }
        nextEdge = Math.floor(chosen / 2);
        nextDirection = chosen % 2 ? -1 : 1;
        distance = nextDirection > 0 ? 0.001 : graph.edges[nextEdge]!.length - 0.001;
      }
      const edgeObj = graph.edges[nextEdge]!;
      pointOnEdge(edgeObj, distance, point, nextDirection, agent.kind, agent.seed);
      if (!safeAt(point.x, point.z, point.angle, agent.kind)) {
        pointOnEdge(edgeObj, distance, point, nextDirection, agent.kind, 0);
      }
      if (
        !safeAt(point.x, point.z, point.angle, agent.kind) ||
        !roomAt(agent, agent.kind, point.x, point.z, point.angle)
      ) {
        agent.speed = Math.max(0, agent.speed - 9 * dt);
        if (!waitingAtRed && agent.kind !== "vendor" && !waitAtCrossing) {
          stuckTime[agent.id]! += dt;
          if (stuckTime[agent.id]! > 4.5) {
            agent.ending = true;
            releaseJunction(agent);
          }
        }
        continue;
      }
      const moved = Math.hypot(point.x - agent.x, point.z - agent.z);
      stuckTime[agent.id] = moved > 0.02 || waitingAtRed ? 0 : stuckTime[agent.id]! + dt;
      if (nextEdge !== agent.edge) {
        agent.transitions++;
        diagnostics.edgeTransitions!++;
      }
      agent.edge = nextEdge;
      agent.direction = nextDirection;
      agent.distance = distance;
      agent.x = point.x;
      agent.z = point.z;
      agent.rotation = point.angle;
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
      clearances.clear();
      diagnostics.agentCount = 0;
    },
  };
}
