import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { buildCollisionBvh, resolveMovement } from "@/engine/life/collision";
import { createPovController } from "@/engine/life/pov";
import { createLifeRuntime } from "@/engine/life/runtime";
import {
  getCachedRaisedSidewalkElevationIndex,
  sampleRaisedSidewalkElevation,
} from "@/engine/world/streetStyling";
import { useAppStore } from "@/state/appStore";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import { getLifeStatus, resetLifeSession } from "@/engine/life/session";
import type { LinearRing, WorldData } from "@/world/schema";

const world = {
  manifest: {
    schemaVersion: "1.0",
    datasetRevision: "test",
    units: "metres",
    frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
    isSynthetic: true,
    chunks: [{ localId: "c", bounds: [-5, -5, 5, 5], tier: "core" }],
    assetHashes: {},
    licences: [],
    coverage: { quality: "synthetic", sourceCount: 1 },
  },
  roads: [],
  lots: [],
  buildings: [
    {
      localId: "wall",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1],
            [-1, -1],
          ],
        ],
      },
      footprintKind: "footprint",
      wallHeight: 0,
      roofType: "unknown",
      provenance: { source: "synthetic", quality: "unknown" },
    },
  ],
} as unknown as WorldData;

describe("P9 POV collision", () => {
  it("attenuates a street sound only when a wall sits between the camera and the source", () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(-3, 1.62, 0);
    const controller = createPovController({
      camera,
      canvas: document.createElement("canvas"),
      world,
    });
    try {
      expect(controller.soundOccluded({ x: 3, z: 0 })).toBe(true);
      expect(controller.soundOccluded({ x: -2.5, z: 0 })).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it("reaches both the cinema and shops with live traffic and a pair walking together", () => {
    const prev = useAppStore.getState();
    useAppStore.setState({ lifeEnabled: true, viewMode: "diorama", timeSpeed: 1 });
    const runtime = createLifeRuntime({
      world: HOME_NEIGHBORHOOD,
      profile: { motorbikeToCarRatio: 6, pedestriansPer100m: 3.5, coreFocusRadius: 200 },
      massingPlan: planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!),
      camera: new THREE.PerspectiveCamera(),
      canvas: document.createElement("canvas"),
      target: new THREE.Vector3(),
      reducedMotion: false,
      tier: "low",
      invalidate() {},
    });
    try {
      runtime.update(0);
      const walkers = runtime.simulation.agents.filter((a) => a.visit);
      expect(walkers).toHaveLength(4);
      const shopper = walkers.find((agent) => agent.visit!.origin === "eastShelter")!;
      const sidewalks = getCachedRaisedSidewalkElevationIndex(HOME_NEIGHBORHOOD);
      const shopGaps: number[] = [];
      const arrivals = new Set<string>();
      let minPairGap = Infinity;
      let maxPairGap = 0;
      for (let tick = 0; tick < 2400; tick++) {
        runtime.simulation.update(1 / 30, { hour: 15.5, weather: "sunny" });
        for (const walker of walkers) {
          if (walker.visit!.lastArrival) arrivals.add(walker.visit!.lastArrival);
        }
        if (
          shopper.visit!.lastArrival === "shops" &&
          shopper.visit!.waiting > 0 &&
          (shopper.waitTicks ?? 0) >= 9
        ) {
          const floor = sampleRaisedSidewalkElevation(sidewalks, shopper.x, shopper.z);
          if (floor === null) throw new Error("Shop entrance has no pavement");
          shopGaps.push(Math.abs(shopper.y - floor));
        }
        const pair = Math.hypot(walkers[2]!.x - walkers[3]!.x, walkers[2]!.z - walkers[3]!.z);
        minPairGap = Math.min(minPairGap, pair);
        maxPairGap = Math.max(maxPairGap, pair);
      }
      expect([...arrivals]).toEqual(
        expect.arrayContaining(["cinema", "shops", "house", "westShelter", "eastShelter"]),
      );
      expect(walkers.every((walker) => walker.visit!.arrivals >= 2)).toBe(true);
      expect(shopGaps.length).toBeGreaterThan(0);
      expect(Math.max(...shopGaps)).toBeLessThan(0.01);
      expect(minPairGap).toBeGreaterThan(0.68);
      expect(maxPairGap).toBeLessThan(1.3);
      runtime.simulation.update(0, { hideEstimatedSidewalks: true });
      expect(walkers.every((agent) => !agent.active)).toBe(true);
      runtime.simulation.update(1 / 30, { hour: 15.5 });
      expect(walkers.every((agent) => agent.active)).toBe(true);
      const density = (walkers[2]!.id + 1) / runtime.simulation.agents.length;
      for (let tick = 0; tick < 600; tick++) {
        runtime.simulation.update(1 / 30, { hour: 15.5, density });
      }
      expect(walkers.slice(2).map((a) => a.active)).toEqual([false, false]);
      runtime.simulation.update(1 / 30, { hour: 15.5, density: 1 });
      expect(walkers.slice(2).map((a) => a.active)).toEqual([true, true]);
    } finally {
      runtime.dispose();
      useAppStore.setState(prev, true);
      resetLifeSession();
    }
  }, 15000);

  it("guides a continuous street walk, pauses in place and yields to manual input", () => {
    const prev = useAppStore.getState();
    const camera = new THREE.PerspectiveCamera();
    useAppStore.setState({ lifeEnabled: false, viewMode: "walk", timeSpeed: 1 });
    const runtime = createLifeRuntime({
      camera,
      world: HOME_NEIGHBORHOOD,
      massingPlan: planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!),
      canvas: document.createElement("canvas"),
      target: new THREE.Vector3(),
      reducedMotion: false,
      tier: "low",
      invalidate() {},
    });
    try {
      runtime.setMode("walk");
      runtime.startStreetWalk();
      expect(getLifeStatus().walkGuide).toBe("playing");
      const start = camera.position.clone();
      for (let i = 0; i < 90; i++) runtime.update(1 / 30);
      expect(camera.position.distanceTo(start)).toBeGreaterThan(1);
      runtime.pov.toggleWalkPause();
      const paused = camera.position.clone();
      for (let i = 0; i < 30; i++) runtime.update(1 / 30);
      expect(camera.position.distanceTo(paused)).toBe(0);
      runtime.pov.toggleWalkPause();
      let distance = 0;
      let maxStep = 0;
      const previous = camera.position.clone();
      for (let i = 0; i < 4800 && getLifeStatus().walkGuide === "playing"; i++) {
        runtime.update(1 / 30);
        const step = previous.distanceTo(camera.position);
        maxStep = Math.max(step, maxStep);
        distance += step;
        previous.copy(camera.position);
      }
      expect(maxStep).toBeLessThan(0.09);
      expect(distance).toBeGreaterThan(150);
      expect(getLifeStatus().walkGuide).toBe("complete");
      expect(runtime.pov.diagnostics().collisions).toBe(0);
      runtime.startStreetWalk();
      runtime.pov.move({ x: 0, z: 1 });
      expect(getLifeStatus().walkGuide).toBe("off");
      runtime.setMode(null);
      expect(camera.position.length()).toBe(0);
    } finally {
      runtime.dispose();
      useAppStore.setState(prev, true);
      resetLifeSession();
    }
  });

  it("leaves the guided path open when traffic is paused at a crossing", () => {
    const prev = useAppStore.getState();
    const camera = new THREE.PerspectiveCamera();
    useAppStore.setState({ lifeEnabled: true, viewMode: "walk", timeSpeed: 0 });
    const runtime = createLifeRuntime({
      camera,
      world: HOME_NEIGHBORHOOD,
      massingPlan: planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!),
      canvas: document.createElement("canvas"),
      target: new THREE.Vector3(),
      reducedMotion: false,
      tier: "low",
      invalidate() {},
    });
    try {
      runtime.setMode("walk");
      runtime.startStreetWalk();
      for (const agent of runtime.simulation.agents) agent.active = false;
      const vehicle = runtime.simulation.agents.find((a) => a.kind === "car")!;
      Object.assign(vehicle, { x: camera.position.x, z: camera.position.z, y: 0, active: true });
      runtime.update(0);
      expect(runtime.metrics().renderedAgentCount).toBe(0);
      runtime.pov.move({ x: 0, z: 1 });
      runtime.update(0);
      expect(runtime.metrics().renderedAgentCount).toBe(1);
      expect(runtime.simulation.clock).toBe(0);
    } finally {
      runtime.dispose();
      useAppStore.setState(prev, true);
      resetLifeSession();
    }
  });

  it("builds a BVH and slides/clamps instead of tunnelling", () => {
    const b = buildCollisionBvh(world);
    expect(b.segmentCount).toBe(4);
    const r = resolveMovement(b, { x: -2, z: 0 }, { x: 3, z: 1 }, 0.2);
    expect(r.position.x).toBeLessThan(-1);
    expect(r.position.z).toBeGreaterThan(0);
  });
  it("recovers diagonally past an exposed vertex near the package boundary", () => {
    const bvh = buildCollisionBvh({ ...world, buildings: [] }, [
      { minX: 1.59, maxX: 4.35, minZ: 1.59, maxZ: 4.35 },
    ]);
    const start = { x: 4.59, z: 4.59 };
    const { position } = resolveMovement(bvh, start, { x: 0, z: 0 });
    expect(Math.hypot(position.x - start.x, position.z - start.z)).toBeCloseTo(0.0106, 3);
    expect(Math.hypot(position.x - 4.35, position.z - 4.35)).toBeGreaterThanOrEqual(0.35);
  });

  it("uses the nearby open corner when two walls appear around the observer", () => {
    const bvh = buildCollisionBvh({ ...world, buildings: [] }, [
      { minX: -3, maxX: 0, minZ: -3, maxZ: 3 },
      { minX: 0, maxX: 3, minZ: -3, maxZ: 0 },
    ]);
    const stationary = { x: 0, z: 0 };
    const { position } = resolveMovement(bvh, { x: 0.1, z: 0.1 }, stationary);
    expect(position.x).toBeCloseTo(0.35, 3);
    expect(position.z).toBeCloseTo(0.35, 3);
    expect(resolveMovement(bvh, position, stationary).collisions).toBe(0);
  });

  it("slides past a wall endpoint without catching on the tangent corner", () => {
    const empty = { ...world, buildings: [], manifest: { ...world.manifest, chunks: [] } };
    const bvh = buildCollisionBvh(empty, [{ minX: -2, maxX: 1, minZ: 5, maxZ: 7 }]);
    const slide = resolveMovement(bvh, { x: -1, z: 3.65 }, { x: 2.45, z: 1.8 });
    expect(slide.position.x).toBeCloseTo(1.45, 6);
    expect(slide.position.z).toBeCloseTo(4.65, 6);
    expect(slide.collisions).toBe(1);
  });

  it("recovers inside a solid, respects vertical clearance and resists being pushed through a wall", () => {
    const bvh = buildCollisionBvh(world);
    const origin = { x: 0, z: 0 };
    const recovered = resolveMovement(bvh, origin, origin);
    expect(
      Math.max(Math.abs(recovered.position.x), Math.abs(recovered.position.z)),
    ).toBeGreaterThanOrEqual(1.35);
    const elevated = buildCollisionBvh({ ...world, buildings: [] }, [
      { minX: -1, maxX: 1, minZ: -1, maxZ: 1, minY: 2, maxY: 3 },
    ]);
    const under = resolveMovement(elevated, { x: -2, z: 0, minY: 0, maxY: 2 }, { x: 4, z: 0 });
    expect(under.position.x).toBeCloseTo(2);
    const againstWall = resolveMovement(bvh, { x: -1.5, z: 0 }, origin, 0.35, [
      { minX: -6, maxX: -0.4, minZ: -3, maxZ: 3 },
    ]);
    expect(againstWall.position.x).toBeLessThanOrEqual(-1.35);
  });

  it("clamps empty-world movement to finite package bounds", () => {
    const empty = { ...world, buildings: [] } as WorldData;
    const b = buildCollisionBvh(empty);
    const r = resolveMovement(b, { x: 0, z: 0 }, { x: 1000, z: 1000 });
    expect(r.position.x).toBeLessThanOrEqual(b.bounds.maxX);
    expect(Number.isFinite(r.position.z)).toBe(true);
  });
  it("restores camera pose exactly on exit", () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(2, 8, 3);
    camera.quaternion.setFromEuler(new THREE.Euler(0.2, 0.4, 0.1));
    const p = camera.position.clone(),
      q = camera.quaternion.clone();
    const canvas = document.createElement("canvas");
    const c = createPovController({ camera, canvas, world });
    c.setMode("walk");
    c.look({ dx: 30, dy: 20 });
    c.setMode(null);
    expect(camera.position.equals(p)).toBe(true);
    expect(camera.quaternion.equals(q)).toBe(true);
    c.dispose();
  });

  it("defaults POV eye height to 1.62 m in walk, 1.45 m in ride, and honors explicit overrides", () => {
    const routeWorld = {
      ...world,
      buildings: [],
      roads: [
        {
          localId: "r1",
          polylineENU: [
            [0, 0],
            [40, 0],
          ],
          connectorIds: [],
          roadClass: "residential",
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          elevationLayer: 0,
          direction: "both",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
      ],
    } as unknown as WorldData;
    const camera = new THREE.PerspectiveCamera();
    const canvas = document.createElement("canvas");
    const c = createPovController({ camera, canvas, world: routeWorld });

    c.setMode("walk");
    expect(c.diagnostics().position.y).toBeCloseTo(1.62, 4);
    c.update(0.1);
    expect(camera.position.y).toBeCloseTo(1.62, 4);

    c.setMode("ride");
    expect(c.diagnostics().position.y).toBeCloseTo(1.45, 4);
    c.update(0.2);
    expect(camera.position.y).toBeCloseTo(1.45, 4);
    c.dispose();

    const customCam = new THREE.PerspectiveCamera();
    const custom = createPovController({
      camera: customCam,
      canvas,
      world: routeWorld,
      eyeHeight: 1.82,
    });
    custom.setMode("walk");
    expect(customCam.position.y).toBeCloseTo(1.82, 4);
    custom.setMode("ride");
    expect(customCam.position.y).toBeCloseTo(1.82, 4);
    custom.dispose();
  });

  const corridorWorld = {
    ...world,
    manifest: {
      ...world.manifest,
      chunks: [{ localId: "c", bounds: [-25, -10, 25, 10], tier: "core" }],
    },
    buildings: [],
    roads: [
      {
        localId: "corridor",
        polylineENU: [
          [0, 0],
          [20, 0],
        ],
        connectorIds: [],
        roadClass: "primary",
        carriagewayWidth: 10,
        sidewalkWidths: [2, 2],
        elevationLayer: 0,
        direction: "both",
        provenance: { source: "synthetic", quality: "synthetic" },
      },
    ],
  } as unknown as WorldData;

  it("leaves a reduced-motion ride clear of frozen vehicles and restores them after exit", () => {
    const camera = new THREE.PerspectiveCamera();
    const prev = useAppStore.getState();
    const runtime = createLifeRuntime({
      camera,
      world: corridorWorld,
      canvas: document.createElement("canvas"),
      target: new THREE.Vector3(),
      reducedMotion: false,
      invalidate() {},
    });
    try {
      useAppStore.setState({
        lifeEnabled: true,
        viewMode: "ride",
        timeSpeed: 1,
        ridePaused: false,
      });
      runtime.setMode("ride");
      runtime.update(0);
      const agents = runtime.simulation.agents;
      for (const a of agents) a.active = false;
      for (const [index, z] of [0, 4].entries()) {
        Object.assign(agents[index]!, {
          kind: "car",
          active: true,
          fade: 1,
          x: 5,
          y: 0,
          z,
          rotation: Math.PI / 4,
        });
      }
      runtime.update(0);
      expect(runtime.metrics().renderedAgentCount).toBe(2);
      runtime.setReducedMotion(true);
      for (let i = 0; i < 80; i++) runtime.update(0.1);
      expect(runtime.pov.diagnostics().rideEnded).toBe(true);
      expect(camera.position.x).toBeCloseTo(20);
      expect(runtime.simulation.clock).toBe(0);
      expect(runtime.metrics().renderedAgentCount).toBe(1);
      prev.setViewMode("diorama");
      runtime.setMode(null);
      runtime.update(0);
      expect(runtime.metrics().renderedAgentCount).toBe(2);
    } finally {
      runtime.dispose();
      useAppStore.setState(prev, true);
    }
  });

  it("sizes dynamic runtime POV obstacle bounds for a rotated 6.8 m bus", () => {
    const camera = new THREE.PerspectiveCamera();
    const canvas = document.createElement("canvas");
    const target = new THREE.Vector3();
    const prevState = {
      lifeEnabled: useAppStore.getState().lifeEnabled,
      viewMode: useAppStore.getState().viewMode,
      timeSpeed: useAppStore.getState().timeSpeed,
    };

    const runtime = createLifeRuntime({
      camera,
      canvas,
      target,
      world: corridorWorld,
      reducedMotion: false,
      invalidate() {},
    });
    try {
      useAppStore.getState().setLifeEnabled(true);
      useAppStore.getState().setTimeSpeed(0);
      useAppStore.getState().setViewMode("walk");
      runtime.setMode("walk");
      runtime.update(0);

      for (const a of runtime.simulation.agents) a.active = false;
      const bus = runtime.simulation.agents[0]!;
      bus.kind = "bus";
      bus.active = true;
      bus.fade = 1;
      bus.x = 5;
      bus.y = 0.036;
      bus.z = 0;
      bus.rotation = Math.PI / 4;

      runtime.pov.move({ x: 0, z: 1 });
      for (let i = 0; i < 45; i++) runtime.update(1 / 15);
      expect(camera.position.x).toBeLessThan(1.6);
      expect(runtime.pov.diagnostics().collisions).toBeGreaterThan(0);

      for (const baseY of [5, -5]) {
        runtime.setMode(null);
        bus.y = baseY;
        runtime.setMode("walk");
        const previousCollisions = runtime.pov.diagnostics().collisions;
        runtime.pov.move({ x: 0, z: 1 });
        for (let i = 0; i < 45; i++) runtime.update(1 / 15);
        expect(camera.position.x).toBeGreaterThan(9);
        expect(runtime.pov.diagnostics().collisions).toBe(previousCollisions);
      }
    } finally {
      runtime.dispose();
      useAppStore.getState().setLifeEnabled(prevState.lifeEnabled);
      useAppStore.getState().setViewMode(prevState.viewMode);
      useAppStore.getState().setTimeSpeed(prevState.timeSpeed);
    }
  });
});

it("stops an observer before a solid box and handles contact exactly at an edge", () => {
  const empty = { ...world, buildings: [] };
  const bounds = buildCollisionBvh(empty).bounds;
  const x = (bounds.minX + bounds.maxX) / 2;
  const z = (bounds.minZ + bounds.maxZ) / 2;
  const half = Math.min(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ) / 8;
  const radius = half / 4;
  const box = {
    minX: x - half,
    maxX: x + half,
    minZ: z - half,
    maxZ: z + half,
    minY: 0,
    maxY: half,
  };
  const spatial = buildCollisionBvh(empty, [box]);
  expect(spatial.segmentCount).toBe(4);
  const start = { x: box.minX - radius * 2, z };
  const delta = { x: box.minX - start.x, z: 0 };
  const contact = resolveMovement(spatial, start, delta, radius);
  expect(contact.position.x).toBeLessThanOrEqual(box.minX - radius + 1e-6);
  expect(contact.position.z).toBeCloseTo(z);

  for (const edge of [
    { x: box.minX, z },
    { x: box.maxX, z },
    { x, z: box.minZ },
    { x, z: box.maxZ },
  ] as const) {
    const atBoundary = resolveMovement(spatial, edge, { x: 0, z: 0 }, radius);
    expect(
      Math.hypot(atBoundary.position.x - edge.x, atBoundary.position.z - edge.z),
    ).toBeGreaterThanOrEqual(radius - 1e-6);
    const outwardClearance =
      (atBoundary.position.x - edge.x) * Math.sign(edge.x - x) +
      (atBoundary.position.z - edge.z) * Math.sign(edge.z - z);
    expect(outwardClearance).toBeGreaterThanOrEqual(radius - 1e-6);
  }
});

it("resolves exact wall contact toward open space on both sides of a courtyard for either winding", () => {
  const { bounds } = buildCollisionBvh(world);
  const x = (bounds.minX + bounds.maxX) / 2;
  const z = (bounds.minZ + bounds.maxZ) / 2;
  const half = Math.min(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ) / 4;
  const radius = half / 10;
  const square = (size: number): LinearRing => [
    [x - size, z - size],
    [x + size, z - size],
    [x + size, z + size],
    [x - size, z + size],
    [x - size, z - size],
  ];
  for (const reversed of [false, true]) {
    const rings = [square(half), square(half / 2)];
    if (reversed) rings.forEach((ring) => ring.reverse());
    const spatial = buildCollisionBvh({
      ...world,
      buildings: [
        { ...world.buildings[0]!, geometry: { type: "MultiPolygon", coordinates: [rings] } },
      ],
    });
    expect(spatial.segmentCount).toBe(8);
    for (const sign of [-1, 1]) {
      const contact = (offset: number) =>
        resolveMovement(spatial, { x: x + sign * offset, z }, { x: 0, z: 0 }, radius).position;
      expect(sign * (contact(half).x - x)).toBeGreaterThanOrEqual(half + radius);
      expect(sign * (contact(half / 2).x - x)).toBeLessThanOrEqual(half / 2 - radius);
    }
  }
});

it("resolves dynamic obstacles relative to an elevated observer and preserves planar boxes", () => {
  const spatial = buildCollisionBvh({ ...world, buildings: [] });
  const start = { x: -4, z: 0, minY: 5, maxY: 6.5 };
  const delta = { x: 8, z: 0 };
  const box = { minX: -1, maxX: 1, minZ: -1, maxZ: 1 };
  const below = resolveMovement(spatial, start, delta, 0.35, [{ ...box, minY: 0, maxY: 3 }]);
  expect(below.collisions).toBe(0);
  expect(below.position.x).toBeCloseTo(4);
  for (const obstacle of [box, { ...box, minY: 4, maxY: 5.1 }]) {
    const blocked = resolveMovement(spatial, start, delta, 0.35, [obstacle]);
    expect(blocked.collisions).toBeGreaterThan(0);
    expect(blocked.position.x).toBeCloseTo(-1.35, 3);
  }
});

it("ejects an observer when a moving box appears around them and permits movement after the box leaves", () => {
  const empty = { ...world, buildings: [] };
  const spatial = buildCollisionBvh(empty);
  const bounds = spatial.bounds;
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  const half = Math.min(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ) / 8;
  const radius = half / 4;
  const box = {
    minX: cx - half,
    maxX: cx + half,
    minZ: cz - half,
    maxZ: cz + half,
    minY: 0,
    maxY: half,
  };
  const startPositions = [
    { x: cx, z: cz },
    { x: box.maxX - radius, z: cz },
    { x: cx, z: box.minZ + radius },
    { x: cx, z: box.maxZ - radius },
  ];
  for (const start of startPositions) {
    const contact = resolveMovement(spatial, start, { x: 0, z: 0 }, radius, [box]);
    expect(contact.collisions).toBeGreaterThan(0);
    const clearance = Math.max(
      box.minX - contact.position.x,
      contact.position.x - box.maxX,
      box.minZ - contact.position.z,
      contact.position.z - box.maxZ,
    );
    expect(clearance).toBeGreaterThanOrEqual(radius - 1e-6);
    const delta = { x: start.x - contact.position.x, z: start.z - contact.position.z };
    const released = resolveMovement(spatial, contact.position, delta, radius, []);
    expect(released.position.x).toBeCloseTo(start.x);
    expect(released.position.z).toBeCloseTo(start.z);
  }
});
