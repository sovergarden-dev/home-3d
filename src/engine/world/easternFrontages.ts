import { renderedBuildingElementTopElevation } from "@/world/geometry";
import type { Building } from "@/world/schema";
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

function terrace(
  details: DetailBox[],
  foliage: DetailBox[],
  face: FaceFrame,
  base: number,
  shade: boolean,
) {
  const width = face.length - 0.22;
  const depth = Math.min(2.4, width * 0.55);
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

function yardFront(building: Building, details: DetailBox[], foliage: DetailBox[]) {
  const face = resolveOutwardFace(building.geometry, 0, 1)!;
  const span = face.length - 0.22;
  const bays = Math.round(span / 2.5);
  const pitch = span / bays;
  const height = renderedBuildingElementTopElevation(building, 0).topY;
  pushFaceBox(details, face, 0, height + 0.29, -0.18, 0.03, span, 0.6, "#b9b4a3");
  pushFaceBox(details, face, 0, height + 0.6, -0.22, 0.08, span, 0.09, ivory);
  for (let i = 0; i <= bays; i++) {
    const x = pitch * (i - bays / 2);
    pushFaceBox(details, face, x, 1.36, 0, 0.23, 0.12, 2.72, steel);
    pushFaceBox(details, face, x, 2.63, 0, 0.63, 0.1, 0.11, steel);
  }
  for (let i = 0; i < bays; i++) {
    const x = pitch * (i - (bays - 1) / 2);
    pushFaceBox(
      details,
      face,
      x,
      2.72,
      0,
      0.74,
      pitch - 0.025,
      0.1,
      i % 2 ? "#688079" : "#8c9b90",
      -0.19,
    );
  }
  for (const side of [-1, 1]) {
    const x = side * (span / 2 - 0.22);
    pushFaceBox(details, face, x, height / 2, 0.01, 0.15, 0.1, height, "#8c9386");
  }
  addWindowBox(details, foliage, face, 0, height + 0.64, -0.1, span * 0.49);
}

function kiosk(building: Building, details: DetailBox[]) {
  for (const part of building.parts!) {
    const face = resolveOutwardFace(part.geometry, 0, 1)!;
    const height = part.wallHeight;
    const width = face.length;
    const top = height + (part.roofHeight ?? 0);
    const paint = part.roofColor!;
    const back = resolveOutwardFace(part.geometry, 0, -1)!;
    const depth = (face.midX - back.midX) * face.nx + (face.midZ - back.midZ) * face.nz;
    const slope = Math.atan2(top - height, depth);
    pushFaceBox(details, face, 0, height, 0, 0.32, width, 0.14, steel);
    for (let i = 0; i < 11; i++) {
      const x = ((i - 5) * width) / 11;
      pushFaceBox(
        details,
        face,
        x,
        (height + top) / 2,
        -depth,
        0,
        width / 11 - 0.01,
        0.06,
        paint,
        slope,
      );
      pushFaceBox(
        details,
        face,
        x,
        (height + top) / 2 + 0.035,
        -depth,
        0,
        0.05,
        0.05,
        "#a8b6b0",
        slope,
      );
      pushFaceBox(
        details,
        face,
        x,
        (height + top) / 2,
        0,
        0.14,
        width / 11 - 0.02,
        top - height,
        paint,
      );
    }
    pushFaceBox(details, face, 0, top, -0.16, 0.21, width, 0.09, "#c6ccbd");
    for (const side of [-1, 1]) {
      const x = side * (width / 2 - 0.15);
      pushFaceBox(details, face, x, height / 2, 0, 0.17, 0.19, height, "#636e69");
      for (let y = 0.26; y < height; y += 1.1) {
        pushFaceBox(details, face, x, y, 0.16, 0.22, 0.22, 0.09, "#929c92");
      }
    }
  }
  const yard = building.parts![0]!;
  const gate = resolveOutwardFace(yard.geometry, -1, 0)!;
  const pitch = gate.length / 12;
  const panels = ["#7a8983", "#9ba79d", "#8c958c", "#85958b"];
  for (let i = 0; i < 12; i++) {
    const along = (i - 5.5) * pitch;
    const panel = panels[i % panels.length]!;
    const top = yard.wallHeight + ((12 - i) / 12) * yard.roofHeight!;
    pushFaceBox(details, gate, along, top / 2, 0, 0.11, pitch - 0.02, top, panel);
    pushFaceBox(details, gate, along, 1.55, 0.11, 0.16, 0.035, 2.98, steel);
  }
  for (const h of [0.21, 1.81]) {
    pushFaceBox(details, gate, 0, h, 0.14, 0.2, gate.length, 0.1, "#5d665f");
  }
  for (const side of [-1, 1]) {
    pushFaceBox(details, gate, side * 0.14, 1, 0.2, 0.28, 0.065, 0.35, steel);
  }
}

export const EAST_GLASS_FRONT = "building-focal-north-d017af94";
export const EAST_BANK_FRONT = "building-focal-north-0c10a948";
export const EAST_BANK_REAR = "building-focal-north-66871f17";

export function addEasternFrontages(
  buildings: ReadonlyMap<string, Building>,
  details: DetailBox[],
  signs: LandmarkSign[],
  foliage: DetailBox[],
) {
  lightingRow(buildings, details, foliage);
  kiosk(buildings.get("building-focal-corner-ne")!, details);
  for (const id of ["building-focal-south-2ce8d238", "building-focal-south-838e6ff5"]) {
    yardFront(buildings.get(id)!, details, foliage);
  }
  glazedFront(buildings.get(EAST_GLASS_FRONT)!, details, signs, foliage, false);
  // The two aligned blocks share a party wall. Only the outer block faces the street.
  glazedFront(buildings.get(EAST_BANK_FRONT)!, details, signs, foliage, true);
}
