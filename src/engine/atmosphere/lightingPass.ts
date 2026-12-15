import { FogExp2, type DirectionalLight, type Scene, type WebGLRenderer } from "three";

const clearAir = new FogExp2(0, 0);

// Three.js keys shader programs by fog type and visible light count, independent of intensity.
function runLightingPass<T, Target, View>(
  scene: Scene,
  moon: DirectionalLight,
  draw: (target: Target, camera: View) => T,
  target: Target,
  camera: View,
): T {
  const fog = scene.fog;
  const visible = moon.visible;
  const intensity = moon.intensity;
  if (fog === null) scene.fog = clearAir;
  if (!visible) {
    moon.intensity = 0;
    moon.visible = true;
  }

  try {
    return draw(target, camera);
  } finally {
    scene.fog = fog;
    moon.visible = visible;
    moon.intensity = intensity;
  }
}

export function withStableLighting<T>(scene: Scene, moon: DirectionalLight, draw: () => T): T {
  return runLightingPass(scene, moon, draw, undefined, undefined);
}

type LightingRenderer = Pick<WebGLRenderer, "compile" | "render">;

export function createLightingPasses(
  renderer: LightingRenderer,
  scene: Scene,
  moon: DirectionalLight,
): LightingRenderer {
  const render = renderer.render.bind(renderer);
  return {
    compile: (target, camera, targetScene) =>
      withStableLighting(scene, moon, () => renderer.compile(target, camera, targetScene)),
    render: (target, camera) => runLightingPass(scene, moon, render, target, camera),
  };
}
