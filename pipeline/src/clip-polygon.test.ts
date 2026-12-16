import { expect, test } from "bun:test";
import {
  polygonMinLocalNeck,
  polygonMinOrientedWidth,
  polygonsOf,
  ringWithoutClosure,
  surfaceArea,
  surfaceIntersectionArea,
  validateSurfaceGeometry,
} from "../../src/world/geometry";
import type { PolygonGeometry, Position2, SurfaceGeometry } from "../../src/world/schema";
import {
  expandConvexPolygon,
  hasValidSurfaceTopology,
  subtractConvexBlockers,
} from "./clip-polygon";

function rect(x0: number, z0: number, x1: number, z1: number): PolygonGeometry {
  return {
    type: "Polygon",
    coordinates: [
      [
        [x0, z0],
        [x1, z0],
        [x1, z1],
        [x0, z1],
        [x0, z0],
      ],
    ],
  };
}

function rectOpen(x0: number, z0: number, x1: number, z1: number): Position2[] {
  return [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ];
}

test("expandConvexPolygon expands rectangles uniformly and bevel-caps sharp wedge miters", () => {
  const expandedRect = expandConvexPolygon(rectOpen(0, 0, 4, 2), 0.1);
  expect(expandedRect.length).toBe(4);
  expect(Math.min(...expandedRect.map((p) => p[0]))).toBeCloseTo(-0.1, 6);
  expect(Math.max(...expandedRect.map((p) => p[0]))).toBeCloseTo(4.1, 6);
  expect(Math.min(...expandedRect.map((p) => p[1]))).toBeCloseTo(-0.1, 6);
  expect(Math.max(...expandedRect.map((p) => p[1]))).toBeCloseTo(2.1, 6);

  const sharpWedge: Position2[] = [
    [0, 0],
    [20, 0],
    [20, 0.2],
  ];
  const expandedWedge = expandConvexPolygon(sharpWedge, 0.05);
  expect(expandedWedge.length).toBeGreaterThanOrEqual(4);
  // Bevel-capped sharp tip at (0,0) stays within sqrt(2) * margin (~0.071 m), never spiking metres away.
  const minX = Math.min(...expandedWedge.map((p) => p[0]));
  expect(minX).toBeGreaterThan(-0.1);
  expect(minX).toBeLessThan(-0.049);
});

test("hasValidSurfaceTopology rejects pinched diamond holes and holes sharing an outer edge", () => {
  const pinchedDiamondHole: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [-4, -4],
        [4, -4],
        [4, 4],
        [-4, 4],
        [-4, -4],
      ],
      [
        [0, -4],
        [-2, 0],
        [0, 4],
        [2, 0],
        [0, -4],
      ],
    ],
  };
  expect(validateSurfaceGeometry(pinchedDiamondHole)).toEqual([]);
  expect(hasValidSurfaceTopology(pinchedDiamondHole)).toBe(false);

  const sharedEdgeHole: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0],
      ],
      [
        [2, 0],
        [2, 4],
        [6, 4],
        [6, 0],
        [2, 0],
      ],
    ],
  };
  expect(validateSurfaceGeometry(sharedEdgeHole)).toEqual([]);
  expect(hasValidSurfaceTopology(sharedEdgeHole)).toBe(false);

  const validCourtyard: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0],
      ],
      [
        [3, 3],
        [3, 7],
        [7, 7],
        [7, 3],
        [3, 3],
      ],
    ],
  };
  expect(hasValidSurfaceTopology(validCourtyard)).toBe(true);
});

test("subtractConvexBlockers clips concave L and U footprints while keeping exact original vertices", () => {
  const unrounded = 0.123456789;
  const lShape: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [unrounded, unrounded],
        [10 + unrounded, unrounded],
        [10 + unrounded, 4 + unrounded],
        [4 + unrounded, 4 + unrounded],
        [4 + unrounded, 10 + unrounded],
        [unrounded, 10 + unrounded],
        [unrounded, unrounded],
      ],
    ],
  };
  const blocker = rectOpen(7, -1, 12, 5);
  const result = subtractConvexBlockers(lShape, [blocker]);
  expect(result).not.toBe(null);
  expect(result!.geometry.type).toBe("Polygon");
  expect(validateSurfaceGeometry(result!.geometry)).toEqual([]);
  expect(hasValidSurfaceTopology(result!.geometry)).toBe(true);
  expect(result!.keptArea).toBeCloseTo(64 - 4 * (10 + unrounded - 7), 2);
  expect(surfaceIntersectionArea(result!.geometry, rect(7, -1, 12, 5))).toBeLessThan(1e-4);

  const outPts = ringWithoutClosure(polygonsOf(result!.geometry)[0]!.coordinates[0]!);
  expect(outPts.some(([x, z]) => x === unrounded && z === unrounded)).toBe(true);
  expect(outPts.some(([x, z]) => x === unrounded && z === 10 + unrounded)).toBe(true);

  const uShape: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [12, 0],
        [12, 10],
        [9, 10],
        [9, 3],
        [3, 3],
        [3, 10],
        [0, 10],
        [0, 0],
      ],
    ],
  };
  const uClipped = subtractConvexBlockers(uShape, [rectOpen(-1, -1, 13, 1)]);
  expect(uClipped).not.toBe(null);
  expect(validateSurfaceGeometry(uClipped!.geometry)).toEqual([]);
  expect(uClipped!.keptArea).toBeCloseTo(78 - 12, 2);
});

test("subtractConvexBlockers splits into a canonical MultiPolygon independent of cutter order", () => {
  const wide = rect(0, 0, 14, 6);
  const cuttersA = [rectOpen(5, -1, 7, 7), rectOpen(11, -1, 12, 7)];
  const cuttersB = [cuttersA[1]!, cuttersA[0]!];
  const resA = subtractConvexBlockers(wide, cuttersA, { minComponentArea: 1 });
  const resB = subtractConvexBlockers(wide, cuttersB, { minComponentArea: 1 });
  expect(resA).not.toBe(null);
  expect(resB).not.toBe(null);
  expect(resA!.geometry.type).toBe("MultiPolygon");
  expect(polygonsOf(resA!.geometry)).toHaveLength(3);
  expect(JSON.stringify(resA!.geometry)).toBe(JSON.stringify(resB!.geometry));
  expect(validateSurfaceGeometry(resA!.geometry)).toEqual([]);
  expect(hasValidSurfaceTopology(resA!.geometry)).toBe(true);
});

test("subtractConvexBlockers preserves courtyard holes and resolves pinch-vertex splits", () => {
  const courtyard: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [14, 0],
        [14, 12],
        [0, 12],
        [0, 0],
      ],
      [
        [4, 4],
        [4, 8],
        [10, 8],
        [10, 4],
        [4, 4],
      ],
    ],
  };
  const trimmed = subtractConvexBlockers(courtyard, [rectOpen(12, -1, 16, 13)]);
  expect(trimmed).not.toBe(null);
  expect(trimmed!.geometry.type).toBe("Polygon");
  const poly = polygonsOf(trimmed!.geometry)[0]!;
  expect(poly.coordinates).toHaveLength(2);
  expect(trimmed!.keptArea).toBeCloseTo(12 * 12 - 24, 2);
  expect(hasValidSurfaceTopology(trimmed!.geometry)).toBe(true);

  const pinchSplit = subtractConvexBlockers(
    rect(0, 0, 10, 10),
    [rectOpen(0, 0, 5, 5), rectOpen(5, 5, 10, 10)],
    { minComponentArea: 1 },
  );
  expect(pinchSplit).not.toBe(null);
  expect(pinchSplit!.geometry.type).toBe("MultiPolygon");
  expect(polygonsOf(pinchSplit!.geometry)).toHaveLength(2);
  expect(pinchSplit!.keptArea).toBeCloseTo(50, 2);
  expect(validateSurfaceGeometry(pinchSplit!.geometry)).toEqual([]);
  expect(hasValidSurfaceTopology(pinchSplit!.geometry)).toBe(true);
});

test("subtractConvexBlockers rejects razor-thin slivers and dumbbell necks", () => {
  const razorSliver = subtractConvexBlockers(rect(0, 0, 10, 10), [rectOpen(1.5, -1, 11, 11)], {
    minComponentArea: 14,
    minComponentWidth: 1.8,
    minComponentNeck: 0.5,
  });
  expect(razorSliver).toBe(null);

  const dumbbell: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [6, 0],
        [6, 2.85],
        [8, 2.85],
        [8, 0],
        [14, 0],
        [14, 6],
        [8, 6],
        [8, 3.15],
        [6, 3.15],
        [6, 6],
        [0, 6],
        [0, 0],
      ],
    ],
  };
  expect(polygonMinOrientedWidth(dumbbell)).toBeCloseTo(6, 3);
  expect(polygonMinLocalNeck(dumbbell)).toBeCloseTo(0.3, 3);
  const dumbbellClipped = subtractConvexBlockers(dumbbell, [rectOpen(13, -1, 15, 7)], {
    minComponentArea: 14,
    minComponentWidth: 1.8,
    minComponentNeck: 0.5,
  });
  expect(dumbbellClipped).toBe(null);

  const uSlot: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [8.3, 0],
        [8.3, 10],
        [4.3, 10],
        [4.3, 4],
        [4.0, 4],
        [4.0, 10],
        [0, 10],
        [0, 0],
      ],
    ],
  };
  expect(polygonMinLocalNeck(uSlot)).toBeGreaterThanOrEqual(3.99);
  const validSurface: SurfaceGeometry = rect(0, 0, 6, 8);
  const validClip = subtractConvexBlockers(validSurface, [rectOpen(4, -1, 7, 9)], {
    minComponentArea: 14,
    minComponentWidth: 1.8,
    minComponentNeck: 0.5,
  });
  expect(validClip).not.toBe(null);
  expect(surfaceArea(validClip!.geometry)).toBeCloseTo(32, 2);
});

test("subtractConvexBlockers handles angled diagonal cuts with expanded blockers and post-snap clearance", () => {
  const rot = (x: number, z: number): Position2 => {
    const c = Math.cos(0.47);
    const s = Math.sin(0.47);
    return [x * c - z * s, x * s + z * c];
  };
  const lPts = [rot(0, 0), rot(10, 0), rot(10, 4), rot(4, 4), rot(4, 10), rot(0, 10)];
  const subject: PolygonGeometry = { type: "Polygon", coordinates: [[...lPts, lPts[0]!]] };
  const rawRoad = [rot(7.5, -2), rot(12, -2), rot(12, 6), rot(7.5, 6)];
  const expandedRoad = expandConvexPolygon(rawRoad, 0.05);
  const clipped = subtractConvexBlockers(subject, [expandedRoad], {
    rawBlockers: [rawRoad],
    minComponentArea: 14,
    minComponentWidth: 1.8,
    minComponentNeck: 0.5,
  });
  expect(clipped).not.toBe(null);
  expect(validateSurfaceGeometry(clipped!.geometry)).toEqual([]);
  expect(hasValidSurfaceTopology(clipped!.geometry)).toBe(true);
  expect(
    surfaceIntersectionArea(clipped!.geometry, {
      type: "Polygon",
      coordinates: [[...rawRoad, rawRoad[0]!]],
    }),
  ).toBeLessThan(1e-4);
  expect(clipped!.keptArea + clipped!.cutArea + clipped!.droppedArea).toBeCloseTo(
    clipped!.originalArea,
    1,
  );
});

test("subtractConvexBlockers preserves interior holes with 1 cm obstacle chamfers", () => {
  const subject = rect(0, 0, 10, 10);
  const chamferedObstacle: Position2[] = [
    [4.01, 4],
    [6, 4],
    [6, 6],
    [4, 6],
    [4, 4.01],
  ];
  const clipped = subtractConvexBlockers(subject, [chamferedObstacle]);
  expect(clipped).not.toBe(null);
  expect(validateSurfaceGeometry(clipped!.geometry)).toEqual([]);
  expect(hasValidSurfaceTopology(clipped!.geometry)).toBe(true);
  expect(clipped!.geometry.type).toBe("Polygon");
  expect(clipped!.geometry.coordinates).toHaveLength(2);
  expect(surfaceArea(clipped!.geometry)).toBeCloseTo(96.00005, 4);
  expect(
    surfaceIntersectionArea(clipped!.geometry, {
      type: "Polygon",
      coordinates: [[...chamferedObstacle, chamferedObstacle[0]!]],
    }),
  ).toBeLessThan(1e-4);

  const fourCornerChamfer: Position2[] = [
    [4.01, 4],
    [5.99, 4],
    [6, 4.01],
    [6, 5.99],
    [5.99, 6],
    [4.01, 6],
    [4, 5.99],
    [4, 4.01],
  ];
  const clippedMulti = subtractConvexBlockers(subject, [fourCornerChamfer]);
  expect(clippedMulti).not.toBe(null);
  expect(validateSurfaceGeometry(clippedMulti!.geometry)).toEqual([]);
  expect(hasValidSurfaceTopology(clippedMulti!.geometry)).toBe(true);
  expect(surfaceArea(clippedMulti!.geometry)).toBeCloseTo(96.0002, 4);
  expect(
    surfaceIntersectionArea(clippedMulti!.geometry, {
      type: "Polygon",
      coordinates: [[...fourCornerChamfer, fourCornerChamfer[0]!]],
    }),
  ).toBeLessThan(1e-4);
});

test("subtractConvexBlockers preserves aggregate area conservation across curved multi-facet blockers", () => {
  const subject = rect(0, 0, 5, 5);
  const disk = (cx: number, cz: number, radius: number, segments: number): Position2[] =>
    Array.from({ length: segments }, (_, i) => {
      const a = (i / segments) * Math.PI * 2;
      return [cx + Math.cos(a) * radius, cz + Math.sin(a) * radius];
    });
  const rawBlockers = [
    disk(2.5, 6.2, 1.5, 24),
    disk(2.5, -1.2, 1.5, 24),
    disk(-1.2, 2.5, 1.5, 24),
    disk(6.2, 2.5, 1.5, 24),
  ];
  const expandedBlockers = rawBlockers.map((blocker) => expandConvexPolygon(blocker, 0.05));
  const clipped = subtractConvexBlockers(subject, expandedBlockers, { rawBlockers });
  expect(clipped).not.toBe(null);
  expect(validateSurfaceGeometry(clipped!.geometry)).toEqual([]);
  expect(hasValidSurfaceTopology(clipped!.geometry)).toBe(true);
  const tol = Math.max(0.02, clipped!.originalArea * 1e-3);
  expect(
    Math.abs(clipped!.originalArea - (clipped!.keptArea + clipped!.cutArea + clipped!.droppedArea)),
  ).toBeLessThan(tol + 1e-12);
});
