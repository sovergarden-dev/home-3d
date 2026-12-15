import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { updateSunShadowProjection } from "./sunShadow";

describe("sun shadow projection", () => {
  it("covers the depth error at the corner of a shadow texel on a sloping receiver", () => {
    const light = new THREE.DirectionalLight();
    const shadow = light.shadow;
    const camera = shadow.camera;
    Object.assign(camera, { left: -380, right: 380, bottom: -380, top: 380, near: 1, far: 818 });
    shadow.mapSize.set(512, 512);
    updateSunShadowProjection(shadow);

    const halfTexel = (camera.right - camera.left) / (2 * shadow.mapSize.x);
    const depthOffset = -shadow.bias * (camera.far - camera.near);
    for (const cosine of [0.15, 0.42, 0.75, 1]) {
      const sine = Math.sqrt(1 - cosine * cosine);
      const error = Math.hypot(halfTexel, halfTexel) * sine;
      expect(shadow.normalBias + cosine * depthOffset).toBeGreaterThanOrEqual(error);
    }
    expect(shadow.normalBias).toBeLessThan(2 * halfTexel);
    expect(depthOffset).toBeLessThan(halfTexel);
    expect(camera.projectionMatrix.elements[0]).toBeCloseTo(2 / (camera.right - camera.left));
  });

  it("uses the active frustum in both dimensions and rebalances depth when the world changes", () => {
    const shadow = new THREE.DirectionalLight().shadow;
    Object.assign(shadow.camera, {
      left: -80,
      right: 80,
      bottom: -120,
      top: 120,
      near: 1,
      far: 401,
    });
    shadow.mapSize.set(1024, 512);
    updateSunShadowProjection(shadow);
    const offset = shadow.normalBias;
    const depth = shadow.bias;
    expect(offset).toBeCloseTo(Math.hypot(160 / 1024, 240 / 512) / 2);
    expect(depth).toBeLessThan(0);

    shadow.mapSize.multiplyScalar(2);
    shadow.camera.far = 801;
    updateSunShadowProjection(shadow);
    expect(shadow.normalBias).toBeCloseTo(offset / 2);
    expect(shadow.bias).toBeCloseTo(depth / 4, 8);
    expect(shadow.mapSize.toArray()).toEqual([2048, 1024]);
  });
});
