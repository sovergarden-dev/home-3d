import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { LIFE_DIMENSIONS, LIFE_KINDS, type LifeKind } from "./dimensions";
import type { LifeSettings, LifeSimulation, LifeTier } from "./simulation";

export interface LifeRenderer {
  readonly group: THREE.Group;
  readonly renderedInstanceCount: number;
  update(dt: number, settings?: LifeSettings): void;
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

const box = (w: number, h: number, d: number, px = 0, py = 0, pz = 0, hex = 0xffffff) => {
  const g = new THREE.BoxGeometry(w, h, d);
  g.translate(px, py, pz);
  return preparePart(g, hex);
};

const wheelCyl = (
  radius: number,
  width: number,
  px: number,
  pz: number,
  hex = 0x22262b,
  segs = 12,
  axleY = radius,
) => {
  const g = new THREE.CylinderGeometry(radius, radius, width, segs);
  g.rotateZ(Math.PI / 2);
  g.translate(px, axleY, pz);
  return preparePart(g, hex);
};

const tubeCyl = (
  radius: number,
  length: number,
  px: number,
  py: number,
  pz: number,
  rx = 0,
  ry = 0,
  rz = 0,
  hex = 0x363b42,
  segs = 8,
) => {
  const g = new THREE.CylinderGeometry(radius, radius, length, segs);
  if (rx !== 0) g.rotateX(rx);
  if (ry !== 0) g.rotateY(ry);
  if (rz !== 0) g.rotateZ(rz);
  g.translate(px, py, pz);
  return preparePart(g, hex);
};

const cone = (
  radius: number,
  height: number,
  px: number,
  py: number,
  pz: number,
  hex = 0xffffff,
  segs = 8,
) => {
  const g = new THREE.ConeGeometry(radius, height, segs);
  g.translate(px, py, pz);
  return preparePart(g, hex);
};

const mergeParts = (parts: THREE.BufferGeometry[]): THREE.BufferGeometry => {
  const merged = mergeGeometries(parts, false);
  for (const part of parts) {
    if (part !== merged) part.dispose();
  }
  merged.computeBoundingSphere();
  return merged;
};

const buildPedestrian = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  low: boolean,
) => {
  const skin = 0xd9a77e;
  const hair = 0x241d19;
  const pants = 0x2c3440;
  const shoes = 0x1e2228;

  fixed.push(box(0.12, 0.08, 0.24, -0.1, 0.04, 0.06, shoes));
  fixed.push(box(0.12, 0.08, 0.24, 0.1, 0.04, -0.02, shoes));
  fixed.push(box(0.13, 0.72, 0.15, -0.1, 0.44, 0.02, pants));
  fixed.push(box(0.13, 0.72, 0.15, 0.1, 0.44, -0.04, pants));

  variant.push(box(0.36, 0.56, 0.22, 0, 1.08, 0, 0xf2f4f7));
  variant.push(box(0.1, 0.28, 0.12, -0.23, 1.2, 0, 0xe8eaee));
  variant.push(box(0.1, 0.28, 0.12, 0.23, 1.2, 0, 0xe8eaee));
  if (!low) {
    variant.push(box(0.24, 0.34, 0.12, 0, 1.12, -0.17, 0xd6d9de));
  }

  fixed.push(box(0.09, 0.26, 0.1, -0.23, 0.93, 0.04, skin));
  fixed.push(box(0.09, 0.26, 0.1, 0.23, 0.93, -0.02, skin));
  fixed.push(box(0.1, 0.08, 0.1, 0, 1.4, 0, skin));
  fixed.push(box(0.18, 0.21, 0.2, 0, 1.54, 0.01, skin));
  fixed.push(box(0.19, 0.08, 0.21, 0, 1.64, 0, hair));
};

const buildVendor = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  low: boolean,
) => {
  const skin = 0xd9a77e;
  const pants = 0x2b313a;
  const shoes = 0x1d2025;
  const wood = 0xa87542;
  const steel = 0x626b75;

  fixed.push(box(0.12, 0.08, 0.22, -0.1, 0.04, -0.32, shoes));
  fixed.push(box(0.12, 0.08, 0.22, 0.1, 0.04, -0.36, shoes));
  fixed.push(box(0.13, 0.72, 0.15, -0.1, 0.44, -0.34, pants));
  fixed.push(box(0.13, 0.72, 0.15, 0.1, 0.44, -0.34, pants));

  variant.push(box(0.36, 0.52, 0.22, 0, 1.06, -0.34, 0xf2f4f7));
  variant.push(box(0.1, 0.24, 0.12, -0.23, 1.18, -0.32, 0xe8eaee));
  variant.push(box(0.1, 0.24, 0.12, 0.23, 1.18, -0.32, 0xe8eaee));

  fixed.push(box(0.08, 0.26, 0.22, -0.23, 1.02, -0.18, skin));
  fixed.push(box(0.08, 0.26, 0.22, 0.23, 1.02, -0.18, skin));
  fixed.push(box(0.18, 0.2, 0.19, 0, 1.48, -0.34, skin));
  variant.push(cone(0.21, 0.16, 0, 1.6, -0.32, 0xead7a7, low ? 8 : 12));

  const wheelSegs = low ? 8 : 12;
  fixed.push(wheelCyl(0.14, 0.06, -0.35, 0.2, 0x22262b, wheelSegs));
  fixed.push(wheelCyl(0.14, 0.06, 0.35, 0.2, 0x22262b, wheelSegs));
  fixed.push(box(0.7, 0.06, 0.62, 0, 0.28, 0.22, wood));
  fixed.push(box(0.68, 0.38, 0.6, 0, 0.5, 0.22, wood));
  fixed.push(box(0.06, 0.64, 0.06, -0.31, 0.72, -0.06, steel));
  fixed.push(box(0.06, 0.64, 0.06, 0.31, 0.72, -0.06, steel));
  fixed.push(box(0.7, 0.05, 0.06, 0, 1.02, -0.06, steel));
  variant.push(box(0.74, 0.22, 0.64, 0, 0.78, 0.22, 0xf2f4f7));
  if (!low) {
    fixed.push(box(0.24, 0.18, 0.24, -0.14, 0.98, 0.24, 0xbec6cf));
    fixed.push(box(0.26, 0.14, 0.26, 0.16, 0.96, 0.24, 0xd8a852));
  }
};

const buildCat = (variant: THREE.BufferGeometry[], fixed: THREE.BufferGeometry[], low: boolean) => {
  const segs = low ? 8 : 10;
  variant.push(box(0.14, 0.12, 0.3, 0, 0.14, -0.01, 0xf4f4f4));
  for (const [lx, lz] of [
    [-0.05, 0.1],
    [0.05, 0.1],
    [-0.05, -0.12],
    [0.05, -0.12],
  ] as const) {
    variant.push(box(0.045, 0.12, 0.045, lx, 0.06, lz, 0xeaeaea));
    fixed.push(box(0.048, 0.02, 0.055, lx, 0.01, lz + 0.008, 0x262220));
  }
  variant.push(box(0.13, 0.11, 0.12, 0, 0.21, 0.18, 0xf4f4f4));
  variant.push(cone(0.032, 0.06, -0.042, 0.27, 0.18, 0xeaeaea, 4));
  variant.push(cone(0.032, 0.06, 0.042, 0.27, 0.18, 0xeaeaea, 4));
  fixed.push(box(0.045, 0.035, 0.03, 0, 0.195, 0.245, 0xe09b9b));
  variant.push(tubeCyl(0.02, 0.16, 0, 0.2, -0.22, -0.8, 0, 0, 0xeaeaea, segs));
};

const buildDog = (variant: THREE.BufferGeometry[], fixed: THREE.BufferGeometry[], low: boolean) => {
  variant.push(box(0.2, 0.19, 0.44, 0, 0.3, -0.02, 0xf2f2f2));
  for (const [lx, lz] of [
    [-0.075, 0.15],
    [0.075, 0.15],
    [-0.075, -0.18],
    [0.075, -0.18],
  ] as const) {
    variant.push(box(0.055, 0.22, 0.055, lx, 0.11, lz, 0xe8e8e8));
    fixed.push(box(0.06, 0.03, 0.07, lx, 0.015, lz + 0.01, 0x221e1b));
  }
  variant.push(box(0.14, 0.14, 0.13, 0, 0.38, 0.19, 0xf0f0f0));
  fixed.push(box(0.15, 0.04, 0.05, 0, 0.36, 0.19, 0x9e2a2b));
  variant.push(box(0.16, 0.14, 0.16, 0, 0.45, 0.26, 0xf4f4f4));
  variant.push(box(0.1, 0.08, 0.1, 0, 0.41, 0.34, 0xebe6dd));
  fixed.push(box(0.05, 0.04, 0.03, 0, 0.42, 0.39, 0x1e1a18));
  variant.push(box(0.04, 0.1, 0.07, -0.095, 0.43, 0.25, 0xd8d8d8));
  variant.push(box(0.04, 0.1, 0.07, 0.095, 0.43, 0.25, 0xd8d8d8));
  variant.push(tubeCyl(0.025, 0.18, 0, 0.4, -0.29, -0.9, 0, 0, 0xeaeaea, low ? 6 : 8));
};

const buildChicken = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  _low: boolean,
) => {
  const beakHex = 0xe8a820;
  const combHex = 0xc92a2a;
  for (const lx of [-0.04, 0.04]) {
    fixed.push(box(0.04, 0.016, 0.06, lx, 0.008, 0.01, beakHex));
    fixed.push(box(0.018, 0.09, 0.018, lx, 0.053, 0, beakHex));
  }
  variant.push(box(0.15, 0.13, 0.2, 0, 0.16, 0, 0xf4f4f4));
  variant.push(box(0.035, 0.09, 0.15, -0.092, 0.16, -0.01, 0xe2e2e2));
  variant.push(box(0.035, 0.09, 0.15, 0.092, 0.16, -0.01, 0xe2e2e2));
  variant.push(box(0.08, 0.1, 0.09, 0, 0.25, 0.08, 0xf4f4f4));
  variant.push(box(0.1, 0.09, 0.08, 0, 0.22, -0.14, 0xe8e8e8));
  fixed.push(box(0.03, 0.035, 0.055, 0, 0.25, 0.15, beakHex));
  fixed.push(box(0.024, 0.045, 0.07, 0, 0.317, 0.08, combHex));
  fixed.push(box(0.02, 0.03, 0.025, 0, 0.215, 0.125, combHex));
};

const buildBicycle = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  low: boolean,
) => {
  const tire = 0x22262b;
  const steel = 0xbfc7d1;
  const leather = 0x3b2d23;
  const pants = 0x2c3440;
  const skin = 0xd9a77e;
  const segs = low ? 8 : 12;

  fixed.push(wheelCyl(0.34, 0.05, 0, 0.55, tire, segs));
  fixed.push(wheelCyl(0.34, 0.05, 0, -0.55, tire, segs));
  fixed.push(wheelCyl(0.24, 0.054, 0, 0.55, steel, segs, 0.34));
  fixed.push(wheelCyl(0.24, 0.054, 0, -0.55, steel, segs, 0.34));

  variant.push(tubeCyl(0.024, 0.62, 0, 0.62, 0.45, -0.35, 0, 0, 0xf2f4f7, 6));
  variant.push(tubeCyl(0.024, 0.64, 0, 0.62, -0.14, 0, 0, 0, 0xf2f4f7, 6));
  variant.push(tubeCyl(0.022, 0.62, 0, 0.82, 0.14, Math.PI / 2 - 0.12, 0, 0, 0xf2f4f7, 6));
  variant.push(tubeCyl(0.02, 0.58, 0, 0.54, 0.14, 0.82, 0, 0, 0xf2f4f7, 6));
  variant.push(box(0.28, 0.16, 0.22, 0, 0.86, 0.58, 0xe8eaee));

  fixed.push(box(0.56, 0.035, 0.04, 0, 1.0, 0.44, steel));
  fixed.push(box(0.14, 0.05, 0.22, 0, 0.94, -0.18, leather));
  fixed.push(box(0.11, 0.48, 0.14, -0.1, 0.68, -0.12, pants));
  fixed.push(box(0.11, 0.48, 0.14, 0.1, 0.68, 0.02, pants));
  fixed.push(box(0.09, 0.07, 0.2, -0.1, 0.42, -0.08, 0x1d2025));
  fixed.push(box(0.09, 0.07, 0.2, 0.1, 0.42, 0.06, 0x1d2025));

  variant.push(box(0.32, 0.46, 0.2, 0, 1.16, -0.02, 0x3b6ea5));
  fixed.push(box(0.08, 0.08, 0.42, -0.21, 1.12, 0.24, skin));
  fixed.push(box(0.08, 0.08, 0.42, 0.21, 1.12, 0.24, skin));
  fixed.push(box(0.17, 0.2, 0.18, 0, 1.48, 0.04, skin));
  fixed.push(box(0.19, 0.08, 0.2, 0, 1.58, 0.04, 0x26201c));
};

const buildMotorbike = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  low: boolean,
) => {
  const tire = 0x20242a;
  const hub = 0x8f98a3;
  const seat = 0x25282e;
  const chrome = 0xcfd6de;
  const pants = 0x262e3a;
  const skin = 0xd9a77e;
  const segs = low ? 8 : 12;

  fixed.push(wheelCyl(0.26, 0.11, 0, 0.68, tire, segs));
  fixed.push(wheelCyl(0.26, 0.12, 0, -0.66, tire, segs));
  fixed.push(wheelCyl(0.16, 0.118, 0, 0.68, hub, segs, 0.26));
  fixed.push(wheelCyl(0.16, 0.128, 0, -0.66, hub, segs, 0.26));

  fixed.push(box(0.26, 0.14, 1.16, 0, 0.34, 0, 0x2c3138));
  fixed.push(box(0.07, 0.1, 0.66, -0.18, 0.3, -0.44, chrome));
  variant.push(box(0.38, 0.48, 0.36, 0, 0.68, 0.48, 0xf2f4f7));
  variant.push(box(0.36, 0.26, 0.78, 0, 0.62, -0.32, 0xeaecee));
  variant.push(box(0.18, 0.14, 0.38, 0, 0.48, 0.72, 0xf2f4f7));
  fixed.push(box(0.28, 0.1, 0.66, 0, 0.78, -0.14, seat));
  fixed.push(box(0.68, 0.04, 0.06, 0, 1.02, 0.48, chrome));
  fixed.push(box(0.24, 0.14, 0.1, 0, 1.0, 0.54, 0x22272f));

  fixed.push(box(0.12, 0.44, 0.15, -0.15, 0.56, -0.02, pants));
  fixed.push(box(0.12, 0.44, 0.15, 0.15, 0.56, -0.02, pants));
  fixed.push(box(0.1, 0.08, 0.22, -0.16, 0.32, 0.04, 0x1d2025));
  fixed.push(box(0.1, 0.08, 0.22, 0.16, 0.32, 0.04, 0x1d2025));

  variant.push(box(0.38, 0.46, 0.24, 0, 1.04, -0.04, 0x3b6ea5));
  fixed.push(box(0.09, 0.09, 0.44, -0.23, 1.02, 0.24, skin));
  fixed.push(box(0.09, 0.09, 0.44, 0.23, 1.02, 0.24, skin));
  fixed.push(box(0.18, 0.18, 0.19, 0, 1.38, 0.04, skin));
  variant.push(box(0.24, 0.16, 0.26, 0, 1.48, 0.02, 0xe8ecf0));
  if (!low) {
    fixed.push(box(0.22, 0.08, 0.04, 0, 1.44, 0.15, 0x1c2530));
  }
};

const buildTricycle = (
  variant: THREE.BufferGeometry[],
  fixed: THREE.BufferGeometry[],
  low: boolean,
) => {
  const tire = 0x20242a;
  const hub = 0x8f98a3;
  const steel = 0x4b535e;
  const wood = 0x9e7144;
  const pants = 0x262e3a;
  const skin = 0xd9a77e;
  const segs = low ? 8 : 12;

  fixed.push(wheelCyl(0.28, 0.12, 0, 1.08, tire, segs));
  fixed.push(wheelCyl(0.3, 0.16, -0.54, -0.8, tire, segs));
  fixed.push(wheelCyl(0.3, 0.16, 0.54, -0.8, tire, segs));
  fixed.push(wheelCyl(0.18, 0.168, -0.54, -0.8, hub, segs, 0.3));
  fixed.push(wheelCyl(0.18, 0.168, 0.54, -0.8, hub, segs, 0.3));

  fixed.push(box(0.96, 0.08, 1.85, 0, 0.42, -0.35, steel));
  fixed.push(box(0.98, 0.07, 0.06, 0, 0.68, 1.18, steel));
  fixed.push(box(1.18, 0.08, 1.56, 0, 0.52, -0.65, wood));
  variant.push(box(1.22, 0.42, 1.58, 0, 0.77, -0.65, 0xf2f4f7));
  if (!low) {
    fixed.push(box(0.64, 0.26, 0.86, 0, 0.69, -0.62, 0xb88f54));
  }

  variant.push(box(0.4, 0.48, 0.4, 0, 0.7, 0.96, 0xf2f4f7));
  fixed.push(box(0.3, 0.1, 0.52, 0, 0.8, 0.44, 0x25282e));
  fixed.push(box(0.7, 0.04, 0.06, 0, 1.06, 0.92, 0xcfd6de));
  fixed.push(box(0.13, 0.44, 0.15, -0.15, 0.58, 0.52, pants));
  fixed.push(box(0.13, 0.44, 0.15, 0.15, 0.58, 0.52, pants));
  variant.push(box(0.38, 0.46, 0.24, 0, 1.1, 0.46, 0x3b6ea5));
  fixed.push(box(0.09, 0.09, 0.4, -0.22, 1.06, 0.7, skin));
  fixed.push(box(0.09, 0.09, 0.4, 0.22, 1.06, 0.7, skin));
  fixed.push(box(0.18, 0.18, 0.19, 0, 1.44, 0.5, skin));
  variant.push(box(0.24, 0.15, 0.24, 0, 1.58, 0.49, 0xe8ecf0));
};

const buildCar = (variant: THREE.BufferGeometry[], fixed: THREE.BufferGeometry[], low: boolean) => {
  const tire = 0x1e2228;
  const hub = 0xb5bec9;
  const trim = 0x2b3038;
  const glass = 0x22303f;
  const segs = low ? 8 : 12;

  for (const [wx, wz] of [
    [-0.78, 1.36],
    [0.78, 1.36],
    [-0.78, -1.36],
    [0.78, -1.36],
  ] as const) {
    fixed.push(wheelCyl(0.33, 0.22, wx, wz, tire, segs));
    fixed.push(wheelCyl(0.21, 0.226, wx, wz, hub, segs, 0.33));
  }

  fixed.push(box(1.72, 0.14, 4.34, 0, 0.26, 0, trim));
  fixed.push(box(1.76, 0.18, 0.12, 0, 0.38, 2.12, trim));
  fixed.push(box(1.76, 0.18, 0.12, 0, 0.38, -2.12, trim));

  variant.push(box(1.76, 0.46, 4.26, 0, 0.62, 0, 0xf5f6f8));
  variant.push(box(1.7, 0.14, 1.24, 0, 0.84, 1.46, 0xf2f4f7));
  variant.push(box(1.7, 0.16, 1.02, 0, 0.86, -1.6, 0xf2f4f7));

  fixed.push(box(1.4, 0.48, 1.98, 0, 1.14, -0.14, glass));
  variant.push(box(1.42, 0.08, 1.58, 0, 1.44, -0.16, 0xf5f6f8));
  variant.push(box(1.44, 0.46, 0.16, 0, 1.16, -0.96, 0xedf0f4));
  variant.push(box(1.44, 0.46, 0.12, 0, 1.16, 0.68, 0xedf0f4));

  if (!low) {
    fixed.push(box(0.86, 0.18, 0.06, 0, 0.6, 2.14, 0x1a1e24));
    fixed.push(box(0.1, 0.1, 0.12, -0.84, 0.92, 0.66, trim));
    fixed.push(box(0.1, 0.1, 0.12, 0.84, 0.92, 0.66, trim));
  }
};

const buildBus = (variant: THREE.BufferGeometry[], fixed: THREE.BufferGeometry[], low: boolean) => {
  const tire = 0x1e2228;
  const hub = 0xa7b0bc;
  const trim = 0x262b33;
  const glass = 0x1d2b3a;
  const acPod = 0xdbe0e6;
  const segs = low ? 8 : 12;

  for (const [wx, wz] of [
    [-0.95, 2.05],
    [0.95, 2.05],
    [-0.95, -2.05],
    [0.95, -2.05],
  ] as const) {
    fixed.push(wheelCyl(0.44, 0.26, wx, wz, tire, segs));
    fixed.push(wheelCyl(0.28, 0.266, wx, wz, hub, segs, 0.44));
  }

  fixed.push(box(2.12, 0.22, 6.8, 0, 0.36, 0, trim));
  fixed.push(box(2.158, 0.22, 0.14, 0, 0.48, 3.33, trim));
  fixed.push(box(2.158, 0.22, 0.14, 0, 0.48, -3.33, trim));

  const bodyCenter = 0.9;
  const bodyHeight = 0.86;
  const roofCenter = 2.38;
  const roofHeight = 0.28;
  const sill = bodyCenter + bodyHeight / 2;
  const windowHeight = roofCenter - roofHeight / 2 - sill;
  const windowCenter = sill + windowHeight / 2;
  variant.push(box(2.14, bodyHeight, 6.74, 0, bodyCenter, 0, 0xf5f6f8));
  fixed.push(box(2.1, windowHeight, 6.6, 0, windowCenter, 0, glass));
  variant.push(box(2.14, windowHeight, 0.22, 0, windowCenter, -3.26, 0xf2f4f7));
  variant.push(box(2.14, windowHeight, 0.18, 0, windowCenter, 2.45, 0xf2f4f7));
  variant.push(box(2.14, windowHeight, 0.18, 0, windowCenter, 0, 0xf2f4f7));
  variant.push(box(2.14, windowHeight, 0.18, 0, windowCenter, -1.65, 0xf2f4f7));
  variant.push(box(2.14, roofHeight, 6.72, 0, roofCenter, 0, 0xedf0f4));

  fixed.push(box(1.3, 0.2, 2.2, 0, 2.62, -0.35, acPod));
  for (let vent = 0; vent < 7; vent++) {
    fixed.push(box(1.02, 0.02, 0.12, 0, 2.73, -1.13 + vent * 0.26, 0x566267));
  }

  // Keep the seals, tail lights and access panel inside the bumper envelope.
  const seal = 0x202b30;
  const alloy = 0xadb8b5;
  const rearFace = -3.37;
  fixed.push(box(1.92, 0.88, 0.016, 0, 1.78, rearFace - 0.006, seal));
  fixed.push(box(1.82, 0.77, 0.012, 0, 1.78, rearFace - 0.016, glass));
  fixed.push(box(1.94, 0.055, 0.024, 0, 1.295, rearFace - 0.012, alloy));
  fixed.push(box(0.62, 0.16, 0.012, 0, 0.71, rearFace - 0.006, 0xe6d5a1));
  for (let slot = 0; slot < 4; slot++) {
    fixed.push(box(1.13, 0.036, 0.014, 0, 0.9 + slot * 0.082, rearFace - 0.007, seal));
  }
  for (const side of [-1, 1]) {
    fixed.push(box(0.14, 0.46, 0.014, 0.935 * side, 0.88, rearFace - 0.007, seal));
    fixed.push(box(0.1, 0.095, 0.01, 0.935 * side, 1.035, rearFace - 0.019, 0xffb344));
    fixed.push(box(0.1, 0.13, 0.01, 0.935 * side, 0.885, rearFace - 0.019, 0xba2f2b));
    for (const pillar of [-2.38, -0.77, 0.86, 1.68]) {
      fixed.push(box(0.035, windowHeight, 0.055, side * 1.049, windowCenter, pillar, seal));
    }
  }

  const doorCenter = 1.08;
  const leafWidth = 0.45;
  const leafOffset = 0.246;
  const frameHalfWidth = leafOffset + leafWidth / 2;
  const addRails = (side: number, start: number, end: number) => {
    const span = end - start;
    const center = (start + end) / 2;
    fixed.push(box(0.012, 0.058, span, side * 1.073, 1.25, center, alloy));
    fixed.push(box(0.012, 0.038, span, side * 1.073, 2.27, center, seal));
  };
  const railEnd = 6.65 / 2;
  addRails(1, -railEnd, railEnd);
  addRails(-1, -railEnd, doorCenter - frameHalfWidth);
  addRails(-1, doorCenter + frameHalfWidth, railEnd);
  for (const leaf of [-1, 1]) {
    const center = doorCenter + leaf * leafOffset;
    fixed.push(box(0.032, 1.85, leafWidth, -1.06, 1.49, center, seal));
    fixed.push(box(0.003, 1.12, 0.38, -1.0775, 1.74, center, glass));
  }
  if (!low) {
    fixed.push(box(1.5, 0.24, 0.06, 0, 0.84, 3.36, 0x1b2026));
    fixed.push(box(1.4, 0.16, 0.06, 0, 2.36, 3.35, 0x1b242e));
  }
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
  metalness: number,
  max: number,
) => {
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.68,
    metalness,
  });
  const mesh = new THREE.InstancedMesh(geometry, material, max);
  mesh.name = name;
  mesh.count = 0;
  mesh.frustumCulled = false;
  mesh.userData["nonPickable"] = true;
  return { mesh, material };
};

export function createLifeRenderer(sim: LifeSimulation): LifeRenderer {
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

  const meshes = new Map<LifeKind, { variant: THREE.InstancedMesh; fixed: THREE.InstancedMesh }>();
  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];
  const max = 2000;
  const dummy = new THREE.Object3D();
  const lampDummy = new THREE.Object3D();
  const instanceColor = new THREE.Color();
  const low = sim.diagnostics.tier === "low";

  for (const kind of LIFE_KINDS) {
    const pair = geometryPairFor(kind, low);
    const metalness = kind === "car" || kind === "bus" || kind === "motorbike" ? 0.14 : 0.04;
    const variantLayer = createInstancedLayer(`life-${kind}`, pair.variant, metalness, max);
    const fixedLayer = createInstancedLayer(`life-${kind}-fixed`, pair.fixed, metalness, max);
    group.add(variantLayer.mesh);
    group.add(fixedLayer.mesh);
    geometries.push(pair.variant, pair.fixed);
    materials.push(variantLayer.material, fixedLayer.material);
    meshes.set(kind, { variant: variantLayer.mesh, fixed: fixedLayer.mesh });
  }

  const lampGeometry = new THREE.BoxGeometry(0.16, 0.09, 0.05);
  const lampMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const lamps = new THREE.InstancedMesh(lampGeometry, lampMaterial, max * 4);
  lamps.name = "life-headlamps";
  lamps.count = 0;
  lamps.frustumCulled = false;
  lamps.userData["nonPickable"] = true;
  group.add(lamps);
  geometries.push(lampGeometry);
  materials.push(lampMaterial);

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
    yaw: number,
    fade: number,
    lx: number,
    ly: number,
    lz: number,
    color: THREE.Color,
  ): number => {
    if (lampCount >= max * 4) return lampCount;
    lampDummy.position.set(
      ax + (s * lx + c * lz) * fade,
      ay + ly * fade,
      az + (-c * lx + s * lz) * fade,
    );
    lampDummy.rotation.set(0, yaw, 0);
    lampDummy.scale.setScalar(fade);
    lampDummy.updateMatrix();
    lamps.setMatrixAt(lampCount, lampDummy.matrix);
    lamps.setColorAt(lampCount, color);
    return lampCount + 1;
  };

  const updateMatrices = (hour: number) => {
    const night = hour < 6 || hour >= 17.5;
    const headColor = night ? nightHeadlamp : dayHeadlamp;
    const tailColor = night ? nightTaillamp : dayTaillamp;
    const limit = capFor(sim.diagnostics.tier);
    let lampCount = 0;
    let totalInstances = 0;

    for (const kind of LIFE_KINDS) {
      const pair = meshes.get(kind)!;
      const dims = LIFE_DIMENSIONS[kind];
      const palette = variantPalettes[kind];
      let count = 0;

      for (const agent of sim.agents) {
        if (!agent.active || agent.kind !== kind || agent.fade < 0.05 || count >= limit) continue;
        const yaw = Math.PI / 2 - agent.rotation;
        dummy.position.set(agent.x, agent.y, agent.z);
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.setScalar(agent.fade);
        dummy.updateMatrix();

        const idx = count++;
        pair.variant.setMatrixAt(idx, dummy.matrix);
        pair.variant.setColorAt(idx, instanceColor.setHex(palette[agent.id % palette.length]!));
        pair.fixed.setMatrixAt(idx, dummy.matrix);

        if (dims.hasLamps) {
          const c = Math.cos(agent.rotation);
          const s = Math.sin(agent.rotation);
          const offsets =
            dims.lampSideOffset > 0 ? [-dims.lampSideOffset, dims.lampSideOffset] : [0];
          for (const lx of offsets) {
            lampCount = pushLamp(
              lampCount,
              agent.x,
              agent.y,
              agent.z,
              c,
              s,
              yaw,
              agent.fade,
              lx,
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
              yaw,
              agent.fade,
              lx,
              dims.lampHeight,
              dims.lampRearOffset,
              tailColor,
            );
          }
        }
      }

      pair.variant.count = count;
      pair.fixed.count = count;
      totalInstances += count;
      if (count > 0) {
        pair.variant.instanceMatrix.needsUpdate = true;
        pair.fixed.instanceMatrix.needsUpdate = true;
        if (pair.variant.instanceColor) pair.variant.instanceColor.needsUpdate = true;
      }
    }

    renderedInstances = totalInstances;
    lamps.count = lampCount;
    if (lampCount > 0) {
      lamps.instanceMatrix.needsUpdate = true;
      if (lamps.instanceColor) lamps.instanceColor.needsUpdate = true;
    }
  };

  return {
    group,
    get renderedInstanceCount() {
      return !disposed && group.visible ? renderedInstances : 0;
    },
    update(dt, settings = {}) {
      if (disposed) return;
      lastHour = Number.isFinite(settings.hour) ? settings.hour! : 12;
      sim.update(dt, settings);
      const show = visible && settings.visible !== false;
      group.visible = show;
      if (show) {
        updateMatrices(lastHour);
        buffersDirty = false;
      } else {
        buffersDirty = true;
      }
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
      for (const pair of meshes.values()) {
        pair.variant.dispose();
        pair.fixed.dispose();
      }
      lamps.dispose();
      for (const geometry of geometries) geometry.dispose();
      for (const material of materials) material.dispose();
      group.removeFromParent();
      group.clear();
    },
  };
}
