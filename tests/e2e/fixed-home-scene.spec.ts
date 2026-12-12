import { expect, test, type Page } from "@playwright/test";
import type { Camera, Scene, WebGLRenderer } from "three";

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
  ["camera-preset-overview", { target: [-6, 0.8, 8], yaw: -0.52, pitch: 0.68, distance: 115 }],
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
  poseSig: string;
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
      if (parts.length !== 15) throw Error(`Malformed frame log token: ${token}`);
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
        throw Error(`Malformed frame log token: ${token}`);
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
        throw Error(`Malformed frame log token: ${token}`);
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

async function waitForSettledDrawCalls(
  page: import("@playwright/test").Page,
  scene: import("@playwright/test").Locator,
  label: string,
  expectedPose?: ExpectedPresetPose,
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
        frameLogRaw: el.getAttribute("data-frame-log"),
        detailTier: el.getAttribute("data-detail-tier") ?? "mid",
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
  const windowEntries = assertContiguousFrameWindow(
    parseFrameLog(windowSnapshot.frameLogRaw),
    startSeq,
    windowSnapshot.renderFrameSeq,
    windowFrames,
  );
  let maxDrawCalls = 0;
  const maxDrawCallsByTier: Partial<Record<"low" | "mid" | "high", number>> = {};
  for (const entry of windowEntries) {
    expect(entry.cameraSettled).toBe(true);
    expect(entry.atmosphereSettled).toBe(true);
    if (expectedPose) {
      expect(poseMatchesExpected(entry, expectedPose)).toBe(true);
    }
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
  const startState = await scene.evaluate((el) => ({
    startSeq: Number(el.getAttribute("data-render-frame-seq") ?? "0"),
    firstLifeClock: Number(el.getAttribute("data-life-clock") ?? "0"),
  }));
  const windowHandle = await page.waitForFunction(
    ({ targetSeq, firstLifeClock }) => {
      const el = document.querySelector('[data-testid="demo-scene"]');
      if (!el) return null;
      const seq = Number(el.getAttribute("data-render-frame-seq") ?? "0");
      const lifeClock = Number(el.getAttribute("data-life-clock") ?? "0");
      if (seq < targetSeq || !(lifeClock > firstLifeClock)) return null;
      return {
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
          el.getAttribute("data-shadow-frame-peak-draw-calls") ?? "0",
        ),
        triangles: Number(el.getAttribute("data-triangles") ?? "0"),
        shadowFrameTriangles: Number(el.getAttribute("data-shadow-frame-triangles") ?? "0"),
        shadowFramePeakTriangles: Number(
          el.getAttribute("data-shadow-frame-peak-triangles") ?? "0",
        ),
        shadowUpdateEpoch: Number(el.getAttribute("data-shadow-update-epoch") ?? "0"),
        shadowFrameLogRaw: el.getAttribute("data-shadow-frame-log"),
        lifeAgents: Number(el.getAttribute("data-life-agents") ?? "0"),
        lifeRenderedAgents: Number(el.getAttribute("data-life-rendered-agents") ?? "0"),
        lifeClock,
        poseSig: `${el.getAttribute("data-camera-target")}|${el.getAttribute("data-camera-distance")}|${el.getAttribute("data-camera-yaw")}|${el.getAttribute("data-camera-pitch")}`,
      };
    },
    { targetSeq: startState.startSeq + sampleEpochs, firstLifeClock: startState.firstLifeClock },
    { timeout: 30000, polling: "raf" },
  );
  let frameSample;
  try {
    frameSample = await windowHandle.jsonValue();
  } finally {
    await windowHandle.dispose();
  }
  if (!frameSample) throw Error("No high-life render window");
  const frameWindow = assertContiguousFrameWindow(
    parseFrameLog(frameSample.frameLogRaw),
    startState.startSeq,
    frameSample.renderFrameSeq,
    sampleEpochs,
  );
  expect(frameSample.cameraSettled).toBe("true");
  expect(frameSample.atmosphereSettled).toBe("true");
  expect(frameSample.reducedMotion).toBe("false");
  expect(frameSample.timeMinutes).toBe(expectedAtmosphere.timeMinutes);
  expect(frameSample.weather).toBe(expectedAtmosphere.weather);
  expect(frameSample.detailTier).toBe("high");
  expect(frameSample.lifeTier).toBe("high");
  expect(frameSample.lifeVisible).toBe("true");
  expect(frameSample.infillMeshes).toBe(2);
  expect(frameSample.infillCount).toBe(148);
  expect(frameSample.infillOrigin).toBe("estimated_infill");
  expect(frameSample.lifeAgents).toBeGreaterThanOrEqual(400);
  expect(frameSample.lifeRenderedAgents).toBeGreaterThanOrEqual(400);
  expect(frameSample.drawCalls).toBeGreaterThan(0);
  expect(frameSample.drawCalls).toBeLessThanOrEqual(200);
  expect(frameSample.triangles).toBeGreaterThan(0);
  expect(frameSample.triangles).toBeLessThanOrEqual(800_000);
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

  let maxShadowFrameDrawCalls = 0;
  let maxSettledShadowFrameDrawCalls = 0;
  let maxShadowFrameTriangles = 0;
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
    expect(
      logEntries.filter((entry) => entry.epoch > shadowExpectation.expectedEpoch),
    ).toHaveLength(0);
  }
  expect(frameSample.lifeClock).toBeGreaterThan(startState.firstLifeClock);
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
    poseSig: frameSample.poseSig,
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

test("owner-provided OSM neighborhood stays immutable across views and illustration resources remain stable", async ({
  page,
}) => {
  const { root, scene } = await waitForRenderedHome(page);
  const canvas = root.locator("canvas");
  await expect(canvas).toHaveCount(1);
  await expect(scene).toHaveAttribute("data-world-mode", "home");
  await expect(scene).toHaveAttribute("data-world-buildings", "742");
  await expect(scene).toHaveAttribute("data-world-roads", "138");
  await expect(scene).toHaveAttribute("data-verification-status", "REAL_WORLD_NOT_VERIFIED");
  await expect(scene).toHaveAttribute("data-active-worlds", "1");
  await expect(scene).toHaveAttribute("data-illustrative-details", "true");
  await expect(scene).toHaveAttribute("data-illustrative-instances", /^[1-9]\d*$/);
  await expect(scene).toHaveAttribute("data-labels-visible", "false");
  await expect(scene).toHaveAttribute("data-surroundings-tier", /^(low|mid)$/);
  await expect(scene).toHaveAttribute("data-surroundings-trees", /^[1-9]\d*$/);
  await expect(scene).toHaveAttribute("data-surroundings-props", /^[1-9]\d*$/);
  await expect(scene).toHaveAttribute("data-massing-count", "727");
  await expect(scene).toHaveAttribute("data-massing-origin", "estimated_procedural");
  await expect(scene).toHaveAttribute("data-massing-balconies", "171");
  await expect(scene).toHaveAttribute("data-massing-shops", "20");
  await expect(scene).toHaveAttribute("data-infill-meshes", "2");
  await expect(scene).toHaveAttribute("data-infill-count", "148");
  await expect(scene).toHaveAttribute("data-infill-origin", "estimated_infill");
  await expect(scene).toHaveAttribute("data-street-style-classes", "5");
  await expect(scene).toHaveAttribute("data-street-trim-meshes", "1");
  await expect(scene).toHaveAttribute("data-raised-sidewalk-meshes", "1");
  expect(await scene.getAttribute("data-frame-log")).toBeNull();
  expect(await scene.getAttribute("data-camera-target")).toBeNull();
  expect(await scene.getAttribute("data-shadow-frame-log")).toBeNull();
  await expect(scene).toHaveAttribute("data-shadow-frustum-half-size", /^[2-9]\d\d$/);
  await expect(scene).toHaveAttribute("data-props-visible", "true");
  const initialDrawCalls = Number(await scene.getAttribute("data-draw-calls"));
  expect(Number.isFinite(initialDrawCalls)).toBe(true);
  expect(initialDrawCalls).toBeLessThanOrEqual(200);
  const revision = await scene.getAttribute("data-world-revision");
  const resourceCounts: string[] = [];

  for (let cycle = 0; cycle < 3; cycle++) {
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

    await page.getByRole("radio", { name: "Diorama", exact: true }).click();
    await expect(page.locator("main")).toHaveAttribute("data-view-mode", "diorama");
    await expect(scene).toHaveAttribute("data-camera-type", "PerspectiveCamera");
    await expect(scene).toHaveAttribute("data-illustrative-details", "true");
    await expect(scene).toHaveAttribute("data-illustrative-instances", /^[1-9]\d*$/);
    await expect(scene).toHaveAttribute("data-props-visible", "true");
    await expect(scene).toHaveAttribute("data-world-revision", revision!);
    await expect(scene).toHaveAttribute("data-active-worlds", "1");
    await expect(canvas).toHaveCount(1);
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
});

test("detail tiers, street life toggle, and live reduced-motion stay within budget without geometry leaks", async ({
  page,
}) => {
  const { scene } = await waitForRenderedHome(page, true);
  const baselineMidGeometries = await scene.getAttribute("data-memory-geometries");
  expect(baselineMidGeometries).toMatch(/^\d+$/);

  const densityToggle = page.getByTestId("density-tier-cycle");
  const lifeToggle = page.getByTestId("life-quick-toggle");

  await densityToggle.click();
  await expect(scene).toHaveAttribute("data-detail-tier", "high");
  await expect(scene).toHaveAttribute("data-surroundings-tier", "high");
  await expect(scene).toHaveAttribute("data-surroundings-trees", "240");
  await expect(scene).toHaveAttribute("data-surroundings-props", "333");
  // Software WebGL (SwiftShader < 24 FPS) legitimately triggers P9's automatic FPS tier step-down.
  await expect(scene).toHaveAttribute("data-life-tier", /^(low|mid|high)$/);
  const budgetRecords: SettledBudgetSample[] = [];
  budgetRecords.push(await waitForSettledDrawCalls(page, scene, "high-detail-initial"));

  await densityToggle.click();
  await expect(scene).toHaveAttribute("data-detail-tier", "low");
  await expect(scene).toHaveAttribute("data-surroundings-tier", "low");
  await expect(scene).toHaveAttribute("data-surroundings-trees", "150");
  await expect(scene).toHaveAttribute("data-surroundings-props", "80");

  await densityToggle.click();
  await expect(scene).toHaveAttribute("data-detail-tier", "mid");
  await expect(scene).toHaveAttribute("data-surroundings-tier", "mid");
  await expect(scene).toHaveAttribute("data-memory-geometries", baselineMidGeometries!);

  await densityToggle.click();
  await expect(scene).toHaveAttribute("data-detail-tier", "high");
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
    body: JSON.stringify(budgetRecords, null, 2),
  });

  await lifeToggle.click();
  await expect(scene).toHaveAttribute("data-life-visible", "false");
  await expect(scene).toHaveAttribute("data-life-rendered-agents", "0");
  await lifeToggle.click();
  await expect(scene).toHaveAttribute("data-life-visible", "true");
  await expect(scene).toHaveAttribute("data-life-rendered-agents", /^[1-9]\d*$/);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(scene).toHaveAttribute("data-reduced-motion", "true");
  const pausedClock = await scene.getAttribute("data-life-clock");
  await page.waitForTimeout(350);
  await expect(scene).toHaveAttribute("data-life-clock", pausedClock!);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.getByRole("radio", { name: "Chiều", exact: true }).click();
  await expect(scene).toHaveAttribute("data-reduced-motion", "false");
});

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
  // Pace rAF + performance.now at 50 Hz (once per native vsync) so animated frames run under software WebGL2 without FPS tier downshift.
  await page.addInitScript(() => {
    const origNow = performance.now.bind(performance);
    const origRaf = window.requestAnimationFrame.bind(window);
    const virtualBase = origNow();
    let frameOffset = 0;
    let callsInFrame = 0;
    let lastNativeTs = -1;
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
        if (nativeTs !== lastNativeTs) {
          lastNativeTs = nativeTs;
          frameOffset += 20;
          callsInFrame = 0;
        }
        cb(virtualBase + frameOffset);
      });
  });
}

test("high-life full scene with infill stays within renderer draw-call budget across presets and weather", async ({
  page,
}) => {
  test.setTimeout(360_000);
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
  await expect(scene).toHaveAttribute("data-surroundings-trees", "240");
  await expect(scene).toHaveAttribute("data-surroundings-props", "333");
  await expect(scene).toHaveAttribute("data-massing-count", "727");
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
  const dayPoses: string[] = [];
  const dayShadowEpochs: number[] = [initialSample.shadowUpdateEpoch];
  for (let presetIndex = 0; presetIndex < PRESET_EXPECTED_POSES.length; presetIndex += 1) {
    const [presetId, expectedPose] = PRESET_EXPECTED_POSES[presetIndex]!;
    const beforePresetEpoch = Number((await scene.getAttribute("data-shadow-update-epoch")) ?? "0");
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
    dayPoses.push(sample.poseSig);
    dayShadowEpochs.push(sample.shadowUpdateEpoch);
  }
  expect(new Set(dayPoses).size).toBe(PRESET_EXPECTED_POSES.length);
  for (let i = 1; i < dayShadowEpochs.length; i += 1) {
    expect(dayShadowEpochs[i]!).toBeGreaterThan(dayShadowEpochs[i - 1]!);
  }

  await page.getByRole("radio", { name: "Tối", exact: true }).click();
  await page.getByRole("radio", { name: "Mưa", exact: true }).click();
  await expect(scene).toHaveAttribute("data-time-minutes", "1170");
  await expect(scene).toHaveAttribute("data-weather", "storm");
  await expect(scene).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
  await expect(scene).toHaveAttribute("data-shadow-frame-draw-calls", "0", { timeout: 30000 });
  const nightShadowEpoch = Number((await scene.getAttribute("data-shadow-update-epoch")) ?? "0");
  const nightPoses: string[] = [];
  for (const [presetId, expectedPose] of PRESET_EXPECTED_POSES) {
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
    nightPoses.push(sample.poseSig);
  }
  expect(new Set(nightPoses).size).toBe(PRESET_EXPECTED_POSES.length);
  const finalLifeClock = samples[samples.length - 1]!.lifeClock;
  expect(finalLifeClock).toBeGreaterThan(initialSample.lifeClock);
  expect(finalLifeClock).toBeGreaterThanOrEqual(0.5);
  await test.info().attach("fixed-home-high-life-budget", {
    contentType: "application/json",
    body: JSON.stringify(samples, null, 2),
  });
});

// Relative diorama targets, not additional user-facing presets or georeferences.
const INFILL_VIEWS: ReadonlyArray<readonly [string, number, number]> = [
  ["NW-across", -155, -20],
  ["SW-across", -90, 130],
  ["NW-outer", -220, -95],
  ["SW-outer", -70, 210],
  ["NE-outer", 105, -205],
  ["SE-outer", 55, 250],
];

type InfillProbeWindow = typeof window & { changedInfillPixels: () => number };

async function installInfillPixelProbe(page: Page) {
  await page.addInitScript(() => {
    // Observe Three's live camera; compare the same simulation instant, outside the measured frames.
    const events = new EventTarget();
    Object.assign(window, { __THREE_DEVTOOLS__: events });
    let live: { renderer: WebGLRenderer; scene: Scene; camera: Camera } | undefined;
    events.addEventListener("observe", (event) => {
      const object = (event as CustomEvent<Scene>).detail;
      if (!object.isScene) return;
      object.onAfterRender = (renderer, scene, camera) => {
        if (!renderer.getRenderTarget()) live = { renderer, scene, camera };
      };
    });
    (window as InfillProbeWindow).changedInfillPixels = () => {
      if (!live) throw Error("No live render");
      const { renderer, scene, camera } = live;
      const group = scene.getObjectByName("estimated-urban-infill");
      if (!group?.visible) throw Error("Infill not visible");
      const gl = renderer.getContext();
      const size = 64;
      const sample = () => {
        renderer.render(scene, camera);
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
      const withInfill = sample();
      const unchanged = sample();
      if (unchanged.some((value, index) => value !== withInfill[index])) {
        throw new Error("Infill pixel control changed between identical renders");
      }
      try {
        group.visible = false;
        const withoutInfill = sample();
        let changed = 0;
        for (let i = 0; i < withoutInfill.length; i += 4) {
          if (
            withInfill[i] !== withoutInfill[i] ||
            withInfill[i + 1] !== withoutInfill[i + 1] ||
            withInfill[i + 2] !== withoutInfill[i + 2]
          )
            changed++;
        }
        return changed;
      } finally {
        group.visible = true;
        renderer.render(scene, camera);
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
    },
    { night, pose },
  );
}

for (const [label, x, z] of INFILL_VIEWS) {
  test(`high-life infill: ${label} changes scene pixels within day and night frame budgets`, async ({
    page,
  }) => {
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
  });
}

test("cold start under prefers-reduced-motion keeps street presence stationary", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { scene } = await waitForRenderedHome(page);
  await expect(scene).toHaveAttribute("data-reduced-motion", "true");
  await expect(scene).toHaveAttribute("data-life-agents", /^[1-9]\d*$/);
  await expect(scene).toHaveAttribute("data-life-rendered-agents", /^[1-9]\d*$/);
  await expect(scene).toHaveAttribute("data-life-clock", "0");
  await page.waitForTimeout(350);
  await expect(scene).toHaveAttribute("data-life-clock", "0");
});
