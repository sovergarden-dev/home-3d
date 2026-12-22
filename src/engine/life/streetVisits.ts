import { SHELTER } from "@/world/enrichment/boulevard";
import type { WalkPoint, WalkStop } from "./streetWalk";
import type { LifeAgent } from "./simulation";
import { LIFE_DIMENSIONS, type LifeKind } from "./dimensions";
import { isWalkerKind, type SafePoseFn } from "./routing";
import {
  sampleRaisedSidewalkElevation,
  SIDEWALK_RISE_METRES,
  type RaisedSidewalkElevationIndex,
} from "../world/streetStyling";

type Clearance = (
  agent: LifeAgent,
  kind: LifeKind,
  x: number,
  z: number,
  angle: number,
  gap: number,
  ignoreMoving: boolean,
  y: number,
) => boolean;

export interface PedestrianVisit {
  origin: WalkStop;
  destination: WalkStop;
  lastArrival: WalkStop | null;
  arrivals: number;
  path: number;
  target: number;
  waiting: number;
}

// The through network must leave room for customers turning back at a doorway.
export function throughWalkClearance(
  entrances: readonly WalkPoint[],
  safe: SafePoseFn,
): SafePoseFn {
  return (x, z, angle, kind, deckY, footY) => {
    if (isWalkerKind(kind)) {
      const gap =
        LIFE_DIMENSIONS.pedestrian.collisionRadius + LIFE_DIMENSIONS[kind].collisionRadius + 0.12;
      for (const { position } of entrances) {
        if ((position.x - x) ** 2 + (position.y - z) ** 2 < gap * gap) return false;
      }
    }
    return safe(x, z, angle, kind, deckY, footY);
  };
}

export function createStreetVisits(
  points: readonly WalkPoint[],
  sidewalks: RaisedSidewalkElevationIndex,
) {
  const index = (stop: WalkStop) => points.findIndex((pt) => pt.stop === stop);
  const west = points.slice(index("westShelter"), index("cinema") + 1);
  const east = points.slice(index("shops"), index("eastShelter") + 1).reverse();
  const gate = points[index("house")]!;
  const shop = points[index("shops")]!;
  const entrances = [west.at(-1)!, shop, gate];
  const routingKey = entrances.map(({ position }) => `${position.x},${position.y}`).join("|");
  const delta = shop.position.clone().sub(gate.position).normalize();
  // Each person needs room to turn through the diagonal of the clearance box.
  const pair = [-0.48, 0.48].map((side) => {
    const offset = delta.clone().set(-delta.y, delta.x).multiplyScalar(side);
    return [
      { ...gate, position: gate.position.clone().add(offset) },
      { ...shop, position: shop.position.clone().lerp(gate.position, 0.22).add(offset) },
    ];
  });
  const paths = [west, east, ...pair];
  const walkers: LifeAgent[] = [];
  const shelters = [west[0]!, east[0]!];
  const floor = (x: number, z: number) => {
    for (const shelter of shelters) {
      if (Math.hypot(x - shelter.position.x, z - shelter.position.y) < 0.65) return SHELTER.deck;
    }
    return sampleRaisedSidewalkElevation(sidewalks, x, z) ?? 0.036;
  };

  function retain(agents: readonly LifeAgent[]) {
    const missing = walkers.findIndex((walker) => agents[walker.id] !== walker);
    if (missing !== -1) walkers.length = missing;
  }

  function assign(agent: LifeAgent, clear: Clearance) {
    const assigned = walkers.length;
    const path = paths[assigned];
    if (!path) return false;
    const from = path[0]!;
    const to = path[1]!.position;
    const { x, y: z } = from.position;
    const heading = Math.atan2(to.y - z, to.x - x);
    const y = floor(x, z);
    if (!clear(agent, agent.kind, x, z, heading, 0.12, false, y)) return false;
    agent.visit = {
      origin: from.stop!,
      destination: path.at(-1)!.stop!,
      lastArrival: null,
      arrivals: 0,
      path: assigned,
      target: 1,
      waiting: assigned < 2 ? 1 + (agent.seed % 40) / 10 : 0.9,
    };
    walkers.push(agent);
    agent.active = true;
    agent.edge = -1;
    agent.x = x;
    agent.y = y;
    agent.z = z;
    agent.rotation = heading;
    return true;
  }

  function groupReady(visit: PedestrianVisit, ranks: Uint16Array, desired: number) {
    if (visit.path < 2) return true;
    const partner = walkers[visit.path === 2 ? 3 : 2];
    return partner !== undefined && ranks[partner.id]! < desired;
  }

  function advance(
    agent: LifeAgent,
    dt: number,
    eligible: boolean,
    wet: boolean,
    safe: SafePoseFn,
    clear: Clearance,
  ) {
    const visit = agent.visit!;
    const path = paths[visit.path]!;
    const target = path[visit.target]!;
    const dx = target.position.x - agent.x;
    const dz = target.position.y - agent.z;
    const remaining = Math.hypot(dx, dz);
    // The step straddles the kerb and can outlast the last horizontal stride.
    const riseSpeed = 0.75;
    const lead = dt + SIDEWALK_RISE_METRES / (2 * riseSpeed);
    const fraction = remaining > 0 ? Math.min(1, (agent.speed * lead) / remaining) : 0;
    const rise = floor(agent.x + dx * fraction, agent.z + dz * fraction) - agent.y;
    agent.y += Math.max(-dt * riseSpeed, Math.min(dt * riseSpeed, rise));
    if (remaining < 0.001) {
      if (visit.target === 0 || visit.target === path.length - 1) {
        visit.lastArrival = visit.destination;
        visit.arrivals++;
        visit.destination = visit.origin;
        visit.origin = visit.lastArrival;
        visit.waiting = visit.path >= 2 ? 3.5 : 4 + (agent.seed % 11);
        if (wet && (visit.origin === "eastShelter" || visit.origin === "westShelter"))
          visit.waiting += 8;
        agent.direction = agent.direction === 1 ? -1 : 1;
        agent.speed = 0;
      }
      visit.target += agent.direction;
      return;
    }
    if (visit.waiting > 0) {
      visit.waiting = Math.max(0, visit.waiting - dt);
      if (!eligible) {
        agent.fade = Math.max(0, agent.fade - 3 * dt);
        agent.active = agent.fade > 0;
        visit.waiting = Math.max(visit.waiting, 0.5);
      } else agent.fade = Math.min(1, agent.fade + 3 * dt);
      agent.speed = agent.targetSpeed = 0;
      return;
    }
    const partner = visit.path >= 2 ? walkers[visit.path === 2 ? 3 : 2] : undefined;
    if (partner && agent.distance > partner.distance + 0.12) {
      agent.speed = agent.targetSpeed = 0;
      return;
    }
    const heading = Math.atan2(dz, dx);
    const turn = Math.atan2(Math.sin(heading - agent.rotation), Math.cos(heading - agent.rotation));
    const angle = agent.rotation + Math.max(-dt * 3.2, Math.min(dt * 3.2, turn));
    const pace = visit.path >= 2 ? 1.08 : 1.19 + (agent.seed % 22) * 0.01;
    agent.targetSpeed = Math.abs(turn) > 0.7 ? 0 : pace * (wet ? 0.88 : 1);
    const speed = Math.min(agent.speed + 2 * dt, agent.targetSpeed);
    const step = Math.min(remaining, speed * dt);
    const x = agent.x + (dx * step) / remaining;
    const z = agent.z + (dz * step) / remaining;
    const y = floor(x, z);
    if (
      !safe(x, z, angle, agent.kind, 0.032, y) ||
      !clear(agent, agent.kind, x, z, angle, 0.12, false, y)
    ) {
      agent.speed = 0;
      return;
    }
    agent.fade = Math.min(1, agent.fade + dt * 3);
    agent.rotation = angle;
    agent.x = x;
    agent.z = z;
    agent.speed = speed;
    agent.distance += step;
  }

  function yieldSpeed(
    vehicle: LifeAgent,
    halfLength: number,
    halfWidth: number,
    braking: number,
    leaderGap: number,
    leaderSpeed: number,
  ) {
    let limit = Infinity;
    for (let i = 0; i < 2; i++) {
      const walker = walkers[i];
      if (!walker?.active) continue;
      const visit = walker.visit!;
      const crossing =
        visit.waiting <= 0 && (walker.direction === 1 ? visit.target === 1 : visit.target === 0);
      const queued = leaderSpeed < 1.5 && leaderGap < 24;
      if (!crossing && !queued) continue;
      const path = paths[i]!;
      const from = path[0]!.position;
      const to = path[1]!.position;
      const dx = from.x - vehicle.x;
      const dz = from.y - vehicle.z;
      if (dx * dx + dz * dz > 900) continue;
      const tx = Math.cos(vehicle.rotation);
      const tz = Math.sin(vehicle.rotation);
      const spanX = to.x - from.x;
      const spanZ = to.y - from.y;
      const across = spanZ * tx - spanX * tz;
      if (Math.abs(across) < 6) continue;
      const fraction = (dx * tz - dz * tx) / across;
      if (fraction <= 0 || fraction >= 1) continue;
      const ahead = (dx + fraction * spanX) * tx + (dz + fraction * spanZ) * tz - halfLength;
      // A bumper already inside the pedestrian's clearance must leave the crossing when space opens.
      const approachBuffer = LIFE_DIMENSIONS[walker.kind].collisionRadius + 0.12;
      if (ahead <= approachBuffer) continue;
      // Leave the footway open until the rear bumper will clear it beyond the queue.
      const blockedExit = queued && leaderGap < ahead + 2 * halfLength + 1.55;
      const toLane =
        ((vehicle.z - walker.z) * tx - (vehicle.x - walker.x) * tz) *
        Math.sign(across) *
        walker.direction;
      // A queue can stop again before a walker leaving the shelter reaches this lane.
      const approaching =
        crossing &&
        toLane >= -halfWidth - 0.65 &&
        (queued || toLane <= halfWidth + 4 + approachBuffer);
      if (!blockedExit && !approaching) continue;
      const space = Math.max(0, ahead - 1.55);
      limit = Math.min(limit, Math.sqrt(2 * braking * space));
    }
    return limit;
  }
  return { entrances, routingKey, assign, retain, groupReady, advance, yieldSpeed };
}
