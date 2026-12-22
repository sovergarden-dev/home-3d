import * as THREE from "three";
import { leafMaterial } from "./streetWeather";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { sampleRaisedSidewalkElevation, type RaisedSidewalkElevationIndex } from "./streetStyling";
import {
  hash01,
  type PlannedProp,
  type PlannedTree,
  type SurroundingsPlan,
} from "@/world/enrichment/planSurroundings";

export interface SurroundingsMeshes {
  trees: THREE.Group;
  props: THREE.Group;
  meshes: THREE.InstancedMesh[];
  instanceCount: number;
  setInspecting: (inspecting: boolean) => void;
  dispose: () => void;
}

interface Part {
  matrix: THREE.Matrix4;
  color: number | THREE.Color;
}

const DETAIL_RADIUS = 85;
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
  const trunkHeight = tree.archetype === "palm" ? palmCrownCenter : h * 0.66;
  trunk.push({ matrix: compose(x, trunkHeight / 2, z, 0.32, trunkHeight, 0.32), color: 0x5e4632 });
  const green = pick(GREENS, tree.localId);
  switch (tree.archetype) {
    case "broadleaf":
      broad.push({
        matrix: compose(x, h * 0.76, z, w * sx, w * 0.58 * sy, w * sz, yaw),
        color: green,
      });
      break;
    case "round":
      round.push({
        matrix: compose(x, h * 0.76, z, w * 0.91 * sx, w * 0.66 * sy, w * 0.91 * sz, yaw),
        color: green,
      });
      break;
    case "flowering":
      round.push({
        matrix: compose(x, h * 0.73, z, w * 0.95 * sx, w * 0.61 * sy, w * 0.95 * sz, yaw),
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

function parkedMotorbike(
  prop: PlannedProp,
  sidewalks: RaisedSidewalkElevationIndex | undefined,
  boxes: Part[],
  wheels: Part[],
) {
  const {
    position: [x, z],
    heading,
  } = prop;
  const wheelHeight = (offset: number) =>
    sidewalks
      ? (sampleRaisedSidewalkElevation(
          sidewalks,
          x + Math.cos(heading) * offset,
          z + Math.sin(heading) * offset,
        ) ?? 0)
      : 0;
  const rear = -0.75;
  const front = 0.45;
  const rearY = wheelHeight(rear);
  const frontY = wheelHeight(front);
  const pitch = Math.atan2(frontY - rearY, front - rear);
  const ground = compose(x, 0, z, 1, 1, 1, -heading);
  const axleMidpoint = (rear + front) / 2;
  const radius = 0.25;
  const base = ground
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(axleMidpoint, radius + (frontY + rearY) / 2, 0))
    .multiply(new THREE.Matrix4().makeRotationZ(pitch))
    .multiply(new THREE.Matrix4().makeTranslation(-axleMidpoint, -radius, 0));
  const body = BIKE_COLOURS[prop.variant % BIKE_COLOURS.length]!;
  const rubber = 0x20242a;
  const metal = 0xabb1ae;
  const detailed = Math.hypot(x, z) < DETAIL_RADIUS;
  for (const [axle, height] of [
    [rear, rearY],
    [front, frontY],
  ] as const) {
    const hub = height + radius;
    wheels.push({
      matrix: local(ground, axle, hub, 0, 2 * radius, 2 * radius, 0.13),
      color: rubber,
    });
    if (detailed) {
      wheels.push({ matrix: local(ground, axle, hub, 0, 0.32, 0.32, 0.138), color: metal });
      wheels.push({ matrix: local(ground, axle, hub, 0, 0.2, 0.2, 0.144), color: 0x475055 });
    }
  }
  const part = (
    px: number,
    py: number,
    pz: number,
    width: number,
    height: number,
    depth: number,
    color: number,
    tilt = 0,
  ) => {
    const pose = new THREE.Matrix4().makeRotationZ(tilt);
    pose.scale(scratch.scale.set(width, height, depth));
    pose.setPosition(px, py, pz);
    boxes.push({ matrix: base.clone().multiply(pose), color });
  };
  part(-0.37, 0.35, 0, 0.84, 0.15, 0.25, 0x36393b, 0.16);
  part(-0.49, 0.58, 0, 0.86, 0.27, 0.37, body, -0.15);
  part(-0.47, 0.77, 0, 0.88, 0.13, 0.36, 0x332c2b, -0.08);
  part(0.06, 0.34, 0, 0.58, 0.09, 0.36, rubber);
  part(0.36, 0.62, 0, 0.13, 0.82, 0.15, metal, 0.24);
  part(0.25, 0.65, 0, 0.19, 0.65, 0.36, body, -0.18);
  part(0.27, 1, 0, 0.08, 0.08, 0.69, rubber);
  part(0.32, 1, 0, 0.21, 0.16, 0.33, body);
  if (!detailed) return;
  part(0.43, 1, 0, 0.025, 0.105, 0.225, 0xfbeccb);
  part(-0.93, 0.64, 0, 0.06, 0.105, 0.25, 0xb62517);
  part(-0.91, 0.49, 0, 0.04, 0.16, 0.2, 0xd6d2bd, 0.18);
  part(-0.62, 0.31, 0.17, 0.66, 0.12, 0.11, 0x6d7277, -0.19);
  part(0.46, 0.54, 0, 0.43, 0.065, 0.18, body, -0.09);
  for (const sign of [-1, 1]) {
    part(-0.22, 0.17, sign * 0.115, 0.04, 0.36, 0.04, rubber, -0.3);
    part(0.29, 1.1, sign * 0.26, 0.02, 0.21, 0.02, metal, -0.19);
    part(0.31, 1.21, sign * 0.26, 0.04, 0.073, 0.12, rubber);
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

function createLeafyCrown(round: boolean) {
  const center = new THREE.IcosahedronGeometry(0.68);
  center.rotateZ(Math.atan2(1, (1 + Math.sqrt(5)) * 0.5));
  center.scale(0.87, 1.04, 0.87);
  const pieces: THREE.BufferGeometry[] = [];
  const colors: number[] = [];
  const add = (part: THREE.BufferGeometry, green = 1, blue = 1) => {
    pieces.push(part);
    const vertices = part.getAttribute("position").count;
    for (let i = 0; i < vertices; i++) colors.push(1, green, blue);
  };
  add(center);
  const fork = new THREE.Vector3(0, -1.14, 0);
  const reach = round ? 0.44 : 0.53;
  for (let i = 0; i < 6; i++) {
    const angle = i * 2.4;
    const tip = new THREE.Vector3(
      Math.cos(angle) * reach,
      i * 0.13 - 0.22,
      Math.sin(angle) * reach,
    );
    const axis = tip.clone().sub(fork);
    const branch = new THREE.CylinderGeometry(0.022, 0.036, axis.length(), 4, 1, true);
    branch.translate(0, axis.length() / 2, 0);
    branch.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(scratch.up, axis.normalize()));
    branch.translate(fork.x, fork.y, fork.z);
    add(branch.toNonIndexed(), 0.22, 0.21);
    branch.dispose();
    const leaves = new THREE.IcosahedronGeometry(0.47 + 0.08 * Math.cos(angle));
    leaves.rotateY(angle);
    leaves.scale(1, round ? 1.1 : 0.9, 1);
    leaves.translate(tip.x, tip.y, tip.z);
    add(leaves);
  }
  const crown = mergeCrownPuffs(pieces);
  crown.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  return crown;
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

const bakedPropsCache = new WeakMap<
  SurroundingsPlan,
  {
    sidewalks: RaisedSidewalkElevationIndex | undefined;
    fixedIndices: number;
    packed: PackedBakedProps | null;
  }
>();

function unpackBakedProps(packed: PackedBakedProps, shared: boolean): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  const { positions, normals, colors, indices } = packed;
  geometry.setAttribute(
    "position",
    new THREE.BufferAttribute(shared ? positions.slice() : positions, 3),
  );
  geometry.setAttribute("normal", new THREE.BufferAttribute(shared ? normals.slice() : normals, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(shared ? colors.slice() : colors, 3));
  geometry.setIndex(new THREE.BufferAttribute(shared ? indices.slice() : indices, 1));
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

export function bakeStaticParts(geometry: THREE.BufferGeometry, parts: readonly Part[]) {
  const packed = packStaticPropParts([{ geometry, parts }]);
  return packed ? unpackBakedProps(packed, false) : null;
}

export function createSurroundingsMeshes(
  plan: SurroundingsPlan,
  sidewalks?: RaisedSidewalkElevationIndex,
  wind?: THREE.Vector2,
): SurroundingsMeshes {
  const trees = new THREE.Group();
  trees.name = "surroundings:trees";
  const props = new THREE.Group();
  props.name = "surroundings:props";
  const treeGeometries = {
    trunk: new THREE.CylinderGeometry(0.35, 0.5, 1, 5),
    broad: createLeafyCrown(false),
    round: createLeafyCrown(true),
    cone: createConeCrownGeometry(),
  };
  const treeMaterial = new THREE.MeshLambertMaterial();
  const paintedMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });
  const canopyMaterial = leafMaterial(wind);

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
  add(trees, instanced("surroundings-tree-broad", treeGeometries.broad, canopyMaterial, broad));
  add(trees, instanced("surroundings-tree-round", treeGeometries.round, canopyMaterial, round));
  add(trees, instanced("surroundings-tree-cone", treeGeometries.cone, treeMaterial, canopyCone));

  let cache = bakedPropsCache.get(plan);
  if (!cache || cache.sidewalks !== sidewalks) {
    const cylinder: Part[] = [];
    const box: Part[] = [];
    const umbrella: Part[] = [];
    const bodies: Part[] = [];
    const wheels: Part[] = [];
    for (const prop of plan.props) {
      if (prop.kind === "parked_motorbike") parkedMotorbike(prop, sidewalks, bodies, wheels);
      else propParts(prop, cylinder, box, umbrella);
    }
    const unit = new THREE.BoxGeometry();
    const fixed = [
      { geometry: new THREE.CylinderGeometry(0.5, 0.5, 1, 5), parts: cylinder },
      { geometry: unit, parts: box },
      { geometry: new THREE.ConeGeometry(1, 1, 6), parts: umbrella },
    ];
    const tyre = new THREE.CylinderGeometry(0.5, 0.5, 1, 12).rotateX(Math.PI / 2);
    // The contiguous tail can be hidden with the estimated sidewalk in one draw.
    const packed = packStaticPropParts([
      ...fixed,
      { geometry: unit, parts: bodies },
      { geometry: tyre, parts: wheels },
    ]);
    const fixedIndices = fixed.reduce(
      (n, { geometry, parts }) => n + geometry.index!.count * parts.length,
      0,
    );
    for (const { geometry } of fixed) geometry.dispose();
    tyre.dispose();
    cache = { sidewalks, fixedIndices, packed };
    bakedPropsCache.set(plan, cache);
  }
  const { packed: packedProps, fixedIndices } = cache;
  const bakedPropsGeometry = packedProps ? unpackBakedProps(packedProps, true) : null;
  const propPartCount = packedProps?.partCount ?? 0;
  if (bakedPropsGeometry) {
    const propsMesh = new THREE.InstancedMesh(bakedPropsGeometry, paintedMaterial, 1);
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
    setInspecting(inspecting) {
      bakedPropsGeometry?.setDrawRange(0, inspecting ? fixedIndices : Infinity);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      trees.removeFromParent();
      props.removeFromParent();
      meshes.forEach((mesh) => mesh.dispose());
      bakedPropsGeometry?.dispose();
      Object.values(treeGeometries).forEach((geometry) => geometry.dispose());
      treeMaterial.dispose();
      canopyMaterial.dispose();
      paintedMaterial.dispose();
      trees.clear();
      props.clear();
    },
  };
}
