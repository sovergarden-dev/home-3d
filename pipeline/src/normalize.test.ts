import { expect, test } from "bun:test";
import {
  normalizeGeoJsonSource,
  normalizeGeoJsonSourceWithAliases,
  type GeoJsonFeature,
} from "./normalize";
import {
  renderedBuildingElementTopElevation,
  renderedRoofAllowance,
} from "../../src/world/geometry";
import { assessWallHeight } from "../../src/world/wallHeight";
import { fetchOsmBuildingsSnapshot } from "./fetch-home-300m-inputs";

const origin = { longitude: 0.6, latitude: 0.4, altitude: 0 };

test("normalizes a synthetic GeoJSON road and footprint into ENU world geometry with provenance", () => {
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "synthetic-road",
          properties: { highway: "residential", width: "6", oneway: "yes" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.5999, 0.3999],
              [0.6001, 0.4001],
            ],
          },
        },
        {
          type: "Feature",
          id: "synthetic-building",
          properties: { building: "yes", "building:levels": "2", roof: "flat" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0.60002, 0.40002],
                [0.60008, 0.40002],
                [0.60008, 0.40008],
                [0.60002, 0.40008],
                [0.60002, 0.40002],
              ],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "synthetic-source-v1",
      source: { kind: "osm", revision: "synthetic", licence: "ODbL-1.0" },
    },
  );

  expect(world.manifest.datasetRevision).toBe("synthetic-source-v1");
  expect(world.roads).toHaveLength(1);
  expect(world.buildings).toHaveLength(1);
  expect(world.roads[0]?.direction).toBe("forward");
  expect(world.roads[0]?.carriagewayWidth).toBe(6);
  expect(world.buildings[0]?.levels).toBe(2);
  expect(world.buildings[0]?.provenance).toMatchObject({ source: "osm", quality: "source_only" });
  expect(world.buildings[0]?.geometry.coordinates[0]?.[0]?.[0]).not.toBeCloseTo(0.60002);
});

test("keeps an absent height unknown instead of assigning a class-prior height", () => {
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "height-unknown",
          properties: { building: "yes" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0.60002, 0.40002],
                [0.60008, 0.40002],
                [0.60008, 0.40008],
                [0.60002, 0.40008],
                [0.60002, 0.40002],
              ],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "synthetic-source-v2",
      source: { kind: "osm", revision: "synthetic", licence: "ODbL-1.0" },
    },
  );

  expect(world.buildings[0]?.wallHeight).toBe(0);
  expect(world.buildings[0]?.attributes?.["wallHeight"]?.quality).toBe("unknown");
});

test("marks a level-derived wall height as inferred while keeping levels source-only", () => {
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "levels-without-height",
          properties: { building: "yes", "building:levels": "2" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0.60002, 0.40002],
                [0.60008, 0.40002],
                [0.60008, 0.40008],
                [0.60002, 0.40008],
                [0.60002, 0.40002],
              ],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "levels-derived-height-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  const building = world.buildings[0]!;
  expect(building.levels).toBe(2);
  expect(building.attributes?.["levels"]?.quality).toBe("source_only");
  expect(building.wallHeight).toBe(6.4);
  expect(building.attributes?.["wallHeight"]?.quality).toBe("inferred");
  expect(building.attributes?.["height"]).toBeUndefined();
});

test("keeps a building-part height unknown when neither height nor levels exist", () => {
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "part-parent-with-source-height",
          properties: { building: "yes", height: 10 },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0.6, 0.4],
                [0.6002, 0.4],
                [0.6002, 0.4002],
                [0.6, 0.4002],
                [0.6, 0.4],
              ],
            ],
          },
        },
        {
          type: "Feature",
          id: "part-without-height-or-levels",
          properties: {
            "building:part": "yes",
            "building:parent": "part-parent-with-source-height",
          },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0.60005, 0.40005],
                [0.60015, 0.40005],
                [0.60015, 0.40015],
                [0.60005, 0.40015],
                [0.60005, 0.40005],
              ],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "unknown-building-part-height-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  const part = world.buildings[0]?.parts?.[0];
  expect(part?.wallHeight).toBe(0);
  expect(part?.attributes?.["wallHeight"]?.quality).toBe("unknown");
  expect(part?.attributes?.["levels"]?.quality).toBe("unknown");
});

test("marks absent and default building/road attributes as unknown or inferred", () => {
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "building-without-levels",
          properties: { building: "yes" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0.60002, 0.40002],
                [0.60008, 0.40002],
                [0.60008, 0.40008],
                [0.60002, 0.40008],
                [0.60002, 0.40002],
              ],
            ],
          },
        },
        {
          type: "Feature",
          id: "road-without-grade-tags",
          properties: { highway: "residential" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6, 0.4],
              [0.6001, 0.4],
            ],
          },
        },
        {
          type: "Feature",
          id: "bridge-without-layer-tag",
          properties: { highway: "residential", bridge: "yes" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6002, 0.4],
              [0.6003, 0.4],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "missing-attributes-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  const building = world.buildings[0]!;
  const road = world.roads[0]!;
  expect(building.levels).toBeUndefined();
  expect(building.wallHeight).toBe(0);
  expect(building.attributes?.["wallHeight"]?.quality).toBe("unknown");
  expect(building.attributes?.["levels"]?.quality).toBe("unknown");
  expect(road.elevationLayer).toBe(0);
  expect(road.attributes?.["elevationLayer"]?.quality).toBe("inferred");
  expect(road.structure).toBe("surface");
  expect(road.attributes?.["structure"]?.quality).toBe("inferred");
  expect(road.baseElevation).toBeUndefined();
  expect(road.attributes?.["baseElevation"]?.quality).toBe("unknown");
  expect(road.surface).toBe("unknown");
  expect(road.attributes?.["surface"]?.quality).toBe("unknown");
  expect(road.attributes?.["sidewalkWidths"]?.quality).toBe("unknown");

  const bridge = world.roads.find((item) => item.localId.includes("bridge-without-layer-tag"))!;
  expect(bridge.structure).toBe("bridge");
  expect(bridge.attributes?.["structure"]?.quality).toBe("source_only");
  expect(bridge.elevationLayer).toBe(1);
  expect(bridge.attributes?.["elevationLayer"]?.quality).toBe("inferred");
});

test("stableLocalId remains invariant under feature reordering in source collection", () => {
  const featA = {
    type: "Feature" as const,
    id: "way-1001",
    properties: { building: "yes", height: 8 },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6001, 0.4],
          [0.6001, 0.4001],
          [0.6, 0.4001],
          [0.6, 0.4],
        ],
      ],
    },
  };
  const featB = {
    type: "Feature" as const,
    id: "way-2002",
    properties: { building: "yes", height: 12 },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6002, 0.4],
          [0.6003, 0.4],
          [0.6003, 0.4001],
          [0.6002, 0.4001],
          [0.6002, 0.4],
        ],
      ],
    },
  };

  const world1 = normalizeGeoJsonSource(
    { type: "FeatureCollection", features: [featA, featB] },
    {
      origin,
      datasetRevision: "order-test-1",
      source: { kind: "osm", revision: "rev-1", licence: "ODbL-1.0" },
    },
  );

  const world2 = normalizeGeoJsonSource(
    { type: "FeatureCollection", features: [featB, featA] },
    {
      origin,
      datasetRevision: "order-test-2",
      source: { kind: "osm", revision: "rev-2", licence: "ODbL-1.0" },
    },
  );

  const bA1 = world1.buildings.find((b) => b.localId.includes("1001"));
  const bA2 = world2.buildings.find((b) => b.localId.includes("1001"));
  const bB1 = world1.buildings.find((b) => b.localId.includes("2002"));
  const bB2 = world2.buildings.find((b) => b.localId.includes("2002"));

  expect(bA1?.localId).toBeDefined();
  expect(bA1?.localId).toBe(bA2?.localId);
  expect(bB1?.localId).toBeDefined();
  expect(bB1?.localId).toBe(bB2?.localId);
});

test("widthless road receives inferred class width and connects shared endpoints", () => {
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "road-main",
          properties: { highway: "primary" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6, 0.4],
              [0.6001, 0.4],
            ],
          },
        },
        {
          type: "Feature",
          id: "road-branch",
          properties: { highway: "residential" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6001, 0.4],
              [0.6001, 0.4001],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "widthless-test",
      source: { kind: "osm", revision: "rev-1", licence: "ODbL-1.0" },
    },
  );

  expect(world.roads).toHaveLength(2);
  const r1 = world.roads.find((r) => r.localId.includes("road-main"));
  const r2 = world.roads.find((r) => r.localId.includes("road-branch"));

  expect(r1?.carriagewayWidth).toBe(12);
  expect(r1?.attributes?.["carriagewayWidth"]?.quality).toBe("inferred");
  expect(r2?.carriagewayWidth).toBe(6);
  expect(r2?.attributes?.["carriagewayWidth"]?.quality).toBe("inferred");

  expect(r1?.connectorIds).toContain(r2!.localId);
  expect(r2?.connectorIds).toContain(r1!.localId);
});

test("parent and part ordering independence: [parent, part] and [part, parent] yield identical structures", () => {
  const parentFeat = {
    type: "Feature" as const,
    id: "building-alpha",
    properties: { building: "yes", height: 10 },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6002, 0.4],
          [0.6002, 0.4002],
          [0.6, 0.4002],
          [0.6, 0.4],
        ],
      ],
    },
  };
  const partFeat = {
    type: "Feature" as const,
    id: "part-alpha-tower",
    properties: { "building:part": "yes", "building:parent": "building-alpha", height: 18 },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.60005, 0.40005],
          [0.60015, 0.40005],
          [0.60015, 0.40015],
          [0.60005, 0.40015],
          [0.60005, 0.40005],
        ],
      ],
    },
  };

  const worldOrderA = normalizeGeoJsonSource(
    { type: "FeatureCollection", features: [parentFeat, partFeat] },
    {
      origin,
      datasetRevision: "order-a",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  const worldOrderB = normalizeGeoJsonSource(
    { type: "FeatureCollection", features: [partFeat, parentFeat] },
    {
      origin,
      datasetRevision: "order-b",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  expect(worldOrderA.buildings).toHaveLength(1);
  expect(worldOrderB.buildings).toHaveLength(1);

  const bldA = worldOrderA.buildings[0]!;
  const bldB = worldOrderB.buildings[0]!;

  expect(bldA.localId).toBe(bldB.localId);
  expect(bldA.parts).toHaveLength(1);
  expect(bldB.parts).toHaveLength(1);
  expect(bldA.parts?.[0]?.localId).toBe(bldB.parts?.[0]?.localId);
  expect(bldA.parts?.[0]?.wallHeight).toBe(18);
  expect(bldB.parts?.[0]?.wallHeight).toBe(18);
});

test("two MultiPolygons without source IDs at different locations receive distinct stable IDs", () => {
  const mp1 = {
    type: "Feature" as const,
    properties: { building: "yes" },
    geometry: {
      type: "MultiPolygon" as const,
      coordinates: [
        [
          [
            [0.6001, 0.4001],
            [0.6002, 0.4001],
            [0.6002, 0.4002],
            [0.6001, 0.4002],
            [0.6001, 0.4001],
          ],
        ],
      ],
    },
  };
  const mp2 = {
    type: "Feature" as const,
    properties: { building: "yes" },
    geometry: {
      type: "MultiPolygon" as const,
      coordinates: [
        [
          [
            [0.6005, 0.4005],
            [0.6006, 0.4005],
            [0.6006, 0.4006],
            [0.6005, 0.4006],
            [0.6005, 0.4005],
          ],
        ],
      ],
    },
  };

  const world = normalizeGeoJsonSource(
    { type: "FeatureCollection", features: [mp1, mp2] },
    {
      origin,
      datasetRevision: "mp-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  expect(world.buildings).toHaveLength(2);
  expect(world.buildings[0]!.localId).not.toBe(world.buildings[1]!.localId);
});

test("source ids that sanitise lossily never collapse to the same localId", () => {
  const makeFeature = (id: string) => ({
    type: "Feature" as const,
    id,
    properties: { building: "yes", height: 6 },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6001, 0.4],
          [0.6001, 0.4001],
          [0.6, 0.4001],
          [0.6, 0.4],
        ],
      ],
    },
  });

  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        makeFeature("synthetic/a"),
        makeFeature("synthetic_a"),
        makeFeature("synthetic-a"),
      ],
    },
    {
      origin,
      datasetRevision: "collision-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  expect(world.buildings).toHaveLength(3);
  const ids = world.buildings.map((building) => building.localId);
  expect(new Set(ids).size).toBe(3);
});

test("T-junction branch landing mid-segment of the trunk connects on the same layer only", () => {
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "trunk-road",
          properties: { highway: "residential" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6, 0.4],
              [0.601, 0.4],
            ],
          },
        },
        {
          type: "Feature",
          id: "branch-road",
          properties: { highway: "residential", bridge: "yes" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6005, 0.4],
              [0.6005, 0.4005],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "t-junction-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  const trunk = world.roads.find((r) => r.localId.includes("trunk-road"))!;
  const branch = world.roads.find((r) => r.localId.includes("branch-road"))!;
  // Same XY footprint but different layers: must NOT connect even though the branch
  // endpoint touches the trunk interior.
  expect(trunk.connectorIds).toEqual([]);
  expect(branch.connectorIds).toEqual([]);

  const worldSameLayer = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "trunk-road",
          properties: { highway: "residential" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6, 0.4],
              [0.601, 0.4],
            ],
          },
        },
        {
          type: "Feature",
          id: "branch-road",
          properties: { highway: "residential" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6005, 0.4],
              [0.6005, 0.4005],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "t-junction-test-2",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  const trunk2 = worldSameLayer.roads.find((r) => r.localId.includes("trunk-road"))!;
  const branch2 = worldSameLayer.roads.find((r) => r.localId.includes("branch-road"))!;
  expect(trunk2.connectorIds).toContain(branch2.localId);
  expect(branch2.connectorIds).toContain(trunk2.localId);
});

test("roads on different layers do not connect and bridge='no' is not classified as bridge", () => {
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "ground-road",
          properties: { highway: "residential", layer: "0", bridge: "no" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6, 0.4],
              [0.6001, 0.4],
            ],
          },
        },
        {
          type: "Feature",
          id: "flyover-road",
          properties: { highway: "residential", layer: "1", bridge: "yes" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0.6001, 0.4],
              [0.6002, 0.4],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "layer-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  expect(world.roads).toHaveLength(2);
  const ground = world.roads.find((r) => r.localId.includes("ground-road"))!;
  const flyover = world.roads.find((r) => r.localId.includes("flyover-road"))!;

  expect(ground.structure).toBe("surface");
  expect(ground.elevationLayer).toBe(0);
  expect(ground.attributes?.["elevationLayer"]?.quality).toBe("source_only");
  expect(ground.attributes?.["structure"]?.quality).toBe("source_only");
  expect(flyover.structure).toBe("bridge");
  expect(flyover.elevationLayer).toBe(1);
  expect(flyover.attributes?.["elevationLayer"]?.quality).toBe("source_only");
  expect(flyover.attributes?.["structure"]?.quality).toBe("source_only");

  // Even though they touch at [0.6001, 0.4], their layers differ (0 vs 1), so they must NOT connect!
  expect(ground.connectorIds).toEqual([]);
  expect(flyover.connectorIds).toEqual([]);
});

test("full geometry fingerprints separate old sampled-point collisions and expose ambiguous legacy aliases", () => {
  const makeFeature = (coordinates: number[][]) => ({
    type: "Feature" as const,
    properties: { building: "yes" },
    geometry: { type: "Polygon" as const, coordinates: [coordinates] },
  });
  const first = makeFeature([
    [0.6, 0.4],
    [0.6001, 0.4],
    [0.6001, 0.4001],
    [0.6, 0.4001],
    [0.6, 0.4],
  ]);
  const second = makeFeature([
    [0.6, 0.4],
    [0.6002, 0.4],
    [0.6001, 0.4001],
    [0.5999, 0.4001],
    [0.6, 0.4],
  ]);
  const result = normalizeGeoJsonSourceWithAliases(
    { type: "FeatureCollection", features: [first, second] },
    {
      origin,
      datasetRevision: "sampled-collision-v1",
      source: { kind: "osm", namespace: "primary", revision: "rev-1", licence: "ODbL-1.0" },
    },
  );

  expect(result.world.buildings).toHaveLength(2);
  expect(result.world.buildings[0]!.localId).not.toBe(result.world.buildings[1]!.localId);
  expect(result.idAliases).toHaveLength(2);
  expect(result.idAliases[0]!.legacyId).toBe(result.idAliases[1]!.legacyId);
  expect(new Set(result.idAliases.map((alias) => alias.localId)).size).toBe(2);
});

test("explicit feature IDs are source-namespaced and stable across revisions and inserted features", () => {
  const feature = {
    type: "Feature" as const,
    id: 123,
    properties: { building: "yes", height: 8 },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6001, 0.4],
          [0.6001, 0.4001],
          [0.6, 0.4001],
          [0.6, 0.4],
        ],
      ],
    },
  };
  const world = (namespace: string, revision: string, features: GeoJsonFeature[] = [feature]) =>
    normalizeGeoJsonSource(
      { type: "FeatureCollection", features },
      {
        origin,
        datasetRevision: `dataset-${revision}`,
        source: { kind: "overture", namespace, revision, licence: "CC-BY-4.0" },
      },
    );

  const original = world("overture", "rev-1");
  const rebuilt = world("overture", "rev-2", [
    {
      ...feature,
      id: "unrelated-insert",
      geometry: {
        ...feature.geometry,
        coordinates: [
          [
            [0.601, 0.4],
            [0.6011, 0.4],
            [0.6011, 0.4001],
            [0.601, 0.4001],
            [0.601, 0.4],
          ],
        ],
      },
    },
    feature,
  ]);
  const primary = world("primary", "rev-1");

  expect(original.buildings[0]?.localId).toBe("building-overture-123");
  expect(
    rebuilt.buildings.find((building) => building.localId === original.buildings[0]?.localId),
  ).toBeDefined();
  expect(primary.buildings[0]?.localId).toBe("building-123");
  expect(primary.buildings[0]?.localId).not.toBe(original.buildings[0]?.localId);
});

test("MultiLineString component IDs survive component reorder", () => {
  const feature = {
    type: "Feature" as const,
    id: "multi-road",
    properties: { highway: "residential" },
    geometry: {
      type: "MultiLineString" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6001, 0.4],
        ],
        [
          [0.6, 0.4002],
          [0.6001, 0.4002],
        ],
      ],
    },
  };
  const normalize = (coordinates: typeof feature.geometry.coordinates) =>
    normalizeGeoJsonSource(
      {
        type: "FeatureCollection",
        features: [{ ...feature, geometry: { type: "MultiLineString", coordinates } }],
      },
      {
        origin,
        datasetRevision: "multi-line-reorder",
        source: { kind: "osm", namespace: "primary", revision: "rev-1", licence: "ODbL-1.0" },
      },
    )
      .roads.map((road) => road.localId)
      .sort();

  expect(normalize(feature.geometry.coordinates)).toEqual(
    normalize([...feature.geometry.coordinates].reverse()),
  );
});

test("open route identity preserves adjacency while allowing reversal and collection reorder", () => {
  const routeA = [
    [0.6, 0.4],
    [0.6001, 0.4],
    [0.6001, 0.4001],
  ];
  const routeB = [
    [0.6001, 0.4],
    [0.6001, 0.4001],
    [0.6, 0.4],
  ];
  const feature = (coordinates: number[][]) => ({
    type: "Feature" as const,
    properties: { highway: "residential" },
    geometry: { type: "LineString" as const, coordinates },
  });
  const normalize = (features: ReturnType<typeof feature>[]) =>
    normalizeGeoJsonSource(
      { type: "FeatureCollection", features },
      {
        origin,
        datasetRevision: "open-route-identity-v1",
        source: { kind: "osm", namespace: "primary", revision: "rev-1", licence: "ODbL-1.0" },
      },
    ).roads.map((road) => road.localId);

  const distinctRoutes = normalize([feature(routeA), feature(routeB)]).sort();
  expect(distinctRoutes).toHaveLength(2);
  expect(new Set(distinctRoutes).size).toBe(2);
  expect(normalize([feature([...routeA].reverse())])).toEqual(normalize([feature(routeA)]));
  expect(normalize([feature(routeB), feature(routeA)]).sort()).toEqual(distinctRoutes);
});

test("explicit parent references are exact and unresolved references fail closed", () => {
  const parent = {
    type: "Feature" as const,
    id: "building-alpha",
    properties: { building: "yes" },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6002, 0.4],
          [0.6002, 0.4002],
          [0.6, 0.4002],
          [0.6, 0.4],
        ],
      ],
    },
  };
  const part = {
    type: "Feature" as const,
    id: "part-alpha",
    properties: { "building:part": "yes", "building:parent": "alpha" },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.60005, 0.40005],
          [0.6001, 0.40005],
          [0.6001, 0.4001],
          [0.60005, 0.4001],
          [0.60005, 0.40005],
        ],
      ],
    },
  };

  expect(() =>
    normalizeGeoJsonSource(
      { type: "FeatureCollection", features: [parent, part] },
      {
        origin,
        datasetRevision: "parent-exact",
        source: { kind: "osm", revision: "rev-1", licence: "ODbL-1.0" },
      },
    ),
  ).toThrow("GEOJSON_PART_PARENT_NOT_FOUND");
});

test("unclassified polygons and unsupported geometry types are rejected rather than omitted", () => {
  const polygon = {
    type: "Feature" as const,
    properties: { landuse: "grass" },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6001, 0.4],
          [0.6001, 0.4001],
          [0.6, 0.4001],
          [0.6, 0.4],
        ],
      ],
    },
  };
  expect(() =>
    normalizeGeoJsonSource(
      { type: "FeatureCollection", features: [polygon] },
      {
        origin,
        datasetRevision: "unclassified",
        source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
      },
    ),
  ).toThrow("GEOJSON_POLYGON_UNCLASSIFIED");

  for (const negative of [" NO ", "", false, 0, null]) {
    const result = normalizeGeoJsonSource(
      {
        type: "FeatureCollection",
        features: [{ ...polygon, properties: { building: "yes", "building:part": negative } }],
      },
      {
        origin,
        datasetRevision: "negative-part",
        source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
      },
    );
    expect(result.buildings).toHaveLength(1);
    expect(result.buildings[0]?.parts).toBeUndefined();
  }

  const point = {
    type: "Feature",
    properties: { amenity: "bench" },
    geometry: { type: "Point", coordinates: [0.6, 0.4] },
  } as unknown as import("./normalize").GeoJsonFeature;
  expect(() =>
    normalizeGeoJsonSource(
      { type: "FeatureCollection", features: [point] },
      {
        origin,
        datasetRevision: "unsupported-point",
        source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
      },
    ),
  ).toThrow("GEOJSON_GEOMETRY_TYPE_UNSUPPORTED");
});

test("normalizes min_height into baseElevation and remaining wallHeight while leaving absent min_height undefined", () => {
  const skyBuilding = {
    type: "Feature" as const,
    id: "way/901",
    properties: { building: "yes", min_height: "15", height: "20" },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6002, 0.4],
          [0.6002, 0.4002],
          [0.6, 0.4002],
          [0.6, 0.4],
        ],
      ],
    },
  };
  const skyPart = {
    type: "Feature" as const,
    id: "way/902",
    properties: {
      "building:part": "yes",
      "building:parent": "way/901",
      min_height: "15",
      height: "20",
    },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.6, 0.4],
          [0.6001, 0.4],
          [0.6001, 0.4001],
          [0.6, 0.4001],
          [0.6, 0.4],
        ],
      ],
    },
  };
  const groundBuilding = {
    type: "Feature" as const,
    id: "way/903",
    properties: { building: "yes", height: "12" },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.601, 0.401],
          [0.6011, 0.401],
          [0.6011, 0.4011],
          [0.601, 0.4011],
          [0.601, 0.401],
        ],
      ],
    },
  };

  const result = normalizeGeoJsonSource(
    { type: "FeatureCollection", features: [skyBuilding, skyPart, groundBuilding] },
    {
      origin,
      datasetRevision: "min-height-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );
  const b901 = result.buildings.find((b) => b.localId.includes("way-901"))!;
  expect(b901.baseElevation).toBe(15);
  expect(b901.wallHeight).toBe(5);
  expect(b901.attributes?.["baseElevation"]?.quality).toBe("source_only");
  expect(b901.parts?.[0]?.baseElevation).toBe(15);
  expect(b901.parts?.[0]?.wallHeight).toBe(5);

  const b903 = result.buildings.find((b) => b.localId.includes("way-903"))!;
  expect(b903.baseElevation).toBeUndefined();
  expect(b903.wallHeight).toBe(12);

  const minLevelBuilding = {
    type: "Feature" as const,
    id: "way/904",
    properties: { building: "yes", "building:levels": "5", "building:min_level": "2" },
    geometry: skyBuilding.geometry,
  };
  const minLevelPart = {
    type: "Feature" as const,
    id: "way/905",
    properties: {
      "building:part": "yes",
      "building:parent": "way/904",
      "building:levels": "5",
      "building:min_level": "2",
    },
    geometry: skyPart.geometry,
  };
  const zeroMinHeightOverridePart = {
    type: "Feature" as const,
    id: "way/906",
    properties: {
      "building:part": "yes",
      "building:parent": "way/904",
      "building:levels": "4",
      "building:min_height": "0",
      "building:min_level": "2",
    },
    geometry: skyPart.geometry,
  };
  const zeroMinLevelPart = {
    type: "Feature" as const,
    id: "way/907",
    properties: {
      "building:part": "yes",
      "building:parent": "way/904",
      "building:levels": "3",
      "building:min_level": "0",
    },
    geometry: skyPart.geometry,
  };
  const minLevelResult = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [minLevelBuilding, minLevelPart, zeroMinHeightOverridePart, zeroMinLevelPart],
    },
    {
      origin,
      datasetRevision: "min-level-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );
  const b904 = minLevelResult.buildings.find((b) => b.localId.includes("way-904"))!;
  expect(b904.baseElevation).toBeCloseTo(6.4, 6);
  expect(b904.wallHeight).toBeCloseTo(9.6, 6);
  expect(b904.attributes?.["baseElevation"]?.quality).toBe("inferred");
  expect(b904.parts?.[0]?.baseElevation).toBeCloseTo(6.4, 6);
  expect(b904.parts?.[0]?.wallHeight).toBeCloseTo(9.6, 6);
  expect(b904.parts?.[0]?.attributes?.["baseElevation"]?.quality).toBe("inferred");
  expect(b904.parts?.[1]?.baseElevation).toBe(0);
  expect(b904.parts?.[1]?.attributes?.["baseElevation"]?.quality).toBe("source_only");
  expect(b904.parts?.[1]?.wallHeight).toBeCloseTo(12.8, 6);
  expect(b904.parts?.[2]?.baseElevation).toBe(0);
  expect(b904.parts?.[2]?.attributes?.["baseElevation"]?.quality).toBe("inferred");
  expect(b904.parts?.[2]?.wallHeight).toBeCloseTo(9.6, 6);

  const explicitHeightInferredMinBuilding = {
    type: "Feature" as const,
    id: "way/908",
    properties: { building: "yes", height: "20", "building:min_level": "2" },
    geometry: skyBuilding.geometry,
  };
  const explicitHeightInferredMinPart = {
    type: "Feature" as const,
    id: "way/909",
    properties: {
      "building:part": "yes",
      "building:parent": "way/908",
      height: "20",
      "building:min_level": "2",
    },
    geometry: skyPart.geometry,
  };
  const explicitHeightExplicitMinPart = {
    type: "Feature" as const,
    id: "way/910",
    properties: {
      "building:part": "yes",
      "building:parent": "way/908",
      height: "20",
      "building:min_height": "6.4",
    },
    geometry: skyPart.geometry,
  };
  const mixedMinResult = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        explicitHeightInferredMinBuilding,
        explicitHeightInferredMinPart,
        explicitHeightExplicitMinPart,
      ],
    },
    {
      origin,
      datasetRevision: "mixed-min-provenance-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );
  const b908 = mixedMinResult.buildings.find((b) => b.localId.includes("way-908"))!;
  expect(b908.baseElevation).toBeCloseTo(6.4, 6);
  expect(b908.attributes?.["baseElevation"]?.quality).toBe("inferred");
  expect(b908.wallHeight).toBeCloseTo(13.6, 6);
  expect(b908.attributes?.["wallHeight"]?.quality).toBe("inferred");
  expect(b908.parts?.[0]?.baseElevation).toBeCloseTo(6.4, 6);
  expect(b908.parts?.[0]?.attributes?.["baseElevation"]?.quality).toBe("inferred");
  expect(b908.parts?.[0]?.wallHeight).toBeCloseTo(13.6, 6);
  expect(b908.parts?.[0]?.attributes?.["wallHeight"]?.quality).toBe("inferred");
  expect(b908.parts?.[1]?.baseElevation).toBeCloseTo(6.4, 6);
  expect(b908.parts?.[1]?.attributes?.["baseElevation"]?.quality).toBe("source_only");
  expect(b908.parts?.[1]?.wallHeight).toBeCloseTo(13.6, 6);
  expect(b908.parts?.[1]?.attributes?.["wallHeight"]?.quality).toBe("source_only");
  for (const element of [b908, b908.parts![0]!]) {
    expect(element.attributes?.["height"]).toMatchObject({
      source: "osm",
      quality: "source_only",
      sourceRevision: "1",
    });
    expect(assessWallHeight(element, false)).toEqual({
      status: "inferred",
      renderedHeight: 13.6,
    });
  }

  const elevatedParent = {
    type: "Feature" as const,
    id: "way/911",
    properties: { building: "yes", min_height: "15", height: "20" },
    geometry: skyBuilding.geometry,
  };
  const groundShortPartUnderElevatedParent = {
    type: "Feature" as const,
    id: "way/912",
    properties: { "building:part": "yes", "building:parent": "way/911", height: "10" },
    geometry: skyPart.geometry,
  };
  const groundTallPartUnderElevatedParent = {
    type: "Feature" as const,
    id: "way/916",
    properties: { "building:part": "yes", "building:parent": "way/911", height: "20" },
    geometry: skyPart.geometry,
  };
  const overrideGroundPart = {
    type: "Feature" as const,
    id: "way/913",
    properties: {
      "building:part": "yes",
      "building:parent": "way/911",
      min_height: "0",
      height: "10",
    },
    geometry: skyPart.geometry,
  };
  const inferredMinParent = {
    type: "Feature" as const,
    id: "way/914",
    properties: { building: "yes", "building:min_level": "2", height: "20" },
    geometry: skyBuilding.geometry,
  };
  const untaggedMinPartUnderInferredParent = {
    type: "Feature" as const,
    id: "way/915",
    properties: { "building:part": "yes", "building:parent": "way/914", height: "20" },
    geometry: skyPart.geometry,
  };
  const groundPartDefaultResult = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        elevatedParent,
        groundShortPartUnderElevatedParent,
        groundTallPartUnderElevatedParent,
        overrideGroundPart,
        inferredMinParent,
        untaggedMinPartUnderInferredParent,
      ],
    },
    {
      origin,
      datasetRevision: "osm-part-ground-default-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );
  const b911 = groundPartDefaultResult.buildings.find((b) => b.localId.includes("way-911"))!;
  expect(b911.baseElevation).toBe(15);
  expect(b911.wallHeight).toBe(5);
  const p912 = b911.parts!.find((p) => p.localId.includes("way-912"))!;
  expect(p912.baseElevation).toBe(0);
  expect(p912.wallHeight).toBe(10);
  expect(p912.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(p912.attributes?.["baseElevation"]).toBeUndefined();
  expect(renderedBuildingElementTopElevation(p912, b911.baseElevation ?? 0)).toEqual({
    baseY: 0,
    topY: 10,
    heightKnown: true,
  });
  const p916 = b911.parts!.find((p) => p.localId.includes("way-916"))!;
  expect(p916.baseElevation).toBe(0);
  expect(p916.wallHeight).toBe(20);
  expect(p916.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(p916.attributes?.["baseElevation"]).toBeUndefined();
  expect(renderedBuildingElementTopElevation(p916, b911.baseElevation ?? 0)).toEqual({
    baseY: 0,
    topY: 20,
    heightKnown: true,
  });
  const p913 = b911.parts!.find((p) => p.localId.includes("way-913"))!;
  expect(p913.baseElevation).toBe(0);
  expect(p913.wallHeight).toBe(10);
  expect(p913.attributes?.["baseElevation"]?.quality).toBe("source_only");
  expect(p913.attributes?.["wallHeight"]?.quality).toBe("source_only");
  const b914 = groundPartDefaultResult.buildings.find((b) => b.localId.includes("way-914"))!;
  expect(b914.baseElevation).toBeCloseTo(6.4, 6);
  const p915 = b914.parts!.find((p) => p.localId.includes("way-915"))!;
  expect(p915.baseElevation).toBe(0);
  expect(p915.wallHeight).toBe(20);
  expect(p915.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(p915.attributes?.["baseElevation"]).toBeUndefined();
  expect(assessWallHeight(p915, false)).toEqual({
    status: "known",
    renderedHeight: 20,
  });
});

test("preserves total source top elevation on pitched roofs with nonzero min_height and explicit roof:height", () => {
  const mkPoly = (lonSpan = 0.0001, latSpan = 0.0001) => ({
    type: "Polygon" as const,
    coordinates: [
      [
        [0.6, 0.4],
        [0.6 + lonSpan, 0.4],
        [0.6 + lonSpan, 0.4 + latSpan],
        [0.6, 0.4 + latSpan],
        [0.6, 0.4],
      ],
    ],
  });
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "way/950",
          properties: {
            building: "yes",
            min_height: "15",
            height: "20",
            "roof:shape": "gabled",
          },
          geometry: mkPoly(),
        },
        {
          type: "Feature",
          id: "way/951",
          properties: {
            "building:part": "yes",
            "building:parent": "way/950",
            height: "20",
            "roof:shape": "hipped",
          },
          geometry: mkPoly(0.00008, 0.00008),
        },
        {
          type: "Feature",
          id: "way/951b",
          properties: {
            "building:part": "yes",
            "building:parent": "way/950",
            min_height: "15",
            height: "20",
            "roof:shape": "hipped",
          },
          geometry: mkPoly(0.00007, 0.00007),
        },
        {
          type: "Feature",
          id: "way/952",
          properties: {
            "building:part": "yes",
            "building:parent": "way/950",
            min_height: "18",
            height: "20",
            "roof:shape": "gabled",
            "roof:height": "2",
          },
          geometry: mkPoly(0.00006, 0.00006),
        },
        {
          type: "Feature",
          id: "way/953",
          properties: {
            building: "yes",
            min_height: "15",
            height: "20",
            "roof:shape": "gabled",
            "roof:height": "2",
          },
          geometry: mkPoly(),
        },
        {
          type: "Feature",
          id: "way/954",
          properties: {
            building: "yes",
            height: "10",
            "roof:shape": "gabled",
          },
          geometry: mkPoly(),
        },
      ],
    },
    {
      origin,
      datasetRevision: "pitched-total-height-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  const b950 = world.buildings.find((b) => b.localId.includes("way-950"))!;
  expect(b950.baseElevation).toBe(15);
  expect(b950.wallHeight).toBeGreaterThan(0);
  expect(b950.roofHeight).toBeGreaterThan(0);
  expect(b950.baseElevation! + b950.wallHeight + b950.roofHeight!).toBeCloseTo(20, 6);
  expect(
    b950.baseElevation! +
      b950.wallHeight +
      renderedRoofAllowance(b950.geometry, b950.roofType, b950.roofHeight, false),
  ).toBeCloseTo(20, 6);
  expect(assessWallHeight(b950, false)).toEqual({
    status: "inferred",
    renderedHeight: b950.wallHeight,
  });
  expect(b950.attributes?.["wallHeight"]?.quality).toBe("inferred");
  expect(b950.attributes?.["roofHeight"]?.quality).toBe("inferred");

  const groundDefaultHippedPart = b950.parts!.find((p) => p.localId.includes("way-951"))!;
  expect(groundDefaultHippedPart.baseElevation).toBe(0);
  expect(groundDefaultHippedPart.wallHeight + groundDefaultHippedPart.roofHeight!).toBeCloseTo(
    20,
    6,
  );
  expect(groundDefaultHippedPart.attributes?.["wallHeight"]?.quality).toBe("inferred");
  expect(groundDefaultHippedPart.attributes?.["roofHeight"]?.quality).toBe("inferred");

  const elevatedHippedPart = b950.parts!.find((p) => p.localId.includes("way-951b"))!;
  expect(elevatedHippedPart.baseElevation).toBe(15);
  expect(15 + elevatedHippedPart.wallHeight + elevatedHippedPart.roofHeight!).toBeCloseTo(20, 6);
  expect(elevatedHippedPart.attributes?.["baseElevation"]?.quality).toBe("source_only");
  expect(elevatedHippedPart.attributes?.["wallHeight"]?.quality).toBe("inferred");
  expect(elevatedHippedPart.attributes?.["roofHeight"]?.quality).toBe("inferred");

  const roofOnlyPart = b950.parts!.find((p) => p.localId.includes("way-952"))!;
  expect(roofOnlyPart.baseElevation).toBe(18);
  expect(roofOnlyPart.wallHeight).toBe(0);
  expect(roofOnlyPart.roofHeight).toBe(2);
  expect(roofOnlyPart.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(roofOnlyPart.attributes?.["roofHeight"]?.quality).toBe("source_only");

  const b953 = world.buildings.find((b) => b.localId.includes("way-953"))!;
  expect(b953.baseElevation).toBe(15);
  expect(b953.wallHeight).toBe(3);
  expect(b953.roofHeight).toBe(2);
  expect(b953.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(b953.attributes?.["roofHeight"]?.quality).toBe("source_only");

  const b954 = world.buildings.find((b) => b.localId.includes("way-954"))!;
  expect(b954.baseElevation).toBeUndefined();
  expect(b954.wallHeight).toBeGreaterThan(0);
  expect(b954.roofHeight).toBeGreaterThan(0);
  expect(b954.wallHeight + b954.roofHeight!).toBeCloseTo(10, 6);
  expect(b954.attributes?.["wallHeight"]?.quality).toBe("inferred");
  expect(b954.attributes?.["roofHeight"]?.quality).toBe("inferred");
  for (const element of [b950, groundDefaultHippedPart, b954]) {
    expect(element.attributes?.["height"]).toMatchObject({
      source: "osm",
      quality: "source_only",
    });
  }
  expect(assessWallHeight(b954, false)).toEqual({
    status: "inferred",
    renderedHeight: b954.wallHeight,
  });
});

test("preserves source top height when pitched roof normalization falls back flat", () => {
  const lShape = {
    type: "Polygon" as const,
    coordinates: [
      [
        [0.6, 0.4],
        [0.60012, 0.4],
        [0.60012, 0.40006],
        [0.60006, 0.40006],
        [0.60006, 0.40012],
        [0.6, 0.40012],
        [0.6, 0.4],
      ],
    ],
  };
  const mkRect = (lonSpan: number, latSpan: number) => ({
    type: "Polygon" as const,
    coordinates: [
      [
        [0.6, 0.4],
        [0.6 + lonSpan, 0.4],
        [0.6 + lonSpan, 0.4 + latSpan],
        [0.6, 0.4 + latSpan],
        [0.6, 0.4],
      ],
    ],
  });

  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "way/960",
          properties: { building: "yes", height: "12", "roof:shape": "gabled", "roof:height": "3" },
          geometry: lShape,
        },
        {
          type: "Feature",
          id: "way/961",
          properties: {
            building: "yes",
            min_height: "4",
            height: "12",
            "roof:shape": "hipped",
            "roof:height": "3",
          },
          geometry: lShape,
        },
        {
          type: "Feature",
          id: "way/962",
          properties: { building: "yes", height: "12", "roof:shape": "gabled", "roof:height": "3" },
          geometry: mkRect(0.000003, 0.000003),
        },
        {
          type: "Feature",
          id: "way/963",
          properties: { building: "yes", height: "12", "roof:shape": "flat", "roof:height": "3" },
          geometry: mkRect(0.0001, 0.0001),
        },
        {
          type: "Feature",
          id: "way/964",
          properties: {
            building: "yes",
            "building:levels": "3",
            "roof:shape": "gabled",
            "roof:height": "2.5",
          },
          geometry: lShape,
        },
        {
          type: "Feature",
          id: "way/965",
          properties: { building: "yes", height: "12", "roof:shape": "gabled", "roof:height": "3" },
          geometry: mkRect(0.0001, 0.0001),
        },
      ],
    },
    {
      origin,
      datasetRevision: "flat-fallback-top-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );

  const lGabled = world.buildings.find((b) => b.localId.includes("way-960"))!;
  expect(lGabled.wallHeight).toBe(12);
  expect(lGabled.roofHeight).toBeUndefined();
  expect(renderedRoofAllowance(lGabled.geometry, lGabled.roofType, lGabled.roofHeight, false)).toBe(
    0,
  );

  const lHippedMin = world.buildings.find((b) => b.localId.includes("way-961"))!;
  expect(lHippedMin.baseElevation).toBe(4);
  expect(lHippedMin.wallHeight).toBe(8);
  expect(lHippedMin.roofHeight).toBeUndefined();
  expect(
    lHippedMin.baseElevation! +
      lHippedMin.wallHeight +
      renderedRoofAllowance(lHippedMin.geometry, lHippedMin.roofType, lHippedMin.roofHeight, false),
  ).toBe(12);

  const tinyGabled = world.buildings.find((b) => b.localId.includes("way-962"))!;
  expect(tinyGabled.wallHeight).toBe(12);
  expect(tinyGabled.roofHeight).toBeUndefined();
  expect(
    renderedRoofAllowance(tinyGabled.geometry, tinyGabled.roofType, tinyGabled.roofHeight, false),
  ).toBe(0);

  const flatWithRoofHeight = world.buildings.find((b) => b.localId.includes("way-963"))!;
  expect(flatWithRoofHeight.wallHeight).toBe(12);
  expect(flatWithRoofHeight.roofHeight).toBeUndefined();
  expect(
    renderedRoofAllowance(
      flatWithRoofHeight.geometry,
      flatWithRoofHeight.roofType,
      flatWithRoofHeight.roofHeight,
      false,
    ),
  ).toBe(0);

  const lLevels = world.buildings.find((b) => b.localId.includes("way-964"))!;
  expect(lLevels.wallHeight).toBeCloseTo(12.1, 6);
  expect(lLevels.roofHeight).toBeUndefined();
  expect(renderedRoofAllowance(lLevels.geometry, lLevels.roofType, lLevels.roofHeight, false)).toBe(
    0,
  );
  expect(
    renderedBuildingElementTopElevation(lLevels, 0, Infinity, undefined, false).topY,
  ).toBeCloseTo(12.1, 6);

  const rectGabled = world.buildings.find((b) => b.localId.includes("way-965"))!;
  expect(rectGabled.wallHeight).toBe(9);
  expect(rectGabled.roofHeight).toBe(3);
  expect(
    renderedRoofAllowance(rectGabled.geometry, rectGabled.roofType, rectGabled.roofHeight, false),
  ).toBe(3);
});

test("rejects impossible negative or inverted building vertical ranges", () => {
  const outerRing = [
    [0.6, 0.4],
    [0.6002, 0.4],
    [0.6002, 0.4002],
    [0.6, 0.4002],
    [0.6, 0.4],
  ];
  const innerRing = [
    [0.60004, 0.40004],
    [0.60016, 0.40004],
    [0.60016, 0.40016],
    [0.60004, 0.40016],
    [0.60004, 0.40004],
  ];
  const opts = {
    origin,
    datasetRevision: "invalid-vertical-range-test",
    source: { kind: "osm" as const, revision: "1", licence: "ODbL-1.0" },
  };
  const expectInvalid = (features: Parameters<typeof normalizeGeoJsonSource>[0]["features"]) => {
    expect(() => normalizeGeoJsonSource({ type: "FeatureCollection", features }, opts)).toThrow(
      "GEOJSON_VERTICAL_RANGE_INVALID",
    );
  };

  for (const props of [
    { building: "yes", "building:levels": "2;3" },
    { building: "yes", "building:levels": "unit2" },
    { building: "yes", "building:levels": 25, "building:min_level": "1;2" },
    { building: "yes", "building:levels": 5, "building:min_level": "1st" },
    { building: "yes", levels: "3?", min_level: "1" },
    { building: "yes", levels: 5, min_level: "1st" },
    { building: "yes", height: "-5" },
    { building: "yes", height: "0" },
    { building: "yes", height: "10", min_height: "15" },
    { building: "yes", height: "15", min_height: "15" },
    { building: "yes", height: "5", "building:min_level": "2" },
    { building: "yes", "building:levels": "2", "building:min_level": "3" },
    { building: "yes", "building:levels": "2", "building:min_level": "3", height: "16" },
    { building: "yes", "building:levels": "2", "building:min_level": "3", min_height: "10" },
    { building: "yes", "building:levels": "0" },
    { building: "yes", min_height: "-1", height: "10" },
    { building: "yes", "building:min_level": "-1", "building:levels": "2" },
    { building: "yes", "building:levels": "-2" },
    { building: "yes", height: "10", "roof:shape": "gabled", "roof:height": "-1" },
    { building: "yes", height: "10", min_height: "8", "roof:shape": "gabled", "roof:height": "5" },
  ]) {
    expectInvalid([
      {
        type: "Feature",
        id: "way/invalid-bldg",
        properties: props,
        geometry: { type: "Polygon", coordinates: [outerRing] },
      },
    ]);
  }

  expectInvalid([
    {
      type: "Feature",
      id: "way/valid-sky-parent",
      properties: { building: "yes", min_height: "15", height: "20" },
      geometry: { type: "Polygon", coordinates: [outerRing] },
    },
    {
      type: "Feature",
      id: "way/inverted-own-min-part",
      properties: {
        "building:part": "yes",
        "building:parent": "way/valid-sky-parent",
        min_height: "15",
        height: "10",
      },
      geometry: { type: "Polygon", coordinates: [innerRing] },
    },
  ]);

  // Explicit min_height exceeding estimated levels * 3.2 m preserves source baseElevation and leaves wallHeight unknown instead of aborting normalization.
  for (const { props, expectedBase, expectedLevels, expectedRoofHeight } of [
    {
      props: { building: "yes", "building:levels": "3", min_height: "10" },
      expectedBase: 10,
      expectedLevels: 3,
      expectedRoofHeight: undefined,
    },
    {
      props: { building: "yes", "building:levels": "2", min_height: "10" },
      expectedBase: 10,
      expectedLevels: 2,
      expectedRoofHeight: undefined,
    },
    {
      props: { building: "yes", "building:levels": "3", min_height: "9.6" },
      expectedBase: 9.6,
      expectedLevels: 3,
      expectedRoofHeight: undefined,
    },
    {
      props: {
        building: "yes",
        "building:levels": "3",
        min_height: "10",
        "roof:shape": "gabled",
        "roof:height": "2.5",
      },
      expectedBase: 10,
      expectedLevels: 3,
      expectedRoofHeight: 2.5,
    },
  ]) {
    const world = normalizeGeoJsonSource(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "way/valid-high-min-levels",
            properties: props,
            geometry: { type: "Polygon", coordinates: [outerRing] },
          },
        ],
      },
      opts,
    );
    const bldg = world.buildings[0]!;
    expect(bldg.baseElevation).toBe(expectedBase);
    expect(bldg.attributes?.["baseElevation"]?.quality).toBe("source_only");
    expect(bldg.levels).toBe(expectedLevels);
    expect(bldg.wallHeight).toBe(0);
    expect(bldg.attributes?.["wallHeight"]?.quality).toBe("unknown");
    expect(bldg.roofHeight).toBe(expectedRoofHeight);
    expect(assessWallHeight(bldg, false)).toEqual({ status: "unknown", renderedHeight: 0 });
  }

  const groundShortPartWorld = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "way/valid-sky-parent",
          properties: { building: "yes", min_height: "15", height: "20" },
          geometry: { type: "Polygon", coordinates: [outerRing] },
        },
        {
          type: "Feature",
          id: "way/ground-default-part",
          properties: {
            "building:part": "yes",
            "building:parent": "way/valid-sky-parent",
            height: "10",
          },
          geometry: { type: "Polygon", coordinates: [innerRing] },
        },
      ],
    },
    {
      origin,
      datasetRevision: "valid-short-part-under-sky-parent",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    },
  );
  const skyParent = groundShortPartWorld.buildings.find((b) =>
    b.localId.includes("valid-sky-parent"),
  )!;
  expect(skyParent.parts?.[0]?.baseElevation).toBe(0);
  expect(skyParent.parts?.[0]?.wallHeight).toBe(10);
});

function roofFixture() {
  const poly = {
    type: "Polygon" as const,
    coordinates: [
      [
        [0.6, 0.4],
        [0.6001, 0.4],
        [0.6001, 0.40008],
        [0.6, 0.40008],
        [0.6, 0.4],
      ],
    ],
  };
  const opts = {
    origin,
    datasetRevision: "float-roof-only-test",
    source: { kind: "osm" as const, revision: "1", licence: "ODbL-1.0" },
  };
  return { poly, opts };
}

test("accepts zero-wall pitched roofs when float subtraction underflows roof:height by epsilon", () => {
  const { poly, opts } = roofFixture();
  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "way/970",
          properties: { building: "yes", height: "8.2" },
          geometry: poly,
        },
        {
          type: "Feature",
          id: "way/971",
          properties: {
            "building:part": "yes",
            "building:parent": "way/970",
            height: "8.2",
            min_height: "6.2",
            "roof:shape": "gabled",
            "roof:height": "2",
          },
          geometry: poly,
        },
      ],
    },
    opts,
  );
  const parent = world.buildings.find((b) => b.localId.includes("way-970"))!;
  const roofOnlyPart = parent.parts!.find((p) => p.localId.includes("way-971"))!;
  expect(roofOnlyPart.baseElevation).toBe(6.2);
  expect(roofOnlyPart.wallHeight).toBe(0);
  expect(roofOnlyPart.roofHeight).toBe(2);

  expect(() =>
    normalizeGeoJsonSource(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "way/972",
            properties: {
              building: "yes",
              height: "8.2",
              min_height: "6.2",
              "roof:shape": "gabled",
              "roof:height": "2.01",
            },
            geometry: poly,
          },
        ],
      },
      opts,
    ),
  ).toThrow("GEOJSON_VERTICAL_RANGE_INVALID");
});

test("preserves the remaining wall storey when an inferred base reaches the eaves", () => {
  const { poly, opts } = roofFixture();
  const normalize = (height: number, minHeight?: number) =>
    normalizeGeoJsonSource(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: poly,
            properties: {
              building: "yes",
              height,
              "building:levels": 6,
              "building:min_level": 5,
              "roof:shape": "gabled",
              "roof:height": 2,
              ...(minHeight === undefined ? {} : { min_height: minHeight }),
            },
          },
        ],
      },
      opts,
    ).buildings[0]!;

  for (const height of [18, 18 + 5e-10]) {
    const building = normalize(height);
    expect(building.baseElevation).toBeCloseTo(40 / 3, 6);
    expect(building.wallHeight).toBeCloseTo(8 / 3, 6);
    expect(building.roofHeight).toBe(2);
    expect(building.baseElevation! + building.wallHeight + building.roofHeight!).toBeCloseTo(
      height,
      9,
    );
    expect(building.attributes?.["baseElevation"]?.quality).toBe("inferred");
    expect(building.attributes?.["wallHeight"]?.quality).toBe("inferred");
    expect(building.attributes?.["roofHeight"]?.quality).toBe("source_only");
  }

  expect(normalize(18, 16)).toMatchObject({
    baseElevation: 16,
    wallHeight: 0,
    roofHeight: 2,
    attributes: {
      baseElevation: { quality: "source_only" },
      wallHeight: { quality: "source_only" },
    },
  });
});

for (const tag of ["building", "building:part"] as const) {
  test(`derives the base of ${tag}=roof from the sourced top and roof thickness`, async () => {
    const { poly, opts } = roofFixture();
    const isPart = tag === "building:part";
    const corners = poly.coordinates[0]!.slice(0, -1);
    const nodes = corners.flatMap((corner, index) => {
      const lon = corner[0]!;
      const lat = corner[1]!;
      const opposite = corners[(index + 2) % 4]!;
      return [
        { type: "node", id: index + 1, lon, lat },
        {
          type: "node",
          id: index + 5,
          lon: 2 * lon - opposite[0]!,
          lat: 2 * lat - opposite[1]!,
        },
      ];
    });
    const parent = {
      type: "way",
      id: 10,
      nodes: [5, 6, 7, 8, 5],
      tags: { building: "yes", height: "12" },
    };
    const normalize = async (extra: Record<string, string> = {}, minLevel: string | null = "2") => {
      const roof = {
        type: "way",
        id: 11,
        nodes: [1, 2, 3, 4, 1],
        tags: {
          ...(isPart
            ? { building: "yes", "building:part": "roof", "building:parent": "way/10" }
            : { building: "roof" }),
          "building:levels": "2",
          ...(minLevel === null ? {} : { "building:min_level": minLevel }),
          height: "8",
          "roof:shape": "gabled",
          "roof:height": "2",
          ...extra,
        },
      };
      const elements = isPart ? [...nodes, parent, roof] : [...nodes, roof];
      const fetchFn = Object.assign(async () => Response.json({ elements }), {
        preconnect: () => undefined,
      });
      const { check } = await fetchOsmBuildingsSnapshot({ origin: opts.origin, fetchFn });
      const building = normalizeGeoJsonSource(check.collection, opts).buildings[0]!;
      return isPart ? building.parts![0]! : building;
    };

    const roof = await normalize();
    expect(roof).toMatchObject({
      levels: 2,
      baseElevation: 6,
      wallHeight: 0,
      roofHeight: 2,
      roofType: "gabled",
      attributes: {
        baseElevation: { quality: "inferred" },
        wallHeight: { quality: "inferred" },
        roofHeight: { source: "osm", quality: "source_only" },
      },
    });
    expect(renderedBuildingElementTopElevation(roof, 0, Infinity, undefined, false)).toEqual({
      baseY: 6,
      topY: 8,
      heightKnown: true,
    });
    for (const minLevel of [null, "0"]) {
      expect(await normalize({ "building:levels": "0" }, minLevel)).toMatchObject({
        baseElevation: 6,
        wallHeight: 0,
        roofHeight: 2,
      });
    }
    expect(await normalize({ height: "10" })).toMatchObject({
      baseElevation: 8,
      wallHeight: 0,
      roofHeight: 2,
    });
    await expect(normalize({ min_height: "6.4" })).rejects.toThrow(
      "GEOJSON_VERTICAL_RANGE_INVALID",
    );
    await expect(normalize({ "roof:height": "9" })).rejects.toThrow(
      "GEOJSON_VERTICAL_RANGE_INVALID",
    );
  });

  test(`keeps unmeasured ${tag}=roof thickness unknown when levels equal min_level`, () => {
    const { poly, opts } = roofFixture();
    const isPart = tag === "building:part";
    const parent: GeoJsonFeature = {
      type: "Feature",
      id: "parent",
      geometry: poly,
      properties: { building: "yes", height: 12 },
    };
    const normalize = (height?: number) => {
      const roof: GeoJsonFeature = {
        type: "Feature",
        geometry: poly,
        properties: {
          ...(isPart
            ? { building: "yes", "building:part": "roof", "building:parent": parent.id }
            : { building: "roof" }),
          "building:levels": "2",
          "building:min_level": "2",
          "roof:levels": "1",
          min_height: "9",
          ...(height === undefined ? {} : { height }),
        },
      };
      const world = normalizeGeoJsonSource(
        { type: "FeatureCollection", features: isPart ? [parent, roof] : [roof] },
        opts,
      );
      const building = world.buildings[0]!;
      return isPart ? building.parts![0]! : building;
    };

    const roof = normalize();
    expect(roof).toMatchObject({
      levels: 2,
      baseElevation: 9,
      wallHeight: 0,
      attributes: {
        baseElevation: { quality: "source_only" },
        wallHeight: { quality: "unknown" },
      },
    });
    expect(roof.roofHeight).toBeUndefined();
    expect(() => normalize(8)).toThrow("GEOJSON_VERTICAL_RANGE_INVALID");
  });
}

test("preserves flat and non-prism roof-only parts with levels=0 and positive roof:height", () => {
  const poly = {
    type: "Polygon" as const,
    coordinates: [
      [
        [0.6, 0.4],
        [0.6001, 0.4],
        [0.6001, 0.40008],
        [0.6, 0.40008],
        [0.6, 0.4],
      ],
    ],
  };
  const lPoly = {
    type: "Polygon" as const,
    coordinates: [
      [
        [0.6, 0.4],
        [0.6001, 0.4],
        [0.6001, 0.40005],
        [0.60005, 0.40005],
        [0.60005, 0.40008],
        [0.6, 0.40008],
        [0.6, 0.4],
      ],
    ],
  };
  const opts = {
    origin,
    datasetRevision: "flat-roof-only-parts",
    source: { kind: "osm" as const, revision: "1", licence: "ODbL-1.0" },
  };

  const world = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "way/980",
          properties: { building: "yes", height: "12" },
          geometry: poly,
        },
        {
          type: "Feature",
          id: "way/981",
          properties: {
            "building:part": "roof",
            "building:parent": "way/980",
            "building:levels": "0",
            "roof:shape": "flat",
            "roof:height": "2.5",
          },
          geometry: poly,
        },
        {
          type: "Feature",
          id: "way/982",
          properties: {
            "building:part": "roof",
            "building:parent": "way/980",
            "building:levels": "2",
            "building:min_level": "2",
            "roof:shape": "flat",
            "roof:height": "2.5",
          },
          geometry: poly,
        },
        {
          type: "Feature",
          id: "way/983",
          properties: {
            "building:part": "roof",
            "building:parent": "way/980",
            "building:levels": "0",
            "roof:shape": "gabled",
            "roof:height": "2.5",
          },
          geometry: lPoly,
        },
        {
          type: "Feature",
          id: "way/985",
          properties: {
            "building:part": "roof",
            "building:parent": "way/980",
            min_height: "9",
            "roof:shape": "gabled",
            "roof:height": "2.5",
          },
          geometry: poly,
        },
        {
          type: "Feature",
          id: "way/986",
          properties: {
            "building:part": "roof",
            "building:parent": "way/980",
            min_height: "9",
            "roof:shape": "flat",
            "roof:height": "2.5",
          },
          geometry: poly,
        },
        {
          type: "Feature",
          id: "way/987",
          properties: {
            "building:part": "roof",
            "building:parent": "way/980",
            min_height: "9",
            "roof:shape": "gabled",
            "roof:height": "2.5",
          },
          geometry: lPoly,
        },
        ...[
          { id: "zero-pitched", shape: "gabled", geometry: poly },
          { id: "zero-flat", shape: "flat", geometry: poly },
          { id: "zero-fallback", shape: "gabled", geometry: lPoly },
        ].flatMap(({ id, shape, geometry }) =>
          [undefined, 5, 9].map((base): GeoJsonFeature => ({
            type: "Feature",
            id: base === undefined ? id : id.replace("zero-", "equal-" + base + "-"),
            geometry,
            properties: {
              "building:part": "roof",
              "building:parent": "way/980",
              "building:levels": base === undefined ? "0" : "2",
              ...(base === undefined ? {} : { "building:min_level": "2" }),
              min_height: String(base ?? 9),
              "roof:shape": shape,
              "roof:height": "2.5",
            },
          })),
        ),
      ],
    },
    opts,
  );
  const parent = world.buildings.find((b) => b.localId.includes("way-980"))!;
  const flatGround = parent.parts!.find((p) => p.localId.includes("way-981"))!;
  const flatElevated = parent.parts!.find((p) => p.localId.includes("way-982"))!;
  const nonPrismGabled = parent.parts!.find((p) => p.localId.includes("way-983"))!;
  const pitchedNoLevels = parent.parts!.find((p) => p.localId.includes("way-985"))!;
  const flatNoLevels = parent.parts!.find((p) => p.localId.includes("way-986"))!;
  const nonPrismNoLevels = parent.parts!.find((p) => p.localId.includes("way-987"))!;

  expect(flatGround.wallHeight).toBe(2.5);
  expect(flatGround.roofHeight).toBeUndefined();
  expect(flatElevated.baseElevation).toBeCloseTo(6.4, 6);
  expect(flatElevated.wallHeight).toBe(2.5);
  expect(flatElevated.roofHeight).toBeUndefined();
  expect(nonPrismGabled.wallHeight).toBe(2.5);
  expect(nonPrismGabled.roofHeight).toBeUndefined();

  expect(pitchedNoLevels.baseElevation).toBe(9);
  expect(pitchedNoLevels.wallHeight).toBe(0);
  expect(pitchedNoLevels.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(pitchedNoLevels.roofHeight).toBe(2.5);
  expect(pitchedNoLevels.attributes?.["roofHeight"]?.quality).toBe("source_only");
  expect(assessWallHeight(pitchedNoLevels, false)).toEqual({ status: "known", renderedHeight: 0 });
  expect(
    renderedBuildingElementTopElevation(pitchedNoLevels, 0, Infinity, undefined),
  ).toMatchObject({
    baseY: 9,
    topY: 11.5,
    heightKnown: true,
  });

  expect(flatNoLevels.baseElevation).toBe(9);
  expect(flatNoLevels.wallHeight).toBe(2.5);
  expect(flatNoLevels.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(flatNoLevels.roofHeight).toBeUndefined();
  expect(assessWallHeight(flatNoLevels, false)).toEqual({ status: "known", renderedHeight: 2.5 });
  expect(renderedBuildingElementTopElevation(flatNoLevels, 0, Infinity, undefined)).toMatchObject({
    baseY: 9,
    topY: 11.5,
    heightKnown: true,
  });

  expect(nonPrismNoLevels.baseElevation).toBe(9);
  expect(nonPrismNoLevels.wallHeight).toBe(2.5);
  expect(nonPrismNoLevels.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(nonPrismNoLevels.roofHeight).toBeUndefined();
  expect(
    renderedBuildingElementTopElevation(nonPrismNoLevels, 0, Infinity, undefined),
  ).toMatchObject({
    baseY: 9,
    topY: 11.5,
    heightKnown: true,
  });

  for (const [id, reference] of [
    ["zero-pitched", pitchedNoLevels],
    ["zero-flat", flatNoLevels],
    ["zero-fallback", nonPrismNoLevels],
  ] as const) {
    for (const base of [5, 9]) {
      const elevated = parent.parts!.find((candidate) =>
        candidate.localId.includes(id.replace("zero-", "equal-" + base + "-")),
      )!;
      expect(elevated.baseElevation).toBe(base);
      expect(elevated.wallHeight).toBe(reference.wallHeight);
      expect(elevated.roofHeight).toBe(reference.roofHeight);
      expect(renderedBuildingElementTopElevation(elevated, 0)).toMatchObject({
        baseY: base,
        topY: base + 2.5,
        heightKnown: true,
      });
    }
    const part = parent.parts!.find((candidate) => candidate.localId.includes(id))!;
    expect(part.levels).toBe(0);
    expect(part.attributes?.["levels"]?.quality).toBe("source_only");
    expect(part.baseElevation).toBe(reference.baseElevation);
    expect(part.wallHeight).toBe(reference.wallHeight);
    expect(part.roofHeight).toBe(reference.roofHeight);
    expect(part.attributes?.["wallHeight"]).toEqual(reference.attributes?.["wallHeight"]);
    expect(part.attributes?.["roofHeight"]).toEqual(reference.attributes?.["roofHeight"]);
    expect(renderedBuildingElementTopElevation(part, 0)).toEqual({
      baseY: 9,
      topY: 11.5,
      heightKnown: true,
    });
  }

  const nonRoofWorld = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "way/988",
          properties: { building: "yes", "roof:shape": "gabled", "roof:height": "2.5" },
          geometry: poly,
        },
      ],
    },
    opts,
  );
  expect(nonRoofWorld.buildings[0]!.attributes?.["wallHeight"]?.quality).toBe("unknown");
  expect(assessWallHeight(nonRoofWorld.buildings[0]!, false).status).toBe("unknown");

  expect(() =>
    normalizeGeoJsonSource(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "way/984",
            properties: { building: "yes", "building:levels": "0", "roof:shape": "flat" },
            geometry: poly,
          },
        ],
      },
      opts,
    ),
  ).toThrow("GEOJSON_VERTICAL_RANGE_INVALID");
});
