import { buildRoutingNetwork } from "@/engine/life/routing";
import { buildLifeGraph } from "@/engine/life/graph";
import {
  getCachedRaisedSidewalkElevationIndex,
  getCachedRoadSurfaceIndex,
} from "@/engine/world/streetStyling";
import { expect, it } from "vitest";
import {
  createLifeSimulation,
  createWalkerSupportChecks,
  createWorldSafePose,
  type WalkerSupportContext,
} from "@/engine/life/simulation";
import { road, world } from "./fixtures/p9-longrun-world";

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
    let ticks = 0;
    do {
      simulation.update(0.1, moving);
      ticks++;
    } while (
      ticks < 600 &&
      !simulation.agents.some((agent) => agent.active && agent.kind === "pedestrian")
    );
    const active = simulation.agents.filter((agent) => agent.active);
    expect(active.some((agent) => agent.kind === "pedestrian")).toBe(true);
    expect(
      active.every(
        (agent) =>
          Number.isFinite(agent.x) && Number.isFinite(agent.z) && Number.isFinite(agent.rotation),
      ),
    ).toBe(true);

    const walker = active.find((agent) => agent.kind === "pedestrian")!;
    const snapshot = [walker.x, walker.z];
    simulation.update(0.1, { ...moving, hideEstimatedSidewalks: false, visible: false });
    expect([walker.x, walker.z]).toEqual(snapshot);
    for (let frame = 0; frame < 60; frame++)
      simulation.update(0.1, { ...moving, hideEstimatedSidewalks: false });
    for (let frame = 0; frame < 60; frame++) simulation.update(0.1, moving);
    expect(simulation.agents.every(({ x, z }) => Number.isFinite(x) && Number.isFinite(z))).toBe(
      true,
    );
    const before = active.map(({ x, z }) => [x, z]);
    simulation.update(0.1, { ...moving, visible: false });
    expect(active.map(({ x, z }) => [x, z])).toEqual(before);
    for (let tick = 0; tick < 120; tick++) simulation.update(0.1, moving);
    expect(
      active.some(
        (agent, i) => agent.active && (agent.x !== before[i]![0] || agent.z !== before[i]![1]),
      ),
    ).toBe(true);
  } finally {
    simulation.dispose();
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
  const validate = () =>
    Array.from({ length: lanes.length }, (_, slot) =>
      checks.isWalkerLaneSupported("pedestrian", slot),
    );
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
});
