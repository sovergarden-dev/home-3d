import * as THREE from "three";
import type { Building, SurfaceGeometry } from "@/world/schema";
import { footprintWalls } from "./houseGeometry";

type Disposable = { dispose: () => void };

export interface DetailBox {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  yaw: number;
  tiltX?: number;
  color: string;
}

export interface FaceFrame {
  midX: number;
  midZ: number;
  ex: number;
  ez: number;
  nx: number;
  nz: number;
  length: number;
  yaw: number;
}

export function resolveOutwardFace(
  geometry: SurfaceGeometry,
  targetNormalX: number,
  targetNormalZ: number,
): FaceFrame | null {
  let best: FaceFrame | null = null;
  let maxDot = 0.4;
  for (const wall of footprintWalls(geometry, false)) {
    const dot = wall.nx * targetNormalX + wall.nz * targetNormalZ;
    if (wall.length >= 1.5 && dot > maxDot) {
      best = wall;
      maxDot = dot;
    }
  }
  return best;
}

export function resolveEastRowFace(building: Building) {
  return resolveOutwardFace(building.parts?.[0]?.geometry ?? building.geometry, -1, 0);
}

export function pushFaceBox(
  list: DetailBox[],
  face: FaceFrame,
  along: number,
  yCenter: number,
  outStart: number,
  outEnd: number,
  sx: number,
  sy: number,
  color: string,
  tiltX?: number,
) {
  const outMid = (outStart + outEnd) * 0.5;
  list.push({
    x: face.midX + face.ex * along + face.nx * outMid,
    y: yCenter,
    z: face.midZ + face.ez * along + face.nz * outMid,
    sx,
    sy,
    sz: Math.abs(outEnd - outStart),
    yaw: face.yaw,
    ...(tiltX !== undefined ? { tiltX } : {}),
    color,
  });
}

export function pointOnFace(face: FaceFrame, along: number, out: number) {
  return new THREE.Vector2(
    face.midX + face.ex * along + face.nx * out,
    face.midZ + face.ez * along + face.nz * out,
  );
}

export function addWallAcUnit(details: DetailBox[], face: FaceFrame, along: number, y: number) {
  pushFaceBox(details, face, along, y, 0.01, 0.28, 0.72, 0.5, "#e2e6e9");
  pushFaceBox(details, face, along - 0.12, y, 0.27, 0.3, 0.34, 0.34, "#2d353b");
}

export function entranceTrim(face: FaceFrame, details: DetailBox[], y: number, width: number) {
  const half = width / 2;
  for (const side of [-1, 1]) {
    const edge = side * (half - 0.035);
    pushFaceBox(details, face, edge, y + 1.28, 0.01, 0.25, 0.07, 2.56, "#777368");
    pushFaceBox(details, face, edge, y + 1.28, 0.25, 0.274, 0.056, 2.56, "#ddd5bd");
    pushFaceBox(details, face, edge, y + 0.24, 0.23, 0.29, 0.082, 0.48, "#807964");
  }
  pushFaceBox(details, face, 0, y + 0.024, 0.02, 0.32, width, 0.048, "#8c8270");
  for (let i = -2; i <= 2; i++) {
    pushFaceBox(
      details,
      face,
      (width * i) / 5,
      y + 0.055,
      0.12,
      0.34,
      width / 5 - 0.007,
      0.028,
      i % 2 ? "#beb3a0" : "#c7bba7",
    );
  }
  pushFaceBox(details, face, 0, y + 0.071, 0.32, 0.336, width, 0.009, "#e4dbc8");
}

export function addShopDisplay(
  details: DetailBox[],
  face: FaceFrame,
  along: number,
  offset: number,
  width: number,
) {
  const frame = "#5d4c3c";
  const finishes = ["#b66c4e", "#779387", "#cfab75", "#e2d4af", "#8f4841"];
  const bay = width / 3;
  const front = offset + 0.15;
  pushFaceBox(details, face, along, 1.25, offset, front, width, 2.46, "#2a4149");
  pushFaceBox(details, face, along, 0.32, front, front + 0.09, width, 0.55, frame);
  for (const y of [0.61, 1.11, 1.61, 2.13]) {
    pushFaceBox(details, face, along, y, front, front + 0.12, width, 0.055, "#b6966e");
  }
  for (let i = 0; i < 3; i++) {
    const x = along + (i - 1) * bay;
    pushFaceBox(details, face, x, 2.33, front, front + 0.03, bay * 0.9, 0.19, "#dbc99b");
    for (let row = 0; row < 3; row++) {
      const height = 0.19 + ((i + row) % 3) * 0.075;
      const count = 2 + ((i + row) % 3);
      const pitch = (bay - 0.09) / count;
      for (let j = 0; j < count; j++) {
        const color = finishes[(i * 2 + row + j) % finishes.length]!;
        const centre = x + (j - (count - 1) / 2) * pitch;
        const h = height * (1 - ((j + row) % 3) * 0.11);
        const depth = front + 0.085 + 0.01 * (j % 3);
        const base = 0.64 + row * 0.5;
        pushFaceBox(details, face, centre, base + h / 2, front, depth, pitch * 0.9, h, color);
        pushFaceBox(
          details,
          face,
          centre,
          base + h * 0.65,
          depth,
          depth + 0.006,
          pitch * 0.61,
          h * 0.23,
          "#e7d8bc",
        );
      }
    }
  }
  for (let i = 0; i <= 3; i++) {
    pushFaceBox(
      details,
      face,
      along + (i - 1.5) * bay,
      1.25,
      front + 0.05,
      front + 0.14,
      0.055,
      2.46,
      frame,
    );
  }
}

export function addWindowBox(
  details: DetailBox[],
  foliage: DetailBox[],
  face: FaceFrame,
  along: number,
  base: number,
  offset: number,
  span: number,
) {
  pushFaceBox(
    details,
    face,
    along,
    base + 0.13,
    offset - 0.16,
    offset + 0.16,
    span,
    0.26,
    "#974f36",
  );
  pushFaceBox(
    details,
    face,
    along,
    base + 0.24,
    offset - 0.18,
    offset + 0.18,
    span + 0.06,
    0.07,
    "#c38358",
  );
  const count = Math.ceil(span / 0.33);
  const pitch = span / count;
  const colors = ["#3e6339", "#608336", "#457348", "#89a44a"];
  for (let i = 0; i < count; i++) {
    const x = along + (i - (count - 1) / 2) * pitch;
    const rise = 0.28 + 0.16 * Math.sin(i * 4.2 + base);
    pushFaceBox(
      foliage,
      face,
      x,
      base + 0.27 + rise * 0.25,
      offset - 0.22,
      offset + 0.26,
      pitch * 1.75,
      rise + 0.15,
      colors[i % colors.length]!,
    );
    if (i % 3 === 0) {
      pushFaceBox(
        foliage,
        face,
        x,
        base + 0.18,
        offset + 0.1,
        offset + 0.36,
        0.24,
        0.46,
        "#527538",
      );
      pushFaceBox(
        foliage,
        face,
        x + 0.07,
        base + 0.36,
        offset + 0.24,
        offset + 0.38,
        0.18,
        0.15,
        "#d95a68",
      );
    }
  }
}

export function createSignCanvasTexture(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  disposables: Disposable[],
): THREE.CanvasTexture | null {
  if (
    typeof document === "undefined" ||
    (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))
  ) {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  draw(ctx, width, height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  disposables.push(texture);
  return texture;
}
