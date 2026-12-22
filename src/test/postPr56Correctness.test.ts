import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { createAtmosphereLayer } from "@/engine/atmosphere";
import {
  applyDetailTierPixelRatio,
  buildSelectedFeatureInfo,
  createUrbanGroundMesh,
  DETAIL_TIER_MAX_DPR,
  patchShadowEarlyOutChunk,
  resolveRendererPixelRatio,
  restoreViewportAfterPostcardCapture,
  SHADOW_EARLY_OUT_ANCHOR,
  SHADOW_EARLY_OUT_SNIPPET,
} from "@/engine/demoScene";
import { pickFeature } from "@/engine/interaction/featurePicking";
import { buildCollisionBvh, resolveMovement } from "@/engine/life/collision";
import { buildPovRoute, createPovController } from "@/engine/life/pov";
import { buildWorldMeshes } from "@/engine/world/buildWorldMeshes";
import { offsetPolyline, planProceduralStreetTrim } from "@/engine/world/streetStyling";
import { resolveSceneDetailTier } from "@/state/appStore";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import { planMassingFacades } from "@/world/enrichment/planMassingFacades";
import { planFocalLandmarks } from "@/world/enrichment/focalLandmarks";
import { planUrbanInfill } from "@/world/enrichment/planUrbanInfill";
import { pointInPolygon, polygonsOf, ringWithoutClosure, signedRingArea } from "@/world/geometry";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import type { Building, WorldData } from "@/world/schema";
import { SYNTHETIC_NEIGHBORHOOD } from "@/world/fixtures/syntheticNeighborhood";

function makeMaterialFactory() {
  const materials = new Map<string, THREE.MeshStandardMaterial>();
  const factory = (color: string, roughness = 0.82, metalness = 0) => {
    const key = `${color}:${roughness}:${metalness}`;
    let material = materials.get(key);
    if (!material) {
      material = new THREE.MeshStandardMaterial({ color, roughness, metalness });
      materials.set(key, material);
    }
    return material;
  };
  return {
    factory,
    dispose: () => {
      materials.forEach((material) => material.dispose());
    },
  };
}

function countMeshes(root: THREE.Object3D): number {
  let count = 0;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) count += 1;
  });
  return count;
}

describe("post-PR #56 correctness, picking, DPR, and shader anchors", () => {
  it("excludes coveredByMassing proxies when massing is active and preserves estimated inspector provenance 2.5 cm from edges", () => {
    const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
    const infillPlan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, {
      massingPlan,
      facadePlan,
    });
    const mats = makeMaterialFactory();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      mats.factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );

    try {
      const buildingById = new Map(HOME_NEIGHBORHOOD.buildings.map((b) => [b.localId, b]));
      const probeItems = massingPlan.items.slice(0, 50);
      const fronts = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!.streetMassing;
      expect(probeItems).toHaveLength(50);

      let coveredBaseHits = 0;
      let angledEstimatedHits = 0;
      const raycaster = new THREE.Raycaster();
      const centerNdc = new THREE.Vector2(0, 0);
      const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 250);

      for (const item of probeItems) {
        const building = buildingById.get(item.sourceBuildingId);
        expect(building).toBeDefined();
        const poly = polygonsOf(building!.geometry)[0];
        if (!poly) continue;
        const ring = ringWithoutClosure(poly.coordinates[0] ?? []);
        let bestLenSq = -1;
        let bestA: readonly [number, number] = [0, 0];
        let bestB: readonly [number, number] = [0, 0];
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i]!;
          const b = ring[(i + 1) % ring.length]!;
          const lenSq = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
          if (lenSq > bestLenSq) {
            bestLenSq = lenSq;
            bestA = a;
            bestB = b;
          }
        }
        const len = Math.sqrt(bestLenSq);
        const ex = (bestB[0] - bestA[0]) / len;
        const ez = (bestB[1] - bestA[1]) / len;
        const sign = signedRingArea(ring) >= 0 ? 1 : -1;
        // Inward normal pointing into the polygon interior from the longest canonical edge.
        let inX = -ez * sign;
        let inZ = ex * sign;
        const midX = (bestA[0] + bestB[0]) * 0.5;
        const midZ = (bestA[1] + bestB[1]) * 0.5;
        if (!pointInPolygon([midX + inX * 0.025, midZ + inZ * 0.025], poly)) {
          inX = -inX;
          inZ = -inZ;
        }
        const edgeProbeX = midX + inX * 0.025;
        const edgeProbeZ = midZ + inZ * 0.025;

        // 1. Vertical probe 2.5 cm inside canonical outer edge must never hit the hidden coveredByMassing base slab.
        camera.position.set(edgeProbeX, item.wallHeight + 25, edgeProbeZ);
        camera.lookAt(edgeProbeX, 0, edgeProbeZ);
        camera.updateMatrixWorld();
        const verticalPick = pickFeature(raycaster, centerNdc, camera, bundle.group);
        if (
          verticalPick &&
          verticalPick.featureId === item.sourceBuildingId &&
          verticalPick.estimatedOrigin !== "estimated_procedural"
        ) {
          coveredBaseHits += 1;
        }

        // 2. Angled ray starting 2.5 cm inside canonical outer edge (inside the coveredByMassing slab skirt) aimed into the visible massing wall.
        const startY = Math.min(4.5, item.wallHeight * 0.9);
        const targetY = Math.min(1.5, item.wallHeight * 0.3);
        camera.position.set(edgeProbeX, startY, edgeProbeZ);
        const aim = fronts.get(item.sourceBuildingId)?.position;
        camera.lookAt(aim?.[0] ?? midX + inX * 0.25, targetY, aim?.[1] ?? midZ + inZ * 0.25);
        camera.updateMatrixWorld();
        const angledPick = pickFeature(raycaster, centerNdc, camera, bundle.group);
        if (angledPick && angledPick.featureId === item.sourceBuildingId) {
          expect(angledPick.estimatedOrigin).toBe("estimated_procedural");
          const info = buildSelectedFeatureInfo(HOME_NEIGHBORHOOD, angledPick);
          expect(info).not.toBeNull();
          expect(info!.id).toBe(item.sourceBuildingId);
          expect(info!.estimated).toBe(true);
          expect(info!.levels).toBe(item.levels);
          expect(info!.roofType).toBe(item.roofType);
          angledEstimatedHits += 1;
        }
      }

      expect(coveredBaseHits).toBe(0);
      expect(angledEstimatedHits).toBe(50);
    } finally {
      bundle.dispose();
      mats.dispose();
    }

    // Small non-deferred synthetic world (< 24 features): coveredByMassing excluded during massing and restored in confidence mode.
    const base = structuredClone(SYNTHETIC_NEIGHBORHOOD);
    const loneUnknown: Building = {
      localId: "building-covered-edge",
      footprintKind: "footprint",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [20, 20],
            [30, 20],
            [30, 30],
            [20, 30],
            [20, 20],
          ],
        ],
      },
      wallHeight: 0,
      roofType: "flat",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "unknown" } },
    };
    const smallWorld: WorldData = {
      ...base,
      manifest: { ...base.manifest, isSynthetic: false },
      buildings: [loneUnknown],
      roads: [],
      lots: [],
    };
    const smallMassing = planMassing(smallWorld, HOME_ENRICHMENT!);
    const smallMats = makeMaterialFactory();
    const smallBundle = buildWorldMeshes(smallWorld, smallMats.factory, "vi", smallMassing);
    try {
      const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 200);
      // 2.5 cm inside canonical edge (inset massing starts at 8 cm): hidden base slab must not be picked.
      cam.position.set(20.025, 25, 25);
      cam.lookAt(20.025, 0, 25);
      cam.updateMatrixWorld();
      expect(
        pickFeature(new THREE.Raycaster(), new THREE.Vector2(0, 0), cam, smallBundle.group),
      ).toBeNull();

      // Angled ray entering across the 2.5 cm outer edge into the visible massing wall hits the massing item.
      cam.position.set(14, 6, 25);
      cam.lookAt(20.2, 2, 25);
      cam.updateMatrixWorld();
      const massingPick = pickFeature(
        new THREE.Raycaster(),
        new THREE.Vector2(0, 0),
        cam,
        smallBundle.group,
      );
      expect(massingPick).toMatchObject({
        featureId: "building-covered-edge",
        estimatedOrigin: "estimated_procedural",
      });
      const inspectorInfo = buildSelectedFeatureInfo(smallWorld, massingPick!);
      expect(inspectorInfo).toMatchObject({ id: "building-covered-edge", estimated: true });

      // In confidence mode, massing hides and the canonical base slab becomes pickable again.
      smallBundle.setConfidenceVisible(true);
      cam.position.set(20.025, 25, 25);
      cam.lookAt(20.025, 0, 25);
      cam.updateMatrixWorld();
      const confidencePick = pickFeature(
        new THREE.Raycaster(),
        new THREE.Vector2(0, 0),
        cam,
        smallBundle.group,
      );
      expect(confidencePick).toMatchObject({
        featureId: "building-covered-edge",
        featureType: "building",
        confidence: "unknown",
      });
      expect(confidencePick!.estimatedOrigin).toBeUndefined();
    } finally {
      smallBundle.dispose();
      smallMats.dispose();
    }
  });

  it("avoids eager 1,970-mesh cold-tap stall via on-demand candidate proxies and preserves selection & disposal", () => {
    const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
    const infillPlan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, {
      massingPlan,
      facadePlan,
    });
    const mats = makeMaterialFactory();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      mats.factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );

    try {
      const sceneMeshesDefault = countMeshes(bundle.group);
      const sample = massingPlan.items[0]!;
      const bldgCam = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
      bldgCam.position.set(sample.position[0], sample.wallHeight + 25, sample.position[1]);
      bldgCam.lookAt(sample.position[0], 0, sample.position[1]);
      bldgCam.updateMatrixWorld();

      const coldStart = performance.now();
      const picked = pickFeature(
        new THREE.Raycaster(),
        new THREE.Vector2(0, 0),
        bldgCam,
        bundle.group,
      );
      const coldTapMs = performance.now() - coldStart;

      expect(picked).toMatchObject({
        featureId: sample.sourceBuildingId,
        featureType: "building",
        estimatedOrigin: "estimated_procedural",
      });

      const pickGroup = bundle.group.userData["pickGroup"] as THREE.Group;
      expect(pickGroup).toBeInstanceOf(THREE.Group);
      const coldProxyCount = countMeshes(pickGroup);
      expect(coldProxyCount).toBeGreaterThanOrEqual(1);
      expect(coldProxyCount).toBeLessThan(50);

      // Selecting the picked feature promotes only +1..3 meshes without triggering eager 1,970-mesh build.
      const selectStart = performance.now();
      bundle.setSelectedFeature(picked!.featureId);
      const selectMs = performance.now() - selectStart;
      const selectedDelta = countMeshes(bundle.group) - sceneMeshesDefault;
      expect(selectedDelta).toBeGreaterThanOrEqual(1);
      expect(selectedDelta).toBeLessThanOrEqual(3);
      expect(countMeshes(pickGroup)).toBeLessThan(50);

      const warmStart = performance.now();
      const warmPicked = pickFeature(
        new THREE.Raycaster(),
        new THREE.Vector2(0, 0),
        bldgCam,
        bundle.group,
      );
      const warmTapMs = performance.now() - warmStart;
      expect(warmPicked).toEqual(picked);
      expect(coldTapMs).toBeLessThan(50);
      expect(selectMs).toBeLessThan(25);
      expect(warmTapMs).toBeLessThan(25);

      bundle.setSelectedFeature(null);
      expect(countMeshes(bundle.group)).toBe(sceneMeshesDefault);

      // Picking a road also materializes only road candidates on demand.
      const streetPlan = planProceduralStreetTrim(HOME_NEIGHBORHOOD);
      const laneMark = streetPlan.quads.find((q) => q.kind === "lane_marking")!;
      const roadX = (laneMark.aLeft[0] + laneMark.bRight[0]) / 2;
      const roadZ = (laneMark.aLeft[1] + laneMark.bRight[1]) / 2;
      const roadCam = new THREE.PerspectiveCamera(40, 1, 0.1, 200);
      roadCam.position.set(roadX, 25, roadZ);
      roadCam.lookAt(roadX, 0, roadZ);
      roadCam.updateMatrixWorld();
      expect(
        pickFeature(new THREE.Raycaster(), new THREE.Vector2(0, 0), roadCam, bundle.group),
      ).toMatchObject({ featureId: laneMark.roadId, featureType: "road" });
      expect(countMeshes(pickGroup)).toBeLessThan(60);

      // Confidence mode still materializes full canonical + massing proxies and disposes them cleanly.
      bundle.setConfidenceVisible(true);
      expect(countMeshes(bundle.group)).toBeGreaterThan(700);
      bundle.setConfidenceVisible(false);
      expect(countMeshes(bundle.group)).toBe(sceneMeshesDefault);
      expect(countMeshes(pickGroup)).toBeGreaterThan(1500);
    } finally {
      bundle.dispose();
      mats.dispose();
    }
  });

  it("derives renderer DPR cap from effective detail tier across init, resize, and tier transitions", async () => {
    expect(DETAIL_TIER_MAX_DPR).toEqual({ low: 1, mid: 1.5, high: 2 });
    expect(resolveRendererPixelRatio("low", 2, false)).toBe(1);
    expect(resolveRendererPixelRatio("mid", 2, false)).toBe(1.5);
    expect(resolveRendererPixelRatio("high", 2, false)).toBe(2);
    expect(resolveRendererPixelRatio("high", 3, false)).toBe(2);
    expect(resolveRendererPixelRatio("mid", 1, false)).toBe(1);
    expect(resolveRendererPixelRatio("high", 2, true)).toBe(1);
    expect(resolveRendererPixelRatio("mid", Number.NaN, false)).toBe(1);

    let currentRatio = 0;
    const setPixelRatio = vi.fn((ratio: number) => {
      currentRatio = ratio;
    });
    const fakeRenderer = {
      getPixelRatio: () => currentRatio,
      setPixelRatio,
    };

    // Init: wide Retina desktop (1920 px, DPR 2) forced to manual low tier stays capped at DPR 1.0 (not 1.5).
    const initTier = resolveSceneDetailTier("low", 16384, 1920);
    expect(initTier).toBe("low");
    expect(applyDetailTierPixelRatio(fakeRenderer, initTier, 2, false)).toBe(1);
    expect(currentRatio).toBe(1);

    // Redundant resize at same tier and DPR does not call setPixelRatio again.
    expect(applyDetailTierPixelRatio(fakeRenderer, initTier, 2, false)).toBe(1);
    expect(setPixelRatio).toHaveBeenCalledTimes(1);

    // Manual switch to high -> DPR 2.0, then mid -> DPR 1.5.
    expect(applyDetailTierPixelRatio(fakeRenderer, "high", 2, false)).toBe(2);
    expect(applyDetailTierPixelRatio(fakeRenderer, "mid", 2, false)).toBe(1.5);

    // Auto mode on wide screen (mid -> 1.5) resized down to phone width (390 px -> low -> 1.0).
    const wideAuto = resolveSceneDetailTier("auto", 16384, 1440);
    expect(applyDetailTierPixelRatio(fakeRenderer, wideAuto, 2, false)).toBe(1.5);
    const phoneAuto = resolveSceneDetailTier("auto", 16384, 390);
    expect(phoneAuto).toBe("low");
    expect(applyDetailTierPixelRatio(fakeRenderer, phoneAuto, 2, false)).toBe(1);

    // Low maxTextureSize GPU on wide desktop resolves to low -> DPR 1.0.
    const lowGpuAuto = resolveSceneDetailTier("auto", 4096, 1920);
    expect(lowGpuAuto).toBe("low");
    expect(applyDetailTierPixelRatio(fakeRenderer, lowGpuAuto, 2, false)).toBe(1);

    // Software WebGL stays pinned to DPR 1.0 even on high tier.
    expect(applyDetailTierPixelRatio(fakeRenderer, "high", 2, true)).toBe(1);

    // Postcard capture finally recomputes live tier, DPR, host dimensions, and projection instead of restoring stale high-tier DPR.
    let activeTier: "low" | "mid" | "high" = "mid";
    let capRatio = 1.5;
    let capWidth = 1920;
    let capHeight = 1080;
    let renderCalls = 0;
    let planApplied = 0;
    let projectionUpdates = 0;
    const capRenderer = {
      getPixelRatio: () => capRatio,
      setPixelRatio: vi.fn((r: number) => {
        capRatio = r;
      }),
      setSize: vi.fn((w: number, h: number) => {
        capWidth = w;
        capHeight = h;
      }),
    };
    const capCamera = {
      aspect: 1920 / 1080,
      updateProjectionMatrix: vi.fn(() => {
        projectionUpdates += 1;
      }),
    };
    // 1. Capture drops DPR to 1, then restores live mid (1.5) and high (2) DPR tiers, including zero-size host fallback.
    capRenderer.setPixelRatio(1);
    expect(
      restoreViewportAfterPostcardCapture({
        disposed: false,
        renderer: capRenderer,
        perspectiveCamera: capCamera,
        hostWidth: 1440,
        hostHeight: 900,
        fallbackWidth: 1920,
        fallbackHeight: 1080,
        fallbackAspect: 1920 / 1080,
        syncDetailTier: () => {
          applyDetailTierPixelRatio(capRenderer, activeTier, 2, false);
        },
        applyPlanCameraIfActive: () => {
          planApplied += 1;
        },
        render: () => {
          renderCalls += 1;
        },
      }),
    ).toBe(true);
    expect(capRatio).toBe(1.5);
    expect(capWidth).toBe(1440);
    expect(capHeight).toBe(900);
    expect(capCamera.aspect).toBeCloseTo(1440 / 900, 6);

    capRenderer.setPixelRatio(1);
    activeTier = "high";
    expect(
      restoreViewportAfterPostcardCapture({
        disposed: false,
        renderer: capRenderer,
        perspectiveCamera: capCamera,
        hostWidth: 0,
        hostHeight: 0,
        fallbackWidth: 1920,
        fallbackHeight: 1080,
        fallbackAspect: 1920 / 1080,
        syncDetailTier: () => {
          applyDetailTierPixelRatio(capRenderer, activeTier, 2, false);
        },
        applyPlanCameraIfActive: () => {
          planApplied += 1;
        },
        render: () => {
          renderCalls += 1;
        },
      }),
    ).toBe(true);
    expect(capRatio).toBe(2);
    expect(capWidth).toBe(1920);
    expect(capHeight).toBe(1080);
    expect(capCamera.aspect).toBeCloseTo(1920 / 1080, 6);

    // 2. Rejected capture encoding still restores live DPR (2), viewport, and plan camera in finally.
    capRenderer.setPixelRatio(1);
    capRenderer.setSize(2560, 1440);
    const planBeforeReject = planApplied;
    const renderBeforeReject = renderCalls;
    await expect(
      (async () => {
        try {
          throw new Error("CAPTURE_ENCODE_FAILED");
        } finally {
          restoreViewportAfterPostcardCapture({
            disposed: false,
            renderer: capRenderer,
            perspectiveCamera: capCamera,
            hostWidth: 1280,
            hostHeight: 720,
            fallbackWidth: 1920,
            fallbackHeight: 1080,
            fallbackAspect: 1920 / 1080,
            syncDetailTier: () => {
              applyDetailTierPixelRatio(capRenderer, "high", 2, false);
            },
            applyPlanCameraIfActive: () => {
              planApplied += 1;
            },
            render: () => {
              renderCalls += 1;
            },
          });
        }
      })(),
    ).rejects.toThrow("CAPTURE_ENCODE_FAILED");
    expect(capRatio).toBe(2);
    expect(capWidth).toBe(1280);
    expect(capHeight).toBe(720);
    expect(planApplied).toBe(planBeforeReject + 1);
    expect(renderCalls).toBe(renderBeforeReject + 1);

    // 3. Mid-capture tier switch high -> low with portrait resize restores DPR 1 and 390x844.
    capRenderer.setPixelRatio(1);
    activeTier = "low";
    const restored = restoreViewportAfterPostcardCapture({
      disposed: false,
      renderer: capRenderer,
      perspectiveCamera: capCamera,
      hostWidth: 390,
      hostHeight: 844,
      fallbackWidth: 1920,
      fallbackHeight: 1080,
      fallbackAspect: 1920 / 1080,
      syncDetailTier: () => {
        applyDetailTierPixelRatio(capRenderer, activeTier, 2, false);
      },
      applyPlanCameraIfActive: () => {
        planApplied += 1;
      },
      render: () => {
        renderCalls += 1;
      },
    });
    expect(restored).toBe(true);
    expect(capRatio).toBe(1);
    expect(capWidth).toBe(390);
    expect(capHeight).toBe(844);
    expect(capCamera.aspect).toBeCloseTo(390 / 844, 6);
    expect(projectionUpdates).toBe(4);
    expect(planApplied).toBe(4);
    expect(renderCalls).toBe(4);
    expect(capRenderer.setPixelRatio).toHaveBeenCalledWith(1.5);
    expect(capRenderer.setPixelRatio).toHaveBeenCalledWith(2);

    // 4. Disposed scene skips restore/render cleanly.
    expect(
      restoreViewportAfterPostcardCapture({
        disposed: true,
        renderer: capRenderer,
        perspectiveCamera: capCamera,
        hostWidth: 390,
        hostHeight: 844,
        fallbackWidth: 1920,
        fallbackHeight: 1080,
        fallbackAspect: 1920 / 1080,
        syncDetailTier: () => {
          applyDetailTierPixelRatio(capRenderer, "high", 2, false);
        },
        applyPlanCameraIfActive: () => {
          planApplied += 1;
        },
        render: () => {
          renderCalls += 1;
        },
      }),
    ).toBe(false);
    expect(renderCalls).toBe(4);
  });

  it("covers sharp road miters, lower building parts, cold part-ID selection, and post-confidence matrix sync in deferred picking", () => {
    const base = structuredClone(SYNTHETIC_NEIGHBORHOOD);
    const fillerBuildings: Building[] = Array.from({ length: 24 }, (_, idx) => {
      const ox = 80 + (idx % 6) * 14;
      const oz = 80 + Math.floor(idx / 6) * 14;
      return {
        localId: `filler-bldg-${idx}`,
        footprintKind: "footprint",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [ox, oz],
              [ox + 6, oz],
              [ox + 6, oz + 6],
              [ox, oz + 6],
              [ox, oz],
            ],
          ],
        },
        wallHeight: 5,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
      };
    });
    const partedBuilding: Building = {
      localId: "parted-tower",
      footprintKind: "footprint",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-40, -10],
            [-30, -10],
            [-30, 0],
            [-40, 0],
            [-40, -10],
          ],
        ],
      },
      baseElevation: 4,
      wallHeight: 8,
      roofType: "flat",
      parts: [
        {
          localId: "parted-tower-lower",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-40, -10],
                [-35, -10],
                [-35, 0],
                [-40, 0],
                [-40, -10],
              ],
            ],
          },
          baseElevation: 0,
          wallHeight: 4,
          roofType: "flat",
          provenance: { source: "survey", quality: "verified" },
          attributes: { wallHeight: { source: "survey", quality: "verified" } },
        },
        {
          localId: "parted-tower-upper",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-35, -10],
                [-30, -10],
                [-30, 0],
                [-35, 0],
                [-35, -10],
              ],
            ],
          },
          baseElevation: 4,
          wallHeight: 8,
          roofType: "flat",
          provenance: { source: "survey", quality: "verified" },
          attributes: { wallHeight: { source: "survey", quality: "verified" } },
        },
      ],
      provenance: { source: "survey", quality: "verified" },
      attributes: { wallHeight: { source: "survey", quality: "verified" } },
    };
    const elevatedMassedBuilding: Building = {
      localId: "elevated-massed",
      footprintKind: "footprint",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [30, -20],
            [40, -20],
            [40, -10],
            [30, -10],
            [30, -20],
          ],
        ],
      },
      baseElevation: 6,
      wallHeight: 0,
      roofType: "flat",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "unknown" } },
    };
    const sharpBendPts: [number, number][] = [
      [-20, 0],
      [0, 0],
      [-10, 17.3205],
    ];
    const sharpRoad = {
      localId: "sharp-bend-road",
      polylineENU: sharpBendPts,
      connectorIds: [],
      roadClass: "residential" as const,
      carriagewayWidth: 8,
      elevationLayer: 0,
      direction: "both" as const,
      surface: "asphalt" as const,
      provenance: { source: "osm" as const, quality: "source_only" as const },
    };
    const companionRoad = {
      localId: "companion-residential-road",
      polylineENU: [
        [60, -40],
        [80, -40],
      ] as [number, number][],
      connectorIds: [],
      roadClass: "residential" as const,
      carriagewayWidth: 8,
      elevationLayer: 0,
      direction: "both" as const,
      surface: "asphalt" as const,
      provenance: { source: "osm" as const, quality: "source_only" as const },
    };
    const deferredWorld: WorldData = {
      ...base,
      manifest: { ...base.manifest, isSynthetic: false },
      roads: [sharpRoad, companionRoad],
      buildings: [...fillerBuildings, partedBuilding, elevatedMassedBuilding],
      lots: [],
    };
    const massingPlan = planMassing(deferredWorld, HOME_ENRICHMENT!);

    // 1. Sharp 120-degree road bend true exterior miter (> 5.5 m from vertex) is deferred and picked by a vertical Plan ray.
    const leftMiter = offsetPolyline(sharpBendPts, 4)[1]!;
    const rightMiter = offsetPolyline(sharpBendPts, -4)[1]!;
    const interiorBisectorX = -1 + -0.5;
    const interiorBisectorZ = 0 + Math.sqrt(3) / 2;
    const leftDot = leftMiter[0] * interiorBisectorX + leftMiter[1] * interiorBisectorZ;
    const rightDot = rightMiter[0] * interiorBisectorX + rightMiter[1] * interiorBisectorZ;
    const outerMiter = leftDot < rightDot ? leftMiter : rightMiter;
    expect(outerMiter[0]).toBeGreaterThan(0);
    expect(outerMiter[1]).toBeLessThan(0);
    expect(Math.hypot(outerMiter[0], outerMiter[1])).toBeGreaterThan(7.5);
    const probeX = outerMiter[0] * 0.85;
    const probeZ = outerMiter[1] * 0.85;
    expect(Math.hypot(probeX, probeZ)).toBeGreaterThan(6.2);

    const mats1 = makeMaterialFactory();
    // Pass null massingPlan so canonical buildings (including parted-tower) are deferred into deferredBuildingIds.
    const b1 = buildWorldMeshes(deferredWorld, mats1.factory, "vi", null);
    try {
      // With 2 same-material residential roads, sharp-bend-road merges into the static bucket and starts deferred.
      expect(b1.group.userData["pickGroup"]).toBeUndefined();
      const planCam = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      planCam.position.set(probeX, 25, probeZ);
      planCam.lookAt(probeX, 0, probeZ);
      planCam.updateMatrixWorld();
      expect(
        pickFeature(new THREE.Raycaster(), new THREE.Vector2(0, 0), planCam, b1.group),
      ).toMatchObject({ featureId: "sharp-bend-road", featureType: "road" });
      const pickGroupAfterRoad = b1.group.userData["pickGroup"] as THREE.Group | undefined;
      expect(pickGroupAfterRoad).toBeInstanceOf(THREE.Group);
      const roadProxies = countMeshes(pickGroupAfterRoad!);
      expect(roadProxies).toBeGreaterThanOrEqual(1);
      expect(roadProxies).toBeLessThan(50);

      // 2. Low-angle ray below parent baseElevation=4 hits the deferred lower-elevation part (baseElevation=0).
      const lowCam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
      lowCam.position.set(-48, 1.5, -5);
      lowCam.lookAt(-37.5, 1.5, -5);
      lowCam.updateMatrixWorld();
      expect(
        pickFeature(new THREE.Raycaster(), new THREE.Vector2(0, 0), lowCam, b1.group),
      ).toMatchObject({
        featureId: "parted-tower-lower",
        featureType: "building-part",
        parentFeatureId: "parted-tower",
      });
    } finally {
      b1.dispose();
      mats1.dispose();
    }

    // 3. Cold programmatic selection by building-part ID materializes and promotes deferred parent cleanly.
    const mats2 = makeMaterialFactory();
    const b2 = buildWorldMeshes(deferredWorld, mats2.factory, "vi", null);
    try {
      const defaultMeshes = countMeshes(b2.group);
      b2.setSelectedFeature("parted-tower-lower");
      expect(countMeshes(b2.group)).toBeGreaterThan(defaultMeshes);
      b2.setSelectedFeature(null);
      expect(countMeshes(b2.group)).toBe(defaultMeshes);
    } finally {
      b2.dispose();
      mats2.dispose();
    }

    // 4. Confidence init materializes elevated massing proxy; subsequent pick honors matrixWorldNeedsUpdate.
    const mats3 = makeMaterialFactory();
    const b3 = buildWorldMeshes(deferredWorld, mats3.factory, "vi", massingPlan);
    try {
      b3.setConfidenceVisible(true);
      b3.setConfidenceVisible(false);
      const massCam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
      massCam.position.set(22, 9, -15);
      massCam.lookAt(35, 9, -15);
      massCam.updateMatrixWorld();
      expect(
        pickFeature(new THREE.Raycaster(), new THREE.Vector2(0, 0), massCam, b3.group),
      ).toMatchObject({
        featureId: "elevated-massed",
        featureType: "building",
        estimatedOrigin: "estimated_procedural",
      });
    } finally {
      b3.dispose();
      mats3.dispose();
    }
  });

  it("matches and transforms both Three.js 0.180 shader patch anchors cleanly", () => {
    // Anchor 1: demoScene.ts shadowmap_pars_fragment getShadow early-out.
    const rawShadowChunk = THREE.ShaderChunk.shadowmap_pars_fragment.replace(
      `\n\t\t${SHADOW_EARLY_OUT_SNIPPET}`,
      "",
    );
    expect(rawShadowChunk).toMatch(SHADOW_EARLY_OUT_ANCHOR);
    const patchedShadow = patchShadowEarlyOutChunk(rawShadowChunk);
    expect(patchedShadow).toContain(SHADOW_EARLY_OUT_SNIPPET);
    expect(patchedShadow).not.toBe(rawShadowChunk);
    expect(patchShadowEarlyOutChunk(patchedShadow)).toBe(patchedShadow);

    // Anchor 2: atmosphere/index.ts sky-dome-far-plane MeshBasicMaterial vertex clamp.
    const scene = new THREE.Scene();
    const atmosphere = createAtmosphereLayer({
      scene,
      sky: new THREE.Color("#ecdfca"),
      hemisphere: new THREE.HemisphereLight("#fff8e8", "#5e6658", 2.2),
      sun: new THREE.DirectionalLight("#fff0cd", 3.3),
      moon: new THREE.DirectionalLight("#b9d5ff", 0),
      onRoadWet: () => {},
      tier: "mid",
    });
    try {
      const skyDome = scene.getObjectByName("atmosphere-sky-dome") as THREE.Mesh | undefined;
      expect(skyDome).toBeInstanceOf(THREE.Mesh);
      const mat = skyDome!.material as THREE.MeshBasicMaterial;
      expect(mat.customProgramCacheKey()).toBe("sky-dome-far-plane");
      expect(THREE.ShaderLib.basic.vertexShader).toContain("#include <project_vertex>");
      const shader = {
        vertexShader: THREE.ShaderLib.basic.vertexShader,
        fragmentShader: THREE.ShaderLib.basic.fragmentShader,
        uniforms: {},
      } as unknown as THREE.WebGLProgramParametersWithUniforms;
      mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      expect(shader.vertexShader).toContain(
        "#include <project_vertex>\ngl_Position.z = gl_Position.w * 0.999999;",
      );
    } finally {
      atmosphere.dispose();
    }
  });

  it("builds a texture-free vertex-colored weathered Saigon concrete ground within triangle budget", () => {
    const first = createUrbanGroundMesh(2100);
    const second = createUrbanGroundMesh(2100);
    try {
      expect(first.name).toBe("urban-concrete-ground");
      expect(first.receiveShadow).toBe(true);
      expect(first.renderOrder).toBe(5);
      expect(first.rotation.x).toBeCloseTo(-Math.PI / 2, 6);

      const mat = first.material as THREE.MeshLambertMaterial;
      expect(mat).toBeInstanceOf(THREE.MeshLambertMaterial);
      expect(mat.vertexColors).toBe(true);
      expect(mat.map).toBeNull();

      const index = first.geometry.getIndex()!;
      const tris = index.count / 3;
      expect(tris).toBeGreaterThanOrEqual(800);
      expect(tris).toBeLessThanOrEqual(2500);

      const pos = first.geometry.getAttribute("position") as THREE.BufferAttribute;
      const col = first.geometry.getAttribute("color") as THREE.BufferAttribute;
      const col2 = second.geometry.getAttribute("color") as THREE.BufferAttribute;
      expect(col.count).toBe(pos.count);

      let minX = Infinity;
      let maxX = -Infinity;
      let minLum = Infinity;
      let maxLum = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        const r = col.getX(i);
        const g = col.getY(i);
        const b = col.getZ(i);
        expect(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)).toBe(true);
        expect(r).toBeCloseTo(col2.getX(i), 6);
        expect(g).toBeCloseTo(col2.getY(i), 6);
        expect(b).toBeCloseTo(col2.getZ(i), 6);
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        minLum = Math.min(minLum, lum);
        maxLum = Math.max(maxLum, lum);
      }
      expect(minX).toBeCloseTo(-1050, 3);
      expect(maxX).toBeCloseTo(1050, 3);
      expect(maxLum - minLum).toBeGreaterThan(0.04);
      expect(maxLum - minLum).toBeLessThan(0.25);
    } finally {
      first.geometry.dispose();
      (first.material as THREE.Material).dispose();
      second.geometry.dispose();
      (second.material as THREE.Material).dispose();
    }
  });

  it("faces the focal storefront corridor on Walk entry with a clear forward path while preserving empty-world road heading", () => {
    const route = buildPovRoute(HOME_NEIGHBORHOOD);
    const s0 = route[0]!;
    const cam = new THREE.PerspectiveCamera(42, 16 / 9, 0.3, 500);
    const canvas = document.createElement("canvas");
    const pov = createPovController({ camera: cam, canvas, world: HOME_NEIGHBORHOOD });
    try {
      pov.setMode("walk");
      expect(cam.position.x).toBeCloseTo(s0.ax, 5);
      expect(cam.position.z).toBeCloseTo(s0.az, 5);
      const euler = new THREE.Euler().setFromQuaternion(cam.quaternion, "YXZ");
      const fx = -Math.sin(euler.y);
      const fz = -Math.cos(euler.y);

      const focalHome = HOME_NEIGHBORHOOD.buildings.find(
        (b) => b.localId === "building-focal-home",
      );
      expect(focalHome).toBeDefined();
      const homeVerts = polygonsOf(focalHome!.geometry).flatMap((p) => p.coordinates[0] ?? []);
      const maxHomeDot = Math.max(
        ...homeVerts.map(([vx, vz]) => {
          const dx = vx - s0.ax;
          const dz = vz - s0.az;
          return (dx * fx + dz * fz) / Math.hypot(dx, dz);
        }),
      );
      // At least part of the focal home storefront sits inside desktop horizontal FOV (±33 deg).
      expect(maxHomeDot).toBeGreaterThanOrEqual(Math.cos((33 * Math.PI) / 180));

      const bvh = buildCollisionBvh(HOME_NEIGHBORHOOD);
      let x = s0.ax;
      let z = s0.az;
      for (let i = 0; i < 36; i++) {
        const step = resolveMovement(
          bvh,
          { x, z, minY: 0, maxY: 1.62 },
          { x: fx * 0.5, z: fz * 0.5 },
          0.35,
        );
        expect(step.collisions).toBe(0);
        x = step.position.x;
        z = step.position.z;
      }
      expect(Math.hypot(x - s0.ax, z - s0.az)).toBeGreaterThan(17.5);
    } finally {
      pov.dispose();
    }

    // Verify BVH boundary clamping (which clamps without incrementing collisions) rejects a short biased heading.
    const clampedWorld = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "walk-clamp-test",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: true,
        chunks: [{ localId: "c", bounds: [-4, -30, 1.5, 4], tier: "core" }],
        assetHashes: {},
        licences: [],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads: [
        {
          localId: "r-north",
          polylineENU: [
            [0, 0],
            [0, -25],
          ],
          connectorIds: [],
          roadClass: "residential",
          carriagewayWidth: 6,
          elevationLayer: 0,
          direction: "forward",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
      ],
      lots: [],
      buildings: [
        {
          localId: "right-bias-building",
          footprintKind: "footprint",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [6, -10],
                [10, -10],
                [10, -6],
                [6, -6],
                [6, -10],
              ],
            ],
          },
          wallHeight: 6,
          roofType: "flat",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
      ],
    } as unknown as WorldData;
    const clampedCam = new THREE.PerspectiveCamera(42, 16 / 9, 0.3, 500);
    const clampedPov = createPovController({
      camera: clampedCam,
      canvas,
      world: clampedWorld,
    });
    try {
      clampedPov.setMode("walk");
      const clampedEuler = new THREE.Euler().setFromQuaternion(clampedCam.quaternion, "YXZ");
      // Every rightward bias (4..16 deg) hits x = 1.5 - 0.35 = 1.15 m before 18 m with 0 collisions, so only routeYaw = 0 stays clear.
      expect(clampedEuler.y).toBeCloseTo(0, 5);
      const cfx = -Math.sin(clampedEuler.y);
      const cfz = -Math.cos(clampedEuler.y);
      const clampedBvh = buildCollisionBvh(clampedWorld);
      let cx = 0;
      let cz = 0;
      for (let i = 0; i < 36; i++) {
        const step = resolveMovement(
          clampedBvh,
          { x: cx, z: cz, minY: 0, maxY: 1.62 },
          { x: cfx * 0.5, z: cfz * 0.5 },
          0.35,
        );
        expect(step.collisions).toBe(0);
        expect(Math.hypot(step.position.x - cx, step.position.z - cz)).toBeGreaterThanOrEqual(
          0.499,
        );
        cx = step.position.x;
        cz = step.position.z;
      }
    } finally {
      clampedPov.dispose();
    }
  });
});
