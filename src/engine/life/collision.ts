import { isDeeplyImmutableWorld } from "@/engine/world/streetStyling";
import { polygonsOf, signedRingArea } from "@/world/geometry";
import type { LinearRing, WorldData, SurfaceGeometry } from "@/world/schema";

export interface CollisionBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  minY?: number;
  maxY?: number;
}
export interface CollisionPoint {
  x: number;
  z: number;
}
export type DynamicObstacles = readonly CollisionBox[] | (() => readonly CollisionBox[]);
interface Segment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  box: CollisionBox;
}
interface Node {
  box: CollisionBox;
  items?: Segment[];
  left?: Node;
  right?: Node;
}
export interface CollisionBvh {
  root: Node | null;
  bounds: CollisionBox;
  segmentCount: number;
}

function makeNode(items: Segment[]): Node {
  const first = items[0];
  if (!first) throw new Error("Cannot build an empty collision node");
  let minX = first.box.minX;
  let maxX = first.box.maxX;
  let minZ = first.box.minZ;
  let maxZ = first.box.maxZ;
  for (let i = 1; i < items.length; i++) {
    const b = items[i]!.box;
    if (b.minX < minX) minX = b.minX;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.minZ < minZ) minZ = b.minZ;
    if (b.maxZ > maxZ) maxZ = b.maxZ;
  }
  const box: CollisionBox = { minX, maxX, minZ, maxZ };
  if (items.length <= 8) return { box, items };
  if (maxX - minX >= maxZ - minZ) {
    items.sort((a, b) => a.box.minX + a.box.maxX - (b.box.minX + b.box.maxX));
  } else {
    items.sort((a, b) => a.box.minZ + a.box.maxZ - (b.box.minZ + b.box.maxZ));
  }
  const mid = Math.floor(items.length / 2);
  return { box, left: makeNode(items.slice(0, mid)), right: makeNode(items.slice(mid)) };
}

const frozenCollisionBvhCache = new WeakMap<WorldData, CollisionBvh>();

export function buildCollisionBvh(
  world: WorldData,
  obstacles: CollisionBox[] = [],
  footprints: readonly SurfaceGeometry[] = [],
): CollisionBvh {
  const cacheable =
    obstacles.length === 0 && footprints.length === 0 && isDeeplyImmutableWorld(world);
  if (cacheable) {
    const cached = frozenCollisionBvhCache.get(world);
    if (cached) return cached;
  }
  const segments: Segment[] = [];
  let ptMinX = Infinity;
  let ptMaxX = -Infinity;
  let ptMinZ = Infinity;
  let ptMaxZ = -Infinity;
  let hasAnyPoint = false;

  const chunks = world.manifest.chunks;
  let chunkMinX = Infinity;
  let chunkMinZ = Infinity;
  let chunkMaxX = -Infinity;
  let chunkMaxZ = -Infinity;
  let hasValidChunk = false;
  for (let i = 0; i < chunks.length; i++) {
    const cb = chunks[i]!.bounds;
    const c0 = cb[0]!;
    const c1 = cb[1]!;
    const c2 = cb[2]!;
    const c3 = cb[3]!;
    if (Number.isFinite(c0) && Number.isFinite(c1) && Number.isFinite(c2) && Number.isFinite(c3)) {
      hasValidChunk = true;
      if (c0 < chunkMinX) chunkMinX = c0;
      if (c1 < chunkMinZ) chunkMinZ = c1;
      if (c2 > chunkMaxX) chunkMaxX = c2;
      if (c3 > chunkMaxZ) chunkMaxZ = c3;
    }
  }

  const addRing = (ring: LinearRing, hole: boolean, trackPoints: boolean) => {
    // At exact contact the left normal must point into open space, including courtyards.
    const flip = signedRingArea(ring) > 0 !== hole;
    const len = ring.length;
    for (let i = 0; i < len; i++) {
      const start = ring[i]!;
      if (trackPoints) {
        const px = start[0]!;
        const pz = start[1]!;
        if (Number.isFinite(px) && Number.isFinite(pz)) {
          hasAnyPoint = true;
          if (px < ptMinX) ptMinX = px;
          if (px > ptMaxX) ptMaxX = px;
          if (pz < ptMinZ) ptMinZ = pz;
          if (pz > ptMaxZ) ptMaxZ = pz;
        }
      }
      const end = ring[i + 1 === len ? 0 : i + 1]!;
      const ax = flip ? end[0]! : start[0]!;
      const az = flip ? end[1]! : start[1]!;
      const bx = flip ? start[0]! : end[0]!;
      const bz = flip ? start[1]! : end[1]!;
      if (
        !Number.isFinite(ax) ||
        !Number.isFinite(az) ||
        !Number.isFinite(bx) ||
        !Number.isFinite(bz) ||
        (ax === bx && az === bz)
      ) {
        continue;
      }
      segments.push({
        ax,
        az,
        bx,
        bz,
        box: {
          minX: ax < bx ? ax : bx,
          maxX: ax > bx ? ax : bx,
          minZ: az < bz ? az : bz,
          maxZ: az > bz ? az : bz,
        },
      });
    }
  };
  const add = (geometry: SurfaceGeometry) => {
    const polys = polygonsOf(geometry);
    for (let p = 0; p < polys.length; p++) {
      const coords = polys[p]!.coordinates;
      for (let r = 0; r < coords.length; r++) {
        addRing(coords[r]!, r > 0, !hasValidChunk);
      }
    }
  };
  const buildings = world.buildings;
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]!;
    if (b.hidden) continue;
    add(b.geometry);
    if (b.parts) {
      for (let j = 0; j < b.parts.length; j++) add(b.parts[j]!.geometry);
    }
  }
  for (const footprint of footprints) add(footprint);
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i]!;
    addRing(
      [
        [o.minX, o.minZ],
        [o.maxX, o.minZ],
        [o.maxX, o.maxZ],
        [o.minX, o.maxZ],
      ],
      false,
      false,
    );
    if (!hasValidChunk) {
      hasAnyPoint = true;
      if (o.minX < ptMinX) ptMinX = o.minX;
      if (o.maxX > ptMaxX) ptMaxX = o.maxX;
      if (o.minZ < ptMinZ) ptMinZ = o.minZ;
      if (o.maxZ > ptMaxZ) ptMaxZ = o.maxZ;
    }
  }
  const bounds: CollisionBox = hasValidChunk
    ? { minX: chunkMinX, minZ: chunkMinZ, maxX: chunkMaxX, maxZ: chunkMaxZ }
    : hasAnyPoint
      ? { minX: ptMinX, maxX: ptMaxX, minZ: ptMinZ, maxZ: ptMaxZ }
      : { minX: -50, maxX: 50, minZ: -50, maxZ: 50 };

  const bvh: CollisionBvh = {
    root: segments.length ? makeNode(segments) : null,
    bounds,
    segmentCount: segments.length,
  };
  if (cacheable) frozenCollisionBvhCache.set(world, bvh);
  return bvh;
}
function near(a: number, b: number, c: number) {
  return Math.max(a, Math.min(b, c));
}
export interface MovementResult {
  position: CollisionPoint;
  collisions: number;
}
function visit(node: Node | null, result: MovementResult, radius: number) {
  const x = result.position.x,
    z = result.position.z;
  if (
    !node ||
    x + radius < node.box.minX ||
    x - radius > node.box.maxX ||
    z + radius < node.box.minZ ||
    z - radius > node.box.maxZ
  )
    return;
  if (!node.items) {
    visit(node.left ?? null, result, radius);
    visit(node.right ?? null, result, radius);
    return;
  }
  for (const segment of node.items) {
    const dx = segment.bx - segment.ax,
      dz = segment.bz - segment.az;
    const t = near(
      0,
      1,
      ((result.position.x - segment.ax) * dx + (result.position.z - segment.az) * dz) /
        (dx * dx + dz * dz || 1),
    );
    const ox = result.position.x - segment.ax - t * dx,
      oz = result.position.z - segment.az - t * dz;
    const distance = Math.hypot(ox, oz);
    if (distance >= radius) continue;
    if (distance < 1e-7) {
      const length = Math.hypot(dx, dz) || 1;
      result.position.x -= (dz / length) * (radius + 1e-4);
      result.position.z += (dx / length) * (radius + 1e-4);
    } else {
      const factor = (radius - distance + 1e-4) / distance;
      result.position.x += ox * factor;
      result.position.z += oz * factor;
    }
    result.collisions++;
  }
}
export function resolveMovement(
  bvh: CollisionBvh,
  from: CollisionPoint & Pick<CollisionBox, "minY" | "maxY">,
  delta: CollisionPoint,
  radius = 0.35,
  dynamicObstacles?: DynamicObstacles,
  out: MovementResult = { position: { x: 0, z: 0 }, collisions: 0 },
): MovementResult {
  radius = Number.isFinite(radius) ? Math.max(0.05, radius) : 0.35;
  out.position.x = Number.isFinite(from.x) ? from.x : 0;
  out.position.z = Number.isFinite(from.z) ? from.z : 0;
  out.collisions = 0;
  const dx = Number.isFinite(delta.x) ? delta.x : 0,
    dz = Number.isFinite(delta.z) ? delta.z : 0;
  const length = Math.hypot(dx, dz);
  // Public API rejects enormous/nonfinite travel rather than unbounded substep work.
  const scale = length > 100 ? 100 / length : 1;
  const steps = Math.max(1, Math.ceil((length * scale) / Math.max(radius * 0.5, 0.05)));
  const sx = (dx * scale) / steps,
    sz = (dz * scale) / steps;
  const moving = typeof dynamicObstacles === "function" ? dynamicObstacles() : dynamicObstacles;
  const observerMinY = from.minY ?? -Infinity;
  const observerMaxY = from.maxY ?? Infinity;
  for (let step = 0; step < steps; step++) {
    out.position.x += sx;
    out.position.z += sz;
    for (let pass = 0; pass < 3; pass++) {
      visit(bvh.root, out, radius);
      if (moving)
        for (const obstacle of moving) {
          if (
            (obstacle.maxY ?? Infinity) <= observerMinY ||
            (obstacle.minY ?? -Infinity) >= observerMaxY
          ) {
            continue;
          }
          const minX = obstacle.minX - radius,
            maxX = obstacle.maxX + radius,
            minZ = obstacle.minZ - radius,
            maxZ = obstacle.maxZ + radius;
          const x = out.position.x,
            z = out.position.z;
          if (x <= minX || x >= maxX || z <= minZ || z >= maxZ) continue;
          const left = x - minX,
            right = maxX - x,
            top = z - minZ,
            bottom = maxZ - z;
          if (left <= right && left <= top && left <= bottom) out.position.x = minX - 1e-4;
          else if (right <= top && right <= bottom) out.position.x = maxX + 1e-4;
          else if (top <= bottom) out.position.z = minZ - 1e-4;
          else out.position.z = maxZ + 1e-4;
          out.collisions++;
        }
      out.position.x = Math.max(
        bvh.bounds.minX + radius,
        Math.min(bvh.bounds.maxX - radius, out.position.x),
      );
      out.position.z = Math.max(
        bvh.bounds.minZ + radius,
        Math.min(bvh.bounds.maxZ - radius, out.position.z),
      );
    }
  }
  return out;
}
