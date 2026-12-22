import * as THREE from "three";
import { SITE_CONFIG } from "@/config/site";
import { AXLES } from "../life/dimensions";
import type { LifeAgent } from "../life/simulation";

export const rainVertexShader = /* glsl */ `
attribute vec4 aStreak;
uniform float time, windX, windZ, boxHeight, boxSpan, intensity;
uniform vec4 coverBounds[4];
uniform vec3 coverAxis[4];
uniform int coverCount;
varying float vAlpha;

void main() {
  float h = mod(position.y - time * aStreak.y, boxHeight);
  vec2 wind = vec2(windX, windZ);
  vec2 ground = mod(position.xz + time * wind + boxSpan * 0.5, boxSpan) - boxSpan * 0.5;
  vec3 vel = normalize(vec3(-windX, aStreak.y, -windZ));
  vec3 local = vec3(ground.x, h, ground.y) + vel * aStreak.z * aStreak.x * mix(0.85, 1.3, intensity);
  vec3 drop = (modelMatrix * vec4(local, 1.0)).xyz;
  float cover = 1.0;
  for (int i = 0; i < 4; i++) {
    if (i >= coverCount) break;
    vec3 roof = coverAxis[i];
    if (drop.y >= roof.z) continue;
    vec2 delta = drop.xz - coverBounds[i].xy - wind * ((roof.z - drop.y) / aStreak.y);
    vec2 distanceToEdge = abs(vec2(dot(delta, vec2(roof.y, -roof.x)), dot(delta, roof.xy))) - coverBounds[i].zw;
    cover = min(cover, smoothstep(-0.04, 0.09, max(distanceToEdge.x, distanceToEdge.y)));
  }
  vec4 mvPosition = viewMatrix * vec4(drop, 1.0);
  float heightFade = smoothstep(0.0, 1.6, h) * (1.0 - smoothstep(boxHeight - 4.0, boxHeight, h));
  float distanceFade = 1.0 - smoothstep(140.0, 320.0, -mvPosition.z);
  vAlpha = aStreak.w * heightFade * distanceFade * mix(1.0, 0.25, aStreak.x) * cover;
  gl_Position = projectionMatrix * mvPosition;
}
`;

type RoadUser = Pick<
  LifeAgent,
  "kind" | "active" | "fade" | "speed" | "x" | "y" | "z" | "rotation"
>;

export function createTireTracks(capacity: number) {
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    vertexShader: `
      varying vec2 vUv;
      varying float visibility;
      void main() {
        vUv = uv;
        vec4 view = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        visibility = 1.0 - smoothstep(25.0, 55.0, -view.z);
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: `
      varying vec2 vUv;
      varying float visibility;
      void main() {
        float edge = abs(vUv.x - 0.5) * 2.0;
        float track = 0.35 + 0.21 * vUv.y;
        float foam = 1.0 - smoothstep(0.015, 0.17, abs(edge - track));
        float wet = 1.0 - smoothstep(track, 1.0, edge);
        float fade = visibility * (1.0 - vUv.y) * smoothstep(0.0, 0.08, vUv.y);
        gl_FragColor = vec4(mix(vec3(0.06, 0.11, 0.14), vec3(0.74, 0.86, 0.9), foam), fade * wet * 0.24);
      }`,
  });
  const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(), material, capacity);
  mesh.name = "wet-tire-tracks";
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;
  mesh.raycast = () => {};
  mesh.count = 0;
  const transform = new THREE.Matrix4();
  function sync(
    agents: readonly RoadUser[] | undefined,
    camera: THREE.Vector3,
    origin: THREE.Vector3,
    circular: boolean,
  ) {
    mesh.count = 0;
    if (!agents || !mesh.visible) return;
    for (let i = 0; i < agents.length; i++) {
      const agent = agents[i]!;
      if (!agent.active || agent.speed < 0.8 || agent.fade < 0.9) continue;
      const kind = agent.kind;
      if (kind !== "motorbike" && kind !== "car" && kind !== "bus") continue;
      if ((camera.x - agent.x) ** 2 + (camera.z - agent.z) ** 2 > 55 * 55) continue;
      const axle = AXLES[kind];
      if (mesh.count + axle.offsets.length > capacity) break;
      const length = Math.min(2.5, 0.47 * agent.speed);
      const width = axle.width * 2.65;
      const c = Math.cos(agent.rotation);
      const s = Math.sin(agent.rotation);
      const back = axle.rear - length / 2;
      const x = agent.x - origin.x + c * back;
      const z = agent.z - origin.z + s * back;
      if (
        circular &&
        x * x + z * z >
          (SITE_CONFIG.districtRadius - length / 2 - width / 2 - Math.abs(axle.offsets[0])) ** 2
      )
        continue;
      for (let side = 0; side < axle.offsets.length; side++) {
        const offset = axle.offsets[side]!;
        transform.set(
          s * width,
          -c * length,
          0,
          x + s * offset,
          0,
          0,
          1,
          agent.y - origin.y + 0.015,
          -c * width,
          -s * length,
          0,
          z - c * offset,
          0,
          0,
          0,
          1,
        );
        mesh.setMatrixAt(mesh.count++, transform);
      }
    }
    if (mesh.count > 0) mesh.instanceMatrix.needsUpdate = true;
  }
  return { mesh, sync };
}
