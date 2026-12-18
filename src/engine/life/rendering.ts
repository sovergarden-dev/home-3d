import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { LIFE_DIMENSIONS, LIFE_KINDS, type LifeKind } from "./dimensions";
import type { LifeSettings, LifeSimulation, LifeTier } from "./simulation";

export interface LifeRenderer {
  readonly group: THREE.Group;
  readonly renderedInstanceCount: number;
  update(dt: number, settings?: LifeSettings, deferMatrixSync?: boolean): void;
  syncMatrices(): void;
  setVisible(visible: boolean): void;
  setDiorama(enabled: boolean): void;
  dispose(): void;
}

interface MeshPairParts {
  variant: THREE.BufferGeometry[];
  fixed: THREE.BufferGeometry[];
}

const capFor = (tier: LifeTier): number =>
  tier === "low" ? 60 : tier === "mid" ? 200 : tier === "high" ? 800 : 2000;

const variantPalettes: Record<LifeKind, number[]> = {
  motorbike: [0xb5342b, 0x244673, 0xe2e4e8, 0x4f5660, 0x3c694d, 0x7a5c43],
  car: [0xe6e8eb, 0x9ea7b3, 0x363c45, 0x254066, 0x7c2930, 0x6b5d4e],
  bus: [0x2a7d4f, 0x317f6e, 0x25698f],
  tricycle: [0x265985, 0x2f6349, 0xc48b28, 0x8f432b],
  bicycle: [0x2e6f73, 0x38588a, 0xa83b36, 0xc28f34, 0x58626e],
  pedestrian: [0x3b6ea5, 0x2f7d6e, 0xc95f49, 0xd49a3a, 0x6b5b95, 0xd6d2c9, 0x46586b, 0x9c4d5b],
  vendor: [0x3f708f, 0x6c8749, 0xa8643c, 0x8c4d5b, 0x496d6b],
  dog: [0xc69354, 0x7a4e2d, 0x2d2a26, 0xd8c39e, 0x9a643b],
  cat: [0xd9863b, 0x6c727a, 0xe3d6c1, 0x2f2b28, 0x8d6e53],
  chicken: [0xebe6dc, 0xb35d2e, 0xd1933b, 0x363230],
};

const preparePart = (g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry => {
  const nonIndexed = g.index ? g.toNonIndexed() : g;
  if (nonIndexed !== g) g.dispose();
  if (nonIndexed.attributes["uv"]) nonIndexed.deleteAttribute("uv");
  const count = nonIndexed.attributes["position"]!.count;
  const col = new THREE.Color(hex);
  const arr = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    arr[i * 3] = col.r;
    arr[i * 3 + 1] = col.g;
    arr[i * 3 + 2] = col.b;
  }
  nonIndexed.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  return nonIndexed;
};

const box = (
  w: number,
  h: number,
  d: number,
  px = 0,
  py = 0,
  pz = 0,
  hex = 0xffffff,
  omitTop = false,
) => {
  // Emit 4 side walls + optional +Y top (omits unseen -Y underside while preserving exact metric bounds).
  const x0 = px - w * 0.5;
  const x1 = px + w * 0.5;
  const y0 = py - h * 0.5;
  const y1 = py + h * 0.5;
  const z0 = pz - d * 0.5;
  const z1 = pz + d * 0.5;
  const faceCount = omitTop ? 4 : 5;
  const positions = new Float32Array(faceCount * 18);
  const normals = new Float32Array(faceCount * 18);
  let p = 0;
  const quad = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    dx: number,
    dy: number,
    dz: number,
    nx: number,
    ny: number,
    nz: number,
  ) => {
    positions[p] = ax;
    positions[p + 1] = ay;
    positions[p + 2] = az;
    positions[p + 3] = bx;
    positions[p + 4] = by;
    positions[p + 5] = bz;
    positions[p + 6] = cx;
    positions[p + 7] = cy;
    positions[p + 8] = cz;
    positions[p + 9] = ax;
    positions[p + 10] = ay;
    positions[p + 11] = az;
    positions[p + 12] = cx;
    positions[p + 13] = cy;
    positions[p + 14] = cz;
    positions[p + 15] = dx;
    positions[p + 16] = dy;
    positions[p + 17] = dz;
    for (let i = 0; i < 18; i += 3) {
      normals[p + i] = nx;
      normals[p + i + 1] = ny;
      normals[p + i + 2] = nz;
    }
    p += 18;
  };
  quad(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, 1, 0, 0);
  quad(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, -1, 0, 0);
  quad(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, 1);
  quad(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0, 0, -1);
  if (!omitTop) quad(x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0, 0, 1, 0);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  return preparePart(g, hex);
};

const wheelCyl = (
  radius: number,
  width: number,
  px: number,
  pz: number,
  hex = 0x22262b,
  segs = 6,
  axleY = radius,
) => {
  // Fan-capped axle cylinder with opposing vertices at exact ±radius vertically (min.y === 0); paired wheels omit inward hubcap.
  const x0 = px - width * 0.5;
  const x1 = px + width * 0.5;
  const leftCap = px <= 0;
  const rightCap = px >= 0;
  const phase = segs % 4 !== 0 ? Math.PI / segs : 0;
  const ringY = new Float32Array(segs);
  const ringZ = new Float32Array(segs);
  const ringNy = new Float32Array(segs);
  const ringNz = new Float32Array(segs);
  for (let i = 0; i < segs; i++) {
    const theta = (i / segs) * Math.PI * 2 + phase;
    const ny = Math.sin(theta);
    const nz = Math.cos(theta);
    ringNy[i] = ny;
    ringNz[i] = nz;
    ringY[i] = axleY + ny * radius;
    ringZ[i] = pz + nz * radius;
  }
  const capTris = (leftCap ? segs - 2 : 0) + (rightCap ? segs - 2 : 0);
  const totalTris = segs * 2 + capTris;
  const positions = new Float32Array(totalTris * 9);
  const normals = new Float32Array(totalTris * 9);
  let p = 0;
  const tri = (
    ax: number,
    ay: number,
    az: number,
    anx: number,
    any: number,
    anz: number,
    bx: number,
    by: number,
    bz: number,
    bnx: number,
    bny: number,
    bnz: number,
    cx: number,
    cy: number,
    cz: number,
    cnx: number,
    cny: number,
    cnz: number,
  ) => {
    positions[p] = ax;
    positions[p + 1] = ay;
    positions[p + 2] = az;
    positions[p + 3] = bx;
    positions[p + 4] = by;
    positions[p + 5] = bz;
    positions[p + 6] = cx;
    positions[p + 7] = cy;
    positions[p + 8] = cz;
    normals[p] = anx;
    normals[p + 1] = any;
    normals[p + 2] = anz;
    normals[p + 3] = bnx;
    normals[p + 4] = bny;
    normals[p + 5] = bnz;
    normals[p + 6] = cnx;
    normals[p + 7] = cny;
    normals[p + 8] = cnz;
    p += 9;
  };
  for (let i = 0; i < segs; i++) {
    const next = (i + 1) % segs;
    const yA = ringY[i]!;
    const zA = ringZ[i]!;
    const nyA = ringNy[i]!;
    const nzA = ringNz[i]!;
    const yB = ringY[next]!;
    const zB = ringZ[next]!;
    const nyB = ringNy[next]!;
    const nzB = ringNz[next]!;
    tri(x0, yA, zA, 0, nyA, nzA, x1, yA, zA, 0, nyA, nzA, x1, yB, zB, 0, nyB, nzB);
    tri(x0, yA, zA, 0, nyA, nzA, x1, yB, zB, 0, nyB, nzB, x0, yB, zB, 0, nyB, nzB);
  }
  if (leftCap) {
    const y0 = ringY[0]!;
    const z0 = ringZ[0]!;
    for (let i = 1; i < segs - 1; i++) {
      tri(
        x0,
        y0,
        z0,
        -1,
        0,
        0,
        x0,
        ringY[i]!,
        ringZ[i]!,
        -1,
        0,
        0,
        x0,
        ringY[i + 1]!,
        ringZ[i + 1]!,
        -1,
        0,
        0,
      );
    }
  }
  if (rightCap) {
    const y0 = ringY[0]!;
    const z0 = ringZ[0]!;
    for (let i = 1; i < segs - 1; i++) {
      tri(
        x1,
        y0,
        z0,
        1,
        0,
        0,
        x1,
        ringY[i + 1]!,
        ringZ[i + 1]!,
        1,
        0,
        0,
        x1,
        ringY[i]!,
        ringZ[i]!,
        1,
        0,
        0,
      );
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  return preparePart(g, hex);
};

const cone = (
  radius: number,
  height: number,
  px: number,
  py: number,
  pz: number,
  hex = 0xffffff,
  segs = 6,
) => {
  const g = new THREE.ConeGeometry(radius, height, segs, 1, true);
  g.translate(px, py, pz);
  return preparePart(g, hex);
};

const createLampQuadGeometry = (w: number, h: number, d: number): THREE.BufferGeometry => {
  const hw = w * 0.5;
  const hh = h * 0.5;
  const hd = d * 0.5;
  const g = new THREE.BufferGeometry();
  const positions = new Float32Array([
    -hw,
    -hh,
    hd,
    hw,
    -hh,
    hd,
    hw,
    hh,
    hd,
    -hw,
    hh,
    hd,
    hw,
    -hh,
    -hd,
    -hw,
    -hh,
    -hd,
    -hw,
    hh,
    -hd,
    hw,
    hh,
    -hd,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1,
  ]);
  g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  g.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
  g.computeBoundingSphere();
  return g;
};

const indexExactVertices = (geometry: THREE.BufferGeometry): THREE.BufferGeometry => {
  const posAttr = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
  const normAttr = geometry.getAttribute("normal") as THREE.BufferAttribute | undefined;
  const colAttr = geometry.getAttribute("color") as THREE.BufferAttribute | undefined;
  if (!posAttr || !normAttr || !colAttr || geometry.index) return geometry;
  const count = posAttr.count;
  const pos = posAttr.array as Float32Array;
  const norm = normAttr.array as Float32Array;
  const col = colAttr.array as Float32Array;
  const keyToIndex = new Map<string, number>();
  const outPos: number[] = [];
  const outNorm: number[] = [];
  const outCol: number[] = [];
  const indices = count <= 65535 ? new Uint16Array(count) : new Uint32Array(count);
  let unique = 0;
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    const px = pos[o]!;
    const py = pos[o + 1]!;
    const pz = pos[o + 2]!;
    const nx = norm[o]!;
    const ny = norm[o + 1]!;
    const nz = norm[o + 2]!;
    const cr = col[o]!;
    const cg = col[o + 1]!;
    const cb = col[o + 2]!;
    const key = `${Math.round(px * 1e5)},${Math.round(py * 1e5)},${Math.round(pz * 1e5)}|${Math.round(nx * 1e4)},${Math.round(ny * 1e4)},${Math.round(nz * 1e4)}|${Math.round(cr * 1e4)},${Math.round(cg * 1e4)},${Math.round(cb * 1e4)}`;
    let idx = keyToIndex.get(key);
    if (idx === undefined) {
      idx = unique++;
      keyToIndex.set(key, idx);
      outPos.push(px, py, pz);
      outNorm.push(nx, ny, nz);
      outCol.push(cr, cg, cb);
    }
    indices[i] = idx;
  }
  const indexed = new THREE.BufferGeometry();
  indexed.setAttribute("position", new THREE.Float32BufferAttribute(outPos, 3));
  indexed.setAttribute("normal", new THREE.Float32BufferAttribute(outNorm, 3));
  indexed.setAttribute("color", new THREE.Float32BufferAttribute(outCol, 3));
  indexed.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.dispose();
  return indexed;
};

const mergeParts = (parts: THREE.BufferGeometry[]): THREE.BufferGeometry => {
  const merged = mergeGeometries(parts, false);
  for (const part of parts) {
    if (part !== merged) part.dispose();
  }
  const indexed = indexExactVertices(merged);
  indexed.computeBoundingBox();
  indexed.computeBoundingSphere();
  return indexed;
};

const buildPedestrian = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  const skin = 0xd9a77e;
  const hair = 0x241d19;
  const pants = 0x2c3440;

  fixed.push(box(0.13, 0.8, 0.18, -0.1, 0.4, 0.02, pants, true));
  fixed.push(box(0.13, 0.8, 0.18, 0.1, 0.4, -0.03, pants, true));
  variant.push(box(0.36, 0.56, 0.22, 0, 1.08, 0, 0xf2f4f7));
  fixed.push(box(0.09, 0.48, 0.1, -0.23, 1.08, 0.03, skin));
  fixed.push(box(0.09, 0.48, 0.1, 0.23, 1.08, -0.02, skin));
  fixed.push(box(0.18, 0.24, 0.2, 0, 1.52, 0.01, skin, true));
  fixed.push(box(0.19, 0.08, 0.21, 0, 1.64, 0, hair));
};

const buildVendor = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  const skin = 0xd9a77e;
  const pants = 0x2b313a;
  const wood = 0xa87542;
  const steel = 0x626b75;

  fixed.push(box(0.32, 0.8, 0.2, 0, 0.4, -0.34, pants));
  variant.push(box(0.36, 0.52, 0.22, 0, 1.06, -0.34, 0xf2f4f7));
  fixed.push(box(0.08, 0.26, 0.28, -0.22, 1.04, -0.18, skin));
  fixed.push(box(0.08, 0.26, 0.28, 0.22, 1.04, -0.18, skin));
  fixed.push(box(0.18, 0.2, 0.19, 0, 1.48, -0.34, skin));
  variant.push(cone(0.21, 0.16, 0, 1.6, -0.32, 0xead7a7, 6));

  fixed.push(wheelCyl(0.14, 0.06, -0.35, 0.2, 0x22262b, 6));
  fixed.push(wheelCyl(0.14, 0.06, 0.35, 0.2, 0x22262b, 6));
  fixed.push(box(0.7, 0.44, 0.62, 0, 0.48, 0.22, wood));
  fixed.push(box(0.7, 0.06, 0.06, 0, 1.02, -0.06, steel));
  variant.push(box(0.74, 0.24, 0.64, 0, 0.8, 0.22, 0xf2f4f7));
};

const buildCat = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  variant.push(box(0.14, 0.12, 0.3, 0, 0.14, -0.01, 0xf4f4f4));
  fixed.push(box(0.14, 0.12, 0.055, 0, 0.06, 0.1, 0x332f2c));
  fixed.push(box(0.14, 0.12, 0.055, 0, 0.06, -0.12, 0x332f2c));
  variant.push(box(0.13, 0.14, 0.12, 0, 0.23, 0.18, 0xf4f4f4));
  variant.push(box(0.035, 0.14, 0.035, 0, 0.22, -0.2, 0xeaeaea));
};

const buildDog = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  variant.push(box(0.2, 0.19, 0.44, 0, 0.3, -0.02, 0xf2f2f2));
  fixed.push(box(0.2, 0.22, 0.065, 0, 0.11, 0.15, 0x3b312a));
  fixed.push(box(0.2, 0.22, 0.065, 0, 0.11, -0.18, 0x3b312a));
  fixed.push(box(0.16, 0.04, 0.06, 0, 0.36, 0.19, 0x9e2a2b));
  variant.push(box(0.18, 0.15, 0.18, 0, 0.445, 0.24, 0xf4f4f4));
  variant.push(box(0.1, 0.08, 0.1, 0, 0.41, 0.35, 0xebe6dd));
  variant.push(box(0.04, 0.15, 0.04, 0, 0.4, -0.28, 0xeaeaea));
};

const buildChicken = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  const beakHex = 0xe8a820;
  const combHex = 0xc92a2a;
  fixed.push(box(0.12, 0.1, 0.06, 0, 0.05, 0.01, beakHex));
  variant.push(box(0.18, 0.13, 0.22, 0, 0.16, -0.01, 0xf4f4f4));
  variant.push(box(0.08, 0.1, 0.09, 0, 0.25, 0.08, 0xf4f4f4));
  fixed.push(box(0.03, 0.035, 0.055, 0, 0.25, 0.15, beakHex));
  fixed.push(box(0.024, 0.045, 0.07, 0, 0.317, 0.08, combHex));
};

const buildBicycle = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  const tire = 0x22262b;
  const steel = 0xbfc7d1;
  const leather = 0x3b2d23;
  const pants = 0x2c3440;
  const skin = 0xd9a77e;

  fixed.push(wheelCyl(0.34, 0.05, 0, 0.55, tire, 6));
  fixed.push(wheelCyl(0.34, 0.05, 0, -0.55, tire, 6));

  variant.push(box(0.06, 0.32, 0.92, 0, 0.66, 0.05, 0xf2f4f7));
  variant.push(box(0.28, 0.16, 0.22, 0, 0.86, 0.58, 0xe8eaee));
  variant.push(box(0.34, 0.46, 0.2, 0, 1.16, -0.02, 0x3b6ea5));

  fixed.push(box(0.56, 0.04, 0.05, 0, 1.0, 0.44, steel));
  fixed.push(box(0.14, 0.05, 0.22, 0, 0.94, -0.18, leather));
  fixed.push(box(0.3, 0.52, 0.22, 0, 0.66, -0.04, pants));
  fixed.push(box(0.08, 0.08, 0.42, -0.21, 1.12, 0.24, skin));
  fixed.push(box(0.08, 0.08, 0.42, 0.21, 1.12, 0.24, skin));
  fixed.push(box(0.18, 0.26, 0.2, 0, 1.49, 0.04, 0x26201c));
};

const buildMotorbike = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  const tire = 0x20242a;
  const seat = 0x25282e;
  const chrome = 0xcfd6de;
  const pants = 0x262e3a;
  const skin = 0xd9a77e;

  fixed.push(wheelCyl(0.26, 0.11, 0, 0.68, tire, 6));
  fixed.push(wheelCyl(0.26, 0.12, 0, -0.66, tire, 6));

  variant.push(box(0.38, 0.48, 0.36, 0, 0.68, 0.48, 0xf2f4f7));
  variant.push(box(0.36, 0.28, 0.84, 0, 0.62, -0.32, 0xeaecee));
  variant.push(box(0.38, 0.46, 0.24, 0, 1.04, -0.04, 0x3b6ea5));
  variant.push(box(0.24, 0.16, 0.26, 0, 1.48, 0.02, 0xe8ecf0));

  fixed.push(box(0.28, 0.16, 1.1, 0, 0.74, -0.14, seat));
  fixed.push(box(0.68, 0.05, 0.08, 0, 1.02, 0.48, chrome));
  fixed.push(box(0.42, 0.5, 0.2, 0, 0.55, -0.01, pants));
  fixed.push(box(0.09, 0.09, 0.44, -0.23, 1.02, 0.24, skin));
  fixed.push(box(0.09, 0.09, 0.44, 0.23, 1.02, 0.24, skin));
  fixed.push(box(0.18, 0.18, 0.19, 0, 1.38, 0.04, skin, true));
};

const buildTricycle = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  low: boolean,
) => {
  const tire = 0x20242a;
  const steel = 0x4b535e;
  const pants = 0x262e3a;
  const skin = 0xd9a77e;

  fixed.push(wheelCyl(0.28, 0.12, 0, 1.08, tire, 6));
  fixed.push(wheelCyl(0.3, 0.16, -0.54, -0.8, tire, 6));
  fixed.push(wheelCyl(0.3, 0.16, 0.54, -0.8, tire, 6));

  fixed.push(box(1.14, 0.12, 2.2, 0, 0.48, -0.35, steel));
  variant.push(box(1.22, 0.44, 1.58, 0, 0.76, -0.65, 0xf2f4f7));
  if (!low) {
    fixed.push(box(0.64, 0.26, 0.86, 0, 0.69, -0.62, 0xb88f54));
  }

  variant.push(box(0.4, 0.48, 0.4, 0, 0.7, 0.96, 0xf2f4f7));
  fixed.push(box(0.7, 0.05, 0.06, 0, 1.06, 0.92, 0xcfd6de));
  fixed.push(box(0.42, 0.44, 0.18, 0, 0.58, 0.52, pants));
  variant.push(box(0.38, 0.46, 0.24, 0, 1.1, 0.46, 0x3b6ea5));
  fixed.push(box(0.18, 0.18, 0.19, 0, 1.44, 0.5, skin, true));
  variant.push(box(0.24, 0.15, 0.24, 0, 1.58, 0.49, 0xe8ecf0));
};

const buildCar = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  const tire = 0x1e2228;
  const trim = 0x2b3038;
  const glass = 0x22303f;

  for (const [wx, wz] of [
    [-0.78, 1.36],
    [0.78, 1.36],
    [-0.78, -1.36],
    [0.78, -1.36],
  ] as const) {
    fixed.push(wheelCyl(0.33, 0.22, wx, wz, tire, 6));
  }

  fixed.push(box(1.76, 0.2, 4.34, 0, 0.3, 0, trim, true));
  variant.push(box(1.76, 0.46, 4.26, 0, 0.62, 0, 0xf5f6f8));
  variant.push(box(1.7, 0.14, 1.24, 0, 0.84, 1.46, 0xf2f4f7));
  variant.push(box(1.7, 0.16, 1.02, 0, 0.86, -1.6, 0xf2f4f7));

  fixed.push(box(1.4, 0.48, 1.98, 0, 1.14, -0.14, glass, true));
  variant.push(box(1.42, 0.08, 1.58, 0, 1.44, -0.16, 0xf5f6f8));
};

const buildBus = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  const tire = 0x1e2228;
  const trim = 0x262b33;
  const glass = 0x1d2b3a;
  const seal = 0x202b30;
  const acPod = 0xdbe0e6;

  for (const [wx, wz] of [
    [-0.95, 2.05],
    [0.95, 2.05],
    [-0.95, -2.05],
    [0.95, -2.05],
  ] as const) {
    fixed.push(wheelCyl(0.44, 0.26, wx, wz, tire, 6));
  }

  fixed.push(box(2.158, 0.24, 6.8, 0, 0.38, 0, trim, true));

  const bodyCenter = 0.9;
  const bodyHeight = 0.86;
  const roofCenter = 2.38;
  const roofHeight = 0.28;
  const sill = bodyCenter + bodyHeight / 2;
  const windowHeight = roofCenter - roofHeight / 2 - sill;
  const windowCenter = sill + windowHeight / 2;
  variant.push(box(2.14, bodyHeight, 6.74, 0, bodyCenter, 0, 0xf5f6f8));
  fixed.push(box(2.1, windowHeight, 6.6, 0, windowCenter, 0, glass, true));
  variant.push(box(2.14, windowHeight, 0.22, 0, windowCenter, -3.26, 0xf2f4f7, true));
  variant.push(box(2.14, windowHeight, 0.18, 0, windowCenter, 2.45, 0xf2f4f7, true));
  variant.push(box(2.14, roofHeight, 6.72, 0, roofCenter, 0, 0xedf0f4));

  fixed.push(box(1.3, 0.22, 2.2, 0, 2.63, -0.35, acPod));
  // Preserve rear glazing and left-side entry door seal/glass finishes inside the bumper envelope.
  fixed.push(box(1.82, 0.77, 0.012, 0, 1.78, -3.386, glass));
  fixed.push(box(0.032, 1.85, 0.942, -1.06, 1.49, 1.08, seal));
  fixed.push(box(0.003, 1.12, 0.872, -1.0775, 1.74, 1.08, glass));
};

const geometryPairFor = (
  kind: LifeKind,
  low: boolean,
): { variant: THREE.BufferGeometry; fixed: THREE.BufferGeometry } => {
  const parts: MeshPairParts = { variant: [], fixed: [] };
  if (kind === "pedestrian") buildPedestrian(parts.variant, parts.fixed, low);
  else if (kind === "vendor") buildVendor(parts.variant, parts.fixed, low);
  else if (kind === "cat") buildCat(parts.variant, parts.fixed, low);
  else if (kind === "dog") buildDog(parts.variant, parts.fixed, low);
  else if (kind === "chicken") buildChicken(parts.variant, parts.fixed, low);
  else if (kind === "bicycle") buildBicycle(parts.variant, parts.fixed, low);
  else if (kind === "motorbike") buildMotorbike(parts.variant, parts.fixed, low);
  else if (kind === "tricycle") buildTricycle(parts.variant, parts.fixed, low);
  else if (kind === "car") buildCar(parts.variant, parts.fixed, low);
  else buildBus(parts.variant, parts.fixed, low);

  return {
    variant: mergeParts(parts.variant),
    fixed: mergeParts(parts.fixed),
  };
};

const createInstancedLayer = (
  name: string,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  max: number,
) => {
  const mesh = new THREE.InstancedMesh(geometry, material, max);
  mesh.name = name;
  mesh.count = 0;
  mesh.frustumCulled = false;
  mesh.userData["nonPickable"] = true;
  return mesh;
};

const KIND_INDEX: Record<LifeKind, number> = {
  motorbike: 0,
  car: 1,
  bus: 2,
  tricycle: 3,
  bicycle: 4,
  pedestrian: 5,
  vendor: 6,
  dog: 7,
  cat: 8,
  chicken: 9,
};

const KIND_DIMS = LIFE_KINDS.map((kind) => LIFE_DIMENSIONS[kind]);
const KIND_PALETTES = LIFE_KINDS.map((kind) => variantPalettes[kind]);

const setYawScaleMatrixAt = (
  mesh: THREE.InstancedMesh,
  index: number,
  x: number,
  y: number,
  z: number,
  sinRot: number,
  cosRot: number,
  scale: number,
) => {
  const arr = mesh.instanceMatrix.array as Float32Array;
  const o = index * 16;
  const cy = sinRot * scale;
  const sy = cosRot * scale;
  arr[o] = cy;
  arr[o + 1] = 0;
  arr[o + 2] = -sy;
  arr[o + 3] = 0;
  arr[o + 4] = 0;
  arr[o + 5] = scale;
  arr[o + 6] = 0;
  arr[o + 7] = 0;
  arr[o + 8] = sy;
  arr[o + 9] = 0;
  arr[o + 10] = cy;
  arr[o + 11] = 0;
  arr[o + 12] = x;
  arr[o + 13] = y;
  arr[o + 14] = z;
  arr[o + 15] = 1;
};

export function createLifeRenderer(
  sim: LifeSimulation,
  initialTier?: LifeTier,
  hiddenVehicles?: Uint8Array,
): LifeRenderer {
  const group = new THREE.Group();
  group.name = "life-renderer";
  group.userData["nonPickable"] = true;
  if (!sim.graph.enabled) {
    let disposed = false;
    group.visible = false;
    return {
      group,
      renderedInstanceCount: 0,
      update(dt, settings = {}) {
        if (!disposed) sim.update(dt, settings);
      },
      syncMatrices() {},
      setVisible() {
        group.visible = false;
      },
      setDiorama() {},
      dispose() {
        if (disposed) return;
        disposed = true;
        group.removeFromParent();
        group.clear();
      },
    };
  }

  // Share one Lambert material across all 20 actor meshes to cut PBR shading cost and shader variants.
  const sharedActorMaterial = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    vertexColors: true,
  });
  const lampGeometry = createLampQuadGeometry(0.16, 0.09, 0.05);
  const lampMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff });
  let currentLow = (initialTier ?? sim.diagnostics.tier) === "low";
  const kindPairs: Array<{ variant: THREE.BufferGeometry; fixed: THREE.BufferGeometry }> = [];
  for (const kind of LIFE_KINDS) {
    kindPairs.push(geometryPairFor(kind, currentLow));
  }

  let capacity = capFor(initialTier ?? sim.diagnostics.tier);
  let lampCapacity = capacity * 4;
  let variantMeshes: THREE.InstancedMesh[] = [];
  let fixedMeshes: THREE.InstancedMesh[] = [];
  let lamps!: THREE.InstancedMesh;

  const allocateInstancedMeshes = (nextCapacity: number) => {
    for (const mesh of variantMeshes) {
      group.remove(mesh);
      mesh.dispose();
    }
    for (const mesh of fixedMeshes) {
      group.remove(mesh);
      mesh.dispose();
    }
    if (lamps) {
      group.remove(lamps);
      lamps.dispose();
    }
    capacity = nextCapacity;
    lampCapacity = nextCapacity * 4;
    variantMeshes = [];
    fixedMeshes = [];
    for (let i = 0; i < LIFE_KINDS.length; i++) {
      const kind = LIFE_KINDS[i]!;
      const pair = kindPairs[i]!;
      const variantLayer = createInstancedLayer(
        `life-${kind}`,
        pair.variant,
        sharedActorMaterial,
        capacity,
      );
      const fixedLayer = createInstancedLayer(
        `life-${kind}-fixed`,
        pair.fixed,
        sharedActorMaterial,
        capacity,
      );
      group.add(variantLayer);
      group.add(fixedLayer);
      variantMeshes.push(variantLayer);
      fixedMeshes.push(fixedLayer);
    }
    lamps = createInstancedLayer("life-headlamps", lampGeometry, lampMaterial, lampCapacity);
    group.add(lamps);
  };

  allocateInstancedMeshes(capacity);

  const syncGeometryTier = (nextLow: boolean) => {
    if (nextLow === currentLow) return;
    currentLow = nextLow;
    for (let i = 0; i < LIFE_KINDS.length; i++) {
      const kind = LIFE_KINDS[i]!;
      const previous = kindPairs[i]!;
      const next = geometryPairFor(kind, nextLow);
      variantMeshes[i]!.geometry = next.variant;
      fixedMeshes[i]!.geometry = next.fixed;
      kindPairs[i] = next;
      previous.variant.dispose();
      previous.fixed.dispose();
    }
  };

  const instanceColor = new THREE.Color();
  const counts = new Int32Array(LIFE_KINDS.length);
  const dayHeadlamp = new THREE.Color(0xcbd3dc);
  const nightHeadlamp = new THREE.Color(0xfff3c4);
  const dayTaillamp = new THREE.Color(0x7c2020);
  const nightTaillamp = new THREE.Color(0xff3b30);

  let visible = true;
  let disposed = false;
  let renderedInstances = 0;
  let buffersDirty = true;
  let lastHour = 12;

  const pushLamp = (
    lampCount: number,
    ax: number,
    ay: number,
    az: number,
    c: number,
    s: number,
    fade: number,
    lx: number,
    ly: number,
    lz: number,
    color: THREE.Color,
  ): number => {
    if (lampCount >= lampCapacity) return lampCount;
    setYawScaleMatrixAt(
      lamps,
      lampCount,
      ax + (s * lx + c * lz) * fade,
      ay + ly * fade,
      az + (-c * lx + s * lz) * fade,
      s,
      c,
      fade,
    );
    lamps.setColorAt(lampCount, color);
    return lampCount + 1;
  };

  const markRangeDirty = (attr: THREE.InstancedBufferAttribute, floatCount: number) => {
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, floatCount);
    attr.needsUpdate = true;
  };

  const updateMatrices = (hour: number) => {
    const night = hour < 6 || hour >= 17.5;
    const headColor = night ? nightHeadlamp : dayHeadlamp;
    const tailColor = night ? nightTaillamp : dayTaillamp;
    const limit = capFor(sim.diagnostics.tier);
    if (limit > capacity) allocateInstancedMeshes(limit);

    counts.fill(0);
    let lampCount = 0;
    let totalInstances = 0;

    for (const agent of sim.agents) {
      if (!agent.active || agent.fade < 0.05 || hiddenVehicles?.[agent.id]) continue;
      const ki = KIND_INDEX[agent.kind];
      const idx = counts[ki]!;
      if (idx >= limit) continue;
      counts[ki] = idx + 1;
      totalInstances += 1;

      const c = Math.cos(agent.rotation);
      const s = Math.sin(agent.rotation);
      const variantMesh = variantMeshes[ki]!;
      const fixedMesh = fixedMeshes[ki]!;
      const palette = KIND_PALETTES[ki]!;
      setYawScaleMatrixAt(variantMesh, idx, agent.x, agent.y, agent.z, s, c, agent.fade);
      variantMesh.setColorAt(idx, instanceColor.setHex(palette[agent.id % palette.length]!));
      setYawScaleMatrixAt(fixedMesh, idx, agent.x, agent.y, agent.z, s, c, agent.fade);

      const dims = KIND_DIMS[ki]!;
      if (dims.hasLamps) {
        if (dims.lampSideOffset > 0) {
          lampCount = pushLamp(
            lampCount,
            agent.x,
            agent.y,
            agent.z,
            c,
            s,
            agent.fade,
            -dims.lampSideOffset,
            dims.lampHeight,
            dims.lampFrontOffset,
            headColor,
          );
          lampCount = pushLamp(
            lampCount,
            agent.x,
            agent.y,
            agent.z,
            c,
            s,
            agent.fade,
            -dims.lampSideOffset,
            dims.lampHeight,
            dims.lampRearOffset,
            tailColor,
          );
          lampCount = pushLamp(
            lampCount,
            agent.x,
            agent.y,
            agent.z,
            c,
            s,
            agent.fade,
            dims.lampSideOffset,
            dims.lampHeight,
            dims.lampFrontOffset,
            headColor,
          );
          lampCount = pushLamp(
            lampCount,
            agent.x,
            agent.y,
            agent.z,
            c,
            s,
            agent.fade,
            dims.lampSideOffset,
            dims.lampHeight,
            dims.lampRearOffset,
            tailColor,
          );
        } else {
          lampCount = pushLamp(
            lampCount,
            agent.x,
            agent.y,
            agent.z,
            c,
            s,
            agent.fade,
            0,
            dims.lampHeight,
            dims.lampFrontOffset,
            headColor,
          );
          lampCount = pushLamp(
            lampCount,
            agent.x,
            agent.y,
            agent.z,
            c,
            s,
            agent.fade,
            0,
            dims.lampHeight,
            dims.lampRearOffset,
            tailColor,
          );
        }
      }
    }

    for (let ki = 0; ki < LIFE_KINDS.length; ki++) {
      const count = counts[ki]!;
      const variantMesh = variantMeshes[ki]!;
      const fixedMesh = fixedMeshes[ki]!;
      variantMesh.count = count;
      fixedMesh.count = count;
      if (count > 0) {
        markRangeDirty(variantMesh.instanceMatrix, count * 16);
        markRangeDirty(fixedMesh.instanceMatrix, count * 16);
        if (variantMesh.instanceColor) markRangeDirty(variantMesh.instanceColor, count * 3);
      }
    }

    renderedInstances = totalInstances;
    lamps.count = lampCount;
    if (lampCount > 0) {
      markRangeDirty(lamps.instanceMatrix, lampCount * 16);
      if (lamps.instanceColor) markRangeDirty(lamps.instanceColor, lampCount * 3);
    }
  };

  return {
    group,
    get renderedInstanceCount() {
      return !disposed && group.visible ? renderedInstances : 0;
    },
    update(dt, settings = {}, deferMatrixSync = false) {
      if (disposed) return;
      lastHour = Number.isFinite(settings.hour) ? settings.hour! : 12;
      sim.update(dt, settings);
      syncGeometryTier(sim.diagnostics.tier === "low");
      const show = visible && settings.visible !== false;
      group.visible = show;
      if (show && !deferMatrixSync) {
        updateMatrices(lastHour);
        buffersDirty = false;
      } else {
        buffersDirty = true;
      }
    },
    syncMatrices() {
      if (disposed || !group.visible || !buffersDirty) return;
      updateMatrices(lastHour);
      buffersDirty = false;
    },
    setVisible(next) {
      if (disposed) return;
      visible = next;
      group.visible = next;
      if (next && buffersDirty) {
        updateMatrices(lastHour);
        buffersDirty = false;
      }
    },
    setDiorama() {},
    dispose() {
      if (disposed) return;
      disposed = true;
      renderedInstances = 0;
      for (const mesh of variantMeshes) mesh.dispose();
      for (const mesh of fixedMeshes) mesh.dispose();
      lamps.dispose();
      for (const pair of kindPairs) {
        pair.variant.dispose();
        pair.fixed.dispose();
      }
      kindPairs.length = 0;
      lampGeometry.dispose();
      sharedActorMaterial.dispose();
      lampMaterial.dispose();
      group.removeFromParent();
      group.clear();
    },
  };
}
