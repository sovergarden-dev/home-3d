import { SIDEWALK_RISE_METRES } from "@/engine/world/streetStyling";
import { LIFE_DIMENSIONS, type LifeKind } from "./dimensions";
import { isWalkerKind, type RoutingNetwork } from "./routing";

export type RoutingConnector = RoutingNetwork["connectors"][number];

const ptSegDistSq = (
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const abx = bx - ax;
  const abz = bz - az;
  const abLenSq = abx * abx + abz * abz;
  if (abLenSq <= 1e-10) {
    const dx = px - ax;
    const dz = pz - az;
    return dx * dx + dz * dz;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / abLenSq));
  const dx = px - (ax + t * abx);
  const dz = pz - (az + t * abz);
  return dx * dx + dz * dz;
};

const segSegDistSq = (
  ax0: number,
  az0: number,
  ax1: number,
  az1: number,
  bx0: number,
  bz0: number,
  bx1: number,
  bz1: number,
): number => {
  const dax = ax1 - ax0;
  const daz = az1 - az0;
  const dbx = bx1 - bx0;
  const dbz = bz1 - bz0;
  const c1 = dax * (bz0 - az0) - daz * (bx0 - ax0);
  const c2 = dax * (bz1 - az0) - daz * (bx1 - ax0);
  const c3 = dbx * (az0 - bz0) - dbz * (ax0 - bx0);
  const c4 = dbx * (az1 - bz0) - dbz * (ax1 - bx0);
  if (((c1 > 0 && c2 < 0) || (c1 < 0 && c2 > 0)) && ((c3 > 0 && c4 < 0) || (c3 < 0 && c4 > 0))) {
    return 0;
  }
  if (
    Math.abs(c1) <= 1e-7 &&
    Math.abs(c2) <= 1e-7 &&
    Math.max(ax0, ax1) >= Math.min(bx0, bx1) - 1e-7 &&
    Math.max(bx0, bx1) >= Math.min(ax0, ax1) - 1e-7 &&
    Math.max(az0, az1) >= Math.min(bz0, bz1) - 1e-7 &&
    Math.max(bz0, bz1) >= Math.min(az0, az1) - 1e-7
  ) {
    return 0;
  }
  return Math.min(
    ptSegDistSq(ax0, az0, bx0, bz0, bx1, bz1),
    ptSegDistSq(ax1, az1, bx0, bz0, bx1, bz1),
    ptSegDistSq(bx0, bz0, ax0, az0, ax1, az1),
    ptSegDistSq(bx1, bz1, ax0, az0, ax1, az1),
  );
};

export const connectorsConflict = (
  cA: RoutingConnector,
  kindA: LifeKind,
  cB: RoutingConnector,
  kindB: LifeKind,
  startPos = 0,
  maxSegA = 4,
): boolean => {
  const startJ = Math.min(4, Math.max(0, Math.floor(startPos)));
  if (startJ >= 4) return false;
  const firstT = Math.max(0, startPos - startJ);
  const dimsA = LIFE_DIMENSIONS[kindA];
  const dimsB = LIFE_DIMENSIONS[kindB];
  const extraA = isWalkerKind(kindA) ? SIDEWALK_RISE_METRES : 0;
  const extraB = isWalkerKind(kindB) ? SIDEWALK_RISE_METRES : 0;
  if (
    cA.maxY + extraA + dimsA.height <= cB.minY + 0.05 ||
    cB.maxY + extraB + dimsB.height <= cA.minY + 0.05
  ) {
    return false;
  }
  const pad = dimsA.collisionRadius + dimsB.collisionRadius + 0.2;
  if (
    cA.maxX + pad < cB.minX ||
    cB.maxX + pad < cA.minX ||
    cA.maxZ + pad < cB.minZ ||
    cB.maxZ + pad < cA.minZ
  ) {
    return false;
  }
  const latThreshSq = (dimsA.halfWidth + dimsB.halfWidth + 0.25) ** 2;
  const crossThreshSq = pad * pad;
  for (let i = 0; i < maxSegA; i++) {
    const t0 = i / 4;
    const t1 = (i + 1) / 4;
    const ay0 = cA.y0 + (cA.y1 - cA.y0) * t0;
    const ay1 = cA.y0 + (cA.y1 - cA.y0) * t1;
    const aSegMinY = Math.min(ay0, ay1);
    const aSegMaxY = Math.max(ay0, ay1) + extraA + dimsA.height;
    const ax0 = cA.pts[i * 2]!;
    const az0 = cA.pts[i * 2 + 1]!;
    const ax1 = cA.pts[(i + 1) * 2]!;
    const az1 = cA.pts[(i + 1) * 2 + 1]!;
    const axMin = (ax0 < ax1 ? ax0 : ax1) - pad;
    const axMax = (ax0 > ax1 ? ax0 : ax1) + pad;
    const azMin = (az0 < az1 ? az0 : az1) - pad;
    const azMax = (az0 > az1 ? az0 : az1) + pad;
    const atx = cA.tans[i * 2]!;
    const atz = cA.tans[i * 2 + 1]!;
    for (let j = startJ; j < 4; j++) {
      const u0 = (j + (j === startJ ? firstT : 0)) / 4;
      const u1 = (j + 1) / 4;
      const by0 = cB.y0 + (cB.y1 - cB.y0) * u0;
      const by1 = cB.y0 + (cB.y1 - cB.y0) * u1;
      const bSegMinY = Math.min(by0, by1);
      const bSegMaxY = Math.max(by0, by1) + extraB + dimsB.height;
      if (aSegMaxY <= bSegMinY + 0.05 || bSegMaxY <= aSegMinY + 0.05) continue;
      let bx0 = cB.pts[j * 2]!;
      let bz0 = cB.pts[j * 2 + 1]!;
      const bx1 = cB.pts[(j + 1) * 2]!;
      const bz1 = cB.pts[(j + 1) * 2 + 1]!;
      if (j === startJ && firstT > 0) {
        bx0 += (bx1 - bx0) * firstT;
        bz0 += (bz1 - bz0) * firstT;
      }
      if (
        (bx0 > bx1 ? bx0 : bx1) < axMin ||
        (bx0 < bx1 ? bx0 : bx1) > axMax ||
        (bz0 > bz1 ? bz0 : bz1) < azMin ||
        (bz0 < bz1 ? bz0 : bz1) > azMax
      ) {
        continue;
      }
      const dSq = segSegDistSq(ax0, az0, ax1, az1, bx0, bz0, bx1, bz1);
      if (dSq >= crossThreshSq) continue;
      const dot = Math.abs(atx * cB.tans[j * 2]! + atz * cB.tans[j * 2 + 1]!);
      if (dot > 0.92) {
        if (dSq < latThreshSq) return true;
      } else {
        return true;
      }
    }
  }
  return false;
};
