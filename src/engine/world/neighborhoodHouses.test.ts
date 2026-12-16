import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { confidenceColor } from "@/engine/confidence/wallConfidence";
import { createLifeRenderer } from "@/engine/life/rendering";
import { createLifeSimulation } from "@/engine/life/simulation";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import { planMassingFacades } from "@/world/enrichment/planMassingFacades";
import { planUrbanInfill } from "@/world/enrichment/planUrbanInfill";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { SYNTHETIC_NEIGHBORHOOD } from "@/world/fixtures/syntheticNeighborhood";
import type { Building, PolygonGeometry, WorldData } from "@/world/schema";
import { buildWorldMeshes } from "./buildWorldMeshes";
import { HouseGeometry, rotatedRectFitsPolygon } from "./houseGeometry";
import { createHouseMaterialSet } from "./houseMaterials";
import { addHouseRoof } from "./houseRoofs";
import { buildNeighborhoodHouses } from "./neighborhoodHouses";

function sharedMaterials() {
  const map = new Map<string, THREE.MeshStandardMaterial>();
  return {
    factory(color: string, roughness = 0.82, metalness = 0) {
      const key = `${color}:${roughness}:${metalness}`;
      let mat = map.get(key);
      if (!mat) {
        mat = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        map.set(key, mat);
      }
      return mat;
    },
    dispose() {
      map.forEach((m) => m.dispose());
    },
  };
}

function countVisibleLayer0Meshes(root: THREE.Object3D): number {
  let count = 0;
  const walk = (obj: THREE.Object3D) => {
    if (!obj.visible) return;
    if (obj instanceof THREE.InstancedMesh) {
      if (obj.layers.isEnabled(0) && obj.count > 0) count += 1;
    } else if (obj instanceof THREE.Mesh && obj.layers.isEnabled(0)) {
      count += 1;
    }
    for (const child of obj.children) walk(child);
  };
  walk(root);
  return count;
}

describe("Saigon neighborhood visuals and presentation controls", () => {
  let cachedPlans: {
    massingPlan: ReturnType<typeof planMassing>;
    facadePlan: ReturnType<typeof planMassingFacades>;
    infillPlan: ReturnType<typeof planUrbanInfill>;
  } | null = null;

  function canonicalPlans() {
    if (!cachedPlans) {
      const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
      const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
      const infillPlan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
      cachedPlans = { massingPlan, facadePlan, infillPlan };
    }
    return cachedPlans;
  }

  it("highlights a selected massing building via single overlay proxy without exploding layer-0 meshes", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan, infillPlan } = canonicalPlans();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );
    try {
      const beforeCount = countVisibleLayer0Meshes(bundle.group);
      const targetId = massingPlan.items[0]!.sourceBuildingId;

      bundle.setSelectedFeature(targetId);
      const afterCount = countVisibleLayer0Meshes(bundle.group);
      expect(afterCount - beforeCount).toBeGreaterThanOrEqual(1);
      expect(afterCount - beforeCount).toBeLessThanOrEqual(3);

      const estimatedGroup = bundle.layers.buildings.getObjectByName("estimated-massing")!;
      let selectedOverlay: THREE.Mesh | null = null;
      let mergedShellVisible = false;
      estimatedGroup.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh) || obj instanceof THREE.InstancedMesh) return;
        if (obj.userData["mergedStatic"] && obj.visible) mergedShellVisible = true;
        if (obj.userData["staticPickProxy"] && obj.layers.isEnabled(0)) selectedOverlay = obj;
      });
      expect(mergedShellVisible).toBe(true);
      expect(selectedOverlay).not.toBeNull();
      const overlayMat = (selectedOverlay as unknown as THREE.Mesh)
        .material as THREE.MeshStandardMaterial;
      expect(overlayMat.emissive.getHexString()).toBe("c99422");
      expect(overlayMat.polygonOffset).toBe(true);

      bundle.setSelectedFeature(null);
      expect(countVisibleLayer0Meshes(bundle.group)).toBe(beforeCount);

      // Hiding estimated-urban-infill must leave zero orphaned infill roofs/trim inside estimated-massing.
      const infillGroup = bundle.layers.buildings.getObjectByName("estimated-urban-infill")!;
      infillGroup.visible = false;
      bundle.group.updateMatrixWorld(true);
      const down = new THREE.Vector3(0, -1, 0);
      const origin = new THREE.Vector3();
      const ray = new THREE.Raycaster();
      let leakedHits = 0;
      for (const item of infillPlan.items) {
        origin.set(item.center[0], 100, item.center[1]);
        ray.set(origin, down);
        if (ray.intersectObject(estimatedGroup, true).length > 0) leakedHits += 1;
      }
      expect(leakedHits).toBe(0);
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20_000);

  it("applies flat untextured confidence materials and toggles neighborhood night windows cleanly", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan } = canonicalPlans();
    const bundle = buildWorldMeshes(HOME_NEIGHBORHOOD, factory, "vi", massingPlan, facadePlan);
    try {
      const nightMesh = bundle.group.getObjectByName(
        "night-building-windows",
      ) as THREE.InstancedMesh;
      const fullNightCount = nightMesh.count;
      expect(fullNightCount).toBeGreaterThan(0);
      expect(fullNightCount).toBeLessThanOrEqual(2600);

      bundle.setConfidenceVisible(true);
      expect(bundle.layers.buildings.getObjectByName("estimated-massing")?.visible).toBe(false);
      expect(nightMesh.count).toBeLessThan(fullNightCount);
      expect(nightMesh.count).toBeGreaterThan(0);

      const focalMesh = bundle.layers.buildings
        .getObjectByName("building:building-focal-home")!
        .getObjectByProperty("isMesh", true) as THREE.Mesh;
      const focalMat = focalMesh.material as THREE.MeshStandardMaterial;
      expect(focalMat.vertexColors).toBe(false);
      expect(focalMat.map).toBeNull();
      expect(`#${focalMat.color.getHexString()}`).toBe(confidenceColor("known"));

      const unknownId = massingPlan.items[0]!.sourceBuildingId;
      const unknownMesh = bundle.layers.buildings
        .getObjectByName(`building:${unknownId}`)!
        .getObjectByProperty("isMesh", true) as THREE.Mesh;
      const unknownMat = unknownMesh.material as THREE.MeshStandardMaterial;
      expect(unknownMat.vertexColors).toBe(false);
      expect(unknownMat.map).toBeNull();
      expect(`#${unknownMat.color.getHexString()}`).toBe(confidenceColor("unknown"));

      bundle.setConfidenceVisible(false);
      expect(nightMesh.count).toBe(fullNightCount);
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20_000);

  it("disposes every neighborhood geometry and material on bundle teardown", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan } = canonicalPlans();
    const bundle = buildWorldMeshes(HOME_NEIGHBORHOOD, factory, "vi", massingPlan);
    const hoodGroup = bundle.layers.buildings.getObjectByName("neighborhood-houses")!;
    expect(hoodGroup).toBeTruthy();

    const geoDisposes: ReturnType<typeof vi.fn>[] = [];
    const matDisposes = new Map<THREE.Material, ReturnType<typeof vi.fn>>();
    hoodGroup.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const gSpy = vi.fn();
      obj.geometry.addEventListener("dispose", gSpy);
      geoDisposes.push(gSpy);
      const mat = obj.material as THREE.Material;
      if (!matDisposes.has(mat)) {
        const mSpy = vi.fn();
        mat.addEventListener("dispose", mSpy);
        matDisposes.set(mat, mSpy);
      }
    });
    expect(geoDisposes.length).toBeGreaterThanOrEqual(3);
    expect(matDisposes.size).toBeGreaterThanOrEqual(3);

    bundle.dispose();
    for (const spy of geoDisposes) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of matDisposes.values()) expect(spy).toHaveBeenCalledTimes(1);
    dispose();
  }, 20_000);

  it("occludes shared party walls and keeps projections clear of adjacent buildings and roads", () => {
    const makeRect = (id: string, x0: number, x1: number, z0: number, z1: number): Building => ({
      localId: id,
      footprintKind: "footprint",
      wallHeight: 0,
      roofType: "flat",
      geometry: {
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
      },
      provenance: { source: "osm", quality: "unknown" },
    });
    const world: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: false },
      roads: [
        {
          localId: "test-main",
          polylineENU: [
            [-20, -4.4],
            [20, -4.4],
          ],
          connectorIds: [],
          roadClass: "primary",
          carriagewayWidth: 8,
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: { source: "osm", quality: "unknown" },
        },
      ],
      buildings: [makeRect("house-a", 0, 5, 0, 10), makeRect("house-b", 5.04, 10.04, 0, 10)],
      lots: [],
    };
    const massingPlan = {
      origin: "estimated_procedural" as const,
      seed: 42,
      items: world.buildings.map((b) => ({
        localId: `massing-${b.localId}`,
        sourceBuildingId: b.localId,
        origin: "estimated_procedural" as const,
        footprint: b.geometry,
        position: [b.localId === "house-a" ? 2.5 : 7.54, 5] as [number, number],
        levels: 3,
        wallHeight: 9.9,
        roofType: "flat" as const,
      })),
      skippedSourceBuildingIds: [],
    };
    const disposables: { dispose: () => void }[] = [];
    const houseMats = createHouseMaterialSet(disposables);
    const result = buildNeighborhoodHouses(world, massingPlan, null, null, houseMats, disposables);
    try {
      const trimMesh = result.group.getObjectByName("neighborhood-facades:trim") as THREE.Mesh;
      expect(trimMesh).toBeInstanceOf(THREE.Mesh);
      const pos = trimMesh.geometry.getAttribute("position");
      const norm = trimMesh.geometry.getAttribute("normal");
      let sharedPartyWallQuads = 0;
      let roadEncroachments = 0;
      for (let i = 0; i < pos.count; i += 3) {
        const cx = (pos.getX(i) + pos.getX(i + 1) + pos.getX(i + 2)) / 3;
        const cy = (pos.getY(i) + pos.getY(i + 1) + pos.getY(i + 2)) / 3;
        const cz = (pos.getZ(i) + pos.getZ(i + 1) + pos.getZ(i + 2)) / 3;
        const nx = (norm.getX(i) + norm.getX(i + 1) + norm.getX(i + 2)) / 3;
        const ny = (norm.getY(i) + norm.getY(i + 1) + norm.getY(i + 2)) / 3;
        // Shared party gap is x in [5.0, 5.04] below roofline (cy < 9.85).
        if (Math.abs(ny) < 0.2 && Math.abs(nx) > 0.7 && cy < 9.85 && cx > 4.98 && cx < 5.06) {
          sharedPartyWallQuads += 1;
        }
        // Carriageway edge is at z = -0.4; clearance requires z >= -0.05 (road halfWidth + 0.35 m).
        if (cy < 9.85 && cz < -0.06) {
          roadEncroachments += 1;
        }
      }
      expect(sharedPartyWallQuads).toBe(0);
      expect(roadEncroachments).toBe(0);
      result.group.updateMatrixWorld(true);
      const roofRay = new THREE.Raycaster(
        new THREE.Vector3(2.5, 50, 5),
        new THREE.Vector3(0, -1, 0),
      );
      const roofHit = roofRay.intersectObject(result.group, true)[0];
      expect(roofHit?.point.y).toBeCloseTo(9.9 + 0.16, 2);
    } finally {
      disposables.forEach((d) => d.dispose());
    }
  });

  it("enforces rotated tum polygon containment, outward FrontSide winding, and strict roof height limits", () => {
    const lShape: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [8, 0],
          [8, 3],
          [3, 3],
          [3, 8],
          [0, 8],
          [0, 0],
        ],
      ],
    };
    // Center of bbox (4, 4) lies inside the concave notch -> rotated tum MUST be rejected.
    expect(rotatedRectFitsPolygon(lShape, 4, 4, 1, 0, 1.1, 1.1)).toBe(false);
    // Inside the bottom-left wing (1.5, 1.5) fits cleanly.
    expect(rotatedRectFitsPolygon(lShape, 1.5, 1.5, 1, 0, 1.0, 1.0)).toBe(true);

    const rect: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [7, 0],
          [7, 6],
          [0, 6],
          [0, 0],
        ],
      ],
    };
    const limits: ReadonlyArray<readonly ["corrugated" | "flat" | "terrace_tum", number]> = [
      ["corrugated", 0.18],
      ["flat", 0.16],
      ["terrace_tum", 2.26],
    ];
    for (const [roofType, maxAllowance] of limits) {
      const builders = {
        corrugated: new HouseGeometry(),
        terrace: new HouseGeometry(),
        clay: new HouseGeometry(),
        trim: new HouseGeometry(),
      };
      addHouseRoof(
        {
          id: `roof-check-${roofType}`,
          footprint: rect,
          baseElevation: 0,
          wallHeight: 6.6,
          roofType,
          wallColor: "#dfd3be",
          levels: 2,
        },
        builders,
      );
      let totalVerts = 0;
      for (const builder of Object.values(builders)) {
        const geo = builder.build();
        if (!geo) continue;
        const pos = geo.getAttribute("position");
        const norm = geo.getAttribute("normal");
        totalVerts += pos.count;
        const a = new THREE.Vector3();
        const b = new THREE.Vector3();
        const c = new THREE.Vector3();
        const n = new THREE.Vector3();
        for (let i = 0; i < pos.count; i += 3) {
          a.fromBufferAttribute(pos, i);
          b.fromBufferAttribute(pos, i + 1);
          c.fromBufferAttribute(pos, i + 2);
          expect(Math.max(a.y, b.y, c.y)).toBeLessThanOrEqual(6.6 + maxAllowance + 1e-4);
          n.fromBufferAttribute(norm, i);
          const faceCross = b.clone().sub(a).cross(c.clone().sub(a));
          expect(faceCross.dot(n)).toBeGreaterThanOrEqual(0);
        }
        geo.dispose();
      }
      expect(totalVerts).toBeGreaterThan(0);
    }
  });

  it("emits 4-tri positive-determinant night windows capped at 2600 instances", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan, infillPlan } = canonicalPlans();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );
    try {
      const windows = bundle.group.getObjectByName("night-building-windows") as THREE.InstancedMesh;
      expect(windows).toBeInstanceOf(THREE.InstancedMesh);
      expect(windows.count).toBeGreaterThan(200);
      expect(windows.count).toBeLessThanOrEqual(2600);
      // 4-triangle skirtless double-face quad = 12 vertices (67% fewer tris than 12-tri BoxGeometry).
      expect(windows.geometry.getAttribute("position").count).toBe(12);
      const mat = new THREE.Matrix4();
      for (let i = 0; i < windows.count; i += 1) {
        windows.getMatrixAt(i, mat);
        expect(mat.determinant()).toBeGreaterThan(0);
      }
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20_000);

  it("swaps and disposes life renderer geometries cleanly when switching between mid and low tiers", () => {
    const sim = createLifeSimulation(SYNTHETIC_NEIGHBORHOOD, 12345);
    const renderer = createLifeRenderer(sim, "mid");
    try {
      const kindMeshes = renderer.group.children.filter(
        (child): child is THREE.InstancedMesh =>
          child instanceof THREE.InstancedMesh && child.name !== "life-headlamps",
      );
      expect(kindMeshes).toHaveLength(20);
      const midGeos = kindMeshes.map((m) => m.geometry);
      const midDisposeSpies = midGeos.map((g) => {
        const spy = vi.fn();
        g.addEventListener("dispose", spy);
        return spy;
      });

      renderer.update(1 / 30, { tier: "low", fps: 60, density: 1, hour: 12, speed: 1 });
      for (const spy of midDisposeSpies) expect(spy).toHaveBeenCalledTimes(1);
      const lowGeos = kindMeshes.map((m) => m.geometry);
      for (let i = 0; i < lowGeos.length; i += 1) {
        expect(lowGeos[i]).not.toBe(midGeos[i]);
      }

      const lowDisposeSpies = lowGeos.map((g) => {
        const spy = vi.fn();
        g.addEventListener("dispose", spy);
        return spy;
      });
      renderer.update(1 / 30, { tier: "mid", fps: 60, density: 1, hour: 12, speed: 1 });
      for (const spy of lowDisposeSpies) expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      renderer.dispose();
      sim.dispose();
    }
  });
});
