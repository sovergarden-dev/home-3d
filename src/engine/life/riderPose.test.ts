import * as THREE from "three";
import { afterEach, expect, it } from "vitest";
import { createLifeRenderer, type LifeRenderer } from "./rendering";
import { createSidewalkPassing } from "./sidewalkPassing";
import type { LifeAgent, LifeSimulation } from "./simulation";

let renderer: LifeRenderer;
afterEach(() => renderer.dispose());

function scene(kind: LifeAgent["kind"] = "motorbike") {
  const agent: LifeAgent = {
    id: 0,
    kind,
    active: true,
    fade: 1,
    seed: 1,
    x: 0,
    y: 0,
    z: 0,
    rotation: 0,
    speed: 0,
    targetSpeed: 0,
    distance: 0,
    direction: 1,
    edge: 0,
    ending: false,
    transitions: 0,
    junction: -1,
  };
  const sim: LifeSimulation = {
    agents: [agent],
    graph: { enabled: true, nodes: [], edges: [], bounds: [-10, -10, 10, 10] },
    diagnostics: {
      agentCount: 1,
      simulatedSeconds: 0,
      droppedCatchup: 0,
      graphEnabled: true,
      tier: "mid",
      fps: 60,
    },
    get clock() {
      return this.diagnostics.simulatedSeconds;
    },
    update(dt) {
      this.diagnostics.simulatedSeconds += dt;
    },
    dispose() {},
  };
  renderer = createLifeRenderer(sim);
  const layer = (name: string) => renderer.group.getObjectByName(name) as THREE.InstancedMesh;
  const fixed = layer(`life-${kind}-fixed`);
  const matrix = (mesh: THREE.InstancedMesh) => {
    const m = new THREE.Matrix4();
    mesh.getMatrixAt(0, m);
    return m;
  };
  const motion = () =>
    new THREE.Vector3().fromBufferAttribute(fixed.geometry.getAttribute("motion"), 0);
  return { sim, agent, layer, fixed, matrix, motion };
}

it("leans more at higher speed on the same curve and keeps the same pose across sample rates", () => {
  const { sim, agent, fixed, matrix, motion } = scene();
  const curve = (speed: number, steps: number) => {
    const bike = { ...agent, speed };
    sim.agents[0] = bike;
    renderer.update(0);
    const radius = 12;
    for (let i = 1; i <= steps; i++) {
      bike.rotation = (-speed * 0.2 * i) / (steps * radius);
      bike.x = -radius * Math.sin(bike.rotation);
      bike.z = radius * (Math.cos(bike.rotation) - 1);
      renderer.update(0.2 / steps);
    }
    return { roll: matrix(fixed).elements[1], motion: motion() };
  };
  const slow = curve(1.5, 6);
  const fast = curve(3, 6);
  const batched = curve(3, 2);
  expect(slow.roll).toBeLessThan(0);
  expect(fast.roll).toBeLessThan(3 * slow.roll);
  expect(fast.motion.y).toBeCloseTo(slow.motion.y, 6);
  expect(batched.roll).toBeCloseTo(fast.roll, 6);
  expect(batched.motion.distanceTo(fast.motion)).toBeLessThan(1e-6);
});

it("banks into a turn across the heading seam and keeps the lamps on the chassis", () => {
  const { agent, layer, fixed, matrix, motion } = scene();
  agent.rotation = Math.PI - 0.02;
  agent.speed = 3;
  renderer.update(0);
  agent.rotation = -Math.PI + 0.02;
  agent.x = -0.3;
  agent.junction = 7;
  renderer.update(0.1);
  const chassis = matrix(fixed);
  expect(chassis.elements[6]).toBeLessThan(-0.03);
  expect(matrix(layer("life-motorbike"))).toEqual(chassis);
  const headlight = new THREE.Vector3().setFromMatrixPosition(matrix(layer("life-headlamps")));
  const expected = new THREE.Vector3(0, 0.72, 0.675).applyMatrix4(chassis);
  expect(headlight.distanceTo(expected)).toBeLessThan(1e-6);
  expect(motion().y).toBeGreaterThan(0.08);
  expect(motion().y).toBeLessThan(0.2);
  renderer.update(0);
  expect(matrix(fixed)).toEqual(chassis);
});

it("rolls by travelled metres through a junction, stops at rest and clears recycled slots", () => {
  const { agent, sim, motion } = scene();
  renderer.update(0);
  agent.speed = 2.6;
  agent.x = 0.26;
  agent.junction = 2;
  renderer.update(0.1, {}, true);
  agent.x = 0.52;
  agent.junction = -1;
  agent.transitions++;
  agent.edge = 1;
  renderer.update(0.1);
  expect(motion().x).toBeCloseTo(2);
  expect(motion().z).toBe(1);
  agent.speed = 0;
  renderer.update(0.1);
  expect(motion().toArray()).toEqual([2, 0, 0]);
  sim.agents[0] = { ...agent, x: 0.72, rotation: -0.1 };
  renderer.update(0.1);
  expect(motion().toArray()).toEqual([0, 0, 0]);
  const returning = sim.agents[0]!;
  returning.speed = 2;
  returning.x += 0.2;
  renderer.update(0.1);
  expect(motion().x).toBeGreaterThan(0.7);
  returning.fade = 0.05;
  returning.speed = 0;
  renderer.update(0.1);
  expect(motion().toArray()).toEqual([0, 0, 0]);
});

it("drives the pedestrian stride from displacement and plants both feet while waiting", () => {
  const { agent, motion } = scene("pedestrian");
  renderer.update(0);
  agent.x = 0.15;
  agent.speed = 1.5;
  renderer.update(0.1);
  expect(motion().z).toBe(1);
  const stride = motion();
  renderer.update(0);
  expect(motion()).toEqual(stride);
  renderer.update(0.1);
  expect(motion().z).toBe(0);
  expect(motion().x).toBe(stride.x);
});

it("steps around an opposing walker on the clear side and waits for room to return", () => {
  const { agent, motion } = scene("pedestrian");
  const other = { ...agent, id: 1, x: 1 };
  const dt = 1 / 30;
  let occupied = false;
  const passing = createSidewalkPassing([agent, other], 2, dt, (_, _x, z) =>
    z > 0 || (occupied && z > -0.8) ? null : 0,
  );
  let tick = 0;
  const advance = () => passing.advance(agent, 0, ++tick, false);
  for (let i = 0; i < 360; i++) advance();
  expect(agent.z).toBe(0);
  other.rotation = Math.PI;
  renderer.update(0);
  for (let i = 0; i < 15; i++) advance();
  renderer.update(dt);
  expect(agent.z).toBeCloseTo(-0.03);
  expect(motion().z).toBeGreaterThan(0);
  for (let i = 0; i < 32; i++) advance();
  occupied = true;
  for (let i = 0; i < 180; i++) advance();
  expect(agent.z).toBeLessThanOrEqual(-0.8);
  occupied = false;
  for (let i = 0; i < 40; i++) advance();
  expect(agent.z).toBeCloseTo(0);
  expect(advance()).toBe(false);
});

it("compresses the suspension while braking and restores the chassis without replaying paused frames", () => {
  const { agent, fixed, matrix } = scene();
  agent.speed = 3;
  renderer.update(0);
  agent.x += 0.18;
  agent.speed = 1.8;
  renderer.update(0.1);
  const loaded = matrix(fixed).elements[13]!;
  expect(loaded).toBeLessThan(-0.004);
  expect(loaded).toBeGreaterThan(-0.045);
  renderer.update(0);
  expect(matrix(fixed).elements[13]).toBe(loaded);
  agent.speed = 0;
  for (let i = 0; i < 50; i++) renderer.update(1 / 30);
  expect(matrix(fixed).elements[13]).toBeCloseTo(0, 4);
});

it("tracks pavement grade and looks both ways while waiting, with stationary feet", () => {
  const { agent, fixed, motion } = scene("pedestrian");
  renderer.update(0);
  agent.speed = 1;
  agent.x = 0.1;
  agent.y = 0.02;
  renderer.update(0.1);
  expect(fixed.geometry.getAttribute("motion").getW(0)).toBeCloseTo(0.2, 5);
  const planted = motion().x;
  agent.speed = 0;
  const glances = [];
  for (let i = 1; i <= 150; i++) {
    agent.waitTicks = i;
    renderer.update(1 / 30);
    glances.push(motion().y);
  }
  expect(Math.min(...glances)).toBeLessThan(-0.2);
  expect(Math.max(...glances)).toBeGreaterThan(0.2);
  expect(motion().x).toBe(planted);
  expect(motion().z).toBe(0);
});
