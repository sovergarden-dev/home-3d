import { polygonsOf, ringWithoutClosure, signedRingArea, surfaceCentroid } from "@/world/geometry";
import { hash01 } from "@/world/enrichment/planSurroundings";
import type { PolygonGeometry, Position2, RoofType, SurfaceGeometry } from "@/world/schema";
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

  if (!hasHoles && outer.length === 4 && spanU >= 2.2 && spanV >= 2.0) {
    // Low-profile crowned ridge strictly within +0.08 m .. +0.175 m (<= 0.18 m allowance, clear of wall cap & fascia).
    const eaveY = roofBaseY + 0.08;
    const ridgeY = roofBaseY + 0.175;
    const centerA: Position2 = [(minU + 0.12) * ex + midV * px, (minU + 0.12) * ez + midV * pz];
    const centerB: Position2 = [(maxU - 0.12) * ex + midV * px, (maxU - 0.12) * ez + midV * pz];
    const splitSide = (sign: 1 | -1) => {
      const sidePts = outer.filter(([x, z]) => (x * px + z * pz - midV) * sign >= -0.05);
      if (sidePts.length < 2) return;
      sidePts.sort((a, b) => a[0] * ex + a[1] * ez - (b[0] * ex + b[1] * ez));
      const p0 = sidePts[0]!;
      const p1 = sidePts[sidePts.length - 1]!;
      const slopePoly: PolygonGeometry = {
        type: "Polygon",
        coordinates: [[p0, p1, centerB, centerA, p0]],
      };
      surface.addMetricRoofPolygon(
        slopePoly,
        (x, z) => {
          const dist = Math.min(1, Math.abs(x * px + z * pz - midV) / halfV);
          return ridgeY - dist * (ridgeY - eaveY);
        },
        ex,
        ez,
        tileW,
        tileH,
        color,
      );
    };
    splitSide(1);
    splitSide(-1);
    // Thin metallic / terracotta ridge flashing cap along the crown (top at +0.179 m <= 0.18 m).
    if (target.detailed !== false) {
      const cx = (centerA[0] + centerB[0]) * 0.5;
      const cz = (centerA[1] + centerB[1]) * 0.5;
      builders.trim.addWorldBox(
        cx,
        roofBaseY + 0.15,
        cz,
        ex,
        ez,
        Math.max(0.4, spanU - 0.24),
        0.18,
        0.029,
        { front: "paint", back: "paint", left: "paint", right: "paint", top: "paint" },
        useClay ? "#8b422f" : "#cfd4d8",
        true,
      );
    }
  } else {
    surface.addMetricRoofPolygon(polygon, () => roofBaseY + 0.08, ex, ez, tileW, tileH, color);
    const area = polygonArea2d(polygon);
    if (
      target.detailed !== false &&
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
  }

  // Crisp exterior gutter / fascia lip on near/midground roofs (sub-pixel 11 cm lip skipped beyond 60 m).
  if (!target.distant) {
    addPerimeterParapet(
      builders.trim,
      polygon,
      roofBaseY - 0.04,
      0.112,
      0.1,
      useClay ? "#8e4a38" : "#677076",
      useClay ? "#a65842" : "#899399",
      false,
      false,
      true,
    );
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
