import { renderedBuildingElementTopElevation } from "@/world/geometry";
import type { Building, BuildingPart } from "@/world/schema";
import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { footprintWalls } from "./houseGeometry";
import type { StreetTree } from "./streetTrees";
import {
  addShopDisplay,
  addWindowBox,
  pushFaceBox,
  resolveOutwardFace,
  type DetailBox,
  type FaceFrame,
} from "./focalDetails";
import type { LandmarkSign } from "./landmarkSigns";

const ivory = "#ebe7d6";
const steel = "#475457";
const jade = "#527f72";

export function terraceDepth(face: FaceFrame) {
  return Math.min(2.4, (face.length - 0.22) * 0.55);
}

function terrace(
  details: DetailBox[],
  foliage: DetailBox[],
  face: FaceFrame,
  base: number,
  shade: boolean,
) {
  const width = face.length - 0.22;
  const depth = terraceDepth(face);
  const bays = Math.ceil(width / 1.8);
  pushFaceBox(details, face, 0, base, -depth, 0.31, width, 0.17, ivory);
  for (let i = 0; i <= bays; i++) {
    const along = width * (i / bays - 0.5);
    const post = shade && (i === 0 || i === bays);
    pushFaceBox(
      details,
      face,
      along,
      base + (post ? 1.25 : 0.53),
      0.12,
      0.22,
      0.08,
      post ? 2.5 : 1.06,
      steel,
    );
  }
  for (const h of [0.48, 0.75, 1.04]) {
    pushFaceBox(details, face, 0, base + h, 0.14, 0.2, width, 0.055, steel);
  }
  for (const side of [-1, 1]) {
    const edge = (side * width) / 2;
    pushFaceBox(details, face, edge, base + 0.52, -depth, 0.17, 0.1, 0.95, ivory);
    if (shade) {
      pushFaceBox(details, face, edge, base + 1.25, -depth, -depth + 0.1, 0.09, 2.5, steel);
      pushFaceBox(details, face, edge, base + 2.47, -depth, 0.38, 0.09, 0.13, steel);
    }
  }
  if (shade) {
    for (let i = 0; i <= 8; i++) {
      const out = -depth + (i / 8) * (depth + 0.34);
      pushFaceBox(
        details,
        face,
        0,
        base + 2.57,
        out - 0.08,
        out + 0.08,
        width + 0.14,
        0.09,
        i % 2 ? ivory : "#bdc6b4",
      );
    }
  }
  addWindowBox(details, foliage, face, -width * 0.17, base + 0.08, -0.12, width * 0.48);
}

function lightingRow(
  buildings: ReadonlyMap<string, Building>,
  details: DetailBox[],
  foliage: DetailBox[],
) {
  const orange = buildings.get("building-focal-north-orange")!.parts![0]!;
  const face = resolveOutwardFace(orange.geometry, -1, 0)!;
  const span = face.length - 0.16;
  pushFaceBox(details, face, 0, 3.59, 0, 0.76, span, 0.18, "#dfcea5");
  pushFaceBox(details, face, 0, 4.78, 0, 0.11, span, 2.17, "#ebdaba");
  for (const side of [-1, 1]) {
    const along = side * span * 0.225;
    pushFaceBox(details, face, along, 4.73, 0.13, 0.19, span * 0.42, 1.5, "#39545a");
    for (let i = 0; i < 5; i++) {
      const louver = along + side * span * 0.13;
      pushFaceBox(
        details,
        face,
        louver,
        4.22 + i * 0.26,
        0.21,
        0.31,
        span * 0.15,
        0.22,
        jade,
        0.24,
      );
    }
  }
  for (const h of [3.96, 4.29, 4.61]) {
    pushFaceBox(details, face, 0, h, 0.62, 0.7, span, 0.055, steel);
  }
  for (let post = -3; post <= 3; post++) {
    pushFaceBox(details, face, post * span * 0.16, 4.15, 0.61, 0.69, 0.046, 0.97, steel);
  }
  for (let i = 0; i < 4; i++) {
    pushFaceBox(details, face, 0, 5.74 + i * 0.14, 0, 0.2, span * 0.93, 0.09, jade, 0.24);
  }
  addWindowBox(details, foliage, face, 0.35, 3.68, 0.48, span * 0.61);
  terrace(details, foliage, face, renderedBuildingElementTopElevation(orange, 0).topY, true);

  const shop = buildings.get("building-focal-north-awning")!;
  const porch = shop.parts![0]!;
  const upper = shop.parts![1]!;
  const awning = resolveOutwardFace(porch.geometry, -1, 0)!;
  const rear = resolveOutwardFace(upper.geometry, -1, 0)!;
  terrace(details, foliage, awning, renderedBuildingElementTopElevation(porch, 0).topY, false);
  const shopWidth = Math.min(awning.length * 0.88, 6.8);
  const bay = shopWidth * 0.46;
  addShopDisplay(details, awning, bay / 2, 0.01, bay);
  pushFaceBox(details, awning, -bay / 2, 1.25, 0.01, 0.08, bay, 2.4, "#252927");
  for (let i = -4; i <= 4; i++) {
    pushFaceBox(
      details,
      awning,
      (i * shopWidth) / 10,
      3.27,
      0.14,
      0.21,
      shopWidth / 15,
      0.38,
      "#b68e62",
    );
  }
  for (const [y, planter] of [
    [5.1, 1.2],
    [7.9, -1.3],
  ] as const) {
    const width = rear.length - 0.26;
    pushFaceBox(details, rear, 0, y - 0.89, 0, 0.73, width, 0.16, ivory);
    for (let post = -3; post <= 3; post++) {
      pushFaceBox(details, rear, (post * width) / 6, y - 0.41, 0.55, 0.63, 0.06, 0.86, steel);
    }
    for (const h of [-0.5, -0.21, 0.04]) {
      pushFaceBox(details, rear, 0, y + h, 0.56, 0.63, width, 0.055, steel);
    }
    addWindowBox(details, foliage, rear, planter, y - 0.81, 0.39, 2.2);
  }
}

function glazedFront(
  building: Building,
  details: DetailBox[],
  signs: LandmarkSign[],
  foliage: DetailBox[],
  bank: boolean,
) {
  const face = resolveOutwardFace(building.geometry, -1, 0)!;
  const width = face.length - 0.1;
  const levels = building.levels!;
  const bays = bank ? 6 : 4;
  const pitch = width / bays;
  const height = building.wallHeight;
  const storey = height / levels;
  const trim = bank ? "#a8b8b7" : "#c7cbd4";
  for (let i = 0; i < bays; i++) {
    const x = pitch * (i - (bays - 1) / 2);
    pushFaceBox(details, face, x, 1.28, 0, 0.13, pitch, 2.56, i % 2 ? "#344f5b" : "#3e5e64");
    for (let level = 1; level < levels; level++) {
      const base = level * storey;
      const color = bank ? (i % 3 ? "#61898b" : "#749e9d") : "#466672";
      pushFaceBox(details, face, x, base + storey / 2, 0, 0.14, pitch, storey, color);
      pushFaceBox(details, face, x, base + 1.43, 0.14, 0.2, pitch - 0.05, 1.54, color);
    }
  }
  for (let i = 0; i <= bays; i++) {
    const edge = i === 0 || i === bays;
    pushFaceBox(
      details,
      face,
      (i - bays / 2) * pitch,
      height / 2,
      0.12,
      0.28,
      edge ? 0.16 : 0.06,
      height,
      trim,
    );
  }
  for (let i = 1; i < levels; i++) {
    const base = i * storey;
    pushFaceBox(details, face, 0, base + 0.27, 0.14, 0.29, width, 0.53, bank ? "#9aaead" : trim);
    pushFaceBox(details, face, 0, base + 2.39, 0.14, 0.27, width, 0.07, ivory);
    pushFaceBox(details, face, 0, base, 0.12, 0.34, width, 0.1, steel);
  }
  for (const side of [-1, 1]) {
    pushFaceBox(details, face, side * 0.13, 1.26, 0.14, 0.22, 0.04, 0.58, ivory);
  }
  pushFaceBox(details, face, 0, 0.11, 0, 0.48, width, 0.12, "#989691");
  pushFaceBox(details, face, 0, 0.28, 0, 0.23, width, 0.25, steel);
  pushFaceBox(details, face, 0, 2.11, 0.13, 0.24, width, 0.07, trim);
  pushFaceBox(details, face, 0, 2.57, 0, 0.55, width, 0.14, steel);
  pushFaceBox(details, face, 0, height, -0.13, 0.43, width, 0.21, ivory);
  if (bank) {
    const red = "#b42c38";
    const gold = "#ffc448";
    pushFaceBox(details, face, 0, 2.98, 0, 0.36, width, 0.7, red);
    pushFaceBox(details, face, 0, 2.7, 0.35, 0.37, width, 0.09, gold);
    for (const side of [-1, 1]) {
      pushFaceBox(details, face, side * width * 0.23, height + 0.83, -0.33, -0.2, 0.1, 1.66, steel);
    }
    pushFaceBox(details, face, 0, height + 1.15, -0.24, 0, width * 0.75, 1.48, ivory);
    signs.push({
      face,
      title: "HDBank",
      height: height + 1.15,
      rise: 1.42,
      width: width * 0.74,
      offset: 0.02,
      ground: ivory,
      ink: red,
    });
    signs.push({
      face,
      title: "PGD CHỢ LỚN",
      height: 3.02,
      rise: 0.52,
      width: width * 0.57,
      offset: 0.38,
      ground: red,
      ink: "#fff9ed",
      lightEntrance: true,
    });
  } else {
    pushFaceBox(details, face, 0, 2.97, 0, 0.32, width, 0.68, "#778784");
    for (let i = -5; i <= 5; i++) {
      pushFaceBox(details, face, (i * width) / 12, 2.95, 0.31, 0.45, 0.09, 0.54, ivory);
    }
    terrace(details, foliage, face, renderedBuildingElementTopElevation(building, 0).topY, true);
  }
}

function addYard(
  plots: BuildingPart[],
  details: DetailBox[],
  foliage: DetailBox[],
  trees: StreetTree[],
) {
  const panels = ["#89a8a5", "#b1b7a6", "#78918b", "#9faba8", "#a0b8ba", "#c6bfab"];
  for (const [index, building] of plots.entries()) {
    const walls = footprintWalls(building.geometry);
    const front = walls.find((wall) => wall.nz > 0.9)!;
    const side = walls.find((wall) => wall.nx > 0.9)!;
    const midDepth = -side.length / 2;
    const floor = building.baseElevation ?? 0;
    pushFaceBox(details, front, 0, floor + 0.045, -side.length, 0, front.length, 0.09, "#9c8c71");
    const neighbor = plots[index + 1];
    if (index > 0 && neighbor) {
      const nextSide = resolveOutwardFace(neighbor.geometry, -1, 0)!;
      const gap = (nextSide.midX - side.midX) * side.nx + (nextSide.midZ - side.midZ) * side.nz;
      pushFaceBox(details, side, 0, floor + 0.045, 0, gap, side.length, 0.09, "#9c8c71");
      for (const end of [-1, 1]) {
        pushFaceBox(
          details,
          side,
          end * (side.length / 2 - 0.06),
          floor + 1.13,
          -0.05,
          gap + 0.05,
          0.22,
          2.26,
          steel,
        );
      }
    }
    for (const wall of walls) {
      if (index > 0 && neighbor && wall === side) continue;
      if (index > 1 && wall.nx < -0.9) continue;
      const sheets = Math.ceil(wall.length / 0.91);
      const pitch = wall.length / sheets;
      pushFaceBox(details, wall, 0, floor + 0.15, -0.16, 0.03, wall.length, 0.3, "#77766b");
      pushFaceBox(details, wall, 0, floor + 2.18, -0.14, 0.025, wall.length, 0.075, steel);
      for (let i = 0; i < sheets; i++) {
        const x = (i - (sheets - 1) / 2) * pitch;
        const tint = panels[(i + index * 2) % panels.length]!;
        pushFaceBox(details, wall, x, floor + 1.21, -0.11, 0.005, pitch, 1.9, tint);
        if (wall.nz > 0.9) {
          for (const rib of [-1, 0, 1]) {
            pushFaceBox(
              details,
              wall,
              x + (rib * pitch) / 3,
              floor + 1.21,
              0,
              0.032,
              0.044,
              1.88,
              tint,
            );
          }
        }
        if (i % 3 === 0) {
          pushFaceBox(details, wall, x - pitch / 2, floor + 1.13, -0.17, 0.045, 0.09, 2.26, steel);
        }
      }
    }
    if (index === 0) {
      const gate = walls.find((wall) => wall.nx < -0.9)!;
      for (const sign of [-1, 1]) {
        const along = sign * 1.18;
        pushFaceBox(details, gate, along, 1.13, 0.05, 0.19, 2.34, 2.19, "#527777");
        for (const y of [0.22, 1.36, 2.15]) {
          pushFaceBox(details, gate, along, y, 0.19, 0.25, 2.34, 0.08, steel);
        }
        pushFaceBox(details, gate, sign * 0.16, 1.04, 0.19, 0.29, 0.05, 0.3, steel);
        for (let rib = -3; rib <= 3; rib++) {
          pushFaceBox(details, gate, along + rib * 0.32, 1.16, 0.19, 0.215, 0.035, 1.88, "#688c84");
        }
        for (const hinge of [0.38, 1.89]) {
          pushFaceBox(details, gate, sign * 2.29, hinge, 0.19, 0.285, 0.24, 0.12, steel);
        }
      }
      for (let i = -4; i <= 4; i++) {
        pushFaceBox(
          details,
          gate,
          i * 0.55,
          2.42,
          0,
          0.76,
          0.55,
          0.07,
          i % 2 ? "#347351" : ivory,
          -0.2,
        );
      }
      pushFaceBox(details, gate, 0, 2.27, -0.13, 0.24, 4.96, 0.24, steel);
      continue;
    }
    const count = Math.floor(front.length / 4);
    for (let i = 0; i < count; i++) {
      const x = ((i + 0.5) / count - 0.5) * front.length;
      const depth = midDepth - 0.57 * Math.sin(i * 1.9);
      trees.push({
        x: front.midX + front.ex * x + front.nx * depth,
        z: front.midZ + front.ez * x + front.nz * depth,
        height: 4.5 + Math.sin(front.length + i * 1.5),
        base: floor + 0.09,
      });
    }
    for (let i = 0; i < 18; i++) {
      const x = (front.length - 1.8) * 0.49 * Math.sin(2.1 * i);
      const z = midDepth + 1.41 * Math.sin(4.1 * i);
      const height = 0.48 + 0.26 * Math.cos(i * 5);
      const brush = i % 3 !== 0;
      pushFaceBox(
        brush ? foliage : details,
        front,
        x,
        floor + height / 2 + 0.06,
        z - 0.47,
        z + 0.47,
        1.35,
        height,
        brush ? "#67793c" : "#aa8864",
      );
    }
  }
}

function kiosk(part: BuildingPart, details: DetailBox[]) {
  const front = resolveOutwardFace(part.geometry, 0, 1)!;
  const height = part.wallHeight;
  const width = front.length;
  const back = resolveOutwardFace(part.geometry, 0, -1)!;
  const depth = (front.midX - back.midX) * front.nx + (front.midZ - back.midZ) * front.nz;
  const rise = part.roofHeight!;
  const slope = Math.atan2(rise, depth);
  const run = Math.hypot(depth, rise);
  const start = (-depth - run) / 2;
  const end = (run - depth) / 2;
  for (let i = -5; i <= 5; i++) {
    const x = (i * width) / 11;
    const mid = height + rise / 2;
    pushFaceBox(details, front, x, mid, start, end, width / 11, 0.06, part.roofColor!, slope);
    pushFaceBox(details, front, x, mid + 0.04, start, end, 0.05, 0.05, "#c1c8ba", slope);
  }
  pushFaceBox(details, front, 0, height + rise / 2, 0, 0.14, width, rise, part.roofColor!);
  pushFaceBox(details, front, 0, height + rise, -0.16, 0.21, width, 0.09, "#c6ccbd");
  pushFaceBox(details, front, 0, height, 0, 0.32, width, 0.14, steel);
  for (const side of [-1, 1]) {
    const bay = width * 0.43;
    const center = (side * bay) / 2;
    pushFaceBox(details, front, center, 1.4, 0.01, 0.08, bay, 2.6, "#61736b");
  }
  pushFaceBox(details, front, 0, 1.4, 0.08, 0.17, 0.12, 2.6, steel);
  pushFaceBox(details, front, 0, 0.115, 0, 0.26, width, 0.13, "#b4b4a8");
  pushFaceBox(details, front, 0, 2.89, 0, 0.33, width * 0.92, 0.39, "#48665d");
  for (const side of [-1, 1]) {
    const x = side * (width / 2 - 0.15);
    pushFaceBox(details, front, x, height / 2, 0, 0.17, 0.19, height, steel);
    for (let y = 0.26; y < height; y += 1.1) {
      pushFaceBox(details, front, x, y, 0.16, 0.22, 0.22, 0.09, "#929c92");
    }
    const wall = resolveOutwardFace(part.geometry, side, 0)!;
    const sheets = Math.ceil(wall.length / 0.72);
    const pitch = wall.length / sheets;
    for (let i = 0; i < sheets; i++) {
      const along = (i - (sheets - 1) / 2) * pitch;
      const top = height + rise * (0.5 + (wall.ez * along) / wall.length);
      pushFaceBox(details, wall, along, top / 2, 0, 0.105, pitch - 0.008, top, "#8d9c95");
      pushFaceBox(details, wall, along, top / 2, 0.1, 0.14, 0.045, top, "#b8c0b8");
    }
    for (const h of [0.3, 2.65]) {
      pushFaceBox(details, wall, 0, h, 0.14, 0.19, wall.length, 0.075, steel);
    }
  }
}

export const EAST_GLASS_FRONT = "building-focal-north-d017af94";
export const EAST_BANK_FRONT = "building-focal-north-0c10a948";
export const EAST_BANK_REAR = "building-focal-north-66871f17";

export function addEasternFrontages(
  plan: FocalLandmarks,
  buildings: ReadonlyMap<string, Building>,
  details: DetailBox[],
  signs: LandmarkSign[],
  foliage: DetailBox[],
  trees: StreetTree[],
) {
  lightingRow(buildings, details, foliage);
  kiosk(plan.kiosk, details);
  const lots = Array.from(plan.yardFrontages, (id) => buildings.get(id)!);
  addYard([plan.yard, ...lots], details, foliage, trees);
  glazedFront(buildings.get(EAST_GLASS_FRONT)!, details, signs, foliage, false);
  // The two aligned blocks share a party wall. Only the outer block faces the street.
  glazedFront(buildings.get(EAST_BANK_FRONT)!, details, signs, foliage, true);
}
