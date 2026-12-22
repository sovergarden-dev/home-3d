import { expect, test, type Page } from "@playwright/test";
import type { Camera, DirectionalLight, Scene, WebGLRenderer } from "three";

// Camera telemetry puts private pose history in the DOM captured by Playwright traces.
const telemetryTest = test.extend({ trace: "off" });

const CAMERA_TELEMETRY_ATTRIBUTES = [
  "data-frame-log",
  "data-shadow-frame-log",
  "data-camera-target",
  "data-camera-distance",
  "data-camera-yaw",
  "data-camera-pitch",
] as const;

async function waitForRenderedHome(page: Page, qaTelemetry = false) {
  await page.goto(qaTelemetry ? "/?qa-telemetry=1" : "/");
  const root = page.locator("#scene-root");
  await expect(root).toHaveAttribute("data-scene-state", /ready|fallback/, { timeout: 60000 });
  const ready = (await root.getAttribute("data-scene-state")) === "ready";
  if (process.env["REQUIRE_WEBGL2"] === "1") expect(ready).toBe(true);
  test.skip(!ready, "WebGL2 unavailable; world geometry lifecycle NOT_VERIFIED.");
  return { root, scene: page.getByTestId("demo-scene") };
}

interface ExpectedPresetPose {
  readonly target: readonly [number, number, number];
  readonly yaw: number;
  readonly pitch: number;
  readonly distance: number;
}

const PRESET_EXPECTED_POSES: ReadonlyArray<readonly [string, ExpectedPresetPose]> = [
  ["camera-preset-home-facade", { target: [0, 2.5, -1.5], yaw: -1.35, pitch: 0.28, distance: 26 }],
  [
    "camera-preset-intersection",
    { target: [-14, 1.5, 18.5], yaw: -0.7, pitch: 0.45, distance: 54 },
  ],
  ["camera-preset-tran-hung-dao", { target: [10, 2, 18.5], yaw: -1.42, pitch: 0.34, distance: 50 }],
  ["camera-preset-overview", { target: [0, 0.8, 0], yaw: -0.52, pitch: 0.78, distance: 770 }],
];

interface SettledBudgetSample {
  poseSig: string;
  label: string;
  detailTier: string;
  lifeTier: string;
  lifeAgents: number;
  maxDrawCalls: number;
  maxDrawCallsByTier: Partial<Record<"low" | "mid" | "high", number>>;
  reducedLifeTier: boolean;
}

interface HighLifeBudgetSample {
  label: string;
  sampleCount: number;
  timeMinutes: number;
  weather: string;
  detailTier: string;
  lifeTier: string;
  lifeAgents: number;
  lifeRenderedAgents: number;
  infillMeshes: number;
  infillCount: number;
  minDrawCalls: number;
  drawCalls: number;
  shadowFrameDrawCalls: number;
  shadowFramePeakDrawCalls: number;
  triangles: number;
  shadowFrameTriangles: number;
  shadowFramePeakTriangles: number;
  shadowUpdateEpoch: number;
  shadowFrameCount: number;
  lifeClock: number;
}

interface ShadowFrameLogEntry {
  epoch: number;
  drawCalls: number;
  triangles: number;
  cameraSettled: boolean;
  atmosphereSettled: boolean;
  target: readonly [number, number, number];
  distance: number;
  yaw: number;
  pitch: number;
  detailTier: string;
  lifeTier: string;
  lifeAgents: number;
  lifeRenderedAgents: number;
  infillColorDraws: number;
  infillShadowDraws: number;
  poseSig: string;
}

function parseShadowFrameLog(raw: string | null): ShadowFrameLogEntry[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(";")
    .filter((token) => token.length > 0)
    .map((token) => {
      const parts = token.split("|");
      if (parts.length !== 15) throw Error("Malformed frame log token");
      const epoch = Number(parts[0]);
      const drawCalls = Number(parts[1]);
      const triangles = Number(parts[2]);
      if (
        !Number.isInteger(epoch) ||
        epoch < 1 ||
        !Number.isInteger(drawCalls) ||
        drawCalls < 0 ||
        !Number.isInteger(triangles) ||
        triangles < 0 ||
        (parts[3] !== "0" && parts[3] !== "1") ||
        (parts[4] !== "0" && parts[4] !== "1")
      ) {
        throw Error("Malformed frame log token");
      }
      const targetParts = parts[5]!.split(",").map(Number);
      const distance = Number(parts[6]);
      const yaw = Number(parts[7]);
      const pitch = Number(parts[8]);
      const detailTier = parts[9]!;
      const lifeTier = parts[10]!;
      const lifeAgents = Number(parts[11]);
      const lifeRenderedAgents = Number(parts[12]);
      const infillColorDraws = Number(parts[13]);
      const infillShadowDraws = Number(parts[14]);
      if (
        targetParts.length !== 3 ||
        !targetParts.every(Number.isFinite) ||
        ![distance, yaw, pitch].every(Number.isFinite) ||
        detailTier.length === 0 ||
        lifeTier.length === 0 ||
        !Number.isInteger(lifeAgents) ||
        lifeAgents < 0 ||
        !Number.isInteger(lifeRenderedAgents) ||
        lifeRenderedAgents < 0 ||
        ![infillColorDraws, infillShadowDraws].every((n) => Number.isInteger(n) && n >= 0)
      ) {
        throw Error("Malformed frame log token");
      }
      return {
        epoch,
        drawCalls,
        triangles,
        cameraSettled: parts[3] === "1",
        atmosphereSettled: parts[4] === "1",
        target: [targetParts[0]!, targetParts[1]!, targetParts[2]!] as const,
        distance,
        yaw,
        pitch,
        detailTier,
        lifeTier,
        lifeAgents,
        lifeRenderedAgents,
        infillColorDraws,
        infillShadowDraws,
        poseSig: `${parts[5]}|${parts[6]}|${parts[7]}|${parts[8]}`,
      };
    });
}

function parseFrameLog(raw: string | null): ShadowFrameLogEntry[] {
  return parseShadowFrameLog(raw);
}

function assertContiguousFrameWindow(
  entries: ShadowFrameLogEntry[],
  startSeq: number,
  endSeq: number,
  minFrames: number,
): ShadowFrameLogEntry[] {
  const windowEntries = entries.filter((entry) => entry.epoch > startSeq && entry.epoch <= endSeq);
  expect(windowEntries.length).toBeGreaterThanOrEqual(minFrames);
  expect(windowEntries[0]!.epoch).toBe(startSeq + 1);
  expect(windowEntries[windowEntries.length - 1]!.epoch).toBe(endSeq);
  for (let i = 1; i < windowEntries.length; i += 1) {
    expect(windowEntries[i]!.epoch).toBe(windowEntries[i - 1]!.epoch + 1);
  }
  return windowEntries;
}

function poseMatchesExpected(
  pose: {
    readonly target: readonly [number, number, number];
    readonly distance: number;
    readonly yaw: number;
    readonly pitch: number;
  },
  exp: ExpectedPresetPose,
): boolean {
  const dTarget = Math.hypot(
    pose.target[0] - exp.target[0],
    pose.target[1] - exp.target[1],
    pose.target[2] - exp.target[2],
  );
  const dYaw = Math.abs(Math.atan2(Math.sin(pose.yaw - exp.yaw), Math.cos(pose.yaw - exp.yaw)));
  return (
    dTarget <= 0.6 &&
    Math.abs(pose.distance - exp.distance) <= 1.2 &&
    dYaw <= 0.06 &&
    Math.abs(pose.pitch - exp.pitch) <= 0.06
  );
}

async function waitForExpectedPresetPose(
  page: import("@playwright/test").Page,
  expectedPose: ExpectedPresetPose,
): Promise<void> {
  await page.waitForFunction(
    (exp) => {
      const el = document.querySelector('[data-testid="demo-scene"]');
      if (!el || el.getAttribute("data-camera-settled") !== "true") return false;
      const targetRaw = (el.getAttribute("data-camera-target") ?? "").split(",").map(Number);
      const distance = Number(el.getAttribute("data-camera-distance"));
      const yaw = Number(el.getAttribute("data-camera-yaw"));
      const pitch = Number(el.getAttribute("data-camera-pitch"));
      if (targetRaw.length !== 3 || !targetRaw.every(Number.isFinite)) return false;
      if (![distance, yaw, pitch].every(Number.isFinite)) return false;
      const dTarget = Math.hypot(
        targetRaw[0]! - exp.target[0],
        targetRaw[1]! - exp.target[1],
        targetRaw[2]! - exp.target[2],
      );
      const dYaw = Math.abs(Math.atan2(Math.sin(yaw - exp.yaw), Math.cos(yaw - exp.yaw)));
      return (
        dTarget <= 0.6 &&
        Math.abs(distance - exp.distance) <= 1.2 &&
        dYaw <= 0.06 &&
        Math.abs(pitch - exp.pitch) <= 0.06
      );
    },
    expectedPose,
    { timeout: 30000, polling: 50 },
  );
}

const DETAIL_BUDGETS = {
  low: { drawCalls: 120, triangles: 400_000 },
  mid: { drawCalls: 200, triangles: 800_000 },
  high: { drawCalls: 400, triangles: 3_000_000 },
} as const;

async function waitForSettledDrawCalls(
  page: import("@playwright/test").Page,
  scene: import("@playwright/test").Locator,
  label: string,
  expectedPose?: ExpectedPresetPose,
  expectedDetailTier: keyof typeof DETAIL_BUDGETS = "high",
  tierChange?: { frameSeq: number; shadowEpoch: number },
  windowFrames = 4,
): Promise<SettledBudgetSample> {
  if (expectedPose) {
    await waitForExpectedPresetPose(page, expectedPose);
  }
  await expect(scene).toHaveAttribute("data-camera-settled", "true", { timeout: 15000 });
  await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 15000 });
  const poseSig = `${await scene.getAttribute("data-camera-target")}|${await scene.getAttribute("data-camera-distance")}|${await scene.getAttribute("data-camera-yaw")}|${await scene.getAttribute("data-camera-pitch")}`;
  const startSeq = Number((await scene.getAttribute("data-render-frame-seq")) ?? "0");
  const windowHandle = await page.waitForFunction(
    (targetSeq) => {
      const el = document.querySelector('[data-testid="demo-scene"]');
      if (!el) return null;
      if (
        el.getAttribute("data-camera-settled") !== "true" ||
        el.getAttribute("data-atmosphere-settled") !== "true"
      ) {
        return null;
      }
      const seq = Number(el.getAttribute("data-render-frame-seq") ?? "0");
      if (seq < targetSeq) return null;
      const drawCalls = Number(el.getAttribute("data-draw-calls") ?? "0");
      if (!(drawCalls > 0)) return null;
      return {
        renderFrameSeq: seq,
        drawCalls,
        frameLogRaw: el.getAttribute("data-frame-log"),
        shadowFrameLogRaw: el.getAttribute("data-shadow-frame-log"),
        shadowUpdateEpoch: Number(el.getAttribute("data-shadow-update-epoch")?.trim() || NaN),
        detailTier: el.getAttribute("data-detail-tier"),
        lifeTier: el.getAttribute("data-life-tier") ?? "low",
        lifeAgents: Number(el.getAttribute("data-life-agents") ?? "0"),
      };
    },
    startSeq + windowFrames,
    { timeout: 15000, polling: "raf" },
  );
  let windowSnapshot;
  try {
    windowSnapshot = await windowHandle.jsonValue();
  } finally {
    await windowHandle.dispose();
  }
  if (!windowSnapshot) throw Error("No settled render window");
  const loggedFrames = parseFrameLog(windowSnapshot.frameLogRaw);
  const windowEntries = assertContiguousFrameWindow(
    loggedFrames,
    startSeq,
    windowSnapshot.renderFrameSeq,
    windowFrames,
  );
  expect(windowSnapshot.detailTier).toBe(expectedDetailTier);
  const detailBudget = DETAIL_BUDGETS[expectedDetailTier];
  let maxDrawCalls = 0;
  const maxDrawCallsByTier: Partial<Record<"low" | "mid" | "high", number>> = {};
  let transitionEntries: ShadowFrameLogEntry[] = [];
  if (tierChange) {
    const transition = assertContiguousFrameWindow(loggedFrames, tierChange.frameSeq, startSeq, 1);
    const firstTierFrame = transition.findIndex((entry) => entry.detailTier === expectedDetailTier);
    expect(firstTierFrame).toBeGreaterThanOrEqual(0);
    const refreshes = assertContiguousFrameWindow(
      parseShadowFrameLog(windowSnapshot.shadowFrameLogRaw),
      tierChange.shadowEpoch,
      windowSnapshot.shadowUpdateEpoch,
      1,
    );
    transitionEntries = [...transition.slice(firstTierFrame), ...refreshes];
  }
  for (const entry of [...transitionEntries, ...windowEntries]) {
    expect(entry.cameraSettled).toBe(true);
    expect(entry.atmosphereSettled).toBe(true);
    if (expectedPose) {
      expect(poseMatchesExpected(entry, expectedPose)).toBe(true);
    }
    expect(entry.detailTier).toBe(expectedDetailTier);
    expect(entry.drawCalls).toBeLessThanOrEqual(detailBudget.drawCalls);
    expect(entry.triangles).toBeGreaterThan(0);
    expect(entry.triangles).toBeLessThanOrEqual(detailBudget.triangles);
    expect(["low", "mid", "high"]).toContain(entry.lifeTier);
    const typedLifeTier = entry.lifeTier as "low" | "mid" | "high";
    const limit = typedLifeTier === "low" ? 120 : 200;
    expect(entry.drawCalls).toBeGreaterThan(0);
    expect(entry.drawCalls).toBeLessThanOrEqual(limit);
    if (entry.drawCalls > maxDrawCalls) maxDrawCalls = entry.drawCalls;
    maxDrawCallsByTier[typedLifeTier] = Math.max(
      maxDrawCallsByTier[typedLifeTier] ?? 0,
      entry.drawCalls,
    );
  }
  const lastEntry = windowEntries[windowEntries.length - 1]!;
  expect(windowSnapshot.drawCalls).toBe(lastEntry.drawCalls);
  expect(maxDrawCalls).toBeGreaterThan(0);
  for (const [tier, peak] of Object.entries(maxDrawCallsByTier)) {
    const tierLimit = tier === "low" ? 120 : 200;
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(tierLimit);
  }
  return {
    poseSig,
    label,
    detailTier: lastEntry.detailTier,
    lifeTier: lastEntry.lifeTier,
    lifeAgents: lastEntry.lifeAgents,
    maxDrawCalls,
    maxDrawCallsByTier,
    reducedLifeTier: lastEntry.detailTier === "high" && lastEntry.lifeTier !== "high",
  };
}

async function assertHighLifePresetBudget(
  page: import("@playwright/test").Page,
  scene: import("@playwright/test").Locator,
  label: string,
  shadowExpectation:
    { mode: "fresh"; minEpoch: number } | { mode: "inactive"; expectedEpoch: number },
  expectedAtmosphere: { timeMinutes: number; weather: string },
  expectedPose?: ExpectedPresetPose,
  sampleEpochs = 4,
): Promise<HighLifeBudgetSample> {
  expect(sampleEpochs).toBeGreaterThanOrEqual(4);
  if (expectedPose) {
    await waitForExpectedPresetPose(page, expectedPose);
  }
  await expect(scene).toHaveAttribute("data-camera-settled", "true", { timeout: 30000 });
  await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
  if (shadowExpectation.mode === "fresh") {
    await page.waitForFunction(
      ({ minEpoch, exp }) => {
        const el = document.querySelector('[data-testid="demo-scene"]');
        if (!el || Number(el.getAttribute("data-shadow-update-epoch") ?? "0") < minEpoch) {
          return false;
        }
        const raw = el.getAttribute("data-shadow-frame-log") ?? "";
        if (!raw) return false;
        for (const token of raw.split(";")) {
          if (!token) continue;
          const parts = token.split("|");
          if (parts.length !== 15) continue;
          const epoch = Number(parts[0]);
          if (
            epoch < minEpoch ||
            parts[3] !== "1" ||
            parts[4] !== "1" ||
            parts[9] !== "high" ||
            parts[10] !== "high" ||
            !(Number(parts[11]) >= 400) ||
            !(Number(parts[12]) >= 400)
          ) {
            continue;
          }
          if (!exp) return true;
          const t = parts[5]!.split(",").map(Number);
          const d = Number(parts[6]);
          const y = Number(parts[7]);
          const p = Number(parts[8]);
          if (t.length !== 3 || !t.every(Number.isFinite) || ![d, y, p].every(Number.isFinite)) {
            continue;
          }
          const dTarget = Math.hypot(
            t[0]! - exp.target[0],
            t[1]! - exp.target[1],
            t[2]! - exp.target[2],
          );
          const dYaw = Math.abs(Math.atan2(Math.sin(y - exp.yaw), Math.cos(y - exp.yaw)));
          if (
            dTarget <= 0.6 &&
            Math.abs(d - exp.distance) <= 1.2 &&
            dYaw <= 0.06 &&
            Math.abs(p - exp.pitch) <= 0.06
          ) {
            return true;
          }
        }
        return false;
      },
      { minEpoch: shadowExpectation.minEpoch, exp: expectedPose ?? null },
      { timeout: 30000, polling: 50 },
    );
  } else {
    await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", "0", { timeout: 30000 });
    await expect(scene).toHaveAttribute(
      "data-shadow-update-epoch",
      String(shadowExpectation.expectedEpoch),
      { timeout: 30000 },
    );
  }
  const startState = await scene.evaluateHandle((el, frameCount) => {
    const startSeq = Number(el.getAttribute("data-render-frame-seq") ?? "0");
    const callsAttribute = "data-shadow-frame-draw-calls";
    const trianglesAttribute = "data-shadow-frame-triangles";
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => changes.push(...batch));
    observer.observe(el, {
      attributes: true,
      attributeFilter: [callsAttribute, trianglesAttribute],
      attributeOldValue: true,
    });
    // Consecutive synchronous draws can overwrite a counter before the observer callback runs.
    const peak = (attribute: string) => {
      let maximum = Number(el.getAttribute(attribute)?.trim() || NaN);
      for (const change of changes) {
        if (change.attributeName === attribute) {
          maximum = Math.max(maximum, Number(change.oldValue?.trim() || NaN));
        }
      }
      return maximum;
    };
    return {
      startSeq,
      targetSeq: startSeq + frameCount,
      firstLifeClock: Number(el.getAttribute("data-life-clock") ?? "0"),
      observer,
      readShadowPeaks() {
        changes.push(...observer.takeRecords());
        return { drawCalls: peak(callsAttribute), triangles: peak(trianglesAttribute) };
      },
    };
  }, sampleEpochs);
  const windowHandle = await page
    .waitForFunction(
      (start) => {
        const { targetSeq, firstLifeClock } = start;
        const el = document.querySelector('[data-testid="demo-scene"]');
        if (!el) return null;
        const seq = Number(el.getAttribute("data-render-frame-seq") ?? "0");
        const lifeClock = Number(el.getAttribute("data-life-clock") ?? "0");
        if (seq < targetSeq || !(lifeClock > firstLifeClock)) return null;
        return {
          startSeq: start.startSeq,
          firstLifeClock,
          windowShadowPeaks: start.readShadowPeaks(),
          renderFrameSeq: seq,
          frameLogRaw: el.getAttribute("data-frame-log"),
          cameraSettled: el.getAttribute("data-camera-settled"),
          atmosphereSettled: el.getAttribute("data-atmosphere-settled"),
          reducedMotion: el.getAttribute("data-reduced-motion"),
          timeMinutes: Number(el.getAttribute("data-time-minutes") ?? "-1"),
          weather: el.getAttribute("data-weather") ?? "",
          detailTier: el.getAttribute("data-detail-tier"),
          lifeTier: el.getAttribute("data-life-tier"),
          lifeVisible: el.getAttribute("data-life-visible"),
          infillMeshes: Number(el.getAttribute("data-infill-meshes") ?? "0"),
          infillCount: Number(el.getAttribute("data-infill-count") ?? "0"),
          infillOrigin: el.getAttribute("data-infill-origin"),
          drawCalls: Number(el.getAttribute("data-draw-calls") ?? "0"),
          shadowFrameDrawCalls: Number(el.getAttribute("data-shadow-frame-draw-calls") ?? "0"),
          shadowFramePeakDrawCalls: Number(
            el.getAttribute("data-shadow-frame-peak-draw-calls")?.trim() || NaN,
          ),
          triangles: Number(el.getAttribute("data-triangles") ?? "0"),
          shadowFrameTriangles: Number(el.getAttribute("data-shadow-frame-triangles") ?? "0"),
          shadowFramePeakTriangles: Number(
            el.getAttribute("data-shadow-frame-peak-triangles")?.trim() || NaN,
          ),
          shadowUpdateEpoch: Number(el.getAttribute("data-shadow-update-epoch") ?? "0"),
          shadowFrameLogRaw: el.getAttribute("data-shadow-frame-log"),
          lifeAgents: Number(el.getAttribute("data-life-agents") ?? "0"),
          lifeRenderedAgents: Number(el.getAttribute("data-life-rendered-agents") ?? "0"),
          lifeClock,
          poseSig: `${el.getAttribute("data-camera-target")}|${el.getAttribute("data-camera-distance")}|${el.getAttribute("data-camera-yaw")}|${el.getAttribute("data-camera-pitch")}`,
        };
      },
      startState,
      { timeout: 30000, polling: "raf" },
    )
    .finally(async () => {
      try {
        await startState.evaluate((start) => start.observer.disconnect());
      } finally {
        await startState.dispose();
      }
    });
  let frameSample;
  try {
    frameSample = await windowHandle.jsonValue();
  } finally {
    await windowHandle.dispose();
  }
  if (!frameSample) throw Error("No high-life render window");
  const frameWindow = assertContiguousFrameWindow(
    parseFrameLog(frameSample.frameLogRaw),
    frameSample.startSeq,
    frameSample.renderFrameSeq,
    sampleEpochs,
  );
  const lastFrame = frameWindow[frameWindow.length - 1]!;
  expect(frameSample.poseSig === lastFrame.poseSig).toBe(true);
  if (expectedPose) {
    const matchesAnotherPreset = PRESET_EXPECTED_POSES.some(
      ([, pose]) => pose !== expectedPose && poseMatchesExpected(lastFrame, pose),
    );
    expect(matchesAnotherPreset).toBe(false);
  }
  expect(frameSample.cameraSettled).toBe("true");
  expect(frameSample.atmosphereSettled).toBe("true");
  expect(frameSample.reducedMotion).toBe("false");
  expect(frameSample.timeMinutes).toBe(expectedAtmosphere.timeMinutes);
  expect(frameSample.weather).toBe(expectedAtmosphere.weather);
  expect(frameSample.detailTier).toBe("high");
  expect(frameSample.lifeTier).toBe("high");
  expect(frameSample.lifeVisible).toBe("true");
  expect(frameSample.infillMeshes).toBe(2);
  expect(frameSample.infillCount).toBe(116);
  expect(frameSample.infillOrigin).toBe("estimated_infill");
  expect(frameSample.lifeAgents).toBeGreaterThanOrEqual(400);
  expect(frameSample.lifeRenderedAgents).toBeGreaterThanOrEqual(400);
  expect(frameSample.drawCalls).toBeGreaterThan(0);
  expect(frameSample.drawCalls).toBeLessThanOrEqual(200);
  expect(frameSample.triangles).toBeGreaterThan(0);
  expect(frameSample.triangles).toBeLessThanOrEqual(800_000);
  expect(Number.isFinite(frameSample.shadowFramePeakDrawCalls)).toBe(true);
  expect(Number.isFinite(frameSample.shadowFramePeakTriangles)).toBe(true);
  expect(frameSample.shadowFramePeakDrawCalls).toBeLessThanOrEqual(200);
  expect(frameSample.shadowFramePeakTriangles).toBeLessThanOrEqual(800_000);

  let minDrawCalls = Infinity;
  let maxDrawCalls = 0;
  let maxTriangles = 0;
  for (const frameEntry of frameWindow) {
    expect(frameEntry.infillColorDraws).toBe(2);
    expect(frameEntry.infillShadowDraws).toBe(0);
    expect(frameEntry.cameraSettled).toBe(true);
    expect(frameEntry.atmosphereSettled).toBe(true);
    expect(frameEntry.detailTier).toBe("high");
    expect(frameEntry.lifeTier).toBe("high");
    expect(frameEntry.lifeAgents).toBeGreaterThanOrEqual(400);
    expect(frameEntry.lifeRenderedAgents).toBeGreaterThanOrEqual(400);
    if (expectedPose) {
      expect(poseMatchesExpected(frameEntry, expectedPose)).toBe(true);
    }
    expect(frameEntry.drawCalls).toBeGreaterThan(0);
    expect(frameEntry.drawCalls).toBeLessThanOrEqual(200);
    expect(frameEntry.triangles).toBeGreaterThan(0);
    expect(frameEntry.triangles).toBeLessThanOrEqual(800_000);
    if (frameEntry.drawCalls < minDrawCalls) minDrawCalls = frameEntry.drawCalls;
    if (frameEntry.drawCalls > maxDrawCalls) maxDrawCalls = frameEntry.drawCalls;
    if (frameEntry.triangles > maxTriangles) maxTriangles = frameEntry.triangles;
  }

  let maxShadowFrameDrawCalls = frameSample.windowShadowPeaks.drawCalls;
  let maxSettledShadowFrameDrawCalls = 0;
  let maxShadowFrameTriangles = frameSample.windowShadowPeaks.triangles;
  let maxSettledShadowFrameTriangles = 0;
  const seenShadowEpochs = new Set<number>();
  const seenSettledShadowEpochs = new Set<number>();
  const logEntries = parseShadowFrameLog(frameSample.shadowFrameLogRaw);
  if (shadowExpectation.mode === "fresh") {
    expect(frameSample.shadowUpdateEpoch).toBeGreaterThanOrEqual(shadowExpectation.minEpoch);
    expect(frameSample.shadowFrameDrawCalls).toBeGreaterThan(0);
    expect(frameSample.shadowFrameDrawCalls).toBeLessThanOrEqual(200);
    expect(frameSample.shadowFrameTriangles).toBeGreaterThan(0);
    expect(frameSample.shadowFrameTriangles).toBeLessThanOrEqual(800_000);
    const freshEntries = logEntries.filter((entry) => entry.epoch >= shadowExpectation.minEpoch);
    expect(freshEntries.length).toBeGreaterThanOrEqual(1);
    expect(freshEntries[0]!.epoch).toBe(shadowExpectation.minEpoch);
    expect(freshEntries[freshEntries.length - 1]!.epoch).toBe(frameSample.shadowUpdateEpoch);
    for (let i = 0; i < freshEntries.length; i += 1) {
      const entry = freshEntries[i]!;
      if (i > 0) expect(entry.epoch).toBe(freshEntries[i - 1]!.epoch + 1);
      expect(entry.drawCalls).toBeGreaterThan(0);
      expect(entry.drawCalls).toBeLessThanOrEqual(200);
      expect(entry.triangles).toBeGreaterThan(0);
      expect(entry.triangles).toBeLessThanOrEqual(800_000);
      seenShadowEpochs.add(entry.epoch);
      if (entry.drawCalls > maxShadowFrameDrawCalls) maxShadowFrameDrawCalls = entry.drawCalls;
      if (entry.triangles > maxShadowFrameTriangles) maxShadowFrameTriangles = entry.triangles;
    }
    const settledMatchingEntries = freshEntries.filter(
      (entry) =>
        entry.cameraSettled &&
        entry.atmosphereSettled &&
        entry.detailTier === "high" &&
        entry.lifeTier === "high" &&
        entry.lifeAgents >= 400 &&
        entry.lifeRenderedAgents >= 400 &&
        (expectedPose
          ? poseMatchesExpected(entry, expectedPose)
          : entry.poseSig === frameSample.poseSig),
    );
    expect(settledMatchingEntries.length).toBeGreaterThanOrEqual(1);
    for (const entry of settledMatchingEntries) {
      expect(entry.infillColorDraws).toBe(2);
      expect(entry.infillShadowDraws).toBe(1);
      seenSettledShadowEpochs.add(entry.epoch);
      if (entry.drawCalls > maxSettledShadowFrameDrawCalls) {
        maxSettledShadowFrameDrawCalls = entry.drawCalls;
      }
      if (entry.triangles > maxSettledShadowFrameTriangles) {
        maxSettledShadowFrameTriangles = entry.triangles;
      }
    }
    if (frameSample.shadowFrameDrawCalls > maxShadowFrameDrawCalls) {
      maxShadowFrameDrawCalls = frameSample.shadowFrameDrawCalls;
    }
    if (frameSample.shadowFrameTriangles > maxShadowFrameTriangles) {
      maxShadowFrameTriangles = frameSample.shadowFrameTriangles;
    }
  } else {
    expect(frameSample.shadowUpdateEpoch).toBe(shadowExpectation.expectedEpoch);
    expect(frameSample.shadowFrameDrawCalls).toBe(0);
    expect(frameSample.shadowFrameTriangles).toBe(0);
    expect(logEntries.some((entry) => entry.epoch > shadowExpectation.expectedEpoch)).toBe(false);
    // Every frame in the sampled window passed both settlement checks above.
    maxSettledShadowFrameDrawCalls = maxShadowFrameDrawCalls;
    maxSettledShadowFrameTriangles = maxShadowFrameTriangles;
  }
  expect(frameSample.shadowFramePeakDrawCalls).toBeGreaterThanOrEqual(maxShadowFrameDrawCalls);
  expect(frameSample.shadowFramePeakTriangles).toBeGreaterThanOrEqual(maxShadowFrameTriangles);
  expect(frameSample.lifeClock).toBeGreaterThan(frameSample.firstLifeClock);
  expect(maxDrawCalls).toBeLessThanOrEqual(200);
  expect(maxTriangles).toBeLessThanOrEqual(800_000);
  if (shadowExpectation.mode === "fresh") {
    expect(seenShadowEpochs.size).toBeGreaterThanOrEqual(1);
    expect(seenSettledShadowEpochs.size).toBeGreaterThanOrEqual(1);
    expect(maxShadowFrameDrawCalls).toBeGreaterThan(minDrawCalls);
    expect(maxShadowFrameDrawCalls).toBeLessThanOrEqual(200);
    expect(maxShadowFrameTriangles).toBeGreaterThan(0);
    expect(maxShadowFrameTriangles).toBeLessThanOrEqual(800_000);
    expect(maxSettledShadowFrameDrawCalls).toBeGreaterThan(minDrawCalls);
    expect(maxSettledShadowFrameDrawCalls).toBeLessThanOrEqual(200);
    expect(maxSettledShadowFrameTriangles).toBeGreaterThan(0);
    expect(maxSettledShadowFrameTriangles).toBeLessThanOrEqual(800_000);
  } else {
    expect(maxShadowFrameDrawCalls).toBe(0);
    expect(maxSettledShadowFrameDrawCalls).toBe(0);
    expect(maxShadowFrameTriangles).toBe(0);
    expect(maxSettledShadowFrameTriangles).toBe(0);
  }
  return {
    label,
    sampleCount: frameWindow.length,
    timeMinutes: expectedAtmosphere.timeMinutes,
    weather: expectedAtmosphere.weather,
    detailTier: "high",
    lifeTier: "high",
    lifeAgents: frameSample.lifeAgents,
    lifeRenderedAgents: frameSample.lifeRenderedAgents,
    infillMeshes: frameSample.infillMeshes,
    infillCount: frameSample.infillCount,
    minDrawCalls,
    drawCalls: maxDrawCalls,
    shadowFrameDrawCalls:
      shadowExpectation.mode === "fresh" ? maxSettledShadowFrameDrawCalls : maxShadowFrameDrawCalls,
    shadowFramePeakDrawCalls: frameSample.shadowFramePeakDrawCalls,
    triangles: maxTriangles,
    shadowFrameTriangles:
      shadowExpectation.mode === "fresh" ? maxSettledShadowFrameTriangles : maxShadowFrameTriangles,
    shadowFramePeakTriangles: frameSample.shadowFramePeakTriangles,
    shadowUpdateEpoch: frameSample.shadowUpdateEpoch,
    shadowFrameCount:
      shadowExpectation.mode === "fresh" ? seenSettledShadowEpochs.size : seenShadowEpochs.size,
    lifeClock: frameSample.lifeClock,
  };
}

telemetryTest(
  "owner-provided OSM neighborhood stays immutable across views and illustration resources remain stable",
  async ({ page }) => {
    await installInfillPixelProbe(page);
    const { root, scene } = await waitForRenderedHome(page);
    const exposedTelemetry = await scene.evaluate(
      (el, attributes) => attributes.some((attribute) => el.hasAttribute(attribute)),
      CAMERA_TELEMETRY_ATTRIBUTES,
    );
    expect(exposedTelemetry).toBe(false);
    const canvas = root.locator("canvas");
    await expect(canvas).toHaveCount(1);
    await expect(scene).toHaveAttribute("data-world-mode", "home");
    await expect(scene).toHaveAttribute("data-world-buildings", "931");
    await expect(scene).toHaveAttribute("data-world-roads", "138");
    await expect(scene).toHaveAttribute("data-verification-status", "REAL_WORLD_NOT_VERIFIED");
    await expect(scene).toHaveAttribute("data-active-worlds", "1");
    await expect(scene).toHaveAttribute("data-illustrative-details", "true");
    await expect(scene).toHaveAttribute("data-illustrative-instances", /^[1-9]\d*$/);
    await expect(scene).toHaveAttribute("data-labels-visible", "false");
    await expect(scene).toHaveAttribute("data-surroundings-tier", /^(low|mid)$/);
    await expect(scene).toHaveAttribute("data-surroundings-trees", /^[1-9]\d*$/);
    await expect(scene).toHaveAttribute("data-surroundings-props", /^[1-9]\d*$/);
    await expect(scene).toHaveAttribute("data-massing-count", "916");
    await expect(scene).toHaveAttribute("data-massing-origin", "estimated_procedural");
    await expect(scene).toHaveAttribute("data-massing-balconies", "160");
    await expect(scene).toHaveAttribute("data-massing-shops", "25");
    await expect(scene).toHaveAttribute("data-infill-meshes", "2");
    await expect(scene).toHaveAttribute("data-infill-count", "116");
    await expect(scene).toHaveAttribute("data-infill-origin", "estimated_infill");
    await expect(scene).toHaveAttribute("data-street-style-classes", "5");
    await expect(scene).toHaveAttribute("data-street-trim-meshes", "1");
    await expect(scene).toHaveAttribute("data-raised-sidewalk-meshes", "1");
    await expect(scene).toHaveAttribute("data-shadow-frustum-half-size", /^[2-9]\d\d$/);
    await expect(scene).toHaveAttribute("data-props-visible", "true");
    const initialDrawCalls = Number(await scene.getAttribute("data-draw-calls"));
    expect(Number.isFinite(initialDrawCalls)).toBe(true);
    expect(initialDrawCalls).toBeLessThanOrEqual(200);
    const revision = await scene.getAttribute("data-world-revision");
    const resourceCounts: string[] = [];

    await page.getByRole("radio", { name: "Chiều", exact: true }).click();
    await expect(scene).toHaveAttribute("data-time-minutes", "930");
    await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
    await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", /^[1-9]\d*$/);
    for (let cycle = 0; cycle < 3; cycle++) {
      await expect(canvas).toHaveAttribute("data-sun-shadow-active", "true");
      const daylightEpoch = Number(await scene.getAttribute("data-shadow-update-epoch"));
      expect(daylightEpoch).toBeGreaterThan(0);
      await page.getByRole("radio", { name: "Mặt bằng", exact: true }).click();
      await expect(page.locator("main")).toHaveAttribute("data-view-mode", "topdown");
      await expect(scene).toHaveAttribute("data-camera-type", "OrthographicCamera");
      await expect(scene).toHaveAttribute("data-illustrative-details", "false");
      await expect(scene).toHaveAttribute("data-illustrative-instances", "0");
      await expect(scene).toHaveAttribute("data-labels-visible", "true");
      await expect(scene).toHaveAttribute("data-props-visible", "false");
      await expect(scene).toHaveAttribute("data-world-revision", revision!);
      await expect(scene).toHaveAttribute("data-active-worlds", "1");
      await expect(canvas).toHaveCount(1);
      await expect(canvas).toHaveAttribute("data-sun-shadow-active", "false");
      await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", "0");
      await expect(scene).toHaveAttribute("data-shadow-update-epoch", String(daylightEpoch));
      if (cycle === 0) {
        const changedPixels = await page.evaluate(() =>
          (window as InfillProbeWindow).changedInfillPixels("plan-shadow"),
        );
        expect(changedPixels).toBe(0);
      }

      await page.getByRole("radio", { name: "Diorama", exact: true }).click();
      await expect(page.locator("main")).toHaveAttribute("data-view-mode", "diorama");
      await expect(scene).toHaveAttribute("data-camera-type", "PerspectiveCamera");
      await expect(scene).toHaveAttribute("data-illustrative-details", "true");
      await expect(scene).toHaveAttribute("data-illustrative-instances", /^[1-9]\d*$/);
      await expect(scene).toHaveAttribute("data-props-visible", "true");
      await expect(scene).toHaveAttribute("data-world-revision", revision!);
      await expect(scene).toHaveAttribute("data-active-worlds", "1");
      await expect(canvas).toHaveCount(1);
      await expect(canvas).toHaveAttribute("data-sun-shadow-active", "true");
      await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", /^[1-9]\d*$/);
      expect(Number(await scene.getAttribute("data-shadow-update-epoch"))).toBeGreaterThan(
        daylightEpoch,
      );
      resourceCounts.push((await scene.getAttribute("data-memory-geometries")) ?? "missing");
    }

    await test.info().attach("fixed-home-resource-counts", {
      contentType: "application/json",
      body: JSON.stringify({
        syntheticOnly: false,
        source: "osm",
        worldRevision: revision,
        resourceCounts,
      }),
    });
    expect(resourceCounts.every((count) => /^\d+$/.test(count))).toBe(true);
    expect(new Set(resourceCounts).size).toBe(1);
  },
);

telemetryTest(
  "clears camera telemetry on disposal and ordinary startup on the same host",
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await waitForRenderedHome(page);
    await page.getByRole("link", { name: "Giới thiệu", exact: true }).click();
    await expect(page).toHaveURL(/\/gioi-thieu$/);
    await expect(page.getByTestId("demo-scene")).toHaveCount(0);
    await setInfillView(page, false);

    const result = await page.evaluate(async (attributes) => {
      const path = "/src/engine/demoScene.ts";
      const source = performance
        .getEntriesByType("resource")
        .find((entry) => new URL(entry.name).pathname === path);
      const { createDemoScene }: typeof import("../../src/engine/demoScene") = await import(
        source?.name ?? path
      );
      const qaWindow = window as Window & { __HOME3D_QA_TELEMETRY__?: boolean };
      const host = document.createElement("div");
      host.style.width = "128px";
      host.style.height = "128px";
      const exposed = () => attributes.filter((name) => host.hasAttribute(name));
      let contextLost = false;
      const onContextLost = () => {
        contextLost = true;
      };
      let runtime: ReturnType<typeof createDemoScene> | undefined;
      document.body.append(host);
      try {
        qaWindow.__HOME3D_QA_TELEMETRY__ = true;
        runtime = createDemoScene(host, onContextLost);
        const optedInReady = await runtime.ready;
        const populated = attributes.filter((name) => host.getAttribute(name)?.trim()).length;
        runtime.dispose();
        runtime = undefined;
        const afterDispose = exposed();

        delete qaWindow.__HOME3D_QA_TELEMETRY__;
        host.removeAttribute("data-render-frame-seq");
        for (const name of attributes) host.setAttribute(name, "stale");
        runtime = createDemoScene(host, onContextLost);
        const afterCreate = exposed();
        const ordinaryReady = await runtime.ready;
        return {
          optedInReady,
          populated,
          afterDispose,
          afterCreate,
          ordinaryReady,
          rendered: Number(host.dataset["renderFrameSeq"]) > 0,
          afterReady: exposed(),
          contextLost,
        };
      } finally {
        delete qaWindow.__HOME3D_QA_TELEMETRY__;
        runtime?.dispose();
        host.remove();
      }
    }, CAMERA_TELEMETRY_ATTRIBUTES);

    expect(result).toEqual({
      optedInReady: "interactive",
      populated: 6,
      afterDispose: [],
      afterCreate: [],
      ordinaryReady: "interactive",
      rendered: true,
      afterReady: [],
      contextLost: false,
    });
  },
);

telemetryTest(
  "detail tiers, street life toggle, and live reduced-motion stay within budget without geometry leaks",
  async ({ page }) => {
    await page.clock.install();
    const { scene } = await waitForRenderedHome(page, true);
    const baselineMidGeometries = await scene.getAttribute("data-memory-geometries");
    expect(baselineMidGeometries).toMatch(/^\d+$/);

    const densityToggle = page.getByTestId("density-tier-cycle");
    const lifeToggle = page.getByTestId("life-quick-toggle");

    await page.getByRole("radio", { name: "Chiều", exact: true }).click();
    await page.getByRole("radio", { name: "Nắng", exact: true }).click();
    await expect(scene).toHaveAttribute("data-time-minutes", "930");
    await expect(scene).toHaveAttribute("data-weather", "sunny");
    await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
    await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", /^[1-9]\d*$/);
    const changeDetailTier = async () => {
      const before = await scene.evaluate((el) => ({
        frameSeq: Number(el.getAttribute("data-render-frame-seq")?.trim() || NaN),
        shadowEpoch: Number(el.getAttribute("data-shadow-update-epoch")?.trim() || NaN),
      }));
      await densityToggle.click();
      return before;
    };
    const beforeHigh = await changeDetailTier();
    await expect(scene).toHaveAttribute("data-detail-tier", "high");
    await expect(scene).toHaveAttribute("data-surroundings-tier", "high");
    await expect(scene).toHaveAttribute("data-surroundings-trees", "229");
    await expect(scene).toHaveAttribute("data-surroundings-props", "319");
    // Software WebGL (SwiftShader < 24 FPS) legitimately triggers P9's automatic FPS tier step-down.
    await expect(scene).toHaveAttribute("data-life-tier", /^(low|mid|high)$/);
    const budgetRecords: SettledBudgetSample[] = [];
    const highCalls = Number(await scene.getAttribute("data-draw-calls"));
    expect(Number.isFinite(highCalls)).toBe(true);
    expect(highCalls).toBeGreaterThan(0);
    expect(highCalls).toBeLessThanOrEqual(200);
    budgetRecords.push(
      await waitForSettledDrawCalls(
        page,
        scene,
        "high-detail-initial",
        undefined,
        "high",
        beforeHigh,
      ),
    );

    const beforeLow = await changeDetailTier();
    await expect(scene).toHaveAttribute("data-detail-tier", "low");
    await expect(scene).toHaveAttribute("data-surroundings-tier", "low");
    await expect(scene).toHaveAttribute("data-surroundings-trees", "150");
    await expect(scene).toHaveAttribute("data-surroundings-props", "80");
    budgetRecords.push(
      await waitForSettledDrawCalls(page, scene, "low-detail", undefined, "low", beforeLow),
    );

    const beforeMid = await changeDetailTier();
    await expect(scene).toHaveAttribute("data-detail-tier", "mid");
    await expect(scene).toHaveAttribute("data-surroundings-tier", "mid");
    await expect(scene).toHaveAttribute("data-memory-geometries", baselineMidGeometries!);
    budgetRecords.push(
      await waitForSettledDrawCalls(page, scene, "mid-detail", undefined, "mid", beforeMid),
    );

    const beforeHighReturn = await changeDetailTier();
    await expect(scene).toHaveAttribute("data-detail-tier", "high");
    budgetRecords.push(
      await waitForSettledDrawCalls(
        page,
        scene,
        "high-detail-return",
        undefined,
        "high",
        beforeHighReturn,
      ),
    );
    await page.getByRole("radio", { name: "Chiều", exact: true }).click();
    await page.getByRole("radio", { name: "Nắng", exact: true }).click();
    await expect(scene).toHaveAttribute("data-time-minutes", "930");
    await expect(scene).toHaveAttribute("data-weather", "sunny");
    const dayPresetPoses: string[] = [];
    for (const [presetId, expectedPose] of PRESET_EXPECTED_POSES) {
      await page.getByTestId("scene-extras-toggle").click();
      await page.getByTestId(presetId).click();
      const sample = await waitForSettledDrawCalls(page, scene, `day:${presetId}`, expectedPose);
      budgetRecords.push(sample);
      dayPresetPoses.push(sample.poseSig);
    }
    expect(new Set(dayPresetPoses).size).toBe(PRESET_EXPECTED_POSES.length);
    await page.getByRole("radio", { name: "Tối", exact: true }).click();
    await page.getByRole("radio", { name: "Mưa", exact: true }).click();
    await expect(scene).toHaveAttribute("data-time-minutes", "1170");
    await expect(scene).toHaveAttribute("data-weather", "storm");
    const nightPresetPoses: string[] = [];
    for (const [presetId, expectedPose] of PRESET_EXPECTED_POSES) {
      await page.getByTestId("scene-extras-toggle").click();
      await page.getByTestId(presetId).click();
      const sample = await waitForSettledDrawCalls(
        page,
        scene,
        `night-storm:${presetId}`,
        expectedPose,
      );
      budgetRecords.push(sample);
      nightPresetPoses.push(sample.poseSig);
    }
    expect(new Set(nightPresetPoses).size).toBe(PRESET_EXPECTED_POSES.length);
    await page.getByRole("radio", { name: "Chiều", exact: true }).click();
    await page.getByRole("radio", { name: "Nắng", exact: true }).click();
    await expect(scene).toHaveAttribute("data-time-minutes", "930");
    await expect(scene).toHaveAttribute("data-weather", "sunny");
    budgetRecords.push(await waitForSettledDrawCalls(page, scene, "restored-afternoon-sunny"));
    await test.info().attach("fixed-home-preset-budget", {
      contentType: "application/json",
      body: JSON.stringify(
        budgetRecords,
        (key, value) => (key === "poseSig" ? undefined : value),
        2,
      ),
    });

    await lifeToggle.click();
    await expect(scene).toHaveAttribute("data-life-visible", "false");
    await expect(scene).toHaveAttribute("data-life-rendered-agents", "0");
    await lifeToggle.click();
    await expect(scene).toHaveAttribute("data-life-visible", "true");
    await expect(scene).toHaveAttribute("data-life-rendered-agents", /^[1-9]\d*$/);

    await pauseAnimationClock(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(scene).toHaveAttribute("data-reduced-motion", "true");
    const pausedClock = await scene.getAttribute("data-life-clock");
    if (!pausedClock?.trim() || !Number.isFinite(Number(pausedClock))) {
      throw new Error("Missing paused simulation clock");
    }
    await observeReducedMotion(page);
    await expect(scene).toHaveAttribute("data-life-clock", pausedClock);
    await page.clock.resume();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.getByRole("radio", { name: "Chiều", exact: true }).click();
    await expect(scene).toHaveAttribute("data-reduced-motion", "false");
  },
);

async function triggerAfternoonShadowRefresh(
  page: import("@playwright/test").Page,
  scene: import("@playwright/test").Locator,
  expectedUnchangedEpoch: number,
): Promise<void> {
  await page.getByRole("radio", { name: "Tối", exact: true }).click();
  await expect(scene).toHaveAttribute("data-time-minutes", "1170");
  await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", "0", { timeout: 30000 });
  await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
  await expect(scene).toHaveAttribute("data-shadow-update-epoch", String(expectedUnchangedEpoch));
  await page.getByRole("radio", { name: "Chiều", exact: true }).click();
  await expect(scene).toHaveAttribute("data-time-minutes", "930");
  await expect(scene).toHaveAttribute("data-weather", "sunny");
}

async function paceHighLifeFrames(page: Page) {
  // The density budget measures rendered frames. A busy GPU can skip multiple animation ticks per frame.
  await page.addInitScript(() => {
    const origNow = performance.now.bind(performance);
    const origRaf = window.requestAnimationFrame.bind(window);
    const virtualBase = origNow();
    let frameOffset = 0;
    let callsInFrame = 0;
    let lastNativeTs = -1;
    let lastRendered: string | undefined;
    const pacedNow = () => {
      callsInFrame += 1;
      const intra = Math.min(callsInFrame * 0.05, 1.0);
      return virtualBase + frameOffset + intra;
    };
    try {
      Object.defineProperty(performance, "now", { configurable: true, value: pacedNow });
    } catch {
      Performance.prototype.now = pacedNow;
    }
    window.requestAnimationFrame = (cb: FrameRequestCallback) =>
      origRaf((nativeTs) => {
        const rendered = document.querySelector<HTMLElement>('[data-testid="demo-scene"]')?.dataset[
          "renderFrameSeq"
        ];
        if (nativeTs !== lastNativeTs && (rendered === undefined || rendered !== lastRendered)) {
          lastNativeTs = nativeTs;
          lastRendered = rendered;
          frameOffset += 20;
          callsInFrame = 0;
        }
        cb(virtualBase + frameOffset);
      });
  });
}

async function checkHighLifeTransition(page: Page, presetIndex: number) {
  await paceHighLifeFrames(page);
  const { scene } = await waitForRenderedHome(page, true);
  await expect(scene).toHaveAttribute("data-reduced-motion", "false");
  await page.getByRole("radio", { name: "Chiều", exact: true }).click();
  await page.getByRole("radio", { name: "Nắng", exact: true }).click();
  await expect(scene).toHaveAttribute("data-time-minutes", "930");
  await expect(scene).toHaveAttribute("data-weather", "sunny");
  await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
  const initialTier = await scene.getAttribute("data-detail-tier");
  let beforeHighEpoch = Number((await scene.getAttribute("data-shadow-update-epoch")) ?? "0");
  const densityToggle = page.getByTestId("density-tier-cycle");
  for (let click = 0; click < 3; click += 1) {
    if ((await scene.getAttribute("data-detail-tier")) === "high") break;
    await densityToggle.click();
  }
  await expect(scene).toHaveAttribute("data-detail-tier", "high");
  await expect(scene).toHaveAttribute("data-surroundings-tier", "high");
  await expect(scene).toHaveAttribute("data-life-tier", "high");
  await expect(scene).toHaveAttribute("data-surroundings-trees", "229");
  await expect(scene).toHaveAttribute("data-surroundings-props", "319");
  await expect(scene).toHaveAttribute("data-massing-count", "916");
  await expect(scene).toHaveAttribute("data-raised-sidewalk-meshes", "1");
  if (initialTier === "high") {
    beforeHighEpoch = Number((await scene.getAttribute("data-shadow-update-epoch")) ?? "0");
    await triggerAfternoonShadowRefresh(page, scene, beforeHighEpoch);
  }

  const initialSample = await assertHighLifePresetBudget(
    page,
    scene,
    "high-initial",
    {
      mode: "fresh",
      minEpoch: beforeHighEpoch + 1,
    },
    { timeMinutes: 930, weather: "sunny" },
  );
  expect(initialSample.shadowFrameDrawCalls).toBeGreaterThan(initialSample.minDrawCalls);
  const samples: HighLifeBudgetSample[] = [initialSample];
  const previous = PRESET_EXPECTED_POSES[presetIndex - 1];
  if (previous) {
    await setInfillView(page, false, previous[1]);
    await waitForExpectedPresetPose(page, previous[1]);
  }
  await test.step("Refresh afternoon shadows after the preset settles", async () => {
    const [presetId, expectedPose] = PRESET_EXPECTED_POSES[presetIndex]!;
    const beforePresetEpoch = Number((await scene.getAttribute("data-shadow-update-epoch")) ?? "0");
    expect(beforePresetEpoch).toBe(initialSample.shadowUpdateEpoch);
    await page.getByTestId("scene-extras-toggle").click();
    await page.getByTestId(presetId).click();
    await waitForExpectedPresetPose(page, expectedPose);
    await expect(scene).toHaveAttribute("data-camera-settled", "true", { timeout: 30000 });
    const settledFramesBefore = Number((await scene.getAttribute("data-render-frame-seq")) ?? "0");
    await page.waitForFunction(
      (target) => {
        const el = document.querySelector('[data-testid="demo-scene"]');
        return Number(el?.getAttribute("data-render-frame-seq") ?? "0") >= target;
      },
      settledFramesBefore + 1,
      { timeout: 30000, polling: "raf" },
    );
    await expect(scene).toHaveAttribute("data-shadow-update-epoch", String(beforePresetEpoch));
    await triggerAfternoonShadowRefresh(page, scene, beforePresetEpoch);
    const sample = await assertHighLifePresetBudget(
      page,
      scene,
      `day:${presetId}`,
      { mode: "fresh", minEpoch: beforePresetEpoch + 1 },
      { timeMinutes: 930, weather: "sunny" },
      expectedPose,
    );
    expect(sample.shadowFrameDrawCalls).toBeGreaterThan(sample.minDrawCalls);
    samples.push(sample);
    expect(sample.shadowUpdateEpoch).toBeGreaterThan(initialSample.shadowUpdateEpoch);
  });

  await page.getByRole("radio", { name: "Tối", exact: true }).click();
  await page.getByRole("radio", { name: "Mưa", exact: true }).click();
  await expect(scene).toHaveAttribute("data-time-minutes", "1170");
  await expect(scene).toHaveAttribute("data-weather", "storm");
  await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
  await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", "0", { timeout: 30000 });
  const nightShadowEpoch = Number((await scene.getAttribute("data-shadow-update-epoch")) ?? "0");
  await test.step("Fly to the next preset with inactive night shadows", async () => {
    const nextIndex = (presetIndex + 1) % PRESET_EXPECTED_POSES.length;
    const [presetId, expectedPose] = PRESET_EXPECTED_POSES[nextIndex]!;
    await page.getByTestId("scene-extras-toggle").click();
    await page.getByTestId(presetId).click();
    const sample = await assertHighLifePresetBudget(
      page,
      scene,
      `night-storm:${presetId}`,
      { mode: "inactive", expectedEpoch: nightShadowEpoch },
      { timeMinutes: 1170, weather: "storm" },
      expectedPose,
    );
    samples.push(sample);
  });
  const finalLifeClock = samples[samples.length - 1]!.lifeClock;
  expect(finalLifeClock).toBeGreaterThan(initialSample.lifeClock);
  expect(finalLifeClock).toBeGreaterThanOrEqual(0.5);
  await test.info().attach("fixed-home-high-life-budget", {
    contentType: "application/json",
    body: JSON.stringify(samples, null, 2),
  });
}

for (const presetIndex of PRESET_EXPECTED_POSES.keys()) {
  telemetryTest(
    `high-life full scene with infill stays within day and night budgets from preset ${presetIndex + 1}`,
    async ({ page }) => {
      await checkHighLifeTransition(page, presetIndex);
    },
  );
}

// Relative diorama targets, not additional user-facing presets or georeferences.
const INFILL_VIEWS: ReadonlyArray<readonly [string, number, number]> = [
  ["NW-across", -135, -6],
  ["SW-across", -90, 130],
  ["NW-outer", -220, -132],
  ["SW-outer", -70, 210],
  ["NE-outer", 105, -205],
  ["SE-outer", 55, 250],
];

type InfillProbeWindow = typeof window & {
  changedInfillPixels: (control?: "plan-shadow") => Promise<number>;
};

async function installInfillPixelProbe(page: Page) {
  await page.addInitScript(() => {
    // Observe Three's live camera; compare the same simulation instant, outside the measured frames.
    const events = new EventTarget();
    Object.assign(window, { __THREE_DEVTOOLS__: events });
    interface LiveDraw {
      renderer: WebGLRenderer;
      scene: Scene;
      camera: Camera;
      moon: DirectionalLight | undefined;
      sun: DirectionalLight | undefined;
      lightSignature: string;
      fog: Scene["fog"];
    }
    let live: LiveDraw | undefined;
    events.addEventListener("observe", (event) => {
      const object = (event as CustomEvent<Scene>).detail;
      if (!object.isScene) return;
      object.onAfterRender = (renderer, scene, camera) => {
        if (renderer.getRenderTarget()) return;
        const lights = scene.children.filter(
          (child): child is DirectionalLight =>
            child.type === "DirectionalLight" && child.visible && child.layers.test(camera.layers),
        );
        const sun = lights.find((light) => light.target.parent === scene);
        renderer.domElement.dataset["sunShadowActive"] = String(
          !!sun && renderer.shadowMap.enabled && sun.castShadow && sun.shadow.intensity > 0,
        );
        live = {
          sun,
          renderer,
          scene,
          camera,
          moon: lights.find((light) => !light.castShadow && light.target.parent !== scene),
          lightSignature: lights.map((light) => `${light.id}:${light.intensity}`).join("|"),
          fog: scene.fog,
        };
      };
    });
    (window as InfillProbeWindow).changedInfillPixels = async (control) => {
      const path = "/src/engine/atmosphere/lightingPass.ts";
      const source = performance
        .getEntriesByType("resource")
        .find((entry) => new URL(entry.name).pathname === path);
      const { createLightingPasses }: typeof import("../../src/engine/atmosphere/lightingPass") =
        await import(source?.name ?? path);
      if (!live?.moon) throw new Error("Missing active moon in the live lighting pass");
      const { renderer, scene, camera, lightSignature, fog, sun } = live;
      const planControl = control === "plan-shadow";
      if (!sun) throw new Error("Missing active sun in the live lighting pass");
      if (planControl && (camera.type !== "OrthographicCamera" || sun.intensity <= 0)) {
        throw new Error("Expected a lit plan view");
      }
      const lighting = createLightingPasses(renderer, scene, live.moon);
      const draw = () => {
        const previous = live;
        lighting.render(scene, camera);
        if (live === previous || live?.lightSignature !== lightSignature || live?.fog !== fog) {
          throw new Error("Infill probe lighting differs from the live draw");
        }
      };
      const group = scene.getObjectByName("estimated-urban-infill");
      if (!group?.visible) throw Error("Infill not visible");
      const gl = renderer.getContext();
      const size = planControl ? Math.min(gl.drawingBufferWidth, gl.drawingBufferHeight) : 64;
      const sample = () => {
        draw();
        const pixels = new Uint8Array(size * size * 4);
        gl.readPixels(
          Math.floor((gl.drawingBufferWidth - size) / 2),
          Math.floor((gl.drawingBufferHeight - size) / 2),
          size,
          size,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          pixels,
        );
        return pixels;
      };
      const shadowIntensity = sun.shadow.intensity;
      const receivers = planControl ? scene.getObjectsByProperty("receiveShadow", true) : [];
      if (
        planControl &&
        (!sun.shadow.map || renderer.shadowMap.autoUpdate || renderer.shadowMap.needsUpdate)
      ) {
        throw new Error("Expected a cached daylight shadow map for the plan probe");
      }
      try {
        const baseline = sample();
        const unchanged = sample();
        if (unchanged.some((value, index) => value !== baseline[index])) {
          throw new Error("Infill pixel control changed between identical renders");
        }
        if (planControl) {
          sun.shadow.intensity = 1;
          const shadowed = sample();
          for (const receiver of receivers) receiver.receiveShadow = false;
          const unshadowed = sample();
          if (
            !shadowed.some(
              (value, index) => index % 4 !== 3 && value > 0 && value < unshadowed[index]!,
            )
          ) {
            throw new Error("Cached daylight shadows did not darken the plan sample");
          }
          sun.shadow.intensity = shadowIntensity;
        } else {
          group.visible = false;
        }
        const comparison = sample();
        let changed = 0;
        for (let i = 0; i < comparison.length; i += 4) {
          if (
            baseline[i] !== comparison[i] ||
            baseline[i + 1] !== comparison[i + 1] ||
            baseline[i + 2] !== comparison[i + 2]
          )
            changed++;
        }
        return changed;
      } finally {
        for (const receiver of receivers) receiver.receiveShadow = true;
        group.visible = true;
        sun.shadow.intensity = shadowIntensity;
        draw();
      }
    };
  });
}

async function setInfillView(page: Page, night: boolean, pose?: ExpectedPresetPose) {
  await page.evaluate(
    async ({ night, pose }) => {
      const path = "/src/state/appStore.ts";
      const source = performance
        .getEntriesByType("resource")
        .find((e) => new URL(e.name).pathname === path);
      const { useAppStore }: typeof import("../../src/state/appStore") = await import(
        source?.name ?? path
      );
      const store = useAppStore.getState();
      if (pose) store.flyToCamera({ ...pose, mode: "diorama", immediate: true });
      store.setRealTimeEnabled(false);
      store.setWeather(night ? "storm" : "sunny");
      store.setTimeOfDayMinutes(night ? 1170 : 930);
      store.setDetailTier("high");
      store.setTrafficTier("high");
    },
    { night, pose },
  );
}

for (const [label, x, z] of INFILL_VIEWS) {
  telemetryTest(
    `high-life infill: ${label} changes scene pixels within day and night frame budgets`,
    async ({ page }) => {
      const pose = { target: [x, 6, z] as const, distance: 58, pitch: 0.95, yaw: -0.35 };
      await paceHighLifeFrames(page);
      await installInfillPixelProbe(page);
      const { scene } = await waitForRenderedHome(page, true);
      await setInfillView(page, true, pose);
      await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", "0", { timeout: 30000 });
      await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
      const nightEpoch = Number(await scene.getAttribute("data-shadow-update-epoch"));
      const night = await assertHighLifePresetBudget(
        page,
        scene,
        `night-storm:${label}`,
        { mode: "inactive", expectedEpoch: nightEpoch },
        { timeMinutes: 1170, weather: "storm" },
        pose,
      );
      const nightPixels = await page.evaluate(() =>
        (window as InfillProbeWindow).changedInfillPixels(),
      );
      expect(nightPixels).toBeGreaterThan(0);

      await setInfillView(page, false);
      const day = await assertHighLifePresetBudget(
        page,
        scene,
        `day:${label}`,
        { mode: "fresh", minEpoch: nightEpoch + 1 },
        { timeMinutes: 930, weather: "sunny" },
        pose,
      );
      const dayPixels = await page.evaluate(() =>
        (window as InfillProbeWindow).changedInfillPixels(),
      );
      expect(dayPixels).toBeGreaterThan(0);
      await test.info().attach(`infill-${label}`, {
        contentType: "application/json",
        body: JSON.stringify({ day, dayPixels, night, nightPixels }),
      });
    },
  );
}

async function pauseAnimationClock(page: Page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(new Date(now + 1_000));
}

test("restores the perspective camera when reset while collapsed", async ({ page }) => {
  const { scene } = await waitForRenderedHome(page);
  await page.getByRole("radio", { name: "Mặt bằng", exact: true }).click();
  await expect(scene).toHaveAttribute("data-camera-type", "OrthographicCamera");
  await scene.evaluate(async (host) => {
    const path = "/src/state/appStore.ts";
    const source = performance
      .getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === path);
    const { useAppStore }: typeof import("../../src/state/appStore") = await import(
      source?.name ?? path
    );
    host.style.display = "none";
    try {
      if (host.clientWidth) throw new Error("Viewport still has width");
      useAppStore.getState().resetView();
    } finally {
      host.style.removeProperty("display");
    }
  });
  await expect(scene).toHaveAttribute("data-camera-type", "PerspectiveCamera");
});

async function observeReducedMotion(page: Page) {
  const scene = page.getByTestId("demo-scene");
  const before = Number(await scene.getAttribute("data-render-frame-seq"));
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: width - 1, height });
  await expect
    .poll(async () => Number(await scene.getAttribute("data-render-frame-seq")))
    .toBeGreaterThan(before);
  // Each software animation interval includes a 48 ms timer and the next animation frame.
  const observationMs = 2 * (48 + 16);
  await page.clock.runFor(observationMs);
  const resized = Number(await scene.getAttribute("data-render-frame-seq"));
  await page.setViewportSize({ width, height });
  await expect
    .poll(async () => Number(await scene.getAttribute("data-render-frame-seq")))
    .toBeGreaterThan(resized);
  await page.clock.runFor(observationMs);
}

test("a ride resumes without catching up on paused time and continues through reduced motion", async ({
  page,
}) => {
  await page.clock.install();
  const { scene } = await waitForRenderedHome(page);
  await pauseAnimationClock(page);
  const ride = await page.evaluateHandle(async () => {
    const moduleUrl = (path: string) =>
      performance
        .getEntriesByType("resource")
        .find((entry) => new URL(entry.name).pathname === path)?.name ?? path;
    const { useAppStore }: typeof import("../../src/state/appStore") = await import(
      moduleUrl("/src/state/appStore.ts")
    );
    const { readRealStreetView }: typeof import("../../src/engine/view/externalMapView") =
      await import(moduleUrl("/src/engine/view/externalMapView.ts"));
    useAppStore.setState({ viewMode: "ride", lifeEnabled: false, timeSpeed: 4, ridePaused: false });
    let start = readRealStreetView()!.target;
    return {
      pause: useAppStore.getState().setRidePaused,
      walk() {
        useAppStore.getState().setViewMode("walk");
        start = readRealStreetView()!.target;
      },
      travel() {
        const current = readRealStreetView()!.target;
        return Math.hypot(current.x - start.x, current.z - start.z);
      },
    };
  });
  try {
    await page.clock.runFor(320);
    const stop = await ride.evaluate((trip) => trip.travel());
    expect(stop).toBeGreaterThan(0);
    await ride.evaluate((trip) => trip.pause(true));
    await page.clock.runFor(500);
    expect(await ride.evaluate((trip) => trip.travel())).toBe(stop);
    await ride.evaluate((trip) => trip.pause(false));
    await page.clock.runFor(128);
    const resumed = await ride.evaluate((trip) => trip.travel());
    expect(resumed).toBeGreaterThan(stop);
    expect.soft(resumed - stop).toBeLessThanOrEqual(4 * 4 * 0.128 + 1e-6);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(scene).toHaveAttribute("data-reduced-motion", "true");
    const clock = await scene.getAttribute("data-life-clock");
    await page.clock.runFor(320);
    expect(await ride.evaluate((trip) => trip.travel())).toBeGreaterThan(resumed);
    expect(await scene.getAttribute("data-life-clock")).toBe(clock);
    await ride.evaluate((trip) => trip.walk());
    await page.clock.runFor(128);
    await page.mouse.move(450, 300);
    await page.mouse.down();
    await page.mouse.move(480, 300);
    await page.mouse.up();
    await page.clock.runFor(500);
    await page.keyboard.down("w");
    await page.clock.runFor(128);
    await page.keyboard.up("w");
    const firstWalk = await ride.evaluate((trip) => trip.travel());
    expect(firstWalk).toBeGreaterThan(0);
    expect(firstWalk).toBeLessThanOrEqual(3.2 * 0.128 + 1e-6);
  } finally {
    await ride.dispose();
    await page.clock.resume();
  }
});

test("cold start under prefers-reduced-motion keeps street presence stationary", async ({
  page,
}) => {
  await page.clock.install();
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { scene } = await waitForRenderedHome(page);
  await pauseAnimationClock(page);
  await expect(scene).toHaveAttribute("data-reduced-motion", "true");
  await expect(scene).toHaveAttribute("data-life-agents", /^[1-9]\d*$/);
  await expect(scene).toHaveAttribute("data-life-rendered-agents", /^[1-9]\d*$/);
  await expect(scene).toHaveAttribute("data-life-clock", "0");
  await observeReducedMotion(page);
  await expect(scene).toHaveAttribute("data-life-clock", "0");
  await page.clock.resume();
});

telemetryTest(
  "keeps settled storm fog when flying between perspective presets",
  async ({ page }) => {
    await page.addInitScript(() => {
      const events = new EventTarget();
      Object.assign(window, { __THREE_DEVTOOLS__: events });
      events.addEventListener("observe", (event) => {
        const candidate = (event as CustomEvent<Scene>).detail;
        if (!candidate?.isScene) return;
        const densities: number[] = [];
        candidate.onAfterRender = (renderer, scene) => {
          if (renderer.getRenderTarget()) return;
          const canvas = renderer.domElement;
          const fog = scene.fog;
          const value = fog && "density" in fog ? fog.density : 0;
          canvas.dataset["fogDensity"] = String(value);
          const { opaque, transparent } = renderer.renderLists.get(scene, 0);
          canvas.dataset["districtInClouds"] = String(
            opaque.some(({ object }) => object.name === "district-cutaway") &&
              transparent.some(({ object }) => object.name === "district-cloud-bank"),
          );
          const host = canvas.closest('[data-testid="demo-scene"]');
          if (host?.getAttribute("data-camera-settled") === "false") {
            densities.push(value);
            canvas.dataset["flightFrames"] = String(densities.length);
            canvas.dataset["flightFogStable"] = String(densities.every((n) => n === densities[0]));
            canvas.dataset["flightFogDensity"] = String(densities[0]);
          }
        };
      });
    });
    const { scene } = await waitForRenderedHome(page, true);
    await page.getByRole("radio", { name: "Mưa", exact: true }).click();
    await expect(scene).toHaveAttribute("data-weather", "storm");
    await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
    const canvas = scene.locator("canvas").first();
    const density = await canvas.getAttribute("data-fog-density");
    expect(Number(density)).toBeGreaterThan(0);
    const fly = async ([presetId, pose]: (typeof PRESET_EXPECTED_POSES)[number]) => {
      await page.getByTestId("scene-extras-toggle").click();
      await page.getByTestId(presetId).click();
      await waitForExpectedPresetPose(page, pose);
      await expect(scene).toHaveAttribute("data-camera-settled", "true", { timeout: 30000 });
    };
    for (const preset of PRESET_EXPECTED_POSES.slice(0, 2)) {
      const previousFrames = Number(await canvas.getAttribute("data-flight-frames"));
      await fly(preset);
      await expect(canvas).toHaveAttribute("data-fog-density", density!);
      expect(Number(await canvas.getAttribute("data-flight-frames"))).toBeGreaterThan(
        previousFrames,
      );
      await expect(canvas).toHaveAttribute("data-flight-fog-stable", "true");
      await expect(canvas).toHaveAttribute("data-flight-fog-density", density!);
    }
    await fly(PRESET_EXPECTED_POSES.find(([id]) => id === "camera-preset-overview")!);
    await expect(canvas).toHaveAttribute("data-district-in-clouds", "true");
    const overviewDensity = Number(await canvas.getAttribute("data-fog-density"));
    expect(overviewDensity).toBeGreaterThan(0);
    expect(overviewDensity).toBeLessThan(Number(density));
    await fly(PRESET_EXPECTED_POSES[0]!);
    await expect(canvas).toHaveAttribute("data-fog-density", density!);
  },
);

test("a busy GPU keeps the pending frame until a later animation tick", async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.WebGL2RenderingContext) return;
    const prototype = WebGL2RenderingContext.prototype;
    const submit = prototype.fenceSync;
    const poll = prototype.clientWaitSync;
    const submitted = new WeakSet<WebGLSync>();
    let watched: WebGLSync | null = null;
    let watchedCanvas: HTMLCanvasElement | null = null;
    let forcedTimeouts = 2;
    let completed = false;
    let currentTick: number | null = null;
    let lastPollTick: number | null = null;
    let invalidSequence = false;
    const lastDrawTick = new WeakMap<WebGL2RenderingContext, number>();
    const requestFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) =>
      requestFrame((timestamp) => {
        currentTick = timestamp;
        try {
          callback(timestamp);
        } finally {
          currentTick = null;
        }
      });

    for (const method of [
      "drawArrays",
      "drawElements",
      "drawArraysInstanced",
      "drawElementsInstanced",
      "drawRangeElements",
    ] as const) {
      const draw: (...args: number[]) => void = prototype[method];
      prototype[method] = function (this: WebGL2RenderingContext, ...args: number[]) {
        draw.apply(this, args);
        if (currentTick !== null) lastDrawTick.set(this, currentTick);
        if (this.canvas === watchedCanvas && (!completed || currentTick !== lastPollTick)) {
          invalidSequence = true;
        }
      };
    }

    prototype.fenceSync = function (condition, flags) {
      const result = submit.call(this, condition, flags);
      if (this.canvas === watchedCanvas) {
        const resumed =
          !invalidSequence &&
          completed &&
          result !== null &&
          currentTick !== null &&
          currentTick === lastPollTick &&
          lastDrawTick.get(this) === currentTick;
        document.documentElement.dataset["frameQueue"] = resumed ? "resumed" : "premature";
        watchedCanvas = null;
      } else if (
        !watched &&
        result &&
        this.canvas instanceof HTMLCanvasElement &&
        this.canvas.closest("#scene-root") !== null &&
        this.canvas.isConnected
      ) {
        submitted.add(result);
      }
      return result;
    };
    prototype.clientWaitSync = function (sync, flags, timeout) {
      // Startup can discard an unpolled fence while switching to the live scene.
      if (
        !watched &&
        document.documentElement.dataset["frameQueue"] === "armed" &&
        submitted.has(sync) &&
        this.canvas instanceof HTMLCanvasElement &&
        this.canvas.isConnected
      ) {
        watched = sync;
        watchedCanvas = this.canvas;
      }
      if (sync === watched && this.canvas === watchedCanvas) {
        if (
          completed ||
          currentTick === null ||
          (lastPollTick !== null && currentTick <= lastPollTick) ||
          lastDrawTick.get(this) === currentTick
        ) {
          invalidSequence = true;
        }
        lastPollTick = currentTick;
        if (forcedTimeouts > 0) {
          forcedTimeouts--;
          return this.TIMEOUT_EXPIRED;
        }
        const result = poll.call(this, sync, flags, timeout);
        completed = result === this.ALREADY_SIGNALED || result === this.CONDITION_SATISFIED;
        return result;
      }
      return poll.call(this, sync, flags, timeout);
    };
  });

  const { scene } = await waitForRenderedHome(page);
  await expect(scene).toHaveAttribute("data-atmosphere-settled", "true");
  await expect(scene).toHaveAttribute("data-life-visible", "true");
  await page.evaluate(() => {
    document.documentElement.dataset["frameQueue"] = "armed";
  });
  await expect(page.locator("html")).toHaveAttribute("data-frame-queue", "resumed");
});
