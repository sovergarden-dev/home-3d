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
  setNight: (active: boolean, minutes?: number) => void;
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
  framed?: {
    buildingIds: ReadonlySet<string>;
    panes: readonly THREE.Matrix4[];
    sourcePaneCount: number;
  },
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
  let sourceWindowCount = sourcedCount;
  const litPanes =
    framed?.panes.filter((_, index) => {
      const lit = hash01(`pane:${index}`) < 0.44;
      if (lit && index < framed.sourcePaneCount) sourceWindowCount++;
      return lit;
    }) ?? [];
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

  const eveningColors = windows?.instanceColor?.array.slice();
  let lastQuarter = -1;
  const streetGlowMesh = createCoreNightStreetGlowMesh(world, disposables);
  if (streetGlowMesh) group.add(streetGlowMesh);

  return {
    group,
    setNight(active: boolean, minutes = 1200) {
      group.visible = active;
      const quarter = Math.floor(minutes / 15);
      if (!active || !windows?.instanceColor || !eveningColors || quarter === lastQuarter) return;
      lastQuarter = quarter;
      const hour = quarter / 4;
      const late = hour < 12 ? hour + 24 : hour;
      const colors = windows.instanceColor;
      for (let i = 0; i < colors.count; i++) {
        const close = 20 + 5 * hash01("window:" + i);
        const dimming =
          i % 5 === 0 ? 1 : 1 - 0.89 * THREE.MathUtils.smoothstep(late, close, close + 1);
        colors.setXYZ(
          i,
          eveningColors[3 * i]! * dimming,
          eveningColors[3 * i + 1]! * dimming,
          eveningColors[3 * i + 2]! * dimming,
        );
      }
      colors.needsUpdate = true;
    },
    setMassingVisible(visible: boolean) {
      if (windows) windows.count = visible ? count : Math.min(sourceWindowCount, fixedCount);
    },
  };
}

interface StreetGlowPool {
  x: number;
  y: number;
  z: number;
  radius: number;
  color: string;
  intensity: number;
}

const CORE_STREET_GLOW_RADIUS_SQ = 90 * 90;
const SIDEWALK_SPILL_RADIUS_SQ = 70 * 70;
const MAX_CORE_STREET_POOLS = 36;
const POOL_RADIAL_SEGMENTS = 16;

function isArterialRoadClass(roadClass: string | undefined): boolean {
  return roadClass === "primary" || roadClass === "secondary" || roadClass === "tertiary";
}

/** Texture-free vertex-colored additive radial glow mesh (night-only, <= 1.8k tris, 1 draw, 0 PointLights). */
function createCoreNightStreetGlowMesh(
  world: WorldData,
  disposables: Disposable[],
): THREE.Mesh | null {
  const pools: StreetGlowPool[] = [];
  const nearExisting = (x: number, z: number, minDistSq: number) => {
    for (let i = 0; i < pools.length; i += 1) {
      const p = pools[i]!;
      const dx = p.x - x;
      const dz = p.z - z;
      if (dx * dx + dz * dz < minDistSq) return true;
    }
    return false;
  };

  // 1. Collect surface road junction nodes & arterial carriageway lamp pools within 90 m.
  const nodeDegree = new Map<
    string,
    { x: number; z: number; baseY: number; count: number; maxHalfW: number }
  >();
  const arterialSegments: Array<{
    ax: number;
    az: number;
    bx: number;
    bz: number;
    len: number;
    baseY: number;
    halfW: number;
  }> = [];

  for (const road of world.roads) {
    if (road.elevationLayer !== 0 || road.structure === "bridge" || road.structure === "tunnel") {
      continue;
    }
    const pts = road.polylineENU;
    if (pts.length < 2) continue;
    const baseY = road.baseElevation ?? 0;
    const halfW = (road.carriagewayWidth ?? 7) * 0.5;
    const arterial = isArterialRoadClass(road.roadClass);

    for (let i = 0; i < pts.length; i += 1) {
      const [px, pz] = pts[i]!;
      if (px * px + pz * pz <= CORE_STREET_GLOW_RADIUS_SQ) {
        const key = `${Math.round(px * 0.5)},${Math.round(pz * 0.5)}`;
        const entry = nodeDegree.get(key);
        const degInc = i > 0 && i < pts.length - 1 ? 2 : 1;
        if (entry) {
          entry.count += degInc;
          if (halfW > entry.maxHalfW) entry.maxHalfW = halfW;
        } else {
          nodeDegree.set(key, { x: px, z: pz, baseY, count: degInc, maxHalfW: halfW });
        }
      }
      if (i + 1 >= pts.length) continue;
      const [nx, nz] = pts[i + 1]!;
      const mx = (px + nx) * 0.5;
      const mz = (pz + nz) * 0.5;
      if (mx * mx + mz * mz > CORE_STREET_GLOW_RADIUS_SQ) continue;
      const len = Math.hypot(nx - px, nz - pz);
      if (arterial && len >= 3) {
        arterialSegments.push({ ax: px, az: pz, bx: nx, bz: nz, len, baseY, halfW });
      }
    }
  }

  // Prioritize intersection pools closest to the focal center so central crossings read clearly at night.
  const junctions = [...nodeDegree.values()]
    .filter((n) => n.count >= 3)
    .sort((a, b) => a.x * a.x + a.z * a.z - (b.x * b.x + b.z * b.z));

  for (const j of junctions) {
    if (pools.length >= 12) break;
    if (nearExisting(j.x, j.z, 13 * 13)) continue;
    pools.push({
      x: j.x,
      y: j.baseY + 0.075,
      z: j.z,
      radius: Math.min(10.5, Math.max(7.2, j.maxHalfW * 1.45)),
      color: "#ffcf7a",
      intensity: 0.96,
    });
  }

  // Step warm curb-anchored streetlamp washes along primary/secondary/tertiary arterials within 90 m.
  arterialSegments.sort(
    (a, b) =>
      (a.ax + a.bx) * (a.ax + a.bx) +
      (a.az + a.bz) * (a.az + a.bz) -
      ((b.ax + b.bx) * (b.ax + b.bx) + (b.az + b.bz) * (b.az + b.bz)),
  );
  for (const seg of arterialSegments) {
    if (pools.length >= 24) break;
    const steps = Math.max(1, Math.floor(seg.len / 15));
    const nx = -(seg.bz - seg.az) / seg.len;
    const nz = (seg.bx - seg.ax) / seg.len;
    const curbOffset = Math.max(1.8, seg.halfW * 0.68);
    for (let s = 0; s < steps; s += 1) {
      if (pools.length >= 24) break;
      const t = (s + 0.5) / steps;
      const side = s % 2 === 0 ? 1 : -1;
      const x = seg.ax + (seg.bx - seg.ax) * t + nx * curbOffset * side;
      const z = seg.az + (seg.bz - seg.az) * t + nz * curbOffset * side;
      if (x * x + z * z > CORE_STREET_GLOW_RADIUS_SQ) continue;
      if (nearExisting(x, z, 11 * 11)) continue;
      pools.push({
        x,
        y: seg.baseY + 0.075,
        z,
        radius: Math.min(8.6, Math.max(6.2, seg.halfW * 1.22)),
        color: "#ffcf7a",
        intensity: 0.8,
      });
    }
  }

  // 2. Warm storefront sidewalk spill pools along focal/core street-facing shophouses (above raised curb y = +0.215 m).
  const sidewalkPoolsStart = pools.length;
  const nearSidewalkPool = (x: number, z: number, minDistSq: number) => {
    for (let i = sidewalkPoolsStart; i < pools.length; i += 1) {
      const p = pools[i]!;
      const dx = p.x - x;
      const dz = p.z - z;
      if (dx * dx + dz * dz < minDistSq) return true;
    }
    return false;
  };

  if (arterialSegments.length > 0) {
    const coreBuildings = world.buildings
      .filter((b) => !b.hidden)
      .map((b) => {
        const [cx, cz] = surfaceCentroid(b.geometry);
        return { b, cx, cz, distSq: cx * cx + cz * cz };
      })
      .filter((entry) => entry.distSq <= SIDEWALK_SPILL_RADIUS_SQ)
      .sort((a, b) => a.distSq - b.distSq);

    for (const { b } of coreBuildings) {
      if (pools.length >= MAX_CORE_STREET_POOLS) break;
      const poly = polygonsOf(b.geometry)[0];
      const outer = poly?.coordinates[0];
      if (!outer) continue;
      const ring = ringWithoutClosure(outer);
      if (ring.length < 3) continue;
      const ccwSign = signedRingArea(ring) >= 0 ? 1 : -1;
      let best: { x: number; z: number; baseY: number; gapSq: number } | null = null;
      for (let i = 0; i < ring.length; i += 1) {
        const p0 = ring[i]!;
        const p1 = ring[(i + 1) % ring.length]!;
        const dx = p1[0] - p0[0];
        const dz = p1[1] - p0[1];
        const len = Math.hypot(dx, dz);
        if (len < 2.6) continue;
        const nx = (dz / len) * ccwSign;
        const nz = -(dx / len) * ccwSign;
        const mx = (p0[0] + p1[0]) * 0.5;
        const mz = (p0[1] + p1[1]) * 0.5;
        const sx = mx + nx * 1.25;
        const sz = mz + nz * 1.25;
        for (const seg of arterialSegments) {
          const sdx = seg.bx - seg.ax;
          const sdz = seg.bz - seg.az;
          const l2 = sdx * sdx + sdz * sdz;
          const proj = Math.max(0, Math.min(1, ((sx - seg.ax) * sdx + (sz - seg.az) * sdz) / l2));
          const qx = seg.ax + sdx * proj;
          const qz = seg.az + sdz * proj;
          const distToAxis = Math.hypot(sx - qx, sz - qz);
          const curbGap = distToAxis - seg.halfW;
          if (curbGap < 0.2 || curbGap > 4.2) continue;
          const towardDot = (qx - mx) * nx + (qz - mz) * nz;
          if (towardDot <= 0) continue;
          const gapSq = curbGap * curbGap;
          if (!best || gapSq < best.gapSq) {
            best = { x: sx, z: sz, baseY: seg.baseY, gapSq };
          }
        }
      }
      if (!best || nearSidewalkPool(best.x, best.z, 8.5 * 8.5)) continue;
      pools.push({
        x: best.x,
        y: best.baseY + 0.215,
        z: best.z,
        radius: 4.2,
        color: "#ffd996",
        intensity: 0.72,
      });
    }
  }

  if (pools.length === 0) return null;

  // Build 16-segment 2-ring concentric radial discs (quadratic-soft 1.0 -> 0.22 -> 0.0) in one indexed BufferGeometry.
  const segs = POOL_RADIAL_SEGMENTS;
  const vertsPerPool = 1 + segs * 2;
  const indicesPerPool = segs * 3 + segs * 6;
  const positions = new Float32Array(pools.length * vertsPerPool * 3);
  const colors = new Float32Array(pools.length * vertsPerPool * 3);
  const indices = new Uint16Array(pools.length * indicesPerPool);
  const col = new THREE.Color();
  const cosTable = new Float32Array(segs);
  const sinTable = new Float32Array(segs);
  for (let s = 0; s < segs; s += 1) {
    const a = (s / segs) * Math.PI * 2;
    cosTable[s] = Math.cos(a);
    sinTable[s] = Math.sin(a);
  }

  let iCursor = 0;
  for (let pIdx = 0; pIdx < pools.length; pIdx += 1) {
    const pool = pools[pIdx]!;
    col.set(pool.color).multiplyScalar(pool.intensity);
    const vBase = pIdx * vertsPerPool;
    const cOff = vBase * 3;
    positions[cOff] = pool.x;
    positions[cOff + 1] = pool.y;
    positions[cOff + 2] = pool.z;
    colors[cOff] = col.r;
    colors[cOff + 1] = col.g;
    colors[cOff + 2] = col.b;

    const midR = pool.radius * 0.48;
    for (let s = 0; s < segs; s += 1) {
      const ca = cosTable[s]!;
      const sa = sinTable[s]!;
      const mOff = (vBase + 1 + s) * 3;
      positions[mOff] = pool.x + ca * midR;
      positions[mOff + 1] = pool.y;
      positions[mOff + 2] = pool.z + sa * midR;
      colors[mOff] = col.r * 0.22;
      colors[mOff + 1] = col.g * 0.22;
      colors[mOff + 2] = col.b * 0.22;

      const oOff = (vBase + 1 + segs + s) * 3;
      positions[oOff] = pool.x + ca * pool.radius;
      positions[oOff + 1] = pool.y;
      positions[oOff + 2] = pool.z + sa * pool.radius;
      colors[oOff] = 0;
      colors[oOff + 1] = 0;
      colors[oOff + 2] = 0;
    }

    for (let s = 0; s < segs; s += 1) {
      const next = (s + 1) % segs;
      const m0 = vBase + 1 + s;
      const m1 = vBase + 1 + next;
      const o0 = vBase + 1 + segs + s;
      const o1 = vBase + 1 + segs + next;
      // Upward (+Y) CCW winding in right-handed (X East, Z South) frame.
      indices[iCursor++] = vBase;
      indices[iCursor++] = m1;
      indices[iCursor++] = m0;
      indices[iCursor++] = m0;
      indices[iCursor++] = m1;
      indices[iCursor++] = o1;
      indices[iCursor++] = m0;
      indices[iCursor++] = o1;
      indices[iCursor++] = o0;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();

  const mat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.22,
    fog: false,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "night-street-glow-pools";
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.raycast = () => {};
  mesh.userData = { nonPickable: true, illustrationOnly: true };
  disposables.push(geo, mat);
  return mesh;
}

export function createLightPoolTexture(): THREE.CanvasTexture | null {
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
