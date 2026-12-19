/**
 * Seeded surroundings generator (ADR §5.3, PR-2 scope: street trees and street furniture).
 *
 * Pure and order-independent: every random draw is hash(seed | stable key | slot), where the
 * stable key is the OSM-derived localId (stable-local-id-v2 embeds the OSM way id). There is no
 * Math.random, no Date and no cross-feature accumulation; roads are visited in localId order and
 * the output is sorted by localId. Tier only takes a prefix of one fixed priority order, so
 * low ⊆ mid ⊆ high. The canonical world is never mutated and nothing produced here is a collider.
 */
import { isDeeplyImmutableWorld } from "@/engine/world/streetStyling";
import { pointInPolygonXZ, polygonsOf, ringWithoutClosure, surfaceCentroid } from "../geometry";
import type {
  LandmarkProp,
  LinearRing,
  PolygonGeometry,
  Position2,
  Provenance,
  RoadClass,
  RoadSegment,
  TreeFeature,
  WorldData,
} from "../schema";
import {
  SURROUNDINGS_TIER_CAPS,
  type DetailTier,
  type EnrichmentLayer,
  type TreeArchetype,
} from "./schema";

export type SurroundingsPropKind =
  Exclude<LandmarkProp["kind"], "unknown"> | "parked_motorbike" | "vendor_cart";

export interface PlannedTree extends TreeFeature {
  height: number;
  archetype: TreeArchetype;
  origin: "osm" | "estimated_procedural";
}

export interface PlannedProp extends Omit<LandmarkProp, "kind"> {
  kind: SurroundingsPropKind;
  /** Rotation about the vertical axis in radians (three.js Y). */
  heading: number;
  origin: "osm" | "estimated_procedural";
  /** Body colour index for vehicles and carts; renderers map it to a palette. */
  variant: number;
}

export interface SurroundingsPlan {
  tier: DetailTier;
  seed: number;
  trees: PlannedTree[];
  props: PlannedProp[];
}

/* ------------------------------------------------------------------ PRNG */

function fnv1a(text: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** One mulberry32 step seeded by FNV-1a of the key; returns [0, 1). */
export function hash01(key: string) {
  let t = (fnv1a(key) + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/* ------------------------------------------------------------- geometry */

const CELL = 8;
const BUILDING_CLEARANCE = 0.6;
const BUILDING_CLEARANCE_SQ = BUILDING_CLEARANCE * BUILDING_CLEARANCE;
const JUNCTION_RADIUS = 6;
const JUNCTION_RADIUS_SQ = JUNCTION_RADIUS * JUNCTION_RADIUS;
const CARRIAGEWAY_MARGIN = 0.4;
const round2 = (value: number) => Math.round(value * 100) / 100;
const EMPTY_GRID_LIST: readonly never[] = Object.freeze([]);

/** Same width inference as the life graph (engine/life/graph.ts) when OSM has no width. */
export function roadWidth(road: RoadSegment) {
  const raw = road.carriagewayWidth;
  const value =
    raw !== undefined && Number.isFinite(raw) && raw > 0
      ? raw
      : road.roadClass === "primary"
        ? 9
        : road.roadClass === "secondary"
          ? 7
          : road.roadClass === "alley"
            ? 3.2
            : 5.5;
  return Math.max(2, Math.min(30, value));
}

interface Segment {
  a: Position2;
  b: Position2;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  halfWidth: number;
  clearanceSq: number;
  roadId: string;
}

function distanceSqToSegment(px: number, pz: number, a: Position2, b: Position2) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lengthSq = dx * dx + dz * dz;
  const t =
    lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / lengthSq));
  const ox = px - (a[0] + t * dx);
  const oz = pz - (a[1] + t * dz);
  return ox * ox + oz * oz;
}

class Grid<T> {
  private readonly columns = new Map<number, Map<number, T[]>>();
  constructor(private readonly cellSize = CELL) {}
  insert(minX: number, minZ: number, maxX: number, maxZ: number, item: T) {
    const startX = Math.floor(minX / this.cellSize);
    const endX = Math.floor(maxX / this.cellSize);
    const startZ = Math.floor(minZ / this.cellSize);
    const endZ = Math.floor(maxZ / this.cellSize);
    for (let x = startX; x <= endX; x++) {
      let col = this.columns.get(x);
      if (!col) {
        col = new Map<number, T[]>();
        this.columns.set(x, col);
      }
      for (let z = startZ; z <= endZ; z++) {
        const list = col.get(z);
        if (list) list.push(item);
        else col.set(z, [item]);
      }
    }
  }
  near(p: Position2): readonly T[] {
    return (
      this.columns.get(Math.floor(p[0] / this.cellSize))?.get(Math.floor(p[1] / this.cellSize)) ??
      EMPTY_GRID_LIST
    );
  }
}

interface IndexedBuildingPolygon {
  polygon: PolygonGeometry;
  rings: LinearRing[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

interface BuildingShape {
  polygons: IndexedBuildingPolygon[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

/** Static spatial context derived from the base world only (set semantics, order-free). */
export interface PlacementContext {
  homeCentre: Position2;
  buildings: Grid<BuildingShape>;
  segments: Grid<Segment>;
  junctions: Grid<Position2>;
}

const frozenPlacementContextCache = new WeakMap<WorldData, PlacementContext>();

export function surroundingsHomeCentre(world: WorldData): Position2 {
  const homeLot = world.lots.find((lot) => lot.confirmed && lot.status === "empty");
  return homeLot ? surfaceCentroid(homeLot.geometry) : [0, 0];
}

export function createPlacementContext(world: WorldData): PlacementContext {
  const cacheable = isDeeplyImmutableWorld(world);
  if (cacheable) {
    const cached = frozenPlacementContextCache.get(world);
    if (cached) return cached;
  }
  const buildings = new Grid<BuildingShape>();
  for (let bi = 0; bi < world.buildings.length; bi++) {
    const building = world.buildings[bi]!;
    if (building.hidden) continue;
    const rawPolys = polygonsOf(building.geometry);
    const indexedPolys: IndexedBuildingPolygon[] = [];
    let bMinX = Infinity;
    let bMinZ = Infinity;
    let bMaxX = -Infinity;
    let bMaxZ = -Infinity;
    for (let pi = 0; pi < rawPolys.length; pi++) {
      const polygon = rawPolys[pi]!;
      const outer = polygon.coordinates[0];
      if (!outer || outer.length === 0) continue;
      let pMinX = Infinity;
      let pMinZ = Infinity;
      let pMaxX = -Infinity;
      let pMaxZ = -Infinity;
      for (let vi = 0; vi < outer.length; vi++) {
        const pt = outer[vi]!;
        const x = pt[0];
        const z = pt[1];
        if (x < pMinX) pMinX = x;
        if (x > pMaxX) pMaxX = x;
        if (z < pMinZ) pMinZ = z;
        if (z > pMaxZ) pMaxZ = z;
      }
      if (pMinX < bMinX) bMinX = pMinX;
      if (pMaxX > bMaxX) bMaxX = pMaxX;
      if (pMinZ < bMinZ) bMinZ = pMinZ;
      if (pMaxZ > bMaxZ) bMaxZ = pMaxZ;
      const rings: LinearRing[] = new Array(polygon.coordinates.length);
      for (let ri = 0; ri < polygon.coordinates.length; ri++) {
        rings[ri] = ringWithoutClosure(polygon.coordinates[ri]!);
      }
      indexedPolys.push({
        polygon,
        rings,
        minX: pMinX - BUILDING_CLEARANCE,
        minZ: pMinZ - BUILDING_CLEARANCE,
        maxX: pMaxX + BUILDING_CLEARANCE,
        maxZ: pMaxZ + BUILDING_CLEARANCE,
      });
    }
    if (indexedPolys.length === 0) continue;
    const minX = bMinX - BUILDING_CLEARANCE;
    const minZ = bMinZ - BUILDING_CLEARANCE;
    const maxX = bMaxX + BUILDING_CLEARANCE;
    const maxZ = bMaxZ + BUILDING_CLEARANCE;
    buildings.insert(minX, minZ, maxX, maxZ, { polygons: indexedPolys, minX, minZ, maxX, maxZ });
  }
  const segments = new Grid<Segment>();
  const ends: Array<{ p: Position2; roadId: string }> = [];
  const endGrid = new Grid<{ p: Position2; roadId: string }>(2);
  for (let ri = 0; ri < world.roads.length; ri++) {
    const road = world.roads[ri]!;
    const pts = road.polylineENU;
    const halfWidth = roadWidth(road) / 2;
    const pad = halfWidth + CARRIAGEWAY_MARGIN;
    const clearanceSq = pad * pad;
    for (let index = 0; index < pts.length - 1; index++) {
      const a = pts[index]!;
      const b = pts[index + 1]!;
      const minX = (a[0] < b[0] ? a[0] : b[0]) - pad;
      const minZ = (a[1] < b[1] ? a[1] : b[1]) - pad;
      const maxX = (a[0] > b[0] ? a[0] : b[0]) + pad;
      const maxZ = (a[1] > b[1] ? a[1] : b[1]) + pad;
      segments.insert(minX, minZ, maxX, maxZ, {
        a,
        b,
        minX,
        minZ,
        maxX,
        maxZ,
        halfWidth,
        clearanceSq,
        roadId: road.localId,
      });
    }
    if (pts.length >= 2) {
      const first = { p: pts[0]!, roadId: road.localId };
      const last = { p: pts[pts.length - 1]!, roadId: road.localId };
      ends.push(first, last);
      endGrid.insert(first.p[0] - 1, first.p[1] - 1, first.p[0] + 1, first.p[1] + 1, first);
      endGrid.insert(last.p[0] - 1, last.p[1] - 1, last.p[0] + 1, last.p[1] + 1, last);
    }
  }
  // A junction is a road end shared by 3+ road ends, or a road end touching another road's body.
  const junctions = new Grid<Position2>();
  for (let ei = 0; ei < ends.length; ei++) {
    const end = ends[ei]!;
    const ex = end.p[0];
    const ez = end.p[1];
    let shared = 0;
    const nearEnds = endGrid.near(end.p);
    for (let oi = 0; oi < nearEnds.length; oi++) {
      const other = nearEnds[oi]!;
      const dx = other.p[0] - ex;
      const dz = other.p[1] - ez;
      if (dx * dx + dz * dz < 1) {
        shared++;
        if (shared >= 3) break;
      }
    }
    let touchesBody = false;
    if (shared < 3) {
      const nearSegs = segments.near(end.p);
      for (let si = 0; si < nearSegs.length; si++) {
        const segment = nearSegs[si]!;
        if (
          segment.roadId !== end.roadId &&
          distanceSqToSegment(ex, ez, segment.a, segment.b) < 1
        ) {
          touchesBody = true;
          break;
        }
      }
    }
    if (shared >= 3 || touchesBody) {
      const r = JUNCTION_RADIUS;
      junctions.insert(ex - r, ez - r, ex + r, ez + r, end.p);
    }
  }
  const ctx: PlacementContext = {
    homeCentre: surroundingsHomeCentre(world),
    buildings,
    segments,
    junctions,
  };
  if (cacheable) frozenPlacementContextCache.set(world, ctx);
  return ctx;
}

export type RejectReason = "home" | "building" | "carriageway" | "junction" | null;

/** Placement invariants shared by the generator and the tests (ADR §8.4). */
export function rejectReason(
  context: PlacementContext,
  p: Position2,
  homeExclusionRadius: number,
): RejectReason {
  const px = p[0];
  const pz = p[1];
  const hdx = px - context.homeCentre[0];
  const hdz = pz - context.homeCentre[1];
  if (homeExclusionRadius > 0 && hdx * hdx + hdz * hdz < homeExclusionRadius * homeExclusionRadius)
    return "home";
  const nearBuildings = context.buildings.near(p);
  for (let bi = 0; bi < nearBuildings.length; bi++) {
    const building = nearBuildings[bi]!;
    if (px < building.minX || px > building.maxX || pz < building.minZ || pz > building.maxZ)
      continue;
    const polys = building.polygons;
    for (let pi = 0; pi < polys.length; pi++) {
      const poly = polys[pi]!;
      if (px < poly.minX || px > poly.maxX || pz < poly.minZ || pz > poly.maxZ) continue;
      if (pointInPolygonXZ(px, pz, poly.polygon)) return "building";
      const rings = poly.rings;
      for (let ri = 0; ri < rings.length; ri++) {
        const points = rings[ri]!;
        const len = points.length;
        for (let index = 0; index < len; index++) {
          const a = points[index]!;
          const b = points[index + 1 === len ? 0 : index + 1]!;
          if (distanceSqToSegment(px, pz, a, b) < BUILDING_CLEARANCE_SQ) return "building";
        }
      }
    }
  }
  const nearSegs = context.segments.near(p);
  for (let si = 0; si < nearSegs.length; si++) {
    const segment = nearSegs[si]!;
    if (px < segment.minX || px > segment.maxX || pz < segment.minZ || pz > segment.maxZ) continue;
    if (distanceSqToSegment(px, pz, segment.a, segment.b) < segment.clearanceSq)
      return "carriageway";
  }
  const nearJuncs = context.junctions.near(p);
  for (let ji = 0; ji < nearJuncs.length; ji++) {
    const junction = nearJuncs[ji]!;
    const jdx = px - junction[0];
    const jdz = pz - junction[1];
    if (jdx * jdx + jdz * jdz < JUNCTION_RADIUS_SQ) return "junction";
  }
  return null;
}

/* ------------------------------------------------------------ generator */

interface Slot {
  key: string;
  position: Position2;
  /** Road direction at the slot (radians, atan2 in the x/z plane). */
  direction: number;
  distance: number;
}

/** Points every `spacing` metres along a road, offset to one side (+1 left / -1 right). */
function roadSlots(
  road: RoadSegment,
  spacing: number,
  side: 1 | -1,
  offset: number,
  kind: string,
  seed: number,
): Slot[] {
  const slots: Slot[] = [];
  const points = road.polylineENU;
  let travelled = 0;
  let next = spacing * (0.35 + 0.3 * hash01(`${seed}|${road.localId}|${kind}|${side}|phase`));
  let index = 0;
  for (let segment = 0; segment < points.length - 1; segment++) {
    const a = points[segment]!;
    const b = points[segment + 1]!;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length < 1e-6) continue;
    const ux = (b[0] - a[0]) / length;
    const uz = (b[1] - a[1]) / length;
    while (next <= travelled + length) {
      const t = next - travelled;
      const key = `${seed}|${road.localId}|${kind}|${side}|${index}`;
      const jitter = (hash01(`${key}|jitter`) - 0.5) * 0.3 * spacing;
      const along = Math.max(0, Math.min(length, t + jitter));
      const position: Position2 = [
        round2(a[0] + ux * along - uz * offset * side),
        round2(a[1] + uz * along + ux * offset * side),
      ];
      slots.push({ key, position, direction: Math.atan2(uz, ux), distance: 0 });
      index += 1;
      next += spacing;
    }
    travelled += length;
  }
  return slots;
}

function densityFactor(distance: number, layer: EnrichmentLayer) {
  const { denseRadius, midRadius, midFactor, farFactor } = layer.generator.density;
  if (distance <= denseRadius) return 1;
  if (distance <= midRadius) return midFactor;
  return farFactor;
}

const TREE_CLASSES: readonly RoadClass[] = [
  "primary",
  "secondary",
  "residential",
  "alley",
  "service",
  "unknown",
];
const POLE_CLASSES: ReadonlySet<RoadClass> = new Set([
  "primary",
  "secondary",
  "residential",
  "alley",
]);
const LIGHT_CLASSES: ReadonlySet<RoadClass> = new Set(["primary", "secondary"]);
const BIKE_CLASSES: ReadonlySet<RoadClass> = new Set([
  "primary",
  "secondary",
  "residential",
  "alley",
]);
const CART_CLASSES: ReadonlySet<RoadClass> = new Set(["primary", "secondary"]);
const ARCHETYPES: readonly TreeArchetype[] = [
  "broadleaf",
  "broadleaf",
  "round",
  "round",
  "flowering",
  "palm",
];

const SYNTHETIC: Provenance = { source: "synthetic", quality: "synthetic" };

interface Candidate<T> {
  item: T;
  priority: number;
  clusterKey?: string | undefined;
}

const INSTANCE_CLEARANCE = 1.0;

export class ClearanceGrid {
  private readonly columns = new Map<number, Map<number, Position2[]>>();
  private readonly cellSize: number;

  constructor(cellSize = 2.0) {
    this.cellSize = cellSize;
  }

  insert(p: Position2) {
    const cx = Math.floor(p[0] / this.cellSize);
    const cz = Math.floor(p[1] / this.cellSize);
    let col = this.columns.get(cx);
    if (!col) {
      col = new Map<number, Position2[]>();
      this.columns.set(cx, col);
    }
    const list = col.get(cz);
    if (list) list.push(p);
    else col.set(cz, [p]);
  }

  hasConflict(p: Position2, minDistance = INSTANCE_CLEARANCE): boolean {
    const cx = Math.floor(p[0] / this.cellSize);
    const cz = Math.floor(p[1] / this.cellSize);
    const minSq = minDistance * minDistance;
    const px = p[0];
    const pz = p[1];
    for (let dx = -1; dx <= 1; dx++) {
      const col = this.columns.get(cx + dx);
      if (!col) continue;
      for (let dz = -1; dz <= 1; dz++) {
        const list = col.get(cz + dz);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const other = list[i]!;
          const ddx = px - other[0];
          const ddz = pz - other[1];
          if (ddx * ddx + ddz * ddz < minSq) return true;
        }
      }
    }
    return false;
  }
}

class PropClearanceGrid {
  private readonly columns = new Map<
    number,
    Map<number, Array<{ p: Position2; clusterKey?: string | undefined }>>
  >();
  private readonly cellSize: number;

  constructor(cellSize = 2.0) {
    this.cellSize = cellSize;
  }

  insert(p: Position2, clusterKey?: string | undefined) {
    const cx = Math.floor(p[0] / this.cellSize);
    const cz = Math.floor(p[1] / this.cellSize);
    let col = this.columns.get(cx);
    if (!col) {
      col = new Map();
      this.columns.set(cx, col);
    }
    const list = col.get(cz);
    const entry: { p: Position2; clusterKey?: string | undefined } = { p, clusterKey };
    if (list) list.push(entry);
    else col.set(cz, [entry]);
  }

  hasConflict(
    p: Position2,
    clusterKey?: string | undefined,
    minDistance = INSTANCE_CLEARANCE,
  ): boolean {
    const cx = Math.floor(p[0] / this.cellSize);
    const cz = Math.floor(p[1] / this.cellSize);
    const minSq = minDistance * minDistance;
    const px = p[0];
    const pz = p[1];
    for (let dx = -1; dx <= 1; dx++) {
      const col = this.columns.get(cx + dx);
      if (!col) continue;
      for (let dz = -1; dz <= 1; dz++) {
        const list = col.get(cz + dz);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const other = list[i]!;
          if (clusterKey && other.clusterKey && clusterKey === other.clusterKey) {
            continue;
          }
          const ddx = px - other.p[0];
          const ddz = pz - other.p[1];
          if (ddx * ddx + ddz * ddz < minSq) return true;
        }
      }
    }
    return false;
  }
}

function filterTreeClearance(
  candidates: Candidate<PlannedTree>[],
  osmProps: readonly Position2[] = [],
): Candidate<PlannedTree>[] {
  const osmTrees = candidates.filter((c) => c.item.origin === "osm");
  const proceduralTrees = candidates
    .filter((c) => c.item.origin !== "osm")
    .sort((a, b) => a.priority - b.priority || a.item.localId.localeCompare(b.item.localId));

  const grid = new ClearanceGrid(2.0);
  const accepted: Candidate<PlannedTree>[] = [];

  // Seed authoritative OSM facts first so procedural trees yield to real-world OSM items
  for (const propPos of osmProps) {
    grid.insert(propPos);
  }
  for (const osm of osmTrees) {
    accepted.push(osm);
    grid.insert(osm.item.position);
  }

  for (const candidate of proceduralTrees) {
    if (!grid.hasConflict(candidate.item.position, INSTANCE_CLEARANCE)) {
      accepted.push(candidate);
      grid.insert(candidate.item.position);
    }
  }
  return accepted;
}

function filterPropClearance(
  candidates: Candidate<PlannedProp>[],
  acceptedTrees: Candidate<PlannedTree>[],
): Candidate<PlannedProp>[] {
  const osmProps = candidates.filter((c) => c.item.origin === "osm");
  const proceduralProps = candidates
    .filter((c) => c.item.origin !== "osm")
    .sort((a, b) => a.priority - b.priority || a.item.localId.localeCompare(b.item.localId));

  const treeGrid = new ClearanceGrid(2.0);
  for (const tree of acceptedTrees) {
    treeGrid.insert(tree.item.position);
  }

  const propGrid = new PropClearanceGrid(2.0);
  const accepted: Candidate<PlannedProp>[] = [];

  // Seed all OSM facts first: OSM facts are authoritative and never yielded
  for (const osm of osmProps) {
    accepted.push(osm);
    propGrid.insert(osm.item.position, osm.clusterKey);
  }

  for (const candidate of proceduralProps) {
    // Props yield to all accepted trees (trees win over bikes/props)
    if (treeGrid.hasConflict(candidate.item.position, INSTANCE_CLEARANCE)) {
      continue;
    }
    // Props check against other accepted props (allowing motorbike cluster rows)
    if (!propGrid.hasConflict(candidate.item.position, candidate.clusterKey, INSTANCE_CLEARANCE)) {
      accepted.push(candidate);
      propGrid.insert(candidate.item.position, candidate.clusterKey);
    }
  }
  return accepted;
}

function takeTier<T extends { localId: string }>(candidates: Candidate<T>[], cap: number): T[] {
  return candidates
    .slice()
    .sort((a, b) => a.priority - b.priority || a.item.localId.localeCompare(b.item.localId))
    .slice(0, cap)
    .map((candidate) => candidate.item)
    .sort((a, b) => a.localId.localeCompare(b.localId));
}

function generatedId(prefix: string, key: string) {
  return `${prefix}-gen-${fnv1a(key).toString(36)}-${fnv1a(`${key}|b`).toString(36)}`;
}

export function planSurroundings(
  world: WorldData,
  layer: EnrichmentLayer,
  tier: DetailTier,
  context: PlacementContext = createPlacementContext(world),
): SurroundingsPlan {
  const { generator } = layer;
  const seed = generator.seed;
  const home = context.homeCentre;
  const distanceFromHome = (p: Position2) => Math.hypot(p[0] - home[0], p[1] - home[1]);
  const source = layer.sources.find((entry) => entry.kind === "osm");
  const osmProvenance: Provenance = {
    source: "osm",
    quality: "source_only",
    licence: "ODbL-1.0",
    ...(source ? { sourceNamespace: source.namespace, sourceRevision: source.revision } : {}),
  };
  const trees: Candidate<PlannedTree>[] = [];
  const props: Candidate<PlannedProp>[] = [];
  const capTreeHeight = (p: Position2, height: number) =>
    distanceFromHome(p) < generator.homeDominanceRadius ? Math.min(height, 4.5) : height;

  // 1. Sourced OSM facts always come first (priority < 0) and are never thinned by density.
  for (const fact of layer.pointFacts) {
    if (fact.kind === "tree") {
      const height = round2(capTreeHeight(fact.position, fact.height?.value ?? 5.5));
      trees.push({
        priority: -1,
        item: {
          localId: fact.localId,
          position: [fact.position[0], fact.position[1]],
          height,
          archetype:
            fact.archetype ??
            ARCHETYPES[Math.floor(hash01(`${seed}|${fact.localId}|arch`) * ARCHETYPES.length)]!,
          origin: "osm",
          provenance: { ...osmProvenance },
        },
      });
    } else {
      props.push({
        priority: -1,
        item: {
          localId: fact.localId,
          position: [fact.position[0], fact.position[1]],
          kind: fact.kind,
          heading: round2(hash01(`${seed}|${fact.localId}|heading`) * Math.PI * 2),
          origin: "osm",
          variant: 0,
          provenance: { ...osmProvenance },
        },
      });
    }
  }

  // 2. Procedural candidates along roads, thinned by distance from the home centre.
  const accept = (slot: Slot, extra = "") => {
    const distance = distanceFromHome(slot.position);
    if (hash01(`${slot.key}|density${extra}`) >= densityFactor(distance, layer)) return false;
    return rejectReason(context, slot.position, generator.homeExclusionRadius) === null;
  };
  const roads = [...world.roads].sort((a, b) => a.localId.localeCompare(b.localId));
  for (const road of roads) {
    if (road.polylineENU.length < 2 || !TREE_CLASSES.includes(road.roadClass)) continue;
    const half = roadWidth(road) / 2;
    const treeSpacing = generator.streetTreeSpacing[road.roadClass] ?? 0;
    for (const side of [1, -1] as const) {
      if (treeSpacing > 0)
        for (const slot of roadSlots(road, treeSpacing, side, half + 1.5, "tree", seed)) {
          if (!accept(slot)) continue;
          const height = capTreeHeight(
            slot.position,
            4 + hash01(`${slot.key}|height`) * (road.roadClass === "primary" ? 4 : 3),
          );
          trees.push({
            priority: hash01(`${slot.key}|priority`),
            item: {
              localId: generatedId("tree", slot.key),
              position: slot.position,
              height: round2(height),
              archetype: ARCHETYPES[Math.floor(hash01(`${slot.key}|arch`) * ARCHETYPES.length)]!,
              origin: "estimated_procedural",
              provenance: { ...SYNTHETIC },
            },
          });
        }
      if (side === 1 && POLE_CLASSES.has(road.roadClass))
        for (const slot of roadSlots(road, generator.poleSpacing, side, half + 0.6, "pole", seed))
          if (accept(slot))
            props.push({
              priority: hash01(`${slot.key}|priority`),
              item: {
                localId: generatedId("pole", slot.key),
                position: slot.position,
                kind: "electric_pole",
                heading: round2(slot.direction),
                origin: "estimated_procedural",
                variant: 0,
                provenance: { ...SYNTHETIC },
              },
            });
      if (side === -1 && LIGHT_CLASSES.has(road.roadClass))
        for (const slot of roadSlots(road, generator.poleSpacing, side, half + 0.6, "light", seed))
          if (accept(slot))
            props.push({
              priority: hash01(`${slot.key}|priority`),
              item: {
                localId: generatedId("light", slot.key),
                position: slot.position,
                kind: "street_light",
                // Lamp arm points over the carriageway.
                heading: round2(slot.direction + (side === -1 ? Math.PI / 2 : -Math.PI / 2)),
                origin: "estimated_procedural",
                variant: 0,
                provenance: { ...SYNTHETIC },
              },
            });
      if (BIKE_CLASSES.has(road.roadClass) && generator.parkedMotorbikesPer100m > 0) {
        // Bikes park in short rows of 2–4, nose towards the buildings.
        const clusterSpacing = 300 / generator.parkedMotorbikesPer100m;
        for (const slot of roadSlots(road, clusterSpacing, side, half + 1.0, "bike", seed)) {
          const count = 2 + Math.floor(hash01(`${slot.key}|count`) * 3);
          const priority = hash01(`${slot.key}|priority`);
          for (let bike = 0; bike < count; bike++) {
            const along = (bike - (count - 1) / 2) * 0.85;
            const bikeSlot: Slot = {
              ...slot,
              key: `${slot.key}|${bike}`,
              position: [
                round2(slot.position[0] + Math.cos(slot.direction) * along),
                round2(slot.position[1] + Math.sin(slot.direction) * along),
              ],
            };
            if (bike === 0) {
              if (!accept(bikeSlot)) break;
            } else if (
              rejectReason(context, bikeSlot.position, generator.homeExclusionRadius) !== null
            )
              continue;
            const wobble = (hash01(`${bikeSlot.key}|wobble`) - 0.5) * 0.35;
            props.push({
              priority: priority + bike * 1e-6,
              clusterKey: slot.key,
              item: {
                localId: generatedId("bike", bikeSlot.key),
                position: bikeSlot.position,
                kind: "parked_motorbike",
                heading: round2(slot.direction + (side * Math.PI) / 2 + wobble),
                origin: "estimated_procedural",
                variant: Math.floor(hash01(`${bikeSlot.key}|colour`) * 6),
                provenance: { ...SYNTHETIC },
              },
            });
          }
        }
      }
      if (CART_CLASSES.has(road.roadClass) && generator.vendorCartsPer100m > 0)
        for (const slot of roadSlots(
          road,
          100 / generator.vendorCartsPer100m,
          side,
          half + 1.3,
          "cart",
          seed,
        ))
          if (accept(slot))
            props.push({
              priority: hash01(`${slot.key}|priority`),
              item: {
                localId: generatedId("cart", slot.key),
                position: slot.position,
                kind: "vendor_cart",
                heading: round2(slot.direction),
                origin: "estimated_procedural",
                variant: Math.floor(hash01(`${slot.key}|colour`) * 4),
                provenance: { ...SYNTHETIC },
              },
            });
    }
  }

  const osmPropPositions = props.filter((c) => c.item.origin === "osm").map((c) => c.item.position);
  const validTrees = filterTreeClearance(trees, osmPropPositions);
  const validProps = filterPropClearance(props, validTrees);
  const caps = SURROUNDINGS_TIER_CAPS[tier];
  return {
    tier,
    seed,
    trees: takeTier(validTrees, caps.trees),
    props: takeTier(validProps, caps.props),
  };
}
