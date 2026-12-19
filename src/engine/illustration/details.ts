import * as THREE from "three";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { getHomeSurroundingsPlan } from "@/world/enrichment/homeSurroundings";
import {
  ClearanceGrid,
  createPlacementContext,
  rejectReason,
} from "@/world/enrichment/planSurroundings";
import {
  pointInPolygon,
  polygonsOf,
  ringWithoutClosure,
  signedRingArea,
  surfaceCentroid,
  surfaceIntersects,
} from "@/world/geometry";
import { HANDCRAFTED_FOCAL_BUILDING_IDS } from "@/engine/world/focalStreetscape";
import { SpatialGrid } from "@/engine/world/streetStyling";
import { assessWallHeight } from "@/world/wallHeight";
import type { Building, BuildingPart, Position2, SurfaceGeometry, WorldData } from "@/world/schema";

export type DetailTier = "low" | "mid" | "high";
type Shape = "box" | "cylinder" | "sphere";
interface Instance {
  shape: Shape;
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  angle: number;
  color: number;
  tilt?: THREE.Quaternion;
}
export interface DetailPlan {
  instances: Instance[];
  categories: string[];
  tier: DetailTier;
  seed: number;
}
const budgets: Record<DetailTier, { features: number; instances: number }> = {
  low: { features: 12, instances: 500 },
  mid: { features: 40, instances: 1800 },
  high: { features: 80, instances: 3600 },
};
const footprint = (x: number, z: number, r: number): SurfaceGeometry => ({
  type: "Polygon",
  coordinates: [
    [
      [x - r, z - r],
      [x + r, z - r],
      [x + r, z + r],
      [x - r, z + r],
      [x - r, z - r],
    ],
  ],
});
const hash = (text: string, seed: number) => {
  let n = seed >>> 0;
  for (let i = 0; i < text.length; i++) n = Math.imul(n ^ text.charCodeAt(i), 16777619) >>> 0;
  return n;
};

const frozenDetailPlanCache = new WeakMap<WorldData, Map<string, DetailPlan>>();

/** Illustrative presentation only. It neither edits nor identifies canonical features. */
export function planIllustrativeDetails(
  world: WorldData,
  tier: DetailTier,
  seed = 81273,
): DetailPlan {
  const isFrozenWorld =
    Object.isFrozen(world) && Object.isFrozen(world.buildings) && Object.isFrozen(world.roads);
  const cacheKey = `${tier}:${seed}`;
  if (isFrozenWorld) {
    const cached = frozenDetailPlanCache.get(world)?.get(cacheKey);
    if (cached) return cached;
  }
  const instances: Instance[] = [],
    categories = new Set<string>(),
    limit = budgets[tier];
  let allocationLimit = Math.floor(limit.instances * 0.7);
  const exclusions = world.lots.map((lot) => {
    const geom = lot.geometry;
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    const rings = geom.type === "Polygon" ? geom.coordinates : geom.coordinates.flat();
    for (let ri = 0; ri < rings.length; ri++) {
      const ring = rings[ri]!;
      for (let vi = 0; vi < ring.length; vi++) {
        const pt = ring[vi]!;
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minZ) minZ = pt[1];
        if (pt[1] > maxZ) maxZ = pt[1];
      }
    }
    return { geometry: geom, minX, minZ, maxX, maxZ };
  });
  const put = (
    category: string,
    shape: Shape,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    color: number,
    angle = 0,
    tilt?: THREE.Quaternion,
  ) => {
    if (
      instances.length >= allocationLimit ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z) ||
      !Number.isFinite(sx) ||
      !Number.isFinite(sy) ||
      !Number.isFinite(sz) ||
      !Number.isFinite(angle)
    )
      return;
    if (exclusions.length > 0) {
      const r = Math.max(0.05, Math.hypot(sx, sz) / 2, tilt ? sy / 2 : 0);
      let area: SurfaceGeometry | null = null;
      for (let ei = 0; ei < exclusions.length; ei++) {
        const ex = exclusions[ei]!;
        if (x + r < ex.minX || x - r > ex.maxX || z + r < ex.minZ || z - r > ex.maxZ) continue;
        area ??= footprint(x, z, r);
        if (surfaceIntersects(area, ex.geometry)) return;
      }
    }
    instances.push({ shape, x, y, z, sx, sy, sz, color, angle, ...(tilt ? { tilt } : {}) });
    categories.add(category);
  };
  const distanceSqById = new Map<string, number>();
  const getDistanceSq = (localId: string, geometry: SurfaceGeometry) => {
    let d = distanceSqById.get(localId);
    if (d === undefined) {
      const [cx, cz] = surfaceCentroid(geometry);
      d = cx * cx + cz * cz;
      distanceSqById.set(localId, d);
    }
    return d;
  };
  const buildings = [...world.buildings]
    .filter((b) => !b.hidden && !HANDCRAFTED_FOCAL_BUILDING_IDS.has(b.localId))
    .flatMap<BuildingPart>((building) =>
      building.parts?.length
        ? building.parts.map((part) => ({
            ...part,
            baseElevation: part.baseElevation ?? building.baseElevation ?? 0,
          }))
        : [building],
    )
    .sort(
      (a, b) =>
        getDistanceSq(a.localId, a.geometry) - getDistanceSq(b.localId, b.geometry) ||
        a.localId.localeCompare(b.localId),
    );
  for (const building of buildings.slice(0, limit.features)) {
    const height = assessWallHeight(building, world.manifest.isSynthetic).renderedHeight;
    if (height < 2.5 || exclusions.some((ex) => surfaceIntersects(building.geometry, ex.geometry)))
      continue;
    const random = hash(building.localId, seed),
      polygon = polygonsOf(building.geometry)[0];
    if (!polygon) continue;
    const ring = ringWithoutClosure(polygon.coordinates[0] ?? []);
    const edges = ring
      .map((a, i) => ({ a, b: ring[(i + 1) % ring.length]! }))
      .filter(({ a, b }) => Math.hypot(b[0] - a[0], b[1] - a[1]) >= 2.4);
    if (!edges.length) continue;
    const { a, b } = edges[random % edges.length]!,
      length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const ex = (b[0] - a[0]) / length,
      ez = (b[1] - a[1]) / length,
      sign = signedRingArea(ring) >= 0 ? 1 : -1,
      nx = ez * sign,
      nz = -ex * sign;
    const cx = (a[0] + b[0]) / 2,
      cz = (a[1] + b[1]) / 2,
      angle = -Math.atan2(ez, ex),
      base = building.baseElevation ?? 0,
      width = Math.min(length * 0.65, 4);
    const facade = (
      category: string,
      x: number,
      y: number,
      out: number,
      sx: number,
      sy: number,
      sz: number,
      color: number,
    ) =>
      put(
        category,
        "box",
        cx + ex * x + nx * out,
        base + y,
        cz + ez * x + nz * out,
        sx,
        sy,
        sz,
        color,
        angle,
      );
    facade("rolling-shutter", 0, 1.05, 0.06, width, 2.1, 0.1, 0x8b9391);
    for (let stripe = 0; stripe < 6; stripe++)
      facade("rolling-shutter", 0, 0.25 + stripe * 0.3, 0.13, width, 0.035, 0.04, 0x596764);
    facade(
      "generic-sign",
      0,
      2.35,
      0.18,
      width * 0.85,
      0.35,
      0.12,
      [0xb05537, 0x316e75, 0xb18a3e][random % 3]!,
    );
    // Retractable striped storefront awning (mái hiên di động)
    facade(
      "storefront-awning",
      0,
      2.12,
      0.52,
      width * 0.92,
      0.08,
      0.85,
      [0xc85a3b, 0x2e6f5e, 0x3b6790, 0xc79238][(random >>> 2) % 4]!,
    );
    for (let floor = 1; floor <= Math.min(4, Math.floor((height - 1) / 3)); floor++) {
      const y = floor * 3;
      facade("balcony", 0, y, 0.45, width, 0.16, 0.9, 0xccbca0);
      // Glazed balcony door & window frames on the upper facade wall
      facade("window-frame", -width * 0.22, y + 1.15, 0.05, width * 0.28, 1.35, 0.08, 0x6f9ab0);
      facade("window-frame", width * 0.22, y + 1.15, 0.05, width * 0.28, 1.35, 0.08, 0x6f9ab0);
      facade("window-canopy", 0, y + 2.05, 0.28, width * 0.88, 0.07, 0.45, 0x7b4a3d);
      facade("iron-grille", 0, y + 0.9, 0.9, width, 0.08, 0.07, 0x465552);
      for (let bar = 0; bar < 5; bar++)
        facade("iron-grille", ((bar - 2) * width) / 5, y + 0.5, 0.9, 0.045, 0.9, 0.045, 0x465552);
      facade("air-conditioner", width * 0.35, y + 0.35, 0.4, 0.65, 0.45, 0.35, 0xd9d7cd);
      put(
        "plant-pot",
        "cylinder",
        cx - ex * width * 0.3 + nx * 0.5,
        base + y + 0.25,
        cz - ez * width * 0.3 + nz * 0.5,
        0.35,
        0.45,
        0.35,
        0xb36845,
      );
      put(
        "bougainvillea",
        "sphere",
        cx - ex * width * 0.3 + nx * 0.55,
        base + y + 0.7,
        cz - ez * width * 0.3 + nz * 0.55,
        0.8,
        0.7,
        0.65,
        0x487447,
      );
      for (let flower = 0; flower < 3; flower++)
        put(
          "bougainvillea",
          "sphere",
          cx - ex * width * 0.3 + nx * (0.75 + flower * 0.08),
          base + y + 0.55 + flower * 0.14,
          cz - ez * width * 0.3 + nz * 0.75,
          0.22,
          0.2,
          0.22,
          0xca5e86,
        );
    }
    const [tx, tz] = surfaceCentroid(building.geometry);
    if (polygonsOf(building.geometry).some((p) => pointInPolygon([tx, tz], p))) {
      const roofTop = base + height + (building.roofHeight ?? 0);
      put("water-tank", "cylinder", tx, roofTop + 0.7, tz, 1.1, 1.4, 1.1, 0xb3c0c0);
      // Solar water heater panel & rooftop pergola / tum shade for flat/terrace roofs
      if (building.roofType === "flat" || building.roofType === "terrace_tum") {
        put(
          "solar-heater",
          "box",
          tx + ex * 0.9,
          roofTop + 0.45,
          tz + ez * 0.9,
          1.15,
          0.12,
          0.85,
          0x2d485c,
          angle,
        );
        put(
          "rooftop-trellis",
          "box",
          tx - ex * 0.85,
          roofTop + 1.15,
          tz - ez * 0.85,
          1.4,
          0.08,
          1.2,
          0x8c6d4e,
          angle,
        );
      }
    }
  }
  allocationLimit = limit.instances;
  interface BuildingBoundEntry {
    building: Building;
    minX: number;
    minZ: number;
    maxX: number;
    maxZ: number;
  }
  const buildingGrid = new SpatialGrid<BuildingBoundEntry>(16, true);
  const buildingScratch: BuildingBoundEntry[] = [];
  for (let bi = 0; bi < world.buildings.length; bi++) {
    const building = world.buildings[bi]!;
    const geom = building.geometry;
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    if (geom.type === "Polygon") {
      for (let ri = 0; ri < geom.coordinates.length; ri++) {
        const ring = geom.coordinates[ri]!;
        for (let vi = 0; vi < ring.length; vi++) {
          const pt = ring[vi]!;
          if (pt[0] < minX) minX = pt[0];
          if (pt[0] > maxX) maxX = pt[0];
          if (pt[1] < minZ) minZ = pt[1];
          if (pt[1] > maxZ) maxZ = pt[1];
        }
      }
    } else {
      for (let pi = 0; pi < geom.coordinates.length; pi++) {
        const poly = geom.coordinates[pi]!;
        for (let ri = 0; ri < poly.length; ri++) {
          const ring = poly[ri]!;
          for (let vi = 0; vi < ring.length; vi++) {
            const pt = ring[vi]!;
            if (pt[0] < minX) minX = pt[0];
            if (pt[0] > maxX) maxX = pt[0];
            if (pt[1] < minZ) minZ = pt[1];
            if (pt[1] > maxZ) maxZ = pt[1];
          }
        }
      }
    }
    if (minX <= maxX && minZ <= maxZ) {
      buildingGrid.insert(minX, minZ, maxX, maxZ, { building, minX, minZ, maxX, maxZ });
    }
  }
  let streetCount = 0;
  const placement = world === HOME_NEIGHBORHOOD ? createPlacementContext(world) : null;
  const occupied = new ClearanceGrid();
  const surroundings = placement && getHomeSurroundingsPlan(tier);
  if (surroundings) {
    for (const tree of surroundings.trees) occupied.insert(tree.position);
    for (const prop of surroundings.props) occupied.insert(prop.position);
  }
  const wireUp = new THREE.Vector3(0, 1, 0);
  const wireDir = new THREE.Vector3();
  for (const road of [...world.roads].sort((a, b) => a.localId.localeCompare(b.localId))) {
    for (
      let segment = 0;
      segment < road.polylineENU.length - 1 && streetCount < limit.features;
      segment++
    ) {
      const a = road.polylineENU[segment]!,
        b = road.polylineENU[segment + 1]!,
        length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 12) continue;
      const dx = (b[0] - a[0]) / length,
        dz = (b[1] - a[1]) / length,
        side = (road.carriagewayWidth ?? 5) / 2 + 1;
      const x = (a[0] + b[0]) / 2 + dz * side,
        z = (a[1] + b[1]) / 2 - dx * side;
      const nearCount = buildingGrid.querySurfaceBoundsInto(
        x - 2.5,
        z - 2.5,
        x + 2.5,
        z + 2.5,
        buildingScratch,
        0,
      );
      let blockedByBuilding = false;
      if (nearCount > 0) {
        let probeArea: SurfaceGeometry | null = null;
        for (let ni = 0; ni < nearCount; ni++) {
          const entry = buildingScratch[ni]!;
          if (
            x + 2.5 >= entry.minX &&
            x - 2.5 <= entry.maxX &&
            z + 2.5 >= entry.minZ &&
            z - 2.5 <= entry.maxZ
          ) {
            probeArea ??= footprint(x, z, 2.5);
            if (surfaceIntersects(probeArea, entry.building.geometry)) {
              blockedByBuilding = true;
              break;
            }
          }
        }
      }
      if (blockedByBuilding) continue;
      const base = road.baseElevation ?? 0,
        random = hash(`${road.localId}:${segment}`, seed);
      const span = Math.min(length * 0.45, 15);
      const endX = x + dx * span;
      const endZ = z + dz * span;
      const tx = x - dx * 3;
      const tz = z - dz * 3;
      const seatOffset = random % 2 === 0 ? 2.2 : 2;
      const seatX = x + dx * seatOffset;
      const seatZ = z + dz * seatOffset;
      // Admit both wire anchors and their furniture together, including where another road cuts the kerb.
      if (placement) {
        const anchors: Position2[] = [
          [x, z],
          [endX, endZ],
          [tx, tz],
          [seatX, seatZ],
        ];
        if (anchors.some((p) => occupied.hasConflict(p) || rejectReason(placement, p, 0))) continue;
        for (const anchor of anchors) occupied.insert(anchor);
      }
      put("electric-pole", "cylinder", x, base + 3.5, z, 0.15, 7, 0.15, 0x79766b);
      put(
        "street-light",
        "box",
        x - dz * 0.6,
        base + 6.2,
        z + dx * 0.6,
        0.14,
        0.12,
        1.3,
        0x8e9383,
        -Math.atan2(dz, dx),
      );
      put("street-light", "sphere", x - dz, base + 6.1, z + dx, 0.28, 0.16, 0.35, 0xf3d99a);
      put("electric-pole", "cylinder", endX, base + 3.5, endZ, 0.15, 7, 0.15, 0x79766b);
      for (let step = 0; step < 4; step++) {
        const t0 = step / 4,
          t1 = (step + 1) / 4;
        const fx = x + (endX - x) * t0;
        const fy = base + 6.6 - 0.8 * 4 * t0 * (1 - t0);
        const fz = z + (endZ - z) * t0;
        const txW = x + (endX - x) * t1;
        const tyW = base + 6.6 - 0.8 * 4 * t1 * (1 - t1);
        const tzW = z + (endZ - z) * t1;
        const wx = txW - fx;
        const wy = tyW - fy;
        const wz = tzW - fz;
        wireDir.set(wx, wy, wz);
        const wLen = wireDir.length();
        wireDir.normalize();
        const tilt = new THREE.Quaternion().setFromUnitVectors(wireUp, wireDir);
        put(
          "sagging-wire",
          "cylinder",
          (fx + txW) * 0.5,
          (fy + tyW) * 0.5,
          (fz + tzW) * 0.5,
          0.035,
          wLen,
          0.035,
          0x424d48,
          0,
          tilt,
        );
      }
      const species = [
        "tamarind",
        "sao",
        "dau",
        "tropical-almond",
        "flamboyant",
        "lagerstroemia",
        "golden-shower",
      ][random % 7]!;
      const h = species === "sao" || species === "dau" ? 7 : 5;
      put(species, "cylinder", tx, base + h / 2, tz, 0.25, h, 0.25, 0x856b4c);
      // Street sidewalk tree planter curb + parked scooter or bench along sidewalk
      put("tree-planter", "cylinder", tx, base + 0.18, tz, 0.9, 0.36, 0.9, 0x9b8e7e);
      if (random % 2 === 0) {
        put(
          "sidewalk-bench",
          "box",
          seatX,
          base + 0.32,
          seatZ,
          0.42,
          0.45,
          1.25,
          0x8c5b3e,
          Math.atan2(dx, dz),
        );
      } else {
        put(
          "parked-scooter",
          "box",
          seatX,
          base + 0.38,
          seatZ,
          0.35,
          0.68,
          1.05,
          [0xc84b31, 0x2e6f95, 0x3b7a57][(random >>> 3) % 3]!,
          Math.atan2(dx, dz) + 0.35,
        );
      }
      const layers = species === "tropical-almond" ? 3 : 2;
      for (let layer = 0; layer < layers; layer++) {
        const broad =
          species === "tamarind" ||
          species === "flamboyant" ||
          species === "lagerstroemia" ||
          species === "golden-shower";
        put(
          species,
          "sphere",
          tx,
          base + h - 0.7 + layer * 0.7,
          tz,
          broad ? 4.6 : 3.4,
          1.4,
          broad ? 4.2 : 2.8,
          species === "flamboyant" && layer === 1
            ? 0xb96842
            : species === "lagerstroemia" && layer === 1
              ? 0x9b5ea2
              : species === "golden-shower" && layer === 1
                ? 0xd9a738
                : species === "dau"
                  ? 0x416b43
                  : 0x5b824a,
        );
      }
      streetCount++;
    }
  }
  const result: DetailPlan = { instances, categories: [...categories].sort(), tier, seed };
  if (isFrozenWorld) {
    let byKey = frozenDetailPlanCache.get(world);
    if (!byKey) {
      byKey = new Map();
      frozenDetailPlanCache.set(world, byKey);
    }
    byKey.set(cacheKey, result);
  }
  return result;
}

function createTopCappedCylinder(
  radius: number,
  height: number,
  segments: number,
): THREE.BufferGeometry {
  const halfH = height * 0.5;
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  // Side ring vertices: bottom [0..segments-1], top [segments..2*segments-1].
  for (let i = 0; i < segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    const nx = Math.sin(theta);
    const nz = Math.cos(theta);
    positions.push(nx * radius, -halfH, nz * radius);
    normals.push(nx, 0, nz);
  }
  for (let i = 0; i < segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    const nx = Math.sin(theta);
    const nz = Math.cos(theta);
    positions.push(nx * radius, halfH, nz * radius);
    normals.push(nx, 0, nz);
  }
  for (let i = 0; i < segments; i++) {
    const next = (i + 1) % segments;
    const b0 = i;
    const b1 = next;
    const t0 = segments + i;
    const t1 = segments + next;
    indices.push(b0, b1, t1, b0, t1, t0);
  }
  // Top cap fan (omits ground/roof-resting bottom cap while keeping exact [-halfH, +halfH] bounds).
  const capBase = segments * 2;
  for (let i = 0; i < segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    positions.push(Math.sin(theta) * radius, halfH, Math.cos(theta) * radius);
    normals.push(0, 1, 0);
  }
  for (let i = 1; i < segments - 1; i++) {
    indices.push(capBase, capBase + i, capBase + i + 1);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geometry.setIndex(indices);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

const IDENTITY_MATRIX = new THREE.Matrix4();

interface PackedBakedGeometry {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint16Array | Uint32Array;
  boxMin: [number, number, number];
  boxMax: [number, number, number];
  sphereCenter: [number, number, number];
  sphereRadius: number;
}

const bakedDetailGeometryCache = new WeakMap<DetailPlan, PackedBakedGeometry | null>();

function unpackBakedGeometry(packed: PackedBakedGeometry): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(packed.positions), 3),
  );
  geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(packed.normals), 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(packed.colors), 3));
  geometry.setIndex(
    new THREE.BufferAttribute(
      packed.indices instanceof Uint16Array
        ? new Uint16Array(packed.indices)
        : new Uint32Array(packed.indices),
      1,
    ),
  );
  geometry.boundingBox = new THREE.Box3(
    new THREE.Vector3(...packed.boxMin),
    new THREE.Vector3(...packed.boxMax),
  );
  geometry.boundingSphere = new THREE.Sphere(
    new THREE.Vector3(...packed.sphereCenter),
    packed.sphereRadius,
  );
  return geometry;
}

function packIllustrativeInstances(
  geometries: Record<Shape, THREE.BufferGeometry>,
  instances: readonly Instance[],
): PackedBakedGeometry | null {
  if (instances.length === 0) return null;
  let totalVerts = 0;
  let totalIndices = 0;
  for (let i = 0; i < instances.length; i++) {
    const geom = geometries[instances[i]!.shape];
    const pos = geom.getAttribute("position") as THREE.BufferAttribute;
    const idx = geom.getIndex();
    totalVerts += pos.count;
    totalIndices += idx ? idx.count : pos.count;
  }
  const outPos = new Float32Array(totalVerts * 3);
  const outNorm = new Float32Array(totalVerts * 3);
  const outCol = new Float32Array(totalVerts * 3);
  const outIdx =
    totalVerts <= 65535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);
  const dummy = new THREE.Object3D();
  const normalMatrix = new THREE.Matrix3();
  const color = new THREE.Color();
  let vCursor = 0;
  let iCursor = 0;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  for (let i = 0; i < instances.length; i++) {
    const item = instances[i]!;
    const geom = geometries[item.shape];
    const posArr = (geom.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
    const normArr = (geom.getAttribute("normal") as THREE.BufferAttribute).array as Float32Array;
    const vCount = posArr.length / 3;
    const idxAttr = geom.getIndex();
    const idxArr = idxAttr ? idxAttr.array : null;
    const iCount = idxArr ? idxArr.length : vCount;

    dummy.position.set(item.x, item.y, item.z);
    dummy.scale.set(item.sx, item.sy, item.sz);
    if (item.tilt) dummy.quaternion.copy(item.tilt);
    else dummy.rotation.set(0, item.angle, 0);
    dummy.updateMatrix();
    const m = dummy.matrix.elements;
    const m0 = m[0]!,
      m1 = m[1]!,
      m2 = m[2]!,
      m4 = m[4]!,
      m5 = m[5]!,
      m6 = m[6]!,
      m8 = m[8]!,
      m9 = m[9]!,
      m10 = m[10]!,
      m12 = m[12]!,
      m13 = m[13]!,
      m14 = m[14]!;
    normalMatrix.getNormalMatrix(dummy.matrix);
    const nm = normalMatrix.elements;
    const n0 = nm[0]!,
      n1 = nm[1]!,
      n2 = nm[2]!,
      n3 = nm[3]!,
      n4 = nm[4]!,
      n5 = nm[5]!,
      n6 = nm[6]!,
      n7 = nm[7]!,
      n8 = nm[8]!;
    color.setHex(item.color);
    const cr = color.r;
    const cg = color.g;
    const cb = color.b;
    const vBase = vCursor;

    for (let v = 0; v < vCount; v++) {
      const s = v * 3;
      const x = posArr[s]!;
      const y = posArr[s + 1]!;
      const z = posArr[s + 2]!;
      const d = (vBase + v) * 3;
      const px = m0 * x + m4 * y + m8 * z + m12;
      const py = m1 * x + m5 * y + m9 * z + m13;
      const pz = m2 * x + m6 * y + m10 * z + m14;
      outPos[d] = px;
      outPos[d + 1] = py;
      outPos[d + 2] = pz;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (pz < minZ) minZ = pz;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
      if (pz > maxZ) maxZ = pz;

      const nx = normArr[s]!;
      const ny = normArr[s + 1]!;
      const nz = normArr[s + 2]!;
      const tx = n0 * nx + n3 * ny + n6 * nz;
      const ty = n1 * nx + n4 * ny + n7 * nz;
      const tz = n2 * nx + n5 * ny + n8 * nz;
      const invLen = 1 / (Math.hypot(tx, ty, tz) || 1);
      outNorm[d] = tx * invLen;
      outNorm[d + 1] = ty * invLen;
      outNorm[d + 2] = tz * invLen;

      outCol[d] = cr;
      outCol[d + 1] = cg;
      outCol[d + 2] = cb;
    }

    if (idxArr) {
      for (let k = 0; k < iCount; k++) outIdx[iCursor++] = vBase + idxArr[k]!;
    } else {
      for (let k = 0; k < iCount; k++) outIdx[iCursor++] = vBase + k;
    }
    vCursor += vCount;
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  return {
    positions: outPos,
    normals: outNorm,
    colors: outCol,
    indices: outIdx,
    boxMin: [minX, minY, minZ],
    boxMax: [maxX, maxY, maxZ],
    sphereCenter: [cx, cy, cz],
    sphereRadius: Math.hypot(maxX - cx, maxY - cy, maxZ - cz),
  };
}

export function createIllustrativeDetails(world: WorldData, tier: DetailTier) {
  const plan = planIllustrativeDetails(world, tier),
    group = new THREE.Group();
  group.name = "illustrative-details";
  group.userData["nonPickable"] = true;
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  // Bake static decorative instances into one 1-instance mesh (reuses life shader key, avoids per-instance software WebGL cost).
  let packed = bakedDetailGeometryCache.get(plan);
  if (packed === undefined) {
    const geometries: Record<Shape, THREE.BufferGeometry> = {
      box: new THREE.BoxGeometry(1, 1, 1),
      cylinder: createTopCappedCylinder(0.5, 1, 5),
      sphere: new THREE.SphereGeometry(0.5, 5, 3),
    };
    packed = packIllustrativeInstances(geometries, plan.instances);
    for (const geometry of Object.values(geometries)) geometry.dispose();
    bakedDetailGeometryCache.set(plan, packed);
  }
  const bakedGeometry = packed ? unpackBakedGeometry(packed) : null;
  const meshes: THREE.InstancedMesh[] = [];
  if (bakedGeometry) {
    const mesh = new THREE.InstancedMesh(bakedGeometry, material, 1);
    mesh.name = "illustrative-details:baked";
    mesh.userData["nonPickable"] = true;
    mesh.setMatrixAt(0, IDENTITY_MATRIX);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.boundingBox = bakedGeometry.boundingBox!.clone();
    mesh.boundingSphere = bakedGeometry.boundingSphere!.clone();
    group.add(mesh);
    meshes.push(mesh);
  }
  let disposed = false;
  return {
    group,
    instances: plan.instances.length,
    categories: plan.categories,
    dispose() {
      if (disposed) return;
      disposed = true;
      group.removeFromParent();
      for (const mesh of meshes) mesh.dispose();
      bakedGeometry?.dispose();
      material.dispose();
      group.clear();
    },
  };
}
