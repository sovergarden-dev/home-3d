import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { buildWorldMeshes } from "@/engine/world/buildWorldMeshes";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { LIFE_DIMENSIONS, orientedBoxesSeparated } from "@/engine/life/dimensions";
import { buildLifeGraph } from "@/engine/life/graph";
import {
  buildRoutingNetwork,
  computeSignalApproachState,
  createSignalConnectorEntrySResolver,
  createSupportSeamTracker,
  HOME_SIGNAL_INTERSECTION,
  laneReverseYieldMinS,
  resolveWalkerSurfaceElevation,
  samplePieceChain,
  type LanePoseOut,
  type RoutingNetwork,
} from "@/engine/life/routing";
import {
  createLifeSimulation,
  createWorldSafePose,
  resolveTrafficSignalPhase,
  type LifeAgent,
  type LifeKind,
  type LifeSettings,
} from "@/engine/life/simulation";
import {
  sampleWalkerSupportSurface,
  createRaisedSidewalkElevationIndex,
  createRoadSurfaceIndex,
  groundSurfaceElevation,
  ROAD_AGENT_LIFT_METRES,
  isElevatedFootprintStepSupported,
  isInterpolatedFootprintSupported,
  isElevatedSegmentContinuouslySupported,
  MAX_SUPPORT_SURFACE_STEP_METRES,
  planRaisedSidewalks,
  roadSurfaceRenderElevation,
  sampleBridgeSidewalkElevation,
  sampleRaisedSidewalkElevation,
  sampleRoadCarriagewayAxes,
  sampleRoadCarriagewayAxesForBox,
  sampleRoadSurfaceElevation,
  SIDEWALK_RISE_METRES,
  type RaisedSidewalkPlan,
} from "@/engine/world/streetStyling";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing, type MassingPlan } from "@/world/enrichment/planMassing";
import type {
  Building,
  Lot,
  PolygonGeometry,
  Position2,
  RoadSegment,
  WorldData,
} from "@/world/schema";

import { provenance, road, world } from "./fixtures/p9-longrun-world";
import { assessWallHeight } from "@/world/wallHeight";

const vehicles = new Set<LifeKind>(["motorbike", "car", "bus", "tricycle", "bicycle"]);

const emptyLot = (status: Lot["status"] = "empty"): Lot => ({
  localId: "empty",
  status,
  confirmed: false,
  geometry: { type: "Polygon", coordinates: [[]] },
  provenance,
});

const pointToSegDist = (px: number, pz: number, ax: number, az: number, bx: number, bz: number) => {
  const vx = bx - ax;
  const vz = bz - az;
  const lenSq = vx * vx + vz * vz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / lenSq));
  return Math.hypot(px - (ax + vx * t), pz - (az + vz * t));
};

const cornersOf = (x: number, z: number, angle: number, halfLength: number, halfWidth: number) => {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const fx = c * halfLength;
  const fz = s * halfLength;
  const sx = -s * halfWidth;
  const sz = c * halfWidth;
  return [
    [x + fx + sx, z + fz + sz],
    [x + fx - sx, z + fz - sz],
    [x - fx - sx, z - fz - sz],
    [x - fx + sx, z - fz + sz],
  ] as const;
};

const segmentsIntersect = (
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
) => {
  const ccw = (p1x: number, p1z: number, p2x: number, p2z: number, p3x: number, p3z: number) =>
    (p3z - p1z) * (p2x - p1x) - (p2z - p1z) * (p3x - p1x);
  const d1 = ccw(cx, cz, dx, dz, ax, az);
  const d2 = ccw(cx, cz, dx, dz, bx, bz);
  const d3 = ccw(ax, az, bx, bz, cx, cz);
  const d4 = ccw(ax, az, bx, bz, dx, dz);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
};

const buildCrossedAxisMap = (
  graph: ReturnType<typeof createLifeSimulation>["graph"],
  surfaceIdx: ReturnType<typeof createRoadSurfaceIndex>,
  worldData: WorldData,
  targetNode: number,
) => {
  const net = buildRoutingNetwork(graph, () => true, null, worldData);
  const pedNet = net.forKind("pedestrian");
  const samplePose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const map = new Map<string, number>();
  for (let dId = 0; dId < pedNet.lanes.length; dId++) {
    const lane = pedNet.lanes[dId]!;
    if (lane.toNode !== targetNode) continue;
    for (const link of pedNet.transitions[dId]!) {
      const conn = net.connectors[link.connectorId]!;
      const steps = Math.max(4, Math.ceil(conn.length / 0.5));
      let mask = 0;
      for (let s = 1; s < steps; s++) {
        samplePieceChain(conn.pieces, (conn.length * s) / steps, samplePose);
        mask |= sampleRoadCarriagewayAxes(surfaceIdx, samplePose.x, samplePose.z, 0.02, 0);
      }
      map.set(`${lane.edgeId}->${pedNet.lanes[link.toDId]!.edgeId}`, mask);
    }
  }
  return map;
};

const aspectForCrossedMask = (mask: number, phase: ReturnType<typeof resolveTrafficSignalPhase>) =>
  (mask & 3) === 3 || (mask & 4) !== 0
    ? null
    : (mask & 1) !== 0
      ? phase.ew
      : (mask & 2) !== 0
        ? phase.ns
        : null;

const minObbDistance = (
  a: { x: number; z: number; rotation: number; kind: LifeKind },
  b: { x: number; z: number; rotation: number; kind: LifeKind },
) => {
  const da = LIFE_DIMENSIONS[a.kind];
  const db = LIFE_DIMENSIONS[b.kind];
  const polyA = cornersOf(a.x, a.z, a.rotation, da.halfLength, da.halfWidth);
  const polyB = cornersOf(b.x, b.z, b.rotation, db.halfLength, db.halfWidth);
  const insideConvex = (px: number, pz: number, poly: readonly (readonly [number, number])[]) => {
    let pos = 0;
    let neg = 0;
    for (let i = 0; i < 4; i++) {
      const p1 = poly[i]!;
      const p2 = poly[(i + 1) % 4]!;
      const cross = (p2[0] - p1[0]) * (pz - p1[1]) - (p2[1] - p1[1]) * (px - p1[0]);
      if (cross > 1e-9) pos++;
      if (cross < -1e-9) neg++;
    }
    return pos === 0 || neg === 0;
  };
  for (const [px, pz] of polyA) if (insideConvex(px, pz, polyB)) return 0;
  for (const [px, pz] of polyB) if (insideConvex(px, pz, polyA)) return 0;
  for (let i = 0; i < 4; i++) {
    const a1 = polyA[i]!;
    const a2 = polyA[(i + 1) % 4]!;
    for (let j = 0; j < 4; j++) {
      const b1 = polyB[j]!;
      const b2 = polyB[(j + 1) % 4]!;
      if (segmentsIntersect(a1[0], a1[1], a2[0], a2[1], b1[0], b1[1], b2[0], b2[1])) return 0;
    }
  }
  let best = Infinity;
  for (const [px, pz] of polyA) {
    for (let i = 0; i < 4; i++) {
      const e1 = polyB[i]!;
      const e2 = polyB[(i + 1) % 4]!;
      best = Math.min(best, pointToSegDist(px, pz, e1[0], e1[1], e2[0], e2[1]));
    }
  }
  for (const [px, pz] of polyB) {
    for (let i = 0; i < 4; i++) {
      const e1 = polyA[i]!;
      const e2 = polyA[(i + 1) % 4]!;
      best = Math.min(best, pointToSegDist(px, pz, e1[0], e1[1], e2[0], e2[1]));
    }
  }
  return best;
};

describe("P9 life long-run invariants", () => {
  it("keeps bus clearance when an earlier vehicle crosses a grid boundary in the same tick", () => {
    const { halfLength: busHalfLength, halfWidth: busHalfWidth } = LIFE_DIMENSIONS.bus;
    const cornerRadius = Math.hypot(busHalfLength, busHalfWidth),
      alongX = busHalfLength / cornerRadius,
      alongZ = busHalfWidth / cornerRadius;
    const halfSpan = 200;

    // Align the road with the bus diagonal so translating it changes only the grid bucket.
    function measureBusClearance(offset = 0, shift = 0) {
      const path = (id: string, start: number, end: number, lateral: number): RoadSegment => ({
        ...road(
          id,
          [start, end].map(
            (t) =>
              [offset + alongX * t - alongZ * lateral, alongZ * t + alongX * lateral] as Position2,
          ),
          8,
        ),
        direction: "forward",
      });
      const sim = createLifeSimulation(
        world([
          path("one", -halfSpan, halfSpan, 0),
          path("two", halfSpan + shift, shift - halfSpan, 0.002 - 2 * busHalfWidth),
        ]),
        12,
      );
      const step = () => sim.update(1 / 30, { speed: 1, density: 1, hour: 12, tier: "high" });
      for (let tick = 0; tick < 51; tick++) step();
      const buses = sim.agents.filter((v) => v.active && v.kind === "bus");
      const pair = buses
        .flatMap((leftBus) => buses.map((rightBus) => [leftBus, rightBus] as const))
        .find(
          ([leftBus, rightBus]) =>
            leftBus.edge === 0 && rightBus.edge === 1 && leftBus.x < rightBus.x,
        );
      if (!pair) throw new Error("Expected opposing buses on distinct edges");
      const [leftBus, rightBus] = pair;
      const align = -leftBus.x - 0.0005;
      step();
      return [
        align,
        2 * busHalfLength -
          0.001 -
          (rightBus.x - leftBus.x) * alongX -
          (rightBus.z - leftBus.z) * alongZ,
        minObbDistance(leftBus, rightBus),
      ] as const;
    }

    const [align, shift] = measureBusClearance();
    expect(measureBusClearance(align, shift)[2]).toBeGreaterThan(0);
  });

  it("runs 600 seconds over a synthetic crossing with separation on every sampled step", () => {
    const crossing = world([
      road("east-west", [
        [-80, 0],
        [80, 0],
      ]),
      road("north-south", [
        [0, -80],
        [0, 80],
      ]),
    ]);
    const sim = createLifeSimulation(crossing, 17);
    let moved = 0,
      lateMoved = 0;
    for (let step = 0; step < 18_000; step++) {
      const before = sim.agents.map((agent) => `${agent.x}:${agent.z}`);
      sim.update(1 / 30, { speed: 1, tier: "mid", hour: 12 });
      if (step % 10 === 0) {
        const activeVehicles = sim.agents.filter(
          (agent) => agent.active && vehicles.has(agent.kind),
        );
        for (let i = 0; i < activeVehicles.length; i++)
          for (let j = i + 1; j < activeVehicles.length; j++)
            expect(minObbDistance(activeVehicles[i]!, activeVehicles[j]!)).toBeGreaterThanOrEqual(
              0.1,
            );
      }
      if (sim.agents.some((agent, index) => `${agent.x}:${agent.z}` !== before[index])) {
        moved++;
        if (step > 16200) lateMoved++;
      }
    }
    expect(sim.clock).toBeGreaterThanOrEqual(599.99);
    expect(moved).toBeGreaterThan(100);
    expect(lateMoved).toBeGreaterThan(100);
    expect(sim.diagnostics.edgeTransitions).toBeGreaterThan(10);
    expect(sim.diagnostics.droppedCatchup).toBe(0);
  }, 20_000);

  it("is deterministic across fixed-step partitions and supports all speed modes", () => {
    const crossing = world([
      road(
        "east-west",
        [
          [-40, 0],
          [40, 0],
        ],
        9,
      ),
      road(
        "north-south",
        [
          [0, -40],
          [0, 40],
        ],
        9,
      ),
    ]);
    const one = createLifeSimulation(crossing, 99),
      two = createLifeSimulation(crossing, 99);
    for (let i = 0; i < 900; i++) one.update(1 / 30, { speed: 1, tier: "low" });
    for (let i = 0; i < 900; i++) {
      two.update(1 / 60, { speed: 1, tier: "low" });
      two.update(1 / 60, { speed: 1, tier: "low" });
    }
    expect(two.agents).toEqual(one.agents);
    const paused = createLifeSimulation(crossing, 2);
    paused.update(1, { speed: 0, tier: "low" });
    expect(paused.clock).toBe(0);
    const accelerated = createLifeSimulation(crossing, 2);
    accelerated.update(1, { speed: 4, tier: "low" });
    expect(accelerated.clock).toBeGreaterThan(0);
  });

  it("handles density zero, empty or malformed geometry, vendor schedules, and bus widths", () => {
    const wide = createLifeSimulation(
      world([
        road(
          "wide",
          [
            [-400, 0],
            [400, 0],
          ],
          8,
        ),
      ]),
      4,
    );
    wide.update(1, { density: 1, tier: "high", hour: 22 });
    expect(wide.agents.some((agent) => agent.kind === "bus")).toBe(true);
    expect(
      wide.agents
        .filter((agent) => agent.kind === "vendor")
        .every((agent) => agent.fade === 0 && agent.targetSpeed === 0),
    ).toBe(true);
    expect(
      wide.agents
        .filter((agent) => agent.kind === "bus")
        .every((agent) => agent.edge >= 0 && wide.graph.edges[agent.edge]!.width >= 7),
    ).toBe(true);
    const noAnimals = createLifeSimulation(
      world([
        road("road", [
          [-20, 0],
          [20, 0],
        ]),
      ]),
      4,
    );
    noAnimals.update(1, { density: 0, tier: "low" });
    expect(noAnimals.agents).toHaveLength(0);
    const empty = createLifeSimulation(world([], [emptyLot()]), 4);
    empty.update(1, { tier: "low" });
    expect(empty.graph.enabled).toBe(false);
    expect(empty.agents).toHaveLength(0);
    const malformed = createLifeSimulation(world([road("bad", [[NaN, 0]])]), 4);
    malformed.update(1, { tier: "low" });
    expect(malformed.diagnostics.graphEnabled).toBe(false);
    expect(malformed.agents).toHaveLength(0);
  });
});

it("never places or moves agents into source footprints or an empty lot, and leaves source untouched", () => {
  const input = world([
    road("blocked-building", [
      [-40, 0],
      [40, 0],
    ]),
    road("blocked-empty-lot", [
      [-40, 20],
      [40, 20],
    ]),
    road("safe", [
      [-80, 50],
      [80, 50],
    ]),
  ]);
  const polygon = (z: number) => ({
    type: "Polygon" as const,
    coordinates: [
      [
        [-8, z - 6],
        [8, z - 6],
        [8, z + 6],
        [-8, z + 6],
        [-8, z - 6],
      ],
    ],
  });
  input.buildings.push({
    localId: "synthetic-footprint",
    geometry: polygon(0),
    footprintKind: "footprint",
    provenance,
  } as WorldData["buildings"][number]);
  input.lots.push({
    localId: "synthetic-empty",
    geometry: polygon(20),
    status: "empty",
    confirmed: false,
    provenance,
  } as Lot);
  const before = JSON.stringify(input),
    sim = createLifeSimulation(input, 3);
  expect(sim.agents.some((a) => a.active)).toBe(true);
  for (let frame = 0; frame < 900; frame++) {
    sim.update(1 / 30, { speed: 1, tier: "mid", hour: 12 });
    for (const agent of sim.agents)
      if (agent.active) {
        expect(Math.abs(agent.x) > 8 || Math.abs(agent.z) > 6).toBe(true);
        expect(Math.abs(agent.x) > 8 || Math.abs(agent.z - 20) > 6).toBe(true);
      }
  }
  expect(JSON.stringify(input)).toBe(before);
});

it("preserves live journeys across tier, density and FPS changes with a stationary clock", () => {
  const sim = createLifeSimulation(
    HOME_NEIGHBORHOOD,
    90421,
    {
      motorbikeToCarRatio: 6,
      pedestriansPer100m: 3.5,
      coreFocusRadius: 200,
      signalIntersection: HOME_SIGNAL_INTERSECTION,
    },
    planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!),
    "low",
  );
  const running = { hour: 15.5, speed: 1, weather: "sunny" } as const;
  try {
    for (let frame = 0; frame < 90; frame++) sim.update(1 / 30, running);
    const clock = sim.clock;
    const original = sim.agents.slice();
    const snapshots = original.map((agent) => ({ ...agent }));
    expect(original).toHaveLength(60);
    expect(original.some((agent) => agent.speed > 0 && agent.junction >= 0)).toBe(true);
    for (const [tier, density, fps, count] of [
      ["mid", 1, 60, 200],
      ["mid", 0.5, 60, 200],
      ["mid", 1, 15, 60],
      ["low", 0, 60, 0],
      ["low", 1, 60, 60],
    ] as const) {
      sim.update(0, { ...running, tier, density, fps });
      expect(sim.clock).toBe(clock);
      expect(sim.agents).toHaveLength(count);
      if (count === 0) continue;
      for (const [id, agent] of original.entries()) {
        expect(sim.agents[id] === agent).toBe(true);
        expect(sim.agents[id]).toEqual(snapshots[id]);
      }
    }
    sim.update(1 / 30, running);
    expect(sim.agents.some((a, i) => a.x !== snapshots[i]!.x)).toBe(true);
    for (const [i, a] of sim.agents.entries()) {
      const before = snapshots[i]!;
      expect(Math.hypot(a.x - before.x, a.z - before.z)).toBeLessThan(0.5);
    }
  } finally {
    sim.dispose();
  }
});

it("keeps exact tier caps, disables low-tier animals and degrades on observed FPS", () => {
  const input = world([
    road(
      "long",
      [
        [-20000, 0],
        [20000, 0],
      ],
      9,
    ),
  ]);
  const sim = createLifeSimulation(input, 7);
  for (const [tier, cap] of [
    ["low", 60],
    ["mid", 200],
    ["high", 800],
    ["ultra", 2000],
  ] as const) {
    sim.update(0, { speed: 0, tier, fps: 60 });
    expect(sim.agents.length).toBeLessThanOrEqual(cap);
    expect(sim.agents.length).toBeGreaterThan(0);
    if (tier === "low")
      expect(sim.agents.some((a) => ["dog", "cat", "chicken"].includes(a.kind))).toBe(false);
  }
  sim.update(0, { tier: "ultra", fps: 15, speed: 0 });
  expect(sim.diagnostics.tier).toBe("low");
  expect(sim.agents.length).toBeLessThanOrEqual(60);
}, 15_000);

it("keeps opposing 2.16 m buses separated cleanly along a 7 m two-way road", () => {
  const corridor = world([
    road(
      "bus-corridor",
      [
        [-400, 0],
        [400, 0],
      ],
      7,
    ),
  ]);
  const sim = createLifeSimulation(corridor, 23, { motorbikeToCarRatio: 1, pedestriansPer100m: 0 });
  let minObservedGap = Infinity;
  const pairSigns = new Map<string, number>();
  const passedPairs = new Set<string>();
  for (let step = 0; step < 2400; step++) {
    sim.update(1 / 30, { speed: 1, tier: "mid", hour: 12 });
    if (step % 5 !== 0) continue;
    const buses = sim.agents.filter((a) => a.active && a.kind === "bus");
    for (let i = 0; i < buses.length; i++) {
      for (let j = i + 1; j < buses.length; j++) {
        const a = buses[i]!;
        const b = buses[j]!;
        const gap = minObbDistance(a, b);
        minObservedGap = Math.min(minObservedGap, gap);
        expect(gap).toBeGreaterThanOrEqual(0.11);
        const [first, second] = a.id < b.id ? [a, b] : [b, a];
        const key = `${first.id}:${second.id}`;
        if (a.direction === b.direction || a.ending || b.ending) {
          pairSigns.delete(key);
          continue;
        }
        const dx = second.x - first.x;
        if (Math.abs(dx) >= 14) {
          pairSigns.delete(key);
          continue;
        }
        if (Math.abs(dx) > 0.25) {
          const sign = Math.sign(dx);
          const prev = pairSigns.get(key);
          if (prev !== undefined && prev !== sign) passedPairs.add(key);
          pairSigns.set(key, sign);
        }
      }
    }
  }
  expect(passedPairs.size).toBeGreaterThan(0);
  expect(minObservedGap).toBeGreaterThanOrEqual(0.11);
}, 20_000);

interface TrafficProbeMetrics {
  midCoreSpawns: number;
  edgeSpawns: number;
  midCoreDespawns: number;
  edgeDespawns: number;
  maxStepDist: number;
  maxHeadingDeltaDeg: number;
  visualOverlaps: number;
  stalled30s: number;
}

const probeTrafficRun = (
  sim: ReturnType<typeof createLifeSimulation>,
  frames: number,
  settings: LifeSettings,
  coreRadiusThreshold: number,
  onStep?: (
    frame: number,
    prev: Map<
      number,
      {
        active: boolean;
        ending: boolean;
        x: number;
        z: number;
        rot: number;
        junction: number;
        edge: number;
        committedJunction: number;
        plannedTargetEdge: number;
      }
    >,
    stepClock: number,
  ) => void,
): TrafficProbeMetrics => {
  const prev = new Map<
    number,
    {
      active: boolean;
      ending: boolean;
      x: number;
      z: number;
      rot: number;
      junction: number;
      edge: number;
      committedJunction: number;
      plannedTargetEdge: number;
    }
  >();
  for (const a of sim.agents) {
    prev.set(a.id, {
      active: a.active,
      ending: a.ending,
      x: a.x,
      z: a.z,
      rot: a.rotation,
      junction: a.junction,
      edge: a.edge,
      committedJunction: a.committedJunction ?? -1,
      plannedTargetEdge: a.plannedTargetEdge ?? -1,
    });
  }
  const stationaryAnchor = new Map<number, { x: number; z: number; sinceFrame: number }>();
  const stalledAgentIds = new Set<number>();
  let midCoreSpawns = 0;
  let edgeSpawns = 0;
  let midCoreDespawns = 0;
  let edgeDespawns = 0;
  let maxStepDist = 0;
  let maxHeadingDeltaDeg = 0;
  let visualOverlaps = 0;

  for (let frame = 0; frame < frames; frame++) {
    const stepClock = sim.clock;
    sim.update(1 / 30, settings);
    onStep?.(frame, prev, stepClock);
    for (const a of sim.agents) {
      const p = prev.get(a.id)!;
      const r = Math.hypot(a.x, a.z);
      if (!p.active && a.active) {
        if (r < coreRadiusThreshold) midCoreSpawns++;
        else edgeSpawns++;
      }
      if (!p.ending && a.ending) {
        if (r < coreRadiusThreshold) midCoreDespawns++;
        else edgeDespawns++;
      }
      if (p.active && a.active && !p.ending && !a.ending) {
        const stepDist = Math.hypot(a.x - p.x, a.z - p.z);
        if (stepDist > maxStepDist) maxStepDist = stepDist;
        let dAng = Math.abs(a.rotation - p.rot) % (Math.PI * 2);
        if (dAng > Math.PI) dAng = Math.PI * 2 - dAng;
        const deg = (dAng * 180) / Math.PI;
        if (deg > maxHeadingDeltaDeg) maxHeadingDeltaDeg = deg;
      }
      prev.set(a.id, {
        active: a.active,
        ending: a.ending,
        x: a.x,
        z: a.z,
        rot: a.rotation,
        junction: a.junction,
        edge: a.edge,
        committedJunction: a.committedJunction ?? -1,
        plannedTargetEdge: a.plannedTargetEdge ?? -1,
      });
    }
    if (frame >= 1) {
      for (const a of sim.agents) {
        if (!a.active || a.kind === "vendor") {
          stationaryAnchor.delete(a.id);
          continue;
        }
        const anchor = stationaryAnchor.get(a.id);
        if (!anchor || Math.hypot(a.x - anchor.x, a.z - anchor.z) >= 0.1) {
          stationaryAnchor.set(a.id, { x: a.x, z: a.z, sinceFrame: frame });
        } else if (frame - anchor.sinceFrame >= 900) {
          stalledAgentIds.add(a.id);
        }
      }
    }
    if (frame % 15 === 0) {
      const active = sim.agents.filter((a: LifeAgent) => a.active && a.fade > 0.05);
      for (let i = 0; i < active.length; i++) {
        const a = active[i]!;
        const da = LIFE_DIMENSIONS[a.kind];
        const ra = da.halfLength + da.halfWidth;
        for (let j = i + 1; j < active.length; j++) {
          const b = active[j]!;
          const db = LIFE_DIMENSIONS[b.kind];
          const reach = ra + db.halfLength + db.halfWidth + 0.05;
          if (Math.abs(a.x - b.x) >= reach || Math.abs(a.z - b.z) >= reach) continue;
          if (a.y + da.height <= b.y || b.y + db.height <= a.y) continue;
          if (minObbDistance(a, b) === 0) visualOverlaps++;
        }
      }
    }
  }
  return {
    midCoreSpawns,
    edgeSpawns,
    midCoreDespawns,
    edgeDespawns,
    maxStepDist,
    maxHeadingDeltaDeg,
    visualOverlaps,
    stalled30s: stalledAgentIds.size,
  };
};

it("keeps home-neighborhood spawning/despawning strictly at perimeter portals with C1 smoothness and zero stalls", () => {
  const sim = createLifeSimulation(
    HOME_NEIGHBORHOOD,
    90421,
    {
      motorbikeToCarRatio: 6,
      pedestriansPer100m: 3.5,
      coreFocusRadius: 200,
      signalIntersection: HOME_SIGNAL_INTERSECTION,
    },
    planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!),
  );
  const metrics = probeTrafficRun(
    sim,
    1800,
    { tier: "mid", density: 1, hour: 15.5, weather: "sunny", speed: 1 },
    180,
  );
  expect(metrics.midCoreSpawns).toBe(0);
  expect(metrics.midCoreDespawns).toBe(0);
  expect(metrics.edgeSpawns).toBeGreaterThan(0);
  expect(metrics.edgeDespawns).toBeGreaterThan(0);
  expect(metrics.maxStepDist).toBeLessThanOrEqual(0.35);
  expect(metrics.maxHeadingDeltaDeg).toBeLessThanOrEqual(9);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  const pedNearIntersection = sim.agents.filter(
    (a) => a.active && a.kind === "pedestrian" && Math.hypot(a.x + 17, a.z - 19) <= 60,
  ).length;
  expect(pedNearIntersection).toBeGreaterThan(0);
  sim.dispose();
}, 45_000);

it("walks the north crossing in both directions during protected phases with live traffic", () => {
  const world = HOME_NEIGHBORHOOD;
  const crossing = world.roads.find((road) => road.localId.includes("-way-723180040-"))!;
  expect(crossing.polylineENU).toHaveLength(3);
  const sim = createLifeSimulation(
    world,
    90421,
    {
      motorbikeToCarRatio: 6,
      pedestriansPer100m: 3.5,
      coreFocusRadius: 200,
      signalIntersection: HOME_SIGNAL_INTERSECTION,
    },
    planMassing(world, HOME_ENRICHMENT!),
  );
  const [west, middle, east] = crossing.polylineENU;
  const dx = east![0] - west![0];
  const dz = east![1] - west![1];
  const length = Math.hypot(dx, dz);
  const angle = Math.atan2(dz, dx);
  const occupiedPart = (agent: LifeAgent) => {
    const { halfLength, halfWidth } = LIFE_DIMENSIONS[agent.kind];
    return crossing.polylineENU.findIndex(
      ([x, z], index) =>
        !orientedBoxesSeparated(
          agent.x,
          agent.z,
          agent.rotation,
          halfLength,
          halfWidth,
          x,
          z,
          angle,
          index === 1 ? 4.5 : 1.5,
          1.5,
        ),
    );
  };
  const visits = new Map<number, number[]>();
  const occupied = new Map<number, number>();
  const traversals = new Set<string>();
  const passingVehicles = new Set<number>();
  let closestVehicle = Infinity;
  try {
    for (let frame = 0; frame < 30 * 240; frame++) {
      const phase = resolveTrafficSignalPhase(sim.clock);
      sim.update(1 / 30, { tier: "mid", hour: 15.5, weather: "sunny" });
      const traffic = sim.agents.filter(
        (agent) =>
          agent.active &&
          vehicles.has(agent.kind) &&
          Math.hypot(agent.x - middle![0], agent.z - middle![1]) < 22,
      );
      for (const vehicle of traffic) {
        if (vehicle.speed > 0 && occupiedPart(vehicle) >= 0) passingVehicles.add(vehicle.id);
      }
      for (const walker of sim.agents) {
        if (walker.kind !== "pedestrian") continue;
        const x = walker.x - west![0];
        const z = walker.z - west![1];
        const along = (x * dx + z * dz) / length;
        const lateral = Math.abs((x * dz - z * dx) / length);
        const onApproach = along < -2 || along > length + 2;
        if (
          !walker.active ||
          walker.ending ||
          lateral > (onApproach ? 4 : 1.5) ||
          along < -7 ||
          along > length + 7
        ) {
          visits.delete(walker.id);
          occupied.delete(walker.id);
          continue;
        }
        for (const vehicle of traffic) {
          closestVehicle = Math.min(closestVehicle, minObbDistance(walker, vehicle));
        }
        const part = occupiedPart(walker);
        const previous = occupied.get(walker.id);
        occupied.set(walker.id, part);
        if (part >= 0) {
          expect(phase.ns).toBe("red");
          if (part !== previous) expect(phase.ew).toBe("green");
        }
        // Only the outer pavements complete a walk. Waiting between carriageways preserves progress.
        if (part < 0 && along >= -4 && along <= length + 4) continue;
        const stop = along < -4 ? -1 : along > length + 4 ? 3 : part;
        const path = visits.get(walker.id) ?? [];
        if (path.at(-1) === stop) continue;
        path.push(stop);
        visits.set(walker.id, path);
        if (path.length === 5) traversals.add(path.join(","));
      }
    }
    expect(passingVehicles.size).toBeGreaterThan(0);
    expect(closestVehicle).toBeLessThan(10);
    expect(closestVehicle).toBeGreaterThan(0);
    expect(traversals).toEqual(new Set(["-1,0,1,2,3", "3,2,1,0,-1"]));
  } finally {
    sim.dispose();
  }
}, 45_000);

it("walks both southern crossings from pavement to pavement in live traffic", () => {
  const world = HOME_NEIGHBORHOOD;
  const sim = createLifeSimulation(
    world,
    90422,
    {
      motorbikeToCarRatio: 6,
      pedestriansPer100m: 3.5,
      coreFocusRadius: 200,
      signalIntersection: HOME_SIGNAL_INTERSECTION,
    },
    planMassing(world, HOME_ENRICHMENT!),
  );
  const crossings = [716738900, 716735608].map((way) => {
    const road = world.roads.find((item) => item.localId.includes(`-way-${way}-`))!;
    const [west, east] = [...road.polylineENU].sort((a, b) => a[0] - b[0]);
    const dx = east![0] - west![0];
    const dz = east![1] - west![1];
    const length = Math.hypot(dx, dz);
    const visits = new Map<number, { start: number; last: number; median: boolean }>();
    const directions = new Set<number>();
    let gap = Infinity;
    return {
      sample(walker: LifeAgent, frame: number) {
        const x = walker.x - west![0];
        const z = walker.z - west![1];
        const along = (x * dx + z * dz) / length;
        const lateral = Math.abs(x * dz - z * dx) / length;
        if (lateral > 1.5 || along < -8 || along > length + 8) return;
        // Both sets of stripes end 5.12 m from their carriageway axes.
        const side = along < -5.13 ? -1 : along > length + 5.13 ? 1 : 0;
        let visit = visits.get(walker.id);
        if (!visit || visit.last !== frame - 1) {
          visit = { start: side, last: frame, median: false };
          visits.set(walker.id, visit);
        }
        visit.last = frame;
        if (Math.abs(along - length / 2) < 0.3) visit.median = true;
        if (side) {
          if (visit.start === -side && visit.median) directions.add(side);
          visit.start = side;
          visit.median = false;
          return;
        }
        for (const vehicle of sim.agents) {
          if (!vehicle.active || !vehicles.has(vehicle.kind)) continue;
          if (Math.abs(walker.x - vehicle.x) > 12 || Math.abs(walker.z - vehicle.z) > 12) continue;
          gap = Math.min(gap, minObbDistance(walker, vehicle));
        }
      },
      verify() {
        expect(directions, String(way)).toEqual(new Set([-1, 1]));
        expect(gap, String(way)).toBeLessThan(10);
        expect(gap, String(way)).toBeGreaterThan(0);
      },
    };
  });
  try {
    for (let frame = 0; frame < 180 * 30; frame++) {
      sim.update(1 / 30, { tier: "mid", hour: 15.5, weather: "sunny" });
      for (const agent of sim.agents) {
        if (agent.active && !agent.ending && agent.kind === "pedestrian") {
          for (const crossing of crossings) crossing.sample(agent, frame);
        }
      }
    }
    for (const crossing of crossings) crossing.verify();
  } finally {
    sim.dispose();
  }
}, 45_000);

it("keeps vehicles out of interior cul-de-sac spurs while walkers round turnaround cleanly without interior despawns", () => {
  const culDeSac = world([
    road(
      "main-west",
      [
        [-150, 0],
        [0, 0],
      ],
      8,
    ),
    road(
      "main-east",
      [
        [0, 0],
        [150, 0],
      ],
      8,
    ),
    road(
      "spur",
      [
        [0, 0],
        [0, 35],
      ],
      8,
    ),
  ]);
  const sim = createLifeSimulation(culDeSac, 31, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 12,
  });
  const spurEdgeId = sim.graph.edges.find((e) => e.roadId === "spur")!.id;
  let vehicleOnSpur = 0;
  let spurWalkerVisits = 0;
  let spurReturnCount = 0;
  const visitedSpurWalker = new Set<number>();

  const metrics = probeTrafficRun(
    sim,
    2700,
    { tier: "mid", density: 1, hour: 12, speed: 1 },
    100,
    (_frame, prev) => {
      for (const a of sim.agents) {
        if (!a.active) continue;
        if (a.edge === spurEdgeId) {
          if (vehicles.has(a.kind)) vehicleOnSpur++;
          else if (!visitedSpurWalker.has(a.id)) {
            visitedSpurWalker.add(a.id);
            spurWalkerVisits++;
          }
        } else {
          const p = prev.get(a.id);
          if (p && p.edge === spurEdgeId && !vehicles.has(a.kind)) spurReturnCount++;
        }
      }
    },
  );

  expect(vehicleOnSpur).toBe(0);
  expect(spurWalkerVisits).toBeGreaterThan(0);
  expect(spurReturnCount).toBeGreaterThan(0);
  expect(metrics.midCoreDespawns).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("enforces signal stop-line waiting on red while allowing opposing green traffic to cross concurrently", () => {
  const signalCross = world([
    road(
      "west",
      [
        [-90, 0],
        [0, 0],
      ],
      9,
    ),
    road(
      "east",
      [
        [0, 0],
        [90, 0],
      ],
      9,
    ),
    road(
      "north",
      [
        [0, -90],
        [0, 0],
      ],
      9,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 90],
      ],
      9,
    ),
  ]);
  const sim = createLifeSimulation(signalCross, 53, {
    motorbikeToCarRatio: 3,
    pedestriansPer100m: 6,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const nsEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  let redEntries = 0;
  let redStops = 0;
  let concurrentOpposing = 0;
  const posAt30s = new Map<number, [number, number]>();
  const maxDispOverTwoCycles = new Map<number, number>();
  const respawnedDuringSpan = new Set<number>();

  const metrics = probeTrafficRun(
    sim,
    2340,
    { tier: "mid", density: 1, hour: 12, speed: 1 },
    60,
    (frame, prev) => {
      const phase = resolveTrafficSignalPhase(sim.clock);
      const steadyWindow = sim.clock % 12 >= 1.5 && sim.clock % 12 <= 11.5;
      const activeInCenter: LifeAgent[] = [];
      for (const a of sim.agents) {
        if (frame > 900) {
          const p = prev.get(a.id);
          if (p && !p.active && a.active) respawnedDuringSpan.add(a.id);
        }
        if (!a.active) continue;
        if (frame > 900 && !respawnedDuringSpan.has(a.id)) {
          const p0 = posAt30s.get(a.id);
          if (p0) {
            const disp = Math.hypot(a.x - p0[0], a.z - p0[1]);
            if (disp > (maxDispOverTwoCycles.get(a.id) ?? 0)) maxDispOverTwoCycles.set(a.id, disp);
          }
        }
        if (a.junction === centerNode && vehicles.has(a.kind)) activeInCenter.push(a);
        const isNs = nsEdges.has(a.edge);
        const aspect = isNs ? phase.ns : phase.ew;
        if (steadyWindow && aspect === "red" && vehicles.has(a.kind)) {
          const p = prev.get(a.id);
          if (p && p.junction === -1 && a.junction === centerNode) redEntries++;
          const distCenter = Math.hypot(a.x, a.z);
          if (a.junction === -1 && a.speed < 0.05 && distCenter >= 3 && distCenter <= 30)
            redStops++;
        }
      }
      if (frame === 900) {
        for (const a of sim.agents) {
          if (a.active && a.kind !== "vendor") {
            posAt30s.set(a.id, [a.x, a.z]);
            maxDispOverTwoCycles.set(a.id, 0);
          }
        }
      }
      for (let i = 0; i < activeInCenter.length; i++) {
        for (let j = i + 1; j < activeInCenter.length; j++) {
          const a = activeInCenter[i]!;
          const b = activeInCenter[j]!;
          const dot =
            Math.cos(a.rotation) * Math.cos(b.rotation) +
            Math.sin(a.rotation) * Math.sin(b.rotation);
          if (dot < -0.9) concurrentOpposing++;
        }
      }
    },
  );

  const deadlockedOverTwoCycles = sim.agents.filter(
    (a) =>
      a.active &&
      a.kind !== "vendor" &&
      !respawnedDuringSpan.has(a.id) &&
      posAt30s.has(a.id) &&
      (maxDispOverTwoCycles.get(a.id) ?? 0) < 0.5,
  );
  expect(redEntries).toBe(0);
  expect(redStops).toBeGreaterThan(0);
  expect(concurrentOpposing).toBeGreaterThan(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(deadlockedOverTwoCycles).toHaveLength(0);
  sim.dispose();
}, 20_000);

it("smoothly bridges a 0.75 m lateral lane-offset jump without step or heading snaps", () => {
  const widthJump = world([
    road(
      "narrow",
      [
        [-100, 0],
        [0, 0],
      ],
      6,
    ),
    road(
      "wide",
      [
        [0, 0],
        [100, 0],
      ],
      9,
    ),
  ]);
  const sim = createLifeSimulation(widthJump, 79, {
    motorbikeToCarRatio: 3,
    pedestriansPer100m: 6,
  });
  const metrics = probeTrafficRun(sim, 1350, { tier: "mid", density: 1, hour: 12, speed: 1 }, 60);
  expect(sim.diagnostics.edgeTransitions).toBeGreaterThan(0);
  expect(metrics.maxStepDist).toBeLessThanOrEqual(0.35);
  expect(metrics.maxHeadingDeltaDeg).toBeLessThanOrEqual(9);
  expect(metrics.visualOverlaps).toBe(0);
  sim.dispose();
}, 20_000);

it("enforces short-median downstream connector lock even when usable lane length fits one vehicle", () => {
  const oneWayRoad = (
    id: string,
    points: [number, number][],
    width: number,
    direction: "forward" | "both",
  ): RoadSegment => ({
    ...road(id, points, width),
    sidewalkWidths: [0.4, 0.4],
    direction,
  });
  const shortMedianNet = world([
    oneWayRoad(
      "west-approach",
      [
        [-60, 0],
        [0, 0],
      ],
      2.0,
      "forward",
    ),
    oneWayRoad(
      "cross-a-north",
      [
        [0, -40],
        [0, 0],
      ],
      2.0,
      "forward",
    ),
    oneWayRoad(
      "cross-a-south",
      [
        [0, 40],
        [0, 0],
      ],
      2.0,
      "forward",
    ),
    oneWayRoad(
      "short-median",
      [
        [0, 0],
        [9.6, 0],
      ],
      2.0,
      "forward",
    ),
    oneWayRoad(
      "cross-b",
      [
        [9.6, -40],
        [9.6, 40],
      ],
      2.0,
      "both",
    ),
    oneWayRoad(
      "east-exit",
      [
        [9.6, 0],
        [69.6, 0],
      ],
      2.0,
      "forward",
    ),
  ]);
  const sim = createLifeSimulation(shortMedianNet, 97, {
    motorbikeToCarRatio: 10,
    pedestriansPer100m: 0,
  });
  const medianEdgeId = sim.graph.edges.find((e) => e.roadId === "short-median")!.id;
  const routing = buildRoutingNetwork(sim.graph, () => true, null, shortMedianNet);
  for (const kind of ["motorbike", "bicycle", "tricycle"] as const) {
    const lane = routing.forKind(kind).lanes[medianEdgeId * 2]!;
    const usable = lane.length - lane.trimStart - lane.trimEnd;
    expect(usable).toBeGreaterThanOrEqual(LIFE_DIMENSIONS[kind].length + 1.5);
    expect(lane.length).toBeLessThan(Math.max(10.0, LIFE_DIMENSIONS[kind].length + 3.0));
  }
  const nodeA = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 0.1)!.id;
  const nodeB = sim.graph.nodes.find((n) => Math.hypot(n.x - 9.6, n.z) < 0.1)!.id;
  const incomingNodeAEdges = new Set(
    sim.graph.edges.filter((e) => e.to === nodeA).map((e) => e.id),
  );
  const blockedWhileNodeBOccupied = new Set<number>();
  let prevNodeBAgents = new Set<number>();
  let blockedAttemptsWhileNodeBOccupied = 0;
  let admittedAfterNodeBCleared = 0;
  let concurrentNodeACommitWhileNodeBOccupied = 0;
  const metrics = probeTrafficRun(
    sim,
    2400,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev) => {
      const isNodeB = (agent: { committedJunction?: number; junction: number }) =>
        (agent.committedJunction ?? -1) === nodeB || agent.junction === nodeB;
      const isNodeA = (agent: { committedJunction?: number; junction: number }) =>
        (agent.committedJunction ?? -1) === nodeA || agent.junction === nodeA;
      const nodeBAgents = new Set<number>();
      let nodeAOccupied = false;
      let medianOccupied = false;
      for (const a of sim.agents) {
        if (!a.active || !vehicles.has(a.kind)) continue;
        if (isNodeB(a)) nodeBAgents.add(a.id);
        if (isNodeA(a)) nodeAOccupied = true;
        if (a.edge === medianEdgeId && a.junction === -1) medianOccupied = true;
      }
      const nodeBContinuouslyOccupied = [...nodeBAgents].some((id) => prevNodeBAgents.has(id));
      const nodeBOccupied = nodeBAgents.size > 0;
      for (const a of sim.agents) {
        if (!a.active || !vehicles.has(a.kind)) continue;
        const p = prev.get(a.id);
        const plannedMedian = a.plannedTargetEdge === medianEdgeId;
        if (
          plannedMedian &&
          incomingNodeAEdges.has(a.edge) &&
          !isNodeA(a) &&
          a.speed < 0.05 &&
          Math.hypot(a.x, a.z) < 8 &&
          !nodeAOccupied &&
          !medianOccupied &&
          nodeBContinuouslyOccupied
        ) {
          const lane = routing.forKind(a.kind).lanes[medianEdgeId * 2]!;
          expect(lane.length - lane.trimStart - lane.trimEnd).toBeGreaterThanOrEqual(
            LIFE_DIMENSIONS[a.kind].length + 1.5,
          );
          if (!blockedWhileNodeBOccupied.has(a.id)) {
            blockedWhileNodeBOccupied.add(a.id);
            blockedAttemptsWhileNodeBOccupied++;
          }
        }
        if (p && !isNodeA(p) && isNodeA(a) && plannedMedian) {
          if (nodeBContinuouslyOccupied) {
            concurrentNodeACommitWhileNodeBOccupied++;
          }
          if (!nodeBOccupied && blockedWhileNodeBOccupied.delete(a.id)) {
            admittedAfterNodeBCleared++;
          }
        }
      }
      prevNodeBAgents = nodeBAgents;
    },
  );
  expect(blockedAttemptsWhileNodeBOccupied).toBeGreaterThan(0);
  expect(admittedAfterNodeBCleared).toBeGreaterThan(0);
  expect(concurrentNodeACommitWhileNodeBOccupied).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("holds pedestrians during crosswalk clearance and checks signal state on alternate links", () => {
  const signalCross = world([
    road(
      "west",
      [
        [-90, 0],
        [0, 0],
      ],
      9,
    ),
    road(
      "east",
      [
        [0, 0],
        [90, 0],
      ],
      9,
    ),
    road(
      "north",
      [
        [0, -90],
        [0, 0],
      ],
      9,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 90],
      ],
      9,
    ),
  ]);
  const sim = createLifeSimulation(signalCross, 67, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 18,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const nsEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  const signalCrossIndex = createRoadSurfaceIndex(signalCross);
  const crossedAxisByTurn = buildCrossedAxisMap(
    sim.graph,
    signalCrossIndex,
    signalCross,
    centerNode,
  );
  const entryMeta = new Map<number, { targetEdge: number; longCross: boolean }>();
  const departedCenterIds = new Set<number>();
  const pedHoldStreak = new Map<number, number>();
  const pedHalfL = LIFE_DIMENSIONS.pedestrian.halfLength;
  const pedHalfW = LIFE_DIMENSIONS.pedestrian.halfWidth;
  let maxIndividualPedHoldTicks = 0;
  let validWalkEntries = 0;
  let completedWalkEntries = 0;
  let illegalClearanceOrRedEntries = 0;
  let targetEdgeMismatches = 0;
  let pedInConflictingGreenCarriageway = 0;
  let pedApproachBoxChecked = 0;
  let pedCommittedApproachBoxChecked = 0;
  let pedCrossingBoxOccupied = 0;
  let pedDepartureBoxChecked = 0;

  const metrics = probeTrafficRun(
    sim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      const tInHalf = ((stepClock % 12) + 12) % 12;
      const postSignalPhase = resolveTrafficSignalPhase(sim.clock);
      for (const a of sim.agents) {
        if (!a.active || a.kind !== "pedestrian") {
          pedHoldStreak.set(a.id, 0);
          departedCenterIds.delete(a.id);
          continue;
        }
        const p = prev.get(a.id);
        if (p && p.junction === centerNode && a.junction === -1) {
          departedCenterIds.add(a.id);
        }
        if (a.junction === centerNode || Math.hypot(a.x, a.z) > 18) {
          departedCenterIds.delete(a.id);
        }
        const boxMask = sampleRoadCarriagewayAxesForBox(
          signalCrossIndex,
          a.x,
          a.z,
          a.rotation,
          pedHalfL,
          pedHalfW,
          0.02,
          0,
        );
        if (
          (postSignalPhase.ns === "green" && (boxMask & 1) !== 0) ||
          (postSignalPhase.ew === "green" && (boxMask & 2) !== 0)
        ) {
          pedInConflictingGreenCarriageway++;
        }
        const distCenter = Math.hypot(a.x, a.z);
        if (a.junction === centerNode) {
          if (boxMask !== 0) pedCrossingBoxOccupied++;
        } else if (distCenter <= 18) {
          if (departedCenterIds.has(a.id)) {
            pedDepartureBoxChecked++;
          } else {
            const edge = sim.graph.edges[a.edge]!;
            if (
              (a.direction > 0 && edge.to === centerNode) ||
              (a.direction < 0 && edge.from === centerNode)
            ) {
              pedApproachBoxChecked++;
              if (a.committedJunction === centerNode) pedCommittedApproachBoxChecked++;
            }
          }
        }
        const incomingEdge = p && p.junction === -1 ? p.edge : a.edge;
        const plannedEdge = a.plannedTargetEdge ?? -1;
        const crossedMask = crossedAxisByTurn.get(`${incomingEdge}->${plannedEdge}`) ?? 0;
        const walkAspect = aspectForCrossedMask(crossedMask, phase);
        const isNs = nsEdges.has(incomingEdge);
        const approachAspect = isNs ? phase.ns : phase.ew;
        if (
          a.junction === -1 &&
          ((walkAspect ?? approachAspect) !== "green" || tInHalf >= 8.0) &&
          a.speed < 0.05 &&
          distCenter >= 5 &&
          distCenter <= 18
        ) {
          const nextStreak = (pedHoldStreak.get(a.id) ?? 0) + 1;
          pedHoldStreak.set(a.id, nextStreak);
          if (nextStreak > maxIndividualPedHoldTicks) maxIndividualPedHoldTicks = nextStreak;
        } else {
          pedHoldStreak.set(a.id, 0);
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        const connLen = a.committedConnectorLength ?? 0;
        const isCross = a.committedConnectorCrosswalk === true;
        const legalAtCommit = walkAspect !== null && walkAspect === "green" && tInHalf < 8.0;
        if (pCommitted === -1 && aCommitted === centerNode) {
          entryMeta.set(a.id, { targetEdge: plannedEdge, longCross: isCross });
          if (isCross) {
            if (legalAtCommit) validWalkEntries++;
            else illegalClearanceOrRedEntries++;
          }
        } else if (p && p.junction === -1 && a.junction === centerNode && !entryMeta.has(a.id)) {
          entryMeta.set(a.id, { targetEdge: plannedEdge, longCross: isCross });
          if (connLen <= 0 || (isCross && !legalAtCommit)) {
            illegalClearanceOrRedEntries++;
          } else if (isCross) {
            validWalkEntries++;
          }
        } else if (
          p &&
          p.junction === -1 &&
          pCommitted === centerNode &&
          aCommitted === -1 &&
          a.junction === -1
        ) {
          entryMeta.delete(a.id);
        }
        if (p && p.junction === centerNode && a.junction === -1) {
          const meta = entryMeta.get(a.id);
          entryMeta.delete(a.id);
          if (!meta) {
            illegalClearanceOrRedEntries++;
          } else {
            if (meta.targetEdge !== -1 && a.edge !== meta.targetEdge) {
              targetEdgeMismatches++;
            }
            if (meta.longCross) completedWalkEntries++;
          }
        }
      }
    },
  );

  expect(validWalkEntries).toBeGreaterThan(0);
  expect(completedWalkEntries).toBeGreaterThan(0);
  expect(maxIndividualPedHoldTicks).toBeGreaterThanOrEqual(30);
  expect(pedApproachBoxChecked).toBeGreaterThan(0);
  expect(pedCommittedApproachBoxChecked).toBeGreaterThan(0);
  expect(pedCrossingBoxOccupied).toBeGreaterThan(0);
  expect(pedDepartureBoxChecked).toBeGreaterThan(0);
  expect(illegalClearanceOrRedEntries).toBe(0);
  expect(pedInConflictingGreenCarriageway).toBe(0);
  expect(targetEdgeMismatches).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();

  // Rainy wide crossings require longer mid-green clearance margin so walkers never remain in carriageway at next phase
  const rainSim = createLifeSimulation(signalCross, 67, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 18,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const rainCenterNode = rainSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const rainCrossedAxisByTurn = buildCrossedAxisMap(
    rainSim.graph,
    signalCrossIndex,
    signalCross,
    rainCenterNode,
  );
  const rainEntryMeta = new Map<number, { longCross: boolean; plannedEdge: number }>();
  const rainDepartedCenterIds = new Set<number>();
  let rainValidWalkEntries = 0;
  let rainCompletedCrossings = 0;
  let rainHeldMidGreen = 0;
  let rainIllegalEntries = 0;
  let rainPedInConflictingGreenCarriageway = 0;
  let rainApproachBoxChecked = 0;
  let rainCommittedApproachBoxChecked = 0;
  let rainCrossingBoxOccupied = 0;
  let rainDepartureBoxChecked = 0;
  const rainMetrics = probeTrafficRun(
    rainSim,
    3600,
    { tier: "high", density: 1, hour: 12, weather: "rain", speed: 1 },
    60,
    (frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      const tInHalf = ((stepClock % 12) + 12) % 12;
      const postSignalPhase = resolveTrafficSignalPhase(rainSim.clock);
      for (const a of rainSim.agents) {
        if (!a.active || a.kind !== "pedestrian") {
          rainDepartedCenterIds.delete(a.id);
          rainEntryMeta.delete(a.id);
          continue;
        }
        const p = prev.get(a.id);
        if (p && p.active && p.junction === rainCenterNode && a.junction === -1) {
          rainDepartedCenterIds.add(a.id);
        }
        if (a.junction === rainCenterNode || Math.hypot(a.x, a.z) > 18) {
          rainDepartedCenterIds.delete(a.id);
        }
        const boxMask = sampleRoadCarriagewayAxesForBox(
          signalCrossIndex,
          a.x,
          a.z,
          a.rotation,
          pedHalfL,
          pedHalfW,
          0.02,
          0,
        );
        if (
          (postSignalPhase.ns === "green" && (boxMask & 1) !== 0) ||
          (postSignalPhase.ew === "green" && (boxMask & 2) !== 0)
        ) {
          rainPedInConflictingGreenCarriageway++;
        }
        const rainDistCenter = Math.hypot(a.x, a.z);
        if (a.junction === rainCenterNode) {
          if (boxMask !== 0) rainCrossingBoxOccupied++;
        } else if (rainDistCenter <= 18) {
          if (rainDepartedCenterIds.has(a.id)) {
            rainDepartureBoxChecked++;
          } else {
            const edge = rainSim.graph.edges[a.edge]!;
            if (
              (a.direction > 0 && edge.to === rainCenterNode) ||
              (a.direction < 0 && edge.from === rainCenterNode)
            ) {
              rainApproachBoxChecked++;
              if (a.committedJunction === rainCenterNode) rainCommittedApproachBoxChecked++;
            }
          }
        }
        if (frame === 0) continue;
        const incomingEdge = p && p.active && p.junction === -1 ? p.edge : a.edge;
        const plannedEdge = a.plannedTargetEdge ?? -1;
        const crossedMask = rainCrossedAxisByTurn.get(`${incomingEdge}->${plannedEdge}`) ?? 0;
        const walkAspect = aspectForCrossedMask(crossedMask, phase);
        if (
          a.junction === -1 &&
          walkAspect === "green" &&
          tInHalf >= 4.0 &&
          tInHalf < 8.0 &&
          a.speed < 0.05 &&
          rainDistCenter >= 5 &&
          rainDistCenter <= 18
        ) {
          rainHeldMidGreen++;
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        const isCross = a.committedConnectorCrosswalk === true;
        const legalAtCommit = walkAspect !== null && walkAspect === "green" && tInHalf < 8.0;
        if (pCommitted === -1 && aCommitted === rainCenterNode) {
          rainEntryMeta.set(a.id, { longCross: isCross, plannedEdge });
          if (isCross) {
            if (legalAtCommit) rainValidWalkEntries++;
            else rainIllegalEntries++;
          }
        } else if (
          p &&
          p.active &&
          p.junction === -1 &&
          a.junction === rainCenterNode &&
          !rainEntryMeta.has(a.id)
        ) {
          rainEntryMeta.set(a.id, { longCross: isCross, plannedEdge });
          if (isCross) {
            if (legalAtCommit) rainValidWalkEntries++;
            else rainIllegalEntries++;
          }
        } else if (
          p &&
          p.active &&
          p.junction === -1 &&
          pCommitted === rainCenterNode &&
          aCommitted === -1 &&
          a.junction === -1
        ) {
          rainEntryMeta.delete(a.id);
        }
        if (p && p.junction === rainCenterNode && a.junction === -1) {
          const meta = rainEntryMeta.get(a.id);
          if (p.active && meta?.longCross && meta.plannedEdge >= 0 && a.edge === meta.plannedEdge) {
            rainCompletedCrossings++;
          }
          rainEntryMeta.delete(a.id);
        }
      }
    },
  );
  expect(rainValidWalkEntries).toBeGreaterThan(0);
  expect(rainCompletedCrossings).toBeGreaterThan(0);
  expect(rainHeldMidGreen).toBeGreaterThan(0);
  expect(rainApproachBoxChecked).toBeGreaterThan(0);
  expect(rainCommittedApproachBoxChecked).toBeGreaterThan(0);
  expect(rainCrossingBoxOccupied).toBeGreaterThan(0);
  expect(rainDepartureBoxChecked).toBeGreaterThan(0);
  expect(rainIllegalEntries).toBe(0);
  expect(rainPedInConflictingGreenCarriageway).toBe(0);
  expect(rainMetrics.visualOverlaps).toBe(0);
  expect(rainMetrics.stalled30s).toBe(0);
  rainSim.dispose();

  // Congested short stub exercises alternate-link selection alongside signalized >5 m crosswalks
  const forcedAltCross = world([
    road(
      "west",
      [
        [-55, 0],
        [0, 0],
      ],
      9,
    ),
    road(
      "east",
      [
        [0, 0],
        [55, 0],
      ],
      9,
    ),
    road(
      "south-stub",
      [
        [0, 0],
        [0, 9],
      ],
      4,
    ),
  ]);
  const altSim = createLifeSimulation(forcedAltCross, 202, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 32,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const altCenter = altSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const altWestEdge = altSim.graph.edges.find((e) => e.roadId === "west")!.id;
  const altEastEdge = altSim.graph.edges.find((e) => e.roadId === "east")!.id;
  const altSouthEdge = altSim.graph.edges.find((e) => e.roadId === "south-stub")!.id;
  const altNsEdges = new Set([altSouthEdge]);
  const altEntryMeta = new Map<number, { targetEdge: number; longCross: boolean }>();
  const altPedWaitStreak = new Map<number, number>();
  let maxAltPedWaitTicks = 0;
  let altValidCrosswalks = 0;
  let altCompletedCrosswalks = 0;
  let altIllegalCrosswalks = 0;
  let altTargetEdgeMismatches = 0;
  let observedAgentLinkSwitches = 0;
  let provenPedAltBlocksDuringClearance = 0;
  let altSwitchesToCrosswalkDuringClearance = 0;
  let twoAxisAltEntries = 0;
  let unobstructedLongSidewalkPassesDuringHold = 0;

  const isSignalCrosswalkTarget = (fromEdge: number, targetEdge: number) =>
    fromEdge === altWestEdge && targetEdge === altEastEdge;

  const altSurfaceIndex = createRoadSurfaceIndex(forcedAltCross);
  const altCrossedAxisByTurn = buildCrossedAxisMap(
    altSim.graph,
    altSurfaceIndex,
    forcedAltCross,
    altCenter,
  );

  const altMetrics = probeTrafficRun(
    altSim,
    3600,
    { tier: "ultra", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      const tInHalf = ((stepClock % 12) + 12) % 12;

      for (const a of altSim.agents) {
        if (!a.active || a.kind !== "pedestrian") {
          altPedWaitStreak.set(a.id, 0);
          continue;
        }
        const p = prev.get(a.id);
        const incomingEdge = p && p.junction === -1 ? p.edge : a.edge;
        const approachAspect = altNsEdges.has(incomingEdge) ? phase.ns : phase.ew;

        let streak = altPedWaitStreak.get(a.id) ?? 0;
        if (a.junction === -1 && a.speed < 0.05 && Math.hypot(a.x, a.z) < 16) {
          streak += 1;
          if (streak > maxAltPedWaitTicks) maxAltPedWaitTicks = streak;
        } else {
          streak = 0;
        }
        altPedWaitStreak.set(a.id, streak);

        if (
          a.junction === -1 &&
          a.edge === altWestEdge &&
          a.plannedTargetEdge === altSouthEdge &&
          a.blockedAltTargetEdge === altEastEdge &&
          phase.ew === "green" &&
          tInHalf >= 8.0 &&
          (a.waitTicks ?? 0) >= 30 &&
          streak >= 30
        ) {
          provenPedAltBlocksDuringClearance++;
        }

        const pPlanned = p?.plannedTargetEdge ?? -1;
        const aPlanned = a.plannedTargetEdge ?? -1;
        if (
          p &&
          p.active &&
          p.junction === -1 &&
          a.junction === -1 &&
          p.edge === a.edge &&
          pPlanned !== -1 &&
          aPlanned !== -1 &&
          pPlanned !== aPlanned
        ) {
          observedAgentLinkSwitches++;
          const switchWalkMask = altCrossedAxisByTurn.get(`${a.edge}->${aPlanned}`) ?? 0;
          const switchWalkAspect = aspectForCrossedMask(switchWalkMask, phase);
          if (
            isSignalCrosswalkTarget(a.edge, aPlanned) &&
            (switchWalkAspect !== "green" || tInHalf >= 8.0)
          ) {
            altSwitchesToCrosswalkDuringClearance++;
          }
        }

        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        const connLen = a.committedConnectorLength ?? 0;
        const isCross = a.committedConnectorCrosswalk === true;
        const turnWalkMask = altCrossedAxisByTurn.get(`${incomingEdge}->${aPlanned}`) ?? 0;
        const walkAspect =
          turnWalkMask === 0 ? approachAspect : aspectForCrossedMask(turnWalkMask, phase);
        const legalAtCommit = walkAspect === "green" && tInHalf < 8.0;
        const isRejectedTwoAxisTurn =
          (incomingEdge === altEastEdge && aPlanned === altSouthEdge) ||
          (incomingEdge === altSouthEdge && aPlanned === altWestEdge);
        if (pCommitted === -1 && aCommitted === altCenter) {
          altEntryMeta.set(a.id, { targetEdge: aPlanned, longCross: isCross });
          if (isRejectedTwoAxisTurn) twoAxisAltEntries++;
          if (isCross) {
            if (legalAtCommit) altValidCrosswalks++;
            else altIllegalCrosswalks++;
          } else if (incomingEdge === altEastEdge && aPlanned === altWestEdge && connLen > 5.0) {
            if (phase.ew !== "green" || tInHalf >= 8.0) {
              unobstructedLongSidewalkPassesDuringHold++;
            }
          }
        } else if (p && p.junction === -1 && a.junction === altCenter && !altEntryMeta.has(a.id)) {
          altEntryMeta.set(a.id, { targetEdge: aPlanned, longCross: isCross });
          if (isRejectedTwoAxisTurn) twoAxisAltEntries++;
          if (connLen <= 0 || (isCross && !legalAtCommit)) {
            altIllegalCrosswalks++;
          } else if (isCross) {
            altValidCrosswalks++;
          } else if (incomingEdge === altEastEdge && aPlanned === altWestEdge && connLen > 5.0) {
            if (phase.ew !== "green" || tInHalf >= 8.0) {
              unobstructedLongSidewalkPassesDuringHold++;
            }
          }
        } else if (
          p &&
          p.junction === -1 &&
          pCommitted === altCenter &&
          aCommitted === -1 &&
          a.junction === -1
        ) {
          altEntryMeta.delete(a.id);
        }

        if (p && p.junction === altCenter && a.junction === -1) {
          const meta = altEntryMeta.get(a.id);
          altEntryMeta.delete(a.id);
          if (!meta) {
            altIllegalCrosswalks++;
          } else {
            if (meta.targetEdge !== -1 && a.edge !== meta.targetEdge) {
              altTargetEdgeMismatches++;
            }
            if (meta.longCross) altCompletedCrosswalks++;
          }
        }
      }
    },
  );
  expect(maxAltPedWaitTicks).toBeGreaterThanOrEqual(30);
  expect(altSim.diagnostics.altLinkSwitches).toBeGreaterThan(0);
  expect(observedAgentLinkSwitches).toBeGreaterThan(0);
  expect(provenPedAltBlocksDuringClearance).toBeGreaterThan(0);
  expect(altSwitchesToCrosswalkDuringClearance).toBe(0);
  expect(twoAxisAltEntries).toBe(0);
  expect(altValidCrosswalks).toBeGreaterThan(0);
  expect(altCompletedCrosswalks).toBeGreaterThan(0);
  expect(altIllegalCrosswalks).toBe(0);
  expect(altTargetEdgeMismatches).toBe(0);
  expect(unobstructedLongSidewalkPassesDuringHold).toBeGreaterThan(0);
  expect(altMetrics.visualOverlaps).toBe(0);
  expect(altMetrics.stalled30s).toBe(0);
  altSim.dispose();

  // Angled T-junction verifies single-axis EW crossing from an EW approach and rejection of asymmetric two-axis crossings
  const neT = world([
    road(
      "west",
      [
        [-70, 0],
        [0, 0],
      ],
      6,
    ),
    road(
      "east",
      [
        [0, 0],
        [70, 0],
      ],
      6,
    ),
    road(
      "ne-branch",
      [
        [0, 0],
        [24, -65],
      ],
      4,
    ),
  ]);
  const neTGraph = buildLifeGraph(neT);
  const neTIndex = createRoadSurfaceIndex(neT);
  const neTNet = buildRoutingNetwork(neTGraph, () => true, null, neT);
  const neTPed = neTNet.forKind("pedestrian");
  const neTPose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const sampleRawCrossedAxes = (fromRoadId: string, toRoadId: string) => {
    let matched = 0;
    let ns = 0;
    let ew = 0;
    for (let dId = 0; dId < neTPed.lanes.length; dId++) {
      const lane = neTPed.lanes[dId]!;
      const toNode = neTGraph.nodes[lane.toNode]!;
      if (
        neTGraph.edges[lane.edgeId]!.roadId !== fromRoadId ||
        Math.hypot(toNode.x, toNode.z) > 1
      ) {
        continue;
      }
      for (const link of neTPed.transitions[dId]!) {
        if (neTGraph.edges[neTPed.lanes[link.toDId]!.edgeId]!.roadId !== toRoadId) continue;
        matched++;
        const conn = neTNet.connectors[link.connectorId]!;
        const steps = Math.max(4, Math.ceil(conn.length / 0.5));
        for (let s = 1; s < steps; s++) {
          samplePieceChain(conn.pieces, (conn.length * s) / steps, neTPose);
          const m = sampleRoadCarriagewayAxes(neTIndex, neTPose.x, neTPose.z, 0.02, 0);
          if ((m & 1) !== 0) ns++;
          if ((m & 2) !== 0) ew++;
        }
      }
    }
    return { matched, ns, ew };
  };
  const westToNeCounts = sampleRawCrossedAxes("west", "ne-branch");
  const neToEastCounts = sampleRawCrossedAxes("ne-branch", "east");
  expect(westToNeCounts.matched).toBeGreaterThan(0);
  expect(westToNeCounts.ns).toBe(0);
  expect(westToNeCounts.ew).toBeGreaterThan(0);
  expect(neToEastCounts.matched).toBeGreaterThan(0);
  expect(neToEastCounts.ns).toBeGreaterThan(0);
  expect(neToEastCounts.ew).toBeGreaterThan(0);
  expect(neToEastCounts.ns).not.toBe(neToEastCounts.ew);

  const neTSim = createLifeSimulation(neT, 127, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 32,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const neTCenter = neTSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const neTWestEdge = neTSim.graph.edges.find((e) => e.roadId === "west")!.id;
  const neTEastEdge = neTSim.graph.edges.find((e) => e.roadId === "east")!.id;
  const neTBranchEdge = neTSim.graph.edges.find((e) => e.roadId === "ne-branch")!.id;
  const neTCrossedAxisByTurn = buildCrossedAxisMap(neTSim.graph, neTIndex, neT, neTCenter);
  const incomingEdgeAxisMask = (edgeId: number): 1 | 2 => {
    const edge = neTSim.graph.edges[edgeId]!;
    const fn = neTSim.graph.nodes[edge.from]!;
    const tn = neTSim.graph.nodes[edge.to]!;
    return Math.abs(tn.z - fn.z) >= Math.abs(tn.x - fn.x) ? 1 : 2;
  };
  const neTEntryMeta = new Map<number, { targetEdge: number; longCross: boolean }>();
  let ewApproachCrossingEwValidEntries = 0;
  let ewApproachCrossingEwDuringEwGreen = 0;
  let diffAxisTurnEntries = 0;
  let asymmetricTwoAxisEntries = 0;
  let neTValidCrosswalks = 0;
  let neTIllegalCrosswalks = 0;

  const neTMetrics = probeTrafficRun(
    neTSim,
    3600,
    { tier: "ultra", density: 1, hour: 12, speed: 1 },
    60,
    (frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      const tInHalf = ((stepClock % 12) + 12) % 12;
      for (const a of neTSim.agents) {
        if (!a.active || a.kind !== "pedestrian") continue;
        const plannedEdge = a.plannedTargetEdge ?? -1;
        if (a.junction === -1 && a.edge === neTBranchEdge && plannedEdge === neTEastEdge) {
          asymmetricTwoAxisEntries++;
        }
        if (frame === 0) continue;
        const p = prev.get(a.id);
        const incomingEdge = p && p.active && p.junction === -1 ? p.edge : a.edge;
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        const connLen = a.committedConnectorLength ?? 0;
        const isCross = a.committedConnectorCrosswalk === true;
        const crossedMask = neTCrossedAxisByTurn.get(`${incomingEdge}->${plannedEdge}`) ?? 0;
        const walkAspect = aspectForCrossedMask(crossedMask, phase);
        const incomingAxis = incomingEdgeAxisMask(incomingEdge);
        const diffAxisTurn =
          (crossedMask & 3) !== 0 &&
          (crossedMask & 3) !== 3 &&
          crossedMask !== (incomingAxis === 1 ? 2 : 1);
        const ewTurnCrossingOwnRoad = incomingEdge === neTWestEdge && plannedEdge === neTBranchEdge;
        const asymmetricTwoAxisTurn = incomingEdge === neTBranchEdge && plannedEdge === neTEastEdge;
        const legalAtCommit = walkAspect !== null && walkAspect === "green" && tInHalf < 8.0;
        if (pCommitted === -1 && aCommitted === neTCenter) {
          neTEntryMeta.set(a.id, { targetEdge: plannedEdge, longCross: isCross });
          if (asymmetricTwoAxisTurn) asymmetricTwoAxisEntries++;
          if (isCross) {
            if (legalAtCommit) {
              neTValidCrosswalks++;
              if (diffAxisTurn) diffAxisTurnEntries++;
              if (ewTurnCrossingOwnRoad) ewApproachCrossingEwValidEntries++;
            } else {
              neTIllegalCrosswalks++;
              if (ewTurnCrossingOwnRoad && phase.ew === "green") {
                ewApproachCrossingEwDuringEwGreen++;
              }
            }
          }
        } else if (
          p &&
          p.active &&
          p.junction === -1 &&
          a.junction === neTCenter &&
          !neTEntryMeta.has(a.id)
        ) {
          neTEntryMeta.set(a.id, { targetEdge: plannedEdge, longCross: isCross });
          if (asymmetricTwoAxisTurn) asymmetricTwoAxisEntries++;
          if (connLen <= 0 || (isCross && !legalAtCommit)) {
            neTIllegalCrosswalks++;
            if (ewTurnCrossingOwnRoad && phase.ew === "green") {
              ewApproachCrossingEwDuringEwGreen++;
            }
          } else if (isCross) {
            neTValidCrosswalks++;
            if (diffAxisTurn) diffAxisTurnEntries++;
            if (ewTurnCrossingOwnRoad) ewApproachCrossingEwValidEntries++;
          }
        } else if (
          p &&
          p.junction === -1 &&
          pCommitted === neTCenter &&
          aCommitted === -1 &&
          a.junction === -1
        ) {
          neTEntryMeta.delete(a.id);
        }
        if (p && p.junction === neTCenter && a.junction === -1) {
          neTEntryMeta.delete(a.id);
        }
      }
    },
  );
  expect(diffAxisTurnEntries).toBeGreaterThan(0);
  expect(ewApproachCrossingEwValidEntries).toBeGreaterThan(0);
  expect(ewApproachCrossingEwDuringEwGreen).toBe(0);
  expect(asymmetricTwoAxisEntries).toBe(0);
  expect(neTValidCrosswalks).toBeGreaterThan(0);
  expect(neTIllegalCrosswalks).toBe(0);
  expect(neTMetrics.visualOverlaps).toBe(0);
  expect(neTMetrics.stalled30s).toBe(0);
  neTSim.dispose();

  // Narrow (2 m) junction where straight crossing connector is <= 5 m must still enforce red/clearance signal gating
  const rNarrow = (id: string, pts: [number, number][]): RoadSegment => ({
    ...road(id, pts, 2.0),
    sidewalkWidths: [0.7, 0.7],
  });
  const narrowShortCross = world([
    rNarrow("w-outer", [
      [-40, 0],
      [-4.5, 0],
    ]),
    rNarrow("w-inner", [
      [-4.5, 0],
      [0, 0],
    ]),
    rNarrow("e-inner", [
      [0, 0],
      [4.5, 0],
    ]),
    rNarrow("e-outer", [
      [4.5, 0],
      [40, 0],
    ]),
    rNarrow("n-arm", [
      [0, -40],
      [0, 0],
    ]),
    rNarrow("s-arm", [
      [0, 0],
      [0, 40],
    ]),
    rNarrow("w-branch", [
      [-4.5, 0],
      [-4.5, 40],
    ]),
    rNarrow("e-branch", [
      [4.5, 0],
      [4.5, 40],
    ]),
  ]);
  const shortCrossSim = createLifeSimulation(narrowShortCross, 157, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 28,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 3 },
  });
  const shortCenter = shortCrossSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 0.1)!.id;
  const wInnerEdge = shortCrossSim.graph.edges.find((e) => e.roadId === "w-inner")!.id;
  const eInnerEdge = shortCrossSim.graph.edges.find((e) => e.roadId === "e-inner")!.id;
  const isStraightEwCross = (fromEdge: number, toEdge: number) =>
    (fromEdge === wInnerEdge && toEdge === eInnerEdge) ||
    (fromEdge === eInnerEdge && toEdge === wInnerEdge);
  let shortCrossHeld = 0;
  let shortCrossValidEntries = 0;
  let shortCrossIllegalEntries = 0;
  const shortCrossMetrics = probeTrafficRun(
    shortCrossSim,
    3600,
    { tier: "ultra", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      const tInHalf = ((stepClock % 12) + 12) % 12;
      const legalEw = phase.ew === "green" && tInHalf < 8.0;
      for (const a of shortCrossSim.agents) {
        if (!a.active || a.kind !== "pedestrian") continue;
        const p = prev.get(a.id);
        const incomingEdge = p && p.junction === -1 ? p.edge : a.edge;
        const targetEdge = a.plannedTargetEdge ?? -1;
        if (!isStraightEwCross(incomingEdge, targetEdge)) continue;
        if (a.junction === -1 && !legalEw && a.speed < 0.05 && Math.hypot(a.x, a.z) < 6) {
          shortCrossHeld++;
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (
          (pCommitted === -1 && aCommitted === shortCenter) ||
          (p && pCommitted === -1 && p.junction === -1 && a.junction === shortCenter)
        ) {
          expect(a.committedConnectorCrosswalk).toBe(true);
          expect(a.committedConnectorLength ?? 0).toBeLessThanOrEqual(5.0);
          if (legalEw) shortCrossValidEntries++;
          else shortCrossIllegalEntries++;
        }
      }
    },
  );
  expect(shortCrossHeld).toBeGreaterThan(0);
  expect(shortCrossValidEntries).toBeGreaterThan(0);
  expect(shortCrossIllegalEntries).toBe(0);
  expect(shortCrossMetrics.visualOverlaps).toBe(0);
  expect(shortCrossMetrics.stalled30s).toBe(0);
  shortCrossSim.dispose();
}, 45_000);

it("holds vehicles on short (<14 m) boundary-crossing approaches during red", () => {
  const shortApproachWorld = world([
    road(
      "north-feed",
      [
        [0, -80],
        [0, -9],
      ],
      6,
    ),
    road(
      "north-short",
      [
        [0, -9],
        [0, 0],
      ],
      6,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 80],
      ],
      6,
    ),
    road(
      "west",
      [
        [-80, 0],
        [0, 0],
      ],
      6,
    ),
    road(
      "east",
      [
        [0, 0],
        [80, 0],
      ],
      6,
    ),
  ]);
  const sim = createLifeSimulation(shortApproachWorld, 131, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 6 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const northShortEdge = sim.graph.edges.find((e) => e.roadId === "north-short")!;
  expect(northShortEdge.length).toBeCloseTo(9, 4);

  let heldNorthOnRed = 0;
  let validNorthEntries = 0;
  let illegalNorthRedEntries = 0;
  const metrics = probeTrafficRun(
    sim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      for (const a of sim.agents) {
        if (!a.active || !vehicles.has(a.kind)) continue;
        const p = prev.get(a.id);
        const approachEdge = p && p.junction === -1 ? p.edge : a.edge;
        if (approachEdge !== northShortEdge.id) continue;
        if (a.junction === -1 && phase.ns === "red" && a.speed < 0.05) {
          heldNorthOnRed++;
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (
          (pCommitted === -1 && aCommitted === centerNode) ||
          (p && pCommitted === -1 && p.junction === -1 && a.junction === centerNode)
        ) {
          if (phase.ns === "red") illegalNorthRedEntries++;
          else validNorthEntries++;
        }
      }
    },
  );
  expect(validNorthEntries).toBeGreaterThan(0);
  expect(heldNorthOnRed).toBeGreaterThan(0);
  expect(illegalNorthRedEntries).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();

  // Internal approach wholly inside innerRadius entering a signalNode must still hold vehicles on red
  const internalApproachWorld = world([
    road(
      "north-outer",
      [
        [0, -80],
        [0, -12],
      ],
      6,
    ),
    road(
      "north-inner",
      [
        [0, -12],
        [0, 0],
      ],
      6,
    ),
    road(
      "west",
      [
        [-80, 0],
        [0, 0],
      ],
      6,
    ),
    road(
      "east",
      [
        [0, 0],
        [80, 0],
      ],
      6,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 80],
      ],
      6,
    ),
  ]);
  const innerSim = createLifeSimulation(internalApproachWorld, 137, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 15 },
  });
  const innerCenter = innerSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const innerApproachEdge = innerSim.graph.edges.find((e) => e.roadId === "north-inner")!;
  expect(
    Math.hypot(
      innerSim.graph.nodes[innerApproachEdge.from]!.x,
      innerSim.graph.nodes[innerApproachEdge.from]!.z,
    ),
  ).toBeLessThanOrEqual(15);
  expect(
    Math.hypot(
      innerSim.graph.nodes[innerApproachEdge.to]!.x,
      innerSim.graph.nodes[innerApproachEdge.to]!.z,
    ),
  ).toBeLessThanOrEqual(15);

  let heldInternalOnRed = 0;
  let validInternalEntries = 0;
  let illegalInternalRedEntries = 0;
  const innerMetrics = probeTrafficRun(
    innerSim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      for (const a of innerSim.agents) {
        if (!a.active || !vehicles.has(a.kind)) continue;
        const p = prev.get(a.id);
        const approachEdge = p && p.junction === -1 ? p.edge : a.edge;
        if (approachEdge !== innerApproachEdge.id) continue;
        if (a.junction === -1 && phase.ns === "red" && a.speed < 0.05) {
          heldInternalOnRed++;
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (
          (pCommitted === -1 && aCommitted === innerCenter) ||
          (p && pCommitted === -1 && p.junction === -1 && a.junction === innerCenter)
        ) {
          if (phase.ns === "red") illegalInternalRedEntries++;
          else validInternalEntries++;
        }
      }
    },
  );
  expect(validInternalEntries).toBeGreaterThan(0);
  expect(heldInternalOnRed).toBeGreaterThan(0);
  expect(illegalInternalRedEntries).toBe(0);
  expect(innerMetrics.visualOverlaps).toBe(0);
  expect(innerMetrics.stalled30s).toBe(0);
  innerSim.dispose();

  // Four-way intersection where ALL four approaches are split 9 m from (0, 0) inside innerRadius 14 must signalize the center node
  const fourSplitWorld = world([
    road(
      "north-outer",
      [
        [0, -80],
        [0, -9],
      ],
      6,
    ),
    road(
      "north-inner",
      [
        [0, -9],
        [0, 0],
      ],
      6,
    ),
    road(
      "south-outer",
      [
        [0, 80],
        [0, 9],
      ],
      6,
    ),
    road(
      "south-inner",
      [
        [0, 9],
        [0, 0],
      ],
      6,
    ),
    road(
      "west-outer",
      [
        [-80, 0],
        [-9, 0],
      ],
      6,
    ),
    road(
      "west-inner",
      [
        [-9, 0],
        [0, 0],
      ],
      6,
    ),
    road(
      "east-outer",
      [
        [80, 0],
        [9, 0],
      ],
      6,
    ),
    road(
      "east-inner",
      [
        [9, 0],
        [0, 0],
      ],
      6,
    ),
  ]);
  const fourSplitSim = createLifeSimulation(fourSplitWorld, 139, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const splitCenter = fourSplitSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const nsInnerEdges = new Set(
    fourSplitSim.graph.edges
      .filter((e) => e.roadId === "north-inner" || e.roadId === "south-inner")
      .map((e) => e.id),
  );
  const ewInnerEdges = new Set(
    fourSplitSim.graph.edges
      .filter((e) => e.roadId === "west-inner" || e.roadId === "east-inner")
      .map((e) => e.id),
  );
  let heldSplitOnRed = 0;
  let validSplitEntries = 0;
  let illegalSplitRedEntries = 0;
  const fourSplitMetrics = probeTrafficRun(
    fourSplitSim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      for (const a of fourSplitSim.agents) {
        if (!a.active || !vehicles.has(a.kind)) continue;
        const p = prev.get(a.id);
        const approachEdge = p && p.junction === -1 ? p.edge : a.edge;
        const aspect = nsInnerEdges.has(approachEdge)
          ? phase.ns
          : ewInnerEdges.has(approachEdge)
            ? phase.ew
            : null;
        if (!aspect) continue;
        if (a.junction === -1 && aspect === "red" && a.speed < 0.05) heldSplitOnRed++;
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (
          (pCommitted === -1 && aCommitted === splitCenter) ||
          (p && pCommitted === -1 && p.junction === -1 && a.junction === splitCenter)
        ) {
          if (aspect === "red") illegalSplitRedEntries++;
          else validSplitEntries++;
        }
      }
    },
  );
  expect(validSplitEntries).toBeGreaterThan(0);
  expect(heldSplitOnRed).toBeGreaterThan(0);
  expect(illegalSplitRedEntries).toBe(0);
  expect(fourSplitMetrics.visualOverlaps).toBe(0);
  expect(fourSplitMetrics.stalled30s).toBe(0);
  fourSplitSim.dispose();

  // Bent approach whose chord is predominantly E-W but terminal approach is N-S must use N-S phase
  const bentApproachWorld = world([
    road(
      "bent-north",
      [
        [-90, -16],
        [0, -16],
        [0, 0],
      ],
      6,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 90],
      ],
      6,
    ),
    road(
      "west",
      [
        [-90, 0],
        [0, 0],
      ],
      6,
    ),
    road(
      "east",
      [
        [0, 0],
        [70, 0],
      ],
      6,
    ),
  ]);
  const bentSim = createLifeSimulation(bentApproachWorld, 149, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const bentCenter = bentSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const bentEdge = bentSim.graph.edges.find((e) => e.roadId === "bent-north")!;
  const bentFrom = bentSim.graph.nodes[bentEdge.from]!;
  const bentTo = bentSim.graph.nodes[bentEdge.to]!;
  expect(Math.abs(bentTo.x - bentFrom.x)).toBeGreaterThan(Math.abs(bentTo.z - bentFrom.z));
  const bentInboundDir = bentEdge.to === bentCenter ? 1 : -1;
  let heldBentOnNsRed = 0;
  let validBentEntries = 0;
  let bentEntriesDuringEwRed = 0;
  let illegalBentNsRedEntries = 0;
  const bentMetrics = probeTrafficRun(
    bentSim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      for (const a of bentSim.agents) {
        if (!a.active || !vehicles.has(a.kind)) continue;
        const p = prev.get(a.id);
        const approachEdge = p && p.junction === -1 ? p.edge : a.edge;
        if (approachEdge !== bentEdge.id) continue;
        if (
          a.junction === -1 &&
          a.direction === bentInboundDir &&
          phase.ns === "red" &&
          a.speed < 0.05
        ) {
          heldBentOnNsRed++;
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (
          (pCommitted === -1 && aCommitted === bentCenter) ||
          (p && pCommitted === -1 && p.junction === -1 && a.junction === bentCenter)
        ) {
          if (phase.ns === "red") illegalBentNsRedEntries++;
          else {
            validBentEntries++;
            if (phase.ew === "red") bentEntriesDuringEwRed++;
          }
        }
      }
    },
  );
  expect(validBentEntries).toBeGreaterThan(0);
  expect(bentEntriesDuringEwRed).toBeGreaterThan(0);
  expect(heldBentOnNsRed).toBeGreaterThan(0);
  expect(illegalBentNsRedEntries).toBe(0);
  expect(bentMetrics.visualOverlaps).toBe(0);
  expect(bentMetrics.stalled30s).toBe(0);
  bentSim.dispose();
}, 20_000);

it("prunes permanently infeasible wide signalized crosswalks and routes pedestrians onto surviving links without signal violations", () => {
  const wideArterialCross = world([
    road(
      "west",
      [
        [-90, 0],
        [0, 0],
      ],
      16,
    ),
    road(
      "east",
      [
        [0, 0],
        [90, 0],
      ],
      16,
    ),
    road(
      "north",
      [
        [0, -90],
        [0, 0],
      ],
      9,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 90],
      ],
      9,
    ),
  ]);
  const sim = createLifeSimulation(wideArterialCross, 83, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 18,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 18 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const northEdge = sim.graph.edges.find((e) => e.roadId === "north")!;
  const southEdge = sim.graph.edges.find((e) => e.roadId === "south")!;
  const westEdge = sim.graph.edges.find((e) => e.roadId === "west")!;
  const eastEdge = sim.graph.edges.find((e) => e.roadId === "east")!;
  const unfilteredNet = buildRoutingNetwork(sim.graph, () => true, null, wideArterialCross);
  const northInboundDId = northEdge.to === centerNode ? northEdge.id * 2 : northEdge.id * 2 + 1;
  const southInboundDId = southEdge.to === centerNode ? southEdge.id * 2 : southEdge.id * 2 + 1;
  const unfilteredNorthTargets = unfilteredNet
    .forKind("pedestrian")
    .transitions[northInboundDId]!.map(
      (link) =>
        sim.graph.edges[unfilteredNet.forKind("pedestrian").lanes[link.toDId]!.edgeId]!.roadId,
    );
  const unfilteredSouthTargets = unfilteredNet
    .forKind("pedestrian")
    .transitions[southInboundDId]!.map(
      (link) =>
        sim.graph.edges[unfilteredNet.forKind("pedestrian").lanes[link.toDId]!.edgeId]!.roadId,
    );
  expect(unfilteredNorthTargets).toContain("south");
  expect(unfilteredSouthTargets).toContain("north");

  const nsEdges = new Set([northEdge.id, southEdge.id]);
  const surfaceIndex = createRoadSurfaceIndex(wideArterialCross);
  const wideCrossedAxisByTurn = buildCrossedAxisMap(
    sim.graph,
    surfaceIndex,
    wideArterialCross,
    centerNode,
  );
  let pedInConflictingGreenCarriageway = 0;
  let illegalEntries = 0;
  let wideForbiddenPlanned = 0;
  let wideForbiddenCrossings = 0;
  let northToWestCompletions = 0;
  let southToEastCompletions = 0;
  let ewFeasibleCrosswalkCompletions = 0;
  const lastApproachEdge = new Map<number, number>();

  const metrics = probeTrafficRun(
    sim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      const tInHalf = ((stepClock % 12) + 12) % 12;
      const postSignalPhase = resolveTrafficSignalPhase(sim.clock);
      for (const a of sim.agents) {
        if (a.kind !== "pedestrian") continue;
        if (!a.active) {
          lastApproachEdge.delete(a.id);
          continue;
        }
        if (a.junction === centerNode) {
          const axisMask = sampleRoadCarriagewayAxes(surfaceIndex, a.x, a.z, 0.02, 0);
          if (
            (postSignalPhase.ns === "green" && (axisMask & 1) !== 0) ||
            (postSignalPhase.ew === "green" && (axisMask & 2) !== 0)
          ) {
            pedInConflictingGreenCarriageway++;
          }
        }
        const p = prev.get(a.id);
        if (a.junction === -1) {
          if (
            (a.edge === northEdge.id && a.plannedTargetEdge === southEdge.id) ||
            (a.edge === southEdge.id && a.plannedTargetEdge === northEdge.id)
          ) {
            wideForbiddenPlanned++;
          }
          const fromEdge = lastApproachEdge.get(a.id);
          if (p?.active && fromEdge !== undefined && fromEdge !== a.edge) {
            if (
              (fromEdge === northEdge.id && a.edge === southEdge.id) ||
              (fromEdge === southEdge.id && a.edge === northEdge.id)
            ) {
              wideForbiddenCrossings++;
            }
            if (fromEdge === northEdge.id && a.edge === westEdge.id) {
              northToWestCompletions++;
            }
            if (fromEdge === southEdge.id && a.edge === eastEdge.id) {
              southToEastCompletions++;
            }
            if (
              (fromEdge === westEdge.id && a.edge === eastEdge.id) ||
              (fromEdge === eastEdge.id && a.edge === westEdge.id)
            ) {
              ewFeasibleCrosswalkCompletions++;
            }
          }
          lastApproachEdge.set(a.id, a.edge);
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (pCommitted === -1 && aCommitted === centerNode && a.committedConnectorCrosswalk) {
          const incomingEdge = p && p.junction === -1 ? p.edge : a.edge;
          const crossedMask =
            wideCrossedAxisByTurn.get(`${incomingEdge}->${a.plannedTargetEdge ?? -1}`) ?? 0;
          const aspect = aspectForCrossedMask(crossedMask, phase);
          if (aspect !== "green" || tInHalf >= 8.0) {
            illegalEntries++;
          }
        }
      }
    },
  );

  expect(wideForbiddenPlanned).toBe(0);
  expect(wideForbiddenCrossings).toBe(0);
  expect(northToWestCompletions).toBeGreaterThan(0);
  expect(southToEastCompletions).toBeGreaterThan(0);
  expect(ewFeasibleCrosswalkCompletions).toBeGreaterThan(0);
  expect(illegalEntries).toBe(0);
  expect(pedInConflictingGreenCarriageway).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("excludes single-exit approaches with infeasible 1-axis crosswalks and reroutes dynamically under storm flood", () => {
  const mkFootprintBlock = (id: string, x0: number, z0: number, x1: number, z1: number) => ({
    localId: id,
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [x0, z0] as [number, number],
          [x1, z0] as [number, number],
          [x1, z1] as [number, number],
          [x0, z1] as [number, number],
          [x0, z0] as [number, number],
        ],
      ],
    },
    footprintKind: "footprint" as const,
    wallHeight: 8,
    roofType: "flat" as const,
    provenance,
  });

  const singleExitWorld = world([
    road(
      "west",
      [
        [-90, 0],
        [0, 0],
      ],
      22,
    ),
    road(
      "east",
      [
        [0, 0],
        [90, 0],
      ],
      22,
    ),
    road(
      "north",
      [
        [0, -90],
        [0, 0],
      ],
      9,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 90],
      ],
      9,
    ),
  ]);
  singleExitWorld.buildings = [
    mkFootprintBlock("nw-block", -12, -15, -7, -11),
    mkFootprintBlock("se-entry-block", 12, 11, 16, 14),
  ];

  const seSim = createLifeSimulation(singleExitWorld, 83, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 24,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 18 },
  });
  const northEdge = seSim.graph.edges.find((e) => e.roadId === "north")!;
  const centerNodeId = seSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const unfilteredNet = buildRoutingNetwork(
    seSim.graph,
    (x, z) => {
      for (const b of singleExitWorld.buildings) {
        if (b.geometry.type !== "Polygon") continue;
        const ring = b.geometry.coordinates[0]!;
        if (
          x >= ring[0]![0]! - 0.3 &&
          x <= ring[1]![0]! + 0.3 &&
          z >= ring[0]![1]! - 0.3 &&
          z <= ring[2]![1]! + 0.3
        ) {
          return false;
        }
      }
      return true;
    },
    null,
    singleExitWorld,
  );
  const dInNorth = northEdge.to === centerNodeId ? northEdge.id * 2 : northEdge.id * 2 + 1;
  const unfilteredNorthTargets = unfilteredNet
    .forKind("pedestrian")
    .transitions[dInNorth]!.map(
      (link) =>
        seSim.graph.edges[unfilteredNet.forKind("pedestrian").lanes[link.toDId]!.edgeId]!.roadId,
    );
  expect(unfilteredNorthTargets).toEqual(["south"]);

  let northCurbWaiters = 0;
  const seMetrics = probeTrafficRun(
    seSim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    () => {
      for (const a of seSim.agents) {
        if (
          a.active &&
          a.kind === "pedestrian" &&
          a.edge === northEdge.id &&
          a.junction === -1 &&
          Math.hypot(a.x + 5.42, a.z + 13.32) < 5
        ) {
          northCurbWaiters++;
        }
      }
    },
  );
  expect(northCurbWaiters).toBe(0);
  expect(seMetrics.visualOverlaps).toBe(0);
  expect(seMetrics.stalled30s).toBe(0);
  seSim.dispose();

  const cross9 = world([
    road(
      "west",
      [
        [-90, 0],
        [0, 0],
      ],
      9,
    ),
    road(
      "east",
      [
        [0, 0],
        [90, 0],
      ],
      9,
    ),
    road(
      "north",
      [
        [0, -90],
        [0, 0],
      ],
      9,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 90],
      ],
      9,
    ),
  ]);
  const floodSim = createLifeSimulation(cross9, 89, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 18,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const floodCenter = floodSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const floodNsEdges = new Set(
    floodSim.graph.edges
      .filter((e) => e.roadId === "north" || e.roadId === "south")
      .map((e) => e.id),
  );
  const floodSurfaceIdx = createRoadSurfaceIndex(cross9);
  const floodCrossedAxisByTurn = buildCrossedAxisMap(
    floodSim.graph,
    floodSurfaceIdx,
    cross9,
    floodCenter,
  );
  let floodPedConflict = 0;
  let floodIllegalEntries = 0;
  const floodReroutedPedPlan = new Map<number, { fromEdge: number; toEdge: number }>();
  let floodPedReroutes = 0;
  let floodPedReroutedCompletions = 0;
  const isFloodStraightAxisPair = (edgeA: number, edgeB: number) =>
    floodNsEdges.has(edgeA) === floodNsEdges.has(edgeB);
  const floodMetrics = probeTrafficRun(
    floodSim,
    3600,
    { tier: "high", density: 1, hour: 12, weather: "storm", floodLevel: 0.6, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      const tInHalf = ((stepClock % 12) + 12) % 12;
      const postPhase = resolveTrafficSignalPhase(floodSim.clock);
      for (const a of floodSim.agents) {
        if (a.kind !== "pedestrian") continue;
        if (!a.active) {
          floodReroutedPedPlan.delete(a.id);
          continue;
        }
        if (a.junction === floodCenter) {
          const axisMask = sampleRoadCarriagewayAxes(floodSurfaceIdx, a.x, a.z, 0.02, 0);
          if (
            (postPhase.ns === "green" && (axisMask & 1) !== 0) ||
            (postPhase.ew === "green" && (axisMask & 2) !== 0)
          ) {
            floodPedConflict++;
          }
        }
        const p = prev.get(a.id);
        if (
          p &&
          p.active &&
          p.junction === -1 &&
          a.junction === -1 &&
          p.edge === a.edge &&
          (p.plannedTargetEdge ?? -1) >= 0 &&
          (a.plannedTargetEdge ?? -1) >= 0 &&
          p.plannedTargetEdge !== a.plannedTargetEdge &&
          isFloodStraightAxisPair(a.edge, p.plannedTargetEdge) &&
          !isFloodStraightAxisPair(a.edge, a.plannedTargetEdge!)
        ) {
          floodPedReroutes++;
          floodReroutedPedPlan.set(a.id, { fromEdge: a.edge, toEdge: a.plannedTargetEdge! });
        }
        const activePlan = floodReroutedPedPlan.get(a.id);
        if (activePlan && a.junction === -1) {
          if (a.edge === activePlan.toEdge) {
            floodPedReroutedCompletions++;
            floodReroutedPedPlan.delete(a.id);
          } else if (a.edge !== activePlan.fromEdge) {
            floodReroutedPedPlan.delete(a.id);
          }
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (pCommitted === -1 && aCommitted === floodCenter && a.committedConnectorCrosswalk) {
          const incomingEdge = p && p.junction === -1 ? p.edge : a.edge;
          const crossedMask =
            floodCrossedAxisByTurn.get(`${incomingEdge}->${a.plannedTargetEdge ?? -1}`) ?? 0;
          const aspect = aspectForCrossedMask(crossedMask, phase);
          if (aspect !== "green" || tInHalf >= 8.0) {
            floodIllegalEntries++;
          }
        }
      }
    },
  );
  expect(floodPedReroutes).toBeGreaterThan(0);
  expect(floodPedReroutedCompletions).toBeGreaterThan(0);
  expect(floodIllegalEntries).toBe(0);
  expect(floodPedConflict).toBe(0);
  expect(floodMetrics.visualOverlaps).toBe(0);
  expect(floodMetrics.stalled30s).toBe(0);
  floodSim.dispose();
}, 25_000);

it("recovers single-exit signalized pedestrians when weather switches to storm flood without red-signal violations", () => {
  const mkFootprintBlock = (id: string, x0: number, z0: number, x1: number, z1: number) => ({
    localId: id,
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [x0, z0] as [number, number],
          [x1, z0] as [number, number],
          [x1, z1] as [number, number],
          [x0, z1] as [number, number],
          [x0, z0] as [number, number],
        ],
      ],
    },
    footprintKind: "footprint" as const,
    wallHeight: 8,
    roofType: "flat" as const,
    provenance,
  });

  const stormSingleExitWorld = world([
    road(
      "west",
      [
        [-90, 0],
        [0, 0],
      ],
      9,
    ),
    road(
      "east",
      [
        [0, 0],
        [90, 0],
      ],
      9,
    ),
    road(
      "north",
      [
        [0, -90],
        [0, 0],
      ],
      9,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 90],
      ],
      9,
    ),
  ]);
  stormSingleExitWorld.buildings = [mkFootprintBlock("nw-block", -12, -9, -7, -5)];

  const sim = createLifeSimulation(stormSingleExitWorld, 89, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 24,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const northEdge = sim.graph.edges.find((e) => e.roadId === "north")!;
  const southEdge = sim.graph.edges.find((e) => e.roadId === "south")!;
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!;
  const inboundNorthDir = northEdge.to === centerNode.id ? 1 : -1;
  const nsEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  const surfaceIdx = createRoadSurfaceIndex(stormSingleExitWorld);
  const singleExitCrossedAxisByTurn = buildCrossedAxisMap(
    sim.graph,
    surfaceIdx,
    stormSingleExitWorld,
    centerNode.id,
  );

  let observedNorthPedestrians = 0;
  for (let frame = 0; frame < 600; frame += 1) {
    sim.update(1 / 30, {
      tier: "high",
      density: 1,
      hour: 12,
      weather: "sunny",
      floodLevel: 0,
      speed: 1,
    });
    for (const a of sim.agents) {
      if (
        a.active &&
        a.kind === "pedestrian" &&
        a.edge === northEdge.id &&
        a.direction === inboundNorthDir
      ) {
        expect(a.plannedTargetEdge).toBe(southEdge.id);
        observedNorthPedestrians += 1;
      }
    }
    if (frame >= 180 && observedNorthPedestrians >= 5) break;
  }
  expect(observedNorthPedestrians).toBeGreaterThan(0);

  let illegalEntries = 0;
  let pedConflictingGreen = 0;
  let crossedNorthToSouthDuringFlood = 0;
  let blockedAltOnSingleExit = 0;

  const metrics = probeTrafficRun(
    sim,
    3600,
    { tier: "high", density: 1, hour: 12, weather: "storm", floodLevel: 0.6, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      const tInHalf = ((stepClock % 12) + 12) % 12;
      const postPhase = resolveTrafficSignalPhase(sim.clock);
      for (const a of sim.agents) {
        if (!a.active || a.kind !== "pedestrian") continue;
        if (a.edge === northEdge.id && a.direction === inboundNorthDir && a.junction === -1) {
          expect(a.plannedTargetEdge).toBe(southEdge.id);
          if ((a.blockedAltTargetEdge ?? -1) >= 0) blockedAltOnSingleExit += 1;
        }
        if (a.junction === centerNode.id) {
          const axisMask = sampleRoadCarriagewayAxes(surfaceIdx, a.x, a.z, 0.02, 0);
          if (
            (postPhase.ns === "green" && (axisMask & 1) !== 0) ||
            (postPhase.ew === "green" && (axisMask & 2) !== 0)
          ) {
            pedConflictingGreen += 1;
          }
        }
        const p = prev.get(a.id);
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (pCommitted === -1 && aCommitted === centerNode.id && a.committedConnectorCrosswalk) {
          const incomingEdge = p && p.junction === -1 ? p.edge : a.edge;
          const crossedMask =
            singleExitCrossedAxisByTurn.get(`${incomingEdge}->${a.plannedTargetEdge ?? -1}`) ?? 0;
          const aspect = aspectForCrossedMask(crossedMask, phase);
          if (aspect !== "green" || tInHalf >= 8.0) {
            illegalEntries += 1;
          }
        }
        if (
          p &&
          p.junction === centerNode.id &&
          a.junction === -1 &&
          p.edge === northEdge.id &&
          a.edge === southEdge.id
        ) {
          crossedNorthToSouthDuringFlood += 1;
        }
      }
    },
  );

  expect(blockedAltOnSingleExit).toBe(0);
  expect(crossedNorthToSouthDuringFlood).toBeGreaterThan(0);
  expect(illegalEntries).toBe(0);
  expect(pedConflictingGreen).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("holds uncommitted agents past stopS on red and forbids acquiring a first reservation until green", () => {
  const shortApproachCross = world([
    road(
      "north-feed",
      [
        [0, -80],
        [0, -12],
      ],
      8,
    ),
    road(
      "upper-w",
      [
        [-80, -30],
        [0, -12],
      ],
      10,
    ),
    road(
      "upper-e",
      [
        [0, -12],
        [80, -30],
      ],
      10,
    ),
    road(
      "north-inner",
      [
        [0, -12],
        [0, 0],
      ],
      8,
    ),
    road(
      "west",
      [
        [-80, 0],
        [0, 0],
      ],
      12,
    ),
    road(
      "east",
      [
        [0, 0],
        [80, 0],
      ],
      12,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 80],
      ],
      8,
    ),
  ]);
  // Seed 38 reliably triggers an uncommitted red-stop overshoot on north-inner under exit-lane reservation fairness.
  const sim = createLifeSimulation(shortApproachCross, 38, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 6 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const northInnerEdge = sim.graph.edges.find((e) => e.roadId === "north-inner")!;
  const nsEdges = new Set(
    sim.graph.edges
      .filter((e) => e.roadId === "north-inner" || e.roadId === "south")
      .map((e) => e.id),
  );
  const ewEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "west" || e.roadId === "east").map((e) => e.id),
  );
  const approachStopLineByKindDIdTarget = new Map<string, number>();
  const approachDefaultStopLineByKindDId = new Map<string, number>();
  const routing = buildRoutingNetwork(sim.graph, () => true, null, shortApproachCross);
  for (const kind of ["car", "motorbike", "bus", "tricycle", "bicycle"] as const) {
    const kr = routing.forKind(kind);
    for (const lane of kr.lanes) {
      if (lane.toNode !== centerNode || lane.isPerimeterExit) continue;
      approachDefaultStopLineByKindDId.set(`${kind}:${lane.dId}`, lane.stopLineS);
      for (const link of kr.transitions[lane.dId]!) {
        const toEdge = kr.lanes[link.toDId]!.edgeId;
        approachStopLineByKindDIdTarget.set(
          `${kind}:${lane.dId}:${toEdge}`,
          Math.min(lane.stopLineS, link.fromS),
        );
      }
    }
  }

  let uncommittedPastStopOnRed = 0;
  let consecutiveStoppedPastStopOnRed = 0;
  let maxRedCreepMeters = 0;
  let maxRedSpeedPastStop = 0;
  const prevPastStopOnRed = new Map<number, { frame: number; edge: number; sMeters: number }>();
  let validGreenReservations = 0;
  let illegalRedReservations = 0;
  let illegalRedEntries = 0;
  let illegalNonGreenLandingsPastStop = 0;
  const prevVehicleSpeed = new Map<number, number>();
  const metrics = probeTrafficRun(
    sim,
    4800,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    70,
    (frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      for (const a of sim.agents) {
        if (!a.active || !vehicles.has(a.kind)) continue;
        const p = prev.get(a.id);
        const prevSpeed = prevVehicleSpeed.get(a.id) ?? a.speed;
        prevVehicleSpeed.set(a.id, a.speed);
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        const approachEdge = p && p.junction === -1 ? p.edge : a.edge;
        const isNs = nsEdges.has(approachEdge);
        const isEw = ewEdges.has(approachEdge);
        if (!isNs && !isEw) continue;
        const aspect = isNs ? phase.ns : phase.ew;

        if (a.junction === -1 && aCommitted === -1 && aspect === "red") {
          const edge = sim.graph.edges[a.edge]!;
          const approachingCenter =
            (edge.to === centerNode && a.direction === 1) ||
            (edge.from === centerNode && a.direction === -1);
          if (approachingCenter && a.edge === northInnerEdge.id) {
            const dId = a.edge * 2 + (a.direction > 0 ? 0 : 1);
            const rawStopLine =
              approachStopLineByKindDIdTarget.get(`${a.kind}:${dId}:${a.plannedTargetEdge}`) ??
              approachDefaultStopLineByKindDId.get(`${a.kind}:${dId}`);
            if (rawStopLine !== undefined) {
              const stopS = Math.max(0.1, rawStopLine - LIFE_DIMENSIONS[a.kind].halfLength - 0.25);
              const sMeters = a.direction > 0 ? a.distance : edge.length - a.distance;
              if (sMeters > stopS + 0.5) {
                uncommittedPastStopOnRed++;
                const prevRec = prevPastStopOnRed.get(a.id);
                if (prevRec && prevRec.frame === frame - 1 && prevRec.edge === a.edge) {
                  const deltaS = sMeters - prevRec.sMeters;
                  if (deltaS > maxRedCreepMeters) maxRedCreepMeters = deltaS;
                  if (a.speed > maxRedSpeedPastStop) maxRedSpeedPastStop = a.speed;
                  if (Math.abs(deltaS) <= 1e-4 && a.speed <= 0.01) {
                    consecutiveStoppedPastStopOnRed++;
                  }
                }
                prevPastStopOnRed.set(a.id, { frame, edge: a.edge, sMeters });
              } else {
                prevPastStopOnRed.delete(a.id);
              }
            }
          }
        } else {
          prevPastStopOnRed.delete(a.id);
        }
        if (pCommitted === -1 && aCommitted === centerNode) {
          if (aspect === "red") illegalRedReservations++;
          else if (aspect === "green") validGreenReservations++;
        }
        if (
          p &&
          p.junction === -1 &&
          a.junction === centerNode &&
          aspect === "red" &&
          (prevSpeed < 1.5 || pCommitted === -1)
        ) {
          illegalRedEntries++;
        }
        if (
          p &&
          p.junction !== -1 &&
          a.junction === -1 &&
          a.edge === northInnerEdge.id &&
          a.direction === 1 &&
          aspect !== "green"
        ) {
          const dId = a.edge * 2;
          const rawStopLine =
            approachStopLineByKindDIdTarget.get(`${a.kind}:${dId}:${a.plannedTargetEdge}`) ??
            approachDefaultStopLineByKindDId.get(`${a.kind}:${dId}`);
          if (rawStopLine !== undefined) {
            const stopS = Math.max(0.1, rawStopLine - LIFE_DIMENSIONS[a.kind].halfLength - 0.25);
            if (a.distance > stopS + 1e-4) {
              illegalNonGreenLandingsPastStop++;
            }
          }
        }
      }
    },
  );

  expect(uncommittedPastStopOnRed).toBeGreaterThan(0);
  expect(consecutiveStoppedPastStopOnRed).toBeGreaterThan(0);
  expect(maxRedCreepMeters).toBeLessThanOrEqual(1e-4);
  expect(maxRedSpeedPastStop).toBeLessThanOrEqual(0.01);
  expect(validGreenReservations).toBeGreaterThan(0);
  expect(illegalRedReservations).toBe(0);
  expect(illegalRedEntries).toBe(0);
  expect(illegalNonGreenLandingsPastStop).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("preserves admitted crosswalk pace when storm flood starts after reservation but before connector entry", () => {
  const cross9 = world([
    road(
      "west",
      [
        [-90, 0],
        [0, 0],
      ],
      9,
    ),
    road(
      "east",
      [
        [0, 0],
        [90, 0],
      ],
      9,
    ),
    road(
      "north",
      [
        [0, -90],
        [0, 0],
      ],
      9,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 90],
      ],
      9,
    ),
  ]);
  const sim = createLifeSimulation(cross9, 89, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 24,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const surfaceIdx = createRoadSurfaceIndex(cross9);
  const paceCrossedAxisByTurn = buildCrossedAxisMap(sim.graph, surfaceIdx, cross9, centerNode);
  const reservedUnderSunny = new Set<number>();
  const switchedBeforeConnEntry = new Set<number>();
  const enteredConnAfterSwitch = new Set<number>();
  const prevState = new Map<
    number,
    { active: boolean; junction: number; edge: number; committedJunction: number }
  >();
  for (const a of sim.agents) {
    prevState.set(a.id, {
      active: a.active,
      junction: a.junction,
      edge: a.edge,
      committedJunction: a.committedJunction ?? -1,
    });
  }

  let stormFloodActive = false;
  let completedSwitchedCrossings = 0;
  let maxSwitchedConnTargetSpeed = 0;
  let illegalEntries = 0;
  let pedConflictingGreen = 0;

  for (let frame = 0; frame < 3600; frame++) {
    const preClock = sim.clock;
    const usingStorm = stormFloodActive;
    sim.update(
      1 / 30,
      usingStorm
        ? { tier: "high", density: 1, hour: 12, weather: "storm", floodLevel: 0.6, speed: 1 }
        : { tier: "high", density: 1, hour: 12, weather: "sunny", floodLevel: 0, speed: 1 },
    );
    const phaseAtStep = resolveTrafficSignalPhase(preClock);
    const tInHalf = ((preClock % 12) + 12) % 12;
    const postPhase = resolveTrafficSignalPhase(sim.clock);

    for (const a of sim.agents) {
      if (!a.active || a.kind !== "pedestrian") {
        reservedUnderSunny.delete(a.id);
        switchedBeforeConnEntry.delete(a.id);
        enteredConnAfterSwitch.delete(a.id);
        prevState.set(a.id, {
          active: a.active,
          junction: a.junction,
          edge: a.edge,
          committedJunction: a.committedJunction ?? -1,
        });
        continue;
      }

      if (a.junction === centerNode) {
        const axisMask = sampleRoadCarriagewayAxes(surfaceIdx, a.x, a.z, 0.02, 0);
        if (
          (postPhase.ns === "green" && (axisMask & 1) !== 0) ||
          (postPhase.ew === "green" && (axisMask & 2) !== 0)
        ) {
          pedConflictingGreen++;
        }
      }

      const p = prevState.get(a.id);
      const pCommitted = p?.committedJunction ?? -1;
      const aCommitted = a.committedJunction ?? -1;
      if (pCommitted === -1 && aCommitted === centerNode && a.committedConnectorCrosswalk) {
        const incomingEdge = p && p.junction === -1 ? p.edge : a.edge;
        const crossedMask =
          paceCrossedAxisByTurn.get(`${incomingEdge}->${a.plannedTargetEdge ?? -1}`) ?? 0;
        const aspect = aspectForCrossedMask(crossedMask, phaseAtStep);
        if (aspect !== "green" || tInHalf >= 8.0) {
          illegalEntries++;
        }
        if (!usingStorm && a.junction === -1) {
          reservedUnderSunny.add(a.id);
        }
      }

      if (p && p.junction === centerNode && a.junction === -1) {
        if (enteredConnAfterSwitch.has(a.id)) {
          completedSwitchedCrossings++;
        }
        reservedUnderSunny.delete(a.id);
        switchedBeforeConnEntry.delete(a.id);
        enteredConnAfterSwitch.delete(a.id);
      } else if (usingStorm && reservedUnderSunny.has(a.id)) {
        if (aCommitted !== centerNode) {
          reservedUnderSunny.delete(a.id);
          switchedBeforeConnEntry.delete(a.id);
          enteredConnAfterSwitch.delete(a.id);
        } else if (a.junction === -1) {
          switchedBeforeConnEntry.add(a.id);
        } else if (a.junction === centerNode && switchedBeforeConnEntry.has(a.id)) {
          enteredConnAfterSwitch.add(a.id);
          if (a.targetSpeed > maxSwitchedConnTargetSpeed) {
            maxSwitchedConnTargetSpeed = a.targetSpeed;
          }
        }
      }

      prevState.set(a.id, {
        active: a.active,
        junction: a.junction,
        edge: a.edge,
        committedJunction: a.committedJunction ?? -1,
      });
    }

    stormFloodActive = reservedUnderSunny.size > 0;
  }

  expect(completedSwitchedCrossings).toBeGreaterThan(0);
  expect(maxSwitchedConnTargetSpeed).toBeGreaterThan(1.35);
  expect(illegalEntries).toBe(0);
  expect(pedConflictingGreen).toBe(0);
  sim.dispose();
}, 20_000);

it("catches kerb-grazing and corner-clipping crosswalks with the swept pedestrian box and prevents red-phase entries", () => {
  const grazeWorld = world([
    {
      ...road(
        "west",
        [
          [-90, 0],
          [0, 0],
        ],
        8,
      ),
      sidewalkWidths: [1.5, 0.56],
    },
    {
      ...road(
        "east",
        [
          [0, 0],
          [90, 0],
        ],
        8,
      ),
      sidewalkWidths: [0.56, 1.5],
    },
    {
      ...road(
        "north",
        [
          [0, -90],
          [0, 0],
        ],
        8,
      ),
      sidewalkWidths: [0.7, 0.7],
    },
    {
      ...road(
        "south",
        [
          [0, 0],
          [0, 90],
        ],
        8,
      ),
      sidewalkWidths: [0.7, 0.7],
    },
  ]);
  const grazeIdx = createRoadSurfaceIndex(grazeWorld);
  const pedDims = LIFE_DIMENSIONS.pedestrian;

  // Point centerline stays 0.15 m outside the NS carriageway while swept pedestrian width (0.28 m) clips bit 1.
  expect(sampleRoadCarriagewayAxes(grazeIdx, 4.15, 10, 0.02, 0)).toBe(0);
  expect(
    sampleRoadCarriagewayAxesForBox(
      grazeIdx,
      4.15,
      10,
      Math.PI / 2,
      pedDims.halfLength,
      pedDims.halfWidth,
      0.02,
      0,
    ) & 1,
  ).toBe(1);

  // Corner clip between 0.5 m centerline stations misses point sampling on both axes yet hits axes 1 and 2 via swept box.
  expect(sampleRoadCarriagewayAxes(grazeIdx, 4.1, 4.1, 0.02, 0)).toBe(0);
  expect(
    sampleRoadCarriagewayAxesForBox(
      grazeIdx,
      4.1,
      4.1,
      Math.PI / 2,
      0.25 + pedDims.halfLength,
      pedDims.halfWidth,
      0.02,
      0,
    ) & 3,
  ).toBe(3);

  const sim = createLifeSimulation(grazeWorld, 97, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 26,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const routing = buildRoutingNetwork(sim.graph, () => true, null, grazeWorld);
  const pedRouting = routing.forKind("pedestrian");
  const samplePose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const grazeEdgePairs = new Set<string>();

  for (const lane of pedRouting.lanes) {
    if (lane.toNode !== centerNode) continue;
    for (const link of pedRouting.transitions[lane.dId]!) {
      const conn = routing.connectors[link.connectorId]!;
      const fineSteps = Math.max(40, Math.ceil(conn.length / 0.05));
      let finePtMask = 0;
      for (let i = 0; i <= fineSteps; i++) {
        samplePieceChain(conn.pieces, (conn.length * i) / fineSteps, samplePose);
        finePtMask |= sampleRoadCarriagewayAxes(grazeIdx, samplePose.x, samplePose.z, 0.02, 0);
      }
      const boxSteps = Math.max(4, Math.ceil(conn.length / 0.25));
      const boxStepLen = conn.length / boxSteps;
      let boxMask = 0;
      for (let i = 0; i < boxSteps; i++) {
        samplePieceChain(conn.pieces, (i + 0.5) * boxStepLen, samplePose);
        boxMask |= sampleRoadCarriagewayAxesForBox(
          grazeIdx,
          samplePose.x,
          samplePose.z,
          samplePose.angle,
          boxStepLen * 0.5 + pedDims.halfLength,
          pedDims.halfWidth,
          0.02,
          0,
        );
      }
      if (finePtMask === 0 && (boxMask & 3) === 2) {
        const toLane = pedRouting.lanes[link.toDId]!;
        grazeEdgePairs.add(`${lane.edgeId}->${toLane.edgeId}`);
      }
    }
  }
  expect(grazeEdgePairs.size).toBeGreaterThan(0);

  let legalGrazeCommits = 0;
  let illegalGrazeCommits = 0;
  let completedGrazeCrossings = 0;
  let grazeHeldOnRed = 0;
  let pedBoxConflictingGreen = 0;
  const activeGrazeEntryEdge = new Map<number, number>();

  const metrics = probeTrafficRun(
    sim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    70,
    (_frame, prev, preClock) => {
      const prePhase = resolveTrafficSignalPhase(preClock);
      const postPhase = resolveTrafficSignalPhase(sim.clock);
      const tInHalf = ((preClock % 12) + 12) % 12;
      for (const a of sim.agents) {
        if (!a.active || a.kind !== "pedestrian") continue;
        if (a.junction === centerNode) {
          const axisMask = sampleRoadCarriagewayAxesForBox(
            grazeIdx,
            a.x,
            a.z,
            a.rotation,
            pedDims.halfLength,
            pedDims.halfWidth,
            0.02,
            0,
          );
          if (
            (postPhase.ns === "green" && (axisMask & 1) !== 0) ||
            (postPhase.ew === "green" && (axisMask & 2) !== 0)
          ) {
            pedBoxConflictingGreen++;
          }
        }
        const p = prev.get(a.id);
        const pCommitted = p?.committedJunction ?? -1;
        const planPair = `${a.edge}->${a.plannedTargetEdge}`;
        if (
          pCommitted === -1 &&
          a.committedJunction === centerNode &&
          grazeEdgePairs.has(planPair)
        ) {
          if (a.committedConnectorCrosswalk && prePhase.ns === "green" && tInHalf < 8.0) {
            legalGrazeCommits++;
          } else {
            illegalGrazeCommits++;
          }
        }
        if (p && p.junction === -1 && a.junction === centerNode) {
          activeGrazeEntryEdge.set(a.id, p.edge);
        } else if (p && p.junction === centerNode && a.junction === -1) {
          const entryEdge = activeGrazeEntryEdge.get(a.id);
          if (entryEdge !== undefined && grazeEdgePairs.has(`${entryEdge}->${a.edge}`)) {
            completedGrazeCrossings++;
          }
          activeGrazeEntryEdge.delete(a.id);
        }
        if (
          a.junction === -1 &&
          (a.committedJunction ?? -1) === -1 &&
          grazeEdgePairs.has(planPair) &&
          prePhase.ns !== "green"
        ) {
          const edge = sim.graph.edges[a.edge]!;
          const approachingCenter =
            (edge.to === centerNode && a.direction === 1) ||
            (edge.from === centerNode && a.direction === -1);
          if (approachingCenter && a.speed < 0.05 && Math.hypot(a.x, a.z) < 12) {
            grazeHeldOnRed++;
          }
        }
      }
    },
  );

  expect(legalGrazeCommits).toBeGreaterThan(0);
  expect(completedGrazeCrossings).toBeGreaterThan(0);
  expect(grazeHeldOnRed).toBeGreaterThan(0);
  expect(illegalGrazeCommits).toBe(0);
  expect(pedBoxConflictingGreen).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("keeps bent approach vehicle signal phase aligned with pedestrian crosswalk admission and box checks", () => {
  // West approach runs EW along [-90,-3] -> [-2,-3] then bends NS [-2,-3] -> [0,0] (|dz| > |dx| => NS signal group 1).
  const bentWorld = world([
    {
      ...road(
        "bent-west",
        [
          [-90, -3],
          [-2, -3],
          [0, 0],
        ],
        8,
      ),
      sidewalkWidths: [1.5, 1.5],
    },
    {
      ...road(
        "east",
        [
          [0, 0],
          [90, 0],
        ],
        8,
      ),
      sidewalkWidths: [1.5, 1.5],
    },
    {
      ...road(
        "south",
        [
          [0, 0],
          [0, 90],
        ],
        8,
      ),
      sidewalkWidths: [1.5, 1.5],
    },
  ]);
  const bentIdx = createRoadSurfaceIndex(bentWorld);
  const sim = createLifeSimulation(bentWorld, 113, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 20,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const bentEdge = sim.graph.edges.find((e) => e.roadId === "bent-west")!;
  const pedDims = LIFE_DIMENSIONS.pedestrian;

  let bentWestVehiclesPassed = 0;
  let bentWestVehicleWrongGreen = 0;
  let bentPedConflictingNsGreen = 0;
  let illegalBentCommits = 0;
  let completedBentCrossings = 0;
  const activeBentEntry = new Map<number, number>();
  const resolveBentToNs = (roadId: string): 1 | 2 | null => (roadId === "bent-west" ? 1 : null);

  const metrics = probeTrafficRun(
    sim,
    4200,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    70,
    (_frame, prev, preClock) => {
      const prePhase = resolveTrafficSignalPhase(preClock);
      const postPhase = resolveTrafficSignalPhase(sim.clock);
      for (const a of sim.agents) {
        if (!a.active) continue;
        const p = prev.get(a.id);
        if (vehicles.has(a.kind)) {
          if (p && p.junction === -1 && a.junction === centerNode && p.edge === bentEdge.id) {
            if (prePhase.ns === "green" || prePhase.ns === "yellow") {
              bentWestVehiclesPassed++;
            } else {
              bentWestVehicleWrongGreen++;
            }
          }
          continue;
        }
        if (a.kind !== "pedestrian") continue;
        if (a.junction === centerNode) {
          const bentCrossMask = sampleRoadCarriagewayAxesForBox(
            bentIdx,
            a.x,
            a.z,
            a.rotation,
            pedDims.halfLength,
            pedDims.halfWidth,
            0.02,
            0,
            resolveBentToNs,
          );
          if (postPhase.ns === "green" && (bentCrossMask & 1) !== 0) {
            bentPedConflictingNsGreen++;
          }
        }
        if (
          p &&
          (p.committedJunction ?? -1) === -1 &&
          a.committedJunction === centerNode &&
          a.committedConnectorCrosswalk
        ) {
          if (prePhase.ns === "green" && prePhase.ew !== "green" && a.edge === bentEdge.id) {
            illegalBentCommits++;
          }
        }
        if (p && p.junction === -1 && a.junction === centerNode) {
          activeBentEntry.set(a.id, p.edge);
        } else if (p && p.junction === centerNode && a.junction === -1) {
          if (activeBentEntry.get(a.id) === bentEdge.id) {
            completedBentCrossings++;
          }
          activeBentEntry.delete(a.id);
        }
      }
    },
  );

  expect(bentWestVehiclesPassed).toBeGreaterThan(0);
  expect(bentWestVehicleWrongGreen).toBe(0);
  expect(completedBentCrossings).toBeGreaterThan(0);
  expect(bentPedConflictingNsGreen).toBe(0);
  expect(illegalBentCommits).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("holds conflicting traffic when a crosswalk exit is blocked after reservation until the crossing clears", () => {
  const cross9 = world([
    {
      ...road(
        "west",
        [
          [-90, 0],
          [0, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "east",
        [
          [0, 0],
          [90, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "north",
        [
          [0, -90],
          [0, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "south",
        [
          [0, 0],
          [0, 90],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
  ]);
  const sim = createLifeSimulation(cross9, 41, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 20,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const settings: LifeSettings = { tier: "high", density: 1, hour: 12, weather: "sunny", speed: 1 };
  sim.update(1 / 30, settings);
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const nsEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  const surfaceIdx = createRoadSurfaceIndex(cross9);
  const resolveToNs = (roadId: string): 1 | 2 => (roadId === "north" || roadId === "south" ? 1 : 2);
  const vendor = sim.agents.find((a) => a.active && a.kind === "vendor");
  expect(vendor).toBeDefined();
  const parkVendor = () => {
    if (vendor) {
      vendor.x = 75;
      vendor.z = 75;
    }
  };
  parkVendor();

  let targetPedId = -1;
  let crossedMask = 0;
  let blockX = 0;
  let blockZ = 0;
  let blockRot = 0;
  let blockerReleased = false;
  let blockFrames = 0;
  let delayedWalkerObservedConflictingGreen = 0;
  let conflictingVehicleEnteredDuringBlock = 0;
  let conflictingVehiclesAfterClear = 0;
  let completedDelayedCrossing = false;
  let visualOverlaps = 0;

  const prevInJunction = new Map<number, number>();
  for (const a of sim.agents) prevInJunction.set(a.id, a.junction);

  for (let frame = 0; frame < 1500; frame++) {
    sim.update(1 / 30, settings);
    const phase = resolveTrafficSignalPhase(sim.clock);

    if (targetPedId < 0) {
      for (const a of sim.agents) {
        if (!a.active || a.kind !== "pedestrian" || a.junction !== centerNode) continue;
        const m = sampleRoadCarriagewayAxes(surfaceIdx, a.x, a.z, 0.02, 0, resolveToNs);
        if (m === 1 || m === 2) {
          targetPedId = a.id;
          crossedMask = m;
          blockX = a.x + Math.cos(a.rotation) * 0.85;
          blockZ = a.z + Math.sin(a.rotation) * 0.85;
          blockRot = a.rotation;
          break;
        }
      }
    }

    if (targetPedId >= 0) {
      const ped = sim.agents.find((a) => a.id === targetPedId);
      if (ped && ped.active && ped.junction === centerNode && !blockerReleased) {
        blockFrames++;
        if (delayedWalkerObservedConflictingGreen < 30 && blockFrames < 480 && vendor) {
          vendor.x = blockX;
          vendor.z = blockZ;
          vendor.rotation = blockRot;
        } else {
          blockerReleased = true;
          parkVendor();
        }
        const mNow = sampleRoadCarriagewayAxes(surfaceIdx, ped.x, ped.z, 0.02, 0, resolveToNs);
        const conflictGreen =
          ((crossedMask & 1) !== 0 && phase.ns === "green") ||
          ((crossedMask & 2) !== 0 && phase.ew === "green");
        if ((mNow & crossedMask) !== 0 && conflictGreen) {
          delayedWalkerObservedConflictingGreen++;
        }
        for (const a of sim.agents) {
          if (!a.active || !vehicles.has(a.kind) || a.junction !== centerNode) continue;
          const prevJ = prevInJunction.get(a.id) ?? -1;
          const isNsVeh = nsEdges.has(a.edge);
          if (
            prevJ !== centerNode &&
            (((crossedMask & 1) !== 0 && isNsVeh) || ((crossedMask & 2) !== 0 && !isNsVeh))
          ) {
            conflictingVehicleEnteredDuringBlock++;
          }
        }
      } else if (blockerReleased) {
        if (ped && ped.junction === -1) completedDelayedCrossing = true;
        for (const a of sim.agents) {
          if (!a.active || !vehicles.has(a.kind) || a.junction !== centerNode) continue;
          const prevJ = prevInJunction.get(a.id) ?? -1;
          const isNsVeh = nsEdges.has(a.edge);
          if (
            prevJ !== centerNode &&
            (((crossedMask & 1) !== 0 && isNsVeh) || ((crossedMask & 2) !== 0 && !isNsVeh))
          ) {
            conflictingVehiclesAfterClear++;
          }
        }
      }
    }

    const active = sim.agents.filter((a) => a.active && a.id !== vendor?.id);
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const a = active[i]!;
        const b = active[j]!;
        const da = LIFE_DIMENSIONS[a.kind];
        const db = LIFE_DIMENSIONS[b.kind];
        if (
          Math.hypot(a.x - b.x, a.z - b.z) < da.collisionRadius + db.collisionRadius + 0.1 &&
          Math.abs(a.x - b.x) < da.halfLength + db.halfLength &&
          Math.abs(a.z - b.z) < da.halfLength + db.halfLength
        ) {
          if (a.junction === centerNode && b.junction === centerNode && a.kind !== b.kind) {
            const mA = sampleRoadCarriagewayAxes(surfaceIdx, a.x, a.z, 0.02, 0, resolveToNs);
            const mB = sampleRoadCarriagewayAxes(surfaceIdx, b.x, b.z, 0.02, 0, resolveToNs);
            if ((mA & mB) !== 0 && Math.hypot(a.x - b.x, a.z - b.z) < 0.8) visualOverlaps++;
          }
        }
      }
    }

    for (const a of sim.agents) prevInJunction.set(a.id, a.junction);
  }

  expect(targetPedId).toBeGreaterThanOrEqual(0);
  expect(delayedWalkerObservedConflictingGreen).toBeGreaterThan(0);
  expect(conflictingVehicleEnteredDuringBlock).toBe(0);
  expect(completedDelayedCrossing).toBe(true);
  expect(conflictingVehiclesAfterClear).toBeGreaterThan(0);
  expect(visualOverlaps).toBe(0);
  sim.dispose();
}, 20_000);

it("cancels unentered crosswalk reservations if a walker is delayed before carriageway entry and classifies junction hulls", () => {
  const cross9 = world([
    {
      ...road(
        "west",
        [
          [-90, 0],
          [0, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "east",
        [
          [0, 0],
          [90, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "north",
        [
          [0, -90],
          [0, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "south",
        [
          [0, 0],
          [0, 90],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
  ]);
  const hullIdx = createRoadSurfaceIndex(cross9);
  expect(sampleRoadCarriagewayAxesForBox(hullIdx, 0, 0, 0, 0.22, 0.22, 0.02, 0)).toBe(3);

  const lBendWorld = world([
    road(
      "arm-w",
      [
        [-60, 0],
        [0, 0],
      ],
      9,
    ),
    road(
      "arm-s",
      [
        [0, 0],
        [0, 60],
      ],
      9,
    ),
  ]);
  const lBendIdx = createRoadSurfaceIndex(lBendWorld);
  expect(sampleRoadCarriagewayAxes(lBendIdx, 1.5, -1.5, 0.02, 0)).toBe(3);
  expect(sampleRoadCarriagewayAxesForBox(lBendIdx, 0, -2.5, 0, 0.5, 0.5, 0.02, 0)).toBe(3);

  const stripCoveredT = world([
    road(
      "west",
      [
        [-70, 0],
        [0, 0],
      ],
      6,
    ),
    road(
      "east",
      [
        [0, 0],
        [70, 0],
      ],
      6,
    ),
    road(
      "ne-branch",
      [
        [0, 0],
        [24, -65],
      ],
      4,
    ),
  ]);
  const stripCoveredIdx = createRoadSurfaceIndex(stripCoveredT);
  expect(sampleRoadCarriagewayAxes(stripCoveredIdx, -0.08, 2.71, 0.02, 0)).toBe(2);
  expect(
    sampleRoadCarriagewayAxesForBox(stripCoveredIdx, -0.08, 2.71, 0, 0.24, 0.28, 0.02, 0),
  ).toBe(2);

  const mixedWorld = world([
    road(
      "arm-w",
      [
        [-60, 0],
        [0, 0],
      ],
      9,
    ),
    road(
      "arm-s",
      [
        [0, 0],
        [0, 60],
      ],
      9,
    ),
    road(
      "arm-diag",
      [
        [0, 0],
        [45, -45],
      ],
      9,
    ),
  ]);
  const mixedIdx = createRoadSurfaceIndex(mixedWorld);
  expect(sampleRoadCarriagewayAxesForBox(mixedIdx, 0, 0, 0, 0.22, 0.22, 0.02, 0)).toBe(3);
  const mixedSim = createLifeSimulation(mixedWorld, 44, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 16,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const mixedMetrics = probeTrafficRun(
    mixedSim,
    300,
    {
      tier: "high",
      density: 1,
      hour: 12,
      speed: 1,
    },
    60,
  );
  expect(mixedMetrics.visualOverlaps).toBe(0);
  mixedSim.dispose();

  const sim = createLifeSimulation(cross9, 43, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 20,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const settings: LifeSettings = { tier: "high", density: 1, hour: 12, weather: "sunny", speed: 1 };
  sim.update(1 / 30, settings);
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const nsEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  const vendor = sim.agents.find((a) => a.active && a.kind === "vendor");
  expect(vendor).toBeDefined();
  const parkVendor = () => {
    if (vendor) {
      vendor.x = 75;
      vendor.z = 75;
    }
  };
  parkVendor();

  let watchedPedId = -1;
  let watchedPedIsNsApproach = false;
  let blockX = 0;
  let blockZ = 0;
  let blockRot = 0;
  let reservationCancelledBeforeEntry = false;
  let cancelledOutsideCarriageway = false;
  let steppedOntoCarriagewayOnNonGreen = false;

  for (let frame = 0; frame < 1000; frame++) {
    sim.update(1 / 30, settings);
    const phase = resolveTrafficSignalPhase(sim.clock);
    if (watchedPedId < 0) {
      const reservedUnentered = sim.agents.find(
        (a) =>
          a.active &&
          a.kind === "pedestrian" &&
          a.committedJunction === centerNode &&
          a.committedConnectorCrosswalk &&
          a.junction === -1 &&
          sampleRoadCarriagewayAxes(hullIdx, a.x, a.z, 0.02, 0) === 0,
      );
      if (reservedUnentered) {
        watchedPedId = reservedUnentered.id;
        watchedPedIsNsApproach = nsEdges.has(reservedUnentered.edge);
        blockX = reservedUnentered.x + Math.cos(reservedUnentered.rotation) * 0.85;
        blockZ = reservedUnentered.z + Math.sin(reservedUnentered.rotation) * 0.85;
        blockRot = reservedUnentered.rotation;
        if (vendor) {
          vendor.x = blockX;
          vendor.z = blockZ;
          vendor.rotation = blockRot;
        }
      }
    } else {
      const ped = sim.agents.find((a) => a.id === watchedPedId);
      const walkAspect = watchedPedIsNsApproach ? phase.ns : phase.ew;
      if (ped && ped.active) {
        if (!reservationCancelledBeforeEntry && (ped.committedJunction ?? -1) === -1) {
          reservationCancelledBeforeEntry = true;
          cancelledOutsideCarriageway =
            sampleRoadCarriagewayAxes(hullIdx, ped.x, ped.z, 0.02, 0) === 0;
        }
        if (walkAspect !== "green") {
          parkVendor();
          if (sampleRoadCarriagewayAxes(hullIdx, ped.x, ped.z, 0.02, 0) !== 0) {
            steppedOntoCarriagewayOnNonGreen = true;
          }
        } else if (!reservationCancelledBeforeEntry && vendor) {
          vendor.x = blockX;
          vendor.z = blockZ;
          vendor.rotation = blockRot;
        }
      }
    }
  }

  expect(watchedPedId).toBeGreaterThanOrEqual(0);
  expect(reservationCancelledBeforeEntry).toBe(true);
  expect(cancelledOutsideCarriageway).toBe(true);
  expect(steppedOntoCarriagewayOnNonGreen).toBe(false);
  sim.dispose();
}, 20_000);

it("blocks a pedestrian inside MODE_CONN before carriageway contact if WALK expires while delayed on the sidewalk", () => {
  const cross9 = world([
    {
      ...road(
        "west",
        [
          [-90, 0],
          [0, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "east",
        [
          [0, 0],
          [90, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "north",
        [
          [0, -90],
          [0, 0],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
    {
      ...road(
        "south",
        [
          [0, 0],
          [0, 90],
        ],
        9,
      ),
      sidewalkWidths: [3.0, 3.0],
    },
  ]);
  const idx = createRoadSurfaceIndex(cross9);
  const sim = createLifeSimulation(cross9, 43, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 20,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const settings: LifeSettings = { tier: "high", density: 1, hour: 12, weather: "sunny", speed: 1 };
  sim.update(1 / 30, settings);
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const blockedCrossedAxisByTurn = buildCrossedAxisMap(sim.graph, idx, cross9, centerNode);
  const pedHalfL = LIFE_DIMENSIONS.pedestrian.halfLength;
  const pedHalfW = LIFE_DIMENSIONS.pedestrian.halfWidth;
  const pedBoxOnRoad = (a: LifeAgent) =>
    sampleRoadCarriagewayAxesForBox(idx, a.x, a.z, a.rotation, pedHalfL, pedHalfW, 0.02, 0) !== 0;

  const vendor = sim.agents.find((a) => a.active && a.kind === "vendor");
  expect(vendor).toBeDefined();
  const parkVendor = () => {
    if (vendor) {
      vendor.x = 75;
      vendor.z = 75;
    }
  };
  parkVendor();

  let watchedPedId = -1;
  let watchedApproachEdge = -1;
  let watchedCrossedMask = 0;
  let blockX = 0;
  let blockZ = 0;
  let blockRot = 0;
  let observedHeldOffRoadOnExpiredWalk = false;
  let enteredCarriagewayOnExpiredWalk = false;
  let conflictingVehiclesCrossedDuringHold = 0;
  let completedDelayedCrossing = false;
  let visualOverlaps = 0;
  const seenOverlapPairs = new Set<string>();

  for (let frame = 0; frame < 1400; frame++) {
    sim.update(1 / 30, settings);
    const phase = resolveTrafficSignalPhase(sim.clock);

    if (watchedPedId < 0) {
      const enteredOnSidewalk = sim.agents.find((a) => {
        if (!a.active || a.kind !== "pedestrian") return false;
        if (a.junction !== centerNode || !a.committedConnectorCrosswalk) return false;
        if (pedBoxOnRoad(a)) return false;
        const crossedMask =
          blockedCrossedAxisByTurn.get(`${a.edge}->${a.plannedTargetEdge ?? -1}`) ?? 0;
        const walkAspect = aspectForCrossedMask(crossedMask, phase);
        return walkAspect === "green";
      });
      if (enteredOnSidewalk) {
        watchedPedId = enteredOnSidewalk.id;
        watchedApproachEdge = enteredOnSidewalk.edge;
        watchedCrossedMask =
          blockedCrossedAxisByTurn.get(
            `${enteredOnSidewalk.edge}->${enteredOnSidewalk.plannedTargetEdge ?? -1}`,
          ) ?? 0;
        blockX = enteredOnSidewalk.x + Math.cos(enteredOnSidewalk.rotation) * 0.85;
        blockZ = enteredOnSidewalk.z + Math.sin(enteredOnSidewalk.rotation) * 0.85;
        blockRot = enteredOnSidewalk.rotation;
        if (vendor) {
          vendor.x = blockX;
          vendor.z = blockZ;
          vendor.rotation = blockRot;
        }
      }
      continue;
    }

    const ped = sim.agents.find((a) => a.id === watchedPedId);
    const walkAspect = aspectForCrossedMask(watchedCrossedMask, phase);
    const pedOnRoad = ped && ped.active ? pedBoxOnRoad(ped) : false;

    if (walkAspect === "green") {
      if (
        !observedHeldOffRoadOnExpiredWalk &&
        vendor &&
        ped?.junction === centerNode &&
        !pedOnRoad
      ) {
        vendor.x = blockX;
        vendor.z = blockZ;
        vendor.rotation = blockRot;
      } else {
        parkVendor();
      }
    } else {
      parkVendor();
    }

    if (ped && ped.active) {
      if (pedOnRoad) {
        if (walkAspect !== "green") enteredCarriagewayOnExpiredWalk = true;
      } else if (walkAspect !== "green" && ped.junction === centerNode) {
        observedHeldOffRoadOnExpiredWalk = true;
      }
      if (
        observedHeldOffRoadOnExpiredWalk &&
        ped.junction === -1 &&
        ped.edge !== watchedApproachEdge
      ) {
        completedDelayedCrossing = true;
      }
    }

    if (walkAspect !== "green" && ped && ped.active && ped.junction === centerNode && !pedOnRoad) {
      const opposingGreen =
        (watchedCrossedMask & 1) !== 0
          ? phase.ns === "green"
          : (watchedCrossedMask & 2) !== 0
            ? phase.ew === "green"
            : false;
      if (opposingGreen) {
        for (const v of sim.agents) {
          if (
            v.active &&
            vehicles.has(v.kind) &&
            v.junction === centerNode &&
            Math.abs(v.x) < 4.5 &&
            Math.abs(v.z) < 4.5
          ) {
            conflictingVehiclesCrossedDuringHold++;
          }
        }
      }
    }

    for (let i = 0; i < sim.agents.length; i++) {
      const a = sim.agents[i]!;
      if (!a.active || a.kind === "vendor") continue;
      for (let j = i + 1; j < sim.agents.length; j++) {
        const b = sim.agents[j]!;
        if (!b.active || b.kind === "vendor") continue;
        const da = LIFE_DIMENSIONS[a.kind];
        const db = LIFE_DIMENSIONS[b.kind];
        const reach = da.halfLength + db.halfLength;
        if (Math.abs(a.x - b.x) > reach || Math.abs(a.z - b.z) > reach) continue;
        const key = `${a.id}:${b.id}`;
        if (
          Math.hypot(a.x - b.x, a.z - b.z) < (da.halfWidth + db.halfWidth) * 0.65 &&
          !seenOverlapPairs.has(key)
        ) {
          seenOverlapPairs.add(key);
          visualOverlaps++;
        }
      }
    }
  }

  expect(watchedPedId).toBeGreaterThanOrEqual(0);
  expect(observedHeldOffRoadOnExpiredWalk).toBe(true);
  expect(enteredCarriagewayOnExpiredWalk).toBe(false);
  expect(conflictingVehiclesCrossedDuringHold).toBeGreaterThan(0);
  expect(completedDelayedCrossing).toBe(true);
  expect(visualOverlaps).toBe(0);
  sim.dispose();
}, 20_000);

it("rejects pedestrian lanes on undersized sidewalk decks while enforcing full lateral support on raised decks", () => {
  const mkPairWorld = (structure: "surface" | "bridge", width: number) =>
    world([
      {
        ...road(
          "r0",
          [
            [-40, 0],
            [40, 0],
          ],
          8,
        ),
        structure,
        elevationLayer: structure === "bridge" ? 1 : 0,
        sidewalkWidths: [width, width],
      },
    ]);

  for (const structure of ["surface", "bridge"] as const) {
    const narrowWorld = mkPairWorld(structure, 0.4);
    const narrowRouting = buildRoutingNetwork(
      buildLifeGraph(narrowWorld),
      () => true,
      null,
      narrowWorld,
    );
    expect([...narrowRouting.forKind("pedestrian").suitableDir]).toEqual([0, 0]);
    expect([...narrowRouting.forKind("dog").suitableDir]).toEqual([1, 1]);
    expect([...narrowRouting.forKind("cat").suitableDir]).toEqual([1, 1]);
  }

  const exactBridgeWorld = mkPairWorld("bridge", 0.56);
  const exactRouting = buildRoutingNetwork(
    buildLifeGraph(exactBridgeWorld),
    () => true,
    null,
    exactBridgeWorld,
  );
  const exactPed = exactRouting.forKind("pedestrian");
  expect([...exactPed.suitableDir]).toEqual([1, 1]);
  expect(exactPed.lanes[0]!.offset).toBeCloseTo(4 + LIFE_DIMENSIONS.pedestrian.halfWidth, 6);
  expect([...exactRouting.forKind("vendor").suitableDir]).toEqual([0, 0]);

  const wideBridgeWorld = mkPairWorld("bridge", 0.6);
  const wideRouting = buildRoutingNetwork(
    buildLifeGraph(wideBridgeWorld),
    () => true,
    null,
    wideBridgeWorld,
  );
  const widePed = wideRouting.forKind("pedestrian");
  expect([...widePed.suitableDir]).toEqual([1, 1]);
  for (const lane of widePed.lanes) {
    expect(lane.offset - LIFE_DIMENSIONS.pedestrian.halfWidth).toBeGreaterThanOrEqual(4 - 1e-6);
    expect(lane.offset + LIFE_DIMENSIONS.pedestrian.halfWidth).toBeLessThanOrEqual(4.6 + 1e-6);
  }
});

it("checks 3D vertical clearance for overpasses and underpasses in createWorldSafePose, routing, and simulation", () => {
  const mkTJunctionRoads = (
    prefix: string,
    structure: "surface" | "bridge",
    elevationLayer: number,
    baseElevation: number,
  ): RoadSegment[] => [
    {
      ...road(
        `${prefix}-w`,
        [
          [-45, 0],
          [0, 0],
        ],
        8,
      ),
      roadClass: "primary",
      structure,
      elevationLayer,
      baseElevation,
      sidewalkWidths: [1.5, 1.5],
    },
    {
      ...road(
        `${prefix}-e`,
        [
          [0, 0],
          [45, 0],
        ],
        8,
      ),
      roadClass: "primary",
      structure,
      elevationLayer,
      baseElevation,
      sidewalkWidths: [1.5, 1.5],
    },
    {
      ...road(
        `${prefix}-s`,
        [
          [0, 0],
          [0, 45],
        ],
        8,
      ),
      roadClass: "primary",
      structure,
      elevationLayer,
      baseElevation,
      sidewalkWidths: [1.5, 1.5],
    },
  ];
  const rectPoly = (minX: number, minZ: number, maxX: number, maxZ: number): PolygonGeometry => ({
    type: "Polygon" as const,
    coordinates: [
      [
        [minX, minZ],
        [maxX, minZ],
        [maxX, maxZ],
        [minX, maxZ],
        [minX, minZ],
      ],
    ],
  });
  {
    const span = LIFE_DIMENSIONS.pedestrian.length * 8;
    const source = { source: "osm", quality: "source_only" } as const;
    const wing = {
      localId: "partial-wing",
      geometry: rectPoly(span / 2, -span, span, span),
      wallHeight: 3,
      roofType: "flat" as const,
      provenance: source,
    };
    const parent: Building = {
      localId: "unknown-parent",
      geometry: rectPoly(-span, -span, span, span),
      footprintKind: "footprint",
      wallHeight: 6,
      roofType: "flat",
      provenance: source,
      parts: [wing],
    };
    const fixture = world([]);
    const scene: WorldData = {
      ...fixture,
      manifest: { ...fixture.manifest, isSynthetic: false },
      buildings: [parent],
      lots: [],
    };
    expect(assessWallHeight(parent, false).status).toBe("unknown");
    const safe = createWorldSafePose(scene);
    const center = 0;
    expect(safe(center, center, 0, "pedestrian", 0, 0)).toBe(false);
    expect(safe(span * 2, center, 0, "pedestrian", 0, 0)).toBe(true);
  }
  const mkBuilding = (
    localId: string,
    baseElevation: number,
    wallHeight: number,
    minX = -12,
    minZ = -10,
    maxX = 12,
    maxZ = 10,
    parts?: Building["parts"],
  ): Building => ({
    localId,
    geometry: rectPoly(minX, minZ, maxX, maxZ),
    footprintKind: "footprint",
    baseElevation,
    wallHeight,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    ...(parts ? { parts } : {}),
  });

  // 1) Overpass bridge (deckY = 5.0) above a 3.2 m ground building vs intruding 6.0 m building
  const lowGround = mkBuilding("ground-under-bridge", 0, 3.2);
  const overpassRoads = mkTJunctionRoads("bridge", "bridge", 1, 5.0);
  const overpassWorld = { ...world(overpassRoads), buildings: [lowGround] };
  const overpassSafe = createWorldSafePose(overpassWorld);
  expect(overpassSafe(0, 0, 0, "car", 5.0)).toBe(true);
  expect(overpassSafe(0, 4.8, 0, "pedestrian", 5.0)).toBe(true);
  expect(overpassSafe(0, 0, 0, "bus", 5.0)).toBe(true);
  expect(overpassSafe(0, 0, 0, "car", 0.02)).toBe(false);

  const tallGround = mkBuilding("tall-intruder", 0, 6.0);
  const blockedOverpassWorld = { ...world(overpassRoads), buildings: [tallGround] };
  const blockedOverpassSafe = createWorldSafePose(blockedOverpassWorld);
  expect(blockedOverpassSafe(0, 0, 0, "car", 5.0)).toBe(false);
  expect(blockedOverpassSafe(0, 4.8, 0, "pedestrian", 5.0)).toBe(false);

  const overpassGraph = buildLifeGraph(overpassWorld);
  const overpassRouting = buildRoutingNetwork(overpassGraph, overpassSafe, null, overpassWorld);
  const clearRouting = buildRoutingNetwork(overpassGraph, () => true, null, world(overpassRoads));
  for (const kind of ["car", "bus", "pedestrian"] as const) {
    expect([...overpassRouting.forKind(kind).suitableDir]).toEqual([
      ...clearRouting.forKind(kind).suitableDir,
    ]);
    expect(overpassRouting.forKind(kind).suitableDir.every((v) => v === 1)).toBe(true);
  }
  const overpassTurn = overpassRouting
    .forKind("car")
    .transitions.some((links, dId) =>
      links.some(
        (l) =>
          overpassGraph.edges[overpassRouting.forKind("car").lanes[dId]!.edgeId]!.roadId !==
          overpassGraph.edges[overpassRouting.forKind("car").lanes[l.toDId]!.edgeId]!.roadId,
      ),
    );
  expect(overpassTurn).toBe(true);

  const blockedRouting = buildRoutingNetwork(
    buildLifeGraph(blockedOverpassWorld),
    blockedOverpassSafe,
    null,
    blockedOverpassWorld,
  );
  expect([...blockedRouting.forKind("car").suitableDir].every((v) => v === 0)).toBe(true);

  const overpassSim = createLifeSimulation(overpassWorld, 29, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 14,
  });
  let overpassVehiclesInside = 0;
  let overpassWalkersInside = 0;
  let overpassTurns = 0;
  for (let step = 0; step < 900; step += 1) {
    overpassSim.update(1 / 30, { tier: "high", hour: 12 });
    for (const a of overpassSim.agents) {
      if (!a.active) continue;
      if (Math.abs(a.x) < 10 && Math.abs(a.z) < 10) {
        if (vehicles.has(a.kind)) overpassVehiclesInside += 1;
        if (a.kind === "pedestrian") overpassWalkersInside += 1;
        if (a.transitions > 0) overpassTurns += 1;
      }
    }
  }
  expect(overpassVehiclesInside).toBeGreaterThan(0);
  expect(overpassWalkersInside).toBeGreaterThan(0);
  expect(overpassTurns).toBeGreaterThan(0);
  overpassSim.dispose();

  // 2) Underpass surface road (deckY = 0.02) under elevated archway + low-clearance bus filter + blocking pier
  const archway = mkBuilding("archway", 0, 9.0, -12, -16, 12, 10, [
    {
      localId: "arch-span",
      geometry: rectPoly(-12, -10, 12, 10),
      baseElevation: 5.0,
      wallHeight: 4.0,
      roofType: "flat",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
    {
      localId: "arch-north-pier",
      geometry: rectPoly(-12, -16, 12, -8),
      baseElevation: 0,
      wallHeight: 9.0,
      roofType: "flat",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
  ]);
  const underpassRoads = mkTJunctionRoads("under", "surface", 0, 0.02);
  const underpassWorld = { ...world(underpassRoads), buildings: [archway] };
  const underpassSafe = createWorldSafePose(underpassWorld);
  expect(underpassSafe(0, 0, 0, "car", 0.02)).toBe(true);
  expect(underpassSafe(0, 4.8, 0, "pedestrian", 0.02)).toBe(true);
  expect(underpassSafe(0, 0, 0, "bus", 0.02)).toBe(true);
  expect(underpassSafe(0, -10, 0, "car", 0.02)).toBe(false);

  const underpassGraph = buildLifeGraph(underpassWorld);
  const underpassRouting = buildRoutingNetwork(underpassGraph, underpassSafe, null, underpassWorld);
  for (const kind of ["car", "bus", "pedestrian"] as const) {
    expect(underpassRouting.forKind(kind).suitableDir.every((v) => v === 1)).toBe(true);
  }
  const underpassTurn = underpassRouting
    .forKind("car")
    .transitions.some((links, dId) =>
      links.some(
        (l) =>
          underpassGraph.edges[underpassRouting.forKind("car").lanes[dId]!.edgeId]!.roadId !==
          underpassGraph.edges[underpassRouting.forKind("car").lanes[l.toDId]!.edgeId]!.roadId,
      ),
    );
  expect(underpassTurn).toBe(true);

  // The overhang clips the sidewalk. At the exposed end the curb meets ground, not the road deck.
  const clippedOverhang = {
    ...world(underpassRoads),
    buildings: [mkBuilding("low-overhang", 2.0, 4.0)],
  };
  const clippedNetwork = buildRoutingNetwork(
    buildLifeGraph(clippedOverhang),
    createWorldSafePose(clippedOverhang),
    null,
    clippedOverhang,
  );
  expect(clippedNetwork.forKind("pedestrian").suitableDir).toContain(0);
  const lowOverhangWorld = {
    ...world(mkTJunctionRoads("under", "surface", 0, 0.014)),
    buildings: [mkBuilding("low-overhang", 2.0, 4.0)],
  };
  const lowOverhangSafe = createWorldSafePose(lowOverhangWorld);
  expect(lowOverhangSafe(0, 0, 0, "car", 0.02)).toBe(true);
  expect(lowOverhangSafe(0, 4.8, 0, "pedestrian", 0.02)).toBe(true);
  expect(lowOverhangSafe(0, 0, 0, "bus", 0.02)).toBe(false);
  const lowOverhangRouting = buildRoutingNetwork(
    buildLifeGraph(lowOverhangWorld),
    lowOverhangSafe,
    null,
    lowOverhangWorld,
  );
  expect(lowOverhangRouting.forKind("car").suitableDir.every((v) => v === 1)).toBe(true);
  expect(lowOverhangRouting.forKind("pedestrian").suitableDir.every((v) => v === 1)).toBe(true);
  expect([...lowOverhangRouting.forKind("bus").suitableDir].every((v) => v === 0)).toBe(true);

  const pierIntruderWorld = {
    ...world(underpassRoads),
    buildings: [archway, mkBuilding("east-pier-blocker", 0, 5.0, 18, -3, 22, 3)],
  };
  const pierSafe = createWorldSafePose(pierIntruderWorld);
  const pierRouting = buildRoutingNetwork(
    buildLifeGraph(pierIntruderWorld),
    pierSafe,
    null,
    pierIntruderWorld,
  );
  const blockedEastEdge = underpassGraph.edges.find((e) => e.roadId === "under-e")!.id;
  expect(pierRouting.forKind("car").suitableDir[blockedEastEdge * 2]).toBe(0);
  expect(pierRouting.forKind("car").suitableDir[blockedEastEdge * 2 + 1]).toBe(0);

  const underpassSim = createLifeSimulation(underpassWorld, 31, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 14,
  });
  let underVehiclesInside = 0;
  let underWalkersInside = 0;
  let underTurns = 0;
  for (let step = 0; step < 900; step += 1) {
    underpassSim.update(1 / 30, { tier: "high", hour: 12 });
    for (const a of underpassSim.agents) {
      if (!a.active) continue;
      if (Math.abs(a.x) < 10 && Math.abs(a.z) < 10) {
        if (vehicles.has(a.kind)) underVehiclesInside += 1;
        if (a.kind === "pedestrian") underWalkersInside += 1;
        if (a.transitions > 0) underTurns += 1;
      }
    }
  }
  expect(underVehiclesInside).toBeGreaterThan(0);
  expect(underWalkersInside).toBeGreaterThan(0);
  expect(underTurns).toBeGreaterThan(0);
  underpassSim.dispose();
});

it("avoids mutually exclusive two-node signal greens when an EW approach turns onto a short NS link", () => {
  const oneWay = (
    id: string,
    points: [number, number][],
    width = 6,
    direction: "forward" | "both" = "forward",
  ): RoadSegment => ({
    ...road(id, points, width),
    roadClass: "primary",
    direction,
    sidewalkWidths: [0.6, 0.6],
  });
  const twoNodeWorld = world([
    oneWay(
      "west-feed",
      [
        [-70, -10],
        [0, -10],
      ],
      6,
      "both",
    ),
    oneWay(
      "east-in",
      [
        [70, -10],
        [0, -10],
      ],
      6,
      "both",
    ),
    oneWay(
      "short-ns",
      [
        [0, -10],
        [0, 0],
      ],
      6,
      "forward",
    ),
    oneWay(
      "west-b",
      [
        [-70, 0],
        [0, 0],
      ],
      6,
      "both",
    ),
    oneWay(
      "east-b",
      [
        [0, 0],
        [70, 0],
      ],
      6,
      "both",
    ),
    oneWay(
      "south-exit",
      [
        [0, 0],
        [0, 70],
      ],
      6,
      "forward",
    ),
  ]);

  const sim = createLifeSimulation(twoNodeWorld, 107, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: -5, innerRadius: 10 },
  });
  const nodeA = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z + 10) < 0.5)!.id;
  const nodeB = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 0.5)!.id;
  const westFeedEdge = sim.graph.edges.find((e) => e.roadId === "west-feed")!.id;
  const eastInEdge = sim.graph.edges.find((e) => e.roadId === "east-in")!.id;
  const shortNsEdge = sim.graph.edges.find((e) => e.roadId === "short-ns")!.id;
  const westBEdge = sim.graph.edges.find((e) => e.roadId === "west-b")!.id;
  const eastBEdge = sim.graph.edges.find((e) => e.roadId === "east-b")!.id;
  const southExitEdge = sim.graph.edges.find((e) => e.roadId === "south-exit")!.id;

  const routingRef = buildRoutingNetwork(sim.graph, () => true, null, twoNodeWorld);
  for (const kind of ["car", "motorbike"] as const) {
    const kr = routingRef.forKind(kind);
    const shortLane = kr.lanes[shortNsEdge * 2]!;
    const defaultStopS = shortLane.stopLineS - LIFE_DIMENSIONS[kind].halfLength - 0.25;
    expect(shortLane.trimStart).toBeGreaterThan(defaultStopS);
  }

  let enteredShortNsFromEw = 0;
  let enteredFromEast = 0;
  let clearedNodeBFromShortNs = 0;
  let redNodeAEntries = 0;
  let redNodeBEntries = 0;
  let landedOnShortNsRed = 0;
  let landingOvershootsOnRed = 0;
  let redLaneOvershoots = 0;
  const stationaryFrames = new Map<number, number>();
  let maxStationaryFrames = 0;
  const metrics = probeTrafficRun(
    sim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_frame, prev, stepClock) => {
      const phase = resolveTrafficSignalPhase(stepClock);
      for (const a of sim.agents) {
        if (!a.active) {
          stationaryFrames.delete(a.id);
          continue;
        }
        if (!vehicles.has(a.kind)) continue;
        const p = prev.get(a.id);
        if (p && Math.hypot(a.x - p.x, a.z - p.z) <= 0.02) {
          const streak = (stationaryFrames.get(a.id) ?? 0) + 1;
          stationaryFrames.set(a.id, streak);
          if (streak > maxStationaryFrames) maxStationaryFrames = streak;
        } else {
          stationaryFrames.set(a.id, 0);
        }
        const pCommitted = p?.committedJunction ?? -1;
        const aCommitted = a.committedJunction ?? -1;
        if (
          (pCommitted === -1 && aCommitted === nodeA) ||
          (p && pCommitted === -1 && p.junction === -1 && a.junction === nodeA)
        ) {
          if (phase.ew === "red") redNodeAEntries += 1;
        }
        if (
          (pCommitted === -1 && aCommitted === nodeB && (p?.edge ?? a.edge) === shortNsEdge) ||
          (p &&
            pCommitted === -1 &&
            p.junction === -1 &&
            p.edge === shortNsEdge &&
            a.junction === nodeB)
        ) {
          if (phase.ns === "red") redNodeBEntries += 1;
        }
        const landedOnShortNs =
          p &&
          p.junction === nodeA &&
          a.junction === -1 &&
          (p.edge === westFeedEdge || p.edge === eastInEdge) &&
          a.edge === shortNsEdge;
        if (landedOnShortNs) {
          enteredShortNsFromEw += 1;
          if (p.edge === eastInEdge) enteredFromEast += 1;
        }
        if (a.junction === -1 && a.edge === shortNsEdge) {
          const shortLane = routingRef.forKind(a.kind).lanes[shortNsEdge * 2]!;
          const shortEdgeLen = sim.graph.edges[shortNsEdge]!.length;
          const curLaneS = (a.distance / shortEdgeLen) * shortLane.length;
          const shortStopS = Math.max(
            0.1,
            shortLane.stopLineS - LIFE_DIMENSIONS[a.kind].halfLength - 0.25,
          );
          if (phase.ns === "red" && aCommitted !== nodeB) {
            if (landedOnShortNs) landedOnShortNsRed += 1;
            if (curLaneS > shortStopS + 1e-6) {
              if (landedOnShortNs) landingOvershootsOnRed += 1;
              else redLaneOvershoots += 1;
            }
          }
        }
        if (
          p &&
          p.junction === nodeB &&
          a.junction === -1 &&
          p.edge === shortNsEdge &&
          (a.edge === southExitEdge || a.edge === westBEdge || a.edge === eastBEdge)
        ) {
          clearedNodeBFromShortNs += 1;
        }
      }
    },
  );

  expect(enteredShortNsFromEw).toBeGreaterThanOrEqual(2);
  expect(enteredFromEast).toBeGreaterThanOrEqual(1);
  expect(clearedNodeBFromShortNs).toBeGreaterThanOrEqual(3);
  expect(redNodeAEntries).toBe(0);
  expect(redNodeBEntries).toBe(0);
  expect(landedOnShortNsRed).toBeGreaterThanOrEqual(2);
  expect(landingOvershootsOnRed).toBe(0);
  expect(redLaneOvershoots).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  expect(maxStationaryFrames).toBeLessThan(900);
  sim.dispose();
});

it("rejects unsupported unequal-deck vehicle transitions and aligns vehicles to rendered road meshes", () => {
  const unequalWorld: WorldData = {
    ...world([
      {
        ...road(
          "low-west",
          [
            [-50, 0],
            [0, 0],
          ],
          8,
        ),
        roadClass: "primary",
        direction: "both",
        elevationLayer: 0,
        baseElevation: 0.02,
        sidewalkWidths: [1.5, 1.5],
      },
      {
        ...road(
          "high-east",
          [
            [0, 0],
            [50, 0],
          ],
          8,
        ),
        roadClass: "primary",
        direction: "both",
        elevationLayer: 0,
        structure: "surface",
        baseElevation: 0.45,
        sidewalkWidths: [1.5, 1.5],
      },
    ]),
    buildings: [
      {
        localId: "overhang-3m6",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-10, -10],
              [10, -10],
              [10, 10],
              [-10, 10],
              [-10, -10],
            ],
          ],
        },
        footprintKind: "footprint",
        baseElevation: 3.6,
        wallHeight: 4.0,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      },
    ],
  };

  const collectVisibleRoadMeshes = (targetWorld: WorldData) => {
    const bundle = buildWorldMeshes(
      targetWorld,
      (color, roughness = 0.85, metalness = 0.05) =>
        new THREE.MeshStandardMaterial({ color, roughness, metalness }),
      "vi",
    );
    bundle.group.updateMatrixWorld(true);
    const isAncestorVisible = (obj: THREE.Object3D): boolean => {
      let cur: THREE.Object3D | null = obj;
      while (cur) {
        if (!cur.visible) return false;
        cur = cur.parent;
      }
      return true;
    };
    const roadMeshes: THREE.Mesh[] = [];
    bundle.layers.roads.traverse((obj) => {
      if (obj instanceof THREE.Mesh && isAncestorVisible(obj) && (obj.layers.mask & 1) !== 0) {
        roadMeshes.push(obj);
      }
    });
    return { bundle, roadMeshes };
  };

  const safePose = createWorldSafePose(unequalWorld);
  expect(safePose(0, 0, 0, "car", 0.235)).toBe(true);
  expect(safePose(0, 0, 0, "bus", 0.235)).toBe(true);
  expect(safePose(0, 0, 0, "bus", 0.9)).toBe(false);
  expect(safePose(0, 0, 0, "car", 0.9)).toBe(true);

  const { bundle: unequalBundle, roadMeshes: unequalRoadMeshes } =
    collectVisibleRoadMeshes(unequalWorld);
  const sidewalkIndex = createRaisedSidewalkElevationIndex(planRaisedSidewalks(unequalWorld));
  const sim = createLifeSimulation(unequalWorld, 53, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 16,
  });
  const lowEdgeIds = new Set(
    sim.graph.edges.filter((e) => e.roadId === "low-west").map((e) => e.id),
  );
  const highEdgeIds = new Set(
    sim.graph.edges.filter((e) => e.roadId === "high-east").map((e) => e.id),
  );
  const routing = buildRoutingNetwork(sim.graph, safePose, null, unequalWorld);
  let unequalVehicleTransitions = 0;
  for (const kind of ["motorbike", "car", "bus", "tricycle", "bicycle"] as const) {
    const kr = routing.forKind(kind);
    for (let d = 0; d < routing.dCount; d++) {
      if (!kr.suitableDir[d]) continue;
      const fromEdge = kr.lanes[d]!.edgeId;
      for (const link of kr.transitions[d] ?? []) {
        const toEdge = kr.lanes[link.toDId]!.edgeId;
        if (
          (lowEdgeIds.has(fromEdge) && highEdgeIds.has(toEdge)) ||
          (highEdgeIds.has(fromEdge) && lowEdgeIds.has(toEdge))
        ) {
          unequalVehicleTransitions += 1;
        }
      }
    }
  }
  expect(unequalVehicleTransitions).toBe(0);

  const ray = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  let vehicleMeshSamples = 0;
  let vehicleMidRampSamples = 0;
  let walkerConnSamples = 0;
  let walkerSampledMatches = 0;
  let walkerMidRampSamples = 0;
  let walkerDroppedToGround = 0;

  for (let step = 0; step < 1200; step += 1) {
    sim.update(1 / 30, { tier: "high", hour: 12, speed: 1 });
    for (const a of sim.agents) {
      if (!a.active) continue;
      if (vehicles.has(a.kind)) {
        if (a.y > 0.05 && a.y < 0.43) vehicleMidRampSamples += 1;
        ray.set(new THREE.Vector3(a.x, 10, a.z), down);
        const hits = ray.intersectObjects(unequalRoadMeshes, false);
        if (hits.length > 0) {
          vehicleMeshSamples += 1;
          expect(Math.abs(a.y - (hits[0]!.point.y + 0.004))).toBeLessThan(0.005);
        }
      } else if (a.kind === "pedestrian" && a.junction !== -1) {
        walkerConnSamples += 1;
        if (a.y < 0.02) walkerDroppedToGround += 1;
        expect(a.y).toBeGreaterThanOrEqual(0.024 - 1e-4);
        expect(a.y).toBeLessThanOrEqual(0.45 + SIDEWALK_RISE_METRES + 1e-4);
        const sampledSwY = sampleRaisedSidewalkElevation(sidewalkIndex, a.x, a.z, undefined, 0);
        if (sampledSwY !== null) {
          expect(a.y).toBeCloseTo(sampledSwY, 4);
          walkerSampledMatches += 1;
          if (sampledSwY > 0.17 && sampledSwY < 0.58) walkerMidRampSamples += 1;
        }
      }
    }
  }

  expect(vehicleMeshSamples).toBeGreaterThan(0);
  expect(vehicleMidRampSamples).toBe(0);
  expect(walkerConnSamples).toBeGreaterThan(0);
  expect(walkerSampledMatches).toBeGreaterThan(0);
  expect(walkerMidRampSamples).toBeGreaterThan(0);
  expect(walkerDroppedToGround).toBe(0);
  sim.dispose();
  unequalBundle.dispose();

  const sameDeckWorld = world([
    {
      ...road(
        "same-deck-ew",
        [
          [-60, 0],
          [0, 0],
        ],
        8,
      ),
      roadClass: "primary",
      direction: "both",
      elevationLayer: 0,
      baseElevation: 0.45,
      sidewalkWidths: [0, 0],
    },
    {
      ...road(
        "same-deck-ns",
        [
          [0, 0],
          [0, 60],
        ],
        8,
      ),
      roadClass: "primary",
      direction: "both",
      elevationLayer: 0,
      baseElevation: 0.45,
      sidewalkWidths: [0, 0],
    },
  ]);
  const { bundle: sameBundle, roadMeshes: sameRoadMeshes } =
    collectVisibleRoadMeshes(sameDeckWorld);
  const sameSim = createLifeSimulation(sameDeckWorld, 71, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 0,
  });
  let sameDeckJunctionSamples = 0;
  for (let step = 0; step < 900; step += 1) {
    sameSim.update(1 / 30, { tier: "high", hour: 12, speed: 1 });
    for (const a of sameSim.agents) {
      if (!a.active || !vehicles.has(a.kind) || a.junction === -1) continue;
      ray.set(new THREE.Vector3(a.x, 10, a.z), down);
      const hits = ray.intersectObjects(sameRoadMeshes, false);
      expect(hits.length).toBeGreaterThan(0);
      sameDeckJunctionSamples += 1;
      expect(Math.abs(a.y - (hits[0]!.point.y + 0.004))).toBeLessThan(0.005);
    }
  }
  expect(sameDeckJunctionSamples).toBeGreaterThan(0);
  sameSim.dispose();
  sameBundle.dispose();
});

it("allows grade-separated bridge traffic and ground traffic to pass simultaneously without cross-level yielding", () => {
  const levelRoad = (
    id: string,
    pts: [number, number][],
    elevationLayer: number,
    structure: "surface" | "bridge",
    baseElevation: number,
  ): RoadSegment => ({
    ...road(id, pts, 7),
    roadClass: "primary",
    direction: "both",
    elevationLayer,
    structure,
    baseElevation,
    sidewalkWidths: [1.2, 1.2],
  });
  const stackedWorld = world([
    levelRoad(
      "g-w",
      [
        [-60, 0],
        [0, 0],
      ],
      0,
      "surface",
      0.02,
    ),
    levelRoad(
      "g-e",
      [
        [0, 0],
        [60, 0],
      ],
      0,
      "surface",
      0.02,
    ),
    levelRoad(
      "g-n",
      [
        [0, -60],
        [0, 0],
      ],
      0,
      "surface",
      0.02,
    ),
    levelRoad(
      "g-s",
      [
        [0, 0],
        [0, 60],
      ],
      0,
      "surface",
      0.02,
    ),
    levelRoad(
      "b-w",
      [
        [-60, 0],
        [0, 0],
      ],
      1,
      "bridge",
      4.5,
    ),
    levelRoad(
      "b-e",
      [
        [0, 0],
        [60, 0],
      ],
      1,
      "bridge",
      4.5,
    ),
    levelRoad(
      "b-n",
      [
        [0, -60],
        [0, 0],
      ],
      1,
      "bridge",
      4.5,
    ),
    levelRoad(
      "b-s",
      [
        [0, 0],
        [0, 60],
      ],
      1,
      "bridge",
      4.5,
    ),
  ]);

  const sim = createLifeSimulation(stackedWorld, 71, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 0,
  });
  let groundCoreVehicles = 0;
  let bridgeCoreVehicles = 0;
  let simultaneousStackedOverlaps = 0;
  let sameLevelVisualOverlaps = 0;

  for (let step = 0; step < 1800; step += 1) {
    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    const groundActive: Array<{ x: number; z: number; y: number; rot: number; kind: LifeKind }> =
      [];
    const bridgeActive: Array<{ x: number; z: number; y: number; rot: number; kind: LifeKind }> =
      [];
    for (const a of sim.agents) {
      if (!a.active || !vehicles.has(a.kind)) continue;
      if (a.y > 2.5) {
        bridgeActive.push({ x: a.x, z: a.z, y: a.y, rot: a.rotation, kind: a.kind });
        if (Math.hypot(a.x, a.z) < 6) bridgeCoreVehicles += 1;
      } else {
        groundActive.push({ x: a.x, z: a.z, y: a.y, rot: a.rotation, kind: a.kind });
        if (Math.hypot(a.x, a.z) < 6) groundCoreVehicles += 1;
      }
    }
    for (const g of groundActive) {
      for (const b of bridgeActive) {
        if (Math.hypot(g.x - b.x, g.z - b.z) < 2.5 && Math.abs(b.y - g.y) > 4.0) {
          simultaneousStackedOverlaps += 1;
        }
      }
    }
    for (const list of [groundActive, bridgeActive]) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i]!;
          const b = list[j]!;
          const da = LIFE_DIMENSIONS[a.kind];
          const db = LIFE_DIMENSIONS[b.kind];
          if (
            !orientedBoxesSeparated(
              a.x,
              a.z,
              a.rot,
              da.halfLength,
              da.halfWidth,
              b.x,
              b.z,
              b.rot,
              db.halfLength,
              db.halfWidth,
              0,
            )
          ) {
            sameLevelVisualOverlaps += 1;
          }
        }
      }
    }
  }

  expect(groundCoreVehicles).toBeGreaterThan(0);
  expect(bridgeCoreVehicles).toBeGreaterThan(0);
  expect(simultaneousStackedOverlaps).toBeGreaterThan(0);
  expect(sameLevelVisualOverlaps).toBe(0);
  sim.dispose();
});

function stackedSignalFixture() {
  const levelRoad = (
    id: string,
    pts: [number, number][],
    elevationLayer: number,
    structure: "surface" | "bridge",
    baseElevation: number,
  ): RoadSegment => ({
    ...road(id, pts, 7),
    roadClass: "primary",
    direction: "both",
    elevationLayer,
    structure,
    baseElevation,
    sidewalkWidths: [1.2, 1.2],
  });
  const ground = [
    levelRoad(
      "g-w",
      [
        [-60, 0],
        [0, 0],
      ],
      0,
      "surface",
      0.02,
    ),
    levelRoad(
      "g-e",
      [
        [0, 0],
        [60, 0],
      ],
      0,
      "surface",
      0.02,
    ),
    levelRoad(
      "g-n",
      [
        [0, -60],
        [0, 0],
      ],
      0,
      "surface",
      0.02,
    ),
    levelRoad(
      "g-s",
      [
        [0, 0],
        [0, 60],
      ],
      0,
      "surface",
      0.02,
    ),
  ];
  const bridge = [
    levelRoad(
      "b-w",
      [
        [-60, 0],
        [0, 0],
      ],
      1,
      "bridge",
      4.5,
    ),
    levelRoad(
      "b-e",
      [
        [0, 0],
        [60, 0],
      ],
      1,
      "bridge",
      4.5,
    ),
    levelRoad(
      "b-n",
      [
        [0, -60],
        [0, 0],
      ],
      1,
      "bridge",
      4.5,
    ),
    levelRoad(
      "b-s",
      [
        [0, 0],
        [0, 60],
      ],
      1,
      "bridge",
      4.5,
    ),
  ];
  return { ground, bridge, signalCfg: { centerX: 0, centerZ: 0, innerRadius: 14 } };
}

it("scopes intersection signals to the matching deck while bridge vehicles cross during ground red phases", () => {
  const { ground, bridge, signalCfg } = stackedSignalFixture();
  const stackedSignalWorld = world([...ground, ...bridge]);
  const graph = buildLifeGraph(stackedSignalWorld);
  const { signalNode, signalAxis } = computeSignalApproachState(graph, signalCfg);
  const groundCenter = graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1 && n.elevationLayer === 0)!;
  const bridgeCenter = graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1 && n.elevationLayer === 1)!;
  expect(signalNode[groundCenter.id]).toBe(1);
  expect(signalNode[bridgeCenter.id]).toBe(0);
  for (const edge of graph.edges) {
    if (!edge.roadId.startsWith("b-")) continue;
    expect(signalAxis[edge.id * 2]).toBe(0);
    expect(signalAxis[edge.id * 2 + 1]).toBe(0);
  }

  const sim = createLifeSimulation(stackedSignalWorld, 71, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 0,
    signalIntersection: signalCfg,
  });
  const nsGroundEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "g-n" || e.roadId === "g-s").map((e) => e.id),
  );
  const ewGroundEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "g-w" || e.roadId === "g-e").map((e) => e.id),
  );
  const prevByAgent = new Map<number, { junction: number; edge: number; y: number }>();
  let groundIllegalRedEntries = 0;
  let bridgeNsVehicleOnGroundNsRed = 0;
  let bridgeEwVehicleOnGroundEwRed = 0;
  let simultaneousStackedOverlaps = 0;
  let sameLevelVisualOverlaps = 0;

  for (let step = 0; step < 1800; step += 1) {
    for (const a of sim.agents) {
      if (a.active) prevByAgent.set(a.id, { junction: a.junction, edge: a.edge, y: a.y });
      else prevByAgent.delete(a.id);
    }
    const stepClock = sim.clock;
    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    const phase = resolveTrafficSignalPhase(stepClock);
    const groundActive: Array<{ x: number; z: number; y: number; rot: number; kind: LifeKind }> =
      [];
    const bridgeActive: Array<{ x: number; z: number; y: number; rot: number; kind: LifeKind }> =
      [];
    for (const a of sim.agents) {
      if (!a.active || !vehicles.has(a.kind)) continue;
      const prev = prevByAgent.get(a.id);
      if (prev && prev.junction === -1 && a.junction === groundCenter.id && a.y < 2.0) {
        const aspect = nsGroundEdges.has(prev.edge)
          ? phase.ns
          : ewGroundEdges.has(prev.edge)
            ? phase.ew
            : "green";
        if (aspect === "red") groundIllegalRedEntries += 1;
      }
      if (a.y > 2.5) {
        bridgeActive.push({ x: a.x, z: a.z, y: a.y, rot: a.rotation, kind: a.kind });
        const edgeRoadId = sim.graph.edges[a.edge]?.roadId ?? "";
        if (Math.hypot(a.x, a.z) < 4 && a.speed > 1.0) {
          if (phase.ns === "red" && (edgeRoadId === "b-n" || edgeRoadId === "b-s")) {
            bridgeNsVehicleOnGroundNsRed += 1;
          }
          if (phase.ew === "red" && (edgeRoadId === "b-w" || edgeRoadId === "b-e")) {
            bridgeEwVehicleOnGroundEwRed += 1;
          }
        }
      } else {
        groundActive.push({ x: a.x, z: a.z, y: a.y, rot: a.rotation, kind: a.kind });
      }
    }
    for (const g of groundActive) {
      for (const b of bridgeActive) {
        if (Math.hypot(g.x - b.x, g.z - b.z) < 2.5 && Math.abs(b.y - g.y) > 4.0) {
          simultaneousStackedOverlaps += 1;
        }
      }
    }
    for (const list of [groundActive, bridgeActive]) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i]!;
          const b = list[j]!;
          const da = LIFE_DIMENSIONS[a.kind];
          const db = LIFE_DIMENSIONS[b.kind];
          if (
            !orientedBoxesSeparated(
              a.x,
              a.z,
              a.rot,
              da.halfLength,
              da.halfWidth,
              b.x,
              b.z,
              b.rot,
              db.halfLength,
              db.halfWidth,
              0,
            )
          ) {
            sameLevelVisualOverlaps += 1;
          }
        }
      }
    }
  }

  expect(groundIllegalRedEntries).toBe(0);
  expect(bridgeNsVehicleOnGroundNsRed).toBeGreaterThan(0);
  expect(bridgeEwVehicleOnGroundEwRed).toBeGreaterThan(0);
  expect(simultaneousStackedOverlaps).toBeGreaterThan(0);
  expect(sameLevelVisualOverlaps).toBe(0);
  sim.dispose();
});

it("lets pedestrians on the bridge enter during the ground signal cutoff", () => {
  const { bridge, signalCfg } = stackedSignalFixture();
  const bridgePedWorld = world(bridge);
  const pedSim = createLifeSimulation(bridgePedWorld, 71, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 30,
    signalIntersection: signalCfg,
  });
  const prevPedJunction = new Map<number, number>();
  let bridgePedEntriesDuringGroundCutoff = 0;
  for (let step = 0; step < 1800; step += 1) {
    for (const a of pedSim.agents) {
      if (a.active && a.kind === "pedestrian") prevPedJunction.set(a.id, a.junction);
      else prevPedJunction.delete(a.id);
    }
    const stepClock = pedSim.clock;
    pedSim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    const tInHalf = ((stepClock % 12) + 12) % 12;
    for (const a of pedSim.agents) {
      if (!a.active || a.kind !== "pedestrian" || a.junction < 0) continue;
      if ((prevPedJunction.get(a.id) ?? -1) === -1 && a.y > 2.5 && tInHalf >= 8.0) {
        bridgePedEntriesDuringGroundCutoff += 1;
      }
    }
  }
  expect(bridgePedEntriesDuringGroundCutoff).toBeGreaterThan(0);
  pedSim.dispose();
});

function trackPedestrianCrossings(
  graph: ReturnType<typeof buildLifeGraph>,
  from: number,
  to: number,
) {
  const approach = graph.edges[from]!;
  const exit = graph.edges[to]!;
  const shared = [approach.from, approach.to].filter(
    (node) => node === exit.from || node === exit.to,
  );
  expect(shared).toHaveLength(1);
  const junction = shared[0]!;
  const approachDirection = approach.to === junction ? 1 : -1;
  const exitDirection = exit.from === junction ? 1 : -1;
  const approaches = new Map<
    number,
    {
      transitions: number;
      height: number;
      entered: boolean;
      observed: boolean;
      landing?: { distance: number; x: number; z: number };
    }
  >();
  let completed = 0;
  let maxStep = 0;
  return {
    observe(agent: LifeAgent, atCheckpoint = true) {
      if (agent.kind !== "pedestrian") return;
      if (!agent.active || agent.ending) {
        approaches.delete(agent.id);
        return;
      }
      if (agent.junction === -1 && agent.edge === from && agent.direction === approachDirection) {
        approaches.set(agent.id, {
          transitions: agent.transitions,
          height: agent.y,
          entered: false,
          observed: false,
        });
        return;
      }
      const trip = approaches.get(agent.id);
      if (!trip) return;
      const onConnector =
        !trip.landing &&
        agent.junction === junction &&
        agent.edge === from &&
        agent.direction === approachDirection &&
        agent.plannedTargetEdge === to &&
        agent.transitions === trip.transitions;
      const onExit =
        trip.entered &&
        agent.junction === -1 &&
        agent.edge === to &&
        agent.transitions === trip.transitions + 1;
      if (!onConnector && !onExit) {
        approaches.delete(agent.id);
        return;
      }
      maxStep = Math.max(maxStep, Math.abs(agent.y - trip.height));
      trip.height = agent.y;
      if (onConnector) {
        trip.entered = true;
        trip.observed ||= atCheckpoint;
        return;
      }
      expect(agent.direction).toBe(exitDirection);
      trip.landing ??= { distance: agent.distance, x: agent.x, z: agent.z };
      const advance = (agent.distance - trip.landing.distance) * exitDirection;
      const travel = Math.hypot(agent.x - trip.landing.x, agent.z - trip.landing.z);
      if (advance > 1e-3 && travel > 1e-3) {
        if (trip.observed) completed++;
        approaches.delete(agent.id);
      }
    },
    get completed() {
      return completed;
    },
    get maxStep() {
      return maxStep;
    },
  };
}

it("does not mistake a higher same-layer carriageway for a bridge sidewalk on unequal connectors", () => {
  const mkPrimary = (
    id: string,
    pts: [number, number][],
    baseElevation: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(id, pts, 6),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    baseElevation,
    sidewalkWidths,
  });
  const spoofWorld = world([
    mkPrimary(
      "surf-w",
      [
        [-50, 0],
        [0, 0],
      ],
      0.02,
      [1.5, 1.5],
    ),
    mkPrimary(
      "surf-e",
      [
        [0, 0],
        [50, 0],
      ],
      0.09,
      [1.5, 1.5],
    ),
    mkPrimary(
      "cross-n",
      [
        [0, 0],
        [0, -50],
      ],
      0.6,
      [0, 0],
    ),
  ]);

  const swIdx = createRaisedSidewalkElevationIndex(planRaisedSidewalks(spoofWorld));
  const rsa = createRoadSurfaceIndex(spoofWorld);
  const probeY = 0.068;
  expect(sampleRaisedSidewalkElevation(swIdx, 2.26, -4.22, probeY, 0)).toBeNull();
  expect(sampleRoadSurfaceElevation(rsa, 2.26, -4.22, probeY + 0.1, 0, false)).toBeCloseTo(0.6, 5);
  expect(sampleRoadSurfaceElevation(rsa, 2.26, -4.22, probeY, 0, true)).toBeNull();
  expect(sampleBridgeSidewalkElevation(rsa, 2.26, -4.22, probeY, 0)).toBeNull();
  expect(
    resolveWalkerSurfaceElevation(2.26, -4.22, probeY, 0, true, swIdx, rsa).agentY,
  ).toBeCloseTo(-0.016, 8);

  const sim = createLifeSimulation(spoofWorld, 41, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 30,
  });
  const east = sim.graph.edges.find((edge) => edge.roadId === "surf-e")!;
  const west = sim.graph.edges.find((edge) => edge.roadId === "surf-w")!;
  const crossing = trackPedestrianCrossings(sim.graph, east.id, west.id);
  let safeCrossingSamples = 0;
  let maxWindowY = -Infinity;
  for (let step = 0; step < 1200; step += 1) {
    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    for (const a of sim.agents) {
      const crossingEast = a.x > 0.4 && a.x < 2.8;
      const atLanding = crossingEast && a.z > 0 && a.z < 1;
      crossing.observe(a, atLanding);
      if (!a.active || a.kind !== "pedestrian" || a.junction === -1) continue;
      if (crossingEast && a.z < -3.2 && a.z > -5.2)
        throw new Error("Walker inside raised carriageway");
      if (atLanding) {
        expect(a.z).toBeGreaterThanOrEqual(LIFE_DIMENSIONS.pedestrian.halfWidth);
        expect(a.y).toBeCloseTo(0.09 + ROAD_AGENT_LIFT_METRES, 8);
        safeCrossingSamples += 1;
        if (a.y > maxWindowY) maxWindowY = a.y;
      }
    }
  }
  expect(safeCrossingSamples).toBeGreaterThan(0);
  expect(crossing.completed).toBeGreaterThan(0);
  expect(crossing.maxStep).toBeLessThanOrEqual(MAX_SUPPORT_SURFACE_STEP_METRES);
  expect(maxWindowY).toBeLessThan(0.1);
  sim.dispose();
});

it("aligns bridge sidewalk support and walker surface sampler to carriageway deck elevation", () => {
  const bridgeWorld = world([
    {
      ...road(
        "bridge-ref",
        [
          [-30, 0],
          [30, 0],
        ],
        6,
      ),
      roadClass: "residential",
      direction: "both",
      elevationLayer: 1,
      structure: "bridge",
      baseElevation: 4.98,
      sidewalkWidths: [1.5, 1.5],
    },
  ]);
  const swIdx = createRaisedSidewalkElevationIndex(planRaisedSidewalks(bridgeWorld));
  const rsa = createRoadSurfaceIndex(bridgeWorld);

  expect(
    isElevatedSegmentContinuouslySupported(swIdx, rsa, [-2, 3.8], [2, 3.8], 5.55, 1, false),
  ).toBe(false);
  expect(sampleBridgeSidewalkElevation(rsa, 0, 3.8, 5.55, 1)).toBeNull();

  expect(
    isElevatedSegmentContinuouslySupported(swIdx, rsa, [-2, 3.8], [2, 3.8], 5.45, 1, false),
  ).toBe(true);
  expect(sampleBridgeSidewalkElevation(rsa, 0, 3.8, 5.45, 1)).toBeCloseTo(5.08, 5);
  const resolved = resolveWalkerSurfaceElevation(0, 3.8, 5.45, 1, false, swIdx, rsa);
  expect(resolved.deckY).toBeCloseTo(4.98, 5);
  expect(resolved.agentY).toBeCloseTo(5.084, 5);
});

it("prefers closer matching bridge sidewalk over crossing carriageway on the same layer", () => {
  const crossingBridgeWorld = world([
    {
      ...road(
        "bridge-high-a",
        [
          [-30, 0],
          [30, 0],
        ],
        6,
      ),
      roadClass: "residential",
      direction: "both",
      elevationLayer: 1,
      structure: "bridge",
      baseElevation: 5.0,
      sidewalkWidths: [1.5, 1.5],
    },
    {
      ...road(
        "bridge-low-b",
        [
          [0, -30],
          [0, 30],
        ],
        6,
      ),
      roadClass: "residential",
      direction: "both",
      elevationLayer: 1,
      structure: "bridge",
      baseElevation: 4.6,
      sidewalkWidths: [0, 0],
    },
  ]);
  const swIdx = createRaisedSidewalkElevationIndex(planRaisedSidewalks(crossingBridgeWorld));
  const rsa = createRoadSurfaceIndex(crossingBridgeWorld);

  expect(sampleBridgeSidewalkElevation(rsa, 0, 3.8, 5.0, 1)).toBeNull();
  expect(sampleRoadSurfaceElevation(rsa, 3, 3.8, 5.0, 1, true)).toBeCloseTo(4.6, 5);
  expect(sampleBridgeSidewalkElevation(rsa, 3, 3.8, 5.0, 1)).toBeCloseTo(5.1, 5);

  const highMatch = resolveWalkerSurfaceElevation(3, 3.8, 5.0, 1, false, swIdx, rsa);
  expect(highMatch.deckY).toBeCloseTo(5.0, 5);
  expect(highMatch.agentY).toBeCloseTo(5.104, 5);
  const lowMatch = resolveWalkerSurfaceElevation(3, 3.8, 4.6, 1, false, swIdx, rsa);
  expect(lowMatch.deckY).toBeCloseTo(4.6, 5);
  expect(lowMatch.agentY).toBeCloseTo(4.604, 5);
});

it("uses identical physical foot and head elevations for bridge sidewalk walker clearance in routing and runtime", () => {
  const mkBridgeArm = (id: string, pts: [number, number][]): RoadSegment => ({
    ...road(id, pts, 8),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 1,
    structure: "bridge",
    baseElevation: 5.05,
    sidewalkWidths: [1.5, 1.5],
  });
  const bridgeRoads: RoadSegment[] = [
    mkBridgeArm("b-w", [
      [-60, 0],
      [0, 0],
    ]),
    mkBridgeArm("b-e", [
      [0, 0],
      [60, 0],
    ]),
    mkBridgeArm("b-s", [
      [0, 0],
      [0, 60],
    ]),
  ];
  const mkOverhang = (localId: string, baseElevation: number): Building => ({
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-6, -10],
          [6, -10],
          [6, 10],
          [-6, 10],
          [-6, -10],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation,
    wallHeight: 3.0,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  });

  // Bridge sidewalk surface sits at 5.15 m (feet at 5.154 m). An overhang at 5.05 + height + 0.20 m clears rendered head height (5.154 + height) without double-counting SIDEWALK_RISE_METRES.
  const clearOverhangY = 5.05 + LIFE_DIMENSIONS.pedestrian.height + 0.2;
  const clearWorld = {
    ...world(bridgeRoads),
    buildings: [mkOverhang("clear-overhang", clearOverhangY)],
  };
  const clearSafe = createWorldSafePose(clearWorld);
  expect(clearSafe(0, 4.8, 0, "pedestrian", 5.15, 5.154)).toBe(true);
  const clearRouting = buildRoutingNetwork(buildLifeGraph(clearWorld), clearSafe, null, clearWorld);
  expect(clearRouting.forKind("pedestrian").suitableDir.every((v) => v === 1)).toBe(true);

  const sim = createLifeSimulation(clearWorld, 83, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 24,
  });
  let movingUnderOverhang = 0;
  let crossedPastOverhang = 0;
  const seenInZone = new Set<number>();
  for (let step = 0; step < 1800; step += 1) {
    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    for (const a of sim.agents) {
      if (!a.active || a.kind !== "pedestrian") continue;
      if (a.x >= -5 && a.x <= 5 && a.z >= -6 && a.z <= 6) {
        seenInZone.add(a.id);
        if (a.speed > 0.2) movingUnderOverhang += 1;
      } else if (seenInZone.has(a.id) && (Math.abs(a.x) > 7 || a.z > 7)) {
        crossedPastOverhang += 1;
      }
    }
  }
  expect(movingUnderOverhang).toBeGreaterThan(0);
  expect(crossedPastOverhang).toBeGreaterThan(0);
  sim.dispose();

  // An overhang at 5.05 + height + 0.05 m is below rendered head height (5.154 + height) and must fail both safePose and routing.
  const lowOverhangY = 5.05 + LIFE_DIMENSIONS.pedestrian.height + 0.05;
  const blockedWorld = {
    ...world(bridgeRoads),
    buildings: [mkOverhang("blocked-overhang", lowOverhangY)],
  };
  const blockedSafe = createWorldSafePose(blockedWorld);
  expect(blockedSafe(0, 4.8, 0, "pedestrian", 5.15, 5.154)).toBe(false);
  const blockedRouting = buildRoutingNetwork(
    buildLifeGraph(blockedWorld),
    blockedSafe,
    null,
    blockedWorld,
  );
  expect(blockedRouting.forKind("pedestrian").suitableDir.some((v) => v === 1)).toBe(false);
});

it("rejects short opposing-axis signal fallback transitions that cannot land before downstream stop line", () => {
  const mkRoad = (
    id: string,
    points: [number, number][],
    direction: "forward" | "both",
  ): RoadSegment => ({
    ...road(id, points, 6),
    roadClass: "primary",
    direction,
    sidewalkWidths: [0.6, 0.6],
  });
  // 7 m short-ns connector forces car west-a->short-ns entryS past stopLineS - halfLength - 0.25 into heading rejection.
  const tightSignalWorld = world([
    mkRoad(
      "west-a",
      [
        [-70, -7],
        [0, -7],
      ],
      "both",
    ),
    mkRoad(
      "east-a",
      [
        [0, -7],
        [70, -7],
      ],
      "both",
    ),
    mkRoad(
      "short-ns",
      [
        [0, -7],
        [0, 0],
      ],
      "forward",
    ),
    mkRoad(
      "west-b",
      [
        [-70, 0],
        [0, 0],
      ],
      "both",
    ),
    mkRoad(
      "east-b",
      [
        [0, 0],
        [70, 0],
      ],
      "both",
    ),
    mkRoad(
      "south-b",
      [
        [0, 0],
        [0, 70],
      ],
      "forward",
    ),
  ]);
  const signalCfg = { centerX: 0, centerZ: -3.5, innerRadius: 10 };
  const graph = buildLifeGraph(tightSignalWorld);
  const resolver = createSignalConnectorEntrySResolver(graph, signalCfg);
  const unrestricted = buildRoutingNetwork(graph, () => true, null, tightSignalWorld);
  const routing = buildRoutingNetwork(
    graph,
    () => true,
    null,
    tightSignalWorld,
    undefined,
    resolver,
  );
  const state = computeSignalApproachState(graph, signalCfg);

  const collectTurns = (net: typeof routing) => {
    const result: Record<
      "motorbike" | "car" | "tricycle" | "bicycle",
      { opposing: Array<{ pair: string; entryS: number; stopS: number }>; straight: string[] }
    > = {
      motorbike: { opposing: [], straight: [] },
      car: { opposing: [], straight: [] },
      tricycle: { opposing: [], straight: [] },
      bicycle: { opposing: [], straight: [] },
    };
    for (const kind of ["motorbike", "car", "tricycle", "bicycle"] as const) {
      const kr = net.forKind(kind);
      const halfLen = LIFE_DIMENSIONS[kind].halfLength;
      for (let d = 0; d < net.dCount; d++) {
        const fromLane = kr.lanes[d]!;
        const fromRoad = graph.edges[fromLane.edgeId]!.roadId;
        for (const link of kr.transitions[d] ?? []) {
          const nextLane = kr.lanes[link.toDId]!;
          const toRoad = graph.edges[nextLane.edgeId]!.roadId;
          const pair = `${fromRoad}->${toRoad}`;
          const oppositeSignalAxes =
            state.signalNode[fromLane.toNode] === 1 &&
            state.signalNode[nextLane.toNode] === 1 &&
            state.signalAxis[d] !== 0 &&
            state.signalAxis[link.toDId] !== 0 &&
            state.signalAxis[d] !== state.signalAxis[link.toDId];
          if (oppositeSignalAxes) {
            result[kind].opposing.push({
              pair,
              entryS: link.entryS,
              stopS: Math.max(0.1, nextLane.stopLineS - halfLen - 0.25),
            });
          } else if (pair === "east-a->west-a" || pair === "west-a->east-a") {
            result[kind].straight.push(pair);
          }
        }
      }
      result[kind].opposing.sort((a, b) => a.pair.localeCompare(b.pair));
      result[kind].straight.sort();
    }
    return result;
  };

  const baseline = collectTurns(unrestricted);
  const filtered = collectTurns(routing);
  for (const kind of ["motorbike", "car", "tricycle", "bicycle"] as const) {
    expect(baseline[kind].opposing.map((r) => r.pair)).toEqual([
      "east-a->short-ns",
      "west-a->short-ns",
    ]);
    for (const rec of baseline[kind].opposing) {
      expect(rec.entryS).toBeGreaterThan(rec.stopS);
    }
    expect(filtered[kind].straight).toEqual(["east-a->west-a", "west-a->east-a"]);
    for (const rec of filtered[kind].opposing) {
      expect(rec.entryS).toBeLessThanOrEqual(rec.stopS + 1e-6);
    }
  }
  expect(filtered.car.opposing.map((r) => r.pair)).toEqual(["east-a->short-ns"]);
  for (const kind of ["motorbike", "tricycle", "bicycle"] as const) {
    expect(filtered[kind].opposing.map((r) => r.pair)).toEqual([
      "east-a->short-ns",
      "west-a->short-ns",
    ]);
  }
});

it("requires height-continuous support for same-layer pedestrian ramp connectors spanning 1 m of rise", () => {
  const mkArm = (
    id: string,
    pts: [number, number][],
    width: number,
    baseElevation: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(id, pts, width),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    baseElevation,
    sidewalkWidths,
  });
  const rampWorld = (westY: number, crossY: number | null, eastY: number): WorldData =>
    world([
      mkArm(
        "ramp-low-west",
        [
          [-50, 0],
          [0, 0],
        ],
        8,
        westY,
        [1.5, 1.5],
      ),
      mkArm(
        "ramp-high-east",
        [
          [0, 0],
          [50, 0],
        ],
        8,
        eastY,
        [1.5, 1.5],
      ),
      ...(crossY === null
        ? []
        : [
            mkArm(
              "ramp-mid-cross",
              [
                [0, -50],
                [0, 50],
              ],
              16,
              crossY,
              [0, 0],
            ),
          ]),
    ]);

  // Largest step between consecutive walker surface samples taken every 5 mm along each
  // west<->east connector, using the same resolver and expected deck the runtime uses.
  const inspectRampCrossLinks = (
    w: WorldData,
  ): { count: number; maxStep: number; rise: number } => {
    const g = buildLifeGraph(w);
    const r = buildRoutingNetwork(g, () => true, null, w);
    const ped = r.forKind("pedestrian");
    const swIdx = createRaisedSidewalkElevationIndex(planRaisedSidewalks(w));
    const rsIdx = createRoadSurfaceIndex(w);
    const deckYByRoad = new Map(w.roads.map((rd) => [rd.localId, roadSurfaceRenderElevation(rd)]));
    const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    let count = 0;
    let maxStep = 0;
    let rise = 0;
    for (let d = 0; d < r.dCount; d++) {
      const fromRoad = g.edges[ped.lanes[d]!.edgeId]!.roadId;
      for (const link of ped.transitions[d] ?? []) {
        const toRoad = g.edges[ped.lanes[link.toDId]!.edgeId]!.roadId;
        if (!(
          (fromRoad === "ramp-low-west" && toRoad === "ramp-high-east") ||
          (fromRoad === "ramp-high-east" && toRoad === "ramp-low-west")
        )) {
          continue;
        }
        count += 1;
        const conn = r.connectors[link.connectorId]!;
        const y0 = deckYByRoad.get(fromRoad)!;
        const y1 = deckYByRoad.get(toRoad)!;
        const samples = Math.ceil(conn.length / 0.005);
        let firstY = 0;
        let prevY = 0;
        for (let i = 0; i <= samples; i++) {
          const frac = i / samples;
          samplePieceChain(conn.pieces, conn.length * frac, pose);
          const y = resolveWalkerSurfaceElevation(
            pose.x,
            pose.z,
            y0 + (y1 - y0) * frac,
            0,
            true,
            swIdx,
            rsIdx,
          ).agentY;
          if (i === 0) firstY = y;
          else maxStep = Math.max(maxStep, Math.abs(y - prevY));
          prevY = y;
        }
        rise = Math.max(rise, Math.abs(prevY - firstY));
      }
    }
    return { count, maxStep, rise };
  };

  // Flat decks at 0.02 / 0.54 / 1.06 m overlap in X/Z but no ramp joins them: the west and east
  // sidewalks stop 0.38 m below and 0.66 m above the crossing carriageway.
  const gapWorld = rampWorld(0.02, 0.54, 1.06);
  const gapSw = createRaisedSidewalkElevationIndex(planRaisedSidewalks(gapWorld));
  const gapRs = createRoadSurfaceIndex(gapWorld);
  expect(sampleRaisedSidewalkElevation(gapSw, -8.01, 5.22, 0.2, 0)).toBeCloseTo(0.16, 6);
  expect(sampleRoadSurfaceElevation(gapRs, -7.99, 5.22, 0.2, 0, true)).toBeCloseTo(0.54, 6);
  expect(sampleRoadSurfaceElevation(gapRs, 7.99, 5.22, 0.9, 0, true)).toBeCloseTo(0.54, 6);
  expect(sampleRaisedSidewalkElevation(gapSw, 8.01, 5.22, 0.9, 0)).toBeCloseTo(1.2, 6);
  const pedestrian = LIFE_DIMENSIONS.pedestrian;
  const seamSupport = (
    swIdx: ReturnType<typeof createRaisedSidewalkElevationIndex>,
    rsIdx: ReturnType<typeof createRoadSurfaceIndex>,
    seamX: number,
    expectedRoadY: number,
  ) => ({
    segment: isElevatedSegmentContinuouslySupported(
      swIdx,
      rsIdx,
      [seamX - 0.5, 5.22],
      [seamX + 0.5, 5.22],
      expectedRoadY,
      0,
      true,
    ),
    // Starts and ends on one surface each, so only the swept body crosses the seam.
    footprint: isElevatedFootprintStepSupported(
      swIdx,
      rsIdx,
      seamX - 0.5,
      5.22,
      1,
      0,
      seamX + 0.5,
      5.22,
      1,
      0,
      pedestrian.halfLength,
      pedestrian.halfWidth,
      expectedRoadY,
      0,
      true,
    ),
  });
  expect(seamSupport(gapSw, gapRs, -8, 0.2)).toEqual({ segment: false, footprint: false });
  expect(seamSupport(gapSw, gapRs, 8, 0.9)).toEqual({ segment: false, footprint: false });
  expect(inspectRampCrossLinks(gapWorld).count).toBe(0);
  expect(inspectRampCrossLinks(rampWorld(0.02, null, 1.06)).count).toBe(0);

  // Decks 0.5 m apart are joined by flush sidewalk ramps, so the full 1 m rise is walkable.
  const rampedWorld = rampWorld(0, 0.5, 1);
  const rampedSw = createRaisedSidewalkElevationIndex(planRaisedSidewalks(rampedWorld));
  const rampedRs = createRoadSurfaceIndex(rampedWorld);
  expect(seamSupport(rampedSw, rampedRs, -8, 0.2)).toEqual({ segment: true, footprint: true });
  expect(seamSupport(rampedSw, rampedRs, 8, 0.9)).toEqual({ segment: true, footprint: true });
  const continuous = inspectRampCrossLinks(rampedWorld);
  expect(continuous.count).toBe(2);
  expect(continuous.rise).toBeCloseTo(1, 6);
  expect(continuous.maxStep).toBeLessThan(0.02);
});

it("rejects a height step that lies strictly inside a supported footprint", () => {
  // A carriageway at 0.5 m borders a hand-built sidewalk whose kerb line rises to a peak at x = 1
  // and falls back, so the step between the two is largest away from every footprint edge.
  const deck: RoadSegment = {
    ...road(
      "tent-deck",
      [
        [-10, -4],
        [12, -4],
      ],
      8,
    ),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    baseElevation: 0.5,
    sidewalkWidths: [0, 0],
  };
  const rsIdx = createRoadSurfaceIndex(world([deck]));
  const tentSidewalk = (peakY: number): RaisedSidewalkPlan => ({
    origin: "source",
    countsByOrigin: { source: 1, estimated_procedural: 0 },
    runs: [
      {
        id: "tent-run",
        roadId: "tent-deck",
        roadClass: "primary",
        elevationLayer: 0,
        side: 1,
        origin: "source",
        width: 1.5,
        curbWidth: 0.18,
        roadRenderY: 0.5,
        deckTopY: peakY,
        substrateY: 0.46,
        startRampMetres: 0,
        endRampMetres: 0,
        points: [0.502, peakY, 0.502].map((topY, x) => ({
          inner: [x, 0],
          curb: [x, 0.18],
          outer: [x, 1.5],
          topY,
        })),
        bounds: { minX: 0, minZ: 0, maxX: 2, maxZ: 1.5 },
      },
    ],
  });
  // A stationary 1.8 m by 0.6 m body straddling the kerb line from x = 0.1 to x = 1.9.
  const straddlesKerb = (peakY: number) =>
    isElevatedFootprintStepSupported(
      createRaisedSidewalkElevationIndex(tentSidewalk(peakY)),
      rsIdx,
      1,
      -0.1,
      1,
      0,
      1,
      -0.1,
      1,
      0,
      0.9,
      0.3,
      0.5,
      0,
      true,
    );
  const cliffSw = createRaisedSidewalkElevationIndex(tentSidewalk(1.0));
  // Every footprint edge crosses the kerb line where the step is only a few centimetres.
  for (const edgeX of [0.1, 1.9]) {
    const kerbY = sampleRaisedSidewalkElevation(cliffSw, edgeX, 0.05, 0.5, 0)!;
    expect(kerbY - 0.5).toBeGreaterThan(0);
    expect(kerbY - 0.5).toBeLessThan(MAX_SUPPORT_SURFACE_STEP_METRES);
    expect(
      isElevatedSegmentContinuouslySupported(
        cliffSw,
        rsIdx,
        [edgeX, -0.4],
        [edgeX, 0.2],
        0.5,
        0,
        true,
      ),
    ).toBe(true);
  }
  expect(sampleRaisedSidewalkElevation(cliffSw, 1, 0.05, 0.5, 0)).toBeCloseTo(1.0, 6);
  expect(straddlesKerb(1.0)).toBe(false);
  // The same footprint over a peak no taller than a kerb is supported.
  expect(straddlesKerb(0.5 + SIDEWALK_RISE_METRES)).toBe(true);
});

describe("elevated support at resolved surface boundaries", () => {
  const deck = (
    id: string,
    x0: number,
    x1: number,
    z: number,
    width: number,
    y: number,
  ): RoadSegment => ({
    ...road(
      id,
      [
        [x0, z],
        [x1, z],
      ],
      width,
    ),
    baseElevation: y,
    sidewalkWidths: [0, 0],
  });
  const run = (
    id: string,
    deckY: number,
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    z0 = -1,
    z1 = 1,
  ): RaisedSidewalkPlan["runs"][number] => ({
    id,
    roadId: id,
    roadClass: "residential",
    origin: "source",
    width: z1 - z0,
    curbWidth: 0,
    roadRenderY: deckY,
    deckTopY: Math.max(y0, y1),
    substrateY: deckY - 0.04,
    side: 1,
    elevationLayer: 0,
    startRampMetres: 0,
    endRampMetres: 0,
    bounds: { minX: x0, maxX: x1, minZ: z0, maxZ: z1 },
    points: [
      [x0, y0],
      [x1, y1],
    ].map(([x, topY]) => ({ inner: [x!, z0], curb: [x!, z0], outer: [x!, z1], topY: topY! })),
  });
  const walks = (...runs: RaisedSidewalkPlan["runs"][number][]) =>
    createRaisedSidewalkElevationIndex({
      origin: "source",
      countsByOrigin: { source: runs.length, estimated_procedural: 0 },
      runs,
    });
  const low = deck("low", -5, 5, 0, 4, 0.5);
  const empty = createRoadSurfaceIndex(world([]));
  const pose = (x: number, z: number) => ({ x, z, tx: 1, tz: 0 });

  describe("sidewalk support at road ends", () => {
    type SidewalkFixtureRun = NonNullable<
      Parameters<typeof createRaisedSidewalkElevationIndex>[0]
    >["runs"][number];
    const sidewalkRun = (
      id: string,
      roadElevation: SidewalkFixtureRun["roadRenderY"],
      x0: number,
      x1: number,
      y0: number,
      y1: number,
      z0: number = -1,
      z1: number = 1,
    ): SidewalkFixtureRun => ({
      id,
      roadId: id,
      roadClass: "residential",
      origin: "source",
      width: z1 - z0,
      curbWidth: 0,
      roadRenderY: roadElevation,
      deckTopY: Math.max(y0, y1),
      substrateY: roadElevation - 0.04,
      side: 1,
      elevationLayer: 0,
      startRampMetres: 0,
      endRampMetres: 0,
      bounds: { minX: x0, maxX: x1, minZ: z0, maxZ: z1 },
      points: (
        [
          [x0, y0],
          [x1, y1],
        ] as const
      ).map(([x, topY]) => ({ inner: [x, z0], curb: [x, z0], outer: [x, z1], topY })),
    });
    const raisedStructure = (...runs: SidewalkFixtureRun[]) =>
      createRaisedSidewalkElevationIndex({
        origin: "source",
        countsByOrigin: { source: runs.length, estimated_procedural: 0 },
        runs,
      });
    const syntheticRoad = (
      id: string,
      pts: Parameters<typeof road>[1],
      width: number,
      baseElevation: number,
    ): ReturnType<typeof road> => ({
      ...road(id, pts, width),
      baseElevation,
      sidewalkWidths: [0, 0],
    });
    const roadSurfaceIndex = createRoadSurfaceIndex(world([]));
    const sidewalkSurfaceIndex = createRoadSurfaceIndex(
      world([
        syntheticRoad(
          "r",
          [
            [0, 0],
            [5, 0],
          ],
          4,
          0.668,
        ),
      ]),
    );
    const pointIsSupported = (
      s: Parameters<typeof isElevatedSegmentContinuouslySupported>[0],
      r: Parameters<typeof isElevatedSegmentContinuouslySupported>[1],
      a: Parameters<typeof isElevatedSegmentContinuouslySupported>[2],
      b: Parameters<typeof isElevatedSegmentContinuouslySupported>[3],
      y: Parameters<typeof isElevatedSegmentContinuouslySupported>[4],
    ) => isElevatedSegmentContinuouslySupported(s, r, a, b, y, 0, true);
    it("keeps the open space between separate sidewalk end caps unsupported", () => {
      const separatedRuns = raisedStructure(
        sidewalkRun("a", 0.5, -2, 0, 0.64, 0.64),
        sidewalkRun("b", 0.5, 0.0006, 2, 0.64, 0.64),
      );
      const shortSeparation = raisedStructure(
        sidewalkRun("a", 0.5, -2, 0, 0.64, 0.64),
        sidewalkRun("b", 0.5, 0.0002, 2, 0.64, 0.64),
      );
      expect(pointIsSupported(separatedRuns, roadSurfaceIndex, [-1, 0], [1, 0], 0.5)).toBe(false);
      expect(
        isElevatedFootprintStepSupported(
          shortSeparation,
          roadSurfaceIndex,
          -0.5,
          0,
          1,
          0,
          0.5,
          0,
          1,
          0,
          0.3,
          0.15,
          0.5,
          0,
          false,
        ),
      ).toBe(false);
    });

    it("rejects an elevated footprint spanning two different support heights", () => {
      const raisedRoads = createRoadSurfaceIndex(
        world([
          syntheticRoad(
            "base",
            [
              [-5, 0],
              [5, 0],
            ],
            4,
            0.5,
          ),
        ]),
      );
      const raisedSidewalk = raisedStructure(
        sidewalkRun("raisedSidewalk", 0.5, -0.5, 0.5, 0.98, 0.98, 0.3990003, 1.3990003),
      );
      const sampleHeight = (
        s: Parameters<typeof sampleWalkerSupportSurface>[0],
        r: Parameters<typeof sampleWalkerSupportSurface>[1],
        x: Parameters<typeof sampleWalkerSupportSurface>[2],
        z: Parameters<typeof sampleWalkerSupportSurface>[3],
        y: Parameters<typeof sampleWalkerSupportSurface>[4],
      ) => sampleWalkerSupportSurface(s, r, x, z, y, 0)?.surfaceY;
      const outerHeight = sampleHeight(raisedSidewalk, raisedRoads, 0, 0.39899995, 0.5);
      const centerHeight = sampleHeight(raisedSidewalk, raisedRoads, 0, 0.398995, 0.5);
      expect(outerHeight).not.toBeNull();
      expect(centerHeight).not.toBeNull();
      expect(Math.abs(outerHeight! - centerHeight!)).toBeCloseTo(0.48);
      expect(
        isElevatedFootprintStepSupported(
          raisedSidewalk,
          raisedRoads,
          0,
          0,
          1,
          0,
          0,
          0,
          1,
          0,
          0.9,
          0.4,
          0.5,
          0,
          true,
        ),
      ).toBe(false);
    });
  });

  it("checks exact endpoints and isolated corner contacts in both directions", () => {
    const rs = createRoadSurfaceIndex(world([low, deck("upper", 0, 2, 0.25, 0.5, 1)]));
    const probe = (a: Position2, b: Position2) =>
      isElevatedSegmentContinuouslySupported(null, rs, a, b, 0.9, 0, true);
    expect(resolveWalkerSurfaceElevation(0, 0, 0.9, 0, false, null, rs).agentY).toBeCloseTo(
      1.004,
      8,
    );
    expect(probe([-1, 0], [0, 0])).toBe(false);
    expect(probe([0, 0], [-1, 0])).toBe(false);
    expect(probe([-0.5, 0.5], [0.5, -0.5])).toBe(false);
    expect(probe([-0.5, 0.49], [0.49, -0.5])).toBe(true);
  });

  it("detects a 0.2 mm interior sliver and the sampler's boundary skirt at a footprint edge", () => {
    const rs = createRoadSurfaceIndex(world([low, deck("sliver", -0.5, 0.5, 1, 0.0002, 1)]));
    expect(
      isElevatedSegmentContinuouslySupported(null, rs, [-0.9, 0], [0.9, 0], 0.9, 0, true),
    ).toBe(true);
    expect(
      isElevatedFootprintStepSupported(null, rs, 0, 0, 1, 0, 0, 0, 1, 0, 0.9, 1.3, 0.9, 0, true),
    ).toBe(false);
    const skirt = walks(run("high", 0.5, -0.5, 0.5, 0.98, 0.98, 0.3990003, 1.3990003));
    const base = createRoadSurfaceIndex(world([low]));
    expect(
      resolveWalkerSurfaceElevation(0, 0.39899995, 0.5, 0, false, skirt, base).agentY,
    ).toBeCloseTo(0.98, 8);
    expect(
      resolveWalkerSurfaceElevation(0, 0.398995, 0.5, 0, false, skirt, base).agentY,
    ).toBeCloseTo(0.504, 8);
    expect(
      isElevatedFootprintStepSupported(skirt, base, 0, 0, 1, 0, 0, 0, 1, 0, 0.9, 0.4, 0.5, 0, true),
    ).toBe(false);
  });

  it("bridges only facing, height-matched sidewalk contacts within a millimetre", () => {
    const alongZ = (strip: ReturnType<typeof run>): ReturnType<typeof run> => {
      const { minX, maxX, minZ, maxZ } = strip.bounds;
      return {
        ...strip,
        width: maxX - minX,
        points: [minZ, maxZ].map((z, index) => ({
          ...strip.points[index]!,
          inner: [maxX, z],
          curb: [maxX - strip.curbWidth, z],
          outer: [minX, z],
        })),
      };
    };
    const left = run("left", 0.5, -2, 0, 0.64, 0.64);
    const right = alongZ(run("right", 0.5, 0.0002, 2, 0.64, 0.64));
    const sw = walks(left, right);
    const at = (index: ReturnType<typeof walks>, x: number, z: number, estimated = true) =>
      resolveWalkerSurfaceElevation(x, z, 0.5, 0, false, index, empty, undefined, estimated).agentY;
    expect(at(sw, 0.0001, 0)).toBeCloseTo(0.64, 8);
    expect(isElevatedSegmentContinuouslySupported(sw, empty, [-1, 0], [1, 0], 0.5, 0, false)).toBe(
      true,
    );
    expect(
      isElevatedFootprintStepSupported(
        sw,
        empty,
        -0.5,
        0,
        1,
        0,
        0.5,
        0,
        1,
        0,
        0.3,
        0.15,
        0.5,
        0,
        false,
      ),
    ).toBe(true);
    expect(at(walks(left, { ...right, elevationLayer: 1 }), 0.0001, 0)).toBeCloseTo(-0.016, 8);
    const inferred = walks(left, { ...right, origin: "estimated_procedural" });
    expect(at(inferred, 0.0001, 0)).toBeCloseTo(0.64, 8);
    expect(at(inferred, 0.0001, 0, false)).toBeCloseTo(-0.016, 8);
    const cliff = walks(left, alongZ(run("upper", 0.5, 0.0002, 2, 0.98, 0.98)));
    expect(at(cliff, 0.0001, 0)).toBeCloseTo(-0.016, 8);
    expect(
      isElevatedSegmentContinuouslySupported(cliff, empty, [-1, 0], [1, 0], 0.5, 0, false),
    ).toBe(false);
  });

  it("rejects an unsupported opening between equal-height faces even when its centerline is supported", () => {
    const left = run("left", 0.5, -2, 0, 0.64, 0.64);
    const right = run("right", 0.5, 0.0012, 2, 0.64, 0.64);
    const sw = walks(left, right);
    expect(resolveWalkerSurfaceElevation(0.0006, 0, 0.5, 0, false, sw, empty).agentY).toBeCloseTo(
      -0.016,
      8,
    );
    expect(isElevatedSegmentContinuouslySupported(sw, empty, [-1, 0], [1, 0], 0.5, 0, false)).toBe(
      false,
    );
    const surround = walks(
      left,
      right,
      run("south", 0.5, -1, 1, 0.64, 0.64, -1, 0.04),
      run("north", 0.5, -1, 1, 0.64, 0.64, 0.06, 1),
    );
    expect(
      isElevatedSegmentContinuouslySupported(surround, empty, [-1, 0], [1, 0], 0.5, 0, false),
    ).toBe(true);
    expect(
      isElevatedFootprintStepSupported(
        surround,
        empty,
        -0.5,
        0,
        1,
        0,
        0.5,
        0,
        1,
        0,
        0.3,
        0.15,
        0.5,
        0,
        false,
      ),
    ).toBe(false);
  });

  it("compares one-sided ramp limits, not samples a fixed distance from their seam", () => {
    const sw = walks(
      run("a", 0.5, -0.004, -0.002, 0.5, 0.5),
      run("b", 0.5, -0.002, 0, 0.4995, 0.5),
      run("c", 0.5, 0, 0.002, 0.66998, 0.67048),
      run("d", 0.5, 0.002, 0.004, 0.6697, 0.6697),
    );
    expect(
      isElevatedSegmentContinuouslySupported(sw, empty, [-0.003, 0], [0.003, 0], 0.5, 0, false),
    ).toBe(true);
    const steep = walks(
      run("a", 0.5, -2, 0, 0.5, 0.5),
      run("slope", 0.5, 0, 0.001, 0.5, 0.7),
      run("b", 0.5, 0.001, 2, 0.7, 0.7),
    );
    expect(
      isElevatedFootprintStepSupported(
        steep,
        empty,
        0,
        0,
        1,
        0,
        0,
        0,
        1,
        0,
        0.8,
        0.7,
        0.5,
        0,
        false,
      ),
    ).toBe(true);
    const sidewalk = walks(run("sidewalk", 0.36, -2, 0, 0.5, 0.5));
    const roadIndex = createRoadSurfaceIndex(world([deck("road", 0, 5, 0, 4, 0.668)]));
    expect(
      resolveWalkerSurfaceElevation(0.001, 0, 0.65, 0, false, sidewalk, roadIndex).agentY,
    ).toBeCloseTo(0.672, 8);
    expect(
      isElevatedSegmentContinuouslySupported(sidewalk, roadIndex, [-1, 0], [1, 0], 0.65, 0, true),
    ).toBe(false);
  });

  it("anchors overlapping ramp ties to the actual nearest deck in any order", () => {
    const a = run("a", 0.5, -2, 2, 0.64, 0.64);
    const b = run("b", 0.500075, -2, 2, 0.61, 0.69);
    const c = run("c", 0.50015, -2, 2, 0.98, 0.98);
    for (const order of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ]) {
      const sw = walks(...order);
      const height = (x: number) =>
        resolveWalkerSurfaceElevation(x, 0.25, 0.5, 0, false, sw, empty).agentY;
      expect(height(-0.501)).toBeCloseTo(0.64, 8);
      expect(height(-0.499)).toBeCloseTo(0.64002, 8);
      expect(
        isElevatedSegmentContinuouslySupported(
          sw,
          empty,
          [-0.75, 0.25],
          [-0.25, 0.25],
          0.5,
          0,
          false,
        ),
      ).toBe(true);
    }
  });

  it("rejects the step where the closest ramp ends and a higher surface becomes eligible", () => {
    const sw = walks(
      run("a", 0.5, -2, -0.5, 0.64, 0.64),
      run("b", 0.500075, -2, 2, 0.61, 0.69),
      run("c", 0.50015, -2, 2, 0.98, 0.98),
    );
    const height = (x: number) =>
      resolveWalkerSurfaceElevation(x, 0.25, 0.5, 0, false, sw, empty).agentY;
    expect(height(-0.501)).toBeCloseTo(0.64, 8);
    expect(height(-0.499)).toBeCloseTo(0.98, 8);
    expect(
      isElevatedSegmentContinuouslySupported(
        sw,
        empty,
        [-0.75, 0.25],
        [-0.25, 0.25],
        0.5,
        0,
        false,
      ),
    ).toBe(false);
    expect(
      isElevatedFootprintStepSupported(
        sw,
        empty,
        -0.63,
        0.25,
        1,
        0,
        -0.37,
        0.25,
        1,
        0,
        0.08,
        0.08,
        0.5,
        0,
        false,
      ),
    ).toBe(false);
  });

  it("keeps the road elevation tie window fixed across insertion orders", () => {
    const a = deck("low", -4, 4, 0, 3, 0.5);
    const b = deck("near", -4, 4, 0, 3, 1.00008);
    const c = deck("far", -4, 4, 0, 3, 1.00016);
    for (const order of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ]) {
      const surfaces = createRoadSurfaceIndex(world(order));
      expect(sampleRoadSurfaceElevation(surfaces, 0, 0, 0.75, 0, true)).toBeCloseTo(1.00008, 8);
    }
  });

  it("checks the sidewalk step before a rising connector clears ground level", () => {
    const crosses = (height: number) =>
      isInterpolatedFootprintSupported(
        walks(run("approach", 0.11, 0, 2, height, height)),
        empty,
        pose(-0.8, 0),
        pose(0.8, 0),
        0.3,
        0.2,
        (t) => ({ y: 0.02 + 0.09 * t, layer: 0 }),
        false,
        true,
      );
    expect(crosses(0.25)).toBe(false);
    expect(crosses(0.12)).toBe(true);
  });

  it("uses the actual expected deck at the first and last point rather than the cut midpoint", () => {
    const rs = createRoadSurfaceIndex(world([low, deck("upper", -4, 4, 0, 3, 1)]));
    const supported = (a: number, b: number) =>
      isInterpolatedFootprintSupported(
        null,
        rs,
        pose(0, 0),
        pose(0.1, 0),
        0.1,
        0.1,
        (t) => ({ y: a + (b - a) * t, layer: 0 }),
        true,
        true,
      );
    expect(isElevatedSegmentContinuouslySupported(null, rs, [0, 0], [0.1, 0], 0.745, 0, true)).toBe(
      true,
    );
    expect(supported(0.74, 0.751)).toBe(false);
    expect(supported(0.751, 0.74)).toBe(false);
    expect(supported(0.74, 0.745)).toBe(true);
  });
  it("checks both layer limits at a handoff inside a cut", () => {
    const crosses = (upperY: number) => {
      const rs = createRoadSurfaceIndex(
        world([low, { ...deck("upper", -4, 4, 0, 3, upperY), elevationLayer: 1 }]),
      );
      return isInterpolatedFootprintSupported(
        null,
        rs,
        pose(-0.15, 0),
        pose(0.15, 0),
        0.1,
        0.1,
        (t) => ({ y: 0.9, layer: t < 0.37 ? 0 : 1 }),
        "carriageway",
        true,
        0.37,
      );
    };
    expect(crosses(1.3)).toBe(false);
    expect(crosses(0.65)).toBe(true);
  });
});

it("follows the resolved surface height across consecutive support cuts", () => {
  // The resolved surface switches from a 0.5 m deck to a 1.5 m deck once the expected deck
  // passes 1 m, as it does for overlapping surfaces on an interpolated connector.
  const stackedDecks = () =>
    createSupportSeamTracker((_x, _z, expectedRoadY) => (expectedRoadY < 1 ? 0.5 : 1.5));
  const switching = stackedDecks();
  expect(switching(0, 0, 1, 0, 0.8, 0, true)).toBe(true);
  expect(switching(1, 0, 2, 0, 0.9, 0, true)).toBe(true);
  expect(switching(2, 0, 3, 0, 1.1, 0, true)).toBe(false);

  // Cuts that are both at ground level are not elevated support and are never compared.
  const grounded = stackedDecks();
  expect(grounded(0, 0, 1, 0, 0.9, 0, false)).toBe(true);
  expect(grounded(1, 0, 2, 0, 1.1, 0, false)).toBe(true);
  // Leaving a raised cut is still compared against the surface the agent stood on.
  const leaving = stackedDecks();
  expect(leaving(0, 0, 1, 0, 1.1, 0, true)).toBe(true);
  expect(leaving(1, 0, 2, 0, 0.9, 0, false)).toBe(false);

  // A surface that climbs by a supported step per cut stays continuous; a taller step does not.
  const climbing = (stepY: number) => {
    const tracker = createSupportSeamTracker((x) => 0.5 + Math.floor(x + 1e-9) * stepY);
    // Each cut ends just short of the next tread, so every boundary carries one full step.
    return [0, 1, 2, 3].map((x) => tracker(x, 0, x + 0.999, 0, 0.5, 0, true));
  };
  expect(climbing(MAX_SUPPORT_SURFACE_STEP_METRES - 0.01)).toEqual([true, true, true, true]);
  expect(climbing(MAX_SUPPORT_SURFACE_STEP_METRES + 0.01)).toEqual([true, false, false, false]);
});

it("places walkers on actual rendered carriageway mesh elevation across unequal-elevation connectors", () => {
  const mkPrimary = (
    id: string,
    pts: [number, number][],
    w: number,
    baseElevation: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(id, pts, w),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    baseElevation,
    sidewalkWidths,
  });
  const unequalMeshWorld = world([
    mkPrimary(
      "low-w",
      [
        [-60, 0],
        [0, 0],
      ],
      8,
      0.02,
      [1.5, 1.5],
    ),
    mkPrimary(
      "high-e",
      [
        [0, 0],
        [60, 0],
      ],
      8,
      0.45,
      [1.5, 1.5],
    ),
    mkPrimary(
      "high-cross",
      [
        [0, -60],
        [0, 60],
      ],
      12,
      0.45,
      [0, 0],
    ),
  ]);
  const bundle = buildWorldMeshes(
    unequalMeshWorld,
    (color, roughness = 0.85, metalness = 0.05) =>
      new THREE.MeshStandardMaterial({ color, roughness, metalness }),
    "vi",
  );
  bundle.group.updateMatrixWorld(true);
  const isAncestorVisible = (obj: THREE.Object3D): boolean => {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  };
  const roadMeshes: THREE.Mesh[] = [];
  bundle.layers.roads.traverse((obj) => {
    if (obj instanceof THREE.Mesh && isAncestorVisible(obj) && (obj.layers.mask & 1) !== 0) {
      roadMeshes.push(obj);
    }
  });
  const ray = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  const sim = createLifeSimulation(unequalMeshWorld, 41, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 30,
  });
  let carriagewayMeshSamples = 0;
  for (let frame = 0; frame < 1200; frame += 1) {
    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    for (const a of sim.agents) {
      if (!a.active || a.kind !== "pedestrian" || a.junction === -1) continue;
      if (Math.abs(a.x) >= 5.5 || Math.abs(a.z) >= 6) continue;
      ray.set(new THREE.Vector3(a.x, 10, a.z), down);
      const hits = ray.intersectObjects(roadMeshes, false);
      if (hits.length === 0) continue;
      const meshTopY = hits[0]!.point.y;
      if (meshTopY > 0.4) {
        carriagewayMeshSamples += 1;
        expect(Math.abs(a.y - (meshTopY + 0.004))).toBeLessThan(0.01);
        expect(a.y).toBeGreaterThanOrEqual(meshTopY - 0.002);
      }
    }
  }
  expect(carriagewayMeshSamples).toBeGreaterThan(0);
  sim.dispose();
  bundle.dispose();
});

it("detects destination carriageway elevation changes along sloped connectors for signal admission and occupancy", () => {
  const mkPrimary = (
    id: string,
    pts: [number, number][],
    baseElevation: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(id, pts, 8),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    baseElevation,
    sidewalkWidths,
  });
  // Adjacent decks stay within the 0.5 m ramp tolerance, so flush sidewalk ramps join all three.
  const slopedSignalWorld = world([
    mkPrimary(
      "low-w",
      [
        [-50, 0],
        [0, 0],
      ],
      0.02,
      [1.5, 1.5],
    ),
    mkPrimary(
      "high-e",
      [
        [0, 0],
        [50, 0],
      ],
      0.98,
      [1.5, 1.5],
    ),
    mkPrimary(
      "high-cross",
      [
        [0, -50],
        [0, 50],
      ],
      0.5,
      [0, 0],
    ),
  ]);
  const sim = createLifeSimulation(slopedSignalWorld, 41, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 30,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const lowWEdge = sim.graph.edges.find((e) => e.roadId === "low-w")!.id;
  const highEEdge = sim.graph.edges.find((e) => e.roadId === "high-e")!.id;
  let observedSlopedCrosswalkCommit = false;
  let enteredOnRed = 0;
  let completedLowToHigh = 0;
  let maxStationaryFrames = 0;
  let maxConnectorRise = 0;
  let maxConnectorYStep = 0;
  const prevOnHighCross = new Set<number>();
  const prevEdge = new Map<number, number>();
  const stationary = new Map<number, { x: number; z: number; streak: number }>();
  const connectorTrack = new Map<number, { x: number; z: number; y: number; startY: number }>();

  for (let frame = 0; frame < 1800; frame += 1) {
    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, weather: "sunny", speed: 1 });
    const phase = resolveTrafficSignalPhase(sim.clock);
    for (const a of sim.agents) {
      if (!a.active) {
        connectorTrack.delete(a.id);
        continue;
      }
      if (a.kind !== "vendor") {
        const last = stationary.get(a.id);
        if (last && Math.hypot(a.x - last.x, a.z - last.z) < 0.01) {
          last.streak += 1;
          if (last.streak > maxStationaryFrames) maxStationaryFrames = last.streak;
        } else {
          stationary.set(a.id, { x: a.x, z: a.z, streak: 0 });
        }
      }
      if (a.kind !== "pedestrian") continue;
      if (a.junction === -1) {
        connectorTrack.delete(a.id);
      } else {
        const track = connectorTrack.get(a.id);
        // A walker covers under 0.1 m per frame; larger moves are respawns, not steps.
        if (track && Math.hypot(a.x - track.x, a.z - track.z) < 0.1) {
          maxConnectorYStep = Math.max(maxConnectorYStep, Math.abs(a.y - track.y));
          maxConnectorRise = Math.max(maxConnectorRise, Math.abs(a.y - track.startY));
          track.x = a.x;
          track.z = a.z;
          track.y = a.y;
        } else {
          connectorTrack.set(a.id, { x: a.x, z: a.z, y: a.y, startY: a.y });
        }
      }
      if (
        a.edge === lowWEdge &&
        a.plannedTargetEdge === highEEdge &&
        a.committedConnectorCrosswalk
      ) {
        observedSlopedCrosswalkCommit = true;
      }
      const onHighCross = Math.abs(a.x) < 3.6 && Math.abs(a.z) < 7 && a.y > 0.4;
      if (onHighCross && !prevOnHighCross.has(a.id) && phase.ew !== "green") {
        enteredOnRed += 1;
      }
      if (onHighCross) prevOnHighCross.add(a.id);
      else prevOnHighCross.delete(a.id);
      if (prevEdge.get(a.id) === lowWEdge && a.edge === highEEdge) {
        completedLowToHigh += 1;
      }
      prevEdge.set(a.id, a.edge);
    }
  }
  expect(observedSlopedCrosswalkCommit).toBe(true);
  expect(enteredOnRed).toBe(0);
  expect(completedLowToHigh).toBeGreaterThan(0);
  expect(maxStationaryFrames).toBeLessThan(900);
  // Walkers climb most of the 0.96 m between the two sidewalks without a single cliff-sized step.
  expect(maxConnectorRise).toBeGreaterThan(0.9);
  expect(maxConnectorYStep).toBeLessThan(0.12);
  sim.dispose();
});

it.each([
  { seed: 43, conflictingRequest: false, scenario: "a second walker arriving" },
  { seed: 110, conflictingRequest: true, scenario: "a car requesting the conflicting turn" },
])(
  "prevents deadlock when a turning vehicle can sweep a held walker with $scenario",
  ({ seed, conflictingRequest }) => {
    const mkMain = (id: string, pts: [number, number][]): RoadSegment => ({
      ...road(id, pts, 9),
      roadClass: "secondary",
      direction: "both",
      elevationLayer: 0,
      structure: "surface",
      sidewalkWidths: [2.2, 2.2],
    });
    const mkSide = (id: string, pts: [number, number][]): RoadSegment => ({
      ...road(id, pts, 4),
      roadClass: "service",
      direction: "both",
      elevationLayer: 0,
      structure: "surface",
      sidewalkWidths: [0, 0],
    });
    const armLength = 45;
    const tWorld = world([
      mkMain("main-n", [
        [0, -armLength],
        [0, 0],
      ]),
      mkMain("main-s", [
        [0, 0],
        [0, armLength],
      ]),
      mkSide("side-w", [
        [-armLength, 0],
        [0, 0],
      ]),
      mkSide("side-e", [
        [0, 0],
        [armLength, 0],
      ]),
    ]);

    const g = buildLifeGraph(tWorld);
    const net = buildRoutingNetwork(g, () => true, null, tWorld);
    const rsa = createRoadSurfaceIndex(tWorld);
    const pedKr = net.forKind("pedestrian");
    const carKr = net.forKind("car");
    const mainEdgeIds = new Set(
      g.edges.filter((e) => e.roadId.startsWith("main")).map((e) => e.id),
    );
    const sideEdgeIds = new Set(
      g.edges.filter((e) => e.roadId.startsWith("side")).map((e) => e.id),
    );
    const pedHalfL = LIFE_DIMENSIONS.pedestrian.halfLength;
    const pedHalfW = LIFE_DIMENSIONS.pedestrian.halfWidth;

    const mainToSideConns: (typeof net.connectors)[number][] = [];
    for (let d = 0; d < net.dCount; d++) {
      if (!mainEdgeIds.has(carKr.lanes[d]!.edgeId)) continue;
      for (const l of carKr.transitions[d] ?? []) {
        if (sideEdgeIds.has(carKr.lanes[l.toDId]!.edgeId)) {
          mainToSideConns.push(net.connectors[l.connectorId]!);
        }
      }
    }
    const carSweep: {
      x: number;
      z: number;
      angle: number;
      fromEdgeId: number;
      toEdgeId: number;
    }[] = [];
    const carPose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    for (const turn of mainToSideConns) {
      for (let s = 0; s <= turn.length; s += 0.15) {
        samplePieceChain(turn.pieces, s, carPose);
        carSweep.push({
          x: carPose.x,
          z: carPose.z,
          angle: carPose.angle,
          fromEdgeId: turn.fromEdgeId,
          toEdgeId: turn.toEdgeId,
        });
      }
    }
    const carSweepsPose = (x: number, z: number, rot: number, car?: LifeAgent): boolean =>
      carSweep.some(
        (p) =>
          (!car || (car.edge === p.fromEdgeId && car.plannedTargetEdge === p.toEdgeId)) &&
          !orientedBoxesSeparated(
            x,
            z,
            rot,
            pedHalfL,
            pedHalfW,
            p.x,
            p.z,
            p.angle,
            LIFE_DIMENSIONS.car.halfLength,
            LIFE_DIMENSIONS.car.halfWidth,
            0.2,
          ),
      );

    let staticSweptOffRoadPose = false;
    const probePose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    for (let d = 0; d < net.dCount; d++) {
      if (!mainEdgeIds.has(pedKr.lanes[d]!.edgeId)) continue;
      for (const pl of pedKr.transitions[d] ?? []) {
        if (!mainEdgeIds.has(pedKr.lanes[pl.toDId]!.edgeId)) continue;
        const pc = net.connectors[pl.connectorId]!;
        let lastOffRoadS = -1;
        for (let s = 0; s <= pc.length; s += 0.1) {
          samplePieceChain(pc.pieces, s, probePose);
          const onRoad =
            sampleRoadCarriagewayAxesForBox(
              rsa,
              probePose.x,
              probePose.z,
              probePose.angle,
              pedHalfL,
              pedHalfW,
              0.02,
              0,
            ) !== 0;
          if (onRoad) break;
          lastOffRoadS = s;
        }
        if (lastOffRoadS < 0) continue;
        samplePieceChain(pc.pieces, lastOffRoadS, probePose);
        if (carSweepsPose(probePose.x, probePose.z, probePose.angle)) {
          staticSweptOffRoadPose = true;
        }
      }
    }
    expect(staticSweptOffRoadPose).toBe(true);

    const sim = createLifeSimulation(tWorld, seed, {
      motorbikeToCarRatio: 0.2,
      pedestriansPer100m: 20,
      signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
    });
    const settings: LifeSettings = {
      tier: "high",
      density: 1,
      hour: 12,
      weather: "sunny",
      speed: 1,
    };
    sim.update(1 / 30, settings);
    const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
    const pedBoxOnRoad = (a: LifeAgent) =>
      sampleRoadCarriagewayAxesForBox(rsa, a.x, a.z, a.rotation, pedHalfL, pedHalfW, 0.02, 0) !== 0;

    const vendor = sim.agents.find((a) => a.active && a.kind === "vendor");
    expect(vendor).toBeDefined();
    const parkVendor = () => {
      if (vendor) {
        vendor.x = 75;
        vendor.z = 75;
      }
    };
    parkVendor();

    let watchedPedId = -1;
    let watchedApproachEdge = -1;
    let watchedExit: (typeof sim.graph.edges)[number] | undefined;
    let blockX = 0;
    let blockZ = 0;
    let blockRot = 0;
    let observedHeldOffRoad = false;
    let sweepingTurnMatchesHeldBody = false;
    type CarLane = (typeof carKr.lanes)[number];
    let conflictingCar:
      { car: LifeAgent; approach: CarLane; target: number; transitions: number } | undefined;
    let yieldedOnGreen = false;
    let chosenExit: CarLane | undefined;
    let clearedConflict = false;
    let completedDelayedCrossing = false;
    let vehicleTurnsCompleted = 0;
    let visualOverlaps = 0;
    const byX: LifeAgent[] = [];
    const maxHalfExtent = Math.max(
      ...Object.values(LIFE_DIMENSIONS).map((d) => d.halfLength + d.halfWidth),
    );
    let maxStationaryFrames = 0;
    const pendingTurns = new Map<number, { target: number; transitions: number }>();
    const stationary = new Map<number, { x: number; z: number; streak: number }>();

    const conflictingApproach = (car: LifeAgent, ped: LifeAgent): CarLane | undefined => {
      if (!car.active || car.kind !== "car" || car.junction !== -1 || car.speed !== 0)
        return undefined;
      const lane = carKr.lanes[car.edge * 2 + (car.direction < 0 ? 1 : 0)]!;
      if (lane.toNode !== centerNode) return undefined;
      const progress = car.direction > 0 ? car.distance : g.edges[car.edge]!.length - car.distance;
      const gap = lane.stopLineS - progress - LIFE_DIMENSIONS.car.halfLength;
      return Math.abs(gap - 0.25) < 0.05 && carSweepsPose(ped.x, ped.z, ped.rotation, car)
        ? lane
        : undefined;
    };

    for (let frame = 0; frame < 2400; frame += 1) {
      const stepPhase = resolveTrafficSignalPhase(sim.clock);
      const request = conflictingCar;
      const blocker = sim.agents[watchedPedId];
      const waitBefore = request?.car.waitTicks ?? 0;
      const distanceBefore = request?.car.distance;
      const blockedOnGreen =
        !yieldedOnGreen &&
        request !== undefined &&
        stepPhase.ns === "green" &&
        request.car.plannedTargetEdge === request.target &&
        (request.car.committedJunction ?? -1) < 0 &&
        blocker?.active === true &&
        blocker.kind === "pedestrian" &&
        blocker.junction === centerNode &&
        blocker.edge === watchedApproachEdge &&
        blocker.committedConnectorCrosswalk === true &&
        conflictingApproach(request.car, blocker) === request.approach;
      sim.update(1 / 30, settings);
      const phase = resolveTrafficSignalPhase(sim.clock);
      if (watchedPedId < 0) {
        const cand =
          phase.ns === "green"
            ? sim.agents.find(
                (a) =>
                  a.active &&
                  a.kind === "pedestrian" &&
                  a.junction === centerNode &&
                  a.committedConnectorCrosswalk &&
                  mainEdgeIds.has(a.edge) &&
                  mainEdgeIds.has(a.plannedTargetEdge ?? -1) &&
                  !pedBoxOnRoad(a) &&
                  carSweepsPose(a.x, a.z, a.rotation),
              )
            : undefined;
        if (cand) {
          expect(vendor?.active).toBe(true);
          watchedPedId = cand.id;
          watchedApproachEdge = cand.edge;
          watchedExit = sim.graph.edges.find((edge) => edge.id === cand.plannedTargetEdge);
          blockX = cand.x + Math.cos(cand.rotation) * 0.65;
          blockZ = cand.z + Math.sin(cand.rotation) * 0.65;
          blockRot = cand.rotation;
          if (vendor) {
            vendor.x = blockX;
            vendor.z = blockZ;
            vendor.rotation = blockRot;
          }
        }
      } else if (!watchedExit) {
        parkVendor();
      } else {
        const ped = sim.agents.find(
          (a) => a.id === watchedPedId && a.active && a.kind === "pedestrian",
        );
        const onRoad = ped ? pedBoxOnRoad(ped) : false;
        if (
          phase.ns === "green" &&
          !observedHeldOffRoad &&
          vendor &&
          ped?.junction === centerNode &&
          !onRoad
        ) {
          vendor.x = blockX;
          vendor.z = blockZ;
          vendor.rotation = blockRot;
        } else {
          parkVendor();
        }
        if (!ped) {
          observedHeldOffRoad = false;
          sweepingTurnMatchesHeldBody = false;
          watchedExit = undefined;
        } else if (ped.junction !== centerNode || ped.edge !== watchedApproachEdge) {
          completedDelayedCrossing =
            observedHeldOffRoad &&
            ped.junction === -1 &&
            ped.edge !== watchedApproachEdge &&
            ped.edge === watchedExit.id &&
            ped.direction === (watchedExit.from === centerNode ? 1 : -1);
          watchedExit = undefined;
        } else if (!onRoad && stepPhase.ns !== "green") {
          observedHeldOffRoad = true;
          if (carSweepsPose(ped.x, ped.z, ped.rotation)) {
            sweepingTurnMatchesHeldBody = true;
            if (conflictingRequest && !conflictingCar) {
              for (const car of sim.agents) {
                const approach = conflictingApproach(car, ped);
                if (!approach || car.plannedTargetEdge === undefined) continue;
                conflictingCar = {
                  car,
                  approach,
                  target: car.plannedTargetEdge,
                  transitions: car.transitions,
                };
                break;
              }
            }
          }
        }
      }

      byX.length = 0;
      for (const a of sim.agents) {
        if (conflictingCar && a === conflictingCar.car && !clearedConflict) {
          expect(a.active).toBe(true);
          const { approach, target, transitions } = conflictingCar;
          if (!yieldedOnGreen) {
            expect(a.junction).toBe(-1);
            expect(a.plannedTargetEdge).toBe(target);
            if (
              blockedOnGreen &&
              a.speed === 0 &&
              a.distance === distanceBefore &&
              (a.waitTicks ?? 0) > waitBefore
            ) {
              yieldedOnGreen = true;
            }
          }
          if (a.transitions === transitions) {
            expect(a.edge).toBe(approach.edgeId);
            expect(a.direction).toBe(approach.dir);
            if (a.junction !== -1 || chosenExit) {
              expect(a.junction).toBe(centerNode);
              if (!chosenExit) {
                const link = carKr.transitions[approach.dId]!.find(
                  ({ toDId }) => carKr.lanes[toDId]!.edgeId === a.plannedTargetEdge,
                );
                if (!link) throw new Error("Missing directed exit for the yielding car");
                chosenExit = carKr.lanes[link.toDId]!;
                expect(chosenExit.fromNode).toBe(centerNode);
              }
              expect(a.plannedTargetEdge).toBe(chosenExit.edgeId);
            }
          } else {
            expect(a.transitions).toBe(transitions + 1);
            expect(a.junction).toBe(-1);
            expect(a.edge).toBe(chosenExit?.edgeId);
            expect(a.direction).toBe(chosenExit?.dir);
            clearedConflict = true;
          }
        }
        if (!a.active) {
          pendingTurns.delete(a.id);
          stationary.delete(a.id);
          continue;
        }
        if (a.kind !== "vendor") {
          byX.push(a);
          const last = stationary.get(a.id);
          if (last && Math.hypot(a.x - last.x, a.z - last.z) < 0.01) {
            last.streak += 1;
            if (last.streak > maxStationaryFrames) maxStationaryFrames = last.streak;
          } else {
            stationary.set(a.id, { x: a.x, z: a.z, streak: 0 });
          }
        }
        if (vehicles.has(a.kind)) {
          const turn = pendingTurns.get(a.id);
          const target = a.plannedTargetEdge ?? -1;
          if (a.junction === centerNode && mainEdgeIds.has(a.edge) && sideEdgeIds.has(target)) {
            if (!turn || turn.target !== target || turn.transitions !== a.transitions) {
              pendingTurns.set(a.id, { target, transitions: a.transitions });
            }
          } else if (turn) {
            if (
              a.junction === -1 &&
              a.edge === turn.target &&
              a.transitions === turn.transitions + 1
            ) {
              vehicleTurnsCompleted++;
            }
            pendingTurns.delete(a.id);
          }
        }
      }

      byX.sort((a, b) => a.x - b.x);
      for (let i = 0; i < byX.length; i += 1) {
        const a = byX[i]!;
        const da = LIFE_DIMENSIONS[a.kind];
        const farthest = a.x + 2 * (da.halfLength + da.halfWidth + maxHalfExtent + 0.01);
        for (let j = i + 1; j < byX.length; j += 1) {
          const b = byX[j]!;
          if (b.x > farthest) break;
          const db = LIFE_DIMENSIONS[b.kind];
          const reach = 2 * (da.halfLength + da.halfWidth + db.halfLength + db.halfWidth + 0.01);
          if (Math.abs(a.x - b.x) > reach || Math.abs(a.z - b.z) > reach) continue;
          if (
            !orientedBoxesSeparated(
              a.x,
              a.z,
              a.rotation,
              da.halfLength,
              da.halfWidth,
              b.x,
              b.z,
              b.rotation,
              db.halfLength,
              db.halfWidth,
              0.01,
            )
          ) {
            visualOverlaps += 1;
          }
        }
      }
    }

    expect(observedHeldOffRoad).toBe(true);
    expect(sweepingTurnMatchesHeldBody).toBe(true);
    expect(completedDelayedCrossing).toBe(true);
    expect(vehicleTurnsCompleted).toBeGreaterThan(0);
    if (conflictingRequest) {
      expect(conflictingCar).toBeDefined();
      expect(yieldedOnGreen).toBe(true);
      expect(clearedConflict).toBe(true);
    }
    expect(visualOverlaps).toBe(0);
    expect(maxStationaryFrames).toBeLessThan(900);
    sim.dispose();
  },
);

it("rejects unsupported explicit bridge corner vehicle connectors while allowing supported inferred bridge turns", () => {
  const mkCornerRoads = (
    structure: "bridge" | undefined,
    sidewalkWidths?: [number, number],
  ): RoadSegment[] => [
    {
      ...road(
        "bridge-w",
        [
          [-24, 0],
          [0, 0],
        ],
        8,
      ),
      roadClass: "residential",
      direction: "both",
      elevationLayer: 1,
      ...(structure ? { structure } : {}),
      ...(sidewalkWidths ? { sidewalkWidths } : {}),
    },
    {
      ...road(
        "bridge-s",
        [
          [0, 0],
          [0, 24],
        ],
        8,
      ),
      roadClass: "residential",
      direction: "both",
      elevationLayer: 1,
      ...(structure ? { structure } : {}),
      ...(sidewalkWidths ? { sidewalkWidths } : {}),
    },
  ];

  const pose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  for (const sidewalkWidths of [undefined, [2, 2] as [number, number]]) {
    const explicitWorld = world(mkCornerRoads("bridge", sidewalkWidths));
    const graph = buildLifeGraph(explicitWorld);
    // Query vehicle routing before pedestrian routing so lazy road surface indexing is exercised directly.
    const net = buildRoutingNetwork(graph, () => true, null, explicitWorld);
    const surfaceIndex = createRoadSurfaceIndex(explicitWorld);
    const deckY = roadSurfaceRenderElevation(explicitWorld.roads[0]!);
    for (const kind of ["car", "motorbike", "bus", "bicycle"] as const) {
      const kr = net.forKind(kind);
      const halfWidth = Math.max(0, LIFE_DIMENSIONS[kind].halfWidth - 1e-3);
      let outerCornerCount = 0;
      for (let d = 0; d < net.dCount; d++) {
        for (const link of kr.transitions[d] ?? []) {
          const conn = net.connectors[link.connectorId]!;
          const fromId = graph.edges[conn.fromEdgeId]!.roadId;
          const toId = graph.edges[conn.toEdgeId]!.roadId;
          if (fromId === "bridge-s" && toId === "bridge-w") {
            outerCornerCount += 1;
          }
          const steps = Math.max(8, Math.ceil(conn.length / 0.15));
          for (let i = 0; i <= steps; i += 1) {
            samplePieceChain(conn.pieces, (conn.length * i) / steps, pose);
            for (const side of [-1, 0, 1] as const) {
              const px = pose.x - pose.tz * side * halfWidth;
              const pz = pose.z + pose.tx * side * halfWidth;
              expect(
                sampleRoadSurfaceElevation(surfaceIndex, px, pz, deckY, 1, true),
              ).not.toBeNull();
            }
          }
        }
      }
      expect(outerCornerCount).toBe(0);
    }
  }

  const inferredWorld = world(mkCornerRoads(undefined));
  const inferredGraph = buildLifeGraph(inferredWorld);
  const inferredNet = buildRoutingNetwork(inferredGraph, () => true, null, inferredWorld);
  const inferredSurface = createRoadSurfaceIndex(inferredWorld);
  const inferredDeckY = roadSurfaceRenderElevation(inferredWorld.roads[0]!);
  for (const kind of ["car", "motorbike"] as const) {
    const kr = inferredNet.forKind(kind);
    const halfWidth = Math.max(0, LIFE_DIMENSIONS[kind].halfWidth - 1e-3);
    let outerCornerCount = 0;
    for (let d = 0; d < inferredNet.dCount; d++) {
      for (const link of kr.transitions[d] ?? []) {
        const conn = inferredNet.connectors[link.connectorId]!;
        const fromId = inferredGraph.edges[conn.fromEdgeId]!.roadId;
        const toId = inferredGraph.edges[conn.toEdgeId]!.roadId;
        if (fromId === "bridge-s" && toId === "bridge-w") {
          outerCornerCount += 1;
        }
        const steps = Math.max(8, Math.ceil(conn.length / 0.15));
        for (let i = 0; i <= steps; i += 1) {
          samplePieceChain(conn.pieces, (conn.length * i) / steps, pose);
          for (const side of [-1, 0, 1] as const) {
            const px = pose.x - pose.tz * side * halfWidth;
            const pz = pose.z + pose.tx * side * halfWidth;
            expect(
              sampleRoadSurfaceElevation(inferredSurface, px, pz, inferredDeckY, 1, true),
            ).not.toBeNull();
          }
        }
      }
    }
    expect(outerCornerCount).toBeGreaterThan(0);
  }
});

it("holds vehicles on every carriageway axis occupied by a live walker box even beyond planned cw.mask", () => {
  const armSpan = 30;
  const mkPrimary = (id: string, pts: [number, number][]): RoadSegment => ({
    ...road(id, pts, 8),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    sidewalkWidths: [1.5, 1.5],
  });
  const xWorld = world([
    mkPrimary("w-arm", [
      [-armSpan, 0],
      [0, 0],
    ]),
    mkPrimary("e-arm", [
      [0, 0],
      [armSpan, 0],
    ]),
    mkPrimary("n-arm", [
      [0, -armSpan],
      [0, 0],
    ]),
    mkPrimary("s-arm", [
      [0, 0],
      [0, armSpan],
    ]),
  ]);

  const signalCfg = { centerX: 0, centerZ: 0, innerRadius: 14 };
  const rsa = createRoadSurfaceIndex(xWorld);
  const setupSim = createLifeSimulation(xWorld, 37, {
    motorbikeToCarRatio: 0.4,
    pedestriansPer100m: 35,
    signalIntersection: signalCfg,
  });
  const net = buildRoutingNetwork(setupSim.graph, () => true, null, xWorld);
  setupSim.dispose();

  const resolveSignalAxis = (rid: string) => (rid.startsWith("n") || rid.startsWith("s") ? 1 : 2);
  const pedBoxMask = (a: LifeAgent) =>
    sampleRoadCarriagewayAxesForBox(
      rsa,
      a.x,
      a.z,
      a.rotation,
      LIFE_DIMENSIONS.pedestrian.halfLength,
      LIFE_DIMENSIONS.pedestrian.halfWidth,
      0.02,
      0,
      resolveSignalAxis,
    );
  const settings: LifeSettings = {
    tier: "high",
    density: 1,
    hour: 12,
    weather: "sunny",
    speed: 1,
  };

  const runAxisClipScenario = (plannedMaskZero: boolean) => {
    const sim = createLifeSimulation(xWorld, 37, {
      motorbikeToCarRatio: 0.4,
      pedestriansPer100m: 35,
      signalIntersection: signalCfg,
    });
    const wArmEdge = sim.graph.edges.find((e) => e.roadId === "w-arm")!.id;
    const eArmEdge = sim.graph.edges.find((e) => e.roadId === "e-arm")!.id;
    const nArmEdge = sim.graph.edges.find((e) => e.roadId === "n-arm")!.id;
    const sArmEdge = sim.graph.edges.find((e) => e.roadId === "s-arm")!.id;
    const stopCoord = (kind: LifeKind, edgeId: number, dir: 1 | -1) => {
      const kr = net.forKind(kind);
      const dId = edgeId * 2 + (dir < 0 ? 1 : 0);
      const stopS = Math.max(
        0.1,
        Math.min(kr.lanes[dId]!.stopLineS, kr.transitions[dId]![0]!.fromS) -
          LIFE_DIMENSIONS[kind].halfLength -
          0.25,
      );
      return dir > 0 ? -armSpan + stopS : armSpan - stopS;
    };

    let verifiedHold = false;
    let verifiedRelease = false;
    for (let frame = 0; frame < 4000 && !verifiedHold; frame += 1) {
      sim.update(1 / 30, settings);
      const phase = resolveTrafficSignalPhase(sim.clock);
      const tInHalf = ((sim.clock % 12) + 12) % 12;
      if (tInHalf >= 5.0) continue;
      const greenAxis = phase.ew === "green" ? 2 : phase.ns === "green" ? 1 : 0;
      if (greenAxis === 0) continue;

      const clipPed = plannedMaskZero
        ? sim.agents.find(
            (a) =>
              a.active &&
              a.kind === "pedestrian" &&
              a.junction >= 0 &&
              !a.committedConnectorCrosswalk,
          )
        : sim.agents.find((a) => {
            if (
              !a.active ||
              a.kind !== "pedestrian" ||
              a.junction < 0 ||
              !a.committedConnectorCrosswalk
            ) {
              return false;
            }
            const isParallelCross =
              greenAxis === 2
                ? (a.edge === wArmEdge && a.plannedTargetEdge === eArmEdge) ||
                  (a.edge === eArmEdge && a.plannedTargetEdge === wArmEdge)
                : (a.edge === nArmEdge && a.plannedTargetEdge === sArmEdge) ||
                  (a.edge === sArmEdge && a.plannedTargetEdge === nArmEdge);
            return isParallelCross && (pedBoxMask(a) & greenAxis) === 0;
          });
      if (!clipPed) continue;

      const maxD = plannedMaskZero ? 3.5 : 6.5;
      const greenVeh = sim.agents.find((a) => {
        if (!a.active || a.ending || !vehicles.has(a.kind) || a.junction !== -1 || a.speed < 2.0) {
          return false;
        }
        if (greenAxis === 2) {
          if (a.edge === wArmEdge && Math.cos(a.rotation) > 0.8) {
            const s = stopCoord(a.kind, wArmEdge, 1);
            return a.x <= s + 0.15 && a.x >= s - maxD;
          }
          if (a.edge === eArmEdge && Math.cos(a.rotation) < -0.8) {
            const s = stopCoord(a.kind, eArmEdge, -1);
            return a.x >= s - 0.15 && a.x <= s + maxD;
          }
        } else {
          if (a.edge === nArmEdge && Math.sin(a.rotation) > 0.8) {
            const s = stopCoord(a.kind, nArmEdge, 1);
            return a.z <= s + 0.15 && a.z >= s - maxD;
          }
          if (a.edge === sArmEdge && Math.sin(a.rotation) < -0.8) {
            const s = stopCoord(a.kind, sArmEdge, -1);
            return a.z >= s - 0.15 && a.z <= s + maxD;
          }
        }
        return false;
      });
      if (!greenVeh) continue;

      const vehStartEdge = greenVeh.edge;
      const posDir: 1 | -1 = (
        greenAxis === 2 ? vehStartEdge === wArmEdge : vehStartEdge === nArmEdge
      )
        ? 1
        : -1;
      const stopC = stopCoord(greenVeh.kind, vehStartEdge, posDir);
      const coordOf = (a: LifeAgent) => (greenAxis === 2 ? a.x : a.z);
      const clipX =
        greenAxis === 2 ? (plannedMaskZero ? -4.2 : -3.7) : plannedMaskZero ? -3.9 : -4.0;
      const clipZ = greenAxis === 2 ? (plannedMaskZero ? 3.9 : 4.0) : plannedMaskZero ? 4.2 : 3.7;
      let heldTicks = 0;
      let minSpeed = Infinity;
      let maxOvershoot = -Infinity;
      let enteredJ = false;
      for (let k = 0; k < 90 && clipPed.junction >= 0; k += 1) {
        clipPed.x = clipX;
        clipPed.z = clipZ;
        clipPed.rotation = 0.78;
        if (k === 0) expect(pedBoxMask(clipPed) & greenAxis).toBe(greenAxis);
        sim.update(1 / 30, settings);
        if (clipPed.junction >= 0) {
          heldTicks += 1;
          const overshoot = (coordOf(greenVeh) - stopC) * posDir;
          if (overshoot > maxOvershoot) maxOvershoot = overshoot;
          if (greenVeh.speed < minSpeed) minSpeed = greenVeh.speed;
          if (greenVeh.junction >= 0) enteredJ = true;
        }
      }
      const stillGreen =
        greenAxis === 2
          ? resolveTrafficSignalPhase(sim.clock).ew === "green"
          : resolveTrafficSignalPhase(sim.clock).ns === "green";
      expect(heldTicks).toBeGreaterThanOrEqual(15);
      expect(minSpeed).toBeLessThanOrEqual(0.25);
      expect(maxOvershoot).toBeLessThanOrEqual(0.15);
      expect(enteredJ).toBe(false);
      expect(stillGreen).toBe(true);
      verifiedHold = true;

      if (!plannedMaskZero) {
        clipPed.x = greenAxis === 2 ? 0 : 5.22;
        clipPed.z = greenAxis === 2 ? 5.22 : 0;
        clipPed.rotation = greenAxis === 2 ? 0 : Math.PI / 2;
        expect(pedBoxMask(clipPed) & greenAxis).toBe(0);
      }
      for (let k = 0; k < 150; k += 1) {
        sim.update(1 / 30, settings);
        if (
          (coordOf(greenVeh) - stopC) * posDir > 0.5 ||
          greenVeh.junction >= 0 ||
          greenVeh.edge !== vehStartEdge
        ) {
          verifiedRelease = true;
          break;
        }
      }
    }

    sim.dispose();
    expect(verifiedHold).toBe(true);
    expect(verifiedRelease).toBe(true);
  };

  runAxisClipScenario(false);
  runAxisClipScenario(true);
});

it("revokes a pre-entry vehicle reservation if blocked before MODE_CONN when signal turns red while letting vehicles already in MODE_CONN clear", () => {
  const armSpan = 30;
  const mkPrimary = (id: string, pts: [number, number][]): RoadSegment => ({
    ...road(id, pts, 8),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    sidewalkWidths: [1.5, 1.5],
  });
  const xWorld = world([
    mkPrimary("w-arm", [
      [-armSpan, 0],
      [0, 0],
    ]),
    mkPrimary("e-arm", [
      [0, 0],
      [armSpan, 0],
    ]),
    mkPrimary("n-arm", [
      [0, -armSpan],
      [0, 0],
    ]),
    mkPrimary("s-arm", [
      [0, 0],
      [0, armSpan],
    ]),
  ]);
  const sim = createLifeSimulation(xWorld, 37, {
    motorbikeToCarRatio: 0.4,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const wEdge = sim.graph.edges.find((e) => e.roadId === "w-arm")!.id;
  const eEdge = sim.graph.edges.find((e) => e.roadId === "e-arm")!.id;
  const axisOf = (edge: number) => (edge === wEdge || edge === eEdge ? "ew" : "ns");
  const settings: LifeSettings = {
    tier: "high",
    density: 1,
    hour: 12,
    weather: "sunny",
    speed: 1,
  };

  let verifiedPreEntryRevocation = false;
  for (let frame = 0; frame < 2000 && !verifiedPreEntryRevocation; frame += 1) {
    sim.update(1 / 30, settings);
    const phase = resolveTrafficSignalPhase(sim.clock);
    const tInHalf = ((sim.clock % 12) + 12) % 12;
    if (tInHalf < 6.5 || tInHalf >= 10.0) continue;
    const cand = sim.agents.find(
      (a) =>
        a.active &&
        vehicles.has(a.kind) &&
        a.junction === -1 &&
        a.committedJunction === centerNode &&
        (axisOf(a.edge) === "ew" ? phase.ew : phase.ns) !== "red",
    );
    const blocker =
      cand &&
      sim.agents.find(
        (a) =>
          a.active &&
          a.id !== cand.id &&
          a.junction === -1 &&
          vehicles.has(a.kind) &&
          a.edge !== cand.edge,
      );
    if (!cand || !blocker) continue;

    const bx0 = blocker.x;
    const bz0 = blocker.z;
    const by0 = blocker.y;
    const br0 = blocker.rotation;
    const vehAx = axisOf(cand.edge);
    const aspectForCand = () => {
      const ph = resolveTrafficSignalPhase(sim.clock);
      return vehAx === "ew" ? ph.ew : ph.ns;
    };
    let holdRedTicks = 0;
    let sawRevokedOnRed = false;
    let redTicksAfterUnblock = 0;
    let redEntries = 0;
    let enteredLaterOnGreen = false;
    for (let k = 0; k < 800; k += 1) {
      if (aspectForCand() !== "red" || holdRedTicks < 3) {
        if (aspectForCand() === "red") holdRedTicks += 1;
        const aheadDist =
          LIFE_DIMENSIONS[cand.kind].halfLength + LIFE_DIMENSIONS[blocker.kind].halfLength + 0.5;
        blocker.x = cand.x + Math.cos(cand.rotation) * aheadDist;
        blocker.z = cand.z + Math.sin(cand.rotation) * aheadDist;
        blocker.rotation = cand.rotation;
        blocker.y = cand.y;
        blocker.speed = 0;
      } else if (holdRedTicks === 3) {
        holdRedTicks += 1;
        blocker.x = bx0;
        blocker.z = bz0;
        blocker.y = by0;
        blocker.rotation = br0;
      }
      sim.update(1 / 30, settings);
      const asp = aspectForCand();
      if (asp === "red" && holdRedTicks >= 4) {
        redTicksAfterUnblock += 1;
        if (cand.committedJunction === -1) sawRevokedOnRed = true;
        if (cand.junction === centerNode) redEntries += 1;
      }
      if (asp === "green" && cand.junction === centerNode && sawRevokedOnRed) {
        enteredLaterOnGreen = true;
        break;
      }
    }
    expect(sawRevokedOnRed).toBe(true);
    expect(redTicksAfterUnblock).toBeGreaterThanOrEqual(30);
    expect(redEntries).toBe(0);
    expect(enteredLaterOnGreen).toBe(true);
    verifiedPreEntryRevocation = true;
  }
  sim.dispose();

  const clearSim = createLifeSimulation(xWorld, 37, {
    motorbikeToCarRatio: 0.4,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const clearCenter = clearSim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const cwEdge = clearSim.graph.edges.find((e) => e.roadId === "w-arm")!.id;
  const ceEdge = clearSim.graph.edges.find((e) => e.roadId === "e-arm")!.id;
  const clearAxisOf = (edge: number) => (edge === cwEdge || edge === ceEdge ? "ew" : "ns");
  let clearedConnDuringRed = false;
  const inConnDuringRed = new Map<number, "ew" | "ns">();
  for (let frame = 0; frame < 3000 && !clearedConnDuringRed; frame += 1) {
    const prevJunction = new Map<number, number>();
    for (const a of clearSim.agents) {
      if (a.active && vehicles.has(a.kind)) prevJunction.set(a.id, a.junction);
    }
    clearSim.update(1 / 30, settings);
    const phase = resolveTrafficSignalPhase(clearSim.clock);
    for (const a of clearSim.agents) {
      if (!a.active || !vehicles.has(a.kind)) continue;
      const pj = prevJunction.get(a.id);
      if (pj === undefined) continue;
      const existingAx = inConnDuringRed.get(a.id);
      if (existingAx !== undefined) {
        if (pj === clearCenter && a.junction === -1) {
          const asp = existingAx === "ew" ? phase.ew : phase.ns;
          if (asp === "red") clearedConnDuringRed = true;
          inConnDuringRed.delete(a.id);
        }
        continue;
      }
      if (pj === clearCenter && a.junction === clearCenter) {
        const ax = clearAxisOf(a.edge);
        const asp = ax === "ew" ? phase.ew : phase.ns;
        if (asp === "red") inConnDuringRed.set(a.id, ax);
      }
    }
  }
  clearSim.dispose();
  expect(verifiedPreEntryRevocation).toBe(true);
  expect(clearedConnDuringRed).toBe(true);
});

it("uses actual carriageway surface elevation in walker junction clearance checks on flat crossings", () => {
  const armSpan = 30;
  const mkPrimary = (id: string, pts: [number, number][]): RoadSegment => ({
    ...road(id, pts, 8),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    sidewalkWidths: [1.5, 1.5],
  });
  const xWorld = world([
    mkPrimary("w-arm", [
      [-armSpan, 0],
      [0, 0],
    ]),
    mkPrimary("e-arm", [
      [0, 0],
      [armSpan, 0],
    ]),
    mkPrimary("n-arm", [
      [0, -armSpan],
      [0, 0],
    ]),
    mkPrimary("s-arm", [
      [0, 0],
      [0, armSpan],
    ]),
  ]);
  const sim = createLifeSimulation(xWorld, 37, {
    motorbikeToCarRatio: 0.4,
    pedestriansPer100m: 35,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const wEdge = sim.graph.edges.find((e) => e.roadId === "w-arm")!.id;
  const eEdge = sim.graph.edges.find((e) => e.roadId === "e-arm")!.id;
  const settings: LifeSettings = {
    tier: "high",
    density: 1,
    hour: 12,
    weather: "sunny",
    speed: 1,
  };

  let waitingAtSouthCurb = 0;
  let southBlockedEntries = 0;
  let southAfterClearEntries = 0;
  const prevJunction = new Map<number, number>();
  for (let frame = 0; frame < 1600; frame += 1) {
    const cat = sim.agents.find((a) => a.active && a.kind === "cat");
    expect(cat).toBeDefined();
    if (frame < 800) {
      // Cat height is 0.30 m, so top = 0.16 m overlaps the actual carriageway surface at 0.024 m while clearing an erroneous 0.16 m sidewalk deck.
      cat!.x = 0;
      cat!.z = 5.22;
      cat!.y = -0.14;
      cat!.speed = 0;
    } else if (frame === 800) {
      cat!.x = 20;
      cat!.z = 20;
      cat!.y = 0.024;
    }
    for (const a of sim.agents) prevJunction.set(a.id, a.junction);
    sim.update(1 / 30, settings);
    for (const a of sim.agents) {
      if (!a.active || a.kind !== "pedestrian") continue;
      const isEw =
        (a.edge === wEdge && a.plannedTargetEdge === eEdge) ||
        (a.edge === eEdge && a.plannedTargetEdge === wEdge);
      if (!isEw || a.z <= 4.0) continue;
      if (frame < 800 && a.junction === -1 && (a.waitTicks ?? 0) > 0 && Math.abs(a.x) <= 9.0) {
        waitingAtSouthCurb += 1;
      }
      const pj = prevJunction.get(a.id) ?? -1;
      if (pj === -1 && a.junction >= 0) {
        if (frame < 800) southBlockedEntries += 1;
        else southAfterClearEntries += 1;
      }
    }
  }

  sim.dispose();
  expect(waitingAtSouthCurb).toBeGreaterThan(0);
  expect(southBlockedEntries).toBe(0);
  expect(southAfterClearEntries).toBeGreaterThan(0);
});

it.each([false, true])(
  "retires vehicles with a lost continuation and restores traffic through portals (on connector %s)",
  (onConnector) => {
    const deck = (id: string, start: number, end: number): RoadSegment => ({
      ...road(
        id,
        [
          [start, 0],
          [end, 0],
        ],
        8,
      ),
      direction: "both",
      structure: "surface",
      elevationLayer: 0,
      baseElevation: 10,
    });
    const base = world([deck("r0", -72, -24), deck("r1", -24, 24), deck("r2", 24, 72)]);
    const footprint: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [42, -5],
          [54, -5],
          [54, 5],
          [42, 5],
          [42, -5],
        ],
      ],
    };
    const scene: WorldData = {
      ...base,
      manifest: { ...base.manifest, isSynthetic: false },
      buildings: [
        {
          localId: "b0",
          geometry: footprint,
          footprintKind: "footprint",
          wallHeight: 0,
          roofType: "unknown",
          provenance: { source: "osm", quality: "source_only" },
          attributes: { wallHeight: { source: "osm", quality: "unknown" } },
        },
      ],
    };
    const massingPlan: MassingPlan = {
      seed: 1,
      skippedSourceBuildingIds: [],
      items: [
        {
          localId: "m0",
          sourceBuildingId: "b0",
          footprint,
          position: [48, 0],
          levels: 2,
          wallHeight: 6,
          roofType: "flat",
          origin: "estimated_procedural",
        },
      ],
    };
    const sim = createLifeSimulation(scene, 9, {
      motorbikeToCarRatio: 20,
      pedestriansPer100m: 0,
      massingPlan,
    });
    try {
      const open = buildRoutingNetwork(
        sim.graph,
        createWorldSafePose(scene, massingPlan),
        null,
        scene,
      ).forKind("motorbike");
      const blocked = buildRoutingNetwork(
        sim.graph,
        createWorldSafePose(scene),
        null,
        scene,
        undefined,
        undefined,
        false,
      ).forKind("motorbike");
      expect(open.transitions[2]).toHaveLength(1);
      expect(blocked.lanes[2]!.isPerimeterExit).toBe(false);
      expect(blocked.suitableDir[2]).toBe(1);
      expect(blocked.transitions[2]).toHaveLength(0);
      expect(blocked.entryDIds).toHaveLength(0);

      const bike = sim.agents.find(
        (a) => a.active && a.kind === "motorbike" && a.edge === 0 && a.direction === 1,
      );
      if (!bike) throw new Error("Expected an incoming vehicle");
      const running = { speed: 1, density: 1, hour: 8 } as const;
      for (let tick = 0; tick < 360; tick++) {
        if (onConnector ? bike.junction >= 0 : bike.edge === 1) break;
        sim.update(1 / 30, running);
      }
      expect(bike.active).toBe(true);
      expect(bike.edge).toBe(onConnector ? 0 : 1);
      expect(bike.junction >= 0).toBe(onConnector);
      expect(bike.plannedTargetEdge).toBe(onConnector ? 1 : 2);

      const hidden = { ...running, hideEstimatedSidewalks: true };
      sim.update(0, { ...hidden, speed: 0 });
      expect(bike.active).toBe(false);
      expect(bike.fade).toBe(0);
      expect(bike.committedJunction).toBe(-1);
      expect(bike.plannedTargetEdge).toBe(-1);
      for (let tick = 0; tick < 900; tick++) sim.update(1 / 30, hidden);
      expect(sim.agents.filter((a) => a.active && vehicles.has(a.kind))).toHaveLength(0);

      sim.update(1 / 30, running);
      expect(bike.active).toBe(true);
      expect(Math.abs(bike.x)).toBeGreaterThan(65);
      let crossed = false;
      for (let tick = 0; tick < 720 && !crossed; tick++) {
        sim.update(1 / 30, running);
        crossed = sim.agents.some(
          (a) =>
            a.active &&
            a.kind === "motorbike" &&
            a.edge === 2 &&
            a.direction === 1 &&
            a.transitions >= 2,
        );
      }
      expect(crossed).toBe(true);
    } finally {
      sim.dispose();
    }
  },
);

it("blocks elevated poses above bare inferred buildings with no supporting height evidence", () => {
  const poly = (x0: number, x1: number, z0: number, z1: number): PolygonGeometry => ({
    type: "Polygon",
    coordinates: [
      [
        [x0, z0],
        [x1, z0],
        [x1, z1],
        [x0, z1],
        [x0, z0],
      ],
    ],
  });
  const realWorld: WorldData = {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "bare-inferred-clearance",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: ["test"],
      coverage: { quality: "source_only", sourceCount: 1 },
    },
    roads: [],
    lots: [],
    buildings: [
      {
        localId: "bare-inferred",
        geometry: poly(-15, -5, -5, 5),
        footprintKind: "footprint",
        wallHeight: 7.2,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "inferred" } },
      },
      {
        localId: "levels-supported",
        geometry: poly(5, 15, -5, 5),
        footprintKind: "footprint",
        wallHeight: 7.2,
        levels: 2,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "inferred" } },
      },
    ],
  };

  const safePose = createWorldSafePose(realWorld);
  expect(safePose(-10, 0, 0, "car", 10)).toBe(false);
  expect(safePose(10, 0, 0, "car", 10)).toBe(true);
});

it("holds retiring elevated walkers on supported sidewalks instead of dropping to ground in exit fade", () => {
  const elevRoad = (id: string, pts: [number, number][], width = 8): RoadSegment => ({
    ...road(id, pts, width),
    roadClass: "residential",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    baseElevation: 5.0,
    sidewalkWidths: [1.5, 1.5],
  });
  const mkSideClipper = (localId: string, z0: number, z1: number): Building => ({
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [55.2, z0],
          [57.5, z0],
          [57.5, z1],
          [55.2, z1],
          [55.2, z0],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 4.8,
    wallHeight: 4.0,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  });
  const exitClipWorld: WorldData = {
    ...world([
      elevRoad("w-arm", [
        [-62, 0],
        [0, 0],
      ]),
      elevRoad("e-arm", [
        [0, 0],
        [62, 0],
      ]),
      elevRoad("n-arm", [
        [0, -62],
        [0, 0],
      ]),
      elevRoad("s-arm", [
        [0, 0],
        [0, 62],
      ]),
      elevRoad(
        "outer-n",
        [
          [62, -30],
          [62, 0],
        ],
        10,
      ),
      elevRoad(
        "outer-s",
        [
          [62, 0],
          [62, 30],
        ],
        10,
      ),
      elevRoad(
        "outer-e",
        [
          [62, 0],
          [92, 0],
        ],
        10,
      ),
    ]),
    buildings: [mkSideClipper("clip-pos", 5.25, 7.0), mkSideClipper("clip-neg", -7.0, -5.25)],
  };

  const sim = createLifeSimulation(exitClipWorld, 37, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 30,
    coreFocusRadius: 30,
  });
  let sawEastExitFade = 0;
  let walkerDroppedToGround = 0;

  for (let step = 0; step < 3000; step += 1) {
    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    for (const a of sim.agents) {
      if (!a.active || a.kind !== "pedestrian") continue;
      if (a.y < 4.5) walkerDroppedToGround += 1;
      if (a.ending && a.x >= 50) sawEastExitFade += 1;
    }
  }

  expect(sawEastExitFade).toBeGreaterThan(0);
  expect(walkerDroppedToGround).toBe(0);
  sim.dispose();
}, 20_000);

it("keeps signalized crosswalk protection active after connector exit until the live walker box clears the carriageway", () => {
  const mkPostExitRoad = (
    id: string,
    pts: [number, number][],
    width: number,
    sidewalkWidths: [number, number] = [3.0, 3.0],
  ): RoadSegment => ({
    ...road(id, pts, width),
    sidewalkWidths,
  });
  const postExitWorld = world([
    mkPostExitRoad(
      "west",
      [
        [-80, 0],
        [0, 0],
      ],
      8,
    ),
    mkPostExitRoad(
      "short-e",
      [
        [0, 0],
        [10, 0],
      ],
      8,
    ),
    mkPostExitRoad(
      "north",
      [
        [0, -80],
        [0, 0],
      ],
      10,
    ),
    mkPostExitRoad(
      "south",
      [
        [0, 0],
        [0, 80],
      ],
      10,
    ),
    mkPostExitRoad(
      "east-n",
      [
        [10, -80],
        [10, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkPostExitRoad(
      "east-s",
      [
        [10, 0],
        [10, 80],
      ],
      6,
      [1.5, 1.5],
    ),
    mkPostExitRoad(
      "east-far",
      [
        [10, 0],
        [80, 0],
      ],
      8,
    ),
  ]);
  const idx = createRoadSurfaceIndex(postExitWorld);
  const sim = createLifeSimulation(postExitWorld, 43, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 20,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const settings: LifeSettings = { tier: "high", density: 1, hour: 12, weather: "sunny", speed: 1 };
  sim.update(1 / 30, settings);
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const shortEastEdge = sim.graph.edges.find((e) => e.roadId === "short-e")!.id;
  const nsEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  const pedHalfL = LIFE_DIMENSIONS.pedestrian.halfLength;
  const pedHalfW = LIFE_DIMENSIONS.pedestrian.halfWidth;
  const pedNsAxisMask = (a: LifeAgent) =>
    sampleRoadCarriagewayAxesForBox(idx, a.x, a.z, a.rotation, pedHalfL, pedHalfW, 0.02, 0) & 1;

  const vendor = sim.agents.find((a) => a.active && a.kind === "vendor");
  expect(vendor).toBeDefined();
  const parkVendor = () => {
    if (vendor) {
      vendor.x = 75;
      vendor.z = 75;
    }
  };
  parkVendor();

  let watchedPedId = -1;
  let releaseFrame = -1;
  let postExitCarriagewayGreenFrames = 0;
  let conflictingVehicleEntriesWhilePostExitOccupied = 0;
  let conflictingVehicleEntriesAfterClear = 0;
  const prevState = new Map<number, { junction: number; edge: number }>();

  for (let frame = 0; frame < 3000; frame += 1) {
    for (const a of sim.agents) {
      if (a.active) prevState.set(a.id, { junction: a.junction, edge: a.edge });
      else prevState.delete(a.id);
    }
    sim.update(1 / 30, settings);
    const phase = resolveTrafficSignalPhase(sim.clock);

    if (watchedPedId < 0) {
      const landed = sim.agents.find((a) => {
        if (!a.active || a.kind !== "pedestrian") return false;
        const p = prevState.get(a.id);
        return (
          p?.junction === centerNode &&
          a.junction === -1 &&
          a.edge === shortEastEdge &&
          pedNsAxisMask(a) !== 0
        );
      });
      if (landed) {
        watchedPedId = landed.id;
        releaseFrame = frame + 420;
        if (vendor) {
          vendor.x = landed.x + Math.cos(landed.rotation) * 0.72;
          vendor.z = landed.z + Math.sin(landed.rotation) * 0.72;
          vendor.rotation = landed.rotation;
        }
      }
      continue;
    }

    const ped = sim.agents.find((a) => a.id === watchedPedId);
    if (!ped || !ped.active || frame >= releaseFrame) {
      parkVendor();
    }
    const postExitOccupied = Boolean(
      ped && ped.active && ped.junction === -1 && pedNsAxisMask(ped) !== 0,
    );
    if (postExitOccupied && phase.ns === "green") {
      postExitCarriagewayGreenFrames += 1;
    }
    for (const a of sim.agents) {
      if (!a.active || !vehicles.has(a.kind) || a.junction !== centerNode) continue;
      const p = prevState.get(a.id);
      if (p?.junction === -1 && nsEdges.has(p.edge)) {
        if (postExitOccupied) conflictingVehicleEntriesWhilePostExitOccupied += 1;
        else if (frame >= releaseFrame && phase.ns === "green") {
          conflictingVehicleEntriesAfterClear += 1;
        }
      }
    }
  }

  expect(watchedPedId).toBeGreaterThanOrEqual(0);
  expect(postExitCarriagewayGreenFrames).toBeGreaterThan(0);
  expect(conflictingVehicleEntriesWhilePostExitOccupied).toBe(0);
  expect(conflictingVehicleEntriesAfterClear).toBeGreaterThan(0);
  sim.dispose();
}, 20_000);

it("holds a pedestrian delayed on a median refuge from entering a second carriageway after WALK expires", () => {
  const mkRefugeRoad = (id: string, pts: [number, number][], width: number): RoadSegment => ({
    ...road(id, pts, width),
    sidewalkWidths: [3.0, 3.0],
  });
  const armLength = 30;
  const refugeWorld = world([
    mkRefugeRoad(
      "west",
      [
        [-armLength, 0],
        [0, 0],
      ],
      6,
    ),
    mkRefugeRoad(
      "east",
      [
        [0, 0],
        [armLength, 0],
      ],
      6,
    ),
    mkRefugeRoad(
      "north-left",
      [
        [-2.4, -armLength],
        [-2.4, -3.5],
        [0, 0],
      ],
      2.4,
    ),
    mkRefugeRoad(
      "north-right",
      [
        [2.4, -armLength],
        [2.4, -3.5],
        [0, 0],
      ],
      2.4,
    ),
    mkRefugeRoad(
      "south-left",
      [
        [0, 0],
        [-2.4, 3.5],
        [-2.4, armLength],
      ],
      2.4,
    ),
    mkRefugeRoad(
      "south-right",
      [
        [0, 0],
        [2.4, 3.5],
        [2.4, armLength],
      ],
      2.4,
    ),
  ]);
  const idx = createRoadSurfaceIndex(refugeWorld);
  const sim = createLifeSimulation(refugeWorld, 53, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 16,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const settings: LifeSettings = { tier: "high", density: 1, hour: 12, weather: "sunny", speed: 1 };
  sim.update(1 / 30, settings);
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 0.5)!.id;
  const ewEdges = new Set(
    sim.graph.edges.filter((e) => e.roadId === "west" || e.roadId === "east").map((e) => e.id),
  );
  const pedHalfL = LIFE_DIMENSIONS.pedestrian.halfLength;
  const pedHalfW = LIFE_DIMENSIONS.pedestrian.halfWidth;
  const resolveRefugeNs = (roadId: string): 1 | 2 =>
    roadId === "west" || roadId === "east" ? 2 : 1;
  const pedNsMask = (a: LifeAgent) =>
    sampleRoadCarriagewayAxesForBox(
      idx,
      a.x,
      a.z,
      a.rotation,
      pedHalfL,
      pedHalfW,
      0.02,
      0,
      resolveRefugeNs,
    ) & 1;

  const vendor = sim.agents.find((a) => a.active && a.kind === "vendor");
  expect(vendor).toBeDefined();
  const parkVendor = () => {
    if (vendor) {
      vendor.x = 40;
      vendor.z = 40;
    }
  };
  parkVendor();

  let watchedPedId = -1;
  let entrySign = 0;
  let reachedRefuge = false;
  let releasedDuringNsGreen = false;
  let heldOnRefugeAfterReleaseFrames = 0;
  let illegalSecondCarriagewayEntries = 0;
  let completedSecondCarriageway = false;
  const touchedFirstCarriageway = new Map<number, number>();

  for (let frame = 0; frame < 4500; frame += 1) {
    sim.update(1 / 30, settings);
    const phase = resolveTrafficSignalPhase(sim.clock);

    if (watchedPedId < 0) {
      for (const a of sim.agents) {
        if (
          !a.active ||
          a.kind !== "pedestrian" ||
          a.junction !== centerNode ||
          !ewEdges.has(a.edge) ||
          a.plannedTargetEdge === undefined ||
          !ewEdges.has(a.plannedTargetEdge)
        ) {
          touchedFirstCarriageway.delete(a.id);
          continue;
        }
        const mask = pedNsMask(a);
        if (!touchedFirstCarriageway.has(a.id) && mask !== 0 && Math.abs(a.x) >= 1.2) {
          touchedFirstCarriageway.set(a.id, a.x < 0 ? -1 : 1);
          continue;
        }
        const sign = touchedFirstCarriageway.get(a.id);
        if (sign !== undefined && mask === 0 && Math.abs(a.x) < 0.7 && Math.abs(a.z) >= 3.5) {
          expect(vendor?.active).toBe(true);
          watchedPedId = a.id;
          entrySign = sign;
          reachedRefuge = true;
          if (vendor) {
            vendor.x = a.x + Math.cos(a.rotation) * 0.72;
            vendor.z = a.z + Math.sin(a.rotation) * 0.72;
            vendor.rotation = a.rotation;
          }
          break;
        }
      }
      continue;
    }

    const ped = sim.agents.find((a) => a.id === watchedPedId);
    if (!ped || !ped.active) break;

    if (!releasedDuringNsGreen) {
      if (phase.ew !== "green" && phase.ns === "green") {
        releasedDuringNsGreen = true;
        parkVendor();
      } else if (vendor) {
        vendor.x = ped.x + Math.cos(ped.rotation) * 0.72;
        vendor.z = ped.z + Math.sin(ped.rotation) * 0.72;
        vendor.rotation = ped.rotation;
      }
      continue;
    }

    const maskNow = pedNsMask(ped);
    if (phase.ew !== "green") {
      if (ped.junction === centerNode && maskNow === 0 && Math.abs(ped.x) < 0.95) {
        heldOnRefugeAfterReleaseFrames += 1;
      }
      if (-entrySign * ped.x >= 0.95 || maskNow !== 0) {
        illegalSecondCarriagewayEntries += 1;
      }
    } else if (-entrySign * ped.x >= 3.9 && maskNow === 0) {
      completedSecondCarriageway = true;
      break;
    }
  }

  expect(watchedPedId).toBeGreaterThanOrEqual(0);
  expect(reachedRefuge).toBe(true);
  expect(releasedDuringNsGreen).toBe(true);
  expect(heldOnRefugeAfterReleaseFrames).toBeGreaterThan(0);
  expect(illegalSecondCarriagewayEntries).toBe(0);
  expect(completedSecondCarriageway).toBe(true);
  sim.dispose();
});

it("resolves per-leg signal axes when a single road bends through a signalized intersection", () => {
  const bentSingleRoadWorld = world([
    {
      ...road(
        "bent-main",
        [
          [-90, -3],
          [-2, -3],
          [0, 0],
          [90, 0],
        ],
        8,
      ),
      sidewalkWidths: [1.5, 1.5],
    },
    {
      ...road(
        "south",
        [
          [0, 0],
          [0, 90],
        ],
        8,
      ),
      sidewalkWidths: [1.5, 1.5],
    },
  ]);
  const bentIdx = createRoadSurfaceIndex(bentSingleRoadWorld);
  const sim = createLifeSimulation(bentSingleRoadWorld, 113, {
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 20,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
  const bentEdges = sim.graph.edges.filter((e) => e.roadId === "bent-main");
  expect(bentEdges).toHaveLength(2);
  const westEdge = bentEdges.find(
    (e) => e.points[0]! < -10 || e.points[e.points.length - 2]! < -10,
  )!;
  const eastEdge = bentEdges.find((e) => e.id !== westEdge.id)!;
  const pedDims = LIFE_DIMENSIONS.pedestrian;
  const resolveBentLegs = (
    roadId: string,
    ax?: number,
    _az?: number,
    bx?: number,
  ): 1 | 2 | null => {
    if (roadId !== "bent-main" || ax === undefined || bx === undefined) return null;
    return Math.min(ax, bx) < -1e-3 ? 1 : 2;
  };

  let westVehiclesPassed = 0;
  let eastVehiclesPassed = 0;
  let wrongGreenVehicles = 0;
  let completedWestCrossings = 0;
  let completedEastCrossings = 0;
  let bentPedConflictingGreen = 0;
  const activeEntry = new Map<number, number>();

  const metrics = probeTrafficRun(
    sim,
    4200,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    70,
    (_frame, prev, preClock) => {
      const prePhase = resolveTrafficSignalPhase(preClock);
      const postPhase = resolveTrafficSignalPhase(sim.clock);
      for (const a of sim.agents) {
        if (!a.active) continue;
        const p = prev.get(a.id);
        if (vehicles.has(a.kind)) {
          if (p && p.junction === -1 && a.junction === centerNode) {
            if (p.edge === westEdge.id) {
              if (prePhase.ns === "green" || prePhase.ns === "yellow") westVehiclesPassed++;
              else wrongGreenVehicles++;
            } else if (p.edge === eastEdge.id) {
              if (prePhase.ew === "green" || prePhase.ew === "yellow") eastVehiclesPassed++;
              else wrongGreenVehicles++;
            }
          }
          continue;
        }
        if (a.kind !== "pedestrian") continue;
        if (a.junction === centerNode) {
          const m = sampleRoadCarriagewayAxesForBox(
            bentIdx,
            a.x,
            a.z,
            a.rotation,
            pedDims.halfLength,
            pedDims.halfWidth,
            0.02,
            0,
            resolveBentLegs,
          );
          if (
            (postPhase.ns === "green" && (m & 1) !== 0) ||
            (postPhase.ew === "green" && (m & 2) !== 0) ||
            (m & 3) === 3
          ) {
            bentPedConflictingGreen++;
          }
        }
        if (p && p.junction === -1 && a.junction === centerNode) {
          activeEntry.set(a.id, p.edge);
        } else if (p && p.junction === centerNode && a.junction === -1) {
          const entryEdge = activeEntry.get(a.id);
          if (entryEdge === westEdge.id) completedWestCrossings++;
          else if (entryEdge === eastEdge.id) completedEastCrossings++;
          activeEntry.delete(a.id);
        }
      }
    },
  );

  expect(westVehiclesPassed).toBeGreaterThan(0);
  expect(eastVehiclesPassed).toBeGreaterThan(0);
  expect(wrongGreenVehicles).toBe(0);
  expect(completedWestCrossings).toBeGreaterThan(0);
  expect(completedEastCrossings).toBeGreaterThan(0);
  expect(bentPedConflictingGreen).toBe(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("samples signalized crosswalk profiles using each walker kind footprint", () => {
  const catCrossWorld = world([
    {
      ...road(
        "west",
        [
          [-60, 0],
          [0, 0],
        ],
        6,
      ),
      sidewalkWidths: [0.4, 0.4],
    },
    {
      ...road(
        "east",
        [
          [0, 0],
          [60, 0],
        ],
        6,
      ),
      sidewalkWidths: [0.4, 0.4],
    },
    {
      ...road(
        "north",
        [
          [0, -60],
          [0, 0],
        ],
        6,
      ),
      sidewalkWidths: [0.4, 0.4],
    },
    {
      ...road(
        "south",
        [
          [0, 0],
          [0, 60],
        ],
        6,
      ),
      sidewalkWidths: [0.4, 0.4],
    },
  ]);
  const catIdx = createRoadSurfaceIndex(catCrossWorld);
  const catDims = LIFE_DIMENSIONS.cat;
  const sim = createLifeSimulation(catCrossWorld, 7, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 0,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;

  let catCornerTurns = 0;
  const catState = new Map<
    number,
    { sawCrosswalk: boolean; touchedCarriageway: boolean; changedEdge: boolean; entryEdge: number }
  >();
  const metrics = probeTrafficRun(
    sim,
    3600,
    { tier: "high", density: 1, hour: 12, speed: 1 },
    60,
    (_f, prev) => {
      for (const a of sim.agents) {
        if (!a.active || a.kind !== "cat") continue;
        const p = prev.get(a.id);
        if (p && p.junction === -1 && a.junction === centerNode) {
          catState.set(a.id, {
            sawCrosswalk: a.committedConnectorCrosswalk === true,
            touchedCarriageway: false,
            changedEdge: false,
            entryEdge: p.edge,
          });
        }
        const st = catState.get(a.id);
        if (!st) continue;
        if (a.committedConnectorCrosswalk) st.sawCrosswalk = true;
        if (a.edge !== st.entryEdge) st.changedEdge = true;
        if (
          sampleRoadCarriagewayAxesForBox(
            catIdx,
            a.x,
            a.z,
            a.rotation,
            catDims.halfLength,
            catDims.halfWidth,
            0.02,
            0,
          ) !== 0
        ) {
          st.touchedCarriageway = true;
        }
        if (p && p.junction === centerNode && a.junction === -1) {
          if (!st.sawCrosswalk && !st.touchedCarriageway && st.changedEdge) {
            catCornerTurns += 1;
          }
          catState.delete(a.id);
        }
      }
    },
  );

  expect(catCornerTurns).toBeGreaterThan(0);
  expect(metrics.visualOverlaps).toBe(0);
  expect(metrics.stalled30s).toBe(0);
  sim.dispose();
}, 20_000);

it("detects rendered sidewalk deck width across short graph edges lying between segment probes", () => {
  const buildShortEdgeCase = (swWidth: number) =>
    world([
      {
        ...road(
          "main",
          [
            [-20, 0],
            [20, 0],
          ],
          6,
        ),
        sidewalkWidths: [swWidth, swWidth],
      },
      road(
        "spur-a",
        [
          [0.15, 0],
          [0.15, -20],
        ],
        3.2,
      ),
      road(
        "spur-b",
        [
          [1.3, 0],
          [1.3, -20],
        ],
        3.2,
      ),
    ]);

  const wideWorld = buildShortEdgeCase(0.6);
  const wideGraph = buildLifeGraph(wideWorld);
  const wideShortEdge = wideGraph.edges.find((e) => e.roadId === "main" && e.length < 1.5)!;
  expect(wideShortEdge).toBeDefined();
  expect(wideShortEdge.length).toBeLessThan(1.5);
  const widePed = buildRoutingNetwork(wideGraph, () => true, null, wideWorld).forKind("pedestrian");
  const wideSouthDId = wideShortEdge.id * 2;
  expect(widePed.suitableDir[wideSouthDId]).toBe(1);
  expect(widePed.lanes[wideSouthDId]!.offset).toBeLessThanOrEqual(
    3.0 + 0.6 - LIFE_DIMENSIONS.pedestrian.halfWidth + 1e-6,
  );

  const narrowWorld = buildShortEdgeCase(0.5);
  const narrowGraph = buildLifeGraph(narrowWorld);
  const narrowShortEdge = narrowGraph.edges.find((e) => e.roadId === "main" && e.length < 1.5)!;
  const narrowPed = buildRoutingNetwork(narrowGraph, () => true, null, narrowWorld).forKind(
    "pedestrian",
  );
  expect(narrowPed.lanes[narrowShortEdge.id * 2]!.offset).toBeCloseTo(3.25, 5);
  expect(narrowPed.suitableDir[narrowShortEdge.id * 2]).toBe(0);
});

it("keeps yielding elevated walkers on supported sidewalks along short lanes with a clipped head", () => {
  const elevRoad = (id: string, pts: [number, number][], width = 6): RoadSegment => ({
    ...road(id, pts, width),
    roadClass: "residential",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    baseElevation: 5.0,
    sidewalkWidths: [1.8, 1.8],
  });
  const headClipper: Building = {
    localId: "head-clipper",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0.5, 4.65],
          [5.4, 4.65],
          [5.4, 6.5],
          [0.5, 6.5],
          [0.5, 4.65],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 4.8,
    wallHeight: 4.0,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  };
  const shortClipWorld: WorldData = {
    ...world([
      elevRoad("w", [
        [-40, 0],
        [0, 0],
      ]),
      elevRoad("n1", [
        [0, -40],
        [0, 0],
      ]),
      elevRoad("s1", [
        [0, 0],
        [0, 40],
      ]),
      elevRoad("short-mid", [
        [0, 0],
        [14, 0],
      ]),
      elevRoad("n2", [
        [14, -40],
        [14, 0],
      ]),
      elevRoad("s2", [
        [14, 0],
        [14, 40],
      ]),
      elevRoad("e", [
        [14, 0],
        [54, 0],
      ]),
    ]),
    buildings: [headClipper],
  };

  const sim = createLifeSimulation(shortClipWorld, 19, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 8,
  });
  const shortEdge = sim.graph.edges.find((e) => e.roadId === "short-mid")!;
  sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
  const vendor = sim.agents.find((a) => a.kind === "vendor");
  let watched = -1;
  let minX = Infinity;
  let minY = Infinity;
  let backTicks = 0;

  for (let f = 0; f < 2400; f++) {
    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    if (watched < 0) {
      const cand = sim.agents.find(
        (a) =>
          a.active &&
          a.kind === "pedestrian" &&
          a.edge === shortEdge.id &&
          a.direction > 0 &&
          a.z > 3.5 &&
          a.x >= 5.5 &&
          a.x <= 7.6,
      );
      if (cand) watched = cand.id;
    }
    if (watched >= 0) {
      const p = sim.agents.find((a) => a.id === watched)!;
      if (!p.active) break;
      if (vendor) {
        vendor.x = p.x + 0.912;
        vendor.z = p.z;
        vendor.y = p.y;
        vendor.rotation = p.rotation;
      }
      if (p.x < minX) {
        if (minX < Infinity) backTicks += 1;
        minX = p.x;
      }
      if (p.y < minY) minY = p.y;
    }
  }

  expect(watched).toBeGreaterThanOrEqual(0);
  expect(backTicks).toBeGreaterThan(0);
  expect(minX).toBeGreaterThanOrEqual(5.2);
  expect(minY).toBeGreaterThanOrEqual(5.0);
  sim.dispose();
}, 20_000);

it("uses pitched roof cross-section at clearance elevation in createWorldSafePose and routing", () => {
  const gableHouse: Building = {
    localId: "gable-10x10",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-5, 0],
          [5, 0],
          [5, 10],
          [-5, 10],
          [-5, 0],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 0,
    wallHeight: 6,
    roofHeight: 4,
    roofType: "gabled",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  };
  const elevRoadAt = (id: string, zCenter: number, halfSpan = 20, width = 4): RoadSegment => ({
    ...road(
      id,
      [
        [-halfSpan, zCenter],
        [halfSpan, zCenter],
      ],
      width,
    ),
    roadClass: "residential",
    direction: "both",
    elevationLayer: 0,
    structure: "surface",
    baseElevation: 8.0,
    sidewalkWidths: [1.5, 1.5],
  });
  const eaveClearWorld: WorldData = {
    ...world([elevRoadAt("eave-pass", -2.0)]),
    buildings: [gableHouse],
  };
  const safeClear = createWorldSafePose(eaveClearWorld);
  // Within the first 1.5 m of the Z=0 eave, a 10x10 m gable (eave 6 m, ridge 10 m) reaches <=7.2 m, below Y=8 m.
  expect(safeClear(0, 1.15, 0, "pedestrian", 8.0)).toBe(true);
  // Near Z=3.5 m, the gable slope reaches 8.8 m and still blocks a Y=8 m path.
  expect(safeClear(0, 3.5, 0, "pedestrian", 8.0)).toBe(false);
  // Inside the solid wall band below the 6 m eave, Z=1.15 m remains blocked.
  expect(safeClear(0, 1.15, 0, "pedestrian", 5.0)).toBe(false);

  const clearGraph = buildLifeGraph(eaveClearWorld);
  const clearPed = buildRoutingNetwork(clearGraph, safeClear, null, eaveClearWorld).forKind(
    "pedestrian",
  );
  const clearEdge = clearGraph.edges.find((e) => e.roadId === "eave-pass")!;
  expect(clearPed.suitableDir[clearEdge.id * 2]).toBe(1);
  expect(clearPed.suitableDir[clearEdge.id * 2 + 1]).toBe(1);

  const slopeBlockWorld: WorldData = {
    ...world([elevRoadAt("slope-block", 1.2)]),
    buildings: [gableHouse],
  };
  const slopeGraph = buildLifeGraph(slopeBlockWorld);
  const slopePed = buildRoutingNetwork(
    slopeGraph,
    createWorldSafePose(slopeBlockWorld),
    null,
    slopeBlockWorld,
  ).forKind("pedestrian");
  const slopeEdge = slopeGraph.edges.find((e) => e.roadId === "slope-block")!;
  expect(slopePed.suitableDir[slopeEdge.id * 2]).toBe(0);
  expect(slopePed.suitableDir[slopeEdge.id * 2 + 1]).toBe(1);

  const ridgeBlockWorld: WorldData = {
    ...world([elevRoadAt("ridge-block", 5.0, 20, 2)]),
    buildings: [gableHouse],
  };
  const ridgeGraph = buildLifeGraph(ridgeBlockWorld);
  const ridgePed = buildRoutingNetwork(
    ridgeGraph,
    createWorldSafePose(ridgeBlockWorld),
    null,
    ridgeBlockWorld,
  ).forKind("pedestrian");
  const ridgeEdge = ridgeGraph.edges.find((e) => e.roadId === "ridge-block")!;
  expect(ridgePed.suitableDir[ridgeEdge.id * 2]).toBe(0);
  expect(ridgePed.suitableDir[ridgeEdge.id * 2 + 1]).toBe(0);
});

it("deduplicates repeated vertices in junction hull signal axes and rejects multi-axis crosswalks in runtime admission", () => {
  for (const phase of [resolveTrafficSignalPhase(0), resolveTrafficSignalPhase(12)]) {
    expect(aspectForCrossedMask(0, phase)).toBeNull();
    expect(aspectForCrossedMask(1, phase)).toBe(phase.ew);
    expect(aspectForCrossedMask(2, phase)).toBe(phase.ns);
    for (const mixedOrMulti of [3, 4, 5, 6, 7]) {
      expect(aspectForCrossedMask(mixedOrMulti, phase)).toBeNull();
    }
  }

  const mkPrimary = (id: string, pts: [number, number][]): RoadSegment => ({
    ...road(id, pts, 6),
    roadClass: "primary",
  });
  const mkAlley = (id: string, pts: [number, number][]): RoadSegment => ({
    ...road(id, pts, 1.2),
    roadClass: "alley",
    sidewalkWidths: [0, 0],
  });
  const baseRoads = (dupVertex: boolean, includeEwSpur: boolean): RoadSegment[] => [
    mkPrimary("ew-west", [
      [-60, 0],
      [0, 0],
    ]),
    mkPrimary("ew-east", [
      [0, 0],
      [60, 0],
    ]),
    mkPrimary("ns-north", [
      [0, 0],
      [0, -60],
    ]),
    mkPrimary("ns-south", [
      [0, 0],
      [0, 60],
    ]),
    mkAlley(
      "spur-dup",
      dupVertex
        ? [
            [3.8, 4.05],
            [3.8, 4.05],
            [3.8, 25],
          ]
        : [
            [3.8, 4.05],
            [3.8, 25],
          ],
    ),
    mkAlley("spur-sw", [
      [3.8, 4.05],
      [1.0, 12],
    ]),
    mkAlley("spur-se", [
      [3.8, 4.05],
      [6.6, 12],
    ]),
    ...(includeEwSpur
      ? [
          mkAlley("spur-ew", [
            [3.8, 4.05],
            [14, 7.5],
          ]),
        ]
      : []),
  ];

  const resolveSignalAxis = (
    roadId: string,
    ax?: number,
    az?: number,
    bx?: number,
    bz?: number,
  ): 1 | 2 | null => {
    if (
      ax !== undefined &&
      az !== undefined &&
      bx !== undefined &&
      bz !== undefined &&
      Math.hypot(bx - ax, bz - az) <= 1e-6
    ) {
      return null;
    }
    if (roadId === "ew-west" || roadId === "ew-east") return 2;
    if (roadId === "ns-north" || roadId === "ns-south") return 1;
    return null;
  };

  const inspectScenario = (testWorld: WorldData, simSteps = 3600) => {
    const sim = createLifeSimulation(testWorld, 7, {
      signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
      pedestriansPer100m: 20,
      motorbikeToCarRatio: 0.5,
    });
    try {
      const g = sim.graph;
      const centerNode = g.nodes.find((n) => Math.hypot(n.x, n.z) < 1)!.id;
      const westEdge = g.edges.find((e) => e.roadId === "ew-west")!;
      const eastEdge = g.edges.find((e) => e.roadId === "ew-east")!;
      const unfiltered = buildRoutingNetwork(g, () => true, null, testWorld);
      const pedNet = unfiltered.forKind("pedestrian");
      const surfaceIdx = createRoadSurfaceIndex(testWorld);
      const pedDims = LIFE_DIMENSIONS.pedestrian;
      const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
      const crosswalkMask = (fromEdgeId: number, toEdgeId: number): number => {
        const fromDId =
          g.edges[fromEdgeId]!.to === centerNode ? fromEdgeId * 2 : fromEdgeId * 2 + 1;
        const link = pedNet.transitions[fromDId]!.find(
          (l) => pedNet.lanes[l.toDId]!.edgeId === toEdgeId,
        )!;
        expect(link).toBeDefined();
        const conn = unfiltered.connectors[link.connectorId]!;
        let mask = 0;
        const steps = Math.max(4, Math.ceil(conn.length / 0.25));
        for (let i = 0; i <= steps; i++) {
          samplePieceChain(conn.pieces, (conn.length * i) / steps, pose);
          mask |= sampleRoadCarriagewayAxesForBox(
            surfaceIdx,
            pose.x,
            pose.z,
            pose.angle,
            pedDims.halfLength,
            pedDims.halfWidth,
            0.02,
            0,
            resolveSignalAxis,
          );
        }
        return mask;
      };

      const westToEastMask = crosswalkMask(westEdge.id, eastEdge.id);
      const eastToWestMask = crosswalkMask(eastEdge.id, westEdge.id);

      let plannedWestToEast = 0;
      let plannedEastToWest = 0;
      let completedWestToEast = 0;
      let completedEastToWest = 0;
      const lastApproachEdge = new Map<number, number>();
      const wasInCenter = new Set<number>();

      for (let step = 0; step < simSteps; step++) {
        sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
        for (const a of sim.agents) {
          if (a.kind !== "pedestrian") continue;
          if (!a.active) {
            lastApproachEdge.delete(a.id);
            wasInCenter.delete(a.id);
            continue;
          }
          if (a.junction === centerNode) {
            wasInCenter.add(a.id);
          } else if (a.junction === -1) {
            if (a.edge === westEdge.id && a.plannedTargetEdge === eastEdge.id) plannedWestToEast++;
            if (a.edge === eastEdge.id && a.plannedTargetEdge === westEdge.id) plannedEastToWest++;
            if (wasInCenter.has(a.id)) {
              const fromEdge = lastApproachEdge.get(a.id);
              if (fromEdge === westEdge.id && a.edge === eastEdge.id) completedWestToEast++;
              if (fromEdge === eastEdge.id && a.edge === westEdge.id) completedEastToWest++;
              wasInCenter.delete(a.id);
            }
            lastApproachEdge.set(a.id, a.edge);
          }
        }
      }

      return {
        westToEastMask,
        eastToWestMask,
        plannedWestToEast,
        completedWestToEast,
        plannedEastToWest,
        completedEastToWest,
      };
    } finally {
      sim.dispose();
    }
  };

  // Duplicate vertex invariance: repeated start vertex matches deduplicated NS-only V-wedge (no spurious bit 4).
  const cleanRes = inspectScenario(world(baseRoads(false, false)), 0);
  const dupRes = inspectScenario(world(baseRoads(true, false)));
  expect(cleanRes.westToEastMask).toBe(1);
  expect(dupRes.westToEastMask).toBe(1);
  expect(dupRes.eastToWestMask).toBe(cleanRes.eastToWestMask);
  expect(dupRes.completedWestToEast).toBeGreaterThan(0);

  // Genuine EW+NS multi-axis hull hitting south crosswalk rejects west->east in runtime admission while admitting east->west.
  const mixedRes = inspectScenario(world(baseRoads(true, true)));
  expect(mixedRes.westToEastMask).toBe(3);
  expect(mixedRes.eastToWestMask).toBe(1);
  expect(mixedRes.plannedWestToEast).toBe(0);
  expect(mixedRes.completedWestToEast).toBe(0);
  expect(mixedRes.plannedEastToWest).toBeGreaterThan(0);
  expect(mixedRes.completedEastToWest).toBeGreaterThan(0);
}, 20_000);

it("stores connector end pose equal to target lane pose at entryS across elevated junctions", () => {
  const mkElevated = (id: string, pts: [number, number][]): RoadSegment => ({
    ...road(id, pts, 6),
    roadClass: "primary",
    elevationLayer: 1,
    structure: "surface",
    baseElevation: 4.5,
    sidewalkWidths: [1.5, 1.5],
  });
  const elevatedWorld = world([
    mkElevated("elev-w", [
      [-60, 0],
      [0, 0],
    ]),
    mkElevated("elev-e", [
      [0, 0],
      [60, 0],
    ]),
    mkElevated("elev-n", [
      [0, 0],
      [0, -60],
    ]),
    mkElevated("elev-s", [
      [0, 0],
      [0, 60],
    ]),
  ]);
  const graph = buildLifeGraph(elevatedWorld);
  const net = buildRoutingNetwork(graph, () => true, null, elevatedWorld);
  const targetPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };

  for (const kind of ["car", "pedestrian"] as const) {
    const kr = net.forKind(kind);
    let checked = 0;
    for (let dId = 0; dId < kr.lanes.length; dId++) {
      for (const link of kr.transitions[dId]!) {
        const conn = net.connectors[link.connectorId]!;
        const nextLane = kr.lanes[link.toDId]!;
        samplePieceChain(nextLane.pieces, link.entryS, targetPose);
        expect(conn.endX).toBeCloseTo(targetPose.x, 3);
        expect(conn.endZ).toBeCloseTo(targetPose.z, 3);
        const angleDiff = Math.abs(
          Math.atan2(
            Math.sin(conn.endAngle - targetPose.angle),
            Math.cos(conn.endAngle - targetPose.angle),
          ),
        );
        expect(angleDiff).toBeLessThan(1e-3);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  }
});

it("keeps yielding elevated vehicles on supported carriageways along short lanes", () => {
  const elevBridge = (
    id: string,
    pts: [number, number][],
    width = 6.0,
    direction: RoadSegment["direction"] = "both",
    sidewalkWidths: [number, number] = [0, 0],
  ): RoadSegment => ({
    ...road(id, pts, width),
    roadClass: "residential",
    direction,
    elevationLayer: 1,
    structure: "bridge",
    baseElevation: 5.0,
    sidewalkWidths,
  });

  const elevVehicleWorld = world([
    elevBridge(
      "west-wide",
      [
        [-100, 0],
        [0, 0],
      ],
      10,
      "forward",
      [1.8, 1.8],
    ),
    elevBridge(
      "west-n",
      [
        [0, -100],
        [0, 0],
      ],
      6,
      "forward",
    ),
    elevBridge(
      "west-s",
      [
        [0, 100],
        [0, 0],
      ],
      6,
      "forward",
    ),
    elevBridge(
      "short-bridge",
      [
        [0, 0],
        [3.2, 0],
        [5.0, -2.6],
        [14.0, -2.6],
      ],
      6.0,
      "both",
    ),
    elevBridge(
      "east-out",
      [
        [14.0, -2.6],
        [120, -2.6],
      ],
      6.0,
      "both",
    ),
  ]);

  const sim = createLifeSimulation(elevVehicleWorld, 19, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 0,
  });
  try {
    const routing = buildRoutingNetwork(
      sim.graph,
      createWorldSafePose(elevVehicleWorld),
      null,
      elevVehicleWorld,
    );
    const surfaceIdx = createRoadSurfaceIndex(elevVehicleWorld);
    const shortEdge = sim.graph.edges.find((e) => e.roadId === "short-bridge")!;
    const lane = routing.forKind("car").lanes[shortEdge.id * 2]!;
    const minBackS = laneReverseYieldMinS(
      lane,
      routing.physicalDeg,
      LIFE_DIMENSIONS.car.halfLength,
    );
    expect(lane.length).toBeLessThan(16);
    expect(minBackS).toBe(0.2);

    const carHalfL = Math.max(0, LIFE_DIMENSIONS.car.halfLength - 1e-3);
    const carHalfW = Math.max(0, LIFE_DIMENSIONS.car.halfWidth - 1e-3);
    const carBoxSupported = (x: number, z: number, angle: number): boolean => {
      if (sampleRoadSurfaceElevation(surfaceIdx, x, z, 5.02, 1, true) === null) return false;
      for (const [cx, cz] of cornersOf(x, z, angle, carHalfL, carHalfW)) {
        if (sampleRoadSurfaceElevation(surfaceIdx, cx, cz, 5.02, 1, true) === null) return false;
      }
      return true;
    };
    const samplePose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    let firstBadHeadS = -1;
    for (let s = lane.trimStart; s >= minBackS; s -= 0.05) {
      samplePieceChain(lane.pieces, s, samplePose);
      if (!carBoxSupported(samplePose.x, samplePose.z, samplePose.angle)) {
        firstBadHeadS = s;
        break;
      }
    }
    expect(firstBadHeadS).toBeGreaterThan(4.0);

    sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
    const vendor = sim.agents.find((a) => a.kind === "vendor")!;
    expect(vendor).toBeDefined();

    const pFwd: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    const pBack: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    let watched = -1;
    let prevDist = Infinity;
    let minDist = Infinity;
    let minY = Infinity;
    let reverseSteps = 0;
    let stallTicks = 0;
    let unsupportedHits = 0;

    for (let f = 0; f < 8000; f++) {
      if (watched >= 0) {
        const p = sim.agents.find((a) => a.id === watched)!;
        if (!p.active || p.edge !== shortEdge.id) break;
        const curS = (p.distance / shortEdge.length) * lane.length;
        samplePieceChain(lane.pieces, Math.min(lane.length, curS + 0.05), pFwd);
        samplePieceChain(lane.pieces, Math.max(0.2, curS - 0.06), pBack);
        const dx = pFwd.x - p.x || Math.cos(p.rotation);
        const dz = pFwd.z - p.z || Math.sin(p.rotation);
        const stepLen = Math.hypot(dx, dz) || 1;
        const ux = dx / stepLen;
        const uz = dz / stepLen;
        vendor.active = true;
        vendor.y = p.y;
        vendor.rotation = p.rotation;
        for (let dist = 1.0; dist <= 3.5; dist += 0.02) {
          const vx = p.x + ux * dist;
          const vz = p.z + uz * dist;
          const blocksFwd = !orientedBoxesSeparated(
            pFwd.x,
            pFwd.z,
            pFwd.angle,
            LIFE_DIMENSIONS.car.halfLength,
            LIFE_DIMENSIONS.car.halfWidth,
            vx,
            vz,
            vendor.rotation,
            LIFE_DIMENSIONS.vendor.halfLength,
            LIFE_DIMENSIONS.vendor.halfWidth,
            0.12,
          );
          const allowsBack = orientedBoxesSeparated(
            pBack.x,
            pBack.z,
            p.rotation,
            LIFE_DIMENSIONS.car.halfLength,
            LIFE_DIMENSIONS.car.halfWidth,
            vx,
            vz,
            vendor.rotation,
            LIFE_DIMENSIONS.vendor.halfLength,
            LIFE_DIMENSIONS.vendor.halfWidth,
            0.12,
          );
          if (blocksFwd && allowsBack) {
            vendor.x = vx;
            vendor.z = vz;
            break;
          }
        }
      }

      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });

      if (watched < 0) {
        const cand = sim.agents.find(
          (a) =>
            a.active &&
            a.kind === "car" &&
            a.edge === shortEdge.id &&
            a.direction > 0 &&
            Math.abs(a.rotation) < 1e-2 &&
            (a.distance / shortEdge.length) * lane.length >= 11.5,
        );
        if (cand) {
          watched = cand.id;
          prevDist = cand.distance;
          minDist = cand.distance;
        }
      } else {
        const p = sim.agents.find((a) => a.id === watched)!;
        if (!p.active || p.edge !== shortEdge.id) break;
        if (p.distance < prevDist - 1e-4) {
          reverseSteps += 1;
          stallTicks = 0;
        } else if (reverseSteps >= 50) {
          stallTicks += 1;
        }
        if (p.distance < minDist) minDist = p.distance;
        if (p.y < minY) minY = p.y;
        prevDist = p.distance;

        if (!carBoxSupported(p.x, p.z, p.rotation)) {
          unsupportedHits += 1;
        }
        if (reverseSteps >= 50 && stallTicks >= 200) break;
      }
    }

    const minPoseS = (minDist / shortEdge.length) * lane.length;
    expect(watched).toBeGreaterThanOrEqual(0);
    expect(reverseSteps).toBeGreaterThanOrEqual(50);
    expect(minPoseS).toBeGreaterThan(firstBadHeadS);
    expect(minPoseS).toBeLessThan(lane.trimStart);
    expect(minY).toBeGreaterThanOrEqual(5.0);
    expect(unsupportedHits).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("rejects signal connectors into unsupported elevated lane heads and keeps elevated vehicle steps supported", () => {
  const mkBridgeRoad = (
    id: string,
    pts: [number, number][],
    width: number,
    direction: RoadSegment["direction"] = "both",
  ): RoadSegment => ({
    ...road(id, pts, width),
    roadClass: "primary",
    direction,
    elevationLayer: 1,
    structure: "bridge",
    baseElevation: 5.0,
    sidewalkWidths: [0, 0],
  });
  const buildBridgeWorld = (shortBridgeWidth: number) =>
    world([
      mkBridgeRoad(
        "west-wide",
        [
          [-100, 0],
          [0, 0],
        ],
        6.0,
      ),
      mkBridgeRoad(
        "west-n",
        [
          [0, -100],
          [0, 0],
        ],
        4.4,
      ),
      mkBridgeRoad(
        "west-s",
        [
          [0, 0],
          [0, 100],
        ],
        4.4,
        "reverse",
      ),
      mkBridgeRoad(
        "short-bridge",
        [
          [0, 0],
          [3.2, 0],
          [5.0, -2.6],
          [12.5, -2.6],
        ],
        shortBridgeWidth,
      ),
      mkBridgeRoad(
        "east-out",
        [
          [12.5, -2.6],
          [120, -2.6],
        ],
        16.0,
      ),
      mkBridgeRoad(
        "east-n",
        [
          [12.5, -100],
          [12.5, -2.6],
        ],
        4.4,
      ),
      mkBridgeRoad(
        "east-s",
        [
          [12.5, -2.6],
          [12.5, 100],
        ],
        4.4,
      ),
    ]);

  const sig = {
    centerX: 6.25,
    centerZ: -1.3,
    innerRadius: 15,
    elevationLayer: 1,
    structure: "bridge" as const,
  };
  const agentFootprintSupported = (
    surfaceIdx: ReturnType<typeof createRoadSurfaceIndex>,
    expectedRoadY: number,
    kind: LifeKind,
    x: number,
    z: number,
    angle: number,
  ) => {
    if (sampleRoadSurfaceElevation(surfaceIdx, x, z, expectedRoadY, 1, true) === null) return false;
    const dims = LIFE_DIMENSIONS[kind];
    const hl = Math.max(0, dims.halfLength - 1e-3);
    const hw = Math.max(0, dims.halfWidth - 1e-3);
    for (const [cx, cz] of cornersOf(x, z, angle, hl, hw)) {
      if (sampleRoadSurfaceElevation(surfaceIdx, cx, cz, expectedRoadY, 1, true) === null) {
        return false;
      }
    }
    return true;
  };
  const sampleCarPoseSupported = (
    surfaceIdx: ReturnType<typeof createRoadSurfaceIndex>,
    expectedRoadY: number,
    pieces: ReturnType<typeof buildRoutingNetwork>["connectors"][number]["pieces"],
    s: number,
  ) => {
    const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    samplePieceChain(pieces, s, pose);
    return agentFootprintSupported(surfaceIdx, expectedRoadY, "car", pose.x, pose.z, pose.angle);
  };

  // Part A: narrow head keeps signal entryS supported itself while crossing an unsupported bend before trimStart.
  const narrowWorld = buildBridgeWorld(6.0);
  const narrowGraph = buildLifeGraph(narrowWorld);
  const narrowSurfaceIdx = createRoadSurfaceIndex(narrowWorld);
  const narrowRoadY = roadSurfaceRenderElevation(narrowWorld.roads[3]!);
  const narrowNet = buildRoutingNetwork(
    narrowGraph,
    createWorldSafePose(narrowWorld),
    null,
    narrowWorld,
    undefined,
    createSignalConnectorEntrySResolver(narrowGraph, sig),
  );
  const narrowEdge = narrowGraph.edges.find((e) => e.roadId === "short-bridge")!;
  const narrowKr = narrowNet.forKind("car");
  const narrowLane = narrowKr.lanes[narrowEdge.id * 2]!;
  expect(narrowKr.suitableDir[narrowLane.dId]).toBe(1);
  const narrowTargetEntryS = Math.max(
    0.1,
    narrowLane.stopLineS - LIFE_DIMENSIONS.car.halfLength - 0.25,
  );
  expect(narrowTargetEntryS).toBeLessThan(narrowLane.trimStart);
  expect(
    sampleCarPoseSupported(narrowSurfaceIdx, narrowRoadY, narrowLane.pieces, narrowTargetEntryS),
  ).toBe(true);
  let hasUnsupportedStretchAfterEntry = false;
  for (let s = narrowTargetEntryS; s <= narrowLane.trimStart; s += 0.05) {
    if (!sampleCarPoseSupported(narrowSurfaceIdx, narrowRoadY, narrowLane.pieces, s)) {
      hasUnsupportedStretchAfterEntry = true;
      break;
    }
  }
  expect(hasUnsupportedStretchAfterEntry).toBe(true);
  const narrowIncomingLinks = narrowKr.transitions
    .flat()
    .filter((link) => link.toDId === narrowLane.dId);
  expect(narrowIncomingLinks).toHaveLength(0);

  // Widening closes the four-corner head gap while keeping connector entry before trimStart.
  const supportedWorld = buildBridgeWorld(6.8);
  const supportedGraph = buildLifeGraph(supportedWorld);
  const supportedSurfaceIdx = createRoadSurfaceIndex(supportedWorld);
  const supportedRoadY = roadSurfaceRenderElevation(supportedWorld.roads[3]!);
  const supportedNet = buildRoutingNetwork(
    supportedGraph,
    createWorldSafePose(supportedWorld),
    null,
    supportedWorld,
    undefined,
    createSignalConnectorEntrySResolver(supportedGraph, sig),
  );
  const supportedEdge = supportedGraph.edges.find((e) => e.roadId === "short-bridge")!;
  const supportedKr = supportedNet.forKind("car");
  const supportedLane = supportedKr.lanes[supportedEdge.id * 2]!;
  const westNorthEdge = supportedGraph.edges.find((e) => e.roadId === "west-n")!;
  const advancedLinks = supportedKr.transitions
    .flat()
    .filter((link) => link.toDId === supportedLane.dId && link.entryS < supportedLane.trimStart);
  expect(
    advancedLinks.some((link) => supportedKr.lanes[link.fromDId]!.edgeId === westNorthEdge.id),
  ).toBe(true);
  for (const link of advancedLinks) {
    for (let s = link.entryS; s <= supportedLane.trimStart; s += 0.05) {
      expect(
        sampleCarPoseSupported(supportedSurfaceIdx, supportedRoadY, supportedLane.pieces, s),
      ).toBe(true);
    }
  }

  // Part B: runtime vehicles stay strictly on supported elevated carriageways across both bridge topologies.
  for (const [bridgeWorld, requireShortBridgeCarTraffic] of [
    [narrowWorld, false],
    [supportedWorld, true],
  ] as const) {
    const surfaceIdx = createRoadSurfaceIndex(bridgeWorld);
    const expectedY = roadSurfaceRenderElevation(bridgeWorld.roads[3]!);
    const sim = createLifeSimulation(bridgeWorld, 2, {
      motorbikeToCarRatio: 0,
      pedestriansPer100m: 0,
      signalIntersection: sig,
    });
    const shortId = sim.graph.edges.find((e) => e.roadId === "short-bridge")!.id;
    let shortBridgeCarTicks = 0;
    let unsupportedVehicleTicks = 0;
    try {
      for (let frame = 0; frame < 1500; frame++) {
        sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
        for (const agent of sim.agents) {
          if (!agent.active || !vehicles.has(agent.kind)) continue;
          if (
            agent.kind === "car" &&
            agent.edge === shortId &&
            agent.direction > 0 &&
            agent.junction === -1
          ) {
            shortBridgeCarTicks += 1;
          }
          if (
            !agentFootprintSupported(
              surfaceIdx,
              expectedY,
              agent.kind,
              agent.x,
              agent.z,
              agent.rotation,
            )
          ) {
            unsupportedVehicleTicks += 1;
          }
        }
      }
      if (requireShortBridgeCarTraffic) {
        expect(shortBridgeCarTicks).toBeGreaterThan(0);
      } else {
        expect(shortBridgeCarTicks).toBe(0);
      }
      expect(unsupportedVehicleTicks).toBe(0);
    } finally {
      sim.dispose();
    }
  }
}, 20_000);

it("blocks live walker carriageway entry across zero-profile and axis-adding signal transitions", () => {
  const mkSpurRoad = (
    id: string,
    points: [number, number][],
    carriagewayWidth: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(id, points, carriagewayWidth),
    sidewalkWidths,
  });
  const spurWorld = world([
    mkSpurRoad(
      "ew-w",
      [
        [-20, 0],
        [0, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkSpurRoad(
      "ew-e",
      [
        [0, 0],
        [14, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkSpurRoad(
      "ns-s",
      [
        [0, -20],
        [0, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkSpurRoad(
      "ns-n",
      [
        [0, 0],
        [0, 14],
      ],
      6,
      [1.5, 1.5],
    ),
    mkSpurRoad(
      "ns-spur",
      [
        [0, 0],
        [-0.5, 16],
        [-5.18, 16],
        [-5.18, 5.95],
      ],
      1.4,
      [0, 0],
    ),
    mkSpurRoad(
      "ns-spur-e",
      [
        [0, 0],
        [0.5, 18],
        [5.8, 18],
        [5.8, 5.18],
        [5.0, 5.18],
      ],
      1.4,
      [0, 0],
    ),
    mkSpurRoad(
      "ew-spur-e",
      [
        [0, 0],
        [16, 0.5],
        [16, 5.18],
        [5.95, 5.18],
      ],
      1.4,
      [0, 0],
    ),
  ]);
  const sig = { centerX: 0, centerZ: 0, innerRadius: 15 };
  const graph = buildLifeGraph(spurWorld);
  const net = buildRoutingNetwork(
    graph,
    createWorldSafePose(spurWorld),
    null,
    spurWorld,
    undefined,
    createSignalConnectorEntrySResolver(graph, sig),
  );
  const surf = createRoadSurfaceIndex(spurWorld);
  const kr = net.forKind("pedestrian");
  const dims = LIFE_DIMENSIONS.pedestrian;
  const edgeRoad = new Map(graph.edges.map((e) => [e.id, e.roadId]));
  const axisByRoadId = new Map<string, 1 | 2>();
  for (const r of spurWorld.roads) {
    const p0 = r.polylineENU[0]!;
    const p1 = r.polylineENU[1]!;
    axisByRoadId.set(r.localId, Math.abs(p1[1] - p0[1]) >= Math.abs(p1[0] - p0[0]) ? 1 : 2);
  }
  const y0 = roadSurfaceRenderElevation(spurWorld.roads[0]!);
  const resolveAxis = (roadId: string): 1 | 2 => axisByRoadId.get(roadId) ?? 1;
  const boxMaskAt = (x: number, z: number, heading: number) =>
    sampleRoadCarriagewayAxesForBox(
      surf,
      x,
      z,
      heading,
      dims.halfLength,
      dims.halfWidth,
      y0,
      0,
      resolveAxis,
    );

  const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  let checkedZeroProfile = false;
  let checkedAxisAdding = false;
  for (const links of kr.transitions) {
    for (const link of links) {
      const fromLane = kr.lanes[link.fromDId]!;
      const toLane = kr.lanes[link.toDId]!;
      if (edgeRoad.get(fromLane.edgeId) !== "ew-w") continue;
      const toRoad = edgeRoad.get(toLane.edgeId);
      if (toRoad !== "ns-n" && toRoad !== "ew-e") continue;
      const conn = net.connectors[link.connectorId]!;
      let cwMask = 0;
      const steps = Math.max(4, Math.ceil(conn.length / 0.25));
      for (let i = 0; i <= steps; i++) {
        samplePieceChain(conn.pieces, (conn.length * i) / steps, pose);
        cwMask |= boxMaskAt(pose.x, pose.z, pose.angle);
      }
      samplePieceChain(conn.pieces, conn.length, pose);
      const endMask = boxMaskAt(pose.x, pose.z, pose.angle);
      samplePieceChain(toLane.pieces, link.entryS + 0.15, pose);
      const landMask = boxMaskAt(pose.x, pose.z, pose.angle);
      if (toRoad === "ns-n") {
        expect(cwMask).toBe(0);
        expect(endMask).toBe(0);
        expect(landMask).toBe(1);
        checkedZeroProfile = true;
      } else if (toRoad === "ew-e") {
        expect(cwMask).toBe(1);
        expect(endMask).toBe(1);
        expect(landMask).toBe(3);
        checkedAxisAdding = true;
      }
    }
  }
  expect(checkedZeroProfile).toBe(true);
  expect(checkedAxisAdding).toBe(true);

  const ewWEdge = graph.edges.find((e) => e.roadId === "ew-w")!.id;
  const nsNEdge = graph.edges.find((e) => e.roadId === "ns-n")!.id;
  const ewEEdge = graph.edges.find((e) => e.roadId === "ew-e")!.id;

  const sim = createLifeSimulation(spurWorld, 7, {
    signalIntersection: sig,
    coreFocusRadius: 14,
    pedestriansPer100m: 28,
    motorbikeToCarRatio: 1,
  });
  const walkers = new Set<LifeKind>(["pedestrian", "dog", "cat", "chicken"]);
  const prevState = new Map<
    number,
    {
      active: boolean;
      edge: number;
      plannedTargetEdge: number;
      junction: number;
      x: number;
      z: number;
      mask: number;
    }
  >();
  const originConnector = new Map<number, { kind: "zero" | "axis"; sawBlocked: boolean }>();
  let zeroProfileBlockedAttempts = 0;
  let zeroProfilePermittedHandoffs = 0;
  let zeroProfileBlockedThenEntered = 0;
  let axisAddingBlockedInConnector = 0;
  let axisAddingBlockedAttempts = 0;
  let axisAddingPermittedHandoffs = 0;
  let axisAddingBlockedThenEntered = 0;
  let conflictingNewEntryTicks = 0;
  try {
    for (let frame = 0; frame < 3600; frame++) {
      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
      const phase = resolveTrafficSignalPhase(sim.clock - 1 / 30);
      for (const agent of sim.agents) {
        if (!walkers.has(agent.kind)) continue;
        if (!agent.active) {
          prevState.set(agent.id, {
            active: false,
            edge: -1,
            plannedTargetEdge: -1,
            junction: -1,
            x: 0,
            z: 0,
            mask: 0,
          });
          originConnector.delete(agent.id);
          continue;
        }
        const ad = LIFE_DIMENSIONS[agent.kind];
        const curMask = sampleRoadCarriagewayAxesForBox(
          surf,
          agent.x,
          agent.z,
          agent.rotation,
          ad.halfLength,
          ad.halfWidth,
          y0,
          0,
          resolveAxis,
        );
        const prev = prevState.get(agent.id);
        if (prev && prev.active && Math.hypot(agent.x - prev.x, agent.z - prev.z) <= 2.0) {
          const added = curMask & ~prev.mask;
          if (
            ((added & 1) !== 0 && phase.ew !== "green") ||
            ((added & 2) !== 0 && phase.ns !== "green")
          ) {
            conflictingNewEntryTicks++;
          }
          if (
            agent.edge === ewWEdge &&
            agent.plannedTargetEdge === ewEEdge &&
            agent.junction >= 0 &&
            phase.ns !== "green" &&
            agent.speed === 0
          ) {
            axisAddingBlockedInConnector++;
          }
          if (prev.edge === ewWEdge && prev.junction >= 0 && agent.edge !== prev.edge) {
            if (prev.plannedTargetEdge === nsNEdge && agent.edge === nsNEdge) {
              originConnector.set(agent.id, { kind: "zero", sawBlocked: false });
              if (phase.ew === "green") zeroProfilePermittedHandoffs++;
            } else if (prev.plannedTargetEdge === ewEEdge && agent.edge === ewEEdge) {
              originConnector.set(agent.id, { kind: "axis", sawBlocked: false });
              if (phase.ns === "green") axisAddingPermittedHandoffs++;
            } else {
              originConnector.delete(agent.id);
            }
          } else if (agent.edge !== prev.edge) {
            originConnector.delete(agent.id);
          }
          const orig = originConnector.get(agent.id);
          if (orig?.kind === "zero" && agent.edge === nsNEdge) {
            if (
              curMask === 0 &&
              phase.ew !== "green" &&
              agent.speed === 0 &&
              agent.z >= 5.6 &&
              agent.z <= 5.8
            ) {
              zeroProfileBlockedAttempts++;
              orig.sawBlocked = true;
            }
            if (
              orig.sawBlocked &&
              (prev.mask & 1) === 0 &&
              (curMask & 1) !== 0 &&
              phase.ew === "green"
            ) {
              zeroProfileBlockedThenEntered++;
            }
          }
          if (orig?.kind === "axis" && agent.edge === ewEEdge) {
            if (
              (curMask & 2) === 0 &&
              phase.ns !== "green" &&
              agent.speed === 0 &&
              agent.x >= 5.6 &&
              agent.x <= 5.8
            ) {
              axisAddingBlockedAttempts++;
              orig.sawBlocked = true;
            }
            if (orig.sawBlocked && prev.mask === 1 && curMask === 3 && phase.ns === "green") {
              axisAddingBlockedThenEntered++;
            }
          }
        }
        prevState.set(agent.id, {
          active: true,
          edge: agent.edge,
          plannedTargetEdge: agent.plannedTargetEdge ?? -1,
          junction: agent.junction,
          x: agent.x,
          z: agent.z,
          mask: curMask,
        });
      }
    }
    expect(zeroProfileBlockedAttempts).toBeGreaterThan(0);
    expect(zeroProfilePermittedHandoffs).toBeGreaterThan(0);
    expect(zeroProfileBlockedThenEntered).toBeGreaterThan(0);
    expect(axisAddingBlockedInConnector).toBeGreaterThan(0);
    expect(axisAddingBlockedAttempts).toBeGreaterThan(0);
    expect(axisAddingPermittedHandoffs).toBeGreaterThan(0);
    expect(axisAddingBlockedThenEntered).toBeGreaterThan(0);
    expect(conflictingNewEntryTicks).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("retains previous junction crosswalk protection while a walker enters a short-link next connector", () => {
  const mkJunctionRoad = (
    id: string,
    points: [number, number][],
    carriagewayWidth: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(id, points, carriagewayWidth),
    sidewalkWidths,
  });
  const shortLinkWorld = world([
    mkJunctionRoad(
      "ew-w",
      [
        [-20, 0],
        [0, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkJunctionRoad(
      "ew-mid",
      [
        [0, 0],
        [5.4, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkJunctionRoad(
      "ew-e",
      [
        [5.4, 0],
        [25.4, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkJunctionRoad(
      "ns-a-s",
      [
        [0, -24],
        [0, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkJunctionRoad(
      "ns-a-n",
      [
        [0, 0],
        [0, 24],
      ],
      6,
      [1.5, 1.5],
    ),
    mkJunctionRoad(
      "ns-b-s",
      [
        [5.4, -20],
        [5.4, 0],
      ],
      2.2,
      [1.0, 1.0],
    ),
    mkJunctionRoad(
      "ns-b-n",
      [
        [5.4, 0],
        [5.4, 20],
      ],
      2.2,
      [1.0, 1.0],
    ),
  ]);
  const sig = { centerX: 0, centerZ: 0, innerRadius: 3 };
  const sim = createLifeSimulation(shortLinkWorld, 4, {
    signalIntersection: sig,
    coreFocusRadius: 14,
    pedestriansPer100m: 12,
    motorbikeToCarRatio: 0.5,
  });
  const nodeA = sim.graph.nodes.findIndex((n) => Math.hypot(n.x, n.z) < 0.1);
  const nodeB = sim.graph.nodes.findIndex((n) => Math.hypot(n.x - 5.4, n.z) < 0.1);
  expect(nodeA).toBeGreaterThanOrEqual(0);
  expect(nodeB).toBeGreaterThanOrEqual(0);

  const nsAEdgeIds = new Set(
    sim.graph.edges.filter((e) => e.roadId === "ns-a-s" || e.roadId === "ns-a-n").map((e) => e.id),
  );
  const nsAOnlyWorld = world(
    shortLinkWorld.roads.filter((r) => r.localId === "ns-a-s" || r.localId === "ns-a-n"),
  );
  const nsASurf = createRoadSurfaceIndex(nsAOnlyWorld);
  const nsARoadY = roadSurfaceRenderElevation(nsAOnlyWorld.roads[0]!);
  const walkers = new Set<LifeKind>(["pedestrian", "dog", "cat", "chicken"]);
  const resolveAxis1 = (): 1 => 1;
  const crossedNodeA = new Set<number>();
  let soloOverlapBOnNsGreen = 0;
  let inboundNsAQueuedAtNodeA = 0;
  let inboundNsACommittedOrEnteredNodeA = 0;

  try {
    for (let frame = 0; frame < 3600; frame++) {
      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1, weather: "rain" });
      for (const agent of sim.agents) {
        if (!walkers.has(agent.kind)) continue;
        if (!agent.active) {
          crossedNodeA.delete(agent.id);
        } else if (agent.junction === nodeA) {
          crossedNodeA.add(agent.id);
        }
      }
      const phase = resolveTrafficSignalPhase(sim.clock - 1 / 30);
      if (phase.ns !== "green") continue;

      const overlapsNsA = (agent: LifeAgent) => {
        const dims = LIFE_DIMENSIONS[agent.kind];
        return (
          sampleRoadCarriagewayAxesForBox(
            nsASurf,
            agent.x,
            agent.z,
            agent.rotation,
            dims.halfLength,
            dims.halfWidth,
            nsARoadY,
            0,
            resolveAxis1,
          ) !== 0
        );
      };
      const inBPostA = new Set<number>();
      let otherWalkersOnA = 0;
      let anyInNodeA = false;
      for (const agent of sim.agents) {
        if (!agent.active) continue;
        if (agent.junction === nodeA) anyInNodeA = true;
        if (!walkers.has(agent.kind)) continue;
        if (agent.junction === nodeB && crossedNodeA.has(agent.id) && overlapsNsA(agent)) {
          inBPostA.add(agent.id);
        }
      }
      if (inBPostA.size > 0 && !anyInNodeA) {
        for (const agent of sim.agents) {
          if (!agent.active || !walkers.has(agent.kind) || inBPostA.has(agent.id)) continue;
          if (overlapsNsA(agent)) {
            otherWalkersOnA++;
            break;
          }
        }
      }
      if (inBPostA.size === 0 || anyInNodeA || otherWalkersOnA > 0) continue;

      soloOverlapBOnNsGreen++;
      for (const agent of sim.agents) {
        if (!agent.active || !vehicles.has(agent.kind) || !nsAEdgeIds.has(agent.edge)) continue;
        const edge = sim.graph.edges[agent.edge]!;
        const inboundToNodeA =
          (agent.direction > 0 && edge.to === nodeA) ||
          (agent.direction < 0 && edge.from === nodeA);
        if (!inboundToNodeA) continue;
        if (agent.junction === -1 && Math.hypot(agent.x, agent.z) <= 10 && agent.speed < 0.05) {
          inboundNsAQueuedAtNodeA++;
        }
        if (agent.committedJunction === nodeA || agent.junction === nodeA) {
          inboundNsACommittedOrEnteredNodeA++;
        }
      }
    }
    expect(soloOverlapBOnNsGreen).toBeGreaterThan(0);
    expect(inboundNsAQueuedAtNodeA).toBeGreaterThan(0);
    expect(inboundNsACommittedOrEnteredNodeA).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("holds conflicting signalized traffic when an uncommitted walker stops on the destination carriageway before commitS", () => {
  const mkApproach = (
    id: string,
    points: [number, number][],
    width: number,
    sidewalkWidths: [number, number] = [3.0, 3.0],
  ): RoadSegment => ({
    ...road(id, points, width),
    sidewalkWidths,
  });
  const uncommittedWorld = world([
    mkApproach(
      "west",
      [
        [-40, 0],
        [0, 0],
      ],
      8,
    ),
    mkApproach(
      "short-e",
      [
        [0, 0],
        [8.5, 0],
      ],
      8,
    ),
    mkApproach(
      "north",
      [
        [0, -40],
        [0, 0],
      ],
      10,
    ),
    mkApproach(
      "south",
      [
        [0, 0],
        [0, 40],
      ],
      10,
    ),
    mkApproach(
      "east-n",
      [
        [8.5, -40],
        [8.5, 0],
      ],
      4,
      [1.0, 1.0],
    ),
    mkApproach(
      "east-s",
      [
        [8.5, 0],
        [8.5, 40],
      ],
      4,
      [1.0, 1.0],
    ),
    mkApproach(
      "east-far",
      [
        [8.5, 0],
        [40, 0],
      ],
      8,
    ),
  ]);
  const nsOnly = world(
    uncommittedWorld.roads.filter((r) => r.localId === "north" || r.localId === "south"),
  );
  const nsSurf = createRoadSurfaceIndex(nsOnly);
  const nsY = roadSurfaceRenderElevation(nsOnly.roads[0]!);
  const walkers = new Set<LifeKind>(["pedestrian", "dog", "cat", "chicken"]);
  const sim = createLifeSimulation(uncommittedWorld, 43, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 20,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 14 },
  });
  const nodeC = sim.graph.nodes.findIndex((n) => Math.hypot(n.x, n.z) < 0.1);
  const shortEId = sim.graph.edges.find((e) => e.roadId === "short-e")!.id;
  const nsEdgeIds = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  const overlapsNs = (agent: LifeAgent) => {
    const dims = LIFE_DIMENSIONS[agent.kind];
    return (
      (sampleRoadCarriagewayAxesForBox(
        nsSurf,
        agent.x,
        agent.z,
        agent.rotation,
        dims.halfLength,
        dims.halfWidth,
        nsY,
        0,
        () => 1,
      ) &
        1) !==
      0
    );
  };

  let uncommittedSoloOverlapNsGreen = 0;
  let inboundNsQueued = 0;
  let inboundNsCommittedOrEntered = 0;
  try {
    for (let frame = 0; frame < 3600; frame++) {
      const phase = resolveTrafficSignalPhase(sim.clock);
      let anyConnOrCommittedBefore = false;
      let uncommittedOnShortEBefore = 0;
      let otherWalkerOverlapBefore = false;
      const inboundNsIdsBefore = new Set<number>();
      if (phase.ns === "green") {
        for (const agent of sim.agents) {
          if (!agent.active) continue;
          if (agent.junction === nodeC || agent.committedJunction === nodeC) {
            anyConnOrCommittedBefore = true;
          }
          if (walkers.has(agent.kind)) {
            if (overlapsNs(agent)) {
              if (
                agent.edge === shortEId &&
                agent.junction === -1 &&
                (agent.committedJunction ?? -1) === -1
              ) {
                uncommittedOnShortEBefore += 1;
              } else {
                otherWalkerOverlapBefore = true;
              }
            }
          } else if (vehicles.has(agent.kind) && nsEdgeIds.has(agent.edge)) {
            const edge = sim.graph.edges[agent.edge]!;
            const inbound =
              (agent.direction > 0 && edge.to === nodeC) ||
              (agent.direction < 0 && edge.from === nodeC);
            if (inbound) inboundNsIdsBefore.add(agent.id);
          }
        }
      }
      const qualifiedPreTick =
        phase.ns === "green" &&
        uncommittedOnShortEBefore > 0 &&
        !anyConnOrCommittedBefore &&
        !otherWalkerOverlapBefore;

      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1, weather: "sunny" });
      if (!qualifiedPreTick) continue;

      uncommittedSoloOverlapNsGreen += 1;
      for (const agent of sim.agents) {
        if (!agent.active || !vehicles.has(agent.kind)) continue;
        const trackedInbound = inboundNsIdsBefore.has(agent.id);
        let inboundOnNs = false;
        if (nsEdgeIds.has(agent.edge)) {
          const edge = sim.graph.edges[agent.edge]!;
          inboundOnNs =
            (agent.direction > 0 && edge.to === nodeC) ||
            (agent.direction < 0 && edge.from === nodeC);
        }
        if (!trackedInbound && !inboundOnNs) continue;
        if (
          inboundOnNs &&
          agent.junction === -1 &&
          Math.hypot(agent.x, agent.z) <= 12 &&
          agent.speed < 0.05
        ) {
          inboundNsQueued += 1;
        }
        if (
          agent.committedJunction === nodeC ||
          agent.junction === nodeC ||
          (trackedInbound && !nsEdgeIds.has(agent.edge))
        ) {
          inboundNsCommittedOrEntered += 1;
        }
      }
    }
    expect(uncommittedSoloOverlapNsGreen).toBeGreaterThan(0);
    expect(inboundNsQueued).toBeGreaterThan(0);
    expect(inboundNsCommittedOrEntered).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("checks vehicle nose and tail extent for elevated deck support including bridge endpoints", () => {
  const mkElevatedRoad = (id: string, pts: [number, number][], width: number): RoadSegment => ({
    ...road(id, pts, width),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 1,
    structure: "bridge",
    baseElevation: 5.0,
    sidewalkWidths: [0, 0],
  });

  // Part A: direct endpoint footprint test where car center + lateral width fit on deck but front corners overhang.
  const deckWorld = world([
    mkElevatedRoad(
      "straight-deck",
      [
        [0, 0],
        [20, 0],
      ],
      6,
    ),
  ]);
  const deckSurf = createRoadSurfaceIndex(deckWorld);
  const deckY = roadSurfaceRenderElevation(deckWorld.roads[0]!);
  const carDims = LIFE_DIMENSIONS.car;
  expect(
    isElevatedFootprintStepSupported(
      null,
      deckSurf,
      19.0,
      0,
      1,
      0,
      19.0,
      0,
      1,
      0,
      carDims.halfLength,
      carDims.halfWidth,
      deckY,
      1,
      "carriageway",
    ),
  ).toBe(false);
  expect(
    isElevatedFootprintStepSupported(
      null,
      deckSurf,
      17.7,
      0,
      1,
      0,
      17.7,
      0,
      1,
      0,
      carDims.halfLength,
      carDims.halfWidth,
      deckY,
      1,
      "carriageway",
    ),
  ).toBe(true);

  // Part B: raised 3.0 m bridge stub is rejected for cars whose longitudinal footprint cannot fit.
  const stubWorld = world([
    mkElevatedRoad(
      "short-stub",
      [
        [0, 0],
        [3.0, 0],
      ],
      6,
    ),
  ]);
  const stubGraph = buildLifeGraph(stubWorld);
  const stubNet = buildRoutingNetwork(stubGraph, createWorldSafePose(stubWorld), null, stubWorld);
  expect(stubNet.forKind("car").suitableDir[0]).toBe(0);
  expect(stubNet.forKind("car").suitableDir[1]).toBe(0);

  // Part C: straight 30 m bridge clamps perimeter exitS by halfLength and keeps all four corners supported at runtime.
  const spanWorld = world([
    mkElevatedRoad(
      "span-bridge",
      [
        [0, 0],
        [30, 0],
      ],
      8,
    ),
  ]);
  const sim = createLifeSimulation(spanWorld, 11, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 0,
  });
  try {
    const spanSurf = createRoadSurfaceIndex(spanWorld);
    const spanY = roadSurfaceRenderElevation(spanWorld.roads[0]!);
    const spanNet = buildRoutingNetwork(sim.graph, createWorldSafePose(spanWorld), null, spanWorld);
    const carLane = spanNet.forKind("car").lanes[0]!;
    expect(carLane.exitS).toBeLessThanOrEqual(carLane.length - carDims.halfLength);

    const hl = Math.max(0, carDims.halfLength - 1e-3);
    const hw = Math.max(0, carDims.halfWidth - 1e-3);
    let carTicks = 0;
    let unsupportedCornerTicks = 0;
    for (let frame = 0; frame < 900; frame++) {
      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
      for (const agent of sim.agents) {
        if (!agent.active || agent.kind !== "car") continue;
        carTicks += 1;
        if (sampleRoadSurfaceElevation(spanSurf, agent.x, agent.z, spanY, 1, true) === null) {
          unsupportedCornerTicks += 1;
          continue;
        }
        for (const [cx, cz] of cornersOf(agent.x, agent.z, agent.rotation, hl, hw)) {
          if (sampleRoadSurfaceElevation(spanSurf, cx, cz, spanY, 1, true) === null) {
            unsupportedCornerTicks += 1;
            break;
          }
        }
      }
    }
    expect(carTicks).toBeGreaterThan(0);
    expect(unsupportedCornerTicks).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("checks walker signal admission on the final clamped pose at elevated signalized connector landings", () => {
  const mkElevSignalRoad = (
    localId: string,
    pts: [number, number][],
    width: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(localId, pts, width),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 1,
    baseElevation: 5,
    structure: "bridge",
    sidewalkWidths,
  });

  const elevSignalWorld = world([
    mkElevSignalRoad(
      "north",
      [
        [0, -25],
        [0, 0],
      ],
      10,
      [1.5, 1.5],
    ),
    mkElevSignalRoad(
      "south",
      [
        [0, 0],
        [0, 25],
      ],
      10,
      [1.5, 1.5],
    ),
    mkElevSignalRoad(
      "west",
      [
        [-25, 0],
        [0, 0],
      ],
      8,
      [1.5, 1.5],
    ),
    mkElevSignalRoad(
      "east",
      [
        [0, 0],
        [10, 0],
      ],
      8,
      [1.5, 1.5],
    ),
  ]);

  const sim = createLifeSimulation(elevSignalWorld, 7, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 25,
    coreFocusRadius: 5,
    signalIntersection: {
      centerX: 0,
      centerZ: 0,
      innerRadius: 12,
      elevationLayer: 1,
      structure: "bridge",
    },
  });
  try {
    const surf = createRoadSurfaceIndex(elevSignalWorld);
    const sw = createRaisedSidewalkElevationIndex(planRaisedSidewalks(elevSignalWorld));
    const deckY = roadSurfaceRenderElevation(elevSignalWorld.roads[0]!);
    const eastEdgeId = sim.graph.edges.find((e) => e.roadId === "east")!.id;
    const prevEdgeByAgent = new Map<number, number>();
    let pedTicks = 0;
    let eastEntries = 0;
    let unsupported = 0;
    let redLandings = 0;

    for (let frame = 0; frame < 1200; frame++) {
      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
      const phase = resolveTrafficSignalPhase(sim.clock);
      for (const agent of sim.agents) {
        if (!agent.active || vehicles.has(agent.kind) || agent.kind === "vendor") continue;
        pedTicks += 1;
        const dims = LIFE_DIMENSIONS[agent.kind];
        const allowCarriageway = agent.junction >= 0;
        if (
          !isElevatedFootprintStepSupported(
            sw,
            surf,
            agent.x,
            agent.z,
            Math.cos(agent.rotation),
            Math.sin(agent.rotation),
            agent.x,
            agent.z,
            Math.cos(agent.rotation),
            Math.sin(agent.rotation),
            dims.halfLength,
            dims.halfWidth,
            deckY,
            1,
            allowCarriageway,
          )
        ) {
          unsupported += 1;
        }
        const prevEdge = prevEdgeByAgent.get(agent.id);
        if (
          prevEdge !== undefined &&
          prevEdge !== eastEdgeId &&
          agent.edge === eastEdgeId &&
          agent.junction === -1
        ) {
          eastEntries += 1;
          const axMask = sampleRoadCarriagewayAxesForBox(
            surf,
            agent.x,
            agent.z,
            agent.rotation,
            dims.halfLength,
            dims.halfWidth,
            deckY,
            1,
            (roadId) => (roadId === "north" || roadId === "south" ? 1 : 2),
          );
          if (
            ((axMask & 1) !== 0 && phase.ns === "green") ||
            ((axMask & 2) !== 0 && phase.ew === "green")
          ) {
            redLandings += 1;
          }
        }
        if (agent.junction === -1) prevEdgeByAgent.set(agent.id, agent.edge);
      }
    }

    expect(pedTicks).toBeGreaterThan(0);
    expect(eastEntries).toBeGreaterThan(0);
    expect(unsupported).toBe(0);
    expect(redLandings).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("checks runtime vehicle heading support across narrow curved elevated connectors", () => {
  const mkElevRoad = (localId: string, pts: [number, number][]): RoadSegment => ({
    ...road(localId, pts, 4.8),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 1,
    baseElevation: 5,
    structure: "bridge",
    sidewalkWidths: [0.5, 0.5],
  });

  const doglegWorld = world([
    mkElevRoad("west-in", [
      [-30, 0],
      [0, 0],
    ]),
    mkElevRoad("diag-out", [
      [0, 0],
      [20, 14],
    ]),
  ]);

  const surf = createRoadSurfaceIndex(doglegWorld);
  const deckY = roadSurfaceRenderElevation(doglegWorld.roads[0]!);
  const carDims = LIFE_DIMENSIONS.car;
  const graph = buildLifeGraph(doglegWorld);
  const net = buildRoutingNetwork(graph, createWorldSafePose(doglegWorld), null, doglegWorld);
  net.forKind("car");
  const conn = net.connectors[0]!;
  const connMidPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  samplePieceChain(conn.pieces, Math.min(2.0, conn.length), connMidPose);
  expect(
    isElevatedFootprintStepSupported(
      null,
      surf,
      connMidPose.x,
      connMidPose.z,
      connMidPose.tx,
      connMidPose.tz,
      connMidPose.x,
      connMidPose.z,
      connMidPose.tx,
      connMidPose.tz,
      carDims.halfLength,
      carDims.halfWidth,
      deckY,
      1,
      "carriageway",
    ),
  ).toBe(true);
  const laggedHeading = connMidPose.angle - (25 * Math.PI) / 180;
  expect(
    isElevatedFootprintStepSupported(
      null,
      surf,
      connMidPose.x,
      connMidPose.z,
      Math.cos(laggedHeading),
      Math.sin(laggedHeading),
      connMidPose.x,
      connMidPose.z,
      Math.cos(laggedHeading),
      Math.sin(laggedHeading),
      carDims.halfLength,
      carDims.halfWidth,
      deckY,
      1,
      "carriageway",
    ),
  ).toBe(false);

  const sim = createLifeSimulation(doglegWorld, 5, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 0,
  });
  try {
    const hl = Math.max(0, carDims.halfLength - 1e-3);
    const hw = Math.max(0, carDims.halfWidth - 1e-3);
    let connTicks = 0;
    let unsupportedCornerTicks = 0;
    for (let frame = 0; frame < 900; frame++) {
      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
      for (const agent of sim.agents) {
        if (!agent.active || agent.kind !== "car") continue;
        if (agent.junction >= 0) connTicks += 1;
        for (const [cx, cz] of cornersOf(agent.x, agent.z, agent.rotation, hl, hw)) {
          if (sampleRoadSurfaceElevation(surf, cx, cz, deckY, 1, true) === null) {
            unsupportedCornerTicks += 1;
            break;
          }
        }
      }
    }
    expect(connTicks).toBeGreaterThan(0);
    expect(sim.diagnostics.edgeTransitions).toBeGreaterThan(0);
    expect(unsupportedCornerTicks).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("gates reverse-yield steps at signalized junctions and registers carriageway occupancy in the same tick", () => {
  const mkApproach = (
    id: string,
    points: [number, number][],
    width: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(id, points, width),
    sidewalkWidths,
  });
  const reverseSignalWorld = world([
    mkApproach(
      "west",
      [
        [-45, 0],
        [0, 0],
      ],
      7,
      [0.6, 0.6],
    ),
    mkApproach(
      "short-e",
      [
        [0, 0],
        [6.5, 0],
      ],
      7,
      [0.6, 0.6],
    ),
    mkApproach(
      "north",
      [
        [0, -45],
        [0, 0],
      ],
      6,
      [0.6, 0.6],
    ),
    mkApproach(
      "south",
      [
        [0, 0],
        [0, 45],
      ],
      6,
      [0.6, 0.6],
    ),
    mkApproach(
      "east-n",
      [
        [6.5, -45],
        [6.5, 0],
      ],
      6,
      [0.6, 0.6],
    ),
    mkApproach(
      "east-s",
      [
        [6.5, 0],
        [6.5, 45],
      ],
      6,
      [0.6, 0.6],
    ),
    mkApproach(
      "east-out",
      [
        [6.5, 0],
        [51.5, 0],
      ],
      7,
      [0.6, 0.6],
    ),
  ]);
  const nsOnly = world(
    reverseSignalWorld.roads.filter((r) => r.localId === "north" || r.localId === "south"),
  );
  const ewOnly = world(
    reverseSignalWorld.roads.filter((r) => r.localId === "west" || r.localId === "short-e"),
  );
  const nsSurf = createRoadSurfaceIndex(nsOnly);
  const ewSurf = createRoadSurfaceIndex(ewOnly);
  const surfY = roadSurfaceRenderElevation(reverseSignalWorld.roads[0]!);
  const walkers = new Set<LifeKind>(["pedestrian", "dog", "cat", "chicken"]);
  const sim = createLifeSimulation(reverseSignalWorld, 43, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 60,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 3 },
  });
  const nodeC = sim.graph.nodes.findIndex((n) => Math.hypot(n.x, n.z) < 0.1);
  const nsEdgeIds = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  const ewEdgeIds = new Set(
    sim.graph.edges.filter((e) => e.roadId === "west" || e.roadId === "short-e").map((e) => e.id),
  );
  const walkerBoxMask = (surf: ReturnType<typeof createRoadSurfaceIndex>, agent: LifeAgent) => {
    const dims = LIFE_DIMENSIONS[agent.kind];
    return sampleRoadCarriagewayAxesForBox(
      surf,
      agent.x,
      agent.z,
      agent.rotation,
      dims.halfLength,
      dims.halfWidth,
      surfY,
      0,
      () => 1,
    );
  };

  let reverseSteps = 0;
  let reverseOverlapTicks = 0;
  let reverseOverlapWithEligibleVehicleTicks = 0;
  let reverseExpandedConflictingNs = 0;
  let reverseExpandedConflictingEw = 0;
  let conflictingVehicleAdmittedDuringReverseOverlap = 0;
  try {
    for (let frame = 0; frame < 4800; frame++) {
      const phase = resolveTrafficSignalPhase(sim.clock);
      const tInHalf = ((sim.clock % 12) + 12) % 12;
      const prevWalkers = new Map<
        number,
        { edge: number; dir: number; dist: number; nsHit: boolean; ewHit: boolean }
      >();
      const prevNsVehicles = new Set<number>();
      const prevEwVehicles = new Set<number>();
      let eligibleNsVehicle = false;
      let eligibleEwVehicle = false;
      for (const agent of sim.agents) {
        if (!agent.active) continue;
        if (walkers.has(agent.kind) && agent.junction === -1) {
          prevWalkers.set(agent.id, {
            edge: agent.edge,
            dir: agent.direction,
            dist: agent.distance,
            nsHit: walkerBoxMask(nsSurf, agent) !== 0,
            ewHit: walkerBoxMask(ewSurf, agent) !== 0,
          });
        } else if (
          vehicles.has(agent.kind) &&
          agent.junction === -1 &&
          (agent.committedJunction ?? -1) === -1
        ) {
          const edge = sim.graph.edges[agent.edge]!;
          const toNode = agent.direction > 0 ? edge.to : edge.from;
          const distToC = Math.hypot(agent.x, agent.z);
          if (nsEdgeIds.has(agent.edge)) {
            prevNsVehicles.add(agent.id);
            if (toNode === nodeC && distToC <= 10) eligibleNsVehicle = true;
          }
          if (ewEdgeIds.has(agent.edge)) {
            prevEwVehicles.add(agent.id);
            if (toNode === nodeC && distToC <= 10) eligibleEwVehicle = true;
          }
        }
      }

      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1, weather: "sunny" });

      let reverseOverlappedNs = false;
      let reverseOverlappedEw = false;
      for (const agent of sim.agents) {
        if (!agent.active || !walkers.has(agent.kind) || agent.junction !== -1) continue;
        const prev = prevWalkers.get(agent.id);
        if (!prev || agent.edge !== prev.edge || agent.direction !== prev.dir) continue;
        if (agent.speed === 0 && (agent.distance - prev.dist) * agent.direction < -1e-4) {
          reverseSteps += 1;
          const nsHitAfter = walkerBoxMask(nsSurf, agent) !== 0;
          const ewHitAfter = walkerBoxMask(ewSurf, agent) !== 0;
          if (nsHitAfter) reverseOverlappedNs = true;
          if (ewHitAfter) reverseOverlappedEw = true;
          if (phase.ns === "green" && !prev.nsHit && nsHitAfter) {
            reverseExpandedConflictingNs += 1;
          }
          if (phase.ew === "green" && !prev.ewHit && ewHitAfter) {
            reverseExpandedConflictingEw += 1;
          }
        }
      }

      if (reverseOverlappedNs || reverseOverlappedEw) {
        reverseOverlapTicks += 1;
        if (
          (reverseOverlappedNs && phase.ns === "green" && tInHalf < 8.0 && eligibleNsVehicle) ||
          (reverseOverlappedEw && phase.ew === "green" && tInHalf < 8.0 && eligibleEwVehicle)
        ) {
          reverseOverlapWithEligibleVehicleTicks += 1;
        }
        for (const agent of sim.agents) {
          if (!agent.active || !vehicles.has(agent.kind)) continue;
          const admittedToC = agent.committedJunction === nodeC || agent.junction === nodeC;
          if (!admittedToC) continue;
          if (reverseOverlappedNs && prevNsVehicles.has(agent.id)) {
            conflictingVehicleAdmittedDuringReverseOverlap += 1;
          }
          if (reverseOverlappedEw && prevEwVehicles.has(agent.id)) {
            conflictingVehicleAdmittedDuringReverseOverlap += 1;
          }
        }
      }
    }

    expect(reverseSteps).toBeGreaterThan(0);
    expect(reverseOverlapTicks).toBeGreaterThan(0);
    expect(reverseOverlapWithEligibleVehicleTicks).toBeGreaterThan(0);
    expect(reverseExpandedConflictingNs).toBe(0);
    expect(reverseExpandedConflictingEw).toBe(0);
    expect(conflictingVehicleAdmittedDuringReverseOverlap).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("holds upstream vehicles before landing past a downstream red stop line on a same-axis signalized short link", () => {
  const mkRoad = (id: string, points: [number, number][], width: number): RoadSegment => ({
    ...road(id, points, width),
    sidewalkWidths: [1.5, 1.5],
  });
  const shortLinkWorld = world([
    mkRoad(
      "west",
      [
        [-48.5, 0],
        [-8.5, 0],
      ],
      8,
    ),
    mkRoad(
      "short-ew",
      [
        [-8.5, 0],
        [0, 0],
      ],
      8,
    ),
    mkRoad(
      "east",
      [
        [0, 0],
        [40, 0],
      ],
      8,
    ),
    mkRoad(
      "north-a",
      [
        [-8.5, -40],
        [-8.5, 0],
      ],
      10,
    ),
    mkRoad(
      "south-a",
      [
        [-8.5, 0],
        [-8.5, 40],
      ],
      10,
    ),
    mkRoad(
      "north-b",
      [
        [0, -40],
        [0, 0],
      ],
      10,
    ),
    mkRoad(
      "south-b",
      [
        [0, 0],
        [0, 40],
      ],
      10,
    ),
  ]);

  const signalIntersection = { centerX: -4.25, centerZ: 0, innerRadius: 12 };
  const graph = buildLifeGraph(shortLinkWorld);
  const net = buildRoutingNetwork(
    graph,
    createWorldSafePose(shortLinkWorld),
    null,
    shortLinkWorld,
    undefined,
    createSignalConnectorEntrySResolver(graph, signalIntersection),
  );
  const westEdgeId = graph.edges.find((e) => e.roadId === "west")!.id;
  const westForwardDId = westEdgeId * 2;
  const shortEwEdgeId = graph.edges.find((e) => e.roadId === "short-ew")!.id;
  const shortEwForwardDId = shortEwEdgeId * 2;
  const stopSForNet = (routingNet: RoutingNetwork, kind: LifeKind) => {
    const kr = routingNet.forKind(kind);
    const lane = kr.lanes[shortEwForwardDId]!;
    const nextFromS = kr.transitions[shortEwForwardDId]?.[0]?.fromS ?? lane.stopLineS;
    const margin = LIFE_DIMENSIONS[kind].halfLength + 0.25;
    return Math.max(0.1, Math.min(lane.stopLineS, nextFromS) - margin);
  };
  const testedVehicleKinds = [...vehicles];
  const stopSByKind = new Map<LifeKind, number>();
  for (const kind of testedVehicleKinds) {
    const stopS = stopSForNet(net, kind);
    stopSByKind.set(kind, stopS);
    const links = net
      .forKind(kind)
      .transitions[westForwardDId]!.filter((link) => link.toDId === shortEwForwardDId);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.entryS).toBeLessThanOrEqual(stopS + 1e-6);
    }
  }

  const runShortLinkCase = (
    sigCfg: { centerX: number; centerZ: number; innerRadius: number },
    stopMap: Map<LifeKind, number>,
    seed: number,
  ) => {
    const sim = createLifeSimulation(shortLinkWorld, seed, {
      motorbikeToCarRatio: 2,
      pedestriansPer100m: 25,
      signalIntersection: sigCfg,
    });
    const nodeA = sim.graph.nodes.findIndex((n) => Math.hypot(n.x + 8.5, n.z) < 0.1);
    let sameAxisLandings = 0;
    let delayedAcrossPhaseChange = 0;
    let landedPastDownstreamStopOnHold = 0;
    const connEntryByAgent = new Map<number, { ew: string; fromEdge: number }>();
    try {
      for (let frame = 0; frame < 3600; frame++) {
        const preClock = sim.clock;
        const prePhase = resolveTrafficSignalPhase(preClock);
        const prevState = new Map<number, { junction: number; edge: number }>();
        for (const agent of sim.agents) {
          if (!agent.active || !vehicles.has(agent.kind)) continue;
          prevState.set(agent.id, { junction: agent.junction, edge: agent.edge });
          if (agent.junction === nodeA && !connEntryByAgent.has(agent.id)) {
            connEntryByAgent.set(agent.id, { ew: prePhase.ew, fromEdge: agent.edge });
          } else if (agent.junction !== nodeA) {
            connEntryByAgent.delete(agent.id);
          }
        }

        sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1, weather: "sunny" });

        for (const agent of sim.agents) {
          if (!agent.active || !vehicles.has(agent.kind)) continue;
          const prev = prevState.get(agent.id);
          if (!prev) continue;
          const entry = connEntryByAgent.get(agent.id);
          const landedOnShortEw =
            prev.junction === nodeA &&
            agent.junction === -1 &&
            agent.edge === shortEwEdgeId &&
            agent.direction > 0;
          if (
            entry?.fromEdge === westEdgeId &&
            entry.ew === "green" &&
            prePhase.ew !== "green" &&
            (agent.junction === nodeA || landedOnShortEw)
          ) {
            delayedAcrossPhaseChange += 1;
          }
          if (landedOnShortEw) {
            if (entry?.fromEdge === westEdgeId) {
              sameAxisLandings += 1;
            }
            const nextStopS = stopMap.get(agent.kind);
            expect(nextStopS).toBeDefined();
            if (nextStopS === undefined) continue;
            if (prePhase.ew !== "green" && agent.distance > nextStopS + 1e-4) {
              landedPastDownstreamStopOnHold += 1;
            }
          }
        }
      }
    } finally {
      sim.dispose();
    }
    return { sameAxisLandings, delayedAcrossPhaseChange, landedPastDownstreamStopOnHold };
  };

  const partA = runShortLinkCase(signalIntersection, stopSByKind, 31);
  expect(partA.sameAxisLandings).toBeGreaterThan(0);
  expect(partA.delayedAcrossPhaseChange).toBeGreaterThan(0);
  expect(partA.landedPastDownstreamStopOnHold).toBe(0);

  const sigB = { centerX: 0, centerZ: 0, innerRadius: 5 };
  const netB = buildRoutingNetwork(
    graph,
    createWorldSafePose(shortLinkWorld),
    null,
    shortLinkWorld,
    undefined,
    createSignalConnectorEntrySResolver(graph, sigB),
  );
  const stopSByKindB = new Map<LifeKind, number>();
  let hasUnshortenedEntry = false;
  for (const kind of testedVehicleKinds) {
    const stopS = stopSForNet(netB, kind);
    stopSByKindB.set(kind, stopS);
    const links = netB
      .forKind(kind)
      .transitions[westForwardDId]!.filter((link) => link.toDId === shortEwForwardDId);
    if (links.some((link) => link.entryS > stopS + 1e-4)) {
      hasUnshortenedEntry = true;
    }
  }
  expect(hasUnshortenedEntry).toBe(true);

  const partB = runShortLinkCase(sigB, stopSByKindB, 19);
  expect(partB.sameAxisLandings).toBeGreaterThan(0);
  expect(partB.delayedAcrossPhaseChange).toBeGreaterThan(0);
  expect(partB.landedPastDownstreamStopOnHold).toBe(0);
}, 20_000);

it("drops ground walkers and hides elevated walkers on hidden estimated sidewalks when hideEstimatedSidewalks toggles", () => {
  const mkMixedRoad = (
    localId: string,
    points: [number, number][],
    sidewalkWidths?: [number, number],
    baseElevation?: number,
    sidewalkQuality: "inferred" | "source_only" = sidewalkWidths === undefined
      ? "inferred"
      : "source_only",
  ): RoadSegment => ({
    ...road(localId, points, 8),
    ...(sidewalkWidths === undefined ? {} : { sidewalkWidths }),
    ...(baseElevation === undefined ? {} : { baseElevation }),
    provenance: { source: "osm", quality: "source_only" },
    attributes: {
      sidewalkWidths: {
        source: "osm",
        quality: sidewalkQuality,
      },
    },
  });
  const mixedWorld = world([
    mkMixedRoad("est-west", [
      [-50, 0],
      [0, 0],
    ]),
    mkMixedRoad(
      "src-east",
      [
        [0, 0],
        [50, 0],
      ],
      [1.5, 1.5],
    ),
    mkMixedRoad(
      "elev-est",
      [
        [-50, 30],
        [0, 30],
      ],
      undefined,
      5,
    ),
    mkMixedRoad(
      "elev-src",
      [
        [0, 30],
        [50, 30],
      ],
      [1.2, 1.2],
      5,
    ),
  ]);
  const plan = planRaisedSidewalks(mixedWorld);
  const estRun = plan.runs.find(
    (r) => r.roadId === "est-west" && r.origin === "estimated_procedural",
  );
  const srcRun = plan.runs.find((r) => r.roadId === "src-east" && r.origin === "source");
  expect(estRun).toBeDefined();
  expect(srcRun).toBeDefined();
  const estMid = estRun!.points[Math.floor(estRun!.points.length / 2)]!;
  const srcMid = srcRun!.points[Math.floor(srcRun!.points.length / 2)]!;
  const swIdx = createRaisedSidewalkElevationIndex(plan);
  const rsIdx = createRoadSurfaceIndex(mixedWorld);
  const roadY = roadSurfaceRenderElevation(mixedWorld.roads[0]!);
  const estTopY = roadY + SIDEWALK_RISE_METRES;
  const elevRoadY = roadSurfaceRenderElevation(mixedWorld.roads[2]!);
  const elevTopY = elevRoadY + SIDEWALK_RISE_METRES;

  expect(
    resolveWalkerSurfaceElevation(
      estMid.outer[0],
      estMid.outer[1],
      roadY,
      0,
      false,
      swIdx,
      rsIdx,
      -0.02,
      true,
    ).agentY,
  ).toBeCloseTo(estTopY, 3);
  expect(
    resolveWalkerSurfaceElevation(
      estMid.outer[0],
      estMid.outer[1],
      roadY,
      0,
      false,
      swIdx,
      rsIdx,
      -0.02,
      false,
    ).agentY,
  ).toBeLessThan(estTopY - 0.05);
  expect(
    resolveWalkerSurfaceElevation(
      srcMid.outer[0],
      srcMid.outer[1],
      roadY,
      0,
      false,
      swIdx,
      rsIdx,
      -0.02,
      false,
    ).agentY,
  ).toBeCloseTo(estTopY, 3);

  const sim = createLifeSimulation(mixedWorld, 7, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 35,
  });
  try {
    const estEdgeId = sim.graph.edges.find((e) => e.roadId === "est-west")!.id;
    const srcEdgeId = sim.graph.edges.find((e) => e.roadId === "src-east")!.id;
    const elevEstEdgeId = sim.graph.edges.find((e) => e.roadId === "elev-est")!.id;
    const elevSrcEdgeId = sim.graph.edges.find((e) => e.roadId === "elev-src")!.id;
    for (let f = 0; f < 300; f += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
    }
    const walkersOnEdge = (edgeId: number) =>
      sim.agents.filter(
        (a) => a.active && a.kind === "pedestrian" && a.junction === -1 && a.edge === edgeId,
      );
    const walkersOnEst = () => walkersOnEdge(estEdgeId);
    const walkersOnSrc = () => walkersOnEdge(srcEdgeId);
    const walkersOnElevEst = () => walkersOnEdge(elevEstEdgeId);
    const walkersOnElevSrc = () => walkersOnEdge(elevSrcEdgeId);
    expect(walkersOnEst().length).toBeGreaterThan(0);
    expect(walkersOnSrc().length).toBeGreaterThan(0);
    expect(walkersOnElevEst().length).toBeGreaterThan(0);
    expect(walkersOnElevSrc().length).toBeGreaterThan(0);
    for (const a of [...walkersOnEst(), ...walkersOnSrc()]) {
      expect(a.y).toBeGreaterThanOrEqual(estTopY - 1e-3);
    }
    for (const a of [...walkersOnElevEst(), ...walkersOnElevSrc()]) {
      expect(a.y).toBeGreaterThanOrEqual(elevTopY - 1e-3);
    }
    const elevEstIdsAtToggle = new Set(walkersOnElevEst().map((a) => a.id));

    sim.update(0, { tier: "high", density: 1, hour: 12, speed: 0, hideEstimatedSidewalks: true });
    for (const a of walkersOnEst()) {
      expect(a.y).toBeLessThan(estTopY - 0.05);
    }
    for (const a of walkersOnSrc()) {
      expect(a.y).toBeGreaterThanOrEqual(estTopY - 1e-3);
    }
    expect(walkersOnElevEst()).toHaveLength(0);
    for (const id of elevEstIdsAtToggle) {
      const hidden = sim.agents.find((a) => a.id === id);
      expect(hidden?.active).toBe(false);
    }
    expect(walkersOnElevSrc().length).toBeGreaterThan(0);
    for (const a of walkersOnElevSrc()) {
      expect(a.y).toBeGreaterThanOrEqual(elevTopY - 1e-3);
    }

    for (let f = 0; f < 300; f += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: true,
      });
      expect(walkersOnElevEst()).toHaveLength(0);
      for (const a of walkersOnElevSrc()) {
        expect(a.y).toBeGreaterThanOrEqual(elevTopY - 1e-3);
      }
    }
    expect(walkersOnEst().length).toBeGreaterThan(0);
    for (const a of walkersOnEst()) {
      expect(a.y).toBeLessThan(estTopY - 0.05);
    }

    const groundFootY = groundSurfaceElevation(rsIdx) + ROAD_AGENT_LIFT_METRES;
    let maxRestoredHeightError = 0;
    const observeRestoredHeights = () => {
      for (const a of sim.agents) {
        if (!a.active || a.kind !== "pedestrian" || (a.edge !== estEdgeId && a.edge !== srcEdgeId))
          continue;
        const support = sampleWalkerSupportSurface(swIdx, rsIdx, a.x, a.z, roadY, 0, true);
        const expectedY = support?.agentY ?? groundFootY;
        maxRestoredHeightError = Math.max(maxRestoredHeightError, Math.abs(a.y - expectedY));
      }
    };
    sim.update(0, { tier: "high", density: 1, hour: 12, speed: 0, hideEstimatedSidewalks: false });
    observeRestoredHeights();
    for (const a of walkersOnEst()) {
      expect(a.y).toBeGreaterThanOrEqual(estTopY - 1e-3);
    }
    for (let f = 0; f < 450; f += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 4,
        hideEstimatedSidewalks: false,
      });
      observeRestoredHeights();
    }
    expect(walkersOnEst().length).toBeGreaterThan(0);
    for (const a of walkersOnEst()) {
      expect(a.y).toBeGreaterThanOrEqual(estTopY - 1e-3);
    }
    expect(walkersOnElevEst().length).toBeGreaterThan(0);
    for (const a of walkersOnElevEst()) {
      expect(a.y).toBeGreaterThanOrEqual(elevTopY - 1e-3);
    }
    const crossing = trackPedestrianCrossings(sim.graph, estEdgeId, srcEdgeId);
    for (let step = 0; step < 300; step++) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
      observeRestoredHeights();
      for (const agent of sim.agents) crossing.observe(agent);
    }
    expect(crossing.completed).toBeGreaterThan(0);
    expect(crossing.maxStep).toBeLessThanOrEqual(MAX_SUPPORT_SURFACE_STEP_METRES);
    expect(maxRestoredHeightError).toBeLessThanOrEqual(1e-3);
  } finally {
    sim.dispose();
  }

  const narrowInferredWorld = world([
    mkMixedRoad(
      "narrow-inferred",
      [
        [-50, 0],
        [0, 0],
      ],
      [0.4, 0.4],
      undefined,
      "inferred",
    ),
    mkMixedRoad(
      "wide-inferred",
      [
        [0, 20],
        [50, 20],
      ],
      [3.0, 3.0],
      undefined,
      "inferred",
    ),
    {
      ...road(
        "no-sidewalk-control",
        [
          [-50, 40],
          [0, 40],
        ],
        8,
      ),
      sidewalkWidths: [0, 0] as [number, number],
      provenance: { source: "osm", quality: "source_only" },
      attributes: { sidewalkWidths: { source: "osm", quality: "source_only" } },
    },
  ]);
  const narrowGraph = buildLifeGraph(narrowInferredWorld);
  const shownNet = buildRoutingNetwork(
    narrowGraph,
    createWorldSafePose(narrowInferredWorld),
    null,
    narrowInferredWorld,
    undefined,
    undefined,
    true,
  );
  const hiddenNet = buildRoutingNetwork(
    narrowGraph,
    createWorldSafePose(narrowInferredWorld),
    null,
    narrowInferredWorld,
    undefined,
    undefined,
    false,
  );
  const narrowEdgeId = narrowGraph.edges.find((e) => e.roadId === "narrow-inferred")!.id;
  const wideEdgeId = narrowGraph.edges.find((e) => e.roadId === "wide-inferred")!.id;
  const controlEdgeId = narrowGraph.edges.find((e) => e.roadId === "no-sidewalk-control")!.id;
  const shownPed = shownNet.forKind("pedestrian");
  const hiddenPed = hiddenNet.forKind("pedestrian");
  expect(shownPed.suitableDir[narrowEdgeId * 2]).toBe(0);
  expect(hiddenPed.suitableDir[narrowEdgeId * 2]).toBe(1);
  expect(hiddenPed.suitableDir[wideEdgeId * 2]).toBe(1);
  const controlOffset = hiddenPed.lanes[controlEdgeId * 2]!.offset;
  expect(controlOffset).toBeCloseTo(4 + 1.25, 4);
  expect(hiddenPed.lanes[narrowEdgeId * 2]!.offset).toBeCloseTo(controlOffset, 4);
  expect(hiddenPed.lanes[wideEdgeId * 2]!.offset).toBeCloseTo(controlOffset, 4);
}, 20_000);

it("gates walkers on signalized perimeter-exit lanes and registers destination carriageway occupancy", () => {
  const mkSigRoad = (
    id: string,
    points: [number, number][],
    width: number,
    sidewalkWidths: [number, number],
  ): RoadSegment => ({
    ...road(id, points, width),
    sidewalkWidths,
    provenance: { source: "survey", quality: "verified" },
    attributes: { sidewalkWidths: { source: "survey", quality: "verified" } },
  });
  const perimSigWorld = world([
    mkSigRoad(
      "west-approach",
      [
        [-15, 0],
        [43, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkSigRoad(
      "east-out",
      [
        [43, 0],
        [85, 0],
      ],
      6,
      [1.5, 1.5],
    ),
    mkSigRoad(
      "north",
      [
        [43, -40],
        [43, 0],
      ],
      10,
      [1.5, 1.5],
    ),
    mkSigRoad(
      "south",
      [
        [43, 0],
        [43, 40],
      ],
      10,
      [1.5, 1.5],
    ),
  ]);
  const nsOnly = world(
    perimSigWorld.roads.filter((r) => r.localId === "north" || r.localId === "south"),
  );
  const nsSurf = createRoadSurfaceIndex(nsOnly);
  const surfY = roadSurfaceRenderElevation(perimSigWorld.roads[0]!);
  const walkers = new Set<LifeKind>(["pedestrian", "dog", "cat", "chicken"]);
  const sim = createLifeSimulation(perimSigWorld, 19, {
    coreFocusRadius: 15,
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 35,
    signalIntersection: { centerX: 43, centerZ: 0, innerRadius: 14 },
  });
  const nodeSig = sim.graph.nodes.findIndex((n) => Math.hypot(n.x - 43, n.z) < 0.1);
  expect(nodeSig).toBeGreaterThanOrEqual(0);
  const pedRouting = buildRoutingNetwork(
    sim.graph,
    createWorldSafePose(perimSigWorld),
    15,
    perimSigWorld,
  ).forKind("pedestrian");
  const westEdgeId = sim.graph.edges.find((e) => e.roadId === "west-approach")!.id;
  const eastboundWestLane = pedRouting.lanes[westEdgeId * 2]!;
  expect(eastboundWestLane.isPerimeterExit).toBe(true);
  expect(eastboundWestLane.toNode).toBe(nodeSig);

  const nsEdgeIds = new Set(
    sim.graph.edges.filter((e) => e.roadId === "north" || e.roadId === "south").map((e) => e.id),
  );
  const walkerHitsNsBox = (agent: LifeAgent) => {
    const dims = LIFE_DIMENSIONS[agent.kind];
    return (
      sampleRoadCarriagewayAxesForBox(
        nsSurf,
        agent.x,
        agent.z,
        agent.rotation,
        dims.halfLength,
        dims.halfWidth,
        surfY,
        0,
        () => 1,
      ) !== 0
    );
  };

  let enteredNsDuringConflictingPhase = 0;
  let crossedOrFadedNsOnWalkGreen = 0;
  let conflictingNsVehicleAdmittedWhileWalkerOnRoad = 0;
  try {
    for (let frame = 0; frame < 3600; frame++) {
      const phase = resolveTrafficSignalPhase(sim.clock);
      const prevWalkerHit = new Map<number, { hit: boolean; westExitApproach: boolean }>();
      const prevNsVehicles = new Set<number>();
      for (const agent of sim.agents) {
        if (!agent.active) continue;
        if (walkers.has(agent.kind)) {
          prevWalkerHit.set(agent.id, {
            hit: walkerHitsNsBox(agent),
            westExitApproach:
              agent.junction === -1 && agent.edge === westEdgeId && agent.direction > 0,
          });
        } else if (
          vehicles.has(agent.kind) &&
          agent.junction === -1 &&
          (agent.committedJunction ?? -1) === -1 &&
          nsEdgeIds.has(agent.edge)
        ) {
          prevNsVehicles.add(agent.id);
        }
      }

      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1, weather: "sunny" });

      let anyWestWalkerOnNsRoad = false;
      for (const agent of sim.agents) {
        if (!agent.active || !walkers.has(agent.kind)) continue;
        const prev = prevWalkerHit.get(agent.id);
        if (!prev?.westExitApproach) continue;
        const hitAfter = walkerHitsNsBox(agent);
        if (hitAfter) anyWestWalkerOnNsRoad = true;
        if (!prev.hit && hitAfter) {
          if (phase.ew === "green") crossedOrFadedNsOnWalkGreen += 1;
          else enteredNsDuringConflictingPhase += 1;
        }
      }
      if (anyWestWalkerOnNsRoad) {
        for (const agent of sim.agents) {
          if (!agent.active || !vehicles.has(agent.kind)) continue;
          const admitted = agent.committedJunction === nodeSig || agent.junction === nodeSig;
          if (admitted && prevNsVehicles.has(agent.id)) {
            conflictingNsVehicleAdmittedWhileWalkerOnRoad += 1;
          }
        }
      }
    }

    expect(crossedOrFadedNsOnWalkGreen).toBeGreaterThan(0);
    expect(enteredNsDuringConflictingPhase).toBe(0);
    expect(conflictingNsVehicleAdmittedWhileWalkerOnRoad).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("gates walkers landing from an unsignalized connector into a downstream signalized intersection", () => {
  const mkVerifiedRoad = (id: string, points: [number, number][], width: number): RoadSegment => ({
    ...road(id, points, width),
    sidewalkWidths: [1.5, 1.5],
    provenance: { source: "survey", quality: "verified" },
    attributes: { sidewalkWidths: { source: "survey", quality: "verified" } },
  });
  // Unsignalized 3-way node U at (-10, 0) feeds short 10 m link into signalized 4-way node S at (0, 0).
  const linkSigWorld = world([
    mkVerifiedRoad(
      "west-u",
      [
        [-65, 0],
        [-10, 0],
      ],
      6,
    ),
    mkVerifiedRoad(
      "north-u",
      [
        [-10, -55],
        [-10, 0],
      ],
      6,
    ),
    mkVerifiedRoad(
      "short-link",
      [
        [-10, 0],
        [0, 0],
      ],
      6,
    ),
    mkVerifiedRoad(
      "east-s",
      [
        [0, 0],
        [65, 0],
      ],
      6,
    ),
    mkVerifiedRoad(
      "north-s",
      [
        [0, -55],
        [0, 0],
      ],
      10,
    ),
    mkVerifiedRoad(
      "south-s",
      [
        [0, 0],
        [0, 55],
      ],
      10,
    ),
  ]);
  const nsOnly = world(
    linkSigWorld.roads.filter((r) => r.localId === "north-s" || r.localId === "south-s"),
  );
  const nsSurf = createRoadSurfaceIndex(nsOnly);
  const surfY = roadSurfaceRenderElevation(linkSigWorld.roads[0]!);
  const walkers = new Set<LifeKind>(["pedestrian", "dog", "cat", "chicken"]);
  const sim = createLifeSimulation(linkSigWorld, 43, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 40,
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 5 },
  });
  const nodeU = sim.graph.nodes.findIndex((n) => Math.hypot(n.x + 10, n.z) < 0.1);
  const nodeS = sim.graph.nodes.findIndex((n) => Math.hypot(n.x, n.z) < 0.1);
  expect(nodeU).toBeGreaterThanOrEqual(0);
  expect(nodeS).toBeGreaterThanOrEqual(0);

  const shortEdgeId = sim.graph.edges.find((e) => e.roadId === "short-link")!.id;
  const nsEdgeIds = new Set(
    sim.graph.edges
      .filter((e) => e.roadId === "north-s" || e.roadId === "south-s")
      .map((e) => e.id),
  );
  const walkerHitsNsBox = (agent: LifeAgent) => {
    const dims = LIFE_DIMENSIONS[agent.kind];
    return (
      sampleRoadCarriagewayAxesForBox(
        nsSurf,
        agent.x,
        agent.z,
        agent.rotation,
        dims.halfLength,
        dims.halfWidth,
        surfY,
        0,
        () => 1,
      ) !== 0
    );
  };

  let crossedViaShortLinkOnGreen = 0;
  let enteredFromUConnOnConflict = 0;
  let landedIntoNsFromUConnOnConflict = 0;
  let conflictingNsVehicleAdmittedWhileLandedWalkerOnNs = 0;
  try {
    for (let frame = 0; frame < 4200; frame++) {
      const phase = resolveTrafficSignalPhase(sim.clock);
      const prevSnapshot = new Map<
        number,
        { hit: boolean; junction: number; edge: number; inUConn: boolean }
      >();
      const prevReadyNsVehicles = new Set<number>();
      for (const agent of sim.agents) {
        if (!agent.active) continue;
        if (walkers.has(agent.kind)) {
          prevSnapshot.set(agent.id, {
            hit: walkerHitsNsBox(agent),
            junction: agent.junction,
            edge: agent.edge,
            inUConn: agent.junction === nodeU,
          });
        } else if (
          vehicles.has(agent.kind) &&
          agent.junction === -1 &&
          (agent.committedJunction ?? -1) === -1 &&
          nsEdgeIds.has(agent.edge)
        ) {
          prevReadyNsVehicles.add(agent.id);
        }
      }

      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1, weather: "sunny" });

      let anyLandedUConnWalkerOnNs = false;
      for (const agent of sim.agents) {
        if (!agent.active || !walkers.has(agent.kind)) continue;
        const prev = prevSnapshot.get(agent.id);
        if (!prev) continue;
        const hitNow = walkerHitsNsBox(agent);
        const landedFromU = prev.inUConn && agent.junction === -1;
        if (landedFromU && hitNow) {
          anyLandedUConnWalkerOnNs = true;
          if (phase.ew !== "green") {
            landedIntoNsFromUConnOnConflict += 1;
          }
        }
        if (!prev.hit && hitNow && (prev.inUConn || prev.edge === shortEdgeId)) {
          if (phase.ew === "green") crossedViaShortLinkOnGreen += 1;
          else enteredFromUConnOnConflict += 1;
        }
      }
      if (anyLandedUConnWalkerOnNs) {
        for (const agent of sim.agents) {
          if (!agent.active || !vehicles.has(agent.kind)) continue;
          const admitted = agent.committedJunction === nodeS || agent.junction === nodeS;
          if (admitted && prevReadyNsVehicles.has(agent.id)) {
            conflictingNsVehicleAdmittedWhileLandedWalkerOnNs += 1;
          }
        }
      }
    }
    expect(crossedViaShortLinkOnGreen).toBeGreaterThan(0);
    expect(enteredFromUConnOnConflict).toBe(0);
    expect(landedIntoNsFromUConnOnConflict).toBe(0);
    expect(conflictingNsVehicleAdmittedWhileLandedWalkerOnNs).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("restores moving pedestrians after a tier change with inferred elevated sidewalks hidden", () => {
  const bridge: RoadSegment = {
    ...road(
      "r0",
      [
        [-60, 0],
        [60, 0],
      ],
      8,
    ),
    direction: "both",
    structure: "bridge",
    elevationLayer: 1,
    baseElevation: 5,
    sidewalkWidths: [1.5, 1.5],
    provenance: { source: "osm", quality: "source_only" },
    attributes: { sidewalkWidths: { source: "osm", quality: "inferred" } },
  };
  const sim = createLifeSimulation(world([bridge]), 29, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 18,
  });
  const walkers = () => sim.agents.filter((a) => a.active && a.kind === "pedestrian");
  const running = { tier: "low", speed: 1, density: 1, hour: 8 } as const;
  try {
    expect(walkers().length).toBeGreaterThan(0);
    sim.update(0, { speed: 0, hideEstimatedSidewalks: true });
    expect(walkers()).toHaveLength(0);
    sim.update(0, { ...running, speed: 0, hideEstimatedSidewalks: true });
    expect(sim.diagnostics.tier).toBe("low");
    expect(walkers()).toHaveLength(0);
    const vehicle = sim.agents.find((a) => a.active && vehicles.has(a.kind));
    if (!vehicle) throw new Error("Expected traffic on the elevated road");
    const before = { ...vehicle };

    sim.update(0.1, { ...running, visible: false, hideEstimatedSidewalks: false });
    expect(sim.agents[vehicle.id]).toBe(vehicle);
    expect(vehicle).toEqual(before);
    expect(walkers()).toHaveLength(0);
    sim.update(1 / 30, running);
    const restored = walkers();
    expect(restored.length).toBeGreaterThan(0);
    for (const walker of restored) {
      expect(Math.abs(walker.x)).toBeGreaterThan(55);
      expect(walker.y).toBeGreaterThan(4);
    }
    const initialX = restored.map((a) => a.x);
    for (let tick = 0; tick < 60; tick++) sim.update(1 / 30, running);
    expect(restored.some((a, i) => a.active && Math.abs(a.x - initialX[i]!) > 0.2)).toBe(true);
    expect(sim.agents.some((a) => a.active && vehicles.has(a.kind))).toBe(true);
  } finally {
    sim.dispose();
  }
});

it("hides elevated bridge walkers when inferred sidewalkWidths are hidden in confidence mode", () => {
  const mkBridgeRoad = (
    id: string,
    points: [number, number][],
    quality: "inferred" | "verified",
  ): RoadSegment => ({
    ...road(id, points, 6),
    structure: "bridge",
    elevationLayer: 1,
    baseElevation: 5,
    sidewalkWidths: [1.5, 1.5],
    provenance: { source: "osm", quality: "source_only" },
    attributes: {
      sidewalkWidths: { source: "osm", quality },
    },
  });
  const bridgeWorld = world([
    mkBridgeRoad(
      "bridge-inferred",
      [
        [-50, 0],
        [50, 0],
      ],
      "inferred",
    ),
    mkBridgeRoad(
      "bridge-verified",
      [
        [-50, 30],
        [50, 30],
      ],
      "verified",
    ),
  ]);
  const sim = createLifeSimulation(bridgeWorld, 29, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 35,
  });
  try {
    const inferredEdgeId = sim.graph.edges.find((e) => e.roadId === "bridge-inferred")!.id;
    const verifiedEdgeId = sim.graph.edges.find((e) => e.roadId === "bridge-verified")!.id;
    for (let f = 0; f < 300; f += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
    }
    const walkersOnEdge = (edgeId: number) =>
      sim.agents.filter(
        (a) => a.active && a.kind === "pedestrian" && a.junction === -1 && a.edge === edgeId,
      );
    expect(walkersOnEdge(inferredEdgeId).length).toBeGreaterThan(0);
    expect(walkersOnEdge(verifiedEdgeId).length).toBeGreaterThan(0);

    sim.update(0, { tier: "high", density: 1, hour: 12, speed: 0, hideEstimatedSidewalks: true });
    expect(walkersOnEdge(inferredEdgeId)).toHaveLength(0);
    expect(walkersOnEdge(verifiedEdgeId).length).toBeGreaterThan(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("does not yield vehicles to disabled inferred walker crosswalk links when hideEstimatedSidewalks toggles at a signalized bridge intersection", () => {
  const mkBridgeArm = (
    id: string,
    points: [number, number][],
    quality: "source_only" | "inferred",
  ): RoadSegment => ({
    ...road(id, points, 6),
    structure: "bridge",
    elevationLayer: 1,
    baseElevation: 5,
    sidewalkWidths: [1.5, 1.5],
    provenance: { source: "osm", quality: "source_only" },
    attributes: {
      sidewalkWidths: { source: "osm", quality },
    },
  });
  const toggleCrossWorld = world([
    mkBridgeArm(
      "south-src",
      [
        [0, 60],
        [0, 0],
      ],
      "source_only",
    ),
    mkBridgeArm(
      "north-est",
      [
        [0, 0],
        [0, -60],
      ],
      "inferred",
    ),
    mkBridgeArm(
      "west-est",
      [
        [-60, 0],
        [0, 0],
      ],
      "inferred",
    ),
    mkBridgeArm(
      "east-est",
      [
        [0, 0],
        [60, 0],
      ],
      "inferred",
    ),
  ]);
  const bridgeSignal = {
    centerX: 0,
    centerZ: 0,
    innerRadius: 14,
    elevationLayer: 1,
    structure: "bridge" as const,
  };
  const sim = createLifeSimulation(toggleCrossWorld, 47, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 35,
    signalIntersection: bridgeSignal,
  });
  try {
    const centerNode = sim.graph.nodes.find((n) => Math.hypot(n.x, n.z) <= 1.0);
    expect(centerNode).toBeDefined();
    expect(centerNode!.elevationLayer).toBe(1);
    expect(centerNode!.structure).toBe("bridge");
    expect(computeSignalApproachState(sim.graph, bridgeSignal).signalNode[centerNode!.id]).toBe(1);

    const inferredEdgeIds = new Set(
      sim.graph.edges.filter((e) => e.roadId !== "south-src").map((e) => e.id),
    );
    const southEdgeId = sim.graph.edges.find((e) => e.roadId === "south-src")!.id;
    let sawWalkerCrosswalkOnBridgeNode = false;
    let sawVehicleContestedByWalker = false;
    let readyToToggle = false;
    for (let tick = 0; tick < 900; tick += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
      const activeSouthPeds = sim.agents.filter(
        (a) => a.active && a.kind === "pedestrian" && a.junction === -1 && a.edge === southEdgeId,
      );
      const walkerAtCenter = sim.agents.some(
        (a) =>
          a.active &&
          a.kind === "pedestrian" &&
          ((a.junction === centerNode!.id && a.committedConnectorCrosswalk) ||
            (a.edge === southEdgeId && Math.hypot(a.x, a.z) <= 14 && a.plannedTargetEdge !== -1)),
      );
      for (const a of sim.agents) {
        if (!a.active) continue;
        if (
          a.kind === "pedestrian" &&
          a.junction === centerNode!.id &&
          a.committedConnectorCrosswalk
        ) {
          sawWalkerCrosswalkOnBridgeNode = true;
        }
        if (
          vehicles.has(a.kind) &&
          walkerAtCenter &&
          (a.waitTicks ?? 0) > 0 &&
          a.junction === -1 &&
          Math.hypot(a.x, a.z) <= 22 &&
          resolveTrafficSignalPhase(sim.clock).ns === "green" &&
          (a.edge === southEdgeId ||
            a.edge === sim.graph.edges.find((e) => e.roadId === "north-est")!.id)
        ) {
          sawVehicleContestedByWalker = true;
        }
      }
      if (
        sawWalkerCrosswalkOnBridgeNode &&
        sawVehicleContestedByWalker &&
        activeSouthPeds.some((p) => p.plannedTargetEdge !== -1)
      ) {
        readyToToggle = true;
        break;
      }
    }
    expect(sawWalkerCrosswalkOnBridgeNode).toBe(true);
    expect(sawVehicleContestedByWalker).toBe(true);
    expect(readyToToggle).toBe(true);

    sim.update(0, {
      tier: "high",
      density: 1,
      hour: 12,
      speed: 0,
      hideEstimatedSidewalks: true,
    });
    for (const ped of sim.agents) {
      if (ped.active && ped.kind === "pedestrian") {
        expect(inferredEdgeIds.has(ped.edge)).toBe(false);
        expect(ped.plannedTargetEdge).toBe(-1);
      }
    }

    const activeVehicleCrossingIds = new Set<number>();
    const prevSignZ = new Map<number, number>();
    const stalledVehicleAnchors = new Map<number, { x: number; z: number; sinceTick: number }>();
    const stalledVehicles = new Set<number>();
    for (let tick = 0; tick < 720; tick += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: true,
      });
      for (const a of sim.agents) {
        if (!a.active) continue;
        if (a.kind === "pedestrian") {
          expect(inferredEdgeIds.has(a.edge)).toBe(false);
          expect(a.junction).not.toBe(centerNode!.id);
          if (a.junction === -1) {
            expect(a.plannedTargetEdge).toBe(-1);
          }
          continue;
        }
        if (vehicles.has(a.kind)) {
          if (Math.hypot(a.x, a.z) <= 8) {
            activeVehicleCrossingIds.add(a.id);
          }
          const prevZ = prevSignZ.get(a.id);
          if (prevZ !== undefined && Math.abs(a.x) < 6 && prevZ > 2 && a.z < -2) {
            activeVehicleCrossingIds.add(a.id);
          }
          prevSignZ.set(a.id, a.z);
          const anchor = stalledVehicleAnchors.get(a.id);
          if (!anchor || Math.hypot(a.x - anchor.x, a.z - anchor.z) >= 0.1) {
            stalledVehicleAnchors.set(a.id, { x: a.x, z: a.z, sinceTick: tick });
          } else if (tick - anchor.sinceTick >= 450) {
            stalledVehicles.add(a.id);
          }
        }
      }
    }
    expect(activeVehicleCrossingIds.size).toBeGreaterThan(0);
    expect([...stalledVehicles]).toHaveLength(0);
  } finally {
    sim.dispose();
  }
}, 20_000);

function loweredSidewalkWorld(span: number, cross: number, arm: number): WorldData {
  const mkSlab = (id: string, minZ: number, maxZ: number): Building => ({
    localId: id,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-22, minZ],
          [22, minZ],
          [22, maxZ],
          [-22, maxZ],
          [-22, minZ],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: -0.015,
    wallHeight: 0.025,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: {
      wallHeight: { source: "osm", quality: "source_only" },
      baseElevation: { source: "osm", quality: "source_only" },
    },
  });
  const dropRoad: RoadSegment = {
    ...road(
      "sw-drop-road",
      [
        [-span, 0],
        [span, 0],
      ],
      8,
    ),
    baseElevation: 0.06,
    provenance: { source: "osm", quality: "source_only" },
    attributes: {
      sidewalkWidths: { source: "osm", quality: "inferred" },
    },
  };
  const clearCross: RoadSegment = {
    ...road(
      "clear-cross",
      [
        [-cross, -arm],
        [-cross, arm],
      ],
      8,
    ),
    sidewalkWidths: [1.5, 1.5],
    baseElevation: 0.014,
    provenance: { source: "osm", quality: "source_only" },
    attributes: {
      sidewalkWidths: { source: "osm", quality: "source_only" },
    },
  };
  return {
    ...world([dropRoad, clearCross]),
    buildings: [mkSlab("low-slab-south", 4.1, 6.2), mkSlab("low-slab-north", -6.2, -4.1)],
  };
}

function slabEdgeOf(graph: ReturnType<typeof buildLifeGraph>) {
  return graph.edges.find(
    (edge) =>
      edge.roadId === "sw-drop-road" &&
      Math.max(graph.nodes[edge.from]!.x, graph.nodes[edge.to]!.x) > 0,
  )!;
}

it("rejects a low slab and an abrupt curb when routing without estimated sidewalks", () => {
  const dropWorld = loweredSidewalkWorld(55, 35, 35);
  const abruptWorld = {
    ...dropWorld,
    roads: dropWorld.roads.map((r) => ({ ...r, baseElevation: 0.06 })),
  };
  const abrupt = buildRoutingNetwork(
    buildLifeGraph(abruptWorld),
    createWorldSafePose(abruptWorld),
    null,
    abruptWorld,
    undefined,
    undefined,
    false,
  );
  expect(abrupt.forKind("pedestrian").spawnableDIds).toHaveLength(0);
  const safePose = createWorldSafePose(dropWorld);
  const graph = buildLifeGraph(dropWorld);
  const slabEdge = slabEdgeOf(graph);
  const normNet = buildRoutingNetwork(graph, safePose, null, dropWorld, undefined, undefined, true);
  const confNet = buildRoutingNetwork(
    graph,
    safePose,
    null,
    dropWorld,
    undefined,
    undefined,
    false,
  );
  expect(normNet.forKind("pedestrian").suitableDir[slabEdge.id * 2]).toBe(1);
  expect(confNet.forKind("pedestrian").suitableDir[slabEdge.id * 2]).toBe(0);
  expect(confNet.forKind("pedestrian").suitableDir[slabEdge.id * 2 + 1]).toBe(0);
});

it("deactivates lowered walkers overlapping a low ground obstacle immediately when hideEstimatedSidewalks toggles", () => {
  const dropWorld = loweredSidewalkWorld(46, 30, 30);
  const safePose = createWorldSafePose(dropWorld);
  const sim = createLifeSimulation(dropWorld, 19, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 45,
  });
  try {
    const slabEdge = slabEdgeOf(sim.graph);

    let overlappingIds: number[] = [];
    let approachingIds: number[] = [];
    let clearIds: number[] = [];
    for (let tick = 0; tick < 300; tick += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
      const hits = sim.agents.filter(
        (a) =>
          a.active &&
          a.kind === "pedestrian" &&
          Math.abs(a.x) <= 22 &&
          Math.abs(a.z) >= 4.1 &&
          Math.abs(a.z) <= 6.2 &&
          a.y >= 0.15,
      );
      const approaching = sim.agents.filter(
        (a) =>
          a.active &&
          a.kind === "pedestrian" &&
          a.junction === -1 &&
          a.edge === slabEdge.id &&
          Math.abs(a.x) > 22,
      );
      const clear = sim.agents.filter(
        (a) => a.active && a.kind === "pedestrian" && a.junction === -1 && a.edge !== slabEdge.id,
      );
      if (hits.length > 0 && approaching.length > 0 && clear.length > 0 && tick >= 60) {
        overlappingIds = hits.map((a) => a.id);
        approachingIds = approaching.map((a) => a.id);
        clearIds = clear.map((a) => a.id);
        break;
      }
    }
    expect(overlappingIds.length).toBeGreaterThan(0);
    expect(approachingIds.length).toBeGreaterThan(0);
    expect(clearIds.length).toBeGreaterThan(0);

    sim.update(0, {
      tier: "high",
      density: 1,
      hour: 12,
      speed: 0,
      hideEstimatedSidewalks: true,
    });
    for (const id of [...overlappingIds, ...approachingIds]) {
      expect(sim.agents.find((a) => a.id === id)?.active).toBe(false);
    }
    for (const a of sim.agents) {
      if (!a.active) continue;
      expect(safePose(a.x, a.z, a.rotation, a.kind, undefined, a.y)).toBe(true);
      if (a.kind === "pedestrian" && a.junction === -1) {
        expect(a.edge).not.toBe(slabEdge.id);
      }
    }

    let walkersOnSlabInConfidence = 0;
    let activeClearWalkers = 0;
    for (let tick = 0; tick < 240; tick += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: true,
      });
      for (const a of sim.agents) {
        if (!a.active) continue;
        if (!safePose(a.x, a.z, a.rotation, a.kind, undefined, a.y)) {
          throw new Error("Unsafe pose after lowering at tick " + tick + " for agent " + a.id);
        }
        if (a.kind === "pedestrian") {
          if (a.junction === -1 && a.edge === slabEdge.id) walkersOnSlabInConfidence += 1;
          else activeClearWalkers += 1;
        }
      }
    }
    expect(walkersOnSlabInConfidence).toBe(0);
    expect(activeClearWalkers).toBeGreaterThan(0);

    let resumedOnSlab = 0;
    for (let tick = 0; tick < 300 && resumedOnSlab === 0; tick += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
      resumedOnSlab += sim.agents.filter(
        (a) =>
          a.active &&
          a.kind === "pedestrian" &&
          a.junction === -1 &&
          a.edge === slabEdge.id &&
          a.y >= 0.15,
      ).length;
    }
    expect(resumedOnSlab).toBeGreaterThan(0);
  } finally {
    sim.dispose();
  }
});

it("does not trigger reverse-yield for waiting lane agents beneath a stalled overpass connector", () => {
  const mkDeckRoad = (
    id: string,
    pts: [number, number][],
    structure: "surface" | "bridge",
    elevationLayer: number,
    baseElevation: number,
    width: number,
  ): RoadSegment => ({
    ...road(id, pts, width),
    structure,
    elevationLayer,
    baseElevation,
    direction: "both",
    sidewalkWidths: [0, 0],
  });
  const deckYieldWorld = world([
    mkDeckRoad(
      "g-w",
      [
        [-26, 0],
        [0, 0],
      ],
      "surface",
      0,
      0.02,
      5.5,
    ),
    mkDeckRoad(
      "g-short",
      [
        [0, 0],
        [10, 0],
      ],
      "surface",
      0,
      0.02,
      5.5,
    ),
    mkDeckRoad(
      "g-e2",
      [
        [10, 0],
        [36, 0],
      ],
      "surface",
      0,
      0.02,
      5.5,
    ),
    mkDeckRoad(
      "g-n",
      [
        [0, -26],
        [0, 0],
      ],
      "surface",
      0,
      0.02,
      5.5,
    ),
    mkDeckRoad(
      "g-s",
      [
        [0, 0],
        [0, 26],
      ],
      "surface",
      0,
      0.02,
      5.5,
    ),
    mkDeckRoad(
      "g-n2",
      [
        [10, -26],
        [10, 0],
      ],
      "surface",
      0,
      0.02,
      5.5,
    ),
    mkDeckRoad(
      "g-s2",
      [
        [10, 0],
        [10, 26],
      ],
      "surface",
      0,
      0.02,
      5.5,
    ),
    mkDeckRoad(
      "b-w",
      [
        [-26, 0],
        [0, 0],
      ],
      "bridge",
      1,
      5,
      6,
    ),
    mkDeckRoad(
      "b-short",
      [
        [0, 0],
        [8, 0],
      ],
      "bridge",
      1,
      5,
      6,
    ),
    mkDeckRoad(
      "b-e2",
      [
        [8, 0],
        [34, 0],
      ],
      "bridge",
      1,
      5,
      6,
    ),
    mkDeckRoad(
      "b-n",
      [
        [0, -26],
        [0, 0],
      ],
      "bridge",
      1,
      5,
      6,
    ),
    mkDeckRoad(
      "b-s",
      [
        [0, 0],
        [0, 26],
      ],
      "bridge",
      1,
      5,
      6,
    ),
    mkDeckRoad(
      "b-n2",
      [
        [8, -26],
        [8, 0],
      ],
      "bridge",
      1,
      5,
      6,
    ),
    mkDeckRoad(
      "b-s2",
      [
        [8, 0],
        [8, 26],
      ],
      "bridge",
      1,
      5,
      6,
    ),
  ]);
  // This seed puts a waiting ground vehicle underneath a stalled bridge turn with both levels walkable.
  const sim = createLifeSimulation(deckYieldWorld, 329, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 0,
    signalIntersection: {
      centerX: 8,
      centerZ: 0,
      innerRadius: 6,
      elevationLayer: 1,
      structure: "bridge",
    },
  });
  try {
    const routing = buildRoutingNetwork(sim.graph, () => true, null, deckYieldWorld);
    const physDeg = new Uint16Array(sim.graph.nodes.length);
    for (const e of sim.graph.edges) {
      physDeg[e.from] = (physDeg[e.from] ?? 0) + 1;
      physDeg[e.to] = (physDeg[e.to] ?? 0) + 1;
    }
    const waitAnchors = new Map<
      number,
      { edge: number; x: number; z: number; hx: number; hz: number; untilTick: number }
    >();
    let maxBridgeConnWait = 0;
    let groundWaitingUnderBridge = false;
    let maxBackwardMoveOnGroundWait = 0;
    for (let tick = 0; tick < 1200; tick += 1) {
      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
      const stalledBridgeConns = sim.agents.filter(
        (a) => a.active && a.junction !== -1 && a.y >= 4.5 && (a.waitTicks ?? 0) >= 25,
      );
      if (stalledBridgeConns.length > 0) maxBridgeConnWait += 1;
      for (const a of sim.agents) {
        if (!a.active || a.junction !== -1 || a.y >= 1) continue;
        const anchor = waitAnchors.get(a.id);
        if (
          anchor &&
          tick <= anchor.untilTick &&
          a.edge === anchor.edge &&
          Math.cos(a.rotation) * anchor.hx + Math.sin(a.rotation) * anchor.hz > 0.9
        ) {
          maxBackwardMoveOnGroundWait = Math.max(
            maxBackwardMoveOnGroundWait,
            -((a.x - anchor.x) * anchor.hx + (a.z - anchor.z) * anchor.hz),
          );
        } else if (anchor && (tick > anchor.untilTick || a.edge !== anchor.edge)) {
          waitAnchors.delete(a.id);
        }
        if (
          stalledBridgeConns.length === 0 ||
          (a.waitTicks ?? 0) < 45 ||
          a.committedJunction !== -1
        ) {
          continue;
        }
        const e = sim.graph.edges[a.edge]!;
        const nA = sim.graph.nodes[e.from]!;
        const nB = sim.graph.nodes[e.to]!;
        const hx = Math.cos(a.rotation);
        const hz = Math.sin(a.rotation);
        const dir = (nB.x - nA.x) * hx + (nB.z - nA.z) * hz >= 0 ? 0 : 1;
        const lane = routing.forKind(a.kind).lanes[e.id * 2 + dir];
        if (!lane) continue;
        const dims = LIFE_DIMENSIONS[a.kind];
        const minBackS = laneReverseYieldMinS(lane, physDeg, dims.halfLength);
        const startX = dir === 0 ? nA.x : nB.x;
        const startZ = dir === 0 ? nA.z : nB.z;
        const curS = Math.hypot(a.x - startX, a.z - startZ);
        if (curS <= minBackS + 0.5) continue;
        const nearStalledBridge = stalledBridgeConns.some((b) => {
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          return dx * dx + dz * dz <= 25 && dx * hx + dz * hz >= -dims.halfLength;
        });
        if (!nearStalledBridge) continue;
        groundWaitingUnderBridge = true;
        if (!waitAnchors.has(a.id)) {
          waitAnchors.set(a.id, { edge: a.edge, x: a.x, z: a.z, hx, hz, untilTick: tick + 30 });
        }
      }
    }
    expect(maxBridgeConnWait).toBeGreaterThan(0);
    expect(groundWaitingUnderBridge).toBe(true);
    expect(maxBackwardMoveOnGroundWait).toBeLessThanOrEqual(0.05);
  } finally {
    sim.dispose();
  }
});

it("rejects unsignalized walker connectors whose exact entryS lands on a two-phase signal overlap at the target lane endpoint", () => {
  const overlapWorld = world([
    road(
      "west-u",
      [
        [-30, 0],
        [-12, 0],
      ],
      5,
    ),
    road(
      "short-link",
      [
        [-12, 0],
        [0, 0],
      ],
      5,
    ),
    road(
      "north-u",
      [
        [-12, -25],
        [-12, 0],
      ],
      5,
    ),
    road(
      "south-u",
      [
        [-12, 0],
        [-12, 25],
      ],
      5,
    ),
    road(
      "north-s",
      [
        [0, -25],
        [0, 0],
      ],
      5,
    ),
    road(
      "east-s",
      [
        [0, 0],
        [30, 0],
      ],
      5,
    ),
    road(
      "south-s",
      [
        [0, 0],
        [0, 5.75],
        [-6.85, 5.75],
      ],
      5,
    ),
    road(
      "ew-loop",
      [
        [0, 0],
        [8, 2.0],
        [8, 14],
        [-9.5, 14],
        [-9.5, 7.25],
        [-6.5, 7.25],
      ],
      8,
    ),
  ]);

  const g = buildLifeGraph(overlapWorld);
  const edgeNames = g.edges.map((e) => e.roadId);
  const nodeU = g.nodes.findIndex((n) => Math.hypot(n.x + 12, n.z) < 0.1);
  expect(nodeU).toBeGreaterThanOrEqual(0);
  const rawNet = buildRoutingNetwork(g, () => true, null, overlapWorld);
  const rawPed = rawNet.forKind("pedestrian");
  const rawWestUD = rawPed.lanes.findIndex(
    (l) => edgeNames[l.edgeId] === "west-u" && l.toNode === nodeU,
  );
  expect(rawWestUD).toBeGreaterThanOrEqual(0);
  const rawLink = rawPed.transitions[rawWestUD]!.find(
    (t) => edgeNames[rawPed.lanes[t.toDId]!.edgeId] === "short-link",
  );
  expect(rawLink).toBeDefined();
  const rawPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  samplePieceChain(rawPed.lanes[rawLink!.toDId]!.pieces, rawLink!.entryS, rawPose);
  const surf = createRoadSurfaceIndex(overlapWorld);
  const dims = LIFE_DIMENSIONS.pedestrian;
  const exactMask = sampleRoadCarriagewayAxesForBox(
    surf,
    rawPose.x,
    rawPose.z,
    rawPose.angle,
    dims.halfLength,
    dims.halfWidth,
    0.02,
    0,
    (roadId) => (roadId === "south-s" ? 1 : roadId === "ew-loop" ? 2 : 0),
  );
  expect(exactMask).toBe(3);

  const runScenario = (signalIntersection?: {
    centerX: number;
    centerZ: number;
    innerRadius: number;
  }) => {
    const sim = createLifeSimulation(overlapWorld, 42, {
      motorbikeToCarRatio: 0,
      pedestriansPer100m: 35,
      ...(signalIntersection ? { signalIntersection } : {}),
    });
    const names = sim.graph.edges.map((e) => e.roadId);
    const streaks = new Map<number, number>();
    const prevEdge = new Map<number, string>();
    let westUToShortLink = 0;
    let maxConnectorStreak = 0;
    try {
      for (let tick = 0; tick < 2400; tick++) {
        sim.update(1 / 30, { speed: 1, tier: "high", hour: 12, density: 1 });
        for (const agent of sim.agents) {
          if (!agent.active || agent.kind !== "pedestrian") continue;
          const eName = names[agent.edge] ?? "";
          if (prevEdge.get(agent.id) === "west-u" && eName === "short-link") {
            westUToShortLink++;
          }
          prevEdge.set(agent.id, eName);
          if (agent.junction >= 0) {
            const s = (streaks.get(agent.id) ?? 0) + 1;
            streaks.set(agent.id, s);
            if (s > maxConnectorStreak) maxConnectorStreak = s;
          } else {
            streaks.set(agent.id, 0);
          }
        }
      }
      return { westUToShortLink, maxConnectorStreak };
    } finally {
      sim.dispose();
    }
  };

  const control = runScenario();
  expect(control.westUToShortLink).toBeGreaterThan(0);

  const signalized = runScenario({ centerX: 0, centerZ: 0, innerRadius: 5 });
  expect(signalized.westUToShortLink).toBe(0);
  expect(signalized.maxConnectorStreak).toBeLessThan(720);
}, 20_000);

it("clamps walker connector landing back to safe entryS when residual overshoot enters a perpendicular signal phase", () => {
  const overshootWorld = world([
    road(
      "west",
      [
        [-30, 0],
        [0, 0],
      ],
      5,
    ),
    road(
      "east",
      [
        [0, 0],
        [30, 0],
      ],
      5,
    ),
    road(
      "north",
      [
        [0, -30],
        [0, 0],
      ],
      5,
    ),
    road(
      "south",
      [
        [0, 0],
        [0, 30],
      ],
      5,
    ),
    road(
      "ew-spur",
      [
        [5.42, 5.9],
        [30, 5.9],
      ],
      5,
    ),
  ]);

  const g = buildLifeGraph(overshootWorld);
  const edgeNames = g.edges.map((e) => e.roadId);
  const nodeCenter = g.nodes.findIndex((n) => Math.hypot(n.x, n.z) < 0.1);
  expect(nodeCenter).toBeGreaterThanOrEqual(0);
  const net = buildRoutingNetwork(g, () => true, null, overshootWorld);
  const ped = net.forKind("pedestrian");
  const westD = ped.lanes.findIndex(
    (l) => edgeNames[l.edgeId] === "west" && l.toNode === nodeCenter,
  );
  expect(westD).toBeGreaterThanOrEqual(0);
  const westToEastLink = ped.transitions[westD]!.find(
    (t) => edgeNames[ped.lanes[t.toDId]!.edgeId] === "east",
  );
  expect(westToEastLink).toBeDefined();
  const eastLane = ped.lanes[westToEastLink!.toDId]!;
  const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const surf = createRoadSurfaceIndex(overshootWorld);
  const dims = LIFE_DIMENSIONS.pedestrian;
  samplePieceChain(eastLane.pieces, westToEastLink!.entryS, pose);
  expect(
    sampleRoadCarriagewayAxesForBox(
      surf,
      pose.x,
      pose.z,
      pose.angle,
      dims.halfLength,
      dims.halfWidth,
      0.02,
      0,
    ),
  ).toBe(0);
  samplePieceChain(eastLane.pieces, westToEastLink!.entryS + 0.05, pose);
  expect(
    sampleRoadCarriagewayAxesForBox(
      surf,
      pose.x,
      pose.z,
      pose.angle,
      dims.halfLength,
      dims.halfWidth,
      0.02,
      0,
    ),
  ).toBe(2);

  const sim = createLifeSimulation(overshootWorld, 42, {
    signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 15 },
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 35,
  });
  const westId = sim.graph.edges.find((e) => e.roadId === "west")!.id;
  const eastId = sim.graph.edges.find((e) => e.roadId === "east")!.id;
  const streaks = new Map<number, number>();
  const prevState = new Map<number, { edge: number; junction: number; onSpur: boolean }>();
  let westToEastLandings = 0;
  let passedSpurOnNsGreen = 0;
  let illegalSpurEnters = 0;
  let maxConnectorStreak = 0;
  try {
    for (let tick = 0; tick < 3000; tick++) {
      const phaseBefore = resolveTrafficSignalPhase(sim.clock);
      sim.update(1 / 30, { speed: 1, tier: "high", hour: 12, density: 1 });
      for (const agent of sim.agents) {
        if (!agent.active || agent.kind !== "pedestrian") continue;
        const onSpur =
          sampleRoadCarriagewayAxesForBox(
            surf,
            agent.x,
            agent.z,
            agent.rotation,
            dims.halfLength,
            dims.halfWidth,
            0.02,
            0,
          ) === 2;
        const prev = prevState.get(agent.id);
        if (prev) {
          if (
            prev.edge === westId &&
            prev.junction >= 0 &&
            agent.junction === -1 &&
            agent.edge === eastId
          ) {
            westToEastLandings++;
          }
          if (!prev.onSpur && onSpur && agent.edge === eastId && agent.x > 4.5 && agent.x < 8) {
            if (phaseBefore.ns === "green") passedSpurOnNsGreen++;
            else illegalSpurEnters++;
          }
        }
        prevState.set(agent.id, { edge: agent.edge, junction: agent.junction, onSpur });
        if (agent.junction >= 0) {
          const s = (streaks.get(agent.id) ?? 0) + 1;
          streaks.set(agent.id, s);
          if (s > maxConnectorStreak) maxConnectorStreak = s;
        } else {
          streaks.set(agent.id, 0);
        }
      }
    }
    expect(westToEastLandings).toBeGreaterThan(0);
    expect(passedSpurOnNsGreen).toBeGreaterThan(0);
    expect(illegalSpurEnters).toBe(0);
    expect(maxConnectorStreak).toBeLessThan(720);
  } finally {
    sim.dispose();
  }
}, 20_000);

it("derives pedestrian lane offsets from surviving clipped bridge sidewalk cross-sections", () => {
  const mkBridgeWorld = (innerClipX: number): WorldData => {
    const bridge: RoadSegment = {
      ...road(
        "clipped-bridge",
        [
          [-30, 0],
          [30, 0],
        ],
        6,
      ),
      roadClass: "primary",
      direction: "forward",
      elevationLayer: 1,
      structure: "bridge",
      baseElevation: 5.0,
      sidewalkWidths: [2.0, 0],
    };
    const clipperBuilding: Building = {
      localId: "inner-sidewalk-clipper",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-32, 2.5],
            [32, 2.5],
            [32, innerClipX],
            [-32, innerClipX],
            [-32, 2.5],
          ],
        ],
      },
      footprintKind: "footprint",
      baseElevation: 0,
      wallHeight: 8.0,
      roofType: "flat",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    };
    return {
      ...world([bridge]),
      buildings: [clipperBuilding],
    };
  };

  // Bridge is [-30,0]->[30,0], width 6 (half=3). dir=+1 (+Z side) outer span is z in [3.0, 5.0].
  // Clipping z in [2.5, 4.35] removes the inner 1.35 m and leaves only the outermost 0.65 m ([4.35, 5.0]).
  const passableWorld = mkBridgeWorld(4.35);
  const safePosePass = createWorldSafePose(passableWorld);
  const graphPass = buildLifeGraph(passableWorld);
  const routingPass = buildRoutingNetwork(graphPass, safePosePass, null, passableWorld);
  const pedPass = routingPass.forKind("pedestrian");
  const posLaneIdx = graphPass.edges[0]!.id * 2;
  expect(pedPass.suitableDir[posLaneIdx]).toBe(1);
  const lanePieces = pedPass.lanes[posLaneIdx]!.pieces;
  const pose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  samplePieceChain(lanePieces, pedPass.lanes[posLaneIdx]!.length * 0.5, pose);
  expect(pose.z).toBeCloseTo(4.675, 2);

  const rsa = createRoadSurfaceIndex(passableWorld);
  const sim = createLifeSimulation(passableWorld, 19, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 30,
  });
  let sampledBridgeWalkers = 0;
  try {
    for (let tick = 0; tick < 360; tick += 1) {
      sim.update(1 / 30, { tier: "high", hour: 12, speed: 1 });
      for (const a of sim.agents) {
        if (!a.active || a.kind !== "pedestrian") continue;
        sampledBridgeWalkers += 1;
        expect(a.z).toBeGreaterThanOrEqual(4.35 + LIFE_DIMENSIONS.pedestrian.halfWidth - 0.02);
        expect(a.z).toBeLessThanOrEqual(5.0 - LIFE_DIMENSIONS.pedestrian.halfWidth + 0.02);
        const expectedSwY = sampleBridgeSidewalkElevation(rsa, a.x, a.z, 5.0, 1);
        expect(expectedSwY).not.toBeNull();
        expect(a.y).toBeCloseTo(expectedSwY! + 0.004, 3);
      }
    }
    expect(sampledBridgeWalkers).toBeGreaterThan(0);
  } finally {
    sim.dispose();
  }

  // Clipping z up to 4.60 leaves only 0.40 m (< 0.56 m pedestrian width) -> lane must be rejected.
  const narrowWorld = mkBridgeWorld(4.6);
  const safePoseNarrow = createWorldSafePose(narrowWorld);
  const graphNarrow = buildLifeGraph(narrowWorld);
  const routingNarrow = buildRoutingNetwork(graphNarrow, safePoseNarrow, null, narrowWorld);
  expect(routingNarrow.forKind("pedestrian").suitableDir[graphNarrow.edges[0]!.id * 2]).toBe(0);
});

it("uses mounted finite procedural massing volumes for runtime clearance beneath bridges", () => {
  const bridgeRoad: RoadSegment = {
    ...road(
      "high-overpass",
      [
        [-80, 40],
        [80, 40],
      ],
      8,
    ),
    roadClass: "primary",
    direction: "both",
    elevationLayer: 1,
    structure: "bridge",
    baseElevation: 16,
    sidewalkWidths: [0, 0],
  };
  const unknownHeightBuilding: Building = {
    localId: "unknown-under-bridge",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-6, 35],
          [6, 35],
          [6, 45],
          [-6, 45],
          [-6, 35],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 0,
    roofType: "unknown",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "unknown" } },
  };
  const nonSyntheticWorld: WorldData = {
    ...world([bridgeRoad]),
    manifest: {
      ...world([bridgeRoad]).manifest,
      isSynthetic: false,
    },
    buildings: [unknownHeightBuilding],
  };
  const layer = {
    ...HOME_ENRICHMENT!,
    buildingFacts: [],
    generator: {
      ...HOME_ENRICHMENT!.generator,
      homeExclusionRadius: 12,
      homeDominanceRadius: 0,
    },
  };
  const massingPlan = planMassing(nonSyntheticWorld, layer);
  const item = massingPlan.items.find((m) => m.sourceBuildingId === "unknown-under-bridge");
  expect(item).toBeDefined();
  expect(item!.wallHeight).toBeLessThan(14);

  // Without massingPlan, an unknown-height footprint in a non-synthetic world extends to Infinity and blocks the 16 m bridge.
  const bareSafePose = createWorldSafePose(nonSyntheticWorld);
  expect(bareSafePose(0, 40, 0, "car", 16)).toBe(false);

  // With massingPlan, finite massing bounds unblock the 16 m bridge while still blocking ground and wall heights.
  const massingSafePose = createWorldSafePose(nonSyntheticWorld, massingPlan);
  expect(massingSafePose(0, 40, 0, "car", 16)).toBe(true);
  expect(massingSafePose(0, 40, 0, "car", 1)).toBe(false);
  expect(massingSafePose(0, 40, 0, "car", 0.02)).toBe(false);

  const sim = createLifeSimulation(
    nonSyntheticWorld,
    41,
    {
      motorbikeToCarRatio: 1,
      pedestriansPer100m: 0,
    },
    massingPlan,
  );
  try {
    const carRouting = buildRoutingNetwork(
      sim.graph,
      massingSafePose,
      null,
      nonSyntheticWorld,
    ).forKind("car");
    expect(Array.from(carRouting.suitableDir).some((v) => v === 1)).toBe(true);
    let overheadCrossings = 0;
    for (let tick = 0; tick < 600; tick += 1) {
      sim.update(1 / 30, { tier: "high", hour: 12, speed: 1 });
      for (const a of sim.agents) {
        if (a.active && Math.abs(a.x) < 4 && Math.abs(a.z - 40) < 5 && a.y >= 16) {
          overheadCrossings += 1;
        }
      }
    }
    expect(overheadCrossings).toBeGreaterThan(0);
  } finally {
    sim.dispose();
  }

  // Unknown-height parent building with known-height parts replaced by procedural massing: collision uses rendered massing volumes only, matching buildWorldMeshes and rebuild validation.
  const rectPoly = (minX: number, maxX: number, minZ: number, maxZ: number): PolygonGeometry => ({
    type: "Polygon",
    coordinates: [
      [
        [minX, minZ],
        [maxX, minZ],
        [maxX, maxZ],
        [minX, maxZ],
        [minX, minZ],
      ],
    ],
  });
  const partitionedUnknownBuilding: Building = {
    localId: "unknown-parts-under-bridge",
    geometry: rectPoly(-6, 6, 35, 45),
    footprintKind: "footprint",
    wallHeight: 0,
    roofType: "unknown",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "unknown" } },
    parts: [
      {
        localId: "unknown-parts-under-bridge#tall",
        geometry: rectPoly(-6, 0, 35, 45),
        wallHeight: 18,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      },
      {
        localId: "unknown-parts-under-bridge#unknown",
        geometry: rectPoly(0, 5.94, 35, 45),
        wallHeight: 0,
        roofType: "unknown",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "unknown" } },
      },
      {
        localId: "unknown-parts-under-bridge#edge",
        geometry: rectPoly(5.94, 6, 35, 45),
        wallHeight: 10,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      },
    ],
  };
  const worldWithParts: WorldData = {
    ...nonSyntheticWorld,
    buildings: [partitionedUnknownBuilding],
  };
  const partsMassingPlan = planMassing(worldWithParts, layer);
  expect(
    partsMassingPlan.items.filter((m) => m.sourceBuildingId === "unknown-parts-under-bridge"),
  ).toHaveLength(1);
  const partsSafePose = createWorldSafePose(worldWithParts, partsMassingPlan);
  expect(partsSafePose(0, 40, 0, "car", 16)).toBe(true);
  expect(partsSafePose(8.14, 40, 0, "car", 0.02)).toBe(true);
  expect(partsSafePose(0, 40, 0, "car", 1)).toBe(false);

  const mats = new Map<string, THREE.MeshStandardMaterial>();
  const matFactory = (color: string, roughness = 0.82, metalness = 0) => {
    const key = `${color}:${roughness}:${metalness}`;
    let m = mats.get(key);
    if (!m) {
      m = new THREE.MeshStandardMaterial({ color, roughness, metalness });
      mats.set(key, m);
    }
    return m;
  };
  const bundle = buildWorldMeshes(worldWithParts, matFactory, "vi", partsMassingPlan);
  try {
    bundle.setConfidenceVisible(false);
    const coveredRenderedMeshes: THREE.Mesh[] = [];
    const coveredPickProxies: THREE.Mesh[] = [];
    bundle.layers.buildings.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.userData["coveredByMassing"]) {
        if (obj.userData["staticPickProxy"]) {
          coveredPickProxies.push(obj);
        } else {
          coveredRenderedMeshes.push(obj);
        }
      }
    });
    expect(coveredRenderedMeshes.length + coveredPickProxies.length).toBeGreaterThan(0);
    for (const mesh of coveredRenderedMeshes) {
      expect(mesh.visible).toBe(false);
    }
    for (const proxy of coveredPickProxies) {
      expect(proxy.layers.isEnabled(0)).toBe(false);
    }
  } finally {
    bundle.dispose();
    for (const m of mats.values()) m.dispose();
  }

  // Toggling confidence mode switches runtime building collision and routing between procedural massing and revealed canonical parts.
  const toggleSim = createLifeSimulation(
    worldWithParts,
    41,
    {
      motorbikeToCarRatio: 1,
      pedestriansPer100m: 0,
    },
    partsMassingPlan,
  );
  try {
    let normalOverheads = 0;
    for (let tick = 0; tick < 600; tick += 1) {
      toggleSim.update(1 / 30, {
        tier: "high",
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
      for (const a of toggleSim.agents) {
        if (a.active && Math.abs(a.x) < 4 && Math.abs(a.z - 40) < 5 && a.y >= 16) {
          normalOverheads += 1;
        }
      }
    }
    expect(normalOverheads).toBeGreaterThan(0);

    toggleSim.update(0, { tier: "high", hour: 12, speed: 0, hideEstimatedSidewalks: true });
    for (const a of toggleSim.agents) {
      if (a.active) {
        const insideBlockedPart = Math.abs(a.x) < 8 && Math.abs(a.z - 40) < 8;
        expect(insideBlockedPart).toBe(false);
      }
    }

    let confidenceOverheads = 0;
    for (let tick = 0; tick < 300; tick += 1) {
      toggleSim.update(1 / 30, {
        tier: "high",
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: true,
      });
      for (const a of toggleSim.agents) {
        if (a.active && Math.abs(a.x) < 4 && Math.abs(a.z - 40) < 5 && a.y >= 16) {
          confidenceOverheads += 1;
        }
      }
    }
    expect(confidenceOverheads).toBe(0);

    let resumedOverheads = 0;
    for (let tick = 0; tick < 600; tick += 1) {
      toggleSim.update(1 / 30, {
        tier: "high",
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
      for (const a of toggleSim.agents) {
        if (a.active && Math.abs(a.x) < 4 && Math.abs(a.z - 40) < 5 && a.y >= 16) {
          resumedOverheads += 1;
        }
      }
    }
    expect(resumedOverheads).toBeGreaterThan(0);
  } finally {
    toggleSim.dispose();
  }
});

it("holds vehicles upstream of a degree-two connector feeding a short signalized link during red", () => {
  const mkSeg = (id: string, pts: [number, number][], dir: "forward" | "both"): RoadSegment => ({
    ...road(id, pts, 6),
    direction: dir,
    sidewalkWidths: [0, 0],
  });
  const shortSigWorld = world([
    mkSeg(
      "approach-w",
      [
        [-30, 0],
        [-6.5, 0],
      ],
      "forward",
    ),
    mkSeg(
      "short-mid",
      [
        [-6.5, 0],
        [0, 0],
      ],
      "forward",
    ),
    mkSeg(
      "east-out",
      [
        [0, 0],
        [30, 0],
      ],
      "forward",
    ),
    mkSeg(
      "north-s",
      [
        [0, -30],
        [0, 0],
      ],
      "both",
    ),
    mkSeg(
      "south-s",
      [
        [0, 0],
        [0, 30],
      ],
      "both",
    ),
  ]);
  const sig = { centerX: 0, centerZ: 0, innerRadius: 5 };
  const sim = createLifeSimulation(shortSigWorld, 7, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 0,
    signalIntersection: sig,
  });
  try {
    const st = computeSignalApproachState(sim.graph, sig);
    const nodeU = sim.graph.nodes.findIndex((n) => Math.hypot(n.x + 6.5, n.z) < 0.1);
    const nodeS = sim.graph.nodes.findIndex((n) => Math.hypot(n.x, n.z) < 0.1);
    expect(nodeU).toBeGreaterThanOrEqual(0);
    expect(nodeS).toBeGreaterThanOrEqual(0);
    expect(st.graphPhysicalDeg[nodeU]).toBe(2);
    expect(st.signalNode[nodeU]).toBe(0);
    expect(st.signalNode[nodeS]).toBe(1);

    const resolver = createSignalConnectorEntrySResolver(sim.graph, sig, st);
    const net = buildRoutingNetwork(
      sim.graph,
      () => true,
      null,
      shortSigWorld,
      undefined,
      resolver,
    );
    const appEdge = sim.graph.edges.find((e) => e.roadId === "approach-w")!;
    const midEdge = sim.graph.edges.find((e) => e.roadId === "short-mid")!;
    const eastOutEdge = sim.graph.edges.find((e) => e.roadId === "east-out")!;
    const carKr = net.forKind("car");
    const carLink = carKr.transitions[appEdge.id * 2]!.find((l) => l.toDId >> 1 === midEdge.id)!;
    const nextLane = carKr.lanes[midEdge.id * 2]!;
    const nextFromS = carKr.transitions[midEdge.id * 2]?.[0]?.fromS ?? nextLane.stopLineS;
    const nextStopS = Math.max(
      0.1,
      Math.min(nextLane.stopLineS, nextFromS) - LIFE_DIMENSIONS.car.halfLength - 0.25,
    );
    expect(carLink.entryS).toBeGreaterThan(nextStopS + 1e-4);

    let redConnStalls = 0;
    const crossedEastIds = new Set<number>();
    for (let tick = 0; tick < 1200; tick += 1) {
      sim.update(1 / 30, { tier: "high", density: 1, hour: 12, speed: 1 });
      for (const a of sim.agents) {
        if (!a.active || !vehicles.has(a.kind)) continue;
        if (a.junction === nodeU && (a.waitTicks ?? 0) >= 15) {
          redConnStalls += 1;
        }
        if (a.junction === -1 && a.edge === eastOutEdge.id) {
          crossedEastIds.add(a.id);
        }
      }
    }
    expect(redConnStalls).toBe(0);
    expect(crossedEastIds.size).toBeGreaterThan(0);
  } finally {
    sim.dispose();
  }
});

function stormCrossing(southClosed: boolean): WorldData {
  const armLength = 18;
  const mkSurfaceArm = (
    id: string,
    pts: [number, number][],
    width: number,
    baseElevation: number,
    sidewalkQuality: "source_only" | "inferred",
  ): RoadSegment => ({
    ...road(id, pts, width),
    baseElevation,
    sidewalkWidths: southClosed && id === "s-south" ? [0, 0] : [1.5, 1.5],
    provenance: { source: "osm", quality: "source_only" },
    attributes: { sidewalkWidths: { source: "osm", quality: sidewalkQuality } },
  });
  return world([
    mkSurfaceArm(
      "g-west",
      [
        [-armLength, 0],
        [0, 0],
      ],
      6,
      -0.02,
      "source_only",
    ),
    mkSurfaceArm(
      "g-east",
      [
        [0, 0],
        [armLength, 0],
      ],
      6,
      -0.02,
      "source_only",
    ),
    mkSurfaceArm(
      "g-north",
      [
        [0, -armLength],
        [0, 0],
      ],
      9.5,
      -0.02,
      "source_only",
    ),
    mkSurfaceArm(
      "s-south",
      [
        [0, 0],
        [0, armLength],
      ],
      9.5,
      0.102,
      "inferred",
    ),
  ]);
}

it.each([false, true])(
  "routes walkers from the west according to southern sidewalk access (south closed %s)",
  (southClosed) => {
    const stormConfWorld = stormCrossing(southClosed);
    const graph = buildLifeGraph(stormConfWorld);
    const westEdge = graph.edges.find((e) => e.roadId === "g-west")!;
    const eastEdge = graph.edges.find((e) => e.roadId === "g-east")!;
    const southEdge = graph.edges.find((e) => e.roadId === "s-south")!;
    const net = buildRoutingNetwork(graph, () => true, null, stormConfWorld);
    const westTargets = new Set(
      (net.forKind("pedestrian").transitions[westEdge.id * 2] ?? []).map((l) => l.toDId >> 1),
    );
    expect(westTargets.has(eastEdge.id)).toBe(true);
    expect(westTargets.has(southEdge.id)).toBe(!southClosed);
  },
);

function observeWestRedHold(
  hold: { ticks: number },
  phase: ReturnType<typeof resolveTrafficSignalPhase>,
  stationaryAtCrossing: boolean,
): number {
  const precedingTicks = hold.ticks;
  hold.ticks = stationaryAtCrossing && phase.ew === "red" ? precedingTicks + 1 : 0;
  return hold.ticks;
}

it("counts only consecutive stationary red ticks at the west crossing", () => {
  const hold = { ticks: 0 };
  let longest = 0;
  for (let tick = 31; tick > 0; tick--) {
    const phase = resolveTrafficSignalPhase(22 - tick / 30);
    longest = Math.max(longest, observeWestRedHold(hold, phase, true));
  }
  longest = Math.max(longest, observeWestRedHold(hold, resolveTrafficSignalPhase(22), true));
  expect(longest).toBe(0);
  for (let tick = 0; tick < 31; tick++) {
    const phase = resolveTrafficSignalPhase(24 + tick / 30);
    longest = Math.max(longest, observeWestRedHold(hold, phase, true));
  }
  expect(longest).toBe(31);
  expect(observeWestRedHold(hold, resolveTrafficSignalPhase(26), false)).toBe(0);
  expect(observeWestRedHold(hold, resolveTrafficSignalPhase(27), true)).toBe(1);
  expect(observeWestRedHold(hold, resolveTrafficSignalPhase(36), true)).toBe(0);
});
it.each([
  { hideEstimatedSidewalks: true, southClosed: false },
  { hideEstimatedSidewalks: false, southClosed: false },
  { hideEstimatedSidewalks: false, southClosed: true },
])(
  "enables dry-pace crosswalk fallback without signal stalls (hide estimated sidewalks $hideEstimatedSidewalks, south closed $southClosed)",
  ({ hideEstimatedSidewalks, southClosed }) => {
    const stormConfWorld = stormCrossing(southClosed);
    const sig = { centerX: 0, centerZ: 0, innerRadius: 14 };
    const sim = createLifeSimulation(stormConfWorld, 13, {
      motorbikeToCarRatio: 0,
      pedestriansPer100m: 35,
      signalIntersection: sig,
    });
    try {
      const westEdge = sim.graph.edges.find((e) => e.roadId === "g-west")!;
      const eastEdge = sim.graph.edges.find((e) => e.roadId === "g-east")!;
      const southEdge = sim.graph.edges.find((e) => e.roadId === "s-south")!;

      // Walkers heading for the signal travel g-west towards whichever end sits on the junction.
      const signalNode = sim.graph.nodes.find(
        (n) => Math.hypot(n.x - sig.centerX, n.z - sig.centerZ) < 1e-6,
      )!;
      expect([westEdge.from, westEdge.to]).toContain(signalNode.id);
      const approachDirection = westEdge.to === signalNode.id ? 1 : -1;
      const westLane = buildRoutingNetwork(
        sim.graph,
        createWorldSafePose(stormConfWorld),
        null,
        stormConfWorld,
        undefined,
        undefined,
        !hideEstimatedSidewalks,
      ).forKind("pedestrian").lanes[westEdge.id * 2 + (approachDirection < 0 ? 1 : 0)]!;
      const stopS = Math.max(
        0.1,
        westLane.stopLineS - LIFE_DIMENSIONS.pedestrian.halfLength - 0.25,
      );
      const redHolds = new Map<number, { ticks: number; distance: number }>();
      const eastExitDirection = eastEdge.from === signalNode.id ? 1 : -1;
      const southExitDirection = southEdge.from === signalNode.id ? 1 : -1;
      const prev = new Map<number, { tick: number; enteredSignal: boolean }>();
      // A signal hold never advances waitTicks, so stalls are measured from displacement instead.
      const approachAnchor = new Map<number, { x: number; z: number; ticks: number }>();
      const approachIds = new Set<number>();
      let crossedWE = 0;
      let crossedSouth = 0;
      let plannedSouth = 0;
      let stalledWest = 0;
      let longestStationaryTicks = 0;
      let longestRedHoldTicks = 0;
      for (let tick = 0; tick < 2400; tick += 1) {
        const phase = resolveTrafficSignalPhase(sim.clock);
        sim.update(1 / 30, {
          tier: "high",
          density: 1,
          hour: 12,
          speed: 1,
          weather: "storm",
          floodLevel: 0.6,
          hideEstimatedSidewalks,
        });
        for (const a of sim.agents) {
          if (a.kind !== "pedestrian") continue;
          const state = prev.get(a.id);
          const approaching =
            a.active && a.edge === westEdge.id && a.direction === approachDirection;
          const progress = approachDirection > 0 ? a.distance : westEdge.length - a.distance;
          const laneS = (progress / westEdge.length) * westLane.length;
          const atCrossing =
            approaching &&
            a.junction === -1 &&
            (a.committedJunction ?? -1) < 0 &&
            a.plannedTargetEdge === eastEdge.id &&
            Math.abs(laneS - stopS) <= 0.05;
          if (atCrossing) {
            const hold = redHolds.get(a.id);
            if (hold) {
              const stationary = a.speed === 0 && a.distance === hold.distance;
              longestRedHoldTicks = Math.max(
                longestRedHoldTicks,
                observeWestRedHold(hold, phase, stationary),
              );
              hold.distance = a.distance;
            } else {
              redHolds.set(a.id, { ticks: 0, distance: a.distance });
            }
          } else {
            redHolds.delete(a.id);
          }
          if (!approaching) {
            approachAnchor.delete(a.id);
          } else {
            if (laneS >= stopS - 3) approachIds.add(a.id);
            const anchor = approachAnchor.get(a.id);
            if (anchor && Math.hypot(a.x - anchor.x, a.z - anchor.z) < 0.15) {
              anchor.ticks += 1;
              longestStationaryTicks = Math.max(longestStationaryTicks, anchor.ticks);
            } else {
              approachAnchor.set(a.id, { x: a.x, z: a.z, ticks: 0 });
            }
          }
          if (!a.active) {
            prev.delete(a.id);
            continue;
          }
          if (a.edge === westEdge.id && a.junction === -1 && a.plannedTargetEdge === southEdge.id) {
            plannedSouth += 1;
          }
          if (a.edge === westEdge.id && a.junction === -1 && (a.waitTicks ?? 0) >= 300) {
            stalledWest += 1;
          }
          if (approaching && a.junction === -1) {
            prev.set(a.id, { tick, enteredSignal: false });
          } else if (approaching && a.junction === signalNode.id && state?.tick === tick - 1) {
            state.tick = tick;
            state.enteredSignal = true;
          } else {
            prev.delete(a.id);
            if (state?.tick !== tick - 1 || !state.enteredSignal || a.junction !== -1) continue;
            if (a.edge === eastEdge.id && a.direction === eastExitDirection) crossedWE++;
            if (a.edge === southEdge.id && a.direction === southExitDirection) crossedSouth++;
          }
        }
      }
      if (hideEstimatedSidewalks || southClosed) {
        expect(plannedSouth).toBe(0);
        expect(crossedWE).toBeGreaterThan(0);
        expect(longestRedHoldTicks).toBeGreaterThan(30);
      }
      if (!hideEstimatedSidewalks && !southClosed) {
        expect(plannedSouth).toBeGreaterThan(0);
        expect(crossedSouth).toBeGreaterThan(0);
        expect(longestRedHoldTicks).toBe(0);
      }
      expect(stalledWest).toBe(0);
      // The normal red hold is shorter than a full 24-second signal cycle.
      expect(approachIds.size).toBeGreaterThan(0);
      expect(longestStationaryTicks).toBeLessThan(25 * 30);
    } finally {
      sim.dispose();
    }
  },
);

it("preserves a supported walker through both routing switches on a lane, connector and exit fade", () => {
  const segment = (id: string, start: number, end: number): RoadSegment => ({
    ...road(
      id,
      [
        [start, 0],
        [end, 0],
      ],
      8,
    ),
    direction: "both",
    structure: "surface",
    elevationLayer: 0,
    sidewalkWidths: [2, 2],
    provenance: { source: "survey", quality: "verified" },
    attributes: { sidewalkWidths: { source: "survey", quality: "verified" } },
  });
  const sim = createLifeSimulation(world([segment("r0", -20, 0), segment("r1", 0, 20)]), 10, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 6,
  });
  try {
    const walker = sim.agents.find(
      (a) => a.active && a.kind === "pedestrian" && a.edge === 0 && a.plannedTargetEdge === 1,
    );
    if (!walker) throw new Error("Expected a pedestrian with an onward route");
    const roundTrip = () => {
      const before = { ...walker };
      for (const hideEstimatedSidewalks of [true, false]) {
        sim.update(0, { speed: 0, hideEstimatedSidewalks });
        expect(sim.agents[walker.id]).toBe(walker);
        expect(walker).toEqual(before);
      }
    };
    expect(walker.junction).toBe(-1);
    roundTrip();
    for (let tick = 0; tick < 900 && walker.junction < 0; tick++) {
      sim.update(1 / 30, { hour: 8 });
    }
    expect(walker.junction).toBeGreaterThanOrEqual(0);
    expect(walker.committedConnectorLength).toBeGreaterThan(0);
    roundTrip();
    for (let tick = 0; tick < 900 && !walker.ending; tick++) {
      sim.update(1 / 30, { hour: 8 });
    }
    expect(walker.active).toBe(true);
    expect(walker.ending).toBe(true);
    expect(walker.edge).toBe(1);
    expect(walker.transitions).toBe(1);
    roundTrip();
    sim.update(1 / 30, { hour: 8 });
    expect(walker.fade).toBeLessThan(1);
  } finally {
    sim.dispose();
  }
});

it("deactivates or holds fading walkers without sideways jumps when confidence toggles switch routing bundles", () => {
  const fadeRoad: RoadSegment = {
    ...road(
      "fade-road",
      [
        [-55, 0],
        [55, 0],
      ],
      8,
    ),
    sidewalkWidths: [2.4, 2.4],
    provenance: { source: "osm", quality: "verified" },
    attributes: { sidewalkWidths: { source: "osm", quality: "verified" } },
  };
  const baseFadeWorld = world([fadeRoad]);
  const fadeWorld: WorldData = {
    ...baseFadeWorld,
    manifest: { ...baseFadeWorld.manifest, isSynthetic: false },
    buildings: [
      {
        localId: "b-massing-host",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-55, 6.8],
              [55, 6.8],
              [55, 12],
              [-55, 12],
              [-55, 6.8],
            ],
          ],
        },
        footprintKind: "footprint",
        baseElevation: 0,
        wallHeight: 0,
        roofType: "unknown",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "unknown" } },
      },
    ],
  };
  const fadeMassing: MassingPlan = {
    seed: 1,
    skippedSourceBuildingIds: [],
    items: [
      {
        localId: "m-overhang",
        sourceBuildingId: "b-massing-host",
        footprint: {
          type: "Polygon",
          coordinates: [
            [
              [-55, 5.1],
              [55, 5.1],
              [55, 12],
              [-55, 12],
              [-55, 5.1],
            ],
          ],
        },
        position: [0, 8.5],
        levels: 2,
        wallHeight: 6,
        roofType: "flat",
        origin: "estimated_procedural",
      },
    ],
  };
  const sim = createLifeSimulation(fadeWorld, 19, {
    motorbikeToCarRatio: 0,
    pedestriansPer100m: 45,
    coreFocusRadius: 20,
    massingPlan: fadeMassing,
  });
  try {
    const normNet = buildRoutingNetwork(
      sim.graph,
      createWorldSafePose(fadeWorld, fadeMassing),
      20,
      fadeWorld,
    );
    const canonNet = buildRoutingNetwork(sim.graph, createWorldSafePose(fadeWorld), 20, fadeWorld);
    const normZ = normNet.forKind("pedestrian").lanes[0]!.pieces[0]!.p0z;
    const canonZ = canonNet.forKind("pedestrian").lanes[0]!.pieces[0]!.p0z;
    expect(Math.abs(canonZ - normZ)).toBeGreaterThan(0.5);

    let fadingAgentId: number | null = null;
    let prevZ = 0;
    for (let tick = 0; tick < 1200; tick += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: false,
      });
      const fading = sim.agents.find(
        (a) =>
          a.active && a.kind === "pedestrian" && a.ending && a.z > 3.5 && a.x < 52 && a.speed > 0.2,
      );
      if (fading) {
        fadingAgentId = fading.id;
        prevZ = fading.z;
        break;
      }
    }
    expect(fadingAgentId).not.toBeNull();

    for (let tick = 0; tick < 10; tick += 1) {
      sim.update(1 / 30, {
        tier: "high",
        density: 1,
        hour: 12,
        speed: 1,
        hideEstimatedSidewalks: true,
      });
      const cur = sim.agents.find((a) => a.id === fadingAgentId);
      if (cur && cur.active) {
        expect(Math.abs(cur.z - prevZ)).toBeLessThanOrEqual(0.1);
        prevZ = cur.z;
      }
    }
  } finally {
    sim.dispose();
  }
});

it("holds walkers on occupied carriageways instead of despawning during unprotectable junction signal recovery", () => {
  const mkSigRoad = (
    localId: string,
    points: [number, number][],
    width: number,
    sidewalkWidths: [number, number] = [1.5, 1.5],
  ): RoadSegment => ({
    ...road(localId, points, width),
    sidewalkWidths,
    provenance: { source: "survey", quality: "verified" },
    attributes: { sidewalkWidths: { source: "survey", quality: "verified" } },
  });
  const recoveryWorld = world([
    mkSigRoad(
      "west-u",
      [
        [-35, 0],
        [-12, 0],
      ],
      5,
    ),
    mkSigRoad(
      "north-u",
      [
        [-12, -35],
        [-12, 0],
      ],
      8,
      [0.3, 0.3],
    ),
    mkSigRoad(
      "south-u",
      [
        [-12, 0],
        [-12, 35],
      ],
      8,
      [0.3, 0.3],
    ),
    mkSigRoad(
      "short-link",
      [
        [-12, 0],
        [8, 0],
      ],
      5,
    ),
    mkSigRoad(
      "north-s",
      [
        [8, -35],
        [8, 0],
      ],
      5,
      [0.3, 0.3],
    ),
    mkSigRoad(
      "east-s",
      [
        [8, 0],
        [35, 0],
      ],
      5,
    ),
    mkSigRoad(
      "south-s",
      [
        [8, 0],
        [8, 10],
        [-8.6, 10],
        [-8.6, 5.45],
        [-10.6, 5.45],
      ],
      3.7,
      [0.3, 0.3],
    ),
    mkSigRoad(
      "ew-loop",
      [
        [8, 0],
        [20, -10],
        [20, -24],
        [44, -24],
        [44, 16],
        [-9.4, 16],
        [-9.4, 6.0],
        [-10.6, 6.0],
      ],
      5,
      [0.3, 0.3],
    ),
  ]);
  const surf = createRoadSurfaceIndex(recoveryWorld);
  const uNsSurf = createRoadSurfaceIndex(
    world(recoveryWorld.roads.filter((r) => r.localId === "north-u" || r.localId === "south-u")),
  );
  const sim = createLifeSimulation(recoveryWorld, 42, {
    motorbikeToCarRatio: 0.5,
    pedestriansPer100m: 50,
    signalIntersection: { centerX: 8, centerZ: 0, innerRadius: 5 },
  });
  const dims = LIFE_DIMENSIONS.pedestrian;
  const prev = new Map<
    number,
    { active: boolean; ending: boolean; junction: number; x: number; z: number; rot: number }
  >();
  let activeDespawnInJunction = 0;
  let despawnOnCarriageway = 0;
  let heldOnCarriagewayInJunction = 0;
  let vehiclePedOverlaps = 0;
  try {
    for (let f = 0; f < 1800; f += 1) {
      sim.update(1 / 30, { speed: 1, tier: "high", hour: 12, density: 1 });
      const activeVehicles = sim.agents.filter((a) => a.active && vehicles.has(a.kind));
      for (const a of sim.agents) {
        if (a.kind !== "pedestrian") continue;
        const p = prev.get(a.id);
        if (p && p.active && !p.ending && !a.active && p.junction >= 0) {
          activeDespawnInJunction += 1;
          if (
            sampleRoadCarriagewayAxesForBox(
              surf,
              p.x,
              p.z,
              p.rot,
              dims.halfLength,
              dims.halfWidth,
              0.02,
              0,
            ) !== 0
          ) {
            despawnOnCarriageway += 1;
          }
        }
        if (a.active && a.junction >= 0 && a.speed === 0 && a.fade > 0) {
          if (
            sampleRoadCarriagewayAxesForBox(
              uNsSurf,
              a.x,
              a.z,
              a.rotation,
              dims.halfLength,
              dims.halfWidth,
              0.02,
              0,
            ) !== 0
          ) {
            heldOnCarriagewayInJunction += 1;
          }
        }
        if (a.active && a.fade > 0.05) {
          for (const v of activeVehicles) {
            if (Math.hypot(a.x - v.x, a.z - v.z) > 6) continue;
            if (minObbDistance(a, v) === 0) vehiclePedOverlaps += 1;
          }
        }
        prev.set(a.id, {
          active: a.active,
          ending: a.ending,
          junction: a.junction,
          x: a.x,
          z: a.z,
          rot: a.rotation,
        });
      }
    }
    expect(activeDespawnInJunction).toBe(0);
    expect(despawnOnCarriageway).toBe(0);
    expect(heldOnCarriagewayInJunction).toBeGreaterThan(0);
    expect(vehiclePedOverlaps).toBe(0);
  } finally {
    sim.dispose();
  }
}, 20_000);
