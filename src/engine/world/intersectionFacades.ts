import type { Building } from "@/world/schema";
import { cornerArc, type FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { surfaceCentroid } from "@/world/geometry";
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
import { addWesternFrontages } from "./westernFrontages";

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
  arc: ReturnType<typeof cornerArc> | FocalLandmarks["bankCorner"],
  height: number,
  fasciaColor: string,
  glass: string,
  floorHeight: number,
) {
  const { cx, cz, side, radius, heading, step, panels } = arc;
  const panelWidth = 2 * radius * Math.tan(step / 2);
  for (let i = 0; i < panels; i++) {
    const angle = heading + side * (i + 0.5) * step;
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
    if ("plinth" in arc) {
      const base = arc.plinth;
      const panel = { ...section, midX: base.cx, midZ: base.cz };
      const width = 2 * base.radius * Math.tan(step / 2);
      pushFaceBox(
        details,
        panel,
        0,
        1.32,
        base.radius - 0.2,
        base.radius - 0.03,
        width,
        2.64,
        "#234655",
      );
      pushFaceBox(details, panel, 0, 0.25, base.radius - 0.12, base.radius, width, 0.48, "#929c9d");
      if (i % 2 === 0)
        pushFaceBox(
          details,
          panel,
          0,
          1.54,
          base.radius - 0.04,
          base.radius,
          0.035,
          2.14,
          fasciaColor,
        );
    }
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
  const angle = heading + (side * Math.PI) / 4;
  const nx = Math.cos(angle);
  const nz = Math.sin(angle);
  const offset = radius + 0.16;
  const width = (offset * Math.PI) / 2;
  return {
    face: { midX: cx, midZ: cz, nx, nz, ex: -nz, ez: nx, yaw: Math.atan2(nx, nz), length: width },
    width,
    offset,
    radius: offset,
  };
}

function restaurant(
  tower: FocalLandmarks["tower"],
  details: DetailBox[],
  signs: LandmarkSign[],
  foliage: DetailBox[],
) {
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
      if (face.nx > 0.9) {
        fascia(details, signs, face, "SIK DAK FOOK", bronze, "#ffebbc");
        const cornerSign = wrapCorner(
          details,
          cornerArc(
            face.midX + (face.nz * face.length) / 2,
            face.midZ - (face.nx * face.length) / 2,
            Math.atan2(face.nz, face.nx),
            -1,
            2.12,
          ),
          4 * floorHeight,
          bronze,
          "#754033",
          floorHeight,
        );
        signs.push({
          ...cornerSign,
          height: 3.68 + floorHeight,
          rise: floorHeight * 1.91,
          poster: "lanterns",
        });
      }
      for (let i = 0; i < bays; i++) {
        const along = bay * (i - (bays - 1) / 2);
        pushFaceBox(details, face, along, 1.41, 0.02, 0.18, bay - 0.22, 2.72, "#263e45");
        pushFaceBox(details, face, along, 1.41, 0.18, 0.25, 0.09, 2.72, bronze);
        pushFaceBox(details, face, along, 2.16, 0.18, 0.27, bay - 0.22, 0.06, "#cca36d");
        pushFaceBox(details, face, along, 0.26, 0.18, 0.25, bay - 0.22, 0.24, bronze);
        pushFaceBox(details, face, along, 0.39, 0.19, 0.26, bay - 0.22, 0.026, "#cca36d");
        if (face.nz < -0.9) {
          pushFaceBox(details, face, along, 2.94, 0.02, 0.25, bay, 0.43, bronze);
          for (const side of [-1, 1]) {
            pushFaceBox(
              details,
              face,
              along + side * (bay / 2 - 0.14),
              1.4,
              0.17,
              0.26,
              0.09,
              2.73,
              bronze,
            );
          }
        }
        for (const side of [-1, 1]) {
          pushFaceBox(details, face, along + side * 0.13, 1.2, 0.2, 0.27, 0.035, 0.6, "#e4b868");
        }
      }
    }
    const first = front ? 1 : tower.sourceLevels;
    for (let floor = first; floor < levels; floor++) {
      const y = top - (levels - floor) * floorHeight;
      const terrace = front && floor >= levels - 4 && floor < levels - 1;
      const depth = terrace ? 0.88 : 0.29;
      pushFaceBox(details, face, 0, y + floorHeight - 0.17, 0, depth, face.length, 0.3, cream);
      if (terrace) {
        pushFaceBox(details, face, 0, y + 0.27, 0.68, 0.86, face.length, 0.53, cream);
        for (const h of [0.71, 0.94]) {
          pushFaceBox(details, face, 0, y + h, 0.72, 0.84, face.length, 0.06, "#897c70");
        }
        for (let post = 0; post < bays * 3; post++) {
          const along = bay * ((post + 0.5) / 3 - bays / 2);
          pushFaceBox(details, face, along, y + 0.73, 0.75, 0.81, 0.045, 0.43, "#837a69");
        }
        const planter = bay * (floor % 2 ? 1 : -1);
        addWindowBox(details, foliage, face, planter, y + 0.53, 0.56, bay * 0.85);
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

function bank(plan: FocalLandmarks, details: DetailBox[], signs: LandmarkSign[]) {
  const building = plan.bankWing.bank;
  const height = building.wallHeight;
  const pearl = "#e4e7df";
  const floors = building.levels ?? 1;
  const setback = plan.bankCorner.inset;
  for (const wall of footprintWalls(building.geometry, false)) {
    if (wall.length < 8 || (wall.nx < 0.9 && wall.nz < 0.9)) {
      pushFaceBox(details, wall, 0, height + 0.4, -0.22, 0.035, wall.length, 0.56, pearl);
      continue;
    }
    const shift = (wall.nx > 0.9 ? -setback : setback) / 2;
    const face = {
      ...wall,
      midX: wall.midX + wall.ex * shift,
      midZ: wall.midZ + wall.ez * shift,
      length: wall.length - setback,
    };
    const returnLength = setback - plan.bankCorner.plinth.inset;
    const alongCorner =
      (wall.nx > 0.9 ? 1 : -1) * ((wall.length - returnLength) / 2 - plan.bankCorner.plinth.inset);
    pushFaceBox(details, wall, alongCorner, 1.32, 0, 0.17, returnLength, 2.64, "#234655");
    pushFaceBox(details, wall, alongCorner, 0.25, 0.14, 0.2, returnLength, 0.48, "#929c9d");
    const span = face.length - 0.24;
    const cols = Math.round(span / 2.2);
    const pitch = span / cols;
    const glassHeight = height - 3.7;
    const storey = glassHeight / Math.max(1, floors - 1);
    const blue = "#174a88";
    fascia(details, signs, face, "Sacombank", "#cfdbdf", blue);
    if (face.nx > 0.9) {
      const cornerSign = wrapCorner(
        details,
        plan.bankCorner,
        height + 0.46,
        pearl,
        "#427d85",
        storey,
      );
      signs.push({
        ...cornerSign,
        width: cornerSign.width * 0.85,
        height: 3.12,
        rise: 0.8,
        title: "Sacombank",
        ground: pearl,
        ink: blue,
      });
    }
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
      for (let i = 1; i < cols - 1; i++) {
        const x = pitch * (i - (cols - 1) / 2);
        if ((level + i) % 3 === 0) {
          pushFaceBox(details, face, x, bottom + 1.13, 0.22, 0.26, pitch - 0.22, 1.53, "#528b91");
        }
      }
      pushFaceBox(details, face, 0, bottom + 0.16, 0.22, 0.26, span, 0.3, "#294d5c");
      pushFaceBox(details, face, 0, bottom + 1.94, 0.22, 0.31, span, 0.065, "#abbdb9");
    }
    for (let i = 0; i < 5; i++)
      pushFaceBox(details, face, 0, height - 0.55 + i * 0.22, 0.02, 0.43, span, 0.12, pearl);
    for (let i = 1; i < cols; i += 3) {
      const along = pitch * (i - cols / 2);
      pushFaceBox(details, face, along, height - 0.08, -0.16, 0.56, 0.32, 2, pearl);
      pushFaceBox(details, face, along, height + 0.96, -0.18, 0.58, 0.39, 0.1, "#92a6ac");
    }
    for (const side of [-1, 1]) {
      pushFaceBox(details, face, side * 0.87, 1.42, 0.16, 0.32, 1.66, 2.42, "#416571");
      pushFaceBox(details, face, side * 0.15, 1.28, 0.32, 0.4, 0.05, 0.81, pearl);
      const column = side * 1.86;
      pushFaceBox(details, face, column, 1.37, 0.14, 0.55, 0.35, 2.74, "#8d979d");
      for (const y of [0.48, 2.24]) {
        pushFaceBox(details, face, column, y, 0.14, 0.565, 0.36, 0.085, "#414d54");
      }
    }
    pushFaceBox(details, face, 0, 0.18, 0, 0.63, 4.2, 0.09, "#bdc0bc");
    pushFaceBox(details, face, 0, 0.28, 0, 0.35, 3.4, 0.12, "#a6acaa");
    pushFaceBox(details, face, 0, 2.26, 0.31, 0.4, 3.4, 0.08, pearl);
    pushFaceBox(details, face, 0, height + 0.49, -0.24, 0.46, face.length, 0.36, pearl);
  }
}

function apartment(building: Building, details: DetailBox[], foliage: DetailBox[]) {
  const floors = building.levels ?? 1;
  const floorHeight = building.wallHeight / floors;
  const walls = footprintWalls(building.geometry, false);
  const west = walls.find((wall) => wall.nx < -0.9 && wall.length >= 4)!;
  const north = walls.find((wall) => wall.ax === west.bx && wall.az === west.bz)!;
  const glass = "#385766";
  const cap = "#c6d9d5";
  const tile = "#a6c4bd";
  for (const face of walls) {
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
    const hasBalcony = face === north || face === west;
    if (face === north) {
      addShopDisplay(details, face, pitch, 0.01, pitch - 0.2);
      pushFaceBox(details, face, -pitch / 2, 1.39, 0.01, 0.09, pitch * 2 - 0.08, 2.66, "#5f423b");
    } else {
      pushFaceBox(details, face, 0, 1.39, 0.01, 0.09, face.length - 0.36, 2.66, "#5f423b");
    }
    pushFaceBox(details, face, 0, 2.98, 0.03, 0.38, face.length - 0.14, 0.44, "#8b352c");
    for (let i = 0; i <= bays; i++) {
      pushFaceBox(details, face, pitch * (i - bays / 2), 1.37, 0.04, 0.22, 0.16, 2.74, tile);
    }
    for (let floor = 1; floor < floors; floor++) {
      const base = floor * floorHeight;
      for (let i = 0; i < bays; i++) {
        const along = pitch * (i - (bays - 1) / 2);
        pushFaceBox(details, face, along, base + 1.49, 0.02, 0.08, pitch * 0.69, 1.54, "#344d58");
        if (hasBalcony && i === 0) {
          pushFaceBox(details, face, along, base + 0.45, 0, 0.08, pitch * 0.69, 0.6, glass);
        }
        if (hasBalcony && (i + floor) % 3 === 0) {
          pushFaceBox(details, face, along, base + 2.43, 0, 0.59, pitch * 0.84, 0.11, cap, -0.22);
          pushFaceBox(details, face, along, base + 2.32, 0.52, 0.59, pitch * 0.84, 0.14, tile);
        }
      }
      if (!hasBalcony) {
        for (let i = 0; i < bays; i++) {
          const x = pitch * (i - (bays - 1) / 2);
          for (const side of [-1, 1]) {
            pushFaceBox(
              details,
              face,
              x + side * pitch * 0.36,
              base + 1.49,
              0,
              0.17,
              0.09,
              1.76,
              tile,
            );
            pushFaceBox(
              details,
              face,
              x,
              base + 1.49 + side * 0.85,
              0,
              0.24,
              pitch * 0.76,
              0.11,
              cap,
            );
          }
        }
        continue;
      }
      pushFaceBox(details, face, 0, base + 0.12, 0, 0.65, face.length, 0.2, "#e6dfcb");
      pushFaceBox(details, face, 0, base + 0.64, 0.49, 0.6, face.length, 0.82, glass);
      pushFaceBox(details, face, 0, base + 1.08, 0.46, 0.65, face.length, 0.085, cap);
      for (let i = 0; i <= bays; i++) {
        pushFaceBox(
          details,
          face,
          pitch * (i - bays / 2),
          base + 0.64,
          0.58,
          0.63,
          0.046,
          0.86,
          "#89aab1",
        );
      }
      if (floor % 2 && face === north) {
        addWindowBox(details, foliage, face, (floor - 2) * pitch, base + 1.12, 0.54, pitch * 0.78);
      }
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

  const start = Math.atan2(west.nz, west.nx);
  const turn = Math.atan2(
    west.nx * north.nz - west.nz * north.nx,
    west.nx * north.nx + west.nz * north.nz,
  );
  const step = turn / 5;
  const segment = 2 * Math.tan(step / 2);
  for (let i = 0; i < 5; i++) {
    const angle = start + (i + 0.5) * step;
    const nx = Math.cos(angle);
    const nz = Math.sin(angle);
    const arc = {
      midX: west.bx,
      midZ: west.bz,
      nx,
      nz,
      ex: -nz,
      ez: nx,
      yaw: Math.atan2(nx, nz),
      length: segment,
    };
    for (let floor = 1; floor < floors; floor++) {
      const base = floor * floorHeight;
      pushFaceBox(details, arc, 0, base + 0.12, 0, 0.65, segment * 0.65, 0.2, "#e6dfcb");
      pushFaceBox(details, arc, 0, base + 0.64, 0.49, 0.6, segment * 0.6, 0.82, glass);
      pushFaceBox(details, arc, 0, base + 1.08, 0.46, 0.65, segment * 0.65, 0.085, cap);
    }
  }
  const roof = building.wallHeight;
  for (const face of [north, west]) {
    for (const h of [1.02, 1.35]) {
      pushFaceBox(details, face, 0, roof + h, -0.2, -0.13, face.length, 0.065, cap);
    }
    const posts = Math.ceil(face.length / 1.25);
    for (let i = 0; i <= posts; i++) {
      pushFaceBox(
        details,
        face,
        (i / posts - 0.5) * (face.length - 0.25),
        roof + 1.12,
        -0.2,
        -0.13,
        0.06,
        0.51,
        "#475e64",
      );
    }
  }
  const canopyWidth = north.length * 0.87;
  for (const side of [-1, 1]) {
    const along = side * (canopyWidth / 2 - 0.12);
    for (const depth of [0.35, 2.85]) {
      pushFaceBox(details, north, along, roof + 1.31, -depth, -depth + 0.12, 0.12, 2.62, "#44585b");
    }
    pushFaceBox(details, north, along, roof + 2.55, -3.06, -0.07, 0.14, 0.15, cap);
  }
  for (let i = 0; i < 7; i++) {
    const out = -3.1 + i * 0.44;
    pushFaceBox(
      details,
      north,
      0,
      roof + 2.68,
      out,
      out + 0.42,
      canopyWidth,
      0.11,
      i % 2 ? "#d5dfd5" : "#becac6",
    );
  }
}

function redShop(building: Building, details: DetailBox[], foliage: DetailBox[]) {
  const front = resolveOutwardFace(building.geometry, 0, -1)!;
  const span = front.length * 0.91;
  const trim = "#f6e8ce";
  const pitch = building.wallHeight / building.levels!;
  addShopDisplay(details, front, -span * 0.16, 0.01, span * 0.65);
  pushFaceBox(details, front, span * 0.33, 1.3, 0, 0.12, span * 0.31, 2.55, "#334b4f");
  pushFaceBox(details, front, span * 0.23, 1.15, 0.13, 0.22, 0.05, 0.53, trim);
  pushFaceBox(details, front, 0, 2.96, 0, 0.64, span, 0.38, "#d7aa6a");
  const sideWall = resolveOutwardFace(building.geometry, 1, 0)!;
  const rear = resolveOutwardFace(building.geometry, 0, 1)!;
  for (let level = 1; level < building.levels!; level++) {
    const base = level * pitch;
    for (const face of [sideWall, rear]) {
      const count = Math.floor(face.length / 3);
      for (let i = 0; i < count; i++) {
        const along = ((i + 0.5) / count - 0.5) * face.length;
        pushFaceBox(details, face, along, base + 1.45, 0, 0.075, 1.16, 1.42, "#44606a");
        pushFaceBox(details, face, along, base + 2.22, 0, 0.26, 1.42, 0.12, trim);
        pushFaceBox(details, face, along, base + 0.7, 0, 0.17, 1.3, 0.09, trim);
      }
      pushFaceBox(details, face, 0, base, 0, 0.11, face.length, 0.13, "#b17555");
    }
    for (const side of [-1, 1]) {
      pushFaceBox(
        details,
        front,
        side * span * 0.24,
        base + 1.41,
        0,
        0.085,
        span * 0.44,
        1.54,
        "#58727e",
      );
    }
    for (const x of [-0.47, 0, 0.47]) {
      pushFaceBox(details, front, x * span, base + 1.41, 0, 0.17, 0.085, 1.68, trim);
    }
    for (const h of [0.58, 2.24]) {
      pushFaceBox(details, front, 0, base + h, 0, 0.23, span, 0.13, trim);
    }
    if (level === 1) {
      pushFaceBox(details, front, 0, base + 0.48, 0, 0.64, span, 0.14, trim);
      addWindowBox(details, foliage, front, 0, base + 0.55, 0.4, span * 0.84);
    }
  }
  for (let i = 0; i < 3; i++) {
    pushFaceBox(details, front, 0, building.wallHeight - 0.45 + i * 0.31, 0, 0.2, span, 0.21, trim);
  }
}

export function addIntersectionFacades(
  plan: FocalLandmarks,
  buildings: ReadonlyMap<string, Building>,
  details: DetailBox[],
  signs: LandmarkSign[],
  foliage: DetailBox[],
) {
  restaurant(plan.tower, details, signs, foliage);
  addWesternFrontages(plan, details, signs, foliage);
  bank(plan, details, signs);
  const southeast = buildings.get("building-focal-corner-se-teal");
  if (southeast && !southeast.hidden) apartment(southeast, details, foliage);
  const red = buildings.get("building-focal-corner-se-red");
  if (red && !red.hidden) redShop(red, details, foliage);
}
