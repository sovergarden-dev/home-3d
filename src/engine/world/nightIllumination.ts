import * as THREE from "three";
import { polygonsOf, ringWithoutClosure, signedRingArea, surfaceCentroid } from "@/world/geometry";
import type { MassingPlan } from "@/world/enrichment/planMassing";
import { hash01, type SurroundingsPlan } from "@/world/enrichment/planSurroundings";
import { assessWallHeight } from "@/world/wallHeight";
import type { Building, SurfaceGeometry, WorldData } from "@/world/schema";

type Disposable = { dispose: () => void };

export interface NightWindowPane {
  matrix: THREE.Matrix4;
  color: THREE.Color;
}

export interface NightIlluminationLayer {
  group: THREE.Group;
  setNight: (active: boolean) => void;
  setMassingVisible: (visible: boolean) => void;
  dispose?: () => void;
}

const WINDOW_COLORS = ["#ffe2a6", "#ffd078", "#fff1cc", "#f7bc6e"] as const;
const MAX_CORE_RADIUS_SQ = 165 * 165;
const MAX_GENERIC_INSTANCES = 1600;
const MAX_TOTAL_WINDOW_INSTANCES = 2600;
const PANE_WIDTH = 1.15;
const PANE_HEIGHT = 1.05;
const PANE_DEPTH = 0.08;

interface WindowBox {
  x: number;
  y: number;
  z: number;
  yaw: number;
  color: string;
}

/** 4-triangle skirtless double-face quad (front + back) keeping exact 1.15x1.05x0.08 bounds while cutting tris 67%. */
function createNightPaneGeometry(): THREE.BufferGeometry {
  const hw = PANE_WIDTH * 0.5;
  const hh = PANE_HEIGHT * 0.5;
  const hd = PANE_DEPTH * 0.5;
  const positions = new Float32Array([
    // Front (+Z) face
    -hw,
    -hh,
    hd,
    hw,
    -hh,
    hd,
    hw,
    hh,
    hd,
    -hw,
    -hh,
    hd,
    hw,
    hh,
    hd,
    -hw,
    hh,
    hd,
    // Back (-Z) face
    hw,
    -hh,
    -hd,
    -hw,
    -hh,
    -hd,
    -hw,
    hh,
    -hd,
    hw,
    -hh,
    -hd,
    -hw,
    hh,
    -hd,
    hw,
    hh,
    -hd,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
    0, -1, 0, 0, -1,
  ]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function collectBuildingWindows(
  localId: string,
  geometry: SurfaceGeometry,
  baseElevation: number,
  wallHeight: number,
  out: WindowBox[],
  limit = MAX_GENERIC_INSTANCES,
) {
  if (wallHeight < 4.2 || out.length >= limit) return;
  const polygon = polygonsOf(geometry)[0];
  const outer = polygon?.coordinates[0];
  if (!outer) return;
  const ring = ringWithoutClosure(outer);
  if (ring.length < 3) return;
  const ccwSign = signedRingArea(ring) >= 0 ? 1 : -1;

  const longEdges: Array<{
    ax: number;
    az: number;
    ex: number;
    ez: number;
    nx: number;
    nz: number;
    len: number;
    yaw: number;
  }> = [];

  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 3.2) continue;
    const ex = dx / len;
    const ez = dz / len;
    longEdges.push({
      ax: a[0],
      az: a[1],
      ex,
      ez,
      nx: ez * ccwSign,
      nz: -ex * ccwSign,
      len,
      yaw: -Math.atan2(ez, ex),
    });
  }
  longEdges.sort((a, b) => b.len - a.len);

  const floors = Math.max(1, Math.min(6, Math.floor((wallHeight - 2.6) / 3.0)));
  for (const edge of longEdges.slice(0, 2)) {
    const cols = Math.max(1, Math.min(5, Math.floor((edge.len - 1.2) / 2.6)));
    if (cols === 0) continue;
    for (let floor = 0; floor < floors; floor += 1) {
      const y = baseElevation + 3.8 + floor * 3.0;
      if (y > baseElevation + wallHeight - 0.9) break;
      for (let col = 0; col < cols; col += 1) {
        if (out.length >= limit) return;
        const seed = `${localId}:${Math.round(edge.ax)}:${floor}:${col}`;
        if (hash01(seed) > 0.44) continue;
        const along = ((col + 0.5) / cols) * (edge.len - 1.0) + 0.5;
        const colorIdx =
          Math.floor(hash01(`${seed}:c`) * WINDOW_COLORS.length) % WINDOW_COLORS.length;
        out.push({
          x: edge.ax + edge.ex * along + edge.nx * 0.08,
          y,
          z: edge.az + edge.ez * along + edge.nz * 0.08,
          yaw: edge.yaw,
          color: WINDOW_COLORS[colorIdx]!,
        });
      }
    }
  }
}

export function createWorldNightWindows(
  world: WorldData,
  massingPlan: MassingPlan | null,
  disposables: Disposable[],
  framed?: { buildingIds: ReadonlySet<string>; panes: readonly THREE.Matrix4[] },
  neighborhoodPanes?: readonly NightWindowPane[],
): NightIlluminationLayer {
  const group = new THREE.Group();
  group.name = "world-night-windows";
  group.visible = false;
  group.userData = { nonPickable: true, illustrationOnly: true };

  const items: WindowBox[] = [];
  const buildingMap = new Map<string, Building>(world.buildings.map((b) => [b.localId, b]));
  for (const building of world.buildings) {
    if (
      building.hidden ||
      framed?.buildingIds.has(building.localId) ||
      building.localId === "building-focal-corner-ne"
    )
      continue;
    const [cx, cz] = surfaceCentroid(building.geometry);
    if (cx * cx + cz * cz > MAX_CORE_RADIUS_SQ) continue;
    const h = assessWallHeight(building, world.manifest.isSynthetic).renderedHeight;
    collectBuildingWindows(
      building.localId,
      building.geometry,
      building.baseElevation ?? 0,
      h,
      items,
      MAX_GENERIC_INSTANCES,
    );
  }
  const sourcedCount = items.length;
  const litPanes = framed?.panes.filter((_, index) => hash01(`pane:${index}`) < 0.44) ?? [];
  const fixedCount = Math.min(MAX_TOTAL_WINDOW_INSTANCES, sourcedCount + litPanes.length);
  const clampedFramedCount = Math.max(0, fixedCount - sourcedCount);
  const remainingSlots = Math.max(0, MAX_TOTAL_WINDOW_INSTANCES - fixedCount);

  const customPanes =
    neighborhoodPanes !== undefined ? neighborhoodPanes.slice(0, remainingSlots) : undefined;

  if (!customPanes && massingPlan && remainingSlots > 0) {
    const massingCap = Math.min(sourcedCount + remainingSlots, MAX_GENERIC_INSTANCES);
    for (const massing of massingPlan.items) {
      const src = buildingMap.get(massing.sourceBuildingId);
      if (src?.hidden || framed?.buildingIds.has(massing.localId)) continue;
      const [cx, cz] = surfaceCentroid(massing.footprint);
      if (cx * cx + cz * cz > MAX_CORE_RADIUS_SQ) continue;
      collectBuildingWindows(
        massing.localId,
        massing.footprint,
        src?.baseElevation ?? 0,
        massing.wallHeight,
        items,
        massingCap,
      );
    }
  }

  const estimatedCount = customPanes ? customPanes.length : items.length - sourcedCount;
  const count = fixedCount + estimatedCount;
  let windows: THREE.InstancedMesh | undefined;
  if (count > 0) {
    const geo = createNightPaneGeometry();
    const mat = new THREE.MeshBasicMaterial({ color: "#ffffff" });
    const mesh = new THREE.InstancedMesh(geo, mat, count);
    windows = mesh;
    mesh.name = "night-building-windows";
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.raycast = () => {};
    mesh.userData = { nonPickable: true, illustrationOnly: true };

    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    for (let i = 0; i < sourcedCount && i < fixedCount; i += 1) {
      const w = items[i]!;
      dummy.position.set(w.x, w.y, w.z);
      dummy.rotation.set(0, w.yaw, 0);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      mesh.setColorAt(i, color.set(w.color));
    }

    const unitBox = new THREE.Vector3(1 / PANE_WIDTH, 1 / PANE_HEIGHT, 1 / PANE_DEPTH);
    const paneMatrix = new THREE.Matrix4();
    for (let index = 0; index < clampedFramedCount; index += 1) {
      const pane = litPanes[index]!;
      const slot = sourcedCount + index;
      mesh.setMatrixAt(slot, paneMatrix.copy(pane).scale(unitBox));
      const shade = WINDOW_COLORS[index % WINDOW_COLORS.length]!;
      mesh.setColorAt(slot, color.set(shade).multiplyScalar(0.68));
    }

    // Keep estimated massing/neighborhood lights last so confidence inspection hides them in the same draw call.
    if (customPanes) {
      for (let i = 0; i < customPanes.length; i += 1) {
        const pane = customPanes[i]!;
        mesh.setMatrixAt(fixedCount + i, paneMatrix.copy(pane.matrix).scale(unitBox));
        mesh.setColorAt(fixedCount + i, pane.color);
      }
    } else {
      for (let i = sourcedCount; i < items.length; i += 1) {
        const w = items[i]!;
        dummy.position.set(w.x, w.y, w.z);
        dummy.rotation.set(0, w.yaw, 0);
        dummy.updateMatrix();
        mesh.setMatrixAt(fixedCount + (i - sourcedCount), dummy.matrix);
        mesh.setColorAt(fixedCount + (i - sourcedCount), color.set(w.color));
      }
    }

    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
    group.add(mesh);
    disposables.push(geo, mat, mesh);
  }

  return {
    group,
    setNight(active: boolean) {
      group.visible = active;
    },
    setMassingVisible(visible: boolean) {
      if (windows) windows.count = visible ? count : fixedCount;
    },
  };
}

function createLightPoolTexture(): THREE.CanvasTexture | null {
  if (
    typeof document === "undefined" ||
    (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))
  ) {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 32);
  grad.addColorStop(0, "rgba(255, 223, 148, 0.92)");
  grad.addColorStop(0.45, "rgba(255, 200, 110, 0.36)");
  grad.addColorStop(1, "rgba(255, 190, 90, 0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

export function createSurroundingsNightLights(plan: SurroundingsPlan): {
  group: THREE.Group;
  bulbCount: number;
  setNight: (active: boolean) => void;
  setWet: (wet: boolean) => void;
  dispose: () => void;
} {
  const group = new THREE.Group();
  group.name = "surroundings-night-lights";
  group.visible = false;
  group.userData = { nonPickable: true, illustrationOnly: true };

  const lamps = plan.props.filter((prop) => prop.kind === "street_light");
  const ownedDisposables: Disposable[] = [];
  let poolMat: THREE.MeshBasicMaterial | null = null;

  if (lamps.length > 0) {
    const bulbGeo = new THREE.BoxGeometry(0.56, 0.16, 0.36);
    const bulbMat = new THREE.MeshBasicMaterial({ color: "#ffdf94" });
    const bulbMesh = new THREE.InstancedMesh(bulbGeo, bulbMat, lamps.length);
    bulbMesh.name = "night-streetlamp-bulbs";
    bulbMesh.castShadow = false;
    bulbMesh.receiveShadow = false;
    bulbMesh.raycast = () => {};
    bulbMesh.userData = { nonPickable: true, illustrationOnly: true };

    const poolGeo = new THREE.CircleGeometry(4.4, 12);
    poolGeo.rotateX(-Math.PI / 2);
    const poolTexture = createLightPoolTexture();
    poolMat = new THREE.MeshBasicMaterial({
      color: "#ffd98c",
      ...(poolTexture ? { map: poolTexture } : {}),
      transparent: true,
      opacity: 0.32,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const poolMesh = new THREE.InstancedMesh(poolGeo, poolMat, lamps.length);
    poolMesh.name = "night-streetlamp-pools";
    poolMesh.castShadow = false;
    poolMesh.receiveShadow = false;
    poolMesh.raycast = () => {};
    poolMesh.userData = { nonPickable: true, illustrationOnly: true };

    const up = new THREE.Vector3(0, 1, 0);
    const baseMat = new THREE.Matrix4();
    const headOffset = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const unitScale = new THREE.Vector3(1, 1, 1);

    for (let i = 0; i < lamps.length; i += 1) {
      const lamp = lamps[i]!;
      pos.set(lamp.position[0], 0, lamp.position[1]);
      quat.setFromAxisAngle(up, -lamp.heading);
      baseMat.compose(pos, quat, unitScale);

      headOffset.makeTranslation(1.05, 5.98, 0);
      bulbMesh.setMatrixAt(i, baseMat.clone().multiply(headOffset));

      headOffset.makeTranslation(1.05, 0.062, 0);
      poolMesh.setMatrixAt(i, baseMat.clone().multiply(headOffset));
    }
    bulbMesh.instanceMatrix.needsUpdate = true;
    bulbMesh.computeBoundingBox();
    bulbMesh.computeBoundingSphere();
    poolMesh.instanceMatrix.needsUpdate = true;
    poolMesh.computeBoundingBox();
    poolMesh.computeBoundingSphere();

    group.add(bulbMesh, poolMesh);
    ownedDisposables.push(bulbGeo, bulbMat, bulbMesh, poolGeo, poolMat, poolMesh);
    if (poolTexture) ownedDisposables.push(poolTexture);
  }

  let disposed = false;
  return {
    group,
    bulbCount: lamps.length,
    setNight(active: boolean) {
      if (!disposed) group.visible = active;
    },
    setWet(wet: boolean) {
      if (!disposed && poolMat) poolMat.opacity = wet ? 0.72 : 0.32;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      group.removeFromParent();
      ownedDisposables.forEach((d) => d.dispose());
      group.clear();
    },
  };
}
