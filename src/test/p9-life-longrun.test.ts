import { describe, expect, it } from "vitest";
import { LIFE_DIMENSIONS } from "@/engine/life/dimensions";
import { createLifeSimulation, type LifeKind } from "@/engine/life/simulation";
import type { Lot, Position2, RoadSegment, WorldData } from "@/world/schema";

import { provenance, road, world } from "./fixtures/p9-longrun-world";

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
});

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
