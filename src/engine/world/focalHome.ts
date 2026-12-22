import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { FOCAL_HOME_ID } from "@/world/homeNeighborhood";
import type { Building, WorldData } from "@/world/schema";
import {
  addWallAcUnit,
  entranceTrim,
  pointOnFace,
  pushFaceBox,
  resolveEastRowFace,
  resolveOutwardFace,
  type DetailBox,
  type FaceFrame,
} from "./focalDetails";
import type { EntranceLight } from "./landmarkSigns";

export interface FocalHome {
  shell: Building;
  front: FaceFrame | null;
  light: EntranceLight | null;
}

export function planFocalHome(
  world: WorldData,
  landmarks: FocalLandmarks | null,
): FocalHome | null {
  const buildings = (landmarks?.streetWorld ?? world).buildings;
  const shell = buildings.find((building) => building.localId === FOCAL_HOME_ID);
  if (!shell || shell.hidden) return null;
  const front = resolveEastRowFace(shell);
  return {
    shell,
    front,
    light: front ? { face: front, width: front.length, offset: 0.31 } : null,
  };
}

// Walking positions follow the pavement even where the shell is set back further.
export function homeWalkAnchors(pavement: FaceFrame, front: FaceFrame) {
  return {
    gate: pointOnFace(front, 0.68, 0.15),
    stop: pointOnFace(pavement, 0, 1.29),
    approach: pointOnFace(pavement, 0, 1.52),
  };
}

export function addHomeEntrance(
  face: FaceFrame,
  sill: number,
  details: DetailBox[],
  lamps: DetailBox[],
) {
  const span = face.length;
  entranceTrim(face, details, sill, span - 0.09);
  pushFaceBox(details, face, 0, 3.235, 0.18, 0.37, 0.96, 0.064, "#5c6563");
  pushFaceBox(lamps, face, 0, 3.195, 0.21, 0.33, 0.82, 0.025, "#ffe5b2");
  for (const side of [-1, 1]) {
    const jamb = side * (span / 2 - 0.22);
    for (const y of [0.58, 1.52, 2.57]) {
      pushFaceBox(details, face, jamb, y, 0.14, 0.167, 0.183, 0.079, "#53605d");
      pushFaceBox(details, face, jamb, y, 0.165, 0.189, 0.034, 0.115, "#9a9b8c");
    }
  }
}

export function addHomeDetails({ shell, front }: FocalHome, details: DetailBox[]) {
  if (front) {
    const span = front.length - 0.22;
    const height = shell.parts?.[0]?.wallHeight ?? shell.wallHeight;
    const seam = "#657679";
    const frame = "#c4c7bb";
    for (const side of [-1, 1]) {
      pushFaceBox(
        details,
        front,
        side * span * 0.25,
        1.49,
        0.01,
        0.13,
        span / 2 - 0.04,
        2.92,
        "#758584",
      );
      pushFaceBox(details, front, side * 0.12, 1.16, 0.13, 0.21, 0.04, 0.37, "#3c4d50");
      pushFaceBox(details, front, (side * span) / 2, 1.62, 0, 0.2, 0.15, 3.24, frame);
    }
    for (let i = -9; i <= 9; i++) {
      pushFaceBox(details, front, (i * span) / 20, 1.5, 0.13, 0.15, 0.038, 2.86, seam);
    }
    for (const y of [0.22, 2.82, 3.17]) {
      pushFaceBox(details, front, 0, y, 0, 0.17, span, 0.085, seam);
    }
    pushFaceBox(details, front, 0, 3.34, 0, 0.42, span + 0.24, 0.15, frame);
    for (let i = 0; i < 6; i++) {
      pushFaceBox(
        details,
        front,
        0,
        height - 1.3 + i * 0.16,
        0,
        0.12,
        span * 0.87,
        0.12,
        seam,
        0.26,
      );
    }
    pushFaceBox(details, front, 0, height - 0.12, 0, 0.23, span + 0.16, 0.21, frame);
  }

  const homeRearPart = shell.parts?.[1];
  if (homeRearPart) {
    const southWall = resolveOutwardFace(homeRearPart.geometry, 0, 1);
    if (southWall) {
      const wallSpan = southWall.length * 0.88;
      pushFaceBox(details, southWall, 0, 3.55, 0.01, 0.14, wallSpan, 0.16, "#d9cfc0");
      for (const along of [-4.2, -0.6, 3.0]) {
        pushFaceBox(details, southWall, along, 5.2, 0.01, 0.08, 1.9, 0.95, "#314046");
        pushFaceBox(details, southWall, along, 5.75, 0.02, 0.22, 2.05, 0.12, "#e6dfd2");
      }
      addWallAcUnit(details, southWall, -2.4, 4.25);
      addWallAcUnit(details, southWall, 1.2, 4.25);
    }
  }
}
