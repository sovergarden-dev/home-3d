import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { buildCollisionBvh, resolveMovement } from "@/engine/life/collision";
import { createPovController } from "@/engine/life/pov";
import { createLifeRuntime } from "@/engine/life/runtime";
import { useAppStore } from "@/state/appStore";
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
  it("builds a BVH and slides/clamps instead of tunnelling", () => {
    const b = buildCollisionBvh(world);
    expect(b.segmentCount).toBe(4);
    const r = resolveMovement(b, { x: -2, z: 0 }, { x: 3, z: 1 }, 0.2);
    expect(r.position.x).toBeLessThan(-1);
    expect(r.position.z).toBeGreaterThan(0);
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

  it("sizes dynamic runtime POV obstacle bounds for a rotated 6.8 m bus", () => {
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
