import * as THREE from "three";
import { resolveTrafficSignalPhase, type TrafficSignalPhase } from "@/engine/life/simulation";
import { surfaceCentroid } from "@/world/geometry";
import type { SurfaceGeometry, WorldData } from "@/world/schema";
import { YARD_FRONTAGES, type FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import type { UrbanInfillPlan } from "@/world/enrichment/planUrbanInfill";
import { addDaiQuangTheatre } from "./daiQuangTheatre";
import { addIntersectionFacades } from "./intersectionFacades";
import { addBoulevard } from "./boulevardMeshes";
import { buildStreetTrees, type StreetTree } from "./streetTrees";
import {
  addEasternFrontages,
  EAST_BANK_FRONT,
  EAST_BANK_REAR,
  EAST_GLASS_FRONT,
} from "./easternFrontages";
import { addLandmarkSigns, type LandmarkSign } from "./landmarkSigns";
import {
  createSignCanvasTexture,
  pushFaceBox,
  resolveOutwardFace,
  type DetailBox,
  type FaceFrame,
} from "./focalDetails";
import { assessWallHeight } from "@/world/wallHeight";

export const HANDCRAFTED_FOCAL_BUILDING_IDS = new Set([
  "building-focal-home",
  "building-focal-corner-ne",
  "building-focal-north-orange",
  "building-focal-north-awning",
  "building-focal-corner-se-teal",
  "building-focal-corner-se-red",
  "building-focal-corner-sw",
  "building-focal-corner-nw",
  ...YARD_FRONTAGES,
  EAST_BANK_REAR,
  EAST_GLASS_FRONT,
  EAST_BANK_FRONT,
  "building-focal-east-a093f2f1",
  "building-focal-east-c10f630e",
]);

const CUSTOM_PERIMETER_FRONTS = new Set([
  "building-focal-corner-sw",
  "building-focal-corner-nw",
  "building-focal-corner-se-red",
  EAST_BANK_FRONT,
  EAST_BANK_REAR,
  EAST_GLASS_FRONT,
]);

type Disposable = { dispose: () => void };

interface LanternItem {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  color: string;
}

export interface FocalStreetscapeBundle {
  group: THREE.Group;
  theatre: THREE.Mesh | null;
  streetTrees: THREE.Group | null;
  setNight: (night: boolean) => void;
  setInspecting: (inspecting: boolean) => void;
  setTrafficSignal: (phase: TrafficSignalPhase) => void;
}

function buildDetailInstancedMesh(
  name: string,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  items: readonly DetailBox[],
) {
  const mesh = new THREE.InstancedMesh(geometry, material, items.length);
  mesh.name = name;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.raycast = () => {};
  mesh.userData["nonPickable"] = true;

  const dummy = new THREE.Object3D();
  const euler = new THREE.Euler(0, 0, 0, "YXZ");
  const colorCache = new Map<string, THREE.Color>();
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    euler.set(item.tiltX ?? 0, item.yaw, 0, "YXZ");
    dummy.position.set(item.x, item.y, item.z);
    dummy.quaternion.setFromEuler(euler);
    dummy.scale.set(item.sx, item.sy, item.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);

    let color = colorCache.get(item.color);
    if (!color) {
      color = new THREE.Color(item.color);
      colorCache.set(item.color, color);
    }
    mesh.setColorAt(i, color);

    const halfXZ = (item.sx + item.sz) * 0.55;
    const halfY = (item.sy + item.sz) * 0.55;
    minX = Math.min(minX, item.x - halfXZ);
    maxX = Math.max(maxX, item.x + halfXZ);
    minY = Math.min(minY, item.y - halfY);
    maxY = Math.max(maxY, item.y + halfY);
    minZ = Math.min(minZ, item.z - halfXZ);
    maxZ = Math.max(maxZ, item.z + halfXZ);
  }

  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  const bounds = new THREE.Box3(
    new THREE.Vector3(minX, minY, minZ),
    new THREE.Vector3(maxX, maxY, maxZ),
  );
  mesh.boundingBox = bounds;
  mesh.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
  return mesh;
}

function buildLanternInstancedMesh(
  items: readonly LanternItem[],
  disposables: Disposable[],
): { mesh: THREE.InstancedMesh; material: THREE.MeshLambertMaterial } {
  const geo = new THREE.SphereGeometry(0.5, 6, 4);
  const material = new THREE.MeshLambertMaterial({
    color: "#ffffff",
    emissive: "#ff7b29",
    emissiveIntensity: 0.4,
  });
  const mesh = new THREE.InstancedMesh(geo, material, items.length);
  mesh.name = "focal-streetscape:lanterns";
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.raycast = () => {};
  mesh.userData["nonPickable"] = true;

  const dummy = new THREE.Object3D();
  const colorCache = new Map<string, THREE.Color>();
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    dummy.position.set(item.x, item.y, item.z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(item.sx, item.sy, item.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);

    let color = colorCache.get(item.color);
    if (!color) {
      color = new THREE.Color(item.color);
      colorCache.set(item.color, color);
    }
    mesh.setColorAt(i, color);

    minX = Math.min(minX, item.x - item.sx);
    maxX = Math.max(maxX, item.x + item.sx);
    minY = Math.min(minY, item.y - item.sy);
    maxY = Math.max(maxY, item.y + item.sy);
    minZ = Math.min(minZ, item.z - item.sz);
    maxZ = Math.max(maxZ, item.z + item.sz);
  }

  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  const bounds = new THREE.Box3(
    new THREE.Vector3(minX, minY, minZ),
    new THREE.Vector3(maxX, maxY, maxZ),
  );
  mesh.boundingBox = bounds;
  mesh.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
  disposables.push(geo, material, mesh);
  return { mesh, material };
}

function addZebraCrosswalk(
  list: DetailBox[],
  centerX: number,
  centerZ: number,
  roadDirX: number,
  roadDirZ: number,
  crossingWidth: number,
  stripeCount = 6,
) {
  const len = Math.hypot(roadDirX, roadDirZ) || 1;
  const ux = roadDirX / len;
  const uz = roadDirZ / len;
  // Perpendicular across carriageway
  const px = -uz;
  const pz = ux;
  const yaw = -Math.atan2(pz, px);
  const step = crossingWidth / stripeCount;
  const stripeW = step * 0.52;
  const stripeLen = 2.6;
  const startOffset = -((stripeCount - 1) * step) * 0.5;
  for (let i = 0; i < stripeCount; i += 1) {
    const off = startOffset + i * step;
    list.push({
      x: centerX + px * off,
      y: 0.048,
      z: centerZ + pz * off,
      sx: stripeW,
      sy: 0.012,
      sz: stripeLen,
      yaw,
      color: "#ede8dc",
    });
  }
}

interface LensItem {
  x: number;
  y: number;
  z: number;
  axis: "ns" | "ew";
  aspect: "red" | "yellow" | "green";
  color: string;
}

interface ShophouseStyle {
  shopColor: string;
  fasciaColor: string;
  windowColor: string;
  ledgeColor: string;
  parapetColor?: string;
  floors: number;
}

function buildLensInstancedMesh(items: readonly LensItem[], disposables: Disposable[]) {
  const geo = new THREE.SphereGeometry(0.11, 6, 4);
  const material = new THREE.MeshBasicMaterial({ color: "#ffffff" });
  const mesh = new THREE.InstancedMesh(geo, material, items.length);
  mesh.name = "focal-streetscape:signal-lenses";
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.raycast = () => {};
  mesh.userData["nonPickable"] = true;

  const dummy = new THREE.Object3D();
  const colorCache = new Map<string, THREE.Color>();
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    dummy.position.set(item.x, item.y, item.z);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    let color = colorCache.get(item.color);
    if (!color) {
      color = new THREE.Color(item.color);
      colorCache.set(item.color, color);
    }
    mesh.setColorAt(i, color);
    minX = Math.min(minX, item.x - 0.2);
    maxX = Math.max(maxX, item.x + 0.2);
    minY = Math.min(minY, item.y - 0.2);
    maxY = Math.max(maxY, item.y + 0.2);
    minZ = Math.min(minZ, item.z - 0.2);
    maxZ = Math.max(maxZ, item.z + 0.2);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  const bounds = new THREE.Box3(
    new THREE.Vector3(minX, minY, minZ),
    new THREE.Vector3(maxX, maxY, maxZ),
  );
  mesh.boundingBox = bounds;
  mesh.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
  disposables.push(geo, material, mesh);
  return mesh;
}

function addMultiStoryShophouse(
  details: DetailBox[],
  geometry: SurfaceGeometry,
  dirs: ReadonlyArray<readonly [number, number]>,
  style: ShophouseStyle,
) {
  for (const [tx, tz] of dirs) {
    const face = resolveOutwardFace(geometry, tx, tz);
    if (!face) continue;
    const span = Math.max(2.6, face.length * 0.86);
    const cols = Math.max(1, Math.floor(face.length / 2.6));
    const step = span / cols;
    // Ground-floor shopfront & awning fascia
    pushFaceBox(details, face, 0, 1.38, 0.01, 0.09, span * 0.92, 2.65, style.shopColor);
    pushFaceBox(details, face, 0, 2.94, 0.02, 0.44, span * 0.96, 0.28, style.fasciaColor);
    // Upper window bays + sunshade ledges
    for (let floor = 1; floor < style.floors; floor += 1) {
      const y = 3.6 + (floor - 1) * 3.05 + 0.72;
      pushFaceBox(details, face, 0, y + 0.86, 0.02, 0.26, span * 0.92, 0.12, style.ledgeColor);
      for (let c = 0; c < cols; c += 1) {
        const along = -span * 0.5 + (c + 0.5) * step;
        pushFaceBox(details, face, along, y, 0.01, 0.08, step * 0.54, 1.48, style.windowColor);
      }
    }
    if (style.parapetColor) {
      const topY = style.floors * 3.25 + 0.15;
      pushFaceBox(details, face, 0, topY, 0.01, 0.16, span * 1.02, 0.24, style.parapetColor);
    }
  }
}

function addWallAcUnit(details: DetailBox[], face: FaceFrame, along: number, y: number) {
  pushFaceBox(details, face, along, y, 0.01, 0.28, 0.72, 0.5, "#e2e6e9");
  pushFaceBox(details, face, along - 0.12, y, 0.27, 0.3, 0.34, 0.34, "#2d353b");
}

function addRooftopEquipment(
  details: DetailBox[],
  x: number,
  roofY: number,
  z: number,
  yaw: number,
) {
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const pushOriented = (
    dx: number,
    yCenter: number,
    dz: number,
    sx: number,
    sy: number,
    sz: number,
    color: string,
  ) => {
    details.push({
      x: x + dx * cos + dz * sin,
      y: yCenter,
      z: z - dx * sin + dz * cos,
      sx,
      sy,
      sz,
      yaw,
      color,
    });
  };
  // Steel leg frame + octagonal horizontal stainless tank + rooftop AC condenser
  pushOriented(0, roofY + 0.2, 0, 1.28, 0.4, 0.68, "#4d555c");
  pushOriented(0, roofY + 0.72, 0, 1.66, 0.78, 0.78, "#d4dce0");
  pushOriented(0, roofY + 0.72, 0, 1.44, 0.88, 0.62, "#dce3e7");
  pushOriented(0, roofY + 0.72, 0, 1.44, 0.62, 0.88, "#dce3e7");
  pushOriented(-0.84, roofY + 0.72, 0, 0.08, 0.7, 0.7, "#adb7be");
  pushOriented(0.84, roofY + 0.72, 0, 0.08, 0.7, 0.7, "#adb7be");
  pushOriented(-1.45, roofY + 0.26, 0.1, 0.66, 0.52, 0.44, "#dde2e6");
  pushOriented(-1.45, roofY + 0.28, 0.33, 0.32, 0.32, 0.04, "#333b42");
}

function addTrafficSignalPole(
  details: DetailBox[],
  lenses: LensItem[],
  x: number,
  z: number,
  armDirX: number,
  armDirZ: number,
) {
  const len = Math.hypot(armDirX, armDirZ) || 1;
  const ax = armDirX / len;
  const az = armDirZ / len;
  const yaw = -Math.atan2(az, ax);
  // Concrete plinth + upright mast + cantilevered cross arm
  details.push(
    { x, y: 0.22, z, sx: 0.42, sy: 0.44, sz: 0.42, yaw: 0, color: "#a6adb2" },
    { x, y: 2.85, z, sx: 0.16, sy: 5.5, sz: 0.16, yaw: 0, color: "#4c545b" },
    {
      x: x + ax * 1.45,
      y: 5.45,
      z: z + az * 1.45,
      sx: 2.95,
      sy: 0.14,
      sz: 0.14,
      yaw,
      color: "#4c545b",
    },
  );
  // Signal housing hung midway along arm, with lenses protruding on both opposing faces
  const hx = x + ax * 1.9;
  const hz = z + az * 1.9;
  const px = -az;
  const pz = ax;
  details.push({ x: hx, y: 5.05, z: hz, sx: 0.34, sy: 0.92, sz: 0.34, yaw, color: "#1c2126" });
  const axis: "ns" | "ew" = Math.abs(armDirX) >= Math.abs(armDirZ) ? "ns" : "ew";
  const aspects = ["red", "yellow", "green"] as const;
  const lensColors = ["#ff473a", "#ffb732", "#37e06d"] as const;
  for (let i = 0; i < 3; i += 1) {
    const ly = 5.32 - i * 0.27;
    const aspect = aspects[i]!;
    const color = lensColors[i]!;
    lenses.push({ x: hx + px * 0.165, y: ly, z: hz + pz * 0.165, axis, aspect, color });
    lenses.push({ x: hx - px * 0.165, y: ly, z: hz - pz * 0.165, axis, aspect, color });
  }
}

export function createFocalStreetscape(
  world: WorldData,
  disposables: Disposable[],
  landmarks: FocalLandmarks | null = null,
  infill?: UrbanInfillPlan | null,
): FocalStreetscapeBundle | null {
  const byId = new Map(world.buildings.map((building) => [building.localId, building]));
  const home = byId.get("building-focal-home");
  if (!home) return null;

  const group = new THREE.Group();
  group.name = "focal-streetscape";
  group.userData = { nonPickable: true, illustrationOnly: true };

  const details: DetailBox[] = [];
  const lanterns: LanternItem[] = [];
  const lenses: LensItem[] = [];
  let signMaterial: THREE.MeshLambertMaterial | null = null;
  let showroomGlowMat: THREE.MeshBasicMaterial | null = null;
  let sidewalkGlowMat: THREE.MeshBasicMaterial | null = null;

  // 1. 58 Châu Văn Liêm (Cửa hàng Đèn Trang Trí Sang Sáng)
  const homeFrontGeo = home.parts?.[0]?.geometry ?? home.geometry;
  const homeFace = resolveOutwardFace(homeFrontGeo, -1, 0);
  if (homeFace) {
    const w = Math.min(homeFace.length * 0.92, 3.4);
    pushFaceBox(details, homeFace, 0, 1.35, 0.01, 0.08, w, 2.7, "#1e2625");
    pushFaceBox(details, homeFace, 0, 3.22, 0.02, 0.24, w * 1.02, 0.68, "#297485");
    pushFaceBox(details, homeFace, 0, 3.55, 0.02, 0.27, w * 1.03, 0.08, "#eef2f4");
    // Tall rooftop advertising board ("SANG SÁNG") + fallback stripes
    pushFaceBox(details, homeFace, 0, 5.55, 0.03, 0.22, w * 0.96, 3.7, "#edf1f4");
    pushFaceBox(details, homeFace, 0, 6.25, 0.21, 0.28, w * 0.84, 0.62, "#c95342");
    pushFaceBox(details, homeFace, 0, 5.15, 0.21, 0.27, w * 0.86, 0.34, "#2f5f91");
    pushFaceBox(details, homeFace, 0, 4.45, 0.21, 0.27, w * 0.78, 0.28, "#2f5f91");

    const faceYaw = Math.atan2(homeFace.nx, homeFace.nz);
    const signTex = createSignCanvasTexture(
      256,
      256,
      (ctx, cw, ch) => {
        ctx.fillStyle = "#eef3f6";
        ctx.fillRect(0, 0, cw, ch);
        ctx.strokeStyle = "#243d4d";
        ctx.lineWidth = 8;
        ctx.strokeRect(6, 6, cw - 12, ch - 12);

        ctx.fillStyle = "#297485";
        ctx.fillRect(14, 14, cw - 28, 34);
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = "bold 19px sans-serif";
        ctx.fillText("CHUYÊN SỈ & LẺ", cw * 0.5, 31);

        ctx.fillStyle = "#c94032";
        ctx.font = "bold 40px sans-serif";
        ctx.fillText("SANG SÁNG", cw * 0.5, 92);

        ctx.fillStyle = "#205082";
        ctx.font = "bold 24px sans-serif";
        ctx.fillText("ĐÈN TRANG TRÍ", cw * 0.5, 138);
        ctx.fillStyle = "#29699e";
        ctx.font = "bold 18px sans-serif";
        ctx.fillText("ĐÈN LED · QUẠT TRẦN", cw * 0.5, 174);

        ctx.fillStyle = "#243d4d";
        ctx.fillRect(20, 202, cw - 40, 36);
        ctx.fillStyle = "#fff6de";
        ctx.font = "bold 18px sans-serif";
        ctx.fillText("58 CHÂU VĂN LIÊM", cw * 0.5, 220);
      },
      disposables,
    );
    if (signTex) {
      const signGeo = new THREE.PlaneGeometry(w * 0.94, 3.55);
      signMaterial = new THREE.MeshLambertMaterial({
        map: signTex,
        emissive: "#ffe9c6",
        emissiveMap: signTex,
        emissiveIntensity: 0.16,
      });
      const signMesh = new THREE.Mesh(signGeo, signMaterial);
      signMesh.name = "focal-streetscape:sang-sang-sign";
      signMesh.position.set(
        homeFace.midX + homeFace.nx * 0.295,
        5.55,
        homeFace.midZ + homeFace.nz * 0.295,
      );
      signMesh.rotation.y = faceYaw;
      signMesh.raycast = () => {};
      signMesh.userData["nonPickable"] = true;
      disposables.push(signGeo, signMaterial);
      group.add(signMesh);
    }

    // Recessed showroom warm window glow + sidewalk spill at 58
    const glowGeo = new THREE.PlaneGeometry(w * 0.86, 2.3);
    showroomGlowMat = new THREE.MeshBasicMaterial({
      color: "#ffd89b",
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    });
    const glowMesh = new THREE.Mesh(glowGeo, showroomGlowMat);
    glowMesh.name = "focal-streetscape:home-showroom-glow";
    glowMesh.position.set(
      homeFace.midX + homeFace.nx * 0.095,
      1.35,
      homeFace.midZ + homeFace.nz * 0.095,
    );
    glowMesh.rotation.y = faceYaw;
    glowMesh.raycast = () => {};
    glowMesh.userData["nonPickable"] = true;
    disposables.push(glowGeo, showroomGlowMat);
    group.add(glowMesh);

    const spillGeo = new THREE.PlaneGeometry(w * 0.92, 1.9);
    sidewalkGlowMat = new THREE.MeshBasicMaterial({
      color: "#ffcc7a",
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    const spillMesh = new THREE.Mesh(spillGeo, sidewalkGlowMat);
    spillMesh.name = "focal-streetscape:home-sidewalk-spill";
    spillMesh.position.set(
      homeFace.midX + homeFace.nx * 1.05,
      0.045,
      homeFace.midZ + homeFace.nz * 1.05,
    );
    spillMesh.rotation.order = "YXZ";
    spillMesh.rotation.y = faceYaw;
    spillMesh.rotation.x = -Math.PI / 2;
    spillMesh.raycast = () => {};
    spillMesh.userData["nonPickable"] = true;
    disposables.push(spillGeo, sidewalkGlowMat);
    group.add(spillMesh);

    for (let i = 0; i < 6; i += 1) {
      const along = -w * 0.36 + (i * w * 0.72) / 5;
      const out = i % 2 === 0 ? 0.38 : 0.28;
      lanterns.push({
        x: homeFace.midX + homeFace.ex * along + homeFace.nx * out,
        y: i % 2 === 0 ? 2.42 : 2.22,
        z: homeFace.midZ + homeFace.ez * along + homeFace.nz * out,
        sx: 0.34,
        sy: 0.44,
        sz: 0.34,
        color: i % 3 === 1 ? "#f4a438" : "#e33a2c",
      });
    }
  }
  const homeRearPart = home.parts?.[1];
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

  // 2. Corner NE yard lot (striped awning, south shutters, fascia trims, AC unit)
  const cornerNe = byId.get("building-focal-corner-ne");
  if (cornerNe && !landmarks) {
    const face = resolveOutwardFace(cornerNe.geometry, -1, 0);
    if (face) {
      const stripCount = 7;
      const span = Math.min(face.length * 0.72, 5.4);
      const step = span / stripCount;
      for (let i = 0; i < stripCount; i += 1) {
        const along = -span * 0.42 + (i + 0.5) * step;
        pushFaceBox(
          details,
          face,
          along,
          2.15,
          0.02,
          0.98,
          step * 0.94,
          0.08,
          i % 2 === 0 ? "#2d8a59" : "#e9efeb",
          0.26,
        );
      }
      pushFaceBox(details, face, 0, 1.85, 0.01, 0.07, face.length * 0.96, 3.6, "#7b837f");
      for (let i = -12; i <= 12; i++) {
        const post = i % 6 === 0;
        pushFaceBox(
          details,
          face,
          (i * face.length) / 26,
          1.53,
          0.1,
          post ? 0.23 : 0.14,
          post ? 0.12 : 0.045,
          3.06,
          post ? "#45524f" : "#9a9e92",
        );
      }
      pushFaceBox(details, face, 0, 3.13, 0.01, 0.25, face.length, 0.14, "#545e57");
      addWallAcUnit(details, face, -3.35, 2.65);
    }
    const cornerNePart0 = cornerNe.parts?.[0];
    const cornerNePart1 = cornerNe.parts?.[1];
    const neSouth0 = cornerNePart0 ? resolveOutwardFace(cornerNePart0.geometry, 0, 1) : null;
    if (neSouth0) {
      pushFaceBox(details, neSouth0, 0, 1.25, 0.01, 0.08, neSouth0.length * 0.86, 2.3, "#5c6662");
      pushFaceBox(details, neSouth0, 0, 2.65, 0.02, 0.22, neSouth0.length * 0.92, 0.28, "#3f6359");
      pushFaceBox(details, neSouth0, 0, 2.98, 0.01, 0.14, neSouth0.length * 0.96, 0.14, "#cfd6d0");
    }
    const neSouth1 = cornerNePart1 ? resolveOutwardFace(cornerNePart1.geometry, 0, 1) : null;
    if (neSouth1) {
      pushFaceBox(details, neSouth1, 0, 1.4, 0.01, 0.08, neSouth1.length * 0.86, 2.4, "#666e69");
      pushFaceBox(details, neSouth1, 0, 2.9, 0.02, 0.22, neSouth1.length * 0.92, 0.28, "#61736b");
      pushFaceBox(details, neSouth1, 0, 3.65, 0.01, 0.14, neSouth1.length * 0.96, 0.14, "#cfd6d0");
      addWallAcUnit(details, neSouth1, 1.8, 2.45);
    }
  }

  // 3. 62 Châu Văn Liêm (orange fascia + mint roller shutter + lanterns + rooftop planter)
  const northOrange = byId.get("building-focal-north-orange");
  if (northOrange) {
    const orangeGeo = northOrange.parts?.[0]?.geometry ?? northOrange.geometry;
    const face = resolveOutwardFace(orangeGeo, -1, 0);
    if (face) {
      const w = Math.min(face.length * 0.94, 3.6);
      pushFaceBox(details, face, 0, 1.32, 0.01, 0.08, w * 0.92, 2.52, "#4f8f74");
      pushFaceBox(details, face, 0, 2.95, 0.02, 0.62, w * 1.02, 0.56, "#de682a");
      if (!landmarks) {
        pushFaceBox(details, face, 0, 4.75, 0.01, 0.14, w * 0.85, 1.25, "#676c63");
        const [rx, rz] = surfaceCentroid(orangeGeo);
        details.push({
          x: rx,
          y: 6.75,
          z: rz,
          sx: 1.5,
          sy: 0.72,
          sz: 1.6,
          yaw: 0,
          color: "#4a7748",
        });
      }
      for (let i = 0; i < 4; i += 1) {
        const along = -w * 0.34 + (i * w * 0.68) / 3;
        lanterns.push({
          x: face.midX + face.ex * along + face.nx * 0.42,
          y: 2.38,
          z: face.midZ + face.ez * along + face.nz * 0.42,
          sx: 0.28,
          sy: 0.36,
          sz: 0.28,
          color: i % 2 === 0 ? "#e64a35" : "#f2a93b",
        });
      }
    }
  }

  // 4. 64 Châu Văn Liêm (blue-white striped awning + upper 3-story rear block details)
  const northAwning = byId.get("building-focal-north-awning");
  if (northAwning) {
    const face = resolveOutwardFace(
      northAwning.parts?.[0]?.geometry ?? northAwning.geometry,
      -1,
      0,
    );
    if (face) {
      const w = Math.min(face.length * 0.88, 6.8);
      const stripCount = 10;
      const step = w / stripCount;
      if (!landmarks) pushFaceBox(details, face, 0, 1.25, 0.01, 0.08, w * 0.92, 2.4, "#252927");
      pushFaceBox(details, face, 0, 3.25, 0.01, 0.14, w * 0.96, 0.72, "#8f6142");
      for (let i = 0; i < stripCount; i += 1) {
        const along = -w * 0.5 + (i + 0.5) * step;
        pushFaceBox(
          details,
          face,
          along,
          2.45,
          0.04,
          0.88,
          step * 0.94,
          0.09,
          i % 2 === 0 ? "#2e5d93" : "#ebf0f4",
          landmarks ? -0.32 : 0.32,
        );
      }
    }
    const awningRearPart = northAwning.parts?.[1];
    if (awningRearPart) {
      const westUpper = resolveOutwardFace(awningRearPart.geometry, -1, 0);
      if (westUpper) {
        const span = westUpper.length * 0.8;
        pushFaceBox(details, westUpper, 0, 9.55, 0.01, 0.16, span * 1.02, 0.24, "#cfd7d2");
        for (const floorY of [5.1, 7.9]) {
          pushFaceBox(
            details,
            westUpper,
            0,
            floorY + 0.88,
            0.02,
            0.24,
            span * 0.92,
            0.12,
            "#dfe6e1",
          );
          for (const along of [-1.8, 0, 1.8]) {
            pushFaceBox(details, westUpper, along, floorY, 0.01, 0.08, 1.15, 1.38, "#2c3c44");
          }
        }
        addWallAcUnit(details, westUpper, -2.5, 4.65);
        addWallAcUnit(details, westUpper, 2.5, 7.55);
      }
      const southUpper = landmarks ? null : resolveOutwardFace(awningRearPart.geometry, 0, 1);
      if (southUpper) {
        const span = southUpper.length * 0.82;
        pushFaceBox(details, southUpper, 0, 9.55, 0.01, 0.16, span * 1.02, 0.24, "#cfd7d2");
        pushFaceBox(details, southUpper, 0, 8.95, 0.02, 0.24, span * 0.9, 0.12, "#dfe6e1");
        for (const along of [-2.4, 0, 2.4]) {
          pushFaceBox(details, southUpper, along, 8.1, 0.01, 0.08, 1.35, 1.3, "#2c3c44");
        }
        addWallAcUnit(details, southUpper, -1.2, 7.3);
        addWallAcUnit(details, southUpper, 1.4, 7.3);
      }
    }
  }

  // 5. 5F Teal Corner Apartment (SE corner across Trần Hưng Đạo)
  const cornerSeTeal = byId.get("building-focal-corner-se-teal");
  if (cornerSeTeal && !landmarks) {
    const northFace = resolveOutwardFace(cornerSeTeal.geometry, 0, -1);
    const westFace = resolveOutwardFace(cornerSeTeal.geometry, -1, 0);
    for (const face of [northFace, westFace]) {
      if (!face) continue;
      const cols = Math.max(2, Math.floor(face.length / 2.2));
      const span = face.length * 0.82;
      const step = span / cols;
      pushFaceBox(details, face, 0, 1.45, 0.01, 0.09, span * 0.96, 2.75, "#8b2d26");
      for (let floor = 1; floor <= 4; floor += 1) {
        const y = 3.6 + (floor - 1) * 3.15;
        pushFaceBox(details, face, 0, y + 0.92, 0.02, 0.34, span * 0.92, 0.14, "#614635");
        for (let c = 0; c < cols; c += 1) {
          const along = -span * 0.5 + (c + 0.5) * step;
          pushFaceBox(details, face, along, y, 0.01, 0.08, step * 0.52, 1.55, "#2b3b42");
        }
      }
    }
    if (northFace) {
      pushFaceBox(
        details,
        northFace,
        -northFace.length * 0.46,
        8.2,
        0.02,
        0.18,
        0.45,
        16.0,
        "#cd5c40",
      );
    }
  }

  // 6–15. Remaining focal perimeter shophouses and corner blocks
  const shophouseSpecs: ReadonlyArray<
    readonly [string, ReadonlyArray<readonly [number, number]>, ShophouseStyle]
  > = [
    [
      "building-focal-corner-se-red",
      [
        [0, -1],
        [-1, 0],
      ],
      {
        shopColor: "#5c2820",
        fasciaColor: "#d99d7a",
        windowColor: "#263840",
        ledgeColor: "#e8dfd3",
        parapetColor: "#b85741",
        floors: 4,
      },
    ],
    [
      "building-focal-corner-sw",
      [
        [1, 0],
        [0, -1],
      ],
      {
        shopColor: "#2b4a52",
        fasciaColor: "#7b614e",
        windowColor: "#2d3d45",
        ledgeColor: "#ebe3d5",
        parapetColor: "#c9b8a1",
        floors: 4,
      },
    ],
    [
      "building-focal-corner-nw",
      [
        [1, 0],
        [0, 1],
      ],
      {
        shopColor: "#232c33",
        fasciaColor: "#6e7b85",
        windowColor: "#2b3c48",
        ledgeColor: "#d4dce2",
        parapetColor: "#c2cbd2",
        floors: 4,
      },
    ],
    [
      "building-focal-south-838e6ff5",
      [[0, 1]],
      {
        shopColor: "#2f6b58",
        fasciaColor: "#c78f52",
        windowColor: "#293940",
        ledgeColor: "#e6dccd",
        floors: 3,
      },
    ],
    [
      "building-focal-south-2ce8d238",
      [
        [0, 1],
        [-1, 0],
      ],
      {
        shopColor: "#4a3225",
        fasciaColor: "#c95c38",
        windowColor: "#2a3942",
        ledgeColor: "#e2d6c5",
        floors: 3,
      },
    ],
    [
      EAST_BANK_REAR,
      [[-1, 0]],
      {
        shopColor: "#2c5178",
        fasciaColor: "#9c6e4b",
        windowColor: "#2b3b44",
        ledgeColor: "#dfd4c2",
        floors: 3,
      },
    ],
    [
      EAST_GLASS_FRONT,
      [[-1, 0]],
      {
        shopColor: "#266057",
        fasciaColor: "#cf8d40",
        windowColor: "#2a3a42",
        ledgeColor: "#e4dac9",
        floors: 3,
      },
    ],
    [
      EAST_BANK_FRONT,
      [
        [-1, 0],
        [0, 1],
      ],
      {
        shopColor: "#2d3a46",
        fasciaColor: "#b3543b",
        windowColor: "#263540",
        ledgeColor: "#d6dde3",
        floors: 3,
      },
    ],
    [
      "building-focal-east-a093f2f1",
      [
        [0, -1],
        [0, 1],
        [-1, 0],
      ],
      {
        shopColor: "#5a4232",
        fasciaColor: "#8b7a68",
        windowColor: "#2f3d44",
        ledgeColor: "#e3dacb",
        floors: 2,
      },
    ],
    [
      "building-focal-east-c10f630e",
      [
        [-1, 0],
        [1, 0],
      ],
      {
        shopColor: "#36463a",
        fasciaColor: "#7f6f5c",
        windowColor: "#2b3a40",
        ledgeColor: "#e1d7c6",
        floors: 2,
      },
    ],
  ];
  for (const [id, dirs, style] of shophouseSpecs) {
    if (landmarks && (landmarks.yardFrontages.has(id) || CUSTOM_PERIMETER_FRONTS.has(id))) continue;
    const b = byId.get(id);
    if (!b || b.hidden) continue;
    addMultiStoryShophouse(details, b.parts?.[0]?.geometry ?? b.geometry, dirs, style);
  }

  const flatRoofTargets: ReadonlyArray<readonly [string, number | null, number]> = [
    ["building-focal-north-orange", 1, 0],
    ["building-focal-east-a093f2f1", null, 0],
    ["building-focal-south-2ce8d238", null, 0],
    ["building-focal-south-838e6ff5", null, 0],
    ["building-focal-corner-se-red", null, Math.PI * 0.5],
    ["building-focal-corner-nw", null, 0],
    [EAST_BANK_FRONT, null, 0],
  ];
  for (const [id, partIndex, yaw] of flatRoofTargets) {
    const b = byId.get(id);
    if (!b || landmarks?.yardFrontages.has(id)) continue;
    const part = partIndex !== null ? b.parts?.[partIndex] : b;
    if (!part || part.roofType !== "flat") continue;
    const baseY =
      (partIndex !== null ? b.parts?.[partIndex]?.baseElevation : undefined) ??
      b.baseElevation ??
      0;
    const roofColor =
      (partIndex !== null ? b.parts?.[partIndex]?.roofColor : undefined) ?? b.roofColor;
    const wallHeight = assessWallHeight(part, world.manifest.isSynthetic).renderedHeight;
    const roofY = baseY + wallHeight + (roofColor ? 0.16 : 0);
    const [cx, cz] = surfaceCentroid(part.geometry);
    addRooftopEquipment(details, cx, roofY, cz, yaw);
  }

  // 4 sidewalk-safe traffic signal poles at Châu Văn Liêm × Trần Hưng Đạo corners
  addTrafficSignalPole(details, lenses, -2.1, 14.1, 0, 1);
  addTrafficSignalPole(details, lenses, 0.6, 24.4, -1, 0);
  addTrafficSignalPole(details, lenses, -33.4, 14.2, 1, 0);
  addTrafficSignalPole(details, lenses, -31.8, 25.0, 0, -1);

  // 2 blue-white Vietnamese street-name signs on sidewalks near the intersection
  details.push(
    { x: -2.3, y: 1.55, z: 4.2, sx: 0.08, sy: 3.1, sz: 0.08, yaw: 0, color: "#606a72" },
    { x: 1.4, y: 1.55, z: 14.1, sx: 0.08, sy: 3.1, sz: 0.08, yaw: 0, color: "#606a72" },
  );
  const streetSignTex = createSignCanvasTexture(
    256,
    128,
    (ctx, cw, ch) => {
      const drawBlade = (y0: number, label: string) => {
        ctx.fillStyle = "#184b8c";
        ctx.fillRect(0, y0, cw, ch * 0.5);
        ctx.strokeStyle = "#f3f7fa";
        ctx.lineWidth = 4;
        ctx.strokeRect(4, y0 + 4, cw - 8, ch * 0.5 - 8);
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = "bold 20px sans-serif";
        ctx.fillText(label, cw * 0.5, y0 + ch * 0.25);
      };
      drawBlade(0, "Đ. CHÂU VĂN LIÊM");
      drawBlade(ch * 0.5, "Đ. TRẦN HƯNG ĐẠO");
    },
    disposables,
  );
  if (streetSignTex) {
    const signBoardMat = new THREE.MeshLambertMaterial({
      map: streetSignTex,
      side: THREE.FrontSide,
    });
    disposables.push(signBoardMat);
    const cropPlaneV = (geo: THREE.PlaneGeometry, vMin: number, vMax: number) => {
      const uv = geo.attributes["uv"];
      if (uv) {
        for (let i = 0; i < uv.count; i += 1) {
          uv.setY(i, vMin + (vMax - vMin) * uv.getY(i));
        }
        uv.needsUpdate = true;
      }
      return geo;
    };
    const addDoubleFaceSign = (
      name: string,
      x: number,
      y: number,
      z: number,
      yawFront: number,
      vMin: number,
      vMax: number,
    ) => {
      const geo = cropPlaneV(new THREE.PlaneGeometry(1.15, 0.36), vMin, vMax);
      disposables.push(geo);
      const nx = Math.sin(yawFront) * 0.015;
      const nz = Math.cos(yawFront) * 0.015;
      for (const [suffix, signOffset, yaw] of [
        ["", 1, yawFront],
        ["-back", -1, yawFront + Math.PI],
      ] as const) {
        const mesh = new THREE.Mesh(geo, signBoardMat);
        mesh.name = `${name}${suffix}`;
        mesh.position.set(x + nx * signOffset, y, z + nz * signOffset);
        mesh.rotation.y = yaw;
        mesh.raycast = () => {};
        mesh.userData["nonPickable"] = true;
        group.add(mesh);
      }
    };
    addDoubleFaceSign(
      "focal-streetscape:sign-chau-van-liem",
      -2.3,
      3.15,
      4.2,
      Math.PI * 0.5,
      0.5,
      1.0,
    );
    addDoubleFaceSign("focal-streetscape:sign-tran-hung-dao", 1.4, 3.15, 14.1, 0, 0.0, 0.5);
  }

  const foliage: DetailBox[] = [];
  // Planted median strip along South Châu Văn Liêm (strictly South of z = 44.5 to clear junction & alley link)
  for (let i = 0; i < 6; i += 1) {
    const z0 = 46 + i * 14.5;
    const z1 = z0 + 13.0;
    const t0 = (z0 - 39.9) / 105.3;
    const t1 = (z1 - 39.9) / 105.3;
    const x0 = -13.87 + 16.87 * t0;
    const x1 = -13.87 + 16.87 * t1;
    const midX = (x0 + x1) * 0.5;
    const midZ = (z0 + z1) * 0.5;
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    const yaw = -Math.atan2(dz, dx);
    details.push({ x: midX, y: 0.09, z: midZ, sx: len, sy: 0.16, sz: 2.3, yaw, color: "#cfd6ca" });
    details.push({
      x: midX,
      y: 0.16,
      z: midZ,
      sx: len - 0.5,
      sy: 0.09,
      sz: 1.7,
      yaw,
      color: "#4d7845",
    });
    if (landmarks && i < 2) {
      for (let j = -6; j <= 6; j++) {
        foliage.push({
          x: midX + (j * dx) / 14,
          y: 0.35,
          z: midZ + (j * dz) / 14,
          sx: 1.45,
          sy: 0.58 + 0.13 * Math.sin(j * 3.7),
          sz: 1.55,
          yaw,
          color: j % 2 ? "#638d48" : "#577e37",
        });
      }
    }
  }

  // Zebra crosswalks around Châu Văn Liêm × Trần Hưng Đạo intersection
  addZebraCrosswalk(details, 2.8, 18.7, 0.9998, -0.015, 7.6, 6);
  addZebraCrosswalk(details, -35.6, 19.3, -0.9998, 0.018, 7.6, 6);
  // The northern arm spans three adjacent carriageways in the home street network.
  if (!landmarks) addZebraCrosswalk(details, -7.8, 1.5, -0.178, -0.984, 10.2, 7);
  const spans = landmarks ? 3 : 1;
  addZebraCrosswalk(details, -19.8, 2.4, -0.189, -0.982, spans * 10.2, spans * 7);
  addZebraCrosswalk(details, -6.2, 28.4, 0.181, 0.983, 10.2, 7);
  addZebraCrosswalk(details, -25.2, 29.8, 0.15, 0.989, 10.2, 7);

  const sourceDetailCount = details.length;
  const signs: LandmarkSign[] = [];
  const bulbs: DetailBox[] = [];
  const theatre = landmarks
    ? addDaiQuangTheatre(landmarks, infill, details, signs, bulbs, disposables)
    : null;
  let streetTrees: THREE.Group | null = null;
  if (landmarks) {
    const trees: StreetTree[] = [];
    addBoulevard(landmarks.boulevard, details, foliage, signs, trees, bulbs);
    addEasternFrontages(landmarks, byId, details, signs, foliage, trees);
    streetTrees = buildStreetTrees(trees, disposables);
    addIntersectionFacades(landmarks, byId, details, signs, foliage);
    const leaves = new THREE.IcosahedronGeometry(0.5);
    const green = new THREE.MeshLambertMaterial({ flatShading: true });
    const plants = buildDetailInstancedMesh("focal-streetscape:planters", leaves, green, foliage);
    group.add(plants);
    disposables.push(leaves, green, plants);
  }
  const setLandmarkNight = addLandmarkSigns(signs, group, disposables);
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const detailMaterial = new THREE.MeshLambertMaterial();
  disposables.push(unitBox, detailMaterial);
  if (bulbs.length) {
    const brass = new THREE.MeshBasicMaterial({ toneMapped: false });
    const marquee = buildDetailInstancedMesh("dai-quang:marquee-lights", unitBox, brass, bulbs);
    group.add(marquee);
    disposables.push(brass, marquee);
  }
  if (details.length > 0) {
    const detailMesh = buildDetailInstancedMesh(
      "focal-streetscape:details",
      unitBox,
      detailMaterial,
      details,
    );
    detailMesh.userData["sourceDetailCount"] = sourceDetailCount;
    disposables.push(detailMesh);
    group.add(detailMesh);
  }

  let lanternMaterial: THREE.MeshLambertMaterial | null = null;
  if (lanterns.length > 0) {
    const built = buildLanternInstancedMesh(lanterns, disposables);
    lanternMaterial = built.material;
    group.add(built.mesh);
  }

  let lensMesh: THREE.InstancedMesh | null = null;
  if (lenses.length > 0) {
    lensMesh = buildLensInstancedMesh(lenses, disposables);
    group.add(lensMesh);
  }

  let lastSignalPhaseIndex = -1;
  const activeLensColor = {
    red: new THREE.Color("#ff3b30"),
    yellow: new THREE.Color("#ffca28"),
    green: new THREE.Color("#2ee66b"),
  } as const;
  const dimLensColor = {
    red: new THREE.Color("#2d1616"),
    yellow: new THREE.Color("#2d2514"),
    green: new THREE.Color("#132b1c"),
  } as const;
  const setTrafficSignal = (phase: TrafficSignalPhase) => {
    if (!lensMesh || phase.phaseIndex === lastSignalPhaseIndex) return;
    lastSignalPhaseIndex = phase.phaseIndex;
    for (let i = 0; i < lenses.length; i += 1) {
      const lens = lenses[i]!;
      const lit = phase[lens.axis] === lens.aspect;
      lensMesh.setColorAt(i, lit ? activeLensColor[lens.aspect] : dimLensColor[lens.aspect]);
    }
    if (lensMesh.instanceColor) lensMesh.instanceColor.needsUpdate = true;
  };
  setTrafficSignal(resolveTrafficSignalPhase(0));

  return {
    group,
    theatre,
    streetTrees,
    setNight(night: boolean) {
      if (lanternMaterial) {
        lanternMaterial.emissiveIntensity = night ? 2.2 : 0.4;
      }
      if (signMaterial) {
        signMaterial.emissiveIntensity = night ? 0.85 : 0.16;
      }
      setLandmarkNight?.(night);
      if (showroomGlowMat) {
        showroomGlowMat.opacity = night ? 0.78 : 0.24;
      }
      if (sidewalkGlowMat) {
        sidewalkGlowMat.opacity = night ? 0.36 : 0;
      }
    },
    setInspecting(inspecting: boolean) {
      group.visible = !inspecting;
      if (theatre) theatre.visible = !inspecting;
      if (streetTrees) streetTrees.visible = !inspecting;
    },
    setTrafficSignal,
  };
}
