import { EPSILON, pointInPolygon, polygonsOf, surfaceBounds } from "@/world/geometry";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { SITE_CONFIG } from "@/config/site";
import { offsetPolyline } from "@/engine/world/streetStyling";
import type { Position2, WorldData } from "@/world/schema";
import * as THREE from "three";
import { buildLifeGraph, type LifeEdge } from "./graph";
import { POV_EYE_HEIGHT } from "./dimensions";
import { StreetWalk, walkIsClear, type WalkPoint, type WalkGuideStatus } from "./streetWalk";
import {
  boxEntryFraction,
  buildCollisionBvh,
  vehicleEntry,
  type TrafficObstacle,
  resolveMovement,
  rideEntryDistance,
  sweepStatic,
  trafficFraction,
  type CollisionBvh,
  type CollisionFootprint,
  type CollisionBox,
  type DynamicObstacles,
} from "./collision";
import {
  createOrientationController,
  type OrientationPermission,
  type OrientationStatus,
  type OrientationSample,
} from "./orientation";

export type PovMode = "walk" | "ride" | null;
export interface PovControllerOptions {
  camera: THREE.Camera;
  canvas: HTMLCanvasElement;
  world: WorldData;
  orbitTarget?: THREE.Vector3;
  obstacles?: CollisionBox[];
  dynamicObstacles?: DynamicObstacles;
  eyeHeight?: number;
  reducedMotion?: boolean | (() => boolean);
  isInputBlocked?: (() => boolean) | undefined;
  onStateChange?: (mode: PovMode) => void;
  onOrientationChange?: (status: OrientationStatus) => void;
  onWalkGuide?: (status: WalkGuideStatus) => void;
  onInvalidate?: () => void;
}
export interface PovDiagnostics {
  mode: PovMode;
  paused: boolean;
  position: { x: number; y: number; z: number };
  velocity: { x: number; z: number };
  collisions: number;
  orientation: "supported" | "unsupported";
  rideLabel: string | null;
  rideEnded: boolean;
  bvhSegments: number;
}
export interface PovController {
  startWalk(points: readonly WalkPoint[]): void;
  toggleWalkPause(): void;
  guiding(): boolean;
  soundOccluded(source: { x: number; z: number }): boolean;
  setMode(mode: PovMode): void;
  active(): boolean;
  update(dt: number): void;
  move(intent: { x: number; z: number }): void;
  look(input: { yaw?: number; pitch?: number; dx?: number; dy?: number }): void;
  pause(value?: boolean): void;
  orientation(sample: OrientationSample): void;
  requestOrientationPermission(): Promise<OrientationPermission>;
  blocksRide(box: TrafficObstacle): boolean;
  setObstacles(
    obstacles: CollisionBox[],
    footprints?: readonly CollisionFootprint[],
    collisionWorld?: WorldData,
  ): void;
  diagnostics(): PovDiagnostics;
  dispose(): void;
}

const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(b, n));
interface RouteSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  length: number;
}

const frozenPovRouteCache = new WeakMap<WorldData, readonly RouteSegment[]>();

export function buildPovRoute(world: WorldData): RouteSegment[] {
  const isFrozenWorld =
    Object.isFrozen(world) &&
    Object.isFrozen(world.roads) &&
    Object.isFrozen(world.buildings) &&
    Object.isFrozen(world.lots);
  if (isFrozenWorld) {
    const cached = frozenPovRouteCache.get(world);
    if (cached) return cached.map((segment) => ({ ...segment }));
  }
  const graph = buildLifeGraph(world);
  if (!graph.enabled) return [];
  const solids = world.buildings
    .filter((b) => !b.hidden)
    .flatMap((b) => [b.geometry, ...(b.parts ?? []).map((p) => p.geometry)])
    .concat(world.lots.map((l) => l.geometry))
    .flatMap(polygonsOf)
    // AABB broadphase: pointInPolygon only reports a hit inside the outer ring or within
    // EPSILON of its edges, so a probe outside the bounds padded by EPSILON (inclusive)
    // cannot hit and the exact test only runs for nearby solids.
    .filter((polygon) => polygon.coordinates[0]?.length)
    .map((polygon) => ({ polygon, bounds: surfaceBounds(polygon) }));
  const probe: Position2 = [0, 0];
  const pad = EPSILON;
  const gridCell = 24;
  const solidGrid = new Map<string, typeof solids>();
  for (const solid of solids) {
    const minGx = Math.floor((solid.bounds.minX - pad) / gridCell);
    const maxGx = Math.floor((solid.bounds.maxX + pad) / gridCell);
    const minGz = Math.floor((solid.bounds.minZ - pad) / gridCell);
    const maxGz = Math.floor((solid.bounds.maxZ + pad) / gridCell);
    for (let gx = minGx; gx <= maxGx; gx++) {
      for (let gz = minGz; gz <= maxGz; gz++) {
        const key = `${gx}:${gz}`;
        const bucket = solidGrid.get(key);
        if (bucket) bucket.push(solid);
        else solidGrid.set(key, [solid]);
      }
    }
  }
  const safe = new Uint8Array(graph.edges.length).fill(1);
  for (const edge of graph.edges) {
    for (let i = 2; i < edge.points.length && safe[edge.id]; i += 2) {
      const ax = edge.points[i - 2]!,
        az = edge.points[i - 1]!,
        bx = edge.points[i]!,
        bz = edge.points[i + 1]!;
      const steps = Math.ceil(Math.hypot(bx - ax, bz - az) / 0.5);
      for (let j = 0; j <= steps && safe[edge.id]; j++) {
        const x = ax + ((bx - ax) * j) / steps,
          z = az + ((bz - az) * j) / steps;
        for (const [dx, dz] of [
          [0, 0],
          [0.36, 0],
          [-0.36, 0],
          [0, 0.36],
          [0, -0.36],
        ]) {
          probe[0] = x + dx!;
          probe[1] = z + dz!;
          const candidates = solidGrid.get(
            `${Math.floor(probe[0] / gridCell)}:${Math.floor(probe[1] / gridCell)}`,
          );
          if (
            candidates?.some(
              ({ polygon, bounds }) =>
                probe[0] >= bounds.minX - pad &&
                probe[0] <= bounds.maxX + pad &&
                probe[1] >= bounds.minZ - pad &&
                probe[1] <= bounds.maxZ + pad &&
                pointInPolygon(probe, polygon),
            )
          ) {
            safe[edge.id] = 0;
            break;
          }
        }
      }
    }
  }
  // Pick the closest usable road node to the package's fixed local centre, never an external destination.
  let start = -1;
  for (const node of graph.nodes) {
    if (
      !graph.edges.some(
        (e) =>
          safe[e.id] &&
          ((e.from === node.id && e.direction !== "reverse") ||
            (e.to === node.id && e.direction !== "forward")),
      )
    )
      continue;
    if (
      start < 0 ||
      Math.hypot(node.x, node.z) < Math.hypot(graph.nodes[start]!.x, graph.nodes[start]!.z)
    )
      start = node.id;
  }
  if (start < 0) return [];
  const distances = new Float64Array(graph.nodes.length).fill(Infinity);
  const visited = new Uint8Array(graph.nodes.length);
  const previous = new Int32Array(graph.nodes.length).fill(-1);
  const previousEdge = new Int32Array(graph.nodes.length).fill(-1);
  distances[start] = 0;
  for (let n = 0; n < graph.nodes.length; n++) {
    let node = -1;
    for (let i = 0; i < distances.length; i++)
      if (
        !visited[i] &&
        Number.isFinite(distances[i]) &&
        (node === -1 || distances[i]! < distances[node]!)
      )
        node = i;
    if (node < 0) break;
    visited[node] = 1;
    for (let i = 0; i < graph.edges.length; i++) {
      const edge = graph.edges[i]!;
      const forward = edge.from === node && edge.direction !== "reverse";
      const reverse = edge.to === node && edge.direction !== "forward";
      if ((!forward && !reverse) || !safe[i]) continue;
      const target = forward ? edge.to : edge.from;
      const d = distances[node]! + edge.length;
      if (d < distances[target]!) {
        distances[target] = d;
        previous[target] = node;
        previousEdge[target] = i;
      }
    }
  }
  let target = start;
  for (let i = 0; i < distances.length; i++)
    if (Number.isFinite(distances[i]) && distances[i]! > distances[target]!) target = i;
  const path: { edge: LifeEdge; forward: boolean }[] = [];
  while (target !== start && previous[target]! >= 0) {
    const edge = graph.edges[previousEdge[target]!]!;
    path.push({ edge, forward: edge.to === target });
    target = previous[target]!;
  }
  path.reverse();
  const result: RouteSegment[] = [];
  for (const part of path) {
    const p = part.edge.points;
    const step = part.forward ? 2 : -2;
    for (
      let i = part.forward ? 0 : p.length - 2;
      part.forward ? i + 2 < p.length : i - 2 >= 0;
      i += step
    ) {
      const j = i + step;
      const ax = p[i]!,
        az = p[i + 1]!,
        bx = p[j]!,
        bz = p[j + 1]!;
      const length = Math.hypot(bx - ax, bz - az);
      if (Number.isFinite(length) && length > 0.01) result.push({ ax, az, bx, bz, length });
    }
  }
  if (isFrozenWorld) {
    frozenPovRouteCache.set(
      world,
      result.map((segment) => ({ ...segment })),
    );
  }
  return result;
}

// On the fixed one-way approach the traffic simulation queues on the centreline.
function homeRideLane(route: RouteSegment[]): RouteSegment[] {
  if (!route.length) return [];
  const points: Position2[] = [[route[0]!.ax, route[0]!.az]];
  for (const segment of route) points.push([segment.bx, segment.bz]);
  const lane = offsetPolyline(points, 2);
  return route.map((_, index) => {
    const [ax, az] = lane[index]!;
    const [bx, bz] = lane[index + 1]!;
    return { ax, az, bx, bz, length: Math.hypot(bx - ax, bz - az) };
  });
}

function trimRideStart(route: RouteSegment[], bounds: CollisionBox, radius: number) {
  const minX = bounds.minX + radius;
  const maxX = bounds.maxX - radius;
  const minZ = bounds.minZ + radius;
  const maxZ = bounds.maxZ - radius;
  for (let i = 0; i < route.length; i++) {
    const { ax, az, bx, bz, length } = route[i]!;
    if (ax >= minX && ax <= maxX && az >= minZ && az <= maxZ)
      return i === 0 ? route : route.slice(i);
    const dx = bx - ax,
      dz = bz - az;
    const entry = boxEntryFraction(dx, dz, minX - ax, maxX - ax, minZ - az, maxZ - az);
    if (entry === 1) continue;
    const x = clamp(ax + entry * dx, minX, maxX);
    const z = clamp(az + entry * dz, minZ, maxZ);
    return [{ ax: x, az: z, bx, bz, length: length * (1 - entry) }, ...route.slice(i + 1)];
  }
  return [];
}

// Preserve the graph route for replay and recheck only the untravelled part when a layer changes.
function playableRoute(
  source: RouteSegment[],
  index: number,
  distance: number,
  bvh: CollisionBvh,
  radius: number,
  eyeHeight: number,
  extent: number,
) {
  const route = source.slice(0, index);
  const hit = { fraction: 1, nx: 0, nz: 0 };
  const from = { x: 0, z: 0 };
  for (let i = index; i < source.length; i++) {
    const segment = source[i]!;
    const { ax, az, bx, bz, length } = segment;
    const previous = route[i - 1];
    if (previous && Math.hypot(previous.bx - ax, previous.bz - az) > 0.001) break;
    const offset = i === index ? distance : 0;
    const ux = (bx - ax) / length;
    const uz = (bz - az) / length;
    from.x = ax + ux * offset;
    from.z = az + uz * offset;
    let available = length - offset;
    const limit = extent - radius;
    if (Math.hypot(bx, bz) > limit) {
      if (i > 0 || Math.hypot(from.x, from.z) >= limit) break;
      const cross = from.x * uz - from.z * ux;
      available = Math.sqrt(Math.max(0, limit * limit - cross * cross)) - from.x * ux - from.z * uz;
    }
    const fraction = sweepStatic(
      bvh,
      from,
      ux * available,
      uz * available,
      radius,
      hit,
      0,
      eyeHeight,
    );
    if (fraction < 1 || available < length - offset) {
      const end = offset + available * fraction;
      if (end > offset + 1e-6)
        route.push({ ax, az, bx: ax + ux * end, bz: az + uz * end, length: end });
      break;
    }
    route.push(segment);
  }
  return route;
}

const MAX_WALK_SPAWN_YAW_BIAS_RAD = (16 * Math.PI) / 180;
const WALK_SPAWN_CLEAR_STEPS = 36;
const WALK_SPAWN_STEP_M = 0.5;

function computeInitialWalkYaw(
  world: WorldData,
  segment: RouteSegment,
  bvh: CollisionBvh,
  eyeHeight: number,
  radius: number,
): number {
  const routeYaw = Math.atan2(-(segment.bx - segment.ax), -(segment.bz - segment.az));
  if (world.buildings.length === 0) return routeYaw;
  const baseFwdX = -Math.sin(routeYaw);
  const baseFwdZ = -Math.cos(routeYaw);
  const baseRightX = Math.cos(routeYaw);
  const baseRightZ = -Math.sin(routeYaw);

  let weightedAngle = 0;
  let totalWeight = 0;
  for (const building of world.buildings) {
    if (building.hidden) continue;
    const bounds = surfaceBounds(building.geometry);
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cz = (bounds.minZ + bounds.maxZ) / 2;
    const dx = cx - segment.ax;
    const dz = cz - segment.az;
    const fwd = dx * baseFwdX + dz * baseFwdZ;
    const side = dx * baseRightX + dz * baseRightZ;
    const dist = Math.hypot(dx, dz);
    if (fwd <= 2 || dist > 32 || Math.abs(side) > 24) continue;
    const weight = 1 / (dist * dist);
    weightedAngle += Math.atan2(side, fwd) * weight;
    totalWeight += weight;
  }
  if (totalWeight <= 0) return routeYaw;

  const rawBias = clamp(
    (weightedAngle / totalWeight) * 0.45,
    -MAX_WALK_SPAWN_YAW_BIAS_RAD,
    MAX_WALK_SPAWN_YAW_BIAS_RAD,
  );
  const probeFrom = { x: 0, z: 0, minY: 0, maxY: eyeHeight };
  const probeDelta = { x: 0, z: 0 };
  const probeResult = { position: { x: 0, z: 0 }, collisions: 0 };
  for (const scale of [1, 0.75, 0.5, 0.25, 0]) {
    const bias = rawBias * scale;
    const candidateYaw = routeYaw - bias;
    const fx = -Math.sin(candidateYaw);
    const fz = -Math.cos(candidateYaw);
    let x = segment.ax;
    let z = segment.az;
    let clear = true;
    for (let step = 0; step < WALK_SPAWN_CLEAR_STEPS; step++) {
      probeFrom.x = x;
      probeFrom.z = z;
      probeDelta.x = fx * WALK_SPAWN_STEP_M;
      probeDelta.z = fz * WALK_SPAWN_STEP_M;
      const resolved = resolveMovement(bvh, probeFrom, probeDelta, radius, undefined, probeResult);
      const stepDist = Math.hypot(resolved.position.x - x, resolved.position.z - z);
      if (resolved.collisions > 0 || stepDist < WALK_SPAWN_STEP_M - 1e-3) {
        clear = false;
        break;
      }
      x = resolved.position.x;
      z = resolved.position.z;
    }
    if (clear) return candidateYaw;
  }
  return routeYaw;
}

export function createPovController(options: PovControllerOptions): PovController {
  const { camera, canvas, world } = options;
  const eyeHeightFor = (targetMode: PovMode | null) =>
    options.eyeHeight ?? (targetMode === "ride" ? POV_EYE_HEIGHT.ride : POV_EYE_HEIGHT.walk);
  const radius = 0.35;
  let bvh: CollisionBvh = buildCollisionBvh(world, options.obstacles ?? []);
  const centreline = buildPovRoute(world);
  const sourceRoute = trimRideStart(
    world === HOME_NEIGHBORHOOD ? homeRideLane(centreline) : centreline,
    bvh.bounds,
    radius,
  );
  let route = sourceRoute;
  const hit = { fraction: 1, nx: 0, nz: 0 };
  let mode: PovMode = null,
    paused = false,
    disposed = false,
    collisionCount = 0;
  let inputX = 0,
    inputZ = 0,
    velocityX = 0,
    velocityZ = 0;
  let yaw = 0,
    pitch = 0,
    rideLookYaw = 0,
    rideLookPitch = 0;
  let rideIndex = 0,
    rideDistance = 0,
    rideSpeed = 0,
    rideLabel: string | null = null,
    rideEnded = false;
  const savedPosition = new THREE.Vector3();
  const savedQuaternion = new THREE.Quaternion();
  const savedTarget = options.orbitTarget?.clone() ?? null;
  const orient = createOrientationController(
    applyOrientation,
    undefined,
    options.onOrientationChange,
  );
  const keys = new Set<string>();
  let guide: StreetWalk | null = null;
  let walkStatus: WalkGuideStatus = "off";
  function setWalkStatus(next: WalkGuideStatus) {
    if (walkStatus === next) return;
    if (next === "off" || next === "complete") guide = null;
    walkStatus = next;
    options.onWalkGuide?.(next);
  }
  let dragging = false;
  let pointerId: number | null = null;
  let lastX = 0,
    lastY = 0;
  let poseDirty = false;
  const invalidate = () => {
    if (disposed) return;
    poseDirty = true;
    options.onInvalidate?.();
  };
  const syncAngles = () => {
    const e = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ");
    yaw = e.y;
    pitch = e.x;
  };
  const poseEuler = new THREE.Euler(0, 0, 0, "YXZ");
  const applyPose = () => {
    camera.position.y = eyeHeightFor(mode);
    poseEuler.set(pitch, yaw, 0, "YXZ");
    camera.quaternion.setFromEuler(poseEuler);
  };
  function applyOrientation(sample: OrientationSample) {
    if (!mode) return;
    const deltaYaw = (sample.gamma ?? 0) * 0.002;
    const deltaPitch = (sample.beta - 45) * 0.0003;
    if (mode === "ride") {
      rideLookYaw += deltaYaw;
      rideLookPitch = clamp(rideLookPitch + deltaPitch, -1.35, 1.35);
    } else {
      yaw += deltaYaw;
      pitch = clamp(pitch + deltaPitch, -1.35, 1.35);
    }
    invalidate();
  }
  const clearKeys = () => {
    keys.clear();
    inputX = 0;
    inputZ = 0;
  };
  const releasePointer = () => {
    dragging = false;
    pointerId = null;
    if (typeof document !== "undefined" && document.pointerLockElement === canvas)
      document.exitPointerLock?.();
  };
  const collisionFrom = { x: 0, z: 0, minY: 0, maxY: 0 };
  const collisionDelta = { x: 0, z: 0 };
  const collisionResult = { position: { x: 0, z: 0 }, collisions: 0 };

  function finishRide() {
    rideEnded = true;
    rideSpeed = 0;
    orient.stop();
  }

  function syncObstacles() {
    if (!mode) return;
    collisionFrom.x = camera.position.x;
    collisionFrom.z = camera.position.z;
    collisionFrom.maxY = eyeHeightFor(mode);
    collisionFrom.minY = 0;
    collisionDelta.x = 0;
    collisionDelta.z = 0;
    const { position, collisions } = resolveMovement(
      bvh,
      collisionFrom,
      collisionDelta,
      radius,
      undefined,
      collisionResult,
      hit,
    );
    const moved = position.x !== camera.position.x || position.z !== camera.position.z;
    if (moved) {
      camera.position.x = position.x;
      camera.position.z = position.z;
      collisionCount += collisions;
      velocityX = 0;
      velocityZ = 0;
    }
    if (mode === "ride" && !rideEnded) {
      route = playableRoute(
        sourceRoute,
        rideIndex,
        rideDistance,
        bvh,
        radius,
        eyeHeightFor(mode),
        world === HOME_NEIGHBORHOOD ? SITE_CONFIG.districtRadius : Infinity,
      );
      if (moved || rideIndex >= route.length) finishRide();
    }
  }

  function enter(next: PovMode) {
    if (next === mode) return;
    setWalkStatus("off");
    if (mode === "ride" && !rideEnded) orient.stop();
    if (mode !== null) releasePointer();
    rideEnded = false;
    rideLabel = null;
    clearKeys();
    velocityX = 0;
    velocityZ = 0;
    if (next === null) {
      if (mode !== null) {
        camera.position.copy(savedPosition);
        camera.quaternion.copy(savedQuaternion);
        if (savedTarget && options.orbitTarget) options.orbitTarget.copy(savedTarget);
      }
      mode = null;
      paused = false;
      rideSpeed = 0;
      invalidate();
      options.onStateChange?.(null);
      return;
    }
    if (mode === null) {
      savedPosition.copy(camera.position);
      savedQuaternion.copy(camera.quaternion);
      syncAngles();
      if (options.orbitTarget) savedTarget?.copy(options.orbitTarget);
    }
    mode = next;
    paused = false;
    camera.position.y = eyeHeightFor(next);
    const start = next === "walk" ? centreline[0] : sourceRoute[0];
    if (start) {
      camera.position.x = start.ax;
      camera.position.z = start.az;
      yaw =
        next === "walk"
          ? computeInitialWalkYaw(world, start, bvh, eyeHeightFor(next), radius)
          : Math.atan2(start.ax - start.bx, start.az - start.bz);
      pitch = 0;
    }
    if (next === "ride") {
      rideIndex = 0;
      rideDistance = 0;
      if (start) {
        const dx = start.bx - start.ax;
        const dz = start.bz - start.az;
        rideDistance = rideEntryDistance(bvh, camera.position, dx, dz, radius, camera.position.y);
        camera.position.x += dx * (rideDistance / start.length);
        camera.position.z += dz * (rideDistance / start.length);
      }
      rideSpeed = 0;
      rideLookYaw = 0;
      rideLookPitch = 0;
    }
    syncObstacles();
    if (next === "ride" && !rideEnded) rideLabel = "Connected road route";
    if (next === "walk" && !isBlocked()) canvas.focus?.({ preventScroll: true });
    applyPose();
    invalidate();
    options.onStateChange?.(mode);
  }
  function move(value: { x: number; z: number }) {
    if (!Number.isFinite(value.x) || !Number.isFinite(value.z)) return;
    const length = Math.hypot(value.x, value.z);
    if (length > 0) setWalkStatus("off");
    const nextX = length > 1 ? value.x / length : value.x;
    const nextZ = length > 1 ? value.z / length : value.z;
    if (nextX === inputX && nextZ === inputZ) return;
    inputX = nextX;
    inputZ = nextZ;
    invalidate();
  }
  function look(value: { yaw?: number; pitch?: number; dx?: number; dy?: number }) {
    let changed = false;
    if (value.yaw !== undefined && value.yaw !== yaw) {
      yaw = value.yaw;
      changed = true;
    }
    if (value.pitch !== undefined) {
      const nextPitch = clamp(value.pitch, -1.35, 1.35);
      if (nextPitch !== pitch) {
        pitch = nextPitch;
        changed = true;
      }
    }
    if (value.dx !== undefined) {
      yaw -= value.dx * 0.002;
      if (mode === "ride") rideLookYaw -= value.dx * 0.002;
      changed ||= value.dx !== 0;
    }
    if (value.dy !== undefined) {
      pitch = clamp(pitch - value.dy * 0.002, -1.35, 1.35);
      if (mode === "ride") rideLookPitch = clamp(rideLookPitch - value.dy * 0.002, -1.35, 1.35);
      changed ||= value.dy !== 0;
    }
    if (mode && changed) {
      setWalkStatus("off");
      applyPose();
      invalidate();
    }
  }
  function update(dt: number) {
    if (disposed) return;
    if (!mode) {
      poseDirty = false;
      return;
    }
    if (paused) {
      poseDirty = false;
      return;
    }
    poseDirty = false;
    const elapsed = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1);
    const reduced =
      typeof options.reducedMotion === "function" ? options.reducedMotion() : options.reducedMotion;
    collisionFrom.minY = camera.position.y - eyeHeightFor(mode);
    collisionFrom.maxY = camera.position.y;
    if (mode === "ride") {
      if (rideEnded) return;
      const targetSpeed = reduced ? 3 : 4;
      rideSpeed += (targetSpeed - rideSpeed) * Math.min(1, (reduced ? 10 : 5) * elapsed);
      let distance = rideSpeed * elapsed;
      const traffic =
        typeof options.dynamicObstacles === "function"
          ? options.dynamicObstacles()
          : options.dynamicObstacles;
      while (distance > 0 && rideIndex < route.length) {
        const segment = route[rideIndex]!;
        const remaining = segment.length - rideDistance;
        const step = Math.min(distance, remaining);
        const dx = segment.bx - segment.ax;
        const dz = segment.bz - segment.az;
        collisionFrom.x = camera.position.x;
        collisionFrom.z = camera.position.z;
        const fraction = traffic?.length
          ? trafficFraction(
              collisionFrom,
              (dx * step) / segment.length,
              (dz * step) / segment.length,
              radius,
              traffic,
            )
          : 1;
        rideDistance += step * fraction;
        const t = rideDistance / segment.length;
        camera.position.x = segment.ax + dx * t;
        camera.position.z = segment.az + dz * t;
        if (fraction < 1) {
          collisionCount++;
          rideSpeed = 0;
          break;
        }
        distance -= step;
        if (step === remaining) {
          rideIndex++;
          rideDistance = 0;
        }
      }
      if (rideIndex >= route.length) {
        finishRide();
      } else {
        const segment = route[rideIndex]!;
        yaw = Math.atan2(-(segment.bx - segment.ax), -(segment.bz - segment.az)) + rideLookYaw;
        pitch = clamp(rideLookPitch, -1.35, 1.35);
      }
      applyPose();
      return;
    }
    if (guide) {
      if (!guide.advance(camera.position.x, camera.position.z, elapsed)) {
        setWalkStatus("complete");
        return;
      }
      const { x: dx, y: dz } = guide.step;
      collisionFrom.x = camera.position.x;
      collisionFrom.z = camera.position.z;
      const traffic =
        typeof options.dynamicObstacles === "function"
          ? options.dynamicObstacles()
          : options.dynamicObstacles;
      const fraction =
        traffic?.length && (dx || dz) ? trafficFraction(collisionFrom, dx, dz, radius, traffic) : 1;
      camera.position.x += dx * fraction;
      camera.position.z += dz * fraction;
      yaw = guide.yaw;
      pitch = guide.pitch;
      applyPose();
      return;
    }
    const forwardX = -Math.sin(yaw),
      forwardZ = -Math.cos(yaw),
      rightX = Math.cos(yaw),
      rightZ = -Math.sin(yaw);
    const wantX = (rightX * inputX + forwardX * inputZ) * 3.2,
      wantZ = (rightZ * inputX + forwardZ * inputZ) * 3.2;
    const rate = reduced ? 18 : 10;
    velocityX += (wantX - velocityX) * Math.min(1, rate * elapsed);
    velocityZ += (wantZ - velocityZ) * Math.min(1, rate * elapsed);
    if (Math.hypot(inputX, inputZ) < 0.001) {
      const damping = Math.exp(-rate * elapsed);
      velocityX *= damping;
      velocityZ *= damping;
    }
    collisionFrom.x = camera.position.x;
    collisionFrom.z = camera.position.z;
    collisionDelta.x = velocityX * elapsed;
    collisionDelta.z = velocityZ * elapsed;
    if (world === HOME_NEIGHBORHOOD) {
      const x = collisionFrom.x + collisionDelta.x;
      const z = collisionFrom.z + collisionDelta.z;
      const distance = Math.hypot(x, z);
      const limit = SITE_CONFIG.districtRadius - radius;
      if (distance > limit) {
        collisionDelta.x = (x * limit) / distance - collisionFrom.x;
        collisionDelta.z = (z * limit) / distance - collisionFrom.z;
      }
    }
    const result = resolveMovement(
      bvh,
      collisionFrom,
      collisionDelta,
      radius,
      options.dynamicObstacles,
      collisionResult,
      hit,
    );
    camera.position.x = result.position.x;
    camera.position.z = result.position.z;
    collisionCount += result.collisions;
    applyPose();
  }
  const isEditable = (target: EventTarget | null) => {
    const element = target as HTMLElement | null;
    return Boolean(
      element &&
      (element.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(element.tagName)),
    );
  };
  const isBlocked = () =>
    Boolean(canvas.closest?.("[inert]")) || Boolean(options.isInputBlocked?.());
  const syncKeys = () => {
    move({
      x:
        (keys.has("d") || keys.has("arrowright") ? 1 : 0) -
        (keys.has("a") || keys.has("arrowleft") ? 1 : 0),
      z:
        (keys.has("w") || keys.has("arrowup") ? 1 : 0) -
        (keys.has("s") || keys.has("arrowdown") ? 1 : 0),
    });
  };
  const keyDown = (event: KeyboardEvent) => {
    if (!mode) return;
    if (isBlocked()) {
      clearKeys();
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "escape") {
      event.preventDefault();
      enter(null);
      return;
    }
    if (
      mode !== "walk" ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      isEditable(event.target)
    )
      return;
    if (!["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(key))
      return;
    event.preventDefault();
    keys.add(key);
    syncKeys();
  };
  const keyUp = (event: KeyboardEvent) => {
    if (!keys.delete(event.key.toLowerCase())) return;
    if (isBlocked()) {
      clearKeys();
      return;
    }
    // Focus may have moved to a control while a movement key was held.
    syncKeys();
  };
  const pointerDown = (event: PointerEvent) => {
    if (!mode) return;
    dragging = true;
    pointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture?.(event.pointerId);
    invalidate();
  };
  const pointerMove = (event: PointerEvent) => {
    const locked = typeof document !== "undefined" && document.pointerLockElement === canvas;
    if ((!dragging && !locked) || !mode) return;
    look({
      dx: locked ? event.movementX : event.clientX - lastX,
      dy: locked ? event.movementY : event.clientY - lastY,
    });
    lastX = event.clientX;
    lastY = event.clientY;
  };
  const pointerUp = (event?: PointerEvent) => {
    if (pointerId !== null && event && event.pointerId !== pointerId) return;
    if (pointerId !== null && canvas.hasPointerCapture?.(pointerId))
      canvas.releasePointerCapture(pointerId);
    dragging = false;
    pointerId = null;
  };
  const blur = () => {
    if (!mode) return;
    clearKeys();
    releasePointer();
    invalidate();
  };
  const pointerLockChange = () => {
    if (typeof document !== "undefined" && document.pointerLockElement !== canvas) dragging = false;
    if (mode) invalidate();
  };
  canvas.addEventListener("pointerdown", pointerDown);
  canvas.addEventListener("pointermove", pointerMove);
  canvas.addEventListener("pointerup", pointerUp);
  canvas.addEventListener("pointercancel", pointerUp);
  canvas.addEventListener("lostpointercapture", pointerUp);
  if (typeof window !== "undefined") {
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", blur);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("pointerlockchange", pointerLockChange);
  }
  const snapshot: PovDiagnostics = {
    mode: null,
    paused: false,
    position: { x: 0, y: eyeHeightFor(null), z: 0 },
    velocity: { x: 0, z: 0 },
    collisions: 0,
    orientation: orient.supported ? "supported" : "unsupported",
    rideLabel: null,
    rideEnded: false,
    bvhSegments: bvh.segmentCount,
  };
  return {
    setMode: enter,
    startWalk(points) {
      if (disposed || mode !== "walk" || !walkIsClear(points, bvh, radius, eyeHeightFor(mode)))
        return;
      clearKeys();
      velocityX = velocityZ = 0;
      guide = new StreetWalk(points);
      camera.position.x = points[0]!.position.x;
      camera.position.z = points[0]!.position.y;
      yaw = guide.yaw;
      pitch = guide.pitch;
      applyPose();
      setWalkStatus("playing");
      canvas.focus?.({ preventScroll: true });
      invalidate();
    },
    guiding() {
      return guide !== null;
    },
    soundOccluded(source) {
      const ear = camera.position;
      return sweepStatic(bvh, ear, source.x - ear.x, source.z - ear.z, 0.01, hit, 0.8, ear.y) < 1;
    },
    toggleWalkPause() {
      if (!guide) return;
      guide.paused = !guide.paused;
      setWalkStatus(guide.paused ? "paused" : "playing");
      if (!guide.paused) canvas.focus?.({ preventScroll: true });
      invalidate();
    },
    active() {
      if (disposed) return false;
      if (poseDirty) return true;
      if (paused) return false;
      if (!mode) return false;
      if (mode === "ride") return !rideEnded;
      if (guide) return !guide.paused;
      return Math.hypot(inputX, inputZ) > 0.001 || Math.hypot(velocityX, velocityZ) > 0.001;
    },
    update,
    move,
    look,
    pause(value = true) {
      paused = value;
    },
    orientation: applyOrientation,
    requestOrientationPermission() {
      if (mode !== "ride" || rideEnded || disposed) return Promise.resolve("denied");
      return orient.start();
    },
    blocksRide(box) {
      if (guide) {
        collisionFrom.minY = 0;
        collisionFrom.maxY = eyeHeightFor("walk");
        for (let i = guide.index + 1; i < guide.points.length; i++) {
          const previous = guide.points[i - 1]!.position;
          const next = guide.points[i]!.position;
          collisionFrom.x = previous.x;
          collisionFrom.z = previous.y;
          if (
            vehicleEntry(collisionFrom, next.x - previous.x, next.y - previous.y, radius, box) < 1
          )
            return true;
        }
      }
      if (mode !== "ride") return false;
      collisionFrom.minY = 0;
      collisionFrom.maxY = eyeHeightFor("ride");
      for (const segment of route) {
        collisionFrom.x = segment.ax;
        collisionFrom.z = segment.az;
        if (
          vehicleEntry(
            collisionFrom,
            segment.bx - segment.ax,
            segment.bz - segment.az,
            radius,
            box,
          ) < 1
        )
          return true;
      }
      return false;
    },
    setObstacles(value, footprints, collisionWorld = world) {
      setWalkStatus("off");
      bvh = buildCollisionBvh(collisionWorld, value, footprints);
      syncObstacles();
      if (mode) invalidate();
    },
    diagnostics() {
      snapshot.mode = mode;
      snapshot.paused = paused;
      snapshot.position.x = camera.position.x;
      snapshot.position.y = camera.position.y;
      snapshot.position.z = camera.position.z;
      snapshot.velocity.x = velocityX;
      snapshot.velocity.z = velocityZ;
      snapshot.collisions = collisionCount;
      snapshot.rideLabel = rideLabel;
      snapshot.rideEnded = rideEnded;
      snapshot.bvhSegments = bvh.segmentCount;
      return snapshot;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      enter(null);
      orient.dispose();
      canvas.removeEventListener("pointerdown", pointerDown);
      canvas.removeEventListener("pointermove", pointerMove);
      canvas.removeEventListener("pointerup", pointerUp);
      canvas.removeEventListener("pointercancel", pointerUp);
      canvas.removeEventListener("lostpointercapture", pointerUp);
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", keyDown);
        window.removeEventListener("keyup", keyUp);
        window.removeEventListener("blur", blur);
      }
      if (typeof document !== "undefined")
        document.removeEventListener("pointerlockchange", pointerLockChange);
    },
  };
}
