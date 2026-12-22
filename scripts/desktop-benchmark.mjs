import { expect } from "@playwright/test";
import { mkdir, readdir, writeFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBenchmark } from "./benchmark-browser.mjs";
import { installRenderProbe, measureSceneTransitions } from "./scene-transitions.mjs";
import { measureScenePhase, phaseMemory, SCENE_PHASES } from "./scene-phases.mjs";
import { HOME_NEIGHBORHOOD } from "../src/world/homeNeighborhood.ts";
const matrix = process.env.BENCH_SCENE_MATRIX === "1";
const output =
    process.argv[2] ?? (matrix ? "test-results/scene-matrix" : "test-results/desktop-benchmark"),
  port = Number(process.env.DESKTOP_BENCH_PORT ?? 4190);
if (process.env.BENCH_GPU !== "real") throw Error("REAL_GPU_REQUIRED");
if (matrix && !/^[a-f0-9]{40}$/i.test(process.env.BENCH_SOURCE_SHA ?? ""))
  throw Error("BENCH_SOURCE_SHA_REQUIRED");
const limitsByTier = {
  low: { drawCalls: 120, triangles: 400000, fps: 30, gpuBytes: 200000000, maxDpr: 1 },
  mid: { drawCalls: 200, triangles: 800000, fps: 55, gpuBytes: 350000000, maxDpr: 1.5 },
  high: { drawCalls: 400, triangles: 3000000, fps: 60, gpuBytes: 1000000000, maxDpr: 2 },
};
const requestedAgents = { low: 60, mid: 200, high: 800 };
const requestedTier = process.env.BENCH_SCENE_TIER;
const phase = process.env.BENCH_SCENE_PHASE;
if (phase !== undefined && (!requestedTier || !SCENE_PHASES.includes(phase)))
  throw Error("INVALID_BENCH_SCENE_PHASE");
if (requestedTier !== undefined && (!matrix || !Object.hasOwn(requestedAgents, requestedTier)))
  throw Error("INVALID_BENCH_SCENE_TIER");
const tiers = requestedTier ? [requestedTier] : Object.keys(requestedAgents);
const sceneMatrix = tiers.flatMap((detailTier) =>
  [
    { name: "day", weather: "sunny", timeOfDayMinutes: 720 },
    { name: "night", weather: "sunny", timeOfDayMinutes: 1260 },
    { name: "rain", weather: "rain", timeOfDayMinutes: 720 },
    { name: "storm", weather: "storm", timeOfDayMinutes: 1260 },
  ].map((scenario) => ({
    ...scenario,
    name: `${scenario.name}-${detailTier}`,
    detailTier,
    trafficTier: detailTier,
    lifeDensity: 1,
    timeSpeed: 1,
    floodLevel: 0,
    festival: "normal",
    illustrativeDetails: true,
  })),
);
await mkdir(output, { recursive: true });
if (matrix && (await readdir(output)).length) throw Error("MATRIX_OUTPUT_MUST_BE_EMPTY");
const memoryPath = path.resolve(output, "gpu-memory.json");
const baselinePath = `${memoryPath}.baseline.json`;
const gpuMemoryScript = fileURLToPath(new URL("./windows-gpu-memory.ps1", import.meta.url));
// The adapter-level baseline must predate the measured browser tree, otherwise the
// delta silently loses whatever the browser allocated while it was starting.
const baselineRun =
  process.platform === "win32"
    ? spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          gpuMemoryScript,
          "-Mode",
          "baseline",
          "-OutputFile",
          baselinePath,
        ],
        { windowsHide: true, encoding: "utf8", timeout: 30000 },
      )
    : null;
const baselineStatus = !baselineRun
  ? "UNSUPPORTED_PLATFORM"
  : baselineRun.status === 0
    ? "CAPTURED"
    : "FAILED";
const collectHeap = phase === "retained" || phase === "soak";
const { browser, dpr, environment } = await launchBenchmark([
  "--mute-audio",
  ...(collectHeap ? ["--js-flags=--expose-gc", "--enable-precise-memory-info"] : []),
]);
const gpuSampler =
  process.platform === "win32"
    ? spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          gpuMemoryScript,
          "-Mode",
          "sample",
          "-RootProcessId",
          String(process.pid),
          "-BaselineFile",
          baselinePath,
          "-OutputFile",
          memoryPath,
        ],
        { windowsHide: true, stdio: "ignore" },
      )
    : null;
let samplerError = false;
gpuSampler?.on("error", () => {
  samplerError = true;
});
const percentile = (values, q) => {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(s.length * q) - 1)] ?? null;
};
const rows = [],
  errors = [],
  external = [];
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: dpr,
    reducedMotion: "no-preference",
  });
  page.on("pageerror", () => errors.push("PAGE_ERROR"));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (
      ["127.0.0.1", "localhost"].includes(url.hostname) ||
      ["data:", "blob:"].includes(url.protocol)
    )
      return route.continue();
    external.push(matrix ? "BLOCKED_EXTERNAL_REQUEST" : url.hostname);
    return route.abort();
  });
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.__desktopRafClock = 0;
    window.requestAnimationFrame = (callback) =>
      raf((time) => {
        window.__desktopRafClock = time;
        callback(time);
      });
  });
  if (matrix) await page.addInitScript(installRenderProbe);
  let metadata;
  async function openScene() {
    await page.goto(`http://127.0.0.1:${port}/`);
    await expect(page.locator("#scene-root")).toHaveAttribute("data-scene-state", "ready", {
      timeout: 60000,
    });
    const observed = await environment(page);
    if (metadata && (metadata.renderer !== observed.renderer || metadata.dpr !== observed.dpr))
      throw Error("BENCHMARK_ENVIRONMENT_CHANGED");
    metadata = observed;
    await page.evaluate(async (matrix) => {
      const imported = async (path) => {
        const resource = performance
          .getEntriesByType("resource")
          .find((resource) => new URL(resource.name).pathname === path);
        return import(resource?.name ?? new URL(path, location.href).href);
      };
      window.__desktopStore = (await imported("/src/state/appStore.ts")).useAppStore;
      window.__desktopFrames = (
        await imported("/src/engine/quality/frameMetrics.ts")
      ).observeRenderedFrames;
      const provider = (await imported("/src/world/homeWorldSession.ts")).homeWorldSession;
      const snap = provider.getSnapshot();
      if (snap.mode !== "home" && !snap.world?.manifest.isSynthetic)
        throw Error("CANONICAL_OR_SYNTHETIC_WORLD_REQUIRED");
      if (matrix) {
        if (snap.mode !== "home") throw Error("HOME_WORLD_REQUIRED");
        window.__desktopSelection = await imported("/src/world/featureSelection.ts");
      }
    }, matrix);
  }
  const standardScenarios = [
    {
      name: "sunny-paused",
      weather: "sunny",
      timeOfDayMinutes: 720,
      timeSpeed: 0,
      floodLevel: 0,
      festival: "normal",
    },
    {
      name: "storm-active",
      weather: "storm",
      timeOfDayMinutes: 1260,
      timeSpeed: 1,
      floodLevel: 0.2,
      festival: "tet",
    },
  ].flatMap((scenario) =>
    [false, true].map((illustrativeDetails) => ({
      ...scenario,
      name: `${scenario.name}-${illustrativeDetails ? "details" : "plain"}`,
      illustrativeDetails,
    })),
  );
  async function measureCamera(requested) {
    const clocks = [],
      firstSubmission = [],
      lastSubmission = [],
      submissionsPerClock = [];
    const data = document.querySelector('[data-testid="demo-scene"]').dataset;
    if (
      requested &&
      (data.worldMode !== "home" ||
        data.lifeGraphReady !== "true" ||
        data.detailTier !== requested.detailTier ||
        data.weather !== requested.weather ||
        Number(data.timeMinutes) !== requested.timeOfDayMinutes ||
        data.atmosphereSettled !== "true" ||
        data.cameraSettled !== "true" ||
        data.lifeVisible !== "true" ||
        data.illustrativeDetails !== "true")
    )
      throw Error("MATRIX_SCENE_NOT_READY");
    const observedLoads = new Map();
    const startLifeClock = Number(data.lifeClock);
    const peaks = {
      drawCalls: 0,
      triangles: 0,
      textures: 0,
      geometries: 0,
      illustrativeInstances: 0,
    };
    const collectCounters = () => {
      for (const [key, field] of Object.entries({
        drawCalls: "drawCalls",
        triangles: "triangles",
        textures: "memoryTextures",
        geometries: "memoryGeometries",
        illustrativeInstances: "illustrativeInstances",
      }))
        peaks[key] = Math.max(peaks[key], Number(data[field] ?? 0));
      if (!requested) return;
      const key = `${data.detailTier}/${data.lifeTier}/${data.lifeAgents}`;
      const rendered = Number(data.lifeRenderedAgents);
      if (!observedLoads.has(key))
        observedLoads.set(key, {
          renderTier: data.detailTier,
          lifeTier: data.lifeTier,
          lifeAgents: Number(data.lifeAgents),
          minRenderedAgents: rendered,
          maxRenderedAgents: rendered,
          submissions: 0,
        });
      const load = observedLoads.get(key);
      load.submissions++;
      load.minRenderedAgents = Math.min(load.minRenderedAgents, rendered);
      load.maxRenderedAgents = Math.max(load.maxRenderedAgents, rendered);
    };
    let recording = false;
    const stop = window.__desktopFrames((time) => {
      if (!recording) return;
      // The engine publishes these counters just after notifying the frame observer.
      if (!requested || clocks.length) collectCounters();
      const clock = window.__desktopRafClock;
      if (clocks.at(-1) !== clock) {
        clocks.push(clock);
        firstSubmission.push(time);
        lastSubmission.push(time);
        submissionsPerClock.push(1);
      } else {
        lastSubmission[lastSubmission.length - 1] = time;
        submissionsPerClock[submissionsPerClock.length - 1]++;
      }
    });
    const state = window.__desktopStore.getState(),
      minutes = state.timeOfDayMinutes;
    try {
      recording = true;
      for (let step = 0; step < 600; step++) {
        await new Promise(requestAnimationFrame);
        window.__desktopStore.setState({
          heading: (32 + (step + 1) * 0.6) % 360,
          zoom: 1 + 0.16 * Math.sin(((step + 1) * Math.PI) / 150),
          timeOfDayMinutes: minutes,
        });
      }
      await new Promise(requestAnimationFrame);
      recording = false;
    } finally {
      stop();
    }
    collectCounters();
    return {
      peaks,
      ...(requested && {
        observedLoads: Array.from(observedLoads.values()),
        simulatedSeconds: Number(data.lifeClock) - startLifeClock,
      }),
      effectiveDpr:
        document.querySelector('[data-testid="demo-scene"] canvas').width /
        document.querySelector('[data-testid="demo-scene"] canvas').clientWidth,
      clocks,
      firstSubmission,
      lastSubmission,
      submissionsPerClock,
      counters: {
        drawCalls: Number(data.drawCalls),
        triangles: Number(data.triangles),
        textures: Number(data.memoryTextures),
        geometries: Number(data.memoryGeometries),
        renderTier: data.detailTier,
        lifeTier: data.lifeTier,
        lifeAgents: Number(data.lifeAgents),
      },
      heap: performance.memory
        ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize }
        : null,
    };
  }
  const phaseResult = phase
    ? await measureScenePhase(
        page,
        openScene,
        phase,
        requestedTier,
        requestedAgents[requestedTier],
        output,
      )
    : null;
  const scenarios = phase ? [] : matrix ? sceneMatrix : standardScenarios;
  for (const scenario of scenarios) {
    const { name: scenarioName, ...patch } = scenario;
    console.log(`Measuring ${scenarioName}`);
    if (!metadata || matrix) await openScene();
    await page.evaluate(
      (patch) =>
        window.__desktopStore.setState({
          ...patch,
          selectedDate: "2026-06-21",
          festivalAuto: false,
          realTimeEnabled: false,
          viewMode: "diorama",
          heading: 32,
          zoom: 1,
          lifeEnabled: true,
        }),
      patch,
    );
    await page.waitForTimeout(5000);
    const result = await page.evaluate(measureCamera, matrix ? scenario : null);
    await page.screenshot({
      path: path.join(output, `${scenarioName}.jpg`),
      type: "jpeg",
      quality: 75,
    });
    const intervals = result.lastSubmission
      .slice(1)
      .map((value, index) => value - result.lastSubmission[index]);
    const clockIntervals = result.clocks
      .slice(1)
      .map((value, index) => value - result.clocks[index]);
    const fps = result.clocks
      .slice(60)
      .map((clock, index) => 60000 / (clock - result.clocks[index]));
    const tier = matrix ? scenario.detailTier : "mid";
    const limits = limitsByTier[tier];
    const loadMatched =
      !matrix ||
      (result.observedLoads.length === 1 &&
        result.observedLoads[0].renderTier === tier &&
        result.observedLoads[0].lifeTier === tier &&
        result.observedLoads[0].lifeAgents === requestedAgents[tier] &&
        result.observedLoads[0].minRenderedAgents > 0 &&
        result.simulatedSeconds > 0);
    const complete =
      result.clocks.length >= 600 && intervals.every((ms) => Number.isFinite(ms) && ms > 0);
    const transitions = matrix ? await page.evaluate(measureSceneTransitions) : undefined;
    rows.push({
      scenario,
      complete,
      ...(matrix && {
        requestedLifeTier: tier,
        requestedLifeAgents: requestedAgents[tier],
        loadMatched,
        transitions,
        dprBudget: result.effectiveDpr > 0 && result.effectiveDpr <= limits.maxDpr,
      }),
      raw: result,
      intervalsMs: intervals,
      browserRafIntervalsMs: clockIntervals,
      frameMs: {
        p50: percentile(intervals, 0.5),
        p95: percentile(intervals, 0.95),
        max: Math.max(...intervals),
      },
      fps: { p05: percentile(fps, 0.05), p50: percentile(fps, 0.5), p95: percentile(fps, 0.95) },
      tier,
      limits,
      geometryBudget:
        loadMatched &&
        result.peaks.drawCalls > 0 &&
        result.peaks.drawCalls <= limits.drawCalls &&
        result.peaks.triangles > 0 &&
        result.peaks.triangles <= limits.triangles,
      frameBudget: tier === "mid" ? loadMatched && complete && Math.max(...intervals) <= 50 : null,
      fpsBudget: loadMatched && complete && percentile(fps, 0.5) >= limits.fps,
      gpuMemoryStatus: "NOT_VERIFIED",
    });
  }
  await writeFile(`${memoryPath}.stop`, "stop");
  if (gpuSampler && gpuSampler.exitCode === null && !samplerError) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 12000);
      gpuSampler.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  const gpuMemory = await readFile(memoryPath, "utf8")
    .then(JSON.parse)
    .catch(() => ({ status: "NOT_VERIFIED", samples: [] }));
  if (matrix) delete gpuMemory.errorText;
  gpuMemory.baselineStatus = baselineStatus;
  if (phaseResult) phaseResult.memory = phaseMemory(gpuMemory, phaseResult);
  const measuredTier = matrix ? requestedTier : "mid";
  gpuMemory.budgetBytes = measuredTier ? limitsByTier[measuredTier].gpuBytes : null;
  if (requestedTier) {
    gpuMemory.tier = requestedTier;
    gpuMemory.tierBudgetStatus = "NOT_VERIFIED";
  }
  if (gpuMemory.status === "MEASURED" || gpuMemory.status === "PARTIAL") {
    const upperBound = gpuMemory.adapterUpperBoundBytes;
    gpuMemory.peakResidentAllocationBytes = gpuMemory.perProcessPeakBytes ?? null;
    gpuMemory.peakCommittedBytes =
      Math.max(...gpuMemory.samples.map((sample) => sample.perProcess?.committedBytes ?? 0)) ||
      null;
    gpuMemory.upperBoundSource =
      "adapter-level dedicated usage delta, includes every process on the adapter";
    const measured =
      gpuMemory.status === "MEASURED" &&
      baselineStatus === "CAPTURED" &&
      gpuSampler?.exitCode === 0 &&
      Number.isFinite(upperBound);
    if (measured) for (const row of rows) row.gpuMemoryStatus = "MEASURED_BATCH_UPPER_BOUND";
    const withinBudget = !phase && measured && measuredTier && upperBound <= gpuMemory.budgetBytes;
    gpuMemory.midBudgetStatus = measuredTier === "mid" && withinBudget ? "MET" : "NOT_VERIFIED";
    if (requestedTier && withinBudget) gpuMemory.tierBudgetStatus = "MET";
  } else {
    gpuMemory.upperBoundSource = null;
    gpuMemory.midBudgetStatus = "NOT_VERIFIED";
  }
  await writeFile(
    `${output}/report.json`,
    JSON.stringify(
      {
        syntheticOnly: Boolean(HOME_NEIGHBORHOOD.manifest.isSynthetic),
        gpuMemory,
        ...(phaseResult && { phaseResult }),
        environment: metadata,
        fixtureSha256: createHash("sha256").update(JSON.stringify(HOME_NEIGHBORHOOD)).digest("hex"),
        scriptSha256: createHash("sha256")
          .update(await readFile(new URL(import.meta.url)))
          .digest("hex"),
        cameraPath: phase
          ? null
          : {
              steps: 600,
              headingStart: 32,
              degreesPerStep: 0.6,
              zoomBase: 1,
              zoomAmplitude: 0.16,
            },
        method: phase
          ? "Single workload in a fresh browser. Phase memory is the signed difference from the pre-browser adapter reading. Diagnostic phases cannot certify a full tier budget."
          : "Actual engine render notifications grouped by browser RAF timestamp, with duplicate submissions retained as counts. Frame times are completed CPU submission cadence; FPS uses rolling 60-frame windows of unique rendered RAF opportunities. All intervals are retained. Heap is a browser estimate. GPU memory is sampled across the batch.",
        budgetReference: matrix
          ? "Requested detail tier. A reduced simulation load cannot pass the requested workload. The 50 ms maximum applies to mid only. GPU memory has no per-scenario verdict."
          : "Fixed mid regardless of simulation density.",
        ...(phase && {
          phaseScriptSha256: createHash("sha256")
            .update(await readFile(new URL("./scene-phases.mjs", import.meta.url)))
            .digest("hex"),
        }),
        ...(matrix && {
          transitionScriptSha256: createHash("sha256")
            .update(await readFile(new URL("./scene-transitions.mjs", import.meta.url)))
            .digest("hex"),
          transitionMethod:
            "Each scenario opens a fresh document. After camera measurement, round 1 is the first switch in that document. Times start at the public state setter. preRenderMs includes all work before WebGLRenderer.render, renderCpuMs sums CPU time inside onscreen render calls, firstSubmissionMs ends at the engine notification, synchronousMs includes the full setter. fenceObservedMs ends on the first RAF poll observing GPU completion, including queue and polling delays. No display scanout or isolated GPU execution timing.",
        }),
        rows,
        errors,
        externalHosts: [...new Set(external)],
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    JSON.stringify({
      channel: metadata.channel,
      ...(phaseResult && {
        phase,
        memory: phaseResult.memory,
        loadMatched: phaseResult.loadMatched,
        heapGrowth: phaseResult.heapGrowth,
      }),
      rows: rows.map(
        ({
          scenario,
          complete,
          frameMs,
          fps,
          geometryBudget,
          frameBudget,
          fpsBudget,
          loadMatched,
          raw,
        }) => ({
          scenario,
          complete,
          ...(matrix && {
            loadMatched,
            observedLoads: raw.observedLoads,
            effectiveDpr: raw.effectiveDpr,
          }),
          frameMs,
          fps,
          geometryBudget,
          frameBudget,
          fpsBudget,
        }),
      ),
      errors,
      externalHosts: [...new Set(external)],
    }),
  );
  if (phaseResult && (errors.length || external.length)) throw Error("SCENE_PHASE_ERRORS");
} catch (error) {
  await writeFile(
    path.join(output, "incomplete.json"),
    JSON.stringify(
      {
        syntheticOnly: Boolean(HOME_NEIGHBORHOOD.manifest.isSynthetic),
        complete: false,
        errorType: error.name,
        rows,
        errors,
        externalHosts: [...new Set(external)],
      },
      null,
      2,
    ) + "\n",
  );
  throw error;
} finally {
  await writeFile(`${memoryPath}.stop`, "stop");
  if (gpuSampler?.exitCode === null) gpuSampler.kill();
  await browser.close();
}
