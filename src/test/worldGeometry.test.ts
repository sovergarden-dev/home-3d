import { describe, expect, it } from "vitest";
import {
  convexIntersectionArea,
  subtractConvexPolygon,
  segmentsIntersect,
  polygonsHaveAreaOverlap,
  surfacePairIntersectionUnionArea,
  surfaceArea,
  surfaceAreaIntersects,
  surfaceIntersectionArea,
  validateSurfaceGeometry,
} from "@/world/geometry";
import type { LinearRing, MultiPolygonGeometry, PolygonGeometry, WorldData } from "@/world/schema";
import { validateWorld } from "@/world/validate";

function syntheticWorld(): WorldData {
  return {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "synthetic-test-r1",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: true,
      chunks: [],
      assetHashes: {},
      licences: ["Synthetic fixture"],
      coverage: { quality: "synthetic", sourceCount: 1 },
    },
    roads: [],
    buildings: [],
    lots: [
      {
        localId: "lot-empty",
        status: "empty",
        confirmed: true,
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
        provenance: { source: "synthetic", quality: "synthetic" },
      },
    ],
  };
}

describe("world geometry gate", () => {
  it("reports same-layer crossing roads without explicit connectors instead of auto-connecting them", () => {
    const world = syntheticWorld();
    world.roads.push(
      {
        localId: "road-horizontal",
        polylineENU: [
          [-4, 0],
          [4, 0],
        ],
        connectorIds: [],
        roadClass: "residential",
        elevationLayer: 0,
        direction: "both",
        provenance: { source: "synthetic", quality: "synthetic" },
      },
      {
        localId: "road-vertical",
        polylineENU: [
          [0, -4],
          [0, 4],
        ],
        connectorIds: [],
        roadClass: "residential",
        elevationLayer: 0,
        direction: "both",
        provenance: { source: "synthetic", quality: "synthetic" },
      },
    );

    const report = validateWorld(world);

    expect(report.issues).toContainEqual(
      expect.objectContaining({
        severity: "warning",
        code: "ROAD_INTERSECTION_UNLINKED",
        featureIds: ["road-horizontal", "road-vertical"],
      }),
    );
  });

  it("detects a building spanning a confirmed empty lot even when all building vertices lie outside it", () => {
    const world = syntheticWorld();
    world.buildings.push({
      localId: "building-crosses-lot",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-4, -1],
            [4, -1],
            [4, 1],
            [-4, 1],
            [-4, -1],
          ],
        ],
      },
      footprintKind: "footprint",
      wallHeight: 7,
      roofType: "flat",
      provenance: { source: "synthetic", quality: "synthetic" },
    });

    const report = validateWorld(world);

    expect(report.valid).toBe(false);
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "BUILDING_INTERSECTS_CONFIRMED_EMPTY_LOT",
        featureIds: ["building-crosses-lot", "lot-empty"],
      }),
    );
  });

  it("rejects polygon where hole extends outside outer ring", () => {
    const outer: LinearRing = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ];
    // Hole starts inside at (2,2) but extends to x=12 outside outer boundary
    const holeExtendingOut: LinearRing = [
      [2, 2],
      [12, 2],
      [12, 8],
      [2, 8],
      [2, 2],
    ];
    const geometry: PolygonGeometry = {
      type: "Polygon",
      coordinates: [outer, holeExtendingOut],
    };

    const issues = validateSurfaceGeometry(geometry);
    expect(issues).toContain("POLYGON_0_HOLE_0_OUTSIDE_OUTER_RING");
  });

  it("adjacent building parts sharing an edge have zero area overlap and are valid", () => {
    const partA: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [5, 0],
          [5, 10],
          [0, 10],
          [0, 0],
        ],
      ],
    };
    // Part B shares edge from (5,0) to (5,10)
    const partB: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [5, 0],
          [10, 0],
          [10, 10],
          [5, 10],
          [5, 0],
        ],
      ],
    };

    expect(surfaceAreaIntersects(partA, partB)).toBe(false);
  });

  it("detects exact 3 m2 aligned-edge intersection with confirmed empty lot (Reviewer Case)", () => {
    const lotGeo: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
          [0, 0],
        ],
      ],
    };
    // Building: [9.7, 0] to [19.7, 10], intersection area = 0.3 * 10 = 3 m2
    const buildingGeo: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [9.7, 0],
          [19.7, 0],
          [19.7, 10],
          [9.7, 10],
          [9.7, 0],
        ],
      ],
    };

    expect(surfaceAreaIntersects(lotGeo, buildingGeo)).toBe(true);

    const world = syntheticWorld();
    world.lots = [
      {
        localId: "lot-empty-square",
        geometry: lotGeo,
        confirmed: true,
        status: "empty",
        provenance: { source: "synthetic", quality: "synthetic" },
      },
    ];
    world.buildings.push({
      localId: "building-invading-3sqm",
      geometry: buildingGeo,
      footprintKind: "footprint",
      wallHeight: 7,
      roofType: "flat",
      provenance: { source: "synthetic", quality: "synthetic" },
    });

    const report = validateWorld(world);
    expect(report.valid).toBe(false);
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "BUILDING_INTERSECTS_CONFIRMED_EMPTY_LOT",
        featureIds: ["building-invading-3sqm", "lot-empty-square"],
      }),
    );
  });
});

describe("surface area boolean with holes and components", () => {
  const outer = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
    [0, 0],
  ] as LinearRing;
  const squareHole = (minX: number, minZ: number, maxX: number, maxZ: number): LinearRing => [
    [minX, minZ],
    [maxX, minZ],
    [maxX, maxZ],
    [minX, maxZ],
    [minX, minZ],
  ];

  it.each([
    { lengthMm: 99.998, overlaps: false },
    { lengthMm: 100.004, overlaps: true },
  ])("clips centered millimetre strips symmetrically at $lengthMm mm", ({ lengthMm, overlaps }) => {
    const strip = (length: number): PolygonGeometry => {
      const halfLength = length / 2000;
      return {
        type: "Polygon",
        coordinates: [squareHole(-halfLength, -0.0005, halfLength, 0.0005)],
      };
    };
    const wider = strip(100.016);
    const narrower = strip(lengthMm);
    const expected = lengthMm / 1_000_000;
    for (const pair of [
      [wider, narrower],
      [narrower, wider],
    ] as const) {
      expect(surfacePairIntersectionUnionArea([pair])).toBeCloseTo(expected, 12);
      expect(surfacePairIntersectionUnionArea([pair, pair])).toBeCloseTo(expected, 12);
      expect(surfaceIntersectionArea(pair[0], pair[1])).toBeCloseTo(expected, 12);
      expect(polygonsHaveAreaOverlap(pair[0], pair[1])).toBe(overlaps);
    }
  });

  it("uses inclusion-exclusion for identical and partially intersecting courtyard holes symmetrically", () => {
    const identical: PolygonGeometry = {
      type: "Polygon",
      coordinates: [outer, squareHole(1, 1, 9, 9)],
    };
    expect(surfaceArea(identical)).toBeCloseTo(36, 8);
    expect(surfaceIntersectionArea(identical, identical)).toBeCloseTo(36, 8);
    expect(surfaceAreaIntersects(identical, identical)).toBe(true);

    const courtyardA: PolygonGeometry = {
      type: "Polygon",
      coordinates: [outer, squareHole(1, 1, 7, 7)],
    };
    const courtyardB: PolygonGeometry = {
      type: "Polygon",
      coordinates: [outer, squareHole(5, 5, 9, 9)],
    };
    expect(surfaceIntersectionArea(courtyardA, courtyardB)).toBeCloseTo(52, 8);
    expect(surfaceIntersectionArea(courtyardB, courtyardA)).toBeCloseTo(52, 8);
  });

  it("subtracts multiple non-overlapping holes and sums MultiPolygon components", () => {
    const manyHoles: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [20, 0],
          [20, 10],
          [0, 10],
          [0, 0],
        ],
        squareHole(2, 2, 4, 4),
        squareHole(10, 2, 12, 4),
      ],
    };
    expect(surfaceArea(manyHoles)).toBeCloseTo(192, 8);
    expect(surfaceIntersectionArea(manyHoles, manyHoles)).toBeCloseTo(192, 8);

    const multi: MultiPolygonGeometry = {
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
            [0, 0],
          ],
          squareHole(1, 1, 3, 3),
        ],
        [
          [
            [20, 0],
            [30, 0],
            [30, 10],
            [20, 10],
            [20, 0],
          ],
          squareHole(21, 1, 23, 3),
        ],
      ],
    };
    expect(surfaceArea(multi)).toBeCloseTo(192, 8);
    expect(surfaceIntersectionArea(multi, multi)).toBeCloseTo(192, 8);
  });

  it("keeps shared-boundary-only contact at zero area", () => {
    const left: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
          [0, 0],
        ],
      ],
    };
    const right: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [1, 0],
          [2, 0],
          [2, 1],
          [1, 1],
          [1, 0],
        ],
      ],
    };
    expect(surfaceIntersectionArea(left, right)).toBeCloseTo(0, 8);
    expect(surfaceAreaIntersects(left, right)).toBe(false);
  });
});

it("clips convex rings regardless of winding and explicit closure", () => {
  const open: LinearRing = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const closed = [...open, open[0]!];
  const variants = [open, closed, [...open].reverse(), [...closed].reverse()];
  for (const subject of variants) {
    for (const clipper of variants) {
      expect(convexIntersectionArea(subject, clipper)).toBe(1);
      expect(subtractConvexPolygon(subject, clipper)).toEqual([]);
    }
  }
});

it("convex overlap preserves winding, edge contacts, the area threshold and holes", () => {
  const box = (x: number, width: number): LinearRing => [
    [x, 0],
    [x + width, 0],
    [x + width, 1],
    [x, 1],
    [x, 0],
  ];
  const polygon = (...coordinates: LinearRing[]): PolygonGeometry => ({
    type: "Polygon",
    coordinates,
  });
  const square = polygon(box(0, 1));
  for (const reversed of [false, true]) {
    for (const [x, overlap] of [
      [0.5, true],
      [1, false],
      [1.5, false],
      [1 - 1 / 20000, false],
      [1 - 1 / 5000, true],
    ] as const) {
      const ring = box(x, 1);
      const other = polygon(reversed ? [...ring].reverse() : ring);
      expect(polygonsHaveAreaOverlap(square, other)).toBe(overlap);
      expect(polygonsHaveAreaOverlap(other, square)).toBe(overlap);
    }
  }
  const hole: LinearRing = [
    [0.2, 0.2],
    [0.2, 0.8],
    [0.8, 0.8],
    [0.8, 0.2],
    [0.2, 0.2],
  ];
  const inside = polygon([
    [0.3, 0.3],
    [0.6, 0.3],
    [0.4, 0.5],
    [0.3, 0.3],
  ]);
  expect(polygonsHaveAreaOverlap(polygon(box(0, 1), hole), inside)).toBe(false);
  expect(polygonsHaveAreaOverlap(square, inside)).toBe(true);
});

it("counts narrow intersections once across vertically split volumes", () => {
  const side = 1;
  const square = (offset: number): PolygonGeometry => ({
    type: "Polygon",
    coordinates: [
      [
        [offset, 0],
        [offset + side, 0],
        [offset + side, side],
        [offset, side],
        [offset, 0],
      ],
    ],
  });
  const a = square(0);
  for (const areaMm2 of [40, 60, 80, 99, 101, 120, 200]) {
    const expected = areaMm2 / 1_000_000;
    const b = square(side - expected / side);
    for (const pair of [
      [a, b],
      [b, a],
    ] as const) {
      expect(surfacePairIntersectionUnionArea([pair])).toBeCloseTo(expected, 9);
      expect(surfacePairIntersectionUnionArea([pair, pair])).toBeCloseTo(expected, 9);
    }
  }
});

it("leaves a concave notch empty when an ear diagonal crosses its tip", () => {
  const notch: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [8, 0],
        [8, 8],
        [4, 4],
        [0, 8],
        [0, 0],
      ],
    ],
  };
  const gap: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [3.5, 6.5],
        [4.5, 6.5],
        [4.5, 7.5],
        [3.5, 7.5],
        [3.5, 6.5],
      ],
    ],
  };
  expect(surfacePairIntersectionUnionArea([[notch, gap]])).toBe(0);
  expect(surfacePairIntersectionUnionArea([[notch, notch]])).toBeCloseTo(48, 9);
});

it("keeps separated spans of a shallow slope disjoint in both directions", () => {
  const delta = 2 ** -48;
  expect(
    segmentsIntersect(
      [28 - delta, 21 - 2 * delta],
      [24, 18 - delta],
      [-28 + delta, -21 + 2 * delta],
      [-24, -18 + delta],
    ),
  ).toBe(false);
  const along = (distance: number): [number, number] => [distance, distance * 0.1];
  const firstLength = 5;
  const gap = 6;
  const secondLength = 3;
  const start = along(0);
  const end = along(firstLength);
  const next = along(firstLength + gap);
  const last = along(firstLength + gap + secondLength);

  expect(segmentsIntersect(start, end, next, last)).toBe(false);
  expect(segmentsIntersect(last, next, end, start)).toBe(false);
  expect(segmentsIntersect(start, end, end, last)).toBe(true);
  expect(segmentsIntersect(start, next, end, last)).toBe(true);
});
