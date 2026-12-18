import {
  pointInPolygon,
  polygonsOf,
  ringWithoutClosure,
  signedRingArea,
  surfaceCentroid,
} from "@/world/geometry";
import { hash01 } from "@/world/enrichment/planSurroundings";
import type {
  BuildingPart,
  PolygonGeometry,
  Position2,
  RoofType,
  SurfaceGeometry,
} from "@/world/schema";
import type { FaceFrame } from "./focalDetails";
import {
  footprintPrincipalAxis,
  HouseGeometry,
  rotatedRectFitsPolygon,
  wallFrame,
} from "./houseGeometry";
import { atlasUv } from "./houseMaterials";

export interface RoofBuildTarget {
  id: string;
  footprint: SurfaceGeometry;
  baseElevation: number;
  wallHeight: number;
  roofType: RoofType;
  wallColor: string;
  levels: number;
  allowTum?: boolean;
  detailed?: boolean;
  distant?: boolean;
  farHorizon?: boolean;
  roofBays?: number;
}

export interface RoofBuilders {
  corrugated: HouseGeometry;
  terrace: HouseGeometry;
  clay: HouseGeometry;
  trim: HouseGeometry;
}

const CORRUGATED_PALETTE = [
  "#98a3aa",
  "#5a7d6d",
  "#647b8c",
  "#9b5c4a",
  "#aba79d",
  "#5c7978",
  "#7b848a",
] as const;

const CLAY_PALETTE = ["#a8553b", "#964a35", "#b26042", "#884938"] as const;

const TERRACE_PALETTE = ["#c8bfb0", "#bbb7ad", "#bf9f8c", "#b1b4b0", "#c3baa6"] as const;

function pickPalette<T>(list: readonly T[], seed: string): T {
  return list[Math.floor(hash01(seed) * list.length) % list.length]!;
}

function polygonArea2d(polygon: PolygonGeometry): number {
  const outer = ringWithoutClosure(polygon.coordinates[0] ?? []);
  if (outer.length < 3) return 0;
  let area = Math.abs(signedRingArea(outer));
  for (let i = 1; i < polygon.coordinates.length; i += 1) {
    area -= Math.abs(signedRingArea(ringWithoutClosure(polygon.coordinates[i] ?? [])));
  }
  return Math.max(0, area);
}

function addPerimeterParapet(
  trim: HouseGeometry,
  polygon: PolygonGeometry,
  roofBaseY: number,
  height: number,
  thickness: number,
  wallColor: string,
  copingColor: string,
  includeHoles: boolean,
  withCoping = true,
  frontOnly = false,
) {
  const rings = includeHoles ? polygon.coordinates : polygon.coordinates.slice(0, 1);
  for (let ringIdx = 0; ringIdx < rings.length; ringIdx += 1) {
    const raw = ringWithoutClosure(rings[ringIdx] ?? []);
    if (raw.length < 3) continue;
    const isHole = ringIdx > 0;
    const ccwSign = signedRingArea(raw) >= 0 ? 1 : -1;
    const wallH = isHole ? Math.min(height, 0.42) : height;
    const copingH = withCoping && !frontOnly ? Math.min(0.045, wallH * 0.35) : 0;
    const bodyH = Math.max(0.04, wallH - copingH);

    for (let i = 0; i < raw.length; i += 1) {
      const w = wallFrame(raw[i]!, raw[(i + 1) % raw.length]!, ccwSign, isHole);
      if (!w || w.length < 0.45) continue;
      if (frontOnly) {
        trim.addWallPanel(w, w.length * 0.5, roofBaseY, w.length, bodyH, 0.004, "paint", wallColor);
        continue;
      }
      // Trim alternating edges at corners so adjacent parapets abut cleanly without coplanar corner Z-fighting.
      const endTrim = i % 2 === 1 && w.length > thickness * 2.5 ? thickness : 0;
      const segLen = Math.max(0.25, w.length - endTrim * 2);
      trim.addWallBox(
        w,
        w.length * 0.5,
        roofBaseY,
        segLen,
        bodyH,
        -thickness,
        0,
        { front: "paint", back: "paint", top: "paint" },
        wallColor,
        { top: withCoping, bottom: true, left: true, right: true },
      );
      if (withCoping) {
        trim.addWallBox(
          w,
          w.length * 0.5,
          roofBaseY + bodyH,
          segLen,
          copingH,
          -thickness - 0.015,
          0.01,
          { front: "paint", back: "paint", top: "paint" },
          copingColor,
          { bottom: true, left: true, right: true },
        );
      }
    }
  }
}

function isConvexRing(ring: readonly Position2[]): boolean {
  if (ring.length < 3) return false;
  let sign = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const c = ring[(i + 2) % ring.length]!;
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cross) <= 1e-7) continue;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  return sign !== 0;
}

function clipConvexRingByHalfPlane(
  ring: readonly Position2[],
  px: number,
  pz: number,
  midV: number,
  sign: 1 | -1,
): Position2[] {
  const out: Position2[] = [];
  const pushUnique = (pt: Position2) => {
    const prev = out[out.length - 1];
    if (prev && Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) <= 1e-5) return;
    out.push(pt);
  };
  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const dA = (a[0] * px + a[1] * pz - midV) * sign;
    const dB = (b[0] * px + b[1] * pz - midV) * sign;
    const inA = dA >= -1e-9;
    const inB = dB >= -1e-9;
    if (inA && inB) {
      pushUnique(b);
    } else if (inA && !inB) {
      const denom = dA - dB;
      const t = denom > 1e-12 ? Math.max(0, Math.min(1, dA / denom)) : 0;
      pushUnique([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    } else if (!inA && inB) {
      const denom = dA - dB;
      const t = denom < -1e-12 ? Math.max(0, Math.min(1, dA / denom)) : 0;
      pushUnique([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      pushUnique(b);
    }
  }
  if (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-5) out.pop();
  }
  return out;
}

function ringUIntervalAtV(
  ring: readonly Position2[],
  ex: number,
  ez: number,
  px: number,
  pz: number,
  targetV: number,
): readonly [number, number] | null {
  let minU = Infinity;
  let maxU = -Infinity;
  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const vA = a[0] * px + a[1] * pz - targetV;
    const vB = b[0] * px + b[1] * pz - targetV;
    if (Math.abs(vA) <= 1e-9) {
      const u = a[0] * ex + a[1] * ez;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
    }
    if ((vA > 0 && vB < 0) || (vA < 0 && vB > 0)) {
      const t = vA / (vA - vB);
      const ix = a[0] + (b[0] - a[0]) * t;
      const iz = a[1] + (b[1] - a[1]) * t;
      const u = ix * ex + iz * ez;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
    }
  }
  return minU <= maxU ? [minU, maxU] : null;
}

function addPitchedPerimeterClosure(
  trim: HouseGeometry,
  rings: readonly Position2[][],
  px: number,
  pz: number,
  midV: number,
  roofBaseY: number,
  eaveY: number,
  slopeY: (x: number, z: number) => number,
  color: string,
  distant: boolean,
) {
  // Start right at roofBaseY (above extruded wall top) with 0 mm outward offset so every closure vertex stays strictly within footprint.
  const yBottom = roofBaseY;
  for (const ring of rings) {
    if (ring.length < 3) continue;
    const ccwSign = signedRingArea(ring) >= 0 ? 1 : -1;
    const n = ring.length;
    for (let i = 0; i < n; i += 1) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      const onRidgeA = Math.abs(a[0] * px + a[1] * pz - midV) <= 1e-4;
      const onRidgeB = Math.abs(b[0] * px + b[1] * pz - midV) <= 1e-4;
      if (onRidgeA && onRidgeB) continue;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < 1e-4) continue;
      const yA = slopeY(a[0], a[1]);
      const yB = slopeY(b[0], b[1]);
      // Skip sub-pixel flat eave fascia beyond 60 m while still closing raised gable slopes.
      if (distant && Math.max(yA, yB) <= eaveY + 0.005) continue;
      const nx = (dz / len) * ccwSign;
      const nz = -(dx / len) * ccwSign;
      trim.addQuad(
        [a[0], yBottom, a[1]],
        [b[0], yBottom, b[1]],
        [b[0], yB, b[1]],
        [a[0], yA, a[1]],
        atlasUv("paint"),
        nx,
        0,
        nz,
        color,
      );
    }
  }
}

function addRidgeFlashing(
  trim: HouseGeometry,
  polygon: PolygonGeometry,
  px: number,
  pz: number,
  ridge: number,
  top: number,
  color: string,
) {
  const ring = ringWithoutClosure(polygon.coordinates[0]!);
  const ex = pz;
  const ez = -px;
  const halfWidth = 0.09;
  const lo = ringUIntervalAtV(ring, ex, ez, px, pz, ridge - halfWidth - 0.01);
  const hi = ringUIntervalAtV(ring, ex, ez, px, pz, ridge + halfWidth + 0.01);
  if (!lo || !hi) return;
  const start = Math.max(lo[0], hi[0]) + 0.06;
  const end = Math.min(lo[1], hi[1]) - 0.06;
  const length = end - start;
  const middle = (start + end) * 0.5;
  const cx = middle * ex + ridge * px;
  const cz = middle * ez + ridge * pz;
  if (length < 0.4 || !rotatedRectFitsPolygon(polygon, cx, cz, ex, ez, length / 2, halfWidth))
    return;
  trim.addWorldBox(
    cx,
    top - 0.029,
    cz,
    ex,
    ez,
    length,
    halfWidth * 2,
    0.029,
    { top: "paint" },
    color,
    true,
  );
}

function addPitchedBay(
  ring: Position2[],
  px: number,
  pz: number,
  base: number,
  rise: number,
  tint: string,
  builders: RoofBuilders,
) {
  const offsets = ring.map(([x, z]) => x * px + z * pz);
  const low = Math.min(...offsets);
  const high = Math.max(...offsets);
  const ridge = (low + high) / 2;
  const slope = (x: number, z: number) => {
    const distance = Math.abs(x * px + z * pz - ridge);
    return base + rise - (rise - 0.04) * ((2 * distance) / (high - low));
  };
  const halves = [
    clipConvexRingByHalfPlane(ring, px, pz, ridge, 1),
    clipConvexRingByHalfPlane(ring, px, pz, ridge, -1),
  ];
  for (const half of halves) {
    if (half.length < 3) continue;
    const panel: PolygonGeometry = { type: "Polygon", coordinates: [[...half, half[0]!]] };
    builders.corrugated.addMetricRoofPolygon(panel, slope, pz, -px, 2.4, 2.4, tint);
  }
  addPitchedPerimeterClosure(builders.trim, halves, px, pz, ridge, base, base, slope, tint, false);
  const panel: PolygonGeometry = { type: "Polygon", coordinates: [[...ring, ring[0]!]] };
  addRidgeFlashing(builders.trim, panel, px, pz, ridge, base + rise, "#cfd4d8");
}

export function addFocalRoof(
  block: BuildingPart,
  builders: RoofBuilders,
  terrace?: { face: FaceFrame; depth: number },
) {
  const { geometry, wallHeight, roofHeight, roofColor } = block;
  const eave = (block.baseElevation ?? 0) + wallHeight;
  const { ex, ez } = footprintPrincipalAxis(geometry);
  for (const polygon of polygonsOf(geometry)) {
    let ring = ringWithoutClosure(polygon.coordinates[0]!);
    if (terrace) {
      const { midX, midZ, nx, nz } = terrace.face;
      const back = midX * nx + midZ * nz - terrace.depth;
      ring = clipConvexRingByHalfPlane(ring, nx, nz, back, -1);
    }
    addPitchedBay(ring, -ez, ex, eave, roofHeight!, roofColor ?? "#9aa3a8", builders);
  }
}

function addCorrugatedOrClayRoof(
  target: RoofBuildTarget,
  polygon: PolygonGeometry,
  ex: number,
  ez: number,
  roofBaseY: number,
  builders: RoofBuilders,
) {
  const outer = ringWithoutClosure(polygon.coordinates[0] ?? []);
  const hasHoles = polygon.coordinates.length > 1;
  const useClay =
    !hasHoles && outer.length <= 6 && target.levels <= 2 && hash01(`${target.id}|clay`) < 0.22;
  const surface = useClay ? builders.clay : builders.corrugated;
  const color = useClay
    ? pickPalette(CLAY_PALETTE, `${target.id}|clay-col`)
    : pickPalette(CORRUGATED_PALETTE, `${target.id}|corr-col`);
  const fasciaColor = useClay ? "#8e4a38" : "#677076";
  const tileW = useClay ? 1.8 : 2.4;
  const tileH = useClay ? 1.8 : 2.4;

  // All corrugated/clay geometry stays strictly within renderedRoofAllowance = 0.18 m.
  const px = -ez;
  const pz = ex;
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [x, z] of outer) {
    const u = x * ex + z * ez;
    const v = x * px + z * pz;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const spanU = maxU - minU;
  const spanV = maxV - minV;
  const midV = (minV + maxV) * 0.5;
  const halfV = Math.max(spanV * 0.5, 0.5);

  let pitchedEmitted = false;
  const bays = target.roofBays ?? 1;
  if (
    bays === 1 &&
    !hasHoles &&
    outer.length === 4 &&
    spanU >= 2.2 &&
    spanV >= 2.0 &&
    isConvexRing(outer)
  ) {
    // Clip both roof planes directly to the convex footprint polygon so coverage is 100% with zero overhang.
    const posRing = clipConvexRingByHalfPlane(outer, px, pz, midV, 1);
    const negRing = clipConvexRingByHalfPlane(outer, px, pz, midV, -1);
    const outerArea = Math.abs(signedRingArea(outer));
    const posArea = posRing.length >= 3 ? Math.abs(signedRingArea(posRing)) : 0;
    const negArea = negRing.length >= 3 ? Math.abs(signedRingArea(negRing)) : 0;
    const ringsContained =
      posArea > 0.05 &&
      negArea > 0.05 &&
      Math.abs(posArea + negArea - outerArea) <= 1e-3 &&
      posRing.every((pt) => pointInPolygon(pt, polygon, 1e-4)) &&
      negRing.every((pt) => pointInPolygon(pt, polygon, 1e-4));

    if (ringsContained) {
      const eaveY = roofBaseY + 0.08;
      const ridgeY = roofBaseY + 0.175;
      const slopeY = (x: number, z: number) => {
        const dist = Math.min(1, Math.abs(x * px + z * pz - midV) / halfV);
        return ridgeY - dist * (ridgeY - eaveY);
      };
      for (const ring of [posRing, negRing]) {
        const slopePoly: PolygonGeometry = {
          type: "Polygon",
          coordinates: [[...ring, ring[0]!]],
        };
        surface.addMetricRoofPolygon(slopePoly, slopeY, ex, ez, tileW, tileH, color);
      }
      // Close perimeter eaves and gable slopes directly up to the clipped roof boundary height.
      addPitchedPerimeterClosure(
        builders.trim,
        [posRing, negRing],
        px,
        pz,
        midV,
        roofBaseY,
        eaveY,
        slopeY,
        fasciaColor,
        Boolean(target.distant),
      );
      if (target.detailed !== false) {
        addRidgeFlashing(
          builders.trim,
          polygon,
          px,
          pz,
          midV,
          roofBaseY + 0.179,
          useClay ? "#8b422f" : "#cfd4d8",
        );
      }
      pitchedEmitted = true;
    }
  }
  if (!pitchedEmitted) {
    const deckHeight = () => roofBaseY + 0.08;
    if (bays > 1 && !hasHoles) {
      const pitch = spanU / bays;
      for (let i = 0; i < bays; i++) {
        const left = clipConvexRingByHalfPlane(outer, ex, ez, minU + pitch * i, 1);
        const band = clipConvexRingByHalfPlane(left, ex, ez, minU + pitch * (i + 1), -1);
        const tint = CORRUGATED_PALETTE[(i * 3) % CORRUGATED_PALETTE.length]!;
        addPitchedBay(band, ex, ez, roofBaseY, 0.135 + (i % 3) * 0.02, tint, builders);
        if (i % 3 === 0) {
          const bay: PolygonGeometry = { type: "Polygon", coordinates: [[...band, band[0]!]] };
          const [cx, cz] = surfaceCentroid(bay);
          if (rotatedRectFitsPolygon(bay, cx, cz, ex, ez, 0.62, 1.1)) {
            builders.trim.addWorldBox(
              cx,
              roofBaseY + 0.09,
              cz,
              ex,
              ez,
              1.2,
              2.1,
              0.086,
              { top: "glass" },
              "#d5e3e8",
              true,
            );
          }
        }
      }
    } else {
      surface.addMetricRoofPolygon(polygon, deckHeight, ex, ez, tileW, tileH, color);
    }
    const area = polygonArea2d(polygon);
    if (
      target.detailed !== false &&
      bays === 1 &&
      !useClay &&
      area > 48 &&
      hash01(`${target.id}|skylight`) < 0.55
    ) {
      const [cx, cz] = surfaceCentroid(polygon);
      if (rotatedRectFitsPolygon(polygon, cx, cz, ex, ez, 1.15, 0.75)) {
        builders.trim.addWorldBox(
          cx,
          roofBaseY + 0.08,
          cz,
          ex,
          ez,
          1.9,
          1.1,
          0.09,
          { front: "paint", back: "paint", left: "paint", right: "paint", top: "glass" },
          "#d8e4ea",
          true,
        );
      }
    }
    // Crisp exterior gutter / fascia lip on near/midground flat roofs (sub-pixel 11 cm lip skipped beyond 60 m).
    if (!target.distant) {
      addPerimeterParapet(
        builders.trim,
        polygon,
        roofBaseY - 0.04,
        0.112,
        0.1,
        fasciaColor,
        useClay ? "#a65842" : "#899399",
        false,
        false,
        true,
      );
    }
  }
}

function addTerraceRooftopFixtures(
  target: RoofBuildTarget,
  polygon: PolygonGeometry,
  ex: number,
  ez: number,
  deckY: number,
  builders: RoofBuilders,
) {
  const px = -ez;
  const pz = ex;
  const [cx, cz] = surfaceCentroid(polygon);
  const placedBoxes: Array<{ u: number; v: number; halfW: number; halfD: number }> = [];

  const overlapsPlaced = (u: number, v: number, hw: number, hd: number) =>
    placedBoxes.some(
      (b) => Math.abs(u - b.u) < hw + b.halfW + 0.12 && Math.abs(v - b.v) < hd + b.halfD + 0.12,
    );

  const worldAt = (u: number, v: number): Position2 => [cx + ex * u + px * v, cz + ez * u + pz * v];

  // 1. Rotated Saigon tum stairwell penthouse aligned to building principal axis (top <= +2.22 m <= 2.26 m).
  const allowTum = target.allowTum !== false;
  const tumCandidates: ReadonlyArray<readonly [number, number]> = [
    [-0.9, 0],
    [0.9, 0],
    [0, 0],
  ];
  if (allowTum) {
    const tumW = 1.95;
    const tumD = 1.85;
    const tumH = 1.9;
    const canopyW = tumW + 0.3;
    const canopyD = tumD + 0.3;
    for (const [tu, tv] of tumCandidates) {
      const [tcx, tcz] = worldAt(tu, tv);
      if (
        !rotatedRectFitsPolygon(
          polygon,
          tcx,
          tcz,
          ex,
          ez,
          canopyW * 0.5 + 0.18,
          canopyD * 0.5 + 0.18,
        )
      ) {
        continue;
      }
      builders.trim.addWorldBox(
        tcx,
        deckY,
        tcz,
        ex,
        ez,
        tumW,
        tumD,
        tumH,
        {
          front: "doors",
          back: "paint",
          left: "louvers",
          right: "paint",
          top: "paint",
        },
        target.wallColor,
        true,
      );
      const canopyColor = pickPalette(CORRUGATED_PALETTE, `${target.id}|tum-roof`);
      const cPt = (du: number, dv: number): Position2 => worldAt(tu + du, tv + dv);
      const canopyPoly: PolygonGeometry = {
        type: "Polygon",
        coordinates: [
          [
            cPt(-canopyW * 0.5, -canopyD * 0.5),
            cPt(canopyW * 0.5, -canopyD * 0.5),
            cPt(canopyW * 0.5, canopyD * 0.5),
            cPt(-canopyW * 0.5, canopyD * 0.5),
            cPt(-canopyW * 0.5, -canopyD * 0.5),
          ],
        ],
      };
      builders.corrugated.addMetricRoofPolygon(
        canopyPoly,
        (x, z) => {
          const localV = (x - tcx) * px + (z - tcz) * pz;
          const slope = Math.max(0, Math.min(1, (localV + canopyD * 0.5) / canopyD));
          return deckY + tumH + 0.16 - slope * 0.12;
        },
        ex,
        ez,
        2.2,
        2.2,
        canopyColor,
      );
      placedBoxes.push({ u: tu, v: tv, halfW: canopyW * 0.5, halfD: canopyD * 0.5 });
      break;
    }
  }

  // 2. Stainless steel water tank (bồn nước inox) on steel stand (top <= +1.64 m <= 2.26 m).
  const tankOffsets: ReadonlyArray<readonly [number, number]> = [
    [1.15, 0],
    [-1.15, 0],
    [1.95, 0],
    [-1.95, 0],
    [2.6, 0],
    [-2.6, 0],
    [0, 1.8],
    [0, -1.8],
    [1.65, 1.15],
    [-1.65, -1.15],
    [0, 0],
  ];
  const detailed = target.detailed !== false;
  const distant = Boolean(target.distant);
  const tankSegments = detailed ? 8 : 5;
  if (hash01(`${target.id}|tank`) < 0.88) {
    const horizontalTank = hash01(`${target.id}|tank-horiz`) < 0.48;
    const hw = horizontalTank ? 0.68 : 0.48;
    const hd = 0.48;
    for (const [tu, tv] of tankOffsets) {
      if (overlapsPlaced(tu, tv, hw, hd)) continue;
      const [tx, tz] = worldAt(tu, tv);
      if (!rotatedRectFitsPolygon(polygon, tx, tz, ex, ez, hw + 0.22, hd + 0.22)) continue;
      if (distant) {
        // Compact 10-tri inox tank prism preserves bright silver rooftop silhouettes beyond 60 m.
        builders.trim.addWorldBox(
          tx,
          deckY + 0.06,
          tz,
          ex,
          ez,
          horizontalTank ? 1.15 : 0.78,
          0.74,
          horizontalTank ? 0.74 : 1.1,
          { front: "tank", back: "tank", left: "tank", right: "tank", top: "paint" },
          "#eef3f6",
          true,
        );
      } else {
        if (detailed) {
          builders.trim.addWorldBox(
            tx,
            deckY,
            tz,
            ex,
            ez,
            hw * 1.35,
            hd * 1.3,
            0.38,
            { front: "grille", back: "grille", left: "grille", right: "grille", top: "paint" },
            "#636c73",
            true,
          );
        }
        if (horizontalTank) {
          builders.trim.addHorizontalCylinder(
            tx,
            deckY + (detailed ? 0.78 : 0.48),
            tz,
            ex,
            ez,
            0.38,
            1.22,
            tankSegments,
            "tank",
            "paint",
            "#eef3f6",
          );
        } else {
          builders.trim.addCylinder(
            tx,
            deckY + (detailed ? 0.38 : 0.06),
            tz,
            0.42,
            1.16,
            tankSegments,
            "tank",
            "paint",
            "#eef3f6",
          );
        }
      }
      placedBoxes.push({ u: tu, v: tv, halfW: hw, halfD: hd });
      break;
    }
  }

  // 3. Saigon solar water heater (skip tiny sub-pixel collectors beyond 60 m).
  if (!distant && hash01(`${target.id}|solar`) < 0.68) {
    const solarOffsets: ReadonlyArray<readonly [number, number]> = [
      [2.1, 0],
      [-2.1, 0],
      [2.85, 0],
      [-2.85, 0],
      [0, -1.95],
      [0, 1.95],
      [1.45, -1.3],
      [-1.45, 1.3],
      [0.6, 0],
      [-0.6, 0],
      [0, 0],
    ];
    const hw = 0.74;
    const hd = 0.62;
    for (const [su, sv] of solarOffsets) {
      if (overlapsPlaced(su, sv, hw, hd)) continue;
      const [sx, sz] = worldAt(su, sv);
      if (!rotatedRectFitsPolygon(polygon, sx, sz, ex, ez, hw + 0.22, hd + 0.22)) continue;
      const panelW = 1.32;
      const panelD = 1.05;
      const yLow = deckY + 0.26;
      const yHigh = deckY + 0.76;
      const p00: readonly [number, number, number] = [
        sx - ex * panelW * 0.5 - px * panelD * 0.5,
        yLow,
        sz - ez * panelW * 0.5 - pz * panelD * 0.5,
      ];
      const p10: readonly [number, number, number] = [
        sx + ex * panelW * 0.5 - px * panelD * 0.5,
        yLow,
        sz + ez * panelW * 0.5 - pz * panelD * 0.5,
      ];
      const p11: readonly [number, number, number] = [
        sx + ex * panelW * 0.5 + px * panelD * 0.5,
        yHigh,
        sz + ez * panelW * 0.5 + pz * panelD * 0.5,
      ];
      const p01: readonly [number, number, number] = [
        sx - ex * panelW * 0.5 + px * panelD * 0.5,
        yHigh,
        sz - ez * panelW * 0.5 + pz * panelD * 0.5,
      ];
      const slopeLen = Math.hypot(panelD, yHigh - yLow);
      const ny = panelD / slopeLen;
      const np = -(yHigh - yLow) / slopeLen;
      builders.trim.addQuad(p00, p10, p11, p01, atlasUv("solar"), px * np, ny, pz * np, "#ffffff");
      if (detailed) {
        // Shaded backing plate, support frame legs, and horizontal insulated stainless drum on core buildings.
        builders.trim.addQuad(
          p10,
          p00,
          p01,
          p11,
          atlasUv("paint"),
          -px * np,
          -ny,
          -pz * np,
          "#3c454e",
        );
        builders.trim.addWorldBox(
          sx + px * panelD * 0.35,
          deckY,
          sz + pz * panelD * 0.35,
          ex,
          ez,
          panelW * 0.88,
          0.1,
          0.74,
          { front: "grille", back: "grille", left: "paint", right: "paint", top: "paint" },
          "#687178",
          true,
        );
        builders.trim.addHorizontalCylinder(
          sx + px * (panelD * 0.48),
          yHigh + 0.2,
          sz + pz * (panelD * 0.48),
          ex,
          ez,
          0.2,
          panelW + 0.06,
          8,
          "tank",
          "paint",
          "#edf2f5",
        );
      }
      placedBoxes.push({ u: su, v: sv, halfW: hw, halfD: hd });
      break;
    }
  }
}

export function addHouseRoof(target: RoofBuildTarget, builders: RoofBuilders) {
  const roofBaseY = target.baseElevation + target.wallHeight;
  const { ex, ez } = footprintPrincipalAxis(target.footprint);

  for (const polygon of polygonsOf(target.footprint)) {
    const outer = ringWithoutClosure(polygon.coordinates[0] ?? []);
    if (outer.length < 3) continue;

    if (target.roofType === "corrugated") {
      addCorrugatedOrClayRoof(target, polygon, ex, ez, roofBaseY, builders);
      continue;
    }

    const terraceColor = pickPalette(TERRACE_PALETTE, `${target.id}|terrace`);
    const copingColor = "#ded8cb";
    const detailed = target.detailed !== false;
    const distant = Boolean(target.distant);
    if (target.roofType === "terrace_tum") {
      const deckY = roofBaseY + 0.06;
      builders.terrace.addMetricRoofPolygon(polygon, () => deckY, ex, ez, 2.0, 2.0, terraceColor);
      addPerimeterParapet(
        builders.trim,
        polygon,
        roofBaseY,
        0.54,
        0.16,
        target.wallColor,
        copingColor,
        detailed,
        detailed,
        Boolean(target.farHorizon),
      );
      addTerraceRooftopFixtures(target, polygon, ex, ez, deckY, builders);
      continue;
    }

    // Flat terrace roof sits at exact renderedRoofAllowance (+0.16 m); skip sub-pixel 15 cm fascia beyond 60 m.
    const deckY = roofBaseY + 0.16;
    builders.terrace.addMetricRoofPolygon(polygon, () => deckY, ex, ez, 2.0, 2.0, terraceColor);
    if (!distant) {
      addPerimeterParapet(
        builders.trim,
        polygon,
        roofBaseY,
        0.156,
        0.16,
        copingColor,
        copingColor,
        false,
        false,
        true,
      );
    }
  }
}
