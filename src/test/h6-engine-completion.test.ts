import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { pickFeature, isTap } from "@/engine/interaction/featurePicking";
import { createFrameMetrics } from "@/engine/quality/frameMetrics";
import { assessBuildingWallConfidence } from "@/engine/confidence/wallConfidence";

describe("H6 engine completion contracts", () => {
  it("picks mapped feature and ignores hidden layer; drag is not a tap", () => {
    const root = new THREE.Group();
    const layer = new THREE.Group();
    layer.name = "layer:buildings";
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.userData = { featureId: "b-1", featureType: "building", confidence: "known" };
    layer.add(mesh);
    root.add(layer);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const raycaster = new THREE.Raycaster();
    expect(pickFeature(raycaster, new THREE.Vector2(0, 0), camera, root)).toMatchObject({
      featureId: "b-1",
    });
    expect(
      pickFeature(raycaster, new THREE.Vector2(0, 0), camera, root, new Set(["buildings"])),
    ).toBeNull();
    expect(isTap(new THREE.Vector2(0, 0), new THREE.Vector2(7, 0))).toBe(false);
  });

  it("keeps confidence sourced from assessWallHeight and separates metric phases", () => {
    const building = {
      localId: "b-1",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
      wallHeight: 8,
      attributes: { wallHeight: { source: "survey", quality: "verified" } },
    } as never;
    expect(assessBuildingWallConfidence(building, false)[0]).toMatchObject({
      status: "known",
      renderedHeight: 8,
    });
    const metrics = createFrameMetrics(8);
    metrics.record(0, "active");
    metrics.record(10, "active");
    metrics.record(0, "idle");
    metrics.record(30, "idle");
    expect(metrics.snapshot().p50Ms).toBe(10);
    expect(metrics.phaseSnapshot("idle").longestMs).toBe(30);
    expect(metrics.phaseSnapshot("hidden").renderedFrames).toBe(0);
  });

  it("does not fold idle gaps into active samples and keeps slow active frames", () => {
    const metrics = createFrameMetrics(8);
    metrics.record(0, "active");
    metrics.record(16, "active");
    metrics.record(1_000, "idle");
    metrics.record(1_030, "idle");
    metrics.record(2_000, "active");
    metrics.record(2_090, "active");

    expect(metrics.snapshot()).toMatchObject({
      renderedFrames: 4,
      p50Ms: 16,
      p95Ms: 90,
      longestMs: 90,
    });
    expect(metrics.phaseSnapshot("idle")).toMatchObject({
      renderedFrames: 2,
      p50Ms: 30,
      longestMs: 30,
    });
  });
});
