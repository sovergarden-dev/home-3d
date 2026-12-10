import { createHash } from "node:crypto";
import * as THREE from "three";
import { beforeAll, describe, expect, it } from "vitest";
import { buildLifeGraph } from "@/engine/life/graph";
import {
  LIFE_DIMENSIONS,
  orientedBoxOverlapsPolygon,
  type LifeKind,
} from "@/engine/life/dimensions";
import { buildRoutingNetwork, samplePieceChain } from "@/engine/life/routing";
import { createWorldSafePose } from "@/engine/life/simulation";
import {
  buildWorldMeshes,
  createMassingFacadesMesh,
  createUrbanInfillGroup,
} from "@/engine/world/buildWorldMeshes";
import {
  computeRoadJunctionHulls,
  offsetPolyline,
  planStructureSidewalks,
  resolveRoadStructure,
  resolveSidewalkWidths,
  ribbonQuadToTriangulatedPolygons,
  ROAD_VEHICLE_CLEARANCE_METRES,
  roadSurfaceRenderElevation,
  SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
  SpatialGrid,
  getCachedRaisedSidewalkElevationIndex,
  WORLD_GROUND_SURFACE_Y,
} from "@/engine/world/streetStyling";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { minDistanceToPolygon, planMassing } from "@/world/enrichment/planMassing";
import { planMassingFacades } from "@/world/enrichment/planMassingFacades";
import {
  INFILL_FACADE_PROTRUSION_METRES,
  infillItemFrame,
  planUrbanInfill,
  REVIEWED_URBAN_INFILL_MASKS,
  type UrbanInfillMask,
} from "@/world/enrichment/planUrbanInfill";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import {
  pointInPolygon,
  signedRingArea,
  surfaceBounds,
  surfaceContains,
  surfaceIntersects,
} from "@/world/geometry";
import type { Building, PolygonGeometry, RoadSegment, WorldData } from "@/world/schema";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(",")}}`;
}

const INFILL_GOLDEN_SHA256 = "cc069f2708dbe25a413d7b2ffd022ae922f93b213bb83d8ba6e955a4d2912c0e";

function pushRibbonEnvelopes(
  edgeA: readonly [number, number][],
  edgeB: readonly [number, number][],
  onPolygon: (poly: PolygonGeometry, bounds: ReturnType<typeof surfaceBounds>) => void,
) {
  for (let i = 0; i < edgeA.length - 1; i++) {
    for (const { polygon } of ribbonQuadToTriangulatedPolygons(
      edgeA[i]!,
      edgeA[i + 1]!,
      edgeB[i + 1]!,
      edgeB[i]!,
    )) {
      onPolygon(polygon, surfaceBounds(polygon));
    }
  }
}

function collectInfillClearanceEnvelopes(
  roads: readonly RoadSegment[],
  buildings?: readonly Building[],
  isSynthetic = false,
) {
  const roadEnvelopes: Array<{
    poly: PolygonGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
  }> = [];
  const bridgeEnvelopes: Array<{
    poly: PolygonGeometry;
    bounds: ReturnType<typeof surfaceBounds>;
    deckY: number;
    topY: number;
  }> = [];
  for (const road of roads) {
    if (!road.carriagewayWidth) continue;
    const structure = resolveRoadStructure(road);
    if (structure === "surface") {
      const half = road.carriagewayWidth / 2;
      const resolved = resolveSidewalkWidths(road);
      const rawSide = road.sidewalkWidths;
      const graphSw =
        !rawSide || !Number.isFinite(rawSide[0]) || !Number.isFinite(rawSide[1])
          ? road.carriagewayWidth >= 5
            ? 1.4
            : 0.8
          : Math.max(0, (rawSide[0] + rawSide[1]) / 2);
      const fallbackCorridor =
        Math.max(1.25, graphSw * 0.65) + LIFE_DIMENSIONS.pedestrian.halfWidth;
      const leftCorridor = Math.max(resolved.leftMax, fallbackCorridor);
      const rightCorridor = Math.max(resolved.rightMax, fallbackCorridor);
      const left = offsetPolyline(road.polylineENU, half);
      const right = offsetPolyline(road.polylineENU, -half);
      pushRibbonEnvelopes(left, right, (poly, bounds) => roadEnvelopes.push({ poly, bounds }));
      pushRibbonEnvelopes(
        offsetPolyline(road.polylineENU, half + leftCorridor),
        left,
        (poly, bounds) => roadEnvelopes.push({ poly, bounds }),
      );
      pushRibbonEnvelopes(
        right,
        offsetPolyline(road.polylineENU, -(half + rightCorridor)),
        (poly, bounds) => roadEnvelopes.push({ poly, bounds }),
      );
    } else {
      const deckY = roadSurfaceRenderElevation(road);
      const topY = deckY + ROAD_VEHICLE_CLEARANCE_METRES;
      if (topY < WORLD_GROUND_SURFACE_Y) continue;
      const half = road.carriagewayWidth / 2;
      const left = offsetPolyline(road.polylineENU, half);
      const right = offsetPolyline(road.polylineENU, -half);
      pushRibbonEnvelopes(left, right, (poly, bounds) =>
        bridgeEnvelopes.push({ poly, bounds, deckY, topY }),
      );
    }
  }
  for (const piece of planStructureSidewalks(roads, undefined, buildings, isSynthetic)) {
    const topY = piece.renderY + SIDEWALK_PEDESTRIAN_HEADROOM_METRES;
    if (topY < WORLD_GROUND_SURFACE_Y) continue;
    bridgeEnvelopes.push({
      poly: piece.polygon,
      bounds: piece.bounds,
      deckY: piece.renderY,
      topY,
    });
  }
  const allHulls = computeRoadJunctionHulls(roads);
  const junctionEnvelopes = allHulls
    .filter((hull) => resolveRoadStructure(hull.dominantRoad) === "surface")
    .map((hull) => ({
      poly: hull.polygon,
      bounds: hull.bounds,
    }));
  for (const hull of allHulls) {
    if (resolveRoadStructure(hull.dominantRoad) === "surface") continue;
    const topY = hull.renderY + ROAD_VEHICLE_CLEARANCE_METRES;
    if (topY < WORLD_GROUND_SURFACE_Y) continue;
    bridgeEnvelopes.push({
      poly: hull.polygon,
      bounds: hull.bounds,
      deckY: hull.renderY,
      topY,
    });
  }
  return { roadEnvelopes, junctionEnvelopes, bridgeEnvelopes };
}

function projectInstancedBoxFootprint(mesh: THREE.InstancedMesh, index: number): PolygonGeometry {
  const mat4 = new THREE.Matrix4();
  const vec = new THREE.Vector3();
  mesh.getMatrixAt(index, mat4);
  const corners = [
    [-0.5, -0.5],
    [0.5, -0.5],
    [0.5, 0.5],
    [-0.5, 0.5],
  ].map(([lx, lz]) => {
    vec.set(lx!, 0, lz!).applyMatrix4(mat4);
    return [vec.x, vec.z] as [number, number];
  });
  const ring: [number, number][] = [...corners, corners[0]!];
  return {
    type: "Polygon",
    coordinates: [signedRingArea(ring) < 0 ? [...ring].reverse() : ring],
  };
}

function closestPointOnSegment(
  point: readonly [number, number],
  segA: readonly [number, number],
  segB: readonly [number, number],
): [number, number] {
  const dx = segB[0] - segA[0];
  const dz = segB[1] - segA[1];
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= 1e-12) return [segA[0], segA[1]];
  const t = Math.max(
    0,
    Math.min(1, ((point[0] - segA[0]) * dx + (point[1] - segA[1]) * dz) / lenSq),
  );
  return [segA[0] + dx * t, segA[1] + dz * t];
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let state = seed;
  for (let i = copy.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    const j = state % (i + 1);
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

describe("planUrbanInfill", () => {
  it("generates deterministic 300 m infill across reviewed masks with isolated provenance", () => {
    const worldBefore = JSON.stringify(HOME_NEIGHBORHOOD);
    const layerBefore = JSON.stringify(HOME_ENRICHMENT);
    const plan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const again = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const reordered = planUrbanInfill(
      {
        ...structuredClone(HOME_NEIGHBORHOOD),
        roads: shuffled(HOME_NEIGHBORHOOD.roads, 13),
        buildings: shuffled(HOME_NEIGHBORHOOD.buildings, 37),
      },
      HOME_ENRICHMENT!,
    );

    expect(plan).toEqual(again);
    expect(plan).toEqual(reordered);
    expect(JSON.stringify(HOME_NEIGHBORHOOD)).toBe(worldBefore);
    expect(JSON.stringify(HOME_ENRICHMENT)).toBe(layerBefore);

    expect(plan.origin).toBe("estimated_infill");
    expect(plan.items).toHaveLength(148);
    expect(plan.countsBySector).toEqual({
      NW_across_cvl: 25,
      SW_across_cvl: 40,
      NW_outer_180_280: 17,
      SW_outer_180_280: 15,
      NE_outer_180_280: 19,
      SE_outer_180_280: 32,
    });
    expect(plan.countsByRejection.hitsBuildingOrLot).toBeGreaterThan(0);
    expect(plan.countsByRejection.outsideMaskOrDisk).toBeGreaterThan(0);
    expect(createHash("sha256").update(canonicalJson(plan)).digest("hex")).toBe(
      INFILL_GOLDEN_SHA256,
    );
  });

  it("keeps every rendered canonical shell and facade clear of other footprints", () => {
    const plan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const maskById = new Map(REVIEWED_URBAN_INFILL_MASKS.map((mask) => [mask.id, mask]));
    const buildingBounds = HOME_NEIGHBORHOOD.buildings
      .filter((b) => !b.hidden)
      .flatMap((b) => {
        const fallbackBaseY = b.baseElevation ?? 0;
        const elements = b.parts?.length ? b.parts : [b];
        return elements.map((el) => ({
          geometry: el.geometry,
          bounds: surfaceBounds(el.geometry),
          minY: el.baseElevation ?? fallbackBaseY,
        }));
      });
    const { roadEnvelopes, junctionEnvelopes, bridgeEnvelopes } = collectInfillClearanceEnvelopes(
      HOME_NEIGHBORHOOD.roads,
      HOME_NEIGHBORHOOD.buildings,
      false,
    );

    const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
    const disposables: { dispose(): void }[] = [];
    try {
      const facadesMesh = createMassingFacadesMesh(facadePlan.instances, disposables);
      expect(facadesMesh).toBeInstanceOf(THREE.InstancedMesh);
      expect(facadesMesh!.count).toBe(facadePlan.instances.length);
      expect(facadesMesh!.count).toBeGreaterThan(0);
      const projectedFacades = Array.from({ length: facadesMesh!.count }, (_, idx) => {
        const poly = projectInstancedBoxFootprint(facadesMesh!, idx);
        return { poly, bounds: surfaceBounds(poly) };
      });

      const infillGroup = createUrbanInfillGroup(plan, disposables);
      expect(infillGroup).toBeTruthy();
      const shellsMesh = infillGroup!.getObjectByName(
        "infill-shells:instanced",
      ) as THREE.InstancedMesh;
      const bandsMesh = infillGroup!.getObjectByName(
        "infill-facade-bands:instanced",
      ) as THREE.InstancedMesh;
      expect(shellsMesh.count).toBe(plan.items.length);
      expect(bandsMesh.count).toBeGreaterThan(0);

      const ids = new Set<string>();
      const projectedShells = plan.items.map((item, idx) => {
        const poly = projectInstancedBoxFootprint(shellsMesh, idx);
        return {
          item,
          poly,
          bounds: surfaceBounds(poly),
        };
      });

      const assertFootprintClear = (
        poly: PolygonGeometry,
        bounds: ReturnType<typeof surfaceBounds>,
        heightMetres: number,
        maskPolygon?: PolygonGeometry,
      ) => {
        if (maskPolygon) {
          expect(surfaceContains(maskPolygon, poly, 1e-4)).toBe(true);
        }
        for (const [x, z] of poly.coordinates[0]!) {
          expect(Math.hypot(x, z)).toBeLessThanOrEqual(280 + 1e-3);
        }
        expect(minDistanceToPolygon([0, 0], poly)).toBeGreaterThan(
          HOME_ENRICHMENT!.generator.homeExclusionRadius,
        );
        for (const { geometry, bounds: bBounds, minY } of buildingBounds) {
          if (
            heightMetres < minY - 1.1 ||
            bounds.maxX < bBounds.minX ||
            bounds.minX > bBounds.maxX ||
            bounds.maxZ < bBounds.minZ ||
            bounds.minZ > bBounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(poly, geometry)).toBe(false);
        }
        for (const env of roadEnvelopes) {
          if (
            bounds.maxX < env.bounds.minX ||
            bounds.minX > env.bounds.maxX ||
            bounds.maxZ < env.bounds.minZ ||
            bounds.minZ > env.bounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(poly, env.poly)).toBe(false);
        }
        for (const jh of junctionEnvelopes) {
          if (
            bounds.maxX < jh.bounds.minX ||
            bounds.minX > jh.bounds.maxX ||
            bounds.maxZ < jh.bounds.minZ ||
            bounds.minZ > jh.bounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(poly, jh.poly)).toBe(false);
        }
        for (const br of bridgeEnvelopes) {
          if (
            br.topY < WORLD_GROUND_SURFACE_Y ||
            heightMetres < br.deckY - 1.1 ||
            bounds.maxX < br.bounds.minX ||
            bounds.minX > br.bounds.maxX ||
            bounds.maxZ < br.bounds.minZ ||
            bounds.minZ > br.bounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(poly, br.poly)).toBe(false);
        }
        for (const facade of projectedFacades) {
          if (
            bounds.maxX < facade.bounds.minX ||
            bounds.minX > facade.bounds.maxX ||
            bounds.maxZ < facade.bounds.minZ ||
            bounds.minZ > facade.bounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(poly, facade.poly)).toBe(false);
        }
      };

      for (const { item, poly: shellPoly, bounds: shellBounds } of projectedShells) {
        expect(ids.has(item.localId)).toBe(false);
        ids.add(item.localId);
        expect(item.origin).toBe("estimated_infill");
        expect(item.width).toBeGreaterThanOrEqual(4);
        expect(item.width).toBeLessThanOrEqual(5.5);
        expect(item.depth).toBeGreaterThanOrEqual(12);
        expect(item.depth).toBeLessThanOrEqual(16);
        expect([2, 3, 4]).toContain(item.floors);
        expect(item.heightMetres).toBeCloseTo(item.floors * 3.2, 2);

        const mask = maskById.get(item.maskId);
        expect(mask).toBeDefined();
        if (
          Math.hypot(item.center[0], item.center[1]) <
          HOME_ENRICHMENT!.generator.homeDominanceRadius
        ) {
          expect(item.floors).toBeLessThanOrEqual(
            HOME_ENRICHMENT!.generator.homeMaxNeighbourLevels,
          );
        }

        if (item.sector.endsWith("_outer_180_280")) {
          expect(minDistanceToPolygon([0, 0], shellPoly)).toBeGreaterThanOrEqual(180 - 1e-3);
        }
        assertFootprintClear(shellPoly, shellBounds, item.heightMetres, mask!.polygon);

        for (const other of projectedShells) {
          if (other.item.localId === item.localId) continue;
          if (
            shellBounds.maxX < other.bounds.minX ||
            shellBounds.minX > other.bounds.maxX ||
            shellBounds.maxZ < other.bounds.minZ ||
            shellBounds.minZ > other.bounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(shellPoly, other.poly)).toBe(false);
        }
      }

      // Every projected shutter / floor-band / parapet instance matrix must also be collision-free, and shutters (bandCursor offset 0 per item) must sit on the street-facing side of each segment.
      const roadById = new Map(HOME_NEIGHBORHOOD.roads.map((road) => [road.localId, road]));
      const shutterPos = new THREE.Vector3();
      const bandMat = new THREE.Matrix4();
      const projectedBands: Array<{
        ownerId: string;
        poly: PolygonGeometry;
        bounds: ReturnType<typeof surfaceBounds>;
      }> = [];
      let bandCursor = 0;
      for (const { item, poly: shellPoly } of projectedShells) {
        const mask = maskById.get(item.maskId)!;
        bandsMesh.getMatrixAt(bandCursor, bandMat);
        shutterPos.setFromMatrixPosition(bandMat);
        const segMatch = /-s(\d+)-[LR]-\d+$/.exec(item.localId);
        expect(segMatch).not.toBeNull();
        const road = roadById.get(item.roadId)!;
        const segIdx = Number(segMatch![1]);
        const closest = closestPointOnSegment(
          item.center,
          road.polylineENU[segIdx]!,
          road.polylineENU[segIdx + 1]!,
        );
        const toRoadX = closest[0] - item.center[0];
        const toRoadZ = closest[1] - item.center[1];
        const toRoadLen = Math.hypot(toRoadX, toRoadZ);
        expect(toRoadLen).toBeGreaterThan(0);
        const dot = (toRoadX * item.outwardNormal[0] + toRoadZ * item.outwardNormal[1]) / toRoadLen;
        expect(dot).toBeGreaterThan(0.95);
        expect(Math.hypot(closest[0] - shutterPos.x, closest[1] - shutterPos.z)).toBeLessThan(
          toRoadLen,
        );

        const frontExtent = (poly: PolygonGeometry) =>
          Math.max(
            ...poly.coordinates[0]!.map(
              ([x, z]) => x * item.outwardNormal[0] + z * item.outwardNormal[1],
            ),
          );
        const shellFront = frontExtent(shellPoly);
        const bandsForItem = item.floors + 1;
        for (let b = 0; b < bandsForItem; b += 1) {
          const bandPoly = projectInstancedBoxFootprint(bandsMesh, bandCursor++);
          expect(Math.abs(frontExtent(bandPoly) - shellFront)).toBeLessThan(4e-5);
          const bandBounds = surfaceBounds(bandPoly);
          assertFootprintClear(bandPoly, bandBounds, item.heightMetres, mask.polygon);
          projectedBands.push({ ownerId: item.localId, poly: bandPoly, bounds: bandBounds });
        }
      }
      expect(bandCursor).toBe(bandsMesh.count);
      for (let i = 0; i < projectedBands.length; i += 1) {
        const band = projectedBands[i]!;
        for (const shell of projectedShells) {
          if (shell.item.localId === band.ownerId) continue;
          if (
            band.bounds.maxX < shell.bounds.minX ||
            band.bounds.minX > shell.bounds.maxX ||
            band.bounds.maxZ < shell.bounds.minZ ||
            band.bounds.minZ > shell.bounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(band.poly, shell.poly)).toBe(false);
        }
        for (let j = i + 1; j < projectedBands.length; j += 1) {
          const other = projectedBands[j]!;
          if (other.ownerId === band.ownerId) continue;
          if (
            band.bounds.maxX < other.bounds.minX ||
            band.bounds.minX > other.bounds.maxX ||
            band.bounds.maxZ < other.bounds.minZ ||
            band.bounds.minZ > other.bounds.maxZ
          ) {
            continue;
          }
          expect(surfaceIntersects(band.poly, other.poly)).toBe(false);
        }
      }
    } finally {
      disposables.forEach((item) => item.dispose());
    }
  });

  it("leaves unapproved voids empty and skips below-2-floor dominance caps cleanly", () => {
    const synthRoad: RoadSegment = {
      localId: "road-synth-test",
      polylineENU: [
        [-60, 0],
        [60, 0],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "unknown",
      provenance: { source: "osm", quality: "source_only", licence: "ODbL-1.0" },
    };
    const approvedMask: UrbanInfillMask = {
      id: "mask-synth-north",
      sector: "NW_across_cvl",
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [-45, 5],
            [45, 5],
            [45, 30],
            [-45, 30],
            [-45, 5],
          ],
        ],
      },
    };
    const dummyHome: Building = {
      localId: "building-home-test",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-2, -2],
            [2, -2],
            [2, 2],
            [-2, 2],
            [-2, -2],
          ],
        ],
      },
      footprintKind: "footprint",
      wallHeight: 7.4,
      roofType: "corrugated",
      provenance: { source: "survey", quality: "verified" },
    };
    const world: WorldData = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "infill-synth-test",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: true,
        chunks: [],
        assetHashes: {},
        licences: ["Synthetic fixture"],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads: [synthRoad],
      lots: [],
      buildings: [dummyHome],
    };
    const restrictedLayer = {
      ...HOME_ENRICHMENT!,
      buildingFacts: [],
      generator: {
        ...HOME_ENRICHMENT!.generator,
        homeExclusionRadius: 12,
        homeDominanceRadius: 30,
        homeMaxNeighbourLevels: 1,
      },
    };
    const plan = planUrbanInfill(world, restrictedLayer, { masks: [approvedMask] });
    expect(plan.countsByRejection.belowDominanceCap).toBeGreaterThan(0);
    expect(plan.items.length).toBeGreaterThan(0);
    const courtyard: Building = {
      ...dummyHome,
      localId: "building-with-courtyard",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-48, 3],
            [48, 3],
            [48, 32],
            [-48, 32],
            [-48, 3],
          ],
          [...approvedMask.polygon.coordinates[0]!].reverse(),
        ],
      },
    };
    const courtyardPlan = planUrbanInfill(
      { ...world, buildings: [...world.buildings, courtyard] },
      restrictedLayer,
      { masks: [approvedMask] },
    );
    expect(courtyardPlan.items).toHaveLength(0);
    // Unapproved south void (z < 0) receives zero infill buildings
    expect(plan.items.every((item) => item.center[1] > 0)).toBe(true);
    // No slot violates dominance cap by sitting inside 30 m radius
    expect(plan.items.every((item) => Math.hypot(item.center[0], item.center[1]) >= 30)).toBe(true);
  });

  it("preserves the facade clearance envelope and renders flush street-facing inlays", () => {
    const synthRoad: RoadSegment = {
      localId: "road-facade-clear-test",
      polylineENU: [
        [-60, 0],
        [60, 0],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      sidewalkWidths: [1, 1],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only", licence: "ODbL-1.0" },
    };
    const wideMask: UrbanInfillMask = {
      id: "mask-facade-span",
      sector: "NW_across_cvl",
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [-45, 5],
            [45, 5],
            [45, 30],
            [-45, 30],
            [-45, 5],
          ],
        ],
      },
    };
    const freeLayer = {
      ...HOME_ENRICHMENT!,
      buildingFacts: [],
      generator: { ...HOME_ENRICHMENT!.generator, homeDominanceRadius: 0 },
    };
    const mkWorld = (buildings: Building[]): WorldData => ({
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "infill-protrusion-test",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: true,
        chunks: [],
        assetHashes: {},
        licences: ["Synthetic fixture"],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads: [synthRoad],
      lots: [],
      buildings,
    });
    const basePlan = planUrbanInfill(mkWorld([]), freeLayer, { masks: [wideMask] });
    const target = basePlan.items.find((i) => i.facadeFrontCenter[0] > 18)!;
    const hw = target.width * 0.5;
    const fx = target.facadeFrontCenter[0];
    const fz = target.facadeFrontCenter[1];
    const [ox, oz] = target.outwardNormal;
    const frontTouchingGap = 0.01;
    const grazingBlocker: Building = {
      localId: "neighbor-1cm-in-front",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [fx - hw, fz + oz * (frontTouchingGap + 0.03)],
            [fx + hw, fz + oz * (frontTouchingGap + 0.03)],
            [fx + hw, fz + oz * frontTouchingGap],
            [fx - hw, fz + oz * frontTouchingGap],
            [fx - hw, fz + oz * (frontTouchingGap + 0.03)],
          ],
        ],
      },
      footprintKind: "footprint",
      wallHeight: 4,
      roofType: "flat",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const blockedPlan = planUrbanInfill(mkWorld([grazingBlocker]), freeLayer, {
      masks: [wideMask],
    });
    expect(blockedPlan.items.some((i) => i.localId === target.localId)).toBe(false);

    const clearGap = INFILL_FACADE_PROTRUSION_METRES + 0.01;
    const clearBlocker: Building = {
      ...grazingBlocker,
      localId: "neighbor-clear-of-shutter",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [fx - hw, fz + oz * (clearGap + 0.03)],
            [fx + hw, fz + oz * (clearGap + 0.03)],
            [fx + hw, fz + oz * clearGap],
            [fx - hw, fz + oz * clearGap],
            [fx - hw, fz + oz * (clearGap + 0.03)],
          ],
        ],
      },
    };
    const clearPlan = planUrbanInfill(mkWorld([clearBlocker]), freeLayer, { masks: [wideMask] });
    expect(clearPlan.items.some((i) => i.localId === target.localId)).toBe(true);
    expect(ox).toBeCloseTo(0, 6);

    const southMask: UrbanInfillMask = {
      id: "mask-facade-span-south",
      sector: "SW_across_cvl",
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [-45, -30],
            [45, -30],
            [45, -5],
            [-45, -5],
            [-45, -30],
          ],
        ],
      },
    };
    const bothSidesPlan = planUrbanInfill(mkWorld([]), freeLayer, {
      masks: [wideMask, southMask],
    });
    expect(bothSidesPlan.items.some((i) => i.center[1] > 0)).toBe(true);
    expect(bothSidesPlan.items.some((i) => i.center[1] < 0)).toBe(true);
    const bothMat = new THREE.MeshStandardMaterial();
    const bothBundle = buildWorldMeshes(
      mkWorld([]),
      () => bothMat,
      "vi",
      null,
      null,
      bothSidesPlan,
    );
    try {
      const bothBands = bothBundle.layers.buildings
        .getObjectByName("estimated-urban-infill")!
        .getObjectByName("infill-facade-bands:instanced") as THREE.InstancedMesh;
      const matrix = new THREE.Matrix4();
      for (const batch of bothBundle.layers.buildings.getObjectByName("estimated-urban-infill")!
        .children) {
        expect(batch).toBeInstanceOf(THREE.InstancedMesh);
        const mesh = batch as THREE.InstancedMesh;
        const measured = new THREE.Box3();
        const vertex = new THREE.Vector3();
        const positions = mesh.geometry.getAttribute("position");
        for (let index = 0; index < mesh.count; index++) {
          mesh.getMatrixAt(index, matrix);
          for (let i = 0; i < positions.count; i++) {
            measured.expandByPoint(vertex.fromBufferAttribute(positions, i).applyMatrix4(matrix));
          }
        }
        expect(mesh.boundingBox).toEqual(measured);
      }
      const bandMaterial = bothBands.material as THREE.MeshLambertMaterial;
      expect(bandMaterial.polygonOffset).toBe(true);
      expect(bandMaterial.polygonOffsetUnits).toBeLessThan(0);
      const bandPos = new THREE.Vector3();
      const bandMat4 = new THREE.Matrix4();
      let cursor = 0;
      for (const item of bothSidesPlan.items) {
        bothBands.getMatrixAt(cursor, bandMat4);
        bandPos.setFromMatrixPosition(bandMat4);
        const [nx, nz] = item.outwardNormal;
        const [fx, fz] = item.facadeFrontCenter;
        const vertex = new THREE.Vector3();
        const positions = bothBands.geometry.getAttribute("position");
        for (let b = 0; b < item.floors + 1; b++) {
          bothBands.getMatrixAt(cursor++, bandMat4);
          let minOffset = Infinity,
            maxOffset = -Infinity;
          for (let i = 0; i < positions.count; i++) {
            vertex.fromBufferAttribute(positions, i).applyMatrix4(bandMat4);
            const offset = (vertex.x - fx) * nx + (vertex.z - fz) * nz;
            minOffset = Math.min(minOffset, offset);
            maxOffset = Math.max(maxOffset, offset);
          }
          expect(Math.abs(maxOffset)).toBeLessThan(1e-5);
          expect(minOffset).toBeLessThan(-1e-3);
        }
        if (item.center[1] > 0) {
          expect(item.outwardNormal[1]).toBeCloseTo(-1, 6);
          expect(item.facadeFrontCenter[1]).toBeLessThan(item.center[1]);
          expect(bandPos.z).toBeGreaterThan(item.facadeFrontCenter[1]);
        } else {
          expect(item.outwardNormal[1]).toBeCloseTo(1, 6);
          expect(item.facadeFrontCenter[1]).toBeGreaterThan(item.center[1]);
          expect(bandPos.z).toBeLessThan(item.facadeFrontCenter[1]);
        }
      }
      expect(cursor).toBe(bothBands.count);
    } finally {
      bothBundle.dispose();
      bothMat.dispose();
    }

    // Tilted (~27 deg) road: rounding Math.atan2(40, 80) must never make a rendered corner graze an obstacle
    const tiltedRoad: RoadSegment = {
      ...synthRoad,
      localId: "road-tilted-frame-test",
      polylineENU: [
        [0, 0],
        [80, 40],
      ],
    };
    const tiltedMask: UrbanInfillMask = {
      id: "mask-tilted-span",
      sector: "NW_across_cvl",
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [-10, -40],
            [90, 0],
            [90, 80],
            [-10, 40],
            [-10, -40],
          ],
        ],
      },
    };
    const mkTiltedWorld = (buildings: Building[]): WorldData => ({
      ...mkWorld(buildings),
      roads: [tiltedRoad],
    });
    const tiltedBase = planUrbanInfill(mkTiltedWorld([]), freeLayer, { masks: [tiltedMask] });
    const tiltedItem = tiltedBase.items[0]!;
    const mat = new THREE.MeshStandardMaterial();
    const tBundle = buildWorldMeshes(mkTiltedWorld([]), () => mat, "vi", null, null, tiltedBase);
    const tShells = tBundle.layers.buildings
      .getObjectByName("estimated-urban-infill")!
      .getObjectByName("infill-shells:instanced") as THREE.InstancedMesh;
    const tShellPoly = projectInstancedBoxFootprint(tShells, 0);
    tBundle.dispose();
    mat.dispose();

    const projectedCorners = tShellPoly.coordinates[0]!.slice(0, 4);
    for (const pc of projectedCorners) {
      const minDelta = Math.min(
        ...tiltedItem.geometry.coordinates[0]!.slice(0, 4).map((gc) =>
          Math.hypot(pc[0] - gc[0], pc[1] - gc[1]),
        ),
      );
      expect(minDelta).toBeLessThan(1e-4);
    }

    const [tox, toz] = tiltedItem.outwardNormal;
    const tux = Math.cos(tiltedItem.angle);
    const tuz = Math.sin(tiltedItem.angle);
    // Pick the rendered corner furthest along both +along and +outward, then sit just outside the shell inside the padded envelope
    const frontTip = projectedCorners.reduce((best, pt) =>
      (pt[0] - tiltedItem.center[0]) * (tux + tox) + (pt[1] - tiltedItem.center[1]) * (tuz + toz) >
      (best[0] - tiltedItem.center[0]) * (tux + tox) +
        (best[1] - tiltedItem.center[1]) * (tuz + toz)
        ? pt
        : best,
    );
    const ptRel = (along: number, out: number): [number, number] => [
      frontTip[0] + tux * along + tox * out,
      frontTip[1] + tuz * along + toz * out,
    ];
    const cornerBlocker: Building = {
      ...grazingBlocker,
      localId: "tilted-corner-blocker",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            ptRel(-0.08, 0.00005),
            ptRel(0.02, 0.00005),
            ptRel(0.02, 0.05),
            ptRel(-0.08, 0.05),
            ptRel(-0.08, 0.00005),
          ],
        ],
      },
    };
    expect(surfaceIntersects(tShellPoly, cornerBlocker.geometry)).toBe(false);
    const tiltedBlocked = planUrbanInfill(mkTiltedWorld([cornerBlocker]), freeLayer, {
      masks: [tiltedMask],
    });
    expect(tiltedBlocked.items.some((i) => i.localId === tiltedItem.localId)).toBe(false);
  });

  it("rejects infill under low bridges while allowing high viaducts cleanly overhead", () => {
    const surfaceRoad: RoadSegment = {
      localId: "road-surface-under",
      polylineENU: [
        [-60, 0],
        [60, 0],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only", licence: "ODbL-1.0" },
    };
    const testBridgeTemplate: RoadSegment = {
      ...surfaceRoad,
      localId: "road-bridge-span",
      polylineENU: [
        [30, 5],
        [30, 35],
      ],
      elevationLayer: 1,
      structure: "bridge",
    };
    const wideMask: UrbanInfillMask = {
      id: "mask-bridge-span",
      sector: "NW_across_cvl",
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [-45, 5],
            [45, 5],
            [45, 30],
            [-45, 30],
            [-45, 5],
          ],
        ],
      },
    };
    const spanPoly: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [26, 5],
          [34, 5],
          [34, 35],
          [26, 35],
          [26, 5],
        ],
      ],
    };
    const freeLayer = {
      ...HOME_ENRICHMENT!,
      buildingFacts: [],
      generator: {
        ...HOME_ENRICHMENT!.generator,
        homeExclusionRadius: 12,
        homeDominanceRadius: 0,
      },
    };
    const mkWorld = (roads: RoadSegment[]): WorldData => ({
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "bridge-clear-test",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: true,
        chunks: [],
        assetHashes: {},
        licences: ["Synthetic fixture"],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads,
      lots: [],
      buildings: [],
    });

    const baseline = planUrbanInfill(mkWorld([surfaceRoad]), freeLayer, { masks: [wideMask] });
    expect(baseline.items.some((i) => surfaceIntersects(i.geometry, spanPoly))).toBe(true);

    const explicitLowPlan = planUrbanInfill(
      mkWorld([surfaceRoad, { ...testBridgeTemplate, baseElevation: 6 }]),
      freeLayer,
      { masks: [wideMask] },
    );
    expect(explicitLowPlan.items.some((i) => surfaceIntersects(i.geometry, spanPoly))).toBe(false);
    expect(explicitLowPlan.countsByRejection.hitsRoadOrSidewalk).toBeGreaterThan(
      baseline.countsByRejection.hitsRoadOrSidewalk,
    );

    const explicitHighPlan = planUrbanInfill(
      mkWorld([surfaceRoad, { ...testBridgeTemplate, baseElevation: 20 }]),
      freeLayer,
      { masks: [wideMask] },
    );
    expect(explicitHighPlan.items.some((i) => surfaceIntersects(i.geometry, spanPoly))).toBe(true);

    // Bent viaduct arms (both untyped and explicitly tagged bridge) exclude junction hulls uniformly and produce identical low & high infill decisions.
    const hullItem = baseline.items[1] ?? baseline.items[0]!;
    const hb = surfaceBounds(hullItem.geometry);
    const vx = Math.round((hb.minX - 0.5) * 100) / 100;
    const vz = Math.round((hb.minZ - 0.5) * 100) / 100;
    const untypedArmA: RoadSegment = {
      localId: "road-untyped-viaduct-arm-a",
      polylineENU: [
        [vx - 15, vz],
        [vx, vz],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      elevationLayer: 1,
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only", licence: "ODbL-1.0" },
    };
    const untypedArmB: RoadSegment = {
      ...untypedArmA,
      localId: "road-untyped-viaduct-arm-b",
      polylineENU: [
        [vx, vz - 15],
        [vx, vz],
      ],
    };
    const untypedHulls = computeRoadJunctionHulls([untypedArmA, untypedArmB]);
    expect(untypedHulls).toHaveLength(1);
    expect(pointInPolygon([vx + 1, vz + 1], untypedHulls[0]!.polygon)).toBe(true);
    expect(
      computeRoadJunctionHulls([untypedArmA, { ...untypedArmB, structure: "surface" }]),
    ).toHaveLength(0);
    expect(
      computeRoadJunctionHulls([
        { ...untypedArmA, structure: "bridge" },
        { ...untypedArmB, structure: "bridge" },
      ]),
    ).toHaveLength(0);

    const inferredSingleLow = planUrbanInfill(
      mkWorld([
        surfaceRoad,
        { ...untypedArmA, polylineENU: testBridgeTemplate.polylineENU, baseElevation: 6 },
      ]),
      freeLayer,
      { masks: [wideMask] },
    );
    expect(inferredSingleLow.items.map((i) => i.geometry)).toEqual(
      explicitLowPlan.items.map((i) => i.geometry),
    );
    expect(inferredSingleLow.countsByRejection).toEqual(explicitLowPlan.countsByRejection);

    const inferredBentLowPlan = planUrbanInfill(
      mkWorld([
        surfaceRoad,
        { ...untypedArmA, baseElevation: 6 },
        { ...untypedArmB, baseElevation: 6 },
      ]),
      freeLayer,
      { masks: [wideMask] },
    );
    const explicitBentLowPlan = planUrbanInfill(
      mkWorld([
        surfaceRoad,
        { ...untypedArmA, structure: "bridge", baseElevation: 6 },
        { ...untypedArmB, structure: "bridge", baseElevation: 6 },
      ]),
      freeLayer,
      { masks: [wideMask] },
    );
    expect(
      inferredBentLowPlan.items.some((item) =>
        surfaceIntersects(item.geometry, untypedHulls[0]!.polygon),
      ),
    ).toBe(false);
    expect(inferredBentLowPlan.countsByRejection.hitsRoadOrSidewalk).toBeGreaterThan(
      explicitBentLowPlan.countsByRejection.hitsRoadOrSidewalk,
    );

    const inferredHighPlan = planUrbanInfill(
      mkWorld([
        surfaceRoad,
        { ...untypedArmA, baseElevation: 20 },
        { ...untypedArmB, baseElevation: 20 },
      ]),
      freeLayer,
      { masks: [wideMask] },
    );
    const explicitBentHighPlan = planUrbanInfill(
      mkWorld([
        surfaceRoad,
        { ...untypedArmA, structure: "bridge", baseElevation: 20 },
        { ...untypedArmB, structure: "bridge", baseElevation: 20 },
      ]),
      freeLayer,
      { masks: [wideMask] },
    );
    expect(inferredHighPlan.items.map((i) => i.geometry)).toEqual(
      explicitBentHighPlan.items.map((i) => i.geometry),
    );
    expect(inferredHighPlan.countsByRejection).toEqual(explicitBentHighPlan.countsByRejection);

    const underHighHull = inferredHighPlan.items.filter((item) =>
      surfaceIntersects(item.geometry, untypedHulls[0]!.polygon),
    );
    expect(underHighHull.length).toBeGreaterThan(0);
    const highHullEnvelopes = collectInfillClearanceEnvelopes([
      surfaceRoad,
      { ...untypedArmA, baseElevation: 20 },
      { ...untypedArmB, baseElevation: 20 },
    ]);
    expect(highHullEnvelopes.junctionEnvelopes).toHaveLength(0);
    expect(highHullEnvelopes.bridgeEnvelopes.some((br) => br.deckY >= 20)).toBe(true);
    for (const item of underHighHull) {
      expect(
        highHullEnvelopes.bridgeEnvelopes.some(
          (br) => item.heightMetres >= br.deckY - 1.1 && surfaceIntersects(item.geometry, br.poly),
        ),
      ).toBe(false);
    }

    const lowHullEnvelopes = collectInfillClearanceEnvelopes([
      surfaceRoad,
      { ...untypedArmA, baseElevation: 6 },
      { ...untypedArmB, baseElevation: 6 },
    ]);
    expect(
      underHighHull.some((item) =>
        lowHullEnvelopes.bridgeEnvelopes.some(
          (br) => item.heightMetres >= br.deckY - 1.1 && surfaceIntersects(item.geometry, br.poly),
        ),
      ),
    ).toBe(true);
  });

  it("blocks ground-level infill intersecting shallow-tunnel sidewalks while allowing infill above deep tunnels", () => {
    const surfaceRoad: RoadSegment = {
      localId: "road-surface-shallow-check",
      polylineENU: [
        [-60, 0],
        [60, 0],
      ],
      connectorIds: [],
      roadClass: "secondary",
      carriagewayWidth: 8,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only", licence: "ODbL-1.0" },
    };
    const wideMask: UrbanInfillMask = {
      id: "mask-shallow-tunnel-check",
      sector: "NW_across_cvl",
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [-45, 5],
            [45, 5],
            [45, 30],
            [-45, 30],
            [-45, 5],
          ],
        ],
      },
    };
    const freeLayer = {
      ...HOME_ENRICHMENT!,
      buildingFacts: [],
      generator: {
        ...HOME_ENRICHMENT!.generator,
        homeExclusionRadius: 12,
        homeDominanceRadius: 0,
      },
    };
    const mkWorld = (roads: RoadSegment[]): WorldData => ({
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "shallow-tunnel-infill-test",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: true,
        chunks: [],
        assetHashes: {},
        licences: ["Synthetic fixture"],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads,
      lots: [],
      buildings: [],
    });

    const baseline = planUrbanInfill(mkWorld([surfaceRoad]), freeLayer, { masks: [wideMask] });
    const targetItem = baseline.items.find((item) => item.center[0] >= 20 && item.center[1] >= 8)!;
    expect(targetItem).toBeDefined();
    const tb = surfaceBounds(targetItem.geometry);
    const tunnelX = tb.maxX + 4.5;
    const shallowTunnel: RoadSegment = {
      ...surfaceRoad,
      localId: "road-shallow-tunnel",
      polylineENU: [
        [tunnelX, 6],
        [tunnelX, 35],
      ],
      carriagewayWidth: 6,
      sidewalkWidths: [2.5, 2.5],
      elevationLayer: -1,
      structure: "tunnel",
      baseElevation: -0.05,
    };
    const tunnelCarriageway: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [tunnelX - 3, 6],
          [tunnelX + 3, 6],
          [tunnelX + 3, 35],
          [tunnelX - 3, 35],
          [tunnelX - 3, 6],
        ],
      ],
    };
    expect(surfaceIntersects(targetItem.geometry, tunnelCarriageway)).toBe(false);

    const shallowPieces = planStructureSidewalks([surfaceRoad, shallowTunnel]);
    const positiveTunnelSw = shallowPieces.filter(
      (p) => p.roadId === "road-shallow-tunnel" && Math.abs(p.renderY - 0.05) < 1e-6,
    );
    expect(positiveTunnelSw.length).toBeGreaterThan(0);
    expect(positiveTunnelSw.some((p) => surfaceIntersects(targetItem.geometry, p.polygon))).toBe(
      true,
    );

    const shallowEnvelopes = collectInfillClearanceEnvelopes([surfaceRoad, shallowTunnel]);
    expect(shallowEnvelopes.bridgeEnvelopes.some((env) => Math.abs(env.deckY - 0.05) < 1e-6)).toBe(
      true,
    );

    const shallowPlan = planUrbanInfill(mkWorld([surfaceRoad, shallowTunnel]), freeLayer, {
      masks: [wideMask],
    });
    expect(shallowPlan.items.some((i) => i.localId === targetItem.localId)).toBe(false);
    for (const item of shallowPlan.items) {
      for (const sw of positiveTunnelSw) {
        expect(surfaceIntersects(item.geometry, sw.polygon)).toBe(false);
      }
    }

    const deepTunnel: RoadSegment = {
      ...shallowTunnel,
      localId: "road-deep-tunnel",
      baseElevation: -4.5,
    };
    const deepEnvelopes = collectInfillClearanceEnvelopes([surfaceRoad, deepTunnel]);
    expect(deepEnvelopes.bridgeEnvelopes.some((env) => env.deckY < WORLD_GROUND_SURFACE_Y)).toBe(
      false,
    );

    const deepPlan = planUrbanInfill(mkWorld([surfaceRoad, deepTunnel]), freeLayer, {
      masks: [wideMask],
    });
    expect(deepPlan.items.some((i) => i.localId === targetItem.localId)).toBe(true);

    // Sidewalk-free shallow tunnels whose deck sits below ground (-0.05 m or -2.0 m) still extend vehicle headroom above ground and must block colliding infill.
    for (const shallowBaseY of [-0.05, -2.0]) {
      const bareShallowTunnel: RoadSegment = {
        ...surfaceRoad,
        localId: `road-bare-shallow-tunnel-${shallowBaseY}`,
        polylineENU: [
          [targetItem.center[0], 6],
          [targetItem.center[0], 35],
        ],
        carriagewayWidth: 6,
        sidewalkWidths: [0, 0],
        elevationLayer: -1,
        structure: "tunnel",
        baseElevation: shallowBaseY,
      };
      expect(planStructureSidewalks([surfaceRoad, bareShallowTunnel])).toHaveLength(0);
      const bareEnvelopes = collectInfillClearanceEnvelopes([surfaceRoad, bareShallowTunnel]);
      expect(
        bareEnvelopes.bridgeEnvelopes.some(
          (env) => env.deckY < WORLD_GROUND_SURFACE_Y && env.topY > 0,
        ),
      ).toBe(true);
      const barePlan = planUrbanInfill(mkWorld([surfaceRoad, bareShallowTunnel]), freeLayer, {
        masks: [wideMask],
      });
      expect(barePlan.items.some((i) => i.localId === targetItem.localId)).toBe(false);
      for (const item of barePlan.items) {
        for (const br of bareEnvelopes.bridgeEnvelopes) {
          expect(surfaceIntersects(item.geometry, br.poly)).toBe(false);
        }
      }
    }

    const bareDeepTunnel: RoadSegment = {
      ...surfaceRoad,
      localId: "road-bare-deep-tunnel",
      polylineENU: [
        [targetItem.center[0], 6],
        [targetItem.center[0], 35],
      ],
      carriagewayWidth: 6,
      sidewalkWidths: [0, 0],
      elevationLayer: -1,
      structure: "tunnel",
      baseElevation: -4.5,
    };
    expect(collectInfillClearanceEnvelopes([surfaceRoad, bareDeepTunnel]).bridgeEnvelopes).toEqual(
      [],
    );
    const bareDeepPlan = planUrbanInfill(mkWorld([surfaceRoad, bareDeepTunnel]), freeLayer, {
      masks: [wideMask],
    });
    expect(bareDeepPlan.items.some((i) => i.localId === targetItem.localId)).toBe(true);
  });

  it("rejects outer 180-280 m infill candidates that fall inside the 180 m inner radius", () => {
    const innerEdgeWorld: WorldData = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "outer-ring-inner-gate",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: true,
        chunks: [],
        assetHashes: {},
        licences: [],
        sources: [],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads: [
        {
          localId: "sw-inner-road",
          polylineENU: [
            [-50, 146],
            [-10, 146],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: 8,
          sidewalkWidths: [2, 2],
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
      ],
      buildings: [],
      lots: [],
    };
    const plan = planUrbanInfill(innerEdgeWorld, HOME_ENRICHMENT!);
    expect(plan.countsBySector.SW_outer_180_280).toBe(0);
    expect(plan.items.filter((item) => item.sector.endsWith("_outer_180_280"))).toHaveLength(0);
    expect(plan.countsByRejection.outsideMaskOrDisk).toBeGreaterThan(0);

    // Envelope whose corners all lie outside 180 m while its midpoint edge grazes inside 180 m (x=179.99) must also be rejected.
    const edgeMask: UrbanInfillMask = {
      id: "mask-se-edge-check",
      sector: "SE_outer_180_280",
      minRadiusMetres: 180,
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [179.5, -10],
            [220, -10],
            [220, 10],
            [179.5, 10],
            [179.5, -10],
          ],
        ],
      },
    };
    const mkEdgeRoadWorld = (roadX: number): WorldData => ({
      ...innerEdgeWorld,
      roads: [
        {
          ...innerEdgeWorld.roads[0]!,
          localId: `se-edge-${roadX}`,
          polylineENU: [
            [roadX, -4],
            [roadX, 4],
          ],
        },
      ],
    });
    const grazing = planUrbanInfill(mkEdgeRoadWorld(173.79), HOME_ENRICHMENT!, {
      masks: [edgeMask],
    });
    expect(grazing.items).toHaveLength(0);
    expect(grazing.countsByRejection.outsideMaskOrDisk).toBeGreaterThan(0);
    const clear = planUrbanInfill(mkEdgeRoadWorld(174.3), HOME_ENRICHMENT!, { masks: [edgeMask] });
    expect(clear.items.length).toBeGreaterThan(0);
    for (const item of clear.items) {
      expect(minDistanceToPolygon([0, 0], item.geometry)).toBeGreaterThanOrEqual(180);
    }
  });

  it("blocks infill slots overlapping projecting building parts outside the parent footprint", () => {
    const wingPoly: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [220, -4],
          [232, -4],
          [232, 4],
          [220, 4],
          [220, -4],
        ],
      ],
    };
    const wingMask: UrbanInfillMask = {
      id: "mask-se-part-check",
      sector: "SE_outer_180_280",
      minRadiusMetres: 180,
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [216, -24],
            [244, -24],
            [244, 24],
            [216, 24],
            [216, -24],
          ],
        ],
      },
    };
    const worldWithProjectingPart: WorldData = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "infill-projecting-part",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: true,
        chunks: [],
        assetHashes: {},
        licences: [],
        sources: [],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads: [
        {
          localId: "se-part-road",
          polylineENU: [
            [210, -22],
            [210, 22],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: 8,
          sidewalkWidths: [2, 2],
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
      ],
      buildings: [
        {
          localId: "parent-clear-with-wing",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [245, -4],
                [255, -4],
                [255, 4],
                [245, 4],
                [245, -4],
              ],
            ],
          },
          footprintKind: "footprint",
          wallHeight: 8,
          roofType: "flat",
          provenance: { source: "synthetic", quality: "synthetic" },
          parts: [
            {
              localId: "projecting-ground-wing",
              geometry: wingPoly,
              baseElevation: 0,
              wallHeight: 4,
              roofType: "flat",
              provenance: { source: "synthetic", quality: "synthetic" },
            },
          ],
        },
      ],
      lots: [],
    };
    const plan = planUrbanInfill(worldWithProjectingPart, HOME_ENRICHMENT!, { masks: [wingMask] });
    expect(plan.items.length).toBeGreaterThan(0);
    expect(plan.countsByRejection.hitsBuildingOrLot).toBeGreaterThan(0);

    const mats = new Map<string, THREE.MeshStandardMaterial>();
    const matFactory = (c: string, r = 0.82, m = 0) => {
      const k = `${c}:${r}:${m}`;
      let mat = mats.get(k);
      if (!mat) {
        mat = new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: m });
        mats.set(k, mat);
      }
      return mat;
    };
    const bundle = buildWorldMeshes(
      { ...worldWithProjectingPart, buildings: [] },
      matFactory,
      "en",
      undefined,
      undefined,
      plan,
    );
    try {
      const infillGroup = bundle.layers.buildings.getObjectByName("estimated-urban-infill");
      expect(infillGroup).toBeTruthy();
      const shellsMesh = infillGroup!.getObjectByName(
        "infill-shells:instanced",
      ) as THREE.InstancedMesh;
      const bandsMesh = infillGroup!.getObjectByName(
        "infill-facade-bands:instanced",
      ) as THREE.InstancedMesh;
      expect(shellsMesh.count).toBe(plan.items.length);
      expect(bandsMesh.count).toBeGreaterThan(0);
      for (let i = 0; i < shellsMesh.count; i += 1) {
        expect(surfaceIntersects(projectInstancedBoxFootprint(shellsMesh, i), wingPoly)).toBe(
          false,
        );
      }
      for (let i = 0; i < bandsMesh.count; i += 1) {
        expect(surfaceIntersects(projectInstancedBoxFootprint(bandsMesh, i), wingPoly)).toBe(false);
      }
    } finally {
      bundle.dispose();
      mats.forEach((m) => m.dispose());
    }
  });

  it("blocks infill slots intersecting protruding boxes from planMassingFacades outside canonical building footprints", () => {
    const facadeMask: UrbanInfillMask = {
      id: "mask-facade-slot",
      sector: "SE_outer_180_280",
      minRadiusMetres: 180,
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [200, -23],
            [208, -23],
            [208, 0],
            [200, 0],
            [200, -23],
          ],
        ],
      },
    };
    const clearNeighborMask: UrbanInfillMask = {
      id: "mask-clear-neighbor",
      sector: "SE_outer_180_280",
      minRadiusMetres: 180,
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [218, -23],
            [228, -23],
            [228, 0],
            [218, 0],
            [218, -23],
          ],
        ],
      },
    };
    const existingBuildingPoly: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [205.81, -16],
          [213.81, -16],
          [213.81, -2],
          [205.81, -2],
          [205.81, -16],
        ],
      ],
    };
    const worldWithFacadeProtrusion: WorldData = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "infill-facade-protrusion",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: false,
        chunks: [],
        assetHashes: {},
        licences: [],
        sources: [],
        coverage: { quality: "source_only", sourceCount: 1 },
      },
      roads: [
        {
          localId: "infill-ew-road",
          polylineENU: [
            [200, -28],
            [245, -28],
          ],
          connectorIds: [],
          roadClass: "secondary",
          carriagewayWidth: 8,
          sidewalkWidths: [2, 2],
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
        {
          localId: "facade-ns-road",
          polylineENU: [
            [196, -34],
            [196, 20],
          ],
          connectorIds: [],
          roadClass: "primary",
          carriagewayWidth: 6,
          sidewalkWidths: [0, 0],
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: { source: "synthetic", quality: "synthetic" },
        },
      ],
      buildings: [
        {
          localId: "existing-with-balcony",
          geometry: existingBuildingPoly,
          footprintKind: "footprint",
          wallHeight: 0,
          roofType: "unknown",
          provenance: { source: "osm", quality: "source_only" },
        },
      ],
      lots: [],
    };
    const noFacadeLayer = {
      ...HOME_ENRICHMENT!,
      generator: {
        ...HOME_ENRICHMENT!.generator,
        massing: {
          ...HOME_ENRICHMENT!.generator.massing,
          balconyProbability: 0,
          shopProbabilityOnPrimary: 0,
          levelsWeights: [0, 0, 1, 0] as [number, number, number, number],
        },
      },
    };
    const facadeEnabledLayer = {
      ...HOME_ENRICHMENT!,
      generator: {
        ...HOME_ENRICHMENT!.generator,
        massing: {
          ...HOME_ENRICHMENT!.generator.massing,
          balconyProbability: 1,
          shopProbabilityOnPrimary: 0,
          levelsWeights: [0, 0, 1, 0] as [number, number, number, number],
        },
      },
    };

    const baselineClear = planUrbanInfill(worldWithFacadeProtrusion, noFacadeLayer, {
      masks: [facadeMask],
    });
    expect(baselineClear.items).toHaveLength(1);
    const baselineEnvelope = infillItemFrame(baselineClear.items[0]!).envelopePoly;
    expect(surfaceIntersects(baselineEnvelope, existingBuildingPoly)).toBe(false);

    const blockedOnly = planUrbanInfill(worldWithFacadeProtrusion, facadeEnabledLayer, {
      masks: [facadeMask],
    });
    expect(blockedOnly.items).toHaveLength(0);
    expect(blockedOnly.countsByRejection.hitsBuildingOrLot).toBeGreaterThan(0);

    const massingPlan = planMassing(worldWithFacadeProtrusion, facadeEnabledLayer);
    const facadePlan = planMassingFacades(
      worldWithFacadeProtrusion,
      facadeEnabledLayer,
      massingPlan,
    );
    const partialPlan = planUrbanInfill(worldWithFacadeProtrusion, facadeEnabledLayer, {
      masks: [facadeMask, clearNeighborMask],
    });
    expect(partialPlan.items.map((item) => item.localId)).not.toContain(
      baselineClear.items[0]!.localId,
    );
    expect(partialPlan.items.length).toBeGreaterThan(0);

    const mats = new Map<string, THREE.MeshStandardMaterial>();
    const matFactory = (c: string, r = 0.82, m = 0) => {
      const k = `${c}:${r}:${m}`;
      let mat = mats.get(k);
      if (!mat) {
        mat = new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: m });
        mats.set(k, mat);
      }
      return mat;
    };
    const bundle = buildWorldMeshes(
      worldWithFacadeProtrusion,
      matFactory,
      "en",
      massingPlan,
      facadePlan,
      partialPlan,
    );
    try {
      const facadesMesh = bundle.layers.buildings.getObjectByName("estimated-facades:instanced") as
        THREE.InstancedMesh | undefined;
      expect(facadesMesh).toBeInstanceOf(THREE.InstancedMesh);
      const projectedFacades = Array.from({ length: facadesMesh!.count }, (_, idx) =>
        projectInstancedBoxFootprint(facadesMesh!, idx),
      );
      expect(projectedFacades.some((fp) => surfaceIntersects(baselineEnvelope, fp))).toBe(true);

      const infillGroup = bundle.layers.buildings.getObjectByName("estimated-urban-infill");
      expect(infillGroup).toBeTruthy();
      const shellsMesh = infillGroup!.getObjectByName(
        "infill-shells:instanced",
      ) as THREE.InstancedMesh;
      const bandsMesh = infillGroup!.getObjectByName(
        "infill-facade-bands:instanced",
      ) as THREE.InstancedMesh;
      for (const fp of projectedFacades) {
        for (let i = 0; i < shellsMesh.count; i += 1) {
          expect(surfaceIntersects(projectInstancedBoxFootprint(shellsMesh, i), fp)).toBe(false);
        }
        for (let i = 0; i < bandsMesh.count; i += 1) {
          expect(surfaceIntersects(projectInstancedBoxFootprint(bandsMesh, i), fp)).toBe(false);
        }
      }
    } finally {
      bundle.dispose();
      mats.forEach((m) => m.dispose());
    }
  });

  it("blocks infill overlapping split bridge strips across folded miters", () => {
    const foldedBridge: RoadSegment = {
      localId: "folded-bridge",
      polylineENU: [
        [-20, 0],
        [0, 0],
        [-10, 1],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 4,
      sidewalkWidths: [5, 0],
      elevationLayer: 1,
      structure: "bridge",
      direction: "both",
      surface: "asphalt",
      baseElevation: 4.5,
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const frontageRoad: RoadSegment = {
      localId: "frontage-road",
      polylineENU: [
        [-20, 18.6],
        [-10, 18.6],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 6,
      sidewalkWidths: [0, 0],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "synthetic", quality: "synthetic" },
    };
    const slotMask: UrbanInfillMask = {
      id: "mask-folded-bridge-slot",
      sector: "NW_across_cvl",
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [-21, -2],
            [-11, -2],
            [-11, 16],
            [-21, 16],
            [-21, -2],
          ],
        ],
      },
    };
    const baseWorld: WorldData = {
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "infill-folded-bridge",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: false,
        chunks: [],
        assetHashes: {},
        licences: [],
        sources: [],
        coverage: { quality: "synthetic", sourceCount: 1 },
      },
      roads: [frontageRoad],
      buildings: [],
      lots: [],
    };

    const baseline = planUrbanInfill(baseWorld, HOME_ENRICHMENT, {
      masks: [slotMask],
      facadePlan: null,
    });
    expect(baseline.items).toHaveLength(1);
    expect(pointInPolygon([-16, 1.2], infillItemFrame(baseline.items[0]!).envelopePoly)).toBe(true);

    const bridgeWorld: WorldData = { ...baseWorld, roads: [frontageRoad, foldedBridge] };
    const mats = new Map<string, THREE.MeshStandardMaterial>();
    const matFactory = (color: string, roughness = 0.82, metalness = 0) => {
      const key = `${color}:${roughness}:${metalness}`;
      let mat = mats.get(key);
      if (!mat) {
        mat = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        mats.set(key, mat);
      }
      return mat;
    };
    const bundle = buildWorldMeshes(bridgeWorld, matFactory, "en");
    try {
      const roadObj = bundle.layers.roads.getObjectByName("road:folded-bridge");
      expect(roadObj).toBeTruthy();
      const bridgeTriangles: PolygonGeometry[] = [];
      roadObj!.traverse((child) => {
        if (!(child instanceof THREE.Mesh)) return;
        const pos = child.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
        if (!pos) return;
        for (let i = 0; i + 2 < pos.count; i += 3) {
          const ring: [number, number][] = [
            [pos.getX(i), pos.getZ(i)],
            [pos.getX(i + 1), pos.getZ(i + 1)],
            [pos.getX(i + 2), pos.getZ(i + 2)],
            [pos.getX(i), pos.getZ(i)],
          ];
          const area = signedRingArea(ring);
          if (Math.abs(area) <= 1e-8) continue;
          bridgeTriangles.push({
            type: "Polygon",
            coordinates: [area < 0 ? [...ring].reverse() : ring],
          });
        }
      });
      expect(bridgeTriangles.some((tri) => pointInPolygon([-16, 1.2], tri))).toBe(true);
    } finally {
      bundle.dispose();
      mats.forEach((m) => m.dispose());
    }

    const withBridge = planUrbanInfill(bridgeWorld, HOME_ENRICHMENT, {
      masks: [slotMask],
      facadePlan: null,
    });
    expect(withBridge.items).toHaveLength(0);
    expect(withBridge.countsByRejection.hitsRoadOrSidewalk).toBe(1);
  });

  it("blocks urban infill over rendered procedural massing footprints of unknown-height parents with partial parts", () => {
    const synthRoad: RoadSegment = {
      localId: "road-massing-parent-test",
      polylineENU: [
        [-45, 0],
        [45, 0],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 7,
      sidewalkWidths: [1.5, 1.5],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      baseElevation: 0.02,
      provenance: { source: "osm", quality: "source_only" },
    };
    const wideMask: UrbanInfillMask = {
      id: "mask-unknown-partial-part-massing",
      sector: "NW_across_cvl",
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [-45, 5],
            [45, 5],
            [45, 30],
            [-45, 30],
            [-45, 5],
          ],
        ],
      },
    };
    const freeLayer = {
      ...HOME_ENRICHMENT!,
      buildingFacts: [],
      generator: { ...HOME_ENRICHMENT!.generator, homeDominanceRadius: 0 },
    };
    const mkRealWorld = (buildings: Building[]): WorldData => ({
      manifest: {
        schemaVersion: "1.0",
        datasetRevision: "infill-partial-part-massing",
        units: "metres",
        frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
        isSynthetic: false,
        chunks: [],
        assetHashes: {},
        licences: ["ODbL-1.0"],
        coverage: { quality: "source_only", sourceCount: 1 },
      },
      roads: [synthRoad],
      lots: [],
      buildings,
    });

    const baseline = planUrbanInfill(mkRealWorld([]), freeLayer, {
      masks: [wideMask],
      facadePlan: null,
    });
    const target = baseline.items.find((i) => i.facadeFrontCenter[0] > 22)!;
    const tb = surfaceBounds(target.geometry);
    const parentGeom: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [tb.minX - 6, tb.minZ],
          [tb.maxX + 1, tb.minZ],
          [tb.maxX + 1, tb.maxZ + 2],
          [tb.minX - 6, tb.maxZ + 2],
          [tb.minX - 6, tb.minZ],
        ],
      ],
    };
    const smallWing: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [tb.minX - 6, tb.minZ],
          [tb.minX - 4, tb.minZ],
          [tb.minX - 4, tb.minZ + 2],
          [tb.minX - 6, tb.minZ + 2],
          [tb.minX - 6, tb.minZ],
        ],
      ],
    };
    const unknownParentWithSmallWing: Building = {
      localId: "unknown-parent-partial-part",
      geometry: parentGeom,
      footprintKind: "footprint",
      wallHeight: 0,
      roofType: "unknown",
      provenance: { source: "osm", quality: "source_only" },
      attributes: { wallHeight: { source: "osm", quality: "unknown" } },
      parts: [
        {
          localId: "tiny-wing",
          geometry: smallWing,
          wallHeight: 8,
          roofType: "flat",
          provenance: { source: "osm", quality: "source_only" },
          attributes: { wallHeight: { source: "osm", quality: "source_only" } },
        },
      ],
    };

    const withMassingWorld = mkRealWorld([unknownParentWithSmallWing]);
    const massing = planMassing(withMassingWorld, freeLayer);
    expect(
      massing.items.some((m) => m.sourceBuildingId === unknownParentWithSmallWing.localId),
    ).toBe(true);
    const blocked = planUrbanInfill(withMassingWorld, freeLayer, {
      masks: [wideMask],
      facadePlan: null,
    });
    const renderedMassingFootprint = massing.items.find(
      (m) => m.sourceBuildingId === unknownParentWithSmallWing.localId,
    )!.footprint;
    expect(
      blocked.items.some((item) => surfaceIntersects(item.geometry, renderedMassingFootprint)),
    ).toBe(false);
    expect(blocked.items.some((item) => item.localId === target.localId)).toBe(false);
    expect(blocked.countsByRejection.hitsBuildingOrLot).toBeGreaterThan(0);
  });

  describe("walker clearance from infill", () => {
    const walkerKinds: readonly LifeKind[] = ["pedestrian", "vendor", "dog", "cat", "chicken"];
    const makeClearanceCheck = (
      targetWorld: WorldData,
      plan: ReturnType<typeof planUrbanInfill>,
    ) => {
      const graph = buildLifeGraph(targetWorld);
      const routing = buildRoutingNetwork(
        graph,
        createWorldSafePose(targetWorld, null),
        null,
        targetWorld,
      );
      const nearby = new SpatialGrid<{
        frame: ReturnType<typeof infillItemFrame>;
        bounds: ReturnType<typeof surfaceBounds>;
      }>();
      const maxRadius = Math.max(
        ...walkerKinds.map((kind) =>
          Math.hypot(LIFE_DIMENSIONS[kind].halfLength, LIFE_DIMENSIONS[kind].halfWidth),
        ),
      );
      for (const item of plan.items) {
        const frame = infillItemFrame(item);
        const { minX, minZ, maxX, maxZ } = surfaceBounds(frame.envelopePoly);
        const bounds = {
          minX: minX - maxRadius,
          minZ: minZ - maxRadius,
          maxX: maxX + maxRadius,
          maxZ: maxZ + maxRadius,
        };
        nearby.insert(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ, { frame, bounds });
      }
      const pose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
      return (kind: LifeKind) => {
        let samples = 0;
        const checkChain = (
          pieces: ReturnType<typeof routing.forKind>["lanes"][number]["pieces"],
          startS: number,
          endS: number,
          halfLength: number,
          halfWidth: number,
        ) => {
          for (let s = startS; s <= endS; s += 0.25) {
            samplePieceChain(pieces, Math.min(s, endS), pose);
            samples++;
            for (const { frame, bounds } of nearby.queryPoint([pose.x, pose.z])) {
              if (
                pose.x < bounds.minX ||
                pose.x > bounds.maxX ||
                pose.z < bounds.minZ ||
                pose.z > bounds.maxZ
              )
                continue;
              if (
                orientedBoxOverlapsPolygon(
                  pose.x,
                  pose.z,
                  pose.angle,
                  halfLength,
                  halfWidth,
                  frame.envelopePoly.coordinates,
                )
              )
                throw new Error(`Walker footprint intersects infill: ${kind}, distance ${s}`);
            }
          }
        };

        const dims = LIFE_DIMENSIONS[kind];
        const kr = routing.forKind(kind);
        for (let dId = 0; dId < kr.lanes.length; dId += 1) {
          if (!kr.suitableDir[dId]) continue;
          const lane = kr.lanes[dId]!;
          checkChain(
            lane.pieces,
            lane.trimStart,
            lane.length - lane.trimEnd,
            dims.halfLength,
            dims.halfWidth,
          );
          for (const link of kr.transitions[dId] ?? []) {
            const conn = routing.connectors[link.connectorId]!;
            checkChain(conn.pieces, 0, conn.length, dims.halfLength, dims.halfWidth);
          }
        }
        return samples;
      };
    };

    describe("canonical neighborhood", () => {
      let checkCanonical: ReturnType<typeof makeClearanceCheck>;
      beforeAll(() => {
        getCachedRaisedSidewalkElevationIndex(HOME_NEIGHBORHOOD);
        checkCanonical = makeClearanceCheck(
          HOME_NEIGHBORHOOD,
          planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!),
        );
      });

      it.each(walkerKinds)("keeps every canonical %s lane and connector clear", (kind) => {
        expect(checkCanonical(kind)).toBeGreaterThan(0);
      });
    });

    it("reserves walker corridors beside surface roads even when sidewalkWidths is zero", () => {
      const zeroSidewalkRoad: RoadSegment = {
        localId: "zero-sw-straight",
        polylineENU: [
          [-160, -40],
          [-60, -40],
        ],
        connectorIds: [],
        roadClass: "service",
        carriagewayWidth: 4,
        sidewalkWidths: [0, 0],
        elevationLayer: 0,
        structure: "surface",
        direction: "both",
        surface: "asphalt",
        provenance: { source: "osm", quality: "source_only" },
        attributes: {
          sidewalkWidths: { source: "osm", quality: "source_only" },
        },
      };
      const synthWorld: WorldData = {
        manifest: {
          schemaVersion: "1.0",
          datasetRevision: "zero-sidewalk-infill-test",
          units: "metres",
          frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
          isSynthetic: false,
          chunks: [],
          assetHashes: {},
          licences: ["ODbL-1.0"],
          coverage: { quality: "source_only", sourceCount: 1 },
        },
        roads: [zeroSidewalkRoad],
        lots: [],
        buildings: [],
      };
      const mask: UrbanInfillMask = {
        id: "mask-zero-sw",
        sector: "NW_across_cvl",
        polygon: {
          type: "Polygon",
          coordinates: [
            [
              [-160, -70],
              [-60, -70],
              [-60, -10],
              [-160, -10],
              [-160, -70],
            ],
          ],
        },
      };
      const synthInfill = planUrbanInfill(synthWorld, HOME_ENRICHMENT!, {
        masks: [mask],
        facadePlan: null,
      });
      expect(synthInfill.items.length).toBeGreaterThan(0);
      for (const item of synthInfill.items) {
        expect(Math.abs(item.facadeFrontCenter[1] - -40)).toBeGreaterThanOrEqual(
          2 + 1.25 + LIFE_DIMENSIONS.pedestrian.halfWidth + 0.25 - 1e-3,
        );
      }
      const check = makeClearanceCheck(synthWorld, synthInfill);
      for (const kind of walkerKinds) check(kind);
    });
  });
});
