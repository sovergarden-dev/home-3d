import * as THREE from "three";
import type { SurfaceGeometry } from "@/world/schema";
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
