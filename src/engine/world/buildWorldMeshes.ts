import { addFocalCrossings } from "./focalCrossings";
import { JUNCTION_LANES } from "@/world/enrichment/boulevard";
import { FOCAL_HOME_ID, HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { planFocalHome } from "./focalHome";
import {
  createMetricExtrudeUVGenerator,
  paintExtrudedShellColors,
  unpackHouseGeometry,
  type PackedHouseGeometry,
} from "./houseGeometry";
import { createHouseMaterialSet } from "./houseMaterials";
import {
  buildNeighborhoodHouses,
  saigonWallColorFor,
  type PackedNeighborhoodLayout,
} from "./neighborhoodHouses";
import { addStorefrontJoinery, bakeStreetBatch } from "./storefrontJoinery";
import { finishAsphalt, streetCanopies, type StreetCanopy } from "./streetWeather";
import type { TrafficSignalPhase } from "@/engine/life/simulation";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { FEATURE_PICK_LAYER } from "@/engine/interaction/featurePicking";
import { planFocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { alignStreetFacades } from "@/world/enrichment/streetSetbacks";
import type { MassingPlan, PlannedMassingItem } from "@/world/enrichment/planMassing";
import type {
  MassingFacadePlan,
  PlannedFacadeInstance,
} from "@/world/enrichment/planMassingFacades";
import { infillItemFrame, type UrbanInfillPlan } from "@/world/enrichment/planUrbanInfill";
import {
  isAxisAlignedRectangle,
  polygonsOf,
  ringWithoutClosure,
  signedRingArea,
  surfaceCentroid,
  surfacePartitionCovers,
} from "@/world/geometry";
import type {
  Building,
  FrontageCandidate,
  Position2,
  RoadSegment,
  RoofType,
  SurfaceGeometry,
  WorldData,
} from "@/world/schema";
import { assessWallHeight } from "@/world/wallHeight";
import { confidenceColor } from "@/engine/confidence/wallConfidence";
import {
  BUILDING_DISPLAY_NAMES,
  ROAD_DISPLAY_NAMES,
  homeFootwayLabel,
} from "@/world/neighborhoodLabels";
import {
  createBuildingLabelBatches,
  type BuildingLabelInput,
  type BuildingLabelBatchResult,
} from "@/engine/world/buildingLabels";
import type { PlanLabelView } from "../view/planHud";
import {
  HANDCRAFTED_FOCAL_BUILDING_IDS,
  createFocalStreetscape,
  type FocalStreetscapeBundle,
} from "@/engine/world/focalStreetscape";
import { createWorldNightWindows } from "@/engine/world/nightIllumination";
import {
  computeRoadJunctionHulls,
  dedupeConsecutivePolylinePoints,
  getCachedRaisedSidewalks,
  getCachedStructureSidewalks,
  isDeeplyImmutableWorld,
  offsetPolyline,
  planProceduralStreetTrim,
  raisedSidewalkPointPosAt,
  raisedSidewalkPointTopYAt,
  raisedSidewalkSegmentStrips,
  resolveRoadSurfaceStyle,
  ribbonQuadToTriangulatedPolygons,
  roadSurfaceRenderElevation,
  STREET_TRIM_MATERIALS,
  type ProceduralStreetTrimKind,
  type ProceduralStreetTrimPlan,
  type RaisedSidewalkPlan,
  type RaisedSidewalkPoint,
  type RaisedSidewalkRun,
  type StreetTrimQuad,
  type StructureSidewalkPiece,
} from "@/engine/world/streetStyling";

type Disposable = { dispose: () => void };
type LayerName = "roads" | "buildings" | "trees" | "props" | "labels";

export interface WorldMeshBundle {
  readonly canopies: StreetCanopy[];
  group: THREE.Group;
  layers: Record<LayerName, THREE.Group>;
  setLayerVisible: (layer: LayerName, visible: boolean) => void;
  setLabelLanguage: (language: "vi" | "en") => void;
  setPlanLabelScale: (metresPerPixel: number, view?: PlanLabelView) => void;
  setRoadWet: (wet: boolean) => void;
  setAtmospherePresentation: (
    season: "dry" | "wet" | null,
    night: boolean,
    minutes?: number,
  ) => void;
  setConfidenceVisible: (visible: boolean) => void;
  setSelectedFeature: (featureId: string | null) => void;
  setTrafficSignal: (phase: TrafficSignalPhase) => void;
  dispose: () => void;
}

export type MaterialFactory = (
  color: string,
  roughness?: number,
  metalness?: number,
) => THREE.MeshStandardMaterial;

function colorFor(localId: string) {
  const palette = [
    "#d9c9b4",
    "#d4c4ad",
    "#c7d4c6",
    "#d8c1a8",
    "#c9d0d6",
    "#ded2bd",
    "#e2c89c",
    "#cfe0d8",
    "#e0c3b6",
    "#d7d4be",
  ];
  let hash = 0;
  for (const character of localId) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) | 0;
  return palette[Math.abs(hash) % palette.length]!;
}

function shapeForPolygon(geometry: Extract<SurfaceGeometry, { type: "Polygon" }>) {
  const [outer, ...holes] = geometry.coordinates;
  if (!outer) throw new Error("WORLD_POLYGON_WITHOUT_OUTER_RING");
  const rawOuter = ringWithoutClosure(outer);
  const outerPoints = signedRingArea(rawOuter) > 0 ? [...rawOuter].reverse() : rawOuter;
  const shape = new THREE.Shape();
  shape.moveTo(outerPoints[0]![0], -outerPoints[0]![1]);
  outerPoints.slice(1).forEach(([x, z]) => shape.lineTo(x, -z));
  shape.closePath();
  holes.forEach((hole) => {
    const rawHole = ringWithoutClosure(hole);
    const holePoints = signedRingArea(rawHole) < 0 ? [...rawHole].reverse() : rawHole;
    const path = new THREE.Path();
    path.moveTo(holePoints[0]![0], -holePoints[0]![1]);
    holePoints.slice(1).forEach(([x, z]) => path.lineTo(x, -z));
    path.closePath();
    shape.holes.push(path);
  });
  return shape;
}

const METRIC_EXTRUDE_UV = createMetricExtrudeUVGenerator(4.2, 3.4, 4.0);

const MIN_SURFACE_DEPTH = 0.05;

function extrudeSurface(shapes: THREE.Shape | THREE.Shape[], depth: number) {
  const geometry = new THREE.ExtrudeGeometry(shapes, {
    depth,
    bevelEnabled: false,
    UVGenerator: METRIC_EXTRUDE_UV,
  });
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

function createSurfaceMeshes(
  geometry: SurfaceGeometry,
  height: number,
  baseElevation: number,
  material: THREE.Material,
  disposables: Disposable[],
  vertexColorHex?: string,
  castShadow = true,
) {
  const group = new THREE.Group();
  const depth = Math.max(height, MIN_SURFACE_DEPTH);
  for (const polygon of polygonsOf(geometry)) {
    const extruded = extrudeSurface(shapeForPolygon(polygon), depth);
    if (vertexColorHex) {
      paintExtrudedShellColors(extruded, vertexColorHex, depth);
    }
    const mesh = new THREE.Mesh(extruded, material);
    mesh.position.y = baseElevation;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    group.add(mesh);
    disposables.push(extruded);
  }
  return group;
}

function attributeSignature(geometry: THREE.BufferGeometry) {
  return `${geometry.index ? "i" : "n"}:${Object.keys(geometry.attributes).sort().join(",")}`;
}

const IDENTITY_MATRIX = new THREE.Matrix4();

function bakeWorldGeometry(mesh: THREE.Mesh, inPlace = false) {
  mesh.updateWorldMatrix(true, false);
  const isIdentity = mesh.matrixWorld.equals(IDENTITY_MATRIX);
  if (inPlace) {
    if (!isIdentity) mesh.geometry.applyMatrix4(mesh.matrixWorld);
    return mesh.geometry;
  }
  const geometry = mesh.geometry.clone();
  if (!isIdentity) geometry.applyMatrix4(mesh.matrixWorld);
  return geometry;
}

function mergeBucketKey(mesh: THREE.Mesh, material: THREE.Material) {
  return [
    material.uuid,
    mesh.castShadow ? "c" : "",
    mesh.receiveShadow ? "r" : "",
    mesh.userData["coveredByMassing"] ? "m" : "",
    attributeSignature(mesh.geometry),
  ].join("|");
}

const OFF_SCENE_PICK_PROXY_THRESHOLD = 24;

interface DetachedPickBucket {
  readonly sceneParent: THREE.Group;
  readonly pickParent: THREE.Group;
  readonly subtrees: THREE.Object3D[];
  readonly byFeatureId: Map<string, THREE.Object3D[]>;
  detached: boolean;
  promoted: THREE.Object3D[];
}

interface MergeStaticOptions {
  discardMergedSources?: boolean;
  sharedGeometries?: ReadonlySet<THREE.BufferGeometry>;
  disposedGeometries?: Set<Disposable>;
  discardedParentIds?: Set<string>;
}

function topLevelChildInLayer(layer: THREE.Group, object: THREE.Object3D): THREE.Object3D | null {
  let current: THREE.Object3D | null = object;
  while (current && current.parent !== layer) {
    current = current.parent;
  }
  return current;
}

function indexDetachedPickSubtree(bucket: DetachedPickBucket, subtree: THREE.Object3D) {
  const addKey = (id: unknown) => {
    if (typeof id !== "string") return;
    const list = bucket.byFeatureId.get(id);
    if (list) {
      if (!list.includes(subtree)) list.push(subtree);
    } else {
      bucket.byFeatureId.set(id, [subtree]);
    }
  };
  addKey(subtree.userData["featureId"]);
  addKey(subtree.userData["parentFeatureId"]);
  subtree.traverse((obj) => {
    if (obj === subtree) return;
    addKey(obj.userData["featureId"]);
    addKey(obj.userData["parentFeatureId"]);
  });
}

function appendToDetachedPickBucket(bucket: DetachedPickBucket, subtree: THREE.Object3D) {
  bucket.subtrees.push(subtree);
  indexDetachedPickSubtree(bucket, subtree);
}

function createDetachedPickBucket(
  sceneParent: THREE.Group,
  pickParent: THREE.Group,
  subtrees: THREE.Object3D[],
): DetachedPickBucket {
  const bucket: DetachedPickBucket = {
    sceneParent,
    pickParent,
    subtrees: [],
    byFeatureId: new Map<string, THREE.Object3D[]>(),
    detached: true,
    promoted: [],
  };
  for (const subtree of subtrees) {
    appendToDetachedPickBucket(bucket, subtree);
  }
  return bucket;
}

function rayIntersectsAabb(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): boolean {
  let tMin = 0;
  let tMax = Infinity;
  if (Math.abs(dx) <= 1e-12) {
    if (ox < minX || ox > maxX) return false;
  } else {
    const inv = 1 / dx;
    let t0 = (minX - ox) * inv;
    let t1 = (maxX - ox) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return false;
  }
  if (Math.abs(dy) <= 1e-12) {
    if (oy < minY || oy > maxY) return false;
  } else {
    const inv = 1 / dy;
    let t0 = (minY - oy) * inv;
    let t1 = (maxY - oy) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return false;
  }
  if (Math.abs(dz) <= 1e-12) {
    if (oz < minZ || oz > maxZ) return false;
  } else {
    const inv = 1 / dz;
    let t0 = (minZ - oz) * inv;
    let t1 = (maxZ - oz) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return false;
  }
  return tMax >= 0;
}

function surfaceBoundsXZ(geometry: SurfaceGeometry): {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
} | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let hasPts = false;
  if (geometry.type === "Polygon") {
    for (const ring of geometry.coordinates) {
      for (const pt of ring) {
        hasPts = true;
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minZ) minZ = pt[1];
        if (pt[1] > maxZ) maxZ = pt[1];
      }
    }
  } else {
    for (const poly of geometry.coordinates) {
      for (const ring of poly) {
        for (const pt of ring) {
          hasPts = true;
          if (pt[0] < minX) minX = pt[0];
          if (pt[0] > maxX) maxX = pt[0];
          if (pt[1] < minZ) minZ = pt[1];
          if (pt[1] > maxZ) maxZ = pt[1];
        }
      }
    }
  }
  return hasPts ? { minX, maxX, minZ, maxZ } : null;
}

function syncBucketAttachment(
  bucket: DetachedPickBucket | null,
  attachAll: boolean,
  selectedFeatureId: string | null,
  pickGroup: THREE.Group,
  skipCovered: boolean,
) {
  if (!bucket) return;
  if (attachAll) {
    if (bucket.detached) {
      for (const subtree of bucket.subtrees) bucket.sceneParent.add(subtree);
      bucket.detached = false;
      bucket.promoted.length = 0;
      bucket.sceneParent.matrixWorldNeedsUpdate = true;
    }
    return;
  }
  if (!bucket.detached) {
    for (const subtree of bucket.subtrees) bucket.pickParent.add(subtree);
    bucket.detached = true;
    bucket.promoted.length = 0;
    pickGroup.matrixWorldNeedsUpdate = true;
  } else if (bucket.promoted.length > 0) {
    for (const subtree of bucket.promoted) bucket.pickParent.add(subtree);
    bucket.promoted.length = 0;
    pickGroup.matrixWorldNeedsUpdate = true;
  }
  if (selectedFeatureId !== null) {
    const matches = bucket.byFeatureId.get(selectedFeatureId);
    if (matches) {
      for (const subtree of matches) {
        if (skipCovered && subtree.userData["coveredByMassing"]) continue;
        bucket.sceneParent.add(subtree);
        bucket.promoted.push(subtree);
      }
      if (bucket.promoted.length > 0) {
        bucket.sceneParent.matrixWorldNeedsUpdate = true;
        pickGroup.matrixWorldNeedsUpdate = true;
      }
    }
  }
}

function mergeStaticLayer(
  layer: THREE.Group,
  disposables: Disposable[],
  pickProxies: Set<THREE.Mesh>,
  mergedMeshes: THREE.Mesh[],
  options?: MergeStaticOptions,
) {
  const sources: THREE.Mesh[] = [];
  layer.traverse((object) => {
    if (!(object instanceof THREE.Mesh) || object instanceof THREE.InstancedMesh) return;
    if (Array.isArray(object.material) || object.userData["mergedStatic"]) return;
    sources.push(object);
  });

  const buckets = new Map<string, { material: THREE.Material; meshes: THREE.Mesh[] }>();
  for (const mesh of sources) {
    const material = mesh.material as THREE.Material;
    const key = mergeBucketKey(mesh, material);
    const bucket = buckets.get(key);
    if (bucket) bucket.meshes.push(mesh);
    else buckets.set(key, { material, meshes: [mesh] });
  }

  const discardMergedSources = Boolean(options?.discardMergedSources);
  const sharedGeometries = options?.sharedGeometries;
  const preservedParents = new Set<THREE.Object3D>();
  if (discardMergedSources) {
    for (const child of layer.children) {
      if (child.userData["nonPickable"] || child.userData["mergedStatic"]) {
        preservedParents.add(child);
        continue;
      }
      child.traverse((object) => {
        if (
          object instanceof THREE.Line ||
          object instanceof THREE.Points ||
          object instanceof THREE.Sprite ||
          object instanceof THREE.InstancedMesh
        ) {
          preservedParents.add(child);
        }
      });
    }
    for (const { meshes } of buckets.values()) {
      if (meshes.length === 1) {
        const top = topLevelChildInLayer(layer, meshes[0]!);
        if (top) preservedParents.add(top);
      }
    }
  }

  const mergedGroup = new THREE.Group();
  mergedGroup.name = "merged-static";
  mergedGroup.userData["nonPickable"] = true;
  const touchedDiscardParents = new Set<THREE.Object3D>();

  for (const [key, { material, meshes }] of buckets) {
    if (meshes.length === 1) {
      const single = meshes[0]!;
      if (single.userData["coveredByMassing"]) {
        single.layers.set(FEATURE_PICK_LAYER);
        single.userData["staticPickProxy"] = true;
        single.userData["mergeKey"] = key;
        pickProxies.add(single);
      }
      continue;
    }
    if (meshes.length < 2) continue;

    const canDiscard = meshes.map((mesh) => {
      if (!discardMergedSources) return false;
      const top = topLevelChildInLayer(layer, mesh);
      return top !== null && !preservedParents.has(top);
    });
    const baked = meshes.map((mesh, idx) => {
      const isShared = sharedGeometries?.has(mesh.geometry) ?? false;
      return bakeWorldGeometry(mesh, Boolean(canDiscard[idx]) && !isShared);
    });
    let mergedGeometry: THREE.BufferGeometry | null = null;
    try {
      mergedGeometry = mergeGeometries(baked, false);
    } catch {
      mergedGeometry = null;
    }
    for (let idx = 0; idx < baked.length; idx++) {
      const bakedGeo = baked[idx]!;
      const mesh = meshes[idx]!;
      if (mergedGeometry || bakedGeo !== mesh.geometry) {
        bakedGeo.dispose();
        if (mergedGeometry && bakedGeo === mesh.geometry) {
          options?.disposedGeometries?.add(mesh.geometry);
        }
      }
    }
    if (!mergedGeometry) continue;
    mergedGeometry.computeBoundingBox();
    mergedGeometry.computeBoundingSphere();
    const merged = new THREE.Mesh(mergedGeometry, material);
    merged.name = `merged:${material.uuid}`;
    merged.castShadow = meshes[0]!.castShadow;
    merged.receiveShadow = meshes[0]!.receiveShadow;
    merged.userData["mergedStatic"] = true;
    merged.userData["nonPickable"] = true;
    merged.userData["mergeKey"] = key;
    if (meshes[0]!.userData["coveredByMassing"]) {
      merged.userData["coveredByMassing"] = true;
      merged.visible = false;
    }
    mergedGroup.add(merged);
    disposables.push(mergedGeometry);
    mergedMeshes.push(merged);
    for (let idx = 0; idx < meshes.length; idx++) {
      const mesh = meshes[idx]!;
      if (canDiscard[idx]) {
        const top = topLevelChildInLayer(layer, mesh);
        if (top) touchedDiscardParents.add(top);
        mesh.removeFromParent();
      } else {
        mesh.layers.set(FEATURE_PICK_LAYER);
        mesh.userData["staticPickProxy"] = true;
        mesh.userData["mergeKey"] = key;
        pickProxies.add(mesh);
      }
    }
  }

  for (const parent of touchedDiscardParents) {
    parent.removeFromParent();
    const id = parent.userData["localId"];
    if (typeof id === "string") options?.discardedParentIds?.add(id);
  }

  if (mergedGroup.children.length > 0) layer.add(mergedGroup);
}

function mergeNonPickableGroup(group: THREE.Group, disposables: Disposable[], mergedName: string) {
  const sources: THREE.Mesh[] = [];
  group.traverse((object) => {
    if (!(object instanceof THREE.Mesh) || object instanceof THREE.InstancedMesh) return;
    if (Array.isArray(object.material) || object.userData["mergedStatic"]) return;
    sources.push(object);
  });
  const buckets = new Map<string, { material: THREE.Material; meshes: THREE.Mesh[] }>();
  for (const mesh of sources) {
    const material = mesh.material as THREE.Material;
    const key = [
      material.uuid,
      mesh.castShadow ? "c" : "",
      mesh.receiveShadow ? "r" : "",
      attributeSignature(mesh.geometry),
    ].join("|");
    const bucket = buckets.get(key);
    if (bucket) bucket.meshes.push(mesh);
    else buckets.set(key, { material, meshes: [mesh] });
  }
  for (const { material, meshes } of buckets.values()) {
    if (meshes.length === 1) {
      disposables.push(meshes[0]!.geometry);
      continue;
    }
    if (meshes.length < 2) continue;
    const baked = meshes.map((mesh) => bakeWorldGeometry(mesh));
    let mergedGeometry: THREE.BufferGeometry | null = null;
    try {
      mergedGeometry = mergeGeometries(baked, false);
    } catch {
      mergedGeometry = null;
    }
    baked.forEach((geometry) => geometry.dispose());
    if (!mergedGeometry) {
      meshes.forEach((mesh) => disposables.push(mesh.geometry));
      continue;
    }
    mergedGeometry.computeBoundingBox();
    mergedGeometry.computeBoundingSphere();
    const merged = new THREE.Mesh(mergedGeometry, material);
    merged.name = mergedName;
    merged.castShadow = meshes[0]!.castShadow;
    merged.receiveShadow = meshes[0]!.receiveShadow;
    merged.raycast = () => {};
    merged.userData = { ...group.userData, mergedStatic: true, nonPickable: true };
    for (const mesh of meshes) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
    }
    group.add(merged);
    disposables.push(mergedGeometry);
  }
}

function roofMaterial(
  roofType: RoofType,
  cache: Map<string, THREE.MeshStandardMaterial>,
  disposables: Disposable[],
) {
  const corrugated = roofType === "corrugated";
  const key = corrugated ? "corrugated" : "tiled";
  let material = cache.get(key);
  if (!material) {
    material = new THREE.MeshStandardMaterial({
      color: corrugated ? "#9aa3a8" : "#7b4a3d",
      roughness: corrugated ? 0.55 : 0.85,
      metalness: corrugated ? 0.3 : 0.02,
      side: THREE.DoubleSide,
    });
    cache.set(key, material);
    disposables.push(material);
  }
  return material;
}

function footprintBounds(geometry: SurfaceGeometry) {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const polygon of polygonsOf(geometry)) {
    for (const [x, z] of ringWithoutClosure(polygon.coordinates[0] ?? [])) {
      if (x < minX) minX = x;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (z > maxZ) maxZ = z;
    }
  }
  return { minX, minZ, maxX, maxZ };
}

// Explicitly approximated roof volumes for pitched roof types: a ridge prism over the
// footprint bounds. Tagged as `*_prism_approx` so UI/quality never treats it as a
// surveyed roof; unknown shapes keep the flat cap with a `flat_cap` fallback tag.
function addRoofPrism(
  geometry: SurfaceGeometry,
  topY: number,
  roofType: RoofType,
  requestedRoofHeight: number | undefined,
  material: THREE.MeshStandardMaterial,
  disposables: Disposable[],
) {
  // A bbox prism is footprint-safe only for a single, axis-aligned rectangle.
  // Holes, concavities, rotated outlines, and disjoint components retain the
  // ExtrudeGeometry flat cap instead of filling courtyard/open space.
  if (!isAxisAlignedRectangle(geometry)) return null;
  const { minX, minZ, maxX, maxZ } = footprintBounds(geometry);
  if (!Number.isFinite(minX)) return null;
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  if (spanX <= 0.6 || spanZ <= 0.6) return null;

  const alongX = spanX >= spanZ;
  const roofHeight =
    requestedRoofHeight === undefined
      ? Math.max(1.2, Math.min(4, Math.min(spanX, spanZ) * 0.35))
      : requestedRoofHeight;
  if (!Number.isFinite(roofHeight) || roofHeight <= 0) return null;
  const inset = Math.min(0.6, Math.min(spanX, spanZ) * 0.08);

  let eaveA: Position2;
  let eaveB: Position2;
  let eaveC: Position2;
  let eaveD: Position2;
  let ridge1: Position2;
  let ridge2: Position2;
  if (alongX) {
    const midZ = (minZ + maxZ) / 2;
    eaveA = [minX, maxZ];
    eaveB = [maxX, maxZ];
    eaveC = [maxX, minZ];
    eaveD = [minX, minZ];
    ridge1 = [minX + inset, midZ];
    ridge2 = [maxX - inset, midZ];
  } else {
    const midX = (minX + maxX) / 2;
    eaveA = [minX, minZ];
    eaveB = [minX, maxZ];
    eaveC = [maxX, maxZ];
    eaveD = [maxX, minZ];
    ridge1 = [midX, minZ + inset];
    ridge2 = [midX, maxZ - inset];
  }

  const top = topY;
  const apex = topY + roofHeight;
  const quad = (p1: Position2, p2: Position2, p3: Position2, p4: Position2) => [
    p1[0],
    top,
    p1[1],
    p2[0],
    top,
    p2[1],
    p3[0],
    apex,
    p3[1],
    p1[0],
    top,
    p1[1],
    p3[0],
    apex,
    p3[1],
    p4[0],
    apex,
    p4[1],
  ];
  const tri = (p1: Position2, p2: Position2, p3: Position2) => [
    p1[0],
    top,
    p1[1],
    p2[0],
    apex,
    p2[1],
    p3[0],
    top,
    p3[1],
  ];
  const positions = new Float32Array([
    ...quad(eaveA, eaveB, ridge2, ridge1),
    ...quad(eaveC, eaveD, ridge1, ridge2),
    ...tri(eaveA, ridge1, eaveD),
    ...tri(eaveC, ridge2, eaveB),
  ]);

  const roofGeometry = new THREE.BufferGeometry();
  roofGeometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  roofGeometry.computeVertexNormals();
  const roof = new THREE.Mesh(roofGeometry, material);
  roof.name = "roof-prism";
  roof.userData = { roofType, approximation: `${roofType}_prism_approx` };
  roof.castShadow = true;
  roof.receiveShadow = true;
  disposables.push(roofGeometry);
  return roof;
}

function candidateEdge(
  geometry: SurfaceGeometry,
  candidate: FrontageCandidate | undefined,
): [Position2, Position2] | null {
  if (!candidate || geometry.type !== "Polygon") return null;
  const ring = geometry.coordinates[candidate.ringIndex];
  if (!ring) return null;
  const points = ringWithoutClosure(ring);
  if (points.length < 2) return null;
  const start = points[candidate.edgeIndex];
  const end = points[(candidate.edgeIndex + 1) % points.length];
  return start && end ? ([start, end] as [Position2, Position2]) : null;
}

function addFrontageMarker(
  building: Building,
  group: THREE.Group,
  material: THREE.Material,
  disposables: Disposable[],
) {
  const edge = candidateEdge(building.geometry, building.frontageCandidates?.[0]);
  if (!edge) return;
  const [start, end] = edge;
  const points = [
    new THREE.Vector3(start[0], building.baseElevation ?? 0.04, start[1]),
    new THREE.Vector3(end[0], building.baseElevation ?? 0.04, end[1]),
  ];
  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  const marker = new THREE.Line(geometry, material);
  marker.name = `frontage:${building.localId}`;
  group.add(marker);
  disposables.push(geometry);
}

interface CachedMassingShellEntry {
  readonly massingPlan: MassingPlan;
  readonly packed: PackedHouseGeometry;
}

const frozenMassingShellCache = new WeakMap<WorldData, CachedMassingShellEntry>();

function packMergedBufferGeometry(geometry: THREE.BufferGeometry): PackedHouseGeometry | null {
  const posAttr = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
  const normAttr = geometry.getAttribute("normal") as THREE.BufferAttribute | undefined;
  const uvAttr = geometry.getAttribute("uv") as THREE.BufferAttribute | undefined;
  const colAttr = geometry.getAttribute("color") as THREE.BufferAttribute | undefined;
  if (!posAttr || !normAttr || !uvAttr || !colAttr || geometry.index) return null;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  const box = geometry.boundingBox!;
  const sphere = geometry.boundingSphere!;
  return {
    positions: new Float32Array(posAttr.array as Float32Array),
    normals: new Float32Array(normAttr.array as Float32Array),
    uvs: new Float32Array(uvAttr.array as Float32Array),
    colors: new Float32Array(colAttr.array as Float32Array),
    boxMin: [box.min.x, box.min.y, box.min.z],
    boxMax: [box.max.x, box.max.y, box.max.z],
    sphereCenter: [sphere.center.x, sphere.center.y, sphere.center.z],
    sphereRadius: sphere.radius,
  };
}

function addBuilding(
  building: Building,
  group: THREE.Group,
  materialFactory: MaterialFactory,
  plasteredWallMaterial: (
    color: string,
    roughness: number,
    metalness: number,
  ) => { material: THREE.Material; vertexColorHex?: string },
  terraceRoofMaterial: (
    color: string,
    roughness: number,
    metalness: number,
  ) => { material: THREE.Material; vertexColorHex?: string },
  disposables: Disposable[],
  syntheticWorld: boolean,
  roofMaterials: Map<string, THREE.MeshStandardMaterial>,
) {
  if (building.hidden) return;
  if (
    building.parts?.length &&
    !surfacePartitionCovers(
      building.geometry,
      building.parts.map((part) => part.geometry),
    )
  ) {
    throw new Error("BUILDING_PARTS_DO_NOT_PARTITION_PARENT");
  }
  const buildingGroup = new THREE.Group();
  buildingGroup.name = `building:${building.localId}`;
  buildingGroup.userData = {
    localId: building.localId,
    quality: building.provenance.quality,
    featureId: building.localId,
    featureType: "building",
  };
  const defaultFacadeColor = building.facadeColor ?? colorFor(building.localId);
  const baseElevation = building.baseElevation ?? 0;
  const renderables = building.parts?.length
    ? building.parts.map((part) => ({
        localId: part.localId,
        geometry: part.geometry,
        wallHeight: part.wallHeight,
        baseElevation: part.baseElevation ?? baseElevation,
        roofHeight: part.roofHeight,
        roofType: part.roofType,
        facadeColor: part.facadeColor ?? defaultFacadeColor,
        roofColor: part.roofColor ?? building.roofColor,
        heightAssessment: assessWallHeight(part, syntheticWorld),
      }))
    : [
        {
          localId: building.localId,
          geometry: building.geometry,
          wallHeight: building.wallHeight,
          baseElevation,
          roofHeight: building.roofHeight,
          roofType: building.roofType,
          facadeColor: defaultFacadeColor,
          roofColor: building.roofColor,
          heightAssessment: assessWallHeight(building, syntheticWorld),
        },
      ];

  for (const part of renderables) {
    const renderedHeight = part.heightAssessment.renderedHeight;
    const partWall = plasteredWallMaterial(part.facadeColor, 0.82, 0.04);
    const shell = createSurfaceMeshes(
      part.geometry,
      renderedHeight,
      part.baseElevation,
      partWall.material,
      disposables,
      partWall.vertexColorHex,
    );
    shell.name = `building-part:${part.localId}`;
    shell.userData["wallHeightStatus"] = part.heightAssessment.status;
    shell.userData["featureId"] = part.localId;
    shell.userData["featureType"] = building.parts?.length ? "building-part" : "building";
    if (building.parts?.length) shell.userData["parentFeatureId"] = building.localId;
    shell.userData["confidence"] = part.heightAssessment.status;
    const topY = part.baseElevation + renderedHeight;
    if (
      part.heightAssessment.status !== "unknown" &&
      (part.roofType === "gabled" || part.roofType === "hipped" || part.roofType === "corrugated")
    ) {
      const resolvedRoofMaterial = part.roofColor
        ? materialFactory(part.roofColor, 0.84, 0.06)
        : roofMaterial(part.roofType, roofMaterials, disposables);
      const roof = addRoofPrism(
        part.geometry,
        topY,
        part.roofType,
        part.roofHeight,
        resolvedRoofMaterial,
        disposables,
      );
      if (roof) {
        roof.name = `roof:${part.localId}`;
        shell.add(roof);
        shell.userData["roofApproximation"] = roof.userData["approximation"];
      } else {
        shell.userData["roofFallback"] = "flat_cap_footprint_preserved";
      }
    } else if (
      part.heightAssessment.status !== "unknown" &&
      part.roofColor &&
      (part.roofType === "flat" || part.roofType === "terrace_tum")
    ) {
      const roofCap = terraceRoofMaterial(part.roofColor, 0.86, 0.04);
      const cap = createSurfaceMeshes(
        part.geometry,
        0.16,
        topY,
        roofCap.material,
        disposables,
        roofCap.vertexColorHex,
      );
      cap.name = `roof:${part.localId}`;
      shell.add(cap);
    } else if (part.heightAssessment.status === "unknown") {
      shell.userData["roofFallback"] = "height_unknown_footprint_only";
    } else if (part.roofType !== "flat" && part.roofType !== "terrace_tum") {
      shell.userData["roofFallback"] = "flat_cap_footprint_preserved";
    }
    buildingGroup.add(shell);
  }

  addFrontageMarker(building, buildingGroup, materialFactory("#475f5d", 0.55, 0.15), disposables);
  group.add(buildingGroup);
}

function computePlanarRoadUvs(positions: ArrayLike<number>, scale = 6) {
  const count = Math.floor(positions.length / 3);
  const uvs = new Float32Array(count * 2);
  for (let i = 0; i < count; i += 1) {
    uvs[i * 2] = positions[i * 3]! / scale;
    uvs[i * 2 + 1] = positions[i * 3 + 2]! / scale;
  }
  return uvs;
}

function createAsphaltGrainTexture(disposables: Disposable[]): THREE.CanvasTexture | null {
  if (
    typeof document === "undefined" ||
    (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))
  ) {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const image = ctx.createImageData(64, 64);
  const data = image.data;
  let seed = 0x41a8e207;
  const nextRand = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < data.length; i += 4) {
    const roll = nextRand();
    const shade = roll < 0.08 ? 216 : roll < 0.28 ? 232 : roll > 0.92 ? 255 : 242;
    data[i] = shade;
    data[i + 1] = shade;
    data[i + 2] = shade;
    data[i + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapNearestFilter;
  texture.needsUpdate = true;
  disposables.push(texture);
  return texture;
}

function createTrianglesMesh(
  triangles: ReadonlyArray<readonly [Position2, Position2, Position2]>,
  y: number,
  material: THREE.Material,
  disposables?: Disposable[],
) {
  const positions: number[] = [];
  for (const [a, b, c] of triangles) {
    const signedArea = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const vertices = signedArea > 0 ? [a, c, b] : [a, b, c];
    for (const [x, z] of vertices) positions.push(x, y, z);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(computePlanarRoadUvs(positions), 2));
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  if (disposables) disposables.push(geometry);
  return mesh;
}

function createStrip(
  left: Position2[],
  right: Position2[],
  y: number,
  material: THREE.Material,
  disposables: Disposable[],
) {
  const triangles: Array<[Position2, Position2, Position2]> = [];
  for (let index = 0; index < left.length - 1; index += 1) {
    for (const poly of ribbonQuadToTriangulatedPolygons(
      left[index]!,
      left[index + 1]!,
      right[index + 1]!,
      right[index]!,
    )) {
      triangles.push(...poly.triangles);
    }
  }
  return createTrianglesMesh(triangles, y, material, disposables);
}

const frozenStreetTrimCache = new WeakMap<WorldData, ProceduralStreetTrimPlan>();

function getStreetTrimPlan(world: WorldData): ProceduralStreetTrimPlan {
  const cached = frozenStreetTrimCache.get(world);
  if (cached) return cached;
  const computed = planProceduralStreetTrim(
    world,
    world === HOME_NEIGHBORHOOD ? JUNCTION_LANES : undefined,
  );
  if (Object.isFrozen(world) && Object.isFrozen(world.roads) && Object.isFrozen(world.buildings)) {
    frozenStreetTrimCache.set(world, computed);
  }
  return computed;
}

function createStreetTrimGroup(
  quads: readonly StreetTrimQuad[],
  disposables: Disposable[],
): {
  group: THREE.Group | null;
  mesh: THREE.InstancedMesh | null;
  material: THREE.MeshStandardMaterial | null;
  dryRoughness: number;
} {
  if (quads.length === 0) {
    return { group: null, mesh: null, material: null, dryRoughness: 0.88 };
  }

  const trimGroup = new THREE.Group();
  trimGroup.name = "estimated-street-styling";
  trimGroup.userData = {
    nonPickable: true,
    origin: "estimated_procedural",
    estimated: true,
    provenance: { origin: "estimated_procedural", estimated: true },
  };

  const unitQuad = new THREE.PlaneGeometry(1, 1);
  unitQuad.rotateX(-Math.PI / 2);
  const dryRoughness = 0.88;
  const material = new THREE.MeshStandardMaterial({
    roughness: dryRoughness,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -4,
  });
  const instanced = new THREE.InstancedMesh(unitQuad, material, quads.length);
  instanced.name = "street-trim:instanced";
  instanced.receiveShadow = false;
  instanced.castShadow = false;
  instanced.raycast = () => {};
  instanced.userData = {
    nonPickable: true,
    origin: "estimated_procedural",
    estimated: true,
  };

  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const upAxis = new THREE.Vector3(0, 1, 0);
  const matrix = new THREE.Matrix4();
  const paletteByKind: Record<ProceduralStreetTrimKind, THREE.Color> = {
    alley_trim: new THREE.Color(STREET_TRIM_MATERIALS.alley_trim.color),
    lane_marking: new THREE.Color(STREET_TRIM_MATERIALS.lane_marking.color),
    inferred_sidewalk: new THREE.Color(STREET_TRIM_MATERIALS.inferred_sidewalk.color),
    curb: new THREE.Color(STREET_TRIM_MATERIALS.curb.color),
  };

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let index = 0; index < quads.length; index += 1) {
    const quad = quads[index]!;
    const cx = (quad.aLeft[0] + quad.bRight[0]) * 0.5;
    const cz = (quad.aLeft[1] + quad.bRight[1]) * 0.5;
    const dx = quad.bLeft[0] - quad.aLeft[0];
    const dz = quad.bLeft[1] - quad.aLeft[1];
    const length = Math.max(1e-3, Math.hypot(dx, dz));
    const width = Math.max(
      1e-3,
      Math.hypot(quad.aLeft[0] - quad.aRight[0], quad.aLeft[1] - quad.aRight[1]),
    );
    const halfSpan = (length + width) * 0.5;
    if (cx - halfSpan < minX) minX = cx - halfSpan;
    if (cx + halfSpan > maxX) maxX = cx + halfSpan;
    if (cz - halfSpan < minZ) minZ = cz - halfSpan;
    if (cz + halfSpan > maxZ) maxZ = cz + halfSpan;
    if (quad.y < minY) minY = quad.y;
    if (quad.y > maxY) maxY = quad.y;
    position.set(cx, quad.y, cz);
    quaternion.setFromAxisAngle(upAxis, -Math.atan2(dz, dx));
    scale.set(length, 1, width);
    matrix.compose(position, quaternion, scale);
    instanced.setMatrixAt(index, matrix);
    instanced.setColorAt(index, paletteByKind[quad.kind]);
  }
  instanced.instanceMatrix.needsUpdate = true;
  if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
  const boundsBox = new THREE.Box3(
    new THREE.Vector3(minX, minY, minZ),
    new THREE.Vector3(maxX, maxY, maxZ),
  );
  instanced.boundingBox = boundsBox;
  instanced.boundingSphere = boundsBox.getBoundingSphere(new THREE.Sphere());

  trimGroup.add(instanced);
  disposables.push(unitQuad, material, instanced);
  return { group: trimGroup, mesh: instanced, material, dryRoughness };
}

const RAISED_SIDEWALK_DRY_ROUGHNESS = 0.92;
const RAISED_SIDEWALK_WET_ROUGHNESS = 0.48;
const RAISED_SIDEWALK_COLORS = {
  curbTop: "#d4d6d1",
  pavingTop: "#babcb6",
  curbRiser: "#9ea19c",
  backWall: "#969994",
} as const;

type Vec3Tuple = readonly [number, number, number];

function pushOrientedTriangle(
  positions: number[],
  normals: number[],
  colors: number[],
  uvs: number[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  nx: number,
  ny: number,
  nz: number,
  color: THREE.Color,
) {
  const e1x = b[0] - a[0];
  const e1y = b[1] - a[1];
  const e1z = b[2] - a[2];
  const e2x = c[0] - a[0];
  const e2y = c[1] - a[1];
  const e2z = c[2] - a[2];
  const cx = e1y * e2z - e1z * e2y;
  const cy = e1z * e2x - e1x * e2z;
  const cz = e1x * e2y - e1y * e2x;
  if (cx * cx + cy * cy + cz * cz <= 1e-12) return;
  const second = cx * nx + cy * ny + cz * nz >= 0 ? b : c;
  const third = second === b ? c : b;
  const r = color.r;
  const g = color.g;
  const bl = color.b;
  positions.push(a[0], a[1], a[2], second[0], second[1], second[2], third[0], third[1], third[2]);
  normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  colors.push(r, g, bl, r, g, bl, r, g, bl);
  uvs.push(
    a[0] * 0.25,
    a[2] * 0.25,
    second[0] * 0.25,
    second[2] * 0.25,
    third[0] * 0.25,
    third[2] * 0.25,
  );
}

function pushOrientedQuad(
  positions: number[],
  normals: number[],
  colors: number[],
  uvs: number[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  d: Vec3Tuple,
  nx: number,
  ny: number,
  nz: number,
  color: THREE.Color,
) {
  pushOrientedTriangle(positions, normals, colors, uvs, a, b, c, nx, ny, nz, color);
  pushOrientedTriangle(positions, normals, colors, uvs, a, c, d, nx, ny, nz, color);
}

function upwardTriangleNormal(a: Vec3Tuple, b: Vec3Tuple, c: Vec3Tuple): Vec3Tuple {
  const e1x = b[0] - a[0];
  const e1y = b[1] - a[1];
  const e1z = b[2] - a[2];
  const e2x = c[0] - a[0];
  const e2y = c[1] - a[1];
  const e2z = c[2] - a[2];
  let nx = e1y * e2z - e1z * e2y;
  let ny = e1z * e2x - e1x * e2z;
  let nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz);
  if (len <= 1e-9) return [0, 1, 0];
  if (ny < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
  }
  return [nx / len, ny / len, nz / len];
}

function pushUpwardTopQuad(
  positions: number[],
  normals: number[],
  colors: number[],
  uvs: number[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  d: Vec3Tuple,
  color: THREE.Color,
) {
  const n1 = upwardTriangleNormal(a, b, c);
  pushOrientedTriangle(positions, normals, colors, uvs, a, b, c, n1[0], n1[1], n1[2], color);
  const n2 = upwardTriangleNormal(a, c, d);
  pushOrientedTriangle(positions, normals, colors, uvs, a, c, d, n2[0], n2[1], n2[2], color);
}

function horizontalOutwardNormal(
  a: readonly [number, number],
  b: readonly [number, number],
  outwardHintX: number,
  outwardHintZ: number,
): Vec3Tuple | null {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len <= 1e-6) return null;
  let nx = -dz / len;
  let nz = dx / len;
  if (nx * outwardHintX + nz * outwardHintZ < 0) {
    nx = -nx;
    nz = -nz;
  }
  return [nx, 0, nz];
}

function internalSidewalkEnds(runs: readonly RaisedSidewalkRun[]) {
  const internal = new Set<RaisedSidewalkPoint>();
  const ends = new Map<string, { point: RaisedSidewalkPoint; side: number }>();
  for (const { points, substrateY } of runs) {
    if (points.length < 2) continue;
    for (let endIdx = 0; endIdx < 2; endIdx++) {
      const point = endIdx === 0 ? points[0]! : points[points.length - 1]!;
      const adjacent = endIdx === 0 ? points[1]! : points[points.length - 2]!;
      const side = Math.sign(
        (point.outer[0] - point.inner[0]) * (adjacent.curb[1] - point.curb[1]) -
          (point.outer[1] - point.inner[1]) * (adjacent.curb[0] - point.curb[0]),
      );
      const seamKey = point.seamProfile ? JSON.stringify(point.seamProfile) : "";
      const key = `${point.inner[0]},${point.inner[1]}|${point.curb[0]},${point.curb[1]}|${point.outer[0]},${point.outer[1]}|${substrateY}|${point.topY}|${seamKey}`;
      const other = ends.get(key);
      if (side !== 0 && other?.side === -side) {
        internal.add(other.point);
        internal.add(point);
      } else {
        ends.set(key, { point, side });
      }
    }
  }
  return internal;
}

type WalkPoint = RaisedSidewalkPoint;

// Limit lateral error to one micrometre across the full span, including every intermediate curb point.
function straightSidewalkSpan(points: readonly WalkPoint[], first: number, last: number): boolean {
  const a = points[first]!;
  const b = points[last]!;
  if (a.seamProfile || b.seamProfile || a.topY !== b.topY) return false;
  const ax0 = a.inner[0];
  const az0 = a.inner[1];
  const dx0 = b.inner[0] - ax0;
  const dz0 = b.inner[1] - az0;
  const lenSq0 = dx0 * dx0 + dz0 * dz0;
  const ax1 = a.curb[0];
  const az1 = a.curb[1];
  const dx1 = b.curb[0] - ax1;
  const dz1 = b.curb[1] - az1;
  const lenSq1 = dx1 * dx1 + dz1 * dz1;
  const ax2 = a.outer[0];
  const az2 = a.outer[1];
  const dx2 = b.outer[0] - ax2;
  const dz2 = b.outer[1] - az2;
  const lenSq2 = dx2 * dx2 + dz2 * dz2;
  let prev0 = 0;
  let prev1 = 0;
  let prev2 = 0;
  for (let i = first + 1; i < last; i++) {
    const p = points[i]!;
    if (p.seamProfile || p.topY !== a.topY) return false;
    const p0x = p.inner[0] - ax0;
    const p0z = p.inner[1] - az0;
    const d0 = dx0 * p0x + dz0 * p0z;
    const c0 = dx0 * p0z - dz0 * p0x;
    if (!(d0 > prev0 && d0 < lenSq0 && c0 * c0 <= 1e-12 * lenSq0)) return false;
    prev0 = d0;
    const p1x = p.curb[0] - ax1;
    const p1z = p.curb[1] - az1;
    const d1 = dx1 * p1x + dz1 * p1z;
    const c1 = dx1 * p1z - dz1 * p1x;
    if (!(d1 > prev1 && d1 < lenSq1 && c1 * c1 <= 1e-12 * lenSq1)) return false;
    prev1 = d1;
    const p2x = p.outer[0] - ax2;
    const p2z = p.outer[1] - az2;
    const d2 = dx2 * p2x + dz2 * p2z;
    const c2 = dx2 * p2z - dz2 * p2x;
    if (!(d2 > prev2 && d2 < lenSq2 && c2 * c2 <= 1e-12 * lenSq2)) return false;
    prev2 = d2;
  }
  return true;
}

export function sidewalkMeshPoints(points: readonly WalkPoint[]): readonly WalkPoint[] {
  if (points.length < 3) return points;
  const result = [points[0]!];
  let first = 0;
  let fastReady = false;
  let fastInitFor = -1;
  let ux0 = 0;
  let uz0 = 0;
  let prevProj0 = 0;
  let ux1 = 0;
  let uz1 = 0;
  let prevProj1 = 0;
  let ux2 = 0;
  let uz2 = 0;
  let prevProj2 = 0;

  for (let last = 2; last < points.length; last++) {
    const a = points[first]!;
    const b = points[last]!;
    if (a.seamProfile || b.seamProfile || a.topY !== b.topY) {
      first = last - 1;
      result.push(points[first]!);
      continue;
    }
    if (fastInitFor !== first) {
      fastInitFor = first;
      const p1 = points[first + 1]!;
      if (!p1.seamProfile && p1.topY === a.topY) {
        const s0x = p1.inner[0] - a.inner[0];
        const s0z = p1.inner[1] - a.inner[1];
        const l0 = Math.hypot(s0x, s0z);
        const s1x = p1.curb[0] - a.curb[0];
        const s1z = p1.curb[1] - a.curb[1];
        const l1 = Math.hypot(s1x, s1z);
        const s2x = p1.outer[0] - a.outer[0];
        const s2z = p1.outer[1] - a.outer[1];
        const l2 = Math.hypot(s2x, s2z);
        if (l0 > 1e-6 && l1 > 1e-6 && l2 > 1e-6) {
          ux0 = s0x / l0;
          uz0 = s0z / l0;
          prevProj0 = l0;
          ux1 = s1x / l1;
          uz1 = s1z / l1;
          prevProj1 = l1;
          ux2 = s2x / l2;
          uz2 = s2z / l2;
          prevProj2 = l2;
          fastReady = true;
        } else {
          fastReady = false;
        }
      } else {
        fastReady = false;
      }
    }
    if (fastReady) {
      const dx0 = b.inner[0] - a.inner[0];
      const dz0 = b.inner[1] - a.inner[1];
      const proj0 = ux0 * dx0 + uz0 * dz0;
      const perp0 = ux0 * dz0 - uz0 * dx0;
      const dx1 = b.curb[0] - a.curb[0];
      const dz1 = b.curb[1] - a.curb[1];
      const proj1 = ux1 * dx1 + uz1 * dz1;
      const perp1 = ux1 * dz1 - uz1 * dx1;
      const dx2 = b.outer[0] - a.outer[0];
      const dz2 = b.outer[1] - a.outer[1];
      const proj2 = ux2 * dx2 + uz2 * dz2;
      const perp2 = ux2 * dz2 - uz2 * dx2;
      if (
        proj0 > prevProj0 + 1e-6 &&
        perp0 * perp0 <= 1e-18 * (dx0 * dx0 + dz0 * dz0) &&
        proj1 > prevProj1 + 1e-6 &&
        perp1 * perp1 <= 1e-18 * (dx1 * dx1 + dz1 * dz1) &&
        proj2 > prevProj2 + 1e-6 &&
        perp2 * perp2 <= 1e-18 * (dx2 * dx2 + dz2 * dz2)
      ) {
        prevProj0 = proj0;
        prevProj1 = proj1;
        prevProj2 = proj2;
        continue;
      }
      fastReady = false;
    }
    if (straightSidewalkSpan(points, first, last)) continue;
    first = last - 1;
    result.push(points[first]!);
  }
  result.push(points[points.length - 1]!);
  return result;
}

function buildRaisedSidewalkGeometry(
  runs: readonly RaisedSidewalkRun[],
  internalEnds: ReadonlySet<RaisedSidewalkPoint>,
  normalInternalEnds: ReadonlySet<RaisedSidewalkPoint>,
): THREE.BufferGeometry | null {
  if (runs.length === 0) {
    return null;
  }

  const curbTopColor = new THREE.Color(RAISED_SIDEWALK_COLORS.curbTop);
  const pavingTopColor = new THREE.Color(RAISED_SIDEWALK_COLORS.pavingTop);
  const curbRiserColor = new THREE.Color(RAISED_SIDEWALK_COLORS.curbRiser);
  const backWallColor = new THREE.Color(RAISED_SIDEWALK_COLORS.backWall);

  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];

  const inspectionCaps: (() => void)[] = [];
  const pushSidewalkEndCap = (
    pt: RaisedSidewalkPoint,
    adjPt: RaisedSidewalkPoint,
    subY: number,
    curbFrac: number,
  ) => {
    const capNorm = horizontalOutwardNormal(
      pt.inner,
      pt.outer,
      pt.curb[0] - adjPt.curb[0],
      pt.curb[1] - adjPt.curb[1],
    );
    if (!capNorm) return;
    const hasCurb = curbFrac > 1e-6 && curbFrac < 1 - 1e-6;
    const fracs = pt.seamProfile?.length
      ? pt.seamProfile.map((s) => s.frac)
      : hasCurb
        ? [0, curbFrac, 1]
        : [0, 1];
    for (let k = 0; k < fracs.length - 1; k += 1) {
      const fL = fracs[k]!;
      const fR = fracs[k + 1]!;
      if (fR - fL <= 1e-6) continue;
      const pL = raisedSidewalkPointPosAt(pt, fL, curbFrac);
      const pR = raisedSidewalkPointPosAt(pt, fR, curbFrac);
      const yL = raisedSidewalkPointTopYAt(pt, fL);
      const yR = raisedSidewalkPointTopYAt(pt, fR);
      pushOrientedQuad(
        positions,
        normals,
        colors,
        uvs,
        [pL[0], subY, pL[1]],
        [pR[0], subY, pR[1]],
        [pR[0], yR, pR[1]],
        [pL[0], yL, pL[1]],
        capNorm[0],
        capNorm[1],
        capNorm[2],
        hasCurb && fR <= curbFrac + 1e-4 ? curbRiserColor : backWallColor,
      );
    }
  };

  const emitEnd = (
    pt: RaisedSidewalkPoint,
    adj: RaisedSidewalkPoint,
    subY: number,
    curbFrac: number,
  ) => {
    if (internalEnds.has(pt)) return;
    if (normalInternalEnds.has(pt)) {
      inspectionCaps.push(() => pushSidewalkEndCap(pt, adj, subY, curbFrac));
    } else {
      pushSidewalkEndCap(pt, adj, subY, curbFrac);
    }
  };

  for (const run of runs) {
    const pts = sidewalkMeshPoints(run.points);
    if (pts.length < 2) continue;
    const subY = run.substrateY;
    const curbFrac = run.width > 1e-6 ? run.curbWidth / run.width : 0;

    emitEnd(pts[0]!, pts[1]!, subY, curbFrac);

    for (let i = 0; i < pts.length - 1; i += 1) {
      const p0 = pts[i]!;
      const p1 = pts[i + 1]!;
      const inMidX = (p0.inner[0] + p1.inner[0]) * 0.5;
      const inMidZ = (p0.inner[1] + p1.inner[1]) * 0.5;
      const outMidX = (p0.outer[0] + p1.outer[0]) * 0.5;
      const outMidZ = (p0.outer[1] + p1.outer[1]) * 0.5;
      const toStreetX = inMidX - outMidX;
      const toStreetZ = inMidZ - outMidZ;

      for (const strip of raisedSidewalkSegmentStrips(p0, p1, curbFrac)) {
        pushUpwardTopQuad(
          positions,
          normals,
          colors,
          uvs,
          [strip.a0[0], strip.yA0, strip.a0[1]],
          [strip.a1[0], strip.yA1, strip.a1[1]],
          [strip.b1[0], strip.yB1, strip.b1[1]],
          [strip.b0[0], strip.yB0, strip.b0[1]],
          strip.isCurb ? curbTopColor : pavingTopColor,
        );
      }

      const topY0In = raisedSidewalkPointTopYAt(p0, 0);
      const topY1In = raisedSidewalkPointTopYAt(p1, 0);
      const riserNorm = horizontalOutwardNormal(p0.inner, p1.inner, toStreetX, toStreetZ);
      if (riserNorm) {
        pushOrientedQuad(
          positions,
          normals,
          colors,
          uvs,
          [p0.inner[0], subY, p0.inner[1]],
          [p1.inner[0], subY, p1.inner[1]],
          [p1.inner[0], topY1In, p1.inner[1]],
          [p0.inner[0], topY0In, p0.inner[1]],
          riserNorm[0],
          riserNorm[1],
          riserNorm[2],
          curbRiserColor,
        );
      }

      const topY0Out = raisedSidewalkPointTopYAt(p0, 1);
      const topY1Out = raisedSidewalkPointTopYAt(p1, 1);
      const backNorm = horizontalOutwardNormal(p0.outer, p1.outer, -toStreetX, -toStreetZ);
      if (backNorm) {
        pushOrientedQuad(
          positions,
          normals,
          colors,
          uvs,
          [p0.outer[0], subY, p0.outer[1]],
          [p1.outer[0], subY, p1.outer[1]],
          [p1.outer[0], topY1Out, p1.outer[1]],
          [p0.outer[0], topY0Out, p0.outer[1]],
          backNorm[0],
          backNorm[1],
          backNorm[2],
          backWallColor,
        );
      }
    }

    emitEnd(pts[pts.length - 1]!, pts[pts.length - 2]!, subY, curbFrac);
  }

  if (positions.length === 0) return null;
  const normalVertexCount = positions.length / 3;
  inspectionCaps.forEach((emit) => emit());
  const geometry = new THREE.BufferGeometry();
  geometry.userData["normalVertexCount"] = normalVertexCount;
  geometry.setDrawRange(0, normalVertexCount);
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function buildSingleRaisedSidewalkMesh(
  runs: readonly RaisedSidewalkRun[],
  meshName: string,
  origin: "source" | "estimated_procedural",
  countsByOrigin: RaisedSidewalkPlan["countsByOrigin"],
  internalEnds: ReadonlySet<RaisedSidewalkPoint>,
  normalInternalEnds: ReadonlySet<RaisedSidewalkPoint>,
  disposables: Disposable[],
): {
  mesh: THREE.Mesh;
  material: THREE.MeshStandardMaterial;
} | null {
  const geometry = buildRaisedSidewalkGeometry(runs, internalEnds, normalInternalEnds);
  if (!geometry) {
    return null;
  }

  const material = new THREE.MeshStandardMaterial({
    color: "#ffffff",
    vertexColors: true,
    roughness: RAISED_SIDEWALK_DRY_ROUGHNESS,
    metalness: 0,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = meshName;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  mesh.raycast = () => {};
  mesh.userData = {
    nonPickable: true,
    origin,
    runCount: runs.length,
    countsByOrigin,
  };
  disposables.push(geometry, material);
  return { mesh, material };
}

function createRaisedSidewalkMeshes(
  plan: RaisedSidewalkPlan,
  disposables: Disposable[],
): {
  sourceMesh: THREE.Mesh | null;
  estimatedMesh: THREE.Mesh | null;
  sourcePickProxyGroup: THREE.Group | null;
  sourcePickProxies: THREE.Mesh[];
  materials: THREE.MeshStandardMaterial[];
} {
  const sourceRuns = plan.runs.filter((run) => run.origin === "source");
  const estimatedRuns = plan.runs.filter((run) => run.origin === "estimated_procedural");
  // Source geometry must remain closed when confidence mode hides the estimated batch.
  const normalInternalEnds = internalSidewalkEnds(plan.runs);
  const sourceInternalEnds = estimatedRuns.length
    ? internalSidewalkEnds(sourceRuns)
    : normalInternalEnds;
  const sourceBatch = buildSingleRaisedSidewalkMesh(
    sourceRuns,
    "raised-sidewalks:source",
    "source",
    plan.countsByOrigin,
    sourceInternalEnds,
    normalInternalEnds,
    disposables,
  );
  const estimatedBatch = buildSingleRaisedSidewalkMesh(
    estimatedRuns,
    "raised-sidewalks:mesh",
    "estimated_procedural",
    plan.countsByOrigin,
    normalInternalEnds,
    normalInternalEnds,
    disposables,
  );
  let sourcePickProxyGroup: THREE.Group | null = null;
  const sourcePickProxies: THREE.Mesh[] = [];
  const materials: THREE.MeshStandardMaterial[] = [];
  if (sourceBatch) materials.push(sourceBatch.material);
  if (estimatedBatch) materials.push(estimatedBatch.material);
  if (sourceRuns.length > 0) {
    const byRoad = new Map<string, RaisedSidewalkRun[]>();
    for (const run of sourceRuns) {
      const list = byRoad.get(run.roadId);
      if (list) list.push(run);
      else byRoad.set(run.roadId, [run]);
    }
    const group = new THREE.Group();
    group.name = "raised-sidewalks:source-pick-proxies";
    for (const [roadId, roadRuns] of byRoad) {
      const proxyGeo = buildRaisedSidewalkGeometry(
        roadRuns,
        sourceInternalEnds,
        normalInternalEnds,
      );
      if (!proxyGeo) continue;
      const proxyMat = new THREE.MeshStandardMaterial({
        color: "#ffffff",
        vertexColors: true,
        roughness: RAISED_SIDEWALK_DRY_ROUGHNESS,
        metalness: 0,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      disposables.push(proxyGeo, proxyMat);
      materials.push(proxyMat);
      const proxy = new THREE.Mesh(proxyGeo, proxyMat);
      proxy.name = `raised-sidewalk-pick:${roadId}`;
      proxy.layers.set(FEATURE_PICK_LAYER);
      proxy.castShadow = false;
      proxy.receiveShadow = true;
      proxy.userData = {
        featureId: roadId,
        featureType: "road",
        origin: "source",
      };
      group.add(proxy);
      sourcePickProxies.push(proxy);
    }
    if (group.children.length > 0) sourcePickProxyGroup = group;
  }
  return {
    sourceMesh: sourceBatch?.mesh ?? null,
    estimatedMesh: estimatedBatch?.mesh ?? null,
    sourcePickProxyGroup,
    sourcePickProxies,
    materials,
  };
}

function appendUpwardTriangle(
  positions: number[],
  a: Position2,
  b: Position2,
  c: Position2,
  y: number,
) {
  const signedArea = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const vertices = signedArea > 0 ? [a, c, b] : [a, b, c];
  for (const [x, z] of vertices) positions.push(x, y, z);
}

type RoadJunctionHull = ReturnType<typeof computeRoadJunctionHulls>[number];

function applyRoadJunctionHulls(
  hulls: readonly RoadJunctionHull[],
  roadMeshes: Map<RoadSegment, THREE.Mesh>,
) {
  const positionsByMesh = new Map<THREE.Mesh, number[]>();
  const patchesByMesh = new Map<THREE.Mesh, number>();
  const patchTrianglesByMesh = new Map<THREE.Mesh, number>();

  for (const { hull, dominantRoad, renderY } of hulls) {
    const targetMesh = roadMeshes.get(dominantRoad);
    if (!targetMesh) continue;
    const positions =
      positionsByMesh.get(targetMesh) ??
      Array.from(targetMesh.geometry.getAttribute("position").array);
    for (let index = 1; index < hull.length - 1; index += 1) {
      appendUpwardTriangle(positions, hull[0]!, hull[index]!, hull[index + 1]!, renderY);
    }
    positionsByMesh.set(targetMesh, positions);
    patchesByMesh.set(targetMesh, (patchesByMesh.get(targetMesh) ?? 0) + 1);
    patchTrianglesByMesh.set(
      targetMesh,
      (patchTrianglesByMesh.get(targetMesh) ?? 0) + hull.length - 2,
    );
  }

  positionsByMesh.forEach((positions, mesh) => {
    mesh.geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    mesh.geometry.setAttribute(
      "uv",
      new THREE.Float32BufferAttribute(computePlanarRoadUvs(positions), 2),
    );
    mesh.geometry.deleteAttribute("normal");
    mesh.geometry.computeVertexNormals();
    mesh.geometry.computeBoundingBox();
    mesh.geometry.computeBoundingSphere();
    mesh.userData["junctionPatchCount"] = patchesByMesh.get(mesh) ?? 0;
    mesh.userData["junctionPatchTriangles"] = patchTrianglesByMesh.get(mesh) ?? 0;
  });
}

function addRoadJunctionCoverage(
  roads: RoadSegment[],
  roadMeshes: Map<RoadSegment, THREE.Mesh>,
): RoadJunctionHull[] {
  const hulls = computeRoadJunctionHulls(roads);
  applyRoadJunctionHulls(hulls, roadMeshes);
  return hulls;
}

function addRoad(
  road: RoadSegment,
  group: THREE.Group,
  roadSurfaceMaterial: (
    style: ReturnType<typeof resolveRoadSurfaceStyle>,
  ) => THREE.MeshStandardMaterial,
  sidewalkMaterialFactory: MaterialFactory,
  getEstimatedStructureSidewalkMaterial: () => THREE.Material,
  disposables: Disposable[],
  estimatedStructureSidewalkGroup: THREE.Group,
  structureSidewalkPieces: readonly StructureSidewalkPiece[] | undefined,
): THREE.Mesh | null {
  const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
  if (pts.length < 2 || !road.carriagewayWidth) return null;
  const surfaceStyle = resolveRoadSurfaceStyle(road);
  const roadGroup = new THREE.Group();
  roadGroup.name = `road:${road.localId}`;
  roadGroup.userData = {
    localId: road.localId,
    elevationLayer: road.elevationLayer,
    featureId: road.localId,
    featureType: "road",
    surfaceStyle: surfaceStyle.styleClass,
  };
  const halfCarriageway = road.carriagewayWidth / 2;
  const left = offsetPolyline(pts, halfCarriageway);
  const right = offsetPolyline(pts, -halfCarriageway);
  // Explicit surveyed baseElevation wins; otherwise stratify structural layer and dominance rank to avoid coplanar z-fighting.
  const y = roadSurfaceRenderElevation(road);
  const carriageway = createStrip(left, right, y, roadSurfaceMaterial(surfaceStyle), disposables);
  roadGroup.add(carriageway);

  if (structureSidewalkPieces && structureSidewalkPieces.length > 0) {
    for (const side of [1, -1] as const) {
      const sidePieces = structureSidewalkPieces.filter((piece) => piece.side === side);
      if (sidePieces.length === 0) continue;
      const sideTriangles = sidePieces.flatMap((piece) => piece.triangles);
      const isSourced = sidePieces[0]!.origin === "source";
      const strip = createTrianglesMesh(
        sideTriangles,
        sidePieces[0]!.renderY,
        isSourced
          ? sidewalkMaterialFactory("#aaa393", 0.95, 0)
          : getEstimatedStructureSidewalkMaterial(),
        isSourced ? disposables : undefined,
      );
      if (isSourced) {
        roadGroup.add(strip);
      } else {
        strip.raycast = () => {};
        strip.userData = {
          origin: "estimated_procedural",
          estimated: true,
          nonPickable: true,
          roadId: road.localId,
        };
        estimatedStructureSidewalkGroup.add(strip);
      }
    }
  }
  group.add(roadGroup);
  return carriageway;
}

function createLabelSprite(text: string, position: Position2, disposables: Disposable[]) {
  let material: THREE.SpriteMaterial;
  const canDrawText =
    typeof document !== "undefined" &&
    !(typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent));
  if (canDrawText) {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (context) {
      canvas.width = 256;
      canvas.height = 48;
      context.fillStyle = "rgba(31, 42, 37, 0.82)";
      context.roundRect(0, 0, canvas.width, canvas.height, 10);
      context.fill();
      context.fillStyle = "#fffaf0";
      context.font = "600 20px system-ui";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(text, canvas.width / 2, canvas.height / 2);
      const texture = new THREE.CanvasTexture(canvas);
      material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
      disposables.push(texture, material);
    } else {
      material = new THREE.SpriteMaterial({ color: "#385d52", depthWrite: false });
      disposables.push(material);
    }
  } else {
    material = new THREE.SpriteMaterial({ color: "#385d52", depthWrite: false });
    disposables.push(material);
  }
  const sprite = new THREE.Sprite(material);
  // three.js shares one geometry across every Sprite. Each renderer that draws it adds a
  // "dispose" listener holding that renderer's WebGL context, so a torn-down scene stays
  // reachable until the geometry is disposed. Disposing frees GPU buffers only; the next
  // renderer uploads it again.
  if (!disposables.includes(sprite.geometry)) disposables.push(sprite.geometry);
  sprite.position.set(position[0], 0.5, position[1]);
  sprite.scale.set(8, 1.5, 1);
  sprite.userData = { label: text };
  return sprite;
}

function addTrees(
  world: WorldData,
  group: THREE.Group,
  materialFactory: MaterialFactory,
  disposables: Disposable[],
) {
  const trees = world.trees ?? [];
  if (trees.length === 0) return;
  const trunk = new THREE.CylinderGeometry(0.14, 0.24, 2.5, 6);
  const palmTrunk = new THREE.CylinderGeometry(0.11, 0.19, 3.0, 6);
  const crownBroad = new THREE.DodecahedronGeometry(1.45, 0);
  const crownRound = new THREE.IcosahedronGeometry(1.3, 0);
  const crownCone = new THREE.ConeGeometry(1.35, 2.5, 7);
  const crownFrond = new THREE.ConeGeometry(1.6, 0.85, 6);
  const potGeo = new THREE.CylinderGeometry(0.45, 0.36, 0.42, 6);
  const trunkMaterial = materialFactory("#5e4632", 0.9, 0);
  const palmTrunkMaterial = materialFactory("#705941", 0.88, 0);
  const potMaterial = materialFactory("#9a5b3e", 0.85, 0);
  const foliageDark = materialFactory("#2f6341", 0.76, 0);
  const foliageMid = materialFactory("#3e6e4d", 0.75, 0);
  const foliageBright = materialFactory("#4e8249", 0.74, 0);
  const blossomFlamboyant = materialFactory("#c85232", 0.7, 0);
  const blossomLagerstroemia = materialFactory("#9b5ea2", 0.72, 0);
  const blossomCassia = materialFactory("#d9a738", 0.72, 0);
  disposables.push(trunk, palmTrunk, crownBroad, crownRound, crownCone, crownFrond, potGeo);
  trees.forEach((tree, index) => {
    const root = new THREE.Group();
    root.name = `tree:${tree.localId}`;
    root.position.set(tree.position[0], 0, tree.position[1]);
    const treeHeight = tree.height ?? 4.5;
    let hash = index * 17;
    for (const ch of tree.localId) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) | 0;
    const archetype = Math.abs(hash) % 6;

    // Concrete/terracotta street tree planter ring at the base
    const planter = new THREE.Mesh(potGeo, potMaterial);
    planter.position.y = 0.21;
    root.add(planter);

    if (archetype === 0) {
      // Bàng (Tropical Almond) — tiered pagoda horizontal crowns
      const trunkMesh = new THREE.Mesh(trunk, trunkMaterial);
      trunkMesh.scale.y = treeHeight / 3.8;
      trunkMesh.position.y = treeHeight * 0.32;
      root.add(trunkMesh);
      for (let tier = 0; tier < 3; tier++) {
        const tierMesh = new THREE.Mesh(crownBroad, tier === 1 ? foliageBright : foliageMid);
        tierMesh.userData["seasonalFoliage"] = true;
        const s = (treeHeight / 4.2) * (1.15 - tier * 0.24);
        tierMesh.scale.set(s * 1.35, s * 0.42, s * 1.35);
        tierMesh.position.y = treeHeight * (0.52 + tier * 0.21);
        root.add(tierMesh);
      }
    } else if (archetype === 1) {
      // Phượng vĩ (Flamboyant) — wide umbrella canopy with red-orange blossom clusters
      const trunkMesh = new THREE.Mesh(trunk, trunkMaterial);
      trunkMesh.scale.y = treeHeight / 4;
      trunkMesh.position.y = treeHeight * 0.28;
      const mainCanopy = new THREE.Mesh(crownBroad, foliageMid);
      mainCanopy.userData["seasonalFoliage"] = true;
      const s = Math.max(0.85, treeHeight / 3.8);
      mainCanopy.scale.set(s * 1.45, s * 0.55, s * 1.35);
      mainCanopy.position.y = treeHeight * 0.72;
      const topBlossom = new THREE.Mesh(crownRound, blossomFlamboyant);
      topBlossom.scale.set(s * 1.15, s * 0.38, s * 1.1);
      topBlossom.position.y = treeHeight * 0.9;
      root.add(trunkMesh, mainCanopy, topBlossom);
    } else if (archetype === 2) {
      // Sao đen / Dầu rái — tall straight trunk with layered conical/domed dark green crown
      const trunkMesh = new THREE.Mesh(trunk, trunkMaterial);
      trunkMesh.scale.set(0.95, treeHeight / 3.2, 0.95);
      trunkMesh.position.y = treeHeight * 0.38;
      const lowerCrown = new THREE.Mesh(crownCone, foliageDark);
      lowerCrown.userData["seasonalFoliage"] = true;
      const s = Math.max(0.8, treeHeight / 4);
      lowerCrown.scale.set(s * 1.05, s * 1.1, s * 1.05);
      lowerCrown.position.y = treeHeight * 0.74;
      const upperCrown = new THREE.Mesh(crownRound, foliageMid);
      upperCrown.userData["seasonalFoliage"] = true;
      upperCrown.scale.set(s * 0.75, s * 0.75, s * 0.75);
      upperCrown.position.y = treeHeight * 0.98;
      root.add(trunkMesh, lowerCrown, upperCrown);
    } else if (archetype === 3) {
      // Cau / Dừa cảnh (Areca Palm) — slender ringed trunk with radiating tropical frond crown
      const trunkMesh = new THREE.Mesh(palmTrunk, palmTrunkMaterial);
      trunkMesh.scale.y = treeHeight / 3.2;
      trunkMesh.position.y = treeHeight * 0.42;
      const frondLower = new THREE.Mesh(crownFrond, foliageBright);
      frondLower.userData["seasonalFoliage"] = true;
      const s = Math.max(0.8, treeHeight / 4);
      frondLower.scale.set(s * 1.15, s * 0.65, s * 1.15);
      frondLower.position.y = treeHeight * 0.84;
      const frondUpper = new THREE.Mesh(crownFrond, foliageMid);
      frondUpper.userData["seasonalFoliage"] = true;
      frondUpper.scale.set(s * 0.85, s * 0.8, s * 0.85);
      frondUpper.position.y = treeHeight * 0.96;
      frondUpper.rotation.y = Math.PI / 6;
      root.add(trunkMesh, frondLower, frondUpper);
    } else if (archetype === 4) {
      // Bằng lăng tím (Purple Crape Myrtle) — rounded multi-lobe crown with violet-purple blossoms
      const trunkMesh = new THREE.Mesh(trunk, trunkMaterial);
      trunkMesh.scale.y = treeHeight / 4;
      trunkMesh.position.y = treeHeight * 0.28;
      const baseCanopy = new THREE.Mesh(crownRound, foliageMid);
      baseCanopy.userData["seasonalFoliage"] = true;
      const s = Math.max(0.8, treeHeight / 4);
      baseCanopy.scale.set(s * 1.15, s * 0.85, s * 1.15);
      baseCanopy.position.y = treeHeight * 0.7;
      const purpleCrown = new THREE.Mesh(crownBroad, blossomLagerstroemia);
      purpleCrown.scale.set(s * 0.92, s * 0.55, s * 0.92);
      purpleCrown.position.y = treeHeight * 0.9;
      root.add(trunkMesh, baseCanopy, purpleCrown);
    } else {
      // Muồng hoàng yến / Me tây (Golden Shower / Tamarind) — multi-puff dome with golden accent
      const trunkMesh = new THREE.Mesh(trunk, trunkMaterial);
      trunkMesh.scale.y = treeHeight / 4;
      trunkMesh.position.y = treeHeight * 0.28;
      const s = Math.max(0.8, treeHeight / 4);
      const mainCanopy = new THREE.Mesh(crownBroad, foliageBright);
      mainCanopy.userData["seasonalFoliage"] = true;
      mainCanopy.scale.set(s * 1.25, s * 0.75, s * 1.2);
      mainCanopy.position.y = treeHeight * 0.72;
      const goldenPuff = new THREE.Mesh(crownRound, blossomCassia);
      goldenPuff.scale.set(s * 0.85, s * 0.45, s * 0.85);
      goldenPuff.position.y = treeHeight * 0.88;
      root.add(trunkMesh, mainCanopy, goldenPuff);
    }
    group.add(root);
  });
}

function addProps(
  world: WorldData,
  group: THREE.Group,
  materialFactory: MaterialFactory,
  disposables: Disposable[],
) {
  const props = world.props ?? [];
  if (props.length === 0) return;
  const poleGeometry = new THREE.CylinderGeometry(0.08, 0.13, 6.2, 6);
  const crossArmGeometry = new THREE.BoxGeometry(1.1, 0.09, 0.09);
  const transformerGeometry = new THREE.CylinderGeometry(0.22, 0.22, 0.65, 8);
  const lampArmGeometry = new THREE.BoxGeometry(0.1, 0.08, 1.1);
  const lampGeometry = new THREE.BoxGeometry(0.38, 0.14, 0.58);
  const benchSeatGeometry = new THREE.BoxGeometry(1.4, 0.08, 0.46);
  const benchBackGeometry = new THREE.BoxGeometry(1.4, 0.36, 0.07);
  const benchLegGeometry = new THREE.BoxGeometry(0.08, 0.42, 0.44);
  const material = materialFactory("#69747a", 0.45, 0.5);
  const darkMetal = materialFactory("#454d52", 0.5, 0.6);
  const woodMaterial = materialFactory("#8c5e3c", 0.8, 0.05);
  disposables.push(
    poleGeometry,
    crossArmGeometry,
    transformerGeometry,
    lampArmGeometry,
    lampGeometry,
    benchSeatGeometry,
    benchBackGeometry,
    benchLegGeometry,
  );
  props.forEach((prop) => {
    const root = new THREE.Group();
    root.name = `prop:${prop.localId}`;
    root.position.set(prop.position[0], 0, prop.position[1]);
    if (prop.kind === "bench") {
      const seat = new THREE.Mesh(benchSeatGeometry, woodMaterial);
      seat.position.y = 0.44;
      const back = new THREE.Mesh(benchBackGeometry, woodMaterial);
      back.position.set(0, 0.64, -0.2);
      const legL = new THREE.Mesh(benchLegGeometry, darkMetal);
      legL.position.set(-0.55, 0.21, 0);
      const legR = new THREE.Mesh(benchLegGeometry, darkMetal);
      legR.position.set(0.55, 0.21, 0);
      root.add(seat, back, legL, legR);
      group.add(root);
      return;
    }
    const pole = new THREE.Mesh(poleGeometry, material);
    pole.position.y = 3.1;
    root.add(pole);
    if (prop.kind === "electric_pole") {
      const arm1 = new THREE.Mesh(crossArmGeometry, darkMetal);
      arm1.position.y = 5.6;
      const arm2 = new THREE.Mesh(crossArmGeometry, darkMetal);
      arm2.position.y = 5.1;
      const transformer = new THREE.Mesh(transformerGeometry, darkMetal);
      transformer.position.set(0.28, 4.3, 0);
      root.add(arm1, arm2, transformer);
    }
    if (prop.kind === "street_light") {
      const arm = new THREE.Mesh(lampArmGeometry, darkMetal);
      arm.position.set(0, 5.85, 0.35);
      const lampMaterial = material.clone();
      disposables.push(lampMaterial);
      const lamp = new THREE.Mesh(lampGeometry, lampMaterial);
      lamp.userData["existingStreetLight"] = true;
      lamp.position.set(0, 5.8, 0.72);
      root.add(arm, lamp);
    }
    group.add(root);
  });
}

function polylineMidpoint(points: Position2[]): Position2 {
  if (points.length === 0) return [0, 0];
  if (points.length === 1) return points[0]!;
  let total = 0;
  const lengths: number[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const seg = Math.hypot(points[i + 1]![0] - points[i]![0], points[i + 1]![1] - points[i]![1]);
    lengths.push(seg);
    total += seg;
  }
  const half = total / 2;
  let acc = 0;
  for (let i = 0; i < lengths.length; i++) {
    const seg = lengths[i]!;
    if (acc + seg >= half && seg > 0) {
      const t = (half - acc) / seg;
      return [
        points[i]![0] + (points[i + 1]![0] - points[i]![0]) * t,
        points[i]![1] + (points[i + 1]![1] - points[i]![1]) * t,
      ];
    }
    acc += seg;
  }
  return points[Math.floor(points.length / 2)]!;
}

function addHomeLotTreatment(
  world: WorldData,
  group: THREE.Group,
  materialFactory: MaterialFactory,
  disposables: Disposable[],
) {
  const turfMaterial = materialFactory("#b8c29b", 0.94, 0);
  const curbMaterial = materialFactory("#e7dfd0", 0.78, 0.02);
  const postMaterial = materialFactory("#385d52", 0.65, 0.08);
  const apronMaterial = materialFactory("#b9b1a1", 0.9, 0);
  const postGeo = new THREE.CylinderGeometry(0.11, 0.13, 0.58, 6);
  disposables.push(postGeo);

  for (const lot of world.lots) {
    if (!lot.confirmed || lot.status !== "empty") continue;
    const lotGroup = new THREE.Group();
    lotGroup.name = `lot:${lot.localId}`;
    lotGroup.userData = {
      localId: lot.localId,
      featureId: lot.localId,
      featureType: "lot",
      confidence: lot.provenance.quality,
    };

    const turf = createSurfaceMeshes(lot.geometry, 0.06, 0.01, turfMaterial, disposables);
    turf.name = `lot-surface:${lot.localId}`;
    lotGroup.add(turf);

    const outer = polygonsOf(lot.geometry)[0]?.coordinates[0];
    const corners = outer ? ringWithoutClosure(outer) : [];
    corners.forEach(([x, z], idx) => {
      const post = new THREE.Mesh(postGeo, postMaterial);
      post.position.set(x, 0.29, z);
      post.castShadow = true;
      lotGroup.add(post);

      const next = corners[(idx + 1) % corners.length];
      if (!next) return;
      const dx = next[0] - x;
      const dz = next[1] - z;
      const length = Math.hypot(dx, dz);
      if (length < 0.4) return;
      const isFrontEdge = idx === 0;
      if (isFrontEdge && length > 2.4) {
        const sideSpan = (length - 2.2) / 2;
        for (const sign of [-1, 1] as const) {
          const offset = (length / 2 - sideSpan / 2) * sign;
          const beamGeo = new THREE.BoxGeometry(sideSpan, 0.2, 0.16);
          disposables.push(beamGeo);
          const beam = new THREE.Mesh(beamGeo, curbMaterial);
          const midX = (x + next[0]) / 2 + (dx / length) * offset;
          const midZ = (z + next[1]) / 2 + (dz / length) * offset;
          beam.position.set(midX, 0.12, midZ);
          beam.rotation.y = -Math.atan2(dz, dx);
          lotGroup.add(beam);
        }
        const apronGeo = new THREE.BoxGeometry(2.2, 0.05, 1.3);
        disposables.push(apronGeo);
        const apron = new THREE.Mesh(apronGeo, apronMaterial);
        apron.position.set((x + next[0]) / 2, 0.04, (z + next[1]) / 2 - 0.6);
        apron.rotation.y = -Math.atan2(dz, dx);
        lotGroup.add(apron);
      } else {
        const beamGeo = new THREE.BoxGeometry(length, 0.2, 0.16);
        disposables.push(beamGeo);
        const beam = new THREE.Mesh(beamGeo, curbMaterial);
        beam.position.set((x + next[0]) / 2, 0.12, (z + next[1]) / 2);
        beam.rotation.y = -Math.atan2(dz, dx);
        lotGroup.add(beam);
      }
    });

    group.add(lotGroup);
  }
}

interface MassingEntry {
  item: PlannedMassingItem;
  baseElevation: number;
}

function buildMassingShell(entries: readonly MassingEntry[]) {
  const batches = new Map<
    string,
    { baseElevation: number; depth: number; shapes: THREE.Shape[]; colors: string[] }
  >();
  for (const { item, baseElevation } of entries) {
    const depth = Math.max(item.wallHeight, MIN_SURFACE_DEPTH);
    const key = `${baseElevation}:${depth}`;
    let batch = batches.get(key);
    if (!batch) {
      batch = { baseElevation, depth, shapes: [], colors: [] };
      batches.set(key, batch);
    }
    const color = saigonWallColorFor(item.sourceBuildingId);
    for (const polygon of polygonsOf(item.footprint)) {
      batch.shapes.push(shapeForPolygon(polygon));
      batch.colors.push(color);
    }
  }
  const parts: THREE.BufferGeometry[] = [];
  for (const { baseElevation, depth, shapes, colors } of batches.values()) {
    const geometry = extrudeSurface(shapes, depth);
    paintExtrudedShellColors(geometry, colors, depth);
    if (baseElevation !== 0) geometry.translate(0, baseElevation, 0);
    parts.push(geometry);
  }
  const shell = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  if (!shell) throw new Error("MASSING_SHELL_MERGE_FAILED");
  shell.computeBoundingBox();
  shell.computeBoundingSphere();
  return shell;
}

function addEstimatedMassingItem(
  item: PlannedMassingItem,
  baseElevation: number,
  group: THREE.Group,
  wallMaterial: THREE.MeshLambertMaterial | THREE.MeshStandardMaterial,
  disposables: Disposable[],
) {
  const itemGroup = new THREE.Group();
  itemGroup.name = `estimated-building:${item.localId}`;
  itemGroup.userData = {
    localId: item.localId,
    sourceBuildingId: item.sourceBuildingId,
    featureId: item.sourceBuildingId,
    featureType: "building",
    confidence: "unknown",
    origin: "estimated_procedural",
    estimated: true,
    estimatedLevels: item.levels,
    estimatedWallHeight: item.wallHeight,
    estimatedRoofType: item.roofType,
    provenance: { origin: "estimated_procedural", estimated: true },
  };
  const shell = createSurfaceMeshes(
    item.footprint,
    item.wallHeight,
    baseElevation,
    wallMaterial,
    disposables,
    saigonWallColorFor(item.sourceBuildingId),
  );
  shell.name = `estimated-shell:${item.localId}`;
  shell.userData["origin"] = "estimated_procedural";
  shell.userData["estimated"] = true;
  itemGroup.add(shell);

  group.add(itemGroup);
}

export function createMassingFacadesMesh(
  instances: readonly PlannedFacadeInstance[],
  disposables: Disposable[],
): THREE.InstancedMesh | null {
  if (instances.length === 0) return null;
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const material = new THREE.MeshLambertMaterial();
  const instanced = new THREE.InstancedMesh(unitBox, material, instances.length);
  instanced.name = "estimated-facades:instanced";
  instanced.castShadow = false;
  instanced.receiveShadow = false;
  instanced.raycast = () => {};
  instanced.userData = {
    nonPickable: true,
    origin: "estimated_procedural",
    estimated: true,
  };

  const dummy = new THREE.Object3D();
  const colorCache = new Map<string, THREE.Color>();
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let index = 0; index < instances.length; index += 1) {
    const inst = instances[index]!;
    dummy.position.set(inst.x, inst.y, inst.z);
    dummy.rotation.set(0, inst.angle, 0);
    dummy.scale.set(inst.sx, inst.sy, inst.sz);
    dummy.updateMatrix();
    instanced.setMatrixAt(index, dummy.matrix);

    let color = colorCache.get(inst.color);
    if (!color) {
      color = new THREE.Color(inst.color);
      colorCache.set(inst.color, color);
    }
    instanced.setColorAt(index, color);

    const halfXZ = (inst.sx + inst.sz) * 0.5;
    const halfY = inst.sy * 0.5;
    if (inst.x - halfXZ < minX) minX = inst.x - halfXZ;
    if (inst.x + halfXZ > maxX) maxX = inst.x + halfXZ;
    if (inst.y - halfY < minY) minY = inst.y - halfY;
    if (inst.y + halfY > maxY) maxY = inst.y + halfY;
    if (inst.z - halfXZ < minZ) minZ = inst.z - halfXZ;
    if (inst.z + halfXZ > maxZ) maxZ = inst.z + halfXZ;
  }

  instanced.instanceMatrix.needsUpdate = true;
  if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
  const boundsBox = new THREE.Box3(
    new THREE.Vector3(minX, minY, minZ),
    new THREE.Vector3(maxX, maxY, maxZ),
  );
  instanced.boundingBox = boundsBox;
  instanced.boundingSphere = boundsBox.getBoundingSphere(new THREE.Sphere());
  disposables.push(unitBox, material, instanced);
  return instanced;
}

export function createUrbanInfillGroup(
  infillPlan: UrbanInfillPlan | null | undefined,
  disposables: Disposable[],
  plasterTexture?: THREE.Texture | null,
): THREE.Group | null {
  if (!infillPlan || infillPlan.items.length === 0) return null;

  const infillGroup = new THREE.Group();
  infillGroup.name = "estimated-urban-infill";
  infillGroup.userData = {
    nonPickable: true,
    origin: infillPlan.origin,
    estimated: true,
    algoVersion: infillPlan.algoVersion,
    seed: infillPlan.seed,
    provenance: { origin: infillPlan.origin, estimated: true },
  };

  const shellGeometry = new THREE.BoxGeometry(1, 1, 1);
  const shellMaterial = new THREE.MeshLambertMaterial(
    plasterTexture ? { map: plasterTexture } : undefined,
  );
  const shellsMesh = new THREE.InstancedMesh(shellGeometry, shellMaterial, infillPlan.items.length);
  shellsMesh.name = "infill-shells:instanced";
  shellsMesh.castShadow = true;
  shellsMesh.receiveShadow = true;
  shellsMesh.raycast = () => {};
  shellsMesh.userData = {
    nonPickable: true,
    origin: infillPlan.origin,
    estimated: true,
  };

  const vecX = new THREE.Vector3();
  const vecY = new THREE.Vector3();
  const vecZ = new THREE.Vector3();
  const matrix = new THREE.Matrix4();
  const colorCache = new Map<string, THREE.Color>();
  const getColor = (hex: string) => {
    let color = colorCache.get(hex);
    if (!color) {
      color = new THREE.Color(hex);
      colorCache.set(hex, color);
    }
    return color;
  };

  const inlayDepth = 0.04;
  const bandInstances: Array<{
    x: number;
    y: number;
    z: number;
    w: number;
    h: number;
    d: number;
    ox: number;
    oz: number;
    color: string;
  }> = [];

  for (let index = 0; index < infillPlan.items.length; index += 1) {
    const item = infillPlan.items[index]!;
    const frame = infillItemFrame(item);
    const c = frame.cos;
    const s = frame.sin;
    vecX.set(c * item.width, 0, s * item.width);
    vecY.set(0, item.heightMetres, 0);
    vecZ.set(-s * item.depth, 0, c * item.depth);
    matrix.makeBasis(vecX, vecY, vecZ);
    const cy = item.heightMetres * 0.5;
    matrix.setPosition(item.center[0], cy, item.center[1]);
    shellsMesh.setMatrixAt(index, matrix);
    shellsMesh.setColorAt(index, getColor(item.bodyColor));

    const ox = frame.ox;
    const oz = frame.oz;
    const frontX = frame.frontCenter[0] - ox * inlayDepth * 0.5;
    const frontZ = frame.frontCenter[1] - oz * inlayDepth * 0.5;
    const wrapX = frame.frontCenter[0] - ox * item.depth * 0.5;
    const wrapZ = frame.frontCenter[1] - oz * item.depth * 0.5;
    const shutterHeight = Math.min(2.3, item.heightMetres * 0.28);
    bandInstances.push({
      x: frontX,
      y: shutterHeight * 0.5 + 0.04,
      z: frontZ,
      w: item.width * 0.72,
      h: shutterHeight,
      d: inlayDepth,
      ox,
      oz,
      color: item.shutterColor,
    });
    // Wrap floor-slab and parapet coping bands flush around all four faces (0 extra draws/tris, stays strictly inside shell envelope).
    for (let floor = 1; floor < item.floors; floor += 1) {
      bandInstances.push({
        x: wrapX,
        y: (floor * item.heightMetres) / item.floors,
        z: wrapZ,
        w: item.width,
        h: 0.18,
        d: item.depth,
        ox,
        oz,
        color: item.bandColor,
      });
    }
    bandInstances.push({
      x: wrapX,
      y: item.heightMetres - 0.12,
      z: wrapZ,
      w: item.width,
      h: 0.2,
      d: item.depth,
      ox,
      oz,
      color: item.bandColor,
    });
  }

  shellsMesh.instanceMatrix.needsUpdate = true;
  if (shellsMesh.instanceColor) shellsMesh.instanceColor.needsUpdate = true;
  shellsMesh.computeBoundingBox();
  shellsMesh.computeBoundingSphere();
  infillGroup.add(shellsMesh);
  disposables.push(shellGeometry, shellMaterial, shellsMesh);

  let meshCount = 1;
  if (bandInstances.length > 0) {
    const bandGeometry = new THREE.BoxGeometry(1, 1, 1);
    // Bias the flush inlay faces in the depth buffer, not their world positions.
    const bandMaterial = new THREE.MeshLambertMaterial({
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const bandsMesh = new THREE.InstancedMesh(bandGeometry, bandMaterial, bandInstances.length);
    bandsMesh.name = "infill-facade-bands:instanced";
    bandsMesh.castShadow = false;
    bandsMesh.receiveShadow = false;
    bandsMesh.raycast = () => {};
    bandsMesh.userData = {
      nonPickable: true,
      origin: infillPlan.origin,
      estimated: true,
    };

    for (let index = 0; index < bandInstances.length; index += 1) {
      const band = bandInstances[index]!;
      vecX.set(band.oz * band.w, 0, -band.ox * band.w);
      vecY.set(0, band.h, 0);
      vecZ.set(band.ox * band.d, 0, band.oz * band.d);
      matrix.makeBasis(vecX, vecY, vecZ);
      matrix.setPosition(band.x, band.y, band.z);
      bandsMesh.setMatrixAt(index, matrix);
      bandsMesh.setColorAt(index, getColor(band.color));
    }

    bandsMesh.instanceMatrix.needsUpdate = true;
    if (bandsMesh.instanceColor) bandsMesh.instanceColor.needsUpdate = true;
    bandsMesh.computeBoundingBox();
    bandsMesh.computeBoundingSphere();
    infillGroup.add(bandsMesh);
    disposables.push(bandGeometry, bandMaterial, bandsMesh);
    meshCount += 1;
  }

  infillGroup.userData["meshCount"] = meshCount;
  return infillGroup;
}

export function buildWorldMeshes(
  world: WorldData,
  materialFactory: MaterialFactory,
  labelLanguage?: "vi" | "en",
  massingPlan?: MassingPlan | null,
  facadePlan?: MassingFacadePlan | null,
  infillPlan?: UrbanInfillPlan | null,
  streetBatching: "instanced" | "baked" = "instanced",
  wind?: THREE.Vector2,
  preparedHouses?: PackedNeighborhoodLayout,
): WorldMeshBundle {
  const disposables: Disposable[] = [];
  const group = new THREE.Group();
  group.name = `world:${world.manifest.datasetRevision}`;
  const layers: Record<LayerName, THREE.Group> = {
    roads: new THREE.Group(),
    buildings: new THREE.Group(),
    trees: new THREE.Group(),
    props: new THREE.Group(),
    labels: new THREE.Group(),
  };
  Object.entries(layers).forEach(([name, layer]) => {
    layer.name = `layer:${name}`;
    group.add(layer);
  });

  const roadMaterials = new Map<string, THREE.MeshStandardMaterial>();
  const wetness = { value: 0 };
  const asphaltGrainTexture =
    world.roads.length > 0 ? createAsphaltGrainTexture(disposables) : null;
  const roadSurfaceMaterial = (style: ReturnType<typeof resolveRoadSurfaceStyle>) => {
    const key = `${style.styleClass}:${style.color}:${style.roughness}:${style.metalness}`;
    let material = roadMaterials.get(key);
    if (!material) {
      material = materialFactory(style.color, style.roughness, style.metalness).clone();
      if (
        asphaltGrainTexture &&
        style.styleClass !== "surveyed_concrete" &&
        style.styleClass !== "surveyed_paving" &&
        style.styleClass !== "alley_concrete"
      ) {
        material.map = asphaltGrainTexture;
        finishAsphalt(material, wetness);
      }
      material.polygonOffset = true;
      material.polygonOffsetFactor = style.polygonOffsetFactor;
      material.polygonOffsetUnits = style.polygonOffsetUnits;
      roadMaterials.set(key, material);
      disposables.push(material);
    }
    return material;
  };
  const roadMeshes = new Map<RoadSegment, THREE.Mesh>();
  const roofMaterials = new Map<string, THREE.MeshStandardMaterial>();
  const houseMaterials =
    (massingPlan && massingPlan.items.length > 0) ||
    (infillPlan && infillPlan.items.length > 0) ||
    world.buildings.length > 0
      ? createHouseMaterialSet(disposables)
      : null;
  // Reuse houseMaterials Lambert+map+vertexColor shader for canonical plastered walls & terrace caps (0 extra programs).
  const plasteredWallMaterial = (
    color: string,
    roughness: number,
    metalness: number,
  ): { material: THREE.Material; vertexColorHex?: string } => {
    if (houseMaterials?.plasterTexture) {
      return { material: houseMaterials.wallPlaster, vertexColorHex: color };
    }
    return { material: materialFactory(color, roughness, metalness) };
  };
  const terraceRoofMaterial = (
    color: string,
    roughness: number,
    metalness: number,
  ): { material: THREE.Material; vertexColorHex?: string } => {
    if (houseMaterials?.terraceTexture) {
      return { material: houseMaterials.roofTerrace, vertexColorHex: color };
    }
    return { material: materialFactory(color, roughness, metalness) };
  };
  const pickProxies = new Set<THREE.Mesh>();
  const mergedStaticMeshes: THREE.Mesh[] = [];
  const estimatedPickProxies = new Set<THREE.Mesh>();
  const estimatedMergedMeshes: THREE.Mesh[] = [];
  let estimatedMassingGroup: THREE.Group | null = null;
  let focalStreetscape: FocalStreetscapeBundle | null = null;
  const confidenceOriginals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  const confidenceVariants = new Map<string, THREE.Material>();
  let disposed = false;
  let confidenceVisible = false;
  let selectedFeatureId: string | null = null;
  const labelDisposables: Disposable[] = [];
  let planLabelScale = 0;
  let planLabelView: PlanLabelView | undefined;
  let layoutLabels: BuildingLabelBatchResult["setPlanScale"] | undefined;
  let currentLabelLanguage = labelLanguage;
  const landmarks = planFocalLandmarks(world, massingPlan);
  const home = planFocalHome(world, landmarks);
  if (landmarks && facadePlan && massingPlan) {
    facadePlan = alignStreetFacades(facadePlan, massingPlan, landmarks.streetMassing);
  }
  const showBuildingLabel = (building: Building) =>
    !building.hidden && (confidenceVisible || !landmarks?.yardFrontages.has(building.localId));

  const buildingLabelPosition = (building: Building) =>
    surfaceCentroid(
      !confidenceVisible && building === landmarks?.northeast
        ? landmarks.kiosk.geometry
        : !confidenceVisible && landmarks
          ? (landmarks.streetBuildings.get(building.localId)?.geometry ??
            landmarks.streetMassing.get(building.localId)?.footprint ??
            building.geometry)
          : building.geometry,
    );

  function clearLabels() {
    layoutLabels = undefined;
    labelDisposables.forEach((d) => d.dispose());
    labelDisposables.length = 0;
    layers.labels.clear();
  }

  function rebuildLabels(lang: "vi" | "en" | undefined) {
    clearLabels();
    if (!lang) {
      const buildingLabels: Array<{ text: string; position: Position2 }> = [];
      world.buildings.forEach((building) => {
        if (showBuildingLabel(building)) {
          buildingLabels.push({
            text: building.localId,
            position: buildingLabelPosition(building),
          });
        }
      });
      const buildingLabelBatches = createBuildingLabelBatches(buildingLabels, labelDisposables);
      if (buildingLabelBatches) {
        layers.labels.add(buildingLabelBatches.group);
      } else {
        buildingLabels.forEach(({ text, position }) => {
          layers.labels.add(createLabelSprite(text, position, labelDisposables));
        });
      }
      world.lots.forEach((lot) => {
        if (lot.status !== "empty") return;
        const marker = createLabelSprite(
          lot.localId,
          surfaceCentroid(lot.geometry),
          labelDisposables,
        );
        marker.name = `label:${lot.localId}`;
        marker.userData["featureId"] = lot.localId;
        marker.userData["featureType"] = "lot";
        layers.labels.add(marker);
      });
      return;
    }

    const planLabels: BuildingLabelInput[] = [];
    world.roads.forEach((road) => {
      const name = ROAD_DISPLAY_NAMES[road.localId];
      const mapped = (homeFootwayLabel(world, road) ?? name)?.[lang];
      const fallback =
        road.roadClass === "alley"
          ? lang === "vi"
            ? "Hẻm nội bộ"
            : "Alley"
          : lang === "vi"
            ? "Đường khu phố"
            : "Street";
      planLabels.push({
        featureId: road.localId,
        text: mapped ?? fallback,
        position: polylineMidpoint(road.polylineENU),
        detail: !name,
      });
    });
    world.buildings.forEach((building) => {
      if (!showBuildingLabel(building)) return;
      if (world === HOME_NEIGHBORHOOD && building.localId === FOCAL_HOME_ID) return;
      const mapped = BUILDING_DISPLAY_NAMES[building.localId]?.[lang];
      if (!mapped) return;
      planLabels.push({
        featureId: building.localId,
        text: mapped,
        position: buildingLabelPosition(building),
        detail: true,
      });
    });

    if (world === HOME_NEIGHBORHOOD) {
      const priority = (label: BuildingLabelInput) =>
        !label.detail ? 0 : label.featureId && BUILDING_DISPLAY_NAMES[label.featureId] ? 1 : 2;
      planLabels.sort((a, b) => priority(a) - priority(b));
    }
    const batches = createBuildingLabelBatches(planLabels, labelDisposables);
    if (batches) {
      layers.labels.add(batches.group);
      layoutLabels = batches.setPlanScale;
      if (planLabelScale) layoutLabels(planLabelScale, planLabelView, selectedFeatureId);
    }
    planLabels.forEach(({ text, position }) => {
      if (!batches) {
        layers.labels.add(createLabelSprite(text, position, labelDisposables));
      } else {
        const tag = new THREE.Object3D();
        tag.position.set(position[0], 0.5, position[1]);
        tag.userData = { label: text };
        layers.labels.add(tag);
      }
    });
  }

  const structureSidewalksByRoad = new Map<string, StructureSidewalkPiece[]>();
  for (const piece of getCachedStructureSidewalks(world)) {
    const list = structureSidewalksByRoad.get(piece.roadId);
    if (list) list.push(piece);
    else structureSidewalksByRoad.set(piece.roadId, [piece]);
  }
  let estimatedStructureSidewalkMaterial: THREE.Material | null = null;
  const getEstimatedStructureSidewalkMaterial = () => {
    estimatedStructureSidewalkMaterial ??= materialFactory("#aaa393", 0.95, 0);
    return estimatedStructureSidewalkMaterial;
  };
  const estimatedStructureSidewalkGroup = new THREE.Group();
  estimatedStructureSidewalkGroup.name = "estimated-structure-sidewalks";
  estimatedStructureSidewalkGroup.userData = {
    origin: "estimated_procedural",
    estimated: true,
    nonPickable: true,
  };
  const deferPickProxies =
    world.buildings.length + world.roads.length >= OFF_SCENE_PICK_PROXY_THRESHOLD;
  const disposedEarly = new Set<Disposable>();
  const deferredRoadIds = new Set<string>();
  const deferredBuildingIds = new Set<string>();
  const deferredCoveredBuildings: Building[] = [];
  const inspectionFootprints = new Map<string, Building>();
  const batchInspection = streetBatching === "baked" && landmarks !== null;
  const deferredMassingItemIds = new Set<string>();
  const renderedMassingEntries: MassingEntry[] = [];

  const roadTempDisposables: Disposable[] = deferPickProxies ? [] : disposables;
  world.roads.forEach((road) => {
    const mesh = addRoad(
      road,
      layers.roads,
      roadSurfaceMaterial,
      materialFactory,
      getEstimatedStructureSidewalkMaterial,
      roadTempDisposables,
      estimatedStructureSidewalkGroup,
      structureSidewalksByRoad.get(road.localId),
    );
    if (mesh) roadMeshes.set(road, mesh);
  });
  const roadJunctionHulls = addRoadJunctionCoverage(world.roads, roadMeshes);
  // Reuse inspection-only proxies for the source buildings beneath the yard illustration.
  const massingCoveredIds = new Set(landmarks?.yardFrontages);
  if (landmarks) for (const id of landmarks.streetBuildings.keys()) massingCoveredIds.add(id);
  if (massingPlan && massingPlan.items.length > 0) {
    const canonicalById = new Map(world.buildings.map((building) => [building.localId, building]));
    for (const planned of massingPlan.items) {
      const item =
        planned.localId === landmarks?.row.localId
          ? landmarks.row
          : (landmarks?.streetMassing.get(planned.sourceBuildingId) ?? planned);
      const sourceBuilding = canonicalById.get(item.sourceBuildingId);
      if (!sourceBuilding || sourceBuilding.hidden) continue;
      if (assessWallHeight(sourceBuilding, world.manifest.isSynthetic).status === "unknown") {
        massingCoveredIds.add(sourceBuilding.localId);
        renderedMassingEntries.push({ item, baseElevation: sourceBuilding.baseElevation ?? 0 });
      }
    }
  }
  const buildingTempDisposables: Disposable[] =
    deferPickProxies && massingCoveredIds.size === 0 ? [] : disposables;
  const illustratedFronts = new THREE.Group();
  illustratedFronts.name = "illustrated-street-fronts";
  world.buildings.forEach((building) => {
    if (deferPickProxies && massingCoveredIds.has(building.localId)) {
      deferredCoveredBuildings.push(building);
      if (
        batchInspection &&
        !building.hidden &&
        !building.parts?.length &&
        (building.baseElevation ?? 0) === 0 &&
        assessWallHeight(building, world.manifest.isSynthetic).status === "unknown"
      ) {
        inspectionFootprints.set(building.localId, building);
      }
      const aligned =
        building.localId === FOCAL_HOME_ID
          ? home?.shell
          : landmarks?.streetBuildings.get(building.localId);
      if (
        aligned &&
        building !== landmarks?.northeast &&
        !landmarks?.yardFrontages.has(building.localId)
      ) {
        addBuilding(
          aligned,
          illustratedFronts,
          materialFactory,
          plasteredWallMaterial,
          terraceRoofMaterial,
          disposables,
          world.manifest.isSynthetic,
          roofMaterials,
        );
      }
      return;
    }
    addBuilding(
      building,
      layers.buildings,
      materialFactory,
      plasteredWallMaterial,
      terraceRoofMaterial,
      buildingTempDisposables,
      world.manifest.isSynthetic,
      roofMaterials,
    );
  });
  if (massingCoveredIds.size > 0 && !deferPickProxies) {
    layers.buildings.children.forEach((child) => {
      const featureId = child.userData["featureId"];
      if (typeof featureId !== "string" || !massingCoveredIds.has(featureId)) return;
      child.traverse((object) => {
        if (object instanceof THREE.Mesh) object.userData["coveredByMassing"] = true;
      });
    });
  }
  addHomeLotTreatment(world, layers.buildings, materialFactory, disposables);
  mergeStaticLayer(
    layers.roads,
    disposables,
    pickProxies,
    mergedStaticMeshes,
    deferPickProxies
      ? {
          discardMergedSources: true,
          disposedGeometries: disposedEarly,
          discardedParentIds: deferredRoadIds,
        }
      : undefined,
  );
  const mergedRoads = new Set(mergedStaticMeshes);
  if (deferPickProxies) {
    for (const d of roadTempDisposables) {
      if (!disposedEarly.has(d)) disposables.push(d);
    }
    roadMeshes.clear();
  }
  mergeStaticLayer(
    layers.buildings,
    disposables,
    pickProxies,
    mergedStaticMeshes,
    deferPickProxies && massingCoveredIds.size === 0
      ? {
          discardMergedSources: true,
          disposedGeometries: disposedEarly,
          discardedParentIds: deferredBuildingIds,
        }
      : undefined,
  );
  if (illustratedFronts.children.length) {
    mergeStaticLayer(illustratedFronts, disposables, pickProxies, mergedStaticMeshes);
    layers.buildings.add(illustratedFronts);
  }
  if (deferPickProxies && massingCoveredIds.size === 0) {
    for (const d of buildingTempDisposables) {
      if (!disposedEarly.has(d)) disposables.push(d);
    }
  }
  if (estimatedStructureSidewalkGroup.children.length > 0) {
    mergeNonPickableGroup(
      estimatedStructureSidewalkGroup,
      disposables,
      "estimated-structure-sidewalks:mesh",
    );
    layers.roads.add(estimatedStructureSidewalkGroup);
  }
  const streetTrimPlan = getStreetTrimPlan(world);
  const streetQuads = streetTrimPlan.quads;
  const streetTrimBatch = createStreetTrimGroup(streetQuads, disposables);
  const estimatedStreetStylingGroup = streetTrimBatch.group;
  if (estimatedStreetStylingGroup) {
    layers.roads.add(estimatedStreetStylingGroup);
  }
  const raisedSidewalkPlan = getCachedRaisedSidewalks(world);
  const raisedSidewalkBatches = createRaisedSidewalkMeshes(raisedSidewalkPlan, disposables);
  if (raisedSidewalkBatches.sourceMesh) {
    layers.roads.add(raisedSidewalkBatches.sourceMesh);
  }
  if (raisedSidewalkBatches.sourcePickProxyGroup) {
    layers.roads.add(raisedSidewalkBatches.sourcePickProxyGroup);
  }
  if (raisedSidewalkBatches.estimatedMesh) {
    layers.roads.add(raisedSidewalkBatches.estimatedMesh);
  }
  const activeStyleClasses = Object.entries(streetTrimPlan.styledRoadCounts)
    .filter(([, count]) => count > 0)
    .map(([styleClass]) => styleClass);
  layers.roads.userData["streetStyling"] = {
    origin: "estimated_procedural",
    styleClasses: activeStyleClasses,
    styledRoadCounts: streetTrimPlan.styledRoadCounts,
    countsByKind: { ...streetTrimPlan.countsByKind },
    trimMeshCount: streetTrimBatch.mesh ? 1 : 0,
    raisedSidewalkMeshCount:
      (raisedSidewalkBatches.sourceMesh ? 1 : 0) + (raisedSidewalkBatches.estimatedMesh ? 1 : 0),
    raisedSidewalkOrigin: raisedSidewalkPlan.origin,
    raisedSidewalkRunCount: raisedSidewalkPlan.runs.length,
    raisedSidewalkCountsByOrigin: raisedSidewalkPlan.countsByOrigin,
  };
  let neighborhoodHouses: ReturnType<typeof buildNeighborhoodHouses> | null = null;
  if (massingPlan && massingPlan.items.length > 0 && houseMaterials) {
    estimatedMassingGroup = new THREE.Group();
    estimatedMassingGroup.name = "estimated-massing";
    estimatedMassingGroup.userData = {
      origin: "estimated_procedural",
      estimated: true,
      seed: massingPlan.seed,
      provenance: { origin: "estimated_procedural", estimated: true },
    };
    if (deferPickProxies && renderedMassingEntries.length > 1) {
      for (const { item } of renderedMassingEntries) deferredMassingItemIds.add(item.localId);
      const immutable = isDeeplyImmutableWorld(world);
      const cached = immutable ? frozenMassingShellCache.get(world) : undefined;
      let mergedGeometry: THREE.BufferGeometry;
      if (cached?.massingPlan === massingPlan) {
        mergedGeometry = unpackHouseGeometry(cached.packed);
      } else {
        mergedGeometry = buildMassingShell(renderedMassingEntries);
        if (immutable) {
          const packed = packMergedBufferGeometry(mergedGeometry);
          if (packed) frozenMassingShellCache.set(world, { massingPlan, packed });
        }
      }
      const merged = new THREE.Mesh(mergedGeometry, houseMaterials.wallPlaster);
      merged.name = `merged:${houseMaterials.wallPlaster.uuid}`;
      merged.castShadow = true;
      merged.receiveShadow = true;
      merged.userData["mergedStatic"] = true;
      merged.userData["nonPickable"] = true;
      merged.userData["mergeKey"] = mergeBucketKey(merged, houseMaterials.wallPlaster);
      const mergedGroup = new THREE.Group();
      mergedGroup.name = "merged-static";
      mergedGroup.userData["nonPickable"] = true;
      mergedGroup.add(merged);
      estimatedMassingGroup.add(mergedGroup);
      disposables.push(mergedGeometry);
      estimatedMergedMeshes.push(merged);
    } else {
      for (const { item, baseElevation } of renderedMassingEntries) {
        addEstimatedMassingItem(
          item,
          baseElevation,
          estimatedMassingGroup,
          houseMaterials.wallPlaster,
          disposables,
        );
      }
      mergeStaticLayer(
        estimatedMassingGroup,
        disposables,
        estimatedPickProxies,
        estimatedMergedMeshes,
      );
    }
    if (landmarks) {
      const joined = new THREE.Group();
      joined.name = "illustrated-frontages";
      for (const { featureId, footprint, minY, maxY } of landmarks.frontages.shells) {
        const porch = featureId === landmarks.tower.corner.localId;
        const shell = createSurfaceMeshes(
          footprint,
          maxY - minY,
          minY,
          houseMaterials.wallPlaster,
          disposables,
          porch ? "#eddbbb" : saigonWallColorFor(featureId),
        );
        shell.name = featureId;
        shell.userData = {
          featureId,
          featureType: "building",
          origin: "estimated_procedural",
          confidence: "inferred",
          estimated: true,
          ...(porch ? landmarks.tower.selection : {}),
        };
        joined.add(shell);
      }
      mergeStaticLayer(joined, disposables, estimatedPickProxies, estimatedMergedMeshes);
      estimatedMassingGroup.add(joined);
    }
    for (const mergedMesh of estimatedMergedMeshes) {
      mergedMesh.userData["origin"] = "estimated_procedural";
      mergedMesh.userData["estimated"] = true;
    }
    neighborhoodHouses = buildNeighborhoodHouses(
      world,
      massingPlan,
      facadePlan,
      infillPlan,
      houseMaterials,
      disposables,
      world === HOME_NEIGHBORHOOD ? preparedHouses : undefined,
    );
    if (neighborhoodHouses.meshCount > 0) {
      estimatedMassingGroup.add(neighborhoodHouses.group);
    }
    if (facadePlan && facadePlan.instances.length > 0) {
      const facadeMesh = createMassingFacadesMesh(facadePlan.instances, disposables);
      if (facadeMesh) {
        estimatedMassingGroup.add(facadeMesh);
        if (streetBatching === "baked") bakeStreetBatch(facadeMesh, disposables);
        estimatedMassingGroup.userData["facades"] = {
          origin: "estimated_procedural",
          balconyBuildingCount: facadePlan.balconyBuildingCount,
          shopBuildingCount: facadePlan.shopBuildingCount,
          instanceCount: facadePlan.instances.length,
          meshCount: 1,
        };
      }
    }
    if (estimatedMassingGroup.children.length > 0) {
      layers.buildings.add(estimatedMassingGroup);
    } else {
      estimatedMassingGroup = null;
    }
  }
  const estimatedUrbanInfillGroup = createUrbanInfillGroup(
    infillPlan,
    disposables,
    houseMaterials?.plasterTexture ?? null,
  );
  if (estimatedUrbanInfillGroup) {
    layers.buildings.add(estimatedUrbanInfillGroup);
  }
  layers.buildings.userData["urbanInfill"] = {
    origin: infillPlan?.origin ?? "none",
    itemCount: infillPlan?.items.length ?? 0,
    meshCount: (estimatedUrbanInfillGroup?.userData["meshCount"] as number | undefined) ?? 0,
  };
  rebuildLabels(currentLabelLanguage);
  addTrees(world, layers.trees, materialFactory, disposables);
  addProps(world, layers.props, materialFactory, disposables);
  let inspectLandmarks: ((inspecting: boolean) => void) | undefined;
  if (landmarks) {
    const { kiosk, northeast } = landmarks;
    const kioskWall = plasteredWallMaterial(
      kiosk.facadeColor ?? northeast.facadeColor!,
      0.82,
      0.04,
    );
    const shop = createSurfaceMeshes(
      kiosk.geometry,
      kiosk.wallHeight,
      kiosk.baseElevation ?? northeast.baseElevation ?? 0,
      kioskWall.material,
      disposables,
      kioskWall.vertexColorHex,
    );
    shop.name = "illustrated-kiosk";
    shop.userData = {
      featureId: kiosk.localId,
      featureType: "building-part",
      parentFeatureId: northeast.localId,
      confidence: "inferred",
      origin: "estimated_procedural",
      estimated: true,
    };
    layers.buildings.add(shop);
    const { bankWing } = landmarks;
    const annexWall = plasteredWallMaterial(bankWing.bank.facadeColor!, 0.82, 0.04);
    const annex = createSurfaceMeshes(
      bankWing.footprint,
      bankWing.height,
      0,
      annexWall.material,
      disposables,
      annexWall.vertexColorHex,
    );
    annex.name = "illustrated-bank-wing";
    annex.userData = {
      featureId: bankWing.bank.localId,
      featureType: "building",
      origin: "estimated_procedural",
      estimated: true,
      estimatedLevels: bankWing.levels,
      estimatedWallHeight: bankWing.height,
      estimatedRoofType: "flat",
      confidence: "inferred",
    };
    layers.buildings.add(annex);
    const { corner, start, top, selection } = landmarks.tower;
    const wall = plasteredWallMaterial(corner.facadeColor ?? "#e7dbc8", 0.82, 0.04);
    const upperStoreys = createSurfaceMeshes(
      corner.geometry,
      top - start,
      start,
      wall.material,
      disposables,
      wall.vertexColorHex,
    );
    upperStoreys.name = "estimated-storeys:" + corner.localId;
    upperStoreys.userData = {
      ...selection,
      origin: selection.estimatedOrigin,
      estimated: true,
    };
    layers.buildings.add(upperStoreys);
    const podium = layers.buildings.getObjectByName(`building-part:${corner.localId}`);
    const source = podium?.userData;
    const illustration = { ...source, ...upperStoreys.userData, wallHeightStatus: "inferred" };
    inspectLandmarks = (inspecting) => {
      illustratedFronts.visible = !inspecting;
      shop.visible = !inspecting;
      annex.visible = !inspecting;
      upperStoreys.visible = !inspecting;
      if (podium && source) podium.userData = inspecting ? source : illustration;
    };
    inspectLandmarks(false);
  }
  focalStreetscape = createFocalStreetscape(
    world,
    disposables,
    landmarks,
    infillPlan,
    houseMaterials?.terraceTexture,
    wind,
    home,
  );
  const storefront = focalStreetscape
    ? addStorefrontJoinery(focalStreetscape.group, disposables)
    : null;
  if (focalStreetscape) {
    addFocalCrossings(focalStreetscape.group, streetTrimBatch.mesh, streetQuads, disposables);
    layers.buildings.add(focalStreetscape.group);
    if (focalStreetscape.theatre) layers.buildings.add(focalStreetscape.theatre);
    if (focalStreetscape.streetTrees) layers.trees.add(focalStreetscape.streetTrees);
  }
  // Crossings adjust the lane dashes and remove paint from the facade batch before baking.
  if (streetBatching === "baked") {
    bakeStreetBatch(streetTrimBatch.mesh, disposables);
    bakeStreetBatch(
      focalStreetscape?.group.getObjectByName("focal-streetscape:details"),
      disposables,
    );
    bakeStreetBatch(
      focalStreetscape?.group.getObjectByName("focal-streetscape:joinery"),
      disposables,
    );
  }
  const nightWindows = createWorldNightWindows(
    world,
    massingPlan ?? null,
    disposables,
    storefront
      ? {
          buildingIds: HANDCRAFTED_FOCAL_BUILDING_IDS,
          panes: storefront.panes,
          sourcePaneCount: storefront.sourcePaneCount,
        }
      : undefined,
    neighborhoodHouses?.nightPanes,
  );
  if (nightWindows.group.children.length > 0) {
    layers.props.add(nightWindows.group);
  }

  function registerConfidenceOriginals(root: THREE.Object3D) {
    root.traverse((object) => {
      if (
        !(object instanceof THREE.Mesh) ||
        object.userData["mergedStatic"] ||
        object.userData["pickProxyOnly"]
      ) {
        return;
      }
      let owner: THREE.Object3D | null = object;
      while (owner && owner !== root && owner !== group && !owner.userData["featureId"]) {
        owner = owner.parent;
      }
      if (owner?.userData["featureId"]) confidenceOriginals.set(object, object.material);
    });
  }

  registerConfidenceOriginals(group);

  // Build large off-scene pick proxies and hidden coveredByMassing slabs lazily on first pick, selection, or confidence inspection.
  const pickGroup = new THREE.Group();
  pickGroup.name = "world-pick-proxies";
  pickGroup.matrixAutoUpdate = false;
  const pickRoads = new THREE.Group();
  pickRoads.name = "layer:roads";
  const pickBuildings = new THREE.Group();
  pickBuildings.name = "layer:buildings";
  const pickEstimatedMassing = estimatedMassingGroup ? new THREE.Group() : null;
  if (pickEstimatedMassing) pickEstimatedMassing.name = "estimated-massing";

  let roadsPickBucket: DetachedPickBucket | null = null;
  let buildingsPickBucket: DetachedPickBucket | null = null;
  let massingPickBucket: DetachedPickBucket | null = null;
  const hasDeferredPickProxies =
    deferPickProxies &&
    (deferredRoadIds.size > 0 ||
      deferredBuildingIds.size > 0 ||
      deferredCoveredBuildings.length > 0 ||
      deferredMassingItemIds.size > 0);
  let pickProxiesMaterialized = !hasDeferredPickProxies;
  let pickGroupShellReady = false;

  const isMassingCovering = () => estimatedMassingGroup !== null && !confidenceVisible;
  group.userData["skipCoveredPick"] = isMassingCovering();

  const materializedRoadSubtrees = new Map<string, THREE.Object3D[]>();
  const materializedBuildingSubtrees = new Map<string, THREE.Object3D[]>();
  const materializedCoveredSubtrees = new Map<string, THREE.Object3D[]>();
  const materializedMassingSubtrees = new Map<string, THREE.Object3D[]>();
  const unusedEstimatedStructGroup = new THREE.Group();
  let roadJunctionHullsByRoadId: Map<string, RoadJunctionHull[]> | null = null;

  function getRoadJunctionHullsByRoadId(): Map<string, RoadJunctionHull[]> {
    if (!roadJunctionHullsByRoadId) {
      roadJunctionHullsByRoadId = new Map();
      for (const hull of roadJunctionHulls) {
        const list = roadJunctionHullsByRoadId.get(hull.dominantRoad.localId);
        if (list) list.push(hull);
        else roadJunctionHullsByRoadId.set(hull.dominantRoad.localId, [hull]);
      }
    }
    return roadJunctionHullsByRoadId;
  }

  function ensurePickGroupShell(): THREE.Group | null {
    if (disposed || !hasDeferredPickProxies) return null;
    if (pickGroupShellReady) return pickGroup;
    pickGroupShellReady = true;
    const pickMirrorPairs: Array<readonly [THREE.Object3D, THREE.Object3D]> = [];
    if (deferredRoadIds.size > 0) {
      roadsPickBucket = createDetachedPickBucket(layers.roads, pickRoads, []);
      pickRoads.visible = layers.roads.visible;
      pickGroup.add(pickRoads);
      pickMirrorPairs.push([pickRoads, layers.roads]);
    }
    if (deferredBuildingIds.size > 0 || deferredCoveredBuildings.length > 0) {
      buildingsPickBucket = createDetachedPickBucket(layers.buildings, pickBuildings, []);
    }
    if (
      deferredMassingItemIds.size > 0 &&
      estimatedMassingGroup &&
      pickEstimatedMassing &&
      houseMaterials
    ) {
      massingPickBucket = createDetachedPickBucket(estimatedMassingGroup, pickEstimatedMassing, []);
    }
    if (buildingsPickBucket || massingPickBucket) {
      pickBuildings.visible = layers.buildings.visible;
      pickGroup.add(pickBuildings);
      pickMirrorPairs.push([pickBuildings, layers.buildings]);
    }
    if (massingPickBucket && pickEstimatedMassing && estimatedMassingGroup) {
      pickEstimatedMassing.visible = estimatedMassingGroup.visible;
      pickBuildings.add(pickEstimatedMassing);
      pickMirrorPairs.push([pickEstimatedMassing, estimatedMassingGroup]);
    }
    if (pickMirrorPairs.length > 0) {
      pickGroup.userData["mirrorPairs"] = pickMirrorPairs;
      pickGroup.matrixWorldNeedsUpdate = true;
      group.userData["pickGroup"] = pickGroup;
      return pickGroup;
    }
    return null;
  }

  function registerLazySubtreeProxies(
    subtree: THREE.Object3D,
    targetSet: Set<THREE.Mesh>,
    coveredByMassing: boolean,
  ) {
    subtree.traverse((object) => {
      if (!(object instanceof THREE.Mesh) || object instanceof THREE.InstancedMesh) return;
      if (Array.isArray(object.material)) return;
      if (coveredByMassing) object.userData["coveredByMassing"] = true;
      object.layers.set(FEATURE_PICK_LAYER);
      object.userData["staticPickProxy"] = true;
      object.userData["mergeKey"] = mergeBucketKey(object, object.material);
      targetSet.add(object);
    });
    registerConfidenceOriginals(subtree);
  }

  function materializeRoadProxy(road: RoadSegment): THREE.Object3D[] {
    const existing = materializedRoadSubtrees.get(road.localId);
    if (existing) return existing;
    ensurePickGroupShell();
    const beforeCount = pickRoads.children.length;
    const sourcedSidewalks = structureSidewalksByRoad
      .get(road.localId)
      ?.filter((piece) => piece.origin === "source");
    const mesh = addRoad(
      road,
      pickRoads,
      roadSurfaceMaterial,
      materialFactory,
      getEstimatedStructureSidewalkMaterial,
      disposables,
      unusedEstimatedStructGroup,
      sourcedSidewalks?.length ? sourcedSidewalks : undefined,
    );
    if (mesh) {
      const hulls = getRoadJunctionHullsByRoadId().get(road.localId);
      if (hulls && hulls.length > 0) {
        applyRoadJunctionHulls(hulls, new Map([[road, mesh]]));
      }
    }
    const created: THREE.Object3D[] = [];
    for (let idx = beforeCount; idx < pickRoads.children.length; idx++) {
      const subtree = pickRoads.children[idx]!;
      registerLazySubtreeProxies(subtree, pickProxies, false);
      if (roadsPickBucket) appendToDetachedPickBucket(roadsPickBucket, subtree);
      created.push(subtree);
    }
    materializedRoadSubtrees.set(road.localId, created);
    return created;
  }

  function materializeBuildingProxy(
    building: Building,
    coveredByMassing: boolean,
  ): THREE.Object3D[] {
    const cache = coveredByMassing ? materializedCoveredSubtrees : materializedBuildingSubtrees;
    const existing = cache.get(building.localId);
    if (existing) return existing;
    ensurePickGroupShell();
    const beforeCount = pickBuildings.children.length;
    addBuilding(
      building,
      pickBuildings,
      materialFactory,
      plasteredWallMaterial,
      terraceRoofMaterial,
      disposables,
      world.manifest.isSynthetic,
      roofMaterials,
    );
    const created: THREE.Object3D[] = [];
    for (let idx = beforeCount; idx < pickBuildings.children.length; idx++) {
      const subtree = pickBuildings.children[idx]!;
      if (coveredByMassing) subtree.userData["coveredByMassing"] = true;
      registerLazySubtreeProxies(subtree, pickProxies, coveredByMassing);
      if (buildingsPickBucket) appendToDetachedPickBucket(buildingsPickBucket, subtree);
      created.push(subtree);
    }
    cache.set(building.localId, created);
    return created;
  }

  function materializeMassingProxy(entry: MassingEntry): THREE.Object3D[] {
    const existing = materializedMassingSubtrees.get(entry.item.localId);
    if (existing) return existing;
    if (!estimatedMassingGroup || !pickEstimatedMassing || !houseMaterials) return [];
    ensurePickGroupShell();
    const beforeCount = pickEstimatedMassing.children.length;
    addEstimatedMassingItem(
      entry.item,
      entry.baseElevation,
      pickEstimatedMassing,
      houseMaterials.wallPlaster,
      disposables,
    );
    const created: THREE.Object3D[] = [];
    for (let idx = beforeCount; idx < pickEstimatedMassing.children.length; idx++) {
      const subtree = pickEstimatedMassing.children[idx]!;
      registerLazySubtreeProxies(subtree, estimatedPickProxies, false);
      if (massingPickBucket) appendToDetachedPickBucket(massingPickBucket, subtree);
      created.push(subtree);
    }
    materializedMassingSubtrees.set(entry.item.localId, created);
    return created;
  }

  interface PickCandidateEntry {
    kind: "road" | "building" | "covered" | "massing";
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
    road?: RoadSegment;
    building?: Building;
    massingEntry?: { item: PlannedMassingItem; baseElevation: number };
  }
  let pickCandidateIndex: PickCandidateEntry[] | null = null;
  let deferredRoadsById: Map<string, RoadSegment> | null = null;
  let deferredBuildingsById: Map<string, Building> | null = null;
  let deferredMassingByFeatureId: Map<
    string,
    Array<{ item: PlannedMassingItem; baseElevation: number }>
  > | null = null;

  function buildPickCandidateIndex(): PickCandidateEntry[] {
    if (pickCandidateIndex) return pickCandidateIndex;
    const entries: PickCandidateEntry[] = [];
    const hullsByRoad = getRoadJunctionHullsByRoadId();
    const syntheticWorld = Boolean(world.manifest.isSynthetic);

    if (deferredRoadIds.size > 0) {
      for (const road of world.roads) {
        if (!deferredRoadIds.has(road.localId)) continue;
        const pts = dedupeConsecutivePolylinePoints(road.polylineENU);
        if (pts.length < 2 || !road.carriagewayWidth) continue;
        const halfCarriageway = road.carriagewayWidth / 2;
        const left = offsetPolyline(pts, halfCarriageway);
        const right = offsetPolyline(pts, -halfCarriageway);
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        const includePos = (pt: Position2) => {
          if (pt[0] < minX) minX = pt[0];
          if (pt[0] > maxX) maxX = pt[0];
          if (pt[1] < minZ) minZ = pt[1];
          if (pt[1] > maxZ) maxZ = pt[1];
        };
        for (const pt of left) includePos(pt);
        for (const pt of right) includePos(pt);
        const y = roadSurfaceRenderElevation(road);
        let minY = Math.min(y, road.baseElevation ?? y, 0);
        let maxY = Math.max(y, road.baseElevation ?? y, 0);
        const sourcedSidewalks = structureSidewalksByRoad
          .get(road.localId)
          ?.filter((piece) => piece.origin === "source");
        if (sourcedSidewalks) {
          for (const piece of sourcedSidewalks) {
            if (piece.renderY < minY) minY = piece.renderY;
            if (piece.renderY > maxY) maxY = piece.renderY;
            for (const tri of piece.triangles) {
              for (const v of tri) includePos(v);
            }
          }
        }
        const hulls = hullsByRoad.get(road.localId);
        if (hulls) {
          for (const { hull, renderY } of hulls) {
            if (renderY < minY) minY = renderY;
            if (renderY > maxY) maxY = renderY;
            for (const pt of hull) includePos(pt);
          }
        }
        if (minX > maxX || minZ > maxZ) continue;
        const marginXZ = 0.05;
        entries.push({
          kind: "road",
          minX: minX - marginXZ,
          minY: minY - 1,
          minZ: minZ - marginXZ,
          maxX: maxX + marginXZ,
          maxY: maxY + 1.5,
          maxZ: maxZ + marginXZ,
          road,
        });
      }
    }

    const pushBuildingCandidate = (building: Building, kind: "building" | "covered") => {
      if (building.hidden) return;
      const bounds = surfaceBoundsXZ(building.geometry);
      if (!bounds) return;
      let minX = bounds.minX;
      let maxX = bounds.maxX;
      let minZ = bounds.minZ;
      let maxZ = bounds.maxZ;
      const base = building.baseElevation ?? 0;
      let minBase = base;
      let maxTop =
        base +
        assessWallHeight(building, syntheticWorld).renderedHeight +
        (building.roofHeight ?? 5) +
        1;
      if (building.parts?.length) {
        for (const part of building.parts) {
          const partBase = part.baseElevation ?? base;
          if (partBase < minBase) minBase = partBase;
          const partTop =
            partBase +
            assessWallHeight(part, syntheticWorld).renderedHeight +
            (part.roofHeight ?? 5) +
            1;
          if (partTop > maxTop) maxTop = partTop;
          const partBounds = surfaceBoundsXZ(part.geometry);
          if (partBounds) {
            if (partBounds.minX < minX) minX = partBounds.minX;
            if (partBounds.maxX > maxX) maxX = partBounds.maxX;
            if (partBounds.minZ < minZ) minZ = partBounds.minZ;
            if (partBounds.maxZ > maxZ) maxZ = partBounds.maxZ;
          }
        }
      }
      entries.push({
        kind,
        minX,
        minY: minBase - 0.5,
        minZ,
        maxX,
        maxY: maxTop,
        maxZ,
        building,
      });
    };

    for (const building of deferredCoveredBuildings) {
      pushBuildingCandidate(building, "covered");
    }
    if (deferredBuildingIds.size > 0) {
      for (const building of world.buildings) {
        if (!deferredBuildingIds.has(building.localId)) continue;
        pushBuildingCandidate(building, "building");
      }
    }
    if (
      deferredMassingItemIds.size > 0 &&
      estimatedMassingGroup &&
      pickEstimatedMassing &&
      houseMaterials
    ) {
      for (const entry of renderedMassingEntries) {
        if (!deferredMassingItemIds.has(entry.item.localId)) continue;
        const bounds = surfaceBoundsXZ(entry.item.footprint);
        if (!bounds) continue;
        entries.push({
          kind: "massing",
          minX: bounds.minX,
          minY: entry.baseElevation - 0.5,
          minZ: bounds.minZ,
          maxX: bounds.maxX,
          maxY: entry.baseElevation + entry.item.wallHeight + 5,
          maxZ: bounds.maxZ,
          massingEntry: entry,
        });
      }
    }
    pickCandidateIndex = entries;
    return entries;
  }

  function ensureFeatureProxy(featureId: string) {
    if (disposed || !hasDeferredPickProxies || pickProxiesMaterialized) return;
    const footprint = confidenceVisible && inspectionFootprints.get(featureId);
    if (footprint) materializeBuildingProxy(footprint, true);
    if (deferredRoadIds.has(featureId)) {
      if (!deferredRoadsById) {
        deferredRoadsById = new Map();
        for (const road of world.roads) {
          if (deferredRoadIds.has(road.localId)) deferredRoadsById.set(road.localId, road);
        }
      }
      const road = deferredRoadsById.get(featureId);
      if (road) materializeRoadProxy(road);
    }
    if (deferredBuildingIds.size > 0) {
      if (!deferredBuildingsById) {
        deferredBuildingsById = new Map();
        for (const building of world.buildings) {
          if (!deferredBuildingIds.has(building.localId)) continue;
          deferredBuildingsById.set(building.localId, building);
          if (building.parts?.length) {
            for (const part of building.parts) {
              deferredBuildingsById.set(part.localId, building);
            }
          }
        }
      }
      const building = deferredBuildingsById.get(featureId);
      if (building) materializeBuildingProxy(building, false);
    }
    if (deferredMassingItemIds.size > 0 && !confidenceVisible) {
      if (!deferredMassingByFeatureId) {
        deferredMassingByFeatureId = new Map();
        for (const entry of renderedMassingEntries) {
          if (!deferredMassingItemIds.has(entry.item.localId)) continue;
          for (const key of [entry.item.sourceBuildingId, entry.item.localId]) {
            const list = deferredMassingByFeatureId.get(key);
            if (list) {
              if (!list.includes(entry)) list.push(entry);
            } else {
              deferredMassingByFeatureId.set(key, [entry]);
            }
          }
        }
      }
      const matches = deferredMassingByFeatureId.get(featureId);
      if (matches) {
        for (const entry of matches) materializeMassingProxy(entry);
      }
    }
  }

  const pickLocalRay = new THREE.Ray();
  const pickInvMatrix = new THREE.Matrix4();

  function preparePickForRay(ray: THREE.Ray, hiddenLayers: ReadonlySet<string>): THREE.Object3D[] {
    if (disposed || !hasDeferredPickProxies) return [];
    ensurePickGroupShell();
    const mirrorPairs = pickGroup.userData["mirrorPairs"] as
      ReadonlyArray<readonly [THREE.Object3D, THREE.Object3D]> | undefined;
    if (mirrorPairs) {
      for (const [mirror, source] of mirrorPairs) {
        mirror.visible = source.visible;
      }
    }
    pickGroup.visible = group.visible;
    if (!group.visible) return [];
    let matrixDirty = false;
    if (!pickGroup.matrix.equals(group.matrixWorld)) {
      pickGroup.matrix.copy(group.matrixWorld);
      pickGroup.matrixWorldNeedsUpdate = true;
      matrixDirty = true;
    }

    pickLocalRay.copy(ray);
    const e = group.matrixWorld.elements;
    const isIdentity =
      e[0] === 1 &&
      e[5] === 1 &&
      e[10] === 1 &&
      e[15] === 1 &&
      e[1] === 0 &&
      e[2] === 0 &&
      e[3] === 0 &&
      e[4] === 0 &&
      e[6] === 0 &&
      e[7] === 0 &&
      e[8] === 0 &&
      e[9] === 0 &&
      e[11] === 0 &&
      e[12] === 0 &&
      e[13] === 0 &&
      e[14] === 0;
    if (!isIdentity) {
      pickInvMatrix.copy(group.matrixWorld).invert();
      pickLocalRay.applyMatrix4(pickInvMatrix);
    }

    const ox = pickLocalRay.origin.x;
    const oy = pickLocalRay.origin.y;
    const oz = pickLocalRay.origin.z;
    const dx = pickLocalRay.direction.x;
    const dy = pickLocalRay.direction.y;
    const dz = pickLocalRay.direction.z;
    const roadsActive = layers.roads.visible && !hiddenLayers.has("roads");
    const buildingsActive = layers.buildings.visible && !hiddenLayers.has("buildings");
    const skipCovered = isMassingCovering();
    const massingActive =
      buildingsActive && Boolean(estimatedMassingGroup?.visible) && !confidenceVisible;

    const candidates = buildPickCandidateIndex();
    const hitSubtrees: THREE.Object3D[] = [];
    let materializedAny = false;
    for (let i = 0; i < candidates.length; i++) {
      const entry = candidates[i]!;
      if (entry.kind === "road") {
        if (!roadsActive) continue;
      } else if (entry.kind === "building") {
        if (!buildingsActive) continue;
      } else if (entry.kind === "covered") {
        if (!buildingsActive || skipCovered) continue;
      } else if (!massingActive) {
        continue;
      }
      if (
        !rayIntersectsAabb(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          entry.minX,
          entry.minY,
          entry.minZ,
          entry.maxX,
          entry.maxY,
          entry.maxZ,
        )
      ) {
        continue;
      }
      let subtrees: THREE.Object3D[];
      if (entry.kind === "road" && entry.road) {
        const had = materializedRoadSubtrees.has(entry.road.localId);
        subtrees = materializeRoadProxy(entry.road);
        if (!had && subtrees.length > 0) materializedAny = true;
      } else if (entry.kind === "building" && entry.building) {
        const had = materializedBuildingSubtrees.has(entry.building.localId);
        subtrees = materializeBuildingProxy(entry.building, false);
        if (!had && subtrees.length > 0) materializedAny = true;
      } else if (entry.kind === "covered" && entry.building) {
        const had = materializedCoveredSubtrees.has(entry.building.localId);
        subtrees = materializeBuildingProxy(entry.building, true);
        if (!had && subtrees.length > 0) materializedAny = true;
      } else if (entry.massingEntry) {
        const had = materializedMassingSubtrees.has(entry.massingEntry.item.localId);
        subtrees = materializeMassingProxy(entry.massingEntry);
        if (!had && subtrees.length > 0) materializedAny = true;
      } else {
        continue;
      }
      for (let s = 0; s < subtrees.length; s++) {
        const subtree = subtrees[s]!;
        if (
          subtree.parent === pickRoads ||
          subtree.parent === pickBuildings ||
          subtree.parent === pickEstimatedMassing
        ) {
          hitSubtrees.push(subtree);
        }
      }
    }
    if (materializedAny || matrixDirty || pickGroup.matrixWorldNeedsUpdate) {
      pickGroup.updateMatrixWorld(true);
    }
    return hitSubtrees;
  }

  function ensurePickGroup(includeMassing = true): THREE.Group | null {
    if (disposed) return null;
    if (pickProxiesMaterialized) {
      return group.userData["pickGroup"] instanceof THREE.Group
        ? (group.userData["pickGroup"] as THREE.Group)
        : null;
    }
    pickProxiesMaterialized = includeMassing;
    const shell = ensurePickGroupShell();
    if (!shell) return null;

    if (deferredRoadIds.size > 0) {
      for (const road of world.roads) {
        if (!deferredRoadIds.has(road.localId)) continue;
        materializeRoadProxy(road);
      }
    }
    for (const building of deferredCoveredBuildings) {
      if (!includeMassing && inspectionFootprints.has(building.localId)) continue;
      materializeBuildingProxy(building, true);
    }
    if (deferredBuildingIds.size > 0) {
      for (const building of world.buildings) {
        if (!deferredBuildingIds.has(building.localId)) continue;
        materializeBuildingProxy(building, false);
      }
    }
    if (
      includeMassing &&
      deferredMassingItemIds.size > 0 &&
      estimatedMassingGroup &&
      pickEstimatedMassing &&
      houseMaterials
    ) {
      for (const entry of renderedMassingEntries) {
        if (!deferredMassingItemIds.has(entry.item.localId)) continue;
        materializeMassingProxy(entry);
      }
    }
    pickGroup.matrixWorldNeedsUpdate = true;
    return pickGroup;
  }

  if (hasDeferredPickProxies) {
    group.userData["ensurePickGroup"] = ensurePickGroup;
    group.userData["preparePickForRay"] = preparePickForRay;
  }

  function syncDetachedPickBuckets() {
    const skipCovered = estimatedMassingGroup !== null && !confidenceVisible;
    syncBucketAttachment(roadsPickBucket, confidenceVisible, selectedFeatureId, pickGroup, false);
    syncBucketAttachment(
      buildingsPickBucket,
      confidenceVisible && !batchInspection,
      selectedFeatureId,
      pickGroup,
      skipCovered,
    );
    syncBucketAttachment(
      massingPickBucket,
      false,
      confidenceVisible ? null : selectedFeatureId,
      pickGroup,
      false,
    );
  }

  let hasPresentationOverrides = false;

  function meshFeatureMeta(mesh: THREE.Object3D): {
    status: "known" | "inferred" | "synthetic" | "unknown" | undefined;
    selected: boolean;
  } {
    let owner: THREE.Object3D | null = mesh;
    let status: "known" | "inferred" | "synthetic" | "unknown" | undefined;
    let selected = false;
    while (owner && owner !== group && owner !== pickGroup) {
      status ??= owner.userData["confidence"] as typeof status;
      if (
        selectedFeatureId !== null &&
        (owner.userData["featureId"] === selectedFeatureId ||
          owner.userData["parentFeatureId"] === selectedFeatureId)
      ) {
        selected = true;
      }
      owner = owner.parent;
    }
    return { status, selected };
  }

  function confidenceMaterial(status: Parameters<typeof confidenceColor>[0], selected: boolean) {
    const key = `flat-confidence:${status}:${selected}`;
    let variant = confidenceVariants.get(key);
    if (!variant) {
      variant = new THREE.MeshStandardMaterial({
        color: confidenceColor(status),
        roughness: 0.85,
        metalness: 0,
        vertexColors: false,
        ...(selected
          ? {
              emissive: "#c99422",
              emissiveIntensity: 0.4,
              polygonOffset: true,
              polygonOffsetFactor: -2,
              polygonOffsetUnits: -2,
            }
          : {}),
      });
      confidenceVariants.set(key, variant);
    }
    return variant;
  }

  let inspectionGroup: THREE.Group | undefined;

  function buildInspectionGroup() {
    const batch = new THREE.Group();
    batch.name = "confidence-buildings";
    batch.userData["nonPickable"] = true;
    layers.buildings.updateWorldMatrix(true, false);
    const local = layers.buildings.matrixWorld.clone().invert();
    pickBuildings.updateWorldMatrix(true, false);
    const pickLocal = pickBuildings.matrixWorld.clone().invert();
    for (const mesh of pickProxies) {
      const parent = topLevelChildInLayer(layers.buildings, mesh);
      const source = parent ?? topLevelChildInLayer(pickBuildings, mesh);
      if (
        !source ||
        source === illustratedFronts ||
        inspectionFootprints.has(source.userData["featureId"])
      )
        continue;
      const { status } = meshFeatureMeta(mesh);
      if (!status) continue;
      mesh.updateWorldMatrix(true, false);
      const copy = new THREE.Mesh(mesh.geometry.clone(), confidenceMaterial(status, false));
      copy.matrixAutoUpdate = false;
      copy.matrix.multiplyMatrices(parent ? local : pickLocal, mesh.matrixWorld);
      copy.castShadow = mesh.castShadow;
      copy.receiveShadow = mesh.receiveShadow;
      copy.userData["nonPickable"] = true;
      batch.add(copy);
    }
    mergeNonPickableGroup(batch, disposables, "confidence-buildings:mesh");
    if (inspectionFootprints.size) {
      const shapes: THREE.Shape[] = [];
      for (const building of inspectionFootprints.values()) {
        for (const polygon of polygonsOf(building.geometry)) shapes.push(shapeForPolygon(polygon));
      }
      const geometry = extrudeSurface(shapes, MIN_SURFACE_DEPTH);
      const slab = new THREE.Mesh(geometry, confidenceMaterial("unknown", false));
      slab.name = "confidence-footprints";
      slab.userData["nonPickable"] = true;
      slab.raycast = () => {};
      slab.castShadow = true;
      slab.receiveShadow = true;
      batch.add(slab);
      disposables.push(geometry);
    }
    return batch;
  }

  function syncFocalVisibility() {
    focalStreetscape?.setInspecting(confidenceVisible || !layers.buildings.visible);
  }

  function updatePresentation() {
    const inspecting = confidenceVisible || selectedFeatureId !== null;
    group.userData["skipCoveredPick"] = isMassingCovering();
    if (confidenceVisible) {
      ensurePickGroup(!batchInspection);
    }
    if (selectedFeatureId !== null) {
      ensureFeatureProxy(selectedFeatureId);
    }
    syncDetachedPickBuckets();
    mergedStaticMeshes.forEach((mesh) => {
      const covered = Boolean(mesh.userData["coveredByMassing"]) && estimatedMassingGroup !== null;
      mesh.visible = (!confidenceVisible || (batchInspection && mergedRoads.has(mesh))) && !covered;
    });
    pickProxies.forEach((mesh) => {
      const covered =
        Boolean(mesh.userData["coveredByMassing"]) &&
        estimatedMassingGroup !== null &&
        !confidenceVisible;
      if (covered) {
        mesh.layers.set(FEATURE_PICK_LAYER);
        return;
      }
      const showOnLayer0 =
        (confidenceVisible && !batchInspection) ||
        (selectedFeatureId !== null && meshFeatureMeta(mesh).selected);
      mesh.layers.set(showOnLayer0 ? 0 : FEATURE_PICK_LAYER);
    });
    if (estimatedStreetStylingGroup) {
      estimatedStreetStylingGroup.visible = !confidenceVisible;
    }
    if (estimatedStructureSidewalkGroup.children.length > 0) {
      estimatedStructureSidewalkGroup.visible = !confidenceVisible;
    }
    if (raisedSidewalkBatches.estimatedMesh) {
      raisedSidewalkBatches.estimatedMesh.visible = !confidenceVisible;
    }
    if (raisedSidewalkBatches.sourceMesh) {
      const geometry = raisedSidewalkBatches.sourceMesh.geometry;
      geometry.setDrawRange(
        0,
        confidenceVisible ? Infinity : geometry.userData["normalVertexCount"],
      );
    }
    raisedSidewalkBatches.sourcePickProxies.forEach((proxy) => {
      const geometry = proxy.geometry;
      geometry.setDrawRange(
        0,
        confidenceVisible ? Infinity : geometry.userData["normalVertexCount"],
      );
      const isSelectedProxy =
        selectedFeatureId !== null && proxy.userData["featureId"] === selectedFeatureId;
      proxy.layers.set(isSelectedProxy ? 0 : FEATURE_PICK_LAYER);
    });
    syncFocalVisibility();
    inspectLandmarks?.(confidenceVisible);
    if (batchInspection && confidenceVisible) {
      inspectionGroup ??= buildInspectionGroup();
      if (!inspectionGroup.parent) layers.buildings.add(inspectionGroup);
    } else {
      inspectionGroup?.removeFromParent();
    }
    if (estimatedUrbanInfillGroup) {
      estimatedUrbanInfillGroup.visible = !confidenceVisible;
    }
    if (estimatedMassingGroup) {
      // Geometry confidence inspects canonical heights only; hide procedural massing while active.
      estimatedMassingGroup.visible = !confidenceVisible;
      if (pickEstimatedMassing) pickEstimatedMassing.visible = estimatedMassingGroup.visible;
      nightWindows.setMassingVisible(estimatedMassingGroup.visible);
      estimatedMergedMeshes.forEach((mesh) => {
        mesh.visible = !confidenceVisible;
      });
      estimatedPickProxies.forEach((mesh) => {
        const showSelected =
          !confidenceVisible && selectedFeatureId !== null && meshFeatureMeta(mesh).selected;
        mesh.layers.set(showSelected ? 0 : FEATURE_PICK_LAYER);
      });
    }
    if (!inspecting && !hasPresentationOverrides) return;
    hasPresentationOverrides = inspecting;
    confidenceOriginals.forEach((original, mesh) => {
      const { status, selected } = meshFeatureMeta(mesh);
      if (!selected && !(confidenceVisible && status)) {
        mesh.material = original;
        return;
      }
      if (confidenceVisible && status) {
        mesh.material = confidenceMaterial(status, selected);
        return;
      }
      const isOverlayProxy = pickProxies.has(mesh) || estimatedPickProxies.has(mesh);
      const variants = (Array.isArray(original) ? original : [original]).map((material) => {
        const key = `${material.uuid}:selected:${isOverlayProxy}`;
        let variant = confidenceVariants.get(key);
        if (!variant) {
          variant = material.clone();
          if (
            variant instanceof THREE.MeshStandardMaterial ||
            variant instanceof THREE.MeshLambertMaterial
          ) {
            variant.emissive.set("#c99422");
            variant.emissiveIntensity = 0.4;
            if (isOverlayProxy) {
              const baseFactor =
                material instanceof THREE.Material && material.polygonOffset
                  ? material.polygonOffsetFactor
                  : 0;
              const baseUnits =
                material instanceof THREE.Material && material.polygonOffset
                  ? material.polygonOffsetUnits
                  : 0;
              variant.polygonOffset = true;
              variant.polygonOffsetFactor = Math.min(baseFactor - 1, -2);
              variant.polygonOffsetUnits = Math.min(baseUnits - 1, -2);
            }
          }
          confidenceVariants.set(key, variant);
        }
        if (
          variant instanceof THREE.MeshStandardMaterial &&
          material instanceof THREE.MeshStandardMaterial
        ) {
          variant.roughness = material.roughness;
          variant.metalness = material.metalness;
          variant.color.copy(material.color);
        } else if (
          variant instanceof THREE.MeshLambertMaterial &&
          material instanceof THREE.MeshLambertMaterial
        ) {
          variant.color.copy(material.color);
        }
        return variant;
      });
      mesh.material = Array.isArray(original) ? variants : variants[0]!;
    });
  }

  return {
    group,
    layers,
    canopies: streetCanopies(landmarks),
    setLayerVisible(layer, visible) {
      layers[layer].visible = visible;
      if (layer === "roads") pickRoads.visible = visible;
      if (layer === "buildings") {
        pickBuildings.visible = visible;
        syncFocalVisibility();
      }
    },
    setPlanLabelScale(metresPerPixel, view) {
      if (world !== HOME_NEIGHBORHOOD) return;
      planLabelScale = metresPerPixel;
      planLabelView = view;
      layoutLabels?.(metresPerPixel, view, selectedFeatureId);
    },
    setLabelLanguage(language) {
      if (disposed || currentLabelLanguage === language) return;
      currentLabelLanguage = language;
      rebuildLabels(currentLabelLanguage);
    },
    setRoadWet(wet) {
      wetness.value = wet ? 1 : 0;
      const roughness = wet ? 0.32 : 0.92;
      const metalness = wet ? 0.14 : 0;
      roadMaterials.forEach((material) => {
        material.roughness = roughness;
        material.metalness = metalness;
      });
      roadMeshes.forEach((mesh) => {
        const original = confidenceOriginals.get(mesh) ?? mesh.material;
        if (original instanceof THREE.MeshStandardMaterial) {
          original.roughness = roughness;
          original.metalness = metalness;
        }
      });
      if (streetTrimBatch.material) {
        streetTrimBatch.material.roughness = wet
          ? Math.max(0.38, streetTrimBatch.dryRoughness - 0.42)
          : streetTrimBatch.dryRoughness;
      }
      for (const material of raisedSidewalkBatches.materials) {
        material.roughness = wet ? RAISED_SIDEWALK_WET_ROUGHNESS : RAISED_SIDEWALK_DRY_ROUGHNESS;
        material.color.set(wet ? "#989b96" : "#ffffff");
      }
      // Only the inspection and selection layers can be using material copies.
      if (hasPresentationOverrides) updatePresentation();
    },
    setAtmospherePresentation(season, night, minutes) {
      layers.trees.traverse((object) => {
        if (
          object instanceof THREE.Mesh &&
          object.userData["seasonalFoliage"] &&
          object.material instanceof THREE.MeshStandardMaterial
        )
          object.material.color.set(
            season === "dry" ? "#7b8150" : season === "wet" ? "#366746" : "#3e6e4d",
          );
      });
      layers.props.traverse((object) => {
        if (
          object instanceof THREE.Mesh &&
          object.userData["existingStreetLight"] &&
          object.material instanceof THREE.MeshStandardMaterial
        ) {
          object.material.emissive.set(night ? "#ffd58a" : "#000000");
          object.material.emissiveIntensity = night ? 1 : 0;
        }
      });
      focalStreetscape?.setNight(night);
      storefront?.setNight(night);
      nightWindows.setNight(night, minutes);
    },
    setConfidenceVisible(visible) {
      const labelsChanged = landmarks && confidenceVisible !== visible;
      confidenceVisible = visible;
      if (labelsChanged) rebuildLabels(currentLabelLanguage);
      updatePresentation();
    },
    setSelectedFeature(featureId) {
      selectedFeatureId = featureId;
      if (planLabelScale) layoutLabels?.(planLabelScale, planLabelView, selectedFeatureId);
      updatePresentation();
    },
    setTrafficSignal(phase) {
      focalStreetscape?.setTrafficSignal(phase);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearLabels();
      confidenceVariants.forEach((material) => material.dispose());
      disposables.forEach((disposable) => disposable.dispose());
      for (const bucket of [roadsPickBucket, buildingsPickBucket, massingPickBucket]) {
        if (bucket) {
          bucket.subtrees.length = 0;
          bucket.promoted.length = 0;
          bucket.byFeatureId.clear();
        }
      }
      pickEstimatedMassing?.clear();
      pickBuildings.clear();
      pickRoads.clear();
      pickGroup.clear();
      delete pickGroup.userData["mirrorPairs"];
      delete group.userData["pickGroup"];
      delete group.userData["ensurePickGroup"];
      delete group.userData["preparePickForRay"];
      delete group.userData["skipCoveredPick"];
      materializedRoadSubtrees.clear();
      materializedBuildingSubtrees.clear();
      materializedCoveredSubtrees.clear();
      materializedMassingSubtrees.clear();
      pickCandidateIndex = null;
      deferredRoadsById = null;
      deferredBuildingsById = null;
      deferredMassingByFeatureId = null;
      roadJunctionHullsByRoadId = null;
      group.removeFromParent();
      group.clear();
    },
  };
}
