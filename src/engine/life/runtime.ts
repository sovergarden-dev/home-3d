import * as THREE from "three";
import type { MassingPlan } from "@/world/enrichment/planMassing";
import { estimatedStreetSolids } from "@/world/enrichment/focalLandmarks";
import type { WorldData } from "@/world/schema";
import { useAppStore } from "@/state/appStore";
import {
  createLifeSimulation,
  type LifeGenerationProfile,
  type LifeSettings,
  type LifeTier,
} from "./simulation";
import { LIFE_DIMENSIONS } from "./dimensions";
import { createLifeRenderer } from "./rendering";
import { createPovController } from "./pov";
import type { TrafficObstacle } from "./collision";
import { isConfidenceVisible } from "@/world/featureSelection";
import { updateLifeStatus } from "./session";

/** Owns a presentation layer, not the source world. Driven only by demoScene's RAF. */
export function createLifeRuntime(options: {
  world: WorldData;
  camera: THREE.PerspectiveCamera;
  canvas: HTMLCanvasElement;
  target: THREE.Vector3;
  reducedMotion: boolean | (() => boolean);
  isInputBlocked?: (() => boolean) | undefined;
  tier?: LifeTier | undefined;
  profile?: LifeGenerationProfile | undefined;
  massingPlan?: MassingPlan | null | undefined;
  invalidate: () => void;
}) {
  const simulation = createLifeSimulation(
    options.world,
    90421,
    options.profile,
    options.massingPlan,
    options.tier,
  );
  let disposed = false;
  let transitioning = false;
  let currentTier: LifeTier = options.tier ?? "mid";
  let manualReducedMotion =
    typeof options.reducedMotion === "function" ? options.reducedMotion() : options.reducedMotion;
  const isReducedMotion = () =>
    typeof options.reducedMotion === "function" ? options.reducedMotion() : manualReducedMotion;
  const obstaclePool = Array.from({ length: 2000 }, () => ({
    minY: 0,
    maxY: 0,
    vehicle: { cos: 0, sin: 0, halfLength: 0, halfWidth: 0 },
    minX: 0,
    maxX: 0,
    minZ: 0,
    maxZ: 0,
  }));
  const hiddenVehicles = new Uint8Array(obstaclePool.length);
  const rendering = createLifeRenderer(simulation, options.tier, hiddenVehicles);
  const obstacles: TrafficObstacle[] = [];
  const pov = createPovController({
    dynamicObstacles: obstacles,
    camera: options.camera,
    canvas: options.canvas,
    world: options.world,
    orbitTarget: options.target,
    reducedMotion: isReducedMotion,
    onOrientationChange: (orientation) => updateLifeStatus({ orientation }),
    isInputBlocked: options.isInputBlocked,
    onInvalidate: options.invalidate,
    onStateChange(mode) {
      if (
        !mode &&
        !disposed &&
        !transitioning &&
        ["walk", "ride"].includes(useAppStore.getState().viewMode)
      )
        useAppStore.getState().setViewMode("diorama");
      options.invalidate();
    },
  });
  const streetObstacles = estimatedStreetSolids(
    options.world,
    options.massingPlan ?? options.profile?.massingPlan,
  );
  const settings: LifeSettings = {};
  const cpu = new Float64Array(600);
  const sortedCpu = new Float64Array(600);
  const metricSnapshot = {
    ...simulation.diagnostics,
    renderedAgentCount: 0,
    cpuSamples: 0,
    cpuP50Ms: 0,
    cpuP95Ms: 0,
  };
  const endedStatus = { rideEnded: false };
  let cpuIndex = 0,
    cpuCount = 0;
  updateLifeStatus({
    rideEnded: false,
    graphReady: simulation.graph.enabled,
    reason: simulation.graph.disabledReason ?? null,
  });
  function syncRideStatus() {
    const { rideEnded } = pov.diagnostics();
    if (endedStatus.rideEnded !== rideEnded) {
      endedStatus.rideEnded = rideEnded;
      updateLifeStatus(endedStatus);
    }
  }
  function configure() {
    const state = useAppStore.getState();
    settings.speed = isReducedMotion() ? 0 : state.timeSpeed;
    settings.visible = state.lifeEnabled && state.viewMode !== "topdown" && !document.hidden;
    settings.tier = currentTier;
    settings.hour = state.timeOfDayMinutes / 60;
    settings.weather =
      state.realWeatherEnabled && state.realWeatherKind ? state.realWeatherKind : state.weather;
    settings.festival = state.festival;
    settings.floodLevel = state.floodLevel;
    const inspecting = isConfidenceVisible();
    if (streetObstacles.length && settings.hideEstimatedSidewalks !== inspecting) {
      pov.setObstacles([], inspecting ? [] : streetObstacles);
    }
    settings.hideEstimatedSidewalks = inspecting;
    // The same density setting is presentation-only and never edits the package.
    (settings as LifeSettings & { density: number }).density = state.lifeDensity;
    rendering.setDiorama(state.viewMode === "diorama");
    rendering.setVisible(Boolean(settings.visible));
  }
  return {
    group: rendering.group,
    simulation,
    pov,
    syncRender() {
      if (disposed) return;
      rendering.syncMatrices();
    },
    configure,
    setTier(tier: LifeTier) {
      currentTier = tier;
      configure();
    },
    setReducedMotion(next: boolean) {
      manualReducedMotion = next;
      configure();
    },
    setMode(mode: "walk" | "ride" | null) {
      configure();
      transitioning = true;
      pov.setMode(mode);
      transitioning = false;
      syncRideStatus();
    },
    update(dt: number, fps?: number, deferMatrixSync = false) {
      if (disposed) return;
      configure();
      if (fps !== undefined) settings.fps = fps;
      const started = performance.now();
      const state = useAppStore.getState();
      const riding = state.viewMode === "ride";
      const frozenRide = riding && isReducedMotion();
      hiddenVehicles.fill(0);
      rendering.update(dt, settings, deferMatrixSync || frozenRide);
      cpu[cpuIndex] = performance.now() - started;
      cpuIndex = (cpuIndex + 1) % cpu.length;
      cpuCount = Math.min(cpu.length, cpuCount + 1);
      let count = 0;
      if (settings.visible)
        for (const agent of simulation.agents) {
          if (
            !agent.active ||
            agent.fade < 0.05 ||
            (agent.kind !== "motorbike" &&
              agent.kind !== "car" &&
              agent.kind !== "bus" &&
              agent.kind !== "tricycle" &&
              agent.kind !== "bicycle")
          )
            continue;
          const dims = LIFE_DIMENSIONS[agent.kind];
          const box = obstaclePool[count]!;
          const { vehicle } = box;
          vehicle.halfLength = dims.povBoxHalfLength * agent.fade;
          vehicle.halfWidth = dims.povBoxHalfWidth * agent.fade;
          vehicle.cos = Math.cos(agent.rotation);
          vehicle.sin = Math.sin(agent.rotation);
          const c = Math.abs(vehicle.cos);
          const t = Math.abs(vehicle.sin);
          const x = vehicle.halfLength * c + vehicle.halfWidth * t;
          const z = vehicle.halfLength * t + vehicle.halfWidth * c;
          box.minX = agent.x - x;
          box.maxX = agent.x + x;
          box.minZ = agent.z - z;
          box.maxZ = agent.z + z;
          box.minY = agent.y;
          box.maxY = agent.y + dims.height * agent.fade;
          // A frozen vehicle cannot yield. Remove only those crossing the ride from both passes.
          if (frozenRide && pov.blocksRide(box)) {
            hiddenVehicles[agent.id] = 1;
            continue;
          }
          obstacles[count++] = box;
        }
      obstacles.length = count;
      if (frozenRide && !deferMatrixSync) rendering.syncMatrices();
      pov.pause(riding && (state.ridePaused || state.timeSpeed === 0));
      const steps = riding && state.timeSpeed === 4 ? 4 : 1;
      for (let step = 0; step < steps; step++) pov.update(dt);
      syncRideStatus();
    },
    active() {
      const state = useAppStore.getState();
      return (
        !document.hidden &&
        ((!isReducedMotion() &&
          state.timeSpeed !== 0 &&
          state.lifeEnabled &&
          state.lifeDensity > 0 &&
          state.viewMode !== "topdown") ||
          ((state.viewMode === "walk" || state.viewMode === "ride") && pov.active()))
      );
    },
    metrics() {
      for (let i = 0; i < sortedCpu.length; i++) sortedCpu[i] = i < cpuCount ? cpu[i]! : Infinity;
      sortedCpu.sort();
      Object.assign(metricSnapshot, simulation.diagnostics);
      metricSnapshot.renderedAgentCount = rendering.renderedInstanceCount;
      metricSnapshot.cpuSamples = cpuCount;
      metricSnapshot.cpuP50Ms = cpuCount
        ? sortedCpu[Math.max(0, Math.ceil(cpuCount * 0.5) - 1)]!
        : 0;
      metricSnapshot.cpuP95Ms = cpuCount
        ? sortedCpu[Math.max(0, Math.ceil(cpuCount * 0.95) - 1)]!
        : 0;
      return metricSnapshot;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      pov.dispose();
      rendering.dispose();
      simulation.dispose();
    },
  };
}
