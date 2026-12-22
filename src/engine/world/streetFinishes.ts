import * as THREE from "three";
import { SHELTER, type TrafficIsland } from "@/world/enrichment/boulevard";
import { EAST_BANK_FRONT, EAST_GLASS_FRONT } from "@/world/enrichment/frontageAlignment";
import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import type { WorldData } from "@/world/schema";
import { FOCAL_HOME_ID } from "@/world/homeNeighborhood";
import { addHomeEntrance, type FocalHome } from "./focalHome";
import {
  entranceTrim,
  pushFaceBox,
  resolveEastRowFace,
  resolveOutwardFace,
  type FaceFrame,
  type DetailBox,
} from "./focalDetails";
import {
  getCachedRaisedSidewalkElevationIndex,
  sampleRaisedSidewalkElevation,
} from "./streetStyling";

type Disposable = { dispose(): void };

function drain(details: DetailBox[], face: FaceFrame, along: number, out: number, y: number) {
  const rim = "#646c6a";
  pushFaceBox(details, face, along, y + 0.004, out - 0.15, out + 0.15, 0.66, 0.008, "#343e3f");
  for (const side of [-1, 1]) {
    const edge = out + side * 0.135;
    pushFaceBox(details, face, along, y + 0.009, edge - 0.015, edge + 0.015, 0.66, 0.01, rim);
  }
  for (let i = -5; i <= 5; i++) {
    pushFaceBox(
      details,
      face,
      along + i * 0.06,
      y + 0.009,
      out - 0.12,
      out + 0.12,
      0.029,
      0.01,
      i % 3 === 0 ? "#757d79" : rim,
    );
  }
}

function shelterFinish(island: TrafficIsland, details: DetailBox[], glass: DetailBox[]) {
  const { face, stop } = island;
  const deck = SHELTER.deck;
  const start = stop - 4.4;
  const width = island.width - 0.13;
  for (let i = 0; i <= 16; i++) {
    pushFaceBox(
      details,
      face,
      start + i * 0.55,
      deck + 0.002,
      -width / 2,
      width / 2,
      0.012,
      0.004,
      "#948f82",
    );
  }
  for (const n of [-0.95, -0.4, 0.15, 0.7]) {
    pushFaceBox(details, face, stop, deck + 0.002, n, n + 0.012, 8.8, 0.004, "#a49d91");
  }
  for (let i = -7; i <= 7; i++) {
    const at = stop + i * 0.42;
    pushFaceBox(details, face, at, deck + 0.004, 0.72, 0.93, 0.407, 0.008, "#daa845");
    for (const n of [0.76, 0.84]) {
      pushFaceBox(details, face, at, deck + 0.011, n, n + 0.039, 0.34, 0.01, "#edc670");
    }
  }
  for (const side of [-1, 1]) {
    drain(details, face, stop + side * 3.91, 0.98, deck);
    const post = stop + side * SHELTER.post.offset;
    for (const y of [0.58, 2.41]) {
      pushFaceBox(details, face, post, y, -0.92, -0.68, 0.19, 0.065, "#506564");
      pushFaceBox(details, face, post, y, -0.68, -0.66, 0.033, 0.033, "#c0c9c2");
    }
  }
  for (let i = 0; i < 2; i++) {
    const at = stop + SHELTER.bench.center + (i - 0.5) * 1.48;
    pushFaceBox(glass, face, at, deck + 1.56, -0.8, -0.8, 1.42, 1.83, "#c7e5e2");
    for (const y of [1.37, 1.43]) {
      pushFaceBox(details, face, at, y, -0.792, -0.785, 1.39, 0.018, "#b4c9bb");
    }
  }
  for (let i = -3; i <= 3; i++) {
    pushFaceBox(details, face, stop + i * 0.62, deck + 2.735, -1.1, 1, 0.045, 0.055, "#8a9e9d");
  }
}

export function addStreetFinishes(
  world: WorldData,
  plan: FocalLandmarks,
  group: THREE.Group,
  details: DetailBox[],
  lamps: DetailBox[],
  disposables: Disposable[],
  home: FocalHome | null,
) {
  const glass: DetailBox[] = [];
  const index = getCachedRaisedSidewalkElevationIndex(world);
  const surfaceAt = (face: FaceFrame, along: number, out: number) => {
    const x = face.midX + face.ex * along + face.nx * out;
    const z = face.midZ + face.ez * along + face.nz * out;
    const height = sampleRaisedSidewalkElevation(index, x, z);
    return height == null ? 0.036 : height + 0.005;
  };
  for (const island of plan.boulevard) shelterFinish(island, details, glass);
  for (const [id, building] of plan.easternRow) {
    if (id === plan.northeast.localId) continue;
    const face = resolveEastRowFace(building)!;
    const span = face.length;
    if (id === FOCAL_HOME_ID) {
      if (home?.front) {
        addHomeEntrance(home.front, surfaceAt(home.front, 0, 0.32), details, lamps);
      }
    } else {
      entranceTrim(face, details, surfaceAt(face, 0, 0.32), span - 0.09);
    }
    const at = -span * 0.34;
    drain(details, face, at, 1.69, surfaceAt(face, at, 1.69));
    if (id === EAST_BANK_FRONT || id === EAST_GLASS_FRONT) {
      const bays = id === EAST_BANK_FRONT ? 6 : 4;
      const pitch = (span - 0.1) / bays;
      for (let i = 0; i < bays; i++) {
        const x = (i - (bays - 1) / 2) * pitch;
        pushFaceBox(glass, face, x, 1.35, 0.145, 0.145, pitch - 0.08, 1.88, "#98c4be");
        pushFaceBox(details, face, x, 1.08, 0.15, 0.16, pitch - 0.09, 0.035, "#b6c3b9");
        pushFaceBox(lamps, face, x, 2.485, 0.27, 0.35, pitch * 0.65, 0.025, "#ffdfa1");
      }
    }
    if (id === "building-focal-north-awning") {
      const bay = Math.min(span * 0.88, 6.8) * 0.46;
      pushFaceBox(glass, face, bay * 0.5, 1.36, 0.293, 0.293, bay - 0.05, 2.08, "#a7cfca");
      for (let i = 0; i < 3; i++) {
        const centre = (bay * (i + 0.5)) / 3;
        pushFaceBox(lamps, face, centre, 2.39, 0.19, 0.25, bay * 0.28, 0.024, "#ffd598");
      }
    }
  }
  const face = resolveOutwardFace(plan.portal.geometry, 1, 0)!;
  const leaf = face.length * 0.14;
  for (const side of [-1, 1]) {
    pushFaceBox(glass, face, (side * leaf) / 2, 1.53, 0.05, 0.05, leaf - 0.09, 1.92, "#c3d9cb");
    const x = side * face.length * 0.37;
    for (let i = 0; i < 7; i++) {
      pushFaceBox(details, face, x, 0.53 + 0.34 * i, 0.037, 0.095, 0.135, 0.018, "#9b7e59");
    }
    drain(
      details,
      face,
      side * face.length * 0.39,
      1.68,
      surfaceAt(face, side * face.length * 0.39, 1.68),
    );
  }
  for (let i = -4; i <= 4; i++) {
    pushFaceBox(details, face, i * 0.49, 3.23, 0.42, 1.56, 0.037, 0.05, "#a2723d");
  }
  const geometry = new THREE.PlaneGeometry(1, 1);
  const material = new THREE.MeshPhongMaterial({
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
    shininess: 85,
    specular: 0xdcece9,
    side: THREE.DoubleSide,
    forceSinglePass: true,
  });
  const panels = new THREE.InstancedMesh(geometry, material, glass.length);
  const matrix = new THREE.Matrix4();
  const scale = new THREE.Vector3();
  const tint = new THREE.Color();
  glass.forEach((item, i) => {
    matrix
      .makeRotationY(item.yaw)
      .scale(scale.set(item.sx, item.sy, 1))
      .setPosition(item.x, item.y, item.z);
    panels.setMatrixAt(i, matrix);
    panels.setColorAt(i, tint.set(item.color));
  });
  panels.name = "focal-streetscape:glazing";
  panels.raycast = () => {};
  panels.userData["nonPickable"] = true;
  group.add(panels);
  disposables.push(panels, geometry, material);
  return (night: boolean) => {
    material.opacity = night ? 0.18 : 0.28;
    material.emissive.setHex(night ? 0x412710 : 0);
  };
}
