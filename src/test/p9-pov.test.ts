import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { buildCollisionBvh, resolveMovement } from "@/engine/life/collision";
import { createPovController } from "@/engine/life/pov";
import { createLifeRuntime } from "@/engine/life/runtime";
import { useAppStore } from "@/state/appStore";
import type { WorldData } from "@/world/schema";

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
    } finally {
      runtime.dispose();
      useAppStore.getState().setLifeEnabled(prevState.lifeEnabled);
      useAppStore.getState().setViewMode(prevState.viewMode);
      useAppStore.getState().setTimeSpeed(prevState.timeSpeed);
    }
  });
});
