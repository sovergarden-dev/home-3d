import type { DirectionalLightShadow } from "three";

export function updateSunShadowProjection(shadow: DirectionalLightShadow): void {
  const { camera, mapSize } = shadow;
  camera.updateProjectionMatrix();
  const width = (camera.right - camera.left) / mapSize.width;
  const height = (camera.top - camera.bottom) / mapSize.height;
  // A receiver can be half a diagonal away from the depth sample on a grazing roof or wall.
  shadow.normalBias = Math.hypot(width, height) / 2;
  shadow.bias = (-0.06 * Math.min(width, height)) / (camera.far - camera.near);
}
