import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { LIFE_DIMENSIONS, LIFE_KINDS, type LifeKind } from "@/engine/life/dimensions";
import { createLifeRenderer } from "@/engine/life/rendering";
import {
  createLifeSimulation,
  type LifeAgent,
  type LifeSimulation,
} from "@/engine/life/simulation";
import type { WorldData } from "@/world/schema";

const world = {
  manifest: {
    schemaVersion: "1.0",
    datasetRevision: "release-synthetic",
    units: "metres",
    frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
    isSynthetic: true,
    chunks: [],
    assetHashes: {},
    licences: ["CC0-1.0"],
    coverage: { quality: "synthetic", sourceCount: 1 },
  },
  roads: [
    {
      localId: "road",
      polylineENU: [
        [-100, 0],
        [100, 0],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 7,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    },
  ],
  buildings: [],
  lots: [],
} as WorldData;

describe("P9 presentation resource ownership", () => {
  it("does not allocate actor meshes or shaders for an unusable graph", () => {
    const simulation = createLifeSimulation({ ...world, roads: [] }, 42);
    expect(simulation.graph.enabled).toBe(false);
    const rendering = createLifeRenderer(simulation);
    const scene = new THREE.Scene();
    scene.add(rendering.group);
    rendering.setVisible(true);
    rendering.update(0.1, { visible: true });
    expect(rendering.group.children).toHaveLength(0);
    expect(rendering.group.visible).toBe(false);
    expect(simulation.agents).toHaveLength(0);
    rendering.dispose();
    rendering.dispose();
    expect(scene.children).toHaveLength(0);
    simulation.dispose();
  });

  it("releases every instance buffer including headlamps and removes the old group once", () => {
    const scene = new THREE.Scene();
    const simulation = createLifeSimulation(world, 42);
    expect(simulation.graph.enabled).toBe(true);
    const rendering = createLifeRenderer(simulation);
    scene.add(rendering.group);
    const meshes = rendering.group.children.slice() as THREE.InstancedMesh[];
    const disposed: string[] = [];
    let disposedGeometries = 0;
    let disposedMaterials = 0;
    for (const mesh of meshes) {
      mesh.addEventListener("dispose", () => disposed.push(mesh.name));
      mesh.geometry.addEventListener("dispose", () => {
        disposedGeometries++;
      });
      (mesh.material as THREE.Material).addEventListener("dispose", () => {
        disposedMaterials++;
      });
    }
    expect(meshes).toHaveLength(21);
    expect(meshes.some((mesh) => mesh.name === "life-headlamps")).toBe(true);
    rendering.dispose();
    rendering.dispose();
    expect(disposed.sort()).toEqual(meshes.map((mesh) => mesh.name).sort());
    expect(disposedGeometries).toBe(21);
    expect(disposedMaterials).toBe(21);
    expect(scene.children).toHaveLength(0);
    expect(rendering.group.children).toHaveLength(0);
    simulation.dispose();
  });
});

it("keeps true 1:1 presentation invariant under setDiorama while preserving actor positions and resource counts", () => {
  const simulation = createLifeSimulation(world, 42),
    rendering = createLifeRenderer(simulation);
  rendering.update(1, { speed: 1, visible: true, hour: 12 });
  rendering.update(0, { speed: 0, visible: true, hour: 12 });
  const meshes = rendering.group.children as THREE.InstancedMesh[];
  const mesh = meshes.find((mesh) => mesh.count > 0 && mesh.name !== "life-headlamps")!;
  const before = new THREE.Matrix4();
  mesh.getMatrixAt(0, before);
  const actors = JSON.stringify(simulation.agents);
  rendering.setDiorama(true);
  rendering.update(0, { speed: 0, visible: true, hour: 12 });
  const enlarged = new THREE.Matrix4();
  mesh.getMatrixAt(0, enlarged);
  expect(enlarged.elements[12]).toBe(before.elements[12]);
  expect(enlarged.elements[14]).toBe(before.elements[14]);
  const scale = (matrix: THREE.Matrix4) => new THREE.Vector3().setFromMatrixScale(matrix).x;
  expect(scale(enlarged) / scale(before)).toBeCloseTo(1, 4);
  expect(JSON.stringify(simulation.agents)).toBe(actors);
  expect(meshes).toHaveLength(21);
  rendering.setDiorama(false);
  rendering.update(0, { speed: 0, visible: true, hour: 12 });
  const restored = new THREE.Matrix4();
  mesh.getMatrixAt(0, restored);
  expect(restored.elements).toEqual(before.elements);
  rendering.dispose();
  simulation.dispose();
});

const stubSimulation = (agents: LifeAgent[], tier: "low" | "mid"): LifeSimulation => ({
  graph: {
    enabled: true,
    disabledReason: "",
    edges: [],
    nodes: [],
    bounds: [-10, -10, 10, 10],
  },
  agents,
  clock: 0,
  diagnostics: {
    agentCount: agents.length,
    simulatedSeconds: 0,
    droppedCatchup: 0,
    graphEnabled: true,
    tier,
    fps: 60,
  },
  update() {},
  dispose() {},
});

const makeAgent = (id: number, kind: LifeKind, rotation = 0): LifeAgent => ({
  id,
  kind,
  x: 0,
  y: 0,
  z: 0,
  rotation,
  speed: 0,
  targetSpeed: 0,
  edge: 0,
  distance: 0,
  fade: 1,
  active: true,
  seed: id,
  direction: 1,
  ending: false,
  transitions: 0,
  junction: -1,
});

describe("P9 true 1:1 scale, fixed non-tinted materials, heading and lamps", () => {
  it.each(["low", "mid"] as const)(
    "grounds all 10 life kinds at Y=0 with exact metric bounds and non-tinted fixed meshes at %s tier",
    (tier) => {
      const agents = LIFE_KINDS.map((kind, i) => makeAgent(i + 1, kind, 0));
      const sim = stubSimulation(agents, tier);
      const rendering = createLifeRenderer(sim);
      rendering.update(0, { visible: true, hour: 12 });

      const children = rendering.group.children as THREE.InstancedMesh[];
      expect(children).toHaveLength(21);
      const byName = new Map(children.map((m) => [m.name, m]));

      const size = new THREE.Vector3();
      rendering.group.updateWorldMatrix(true, true);
      const unionBox = new THREE.Box3();
      const variantMat = new THREE.Matrix4();
      const fixedMat = new THREE.Matrix4();
      for (const kind of LIFE_KINDS) {
        const variantMesh = byName.get(`life-${kind}`)!;
        const fixedMesh = byName.get(`life-${kind}-fixed`)!;
        expect(variantMesh).toBeDefined();
        expect(fixedMesh).toBeDefined();
        expect(variantMesh.count).toBe(1);
        expect(fixedMesh.count).toBe(1);
        expect(variantMesh.instanceColor).not.toBeNull();
        expect(fixedMesh.instanceColor).toBeNull();
        variantMesh.getMatrixAt(0, variantMat);
        fixedMesh.getMatrixAt(0, fixedMat);
        expect(Array.from(fixedMat.elements)).toEqual(Array.from(variantMat.elements));
        variantMat.premultiply(variantMesh.matrixWorld);
        fixedMat.premultiply(fixedMesh.matrixWorld);
        expect(fixedMat.equals(variantMat)).toBe(true);

        variantMesh.geometry.computeBoundingBox();
        fixedMesh.geometry.computeBoundingBox();
        unionBox.copy(variantMesh.geometry.boundingBox!).union(fixedMesh.geometry.boundingBox!);
        expect(unionBox.min.y).toBeGreaterThanOrEqual(-0.002);
        expect(unionBox.min.y).toBeLessThanOrEqual(0.002);

        unionBox.getSize(size);
        const dims = LIFE_DIMENSIONS[kind];
        expect(Math.abs(size.y - dims.height)).toBeLessThanOrEqual(0.025);
        expect(size.x).toBeLessThanOrEqual(dims.width + 0.02);
        expect(size.z).toBeLessThanOrEqual(dims.length + 0.02);
        if (kind === "bus") {
          const sightline = new THREE.Raycaster(
            new THREE.Vector3(0, size.y * 0.66, -size.z),
            new THREE.Vector3(0, 0, 1),
          );
          const rear = new THREE.Mesh(fixedMesh.geometry, new THREE.MeshBasicMaterial());
          const toBody = variantMat.clone().invert();
          rear.matrixWorld.multiplyMatrices(toBody, fixedMat);
          try {
            const body = new THREE.Mesh(variantMesh.geometry, rear.material);
            body.matrixWorld.multiplyMatrices(toBody, variantMat);
            const rearHits = sightline.intersectObjects([body, rear], false);
            const [glass] = rearHits;
            expect(glass).toBeDefined();
            expect(glass!.distance).toBeLessThan(size.z / 2 + 0.03);
            expect(glass!.distance).toBeGreaterThanOrEqual(size.z / 2);
            const visibleRear = rearHits.filter((hit) => hit.distance - glass!.distance < 1e-5);
            expect(visibleRear.every((hit) => hit.object === rear)).toBe(true);
            const rearFinishes = visibleRear.map((hit) =>
              new THREE.Color()
                .fromBufferAttribute(rear.geometry.getAttribute("color"), hit.face!.a)
                .getHex(),
            );
            expect(new Set(rearFinishes)).toEqual(new Set([0x1d2b3a]));
            const sideRay = new THREE.Raycaster();
            for (const side of [-1, 1]) {
              for (const along of [-2.85, -1.6, -0.42, 0.54, 1.2, 2.8]) {
                sideRay.set(
                  new THREE.Vector3(2 * side, 2.235, along),
                  new THREE.Vector3(-side, 0, 0),
                );
                const [joint] = sideRay.intersectObjects([body, rear]);
                expect(joint).toBeDefined();
                expect(joint!.point.x * side).toBeGreaterThan(1);
              }
            }
            const colors = fixedMesh.geometry.getAttribute("color");
            for (const leaf of [-1, 1]) {
              const center = 1.08 + leaf * 0.246;
              for (const height of [0.63, 0.79, 1.25, 1.74, 2.27]) {
                sideRay.set(new THREE.Vector3(-2, height, center), new THREE.Vector3(1, 0, 0));
                const hits = sideRay.intersectObjects([body, rear]);
                expect(hits.length).toBeGreaterThan(0);
                const visible = hits.filter((hit) => hit.distance - hits[0]!.distance < 1e-5);
                expect(visible.every((hit) => hit.object === rear)).toBe(true);
                const finishes = visible.map((hit) =>
                  new THREE.Color().fromBufferAttribute(colors, hit.face!.a).getHex(),
                );
                expect(new Set(finishes)).toEqual(new Set([height < 1.18 ? 0x202b30 : 0x1d2b3a]));
              }
            }
          } finally {
            rear.material.dispose();
          }
        }
      }

      rendering.update(0, { visible: false, hour: 12 });
      expect(rendering.group.visible).toBe(false);
      rendering.update(0, { visible: true, hour: 12 });
      expect(rendering.group.visible).toBe(true);

      const pedVariant = byName.get("life-pedestrian")!;
      const pedFixed = byName.get("life-pedestrian-fixed")!;
      pedVariant.geometry.computeBoundingBox();
      pedFixed.geometry.computeBoundingBox();
      const pedBox = pedVariant.geometry.boundingBox!.clone().union(pedFixed.geometry.boundingBox!);
      expect(pedBox.max.y).toBeGreaterThanOrEqual(1.62);
      expect(pedBox.max.y).toBeLessThanOrEqual(1.72);

      const busVariant = byName.get("life-bus")!;
      const busFixed = byName.get("life-bus-fixed")!;
      busVariant.geometry.computeBoundingBox();
      busFixed.geometry.computeBoundingBox();
      const busBox = busVariant.geometry.boundingBox!.clone().union(busFixed.geometry.boundingBox!);
      busBox.getSize(size);
      expect(size.z).toBeGreaterThanOrEqual(6.65);
      expect(size.z).toBeLessThanOrEqual(6.9);

      rendering.dispose();
    },
  );

  it.each([0, Math.PI / 2, -Math.PI * 0.75])(
    "aligns local +Z forward and front/rear lamp axes along travel heading r=%f",
    (rotation) => {
      const agents = [
        makeAgent(1, "bus", rotation),
        makeAgent(2, "car", rotation),
        makeAgent(3, "motorbike", rotation),
      ];
      const sim = stubSimulation(agents, "mid");
      const rendering = createLifeRenderer(sim);
      rendering.update(0, { visible: true, hour: 12 });

      const children = rendering.group.children as THREE.InstancedMesh[];
      const carMesh = children.find((m) => m.name === "life-car")!;
      const lampsMesh = children.find((m) => m.name === "life-headlamps")!;

      const mat = new THREE.Matrix4();
      carMesh.getMatrixAt(0, mat);
      const localPlusZ = new THREE.Vector3(0, 0, 1).applyMatrix4(mat).normalize();
      expect(localPlusZ.x).toBeCloseTo(Math.cos(rotation), 4);
      expect(localPlusZ.z).toBeCloseTo(Math.sin(rotation), 4);

      expect(lampsMesh.count).toBe(10);
      const dayHeadLum: number[] = [];
      const checkLamps = (expectedCount: number) => {
        expect(lampsMesh.count).toBe(expectedCount);
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const scl = new THREE.Vector3();
        const lampFwd = new THREE.Vector3();
        const col = new THREE.Color();
        const fwdX = Math.cos(rotation);
        const fwdZ = Math.sin(rotation);
        const rightX = -Math.sin(rotation);
        const rightZ = Math.cos(rotation);
        let fronts = 0;
        let rears = 0;
        let busLamps = 0;
        let carLamps = 0;
        let motoLamps = 0;
        for (let i = 0; i < lampsMesh.count; i++) {
          lampsMesh.getMatrixAt(i, mat);
          mat.decompose(pos, quat, scl);
          lampsMesh.getColorAt(i, col);
          expect(pos.y).toBeGreaterThan(0.5);
          expect(pos.y).toBeLessThan(1.0);
          lampFwd.set(0, 0, 1).applyQuaternion(quat).normalize();
          expect(lampFwd.x).toBeCloseTo(fwdX, 4);
          expect(lampFwd.z).toBeCloseTo(fwdZ, 4);

          const proj = pos.x * fwdX + pos.z * fwdZ;
          const absProj = Math.abs(proj);
          const side = Math.abs(pos.x * rightX + pos.z * rightZ);
          expect(side).toBeLessThanOrEqual(0.95);
          if (absProj > 3.37 && absProj < 3.41) busLamps++;
          else if (absProj > 2.13 && absProj < 2.16) carLamps++;
          else if (absProj > 0.665 && absProj < 0.74) motoLamps++;

          if (proj > 0) {
            fronts++;
            expect(col.b).toBeGreaterThan(0.5);
            dayHeadLum.push(col.r + col.g + col.b);
          } else {
            rears++;
            expect(col.r).toBeGreaterThan(col.b * 2);
          }
        }
        expect(fronts).toBe(5);
        expect(rears).toBe(5);
        expect(busLamps).toBe(4);
        expect(carLamps).toBe(4);
        expect(motoLamps).toBe(2);
      };

      checkLamps(10);
      const daySample = dayHeadLum[0]!;
      dayHeadLum.length = 0;
      rendering.update(0, { visible: true, hour: 22 });
      checkLamps(10);
      expect(dayHeadLum[0]!).toBeGreaterThan(daySample);

      rendering.dispose();
    },
  );

  it("refreshes offscreen bodies and lights when the camera turns while time is paused", () => {
    const car = { ...makeAgent(0, "car"), z: -15 };
    const bike = { ...makeAgent(1, "motorbike"), z: 15 };
    const renderer = createLifeRenderer(stubSimulation([car, bike], "low"));
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
    const count = (name: string) =>
      (renderer.group.getObjectByName(name) as THREE.InstancedMesh).count;
    try {
      renderer.update(0, { visible: true }, true);
      renderer.syncMatrices(camera);
      expect(count("life-car")).toBe(1);
      expect(count("life-motorbike-fixed")).toBe(0);
      expect(count("life-headlamps")).toBe(4);
      camera.rotation.y = Math.PI;
      renderer.syncMatrices(camera);
      expect(count("life-car-fixed")).toBe(0);
      expect(count("life-motorbike")).toBe(1);
      expect(count("life-headlamps")).toBe(2);
      expect(renderer.renderedInstanceCount).toBe(1);
      expect(car.active && bike.active).toBe(true);
    } finally {
      renderer.dispose();
    }
  });

  it("tracks only active visible instanced counts within tier cap in renderedInstanceCount", () => {
    const lowAgents: LifeAgent[] = [
      ...Array.from({ length: 70 }, (_, idx) => makeAgent(idx + 1, "motorbike")),
      { ...makeAgent(200, "car"), active: false },
      { ...makeAgent(201, "pedestrian"), fade: 0.01 },
    ];
    const sim = stubSimulation(lowAgents, "low");
    const rendering = createLifeRenderer(sim);
    rendering.update(0, { visible: true, hour: 12 });
    // Low tier caps each kind at 60 active instances; inactive and below-0.05 fade slots stay excluded.
    expect(rendering.renderedInstanceCount).toBe(60);

    rendering.setVisible(false);
    expect(rendering.renderedInstanceCount).toBe(0);
    rendering.setVisible(true);
    expect(rendering.renderedInstanceCount).toBe(60);
    rendering.update(0, { visible: false, hour: 12 });
    expect(rendering.renderedInstanceCount).toBe(0);
    rendering.setVisible(true);
    expect(rendering.renderedInstanceCount).toBe(60);
    rendering.update(0, { visible: true, hour: 12 });
    expect(rendering.renderedInstanceCount).toBe(60);

    lowAgents.length = 0;
    rendering.update(0.1, { visible: false, hour: 12 });
    expect(rendering.renderedInstanceCount).toBe(0);
    rendering.setVisible(true);
    expect(rendering.renderedInstanceCount).toBe(0);
    for (const mesh of rendering.group.children as THREE.InstancedMesh[]) {
      expect(mesh.count).toBe(0);
    }

    lowAgents.push(
      { ...makeAgent(301, "motorbike"), x: 42, z: -17 },
      { ...makeAgent(302, "car"), x: -11, z: 23 },
    );
    rendering.update(0.1, { visible: false, hour: 22 });
    expect(rendering.renderedInstanceCount).toBe(0);
    rendering.setVisible(true);
    expect(rendering.renderedInstanceCount).toBe(2);
    const byName = new Map(
      (rendering.group.children as THREE.InstancedMesh[]).map((m) => [m.name, m]),
    );
    const mat = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    byName.get("life-motorbike")!.getMatrixAt(0, mat);
    pos.setFromMatrixPosition(mat);
    expect(pos.x).toBeCloseTo(42, 4);
    expect(pos.z).toBeCloseTo(-17, 4);
    byName.get("life-car")!.getMatrixAt(0, mat);
    pos.setFromMatrixPosition(mat);
    expect(pos.x).toBeCloseTo(-11, 4);
    expect(pos.z).toBeCloseTo(23, 4);
    expect(byName.get("life-motorbike")!.count).toBe(1);
    expect(byName.get("life-car")!.count).toBe(1);
    expect(byName.get("life-headlamps")!.count).toBe(6);

    rendering.dispose();
    expect(rendering.renderedInstanceCount).toBe(0);
  });
});
