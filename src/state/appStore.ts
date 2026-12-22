import { create } from "zustand";
import { parseIsoDate } from "@/atmosphere/calendar";
import { vietnamDateTime } from "@/atmosphere/clock";
import { SITE_CONFIG } from "@/config/site";
import { keepMoment, releaseMoment, clearMomentBlobs } from "@/memories/moments";
import type { CameraFlyTarget } from "@/world/cameraPresets";
import type { DetailTier } from "@/world/enrichment/schema";

export type TimeSpeed = 0 | 1 | 4;
export type Weather = "sunny" | "cloudy" | "rain" | "storm";
export type Festival = "normal" | "tet" | "midautumn" | "christmas" | "reunification" | "national";
export type Season = "auto" | "dry" | "wet";
export type ViewMode = "diorama" | "walk" | "topdown" | "real" | "ride";
export type Language = "vi" | "en";
export type SceneDetailPreference = "auto" | DetailTier;

export function resolveSceneDetailTier(
  preference: SceneDetailPreference,
  maxTextureSize: number,
  viewportWidth: number,
  viewportHeight = viewportWidth,
): DetailTier {
  if (preference !== "auto") return preference;
  const shortSide = Math.min(viewportWidth, viewportHeight);
  const longSide = Math.max(viewportWidth, viewportHeight);
  const compact = shortSide < 600 || (shortSide < 768 && longSide < 1024);
  return maxTextureSize <= 4096 || compact ? "low" : "mid";
}

export function nextDetailTier(current: DetailTier): DetailTier {
  return current === "low" ? "mid" : current === "mid" ? "high" : "low";
}

export interface PlanMeasurement {
  metresPerCssPixel: number;
  revision: number;
  minZoom?: number;
  maxZoom?: number;
}

export interface SelectedFeatureInfo {
  id: string;
  kind: "building" | "road";
  nameVi: string;
  nameEn: string;
  subtitleVi?: string;
  subtitleEn?: string;
  heightMetres?: number;
  levels?: number;
  roofType?: string;
  roadClass?: string;
  widthMetres?: number;
  estimated?: boolean;
  provenanceSource?: string;
}

export interface AppState {
  selectedDate: string;
  timeOfDayMinutes: number;
  season: Season;
  festivalAuto: boolean;
  atmosphereEnabled: boolean;
  floodLevel: number;
  timeSpeed: TimeSpeed;
  realTimeEnabled: boolean;
  weather: Weather;
  realWeatherEnabled: boolean;
  realWeatherKind: Weather | null;
  festival: Festival;
  viewMode: ViewMode;
  heading: number;
  zoom: number;
  soundOn: boolean;
  lifeEnabled: boolean;
  illustrativeDetails: boolean;
  lifeDensity: number;
  detailTier: SceneDetailPreference;
  trafficTier: SceneDetailPreference;
  ridePaused: boolean;
  language: Language;
  loadingProgress: number;
  sceneStatus: "loading" | "ready" | "fallback";
  viewReset: number;
  cameraFlyRequest: { id: number; target: CameraFlyTarget } | null;
  showTrees: boolean;
  showLabels: boolean;
  uiHidden: boolean;
  planMeasurement: PlanMeasurement | null;
  selectedFeature: SelectedFeatureInfo | null;
  moments: { id: number; minutes: number }[];
  addMoment: (image: string) => void;
  clearMoments: () => void;
  setSelectedDate: (date: string) => void;
  setTimeOfDayMinutes: (m: number) => void;
  setSeason: (season: Season) => void;
  setFestivalAuto: (enabled: boolean) => void;
  setAtmosphereEnabled: (enabled: boolean) => void;
  setFloodLevel: (level: number) => void;
  setTimeSpeed: (s: TimeSpeed) => void;
  setRealTimeEnabled: (v: boolean) => void;
  setWeather: (w: Weather) => void;
  setRealWeatherKind: (w: Weather | null) => void;
  setRealWeatherEnabled: (v: boolean) => void;
  setFestival: (f: Festival) => void;
  setViewMode: (v: ViewMode) => void;
  setHeading: (deg: number) => void;
  setZoom: (zoom: number) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  flyToCamera: (target: CameraFlyTarget) => void;
  /** Restore the default camera state without changing the world origin. */
  resetView: () => void;
  toggleSound: () => void;
  setLifeEnabled: (enabled: boolean) => void;
  setIllustrativeDetails: (enabled: boolean) => void;
  setLifeDensity: (density: number) => void;
  setDetailTier: (tier: SceneDetailPreference) => void;
  setTrafficTier: (tier: SceneDetailPreference) => void;
  cycleDetailTier: (effectiveTier?: DetailTier) => void;
  setRidePaused: (paused: boolean) => void;
  toggleTrees: () => void;
  toggleLabels: () => void;
  setUiHidden: (hidden: boolean) => void;
  setPlanMeasurement: (measurement: PlanMeasurement | null) => void;
  setSelectedFeature: (feature: SelectedFeatureInfo | null) => void;
  setLanguage: (l: Language) => void;
  setLoadingProgress: (p: number) => void;
}

const wrapMinutes = (m: number) => ((Math.round(m) % 1440) + 1440) % 1440;

function zoomLimit(state: AppState) {
  return state.viewMode === "topdown" ? (state.planMeasurement?.maxZoom ?? 4) : 4;
}

function minimumZoom(state: AppState) {
  return state.viewMode === "topdown" ? (state.planMeasurement?.minZoom ?? 0.25) : 0.25;
}

export const useAppStore = create<AppState>((set) => ({
  selectedDate: vietnamDateTime().date,
  timeOfDayMinutes: SITE_CONFIG.defaultTime,
  season: "auto",
  festivalAuto: true,
  atmosphereEnabled: true,
  floodLevel: 0,
  timeSpeed: 1,
  realTimeEnabled: false,
  weather: SITE_CONFIG.defaultWeather,
  realWeatherEnabled: false,
  realWeatherKind: null,
  festival: "normal",
  viewMode: SITE_CONFIG.defaultViewMode,
  heading: 330,
  zoom: 1,
  soundOn: false,
  lifeEnabled: true,
  illustrativeDetails: true,
  lifeDensity: 1,
  detailTier: "auto",
  trafficTier: "auto",
  ridePaused: false,
  language: "vi",
  loadingProgress: 0,
  sceneStatus: "loading",
  viewReset: 0,
  cameraFlyRequest: null,
  showTrees: true,
  showLabels: true,
  uiHidden: false,
  planMeasurement: null,
  selectedFeature: null,
  moments: [],
  addMoment: (image) => {
    const id = keepMoment(image);
    if (id === null) return;
    set((s) => {
      s.moments.slice(3).forEach((moment) => releaseMoment(moment.id));
      return { moments: [{ id, minutes: s.timeOfDayMinutes }, ...s.moments].slice(0, 4) };
    });
  },
  clearMoments: () => {
    clearMomentBlobs();
    set({ moments: [] });
  },
  setSelectedDate: (selectedDate) => {
    if (parseIsoDate(selectedDate)) set({ selectedDate });
  },
  setTimeOfDayMinutes: (m) => set({ timeOfDayMinutes: wrapMinutes(m) }),
  setSeason: (season) => set({ season }),
  setFestivalAuto: (festivalAuto) => set({ festivalAuto }),
  setAtmosphereEnabled: (atmosphereEnabled) => set({ atmosphereEnabled }),
  setFloodLevel: (floodLevel) =>
    set({ floodLevel: Math.max(0, Math.min(1, Number.isFinite(floodLevel) ? floodLevel : 0)) }),
  setTimeSpeed: (timeSpeed) => set({ timeSpeed }),
  setRealTimeEnabled: (realTimeEnabled) => set({ realTimeEnabled }),
  setWeather: (weather) => set({ weather, realWeatherEnabled: false, realWeatherKind: null }),
  setRealWeatherKind: (realWeatherKind) => set({ realWeatherKind }),
  setRealWeatherEnabled: (realWeatherEnabled) =>
    set(
      realWeatherEnabled ? { realWeatherEnabled } : { realWeatherEnabled, realWeatherKind: null },
    ),
  setFestival: (festival) => set({ festival }),
  setViewMode: (viewMode) =>
    set((state) => ({
      viewMode,
      ridePaused: viewMode === "ride" && state.viewMode === "ride" && state.ridePaused,
      // A long private-world perspective can hit OrbitControls' distance cap;
      // Plan begins at its own 1× core, without resetting an active Plan zoom.
      zoom:
        viewMode === "topdown"
          ? state.viewMode === "topdown"
            ? state.zoom
            : 1
          : Math.max(0.25, Math.min(state.zoom, 4)),
    })),
  setHeading: (deg) => set({ heading: ((deg % 360) + 360) % 360 }),
  setZoom: (zoom) => set((s) => ({ zoom: Math.max(minimumZoom(s), Math.min(zoomLimit(s), zoom)) })),
  zoomIn: () => set((s) => ({ zoom: Math.min(zoomLimit(s), +(s.zoom * 1.25).toFixed(3)) })),
  zoomOut: () => set((s) => ({ zoom: Math.max(minimumZoom(s), +(s.zoom / 1.25).toFixed(3)) })),
  flyToCamera: (target) =>
    set((s) => ({
      viewMode: target.mode ?? "diorama",
      ...(target.zoom !== undefined ? { zoom: Math.max(0.25, Math.min(4, target.zoom)) } : {}),
      cameraFlyRequest: { id: (s.cameraFlyRequest?.id ?? 0) + 1, target },
    })),
  resetView: () =>
    set((s) => ({
      zoom: 1,
      heading: 0,
      viewMode: "diorama",
      viewReset: s.viewReset + 1,
      cameraFlyRequest: null,
    })),
  toggleSound: () => set((s) => ({ soundOn: !s.soundOn })),
  setLifeEnabled: (lifeEnabled) => set({ lifeEnabled }),
  setIllustrativeDetails: (illustrativeDetails) => set({ illustrativeDetails }),
  setLifeDensity: (density) =>
    set({ lifeDensity: Math.max(0, Math.min(1, Number.isFinite(density) ? density : 0)) }),
  setDetailTier: (detailTier) => set({ detailTier }),
  setTrafficTier: (trafficTier) => set({ trafficTier }),
  cycleDetailTier: (effectiveTier = "mid") =>
    set((s) => {
      const next = nextDetailTier(s.detailTier === "auto" ? effectiveTier : s.detailTier);
      return { detailTier: next, trafficTier: next };
    }),
  setRidePaused: (ridePaused) => set({ ridePaused }),
  toggleTrees: () => set((s) => ({ showTrees: !s.showTrees })),
  setUiHidden: (uiHidden) => set(uiHidden ? { uiHidden, selectedFeature: null } : { uiHidden }),
  toggleLabels: () => set((s) => ({ showLabels: !s.showLabels })),
  setPlanMeasurement: (planMeasurement) =>
    set((s) => ({
      planMeasurement,
      zoom: Math.max(
        planMeasurement?.minZoom ?? 0.25,
        Math.min(s.zoom, planMeasurement?.maxZoom ?? 4),
      ),
    })),
  setSelectedFeature: (selectedFeature) => set({ selectedFeature }),
  setLanguage: (language) => set({ language }),
  setLoadingProgress: (p) => set({ loadingProgress: Math.max(0, Math.min(1, p)) }),
}));
