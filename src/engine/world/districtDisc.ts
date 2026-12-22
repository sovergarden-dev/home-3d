import * as THREE from "three";
import { SITE_CONFIG } from "@/config/site";
import { createCloudBank } from "../atmosphere/cloudBank";
import { polygonsOf, surfaceBounds } from "@/world/geometry";
import type { Position2, SurfaceGeometry } from "@/world/schema";
import { segmentIntervalsInPolygon } from "./streetStyling";
import { wallFrame, type HouseGeometry } from "./houseGeometry";

export const DISTRICT_RADIUS = SITE_CONFIG.districtRadius;
export const RIM_SEGMENTS = 256;
export const DISTRICT_ORBIT_LIMIT = 780;

const rimPoints = Array.from({ length: RIM_SEGMENTS }, (_, i): Position2 => {
  const angle = (i * 2 * Math.PI) / RIM_SEGMENTS;
  return [DISTRICT_RADIUS * Math.cos(angle), DISTRICT_RADIUS * Math.sin(angle)];
});

export function closeDistrictSection(
  builder: HouseGeometry,
  surface: SurfaceGeometry,
  base: number,
  height: number,
  color: string,
) {
  const { minX, maxX, minZ, maxZ } = surfaceBounds(surface);
  const farX = Math.max(Math.abs(minX), Math.abs(maxX));
  const farZ = Math.max(Math.abs(minZ), Math.abs(maxZ));
  if (farX * farX + farZ * farZ < DISTRICT_RADIUS ** 2) return;
  for (let index = 0; index < RIM_SEGMENTS; index++) {
    const a = rimPoints[index]!;
    const b = rimPoints[(index + 1) % RIM_SEGMENTS]!;
    if (
      Math.max(a[0], b[0]) < minX ||
      Math.min(a[0], b[0]) > maxX ||
      Math.max(a[1], b[1]) < minZ ||
      Math.min(a[1], b[1]) > maxZ
    )
      continue;
    const wall = wallFrame(a, b, 1)!;
    for (const polygon of polygonsOf(surface)) {
      for (const [start, end] of segmentIntervalsInPolygon(a, b, polygon)) {
        builder.addWallPanel(
          wall,
          ((start + end) * wall.length) / 2,
          base,
          (end - start) * wall.length,
          height,
          0,
          "paint",
          color,
        );
      }
    }
  }
}

export function fitDistrictZoom(fov: number, aspect: number, distance: number) {
  const halfAngle = THREE.MathUtils.degToRad(fov / 2);
  const projected = DISTRICT_RADIUS / Math.sqrt(DISTRICT_ORBIT_LIMIT ** 2 - DISTRICT_RADIUS ** 2);
  const full = (0.89 * Math.tan(halfAngle) * Math.min(aspect, 1.07)) / projected;
  return THREE.MathUtils.lerp(
    1,
    full,
    THREE.MathUtils.smoothstep(distance, 360, DISTRICT_ORBIT_LIMIT),
  );
}

export function frameDistrict(
  camera: THREE.PerspectiveCamera,
  target: THREE.Vector3,
  distance: number,
) {
  const zoom = fitDistrictZoom(camera.fov, camera.aspect, distance);
  if (distance <= 360) {
    if (camera.zoom !== 1 || camera.view?.enabled) {
      camera.zoom = 1;
      camera.clearViewOffset();
    }
    return;
  }
  const sin = (camera.position.y - target.y) / distance;
  const cos = Math.sqrt(Math.max(0, 1 - sin * sin));
  const r = DISTRICT_RADIUS / distance;
  const focalLength = zoom / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  // The near rim projects farther below the orbit target than the far rim projects above it.
  const offset =
    (focalLength *
      ((r * r * sin * cos) / (1 - r * r * cos * cos) + (12 * cos) / distance) *
      THREE.MathUtils.smoothstep(distance, 360, DISTRICT_ORBIT_LIMIT)) /
    2;
  if (
    camera.zoom === zoom &&
    camera.view?.enabled &&
    camera.view.offsetY === offset &&
    camera.view.fullWidth === camera.aspect
  )
    return;
  camera.zoom = zoom;
  camera.setViewOffset(camera.aspect, 1, 0, offset, camera.aspect, 1);
}

function makeRim() {
  const profile: [number, number, number][] = [
    [0, -30, 0x26343d],
    [DISTRICT_RADIUS - 7, -30, 0x293943],
    [DISTRICT_RADIUS - 3, -26, 0x394e55],
    [DISTRICT_RADIUS - 3, -24.5, 0x35454c],
    [DISTRICT_RADIUS - 2, -24, 0x9e8b6c],
    [DISTRICT_RADIUS - 2, -23.2, 0x8a755d],
    [DISTRICT_RADIUS - 2.5, -22.8, 0x303f43],
    [DISTRICT_RADIUS - 2.5, -19, 0x415961],
    [DISTRICT_RADIUS - 1, -18.5, 0xb9a68b],
    [DISTRICT_RADIUS - 1, -17.5, 0x947450],
    [DISTRICT_RADIUS, -17, 0x8b6752],
    [DISTRICT_RADIUS, -11, 0xb18b6f],
    [DISTRICT_RADIUS, -10, 0x81604e],
    [DISTRICT_RADIUS, -8, 0xb79270],
    [DISTRICT_RADIUS, -3, 0xd0ae8b],
    [DISTRICT_RADIUS, -2, 0x777469],
    [DISTRICT_RADIUS, -0.6, 0x77776f],
    [DISTRICT_RADIUS, 0, 0xd0c9b7],
  ];
  const geometry = new THREE.LatheGeometry(
    profile.map(([r, y]) => new THREE.Vector2(r, y)),
    RIM_SEGMENTS,
  );
  const vertex = geometry.getAttribute("position");
  const colors = new Float32Array(vertex.count * 3);
  const tone = new THREE.Color();
  for (let i = 0; i < vertex.count; i++) {
    const [, y, color] = profile[i % profile.length]!;
    const theta = Math.atan2(vertex.getX(i), vertex.getZ(i));
    const grain = Math.sin(theta * 9 + y * 0.17) + 0.38 * Math.sin(theta * 25 + y);
    if (y < -3 && y > -17) vertex.setY(i, y + 0.62 * grain);
    tone
      .setHex(color)
      .multiplyScalar(1 + grain * 0.07)
      .toArray(colors, i * 3);
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: true }));
  mesh.name = "district-cutaway";
  mesh.userData["nonPickable"] = true;
  return mesh;
}

function clipMaterial(material: THREE.Material, radiusSquared: THREE.IUniform<number>) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    shader.uniforms["districtRadiusSquared"] = radiusSquared;
    const projection =
      this instanceof THREE.SpriteMaterial
        ? "gl_Position = projectionMatrix * mvPosition;"
        : "#include <project_vertex>";
    const varying = "varying vec2 vDistrictOffset;\n";
    shader.vertexShader =
      varying +
      shader.vertexShader.replace(
        projection,
        projection +
          "\nvDistrictOffset = (mvPosition.xyz * mat3(viewMatrix) + cameraPosition).xz;\n",
      );
    shader.fragmentShader =
      varying +
      "uniform float districtRadiusSquared;\n" +
      shader.fragmentShader.replace(
        /void\s+main\s*\(\s*\)\s*\{/,
        `void main() {
        if (dot(vDistrictOffset, vDistrictOffset) > districtRadiusSquared) discard;`,
      );
  };
  material.customProgramCacheKey = () => key + ":district-cut";
  material.needsUpdate = true;
}

export function createDistrictDisc(sky: THREE.Color) {
  const clipped = new WeakSet<THREE.Material>();
  const radiusSquared = { value: 0 };
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  clipMaterial(depth, radiusSquared);
  function clip(material: THREE.Material) {
    if (clipped.has(material) || material instanceof THREE.ShaderMaterial) return;
    clipped.add(material);
    clipMaterial(material, radiusSquared);
  }
  function clipObject(object: THREE.Object3D) {
    if (!(
      object instanceof THREE.Mesh ||
      object instanceof THREE.Line ||
      object instanceof THREE.Sprite ||
      object instanceof THREE.Points
    ))
      return;
    if (Array.isArray(object.material)) object.material.forEach(clip);
    else clip(object.material);
    if (object.castShadow && !object.customDepthMaterial) object.customDepthMaterial = depth;
  }
  const group = new THREE.Group();
  group.name = "neighborhood-disk";
  group.userData["nonPickable"] = true;
  const rim = makeRim();
  const clouds = createCloudBank(sky, DISTRICT_RADIUS);
  group.add(rim, clouds.mesh);
  group.visible = false;
  return {
    group,
    setActive(enabled: boolean) {
      group.visible = enabled;
      radiusSquared.value = enabled ? DISTRICT_RADIUS ** 2 : 1e16;
    },
    clip(root: THREE.Object3D) {
      if (group.visible) root.traverse(clipObject);
    },
    prepare(camera: THREE.Camera, atmosphere: boolean, time: number) {
      clouds.mesh.visible =
        group.visible && atmosphere && camera instanceof THREE.PerspectiveCamera;
      clouds.time.value = time;
    },
    dispose() {
      group.removeFromParent();
      rim.geometry.dispose();
      rim.material.dispose();
      depth.dispose();
      clouds.dispose();
      group.clear();
    },
  };
}
