import type { Position2 } from "@/world/schema";

export type LifeKind =
  | "motorbike"
  | "car"
  | "bus"
  | "tricycle"
  | "bicycle"
  | "pedestrian"
  | "vendor"
  | "dog"
  | "cat"
  | "chicken";

export interface LifeDimensions {
  readonly width: number;
  readonly height: number;
  readonly length: number;
  readonly halfWidth: number;
  readonly halfLength: number;
  readonly collisionRadius: number;
  readonly povBoxHalfWidth: number;
  readonly povBoxHalfLength: number;
  readonly hasLamps: boolean;
  readonly lampFrontOffset: number;
  readonly lampRearOffset: number;
  readonly lampSideOffset: number;
  readonly lampHeight: number;
}

export const LIFE_KINDS: readonly LifeKind[] = [
  "motorbike",
  "car",
  "bus",
  "tricycle",
  "bicycle",
  "pedestrian",
  "vendor",
  "dog",
  "cat",
  "chicken",
];

export const POV_EYE_HEIGHT = {
  walk: 1.62,
  ride: 1.45,
} as const;

export const AXLES = {
  car: { offsets: [-0.766, 0.766], front: 1.36, rear: -1.36, width: 0.22 },
  bus: { offsets: [-0.939, 0.939], front: 2.05, rear: -2.05, width: 0.26 },
  motorbike: { offsets: [0], front: 0.68, rear: -0.66, width: 0.12 },
} as const;

export const LIFE_DIMENSIONS: Record<LifeKind, LifeDimensions> = {
  pedestrian: {
    width: 0.56,
    height: 1.68,
    length: 0.48,
    halfWidth: 0.28,
    halfLength: 0.24,
    collisionRadius: 0.37,
    povBoxHalfWidth: 0.3,
    povBoxHalfLength: 0.28,
    hasLamps: false,
    lampFrontOffset: 0,
    lampRearOffset: 0,
    lampSideOffset: 0,
    lampHeight: 0,
  },
  vendor: {
    width: 0.78,
    height: 1.68,
    length: 1.1,
    halfWidth: 0.39,
    halfLength: 0.55,
    collisionRadius: 0.68,
    povBoxHalfWidth: 0.42,
    povBoxHalfLength: 0.58,
    hasLamps: false,
    lampFrontOffset: 0,
    lampRearOffset: 0,
    lampSideOffset: 0,
    lampHeight: 0,
  },
  cat: {
    width: 0.22,
    height: 0.3,
    length: 0.54,
    halfWidth: 0.11,
    halfLength: 0.27,
    collisionRadius: 0.3,
    povBoxHalfWidth: 0.16,
    povBoxHalfLength: 0.3,
    hasLamps: false,
    lampFrontOffset: 0,
    lampRearOffset: 0,
    lampSideOffset: 0,
    lampHeight: 0,
  },
  dog: {
    width: 0.3,
    height: 0.52,
    length: 0.78,
    halfWidth: 0.15,
    halfLength: 0.39,
    collisionRadius: 0.42,
    povBoxHalfWidth: 0.2,
    povBoxHalfLength: 0.42,
    hasLamps: false,
    lampFrontOffset: 0,
    lampRearOffset: 0,
    lampSideOffset: 0,
    lampHeight: 0,
  },
  chicken: {
    width: 0.22,
    height: 0.34,
    length: 0.36,
    halfWidth: 0.11,
    halfLength: 0.18,
    collisionRadius: 0.22,
    povBoxHalfWidth: 0.16,
    povBoxHalfLength: 0.22,
    hasLamps: false,
    lampFrontOffset: 0,
    lampRearOffset: 0,
    lampSideOffset: 0,
    lampHeight: 0,
  },
  bicycle: {
    width: 0.62,
    height: 1.62,
    length: 1.78,
    halfWidth: 0.31,
    halfLength: 0.89,
    collisionRadius: 0.95,
    povBoxHalfWidth: 0.35,
    povBoxHalfLength: 0.92,
    hasLamps: true,
    lampFrontOffset: 0.71,
    lampRearOffset: -0.68,
    lampSideOffset: 0,
    lampHeight: 0.84,
  },
  motorbike: {
    width: 0.74,
    height: 1.56,
    length: 1.94,
    halfWidth: 0.37,
    halfLength: 0.97,
    collisionRadius: 1.04,
    povBoxHalfWidth: 0.4,
    povBoxHalfLength: 1.0,
    hasLamps: true,
    lampFrontOffset: 0.675,
    lampRearOffset: -0.725,
    lampSideOffset: 0,
    lampHeight: 0.72,
  },
  tricycle: {
    width: 1.24,
    height: 1.66,
    length: 2.86,
    halfWidth: 0.62,
    halfLength: 1.43,
    collisionRadius: 1.56,
    povBoxHalfWidth: 0.65,
    povBoxHalfLength: 1.45,
    hasLamps: true,
    lampFrontOffset: 1.225,
    lampRearOffset: -1.455,
    lampSideOffset: 0.42,
    lampHeight: 0.68,
  },
  car: {
    width: 1.78,
    height: 1.48,
    length: 4.36,
    halfWidth: 0.89,
    halfLength: 2.18,
    collisionRadius: 2.36,
    povBoxHalfWidth: 0.92,
    povBoxHalfLength: 2.22,
    hasLamps: true,
    lampFrontOffset: 2.145,
    lampRearOffset: -2.145,
    lampSideOffset: 0.66,
    lampHeight: 0.66,
  },
  bus: {
    width: 2.16,
    height: 2.74,
    length: 6.8,
    halfWidth: 1.08,
    halfLength: 3.4,
    collisionRadius: 3.57,
    povBoxHalfWidth: 1.12,
    povBoxHalfLength: 3.45,
    hasLamps: true,
    lampFrontOffset: 3.385,
    lampRearOffset: -3.385,
    lampSideOffset: 0.88,
    lampHeight: 0.78,
  },
};

export const orientedBoxesSeparated = (
  ax: number,
  az: number,
  angleA: number,
  halfLengthA: number,
  halfWidthA: number,
  bx: number,
  bz: number,
  angleB: number,
  halfLengthB: number,
  halfWidthB: number,
  minGap = 0,
): boolean => {
  const dx = bx - ax;
  const dz = bz - az;
  const ca = Math.cos(angleA);
  const sa = Math.sin(angleA);
  const cb = Math.cos(angleB);
  const sb = Math.sin(angleB);

  const u0x = ca;
  const u0z = sa;
  const u1x = -sa;
  const u1z = ca;
  const v0x = cb;
  const v0z = sb;
  const v1x = -sb;
  const v1z = cb;

  const axisClear = (nx: number, nz: number): boolean => {
    const centerDist = Math.abs(dx * nx + dz * nz);
    const radiusSum =
      halfLengthA * Math.abs(u0x * nx + u0z * nz) +
      halfWidthA * Math.abs(u1x * nx + u1z * nz) +
      halfLengthB * Math.abs(v0x * nx + v0z * nz) +
      halfWidthB * Math.abs(v1x * nx + v1z * nz);
    return centerDist - radiusSum >= minGap;
  };

  return axisClear(u0x, u0z) || axisClear(u1x, u1z) || axisClear(v0x, v0z) || axisClear(v1x, v1z);
};

export const orientedBoxBounds = (
  cx: number,
  cz: number,
  angle: number,
  halfLength: number,
  halfWidth: number,
) => {
  const absC = Math.abs(Math.cos(angle));
  const absS = Math.abs(Math.sin(angle));
  const hx = halfLength * absC + halfWidth * absS;
  const hz = halfLength * absS + halfWidth * absC;
  return { minX: cx - hx, minZ: cz - hz, maxX: cx + hx, maxZ: cz + hz };
};

const pointInRing = (x: number, z: number, ring: readonly Position2[]): boolean => {
  if (ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    if (a[1] > z !== b[1] > z && x < ((b[0] - a[0]) * (z - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
};

const segmentsIntersect = (
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
): boolean => {
  const ccw = (p1x: number, p1z: number, p2x: number, p2z: number, p3x: number, p3z: number) =>
    (p3z - p1z) * (p2x - p1x) - (p2z - p1z) * (p3x - p1x);
  const d1 = ccw(cx, cz, dx, dz, ax, az);
  const d2 = ccw(cx, cz, dx, dz, bx, bz);
  const d3 = ccw(ax, az, bx, bz, cx, cz);
  const d4 = ccw(ax, az, bx, bz, dx, dz);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  const onSeg = (px: number, pz: number, qx: number, qz: number, rx: number, rz: number) =>
    Math.min(px, qx) - 1e-9 <= rx &&
    rx <= Math.max(px, qx) + 1e-9 &&
    Math.min(pz, qz) - 1e-9 <= rz &&
    rz <= Math.max(pz, qz) + 1e-9;
  return (
    (Math.abs(d1) <= 1e-9 && onSeg(cx, cz, dx, dz, ax, az)) ||
    (Math.abs(d2) <= 1e-9 && onSeg(cx, cz, dx, dz, bx, bz)) ||
    (Math.abs(d3) <= 1e-9 && onSeg(ax, az, bx, bz, cx, cz)) ||
    (Math.abs(d4) <= 1e-9 && onSeg(ax, az, bx, bz, dx, dz))
  );
};

const orientedBoxIntersectsRing = (
  cx: number,
  cz: number,
  angle: number,
  halfLength: number,
  halfWidth: number,
  ring: readonly Position2[],
): boolean => {
  if (ring.length < 3) return false;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const fx = c * halfLength;
  const fz = s * halfLength;
  const sx = -s * halfWidth;
  const sz = c * halfWidth;

  const corners: [number, number][] = [
    [cx + fx + sx, cz + fz + sz],
    [cx + fx - sx, cz + fz - sz],
    [cx - fx - sx, cz - fz - sz],
    [cx - fx + sx, cz - fz + sz],
  ];

  if (pointInRing(cx, cz, ring)) return true;
  for (const [qx, qz] of corners) {
    if (pointInRing(qx, qz, ring)) return true;
  }

  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    const dx = p[0] - cx;
    const dz = p[1] - cz;
    const localF = dx * c + dz * s;
    const localS = -dx * s + dz * c;
    if (Math.abs(localF) <= halfLength && Math.abs(localS) <= halfWidth) return true;
  }

  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!;
    const b = ring[i]!;
    for (let e = 0; e < 4; e++) {
      const c1 = corners[e]!;
      const c2 = corners[(e + 1) % 4]!;
      if (segmentsIntersect(c1[0], c1[1], c2[0], c2[1], a[0], a[1], b[0], b[1])) return true;
    }
  }
  return false;
};

const orientedBoxStrictlyInsideRing = (
  cx: number,
  cz: number,
  angle: number,
  halfLength: number,
  halfWidth: number,
  ring: readonly Position2[],
): boolean => {
  if (ring.length < 3 || !pointInRing(cx, cz, ring)) return false;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const fx = c * halfLength;
  const fz = s * halfLength;
  const sx = -s * halfWidth;
  const sz = c * halfWidth;
  const corners: [number, number][] = [
    [cx + fx + sx, cz + fz + sz],
    [cx + fx - sx, cz + fz - sz],
    [cx - fx - sx, cz - fz - sz],
    [cx - fx + sx, cz - fz + sz],
  ];
  for (const [qx, qz] of corners) {
    if (!pointInRing(qx, qz, ring)) return false;
  }
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!;
    const b = ring[i]!;
    for (let e = 0; e < 4; e++) {
      const c1 = corners[e]!;
      const c2 = corners[(e + 1) % 4]!;
      if (segmentsIntersect(c1[0], c1[1], c2[0], c2[1], a[0], a[1], b[0], b[1])) return false;
    }
  }
  return true;
};

export const orientedBoxOverlapsPolygon = (
  cx: number,
  cz: number,
  angle: number,
  halfLength: number,
  halfWidth: number,
  rings: readonly (readonly Position2[])[],
): boolean => {
  const outer = rings[0];
  if (!outer || !orientedBoxIntersectsRing(cx, cz, angle, halfLength, halfWidth, outer)) {
    return false;
  }
  for (let h = 1; h < rings.length; h++) {
    const hole = rings[h];
    if (hole && orientedBoxStrictlyInsideRing(cx, cz, angle, halfLength, halfWidth, hole)) {
      return false;
    }
  }
  return true;
};
