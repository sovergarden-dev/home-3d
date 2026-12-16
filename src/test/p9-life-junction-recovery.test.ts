import {
  buildRoutingNetwork,
  resolveWalkerSurfaceElevation,
  samplePieceChain,
} from "@/engine/life/routing";
import { buildLifeGraph } from "@/engine/life/graph";
import { LIFE_DIMENSIONS } from "@/engine/life/dimensions";
import {
  getCachedRaisedSidewalkElevationIndex,
  getCachedRaisedSidewalks,
  getCachedRoadSurfaceIndex,
  groundSurfaceElevation,
  isElevatedFootprintStepSupported,
  isInterpolatedFootprintSupported,
  isWalkerLaneStepClear,
  roadSurfaceRenderElevation,
  sampleRaisedSidewalkElevation,
  sampleRoadCarriagewayAxesForBox,
  sampleRoadSurfaceElevation,
  sampleWalkerSupportSurface,
  SpatialGrid,
  type WalkerSupportSurface,
} from "@/engine/world/streetStyling";
import { expect, it } from "vitest";
import {
  createLifeSimulation,
  createWalkerSupportChecks,
  createWorldSafePose,
  type LifeAgent,
  type LifeSettings,
  type WalkerSupportContext,
} from "@/engine/life/simulation";
import type { RoadSegment } from "@/world/schema";
import { road, world } from "./fixtures/p9-longrun-world";

function inspectionRoad(
  id: string,
  from: [number, number],
  to: [number, number],
  width: number,
  inferred = false,
): RoadSegment {
  return {
    ...road(id, [from, to], 8),
    structure: "surface",
    sidewalkWidths: [width, width],
    provenance: { source: "osm", quality: "source_only" },
    attributes: { sidewalkWidths: { source: "osm", quality: inferred ? "inferred" : "verified" } },
  };
}

it.each(["closed continuation", "earlier departure"] as const)(
  "reconciles pedestrians on a changed approach with %s",
  (scenario) => {
    const west = inspectionRoad("west", [-50, 0], [0, 0], 1.8);
    const streets =
      scenario === "closed continuation"
        ? [west, inspectionRoad("narrow", [0, 0], [50, 0], 0.2, true)]
        : [
            west,
            inspectionRoad("east", [0, 0], [50, 0], 1.8),
            inspectionRoad("north", [0, 0], [0, 50], 5, true),
          ];
    const sim = createLifeSimulation(world(streets), 10, {
      motorbikeToCarRatio: 1,
      pedestriansPer100m: 18,
    });
    const settings = {
      tier: "high",
      density: 1,
      hour: 12,
      speed: 1,
      hideEstimatedSidewalks: true,
    } as const;
    try {
      sim.update(0, { ...settings, speed: 0 });
      const approaching = sim.agents.filter(
        (a) =>
          a.active && a.kind === "pedestrian" && a.edge === 0 && (a.plannedTargetEdge ?? -1) >= 1,
      );
      const nearOldTurn = () =>
        approaching.find(
          (a) =>
            a.active &&
            a.edge === 0 &&
            a.junction === -1 &&
            (a.plannedTargetEdge ?? -1) >= 1 &&
            a.x > -6.85 &&
            a.x < -6.65,
        );
      for (let tick = 0; tick < 900 && !nearOldTurn(); tick++) sim.update(1 / 30, settings);
      const walker = nearOldTurn();
      if (!walker) throw new Error("No pedestrian approached the original turn");
      const { x, z } = walker;
      sim.update(1 / 30, { ...settings, hideEstimatedSidewalks: false });
      expect(Math.hypot(walker.x - x, walker.z - z)).toBeLessThanOrEqual(7 / 30);
      expect(walker.active && !walker.ending && (walker.plannedTargetEdge ?? -1) < 0).toBe(false);
      expect(walker).toMatchObject({ active: true, ending: true, plannedTargetEdge: -1 });
    } finally {
      sim.dispose();
    }
  },
);

it("fades in place when a replacement perimeter exit falls behind a pedestrian", () => {
  const centerZ = 100 - 0.02 - 4 - 1.25;
  const street = inspectionRoad("tangent", [-40, centerZ], [40, centerZ], 1.98, true);
  const scene = world([street]);
  const sim = createLifeSimulation(scene, 10, {
    coreFocusRadius: 75,
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 30,
  });
  const settings = { tier: "mid", hour: 12, density: 1, speed: 1 } as const;
  const atSixty = () =>
    sim.agents.find(
      (agent) =>
        agent.kind === "pedestrian" &&
        agent.active &&
        !agent.ending &&
        agent.direction === 1 &&
        agent.speed > 0 &&
        agent.distance >= 60 &&
        agent.distance < 61,
    );
  try {
    const hidden = buildRoutingNetwork(
      sim.graph,
      () => true,
      75,
      scene,
      undefined,
      undefined,
      false,
    ).forKind("pedestrian");
    expect(hidden.lanes[0]!.isPerimeterExit).toBe(true);
    expect(hidden.lanes[0]!.exitS).toBeCloseTo(42, 1);
    for (let tick = 0; tick < 2400 && !atSixty(); tick++) sim.update(1 / 30, settings);
    const walker = atSixty();
    if (!walker) throw new Error("No pedestrian reached the outer tangent");
    const { x, z, distance } = walker;
    sim.update(1 / 30, { ...settings, hideEstimatedSidewalks: true });
    expect(Math.hypot(walker.x - x, walker.z - z)).toBeLessThanOrEqual(0.233);
    expect(walker.distance).toBeGreaterThanOrEqual(distance);
    expect(walker).toMatchObject({ active: true, ending: true, plannedTargetEdge: -1 });
  } finally {
    sim.dispose();
  }
});

it("discards a clamped bus entrance beyond its exit and respawns through the inward portal", () => {
  const coreRadius = 75;
  const length = 25;
  const inner = coreRadius + 25 - 5;
  const bridge: RoadSegment = {
    ...inspectionRoad("radial", [inner, 0], [inner + length, 0], 0),
    roadClass: "primary",
    direction: "both",
    structure: "bridge",
    elevationLayer: 1,
    baseElevation: 5,
  };
  const scene = world([bridge]);
  const buses = buildRoutingNetwork(buildLifeGraph(scene), () => true, coreRadius, scene).forKind(
    "bus",
  );
  const outward = buses.lanes.find((lane) => lane.dir === 1)!;
  const inward = buses.lanes.find((lane) => lane.dir === -1)!;
  expect(outward.isPerimeterExit).toBe(true);
  expect(outward.exitS).toBeCloseTo(4.98, 2);
  expect(outward.isPerimeterEntry).toBe(false);
  expect(buses.entryDIds).toEqual([inward.dId]);
  for (const id of buses.entryDIds) {
    const lane = buses.lanes[id]!;
    expect(lane.exitS - lane.portalEntryS).toBeGreaterThan(1);
  }
  const sim = createLifeSimulation(scene, 1, {
    coreFocusRadius: coreRadius,
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 0,
  });
  try {
    const bus = sim.agents.find((agent) => agent.kind === "bus" && agent.active);
    if (!bus) throw new Error("Expected a bus on the inward lane");
    let respawns = 0;
    let movedAfterRespawn = false;
    let maxStep = 0;
    const settings = { tier: "mid", hour: 12, density: 1, speed: 1 } as const;
    for (let tick = 0; tick < 600; tick++) {
      const { active, x, z } = bus;
      sim.update(1 / 30, settings);
      if (!active && bus.active) {
        respawns++;
        expect(bus.direction).toBe(-1);
        expect(bus.distance).toBeCloseTo(length - inward.portalEntryS, 5);
      }
      if (active && bus.active) {
        const travel = Math.hypot(bus.x - x, bus.z - z);
        maxStep = Math.max(maxStep, travel);
        if (respawns > 0 && travel > 0.01) movedAfterRespawn = true;
      }
    }
    expect(respawns).toBeGreaterThan(0);
    expect(movedAfterRespawn).toBe(true);
    expect(maxStep).toBeLessThanOrEqual(0.233);
  } finally {
    sim.dispose();
  }
});

it.each([
  { withStub: false, pedestriansPer100m: 18 },
  { withStub: true, pedestriansPer100m: 18 },
  { withStub: false, pedestriansPer100m: 0.5 },
])(
  "restores pedestrian roster priority at the same tier ($pedestriansPer100m per 100 m, interior stub $withStub)",
  ({ withStub, pedestriansPer100m }) => {
    const coreRadius = withStub ? 50 : null;
    const streets = [inspectionRoad("narrow", [-100, 0], [100, 0], 0.2, true)];
    if (withStub) {
      const length = 5;
      const separation = 12;
      streets.push(inspectionRoad("stub", [0, separation], [length, separation], 1.8));
    }
    const scene = world(streets);
    if (withStub) {
      const graph = buildLifeGraph(scene);
      const normal = buildRoutingNetwork(graph, () => true, coreRadius, scene).forKind(
        "pedestrian",
      );
      const spawnable = normal.spawnableDIds.map((id) => normal.lanes[id]!);
      expect(spawnable.map((lane) => graph.edges[lane.edgeId]!.roadId)).toEqual(["stub", "stub"]);
      for (const lane of spawnable) {
        expect(lane.isPerimeterEntry).toBe(false);
        expect(lane.isPerimeterExit).toBe(false);
        expect(lane.length - lane.trimStart - lane.trimEnd).toBeCloseTo(0.5, 6);
      }
    }
    const sim = createLifeSimulation(scene, 12, {
      motorbikeToCarRatio: 1,
      pedestriansPer100m,
      ...(coreRadius === null ? {} : { coreFocusRadius: coreRadius }),
    });
    const settings = {
      tier: "mid",
      hour: 12,
      speed: 1,
      density: 1,
      hideEstimatedSidewalks: true,
    } as const;
    try {
      const vehicles = sim.agents.filter(
        (agent) => agent.active && (agent.kind === "motorbike" || agent.kind === "car"),
      );
      expect(vehicles.length).toBeGreaterThan(0);
      expect(sim.agents.some((agent) => agent.active && agent.kind === "pedestrian")).toBe(false);
      const hidden = buildRoutingNetwork(
        sim.graph,
        () => true,
        coreRadius,
        scene,
        undefined,
        undefined,
        false,
      ).forKind("pedestrian");
      expect(hidden.spawnableDIds.filter((id) => hidden.lanes[id]!.edgeId === 0)).toHaveLength(2);
      const kinds = vehicles.map((vehicle) => vehicle.kind);
      const vehicleIds = vehicles.map((vehicle) => vehicle.id);
      if (pedestriansPer100m === 0.5) {
        expect(sim.agents.length).toBeGreaterThanOrEqual(3);
        expect(sim.agents.filter((agent) => agent.kind === "pedestrian")).toHaveLength(0);
      }
      sim.update(1 / 30, settings);
      for (const [i, vehicle] of vehicles.entries()) {
        expect(vehicle.active).toBe(true);
        expect(vehicle.kind).toBe(kinds[i]);
      }
      const walkers = sim.agents.filter((agent) => agent.active && agent.kind === "pedestrian");
      expect(walkers.length).toBeGreaterThan(0);
      if (pedestriansPer100m === 0.5) expect(walkers).toHaveLength(1);
      const positions = walkers.map((agent) => agent.x);
      for (let tick = 0; tick < 120; tick++) sim.update(1 / 30, settings);
      expect(
        walkers.some((agent, i) => agent.active && Math.abs(agent.x - positions[i]!) > 0.2),
      ).toBe(true);
      expect(vehicles.map((vehicle) => vehicle.id)).toEqual(vehicleIds);
      for (const vehicle of vehicles) expect(sim.agents[vehicle.id]).toBe(vehicle);
    } finally {
      sim.dispose();
    }
  },
);

it("recovers bridge pedestrians after a tier change with only a short perimeter stub", () => {
  const bridge: RoadSegment = {
    ...inspectionRoad("bridge", [-60, 0], [60, 0], 1.5, true),
    structure: "bridge",
    elevationLayer: 1,
    baseElevation: 5,
  };
  const stub = inspectionRoad("stub", [44, 12], [49, 12], 1.8);
  const scene = world([bridge, stub]);
  const sim = createLifeSimulation(scene, 29, {
    coreFocusRadius: 50,
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 18,
  });
  const settings = { tier: "low", speed: 1, density: 1, hour: 12 } as const;
  const walkers = () => sim.agents.filter((a) => a.kind === "pedestrian" && a.active);
  try {
    const hidden = buildRoutingNetwork(
      sim.graph,
      () => true,
      50,
      scene,
      undefined,
      undefined,
      false,
    ).forKind("pedestrian");
    expect(hidden.spawnableDIds.length).toBeGreaterThan(0);
    sim.update(0, { ...settings, speed: 0, hideEstimatedSidewalks: true });
    expect(walkers()).toHaveLength(0);
    const vehicle = sim.agents.find(
      (a) => a.active && ["car", "motorbike", "bus"].includes(a.kind),
    );
    if (!vehicle) throw new Error("Expected traffic on the bridge");
    const kind = vehicle.kind;
    sim.update(1 / 30, settings);
    expect(sim.agents[vehicle.id]).toBe(vehicle);
    expect(vehicle.active).toBe(true);
    expect(vehicle.kind).toBe(kind);
    expect(walkers().some((a) => a.edge === 0 && a.y > 4)).toBe(true);
  } finally {
    sim.dispose();
  }
});

it("restores pedestrians after an inspection on a street without perimeter entrances", () => {
  const street = road(
    "interior",
    [
      [-50, 0],
      [50, 0],
    ],
    8,
  );
  const scene = world([
    {
      ...street,
      direction: "both",
      sidewalkWidths: [3, 3],
      provenance: { source: "osm", quality: "source_only" },
      attributes: { sidewalkWidths: { source: "osm", quality: "inferred" } },
    },
  ]);
  const sim = createLifeSimulation(scene, 12, {
    coreFocusRadius: 200,
    motorbikeToCarRatio: 5,
    pedestriansPer100m: 18,
  });
  const step = (hideEstimatedSidewalks: boolean, speed: 0 | 1) =>
    sim.update(1 / 30, {
      tier: "high",
      density: 1,
      hour: 12,
      weather: "sunny",
      speed,
      hideEstimatedSidewalks,
    });
  const walkers = () => sim.agents.filter((agent) => agent.active && agent.kind === "pedestrian");

  try {
    for (let tick = 0; tick < 90; tick++) step(false, 1);
    const initial = walkers();
    expect(initial.length).toBeGreaterThan(0);
    for (let pass = 0; pass < 2; pass++) {
      step(true, 0);
      step(false, 0);
      for (let tick = 0; tick < 90; tick++) step(false, 1);
      const resumed = walkers();
      expect(resumed.length).toBe(initial.length);
      const positions = resumed.map((agent) => agent.x);
      for (let tick = 0; tick < 30; tick++) step(false, 1);
      expect(resumed.some((agent, i) => Math.abs(agent.x - positions[i]!) > 0.2)).toBe(true);
    }
  } finally {
    sim.dispose();
  }
});

it("reactivates mobile animals after either sidewalk change on an interior street", () => {
  const scene = world([inspectionRoad("interior", [-150, 0], [150, 0], 3, true)]);
  const sim = createLifeSimulation(scene, 12, {
    coreFocusRadius: 200,
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 0,
  });
  const settings = { tier: "mid", hour: 12, density: 1, speed: 1 } as const;
  try {
    const animals = sim.agents.filter(
      (agent) => agent.active && ["dog", "cat", "chicken"].includes(agent.kind),
    );
    expect(new Set(animals.map((agent) => agent.kind))).toEqual(new Set(["dog", "cat", "chicken"]));
    for (const hideEstimatedSidewalks of [true, false]) {
      const next = { ...settings, hideEstimatedSidewalks };
      sim.update(0, { ...next, speed: 0 });
      expect(animals.every((agent) => !agent.active)).toBe(true);
      sim.update(1 / 30, next);
      expect(animals.every((agent) => agent.active)).toBe(true);
      const positions = animals.map((agent) => agent.x);
      for (let tick = 0; tick < 60; tick++) sim.update(1 / 30, next);
      for (const [i, animal] of animals.entries()) {
        expect(sim.agents[animal.id]).toBe(animal);
        expect(Math.abs(animal.x - positions[i]!)).toBeGreaterThan(0.2);
      }
    }
  } finally {
    sim.dispose();
  }
});

it("preserves finite active poses through mixed-width junctions and visibility changes", () => {
  const block = 12;
  const streets = [
    road(
      "west",
      [
        [-block * 2, 0],
        [-block, 0],
        [0, 0],
      ],
      7,
    ),
    road(
      "east",
      [
        [0, 0],
        [block, 0],
        [block * 2, block],
      ],
      3,
    ),
    road(
      "spur",
      [
        [0, 0],
        [0, -block],
      ],
      2,
    ),
    road(
      "north",
      [
        [0, 0],
        [-block, block],
        [0, block * 2],
      ],
      8,
    ),
    road(
      "return",
      [
        [0, block * 2],
        [block * 2, block],
      ],
      4,
    ),
  ];
  const linedStreets = streets.map((street, i) => ({
    ...street,
    direction: "both" as const,
    structure: "surface" as const,
    roadClass: "residential" as const,
    elevationLayer: 0,
    baseElevation: 0,
    sidewalkWidths: [i % 2 === 0 ? 2 : 0, i % 2 === 0 ? 0 : 2] as [number, number],
  }));
  const simulation = createLifeSimulation(world(linedStreets), 18, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 12,
  });
  try {
    const moving = { speed: 1, density: 1, hour: 12, hideEstimatedSidewalks: true } as const;
    const pausedWalkers = new Map<LifeAgent, { x: number; z: number }>();
    let resumedWalking = false;
    const updateFrame = (settings: LifeSettings) => {
      const steps = settings.visible === false ? 1 : 3;
      for (let step = 0; step < steps; step++) {
        simulation.update(0.1 / steps, settings);
        for (const agent of simulation.agents) {
          const { active, x, y, z, rotation } = agent;
          if (active && ![x, y, z, rotation].every(Number.isFinite)) {
            throw new Error(`Non-finite active pose for ${agent.kind} ${agent.id}`);
          }
          const start = pausedWalkers.get(agent);
          if (!start) continue;
          if (!active || agent.ending || agent.kind !== "pedestrian") {
            pausedWalkers.delete(agent);
          } else if (agent.speed > 0 && Math.hypot(x - start.x, z - start.z) > 0.2) {
            resumedWalking = true;
          }
        }
      }
    };
    let ticks = 0;
    do {
      updateFrame(moving);
      ticks++;
    } while (
      ticks < 600 &&
      !simulation.agents.some((agent) => agent.active && agent.kind === "pedestrian")
    );
    const active = simulation.agents.filter((agent) => agent.active);
    expect(active.some((agent) => agent.kind === "pedestrian")).toBe(true);

    const walker = active.find((agent) => agent.kind === "pedestrian")!;
    const snapshot = [walker.x, walker.z];
    updateFrame({ ...moving, hideEstimatedSidewalks: false, visible: false });
    expect([walker.x, walker.z]).toEqual(snapshot);
    const restored = { ...moving, hideEstimatedSidewalks: false };
    for (let frame = 0; frame < 60; frame++) updateFrame(restored);
    for (let frame = 0; frame < 60; frame++) updateFrame(moving);
    expect(simulation.agents.every(({ x, z }) => Number.isFinite(x) && Number.isFinite(z))).toBe(
      true,
    );
    const before = active.map(({ x, z }) => [x, z]);
    updateFrame({ ...moving, visible: false });
    expect(active.map(({ x, z }) => [x, z])).toEqual(before);
    for (const agent of simulation.agents) {
      if (agent.active && !agent.ending && agent.kind === "pedestrian") {
        pausedWalkers.set(agent, { x: agent.x, z: agent.z });
      }
    }
    expect(pausedWalkers.size).toBeGreaterThan(0);
    for (let tick = 0; tick < 120; tick++) updateFrame(moving);
    expect(resumedWalking).toBe(true);
    expect(
      active.some(
        (agent, i) => agent.active && (agent.x !== before[i]![0] || agent.z !== before[i]![1]),
      ),
    ).toBe(true);
  } finally {
    simulation.dispose();
  }
});

it("ranks a rounded bridge sidewalk by its original deck at a shared carriageway boundary", () => {
  const upper: RoadSegment = {
    ...inspectionRoad("upper", [-20, 0], [20, 0], 0),
    structure: "bridge",
    elevationLayer: 1,
    baseElevation: 4.9996,
    sidewalkWidths: [1.5, 0],
  };
  const lower: RoadSegment = {
    ...inspectionRoad("lower", [-20, 9.5], [20, 9.5], 0),
    structure: "bridge",
    elevationLayer: 1,
    baseElevation: 4.6,
  };
  const index = getCachedRoadSurfaceIndex(world([upper, lower]));
  const expected = 4.7999;
  const top = sampleRoadSurfaceElevation(index, 0, 5.5, expected, 1);
  expect(top).toBeCloseTo(5.1, 8);
  const boundary = sampleWalkerSupportSurface(null, index, 0, 5.5, expected, 1);
  expect(boundary).toMatchObject({ kind: "bridgeSidewalk", deckY: 4.9996, surfaceY: top });
  expect(boundary?.agentY).toBeCloseTo(5.104, 8);
  expect(sampleWalkerSupportSurface(null, index, 0, 5, expected, 1)).toMatchObject({
    kind: "bridgeSidewalk",
    deckY: 4.9996,
    surfaceY: 5.1,
  });
  expect(sampleWalkerSupportSurface(null, index, 0, 5.5, 4.7997, 1)).toMatchObject({
    kind: "carriageway",
    deckY: 4.6,
  });
});

it.each([
  { separation: 9, height: 1, blocked: true },
  { separation: 9, height: 10, blocked: false },
  { separation: 9, height: 0, blocked: false },
  { separation: 8.8, height: 0, blocked: true },
  { separation: 8.8, height: -1, blocked: false },
])(
  "checks a same-layer road at $height m with $separation m between centerlines",
  ({ separation, height, blocked }) => {
    const lower: RoadSegment = {
      ...inspectionRoad("lower", [-40, 0], [40, 0], 0),
      elevationLayer: 0,
      baseElevation: 0,
    };
    const adjacent: RoadSegment = {
      ...inspectionRoad("adjacent", [-40, separation], [40, separation], 0),
      elevationLayer: 0,
      baseElevation: height,
    };
    const scene = world([lower, adjacent]);
    const graph = buildLifeGraph(scene);
    const walkers = buildRoutingNetwork(graph, () => true, null, scene).forKind("pedestrian");
    const forward = graph.edges.find((edge) => edge.roadId === lower.localId)!.id * 2;
    expect(walkers.suitableDir[forward]).toBe(1);
    const offset = walkers.lanes[forward]!.offset;
    if (blocked) {
      expect(offset + LIFE_DIMENSIONS.pedestrian.halfWidth).toBeLessThanOrEqual(separation - 4);
    } else {
      expect(offset).toBeCloseTo(5.25, 6);
    }
  },
);

it.each(
  [
    { height: 1, inferred: false, includeEstimated: true, blocked: true },
    { height: 1, inferred: false, includeEstimated: false, blocked: true },
    { height: 1, inferred: true, includeEstimated: true, blocked: true },
    { height: 1, inferred: true, includeEstimated: false, blocked: false },
    { height: 2.1, inferred: false, includeEstimated: true, blocked: false },
    { height: 10, inferred: false, includeEstimated: true, blocked: false },
  ].flatMap((scenario) => [
    { ...scenario, structure: "bridge" as const, elevationLayer: 1 },
    { ...scenario, structure: "surface" as const, elevationLayer: 1 },
    { ...scenario, structure: "surface" as const, elevationLayer: 0 },
  ]),
)(
  "checks a facing $structure sidewalk on layer $elevationLayer at $height m (inferred $inferred, included estimates $includeEstimated)",
  ({ structure, elevationLayer, height, inferred, includeEstimated, blocked }) => {
    const lower = inspectionRoad("lower", [-40, 0], [40, 0], 0);
    const upper: RoadSegment = {
      ...inspectionRoad("upper", [-40, 10.5], [40, 10.5], 0, inferred),
      structure,
      elevationLayer,
      baseElevation: height,
      sidewalkWidths: [0, 1.5],
    };
    const scene = world([lower, upper]);
    const graph = buildLifeGraph(scene);
    const walkers = buildRoutingNetwork(
      graph,
      () => true,
      null,
      scene,
      undefined,
      undefined,
      includeEstimated,
    ).forKind("pedestrian");
    const forward = graph.edges.find((edge) => edge.roadId === lower.localId)!.id * 2;
    expect(walkers.suitableDir[forward]).toBe(1);
    const offset = walkers.lanes[forward]!.offset;
    if (blocked) {
      expect(offset + LIFE_DIMENSIONS.pedestrian.halfWidth).toBeLessThanOrEqual(5);
    } else {
      expect(offset).toBeCloseTo(5.25, 6);
    }
  },
);

it("uses the local ramp height across the swept footprint and permits its own support", () => {
  const scene = world([
    {
      ...inspectionRoad("approach", [-20, 0], [0, 0], 1.8),
      elevationLayer: 1,
      baseElevation: 2.1,
    },
    {
      ...inspectionRoad("crossing", [0, -20], [0, 20], 0),
      elevationLayer: 1,
      baseElevation: 2.1,
    },
  ]);
  const run = getCachedRaisedSidewalks(scene).runs.find(
    (candidate) => candidate.roadId === "approach" && candidate.side === 1,
  );
  if (!run || run.endRampMetres <= 0) throw new Error("Expected a crossing ramp");
  const sw = getCachedRaisedSidewalkElevationIndex(scene);
  const rs = getCachedRoadSurfaceIndex(scene);
  const toe = run.points.at(-1)!.inner[0];
  const start = { x: toe - 1, z: 5, tx: 1, tz: 0 };
  const clear = (distance: number, deckY: number, layer: number) =>
    isWalkerLaneStepClear(
      sw,
      rs,
      start,
      { ...start, x: toe - distance },
      0.2,
      0.2,
      deckY,
      layer,
      false,
    );
  expect(clear(0.65, 0.02, 0)).toBe(true);
  expect(clear(0.45, 0.02, 0)).toBe(false);
  expect(clear(0.45, 2.1, 1)).toBe(true);
});

it.each(["residential", "primary"] as const)(
  "sweeps the trimmed pedestrian connector into a %s arm beneath a narrow bridge",
  (outgoingClass) => {
    const incoming: RoadSegment = {
      ...inspectionRoad("incoming", [-80, 0], [0, 0], 0),
      roadClass: "residential",
    };
    const outgoing: RoadSegment = {
      ...inspectionRoad("outgoing", [0, 0], [80, 0], 0),
      roadClass: outgoingClass,
    };
    const spur = inspectionRoad("spur", [0, 0], [0, -80], 0);
    const arms = [incoming, outgoing, spur];
    for (const arm of arms) delete arm.baseElevation;
    const bridge: RoadSegment = {
      ...inspectionRoad("crossing", [-3.75, -20], [-3.75, 20], 0),
      carriagewayWidth: 2.4,
      roadClass: "alley",
      structure: "bridge",
      elevationLayer: 1,
    };
    const targets = (crossing?: RoadSegment) => {
      const scene = world(crossing ? [...arms, crossing] : arms);
      const graph = buildLifeGraph(scene);
      const walkers = buildRoutingNetwork(graph, () => true, 30, scene).forKind("pedestrian");
      const from = graph.edges.find((edge) => edge.roadId === incoming.localId)!.id * 2;
      const to = graph.edges.find((edge) => edge.roadId === outgoing.localId)!.id * 2;
      expect(walkers.suitableDir[from]).toBe(1);
      expect(walkers.suitableDir[to]).toBe(1);
      expect(walkers.lanes[to]!.isPerimeterExit).toBe(true);
      expect(walkers.lanes[from]!.trimEnd - LIFE_DIMENSIONS.pedestrian.halfLength).toBeGreaterThan(
        4.95,
      );
      return walkers.transitions[from]!.map((link) => graph.edges[link.toDId >> 1]!.roadId);
    };
    const baseline = targets();
    expect(baseline).toContain(outgoing.localId);
    expect(targets({ ...bridge, baseElevation: 2 })).not.toContain(outgoing.localId);
    expect(targets({ ...bridge, baseElevation: 10 })).toEqual(baseline);
    delete bridge.structure;
    delete bridge.baseElevation;
    expect(targets(bridge)).toEqual(baseline);
  },
);

it("preserves filtered hull occupancy across nested queries with different boxes", () => {
  const scene = world([
    { ...inspectionRoad("west", [-12, 0], [0, 0], 0), baseElevation: 0 },
    { ...inspectionRoad("turn", [0, 0], [0, 12], 0), baseElevation: 0 },
    {
      ...inspectionRoad("cover", [-12, -2], [12, -2], 0),
      carriagewayWidth: 2,
      baseElevation: 0.75,
    },
  ]);
  const index = getCachedRoadSurfaceIndex(scene);
  const mask = (deck: number) =>
    sampleRoadCarriagewayAxesForBox(index, 1, -2, Math.PI / 6, 0.2, 0.2, deck, 0, () => {
      expect(sampleRoadCarriagewayAxesForBox(index, -8, 0, 0, 0.2, 0.2, 0, 0)).toBe(2);
      return null;
    });
  expect(mask(0.249)).toBe(3);
  expect(mask(0.25)).toBe(2);
  expect(mask(0.249)).toBe(3);
  expect(sampleRoadCarriagewayAxesForBox(index, -8, 0, 0, 0.004, 0.005, 0, 0)).toBe(0);
  expect(sampleRoadCarriagewayAxesForBox(index, -8, 0, 0, 0.006, 0.005, 0, 0)).toBe(2);
});

it("reuses caller-owned support buffers without clobbering concurrent or missed grid queries", () => {
  const grid = new SpatialGrid<string>(4);
  grid.insert(0, 0, 2, 2, "cell");
  const missA = grid.queryXZ(50, 50);
  const missB = grid.queryXZ(-50, -50);
  expect(missA).toBe(missB);
  expect(Object.isFrozen(missA)).toBe(true);
  expect(missA).toHaveLength(0);
  expect(grid.queryXZ(1, 1)).toEqual(["cell"]);

  const scene = world([
    { ...inspectionRoad("base", [-12, 0], [12, 0], 1.5), baseElevation: 0 },
    {
      ...inspectionRoad("upper", [-12, 0], [12, 0], 0),
      structure: "bridge",
      elevationLayer: 1,
      baseElevation: 5,
    },
  ]);
  const swIdx = getCachedRaisedSidewalkElevationIndex(scene);
  const rsIdx = getCachedRoadSurfaceIndex(scene);
  const baseRoadY = roadSurfaceRenderElevation(scene.roads[0]!);
  const upperRoadY = roadSurfaceRenderElevation(scene.roads[1]!);

  const surfaceA: WalkerSupportSurface = {
    kind: "carriageway",
    deckY: 0,
    surfaceY: 0,
    agentY: 0,
    slopeX: 0,
    slopeZ: 0,
  };
  const surfaceB: WalkerSupportSurface = {
    kind: "carriageway",
    deckY: 0,
    surfaceY: 0,
    agentY: 0,
    slopeX: 0,
    slopeZ: 0,
  };
  const sidewalkHit = sampleWalkerSupportSurface(
    swIdx,
    rsIdx,
    0,
    4.75,
    baseRoadY,
    0,
    true,
    surfaceA,
  );
  const bridgeHit = sampleWalkerSupportSurface(swIdx, rsIdx, 0, 0, upperRoadY, 1, true, surfaceB);
  expect(sidewalkHit).toBe(surfaceA);
  expect(bridgeHit).toBe(surfaceB);
  expect(surfaceA.kind).toBe("sidewalk");
  expect(surfaceB.kind).toBe("carriageway");
  expect(surfaceB.agentY - surfaceA.agentY).toBeGreaterThan(4.5);

  const outA = { deckY: 0, agentY: 0 };
  const outB = { deckY: 0, agentY: 0 };
  const groundY = groundSurfaceElevation(rsIdx);
  const swElev = resolveWalkerSurfaceElevation(
    0,
    4.75,
    baseRoadY,
    0,
    false,
    swIdx,
    rsIdx,
    groundY,
    true,
    outA,
  );
  const bareElev = resolveWalkerSurfaceElevation(
    0,
    30,
    baseRoadY,
    0,
    false,
    swIdx,
    rsIdx,
    groundY,
    true,
    outB,
  );
  expect(swElev).toBe(outA);
  expect(bareElev).toBe(outB);
  expect(outA.agentY).toBeCloseTo(surfaceA.agentY, 6);
  expect(outB.deckY).toBeCloseTo(groundY, 6);
  expect(outA.agentY).not.toBeCloseTo(outB.agentY, 3);
  const raisedFallback = resolveWalkerSurfaceElevation(
    0,
    30,
    upperRoadY,
    1,
    true,
    swIdx,
    rsIdx,
    groundY,
    true,
    outB,
  );
  expect(raisedFallback).toBe(outB);
  expect(outB.deckY).toBeCloseTo(upperRoadY, 6);
  expect(outA.agentY).toBeCloseTo(surfaceA.agentY, 6);
});

it.each([false, true])(
  "keeps pedestrian lanes on both levels of a grade-separated crossing (inferred lower widths %s)",
  (inferred) => {
    const streets = [
      road(
        "underpass",
        [
          [-40, 0],
          [40, 0],
        ],
        8,
      ),
      road(
        "overpass",
        [
          [0, -40],
          [0, 40],
        ],
        8,
      ),
    ].map((street, index) => ({
      ...street,
      direction: "both" as const,
      structure: index === 1 ? ("bridge" as const) : ("surface" as const),
      elevationLayer: index,
      baseElevation: index * 10,
      sidewalkWidths: [1.5, 1.5] as [number, number],
    }));
    const lower: RoadSegment = { ...streets[0]!, roadClass: "secondary" };
    if (inferred) delete lower.sidewalkWidths;
    const scene = world([lower, streets[1]!]);
    const surfaceIndex = getCachedRoadSurfaceIndex(scene);
    const bridge = streets[1]!;
    const cx = bridge.polylineENU[0]![0];
    const cz = lower.polylineENU[0]![1];
    const { halfLength, halfWidth } = LIFE_DIMENSIONS.pedestrian;
    const maskAt = (street: RoadSegment) =>
      sampleRoadCarriagewayAxesForBox(
        surfaceIndex,
        cx,
        cz,
        0,
        halfLength,
        halfWidth,
        roadSurfaceRenderElevation(street),
        street.elevationLayer,
      );
    for (let pass = 0; pass < 8; pass++) {
      let resolvedStrips = 0;
      const lowerMask = sampleRoadCarriagewayAxesForBox(
        surfaceIndex,
        cx,
        cz,
        0,
        halfLength,
        halfWidth,
        roadSurfaceRenderElevation(lower),
        lower.elevationLayer,
        () => {
          resolvedStrips++;
          expect(maskAt(bridge)).toBe(1);
          return null;
        },
      );
      expect(lowerMask).toBe(2);
      expect(resolvedStrips).toBe(1);
      expect(maskAt(bridge)).toBe(1);
    }
    const graph = buildLifeGraph(scene);
    const { suitableDir } = buildRoutingNetwork(graph, () => true, 0.3, scene).forKind(
      "pedestrian",
    );
    expect(Array.from(suitableDir)).toEqual([1, 1, 1, 1]);
    expect(graph.edges[0]!.inferredSidewalk).toBe(inferred);
    const sidewalks = getCachedRaisedSidewalkElevationIndex(scene);
    for (const z of [-4.75, 4.75]) {
      expect(sampleRaisedSidewalkElevation(sidewalks, 0, z, 0, 0)).toBeCloseTo(0.14, 6);
    }

    const blocked = world([lower, { ...streets[1]!, baseElevation: 2 }]);
    const blockedNetwork = buildRoutingNetwork(buildLifeGraph(blocked), () => true, 0.3, blocked);
    expect(Array.from(blockedNetwork.forKind("pedestrian").suitableDir.slice(0, 2))).toEqual([
      0, 0,
    ]);
    const hidden = (model: typeof scene) =>
      Array.from(
        buildRoutingNetwork(
          buildLifeGraph(model),
          () => true,
          0.3,
          model,
          undefined,
          undefined,
          false,
        )
          .forKind("pedestrian")
          .suitableDir.slice(0, 2),
      );
    expect(hidden(scene)).toEqual([1, 1]);
    expect(hidden(blocked)).toEqual([0, 0]);
    const bare = inspectionRoad(lower.localId, [-40, 0], [40, 0], 0, inferred);
    for (const [height, expected] of [
      [10, [1, 1]],
      [2, [0, 0]],
    ] as const) {
      const crossing = world([
        { ...bare, roadClass: lower.roadClass, baseElevation: 0 },
        { ...streets[1]!, baseElevation: height },
      ]);
      const network = buildRoutingNetwork(buildLifeGraph(crossing), () => true, 0.3, crossing);
      expect(Array.from(network.forKind("pedestrian").suitableDir.slice(0, 2))).toEqual(expected);
      expect(hidden(crossing)).toEqual(expected);
      const narrowBridge: RoadSegment = {
        ...crossing.roads[1]!,
        carriagewayWidth: 2.4,
        polylineENU: bridge.polylineENU.map(([x, z]): [number, number] => [x + 1.25, z]),
      };
      const betweenProbes = world([crossing.roads[0]!, narrowBridge]);
      const betweenGraph = buildLifeGraph(betweenProbes);
      const betweenNetwork = buildRoutingNetwork(
        betweenGraph,
        createWorldSafePose(betweenProbes),
        0.3,
        betweenProbes,
      );
      expect(Array.from(betweenNetwork.forKind("pedestrian").suitableDir.slice(0, 2))).toEqual(
        expected,
      );
      expect(hidden(betweenProbes)).toEqual(expected);
    }
    if (!inferred) {
      const oneSided: RoadSegment = {
        ...lower,
        sidewalkWidths: [1.5, 0],
        attributes: { sidewalkWidths: { source: "osm", quality: "verified" } },
      };
      for (const height of [10, 2]) {
        const model = world([oneSided, { ...streets[1]!, baseElevation: height }]);
        const visible = buildRoutingNetwork(buildLifeGraph(model), () => true, 0.3, model);
        const expected = height === 10 ? 1 : 0;
        expect(visible.forKind("pedestrian").suitableDir[1]).toBe(expected);
        expect(hidden(model)[1]).toBe(expected);
      }
    }
  },
);

it.each([
  { elevation: 0.42, jump: 0.576, suitable: 0 },
  { elevation: 0, jump: 0.156, suitable: 1 },
])(
  "checks fallback continuity beside a parallel sidewalk at $elevation m",
  ({ elevation, jump, suitable }) => {
    const scene = world([
      { ...inspectionRoad("lower", [-24, 0], [24, 0], 1.8, true), baseElevation: 0.02 },
      { ...inspectionRoad("parallel", [-8, 10], [8, 10], 1.8), baseElevation: elevation },
    ]);
    const sidewalks = getCachedRaisedSidewalkElevationIndex(scene);
    const surfaces = getCachedRoadSurfaceIndex(scene);
    const heightAt = (x: number) =>
      resolveWalkerSurfaceElevation(x, 5.25, 0.02, 0, false, sidewalks, surfaces, undefined, false)
        .agentY;
    expect(heightAt(-10)).toBeCloseTo(-0.016, 6);
    expect(heightAt(0) - heightAt(-10)).toBeCloseTo(jump, 6);
    const routing = buildRoutingNetwork(
      buildLifeGraph(scene),
      () => true,
      null,
      scene,
      undefined,
      undefined,
      false,
    ).forKind("pedestrian");
    expect(routing.suitableDir[0]).toBe(suitable);
    expect(routing.suitableDir[1]).toBe(1);
    expect(
      isInterpolatedFootprintSupported(
        sidewalks,
        surfaces,
        { x: -10, z: 5.25, tx: 1, tz: 0 },
        { x: 0, z: 5.25, tx: 1, tz: 0 },
        0.24,
        0.28,
        () => ({ y: 0.02, layer: 0 }),
        false,
        false,
      ),
    ).toBe(suitable === 1);
  },
);

it.each([
  { roadClass: "residential", floor: -0.014, deck: 0.16 },
  { roadClass: "primary", floor: -0.002, deck: 0.172 },
] as const)(
  "aligns the $roadClass ground plane with an implicit curb beside a hidden sidewalk",
  ({ roadClass, floor, deck }) => {
    const scene = world([
      { ...inspectionRoad("main", [-40, 0], [40, 0], 1.8, true), roadClass },
      { ...inspectionRoad("side", [-8, 10], [8, 10], 1.8), roadClass },
    ]);
    const rs = getCachedRoadSurfaceIndex(scene);
    const sw = getCachedRaisedSidewalkElevationIndex(scene);
    const expected = roadSurfaceRenderElevation(scene.roads[0]!);
    const agentY = (x: number) =>
      resolveWalkerSurfaceElevation(x, 5.25, expected, 0, false, sw, rs, undefined, false).agentY;
    expect(groundSurfaceElevation(rs)).toBeCloseTo(floor, 8);
    expect(agentY(-9)).toBeCloseTo(floor + 0.004, 8);
    expect(agentY(-7)).toBeCloseTo(deck, 8);
    expect(agentY(-7) - agentY(-9)).toBeLessThanOrEqual(0.17);
    const walkers = buildRoutingNetwork(
      buildLifeGraph(scene),
      () => true,
      null,
      scene,
      undefined,
      undefined,
      false,
    ).forKind("pedestrian");
    expect(walkers.suitableDir[0]).toBe(1);
  },
);

it.each([
  { ownerY: 0.014, jump: 0.17, suitable: 1 },
  { ownerY: 0.02, jump: 0.176, suitable: 0 },
  { ownerY: 0.04, jump: 0.196, suitable: 0 },
  { ownerY: 0.09, jump: 0.246, suitable: 0 },
])(
  "compares the neighboring curb with the bare ground underfoot ($jump m step)",
  ({ ownerY, jump, suitable }) => {
    const span = 40;
    const run = 8;
    const separation = 10;
    const main = {
      ...inspectionRoad("main", [-span, 0], [span, 0], 1.8, true),
      baseElevation: 0.02,
    };
    const side = {
      ...inspectionRoad("side", [-run, separation], [run, separation], 1.8),
      baseElevation: ownerY,
    };
    const scene = world([main, side]);
    const sw = getCachedRaisedSidewalkElevationIndex(scene);
    const rs = getCachedRoadSurfaceIndex(scene);
    const offset = main.carriagewayWidth! / 2 + 1.25;
    const before = resolveWalkerSurfaceElevation(
      -run - 1,
      offset,
      0.02,
      0,
      false,
      sw,
      rs,
      undefined,
      false,
    );
    const after = resolveWalkerSurfaceElevation(
      -run + 1,
      offset,
      0.02,
      0,
      false,
      sw,
      rs,
      undefined,
      false,
    );
    expect(before.agentY).toBeCloseTo(-0.016, 8);
    expect(after.agentY - before.agentY).toBeCloseTo(jump, 8);
    expect(
      isElevatedFootprintStepSupported(
        sw,
        rs,
        -run - 1,
        offset,
        1,
        0,
        -run + 1,
        offset,
        1,
        0,
        0.2,
        0.2,
        0.02,
        0,
        false,
        false,
        true,
      ),
    ).toBe(suitable === 1);
    const graph = buildLifeGraph(scene);
    const walkers = buildRoutingNetwork(
      graph,
      () => true,
      null,
      scene,
      undefined,
      undefined,
      false,
    ).forKind("pedestrian");
    const mainId = graph.edges.find((edge) => edge.roadId === main.localId)!.id * 2;
    expect(walkers.suitableDir[mainId]).toBe(suitable);
    expect(walkers.suitableDir[mainId + 1]).toBe(1);
  },
);

it.each([
  { phase: "lane", start: -1.11, end: 28 },
  { phase: "lane to connector", start: -0.805, end: 28 },
  { phase: "connector", start: -0.005, end: 28 },
  { phase: "connector to lane descent", start: -22, end: 0.808 },
])("takes both legal pedestrian steps across the $phase", ({ start, end }) => {
  const scene = world([
    { ...inspectionRoad("approach", [-12, 0], [0, 0], 0), baseElevation: 0.09 },
    { ...inspectionRoad("departure", [0, 0], [24, 0], 0), baseElevation: 0.09 },
    {
      ...inspectionRoad("low", [start, 10.8], [end, 10.8], 0),
      carriagewayWidth: 12,
      baseElevation: 0,
    },
    {
      ...inspectionRoad("high", [start + 0.01, 8.9], [end - 0.01, 8.9], 0),
      baseElevation: 0.16,
    },
  ]);
  const sim = createLifeSimulation(scene, 9, {
    coreFocusRadius: 7,
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 2,
  });
  const settings = { tier: "mid", density: 1, hour: 12, speed: 1 } as const;
  try {
    const walker = sim.agents[0];
    if (!walker || walker.kind !== "pedestrian") throw new Error("Expected a seeded pedestrian");
    expect(walker).toMatchObject({ active: true, direction: 1, junction: -1 });
    expect(sim.graph.edges[walker.edge]?.roadId).toBe("approach");
    expect(walker.z).toBeCloseTo(5.25, 6);
    expect(walker.x).toBeLessThan(-1.11);
    const levels = [Math.round(walker.y * 1000)];
    let sawConnector = false;
    let maxStep = 0;
    for (let tick = 0; tick < 180 && walker.x < 1.1; tick++) {
      const { x, y } = walker;
      sim.update(1 / 30, settings);
      expect(walker.active).toBe(true);
      expect(walker.x - x).toBeGreaterThanOrEqual(-1e-6);
      expect(walker.x - x).toBeLessThanOrEqual(0.059);
      maxStep = Math.max(maxStep, Math.abs(walker.y - y));
      if (walker.junction >= 0) sawConnector = true;
      const onLow = walker.x >= start && walker.x <= end;
      const onHigh = walker.x >= start + 0.01 && walker.x <= end - 0.01;
      expect(walker.y).toBeCloseTo(onHigh ? 0.164 : onLow ? 0.004 : -0.016, 8);
      const level = Math.round(walker.y * 1000);
      if (levels.at(-1) !== level) levels.push(level);
    }
    expect(maxStep).toBeLessThanOrEqual(0.17);
    expect(levels).toEqual(start < -12 ? [164, 4, -16] : [-16, 4, 164]);
    expect(sawConnector).toBe(true);
    expect(walker.x).toBeGreaterThanOrEqual(1.1);
    expect(walker).toMatchObject({ active: true, junction: -1, transitions: 1 });
    expect(sim.graph.edges[walker.edge]?.roadId).toBe("departure");
    expect(walker.distance).toBeCloseTo(walker.x, 5);
  } finally {
    sim.dispose();
  }
});

it("checks the sides and rotating corners of a ground footprint across a raised end cap", () => {
  const run = 8;
  const separation = 11;
  const width = 1.8;
  const higher = {
    ...inspectionRoad("higher", [-run, separation], [run, separation], width),
    baseElevation: 0.42,
  };
  const scene = world([higher]);
  const sw = getCachedRaisedSidewalkElevationIndex(scene);
  const rs = getCachedRoadSurfaceIndex(scene);
  const outer = separation - higher.carriagewayWidth! / 2 - width;
  const center = outer - 0.1;
  const start = -run - 1;
  const end = -run + 1;
  const height = (x: number, z: number) =>
    resolveWalkerSurfaceElevation(x, z, 0.02, 0, false, sw, rs).agentY;
  expect(height(start, center)).toBeCloseTo(-0.016, 8);
  expect(height(end, center)).toBeCloseTo(-0.016, 8);
  expect(height(end, center + 0.19) - height(start, center + 0.19)).toBeCloseTo(0.576, 8);
  const sweep = (z: number) =>
    isElevatedFootprintStepSupported(
      sw,
      rs,
      start,
      z,
      1,
      0,
      end,
      z,
      1,
      0,
      0.2,
      0.2,
      0.02,
      0,
      false,
      true,
      true,
    );
  expect(sweep(outer - 0.3)).toBe(true);
  expect(sweep(center)).toBe(false);
  expect(
    isElevatedFootprintStepSupported(
      sw,
      rs,
      end,
      center,
      1,
      0,
      end,
      center,
      1,
      0,
      0.25,
      0.05,
      0.02,
      0,
      false,
      true,
      true,
    ),
  ).toBe(true);
  expect(
    isElevatedFootprintStepSupported(
      sw,
      rs,
      end,
      center,
      1,
      0,
      end,
      center,
      0,
      1,
      0.25,
      0.05,
      0.02,
      0,
      false,
      true,
      true,
    ),
  ).toBe(false);
});

it("checks an off-centre ramp winner at the exact ground eligibility cut", () => {
  const span = 24;
  const ramp = { ...inspectionRoad("ramp", [-span, 0], [0, 0], 1.8), baseElevation: 0.526 };
  const cross = { ...inspectionRoad("cross", [0, -span], [0, span], 0), baseElevation: 0.03 };
  const scene = world([ramp, cross]);
  const sw = getCachedRaisedSidewalkElevationIndex(scene);
  const rs = getCachedRoadSurfaceIndex(scene);
  const pose = {
    x: -cross.carriagewayWidth! / 2 + 0.05,
    z: ramp.carriagewayWidth! / 2 + 0.9,
    tx: 1,
    tz: 0,
  };
  const height = (x: number, deck: number) =>
    resolveWalkerSurfaceElevation(x, pose.z, deck, 0, false, sw, rs).agentY;
  expect(height(pose.x, 0.02)).toBeCloseTo(0.034, 6);
  expect(height(pose.x, 0.032)).toBeCloseTo(0.034, 6);
  expect(height(pose.x - 0.2, 0.02)).toBeCloseTo(-0.016, 6);
  expect(height(pose.x - 0.2, 0.032)).toBeCloseTo(0.1905, 3);
  const supported = (from: number, to: number) =>
    isInterpolatedFootprintSupported(
      sw,
      rs,
      pose,
      pose,
      0.25,
      0.2,
      (t) => ({ y: from + (to - from) * t, layer: 0 }),
      true,
      false,
    );
  expect(supported(0.02, 0.02)).toBe(true);
  expect(supported(0.032, 0.032)).toBe(true);
  expect(supported(0.02, 0.032)).toBe(false);
  expect(supported(0.032, 0.02)).toBe(false);
});

it("reports the owning road elevation along a sidewalk ramp", () => {
  const scene = world([
    inspectionRoad("approach", [-20, 0], [0, 0], 1.8),
    inspectionRoad("crossing", [0, -20], [0, 20], 0),
  ]);
  const run = getCachedRaisedSidewalks(scene).runs.find(
    (candidate) => candidate.roadId === "approach" && candidate.side === 1,
  );
  if (!run || run.endRampMetres <= 0) throw new Error("Expected a flush crossing ramp");
  const index = getCachedRaisedSidewalkElevationIndex(scene);
  const sample = (x: number) => sampleWalkerSupportSurface(index, null, x, 5, 0.02, 0);
  const flat = sample(-10);
  const toe = sample(run.points.at(-1)!.inner[0]);
  expect(flat?.kind).toBe("sidewalk");
  expect(toe?.kind).toBe("sidewalk");
  expect(flat?.surfaceY).toBeCloseTo(0.16, 6);
  expect(toe?.surfaceY).toBeCloseTo(0.022, 6);
  expect(flat?.deckY).toBeCloseTo(0.02, 6);
  expect(toe?.deckY).toBeCloseTo(0.02, 6);
});

it("rejects a connector whose interpolated deck switches between overlapping surfaces", () => {
  const scene = world([
    inspectionRoad("west", [-12, 0], [0, 0], 1.8),
    inspectionRoad("east", [0, 0], [12, 0], 1.8),
  ]);
  const routing = buildRoutingNetwork(buildLifeGraph(scene), () => true, null, scene);
  const link = routing.forKind("pedestrian").transitions[0]!.find((entry) => entry.toDId === 2);
  if (!link) throw new Error("Expected a straight pedestrian connector");
  const overlap = world([
    { ...inspectionRoad("low", [-4, 5], [4, 5], 0), baseElevation: 0.5 },
    { ...inspectionRoad("high", [-4, 5], [4, 5], 0), baseElevation: 1 },
  ]);
  const context: WalkerSupportContext = {
    routing,
    dCount: routing.dCount,
    roadRenderYByEdge: [0.5, 1],
    roadLayerByEdge: [0, 0],
    sidewalkIndex: getCachedRaisedSidewalkElevationIndex(overlap),
    roadSurfaceIndex: getCachedRoadSurfaceIndex(overlap),
    includeEstimatedSidewalks: false,
    resolveConnectorExpectedDeck: (_from, _to, fraction) => ({
      expectedRoadY: 0.5 + fraction * 0.5,
      expectedLayer: 0,
      unequalConn: true,
    }),
  };
  const continuous = createWalkerSupportChecks({
    ...context,
    roadRenderYByEdge: [0.5, 0.5],
    resolveConnectorExpectedDeck: () => ({
      expectedRoadY: 0.5,
      expectedLayer: 0,
      unequalConn: false,
    }),
  });
  expect(continuous.isWalkerConnSupported("pedestrian", link.connectorId)).toBe(true);
  expect(
    createWalkerSupportChecks(context).isWalkerConnSupported("pedestrian", link.connectorId),
  ).toBe(false);
});

it.each([
  { ownerY: 0.526, jump: 0.682, links: 0 },
  { ownerY: 0.534, jump: 0, links: 1 },
])(
  "validates the rendered deck handoff between road classes with a $jump m landing step",
  ({ ownerY, jump, links }) => {
    const span = 60;
    const separation = 10;
    const west: RoadSegment = {
      ...inspectionRoad("west", [-span, 0], [0, 0], 1.8, true),
      roadClass: "residential",
    };
    const east: RoadSegment = {
      ...inspectionRoad("east", [0, 0], [span, 0], 1.8, true),
      roadClass: "primary",
    };
    delete west.baseElevation;
    delete east.baseElevation;
    const parallel = {
      ...inspectionRoad("parallel", [-span - 10, separation], [span + 10, separation], 1.8),
      baseElevation: ownerY,
    };
    const route = (neighbor: RoadSegment) => {
      const scene = world([west, east, neighbor]);
      const graph = buildLifeGraph(scene);
      const walkers = buildRoutingNetwork(
        graph,
        () => true,
        span / 2,
        scene,
        undefined,
        undefined,
        false,
      ).forKind("pedestrian");
      const from = graph.edges.find((edge) => edge.roadId === west.localId)!.id * 2;
      const to = graph.edges.find((edge) => edge.roadId === east.localId)!.id * 2;
      return { scene, walkers, from, to };
    };
    const full = route(parallel);
    expect(full.walkers.suitableDir[full.from]).toBe(0);
    expect(full.walkers.suitableDir[full.to]).toBe(jump === 0 ? 0 : 1);
    const { scene, walkers, from, to } = route({ ...parallel, sidewalkWidths: [1.8, 1.2] });
    expect(walkers.suitableDir[from]).toBe(1);
    expect(walkers.suitableDir[to]).toBe(1);
    const destination = walkers.lanes[to]!;
    expect(destination.isPerimeterExit).toBe(true);
    const landing = { x: 0, z: 0, tx: 0, tz: 0, angle: 0, vCap: 0 };
    samplePieceChain(destination.pieces, destination.trimStart, landing);
    const sw = getCachedRaisedSidewalkElevationIndex(scene);
    const rs = getCachedRoadSurfaceIndex(scene);
    const departureY = roadSurfaceRenderElevation(west);
    const destinationY = roadSurfaceRenderElevation(east);
    expect(destinationY - departureY).toBeCloseTo(0.012, 8);
    const height = (deck: number) =>
      resolveWalkerSurfaceElevation(landing.x, landing.z, deck, 0, false, sw, rs, undefined, false)
        .agentY;
    expect(height(departureY)).toBeCloseTo(-0.016, 8);
    expect(height(destinationY) - height(departureY)).toBeCloseTo(jump, 8);
    expect(walkers.transitions[from]!.filter((link) => link.toDId === to)).toHaveLength(links);
    const { halfLength, halfWidth } = LIFE_DIMENSIONS.pedestrian;
    expect(walkers.lanes[from]!.offset + halfWidth).toBeLessThanOrEqual(4.8);
    expect(
      isInterpolatedFootprintSupported(
        getCachedRaisedSidewalkElevationIndex(full.scene),
        getCachedRoadSurfaceIndex(full.scene),
        { x: -0.8, z: 5.25, tx: 1, tz: 0 },
        { x: 0.8, z: 5.25, tx: 1, tz: 0 },
        halfLength,
        halfWidth,
        (t) => ({ y: departureY + (destinationY - departureY) * t, layer: 0 }),
        true,
        false,
      ),
    ).toBe(links === 1);
  },
);

it("meets the outgoing lane tangent on a one-way bus turn", () => {
  const scene = world([
    {
      ...road(
        "incoming",
        [
          [-80, 0],
          [0, 0],
        ],
        8,
      ),
      roadClass: "primary",
      direction: "both",
    },
    {
      ...road(
        "outgoing",
        [
          [0, 0],
          [0, 80],
        ],
        8,
      ),
      roadClass: "primary",
      direction: "forward",
    },
  ]);
  const graph = buildLifeGraph(scene);
  const network = buildRoutingNetwork(graph, () => true, 0.3, scene);
  const buses = network.forKind("bus");
  const turn = buses.transitions
    .flat()
    .find(
      (link) => buses.lanes[link.fromDId]!.edgeId === 0 && buses.lanes[link.toDId]!.edgeId === 1,
    );
  expect(turn).toBeDefined();
  const end = network.connectors[turn!.connectorId]!.pieces.at(-1)!;
  expect(end.t1z).toBeCloseTo(1, 6);
});

it("lands a supported pedestrian turn facing along a short trimmed arm", () => {
  const arms = [
    road(
      "a",
      [
        [-32, 0],
        [0, 0],
      ],
      8,
    ),
    road(
      "b",
      [
        [0, 0],
        [0, 5],
      ],
      8,
    ),
    road(
      "c",
      [
        [0, 0],
        [32, 0],
      ],
      8,
    ),
  ];
  const scene = world(
    arms.map((arm): RoadSegment => ({
      ...arm,
      roadClass: "secondary",
      direction: "both",
      structure: "surface",
      elevationLayer: 0,
      baseElevation: 0.5,
      sidewalkWidths: [2, 2],
    })),
  );
  const network = buildRoutingNetwork(buildLifeGraph(scene), () => true, 0.3, scene);
  const walkers = network.forKind("pedestrian");
  const turn = walkers.transitions[0]!.find((link) => link.toDId === 2);
  expect(turn).toBeDefined();
  const connector = network.connectors[turn!.connectorId]!;
  const start = connector.pieces[0]!;
  const end = connector.pieces.at(-1)!;
  const landing = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  samplePieceChain(walkers.lanes[turn!.toDId]!.pieces, turn!.entryS, landing);
  expect(landing.x - start.p0x).toBeGreaterThan(0.5);
  expect(start.p0z - landing.z).toBeGreaterThan(0.5);
  expect(start.t0x).toBeCloseTo(1, 6);
  expect(end.p1x).toBeCloseTo(landing.x, 6);
  expect(end.p1z).toBeCloseTo(landing.z, 6);
  expect(end.t1x * landing.tx + end.t1z * landing.tz).toBeCloseTo(1, 6);
  for (const [index, piece] of connector.pieces.entries()) {
    if (index > 0) {
      const previous = connector.pieces[index - 1]!;
      expect(piece.t0x * previous.t1x + piece.t0z * previous.t1z).toBeCloseTo(1, 6);
    }
    expect(piece.t0x * piece.t1x + piece.t0z * piece.t1z).toBeGreaterThan(-1 + 1e-6);
  }
});

it("rejects unsupported curves and certifies continuous elevated lanes in both travel directions", () => {
  const span = 20;
  const bend = 8;
  const deck = (street: ReturnType<typeof road>) => ({
    ...street,
    roadClass: "residential" as const,
    direction: "both" as const,
    structure: "bridge" as const,
    elevationLayer: 1,
    baseElevation: 0,
    sidewalkWidths: [2, 2] as [number, number],
  });
  const scene = world([
    deck(
      road(
        "bent",
        [
          [-span, 0],
          [0, 0],
          [bend, bend],
          [bend, span],
          [span, span],
        ],
        3,
      ),
    ),
    deck(
      road(
        "outer",
        [
          [span, span],
          [span * 2, span],
          [span * 2, 0],
          [0, -span],
          [-span, 0],
        ],
        3,
      ),
    ),
    deck(
      road(
        "straight",
        [
          [span * 3, 0],
          [span * 4, 0],
        ],
        3,
      ),
    ),
  ]);
  const graph = buildLifeGraph(scene);
  const routing = buildRoutingNetwork(graph, createWorldSafePose(scene), 0.3, scene);
  const context: WalkerSupportContext = {
    routing: routing,
    dCount: routing.dCount,
    roadRenderYByEdge: graph.edges.map(() => 0),
    roadLayerByEdge: graph.edges.map(() => 1),
    sidewalkIndex: getCachedRaisedSidewalkElevationIndex(scene),
    roadSurfaceIndex: getCachedRoadSurfaceIndex(scene),
    resolveConnectorExpectedDeck: () => ({ expectedRoadY: 0, expectedLayer: 1, unequalConn: true }),
    includeEstimatedSidewalks: false,
  };
  const checks = createWalkerSupportChecks(context);
  const lanes = routing.forKind("pedestrian").lanes;
  const validate = () => {
    const verdicts = lanes.map((_, slot) => checks.isWalkerLaneSupported("pedestrian", slot));
    const byDirection = lanes.map(({ edgeId, dir }, slot) => [
      graph.edges[edgeId]!.roadId,
      dir,
      verdicts[slot],
    ]);
    expect(byDirection).toEqual([
      ["bent", 1, false],
      ["bent", -1, true],
      ["outer", 1, false],
      ["outer", -1, true],
      ["straight", 1, true],
      ["straight", -1, true],
    ]);
    return verdicts;
  };
  const support = validate();
  expect(support.filter(Boolean).length).toBeGreaterThan(0);
  expect(support.filter((value) => !value).length).toBeGreaterThan(0);
  const turns = Array.from({ length: routing.connectors.length }, (_, i) =>
    checks.isWalkerConnSupported("pedestrian", i),
  );
  expect(turns.length).toBeGreaterThan(0);
  expect(turns.some(Boolean)).toBe(true);
  expect(turns.map((_, i) => checks.isWalkerConnSupported("pedestrian", i))).toEqual(turns);
  expect(checks.isWalkerConnSupported("pedestrian", turns.length)).toBe(false);
  expect(validate()).toEqual(support);
  expect(checks.isWalkerLaneSupported("pedestrian", -1)).toBe(false);
  expect(checks.isWalkerLaneSupported("pedestrian", lanes.length)).toBe(false);
  checks.resetCache();
  expect(validate()).toEqual(support);

  const withoutDecks = { ...scene, roads: [] };
  const unsupported = createWalkerSupportChecks({
    ...context,
    sidewalkIndex: getCachedRaisedSidewalkElevationIndex(withoutDecks),
    roadSurfaceIndex: getCachedRoadSurfaceIndex(withoutDecks),
  });
  for (const [slot, { edgeId, dir }] of lanes.entries()) {
    const label = `${graph.edges[edgeId]!.roadId} direction ${dir}`;
    expect(unsupported.isWalkerLaneSupported("pedestrian", slot), label).toBe(false);
  }
  for (const id of turns.keys()) {
    expect(unsupported.isWalkerConnSupported("pedestrian", id), `Connector ${id}`).toBe(false);
  }
});

it("prevents shorter vehicles from starving longer vehicles targeting the same short exit while unrelated exits flow", () => {
  const scene = world([
    {
      ...road(
        "west-in",
        [
          [-60, 0],
          [0, 0],
        ],
        8,
      ),
      roadClass: "secondary",
      direction: "forward",
    },
    {
      ...road(
        "south-in",
        [
          [0, 60],
          [0, 0],
        ],
        8,
      ),
      roadClass: "secondary",
      direction: "forward",
    },
    {
      ...road(
        "east-short",
        [
          [0, 0],
          [16, 0],
        ],
        8,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "east-tail",
        [
          [16, 0],
          [70, 0],
        ],
        8,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "north-out",
        [
          [0, 0],
          [0, -60],
        ],
        8,
      ),
      roadClass: "secondary",
      direction: "forward",
    },
  ]);
  const graph = buildLifeGraph(scene);
  const eastShortEdgeId = graph.edges.find((e) => e.roadId === "east-short")!.id;
  const northOutEdgeId = graph.edges.find((e) => e.roadId === "north-out")!.id;

  const sim = createLifeSimulation(scene, 7711, {
    motorbikeToCarRatio: 2,
    pedestriansPer100m: 0,
    coreFocusRadius: 120,
  });
  const anchor = new Map<number, { x: number; z: number; sinceStep: number }>();
  const stalledIds = new Set<number>();
  const eastEntries = new Set<number>();
  const northEntries = new Set<number>();

  for (let step = 0; step < 320; step += 1) {
    sim.update(0.25, { tier: "high", hour: 15.5, weather: "sunny" });
    for (const agent of sim.agents) {
      if (!agent.active || agent.kind === "vendor") {
        anchor.delete(agent.id);
        continue;
      }
      if (agent.edge === eastShortEdgeId) eastEntries.add(agent.id);
      if (agent.edge === northOutEdgeId) northEntries.add(agent.id);
      const prev = anchor.get(agent.id);
      if (!prev || Math.hypot(agent.x - prev.x, agent.z - prev.z) >= 0.1) {
        anchor.set(agent.id, { x: agent.x, z: agent.z, sinceStep: step });
      } else if (step - prev.sinceStep >= 120) {
        stalledIds.add(agent.id);
      }
    }
  }
  sim.dispose();

  expect([...stalledIds]).toEqual([]);
  expect(eastEntries.size).toBeGreaterThan(0);
  expect(northEntries.size).toBeGreaterThan(0);
});

it("prevents reciprocal exit-lane reservation switches between long-waiting heads during junction rerouting", () => {
  const scene = world([
    {
      ...road(
        "nw-in",
        [
          [-80, -30],
          [0, 0],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "sw-in",
        [
          [-80, 30],
          [0, 0],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "ne-out",
        [
          [0, 0],
          [20, -8],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "se-out",
        [
          [0, 0],
          [20, 8],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "ne-ret",
        [
          [20, -8],
          [80, -8],
          [80, -60],
          [-80, -60],
          [-80, -30],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "se-ret",
        [
          [20, 8],
          [80, 8],
          [80, 60],
          [-80, 60],
          [-80, 30],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "ns-top",
        [
          [20, -120],
          [20, -8],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "ns-mid",
        [
          [20, -8],
          [20, 8],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
    {
      ...road(
        "ns-bot",
        [
          [20, 8],
          [20, 120],
        ],
        5.5,
      ),
      roadClass: "primary",
      direction: "forward",
    },
  ]);
  const graph = buildLifeGraph(scene);
  const neOutEdgeId = graph.edges.find((e) => e.roadId === "ne-out")!.id;
  const seOutEdgeId = graph.edges.find((e) => e.roadId === "se-out")!.id;

  const sim = createLifeSimulation(scene, 8, {
    motorbikeToCarRatio: 1,
    pedestriansPer100m: 0,
    coreFocusRadius: 200,
    signalIntersection: { centerX: 20, centerZ: 0, innerRadius: 12 },
  });
  const anchor = new Map<number, { x: number; z: number; sinceStep: number }>();
  const prevTargetEdge = new Map<number, number>();
  const consecutiveWaitingFlips = new Map<number, number>();
  const stalledIds = new Set<number>();
  const neEntries = new Set<number>();
  const seEntries = new Set<number>();
  let prevSwitches = 0;
  let consecutiveDoubleSwitchTicks = 0;
  let maxConsecutiveDoubleSwitchTicks = 0;
  let repeatedFlipsWhileWaiting = 0;

  for (let step = 0; step < 2400; step += 1) {
    sim.update(1 / 30, { tier: "high", hour: 15.5, weather: "sunny" });
    const deltaSwitches = (sim.diagnostics.altLinkSwitches ?? 0) - prevSwitches;
    prevSwitches = sim.diagnostics.altLinkSwitches ?? 0;
    if (deltaSwitches >= 2) {
      consecutiveDoubleSwitchTicks += 1;
      if (consecutiveDoubleSwitchTicks > maxConsecutiveDoubleSwitchTicks) {
        maxConsecutiveDoubleSwitchTicks = consecutiveDoubleSwitchTicks;
      }
    } else {
      consecutiveDoubleSwitchTicks = 0;
    }
    for (const agent of sim.agents) {
      if (!agent.active || agent.kind === "vendor") {
        anchor.delete(agent.id);
        prevTargetEdge.delete(agent.id);
        consecutiveWaitingFlips.delete(agent.id);
        continue;
      }
      if (agent.edge === neOutEdgeId) neEntries.add(agent.id);
      if (agent.edge === seOutEdgeId) seEntries.add(agent.id);
      const prev = anchor.get(agent.id);
      if (!prev || Math.hypot(agent.x - prev.x, agent.z - prev.z) >= 0.1) {
        anchor.set(agent.id, { x: agent.x, z: agent.z, sinceStep: step });
      } else if (step - prev.sinceStep >= 900) {
        stalledIds.add(agent.id);
      }
      if (agent.junction !== -1) {
        prevTargetEdge.delete(agent.id);
        consecutiveWaitingFlips.delete(agent.id);
        continue;
      }
      const nextTarget = agent.plannedTargetEdge ?? -1;
      const priorTarget = prevTargetEdge.get(agent.id);
      if (priorTarget !== undefined && nextTarget !== -1 && priorTarget !== nextTarget) {
        const flips = (consecutiveWaitingFlips.get(agent.id) ?? 0) + 1;
        consecutiveWaitingFlips.set(agent.id, flips);
        if (flips >= 2) repeatedFlipsWhileWaiting += 1;
      } else if (agent.speed > 0.5) {
        consecutiveWaitingFlips.set(agent.id, 0);
      }
      prevTargetEdge.set(agent.id, nextTarget);
    }
  }
  const totalAltSwitches = sim.diagnostics.altLinkSwitches ?? 0;
  sim.dispose();

  expect([...stalledIds]).toEqual([]);
  expect(neEntries.size).toBeGreaterThan(0);
  expect(seEntries.size).toBeGreaterThan(0);
  expect(repeatedFlipsWhileWaiting).toBe(0);
  expect(maxConsecutiveDoubleSwitchTicks).toBeLessThanOrEqual(1);
  expect(totalAltSwitches).toBeLessThan(25);
});
