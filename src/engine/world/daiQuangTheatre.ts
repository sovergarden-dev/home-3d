import * as THREE from "three";
import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import type { UrbanInfillPlan } from "@/world/enrichment/planUrbanInfill";
import { createTheatreShell } from "./theatreShell";
import { pushFaceBox, resolveOutwardFace, type DetailBox } from "./focalDetails";
import type { LandmarkSign } from "./landmarkSigns";

function addAuditorium({ hall, vaultRise }: FocalLandmarks, details: DetailBox[]) {
  const { x, z, width, depth, height } = hall;
  const half = depth / 2;
  const radius = (half * half + vaultRise * vaultRise) / (2 * vaultRise);
  const angle = Math.asin(half / radius);
  const profile = new THREE.Shape();
  profile.moveTo(-half, 0);
  profile.lineTo(half, 0);
  const segments = 18;
  const pitch = (2 * angle) / segments;
  for (let i = 0; i <= segments; i++) {
    const theta = angle - i * pitch;
    profile.lineTo(radius * Math.sin(theta), height + vaultRise - radius * (1 - Math.cos(theta)));
  }
  profile.closePath();
  for (const side of [-1, 1]) {
    const front = resolveOutwardFace(hall.footprint, side, 0)!;
    pushFaceBox(details, front, 0, 0.38, 0, 0.13, depth, 0.76, "#9f8e74");
    pushFaceBox(details, front, 0, height, 0, 0.28, depth, 0.28, "#f1dfc4");
    for (let i = -5; i <= 5; i++) {
      const ventHeight = 1.44 - Math.abs(i) * 0.15;
      pushFaceBox(
        details,
        front,
        i * 0.47,
        height + 0.4 + ventHeight / 2,
        0,
        0.12,
        0.3,
        ventHeight,
        "#654a39",
      );
    }
    for (const sign of [-1, 1]) {
      const along = sign * depth * 0.34;
      pushFaceBox(details, front, along, 1.53, 0, 0.08, 2.5, 3.06, "#50605d");
      pushFaceBox(details, front, along, 3.26, 0, 0.76, 3, 0.16, "#f1dfc4");
      for (let i = -2; i <= 2; i++)
        pushFaceBox(details, front, along + i * 0.47, 5.54, 0, 0.18, 0.26, 2.4, "#695446");
    }
  }
  const chord = 2 * radius * Math.sin(pitch / 2);
  for (let i = 0; i < segments; i++) {
    const theta = -angle + (i + 0.5) * pitch;
    const arcRadius = radius * Math.cos(pitch / 2) + 0.045;
    const y = height + vaultRise - radius + arcRadius * Math.cos(theta);
    const centerZ = z + arcRadius * Math.sin(theta);
    for (let bay = 0; bay <= 6; bay++) {
      details.push({
        x: x + width * (bay / 6 - 0.5),
        y,
        z: centerZ,
        sx: 0.15,
        sy: 0.13,
        sz: chord + 0.03,
        tiltX: theta,
        yaw: 0,
        color: "#784436",
      });
    }
  }
  details.push({
    x,
    y: height + vaultRise + 0.23,
    z,
    sx: width * 0.66,
    sy: 0.5,
    sz: 1.34,
    yaw: 0,
    color: "#594b42",
  });
  details.push({
    x,
    y: height + vaultRise + 0.56,
    z,
    sx: width * 0.69,
    sy: 0.18,
    sz: 1.7,
    yaw: 0,
    color: "#b46a4d",
  });
  for (const side of [-1, 1]) {
    const wallZ = z + side * half;
    details.push({
      x,
      y: height - 0.1,
      z: wallZ,
      sx: width + 0.24,
      sy: 0.24,
      sz: 0.5,
      yaw: 0,
      color: "#e5d6bb",
    });
    for (let bay = 0; bay <= 6; bay++) {
      const column = x + (width - 0.42) * (bay / 6 - 0.5);
      details.push({
        x: column,
        y: height / 2,
        z: wallZ,
        sx: 0.42,
        sy: height,
        sz: 0.42,
        yaw: 0,
        color: "#c6a784",
      });
      if (bay < 6) {
        details.push({
          x: column + width / 12,
          y: height - 1.45,
          z: wallZ,
          sx: 2.7,
          sy: 1.12,
          sz: 0.16,
          yaw: 0,
          color: "#48575a",
        });
        details.push({
          x: column + width / 12,
          y: height - 0.8,
          z: wallZ,
          sx: 3,
          sy: 0.16,
          sz: 0.64,
          yaw: 0,
          color: "#f1dfc4",
        });
      }
    }
  }
  return profile;
}

function addAdjacentShops(
  portal: FocalLandmarks["portal"],
  infill: UrbanInfillPlan,
  details: DetailBox[],
) {
  const [x, z] = portal.facadeFrontCenter;
  for (const item of infill.items) {
    if (item.roadId !== portal.roadId || portal.matches(item)) continue;
    const [shopX, shopZ] = item.facadeFrontCenter;
    if (Math.hypot(shopX - x, shopZ - z) > (item.width + portal.width) / 2 + 0.5) continue;
    const neighbor = resolveOutwardFace(item.geometry, 1, 0);
    if (!neighbor) continue;
    const width = neighbor.length;
    const paint = item.center[1] > portal.center[1] ? "#a54937" : "#307268";
    pushFaceBox(details, neighbor, 0, 1.28, 0.01, 0.08, width * 0.8, 2.45, "#52605e");
    pushFaceBox(details, neighbor, 0, 2.91, 0.02, 0.34, width * 0.96, 0.68, paint);
    for (let floor = 1; floor < item.floors; floor++) {
      const level = (floor * item.heightMetres) / item.floors;
      for (const side of [-1, 1]) {
        pushFaceBox(
          details,
          neighbor,
          side * width * 0.21,
          level + 1.52,
          0.01,
          0.08,
          width * 0.32,
          1.52,
          "#40565c",
        );
      }
      pushFaceBox(details, neighbor, 0, level + 0.1, 0, 0.68, width * 0.96, 0.18, "#e6d7bc");
      pushFaceBox(details, neighbor, 0, level + 0.9, 0.53, 0.67, width * 0.94, 0.085, paint);
      for (let i = -6; i <= 6; i++)
        pushFaceBox(
          details,
          neighbor,
          i * width * 0.075,
          level + 0.52,
          0.54,
          0.6,
          0.05,
          0.78,
          paint,
        );
    }
    pushFaceBox(details, neighbor, 0, item.heightMetres, 0, 0.36, width, 0.22, "#efddbd");
  }
}

function addMarquee(
  plan: FocalLandmarks,
  infill: UrbanInfillPlan | null | undefined,
  details: DetailBox[],
  signs: LandmarkSign[],
  bulbs: DetailBox[],
) {
  const { portal } = plan;
  const face = resolveOutwardFace(portal.geometry, 1, 0)!;
  const rear = resolveOutwardFace(portal.geometry, -1, 0)!;
  if (infill) addAdjacentShops(portal, infill, details);

  const span = face.length;
  const brass = "#e8ba61";
  const bronze = "#805125";
  const enamel = "#672d31";
  const panel = (
    along: number,
    y: number,
    from: number,
    to: number,
    w: number,
    h: number,
    color: string,
  ) => pushFaceBox(details, face, along, y, from, to, w, h, color);
  panel(0, 1.64, 0, 0.015, span * 0.84, 3.28, "#283335");
  panel(0, 5.9, 0.19, 0.36, span * 0.87, 4.8, brass);
  const leaf = span * 0.14;
  const stile = 0.085;
  const pane = leaf - stile;
  const glassFront = 0.045;
  panel(0, 1.61, 0.015, 0.095, stile, 3.22, bronze);
  panel(0, 0.265, 0.015, portal.trimDepth, 2 * leaf + stile, 0.03, "#bfa985");
  for (const side of [-1, 1]) {
    panel(side * span * 0.44, 4.6, 0.01, 0.175, 0.38, 9.2, brass);
    panel(side * span * 0.44, 4.65, 0.175, portal.trimDepth, 0.12, 8.65, "#ffebad");
    panel(side * span * 0.34, 1.6, 0.015, 0.095, 0.11, 3.2, brass);
    const jamb = side * leaf;
    const center = jamb / 2;
    panel(jamb, 1.61, 0.015, 0.095, stile, 3.22, bronze);
    panel(center, 1.54, 0.015, glassFront, pane, 1.98, "#345358");
    panel(center, 0.42, 0.015, 0.09, pane, 0.28, bronze);
    panel(center, 0.53, 0.09, 0.105, pane, 0.035, brass);
    panel(center, 2.51, glassFront, 0.09, pane, 0.065, bronze);
    for (const y of [0.62, 2.21]) panel(jamb, y, 0.095, 0.141, 0.045, 0.15, brass);
    const grip = side * 0.12;
    for (const y of [1.14, 1.58]) {
      panel(grip, y, glassFront, 0.075, 0.094, 0.094, bronze);
      panel(grip, y, 0.075, 0.147, 0.036, 0.036, brass);
    }
    panel(grip, 1.36, 0.14, 0.18, 0.042, 0.52, brass);
    const along = side * span * 0.24;
    panel(along, 1.55, 0.015, 0.155, 0.93, 1.52, enamel);
    panel(along, 1.55, 0.155, 0.195, 0.86, 1.42, "#f0c179");
    signs.push({
      face: { ...face, midX: face.midX + along * face.ex, midZ: face.midZ + along * face.ez },
      height: 1.55,
      offset: 0.22,
      width: 0.79,
      rise: 1.31,
      poster: side > 0 ? "moon" : "sunset",
    });
  }
  panel(0, 2.58, 0.015, 0.125, span * 0.84, 0.085, bronze);
  for (const bay of [-1, 0, 1]) {
    const along = bay * span * 0.32;
    panel(along, 3.17, 0.68, 1.18, 0.54, 0.065, bronze);
    panel(along, 3.13, 0.73, 1.13, 0.44, 0.025, brass);
    pushFaceBox(bulbs, face, along, 3.11, 0.77, 1.09, 0.36, 0.025, "#ffedb4");
  }
  for (let i = -3; i <= 3; i++) {
    pushFaceBox(bulbs, face, i * span * 0.112, 2.88, 0.025, 0.055, span * 0.097, 0.37, "#e5ac5d");
  }
  panel(0, 0.21, 0.02, portal.trimDepth, span * 0.9, 0.08, "#b8a792");
  for (let i = -7; i <= 7; i++) {
    pushFaceBox(bulbs, face, (i * span) / 16, 3.56, 1.52, 1.6, 0.11, 0.115, "#fff2b7");
  }
  for (const side of [-1, 1]) {
    for (let i = 0; i < 3; i++)
      pushFaceBox(
        bulbs,
        face,
        side * span * (0.24 + i * 0.045),
        7.36,
        0.36,
        0.48,
        0.08,
        1.43 - i * 0.27,
        "#ffde8a",
      );
  }
  for (let tier = 0; tier < 3; tier++)
    panel(0, 8.45 + tier * 0.42, 0.15, 0.44, span * (0.86 - tier * 0.18), 0.43, brass);
  for (let i = -2; i <= 2; i++)
    panel(i * 0.36, 7.66, 0.37, 0.54, 0.17, 2.1 - Math.abs(i) * 0.45, bronze);
  panel(0, 5.68, 0.36, 0.46, span * 0.83, 1.52, enamel);
  signs.push({
    face,
    height: 5.68,
    offset: 0.48,
    width: span * 0.82,
    rise: 1.42,
    title: "ĐẠI QUANG",
    lightEntrance: true,
    ink: "#ffedac",
    ground: enamel,
  });
  signs.push({
    face,
    height: 4.31,
    offset: 0.38,
    width: span * 0.79,
    rise: 0.67,
    title: "C I N E M A",
    ink: "#5c3628",
    ground: "#f5d987",
  });
  return { face, rear, needsBody: !infill?.items.some(portal.matches) };
}

export function addDaiQuangTheatre(
  plan: FocalLandmarks,
  infill: UrbanInfillPlan | null | undefined,
  details: DetailBox[],
  signs: LandmarkSign[],
  bulbs: DetailBox[],
  disposables: { dispose(): void }[],
) {
  const profile = addAuditorium(plan, details);
  for (const wing of [plan.lobby, plan.service]) {
    const { x, z, width, depth, height } = wing;
    const south = resolveOutwardFace(wing.footprint, 0, 1)!;
    const bays = Math.max(1, Math.floor(width / 3.5));
    const bayWidth = width / bays;
    for (let i = 0; i < bays; i++) {
      const along = (i - (bays - 1) / 2) * bayWidth;
      pushFaceBox(
        details,
        south,
        along,
        1.42,
        0,
        0.08,
        bayWidth * 0.76,
        2.72,
        i % 2 ? "#41615c" : "#626866",
      );
      pushFaceBox(details, south, along, 3.15, 0, 0.15, bayWidth * 0.76, 0.38, "#4c4845");
    }
    for (let i = 1; i < width; i += 1.3) {
      details.push({
        x: x - width / 2 + i,
        y: height + 0.18,
        z,
        sx: 0.075,
        sy: 0.08,
        sz: depth + 0.28,
        yaw: 0,
        color: "#a2abaa",
      });
    }
  }
  const entrance = addMarquee(plan, infill, details, signs, bulbs);
  return createTheatreShell(plan, profile, entrance, disposables);
}
