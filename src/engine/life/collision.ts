import { isDeeplyImmutableWorld } from "@/engine/world/streetStyling";
import {
  pointInPolygonXZ,
  polygonsOf,
  renderedBuildingElementTopElevation,
  signedRingArea,
  surfaceBounds,
} from "@/world/geometry";
import type { PolygonGeometry, WorldData, SurfaceGeometry } from "@/world/schema";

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
export type CollisionFootprint =
  SurfaceGeometry | { footprint: SurfaceGeometry; minY: number; maxY: number };
export interface TrafficObstacle extends CollisionBox {
  vehicle?: { cos: number; sin: number; halfLength: number; halfWidth: number };
}
export type DynamicObstacles = readonly TrafficObstacle[] | (() => readonly TrafficObstacle[]);
interface Edge {
  x: number;
  z: number;
  tx: number;
  tz: number;
  length: number;
}
interface Solid {
  polygon: PolygonGeometry;
  box: CollisionBox;
  edges: Edge[];
}
interface Node {
  box: CollisionBox;
  items?: Solid[];
  left?: Node;
  right?: Node;
}
export interface CollisionBvh {
  root: Node | null;
  bounds: CollisionBox;
  segmentCount: number;
}

function makeNode(items: Solid[]): Node {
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
  footprints: readonly CollisionFootprint[] = [],
): CollisionBvh {
  const cacheable =
    obstacles.length === 0 && footprints.length === 0 && isDeeplyImmutableWorld(world);
  if (cacheable) {
    const cached = frozenCollisionBvhCache.get(world);
    if (cached) return cached;
  }
  const solids: Solid[] = [];
  let segmentCount = 0;
  const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  function include(minX: number, minZ: number, maxX: number, maxZ: number) {
    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(minZ) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(maxZ)
    )
      return;
    bounds.minX = Math.min(bounds.minX, minX);
    bounds.minZ = Math.min(bounds.minZ, minZ);
    bounds.maxX = Math.max(bounds.maxX, maxX);
    bounds.maxZ = Math.max(bounds.maxZ, maxZ);
  }
  for (const chunk of world.manifest.chunks) include(...chunk.bounds);
  const hasChunks = Number.isFinite(bounds.minX);
  function add(geometry: SurfaceGeometry, minY: number, maxY: number, source = false) {
    for (const polygon of polygonsOf(geometry)) {
      const edges: Edge[] = [];
      for (let r = 0; r < polygon.coordinates.length; r++) {
        const ring = polygon.coordinates[r]!;
        // Point the left normal into open space, including courtyards.
        const flip = signedRingArea(ring) > 0 !== r > 0;
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i]!;
          const b = ring[(i + 1) % ring.length]!;
          const start = flip ? b : a;
          const end = flip ? a : b;
          const dx = end[0] - start[0];
          const dz = end[1] - start[1];
          const length = Math.hypot(dx, dz);
          if (!length || !Number.isFinite(length)) continue;
          edges.push({ x: start[0], z: start[1], tx: dx / length, tz: dz / length, length });
        }
      }
      if (!edges.length) continue;
      const box = { ...surfaceBounds(polygon), minY, maxY };
      if (source && !hasChunks) include(box.minX, box.minZ, box.maxX, box.maxZ);
      solids.push({ polygon, box, edges });
      segmentCount += edges.length;
    }
  }
  for (const building of world.buildings) {
    if (building.hidden) continue;
    const base = building.baseElevation ?? 0;
    const span = renderedBuildingElementTopElevation(
      building,
      base,
      3,
      building.roofColor,
      world.manifest.isSynthetic,
    );
    if (!building.parts?.length || !span.heightKnown)
      add(building.geometry, span.baseY, span.topY, true);
    for (const part of building.parts ?? []) {
      const { baseY, topY } = renderedBuildingElementTopElevation(
        part,
        base,
        3,
        building.roofColor,
        world.manifest.isSynthetic,
      );
      add(part.geometry, baseY, topY, true);
    }
  }
  for (const solid of footprints) {
    if ("footprint" in solid) add(solid.footprint, solid.minY, solid.maxY);
    else add(solid, -Infinity, Infinity);
  }
  for (const box of obstacles) {
    const { minX, maxX, minZ, maxZ } = box;
    add(
      {
        type: "Polygon",
        coordinates: [
          [
            [minX, minZ],
            [maxX, minZ],
            [maxX, maxZ],
            [minX, maxZ],
          ],
        ],
      },
      box.minY ?? -Infinity,
      box.maxY ?? Infinity,
    );
  }
  const bvh: CollisionBvh = {
    root: solids.length ? makeNode(solids) : null,
    bounds: Number.isFinite(bounds.minX) ? bounds : { minX: -50, maxX: 50, minZ: -50, maxZ: 50 },
    segmentCount,
  };
  if (cacheable) frozenCollisionBvhCache.set(world, bvh);
  return bvh;
}
type Observer = CollisionPoint & Pick<CollisionBox, "minY" | "maxY">;

function overlapsHeight(box: CollisionBox, minY: number, maxY: number) {
  return (box.minY ?? -Infinity) < maxY && (box.maxY ?? Infinity) > minY;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function outside(box: CollisionBox, x: number, z: number, radius: number) {
  return (
    x + radius < box.minX || x - radius > box.maxX || z + radius < box.minZ || z - radius > box.maxZ
  );
}

function projection(edge: Edge, x: number, z: number) {
  return clamp((x - edge.x) * edge.tx + (z - edge.z) * edge.tz, 0, edge.length);
}

function edgeDistanceSquared(edge: Edge, x: number, z: number) {
  const along = projection(edge, x, z);
  const dx = x - edge.x - along * edge.tx;
  const dz = z - edge.z - along * edge.tz;
  return dx * dx + dz * dz;
}

function blockingSolid(
  node: Node | null,
  x: number,
  z: number,
  r: number,
  minY: number,
  maxY: number,
): Solid | null {
  if (!node || outside(node.box, x, z, r)) return null;
  if (!node.items) {
    return (
      blockingSolid(node.left!, x, z, r, minY, maxY) ??
      blockingSolid(node.right!, x, z, r, minY, maxY)
    );
  }
  for (const solid of node.items) {
    if (outside(solid.box, x, z, r) || !overlapsHeight(solid.box, minY, maxY)) continue;
    if (pointInPolygonXZ(x, z, solid.polygon)) return solid;
    for (const edge of solid.edges) {
      if (edgeDistanceSquared(edge, x, z) < r * r - 1e-9) return solid;
    }
  }
  return null;
}

// A visibility change can enclose the observer well beyond the nearest wall's contact radius.
function relocate(
  bvh: CollisionBvh,
  position: CollisionPoint,
  r: number,
  minY: number,
  maxY: number,
) {
  const { x, z } = position;
  const { bounds } = bvh;
  let best = Infinity;
  const clearance = r + 1e-4;
  function consider(px: number, pz: number) {
    const distance = Math.hypot(px - x, pz - z);
    if (
      distance >= best ||
      px < bounds.minX + r ||
      px > bounds.maxX - r ||
      pz < bounds.minZ + r ||
      pz > bounds.maxZ - r
    )
      return null;
    const blocker = blockingSolid(bvh.root, px, pz, r, minY, maxY);
    if (!blocker) {
      best = distance;
      position.x = px;
      position.z = pz;
    }
    return blocker;
  }
  function search(node: Node) {
    if (outside(node.box, x, z, best + r)) return;
    if (!node.items) {
      search(node.left!);
      search(node.right!);
      return;
    }
    for (const solid of node.items) {
      if (!overlapsHeight(solid.box, minY, maxY)) continue;
      for (const edge of solid.edges) {
        const dx = x - edge.x;
        const dz = z - edge.z;
        const distance = Math.hypot(dx, dz);
        if (distance > 0 && distance < r) {
          consider(edge.x + (dx * clearance) / distance, edge.z + (dz * clearance) / distance);
        }
        const along = projection(edge, x, z);
        const px = edge.x + edge.tx * along - edge.tz * clearance;
        const pz = edge.z + edge.tz * along + edge.tx * clearance;
        const blocker = consider(px, pz);
        if (!blocker) continue;
        // At a re-entrant corner both perpendicular projections can be obstructed.
        for (const other of blocker.edges) {
          const cross = edge.tx * other.tz - edge.tz * other.tx;
          if (Math.abs(cross) < 1e-9) continue;
          const shift = ((other.x - px) * other.tz - (other.z - pz) * other.tx - clearance) / cross;
          if (along + shift < 0 || along + shift > edge.length) continue;
          consider(px + shift * edge.tx, pz + shift * edge.tz);
        }
      }
    }
  }
  if (bvh.root) search(bvh.root);
}

interface Contact {
  fraction: number;
  nx: number;
  nz: number;
}

function sweepEdge(
  edge: Edge,
  x: number,
  z: number,
  dx: number,
  dz: number,
  radius: number,
  hit: Contact,
) {
  const ox = x - edge.x;
  const oz = z - edge.z;
  const nx = -edge.tz;
  const nz = edge.tx;
  const speed = dx * nx + dz * nz;
  if (speed < -1e-10) {
    const t = (radius - ox * nx - oz * nz) / speed;
    const along = (ox + dx * t) * edge.tx + (oz + dz * t) * edge.tz;
    if (t >= -1e-8 && t < hit.fraction && along >= 0 && along <= edge.length) {
      hit.fraction = Math.max(0, t);
      hit.nx = nx;
      hit.nz = nz;
    }
  }
  // The circular cap at the other endpoint belongs to the next edge of this closed ring.
  const dot = ox * dx + oz * dz;
  if (dot >= 0) return;
  const speedSq = dx * dx + dz * dz;
  const cross = ox * dz - oz * dx;
  const discriminant = speedSq * radius * radius - cross * cross;
  if (discriminant <= 0) return;
  const t = (-dot - Math.sqrt(discriminant)) / speedSq;
  if (t >= -1e-8 && t < hit.fraction) {
    hit.fraction = Math.max(0, t);
    hit.nx = (ox + dx * t) / radius;
    hit.nz = (oz + dz * t) / radius;
  }
}

function sweepNode(
  node: Node,
  x: number,
  z: number,
  dx: number,
  dz: number,
  radius: number,
  minY: number,
  maxY: number,
  hit: Contact,
) {
  const { box } = node;
  if (
    Math.max(x, x + dx) + radius < box.minX ||
    Math.min(x, x + dx) - radius > box.maxX ||
    Math.max(z, z + dz) + radius < box.minZ ||
    Math.min(z, z + dz) - radius > box.maxZ
  )
    return;
  if (!node.items) {
    sweepNode(node.left!, x, z, dx, dz, radius, minY, maxY, hit);
    sweepNode(node.right!, x, z, dx, dz, radius, minY, maxY, hit);
    return;
  }
  for (const solid of node.items) {
    if (!overlapsHeight(solid.box, minY, maxY)) continue;
    for (const edge of solid.edges) sweepEdge(edge, x, z, dx, dz, radius, hit);
  }
}

export function sweepStatic(
  bvh: CollisionBvh,
  from: CollisionPoint,
  dx: number,
  dz: number,
  radius: number,
  hit: Contact,
  minY: number,
  maxY: number,
) {
  const { x, z } = from;
  const { bounds } = bvh;
  hit.fraction = 1;
  const tx =
    dx > 0 ? (bounds.maxX - radius - x) / dx : dx < 0 ? (bounds.minX + radius - x) / dx : Infinity;
  const tz =
    dz > 0 ? (bounds.maxZ - radius - z) / dz : dz < 0 ? (bounds.minZ + radius - z) / dz : Infinity;
  if (Math.min(tx, tz) < 1) {
    hit.fraction = Math.max(0, Math.min(tx, tz));
    hit.nx = tx <= tz ? -Math.sign(dx) : 0;
    hit.nz = tx <= tz ? 0 : -Math.sign(dz);
  }
  if (bvh.root) sweepNode(bvh.root, x, z, dx, dz, radius, minY, maxY, hit);
  return hit.fraction;
}

// A radius-only overlap at departure can clear along the road before the first full step.
export function rideEntryDistance(
  bvh: CollisionBvh,
  start: CollisionPoint,
  dx: number,
  dz: number,
  radius: number,
  height: number,
) {
  const length = Math.hypot(dx, dz);
  const reach = Math.min(radius, length);
  const radiusSquared = radius * radius;
  let distance = 0;
  let { x, z } = start;
  let solid = blockingSolid(bvh.root, x, z, radius, 0, height);
  while (solid) {
    if (pointInPolygonXZ(x, z, solid.polygon)) return 0;
    const edge = solid.edges.find((wall) => edgeDistanceSquared(wall, x, z) < radiusSquared - 1e-9);
    if (!edge) return 0;
    // A single edge and its round caps are convex. Its exit cannot skip a gap to another wall.
    const overlaps = (d: number) =>
      edgeDistanceSquared(edge, start.x + dx * (d / length), start.z + dz * (d / length)) <
      radiusSquared;
    if (overlaps(reach)) return 0;
    let low = distance;
    let high = reach;
    while (high - low > 1e-9) {
      const mid = (low + high) / 2;
      if (overlaps(mid)) low = mid;
      else high = mid;
    }
    distance = high;
    x = start.x + dx * (distance / length);
    z = start.z + dz * (distance / length);
    solid = blockingSolid(bvh.root, x, z, radius, 0, height);
  }
  const { bounds } = bvh;
  if (
    x < bounds.minX + radius ||
    x > bounds.maxX - radius ||
    z < bounds.minZ + radius ||
    z > bounds.maxZ - radius
  )
    return 0;
  return distance;
}

export function boxEntryFraction(
  dx: number,
  dz: number,
  left: number,
  right: number,
  near: number,
  far: number,
) {
  if ((!dx && (left > 0 || right < 0)) || (!dz && (near > 0 || far < 0))) return 1;
  const enterX = dx ? (dx > 0 ? left : right) / dx : -Infinity;
  const exitX = dx ? (dx > 0 ? right : left) / dx : Infinity;
  const enterZ = dz ? (dz > 0 ? near : far) / dz : -Infinity;
  const exitZ = dz ? (dz > 0 ? far : near) / dz : Infinity;
  const enter = Math.max(0, enterX, enterZ);
  return enter < Math.min(1, exitX, exitZ) ? enter : 1;
}

export function vehicleEntry(
  from: Observer,
  dx: number,
  dz: number,
  radius: number,
  box: TrafficObstacle,
) {
  if (!overlapsHeight(box, from.minY ?? -Infinity, from.maxY ?? Infinity)) return 1;
  let left = box.minX - radius - from.x;
  let right = box.maxX + radius - from.x;
  let near = box.minZ - radius - from.z;
  let far = box.maxZ + radius - from.z;
  if (
    Math.max(0, dx) <= left ||
    Math.min(0, dx) >= right ||
    Math.max(0, dz) <= near ||
    Math.min(0, dz) >= far
  )
    return 1;
  let vx = dx;
  let vz = dz;
  if (box.vehicle) {
    const { cos, sin, halfLength, halfWidth } = box.vehicle;
    const x = (box.minX + box.maxX) / 2 - from.x;
    const z = (box.minZ + box.maxZ) / 2 - from.z;
    const along = x * cos + z * sin;
    const across = z * cos - x * sin;
    left = along - halfLength - radius;
    right = along + halfLength + radius;
    near = across - halfWidth - radius;
    far = across + halfWidth + radius;
    vx = dx * cos + dz * sin;
    vz = dz * cos - dx * sin;
    if ((!vx && (left >= 0 || right <= 0)) || (!vz && (near >= 0 || far <= 0))) return 1;
  }
  return boxEntryFraction(vx, vz, left, right, near, far);
}

export function trafficFraction(
  from: Observer,
  dx: number,
  dz: number,
  radius: number,
  obstacles: readonly TrafficObstacle[],
) {
  let limit = 1;
  for (const box of obstacles) {
    limit = Math.min(limit, vehicleEntry(from, dx, dz, radius, box));
    if (limit === 0) break;
  }
  return limit;
}

export interface MovementResult {
  position: CollisionPoint;
  collisions: number;
}

export function resolveMovement(
  bvh: CollisionBvh,
  from: Observer,
  delta: CollisionPoint,
  radius = 0.35,
  dynamicObstacles?: DynamicObstacles,
  out: MovementResult = { position: { x: 0, z: 0 }, collisions: 0 },
  hit: Contact = { fraction: 1, nx: 0, nz: 0 },
): MovementResult {
  radius = Number.isFinite(radius) ? Math.max(0.05, radius) : 0.35;
  const minY = from.minY ?? -Infinity;
  const maxY = from.maxY ?? Infinity;
  const { bounds } = bvh;
  const pos = out.position;
  pos.x = clamp(Number.isFinite(from.x) ? from.x : 0, bounds.minX + radius, bounds.maxX - radius);
  pos.z = clamp(Number.isFinite(from.z) ? from.z : 0, bounds.minZ + radius, bounds.maxZ - radius);
  out.collisions = 0;
  if (blockingSolid(bvh.root, pos.x, pos.z, radius, minY, maxY)) {
    relocate(bvh, pos, radius, minY, maxY);
    out.collisions++;
  }
  const dx = Number.isFinite(delta.x) ? delta.x : 0;
  const dz = Number.isFinite(delta.z) ? delta.z : 0;
  const length = Math.hypot(dx, dz);
  const travel = Math.min(length, 100);
  const moving = typeof dynamicObstacles === "function" ? dynamicObstacles() : dynamicObstacles;
  const steps = moving?.length ? Math.max(1, Math.ceil(travel / (radius * 0.5))) : 1;
  const scale = length > 0 ? travel / length / steps : 0;
  for (let step = 0; step < steps; step++) {
    let sx = dx * scale;
    let sz = dz * scale;
    for (let pass = 0; pass < 3 && (sx || sz); pass++) {
      const fraction = sweepStatic(bvh, pos, sx, sz, radius, hit, minY, maxY);
      // Leave a sub-micron gap so a tangent slide cannot hit the same wall's rounded endpoint.
      const advance = fraction < 1 ? Math.max(0, fraction - 1e-7 / Math.hypot(sx, sz)) : 1;
      pos.x += sx * advance;
      pos.z += sz * advance;
      if (fraction === 1) break;
      out.collisions++;
      const inward = sx * hit.nx + sz * hit.nz;
      sx = (sx - hit.nx * inward) * (1 - fraction);
      sz = (sz - hit.nz * inward) * (1 - fraction);
    }
    if (!moving) continue;
    for (const box of moving) {
      if (!overlapsHeight(box, minY, maxY)) continue;
      const left = box.minX - radius - pos.x;
      const right = box.maxX + radius - pos.x;
      const top = box.minZ - radius - pos.z;
      const bottom = box.maxZ + radius - pos.z;
      if (left >= 0 || right <= 0 || top >= 0 || bottom <= 0) continue;
      const shortest = Math.min(-left, right, -top, bottom);
      const pushX = shortest === -left ? left : shortest === right ? right : 0;
      const pushZ = pushX ? 0 : shortest === -top ? top : bottom;
      const safe = sweepStatic(bvh, pos, pushX, pushZ, radius, hit, minY, maxY);
      pos.x += pushX * safe;
      pos.z += pushZ * safe;
      out.collisions++;
    }
  }
  return out;
}
