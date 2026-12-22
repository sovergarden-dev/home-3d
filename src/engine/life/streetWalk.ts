import { Vector2 } from "three";
import { EAST_BANK_FRONT } from "@/world/enrichment/frontageAlignment";
import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { FOCAL_HOME_ID } from "@/world/homeNeighborhood";
import type { WorldData } from "@/world/schema";
import { layJunctionPaint } from "../world/focalCrossings";
import {
  pointOnFace as point,
  resolveEastRowFace,
  resolveOutwardFace,
  type FaceFrame,
} from "../world/focalDetails";
import { homeWalkAnchors, planFocalHome } from "../world/focalHome";
import { sweepStatic, type CollisionBvh } from "./collision";

export type WalkGuideStatus = "off" | "playing" | "paused" | "complete";
export type WalkStop =
  | "westShelter"
  | "westKerb"
  | "cinema"
  | "junction"
  | "house"
  | "shops"
  | "bank"
  | "eastKerb"
  | "eastShelter";

export interface WalkPoint {
  position: Vector2;
  stop?: WalkStop;
  lookAt?: Vector2;
  pitch?: number;
  dwell?: number;
}

function along(face: FaceFrame, position: Vector2) {
  return (position.x - face.midX) * face.ex + (position.y - face.midZ) * face.ez;
}

export function planStreetWalk(world: WorldData, landmarks: FocalLandmarks): WalkPoint[] {
  const [west, east] = landmarks.boulevard;
  const entrance = resolveOutwardFace(landmarks.portal.geometry, 1, 0)!;
  const shopFace = (id: string) => {
    const shop = landmarks.easternRow.get(id) ?? world.buildings.find((b) => b.localId === id)!;
    return resolveEastRowFace(shop)!;
  };
  const bank = shopFace(EAST_BANK_FRONT);
  const shop = shopFace("building-focal-north-awning");
  const pavement = shopFace(FOCAL_HOME_ID);
  const home = homeWalkAnchors(pavement, planFocalHome(world, landmarks)?.front ?? pavement);
  const crossing = layJunctionPaint([], world.roads);
  const westCorner = crossing.bank.start.clone().lerp(crossing.kiosk.end, -0.024);
  const eastCorner = crossing.kiosk.end.clone().lerp(crossing.bank.start, -0.035);
  const westStop = point(west!.face, west!.stop, 0.66);
  const eastStop = point(east!.face, east!.stop, 0.62);
  const eastKerb = point(bank, along(bank, eastStop), 1.2);
  const theatre = (s: number, out: number) => point(entrance, s, out);
  const canopy = theatre(0, 0.4);
  const display = point(shop, 0, 0.16);

  return [
    {
      position: point(west!.face, west!.stop + 3.35, 0.72),
      lookAt: point(west!.face, west!.stop, -0.36),
      dwell: 1.5,
    },
    { position: westStop, stop: "westShelter", lookAt: canopy, pitch: 0.16, dwell: 1.5 },
    { position: theatre(along(entrance, westStop), 2.52), stop: "westKerb", lookAt: canopy },
    { position: theatre(-6, 1.48), lookAt: canopy, pitch: 0.22, dwell: 1.3 },
    {
      position: theatre(0, 1.38),
      stop: "cinema",
      lookAt: theatre(1.55, 0.38),
      pitch: 0.08,
      dwell: 0.65,
    },
    { position: theatre(14, 1.4) },
    { position: theatre(18, 1.55) },
    { position: theatre(20.7, 4.1) },
    { position: theatre(23.5, 4.08) },
    { position: theatre(along(entrance, westCorner) - 2.6, 2.72) },
    { position: westCorner, stop: "junction", lookAt: eastCorner, dwell: 1.2 },
    { position: crossing.bank.end.clone().lerp(crossing.center.start, 0.5), dwell: 0.55 },
    { position: crossing.center.end.clone().lerp(crossing.kiosk.start, 0.5), dwell: 0.55 },
    { position: eastCorner, lookAt: display, dwell: 0.7 },
    { position: home.stop, stop: "house", lookAt: display },
    { position: point(shop, 0, 1.22), stop: "shops", lookAt: point(bank, 0, 0), pitch: 0.08 },
    { position: point(bank, 0, 1.22), stop: "bank" },
    { position: eastKerb, stop: "eastKerb", lookAt: eastStop, dwell: 1.4 },
    {
      position: eastStop,
      stop: "eastShelter",
      lookAt: point(east!.face, east!.stop, -0.48),
      dwell: 2.5,
    },
    { position: eastKerb, lookAt: display },
    { position: point(bank, 0, 1.22), lookAt: display, pitch: 0.08 },
    { position: point(shop, 5.4, 1.58), lookAt: point(shop, 1.05, 0.22), pitch: 0.12, dwell: 1.8 },
    { position: home.approach, lookAt: eastCorner },
    {
      position: eastCorner.clone().lerp(home.approach, 0.4),
      lookAt: home.gate,
      pitch: 0.15,
      dwell: 3.4,
    },
  ];
}

export function walkIsClear(
  points: readonly WalkPoint[],
  bvh: CollisionBvh,
  radius: number,
  eye: number,
) {
  const hit = { nx: 0, nz: 0, fraction: 1 };
  for (let i = 1; i < points.length; i++) {
    const { x, y: z } = points[i - 1]!.position;
    const next = points[i]!.position;
    if (sweepStatic(bvh, { x, z }, next.x - x, next.y - z, radius, hit, 0, eye) < 1) return false;
  }
  return points.length >= 2;
}

export class StreetWalk {
  index = 0;
  paused = false;
  private wait: number;
  private speed = 0;
  private readonly direction = new Vector2();
  readonly step = new Vector2();
  yaw: number;
  pitch: number;

  constructor(readonly points: readonly WalkPoint[]) {
    const first = points[0]!;
    const look = first.lookAt ?? points[1]!.position;
    this.yaw = Math.atan2(first.position.x - look.x, first.position.y - look.y);
    this.pitch = first.pitch ?? 0;
    this.wait = first.dwell ?? 0;
  }

  advance(x: number, z: number, dt: number) {
    this.step.set(0, 0);
    if (this.paused || dt <= 0) return true;
    const current = this.points[this.index]!;
    const next = this.points[this.index + 1];
    const distance = next
      ? this.direction.set(next.position.x - x, next.position.y - z).length()
      : 0;
    const waiting = this.wait > 0;
    const aim = waiting ? (current.lookAt ?? next?.position) : next?.position;
    if (!aim) return false;
    let targetYaw = Math.atan2(x - aim.x, z - aim.y);
    let targetPitch = waiting ? (current.pitch ?? 0) : 0;
    if (!waiting && next?.lookAt) {
      const focus = Math.atan2(x - next.lookAt.x, z - next.lookAt.y);
      const weight = Math.max(0, 1 - distance / (next.dwell ? 5 : 8));
      targetYaw += Math.atan2(Math.sin(focus - targetYaw), Math.cos(focus - targetYaw)) * weight;
      targetPitch = (next.pitch ?? 0) * weight;
    }
    const angle = Math.atan2(Math.sin(targetYaw - this.yaw), Math.cos(targetYaw - this.yaw));
    const response = 1 - Math.exp(-4 * dt);
    this.yaw += Math.min(1.35 * dt, Math.max(-1.35 * dt, angle * response));
    this.pitch += (targetPitch - this.pitch) * response;
    if (waiting) {
      this.wait = Math.max(0, this.wait - dt);
      this.speed = 0;
    } else if (distance < 0.001) {
      this.index++;
      this.wait = next?.dwell ?? 0;
    } else {
      const braking = next?.dwell ? Math.sqrt(distance * 4) : 1.65;
      this.speed = Math.min(1.65, this.speed + dt * 2.4, braking);
      const stride = Math.min(distance, this.speed * dt) * Math.max(0.12, Math.cos(angle));
      this.step.copy(this.direction).multiplyScalar(stride / distance);
    }
    return true;
  }
}
