import type { LifeKind } from "./dimensions";
import type { LifeAgent, LifeGenerationProfile, LifeTier } from "./simulation";

export const LIFE_CAPS: Readonly<Record<LifeTier, number>> = {
  low: 60,
  mid: 200,
  high: 800,
  ultra: 2000,
};

const BASE_NON_PEDESTRIAN_PER_100M = 5.5;
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));

export const isAnimal = (kind: LifeKind) => kind === "dog" || kind === "cat" || kind === "chicken";

const defaultKinds: LifeKind[] = [
  "motorbike",
  "motorbike",
  "motorbike",
  "pedestrian",
  "pedestrian",
  "car",
  "pedestrian",
  "bicycle",
  "motorbike",
  "car",
  "bus",
  "tricycle",
  "pedestrian",
  "vendor",
  "dog",
  "cat",
  "chicken",
];

function buildLifeRoster(profile?: LifeGenerationProfile | undefined): {
  roster: LifeKind[];
  hasPedestrians: boolean;
  pedestriansPer100m: number | null;
} {
  if (!profile) {
    return { roster: defaultKinds, hasPedestrians: true, pedestriansPer100m: null };
  }
  const ratio = clamp(
    Number.isFinite(profile.motorbikeToCarRatio) ? profile.motorbikeToCarRatio : 2.5,
    1,
    20,
  );
  const pedsPer100m = clamp(
    Number.isFinite(profile.pedestriansPer100m) ? profile.pedestriansPer100m : 3,
    0,
    30,
  );
  const carSlots = 2;
  const motorbikeSlots = Math.max(2, Math.round(carSlots * ratio));
  const supportKinds: LifeKind[] = [
    "bus",
    "tricycle",
    "bicycle",
    "vendor",
    "dog",
    "cat",
    "chicken",
  ];
  const nonPedSlots = motorbikeSlots + carSlots + supportKinds.length;
  const pedSlots =
    pedsPer100m <= 0
      ? 0
      : Math.max(1, Math.round((nonPedSlots * pedsPer100m) / BASE_NON_PEDESTRIAN_PER_100M));
  const groups: Array<{ kind: LifeKind; count: number }> = [
    { kind: "motorbike", count: motorbikeSlots },
    { kind: "car", count: carSlots },
    ...(pedSlots > 0 ? [{ kind: "pedestrian" as const, count: pedSlots }] : []),
    ...supportKinds.map((kind) => ({ kind, count: 1 })),
  ];
  const slots: Array<{ kind: LifeKind; position: number; order: number }> = [];
  groups.forEach(({ kind, count }, order) => {
    for (let slot = 0; slot < count; slot++) {
      slots.push({ kind, position: (slot + 0.5) / count, order });
    }
  });
  slots.sort((a, b) => a.position - b.position || a.order - b.order);
  return {
    roster: slots.map((slot) => slot.kind),
    hasPedestrians: pedSlots > 0,
    pedestriansPer100m: pedsPer100m,
  };
}

function newAgent(id: number, kind: LifeKind, seed: number): LifeAgent {
  return {
    id,
    kind,
    x: 0,
    z: 0,
    y: 0.036,
    rotation: 0,
    speed: 0,
    targetSpeed: 0,
    edge: 0,
    distance: 0,
    fade: 1,
    active: false,
    seed,
    direction: 1,
    ending: false,
    transitions: 0,
    junction: -1,
    committedJunction: -1,
    committedConnectorLength: 0,
    committedConnectorCrosswalk: false,
    plannedTargetEdge: -1,
    waitTicks: 0,
    blockedAltTargetEdge: -1,
  };
}

export function createPopulation(roadMetres: number, profile?: LifeGenerationProfile) {
  const { roster, hasPedestrians, pedestriansPer100m } = buildLifeRoster(profile);
  const target =
    pedestriansPer100m === null
      ? Math.round(roadMetres / 16)
      : Math.round((roadMetres / 100) * (BASE_NON_PEDESTRIAN_PER_100M + pedestriansPer100m));
  const agents: LifeAgent[] = [];
  const deferred: LifeAgent[] = [];
  const rank = new Uint16Array(LIFE_CAPS.ultra);
  const lowSubstitute = hasPedestrians ? "pedestrian" : "bicycle";
  const animalKinds = roster.filter(isAnimal);
  let requested = 0;
  let lowRosterLength: number | null = null;

  function resize(
    tier: LifeTier,
    random: () => number,
    deactivate: (agent: LifeAgent) => void,
    insert: (id: number, x: number, z: number) => void,
    place: (agent: LifeAgent) => boolean,
  ) {
    const baseCount = Math.min(LIFE_CAPS[tier], Math.max(8, target));
    // Short networks have no new slots at higher tiers. Keep every walker and append the omitted species.
    const restoreAnimals = lowRosterLength !== null && tier !== "low" && baseCount <= LIFE_CAPS.low;
    const count = restoreAnimals ? baseCount + animalKinds.length : baseCount;
    const start = Math.min(requested, count);
    if (count < requested) {
      const keep = tier === "low" ? (lowRosterLength ?? count) : count;
      while (agents.length > keep) deactivate(agents.pop()!);
      deferred.length = Math.min(deferred.length, count - agents.length);
      // Deferred walkers can have a lower priority number than an earlier vehicle ID.
      const order = agents.slice().sort((a, b) => rank[a.id]! - rank[b.id]!);
      for (let i = 0; i < order.length; i++) rank[order[i]!.id] = i;
    }
    const replacements: LifeAgent[] = [];
    for (const agent of agents) {
      if (tier === "low" && isAnimal(agent.kind)) {
        deactivate(agent);
        const replacement = newAgent(agent.id, lowSubstitute, Math.floor(random() * 0xffffffff));
        agents[agent.id] = replacement;
        replacements.push(replacement);
      } else if (agent.active) {
        insert(agent.id, agent.x, agent.z);
      }
    }
    for (const agent of replacements) {
      if (!place(agent)) deactivate(agent);
    }
    for (let i = start; i < count; i++) {
      const kind = i >= baseCount ? animalKinds[i - baseCount]! : roster[i % roster.length]!;
      const agent = newAgent(
        agents.length,
        tier === "low" && isAnimal(kind) ? lowSubstitute : kind,
        Math.floor(random() * 0xffffffff),
      );
      if (!place(agent)) {
        if (agent.kind === "pedestrian") deferred.push(agent);
        continue;
      }
      rank[agent.id] = agent.id;
      agents.push(agent);
    }
    requested = count;
    if (tier === "low") lowRosterLength = agents.length + deferred.length;
  }

  function restorePedestrians(deactivate: (agent: LifeAgent) => void) {
    const survivorCount = agents.length;
    let survivor = 0;
    let priority = 0;
    for (const agent of deferred) {
      // A deferred ID counts the retained slots preceding that roster request.
      while (survivor < agent.id) rank[survivor++] = priority++;
      agent.id = agents.length;
      rank[agent.id] = priority++;
      deactivate(agent);
      agents.push(agent);
    }
    while (survivor < survivorCount) rank[survivor++] = priority++;
    deferred.length = 0;
  }

  function clear() {
    requested = 0;
    lowRosterLength = null;
    agents.length = 0;
    deferred.length = 0;
  }

  return { agents, roster, rank, deferred, resize, restorePedestrians, clear };
}

const LOW_FPS = 24;
const REDUCED_FPS = 40;

export function populationTier(requested: LifeTier, fps: number): LifeTier {
  if (fps < LOW_FPS) return "low";
  if (fps >= REDUCED_FPS) return requested;
  return requested === "ultra" ? "high" : requested === "high" ? "mid" : requested;
}

export function createSustainedFrameRate() {
  let accepted = 60;
  let candidate = "ultra";
  let elapsed = 0;
  return (fps: number, seconds: number) => {
    const current = populationTier("ultra", accepted);
    const next = populationTier("ultra", fps);
    const recovering = fps > accepted;
    const enoughHeadroom = fps >= (next === "ultra" ? 48 : 30);
    if (next !== candidate) elapsed = 0;
    candidate = next;
    if (current === next) {
      accepted = fps;
      elapsed = 0;
    } else if (recovering && !enoughHeadroom) {
      elapsed = 0;
    } else {
      elapsed += Math.min(seconds, 0.1);
      if (elapsed >= (recovering ? 5 : 2)) {
        accepted = fps;
        elapsed = 0;
      }
    }
    return accepted;
  };
}
