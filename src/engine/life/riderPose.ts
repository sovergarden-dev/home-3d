import * as THREE from "three";
import type { LifeAgent } from "./simulation";
import { AXLES } from "./dimensions";

export const WHEEL_RADIUS = 0.26;
export const { width: TIRE_WIDTH, front: FRONT_AXLE, rear: REAR_AXLE } = AXLES.motorbike;
export const HANDLEBAR = 0.48;
const WHEELBASE = FRONT_AXLE - REAR_AXLE;
// Keep the grips inside the collision envelope when leaning.
const MAX_BANK = 0.11;
const STRIDE = 0.88;
const TAU = 2 * Math.PI;

export class TravelPose {
  private owner: LifeAgent | undefined;
  private clock = 0;
  private x = 0;
  private y = 0;
  private speed = 0;
  private z = 0;
  private heading = 0;
  phase = 0;
  steer = 0;
  roll = 0;
  moving = 0;
  grade = 0;
  compression = 0;
  glance = 0;

  sample(agent: LifeAgent, clock: number) {
    const dt = clock - this.clock;
    const chord = Math.hypot(agent.x - this.x, agent.z - this.z);
    const bike = agent.kind === "motorbike";
    // A portal can reuse the same object. Normal travel is capped at 0.233 m per 1/30 s tick.
    if (
      this.owner !== agent ||
      !agent.active ||
      agent.fade <= 0.05 ||
      dt < 0 ||
      chord > 7 * dt + 0.001
    ) {
      this.phase = bike ? 0 : (agent.seed % 100) * 0.01 * TAU;
      this.roll = this.steer = 0;
      this.compression = this.grade = this.glance = 0;
      this.moving = THREE.MathUtils.smoothstep(agent.speed, 0, 1);
    } else if (dt > 0) {
      const delta = agent.rotation - this.heading;
      const turn = bike && delta !== 0 ? Math.atan2(Math.sin(delta), Math.cos(delta)) : 0;
      const arc = bike && Math.abs(turn) > 1e-5 ? (chord * turn) / (2 * Math.sin(turn / 2)) : chord;
      const speed = bike ? Math.min(agent.speed, arc / dt) : arc / dt;
      this.moving = THREE.MathUtils.smoothstep(speed, 0, 1);
      this.phase = (this.phase + arc * (bike ? 1 / WHEEL_RADIUS : TAU / STRIDE)) % TAU;
      if (bike) {
        const curvature = arc > 1e-5 ? turn / arc : 0;
        const response = 1 - Math.exp(-10 * dt);
        const steer = THREE.MathUtils.clamp(Math.atan(WHEELBASE * curvature), -0.5, 0.5);
        const roll = THREE.MathUtils.clamp(
          Math.atan((speed * speed * curvature) / 9.81),
          -MAX_BANK,
          MAX_BANK,
        );
        this.steer += (steer - this.steer) * response;
        this.roll += (roll - this.roll) * response;
        if (speed === 0) this.steer = this.roll = 0;
        const braking = THREE.MathUtils.clamp((this.speed - agent.speed) / dt, 0, 4);
        const load = braking * 0.008 + Math.min(Math.abs(agent.y - this.y), 0.012);
        this.compression += (load - this.compression) * (1 - Math.exp(-13 * dt));
      } else {
        if (chord > 0.0001)
          this.grade = THREE.MathUtils.clamp((agent.y - this.y) / chord, -0.25, 0.25);
        const waiting = THREE.MathUtils.smoothstep(agent.waitTicks ?? 0, 4, 16);
        const scan = Math.sin(clock * 2.5 + (agent.seed % 23));
        this.glance = 0.56 * scan * waiting * (1 - this.moving);
      }
    }
    this.owner = agent.active ? agent : undefined;
    this.clock = clock;
    this.x = agent.x;
    this.y = agent.y;
    this.speed = agent.speed;
    this.z = agent.z;
    this.heading = agent.rotation;
  }
}

export const Joint = {
  fixed: 0,
  frontTire: 1,
  frontSpoke: 2,
  rearSpoke: 3,
  handlebar: 4,
  riderArm: 5,
  riderThigh: 6,
  riderShin: 7,
  walkThigh: 8,
  walkShin: 9,
  walkArm: 10,
  walkHead: 11,
  walkFoot: 12,
  riderFoot: 13,
  rearTire: 14,
  fork: 15,
} as const;

export function joint(part: THREE.BufferGeometry, id: number) {
  const ids = new Uint8Array(part.getAttribute("position").count).fill(id);
  part.setAttribute("joint", new THREE.BufferAttribute(ids, 1));
  return part;
}

// Local +Z is forward. The two fixed-colour batches share an articulated vertex stage.
const poseShader = /* glsl */ `
attribute float joint;
attribute vec4 motion;

mat2 turnPlane(float angle) {
  float c = cos(angle), s = sin(angle);
  return mat2(c, s, -s, c);
}

void applyPose(inout vec3 p, inout vec3 n) {
  if (joint == 0.0) return;
  if (joint == ${Joint.walkHead}.0) {
    mat2 turn = turnPlane(motion.y);
    p.xz = turn * p.xz;
    n.xz = turn * n.xz;
    return;
  }
  if (joint == ${Joint.rearTire}.0) {
    p.y += motion.w;
    return;
  }
  if (joint == ${Joint.fork}.0) {
    p.y += motion.w * (1.0 - smoothstep(${WHEEL_RADIUS}, 0.78, p.y));
    mat2 steer = turnPlane(motion.y);
    vec2 pivot = vec2(0.0, ${FRONT_AXLE});
    p.xz = pivot + steer * (p.xz - pivot);
    n.xz = steer * n.xz;
    return;
  }
  if (joint <= ${Joint.rearSpoke}.0) {
    bool front = joint != ${Joint.rearSpoke}.0;
    vec3 axle = vec3(0.0, ${WHEEL_RADIUS}, front ? ${FRONT_AXLE} : ${REAR_AXLE});
    p -= axle;
    if (joint != ${Joint.frontTire}.0) {
      mat2 spin = turnPlane(motion.x);
      p.yz = spin * p.yz;
      n.yz = spin * n.yz;
    }
    if (front) {
      mat2 steer = turnPlane(motion.y);
      p.xz = steer * p.xz;
      n.xz = steer * n.xz;
    }
    p += axle;
    p.y += motion.w;
  } else if (joint <= ${Joint.riderArm}.0) {
    mat2 steer = turnPlane(motion.y);
    vec2 pivot = vec2(0.0, ${HANDLEBAR});
    if (joint == ${Joint.handlebar}.0 || p.z > 0.3) {
      p.xz = pivot + steer * (p.xz - pivot);
      n.xz = steer * n.xz;
    }
  } else {
    float side = sign(p.x);
    float cycle = fract(motion.x / 6.28318530718 + (side < 0.0 ? 0.5 : 0.0));
    float swingPhase = max(0.0, 2.0 * cycle - 1.0);
    float stride = motion.z * (cycle < 0.5 ? 1.0 - 4.0 * cycle : 2.0 * smoothstep(0.0, 1.0, swingPhase) - 1.0);
    if (joint == ${Joint.walkArm}.0) {
      mat2 swing = turnPlane(0.32 * stride);
      p.yz = swing * (p.yz - vec2(1.29, 0.0)) + vec2(1.29, 0.0);
      n.yz = swing * n.yz;
      return;
    }
    bool rider = joint <= ${Joint.riderShin}.0 || joint == ${Joint.riderFoot}.0;
    float lift = rider ? (side < 0.0 ? motion.z : 1.0) : motion.z * sin(swingPhase * 3.14159265359);
    vec2 hip = vec2(rider ? 0.8 : mix(0.837, 0.8, motion.z), rider ? -0.06 : 0.0);
    float reach = stride * ${STRIDE * 0.25};
    vec2 ankle = rider ? vec2(0.065 + 0.27 * lift + motion.w * (1.0 - lift), 0.06 * lift)
                       : vec2(0.07 + 0.105 * lift + reach * motion.w, reach);
    if (joint == ${Joint.walkFoot}.0 || joint == ${Joint.riderFoot}.0) {
      float slope = rider ? 0.0 : atan(motion.w) - 0.2 * lift;
      mat2 plant = turnPlane(-slope);
      p.yz = ankle + plant * (p.yz - vec2(rider ? 0.065 : 0.07, 0.0));
      n.yz = plant * n.yz;
      return;
    }
    vec2 span = hip - ankle;
    vec2 forward = normalize(vec2(-span.y, span.x));
    float boneLength = rider ? 0.382 : 0.385;
    vec2 knee = (hip + ankle) * 0.5 + forward * sqrt(max(0.0, boneLength * boneLength - dot(span, span) * 0.25));
    bool thigh = joint == ${Joint.riderThigh}.0 || joint == ${Joint.walkThigh}.0;
    vec2 axis = normalize(thigh ? hip - knee : knee - ankle);
    mat2 bend = mat2(axis, vec2(-axis.y, axis.x));
    n.yz = bend * n.yz;
    vec2 center = thigh ? (p.y > 0.6 ? hip : knee) : (p.y > 0.2 ? knee : ankle);
    float cap = thigh ? p.y - clamp(p.y, 0.4, 0.8) : 0.0;
    p.yz = center + bend * vec2(cap, p.z);
  }
}
`;

export function createPoseMaterial() {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      poseShader +
      shader.vertexShader
        .replace(
          "#include <beginnormal_vertex>",
          `#include <beginnormal_vertex>
        vec3 posedPosition = position;
        applyPose(posedPosition, objectNormal);`,
        )
        .replace("#include <begin_vertex>", "vec3 transformed = posedPosition;");
  };
  material.customProgramCacheKey = () => "life-articulated";
  return material;
}
