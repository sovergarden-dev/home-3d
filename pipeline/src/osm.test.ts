import { expect, test } from "bun:test";
import { enuToGeodetic } from "../../src/geo/enu";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  fetchOsmBuildingsSnapshot,
  refreshOsmBuildingsSnapshot,
  sanitizeTags,
  writeSnapshotAtomically,
} from "./fetch-home-300m-inputs";
import { normalizeGeoJsonSource, normalizeGeoJsonSourceWithAliases } from "./normalize";
import {
  DEFAULT_PUBLISHED_FILE_MODE,
  recoverWriteJournal,
  resolveRebuildLockPath,
  sweepTargetTempFiles,
  withRebuildLock,
} from "./rebuild-home-300m";
import {
  renderedBuildingElementTopElevation,
  signedRingArea,
  validateSurfaceGeometry,
} from "../../src/world/geometry";
import {
  osmOverpassToGeoJson,
  osmOverpassToGeoJsonWithDiagnostics,
  type OsmOverpassSnapshot,
} from "./osm";

// Real Overpass elements carry a `version` the converter ignores.
type OsmElementFixture = OsmOverpassSnapshot["elements"][number] & { version?: number };

test("converts a synthetic OSM Overpass node/way snapshot to GeoJSON without guessing geometry", () => {
  const result = osmOverpassToGeoJson({
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6001, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4001 },
      {
        type: "way",
        id: 10,
        nodes: [1, 2, 3, 4, 1],
        tags: { building: "yes", "building:levels": "2" },
      },
      { type: "way", id: 11, nodes: [1, 3], tags: { highway: "residential", oneway: "yes" } },
    ],
  });

  expect(result.type).toBe("FeatureCollection");
  expect(result.features).toHaveLength(2);
  expect(result.features.find((feature) => feature.id === "way/10")?.geometry?.type).toBe(
    "Polygon",
  );
  expect(result.features.find((feature) => feature.id === "way/11")?.geometry?.type).toBe(
    "LineString",
  );
});

test("assembles split reversed outer and inner rings into the smallest containing outer deterministically across input shuffle", () => {
  const nodes = [
    // Outer 1 (west square)
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.6002, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.6002, lat: 0.4002 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.4002 },
    // Outer 2 (east larger square with a split courtyard hole + island inside hole)
    { type: "node" as const, id: 10, lon: 0.6005, lat: 0.4 },
    { type: "node" as const, id: 11, lon: 0.601, lat: 0.4 },
    { type: "node" as const, id: 12, lon: 0.601, lat: 0.4005 },
    { type: "node" as const, id: 13, lon: 0.6005, lat: 0.4005 },
    // Inner inside Outer 2 (split into two open ways, second reversed with duplicate join node)
    { type: "node" as const, id: 20, lon: 0.6006, lat: 0.4001 },
    { type: "node" as const, id: 21, lon: 0.6009, lat: 0.4001 },
    { type: "node" as const, id: 22, lon: 0.6009, lat: 0.4004 },
    { type: "node" as const, id: 23, lon: 0.6006, lat: 0.4004 },
    // Outer 3 (island nested strictly inside Inner hole of Outer 2)
    { type: "node" as const, id: 30, lon: 0.6007, lat: 0.4002 },
    { type: "node" as const, id: 31, lon: 0.6008, lat: 0.4002 },
    { type: "node" as const, id: 32, lon: 0.6008, lat: 0.4003 },
    { type: "node" as const, id: 33, lon: 0.6007, lat: 0.4003 },
    // Unused label node referenced by non-boundary role
    { type: "node" as const, id: 99, lon: 0.60075, lat: 0.40025 },
  ];

  const ways = [
    // Closed outer 1 with duplicate building=yes matching relation (should suppress standalone shell)
    { type: "way" as const, id: 101, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
    // Split open outer 2, second segment reversed
    { type: "way" as const, id: 102, nodes: [10, 11, 12] },
    { type: "way" as const, id: 103, nodes: [10, 13, 12] },
    // Split open inner hole inside outer 2, second reversed and consecutive duplicate 23
    { type: "way" as const, id: 104, nodes: [20, 21, 22] },
    { type: "way" as const, id: 105, nodes: [20, 23, 23, 22] },
    // Outer island inside hole with independent tags -> must emit STANDALONE_OUTER_REQUIRES_REVIEW and keep standalone
    {
      type: "way" as const,
      id: 106,
      nodes: [30, 31, 32, 33, 30],
      tags: { building: "yes", height: "12" },
    },
  ];

  const relation = {
    type: "relation" as const,
    id: 500,
    tags: { type: "multipolygon", building: "yes" },
    members: [
      { type: "way" as const, ref: 104, role: "inner" },
      { type: "way" as const, ref: 103, role: "" },
      { type: "way" as const, ref: 101, role: "outer" },
      { type: "way" as const, ref: 105, role: "inner" },
      { type: "way" as const, ref: 102, role: "outer" },
      { type: "way" as const, ref: 106, role: "outer" },
      { type: "node" as const, ref: 99, role: "label" },
    ],
  };

  const forward = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [...nodes, ...ways, relation],
  });
  const reversed = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      { ...relation, members: [...relation.members].reverse() },
      ...[...ways].reverse(),
      ...[...nodes].reverse(),
    ],
  });

  expect(forward).toEqual(reversed);
  expect(forward.diagnostics).toEqual([
    {
      elementId: "relation/500",
      memberId: "way/106",
      code: "STANDALONE_OUTER_REQUIRES_REVIEW",
      severity: "review",
    },
  ]);

  const relFeature = forward.collection.features.find((ft) => ft.id === "relation/500");
  expect(relFeature?.geometry?.type).toBe("MultiPolygon");
  const mp = (relFeature!.geometry as { type: "MultiPolygon"; coordinates: number[][][][] })
    .coordinates;
  expect(mp).toHaveLength(3);
  // First outer stays hole-free; second outer receives the hole (only one component has >1 rings)
  const holeCounts = mp.map((poly) => poly.length - 1).sort();
  expect(holeCounts).toEqual([0, 0, 1]);
  // Standalone way/101 suppressed; standalone way/106 retained because of independent height tag
  expect(forward.collection.features.some((ft) => ft.id === "way/101")).toBe(false);
  expect(forward.collection.features.some((ft) => ft.id === "way/106")).toBe(true);

  // Review-only diagnostics must remain allowed by the strict collection API
  const strictCollection = osmOverpassToGeoJson({
    version: 0.6,
    elements: [...nodes, ...ways, relation],
  });
  expect(strictCollection.features).toEqual(forward.collection.features);
});

test("rejects malformed multipolygons with deterministic diagnostics and preserves standalone member outlines", () => {
  const baseNodes = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.6005, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.6005, lat: 0.4005 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.4005 },
    // Touching hole shares node 1 coordinate on outer boundary
    { type: "node" as const, id: 5, lon: 0.6002, lat: 0.4 },
    { type: "node" as const, id: 6, lon: 0.6002, lat: 0.4002 },
    { type: "node" as const, id: 7, lon: 0.6, lat: 0.4002 },
  ];

  // 1. Hole touching outer boundary
  const touchingSnapshot: OsmOverpassSnapshot = {
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 201, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      { type: "way", id: 202, nodes: [1, 5, 6, 7, 1], tags: { building: "yes" } },
      {
        type: "relation",
        id: 601,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 201, role: "outer" },
          { type: "way", ref: 202, role: "inner" },
        ],
      },
    ],
  };
  const touching = osmOverpassToGeoJsonWithDiagnostics(touchingSnapshot);
  expect(touching.diagnostics).toContainEqual({
    elementId: "relation/601",
    code: "HOLE_TOUCHES_OR_CROSSES_OUTER",
    severity: "error",
  });
  expect(touching.collection.features.some((ft) => ft.id === "relation/601")).toBe(false);
  // Members of rejected relation remain un-suppressed
  expect(touching.collection.features.some((ft) => ft.id === "way/201")).toBe(true);
  expect(touching.collection.features.some((ft) => ft.id === "way/202")).toBe(true);

  // Legacy untagged multipolygon failing assembly preserves valid standalone closed building=yes outer way in diagnostics output while strict converter throws.
  const legacyMissingInnerSnapshot: OsmOverpassSnapshot = {
    version: 0.6,
    elements: [
      ...baseNodes.slice(0, 4),
      { type: "way", id: 205, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      {
        type: "relation",
        id: 606,
        tags: { type: "multipolygon" },
        members: [
          { type: "way", ref: 205, role: "outer" },
          { type: "way", ref: 995, role: "inner" },
        ],
      },
    ],
  };
  const legacyMissingInner = osmOverpassToGeoJsonWithDiagnostics(legacyMissingInnerSnapshot);
  expect(legacyMissingInner.diagnostics).toEqual([
    {
      elementId: "relation/606",
      memberId: "way/995",
      code: "MISSING_WAY_REF",
      severity: "error",
    },
  ]);
  expect(legacyMissingInner.collection.features.map((ft) => ft.id)).toEqual(["way/205"]);
  expect(() => osmOverpassToGeoJson(legacyMissingInnerSnapshot)).toThrow(
    "OSM_CONVERSION_FAILED:MISSING_WAY_REF:relation/606",
  );

  // 2. Dangling open ring
  const dangling = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 203, nodes: [1, 2, 3] },
      {
        type: "relation",
        id: 602,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 203, role: "outer" }],
      },
    ],
  });
  expect(dangling.diagnostics).toContainEqual(
    expect.objectContaining({
      elementId: "relation/602",
      code: "OPEN_RING_DANGLING_OR_BRANCHED",
      severity: "error",
    }),
  );

  // 3. Repeated member ref + unsupported boundary type
  const repeated = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 204, nodes: [1, 2, 3, 4, 1] },
      {
        type: "relation",
        id: 603,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 204, role: "outer" },
          { type: "way", ref: 204, role: "outer" },
        ],
      },
      {
        type: "relation",
        id: 604,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "node", ref: 1, role: "outer" }],
      },
    ],
  });
  expect(repeated.diagnostics).toEqual([
    {
      elementId: "relation/603",
      memberId: "way/204",
      code: "REPEATED_MEMBER_REF",
      severity: "error",
    },
    {
      elementId: "relation/604",
      memberId: "node/1",
      code: "UNSUPPORTED_BOUNDARY_MEMBER_TYPE",
      severity: "error",
    },
  ]);

  // 4. Shuffled missing way refs produce identical deterministic diagnostics collecting all bad members
  const missingRelFwd = {
    type: "relation" as const,
    id: 605,
    tags: { type: "multipolygon", building: "yes" },
    members: [
      { type: "way" as const, ref: 991, role: "outer" },
      { type: "way" as const, ref: 992, role: "outer" },
    ],
  };
  const missingRelRev = { ...missingRelFwd, members: [...missingRelFwd.members].reverse() };
  const diagMissingFwd = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: missingRelFwd ? [missingRelFwd] : [],
  });
  const diagMissingRev = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [missingRelRev],
  });
  expect(diagMissingFwd.diagnostics).toEqual([
    { elementId: "relation/605", memberId: "way/991", code: "MISSING_WAY_REF", severity: "error" },
    { elementId: "relation/605", memberId: "way/992", code: "MISSING_WAY_REF", severity: "error" },
  ]);
  expect(diagMissingFwd).toEqual(diagMissingRev);

  // 5. Two point-touching outer polygons succeed both as closed ways and as split degree-4 open ways; odd degree fails
  const cornerNodes = [
    { type: "node" as const, id: 10, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 11, lon: 0.6002, lat: 0.4 },
    { type: "node" as const, id: 12, lon: 0.6002, lat: 0.4002 }, // shared corner node
    { type: "node" as const, id: 13, lon: 0.6, lat: 0.4002 },
    { type: "node" as const, id: 14, lon: 0.6004, lat: 0.4002 },
    { type: "node" as const, id: 15, lon: 0.6004, lat: 0.4004 },
    { type: "node" as const, id: 16, lon: 0.6002, lat: 0.4004 },
  ];
  const closedTouching = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...cornerNodes,
      { type: "way", id: 301, nodes: [10, 11, 12, 13, 10] },
      { type: "way", id: 302, nodes: [12, 14, 15, 16, 12] },
      {
        type: "relation",
        id: 606,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 301, role: "outer" },
          { type: "way", ref: 302, role: "outer" },
        ],
      },
    ],
  });
  expect(closedTouching.diagnostics).toEqual([]);
  const closedGeom = closedTouching.collection.features.find(
    (f) => f.id === "relation/606",
  )?.geometry;
  expect(closedGeom?.type).toBe("MultiPolygon");

  const splitDegree4FromCorner = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...cornerNodes,
      { type: "way", id: 312, nodes: [12, 13, 10] },
      { type: "way", id: 313, nodes: [12, 11, 10] },
      { type: "way", id: 314, nodes: [12, 14, 15] },
      { type: "way", id: 315, nodes: [12, 16, 15] },
      {
        type: "relation",
        id: 607,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 312, role: "outer" },
          { type: "way", ref: 313, role: "outer" },
          { type: "way", ref: 314, role: "outer" },
          { type: "way", ref: 315, role: "outer" },
        ],
      },
    ],
  });
  expect(splitDegree4FromCorner.diagnostics).toEqual([]);
  expect(
    splitDegree4FromCorner.collection.features.find((f) => f.id === "relation/607")?.geometry,
  ).toEqual(closedGeom);

  const splitDegree4PassThrough = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...cornerNodes,
      { type: "way", id: 401, nodes: [10, 11, 12] },
      { type: "way", id: 402, nodes: [12, 13, 10] },
      { type: "way", id: 403, nodes: [12, 14, 15] },
      { type: "way", id: 404, nodes: [15, 16, 12] },
      {
        type: "relation",
        id: 608,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 404, role: "outer" },
          { type: "way", ref: 402, role: "outer" },
          { type: "way", ref: 403, role: "outer" },
          { type: "way", ref: 401, role: "outer" },
        ],
      },
    ],
  });
  expect(splitDegree4PassThrough.diagnostics).toEqual([]);
  expect(
    splitDegree4PassThrough.collection.features.find((f) => f.id === "relation/608")?.geometry,
  ).toEqual(closedGeom);

  const branchedDeg3 = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...cornerNodes,
      { type: "way", id: 411, nodes: [10, 11, 12] },
      { type: "way", id: 412, nodes: [12, 13, 10] },
      { type: "way", id: 413, nodes: [12, 14] },
      {
        type: "relation",
        id: 609,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 411, role: "outer" },
          { type: "way", ref: 412, role: "outer" },
          { type: "way", ref: 413, role: "outer" },
        ],
      },
    ],
  });
  expect(branchedDeg3.diagnostics).toContainEqual({
    elementId: "relation/609",
    memberId: "node/12",
    code: "OPEN_RING_DANGLING_OR_BRANCHED",
    severity: "error",
  });
});

test("preserves closed outer building=yes way when relation only declares building:part=yes", () => {
  const partRelation = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6003, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6003, lat: 0.4003 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4003 },
      { type: "node", id: 5, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 6, lon: 0.6002, lat: 0.4001 },
      { type: "node", id: 7, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 8, lon: 0.6001, lat: 0.4002 },
      { type: "way", id: 501, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      { type: "way", id: 502, nodes: [5, 6, 7, 8, 5] },
      {
        type: "relation",
        id: 701,
        tags: { type: "multipolygon", "building:part": "yes" },
        members: [
          { type: "way", ref: 501, role: "outer" },
          { type: "way", ref: 502, role: "inner" },
        ],
      },
    ],
  });
  expect(partRelation.diagnostics).toEqual([
    {
      elementId: "relation/701",
      memberId: "way/501",
      code: "STANDALONE_OUTER_REQUIRES_REVIEW",
      severity: "review",
    },
  ]);
  expect(partRelation.collection.features.some((f) => f.id === "way/501")).toBe(true);
  expect(partRelation.collection.features.some((f) => f.id === "relation/701")).toBe(true);
});

test("resolves projecting building:part parent via aliasIds when matching outer way is suppressed", () => {
  const origin = { latitude: 0.4, longitude: 0.6, altitude: 0 };
  const singleRes = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6004, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6004, lat: 0.4004 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4004 },
      { type: "node", id: 5, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 6, lon: 0.6003, lat: 0.4001 },
      { type: "node", id: 7, lon: 0.6003, lat: 0.4003 },
      { type: "node", id: 8, lon: 0.6001, lat: 0.4003 },
      { type: "node", id: 9, lon: 0.6004, lat: 0.4001 },
      { type: "node", id: 10, lon: 0.6006, lat: 0.4001 },
      { type: "node", id: 11, lon: 0.6006, lat: 0.4003 },
      { type: "node", id: 12, lon: 0.6004, lat: 0.4003 },
      { type: "way", id: 101, nodes: [1, 2, 3, 4, 1], tags: { building: "yes", height: "10" } },
      { type: "way", id: 102, nodes: [5, 6, 7, 8, 5] },
      {
        type: "way",
        id: 200,
        nodes: [9, 10, 11, 12, 9],
        tags: { "building:part": "yes", "building:parent": "way/101", height: "14" },
      },
      {
        type: "relation",
        id: 500,
        tags: { type: "multipolygon", building: "yes", height: "10" },
        members: [
          { type: "way", ref: 101, role: "outer" },
          { type: "way", ref: 102, role: "inner" },
        ],
      },
    ],
  });
  expect(singleRes.diagnostics).toEqual([]);
  expect(singleRes.collection.features.some((f) => f.id === "way/101")).toBe(false);
  const relFeature = singleRes.collection.features.find((f) => f.id === "relation/500");
  expect(relFeature?.aliasIds).toEqual(["way/101"]);

  const { world } = normalizeGeoJsonSourceWithAliases(singleRes.collection, {
    origin,
    datasetRevision: "osm-alias-test",
    source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
  });
  expect(world.buildings).toHaveLength(1);
  expect(world.buildings[0]!.parts).toHaveLength(1);
  expect(world.buildings[0]!.parts![0]!.wallHeight).toBe(14);
  expect(world.buildings[0]!.parts![0]!.localId).toContain("way-200");

  const ambiguousRes = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6004, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6004, lat: 0.4004 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4004 },
      { type: "node", id: 5, lon: 0.60005, lat: 0.40005 },
      { type: "node", id: 6, lon: 0.60015, lat: 0.40005 },
      { type: "node", id: 7, lon: 0.60015, lat: 0.40015 },
      { type: "node", id: 8, lon: 0.60005, lat: 0.40015 },
      { type: "node", id: 9, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 10, lon: 0.6003, lat: 0.4002 },
      { type: "node", id: 11, lon: 0.6003, lat: 0.4003 },
      { type: "node", id: 12, lon: 0.6002, lat: 0.4003 },
      { type: "node", id: 13, lon: 0.6004, lat: 0.4001 },
      { type: "node", id: 14, lon: 0.6006, lat: 0.4001 },
      { type: "node", id: 15, lon: 0.6006, lat: 0.4003 },
      { type: "node", id: 16, lon: 0.6004, lat: 0.4003 },
      { type: "way", id: 301, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      { type: "way", id: 302, nodes: [5, 6, 7, 8, 5] },
      { type: "way", id: 303, nodes: [9, 10, 11, 12, 9] },
      {
        type: "way",
        id: 304,
        nodes: [13, 14, 15, 16, 13],
        tags: { "building:part": "yes", "building:parent": "way/301", height: "12" },
      },
      {
        type: "relation",
        id: 501,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 301, role: "outer" },
          { type: "way", ref: 302, role: "inner" },
        ],
      },
      {
        type: "relation",
        id: 502,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 301, role: "outer" },
          { type: "way", ref: 303, role: "inner" },
        ],
      },
    ],
  });
  expect(ambiguousRes.diagnostics).toEqual([]);
  expect(() =>
    normalizeGeoJsonSourceWithAliases(ambiguousRes.collection, {
      origin,
      datasetRevision: "osm-alias-ambiguous-test",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    }),
  ).toThrow("GEOJSON_PART_PARENT_AMBIGUOUS");
});

test("acquisition errors expose neither request details nor response text", async () => {
  const origin = { latitude: 0, longitude: 0 };
  const privateText = "synthetic-private-response";
  const transports = [
    async (input: RequestInfo | URL): Promise<Response> => {
      throw Object.assign(new Error(String(input), { cause: privateText }), {
        path: String(input),
      });
    },
    async () => new Response(privateText),
  ];
  for (const [index, transport] of transports.entries()) {
    const error: unknown = await fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: transport as typeof fetch,
    }).then(
      () => null,
      (reason: unknown) => reason,
    );
    if (!(error instanceof Error)) throw new Error("expected an acquisition error");
    expect(error.message).toBe(index === 0 ? "OSM_API_REQUEST_FAILED" : "OSM_API_RESPONSE_INVALID");
    expect(error.cause).toBeUndefined();
    expect(Object.keys(error)).toEqual([]);
    expect(error.stack).not.toContain("bbox=");
    expect(error.stack).not.toContain(privateText);
  }
});

test("fetchOsmBuildingsSnapshot completes relation members from /full.json, surfaces review diagnostics, and rejects errors", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const bboxPayload = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6002, lat: 0.4002 },
      { type: "way", id: 801, nodes: [1, 2, 3] },
      {
        type: "relation",
        id: 901,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 801, role: "outer" },
          { type: "way", ref: 802, role: "outer" },
        ],
      },
    ],
  };
  const relationFullPayload = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4002 },
      { type: "way", id: 801, nodes: [1, 2, 3] },
      { type: "way", id: 802, nodes: [3, 4, 1] },
      {
        type: "relation",
        id: 901,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 801, role: "outer" },
          { type: "way", ref: 802, role: "outer" },
        ],
      },
    ],
  };
  const seenUrls: string[] = [];
  const completeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.includes("/map.json"))
      return new Response(JSON.stringify(bboxPayload), { status: 200 });
    if (url.includes("/relation/901/full.json")) {
      return new Response(JSON.stringify(relationFullPayload), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const fetched = await fetchOsmBuildingsSnapshot({ fetchFn: completeFetch, origin });
  expect(seenUrls.some((u) => u.includes("/relation/901/full.json"))).toBe(true);
  expect(fetched.check.diagnostics).toEqual([]);
  expect(fetched.check.collection.features.some((f) => f.id === "relation/901")).toBe(true);

  const missingWayFullPayload = {
    ...relationFullPayload,
    elements: relationFullPayload.elements.filter((el) => !(el.type === "way" && el.id === 801)),
  };
  await expect(
    fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/map.json")) {
          return new Response(JSON.stringify(bboxPayload), { status: 200 });
        }
        if (url.includes("/relation/901/full.json")) {
          return new Response(JSON.stringify(missingWayFullPayload), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow("OSM_RELATION_FULL_INCOMPLETE_WAY_901_801");

  const missingNodeFullPayload = {
    ...relationFullPayload,
    elements: relationFullPayload.elements.filter((el) => !(el.type === "node" && el.id === 1)),
  };
  await expect(
    fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/map.json")) {
          return new Response(JSON.stringify(bboxPayload), { status: 200 });
        }
        if (url.includes("/relation/901/full.json")) {
          return new Response(JSON.stringify(missingNodeFullPayload), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow("OSM_RELATION_FULL_INCOMPLETE_NODE_901_801_1");

  // Mixed-revision guard: /full.json updates already-selected ways and relation members atomically
  const staleMapPayload = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4002 },
      { type: "way", id: 100, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      {
        type: "relation",
        id: 200,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "inner" },
        ],
      },
    ],
  };
  const newerFullPayload = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6003, lat: 0.4 },
      { type: "node", id: 5, lon: 0.6003, lat: 0.4003 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4003 },
      { type: "node", id: 6, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 7, lon: 0.6002, lat: 0.4001 },
      { type: "node", id: 8, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 9, lon: 0.6001, lat: 0.4002 },
      { type: "way", id: 100, nodes: [1, 2, 5, 4, 1], tags: { building: "yes" } },
      { type: "way", id: 102, nodes: [6, 7, 8, 9, 6] },
      {
        type: "relation",
        id: 200,
        tags: { type: "multipolygon", building: "yes", levels: "3" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 102, role: "inner" },
        ],
      },
    ],
  };
  const mixedRevFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(JSON.stringify(staleMapPayload), { status: 200 });
    }
    if (url.includes("/relation/200/full.json")) {
      return new Response(JSON.stringify(newerFullPayload), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const synced = await fetchOsmBuildingsSnapshot({ fetchFn: mixedRevFetch, origin });
  const syncedWay100 = synced.snapshot.elements.find((e) => e.type === "way" && e.id === 100) as
    { nodes: number[] } | undefined;
  const syncedRel200 = synced.snapshot.elements.find(
    (e) => e.type === "relation" && e.id === 200,
  ) as
    | {
        members: Array<{ ref: number; role?: string }>;
        tags?: Record<string, string>;
      }
    | undefined;
  expect(syncedWay100?.nodes).toEqual([1, 2, 5, 4, 1]);
  expect(syncedRel200?.members.map((m) => m.ref)).toEqual([100, 102]);
  expect(syncedRel200?.tags?.["levels"]).toBe("3");
  expect(synced.snapshot.elements.some((e) => e.type === "way" && e.id === 101)).toBe(false);

  const reviewPayload = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4002 },
      { type: "way", id: 801, nodes: [1, 2, 3, 4, 1], tags: { building: "yes", height: "14" } },
      {
        type: "relation",
        id: 902,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 801, role: "outer" }],
      },
    ],
  };
  const reviewFetch = (async () =>
    new Response(JSON.stringify(reviewPayload), { status: 200 })) as unknown as typeof fetch;
  const reviewResult = await fetchOsmBuildingsSnapshot({ fetchFn: reviewFetch, origin });
  expect(reviewResult.check.diagnostics).toEqual([
    {
      elementId: "relation/902",
      memberId: "way/801",
      code: "STANDALONE_OUTER_REQUIRES_REVIEW",
      severity: "review",
    },
  ]);
  expect(reviewResult.check.collection.features.some((f) => f.id === "relation/902")).toBe(true);
  expect(reviewResult.check.collection.features.some((f) => f.id === "way/801")).toBe(true);

  const errorPayload = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6002, lat: 0.4002 },
      { type: "way", id: 805, nodes: [1, 2, 3] },
      {
        type: "relation",
        id: 905,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 805, role: "outer" }],
      },
    ],
  };
  const errorFetch = (async () =>
    new Response(JSON.stringify(errorPayload), { status: 200 })) as unknown as typeof fetch;
  await expect(fetchOsmBuildingsSnapshot({ fetchFn: errorFetch, origin })).rejects.toThrow(
    "OSM_MULTIPOLYGON_VALIDATION_FAILED",
  );

  // /full.json turning a relation into an independent non-building multipolygon while tagging an outer way building=yes must retain that standalone way
  const promotedMap = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4002 },
      { type: "way", id: 810, nodes: [1, 2, 3, 4, 1] },
      {
        type: "relation",
        id: 910,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 810, role: "outer" },
          { type: "way", ref: 811, role: "inner" },
        ],
      },
    ],
  };
  const promotedFull = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4002 },
      { type: "node", id: 5, lon: 0.60005, lat: 0.40005 },
      { type: "node", id: 6, lon: 0.60015, lat: 0.40005 },
      { type: "node", id: 7, lon: 0.60015, lat: 0.40015 },
      { type: "node", id: 8, lon: 0.60005, lat: 0.40015 },
      { type: "way", id: 810, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      { type: "way", id: 811, nodes: [5, 6, 7, 8, 5] },
      {
        type: "relation",
        id: 910,
        tags: { type: "multipolygon", landuse: "commercial" },
        members: [
          { type: "way", ref: 810, role: "outer" },
          { type: "way", ref: 811, role: "inner" },
        ],
      },
    ],
  };
  const promotedFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/map.json"))
      return new Response(JSON.stringify(promotedMap), { status: 200 });
    if (url.includes("/relation/910/full.json")) {
      return new Response(JSON.stringify(promotedFull), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const promoted = await fetchOsmBuildingsSnapshot({ fetchFn: promotedFetch, origin });
  expect(promoted.check.diagnostics).toEqual([]);
  expect(promoted.snapshot.elements.some((e) => e.type === "relation" && e.id === 910)).toBe(false);
  expect(promoted.snapshot.elements.some((e) => e.type === "way" && e.id === 810)).toBe(true);
  expect(promoted.check.collection.features.some((f) => f.id === "way/810")).toBe(true);

  // Later relation /full.json mutating a shared node after way 810 was promoted must trigger standalone way drift
  const driftedMap = {
    version: 0.6,
    elements: [
      ...promotedMap.elements,
      { type: "node", id: 20, lon: 0.6005, lat: 0.4 },
      { type: "node", id: 21, lon: 0.6007, lat: 0.4 },
      { type: "node", id: 22, lon: 0.6007, lat: 0.4002 },
      { type: "node", id: 23, lon: 0.6005, lat: 0.4002 },
      { type: "way", id: 812, nodes: [20, 21, 22, 23] },
      {
        type: "relation",
        id: 911,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 812, role: "outer" },
          { type: "way", ref: 813, role: "outer" },
        ],
      },
    ],
  };
  const driftedSecondFull = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.60002, lat: 0.4 },
      { type: "node", id: 20, lon: 0.6005, lat: 0.4 },
      { type: "node", id: 21, lon: 0.6007, lat: 0.4 },
      { type: "node", id: 22, lon: 0.6007, lat: 0.4002 },
      { type: "node", id: 23, lon: 0.6005, lat: 0.4002 },
      { type: "way", id: 812, nodes: [20, 21, 22] },
      { type: "way", id: 813, nodes: [22, 23, 20] },
      {
        type: "relation",
        id: 911,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 812, role: "outer" },
          { type: "way", ref: 813, role: "outer" },
        ],
      },
    ],
  };
  const driftedFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/map.json")) return new Response(JSON.stringify(driftedMap), { status: 200 });
    if (url.includes("/relation/910/full.json")) {
      return new Response(JSON.stringify(promotedFull), { status: 200 });
    }
    if (url.includes("/relation/911/full.json")) {
      return new Response(JSON.stringify(driftedSecondFull), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  await expect(fetchOsmBuildingsSnapshot({ fetchFn: driftedFetch, origin })).rejects.toThrow(
    "OSM_CONCURRENT_REVISION_DRIFT_WAY_810",
  );
});

test("rejects unsupported way boundary roles and shared collinear edges while allowing point touches", () => {
  const baseNodes = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.601, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.601, lat: 0.401 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.401 },
    { type: "node" as const, id: 5, lon: 0.6001, lat: 0.4001 },
    { type: "node" as const, id: 6, lon: 0.6004, lat: 0.4001 },
    { type: "node" as const, id: 7, lon: 0.6004, lat: 0.4004 },
    { type: "node" as const, id: 8, lon: 0.6001, lat: 0.4004 },
    { type: "node" as const, id: 9, lon: 0.6007, lat: 0.4001 },
    { type: "node" as const, id: 10, lon: 0.6007, lat: 0.4004 },
    { type: "node" as const, id: 11, lon: 0.6007, lat: 0.4007 },
    { type: "node" as const, id: 12, lon: 0.6004, lat: 0.4007 },
    { type: "node" as const, id: 99, lon: 0.6005, lat: 0.4005 },
  ];

  // Misspelled way role must emit UNSUPPORTED_BOUNDARY_ROLE (while non-way label node is ignored)
  const typoRole = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 100, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 101, nodes: [5, 6, 7, 8, 5] },
      {
        type: "relation",
        id: 710,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "innner" },
          { type: "node", ref: 99, role: "label" },
        ],
      },
    ],
  });
  expect(typoRole.diagnostics).toContainEqual({
    elementId: "relation/710",
    memberId: "way/101",
    code: "UNSUPPORTED_BOUNDARY_ROLE",
    severity: "error",
  });
  expect(typoRole.collection.features.some((f) => f.id === "relation/710")).toBe(false);

  // Two courtyards sharing a full vertical collinear edge (node 6 -> node 7) must be rejected
  const sharedHoleEdge = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 100, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 101, nodes: [5, 6, 7, 8, 5] },
      { type: "way", id: 102, nodes: [6, 9, 10, 7, 6] },
      {
        type: "relation",
        id: 711,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "inner" },
          { type: "way", ref: 102, role: "inner" },
        ],
      },
    ],
  });
  expect(sharedHoleEdge.diagnostics).toContainEqual({
    elementId: "relation/711",
    code: "OVERLAPPING_HOLES",
    severity: "error",
  });

  // Two courtyards touching only at corner node 7 remain valid
  const pointTouchHoles = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 100, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 101, nodes: [5, 6, 7, 8, 5] },
      { type: "way", id: 103, nodes: [7, 10, 11, 12, 7] },
      {
        type: "relation",
        id: 712,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "inner" },
          { type: "way", ref: 103, role: "inner" },
        ],
      },
    ],
  });
  expect(pointTouchHoles.diagnostics).toEqual([]);
  expect(pointTouchHoles.collection.features.some((f) => f.id === "relation/712")).toBe(true);

  // Two outer components sharing a collinear edge must fail MULTIPOLYGON_COMPONENTS_OVERLAP, while touching only at one corner stays valid.
  const sharedOuterEdge = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 101, nodes: [5, 6, 7, 8, 5] },
      { type: "way", id: 102, nodes: [6, 9, 10, 7, 6] },
      {
        type: "relation",
        id: 713,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 101, role: "outer" },
          { type: "way", ref: 102, role: "outer" },
        ],
      },
    ],
  });
  expect(sharedOuterEdge.diagnostics).toContainEqual({
    elementId: "relation/713",
    code: "MULTIPOLYGON_COMPONENTS_OVERLAP",
    severity: "error",
  });

  const pointTouchOuters = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 101, nodes: [5, 6, 7, 8, 5] },
      { type: "way", id: 103, nodes: [7, 10, 11, 12, 7] },
      {
        type: "relation",
        id: 714,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 101, role: "outer" },
          { type: "way", ref: 103, role: "outer" },
        ],
      },
    ],
  });
  expect(pointTouchOuters.diagnostics).toEqual([]);
  expect(pointTouchOuters.collection.features.some((f) => f.id === "relation/714")).toBe(true);

  const courtyardIslandNodes = [
    ...baseNodes,
    { type: "node" as const, id: 20, lon: 0.6003, lat: 0.4003 },
    { type: "node" as const, id: 21, lon: 0.6002, lat: 0.4003 },
    { type: "node" as const, id: 22, lon: 0.6003, lat: 0.4002 },
    { type: "node" as const, id: 23, lon: 0.6002, lat: 0.40025 },
  ];
  // Island wholly inside parent courtyard hole sharing bottom edge (nodes 5 -> 6) must be rejected.
  const islandFlushWithHole = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...courtyardIslandNodes,
      { type: "way", id: 100, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 101, nodes: [5, 6, 7, 8, 5] },
      { type: "way", id: 104, nodes: [5, 6, 20, 21, 5] },
      {
        type: "relation",
        id: 715,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "inner" },
          { type: "way", ref: 104, role: "outer" },
        ],
      },
    ],
  });
  expect(islandFlushWithHole.diagnostics).toContainEqual({
    elementId: "relation/715",
    code: "MULTIPOLYGON_COMPONENTS_OVERLAP",
    severity: "error",
  });

  // Island wholly inside parent courtyard hole touching hole at single corner node 5 stays valid.
  const islandPointTouchHole = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...courtyardIslandNodes,
      { type: "way", id: 100, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 101, nodes: [5, 6, 7, 8, 5] },
      { type: "way", id: 105, nodes: [5, 22, 23, 5] },
      {
        type: "relation",
        id: 716,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "inner" },
          { type: "way", ref: 105, role: "outer" },
        ],
      },
    ],
  });
  expect(islandPointTouchHole.diagnostics).toEqual([]);
  expect(islandPointTouchHole.collection.features.some((f) => f.id === "relation/716")).toBe(true);
});

test("fetchOsmBuildingsSnapshot propagates dirty shared revisions and fails closed on concurrent drift", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };

  // Earlier complete relation 201 shares node 2 with later incomplete relation 202.
  // When rel 202's /full.json updates node 2, rel 201 must automatically refresh via /full.json.
  const baseNodes = [
    { type: "node", id: 1, lon: 0.6, lat: 0.4 },
    { type: "node", id: 2, lon: 0.6002, lat: 0.4 },
    { type: "node", id: 3, lon: 0.6002, lat: 0.4002 },
    { type: "node", id: 4, lon: 0.6, lat: 0.4002 },
    { type: "node", id: 5, lon: 0.6004, lat: 0.4 },
    { type: "node", id: 6, lon: 0.6004, lat: 0.4002 },
  ];
  const mapPropPayload = {
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 101, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 102, nodes: [2, 5, 6, 3, 2] },
      {
        type: "relation",
        id: 201,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 101, role: "outer" }],
      },
      {
        type: "relation",
        id: 202,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 102, role: "outer" },
          { type: "way", ref: 103, role: "outer" }, // missing in map -> forces /full.json on rel 202
        ],
      },
    ],
  };
  const updatedNodes = baseNodes.map((n) => (n.id === 2 ? { ...n, lon: 0.60025 } : n));
  const full202Payload = {
    version: 0.6,
    elements: [
      ...updatedNodes,
      { type: "way", id: 102, nodes: [2, 5, 6, 3, 2] },
      {
        type: "relation",
        id: 202,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 102, role: "outer" }],
      },
    ],
  };
  const full201Payload = {
    version: 0.6,
    elements: [
      ...updatedNodes,
      { type: "way", id: 101, nodes: [1, 2, 3, 4, 1] },
      {
        type: "relation",
        id: 201,
        tags: { type: "multipolygon", building: "yes", levels: "2" },
        members: [{ type: "way", ref: 101, role: "outer" }],
      },
    ],
  };
  const seenFullIds: number[] = [];
  const propFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/map.json"))
      return new Response(JSON.stringify(mapPropPayload), { status: 200 });
    if (url.includes("/relation/202/full.json")) {
      seenFullIds.push(202);
      return new Response(JSON.stringify(full202Payload), { status: 200 });
    }
    if (url.includes("/relation/201/full.json")) {
      seenFullIds.push(201);
      return new Response(JSON.stringify(full201Payload), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const propRes = await fetchOsmBuildingsSnapshot({ fetchFn: propFetch, origin });
  expect(seenFullIds).toEqual([202, 201]);
  const refreshed201 = propRes.snapshot.elements.find(
    (e) => e.type === "relation" && e.id === 201,
  ) as { tags?: Record<string, string> } | undefined;
  expect(refreshed201?.tags?.["levels"]).toBe("2");

  // Concurrent mutation of already-refreshed relation must fail closed
  const driftingFull201 = {
    ...full201Payload,
    elements: full201Payload.elements.map((e) =>
      e.type === "node" && e.id === 2 ? { ...e, lon: 0.60029 } : e,
    ),
  };
  const driftRelFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/map.json"))
      return new Response(JSON.stringify(mapPropPayload), { status: 200 });
    if (url.includes("/relation/202/full.json")) {
      return new Response(JSON.stringify(full202Payload), { status: 200 });
    }
    if (url.includes("/relation/201/full.json")) {
      return new Response(JSON.stringify(driftingFull201), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  await expect(fetchOsmBuildingsSnapshot({ fetchFn: driftRelFetch, origin })).rejects.toThrow(
    "OSM_CONCURRENT_REVISION_DRIFT_REL_202",
  );

  // Standalone building way sharing a node mutated by a relation /full.json must fail closed
  const standaloneDriftMap = {
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 105, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      {
        type: "relation",
        id: 202,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 103, role: "outer" }],
      },
    ],
  };
  const standaloneDriftFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(JSON.stringify(standaloneDriftMap), { status: 200 });
    }
    if (url.includes("/relation/202/full.json")) {
      return new Response(JSON.stringify(full202Payload), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  await expect(
    fetchOsmBuildingsSnapshot({ fetchFn: standaloneDriftFetch, origin }),
  ).rejects.toThrow("OSM_CONCURRENT_REVISION_DRIFT_WAY_105");
});

test("preserves unambiguous outer-tagged courtyard multipolygons, routes conflicting tags to review, and allows unrelated inner-building multipolygons", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const outerTaggedNodes = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.6005, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.6005, lat: 0.4005 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.4005 },
    { type: "node" as const, id: 5, lon: 0.6001, lat: 0.4001 },
    { type: "node" as const, id: 6, lon: 0.6004, lat: 0.4001 },
    { type: "node" as const, id: 7, lon: 0.6004, lat: 0.4004 },
    { type: "node" as const, id: 8, lon: 0.6001, lat: 0.4004 },
  ];
  const outerTaggedElements = [
    ...outerTaggedNodes,
    {
      type: "way" as const,
      id: 301,
      nodes: [1, 2, 3, 4, 1],
      tags: { building: "yes", height: "12" },
    },
    { type: "way" as const, id: 302, nodes: [5, 6, 7, 8, 5] },
    {
      type: "relation" as const,
      id: 401,
      tags: { type: "multipolygon" },
      members: [
        { type: "way" as const, ref: 301, role: "outer" },
        { type: "way" as const, ref: 302, role: "inner" },
      ],
    },
  ];
  const outerTaggedRes = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: outerTaggedElements,
  });
  expect(outerTaggedRes.diagnostics).toEqual([]);
  expect(outerTaggedRes.collection.features.map((f) => f.id)).toEqual(["relation/401"]);
  const inheritedFeature = outerTaggedRes.collection.features[0]!;
  expect(inheritedFeature.geometry?.type).toBe("Polygon");
  expect(inheritedFeature.geometry?.coordinates).toHaveLength(2);
  expect(inheritedFeature.properties).toMatchObject({ building: "yes", height: "12" });
  expect(inheritedFeature.aliasIds).toEqual(["way/301"]);

  const outerTaggedFetch = (async () =>
    new Response(JSON.stringify({ version: 0.6, elements: outerTaggedElements }), {
      status: 200,
    })) as unknown as typeof fetch;
  const fetchedLegacy = await fetchOsmBuildingsSnapshot({ fetchFn: outerTaggedFetch, origin });
  expect(fetchedLegacy.check.diagnostics).toEqual([]);
  expect(fetchedLegacy.check.collection.features.map((f) => f.id)).toEqual(["relation/401"]);

  // Conflicting tags between relation and outer way route to review while preserving both relation and standalone outer way.
  const conflictElements = [
    ...outerTaggedNodes,
    {
      type: "way" as const,
      id: 305,
      nodes: [1, 2, 3, 4, 1],
      tags: { building: "yes", height: "12" },
    },
    { type: "way" as const, id: 306, nodes: [5, 6, 7, 8, 5] },
    {
      type: "relation" as const,
      id: 403,
      tags: { type: "multipolygon", height: "18" },
      members: [
        { type: "way" as const, ref: 305, role: "outer" },
        { type: "way" as const, ref: 306, role: "inner" },
      ],
    },
  ];
  const conflictRes = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: conflictElements,
  });
  expect(conflictRes.diagnostics).toEqual([
    {
      elementId: "relation/403",
      memberId: "way/305",
      code: "STANDALONE_OUTER_REQUIRES_REVIEW",
      severity: "review",
    },
  ]);
  expect(conflictRes.collection.features.map((f) => f.id)).toEqual(["relation/403", "way/305"]);

  const conflictFetch = (async () =>
    new Response(JSON.stringify({ version: 0.6, elements: conflictElements }), {
      status: 200,
    })) as unknown as typeof fetch;
  const fetchedConflict = await fetchOsmBuildingsSnapshot({ fetchFn: conflictFetch, origin });
  expect(fetchedConflict.check.diagnostics).toEqual(conflictRes.diagnostics);
  expect(fetchedConflict.check.collection.features.map((f) => f.id)).toEqual([
    "relation/403",
    "way/305",
  ]);

  // Conflicts on tags stripped by sanitizeTags (e.g. name) are recorded on independentOuterWayIds during fetch.
  const strippedConflictFetch = (async () =>
    new Response(
      JSON.stringify({
        version: 0.6,
        elements: [
          ...outerTaggedNodes,
          {
            type: "way" as const,
            id: 307,
            nodes: [1, 2, 3, 4, 1],
            tags: { building: "yes", name: "Hall B" },
          },
          { type: "way" as const, id: 308, nodes: [5, 6, 7, 8, 5] },
          {
            type: "relation" as const,
            id: 404,
            tags: { type: "multipolygon", name: "Campus A" },
            members: [
              { type: "way" as const, ref: 307, role: "outer" },
              { type: "way" as const, ref: 308, role: "inner" },
            ],
          },
        ],
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
  const fetchedStrippedConflict = await fetchOsmBuildingsSnapshot({
    fetchFn: strippedConflictFetch,
    origin,
  });
  expect(fetchedStrippedConflict.check.diagnostics).toEqual([
    {
      elementId: "relation/404",
      memberId: "way/307",
      code: "STANDALONE_OUTER_REQUIRES_REVIEW",
      severity: "review",
    },
  ]);
  expect(
    fetchedStrippedConflict.snapshot.elements.find((e) => e.type === "relation" && e.id === 404),
  ).toMatchObject({ independentOuterWayIds: [307] });

  // Disjoint multi-outer ways with conflicting tags also route to review instead of silently discarding either way.
  const multiOuterRes = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...outerTaggedNodes,
      { type: "node" as const, id: 9, lon: 0.601, lat: 0.4 },
      { type: "node" as const, id: 10, lon: 0.6013, lat: 0.4 },
      { type: "node" as const, id: 11, lon: 0.6013, lat: 0.4003 },
      { type: "node" as const, id: 12, lon: 0.601, lat: 0.4003 },
      {
        type: "way" as const,
        id: 309,
        nodes: [1, 2, 3, 4, 1],
        tags: { building: "yes", height: "10" },
      },
      { type: "way" as const, id: 310, nodes: [5, 6, 7, 8, 5] },
      {
        type: "way" as const,
        id: 311,
        nodes: [9, 10, 11, 12, 9],
        tags: { building: "apartments", height: "20" },
      },
      {
        type: "relation" as const,
        id: 405,
        tags: { type: "multipolygon" },
        members: [
          { type: "way" as const, ref: 309, role: "outer" },
          { type: "way" as const, ref: 310, role: "inner" },
          { type: "way" as const, ref: 311, role: "outer" },
        ],
      },
    ],
  });
  expect(multiOuterRes.diagnostics).toEqual([
    {
      elementId: "relation/405",
      memberId: "way/309",
      code: "STANDALONE_OUTER_REQUIRES_REVIEW",
      severity: "review",
    },
    {
      elementId: "relation/405",
      memberId: "way/311",
      code: "STANDALONE_OUTER_REQUIRES_REVIEW",
      severity: "review",
    },
  ]);

  // Landcover multipolygon referencing a building way as role=inner must not be treated as a building multipolygon.
  const landuseElements = [
    ...outerTaggedNodes,
    { type: "way" as const, id: 303, nodes: [1, 2, 3, 4, 1], tags: { landuse: "grass" } },
    { type: "way" as const, id: 304, nodes: [5, 6, 7, 8, 5], tags: { building: "yes" } },
    {
      type: "relation" as const,
      id: 402,
      tags: { type: "multipolygon", landuse: "grass" },
      members: [
        { type: "way" as const, ref: 303, role: "outer" },
        { type: "way" as const, ref: 304, role: "inner" },
      ],
    },
  ];
  const landuseRes = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: landuseElements,
  });
  expect(landuseRes.diagnostics).toEqual([]);
  expect(landuseRes.collection.features.map((f) => f.id)).toEqual(["way/304"]);
  const landuseFetch = (async () =>
    new Response(JSON.stringify({ version: 0.6, elements: landuseElements }), {
      status: 200,
    })) as unknown as typeof fetch;
  const fetchedLanduse = await fetchOsmBuildingsSnapshot({ fetchFn: landuseFetch, origin });
  expect(fetchedLanduse.check.collection.features.map((f) => f.id)).toEqual(["way/304"]);
});

test("stitches four noncrossing open ways between two shared nodes independent of way IDs and orientations", () => {
  // Ordered top-to-bottom between node 1=(0.600, 0.400) and node 2=(0.601, 0.400):
  // {topOuter, topInner} forms north polygon; {botInner, botOuter} forms south polygon.
  const baseNodes = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.601, lat: 0.4 },
    { type: "node" as const, id: 11, lon: 0.6005, lat: 0.4008 },
    { type: "node" as const, id: 12, lon: 0.6005, lat: 0.4004 },
    { type: "node" as const, id: 13, lon: 0.6005, lat: 0.3996 },
    { type: "node" as const, id: 14, lon: 0.6005, lat: 0.3992 },
    { type: "node" as const, id: 15, lon: 0.5995, lat: 0.3992 },
  ];

  // Put interior ways at lowest way IDs (201, 202 < 301, 302) and flip directions.
  const twoTouchIdOrder = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 201, nodes: [2, 12, 1] },
      { type: "way", id: 202, nodes: [1, 13, 2] },
      { type: "way", id: 301, nodes: [2, 11, 1] },
      { type: "way", id: 302, nodes: [1, 14, 2] },
      {
        type: "relation",
        id: 801,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 201, role: "outer" },
          { type: "way", ref: 202, role: "outer" },
          { type: "way", ref: 301, role: "outer" },
          { type: "way", ref: 302, role: "outer" },
        ],
      },
    ],
  });
  expect(twoTouchIdOrder.diagnostics).toEqual([]);
  expect(twoTouchIdOrder.collection.features).toHaveLength(1);
  const feature = twoTouchIdOrder.collection.features[0]!;
  expect(feature.geometry?.type).toBe("MultiPolygon");
  const polys = (feature.geometry as { type: "MultiPolygon"; coordinates: number[][][][] })
    .coordinates;
  expect(polys).toHaveLength(2);
  const ringMidLats = polys
    .map((poly) => poly[0]!.reduce((s, p) => s + p[1]!, 0) / poly[0]!.length)
    .sort((a, b) => a - b);
  expect(ringMidLats[0]!).toBeLessThan(0.3999);
  expect(ringMidLats[1]!).toBeGreaterThan(0.4001);

  // Also test when an interior vertex of a bottom way is globally leftmost (node 15 at lon 0.5995).
  const bulgeWest = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseNodes,
      { type: "way", id: 201, nodes: [2, 12, 1] },
      { type: "way", id: 202, nodes: [1, 13, 2] },
      { type: "way", id: 301, nodes: [1, 11, 2] },
      { type: "way", id: 302, nodes: [1, 15, 14, 2] },
      {
        type: "relation",
        id: 802,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 201, role: "outer" },
          { type: "way", ref: 202, role: "outer" },
          { type: "way", ref: 301, role: "outer" },
          { type: "way", ref: 302, role: "outer" },
        ],
      },
    ],
  });
  expect(bulgeWest.diagnostics).toEqual([]);
  expect(bulgeWest.collection.features).toHaveLength(1);
  expect(bulgeWest.collection.features[0]!.geometry?.type).toBe("MultiPolygon");
});

test("fails closed when a multipolygon contains a degenerate zero-length open component alongside a valid outer ring", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const elements = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.6002, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.6002, lat: 0.4002 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.4002 },
    // Three distinct node IDs sharing identical coordinates
    { type: "node" as const, id: 20, lon: 0.6005, lat: 0.4005 },
    { type: "node" as const, id: 21, lon: 0.6005, lat: 0.4005 },
    { type: "node" as const, id: 22, lon: 0.6005, lat: 0.4005 },
    { type: "way" as const, id: 400, nodes: [1, 2, 3, 4, 1] },
    { type: "way" as const, id: 401, nodes: [20, 21] },
    { type: "way" as const, id: 402, nodes: [21, 22] },
    { type: "way" as const, id: 403, nodes: [22, 20] },
    {
      type: "relation" as const,
      id: 950,
      tags: { type: "multipolygon", building: "yes" },
      members: [
        { type: "way" as const, ref: 400, role: "outer" },
        { type: "way" as const, ref: 401, role: "outer" },
        { type: "way" as const, ref: 402, role: "outer" },
        { type: "way" as const, ref: 403, role: "outer" },
      ],
    },
  ];
  const converted = osmOverpassToGeoJsonWithDiagnostics({ version: 0.6, elements });
  expect(converted.collection.features).toHaveLength(0);
  expect(converted.diagnostics).toContainEqual({
    elementId: "relation/950",
    memberId: "way/401",
    code: "RING_DEGENERATE_COORDINATES",
    severity: "error",
  });

  const degFetch = (async () =>
    new Response(JSON.stringify({ version: 0.6, elements }), {
      status: 200,
    })) as unknown as typeof fetch;
  await expect(fetchOsmBuildingsSnapshot({ fetchFn: degFetch, origin })).rejects.toThrow(
    "OSM_MULTIPOLYGON_VALIDATION_FAILED",
  );
});

test("revisits multipolygon selection when /full.json adds building tags to a shared inner-outer way and writes snapshots atomically", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const mapElements = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.6004, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.6004, lat: 0.4004 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.4004 },
    { type: "node" as const, id: 5, lon: 0.6001, lat: 0.4001 },
    { type: "node" as const, id: 6, lon: 0.6003, lat: 0.4001 },
    { type: "node" as const, id: 7, lon: 0.6003, lat: 0.4003 },
    { type: "node" as const, id: 8, lon: 0.6001, lat: 0.4003 },
    // Shared way W initially has no building tag in map.json
    { type: "way" as const, id: 200, nodes: [1, 2, 3, 4, 1] },
    { type: "way" as const, id: 201, nodes: [5, 6, 7, 8, 5] },
    // R1 qualifies immediately, missing its outer way 199 (so /full.json is fetched)
    {
      type: "relation" as const,
      id: 701,
      tags: { type: "multipolygon", building: "yes" },
      members: [
        { type: "way" as const, ref: 199, role: "outer" },
        { type: "way" as const, ref: 200, role: "inner" },
      ],
    },
    // R2 initially does not qualify until /full.json adds building=yes to outer way 200
    {
      type: "relation" as const,
      id: 702,
      tags: { type: "multipolygon" },
      members: [
        { type: "way" as const, ref: 200, role: "outer" },
        { type: "way" as const, ref: 201, role: "inner" },
      ],
    },
  ];

  const fetchedUrls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    fetchedUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(JSON.stringify({ version: 0.6, elements: mapElements }), { status: 200 });
    }
    if (url.includes("/relation/701/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            { type: "node", id: 10, lon: 0.5999, lat: 0.3999 },
            { type: "node", id: 11, lon: 0.6005, lat: 0.3999 },
            { type: "node", id: 12, lon: 0.6005, lat: 0.4005 },
            { type: "node", id: 13, lon: 0.5999, lat: 0.4005 },
            { type: "node", id: 1, lon: 0.6, lat: 0.4 },
            { type: "node", id: 2, lon: 0.6004, lat: 0.4 },
            { type: "node", id: 3, lon: 0.6004, lat: 0.4004 },
            { type: "node", id: 4, lon: 0.6, lat: 0.4004 },
            { type: "way", id: 199, version: 1, nodes: [10, 11, 12, 13, 10] },
            { type: "way", id: 200, version: 2, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
            {
              type: "relation",
              id: 701,
              tags: { type: "multipolygon", building: "yes" },
              members: [
                { type: "way", ref: 199, role: "outer" },
                { type: "way", ref: 200, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/relation/702/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...mapElements.filter((el) => el.type === "node"),
            { type: "way", id: 200, version: 2, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
            { type: "way", id: 201, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 702,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 200, role: "outer" },
                { type: "way", ref: 201, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const revisited = await fetchOsmBuildingsSnapshot({ fetchFn, origin });
  expect(fetchedUrls.some((u) => u.includes("/relation/702/full.json"))).toBe(true);
  expect(revisited.check.diagnostics).toEqual([]);
  const rel702 = revisited.check.collection.features.find((f) => f.id === "relation/702")!;
  expect(rel702.geometry?.type).toBe("Polygon");
  expect(rel702.geometry?.coordinates).toHaveLength(2);
  expect(revisited.check.collection.features.some((f) => f.id === "way/200")).toBe(false);

  // Independently tagged non-building multipolygon relation (e.g. landuse=commercial) reusing a building=yes outer way must not fail validation or trigger /full.json
  const landuseNodes = mapElements.filter((el) => el.type === "node");
  const landusePayload: { version: number; elements: OsmElementFixture[] } = {
    version: 0.6,
    elements: [
      ...landuseNodes,
      { type: "way", id: 200, version: 2, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      { type: "way", id: 201, version: 1, nodes: [5, 6, 7, 8, 5] },
      {
        type: "relation",
        id: 703,
        tags: { type: "multipolygon", landuse: "commercial", name: "Plaza" },
        members: [
          { type: "way", ref: 200, role: "outer" },
          { type: "way", ref: 201, role: "inner" },
        ],
      },
    ],
  };
  const directLanduse = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: landusePayload.elements,
  });
  expect(directLanduse.diagnostics).toEqual([]);
  expect(directLanduse.collection.features.map((f) => f.id)).toEqual(["way/200"]);

  const landuseUrls: string[] = [];
  const landuseFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    landuseUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(JSON.stringify(landusePayload), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const fetchedLanduse = await fetchOsmBuildingsSnapshot({ fetchFn: landuseFetch, origin });
  expect(landuseUrls.some((u) => u.includes("/relation/703/full.json"))).toBe(false);
  expect(fetchedLanduse.check.diagnostics).toEqual([]);
  expect(fetchedLanduse.check.collection.features.map((f) => f.id)).toEqual(["way/200"]);
  expect(
    fetchedLanduse.snapshot.elements.some((el) => el.type === "relation" && el.id === 703),
  ).toBe(false);

  // Generic facility/occupant relation tag (e.g. amenity=school) with unambiguous building=yes outer and inner courtyard inherits building=yes and suppresses solid outer way.
  const schoolRelationPayload = {
    version: 0.6,
    elements: [
      ...landuseNodes,
      {
        type: "way" as const,
        id: 200,
        version: 2,
        nodes: [1, 2, 3, 4, 1],
        tags: { building: "yes" },
      },
      { type: "way" as const, id: 201, version: 1, nodes: [5, 6, 7, 8, 5] },
      {
        type: "relation" as const,
        id: 704,
        tags: { type: "multipolygon", amenity: "school", name: "Campus" },
        members: [
          { type: "way" as const, ref: 200, role: "outer" },
          { type: "way" as const, ref: 201, role: "inner" },
        ],
      },
    ],
  };
  const directSchool = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: schoolRelationPayload.elements,
  });
  expect(directSchool.diagnostics).toEqual([]);
  expect(directSchool.collection.features.map((f) => f.id)).toEqual(["relation/704"]);
  expect(directSchool.collection.features[0]!.geometry?.coordinates).toHaveLength(2);
  const schoolFetch = (async (input: string | URL | Request) => {
    if (String(input).includes("/map.json")) {
      return new Response(JSON.stringify(schoolRelationPayload), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const fetchedSchool = await fetchOsmBuildingsSnapshot({ fetchFn: schoolFetch, origin });
  expect(fetchedSchool.check.diagnostics).toEqual([]);
  expect(fetchedSchool.check.collection.features.map((f) => f.id)).toEqual(["relation/704"]);
  expect(fetchedSchool.check.collection.features[0]!.geometry?.coordinates).toHaveLength(2);

  const missingWayMapElements = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.6004, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.6004, lat: 0.4004 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.4004 },
    { type: "node" as const, id: 5, lon: 0.6001, lat: 0.4001 },
    { type: "node" as const, id: 6, lon: 0.6003, lat: 0.4001 },
    { type: "node" as const, id: 7, lon: 0.6003, lat: 0.4003 },
    { type: "node" as const, id: 8, lon: 0.6001, lat: 0.4003 },
    // Way 300 is completely absent from /map.json; only inner way 301 is present.
    { type: "way" as const, id: 301, nodes: [5, 6, 7, 8, 5] },
    {
      type: "relation" as const,
      id: 711,
      tags: { type: "multipolygon", building: "yes" },
      members: [
        { type: "way" as const, ref: 299, role: "outer" },
        { type: "way" as const, ref: 300, role: "inner" },
      ],
    },
    {
      type: "relation" as const,
      id: 712,
      tags: { type: "multipolygon" },
      members: [
        { type: "way" as const, ref: 300, role: "outer" },
        { type: "way" as const, ref: 301, role: "inner" },
      ],
    },
  ];
  const missingWayFetchedUrls: string[] = [];
  const missingWayFetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    missingWayFetchedUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(JSON.stringify({ version: 0.6, elements: missingWayMapElements }), {
        status: 200,
      });
    }
    if (url.includes("/relation/711/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            { type: "node", id: 10, lon: 0.5999, lat: 0.3999 },
            { type: "node", id: 11, lon: 0.6005, lat: 0.3999 },
            { type: "node", id: 12, lon: 0.6005, lat: 0.4005 },
            { type: "node", id: 13, lon: 0.5999, lat: 0.4005 },
            ...missingWayMapElements.filter((el) => el.type === "node"),
            { type: "way", id: 299, version: 1, nodes: [10, 11, 12, 13, 10] },
            { type: "way", id: 300, version: 1, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
            {
              type: "relation",
              id: 711,
              tags: { type: "multipolygon", building: "yes" },
              members: [
                { type: "way", ref: 299, role: "outer" },
                { type: "way", ref: 300, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/relation/712/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...missingWayMapElements.filter((el) => el.type === "node"),
            { type: "way", id: 300, version: 1, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
            { type: "way", id: 301, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 712,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 300, role: "outer" },
                { type: "way", ref: 301, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const fetchedMissingWay = await fetchOsmBuildingsSnapshot({ fetchFn: missingWayFetchFn, origin });
  expect(missingWayFetchedUrls.some((u) => u.includes("/relation/712/full.json"))).toBe(true);
  expect(fetchedMissingWay.check.diagnostics).toEqual([]);
  const rel712 = fetchedMissingWay.check.collection.features.find((f) => f.id === "relation/712")!;
  expect(rel712.geometry?.type).toBe("Polygon");
  expect(rel712.geometry?.coordinates).toHaveLength(2);
  expect(fetchedMissingWay.check.collection.features.some((f) => f.id === "way/300")).toBe(false);

  const tmp = mkdtempSync(path.join(tmpdir(), "osm-atomic-snapshot-"));
  try {
    const snapPath = path.join(tmp, "osm-buildings-350m.json");
    const dirTarget = path.join(tmp, "dir-target");
    mkdirSync(dirTarget);
    writeFileSync(snapPath, '{"version":0.6,"old":true}\n');

    expect(() => writeSnapshotAtomically(dirTarget, '{"new":true}\n')).toThrow(
      "SNAPSHOT_TARGET_NOT_FILE",
    );

    expect(() =>
      writeSnapshotAtomically(snapPath, '{"new":true}\n', {
        renameFile: () => {
          const err = new Error("EIO: disk failure") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        },
      }),
    ).toThrow("EIO");
    expect(readFileSync(snapPath, "utf8")).toBe('{"version":0.6,"old":true}\n');
    expect(readdirSync(tmp).some((name) => name.includes(".tmp."))).toBe(false);

    const snapshotModes: number[] = [];
    const expectedSnapMode = statSync(snapPath).mode & 0o777;
    writeSnapshotAtomically(snapPath, '{"version":0.6,"old":false}\n', {
      renameFile: renameSync,
      fchmodFd: (fd, fileMode) => {
        snapshotModes.push(fileMode);
        fchmodSync(fd, fileMode);
      },
    });
    expect(snapshotModes).toEqual([expectedSnapMode]);
    const freshSnapPath = path.join(tmp, "fresh-snapshot.json");
    const freshModes: number[] = [];
    writeSnapshotAtomically(freshSnapPath, '{"version":0.6,"fresh":true}\n', {
      renameFile: renameSync,
      fchmodFd: (fd, fileMode) => {
        freshModes.push(fileMode);
        fchmodSync(fd, fileMode);
      },
    });
    expect(freshModes).toEqual([DEFAULT_PUBLISHED_FILE_MODE]);
    expect(readFileSync(snapPath, "utf8")).toBe('{"version":0.6,"old":false}\n');
    expect(existsSync(snapPath)).toBe(true);
    expect(readdirSync(tmp).some((name) => name.includes(".tmp."))).toBe(false);

    // Post-rename sync failure must surface SNAPSHOT_POST_COMMIT_SYNC_FAILED distinctly while leaving the committed file installed.
    expect(() =>
      writeSnapshotAtomically(snapPath, '{"version":0.6,"postCommit":true}\n', {
        renameFile: renameSync,
        syncDir: () => {
          const err = new Error("EIO: simulated snapshot sync failure") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        },
      }),
    ).toThrow("SNAPSHOT_POST_COMMIT_SYNC_FAILED");
    expect(readFileSync(snapPath, "utf8")).toBe('{"version":0.6,"postCommit":true}\n');
    expect(readdirSync(tmp).some((name) => name.includes(".tmp."))).toBe(false);

    // Snapshot writes inside pipeline/data/home-300m must contend on the shared rebuild lock so concurrent --update-manifest runs cannot race.
    const repoSnapDir = path.join(tmp, "repo-root/pipeline/data/home-300m");
    const repoSnapPath = path.join(repoSnapDir, "osm-buildings-350m.json");
    const sharedLockPath = path.join(tmp, "repo-root/pipeline/cache/home-300m-rebuild.lock.sqlite");
    mkdirSync(repoSnapDir, { recursive: true });
    mkdirSync(path.dirname(sharedLockPath), { recursive: true });
    writeFileSync(repoSnapPath, '{"version":0.6,"locked":false}\n');
    const holderScript =
      'const { Database } = require("bun:sqlite"); const d = new Database(process.argv[1], { create: true }); d.exec("PRAGMA busy_timeout = 0;"); d.exec("BEGIN EXCLUSIVE;"); process.stdout.write("LOCKED\\n"); setInterval(() => {}, 10000);';
    const child = spawn(process.execPath, ["-e", holderScript, sharedLockPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let out = "";
        let errOut = "";
        const timer = setTimeout(
          () => reject(new Error(`LOCK_HOLDER_TIMEOUT:${out}:${errOut}`)),
          5000,
        );
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          out += chunk;
          if (out.includes("LOCKED")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr.on("data", (chunk: string) => {
          errOut += chunk;
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          if (!out.includes("LOCKED")) reject(new Error(`LOCK_HOLDER_EXIT:${code}:${errOut}`));
        });
      });

      expect(() =>
        writeSnapshotAtomically(repoSnapPath, '{"version":0.6,"locked":true}\n'),
      ).toThrow("REBUILD_LOCK_BUSY");
      expect(readFileSync(repoSnapPath, "utf8")).toBe('{"version":0.6,"locked":false}\n');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exitPromise = once(child, "exit");
        child.kill("SIGKILL");
        await exitPromise;
      }
    }
    writeSnapshotAtomically(repoSnapPath, '{"version":0.6,"locked":true}\n');
    expect(readFileSync(repoSnapPath, "utf8")).toBe('{"version":0.6,"locked":true}\n');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "writeSnapshotAtomically preserves POSIX permissions on disk",
  () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "osm-posix-mode-"));
    try {
      const existingSnap = path.join(tmp, "existing-snap.json");
      const freshSnap = path.join(tmp, "fresh-snap.json");
      writeFileSync(existingSnap, '{"version":0.6,"old":true}\n');
      chmodSync(existingSnap, 0o640);

      writeSnapshotAtomically(existingSnap, '{"version":0.6,"updated":true}\n');
      writeSnapshotAtomically(freshSnap, '{"version":0.6,"fresh":true}\n');
      expect(statSync(existingSnap).mode & 0o777).toBe(0o640);
      expect(statSync(freshSnap).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test("rejects downgraded or contradictory OSM element revisions before publication", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const makeBaseMap = () => ({
    version: 0.6,
    elements: [
      { type: "node", id: 1, version: 5, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, version: 5, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, version: 5, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 4, version: 5, lon: 0.6, lat: 0.4002 },
      { type: "way", id: 100, version: 4, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      {
        type: "relation",
        id: 700,
        version: 3,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "inner" },
        ],
      },
    ],
  });
  const makeFullPayload = (overrides: {
    node1Version?: number;
    way100Version?: number;
    relVersion?: number;
  }) => ({
    version: 0.6,
    elements: [
      { type: "node", id: 1, version: overrides.node1Version ?? 5, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, version: 5, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, version: 5, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 4, version: 5, lon: 0.6, lat: 0.4002 },
      { type: "node", id: 5, version: 1, lon: 0.60005, lat: 0.40005 },
      { type: "node", id: 6, version: 1, lon: 0.60015, lat: 0.40005 },
      { type: "node", id: 7, version: 1, lon: 0.60015, lat: 0.40015 },
      { type: "node", id: 8, version: 1, lon: 0.60005, lat: 0.40015 },
      {
        type: "way",
        id: 100,
        version: overrides.way100Version ?? 4,
        nodes: [1, 2, 3, 4, 1],
        tags: { building: "yes" },
      },
      { type: "way", id: 101, version: 2, nodes: [5, 6, 7, 8, 5] },
      {
        type: "relation",
        id: 700,
        version: overrides.relVersion ?? 3,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "inner" },
        ],
      },
    ],
  });
  const fetchWith = (fullPayload: unknown) =>
    (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/map.json")) {
        return new Response(JSON.stringify(makeBaseMap()), { status: 200 });
      }
      if (url.includes("/relation/700/full.json")) {
        return new Response(JSON.stringify(fullPayload), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

  await expect(
    fetchOsmBuildingsSnapshot({ fetchFn: fetchWith(makeFullPayload({ node1Version: 4 })), origin }),
  ).rejects.toThrow("OSM_RELATION_FULL_STALE_NODE_700_1");
  await expect(
    fetchOsmBuildingsSnapshot({
      fetchFn: fetchWith(makeFullPayload({ way100Version: 3 })),
      origin,
    }),
  ).rejects.toThrow("OSM_RELATION_FULL_STALE_WAY_700_100");
  await expect(
    fetchOsmBuildingsSnapshot({ fetchFn: fetchWith(makeFullPayload({ relVersion: 2 })), origin }),
  ).rejects.toThrow("OSM_RELATION_FULL_STALE_REL_700");
  const missingVersion = makeFullPayload({});
  const elements = missingVersion.elements.map(({ version: _version, ...element }) => element);
  await expect(
    fetchOsmBuildingsSnapshot({ fetchFn: fetchWith({ ...missingVersion, elements }), origin }),
  ).rejects.toThrow("OSM_RELATION_FULL_STALE_REL_700");
  await expect(
    fetchOsmBuildingsSnapshot({ fetchFn: fetchWith(makeFullPayload({ relVersion: 3.5 })), origin }),
  ).rejects.toThrow("OSM_RELATION_FULL_700_INVALID_ELEMENT_VERSION");

  const complete = makeFullPayload({});
  const dir = mkdtempSync(path.join(tmpdir(), "osm-revision-conflict-"));
  try {
    const targetPath = path.join(dir, "snapshot.offsets.json");
    await refreshOsmBuildingsSnapshot({ origin, targetPath, fetchFn: fetchWith(complete) });
    const previous = readFileSync(targetPath);
    for (const [id, change, reason] of [
      [1, { lon: origin.longitude - 1e-7 }, "NODE_1"],
      [100, { nodes: [1, 4, 3, 2, 1] }, "WAY_100"],
      [700, { tags: { type: "multipolygon", building: "yes", height: "9" } }, "REL_700"],
      [
        700,
        {
          members: [
            { type: "way", ref: 100, role: "" },
            { type: "way", ref: 101, role: "inner" },
          ],
        },
        "REL_700",
      ],
    ] as const) {
      const conflict = {
        ...complete,
        elements: complete.elements.map((element) =>
          element.id === id ? { ...element, ...change } : element,
        ),
      };
      await expect(
        refreshOsmBuildingsSnapshot({ origin, targetPath, fetchFn: fetchWith(conflict) }),
      ).rejects.toThrow("OSM_CONCURRENT_REVISION_DRIFT_" + reason);
      expect(readFileSync(targetPath).equals(previous)).toBe(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects self-intersecting and zero-area standalone OSM building rings through the diagnostic gate", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const bowtieSnapshot: OsmOverpassSnapshot = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6003, lat: 0.4003 },
      { type: "node", id: 3, lon: 0.6001, lat: 0.4 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4001 },
      { type: "way", id: 810, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
    ],
  };
  const bowtieRes = osmOverpassToGeoJsonWithDiagnostics(bowtieSnapshot);
  expect(bowtieRes.diagnostics).toContainEqual({
    elementId: "way/810",
    code: "RING_SELF_INTERSECTS",
    severity: "error",
  });
  expect(bowtieRes.collection.features).toHaveLength(0);
  expect(() => osmOverpassToGeoJson(bowtieSnapshot)).toThrow(
    "OSM_CONVERSION_FAILED:RING_SELF_INTERSECTS:way/810",
  );

  const zeroAreaSnapshot: OsmOverpassSnapshot = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6001, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6002, lat: 0.4 },
      { type: "way", id: 811, nodes: [1, 2, 3, 1], tags: { building: "yes" } },
    ],
  };
  const zeroRes = osmOverpassToGeoJsonWithDiagnostics(zeroAreaSnapshot);
  expect(zeroRes.diagnostics).toContainEqual({
    elementId: "way/811",
    code: "RING_ZERO_AREA",
    severity: "error",
  });
  expect(zeroRes.collection.features).toHaveLength(0);
  expect(() => osmOverpassToGeoJson(zeroAreaSnapshot)).toThrow(
    "OSM_CONVERSION_FAILED:RING_ZERO_AREA:way/811",
  );

  const makeMockFetch = (snap: OsmOverpassSnapshot) =>
    (async (input: string | URL | Request) => {
      if (String(input).includes("/map.json")) {
        return new Response(JSON.stringify(snap), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

  await expect(
    fetchOsmBuildingsSnapshot({ fetchFn: makeMockFetch(bowtieSnapshot), origin }),
  ).rejects.toThrow("OSM_MULTIPOLYGON_VALIDATION_FAILED");
  await expect(
    fetchOsmBuildingsSnapshot({ fetchFn: makeMockFetch(zeroAreaSnapshot), origin }),
  ).rejects.toThrow("OSM_MULTIPOLYGON_VALIDATION_FAILED");
});

test("snapshot publication through a directory alias contends with the repository rebuild lock", () => {
  const root = mkdtempSync(path.join(tmpdir(), "osm-lock-alias-"));
  try {
    const canonical = path.join(root, "pipeline/data/home-300m");
    const mixed = path.join(root, "PiPeLiNe/DaTa/HoMe-300M");
    mkdirSync(canonical, { recursive: true });
    if (!existsSync(mixed)) {
      mkdirSync(path.dirname(mixed), { recursive: true });
      symlinkSync(canonical, mixed, process.platform === "win32" ? "junction" : "dir");
    }
    const name = "fixture.offsets.json";
    const target = path.join(canonical, name);
    const alias = path.join(mixed, name);
    writeSnapshotAtomically(target, "before");
    const publish = () => writeSnapshotAtomically(alias, "after");
    withRebuildLock(resolveRebuildLockPath(root), () => {
      expect(publish).toThrow("REBUILD_LOCK_BUSY");
      expect(readFileSync(target, "utf8")).toBe("before");
      expect(readdirSync(canonical)).toEqual([name]);
    });
    publish();
    expect(readFileSync(target, "utf8")).toBe("after");
    expect(readdirSync(canonical)).toEqual([name]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refreshOsmBuildingsSnapshot serializes acquisition with publication and rejects stale fetchedAt overwrites", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const tmp = mkdtempSync(path.join(tmpdir(), "osm-refresh-serialize-"));
  try {
    const outPath = path.join(tmp, "osm-buildings-350m.json");
    const lockPath = path.join(tmp, "rebuild.lock.sqlite");
    const newerPayload = JSON.stringify({
      version: 0.6,
      fetchedAt: "2026-12-03T12:00:00Z",
      elements: [],
    });
    const stalePayload = JSON.stringify({
      version: 0.6,
      fetchedAt: "2026-12-03T11:59:59Z",
      elements: [{ type: "way", id: 99 }],
    });
    writeSnapshotAtomically(outPath, newerPayload, { lockPath });
    expect(() => writeSnapshotAtomically(outPath, stalePayload, { lockPath })).toThrow(
      "SNAPSHOT_STALE_FETCHED_AT",
    );
    expect(readFileSync(outPath, "utf8")).toBe(newerPayload);

    // Delayed /full.json must still record fetchedAt from acquisition start and hold the lock against concurrent refreshes.
    let resolveFull!: () => void;
    const fullGate = new Promise<void>((resolve) => {
      resolveFull = resolve;
    });
    let fullStartedResolve!: () => void;
    const fullStarted = new Promise<void>((resolve) => {
      fullStartedResolve = resolve;
    });

    const slowFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/map.json")) {
        return new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              { type: "node", id: 1, version: 1, lon: 0.6, lat: 0.4 },
              { type: "node", id: 2, version: 1, lon: 0.6002, lat: 0.4 },
              { type: "node", id: 3, version: 1, lon: 0.6002, lat: 0.4002 },
              { type: "node", id: 4, version: 1, lon: 0.6, lat: 0.4002 },
              {
                type: "way",
                id: 10,
                version: 1,
                nodes: [1, 2, 3, 4, 1],
                tags: { building: "yes" },
              },
              {
                type: "relation",
                id: 701,
                version: 1,
                tags: { type: "multipolygon", building: "yes" },
                members: [
                  { type: "way", ref: 10, role: "outer" },
                  { type: "way", ref: 11, role: "inner" },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/relation/701/full.json")) {
        fullStartedResolve();
        await fullGate;
        return new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              { type: "node", id: 1, version: 1, lon: 0.6, lat: 0.4 },
              { type: "node", id: 2, version: 1, lon: 0.6002, lat: 0.4 },
              { type: "node", id: 3, version: 1, lon: 0.6002, lat: 0.4002 },
              { type: "node", id: 4, version: 1, lon: 0.6, lat: 0.4002 },
              { type: "node", id: 5, version: 1, lon: 0.60005, lat: 0.40005 },
              { type: "node", id: 6, version: 1, lon: 0.60015, lat: 0.40005 },
              { type: "node", id: 7, version: 1, lon: 0.60015, lat: 0.40015 },
              { type: "node", id: 8, version: 1, lon: 0.60005, lat: 0.40015 },
              {
                type: "way",
                id: 10,
                version: 1,
                nodes: [1, 2, 3, 4, 1],
                tags: { building: "yes" },
              },
              { type: "way", id: 11, version: 1, nodes: [5, 6, 7, 8, 5] },
              {
                type: "relation",
                id: 701,
                version: 1,
                tags: { type: "multipolygon", building: "yes" },
                members: [
                  { type: "way", ref: 10, role: "outer" },
                  { type: "way", ref: 11, role: "inner" },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const firstTarget = path.join(tmp, "serialized.json");
    const firstPromise = refreshOsmBuildingsSnapshot({
      targetPath: firstTarget,
      lockPath,
      fetchFn: slowFetch,
      origin,
    });
    await fullStarted;
    await expect(
      refreshOsmBuildingsSnapshot({
        targetPath: firstTarget,
        lockPath,
        fetchFn: slowFetch,
        origin,
      }),
    ).rejects.toThrow("REBUILD_LOCK_BUSY");
    resolveFull();
    const firstSummary = await firstPromise;
    expect(existsSync(firstTarget)).toBe(true);
    expect(JSON.parse(readFileSync(firstTarget, "utf8")).fetchedAt).toBe(firstSummary.fetchedAt);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("infers outer and inner rings for unambiguous nested blank-role multipolygons while applying single-contact and overlap checks", () => {
  const mkSquareNodes = (baseId: number, x0: number, y0: number, x1: number, y1: number) => [
    { type: "node" as const, id: baseId, lon: x0, lat: y0 },
    { type: "node" as const, id: baseId + 1, lon: x1, lat: y0 },
    { type: "node" as const, id: baseId + 2, lon: x1, lat: y1 },
    { type: "node" as const, id: baseId + 3, lon: x0, lat: y1 },
  ];
  const outerNodes = mkSquareNodes(1, 0.6, 0.4, 0.6004, 0.4004);
  const courtyardNodes = mkSquareNodes(11, 0.6001, 0.4001, 0.6003, 0.4003);
  const islandNodes = mkSquareNodes(21, 0.60015, 0.40015, 0.60025, 0.40025);

  const blankNestedElements = [
    ...outerNodes,
    ...courtyardNodes,
    { type: "way" as const, id: 101, nodes: [1, 2, 3, 4, 1] },
    { type: "way" as const, id: 102, nodes: [11, 12, 13, 14, 11] },
  ];
  const relBlankNested = {
    type: "relation" as const,
    id: 950,
    tags: { type: "multipolygon", building: "yes" },
    members: [
      { type: "way" as const, ref: 102, role: "" },
      { type: "way" as const, ref: 101, role: "" },
    ],
  };
  const relBlankNestedRev = { ...relBlankNested, members: [...relBlankNested.members].reverse() };

  const fwd = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [...blankNestedElements, relBlankNested],
  });
  const rev = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [...blankNestedElements, relBlankNestedRev],
  });
  expect(fwd.diagnostics).toEqual([]);
  expect(rev.diagnostics).toEqual([]);
  const geomFwd = fwd.collection.features.find((f) => f.id === "relation/950")?.geometry;
  const geomRev = rev.collection.features.find((f) => f.id === "relation/950")?.geometry;
  expect(geomFwd).toEqual(geomRev);
  expect(geomFwd?.type).toBe("Polygon");
  expect((geomFwd as { coordinates: unknown[][] }).coordinates).toHaveLength(2);

  // Three concentric blank-role rings: outer shell -> courtyard hole -> inner courtyard island shell.
  const concentric = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...blankNestedElements,
      ...islandNodes,
      { type: "way", id: 103, nodes: [21, 22, 23, 24, 21] },
      {
        type: "relation",
        id: 951,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 103, role: "" },
          { type: "way", ref: 102, role: "" },
          { type: "way", ref: 101, role: "" },
        ],
      },
    ],
  });
  expect(concentric.diagnostics).toEqual([]);
  const concentricGeom = concentric.collection.features.find((f) => f.id === "relation/951")
    ?.geometry as { type: string; coordinates: unknown[][][] } | undefined;
  expect(concentricGeom?.type).toBe("MultiPolygon");
  expect(concentricGeom?.coordinates).toHaveLength(2);
  expect(concentricGeom?.coordinates[0]).toHaveLength(2);
  expect(concentricGeom?.coordinates[1]).toHaveLength(1);

  // Explicit "outer" + blank-role inner ring inside it succeeds as a Polygon with 1 hole.
  const mixedExplicitOuterBlankInner = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...blankNestedElements,
      {
        type: "relation",
        id: 952,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 101, role: "outer" },
          { type: "way", ref: 102, role: "" },
        ],
      },
    ],
  });
  expect(mixedExplicitOuterBlankInner.diagnostics).toEqual([]);
  const mixedGeom = mixedExplicitOuterBlankInner.collection.features.find(
    (f) => f.id === "relation/952",
  )?.geometry as { type: string; coordinates: unknown[][] } | undefined;
  expect(mixedGeom?.type).toBe("Polygon");
  expect(mixedGeom?.coordinates).toHaveLength(2);

  // Two nested explicit "outer" rings still fail overlap validation rather than mutating explicit roles.
  const nestedExplicitOuters = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...blankNestedElements,
      {
        type: "relation",
        id: 953,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 101, role: "outer" },
          { type: "way", ref: 102, role: "outer" },
        ],
      },
    ],
  });
  expect(nestedExplicitOuters.diagnostics).toContainEqual({
    elementId: "relation/953",
    code: "MULTIPOLYGON_COMPONENTS_OVERLAP",
    severity: "error",
  });

  // A blank-role ring touching the outer shell boundary at one corner vertex is inferred as a valid courtyard hole; sharing an outer edge still fails.
  const touchingBlank = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...outerNodes,
      { type: "node", id: 31, lon: 0.6002, lat: 0.4001 },
      { type: "node", id: 32, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 33, lon: 0.6001, lat: 0.4002 },
      { type: "way", id: 101, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 104, nodes: [1, 31, 32, 33, 1] },
      {
        type: "relation",
        id: 954,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 101, role: "" },
          { type: "way", ref: 104, role: "" },
        ],
      },
    ],
  });
  expect(touchingBlank.diagnostics).toEqual([]);
  const touchingBlankGeom = touchingBlank.collection.features.find((f) => f.id === "relation/954")
    ?.geometry as { type: string; coordinates: unknown[][] } | undefined;
  expect(touchingBlankGeom?.type).toBe("Polygon");
  expect(touchingBlankGeom?.coordinates).toHaveLength(2);

  const sharedOuterEdgeBlank = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...outerNodes,
      { type: "node", id: 32, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 33, lon: 0.6001, lat: 0.4002 },
      { type: "node", id: 34, lon: 0.6002, lat: 0.4 },
      { type: "way", id: 101, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 104, nodes: [1, 34, 32, 33, 1] },
      {
        type: "relation",
        id: 954,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 101, role: "" },
          { type: "way", ref: 104, role: "" },
        ],
      },
    ],
  });
  expect(sharedOuterEdgeBlank.diagnostics).toContainEqual({
    elementId: "relation/954",
    code: "MULTIPOLYGON_COMPONENTS_OVERLAP",
    severity: "error",
  });

  // Courtyard split across an explicit "inner" open way and a blank-role open way stitches deterministically in either member order.
  const splitMixedCourtyardWays = [
    { type: "way" as const, id: 101, nodes: [1, 2, 3, 4, 1] },
    { type: "way" as const, id: 105, nodes: [11, 12, 13] },
    { type: "way" as const, id: 106, nodes: [13, 14, 11] },
  ];
  const splitCourtyardFwd = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...outerNodes,
      ...courtyardNodes,
      ...splitMixedCourtyardWays,
      {
        type: "relation",
        id: 955,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 105, role: "inner" },
          { type: "way", ref: 101, role: "outer" },
          { type: "way", ref: 106, role: "" },
        ],
      },
    ],
  });
  const splitCourtyardRev = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...outerNodes,
      ...courtyardNodes,
      ...splitMixedCourtyardWays,
      {
        type: "relation",
        id: 955,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 106, role: "" },
          { type: "way", ref: 101, role: "outer" },
          { type: "way", ref: 105, role: "inner" },
        ],
      },
    ],
  });
  expect(splitCourtyardFwd.diagnostics).toEqual([]);
  expect(splitCourtyardRev).toEqual(splitCourtyardFwd);
  const splitCourtyardGeom = splitCourtyardFwd.collection.features.find(
    (f) => f.id === "relation/955",
  )?.geometry as { type: string; coordinates: unknown[][] } | undefined;
  expect(splitCourtyardGeom?.type).toBe("Polygon");
  expect(splitCourtyardGeom?.coordinates).toHaveLength(2);

  // Split blank-only courtyard inside a split outer shell infers the hole after stitching all open segments.
  const splitAllWays = [
    { type: "way" as const, id: 107, nodes: [1, 2, 3] },
    { type: "way" as const, id: 108, nodes: [3, 4, 1] },
    { type: "way" as const, id: 109, nodes: [11, 12, 13] },
    { type: "way" as const, id: 110, nodes: [13, 14, 11] },
  ];
  const splitBlankCourtyard = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...outerNodes,
      ...courtyardNodes,
      ...splitAllWays,
      {
        type: "relation",
        id: 956,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 109, role: "" },
          { type: "way", ref: 107, role: "outer" },
          { type: "way", ref: 110, role: "" },
          { type: "way", ref: 108, role: "" },
        ],
      },
    ],
  });
  expect(splitBlankCourtyard.diagnostics).toEqual([]);
  const splitBlankGeom = splitBlankCourtyard.collection.features.find(
    (f) => f.id === "relation/956",
  )?.geometry as { type: string; coordinates: unknown[][] } | undefined;
  expect(splitBlankGeom?.type).toBe("Polygon");
  expect(splitBlankGeom?.coordinates).toHaveLength(2);

  // An open ring mixing explicit "outer" and explicit "inner" ways must fail closed rather than guessing a role.
  const conflictingOpenRoles = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...outerNodes,
      { type: "way", id: 107, nodes: [1, 2, 3] },
      { type: "way", id: 108, nodes: [3, 4, 1] },
      {
        type: "relation",
        id: 957,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 107, role: "outer" },
          { type: "way", ref: 108, role: "inner" },
        ],
      },
    ],
  });
  expect(conflictingOpenRoles.diagnostics).toContainEqual({
    elementId: "relation/957",
    code: "CONFLICTING_RING_ROLES",
    severity: "error",
  });
  expect(conflictingOpenRoles.collection.features.some((f) => f.id === "relation/957")).toBe(false);
});

test("diagnoses unclosed standalone building ways while allowing open ways in valid multipolygons", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const openStandalonePayload = {
    version: 0.6,
    elements: [
      { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
      { type: "node" as const, id: 2, lon: 0.6001, lat: 0.4 },
      { type: "node" as const, id: 3, lon: 0.6001, lat: 0.4001 },
      { type: "way" as const, id: 501, nodes: [1, 2, 3], tags: { building: "yes" } },
    ],
  };

  const openDiag = osmOverpassToGeoJsonWithDiagnostics(openStandalonePayload);
  expect(openDiag.diagnostics).toContainEqual({
    elementId: "way/501",
    code: "OPEN_RING_UNCLOSED",
    severity: "error",
  });
  expect(openDiag.collection.features).toHaveLength(0);
  expect(() => osmOverpassToGeoJson(openStandalonePayload)).toThrow("OSM_CONVERSION_FAILED");

  const openFetch = (async () =>
    new Response(JSON.stringify(openStandalonePayload), {
      status: 200,
    })) as unknown as typeof fetch;
  await expect(fetchOsmBuildingsSnapshot({ fetchFn: openFetch, origin })).rejects.toThrow(
    "OSM_MULTIPOLYGON_VALIDATION_FAILED",
  );

  const distinctEndNodeIdsSameCoordPayload = {
    version: 0.6,
    elements: [
      { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
      { type: "node" as const, id: 2, lon: 0.6001, lat: 0.4 },
      { type: "node" as const, id: 3, lon: 0.6001, lat: 0.4001 },
      { type: "node" as const, id: 4, lon: 0.6, lat: 0.4001 },
      { type: "node" as const, id: 5, lon: 0.6, lat: 0.4 },
      { type: "way" as const, id: 504, nodes: [1, 2, 3, 4, 5], tags: { building: "yes" } },
    ],
  };
  const distinctIdDiag = osmOverpassToGeoJsonWithDiagnostics(distinctEndNodeIdsSameCoordPayload);
  expect(distinctIdDiag.diagnostics).toContainEqual({
    elementId: "way/504",
    code: "OPEN_RING_UNCLOSED",
    severity: "error",
  });
  expect(distinctIdDiag.collection.features).toHaveLength(0);
  expect(() => osmOverpassToGeoJson(distinctEndNodeIdsSameCoordPayload)).toThrow(
    "OSM_CONVERSION_FAILED",
  );
  const distinctIdFetch = (async () =>
    new Response(JSON.stringify(distinctEndNodeIdsSameCoordPayload), {
      status: 200,
    })) as unknown as typeof fetch;
  await expect(fetchOsmBuildingsSnapshot({ fetchFn: distinctIdFetch, origin })).rejects.toThrow(
    "OSM_MULTIPOLYGON_VALIDATION_FAILED",
  );

  const validOpenMemberPayload: OsmOverpassSnapshot = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6001, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4001 },
      { type: "way", id: 502, nodes: [1, 2, 3], tags: { building: "yes" } },
      { type: "way", id: 503, nodes: [3, 4, 1] },
      {
        type: "relation",
        id: 960,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 502, role: "outer" },
          { type: "way", ref: 503, role: "outer" },
        ],
      },
    ],
  };
  const memberResult = osmOverpassToGeoJsonWithDiagnostics(validOpenMemberPayload);
  expect(memberResult.diagnostics).toEqual([]);
  expect(memberResult.collection.features).toHaveLength(1);
  expect(memberResult.collection.features[0]?.id).toBe("relation/960");
  expect(memberResult.collection.features[0]?.geometry?.type).toBe("Polygon");
});

test("fetchOsmBuildingsSnapshot preserves building:min_height through normalization", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const payload = {
    version: 0.6,
    elements: [
      { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
      { type: "node" as const, id: 2, lon: 0.6001, lat: 0.4 },
      { type: "node" as const, id: 3, lon: 0.6001, lat: 0.4001 },
      { type: "node" as const, id: 4, lon: 0.6, lat: 0.4001 },
      {
        type: "way" as const,
        id: 601,
        nodes: [1, 2, 3, 4, 1],
        tags: { building: "yes", height: "20", "building:min_height": "15" },
      },
    ],
  };
  const fetchFn = (async () =>
    new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch;

  const fetched = await fetchOsmBuildingsSnapshot({ fetchFn, origin });
  const fetchedWay = fetched.snapshot.elements.find((e) => e.type === "way" && e.id === 601) as
    { tags?: Record<string, string> } | undefined;
  expect(fetchedWay?.tags?.["building:min_height"]).toBe("15");

  const geojson = osmOverpassToGeoJson(fetched.snapshot);
  const { world } = normalizeGeoJsonSourceWithAliases(geojson, {
    origin: { ...origin, altitude: 0 },
    datasetRevision: "osm-min-height-test",
    source: { kind: "osm", revision: "test", licence: "ODbL-1.0" },
  });
  expect(world.buildings).toHaveLength(1);
  expect(world.buildings[0]?.baseElevation).toBe(15);
  expect(world.buildings[0]?.wallHeight).toBe(5);
});

test("preserves an explicit total when the default storey height would invert an inferred base", async () => {
  const { origin, outerNodes } = discardedProbeFixture();
  const way = {
    type: "way",
    id: 20,
    nodes: [5, 6, 7, 8, 5],
    tags: {
      building: "yes",
      height: "15",
      "building:levels": "6",
      "building:min_level": "5",
      "roof:shape": "flat",
    },
  };
  const { check } = await fetchOsmBuildingsSnapshot({
    origin,
    fetchFn: (async () => Response.json({ elements: [...outerNodes, way] })) as typeof fetch,
  });
  const options = {
    origin,
    datasetRevision: "storey-height-fixture",
    source: { kind: "osm" as const, revision: "fixture", licence: "ODbL-1.0" },
  };
  const { buildings } = normalizeGeoJsonSource(check.collection, options);
  expect(buildings).toHaveLength(1);
  const building = buildings[0]!;
  expect(building.levels).toBe(6);
  expect(building.baseElevation).toBeCloseTo(12.5, 6);
  expect(building.wallHeight).toBeCloseTo(2.5, 6);
  expect(building.attributes?.["baseElevation"]?.quality).toBe("inferred");
  expect(building.attributes?.["wallHeight"]?.quality).toBe("inferred");
  expect(building.attributes?.["levels"]?.quality).toBe("source_only");
  expect(renderedBuildingElementTopElevation(building, 0).topY).toBeCloseTo(15, 6);
  const feature = check.collection.features[0]!;
  expect(() =>
    normalizeGeoJsonSource(
      {
        type: "FeatureCollection",
        features: [{ ...feature, properties: { ...feature.properties, min_height: "16" } }],
      },
      options,
    ),
  ).toThrow("GEOJSON_VERTICAL_RANGE_INVALID");
});

for (const asPart of [false, true]) {
  test(`retains an elevated ${asPart ? "roof part" : "standalone roof"} with declared roof levels and unknown thickness`, async () => {
    const { origin, outerNodes } = discardedProbeFixture();
    const parent = { type: "way", id: 20, nodes: [5, 6, 7, 8, 5], tags: { building: "yes" } };
    const tags: Record<string, string> = {
      ...(asPart ? { "building:part": "roof", "building:parent": "way/20" } : { building: "roof" }),
      "building:levels": "0",
      "roof:levels": "1",
      "roof:shape": "flat",
      min_height: "9",
    };
    const acquire = (roofTags: Record<string, string>) =>
      fetchOsmBuildingsSnapshot({
        origin,
        fetchFn: (async () =>
          Response.json({
            elements: [
              ...outerNodes,
              ...(asPart ? [parent] : []),
              { type: "way", id: 21, nodes: parent.nodes, tags: roofTags },
            ],
          })) as typeof fetch,
      });
    const { check } = await acquire(tags);
    expect(check.diagnostics).toEqual([]);
    expect(
      check.collection.features.find(({ id }) => id === "way/21")?.properties?.["roof:levels"],
    ).toBe("1");
    const { buildings } = normalizeGeoJsonSource(check.collection, {
      origin,
      datasetRevision: "roof-levels-fixture",
      source: { kind: "osm", revision: "fixture", licence: "ODbL-1.0" },
    });
    expect(buildings).toHaveLength(1);
    if (asPart) expect(buildings[0]!.parts).toHaveLength(1);
    const roof = asPart ? buildings[0]!.parts![0]! : buildings[0]!;
    expect(roof).toMatchObject({ baseElevation: 9, levels: 0, wallHeight: 0 });
    expect(roof.roofHeight).toBeUndefined();
    expect(roof.attributes?.["baseElevation"]?.quality).toBe("source_only");
    expect(roof.attributes?.["levels"]?.quality).toBe("source_only");
    expect(roof.attributes?.["wallHeight"]?.quality).toBe("unknown");
    await expect(acquire({ ...tags, height: "8" })).rejects.toThrow(
      "GEOJSON_VERTICAL_RANGE_INVALID",
    );
  });
}

for (const [shape, wallHeight, roofHeight] of [
  ["flat", 2.5, undefined],
  ["gabled", 0, 2.5],
] as const) {
  test(`acquires an elevated zero-storey standalone ${shape} roof at its source height`, async () => {
    const { origin, outerNodes } = discardedProbeFixture();
    const roof = {
      type: "way",
      id: 20,
      nodes: [5, 6, 7, 8, 5],
      tags: {
        building: "roof",
        "building:levels": "0",
        min_height: "9",
        "roof:shape": shape,
        "roof:height": "2.5",
      },
    };
    const { check } = await fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async () => Response.json({ elements: [...outerNodes, roof] })) as typeof fetch,
    });
    const { buildings } = normalizeGeoJsonSource(check.collection, {
      origin,
      datasetRevision: "standalone-roof",
      source: { kind: "osm", revision: "1", licence: "ODbL-1.0" },
    });
    expect(buildings).toHaveLength(1);
    const building = buildings[0]!;
    expect(building).toMatchObject({ baseElevation: 9, levels: 0, roofType: shape, wallHeight });
    expect(building.roofHeight).toBe(roofHeight);
    expect(renderedBuildingElementTopElevation(building, 0)).toEqual({
      baseY: 9,
      topY: 11.5,
      heightKnown: true,
    });
  });
}

test("infers a blank-role courtyard hole even when an inner island touches its corner vertex", () => {
  const baseElements = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.601, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.601, lat: 0.401 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.401 },
    { type: "node" as const, id: 5, lon: 0.6001, lat: 0.4001 },
    { type: "node" as const, id: 6, lon: 0.6004, lat: 0.4001 },
    { type: "node" as const, id: 7, lon: 0.6004, lat: 0.4004 },
    { type: "node" as const, id: 8, lon: 0.6001, lat: 0.4004 },
    { type: "node" as const, id: 22, lon: 0.6003, lat: 0.4002 },
    { type: "node" as const, id: 23, lon: 0.6002, lat: 0.40025 },
    { type: "way" as const, id: 100, nodes: [1, 2, 3, 4, 1] },
    { type: "way" as const, id: 101, nodes: [5, 6, 7, 8, 5] },
    { type: "way" as const, id: 105, nodes: [5, 22, 23, 5] },
  ];
  const explicitIsland = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseElements,
      {
        type: "relation",
        id: 961,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "" },
          { type: "way", ref: 105, role: "outer" },
        ],
      },
    ],
  });
  expect(explicitIsland.diagnostics).toEqual([]);
  const geom = explicitIsland.collection.features.find((f) => f.id === "relation/961")?.geometry as
    { type: string; coordinates: unknown[][][] } | undefined;
  expect(geom?.type).toBe("MultiPolygon");
  expect(geom?.coordinates).toHaveLength(2);
  expect(geom?.coordinates[0]).toHaveLength(2);
  expect(geom?.coordinates[1]).toHaveLength(1);

  const blankIsland = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseElements,
      {
        type: "relation",
        id: 961,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "outer" },
          { type: "way", ref: 101, role: "" },
          { type: "way", ref: 105, role: "" },
        ],
      },
    ],
  });
  expect(blankIsland.diagnostics).toEqual([]);
  expect(blankIsland.collection.features).toEqual(explicitIsland.collection.features);

  const allBlank = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseElements,
      {
        type: "relation",
        id: 961,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 105, role: "" },
          { type: "way", ref: 101, role: "" },
          { type: "way", ref: 100, role: "" },
        ],
      },
    ],
  });
  expect(allBlank.diagnostics).toEqual([]);
  expect(allBlank.collection.features).toEqual(explicitIsland.collection.features);

  // A blank-role ring inside the courtyard that shares a collinear edge with the courtyard must still be rejected.
  const sharedEdgeRejected = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseElements,
      { type: "way", id: 106, nodes: [5, 6, 22, 5] },
      {
        type: "relation",
        id: 962,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "" },
          { type: "way", ref: 101, role: "" },
          { type: "way", ref: 106, role: "" },
        ],
      },
    ],
  });
  expect(sharedEdgeRejected.diagnostics).toContainEqual({
    elementId: "relation/962",
    code: "OVERLAPPING_HOLES",
    severity: "error",
  });

  // A blank-role ring that crosses the courtyard boundary must still be rejected.
  const crossingRejected = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...baseElements,
      { type: "node", id: 24, lon: 0.6003, lat: 0.40005 },
      { type: "way", id: 107, nodes: [5, 22, 24, 5] },
      {
        type: "relation",
        id: 963,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 100, role: "" },
          { type: "way", ref: 101, role: "" },
          { type: "way", ref: 107, role: "" },
        ],
      },
    ],
  });
  expect(crossingRejected.diagnostics).toContainEqual({
    elementId: "relation/963",
    code: "OVERLAPPING_HOLES",
    severity: "error",
  });
});

test("accepts an explicit courtyard hole touching its outer ring at one vertex during snapshot fetch while rejecting two-vertex pinches", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const singleTouchPayload = {
    version: 0.6,
    elements: [
      { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
      { type: "node" as const, id: 2, lon: 0.6001, lat: 0.4 },
      { type: "node" as const, id: 3, lon: 0.6001, lat: 0.4001 },
      { type: "node" as const, id: 4, lon: 0.6, lat: 0.4001 },
      { type: "node" as const, id: 5, lon: 0.60004, lat: 0.40002 },
      { type: "node" as const, id: 6, lon: 0.60002, lat: 0.40004 },
      { type: "way" as const, id: 710, nodes: [1, 2, 3, 4, 1] },
      { type: "way" as const, id: 711, nodes: [1, 5, 6, 1] },
      {
        type: "relation" as const,
        id: 970,
        tags: { type: "multipolygon", building: "yes", height: "12" },
        members: [
          { type: "way" as const, ref: 710, role: "outer" },
          { type: "way" as const, ref: 711, role: "inner" },
        ],
      },
    ],
  };
  const fetchFn = (async () =>
    new Response(JSON.stringify(singleTouchPayload), { status: 200 })) as unknown as typeof fetch;
  const fetched = await fetchOsmBuildingsSnapshot({ fetchFn, origin });
  const converted = osmOverpassToGeoJsonWithDiagnostics(fetched.snapshot);
  expect(converted.diagnostics).toEqual([]);
  expect(converted.collection.features).toHaveLength(1);
  const { world } = normalizeGeoJsonSourceWithAliases(converted.collection, {
    origin: { ...origin, altitude: 0 },
    datasetRevision: "osm-single-point-hole",
    source: { kind: "osm", revision: "test", licence: "ODbL-1.0" },
  });
  expect(world.buildings).toHaveLength(1);
  expect(validateSurfaceGeometry(world.buildings[0]!.geometry)).toEqual([]);

  const pinchRejected = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, lon: 0.6001, lat: 0.4 },
      { type: "node", id: 3, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 4, lon: 0.6, lat: 0.4001 },
      { type: "node", id: 5, lon: 0.60002, lat: 0.40008 },
      { type: "way", id: 710, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 712, nodes: [1, 3, 5, 1] },
      {
        type: "relation",
        id: 971,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 710, role: "outer" },
          { type: "way", ref: 712, role: "inner" },
        ],
      },
    ],
  });
  expect(pinchRejected.diagnostics).toContainEqual({
    elementId: "relation/971",
    code: "HOLE_TOUCHES_OR_CROSSES_OUTER",
    severity: "error",
  });

  // Two stacked diamond holes each touching outer once and meeting at center disconnect the interior; non-cyclic touch chain stays valid.
  const pinchChainPayload: OsmOverpassSnapshot = {
    version: 0.6,
    elements: [
      { type: "node", id: 101, lon: 0.6, lat: 0.4 },
      { type: "node", id: 102, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 103, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 104, lon: 0.6, lat: 0.4002 },
      { type: "node", id: 105, lon: 0.6001, lat: 0.4 },
      { type: "node", id: 106, lon: 0.60015, lat: 0.40005 },
      { type: "node", id: 107, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 108, lon: 0.60005, lat: 0.40005 },
      { type: "node", id: 109, lon: 0.60015, lat: 0.40015 },
      { type: "node", id: 110, lon: 0.6001, lat: 0.4002 },
      { type: "node", id: 111, lon: 0.60005, lat: 0.40015 },
      { type: "way", id: 810, nodes: [101, 105, 102, 103, 110, 104, 101] },
      { type: "way", id: 811, nodes: [105, 106, 107, 108, 105] },
      { type: "way", id: 812, nodes: [107, 109, 110, 111, 107] },
      {
        type: "relation",
        id: 972,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 810, role: "outer" },
          { type: "way", ref: 811, role: "inner" },
          { type: "way", ref: 812, role: "inner" },
        ],
      },
    ],
  };
  const pinchChain = osmOverpassToGeoJsonWithDiagnostics(pinchChainPayload);
  expect(pinchChain.diagnostics).toContainEqual({
    elementId: "relation/972",
    code: "OVERLAPPING_HOLES",
    severity: "error",
  });
  await expect(
    fetchOsmBuildingsSnapshot({
      fetchFn: (async () =>
        new Response(JSON.stringify(pinchChainPayload), {
          status: 200,
        })) as unknown as typeof fetch,
      origin,
    }),
  ).rejects.toThrow(/OSM_MULTIPOLYGON_VALIDATION_FAILED/);

  const validTouchChain = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      { type: "node", id: 201, lon: 0.6, lat: 0.4 },
      { type: "node", id: 202, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 203, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 204, lon: 0.6, lat: 0.4002 },
      { type: "node", id: 205, lon: 0.6001, lat: 0.4 },
      { type: "node", id: 206, lon: 0.60015, lat: 0.40005 },
      { type: "node", id: 207, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 208, lon: 0.60005, lat: 0.40005 },
      { type: "node", id: 209, lon: 0.60015, lat: 0.40014 },
      { type: "node", id: 210, lon: 0.6001, lat: 0.40018 },
      { type: "node", id: 211, lon: 0.60005, lat: 0.40014 },
      { type: "way", id: 820, nodes: [201, 205, 202, 203, 204, 201] },
      { type: "way", id: 821, nodes: [205, 206, 207, 208, 205] },
      { type: "way", id: 822, nodes: [207, 209, 210, 211, 207] },
      {
        type: "relation",
        id: 973,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 820, role: "outer" },
          { type: "way", ref: 821, role: "inner" },
          { type: "way", ref: 822, role: "inner" },
        ],
      },
    ],
  });
  expect(validTouchChain.diagnostics).toEqual([]);
  expect(validTouchChain.collection.features).toHaveLength(1);

  const withBlankRoles = <
    T extends {
      elements: Array<{
        type: string;
        members?: Array<{ type: string; ref: number; role?: string }>;
      }>;
    },
  >(
    payload: T,
  ): T => ({
    ...payload,
    elements: payload.elements.map((el) =>
      el.type === "relation" && el.members
        ? { ...el, members: el.members.map((m) => ({ ...m, role: "" })) }
        : el,
    ),
  });
  const blankSingleTouch = osmOverpassToGeoJsonWithDiagnostics(withBlankRoles(singleTouchPayload));
  expect(blankSingleTouch.diagnostics).toEqual([]);
  expect(blankSingleTouch.collection.features).toEqual(converted.collection.features);

  const blankPinch = osmOverpassToGeoJsonWithDiagnostics(
    withBlankRoles({
      version: 0.6,
      elements: [
        { type: "node", id: 1, lon: 0.6, lat: 0.4 },
        { type: "node", id: 2, lon: 0.6001, lat: 0.4 },
        { type: "node", id: 3, lon: 0.6001, lat: 0.4001 },
        { type: "node", id: 4, lon: 0.6, lat: 0.4001 },
        { type: "node", id: 5, lon: 0.60002, lat: 0.40008 },
        { type: "way", id: 710, nodes: [1, 2, 3, 4, 1] },
        { type: "way", id: 712, nodes: [1, 3, 5, 1] },
        {
          type: "relation",
          id: 971,
          tags: { type: "multipolygon", building: "yes" },
          members: [
            { type: "way", ref: 710, role: "" },
            { type: "way", ref: 712, role: "" },
          ],
        },
      ],
    }),
  );
  expect(blankPinch.diagnostics).toContainEqual({
    elementId: "relation/971",
    code: "HOLE_TOUCHES_OR_CROSSES_OUTER",
    severity: "error",
  });

  const blankPinchChain = osmOverpassToGeoJsonWithDiagnostics(withBlankRoles(pinchChainPayload));
  expect(blankPinchChain.diagnostics).toContainEqual({
    elementId: "relation/972",
    code: "OVERLAPPING_HOLES",
    severity: "error",
  });

  const blankValidTouchChain = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      { type: "node", id: 201, lon: 0.6, lat: 0.4 },
      { type: "node", id: 202, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 203, lon: 0.6002, lat: 0.4002 },
      { type: "node", id: 204, lon: 0.6, lat: 0.4002 },
      { type: "node", id: 205, lon: 0.6001, lat: 0.4 },
      { type: "node", id: 206, lon: 0.60015, lat: 0.40005 },
      { type: "node", id: 207, lon: 0.6001, lat: 0.4001 },
      { type: "node", id: 208, lon: 0.60005, lat: 0.40005 },
      { type: "node", id: 209, lon: 0.60015, lat: 0.40014 },
      { type: "node", id: 210, lon: 0.6001, lat: 0.40018 },
      { type: "node", id: 211, lon: 0.60005, lat: 0.40014 },
      { type: "way", id: 820, nodes: [201, 205, 202, 203, 204, 201] },
      { type: "way", id: 821, nodes: [205, 206, 207, 208, 205] },
      { type: "way", id: 822, nodes: [207, 209, 210, 211, 207] },
      {
        type: "relation",
        id: 973,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 820, role: "" },
          { type: "way", ref: 821, role: "" },
          { type: "way", ref: 822, role: "" },
        ],
      },
    ],
  });
  expect(blankValidTouchChain.diagnostics).toEqual([]);
  expect(blankValidTouchChain.collection.features).toEqual(validTouchChain.collection.features);

  const fetchedUrls: string[] = [];
  const sharedMissingNodeInitial = {
    version: 0.6,
    elements: [
      { type: "node", id: 301, lon: 0.6, lat: 0.4, version: 1 },
      { type: "node", id: 302, lon: 0.6001, lat: 0.4, version: 1 },
      { type: "node", id: 303, lon: 0.6001, lat: 0.4001, version: 1 },
      { type: "node", id: 304, lon: 0.6, lat: 0.4001, version: 1 },
      { type: "way", id: 830, nodes: [301, 302, 305, 304, 301], version: 1 },
      { type: "way", id: 831, nodes: [302, 303, 305, 304, 302], version: 1 },
      {
        type: "relation",
        id: 974,
        version: 1,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 830, role: "outer" }],
      },
      {
        type: "relation",
        id: 975,
        version: 1,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 831, role: "outer" }],
      },
    ],
  };
  await fetchOsmBuildingsSnapshot({
    fetchFn: (async (url: string | URL) => {
      const s = String(url);
      fetchedUrls.push(s);
      if (s.includes("/relation/974/full.json")) {
        return new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              { type: "node", id: 301, lon: 0.6, lat: 0.4, version: 1 },
              { type: "node", id: 302, lon: 0.6001, lat: 0.4, version: 1 },
              { type: "node", id: 304, lon: 0.6, lat: 0.4001, version: 1 },
              { type: "node", id: 305, lon: 0.60005, lat: 0.40015, version: 2 },
              { type: "way", id: 830, nodes: [301, 302, 305, 304, 301], version: 1 },
              {
                type: "relation",
                id: 974,
                version: 1,
                tags: { type: "multipolygon", building: "yes" },
                members: [{ type: "way", ref: 830, role: "outer" }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (s.includes("/relation/975/full.json")) {
        return new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              { type: "node", id: 302, lon: 0.6001, lat: 0.4, version: 1 },
              { type: "node", id: 303, lon: 0.6001, lat: 0.4001, version: 1 },
              { type: "node", id: 304, lon: 0.6, lat: 0.4001, version: 1 },
              { type: "node", id: 305, lon: 0.60005, lat: 0.40015, version: 2 },
              { type: "way", id: 831, nodes: [302, 303, 305, 304, 302], version: 1 },
              {
                type: "relation",
                id: 975,
                version: 1,
                tags: { type: "multipolygon", building: "yes" },
                members: [{ type: "way", ref: 831, role: "outer" }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(sharedMissingNodeInitial), { status: 200 });
    }) as unknown as typeof fetch,
    origin,
  });
  expect(fetchedUrls.some((u) => u.includes("/relation/974/full.json"))).toBe(true);
  expect(fetchedUrls.some((u) => u.includes("/relation/975/full.json"))).toBe(true);
});

test("fetchOsmBuildingsSnapshot rejects /full.json when a selected multipolygon changes to a non-multipolygon relation type", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const baseMap = {
    version: 0.6,
    elements: [
      { type: "node", id: 1, version: 1, lon: 0.6, lat: 0.4 },
      { type: "node", id: 2, version: 1, lon: 0.6002, lat: 0.4 },
      { type: "node", id: 3, version: 1, lon: 0.6002, lat: 0.4002 },
      { type: "way", id: 850, version: 1, nodes: [1, 2, 3, 4, 1] },
      {
        type: "relation",
        id: 980,
        version: 1,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 850, role: "outer" }],
      },
    ],
  };
  await expect(
    fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async (url: string | URL) => {
        const s = String(url);
        if (s.includes("/relation/980/full.json")) {
          return new Response(
            JSON.stringify({
              version: 0.6,
              elements: [
                { type: "node", id: 1, version: 1, lon: 0.6, lat: 0.4 },
                { type: "node", id: 2, version: 1, lon: 0.6002, lat: 0.4 },
                { type: "node", id: 3, version: 1, lon: 0.6002, lat: 0.4002 },
                { type: "node", id: 4, version: 1, lon: 0.6, lat: 0.4002 },
                { type: "way", id: 850, version: 1, nodes: [1, 2, 3, 4, 1] },
                {
                  type: "relation",
                  id: 980,
                  version: 2,
                  tags: { type: "secret_type_text", building: "yes" },
                  members: [{ type: "way", ref: 850, role: "outer" }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(baseMap), { status: 200 });
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow(/^OSM_RELATION_FULL_UNSUPPORTED_TYPE_980$/);
});

test("fetchOsmBuildingsSnapshot preserves review diagnostics across tag sanitization without publishing stripped tags", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const baseNodes = [
    { type: "node", id: 1, version: 1, lon: 0.5998, lat: 0.4 },
    { type: "node", id: 2, version: 1, lon: 0.6004, lat: 0.4 },
    { type: "node", id: 3, version: 1, lon: 0.6004, lat: 0.4005 },
    { type: "node", id: 4, version: 1, lon: 0.5998, lat: 0.4005 },
    { type: "node", id: 5, version: 1, lon: 0.6, lat: 0.4001 },
    { type: "node", id: 6, version: 1, lon: 0.6002, lat: 0.4001 },
    { type: "node", id: 7, version: 1, lon: 0.6002, lat: 0.4003 },
    { type: "node", id: 8, version: 1, lon: 0.6, lat: 0.4003 },
  ];
  const distinctSnapshot = await fetchOsmBuildingsSnapshot({
    origin,
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...baseNodes,
            {
              type: "way",
              id: 860,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes", amenity: "school", name: "Le Loi" },
            },
            { type: "way", id: 861, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 981,
              version: 1,
              tags: { type: "multipolygon", building: "yes" },
              members: [
                { type: "way", ref: 860, role: "outer" },
                { type: "way", ref: 861, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch,
  });
  const serializedDistinct = JSON.stringify(distinctSnapshot.snapshot);
  expect(serializedDistinct).not.toContain("amenity");
  expect(serializedDistinct).not.toContain("school");
  expect(serializedDistinct).not.toContain("Le Loi");
  const distinctRel = distinctSnapshot.snapshot.elements.find(
    (
      el,
    ): el is Extract<(typeof distinctSnapshot.snapshot.elements)[number], { type: "relation" }> =>
      el.type === "relation" && el.id === 981,
  );
  expect(distinctRel?.independentOuterWayIds).toEqual([860]);
  expect(distinctSnapshot.check.diagnostics).toEqual([
    {
      elementId: "relation/981",
      memberId: "way/860",
      code: "STANDALONE_OUTER_REQUIRES_REVIEW",
      severity: "review",
    },
  ]);
  expect(distinctSnapshot.check.collection.features.map((f) => f.id)).toEqual([
    "relation/981",
    "way/860",
  ]);

  const matchingSnapshot = await fetchOsmBuildingsSnapshot({
    origin,
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...baseNodes,
            {
              type: "way",
              id: 860,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes", amenity: "school" },
            },
            { type: "way", id: 861, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 981,
              version: 1,
              tags: { type: "multipolygon", building: "yes", amenity: "school" },
              members: [
                { type: "way", ref: 860, role: "outer" },
                { type: "way", ref: 861, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch,
  });
  const matchingRel = matchingSnapshot.snapshot.elements.find(
    (
      el,
    ): el is Extract<(typeof matchingSnapshot.snapshot.elements)[number], { type: "relation" }> =>
      el.type === "relation" && el.id === 981,
  );
  expect(matchingRel?.independentOuterWayIds).toBeUndefined();
  expect(matchingSnapshot.check.diagnostics).toEqual([]);
  expect(matchingSnapshot.check.collection.features.map((f) => f.id)).toEqual(["relation/981"]);
});

test("preserves shared outer way and requires review across all sharing relations when any relation has independent semantics", () => {
  const nodes = [
    { type: "node" as const, id: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, lon: 0.6004, lat: 0.4 },
    { type: "node" as const, id: 3, lon: 0.6004, lat: 0.4004 },
    { type: "node" as const, id: 4, lon: 0.6, lat: 0.4004 },
    { type: "node" as const, id: 5, lon: 0.60005, lat: 0.40005 },
    { type: "node" as const, id: 6, lon: 0.60015, lat: 0.40005 },
    { type: "node" as const, id: 7, lon: 0.60015, lat: 0.40015 },
    { type: "node" as const, id: 8, lon: 0.60005, lat: 0.40015 },
    { type: "node" as const, id: 9, lon: 0.6002, lat: 0.4002 },
    { type: "node" as const, id: 10, lon: 0.6003, lat: 0.4002 },
    { type: "node" as const, id: 11, lon: 0.6003, lat: 0.4003 },
    { type: "node" as const, id: 12, lon: 0.6002, lat: 0.4003 },
  ];

  for (const matchingFirst of [true, false]) {
    const firstTags = matchingFirst
      ? { type: "multipolygon", building: "yes", height: "14" }
      : { type: "multipolygon", "building:part": "yes", height: "30" };
    const secondTags = matchingFirst
      ? { type: "multipolygon", "building:part": "yes", height: "30" }
      : { type: "multipolygon", building: "yes", height: "14" };
    const res = osmOverpassToGeoJsonWithDiagnostics({
      version: 0.6,
      elements: [
        ...nodes,
        { type: "way", id: 870, nodes: [1, 2, 3, 4, 1], tags: { building: "yes", height: "14" } },
        { type: "way", id: 871, nodes: [5, 6, 7, 8, 5] },
        { type: "way", id: 872, nodes: [9, 10, 11, 12, 9] },
        {
          type: "relation",
          id: 985,
          tags: firstTags,
          members: [
            { type: "way", ref: 870, role: "outer" },
            { type: "way", ref: 871, role: "inner" },
          ],
        },
        {
          type: "relation",
          id: 986,
          tags: secondTags,
          members: [
            { type: "way", ref: 870, role: "outer" },
            { type: "way", ref: 872, role: "inner" },
          ],
        },
      ],
    });
    expect(res.collection.features.some((f) => f.id === "way/870")).toBe(true);
    const rel985 = res.collection.features.find((f) => f.id === "relation/985");
    const rel986 = res.collection.features.find((f) => f.id === "relation/986");
    expect(rel985?.aliasIds).toBeUndefined();
    expect(rel986?.aliasIds).toBeUndefined();
    expect(res.diagnostics).toEqual([
      {
        elementId: "relation/985",
        memberId: "way/870",
        code: "STANDALONE_OUTER_REQUIRES_REVIEW",
        severity: "review",
      },
      {
        elementId: "relation/986",
        memberId: "way/870",
        code: "STANDALONE_OUTER_REQUIRES_REVIEW",
        severity: "review",
      },
    ]);
  }
});

test("infers blank-role ring roles for non-building multipolygons before diagnostics and during acquisition", async () => {
  const origin = { latitude: 0.4002, longitude: 0.6002 };
  const elements = [
    // Campus outer way 100
    { type: "node" as const, id: 10, lon: 0.5998, lat: 0.3998 },
    { type: "node" as const, id: 11, lon: 0.6006, lat: 0.3998 },
    { type: "node" as const, id: 12, lon: 0.6006, lat: 0.4006 },
    { type: "node" as const, id: 13, lon: 0.5998, lat: 0.4006 },
    // Courtyard building way 200 strictly inside campus 100
    { type: "node" as const, id: 1, lon: 0.6001, lat: 0.4001 },
    { type: "node" as const, id: 2, lon: 0.6003, lat: 0.4001 },
    { type: "node" as const, id: 3, lon: 0.6003, lat: 0.4003 },
    { type: "node" as const, id: 4, lon: 0.6001, lat: 0.4003 },
    { type: "way" as const, id: 100, version: 1, nodes: [10, 11, 12, 13, 10] },
    {
      type: "way" as const,
      id: 200,
      version: 1,
      nodes: [1, 2, 3, 4, 1],
      tags: { building: "yes" },
    },
    {
      type: "relation" as const,
      id: 704,
      version: 1,
      tags: { type: "multipolygon", amenity: "school", name: "Campus" },
      members: [
        { type: "way" as const, ref: 100, role: "" },
        { type: "way" as const, ref: 200, role: "" },
      ],
    },
  ];

  const direct = osmOverpassToGeoJsonWithDiagnostics({ version: 0.6, elements });
  expect(direct.diagnostics).toEqual([]);
  expect(direct.collection.features.map((f) => f.id)).toEqual(["way/200"]);

  const inMapUrls: string[] = [];
  const inMapFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    inMapUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(JSON.stringify({ version: 0.6, elements }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const acquiredInMap = await fetchOsmBuildingsSnapshot({ fetchFn: inMapFetch, origin });
  expect(inMapUrls.some((u) => u.includes("/full.json"))).toBe(false);
  expect(acquiredInMap.check.diagnostics).toEqual([]);
  expect(acquiredInMap.check.collection.features.map((f) => f.id)).toEqual(["way/200"]);
  expect(acquiredInMap.snapshot.elements.some((el) => el.type === "relation")).toBe(false);
  expect(acquiredInMap.snapshot.elements.some((el) => el.type === "way" && el.id === 100)).toBe(
    false,
  );

  // When outer campus way 100 lies outside /map.json, fetch /full.json first, then prune once way 200 proves inner.
  const partialElements = elements.filter(
    (el) => !(el.type === "way" && el.id === 100) && !(el.type === "node" && el.id >= 10),
  );
  const fullUrls: string[] = [];
  const fullFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    fullUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(JSON.stringify({ version: 0.6, elements: partialElements }), {
        status: 200,
      });
    }
    if (url.includes("/relation/704/full.json")) {
      return new Response(JSON.stringify({ version: 0.6, elements }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const acquiredAfterFull = await fetchOsmBuildingsSnapshot({ fetchFn: fullFetch, origin });
  expect(fullUrls.some((u) => u.includes("/relation/704/full.json"))).toBe(true);
  expect(acquiredAfterFull.check.diagnostics).toEqual([]);
  expect(acquiredAfterFull.check.collection.features.map((f) => f.id)).toEqual(["way/200"]);
  expect(acquiredAfterFull.snapshot.elements.some((el) => el.type === "relation")).toBe(false);
  expect(acquiredAfterFull.snapshot.elements.some((el) => el.type === "way" && el.id === 100)).toBe(
    false,
  );

  // Blank-role outer-tagged courtyards inherit cleanly while missing-outer incomplete relations still fail closed.
  const blankOuterElements = [
    ...elements.slice(0, 8),
    {
      type: "way" as const,
      id: 100,
      version: 1,
      nodes: [10, 11, 12, 13, 10],
      tags: { building: "yes" },
    },
    { type: "way" as const, id: 200, version: 1, nodes: [1, 2, 3, 4, 1] },
    {
      type: "relation" as const,
      id: 705,
      version: 1,
      tags: { type: "multipolygon", amenity: "school" },
      members: [
        { type: "way" as const, ref: 100, role: "" },
        { type: "way" as const, ref: 200, role: "" },
      ],
    },
  ];
  const blankOuterRes = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: blankOuterElements,
  });
  expect(blankOuterRes.diagnostics).toEqual([]);
  expect(blankOuterRes.collection.features.map((f) => f.id)).toEqual(["relation/705"]);
  expect(blankOuterRes.collection.features[0]!.geometry?.coordinates).toHaveLength(2);
  const missingOuterRes = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: partialElements,
  });
  expect(missingOuterRes.diagnostics).toContainEqual({
    elementId: "relation/704",
    memberId: "way/100",
    code: "MISSING_WAY_REF",
    severity: "error",
  });
  expect(missingOuterRes.collection.features.some((f) => f.id === "way/200")).toBe(true);
  expect(() =>
    osmOverpassToGeoJson({
      version: 0.6,
      elements: partialElements,
    }),
  ).toThrow("OSM_CONVERSION_FAILED:MISSING_WAY_REF:relation/704");
});

test("re-runs non-building multipolygon selection when /full.json updates node coordinates without changing ways", async () => {
  const origin = { latitude: 0.4002, longitude: 0.6002 };
  const initialElements = [
    // Campus outer way 100
    { type: "node" as const, id: 10, version: 1, lon: 0.5998, lat: 0.3998 },
    { type: "node" as const, id: 11, version: 1, lon: 0.6006, lat: 0.3998 },
    { type: "node" as const, id: 12, version: 1, lon: 0.6006, lat: 0.4006 },
    { type: "node" as const, id: 13, version: 1, lon: 0.5998, lat: 0.4006 },
    // Way 200 initially strictly inside campus 100 (inner courtyard, blank-role)
    { type: "node" as const, id: 1, version: 1, lon: 0.6001, lat: 0.4001 },
    { type: "node" as const, id: 2, version: 1, lon: 0.6003, lat: 0.4001 },
    { type: "node" as const, id: 3, version: 1, lon: 0.6003, lat: 0.4003 },
    { type: "node" as const, id: 4, version: 1, lon: 0.6001, lat: 0.4003 },
    // Separate building multipolygon 701 whose inner way is 200 and outer way 199 requires /full.json
    { type: "way" as const, id: 100, version: 1, nodes: [10, 11, 12, 13, 10] },
    {
      type: "way" as const,
      id: 200,
      version: 1,
      nodes: [1, 2, 3, 4, 1],
      tags: { building: "yes" },
    },
    {
      type: "relation" as const,
      id: 704,
      version: 1,
      tags: { type: "multipolygon", amenity: "school", name: "Campus" },
      members: [
        { type: "way" as const, ref: 100, role: "" },
        { type: "way" as const, ref: 200, role: "" },
      ],
    },
    {
      type: "relation" as const,
      id: 701,
      version: 1,
      tags: { type: "multipolygon", building: "yes" },
      members: [
        { type: "way" as const, ref: 199, role: "outer" },
        { type: "way" as const, ref: 200, role: "inner" },
      ],
    },
  ];
  const movedNodesFor701 = [
    { type: "node" as const, id: 20, version: 1, lon: 0.5996, lat: 0.3996 },
    { type: "node" as const, id: 21, version: 1, lon: 0.6012, lat: 0.3996 },
    { type: "node" as const, id: 22, version: 1, lon: 0.6012, lat: 0.4012 },
    { type: "node" as const, id: 23, version: 1, lon: 0.5996, lat: 0.4012 },
    // Nodes 1..4 move way 200 outside campus 100 while way 200 keeps identical id, version, and node refs.
    { type: "node" as const, id: 1, version: 2, lon: 0.6008, lat: 0.4008 },
    { type: "node" as const, id: 2, version: 2, lon: 0.601, lat: 0.4008 },
    { type: "node" as const, id: 3, version: 2, lon: 0.601, lat: 0.401 },
    { type: "node" as const, id: 4, version: 2, lon: 0.6008, lat: 0.401 },
  ];
  const fetchedUrls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    fetchedUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(JSON.stringify({ version: 0.6, elements: initialElements }), {
        status: 200,
      });
    }
    if (url.includes("/relation/701/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...movedNodesFor701,
            { type: "way", id: 199, version: 1, nodes: [20, 21, 22, 23, 20] },
            {
              type: "way",
              id: 200,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes" },
            },
            {
              type: "relation",
              id: 701,
              version: 1,
              tags: { type: "multipolygon", building: "yes" },
              members: [
                { type: "way", ref: 199, role: "outer" },
                { type: "way", ref: 200, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/relation/704/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...initialElements.slice(0, 4),
            ...movedNodesFor701.slice(4),
            { type: "way", id: 100, version: 1, nodes: [10, 11, 12, 13, 10] },
            {
              type: "way",
              id: 200,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes" },
            },
            {
              type: "relation",
              id: 704,
              version: 1,
              tags: { type: "multipolygon", amenity: "school", name: "Campus" },
              members: [
                { type: "way", ref: 100, role: "" },
                { type: "way", ref: 200, role: "" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  await expect(fetchOsmBuildingsSnapshot({ fetchFn, origin })).rejects.toThrow(
    "OUTER_TAGGED_BUILDING_MULTIPOLYGON",
  );
  expect(fetchedUrls.some((u) => u.includes("/relation/704/full.json"))).toBe(true);
});

test("fetchOsmBuildingsSnapshot serializes only validated boundary members with normalized roles and rejects invalid boundary members", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const baseNodes = [
    { type: "node" as const, id: 1, version: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, version: 1, lon: 0.6002, lat: 0.4 },
    { type: "node" as const, id: 3, version: 1, lon: 0.6002, lat: 0.4002 },
    { type: "node" as const, id: 4, version: 1, lon: 0.6, lat: 0.4002 },
    { type: "node" as const, id: 5, version: 1, lon: 0.6004, lat: 0.4 },
    { type: "node" as const, id: 6, version: 1, lon: 0.6006, lat: 0.4 },
    { type: "node" as const, id: 7, version: 1, lon: 0.6006, lat: 0.4002 },
    { type: "node" as const, id: 8, version: 1, lon: 0.6004, lat: 0.4002 },
    { type: "node" as const, id: 99, version: 1, lon: 0.6001, lat: 0.4001 },
  ];

  const sanitizeFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...baseNodes,
            { type: "way", id: 100, version: 1, nodes: [1, 2, 3, 4, 1] },
            {
              type: "relation",
              id: 720,
              version: 1,
              tags: { type: "multipolygon", building: "yes" },
              members: [
                { type: "way", ref: 100, role: " outer ", note: "freeform", extra: 123 },
                { type: "node", ref: 99, role: "custom_label_secret", text: "private" },
                { type: "relation", ref: 55, role: "subarea", meta: "x" },
              ],
            },
            {
              type: "relation",
              id: 722,
              version: 1,
              tags: { type: "multipolygon", building: "yes" },
              members: [{ type: "way", ref: 101, role: " outer " }],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/relation/722/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...baseNodes.slice(4, 9),
            { type: "way", id: 101, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 722,
              version: 2,
              tags: { type: "multipolygon", building: "yes" },
              members: [
                { type: "way", ref: 101, role: " outer ", extraFull: "leak_full" },
                { type: "node", ref: 99, role: "label", secret: "full_secret" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const cleanResult = await fetchOsmBuildingsSnapshot({ fetchFn: sanitizeFetch, origin });
  const rel720 = cleanResult.snapshot.elements.find((e) => e.type === "relation" && e.id === 720);
  expect(rel720).toBeDefined();
  if (rel720?.type === "relation") {
    expect(rel720.members).toEqual([{ type: "way", ref: 100, role: "outer" }]);
    expect(Object.keys(rel720.members[0]!).sort()).toEqual(["ref", "role", "type"]);
  }
  const rel722 = cleanResult.snapshot.elements.find((e) => e.type === "relation" && e.id === 722);
  expect(rel722).toBeDefined();
  if (rel722?.type === "relation") {
    expect(rel722.members).toEqual([{ type: "way", ref: 101, role: "outer" }]);
    expect(Object.keys(rel722.members[0]!).sort()).toEqual(["ref", "role", "type"]);
  }
  const serialized = JSON.stringify(cleanResult.snapshot);
  for (const leaked of [
    "freeform",
    "custom_label_secret",
    "private",
    "subarea",
    "leak_full",
    "full_secret",
  ]) {
    expect(serialized).not.toContain(leaked);
  }

  for (const [badMember, expectedCode] of [
    [{ type: "way", ref: 100, role: "innner" }, "UNSUPPORTED_BOUNDARY_ROLE"],
    [{ type: "node", ref: 99, role: "outer" }, "UNSUPPORTED_BOUNDARY_MEMBER_TYPE"],
  ] as const) {
    const badFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/map.json")) {
        return new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              ...baseNodes,
              { type: "way", id: 100, version: 1, nodes: [1, 2, 3, 4, 1] },
              {
                type: "relation",
                id: 721,
                version: 1,
                tags: { type: "multipolygon", building: "yes" },
                members: [{ type: "way", ref: 100, role: "outer" }, badMember],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    await expect(fetchOsmBuildingsSnapshot({ fetchFn: badFetch, origin })).rejects.toThrow(
      expectedCode,
    );
  }
});

test("sweeps orphaned snapshot staging temp files on live refresh and rebuild recovery while keeping dryRun read-only", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "home3d-snapshot-orphan-sweep-"));
  const origin = { latitude: 0.418, longitude: 0.641 };
  const snapshotTarget = path.join(tmp, "osm-buildings-350m.json");
  const snapshotLock = path.join(tmp, ".home-300m-rebuild.lock.sqlite");
  const snapshotOrphan = path.join(tmp, "osm-buildings-350m.json.tmp.98765.0123456789ab");
  const snapshotNonMatch = path.join(tmp, "osm-buildings-350m.json.tmp.keep");
  const unrelatedOrphan = path.join(tmp, "other.json.tmp.99999.fedcba987654");

  const validFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            { type: "node", id: 1, lat: 0.418, lon: 0.641 },
            { type: "node", id: 2, lat: 0.418, lon: 0.6411 },
            { type: "node", id: 3, lat: 0.4181, lon: 0.6411 },
            { type: "node", id: 4, lat: 0.4181, lon: 0.641 },
            {
              type: "way",
              id: 10,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes", "building:levels": "2" },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  try {
    writeFileSync(snapshotOrphan, "stale-staging-payload\n", "utf8");
    writeFileSync(snapshotNonMatch, "keep-me\n", "utf8");
    writeFileSync(unrelatedOrphan, "other-file-temp\n", "utf8");

    await refreshOsmBuildingsSnapshot({
      targetPath: snapshotTarget,
      lockPath: snapshotLock,
      dryRun: true,
      fetchFn: validFetch,
      origin,
    });
    expect(existsSync(snapshotTarget)).toBe(false);
    expect(existsSync(snapshotOrphan)).toBe(true);
    expect(existsSync(snapshotNonMatch)).toBe(true);
    expect(existsSync(unrelatedOrphan)).toBe(true);

    const refreshed = await refreshOsmBuildingsSnapshot({
      targetPath: snapshotTarget,
      lockPath: snapshotLock,
      fetchFn: validFetch,
      origin,
    });
    expect(existsSync(snapshotTarget)).toBe(true);
    expect(refreshed.geoJsonFeatures).toBe(1);
    expect(existsSync(snapshotOrphan)).toBe(false);
    expect(existsSync(snapshotNonMatch)).toBe(true);
    expect(existsSync(unrelatedOrphan)).toBe(true);

    const secondOrphan = path.join(tmp, "osm-buildings-350m.json.tmp.54321.abcdef012345");
    writeFileSync(secondOrphan, "crashed-before-rename\n", "utf8");
    expect(sweepTargetTempFiles([snapshotTarget])).toBe(true);
    expect(existsSync(secondOrphan)).toBe(false);
    expect(existsSync(snapshotNonMatch)).toBe(true);
    expect(existsSync(unrelatedOrphan)).toBe(true);
    expect(existsSync(snapshotTarget)).toBe(true);

    const thirdOrphan = path.join(tmp, "osm-buildings-350m.json.tmp.22222.001122334455");
    writeFileSync(thirdOrphan, "crashed-before-journal-recovery\n", "utf8");
    const journalPath = path.join(tmp, ".rebuild-write-journal.json");
    expect(recoverWriteJournal(journalPath, new Set([snapshotTarget]))).toBe(true);
    expect(existsSync(thirdOrphan)).toBe(false);
    expect(existsSync(snapshotNonMatch)).toBe(true);
    expect(existsSync(unrelatedOrphan)).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("sanitizeTags validates tag values by field and strips free-form text from snapshots", async () => {
  expect(
    sanitizeTags({
      type: "freeform-rel-type",
      roof: "freeform note on roof",
      "roof:shape": "custom-phone-1234",
      "building:parent": "My Custom Building Name",
      height: "approx 12m maybe",
      "building:levels": "3 floors",
      layer: "ground-floor",
      ele: "street level",
      building: "custom-secret-shop-name",
      "building:part": "East Annex Wing",
      name: "Should Be Stripped",
    }),
  ).toEqual({
    building: "yes",
    "building:part": "yes",
  });

  expect(
    sanitizeTags({
      type: "multipolygon",
      building: "apartments",
      "building:part": "retail",
      "building:parent": "WAY/101",
      "roof:shape": "Gabled",
      height: "12.5 M",
      "building:levels": "3",
      "roof:levels": "1",
      layer: "-1",
      ele: "4.2m",
    }),
  ).toEqual({
    type: "multipolygon",
    building: "apartments",
    "building:part": "retail",
    "building:parent": "way/101",
    "roof:shape": "gabled",
    height: "12.5 m",
    "building:levels": "3",
    "roof:levels": "1",
    layer: "-1",
    ele: "4.2m",
  });

  const origin = { latitude: 0.418, longitude: 0.641 };
  const result = await fetchOsmBuildingsSnapshot({
    origin,
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            { type: "node", id: 1, lat: 0.418, lon: 0.641 },
            { type: "node", id: 2, lat: 0.418, lon: 0.6411 },
            { type: "node", id: 3, lat: 0.4181, lon: 0.6411 },
            { type: "node", id: 4, lat: 0.4181, lon: 0.641 },
            {
              type: "way",
              id: 210,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: {
                building: "residential",
                roof: "private-freeform-roof-note",
                "building:parent": "freeform-parent-text",
                "building:levels": "2",
              },
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch,
  });
  const way210 = result.snapshot.elements.find((el) => el.type === "way" && el.id === 210);
  expect(way210 && "tags" in way210 ? way210.tags : undefined).toEqual({
    building: "residential",
    "building:levels": "2",
  });
});

test("fetches /full.json when an untagged multipolygon relation has an in-box inner way and omitted building outer way, while dropping non-building probes cleanly", async () => {
  const origin = { latitude: 0.418, longitude: 0.641 };
  const requestedUrls: string[] = [];

  const rel100InnerNodes = [
    { type: "node", id: 1, lat: 0.41802, lon: 0.64102 },
    { type: "node", id: 2, lat: 0.41802, lon: 0.64104 },
    { type: "node", id: 3, lat: 0.41804, lon: 0.64104 },
    { type: "node", id: 4, lat: 0.41804, lon: 0.64102 },
  ];
  const rel100OuterNodes = [
    { type: "node", id: 5, lat: 0.418, lon: 0.641 },
    { type: "node", id: 6, lat: 0.418, lon: 0.64106 },
    { type: "node", id: 7, lat: 0.41806, lon: 0.64106 },
    { type: "node", id: 8, lat: 0.41806, lon: 0.641 },
  ];
  const rel200InnerNodes = [
    { type: "node", id: 101, lat: 0.41812, lon: 0.64112 },
    { type: "node", id: 102, lat: 0.41812, lon: 0.64114 },
    { type: "node", id: 103, lat: 0.41814, lon: 0.64114 },
    { type: "node", id: 104, lat: 0.41814, lon: 0.64112 },
  ];
  const rel200OuterNodes = [
    { type: "node", id: 105, lat: 0.4181, lon: 0.6411 },
    { type: "node", id: 106, lat: 0.4181, lon: 0.64116 },
    { type: "node", id: 107, lat: 0.41816, lon: 0.64116 },
    { type: "node", id: 108, lat: 0.41816, lon: 0.6411 },
  ];

  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...rel100InnerNodes,
            { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1] },
            {
              type: "relation",
              id: 100,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 20, role: "outer" },
                { type: "way", ref: 10, role: "inner" },
              ],
            },
            ...rel200InnerNodes,
            { type: "way", id: 110, version: 1, nodes: [101, 102, 103, 104, 101] },
            {
              type: "relation",
              id: 200,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 120, role: "outer" },
                { type: "way", ref: 110, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/100/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...rel100InnerNodes,
            ...rel100OuterNodes,
            { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1] },
            {
              type: "way",
              id: 20,
              version: 1,
              nodes: [5, 6, 7, 8, 5],
              tags: { building: "yes", height: "12" },
            },
            {
              type: "relation",
              id: 100,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 20, role: "outer" },
                { type: "way", ref: 10, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/200/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...rel200InnerNodes,
            ...rel200OuterNodes,
            { type: "way", id: 110, version: 1, nodes: [101, 102, 103, 104, 101] },
            {
              type: "way",
              id: 120,
              version: 1,
              nodes: [105, 106, 107, 108, 105],
              tags: { landuse: "grass" },
            },
            {
              type: "relation",
              id: 200,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 120, role: "outer" },
                { type: "way", ref: 110, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const legacyResult = await fetchOsmBuildingsSnapshot({ origin, fetchFn });
  expect(requestedUrls.some((u) => u.endsWith("/relation/100/full.json"))).toBe(true);
  expect(requestedUrls.some((u) => u.endsWith("/relation/200/full.json"))).toBe(true);
  expect(legacyResult.check.diagnostics).toEqual([]);
  expect(legacyResult.check.collection.features.map((f) => f.id)).toEqual(["relation/100"]);
  const legacyFeature = legacyResult.check.collection.features[0]!;
  expect(legacyFeature.geometry?.type).toBe("Polygon");
  expect(legacyFeature.geometry?.coordinates).toHaveLength(2);
  expect(legacyFeature.properties).toMatchObject({ building: "yes", height: "12" });
  expect(legacyResult.snapshot.elements.some((el) => el.type === "relation" && el.id === 200)).toBe(
    false,
  );
  expect(legacyResult.snapshot.elements.some((el) => el.type === "way" && el.id === 120)).toBe(
    false,
  );

  const promotedUrls: string[] = [];
  const upgradedFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    promotedUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...rel100InnerNodes,
            { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1] },
            {
              type: "relation",
              id: 100,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 20, role: "outer" },
                { type: "way", ref: 10, role: "inner" },
              ],
            },
            ...rel200InnerNodes,
            { type: "way", id: 110, version: 1, nodes: [101, 102, 103, 104, 101] },
            {
              type: "relation",
              id: 200,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 120, role: "outer" },
                { type: "way", ref: 110, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/100/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...rel100InnerNodes,
            ...rel100OuterNodes,
            { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1] },
            { type: "way", id: 20, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 100,
              version: 2,
              tags: { type: "multipolygon", building: "yes", height: "12" },
              members: [
                { type: "way", ref: 20, role: "outer" },
                { type: "way", ref: 10, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/200/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...rel200InnerNodes,
            ...rel200OuterNodes,
            { type: "way", id: 110, version: 1, nodes: [101, 102, 103, 104, 101] },
            {
              type: "way",
              id: 120,
              version: 1,
              nodes: [105, 106, 107, 108, 105],
              tags: { landuse: "grass" },
            },
            {
              type: "relation",
              id: 200,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 120, role: "outer" },
                { type: "way", ref: 110, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const { snapshot } = await fetchOsmBuildingsSnapshot({ origin, fetchFn: upgradedFetch });
  expect(promotedUrls.some((u) => u.endsWith("/relation/100/full.json"))).toBe(true);
  expect(promotedUrls.some((u) => u.endsWith("/relation/200/full.json"))).toBe(true);

  const ids = new Set(snapshot.elements.map((el) => `${el.type}/${el.id}`));
  expect(ids.has("relation/100")).toBe(true);
  expect(ids.has("way/20")).toBe(true);
  expect(ids.has("way/10")).toBe(true);
  expect(ids.has("relation/200")).toBe(false);
  expect(ids.has("way/120")).toBe(false);
  expect(ids.has("node/105")).toBe(false);

  const geojson = osmOverpassToGeoJson(snapshot);
  const relFeature = geojson.features.find((f) => f.id === "relation/100");
  expect(relFeature).toBeDefined();
  expect(relFeature?.geometry?.type).toBe("Polygon");
  if (relFeature?.geometry?.type === "Polygon") {
    expect(relFeature.geometry.coordinates).toHaveLength(2);
  }
});

function discardedProbeFixture() {
  const origin = { latitude: 0.418, longitude: 0.631, elevation: 0 };
  const innerNodes = [
    { type: "node" as const, id: 1, lon: 0.6311, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 2, lon: 0.6312, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 3, lon: 0.6312, lat: 0.4182, version: 1 },
    { type: "node" as const, id: 4, lon: 0.6311, lat: 0.4182, version: 1 },
  ];
  const outerNodes = [
    { type: "node" as const, id: 5, lon: 0.631, lat: 0.418, version: 1 },
    { type: "node" as const, id: 6, lon: 0.6313, lat: 0.418, version: 1 },
    { type: "node" as const, id: 7, lon: 0.6313, lat: 0.4183, version: 1 },
    { type: "node" as const, id: 8, lon: 0.631, lat: 0.4183, version: 1 },
  ];
  return { origin, innerNodes, outerNodes };
}

for (const lookup of ["probe", "parent"] as const) {
  const acquire = (sharedVersion: number) => {
    const { origin, innerNodes, outerNodes } = discardedProbeFixture();
    const inner = { type: "way", id: 10, nodes: [1, 2, 3, 4, 1] };
    const outer = { type: "way", id: 20, nodes: [5, 6, 7, 8, 5] };
    const building = { ...outer, id: 30, tags: { building: "yes" } };
    const relation = {
      type: "relation",
      id: 300,
      tags: { type: "multipolygon" },
      members: [
        { type: "way", ref: outer.id, role: "outer" },
        { type: "way", ref: inner.id, role: "inner" },
      ],
    };
    const trigger =
      lookup === "probe"
        ? [relation]
        : [
            ...innerNodes,
            {
              ...inner,
              tags: { "building:part": "yes", "building:parent": `relation/${relation.id}` },
            },
          ];
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/map.json")) {
        return Response.json({ elements: [...outerNodes, building, ...trigger] });
      }
      if (url.endsWith(`/relation/${relation.id}/full.json`)) {
        return Response.json({
          elements: [
            { ...outerNodes[0]!, version: sharedVersion },
            ...outerNodes.slice(1),
            ...innerNodes,
            outer,
            inner,
            relation,
          ],
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    return fetchOsmBuildingsSnapshot({ origin, fetchFn });
  };

  test(`rejects shared node revision drift from a discarded ${lookup} relation`, async () => {
    await expect(acquire(2)).rejects.toThrow("OSM_CONCURRENT_REVISION_DRIFT_WAY_30");
  });

  test(`retains the standalone building when a discarded ${lookup} relation shares unchanged nodes`, async () => {
    const { snapshot, check } = await acquire(1);
    expect(snapshot.elements.map(({ id }) => id)).toEqual([5, 6, 7, 8, 30]);
    expect(check.collection.features.map(({ id }) => id)).toEqual(["way/30"]);
  });
}

test("discarding a speculative non-building multipolygon probe still retains standalone building ways supplied by /full.json", async () => {
  const { origin, innerNodes, outerNodes } = discardedProbeFixture();
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...innerNodes,
            { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1] },
            {
              type: "relation",
              id: 300,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 20, role: "outer" },
                { type: "way", ref: 10, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/300/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...innerNodes,
            ...outerNodes,
            { type: "node", id: 9, lon: 0.6314, lat: 0.4184, version: 1 },
            { type: "node", id: 10, lon: 0.6315, lat: 0.4184, version: 1 },
            { type: "node", id: 11, lon: 0.6315, lat: 0.4185, version: 1 },
            { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1] },
            {
              type: "way",
              id: 20,
              version: 1,
              nodes: [5, 6, 7, 8, 5],
              tags: { building: "yes", height: "9" },
            },
            { type: "way", id: 30, version: 1, nodes: [9, 10, 11, 9], tags: { landuse: "grass" } },
            {
              type: "relation",
              id: 300,
              version: 2,
              tags: { type: "multipolygon", landuse: "residential" },
              members: [
                { type: "way", ref: 20, role: "outer" },
                { type: "way", ref: 10, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const { snapshot, check } = await fetchOsmBuildingsSnapshot({ origin, fetchFn });
  const ids = new Set(snapshot.elements.map((el) => `${el.type}/${el.id}`));
  expect(ids.has("relation/300")).toBe(false);
  expect(ids.has("way/30")).toBe(false);
  expect(ids.has("node/9")).toBe(false);
  expect(ids.has("way/20")).toBe(true);
  expect(ids.has("node/5")).toBe(true);
  expect(check.collection.features.some((f) => f.id === "way/20")).toBe(true);
});

test("reclassifies a discarded speculative probe when a later /full.json adds building=yes to its shared outer way", async () => {
  const origin = { latitude: 0.418, longitude: 0.631, elevation: 0 };
  const innerNodes = [
    { type: "node" as const, id: 1, lon: 0.6311, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 2, lon: 0.6312, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 3, lon: 0.6312, lat: 0.4182, version: 1 },
    { type: "node" as const, id: 4, lon: 0.6311, lat: 0.4182, version: 1 },
  ];
  const outerNodes = [
    { type: "node" as const, id: 5, lon: 0.631, lat: 0.418, version: 1 },
    { type: "node" as const, id: 6, lon: 0.6313, lat: 0.418, version: 1 },
    { type: "node" as const, id: 7, lon: 0.6313, lat: 0.4183, version: 1 },
    { type: "node" as const, id: 8, lon: 0.631, lat: 0.4183, version: 1 },
  ];
  const seenUrls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...outerNodes,
            { type: "way", id: 20, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 400,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 20, role: "outer" },
                { type: "way", ref: 10, role: "inner" },
              ],
            },
            {
              type: "relation",
              id: 401,
              version: 1,
              tags: { type: "multipolygon", building: "yes", height: "12" },
              members: [
                { type: "way", ref: 21, role: "outer" },
                { type: "way", ref: 20, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/400/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...innerNodes,
            ...outerNodes,
            { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1] },
            { type: "way", id: 20, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 400,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 20, role: "outer" },
                { type: "way", ref: 10, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/401/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...outerNodes,
            { type: "node", id: 21, lon: 0.6308, lat: 0.4178, version: 1 },
            { type: "node", id: 22, lon: 0.6315, lat: 0.4178, version: 1 },
            { type: "node", id: 23, lon: 0.6315, lat: 0.4185, version: 1 },
            { type: "node", id: 24, lon: 0.6308, lat: 0.4185, version: 1 },
            { type: "way", id: 21, version: 1, nodes: [21, 22, 23, 24, 21] },
            {
              type: "way",
              id: 20,
              version: 2,
              nodes: [5, 6, 7, 8, 5],
              tags: { building: "yes", height: "9" },
            },
            {
              type: "relation",
              id: 401,
              version: 1,
              tags: { type: "multipolygon", building: "yes", height: "12" },
              members: [
                { type: "way", ref: 21, role: "outer" },
                { type: "way", ref: 20, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  await expect(fetchOsmBuildingsSnapshot({ origin, fetchFn })).rejects.toThrow(
    "OSM_CONCURRENT_REVISION_DRIFT_REL_400",
  );
  expect(seenUrls.some((u) => u.endsWith("/relation/400/full.json"))).toBe(true);
  expect(seenUrls.some((u) => u.endsWith("/relation/401/full.json"))).toBe(true);
});

test("does not falsely re-select a discarded blank-role courtyard probe when only its verified inner building merges", async () => {
  const origin = { latitude: 0.418, longitude: 0.631, elevation: 0 };
  const innerNodes = [
    { type: "node" as const, id: 1, lon: 0.6311, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 2, lon: 0.6312, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 3, lon: 0.6312, lat: 0.4182, version: 1 },
    { type: "node" as const, id: 4, lon: 0.6311, lat: 0.4182, version: 1 },
  ];
  const outerNodes = [
    { type: "node" as const, id: 5, lon: 0.631, lat: 0.418, version: 1 },
    { type: "node" as const, id: 6, lon: 0.6313, lat: 0.418, version: 1 },
    { type: "node" as const, id: 7, lon: 0.6313, lat: 0.4183, version: 1 },
    { type: "node" as const, id: 8, lon: 0.631, lat: 0.4183, version: 1 },
  ];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...outerNodes,
            { type: "way", id: 30, version: 1, nodes: [5, 6, 7, 8, 5], tags: { landuse: "grass" } },
            {
              type: "relation",
              id: 410,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 30, role: "" },
                { type: "way", ref: 20, role: "" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/410/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...innerNodes,
            ...outerNodes,
            { type: "way", id: 30, version: 1, nodes: [5, 6, 7, 8, 5], tags: { landuse: "grass" } },
            {
              type: "way",
              id: 20,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes", height: "9" },
            },
            {
              type: "relation",
              id: 410,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 30, role: "" },
                { type: "way", ref: 20, role: "" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const { snapshot, check } = await fetchOsmBuildingsSnapshot({ origin, fetchFn });
  const ids = new Set(snapshot.elements.map((el) => `${el.type}/${el.id}`));
  expect(ids.has("relation/410")).toBe(false);
  expect(ids.has("way/30")).toBe(false);
  expect(ids.has("way/20")).toBe(true);
  expect(check.collection.features.some((f) => f.id === "way/20")).toBe(true);
});

test("refreshOsmBuildingsSnapshot rejects normalization failures before modifying an existing snapshot", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "home3d-snapshot-normalize-fail-"));
  const origin = { latitude: 0.418, longitude: 0.641 };
  const snapshotTarget = path.join(tmp, "osm-buildings-350m.json");
  const snapshotLock = path.join(tmp, ".home-300m-rebuild.lock.sqlite");
  const originalContent =
    JSON.stringify({
      version: 0.6,
      source: "OpenStreetMap API v0.6 map.json",
      licence: "ODbL-1.0",
      fetchedAt: "2026-12-01T00:00:00Z",
      attribution: "© OpenStreetMap contributors (ODbL 1.0)",
      elements: [],
    }) + "\n";

  const invalidHeightFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            { type: "node", id: 1, lat: 0.418, lon: 0.641 },
            { type: "node", id: 2, lat: 0.418, lon: 0.6411 },
            { type: "node", id: 3, lat: 0.4181, lon: 0.6411 },
            { type: "node", id: 4, lat: 0.4181, lon: 0.641 },
            {
              type: "way",
              id: 10,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes", height: "10", min_height: "15" },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  try {
    writeFileSync(snapshotTarget, originalContent, "utf8");
    await expect(
      refreshOsmBuildingsSnapshot({
        targetPath: snapshotTarget,
        lockPath: snapshotLock,
        fetchFn: invalidHeightFetch,
        origin,
      }),
    ).rejects.toThrow("GEOJSON_VERTICAL_RANGE_INVALID");
    expect(readFileSync(snapshotTarget, "utf8")).toBe(originalContent);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("refreshOsmBuildingsSnapshot rejects recognized negative or zero vertical numeric tags before sanitizeTags strips them", async () => {
  const origin = { latitude: 0.418, longitude: 0.641 };
  const makeSnapshotFetch = (
    tags: Record<string, string>,
    extraElements: Array<Record<string, unknown>> = [],
  ) =>
    (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/map.json")) {
        return new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              { type: "node", id: 1, lat: 0.418, lon: 0.641 },
              { type: "node", id: 2, lat: 0.418, lon: 0.6411 },
              { type: "node", id: 3, lat: 0.4181, lon: 0.6411 },
              { type: "node", id: 4, lat: 0.4181, lon: 0.641 },
              {
                type: "way",
                id: 10,
                version: 1,
                nodes: [1, 2, 3, 4, 1],
                tags,
              },
              ...extraElements,
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

  const tmp = mkdtempSync(path.join(tmpdir(), "home3d-snapshot-vertical-parse-"));
  const snapshotTarget = path.join(tmp, "osm-buildings-350m.json");
  const snapshotLock = path.join(tmp, ".home-300m-rebuild.lock.sqlite");
  const originalContent =
    JSON.stringify({
      version: 0.6,
      source: "OpenStreetMap API v0.6 map.json",
      licence: "ODbL-1.0",
      fetchedAt: "2026-12-01T00:00:00Z",
      attribution: "© OpenStreetMap contributors (ODbL 1.0)",
      elements: [],
    }) + "\n";

  try {
    writeFileSync(snapshotTarget, originalContent, "utf8");
    for (const invalidTags of [
      { building: "yes", height: "10", min_height: "-1" },
      { building: "yes", height: "-5" },
      { building: "yes", height: "0" },
      { building: "yes", "building:levels": "-2" },
    ]) {
      await expect(
        refreshOsmBuildingsSnapshot({
          targetPath: snapshotTarget,
          lockPath: snapshotLock,
          fetchFn: makeSnapshotFetch(invalidTags),
          origin,
        }),
      ).rejects.toThrow("GEOJSON_VERTICAL_RANGE_INVALID");
      expect(readFileSync(snapshotTarget, "utf8")).toBe(originalContent);
    }

    const freeformResult = await fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: makeSnapshotFetch(
        { building: "yes", height: "approx 12m maybe", "building:levels": "3 floors" },
        [
          {
            type: "way",
            id: 99,
            version: 1,
            nodes: [1, 2],
            tags: { highway: "residential", maxheight: "-1", height: "-5" },
          },
        ],
      ),
    });
    const way10 = freeformResult.snapshot.elements.find((el) => el.type === "way" && el.id === 10);
    expect(way10 && "tags" in way10 ? way10.tags : undefined).toEqual({ building: "yes" });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("skips legacy building inference for explicit building=no multipolygons and retains standalone outer building ways", async () => {
  const origin = { latitude: 0.418, longitude: 0.641 };
  const outerNodes = [
    { type: "node" as const, id: 1, lon: 0.641, lat: 0.418, version: 1 },
    { type: "node" as const, id: 2, lon: 0.6413, lat: 0.418, version: 1 },
    { type: "node" as const, id: 3, lon: 0.6413, lat: 0.4183, version: 1 },
    { type: "node" as const, id: 4, lon: 0.641, lat: 0.4183, version: 1 },
  ];
  const innerNodes = [
    { type: "node" as const, id: 5, lon: 0.6411, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 6, lon: 0.6412, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 7, lon: 0.6412, lat: 0.4182, version: 1 },
    { type: "node" as const, id: 8, lon: 0.6411, lat: 0.4182, version: 1 },
  ];

  // 1. Direct snapshot & /map.json fetch with building=no and building:part=no relations reusing building=yes outer way.
  for (const relTags of [
    { type: "multipolygon", building: "no" },
    { type: "multipolygon", "building:part": "no" },
  ] as const) {
    const mapPayload = {
      version: 0.6,
      elements: [
        ...outerNodes,
        ...innerNodes,
        {
          type: "way" as const,
          id: 881,
          version: 1,
          nodes: [1, 2, 3, 4, 1],
          tags: { building: "yes", height: "11" },
        },
        { type: "way" as const, id: 882, version: 1, nodes: [5, 6, 7, 8, 5] },
        {
          type: "relation" as const,
          id: 880,
          version: 1,
          tags: relTags,
          members: [
            { type: "way" as const, ref: 881, role: "outer" as const },
            { type: "way" as const, ref: 882, role: "inner" as const },
          ],
        },
      ],
    };
    const direct = osmOverpassToGeoJsonWithDiagnostics(mapPayload);
    expect(direct.diagnostics).toEqual([]);
    expect(direct.collection.features.map((f) => f.id)).toEqual(["way/881"]);

    const fetchedUrls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes("/map.json")) {
        return new Response(JSON.stringify(mapPayload), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const fetched = await fetchOsmBuildingsSnapshot({ origin, fetchFn });
    expect(fetchedUrls.some((u) => u.includes("/full.json"))).toBe(false);
    expect(fetched.check.diagnostics).toEqual([]);
    expect(fetched.check.collection.features.map((f) => f.id)).toEqual(["way/881"]);
    expect(fetched.snapshot.elements.some((el) => el.type === "relation" && el.id === 880)).toBe(
      false,
    );
  }

  // 2. Speculative probe whose /full.json reveals building=no still retains the standalone building=yes outer way cleanly.
  const probeFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...innerNodes,
            { type: "way", id: 887, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 885,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 886, role: "outer" },
                { type: "way", ref: 887, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/885/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...outerNodes,
            ...innerNodes,
            {
              type: "way",
              id: 886,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes", height: "9" },
            },
            { type: "way", id: 887, version: 1, nodes: [5, 6, 7, 8, 5] },
            {
              type: "relation",
              id: 885,
              version: 2,
              tags: { type: "multipolygon", building: "no" },
              members: [
                { type: "way", ref: 886, role: "outer" },
                { type: "way", ref: 887, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const probeResult = await fetchOsmBuildingsSnapshot({ origin, fetchFn: probeFetch });
  expect(probeResult.check.diagnostics).toEqual([]);
  expect(probeResult.check.collection.features.map((f) => f.id)).toEqual(["way/886"]);
  expect(probeResult.snapshot.elements.some((el) => el.type === "relation" && el.id === 885)).toBe(
    false,
  );
  expect(probeResult.snapshot.elements.some((el) => el.type === "way" && el.id === 886)).toBe(true);

  // 3. Relation with truthy building=yes and building:part=no remains a valid building multipolygon.
  const positiveGuard = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      ...outerNodes,
      ...innerNodes,
      { type: "way", id: 890, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 891, nodes: [5, 6, 7, 8, 5] },
      {
        type: "relation",
        id: 889,
        tags: { type: "multipolygon", building: "yes", "building:part": "no" },
        members: [
          { type: "way", ref: 890, role: "outer" },
          { type: "way", ref: 891, role: "inner" },
        ],
      },
    ],
  });
  expect(positiveGuard.diagnostics).toEqual([]);
  expect(positiveGuard.collection.features.map((f) => f.id)).toEqual(["relation/889"]);
  expect(positiveGuard.collection.features[0]!.geometry?.coordinates).toHaveLength(2);
});

test("preserves imperial and unit-suffixed OSM building heights from snapshot fetch through normalization", async () => {
  expect(
    sanitizeTags({
      building: "yes",
      height: "12'6\"",
      "building:height": "12′ 6″",
      min_height: "3 ft",
      "roof:height": "24 in",
      "building:min_height": "350 cm",
      ele: "100 ft",
    }),
  ).toEqual({
    building: "yes",
    height: "3.81",
    "building:height": "3.81",
    min_height: "0.9144",
    "roof:height": "0.6096",
    "building:min_height": "3.5",
    ele: "30.48",
  });

  expect(
    sanitizeTags({
      building: "yes",
      height: "approx 12'6\"",
      min_height: "12'-6\"",
      "roof:height": "12'6\"ish",
    }),
  ).toEqual({
    building: "yes",
  });

  const origin = { latitude: 0.418, longitude: 0.641 };
  const fetchFn = (async () =>
    new Response(
      JSON.stringify({
        version: 0.6,
        elements: [
          { type: "node", id: 1, lat: 0.418, lon: 0.641 },
          { type: "node", id: 2, lat: 0.418, lon: 0.6411 },
          { type: "node", id: 3, lat: 0.4181, lon: 0.6411 },
          { type: "node", id: 4, lat: 0.4181, lon: 0.641 },
          {
            type: "way",
            id: 910,
            version: 1,
            nodes: [1, 2, 3, 4, 1],
            tags: { building: "yes", height: "12'6\"" },
          },
          {
            type: "way",
            id: 911,
            version: 1,
            nodes: [1, 2, 3, 4, 1],
            tags: {
              building: "yes",
              height: "12'6\"",
              min_height: "3 ft",
              "roof:shape": "gabled",
              "roof:height": "24 in",
            },
          },
          {
            type: "way",
            id: 912,
            version: 1,
            nodes: [1, 2, 3, 4, 1],
            tags: { building: "yes", height: "350 cm" },
          },
        ],
      }),
      { status: 200 },
    )) as unknown as typeof fetch;

  const acquired = await fetchOsmBuildingsSnapshot({ origin, fetchFn });
  expect(acquired.check.diagnostics).toEqual([]);
  const normalized = normalizeGeoJsonSource(acquired.check.collection, {
    origin,
    datasetRevision: "osm-imperial-units-test",
    source: { kind: "osm", revision: "test-1", licence: "ODbL-1.0" },
  });
  expect(normalized.buildings).toHaveLength(3);
  const b910 = normalized.buildings.find((b) => b.localId.includes("way-910"))!;
  const b911 = normalized.buildings.find((b) => b.localId.includes("way-911"))!;
  const b912 = normalized.buildings.find((b) => b.localId.includes("way-912"))!;
  expect(b910.wallHeight).toBeCloseTo(3.81, 6);
  expect(b910.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(b911.baseElevation).toBeCloseTo(0.9144, 6);
  expect(b911.roofHeight).toBeCloseTo(0.6096, 6);
  expect(b911.wallHeight).toBeCloseTo(2.286, 6);
  expect(b911.attributes?.["wallHeight"]?.quality).toBe("source_only");
  expect(b912.wallHeight).toBeCloseTo(3.5, 6);

  const directNormalized = normalizeGeoJsonSource(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "way/913",
          properties: { building: "yes", height: "12'6\"" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0.641, 0.418],
                [0.6411, 0.418],
                [0.6411, 0.4181],
                [0.641, 0.4181],
                [0.641, 0.418],
              ],
            ],
          },
        },
      ],
    },
    {
      origin,
      datasetRevision: "osm-direct-imperial-test",
      source: { kind: "osm", revision: "test-2", licence: "ODbL-1.0" },
    },
  );
  expect(directNormalized.buildings[0]?.wallHeight).toBeCloseTo(3.81, 6);

  const tmp = mkdtempSync(path.join(tmpdir(), "home3d-snapshot-imperial-invalid-"));
  const snapshotTarget = path.join(tmp, "osm-buildings-350m.json");
  const snapshotLock = path.join(tmp, ".home-300m-rebuild.lock.sqlite");
  const originalContent =
    JSON.stringify({
      version: 0.6,
      source: "OpenStreetMap API v0.6 map.json",
      licence: "ODbL-1.0",
      fetchedAt: "2026-12-01T00:00:00Z",
      attribution: "© OpenStreetMap contributors (ODbL 1.0)",
      elements: [],
    }) + "\n";
  try {
    writeFileSync(snapshotTarget, originalContent, "utf8");
    for (const badHeightTags of [
      { building: "yes", height: "-12'6\"" },
      { building: "yes", height: "0'0\"" },
      { building: "yes", height: "5000 ft" },
      { building: "yes", height: "10", min_height: '-6"' },
    ]) {
      const badFetch = (async () =>
        new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              { type: "node", id: 1, lat: 0.418, lon: 0.641 },
              { type: "node", id: 2, lat: 0.418, lon: 0.6411 },
              { type: "node", id: 3, lat: 0.4181, lon: 0.6411 },
              { type: "node", id: 4, lat: 0.4181, lon: 0.641 },
              { type: "way", id: 914, version: 1, nodes: [1, 2, 3, 4, 1], tags: badHeightTags },
            ],
          }),
          { status: 200 },
        )) as unknown as typeof fetch;
      await expect(
        refreshOsmBuildingsSnapshot({
          targetPath: snapshotTarget,
          lockPath: snapshotLock,
          fetchFn: badFetch,
          origin,
        }),
      ).rejects.toThrow("GEOJSON_VERTICAL_RANGE_INVALID");
      expect(readFileSync(snapshotTarget, "utf8")).toBe(originalContent);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("reconciles already-known member ways when a discarded speculative probe removes their building tag", async () => {
  const origin = { latitude: 0.418, longitude: 0.631, elevation: 0 };
  const innerNodes = [
    { type: "node" as const, id: 1, lon: 0.6311, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 2, lon: 0.6312, lat: 0.4181, version: 1 },
    { type: "node" as const, id: 3, lon: 0.6312, lat: 0.4182, version: 1 },
    { type: "node" as const, id: 4, lon: 0.6311, lat: 0.4182, version: 1 },
  ];
  const outerNodes = [
    { type: "node" as const, id: 5, lon: 0.631, lat: 0.418, version: 1 },
    { type: "node" as const, id: 6, lon: 0.6313, lat: 0.418, version: 1 },
    { type: "node" as const, id: 7, lon: 0.6313, lat: 0.4183, version: 1 },
    { type: "node" as const, id: 8, lon: 0.631, lat: 0.4183, version: 1 },
  ];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...innerNodes,
            {
              type: "way",
              id: 20,
              version: 1,
              nodes: [1, 2, 3, 4, 1],
              tags: { building: "yes", height: "9" },
            },
            {
              type: "relation",
              id: 411,
              version: 1,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 30, role: "outer" },
                { type: "way", ref: 20, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/relation/411/full.json")) {
      return new Response(
        JSON.stringify({
          version: 0.6,
          elements: [
            ...innerNodes,
            ...outerNodes,
            { type: "way", id: 30, version: 1, nodes: [5, 6, 7, 8, 5], tags: { landuse: "grass" } },
            { type: "way", id: 20, version: 2, nodes: [1, 2, 3, 4, 1], tags: {} },
            {
              type: "relation",
              id: 411,
              version: 2,
              tags: { type: "multipolygon" },
              members: [
                { type: "way", ref: 30, role: "outer" },
                { type: "way", ref: 20, role: "inner" },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const { snapshot, check } = await fetchOsmBuildingsSnapshot({ origin, fetchFn });
  const ids = new Set(snapshot.elements.map((el) => `${el.type}/${el.id}`));
  expect(ids.has("relation/411")).toBe(false);
  expect(ids.has("way/30")).toBe(false);
  expect(ids.has("way/20")).toBe(false);
  expect(check.collection.features).toHaveLength(0);
});

test("fetchOsmBuildingsSnapshot rejects non-integer, non-positive, or string OSM IDs and node/member references in /map.json and /full.json", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const validNodes = [
    { type: "node", id: 1, version: 1, lon: 0.6, lat: 0.4 },
    { type: "node", id: 2, version: 1, lon: 0.6002, lat: 0.4 },
    { type: "node", id: 3, version: 1, lon: 0.6002, lat: 0.4002 },
    { type: "node", id: 4, version: 1, lon: 0.6, lat: 0.4002 },
  ];

  const badMapCases: Array<{ label: string; elements: unknown[]; expectedError: RegExp }> = [
    {
      label: "string node id + matching string way ref",
      elements: [
        { type: "node", id: "1", version: 1, lon: 0.6, lat: 0.4 },
        ...validNodes.slice(1),
        { type: "way", id: 10, version: 1, nodes: ["1", 2, 3, 4, "1"], tags: { building: "yes" } },
      ],
      expectedError: /^OSM_API_INVALID_NODE_ID$/,
    },
    {
      label: "string way node ref",
      elements: [
        ...validNodes,
        { type: "way", id: 10, version: 1, nodes: [1, "2", 3, 4, 1], tags: { building: "yes" } },
      ],
      expectedError: /^OSM_API_INVALID_WAY_10$/,
    },
    {
      label: "zero way id",
      elements: [
        ...validNodes,
        { type: "way", id: 0, version: 1, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
      ],
      expectedError: /^OSM_API_INVALID_WAY_ID$/,
    },
    {
      label: "unsafe integer node id",
      elements: [{ type: "node", id: Number.MAX_SAFE_INTEGER + 1, version: 1, lon: 0.6, lat: 0.4 }],
      expectedError: /^OSM_API_INVALID_NODE_ID$/,
    },
    {
      label: "negative relation member ref",
      elements: [
        ...validNodes,
        { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
        {
          type: "relation",
          id: 500,
          version: 1,
          tags: { type: "multipolygon", building: "yes" },
          members: [{ type: "way", ref: -10, role: "outer" }],
        },
      ],
      expectedError: /^OSM_API_INVALID_RELATION_MEMBER_500$/,
    },
  ];

  for (const testCase of badMapCases) {
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/map.json")) {
        return new Response(JSON.stringify({ version: 0.6, elements: testCase.elements }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(fetchOsmBuildingsSnapshot({ origin, fetchFn })).rejects.toThrow(
      testCase.expectedError,
    );
  }

  const badFullCases: Array<{ elements: unknown[]; expectedError: RegExp }> = [
    {
      elements: [
        { type: "node", id: "1", version: 1, lon: 0.6, lat: 0.4 },
        ...validNodes.slice(1),
        { type: "way", id: 10, version: 1, nodes: ["1", 2, 3, 4, "1"], tags: { building: "yes" } },
        {
          type: "relation",
          id: 700,
          version: 1,
          tags: { type: "multipolygon", building: "yes" },
          members: [{ type: "way", ref: 10, role: "outer" }],
        },
      ],
      expectedError: /^OSM_RELATION_FULL_700_INVALID_NODE_ID$/,
    },
    {
      elements: [
        ...validNodes,
        { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
        {
          type: "relation",
          id: 700,
          version: 1,
          tags: { type: "multipolygon", building: "yes" },
          members: [{ type: "way", ref: "10", role: "outer" }],
        },
      ],
      expectedError: /^OSM_RELATION_FULL_700_INVALID_RELATION_MEMBER_700$/,
    },
  ];

  for (const testCase of badFullCases) {
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/map.json")) {
        return new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              {
                type: "relation",
                id: 700,
                version: 1,
                tags: { type: "multipolygon", building: "yes" },
                members: [{ type: "way", ref: 10, role: "outer" }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/relation/700/full.json")) {
        return new Response(JSON.stringify({ version: 0.6, elements: testCase.elements }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(fetchOsmBuildingsSnapshot({ origin, fetchFn })).rejects.toThrow(
      testCase.expectedError,
    );
  }
});

test("rejects duplicate (type, id) OSM elements deterministically in conversion and snapshot acquisition", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const squareNodes = [
    { type: "node" as const, id: 1, version: 1, lon: 0.6, lat: 0.4 },
    { type: "node" as const, id: 2, version: 1, lon: 0.6002, lat: 0.4 },
    { type: "node" as const, id: 3, version: 1, lon: 0.6002, lat: 0.4002 },
    { type: "node" as const, id: 4, version: 1, lon: 0.6, lat: 0.4002 },
  ];
  const squareWay = {
    type: "way" as const,
    id: 10,
    version: 1,
    nodes: [1, 2, 3, 4, 1],
    tags: { building: "yes" },
  };
  const altNode = { type: "node" as const, id: 4, version: 2, lon: 0.6, lat: 0.4003 };
  const altWay = {
    type: "way" as const,
    id: 10,
    version: 2,
    nodes: [1, 2, 3, 1],
    tags: { building: "yes" },
  };
  const baseRel = {
    type: "relation" as const,
    id: 500,
    version: 1,
    tags: { type: "multipolygon", building: "yes" },
    members: [{ type: "way" as const, ref: 10, role: "outer" as const }],
  };

  for (const snapshot of [
    { version: 0.6, elements: [...squareNodes, altNode, squareWay] },
    { version: 0.6, elements: [altNode, ...squareNodes, squareWay] },
    { version: 0.6, elements: [...squareNodes, squareWay, altWay] },
    { version: 0.6, elements: [...squareNodes, squareWay, baseRel, baseRel] },
  ]) {
    expect(() => osmOverpassToGeoJsonWithDiagnostics(snapshot)).toThrow(
      /^OSM_OVERPASS_DUPLICATE_ELEMENT:/,
    );
    expect(() => osmOverpassToGeoJson(snapshot)).toThrow(/^OSM_OVERPASS_DUPLICATE_ELEMENT:/);
  }

  for (const [elements, expectedErr] of [
    [[...squareNodes, altNode, squareWay], /^OSM_API_DUPLICATE_NODE_4$/],
    [[...squareNodes, squareWay, altWay], /^OSM_API_DUPLICATE_WAY_10$/],
    [[...squareNodes, squareWay, baseRel, baseRel], /^OSM_API_DUPLICATE_RELATION_500$/],
  ] as const) {
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/map.json")) {
        return new Response(JSON.stringify({ version: 0.6, elements }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(fetchOsmBuildingsSnapshot({ origin, fetchFn })).rejects.toThrow(expectedErr);
  }

  for (const [fullElements, expectedErr] of [
    [[...squareNodes, altNode, squareWay, baseRel], /^OSM_RELATION_FULL_500_DUPLICATE_NODE_4$/],
    [[...squareNodes, squareWay, altWay, baseRel], /^OSM_RELATION_FULL_500_DUPLICATE_WAY_10$/],
    [
      [...squareNodes, squareWay, baseRel, baseRel],
      /^OSM_RELATION_FULL_500_DUPLICATE_RELATION_500$/,
    ],
  ] as const) {
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/map.json")) {
        return new Response(JSON.stringify({ version: 0.6, elements: [baseRel] }), { status: 200 });
      }
      if (url.endsWith("/relation/500/full.json")) {
        return new Response(JSON.stringify({ version: 0.6, elements: fullElements }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(fetchOsmBuildingsSnapshot({ origin, fetchFn })).rejects.toThrow(expectedErr);
  }
});

test("fetchOsmBuildingsSnapshot rejects non-string relation member roles, invalid member types, and malformed tags", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const squareNodes = [
    { type: "node", id: 1, version: 1, lon: 0.6, lat: 0.4 },
    { type: "node", id: 2, version: 1, lon: 0.6002, lat: 0.4 },
    { type: "node", id: 3, version: 1, lon: 0.6002, lat: 0.4002 },
    { type: "node", id: 4, version: 1, lon: 0.6, lat: 0.4002 },
  ];
  const validWay = {
    type: "way",
    id: 10,
    version: 1,
    nodes: [1, 2, 3, 4, 1],
    tags: { building: "yes" },
  };
  const baseRel = {
    type: "relation",
    id: 500,
    version: 1,
    tags: { type: "multipolygon", building: "yes" },
    members: [{ type: "way", ref: 10, role: "outer" }],
  };

  for (const [elements, expectedErr] of [
    [
      [...squareNodes, validWay, { ...baseRel, members: [{ type: "way", ref: 10, role: 1 }] }],
      /^OSM_API_INVALID_RELATION_MEMBER_500$/,
    ],
    [
      [
        ...squareNodes,
        validWay,
        { ...baseRel, members: [{ type: "area", ref: 10, role: "outer" }] },
      ],
      /^OSM_API_INVALID_RELATION_MEMBER_500$/,
    ],
    [[...squareNodes, { ...validWay, tags: { building: 1 } }], /^OSM_API_INVALID_WAY_TAGS_10$/],
    [
      [...squareNodes, validWay, { ...baseRel, tags: ["bad"] }],
      /^OSM_API_INVALID_RELATION_TAGS_500$/,
    ],
  ] as const) {
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/map.json")) {
        return new Response(JSON.stringify({ version: 0.6, elements }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(fetchOsmBuildingsSnapshot({ origin, fetchFn })).rejects.toThrow(expectedErr);
  }

  for (const [fullElements, expectedErr] of [
    [
      [...squareNodes, validWay, { ...baseRel, members: [{ type: "way", ref: 10, role: 1 }] }],
      /^OSM_RELATION_FULL_500_INVALID_RELATION_MEMBER_500$/,
    ],
    [
      [...squareNodes, { ...validWay, tags: { building: 1 } }, baseRel],
      /^OSM_RELATION_FULL_500_INVALID_WAY_TAGS_10$/,
    ],
  ] as const) {
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/map.json")) {
        return new Response(JSON.stringify({ version: 0.6, elements: [baseRel] }), { status: 200 });
      }
      if (url.endsWith("/relation/500/full.json")) {
        return new Response(JSON.stringify({ version: 0.6, elements: fullElements }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(fetchOsmBuildingsSnapshot({ origin, fetchFn })).rejects.toThrow(expectedErr);
  }
});

for (const stale of ["node", "way", "relation"] as const) {
  test(`rejects a stale ${stale} observed only in an earlier full response`, async () => {
    const { origin, outerNodes } = discardedProbeFixture();
    const outer = { type: "way", id: 20, version: 2, nodes: [5, 6, 7, 8, 5] };
    const boundary = { type: "way", ref: outer.id, role: "outer" };
    const probe = {
      type: "relation",
      id: 200,
      tags: { type: "multipolygon" },
      members: [boundary],
    };
    const building = {
      ...probe,
      id: 300,
      version: 2,
      tags: { type: "multipolygon", building: "yes" },
    };
    const observed = { ...building, version: 3, tags: { type: "building" }, members: [] };
    const first =
      stale === "relation"
        ? {
            ...probe,
            tags: {
              type: "multipolygon",
              "building:part": "yes",
              "building:parent": "relation/300",
            },
            members: [boundary, { type: "relation", ref: 300, role: "parent" }],
          }
        : probe;
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/map.json"))
        return Response.json({ elements: stale === "relation" ? [first] : [first, building] });
      if (url.endsWith("/relation/200/full.json"))
        return Response.json({
          elements: [
            ...outerNodes.map((n) => ({ ...n, version: 2 })),
            outer,
            first,
            ...(stale === "relation" ? [observed] : []),
          ],
        });
      if (url.endsWith("/relation/300/full.json"))
        return Response.json({
          elements: [
            ...outerNodes.map((n) => ({ ...n, version: stale === "node" && n.id === 5 ? 1 : 2 })),
            { ...outer, version: stale === "way" ? 1 : 2 },
            building,
          ],
        });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const dir = mkdtempSync(path.join(tmpdir(), "osm-full-version-"));
    try {
      const targetPath = path.join(dir, "snapshot.offsets.json");
      writeFileSync(targetPath, "previous");
      const reason = { node: "NODE_300_5", way: "WAY_300_20", relation: "REL_300" }[stale];
      await expect(refreshOsmBuildingsSnapshot({ origin, targetPath, fetchFn })).rejects.toThrow(
        "OSM_RELATION_FULL_STALE_" + reason,
      );
      expect(readFileSync(targetPath, "utf8") === "previous").toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("rejects an ancillary revision that promotes an excluded multipolygon before publication", async () => {
  const { origin, outerNodes } = discardedProbeFixture();
  const excluded = {
    type: "relation",
    id: 200,
    version: 1,
    tags: { type: "multipolygon", building: "no" },
    members: [{ type: "way", ref: 20, role: "outer" }],
  };
  const incomplete = {
    type: "relation",
    id: 300,
    version: 1,
    tags: { type: "multipolygon", building: "yes" },
    members: [
      { type: "way", ref: 21, role: "outer" },
      { type: "relation", ref: excluded.id, role: "subarea" },
    ],
  };
  const existingWay = { type: "way", id: 20, version: 1, nodes: [5, 6, 7, 5] };
  const missingWay = { type: "way", id: 21, version: 1, nodes: [5, 7, 8, 5] };
  const dir = mkdtempSync(path.join(tmpdir(), "osm-ancillary-revision-"));
  try {
    const targetPath = path.join(dir, "snapshot.offsets.json");
    const refresh = (member: typeof excluded) =>
      refreshOsmBuildingsSnapshot({
        origin,
        targetPath,
        fetchFn: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/map.json")) {
            return Response.json({ elements: [...outerNodes, existingWay, excluded, incomplete] });
          }
          if (url.endsWith("/relation/300/full.json")) {
            return Response.json({ elements: [...outerNodes, missingWay, member, incomplete] });
          }
          return new Response(null, { status: 404 });
        }) as typeof fetch,
      });
    expect((await refresh(excluded)).geoJsonFeatures).toBe(1);
    const previous = readFileSync(targetPath);
    await expect(
      refresh({
        ...excluded,
        version: 2,
        tags: { ...excluded.tags, building: "yes" },
      }),
    ).rejects.toThrow("OSM_CONCURRENT_REVISION_DRIFT_REL_200");
    expect(readFileSync(targetPath).equals(previous)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshes a complete relation when another full response advances its height revision", async () => {
  const { origin, innerNodes, outerNodes } = discardedProbeFixture();
  const outer = { type: "way", id: 20, version: 1, nodes: [5, 6, 7, 8, 5] };
  const inner = { type: "way", id: 10, version: 1, nodes: [1, 2, 3, 4, 1] };
  const selected = {
    type: "relation",
    id: 100,
    version: 1,
    tags: { type: "multipolygon", building: "yes", height: "6" },
    members: [{ type: "way", ref: outer.id, role: "outer" }],
  };
  const newer = { ...selected, version: 2, tags: { ...selected.tags, height: "9" } };
  const incomplete = {
    ...selected,
    id: 200,
    members: [
      { type: "way", ref: inner.id, role: "outer" },
      { type: "relation", ref: selected.id, role: "subarea" },
    ],
  };
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/map.json")) {
      return Response.json({ elements: [...outerNodes, outer, selected, incomplete] });
    }
    if (url.endsWith("/relation/200/full.json")) {
      return Response.json({ elements: [...innerNodes, inner, incomplete, newer] });
    }
    if (url.endsWith("/relation/100/full.json")) {
      return Response.json({ elements: [...outerNodes, outer, newer] });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const { snapshot } = await fetchOsmBuildingsSnapshot({ origin, fetchFn });
  const retained = snapshot.elements.find((el) => el.type === "relation" && el.id === selected.id);
  expect(retained).toEqual({
    type: "relation",
    id: selected.id,
    members: selected.members,
    tags: { type: "multipolygon", building: "yes", height: "9" },
  });
});

test("rejects a malformed explicit parent before falling back to a containing building", async () => {
  const { origin, innerNodes, outerNodes } = discardedProbeFixture();
  const parent = { type: "way", id: 20, nodes: [5, 6, 7, 8, 5], tags: { building: "yes" } };
  const child = {
    type: "way",
    id: 10,
    nodes: [1, 2, 3, 4, 1],
    tags: { "building:part": "yes", "building:parent": "way/0" },
  };
  const dir = mkdtempSync(path.join(tmpdir(), "osm-bad-parent-"));
  try {
    const targetPath = path.join(dir, "snapshot.offsets.json");
    writeFileSync(targetPath, "previous");
    await expect(
      refreshOsmBuildingsSnapshot({
        origin,
        targetPath,
        fetchFn: Object.assign(
          async () =>
            Response.json({
              elements: [...innerNodes, ...outerNodes, parent, child],
            }),
          { preconnect: () => undefined },
        ),
      }),
    ).rejects.toThrow(/^OSM_API_INVALID_BUILDING_PARENT$/);
    expect(readFileSync(targetPath, "utf8")).toBe("previous");
    const outer = { ...child, tags: { "building:part": "yes" } };
    const relation = {
      type: "relation",
      id: 30,
      version: 1,
      members: [{ type: "way", ref: outer.id, role: "outer" }],
      tags: { type: "multipolygon", "building:parent": "way/0" },
    };
    const fetchFn = Object.assign(
      async () =>
        Response.json({ elements: [...innerNodes, ...outerNodes, parent, outer, relation] }),
      { preconnect: () => undefined },
    );
    await expect(refreshOsmBuildingsSnapshot({ origin, targetPath, fetchFn })).rejects.toThrow(
      /^OSM_API_INVALID_BUILDING_PARENT$/,
    );
    expect(readFileSync(targetPath, "utf8")).toBe("previous");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh rejects an older explicit parent after a relation type change", async () => {
  const { origin, outerNodes } = discardedProbeFixture();
  const outer = { type: "way", id: 20, nodes: [5, 6, 7, 8, 5] };
  const child = {
    ...outer,
    id: 10,
    tags: { "building:part": "yes", "building:parent": "relation/300" },
  };
  const parent = {
    type: "relation",
    id: 300,
    version: 2,
    tags: { type: "building" },
    members: [{ type: "way", ref: child.id, role: "part" }],
  };
  const dir = mkdtempSync(path.join(tmpdir(), "osm-parent-revision-"));
  try {
    const targetPath = path.join(dir, "snapshot.offsets.json");
    const refresh = (version: number, height: string) =>
      refreshOsmBuildingsSnapshot({
        origin,
        targetPath,
        fetchFn: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/map.json")) {
            return Response.json({ elements: [...outerNodes, child, parent] });
          }
          if (!url.endsWith("/relation/300/full.json")) return new Response(null, { status: 404 });
          return Response.json({
            elements: [
              ...outerNodes,
              outer,
              {
                ...parent,
                version,
                tags: { type: "multipolygon", building: "yes", height },
                members: [{ type: "way", ref: outer.id, role: "outer" }],
              },
            ],
          });
        }) as typeof fetch,
      });

    expect((await refresh(3, "12")).geoJsonFeatures).toBe(2);
    const previous = readFileSync(targetPath);
    await expect(refresh(1, "9")).rejects.toThrow(/^OSM_RELATION_FULL_STALE_REL_300$/);
    expect(readFileSync(targetPath)).toEqual(previous);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchOsmBuildingsSnapshot resolves out-of-bbox building:parent way and relation targets before normalization and rejects invalid parent responses", async () => {
  const origin = { latitude: 0.4, longitude: 0.6 };
  const makeSquare = (baseId: number, lon0: number, lat0: number, span = 0.0002) => {
    const nodes = [
      { type: "node" as const, id: baseId, version: 1, lon: lon0, lat: lat0 },
      { type: "node" as const, id: baseId + 1, version: 1, lon: lon0 + span, lat: lat0 },
      { type: "node" as const, id: baseId + 2, version: 1, lon: lon0 + span, lat: lat0 + span },
      { type: "node" as const, id: baseId + 3, version: 1, lon: lon0, lat: lat0 + span },
    ];
    return { nodes, ring: [baseId, baseId + 1, baseId + 2, baseId + 3, baseId] };
  };

  // Case 1: projecting part inside bbox references parent way/901 outside bbox.
  const partWaySq = makeSquare(10, 0.6, 0.4, 0.0001);
  const parentWaySq = makeSquare(20, 0.5999, 0.3999, 0.0004);
  const partWayEl = {
    type: "way" as const,
    id: 800,
    version: 1,
    nodes: partWaySq.ring,
    tags: { "building:part": "yes", "building:parent": "way/901", height: "14" },
  };
  const parentWayEl = {
    type: "way" as const,
    id: 901,
    version: 2,
    nodes: parentWaySq.ring,
    tags: { building: "yes", height: "10" },
  };
  const seenWayUrls: string[] = [];
  const fetchWithPart = (shape: typeof partWaySq) =>
    fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        seenWayUrls.push(url);
        if (url.includes("/map.json")) {
          return new Response(
            JSON.stringify({ version: 0.6, elements: [...shape.nodes, partWayEl] }),
            { status: 200 },
          );
        }
        if (url.endsWith("/way/901/full.json")) {
          return new Response(
            JSON.stringify({ version: 0.6, elements: [...parentWaySq.nodes, parentWayEl] }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });
  const wayParentResult = await fetchWithPart(partWaySq);
  expect(seenWayUrls.some((u) => u.endsWith("/way/901/full.json"))).toBe(true);
  const normWayParent = normalizeGeoJsonSource(wayParentResult.check.collection, {
    origin,
    datasetRevision: "parent-way-test",
    source: { kind: "osm", namespace: "t", revision: "1", licence: "ODbL-1.0" },
  });
  expect(normWayParent.buildings).toHaveLength(1);
  expect(normWayParent.buildings[0]!.parts).toHaveLength(1);

  const detached = makeSquare(10, origin.longitude + 0.0005, 0.4, 0.0001);
  await expect(fetchWithPart(detached)).rejects.toThrow("BUILDING_PART_OUTSIDE_PARENT");

  // Case 2: projecting part inside bbox references parent relation/902 outside bbox.
  const parentRelSq = makeSquare(30, 0.5999, 0.3999, 0.0004);
  const partRelChildEl = {
    type: "way" as const,
    id: 801,
    version: 1,
    nodes: partWaySq.ring,
    tags: { "building:part": "yes", "building:parent": "relation/902", height: "16" },
  };
  const seenRelUrls: string[] = [];
  const relParentResult = await fetchOsmBuildingsSnapshot({
    origin,
    fetchFn: (async (input: string | URL | Request) => {
      const url = String(input);
      seenRelUrls.push(url);
      if (url.includes("/map.json")) {
        return new Response(
          JSON.stringify({ version: 0.6, elements: [...partWaySq.nodes, partRelChildEl] }),
          { status: 200 },
        );
      }
      if (url.endsWith("/relation/902/full.json")) {
        return new Response(
          JSON.stringify({
            version: 0.6,
            elements: [
              ...parentRelSq.nodes,
              { type: "way", id: 920, version: 1, nodes: parentRelSq.ring },
              {
                type: "relation",
                id: 902,
                version: 1,
                tags: { type: "multipolygon", building: "yes", height: "12" },
                members: [{ type: "way", ref: 920, role: "outer" }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch,
  });
  expect(seenRelUrls.some((u) => u.endsWith("/relation/902/full.json"))).toBe(true);
  const normRelParent = normalizeGeoJsonSource(relParentResult.check.collection, {
    origin,
    datasetRevision: "parent-rel-test",
    source: { kind: "osm", namespace: "t", revision: "1", licence: "ODbL-1.0" },
  });
  expect(normRelParent.buildings).toHaveLength(1);
  expect(normRelParent.buildings[0]!.parts).toHaveLength(1);

  // Case 3: concurrent shared-node revision drift during parent /way/{id}/full.json fetch fails closed.
  const partialParentNodes = parentWaySq.nodes.slice(0, 3);
  await expect(
    fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/map.json")) {
          return new Response(
            JSON.stringify({
              version: 0.6,
              elements: [
                ...partWaySq.nodes,
                ...partialParentNodes.filter((n) => n.id !== 20),
                { type: "node", id: 20, version: 1, lon: 0.5999, lat: 0.3999 },
                {
                  ...partWayEl,
                  nodes: [20, 11, 12, 13, 20],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/way/901/full.json")) {
          return new Response(
            JSON.stringify({
              version: 0.6,
              elements: [
                { type: "node", id: 20, version: 2, lon: 0.59991, lat: 0.39991 },
                ...parentWaySq.nodes.slice(1),
                parentWayEl,
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow("OSM_CONCURRENT_REVISION_DRIFT_WAY_800");

  // Case 4: non-building parent target fails normalization with GEOJSON_PART_PARENT_NOT_FOUND, and stale/HTTP errors fail explicitly.
  await expect(
    fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/map.json")) {
          return new Response(
            JSON.stringify({ version: 0.6, elements: [...partWaySq.nodes, partWayEl] }),
            { status: 200 },
          );
        }
        if (url.endsWith("/way/901/full.json")) {
          return new Response(
            JSON.stringify({
              version: 0.6,
              elements: [
                ...parentWaySq.nodes,
                { type: "way", id: 901, version: 2, nodes: parentWaySq.ring },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow("GEOJSON_PART_PARENT_NOT_FOUND");

  await expect(
    fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/map.json")) {
          return new Response(
            JSON.stringify({
              version: 0.6,
              elements: [
                ...partWaySq.nodes,
                partWayEl,
                { ...parentWaySq.nodes[0]!, version: 1 },
                { ...parentWayEl, version: 3, nodes: [20, 21, 22, 23, 20] },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/way/901/full.json")) {
          return new Response(
            JSON.stringify({
              version: 0.6,
              elements: [...parentWaySq.nodes, { ...parentWayEl, version: 2 }],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow("OSM_WAY_FULL_STALE_WAY_901_901");

  await expect(
    fetchOsmBuildingsSnapshot({
      origin,
      fetchFn: (async (input: string | URL | Request) => {
        if (String(input).includes("/map.json")) {
          return new Response(
            JSON.stringify({ version: 0.6, elements: [...partWaySq.nodes, partWayEl] }),
            { status: 200 },
          );
        }
        return new Response("server error", { status: 500 });
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow("OSM_WAY_FULL_HTTP_901_500");
});

test("rejects hemisphere-spanning building rings regardless of the first node or direction", () => {
  const nodes: OsmElementFixture[] = [
    [-170, 0],
    [0, 0],
    [20, 1],
    [0, 2],
    [-170, 2],
  ].map(([lon, lat], index) => ({ type: "node", id: index + 1, lon: lon!, lat: lat! }));
  const relation: OsmElementFixture = {
    type: "relation",
    id: 51,
    tags: { type: "multipolygon", building: "yes" },
    members: [{ type: "way", ref: 50, role: "outer" }],
  };

  for (const order of [
    [1, 2, 3, 4, 5, 1],
    [2, 3, 4, 5, 1, 2],
    [2, 1, 5, 4, 3, 2],
  ]) {
    const way: OsmElementFixture = { type: "way", id: 50, nodes: order };
    for (const [id, elements] of [
      ["way/50", [...nodes, { ...way, tags: { building: "yes" } }]],
      ["relation/51", [...nodes, way, relation]],
    ] as const) {
      const result = osmOverpassToGeoJsonWithDiagnostics({ version: 0.6, elements: [...elements] });
      expect(result.diagnostics).toEqual([
        { elementId: id, code: "NONLOCAL_BUILDING_LONGITUDES", severity: "error" },
      ]);
      expect(result.collection.features).toHaveLength(0);
    }
  }
});

test("unwraps longitudes across the antimeridian for multipolygon containment, multi-way stitching, and standalone buildings", () => {
  const seamElements: OsmElementFixture[] = [
    // Relation 1: single closed outer across 180 deg with one west-side courtyard and one seam-straddling courtyard.
    { type: "node", id: 1, lon: 179.999, lat: 0.0 },
    { type: "node", id: 2, lon: -179.999, lat: 0.0 },
    { type: "node", id: 3, lon: -179.999, lat: 0.001 },
    { type: "node", id: 4, lon: 179.999, lat: 0.001 },
    { type: "node", id: 5, lon: 179.9992, lat: 0.0002 },
    { type: "node", id: 6, lon: 179.9996, lat: 0.0002 },
    { type: "node", id: 7, lon: 179.9996, lat: 0.0008 },
    { type: "node", id: 8, lon: 179.9992, lat: 0.0008 },
    { type: "node", id: 9, lon: 179.9998, lat: 0.0002 },
    { type: "node", id: 10, lon: -179.9998, lat: 0.0002 },
    { type: "node", id: 11, lon: -179.9998, lat: 0.0008 },
    { type: "node", id: 12, lon: 179.9998, lat: 0.0008 },
    { type: "way", id: 101, nodes: [1, 2, 3, 4, 1] },
    { type: "way", id: 102, nodes: [5, 6, 7, 8, 5] },
    { type: "way", id: 103, nodes: [9, 10, 11, 12, 9] },
    {
      type: "relation",
      id: 501,
      tags: { type: "multipolygon", building: "yes", height: "10" },
      members: [
        { type: "way", ref: 101, role: "outer" },
        { type: "way", ref: 102, role: "inner" },
        { type: "way", ref: 103, role: "inner" },
      ],
    },
    // Relation 2: open multi-way outer ring stitched across the antimeridian with blank-role inner ring.
    { type: "node", id: 21, lon: 179.999, lat: 0.01 },
    { type: "node", id: 22, lon: -179.999, lat: 0.01 },
    { type: "node", id: 23, lon: -179.999, lat: 0.011 },
    { type: "node", id: 24, lon: 179.999, lat: 0.011 },
    { type: "node", id: 25, lon: 179.9994, lat: 0.0102 },
    { type: "node", id: 26, lon: -179.9994, lat: 0.0102 },
    { type: "node", id: 27, lon: -179.9994, lat: 0.0108 },
    { type: "node", id: 28, lon: 179.9994, lat: 0.0108 },
    { type: "way", id: 104, nodes: [21, 22, 23] },
    { type: "way", id: 105, nodes: [23, 24, 21] },
    { type: "way", id: 106, nodes: [25, 26, 27, 28, 25] },
    {
      type: "relation",
      id: 502,
      tags: { type: "multipolygon", building: "yes", height: "12" },
      members: [
        { type: "way", ref: 104, role: "" },
        { type: "way", ref: 105, role: "" },
        { type: "way", ref: 106, role: "" },
      ],
    },
    // Relation 3: every source ring is drawn clockwise, so each one has to be re-wound.
    { type: "node", id: 41, lon: 179.999, lat: 0.03 },
    { type: "node", id: 42, lon: 179.999, lat: 0.031 },
    { type: "node", id: 43, lon: -179.999, lat: 0.031 },
    { type: "node", id: 44, lon: -179.999, lat: 0.03 },
    { type: "node", id: 45, lon: 179.9998, lat: 0.0302 },
    { type: "node", id: 46, lon: -179.9998, lat: 0.0302 },
    { type: "node", id: 47, lon: -179.9998, lat: 0.0308 },
    { type: "node", id: 48, lon: 179.9998, lat: 0.0308 },
    { type: "way", id: 108, nodes: [41, 42, 43, 44, 41] },
    { type: "way", id: 109, nodes: [45, 46, 47, 48, 45] },
    {
      type: "relation",
      id: 503,
      tags: { type: "multipolygon", building: "yes", height: "9" },
      members: [
        { type: "way", ref: 108, role: "outer" },
        { type: "way", ref: 109, role: "inner" },
      ],
    },
    // Standalone clockwise building way crossing 180 deg.
    { type: "node", id: 31, lon: 179.999, lat: 0.02 },
    { type: "node", id: 32, lon: -179.999, lat: 0.02 },
    { type: "node", id: 33, lon: -179.999, lat: 0.021 },
    { type: "node", id: 34, lon: 179.999, lat: 0.021 },
    { type: "way", id: 107, nodes: [31, 34, 33, 32, 31], tags: { building: "yes", height: "8" } },
  ];
  const result = osmOverpassToGeoJsonWithDiagnostics({ version: 0.6, elements: seamElements });

  expect(result.diagnostics).toEqual([]);
  const rel1 = result.collection.features.find((f) => f.id === "relation/501");
  const rel2 = result.collection.features.find((f) => f.id === "relation/502");
  const way1 = result.collection.features.find((f) => f.id === "way/107");
  expect(rel1?.geometry?.type).toBe("Polygon");
  expect(rel1?.geometry?.coordinates).toHaveLength(3);
  expect(rel2?.geometry?.type).toBe("Polygon");
  expect(rel2?.geometry?.coordinates).toHaveLength(2);
  expect(way1?.geometry?.type).toBe("Polygon");

  // Assert GeoJSON winding before conversion to ENU, against the same shapes away from the seam.
  const awayFromSeam = (lon: number) => (lon > 0 ? lon - 180 : lon + 180);
  const reference = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: seamElements.map((element) =>
      element.type === "node" ? { ...element, lon: awayFromSeam(element.lon) } : element,
    ),
  });
  expect(reference.diagnostics).toEqual([]);
  const polygonRings = (collection: typeof result.collection, id: string): [number, number][][] => {
    const geometry = collection.features.find((f) => f.id === id)?.geometry;
    if (geometry?.type !== "Polygon") throw new Error(`expected a Polygon for ${id}`);
    return geometry.coordinates.map((ring) =>
      ring.map((position): [number, number] => [position[0]!, position[1]!]),
    );
  };
  const byStartVertex = (rings: [number, number][][]) =>
    [...rings].sort((a, b) => a[0]![0] - b[0]![0] || a[0]![1] - b[0]![1]);
  for (const [id, holeCount] of [
    ["relation/501", 2],
    ["relation/502", 1],
    ["relation/503", 1],
    ["way/107", 0],
  ] as const) {
    const wrappedRings = polygonRings(result.collection, id);
    for (const ring of wrappedRings) {
      for (const [lon] of ring) {
        expect(Math.abs(lon)).toBeGreaterThan(179.99);
        expect(Math.abs(lon)).toBeLessThan(180);
      }
    }
    const [outer, ...holes] = wrappedRings.map((ring) =>
      ring.map(([lon, lat]): [number, number] => [awayFromSeam(lon), lat]),
    );
    const [referenceOuter, ...referenceHoles] = polygonRings(reference.collection, id);
    expect(holes).toHaveLength(holeCount);
    expect(signedRingArea(referenceOuter!)).toBeGreaterThan(0);
    expect(signedRingArea(outer!)).toBeGreaterThan(0);
    expect(outer).toEqual(referenceOuter);
    for (const hole of holes) {
      expect(signedRingArea(hole)).toBeLessThan(0);
    }
    for (const hole of referenceHoles) {
      expect(signedRingArea(hole)).toBeLessThan(0);
    }
    expect(byStartVertex(holes)).toEqual(byStartVertex(referenceHoles));
  }
  const options = {
    origin: { latitude: 0, longitude: 179.9995 },
    datasetRevision: "antimeridian-test",
    source: { kind: "osm", namespace: "t", revision: "1", licence: "ODbL-1.0" },
  } satisfies Parameters<typeof normalizeGeoJsonSource>[1];
  const normalized = normalizeGeoJsonSource(result.collection, options);
  const shifted = normalizeGeoJsonSource(reference.collection, {
    ...options,
    origin: { ...options.origin, longitude: awayFromSeam(options.origin.longitude) },
  });
  expect(normalized.buildings.map(({ localId }) => localId)).toEqual(
    shifted.buildings.map(({ localId }) => localId),
  );
  const projectedRing = (ring: readonly (readonly [number, number])[]) => {
    const points = ring
      .slice(0, -1)
      .map(([x, z]) => [Math.round(x * 100000), Math.round(z * 100000)] as const);
    const first = points.reduce((best, point, index) => {
      const [x, z] = points[best]!;
      return point[0] < x || (point[0] === x && point[1] < z) ? index : best;
    }, 0);
    return [...points.slice(first), ...points.slice(0, first)];
  };
  for (const building of normalized.buildings) {
    const control = shifted.buildings.find(({ localId }) => localId === building.localId);
    if (building.geometry.type !== "Polygon" || control?.geometry.type !== "Polygon") {
      throw new Error("Both copies of the seam fixture must contain the same polygon buildings");
    }
    const [outer, ...holes] = building.geometry.coordinates.map(projectedRing);
    const [controlOuter, ...controlHoles] = control.geometry.coordinates.map(projectedRing);
    expect(outer).toEqual(controlOuter);
    expect(holes.map((ring) => JSON.stringify(ring)).sort()).toEqual(
      controlHoles.map((ring) => JSON.stringify(ring)).sort(),
    );
  }
  expect(normalized.buildings).toHaveLength(4);
  for (const building of normalized.buildings) {
    expect(validateSurfaceGeometry(building.geometry)).toEqual([]);
  }

  const standalone = normalized.buildings.find((b) => b.localId.startsWith("building-t-way-107-"));
  if (standalone?.geometry.type !== "Polygon") throw new Error("expected standalone ENU polygon");
  // Original node 34 is north of node 31; ENU ordering must still follow that OSM way.
  const [start, second] = standalone.geometry.coordinates[0]!;
  expect(second![1]).toBeLessThan(start![1] - 100);

  // Truly uncontained hole outside the antimeridian outer ring must still be rejected.
  const badHoleResult = osmOverpassToGeoJsonWithDiagnostics({
    version: 0.6,
    elements: [
      { type: "node", id: 1, lon: 179.999, lat: 0.0 },
      { type: "node", id: 2, lon: -179.999, lat: 0.0 },
      { type: "node", id: 3, lon: -179.999, lat: 0.001 },
      { type: "node", id: 4, lon: 179.999, lat: 0.001 },
      { type: "node", id: 5, lon: 179.998, lat: 0.0002 },
      { type: "node", id: 6, lon: 179.9985, lat: 0.0002 },
      { type: "node", id: 7, lon: 179.9985, lat: 0.0008 },
      { type: "node", id: 8, lon: 179.998, lat: 0.0008 },
      { type: "way", id: 201, nodes: [1, 2, 3, 4, 1] },
      { type: "way", id: 202, nodes: [5, 6, 7, 8, 5] },
      {
        type: "relation",
        id: 601,
        tags: { type: "multipolygon", building: "yes" },
        members: [
          { type: "way", ref: 201, role: "outer" },
          { type: "way", ref: 202, role: "inner" },
        ],
      },
    ],
  });
  expect(badHoleResult.diagnostics.some((d) => d.code === "UNCONTAINED_HOLE")).toBe(true);
});

for (const direction of [-1, 0, 1]) {
  test(
    "map fetch preserves complete building ways across ordered longitude bounds, direction " +
      direction,
    async () => {
      const delta = 1 / 10000;
      const origin = { latitude: 0, longitude: direction * (180 - delta) };
      const node = (id: number, x: number, y: number) => ({
        type: "node",
        id,
        version: 1,
        lat: y * delta,
        lon: ((origin.longitude + x * delta + 540) % 360) - 180,
      });
      const way = (id: number, nodes: number[]) => ({
        type: "way",
        id,
        nodes,
        version: 1,
        tags: { building: "yes" },
      });
      const boxes: number[][] = [];
      const fetchFn = (async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        expect(url.pathname).toBe("/api/0.6/map.json");
        const bounds = url.searchParams.get("bbox")!.split(",").map(Number);
        expect(bounds).toHaveLength(4);
        const [west = NaN, south = NaN, east = NaN, north = NaN] = bounds;
        expect(west < east && south < north).toBe(true);
        boxes.push(bounds);
        const extraNodeId = 3 + boxes.length;
        return Response.json({
          elements: [
            node(1, 0, 0),
            node(2, 2, 0),
            node(3, 0, 2),
            way(1, [1, 2, 3, 1]),
            node(extraNodeId, boxes.length, 3),
            way(1 + boxes.length, [1, extraNodeId, 3, 1]),
          ],
        });
      }) as typeof fetch;
      const { snapshot } = await fetchOsmBuildingsSnapshot({ origin, fetchFn });
      const crossing = direction !== 0;
      expect(boxes).toHaveLength(crossing ? 2 : 1);
      if (crossing) {
        expect(boxes.some(([west]) => west === -180)).toBe(true);
        expect(boxes.some(([, , east]) => east === 180)).toBe(true);
        expect(new Set(boxes.map((bounds) => bounds[1])).size).toBe(1);
        expect(new Set(boxes.map((bounds) => bounds[3])).size).toBe(1);
      }
      expect(
        snapshot.elements
          .filter((element) => element.type === "node")
          .map((element) => element.id)
          .sort(),
      ).toEqual(crossing ? [1, 2, 3, 4, 5] : [1, 2, 3, 4]);
      expect(
        snapshot.elements
          .filter((element) => element.type === "way")
          .map((element) => element.id)
          .sort(),
      ).toEqual(crossing ? [1, 2, 3] : [1, 2]);
    },
  );
}

test("fetchOsmBuildingsSnapshot rejects partial responses with an error remark", async () => {
  const remark = "runtime error: Query timed out";
  const map = {
    elements: [
      {
        type: "relation",
        id: 5,
        tags: { type: "multipolygon", building: "yes" },
        members: [{ type: "way", ref: 3, role: "outer" }],
      },
    ],
  };
  for (const { responses, expected } of [
    { responses: [{ elements: [], remark }], expected: "OSM_API_RESPONSE_INVALID" },
    { responses: [{ ...map, remark }], expected: "OSM_API_RESPONSE_INVALID" },
    { responses: [{ elements: [], remark: {} }], expected: "OSM_API_RESPONSE_INVALID" },
    { responses: [map, { elements: [], remark }], expected: "OSM_RELATION_FULL_INVALID_5" },
  ]) {
    let calls = 0;
    const fetchFn = (async () => Response.json(responses[calls++])) as unknown as typeof fetch;
    await expect(fetchOsmBuildingsSnapshot({ fetchFn })).rejects.toThrow(new Error(expected));
    expect(calls).toBe(responses.length);
  }
});

test("map fetch rejects conflicting copies of a shared OSM element", async () => {
  let calls = 0;
  const fetchFn = (async () =>
    Response.json({
      elements: [{ type: "node", id: 1, version: ++calls, lat: 0, lon: 0 }],
    })) as typeof fetch;
  await expect(
    fetchOsmBuildingsSnapshot({ origin: { latitude: 0, longitude: 180 }, fetchFn }),
  ).rejects.toThrow("Inconsistent OSM element across map responses");
  expect(calls).toBe(2);
});

test("map fetch rejects windows spanning either pole before requesting a partial snapshot", async () => {
  let requests = 0;
  const fetchFn = (async () => {
    requests++;
    return Response.json({ elements: [] });
  }) as typeof fetch;
  for (const hemisphere of [-1, 1]) {
    for (const offset of [0, 1 / 1000]) {
      const origin = { latitude: hemisphere * (90 - offset), longitude: 0 };
      await expect(fetchOsmBuildingsSnapshot({ origin, fetchFn })).rejects.toThrow(
        "Unsupported polar OSM extent",
      );
    }
  }
  expect(requests).toBe(0);
});

test("map requests enclose the entire local square on either side of the antimeridian", async () => {
  for (const hemisphere of [-1, 1]) {
    for (const meridian of [-1, 0, 1]) {
      const origin = {
        latitude: hemisphere * (90 - 4 / 1000),
        longitude: meridian * (180 - 1 / 1000),
      };
      const bounds: number[][] = [];
      const fetchFn = (async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        bounds.push(url.searchParams.get("bbox")!.split(",").map(Number));
        return Response.json({ elements: [] });
      }) as typeof fetch;
      await fetchOsmBuildingsSnapshot({ origin, fetchFn });
      expect(bounds).toHaveLength(meridian === 0 ? 1 : 2);
      for (const east of [-350, -285, 0, 285, 350]) {
        for (const north of [-350, -180, 0, 180, 350]) {
          const point = enuToGeodetic({ east, north, up: 0 }, origin);
          expect(
            bounds.some(
              ([left, bottom, right, top]) =>
                left! <= point.longitude &&
                point.longitude <= right! &&
                bottom! <= point.latitude &&
                point.latitude <= top!,
            ),
          ).toBe(true);
        }
      }
    }
  }
});
