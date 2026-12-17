import type { Building } from "@/world/schema";
import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { surfaceCentroid } from "@/world/geometry";
import { footprintWalls, type WallSegment } from "./houseGeometry";
import { pushFaceBox, resolveOutwardFace, type DetailBox, type FaceFrame } from "./focalDetails";
import type { LandmarkSign } from "./landmarkSigns";

function fascia(
  details: DetailBox[],
  signs: LandmarkSign[],
  face: FaceFrame,
  title: string,
  ground: string,
  ink: string,
) {
  const span = face.length - 0.18;
  pushFaceBox(details, face, 0, 3.18, 0.08, 0.56, span, 0.86, ground);
  pushFaceBox(details, face, 0, 2.76, 0.01, 0.92, span, 0.11, ink);
  signs.push({
    face,
    title,
    ground,
    ink,
    width: Math.min(9, span * 0.93),
    lightEntrance: true,
    height: 3.18,
    rise: 0.8,
    offset: 0.58,
  });
}

function wrapCorner(
  details: DetailBox[],
  east: WallSegment,
  side: -1 | 1,
  height: number,
  fasciaColor: string,
  glass: string,
  floorHeight: number,
) {
  // Follow the local street axes, including the slight skew of the two footprints.
  const inset = 1.15;
  const cx = east.midX + side * east.ex * (east.length / 2 - inset) - east.nx * inset;
  const cz = east.midZ + side * east.ez * (east.length / 2 - inset) - east.nz * inset;
  const step = Math.PI / 16;
  const radius = 2.12;
  const panelWidth = 2 * radius * Math.tan(step / 2);
  for (let i = 0; i < 8; i++) {
    const angle = Math.atan2(east.nz, east.nx) + side * (i + 0.5) * step;
    const nx = Math.cos(angle);
    const nz = Math.sin(angle);
    const section: FaceFrame = {
      midX: cx,
      midZ: cz,
      nx,
      nz,
      ex: -nz,
      ez: nx,
      yaw: Math.atan2(nx, nz),
      length: panelWidth,
    };
    pushFaceBox(
      details,
      section,
      0,
      3.12,
      radius - 1.1,
      radius + 0.08,
      panelWidth + 0.04,
      0.96,
      fasciaColor,
    );
    pushFaceBox(
      details,
      section,
      0,
      2.69,
      radius - 1.1,
      radius + 0.42,
      panelWidth + 0.09,
      0.19,
      "#eee5d1",
    );
    pushFaceBox(
      details,
      section,
      0,
      height / 2 + 1.8,
      radius - 1.05,
      radius,
      panelWidth + 0.01,
      height - 3.6,
      glass,
    );
    pushFaceBox(
      details,
      section,
      0,
      height + 0.08,
      radius - 1.08,
      radius + 0.12,
      panelWidth + 0.06,
      0.34,
      "#eee5d1",
    );
    for (let y = 3.65 + floorHeight; y < height - 0.4; y += floorHeight) {
      pushFaceBox(
        details,
        section,
        0,
        y,
        radius - 0.1,
        radius + 0.08,
        panelWidth + 0.035,
        0.16,
        "#d1d0bf",
      );
    }
    if (i % 2 === 0)
      pushFaceBox(
        details,
        section,
        0,
        height / 2 + 1.8,
        radius - 0.04,
        radius + 0.05,
        0.05,
        height - 3.6,
        "#b0bbb8",
      );
  }
}

function restaurant(tower: FocalLandmarks["tower"], details: DetailBox[], signs: LandmarkSign[]) {
  const { corner, levels, top, floorHeight, roofTop } = tower;
  const cream = "#ede1cd";
  const bronze = "#75402f";
  const walls = footprintWalls(corner.geometry, false);
  for (const face of walls) {
    if (face.length < 3) continue;
    const front = face.length >= 8 && (face.nx > 0.9 || face.nz < -0.9);
    pushFaceBox(
      details,
      face,
      0,
      top + 0.45,
      -0.18,
      0.08,
      face.length,
      0.9,
      front ? "#593a2d" : cream,
    );
    pushFaceBox(details, face, 0, top + 0.9, -0.26, 0.17, face.length, 0.12, "#ac8058");
    if (face.length < 8) {
      for (let floor = tower.sourceLevels; floor < levels; floor++) {
        const y = top - (levels - floor - 0.5) * floorHeight;
        pushFaceBox(details, face, 0, y, 0, 0.055, 1.08, 1.28, "#455662");
        pushFaceBox(details, face, 0, y + 0.78, 0, 0.22, 1.36, 0.13, cream);
      }
      continue;
    }
    const bays = Math.max(3, Math.round(face.length / 3.3));
    const bay = (face.length - 0.4) / bays;
    if (front) {
      fascia(details, signs, face, "SIK DAK FOOK", bronze, "#ffebbc");
      if (face.nx > 0.9)
        wrapCorner(details, face, -1, 4 * floorHeight, bronze, "#754033", floorHeight);
      for (let i = 0; i < bays; i++) {
        const along = bay * (i - (bays - 1) / 2);
        pushFaceBox(details, face, along, 1.41, 0.02, 0.18, bay - 0.22, 2.72, "#263e45");
        pushFaceBox(details, face, along, 1.41, 0.18, 0.25, 0.09, 2.72, bronze);
      }
    }
    const first = front ? 1 : tower.sourceLevels;
    for (let floor = first; floor < levels; floor++) {
      const y = top - (levels - floor) * floorHeight;
      const terrace = front && floor >= levels - 4 && floor < levels - 1;
      const depth = terrace ? 0.88 : 0.29;
      pushFaceBox(details, face, 0, y + floorHeight - 0.17, 0, depth, face.length, 0.3, cream);
      if (terrace) {
        pushFaceBox(details, face, 0, y + 0.42, 0.68, 0.86, face.length, 0.8, "#c3b59b");
        pushFaceBox(details, face, 0, y + 0.91, 0.65, 0.9, face.length, 0.11, cream);
      }
      for (let i = 0; i < bays; i++) {
        const along = bay * (i - (bays - 1) / 2);
        const color = terrace ? "#574e42" : floor % 2 ? "#344954" : "#385663";
        pushFaceBox(
          details,
          face,
          along,
          y + 1.58,
          0.014,
          0.075,
          bay - (front ? 0.29 : 0.9),
          1.48,
          color,
        );
      }
    }
    if (front) {
      for (let i = 0; i <= bays; i++) {
        const along = bay * (i - bays / 2);
        pushFaceBox(
          details,
          face,
          along,
          top - 2.5 * floorHeight,
          0.1,
          0.87,
          0.18,
          3 * floorHeight,
          cream,
        );
      }
      for (const sign of [-1, 1]) {
        const along = sign * (face.length / 2 - 0.14);
        pushFaceBox(details, face, along, top * 0.71, 0, 0.26, 0.28, top * 0.58, cream);
      }
    }
  }
  const [x, z] = surfaceCentroid(corner.geometry);
  const north = resolveOutwardFace(corner.geometry, 0, -1)!;
  const width = north.length * 0.69;
  const penthouse = { ...north, midX: x, midZ: z };
  pushFaceBox(details, penthouse, 0, top + 1.96, 3.48, 3.72, width * 0.63, 1.25, bronze);
  signs.push({
    face: penthouse,
    title: "SIK ROOFTOP",
    width: width * 0.62,
    rise: 1.17,
    height: top + 1.96,
    offset: 3.75,
    ink: "#ffdf92",
    ground: bronze,
  });
  const yaw = north.yaw;
  for (const side of [-1, 1]) {
    for (let j = -2; j <= 2; j++) {
      const along = j * width * 0.23;
      details.push({
        x: x + along * north.ex + side * 3.5 * north.nx,
        y: top + 1.32,
        z: z + along * north.ez + side * 3.5 * north.nz,
        sx: 0.2,
        sy: 2.64,
        sz: 0.2,
        yaw,
        color: bronze,
      });
    }
  }
  for (const side of [-1, 1]) {
    const edge = side * 3.82;
    pushFaceBox(details, penthouse, 0, top + 2.56, edge - 0.15, edge + 0.15, width, 0.26, bronze);
    pushFaceBox(
      details,
      penthouse,
      0,
      top + 2.42,
      edge - 0.16,
      edge + 0.16,
      width,
      0.065,
      "#dfa74d",
    );
  }
  const strips = 10;
  const step = 8 / strips;
  for (let i = 0; i < strips; i++) {
    const offset = (i + 0.5 - strips / 2) * step;
    const lift = 0.36 * (offset / 4) ** 2;
    const tilt = -Math.atan(0.045 * offset);
    pushFaceBox(
      details,
      penthouse,
      0,
      roofTop - 0.115 - lift,
      offset - step / 2 - 0.01,
      offset + step / 2 + 0.01,
      width,
      0.19,
      i % 2 ? "#994a37" : "#ac5d3e",
      tilt,
    );
  }
}

function bank(building: Building, details: DetailBox[], signs: LandmarkSign[]) {
  const height = building.wallHeight;
  const pearl = "#e4e7df";
  const floors = building.levels ?? 1;
  for (const face of footprintWalls(building.geometry, false)) {
    if (face.length < 8 || (face.nx < 0.9 && face.nz < 0.9)) {
      pushFaceBox(details, face, 0, height + 0.4, -0.22, 0.035, face.length, 0.56, pearl);
      continue;
    }
    const span = face.length - 0.24;
    const cols = Math.round(span / 2.2);
    const pitch = span / cols;
    const glassHeight = height - 3.7;
    const storey = glassHeight / Math.max(1, floors - 1);
    fascia(details, signs, face, "Sacombank", "#214878", "#f3f6eb");
    if (face.nx > 0.9) wrapCorner(details, face, 1, height + 0.46, "#214878", "#417981", storey);
    for (let i = 0; i < cols; i++) {
      const along = pitch * (i - (cols - 1) / 2);
      pushFaceBox(details, face, along, 1.4, 0.01, 0.15, pitch - 0.06, 2.7, "#214854");
      pushFaceBox(
        details,
        face,
        along,
        3.6 + glassHeight / 2,
        0.02,
        0.22,
        pitch - 0.025,
        glassHeight,
        i % 2 ? "#407b80" : "#376a74",
      );
    }
    for (let i = 0; i <= cols; i++) {
      const post = i === 0 || i === cols || i % 3 === 0;
      pushFaceBox(
        details,
        face,
        pitch * (i - cols / 2),
        height / 2,
        0.01,
        post ? 0.5 : 0.29,
        post ? 0.33 : 0.065,
        height,
        post ? pearl : "#a5bdbe",
      );
    }
    for (let level = 1; level < floors; level++) {
      const bottom = 3.6 + (level - 1) * storey;
      pushFaceBox(details, face, 0, bottom + 0.16, 0.22, 0.26, span, 0.3, "#294d5c");
      pushFaceBox(details, face, 0, bottom + 1.94, 0.22, 0.31, span, 0.065, "#abbdb9");
    }
    for (let i = 0; i < 5; i++)
      pushFaceBox(details, face, 0, height - 0.55 + i * 0.22, 0.02, 0.43, span, 0.12, pearl);
    for (const side of [-1, 1]) {
      pushFaceBox(details, face, side * 0.87, 1.38, 0.16, 0.24, 1.66, 2.58, "#48616b");
      pushFaceBox(details, face, side * 0.15, 1.19, 0.24, 0.33, 0.05, 0.81, pearl);
      pushFaceBox(details, face, side * 1.86, 1.37, 0.14, 0.55, 0.24, 2.74, "#8d979d");
    }
    pushFaceBox(details, face, 0, 0.22, 0, 0.64, 4.2, 0.14, "#929897");
    pushFaceBox(details, face, 0, height + 0.49, -0.24, 0.46, face.length, 0.36, pearl);
  }
}

function apartment(building: Building, details: DetailBox[]) {
  const floors = building.levels ?? 1;
  const floorHeight = building.wallHeight / floors;
  for (const face of footprintWalls(building.geometry, false)) {
    if (face.nz > 0.9 && face.length > 8) {
      for (let level = 1; level < floors; level++) {
        const y = level * floorHeight + 1.65;
        for (const sign of [-1, 1]) {
          const along = sign * face.length * 0.28;
          pushFaceBox(details, face, along, y, 0, 0.07, 1.4, 1.24, "#374d50");
          pushFaceBox(details, face, along, y + 0.7, 0, 0.24, 1.72, 0.09, "#a7c7bc");
          pushFaceBox(details, face, along + sign * 1.35, y - 0.36, 0, 0.3, 0.79, 0.54, "#dedccf");
          pushFaceBox(
            details,
            face,
            along + sign * 1.35,
            y - 0.36,
            0.3,
            0.34,
            0.48,
            0.4,
            "#455959",
          );
        }
        pushFaceBox(details, face, 0, level * floorHeight, 0, 0.09, face.length, 0.1, "#86aaa5");
      }
      pushFaceBox(
        details,
        face,
        0,
        building.wallHeight / 2,
        0.02,
        0.16,
        0.16,
        building.wallHeight,
        "#405d5b",
      );
    }
    if (face.length < 4 || (face.nx > -0.9 && face.nz > -0.9)) {
      pushFaceBox(
        details,
        face,
        0,
        building.wallHeight + 0.42,
        -0.18,
        0.01,
        face.length,
        0.8,
        "#749c98",
      );
      continue;
    }
    const bays = Math.max(2, Math.floor(face.length / 2.3));
    const pitch = (face.length - 0.28) / bays;
    pushFaceBox(details, face, 0, 1.39, 0.01, 0.09, face.length - 0.36, 2.66, "#5f423b");
    pushFaceBox(details, face, 0, 2.98, 0.03, 0.38, face.length - 0.14, 0.44, "#8b352c");
    for (let floor = 1; floor < floors; floor++) {
      const base = floor * floorHeight;
      for (let i = 0; i < bays; i++) {
        pushFaceBox(
          details,
          face,
          pitch * (i - (bays - 1) / 2),
          base + 1.49,
          0.02,
          0.08,
          pitch * 0.69,
          1.54,
          "#344d58",
        );
      }
      pushFaceBox(details, face, 0, base + 0.12, 0, 0.65, face.length, 0.2, "#e6dfcb");
      pushFaceBox(details, face, 0, base + 0.64, 0.49, 0.6, face.length - 0.08, 0.82, "#375b64");
      pushFaceBox(details, face, 0, base + 1.08, 0.46, 0.65, face.length, 0.085, "#b9d0cc");
    }
    pushFaceBox(
      details,
      face,
      0,
      building.wallHeight + 0.45,
      -0.23,
      0.06,
      face.length,
      0.9,
      "#84aca7",
    );
  }
}

function shopRow(plan: FocalLandmarks, details: DetailBox[], signs: LandmarkSign[]) {
  const face = resolveOutwardFace(plan.row.footprint, 0, 1);
  if (!face) return;
  const palette = ["#52694e", "#953d32", "#42647c", "#a16d43", "#52726e"];
  const trades = ["VẢI", "TẠP HÓA", "TRÀ", "CÀ PHÊ", "TƠ LỤA", "MAY ĐO"];
  const shops = plan.shopCount;
  const pitch = face.length / shops;
  for (let i = 0; i < shops; i++) {
    const along = (i - (shops - 1) / 2) * pitch;
    const paint = palette[i % palette.length]!;
    const top = plan.row.wallHeight + 0.2 + ((i * 7) % 5) * 0.17;
    pushFaceBox(
      details,
      face,
      along,
      1.27,
      0.22,
      0.3,
      pitch - 0.37,
      2.42,
      i % 3 === 0 ? "#47616b" : "#5c6254",
    );
    pushFaceBox(details, face, along, top - 0.48, 0.16, 0.38, pitch - 0.06, 0.96, paint);
    pushFaceBox(details, face, along, top, 0.12, 0.44, pitch - 0.04, 0.12, "#e7dac3");
    if (i % 2 === 0) {
      signs.push({
        face: { ...face, midX: face.midX + face.ex * along, midZ: face.midZ + face.ez * along },
        width: pitch - 0.35,
        rise: 0.69,
        height: top - 0.48,
        offset: 0.4,
        title: trades[(i / 2) % trades.length]!,
        ground: paint,
        ink: "#ffe3b1",
      });
    }
    for (let stripe = 0; stripe < 7; stripe++) {
      pushFaceBox(
        details,
        face,
        along + ((stripe - 3) * pitch) / 7,
        2.56,
        0.21,
        0.83,
        pitch / 7 - 0.012,
        0.12,
        stripe % 2 ? "#eadabe" : paint,
        -0.29,
      );
    }
    pushFaceBox(details, face, along + pitch / 2 - 0.1, 1.36, 0.05, 0.34, 0.19, 2.72, "#d8c6a6");
  }
}

export function addIntersectionFacades(
  plan: FocalLandmarks,
  buildings: ReadonlyMap<string, Building>,
  details: DetailBox[],
  signs: LandmarkSign[],
) {
  restaurant(plan.tower, details, signs);
  shopRow(plan, details, signs);
  const northwest = buildings.get("building-focal-corner-nw");
  if (northwest && !northwest.hidden) bank(northwest, details, signs);
  const southeast = buildings.get("building-focal-corner-se-teal");
  if (southeast && !southeast.hidden) apartment(southeast, details);
}
