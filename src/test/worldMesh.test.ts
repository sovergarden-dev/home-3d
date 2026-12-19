import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { pickFeature } from "@/engine/interaction/featurePicking";
import { createLifeRenderer } from "@/engine/life/rendering";
import { buildLifeGraph } from "@/engine/life/graph";
import { buildRoutingNetwork, samplePieceChain } from "@/engine/life/routing";
import { createLifeSimulation } from "@/engine/life/simulation";
import { buildWorldMeshes, sidewalkMeshPoints } from "@/engine/world/buildWorldMeshes";
import { createSurroundingsMeshes } from "@/engine/world/surroundingsMeshes";
import {
  computeRoadJunctionHulls,
  createRaisedSidewalkElevationIndex,
  createRoadSurfaceIndex,
  getCachedRaisedSidewalkElevationIndex,
  getCachedRaisedSidewalks,
  getCachedRoadSurfaceIndex,
  getCachedStructureSidewalks,
  isElevatedFootprintStepSupported,
  isElevatedSegmentContinuouslySupported,
  isInterpolatedFootprintSupported,
  offsetPolyline,
  planProceduralStreetTrim,
  planRaisedSidewalks,
  planStructureSidewalks,
  raisedSidewalkPointPosAt,
  raisedSidewalkPointTopYAt,
  resolveRoadSurfaceStyle,
  resolveSidewalkWidths,
  ribbonQuadToSimplePolygons,
  ribbonQuadToTriangulatedPolygons,
  roadSurfaceRenderElevation,
  sampleBridgeSidewalkElevation,
  sampleRaisedSidewalkElevation,
  sampleRoadCarriagewayAxes,
  sampleRoadSurfaceElevation,
  sampleWalkerSupportSurface,
  SIDEWALK_CURB_WIDTH_METRES,
  SIDEWALK_RISE_METRES,
  groundSurfaceElevation,
  type RaisedSidewalkPlan,
} from "@/engine/world/streetStyling";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import { planMassingFacades } from "@/world/enrichment/planMassingFacades";
import { planSurroundings } from "@/world/enrichment/planSurroundings";
import { planUrbanInfill } from "@/world/enrichment/planUrbanInfill";
import { SYNTHETIC_NEIGHBORHOOD } from "@/world/fixtures/syntheticNeighborhood";
import {
  isSimpleRing,
  pointInPolygon,
  polygonsHaveAreaOverlap,
  polygonsOf,
  surfaceArea,
  surfaceBounds,
  surfaceCentroid,
  surfaceIntersects,
} from "@/world/geometry";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import type {
  Building,
  BuildingPart,
  PolygonGeometry,
  QualityStatus,
  RoadSegment,
  WorldData,
} from "@/world/schema";
import { validateWorld } from "@/world/validate";
import { assessWallHeight } from "@/world/wallHeight";

describe("world mesh lifecycle", () => {
  it("creates one layered world with real label and tree visibility controls", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const bundle = buildWorldMeshes(
      SYNTHETIC_NEIGHBORHOOD,
      (color, roughness = 0.8, metalness = 0) => {
        const key = `${color}:${roughness}:${metalness}`;
        let material = materials.get(key);
        if (!material) {
          material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
          materials.set(key, material);
        }
        return material;
      },
    );

    expect(bundle.group.name).toBe("world:synthetic-neighborhood-v1");
    expect(bundle.layers.roads.children.length).toBeGreaterThan(0);
    expect(bundle.layers.buildings.children.length).toBeGreaterThan(0);
    expect(bundle.layers.labels.children.length).toBeGreaterThan(0);
    expect(bundle.layers.trees.children.length).toBeGreaterThan(0);

    bundle.setLayerVisible("labels", false);
    bundle.setLayerVisible("trees", false);
    expect(bundle.layers.labels.visible).toBe(false);
    expect(bundle.layers.trees.visible).toBe(false);

    expect(bundle.dispose()).toBeUndefined();
  });

  it("renders readable Vietnamese/English road labels, omits raw localIds when localized, and builds a home-lot boundary curb", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const factory = (color: string, roughness = 0.8, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let mat = materials.get(key);
      if (!mat) {
        mat = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, mat);
      }
      return mat;
    };
    const viBundle = buildWorldMeshes(SYNTHETIC_NEIGHBORHOOD, factory, "vi");
    const viLabels: string[] = [];
    viBundle.layers.labels.traverse((obj) => {
      if (typeof obj.userData["label"] === "string") viLabels.push(obj.userData["label"]);
    });
    expect(viLabels).toContain("Đường chính");
    expect(viLabels).toContain("Hẻm bên");
    expect(viLabels).not.toContain("building-neighbour-west");
    expect(viLabels).not.toContain("lot-home-empty");
    expect(viBundle.group.getObjectByName("lot:lot-home-empty")).toBeTruthy();

    viBundle.setLabelLanguage("en");
    const enLabels: string[] = [];
    viBundle.layers.labels.traverse((obj) => {
      if (typeof obj.userData["label"] === "string") enLabels.push(obj.userData["label"]);
    });
    expect(enLabels).toContain("Main Street");
    expect(enLabels).toContain("Side Alley");
    expect(enLabels).not.toContain("lot-home-empty");

    viBundle.dispose();
    materials.forEach((m) => m.dispose());
  });

  it("releases renderers from the geometry three.js shares across label sprites", () => {
    const material = new THREE.MeshStandardMaterial();
    const bundle = buildWorldMeshes(SYNTHETIC_NEIGHBORHOOD, () => material);
    const sprites: THREE.Sprite[] = [];
    bundle.group.traverse((object) => {
      if (object instanceof THREE.Sprite) sprites.push(object);
    });
    expect(sprites.length).toBeGreaterThan(1);
    const shared = sprites[0]!.geometry;
    expect(sprites.every((sprite) => sprite.geometry === shared)).toBe(true);
    // A renderer that drew a sprite keeps a listener like this, and with it its WebGL context,
    // until the geometry is disposed.
    const rendererCleanup = vi.fn(() => shared.removeEventListener("dispose", rendererCleanup));
    shared.addEventListener("dispose", rendererCleanup);
    bundle.dispose();
    expect(rendererCleanup).toHaveBeenCalledTimes(1);
    expect(shared.hasEventListener("dispose", rendererCleanup)).toBe(false);
    material.dispose();
  });

  it("renders tunnels below surface by structural layer while preserving surveyed elevation", () => {
    const road = (localId: string, overrides: Partial<RoadSegment>): RoadSegment => ({
      localId,
      polylineENU: [
        [0, 0],
        [10, 0],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 6,
      elevationLayer: -1,
      structure: "tunnel",
      direction: "both",
      surface: "unknown",
      provenance: { source: "osm", quality: "source_only" },
      ...overrides,
    });
    const world: WorldData = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "road-structural-layer-test",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: false,
        chunks: [],
        assetHashes: {},
        licences: ["OpenStreetMap"],
        coverage: { quality: "source_only", sourceCount: 1 },
      },
      roads: [
        road("tunnel-layer-prior", {}),
        road("tunnel-surveyed-elevation", { baseElevation: 2.75 }),
      ],
      buildings: [],
      lots: [],
    };
    const materials: THREE.Material[] = [];
    const bundle = buildWorldMeshes(world, (color, roughness = 0.82, metalness = 0) => {
      const material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
      materials.push(material);
      return material;
    });

    const firstRoadVertexY = (localId: string) => {
      const roadGroup = bundle.group.getObjectByName(`road:${localId}`);
      const mesh = roadGroup?.children[0];
      if (!(mesh instanceof THREE.Mesh)) throw new Error("ROAD_MESH_NOT_FOUND");
      return mesh.geometry.getAttribute("position").getY(0);
    };

    expect(firstRoadVertexY("tunnel-layer-prior")).toBeCloseTo(-4.48);
    expect(firstRoadVertexY("tunnel-surveyed-elevation")).toBeCloseTo(2.75);
    bundle.dispose();
    materials.forEach((material) => material.dispose());
  });

  it("keeps all road strip faces front-facing through a hairpin", () => {
    const world: WorldData = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "road-hairpin-winding-test",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: true,
        chunks: [],
        assetHashes: {},
        licences: ["Synthetic fixture"],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads: [
        {
          localId: "road-hairpin",
          polylineENU: [
            [0, 0],
            [10, 0],
            [1, 1],
          ],
          connectorIds: [],
          roadClass: "residential",
          carriagewayWidth: 6,
          elevationLayer: 0,
          direction: "both",
          surface: "unknown",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
      ],
      buildings: [],
      lots: [],
    };
    const material = new THREE.MeshStandardMaterial();
    const bundle = buildWorldMeshes(world, () => material);
    const road = bundle.group.getObjectByName("road:road-hairpin")?.children[0];
    if (!(road instanceof THREE.Mesh)) throw new Error("ROAD_MESH_NOT_FOUND");
    const normals = road.geometry.getAttribute("normal");
    expect(normals.count).toBeGreaterThan(0);
    for (let index = 0; index < normals.count; index += 1) {
      expect(normals.getY(index)).toBeGreaterThan(0.99);
    }
    bundle.dispose();
    material.dispose();
  });
});

const syntheticProvenance = { source: "synthetic" as const, quality: "synthetic" as const };

function rectangleBuilding(localId: string, minX: number, minZ: number): Building {
  return {
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [minX, minZ],
          [minX + 4, minZ],
          [minX + 4, minZ + 4],
          [minX, minZ + 4],
          [minX, minZ],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 6,
    roofType: "flat",
    provenance: syntheticProvenance,
  };
}

function mergeFixture(): WorldData {
  return {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "static-mesh-merge-test",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: true,
      chunks: [],
      assetHashes: {},
      licences: ["Synthetic fixture"],
      coverage: { quality: "synthetic", sourceCount: 1 },
    },
    roads: [
      {
        localId: "merge-road-a",
        polylineENU: [
          [0, -8],
          [24, -8],
        ],
        connectorIds: [],
        roadClass: "residential",
        carriagewayWidth: 4,
        elevationLayer: 0,
        direction: "both",
        surface: "asphalt",
        provenance: syntheticProvenance,
      },
      {
        localId: "merge-road-b",
        polylineENU: [
          [0, 12],
          [24, 12],
        ],
        connectorIds: [],
        roadClass: "residential",
        carriagewayWidth: 4,
        elevationLayer: 0,
        direction: "both",
        surface: "asphalt",
        provenance: syntheticProvenance,
      },
    ],
    buildings: [
      rectangleBuilding("merge-building-a", 0, 0),
      rectangleBuilding("merge-building-b", 6, 0),
      rectangleBuilding("merge-building-c", 12, 0),
      rectangleBuilding("merge-building-d", 18, 0),
    ],
    lots: [],
  };
}

function sharedMaterialFactory() {
  const wall = new THREE.MeshStandardMaterial({
    color: "#d9c9b4",
    roughness: 0.82,
    metalness: 0.04,
  });
  return {
    wall,
    factory: () => wall,
    dispose() {
      wall.dispose();
    },
  };
}

function staticLayerMeshes(bundle: ReturnType<typeof buildWorldMeshes>) {
  const render: THREE.Mesh[] = [];
  const proxies: THREE.Mesh[] = [];
  const merged: THREE.Mesh[] = [];
  for (const layer of [bundle.layers.buildings, bundle.layers.roads]) {
    layer.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      if (object.userData["mergedStatic"]) merged.push(object);
      if (object.userData["staticPickProxy"]) proxies.push(object);
      if (object.layers.isEnabled(0) && object.visible) render.push(object);
    });
  }
  const pickGroup = bundle.group.userData["pickGroup"];
  if (pickGroup instanceof THREE.Object3D) {
    pickGroup.traverse((object) => {
      if (object instanceof THREE.Mesh && object.userData["staticPickProxy"]) {
        proxies.push(object);
      }
    });
  }
  return { render, proxies, merged };
}

describe("pitched roof geometry", () => {
  it.each([
    [8, 4],
    [4, 8],
  ])("joins both ends to the slopes for a %d by %d roof", (width, depth) => {
    const fixture = mergeFixture();
    const building = fixture.buildings[0]!;
    building.geometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [width, 0],
          [width, depth],
          [0, depth],
          [0, 0],
        ],
      ],
    };
    building.roofType = "gabled";
    building.roofHeight = 2;
    const { factory, dispose } = sharedMaterialFactory();
    const bundle = buildWorldMeshes(fixture, factory);
    try {
      const roof = bundle.group.getObjectByName("roof:merge-building-a") as THREE.Mesh;
      const positions = roof.geometry.getAttribute("position");
      const normals = roof.geometry.getAttribute("normal");
      const heights = new Map<string, number>();
      for (let i = 0; i < positions.count; i++) {
        const key = [positions.getX(i), positions.getZ(i)].join(",");
        if (heights.has(key)) expect(positions.getY(i)).toBe(heights.get(key));
        heights.set(key, positions.getY(i));
      }
      expect([...heights.values()].sort()).toEqual([6, 6, 6, 6, 8, 8]);
      for (let i = 0; i < positions.count; i++) expect(normals.getY(i)).toBeGreaterThan(0);
    } finally {
      bundle.dispose();
      dispose();
    }
  });
});

describe("static mesh merge by material", () => {
  it("emits one visible mesh per merged material and keeps source vertex totals", () => {
    const { factory, dispose } = sharedMaterialFactory();
    const bundle = buildWorldMeshes(mergeFixture(), factory);
    const { render, proxies, merged } = staticLayerMeshes(bundle);

    expect(merged.length).toBeGreaterThan(0);
    const mergedByMaterial = new Map<THREE.Material, THREE.Mesh[]>();
    for (const mesh of merged) {
      const material = mesh.material as THREE.Material;
      const list = mergedByMaterial.get(material) ?? [];
      list.push(mesh);
      mergedByMaterial.set(material, list);
    }
    for (const meshes of mergedByMaterial.values()) {
      expect(meshes).toHaveLength(1);
    }

    for (const mergedMesh of merged) {
      const key = mergedMesh.userData["mergeKey"];
      const sources = proxies.filter((mesh) => mesh.userData["mergeKey"] === key);
      expect(sources.length).toBeGreaterThan(1);
      const sourceVertices = sources.reduce(
        (total, mesh) => total + mesh.geometry.getAttribute("position").count,
        0,
      );
      expect(mergedMesh.geometry.getAttribute("position").count).toBe(sourceVertices);
    }

    expect(render.length).toBeLessThan(proxies.length);
    bundle.dispose();
    dispose();
  });

  it("keeps per-building picking, named groups, and selection highlight after merge", () => {
    const { factory, dispose } = sharedMaterialFactory();
    const bundle = buildWorldMeshes(mergeFixture(), factory);
    expect(bundle.group.getObjectByName("building:merge-building-a")).toBeTruthy();
    expect(bundle.group.getObjectByName("road:merge-road-a")).toBeTruthy();

    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(2, 20, 2);
    camera.lookAt(2, 0, 2);
    camera.updateMatrixWorld();
    const picked = pickFeature(
      new THREE.Raycaster(),
      new THREE.Vector2(0, 0),
      camera,
      bundle.group,
    );
    expect(picked).toMatchObject({ featureId: "merge-building-a", featureType: "building" });

    bundle.setSelectedFeature("merge-building-a");
    const { merged, proxies } = staticLayerMeshes(bundle);
    expect(merged.every((mesh) => mesh.visible === true)).toBe(true);
    const selected = proxies.find((mesh) => {
      let owner: THREE.Object3D | null = mesh;
      while (owner) {
        if (owner.userData["featureId"] === "merge-building-a") return true;
        owner = owner.parent;
      }
      return false;
    });
    expect(selected).toBeDefined();
    expect(selected!.layers.isEnabled(0)).toBe(true);
    expect(proxies.filter((mesh) => mesh.layers.isEnabled(0))).toEqual([selected]);
    const material = selected!.material as THREE.MeshStandardMaterial;
    expect(material.emissiveIntensity).toBeCloseTo(0.4);
    expect(material.polygonOffset).toBe(true);

    bundle.setSelectedFeature(null);
    expect(staticLayerMeshes(bundle).merged.every((mesh) => mesh.visible === true)).toBe(true);
    expect(proxies.every((mesh) => !mesh.layers.isEnabled(0))).toBe(true);
    bundle.dispose();
    dispose();
  });

  it("disposes merged geometries on world teardown and leaves trees unmerged", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const bundle = buildWorldMeshes(
      SYNTHETIC_NEIGHBORHOOD,
      (color, roughness = 0.8, metalness = 0) => {
        const key = `${color}:${roughness}:${metalness}`;
        let material = materials.get(key);
        if (!material) {
          material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
          materials.set(key, material);
        }
        return material;
      },
    );

    bundle.layers.trees.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        expect(object.userData["mergedStatic"]).toBeUndefined();
        expect(object.layers.isEnabled(0)).toBe(true);
      }
    });

    const mergedGeometries: THREE.BufferGeometry[] = [];
    bundle.group.traverse((object) => {
      if (object instanceof THREE.Mesh && object.userData["mergedStatic"]) {
        mergedGeometries.push(object.geometry);
      }
    });
    expect(mergedGeometries.length).toBeGreaterThan(0);
    const listeners = mergedGeometries.map((geometry) => {
      const listener = vi.fn(() => geometry.removeEventListener("dispose", listener));
      geometry.addEventListener("dispose", listener);
      return listener;
    });
    bundle.dispose();
    for (const listener of listeners) expect(listener).toHaveBeenCalledTimes(1);
    materials.forEach((material) => material.dispose());
  });

  it("merges the canonical neighborhood static meshes far below the mid-tier draw-call budget", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const bundle = buildWorldMeshes(HOME_NEIGHBORHOOD, (color, roughness = 0.82, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let material = materials.get(key);
      if (!material) {
        material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, material);
      }
      return material;
    });
    const ensurePickGroup = bundle.group.userData["ensurePickGroup"] as (() => void) | undefined;
    ensurePickGroup?.();
    const { render, proxies, merged } = staticLayerMeshes(bundle);
    expect(HOME_NEIGHBORHOOD.buildings).toHaveLength(931);
    expect(HOME_NEIGHBORHOOD.roads).toHaveLength(138);
    expect(merged.length).toBeGreaterThan(0);
    expect(render.length).toBeLessThan(40);
    expect(proxies.length).toBeGreaterThan(700);
    for (const mergedMesh of merged) {
      const sources = proxies.filter(
        (mesh) => mesh.userData["mergeKey"] === mergedMesh.userData["mergeKey"],
      );
      const sourceVertices = sources.reduce(
        (total, mesh) => total + mesh.geometry.getAttribute("position").count,
        0,
      );
      expect(mergedMesh.geometry.getAttribute("position").count).toBe(sourceVertices);
    }

    const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
    const infillPlan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    expect(infillPlan.items).toHaveLength(116);
    const highBundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      (color, roughness = 0.82, metalness = 0) => {
        const key = `${color}:${roughness}:${metalness}`;
        let material = materials.get(key);
        if (!material) {
          material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
          materials.set(key, material);
        }
        return material;
      },
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );
    const surroundingsPlan = planSurroundings(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, "high");
    const surroundingsMeshes = createSurroundingsMeshes(surroundingsPlan);
    const lifeSim = createLifeSimulation(
      HOME_NEIGHBORHOOD,
      90421,
      {
        coreFocusRadius: 110,
        motorbikeToCarRatio: 5,
        pedestriansPer100m: 18,
        signalIntersection: { centerX: 0, centerZ: 0, innerRadius: 16 },
      },
      massingPlan,
    );
    const lifeRenderer = createLifeRenderer(lifeSim);
    const highLifeSettings = {
      tier: "high" as const,
      fps: 60,
      density: 1,
      hour: 12,
      speed: 1 as const,
    };
    for (let f = 0; f < 5; f += 1) {
      lifeRenderer.update(1 / 30, highLifeSettings);
    }
    expect(lifeSim.diagnostics.tier).toBe("high");
    expect(lifeSim.diagnostics.agentCount).toBeGreaterThan(0);

    const countVisibleLayer0Meshes = (root: THREE.Object3D): number => {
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
    };
    const visibleLayer0Meshes =
      countVisibleLayer0Meshes(highBundle.group) +
      countVisibleLayer0Meshes(surroundingsMeshes.trees) +
      countVisibleLayer0Meshes(surroundingsMeshes.props) +
      countVisibleLayer0Meshes(lifeRenderer.group);
    expect(visibleLayer0Meshes).toBeGreaterThan(0);
    expect(visibleLayer0Meshes).toBeLessThan(120);

    lifeRenderer.dispose();
    lifeSim.dispose();
    surroundingsMeshes.dispose();
    highBundle.dispose();
    bundle.dispose();
    materials.forEach((material) => material.dispose());
  }, 20_000);

  it("mounts estimated massing as a separate merged layer with procedural provenance and budget compliance", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      (color, roughness = 0.82, metalness = 0) => {
        const key = `${color}:${roughness}:${metalness}`;
        let material = materials.get(key);
        if (!material) {
          material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
          materials.set(key, material);
        }
        return material;
      },
      "vi",
      massingPlan,
      facadePlan,
    );

    const estimatedGroup = bundle.layers.buildings.getObjectByName("estimated-massing");
    expect(estimatedGroup).toBeTruthy();
    expect(estimatedGroup!.userData).toMatchObject({
      origin: "estimated_procedural",
      estimated: true,
      provenance: { origin: "estimated_procedural", estimated: true },
      facades: {
        origin: "estimated_procedural",
        balconyBuildingCount: 160,
        shopBuildingCount: 25,
        instanceCount: 557,
        meshCount: 1,
      },
    });
    const facadeInstanced = estimatedGroup!.getObjectByName(
      "estimated-facades:instanced",
    ) as THREE.InstancedMesh;
    expect(facadeInstanced).toBeInstanceOf(THREE.InstancedMesh);
    expect(facadeInstanced.count).toBe(557);

    const { render, merged } = staticLayerMeshes(bundle);
    expect(render.length).toBeLessThan(60);
    const coveredUnknownMerged = merged.filter(
      (mesh) => mesh.userData["coveredByMassing"] === true,
    );
    expect(coveredUnknownMerged.every((mesh) => mesh.visible === false)).toBe(true);
    expect(render.some((mesh) => mesh.userData["coveredByMassing"] === true)).toBe(false);
    const estimatedMerged = merged.filter(
      (mesh) => mesh.userData["origin"] === "estimated_procedural",
    );
    expect(estimatedMerged.length).toBeGreaterThan(0);
    expect(estimatedMerged.length).toBeLessThanOrEqual(15);

    // Canonical unknown-height buildings remain untouched at status="unknown"
    const unknownCount = HOME_NEIGHBORHOOD.buildings.filter(
      (building) => assessWallHeight(building, false).status === "unknown",
    ).length;
    expect(unknownCount).toBe(916);

    // Picking a 3D estimated building returns estimated_procedural provenance
    const sample = massingPlan.items[0]!;
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
    camera.position.set(sample.position[0], sample.wallHeight + 25, sample.position[1]);
    camera.lookAt(sample.position[0], 0, sample.position[1]);
    camera.updateMatrixWorld();
    const picked = pickFeature(
      new THREE.Raycaster(),
      new THREE.Vector2(0, 0),
      camera,
      bundle.group,
    );
    expect(picked).toMatchObject({
      featureId: sample.sourceBuildingId,
      featureType: "building",
      confidence: "unknown",
      estimatedOrigin: "estimated_procedural",
      estimatedLevels: sample.levels,
    });

    // Geometry confidence mode hides procedural volumes so canonical unknown status is visible
    bundle.setConfidenceVisible(true);
    expect(estimatedGroup!.visible).toBe(false);
    expect(
      staticLayerMeshes(bundle).proxies.some(
        (mesh) => mesh.userData["coveredByMassing"] === true && mesh.layers.isEnabled(0),
      ),
    ).toBe(true);
    bundle.setConfidenceVisible(false);
    expect(estimatedGroup!.visible).toBe(true);
    expect(coveredUnknownMerged.every((mesh) => mesh.visible === false)).toBe(true);

    bundle.dispose();
    materials.forEach((material) => material.dispose());
  });

  it("keeps canonical pick proxies off-scene below 100 scene meshes while preserving picking, reparenting, and clean disposal", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const factory = (color: string, roughness = 0.82, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let material = materials.get(key);
      if (!material) {
        material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, material);
      }
      return material;
    };
    const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
    const infillPlan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );

    const countMeshes = (root: THREE.Object3D): number => {
      let count = 0;
      root.traverse((obj) => {
        if (obj instanceof THREE.Mesh) count += 1;
      });
      return count;
    };

    try {
      const sceneMeshesDefault = countMeshes(bundle.group);
      expect(sceneMeshesDefault).toBeGreaterThan(20);
      expect(sceneMeshesDefault).toBeLessThan(100);
      // Off-scene pickGroup stays deferred until first pickFeature / selection / confidence toggle.
      expect(bundle.group.userData["pickGroup"]).toBeUndefined();
      expect(typeof bundle.group.userData["ensurePickGroup"]).toBe("function");

      // Picking a detached estimated building materializes only on-demand ray candidates and respects hiddenLayers / setLayerVisible.
      const sample = massingPlan.items[0]!;
      const bldgCam = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
      bldgCam.position.set(sample.position[0], sample.wallHeight + 25, sample.position[1]);
      bldgCam.lookAt(sample.position[0], 0, sample.position[1]);
      bldgCam.updateMatrixWorld();
      expect(
        pickFeature(new THREE.Raycaster(), new THREE.Vector2(0, 0), bldgCam, bundle.group),
      ).toMatchObject({
        featureId: sample.sourceBuildingId,
        featureType: "building",
        confidence: "unknown",
        estimatedOrigin: "estimated_procedural",
        estimatedLevels: sample.levels,
      });

      const pickGroup = bundle.group.userData["pickGroup"] as THREE.Group | undefined;
      expect(pickGroup).toBeInstanceOf(THREE.Group);
      expect(pickGroup!.parent).toBeNull();
      const detachedProxyCount = countMeshes(pickGroup!);
      expect(detachedProxyCount).toBeGreaterThanOrEqual(1);
      expect(detachedProxyCount).toBeLessThan(50);

      let sampleDetachedGeometry: THREE.BufferGeometry | null = null;
      pickGroup!.traverse((obj) => {
        if (!sampleDetachedGeometry && obj instanceof THREE.Mesh) {
          sampleDetachedGeometry = obj.geometry;
        }
      });
      expect(sampleDetachedGeometry).not.toBeNull();
      const detachedDisposeSpy = vi.fn();
      sampleDetachedGeometry!.addEventListener("dispose", detachedDisposeSpy);

      expect(
        pickFeature(
          new THREE.Raycaster(),
          new THREE.Vector2(0, 0),
          bldgCam,
          bundle.group,
          new Set(["buildings"]),
        ),
      ).toBeNull();

      bundle.setLayerVisible("buildings", false);
      expect(
        pickFeature(new THREE.Raycaster(), new THREE.Vector2(0, 0), bldgCam, bundle.group),
      ).toBeNull();
      bundle.setLayerVisible("buildings", true);

      // Picking a detached canonical road succeeds and respects hiddenLayers.
      const streetPlan = planProceduralStreetTrim(HOME_NEIGHBORHOOD);
      const laneMark = streetPlan.quads.find((q) => q.kind === "lane_marking")!;
      const roadX = (laneMark.aLeft[0] + laneMark.bRight[0]) / 2;
      const roadZ = (laneMark.aLeft[1] + laneMark.bRight[1]) / 2;
      const roadCam = new THREE.PerspectiveCamera(40, 1, 0.1, 200);
      roadCam.position.set(roadX, 25, roadZ);
      roadCam.lookAt(roadX, 0, roadZ);
      roadCam.updateMatrixWorld();
      expect(
        pickFeature(new THREE.Raycaster(), new THREE.Vector2(0, 0), roadCam, bundle.group),
      ).toMatchObject({ featureId: laneMark.roadId, featureType: "road" });
      expect(
        pickFeature(
          new THREE.Raycaster(),
          new THREE.Vector2(0, 0),
          roadCam,
          bundle.group,
          new Set(["roads"]),
        ),
      ).toBeNull();

      // Selection promotes only the selected proxy subtree (+1..3 meshes) onto the scene; confidence mode promotes all canonical proxies (>700). Both return cleanly on clear.
      bundle.setSelectedFeature(sample.sourceBuildingId);
      const selectedSceneMeshes = countMeshes(bundle.group);
      expect(selectedSceneMeshes - sceneMeshesDefault).toBeGreaterThanOrEqual(1);
      expect(selectedSceneMeshes - sceneMeshesDefault).toBeLessThanOrEqual(3);
      bundle.setSelectedFeature(null);
      expect(countMeshes(bundle.group)).toBe(sceneMeshesDefault);

      bundle.setConfidenceVisible(true);
      expect(countMeshes(bundle.group)).toBeGreaterThan(700);
      bundle.setConfidenceVisible(false);
      expect(countMeshes(bundle.group)).toBe(sceneMeshesDefault);

      bundle.dispose();
      expect(pickGroup!.children).toHaveLength(0);
      expect(bundle.group.userData["pickGroup"]).toBeUndefined();
      expect(bundle.group.userData["ensurePickGroup"]).toBeUndefined();
      expect(pickGroup!.userData["mirrorPairs"]).toBeUndefined();
      expect(detachedDisposeSpy).toHaveBeenCalledTimes(1);
    } finally {
      bundle.dispose();
      materials.forEach((material) => material.dispose());
    }
  });

  it("plans deterministic, order-independent street styling without overlapping buildings or mutating canonical roads", () => {
    const plan = planProceduralStreetTrim(HOME_NEIGHBORHOOD);
    const goldenSha = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    expect(goldenSha).toBe("2be6fda7293d9f6e0eab2a9ee34019de3671f8c05d40ecdf05b9de5daeda1969");
    expect(plan.styledRoadCounts).toEqual({
      primary_asphalt: 35,
      secondary_asphalt: 26,
      residential_asphalt: 20,
      service_pavement: 39,
      alley_concrete: 18,
      surveyed_concrete: 0,
      surveyed_paving: 0,
    });
    expect(plan.countsByKind).toEqual({
      inferred_sidewalk: 0,
      curb: 0,
      lane_marking: 1102,
      alley_trim: 83,
    });
    const alleyTrims = plan.quads.filter((quad) => quad.kind === "alley_trim");
    expect(alleyTrims.every((quad) => quad.y < 0.02)).toBe(true);
    const medianAlleyTrims = alleyTrims.filter(
      (quad) => quad.roadId === "road-osm-300m-primary-way-716738900-26a3e409fd",
    );
    expect(medianAlleyTrims.length).toBeGreaterThan(0);
    for (const quad of medianAlleyTrims) {
      for (const [x] of [quad.aLeft, quad.aRight, quad.bLeft, quad.bRight]) {
        expect(x).toBeLessThan(-10.5);
        expect(x).toBeGreaterThan(-17.2);
      }
    }

    const shuffled = planProceduralStreetTrim({
      ...HOME_NEIGHBORHOOD,
      roads: [...HOME_NEIGHBORHOOD.roads].reverse(),
      buildings: [...HOME_NEIGHBORHOOD.buildings].reverse(),
    });
    expect(createHash("sha256").update(JSON.stringify(shuffled)).digest("hex")).toBe(goldenSha);
    expect(HOME_NEIGHBORHOOD.roads.every((road) => road.sidewalkWidths === undefined)).toBe(true);
    expect(HOME_NEIGHBORHOOD.roads.every((road) => road.surface === "unknown")).toBe(true);

    const activeBuildings = HOME_NEIGHBORHOOD.buildings
      .filter((building) => !building.hidden)
      .map((building) => ({ building, bounds: surfaceBounds(building.geometry) }));
    const overlaps: string[] = [];
    for (const quad of plan.quads) {
      if (quad.kind !== "inferred_sidewalk" && quad.kind !== "curb") continue;
      const minX = Math.min(quad.aLeft[0], quad.aRight[0], quad.bLeft[0], quad.bRight[0]);
      const maxX = Math.max(quad.aLeft[0], quad.aRight[0], quad.bLeft[0], quad.bRight[0]);
      const minZ = Math.min(quad.aLeft[1], quad.aRight[1], quad.bLeft[1], quad.bRight[1]);
      const maxZ = Math.max(quad.aLeft[1], quad.aRight[1], quad.bLeft[1], quad.bRight[1]);
      const quadPoly = {
        type: "Polygon" as const,
        coordinates: [[quad.aLeft, quad.bLeft, quad.bRight, quad.aRight, quad.aLeft]],
      };
      for (const { building, bounds } of activeBuildings) {
        if (
          maxX + 1e-6 < bounds.minX ||
          minX - 1e-6 > bounds.maxX ||
          maxZ + 1e-6 < bounds.minZ ||
          minZ - 1e-6 > bounds.maxZ
        ) {
          continue;
        }
        if (surfaceIntersects(quadPoly, building.geometry)) {
          overlaps.push(`${quad.roadId}:${building.localId}`);
        }
      }
    }
    expect(overlaps).toEqual([]);

    const syntheticPlan = planProceduralStreetTrim(SYNTHETIC_NEIGHBORHOOD);
    expect(syntheticPlan.countsByKind).toEqual({
      inferred_sidewalk: 0,
      curb: 0,
      lane_marking: 30,
      alley_trim: 8,
    });
    expect(
      resolveRoadSurfaceStyle({
        ...SYNTHETIC_NEIGHBORHOOD.roads[0]!,
        surface: "paving",
      }).styleClass,
    ).toBe("surveyed_paving");
  });

  it("renders road-class surface styles, keeps canonical road picking through lane markings, and hides procedural trim in confidence mode", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const bundle = buildWorldMeshes(HOME_NEIGHBORHOOD, (color, roughness = 0.82, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let material = materials.get(key);
      if (!material) {
        material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, material);
      }
      return material;
    });

    const stylingMeta = bundle.layers.roads.userData["streetStyling"] as {
      origin: string;
      styleClasses: string[];
      trimMeshCount: number;
      raisedSidewalkMeshCount: number;
    };
    expect(stylingMeta.origin).toBe("estimated_procedural");
    expect(stylingMeta.styleClasses).toHaveLength(5);
    expect(stylingMeta.trimMeshCount).toBe(1);
    expect(stylingMeta.raisedSidewalkMeshCount).toBe(1);

    const trimGroup = bundle.layers.roads.getObjectByName("estimated-street-styling");
    expect(trimGroup).toBeTruthy();
    expect(trimGroup!.children).toHaveLength(1);
    const instancedTrim = trimGroup!.getObjectByName(
      "street-trim:instanced",
    ) as THREE.InstancedMesh;
    expect(instancedTrim).toBeInstanceOf(THREE.InstancedMesh);
    expect(instancedTrim.count).toBe(1111);
    expect(instancedTrim.geometry.getAttribute("normal").getY(0)).toBeGreaterThan(0.99);

    const plan = planProceduralStreetTrim(HOME_NEIGHBORHOOD);
    expect(plan.quads).toHaveLength(1185);
    const mark = plan.quads.find((quad) => quad.kind === "lane_marking")!;
    const cx = (mark.aLeft[0] + mark.bRight[0]) / 2;
    const cz = (mark.aLeft[1] + mark.bRight[1]) / 2;
    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 200);
    camera.position.set(cx, 25, cz);
    camera.lookAt(cx, 0, cz);
    camera.updateMatrixWorld();
    const picked = pickFeature(
      new THREE.Raycaster(),
      new THREE.Vector2(0, 0),
      camera,
      bundle.group,
    );
    expect(picked).toMatchObject({ featureId: mark.roadId, featureType: "road" });

    bundle.setConfidenceVisible(true);
    expect(trimGroup!.visible).toBe(false);
    bundle.setConfidenceVisible(false);
    expect(trimGroup!.visible).toBe(true);

    const markMat = instancedTrim.material as THREE.MeshStandardMaterial;
    const dryMarkRoughness = markMat.roughness;
    bundle.setRoadWet(true);
    expect(markMat.roughness).toBeLessThan(dryMarkRoughness);
    bundle.setRoadWet(false);
    expect(markMat.roughness).toBeCloseTo(dryMarkRoughness);

    bundle.dispose();
    materials.forEach((material) => material.dispose());
  });

  it("validates and renders explicit facadeColor and roofColor on verified buildings and parts", () => {
    const base = structuredClone(SYNTHETIC_NEIGHBORHOOD);
    const { parts: _parts, ...baseBuilding } = base.buildings[0]!;
    const sample = {
      ...baseBuilding,
      localId: "building-colored-test",
      facadeColor: "#d97033",
      roofColor: "#5c7a52",
      roofType: "flat" as const,
      wallHeight: 7.2,
      levels: 2,
      provenance: { source: "survey" as const, quality: "verified" as const },
      attributes: { wallHeight: { source: "survey" as const, quality: "verified" as const } },
    };
    const validWorld = {
      ...base,
      manifest: { ...base.manifest, isSynthetic: false },
      buildings: [sample],
    };
    expect(validateWorld(validWorld).valid).toBe(true);

    const invalidWorld = {
      ...validWorld,
      buildings: [{ ...sample, facadeColor: "not-a-hex-color" }],
    };
    const invalidReport = validateWorld(invalidWorld);
    expect(invalidReport.valid).toBe(false);
    expect(invalidReport.issues.some((issue) => issue.code === "BUILDING_INVALID_COLOR")).toBe(
      true,
    );

    const requestedColors: string[] = [];
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const bundle = buildWorldMeshes(validWorld, (color, roughness = 0.82, metalness = 0) => {
      requestedColors.push(color);
      const key = `${color}:${roughness}:${metalness}`;
      let material = materials.get(key);
      if (!material) {
        material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, material);
      }
      return material;
    });
    expect(requestedColors).toContain("#d97033");
    expect(requestedColors).toContain("#5c7a52");
    bundle.dispose();
    materials.forEach((material) => material.dispose());
  });

  it("hides a single unknown-height building slab coveredByMassing on layer 0 until confidence inspection", () => {
    const base = structuredClone(SYNTHETIC_NEIGHBORHOOD);
    const loneUnknown: Building = {
      ...rectangleBuilding("building-lone-unknown", 25, 25),
      wallHeight: 0,
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "unknown" } },
    };
    const world: WorldData = {
      ...base,
      manifest: { ...base.manifest, isSynthetic: false },
      buildings: [loneUnknown],
      roads: [],
      lots: [],
    };
    const massingPlan = planMassing(world, HOME_ENRICHMENT!);
    expect(massingPlan.items).toHaveLength(1);
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const bundle = buildWorldMeshes(
      world,
      (color, roughness = 0.82, metalness = 0) => {
        const key = `${color}:${roughness}:${metalness}`;
        let material = materials.get(key);
        if (!material) {
          material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
          materials.set(key, material);
        }
        return material;
      },
      "vi",
      massingPlan,
    );

    const coveredProxy = staticLayerMeshes(bundle).proxies.find(
      (mesh) => mesh.userData["coveredByMassing"] === true,
    );
    expect(coveredProxy).toBeDefined();
    expect(coveredProxy!.layers.isEnabled(0)).toBe(false);

    bundle.setConfidenceVisible(true);
    expect(coveredProxy!.layers.isEnabled(0)).toBe(true);
    bundle.setConfidenceVisible(false);
    expect(coveredProxy!.layers.isEnabled(0)).toBe(false);

    bundle.dispose();
    materials.forEach((material) => material.dispose());
  });

  it("preserves courtyard holes through extrusion on synthetic and canonical multipolygon buildings", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const factory = (color: string, roughness = 0.82, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let material = materials.get(key);
      if (!material) {
        material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, material);
      }
      return material;
    };

    const synthCourtyard: Building = {
      localId: "building-courtyard-synth",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [16, 0],
            [16, 16],
            [0, 16],
            [0, 0],
          ],
          [
            [5, 5],
            [5, 11],
            [11, 11],
            [11, 5],
            [5, 5],
          ],
        ],
      },
      footprintKind: "footprint",
      wallHeight: 8,
      roofType: "flat",
      provenance: syntheticProvenance,
    };
    const synthWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [],
      lots: [],
      buildings: [synthCourtyard],
    };
    const synthBundle = buildWorldMeshes(synthWorld, factory);
    const synthGroup = synthBundle.layers.buildings.getObjectByName(
      "building:building-courtyard-synth",
    );
    expect(synthGroup).toBeTruthy();

    const synthHolePoly = {
      type: "Polygon" as const,
      coordinates: [
        [
          [5, 5] as [number, number],
          [11, 5] as [number, number],
          [11, 11] as [number, number],
          [5, 11] as [number, number],
          [5, 5] as [number, number],
        ],
      ],
    };
    const holeCenter: [number, number] = [8, 8];
    const holePolyBounds = surfaceBounds(synthHolePoly);
    let roofTriangles = 0;
    let holeWallTriangles = 0;
    synthGroup!.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const pos = object.geometry.getAttribute("position");
      const norm = object.geometry.getAttribute("normal");
      if (!pos || !norm) return;
      for (let i = 0; i + 2 < pos.count; i += 3) {
        const x0 = pos.getX(i);
        const y0 = pos.getY(i);
        const z0 = pos.getZ(i);
        const x1 = pos.getX(i + 1);
        const y1 = pos.getY(i + 1);
        const z1 = pos.getZ(i + 1);
        const x2 = pos.getX(i + 2);
        const y2 = pos.getY(i + 2);
        const z2 = pos.getZ(i + 2);
        const nx = (norm.getX(i) + norm.getX(i + 1) + norm.getX(i + 2)) / 3;
        const ny = (norm.getY(i) + norm.getY(i + 1) + norm.getY(i + 2)) / 3;
        const nz = (norm.getZ(i) + norm.getZ(i + 1) + norm.getZ(i + 2)) / 3;
        const hLen = Math.hypot(nx, nz);
        const ySpan = Math.max(y0, y1, y2) - Math.min(y0, y1, y2);
        if (Math.abs(ny) < 0.25 && hLen > 0.7 && ySpan > 1.0) {
          const cx = (x0 + x1 + x2) / 3;
          const cz = (z0 + z1 + z2) / 3;
          if (
            cx >= holePolyBounds.minX - 0.5 &&
            cx <= holePolyBounds.maxX + 0.5 &&
            cz >= holePolyBounds.minZ - 0.5 &&
            cz <= holePolyBounds.maxZ + 0.5
          ) {
            const ux = nx / hLen;
            const uz = nz / hLen;
            if (
              pointInPolygon([cx + ux * 0.2, cz + uz * 0.2], synthHolePoly) &&
              !pointInPolygon([cx - ux * 0.2, cz - uz * 0.2], synthHolePoly)
            ) {
              holeWallTriangles += 1;
            }
          }
        }
        if (ny > 0.9 && y0 > 1 && y1 > 1 && y2 > 1) {
          roofTriangles += 1;
          const triPoly = {
            type: "Polygon" as const,
            coordinates: [
              [
                [x0, z0] as [number, number],
                [x1, z1] as [number, number],
                [x2, z2] as [number, number],
                [x0, z0] as [number, number],
              ],
            ],
          };
          expect(pointInPolygon(holeCenter, triPoly)).toBe(false);
          expect(polygonsHaveAreaOverlap(synthHolePoly, triPoly)).toBe(false);
        }
      }
    });
    expect(roofTriangles).toBeGreaterThan(0);
    expect(holeWallTriangles).toBeGreaterThan(0);
    synthBundle.dispose();

    const canonicalCourtyard = HOME_NEIGHBORHOOD.buildings.find((b) =>
      b.localId.includes("relation-20361202"),
    );
    expect(canonicalCourtyard).toBeDefined();
    const holes = polygonsOf(canonicalCourtyard!.geometry).flatMap((poly) =>
      poly.coordinates.slice(1),
    );
    expect(holes.length).toBe(5);
    const holeEntries = holes.map((ring) => {
      const poly = { type: "Polygon" as const, coordinates: [ring] };
      return { poly, bounds: surfaceBounds(poly), center: surfaceCentroid(poly) };
    });
    const homeMassingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const homeBundle = buildWorldMeshes(HOME_NEIGHBORHOOD, factory, "vi", homeMassingPlan);
    const massingRoot = homeBundle.layers.buildings.getObjectByName("estimated-massing");
    expect(massingRoot).toBeTruthy();
    const ensureHomePick = homeBundle.group.userData["ensurePickGroup"] as (() => void) | undefined;
    ensureHomePick?.();
    const homePickGroup = homeBundle.group.userData["pickGroup"] as THREE.Object3D | undefined;
    const courtyardMassingGroup =
      massingRoot!.getObjectByName(`estimated-building:massing-${canonicalCourtyard!.localId}`) ??
      homePickGroup?.getObjectByName(`estimated-building:massing-${canonicalCourtyard!.localId}`);
    expect(courtyardMassingGroup).toBeTruthy();

    const courtyardBounds = surfaceBounds(canonicalCourtyard!.geometry);
    const assertTrianglesClearHoles = (
      root: THREE.Object3D,
      mergedOnly: boolean,
      restrictBounds?: ReturnType<typeof surfaceBounds>,
    ): { roofTriangles: number; matchedHoles: Set<number> } => {
      let roofTriangles = 0;
      const matchedHoles = new Set<number>();
      root.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        if (mergedOnly && !object.userData["mergedStatic"]) return;
        const pos = object.geometry.getAttribute("position");
        const norm = object.geometry.getAttribute("normal");
        if (!pos || !norm) return;
        for (let i = 0; i + 2 < pos.count; i += 3) {
          const x0 = pos.getX(i);
          const y0 = pos.getY(i);
          const z0 = pos.getZ(i);
          const x1 = pos.getX(i + 1);
          const y1 = pos.getY(i + 1);
          const z1 = pos.getZ(i + 1);
          const x2 = pos.getX(i + 2);
          const y2 = pos.getY(i + 2);
          const z2 = pos.getZ(i + 2);
          if (restrictBounds) {
            const triMinX = Math.min(x0, x1, x2);
            const triMaxX = Math.max(x0, x1, x2);
            const triMinZ = Math.min(z0, z1, z2);
            const triMaxZ = Math.max(z0, z1, z2);
            if (
              triMaxX < restrictBounds.minX ||
              triMinX > restrictBounds.maxX ||
              triMaxZ < restrictBounds.minZ ||
              triMinZ > restrictBounds.maxZ
            ) {
              continue;
            }
          }
          const nx = (norm.getX(i) + norm.getX(i + 1) + norm.getX(i + 2)) / 3;
          const ny = (norm.getY(i) + norm.getY(i + 1) + norm.getY(i + 2)) / 3;
          const nz = (norm.getZ(i) + norm.getZ(i + 1) + norm.getZ(i + 2)) / 3;
          const hLen = Math.hypot(nx, nz);
          const ySpan = Math.max(y0, y1, y2) - Math.min(y0, y1, y2);
          if (Math.abs(ny) < 0.25 && hLen > 0.7 && ySpan > 1.0) {
            const cx = (x0 + x1 + x2) / 3;
            const cz = (z0 + z1 + z2) / 3;
            const ux = nx / hLen;
            const uz = nz / hLen;
            for (let hIdx = 0; hIdx < holeEntries.length; hIdx += 1) {
              const hole = holeEntries[hIdx]!;
              if (
                cx < hole.bounds.minX - 0.5 ||
                cx > hole.bounds.maxX + 0.5 ||
                cz < hole.bounds.minZ - 0.5 ||
                cz > hole.bounds.maxZ + 0.5
              ) {
                continue;
              }
              if (
                pointInPolygon([cx + ux * 0.2, cz + uz * 0.2], hole.poly) &&
                !pointInPolygon([cx - ux * 0.2, cz - uz * 0.2], hole.poly)
              ) {
                matchedHoles.add(hIdx);
              }
            }
          }
          const minY = Math.min(y0, y1, y2);
          if (ny > 0.7 && minY > 1) {
            roofTriangles += 1;
            const triPoly = {
              type: "Polygon" as const,
              coordinates: [
                [
                  [x0, z0] as [number, number],
                  [x1, z1] as [number, number],
                  [x2, z2] as [number, number],
                  [x0, z0] as [number, number],
                ],
              ],
            };
            const triBounds = surfaceBounds(triPoly);
            for (const hole of holeEntries) {
              if (
                triBounds.maxX < hole.bounds.minX ||
                triBounds.minX > hole.bounds.maxX ||
                triBounds.maxZ < hole.bounds.minZ ||
                triBounds.minZ > hole.bounds.maxZ
              ) {
                continue;
              }
              expect(pointInPolygon(hole.center, triPoly)).toBe(false);
              expect(polygonsHaveAreaOverlap(hole.poly, triPoly)).toBe(false);
            }
          }
        }
      });
      return { roofTriangles, matchedHoles };
    };
    const perBuilding = assertTrianglesClearHoles(courtyardMassingGroup!, false);
    const merged = assertTrianglesClearHoles(massingRoot!, true, courtyardBounds);
    expect(perBuilding.roofTriangles).toBeGreaterThan(0);
    expect(perBuilding.matchedHoles.size).toBe(5);
    expect(merged.roofTriangles).toBeGreaterThan(0);
    expect(merged.matchedHoles.size).toBe(5);
    homeBundle.dispose();
    materials.forEach((material) => material.dispose());
  });

  it("batches explicit and inferred raised sidewalks separately without double-rendering", () => {
    const canonicalPlan = planRaisedSidewalks(HOME_NEIGHBORHOOD);
    expect(canonicalPlan.runs).toHaveLength(413);
    expect(canonicalPlan.countsByOrigin).toEqual({ source: 0, estimated_procedural: 413 });
    expect(createHash("sha256").update(JSON.stringify(canonicalPlan)).digest("hex")).toBe(
      "77c717e1006d369c1d58d7459641c18d5320d8e88f0bba93381a5b674ee0440c",
    );

    const canonicalIdx = createRaisedSidewalkElevationIndex(canonicalPlan);
    for (const run of canonicalPlan.runs) {
      const curbFrac = run.width > 1e-6 ? run.curbWidth / run.width : 0;
      for (const atStart of [true, false]) {
        const pt = atStart ? run.points[0]! : run.points[run.points.length - 1]!;
        const adj = atStart ? run.points[1]! : run.points[run.points.length - 2]!;
        const dx = pt.inner[0] - adj.inner[0];
        const dz = pt.inner[1] - adj.inner[1];
        const len = Math.hypot(dx, dz);
        if (len <= 1e-6) continue;
        const ox = (dx / len) * 0.02;
        const oz = (dz / len) * 0.02;
        for (const f of [0.05, 0.2, 0.5, 0.8, 0.95]) {
          const samplePos = raisedSidewalkPointPosAt(pt, f, curbFrac);
          const otherY = sampleRaisedSidewalkElevation(
            canonicalIdx,
            samplePos[0] + ox,
            samplePos[1] + oz,
            run.roadRenderY,
            run.elevationLayer,
          );
          if (otherY !== null) {
            expect(Math.abs(otherY - raisedSidewalkPointTopYAt(pt, f))).toBeLessThan(0.005);
          }
        }
      }
    }

    const runQuadsByRun = canonicalPlan.runs.map((run) => {
      const quads: Array<{
        poly: { type: "Polygon"; coordinates: [number, number][][] };
        bounds: ReturnType<typeof surfaceBounds>;
      }> = [];
      for (let i = 0; i < run.points.length - 1; i += 1) {
        const a = run.points[i]!;
        const b = run.points[i + 1]!;
        const poly = {
          type: "Polygon" as const,
          coordinates: [
            [
              [a.inner[0], a.inner[1]],
              [b.inner[0], b.inner[1]],
              [b.outer[0], b.outer[1]],
              [a.outer[0], a.outer[1]],
              [a.inner[0], a.inner[1]],
            ],
          ] as [number, number][][],
        };
        quads.push({ poly, bounds: surfaceBounds(poly) });
      }
      return { run, quads };
    });
    for (let r0 = 0; r0 < runQuadsByRun.length; r0 += 1) {
      const aRun = runQuadsByRun[r0]!;
      for (let r1 = r0 + 1; r1 < runQuadsByRun.length; r1 += 1) {
        const bRun = runQuadsByRun[r1]!;
        if (Math.abs(aRun.run.deckTopY - bRun.run.deckTopY) > 0.5) continue;
        if (
          aRun.run.bounds.maxX < bRun.run.bounds.minX ||
          bRun.run.bounds.maxX < aRun.run.bounds.minX ||
          aRun.run.bounds.maxZ < bRun.run.bounds.minZ ||
          bRun.run.bounds.maxZ < aRun.run.bounds.minZ
        ) {
          continue;
        }
        for (const qa of aRun.quads) {
          for (const qb of bRun.quads) {
            if (
              qa.bounds.maxX <= qb.bounds.minX ||
              qb.bounds.maxX <= qa.bounds.minX ||
              qa.bounds.maxZ <= qb.bounds.minZ ||
              qb.bounds.maxZ <= qa.bounds.minZ
            ) {
              continue;
            }
            expect(polygonsHaveAreaOverlap(qa.poly, qb.poly)).toBe(false);
          }
        }
      }
    }

    const activeBuildings = HOME_NEIGHBORHOOD.buildings
      .filter((b) => !b.hidden)
      .map((b) => ({ geometry: b.geometry, bounds: surfaceBounds(b.geometry) }));
    for (const run of canonicalPlan.runs) {
      for (let i = 0; i < run.points.length - 1; i += 1) {
        const a = run.points[i]!;
        const b = run.points[i + 1]!;
        const poly = {
          type: "Polygon" as const,
          coordinates: [
            [
              [a.inner[0], a.inner[1]],
              [b.inner[0], b.inner[1]],
              [b.outer[0], b.outer[1]],
              [a.outer[0], a.outer[1]],
              [a.inner[0], a.inner[1]],
            ],
          ] as [number, number][][],
        };
        const qb = surfaceBounds(poly);
        for (const { geometry, bounds } of activeBuildings) {
          if (
            qb.maxX + 1e-6 < bounds.minX ||
            qb.minX - 1e-6 > bounds.maxX ||
            qb.maxZ + 1e-6 < bounds.minZ ||
            qb.minZ - 1e-6 > bounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(poly, geometry)).toBe(false);
        }
      }
    }

    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const factory = (color: string, roughness = 0.82, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let material = materials.get(key);
      if (!material) {
        material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, material);
      }
      return material;
    };

    const explicitRoad: RoadSegment = {
      localId: "road-explicit-sw",
      polylineENU: [
        [-25, 0],
        [0, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      sidewalkWidths: [1.6, 1.4],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: syntheticProvenance,
    };
    const explicitRoad2: RoadSegment = {
      localId: "road-explicit-sw-2",
      polylineENU: [
        [6, -18],
        [26, -18],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: syntheticProvenance,
    };
    const inferredCrossRoad: RoadSegment = {
      localId: "road-inferred-sw",
      polylineENU: [
        [0, -25],
        [0, 25],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: syntheticProvenance,
    };
    const synthWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [explicitRoad, explicitRoad2, inferredCrossRoad],
      buildings: [],
      lots: [],
    };
    const synthPlan = planRaisedSidewalks(synthWorld);
    expect(synthPlan.origin).toBe("mixed");
    const explicitRun = synthPlan.runs.find((run) => run.roadId === "road-explicit-sw");
    const explicitRun2 = synthPlan.runs.find((run) => run.roadId === "road-explicit-sw-2");
    expect(explicitRun).toBeDefined();
    expect(explicitRun2).toBeDefined();
    expect(explicitRun!.origin).toBe("source");
    expect(explicitRun2!.origin).toBe("source");
    expect(explicitRun!.curbWidth).toBe(SIDEWALK_CURB_WIDTH_METRES);
    expect(explicitRun!.deckTopY).toBeCloseTo(
      roadSurfaceRenderElevation(explicitRoad) + SIDEWALK_RISE_METRES,
      3,
    );
    expect(explicitRun!.endRampMetres).toBeGreaterThan(0);

    const bundle = buildWorldMeshes(synthWorld, factory);
    // Explicit road group must hold only carriageway strip (no duplicate legacy flat sidewalk strips).
    expect(bundle.layers.roads.getObjectByName("road:road-explicit-sw")!.children).toHaveLength(1);

    const trimMeta = bundle.layers.roads.userData["streetStyling"] as {
      raisedSidewalkMeshCount: number;
      raisedSidewalkOrigin: string;
    };
    expect(trimMeta.raisedSidewalkMeshCount).toBe(2);
    expect(trimMeta.raisedSidewalkOrigin).toBe("mixed");

    const sourceMesh = bundle.layers.roads.getObjectByName("raised-sidewalks:source") as THREE.Mesh;
    const raisedMesh = bundle.layers.roads.getObjectByName("raised-sidewalks:mesh") as THREE.Mesh;
    for (const [sidewalkMesh, expectedOrigin] of [
      [sourceMesh, "source"],
      [raisedMesh, "estimated_procedural"],
    ] as const) {
      expect(sidewalkMesh).toBeInstanceOf(THREE.Mesh);
      expect(sidewalkMesh.geometry.index).toBeNull();
      expect(sidewalkMesh.geometry.boundingBox).not.toBeNull();
      expect(sidewalkMesh.geometry.boundingSphere).not.toBeNull();
      expect(sidewalkMesh.receiveShadow).toBe(true);
      expect(sidewalkMesh.userData["nonPickable"]).toBe(true);
      expect(sidewalkMesh.userData["origin"]).toBe(expectedOrigin);

      const mPos = sidewalkMesh.geometry.getAttribute("position");
      const mNorm = sidewalkMesh.geometry.getAttribute("normal");
      let rayOrigin: THREE.Vector3 | null = null;
      for (let i = 0; i + 2 < mPos.count; i += 3) {
        if (mNorm.getY(i) <= 0.7) continue;
        const ax = mPos.getX(i);
        const az = mPos.getZ(i);
        const bx = mPos.getX(i + 1);
        const bz = mPos.getZ(i + 1);
        const cx = mPos.getX(i + 2);
        const cz = mPos.getZ(i + 2);
        if (Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) > 1e-6) {
          rayOrigin = new THREE.Vector3(
            (ax + bx + cx) / 3,
            Math.max(mPos.getY(i), mPos.getY(i + 1), mPos.getY(i + 2)) + 10,
            (az + bz + cz) / 3,
          );
          break;
        }
      }
      expect(rayOrigin).not.toBeNull();
      sidewalkMesh.updateMatrixWorld(true);
      const aimedRay = new THREE.Raycaster(rayOrigin!, new THREE.Vector3(0, -1, 0));
      const rawHits: THREE.Intersection[] = [];
      THREE.Mesh.prototype.raycast.call(sidewalkMesh, aimedRay, rawHits);
      expect(rawHits.length).toBeGreaterThan(0);
      const blockedHits: THREE.Intersection[] = [];
      sidewalkMesh.raycast(aimedRay, blockedHits);
      expect(blockedHits).toHaveLength(0);
    }

    const pos = sourceMesh.geometry.getAttribute("position");
    const norm = sourceMesh.geometry.getAttribute("normal");
    const col = sourceMesh.geometry.getAttribute("color");
    const riserTarget = new THREE.Color("#9ea19c");
    let riserChecks = 0;
    for (let i = 0; i < pos.count; i += 3) {
      const ny = norm.getY(i);
      const isRiser =
        Math.abs(ny) < 1e-4 &&
        Math.abs(col.getX(i) - riserTarget.r) < 0.01 &&
        Math.abs(pos.getZ(i)) < 12 &&
        pos.getX(i) < -2;
      if (isRiser && Math.abs(Math.abs(norm.getZ(i)) - 1) < 0.01) {
        // Along E-W explicitRoad (z = 0), street-facing curb riser normal must point toward z = 0.
        const midZ = (pos.getZ(i) + pos.getZ(i + 1) + pos.getZ(i + 2)) / 3;
        expect(norm.getZ(i) * (0 - midZ)).toBeGreaterThan(0);
        riserChecks += 1;
      }
    }
    expect(riserChecks).toBeGreaterThan(0);

    const sourceMat = sourceMesh.material as THREE.MeshStandardMaterial;
    const mat = raisedMesh.material as THREE.MeshStandardMaterial;
    expect(sourceMat.roughness).toBeCloseTo(0.92, 2);
    expect(mat.roughness).toBeCloseTo(0.92, 2);
    bundle.setRoadWet(true);
    expect(sourceMat.roughness).toBeCloseTo(0.48, 2);
    expect(sourceMat.color.getHexString()).toBe("989b96");
    expect(mat.roughness).toBeCloseTo(0.48, 2);
    expect(mat.color.getHexString()).toBe("989b96");
    bundle.setRoadWet(false);
    expect(sourceMat.roughness).toBeCloseTo(0.92, 2);
    expect(sourceMat.color.getHexString()).toBe("ffffff");
    expect(mat.roughness).toBeCloseTo(0.92, 2);
    expect(mat.color.getHexString()).toBe("ffffff");

    bundle.setConfidenceVisible(true);
    expect(sourceMesh.visible).toBe(true);
    expect(raisedMesh.visible).toBe(false);
    bundle.setConfidenceVisible(false);
    expect(sourceMesh.visible).toBe(true);
    expect(raisedMesh.visible).toBe(true);

    const pickCam = new THREE.OrthographicCamera(-30, 30, 30, -30, 0.1, 100);
    pickCam.position.set(0, 30, 0);
    pickCam.lookAt(0, 0, 0);
    pickCam.updateMatrixWorld(true);
    bundle.group.updateMatrixWorld(true);
    const ndcAt = (wx: number, wz: number) => {
      const projected = new THREE.Vector3(wx, 0.16, wz).project(pickCam);
      return new THREE.Vector2(projected.x, projected.y);
    };
    const pickRay = new THREE.Raycaster();
    expect(pickFeature(pickRay, ndcAt(-12, 5.8), pickCam, bundle.group)).toEqual({
      featureId: "road-explicit-sw",
      featureType: "road",
    });
    expect(
      pickFeature(pickRay, ndcAt(-12, 5.8), pickCam, bundle.group, new Set(["roads"])),
    ).toBeNull();
    const sourcePickProxy = bundle.layers.roads.getObjectByName(
      "raised-sidewalk-pick:road-explicit-sw",
    ) as THREE.Mesh;
    const sourcePickProxy2 = bundle.layers.roads.getObjectByName(
      "raised-sidewalk-pick:road-explicit-sw-2",
    ) as THREE.Mesh;
    expect(sourcePickProxy).toBeInstanceOf(THREE.Mesh);
    expect(sourcePickProxy2).toBeInstanceOf(THREE.Mesh);
    expect(pickFeature(pickRay, ndcAt(16, -13.2), pickCam, bundle.group)).toEqual({
      featureId: "road-explicit-sw-2",
      featureType: "road",
    });

    const visibleSourcedSidewalkDrawCalls = () =>
      (sourceMesh.visible ? 1 : 0) +
      [sourcePickProxy, sourcePickProxy2].filter((proxy) => proxy.layers.isEnabled(0)).length;

    for (const confMode of [false, true] as const) {
      bundle.setConfidenceVisible(confMode);
      bundle.setSelectedFeature("road-explicit-sw");
      expect(sourceMesh.visible).toBe(true);
      expect(sourcePickProxy.layers.isEnabled(0)).toBe(true);
      expect(sourcePickProxy2.layers.isEnabled(0)).toBe(false);
      expect(sourcePickProxy2.layers.isEnabled(1)).toBe(true);
      expect(visibleSourcedSidewalkDrawCalls()).toBe(2);
      const selectedProxyMat = sourcePickProxy.material as THREE.MeshStandardMaterial;
      expect(selectedProxyMat.emissive.getHexString()).toBe("c99422");
      expect(selectedProxyMat.polygonOffset).toBe(true);
      const dryColor = selectedProxyMat.color.getHexString();
      bundle.setRoadWet(true);
      expect(selectedProxyMat.color.getHexString()).toBe("989b96");
      bundle.setRoadWet(false);
      expect(selectedProxyMat.color.getHexString()).toBe(dryColor);
      expect(
        (sourcePickProxy2.material as THREE.MeshStandardMaterial).emissive.getHexString(),
      ).toBe("000000");
      expect(pickFeature(pickRay, ndcAt(-12, 5.8), pickCam, bundle.group)).toEqual({
        featureId: "road-explicit-sw",
        featureType: "road",
      });

      bundle.setSelectedFeature(null);
      expect(sourceMesh.visible).toBe(true);
      expect(sourcePickProxy.layers.isEnabled(0)).toBe(false);
      expect(sourcePickProxy.layers.isEnabled(1)).toBe(true);
      expect(sourcePickProxy2.layers.isEnabled(0)).toBe(false);
      expect(sourcePickProxy2.layers.isEnabled(1)).toBe(true);
      expect(visibleSourcedSidewalkDrawCalls()).toBe(1);
      expect((sourcePickProxy.material as THREE.MeshStandardMaterial).emissive.getHexString()).toBe(
        "000000",
      );
    }
    bundle.setConfidenceVisible(false);
    // Inferred sidewalks must remain non-pickable outside carriageway
    expect(pickFeature(pickRay, ndcAt(4.75, 12), pickCam, bundle.group)).toBeNull();

    const sourceDisposeSpy = vi.fn();
    const disposeSpy = vi.fn();
    const pickProxyDisposeSpy = vi.fn();
    sourceMesh.geometry.addEventListener("dispose", sourceDisposeSpy);
    raisedMesh.geometry.addEventListener("dispose", disposeSpy);
    sourcePickProxy.geometry.addEventListener("dispose", pickProxyDisposeSpy);
    bundle.dispose();
    expect(sourceDisposeSpy).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(pickProxyDisposeSpy).toHaveBeenCalledTimes(1);

    // Clear sub-1.5 m surface road with explicit sidewalkWidths retains both sourced sidewalks and pick proxies.
    const shortSourcedWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [
        {
          localId: "short-sourced-road",
          polylineENU: [
            [-0.7, 0],
            [0.7, 0],
          ],
          connectorIds: [],
          roadClass: "residential",
          carriagewayWidth: 6,
          sidewalkWidths: [1.5, 1.5],
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: syntheticProvenance,
        },
      ],
      buildings: [],
      lots: [],
    };
    const shortPlan = planRaisedSidewalks(shortSourcedWorld);
    expect(shortPlan.runs).toHaveLength(2);
    expect(shortPlan.countsByOrigin).toEqual({ source: 2, estimated_procedural: 0 });
    const shortBundle = buildWorldMeshes(shortSourcedWorld, factory);
    shortBundle.group.updateMatrixWorld(true);
    expect(pickFeature(pickRay, ndcAt(0, 3.75), pickCam, shortBundle.group)).toEqual({
      featureId: "short-sourced-road",
      featureType: "road",
    });
    shortBundle.dispose();
    materials.forEach((material) => material.dispose());
  });

  it("renders estimated urban infill in at most two non-pickable positive-determinant instanced batches with reversible facade detail", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const factory = (color: string, roughness = 0.82, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let material = materials.get(key);
      if (!material) {
        material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, material);
      }
      return material;
    };

    const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
    const infillPlan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );

    const windows = bundle.group.getObjectByName("night-building-windows") as THREE.InstancedMesh;
    const allWindows = windows.count;
    bundle.setAtmospherePresentation("dry", true);
    bundle.setConfidenceVisible(true);
    expect(windows.count).toBeLessThan(allWindows);
    expect(windows.count).toBeGreaterThan(0);
    const sourcedWindows = windows.count;
    bundle.setAtmospherePresentation("dry", false);
    bundle.setAtmospherePresentation("dry", true);
    expect(windows.count).toBe(sourcedWindows);
    bundle.setConfidenceVisible(false);
    expect(windows.count).toBe(allWindows);

    const covered = staticLayerMeshes(bundle).proxies.filter(
      (mesh) => mesh.userData["coveredByMassing"],
    );
    expect(covered.length).toBeGreaterThan(0);
    bundle.setSelectedFeature(HOME_NEIGHBORHOOD.roads[0]!.localId);
    expect(covered.some((mesh) => mesh.layers.isEnabled(0))).toBe(false);
    bundle.setConfidenceVisible(true);
    expect(covered.every((mesh) => mesh.layers.isEnabled(0))).toBe(true);
    bundle.setSelectedFeature(null);
    bundle.setConfidenceVisible(false);

    const infillGroup = bundle.layers.buildings.getObjectByName("estimated-urban-infill");
    expect(infillGroup).toBeTruthy();
    expect(infillGroup!.userData["origin"]).toBe("estimated_infill");
    const batches = infillGroup!.children.filter(
      (child): child is THREE.InstancedMesh => child instanceof THREE.InstancedMesh,
    );
    expect(batches.length).toBeGreaterThan(0);
    expect(batches.length).toBeLessThanOrEqual(2);

    const shells = infillGroup!.getObjectByName("infill-shells:instanced") as THREE.InstancedMesh;
    expect(shells).toBeInstanceOf(THREE.InstancedMesh);
    expect(shells.count).toBe(116);

    const mat4 = new THREE.Matrix4();
    const instPos = new THREE.Vector3();
    for (const batch of batches) {
      expect(batch.boundingBox).not.toBeNull();
      expect(batch.boundingSphere).not.toBeNull();
      expect(batch.userData["nonPickable"]).toBe(true);
      batch.updateMatrixWorld(true);
      batch.getMatrixAt(0, mat4);
      instPos.setFromMatrixPosition(mat4);
      const aimedRay = new THREE.Raycaster(
        new THREE.Vector3(instPos.x, instPos.y + 25, instPos.z),
        new THREE.Vector3(0, -1, 0),
      );
      const rawHits: THREE.Intersection[] = [];
      THREE.InstancedMesh.prototype.raycast.call(batch, aimedRay, rawHits);
      expect(rawHits.length).toBeGreaterThan(0);
      const hits: THREE.Intersection[] = [];
      batch.raycast(aimedRay, hits);
      expect(hits).toHaveLength(0);
      for (let i = 0; i < batch.count; i += 1) {
        batch.getMatrixAt(i, mat4);
        expect(mat4.determinant()).toBeGreaterThan(0);
      }
    }

    bundle.setConfidenceVisible(true);
    expect(infillGroup!.visible).toBe(false);
    bundle.setConfidenceVisible(false);
    expect(infillGroup!.visible).toBe(true);

    const disposeSpies = batches.map((b) => vi.spyOn(b, "dispose"));
    bundle.dispose();
    for (const spy of disposeSpies) expect(spy).toHaveBeenCalledTimes(1);
    materials.forEach((material) => material.dispose());
  });

  it("keeps walkers on sidewalks and crossings and vehicles on their own road surface", () => {
    const walkWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [
        {
          localId: "walk-road-ew",
          polylineENU: [
            [-50, 0],
            [50, 0],
          ],
          connectorIds: [],
          roadClass: "primary",
          carriagewayWidth: 10,
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: syntheticProvenance,
        },
        {
          localId: "walk-road-ns",
          polylineENU: [
            [0, -50],
            [0, 50],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: 8,
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: syntheticProvenance,
        },
      ],
      buildings: [],
      lots: [],
    };
    const walkSidewalkIndex = createRaisedSidewalkElevationIndex(planRaisedSidewalks(walkWorld));
    const walkRoadIndex = createRoadSurfaceIndex(walkWorld);
    const sim = createLifeSimulation(walkWorld, 7);
    const expectedRoadYByEdge = new Map(
      sim.graph.edges.map((e) => {
        const road = walkWorld.roads.find((r) => r.localId === e.roadId);
        return [e.id, road ? roadSurfaceRenderElevation(road) : 0.02];
      }),
    );
    let seenWalkers = 0;
    let seenVehicles = 0;
    let sawDeck = false;
    let sawRoadCrossing = false;
    let minWalkerY = Infinity;
    let allVehiclesAtRoad = true;
    for (let s = 0; s < 160; s += 1) {
      sim.update(0.25, { tier: "high", hour: 15, weather: "sunny" });
      for (const a of sim.agents) {
        if (!a.active) continue;
        if (a.kind === "pedestrian") {
          seenWalkers += 1;
          const deckY = sampleRaisedSidewalkElevation(walkSidewalkIndex, a.x, a.z);
          const roadY = sampleRoadSurfaceElevation(walkRoadIndex, a.x, a.z, undefined, 0, true);
          if (deckY !== null && a.y > 0.14) sawDeck = true;
          if (deckY === null && roadY !== null) {
            expect(a.y).toBeCloseTo(roadY + 0.004, 4);
            sawRoadCrossing = true;
          }
          if (a.y < minWalkerY) minWalkerY = a.y;
        } else if (a.kind === "motorbike" || a.kind === "car") {
          seenVehicles += 1;
          const expectedY = expectedRoadYByEdge.get(a.edge);
          const roadY = sampleRoadSurfaceElevation(walkRoadIndex, a.x, a.z, expectedY, 0, true);
          if (roadY === null || Math.abs(a.y - (roadY + 0.004)) >= 1e-4) {
            allVehiclesAtRoad = false;
          }
        }
      }
    }
    expect(seenWalkers).toBeGreaterThan(0);
    expect(seenVehicles).toBeGreaterThan(0);
    expect(sawDeck).toBe(true);
    expect(sawRoadCrossing).toBe(true);
    expect(minWalkerY).toBeGreaterThanOrEqual(0.028);
    expect(allVehiclesAtRoad).toBe(true);
    sim.dispose();
  });

  describe("curb-to-back clearance, ramps and bridge sidewalks", () => {
    const mkRoad = (
      id: string,
      pts: [number, number][],
      extra: Partial<RoadSegment> = {},
    ): RoadSegment => ({
      localId: id,
      polylineENU: pts,
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: syntheticProvenance,
      ...extra,
    });
    const mkWorld = (roads: RoadSegment[], buildings: Building[] = []): WorldData => ({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads,
      buildings,
      lots: [],
    });

    it("preserves curb clearance and smooth road continuations", () => {
      // 1. Building occupying 5–20 mm beyond carriageway edge must block the overlapping sidewalk slice
      const nearCurbFootprint: Building = {
        localId: "curb-sliver-building",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-1, 5.005],
              [1, 5.005],
              [1, 5.02],
              [-1, 5.02],
              [-1, 5.005],
            ],
          ],
        },
        footprintKind: "footprint",
        wallHeight: 4,
        roofType: "flat",
        provenance: syntheticProvenance,
      };
      const curbBlockPlan = planRaisedSidewalks(
        mkWorld(
          [
            mkRoad("curb-road", [
              [-12, 0],
              [12, 0],
            ]),
          ],
          [nearCurbFootprint],
        ),
      );
      const affectedCurbRuns = curbBlockPlan.runs
        .filter((r) => r.side === 1)
        .sort((a, b) => a.points[0]!.inner[0] - b.points[0]!.inner[0]);
      expect(affectedCurbRuns).toHaveLength(2);
      expect(affectedCurbRuns[0]!.points.at(-1)!.inner[0]).toBeLessThanOrEqual(-1 + 1e-3);
      expect(affectedCurbRuns[1]!.points[0]!.inner[0]).toBeGreaterThanOrEqual(1 - 1e-3);
      expect(curbBlockPlan.runs.filter((r) => r.side === -1)).toHaveLength(1);
      for (const run of curbBlockPlan.runs) {
        for (let i = 0; i < run.points.length - 1; i += 1) {
          const a = run.points[i]!;
          const b = run.points[i + 1]!;
          const quad = {
            type: "Polygon" as const,
            coordinates: [
              [
                [a.inner[0], a.inner[1]],
                [b.inner[0], b.inner[1]],
                [b.outer[0], b.outer[1]],
                [a.outer[0], a.outer[1]],
                [a.inner[0], a.inner[1]],
              ],
            ] as [number, number][][],
          };
          expect(surfaceIntersects(quad, nearCurbFootprint.geometry)).toBe(false);
        }
      }

      // 2. Smooth 30-degree same-width continuation clips inside overlapping sidewalk
      const angle30 = (30 * Math.PI) / 180;
      const smoothWorld = mkWorld([
        mkRoad("seg-a", [
          [-20, 0],
          [0, 0],
        ]),
        mkRoad("seg-b", [
          [0, 0],
          [Math.cos(angle30) * 20, Math.sin(angle30) * 20],
        ]),
      ]);
      const smoothPlan = planRaisedSidewalks(smoothWorld);
      const segBPoly = {
        type: "Polygon" as const,
        coordinates: [
          [
            [Math.sin(angle30) * 5, -Math.cos(angle30) * 5] as [number, number],
            [
              Math.cos(angle30) * 20 + Math.sin(angle30) * 5,
              Math.sin(angle30) * 20 - Math.cos(angle30) * 5,
            ] as [number, number],
            [
              Math.cos(angle30) * 20 - Math.sin(angle30) * 5,
              Math.sin(angle30) * 20 + Math.cos(angle30) * 5,
            ] as [number, number],
            [-Math.sin(angle30) * 5, Math.cos(angle30) * 5] as [number, number],
            [Math.sin(angle30) * 5, -Math.cos(angle30) * 5] as [number, number],
          ],
        ],
      };
      const segARuns = smoothPlan.runs.filter((r) => r.roadId === "seg-a");
      expect(segARuns).toHaveLength(2);
      const insideSegARun = segARuns.find((r) => r.side === 1)!;
      expect(insideSegARun).toBeDefined();
      expect(insideSegARun.points[0]!.inner[0]).toBeCloseTo(-20, 3);
      expect(insideSegARun.points.at(-1)!.inner[0]).toBeLessThan(-0.5);
      for (const run of segARuns) {
        for (let i = 0; i < run.points.length - 1; i += 1) {
          const p0 = run.points[i]!;
          const p1 = run.points[i + 1]!;
          const mid: [number, number] = [
            (p0.inner[0] + p1.inner[0] + p0.outer[0] + p1.outer[0]) * 0.25,
            (p0.inner[1] + p1.inner[1] + p0.outer[1] + p1.outer[1]) * 0.25,
          ];
          expect(pointInPolygon(mid, segBPoly)).toBe(false);
        }
      }
    }, 15_000);

    it("matches ramp elevations to the rendered sidewalk and its outer edge", () => {
      // 3. Interior crossing produces ramps on BOTH approach (endRampMetres) and departure (startRampMetres)
      const interiorCrossPlan = planRaisedSidewalks(
        mkWorld([
          mkRoad("trunk", [
            [-20, 0],
            [20, 0],
          ]),
          mkRoad(
            "cross",
            [
              [0, -15],
              [0, 15],
            ],
            { roadClass: "secondary", carriagewayWidth: 8 },
          ),
        ]),
      );
      for (const side of [-1, 1] as const) {
        const trunkRuns = interiorCrossPlan.runs
          .filter((r) => r.roadId === "trunk" && r.side === side)
          .sort((a, b) => a.points[0]!.inner[0] - b.points[0]!.inner[0]);
        expect(trunkRuns).toHaveLength(2);
        expect(trunkRuns[0]!.endRampMetres).toBeGreaterThan(0);
        expect(trunkRuns[1]!.startRampMetres).toBeGreaterThan(0);
        expect(trunkRuns[0]!.points.at(-1)!.inner[0]).toBeLessThanOrEqual(-4);
        expect(trunkRuns[0]!.points.at(-1)!.inner[0]).toBeCloseTo(-4, 2);
        expect(trunkRuns[1]!.points[0]!.inner[0]).toBeGreaterThanOrEqual(4);
        expect(trunkRuns[1]!.points[0]!.inner[0]).toBeCloseTo(4, 2);
      }
      const bareTrunkCrossPlan = planRaisedSidewalks(
        mkWorld([
          mkRoad(
            "trunk",
            [
              [-20, 0],
              [20, 0],
            ],
            { sidewalkWidths: [0, 0] },
          ),
          mkRoad(
            "cross",
            [
              [0, -15],
              [0, 15],
            ],
            { roadClass: "secondary", carriagewayWidth: 8 },
          ),
        ]),
      );
      for (const crossSide of [-1, 1] as const) {
        const crossRuns = bareTrunkCrossPlan.runs
          .filter((r) => r.roadId === "cross" && r.side === crossSide)
          .sort((a, b) => a.points[0]!.inner[1] - b.points[0]!.inner[1]);
        expect(crossRuns).toHaveLength(2);
        expect(crossRuns[0]!.endRampMetres).toBeGreaterThan(0);
        expect(crossRuns[1]!.startRampMetres).toBeGreaterThan(0);
        expect(crossRuns[0]!.points.at(-1)!.inner[1]).toBeLessThanOrEqual(-5);
        expect(crossRuns[0]!.points.at(-1)!.inner[1]).toBeCloseTo(-5, 2);
        expect(crossRuns[1]!.points[0]!.inner[1]).toBeGreaterThanOrEqual(5);
        expect(crossRuns[1]!.points[0]!.inner[1]).toBeCloseTo(5, 2);
      }

      // 4. Barycentric ramp height matches rendered triangles across skewed ramp width + strict exterior/outer behavior
      const bentCrossRoad = mkRoad(
        "bent-cross",
        [
          [-10, -12],
          [-10, 12],
        ],
        { roadClass: "alley", carriagewayWidth: 6 },
      );
      const bentWorld = mkWorld([
        mkRoad("bent-road", [
          [-10, 0],
          [0, 0],
          [8, 6],
        ]),
        bentCrossRoad,
      ]);
      const bentPlan = planRaisedSidewalks(bentWorld);
      const bentIndex = createRaisedSidewalkElevationIndex(bentPlan);
      const rampedRun = bentPlan.runs.find(
        (r) => r.roadId === "bent-road" && r.startRampMetres > 0,
      );
      expect(rampedRun).toBeDefined();
      const p0 = rampedRun!.points[0]!;
      const p1 = rampedRun!.points[1]!;
      expect(
        sampleRaisedSidewalkElevation(
          bentIndex,
          (p0.curb[0] + p1.outer[0]) * 0.5,
          (p0.curb[1] + p1.outer[1]) * 0.5,
        ),
      ).toBeCloseTo((p0.topY + p1.topY) * 0.5, 4);
      expect(
        sampleRaisedSidewalkElevation(
          bentIndex,
          (p0.curb[0] + p1.curb[0] + p1.outer[0]) / 3,
          (p0.curb[1] + p1.curb[1] + p1.outer[1]) / 3,
        ),
      ).toBeCloseTo((p0.topY + 2 * p1.topY) / 3, 4);
      expect(
        sampleRaisedSidewalkElevation(
          bentIndex,
          (p0.curb[0] + p1.outer[0] + p0.outer[0]) / 3,
          (p0.curb[1] + p1.outer[1] + p0.outer[1]) / 3,
        ),
      ).toBeCloseTo((2 * p0.topY + p1.topY) / 3, 4);
      expect(sampleRaisedSidewalkElevation(bentIndex, p0.curb[0], p0.curb[1])).toBeCloseTo(
        roadSurfaceRenderElevation(bentCrossRoad) + 0.002,
        4,
      );
      const dx = p1.inner[0] - p0.inner[0];
      const dz = p1.inner[1] - p0.inner[1];
      const dLen = Math.hypot(dx, dz);
      const pastToeX = p0.curb[0] - (dx / dLen) * 0.2;
      const pastToeZ = p0.curb[1] - (dz / dLen) * 0.2;
      expect(sampleRaisedSidewalkElevation(bentIndex, pastToeX, pastToeZ)).toBeNull();
      // 5 cm vs 15 cm outside outer deck edge on an isolated road free of intersecting sidewalks
      const isoPlan = planRaisedSidewalks(
        mkWorld([
          mkRoad("iso-road", [
            [-20, 0],
            [20, 0],
          ]),
        ]),
      );
      const isoIndex = createRaisedSidewalkElevationIndex(isoPlan);
      const isoRun = isoPlan.runs[0]!;
      const deckIdx = Math.min(2, isoRun.points.length - 1);
      const dA = isoRun.points[deckIdx - 1]!;
      const dB = isoRun.points[deckIdx]!;
      const outMidX = (dA.outer[0] + dB.outer[0]) * 0.5;
      const outMidZ = (dA.outer[1] + dB.outer[1]) * 0.5;
      const inMidX = (dA.inner[0] + dB.inner[0]) * 0.5;
      const inMidZ = (dA.inner[1] + dB.inner[1]) * 0.5;
      const ox = outMidX - inMidX;
      const oz = outMidZ - inMidZ;
      const oLen = Math.hypot(ox, oz);
      expect(
        sampleRaisedSidewalkElevation(
          isoIndex,
          outMidX + (ox / oLen) * 0.05,
          outMidZ + (oz / oLen) * 0.05,
        ),
      ).toBeNull();
      expect(
        sampleRaisedSidewalkElevation(
          isoIndex,
          outMidX - (ox / oLen) * 0.05,
          outMidZ - (oz / oLen) * 0.05,
        ),
      ).toBeCloseTo(isoRun.deckTopY, 4);
      expect(
        sampleRaisedSidewalkElevation(
          isoIndex,
          outMidX + (ox / oLen) * 0.15,
          outMidZ + (oz / oLen) * 0.15,
        ),
      ).toBeNull();

      // 4b. Skewed ramp BufferGeometry stores exact per-triangle geometric normals
      const bentMat = new THREE.MeshStandardMaterial();
      const bentBundle = buildWorldMeshes(bentWorld, () => bentMat);
      const bentMesh = bentBundle.layers.roads.getObjectByName(
        "raised-sidewalks:mesh",
      ) as THREE.Mesh;
      const bentPos = bentMesh.geometry.getAttribute("position");
      const bentNorm = bentMesh.geometry.getAttribute("normal");
      expect(bentPos.count).toBeGreaterThan(0);
      for (let i = 0; i < bentPos.count; i += 3) {
        const ax = bentPos.getX(i);
        const ay = bentPos.getY(i);
        const az = bentPos.getZ(i);
        const bx = bentPos.getX(i + 1);
        const by = bentPos.getY(i + 1);
        const bz = bentPos.getZ(i + 1);
        const cx = bentPos.getX(i + 2);
        const cy = bentPos.getY(i + 2);
        const cz = bentPos.getZ(i + 2);
        const e1x = bx - ax;
        const e1y = by - ay;
        const e1z = bz - az;
        const e2x = cx - ax;
        const e2y = cy - ay;
        const e2z = cz - az;
        const fx = e1y * e2z - e1z * e2y;
        const fy = e1z * e2x - e1x * e2z;
        const fz = e1x * e2y - e1y * e2x;
        const flen = Math.hypot(fx, fy, fz);
        if (flen <= 1e-8) continue;
        for (let v = 0; v < 3; v += 1) {
          const dot =
            (fx * bentNorm.getX(i + v) + fy * bentNorm.getY(i + v) + fz * bentNorm.getZ(i + v)) /
            flen;
          expect(dot).toBeGreaterThan(0.9999);
        }
      }
      bentBundle.dispose();
      bentMat.dispose();
    }, 15_000);

    it("covers crossing corners once and matches the sampled surface", () => {
      // 4c. Crossing sidewalks never overlap at shared corners like (6.5, 6.5)
      const crossMat = new THREE.MeshStandardMaterial();
      const crossWorld = mkWorld([
        mkRoad(
          "cross-ew",
          [
            [-15, 0],
            [15, 0],
          ],
          { sidewalkWidths: [2, 2] },
        ),
        mkRoad(
          "cross-ns",
          [
            [0, -15],
            [0, 15],
          ],
          { sidewalkWidths: [2, 2] },
        ),
      ]);
      const crossPlan = planRaisedSidewalks(crossWorld);
      expect(crossPlan.runs.some((r) => r.roadId === "cross-ew")).toBe(true);
      expect(crossPlan.runs.some((r) => r.roadId === "cross-ns")).toBe(true);
      for (const roadId of ["cross-ew", "cross-ns"] as const) {
        const axisIdx = roadId === "cross-ew" ? 0 : 1;
        for (const side of [-1, 1] as const) {
          const sideRuns = crossPlan.runs
            .filter((r) => r.roadId === roadId && r.side === side)
            .sort((a, b) => a.points[0]!.inner[axisIdx] - b.points[0]!.inner[axisIdx]);
          expect(sideRuns.length).toBeGreaterThanOrEqual(2);
          if (roadId === "cross-ew") {
            expect(sideRuns[0]!.endRampMetres).toBeGreaterThan(0);
            expect(sideRuns[sideRuns.length - 1]!.startRampMetres).toBeGreaterThan(0);
          } else {
            expect(sideRuns[0]!.endRampMetres).toBeGreaterThan(0);
            expect(sideRuns[0]!.points.at(-1)!.seamProfile).toBeDefined();
            expect(sideRuns[sideRuns.length - 1]!.startRampMetres).toBeGreaterThan(0);
            expect(sideRuns[sideRuns.length - 1]!.points[0]!.seamProfile).toBeDefined();
          }
        }
      }
      const crossBundle = buildWorldMeshes(crossWorld, () => crossMat);
      const crossMesh = crossBundle.layers.roads.getObjectByName(
        "raised-sidewalks:source",
      ) as THREE.Mesh;
      const crossPos = crossMesh.geometry.getAttribute("position");
      const crossNorm = crossMesh.geometry.getAttribute("normal");
      const topTris: Array<{
        a: [number, number];
        ay: number;
        b: [number, number];
        by: number;
        c: [number, number];
        cy: number;
        cenZ: number;
        poly: { type: "Polygon"; coordinates: [number, number][][] };
        bounds: ReturnType<typeof surfaceBounds>;
      }> = [];
      let cornerCoverageCount = 0;
      for (let i = 0; i < crossPos.count; i += 3) {
        if (crossNorm.getY(i) <= 0.5) continue;
        const a: [number, number] = [crossPos.getX(i), crossPos.getZ(i)];
        const b: [number, number] = [crossPos.getX(i + 1), crossPos.getZ(i + 1)];
        const c: [number, number] = [crossPos.getX(i + 2), crossPos.getZ(i + 2)];
        const ay = crossPos.getY(i);
        const by = crossPos.getY(i + 1);
        const cy = crossPos.getY(i + 2);
        const poly = { type: "Polygon" as const, coordinates: [[a, b, c, a]] };
        if (pointInPolygon([6.5, 6.5], poly)) cornerCoverageCount += 1;
        topTris.push({
          a,
          ay,
          b,
          by,
          c,
          cy,
          cenZ: (a[1] + b[1] + c[1]) / 3,
          poly,
          bounds: surfaceBounds(poly),
        });
      }
      const sampleTriY = (
        px: number,
        pz: number,
        pred: (tri: (typeof topTris)[number]) => boolean,
      ): number | null => {
        for (const t of topTris) {
          if (!pred(t)) continue;
          const v0x = t.b[0] - t.a[0];
          const v0z = t.b[1] - t.a[1];
          const v1x = t.c[0] - t.a[0];
          const v1z = t.c[1] - t.a[1];
          const denom = v0x * v1z - v1x * v0z;
          if (Math.abs(denom) <= 1e-9) continue;
          const v2x = px - t.a[0];
          const v2z = pz - t.a[1];
          const u = (v2x * v1z - v1x * v2z) / denom;
          const v = (v0x * v2z - v2x * v0z) / denom;
          const w = 1 - u - v;
          if (u >= -1e-6 && v >= -1e-6 && w >= -1e-6) {
            return w * t.ay + u * t.by + v * t.cy;
          }
        }
        return null;
      };
      for (const zSign of [-1, 1] as const) {
        for (const xAbs of [5.05, 5.18, 5.3, 5.6, 6.2, 6.95]) {
          for (const xSign of [-1, 1] as const) {
            const sx = xSign * xAbs;
            const yEw = sampleTriY(sx, zSign * 6.995, (t) => Math.abs(t.cenZ) < 7);
            const yNs = sampleTriY(sx, zSign * 7.005, (t) => Math.abs(t.cenZ) > 7);
            expect(yEw).not.toBeNull();
            expect(yNs).not.toBeNull();
            expect(Math.abs(yEw! - yNs!)).toBeLessThan(0.002);
          }
        }
      }
      expect(cornerCoverageCount).toBeLessThanOrEqual(1);
      for (let i = 0; i < topTris.length; i += 1) {
        for (let j = i + 1; j < topTris.length; j += 1) {
          const a = topTris[i]!;
          const b = topTris[j]!;
          if (
            a.bounds.maxX <= b.bounds.minX ||
            b.bounds.maxX <= a.bounds.minX ||
            a.bounds.maxZ <= b.bounds.minZ ||
            b.bounds.maxZ <= a.bounds.minZ
          ) {
            continue;
          }
          expect(polygonsHaveAreaOverlap(a.poly, b.poly)).toBe(false);
        }
      }
      crossBundle.dispose();
      crossMat.dispose();
    }, 15_000);

    it("keeps residential and narrow-road walkers on the rendered sidewalk", () => {
      // 4d. Simulated walkers on residential roads stay strictly on the rendered sidewalk deck
      const resWorld = mkWorld([
        mkRoad(
          "res-walk",
          [
            [-60, 0],
            [60, 0],
          ],
          { roadClass: "residential", carriagewayWidth: 8 },
        ),
      ]);
      const resPlan = planRaisedSidewalks(resWorld);
      const resIndex = createRaisedSidewalkElevationIndex(resPlan);
      const resSim = createLifeSimulation(resWorld, 19, {
        motorbikeToCarRatio: 1,
        pedestriansPer100m: 8,
      });
      for (let step = 0; step < 90; step += 1) {
        resSim.update(1 / 30, { tier: "mid", speed: 1, hour: 12 });
      }
      const activeWalkers = resSim.agents.filter(
        (a) => a.active && a.kind === "pedestrian" && a.junction === -1 && Math.abs(a.x) < 40,
      );
      expect(activeWalkers.length).toBeGreaterThan(0);
      for (const w of activeWalkers) {
        const sampled = sampleRaisedSidewalkElevation(resIndex, w.x, w.z);
        expect(sampled).not.toBeNull();
        expect(w.y).toBeCloseTo(sampled!, 4);
      }
      resSim.dispose();

      // 4e. Pinched narrow-tier sidewalk routes walkers onto the actual 0.8 m emitted deck inside buildings
      const pinchedBuildings: Building[] = [
        {
          localId: "pinch-frontage",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-65, 5.0],
                [65, 5.0],
                [65, 8.5],
                [-65, 8.5],
                [-65, 5.0],
              ],
            ],
          },
          footprintKind: "footprint",
          wallHeight: 6,
          roofType: "flat",
          provenance: syntheticProvenance,
        },
      ];
      const pinchedWorld = mkWorld(
        [
          mkRoad(
            "res-pinched",
            [
              [-60, 0],
              [60, 0],
            ],
            { roadClass: "residential", carriagewayWidth: 8 },
          ),
        ],
        pinchedBuildings,
      );
      const pinchedPlan = planRaisedSidewalks(pinchedWorld);
      const pinchedSideRuns = pinchedPlan.runs.filter(
        (r) => r.roadId === "res-pinched" && r.side === 1,
      );
      expect(pinchedSideRuns.length).toBeGreaterThan(0);
      expect(pinchedSideRuns.every((r) => r.width === 0.8)).toBe(true);
      const pinchedIndex = createRaisedSidewalkElevationIndex(pinchedPlan);
      const pinchedSim = createLifeSimulation(pinchedWorld, 23, {
        motorbikeToCarRatio: 1,
        pedestriansPer100m: 8,
      });
      for (let step = 0; step < 90; step += 1) {
        pinchedSim.update(1 / 30, { tier: "mid", speed: 1, hour: 12 });
      }
      const pinchedSideWalkers = pinchedSim.agents.filter(
        (a) =>
          a.active && a.kind === "pedestrian" && a.junction === -1 && Math.abs(a.x) < 40 && a.z > 0,
      );
      expect(pinchedSideWalkers.length).toBeGreaterThan(0);
      for (const w of pinchedSideWalkers) {
        const sampled = sampleRaisedSidewalkElevation(pinchedIndex, w.x, w.z);
        expect(sampled).not.toBeNull();
        expect(w.y).toBeCloseTo(sampled!, 4);
      }
      pinchedSim.dispose();
    }, 15_000);

    it("handles ground and elevated gaps at mid-block obstructions", () => {
      // 4f. Partial-sidewalk mid-block encroachment gap stays connected while dropping cleanly to ground height
      const gapBuildingPoly = {
        type: "Polygon" as const,
        coordinates: [
          [
            [-10, 5.2] as [number, number],
            [10, 5.2] as [number, number],
            [10, 9.0] as [number, number],
            [-10, 9.0] as [number, number],
            [-10, 5.2] as [number, number],
          ],
        ],
      };
      const gapBuilding: Building = {
        localId: "gap-clip-building",
        geometry: gapBuildingPoly,
        footprintKind: "footprint",
        wallHeight: 6,
        roofType: "flat",
        provenance: syntheticProvenance,
      };
      const gapRoad = mkRoad(
        "gap-road",
        [
          [-60, 0],
          [60, 0],
        ],
        { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5] },
      );
      const gapWorld = mkWorld([gapRoad], [gapBuilding]);
      const gapPlan = planRaisedSidewalks(gapWorld);
      const gapNorthRuns = gapPlan.runs.filter((r) => r.roadId === "gap-road" && r.side === 1);
      expect(gapNorthRuns.length).toBeGreaterThanOrEqual(2);
      const gapDeckTopY = gapNorthRuns[0]!.deckTopY;
      const gapIndex = createRaisedSidewalkElevationIndex(gapPlan);
      expect(sampleRaisedSidewalkElevation(gapIndex, 0, 4.75)).toBeNull();

      const gapGroundY = groundSurfaceElevation(getCachedRoadSurfaceIndex(gapWorld)) + 0.004;
      expect(gapGroundY).toBeCloseTo(0.002, 8);
      expect(gapDeckTopY - gapGroundY).toBeLessThanOrEqual(0.17);
      const gapSim = createLifeSimulation(gapWorld, 29, {
        motorbikeToCarRatio: 1,
        pedestriansPer100m: 14,
      });
      let onDeckSamples = 0;
      let inGapSamples = 0;
      for (let step = 0; step < 2400; step += 1) {
        gapSim.update(1 / 30, { tier: "mid", speed: 1, hour: 12 });
        for (const w of gapSim.agents) {
          if (!w.active || w.kind !== "pedestrian" || w.junction !== -1 || w.z <= 0) continue;
          assert.equal(pointInPolygon([w.x, w.z], gapBuildingPoly), false);
          const sampled = sampleRaisedSidewalkElevation(gapIndex, w.x, w.z);
          if (Math.abs(w.x) > 15 && Math.abs(w.x) < 45) {
            assert.notEqual(sampled, null);
            assert.ok(
              Math.abs(w.y - sampled!) < 10 ** -4 / 2,
              "Walker height differs from the sampled deck",
            );
            onDeckSamples += 1;
          } else if (Math.abs(w.x) < 6) {
            assert.equal(sampled, null);
            assert.ok(
              Math.abs(w.y - gapGroundY) < 10 ** -4 / 2,
              "Walker height differs from the sampled deck",
            );
            assert.ok(w.y < gapDeckTopY - 0.05);
            inGapSamples += 1;
          }
        }
      }
      expect(onDeckSamples).toBeGreaterThan(0);
      expect(inGapSamples).toBeGreaterThan(0);
      gapSim.dispose();

      // Elevated counterpart: an elevated road with a clipped sidewalk gap must not float walkers across unsupported air outside the carriageway
      const elevGapRoad = mkRoad(
        "elev-gap-road",
        [
          [-60, 0],
          [60, 0],
        ],
        {
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          structure: "surface",
          elevationLayer: 1,
          baseElevation: 10,
        },
      );
      const elevGapBuilding: Building = {
        localId: "elev-gap-clip-building",
        geometry: gapBuildingPoly,
        footprintKind: "footprint",
        wallHeight: 15,
        roofType: "flat",
        provenance: syntheticProvenance,
      };
      const elevGapWorld = mkWorld([elevGapRoad], [elevGapBuilding]);
      const elevGapPlan = planRaisedSidewalks(elevGapWorld);
      const elevNorthRuns = elevGapPlan.runs.filter(
        (r) => r.roadId === "elev-gap-road" && r.side === 1,
      );
      const elevSouthRuns = elevGapPlan.runs.filter(
        (r) => r.roadId === "elev-gap-road" && r.side === -1,
      );
      expect(elevNorthRuns.length).toBeGreaterThanOrEqual(2);
      expect(elevSouthRuns).toHaveLength(1);
      const elevGapIndex = createRaisedSidewalkElevationIndex(elevGapPlan);
      const elevGapRoadY = roadSurfaceRenderElevation(elevGapRoad);
      expect(sampleRaisedSidewalkElevation(elevGapIndex, 0, 4.75, elevGapRoadY, 1)).toBeNull();

      const elevGapSim = createLifeSimulation(elevGapWorld, 31, {
        motorbikeToCarRatio: 1,
        pedestriansPer100m: 14,
      });
      let elevNorthWalkers = 0;
      let elevSouthOnDeckSamples = 0;
      for (let step = 0; step < 2400; step += 1) {
        elevGapSim.update(1 / 30, { tier: "mid", speed: 1, hour: 12 });
        for (const w of elevGapSim.agents) {
          if (!w.active || w.kind !== "pedestrian" || w.junction !== -1) continue;
          if (w.z > 0) {
            elevNorthWalkers += 1;
          } else {
            const sampled = sampleRaisedSidewalkElevation(elevGapIndex, w.x, w.z, elevGapRoadY, 1);
            assert.notEqual(sampled, null);
            assert.ok(
              Math.abs(w.y - elevSouthRuns[0]!.deckTopY) < 10 ** -4 / 2,
              "Walker height differs from the sampled deck",
            );
            elevSouthOnDeckSamples += 1;
          }
        }
      }
      expect(elevNorthWalkers).toBe(0);
      expect(elevSouthOnDeckSamples).toBeGreaterThan(0);
      elevGapSim.dispose();
    }, 15_000);

    it("keeps ground pedestrians below elevated decks", () => {
      // 4g. Vertical deck filtering keeps ground-road walkers below an elevated surface overpass at ground height
      const groundRoad = mkRoad(
        "elev-ground",
        [
          [-60, 0],
          [60, 0],
        ],
        { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5], elevationLayer: 0 },
      );
      const upperSurfaceRoad = mkRoad(
        "elev-upper-surface",
        [
          [-20, 9.5],
          [20, 9.5],
        ],
        {
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          structure: "surface",
          elevationLayer: 1,
          baseElevation: 5.2,
        },
      );
      const layeredWorld = mkWorld([groundRoad, upperSurfaceRoad]);
      const layeredPlan = planRaisedSidewalks(layeredWorld);
      const layeredIndex = createRaisedSidewalkElevationIndex(layeredPlan);
      const groundRoadY = roadSurfaceRenderElevation(groundRoad);
      const upperRoadY = roadSurfaceRenderElevation(upperSurfaceRoad);
      expect(sampleRaisedSidewalkElevation(layeredIndex, 0, 4.75)).toBeCloseTo(
        upperRoadY + SIDEWALK_RISE_METRES,
        3,
      );
      expect(sampleRaisedSidewalkElevation(layeredIndex, 0, 4.75, groundRoadY)).toBeCloseTo(
        groundRoadY + SIDEWALK_RISE_METRES,
        3,
      );
      expect(sampleRaisedSidewalkElevation(layeredIndex, 0, 4.75, upperRoadY)).toBeCloseTo(
        upperRoadY + SIDEWALK_RISE_METRES,
        3,
      );

      const layeredSim = createLifeSimulation(layeredWorld, 37, {
        motorbikeToCarRatio: 1,
        pedestriansPer100m: 14,
      });
      const groundEdgeIds = new Set(
        layeredSim.graph.edges.filter((e) => e.roadId === "elev-ground").map((e) => e.id),
      );
      let groundUnderUpperSamples = 0;
      for (let step = 0; step < 2400; step += 1) {
        layeredSim.update(1 / 30, { tier: "mid", speed: 1, hour: 12 });
        for (const w of layeredSim.agents) {
          if (
            !w.active ||
            w.kind !== "pedestrian" ||
            w.junction !== -1 ||
            !groundEdgeIds.has(w.edge) ||
            w.z <= 0
          ) {
            continue;
          }
          if (Math.abs(w.x) < 15) {
            assert.ok(w.y < 0.5);
            assert.ok(
              Math.abs(w.y - (groundRoadY + SIDEWALK_RISE_METRES)) < 10 ** -3 / 2,
              "Walker height differs from the sampled deck",
            );
            groundUnderUpperSamples += 1;
          }
        }
      }
      expect(groundUnderUpperSamples).toBeGreaterThan(0);
      layeredSim.dispose();
    }, 15_000);

    it("distinguishes coincident sidewalks from touching edges", () => {
      // Coincident 0.4 m sidewalks suppress overlap; touching edges retain layer-aware sampling
      const closeGroundRoad = mkRoad(
        "close-ground",
        [
          [-60, 0],
          [60, 0],
        ],
        { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5], elevationLayer: 0, baseElevation: 0.02 },
      );
      const closeOverlapUpperRoad = mkRoad(
        "close-overlap-upper",
        [
          [-60, 9.5],
          [60, 9.5],
        ],
        {
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          structure: "surface",
          elevationLayer: 1,
          baseElevation: 0.42,
        },
      );
      const closeOverlapPlan = planRaisedSidewalks(
        mkWorld([closeGroundRoad, closeOverlapUpperRoad]),
      );
      expect(
        closeOverlapPlan.runs.filter(
          (r) => r.roadId === "close-ground" && r.side === 1 && r.elevationLayer === 0,
        ),
      ).toHaveLength(1);
      expect(
        closeOverlapPlan.runs.filter(
          (r) => r.roadId === "close-overlap-upper" && r.side === -1 && r.elevationLayer === 1,
        ),
      ).toHaveLength(0);
      const closeUpperRoad = mkRoad(
        "close-upper",
        [
          [-60, 11],
          [60, 11],
        ],
        {
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          structure: "surface",
          elevationLayer: 1,
          baseElevation: 0.42,
        },
      );
      const closeUpperCrossing = mkRoad(
        "close-upper-cross",
        [
          [0, -10],
          [0, 20],
        ],
        {
          carriagewayWidth: 6,
          sidewalkWidths: [0, 0],
          structure: "surface",
          elevationLayer: 1,
          baseElevation: 0.42,
        },
      );
      const closeWorld = mkWorld([closeGroundRoad, closeUpperRoad]);
      const closePlan = planRaisedSidewalks(closeWorld);
      const closeGroundNorth = closePlan.runs.filter(
        (r) => r.roadId === "close-ground" && r.side === 1 && r.elevationLayer === 0,
      );
      const closeUpperSouth = closePlan.runs.filter(
        (r) => r.roadId === "close-upper" && r.side === -1 && r.elevationLayer === 1,
      );
      expect(closeGroundNorth).toHaveLength(1);
      expect(closeUpperSouth).toHaveLength(1);
      expect(closeGroundNorth[0]!.bounds.minX).toBeLessThanOrEqual(-59);
      expect(closeGroundNorth[0]!.bounds.maxX).toBeGreaterThanOrEqual(59);
      expect(closeUpperSouth[0]!.bounds.minX).toBeLessThanOrEqual(-19);
      expect(closeUpperSouth[0]!.bounds.maxX).toBeGreaterThanOrEqual(19);

      const closeIndex = createRaisedSidewalkElevationIndex(closePlan);
      expect(sampleRaisedSidewalkElevation(closeIndex, 0, 5.5)).toBeCloseTo(
        0.42 + SIDEWALK_RISE_METRES,
        3,
      );
      expect(sampleRaisedSidewalkElevation(closeIndex, 0, 5.5, 0.02)).toBeCloseTo(
        0.02 + SIDEWALK_RISE_METRES,
        3,
      );
      expect(sampleRaisedSidewalkElevation(closeIndex, 0, 5.5, undefined, 0)).toBeCloseTo(
        0.02 + SIDEWALK_RISE_METRES,
        3,
      );
      expect(sampleRaisedSidewalkElevation(closeIndex, 0, 5.5, 0.02, 0)).toBeCloseTo(
        0.02 + SIDEWALK_RISE_METRES,
        3,
      );
      expect(sampleRaisedSidewalkElevation(closeIndex, 0, 5.5, 0.42, 1)).toBeCloseTo(
        0.42 + SIDEWALK_RISE_METRES,
        3,
      );

      const closeSurfaceIndex = createRoadSurfaceIndex(
        mkWorld([closeGroundRoad, closeUpperCrossing]),
      );
      expect(sampleRoadSurfaceElevation(closeSurfaceIndex, 0, 0)).toBeCloseTo(0.42, 3);
      expect(sampleRoadSurfaceElevation(closeSurfaceIndex, 0, 0, 0.02)).toBeCloseTo(0.02, 3);
      expect(sampleRoadSurfaceElevation(closeSurfaceIndex, 0, 0, 0.02, 0)).toBeCloseTo(0.02, 3);
      expect(sampleRoadSurfaceElevation(closeSurfaceIndex, 0, 0, 0.42, 1)).toBeCloseTo(0.42, 3);

      const closeSim = createLifeSimulation(closeWorld, 41, {
        motorbikeToCarRatio: 1,
        pedestriansPer100m: 14,
      });
      const closeGroundEdges = new Set(
        closeSim.graph.edges.filter((e) => e.roadId === "close-ground").map((e) => e.id),
      );
      const closeUpperEdges = new Set(
        closeSim.graph.edges.filter((e) => e.roadId === "close-upper").map((e) => e.id),
      );
      let closeGroundSamples = 0;
      let closeUpperSamples = 0;
      for (let step = 0; step < 2400; step += 1) {
        closeSim.update(1 / 30, { tier: "mid", speed: 1, hour: 12 });
        for (const w of closeSim.agents) {
          if (!w.active || w.kind !== "pedestrian" || w.junction !== -1 || Math.abs(w.x) >= 15) {
            continue;
          }
          if (closeGroundEdges.has(w.edge) && w.z > 0) {
            assert.ok(
              Math.abs(w.y - (0.02 + SIDEWALK_RISE_METRES)) < 10 ** -3 / 2,
              "Walker height differs from the sampled deck",
            );
            closeGroundSamples += 1;
          } else if (closeUpperEdges.has(w.edge) && w.z < 11) {
            assert.ok(
              Math.abs(w.y - (0.42 + SIDEWALK_RISE_METRES)) < 10 ** -3 / 2,
              "Walker height differs from the sampled deck",
            );
            closeUpperSamples += 1;
          }
        }
      }
      expect(closeGroundSamples).toBeGreaterThan(0);
      expect(closeUpperSamples).toBeGreaterThan(0);
      closeSim.dispose();
    }, 15_000);

    it("checks clearance below low bridges and above buildings", () => {
      // Low bridge crossing (baseElevation 0.10) clips surface sidewalks against both bridge carriageway and explicit bridge sidewalks; high bridge leaves them unbroken
      const lowBridgeSurfRoad = mkRoad(
        "bridge-clip-surf",
        [
          [-30, 0],
          [30, 0],
        ],
        { carriagewayWidth: 6, sidewalkWidths: [1.5, 1.5], elevationLayer: 0, baseElevation: 0.02 },
      );
      const lowBridgeCross = mkRoad(
        "low-bridge-cross",
        [
          [0, -20],
          [0, 20],
        ],
        {
          carriagewayWidth: 6,
          sidewalkWidths: [1.2, 1.2],
          structure: "bridge",
          elevationLayer: 1,
          baseElevation: 0.1,
        },
      );
      const lowBridgePlan = planRaisedSidewalks(mkWorld([lowBridgeSurfRoad, lowBridgeCross]));
      expect(lowBridgePlan.runs.every((r) => r.roadId === "bridge-clip-surf")).toBe(true);
      for (const side of [1, -1] as const) {
        expect(
          lowBridgePlan.runs.filter((r) => r.roadId === "bridge-clip-surf" && r.side === side)
            .length,
        ).toBeGreaterThanOrEqual(2);
      }
      const bridgeFootprintPolys = [
        [
          [-4.2, -20] as [number, number],
          [-3, -20] as [number, number],
          [-3, 20] as [number, number],
          [-4.2, 20] as [number, number],
          [-4.2, -20] as [number, number],
        ],
        [
          [-3, -20] as [number, number],
          [3, -20] as [number, number],
          [3, 20] as [number, number],
          [-3, 20] as [number, number],
          [-3, -20] as [number, number],
        ],
        [
          [3, -20] as [number, number],
          [4.2, -20] as [number, number],
          [4.2, 20] as [number, number],
          [3, 20] as [number, number],
          [3, -20] as [number, number],
        ],
      ].map((ring) => ({ type: "Polygon" as const, coordinates: [ring] }));
      for (const run of lowBridgePlan.runs) {
        for (let i = 0; i < run.points.length - 1; i += 1) {
          const a = run.points[i]!;
          const b = run.points[i + 1]!;
          const q = {
            type: "Polygon" as const,
            coordinates: [
              [
                [a.inner[0], a.inner[1]],
                [b.inner[0], b.inner[1]],
                [b.outer[0], b.outer[1]],
                [a.outer[0], a.outer[1]],
                [a.inner[0], a.inner[1]],
              ],
            ] as [number, number][][],
          };
          for (const bp of bridgeFootprintPolys) {
            expect(polygonsHaveAreaOverlap(q, bp)).toBe(false);
          }
        }
      }

      const highBridgeCross = {
        ...lowBridgeCross,
        localId: "high-bridge-cross",
        baseElevation: 4.5,
      };
      const highBridgePlan = planRaisedSidewalks(mkWorld([lowBridgeSurfRoad, highBridgeCross]));
      for (const side of [1, -1] as const) {
        const unbrokenRuns = highBridgePlan.runs.filter(
          (r) => r.roadId === "bridge-clip-surf" && r.side === side,
        );
        expect(unbrokenRuns).toHaveLength(1);
        expect(unbrokenRuns[0]!.bounds.minX).toBeLessThanOrEqual(-29);
        expect(unbrokenRuns[0]!.bounds.maxX).toBeGreaterThanOrEqual(29);
      }

      // Elevated surface road keeps sidewalks above a low building below deck, clips against a tall intersecting building, and ground road keeps sidewalks under an elevated part
      const elevSwRoad = mkRoad(
        "elev-sw-vertical-clear",
        [
          [-30, 0],
          [30, 0],
        ],
        {
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          structure: "surface",
          elevationLayer: 1,
          baseElevation: 10,
        },
      );
      const obstacleRect = {
        type: "Polygon" as const,
        coordinates: [
          [
            [-6, 4.2] as [number, number],
            [6, 4.2] as [number, number],
            [6, 8.2] as [number, number],
            [-6, 8.2] as [number, number],
            [-6, 4.2] as [number, number],
          ],
        ],
      };
      const lowBuildingBelow: Building = {
        localId: "low-below-elev-road",
        geometry: obstacleRect,
        footprintKind: "footprint",
        wallHeight: 3,
        roofType: "flat",
        provenance: syntheticProvenance,
      };
      const lowBelowPlan = planRaisedSidewalks(mkWorld([elevSwRoad], [lowBuildingBelow]));
      const lowBelowNorthRuns = lowBelowPlan.runs.filter(
        (r) => r.roadId === "elev-sw-vertical-clear" && r.side === 1,
      );
      expect(lowBelowNorthRuns).toHaveLength(1);
      expect(lowBelowNorthRuns[0]!.bounds.minX).toBeLessThanOrEqual(-29);
      expect(lowBelowNorthRuns[0]!.bounds.maxX).toBeGreaterThanOrEqual(29);

      const tallBuildingBlocking: Building = {
        ...lowBuildingBelow,
        localId: "tall-blocking-elev-road",
        wallHeight: 15,
      };
      const tallBlockPlan = planRaisedSidewalks(mkWorld([elevSwRoad], [tallBuildingBlocking]));
      expect(
        tallBlockPlan.runs.filter((r) => r.roadId === "elev-sw-vertical-clear" && r.side === 1)
          .length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        sampleRaisedSidewalkElevation(
          createRaisedSidewalkElevationIndex(tallBlockPlan),
          0,
          4.75,
          roadSurfaceRenderElevation(elevSwRoad),
          1,
        ),
      ).toBeNull();

      const elevatedOverhangBuilding: Building = {
        localId: "elevated-part-above-ground-sw",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-6, 3.2],
              [6, 3.2],
              [6, 7.2],
              [-6, 7.2],
              [-6, 3.2],
            ],
          ],
        },
        footprintKind: "footprint",
        wallHeight: 10,
        roofType: "flat",
        provenance: syntheticProvenance,
        parts: [
          {
            localId: "overhang-span",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [-6, 3.2],
                  [6, 3.2],
                  [6, 7.2],
                  [-6, 7.2],
                  [-6, 3.2],
                ],
              ],
            },
            baseElevation: 6,
            wallHeight: 4,
            roofType: "flat",
            provenance: syntheticProvenance,
          },
        ],
      };
      const groundUnderOverhangPlan = planRaisedSidewalks(
        mkWorld([lowBridgeSurfRoad], [elevatedOverhangBuilding]),
      );
      const groundUnderOverhangNorth = groundUnderOverhangPlan.runs.filter(
        (r) => r.roadId === "bridge-clip-surf" && r.side === 1,
      );
      expect(groundUnderOverhangNorth).toHaveLength(1);
      expect(groundUnderOverhangNorth[0]!.bounds.minX).toBeLessThanOrEqual(-29);
      expect(groundUnderOverhangNorth[0]!.bounds.maxX).toBeGreaterThanOrEqual(29);
    }, 15_000);

    it("matches approach heights and places bridge walkers on their deck", () => {
      // Same-layer 0.30 m approach landing on a 0.16 m adjacent sidewalk deck must use the sampled deck height rather than floating at 0.302 m
      const lowerSidewalkHost = mkRoad(
        "lower-sw-host",
        [
          [-60, 0],
          [60, 0],
        ],
        { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5], elevationLayer: 0, baseElevation: 0.02 },
      );
      const higherSameLayerApproach = mkRoad(
        "higher-same-layer",
        [
          [-60, 7.0],
          [60, 7.0],
        ],
        {
          roadClass: "alley",
          carriagewayWidth: 2.0,
          sidewalkWidths: [0, 0],
          elevationLayer: 0,
          baseElevation: 0.3,
        },
      );
      const stepDownWorld = mkWorld([lowerSidewalkHost, higherSameLayerApproach]);
      const stepDownSim = createLifeSimulation(stepDownWorld, 43, {
        motorbikeToCarRatio: 0,
        pedestriansPer100m: 16,
      });
      const highApproachEdges = new Set(
        stepDownSim.graph.edges.filter((e) => e.roadId === "higher-same-layer").map((e) => e.id),
      );
      let stepDownSamples = 0;
      for (let step = 0; step < 1200; step += 1) {
        stepDownSim.update(1 / 30, { tier: "mid", speed: 1, hour: 12 });
        for (const w of stepDownSim.agents) {
          if (
            !w.active ||
            w.kind !== "pedestrian" ||
            w.junction !== -1 ||
            !highApproachEdges.has(w.edge) ||
            w.z >= 6.0
          ) {
            continue;
          }
          expect(w.z).toBeGreaterThanOrEqual(4.0);
          expect(w.z).toBeLessThanOrEqual(5.5);
          expect(w.y).toBeCloseTo(0.02 + SIDEWALK_RISE_METRES, 3);
          expect(w.y).toBeLessThan(0.25);
          stepDownSamples += 1;
        }
      }
      expect(stepDownSamples).toBeGreaterThan(0);
      stepDownSim.dispose();

      // Routable bridge with explicit 1 m sidewalks places walkers inside the deck strip at bridge sidewalk elevation
      const walkableBridge = mkRoad(
        "walkable-bridge",
        [
          [-60, 0],
          [60, 0],
        ],
        {
          carriagewayWidth: 8,
          sidewalkWidths: [1.0, 1.0],
          structure: "bridge",
          elevationLayer: 1,
          baseElevation: 4.5,
        },
      );
      const bridgeWalkWorld = mkWorld([walkableBridge]);
      const bridgeWalkSim = createLifeSimulation(bridgeWalkWorld, 53, {
        motorbikeToCarRatio: 5,
        pedestriansPer100m: 16,
      });
      const expectedBridgeRoadY = roadSurfaceRenderElevation(walkableBridge) + 0.004;
      const expectedBridgeSwY = roadSurfaceRenderElevation(walkableBridge) + 0.1 + 0.004;
      let bridgeWalkerSamples = 0;
      let bridgeVehicleSamples = 0;
      for (let step = 0; step < 1200; step += 1) {
        bridgeWalkSim.update(1 / 30, { tier: "mid", speed: 1, hour: 12 });
        for (const w of bridgeWalkSim.agents) {
          if (!w.active || w.junction !== -1 || Math.abs(w.x) >= 35) {
            continue;
          }
          if (w.kind === "pedestrian") {
            expect(Math.abs(w.z)).toBeGreaterThanOrEqual(4.05);
            expect(Math.abs(w.z)).toBeLessThanOrEqual(4.95);
            expect(w.y).toBeCloseTo(expectedBridgeSwY, 3);
            bridgeWalkerSamples += 1;
          } else if (w.kind !== "vendor") {
            expect(Math.abs(w.z)).toBeLessThan(4.0);
            expect(w.y).toBeCloseTo(expectedBridgeRoadY, 3);
            bridgeVehicleSamples += 1;
          }
        }
      }
      expect(bridgeWalkerSamples).toBeGreaterThan(0);
      expect(bridgeVehicleSamples).toBeGreaterThan(0);
      bridgeWalkSim.dispose();
    }, 15_000);

    it("checks narrow slices, hairpins and priority between sidewalk sources", () => {
      // 4h. Exact untrimmed emitted slice validation rejects a 10 mm carriageway intrusion at segment end
      const eastRoad = mkRoad(
        "abut-east",
        [
          [-20, 0],
          [0, 0],
        ],
        { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5] },
      );
      const perpCarrRoad = mkRoad(
        "abut-perp",
        [
          [3.99, -20],
          [3.99, 20],
        ],
        { carriagewayWidth: 8 },
      );
      const abutPlan = planRaisedSidewalks(mkWorld([eastRoad, perpCarrRoad]));
      const perpCarrPoly = {
        type: "Polygon" as const,
        coordinates: [
          [
            [-0.01, -20] as [number, number],
            [7.99, -20] as [number, number],
            [7.99, 20] as [number, number],
            [-0.01, 20] as [number, number],
            [-0.01, -20] as [number, number],
          ],
        ],
      };
      const eastRuns = abutPlan.runs.filter((r) => r.roadId === "abut-east");
      expect(eastRuns.length).toBeGreaterThan(0);
      for (const run of eastRuns) {
        for (let i = 0; i < run.points.length - 1; i += 1) {
          const a = run.points[i]!;
          const b = run.points[i + 1]!;
          const poly = {
            type: "Polygon" as const,
            coordinates: [
              [
                [a.inner[0], a.inner[1]],
                [b.inner[0], b.inner[1]],
                [b.outer[0], b.outer[1]],
                [a.outer[0], a.outer[1]],
                [a.inner[0], a.inner[1]],
              ],
            ] as [number, number][][],
          };
          expect(polygonsHaveAreaOverlap(poly, perpCarrPoly)).toBe(false);
        }
      }

      // 4i. Hairpin polylines reject overlapping inside sidewalks against return carriageway while 90-deg bends stay valid
      const hairpinRoad = mkRoad(
        "hairpin-self-overlap",
        [
          [0, 0],
          [60, 0],
          [0, 2],
        ],
        { roadClass: "secondary", carriagewayWidth: 8 },
      );
      const hairpinPlan = planRaisedSidewalks(mkWorld([hairpinRoad]));
      const hpLeft = offsetPolyline(hairpinRoad.polylineENU, 4);
      const hpRight = offsetPolyline(hairpinRoad.polylineENU, -4);
      const hpCarriagewayPolys = [0, 1].map((idx) => ({
        type: "Polygon" as const,
        coordinates: [
          [hpLeft[idx]!, hpLeft[idx + 1]!, hpRight[idx + 1]!, hpRight[idx]!, hpLeft[idx]!],
        ],
      }));
      const hairpinQuads: Array<{ type: "Polygon"; coordinates: [number, number][][] }> = [];
      for (const run of hairpinPlan.runs) {
        for (let i = 0; i < run.points.length - 1; i += 1) {
          const a = run.points[i]!;
          const b = run.points[i + 1]!;
          const q = {
            type: "Polygon" as const,
            coordinates: [
              [
                [a.inner[0], a.inner[1]],
                [b.inner[0], b.inner[1]],
                [b.outer[0], b.outer[1]],
                [a.outer[0], a.outer[1]],
                [a.inner[0], a.inner[1]],
              ],
            ] as [number, number][][],
          };
          for (const cw of hpCarriagewayPolys) {
            expect(polygonsHaveAreaOverlap(q, cw)).toBe(false);
          }
          hairpinQuads.push(q);
        }
      }
      expect(hairpinQuads.length).toBeGreaterThan(0);
      for (let i = 0; i < hairpinQuads.length; i += 1) {
        for (let j = i + 1; j < hairpinQuads.length; j += 1) {
          expect(polygonsHaveAreaOverlap(hairpinQuads[i]!, hairpinQuads[j]!)).toBe(false);
        }
      }
      const rightAnglePlan = planRaisedSidewalks(
        mkWorld([
          mkRoad(
            "normal-90-bend",
            [
              [0, 0],
              [30, 0],
              [30, 30],
            ],
            { roadClass: "secondary", carriagewayWidth: 8 },
          ),
        ]),
      );
      expect(rightAnglePlan.runs.length).toBeGreaterThanOrEqual(4);

      // 4j. Sourced sidewalks take priority over estimated primary runs across confidence mode
      const sourcedSecondary = mkRoad(
        "sourced-sec",
        [
          [0, -25],
          [0, 25],
        ],
        { roadClass: "secondary", carriagewayWidth: 8, sidewalkWidths: [1.2, 1.2] },
      );
      const estPrimary = mkRoad(
        "est-prim",
        [
          [-25, 0],
          [25, 0],
        ],
        { roadClass: "primary", carriagewayWidth: 10 },
      );
      const estSuppressedPrimary = { ...estPrimary, sidewalkWidths: [0, 0] as [number, number] };
      const baselineSourceRuns = planRaisedSidewalks(
        mkWorld([sourcedSecondary, estSuppressedPrimary]),
      ).runs.filter((r) => r.roadId === "sourced-sec");
      const mixedPriorityPlan = planRaisedSidewalks(mkWorld([estPrimary, sourcedSecondary]));
      expect(mixedPriorityPlan.runs.filter((r) => r.roadId === "sourced-sec")).toEqual(
        baselineSourceRuns,
      );
      const priorityMat = new THREE.MeshStandardMaterial();
      const priorityBundle = buildWorldMeshes(
        mkWorld([estPrimary, sourcedSecondary]),
        () => priorityMat,
      );
      const prioSourceMesh =
        priorityBundle.layers.roads.getObjectByName("raised-sidewalks:source")!;
      const prioEstMesh = priorityBundle.layers.roads.getObjectByName("raised-sidewalks:mesh")!;
      priorityBundle.setConfidenceVisible(true);
      expect(prioSourceMesh.visible).toBe(true);
      expect(prioEstMesh.visible).toBe(false);
      priorityBundle.dispose();
      priorityMat.dispose();
    }, 15_000);

    it("distinguishes bridge and tunnel sidewalks from surface meshes", () => {
      // 5. Explicit sidewalks on explicit & inferred bridges/tunnels remain rendered while surface roads use unified raised mesh
      const omitStructure = (r: RoadSegment): RoadSegment => {
        const copy = { ...r };
        delete copy.structure;
        return copy;
      };
      const bridgeMat = new THREE.MeshStandardMaterial();
      const bridgeWorld = mkWorld([
        mkRoad(
          "surface-explicit",
          [
            [-20, 0],
            [20, 0],
          ],
          { sidewalkWidths: [1.5, 1.5] },
        ),
        mkRoad(
          "bridge-explicit",
          [
            [-20, 20],
            [20, 20],
          ],
          {
            structure: "bridge",
            elevationLayer: 1,
            sidewalkWidths: [1.5, 1.5],
          },
        ),
        omitStructure(
          mkRoad(
            "bridge-inferred",
            [
              [-20, 40],
              [20, 40],
            ],
            {
              elevationLayer: 1,
              sidewalkWidths: [1.5, 1.5],
            },
          ),
        ),
        omitStructure(
          mkRoad(
            "tunnel-inferred",
            [
              [-20, 60],
              [20, 60],
            ],
            {
              elevationLayer: -1,
              sidewalkWidths: [1.0, 1.0],
            },
          ),
        ),
      ]);
      const nonSurfaceCheckPlan = planRaisedSidewalks(bridgeWorld);
      expect(nonSurfaceCheckPlan.runs.every((r) => r.roadId === "surface-explicit")).toBe(true);
      const bridgeBundle = buildWorldMeshes(bridgeWorld, () => bridgeMat);
      expect(
        bridgeBundle.layers.roads.getObjectByName("road:surface-explicit")!.children,
      ).toHaveLength(1);
      expect(
        bridgeBundle.layers.roads.getObjectByName("road:bridge-explicit")!.children,
      ).toHaveLength(3);
      expect(
        bridgeBundle.layers.roads.getObjectByName("road:bridge-inferred")!.children,
      ).toHaveLength(3);
      expect(
        bridgeBundle.layers.roads.getObjectByName("road:tunnel-inferred")!.children,
      ).toHaveLength(3);
      bridgeBundle.dispose();
      bridgeMat.dispose();
    }, 15_000);

    it("joins split roads, resolves parallel sidewalks and samples tight bends", () => {
      // 6. Collinear split roads meet flush with zero gap and no false ramp at the straight seam
      const splitWorld = mkWorld([
        mkRoad(
          "split-west",
          [
            [-20, 0],
            [0, 0],
          ],
          { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5] },
        ),
        mkRoad(
          "split-east",
          [
            [0, 0],
            [20, 0],
          ],
          { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5] },
        ),
      ]);
      const splitPlan = planRaisedSidewalks(splitWorld);
      expect(splitPlan.runs).toHaveLength(4);
      for (const side of [1, -1] as const) {
        const wRun = splitPlan.runs.find((r) => r.roadId === "split-west" && r.side === side)!;
        const eRun = splitPlan.runs.find((r) => r.roadId === "split-east" && r.side === side)!;
        expect(wRun).toBeDefined();
        expect(eRun).toBeDefined();
        expect(wRun.points.at(-1)!.inner[0]).toBe(0);
        expect(eRun.points[0]!.inner[0]).toBe(0);
        expect(wRun.endRampMetres).toBe(0);
        expect(eRun.startRampMetres).toBe(0);
      }

      const visibleCapXs = (mesh: THREE.Mesh) => {
        const positions = mesh.geometry.getAttribute("position");
        const end = Math.min(positions.count, mesh.geometry.drawRange.count);
        const xs = new Set<number>();
        for (let i = 0; i < end; i += 3) {
          const x = positions.getX(i);
          if (x === positions.getX(i + 1) && x === positions.getX(i + 2)) xs.add(x);
        }
        return xs;
      };
      const splitMaterial = new THREE.MeshStandardMaterial();
      for (const mixed of [false, true]) {
        const [west, east] = splitWorld.roads;
        const splitBundle = buildWorldMeshes(
          mixed
            ? mkWorld([
                west!,
                {
                  ...east!,
                  attributes: { sidewalkWidths: { source: "osm", quality: "inferred" } },
                },
              ])
            : splitWorld,
          () => splitMaterial,
        );
        try {
          const source = splitBundle.layers.roads.getObjectByName(
            "raised-sidewalks:source",
          ) as THREE.Mesh;
          const westProxy = splitBundle.layers.roads.getObjectByName(
            "raised-sidewalk-pick:split-west",
          ) as THREE.Mesh;
          const eastMesh = splitBundle.layers.roads.getObjectByName(
            mixed ? "raised-sidewalks:mesh" : "raised-sidewalk-pick:split-east",
          ) as THREE.Mesh;
          for (const confidence of [false, true, false]) {
            splitBundle.setConfidenceVisible(confidence);
            for (const mesh of [source, westProxy]) {
              const xs = visibleCapXs(mesh);
              expect(xs.has(-20)).toBe(true);
              expect(xs.has(0)).toBe(mixed && confidence);
            }
            expect(visibleCapXs(eastMesh)).toEqual(new Set([20]));
          }
        } finally {
          splitBundle.dispose();
        }
      }
      splitMaterial.dispose();

      // 7. Parallel roads retain sourced sidewalks that fit when the opposing road declares [0, 0]
      const parallelPlan = planRaisedSidewalks(
        mkWorld([
          mkRoad(
            "parallel-sourced",
            [
              [-20, 0],
              [20, 0],
            ],
            { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5] },
          ),
          mkRoad(
            "parallel-bare",
            [
              [-20, 10.5],
              [20, 10.5],
            ],
            { carriagewayWidth: 8, sidewalkWidths: [0, 0] },
          ),
        ]),
      );
      const medianSideRun = parallelPlan.runs.find(
        (r) => r.roadId === "parallel-sourced" && r.points[0]!.outer[1] > 5,
      );
      expect(medianSideRun).toBeDefined();
      expect(medianSideRun!.width).toBe(1.5);

      // 8. When two parallel roads both declare 1.5 m surveyed sidewalks across a 2.5 m gap, priority order keeps one instead of deleting both
      const bothSurveyedPlan = planRaisedSidewalks(
        mkWorld([
          mkRoad(
            "parallel-a",
            [
              [-20, 0],
              [20, 0],
            ],
            { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5] },
          ),
          mkRoad(
            "parallel-b",
            [
              [-20, 10.5],
              [20, 10.5],
            ],
            { carriagewayWidth: 8, sidewalkWidths: [1.5, 1.5] },
          ),
        ]),
      );
      const higherMedianRun = bothSurveyedPlan.runs.find(
        (r) => r.roadId === "parallel-a" && r.points[0]!.outer[1] > 5,
      );
      const lowerMedianRun = bothSurveyedPlan.runs.find(
        (r) => r.roadId === "parallel-b" && r.points[0]!.outer[1] < 5.5,
      );
      expect(higherMedianRun).toBeDefined();
      expect(higherMedianRun!.width).toBe(1.5);
      expect(lowerMedianRun).toBeUndefined();
      expect(bothSurveyedPlan.runs).toHaveLength(3);

      // 9. Folded/bow-tie quads from tight U-bends split into valid simple triangles for surface indexing and meshes
      const tightBendRoad = mkRoad(
        "tight-u-bend",
        [
          [0, -10],
          [0, 0],
          [1, 0],
          [1, -10],
        ],
        { roadClass: "residential", carriagewayWidth: 8 },
      );
      const tbLeft = offsetPolyline(tightBendRoad.polylineENU, 4);
      const tbRight = offsetPolyline(tightBendRoad.polylineENU, -4);
      const splitPolys = ribbonQuadToSimplePolygons(
        tbLeft[1]!,
        tbLeft[2]!,
        tbRight[2]!,
        tbRight[1]!,
      );
      expect(splitPolys).toHaveLength(2);
      for (const tri of splitPolys) {
        expect(isSimpleRing(tri.coordinates[0]!)).toBe(true);
      }
      expect(surfaceArea(splitPolys[0]!) + surfaceArea(splitPolys[1]!)).toBeCloseTo(32.5, 5);
      expect(polygonsHaveAreaOverlap(splitPolys[0]!, splitPolys[1]!)).toBe(false);
      expect(splitPolys.some((p) => pointInPolygon([4.5, 0], p))).toBe(false);

      const tbWorld = mkWorld([tightBendRoad]);
      const tbSurfaceIndex = createRoadSurfaceIndex(tbWorld);
      expect(sampleRoadSurfaceElevation(tbSurfaceIndex, 0.5, 2, 0.02, 0, true)).toBeCloseTo(
        0.02,
        5,
      );
      expect(sampleRoadSurfaceElevation(tbSurfaceIndex, 0.5, -2.5, 0.02, 0, true)).toBeCloseTo(
        0.02,
        5,
      );
      expect(sampleRoadCarriagewayAxes(tbSurfaceIndex, 0.5, 2, 0.02, 0) & 2).toBe(2);
      expect(sampleRoadCarriagewayAxes(tbSurfaceIndex, 0.5, -2.5, 0.02, 0) & 2).toBe(2);
      expect(sampleRoadSurfaceElevation(tbSurfaceIndex, 5.5, 0, 0.02, 0, true)).toBeNull();
      expect(sampleRoadCarriagewayAxes(tbSurfaceIndex, 5.5, 0, 0.02, 0)).toBe(0);
    }, 15_000);
  });

  it("triangulates simple concave road quads inside the polygon so mesh rendering and raycasts match the surface index", () => {
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    const factory = (color: string, roughness = 0.82, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let mat = materials.get(key);
      if (!mat) {
        mat = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        materials.set(key, mat);
      }
      return mat;
    };
    const mkConcaveRoad = (id: string, pts: [number, number][]): RoadSegment => ({
      localId: id,
      polylineENU: pts,
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 2,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    });

    // Review fixture: segment 1 produces a simple concave quad whose 0-2 diagonal lies outside the quad.
    const reviewPts: [number, number][] = [
      [9.801, -1.987],
      [0, 0],
      [3, 0],
      [-6.95, 0.998],
    ];
    const rLeft = offsetPolyline(reviewPts, 1);
    const rRight = offsetPolyline(reviewPts, -1);
    const reviewSeg1 = ribbonQuadToTriangulatedPolygons(
      rLeft[1]!,
      rLeft[2]!,
      rRight[2]!,
      rRight[1]!,
    );
    expect(reviewSeg1).toHaveLength(1);
    const reviewRing = reviewSeg1[0]!.polygon.coordinates[0]!;
    const reviewMid02: [number, number] = [
      (reviewRing[0]![0] + reviewRing[2]![0]) / 2,
      (reviewRing[0]![1] + reviewRing[2]![1]) / 2,
    ];
    expect(pointInPolygon(reviewMid02, reviewSeg1[0]!.polygon)).toBe(false);
    expect(reviewSeg1[0]!.triangles).toHaveLength(2);
    for (const [a, b, c] of reviewSeg1[0]!.triangles) {
      expect(
        pointInPolygon(
          [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3],
          reviewSeg1[0]!.polygon,
        ),
      ).toBe(true);
    }

    // Disjoint-arm variant where exterior diagonal 0-2 of segment 1 sits completely outside all segments.
    const concaveRoad = mkConcaveRoad("concave-bend", [
      [9.801, -1.987],
      [0, 0],
      [3, 0],
      [2.5, 0.05],
    ]);
    const cLeft = offsetPolyline(concaveRoad.polylineENU, 1);
    const cRight = offsetPolyline(concaveRoad.polylineENU, -1);
    const seg1 = ribbonQuadToTriangulatedPolygons(cLeft[1]!, cLeft[2]!, cRight[2]!, cRight[1]!);
    expect(seg1).toHaveLength(1);
    const cQuad = seg1[0]!.polygon;
    const cTris = seg1[0]!.triangles;
    expect(cTris).toHaveLength(2);
    const triAreaSum = cTris.reduce(
      (sum, [a, b, c]) =>
        sum + Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * 0.5,
      0,
    );
    expect(triAreaSum).toBeCloseTo(surfaceArea(cQuad), 5);
    const cRing = cQuad.coordinates[0]!;
    const mid02: [number, number] = [
      (cRing[0]![0] + cRing[2]![0]) / 2,
      (cRing[0]![1] + cRing[2]![1]) / 2,
    ];
    expect(pointInPolygon(mid02, cQuad)).toBe(false);

    const concaveWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [concaveRoad],
      buildings: [],
      lots: [],
    };
    const cSurfaceIndex = createRoadSurfaceIndex(concaveWorld);
    expect(sampleRoadSurfaceElevation(cSurfaceIndex, mid02[0], mid02[1], 0.02, 0, true)).toBeNull();
    expect(sampleRoadCarriagewayAxes(cSurfaceIndex, mid02[0], mid02[1], 0.02, 0)).toBe(0);

    const concaveBundle = buildWorldMeshes(concaveWorld, factory);
    concaveBundle.group.updateMatrixWorld(true);
    const ray = new THREE.Raycaster();
    ray.set(new THREE.Vector3(mid02[0], 10, mid02[1]), new THREE.Vector3(0, -1, 0));
    expect(ray.intersectObject(concaveBundle.layers.roads, true)).toHaveLength(0);
    for (const [a, b, c] of cTris) {
      const cx = (a[0] + b[0] + c[0]) / 3;
      const cz = (a[1] + b[1] + c[1]) / 3;
      expect(pointInPolygon([cx, cz], cQuad)).toBe(true);
      ray.set(new THREE.Vector3(cx, 10, cz), new THREE.Vector3(0, -1, 0));
      expect(ray.intersectObject(concaveBundle.layers.roads, true).length).toBeGreaterThanOrEqual(
        1,
      );
    }
    concaveBundle.dispose();
    materials.forEach((m) => m.dispose());
  });

  it("rejects raised sidewalk slices whose folded miter overlaps their own carriageway", () => {
    const tightFoldRoad: RoadSegment = {
      localId: "tight-hairpin-sw",
      polylineENU: [
        [0, 0],
        [30, 0],
        [29, 0.05],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const foldWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [tightFoldRoad],
      buildings: [],
      lots: [],
    };
    const foldPlan = planRaisedSidewalks(foldWorld);
    expect(foldPlan.runs.length).toBeGreaterThan(0);

    const fLeft = offsetPolyline(tightFoldRoad.polylineENU, 4);
    const fRight = offsetPolyline(tightFoldRoad.polylineENU, -4);
    const carrPolys = [0, 1].flatMap((seg) =>
      ribbonQuadToSimplePolygons(fLeft[seg]!, fLeft[seg + 1]!, fRight[seg + 1]!, fRight[seg]!),
    );
    const triArea2 = (
      p0: readonly [number, number],
      p1: readonly [number, number],
      p2: readonly [number, number],
    ) => Math.abs((p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]));

    for (const run of foldPlan.runs) {
      for (let i = 0; i < run.points.length - 1; i += 1) {
        const a = run.points[i]!;
        const b = run.points[i + 1]!;
        const slicePoly = {
          type: "Polygon" as const,
          coordinates: [
            [
              [a.inner[0], a.inner[1]],
              [b.inner[0], b.inner[1]],
              [b.outer[0], b.outer[1]],
              [a.outer[0], a.outer[1]],
              [a.inner[0], a.inner[1]],
            ],
          ] as [number, number][][],
        };
        const topTris = [
          [a.inner, b.inner, b.curb] as const,
          [a.inner, b.curb, a.curb] as const,
          [a.curb, b.curb, b.outer] as const,
          [a.curb, b.outer, a.outer] as const,
        ]
          .filter(([p0, p1, p2]) => triArea2(p0, p1, p2) > 1e-6)
          .map(([p0, p1, p2]) => ({
            type: "Polygon" as const,
            coordinates: [
              [
                [p0[0], p0[1]],
                [p1[0], p1[1]],
                [p2[0], p2[1]],
                [p0[0], p0[1]],
              ],
            ] as [number, number][][],
          }));
        for (const carrPoly of carrPolys) {
          expect(polygonsHaveAreaOverlap(slicePoly, carrPoly)).toBe(false);
          for (const triPoly of topTris) {
            expect(polygonsHaveAreaOverlap(triPoly, carrPoly)).toBe(false);
          }
        }
      }
    }
  });

  describe("support changes within the ground band", () => {
    const lowerY = -0.02;
    const crossing = (rise: number): WorldData => {
      const approach: RoadSegment = {
        localId: "a",
        polylineENU: [
          [-42, 0],
          [0, 0],
        ],
        connectorIds: [],
        roadClass: "secondary",
        carriagewayWidth: 8,
        sidewalkWidths: [0, 0],
        elevationLayer: 0,
        structure: "surface",
        direction: "both",
        baseElevation: lowerY,
        provenance: { source: "synthetic", quality: "synthetic" },
      };
      const upper: RoadSegment = {
        ...approach,
        localId: "c",
        polylineENU: [
          [0, -30],
          [0, 30],
        ],
        roadClass: "primary",
        carriagewayWidth: 12,
        baseElevation: lowerY + rise,
      };
      return {
        manifest: SYNTHETIC_NEIGHBORHOOD.manifest,
        roads: [
          approach,
          {
            ...approach,
            localId: "b",
            polylineENU: [
              [0, 0],
              [42, 0],
            ],
            sidewalkWidths: [1.8, 1.8],
            baseElevation: lowerY + rise,
          },
          upper,
          { ...upper, localId: "d", roadClass: "secondary", baseElevation: lowerY },
        ],
        buildings: [],
        lots: [],
      };
    };
    const cases = [
      { rise: 0.16, supported: true },
      { rise: 0.17, supported: true },
      { rise: 0.2, supported: false },
    ];

    it.each(cases)("checks both limits of a $rise m support switch", ({ rise, supported }) => {
      const rs = createRoadSurfaceIndex(crossing(rise));
      const heightAt = (t: number) =>
        sampleWalkerSupportSurface(null, rs, 0, 5.25, lowerY + rise * t, 0)?.agentY;
      expect(heightAt(0.49)).toBeCloseTo(-0.016, 8);
      expect(heightAt(0.51)).toBeCloseTo(rise - 0.016, 8);
      for (const dir of [1, -1]) {
        const a = { x: -dir, z: dir * 5.25, tx: dir, tz: 0 };
        const b = { ...a, x: dir };
        expect(
          isInterpolatedFootprintSupported(
            null,
            rs,
            a,
            b,
            0.24,
            0.28,
            (t) => ({ y: lowerY + rise * (dir > 0 ? t : 1 - t), layer: 0 }),
            true,
            true,
          ),
        ).toBe(supported);
      }
    });

    it.each(cases)(
      "routes both directions across a $rise m support switch",
      ({ rise, supported }) => {
        const scene = crossing(rise);
        const graph = buildLifeGraph(scene);
        const network = buildRoutingNetwork(graph, () => true, null, scene);
        const walkers = network.forKind("pedestrian");
        expect(Array.from(walkers.suitableDir.slice(0, 4))).toEqual([1, 1, 1, 1]);
        for (const [from, to] of [
          [0, 2],
          [3, 1],
        ] as const) {
          const links = walkers.transitions[from]!.filter((link) => link.toDId === to);
          expect(links).toHaveLength(supported ? 1 : 0);
        }
      },
    );
  });

  it("rejects elevated walker connectors that leave deck support at uncovered bridge corners", () => {
    const mkBridgeArm = (id: string, points: [number, number][]): RoadSegment => ({
      localId: id,
      polylineENU: points,
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 1,
      structure: "bridge",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    });
    const bridgeWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [
        mkBridgeArm("br-west", [
          [-60, 0],
          [0, 0],
        ]),
        mkBridgeArm("br-north", [
          [0, 0],
          [0, -60],
        ]),
      ],
      buildings: [],
      lots: [],
    };
    const graph = buildLifeGraph(bridgeWorld);
    const routing = buildRoutingNetwork(graph, () => true, null, bridgeWorld);
    const roadSurfaceIdx = createRoadSurfaceIndex(bridgeWorld);
    const raisedIdx = getCachedRaisedSidewalkElevationIndex(bridgeWorld);
    const pedRouting = routing.forKind("pedestrian");
    const westEdge = graph.edges.find((e) => e.roadId === "br-west")!;
    const northEdge = graph.edges.find((e) => e.roadId === "br-north")!;
    const outerMidairLaneId = westEdge.id * 2;
    const innerSupportedLaneId = northEdge.id * 2 + 1;

    expect(pedRouting.transitions[outerMidairLaneId]).toHaveLength(0);
    expect(pedRouting.transitions[innerSupportedLaneId]).toHaveLength(1);

    const pose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    const roadById = new Map(bridgeWorld.roads.map((r) => [r.localId, r]));
    for (const lane of pedRouting.lanes) {
      const road = roadById.get(graph.edges[lane.edgeId]!.roadId)!;
      const renderY = roadSurfaceRenderElevation(road);
      for (const link of pedRouting.transitions[lane.dId]!) {
        const conn = routing.connectors[link.connectorId]!;
        const steps = Math.max(1, Math.ceil(conn.length / 0.25));
        for (let i = 0; i <= steps; i += 1) {
          samplePieceChain(conn.pieces, (conn.length * i) / steps, pose);
          const swY = sampleRaisedSidewalkElevation(
            raisedIdx,
            pose.x,
            pose.z,
            renderY,
            road.elevationLayer,
          );
          const deckY = sampleRoadSurfaceElevation(
            roadSurfaceIdx,
            pose.x,
            pose.z,
            renderY,
            road.elevationLayer,
          );
          expect(swY !== null || deckY !== null).toBe(true);
        }
      }
    }
  });

  it("clips ground raised sidewalks against conflicting inferred bridge junction hulls while allowing clearances above headroom", () => {
    const mkInferredBridgeArm = (
      id: string,
      points: [number, number][],
      baseElevation: number,
    ): RoadSegment => ({
      localId: id,
      polylineENU: points,
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      elevationLayer: 1,
      baseElevation,
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    });
    const surfaceRoad: RoadSegment = {
      localId: "ground-cross-road",
      polylineENU: [
        [-15, -5.5],
        [15, -5.5],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 6,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    };

    const lowBridgeArms = (baseElevation: number) => [
      mkInferredBridgeArm(
        "br-west",
        [
          [-30, 0],
          [0, 0],
        ],
        baseElevation,
      ),
      mkInferredBridgeArm(
        "br-south",
        [
          [0, 0],
          [0, 30],
        ],
        baseElevation,
      ),
    ];
    const armStripPolygons = (roads: readonly RoadSegment[]) =>
      roads.flatMap((r) => {
        const half = (r.carriagewayWidth ?? 0) * 0.5;
        const left = offsetPolyline(r.polylineENU, half);
        const right = offsetPolyline(r.polylineENU, -half);
        return ribbonQuadToSimplePolygons(left[0]!, left[1]!, right[1]!, right[0]!);
      });
    const runSlicePolygons = (run: ReturnType<typeof planRaisedSidewalks>["runs"][number]) =>
      Array.from({ length: Math.max(0, run.points.length - 1) }, (_, i) => {
        const a = run.points[i]!;
        const b = run.points[i + 1]!;
        return {
          type: "Polygon" as const,
          coordinates: [
            [
              [a.inner[0], a.inner[1]],
              [b.inner[0], b.inner[1]],
              [b.outer[0], b.outer[1]],
              [a.outer[0], a.outer[1]],
              [a.inner[0], a.inner[1]],
            ],
          ] as [number, number][][],
        };
      });

    const bridgeHulls = computeRoadJunctionHulls(lowBridgeArms(0.1));
    expect(bridgeHulls).toHaveLength(1);
    const neHull = bridgeHulls[0]!;
    expect(pointInPolygon([1.5, -1.5], neHull.polygon)).toBe(true);

    // Decks at 0.10 m and 1.0 m (~0.84 m above walking surface < 2.2 m headroom) must clip lower sidewalks.
    for (const conflictElev of [0.1, 1.0]) {
      const arms = lowBridgeArms(conflictElev);
      const conflictWorld: WorldData = {
        manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
        roads: [...arms, surfaceRoad],
        buildings: [],
        lots: [],
      };
      const conflictPlan = planRaisedSidewalks(conflictWorld);
      expect(conflictPlan.runs.length).toBeGreaterThan(0);
      const armPolys = armStripPolygons(arms);
      for (const run of conflictPlan.runs) {
        expect(run.startRampMetres).toBe(0);
        expect(run.endRampMetres).toBe(0);
        for (const pt of run.points) {
          expect(pt.topY).toBeCloseTo(run.roadRenderY + SIDEWALK_RISE_METRES, 3);
        }
        for (const slicePoly of runSlicePolygons(run)) {
          expect(polygonsHaveAreaOverlap(slicePoly, neHull.polygon)).toBe(false);
          for (const armPoly of armPolys) {
            expect(polygonsHaveAreaOverlap(slicePoly, armPoly)).toBe(false);
          }
        }
      }
    }

    // Decks at 3.0 m (> 2.2 m headroom above walking surface) and 6.0 m leave lower sidewalks continuous.
    for (const clearElev of [3.0, 6.0]) {
      const clearWorld: WorldData = {
        manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
        roads: [...lowBridgeArms(clearElev), surfaceRoad],
        buildings: [],
        lots: [],
      };
      const clearPlan = planRaisedSidewalks(clearWorld);
      const hasUnderpassOverlap = clearPlan.runs.some((run) =>
        runSlicePolygons(run).some((slicePoly) =>
          polygonsHaveAreaOverlap(slicePoly, neHull.polygon),
        ),
      );
      expect(hasUnderpassOverlap).toBe(true);
    }

    // Elevated parent (baseElevation 15) with explicit ground-level part (baseElevation 0) clips ground sidewalk.
    const groundWingPolygon = {
      type: "Polygon" as const,
      coordinates: [
        [
          [-3, -2] as [number, number],
          [3, -2] as [number, number],
          [3, -0.5] as [number, number],
          [-3, -0.5] as [number, number],
          [-3, -2] as [number, number],
        ],
      ],
    };
    const elevatedParentGroundPart: Building = {
      localId: "elevated-parent-ground-part",
      geometry: groundWingPolygon,
      footprintKind: "footprint",
      baseElevation: 15,
      wallHeight: 5,
      roofType: "flat",
      provenance: { source: "synthetic", quality: "synthetic" },
      parts: [
        {
          localId: "ground-wing",
          geometry: groundWingPolygon,
          baseElevation: 0,
          wallHeight: 4,
          roofType: "flat",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
      ],
    };
    const baselinePlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [surfaceRoad],
      buildings: [],
      lots: [],
    });
    const planCoversPoint = (
      plan: ReturnType<typeof planRaisedSidewalks>,
      point: [number, number],
    ) =>
      plan.runs.some((run) =>
        runSlicePolygons(run).some((slicePoly) => pointInPolygon(point, slicePoly)),
      );
    expect(planCoversPoint(baselinePlan, [0, -1.75])).toBe(true);
    expect(planCoversPoint(baselinePlan, [-10, -1.75])).toBe(true);

    const clippedByPartPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [surfaceRoad],
      buildings: [elevatedParentGroundPart],
      lots: [],
    });
    expect(clippedByPartPlan.runs.length).toBeGreaterThan(0);
    expect(planCoversPoint(clippedByPartPlan, [-10, -1.75])).toBe(true);
    expect(planCoversPoint(clippedByPartPlan, [0, -1.75])).toBe(false);
    for (const run of clippedByPartPlan.runs) {
      for (const slicePoly of runSlicePolygons(run)) {
        expect(polygonsHaveAreaOverlap(slicePoly, groundWingPolygon)).toBe(false);
      }
    }
  });

  it("rejects elevated walker lanes across sub-step sidewalk gaps and keeps walkers on real deck support", () => {
    for (const testBaseElevation of [4.5, 0.42]) {
      const elevRoad: RoadSegment = {
        localId: `elev-gapped-road-${testBaseElevation}`,
        polylineENU: [
          [-20, 0],
          [20, 0],
        ],
        connectorIds: [],
        roadClass: "secondary",
        carriagewayWidth: 8,
        sidewalkWidths: [1.5, 1.5],
        elevationLayer: 0,
        baseElevation: testBaseElevation,
        structure: "surface",
        direction: "both",
        surface: "asphalt",
        provenance: { source: "synthetic", quality: "synthetic" },
      };
      const narrowClipper: Building = {
        localId: `narrow-sidewalk-clipper-${testBaseElevation}`,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [5.88, 5.2],
              [6.12, 5.2],
              [6.12, 6.5],
              [5.88, 6.5],
              [5.88, 5.2],
            ],
          ],
        },
        footprintKind: "footprint",
        baseElevation: testBaseElevation,
        wallHeight: 3,
        roofType: "flat",
        provenance: { source: "synthetic", quality: "synthetic" },
      };
      const gappedWorld: WorldData = {
        manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
        roads: [elevRoad],
        buildings: [narrowClipper],
        lots: [],
      };
      const swPlan = planRaisedSidewalks(gappedWorld);
      const plusZRuns = swPlan.runs
        .filter((r) => r.points[0]!.inner[1] > 0)
        .sort((a, b) => a.points[0]!.inner[0] - b.points[0]!.inner[0]);
      expect(plusZRuns).toHaveLength(2);
      const leftMaxX = plusZRuns[0]!.points.at(-1)!.inner[0];
      const rightMinX = plusZRuns[1]!.points[0]!.inner[0];
      const gapMetres = rightMinX - leftMaxX;
      expect(gapMetres).toBeGreaterThan(0.15);
      expect(gapMetres).toBeLessThan(0.5);

      const swIdx = createRaisedSidewalkElevationIndex(swPlan);
      const rsIdx = createRoadSurfaceIndex(gappedWorld);
      const roadY = roadSurfaceRenderElevation(elevRoad);
      expect(sampleRaisedSidewalkElevation(swIdx, leftMaxX - 0.1, 4.75, roadY, 0)).not.toBeNull();
      expect(sampleRaisedSidewalkElevation(swIdx, rightMinX + 0.1, 4.75, roadY, 0)).not.toBeNull();
      expect(
        isElevatedSegmentContinuouslySupported(
          swIdx,
          rsIdx,
          [leftMaxX - 0.1, 4.75],
          [rightMinX + 0.1, 4.75],
          roadY,
          0,
          false,
        ),
      ).toBe(false);
      expect(
        isElevatedSegmentContinuouslySupported(
          swIdx,
          rsIdx,
          [leftMaxX - 0.1, -4.75],
          [rightMinX + 0.1, -4.75],
          roadY,
          0,
          false,
        ),
      ).toBe(true);

      const graph = buildLifeGraph(gappedWorld);
      const routing = buildRoutingNetwork(graph, () => true, null, gappedWorld);
      const pedRouting = routing.forKind("pedestrian");
      const safeDirs = [pedRouting.suitableDir[0], pedRouting.suitableDir[1]].filter(Boolean);
      expect(safeDirs).toHaveLength(1);

      const sim = createLifeSimulation(gappedWorld, 7, {
        pedestriansPer100m: 12,
        motorbikeToCarRatio: 0,
      });
      let observedActiveWalkers = 0;
      for (let i = 0; i < 120; i += 1) {
        sim.update(1 / 60, { tier: "high", density: 1, hour: 12, speed: 1 });
        for (const agent of sim.agents) {
          if (!agent.active || agent.kind !== "pedestrian") continue;
          observedActiveWalkers += 1;
          expect(agent.y).toBeGreaterThan(testBaseElevation - 0.1);
          const onSw = sampleRaisedSidewalkElevation(swIdx, agent.x, agent.z, roadY, 0);
          const onDeck = sampleRoadSurfaceElevation(rsIdx, agent.x, agent.z, roadY, 0);
          expect(onSw !== null || onDeck !== null).toBe(true);
        }
      }
      expect(observedActiveWalkers).toBeGreaterThan(0);
      sim.dispose();
    }
  });

  it("enforces order-independent sidewalk-vs-sidewalk vertical clearance and flush crossing ramp toes", () => {
    const runPolygons = (run: ReturnType<typeof planRaisedSidewalks>["runs"][number]) =>
      Array.from({ length: Math.max(0, run.points.length - 1) }, (_, i) => {
        const a = run.points[i]!;
        const b = run.points[i + 1]!;
        return {
          type: "Polygon" as const,
          coordinates: [
            [
              [a.inner[0], a.inner[1]],
              [b.inner[0], b.inner[1]],
              [b.outer[0], b.outer[1]],
              [a.outer[0], a.outer[1]],
              [a.inner[0], a.inner[1]],
            ],
          ] as [number, number][][],
        };
      });

    // Two parallel 8 m roads 9.5 m apart with [1.5, 1.5] facing sidewalks at baseElevation 0.02 (layer 0) and 0.10 (layer 1).
    for (const lowFirst of [true, false]) {
      const roadLow: RoadSegment = {
        localId: lowFirst ? "parallel-a" : "parallel-b",
        polylineENU: [
          [-20, 0],
          [20, 0],
        ],
        connectorIds: [],
        roadClass: lowFirst ? "primary" : "residential",
        carriagewayWidth: 8,
        sidewalkWidths: [1.5, 1.5],
        elevationLayer: 0,
        baseElevation: 0.02,
        structure: "surface",
        direction: "both",
        surface: "asphalt",
        provenance: { source: "synthetic", quality: "synthetic" },
      };
      const roadHigh: RoadSegment = {
        localId: lowFirst ? "parallel-b" : "parallel-a",
        polylineENU: [
          [-20, 9.5],
          [20, 9.5],
        ],
        connectorIds: [],
        roadClass: lowFirst ? "residential" : "primary",
        carriagewayWidth: 8,
        sidewalkWidths: [1.5, 1.5],
        elevationLayer: 1,
        baseElevation: 0.1,
        structure: "surface",
        direction: "both",
        surface: "asphalt",
        provenance: { source: "synthetic", quality: "synthetic" },
      };
      const parallelPlan = planRaisedSidewalks({
        manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
        roads: [roadLow, roadHigh],
        buildings: [],
        lots: [],
      });
      const lowRuns = parallelPlan.runs.filter((r) => r.roadId === roadLow.localId);
      const highRuns = parallelPlan.runs.filter((r) => r.roadId === roadHigh.localId);
      for (const rLow of lowRuns) {
        for (const pLow of runPolygons(rLow)) {
          for (const rHigh of highRuns) {
            for (const pHigh of runPolygons(rHigh)) {
              expect(polygonsHaveAreaOverlap(pLow, pHigh)).toBe(false);
            }
          }
        }
      }
      const winnerFacingRuns = parallelPlan.runs.filter(
        (r) =>
          (lowFirst && r.roadId === roadLow.localId && r.side === 1) ||
          (!lowFirst && r.roadId === roadHigh.localId && r.side === -1),
      );
      expect(winnerFacingRuns).toHaveLength(1);
    }

    // Same-layer crossing between 0.02 m and 0.30 m roads: each ramp toe meets the blocking road elevation cleanly.
    const crossLow: RoadSegment = {
      localId: "cross-low",
      polylineENU: [
        [-20, 0],
        [20, 0],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      baseElevation: 0.02,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const crossHigh: RoadSegment = {
      localId: "cross-high",
      polylineENU: [
        [0, -20],
        [0, 20],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      baseElevation: 0.3,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const crossPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [crossLow, crossHigh],
      buildings: [],
      lots: [],
    });
    const lowApproachRun = crossPlan.runs.find(
      (r) => r.roadId === "cross-low" && r.side === 1 && r.points[0]!.inner[0] < 0,
    )!;
    const highApproachRun = crossPlan.runs.find(
      (r) => r.roadId === "cross-high" && r.side === 1 && r.points[0]!.inner[1] < 0,
    )!;
    expect(lowApproachRun.endRampMetres).toBeGreaterThan(0);
    expect(lowApproachRun.points.at(-1)!.topY).toBeCloseTo(0.44, 3);
    expect(highApproachRun.endRampMetres).toBeGreaterThan(0);
    expect(highApproachRun.points.at(-1)!.topY).toBeCloseTo(0.022, 3);
    expect(highApproachRun.substrateY).toBeLessThan(highApproachRun.points.at(-1)!.topY);

    const crossHighNoSw: RoadSegment = { ...crossHigh, sidewalkWidths: [0, 0] };
    const crossNoSwPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [crossLow, crossHighNoSw],
      buildings: [],
      lots: [],
    });
    const lowApproachToRoadRun = crossNoSwPlan.runs.find(
      (r) => r.roadId === "cross-low" && r.side === 1 && r.points[0]!.inner[0] < 0,
    )!;
    expect(lowApproachToRoadRun.endRampMetres).toBeGreaterThan(0);
    expect(lowApproachToRoadRun.points.at(-1)!.topY).toBeCloseTo(0.302, 3);

    // Same-height perpendicular sidewalk join stays flush at 0.16 m across the shared edge with no downward dip.
    const joinTrunk: RoadSegment = {
      ...crossHigh,
      localId: "join-trunk",
      baseElevation: 0.02,
      polylineENU: [
        [-20, 0],
        [20, 0],
      ],
    };
    const joinBranch: RoadSegment = {
      ...crossLow,
      localId: "join-branch",
      carriagewayWidth: 4,
      baseElevation: 0.02,
      polylineENU: [
        [0, 0],
        [0, 20],
      ],
    };
    const joinPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [joinTrunk, joinBranch],
      buildings: [],
      lots: [],
    });
    const branchRuns = joinPlan.runs.filter((r) => r.roadId === "join-branch");
    expect(branchRuns).toHaveLength(2);
    for (const br of branchRuns) {
      expect(br.startRampMetres).toBeGreaterThan(0);
      expect(br.points[0]!.seamProfile).toBeDefined();
      expect(br.points[0]!.topY).toBeCloseTo(0.16, 3);
    }
    const joinIdx = createRaisedSidewalkElevationIndex(joinPlan);
    expect(sampleRaisedSidewalkElevation(joinIdx, -3.0, 5.45)).toBeCloseTo(0.16, 3);
    expect(sampleRaisedSidewalkElevation(joinIdx, -3.0, 5.55)).toBeCloseTo(0.16, 3);
    for (const xVal of [-3.45, -3.0, -2.6, -2.35, -2.18, -2.05, 2.05, 2.18, 2.35, 2.6, 3.0, 3.45]) {
      const yTrunk = sampleRaisedSidewalkElevation(joinIdx, xVal, 5.495);
      const yBranch = sampleRaisedSidewalkElevation(joinIdx, xVal, 5.505);
      expect(yTrunk).not.toBeNull();
      expect(yBranch).not.toBeNull();
      expect(Math.abs(yTrunk! - yBranch!)).toBeLessThan(0.002);
    }

    const lowSubObs: Building = {
      localId: "low-ramp-obstacle",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-6.0, -12],
            [-3.9, -12],
            [-3.9, -6.5],
            [-6.0, -6.5],
            [-6.0, -12],
          ],
        ],
      },
      footprintKind: "footprint",
      baseElevation: 0,
      wallHeight: 0.2,
      roofType: "flat",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const blockedDownPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [crossLow, crossHigh],
      buildings: [lowSubObs],
      lots: [],
    });
    const blockedDownRun = blockedDownPlan.runs.find(
      (r) => r.roadId === "cross-high" && r.side === 1 && r.points[0]!.inner[1] < 0,
    )!;
    const clearDownRun = blockedDownPlan.runs.find(
      (r) => r.roadId === "cross-high" && r.side === -1 && r.points[0]!.inner[1] < 0,
    )!;
    expect(blockedDownRun).toBeDefined();
    expect(blockedDownRun.endRampMetres).toBe(0);
    expect(blockedDownRun.substrateY).toBeCloseTo(0.26, 3);
    expect(blockedDownRun.substrateY).toBeGreaterThan(0.2);
    expect(clearDownRun.endRampMetres).toBeGreaterThan(0);

    const overhangObs: Building = {
      localId: "upward-ramp-overhang",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-6.0, 3.9],
            [-5.6, 3.9],
            [-5.6, 6.0],
            [-6.0, 6.0],
            [-6.0, 3.9],
          ],
        ],
      },
      footprintKind: "footprint",
      baseElevation: 2.45,
      wallHeight: 4,
      roofType: "flat",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const blockedUpPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [crossLow, crossHigh],
      buildings: [overhangObs],
      lots: [],
    });
    const blockedUpRun = blockedUpPlan.runs.find(
      (r) => r.roadId === "cross-low" && r.side === 1 && r.points[0]!.inner[0] < 0,
    )!;
    const clearUpRun = blockedUpPlan.runs.find(
      (r) => r.roadId === "cross-low" && r.side === -1 && r.points[0]!.inner[0] < 0,
    )!;
    expect(blockedUpRun).toBeDefined();
    expect(blockedUpRun.endRampMetres).toBe(0);
    expect(Math.max(...blockedUpRun.points.map((p) => p.topY))).toBeCloseTo(0.16, 3);
    expect(clearUpRun.endRampMetres).toBeGreaterThan(0);
    expect(clearUpRun.points.at(-1)!.topY).toBeCloseTo(0.44, 3);

    const diffHeightWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [crossLow, crossHigh],
      buildings: [],
      lots: [],
    };
    const diffMat = new THREE.MeshStandardMaterial();
    const diffBundle = buildWorldMeshes(diffHeightWorld, () => diffMat);
    const diffMesh = diffBundle.layers.roads.getObjectByName(
      "raised-sidewalks:source",
    ) as THREE.Mesh;
    const diffPos = diffMesh.geometry.getAttribute("position");
    const diffNorm = diffMesh.geometry.getAttribute("normal");
    const diffTris: Array<{
      a: [number, number];
      ay: number;
      b: [number, number];
      by: number;
      c: [number, number];
      cy: number;
      cenX: number;
    }> = [];
    for (let i = 0; i < diffPos.count; i += 3) {
      if (diffNorm.getY(i) <= 0.5) continue;
      const a: [number, number] = [diffPos.getX(i), diffPos.getZ(i)];
      const b: [number, number] = [diffPos.getX(i + 1), diffPos.getZ(i + 1)];
      const c: [number, number] = [diffPos.getX(i + 2), diffPos.getZ(i + 2)];
      diffTris.push({
        a,
        ay: diffPos.getY(i),
        b,
        by: diffPos.getY(i + 1),
        c,
        cy: diffPos.getY(i + 2),
        cenX: (a[0] + b[0] + c[0]) / 3,
      });
    }
    const sampleDiffTriY = (
      px: number,
      pz: number,
      pred: (t: (typeof diffTris)[number]) => boolean,
    ): number | null => {
      for (const t of diffTris) {
        if (!pred(t)) continue;
        const v0x = t.b[0] - t.a[0];
        const v0z = t.b[1] - t.a[1];
        const v1x = t.c[0] - t.a[0];
        const v1z = t.c[1] - t.a[1];
        const denom = v0x * v1z - v1x * v0z;
        if (Math.abs(denom) <= 1e-9) continue;
        const v2x = px - t.a[0];
        const v2z = pz - t.a[1];
        const u = (v2x * v1z - v1x * v2z) / denom;
        const v = (v0x * v2z - v2x * v0z) / denom;
        const w = 1 - u - v;
        if (u >= -1e-6 && v >= -1e-6 && w >= -1e-6) {
          return w * t.ay + u * t.by + v * t.cy;
        }
      }
      return null;
    };
    let diffSeamChecks = 0;
    for (const xSign of [-1, 1] as const) {
      for (const zSign of [-1, 1] as const) {
        for (const zAbs of [4.05, 4.18, 4.35, 4.6, 5.0, 5.45]) {
          const sz = zSign * zAbs;
          const yHigh = sampleDiffTriY(xSign * 5.499, sz, (t) => Math.abs(t.cenX) < 5.5);
          const yLow = sampleDiffTriY(xSign * 5.501, sz, (t) => Math.abs(t.cenX) > 5.5);
          expect(yHigh).not.toBeNull();
          expect(yLow).not.toBeNull();
          expect(Math.abs(yHigh! - yLow!)).toBeLessThan(0.002);
          diffSeamChecks += 1;
        }
      }
    }
    expect(diffSeamChecks).toBe(24);
    expect(diffNorm.count).toBe(diffPos.count);
    diffBundle.dispose();
    diffMat.dispose();
  });

  it("blocks elevated sidewalks when implicit pitched roofs or colored flat roof caps encroach", () => {
    const elevatedRoad = (baseElevation: number): RoadSegment => ({
      localId: `elevated-road-${baseElevation}`,
      polylineENU: [
        [-40, 0],
        [40, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 8,
      sidewalkWidths: [2, 2],
      elevationLayer: 1,
      baseElevation,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    });
    const pitchedObstacle: Building = {
      localId: "pitched-6m-blocker",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-10, 4.2],
            [0, 4.2],
            [0, 12.2],
            [-10, 12.2],
            [-10, 4.2],
          ],
        ],
      },
      footprintKind: "footprint",
      baseElevation: 0,
      wallHeight: 6,
      roofType: "gabled",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const flatClear: Building = {
      localId: "flat-6m-clear",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [6, 4.2],
            [16, 4.2],
            [16, 12.2],
            [6, 12.2],
            [6, 4.2],
          ],
        ],
      },
      footprintKind: "footprint",
      baseElevation: 0,
      wallHeight: 6,
      roofType: "flat",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const plan7m = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [elevatedRoad(7)],
      buildings: [pitchedObstacle, flatClear],
      lots: [],
    });
    const idx7m = createRaisedSidewalkElevationIndex(plan7m);
    expect(sampleRaisedSidewalkElevation(idx7m, -5, 5, 7, 1)).toBeNull();
    expect(sampleRaisedSidewalkElevation(idx7m, 11, 5, 7, 1)).toBeCloseTo(7.14, 3);

    const coloredFlatObstacle: Building = {
      ...flatClear,
      localId: "colored-flat-cap",
      roofColor: "#884422",
    };
    const plan61m = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [elevatedRoad(6.1)],
      buildings: [coloredFlatObstacle],
      lots: [],
    });
    const idx61m = createRaisedSidewalkElevationIndex(plan61m);
    expect(sampleRaisedSidewalkElevation(idx61m, 11, 5, 6.1, 1)).toBeNull();
  });

  describe("overlapping same-layer surfaces within 5 cm", () => {
    const mkRoad = (
      localId: string,
      polylineENU: [number, number][],
      baseElevation: number,
    ): RoadSegment => ({
      localId,
      polylineENU,
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation,
      provenance: syntheticProvenance,
    });
    const mkWorld = (roads: RoadSegment[]): WorldData => ({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads,
      buildings: [],
      lots: [],
    });

    const lowRoad = mkRoad(
      "low-002",
      [
        [-50, 0],
        [50, 0],
      ],
      0.02,
    );
    const highRoad = mkRoad(
      "high-006",
      [
        [0, -50],
        [0, 50],
      ],
      0.06,
    );

    it.each([false, true])(
      "prefers exact expectedRoadY on a crossing (higher road first %s)",
      (highFirst) => {
        const order = highFirst ? [highRoad, lowRoad] : [lowRoad, highRoad];
        const roadIdx = createRoadSurfaceIndex(mkWorld(order));
        expect(sampleRoadSurfaceElevation(roadIdx, 0, 0, 0.02, 0, true)).toBeCloseTo(0.02, 6);
        expect(sampleRoadSurfaceElevation(roadIdx, 0, 0, 0.06, 0, true)).toBeCloseTo(0.06, 6);

        const sim = createLifeSimulation(mkWorld([...order]), 43, {
          motorbikeToCarRatio: 1,
          pedestriansPer100m: 0,
        });
        try {
          const lowEdges = new Set(
            sim.graph.edges.filter((e) => e.roadId === "low-002").map((e) => e.id),
          );
          let lowCrossSamples = 0;
          for (let step = 0; step < 2400; step += 1) {
            sim.update(1 / 30, { tier: "high", hour: 12 });
            for (const a of sim.agents) {
              if (
                !a.active ||
                !lowEdges.has(a.edge) ||
                (a.kind !== "car" && a.kind !== "motorbike")
              ) {
                continue;
              }
              if (Math.abs(a.x) < 3.5 && Math.abs(a.z) < 3.5) {
                if (a.junction === -1 || lowEdges.has(a.plannedTargetEdge ?? -1)) {
                  expect(a.y).toBeCloseTo(0.024, 4);
                  lowCrossSamples += 1;
                }
              } else if (a.junction === -1) {
                expect(a.y).toBeCloseTo(0.024, 4);
              }
            }
          }
          expect(lowCrossSamples).toBeGreaterThan(0);
        } finally {
          sim.dispose();
        }
      },
    );

    it("prefers the requested sidewalk deck in either insertion order", () => {
      const lowSwRuns = planRaisedSidewalks(mkWorld([lowRoad])).runs;
      const highSwRuns = planRaisedSidewalks(
        mkWorld([
          mkRoad(
            "high-sw-006",
            [
              [-50, 0],
              [50, 0],
            ],
            0.06,
          ),
        ]),
      ).runs;
      for (const runs of [
        [...lowSwRuns, ...highSwRuns],
        [...highSwRuns, ...lowSwRuns],
      ]) {
        const plan: RaisedSidewalkPlan = {
          origin: "source",
          runs,
          countsByOrigin: { source: runs.length, estimated_procedural: 0 },
        };
        const swIdx = createRaisedSidewalkElevationIndex(plan);
        expect(sampleRaisedSidewalkElevation(swIdx, 0, 4.75, 0.02, 0)).toBeCloseTo(
          0.02 + SIDEWALK_RISE_METRES,
          6,
        );
        expect(sampleRaisedSidewalkElevation(swIdx, 0, 4.75, 0.06, 0)).toBeCloseTo(
          0.06 + SIDEWALK_RISE_METRES,
          6,
        );
      }
    });
  });

  it("matches split bridge sidewalk ribbon geometry on concave bends without false clipping", () => {
    const bridgePts: [number, number][] = [
      [-20, 0],
      [0, 0],
      [-20, 2],
    ];
    const halfW = 2;
    const bowtieInner = offsetPolyline(bridgePts, halfW);
    const bowtieOuter = offsetPolyline(bridgePts, halfW + 2.5);
    const bowtiePieces = ribbonQuadToTriangulatedPolygons(
      bowtieOuter[0]!,
      bowtieOuter[1]!,
      bowtieInner[1]!,
      bowtieInner[0]!,
    );
    expect(bowtiePieces.length).toBe(2);

    const swW = 5;
    const leftInner = offsetPolyline(bridgePts, halfW);
    const leftOuter = offsetPolyline(bridgePts, halfW + swW);
    const concavePieces = ribbonQuadToTriangulatedPolygons(
      leftOuter[0]!,
      leftOuter[1]!,
      leftInner[1]!,
      leftInner[0]!,
    );
    const triPoints = concavePieces.flatMap((piece) => piece.triangles);
    expect(triPoints.length).toBeGreaterThanOrEqual(2);

    const testPt: [number, number] = [-16, 4.5];
    const oldFixedTriA = {
      type: "Polygon" as const,
      coordinates: [[leftOuter[0]!, leftOuter[1]!, leftInner[1]!, leftOuter[0]!]],
    };
    const oldFixedTriB = {
      type: "Polygon" as const,
      coordinates: [[leftOuter[0]!, leftInner[1]!, leftInner[0]!, leftOuter[0]!]],
    };
    const inOldFixed = pointInPolygon(testPt, oldFixedTriA) || pointInPolygon(testPt, oldFixedTriB);
    expect(inOldFixed).toBe(true);
    const ptInsideConcave = concavePieces.some((piece) => pointInPolygon(testPt, piece.polygon));
    expect(ptInsideConcave).toBe(false);

    const bridgeRoad: RoadSegment = {
      localId: "concave-bridge",
      polylineENU: bridgePts,
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 4,
      sidewalkWidths: [swW, 0],
      elevationLayer: 1,
      structure: "bridge",
      direction: "both",
      surface: "asphalt",
      baseElevation: 5.0,
      provenance: syntheticProvenance,
    };
    const [tri0, tri1] = [triPoints[0]!, triPoints[1]!];
    const centroidOf = (
      tri: [[number, number], [number, number], [number, number]],
    ): [number, number] => [
      (tri[0][0] + tri[1][0] + tri[2][0]) / 3,
      (tri[0][1] + tri[1][1] + tri[2][1]) / 3,
    ];
    const c0 = centroidOf(tri0);
    const c1 = centroidOf(tri1);
    const c1Outside: [number, number] = [
      0.65 * tri1[0][0] + 0.1 * tri1[1][0] + 0.25 * tri1[2][0],
      0.65 * tri1[0][1] + 0.1 * tri1[1][1] + 0.25 * tri1[2][1],
    ];
    expect(
      pointInPolygon(c1Outside, {
        type: "Polygon",
        coordinates: [[tri1[0], tri1[1], tri1[2], tri1[0]]],
      }),
    ).toBe(true);
    const bridgeSurfaceIdx = createRoadSurfaceIndex({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [bridgeRoad],
      buildings: [],
      lots: [],
    });
    expect(sampleRoadSurfaceElevation(bridgeSurfaceIdx, c0[0], c0[1], 5.1, 1, false)).toBeCloseTo(
      5.1,
      6,
    );
    expect(sampleBridgeSidewalkElevation(bridgeSurfaceIdx, c0[0], c0[1], 5.0, 1)).toBeCloseTo(
      5.1,
      6,
    );
    expect(
      sampleRoadSurfaceElevation(bridgeSurfaceIdx, c1Outside[0], c1Outside[1], 5.1, 1, false),
    ).toBeCloseTo(5.1, 6);
    expect(
      sampleBridgeSidewalkElevation(bridgeSurfaceIdx, c1Outside[0], c1Outside[1], 5.0, 1),
    ).toBeCloseTo(5.1, 6);
    expect(sampleRoadSurfaceElevation(bridgeSurfaceIdx, c1[0], c1[1], 5.1, 1, true)).toBeCloseTo(
      5.0,
      6,
    );
    expect(sampleRoadSurfaceElevation(bridgeSurfaceIdx, c1[0], c1[1], 5.1, 1, false)).toBeCloseTo(
      5.0,
      6,
    );
    expect(sampleBridgeSidewalkElevation(bridgeSurfaceIdx, c1[0], c1[1], 5.0, 1)).toBeNull();
    expect(
      sampleRoadSurfaceElevation(bridgeSurfaceIdx, testPt[0], testPt[1], 5.1, 1, false),
    ).toBeNull();

    const adjSurface: RoadSegment = {
      localId: "adj-layer1-surface",
      polylineENU: [
        [-22, 6.75],
        [-10, 6.75],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 3,
      sidewalkWidths: [0, 1.5],
      elevationLayer: 1,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 5.0,
      provenance: syntheticProvenance,
    };
    const plan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [bridgeRoad, adjSurface],
      buildings: [],
      lots: [],
    });
    const adjRuns = plan.runs.filter((run) => run.roadId === "adj-layer1-surface");
    expect(adjRuns.length).toBeGreaterThan(0);
    const adjIdx = createRaisedSidewalkElevationIndex(plan);
    expect(sampleRaisedSidewalkElevation(adjIdx, testPt[0], testPt[1], 5.0, 1)).toBeCloseTo(
      5.0 + SIDEWALK_RISE_METRES,
      3,
    );
  });

  it("preserves crossed carriageway elevation at partially covered interior sidewalk seams", () => {
    const crossWide: RoadSegment = {
      localId: "a-cross-wide",
      polylineENU: [
        [0, -25],
        [0, 4.0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 6,
      sidewalkWidths: [0, 0],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 0.3,
      provenance: syntheticProvenance,
    };
    const crossNarrow: RoadSegment = {
      localId: "a-cross-narrow",
      polylineENU: [
        [0, 4.0],
        [0, 25],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 4,
      sidewalkWidths: [1.0, 1.0],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 0.3,
      provenance: syntheticProvenance,
    };
    const approach: RoadSegment = {
      localId: "b-approach-002",
      polylineENU: [
        [-25, 0],
        [25, 0],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 6,
      sidewalkWidths: [2.0, 0],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 0.02,
      provenance: syntheticProvenance,
    };
    const plan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [crossWide, crossNarrow, approach],
      buildings: [],
      lots: [],
    });
    const approachRuns = plan.runs.filter((run) => run.roadId === "b-approach-002");
    expect(approachRuns).toHaveLength(2);
    const seams = approachRuns.map(
      (run) => run.points[0]?.seamProfile ?? run.points.at(-1)?.seamProfile,
    );
    for (const seam of seams) {
      expect(seam).toBeDefined();
      expect(seam![0]!.frac).toBe(0);
      expect(seam![0]!.topY).toBeCloseTo(0.302, 4);
      expect(seam!.at(-1)!.frac).toBe(1);
      expect(seam!.at(-1)!.topY).toBeCloseTo(0.44, 4);
    }
  });

  it("treats explicit same-layer bridge sidewalks as obstacles rather than surface ramp targets", () => {
    const approach: RoadSegment = {
      localId: "surf-approach",
      polylineENU: [
        [-30, 0],
        [0, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 6,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 0.02,
      provenance: syntheticProvenance,
    };
    const bridgeCross: RoadSegment = {
      localId: "bridge-cross",
      polylineENU: [
        [0, -25],
        [0, 25],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 6,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "bridge",
      direction: "both",
      surface: "asphalt",
      baseElevation: 0.35,
      provenance: syntheticProvenance,
    };
    const plan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [approach, bridgeCross],
      buildings: [],
      lots: [],
    });
    const approachRuns = plan.runs.filter((run) => run.roadId === "surf-approach");
    expect(approachRuns.length).toBeGreaterThan(0);
    for (const run of approachRuns) {
      expect(run.startRampMetres).toBe(0);
      expect(run.endRampMetres).toBe(0);
      for (const pt of run.points) {
        expect(pt.seamProfile).toBeUndefined();
        expect(pt.topY).toBeCloseTo(0.16, 5);
      }
    }
  });

  it("slices pitched roof cross-sections by sidewalk clearance elevation in planRaisedSidewalks", () => {
    const gableBuilding: Building = {
      localId: "gable-roof-10x10",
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
      provenance: syntheticProvenance,
      attributes: { wallHeight: syntheticProvenance },
    };
    const elevRoad = (id: string, zCenter: number): RoadSegment => ({
      localId: id,
      polylineENU: [
        [-20, zCenter],
        [20, zCenter],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 5,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 8.0,
      provenance: syntheticProvenance,
    });

    const clearPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [elevRoad("eave-clear-road", -2.5)],
      buildings: [gableBuilding],
      lots: [],
    });
    const clearSouthRuns = clearPlan.runs.filter(
      (run) =>
        run.roadId === "eave-clear-road" &&
        run.points.every((pt) => pt.outer[1] > -0.1 && pt.outer[1] <= 1.6),
    );
    expect(clearSouthRuns).toHaveLength(1);
    const clearMinX = Math.min(...clearSouthRuns[0]!.points.map((pt) => pt.outer[0]));
    const clearMaxX = Math.max(...clearSouthRuns[0]!.points.map((pt) => pt.outer[0]));
    expect(clearMinX).toBeLessThanOrEqual(-19);
    expect(clearMaxX).toBeGreaterThanOrEqual(19);

    const blockedPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [elevRoad("slope-block-road", -0.5)],
      buildings: [gableBuilding],
      lots: [],
    });
    const southBlockedRuns = blockedPlan.runs.filter(
      (run) => run.roadId === "slope-block-road" && run.points.every((pt) => pt.outer[1] > 1.9),
    );
    expect(southBlockedRuns).toHaveLength(2);
    const blockedSouthRunsOverRoof = southBlockedRuns.filter((run) =>
      run.points.some((pt) => pt.outer[0] > -4.6 && pt.outer[0] < 4.6),
    );
    expect(blockedSouthRunsOverRoof).toHaveLength(0);
  });

  it("suppresses upper sidewalks overhanging a lower carriageway within vehicle vertical clearance", () => {
    const lowerRoad: RoadSegment = {
      localId: "lower-carriageway",
      polylineENU: [
        [-30, 0],
        [30, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 8,
      sidewalkWidths: [0, 0],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 0.02,
      provenance: syntheticProvenance,
    };
    const mkUpperRoad = (baseElevation: number): RoadSegment => ({
      localId: "upper-adjacent",
      polylineENU: [
        [-30, 8.5],
        [30, 8.5],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 1,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation,
      provenance: syntheticProvenance,
    });

    const lowOverhangPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [lowerRoad, mkUpperRoad(1.0)],
      buildings: [],
      lots: [],
    });
    expect(
      lowOverhangPlan.runs.filter((run) => run.roadId === "upper-adjacent" && run.side === -1),
    ).toHaveLength(0);
    expect(
      lowOverhangPlan.runs.filter((run) => run.roadId === "upper-adjacent" && run.side === 1),
    ).toHaveLength(1);

    const clearedOverhangPlan = planRaisedSidewalks({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [lowerRoad, mkUpperRoad(3.0)],
      buildings: [],
      lots: [],
    });
    expect(
      clearedOverhangPlan.runs.filter((run) => run.roadId === "upper-adjacent" && run.side === -1),
    ).toHaveLength(1);
    expect(
      clearedOverhangPlan.runs.filter((run) => run.roadId === "upper-adjacent" && run.side === 1),
    ).toHaveLength(1);
  });

  it("blocks sidewalks over unknown-height parent footprints that carry only a partial building:part wing", () => {
    const streetRoad: RoadSegment = {
      localId: "partial-wing-road",
      polylineENU: [
        [-20, 0],
        [20, 0],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 6,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 0.02,
      provenance: { source: "osm", quality: "source_only" },
    };
    const mkParentGeom = (): PolygonGeometry => ({
      type: "Polygon",
      coordinates: [
        [
          [-8, 3.2],
          [8, 3.2],
          [8, 10],
          [-8, 10],
          [-8, 3.2],
        ],
      ],
    });
    const smallWingPart: BuildingPart = {
      localId: "small-wing",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [4, 3.2],
            [8, 3.2],
            [8, 10],
            [4, 10],
            [4, 3.2],
          ],
        ],
      },
      wallHeight: 8,
      roofType: "flat",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    };
    const unknownParent: Building = {
      localId: "unknown-parent-partial-wing",
      geometry: mkParentGeom(),
      footprintKind: "footprint",
      wallHeight: 0,
      roofType: "unknown",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "unknown" } },
      parts: [smallWingPart],
    };

    const nonSyntheticManifest = {
      ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest),
      isSynthetic: false,
    };
    const unknownPlan = planRaisedSidewalks({
      manifest: nonSyntheticManifest,
      roads: [streetRoad],
      buildings: [unknownParent],
      lots: [],
    });
    const northBlocked = unknownPlan.runs.filter(
      (run) => run.roadId === "partial-wing-road" && run.side === 1,
    );
    expect(
      northBlocked.some((run) => run.points.some((pt) => pt.outer[0] > -7.9 && pt.outer[0] < 7.9)),
    ).toBe(false);

    const knownElevatedParent: Building = {
      localId: "known-elevated-parent-partial-wing",
      geometry: mkParentGeom(),
      footprintKind: "footprint",
      baseElevation: 10,
      wallHeight: 4,
      roofType: "flat",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      parts: [{ ...smallWingPart, baseElevation: 10 }],
    };
    const elevatedPlan = planRaisedSidewalks({
      manifest: nonSyntheticManifest,
      roads: [streetRoad],
      buildings: [knownElevatedParent],
      lots: [],
    });
    const northClear = elevatedPlan.runs.filter(
      (run) => run.roadId === "partial-wing-road" && run.side === 1,
    );
    expect(northClear).toHaveLength(1);
    expect(Math.min(...northClear[0]!.points.map((pt) => pt.outer[0]))).toBeLessThanOrEqual(-19);
    expect(Math.max(...northClear[0]!.points.map((pt) => pt.outer[0]))).toBeGreaterThanOrEqual(19);
  });

  it("caches sidewalk and road surface lookups only for deeply immutable worlds", () => {
    const cachedPlan = getCachedRaisedSidewalks(HOME_NEIGHBORHOOD);
    const cachedSwIndex = getCachedRaisedSidewalkElevationIndex(HOME_NEIGHBORHOOD);
    const cachedRoadIndex = getCachedRoadSurfaceIndex(HOME_NEIGHBORHOOD);
    expect(cachedPlan).toBe(getCachedRaisedSidewalks(HOME_NEIGHBORHOOD));
    expect(cachedSwIndex).toBe(getCachedRaisedSidewalkElevationIndex(HOME_NEIGHBORHOOD));
    expect(cachedRoadIndex).toBe(getCachedRoadSurfaceIndex(HOME_NEIGHBORHOOD));

    expect(Object.isFrozen(cachedPlan)).toBe(true);
    expect(Object.isFrozen(cachedPlan.runs)).toBe(true);
    expect(Object.isFrozen(cachedPlan.countsByOrigin)).toBe(true);
    expect(cachedPlan.runs.length).toBeGreaterThan(0);
    const sampleRun = cachedPlan.runs[0]!;
    expect(Object.isFrozen(sampleRun)).toBe(true);
    expect(Object.isFrozen(sampleRun.bounds)).toBe(true);
    expect(Object.isFrozen(sampleRun.points)).toBe(true);
    const samplePt = sampleRun.points[0]!;
    expect(Object.isFrozen(samplePt)).toBe(true);
    expect(Object.isFrozen(samplePt.inner)).toBe(true);
    expect(Object.isFrozen(samplePt.curb)).toBe(true);
    expect(Object.isFrozen(samplePt.outer)).toBe(true);
    const origOuter0 = samplePt.outer[0];
    expect(() => {
      (cachedPlan.runs as unknown[]).push(sampleRun);
    }).toThrow(TypeError);
    expect(() => {
      (samplePt.outer as unknown as number[])[0] = origOuter0 + 100;
    }).toThrow(TypeError);
    expect(samplePt.outer[0]).toBe(origOuter0);

    expect(Object.isFrozen(cachedSwIndex)).toBe(true);
    expect(Object.keys(cachedSwIndex)).toEqual([]);
    expect("grid" in cachedSwIndex).toBe(false);
    expect(() => {
      (cachedSwIndex as unknown as Record<string, unknown>)["tampered"] = true;
    }).toThrow(TypeError);

    expect(Object.isFrozen(cachedRoadIndex)).toBe(true);
    expect(Object.keys(cachedRoadIndex)).toEqual([]);
    expect("grid" in cachedRoadIndex).toBe(false);
    expect(() => {
      (cachedRoadIndex as unknown as Record<string, unknown>)["tampered"] = true;
    }).toThrow(TypeError);

    const shallowMutableWorld: WorldData = {
      manifest: structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest),
      roads: [
        {
          localId: "mutable-road",
          polylineENU: [
            [-20, 0],
            [20, 0],
          ],
          connectorIds: [],
          roadClass: "residential",
          carriagewayWidth: 6,
          sidewalkWidths: [1.5, 1.5],
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          baseElevation: 0.02,
          provenance: { source: "osm", quality: "source_only" },
        },
      ],
      buildings: [
        {
          localId: "mutable-building",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [30, 30],
                [34, 30],
                [34, 34],
                [30, 34],
                [30, 30],
              ],
            ],
          },
          footprintKind: "footprint",
          wallHeight: 6,
          roofType: "flat",
          provenance: { source: "osm", quality: "source_only" },
          attributes: { wallHeight: { source: "osm", quality: "source_only" } },
        },
      ],
      lots: [],
    };
    Object.freeze(shallowMutableWorld.roads);
    Object.freeze(shallowMutableWorld.buildings);
    Object.freeze(shallowMutableWorld.lots);
    Object.freeze(shallowMutableWorld);

    const beforePlan = getCachedRaisedSidewalks(shallowMutableWorld);
    expect(
      sampleRaisedSidewalkElevation(
        getCachedRaisedSidewalkElevationIndex(shallowMutableWorld),
        0,
        3.8,
      ),
    ).not.toBeNull();
    expect(
      sampleRoadSurfaceElevation(getCachedRoadSurfaceIndex(shallowMutableWorld), 0, 0),
    ).not.toBeNull();
    expect(
      sampleRoadSurfaceElevation(getCachedRoadSurfaceIndex(shallowMutableWorld), 0, 20),
    ).toBeNull();

    // Mutate nested road polyline in place despite frozen top-level container and arrays.
    shallowMutableWorld.roads[0]!.polylineENU[0] = [-20, 20];
    shallowMutableWorld.roads[0]!.polylineENU[1] = [20, 20];

    const afterRoadMovePlan = getCachedRaisedSidewalks(shallowMutableWorld);
    expect(afterRoadMovePlan).not.toBe(beforePlan);
    expect(
      sampleRoadSurfaceElevation(getCachedRoadSurfaceIndex(shallowMutableWorld), 0, 20),
    ).toBeCloseTo(0.02, 5);
    expect(
      sampleRaisedSidewalkElevation(
        getCachedRaisedSidewalkElevationIndex(shallowMutableWorld),
        0,
        23.8,
      ),
    ).not.toBeNull();

    // Also mutate nested building ring in place onto the moved sidewalk to verify building geometry is not cached stale.
    shallowMutableWorld.buildings[0]!.geometry.coordinates[0]!.splice(
      0,
      5,
      [-2, 22],
      [2, 22],
      [2, 26],
      [-2, 26],
      [-2, 22],
    );
    expect(getCachedRaisedSidewalks(shallowMutableWorld)).not.toBe(afterRoadMovePlan);
    expect(
      sampleRaisedSidewalkElevation(
        getCachedRaisedSidewalkElevationIndex(shallowMutableWorld),
        0,
        23.8,
      ),
    ).toBeNull();

    let toggledBaseElevation = 0.02;
    const getterRoad = {
      localId: "getter-road",
      polylineENU: [[-20, 0] as [number, number], [20, 0] as [number, number]],
      connectorIds: [],
      roadClass: "residential" as const,
      carriagewayWidth: 6,
      sidewalkWidths: [1.5, 1.5] as [number, number],
      elevationLayer: 0,
      structure: "surface" as const,
      direction: "both" as const,
      surface: "asphalt" as const,
      provenance: { source: "osm" as const, quality: "source_only" as const },
    } as RoadSegment;
    Object.defineProperty(getterRoad, "baseElevation", {
      enumerable: true,
      get() {
        return toggledBaseElevation;
      },
    });
    const getterWorld: WorldData = {
      manifest: structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest),
      roads: [getterRoad],
      buildings: [],
      lots: [],
    };
    const deepFreezeIgnoringAccessors = (value: unknown, seen = new Set<object>()) => {
      if (!value || typeof value !== "object" || seen.has(value)) return;
      seen.add(value);
      Object.freeze(value);
      for (const key of Reflect.ownKeys(value)) {
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc && !desc.get && !desc.set) deepFreezeIgnoringAccessors(desc.value, seen);
      }
    };
    deepFreezeIgnoringAccessors(getterWorld);
    const planFirst = getCachedRaisedSidewalks(getterWorld);
    toggledBaseElevation = 1.25;
    const planSecond = getCachedRaisedSidewalks(getterWorld);
    expect(planSecond).not.toBe(planFirst);
    expect(sampleRoadSurfaceElevation(getCachedRoadSurfaceIndex(getterWorld), 0, 0)).toBeCloseTo(
      1.25,
      5,
    );
  });

  it("clips endpoint-on-edge ribbon folds into simple non-overlapping polygons across mesh raycasts and surface sampling", () => {
    const foldPolys = ribbonQuadToSimplePolygons([0, 1], [0, 0.5], [2, -0.5], [0, -1]);
    expect(foldPolys).toHaveLength(1);
    expect(isSimpleRing(foldPolys[0]!.coordinates[0]!)).toBe(true);
    expect(pointInPolygon([0.2, 0.7], foldPolys[0]!)).toBe(false);
    expect(pointInPolygon([0.2, -0.2], foldPolys[0]!)).toBe(true);

    const foldRoad: RoadSegment = {
      localId: "fold-endpoint-on-edge-road",
      polylineENU: [
        [-1, -20],
        [0, 0],
        [2.906194063913296, -9.687313546377654],
        [22.906194063913297, -9.687313546377654],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 4,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only" },
    };
    const foldWorld: WorldData = {
      manifest: structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest),
      roads: [foldRoad],
      buildings: [],
      lots: [],
    };
    const surfaceIndex = createRoadSurfaceIndex(foldWorld);
    const bundle = buildWorldMeshes(
      foldWorld,
      (color, roughness = 0.8, metalness = 0) =>
        new THREE.MeshStandardMaterial({ color, roughness, metalness }),
    );
    try {
      bundle.group.updateMatrixWorld(true);
      const phantomPoint: [number, number] = [0.9840394869848347, -11.67570808753508];
      expect(
        sampleRoadSurfaceElevation(
          surfaceIndex,
          phantomPoint[0],
          phantomPoint[1],
          undefined,
          0,
          true,
        ),
      ).toBeNull();
      expect(
        new THREE.Raycaster(
          new THREE.Vector3(phantomPoint[0], 10, phantomPoint[1]),
          new THREE.Vector3(0, -1, 0),
        ).intersectObject(bundle.group, true),
      ).toHaveLength(0);

      const interiorPoint: [number, number] = [10, -9.687313546377654];
      expect(
        sampleRoadSurfaceElevation(surfaceIndex, interiorPoint[0], interiorPoint[1], 0.02, 0, true),
      ).toBeCloseTo(0.02, 5);
      expect(
        new THREE.Raycaster(
          new THREE.Vector3(interiorPoint[0], 10, interiorPoint[1]),
          new THREE.Vector3(0, -1, 0),
        ).intersectObject(bundle.group, true).length,
      ).toBeGreaterThanOrEqual(1);
    } finally {
      bundle.dispose();
    }
  });

  it("rejects interior deck holes inside a stationary elevated vehicle footprint even when edges and centerline are supported", () => {
    const mkDeckStrip = (
      localId: string,
      points: [number, number][],
      carriagewayWidth: number,
    ): RoadSegment => ({
      localId,
      polylineENU: points,
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth,
      elevationLayer: 1,
      baseElevation: 5,
      structure: "bridge",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "survey", quality: "verified" },
    });

    const holedDeckRoads: RoadSegment[] = [
      mkDeckStrip(
        "bottom-and-center-strip",
        [
          [-4, -0.525],
          [4, -0.525],
        ],
        1.35,
      ),
      mkDeckStrip(
        "top-edge-strip",
        [
          [-4, 0.875],
          [4, 0.875],
        ],
        0.65,
      ),
      mkDeckStrip(
        "left-cap-strip",
        [
          [-1.45, -1.2],
          [-1.45, 1.2],
        ],
        3.1,
      ),
      mkDeckStrip(
        "right-cap-strip",
        [
          [1.85, -1.2],
          [1.85, 1.2],
        ],
        2.3,
      ),
    ];

    const holedWorld: WorldData = {
      manifest: structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest),
      roads: holedDeckRoads,
      buildings: [],
      lots: [],
    };
    const holedIndex = createRoadSurfaceIndex(holedWorld);
    expect(
      isElevatedFootprintStepSupported(
        null,
        holedIndex,
        0,
        0,
        1,
        0,
        0,
        0,
        1,
        0,
        2.25,
        0.9,
        5,
        1,
        "carriageway",
      ),
    ).toBe(false);

    const patchedWorld: WorldData = {
      ...holedWorld,
      roads: [
        ...holedDeckRoads,
        mkDeckStrip(
          "hole-patch-strip",
          [
            [0, 0.35],
            [0.8, 0.35],
          ],
          0.6,
        ),
      ],
    };
    const patchedIndex = createRoadSurfaceIndex(patchedWorld);
    expect(
      isElevatedFootprintStepSupported(
        null,
        patchedIndex,
        0,
        0,
        1,
        0,
        0,
        0,
        1,
        0,
        2.25,
        0.9,
        5,
        1,
        "carriageway",
      ),
    ).toBe(true);
  });

  it("rejects sideways and turning elevated steps when a hole lies inside the swept footprint between endpoints and off corner paths", () => {
    const mkDeckStrip = (
      localId: string,
      polylineENU: [number, number][],
      width: number,
    ): RoadSegment => ({
      localId,
      polylineENU,
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: width,
      sidewalkWidths: [0, 0],
      elevationLayer: 1,
      structure: "bridge",
      baseElevation: 5,
      direction: "both",
      provenance: { source: "survey", quality: "verified" },
    });
    const holedDeckRoads: RoadSegment[] = [
      mkDeckStrip(
        "left-span",
        [
          [-4, 0],
          [0.5, 0],
        ],
        8,
      ),
      mkDeckStrip(
        "right-span",
        [
          [1.5, 0],
          [4, 0],
        ],
        8,
      ),
      mkDeckStrip(
        "bottom-span",
        [
          [0, -2.25],
          [2, -2.25],
        ],
        3.5,
      ),
      mkDeckStrip(
        "top-span",
        [
          [0, 2.25],
          [2, 2.25],
        ],
        3.5,
      ),
    ];
    const holedWorld: WorldData = {
      manifest: structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest),
      roads: holedDeckRoads,
      buildings: [],
      lots: [],
    };
    const holedIndex = createRoadSurfaceIndex(holedWorld);
    const turnCos = Math.cos(0.08);
    const turnSin = Math.sin(0.08);

    // Sideways fixed-heading step: endpoints at z=±2 miss z in [-0.5, 0.5], center at x=0 and corners at x=±2.249 miss x in [0.5, 1.5].
    expect(
      isElevatedFootprintStepSupported(
        null,
        holedIndex,
        0,
        -2,
        1,
        0,
        0,
        2,
        1,
        0,
        2.25,
        0.9,
        5,
        1,
        "carriageway",
      ),
    ).toBe(false);
    // Turning step sweeping across the same hole off endpoints, centerline, and corner segments.
    expect(
      isElevatedFootprintStepSupported(
        null,
        holedIndex,
        0,
        -2.2,
        1,
        0,
        0,
        2.2,
        turnCos,
        turnSin,
        2.25,
        0.9,
        5,
        1,
        "carriageway",
      ),
    ).toBe(false);

    const patchedWorld: WorldData = {
      ...holedWorld,
      roads: [
        ...holedDeckRoads,
        mkDeckStrip(
          "hole-patch",
          [
            [0.4, 0],
            [1.6, 0],
          ],
          1.2,
        ),
      ],
    };
    const patchedIndex = createRoadSurfaceIndex(patchedWorld);
    expect(
      isElevatedFootprintStepSupported(
        null,
        patchedIndex,
        0,
        -2,
        1,
        0,
        0,
        2,
        1,
        0,
        2.25,
        0.9,
        5,
        1,
        "carriageway",
      ),
    ).toBe(true);
    expect(
      isElevatedFootprintStepSupported(
        null,
        patchedIndex,
        0,
        -2.2,
        1,
        0,
        0,
        2.2,
        turnCos,
        turnSin,
        2.25,
        0.9,
        5,
        1,
        "carriageway",
      ),
    ).toBe(true);
  });

  it("rejects stationary rotating footprints whose swept corner arc exceeds a flush endpoint deck", () => {
    const startAngle = Math.atan2(1, 4) - 0.039;
    const endAngle = Math.atan2(1, 4) + 0.039;
    const endpointEdgeX = Math.hypot(4, 1) * Math.cos(0.039);
    const fullArcEdgeX = Math.hypot(4, 1);
    const mkDeckWorld = (halfDeckWidth: number): WorldData => ({
      manifest: structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest),
      roads: [
        {
          localId: "rot-deck",
          polylineENU: [
            [0, -10],
            [0, 10],
          ],
          connectorIds: [],
          roadClass: "primary",
          carriagewayWidth: halfDeckWidth * 2,
          sidewalkWidths: [0, 0],
          elevationLayer: 1,
          structure: "bridge",
          baseElevation: 5,
          direction: "both",
          provenance: { source: "survey", quality: "verified" },
        },
      ],
      buildings: [],
      lots: [],
    });
    const flushDeckIndex = createRoadSurfaceIndex(mkDeckWorld(endpointEdgeX));
    const fullArcDeckIndex = createRoadSurfaceIndex(mkDeckWorld(fullArcEdgeX));

    expect(
      isElevatedFootprintStepSupported(
        null,
        flushDeckIndex,
        0,
        0,
        Math.cos(startAngle),
        Math.sin(startAngle),
        0,
        0,
        Math.cos(endAngle),
        Math.sin(endAngle),
        4,
        1,
        5,
        1,
        "carriageway",
      ),
    ).toBe(false);
    expect(
      isElevatedFootprintStepSupported(
        null,
        fullArcDeckIndex,
        0,
        0,
        Math.cos(startAngle),
        Math.sin(startAngle),
        0,
        0,
        Math.cos(endAngle),
        Math.sin(endAngle),
        4,
        1,
        5,
        1,
        "carriageway",
      ),
    ).toBe(true);
  });

  it("classifies populated sidewalkWidths by attribute provenance across confidence rendering, picking, and bridge elevation", () => {
    const baseRoad = (
      localId: string,
      points: [number, number][],
      quality: "inferred" | "unknown" | "source_only" | "verified",
      structure: "surface" | "bridge" | "tunnel" = "surface",
      elevationLayer = 0,
      baseElevation?: number,
    ): RoadSegment => ({
      localId,
      polylineENU: points,
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer,
      structure,
      ...(baseElevation === undefined ? {} : { baseElevation }),
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only" },
      attributes: {
        sidewalkWidths: { source: "osm", quality },
      },
    });

    const surfaceInferred = baseRoad(
      "surf-inferred",
      [
        [-20, 0],
        [20, 0],
      ],
      "inferred",
    );
    const surfaceUnknown = baseRoad(
      "surf-unknown",
      [
        [-20, 20],
        [20, 20],
      ],
      "unknown",
    );
    const surfaceSourced = baseRoad(
      "surf-sourced",
      [
        [-20, 40],
        [20, 40],
      ],
      "source_only",
    );
    const bridgeInferred = baseRoad(
      "bridge-inferred-sw",
      [
        [-20, 60],
        [20, 60],
      ],
      "inferred",
      "bridge",
      1,
      5,
    );
    const tunnelUnknown = baseRoad(
      "tunnel-unknown-sw",
      [
        [-20, 80],
        [20, 80],
      ],
      "unknown",
      "tunnel",
      -1,
      -4,
    );
    const bridgeSourced = baseRoad(
      "bridge-sourced-sw",
      [
        [-20, 100],
        [20, 100],
      ],
      "verified",
      "bridge",
      1,
      5,
    );

    expect(resolveSidewalkWidths(surfaceInferred).origin).toBe("estimated_procedural");
    expect(resolveSidewalkWidths(surfaceUnknown).origin).toBe("estimated_procedural");
    expect(resolveSidewalkWidths(surfaceSourced).origin).toBe("source");
    expect(resolveSidewalkWidths(bridgeInferred).origin).toBe("estimated_procedural");
    expect(resolveSidewalkWidths(tunnelUnknown).origin).toBe("estimated_procedural");
    expect(resolveSidewalkWidths(bridgeSourced).origin).toBe("source");

    const provWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: true },
      roads: [
        surfaceInferred,
        surfaceUnknown,
        surfaceSourced,
        bridgeInferred,
        tunnelUnknown,
        bridgeSourced,
      ],
      buildings: [],
      lots: [],
    };
    const plan = planRaisedSidewalks(provWorld);
    expect(
      plan.runs.some((r) => r.roadId === "surf-inferred" && r.origin === "estimated_procedural"),
    ).toBe(true);
    expect(
      plan.runs.some((r) => r.roadId === "surf-unknown" && r.origin === "estimated_procedural"),
    ).toBe(true);
    expect(plan.runs.some((r) => r.roadId === "surf-sourced" && r.origin === "source")).toBe(true);
    expect(plan.runs.some((r) => r.roadId === "surf-inferred" && r.origin === "source")).toBe(
      false,
    );

    const surfaceIdx = createRoadSurfaceIndex(provWorld);
    expect(sampleBridgeSidewalkElevation(surfaceIdx, 0, 64.75, 5, 1, true)).toBeCloseTo(5.1, 3);
    expect(sampleBridgeSidewalkElevation(surfaceIdx, 0, 64.75, 5, 1, false)).toBeNull();
    expect(sampleBridgeSidewalkElevation(surfaceIdx, 0, 84.75, -4, -1, true)).toBeCloseTo(-3.9, 3);
    expect(sampleBridgeSidewalkElevation(surfaceIdx, 0, 84.75, -4, -1, false)).toBeNull();
    expect(sampleBridgeSidewalkElevation(surfaceIdx, 0, 104.75, 5, 1, false)).toBeCloseTo(5.1, 3);

    const mat = new THREE.MeshStandardMaterial();
    const bundle = buildWorldMeshes(provWorld, () => mat);
    try {
      const estStructGroup = bundle.layers.roads.getObjectByName(
        "estimated-structure-sidewalks",
      ) as THREE.Group;
      const sourceRaised = bundle.layers.roads.getObjectByName(
        "raised-sidewalks:source",
      ) as THREE.Mesh;
      const estRaised = bundle.layers.roads.getObjectByName("raised-sidewalks:mesh") as THREE.Mesh;
      expect(estStructGroup).toBeInstanceOf(THREE.Group);
      expect(estStructGroup.children).toHaveLength(1);
      const mergedEstStruct = estStructGroup.children[0] as THREE.Mesh;
      expect(mergedEstStruct.name).toBe("estimated-structure-sidewalks:mesh");
      expect(mergedEstStruct.geometry.attributes["position"]!.count).toBe(24);
      expect(bundle.layers.roads.getObjectByName("road:bridge-inferred-sw")!.children).toHaveLength(
        1,
      );
      expect(bundle.layers.roads.getObjectByName("road:tunnel-unknown-sw")!.children).toHaveLength(
        1,
      );
      expect(bundle.layers.roads.getObjectByName("road:bridge-sourced-sw")!.children).toHaveLength(
        3,
      );
      expect(
        bundle.layers.roads.getObjectByName("raised-sidewalk-pick:surf-inferred"),
      ).toBeUndefined();
      expect(
        bundle.layers.roads.getObjectByName("raised-sidewalk-pick:surf-sourced"),
      ).toBeInstanceOf(THREE.Mesh);

      bundle.setConfidenceVisible(true);
      expect(sourceRaised.visible).toBe(true);
      expect(estRaised.visible).toBe(false);
      expect(estStructGroup.visible).toBe(false);

      bundle.setConfidenceVisible(false);
      expect(estRaised.visible).toBe(true);
      expect(estStructGroup.visible).toBe(true);

      const cam = new THREE.OrthographicCamera(-150, 150, 150, -150, 0.1, 100);
      cam.position.set(0, 50, 50);
      cam.lookAt(0, 0, 50);
      cam.updateMatrixWorld(true);
      bundle.group.updateMatrixWorld(true);
      const ray = new THREE.Raycaster();
      const ndc = (x: number, y: number, z: number) => {
        const p = new THREE.Vector3(x, y, z).project(cam);
        return new THREE.Vector2(p.x, p.y);
      };
      expect(pickFeature(ray, ndc(0, 0.2, 4.75), cam, bundle.group)).toBeNull();
      expect(pickFeature(ray, ndc(0, 0.2, 44.75), cam, bundle.group)).toEqual({
        featureId: "surf-sourced",
        featureType: "road",
      });
      expect(pickFeature(ray, ndc(0, 5.1, 64.75), cam, bundle.group)).toBeNull();
      expect(pickFeature(ray, ndc(0, -3.9, 84.75), cam, bundle.group)).toBeNull();
      expect(pickFeature(ray, ndc(0, 5.1, 104.75), cam, bundle.group)).toEqual({
        featureId: "bridge-sourced-sw",
        featureType: "road",
      });
    } finally {
      bundle.dispose();
      mat.dispose();
    }
  });

  it("clips same-deck bridge and tunnel sidewalks against crossing carriageways and merges inferred structure sidewalks into one batch", () => {
    const mkBridgeRoad = (
      localId: string,
      points: [number, number][],
      quality: QualityStatus,
      options?: {
        structure?: "surface" | "bridge";
        elevationLayer?: number;
        baseElevation?: number;
      },
    ): RoadSegment => ({
      localId,
      polylineENU: points,
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: options?.elevationLayer ?? 1,
      ...(options?.structure !== undefined ? { structure: options.structure } : {}),
      baseElevation: options?.baseElevation ?? 5,
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only" },
      attributes: {
        sidewalkWidths: { source: "osm", quality },
      },
    });

    const triangleContainsXZ = (
      px: number,
      pz: number,
      ax: number,
      az: number,
      bx: number,
      bz: number,
      cx: number,
      cz: number,
    ) => {
      const s1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
      const s2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
      const s3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
      return !((s1 < -1e-5 || s2 < -1e-5 || s3 < -1e-5) && (s1 > 1e-5 || s2 > 1e-5 || s3 > 1e-5));
    };

    const meshCoversXZ = (root: THREE.Object3D, px: number, pz: number): boolean => {
      let covered = false;
      root.traverse((obj) => {
        if (covered || !(obj instanceof THREE.Mesh)) return;
        const pos = obj.geometry.attributes["position"];
        if (!pos) return;
        for (let i = 0; i + 2 < pos.count; i += 3) {
          if (
            triangleContainsXZ(
              px,
              pz,
              pos.getX(i),
              pos.getZ(i),
              pos.getX(i + 1),
              pos.getZ(i + 1),
              pos.getX(i + 2),
              pos.getZ(i + 2),
            )
          ) {
            covered = true;
            return;
          }
        }
      });
      return covered;
    };

    const crossWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: false },
      roads: [
        mkBridgeRoad(
          "bridge-ew",
          [
            [-20, 0],
            [20, 0],
          ],
          "source_only",
          { structure: "bridge", elevationLayer: 1, baseElevation: 5 },
        ),
        mkBridgeRoad(
          "bridge-ns",
          [
            [0, -20],
            [0, 20],
          ],
          "source_only",
          { structure: "bridge", elevationLayer: 1, baseElevation: 5 },
        ),
        mkBridgeRoad(
          "split-w",
          [
            [80, 0],
            [100, 0],
          ],
          "inferred",
          { elevationLayer: 1, baseElevation: 5 },
        ),
        mkBridgeRoad(
          "split-e",
          [
            [100, 0],
            [120, 0],
          ],
          "inferred",
          { elevationLayer: 1, baseElevation: 5 },
        ),
        mkBridgeRoad(
          "split-n",
          [
            [100, -20],
            [100, 0],
          ],
          "inferred",
          { elevationLayer: 1, baseElevation: 5 },
        ),
        mkBridgeRoad(
          "split-s",
          [
            [100, 0],
            [100, 20],
          ],
          "inferred",
          { elevationLayer: 1, baseElevation: 5 },
        ),
        mkBridgeRoad(
          "overpass-ew",
          [
            [-20, 180],
            [20, 180],
          ],
          "inferred",
          { structure: "bridge", elevationLayer: 1, baseElevation: 5 },
        ),
        mkBridgeRoad(
          "underpass-ns",
          [
            [0, 160],
            [0, 200],
          ],
          "inferred",
          { structure: "surface", elevationLayer: 0, baseElevation: 0.02 },
        ),
      ],
      buildings: [],
      lots: [],
    };

    const idx = createRoadSurfaceIndex(crossWorld);
    expect(sampleBridgeSidewalkElevation(idx, 0, 4.75, 5, 1)).toBeNull();
    expect(sampleBridgeSidewalkElevation(idx, 0, -4.75, 5, 1)).toBeNull();
    expect(sampleBridgeSidewalkElevation(idx, 4.75, 0, 5, 1)).toBeNull();
    expect(sampleBridgeSidewalkElevation(idx, -4.75, 0, 5, 1)).toBeNull();
    expect(sampleBridgeSidewalkElevation(idx, 10, 4.75, 5, 1)).toBeCloseTo(5.1, 3);
    expect(sampleBridgeSidewalkElevation(idx, -10, -4.75, 5, 1)).toBeCloseTo(5.1, 3);
    expect(sampleBridgeSidewalkElevation(idx, 4.75, 10, 5, 1)).toBeCloseTo(5.1, 3);
    expect(sampleBridgeSidewalkElevation(idx, 100, 4.75, 5, 1, true)).toBeNull();
    expect(sampleBridgeSidewalkElevation(idx, 104.75, 0, 5, 1, true)).toBeNull();
    expect(sampleBridgeSidewalkElevation(idx, 112, 4.75, 5, 1, true)).toBeCloseTo(5.1, 3);
    expect(sampleBridgeSidewalkElevation(idx, 0, 184.75, 5, 1, true)).toBeCloseTo(5.1, 3);

    const mat = new THREE.MeshStandardMaterial();
    const bundle = buildWorldMeshes(crossWorld, () => mat);
    try {
      const ewGroup = bundle.layers.roads.getObjectByName("road:bridge-ew")!;
      const nsGroup = bundle.layers.roads.getObjectByName("road:bridge-ns")!;
      const ewSidewalkLeft = ewGroup.children[1]!;
      const ewSidewalkRight = ewGroup.children[2]!;
      const nsSidewalkLeft = nsGroup.children[1]!;
      const nsSidewalkRight = nsGroup.children[2]!;
      expect(meshCoversXZ(ewSidewalkLeft, 0, 4.75)).toBe(false);
      expect(meshCoversXZ(ewSidewalkLeft, 10, 4.75)).toBe(true);
      expect(meshCoversXZ(ewSidewalkRight, 0, -4.75)).toBe(false);
      expect(meshCoversXZ(ewSidewalkRight, -10, -4.75)).toBe(true);
      expect(meshCoversXZ(nsSidewalkLeft, -4.75, 0)).toBe(false);
      expect(meshCoversXZ(nsSidewalkLeft, -4.75, 10)).toBe(true);
      expect(meshCoversXZ(nsSidewalkRight, 4.75, 0)).toBe(false);
      expect(meshCoversXZ(nsSidewalkRight, 4.75, 10)).toBe(true);

      const estGroup = bundle.layers.roads.getObjectByName(
        "estimated-structure-sidewalks",
      ) as THREE.Group;
      expect(estGroup).toBeInstanceOf(THREE.Group);
      // 4 split-arm bridges + 1 overpass (10 sides) collapse into 1 draw call on one shared material.
      expect(estGroup.children).toHaveLength(1);
      expect(meshCoversXZ(estGroup, 100, 4.75)).toBe(false);
      expect(meshCoversXZ(estGroup, 104.75, 0)).toBe(false);
      expect(meshCoversXZ(estGroup, 112, 4.75)).toBe(true);
      expect(meshCoversXZ(estGroup, 0, 184.75)).toBe(true);

      bundle.setConfidenceVisible(true);
      expect(estGroup.visible).toBe(false);
      bundle.setConfidenceVisible(false);
      expect(estGroup.visible).toBe(true);
    } finally {
      bundle.dispose();
      mat.dispose();
    }
  });

  it("clips same-road hairpin bridge and tunnel sidewalks against their own return carriageways and coplanar sidewalks", () => {
    const mkHairpin = (
      localId: string,
      structure: "bridge" | "tunnel",
      spacingMetres: number,
    ): RoadSegment => ({
      localId,
      polylineENU: [
        [0, 0],
        [20, 0],
        [20, spacingMetres],
        [0, spacingMetres],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 2,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: structure === "bridge" ? 1 : -1,
      structure,
      baseElevation: structure === "bridge" ? 5 : -4,
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only" },
      attributes: {
        sidewalkWidths: { source: "osm", quality: "source_only" },
      },
    });

    const hairpinRoads: RoadSegment[] = [
      mkHairpin("hairpin-bridge-tight", "bridge", 2),
      {
        ...mkHairpin("hairpin-tunnel-wide", "tunnel", 3.5),
        polylineENU: [
          [100, 0],
          [120, 0],
          [120, 3.5],
          [100, 3.5],
        ],
      },
    ];
    const pieces = planStructureSidewalks(hairpinRoads);
    const bridgePieces = pieces.filter((p) => p.roadId === "hairpin-bridge-tight");
    const tunnelPieces = pieces.filter((p) => p.roadId === "hairpin-tunnel-wide");
    expect(bridgePieces.length).toBeGreaterThan(0);
    expect(tunnelPieces.length).toBeGreaterThan(0);

    for (const road of hairpinRoads) {
      const roadPieces = pieces.filter((p) => p.roadId === road.localId);
      const swTris: PolygonGeometry[] = [];
      for (const piece of roadPieces) {
        for (const [a, b, c] of piece.triangles) {
          swTris.push({ type: "Polygon", coordinates: [[a, b, c, a]] });
        }
      }
      const half = road.carriagewayWidth! / 2;
      const left = offsetPolyline(road.polylineENU, half);
      const right = offsetPolyline(road.polylineENU, -half);
      const cwTris: PolygonGeometry[] = [];
      for (let i = 0; i < road.polylineENU.length - 1; i += 1) {
        for (const { triangles } of ribbonQuadToTriangulatedPolygons(
          left[i]!,
          left[i + 1]!,
          right[i + 1]!,
          right[i]!,
        )) {
          for (const [a, b, c] of triangles) {
            cwTris.push({ type: "Polygon", coordinates: [[a, b, c, a]] });
          }
        }
      }
      for (const swTri of swTris) {
        for (const cwTri of cwTris) {
          expect(polygonsHaveAreaOverlap(swTri, cwTri)).toBe(false);
        }
      }
      for (let i = 0; i < swTris.length; i += 1) {
        for (let j = i + 1; j < swTris.length; j += 1) {
          expect(polygonsHaveAreaOverlap(swTris[i]!, swTris[j]!)).toBe(false);
        }
      }
    }
  });

  it("keeps sourced surface sidewalks uncovered when overlapped by inferred bridge sidewalks and preserves coverage in confidence mode", () => {
    const mixedWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: false },
      roads: [
        {
          localId: "surf-sourced-main",
          polylineENU: [
            [-20, 0],
            [20, 0],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: { source: "osm", quality: "source_only" },
          attributes: {
            sidewalkWidths: { source: "osm", quality: "source_only" },
          },
        },
        {
          localId: "bridge-inferred-low",
          polylineENU: [
            [-20, 10.5],
            [20, 10.5],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          elevationLayer: 1,
          structure: "bridge",
          baseElevation: 0.5,
          direction: "both",
          surface: "asphalt",
          provenance: { source: "osm", quality: "source_only" },
          attributes: {
            sidewalkWidths: { source: "osm", quality: "inferred" },
          },
        },
      ],
      buildings: [],
      lots: [],
    };

    const raised = planRaisedSidewalks(mixedWorld);
    const surfRuns = raised.runs.filter(
      (r) => r.roadId === "surf-sourced-main" && r.origin === "source",
    );
    expect(surfRuns.length).toBeGreaterThanOrEqual(2);
    const southSurfRun = surfRuns.find((r) => Math.abs(r.points[0]!.inner[1] - 4) < 0.1)!;
    const southLength = Math.hypot(
      southSurfRun.points.at(-1)!.inner[0] - southSurfRun.points[0]!.inner[0],
      southSurfRun.points.at(-1)!.inner[1] - southSurfRun.points[0]!.inner[1],
    );
    expect(southLength).toBeCloseTo(40, 2);

    const structurePieces = getCachedStructureSidewalks(mixedWorld);
    const srcPoly: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [-20, 4],
          [20, 4],
          [20, 5.5],
          [-20, 5.5],
          [-20, 4],
        ],
      ],
    };
    for (const piece of structurePieces) {
      expect(polygonsHaveAreaOverlap(piece.polygon, srcPoly)).toBe(false);
    }

    const triangleContainsXZ = (
      px: number,
      pz: number,
      ax: number,
      az: number,
      bx: number,
      bz: number,
      cx: number,
      cz: number,
    ) => {
      const s1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
      const s2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
      const s3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
      return !((s1 < -1e-5 || s2 < -1e-5 || s3 < -1e-5) && (s1 > 1e-5 || s2 > 1e-5 || s3 > 1e-5));
    };
    const meshCoversXZ = (root: THREE.Object3D, px: number, pz: number): boolean => {
      let covered = false;
      root.traverse((obj) => {
        if (covered || !(obj instanceof THREE.Mesh)) return;
        const pos = obj.geometry.attributes["position"];
        if (!pos) return;
        for (let i = 0; i + 2 < pos.count; i += 3) {
          if (
            triangleContainsXZ(
              px,
              pz,
              pos.getX(i),
              pos.getZ(i),
              pos.getX(i + 1),
              pos.getZ(i + 1),
              pos.getX(i + 2),
              pos.getZ(i + 2),
            )
          ) {
            covered = true;
            return;
          }
        }
      });
      return covered;
    };

    const mat = new THREE.MeshStandardMaterial();
    const bundle = buildWorldMeshes(mixedWorld, () => mat);
    try {
      const sourceRaised = bundle.layers.roads.getObjectByName(
        "raised-sidewalks:source",
      ) as THREE.Mesh;
      const estStructGroup = bundle.layers.roads.getObjectByName(
        "estimated-structure-sidewalks",
      ) as THREE.Group;
      expect(sourceRaised).toBeInstanceOf(THREE.Mesh);
      expect(estStructGroup).toBeInstanceOf(THREE.Group);

      expect(meshCoversXZ(sourceRaised, 0, 5.25)).toBe(true);
      expect(meshCoversXZ(estStructGroup, 0, 5.25)).toBe(false);
      expect(meshCoversXZ(estStructGroup, 0, 5.8)).toBe(true);

      bundle.setConfidenceVisible(true);
      expect(sourceRaised.visible).toBe(true);
      expect(estStructGroup.visible).toBe(false);
      expect(meshCoversXZ(sourceRaised, 0, 5.25)).toBe(true);
    } finally {
      bundle.dispose();
      mat.dispose();
    }
  });

  it("clips bridge and tunnel sidewalks against intersecting building volumes in both rendering and elevation sampling", () => {
    const prov = {
      source: "osm" as const,
      quality: "source_only" as const,
      sourceNamespace: "test-structure-building-clip",
    };
    const rect = (x0: number, z0: number, x1: number, z1: number): PolygonGeometry => ({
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
    const lPoly: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [-10, 2.5],
          [0, 2.5],
          [0, 4.2],
          [4, 4.2],
          [4, 8],
          [-10, 8],
          [-10, 2.5],
        ],
      ],
    };
    const clearanceWorld: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: false },
      roads: [
        {
          localId: "bridge-bldg-clip",
          polylineENU: [
            [-30, 0],
            [30, 0],
          ],
          connectorIds: [],
          roadClass: "primary",
          carriagewayWidth: 4,
          sidewalkWidths: [2, 0],
          elevationLayer: 1,
          structure: "bridge",
          direction: "both",
          surface: "asphalt",
          baseElevation: 5.0,
          provenance: prov,
          attributes: { sidewalkWidths: { source: "osm", quality: "source_only" } },
        },
      ],
      buildings: [
        {
          localId: "colliding-l-bldg",
          geometry: lPoly,
          footprintKind: "footprint",
          wallHeight: 10,
          roofType: "flat",
          provenance: prov,
          attributes: { wallHeight: { source: "osm", quality: "source_only" } },
        },
        {
          localId: "low-under-bldg",
          geometry: rect(5, 2.2, 10, 4),
          footprintKind: "footprint",
          wallHeight: 3,
          roofType: "flat",
          provenance: prov,
          attributes: { wallHeight: { source: "osm", quality: "source_only" } },
        },
        {
          localId: "high-skybridge-bldg",
          geometry: rect(15, 2.2, 20, 4),
          footprintKind: "footprint",
          baseElevation: 10,
          wallHeight: 4,
          roofType: "flat",
          provenance: prov,
          attributes: { wallHeight: { source: "osm", quality: "source_only" } },
        },
        {
          localId: "pitched-roof-bldg",
          geometry: rect(-24, 2.4, -16, 8.4),
          footprintKind: "footprint",
          wallHeight: 4,
          roofType: "gabled",
          roofHeight: 3,
          provenance: prov,
          attributes: {
            wallHeight: { source: "osm", quality: "source_only" },
            roofHeight: { source: "osm", quality: "source_only" },
          },
        },
      ],
      lots: [],
    };

    const pieces = getCachedStructureSidewalks(clearanceWorld);
    expect(pieces.length).toBeGreaterThan(0);
    for (const piece of pieces) {
      expect(polygonsHaveAreaOverlap(piece.polygon, lPoly)).toBe(false);
    }

    const surfIdx = createRoadSurfaceIndex(clearanceWorld);
    // Inside colliding L-shaped building [0..10m] intersecting bridge sidewalk (z in [2, 4]): clipped cleanly.
    expect(sampleBridgeSidewalkElevation(surfIdx, -5, 3.2, 5.0, 1)).toBeNull();
    expect(sampleRoadSurfaceElevation(surfIdx, -5, 3.2, 5.0, 1, false)).toBeNull();
    // Sidewalk corridor immediately south of the colliding building at (-5, 2.2) remains walkable at 5.1.
    expect(sampleBridgeSidewalkElevation(surfIdx, -5, 2.2, 5.0, 1)).toBeCloseTo(5.1, 6);
    // Low building below bridge deck [0..3m] and overhead building [10..14m] leave bridge sidewalk intact.
    expect(sampleBridgeSidewalkElevation(surfIdx, 7.5, 3.0, 5.0, 1)).toBeCloseTo(5.1, 6);
    expect(sampleBridgeSidewalkElevation(surfIdx, 17.5, 3.0, 5.0, 1)).toBeCloseTo(5.1, 6);
    // Gabled roof building (wall=4m, roof=3m -> at y=5.0 sliced 1/3 inward along 6m width => z >= 3.4): clipped inside y=5.0 slice, clear at z=2.9.
    expect(sampleBridgeSidewalkElevation(surfIdx, -20, 3.8, 5.0, 1)).toBeNull();
    expect(sampleBridgeSidewalkElevation(surfIdx, -20, 2.9, 5.0, 1)).toBeCloseTo(5.1, 6);

    const meshCoversXZ = (root: THREE.Object3D, px: number, pz: number): boolean => {
      let covered = false;
      root.traverse((obj) => {
        if (covered || !(obj instanceof THREE.Mesh)) return;
        const pos = obj.geometry.attributes["position"];
        if (!pos) return;
        for (let i = 0; i + 2 < pos.count; i += 3) {
          const ax = pos.getX(i);
          const az = pos.getZ(i);
          const bx = pos.getX(i + 1);
          const bz = pos.getZ(i + 1);
          const cx = pos.getX(i + 2);
          const cz = pos.getZ(i + 2);
          const s1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
          const s2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
          const s3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
          if (!(
            (s1 < -1e-5 || s2 < -1e-5 || s3 < -1e-5) &&
            (s1 > 1e-5 || s2 > 1e-5 || s3 > 1e-5)
          )) {
            covered = true;
            return;
          }
        }
      });
      return covered;
    };

    const mat = new THREE.MeshStandardMaterial();
    const bundle = buildWorldMeshes(clearanceWorld, () => mat);
    try {
      const roadGroup = bundle.layers.roads;
      expect(meshCoversXZ(roadGroup, -5, 3.2)).toBe(false);
      expect(meshCoversXZ(roadGroup, -20, 3.8)).toBe(false);
      expect(meshCoversXZ(roadGroup, -5, 2.2)).toBe(true);
      expect(meshCoversXZ(roadGroup, 7.5, 3.0)).toBe(true);
      expect(meshCoversXZ(roadGroup, 17.5, 3.0)).toBe(true);
    } finally {
      bundle.dispose();
      mat.dispose();
    }
  });

  it("clips low bridge sidewalks overhanging ground carriageways while keeping clear spans", () => {
    const prov = { source: "osm" as const, quality: "source_only" as const };
    const mkParallelWorld = (bridgeBaseY: number): WorldData => ({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: false },
      roads: [
        {
          localId: "ground-road",
          polylineENU: [
            [-20, 0],
            [20, 0],
          ],
          connectorIds: [],
          roadClass: "residential",
          carriagewayWidth: 6,
          sidewalkWidths: [0, 0],
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: prov,
          attributes: { sidewalkWidths: { source: "osm", quality: "source_only" } },
        },
        {
          localId: "parallel-bridge",
          polylineENU: [
            [-20, 7],
            [20, 7],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: 6,
          sidewalkWidths: [1.5, 1.5],
          elevationLayer: 1,
          structure: "bridge",
          baseElevation: bridgeBaseY,
          direction: "both",
          surface: "asphalt",
          provenance: prov,
          attributes: { sidewalkWidths: { source: "osm", quality: "source_only" } },
        },
      ],
      buildings: [],
      lots: [],
    });

    const groundCarriagewayPoly: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [-20, -3],
          [20, -3],
          [20, 3],
          [-20, 3],
          [-20, -3],
        ],
      ],
    };

    const meshHasTriangleAboveYAtXZ = (
      root: THREE.Object3D,
      px: number,
      pz: number,
      minY: number,
    ): boolean => {
      let found = false;
      root.traverse((obj) => {
        if (found || !(obj instanceof THREE.Mesh)) return;
        const pos = obj.geometry.attributes["position"];
        if (!pos) return;
        for (let i = 0; i + 2 < pos.count; i += 3) {
          const avgY = (pos.getY(i) + pos.getY(i + 1) + pos.getY(i + 2)) / 3;
          if (avgY <= minY) continue;
          const ax = pos.getX(i);
          const az = pos.getZ(i);
          const bx = pos.getX(i + 1);
          const bz = pos.getZ(i + 1);
          const cx = pos.getX(i + 2);
          const cz = pos.getZ(i + 2);
          const s1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
          const s2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
          const s3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
          if (!(
            (s1 < -1e-5 || s2 < -1e-5 || s3 < -1e-5) &&
            (s1 > 1e-5 || s2 > 1e-5 || s3 > 1e-5)
          )) {
            found = true;
            return;
          }
        }
      });
      return found;
    };

    const lowWorld = mkParallelWorld(1.0);
    const lowPieces = getCachedStructureSidewalks(lowWorld);
    expect(lowPieces.length).toBeGreaterThan(0);
    for (const piece of lowPieces) {
      expect(polygonsHaveAreaOverlap(piece.polygon, groundCarriagewayPoly)).toBe(false);
    }
    const lowSurfIdx = createRoadSurfaceIndex(lowWorld);
    expect(sampleBridgeSidewalkElevation(lowSurfIdx, 0, 2.75, 1.0, 1)).toBeNull();
    expect(sampleBridgeSidewalkElevation(lowSurfIdx, 0, 3.5, 1.0, 1)).toBeCloseTo(1.1, 6);

    const lowMat = new THREE.MeshStandardMaterial();
    const lowBundle = buildWorldMeshes(lowWorld, () => lowMat);
    try {
      expect(meshHasTriangleAboveYAtXZ(lowBundle.layers.roads, 0, 2.75, 0.5)).toBe(false);
      expect(meshHasTriangleAboveYAtXZ(lowBundle.layers.roads, 0, 3.5, 0.5)).toBe(true);
    } finally {
      lowBundle.dispose();
      lowMat.dispose();
    }

    const clearWorld = mkParallelWorld(5.0);
    const clearSurfIdx = createRoadSurfaceIndex(clearWorld);
    expect(sampleBridgeSidewalkElevation(clearSurfIdx, 0, 2.75, 5.0, 1)).toBeCloseTo(5.1, 6);
    expect(sampleBridgeSidewalkElevation(clearSurfIdx, 0, 3.5, 5.0, 1)).toBeCloseTo(5.1, 6);

    const clearMat = new THREE.MeshStandardMaterial();
    const clearBundle = buildWorldMeshes(clearWorld, () => clearMat);
    try {
      expect(meshHasTriangleAboveYAtXZ(clearBundle.layers.roads, 0, 2.75, 4.5)).toBe(true);
    } finally {
      clearBundle.dispose();
      clearMat.dispose();
    }
  });

  it("prevents shallow tunnel sidewalks and carriageways from overlapping raised surface sidewalks while keeping deep tunnels clear", () => {
    const prov = { source: "osm" as const, quality: "source_only" as const };
    const mkSurfaceVsTunnelWorld = (
      tunnelBaseElevation: number,
      tunnelCenterZ: number,
      tunnelCarriagewayWidth: number,
      tunnelSidewalkWidths: [number, number],
    ): WorldData => ({
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: false },
      roads: [
        {
          localId: "surface-road",
          polylineENU: [
            [-20, 0],
            [20, 0],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: 8,
          sidewalkWidths: [1.5, 1.5],
          elevationLayer: 0,
          structure: "surface",
          baseElevation: 0.02,
          direction: "both",
          surface: "asphalt",
          provenance: prov,
          attributes: { sidewalkWidths: { source: "osm", quality: "source_only" } },
        },
        {
          localId: "parallel-tunnel",
          polylineENU: [
            [-20, tunnelCenterZ],
            [20, tunnelCenterZ],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: tunnelCarriagewayWidth,
          sidewalkWidths: tunnelSidewalkWidths,
          elevationLayer: -1,
          structure: "tunnel",
          baseElevation: tunnelBaseElevation,
          direction: "both",
          surface: "asphalt",
          provenance: prov,
          attributes: { sidewalkWidths: { source: "osm", quality: "source_only" } },
        },
      ],
      buildings: [],
      lots: [],
    });

    const runQuadToPoly = (
      run: RaisedSidewalkPlan["runs"][number],
      idx: number,
    ): PolygonGeometry => {
      const p0 = run.points[idx]!;
      const p1 = run.points[idx + 1]!;
      const pt = (p: readonly [number, number]): [number, number] => [p[0], p[1]];
      return {
        type: "Polygon",
        coordinates: [[pt(p0.inner), pt(p1.inner), pt(p1.outer), pt(p0.outer), pt(p0.inner)]],
      };
    };

    const southSurfaceRunLength = (plan: RaisedSidewalkPlan): number => {
      const south = plan.runs.find(
        (r) => r.roadId === "surface-road" && Math.abs(r.points[0]!.inner[1] - 4) < 0.1,
      );
      if (!south) return 0;
      return Math.hypot(
        south.points.at(-1)!.inner[0] - south.points[0]!.inner[0],
        south.points.at(-1)!.inner[1] - south.points[0]!.inner[1],
      );
    };

    // 1. Shallow tunnel (-0.05 m) with sourced [1.5, 1.5] sidewalks 10.5 m from surface road: tunnel sidewalk overlaps surface south corridor [5, 5.5] at +0.05 m.
    const shallowTunnelSwWorld = mkSurfaceVsTunnelWorld(-0.05, 10.5, 8, [1.5, 1.5]);
    const shallowTunnelPieces = getCachedStructureSidewalks(shallowTunnelSwWorld);
    expect(shallowTunnelPieces.length).toBeGreaterThan(0);
    const shallowRaised = planRaisedSidewalks(shallowTunnelSwWorld);
    for (const run of shallowRaised.runs) {
      for (let i = 0; i < run.points.length - 1; i += 1) {
        const runPoly = runQuadToPoly(run, i);
        for (const piece of shallowTunnelPieces) {
          expect(polygonsHaveAreaOverlap(runPoly, piece.polygon)).toBe(false);
        }
      }
    }

    // 2. Deep tunnel (-5.0 m) leaves surface south sidewalk completely unclipped (40 m).
    const deepTunnelSwWorld = mkSurfaceVsTunnelWorld(-5.0, 10.5, 8, [1.5, 1.5]);
    const deepRaised = planRaisedSidewalks(deepTunnelSwWorld);
    expect(southSurfaceRunLength(deepRaised)).toBeCloseTo(40, 2);

    // 3. Shallow tunnel carriageway (-0.05 m, width 6 at z=8 => [5, 11]) blocks surface south sidewalk [4, 5.5]; deep (-5.0 m) leaves it intact.
    const shallowCwRaised = planRaisedSidewalks(mkSurfaceVsTunnelWorld(-0.05, 8, 6, [0, 0]));
    expect(southSurfaceRunLength(shallowCwRaised)).toBe(0);
    const deepCwRaised = planRaisedSidewalks(mkSurfaceVsTunnelWorld(-5.0, 8, 6, [0, 0]));
    expect(southSurfaceRunLength(deepCwRaised)).toBeCloseTo(40, 2);
  });

  it("deduplicates consecutive bend vertices so raised sidewalks never overlap rendered carriageway asphalt", () => {
    const prov = SYNTHETIC_NEIGHBORHOOD.roads[0]!.provenance;
    const dupPolyline: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 0],
      [10, 10],
    ];
    const cleanPolyline: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 10],
    ];

    const dupOffset = offsetPolyline(dupPolyline, 3);
    const cleanOffset = offsetPolyline(cleanPolyline, 3);
    expect(dupOffset).toHaveLength(4);
    expect(dupOffset[1]).toEqual(cleanOffset[1]);
    expect(dupOffset[2]).toEqual(cleanOffset[1]);

    const mkBendWorld = (polylineENU: [number, number][]): WorldData => ({
      ...SYNTHETIC_NEIGHBORHOOD,
      buildings: [],
      lots: [],
      roads: [
        {
          localId: "bend-road",
          roadClass: "secondary",
          carriagewayWidth: 6,
          elevationLayer: 0,
          sidewalkWidths: [2, 2],
          connectorIds: [],
          direction: "both",
          polylineENU,
          provenance: prov,
        },
        {
          localId: "side-road",
          roadClass: "residential",
          carriagewayWidth: 2,
          elevationLayer: 0,
          sidewalkWidths: [2, 2],
          connectorIds: [],
          direction: "both",
          polylineENU: [
            [4, 2.2],
            [12, 2.2],
          ],
          provenance: prov,
        },
      ],
    });

    const dupWorld = mkBendWorld(dupPolyline);
    const cleanWorld = mkBendWorld(cleanPolyline);
    const extractCarriagewayPolys = (world: WorldData): PolygonGeometry[] => {
      const matFactory = () => new THREE.MeshStandardMaterial();
      const bundle = buildWorldMeshes(world, matFactory);
      try {
        const roadGroup = bundle.layers.roads.getObjectByName("road:bend-road");
        expect(roadGroup).toBeDefined();
        const mesh = roadGroup?.children[0] as THREE.Mesh | undefined;
        expect(mesh).toBeInstanceOf(THREE.Mesh);
        const pos = mesh!.geometry.getAttribute("position");
        const index = mesh!.geometry.getIndex();
        const polys: PolygonGeometry[] = [];
        const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
        for (let t = 0; t < triCount; t += 1) {
          const i0 = index ? index.getX(t * 3) : t * 3;
          const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
          const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
          const p0: [number, number] = [pos.getX(i0), pos.getZ(i0)];
          const p1: [number, number] = [pos.getX(i1), pos.getZ(i1)];
          const p2: [number, number] = [pos.getX(i2), pos.getZ(i2)];
          polys.push({ type: "Polygon", coordinates: [[p0, p1, p2, p0]] });
        }
        return polys;
      } finally {
        bundle.dispose();
      }
    };

    const dupTris = extractCarriagewayPolys(dupWorld);
    const cleanTris = extractCarriagewayPolys(cleanWorld);
    expect(dupTris.length).toBeGreaterThan(0);
    expect(cleanTris.length).toBeGreaterThan(0);
    const dupArea = dupTris.reduce((sum, p) => sum + surfaceArea(p), 0);
    const cleanArea = cleanTris.reduce((sum, p) => sum + surfaceArea(p), 0);
    expect(dupArea).toBeGreaterThan(0);
    expect(cleanArea).toBeGreaterThan(0);
    expect(dupArea).toBeCloseTo(cleanArea, 6);

    const raised = planRaisedSidewalks(dupWorld);
    expect(raised.runs.length).toBeGreaterThan(0);
    for (const run of raised.runs) {
      for (let i = 0; i < run.points.length - 1; i += 1) {
        const p0 = run.points[i]!;
        const p1 = run.points[i + 1]!;
        const runPoly: PolygonGeometry = {
          type: "Polygon",
          coordinates: [
            [
              [p0.inner[0], p0.inner[1]],
              [p1.inner[0], p1.inner[1]],
              [p1.outer[0], p1.outer[1]],
              [p0.outer[0], p0.outer[1]],
              [p0.inner[0], p0.inner[1]],
            ],
          ],
        };
        for (const cwTri of dupTris) {
          expect(polygonsHaveAreaOverlap(runPoly, cwTri)).toBe(false);
        }
      }
    }
  });
});

it("sidewalk mesh spans retain width, height, seam and direction changes", () => {
  const row = (x: number) => ({
    inner: [x, 0] as const,
    curb: [x, 1] as const,
    outer: [x, 2] as const,
    topY: 1,
  });
  const a = row(0),
    mid = row(1),
    b = row(2),
    end = row(3);
  expect(sidewalkMeshPoints([a, mid, b, end])).toEqual([a, end]);
  for (const anchor of [
    { ...mid, curb: [1, 1.1] as const },
    { ...mid, inner: [1, 0.2] as const },
    { ...mid, outer: [1, 2.1] as const },
    { ...mid, topY: 1.1 },
    { ...mid, seamProfile: [] },
    row(3),
    row(0),
  ]) {
    expect(sidewalkMeshPoints([a, anchor, b])).toEqual([a, anchor, b]);
  }
});
