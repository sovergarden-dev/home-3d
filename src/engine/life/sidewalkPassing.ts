import { isWalkerKind } from "./routing";
import type { LifeAgent } from "./simulation";

const STEP_ASIDE = 0.92;
const SIDE_SPEED = 0.9;
const PASS_SECONDS = 3.5;
const BLOCKED_SECONDS = 12;

type Footing = (agent: LifeAgent, x: number, z: number, opponent?: LifeAgent) => number | null;

export function createSidewalkPassing(
  agents: readonly LifeAgent[],
  capacity: number,
  dt: number,
  footing: Footing,
) {
  const anchor = new Float64Array(capacity);
  const idle = new Uint16Array(capacity);
  const side = new Int8Array(capacity);
  const offset = new Float64Array(capacity);
  const timeLeft = new Uint16Array(capacity);
  const waitTicks = Math.round(BLOCKED_SECONDS / dt);
  const passTicks = Math.round(PASS_SECONDS / dt);
  const checkInterval = Math.max(1, Math.round(0.5 / dt));

  function reset(id: number) {
    anchor[id] = 0;
    idle[id] = 0;
    side[id] = 0;
    offset[id] = 0;
    timeLeft[id] = 0;
  }

  function freeSide(agent: LifeAgent, tx: number, tz: number) {
    let nearest = 1.8;
    let preferred = 0;
    let opponent: LifeAgent | undefined;
    for (const other of agents) {
      if (
        other === agent ||
        !other.active ||
        other.visit ||
        other.speed > 0.3 ||
        side[other.id] ||
        !isWalkerKind(other.kind) ||
        other.kind === "vendor"
      )
        continue;
      const dx = other.x - agent.x;
      const dz = other.z - agent.z;
      if (Math.abs(dx) > 1.8 || Math.abs(dz) > 1.8 || Math.abs(agent.y - other.y) > 0.32) continue;
      const ahead = tx * dx + tz * dz;
      const across = tx * dz - tz * dx;
      if (ahead < -0.06 || ahead > nearest || Math.abs(across) > 0.76) continue;
      // Keep ordinary queues in order. Only opposing or intersecting paths need passing space.
      if (Math.cos(agent.rotation - other.rotation) > 0.74) continue;
      nearest = ahead;
      preferred = across > 0.02 ? -1 : 1;
      opponent = other;
    }
    if (!opponent || footing(agent, agent.x, agent.z, opponent) === null) return 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const direction = attempt === 0 ? preferred : -preferred;
      for (let sample = 1; sample <= 6; sample++) {
        const shift = (direction * sample * STEP_ASIDE) / 6;
        if (footing(agent, agent.x - tz * shift, agent.z + tx * shift) === null) break;
        if (sample === 6) return direction;
      }
    }
    return 0;
  }

  function advance(agent: LifeAgent, distance: number, tick: number, held: boolean) {
    const id = agent.id;
    if (!side[id]) {
      // Short reverse yields can reset waitTicks while the same two walkers remain face to face.
      if (Math.abs(distance - anchor[id]!) > 0.5) {
        idle[id] = 0;
        anchor[id] = distance;
        return false;
      }
      idle[id] = Math.min(waitTicks, idle[id]! + 1);
      if (idle[id]! < waitTicks || (tick + id) % checkInterval || agent.speed > 0.24 || held)
        return false;
      side[id] = freeSide(agent, Math.cos(agent.rotation), Math.sin(agent.rotation));
      if (!side[id]) return false;
      timeLeft[id] = passTicks;
    }

    const outward = timeLeft[id]! > 0;
    const gap = outward ? STEP_ASIDE - offset[id]! : offset[id]!;
    const stride = Math.min(SIDE_SPEED * dt, gap);
    if (outward) timeLeft[id] = timeLeft[id]! - 1;
    if (stride > 1e-6) {
      const shift = stride * side[id]! * (outward ? 1 : -1);
      const x = agent.x - Math.sin(agent.rotation) * shift;
      const z = agent.z + Math.cos(agent.rotation) * shift;
      const y = footing(agent, x, z);
      if (y !== null) {
        agent.x = x;
        agent.z = z;
        agent.y = y;
        offset[id] = offset[id]! + (outward ? stride : -stride);
      } else if (outward) {
        timeLeft[id] = 0;
      } else if (offset[id]! < STEP_ASIDE - 1e-6) {
        // A blocked return can close the passing lane. Step back out before trying again.
        timeLeft[id] = passTicks;
      }
    }
    if (!outward && offset[id]! < 1e-6) reset(id);
    agent.speed = 0;
    agent.targetSpeed = 0;
    return true;
  }

  return { advance, reset, isPassing: (id: number) => side[id] !== 0 };
}
