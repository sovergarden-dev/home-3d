import * as THREE from "three";
import type { MassingPlan } from "@/world/enrichment/planMassing";
import { estimatedStreetSolids, planFocalLandmarks } from "@/world/enrichment/focalLandmarks";
import type { WorldData } from "@/world/schema";
import { useAppStore } from "@/state/appStore";
import {
  createLifeSimulation,
  type LifeGenerationProfile,
  type LifeSettings,
  type LifeTier,
} from "./simulation";
import { LIFE_DIMENSIONS } from "./dimensions";
import { createSustainedFrameRate, LIFE_CAPS } from "./population";
import { createLifeRenderer } from "./rendering";
import { createPovController } from "./pov";
import { planStreetWalk } from "./streetWalk";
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
  geometryTier?: LifeTier;
  profile?: LifeGenerationProfile | undefined;
  massingPlan?: MassingPlan | null | undefined;
  invalidate: () => void;
}) {
  const massing = options.massingPlan ?? options.profile?.massingPlan;
  const landmarks = planFocalLandmarks(options.world, massing);
  const streetWalk = landmarks ? planStreetWalk(options.world, landmarks) : null;
  const simulation = createLifeSimulation(
    options.world,
    90421,
    streetWalk && options.profile ? { ...options.profile, streetWalk } : options.profile,
    options.massingPlan,
    options.tier ?? "mid",
  );
  let disposed = false;
  let transitioning = false;
  let currentTier: LifeTier = options.tier ?? "mid";
  let manualReducedMotion =
    typeof options.reducedMotion === "function" ? options.reducedMotion() : options.reducedMotion;
  const isReducedMotion = () =>
    typeof options.reducedMotion === "function" ? options.reducedMotion() : manualReducedMotion;
  const obstaclePool = Array.from({ length: LIFE_CAPS.ultra }, () => ({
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
    onWalkGuide: (walkGuide) => updateLifeStatus({ walkGuide }),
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
  const streetObstacles = estimatedStreetSolids(options.world, massing);
  const settings: LifeSettings = { geometryTier: options.geometryTier ?? currentTier };
  const sustainedFrameRate = createSustainedFrameRate();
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
    walkGuide: "off",
    walkAvailable: Boolean(landmarks) && !isConfidenceVisible(),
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
    if (landmarks && settings.hideEstimatedSidewalks !== inspecting) {
      updateLifeStatus({ walkAvailable: !inspecting });
      pov.setObstacles(
        [],
        inspecting ? [] : streetObstacles,
        inspecting ? options.world : landmarks.streetWorld,
      );
    }
    settings.hideEstimatedSidewalks = inspecting;
    settings.density = state.lifeDensity;
    rendering.setDiorama(state.viewMode === "diorama");
    rendering.setVisible(Boolean(settings.visible));
  }
  return {
    group: rendering.group,
    simulation,
    pov,
    syncRender() {
      if (disposed) return;
      rendering.syncMatrices(settings.geometryTier === "low" ? options.camera : undefined);
    },
    configure,
    startStreetWalk() {
      if (!disposed && streetWalk && !isConfidenceVisible()) {
        pov.startWalk(streetWalk);
      }
    },
    setTier(tier: LifeTier, geometryTier = tier) {
      currentTier = tier;
      settings.geometryTier = geometryTier;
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
      if (fps !== undefined && dt > 0 && settings.visible && settings.speed !== 0) {
        settings.fps = sustainedFrameRate(fps, dt);
      }
      const started = performance.now();
      const state = useAppStore.getState();
      const riding = state.viewMode === "ride";
      const frozenRide = (riding && isReducedMotion()) || (pov.guiding() && settings.speed === 0);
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
