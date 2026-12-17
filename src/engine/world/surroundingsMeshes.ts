import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import {
  hash01,
  type PlannedProp,
  type PlannedTree,
  type SurroundingsPlan,
} from "@/world/enrichment/planSurroundings";

/**
 * Instanced renderer for the surroundings plan: one InstancedMesh per (geometry, material) with
 * per-instance colour, so trees add 4 draw calls and street furniture 3, whatever the count.
 * Decorations are non-pickable and are never colliders.
 */
export interface SurroundingsMeshes {
  trees: THREE.Group;
  props: THREE.Group;
  meshes: THREE.InstancedMesh[];
  instanceCount: number;
  dispose: () => void;
}

interface Part {
  matrix: THREE.Matrix4;
  color: number | THREE.Color;
}

const GREENS = [0x2f6341, 0x3e6e4d, 0x4e8249, 0x416b43];
const BLOSSOMS = [0xc85232, 0x9b5ea2, 0xd9a738];
const BIKE_COLOURS = [0xb33a3a, 0x2b2b2b, 0x2f5d9b, 0xe6e6e6, 0x9ea4a8, 0x6b2a2a];
const CART_COLOURS = [0x2f7d6b, 0xc9a227, 0xb5532f, 0x3f6fa8];
const UMBRELLA_COLOURS = [0xd24b3c, 0xe8b43a, 0x3a7bc8, 0xf2f2f2];

function pick<T>(list: readonly T[], seed: string): T {
  let hash = 0;
  for (let index = 0; index < seed.length; index++)
    hash = (Math.imul(hash, 31) + seed.charCodeAt(index)) | 0;
  return list[Math.abs(hash) % list.length]!;
}

const scratch = {
  position: new THREE.Vector3(),
  quaternion: new THREE.Quaternion(),
  scale: new THREE.Vector3(),
  up: new THREE.Vector3(0, 1, 0),
};

function compose(x: number, y: number, z: number, sx: number, sy: number, sz: number, yaw = 0) {
  scratch.position.set(x, y, z);
  scratch.quaternion.setFromAxisAngle(scratch.up, yaw);
  scratch.scale.set(sx, sy, sz);
  return new THREE.Matrix4().compose(scratch.position, scratch.quaternion, scratch.scale);
}

/** Part placed in the prop's local frame (local +X along the heading). */
function local(
  base: THREE.Matrix4,
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  sz: number,
) {
  return base.clone().multiply(compose(x, y, z, sx, sy, sz));
}

function treeParts(tree: PlannedTree, trunk: Part[], broad: Part[], round: Part[], cone: Part[]) {
  const [x, z] = tree.position;
  const h = tree.height;
  const w = h * 0.3 + 0.5;
  // Full-ID deterministic yaw (0..2pi) and subtle organic crown scale variation (trunk axis stays exact at x, z).
  const yaw = hash01(`tree-yaw|${tree.localId}`) * Math.PI * 2;
  const sx = 0.88 + hash01(`tree-sx|${tree.localId}`) * 0.24;
  const sy = 0.96 + hash01(`tree-sy|${tree.localId}`) * 0.16;
  const sz = 0.88 + hash01(`tree-sz|${tree.localId}`) * 0.24;
  const palmCrownCenter = h * 0.86;
  const trunkHeight = tree.archetype === "palm" ? palmCrownCenter : h * 0.5;
  trunk.push({ matrix: compose(x, trunkHeight / 2, z, 0.32, trunkHeight, 0.32), color: 0x5e4632 });
  const green = pick(GREENS, tree.localId);
  switch (tree.archetype) {
    case "broadleaf":
      broad.push({
        matrix: compose(x, h * 0.68, z, w * sx, w * 0.55 * sy, w * sz, yaw),
        color: green,
      });
      break;
    case "round":
      round.push({
        matrix: compose(x, h * 0.7, z, w * 0.9 * sx, w * 0.8 * sy, w * 0.9 * sz, yaw),
        color: green,
      });
      break;
    case "flowering":
      round.push({
        matrix: compose(x, h * 0.66, z, w * 0.95 * sx, w * 0.6 * sy, w * 0.95 * sz, yaw),
        color: green,
      });
      round.push({
        matrix: compose(
          x,
          h * 0.84,
          z,
          w * 0.7 * sx,
          w * 0.4 * sy,
          w * 0.7 * sz,
          yaw + 0.8 + hash01(`tree-byaw|${tree.localId}`) * 1.4,
        ),
        color: pick(BLOSSOMS, `${tree.localId}|b`),
      });
      break;
    case "palm":
      cone.push({
        matrix: compose(x, palmCrownCenter, z, w * 0.9 * sx, w * 0.35 * sy, w * 0.9 * sz, yaw),
        color: green,
      });
      break;
    case "conifer":
      cone.push({
        matrix: compose(x, h * 0.66, z, w * 0.75 * sx, h * 0.6 * sy, w * 0.75 * sz, yaw),
        color: 0x2f6341,
      });
      break;
  }
}

function propParts(prop: PlannedProp, cylinder: Part[], box: Part[], cone: Part[]) {
  const [x, z] = prop.position;
  const base = compose(x, 0, z, 1, 1, 1, -prop.heading);
  switch (prop.kind) {
    case "electric_pole":
      cylinder.push({ matrix: local(base, 0, 3.5, 0, 0.26, 7, 0.26), color: 0x79766b });
      box.push({ matrix: local(base, 0, 6.6, 0, 0.09, 0.09, 1.2), color: 0x5a5a55 });
      box.push({ matrix: local(base, 0, 5.6, 0.22, 0.3, 0.55, 0.3), color: 0x6c716f });
      break;
    case "street_light":
      cylinder.push({ matrix: local(base, 0, 3.1, 0, 0.18, 6.2, 0.18), color: 0x69747a });
      box.push({ matrix: local(base, 0.55, 6.15, 0, 1.1, 0.08, 0.1), color: 0x454d52 });
      box.push({ matrix: local(base, 1.05, 6.05, 0, 0.58, 0.14, 0.38), color: 0xf3d99a });
      break;
    case "bench":
      box.push({ matrix: local(base, 0, 0.45, 0, 1.4, 0.08, 0.46), color: 0x8c5e3c });
      box.push({ matrix: local(base, 0, 0.7, -0.2, 1.4, 0.36, 0.07), color: 0x8c5e3c });
      box.push({ matrix: local(base, 0, 0.21, 0, 1.3, 0.42, 0.4), color: 0x454d52 });
      break;
    case "parked_motorbike": {
      const body = BIKE_COLOURS[prop.variant % BIKE_COLOURS.length]!;
      box.push({ matrix: local(base, 0, 0.42, 0, 1.75, 0.42, 0.34), color: body });
      box.push({ matrix: local(base, -0.15, 0.72, 0, 0.75, 0.12, 0.3), color: 0x222222 });
      box.push({ matrix: local(base, 0.72, 0.95, 0, 0.08, 0.08, 0.68), color: 0x333333 });
      box.push({ matrix: local(base, 0.7, 0.2, 0, 0.42, 0.4, 0.12), color: 0x1d1d1d });
      box.push({ matrix: local(base, -0.7, 0.2, 0, 0.42, 0.4, 0.12), color: 0x1d1d1d });
      break;
    }
    case "vendor_cart": {
      const bodyColour = CART_COLOURS[prop.variant % CART_COLOURS.length]!;
      box.push({ matrix: local(base, 0, 0.62, 0, 1.4, 0.75, 0.8), color: bodyColour });
      box.push({ matrix: local(base, 0, 1.05, 0, 1.3, 0.1, 0.7), color: 0xe9e2d0 });
      cylinder.push({ matrix: local(base, 0, 1.65, 0, 0.05, 1.3, 0.05), color: 0x8a8a8a });
      cone.push({
        matrix: local(base, 0, 2.35, 0, 1.25, 0.45, 1.25),
        color: UMBRELLA_COLOURS[prop.variant % UMBRELLA_COLOURS.length]!,
      });
      break;
    }
  }
}

function instanced(
  name: string,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  parts: Part[],
): THREE.InstancedMesh | null {
  if (parts.length === 0) return null;
  const mesh = new THREE.InstancedMesh(geometry, material, parts.length);
  mesh.name = name;
  mesh.userData["nonPickable"] = true;
  mesh.userData["surroundings"] = true;
  // Decorations never intercept feature picking.
  mesh.raycast = () => {};
  const color = new THREE.Color();
  parts.forEach((part, index) => {
    mesh.setMatrixAt(index, part.matrix);
    mesh.setColorAt(index, color.set(part.color));
  });
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();
  mesh.computeBoundingBox();
  return mesh;
}

function mergeCrownPuffs(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts, false);
  parts.forEach((p) => p.dispose());
  if (!merged) throw new Error("SURROUNDINGS_CROWN_MERGE_FAILED");
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

function createBroadCrownGeometry(): THREE.BufferGeometry {
  const center = new THREE.IcosahedronGeometry(1.0, 0);
  // Orient icosahedron poles onto +/-Y so vertical trunk-to-crown axis spans the full [-1, +1] radius.
  center.rotateZ(Math.atan2(1, (1 + Math.sqrt(5)) * 0.5));
  center.scale(0.95, 1.0, 0.95);
  const puffA = new THREE.OctahedronGeometry(0.68, 0);
  puffA.scale(1.0, 0.84, 0.95);
  puffA.translate(0.44, 0.16, 0.24);
  return mergeCrownPuffs([center, puffA]);
}

function createRoundCrownGeometry(): THREE.BufferGeometry {
  const center = new THREE.IcosahedronGeometry(1.0, 0);
  center.scale(0.92, 1.0, 0.92);
  const puffA = new THREE.OctahedronGeometry(0.62, 0);
  puffA.translate(0.38, 0.18, -0.24);
  return mergeCrownPuffs([center, puffA]);
}

function createConeCrownGeometry(): THREE.BufferGeometry {
  const lower = new THREE.ConeGeometry(1.0, 1.0, 6);
  const upper = new THREE.ConeGeometry(0.7, 0.72, 5);
  upper.rotateY(Math.PI / 6);
  upper.translate(0, 0.24, 0);
  return mergeCrownPuffs([lower, upper]);
}

const IDENTITY_MATRIX = new THREE.Matrix4();

interface PackedBakedProps {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint16Array | Uint32Array;
  boxMin: [number, number, number];
  boxMax: [number, number, number];
  sphereCenter: [number, number, number];
  sphereRadius: number;
  partCount: number;
}

const bakedPropsCache = new WeakMap<SurroundingsPlan, PackedBakedProps | null>();

function unpackBakedProps(packed: PackedBakedProps): THREE.BufferGeometry {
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

function packStaticPropParts(
  groups: ReadonlyArray<{ geometry: THREE.BufferGeometry; parts: readonly Part[] }>,
): PackedBakedProps | null {
  let totalVerts = 0;
  let totalIndices = 0;
  let partCount = 0;
  for (const entry of groups) {
    if (entry.parts.length === 0) continue;
    const pos = entry.geometry.getAttribute("position") as THREE.BufferAttribute;
    const idx = entry.geometry.getIndex();
    totalVerts += pos.count * entry.parts.length;
    totalIndices += (idx ? idx.count : pos.count) * entry.parts.length;
    partCount += entry.parts.length;
  }
  if (totalVerts === 0) return null;

  const outPos = new Float32Array(totalVerts * 3);
  const outNorm = new Float32Array(totalVerts * 3);
  const outCol = new Float32Array(totalVerts * 3);
  const outIdx =
    totalVerts <= 65535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);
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

  for (const entry of groups) {
    if (entry.parts.length === 0) continue;
    const posArr = (entry.geometry.getAttribute("position") as THREE.BufferAttribute)
      .array as Float32Array;
    const normArr = (entry.geometry.getAttribute("normal") as THREE.BufferAttribute)
      .array as Float32Array;
    const vCount = posArr.length / 3;
    const idxAttr = entry.geometry.getIndex();
    const idxArr = idxAttr ? idxAttr.array : null;
    const iCount = idxArr ? idxArr.length : vCount;

    for (let p = 0; p < entry.parts.length; p++) {
      const part = entry.parts[p]!;
      const m = part.matrix.elements;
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
      normalMatrix.getNormalMatrix(part.matrix);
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
      color.set(part.color);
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
    partCount,
  };
}

export function bakeStaticBoxes(box: THREE.BufferGeometry, parts: readonly Part[]) {
  const packed = packStaticPropParts([{ geometry: box, parts }]);
  return packed ? unpackBakedProps(packed) : null;
}

export function createSurroundingsMeshes(plan: SurroundingsPlan): SurroundingsMeshes {
  const trees = new THREE.Group();
  trees.name = "surroundings:trees";
  const props = new THREE.Group();
  props.name = "surroundings:props";
  const treeGeometries = {
    trunk: new THREE.CylinderGeometry(0.35, 0.5, 1, 5),
    broad: createBroadCrownGeometry(),
    round: createRoundCrownGeometry(),
    cone: createConeCrownGeometry(),
  };
  const treeMaterial = new THREE.MeshLambertMaterial();
  const propMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });

  const trunk: Part[] = [];
  const broad: Part[] = [];
  const round: Part[] = [];
  const canopyCone: Part[] = [];
  plan.trees.forEach((tree) => treeParts(tree, trunk, broad, round, canopyCone));

  const meshes: THREE.InstancedMesh[] = [];
  const add = (group: THREE.Group, mesh: THREE.InstancedMesh | null) => {
    if (!mesh) return;
    group.add(mesh);
    meshes.push(mesh);
  };
  add(trees, instanced("surroundings-tree-trunk", treeGeometries.trunk, treeMaterial, trunk));
  add(trees, instanced("surroundings-tree-broad", treeGeometries.broad, treeMaterial, broad));
  add(trees, instanced("surroundings-tree-round", treeGeometries.round, treeMaterial, round));
  add(trees, instanced("surroundings-tree-cone", treeGeometries.cone, treeMaterial, canopyCone));

  // Bake static street furniture into one 1-instance mesh to avoid per-instance overhead in software WebGL.
  let packedProps = bakedPropsCache.get(plan);
  if (packedProps === undefined) {
    const cylinder: Part[] = [];
    const box: Part[] = [];
    const umbrella: Part[] = [];
    plan.props.forEach((prop) => propParts(prop, cylinder, box, umbrella));
    const propPrototypes = {
      cylinder: new THREE.CylinderGeometry(0.5, 0.5, 1, 5),
      box: new THREE.BoxGeometry(1, 1, 1),
      umbrella: new THREE.ConeGeometry(1, 1, 6),
    };
    packedProps = packStaticPropParts([
      { geometry: propPrototypes.cylinder, parts: cylinder },
      { geometry: propPrototypes.box, parts: box },
      { geometry: propPrototypes.umbrella, parts: umbrella },
    ]);
    propPrototypes.cylinder.dispose();
    propPrototypes.box.dispose();
    propPrototypes.umbrella.dispose();
    bakedPropsCache.set(plan, packedProps);
  }
  const bakedPropsGeometry = packedProps ? unpackBakedProps(packedProps) : null;
  const propPartCount = packedProps?.partCount ?? 0;
  if (bakedPropsGeometry) {
    const propsMesh = new THREE.InstancedMesh(bakedPropsGeometry, propMaterial, 1);
    propsMesh.name = "surroundings-props:baked";
    propsMesh.userData["nonPickable"] = true;
    propsMesh.userData["surroundings"] = true;
    propsMesh.raycast = () => {};
    propsMesh.setMatrixAt(0, IDENTITY_MATRIX);
    propsMesh.instanceMatrix.needsUpdate = true;
    propsMesh.boundingBox = bakedPropsGeometry.boundingBox!.clone();
    propsMesh.boundingSphere = bakedPropsGeometry.boundingSphere!.clone();
    add(props, propsMesh);
  }
  const treeInstanceCount = trunk.length + broad.length + round.length + canopyCone.length;

  let disposed = false;
  return {
    trees,
    props,
    meshes,
    instanceCount: treeInstanceCount + propPartCount,
    dispose() {
      if (disposed) return;
      disposed = true;
      trees.removeFromParent();
      props.removeFromParent();
      meshes.forEach((mesh) => mesh.dispose());
      bakedPropsGeometry?.dispose();
      Object.values(treeGeometries).forEach((geometry) => geometry.dispose());
      treeMaterial.dispose();
      propMaterial.dispose();
      trees.clear();
      props.clear();
    },
  };
}
