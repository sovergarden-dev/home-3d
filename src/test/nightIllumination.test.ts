import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { createAtmosphereLayer } from "@/engine/atmosphere";
import {
  createSurroundingsNightLights,
  createWorldNightWindows,
} from "@/engine/world/nightIllumination";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import { planSurroundings } from "@/world/enrichment/planSurroundings";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";

describe("night illumination and sky dome (Wave 5A)", () => {
  it("mounts non-pickable night building windows inside core radius and toggles cleanly", () => {
    const disposables: Array<{ dispose: () => void }> = [];
    const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const layer = createWorldNightWindows(HOME_NEIGHBORHOOD, massingPlan, disposables);

    expect(layer.group.name).toBe("world-night-windows");
    expect(layer.group.visible).toBe(false);
    expect(layer.group.userData["nonPickable"]).toBe(true);
    const mesh = layer.group.children[0] as THREE.InstancedMesh | undefined;
    expect(mesh).toBeInstanceOf(THREE.InstancedMesh);
    expect(mesh!.count).toBeGreaterThan(20);

    const hits: THREE.Intersection[] = [];
    mesh!.raycast(new THREE.Raycaster(), hits);
    expect(hits).toHaveLength(0);

    layer.setNight(true);
    expect(layer.group.visible).toBe(true);
    const colors = mesh!.instanceColor!;
    const evening = colors.array.slice();
    layer.setNight(true, 120);
    expect(colors.getX(0)).toEqual(evening[0]);
    expect(colors.getX(1)).toBeLessThan(evening[3]! / 4);
    layer.setNight(true, 1200);
    expect(colors.array).toEqual(evening);
    layer.setNight(false);
    expect(layer.group.visible).toBe(false);

    disposables.forEach((d) => d.dispose());
  });

  it("mounts streetlamp bulbs and pools matching street_light props and disposes idempotently", () => {
    const plan = planSurroundings(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, "mid");
    const expectedLamps = plan.props.filter((p) => p.kind === "street_light").length;
    expect(expectedLamps).toBeGreaterThan(0);

    const lights = createSurroundingsNightLights(plan);
    expect(lights.bulbCount).toBe(expectedLamps);
    expect(lights.group.visible).toBe(false);
    expect(lights.group.children).toHaveLength(2);

    lights.setNight(true);
    expect(lights.group.visible).toBe(true);

    const spies = lights.group.children.map((c) => vi.spyOn(c as THREE.InstancedMesh, "dispose"));
    lights.dispose();
    lights.dispose();
    spies.forEach((spy) => expect(spy).toHaveBeenCalledTimes(1));
    expect(lights.group.children).toHaveLength(0);
  });

  it("adds a gradient sky dome without altering warm shader variant counts or leaked state", () => {
    const scene = new THREE.Scene();
    const sky = new THREE.Color("#000000");
    const hemisphere = new THREE.HemisphereLight("#ffffff", "#555555", 1);
    const sun = new THREE.DirectionalLight("#ffffff", 1);
    const moon = new THREE.DirectionalLight("#ffffff", 0);

    const layer = createAtmosphereLayer({
      scene,
      sky,
      hemisphere,
      sun,
      moon,
      onRoadWet: () => {},
      festivalsEnabled: true,
      enabledFestivals: ["normal", "tet", "midautumn"],
      warmFestivals: false,
      floodEnabled: false,
    });

    const dome = layer.group.getObjectByName("atmosphere-sky-dome") as THREE.Mesh | undefined;
    expect(dome).toBeDefined();
    expect(dome!.userData["nonPickable"]).toBe(true);
    const colorAttr = dome!.geometry.getAttribute("color") as THREE.BufferAttribute;
    expect(colorAttr).toBeDefined();

    layer.update({ timeOfDayMinutes: 1065, weather: "sunny", festival: "normal" }, true);
    const snapshotColors = Float32Array.from(colorAttr.array as Float32Array);

    let compiled = 0;
    const renderer = { compile: () => (compiled += 1) } as unknown as THREE.WebGLRenderer;
    expect(layer.warm(renderer, new THREE.PerspectiveCamera())).toBe(6);
    expect(compiled).toBe(6);
    expect(Float32Array.from(colorAttr.array as Float32Array)).toEqual(snapshotColors);

    layer.dispose();
  });
});
