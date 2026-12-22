import * as THREE from "three";
import { PLATFORM_HALF_WIDTH, SHELTER } from "@/world/enrichment/boulevard";
import type { FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { resolveOutwardFace, type FaceFrame } from "./focalDetails";

export const SHOP_AWNING_HEIGHT = 2.87;

export function streetCanopies(plan: FocalLandmarks | null) {
  if (!plan) return [];
  const roof = (
    face: FaceFrame,
    width: number,
    from: number,
    to: number,
    y: number,
    along = 0,
  ) => ({
    bounds: new THREE.Vector4(
      face.midX + face.ex * along + (face.nx * (from + to)) / 2,
      face.midZ + face.ez * along + (face.nz * (from + to)) / 2,
      width / 2,
      (to - from) / 2,
    ),
    axis: new THREE.Vector3(face.nx, face.nz, y),
  });
  const covers = plan.boulevard.map(({ face, stop }) =>
    roof(face, PLATFORM_HALF_WIDTH * 2, -1.14, 1.13, SHELTER.deck + 2.82, stop),
  );
  const marquee = resolveOutwardFace(plan.portal.geometry, 1, 0)!;
  covers.push(roof(marquee, marquee.length * 0.95, 0, 1.56, 3.29));
  const store = plan.easternRow.get("building-focal-north-awning")!;
  const awning = resolveOutwardFace(store.parts![0]!.geometry, -1, 0)!;
  covers.push(roof(awning, Math.min(awning.length * 0.88, 6.8), 0.04, 0.88, SHOP_AWNING_HEIGHT));
  return covers;
}

export type StreetCanopy = ReturnType<typeof streetCanopies>[number];

export function leafMaterial(wind?: THREE.Vector2) {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  if (wind) {
    material.onBeforeCompile = (shader) => {
      shader.uniforms["breeze"] = { value: wind };
      shader.vertexShader =
        "uniform vec2 breeze;\n" +
        shader.vertexShader.replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec3 branch = (instanceMatrix * vec4(position, 1.0)).xyz;
          float reach = smoothstep(-0.42, 0.45, position.y) * 0.014;
        #else
          vec3 branch = position;
          float reach = smoothstep(2.6, 8.5, branch.y) * 0.075;
        #endif
        float gust = sin(breeze.x * 1.55 + dot(branch.xz, vec2(0.23, 0.15)));
        float flutter = sin(breeze.x * 3.8 + branch.x * 1.47 - branch.z * 0.93);
        transformed.xz += vec2(1.0, 0.4) * reach * breeze.y * (gust + flutter * 0.26);`,
        );
    };
    material.customProgramCacheKey = () => "street-leaf-wind";
  }
  return material;
}

export function finishAsphalt(material: THREE.MeshStandardMaterial, wet: THREE.IUniform<number>) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms["surfaceWet"] = wet;
    shader.vertexShader =
      "varying vec2 pavement;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
      pavement = (modelMatrix * vec4(position,1.0)).xz;`,
      );
    shader.fragmentShader =
      "varying vec2 pavement; uniform float surfaceWet;\n" +
      shader.fragmentShader.replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
      if (surfaceWet > 0.0) {
        vec2 p = pavement;
        float patchiness = sin(dot(p, vec2(0.76, 0.31))) * sin(dot(p, vec2(-0.61, 1.25)));
        patchiness += 0.39 * sin(p.x * 2.3 - p.y * 2.8) + 0.18 * sin(p.x * 5.9 + p.y * 4.8);
        float film = smoothstep(-0.68, 0.78, patchiness) * surfaceWet;
        roughnessFactor = mix(0.59, 0.16, film);
        diffuseColor.rgb *= mix(0.91, 0.65, film);
        float grazing = 1.0 - abs(normalize(vViewPosition).y);
        diffuseColor.rgb += vec3(0.046, 0.064, 0.083) * film * grazing * grazing;
      }`,
      );
  };
  material.customProgramCacheKey = () => "street-asphalt-film";
}
