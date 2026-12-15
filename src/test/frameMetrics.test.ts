import { describe, expect, it } from "vitest";
import { isQaTelemetryHistoryEnabled } from "@/engine/demoScene";
import { createFrameMetrics } from "@/engine/quality/frameMetrics";

describe("frame metrics", () => {
  it("reports render-only p50, p95 and longest frame duration from bounded samples", () => {
    const metrics = createFrameMetrics(8);
    [0, 10, 20, 40, 50, 60].forEach((timestamp) => metrics.record(timestamp));
    expect(metrics.snapshot()).toEqual({
      renderedFrames: 6,
      sampleCount: 5,
      p50Ms: 10,
      p95Ms: 20,
      longestMs: 20,
    });
    expect(metrics.renderedFrames()).toBe(6);
    expect(metrics.renderedFrames("idle")).toBe(0);
    metrics.record(70, "idle");
    expect(metrics.renderedFrames("idle")).toBe(1);
    expect(metrics.renderedFrames("hidden")).toBe(0);
  });
  it("discards stale frames beyond its fixed sample capacity", () => {
    const metrics = createFrameMetrics(3);
    [0, 10, 20, 30, 70].forEach((timestamp) => metrics.record(timestamp));
    expect(metrics.snapshot()).toEqual({
      renderedFrames: 5,
      sampleCount: 3,
      p50Ms: 10,
      p95Ms: 40,
      longestMs: 40,
    });
  });

  it("gates QA telemetry history behind explicit flag or query opt-in", () => {
    expect(isQaTelemetryHistoryEnabled(undefined)).toBe(false);
    expect(isQaTelemetryHistoryEnabled({ location: { search: "" } })).toBe(false);
    expect(isQaTelemetryHistoryEnabled({ location: { search: "?local-preview=1" } })).toBe(false);
    expect(isQaTelemetryHistoryEnabled({ location: { search: "?qa-telemetry=0" } })).toBe(false);
    expect(isQaTelemetryHistoryEnabled({ location: { search: "?qa-telemetry=1" } })).toBe(true);
    expect(
      isQaTelemetryHistoryEnabled({ location: { search: "" }, __HOME3D_QA_TELEMETRY__: true }),
    ).toBe(true);
  });
});
