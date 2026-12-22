import { describe, expect, it } from "vitest";
import { buildLifeGraph } from "@/engine/life/graph";
import {
  buildRoutingNetwork,
  samplePieceChain,
  type LanePoseOut,
  type PieceChainSampleMetaOut,
} from "@/engine/life/routing";
import {
  createLifeSimulation,
  findLeaderAhead,
  resolveTrafficSignalPhase,
  type LeaderAheadContext,
  type LeaderAheadOut,
} from "@/engine/life/simulation";
import type { Lot, Position2, RoadSegment, WorldData } from "@/world/schema";

const road = (
  id: string,
  points: Position2[],
  width: number | undefined = 6,
  direction: RoadSegment["direction"] = "both",
): RoadSegment => ({
  localId: id,
  polylineENU: points,
  connectorIds: [],
  roadClass: "residential",
  carriagewayWidth: width,
  elevationLayer: 0,
  direction,
  provenance: { source: "synthetic", quality: "synthetic" },
});
const world = (roads: RoadSegment[], lots: Lot[] = []): WorldData => ({
  manifest: {
    schemaVersion: "1.0",
    datasetRevision: "p9-test",
    units: "metres",
    frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
    isSynthetic: true,
    chunks: [],
    assetHashes: {},
    licences: ["test"],
    coverage: { quality: "synthetic", sourceCount: 1 },
  },
  roads,
  buildings: [],
  lots,
});

describe("P9 life graph and simulation", () => {
  it("is deterministic, fixed-step, speed aware, and capped by tier", () => {
    const w = world([
      road("main", [
        [-30, 0],
        [30, 0],
      ]),
    ]);
    const a = createLifeSimulation(w, 42),
      b = createLifeSimulation(w, 42);
    a.update(2, { speed: 1, tier: "low", visible: true });
    b.update(2, { speed: 1, tier: "low", visible: true });
    expect(a.diagnostics.agentCount).toBeLessThanOrEqual(60);
    expect(a.agents).toEqual(b.agents);
    const before = a.clock;
    a.update(1, { speed: 0, tier: "low", visible: true });
    expect(a.clock).toBe(before);
  });
  it("disables invalid graphs and tolerates NaN, short and duplicate roads", () => {
    const graph = buildLifeGraph(
      world([
        road("bad", [[NaN, 0]], NaN),
        road("dup", [
          [0, 0],
          [0, 0],
        ]),
      ]),
    );
    expect(graph.enabled).toBe(false);
    expect(graph.disabledReason).toBeTruthy();
  });
  it("preserves one-way direction and infers missing road dimensions", () => {
    const graph = buildLifeGraph(
      world([
        road(
          "one",
          [
            [0, 0],
            [20, 0],
          ],
          Number.NaN,
          "forward",
        ),
      ]),
    );
    expect(graph.enabled).toBe(true);
    expect(
      graph.edges.every(
        (edge) => edge.width > 0 && edge.inferredWidth && edge.direction === "forward",
      ),
    ).toBe(true);
    expect(graph.edges).toHaveLength(1);
  });
  it("never places agents inside footprint lots", () => {
    const lot = {
      localId: "lot",
      status: "final" as const,
      confirmed: true,
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [-8, -8] as Position2,
            [8, -8] as Position2,
            [8, 8] as Position2,
            [-8, 8] as Position2,
            [-8, -8] as Position2,
          ],
        ],
      },
      provenance: { source: "synthetic" as const, quality: "synthetic" as const },
    };
    const sim = createLifeSimulation(
      world(
        [
          road("edge", [
            [-30, 0],
            [30, 0],
          ]),
        ],
        [lot],
      ),
      3,
    );
    sim.update(10, { speed: 1, tier: "mid", visible: true });
    for (const agent of sim.agents)
      expect(Math.abs(agent.x) > 8 || Math.abs(agent.z) > 8).toBe(true);
  });

  it("applies generator.life motorbikeToCarRatio and pedestriansPer100m deterministically", () => {
    const network = world([
      road(
        "avenue-1",
        [
          [-250, -40],
          [250, -40],
        ],
        8,
      ),
      road(
        "avenue-2",
        [
          [-250, 40],
          [250, 40],
        ],
        8,
      ),
    ]);
    const balanced = createLifeSimulation(network, 77, {
      motorbikeToCarRatio: 1,
      pedestriansPer100m: 2,
    });
    const scooterHeavy = createLifeSimulation(network, 77, {
      motorbikeToCarRatio: 8,
      pedestriansPer100m: 2,
    });
    balanced.update(0, { speed: 0, tier: "high", visible: true });
    scooterHeavy.update(0, { speed: 0, tier: "high", visible: true });

    const countKind = (agents: typeof balanced.agents, kind: string) =>
      agents.filter((agent) => agent.kind === kind).length;
    const balancedRatio =
      countKind(balanced.agents, "motorbike") / Math.max(1, countKind(balanced.agents, "car"));
    const heavyRatio =
      countKind(scooterHeavy.agents, "motorbike") /
      Math.max(1, countKind(scooterHeavy.agents, "car"));
    expect(heavyRatio).toBeGreaterThan(balancedRatio * 3);

    const zeroPed = createLifeSimulation(network, 77, {
      motorbikeToCarRatio: 2.5,
      pedestriansPer100m: 0,
    });
    zeroPed.update(0, { speed: 0, tier: "mid", visible: true });
    expect(countKind(zeroPed.agents, "pedestrian")).toBe(0);
    zeroPed.update(0, { speed: 0, tier: "low", visible: true });
    expect(countKind(zeroPed.agents, "pedestrian")).toBe(0);
    expect(zeroPed.agents.length).toBeGreaterThan(0);

    const livelyPed = createLifeSimulation(network, 77, {
      motorbikeToCarRatio: 2.5,
      pedestriansPer100m: 12,
    });
    livelyPed.update(0, { speed: 0, tier: "high", visible: true });
    expect(countKind(livelyPed.agents, "pedestrian")).toBeGreaterThan(
      countKind(balanced.agents, "pedestrian") * 2,
    );
  });

  it("reuses caller output buffers with exact parity in samplePieceChain, findLeaderAhead, and resolveTrafficSignalPhase", () => {
    const turnWorld = world([
      road("west-east", [
        [-30, 0],
        [0, 0],
      ]),
      road("south-north", [
        [0, 0],
        [0, 30],
      ]),
    ]);
    const graph = buildLifeGraph(turnWorld);
    const routing = buildRoutingNetwork(graph, () => true, null);
    const carRouting = routing.forKind("car");
    const curvedConnector = routing.connectors.find((conn) =>
      conn.pieces.some((piece) => Number.isFinite(piece.vCap)),
    );
    expect(curvedConnector).toBeDefined();

    const poseA: LanePoseOut = { x: -1, z: -1, tx: 0, tz: 0, angle: -1, vCap: -1 };
    const poseB: LanePoseOut = { x: 9, z: 8, tx: 0, tz: 1, angle: 1, vCap: 5 };
    const metaOut: PieceChainSampleMetaOut = {
      pieceIndex: 99,
      vCapUpcoming: -1,
      distToNextCurve: -1,
    };
    const sampleS = Math.min(0.25, curvedConnector!.length * 0.25);
    const baselineMeta = samplePieceChain(curvedConnector!.pieces, sampleS, poseA);
    const reusedMeta = samplePieceChain(curvedConnector!.pieces, sampleS, poseB, metaOut);
    expect(reusedMeta).toBe(metaOut);
    expect(reusedMeta).toEqual(baselineMeta);
    expect(poseB).toEqual(poseA);

    metaOut.pieceIndex = 7;
    metaOut.vCapUpcoming = 3.5;
    metaOut.distToNextCurve = 2.2;
    const emptyBaseline = samplePieceChain([], 4, poseA);
    const emptyReused = samplePieceChain([], 4, poseB, metaOut);
    expect(emptyReused).toBe(metaOut);
    expect(emptyReused).toEqual({
      pieceIndex: 0,
      vCapUpcoming: Infinity,
      distToNextCurve: Infinity,
    });
    expect(emptyReused).toEqual(emptyBaseline);
    expect(poseB).toEqual({ x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 });

    const dId = carRouting.transitions.findIndex((links) => links.length > 0);
    expect(dId).toBeGreaterThanOrEqual(0);
    const link = carRouting.transitions[dId]![0]!;
    const lane = carRouting.lanes[dId]!;
    const laneHead = new Int32Array(Math.max(1, routing.dCount)).fill(-1);
    const laneNext = new Int32Array(4).fill(-1);
    const connNodeHead = new Int32Array(Math.max(1, graph.nodes.length)).fill(-1);
    const connNodeNext = new Int32Array(4).fill(-1);
    const slotMode = new Uint8Array(4);
    const slotConnId = new Int32Array(4).fill(-1);
    const snapS = new Float32Array(4);
    const snapSpeed = new Float32Array(4);
    const agents = [
      { active: true, kind: "car" as const },
      { active: true, kind: "motorbike" as const },
      { active: true, kind: "car" as const },
    ];
    const ctx: LeaderAheadContext = {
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

    const selfS = Math.max(0.5, link.fromS - 8);
    laneHead[dId] = 1;
    snapS[1] = selfS + 5;
    snapSpeed[1] = 3.25;
    const leaderOut: LeaderAheadOut = { bestGap: -99, bestSpeed: -99 };
    const laneBaseline = findLeaderAhead(ctx, routing, 0, "car", dId, selfS, link, 20);
    const laneReused = findLeaderAhead(ctx, routing, 0, "car", dId, selfS, link, 20, leaderOut);
    expect(laneReused).toBe(leaderOut);
    expect(laneReused).toEqual(laneBaseline);
    expect(laneReused.bestGap).toBeGreaterThan(0);
    expect(laneReused.bestGap).toBeLessThan(5);
    expect(laneReused.bestSpeed).toBe(3.25);

    laneHead[dId] = -1;
    connNodeHead[lane.toNode] = 2;
    slotMode[2] = 1;
    slotConnId[2] = link.connectorId;
    snapS[2] = 0.5;
    snapSpeed[2] = 1.75;
    const connBaseline = findLeaderAhead(ctx, routing, 0, "car", dId, selfS, link, 20);
    const connReused = findLeaderAhead(ctx, routing, 0, "car", dId, selfS, link, 20, leaderOut);
    expect(connReused).toBe(leaderOut);
    expect(connReused).toEqual(connBaseline);
    expect(connReused.bestSpeed).toBe(1.75);

    connNodeHead[lane.toNode] = -1;
    const emptyLeaderBaseline = findLeaderAhead(ctx, routing, 0, "car", dId, selfS, link, 20);
    const emptyLeaderReused = findLeaderAhead(
      ctx,
      routing,
      0,
      "car",
      dId,
      selfS,
      link,
      20,
      leaderOut,
    );
    expect(emptyLeaderReused).toBe(leaderOut);
    expect(emptyLeaderReused).toEqual({ bestGap: Infinity, bestSpeed: 0 });
    expect(emptyLeaderReused).toEqual(emptyLeaderBaseline);

    expect(resolveTrafficSignalPhase(0)).toBe(resolveTrafficSignalPhase(9.5));
    expect(resolveTrafficSignalPhase(10)).toBe(resolveTrafficSignalPhase(11.9));
    expect(resolveTrafficSignalPhase(12)).toBe(resolveTrafficSignalPhase(21.5));
    expect(resolveTrafficSignalPhase(22)).toBe(resolveTrafficSignalPhase(23.5));
    expect(resolveTrafficSignalPhase(0)).toEqual({ phaseIndex: 0, ns: "green", ew: "red" });
    expect(resolveTrafficSignalPhase(12)).toEqual({ phaseIndex: 2, ns: "red", ew: "green" });
  });

  it("respects initialTier on mount, upgrades from low to mid with animals, and reuses immutable world graphs across remounts", () => {
    const deepFreeze = <T>(value: T): T => {
      if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        if (Array.isArray(value)) {
          for (const item of value) deepFreeze(item);
        } else {
          for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
        }
      }
      return value;
    };
    const frozenNetwork = deepFreeze(
      world([
        road(
          "avenue-a",
          [
            [-160, -30],
            [160, -30],
          ],
          8,
        ),
        road(
          "avenue-b",
          [
            [-160, 30],
            [160, 30],
          ],
          8,
        ),
      ]),
    );
    const animals = new Set(["dog", "cat", "chicken"]);

    const first = createLifeSimulation(frozenNetwork, 42, undefined, null, "low");
    expect(first.diagnostics.tier).toBe("low");
    expect(first.agents.length).toBeGreaterThan(0);
    expect(first.agents.length).toBeLessThanOrEqual(60);
    expect(first.agents.some((agent) => animals.has(agent.kind))).toBe(false);

    const original = first.agents.slice();
    first.update(1 / 30, { tier: "mid", speed: 1, visible: true });
    expect(first.diagnostics.tier).toBe("mid");
    expect(first.agents.some((agent) => animals.has(agent.kind))).toBe(true);
    expect(original.every((agent, i) => first.agents[i] === agent)).toBe(true);
    first.update(0, { tier: "low" });
    expect(first.agents).toEqual(original);
    const firstGraph = first.graph;
    first.dispose();

    const remount = createLifeSimulation(frozenNetwork, 42, undefined, null, "low");
    expect(remount.graph).toBe(firstGraph);
    expect(remount.agents.some((agent) => animals.has(agent.kind))).toBe(false);
    remount.dispose();

    const mutableNetwork = world([
      road("mutable-road", [
        [-40, 0],
        [40, 0],
      ]),
    ]);
    const m1 = createLifeSimulation(mutableNetwork, 42, undefined, null, "low");
    const m2 = createLifeSimulation(mutableNetwork, 42, undefined, null, "low");
    expect(m2.graph).not.toBe(m1.graph);
    m1.dispose();
    m2.dispose();
  });
});
