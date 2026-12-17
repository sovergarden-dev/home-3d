import { createIllustrativeDetails } from "./illustration/details";
import { HOME_SIGNAL_INTERSECTION } from "./life/routing";
import { createLifeRuntime } from "./life/runtime";
import { bindLifeCommands, resetLifeSession, updateLifeStatus } from "./life/session";
import { resolveTrafficSignalPhase } from "./life/simulation";
import * as THREE from "three";
import { updateSunShadowProjection } from "./atmosphere/sunShadow";
import { createLightingPasses } from "./atmosphere/lightingPass";
import { createFrameFence } from "./frameFence";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { bindCapture } from "./capture";
import { pickFeature, isTap } from "./interaction/featurePicking";
import { bindPostcardCapture } from "@/memories/postcard";
import { bindRealStreetView } from "./view/externalMapView";
import { createDemoAudio } from "./demoAudio";
import { createAtmosphereLayer } from "./atmosphere";
import { getAstronomy, phaseMoon } from "@/atmosphere/astronomy";
import { getEffectiveSeason } from "@/atmosphere/calendar";
import { buildWorldMeshes, type WorldMeshBundle } from "./world/buildWorldMeshes";
import { groundSurfaceElevation, getCachedRoadSurfaceIndex } from "./world/streetStyling";
import { createSurroundingsMeshes, type SurroundingsMeshes } from "./world/surroundingsMeshes";
import { createSurroundingsNightLights } from "./world/nightIllumination";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing, type MassingPlan } from "@/world/enrichment/planMassing";
import { planMassingFacades, type MassingFacadePlan } from "@/world/enrichment/planMassingFacades";
import { planUrbanInfill, type UrbanInfillPlan } from "@/world/enrichment/planUrbanInfill";
import { planFocalLandmarks, THEATRE_ID } from "@/world/enrichment/focalLandmarks";
import {
  createPlacementContext,
  planSurroundings,
  type PlacementContext,
  type SurroundingsPlan,
} from "@/world/enrichment/planSurroundings";
import type { DetailTier } from "@/world/enrichment/schema";
import {
  isConfidenceVisible,
  subscribeConfidenceVisibility,
  type FeatureSelection,
} from "@/world/featureSelection";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { assessWallHeight } from "@/world/wallHeight";
import { createFrameMetrics } from "./quality/frameMetrics";
import {
  configurePlanCamera,
  isPlanCameraZenith,
  metresPerCssPixel,
  type PlanCameraConfig,
} from "./view/planCamera";
import {
  clampPrivatePlanCentre,
  derivePrivateWorldPlanFrame,
  type PrivateWorldPlanFrame,
} from "./view/privateWorldPlanFrame";
import { projectMarkerAndCull, type ProjectedMarker } from "./view/cameraFrame";
import { resolveSceneDetailTier, useAppStore, type SelectedFeatureInfo } from "@/state/appStore";
import { SITE_CONFIG } from "@/config/site";
import { bindCameraPoseReader, type CameraFlyTarget } from "@/world/cameraPresets";
import { clampCameraPose, interpolateCameraPose, type CameraPose } from "@/memories/camera";
import {
  FOCAL_BUILDING_SUBTITLES,
  THEATRE_LABEL,
  resolveBuildingDisplayName,
  resolveRoadDisplayName,
} from "@/world/neighborhoodLabels";
import { pointInPolygon, polygonsOf, surfaceCentroid } from "@/world/geometry";
import { homeWorldSession } from "@/world/homeWorldSession";
import type { Position2, WorldData } from "@/world/schema";
import { runStartupSequence, type StartupOutcome } from "./startupSequence";

const STARTUP_PROGRAM_POLL_MS = 10;
const STARTUP_PROGRAM_TIMEOUT_MS = 10_000;
let cachedHomeMassingPlan: MassingPlan | null = null;
let cachedHomeFacadePlan: MassingFacadePlan | null = null;
let cachedHomeUrbanInfillPlan: UrbanInfillPlan | null = null;
let cachedHomeSurroundingsContext: PlacementContext | null = null;
const cachedHomeSurroundingsPlans: Partial<Record<DetailTier, SurroundingsPlan>> = {};

function getHomeMassingPlan(): MassingPlan | null {
  if (!HOME_ENRICHMENT) return null;
  cachedHomeMassingPlan ??= planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT);
  return cachedHomeMassingPlan;
}

function getHomeFacadePlan(massingPlan: MassingPlan | null): MassingFacadePlan | null {
  if (!HOME_ENRICHMENT || !massingPlan) return null;
  cachedHomeFacadePlan ??= planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, massingPlan);
  return cachedHomeFacadePlan;
}

function getHomeUrbanInfillPlan(
  massingPlan: MassingPlan | null,
  facadePlan: MassingFacadePlan | null,
): UrbanInfillPlan | null {
  if (!HOME_ENRICHMENT) return null;
  cachedHomeUrbanInfillPlan ??= planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, {
    massingPlan,
    facadePlan,
  });
  return cachedHomeUrbanInfillPlan;
}

function getHomeSurroundingsPlan(tier: DetailTier): SurroundingsPlan | null {
  if (!HOME_ENRICHMENT) return null;
  const existing = cachedHomeSurroundingsPlans[tier];
  if (existing) return existing;
  cachedHomeSurroundingsContext ??= createPlacementContext(HOME_NEIGHBORHOOD);
  const computed = planSurroundings(
    HOME_NEIGHBORHOOD,
    HOME_ENRICHMENT,
    tier,
    cachedHomeSurroundingsContext,
  );
  cachedHomeSurroundingsPlans[tier] = computed;
  return computed;
}

export interface SceneRuntime {
  setLabel: (label: string) => void;
  dispose: () => void;
  /**
   * Settles "interactive" once input may start: the first frame was drawn (or skipped while
   * the page is hidden or the host has no size; the next visibility change or resize draws
   * it) and every weather/festival variant was compiled. Each wait for shader programs is
   * capped by STARTUP_PROGRAM_TIMEOUT_MS. Settles "stopped" when the scene is disposed or its
   * context is lost, which onContextLost reports. Rejects when a startup step throws.
   */
  ready: Promise<StartupOutcome>;
}

export function worldCameraFrame(world: WorldData) {
  const positions = [
    ...world.roads.flatMap((road) => road.polylineENU),
    ...world.lots.flatMap((lot) =>
      lot.geometry.type === "Polygon"
        ? lot.geometry.coordinates.flat()
        : lot.geometry.coordinates.flat(2),
    ),
    ...world.buildings.flatMap((building) =>
      building.geometry.type === "Polygon"
        ? building.geometry.coordinates.flat()
        : building.geometry.coordinates.flat(2),
    ),
  ];
  if (positions.length === 0) {
    return {
      centre: worldCameraCentre(),
      span: 100,
      radius: 50,
      groundSize: 800,
      maxDistance: 380,
      farPlane: 800,
    };
  }
  const extent = positions.reduce(
    (value, [x, z]) => ({
      minX: Math.min(value.minX, x),
      maxX: Math.max(value.maxX, x),
      minZ: Math.min(value.minZ, z),
      maxZ: Math.max(value.maxZ, z),
    }),
    { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity },
  );
  const radius = positions.reduce((maximum, [x, z]) => Math.max(maximum, Math.hypot(x, z)), 0);
  const span = Math.max(extent.maxX - extent.minX, extent.maxZ - extent.minZ, 50) * 1.25;
  const maxDistance = Math.max(380, span * 2.3);
  return {
    centre: worldCameraCentre(),
    span,
    radius,
    groundSize: Math.max(800, radius * 2.5),
    maxDistance,
    farPlane: Math.max(800, maxDistance + radius * 2 + 200),
  };
}

function perspectiveFrame(world: WorldData) {
  return worldCameraFrame(world);
}

/** Keeps cold-start Diorama zoomed tightly on the 180 m neighborhood core instead of far road tails. */
export function dioramaFocusSpan(world: WorldData): number {
  const full = worldCameraFrame(world);
  if (world.buildings.length === 0) return full.span;
  const home = worldHomeCentre(world);
  let maxBuildingRadius = 0;
  for (const building of world.buildings) {
    if (building.hidden) continue;
    for (const polygon of polygonsOf(building.geometry)) {
      for (const [x, z] of polygon.coordinates[0] ?? []) {
        maxBuildingRadius = Math.max(maxBuildingRadius, Math.hypot(x - home.x, z - home.z));
      }
    }
  }
  if (maxBuildingRadius <= 0) return full.span;
  return Math.min(full.span, Math.max(60, Math.min(maxBuildingRadius * 0.92, 165)));
}

export function worldCameraCentre() {
  const [x, z] = SITE_CONFIG.heroCenter;
  return new THREE.Vector3(x, 0, z);
}

export function worldHomeCentre(world: WorldData) {
  const homeLot = world.lots.find((lot) => lot.confirmed && lot.status === "empty");
  if (!homeLot) return new THREE.Vector3(0, 0, 0);
  const [x, z] = surfaceCentroid(homeLot.geometry);
  return new THREE.Vector3(x, 0, z);
}

export function homeMarkerElevation(world: WorldData, centre: Position2): number {
  let highestTop = 0;
  for (const building of world.buildings) {
    if (building.hidden) continue;
    const baseElevation = building.baseElevation ?? 0;
    const elements = building.parts?.length ? building.parts : [building];
    for (const element of elements) {
      const assessment = assessWallHeight(element, world.manifest.isSynthetic);
      if (assessment.status !== "known" && assessment.status !== "inferred") continue;
      if (!polygonsOf(element.geometry).some((polygon) => pointInPolygon(centre, polygon)))
        continue;
      const topY =
        (element.baseElevation ?? baseElevation) +
        assessment.renderedHeight +
        (element.roofHeight ?? 0);
      if (topY > highestTop) highestTop = topY;
    }
  }
  return highestTop > 0 ? highestTop + 0.8 : 0.35;
}

interface ShadowCameraBounds {
  centre: { x: number; z: number };
  horizontalRadius: number;
  maxBuildingHeight: number;
  frustumHalfSize: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  near: number;
  far: number;
  sunDistance: number;
}

export function deriveShadowCameraBounds(
  world: WorldData,
  massingPlan?: MassingPlan | null,
): ShadowCameraBounds {
  const centre = worldHomeCentre(world);
  let maxHorizontalRadius = 0;
  let maxBuildingHeight = 0;

  const visitGeometry = (geometry: WorldData["buildings"][number]["geometry"]) => {
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    for (const rings of polygons) {
      for (const ring of rings) {
        for (const [x, z] of ring) {
          maxHorizontalRadius = Math.max(
            maxHorizontalRadius,
            Math.hypot(x - centre.x, z - centre.z),
          );
        }
      }
    }
  };

  for (const lot of world.lots) {
    visitGeometry(lot.geometry);
  }
  const elevationByBuildingId = new Map<string, number>();
  for (const building of world.buildings) {
    if (building.hidden) continue;
    const base = building.baseElevation ?? 0;
    elevationByBuildingId.set(building.localId, base);
    visitGeometry(building.geometry);
    const parts = building.parts?.length ? building.parts : [building];
    for (const part of parts) {
      visitGeometry(part.geometry);
      const rendered = assessWallHeight(part, world.manifest.isSynthetic).renderedHeight;
      if (rendered <= 0) continue;
      const roofAllowance =
        part.roofHeight ??
        (part.roofType === "gabled" || part.roofType === "hipped" || part.roofType === "corrugated"
          ? 4
          : 0.2);
      maxBuildingHeight = Math.max(
        maxBuildingHeight,
        (part.baseElevation ?? base) + rendered + roofAllowance,
      );
    }
  }
  if (massingPlan) {
    for (const item of massingPlan.items) {
      visitGeometry(item.footprint);
      const base = elevationByBuildingId.get(item.sourceBuildingId) ?? 0;
      const roofAllowance = item.roofType === "terrace_tum" ? 2.3 : 0.2;
      maxBuildingHeight = Math.max(maxBuildingHeight, base + item.wallHeight + roofAllowance);
    }
  }

  const landmarks = planFocalLandmarks(world, massingPlan);
  if (landmarks) maxBuildingHeight = Math.max(maxBuildingHeight, landmarks.tower.roofTop);
  const effectiveHeight = Math.max(maxBuildingHeight, 4);
  const shadowThrow = Math.ceil(effectiveHeight * 2);
  const coveredHorizontal = Math.max(60, maxHorizontalRadius + shadowThrow);
  const frustumHalfSize = Math.ceil(Math.hypot(coveredHorizontal, effectiveHeight));
  const sunDistance = Math.max(100, frustumHalfSize + 24);
  const near = Math.max(1, sunDistance - frustumHalfSize - 16);
  const far = Math.ceil(sunDistance + frustumHalfSize + effectiveHeight + 24);

  return {
    centre: { x: centre.x, z: centre.z },
    horizontalRadius: maxHorizontalRadius,
    maxBuildingHeight,
    frustumHalfSize,
    left: -frustumHalfSize,
    right: frustumHalfSize,
    top: frustumHalfSize,
    bottom: -frustumHalfSize,
    near,
    far,
    sunDistance,
  };
}

export function shouldInvalidateShadowMap(params: {
  casterVisibilityChanged: boolean;
  sunShadowChanged: boolean;
  atmosphereTransitionActive: boolean;
}): boolean {
  return (
    params.casterVisibilityChanged ||
    (!params.atmosphereTransitionActive && params.sunShadowChanged)
  );
}

export function resolveShadowMapNeedsUpdate(params: {
  shadowCastingActive: boolean;
  currentNeedsUpdate: boolean;
  casterVisibilityChanged: boolean;
  sunShadowChanged: boolean;
  atmosphereTransitionActive: boolean;
}): boolean {
  if (!params.shadowCastingActive) return false;
  return params.currentNeedsUpdate || shouldInvalidateShadowMap(params);
}

const SOFTWARE_WEBGL_PATTERN = /swiftshader|llvmpipe|softpipe|software|basic render driver/i;

export function isSoftwareWebGLContext(
  context: Pick<WebGL2RenderingContext, "RENDERER" | "getParameter" | "getExtension">,
): boolean {
  try {
    const rendererName = context.getParameter(context.RENDERER);
    if (typeof rendererName === "string" && SOFTWARE_WEBGL_PATTERN.test(rendererName)) {
      return true;
    }
    const debugInfo = context.getExtension("WEBGL_debug_renderer_info");
    const unmasked = debugInfo ? context.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : null;
    return typeof unmasked === "string" && SOFTWARE_WEBGL_PATTERN.test(unmasked);
  } catch {
    return false;
  }
}

export function isQaTelemetryHistoryEnabled(
  win:
    | {
        location?: { search?: string };
        __HOME3D_QA_TELEMETRY__?: boolean;
      }
    | undefined = typeof window !== "undefined"
    ? (window as Window & { __HOME3D_QA_TELEMETRY__?: boolean })
    : undefined,
): boolean {
  if (!win) return false;
  if (win.__HOME3D_QA_TELEMETRY__ === true) return true;
  const search = win.location?.search;
  if (!search) return false;
  return new URLSearchParams(search).get("qa-telemetry") === "1";
}

export const SHADOW_EARLY_OUT_SNIPPET = "if ( shadowIntensity <= 0.0 ) return 1.0;";

export const SHADOW_EARLY_OUT_ANCHOR =
  /float shadow = 1\.0;\s*shadowCoord\.xyz \/= shadowCoord\.w;/;

export function patchShadowEarlyOutChunk(chunk: string): string {
  if (chunk.includes(SHADOW_EARLY_OUT_SNIPPET)) return chunk;
  return chunk.replace(
    SHADOW_EARLY_OUT_ANCHOR,
    `float shadow = 1.0;\n\t\t${SHADOW_EARLY_OUT_SNIPPET}\n\t\tshadowCoord.xyz /= shadowCoord.w;`,
  );
}

function ensureShadowEarlyOutChunk() {
  THREE.ShaderChunk.shadowmap_pars_fragment = patchShadowEarlyOutChunk(
    THREE.ShaderChunk.shadowmap_pars_fragment,
  );
}

export const DETAIL_TIER_MAX_DPR: Record<DetailTier, number> = {
  low: 1,
  mid: 1.5,
  high: 2,
};

export function resolveRendererPixelRatio(
  tier: DetailTier,
  devicePixelRatio: number,
  softwareRenderer: boolean,
): number {
  if (softwareRenderer) return 1;
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.min(dpr, DETAIL_TIER_MAX_DPR[tier]);
}

export function applyDetailTierPixelRatio(
  renderer: Pick<THREE.WebGLRenderer, "getPixelRatio" | "setPixelRatio">,
  tier: DetailTier,
  devicePixelRatio: number,
  softwareRenderer: boolean,
): number {
  const nextRatio = resolveRendererPixelRatio(tier, devicePixelRatio, softwareRenderer);
  if (renderer.getPixelRatio() !== nextRatio) {
    renderer.setPixelRatio(nextRatio);
  }
  return nextRatio;
}

export function restoreViewportAfterPostcardCapture(params: {
  disposed: boolean;
  renderer: Pick<THREE.WebGLRenderer, "getPixelRatio" | "setPixelRatio" | "setSize">;
  perspectiveCamera: Pick<THREE.PerspectiveCamera, "aspect" | "updateProjectionMatrix">;
  hostWidth: number;
  hostHeight: number;
  fallbackWidth: number;
  fallbackHeight: number;
  fallbackAspect: number;
  syncDetailTier: () => void;
  applyPlanCameraIfActive: () => void;
  render: () => void;
}): boolean {
  if (params.disposed) return false;
  params.syncDetailTier();
  const width = params.hostWidth > 0 ? params.hostWidth : params.fallbackWidth;
  const height = params.hostHeight > 0 ? params.hostHeight : params.fallbackHeight;
  params.renderer.setSize(width, height, false);
  params.perspectiveCamera.aspect = height > 0 ? width / height : params.fallbackAspect;
  params.perspectiveCamera.updateProjectionMatrix();
  params.applyPlanCameraIfActive();
  params.render();
  return true;
}

export function buildSelectedFeatureInfo(
  world: WorldData,
  selection: FeatureSelection,
): SelectedFeatureInfo | null {
  if (selection.featureType === "road") {
    const road = world.roads.find((item) => item.localId === selection.featureId);
    if (!road) return null;
    return {
      id: road.localId,
      kind: "road",
      nameVi: resolveRoadDisplayName(road.localId, road.roadClass, "vi"),
      nameEn: resolveRoadDisplayName(road.localId, road.roadClass, "en"),
      roadClass: road.roadClass,
      ...(typeof road.carriagewayWidth === "number"
        ? { widthMetres: Math.round(road.carriagewayWidth * 10) / 10 }
        : {}),
      provenanceSource: road.provenance.source,
    };
  }
  if (selection.featureType === "building" || selection.featureType === "building-part") {
    const targetId =
      selection.featureType === "building-part" && selection.parentFeatureId
        ? selection.parentFeatureId
        : selection.featureId;
    if (
      targetId === THEATRE_ID &&
      world === HOME_NEIGHBORHOOD &&
      selection.estimatedOrigin === "estimated_procedural"
    ) {
      return {
        id: targetId,
        kind: "building",
        nameVi: THEATRE_LABEL.name.vi,
        nameEn: THEATRE_LABEL.name.en,
        subtitleVi: THEATRE_LABEL.subtitle.vi,
        subtitleEn: THEATRE_LABEL.subtitle.en,
        estimated: true,
      };
    }
    const building = world.buildings.find((item) => item.localId === targetId);
    if (!building) return null;
    const assessed = assessWallHeight(building, world.manifest.isSynthetic);
    const heightMetres = selection.estimatedWallHeight ?? assessed.renderedHeight;
    const levels = selection.estimatedLevels ?? building.levels;
    const roofType = selection.estimatedRoofType ?? building.roofType;
    const subtitle = FOCAL_BUILDING_SUBTITLES[building.localId];
    return {
      id: building.localId,
      kind: "building",
      nameVi: resolveBuildingDisplayName(building.localId, "vi"),
      nameEn: resolveBuildingDisplayName(building.localId, "en"),
      ...(subtitle ? { subtitleVi: subtitle.vi, subtitleEn: subtitle.en } : {}),
      ...(heightMetres > 0 ? { heightMetres: Math.round(heightMetres * 10) / 10 } : {}),
      ...(typeof levels === "number" && levels > 0 ? { levels } : {}),
      ...(roofType ? { roofType } : {}),
      ...(selection.estimatedOrigin === "estimated_procedural" ? { estimated: true } : {}),
      provenanceSource: building.provenance.source,
    };
  }
  return null;
}

const URBAN_GROUND_CORE_HALF_M = 150;
const URBAN_GROUND_NEIGHBORHOOD_HALF_M = 320;
const URBAN_GROUND_CORE_SEGMENTS = 16;
const URBAN_GROUND_RING_SEGMENTS = 4;

function groundLatticeHash(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function groundSmoothNoise(x: number, z: number, cellSize: number, seed: number): number {
  const gx = x / cellSize;
  const gz = z / cellSize;
  const ix = Math.floor(gx);
  const iz = Math.floor(gz);
  const fx = gx - ix;
  const fz = gz - iz;
  const sx = fx * fx * (3 - 2 * fx);
  const sz = fz * fz * (3 - 2 * fz);
  const n00 = groundLatticeHash(ix, iz, seed);
  const n10 = groundLatticeHash(ix + 1, iz, seed);
  const n01 = groundLatticeHash(ix, iz + 1, seed);
  const n11 = groundLatticeHash(ix + 1, iz + 1, seed);
  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sz;
}

function buildUrbanGroundAxisStops(halfTotal: number): number[] {
  const stops: number[] = [];
  const coreHalf = Math.min(URBAN_GROUND_CORE_HALF_M, halfTotal);
  const neighborhoodHalf = Math.min(URBAN_GROUND_NEIGHBORHOOD_HALF_M, halfTotal);
  const pushStop = (value: number) => {
    if (stops.length === 0 || value - stops[stops.length - 1]! > 1e-3) {
      stops.push(value);
    }
  };
  if (halfTotal > neighborhoodHalf + 1) pushStop(-halfTotal);
  if (neighborhoodHalf > coreHalf + 1) {
    for (let i = 0; i < URBAN_GROUND_RING_SEGMENTS; i++) {
      const t = i / URBAN_GROUND_RING_SEGMENTS;
      pushStop(-neighborhoodHalf + (neighborhoodHalf - coreHalf) * t);
    }
  }
  for (let i = 0; i <= URBAN_GROUND_CORE_SEGMENTS; i++) {
    const t = i / URBAN_GROUND_CORE_SEGMENTS;
    pushStop(-coreHalf + coreHalf * 2 * t);
  }
  if (neighborhoodHalf > coreHalf + 1) {
    for (let i = 1; i <= URBAN_GROUND_RING_SEGMENTS; i++) {
      const t = i / URBAN_GROUND_RING_SEGMENTS;
      pushStop(coreHalf + (neighborhoodHalf - coreHalf) * t);
    }
  }
  if (halfTotal > neighborhoodHalf + 1) pushStop(halfTotal);
  return stops;
}

/** Builds a texture-free vertex-colored weathered Saigon urban concrete ground plane to avoid full-screen texture sampling on software WebGL. */
export function createUrbanGroundMesh(groundSize: number): THREE.Mesh {
  const halfTotal = Math.max(400, Number.isFinite(groundSize) ? groundSize / 2 : 400);
  const stops = buildUrbanGroundAxisStops(halfTotal);
  const count = stops.length;
  const vertexCount = count * count;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);

  const coolConcrete = new THREE.Color("#939590");
  const baseConcrete = new THREE.Color("#a8a69e");
  const warmConcrete = new THREE.Color("#bcb4a3");
  const outerConcrete = new THREE.Color("#a6a8a5");
  const scratchColor = new THREE.Color();

  for (let iy = 0; iy < count; iy++) {
    const localY = stops[iy]!;
    const worldZ = -localY;
    for (let ix = 0; ix < count; ix++) {
      const localX = stops[ix]!;
      const idx = (iy * count + ix) * 3;
      positions[idx] = localX;
      positions[idx + 1] = localY;
      positions[idx + 2] = 0;
      normals[idx] = 0;
      normals[idx + 1] = 0;
      normals[idx + 2] = 1;

      const radial = Math.hypot(localX, worldZ);
      const coreWeight = 1 - Math.min(1, Math.max(0, (radial - 135) / 85));
      const broad = groundSmoothNoise(localX, worldZ, 72, 17);
      const medium = groundSmoothNoise(localX, worldZ, 24, 53);
      const warmth = groundSmoothNoise(localX, worldZ, 44, 97);
      const rawTone = broad * 0.52 + medium * 0.48;
      const tone = Math.min(1, Math.max(0, 0.5 + (rawTone - 0.5) * (1.25 + 0.35 * coreWeight)));
      if (tone < 0.5) {
        scratchColor.copy(coolConcrete).lerp(baseConcrete, tone * 2);
      } else {
        scratchColor.copy(baseConcrete).lerp(warmConcrete, (tone - 0.5) * 2);
      }
      if (warmth > 0.5) {
        scratchColor.lerp(warmConcrete, (warmth - 0.5) * (0.3 + 0.12 * coreWeight));
      } else {
        scratchColor.lerp(coolConcrete, (0.5 - warmth) * (0.25 + 0.1 * coreWeight));
      }
      if (radial > 290) {
        const edgeFade = Math.min(1, (radial - 290) / 140);
        scratchColor.lerp(outerConcrete, edgeFade);
      }
      colors[idx] = scratchColor.r;
      colors[idx + 1] = scratchColor.g;
      colors[idx + 2] = scratchColor.b;
    }
  }

  const cells = count - 1;
  const indices = new Uint16Array(cells * cells * 6);
  let ptr = 0;
  for (let iy = 0; iy < cells; iy++) {
    for (let ix = 0; ix < cells; ix++) {
      const a = iy * count + ix;
      const b = a + 1;
      const c = a + count;
      const d = c + 1;
      indices[ptr++] = a;
      indices[ptr++] = b;
      indices[ptr++] = d;
      indices[ptr++] = a;
      indices[ptr++] = d;
      indices[ptr++] = c;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  const mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: true }));
  mesh.name = "urban-concrete-ground";
  mesh.rotation.x = -Math.PI / 2;
  mesh.receiveShadow = true;
  // Render ground after opaque world geometry so Early-Z rejects covered ground pixels.
  mesh.renderOrder = 5;
  return mesh;
}

export function createDemoScene(
  host: HTMLDivElement,
  marker: HTMLDivElement,
  onContextLost: () => void,
): SceneRuntime {
  ensureShadowEarlyOutChunk();
  function clearCameraTelemetry() {
    delete host.dataset["frameLog"];
    delete host.dataset["shadowFrameLog"];
    delete host.dataset["cameraTarget"];
    delete host.dataset["cameraDistance"];
    delete host.dataset["cameraYaw"];
    delete host.dataset["cameraPitch"];
  }

  clearCameraTelemetry();
  const canvas = document.createElement("canvas");
  // MSAA is fixed for the lifetime of the context and multiplies raster work on small CPUs.
  const antialias = !(navigator.hardwareConcurrency > 0 && navigator.hardwareConcurrency <= 4);
  const context = canvas.getContext("webgl2", { antialias, alpha: false });
  if (!context) throw new Error("WEBGL_UNAVAILABLE");
  const softwareRenderer = isSoftwareWebGLContext(context);

  const renderer = new THREE.WebGLRenderer({ canvas, context, antialias });
  const frameFence = createFrameFence(renderer.getContext());
  const currentDetailTier = (state = useAppStore.getState()): DetailTier =>
    resolveSceneDetailTier(
      state.detailTier,
      renderer.capabilities.maxTextureSize,
      window.innerWidth,
    );
  const syncRendererPixelRatio = (tier: DetailTier) => {
    applyDetailTierPixelRatio(renderer, tier, window.devicePixelRatio, softwareRenderer);
  };
  let appliedDetailTier: DetailTier = currentDetailTier();
  syncRendererPixelRatio(appliedDetailTier);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = softwareRenderer ? THREE.BasicShadowMap : THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = false;
  renderer.info.autoReset = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  // Keep offscreen postcard pixels on the same display-referred path as the canvas.
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.display = "block";
  canvas.style.touchAction = "none";
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  const sky = new THREE.Color("#ecdfca");
  scene.background = sky;
  let currentWorld = homeWorldSession.getSnapshot();
  const fallbackWorld = "world" in currentWorld ? currentWorld.world : null;
  const initialPerspectiveFrame = fallbackWorld ? perspectiveFrame(fallbackWorld) : null;
  const perspectiveCamera = new THREE.PerspectiveCamera(
    42,
    1,
    0.3,
    initialPerspectiveFrame?.farPlane ?? 800,
  );
  const planCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 5000);
  const planCentre = worldCameraCentre();
  let activeCamera: THREE.Camera = perspectiveCamera;
  const controls = new OrbitControls(perspectiveCamera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.09;
  controls.minPolarAngle = 0.3;
  controls.maxPolarAngle = Math.PI / 2 - 0.06;
  controls.minDistance = 16;
  controls.maxDistance = initialPerspectiveFrame?.maxDistance ?? 380;
  controls.rotateSpeed = 0.6;
  controls.zoomSpeed = 0.75;
  controls.screenSpacePanning = true;

  const hemisphere = new THREE.HemisphereLight("#fff8e8", "#5e6658", 2.2);
  const sun = new THREE.DirectionalLight("#fff0cd", 3.3);
  const moon = new THREE.DirectionalLight("#b9d5ff", 0);
  const lighting = createLightingPasses(renderer, scene, moon);
  const shadowMapSize = softwareRenderer
    ? 512
    : renderer.capabilities.maxTextureSize <= 4096
      ? 1024
      : 2048;
  sun.position.set(-45, 70, 36);
  sun.castShadow = true;
  const activeShadowIntensity = sun.shadow.intensity;
  sun.shadow.mapSize.set(shadowMapSize, shadowMapSize);
  const initialShadowBounds = fallbackWorld ? deriveShadowCameraBounds(fallbackWorld) : null;
  Object.assign(sun.shadow.camera, {
    left: initialShadowBounds?.left ?? -90,
    right: initialShadowBounds?.right ?? 90,
    top: initialShadowBounds?.top ?? 90,
    bottom: initialShadowBounds?.bottom ?? -90,
    near: initialShadowBounds?.near ?? 1,
    far: initialShadowBounds?.far ?? 250,
  });
  updateSunShadowProjection(sun.shadow);
  scene.add(hemisphere, sun, moon, sun.target);

  const ground = createUrbanGroundMesh(initialPerspectiveFrame?.groundSize ?? 800);
  scene.add(ground);

  const materials = new Map<string, THREE.MeshStandardMaterial>();
  const markerPosition = new THREE.Vector3();
  const markerProjection: ProjectedMarker = { x: 0, y: 0, visible: false };
  const lastShadowSunPos = new THREE.Vector3(NaN, NaN, NaN);
  const lastShadowTargetPos = new THREE.Vector3(NaN, NaN, NaN);
  const FRAME_LOG_LIMIT = 256;
  const SHADOW_FRAME_LOG_LIMIT = 64;
  interface TelemetryFrameLogEntry {
    seq: number;
    drawCalls: number;
    triangles: number;
    cameraSettled: boolean;
    atmosphereSettled: boolean;
    target: string;
    distance: string;
    yaw: string;
    pitch: string;
    detailTier: DetailTier;
    lifeTier: string;
    lifeAgents: number;
    lifeRenderedAgents: number;
    infillColorDraws: number;
    infillShadowDraws: number;
  }
  const formatTelemetryFrameLogEntry = (entry: TelemetryFrameLogEntry): string =>
    `${entry.seq}|${entry.drawCalls}|${entry.triangles}|${entry.cameraSettled ? 1 : 0}|${entry.atmosphereSettled ? 1 : 0}|${entry.target}|${entry.distance}|${entry.yaw}|${entry.pitch}|${entry.detailTier}|${entry.lifeTier}|${entry.lifeAgents}|${entry.lifeRenderedAgents}|${entry.infillColorDraws}|${entry.infillShadowDraws}`;
  const recordTelemetryHistory = isQaTelemetryHistoryEnabled();
  let infillColorDraws = 0;
  let infillShadowDraws = 0;
  const shadowUpdate = {
    shadowCastingActive: true,
    currentNeedsUpdate: false,
    casterVisibilityChanged: false,
    sunShadowChanged: false,
    atmosphereTransitionActive: false,
  };
  let lastShadowWorld: WorldMeshBundle | null = null;
  let lastShadowDetailTier: DetailTier | null = null;
  let lastShadowConfidenceVisible: boolean | null = null;
  let lastShadowFrustum = NaN;
  let lastShadowFrameDrawCalls = 0;
  let lastShadowFrameTriangles = 0;
  let peakShadowFrameDrawCalls = 0;
  let peakShadowFrameTriangles = 0;
  let renderFrameSeq = 0;
  let shadowUpdateEpoch = 0;
  const frameLog: string[] = [];
  const shadowFrameLog: string[] = [];
  if (recordTelemetryHistory) {
    host.dataset["frameLog"] = "";
    host.dataset["shadowFrameLog"] = "";
  }
  const materialFactory = (color: string, roughness = 0.82, metalness = 0) => {
    const key = `${color}:${roughness}:${metalness}`;
    let material = materials.get(key);
    if (!material) {
      material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
      materials.set(key, material);
    }
    return material;
  };

  let worldBundle: WorldMeshBundle | null = null;
  let homeCentre = fallbackWorld ? worldHomeCentre(fallbackWorld) : new THREE.Vector3();
  let homeMarkerY = fallbackWorld
    ? homeMarkerElevation(fallbackWorld, [homeCentre.x, homeCentre.z])
    : 0.35;
  let centre = initialPerspectiveFrame?.centre ?? new THREE.Vector3();
  let span = initialPerspectiveFrame?.span ?? 100;
  let dioramaSpan = fallbackWorld ? dioramaFocusSpan(fallbackWorld) : span;
  let privatePlanFrame: PrivateWorldPlanFrame | null = null;
  let appliedFlyId = 0;
  let flyAnim: {
    from: CameraPose;
    to: CameraPose;
    startedAt: number;
    durationMs: number;
  } | null = null;
  function resetPlanCentre() {
    if (privatePlanFrame) {
      planCentre.set(privatePlanFrame.centre.x, 0, privatePlanFrame.centre.z);
      return;
    }
    planCentre.copy(worldCameraCentre());
  }
  let planPanRevision = 0;
  const planPointers = new Map<number, THREE.Vector2>();
  const planPointerStarts = new Map<number, THREE.Vector2>();
  let lastPinchDistance: number | null = null;
  let tapStart: { pointerId: number; pos: THREE.Vector2 } | null = null;
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  let disposed = false;
  // Nothing draws before the startup sequence's first frame; see runStartupSequence().
  let firstFrameReady = false;
  let animationFrame = 0;
  let softwareFrameTimer = 0;
  let lastFrame = 0;
  let renderRevision = 0;
  const audio = createDemoAudio({
    onStateChange: () => {
      lastLifeMetricsAt = 0;
      render();
    },
  });
  let life: ReturnType<typeof createLifeRuntime> | null = null;
  let lastLifeMetricsAt = 0;
  let lastPassbyAt = 0;
  const passbyPosition: [number, number, number] = [0, 0, 0];
  const passbyEvent = {
    sourceId: "fixture-scooter-1",
    position: passbyPosition,
    kind: "scooter" as const,
    level: 0.025,
    durationMs: 250,
  };
  let restorePovCamera = false;
  const frameMetrics = createFrameMetrics();
  let frameSnapshot = frameMetrics.snapshot();
  let lastMetricsSnapshotAt = 0;
  let updatingControls = false;
  let syncingControlsState = false;
  let interactionActive = false;
  let interactionTimer = 0;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const isReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let illustrativeDetails: ReturnType<typeof createIllustrativeDetails> | null = null;
  let illustrativeDetailsTier: DetailTier | null = null;
  let surroundings: SurroundingsMeshes | null = null;
  let surroundingsNightLights: ReturnType<typeof createSurroundingsNightLights> | null = null;

  function isNightLighting(state = useAppStore.getState()) {
    return (
      state.atmosphereEnabled &&
      worldRenderable() &&
      state.viewMode !== "topdown" &&
      (state.timeOfDayMinutes < 360 || state.timeOfDayMinutes >= 1050)
    );
  }

  /**
   * Seeded OSM surroundings (trees + street furniture) for the canonical home world only. The
   * layer is bound to G1 and fails closed to the base world; output is decoration, not collider.
   */
  function mountSurroundings(world: WorldData, bundle: WorldMeshBundle, tier: DetailTier) {
    surroundingsNightLights?.dispose();
    surroundingsNightLights = null;
    surroundings?.dispose();
    surroundings = null;
    host.dataset["detailTier"] = tier;
    host.dataset["reducedMotion"] = String(isReducedMotion());
    if (world !== HOME_NEIGHBORHOOD || !HOME_ENRICHMENT) {
      host.dataset["surroundingsTier"] = "none";
      host.dataset["surroundingsTrees"] = "0";
      host.dataset["surroundingsProps"] = "0";
      host.dataset["surroundingsInstances"] = "0";
      return;
    }
    const startedAt = performance.now();
    const plan = getHomeSurroundingsPlan(tier);
    if (!plan) return;
    surroundings = createSurroundingsMeshes(plan);
    bundle.layers.trees.add(surroundings.trees);
    bundle.layers.props.add(surroundings.props);
    surroundingsNightLights = createSurroundingsNightLights(plan);
    surroundingsNightLights.setNight(isNightLighting());
    surroundingsNightLights.setWet(atmosphere.rainVisible);
    scene.add(surroundingsNightLights.group);
    host.dataset["surroundingsTier"] = tier;
    host.dataset["surroundingsTrees"] = String(plan.trees.length);
    host.dataset["surroundingsProps"] = String(plan.props.length);
    host.dataset["surroundingsInstances"] = String(surroundings.instanceCount);
    host.dataset["surroundingsPlanMs"] = String(Math.round(performance.now() - startedAt));
  }

  function syncDetailTier(state = useAppStore.getState()): boolean {
    const nextTier = currentDetailTier(state);
    host.dataset["detailTier"] = nextTier;
    syncRendererPixelRatio(nextTier);
    if (nextTier === appliedDetailTier) return false;
    appliedDetailTier = nextTier;
    if ("world" in currentWorld && worldBundle) {
      mountSurroundings(currentWorld.world, worldBundle, nextTier);
    }
    if (illustrativeDetails && illustrativeDetailsTier !== nextTier) {
      illustrativeDetails.dispose();
      illustrativeDetails = null;
      illustrativeDetailsTier = null;
    }
    updateLayerVisibility();
    life?.setTier(nextTier);
    life?.configure();
    life?.update(0);
    lastLifeMetricsAt = 0;
    return true;
  }

  function applyShadowBounds(world: WorldData, massingPlan: MassingPlan | null) {
    const bounds = deriveShadowCameraBounds(world, massingPlan);
    Object.assign(sun.shadow.camera, {
      left: bounds.left,
      right: bounds.right,
      top: bounds.top,
      bottom: bounds.bottom,
      near: bounds.near,
      far: bounds.far,
    });
    updateSunShadowProjection(sun.shadow);
    atmosphere.setSunDistance(bounds.sunDistance);
    host.dataset["shadowFrustumHalfSize"] = String(bounds.frustumHalfSize);
    host.dataset["shadowMaxHeight"] = String(Math.round(bounds.maxBuildingHeight * 100) / 100);
  }

  function mountWorld() {
    const snapshot = homeWorldSession.getSnapshot();
    currentWorld = snapshot;
    if (!("world" in snapshot)) return;
    ground.position.y = groundSurfaceElevation(getCachedRoadSurfaceIndex(snapshot.world));
    life?.dispose();
    life = null;
    audio.notifyPackageReplaced();
    if (useAppStore.getState().soundOn) useAppStore.setState({ soundOn: false });
    illustrativeDetails?.dispose();
    illustrativeDetails = null;
    illustrativeDetailsTier = null;
    surroundingsNightLights?.dispose();
    surroundingsNightLights = null;
    surroundings?.dispose();
    surroundings = null;
    worldBundle?.dispose();
    appliedDetailTier = currentDetailTier();
    syncRendererPixelRatio(appliedDetailTier);
    const meshBuildStartedAt = performance.now();
    const massingPlan = snapshot.world === HOME_NEIGHBORHOOD ? getHomeMassingPlan() : null;
    const facadePlan = snapshot.world === HOME_NEIGHBORHOOD ? getHomeFacadePlan(massingPlan) : null;
    const infillPlan =
      snapshot.world === HOME_NEIGHBORHOOD ? getHomeUrbanInfillPlan(massingPlan, facadePlan) : null;
    worldBundle = buildWorldMeshes(
      snapshot.world,
      materialFactory,
      useAppStore.getState().language,
      massingPlan,
      facadePlan,
      infillPlan,
      "baked",
    );
    if (recordTelemetryHistory) {
      const infill = worldBundle.layers.buildings.getObjectByName("estimated-urban-infill");
      for (const child of infill?.children ?? []) {
        if (!(child instanceof THREE.InstancedMesh)) continue;
        child.onAfterRender = () => {
          infillColorDraws++;
        };
        child.onAfterShadow = () => {
          infillShadowDraws++;
        };
      }
    }
    host.dataset["massingCount"] = String(massingPlan?.items.length ?? 0);
    host.dataset["massingOrigin"] = massingPlan ? "estimated_procedural" : "none";
    host.dataset["massingBalconies"] = String(facadePlan?.balconyBuildingCount ?? 0);
    host.dataset["massingShops"] = String(facadePlan?.shopBuildingCount ?? 0);
    const streetStylingMeta = worldBundle.layers.roads.userData["streetStyling"] as
      | {
          styleClasses: string[];
          trimMeshCount: number;
          raisedSidewalkMeshCount?: number;
        }
      | undefined;
    host.dataset["streetStyleClasses"] = String(streetStylingMeta?.styleClasses.length ?? 0);
    host.dataset["streetTrimMeshes"] = String(streetStylingMeta?.trimMeshCount ?? 0);
    host.dataset["raisedSidewalkMeshes"] = String(streetStylingMeta?.raisedSidewalkMeshCount ?? 0);
    mountSurroundings(snapshot.world, worldBundle, appliedDetailTier);
    applyShadowBounds(snapshot.world, massingPlan);
    atmosphere.invalidateWorld();
    host.dataset["meshBuildLatencyMs"] = String(performance.now() - meshBuildStartedAt);
    scene.add(worldBundle.group);
    const frame = perspectiveFrame(snapshot.world);
    centre = frame.centre;
    homeCentre = worldHomeCentre(snapshot.world);
    homeMarkerY = homeMarkerElevation(snapshot.world, [homeCentre.x, homeCentre.z]);
    privatePlanFrame = derivePrivateWorldPlanFrame(snapshot.world, {
      x: SITE_CONFIG.heroCenter[0],
      z: SITE_CONFIG.heroCenter[1],
    });
    resetPlanCentre();
    span = frame.span;
    dioramaSpan = dioramaFocusSpan(snapshot.world);
    const lifeProfile =
      snapshot.world === HOME_NEIGHBORHOOD
        ? {
            motorbikeToCarRatio: 6,
            pedestriansPer100m: HOME_ENRICHMENT?.generator?.life?.pedestriansPer100m ?? 3.5,
            coreFocusRadius: 200,
            signalIntersection: HOME_SIGNAL_INTERSECTION,
          }
        : undefined;
    life = createLifeRuntime({
      world: snapshot.world,
      camera: perspectiveCamera,
      canvas,
      target: controls.target,
      reducedMotion: isReducedMotion,
      isInputBlocked: () =>
        !firstFrameReady ||
        useAppStore.getState().loadingProgress < 1 ||
        useAppStore.getState().sceneStatus !== "ready",
      tier: appliedDetailTier,
      profile: lifeProfile,
      massingPlan,
      invalidate: scheduleFrame,
    });
    scene.add(life.group);
    const confidenceVisible = isConfidenceVisible();
    worldBundle.setConfidenceVisible(confidenceVisible);
    syncInfillTelemetry();
    life.configure();
    life.update(0);
    worldBundle?.setTrafficSignal(resolveTrafficSignalPhase(life.simulation.clock));
    planPanRevision = 0;
    // Effects anchor to the mounted world frame instead of a fixed origin.
    atmosphere.group.position.set(homeCentre.x, 0, homeCentre.z);
    applyView(true);
    const pendingFly = useAppStore.getState().cameraFlyRequest;
    if (pendingFly && pendingFly.id !== appliedFlyId) {
      appliedFlyId = pendingFly.id;
      startCameraFly(pendingFly.target, true);
    }
  }

  function disposeWorld() {
    life?.dispose();
    life = null;
    audio.notifyPackageReplaced();
    if (useAppStore.getState().soundOn) useAppStore.setState({ soundOn: false });
    illustrativeDetails?.dispose();
    illustrativeDetails = null;
    illustrativeDetailsTier = null;
    surroundingsNightLights?.dispose();
    surroundingsNightLights = null;
    surroundings?.dispose();
    surroundings = null;
    worldBundle?.dispose();
    worldBundle = null;
  }

  function worldRenderable() {
    return currentWorld.mode !== "private-error" && worldBundle !== null;
  }

  function planConfig(state = useAppStore.getState()): PlanCameraConfig {
    const verticalSpanMetres = privatePlanFrame?.verticalSpanMetres ?? span;
    host.dataset["planCoreVerticalSpanMetres"] = String(verticalSpanMetres);
    host.dataset["planCameraZoom"] = String(state.zoom);
    host.dataset["planVisibleVerticalSpanMetres"] = String(verticalSpanMetres / state.zoom);
    host.dataset["planCentreAtPrivateOrigin"] = String(
      Boolean(privatePlanFrame) && Math.abs(planCentre.x) < 0.001 && Math.abs(planCentre.z) < 0.001,
    );
    return {
      centre: planCentre,
      verticalSpanMetres,
      viewportWidthCss: Math.max(host.clientWidth, 1),
      viewportHeightCss: Math.max(host.clientHeight, 1),
      zoom: state.zoom,
    };
  }

  function updatePlanMeasurement() {
    const measurement = metresPerCssPixel(planCamera, Math.max(host.clientHeight, 1));
    renderRevision += 1;
    useAppStore
      .getState()
      .setPlanMeasurement({ metresPerCssPixel: measurement, revision: renderRevision });
  }

  function applyPerspective(state = useAppStore.getState()) {
    const theta = THREE.MathUtils.degToRad(state.heading);
    const povMode = state.viewMode === "walk" || state.viewMode === "ride" ? state.viewMode : null;
    const wasPov = life?.pov.diagnostics().mode != null;
    if (povMode) {
      controls.enabled = false;
      activeCamera = perspectiveCamera;
      delete host.dataset["planZenith"];
      useAppStore.getState().setPlanMeasurement(null);
      life?.setMode(povMode);
      if (!isReducedMotion()) scheduleFrame();
      return;
    }
    if (wasPov) {
      life?.setMode(null);
      restorePovCamera = true;
    }
    if (restorePovCamera) {
      restorePovCamera = false;
      controls.enabled = true;
      activeCamera = perspectiveCamera;
      // Do not reconstruct the orbit pose after POV; the controller restored its exact snapshot.
      return;
    }
    const walk = false;
    const distance = (walk ? 22 : dioramaSpan * 1.15) / state.zoom;
    const height = walk ? 2.5 : distance * 0.66;
    const radius = walk ? distance : distance * 0.77;
    const targetY = walk ? 1.6 : 0.8;
    controls.object = perspectiveCamera;
    controls.enabled = true;
    controls.enableRotate = true;
    controls.enablePan = true;
    controls.minPolarAngle = 0.3;
    controls.maxPolarAngle = Math.PI / 2 - 0.06;
    controls.minDistance = walk ? 4 : 12;
    controls.maxDistance = walk ? 50 : (initialPerspectiveFrame?.maxDistance ?? 380);
    controls.target.set(centre.x, targetY, centre.z);
    perspectiveCamera.position.set(
      centre.x + Math.sin(theta) * radius,
      height,
      centre.z + Math.cos(theta) * radius,
    );
    perspectiveCamera.lookAt(controls.target);
    updateControls();
    activeCamera = perspectiveCamera;
    delete host.dataset["planZenith"];
    useAppStore.getState().setPlanMeasurement(null);
  }

  function applyPlan(state = useAppStore.getState()) {
    configurePlanCamera(planCamera, planConfig(state));
    controls.enabled = false;
    activeCamera = planCamera;
    scene.fog = null;
    host.dataset["planZenith"] = String(isPlanCameraZenith(planCamera));
    updatePlanMeasurement();
  }

  function applyView(force = false) {
    if (disposed) return;
    const state = useAppStore.getState();
    if (state.viewMode === "topdown") {
      life?.setMode(null);
      applyPlan(state);
    } else applyPerspective(state);
    if (force) render();
  }

  function captureCurrentPose(): CameraPose {
    const state = useAppStore.getState();
    if (state.viewMode === "topdown") {
      return clampCameraPose({
        mode: "topdown",
        target: [planCentre.x, 0, planCentre.z],
        yaw: 0,
        pitch: Math.PI / 2 - 0.02,
        distance: Math.max(20, span),
        zoom: state.zoom,
      });
    }
    const dx = perspectiveCamera.position.x - controls.target.x;
    const dy = perspectiveCamera.position.y - controls.target.y;
    const dz = perspectiveCamera.position.z - controls.target.z;
    const dist = Math.hypot(dx, dy, dz);
    const pitch = Math.asin(THREE.MathUtils.clamp(dy / Math.max(dist, 0.001), -0.99, 0.99));
    const yaw = Math.atan2(dx, dz);
    return clampCameraPose({
      mode: "diorama",
      target: [controls.target.x, Math.max(0, controls.target.y), controls.target.z],
      yaw,
      pitch,
      distance: dist,
      zoom: state.zoom,
    });
  }

  function applyPoseImmediate(pose: CameraPose) {
    if (pose.mode === "topdown") {
      planCentre.set(pose.target[0], 0, pose.target[2]);
      clampPlanCentre();
      syncingControlsState = true;
      try {
        useAppStore.setState({ viewMode: "topdown", zoom: pose.zoom });
      } finally {
        syncingControlsState = false;
      }
      applyPlan();
      return;
    }
    controls.object = perspectiveCamera;
    controls.enabled = true;
    controls.enableRotate = true;
    controls.enablePan = true;
    controls.minPolarAngle = 0.25;
    controls.maxPolarAngle = Math.PI / 2 - 0.04;
    controls.minDistance = 12;
    controls.maxDistance = initialPerspectiveFrame?.maxDistance ?? 380;
    controls.target.set(pose.target[0], pose.target[1], pose.target[2]);
    const horiz = pose.distance * Math.cos(pose.pitch);
    perspectiveCamera.position.set(
      pose.target[0] + Math.sin(pose.yaw) * horiz,
      pose.target[1] + Math.sin(pose.pitch) * pose.distance,
      pose.target[2] + Math.cos(pose.yaw) * horiz,
    );
    perspectiveCamera.lookAt(controls.target);
    updateControls();
    activeCamera = perspectiveCamera;
    delete host.dataset["planZenith"];
    useAppStore.getState().setPlanMeasurement(null);
  }

  function startCameraFly(target: CameraFlyTarget, deferRender = false): boolean {
    const mode = target.mode === "topdown" ? "topdown" : "diorama";
    const dest = clampCameraPose({
      mode,
      target: [target.target[0], Math.max(0, target.target[1]), target.target[2]],
      yaw: target.yaw,
      pitch: target.pitch,
      distance: target.distance,
      zoom:
        target.zoom ??
        Math.max(0.25, Math.min(4, (dioramaSpan * 1.15) / Math.max(target.distance, 1))),
    });
    if (target.immediate || isReducedMotion() || dest.mode === "topdown") {
      flyAnim = null;
      applyPoseImmediate(dest);
      if (!deferRender) render();
      return true;
    }
    host.dataset["cameraSettled"] = "false";
    flyAnim = {
      from: captureCurrentPose(),
      to: dest,
      startedAt: performance.now(),
      durationMs: 550,
    };
    scheduleFrame();
    return false;
  }

  // One non-pickable atmosphere layer: decorations and weather never enter world geometry.
  const atmosphere = createAtmosphereLayer({
    scene,
    sky,
    hemisphere,
    sun,
    moon,
    onRoadWet: (wet) => {
      worldBundle?.setRoadWet(wet);
      surroundingsNightLights?.setWet(wet);
    },
    host,
    tier: softwareRenderer || renderer.capabilities.maxTextureSize <= 4096 ? "low" : "mid",
    festivalsEnabled: true,
    enabledFestivals: ["normal", "tet", "midautumn"],
    warmFestivals: false,
    floodEnabled: false,
  });

  function applyEnvironment(immediate = false) {
    const state = useAppStore.getState();
    const effectiveWeather = state.weather;
    const selectedDate = state.selectedDate;
    const astronomy = getAstronomy(selectedDate, state.timeOfDayMinutes, null);
    const effectiveFestival = state.festival;
    const effectiveSeason = getEffectiveSeason(state);
    const presentationVisible =
      state.atmosphereEnabled && worldRenderable() && state.viewMode !== "topdown";
    const nightLighting = isNightLighting(state);
    worldBundle?.setAtmospherePresentation(
      presentationVisible ? effectiveSeason : null,
      nightLighting,
    );
    surroundingsNightLights?.setNight(nightLighting);
    atmosphere.update(
      {
        timeOfDayMinutes: state.timeOfDayMinutes,
        weather: effectiveWeather,
        festival: effectiveFestival,
        selectedDate,
        season: effectiveSeason,
        atmosphereEnabled: state.atmosphereEnabled,
        floodLevel: 0,
        moonPhase: phaseMoon(selectedDate, state.timeOfDayMinutes) ?? 0.5,
        astronomy:
          astronomy?.sun && astronomy.moon
            ? {
                sunAzimuthDeg: astronomy.sun.azimuth,
                sunElevationDeg: astronomy.sun.elevation,
                moonAzimuthDeg: astronomy.moon.azimuth,
                moonElevationDeg: astronomy.moon.elevation,
              }
            : null,
      },
      worldRenderable() && state.viewMode !== "topdown",
      homeCentre,
      immediate || isReducedMotion() ? 0 : 350,
    );
    audio.set(
      state.soundOn && !document.hidden && worldRenderable(),
      effectiveWeather === "rain" || effectiveWeather === "storm",
      {
        minutes: state.timeOfDayMinutes,
        weather: effectiveWeather,
        fixture: true,
      },
    );
    life?.configure();
    life?.update(0);
    lastLifeMetricsAt = 0;
    host.dataset["weather"] = effectiveWeather;
    host.dataset["selectedDate"] = selectedDate;
    host.dataset["timeMinutes"] = String(state.timeOfDayMinutes);
    host.dataset["festival"] = effectiveFestival;
    host.dataset["astronomySynthetic"] = String(astronomy?.synthetic ?? false);
    host.dataset["simulationLabel"] = "simulation";
  }

  function syncInfillTelemetry() {
    if (
      !worldBundle ||
      worldBundle.group.parent !== scene ||
      !worldBundle.group.visible ||
      !worldBundle.layers.buildings.visible
    ) {
      host.dataset["infillMeshes"] = "0";
      host.dataset["infillCount"] = "0";
      host.dataset["infillOrigin"] = "none";
      return;
    }
    const infillGroup = worldBundle.layers.buildings.getObjectByName("estimated-urban-infill");
    if (!infillGroup || !infillGroup.visible) {
      host.dataset["infillMeshes"] = "0";
      host.dataset["infillCount"] = "0";
      host.dataset["infillOrigin"] = "none";
      return;
    }
    let visibleBatches = 0;
    let visibleShellCount = 0;
    for (const child of infillGroup.children) {
      if (!(child instanceof THREE.InstancedMesh) || !child.visible || child.count <= 0) continue;
      visibleBatches += 1;
      if (child.name === "infill-shells:instanced") {
        visibleShellCount = child.count;
      }
    }
    host.dataset["infillMeshes"] = String(visibleBatches);
    host.dataset["infillCount"] = String(visibleShellCount);
    host.dataset["infillOrigin"] =
      visibleBatches > 0 &&
      visibleShellCount > 0 &&
      typeof infillGroup.userData["origin"] === "string"
        ? (infillGroup.userData["origin"] as string)
        : "none";
  }

  function updateLayerVisibility() {
    const showDetails =
      useAppStore.getState().illustrativeDetails && useAppStore.getState().viewMode === "diorama";
    if (illustrativeDetails && illustrativeDetailsTier !== appliedDetailTier) {
      illustrativeDetails.dispose();
      illustrativeDetails = null;
      illustrativeDetailsTier = null;
    }
    if (showDetails && "world" in currentWorld && !illustrativeDetails) {
      illustrativeDetails = createIllustrativeDetails(currentWorld.world, appliedDetailTier);
      illustrativeDetailsTier = appliedDetailTier;
    }
    if (showDetails && illustrativeDetails) scene.add(illustrativeDetails.group);
    else illustrativeDetails?.group.removeFromParent();
    host.dataset["illustrativeDetails"] = String(showDetails);
    host.dataset["illustrativeInstances"] = String(
      showDetails ? (illustrativeDetails?.instances ?? 0) : 0,
    );

    if (!worldBundle) return;
    const state = useAppStore.getState();
    const planLabelsVisible = state.viewMode === "topdown" && state.showLabels;
    worldBundle.setLabelLanguage(state.language);
    worldBundle.setLayerVisible("trees", state.showTrees);
    // Plan view shows buildings and tree canopies only; street furniture stays 3D-only.
    worldBundle.setLayerVisible("props", state.viewMode !== "topdown");
    host.dataset["propsVisible"] = String(state.viewMode !== "topdown");
    worldBundle.setLayerVisible("labels", planLabelsVisible);
    host.dataset["treesVisible"] = String(state.showTrees);
    host.dataset["labelsVisible"] = String(planLabelsVisible);
  }

  function drawScene() {
    lighting.render(scene, activeCamera);
    frameFence.submitted();
  }

  function render(activeAnimation = false) {
    if (disposed || !firstFrameReady || document.hidden || !host.clientWidth || !host.clientHeight)
      return;
    if (currentWorld.mode === "private-error" || !worldBundle) {
      marker.style.visibility = "hidden";
      useAppStore.getState().setPlanMeasurement(null);
      lastShadowWorld = null;
      lastShadowDetailTier = null;
      lastShadowConfidenceVisible = null;
      lastShadowFrameDrawCalls = 0;
      lastShadowFrameTriangles = 0;
      peakShadowFrameDrawCalls = 0;
      peakShadowFrameTriangles = 0;
      if (recordTelemetryHistory) {
        shadowFrameLog.length = 0;
        frameLog.length = 0;
      }
      renderer.shadowMap.needsUpdate = false;
      sun.shadow.intensity = 0;
      renderer.clear();
      renderer.info.reset();
      drawScene();
      host.dataset["drawCalls"] = String(renderer.info.render.calls);
      host.dataset["triangles"] = String(renderer.info.render.triangles);
      host.dataset["renderFrameSeq"] = String(renderFrameSeq);
      host.dataset["shadowFrameDrawCalls"] = "0";
      host.dataset["shadowFrameTriangles"] = "0";
      host.dataset["shadowFramePeakDrawCalls"] = "0";
      host.dataset["shadowFramePeakTriangles"] = "0";
      host.dataset["shadowUpdateEpoch"] = String(shadowUpdateEpoch);
      if (recordTelemetryHistory) {
        host.dataset["frameLog"] = "";
        host.dataset["shadowFrameLog"] = "";
      }
      host.dataset["activeWorlds"] = "0";
      host.dataset["worldMode"] = currentWorld.mode;
      syncInfillTelemetry();
      return;
    }
    if (lastShadowWorld !== worldBundle || lastShadowDetailTier !== appliedDetailTier) {
      lastShadowFrameDrawCalls = 0;
      lastShadowFrameTriangles = 0;
      peakShadowFrameDrawCalls = 0;
      peakShadowFrameTriangles = 0;
    }
    const confidenceVisible = isConfidenceVisible();
    const shadowCastingActive =
      activeCamera !== planCamera && renderer.shadowMap.enabled && sun.intensity > 0.01;
    if (!shadowCastingActive) {
      renderer.shadowMap.needsUpdate = false;
      sun.shadow.intensity = 0;
      lastShadowFrameDrawCalls = 0;
      lastShadowFrameTriangles = 0;
      lastShadowSunPos.set(NaN, NaN, NaN);
    } else {
      shadowUpdate.casterVisibilityChanged =
        lastShadowWorld !== worldBundle ||
        lastShadowDetailTier !== appliedDetailTier ||
        lastShadowConfidenceVisible !== confidenceVisible;
      shadowUpdate.sunShadowChanged =
        lastShadowFrustum !== sun.shadow.camera.right ||
        !lastShadowSunPos.equals(sun.position) ||
        !lastShadowTargetPos.equals(sun.target.position);
      shadowUpdate.currentNeedsUpdate = renderer.shadowMap.needsUpdate;
      shadowUpdate.atmosphereTransitionActive = atmosphere.transitionActive;
      if (resolveShadowMapNeedsUpdate(shadowUpdate)) {
        renderer.shadowMap.needsUpdate = true;
        sun.shadow.intensity = activeShadowIntensity;
        lastShadowWorld = worldBundle;
        lastShadowDetailTier = appliedDetailTier;
        lastShadowConfidenceVisible = confidenceVisible;
        lastShadowFrustum = sun.shadow.camera.right;
        lastShadowSunPos.copy(sun.position);
        lastShadowTargetPos.copy(sun.target.position);
      }
    }
    const shadowPassPending =
      renderer.shadowMap.enabled &&
      (renderer.shadowMap.autoUpdate || renderer.shadowMap.needsUpdate);
    infillColorDraws = 0;
    infillShadowDraws = 0;
    renderer.info.reset();
    life?.syncRender();
    drawScene();
    const shadowPassRan =
      shadowPassPending && (renderer.shadowMap.autoUpdate || !renderer.shadowMap.needsUpdate);
    host.dataset["memoryTextures"] = String(renderer.info.memory.textures);
    host.dataset["memoryGeometries"] = String(renderer.info.memory.geometries);
    const renderedAt = performance.now();
    frameMetrics.record(
      renderedAt,
      interactionActive || activeAnimation || atmosphere.rainVisible || atmosphere.transitionActive
        ? "active"
        : "idle",
    );
    if (lastMetricsSnapshotAt === 0 || renderedAt - lastMetricsSnapshotAt >= 250) {
      frameSnapshot = frameMetrics.snapshot();
      lastMetricsSnapshotAt = renderedAt;
    }
    markerPosition.set(homeCentre.x, homeMarkerY, homeCentre.z);
    const projected = projectMarkerAndCull(activeCamera, markerPosition, -0.06, markerProjection);
    marker.style.transform = `translate(-50%, -100%) translate(${projected.x * host.clientWidth}px, ${projected.y * host.clientHeight - 10}px)`;
    marker.style.visibility = projected.visible ? "visible" : "hidden";
    const cameraSettled = flyAnim === null;
    const atmosphereSettled = !atmosphere.transitionActive;
    const lifeMetrics = life ? life.metrics() : null;
    const drawCalls = renderer.info.render.calls;
    const triangles = renderer.info.render.triangles;
    const lifeAgentsCount = lifeMetrics ? lifeMetrics.agentCount : 0;
    const lifeRenderedAgentsCount = lifeMetrics ? lifeMetrics.renderedAgentCount : 0;
    const lifeTierValue = lifeMetrics ? lifeMetrics.tier : "none";
    renderFrameSeq += 1;
    if (shadowPassRan) {
      shadowUpdateEpoch += 1;
      lastShadowFrameDrawCalls = drawCalls;
      lastShadowFrameTriangles = triangles;
      if (lastShadowFrameDrawCalls > peakShadowFrameDrawCalls) {
        peakShadowFrameDrawCalls = lastShadowFrameDrawCalls;
      }
      if (lastShadowFrameTriangles > peakShadowFrameTriangles) {
        peakShadowFrameTriangles = lastShadowFrameTriangles;
      }
    }
    host.dataset["drawCalls"] = String(drawCalls);
    host.dataset["triangles"] = String(triangles);
    host.dataset["renderFrameSeq"] = String(renderFrameSeq);
    host.dataset["shadowFrameDrawCalls"] = String(lastShadowFrameDrawCalls);
    host.dataset["shadowFrameTriangles"] = String(lastShadowFrameTriangles);
    host.dataset["shadowFramePeakDrawCalls"] = String(peakShadowFrameDrawCalls);
    host.dataset["shadowFramePeakTriangles"] = String(peakShadowFrameTriangles);
    host.dataset["shadowUpdateEpoch"] = String(shadowUpdateEpoch);
    if (recordTelemetryHistory) {
      const livePose = captureCurrentPose();
      const targetText = `${livePose.target[0].toFixed(1)},${livePose.target[1].toFixed(1)},${livePose.target[2].toFixed(1)}`;
      const distanceText = livePose.distance.toFixed(1);
      const yawText = livePose.yaw.toFixed(2);
      const pitchText = livePose.pitch.toFixed(2);
      host.dataset["cameraTarget"] = targetText;
      host.dataset["cameraDistance"] = distanceText;
      host.dataset["cameraYaw"] = yawText;
      host.dataset["cameraPitch"] = pitchText;
      const telemetryEntry: TelemetryFrameLogEntry = {
        seq: renderFrameSeq,
        drawCalls,
        triangles,
        cameraSettled,
        atmosphereSettled,
        target: targetText,
        distance: distanceText,
        yaw: yawText,
        pitch: pitchText,
        detailTier: appliedDetailTier,
        lifeTier: lifeTierValue,
        lifeAgents: lifeAgentsCount,
        lifeRenderedAgents: lifeRenderedAgentsCount,
        infillColorDraws,
        infillShadowDraws,
      };
      frameLog.push(formatTelemetryFrameLogEntry(telemetryEntry));
      if (frameLog.length > FRAME_LOG_LIMIT) frameLog.shift();
      host.dataset["frameLog"] = frameLog.join(";");
      if (shadowPassRan) {
        shadowFrameLog.push(
          formatTelemetryFrameLogEntry({
            ...telemetryEntry,
            seq: shadowUpdateEpoch,
            drawCalls: lastShadowFrameDrawCalls,
            triangles: lastShadowFrameTriangles,
          }),
        );
        if (shadowFrameLog.length > SHADOW_FRAME_LOG_LIMIT) shadowFrameLog.shift();
        host.dataset["shadowFrameLog"] = shadowFrameLog.join(";");
      }
    }
    host.dataset["renderedFrames"] = String(frameSnapshot.renderedFrames);
    host.dataset["frameP50Ms"] = String(frameSnapshot.p50Ms ?? "");
    host.dataset["frameP95Ms"] = String(frameSnapshot.p95Ms ?? "");
    host.dataset["frameLongestMs"] = String(frameSnapshot.longestMs ?? "");
    host.dataset["frameSampleCount"] = String(frameSnapshot.sampleCount);
    host.dataset["idleRenderedFrames"] = String(frameMetrics.renderedFrames("idle"));
    host.dataset["worldMode"] = currentWorld.mode;
    host.dataset["worldRevision"] = String(currentWorld.revision);
    host.dataset["worldBuildings"] = String(currentWorld.world.buildings.length);
    host.dataset["worldRoads"] = String(currentWorld.world.roads.length);
    host.dataset["verificationStatus"] =
      currentWorld.world.manifest.verificationStatus ??
      (currentWorld.world.manifest.isSynthetic ? "synthetic" : "REAL_WORLD_NOT_VERIFIED");
    host.dataset["activeWorlds"] = worldBundle ? "1" : "0";
    host.dataset["cameraType"] = activeCamera.type;
    host.dataset["cameraSettled"] = String(cameraSettled);
    host.dataset["atmosphereSettled"] = String(atmosphereSettled);
    host.dataset["reducedMotion"] = String(isReducedMotion());
    if (life && lifeMetrics) {
      const m = lifeMetrics;
      host.dataset["lifeAgents"] = String(m.agentCount);
      host.dataset["lifeRenderedAgents"] = String(m.renderedAgentCount);
      host.dataset["lifeTier"] = m.tier;
      host.dataset["lifeClock"] = String(m.simulatedSeconds);
      if (lastLifeMetricsAt === 0 || renderedAt - lastLifeMetricsAt >= 250) {
        host.dataset["lifeVisible"] = String(life.group.visible);
        host.dataset["lifeCpuP50Ms"] = String(m.cpuP50Ms);
        host.dataset["lifeCpuP95Ms"] = String(m.cpuP95Ms);
        host.dataset["lifeCpuSamples"] = String(m.cpuSamples);
        host.dataset["lifeGraphReady"] = String(m.graphEnabled);
        host.dataset["povMode"] = life.pov.diagnostics().mode ?? "none";
        host.dataset["audioContexts"] = String(Number(audio.getDiagnostics().contextCreated));
        const audioMetrics = audio.getDiagnostics();
        host.dataset["audioVoices"] = String(audioMetrics.activeVoices);
        host.dataset["audioNodes"] = String(audioMetrics.nodeCount);
        host.dataset["audioTotalNodes"] = String(audioMetrics.totalNodeCount);
        host.dataset["audioState"] = audioMetrics.contextState;
        host.dataset["audioListeners"] = String(audioMetrics.listenerCount);
        lastLifeMetricsAt = renderedAt;
      }
    }
  }

  function lifeActive() {
    return life?.active() ?? false;
  }

  function cancelScheduledFrame() {
    if (softwareFrameTimer !== 0) {
      window.clearTimeout(softwareFrameTimer);
      softwareFrameTimer = 0;
    }
    cancelAnimationFrame(animationFrame);
    animationFrame = 0;
  }

  function scheduleFrame() {
    if (
      disposed ||
      !firstFrameReady ||
      document.hidden ||
      (isReducedMotion() && !lifeActive()) ||
      animationFrame !== 0 ||
      softwareFrameTimer !== 0
    )
      return;
    if (softwareRenderer) {
      softwareFrameTimer = window.setTimeout(() => {
        softwareFrameTimer = 0;
        if (!disposed && !document.hidden && animationFrame === 0) {
          animationFrame = requestAnimationFrame(tick);
        }
      }, 48);
      return;
    }
    animationFrame = requestAnimationFrame(tick);
  }

  function updateControls() {
    updatingControls = true;
    try {
      return controls.update();
    } finally {
      updatingControls = false;
    }
  }

  function tick(now: number) {
    animationFrame = 0;
    if (disposed || document.hidden) return;
    if (isReducedMotion() && !lifeActive()) {
      if (host.dataset["reducedMotion"] !== "true") {
        life?.configure();
        life?.update(0);
        lastLifeMetricsAt = 0;
        render();
      }
      return;
    }
    const delta = lastFrame === 0 ? 0.016 : Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;

    const atmosphereTransitionWasActive = atmosphere.transitionActive;
    atmosphere.tick(delta);
    // Input can dirty a stationary POV without requiring another moving frame.
    // Keep that final draw even when update() consumes the pending pose change.
    const lifeFrameRequested = lifeActive();
    life?.update(delta, frameSnapshot.p50Ms ? 1000 / frameSnapshot.p50Ms : 60, true);
    if (life) worldBundle?.setTrafficSignal(resolveTrafficSignalPhase(life.simulation.clock));
    if (life && now - lastPassbyAt > 1000 && useAppStore.getState().soundOn) {
      lastPassbyAt = now;
      const agent = life.simulation.agents.find((a) => a.active && a.kind === "motorbike");
      if (agent) {
        passbyPosition[0] = agent.x - perspectiveCamera.position.x;
        passbyPosition[1] = agent.y - perspectiveCamera.position.y;
        passbyPosition[2] = agent.z - perspectiveCamera.position.z;
        if (Math.hypot(passbyPosition[0], passbyPosition[2]) < 35) audio.passby(passbyEvent);
      }
    }

    let flyActive = false;
    let flyStepped = false;
    if (flyAnim) {
      const progress = Math.min(1, Math.max(0, (now - flyAnim.startedAt) / flyAnim.durationMs));
      const eased = 1 - Math.pow(1 - progress, 3);
      applyPoseImmediate(interpolateCameraPose(flyAnim.from, flyAnim.to, eased));
      flyStepped = true;
      if (progress >= 1) {
        flyAnim = null;
      } else flyActive = true;
    }

    const controlsChanged = controls.enabled ? updateControls() : false;
    const needsContinuation =
      flyActive ||
      controlsChanged ||
      atmosphere.rainVisible ||
      atmosphere.transitionActive ||
      lifeFrameRequested ||
      lifeActive();
    // Coalesce only continuous animation. The simulation advances even when the GPU is busy.
    if (needsContinuation && lifeActive() && frameFence.busy()) {
      scheduleFrame();
      return;
    }
    if (flyStepped || atmosphereTransitionWasActive || needsContinuation) {
      render(true);
    }
    if (needsContinuation) {
      scheduleFrame();
    }
  }

  function resize() {
    if (disposed || !host.clientWidth || !host.clientHeight) return;
    perspectiveCamera.aspect = host.clientWidth / host.clientHeight;
    perspectiveCamera.updateProjectionMatrix();
    syncDetailTier();
    renderer.setSize(host.clientWidth, host.clientHeight, false);
    // Rebuilding the orbit here would discard the target and pitch restored from a shared view.
    if (useAppStore.getState().viewMode === "topdown") applyPlan();
    render();
  }

  function onControlChange() {
    if (disposed || !controls.enabled || !worldRenderable()) return;
    const heading =
      (Math.atan2(
        perspectiveCamera.position.x - centre.x,
        perspectiveCamera.position.z - centre.z,
      ) *
        180) /
      Math.PI;
    const zoom = THREE.MathUtils.clamp(
      (dioramaSpan * 1.15) / perspectiveCamera.position.distanceTo(controls.target),
      0.25,
      4,
    );
    syncingControlsState = true;
    try {
      useAppStore.setState({ heading: (heading + 360) % 360, zoom });
    } finally {
      syncingControlsState = false;
    }
    if (!updatingControls) {
      render();
      scheduleFrame();
    }
  }

  function onControlStart() {
    flyAnim = null;
    interactionActive = true;
  }
  function onControlEnd() {
    interactionActive = false;
    frameMetrics.reset();
    window.clearTimeout(interactionTimer);
  }

  function transientInteraction() {
    interactionActive = true;
    window.clearTimeout(interactionTimer);
    interactionTimer = window.setTimeout(() => {
      interactionActive = planPointers.size > 0;
      if (!interactionActive) frameMetrics.reset();
    }, 120);
  }

  function onPlanPointerDown(event: PointerEvent) {
    if (!worldRenderable()) return;
    if (event.isPrimary && (event.pointerType !== "mouse" || event.button === 0) && !tapStart) {
      tapStart = {
        pointerId: event.pointerId,
        pos: new THREE.Vector2(event.clientX, event.clientY),
      };
    } else if (tapStart && tapStart.pointerId !== event.pointerId) {
      tapStart = null;
    }
    if (useAppStore.getState().viewMode !== "topdown") return;
    canvas.setPointerCapture(event.pointerId);
    interactionActive = true;
    planPointers.set(event.pointerId, new THREE.Vector2(event.clientX, event.clientY));
    planPointerStarts.set(event.pointerId, new THREE.Vector2(event.clientX, event.clientY));
    if (planPointers.size === 2) {
      const [first, second] = [...planPointers.values()];
      lastPinchDistance = first && second ? first.distanceTo(second) : null;
    }
    event.preventDefault();
  }

  function clampPlanCentre() {
    if (privatePlanFrame) {
      const clamped = clampPrivatePlanCentre(planCentre, privatePlanFrame.panBounds);
      planCentre.set(clamped.x, 0, clamped.z);
      return;
    }
    const limit = span * 0.4;
    planCentre.x = THREE.MathUtils.clamp(planCentre.x, centre.x - limit, centre.x + limit);
    planCentre.z = THREE.MathUtils.clamp(planCentre.z, centre.z - limit, centre.z + limit);
  }

  function applyPlanPan(deltaX: number, deltaY: number) {
    const metres = metresPerCssPixel(planCamera, Math.max(host.clientHeight, 1));
    planCentre.x -= deltaX * metres;
    planCentre.z -= deltaY * metres;
    clampPlanCentre();
    planPanRevision += 1;
    host.dataset["planPanRevision"] = String(planPanRevision);
    applyPlan();
    render();
  }

  function onPlanPointerMove(event: PointerEvent) {
    if (!worldRenderable()) return;
    if (useAppStore.getState().viewMode !== "topdown") return;
    const previous = planPointers.get(event.pointerId);
    if (!previous) return;
    const next = new THREE.Vector2(event.clientX, event.clientY);
    planPointers.set(event.pointerId, next);
    if (planPointers.size === 1) {
      applyPlanPan(next.x - previous.x, next.y - previous.y);
    } else if (planPointers.size === 2) {
      const [first, second] = [...planPointers.values()];
      const currentDistance = first && second ? first.distanceTo(second) : null;
      if (currentDistance && lastPinchDistance && lastPinchDistance > 0) {
        const state = useAppStore.getState();
        state.setZoom(state.zoom * (currentDistance / lastPinchDistance));
      }
      lastPinchDistance = currentDistance;
    }
    event.preventDefault();
  }

  function resolveSelectedFeatureInfo(selection: FeatureSelection): SelectedFeatureInfo | null {
    if (!("world" in currentWorld)) return null;
    return buildSelectedFeatureInfo(currentWorld.world, selection);
  }

  function onPlanPointerEnd(event: PointerEvent) {
    const startTap = tapStart;
    if (event.type === "pointercancel" || startTap?.pointerId === event.pointerId) {
      tapStart = null;
    }
    if (
      event.type === "pointerup" &&
      startTap &&
      startTap.pointerId === event.pointerId &&
      worldBundle &&
      worldRenderable()
    ) {
      const state = useAppStore.getState();
      if (
        (state.viewMode === "diorama" || state.viewMode === "topdown") &&
        isTap(startTap.pos, new THREE.Vector2(event.clientX, event.clientY), 6)
      ) {
        const rect = canvas.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          pointerNdc.set(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1,
          );
          const hiddenLayers = new Set<string>();
          if (!state.showTrees) hiddenLayers.add("trees");
          if (state.viewMode === "topdown") hiddenLayers.add("props");
          const selection = pickFeature(
            raycaster,
            pointerNdc,
            activeCamera,
            worldBundle.group,
            hiddenLayers,
          );
          const nextInfo = selection ? resolveSelectedFeatureInfo(selection) : null;
          if (nextInfo || state.selectedFeature) {
            state.setSelectedFeature(nextInfo);
          }
        }
      }
    }
    if (!planPointers.has(event.pointerId)) return;
    planPointers.delete(event.pointerId);
    planPointerStarts.delete(event.pointerId);
    interactionActive = planPointers.size > 0;
    if (!interactionActive) frameMetrics.reset();
    if (planPointers.size < 2) lastPinchDistance = null;
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  }

  function onPlanWheel(event: WheelEvent) {
    if (!worldRenderable()) return;
    if (useAppStore.getState().viewMode !== "topdown") return;
    event.preventDefault();
    transientInteraction();
    const state = useAppStore.getState();
    state.setZoom(state.zoom * (event.deltaY < 0 ? 1.12 : 0.89));
  }

  function onVisibility() {
    cancelScheduledFrame();
    lastFrame = 0;
    frameMetrics.reset();
    applyEnvironment(true);
    if (document.hidden) audio.suspend();
    if (!document.hidden && !disposed) {
      render();
      scheduleFrame();
    }
  }

  function onMotion() {
    cancelScheduledFrame();
    lastFrame = 0;
    frameMetrics.reset();
    life?.configure();
    life?.update(0);
    lastLifeMetricsAt = 0;
    render();
    if (
      !isReducedMotion() &&
      !document.hidden &&
      !disposed &&
      (atmosphere.rainVisible || atmosphere.transitionActive || lifeActive())
    ) {
      scheduleFrame();
    }
  }

  function onKey(event: KeyboardEvent) {
    if (!worldRenderable()) return;
    if (event.target !== canvas) return;
    const state = useAppStore.getState();
    if (state.viewMode === "walk" || state.viewMode === "ride") return;
    transientInteraction();
    if (state.viewMode === "topdown") {
      const key = event.key.toLowerCase();
      const deltas: Record<string, readonly [number, number]> = {
        arrowleft: [24, 0],
        a: [24, 0],
        arrowright: [-24, 0],
        d: [-24, 0],
        arrowup: [0, 24],
        w: [0, 24],
        arrowdown: [0, -24],
        s: [0, -24],
      };
      const delta = deltas[key];
      if (delta) {
        event.preventDefault();
        applyPlanPan(delta[0], delta[1]);
      }
      if (key === "r") {
        event.preventDefault();
        state.resetView();
      }
      if (key === "+" || key === "=") {
        event.preventDefault();
        state.zoomIn();
      }
      if (key === "-") {
        event.preventDefault();
        state.zoomOut();
      }
      return;
    }
    if (event.key === "ArrowLeft" || event.key.toLowerCase() === "a") {
      event.preventDefault();
      state.setHeading(state.heading - 8);
    }
    if (event.key === "ArrowRight" || event.key.toLowerCase() === "d") {
      event.preventDefault();
      state.setHeading(state.heading + 8);
    }
    if (event.key === "ArrowUp" || event.key.toLowerCase() === "w") {
      event.preventDefault();
      state.zoomIn();
    }
    if (event.key === "ArrowDown" || event.key.toLowerCase() === "s") {
      event.preventDefault();
      state.zoomOut();
    }
    if (event.key.toLowerCase() === "r") {
      event.preventDefault();
      state.resetView();
    }
  }

  function handleContextLost(event: Event) {
    frameFence.clear();
    event.preventDefault();
    flyAnim = null;
    bindCapture(null);
    bindPostcardCapture(null);
    bindCameraPoseReader(null);
    onContextLost();
  }

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(host);
  controls.addEventListener("change", onControlChange);
  controls.addEventListener("start", onControlStart);
  controls.addEventListener("end", onControlEnd);
  document.addEventListener("visibilitychange", onVisibility);
  motion.addEventListener("change", onMotion);
  canvas.addEventListener("keydown", onKey);
  canvas.addEventListener("pointerdown", onPlanPointerDown);
  canvas.addEventListener("pointermove", onPlanPointerMove);
  canvas.addEventListener("pointerup", onPlanPointerEnd);
  canvas.addEventListener("pointercancel", onPlanPointerEnd);
  canvas.addEventListener("wheel", onPlanWheel, { passive: false });
  canvas.addEventListener("webglcontextlost", handleContextLost);
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "application");

  const unsubscribeStore = useAppStore.subscribe((state, previous) => {
    if (disposed) return;
    let needsRender = false;
    let needsSchedule = false;
    if (state.detailTier !== previous.detailTier) {
      syncDetailTier(state);
      needsRender = true;
      if (lifeActive()) needsSchedule = true;
    }
    if (
      state.lifeEnabled !== previous.lifeEnabled ||
      state.lifeDensity !== previous.lifeDensity ||
      state.ridePaused !== previous.ridePaused ||
      state.timeSpeed !== previous.timeSpeed ||
      state.realTimeEnabled !== previous.realTimeEnabled
    ) {
      life?.configure();
      life?.update(0);
      // Publish the paused/configured clock now, not a throttled pre-pause snapshot.
      lastLifeMetricsAt = 0;
      needsRender = true;
      if (lifeActive()) needsSchedule = true;
    }
    if (["walk", "ride"].includes(previous.viewMode) && !["walk", "ride"].includes(state.viewMode))
      restorePovCamera = true;
    if (state.viewReset !== previous.viewReset) {
      flyAnim = null;
      appliedFlyId = 0;
      resetPlanCentre();
      planPanRevision += 1;
      host.dataset["planPanRevision"] = String(planPanRevision);
    }
    const newFlyRequest =
      state.cameraFlyRequest && state.cameraFlyRequest.id !== appliedFlyId
        ? state.cameraFlyRequest
        : null;
    if (newFlyRequest) {
      appliedFlyId = newFlyRequest.id;
      if (
        ["walk", "ride"].includes(previous.viewMode) &&
        !["walk", "ride"].includes(state.viewMode)
      ) {
        life?.setMode(null);
        restorePovCamera = false;
      }
      if (startCameraFly(newFlyRequest.target, true)) {
        needsRender = true;
      }
    } else if (
      state.viewMode !== previous.viewMode ||
      state.heading !== previous.heading ||
      state.zoom !== previous.zoom ||
      state.viewReset !== previous.viewReset
    ) {
      if (!syncingControlsState) {
        flyAnim = null;
        applyView(false);
        needsRender = true;
      }
    }
    if (
      state.showTrees !== previous.showTrees ||
      state.showLabels !== previous.showLabels ||
      state.language !== previous.language ||
      state.illustrativeDetails !== previous.illustrativeDetails ||
      state.viewMode !== previous.viewMode
    ) {
      updateLayerVisibility();
      needsRender = true;
    }
    if (
      state.weather !== previous.weather ||
      state.festival !== previous.festival ||
      state.viewMode !== previous.viewMode ||
      state.timeOfDayMinutes !== previous.timeOfDayMinutes ||
      state.soundOn !== previous.soundOn ||
      state.selectedDate !== previous.selectedDate ||
      state.season !== previous.season ||
      state.atmosphereEnabled !== previous.atmosphereEnabled
    ) {
      const clockTickOnly =
        state.weather === previous.weather &&
        state.festival === previous.festival &&
        state.viewMode === previous.viewMode &&
        Math.abs(state.timeOfDayMinutes - previous.timeOfDayMinutes) <= 2;
      applyEnvironment(clockTickOnly || state.viewMode !== previous.viewMode);
      needsRender = true;
      if (atmosphere.rainVisible || atmosphere.transitionActive || lifeActive()) {
        needsSchedule = true;
      }
    }
    if (
      state.viewMode !== previous.viewMode &&
      (state.viewMode === "walk" || state.viewMode === "ride") &&
      state.selectedFeature !== null
    ) {
      useAppStore.getState().setSelectedFeature(null);
    }
    if (state.selectedFeature !== previous.selectedFeature) {
      worldBundle?.setSelectedFeature(state.selectedFeature?.id ?? null);
      needsRender = true;
    }
    if (needsRender) render();
    if (needsSchedule) scheduleFrame();
  });

  const unsubscribeWorld = homeWorldSession.subscribe((snapshot) => {
    if (disposed) return;
    currentWorld = snapshot;
    mountWorld();
    applyEnvironment(true);
    updateLayerVisibility();
    atmosphere.warm(lighting, activeCamera);
    render();
    if (atmosphere.rainVisible || atmosphere.transitionActive || lifeActive()) scheduleFrame();
  });

  let previousConfidence = isConfidenceVisible();
  const unsubscribeConfidence = subscribeConfidenceVisibility(() => {
    const inspecting = isConfidenceVisible();
    if (disposed || inspecting === previousConfidence) return;
    previousConfidence = inspecting;
    worldBundle?.setConfidenceVisible(inspecting);
    const { selectedFeature, setSelectedFeature } = useAppStore.getState();
    if (
      selectedFeature?.kind === "building" &&
      "world" in currentWorld &&
      currentWorld.world === HOME_NEIGHBORHOOD
    ) {
      const landmarks = planFocalLandmarks(currentWorld.world, getHomeMassingPlan());
      const tower = landmarks?.tower;
      if (
        selectedFeature.id === landmarks?.northeast.localId ||
        (!inspecting && landmarks?.yardFrontages.has(selectedFeature.id))
      ) {
        setSelectedFeature(null);
      } else if (tower && selectedFeature.id === tower.corner.localId) {
        const source = { featureId: selectedFeature.id, featureType: "building" } as const;
        setSelectedFeature(resolveSelectedFeatureInfo(inspecting ? source : tower.selection));
      } else if (inspecting && selectedFeature.estimated) {
        setSelectedFeature(null);
      }
    }
    syncInfillTelemetry();
    life?.configure();
    life?.update(0);
    render();
  });

  bindLifeCommands((command) => {
    if (!life || disposed) return;
    if (command.kind === "soundGesture") audio.gesture();
    if (command.kind === "move") {
      life.pov.move({ x: command.right, z: command.forward });
      scheduleFrame();
    }
    if (command.kind === "pause")
      useAppStore.setState({ ridePaused: !useAppStore.getState().ridePaused });
    if (command.kind === "pointerLock") {
      try {
        const result = canvas.requestPointerLock?.();
        if (result && "catch" in result) void result.catch(() => {});
      } catch {
        /* Unsupported/denied: dragging remains available. */
      }
    }
    if (command.kind === "orientation")
      void life.pov
        .requestOrientationPermission()
        .then((orientation) => updateLifeStatus({ orientation }));
  });
  mountWorld();
  updateLayerVisibility();
  applyEnvironment(true);
  resize();
  // Queue the visible state's programs; the startup sequence waits for them, then draws.
  lighting.compile(scene, activeCamera);
  const parallelCompile = renderer.extensions.has("KHR_parallel_shader_compile");
  const startup = runStartupSequence(
    {
      // Without the extension a program reports ready at once and links on first use.
      programsPending: () =>
        parallelCompile &&
        (renderer.info.programs ?? []).some(
          (program) => !(program as unknown as { isReady: () => boolean }).isReady(),
        ),
      stopped: () => disposed || renderer.getContext().isContextLost(),
      firstFrame: () => {
        firstFrameReady = true;
        render();
        if (atmosphere.rainVisible || lifeActive()) scheduleFrame();
      },
      warmVariant: (index) => {
        const total = atmosphere.warm(lighting, activeCamera, { start: index, end: index + 1 });
        host.dataset["startupVariants"] = `${Math.min(index + 1, total)}/${total}`;
        return total;
      },
    },
    {
      pollMs: STARTUP_PROGRAM_POLL_MS,
      timeoutMs: STARTUP_PROGRAM_TIMEOUT_MS,
      now: () => performance.now(),
      setTimer: (callback, ms) => window.setTimeout(callback, ms),
      clearTimer: (id) => window.clearTimeout(id),
    },
  );
  bindCameraPoseReader(() => (disposed || !worldRenderable() ? null : captureCurrentPose()));
  bindRealStreetView(() => {
    if (disposed || !worldRenderable()) return null;
    const mode = useAppStore.getState().viewMode;
    if (mode === "real") return null;
    const target =
      mode === "topdown"
        ? planCentre
        : mode === "walk" || mode === "ride"
          ? perspectiveCamera.position
          : controls.target;
    const direction = activeCamera.getWorldDirection(new THREE.Vector3());
    return {
      target: { x: target.x, y: target.y, z: target.z },
      direction: { x: direction.x, y: direction.y, z: direction.z },
      mode: mode === "ride" ? "walk" : mode,
      zoom: 19,
    };
  });
  bindCapture(() => {
    if (!firstFrameReady || !worldRenderable() || document.hidden) return null;
    const captureStartedAt = performance.now();
    render();
    const image = canvas.toDataURL("image/png");
    host.dataset["captureLatencyMs"] = String(performance.now() - captureStartedAt);
    return image;
  });
  bindPostcardCapture(async (targetWidth, targetHeight) => {
    if (disposed || !firstFrameReady || !worldRenderable() || document.hidden) {
      throw new Error("SCENE_UNAVAILABLE");
    }
    const prevSize = renderer.getSize(new THREE.Vector2());
    const prevAspect = perspectiveCamera.aspect;
    try {
      renderer.setPixelRatio(1);
      renderer.setSize(targetWidth, targetHeight, false);
      if (activeCamera === planCamera) {
        configurePlanCamera(planCamera, {
          ...planConfig(),
          viewportWidthCss: targetWidth,
          viewportHeightCss: targetHeight,
        });
      } else {
        perspectiveCamera.aspect = targetWidth / targetHeight;
        perspectiveCamera.updateProjectionMatrix();
      }
      renderer.info.reset();
      lighting.render(scene, activeCamera);
      return await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error("CAPTURE_ENCODE_FAILED"))),
          "image/png",
        );
      });
    } finally {
      restoreViewportAfterPostcardCapture({
        disposed,
        renderer,
        perspectiveCamera,
        hostWidth: host.clientWidth,
        hostHeight: host.clientHeight,
        fallbackWidth: prevSize.x,
        fallbackHeight: prevSize.y,
        fallbackAspect: prevAspect,
        syncDetailTier: () => {
          syncDetailTier();
        },
        applyPlanCameraIfActive: () => {
          if (activeCamera === planCamera) {
            configurePlanCamera(planCamera, planConfig());
          }
        },
        render: () => {
          render();
        },
      });
    }
  });

  return {
    ready: startup.ready,
    setLabel(label) {
      canvas.setAttribute("aria-label", label);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearCameraTelemetry();
      flyAnim = null;
      bindCapture(null);
      bindPostcardCapture(null);
      bindCameraPoseReader(null);
      bindRealStreetView(null);
      window.clearTimeout(interactionTimer);
      startup.stop();
      cancelScheduledFrame();
      unsubscribeStore();
      unsubscribeWorld();
      unsubscribeConfidence();
      resizeObserver.disconnect();
      controls.removeEventListener("start", onControlStart);
      controls.removeEventListener("end", onControlEnd);
      controls.dispose();
      audio.dispose();
      resetLifeSession();
      document.removeEventListener("visibilitychange", onVisibility);
      motion.removeEventListener("change", onMotion);
      canvas.removeEventListener("keydown", onKey);
      canvas.removeEventListener("pointerdown", onPlanPointerDown);
      canvas.removeEventListener("pointermove", onPlanPointerMove);
      canvas.removeEventListener("pointerup", onPlanPointerEnd);
      canvas.removeEventListener("pointercancel", onPlanPointerEnd);
      canvas.removeEventListener("wheel", onPlanWheel);
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      disposeWorld();
      moon.dispose();
      ground.geometry.dispose();
      (ground.material as THREE.Material).dispose();
      materials.forEach((material) => material.dispose());
      atmosphere.dispose();
      frameFence.clear();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
