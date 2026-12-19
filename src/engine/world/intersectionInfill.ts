import { COURT_SHOP_ID } from "@/world/enrichment/boulevard";
import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import type { UrbanInfillPlan } from "@/world/enrichment/planUrbanInfill";
import { footprintWalls } from "./houseGeometry";
import {
  addShopDisplay,
  addWindowBox,
  pushFaceBox,
  type DetailBox,
  type FaceFrame,
} from "./focalDetails";
import type { EntranceLight, LandmarkSign } from "./landmarkSigns";

type Frontages = FocalLandmarks["frontages"];

const plaster = "#e1d4b8";
const steel = "#425452";
const glass = "#365258";

function shopBay(
  details: DetailBox[],
  face: FaceFrame,
  along: number,
  span: number,
  paint: string,
) {
  pushFaceBox(details, face, along, 1.35, 0, 0.08, span - 0.31, 2.57, paint);
  pushFaceBox(details, face, along, 2.95, 0, 0.18, span - 0.09, 0.59, plaster);
  for (let i = -2; i <= 2; i++) {
    pushFaceBox(details, face, along + i * span * 0.165, 2.96, 0.18, 0.2, span * 0.12, 0.19, steel);
  }
  for (const end of [-1, 1]) {
    pushFaceBox(details, face, along + end * (span / 2 - 0.09), 1.36, 0, 0.17, 0.16, 2.72, plaster);
  }
}

function alleyWindows(details: DetailBox[], face: FaceFrame, level: number) {
  const bays = Math.floor(face.length / 3.2);
  const pitch = face.length / bays;
  for (let i = 0; i < bays; i++) {
    const along = (i + 0.5) * pitch - face.length / 2;
    pushFaceBox(details, face, along, level + 1.87, 0, 0.07, 1.32, 1.14, glass);
    pushFaceBox(details, face, along, level + 2.52, 0, 0.31, 1.56, 0.1, plaster);
    if (level === 0) {
      for (let j = -3; j <= 3; j++) {
        pushFaceBox(details, face, along + j * 0.17, 1.87, 0.07, 0.11, 0.033, 1.2, steel);
      }
    }
  }
}

function yardNeighbour({ townhouse }: Frontages, details: DetailBox[], foliage: DetailBox[]) {
  const walls = footprintWalls(townhouse.footprint);
  const face = walls[0]!;
  const pitch = townhouse.maxY / 2;
  const span = face.length;
  const sage = "#477469";
  shopBay(details, face, 0, span, sage);
  pushFaceBox(details, face, 0, 2.71, 0.1, 0.69, span, 0.1, sage, -0.17);
  pushFaceBox(details, face, 0, pitch + 0.13, -0.06, 0.74, span, 0.2, plaster);
  pushFaceBox(details, face, 0, pitch + 1.52, 0, 0.08, span * 0.72, 1.54, glass);
  pushFaceBox(details, face, 0, pitch + 2.38, 0, 0.43, span * 0.84, 0.14, plaster);
  for (const side of [-1, 1]) {
    const edge = side * (span / 2 - 0.115);
    pushFaceBox(details, face, edge, pitch * 1.5, 0, 0.17, 0.21, pitch, plaster);
    pushFaceBox(details, face, edge, pitch + 1.11, 0.15, 0.7, 0.058, 0.065, steel);
  }
  for (let i = -6; i <= 6; i++) {
    pushFaceBox(
      details,
      face,
      (i * (span - 0.23)) / 12,
      pitch + 0.67,
      0.64,
      0.69,
      0.046,
      0.9,
      steel,
    );
  }
  for (const rise of [0.32, 1.11]) {
    pushFaceBox(details, face, 0, pitch + rise, 0.63, 0.72, span - 0.16, 0.062, steel);
  }
  addWindowBox(details, foliage, face, -0.15, pitch + 0.23, 0.46, span * 0.63);
  pushFaceBox(details, face, 0, townhouse.maxY - 0.03, -0.13, 0.21, span, 0.57, sage);
  pushFaceBox(details, face, 0, townhouse.maxY + 0.29, -0.19, 0.27, span + 0.04, 0.09, plaster);
  for (const wall of [walls[1]!, walls[3]!, walls[4]!]) {
    pushFaceBox(details, wall, 0, pitch, 0, 0.11, wall.length, 0.12, plaster);
    alleyWindows(details, wall, pitch);
  }
}

function portico(
  { canopy, posts }: Frontages,
  details: DetailBox[],
  signs: LandmarkSign[],
  bulbs: DetailBox[],
) {
  const bronze = "#713c2b";
  const brass = "#daac65";
  const walls = footprintWalls(canopy.footprint);
  const face = walls[1]!;
  const height = (canopy.minY + canopy.maxY) / 2;
  for (const edge of walls.slice(0, -1)) {
    pushFaceBox(details, edge, 0, height, -0.14, 0.1, edge.length + 0.08, 0.65, bronze);
    for (const side of [-1, 1]) {
      pushFaceBox(
        details,
        edge,
        0,
        height + side * 0.33,
        -0.16,
        0.15,
        edge.length + 0.14,
        0.065,
        brass,
      );
    }
  }
  signs.push({
    face,
    title: "SIK DAK FOOK",
    width: face.length * 0.55,
    rise: 0.59,
    height,
    offset: 0.12,
    ground: bronze,
    ink: "#ffebbc",
  });
  const depth = walls[0]!.length;
  const ribCount = Math.floor(face.length / 0.46);
  for (let i = 0; i < ribCount; i++) {
    const along = ((i + 0.5) / ribCount - 0.5) * face.length;
    pushFaceBox(details, face, along, canopy.maxY + 0.04, -depth, -0.08, 0.05, 0.08, "#b4a081");
    if (i % 3 === 1) {
      pushFaceBox(details, face, along, canopy.minY - 0.045, -depth, -0.1, 0.09, 0.09, bronze);
    }
  }
  for (const post of posts) {
    const column = footprintWalls(post.footprint)[1]!;
    const size = column.length;
    for (const y of [0.25, post.maxY - 0.25]) {
      pushFaceBox(details, column, 0, y, -size - 0.035, 0.035, size + 0.07, 0.5, bronze);
      pushFaceBox(details, column, 0, y + 0.16, -size - 0.05, 0.05, size + 0.1, 0.055, brass);
    }
    pushFaceBox(details, column, 0, height - 0.38, -4.53, 0.52, 0.22, 0.33, bronze);
  }
  for (let i = 0; i < 6; i++) {
    const along = face.length * ((i + 0.5) / 6 - 0.5);
    for (const offset of [-3.3, -0.58]) {
      pushFaceBox(
        details,
        face,
        along,
        canopy.minY - 0.13,
        offset - 0.14,
        offset + 0.14,
        0.58,
        0.19,
        bronze,
      );
      pushFaceBox(
        bulbs,
        face,
        along,
        canopy.minY - 0.24,
        offset - 0.1,
        offset + 0.1,
        0.48,
        0.055,
        "#ffe2a4",
      );
    }
  }
}

function courtyardShop(
  infill: UrbanInfillPlan | null | undefined,
  details: DetailBox[],
  foliage: DetailBox[],
) {
  const shop = infill?.items.find((item) => item.localId === COURT_SHOP_ID);
  if (!shop) return;
  const walls = footprintWalls(shop.geometry);
  const front = walls.find((wall) => wall.nz < -0.9)!;
  const floor = shop.heightMetres / shop.floors;
  const width = front.length;
  const trim = "#a86343";
  shopBay(details, front, 0, width, "#4c6663");
  pushFaceBox(details, front, 0, 2.73, 0.04, 0.84, width, 0.12, trim, -0.19);
  pushFaceBox(details, front, 0, 2.59, 0.76, 0.85, width, 0.16, trim);
  pushFaceBox(details, front, 0, floor + 0.22, 0, 0.55, width, 0.14, plaster);
  for (const side of [-1, 1]) {
    const along = side * width * 0.23;
    pushFaceBox(details, front, along, floor + 1.63, 0, 0.08, width * 0.34, 1.49, glass);
    pushFaceBox(details, front, along, floor + 2.45, 0, 0.27, width * 0.39, 0.12, plaster);
    pushFaceBox(
      details,
      front,
      side * (width / 2 - 0.14),
      floor * 1.5,
      0,
      0.16,
      0.24,
      floor,
      plaster,
    );
  }
  addWindowBox(details, foliage, front, width * 0.23, floor + 0.3, 0.36, width * 0.42);
  pushFaceBox(details, front, 0, shop.heightMetres, -0.1, 0.25, width, 0.2, trim);
  const side = walls.find((wall) => wall.nx > 0.9)!;
  alleyWindows(details, side, floor);
  alleyWindows(details, side, 0);
  pushFaceBox(details, side, 0, 0.21, 0, 0.08, side.length, 0.42, "#847669");
}

export function addIntersectionInfill(
  frontages: Frontages,
  infill: UrbanInfillPlan | null | undefined,
  details: DetailBox[],
  signs: LandmarkSign[],
  foliage: DetailBox[],
  bulbs: DetailBox[],
): EntranceLight[] {
  courtyardShop(infill, details, foliage);
  yardNeighbour(frontages, details, foliage);
  portico(frontages, details, signs, bulbs);

  const apartment = footprintWalls(frontages.returnShop.footprint);
  const west = apartment[4]!;
  const claret = "#884333";
  shopBay(details, west, 0, west.length, "#506761");
  pushFaceBox(details, west, 0, 2.77, 0.1, 0.54, west.length, 0.11, claret);
  pushFaceBox(details, west, 0, 2.68, 0.46, 0.55, west.length, 0.16, claret);
  pushFaceBox(details, west, 0, 3.35, -0.08, 0.22, west.length, 0.2, claret);
  shopBay(details, apartment[1]!, 0, apartment[1]!.length, "#626e6f");

  const side = footprintWalls(frontages.southShop.footprint);
  const front = side[3]!;
  const pitch = front.length / 3;
  for (let i = -1; i <= 1; i++) {
    if (i === 0) addShopDisplay(details, front, 0, 0.01, pitch - 0.16);
    else shopBay(details, front, i * pitch, pitch, i === 1 ? "#5a6558" : "#716452");
  }
  pushFaceBox(details, front, 0, 2.97, 0.17, 0.26, front.length, 0.51, "#41675d");
  for (let i = -7; i <= 7; i++) {
    pushFaceBox(details, front, (i * front.length) / 16, 2.98, 0.26, 0.29, 0.34, 0.12, "#d7cb9f");
  }
  for (let i = -6; i <= 6; i++) {
    pushFaceBox(
      details,
      front,
      (i * front.length) / 13,
      2.65,
      0.12,
      0.77,
      front.length / 13,
      0.11,
      i % 2 ? "#d7cb9f" : "#426556",
      -0.16,
    );
  }
  alleyWindows(details, side[2]!, 0);
  const back = footprintWalls(frontages.rear.footprint);
  shopBay(details, back[8]!, 0, back[8]!.length, "#596a70");
  for (const index of [0, 9, 11]) alleyWindows(details, back[index]!, 0);

  const recess = footprintWalls(frontages.arcade.footprint)[3]!;
  const entrance = footprintWalls(frontages.canopy.footprint).at(-1)!;
  const lights: EntranceLight[] = [
    { face: recess, offset: 0.32, width: recess.length },
    { face: front, offset: 0.32, width: pitch },
  ];
  for (const side of [-1, 1]) {
    const along = (side * entrance.length) / 4;
    const face = {
      ...entrance,
      midX: entrance.midX + entrance.ex * along,
      midZ: entrance.midZ + entrance.ez * along,
      nx: -entrance.nx,
      nz: -entrance.nz,
    };
    lights.push({ face, offset: 0.3, width: entrance.length / 2, floorY: 0.03 });
  }
  return lights;
}
