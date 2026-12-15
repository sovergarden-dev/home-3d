import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { withStableLighting } from "./lightingPass";

describe("scene lighting programs", () => {
  it("keeps a single fog and light configuration across clear, foggy and moonlit passes", () => {
    const scene = new THREE.Scene();
    const sun = new THREE.DirectionalLight();
    const moon = new THREE.DirectionalLight();
    scene.add(sun, moon);
    const haze = new THREE.FogExp2(0x8899aa, 0.002);
    const programs = new Set<string>();

    for (const fog of [null, haze]) {
      const expectedDensity = fog?.density ?? 0;
      for (const visible of [false, true]) {
        scene.fog = fog;
        moon.visible = visible;
        moon.intensity = 0.4;
        withStableLighting(scene, moon, () => {
          const lights: number[] = [];
          scene.traverseVisible((object) => {
            if (object instanceof THREE.DirectionalLight) lights.push(object.intensity);
          });
          programs.add(`${scene.fog?.constructor.name}:${lights.length}`);
          expect(lights).toEqual([sun.intensity, visible ? 0.4 : 0]);
          expect(scene.fog).toBeInstanceOf(THREE.FogExp2);
          expect((scene.fog as THREE.FogExp2).density).toBe(expectedDensity);
          if (fog) expect(scene.fog).toBe(fog);
        });
        expect(scene.fog).toBe(fog);
        if (fog) expect(fog.density).toBe(expectedDensity);
        expect(moon.visible).toBe(visible);
        expect(moon.intensity).toBe(0.4);
      }
    }
    expect(programs.size).toBe(1);
  });

  it("restores the original scene if the renderer throws", () => {
    const scene = new THREE.Scene();
    const moon = new THREE.DirectionalLight();
    moon.visible = false;
    const intensity = moon.intensity;
    const failure = new Error("Context lost during compilation");

    expect(() =>
      withStableLighting(scene, moon, () => {
        throw failure;
      }),
    ).toThrow(failure);

    expect(scene.fog).toBeNull();
    expect(moon.visible).toBe(false);
    expect(moon.intensity).toBe(intensity);
  });
});
