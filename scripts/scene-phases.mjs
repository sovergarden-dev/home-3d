import { expect } from "@playwright/test";
import { measureSceneTransitions } from "./scene-transitions.mjs";
import { captureStreetViews } from "./street-views.mjs";

export const SCENE_PHASES = ["startup", "stable", "transient", "retained", "soak", "street"];

// Wait for the existing UI store before the lazy engine import constructs its first renderer.
async function selectInitialTier(page, tier, timeSpeed) {
  const patch = {
    detailTier: tier,
    trafficTier: tier,
    timeOfDayMinutes: 930,
    selectedDate: "2026-06-21",
    festivalAuto: false,
    festival: "normal",
    weather: "sunny",
    realTimeEnabled: false,
    timeSpeed,
    lifeEnabled: true,
    lifeDensity: 1,
    illustrativeDetails: true,
    heading: 32,
    zoom: 1,
  };
  await page.route(
    /\/src\/engine\/demoScene\.ts(?:\?|$)/,
    async (route) => {
      try {
        await page.evaluate(async (patch) => {
          const entry = performance
            .getEntriesByType("resource")
            .find((e) => new URL(e.name).pathname === "/src/state/appStore.ts");
          if (!entry || document.querySelector("#scene-root canvas"))
            throw Error("LATE_SCENE_PRESET");
          const { useAppStore } = await import(entry.name);
          useAppStore.setState(patch);
          window.__initialScenePreset = performance.now();
        }, patch);
        await route.fallback();
      } catch (error) {
        await route.abort();
        throw error;
      }
    },
    { times: 1 },
  );
}

function snapshot() {
  const scene = document.querySelector('[data-testid="demo-scene"]');
  const data = scene.dataset;
  const canvas = scene.querySelector("canvas");
  if (
    document.querySelectorAll("#scene-root canvas").length !== 1 ||
    !canvas ||
    data.worldMode !== "home" ||
    data.activeWorlds !== "1" ||
    canvas.getContext("webgl2").isContextLost()
  )
    throw Error("SCENE_LIFECYCLE_INVALID");
  return {
    at: Date.now(),
    renderTier: data.detailTier,
    lifeTier: data.lifeTier,
    lifeAgents: Number(data.lifeAgents),
    rendered: Number(data.lifeRenderedAgents),
    clock: Number(data.lifeClock),
    audioContexts: Number(data.audioContexts),
    audioState: data.audioState,
    audioNodes: Number(data.audioNodes),
    audioVoices: Number(data.audioVoices),
    audioListeners: Number(data.audioListeners),
    geometries: Number(data.memoryGeometries),
    textures: Number(data.memoryTextures),
    triangles: Number(data.triangles),
    drawCalls: Number(data.drawCalls),
    lifeCpuP95Ms: Number(data.lifeCpuP95Ms),
    heap: performance.memory?.usedJSHeapSize ?? null,
    frame: Number(data.renderFrameSeq),
    dpr: canvas.width / canvas.clientWidth,
  };
}

async function sampleAfterCollection(page) {
  await page.evaluate(async () => {
    if (typeof window.gc !== "function") throw Error("EXPOSED_GC_REQUIRED");
    await new Promise(requestAnimationFrame);
    window.gc();
    await new Promise(requestAnimationFrame);
    window.gc();
  });
  return page.evaluate(snapshot);
}

async function visitAbout(page) {
  await page.locator('a[href="/gioi-thieu"]').click();
  await expect(page.locator("#scene-root canvas")).toHaveCount(0);
  await page.locator('a[href="/"]').first().click();
  await expect(page.locator("#scene-root")).toHaveAttribute("data-scene-state", "ready", {
    timeout: 60000,
  });
}

async function exerciseTransitions(page) {
  const switches = await page.evaluate(measureSceneTransitions);
  const effects = [];
  for (const [weather, minutes] of [
    ["rain", 1140],
    ["storm", 1260],
    ["sunny", 930],
  ]) {
    const start = Date.now();
    await page.evaluate(
      ({ weather, minutes }) => {
        window.__desktopStore.setState({ weather, timeOfDayMinutes: minutes });
      },
      { weather, minutes },
    );
    const host = page.getByTestId("demo-scene");
    await expect(host).toHaveAttribute("data-weather", weather);
    await expect(host).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
    const captureStart = Date.now();
    const image = await page.screenshot({ type: "jpeg", quality: 75 });
    effects.push({ weather, start, captureStart, end: Date.now(), bytes: image.length });
  }
  return { switches, effects };
}

async function runSoak(page) {
  const samples = [];
  const origin = await page.evaluate(() => performance.timeOrigin);
  const sound = page.getByTestId("sound-toggle");
  const host = page.getByTestId("demo-scene");
  const options = page.getByTestId("scene-extras-toggle");
  async function toggleSound() {
    if (await page.locator(".scene-hud[hidden]").count()) await page.keyboard.press("Escape");
    if (await sound.isVisible()) {
      await sound.click();
      return;
    }
    await options.click();
    await page.getByTestId("life-controls").locator("button[aria-pressed]").first().click();
    await options.click();
  }
  async function nextSample() {
    if ((await page.evaluate(() => performance.timeOrigin)) !== origin)
      throw Error("DOCUMENT_CHANGED");
    await toggleSound();
    await expect(host).toHaveAttribute("data-audio-state", "running", { timeout: 10000 });
    await page.evaluate(() => {
      window.__desktopStore.setState({ weather: "rain", timeOfDayMinutes: 1140 });
      window.__desktopStore.getState().setViewMode("walk");
    });
    await expect(host).toHaveAttribute("data-pov-mode", "walk");
    await expect(host).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
    const walking = await page.evaluate(snapshot);
    await page.evaluate(() => {
      window.__desktopStore.getState().setViewMode("diorama");
      window.__desktopStore.setState({ weather: "sunny", timeOfDayMinutes: 930 });
    });
    await toggleSound();
    await expect(host).toHaveAttribute("data-audio-state", "suspended", { timeout: 10000 });
    await page.evaluate(measureSceneTransitions);
    await expect(host).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
    const sample = await sampleAfterCollection(page);
    const previous = samples.at(-1);
    if (previous && !(sample.clock > previous.clock && sample.frame > previous.frame))
      throw Error("SOAK_STALLED");
    if (
      walking.audioContexts !== 1 ||
      walking.audioState !== "running" ||
      sample.audioContexts !== 1 ||
      sample.audioVoices !== 0 ||
      sample.audioState !== "suspended"
    )
      throw Error("SOAK_AUDIO_LIFECYCLE_INVALID");
    samples.push({ ...sample, walking });
  }
  await nextSample();
  while (samples.at(-1).at - samples[0].at < 1_800_000 || samples.length <= 20) {
    await page.waitForTimeout(45_000);
    await nextSample();
    console.log("Completed soak cycle", samples.length - 1);
  }
  return samples;
}

export async function measureScenePhase(page, openScene, phase, tier, count, output) {
  await selectInitialTier(page, tier, phase === "street" ? 0 : 1);
  await page.addInitScript(() => {
    const marks = {};
    window.__sceneStartup = marks;
    const changes = new MutationObserver(() => {
      const data = document.querySelector('[data-testid="demo-scene"]')?.dataset;
      if (data?.memoryGeometries && !marks.first) {
        marks.first = {
          renderTier: data.detailTier,
          lifeTier: data.lifeTier,
          lifeAgents: Number(data.lifeAgents),
        };
      }
      if (document.getElementById("scene-root")?.dataset.sceneState === "ready") {
        marks.ready = performance.now();
        marks.firstSubmission = Number(data.firstSubmissionMs);
        marks.inspectionWarm = Number(data.inspectionWarmMs);
        marks.preset = window.__initialScenePreset;
        changes.disconnect();
      }
    });
    changes.observe(document, { subtree: true, childList: true, attributes: true });
  });
  const loadStart = Date.now();
  await openScene();
  const startup = await page.evaluate(() => ({
    ...window.__sceneStartup,
    origin: performance.timeOrigin,
  }));
  const matches = (s) => s?.renderTier === tier && s.lifeTier === tier && s.lifeAgents === count;
  if (
    !matches(startup.first) ||
    ![startup.ready, startup.firstSubmission, startup.inspectionWarm, startup.preset].every(
      Number.isFinite,
    ) ||
    startup.preset >= startup.firstSubmission
  )
    throw Error("INITIAL_SCENE_PRESET_NOT_OBSERVED");
  const result = { phase, tier, startup, loadStart, samples: [] };
  if (phase === "startup") {
    result.begin = loadStart;
    result.end = startup.origin + startup.ready;
    result.samples.push(await page.evaluate(snapshot));
  } else {
    await page.waitForTimeout(5000);
    result.begin = Date.now();
    if (phase === "stable") {
      for (let i = 0; i < 16; i++) {
        if (i) await page.waitForTimeout(1000);
        result.samples.push(await page.evaluate(snapshot));
      }
    }
    if (phase === "transient") {
      result.samples.push(await page.evaluate(snapshot));
      result.rounds = [];
      for (let i = 0; i < 4; i++) {
        result.rounds.push(await exerciseTransitions(page));
        result.samples.push(await page.evaluate(snapshot));
      }
    }
    if (phase === "retained") {
      await visitAbout(page);
      result.samples.push(await sampleAfterCollection(page));
      for (let cycle = 0; cycle < 20; cycle++) {
        await visitAbout(page);
        result.samples.push(await sampleAfterCollection(page));
      }
      result.settledBegin = Date.now();
      await page.waitForTimeout(10000);
      result.samples.push(await sampleAfterCollection(page));
    }
    if (phase === "soak") result.samples = await runSoak(page);
    if (phase === "street") {
      result.samples = await captureStreetViews(page, output, snapshot);
    }
    result.end = Date.now();
  }
  const first = result.samples[0];
  const last = result.samples.at(-1);
  result.loadMatched = result.samples.every(matches);
  if (!result.loadMatched) throw Error("PHASE_LOAD_MISMATCH");
  if (phase === "stable" || phase === "soak") {
    if (!(last.clock > first.clock && last.frame > first.frame))
      throw Error("SCENE_DID_NOT_ADVANCE");
  }
  if (phase === "retained" || phase === "soak") {
    result.heapGrowth = first.heap && last.heap ? last.heap / first.heap - 1 : null;
    result.peakHeapGrowth = first.heap
      ? Math.max(...result.samples.map((s) => s.heap)) / first.heap - 1
      : null;
    result.resourceDelta = {
      geometries: last.geometries - first.geometries,
      textures: last.textures - first.textures,
      audioNodes: last.audioNodes - first.audioNodes,
      audioListeners: last.audioListeners - first.audioListeners,
    };
    if (phase === "soak") {
      result.elapsedMs = last.at - first.at;
      result.cycles = result.samples.length - 1;
      result.heapBudget =
        result.peakHeapGrowth === null
          ? "NOT_VERIFIED"
          : result.peakHeapGrowth < 0.1
            ? "MET"
            : "NOT_MET";
    }
  }
  return result;
}

export function phaseMemory(gpu, phase) {
  const samples = gpu.samples.filter(
    (s) =>
      s.adapterStartMs >= (phase.settledBegin ?? phase.begin) &&
      s.adapterEndMs <= phase.end &&
      s.adapter.available &&
      Number.isFinite(s.adapter.dedicatedBytes),
  );
  const baseline = gpu.adapterBaselineBytes;
  const deltas = samples.map((s) => s.adapter.dedicatedBytes - baseline);
  const measured = deltas.length > 0 && Number.isFinite(baseline);
  const peak = measured ? Math.max(...deltas) : null;
  const minimum = measured ? Math.min(...deltas) : null;
  let status = "OBSERVED";
  if (!Number.isFinite(baseline)) status = "NO_BASELINE";
  else if (!samples.length) status = "NO_SAMPLES";
  else if (minimum < 0) status = "BELOW_BASELINE";
  else if (peak === 0) status = "NO_INCREASE";
  return {
    status,
    observedSamples: samples.length,
    observedPeakDeltaBytes: peak,
    observedMinimumDeltaBytes: minimum,
    windowStartMs: phase.settledBegin ?? phase.begin,
    windowEndMs: phase.end,
    method:
      "WDDM adapter reads wholly inside this phase, relative to the pre-browser baseline. Retained uses the settled interval after the last remount. Short peaks between samples can be missed.",
  };
}
