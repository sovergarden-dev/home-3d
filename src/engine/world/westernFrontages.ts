import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { footprintWalls } from "./houseGeometry";
import {
  addShopDisplay,
  addWindowBox,
  pushFaceBox,
  resolveOutwardFace,
  type DetailBox,
  type FaceFrame,
} from "./focalDetails";
import type { LandmarkSign } from "./landmarkSigns";

function bankWing(
  { bankWing: { footprint, height, levels }, frontages }: FocalLandmarks,
  details: DetailBox[],
) {
  const walls = footprintWalls(footprint);
  const floor = height / levels;
  const trim = "#d8e0dc";
  for (const face of [walls[0]!, walls[1]!, walls[4]!]) {
    pushFaceBox(details, face, 0, height + 0.19, -0.19, 0, face.length, 0.4, trim);
    pushFaceBox(details, face, 0, height + 0.42, -0.24, 0.055, face.length, 0.07, "#809599");
    const bays = Math.max(1, Math.floor(face.length / 3));
    const pitch = face.length / bays;
    for (let level = 0; level < levels; level++) {
      if (face === walls[4] && floor * level < frontages.loft.maxY) continue;
      const y = floor * level;
      pushFaceBox(details, face, 0, y + 0.18, 0, 0.1, face.length, 0.22, "#758d91");
      for (let i = 0; i < bays; i++) {
        const along = (i - (bays - 1) / 2) * pitch;
        const span = pitch * 0.65;
        if (level === 0 && i === 0) {
          pushFaceBox(details, face, along, 1.29, 0, 0.08, span, 2.46, "#4d6268");
          pushFaceBox(details, face, along, 2.6, 0, 0.53, span + 0.26, 0.13, trim);
          continue;
        }
        pushFaceBox(details, face, along, y + 1.74, 0, 0.07, span, 1.4, "#39616c");
        pushFaceBox(details, face, along, y + 2.53, 0, 0.31, span + 0.18, 0.12, trim);
        if (i % 3 === 1) {
          for (let louver = 0; louver < 6; louver++) {
            pushFaceBox(
              details,
              face,
              along,
              y + 1.2 + louver * 0.22,
              0.13,
              0.23,
              span,
              0.14,
              "#9baba7",
              0.24,
            );
          }
        }
      }
    }
  }
  const rear = walls[0]!;
  for (const side of [-1, 1]) {
    const along = side * rear.length * 0.29;
    pushFaceBox(details, rear, along, height + 0.12, -3.1, -1.5, 2.95, 0.24, "#7c9191");
    for (let i = -1; i <= 1; i++) {
      const center = along + i * 0.93;
      pushFaceBox(details, rear, center, height + 0.61, -2.91, -1.69, 0.86, 0.78, "#d4dcd8");
      for (let j = -2; j <= 2; j++) {
        pushFaceBox(
          details,
          rear,
          center,
          height + 0.61 + j * 0.13,
          -1.7,
          -1.67,
          0.66,
          0.075,
          "#506369",
        );
      }
    }
  }
}

function upstairs(
  details: DetailBox[],
  foliage: DetailBox[],
  face: FaceFrame,
  along: number,
  pitch: number,
  floor: number,
  index: number,
  paint: string,
) {
  const plaster = ["#ddceaa", "#d8dfd4", "#e9c19e", "#a8c2be"][index % 4]!;
  const trim = "#f1e7c8";
  const rail = "#4e5751";
  const balcony = index % 3 !== 1;
  const depth = balcony ? 0.83 : 0.32;
  const span = pitch - 0.1;
  pushFaceBox(details, face, along, floor * 1.5, 0.005, 0.14, span, floor, plaster);
  pushFaceBox(details, face, along, floor + 0.15, 0.08, depth, span, 0.18, trim);
  for (const side of [-1, 1]) {
    const x = along + side * pitch * 0.21;
    const door = side === 1 && balcony;
    const y = floor + (door ? 1.36 : 1.66);
    const height = door ? 2.16 : 1.5;
    const width = pitch * 0.31;
    pushFaceBox(details, face, x, y, 0.14, 0.2, width, height, "#39525a");
    for (const edge of [-1, 1]) {
      pushFaceBox(details, face, x + (edge * width) / 2, y, 0.11, 0.235, 0.07, height + 0.1, trim);
    }
    pushFaceBox(details, face, x, floor + 2.53, 0.13, 0.36, width + 0.21, 0.14, trim);
    if (index % 4 === 1 || (index % 4 === 3 && side === -1)) {
      const shutter = width * 0.46;
      for (let i = 0; i < 8; i++) {
        pushFaceBox(
          details,
          face,
          x + (side * shutter) / 2,
          y + ((i - 3.5) * height) / 8,
          0.24,
          0.29,
          shutter,
          height / 9,
          paint,
          0.24,
        );
      }
    }
  }
  const crown = 2 * floor + 0.24 + (index % 3) * 0.17;
  pushFaceBox(details, face, along, crown - 0.38, -0.1, 0.22, span, 0.81, plaster);
  pushFaceBox(details, face, along, crown, -0.16, 0.38, span + 0.04, 0.14, trim);
  for (let i = -2; i <= 2; i++) {
    pushFaceBox(
      details,
      face,
      along + i * pitch * 0.15,
      crown - 0.28,
      0.22,
      0.26,
      pitch * 0.115,
      0.12,
      paint,
    );
  }
  if (!balcony) {
    pushFaceBox(details, face, along, floor + 0.85, 0.11, 0.33, span, 0.15, trim);
    return;
  }
  for (const y of [0.47, 1.09]) {
    pushFaceBox(details, face, along, floor + y, depth - 0.09, depth, span, 0.07, rail);
  }
  for (let i = -6; i <= 6; i++) {
    pushFaceBox(
      details,
      face,
      along + i * span * 0.08,
      floor + 0.66,
      depth - 0.08,
      depth - 0.03,
      0.05,
      0.9,
      rail,
    );
  }
  for (const side of [-1, 1]) {
    pushFaceBox(
      details,
      face,
      along + side * span * 0.48,
      floor + 1.09,
      0.14,
      depth,
      0.055,
      0.065,
      rail,
    );
  }
  if (index % 2 === 0)
    addWindowBox(details, foliage, face, along - pitch * 0.2, floor + 0.24, 0.56, pitch * 0.47);
}

export function addWesternFrontages(
  plan: FocalLandmarks,
  details: DetailBox[],
  signs: LandmarkSign[],
  foliage: DetailBox[],
) {
  bankWing(plan, details);
  const { loft, arcade } = plan.frontages;
  const balcony = resolveOutwardFace(loft.footprint, 0, 1)!;
  const recess = resolveOutwardFace(arcade.footprint, 0, 1)!;
  const lintel = "#894536";
  const cream = "#e9d5b4";
  upstairs(details, foliage, balcony, 0, balcony.length, loft.minY, 3, lintel);
  pushFaceBox(details, balcony, 0, loft.minY, -0.16, 0.35, balcony.length, 0.34, lintel);
  pushFaceBox(details, balcony, 0, loft.minY - 0.2, -0.08, 0.33, balcony.length, 0.08, cream);
  const width = recess.length - 0.3;
  addShopDisplay(details, recess, width * 0.16, 0, width * 0.68);
  const door = -width * 0.34;
  pushFaceBox(details, recess, door, 1.29, 0, 0.18, width * 0.32, 2.58, "#294449");
  for (const side of [-1, 1]) {
    pushFaceBox(details, recess, door + side * 0.09, 1.18, 0.18, 0.27, 0.045, 0.55, cream);
    pushFaceBox(details, recess, (side * width) / 2, 1.58, 0, 0.19, 0.17, 3.16, cream);
    pushFaceBox(
      details,
      recess,
      side * width * 0.24,
      loft.minY - 0.06,
      0.56,
      1.61,
      0.18,
      0.12,
      "#ffeac0",
    );
  }
  pushFaceBox(details, recess, 0, 2.85, 0, 0.22, width, 0.59, lintel);
  for (let i = -9; i <= 9; i++) {
    pushFaceBox(details, recess, (i * width) / 20, 2.83, 0.22, 0.245, 0.2, 0.21, cream);
  }
  const face = resolveOutwardFace(plan.row.footprint, 0, 1);
  if (!face) return;
  const palette = ["#52694e", "#953d32", "#42647c", "#a16d43", "#52726e"];
  const trades = ["VẢI", "TẠP HÓA", "TRÀ", "CÀ PHÊ", "TƠ LỤA", "MAY ĐO"];
  const shops = plan.shopCount;
  const pitch = face.length / shops;
  const floor = plan.row.wallHeight / plan.row.levels;
  for (let i = 0; i < shops; i++) {
    const along = (i - (shops - 1) / 2) * pitch;
    const paint = palette[i % palette.length]!;
    upstairs(details, foliage, face, along, pitch, floor, i, paint);
    const top = floor + 0.09;
    pushFaceBox(details, face, along, top - 0.38, 0.16, 0.38, pitch - 0.06, 0.69, paint);
    pushFaceBox(details, face, along, top, 0.12, 0.44, pitch - 0.04, 0.12, "#e7dac3");
    if (i % 2 === 0) {
      const side = i % 4 === 0 ? 1 : -1;
      const opening = pitch - 0.42;
      const door = along + side * opening * 0.35;
      addShopDisplay(details, face, along - side * opening * 0.15, 0.13, opening * 0.7);
      pushFaceBox(details, face, door, 1.22, 0.09, 0.24, opening * 0.3, 2.44, "#23393c");
      pushFaceBox(details, face, door, 2.07, 0.24, 0.31, opening * 0.3, 0.07, "#cca97b");
      pushFaceBox(
        details,
        face,
        door - side * opening * 0.09,
        1.11,
        0.24,
        0.34,
        0.045,
        0.48,
        "#dcc499",
      );
      signs.push({
        face: { ...face, midX: face.midX + face.ex * along, midZ: face.midZ + face.ez * along },
        width: pitch - 0.35,
        rise: 0.61,
        height: top - 0.38,
        offset: 0.4,
        title: trades[(i / 2) % trades.length]!,
        lightEntrance: true,
        ground: paint,
        ink: "#ffe3b1",
      });
    } else {
      const shutter = i % 3 === 0 ? "#47616b" : "#5c6254";
      pushFaceBox(details, face, along, 1.27, 0.22, 0.3, pitch - 0.37, 2.42, shutter);
    }
    for (let stripe = 0; stripe < 7; stripe++) {
      const x = along + ((stripe - 3) * pitch) / 7;
      const color = stripe % 2 ? "#eadabe" : paint;
      const width = pitch / 7 - 0.012;
      pushFaceBox(details, face, x, 2.56, 0.21, 0.83, width, 0.12, color, -0.29);
      pushFaceBox(details, face, x, 2.41, 0.78, 0.84, width, 0.18, color);
    }
    pushFaceBox(details, face, along + pitch / 2 - 0.1, 1.36, 0.05, 0.34, 0.19, 2.72, "#d8c6a6");
  }
}
