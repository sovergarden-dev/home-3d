import { createHash } from "node:crypto";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string;
    children: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

import * as THREE from "three";
import { Dock } from "@/components/overlay/Dock";
import { FeatureInspectorCard } from "@/components/overlay/FeatureInspectorCard";
import { HomeRealStreetButton } from "@/components/overlay/HomeRealStreetButton";
import { SceneExtras } from "@/components/overlay/SceneExtras";
import { bindRealStreetView } from "@/engine/view/externalMapView";
import { useSceneShortcuts } from "@/components/overlay/useSceneShortcuts";
import { createAtmosphereLayer } from "@/engine/atmosphere";
import {
  createFocalStreetscape,
  HANDCRAFTED_FOCAL_BUILDING_IDS,
} from "@/engine/world/focalStreetscape";
import { createLifeSimulation, resolveTrafficSignalPhase } from "@/engine/life/simulation";
import { HOME_SIGNAL_INTERSECTION } from "@/engine/life/routing";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import {
  FOCAL_BUILDING_SUBTITLES,
  resolveBuildingDisplayName,
  resolveRoadDisplayName,
} from "@/world/neighborhoodLabels";
import { centerMarkerLabels } from "@/components/overlay/centerMarkerLabels";
import { TopActions } from "@/components/overlay/TopActions";
import { TopInfo } from "@/components/overlay/TopInfo";
import { PUBLIC_BUILD_VERSION } from "@/config/buildInfo";
import { About } from "@/routes/gioi-thieu";
import { en as enDict } from "@/i18n/en";
import { vi as viDict } from "@/i18n/vi";
import { useAppStore } from "@/state/appStore";
import { useClock } from "@/components/overlay/useClock";
import {
  clampPrivatePlanCentre,
  derivePrivateWorldPlanFrame,
} from "@/engine/view/privateWorldPlanFrame";
import homeGeoreferenceDocument from "@/world/data/homeNeighborhood.georef.json";
import homePackageDocument from "@/world/data/homeNeighborhood.json";
import type { WorldData } from "@/world/schema";
import {
  HOME_CENTER_CONFIRMATION,
  HOME_GEOREFERENCE,
  HOME_NEIGHBORHOOD,
} from "@/world/homeNeighborhood";
import { homeWorldSession } from "@/world/homeWorldSession";

const initialState = useAppStore.getState();

beforeEach(() => {
  useAppStore.setState(initialState, true);
});

function ClockHarness() {
  useClock();
  return null;
}

function ShortcutHarness() {
  useSceneShortcuts();
  return null;
}

describe("fixed home experience", () => {
  it("shows four always-visible time and weather presets without live backdrop blur", () => {
    const { container } = render(<Dock />);
    expect(container.querySelector("[role='region']")?.className).not.toMatch(/backdrop-blur/);
    expect(
      screen.getAllByRole("radiogroup").map((group) => group.getAttribute("aria-label")),
    ).toEqual(["Thời gian", "Thời tiết"]);
    expect(screen.getAllByRole("radio").map((radio) => radio.textContent?.trim())).toEqual([
      "Chiều",
      "Tối",
      "Nắng",
      "Mưa",
    ]);
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.queryByText("Góc phố")).not.toBeInTheDocument();
  });

  it("applies selected time and weather presets", () => {
    render(<Dock />);
    fireEvent.click(screen.getByRole("radio", { name: "Tối" }));
    fireEvent.click(screen.getByRole("radio", { name: "Mưa" }));
    expect(useAppStore.getState()).toMatchObject({ timeOfDayMinutes: 1170, weather: "storm" });
  });

  it("localizes the fixed home label, omits unknown SHA, and renders all four presets", () => {
    render(
      <>
        <TopInfo />
        <TopActions />
        <Dock />
      </>,
    );
    expect(screen.getByText("Nhà của tôi")).toBeInTheDocument();
    const buildInfo = screen.getByTestId("build-info");
    expect(buildInfo).not.toHaveTextContent(/SHA|không xác định/);
    expect(buildInfo).toHaveAttribute("title", PUBLIC_BUILD_VERSION);
    expect(screen.getByRole("link", { name: /OpenStreetMap contributors/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /OpenStreetMap contributors/ })).toHaveAttribute(
      "href",
      "https://www.openstreetmap.org/copyright",
    );
    expect(screen.getByRole("link", { name: "Giới thiệu" })).toHaveAttribute("href", "/gioi-thieu");
    act(() => useAppStore.getState().setLanguage("en"));
    expect(screen.getByText("My house")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "About" })).toHaveAttribute("href", "/gioi-thieu");
    for (const label of ["Afternoon", "Evening", "Sunny", "Rain"]) {
      expect(screen.getByRole("radio", { name: label })).toBeInTheDocument();
    }
  });

  it("renders a compact 7-char SHA in TopInfo with full 40-char SHA in title, sr-only, and About", async () => {
    const sampleSha = "8f4badc0de2e217fa98e92af9a21bcdefabf5d26";
    vi.resetModules();
    vi.doMock("@/config/buildInfo", () => ({
      PUBLIC_BUILD_VERSION: "v0.1.0",
      BUILD_SHA: sampleSha,
    }));
    try {
      const [{ TopInfo: ShaTopInfo }, { About: ShaAbout }, { useAppStore: shaStore }] =
        await Promise.all([
          import("@/components/overlay/TopInfo"),
          import("@/routes/gioi-thieu"),
          import("@/state/appStore"),
        ]);
      const view = render(
        <>
          <ShaTopInfo />
          <ShaAbout />
        </>,
      );
      const buildInfo = screen.getByTestId("build-info");
      expect(buildInfo).toHaveAttribute("title", `v0.1.0 · SHA ${sampleSha}`);
      expect(buildInfo).toHaveAttribute("data-build-sha", sampleSha);
      expect(buildInfo.querySelector("[aria-hidden='true']")?.textContent).toBe("v0.1.0 · 8f4badc");
      expect(buildInfo.querySelector(".sr-only")?.textContent).toBe(`v0.1.0 · SHA ${sampleSha}`);
      expect(buildInfo.textContent).toMatch(/\b[a-f0-9]{40}\b/);
      expect(screen.getByRole("link", { name: /OpenStreetMap contributors/ })).toBeInTheDocument();

      expect(screen.getByRole("heading", { name: viDict.aboutBuildTitle })).toBeInTheDocument();
      expect(screen.getByTestId("about-build-info")).toHaveTextContent(`v0.1.0 · SHA ${sampleSha}`);
      act(() => shaStore.getState().setLanguage("en"));
      expect(screen.getByRole("heading", { name: enDict.aboutBuildTitle })).toBeInTheDocument();
      view.unmount();
    } finally {
      vi.doUnmock("@/config/buildInfo");
      vi.resetModules();
    }
  });

  it("renders localized build information section on the About route without unknown SHA", () => {
    render(<About />);
    expect(screen.getByRole("heading", { name: viDict.aboutBuildTitle })).toBeInTheDocument();
    expect(screen.getByTestId("about-build-info")).toHaveTextContent(PUBLIC_BUILD_VERSION);
    expect(screen.getByTestId("about-build-info")).not.toHaveTextContent(/SHA|không xác định/);
    act(() => useAppStore.getState().setLanguage("en"));
    expect(screen.getByRole("heading", { name: enDict.aboutBuildTitle })).toBeInTheDocument();
  });

  it("automatically advances the simulation clock at one real minute per elapsed minute", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-10T00:00:00.000Z"));
    const view = render(<ClockHarness />);
    const initialMinutes = useAppStore.getState().timeOfDayMinutes;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(useAppStore.getState().timeOfDayMinutes).toBe(initialMinutes + 1);
    view.unmount();
    vi.useRealTimers();
  });

  it("mounts the owner-confirmed, source-backed real neighborhood through the immutable home session", () => {
    expect(centerMarkerLabels("home", viDict, HOME_CENTER_CONFIRMATION)).toEqual({
      title: "Tâm mới được chấp nhận tạm",
      description: "Ranh chưa đo",
    });
    expect(centerMarkerLabels("home", enDict, HOME_CENTER_CONFIRMATION)).toEqual({
      title: "Center provisionally accepted",
      description: "Boundary not surveyed",
    });
    expect(centerMarkerLabels("fixture", viDict, undefined)).toEqual({
      title: "Nhà mình",
      description: "Lô trống · vị trí giả lập",
    });

    const packageText = JSON.stringify(homePackageDocument);
    const packageSha256 = createHash("sha256").update(packageText).digest("hex");
    expect(packageSha256).toBe(HOME_GEOREFERENCE.packageSha256);
    expect(HOME_GEOREFERENCE.schemaVersion).toBe("1.0");
    expect(HOME_GEOREFERENCE.origin).toEqual(homeGeoreferenceDocument.origin);

    expect(Object.isFrozen(HOME_NEIGHBORHOOD)).toBe(true);
    expect(Object.isFrozen(HOME_NEIGHBORHOOD.manifest)).toBe(true);
    expect(Object.isFrozen(HOME_NEIGHBORHOOD.roads)).toBe(true);
    expect(Object.isFrozen(HOME_NEIGHBORHOOD.buildings)).toBe(true);
    expect(Object.isFrozen(HOME_NEIGHBORHOOD.lots)).toBe(true);
    expect(HOME_NEIGHBORHOOD.manifest.verificationStatus).toBe("REAL_WORLD_NOT_VERIFIED");
    expect(HOME_NEIGHBORHOOD.manifest.isSynthetic).toBe(false);
    expect(HOME_NEIGHBORHOOD.manifest.datasetRevision).toBe(
      "h6-osm-overture-focal-300m-2026-12-02",
    );
    expect(HOME_NEIGHBORHOOD.manifest.sources?.map((source) => source.namespace)).toEqual([
      "osm-300m-primary",
      "overture-2026-11-18",
      "overture-2026-11-18-open-buildings",
      "owner-focal-block-2026-11",
    ]);
    expect(HOME_NEIGHBORHOOD.roads).toHaveLength(138);
    expect(HOME_NEIGHBORHOOD.buildings).toHaveLength(931);
    expect(HOME_NEIGHBORHOOD.lots).toHaveLength(0);
    expect(
      HOME_NEIGHBORHOOD.buildings.every((building) =>
        ["source_only", "verified"].includes(building.provenance.quality),
      ),
    ).toBe(true);
    expect(
      HOME_NEIGHBORHOOD.buildings.every((building) =>
        ["inferred", "unknown", "verified"].includes(
          building.attributes?.["wallHeight"]?.quality ?? "",
        ),
      ),
    ).toBe(true);
    expect(HOME_CENTER_CONFIRMATION.status).toBe("provisionally-accepted");
    expect(homeWorldSession.getSnapshot()).toMatchObject({
      mode: "home",
      world: HOME_NEIGHBORHOOD,
      centerConfirmation: { status: "provisionally-accepted" },
    });
    expect(homeWorldSession.getGeoreference()).toEqual({ origin: HOME_GEOREFERENCE.origin });
    expect(homeWorldSession).not.toHaveProperty("openFile");
    expect(homeWorldSession).not.toHaveProperty("openText");
    expect(homeWorldSession).not.toHaveProperty("exportWorkingPackage");
  });

  it("starts life and illustrative details at full density", () => {
    expect(useAppStore.getState()).toMatchObject({
      lifeEnabled: true,
      lifeDensity: 1,
      illustrativeDetails: true,
    });
  });

  it("handles global keyboard shortcuts after startup while ignoring interactive elements and modifiers", () => {
    render(<ShortcutHarness />);
    fireEvent.keyDown(window, { key: "2" });
    expect(useAppStore.getState().timeOfDayMinutes).toBe(930);

    act(() =>
      useAppStore.setState({ loadingProgress: 1, sceneStatus: "ready", realTimeEnabled: true }),
    );
    fireEvent.keyDown(window, { key: "3" });
    expect(useAppStore.getState()).toMatchObject({
      timeOfDayMinutes: 1065,
      realTimeEnabled: false,
    });
    fireEvent.keyDown(window, { key: "2" });
    expect(useAppStore.getState().timeOfDayMinutes).toBe(1170);
    fireEvent.keyDown(window, { key: "e" });
    expect(useAppStore.getState().weather).toBe("storm");
    fireEvent.keyDown(window, { key: "m" });
    expect(useAppStore.getState().viewMode).toBe("topdown");
    fireEvent.keyDown(window, { key: "+" });
    expect(useAppStore.getState().zoom).toBeGreaterThan(1);
    fireEvent.keyDown(window, { key: "h" });
    expect(useAppStore.getState()).toMatchObject({ viewMode: "diorama", zoom: 1 });
    act(() => useAppStore.getState().setViewMode("walk"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useAppStore.getState().viewMode).toBe("diorama");

    const button = document.createElement("button");
    document.body.appendChild(button);
    fireEvent.keyDown(button, { key: "1" });
    expect(useAppStore.getState().timeOfDayMinutes).toBe(1170);
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    expect(useAppStore.getState().timeOfDayMinutes).toBe(1170);
    button.remove();
  });

  it("supports Sunset 17:45 and Live Saigon time in SceneExtras and clears live clock on manual preset", () => {
    render(
      <>
        <TopInfo />
        <Dock />
        <SceneExtras />
      </>,
    );
    fireEvent.click(screen.getByTestId("scene-extras-toggle"));
    fireEvent.click(screen.getByTestId("sunset-preset-toggle"));
    expect(useAppStore.getState()).toMatchObject({
      timeOfDayMinutes: 1065,
      realTimeEnabled: false,
    });
    expect(screen.getByText(/Hoàng hôn/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("scene-extras-toggle"));
    fireEvent.click(screen.getByTestId("live-clock-toggle"));
    expect(useAppStore.getState().realTimeEnabled).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: "Chiều" }));
    expect(useAppStore.getState()).toMatchObject({ timeOfDayMinutes: 930, realTimeEnabled: false });
  });

  it("interpolates sky and sunlight over ~350ms when switching presets unless immediate", () => {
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
    });

    layer.update(
      {
        timeOfDayMinutes: 420,
        weather: "sunny",
        festival: "normal",
        astronomy: {
          sunAzimuthDeg: 100,
          sunElevationDeg: 45,
          moonAzimuthDeg: 280,
          moonElevationDeg: -45,
        },
      },
      true,
    );
    const morningSunIntensity = sun.intensity;

    layer.update(
      {
        timeOfDayMinutes: 1170,
        weather: "storm",
        festival: "normal",
        astronomy: {
          sunAzimuthDeg: 270,
          sunElevationDeg: -25,
          moonAzimuthDeg: 90,
          moonElevationDeg: 25,
        },
      },
      true,
      undefined,
      350,
    );
    expect(layer.transitionActive).toBe(true);
    expect(sun.intensity).toBeCloseTo(morningSunIntensity, 2);

    layer.tick(0.18);
    expect(layer.transitionActive).toBe(true);
    expect(sun.intensity).toBeLessThan(morningSunIntensity);
    expect(sun.intensity).toBeGreaterThan(0.05);

    layer.tick(0.25);
    expect(layer.transitionActive).toBe(false);
    expect(sun.intensity).toBeCloseTo(0, 3);
    layer.dispose();
  });

  it("keeps bilingual About copy and shortcut legend aligned with the street-experience scope", () => {
    for (const paragraph of viDict.aboutBody) {
      expect(paragraph).not.toMatch(/tiếng rao/i);
    }
    for (const paragraph of enDict.aboutBody) {
      expect(paragraph).not.toMatch(/street calls/i);
    }
    expect(viDict.aboutBody.join(" ")).toMatch(/300 m/);
    expect(viDict.aboutBody.join(" ")).toMatch(/công trình đã lập bản đồ/);
    expect(viDict.aboutBody.join(" ")).toMatch(/không chọn được/);
    expect(viDict.aboutBody.join(" ")).toMatch(/estimated_infill|lấp nền ước lượng/i);
    expect(viDict.aboutBody.join(" ")).toMatch(/Tết.*Trung Thu.*2K/);
    expect(viDict.sceneControls).toContain(
      "tâm tại ngôi nhà gần ngã tư Châu Văn Liêm × Trần Hưng Đạo",
    );
    expect(viDict.aboutBody[0]).toContain(
      "tâm tại ngôi nhà gần ngã tư Châu Văn Liêm × Trần Hưng Đạo",
    );
    expect(enDict.aboutBody.join(" ")).toMatch(/300 m/);
    expect(enDict.aboutBody.join(" ")).toMatch(/mapped building/);
    expect(enDict.aboutBody.join(" ")).toMatch(/non-selectable/);
    expect(enDict.aboutBody.join(" ")).toMatch(/estimated_infill|estimated background infill/i);
    expect(enDict.aboutBody.join(" ")).toMatch(/Tet.*Mid-Autumn.*2K/);
    expect(enDict.sceneControls).toContain(
      "centered on the house near the Chau Van Liem & Tran Hung Dao intersection",
    );
    expect(enDict.aboutBody[0]).toContain(
      "centered on the house near the Chau Van Liem & Tran Hung Dao intersection",
    );
    expect(viDict.aboutShortcuts.length).toBeGreaterThanOrEqual(4);
    expect(enDict.aboutShortcuts.length).toBe(viDict.aboutShortcuts.length);
  });

  it("warms only configured shader variants for fixed-home without flood", () => {
    const scene = new THREE.Scene();
    const sky = new THREE.Color("#000000");
    const hemisphere = new THREE.HemisphereLight("#ffffff", "#555555", 1);
    const sun = new THREE.DirectionalLight("#ffffff", 1);
    const moon = new THREE.DirectionalLight("#ffffff", 0);
    const quietLayer = createAtmosphereLayer({
      scene,
      sky,
      hemisphere,
      sun,
      moon,
      onRoadWet: () => {},
      festivalsEnabled: false,
      floodEnabled: false,
    });
    expect(
      quietLayer.group.children.filter((child) => child.name.startsWith("festival-decoration-")),
    ).toEqual([]);
    expect(
      quietLayer.group.children.filter((child) => child.name === "simulation-flood-water"),
    ).toEqual([]);
    let quietCompiled = 0;
    const quietRenderer = {
      compile: () => (quietCompiled += 1),
    } as unknown as THREE.WebGLRenderer;
    expect(quietLayer.warm(quietRenderer, new THREE.PerspectiveCamera())).toBe(6);
    expect(quietCompiled).toBe(6);
    quietLayer.dispose();

    const festivalLayer = createAtmosphereLayer({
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
    const mountedFestivals = festivalLayer.group.children
      .map((child) => child.name)
      .filter((name) => name.startsWith("festival-decoration-"));
    expect(mountedFestivals).toEqual([
      "festival-decoration-normal",
      "festival-decoration-tet",
      "festival-decoration-midautumn",
    ]);
    let festivalCompiled = 0;
    const festivalRenderer = {
      compile: () => (festivalCompiled += 1),
    } as unknown as THREE.WebGLRenderer;
    expect(festivalLayer.warm(festivalRenderer, new THREE.PerspectiveCamera())).toBe(6);
    expect(festivalCompiled).toBe(6);
    festivalLayer.dispose();
  });

  it("resolves verified neighborhood road and focal-building labels in Vietnamese and English", () => {
    expect(
      resolveRoadDisplayName("road-osm-300m-primary-way-32575864-1047ada6fe", "primary", "vi"),
    ).toBe("Đ. Châu Văn Liêm");
    expect(
      resolveRoadDisplayName("road-osm-300m-primary-way-720034787-5f2878ec44", "primary", "en"),
    ).toBe("Tran Hung Dao St");
    expect(resolveBuildingDisplayName("building-focal-home", "vi")).toContain("58 Châu Văn Liêm");
    expect(resolveBuildingDisplayName("building-focal-home", "en")).toContain("58 Chau Van Liem");
    expect(FOCAL_BUILDING_SUBTITLES["building-focal-home"]).toEqual({
      vi: "Nhà đang xây · khối minh họa",
      en: "House under construction · illustrative model",
    });
  });

  it("renders FeatureInspectorCard for a tapped feature and dismisses via close button or Escape", () => {
    useAppStore.setState({ loadingProgress: 1, sceneStatus: "ready" });
    useAppStore.getState().setSelectedFeature({
      id: "building-focal-home",
      kind: "building",
      nameVi: "Nhà của tôi · 58 Châu Văn Liêm",
      nameEn: "My house · 58 Chau Van Liem",
      subtitleVi: "Cụm tâm · mặt tiền hẻm cạnh số 62",
      subtitleEn: "Focal block · next to 62 Chau Van Liem",
      heightMetres: 9.2,
      levels: 3,
      roofType: "corrugated",
      estimated: false,
      provenanceSource: "Syringa",
    });

    render(
      <>
        <ShortcutHarness />
        <FeatureInspectorCard />
      </>,
    );

    expect(screen.getByTestId("feature-inspector-card")).toHaveTextContent("58 Châu Văn Liêm");
    expect(screen.getByTestId("feature-inspector-card")).toHaveTextContent("~9.2 m");

    fireEvent.click(screen.getByTestId("feature-inspector-close"));
    expect(useAppStore.getState().selectedFeature).toBeNull();
    expect(screen.queryByTestId("feature-inspector-card")).toBeNull();

    act(() => {
      useAppStore.getState().setSelectedFeature({
        id: "road-osm-300m-primary-way-32575864-1047ada6fe",
        kind: "road",
        nameVi: "Đ. Châu Văn Liêm",
        nameEn: "Chau Van Liem St",
        roadClass: "primary",
        widthMetres: 14,
      });
    });
    expect(screen.getByTestId("feature-inspector-card")).toHaveTextContent("Đ. Châu Văn Liêm");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(useAppStore.getState().selectedFeature).toBeNull();
  });

  it("switches festivals and enables 2K postcard export in SceneExtras when scene is ready", () => {
    render(<SceneExtras />);
    fireEvent.click(screen.getByTestId("scene-extras-toggle"));
    expect(screen.getByTestId("postcard-download-btn")).toBeDisabled();

    fireEvent.click(screen.getByTestId("festival-tet"));
    expect(useAppStore.getState().festival).toBe("tet");
    fireEvent.click(screen.getByTestId("festival-midautumn"));
    expect(useAppStore.getState().festival).toBe("midautumn");

    act(() => {
      useAppStore.setState({ sceneStatus: "ready" });
    });
    expect(screen.getByTestId("postcard-download-btn")).toBeEnabled();
  });
});

describe("private-world default and reset camera frame", () => {
  it("keeps a 300 m core at the supplied origin while allowing pan to a long way", () => {
    const world = {
      roads: [
        {
          polylineENU: [
            [-620, -10],
            [35, -10],
          ],
        },
      ],
      buildings: [
        {
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-5, -5],
                [5, -5],
                [5, 5],
                [-5, 5],
                [-5, -5],
              ],
            ],
          },
          parts: [
            {
              geometry: {
                type: "Polygon",
                coordinates: [
                  [
                    [880, 0],
                    [885, 0],
                    [885, 5],
                    [880, 5],
                    [880, 0],
                  ],
                ],
              },
            },
          ],
        },
      ],
      lots: [],
    } as unknown as WorldData;
    const frame = derivePrivateWorldPlanFrame(world);

    expect(frame.centre).toEqual({ x: 0, z: 0 });
    expect(frame.verticalSpanMetres).toBe(300);
    expect(clampPrivatePlanCentre({ x: -620, z: -10 }, frame.panBounds)).toEqual({
      x: -620,
      z: -10,
    });
    expect(frame.panBounds.minX).toBeLessThan(-620);
    expect(frame.panBounds.maxX).toBeGreaterThan(885);
  });

  it("handcrafts all 15 focal buildings and intersection signal lenses cleanly", () => {
    expect(HANDCRAFTED_FOCAL_BUILDING_IDS.size).toBe(15);
    const idsInWorld = new Set(HOME_NEIGHBORHOOD.buildings.map((b) => b.localId));
    for (const id of HANDCRAFTED_FOCAL_BUILDING_IDS) {
      expect(idsInWorld.has(id)).toBe(true);
    }

    const instancedDisposeSpy = vi.spyOn(THREE.InstancedMesh.prototype, "dispose");
    const disposables: { dispose: () => void }[] = [];
    const bundle = createFocalStreetscape(HOME_NEIGHBORHOOD, disposables);
    expect(bundle).not.toBeNull();
    const names = bundle!.group.children.map((child) => child.name);
    expect(names).toContain("focal-streetscape:details");
    expect(names).toContain("focal-streetscape:lanterns");
    expect(names).toContain("focal-streetscape:signal-lenses");

    bundle!.setTrafficSignal(resolveTrafficSignalPhase(0));
    bundle!.setTrafficSignal(resolveTrafficSignalPhase(12));
    bundle!.setNight(true);
    bundle!.setInspecting(true);
    expect(bundle!.group.visible).toBe(false);
    bundle!.setInspecting(false);
    expect(bundle!.group.visible).toBe(true);

    for (const d of disposables) d.dispose();
    expect(instancedDisposeSpy).toHaveBeenCalledTimes(3);
    instancedDisposeSpy.mockRestore();
  });

  it("keeps home-neighborhood traffic dense in the core without intersection deadlock and cycles traffic signals", () => {
    expect(resolveTrafficSignalPhase(0)).toEqual({ phaseIndex: 0, ns: "green", ew: "red" });
    expect(resolveTrafficSignalPhase(10)).toEqual({ phaseIndex: 1, ns: "yellow", ew: "red" });
    expect(resolveTrafficSignalPhase(12)).toEqual({ phaseIndex: 2, ns: "red", ew: "green" });
    expect(resolveTrafficSignalPhase(22)).toEqual({ phaseIndex: 3, ns: "red", ew: "yellow" });

    const sim = createLifeSimulation(
      HOME_NEIGHBORHOOD,
      90421,
      {
        motorbikeToCarRatio: 6,
        pedestriansPer100m: 3.5,
        coreFocusRadius: 200,
        signalIntersection: HOME_SIGNAL_INTERSECTION,
      },
      planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!),
    );
    const stationaryAnchor = new Map<number, { x: number; z: number; sinceStep: number }>();
    const stalledIds = new Set<number>();
    for (let s = 0; s < 240; s++) {
      sim.update(0.25, { tier: "mid", hour: 15.5, weather: "sunny" });
      for (const a of sim.agents) {
        if (!a.active || a.kind === "vendor") {
          stationaryAnchor.delete(a.id);
          continue;
        }
        const cur = stationaryAnchor.get(a.id);
        if (!cur || Math.hypot(a.x - cur.x, a.z - cur.z) >= 0.1) {
          stationaryAnchor.set(a.id, { x: a.x, z: a.z, sinceStep: s });
        } else if (s - cur.sinceStep >= 120) {
          stalledIds.add(a.id);
        }
      }
    }
    const active = sim.agents.filter((a) => a.active);
    expect(active.filter((a) => Math.hypot(a.x, a.z) <= 220).length).toBeGreaterThanOrEqual(100);
    expect([...stalledIds]).toHaveLength(0);
    sim.dispose();
  }, 20_000);

  it("supports time scrubbing, camera fly-to presets, and shareable deep links in SceneExtras", async () => {
    const clipboardSpy = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboardSpy },
      configurable: true,
    });
    useAppStore.setState({ sceneStatus: "ready", timeOfDayMinutes: 540, realTimeEnabled: true });

    render(<SceneExtras />);
    fireEvent.click(screen.getByTestId("scene-extras-toggle"));

    const scrubber = screen.getByTestId("time-scrubber") as HTMLInputElement;
    expect(scrubber).toBeInTheDocument();
    fireEvent.change(scrubber, { target: { value: "1065" } });
    expect(useAppStore.getState().timeOfDayMinutes).toBe(1065);
    expect(useAppStore.getState().realTimeEnabled).toBe(false);
    expect(screen.getByTestId("time-scrubber-value")).toHaveTextContent("17:45");

    for (const id of ["home-facade", "intersection", "tran-hung-dao", "overview"] as const) {
      expect(screen.getByTestId(`camera-preset-${id}`)).toBeInTheDocument();
    }
    fireEvent.click(screen.getByTestId("camera-preset-home-facade"));
    expect(useAppStore.getState().cameraFlyRequest?.target).toMatchObject({
      distance: 26,
      mode: "diorama",
    });

    fireEvent.click(screen.getByTestId("scene-extras-toggle"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("copy-view-link-btn"));
      await vi.dynamicImportSettled();
    });
    expect(window.location.hash).toMatch(/^#v=1&/);
    expect(clipboardSpy).toHaveBeenCalledTimes(1);
    window.history.replaceState(null, "", "#");
  });

  it("opens lightweight HomeRealStreetButton confirmation without Radix or privateWorldSession", async () => {
    bindRealStreetView(() => ({
      target: { x: 0, y: 0, z: 0 },
      direction: { x: 1, y: 0, z: 0 },
      mode: "diorama",
      zoom: 19,
    }));
    const popupDoc = document.implementation.createHTMLDocument("popup");
    const linkClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    const openSpy = vi.spyOn(window, "open").mockImplementation(
      () =>
        ({
          closed: false,
          opener: window,
          document: popupDoc,
          close: vi.fn(),
        }) as unknown as Window,
    );
    try {
      useAppStore.setState({ sceneStatus: "ready" });
      render(<HomeRealStreetButton />);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Phố thật" }));
        await vi.dynamicImportSettled();
      });
      const { latitude, longitude } = homeGeoreferenceDocument.origin;
      const preview = await screen.findByTestId("real-street-preview");
      expect(preview.textContent?.includes(`${latitude.toFixed(6)}, ${longitude.toFixed(6)}`)).toBe(
        true,
      );
      const satelliteBtn = screen.getByRole("button", { name: "Vệ tinh" });
      fireEvent.click(satelliteBtn);
      expect(satelliteBtn).toHaveAttribute("aria-pressed", "true");

      const firstBtn = screen.getByRole("button", { name: "Street View" });
      const confirmBtn = screen.getByRole("button", { name: "Mở Google" });
      confirmBtn.focus();
      fireEvent.keyDown(window, { key: "Tab" });
      expect(document.activeElement).toBe(firstBtn);
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(confirmBtn);

      fireEvent.click(confirmBtn);
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(linkClickSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Phố thật" }));
        await vi.dynamicImportSettled();
      });
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Phố thật" }));
        await vi.dynamicImportSettled();
      });
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      act(() => {
        useAppStore.setState({ sceneStatus: "loading" });
      });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    } finally {
      openSpy.mockRestore();
      linkClickSpy.mockRestore();
      bindRealStreetView(null);
    }
  });
});
