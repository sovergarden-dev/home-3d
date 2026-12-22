import * as THREE from "three";
import type { MassingPlan, PlannedMassingItem } from "@/world/enrichment/planMassing";
import type {
  MassingFacadePlan,
  PlannedFacadeInstance,
} from "@/world/enrichment/planMassingFacades";
import { hash01 } from "@/world/enrichment/planSurroundings";
import { planFocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { infillItemFrame, type UrbanInfillPlan } from "@/world/enrichment/planUrbanInfill";
import {
  pointInPolygonXZ,
  polygonsOf,
  ringWithoutClosure,
  surfaceBounds,
  surfaceCentroid,
  surfaceIntersects,
} from "@/world/geometry";
import type {
  PolygonGeometry,
  Position2,
  RoadClass,
  RoofType,
  SurfaceGeometry,
  WorldData,
} from "@/world/schema";
import { assessWallHeight } from "@/world/wallHeight";
import { HANDCRAFTED_FOCAL_BUILDING_IDS } from "./focalStreetscape";
import {
  footprintWalls,
  HouseGeometry,
  unpackHouseGeometry,
  type PackedHouseGeometry,
  type WallSegment,
} from "./houseGeometry";
import { type AtlasTileName, type HouseMaterialSet } from "./houseMaterials";
import { addFocalRoof, addHouseRoof, type RoofBuilders } from "./houseRoofs";
import { EAST_BANK_REAR, EAST_GLASS_FRONT, terraceDepth } from "./easternFrontages";
import { resolveOutwardFace } from "./focalDetails";
import { closeDistrictSection } from "./districtDisc";
import type { NightWindowPane } from "./nightIllumination";
import { EASTERN_CARRIAGEWAY } from "@/world/enrichment/boulevard";
import {
  getCachedRaisedSidewalks,
  isDeeplyImmutableWorld,
  SIDEWALK_CURB_WIDTH_METRES,
} from "./streetStyling";

type Disposable = { dispose: () => void };

export interface NeighborhoodHousesResult {
  group: THREE.Group;
  nightPanes: NightWindowPane[];
  meshCount: number;
}

type WallRole = "front" | "side" | "rear" | "courtyard";
type FacadeArchetype = "shophouse_commercial" | "tube_modern" | "saigon_classic" | "kiosk_c4";

interface IndexedPoly {
  id: string;
  polygon: PolygonGeometry;
  outer: readonly Position2[];
  holes: readonly (readonly Position2[])[];
  baseY: number;
  topY: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  qStamp: number;
}

interface IndexedRoad {
  roadId: string;
  roadClass: RoadClass;
  halfWidth: number;
  a: Position2;
  b: Position2;
  ux: number;
  uz: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  qStamp: number;
}

interface BuildingTarget {
  id: string;
  sourceId: string;
  footprint: SurfaceGeometry;
  baseElevation: number;
  wallHeight: number;
  levels: number;
  roofType: RoofType;
  wallColor: string;
  isMassing: boolean;
  allowTum: boolean;
  skipRoof: boolean;
  isCore: boolean;
  isDistant: boolean;
  isFarPeriphery: boolean;
}

const CELL_SIZE = 24;
const FLOOR_HEIGHT = 3.3;
const CORE_DETAIL_RADIUS_SQ = 50 * 50;
const DISTANT_RADIUS_SQ = 68 * 68;
const FAR_PERIPHERY_RADIUS_SQ = 120 * 120;
const EMPTY_BUCKET: readonly never[] = [];

export const SAIGON_WALL_PALETTE = [
  "#dfd3be",
  "#e6d5ad",
  "#d5ded2",
  "#d7cfc4",
  "#e2c8b0",
  "#cdd8d7",
  "#dfd8c6",
  "#d9cbb8",
  "#e4d8c1",
  "#cfd2ce",
  "#dbc5b4",
  "#d7ddcc",
] as const;

const AWNING_COLORS = ["#2f6653", "#a24c38", "#395e7d", "#b28135", "#6e3838", "#48685c"] as const;
const SIGN_COLORS = ["#2b5c58", "#7d3830", "#9a7334", "#2c4863", "#355f45", "#6a4c3e"] as const;
const TRIM_TINTS = ["#e8e2d5", "#ded7c8", "#d6d2c8", "#ece6d9"] as const;
const NIGHT_RESIDENTIAL_COLORS = ["#ffe2a6", "#ffd078", "#fff0cb", "#f5bc72"] as const;
const NIGHT_SHOP_COLORS = ["#ffdf99", "#ffd078", "#eef4ff", "#fff1cf"] as const;

export function saigonWallColorFor(id: string): string {
  return SAIGON_WALL_PALETTE[
    Math.floor(hash01(`saigon-wall|${id}`) * SAIGON_WALL_PALETTE.length) %
      SAIGON_WALL_PALETTE.length
  ]!;
}

function pointInRing2d(x: number, z: number, ring: readonly Position2[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const pi = ring[i]!;
    const pj = ring[j]!;
    const xi = pi[0];
    const zi = pi[1];
    const xj = pj[0];
    const zj = pj[1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInIndexedPoly(x: number, z: number, poly: IndexedPoly): boolean {
  if (!pointInRing2d(x, z, poly.outer)) return false;
  for (let i = 0; i < poly.holes.length; i += 1) {
    if (pointInRing2d(x, z, poly.holes[i]!)) return false;
  }
  return true;
}

class Grid<T extends { qStamp: number }> {
  private readonly cells = new Map<number, T[]>();
  private stamp = 0;

  private static cellKey(x: number, z: number): number {
    return ((x + 32768) << 16) | ((z + 32768) & 0xffff);
  }

  insert(minX: number, minZ: number, maxX: number, maxZ: number, value: T) {
    const x0 = Math.floor(minX / CELL_SIZE);
    const x1 = Math.floor(maxX / CELL_SIZE);
    const z0 = Math.floor(minZ / CELL_SIZE);
    const z1 = Math.floor(maxZ / CELL_SIZE);
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) {
        const key = Grid.cellKey(x, z);
        const bucket = this.cells.get(key);
        if (bucket) bucket.push(value);
        else this.cells.set(key, [value]);
      }
    }
  }

  queryPoint(x: number, z: number): readonly T[] {
    return (
      this.cells.get(Grid.cellKey(Math.floor(x / CELL_SIZE), Math.floor(z / CELL_SIZE))) ??
      EMPTY_BUCKET
    );
  }

  queryBox(minX: number, minZ: number, maxX: number, maxZ: number): readonly T[] {
    const x0 = Math.floor(minX / CELL_SIZE);
    const x1 = Math.floor(maxX / CELL_SIZE);
    const z0 = Math.floor(minZ / CELL_SIZE);
    const z1 = Math.floor(maxZ / CELL_SIZE);
    if (x0 === x1 && z0 === z1) {
      return this.cells.get(Grid.cellKey(x0, z0)) ?? EMPTY_BUCKET;
    }
    const stamp = (this.stamp += 1);
    const out: T[] = [];
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) {
        const bucket = this.cells.get(Grid.cellKey(x, z));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const item = bucket[i]!;
          if (item.qStamp === stamp) continue;
          item.qStamp = stamp;
          out.push(item);
        }
      }
    }
    return out;
  }
}

function closestPointOnSeg(
  px: number,
  pz: number,
  a: Position2,
  b: Position2,
): { cx: number; cz: number; dist: number } {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lenSq = dx * dx + dz * dz;
  const t =
    lenSq <= 1e-9 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / lenSq));
  const cx = a[0] + t * dx;
  const cz = a[1] + t * dz;
  return { cx, cz, dist: Math.hypot(px - cx, pz - cz) };
}

function projectionPolygon(
  wall: WallSegment,
  alongCenter: number,
  halfW: number,
  outStart: number,
  outEnd: number,
): {
  polygon: PolygonGeometry;
  corners: [Position2, Position2, Position2, Position2];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
} {
  const a0 = alongCenter - halfW;
  const a1 = alongCenter + halfW;
  const p = (along: number, out: number): Position2 => [
    wall.ax + wall.ex * along + wall.nx * out,
    wall.az + wall.ez * along + wall.nz * out,
  ];
  const c0 = p(a0, outStart);
  const c1 = p(a1, outStart);
  const c2 = p(a1, outEnd);
  const c3 = p(a0, outEnd);
  return {
    polygon: { type: "Polygon", coordinates: [[c0, c1, c2, c3, c0]] },
    corners: [c0, c1, c2, c3],
    minX: Math.min(c0[0], c1[0], c2[0], c3[0]),
    maxX: Math.max(c0[0], c1[0], c2[0], c3[0]),
    minZ: Math.min(c0[1], c1[1], c2[1], c3[1]),
    maxZ: Math.max(c0[1], c1[1], c2[1], c3[1]),
  };
}

function infillPolygon(item: UrbanInfillPlan["items"][number]): PolygonGeometry {
  const frame = infillItemFrame(item);
  const hw = item.width * 0.5;
  const hd = item.depth * 0.5;
  const tx = frame.cos;
  const tz = frame.sin;
  const nx = -frame.sin;
  const nz = frame.cos;
  const [cx, cz] = item.center;
  const pt = (u: number, v: number): Position2 => [cx + tx * u + nx * v, cz + tz * u + nz * v];
  const c0 = pt(-hw, -hd);
  const c1 = pt(hw, -hd);
  const c2 = pt(hw, hd);
  const c3 = pt(-hw, hd);
  return { type: "Polygon", coordinates: [[c0, c1, c2, c3, c0]] };
}

function makeNightPaneMatrix(
  wall: WallSegment,
  alongCenter: number,
  yCenter: number,
  width: number,
  height: number,
  outwardOffset: number,
): THREE.Matrix4 {
  const cx = wall.ax + wall.ex * alongCenter + wall.nx * outwardOffset;
  const cz = wall.az + wall.ez * alongCenter + wall.nz * outwardOffset;
  // det([ex, 0, ez], [0, 1, 0], [nx, 0, nz]) = ex * nz - ez * nx; flip tangent sign when negative so FrontSide stays outward.
  const crossY = wall.ex * wall.nz - wall.ez * wall.nx;
  const sx = crossY < 0 ? -1 : 1;
  const vecX = new THREE.Vector3(wall.ex * width * sx, 0, wall.ez * width * sx);
  const vecY = new THREE.Vector3(0, height, 0);
  const vecZ = new THREE.Vector3(wall.nx * 0.08, 0, wall.nz * 0.08);
  const matrix = new THREE.Matrix4().makeBasis(vecX, vecY, vecZ);
  matrix.setPosition(cx, yCenter, cz);
  return matrix;
}

interface PackedNightPane {
  readonly elements: Float32Array;
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface PackedNeighborhoodLayout {
  readonly corrugated: PackedHouseGeometry | null;
  readonly terrace: PackedHouseGeometry | null;
  readonly clay: PackedHouseGeometry | null;
  readonly trim: PackedHouseGeometry | null;
  readonly nightPanes: readonly PackedNightPane[];
}

interface CachedNeighborhoodEntry {
  readonly massingPlan: MassingPlan | null;
  readonly facadePlan: MassingFacadePlan | null;
  readonly infillPlan: UrbanInfillPlan | null;
  readonly layout: PackedNeighborhoodLayout;
}

const frozenNeighborhoodLayoutCache = new WeakMap<WorldData, CachedNeighborhoodEntry[]>();

export function computeNeighborhoodLayout(
  world: WorldData,
  massingPlan: MassingPlan | null | undefined,
  facadePlan: MassingFacadePlan | null | undefined,
  infillPlan: UrbanInfillPlan | null | undefined,
): PackedNeighborhoodLayout {
  const builders: RoofBuilders = {
    corrugated: new HouseGeometry(),
    terrace: new HouseGeometry(),
    clay: new HouseGeometry(),
    trim: new HouseGeometry(),
  };
  const nightPanes: Array<NightWindowPane & { distSq: number }> = [];

  // 1. Index ALL 931+ buildings (canonical + massing + infill) for party-wall and exact polygon checks.
  const buildingGrid = new Grid<IndexedPoly>();
  const massingBySourceId = new Map<string, PlannedMassingItem>();
  if (massingPlan) {
    for (const item of massingPlan.items) massingBySourceId.set(item.sourceBuildingId, item);
  }
  const landmarks = planFocalLandmarks(world, massingPlan);
  if (landmarks) {
    for (const [id, item] of landmarks.streetMassing) massingBySourceId.set(id, item);
    massingBySourceId.set(landmarks.row.sourceBuildingId, landmarks.row);
  }

  const indexSurface = (id: string, geometry: SurfaceGeometry, baseY: number, topY: number) => {
    for (const polygon of polygonsOf(geometry)) {
      const b = surfaceBounds(polygon);
      const outer = ringWithoutClosure(polygon.coordinates[0] ?? []);
      const holes =
        polygon.coordinates.length > 1
          ? polygon.coordinates.slice(1).map((ring) => ringWithoutClosure(ring))
          : EMPTY_BUCKET;
      buildingGrid.insert(b.minX - 1.5, b.minZ - 1.5, b.maxX + 1.5, b.maxZ + 1.5, {
        id,
        polygon,
        outer,
        holes,
        baseY,
        topY,
        minX: b.minX,
        minZ: b.minZ,
        maxX: b.maxX,
        maxZ: b.maxZ,
        qStamp: 0,
      });
    }
  };

  const targets: BuildingTarget[] = [];
  if (landmarks) {
    const { footprint, height } = landmarks.bankWing;
    indexSurface("illustrated-bank-wing", footprint, 0, height);
    for (const shell of landmarks.frontages.shells) {
      indexSurface(shell.featureId, shell.footprint, shell.minY, shell.maxY);
    }
  }

  for (const source of world.buildings) {
    const building = landmarks?.streetBuildings.get(source.localId) ?? source;
    if (building.hidden) continue;
    const baseElevation = building.baseElevation ?? 0;
    const massing = massingBySourceId.get(building.localId);
    const assessment = assessWallHeight(building, world.manifest.isSynthetic);

    if (massing && assessment.status === "unknown") {
      indexSurface(
        building.localId,
        massing.footprint,
        baseElevation,
        baseElevation + massing.wallHeight,
      );
      const [cx, cz] = massing.position;
      const distSq = cx * cx + cz * cz;
      targets.push({
        id: massing.localId,
        sourceId: building.localId,
        footprint: massing.footprint,
        baseElevation,
        wallHeight: massing.wallHeight,
        levels: massing.levels,
        roofType: massing.roofType,
        wallColor: saigonWallColorFor(building.localId),
        isMassing: true,
        allowTum: true,
        skipRoof: false,
        isCore: distSq <= CORE_DETAIL_RADIUS_SQ,
        isDistant: distSq > DISTANT_RADIUS_SQ,
        isFarPeriphery: distSq > FAR_PERIPHERY_RADIUS_SQ,
      });
      continue;
    }

    const renderedH = building.parts?.length
      ? Math.max(
          ...building.parts.map(
            (part) =>
              (part.baseElevation ?? baseElevation) +
              assessWallHeight(part, world.manifest.isSynthetic).renderedHeight,
          ),
        )
      : baseElevation + assessment.renderedHeight;
    indexSurface(building.localId, building.geometry, baseElevation, renderedH);

    // Non-focal known-height OSM buildings also receive Saigon roofs & restrained facades.
    if (
      assessment.status !== "unknown" &&
      assessment.renderedHeight >= 2.6 &&
      !HANDCRAFTED_FOCAL_BUILDING_IDS.has(building.localId) &&
      !building.parts?.length
    ) {
      const levels = Math.max(1, Math.round(assessment.renderedHeight / FLOOR_HEIGHT));
      const [cx, cz] = surfaceCentroid(building.geometry);
      const distSq = cx * cx + cz * cz;
      targets.push({
        id: building.localId,
        sourceId: building.localId,
        footprint: building.geometry,
        baseElevation,
        wallHeight: assessment.renderedHeight,
        levels,
        roofType: building.roofType ?? "flat",
        wallColor: building.facadeColor ?? saigonWallColorFor(building.localId),
        isMassing: false,
        allowTum: false,
        skipRoof: Boolean(building.roofColor || building.roofHeight),
        isCore: distSq <= CORE_DETAIL_RADIUS_SQ,
        isDistant: distSq > DISTANT_RADIUS_SQ,
        isFarPeriphery: distSq > FAR_PERIPHERY_RADIUS_SQ,
      });
    }
  }

  // Keep infill footprints indexed for neighbor occlusion only; infill renders strictly inside estimated-urban-infill.
  if (infillPlan) {
    for (const item of infillPlan.items) {
      indexSurface(item.localId, infillPolygon(item), 0, item.heightMetres);
      if (landmarks)
        closeDistrictSection(builders.trim, item.geometry, 0, item.heightMetres, item.bodyColor);
    }
  }

  // 2. Index surface roads for street-facing classification and exact projection clearance.
  const roadGrid = new Grid<IndexedRoad>();
  for (const road of world.roads) {
    const w = road.carriagewayWidth ?? 0;
    if (road.polylineENU.length < 2 || w <= 0 || (road.structure ?? "surface") !== "surface") {
      continue;
    }
    const halfWidth = w * 0.5;
    const pad = halfWidth + 13;
    for (let i = 0; i < road.polylineENU.length - 1; i += 1) {
      const a = road.polylineENU[i]!;
      const b = road.polylineENU[i + 1]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len <= 1e-6) continue;
      const roadClearPad = halfWidth + 0.35;
      const segMinX = Math.min(a[0], b[0]);
      const segMaxX = Math.max(a[0], b[0]);
      const segMinZ = Math.min(a[1], b[1]);
      const segMaxZ = Math.max(a[1], b[1]);
      roadGrid.insert(segMinX - pad, segMinZ - pad, segMaxX + pad, segMaxZ + pad, {
        roadId: road.localId,
        roadClass: road.roadClass,
        halfWidth,
        a,
        b,
        ux: (b[0] - a[0]) / len,
        uz: (b[1] - a[1]) / len,
        minX: segMinX - roadClearPad,
        minZ: segMinZ - roadClearPad,
        maxX: segMaxX + roadClearPad,
        maxZ: segMaxZ + roadClearPad,
        qStamp: 0,
      });
    }
  }

  // 3. Index existing planMassingFacades balconies & shops so openings center behind every balcony.
  const facadesBySourceId = new Map<string, PlannedFacadeInstance[]>();
  if (facadePlan) {
    for (const inst of facadePlan.instances) {
      const list = facadesBySourceId.get(inst.sourceBuildingId);
      if (list) list.push(inst);
      else facadesBySourceId.set(inst.sourceBuildingId, [inst]);
    }
  }

  // Multi-probe broadphase to detect party walls and occluded bays.
  const isPointBlocked = (
    ownerId: string,
    x: number,
    z: number,
    checkY: number,
    includeOwn = false,
  ): boolean => {
    const bucket = buildingGrid.queryPoint(x, z);
    for (let i = 0; i < bucket.length; i += 1) {
      const neighbor = bucket[i]!;
      if (!includeOwn && neighbor.id === ownerId) continue;
      if (neighbor.topY <= checkY + 0.35 || neighbor.baseY >= checkY + 3.0) continue;
      if (x < neighbor.minX || x > neighbor.maxX || z < neighbor.minZ || z > neighbor.maxZ)
        continue;
      if (pointInIndexedPoly(x, z, neighbor)) return true;
    }
    return false;
  };

  const bayHasFlushClearance = (
    ownerId: string,
    wall: WallSegment,
    alongCenter: number,
    halfW: number,
    yBottom: number,
  ): boolean => {
    for (const s of [-0.7, 0, 0.7] as const) {
      const a = alongCenter + halfW * s;
      if (
        isPointBlocked(
          ownerId,
          wall.ax + wall.ex * a + wall.nx * 0.25,
          wall.az + wall.ez * a + wall.nz * 0.25,
          yBottom,
          true,
        )
      ) {
        return false;
      }
    }
    return true;
  };

  const wallBlockedFraction = (ownerId: string, wall: WallSegment, checkY: number): number => {
    const stations = [0.22, 0.5, 0.78] as const;
    const depths = [0.25, 0.65, 1.15] as const;
    let blockedStations = 0;
    for (const frac of stations) {
      const along = wall.length * frac;
      const sx = wall.ax + wall.ex * along;
      const sz = wall.az + wall.ez * along;
      let stationBlocked = false;
      for (const d of depths) {
        if (isPointBlocked(ownerId, sx + wall.nx * d, sz + wall.nz * d, checkY, wall.isHole)) {
          stationBlocked = true;
          break;
        }
      }
      if (stationBlocked) blockedStations += 1;
    }
    return blockedStations / stations.length;
  };

  /** Split a wall into verified unblocked sub-spans so decorative strips never penetrate partial neighbors. */
  const findExposedWallSpans = (
    ownerId: string,
    wall: WallSegment,
    checkY: number,
    minSpanLen: number,
  ): Array<[number, number]> => {
    const segCount = Math.max(4, Math.min(16, Math.ceil(wall.length / 1.15)));
    const segLen = wall.length / segCount;
    const clearSeg: boolean[] = new Array(segCount);
    for (let i = 0; i < segCount; i += 1) {
      let blocked = false;
      for (const localT of [0.15, 0.5, 0.85] as const) {
        const along = (i + localT) * segLen;
        const sx = wall.ax + wall.ex * along;
        const sz = wall.az + wall.ez * along;
        if (
          isPointBlocked(ownerId, sx + wall.nx * 0.25, sz + wall.nz * 0.25, checkY, true) ||
          isPointBlocked(ownerId, sx + wall.nx * 0.75, sz + wall.nz * 0.75, checkY, true)
        ) {
          blocked = true;
          break;
        }
      }
      clearSeg[i] = !blocked;
    }
    const spans: Array<[number, number]> = [];
    let runStart = -1;
    for (let i = 0; i <= segCount; i += 1) {
      const open = i < segCount && clearSeg[i]!;
      if (open && runStart < 0) {
        runStart = i;
      } else if (!open && runStart >= 0) {
        const startInset = runStart === 0 ? 0.08 : 0.14;
        const endInset = i === segCount ? 0.08 : 0.14;
        const a = runStart * segLen + startInset;
        const b = i * segLen - endInset;
        if (b - a >= minSpanLen) spans.push([a, b]);
        runStart = -1;
      }
    }
    return spans;
  };

  const bayHasClearance = (
    ownerId: string,
    wall: WallSegment,
    alongCenter: number,
    halfW: number,
    yBottom: number,
    depth: number,
    requireRoadClearance: boolean,
  ): boolean => {
    // Broadphase probes across left/mid/right x depth before exact polygon check.
    for (const s of [-0.7, 0, 0.7] as const) {
      const a = alongCenter + halfW * s;
      for (const d of [0.25, Math.min(depth + 0.12, 0.65), depth + 0.15] as const) {
        if (
          isPointBlocked(
            ownerId,
            wall.ax + wall.ex * a + wall.nx * d,
            wall.az + wall.ez * a + wall.nz * d,
            yBottom,
            true,
          )
        ) {
          return false;
        }
      }
    }

    const box = projectionPolygon(wall, alongCenter, halfW + 0.04, 0.03, depth + 0.08);
    for (const neighbor of buildingGrid.queryBox(box.minX, box.minZ, box.maxX, box.maxZ)) {
      if (neighbor.topY <= yBottom + 0.15) continue;
      if (
        box.maxX < neighbor.minX ||
        box.minX > neighbor.maxX ||
        box.maxZ < neighbor.minZ ||
        box.minZ > neighbor.maxZ
      ) {
        continue;
      }
      if (surfaceIntersects(box.polygon, neighbor.polygon)) return false;
    }

    if (requireRoadClearance) {
      const roads = roadGrid.queryBox(box.minX, box.minZ, box.maxX, box.maxZ);
      const outerMidX = wall.ax + wall.ex * alongCenter + wall.nx * (depth + 0.08);
      const outerMidZ = wall.az + wall.ez * alongCenter + wall.nz * (depth + 0.08);
      for (let i = 0; i < roads.length; i += 1) {
        const seg = roads[i]!;
        if (
          box.maxX < seg.minX ||
          box.minX > seg.maxX ||
          box.maxZ < seg.minZ ||
          box.minZ > seg.maxZ
        ) {
          continue;
        }
        const minDist = seg.halfWidth + 0.35;
        if (closestPointOnSeg(outerMidX, outerMidZ, seg.a, seg.b).dist < minDist) return false;
        for (const corner of box.corners) {
          if (closestPointOnSeg(corner[0], corner[1], seg.a, seg.b).dist < minDist) return false;
        }
      }
    }
    return true;
  };

  const matchRoadForWall = (wall: WallSegment): { roadClass: RoadClass; gap: number } | null => {
    if (wall.isHole || wall.length < 2.0) return null;
    const roads = roadGrid.queryPoint(wall.midX, wall.midZ);
    let best: { roadClass: RoadClass; gap: number; score: number } | null = null;
    for (const seg of roads) {
      const hit = closestPointOnSeg(wall.midX, wall.midZ, seg.a, seg.b);
      const gap = hit.dist - seg.halfWidth;
      if (gap < -0.1 || gap > 11.5) continue;
      const vx = hit.cx - wall.midX;
      const vz = hit.cz - wall.midZ;
      const vLen = Math.hypot(vx, vz);
      const facing = vLen <= 1e-6 ? 1 : (vx * wall.nx + vz * wall.nz) / vLen;
      const align = Math.abs(wall.ex * seg.ux + wall.ez * seg.uz);
      if (facing < 0.42 || align < 0.55) continue;
      const score = gap - align * 1.2;
      if (!best || score < best.score) best = { roadClass: seg.roadClass, gap, score };
    }
    return best ? { roadClass: best.roadClass, gap: best.gap } : null;
  };

  const matchFacadeInstancesOnWall = (
    instances: readonly PlannedFacadeInstance[] | undefined,
    wall: WallSegment,
  ): PlannedFacadeInstance[] => {
    if (!instances || instances.length === 0) return [];
    const matched: PlannedFacadeInstance[] = [];
    for (const inst of instances) {
      const dx = inst.x - wall.ax;
      const dz = inst.z - wall.az;
      const along = dx * wall.ex + dz * wall.ez;
      const out = dx * wall.nx + dz * wall.nz;
      if (along < -0.25 || along > wall.length + 0.25 || out < -0.1 || out > 0.9) continue;
      const instEx = Math.cos(inst.angle);
      const instEz = -Math.sin(inst.angle);
      if (Math.abs(instEx * wall.ex + instEz * wall.ez) < 0.85) continue;
      matched.push(inst);
    }
    return matched;
  };

  const pickArchetype = (
    target: BuildingTarget,
    roadClass: RoadClass | null,
    edgeLength: number,
  ): FacadeArchetype => {
    if (target.levels <= 1 || target.wallHeight < 4.8) return "kiosk_c4";
    const r = hash01(`${target.id}|arch`);
    if (roadClass === "primary" || roadClass === "secondary") {
      if (edgeLength >= 2.8 && r < 0.62) return "shophouse_commercial";
      if (r < 0.82) return "tube_modern";
      return "saigon_classic";
    }
    if (roadClass === "residential" && edgeLength >= 3.2 && r < 0.36) return "shophouse_commercial";
    if (r < 0.34) return "saigon_classic";
    return "tube_modern";
  };

  const addWindowWithRelief = (
    target: BuildingTarget,
    wall: WallSegment,
    alongCenter: number,
    yBottom: number,
    width: number,
    height: number,
    tile: AtlasTileName,
    trimTint: string,
    hasSunshade: boolean,
    roomSeed: string,
    emitNight: boolean,
    nightIsShop = false,
  ) => {
    builders.trim.addWallPanel(wall, alongCenter, yBottom, width, height, 0.018, tile, "#ffffff");
    // Full 3D window sills & sunshade canopies on core buildings (<= 50 m); outer-ring buildings stay crisp 2-tri atlas quads.
    if (target.isCore) {
      if (
        !nightIsShop &&
        height >= 0.85 &&
        bayHasClearance(
          target.sourceId,
          wall,
          alongCenter,
          width * 0.5 + 0.06,
          yBottom - 0.06,
          0.12,
          true,
        )
      ) {
        builders.trim.addWallBox(
          wall,
          alongCenter,
          yBottom - 0.06,
          width + 0.12,
          0.06,
          0.0,
          0.1,
          { front: "paint", top: "paint", bottom: "paint", left: "paint", right: "paint" },
          trimTint,
        );
      }
      if (
        hasSunshade &&
        bayHasClearance(
          target.sourceId,
          wall,
          alongCenter,
          width * 0.5 + 0.06,
          yBottom + height,
          0.26,
          true,
        )
      ) {
        builders.trim.addWallBox(
          wall,
          alongCenter,
          yBottom + height + 0.02,
          width + 0.18,
          0.075,
          0.0,
          0.24,
          { front: "paint", top: "paint", bottom: "paint", left: "paint", right: "paint" },
          trimTint,
        );
      }
    }

    if (!emitNight) return;
    const prob = nightIsShop ? 0.48 : 0.38;
    if (hash01(`${roomSeed}|lit`) >= prob) return;
    const palette = nightIsShop ? NIGHT_SHOP_COLORS : NIGHT_RESIDENTIAL_COLORS;
    const colorHex =
      palette[Math.floor(hash01(`${roomSeed}|col`) * palette.length) % palette.length]!;
    const brightness = nightIsShop
      ? 0.94 + hash01(`${roomSeed}|bri`) * 0.14
      : 0.72 + hash01(`${roomSeed}|bri`) * 0.28;
    const [cx, cz] = [
      wall.ax + wall.ex * alongCenter + wall.nx * 0.03,
      wall.az + wall.ez * alongCenter + wall.nz * 0.03,
    ];
    const distSq = cx * cx + cz * cz;
    if (distSq > 245 * 245) return;
    // Keyed per roomSeed so every pane of the same room shares identical tint and brightness.
    const paneW = nightIsShop ? width * 0.86 : width * 0.76;
    const paneH = nightIsShop ? height * 0.78 : height * 0.74;
    const paneY = nightIsShop ? yBottom + height * 0.54 : yBottom + height * 0.52;
    nightPanes.push({
      matrix: makeNightPaneMatrix(wall, alongCenter, paneY, paneW, paneH, 0.028),
      color: new THREE.Color(colorHex).multiplyScalar(brightness),
      distSq,
    });
  };

  const addAcUnit = (
    target: BuildingTarget,
    wall: WallSegment,
    alongCenter: number,
    yBottom: number,
  ) => {
    if (!target.isCore) return;
    if (!bayHasClearance(target.sourceId, wall, alongCenter, 0.42, yBottom, 0.34, true)) return;
    builders.trim.addWallBox(
      wall,
      alongCenter,
      yBottom,
      0.72,
      0.48,
      0.01,
      0.29,
      { front: "fan", left: "paint", right: "paint", top: "paint", bottom: "paint" },
      "#e8e6df",
    );
  };

  if (landmarks) {
    const { pavement, yard } = landmarks;
    // Flush paving fills the space between existing raised runs and the recessed street walls.
    for (const surface of landmarks.paving) {
      builders.terrace.addMetricRoofPolygon(surface, () => 0, 1, 0, 2, 2, "#b6b6aa");
    }
    const edge = footprintWalls(pavement)[0]!;
    const pavingY = 0.036;
    builders.terrace.addMetricRoofPolygon(
      pavement,
      () => pavingY,
      edge.ex,
      edge.ez,
      2,
      2,
      "#bcbdb5",
    );
    // The raised runs retain their ramp profiles under the same paving finish as the rest of the row.
    for (const run of getCachedRaisedSidewalks(world).runs) {
      if (run.roadId !== EASTERN_CARRIAGEWAY || run.origin !== "estimated_procedural") continue;
      if (!run.points.every((point) => pointInPolygonXZ(point.curb[0], point.curb[1], pavement)))
        continue;
      for (let i = 1; i < run.points.length; i++) {
        const a = run.points[i - 1]!;
        const b = run.points[i]!;
        const finish: PolygonGeometry = {
          type: "Polygon",
          coordinates: [[[...a.curb], [...b.curb], [...b.outer], [...a.outer], [...a.curb]]],
        };
        builders.terrace.addMetricRoofPolygon(
          finish,
          (x, z) => {
            const atStart =
              (x === a.curb[0] && z === a.curb[1]) || (x === a.outer[0] && z === a.outer[1]);
            return (atStart ? a.topY : b.topY) + 0.005;
          },
          edge.ex,
          edge.ez,
          2,
          2,
          "#bcbdb5",
        );
      }
    }
    const cornerLength = resolveOutwardFace(yard.geometry, -1, 0)!.length;
    const curbLength = edge.length - cornerLength;
    const width = SIDEWALK_CURB_WIDTH_METRES;
    const count = Math.ceil(curbLength / 0.85);
    const pitch = curbLength / count;
    for (let i = 0; i < count; i++) {
      const along = cornerLength + (i + 0.5) * pitch;
      builders.terrace.addWorldBox(
        edge.ax + along * edge.ex - (width * edge.nx) / 2,
        pavingY,
        edge.az + along * edge.ez - (width * edge.nz) / 2,
        edge.ex,
        edge.ez,
        pitch - 0.012,
        width,
        0.01,
        {},
        i % 2 ? "#d8d5c8" : "#d1cfc2",
        true,
      );
    }
    builders.terrace.addMetricRoofPolygon(
      polygonsOf(yard.geometry)[0]!,
      () => (yard.baseElevation ?? 0) + 0.09,
      edge.ex,
      edge.ez,
      2,
      2,
      "#9c8c71",
    );
    const { loft, townhouse, returnShop, southShop, rear, forecourt } = landmarks.frontages;
    const apron = footprintWalls(forecourt)[1]!;
    builders.terrace.addMetricRoofPolygon(
      forecourt,
      () => 0.012,
      apron.ex,
      apron.ez,
      3.2,
      3.2,
      "#b7ac9b",
    );
    for (const shell of [loft, townhouse, returnShop, southShop, rear]) {
      addHouseRoof(
        {
          id: shell.featureId,
          footprint: shell.footprint,
          baseElevation: 0,
          wallHeight: shell.maxY,
          roofType: shell === southShop || shell === rear ? "corrugated" : "flat",
          wallColor: saigonWallColorFor(shell.featureId),
          levels: shell === loft || shell === townhouse ? 2 : 1,
        },
        builders,
      );
    }
    const awning = landmarks.streetBuildings.get("building-focal-north-awning")!;
    addFocalRoof(awning.parts![1]!, builders);
    const glass = landmarks.streetBuildings.get(EAST_GLASS_FRONT)!;
    const face = resolveOutwardFace(glass.geometry, -1, 0)!;
    addFocalRoof(glass, builders, { face, depth: terraceDepth(face) });
    for (const id of [EAST_BANK_REAR, "building-focal-east-c10f630e"]) {
      addFocalRoof(
        world.buildings.find((b) => b.localId === id)!,
        builders,
      );
    }
  }
  // 4. Build roofs and facades for every target building.
  for (const target of targets) {
    if (landmarks)
      closeDistrictSection(
        builders.trim,
        target.footprint,
        target.baseElevation,
        target.wallHeight,
        target.wallColor,
      );
    if (!target.skipRoof) {
      addHouseRoof(
        {
          id: target.id,
          footprint: target.footprint,
          baseElevation: target.baseElevation,
          wallHeight: target.wallHeight,
          roofType: target.roofType,
          wallColor: target.wallColor,
          levels: target.levels,
          allowTum: target.allowTum,
          detailed: target.isCore,
          distant: target.isDistant,
          farHorizon: target.isFarPeriphery,
          roofBays: landmarks && target.id === landmarks.row.localId ? landmarks.shopCount : 1,
        },
        builders,
      );
    }

    const trimTint =
      TRIM_TINTS[Math.floor(hash01(`${target.id}|trim`) * TRIM_TINTS.length) % TRIM_TINTS.length]!;
    const walls = footprintWalls(target.footprint, true);
    const facadeInstances = facadesBySourceId.get(target.sourceId);

    // First classify street-facing walls so remaining exposed walls take strict side/rear roles.
    const wallMeta = walls.map((wall) => {
      const roadMatch = matchRoadForWall(wall);
      const matchedFacades = matchFacadeInstancesOnWall(facadeInstances, wall);
      const blocked = wallBlockedFraction(target.sourceId, wall, target.baseElevation + 1.2);
      const isFront =
        !wall.isHole && blocked < 0.65 && (roadMatch !== null || matchedFacades.length > 0);
      return { wall, roadMatch, matchedFacades, blocked, isFront, role: "side" as WallRole };
    });

    const primaryFront = wallMeta
      .filter((m) => m.isFront)
      .sort((a, b) => (a.roadMatch?.gap ?? 99) - (b.roadMatch?.gap ?? 99))[0];

    for (const m of wallMeta) {
      if (m.wall.isHole) {
        m.role = "courtyard";
      } else if (m.isFront) {
        m.role = "front";
      } else if (primaryFront) {
        const dot = m.wall.nx * primaryFront.wall.nx + m.wall.nz * primaryFront.wall.nz;
        m.role = dot < -0.55 ? "rear" : "side";
      } else {
        m.role = "side";
      }
    }

    const floors = Math.max(1, Math.min(6, target.levels));
    const floorH = target.wallHeight / floors;
    const emitNight = target.isMassing;

    for (let wIdx = 0; wIdx < wallMeta.length; wIdx += 1) {
      const meta = wallMeta[wIdx]!;
      const { wall, role, roadMatch, matchedFacades } = meta;
      if (wall.length < 1.8) continue;
      if (target.id === landmarks?.row.localId && wall.nz > 0.9) continue;

      // Full-height party wall check: if even upper floors are blocked, skip entirely.
      const topCheckY = target.baseElevation + Math.max(1.2, target.wallHeight - 1.6);
      if (meta.blocked >= 0.65 && wallBlockedFraction(target.sourceId, wall, topCheckY) >= 0.65) {
        continue;
      }

      if (role === "front") {
        const archetype = pickArchetype(target, roadMatch?.roadClass ?? null, wall.length);
        const shopInstances = matchedFacades.filter((i) => i.kind === "shop_shutter");
        const signInstances = matchedFacades.filter((i) => i.kind === "shop_sign_band");
        const balconySlabs = matchedFacades.filter((i) => i.kind === "balcony_slab");
        const balconyRailings = matchedFacades.filter((i) => i.kind === "balcony_railing");

        // Horizontal floor-slab stringcourse ledges & subtle plinth base on core street-facing fronts.
        if (target.isCore && wall.length >= 2.6 && meta.blocked < 0.65) {
          if (
            bayHasClearance(
              target.sourceId,
              wall,
              wall.length * 0.5,
              wall.length * 0.48,
              target.baseElevation,
              0.04,
              true,
            )
          ) {
            builders.trim.addWallBox(
              wall,
              wall.length * 0.5,
              target.baseElevation,
              wall.length - 0.08,
              0.34,
              0,
              0.03,
              { front: "paint", top: "paint", left: "paint", right: "paint" },
              "#9b978d",
              { bottom: true },
            );
          }
          for (let f = 1; f < floors; f += 1) {
            const bandY = target.baseElevation + f * floorH - 0.06;
            if (wallBlockedFraction(target.sourceId, wall, bandY) >= 0.65) continue;
            if (
              !bayHasClearance(
                target.sourceId,
                wall,
                wall.length * 0.5,
                wall.length * 0.48,
                bandY,
                0.08,
                true,
              )
            ) {
              continue;
            }
            builders.trim.addWallBox(
              wall,
              wall.length * 0.5,
              bandY,
              wall.length - 0.04,
              0.12,
              0,
              0.065,
              { front: "paint", top: "paint", bottom: "paint" },
              trimTint,
              { left: true, right: true },
            );
          }
        }

        // Ground floor (floor 0): synchronized with planMassingFacades shops or archetype-authored.
        if (meta.blocked < 0.65 && floorH >= 2.4) {
          const groundY = target.baseElevation;
          if (shopInstances.length > 0) {
            for (const shop of shopInstances) {
              const along = (shop.x - wall.ax) * wall.ex + (shop.z - wall.az) * wall.ez;
              const isOpenShop = hash01(`${target.id}|open-shop|${wIdx}`) < 0.55;
              builders.trim.addWallPanel(
                wall,
                along,
                shop.y - shop.sy * 0.5,
                shop.sx * 0.96,
                shop.sy * 0.96,
                0.078,
                isOpenShop ? "shop" : "shutter",
                "#ffffff",
              );
              if (isOpenShop && emitNight) {
                addWindowWithRelief(
                  target,
                  wall,
                  along,
                  shop.y - shop.sy * 0.5 + 0.08,
                  shop.sx * 0.88,
                  shop.sy * 0.84,
                  "shop",
                  trimTint,
                  false,
                  `${target.id}:shop:${wIdx}`,
                  true,
                  true,
                );
              }
            }
            for (const sign of signInstances) {
              const along = (sign.x - wall.ax) * wall.ex + (sign.z - wall.az) * wall.ez;
              builders.trim.addWallPanel(
                wall,
                along,
                sign.y - sign.sy * 0.5,
                sign.sx * 0.96,
                sign.sy * 0.92,
                0.088,
                "signboard",
                sign.color,
              );
            }
          } else {
            const doorW = Math.max(1.45, Math.min(wall.length * 0.68, 3.4));
            const doorH = Math.min(2.35, floorH - 0.55);
            const doorAlong = wall.length * 0.5;
            if (archetype === "shophouse_commercial") {
              const openShop = hash01(`${target.id}|shop-open|${wIdx}`) < 0.58;
              const tile: AtlasTileName = openShop
                ? "shop"
                : hash01(`${target.id}|shop-gate|${wIdx}`) < 0.6
                  ? "shutter"
                  : "ironGate";
              addWindowWithRelief(
                target,
                wall,
                doorAlong,
                groundY + 0.04,
                doorW,
                doorH,
                tile,
                trimTint,
                false,
                `${target.id}:gshop:${wIdx}`,
                emitNight && openShop,
                true,
              );
              // Roller shutter housing drum above closed shutter on core buildings.
              if (
                target.isCore &&
                tile === "shutter" &&
                bayHasClearance(
                  target.sourceId,
                  wall,
                  doorAlong,
                  doorW * 0.5,
                  groundY + doorH,
                  0.24,
                  true,
                )
              ) {
                builders.trim.addWallBox(
                  wall,
                  doorAlong,
                  groundY + doorH + 0.02,
                  doorW + 0.14,
                  0.24,
                  0,
                  0.22,
                  { front: "paint", bottom: "paint", top: "paint", left: "paint", right: "paint" },
                  "#7f8688",
                );
              }
              // Framed muted Vietnamese fascia signboard (3D box on core, flush 2-tri panel on outer ring / tight setbacks).
              const signY = groundY + Math.min(floorH - 0.48, doorH + 0.28);
              if (signY + 0.42 <= target.baseElevation + target.wallHeight - 0.1) {
                const signW = Math.min(wall.length - 0.3, doorW + 0.35);
                const signColor =
                  SIGN_COLORS[
                    Math.floor(hash01(`${target.id}|sign-col|${wIdx}`) * SIGN_COLORS.length) %
                      SIGN_COLORS.length
                  ]!;
                if (
                  target.isCore &&
                  bayHasClearance(target.sourceId, wall, doorAlong, signW * 0.5, signY, 0.1, true)
                ) {
                  builders.trim.addWallBox(
                    wall,
                    doorAlong,
                    signY,
                    signW,
                    0.42,
                    0,
                    0.09,
                    {
                      front: "signboard",
                      top: "paint",
                      bottom: "paint",
                      left: "paint",
                      right: "paint",
                    },
                    signColor,
                  );
                } else {
                  builders.trim.addWallPanel(
                    wall,
                    doorAlong,
                    signY,
                    signW,
                    0.42,
                    0.02,
                    "signboard",
                    signColor,
                  );
                }
              }
              // Clearance-verified 3D sloped retractable awning on core buildings (headroom >= 2.30 m!).
              const awningTopY = groundY + Math.min(floorH - 0.16, 2.88);
              const awningDrop = 0.24;
              const awningValance = 0.15;
              if (
                target.isCore &&
                awningTopY - awningDrop - awningValance >= groundY + 2.3 &&
                hash01(`${target.id}|awning|${wIdx}`) < 0.72
              ) {
                let resolvedDepth = 0;
                for (const candidateDepth of [0.76, 0.56, 0.38] as const) {
                  if (
                    bayHasClearance(
                      target.sourceId,
                      wall,
                      doorAlong,
                      doorW * 0.5 + 0.08,
                      groundY + 2.1,
                      candidateDepth + 0.06,
                      true,
                    )
                  ) {
                    resolvedDepth = candidateDepth;
                    break;
                  }
                }
                if (resolvedDepth > 0) {
                  const awningColor =
                    AWNING_COLORS[
                      Math.floor(hash01(`${target.id}|awn-c|${wIdx}`) * AWNING_COLORS.length) %
                        AWNING_COLORS.length
                    ]!;
                  builders.trim.addSlopedAwning(
                    wall,
                    doorAlong,
                    awningTopY,
                    Math.min(wall.length - 0.28, doorW + 0.22),
                    resolvedDepth,
                    awningDrop,
                    awningValance,
                    "awning",
                    awningColor,
                  );
                }
              }
            } else if (archetype === "saigon_classic") {
              const tile: AtlasTileName =
                hash01(`${target.id}|cl-g|${wIdx}`) < 0.5 ? "ironGate" : "shop";
              addWindowWithRelief(
                target,
                wall,
                doorAlong,
                groundY + 0.04,
                Math.min(doorW, 2.7),
                doorH,
                tile,
                trimTint,
                false,
                `${target.id}:gclassic:${wIdx}`,
                emitNight && tile === "shop",
                true,
              );
              // Classic mini clay-tile rain eave (diềm mái ngói) on core buildings.
              const eaveTopY = groundY + Math.min(floorH - 0.2, 2.82);
              if (
                target.isCore &&
                eaveTopY - 0.22 >= groundY + 2.3 &&
                bayHasClearance(
                  target.sourceId,
                  wall,
                  wall.length * 0.5,
                  wall.length * 0.44,
                  groundY + 2.2,
                  0.38,
                  true,
                )
              ) {
                builders.trim.addSlopedAwning(
                  wall,
                  wall.length * 0.5,
                  eaveTopY,
                  wall.length - 0.2,
                  0.34,
                  0.16,
                  0.06,
                  "paint",
                  "#9b4e38",
                );
              }
            } else {
              // Modern tube house or level-4 kiosk ground entry.
              const isCommercialKiosk =
                archetype === "kiosk_c4" &&
                (roadMatch?.roadClass === "primary" || roadMatch?.roadClass === "secondary") &&
                hash01(`${target.id}|kiosk-shop|${wIdx}`) < 0.5;
              const tile: AtlasTileName = isCommercialKiosk
                ? "shop"
                : hash01(`${target.id}|res-g|${wIdx}`) < 0.55
                  ? "ironGate"
                  : "shutter";
              addWindowWithRelief(
                target,
                wall,
                doorAlong,
                groundY + 0.04,
                Math.min(doorW, 2.6),
                doorH,
                tile,
                trimTint,
                false,
                `${target.id}:gkiosk:${wIdx}`,
                emitNight && isCommercialKiosk,
                true,
              );
              if (isCommercialKiosk) {
                const signY = groundY + Math.min(floorH - 0.46, doorH + 0.24);
                if (signY + 0.38 <= target.baseElevation + target.wallHeight - 0.08) {
                  const signW = Math.min(wall.length - 0.28, doorW + 0.25);
                  const signColor =
                    SIGN_COLORS[
                      Math.floor(hash01(`${target.id}|ksign|${wIdx}`) * SIGN_COLORS.length) %
                        SIGN_COLORS.length
                    ]!;
                  if (
                    target.isCore &&
                    bayHasClearance(target.sourceId, wall, doorAlong, signW * 0.5, signY, 0.1, true)
                  ) {
                    builders.trim.addWallBox(
                      wall,
                      doorAlong,
                      signY,
                      signW,
                      0.38,
                      0,
                      0.08,
                      {
                        front: "signboard",
                        top: "paint",
                        bottom: "paint",
                        left: "paint",
                        right: "paint",
                      },
                      signColor,
                    );
                  } else {
                    builders.trim.addWallPanel(
                      wall,
                      doorAlong,
                      signY,
                      signW,
                      0.38,
                      0.02,
                      "signboard",
                      signColor,
                    );
                  }
                }
              }
              const canopyY = groundY + Math.min(floorH - 0.22, 2.52);
              if (
                target.isCore &&
                canopyY >= groundY + 2.32 &&
                bayHasClearance(
                  target.sourceId,
                  wall,
                  doorAlong,
                  Math.min(doorW, 2.6) * 0.5 + 0.12,
                  canopyY,
                  0.38,
                  true,
                )
              ) {
                builders.trim.addWallBox(
                  wall,
                  doorAlong,
                  canopyY,
                  Math.min(wall.length - 0.24, Math.min(doorW, 2.6) + 0.3),
                  0.1,
                  0,
                  0.34,
                  { front: "paint", top: "paint", bottom: "paint", left: "paint", right: "paint" },
                  trimTint,
                );
              }
            }
          }
        }

        // Enhance existing planMassingFacades balcony railings with crisp grille/glass atlas texture.
        for (const rail of balconyRailings) {
          const along = (rail.x - wall.ax) * wall.ex + (rail.z - wall.az) * wall.ez;
          const outFront =
            (rail.x - wall.ax) * wall.nx + (rail.z - wall.az) * wall.nz + rail.sz * 0.5 + 0.008;
          const railTile: AtlasTileName = archetype === "tube_modern" ? "glass" : "grille";
          builders.trim.addWallPanel(
            wall,
            along,
            rail.y - rail.sy * 0.5,
            rail.sx * 0.98,
            rail.sy * 0.96,
            outFront,
            railTile,
            "#ffffff",
          );
        }

        // Upper floors (floor 1..N-1): synchronized with balcony_slab centers to guarantee 0 pier straddles!
        for (let f = 1; f < floors; f += 1) {
          const fy = target.baseElevation + f * floorH;
          if (wallBlockedFraction(target.sourceId, wall, fy + 1.0) >= 0.65) continue;

          const floorBalcony = balconySlabs.find((slab) => Math.abs(slab.y - (fy + 0.075)) < 0.9);
          const windowTile: AtlasTileName = archetype === "saigon_classic" ? "casement" : "window";

          if (floorBalcony) {
            // Center tall French balcony doors directly on the balcony center!
            const balAlong =
              (floorBalcony.x - wall.ax) * wall.ex + (floorBalcony.z - wall.az) * wall.ez;
            const doorW = Math.max(1.15, Math.min(1.65, floorBalcony.sx * 0.56));
            const doorH = Math.min(2.22, floorH - 0.62);
            addWindowWithRelief(
              target,
              wall,
              balAlong,
              fy + 0.16,
              doorW,
              doorH,
              "doors",
              trimTint,
              false,
              `${target.id}:f${f}:bal:${wIdx}`,
              emitNight,
            );
            // Flanking side window only when balcony bay is wide enough with zero straddle.
            if (floorBalcony.sx >= 3.0) {
              const sideOffset = doorW * 0.5 + 0.68;
              const sideAlong =
                balAlong + sideOffset + 0.45 < wall.length - 0.35
                  ? balAlong + sideOffset
                  : balAlong - sideOffset > 0.45
                    ? balAlong - sideOffset
                    : -1;
              if (sideAlong > 0) {
                addWindowWithRelief(
                  target,
                  wall,
                  sideAlong,
                  fy + 0.92,
                  0.82,
                  Math.min(1.32, floorH - 1.3),
                  windowTile,
                  trimTint,
                  false,
                  `${target.id}:f${f}:bal:${wIdx}`,
                  emitNight,
                );
              }
            }
            if (f === 1 && hash01(`${target.id}|ac-front|${wIdx}`) < 0.42) {
              const acAlong = balAlong + floorBalcony.sx * 0.5 + 0.45;
              if (acAlong < wall.length - 0.5) addAcUnit(target, wall, acAlong, fy + 0.35);
            }
            continue;
          }

          // No planMassingFacades balcony on this floor: author 3D Saigon balcony on ~42% of core street fronts when clear.
          const synthBalW = Math.min(wall.length - 0.45, Math.max(1.8, wall.length * 0.66));
          let synthBalDepth = 0;
          if (
            target.isCore &&
            wall.length >= 2.8 &&
            balconySlabs.length === 0 &&
            hash01(`${target.id}|sbal|${wIdx}`) < 0.42
          ) {
            for (const candDepth of [0.56, 0.38] as const) {
              if (
                bayHasClearance(
                  target.sourceId,
                  wall,
                  wall.length * 0.5,
                  synthBalW * 0.5 + 0.06,
                  fy,
                  candDepth + 0.08,
                  true,
                )
              ) {
                synthBalDepth = candDepth;
                break;
              }
            }
          }
          if (synthBalDepth > 0) {
            const balCenter = wall.length * 0.5;
            builders.trim.addWallBox(
              wall,
              balCenter,
              fy,
              synthBalW,
              0.14,
              0,
              synthBalDepth,
              { front: "paint", top: "paint", bottom: "paint", left: "paint", right: "paint" },
              trimTint,
            );
            const railTile: AtlasTileName = archetype === "tube_modern" ? "glass" : "grille";
            builders.trim.addWallBox(
              wall,
              balCenter,
              fy + 0.14,
              synthBalW,
              0.86,
              synthBalDepth - 0.06,
              synthBalDepth,
              { front: railTile, back: railTile, top: "paint", left: "paint", right: "paint" },
              "#ffffff",
            );
            const doorW = Math.max(1.15, Math.min(1.55, synthBalW * 0.52));
            addWindowWithRelief(
              target,
              wall,
              balCenter,
              fy + 0.14,
              doorW,
              Math.min(2.2, floorH - 0.62),
              "doors",
              trimTint,
              false,
              `${target.id}:f${f}:sbal:${wIdx}`,
              emitNight,
            );
            if (f === 1 && hash01(`${target.id}|ac-sb|${wIdx}`) < 0.38 && wall.length >= 3.4) {
              const acAlong = balCenter + synthBalW * 0.5 + 0.38;
              if (acAlong < wall.length - 0.42) addAcUnit(target, wall, acAlong, fy + 0.34);
            }
            continue;
          }

          const maxCols = target.isFarPeriphery ? 2 : 4;
          const cols = Math.max(1, Math.min(maxCols, Math.floor((wall.length - 0.7) / 2.25)));
          const baySpan = (wall.length - 0.7) / cols;
          const winW = Math.max(0.85, Math.min(1.38, baySpan - 0.55));
          const winH = Math.min(1.45, floorH - 1.25);

          // Decorative vertical framing fins on core modern tube houses when clearance allows.
          if (target.isCore && archetype === "tube_modern" && wall.length >= 3.2 && f === 1) {
            for (const endAlong of [0.16, wall.length - 0.16] as const) {
              if (!bayHasClearance(target.sourceId, wall, endAlong, 0.12, fy, 0.16, true)) continue;
              builders.trim.addWallBox(
                wall,
                endAlong,
                fy,
                0.18,
                target.wallHeight - f * floorH - 0.08,
                0,
                0.14,
                { front: "paint", left: "paint", right: "paint", top: "paint" },
                trimTint,
              );
            }
          }

          for (let c = 0; c < cols; c += 1) {
            const along = 0.35 + (c + 0.5) * baySpan;
            const clear = target.isCore
              ? bayHasClearance(target.sourceId, wall, along, winW * 0.5, fy + 0.85, 0.25, false)
              : bayHasFlushClearance(target.sourceId, wall, along, winW * 0.5, fy + 0.85);
            if (!clear) {
              continue;
            }
            // Occasional louver breeze-block accent on one stairwell column of tube houses.
            const isLouverBay =
              archetype === "tube_modern" &&
              cols >= 2 &&
              c === cols - 1 &&
              hash01(`${target.id}|louver-bay`) < 0.28;
            if (isLouverBay) {
              builders.trim.addWallPanel(
                wall,
                along,
                fy + 0.72,
                Math.min(winW, 0.95),
                Math.min(1.7, floorH - 1.0),
                0.02,
                "louvers",
                "#ffffff",
              );
              continue;
            }
            addWindowWithRelief(
              target,
              wall,
              along,
              fy + 0.88,
              winW,
              winH,
              windowTile,
              trimTint,
              true,
              `${target.id}:f${f}:c${c}:${wIdx}`,
              emitNight,
            );
          }

          // Compact AC condenser unit tucked cleanly on upper front wall when space allows.
          if (f === 1 && hash01(`${target.id}|ac-f|${wIdx}`) < 0.35 && wall.length >= 3.2) {
            addAcUnit(target, wall, wall.length - 0.58, fy + 0.26);
          }
        }
        continue;
      }

      if (role === "side") {
        const isTallExposedSlab =
          !target.isFarPeriphery &&
          floors >= 3 &&
          wall.length >= 6.0 &&
          wallBlockedFraction(target.sourceId, wall, target.baseElevation + floorH * 1.5) < 0.5;

        // Ground-contact concrete skirting strictly clamped to verified exposed spans (never penetrates partial neighbors).
        if (!target.isFarPeriphery && wall.length >= 3.2) {
          for (const [spanA, spanB] of findExposedWallSpans(
            target.sourceId,
            wall,
            target.baseElevation + 0.22,
            2.2,
          )) {
            builders.trim.addWallPanel(
              wall,
              (spanA + spanB) * 0.5,
              target.baseElevation,
              spanB - spanA,
              0.42,
              0.012,
              "paint",
              "#8c877d",
            );
          }
        }

        // Floor-slab drip ledges strictly split to verified exposed spans; guaranteed on tall exposed non-party slabs.
        if (
          !target.isFarPeriphery &&
          floors >= 2 &&
          wall.length >= 3.2 &&
          (isTallExposedSlab ||
            hash01(`${target.id}|side-band|${wIdx}`) < (target.isCore ? 0.65 : 0.78))
        ) {
          for (let f = 1; f < floors; f += 1) {
            const bandY = target.baseElevation + f * floorH - 0.05;
            for (const [spanA, spanB] of findExposedWallSpans(target.sourceId, wall, bandY, 2.0)) {
              const spanCenter = (spanA + spanB) * 0.5;
              const spanW = spanB - spanA;
              if (target.isCore) {
                builders.trim.addWallBox(
                  wall,
                  spanCenter,
                  bandY,
                  spanW,
                  0.09,
                  0,
                  0.045,
                  { front: "paint", top: "paint", bottom: "paint", left: "paint", right: "paint" },
                  trimTint,
                );
              } else {
                builders.trim.addWallPanel(
                  wall,
                  spanCenter,
                  bandY,
                  spanW,
                  0.11,
                  0.014,
                  "paint",
                  trimTint,
                );
              }
            }
          }
        }

        // Subtle vertical concrete column / weathered plaster joint inside the widest exposed span on long side slabs.
        if (
          !target.isFarPeriphery &&
          floors >= 2 &&
          wall.length >= 7.5 &&
          (isTallExposedSlab ||
            (meta.blocked < 0.35 && hash01(`${target.id}|side-seam|${wIdx}`) < 0.52))
        ) {
          const upperSpans = findExposedWallSpans(
            target.sourceId,
            wall,
            target.baseElevation + floorH,
            2.6,
          );
          const widest = upperSpans.sort((a, b) => b[1] - b[0] - (a[1] - a[0]))[0];
          if (widest) {
            const seamAlong =
              widest[0] +
              (widest[1] - widest[0]) * (0.42 + hash01(`${target.id}|ss-pos|${wIdx}`) * 0.16);
            if (
              bayHasFlushClearance(
                target.sourceId,
                wall,
                seamAlong,
                0.2,
                target.baseElevation + 0.5,
              ) &&
              bayHasFlushClearance(
                target.sourceId,
                wall,
                seamAlong,
                0.2,
                target.baseElevation + floorH,
              )
            ) {
              builders.trim.addWallPanel(
                wall,
                seamAlong,
                target.baseElevation + 0.42,
                0.22,
                Math.max(1.2, target.wallHeight - 0.6),
                0.011,
                "paint",
                trimTint,
              );
            }
          }
        }

        // Compact stairwell breeze-block / high vents on exposed side walls out to 115 m (never on party walls).
        if (
          !target.isFarPeriphery &&
          floors >= 2 &&
          wall.length >= 4.0 &&
          (isTallExposedSlab ||
            hash01(`${target.id}|side-vent|${wIdx}`) < (target.isDistant ? 0.45 : 0.28))
        ) {
          const isLouver = hash01(`${target.id}|sv-kind|${wIdx}`) < 0.72;
          const relPos = 0.32 + hash01(`${target.id}|sv-pos|${wIdx}`) * 0.36;
          for (let f = 1; f < floors; f += 1) {
            const fy = target.baseElevation + f * floorH + 1.15;
            const spans = findExposedWallSpans(target.sourceId, wall, fy, 1.4);
            const widest = spans.sort((a, b) => b[1] - b[0] - (a[1] - a[0]))[0];
            if (!widest) continue;
            const ventAlong = widest[0] + (widest[1] - widest[0]) * relPos;
            const clear = target.isCore
              ? bayHasClearance(target.sourceId, wall, ventAlong, 0.42, fy, 0.35, false)
              : bayHasFlushClearance(target.sourceId, wall, ventAlong, 0.42, fy);
            if (!clear) continue;
            builders.trim.addWallPanel(
              wall,
              ventAlong,
              fy,
              0.68,
              0.92,
              0.018,
              isLouver ? "louvers" : "window",
              "#ffffff",
            );
          }
        }

        // 3D box AC outdoor units on ~38% of exposed multi-story side walls.
        if (floors >= 2 && wall.length >= 3.0 && hash01(`${target.id}|side-ac|${wIdx}`) < 0.38) {
          const acCount = wall.length >= 7.0 ? 2 : 1;
          for (let k = 0; k < acCount; k += 1) {
            const frac = acCount === 1 ? 0.55 : k === 0 ? 0.32 : 0.72;
            const along = wall.length * frac;
            const acFloor = Math.min(floors - 1, 1 + (k % Math.max(1, floors - 1)));
            const acY = target.baseElevation + acFloor * floorH + 0.45;
            addAcUnit(target, wall, along, acY);
          }
        }
        continue;
      }

      // Rear or courtyard exposed walls: span-clamped plinth + slab lines + restrained upper openings within 115 m.
      if (role === "rear" || role === "courtyard") {
        if (target.isFarPeriphery) continue;
        const isTallExposedRear =
          role === "rear" &&
          floors >= 3 &&
          wall.length >= 6.0 &&
          wallBlockedFraction(target.sourceId, wall, target.baseElevation + floorH * 1.5) < 0.5;
        if (role === "rear" && wall.length >= 3.2) {
          for (const [spanA, spanB] of findExposedWallSpans(
            target.sourceId,
            wall,
            target.baseElevation + 0.22,
            2.2,
          )) {
            builders.trim.addWallPanel(
              wall,
              (spanA + spanB) * 0.5,
              target.baseElevation,
              spanB - spanA,
              0.42,
              0.012,
              "paint",
              "#8c877d",
            );
          }
        }
        if (
          role === "rear" &&
          floors >= 2 &&
          wall.length >= 3.6 &&
          (isTallExposedRear || hash01(`${target.id}|rear-band|${wIdx}`) < 0.68)
        ) {
          for (let f = 1; f < floors; f += 1) {
            const bandY = target.baseElevation + f * floorH - 0.05;
            for (const [spanA, spanB] of findExposedWallSpans(target.sourceId, wall, bandY, 2.0)) {
              builders.trim.addWallPanel(
                wall,
                (spanA + spanB) * 0.5,
                bandY,
                spanB - spanA,
                0.11,
                0.014,
                "paint",
                trimTint,
              );
            }
          }
        }
        const allowOpenings =
          role === "courtyard" ||
          isTallExposedRear ||
          hash01(`${target.id}|rear-win|${wIdx}`) < (target.isDistant ? 0.34 : 0.38);
        if (!allowOpenings || wall.length < 2.6) continue;
        const maxCols = role === "courtyard" ? 2 : 1;
        const cols = Math.max(1, Math.min(maxCols, Math.floor((wall.length - 1.0) / 3.0)));
        for (let f = 1; f < floors; f += 1) {
          const fy = target.baseElevation + f * floorH + 0.95;
          for (let c = 0; c < cols; c += 1) {
            const along = ((c + 0.5) / cols) * (wall.length - 1.0) + 0.5;
            const clear = target.isCore
              ? bayHasClearance(target.sourceId, wall, along, 0.55, fy, 0.35, false)
              : bayHasFlushClearance(target.sourceId, wall, along, 0.55, fy);
            if (!clear) continue;
            if (target.isDistant) {
              builders.trim.addWallPanel(
                wall,
                along,
                fy,
                0.78,
                1.0,
                0.018,
                hash01(`${target.id}|rv|${wIdx}:${f}`) < 0.55 ? "louvers" : "casement",
                "#ffffff",
              );
              continue;
            }
            addWindowWithRelief(
              target,
              wall,
              along,
              fy,
              0.92,
              1.18,
              role === "courtyard" ? "window" : "casement",
              trimTint,
              false,
              `${target.id}:r${f}:c${c}:${wIdx}`,
              emitNight && role === "rear",
            );
          }
        }
      }
    }
  }

  // 5. Add restrained rear/side architectural relief on exposed non-focal faces of tall focal corner blocks
  // so foreground South/West wings (not authored by focalStreetscape) read as cohesive Saigon buildings.
  const focalSecondaryBackings: ReadonlyArray<{
    id: string;
    floors: number;
    trimTint: string;
    allowWall: (w: WallSegment) => boolean;
  }> = [
    {
      id: "building-focal-corner-sw",
      floors: 4,
      trimTint: "#ebe3d5",
      allowWall: (w) => w.nx < -0.5 || w.nz > 0.5,
    },
    {
      id: "building-focal-corner-nw",
      floors: 4,
      trimTint: "#d4dce2",
      allowWall: (w) => w.nx < -0.5 || w.nz < -0.5,
    },
  ];
  for (const spec of focalSecondaryBackings) {
    const building =
      landmarks?.streetBuildings.get(spec.id) ??
      world.buildings.find((b) => b.localId === spec.id && !b.hidden);
    if (!building) continue;
    const wallHeight = assessWallHeight(building, world.manifest.isSynthetic).renderedHeight;
    if (wallHeight < 6) continue;
    const baseY = building.baseElevation ?? 0;
    const floorH = wallHeight / spec.floors;
    const walls = footprintWalls(building.geometry, false);
    const pseudoTarget: BuildingTarget = {
      id: building.localId,
      sourceId: building.localId,
      footprint: building.geometry,
      baseElevation: baseY,
      wallHeight,
      levels: spec.floors,
      roofType: building.roofType ?? "flat",
      wallColor: building.facadeColor ?? "#d7c9b6",
      isMassing: false,
      allowTum: false,
      skipRoof: true,
      isCore: true,
      isDistant: false,
      isFarPeriphery: false,
    };
    for (let wIdx = 0; wIdx < walls.length; wIdx += 1) {
      const wall = walls[wIdx]!;
      if (!spec.allowWall(wall) || wall.length < 3.2) continue;
      // Floor-slab drip bands and parapet rim molding along exposed rear/side wings.
      for (let f = 1; f <= spec.floors; f += 1) {
        const bandY = baseY + f * floorH - (f === spec.floors ? 0.14 : 0.06);
        if (
          !bayHasClearance(
            building.localId,
            wall,
            wall.length * 0.5,
            wall.length * 0.48,
            bandY,
            0.08,
            true,
          )
        ) {
          continue;
        }
        builders.trim.addWallBox(
          wall,
          wall.length * 0.5,
          bandY,
          wall.length - 0.08,
          f === spec.floors ? 0.16 : 0.11,
          0,
          0.06,
          { front: "paint", top: "paint", bottom: "paint" },
          spec.trimTint,
          { left: true, right: true },
        );
      }
      // Recessed upper-floor windows + stairwell breeze blocks + AC condensers.
      const cols = Math.max(1, Math.min(5, Math.floor((wall.length - 1.2) / 3.2)));
      const span = (wall.length - 1.2) / cols;
      for (let f = 1; f < spec.floors; f += 1) {
        const fy = baseY + f * floorH + 0.92;
        for (let c = 0; c < cols; c += 1) {
          const along = 0.6 + (c + 0.5) * span;
          if (!bayHasClearance(building.localId, wall, along, 0.65, fy, 0.3, false)) continue;
          const isStairwell = cols >= 3 && c === cols - 1;
          if (isStairwell) {
            builders.trim.addWallPanel(
              wall,
              along,
              fy - 0.12,
              0.92,
              1.55,
              0.018,
              "louvers",
              "#ffffff",
            );
          } else {
            addWindowWithRelief(
              pseudoTarget,
              wall,
              along,
              fy,
              1.18,
              1.35,
              "window",
              spec.trimTint,
              true,
              `${spec.id}:rear:f${f}:c${c}:${wIdx}`,
              true,
            );
          }
        }
      }
      if (wall.length >= 6.0) {
        addAcUnit(pseudoTarget, wall, wall.length * 0.22, baseY + floorH + 0.35);
        addAcUnit(pseudoTarget, wall, wall.length * 0.78, baseY + floorH * 2 + 0.35);
      }
    }
  }

  // Prioritize closest rooms/shops first so the hard <= 2,600 cap illuminates the visible neighborhood densely.
  nightPanes.sort((a, b) => a.distSq - b.distSq);

  return {
    corrugated: builders.corrugated.pack(),
    terrace: builders.terrace.pack(),
    clay: builders.clay.pack(),
    trim: builders.trim.pack(),
    nightPanes: nightPanes.map(({ matrix, color }) => ({
      elements: new Float32Array(matrix.elements),
      r: color.r,
      g: color.g,
      b: color.b,
    })),
  };
}

function getNeighborhoodLayout(
  world: WorldData,
  massingPlan: MassingPlan | null | undefined,
  facadePlan: MassingFacadePlan | null | undefined,
  infillPlan: UrbanInfillPlan | null | undefined,
): PackedNeighborhoodLayout {
  const mKey = massingPlan ?? null;
  const fKey = facadePlan ?? null;
  const iKey = infillPlan ?? null;
  if (isDeeplyImmutableWorld(world)) {
    const entries = frozenNeighborhoodLayoutCache.get(world);
    const hit = entries?.find(
      (entry) =>
        entry.massingPlan === mKey && entry.facadePlan === fKey && entry.infillPlan === iKey,
    );
    if (hit) return hit.layout;
    const layout = computeNeighborhoodLayout(world, massingPlan, facadePlan, infillPlan);
    const nextEntry: CachedNeighborhoodEntry = {
      massingPlan: mKey,
      facadePlan: fKey,
      infillPlan: iKey,
      layout,
    };
    if (entries) {
      if (entries.length >= 4) entries.shift();
      entries.push(nextEntry);
    } else {
      frozenNeighborhoodLayoutCache.set(world, [nextEntry]);
    }
    return layout;
  }
  return computeNeighborhoodLayout(world, massingPlan, facadePlan, infillPlan);
}

export function buildNeighborhoodHouses(
  world: WorldData,
  massingPlan: MassingPlan | null | undefined,
  facadePlan: MassingFacadePlan | null | undefined,
  infillPlan: UrbanInfillPlan | null | undefined,
  materials: HouseMaterialSet,
  disposables: Disposable[],
  prepared?: PackedNeighborhoodLayout,
): NeighborhoodHousesResult {
  const group = new THREE.Group();
  group.name = "neighborhood-houses";
  group.userData = {
    nonPickable: true,
    origin: "estimated_procedural",
    estimated: true,
  };

  const layout = prepared ?? getNeighborhoodLayout(world, massingPlan, facadePlan, infillPlan);
  let meshCount = 0;
  const attach = (
    name: string,
    packed: PackedHouseGeometry | null,
    material: THREE.Material,
    castShadow: boolean,
    receiveShadow: boolean,
    disableRaycast: boolean,
    renderOrder = 0,
  ) => {
    if (!packed) return;
    const geometry = unpackHouseGeometry(packed);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    mesh.renderOrder = renderOrder;
    // Keep roof meshes raycastable for vertical height probes (pickFeature skips mergedStatic automatically).
    if (disableRaycast) mesh.raycast = () => {};
    mesh.userData = {
      nonPickable: true,
      origin: "estimated_procedural",
      estimated: true,
      mergedStatic: true,
    };
    group.add(mesh);
    disposables.push(geometry);
    meshCount += 1;
  };

  // Render textured roofs before extruded massing shells so Early-Z rejects covered flat top-cap pixels.
  attach(
    "neighborhood-roofs:corrugated",
    layout.corrugated,
    materials.roofCorrugated,
    false,
    true,
    false,
    -2,
  );
  attach(
    "neighborhood-roofs:terrace",
    layout.terrace,
    materials.roofTerrace,
    false,
    true,
    false,
    -2,
  );
  attach("neighborhood-roofs:clay", layout.clay, materials.roofClay, false, true, false, -2);
  attach("neighborhood-facades:trim", layout.trim, materials.trimAtlas, false, true, true, 0);

  return {
    group,
    nightPanes: layout.nightPanes.map((pane) => ({
      matrix: new THREE.Matrix4().fromArray(pane.elements),
      color: new THREE.Color(pane.r, pane.g, pane.b),
    })),
    meshCount,
  };
}
