import * as THREE from "three";
import { buildWorldMeshes } from "../../src/engine/world/buildWorldMeshes";
import { SYNTHETIC_NEIGHBORHOOD } from "../../src/world/fixtures/syntheticNeighborhood";
import type { PlannedMassingItem } from "../../src/world/enrichment/planMassing";
import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeHomeSource, encodeHomeSource } from "./home-source-offsets";
import { parsePackageGeoreference } from "../../src/world/packageGeoreference";
import { buildWorldPackage } from "./build";
import { fetchOsmBuildingsSnapshot } from "./fetch-home-300m-inputs";
import { normalizeGeoJsonSource, type GeoJsonFeature } from "./normalize";
import { osmOverpassToGeoJson } from "./osm";
import {
  applyPartyWallTrim,
  assertKeepBothRulesRenderSeparately,
  assertNoFinalRenderedOverlaps,
  buildRoadStrips,
  buildVehicleLaneSamples,
  checkVehicleLaneIntrusion,
  DEFAULT_PUBLISHED_FILE_MODE,
  generateValidatedCandidateRules,
  hashEnrichmentMassingInputs,
  HOST_FLOAT_NOISE_TOLERANCE_METRES,
  measureRoadIntrusion,
  packagesMatchWithinFloatNoise,
  PRIVATE_FILE_MODE,
  rebuildHome300m,
  recoverWriteJournal,
  renderedVolumesOverlap,
  sweepTargetTempFiles,
  syncDirectory,
  tryRecoverRoadClippedBuilding,
  withRebuildLock,
  writeExclusiveTempFile,
  writeFilesAtomically,
  type StaleConflationRule,
} from "./rebuild-home-300m";
import { conflateWorlds, type ConflationRule } from "./conflate";
import {
  LIFE_DIMENSIONS,
  orientedBoxOverlapsPolygon,
  type LifeKind,
} from "../../src/engine/life/dimensions";
import { buildLifeGraph } from "../../src/engine/life/graph";
import { buildRoutingNetwork, samplePieceChain } from "../../src/engine/life/routing";
import { createWorldSafePose } from "../../src/engine/life/simulation";
import { enuToGeodetic } from "../../src/geo/enu";
import {
  createPitchedRoofPrism,
  isSimpleRing,
  renderedBuildingElementTopElevation,
  surfaceArea,
  surfaceCentroid,
  surfaceIntersectionArea,
  surfaceIntersects,
} from "../../src/world/geometry";
import { parseWorldPackage } from "../../src/world/package";
import { planMassing } from "../../src/world/enrichment/planMassing";
import type { EnrichmentLayer } from "../../src/world/enrichment/schema";
import type {
  Building,
  PolygonGeometry,
  Position2,
  Provenance,
  RoadSegment,
  WorldData,
  WorldOverrideDocument,
  WorldPackage,
} from "../../src/world/schema";
import { validateWorld } from "../../src/world/validate";

type RebuildSummary = ReturnType<typeof rebuildHome300m>;
type CandidatesSummary = Extract<RebuildSummary, { mode: "write-candidates" }>;
type PackageSummary = Exclude<RebuildSummary, CandidatesSummary>;

function candidatesSummary(summary: RebuildSummary): CandidatesSummary {
  if (!("mode" in summary) || summary.mode !== "write-candidates") {
    throw new Error("expected a write-candidates rebuild summary");
  }
  return summary;
}

function packageSummary(summary: RebuildSummary): PackageSummary {
  if ("mode" in summary && summary.mode === "write-candidates") {
    throw new Error("expected a package rebuild summary");
  }
  return summary;
}

function sourceFixtureOrigin(file: string) {
  const companion = path.resolve(
    path.dirname(file),
    "../../../src/world/data/homeNeighborhood.georef.json",
  );
  const georef = parsePackageGeoreference(readFileSync(companion, "utf8"));
  if (!georef) throw new Error("invalid fixture companion");
  return georef.origin;
}

function readSourceFixture(file: string) {
  return decodeHomeSource(readFileSync(file, "utf8"), sourceFixtureOrigin(file));
}

function writeSourceFixture(file: string, text: string) {
  writeFileSync(file, encodeHomeSource(text, sourceFixtureOrigin(file)));
}

function syncEnrichmentBasePin(rootDir: string, packageSha256: string) {
  const enrichmentPath = path.join(rootDir, "src/world/data/homeNeighborhood.enrichment.json");
  const doc = JSON.parse(readFileSync(enrichmentPath, "utf8")) as Record<string, unknown>;
  doc["basePackageSha256"] = packageSha256;
  writeFileSync(enrichmentPath, `${JSON.stringify(doc, null, 2)}\n`);
}

const source = {
  type: "FeatureCollection" as const,
  features: [
    {
      type: "Feature" as const,
      id: "road",
      properties: { highway: "residential", width: "5" },
      geometry: {
        type: "LineString" as const,
        coordinates: [
          [0.6, 0.4],
          [0.6001, 0.4001],
        ],
      },
    },
  ],
};

test("builds a private package and a coordinate-free public-safe summary from synthetic input", () => {
  const result = buildWorldPackage(source, {
    schemaVersion: "1.0",
    datasetRevision: "synthetic-build-v1",
    origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
    input: { kind: "file", path: "synthetic.geojson", format: "geojson" },
    source: { kind: "synthetic", revision: "fixture-v1", licence: "CC0-1.0" },
    output: { packagePath: "out/package.json", reportPath: "out/report.json" },
  });

  expect(result.package.world.roads).toHaveLength(1);
  expect(result.report).toMatchObject({ valid: true, featureCounts: { roads: 1, buildings: 0 } });
  expect(JSON.stringify(result.report)).not.toContain("0.6001");
  expect(JSON.stringify(result.report)).not.toContain("0.4");
});

test("copies explicit center confirmation provenance into the package only when configured", () => {
  const confirmation = {
    status: "confirmed" as const,
    provenance: { source: "owner" as const, method: "explicit-user-confirmation" as const },
  };
  const result = buildWorldPackage(source, {
    schemaVersion: "1.0",
    datasetRevision: "confirmed-point-build-v1",
    origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
    input: { kind: "file", path: "synthetic.geojson", format: "geojson" },
    source: { kind: "survey", revision: "fixture-v1", licence: "CC0-1.0" },
    centerConfirmation: confirmation,
    output: { packagePath: "out/package.json", reportPath: "out/report.json" },
  });
  expect(result.package.centerConfirmation).toEqual(confirmation);
});

test("buildWorldPackage applies overrides and attaches confirmed empty lots", () => {
  const buildingSource = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: "building-1",
        properties: { building: "yes", height: 6, roof: "flat" },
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
      },
    ],
  };

  const buildingId = "building-building-1";
  const overrides = {
    schemaVersion: "1.0" as const,
    overrides: [
      {
        localId: "ov-1",
        revision: 1,
        reason: "Surveyed ground truth: 4 floors, terrace tum roof",
        patch: {
          operation: "patch_building" as const,
          featureId: buildingId,
          patch: {
            wallHeight: 14,
            levels: 4,
            roofType: "terrace_tum" as const,
          },
        },
      },
    ],
  };

  const emptyLot = {
    localId: "lot-center-empty",
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [10, 10],
          [15, 10],
          [15, 20],
          [10, 20],
          [10, 10],
        ] as [number, number][],
      ],
    },
    confirmed: true,
    status: "empty" as const,
    provenance: { source: "survey" as const, quality: "verified" as const },
  };

  const result = buildWorldPackage(
    buildingSource,
    {
      schemaVersion: "1.0",
      datasetRevision: "override-build-v1",
      origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
      input: { kind: "file", path: "building.geojson", format: "geojson" },
      source: { kind: "synthetic", revision: "fixture-v1", licence: "CC0-1.0" },
      output: { packagePath: "out/package.json", reportPath: "out/report.json" },
    },
    {
      overrides,
      confirmedEmptyLots: [emptyLot],
    },
  );

  const baseBuilding = result.package.world.buildings[0];
  expect(baseBuilding?.wallHeight).toBe(6);
  expect(baseBuilding?.attributes?.["wallHeight"]?.quality).toBe("synthetic");
  const opened = parseWorldPackage(JSON.stringify(result.package));
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.errorCode);
  const effectiveBuilding = opened.world.buildings[0];
  expect(effectiveBuilding?.wallHeight).toBe(14);
  expect(effectiveBuilding?.levels).toBe(4);
  expect(effectiveBuilding?.roofType).toBe("terrace_tum");

  const rebuilt = buildWorldPackage(
    buildingSource,
    {
      schemaVersion: "1.0",
      datasetRevision: "override-build-v1",
      origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
      input: { kind: "file", path: "building.geojson", format: "geojson" },
      source: { kind: "synthetic", revision: "fixture-v1", licence: "CC0-1.0" },
      output: { packagePath: "out/package.json", reportPath: "out/report.json" },
    },
    { overrides: opened.package.overrides },
  );
  const rebuiltOpened = parseWorldPackage(JSON.stringify(rebuilt.package));
  expect(rebuiltOpened.ok).toBe(true);
  if (!rebuiltOpened.ok) throw new Error(rebuiltOpened.errorCode);
  expect(rebuiltOpened.world.buildings[0]?.wallHeight).toBe(14);
  expect(rebuiltOpened.world.buildings[0]?.levels).toBe(4);
  expect(rebuiltOpened.world.buildings[0]?.roofType).toBe("terrace_tum");

  expect(result.package.world.lots).toHaveLength(1);
  expect(result.package.world.lots[0]?.status).toBe("empty");
  expect(result.package.world.lots[0]?.confirmed).toBe(true);
});

test("buildWorldPackage throws PIPELINE_OVERRIDE_FAILED when override target is unknown", () => {
  const buildingSource = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: "building-real",
        properties: { building: "yes", height: 6, roof: "flat" },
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
      },
    ],
  };

  const badOverrides = {
    schemaVersion: "1.0" as const,
    overrides: [
      {
        localId: "ov-bad",
        revision: 1,
        reason: "Target does not exist",
        patch: {
          operation: "patch_building" as const,
          featureId: "building-nonexistent-id",
          patch: { wallHeight: 20 },
        },
      },
    ],
  };

  expect(() =>
    buildWorldPackage(
      buildingSource,
      {
        schemaVersion: "1.0",
        datasetRevision: "bad-override-test",
        origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
        input: { kind: "file", path: "building.geojson", format: "geojson" },
        source: { kind: "synthetic", revision: "fixture-v1", licence: "CC0-1.0" },
        output: { packagePath: "out/package.json", reportPath: "out/report.json" },
      },
      { overrides: badOverrides },
    ),
  ).toThrow("PIPELINE_OVERRIDE_FAILED");
});

test("fails closed when a legacy sampled ID maps to multiple full-geometry features", () => {
  const collisionSource = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: { building: "yes" },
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
      },
      {
        type: "Feature" as const,
        properties: { building: "yes" },
        geometry: {
          type: "Polygon" as const,
          coordinates: [
            [
              [0.6, 0.4],
              [0.6002, 0.4],
              [0.6001, 0.4001],
              [0.5999, 0.4001],
              [0.6, 0.4],
            ],
          ],
        },
      },
    ],
  };
  const overrides = {
    schemaVersion: "1.0" as const,
    overrides: [
      {
        localId: "ov-ambiguous-legacy-id",
        revision: 1,
        reason: "Synthetic legacy reference must not guess which feature was intended",
        provenance: { source: "manual_override" as const, quality: "inferred" as const },
        patch: {
          operation: "patch_building" as const,
          featureId: "building-1gu9p13",
          patch: { wallHeight: 9 },
        },
      },
    ],
  };
  expect(() =>
    buildWorldPackage(
      collisionSource,
      {
        schemaVersion: "1.0",
        datasetRevision: "ambiguous-legacy-test",
        origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
        input: { kind: "file", path: "collision.geojson", format: "geojson" },
        source: { kind: "osm", revision: "rev-1", licence: "ODbL-1.0" },
        output: { packagePath: "out/package.json", reportPath: "out/report.json" },
      },
      { overrides },
    ),
  ).toThrow("PIPELINE_ID_MIGRATION_AMBIGUOUS");
});

test("rebuilds a current primary ID beside a secondary legacy alias but rejects an unmarked ambiguous legacy ID", () => {
  const primarySource = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: 123,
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
      },
    ],
  };
  const secondarySource = {
    type: "FeatureCollection" as const,
    features: [
      {
        ...primarySource.features[0]!,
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
      },
    ],
  };
  const primaryConfig = {
    schemaVersion: "1.0" as const,
    datasetRevision: "current-id-migration-v1",
    origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
    input: { kind: "file" as const, path: "primary.geojson", format: "geojson" as const },
    source: { kind: "osm" as const, namespace: "primary", revision: "p1", licence: "ODbL-1.0" },
    output: { packagePath: "out/package.json", reportPath: "out/report.json" },
  };
  const secondaryConfig = {
    ...primaryConfig,
    datasetRevision: "current-id-migration-secondary-v1",
    input: { kind: "file" as const, path: "secondary.geojson", format: "geojson" as const },
    source: {
      kind: "overture" as const,
      namespace: "secondary-a",
      revision: "s1",
      licence: "CC-BY-4.0",
    },
  };
  const secondarySources = [{ source: secondarySource, config: secondaryConfig }];
  const currentOverrides: WorldOverrideDocument = {
    schemaVersion: "1.0" as const,
    overrides: [
      {
        localId: "ov-current-primary-123",
        revision: 1,
        reason: "Synthetic edit to the current primary feature",
        identityScheme: "stable-local-id-v2" as const,
        provenance: { source: "manual_override" as const, quality: "inferred" as const },
        patch: {
          operation: "patch_building" as const,
          featureId: "building-123",
          patch: { wallHeight: 9 },
        },
      },
    ],
  };

  const rebuilt = buildWorldPackage(primarySource, primaryConfig, {
    secondarySources,
    overrides: currentOverrides,
  });
  expect(rebuilt.package.world.buildings.map((building) => building.localId).sort()).toEqual([
    "building-123",
    "building-secondary-a-123",
  ]);
  expect(rebuilt.package.overrides?.overrides[0]?.patch).toMatchObject({
    operation: "patch_building",
    featureId: "building-123",
  });
  expect(rebuilt.package.overrides?.overrides[0]?.identityScheme).toBe("stable-local-id-v2");
  const opened = parseWorldPackage(JSON.stringify(rebuilt.package));
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.errorCode);
  expect(
    opened.world.buildings.find((building) => building.localId === "building-123")?.wallHeight,
  ).toBe(9);
  expect(
    opened.world.buildings.find((building) => building.localId === "building-secondary-a-123")
      ?.wallHeight,
  ).toBe(6);

  const legacyOverrides = structuredClone(currentOverrides);
  delete legacyOverrides.overrides[0]!.identityScheme;
  expect(() =>
    buildWorldPackage(primarySource, primaryConfig, {
      secondarySources,
      overrides: legacyOverrides,
    }),
  ).toThrow("PIPELINE_ID_MIGRATION_AMBIGUOUS");
});

test("preserves a current road override when a no-ID route is reversed", () => {
  const coordinates = [
    [0.6, 0.4],
    [0.6001, 0.4],
    [0.6001, 0.4001],
  ];
  const routeSource = (line: number[][]) => ({
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: { highway: "residential" },
        geometry: { type: "LineString" as const, coordinates: line },
      },
    ],
  });
  const config = {
    schemaVersion: "1.0" as const,
    datasetRevision: "route-reversal-persistence-v1",
    origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
    input: { kind: "file" as const, path: "route.geojson", format: "geojson" as const },
    source: {
      kind: "osm" as const,
      namespace: "primary",
      revision: "route-v1",
      licence: "ODbL-1.0",
    },
    output: { packagePath: "out/package.json", reportPath: "out/report.json" },
  };
  const original = buildWorldPackage(routeSource(coordinates), config);
  const roadId = original.package.world.roads[0]!.localId;
  const overrides: WorldOverrideDocument = {
    schemaVersion: "1.0",
    overrides: [
      {
        localId: "override-no-id-route-width",
        revision: 1,
        identityScheme: "stable-local-id-v2",
        reason: "Synthetic road-width override for reversal persistence",
        patch: {
          operation: "patch_road",
          featureId: roadId,
          patch: { carriagewayWidth: 8 },
        },
      },
    ],
  };

  const rebuilt = buildWorldPackage(routeSource([...coordinates].reverse()), config, { overrides });
  expect(rebuilt.report.valid).toBe(true);
  expect(rebuilt.package.world.roads).toHaveLength(1);
  expect(rebuilt.package.world.roads[0]?.localId).toBe(roadId);
  expect(rebuilt.package.world.roads[0]?.carriagewayWidth).toBe(6);
  expect(rebuilt.package.overrides?.overrides[0]?.patch).toMatchObject({
    operation: "patch_road",
    featureId: roadId,
    patch: { carriagewayWidth: 8 },
  });
  const opened = parseWorldPackage(JSON.stringify(rebuilt.package));
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.errorCode);
  expect(opened.world.roads[0]?.carriagewayWidth).toBe(8);
});

test("rebuilds a rendered-part override from the original source and reloads the effective package", () => {
  const source = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: "qa-parent",
        properties: { building: "yes", height: 12, roof: "flat" },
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
      },
      {
        type: "Feature" as const,
        id: "qa-part-left",
        properties: {
          "building:part": "yes",
          "building:parent": "qa-parent",
          height: 4,
          roof: "flat",
        },
        geometry: {
          type: "Polygon" as const,
          coordinates: [
            [
              [0.6, 0.4],
              [0.60002, 0.4],
              [0.60002, 0.4001],
              [0.6, 0.4001],
              [0.6, 0.4],
            ],
          ],
        },
      },
      {
        type: "Feature" as const,
        id: "qa-part-right",
        properties: {
          "building:part": "yes",
          "building:parent": "qa-parent",
          height: 4,
          roof: "flat",
        },
        geometry: {
          type: "Polygon" as const,
          coordinates: [
            [
              [0.60002, 0.4],
              [0.6001, 0.4],
              [0.6001, 0.4001],
              [0.60002, 0.4001],
              [0.60002, 0.4],
            ],
          ],
        },
      },
    ],
  };
  const config = {
    schemaVersion: "1.0" as const,
    datasetRevision: "synthetic-part-rebuild-v1",
    origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
    input: { kind: "file" as const, path: "synthetic-parts.geojson", format: "geojson" as const },
    source: {
      kind: "synthetic" as const,
      namespace: "synthetic-parts",
      revision: "fixture-v1",
      licence: "CC0-1.0",
    },
    output: { packagePath: "out/package.json", reportPath: "out/report.json" },
  };
  const base = buildWorldPackage(source, config);
  const baseBuilding = base.package.world.buildings[0]!;
  const targetPart = baseBuilding.parts?.[0];
  expect(baseBuilding.parts).toHaveLength(2);
  expect(targetPart).toBeDefined();

  // This serialized document has the same shape produced by the local editor's JSON export.
  const exportedDocument = JSON.parse(
    JSON.stringify({
      schemaVersion: "1.0",
      overrides: [
        {
          localId: "override-qa-part-left",
          revision: 1,
          identityScheme: "stable-local-id-v2",
          reason: "Synthetic part edit from local editor",
          provenance: { source: "manual_override", quality: "inferred" },
          patch: {
            operation: "patch_building_part",
            buildingId: baseBuilding.localId,
            partId: targetPart!.localId,
            patch: { wallHeight: 8, levels: 3, roofType: "gabled" },
          },
        },
      ],
    }),
  );
  const rebuilt = buildWorldPackage(source, config, { overrides: exportedDocument });
  expect(rebuilt.report.valid).toBe(true);
  expect(rebuilt.package.world.buildings[0]?.parts?.[0]?.wallHeight).toBe(4);
  expect(rebuilt.package.overrides).toEqual(exportedDocument);

  const reloaded = parseWorldPackage(JSON.stringify(rebuilt.package));
  expect(reloaded.ok).toBe(true);
  if (!reloaded.ok) throw new Error(reloaded.errorCode);
  const effectivePart = reloaded.world.buildings[0]?.parts?.[0];
  expect(effectivePart?.localId).toBe(targetPart!.localId);
  expect(effectivePart?.wallHeight).toBe(8);
  expect(effectivePart?.levels).toBe(3);
  expect(effectivePart?.roofType).toBe("gabled");
  expect(effectivePart?.attributes?.["wallHeight"]).toMatchObject({
    source: "manual_override",
    quality: "inferred",
  });
});

test("fails closed on unresolved same-source building overlap when failOnUnresolvedConflation is enabled", () => {
  const dupSource = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: "dup-1",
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
      },
      {
        type: "Feature" as const,
        id: "dup-2",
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
      },
    ],
  };
  const cfg = {
    schemaVersion: "1.0" as const,
    datasetRevision: "single-source-conflate-gate",
    origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
    input: { kind: "file" as const, path: "dups.geojson", format: "geojson" as const },
    source: {
      kind: "osm" as const,
      namespace: "osm-single",
      revision: "r1",
      licence: "ODbL-1.0",
    },
    output: { packagePath: "out/package.json", reportPath: "out/report.json" },
  };
  expect(() => buildWorldPackage(dupSource, cfg, { failOnUnresolvedConflation: true })).toThrow(
    "PIPELINE_CONFLATION_UNRESOLVED",
  );

  const autoReportOnly = buildWorldPackage(dupSource, cfg, {
    autoResolveReciprocalConflation: true,
  });
  expect(autoReportOnly.report.conflation).toBeDefined();
  expect(autoReportOnly.report.conflation?.unresolved).toHaveLength(1);
  expect(autoReportOnly.report.conflation?.passesQualityGate).toBe(false);

  const resolved = buildWorldPackage(dupSource, cfg, {
    failOnUnresolvedConflation: true,
    conflationRules: [
      {
        primaryBuildingId: "building-osm-single-dup-1",
        duplicateBuildingId: "building-osm-single-dup-2",
        reason: "reviewed same-source duplicate",
      },
    ],
  });
  expect(resolved.package.world.buildings.map((b) => b.localId)).toEqual([
    "building-osm-single-dup-1",
  ]);
  expect(resolved.report.conflation?.passesQualityGate).toBe(true);

  // Two distinct extracts sharing the same provider ("osm") must behave identically to one extract: no auto-suppression
  const extractA = {
    type: "FeatureCollection" as const,
    features: [structuredClone(dupSource.features[0]!)],
  };
  const extractB = {
    type: "FeatureCollection" as const,
    features: [structuredClone(dupSource.features[1]!)],
  };
  const cfgA = {
    ...cfg,
    source: {
      kind: "osm" as const,
      namespace: "osm-a",
      revision: "r1",
      licence: "ODbL-1.0",
    },
  };
  const cfgB = {
    ...cfg,
    source: {
      kind: "osm" as const,
      namespace: "osm-b",
      revision: "r2",
      licence: "ODbL-1.0",
    },
  };
  const splitReportOnly = buildWorldPackage(extractA, cfgA, {
    secondarySources: [{ source: extractB, config: cfgB }],
    autoResolveReciprocalConflation: true,
  });
  expect(splitReportOnly.package.world.buildings.map((b) => b.localId)).toEqual([
    "building-osm-a-dup-1",
    "building-osm-b-dup-2",
  ]);
  expect(splitReportOnly.report.conflation?.resolved).toEqual([]);
  expect(splitReportOnly.report.conflation?.unresolved).toEqual([
    expect.objectContaining({
      buildingIds: ["building-osm-a-dup-1", "building-osm-b-dup-2"],
      reason: "same-source-overlap-review",
    }),
  ]);
  expect(() =>
    buildWorldPackage(extractA, cfgA, {
      secondarySources: [{ source: extractB, config: cfgB }],
      autoResolveReciprocalConflation: true,
      failOnUnresolvedConflation: true,
    }),
  ).toThrow("PIPELINE_CONFLATION_UNRESOLVED");
});

test("measureRoadIntrusion ignores a centroid sitting inside a building courtyard hole", () => {
  const courtyard: Building = {
    localId: "courtyard-block",
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [-20, -20],
          [20, -20],
          [20, 20],
          [-20, 20],
          [-20, -20],
        ],
        [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
          [-10, -10],
        ],
      ],
    },
    footprintKind: "footprint" as const,
    wallHeight: 8,
    roofType: "flat" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  };
  const holeRoadPoly: PolygonGeometry = {
    type: "Polygon" as const,
    coordinates: [
      [
        [-2, -6],
        [2, -6],
        [2, 6],
        [-2, 6],
        [-2, -6],
      ],
    ],
  };
  const strip = {
    roadId: "inner-alley",
    structure: "surface" as const,
    deckY: 0.02,
    bounds: { minX: -2, minZ: -6, maxX: 2, maxZ: 6 },
    polygon: holeRoadPoly,
    triangles: [
      {
        pts: [
          [-2, -6] as [number, number],
          [2, -6] as [number, number],
          [2, 6] as [number, number],
        ] as [[number, number], [number, number], [number, number]],
        bounds: { minX: -2, minZ: -6, maxX: 2, maxZ: 6 },
      },
      {
        pts: [
          [-2, -6] as [number, number],
          [2, 6] as [number, number],
          [-2, 6] as [number, number],
        ] as [[number, number], [number, number], [number, number]],
        bounds: { minX: -2, minZ: -6, maxX: 2, maxZ: 6 },
      },
    ],
  };

  const info = measureRoadIntrusion(courtyard, [strip]);
  expect(info.centroidInside).toBe(false);
  expect(info.totalOverlapArea).toBeCloseTo(0, 9);
  expect(info.overlapFraction).toBeCloseTo(0, 9);
});

function stageCandidateJournal(
  targetPath: string,
  backupBytes: Buffer | null,
  backupMode: number | null,
  replacement: Buffer,
) {
  const candidateJournal = path.join(path.dirname(targetPath), ".candidates-write-journal.json");
  const stagedCandidate = `${targetPath}.tmp.23.0`;
  const entry = {
    targetPath,
    tmpPath: stagedCandidate,
    backupBase64: backupBytes?.toString("base64") ?? null,
    backupMode,
  };
  const journalText = JSON.stringify({ version: 1, targets: [entry] });
  writeFileSync(candidateJournal, journalText, { mode: PRIVATE_FILE_MODE });
  writeFileSync(stagedCandidate, replacement);
  return { candidateJournal, stagedCandidate, journalText };
}

function copyRebuildInputs(sourceDir: string, destinationDir: string) {
  mkdirSync(destinationDir, { recursive: true });
  for (const name of [
    "manifest.json",
    "conflation-rules.json",
    "focal-survey-and-roads.json",
    "osm-buildings-350m.offsets.json",
    "overture-ms-350m.offsets.json",
    "open-buildings-350m.offsets.json",
  ]) {
    cpSync(path.join(sourceDir, name), path.join(destinationDir, name));
  }
}

test("rebuildHome300m writes only candidates under writeCandidates and rejects unpinned package output drift", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-rebuild-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const pkgBefore = readFileSync(pkgPath, "utf8");
    const georefBefore = readFileSync(georefPath, "utf8");

    const candSummary = candidatesSummary(rebuildHome300m({ writeCandidates: true, rootDir: tmp }));
    expect("mode" in candSummary ? candSummary.mode : undefined).toBe("write-candidates");
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgBefore);
    expect(readFileSync(georefPath, "utf8") === georefBefore).toBe(true);
    const inputDir = path.dirname(manifestPath);
    const candidatePath = path.join(inputDir, "conflation-rules.candidates.json");
    const candidateBytes = readFileSync(candidatePath);
    const writtenCandidates = JSON.parse(candidateBytes.toString("utf8")) as unknown[];
    expect(Array.isArray(writtenCandidates)).toBe(true);
    expect(writtenCandidates.length).toBeGreaterThan(0);
    expect(writtenCandidates.length).toBe(candSummary.candidateRuleCount);

    const candidateJournal = path.join(inputDir, ".candidates-write-journal.json");
    const stagedCandidate = `${candidatePath}.tmp.23.0`;
    const replacement = Buffer.from("[]\n");
    expect(candidateBytes.length).toBeGreaterThan(replacement.length);
    const recoveryOptions = {
      skipMatchingRestores: true,
      fchmodFd(fd: number, mode: number) {
        if (fstatSync(fd).size > replacement.length) throw new Error("ENOSPC");
        fchmodSync(fd, mode);
      },
    };
    const recoverCandidate = (backupMode: number) => {
      stageCandidateJournal(candidatePath, candidateBytes, backupMode, replacement);
      return recoverWriteJournal(candidateJournal, new Set([candidatePath]), recoveryOptions);
    };
    const candidateMode = statSync(candidatePath).mode & 0o777;
    expect(() => recoverCandidate(candidateMode ^ 0o200)).toThrow(/^ENOSPC$/);
    expect(existsSync(candidateJournal)).toBe(true);
    expect(recoverCandidate(candidateMode)).toBe(true);
    expect(readFileSync(candidatePath).equals(candidateBytes)).toBe(true);
    expect(existsSync(stagedCandidate)).toBe(false);
    expect(existsSync(candidateJournal)).toBe(false);

    const largeCandidate = Buffer.concat([
      candidateBytes,
      Buffer.alloc(candidateBytes.length, 0x20),
    ]);
    writeFileSync(candidatePath, largeCandidate);
    const heldCandidate = path.join(tmp, "candidate-before-recovery.json");
    linkSync(candidatePath, heldCandidate);
    expect(statSync(heldCandidate).nlink).toBe(2);
    const pending = stageCandidateJournal(
      candidatePath,
      largeCandidate,
      candidateMode,
      replacement,
    );
    const isolatedDir = path.join(tmp, "isolated-inputs");
    copyRebuildInputs(inputDir, isolatedDir);
    const copiedInputs = readdirSync(isolatedDir);
    expect(copiedInputs).toContain("conflation-rules.json");
    for (const generated of [candidatePath, pending.candidateJournal, pending.stagedCandidate]) {
      expect(copiedInputs).not.toContain(path.basename(generated));
    }
    expect(readFileSync(candidatePath).equals(largeCandidate)).toBe(true);

    let checkedRecovery = false;
    const refreshed = candidatesSummary(
      rebuildHome300m({
        rootDir: tmp,
        writeCandidates: true,
        syncDir(dir) {
          if (
            !checkedRecovery &&
            dir === inputDir &&
            existsSync(candidateJournal) &&
            readFileSync(candidateJournal, "utf8") === pending.journalText
          ) {
            const current = statSync(candidatePath);
            expect(current.size).toBe(largeCandidate.length);
            expect(statSync(heldCandidate).nlink).toBe(2);
            checkedRecovery = true;
          }
          syncDirectory(dir);
        },
      }),
    );
    expect(checkedRecovery).toBe(true);
    expect(refreshed.candidateRuleCount).toBe(candSummary.candidateRuleCount);
    expect(readFileSync(candidatePath).equals(candidateBytes)).toBe(true);
    expect(readFileSync(heldCandidate).equals(largeCandidate)).toBe(true);
    expect(existsSync(stagedCandidate)).toBe(false);
    expect(existsSync(candidateJournal)).toBe(false);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { packageSha256: string };
    manifest.packageSha256 = "0".repeat(64);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_OUTPUT_HASH_MISMATCH");
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgBefore);
    expect(readFileSync(georefPath, "utf8") === georefBefore).toBe(true);

    // Deleting manifest.json in normal mode must fail without regenerating a replacement manifest
    rmSync(manifestPath);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_MANIFEST_MISSING");
    expect(existsSync(manifestPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgBefore);
    expect(readFileSync(georefPath, "utf8") === georefBefore).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

for (const [scenario, linked, backupMode] of [
  ["a linked target with a valid backup", true, 0o600],
  ["a linked target with a null backup", true, null],
  ["a missing target with backup mode 0000", false, 0o000],
  ["a missing target with backup mode 0200", false, 0o200],
] as const) {
  test(`rebuildHome300m preserves the candidate journal for ${scenario}`, () => {
    const repoRoot = path.resolve(import.meta.dir, "../..");
    const tmp = mkdtempSync(path.join(tmpdir(), "home300m-candidate-recovery-"));
    try {
      const inputDir = path.join(tmp, "pipeline/data/home-300m");
      copyRebuildInputs(path.join(repoRoot, "pipeline/data/home-300m"), inputDir);
      cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
        recursive: true,
      });
      const candidatePath = path.join(inputDir, "conflation-rules.candidates.json");
      const rules = readFileSync(path.join(inputDir, "conflation-rules.json"));
      const linkedDir = path.join(tmp, "linked");
      const linkedFile = path.join(linkedDir, "rules.json");
      if (linked) {
        mkdirSync(linkedDir);
        writeFileSync(linkedFile, rules);
        if (process.platform === "win32") symlinkSync(linkedDir, candidatePath, "junction");
        else symlinkSync(linkedFile, candidatePath, "file");
      }
      const originalLink = linked ? readlinkSync(candidatePath) : null;
      const backup = backupMode === null ? null : Buffer.from("[]\n");
      const { candidateJournal, stagedCandidate, journalText } = stageCandidateJournal(
        candidatePath,
        backup,
        backupMode,
        rules,
      );
      const options = { rootDir: tmp, writeCandidates: true };
      expect(() => rebuildHome300m(options)).toThrow(/^REBUILD_WRITE_JOURNAL_UNTRUSTED$/);
      expect(readFileSync(candidateJournal, "utf8") === journalText).toBe(true);
      expect(readFileSync(stagedCandidate).equals(rules)).toBe(true);
      if (originalLink !== null) {
        expect(readlinkSync(candidatePath)).toBe(originalLink);
        expect(readFileSync(linkedFile).equals(rules)).toBe(true);
        return;
      }
      expect(existsSync(candidatePath)).toBe(false);
      stageCandidateJournal(candidatePath, backup, PRIVATE_FILE_MODE, rules);
      const recovered = candidatesSummary(rebuildHome300m(options));
      expect(recovered.candidateRuleCount).toBeGreaterThan(0);
      expect(JSON.parse(readFileSync(candidatePath, "utf8"))).toHaveLength(
        recovered.candidateRuleCount,
      );
      expect(statSync(candidatePath).mode & 0o400).toBe(0o400);
      expect(existsSync(candidateJournal)).toBe(false);
      expect(existsSync(stagedCandidate)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("buildRoadStrips and measureRoadIntrusion ignore tunnels and check bridges by vertical clearance", () => {
  const mkRoad = (
    localId: string,
    structure: "surface" | "bridge" | "tunnel",
    elevationLayer: number,
    baseElevation?: number,
  ) => ({
    localId,
    polylineENU: [[-20, 0] as [number, number], [20, 0] as [number, number]],
    connectorIds: [],
    roadClass: "primary" as const,
    carriagewayWidth: 8,
    elevationLayer,
    structure,
    ...(baseElevation !== undefined ? { baseElevation } : {}),
    direction: "both" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  });
  const box = (
    wallHeight: number,
    baseElevation?: number,
    rect: [number, number, number, number] = [-3, 3, -3, 3],
  ) => ({
    localId: `b-${wallHeight}-${baseElevation ?? 0}-${rect[2]}`,
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [rect[0], rect[2]] as [number, number],
          [rect[1], rect[2]] as [number, number],
          [rect[1], rect[3]] as [number, number],
          [rect[0], rect[3]] as [number, number],
          [rect[0], rect[2]] as [number, number],
        ],
      ],
    },
    footprintKind: "footprint" as const,
    ...(baseElevation !== undefined ? { baseElevation } : {}),
    wallHeight,
    roofType: "flat" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
    attributes: {
      wallHeight: { source: "osm" as const, quality: "source_only" as const },
      ...(baseElevation !== undefined
        ? { baseElevation: { source: "osm" as const, quality: "source_only" as const } }
        : {}),
    },
  });

  const tunnelStrips = buildRoadStrips([mkRoad("tunnel-1", "tunnel", -1)]);
  expect(tunnelStrips).toHaveLength(0);
  expect(buildVehicleLaneSamples([mkRoad("tunnel-1", "tunnel", -1)]).size).toBe(0);
  const tunnelHit = measureRoadIntrusion(box(8), tunnelStrips);
  expect(tunnelHit.centroidInside).toBe(false);
  expect(tunnelHit.totalOverlapArea).toBe(0);

  for (const shallowBaseY of [-0.05, -2.0]) {
    const shallowTunnel = mkRoad(`tunnel-shallow-${shallowBaseY}`, "tunnel", -1, shallowBaseY);
    const shallowStrips = buildRoadStrips([shallowTunnel]);
    const shallowSamples = buildVehicleLaneSamples([shallowTunnel]);
    expect(shallowStrips.length).toBeGreaterThan(0);
    expect(shallowSamples.size).toBeGreaterThan(0);
    expect(measureRoadIntrusion(box(8), shallowStrips).centroidInside).toBe(true);
    expect(checkVehicleLaneIntrusion(box(8), shallowSamples).hitsNonAlley).toBe(true);
    // Above tunnel vehicle clearance (baseY=4 > -0.05 + 2.74) stays clear on both gates.
    expect(measureRoadIntrusion(box(6, 4), shallowStrips).totalOverlapArea).toBe(0);
    expect(checkVehicleLaneIntrusion(box(6, 4), shallowSamples).hitsAny).toBe(false);
  }

  const shallowSidewalkTunnel = {
    ...mkRoad("tunnel-shallow-sw", "tunnel", -1, -1.5),
    sidewalkWidths: [2, 2] as [number, number],
  };
  const shallowSwStrips = buildRoadStrips([shallowSidewalkTunnel]);
  const swOnlyBuilding = box(4, undefined, [-3, 3, 4.2, 5.8]);
  expect(
    measureRoadIntrusion(swOnlyBuilding, shallowSwStrips).bridgeSidewalkOverlapArea,
  ).toBeGreaterThan(0);
  const deepSidewalkTunnel = {
    ...mkRoad("tunnel-deep-sw", "tunnel", -1, -4.5),
    sidewalkWidths: [2, 2] as [number, number],
  };
  expect(buildRoadStrips([deepSidewalkTunnel])).toHaveLength(0);

  const lowBridgeStrips = buildRoadStrips([mkRoad("bridge-low", "bridge", 1, 6)]);
  expect(measureRoadIntrusion(box(3), lowBridgeStrips).centroidInside).toBe(false);
  expect(measureRoadIntrusion(box(3), lowBridgeStrips).totalOverlapArea).toBe(0);
  expect(measureRoadIntrusion(box(6), lowBridgeStrips).centroidInside).toBe(true);
  expect(measureRoadIntrusion(box(0), lowBridgeStrips).centroidInside).toBe(true);

  const highViaductStrips = buildRoadStrips([mkRoad("bridge-high", "bridge", 1, 20)]);
  expect(measureRoadIntrusion(box(0), highViaductStrips).centroidInside).toBe(false);
  expect(measureRoadIntrusion(box(0), highViaductStrips).totalOverlapArea).toBe(0);
});

function withRebuildFixture(run: (tmp: string) => void) {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-gates-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    run(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("rebuildHome300m preserves private candidate permissions after truncation and journal recovery", () => {
  withRebuildFixture((tmp) => {
    const candSummary = candidatesSummary(rebuildHome300m({ writeCandidates: true, rootDir: tmp }));
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const candidatePath = path.join(inputDir, "conflation-rules.candidates.json");
    const candidateBytes = readFileSync(candidatePath);
    const candidateJournal = path.join(inputDir, ".candidates-write-journal.json");
    const stagedCandidate = candidatePath + ".tmp.23.0";
    const replacement = Buffer.from("[]\n");

    const truncatedCandidate = Buffer.from("[");
    writeFileSync(candidatePath, truncatedCandidate);
    chmodSync(candidatePath, 0o600);
    const permissionMask = process.platform === "win32" ? 0o200 : 0o777;
    const checkPrivateCandidate = () => {
      const regenerated = candidatesSummary(
        rebuildHome300m({ rootDir: tmp, writeCandidates: true }),
      );
      expect(regenerated.candidateRuleCount).toBe(candSummary.candidateRuleCount);
      expect(readFileSync(candidatePath).equals(candidateBytes)).toBe(true);
      expect(statSync(candidatePath).mode & permissionMask).toBe(0o600 & permissionMask);
      expect(existsSync(candidateJournal)).toBe(false);
      expect(existsSync(stagedCandidate)).toBe(false);
    };
    checkPrivateCandidate();
    rmSync(candidatePath);
    stageCandidateJournal(candidatePath, truncatedCandidate, 0o600, replacement);
    checkPrivateCandidate();
  });
});

function updateFixtureManifest(tmp: string) {
  return spawnSync(
    process.execPath,
    [
      "-e",
      'require(process.argv[1]).runRebuildCli(["--update-manifest"], process.cwd());',
      path.join(import.meta.dir, "rebuild-home-300m.ts"),
    ],
    { cwd: tmp, encoding: "utf8" },
  );
}

test("rejects a missing focal release without exposing the source revision", () => {
  withRebuildFixture((tmp) => {
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const focalPath = path.join(tmp, "pipeline/data/home-300m/focal-survey-and-roads.json");
    const originalFocalText = readFileSync(focalPath, "utf8");
    const originalManifestBytes = readFileSync(manifestPath);
    const invalidFocal = JSON.parse(originalFocalText) as { extractedFromRevision: string };
    const marker = "fixture: private revision text";
    invalidFocal.extractedFromRevision = marker;
    writeFileSync(focalPath, JSON.stringify(invalidFocal));
    const rejected = updateFixtureManifest(tmp);
    expect(rejected.status).toBe(1);
    expect(rejected.stdout.length).toBe(0);
    expect(rejected.stderr.includes("REBUILD_INPUT_RELEASE_MISSING:focal")).toBe(true);
    expect(rejected.stderr.includes(marker)).toBe(false);
    expect(readFileSync(manifestPath).equals(originalManifestBytes)).toBe(true);
  });
});

test("rebuildHome300m enforces keep-both separability", () => {
  withRebuildFixture((tmp) => {
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const origRulesText = readFileSync(rulesPath, "utf8");
    const origRules = JSON.parse(origRulesText) as Array<{
      primaryBuildingId: string;
      duplicateBuildingId: string;
      reason: string;
      action?: "suppress" | "keep-both";
    }>;

    const flipped = structuredClone(origRules);
    const sameSourceSuppress = flipped.find(
      (r) => (!r.action || r.action === "suppress") && r.reason.includes("same-source"),
    )!;
    sameSourceSuppress.action = "keep-both";
    const nextRulesText = `${JSON.stringify(flipped, null, 2)}\n`;
    writeFileSync(rulesPath, nextRulesText);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      inputs: Record<string, string>;
    };
    manifest.inputs["conflationRulesSha256"] = createHash("sha256")
      .update(nextRulesText)
      .digest("hex");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");
  });
});

function addRoadsAboveBuilding(tmp: string, shallowTunnel: boolean) {
  const focalPath = path.join(tmp, "pipeline/data/home-300m/focal-survey-and-roads.json");
  const pkgBefore = parseWorldPackage(
    readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
  );
  if (!pkgBefore.ok) throw new Error("unexpected parse failure");
  const sampleBuilding = pkgBefore.world.buildings.find((b) => b.provenance.source === "osm")!;
  const ring =
    sampleBuilding.geometry.type === "Polygon"
      ? sampleBuilding.geometry.coordinates[0]!
      : sampleBuilding.geometry.coordinates[0]![0]!;
  const cx = ring.slice(0, -1).reduce((s, p) => s + p[0], 0) / (ring.length - 1);
  const cz = ring.slice(0, -1).reduce((s, p) => s + p[1], 0) / (ring.length - 1);
  const focal = JSON.parse(readFileSync(focalPath, "utf8")) as {
    roads: Array<Record<string, unknown>>;
    focalBuildings: unknown[];
  };
  focal.roads.push(
    {
      localId: "road-synthetic-tunnel-over-kept",
      polylineENU: [
        [cx - 12, cz],
        [cx + 12, cz],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      elevationLayer: -1,
      structure: "tunnel",
      ...(shallowTunnel ? { baseElevation: -0.05 } : {}),
      direction: "both",
      provenance: { source: "osm", quality: "source_only" },
    },
    {
      localId: "road-synthetic-viaduct-over-kept",
      polylineENU: [
        [cx, cz - 12],
        [cx, cz + 12],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      elevationLayer: 1,
      baseElevation: 20,
      structure: "bridge",
      direction: "both",
      provenance: { source: "osm", quality: "source_only" },
    },
  );
  writeFileSync(focalPath, `${JSON.stringify(focal, null, 2)}\n`);
  return sampleBuilding.localId;
}

test("rebuildHome300m exempts deep tunnels and high viaducts", () => {
  withRebuildFixture((tmp) => {
    const keptId = addRoadsAboveBuilding(tmp, false);
    const refreshed = updateFixtureManifest(tmp);
    expect(refreshed.status).toBe(0);
    const report = JSON.parse(refreshed.stdout) as Record<string, unknown>;
    expect(Object.keys(report).sort()).toEqual([
      "buildings",
      "conflation",
      "datasetRevision",
      "home58Sha256",
      "lots",
      "packageSha256",
      "roads",
    ]);
    const pkgAfter = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    if (!pkgAfter.ok) throw new Error("unexpected parse failure");
    expect(pkgAfter.world.buildings.some((b) => b.localId === keptId)).toBe(true);
  });
});

test("rebuildHome300m excludes a building intersecting a shallow tunnel", () => {
  withRebuildFixture((tmp) => {
    const excludedId = addRoadsAboveBuilding(tmp, true);
    rebuildHome300m({ rootDir: tmp, updateManifest: true });
    const pkgAfterShallow = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    if (!pkgAfterShallow.ok) throw new Error("unexpected parse failure");
    expect(pkgAfterShallow.world.buildings.some((b) => b.localId === excludedId)).toBe(false);
  });
});

test("buildWorldPackage rejects overlapping keep-both rules unless caller supplies canKeepBoth", () => {
  const overlapSquare = {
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
  };
  const primary = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: "dup-1",
        properties: { building: "yes", levels: "2" },
        geometry: overlapSquare,
      },
    ],
  };
  const secondary = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: "dup-2",
        properties: { building: "yes", levels: "2" },
        geometry: overlapSquare,
      },
    ],
  };
  const baseConfig = {
    schemaVersion: "1.0" as const,
    datasetRevision: "keep-both-gate-v1",
    origin: { longitude: 0.6, latitude: 0.4, altitude: 0 },
    input: { kind: "file" as const, path: "primary.geojson", format: "geojson" as const },
    source: { kind: "osm" as const, namespace: "primary", revision: "p1", licence: "ODbL-1.0" },
    output: { packagePath: "out/package.json", reportPath: "out/report.json" },
  };
  const secondaryConfig = {
    ...baseConfig,
    datasetRevision: "keep-both-gate-secondary-v1",
    source: {
      kind: "overture" as const,
      namespace: "secondary-a",
      revision: "s1",
      licence: "CC-BY-4.0",
    },
  };
  const conflationRules = [
    {
      primaryBuildingId: "building-dup-1",
      duplicateBuildingId: "building-secondary-a-dup-2",
      reason: "test keep-both gate",
      action: "keep-both" as const,
    },
  ];

  expect(() =>
    buildWorldPackage(primary, baseConfig, {
      secondarySources: [{ source: secondary, config: secondaryConfig }],
      conflationRules,
      failOnUnresolvedConflation: true,
    }),
  ).toThrow("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");

  const allowed = buildWorldPackage(primary, baseConfig, {
    secondarySources: [{ source: secondary, config: secondaryConfig }],
    conflationRules,
    failOnUnresolvedConflation: true,
    canKeepBoth: () => true,
  });
  expect(allowed.package.world.buildings).toHaveLength(2);
});

test("surface-road strips and vehicle sweeps respect vertical clearance for elevated structures", () => {
  const groundRoad = {
    localId: "road-ground-surface",
    polylineENU: [[-40, 0] as [number, number], [40, 0] as [number, number]],
    connectorIds: [],
    roadClass: "primary" as const,
    carriagewayWidth: 8,
    elevationLayer: 0,
    structure: "surface" as const,
    direction: "both" as const,
    surface: "asphalt" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  };
  const groundStrips = buildRoadStrips([groundRoad]);
  const groundSamples = buildVehicleLaneSamples([groundRoad]);
  expect(groundStrips[0]!.structure).toBe("surface");

  const mkFootprint = (localId: string, wallHeight: number, baseElevation?: number): Building => ({
    localId,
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
    ...(baseElevation === undefined ? {} : { baseElevation }),
    wallHeight,
    roofType: "unknown",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  });

  const skywalk = mkFootprint("skywalk-above-ground-road", 5, 15);
  expect(measureRoadIntrusion(skywalk, groundStrips)).toMatchObject({
    centroidInside: false,
    totalOverlapArea: 0,
  });
  expect(checkVehicleLaneIntrusion(skywalk, groundSamples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  const lowOverpass = mkFootprint("low-walkway-over-ground-road", 2, 3);
  expect(measureRoadIntrusion(lowOverpass, groundStrips).totalOverlapArea).toBeCloseTo(16, 4);
  expect(checkVehicleLaneIntrusion(lowOverpass, groundSamples).hitsNonAlley).toBe(true);

  const explicitElevatedSurface = {
    ...groundRoad,
    localId: "road-surface-layer-1",
    polylineENU: [[-10, 0] as [number, number], [10, 0] as [number, number]],
    elevationLayer: 1,
  };
  const elevStrips = buildRoadStrips([explicitElevatedSurface]);
  expect(elevStrips.length).toBeGreaterThan(0);
  expect(elevStrips[0]!.structure).toBe("surface");

  const lowFootprint = mkFootprint("low-building-under-elevated-surface", 3);
  expect(measureRoadIntrusion(lowFootprint, elevStrips)).toMatchObject({
    centroidInside: false,
    totalOverlapArea: 0,
  });

  const tallFootprint = mkFootprint("tall-building-hitting-elevated-surface", 6);
  const tallIntrusion = measureRoadIntrusion(tallFootprint, elevStrips);
  expect(tallIntrusion.centroidInside).toBe(true);
  expect(tallIntrusion.totalOverlapArea).toBeCloseTo(16, 4);
});

test("rejects aliased targets and journal paths before staging files", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "atomic-paths-"));
  try {
    const target = path.join(tmp, "package");
    const journal = `${target}.write-journal.json`;
    writeFileSync(target, "package bytes");
    writeFileSync(journal, "journal bytes");
    const entry = { path: target, content: "replacement" };
    const attempted: string[] = [];
    const renameFile: typeof renameSync = (from, to) => {
      attempted.push(String(to));
      renameSync(from, to);
    };
    for (const second of [journal, `${tmp}/unused/../package`]) {
      expect(() =>
        writeFilesAtomically([entry, { path: second, content: "collision" }], undefined, {
          renameFile,
        }),
      ).toThrow("REBUILD_WRITE_PATH_COLLISION");
    }
    expect(() => writeFilesAtomically([entry], target, { renameFile })).toThrow(
      "REBUILD_WRITE_PATH_COLLISION",
    );
    expect(attempted).toEqual([]);
    expect(readFileSync(target, "utf8")).toBe("package bytes");
    expect(readFileSync(journal, "utf8")).toBe("journal bytes");
    expect(readdirSync(tmp).sort()).toEqual(["package", "package.write-journal.json"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("directory aliases cannot collide with a target or journal during publication or recovery", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "atomic-parent-alias-"));
  try {
    const real = path.join(tmp, "real");
    const alias = path.join(tmp, "alias");
    mkdirSync(real);
    symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
    const first = path.join(real, "a");
    const journal = `${first}.write-journal.json`;
    const staged = `${first}.tmp.23.0`;
    writeFileSync(first, "original");
    writeFileSync(staged, "staged");
    let renames = 0;
    const renameFile: typeof renameSync = (from, to) => {
      renames += 1;
      renameSync(from, to);
    };
    for (const second of [path.join(alias, "a"), path.join(alias, "a.write-journal.json")]) {
      const paths = [first, second];
      const journalText = JSON.stringify({
        version: 1,
        targets: paths.map((targetPath, index) => ({
          targetPath,
          tmpPath: `${targetPath}.tmp.23.${index}`,
          backupBase64: null,
        })),
      });
      writeFileSync(journal, journalText, { mode: PRIVATE_FILE_MODE });
      const targets = paths.map((file) => ({ path: file, content: "replacement" }));
      expect(() => writeFilesAtomically(targets, undefined, { renameFile })).toThrow(
        /^REBUILD_WRITE_PATH_COLLISION$/,
      );
      expect(renames).toBe(0);
      expect(readFileSync(first, "utf8")).toBe("original");
      expect(readFileSync(journal, "utf8")).toBe(journalText);
      expect(() => recoverWriteJournal(journal, new Set(paths))).toThrow(
        /^REBUILD_WRITE_PATH_COLLISION$/,
      );
      expect(readFileSync(first, "utf8")).toBe("original");
      expect(readFileSync(journal, "utf8")).toBe(journalText);
      expect(readFileSync(staged, "utf8")).toBe("staged");
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("writeFilesAtomically requires recovery before retrying an interrupted transaction", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "atomic-pending-journal-"));
  try {
    const first = path.join(tmp, "a");
    const second = path.join(tmp, "b");
    const journal = path.join(tmp, "transaction.json");
    const paths = [first, second];
    const targets = paths.map((file) => ({ path: file, content: "retry" }));
    const readPair = () => paths.map((file) => readFileSync(file, "utf8"));
    const journalText = JSON.stringify({
      version: 1,
      targets: paths.map((targetPath, index) => ({
        targetPath,
        tmpPath: `${targetPath}.tmp.23.${index}`,
        backupBase64: Buffer.from(`old-${index}`).toString("base64"),
        backupMode: 0o600,
      })),
    });
    writeFileSync(first, "new-0");
    writeFileSync(second, "old-1");
    writeFileSync(journal, journalText, { mode: PRIVATE_FILE_MODE });
    withRebuildLock(path.join(tmp, "writer.sqlite"), () => {
      let syncs = 0;
      expect(() =>
        writeFilesAtomically(targets, journal, {
          syncDir(dir) {
            syncs += 1;
            if (syncs === 1) throw new Error("EIO");
            syncDirectory(dir);
          },
        }),
      ).toThrow(/^REBUILD_PENDING_WRITE_RECOVERY$/);
      expect(syncs).toBe(0);
      expect(readFileSync(journal, "utf8")).toBe(journalText);
      expect(readPair()).toEqual(["new-0", "old-1"]);
      expect(recoverWriteJournal(journal, new Set(paths))).toBe(true);
      expect(readPair()).toEqual(["old-0", "old-1"]);
      expect(existsSync(journal)).toBe(false);
      writeFilesAtomically(targets, journal);
      expect(readPair()).toEqual(["retry", "retry"]);
      expect(existsSync(journal)).toBe(false);
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("writeFilesAtomically rolls back committed targets and removes temp siblings when a write fails", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "atomic-write-rollback-"));
  try {
    const firstFile = path.join(tmp, "package.json");
    const createdFile = path.join(tmp, "manifest.json");
    const secondFile = path.join(tmp, "georef.json");
    const blockingDir = path.join(tmp, "georef-dir");
    const journalPath = path.join(tmp, ".write-journal.json");
    writeFileSync(firstFile, '{"original":true}\n');
    writeFileSync(secondFile, '{"second":true}\n');
    mkdirSync(blockingDir);

    // Preflight rejects directory targets before mutating existing files or staging temps.
    expect(() =>
      writeFilesAtomically([
        { path: firstFile, content: '{"updated":true}\n' },
        { path: blockingDir, content: '{"georef":true}\n' },
      ]),
    ).toThrow("REBUILD_TARGET_NOT_FILE");
    expect(readFileSync(firstFile, "utf8")).toBe('{"original":true}\n');
    expect(readdirSync(tmp).some((entry) => entry.includes(".tmp."))).toBe(false);

    // Mid-commit failure after prior target renames must restore backups, remove newly created files, and purge temp/journal artifacts.
    let sawFirstCommitted = false;
    let sawCreatedCommitted = false;
    let sawJournalDuringCommit = false;
    expect(() =>
      writeFilesAtomically(
        [
          { path: firstFile, content: '{"updated":true}\n' },
          { path: createdFile, content: '{"created":true}\n' },
          { path: secondFile, content: '{"secondUpdated":true}\n' },
        ],
        journalPath,
        {
          renameFile: (from, to) => {
            if (path.resolve(String(to)) === path.resolve(secondFile)) {
              sawFirstCommitted = readFileSync(firstFile, "utf8") === '{"updated":true}\n';
              sawCreatedCommitted = existsSync(createdFile);
              sawJournalDuringCommit = existsSync(journalPath);
              const err = new Error("EIO: simulated rename failure") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
            renameSync(from, to);
          },
        },
      ),
    ).toThrow("EIO");

    expect(sawFirstCommitted).toBe(true);
    expect(sawCreatedCommitted).toBe(true);
    expect(sawJournalDuringCommit).toBe(true);
    expect(readFileSync(firstFile, "utf8")).toBe('{"original":true}\n');
    expect(existsSync(createdFile)).toBe(false);
    expect(readFileSync(secondFile, "utf8")).toBe('{"second":true}\n');
    expect(
      readdirSync(tmp).some(
        (entry) =>
          entry.includes(".tmp.") || entry.includes(".restore.") || entry.includes("write-journal"),
      ),
    ).toBe(false);

    // Durable barrier sequence: sync journal dir after journal commit and before first target rename, then sync target dir after all renames and before journal removal.
    const commitEvents: string[] = [];
    writeFilesAtomically(
      [
        { path: firstFile, content: '{"committed":1}\n' },
        { path: secondFile, content: '{"committed":2}\n' },
      ],
      journalPath,
      {
        renameFile: (from, to) => {
          commitEvents.push(`rename:${path.basename(String(to))}`);
          renameSync(from, to);
        },
        syncDir: (dirPath) => {
          commitEvents.push(
            `sync:${path.basename(dirPath)}:journal=${existsSync(journalPath)}:first=${readFileSync(firstFile, "utf8").trim()}`,
          );
        },
      },
    );
    const journalSyncIdx = commitEvents.indexOf(
      "sync:" + path.basename(tmp) + ':journal=true:first={"original":true}',
    );
    const firstRenameIdx = commitEvents.indexOf("rename:package.json");
    const secondRenameIdx = commitEvents.indexOf("rename:georef.json");
    const postTargetSyncIdx = commitEvents.indexOf(
      "sync:" + path.basename(tmp) + ':journal=true:first={"committed":1}',
    );
    const finalSyncIdx = commitEvents.lastIndexOf(
      "sync:" + path.basename(tmp) + ':journal=false:first={"committed":1}',
    );
    expect(journalSyncIdx).toBeGreaterThan(0);
    expect(firstRenameIdx).toBeGreaterThan(journalSyncIdx);
    expect(secondRenameIdx).toBeGreaterThan(firstRenameIdx);
    expect(postTargetSyncIdx).toBeGreaterThan(secondRenameIdx);
    expect(finalSyncIdx).toBeGreaterThan(postTargetSyncIdx);
    expect(readFileSync(firstFile, "utf8")).toBe('{"committed":1}\n');
    expect(readFileSync(secondFile, "utf8")).toBe('{"committed":2}\n');

    // Sync failure on targetDir while journal is still active rolls back to previous state.
    expect(() =>
      writeFilesAtomically(
        [
          { path: firstFile, content: '{"rolledBack":1}\n' },
          { path: secondFile, content: '{"rolledBack":2}\n' },
        ],
        journalPath,
        {
          syncDir: (dirPath) => {
            if (
              existsSync(journalPath) &&
              readFileSync(firstFile, "utf8") === '{"rolledBack":1}\n'
            ) {
              const err = new Error(
                `EIO: simulated target dir sync failure ${dirPath}`,
              ) as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
          },
        },
      ),
    ).toThrow("EIO");
    expect(readFileSync(firstFile, "utf8")).toBe('{"committed":1}\n');
    expect(readFileSync(secondFile, "utf8")).toBe('{"committed":2}\n');
    expect(existsSync(journalPath)).toBe(false);

    // Sync failure after journal removal must surface REBUILD_POST_COMMIT_SYNC_FAILED while leaving committed files intact.
    expect(() =>
      writeFilesAtomically(
        [
          { path: firstFile, content: '{"postCommit":1}\n' },
          { path: secondFile, content: '{"postCommit":2}\n' },
        ],
        journalPath,
        {
          syncDir: () => {
            if (
              !existsSync(journalPath) &&
              readFileSync(firstFile, "utf8") === '{"postCommit":1}\n'
            ) {
              const err = new Error(
                "EIO: simulated post-commit journalDir sync",
              ) as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
          },
        },
      ),
    ).toThrow("REBUILD_POST_COMMIT_SYNC_FAILED");
    expect(readFileSync(firstFile, "utf8")).toBe('{"postCommit":1}\n');
    expect(readFileSync(secondFile, "utf8")).toBe('{"postCommit":2}\n');
    expect(
      readdirSync(tmp).some(
        (entry) =>
          entry.includes(".tmp.") || entry.includes(".restore.") || entry.includes("write-journal"),
      ),
    ).toBe(false);

    // Atomic commits keep journals 0o600, preserve existing target modes, apply 0o644 to new targets, and restore original modes on rollback.
    const existingMode = statSync(firstFile).mode & 0o777;
    const newTarget = path.join(tmp, "created-mode.json");
    const commitModeCalls: number[] = [];
    writeFilesAtomically(
      [
        { path: firstFile, content: '{"modeCheck":1}\n' },
        { path: newTarget, content: '{"newMode":1}\n' },
      ],
      journalPath,
      {
        fchmodFd: (fd, fileMode) => {
          commitModeCalls.push(fileMode);
          fchmodSync(fd, fileMode);
        },
      },
    );
    expect(commitModeCalls).toEqual([PRIVATE_FILE_MODE, existingMode, DEFAULT_PUBLISHED_FILE_MODE]);

    const rollbackModeCalls: number[] = [];
    expect(() =>
      writeFilesAtomically(
        [
          { path: firstFile, content: '{"rollbackMode":1}\n' },
          { path: secondFile, content: '{"rollbackMode":2}\n' },
        ],
        journalPath,
        {
          renameFile: (from, to) => {
            if (path.resolve(String(to)) === path.resolve(secondFile)) {
              const err = new Error("EIO: mode rollback trigger") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
            renameSync(from, to);
          },
          fchmodFd: (fd, fileMode) => {
            rollbackModeCalls.push(fileMode);
            fchmodSync(fd, fileMode);
          },
        },
      ),
    ).toThrow("EIO");
    const secondMode = statSync(secondFile).mode & 0o777;
    expect(rollbackModeCalls).toEqual([
      PRIVATE_FILE_MODE,
      existingMode,
      secondMode,
      secondMode,
      existingMode,
    ]);
    expect(readFileSync(firstFile, "utf8")).toBe('{"modeCheck":1}\n');
    expect(statSync(firstFile).mode & 0o777).toBe(existingMode);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "writeFilesAtomically preserves POSIX permissions on disk while keeping write journals 0600",
  () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "atomic-posix-mode-"));
    try {
      const targetA = path.join(tmp, "a.json");
      const targetB = path.join(tmp, "b.json");
      const targetNew = path.join(tmp, "new.json");
      const journalPath = path.join(tmp, ".write-journal.json");
      writeFileSync(targetA, '{"a":0}\n');
      writeFileSync(targetB, '{"b":0}\n');
      chmodSync(targetA, 0o644);
      chmodSync(targetB, 0o640);

      let journalModeSeen: number | null = null;
      writeFilesAtomically(
        [
          { path: targetA, content: '{"a":1}\n' },
          { path: targetB, content: '{"b":1}\n' },
          { path: targetNew, content: '{"new":1}\n' },
        ],
        journalPath,
        {
          syncDir: (dirPath) => {
            syncDirectory(dirPath);
            if (journalModeSeen === null && existsSync(journalPath)) {
              journalModeSeen = statSync(journalPath).mode & 0o777;
            }
          },
        },
      );
      expect(journalModeSeen).toBe(0o600);
      expect(statSync(targetA).mode & 0o777).toBe(0o644);
      expect(statSync(targetB).mode & 0o777).toBe(0o640);
      expect(statSync(targetNew).mode & 0o777).toBe(0o644);

      let renameCalls = 0;
      const publishWithSecondTargetFailure = () =>
        writeFilesAtomically(
          [
            { path: targetA, content: '{"a":2}\n' },
            { path: targetB, content: '{"b":2}\n' },
          ],
          journalPath,
          {
            renameFile: (from, to) => {
              renameCalls += 1;
              if (path.resolve(String(to)) === path.resolve(targetB)) {
                const err = new Error("EIO: posix rollback") as NodeJS.ErrnoException;
                err.code = "EIO";
                throw err;
              }
              renameSync(from, to);
            },
          },
        );

      chmodSync(targetB, 0o040);
      expect(publishWithSecondTargetFailure).toThrow(/^REBUILD_TARGET_NOT_OWNER_READABLE$/);
      expect(renameCalls).toBe(0);
      expect(readdirSync(tmp).sort()).toEqual(["a.json", "b.json", "new.json"]);
      expect(statSync(targetB).mode & 0o777).toBe(0o040);
      chmodSync(targetB, 0o640);
      expect(readFileSync(targetA, "utf8")).toBe('{"a":1}\n');
      expect(readFileSync(targetB, "utf8")).toBe('{"b":1}\n');

      expect(publishWithSecondTargetFailure).toThrow("EIO");
      expect(readFileSync(targetA, "utf8")).toBe('{"a":1}\n');
      expect(statSync(targetA).mode & 0o777).toBe(0o644);
      expect(statSync(targetB).mode & 0o777).toBe(0o640);

      writeFileSync(
        journalPath,
        `${JSON.stringify({
          version: 1,
          targets: [
            {
              targetPath: targetA,
              tmpPath: `${targetA}.tmp.99999.0`,
              backupBase64: Buffer.from('{"a":1}\n').toString("base64"),
            },
            {
              targetPath: targetB,
              tmpPath: `${targetB}.tmp.99999.1`,
              backupBase64: Buffer.from('{"b":1}\n').toString("base64"),
              backupMode: 0o640,
            },
          ],
        })}\n`,
      );
      expect(recoverWriteJournal(journalPath, new Set([targetA, targetB]))).toBe(true);
      expect(statSync(targetA).mode & 0o777).toBe(0o644);
      expect(statSync(targetB).mode & 0o777).toBe(0o640);

      const beforeDeletion = readFileSync(targetB);
      const pendingDeletion = stageCandidateJournal(targetB, null, null, beforeDeletion);
      chmodSync(targetB, 0o200);
      expect(() =>
        recoverWriteJournal(pendingDeletion.candidateJournal, new Set([targetB]), {
          skipMatchingRestores: true,
        }),
      ).toThrow(/^REBUILD_WRITE_JOURNAL_UNTRUSTED$/);
      expect(statSync(targetB).mode & 0o777).toBe(0o200);
      expect(readFileSync(pendingDeletion.candidateJournal, "utf8")).toBe(
        pendingDeletion.journalText,
      );
      expect(readFileSync(pendingDeletion.stagedCandidate).equals(beforeDeletion)).toBe(true);
      chmodSync(targetB, 0o640);
      expect(readFileSync(targetB).equals(beforeDeletion)).toBe(true);
      rmSync(pendingDeletion.candidateJournal);
      rmSync(pendingDeletion.stagedCandidate);

      chmodSync(targetA, 0o400);
      expect(() =>
        writeFilesAtomically([{ path: targetA, content: "pending" }], journalPath, {
          preserveTargetModes: true,
          renameFile(from, to) {
            if (String(to) === journalPath) return renameSync(from, to);
            rmSync(targetA);
            throw new Error("TARGET_LOST");
          },
        }),
      ).toThrow("TARGET_LOST");
      expect(statSync(targetA).mode & 0o777).toBe(0o400);
      expect(readFileSync(targetA, "utf8")).toBe('{"a":1}\n');
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test("staging exhaustion keeps all originals without allocating any restore files", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "staging-space-"));
  try {
    const journal = path.join(tmp, "transaction.json");
    const targets = ["package", "companion", "manifest"].map((name) => ({
      path: path.join(tmp, name),
      content: "new",
    }));
    for (const target of targets) writeFileSync(target.path, "old");
    for (const failAt of [1, 2, 3]) {
      let writes = 0;
      expect(() =>
        writeFilesAtomically(targets, journal, {
          fchmodFd(fd, mode) {
            if (existsSync(journal) && ++writes >= failAt) throw new Error("STAGING_ENOSPC");
            fchmodSync(fd, mode);
          },
        }),
      ).toThrow(/^STAGING_ENOSPC$/);
      expect(writes).toBe(failAt);
      expect(readdirSync(tmp).sort()).toEqual(["companion", "manifest", "package"]);
      for (const target of targets) expect(readFileSync(target.path, "utf8")).toBe("old");
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing-target recovery fits a single backup and resumes after directory sync failure", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "restore-space-"));
  try {
    const journal = path.join(tmp, "transaction.json");
    const target = path.join(tmp, "package");
    const contents = Buffer.alloc(256 * 1024, 42);
    const text = JSON.stringify({
      version: 1,
      targets: [
        {
          targetPath: target,
          tmpPath: target + ".tmp.23.0",
          backupBase64: contents.toString("base64"),
          backupMode: process.platform === "win32" ? 0o666 : 0o644,
        },
      ],
    });
    writeFileSync(journal, text, { mode: PRIVATE_FILE_MODE });
    let written = 0;
    const restore = () =>
      recoverWriteJournal(journal, new Set([target]), {
        preserveTargetModes: true,
        fchmodFd(fd, mode) {
          written += fstatSync(fd).size;
          if (written > contents.length * 1.1) throw new Error("ENOSPC");
          fchmodSync(fd, mode);
        },
        syncDir(dir) {
          if (existsSync(target) && existsSync(journal) && interrupt)
            throw new Error("INTERRUPTED");
          syncDirectory(dir);
        },
      });
    let interrupt = true;
    expect(restore).toThrow(/^INTERRUPTED$/);
    expect(readFileSync(journal, "utf8") === text).toBe(true);
    expect(statSync(target).mode & 0o777).toBe(statSync(journal).mode & 0o777);
    expect(readFileSync(target).equals(contents)).toBe(true);
    interrupt = false;
    expect(restore()).toBe(true);
    expect(written).toBe(contents.length);
    expect(readdirSync(tmp)).toEqual(["package"]);
    expect(readFileSync(target).equals(contents)).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rollback reclaims every staged file before restoring interrupted publication", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "rebuild-staging-space-"));
  try {
    const journal = path.join(tmp, "journal.json");
    const names = ["package", "companion", "manifest"];
    const targets = names.map((name) => ({ path: path.join(tmp, name), content: "staged" }));
    const orphanRestore = `${targets[0]!.path}.restore.4242.0.abcdef012345`;
    const siblings = [path.join(tmp, "other.restore.4242.0.abcdef012345"), `${orphanRestore}.keep`];
    for (const target of targets) writeFileSync(target.path, "original");
    const stagedCount = () => readdirSync(tmp).filter((name) => name.includes(".tmp.")).length;
    let stagedAtAbort = 0;
    let restored = 0;
    expect(() =>
      writeFilesAtomically(targets, journal, {
        renameFile: (from, to) => {
          if (String(to) === journal) return renameSync(from, to);
          stagedAtAbort = stagedCount();
          writeFileSync(orphanRestore, Buffer.alloc(1024 * 1024, 1));
          for (const sibling of siblings) writeFileSync(sibling, "keep");
          throw new Error("PUBLISH_INTERRUPTED");
        },
        fchmodFd: (fd, mode) => {
          if (stagedAtAbort > 0) {
            if (stagedCount() > 0) throw new Error("ENOSPC");
            if (existsSync(orphanRestore)) throw new Error("ENOSPC");
            for (const sibling of siblings) expect(readFileSync(sibling, "utf8")).toBe("keep");
            expect(existsSync(journal)).toBe(true);
            restored += 1;
          }
          fchmodSync(fd, mode);
        },
      }),
    ).toThrow("PUBLISH_INTERRUPTED");
    expect(stagedAtAbort).toBe(targets.length);
    expect(restored).toBe(targets.length);
    expect(existsSync(orphanRestore)).toBe(false);
    for (const sibling of siblings) {
      expect(readFileSync(sibling, "utf8")).toBe("keep");
      rmSync(sibling);
    }
    expect(readdirSync(tmp).sort()).toEqual([...names].sort());
    for (const target of targets) expect(readFileSync(target.path, "utf8")).toBe("original");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("recoverWriteJournal restores interrupted multi-file commits before rebuildHome300m reads mixed state", async () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-journal-recovery-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const journalPath = path.join(tmp, "pipeline/data/home-300m/.rebuild-write-journal.json");
    const outsidePath = path.join(tmp, "outside.txt");
    const badJournalPath = path.join(tmp, "bad-journal.json");
    writeFileSync(badJournalPath, "{not-valid-json");
    expect(() => recoverWriteJournal(badJournalPath, new Set([pkgPath]))).toThrow(
      "REBUILD_WRITE_JOURNAL_INVALID",
    );

    writeFileSync(outsidePath, "keep-me\n");
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: outsidePath,
            tmpPath: `${outsidePath}.tmp.1.0`,
            backupBase64: Buffer.from("overwritten\n").toString("base64"),
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_PATH_FORBIDDEN");
    expect(readFileSync(outsidePath, "utf8")).toBe("keep-me\n");

    const origManifest = readFileSync(manifestPath, "utf8");
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: manifestPath,
            backupBase64: null,
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_TMP_INVALID");
    expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);

    for (const badMode of [-1, 0o1000, "0644"] as const) {
      writeFileSync(
        badJournalPath,
        `${JSON.stringify({
          version: 1,
          targets: [
            {
              targetPath: pkgPath,
              tmpPath: `${pkgPath}.tmp.1.0`,
              backupBase64: Buffer.from("x").toString("base64"),
              backupMode: badMode,
            },
          ],
        })}\n`,
      );
      expect(() => recoverWriteJournal(badJournalPath, new Set([pkgPath]))).toThrow(
        "REBUILD_WRITE_JOURNAL_INVALID",
      );
    }
    writeFileSync(
      badJournalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: `${pkgPath}.tmp.1.0`,
            backupBase64: null,
            backupMode: 0o644,
          },
        ],
      })}\n`,
    );
    expect(() => recoverWriteJournal(badJournalPath, new Set([pkgPath]))).toThrow(
      "REBUILD_WRITE_JOURNAL_INVALID",
    );

    const strayTmpPath = `${pkgPath}.tmp.99999.0`;
    const origPkg = readFileSync(pkgPath, "utf8");
    const origGeoref = readFileSync(georefPath, "utf8");

    // First verify recoverWriteJournal directly restores both backups and cleans stray temp/journal artifacts without regenerating output.
    writeFileSync(pkgPath, '{"corruptedHalfWrite":true}\n');
    writeFileSync(georefPath, '{"corruptedGeoref":true}\n');
    writeFileSync(strayTmpPath, "orphaned-temp-bytes");
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: strayTmpPath,
            backupBase64: Buffer.from(origPkg).toString("base64"),
            backupMode: 0o640,
          },
          {
            targetPath: georefPath,
            tmpPath: `${georefPath}.tmp.99999.1`,
            backupBase64: Buffer.from(origGeoref).toString("base64"),
          },
        ],
      })}\n`,
    );
    const recoveredModes: number[] = [];
    expect(
      recoverWriteJournal(journalPath, new Set([pkgPath, georefPath]), {
        fchmodFd: (fd, fileMode) => {
          recoveredModes.push(fileMode);
          fchmodSync(fd, fileMode);
        },
      }),
    ).toBe(true);
    expect(recoveredModes).toEqual([DEFAULT_PUBLISHED_FILE_MODE, 0o640]);
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(strayTmpPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    expect(readFileSync(georefPath, "utf8") === origGeoref).toBe(true);

    // Next force rebuildHome300m to fail at manifest check AFTER recovering the journal, proving pkgPath was restored by recovery rather than regenerated.
    const parsedOrigManifest = JSON.parse(origManifest) as { packageSha256: string };
    writeFileSync(
      manifestPath,
      `${JSON.stringify({ ...parsedOrigManifest, roads: -1 }, null, 2)}\n`,
    );
    writeFileSync(pkgPath, '{"corruptedHalfWrite":true}\n');
    writeFileSync(strayTmpPath, "orphaned-temp-bytes");
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: strayTmpPath,
            backupBase64: Buffer.from(origPkg).toString("base64"),
          },
          {
            targetPath: georefPath,
            tmpPath: `${georefPath}.tmp.99999.1`,
            backupBase64: Buffer.from(origGeoref).toString("base64"),
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_MANIFEST_SUMMARY_MISMATCH");
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(strayTmpPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    expect(readFileSync(georefPath, "utf8") === origGeoref).toBe(true);

    writeFileSync(manifestPath, origManifest);
    const summary = rebuildHome300m({ rootDir: tmp });
    expect(summary.packageSha256).toBe(
      createHash("sha256")
        .update(JSON.stringify(JSON.parse(origPkg)))
        .digest("hex"),
    );

    // Active child-process kernel lock must block concurrent rebuilds before touching journal/temp files, then release immediately upon abrupt kill.
    const lockPath = path.join(tmp, "pipeline/cache/home-300m-rebuild.lock.sqlite");
    mkdirSync(path.dirname(lockPath), { recursive: true });
    writeFileSync(pkgPath, '{"inFlightWrite":true}\n');
    writeFileSync(strayTmpPath, "active-staged-bytes");
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: strayTmpPath,
            backupBase64: Buffer.from(origPkg).toString("base64"),
          },
        ],
      })}\n`,
    );

    const holderScript =
      'const { Database } = require("bun:sqlite"); const d = new Database(process.argv[1], { create: true }); d.exec("PRAGMA busy_timeout = 0;"); d.exec("BEGIN EXCLUSIVE;"); process.stdout.write("LOCKED\\n"); setInterval(() => {}, 10000);';
    const child = spawn(process.execPath, ["-e", holderScript, lockPath], {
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

      expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_LOCK_BUSY");
      expect(() => rebuildHome300m({ rootDir: tmp, writeCandidates: true })).toThrow(
        "REBUILD_LOCK_BUSY",
      );
      expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
        "REBUILD_LOCK_BUSY",
      );
      expect(existsSync(lockPath)).toBe(true);
      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(strayTmpPath)).toBe(true);
      expect(readFileSync(pkgPath, "utf8")).toBe('{"inFlightWrite":true}\n');

      const exitPromise = once(child, "exit");
      child.kill("SIGKILL");
      await exitPromise;
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exitPromise = once(child, "exit");
        child.kill("SIGKILL");
        await exitPromise;
      }
    }

    const unlockedSummary = rebuildHome300m({ rootDir: tmp });
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(strayTmpPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    expect(unlockedSummary.packageSha256).toBe(summary.packageSha256);

    // Non-file lock path must fail closed rather than silently deleting it.
    rmSync(lockPath, { force: true });
    mkdirSync(lockPath);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_LOCK_INVALID");
    rmSync(lockPath, { recursive: true, force: true });

    // writeExclusiveTempFile must fail EEXIST without truncating an existing file
    const protectedFile = path.join(tmp, "existing-sentinel.txt");
    writeFileSync(protectedFile, "do-not-truncate");
    expect(() => writeExclusiveTempFile(protectedFile, "overwritten")).toThrow();
    expect(readFileSync(protectedFile, "utf8")).toBe("do-not-truncate");

    // Mid-staging failure (journal already committed before target temp staging completes) must leave zero temp/journal files.
    const stageAbortDir = path.join(tmp, "stage-abort");
    mkdirSync(stageAbortDir, { recursive: true });
    const stageTargetA = path.join(stageAbortDir, "a.json");
    const stageTargetB = path.join(stageAbortDir, "b.json");
    const stageJournal = path.join(stageAbortDir, ".rebuild-write-journal.json");
    writeFileSync(stageTargetA, '{"a":1}\n');
    writeFileSync(stageTargetB, '{"b":1}\n');
    let stagingSyncSawJournal = false;
    expect(() =>
      writeFilesAtomically(
        [
          { path: stageTargetA, content: '{"a":2}\n' },
          { path: stageTargetB, content: '{"b":2}\n' },
        ],
        stageJournal,
        {
          syncDir: (dirPath) => {
            if (existsSync(stageJournal) && readFileSync(stageTargetA, "utf8") === '{"a":1}\n') {
              stagingSyncSawJournal = dirPath === stageAbortDir;
              const err = new Error("EIO: abort before target staging") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
          },
        },
      ),
    ).toThrow("EIO");
    expect(stagingSyncSawJournal).toBe(true);
    expect(existsSync(stageJournal)).toBe(false);
    expect(readdirSync(stageAbortDir).some((entry) => entry.includes(".tmp."))).toBe(false);
    expect(readFileSync(stageTargetA, "utf8")).toBe('{"a":1}\n');
    expect(readFileSync(stageTargetB, "utf8")).toBe('{"b":1}\n');

    // Orphaned pre-journal staging/restore/journal temps left by a killed process must be swept by rebuildHome300m/recoverWriteJournal without touching unrelated sibling temps.
    const orphanPkgTmp = `${pkgPath}.tmp.88888.0.abcdef012345`;
    const orphanPkgRestore = `${pkgPath}.restore.88888.0.abcdef012345`;
    const orphanJournalTmp = `${journalPath}.tmp.88888.abcdef012345`;
    const unrelatedOutsideTmp = `${outsidePath}.tmp.88888.0.abcdef012345`;
    const pinBase = path.join(path.dirname(lockPath), "home-300m-manifest-recovery-pin.json");
    const orphanPinTmp = `${pinBase}.tmp.88888.abcdef012345`;
    const unrelatedCacheTmp = `${pinBase}.tmp.keep`;
    writeFileSync(orphanPinTmp, "incomplete");
    writeFileSync(unrelatedCacheTmp, "preserve");
    writeFileSync(orphanPkgTmp, "killed-staging-temp");
    writeFileSync(orphanPkgRestore, "killed-restore-temp");
    writeFileSync(orphanJournalTmp, "killed-journal-temp");
    writeFileSync(unrelatedOutsideTmp, "keep-unrelated-temp");

    const cleanedSummary = rebuildHome300m({ rootDir: tmp });
    expect(cleanedSummary.packageSha256).toBe(summary.packageSha256);
    expect(existsSync(orphanPkgTmp)).toBe(false);
    expect(existsSync(orphanPkgRestore)).toBe(false);
    expect(existsSync(orphanJournalTmp)).toBe(false);
    expect(existsSync(orphanPinTmp)).toBe(false);
    expect(readFileSync(unrelatedCacheTmp, "utf8")).toBe("preserve");
    expect(readFileSync(unrelatedOutsideTmp, "utf8")).toBe("keep-unrelated-temp");
    expect(recoverWriteJournal(journalPath, new Set([pkgPath, georefPath, manifestPath]))).toBe(
      false,
    );
    writeFileSync(orphanPkgTmp, "second-killed-staging-temp");
    expect(recoverWriteJournal(journalPath, new Set([pkgPath, georefPath, manifestPath]))).toBe(
      true,
    );
    expect(existsSync(orphanPkgTmp)).toBe(false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("withRebuildLock holds asynchronous writers through fulfillment and rejection", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "rebuild-async-lock-"));
  try {
    const lockPath = path.join(tmp, "writer.sqlite");
    const nextWriter = () => withRebuildLock(lockPath, () => "next");
    for (const fail of [false, true]) {
      const failure = new Error("writer interrupted");
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const pending = withRebuildLock(lockPath, async () => {
        await gate;
        if (fail) throw failure;
        return "complete";
      });
      try {
        expect(nextWriter).toThrow("REBUILD_LOCK_BUSY");
      } finally {
        resume();
        const outcome = await pending.catch((error: unknown) => error);
        expect(outcome).toBe(fail ? failure : "complete");
      }
      expect(nextWriter()).toBe("next");
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("generateValidatedCandidateRules unwinds lower-priority winners instead of forming suppression chains", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const enrichment = JSON.parse(
    readFileSync(path.join(repoRoot, "src/world/data/homeNeighborhood.enrichment.json"), "utf8"),
  ) as EnrichmentLayer;
  const box = (
    id: string,
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    source: "osm" | "overture",
  ): Building => ({
    localId: id,
    geometry: {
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
    },
    footprintKind: "footprint",
    wallHeight: 0,
    roofType: "unknown",
    provenance: { source, quality: "source_only" },
  });
  const mkWorld = (
    revision: string,
    source: "osm" | "overture",
    buildings: Building[],
  ): WorldData => ({
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: revision,
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: true,
      chunks: [],
      assetHashes: {},
      licences: ["ODbL-1.0"],
      coverage: { quality: "source_only", sourceCount: 1 },
    },
    roads: [],
    lots: [],
    buildings,
  });

  // Pass 0: X (tier 0) auto-suppresses A (tier 1) via high reciprocal IoU while same-source Y->X and B->C are drafted.
  // Pass 1: X is removed so A reappears and outranks+overlaps B (an existing winner). Generator must unwind B->C cleanly.
  const bY = box("osm-y", 0, 0, 14.5, 10, "osm");
  const bX = box("osm-x", 14, 0, 24, 10, "osm");
  const bA = box("ovt-a", 15, 0.1, 24.9, 9.9, "overture");
  const bB = box("ovt-b", 24.5, 0, 32, 10, "overture");
  const bC = box("ovt-c", 31, 0, 37, 10, "overture");

  const tierWorlds = [
    mkWorld("osm-tier", "osm", [bY, bX]),
    mkWorld("ovt-tier", "overture", [bA, bB, bC]),
  ];
  const rules = generateValidatedCandidateRules(tierWorlds, enrichment);
  const check = conflateWorlds(tierWorlds, rules, { autoResolveReciprocal: true });
  expect(check.report.unresolved).toHaveLength(0);
  expect(
    rules.some((r) => r.primaryBuildingId === "osm-y" && r.duplicateBuildingId === "osm-x"),
  ).toBe(true);
  expect(
    rules.some((r) => r.primaryBuildingId === "ovt-a" && r.duplicateBuildingId === "ovt-b"),
  ).toBe(true);
  expect(rules.some((r) => r.primaryBuildingId === "ovt-b")).toBe(false);

  // Two unknown-height same-source buildings overlapping by 0.10 m both inset by 0.08 m (0.06 m rendered gap).
  const grazeA = box("osm-graze-a", 0, 0, 10, 10, "osm");
  const grazeB = box("osm-graze-b", 9.9, 0, 19.9, 10, "osm");
  const grazeRules = generateValidatedCandidateRules(
    [mkWorld("osm-graze", "osm", [grazeA, grazeB])],
    enrichment,
  );
  expect(grazeRules).toHaveLength(1);
  expect(grazeRules[0]).toMatchObject({
    primaryBuildingId: "osm-graze-a",
    duplicateBuildingId: "osm-graze-b",
    action: "keep-both",
  });
});

test("buildRoadStrips splits folded tight-bend quads into simple triangles for accurate intrusion checks", () => {
  const tightBend = {
    localId: "tight-u-bend",
    polylineENU: [
      [0, -10] as [number, number],
      [0, 0] as [number, number],
      [1, 0] as [number, number],
      [1, -10] as [number, number],
    ],
    connectorIds: [],
    roadClass: "residential" as const,
    carriagewayWidth: 8,
    elevationLayer: 0,
    structure: "surface" as const,
    direction: "both" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  };
  const strips = buildRoadStrips([tightBend]);
  expect(strips.length).toBeGreaterThanOrEqual(4);
  for (const strip of strips) {
    expect(isSimpleRing(strip.polygon.coordinates[0]!)).toBe(true);
    expect(strip.triangles.length).toBeGreaterThan(0);
  }
  const mkBox = (id: string, cx: number, cz: number, half = 0.4) => ({
    localId: id,
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [cx - half, cz - half] as [number, number],
          [cx + half, cz - half] as [number, number],
          [cx + half, cz + half] as [number, number],
          [cx - half, cz + half] as [number, number],
          [cx - half, cz - half] as [number, number],
        ],
      ],
    },
    footprintKind: "footprint" as const,
    wallHeight: 6,
    roofType: "flat" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  });

  const lowerLobeHit = measureRoadIntrusion(mkBox("in-lower-lobe", 0.5, -2.5), strips);
  expect(lowerLobeHit.centroidInside).toBe(true);
  expect(lowerLobeHit.totalOverlapArea).toBeGreaterThan(0);

  const splitTriangleStrips = strips.filter((s) => s.polygon.coordinates[0]!.length === 4);
  expect(splitTriangleStrips.length).toBeGreaterThanOrEqual(2);
  const exteriorPocket = measureRoadIntrusion(
    mkBox("in-exterior-pocket", 4.5, 0, 0.2),
    splitTriangleStrips,
  );
  expect(exteriorPocket.centroidInside).toBe(false);

  const outsideBend = measureRoadIntrusion(mkBox("outside-u-bend", 5.5, 0, 0.2), strips);
  expect(outsideBend.centroidInside).toBe(false);

  const concaveRoadPts: [number, number][] = [
    [9.801, -1.987],
    [0, 0],
    [3, 0],
    [2.5, 0.05],
  ];
  const concaveStrips = buildRoadStrips([
    {
      ...tightBend,
      localId: "concave-u-bend",
      polylineENU: concaveRoadPts,
      carriagewayWidth: 2,
    },
  ]);
  const middleConcaveStrip = concaveStrips[1]!;
  const concaveRing = middleConcaveStrip.polygon.coordinates[0]!;
  expect(concaveRing).toHaveLength(5);
  const exteriorDiagMidX = (concaveRing[0]![0] + concaveRing[2]![0]) / 2;
  const exteriorDiagMidZ = (concaveRing[0]![1] + concaveRing[2]![1]) / 2;
  const diagOutsideHit = measureRoadIntrusion(
    mkBox("concave-exterior-diag", exteriorDiagMidX, exteriorDiagMidZ, 0.005),
    concaveStrips,
  );
  expect(diagOutsideHit.centroidInside).toBe(false);
  expect(diagOutsideHit.totalOverlapArea).toBe(0);
  const interiorConcaveHit = measureRoadIntrusion(
    mkBox("concave-interior", 1.5, 0, 0.1),
    concaveStrips,
  );
  expect(interiorConcaveHit.centroidInside).toBe(true);
  expect(interiorConcaveHit.totalOverlapArea).toBeGreaterThan(0);
});

test("buildRoadStrips retains isolated corner hulls for inferred viaducts while clearing high spans", () => {
  const mkViaductArm = (
    id: string,
    coords: [[number, number], [number, number]],
    structure?: "bridge",
    baseElevation = 20,
  ) => ({
    localId: id,
    polylineENU: coords,
    connectorIds: [],
    roadClass: "primary" as const,
    carriagewayWidth: 10,
    elevationLayer: 1,
    baseElevation,
    ...(structure ? { structure } : {}),
    direction: "both" as const,
    surface: "asphalt" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  });
  const inferredHighStrips = buildRoadStrips([
    mkViaductArm("arm-a", [
      [-20, 0],
      [0, 0],
    ]),
    mkViaductArm("arm-b", [
      [0, 0],
      [0, 20],
    ]),
  ]);
  const inferredLowStrips = buildRoadStrips([
    mkViaductArm(
      "arm-a",
      [
        [-20, 0],
        [0, 0],
      ],
      undefined,
      6,
    ),
    mkViaductArm(
      "arm-b",
      [
        [0, 0],
        [0, 20],
      ],
      undefined,
      6,
    ),
  ]);
  const explicitHighStrips = buildRoadStrips([
    mkViaductArm(
      "arm-a",
      [
        [-20, 0],
        [0, 0],
      ],
      "bridge",
    ),
    mkViaductArm(
      "arm-b",
      [
        [0, 0],
        [0, 20],
      ],
      "bridge",
    ),
  ]);
  expect(inferredHighStrips).toHaveLength(3);
  expect(inferredLowStrips).toHaveLength(3);
  expect(explicitHighStrips).toHaveLength(2);
  expect(inferredHighStrips.every((s) => s.structure === "bridge" && s.deckY === 20)).toBe(true);
  expect(inferredLowStrips.every((s) => s.structure === "bridge" && s.deckY === 6)).toBe(true);
  expect(explicitHighStrips.every((s) => s.structure === "bridge" && s.deckY === 20)).toBe(true);

  const surfaceArms = [
    {
      ...mkViaductArm("surf-a", [
        [-20, 0],
        [0, 0],
      ]),
      elevationLayer: 0,
      baseElevation: 0.02,
      structure: "surface" as const,
    },
    {
      ...mkViaductArm("surf-b", [
        [0, 0],
        [0, 20],
      ]),
      elevationLayer: 0,
      baseElevation: 0.02,
      structure: "surface" as const,
    },
  ];
  expect(buildRoadStrips(surfaceArms).length).toBe(3);

  const outerCornerBuilding = {
    localId: "ground-building-under-viaduct-outer-corner",
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [0.7, -1.7] as [number, number],
          [1.7, -1.7] as [number, number],
          [1.7, -0.7] as [number, number],
          [0.7, -0.7] as [number, number],
          [0.7, -1.7] as [number, number],
        ],
      ],
    },
    footprintKind: "footprint" as const,
    wallHeight: 8,
    roofType: "unknown" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  };
  expect(measureRoadIntrusion(outerCornerBuilding, inferredHighStrips).totalOverlapArea).toBe(0);
  expect(measureRoadIntrusion(outerCornerBuilding, explicitHighStrips).totalOverlapArea).toBe(0);
  expect(
    measureRoadIntrusion(outerCornerBuilding, inferredLowStrips).totalOverlapArea,
  ).toBeGreaterThan(0);
});

test("rebuildHome300m allows refreshing candidates on unpinned inputs without mutating canonical package or pins", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-refresh-candidates-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    expect(() => rebuildHome300m({ allowUnpinnedInputs: true, rootDir: tmp })).toThrow(
      "REBUILD_ALLOW_UNPINNED_REQUIRES_CANDIDATES",
    );

    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");
    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const candidatesPath = path.join(
      tmp,
      "pipeline/data/home-300m/conflation-rules.candidates.json",
    );

    const beforePkg = readFileSync(pkgPath, "utf8");
    const beforeGeoref = readFileSync(georefPath, "utf8");
    const beforeManifest = readFileSync(manifestPath, "utf8");
    const origRulesText = readFileSync(rulesPath, "utf8");

    // Mutating or removing conflation-rules.json must fail except in writeCandidates + allowUnpinnedInputs mode
    writeFileSync(rulesPath, "[]\n");
    expect(() => rebuildHome300m({ writeCandidates: true, rootDir: tmp })).toThrow(
      "REBUILD_INPUT_HASH_MISMATCH:conflationRulesSha256",
    );
    rmSync(rulesPath);
    expect(() => rebuildHome300m({ writeCandidates: true, rootDir: tmp })).toThrow(
      "REBUILD_CONFLATION_RULES_MISSING",
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_CONFLATION_RULES_MISSING");
    expect(() => rebuildHome300m({ updateManifest: true, rootDir: tmp })).toThrow(
      "REBUILD_CONFLATION_RULES_MISSING",
    );
    const unpinnedMissingRules = candidatesSummary(
      rebuildHome300m({
        writeCandidates: true,
        allowUnpinnedInputs: true,
        rootDir: tmp,
      }),
    );
    expect(unpinnedMissingRules.mode).toBe("write-candidates");
    writeFileSync(rulesPath, origRulesText);

    // Mutate an input snapshot without changing pinned manifest hashes
    const msDoc = JSON.parse(readSourceFixture(msPath)) as { features: unknown[] };
    writeSourceFixture(msPath, `${JSON.stringify(msDoc, null, 2)}\n`);

    expect(() => rebuildHome300m({ writeCandidates: true, rootDir: tmp })).toThrow(
      "REBUILD_INPUT_HASH_MISMATCH:overtureMsSha256",
    );

    const refreshed = candidatesSummary(
      rebuildHome300m({
        writeCandidates: true,
        allowUnpinnedInputs: true,
        rootDir: tmp,
      }),
    );
    expect(refreshed.mode).toBe("write-candidates");
    expect(existsSync(candidatesPath)).toBe(true);
    expect(readFileSync(pkgPath, "utf8")).toBe(beforePkg);
    expect(readFileSync(georefPath, "utf8") === beforeGeoref).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(beforeManifest);

    rmSync(manifestPath);
    expect(() => rebuildHome300m({ writeCandidates: true, rootDir: tmp })).toThrow(
      "REBUILD_MANIFEST_MISSING",
    );
    const unpinnedWithoutManifest = candidatesSummary(
      rebuildHome300m({
        writeCandidates: true,
        allowUnpinnedInputs: true,
        rootDir: tmp,
      }),
    );
    expect(unpinnedWithoutManifest.mode).toBe("write-candidates");
    expect(readFileSync(pkgPath, "utf8")).toBe(beforePkg);
    expect(readFileSync(georefPath, "utf8") === beforeGeoref).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("syncDirectory propagates permission and descriptor errors while tolerating OS-specific unsupported directory sync", () => {
  const mkErrno = (code: string) => {
    const err = new Error(`${code}: simulated failure`) as NodeJS.ErrnoException;
    err.code = code;
    return err;
  };
  let closed = 0;

  for (const code of ["EACCES", "EPERM"] as const) {
    expect(() =>
      syncDirectory("/tmp/dir", {
        platform: "linux",
        openDir: () => {
          throw mkErrno(code);
        },
        closeFd: () => {
          closed += 1;
        },
      }),
    ).toThrow(code);
  }

  for (const code of ["EACCES", "EPERM", "EBADF", "EIO"] as const) {
    closed = 0;
    expect(() =>
      syncDirectory("/tmp/dir", {
        platform: "linux",
        openDir: () => 42,
        fsyncFd: () => {
          throw mkErrno(code);
        },
        closeFd: () => {
          closed += 1;
        },
      }),
    ).toThrow(code);
    expect(closed).toBe(1);
  }

  for (const code of ["EINVAL", "ENOTSUP", "EROFS"] as const) {
    closed = 0;
    expect(() =>
      syncDirectory("/tmp/dir", {
        platform: "linux",
        openDir: () => 42,
        fsyncFd: () => {
          throw mkErrno(code);
        },
        closeFd: () => {
          closed += 1;
        },
      }),
    ).not.toThrow();
    expect(closed).toBe(1);
  }

  for (const code of ["EACCES", "EPERM"] as const) {
    expect(() =>
      syncDirectory("C:\\tmp\\dir", {
        platform: "win32",
        openDir: () => {
          throw mkErrno(code);
        },
      }),
    ).toThrow(code);
  }
  for (const code of ["EACCES", "EBADF"] as const) {
    closed = 0;
    expect(() =>
      syncDirectory("C:\\tmp\\dir", {
        platform: "win32",
        openDir: () => 42,
        fsyncFd: () => {
          throw mkErrno(code);
        },
        closeFd: () => {
          closed += 1;
        },
      }),
    ).toThrow(code);
    expect(closed).toBe(1);
  }
  closed = 0;
  expect(() =>
    syncDirectory("C:\\tmp\\dir", {
      platform: "win32",
      openDir: () => {
        throw mkErrno("EISDIR");
      },
      closeFd: () => {
        closed += 1;
      },
    }),
  ).not.toThrow();
  expect(closed).toBe(0);
  expect(() =>
    syncDirectory("C:\\tmp\\dir", {
      platform: "win32",
      openDir: () => 42,
      fsyncFd: () => {
        throw mkErrno("EPERM");
      },
      closeFd: () => {
        closed += 1;
      },
    }),
  ).not.toThrow();
  expect(closed).toBe(1);

  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-sync-eacces-"));
  try {
    const targetFile = path.join(tmp, "out.json");
    const journalPath = path.join(tmp, ".write-journal.json");
    writeFileSync(targetFile, '{"v":0}\n');

    expect(() =>
      writeFilesAtomically([{ path: targetFile, content: '{"v":1}\n' }], journalPath, {
        syncDir: (dirPath) => {
          if (existsSync(journalPath) && readFileSync(targetFile, "utf8") === '{"v":1}\n') {
            syncDirectory(dirPath, {
              platform: "linux",
              openDir: () => {
                throw mkErrno("EACCES");
              },
            });
          }
        },
      }),
    ).toThrow("EACCES");
    expect(readFileSync(targetFile, "utf8")).toBe('{"v":0}\n');
    expect(existsSync(journalPath)).toBe(false);

    expect(() =>
      writeFilesAtomically([{ path: targetFile, content: '{"v":2}\n' }], journalPath, {
        syncDir: (dirPath) => {
          if (!existsSync(journalPath) && readFileSync(targetFile, "utf8") === '{"v":2}\n') {
            syncDirectory(dirPath, {
              platform: "linux",
              openDir: () => 7,
              fsyncFd: () => {
                throw mkErrno("EACCES");
              },
              closeFd: () => {},
            });
          }
        },
      }),
    ).toThrow("REBUILD_POST_COMMIT_SYNC_FAILED");
    expect(readFileSync(targetFile, "utf8")).toBe('{"v":2}\n');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rebuildHome300m derives Overture release provenance from pinned input headers and rejects release drift", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-release-provenance-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const gobPath = path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");

    const msDoc = JSON.parse(readSourceFixture(msPath)) as {
      type: string;
      release?: string;
      licence?: string;
      features: unknown[];
    };
    const gobDoc = JSON.parse(readSourceFixture(gobPath)) as {
      type: string;
      release?: string;
      licence?: string;
      minConfidence?: number;
      features: unknown[];
    };

    for (const [file, wrongDataset] of [
      [msPath, "Google Open Buildings"],
      [gobPath, "Microsoft ML Buildings"],
    ] as const) {
      const original = readSourceFixture(file);
      const snapshot = JSON.parse(original) as {
        features: { properties: Record<string, unknown> }[];
      };
      const feature = snapshot.features.at(-1);
      if (!feature) throw new Error("Expected a populated source fixture");
      feature.properties["primary_dataset"] = wrongDataset;
      writeSourceFixture(file, JSON.stringify(snapshot));
      expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("dataset mismatch");
      writeSourceFixture(file, original);
    }

    msDoc.release = "2027-01-15.0";
    gobDoc.release = "2027-02-01.0";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    writeSourceFixture(gobPath, JSON.stringify(gobDoc));

    const candidates = candidatesSummary(
      rebuildHome300m({
        rootDir: tmp,
        writeCandidates: true,
        allowUnpinnedInputs: true,
      }),
    );
    writeFileSync(rulesPath, readFileSync(candidates.candidatesPath, "utf8"));

    const summary = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    syncEnrichmentBasePin(tmp, summary.packageSha256);
    expect(summary.inputReleases.overtureMsRelease).toBe("2027-01-15.0");
    expect(summary.inputReleases.openBuildingsRelease).toBe("2027-02-01.0");

    const updatedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      inputReleases?: Record<string, string>;
    };
    expect(updatedManifest.inputReleases?.["overtureMsRelease"]).toBe("2027-01-15.0");
    expect(updatedManifest.inputReleases?.["openBuildingsRelease"]).toBe("2027-02-01.0");

    const rebuiltPkg = parseWorldPackage(readFileSync(pkgPath, "utf8"));
    if (!rebuiltPkg.ok) throw new Error("unexpected parse failure");
    const msSource = rebuiltPkg.world.manifest.sources?.find((s) => s.kind === "overture");
    const gobSource = rebuiltPkg.world.manifest.sources?.find((s) => s.kind === "open_buildings");
    expect(msSource).toMatchObject({
      namespace: "overture-2027-01-15",
      revision: "2027-01-15.0",
      licence: "ODbL-1.0",
    });
    expect(gobSource).toMatchObject({
      namespace: "overture-2027-02-01-open-buildings",
      revision: "2027-02-01.0",
      licence: "CC-BY-4.0",
    });
    const rebuiltOpenBuildings = rebuiltPkg.world.buildings.filter(
      (b) => b.provenance.source === "open_buildings",
    );
    expect(rebuiltOpenBuildings.length).toBeGreaterThan(0);
    expect(rebuiltOpenBuildings.every((b) => b.provenance.sourceRevision === "2027-02-01.0")).toBe(
      true,
    );

    // Pinned rebuild passes when hashes and inputReleases agree, and rejects inputReleases tampering.
    expect(() => rebuildHome300m({ rootDir: tmp })).not.toThrow();
    updatedManifest.inputReleases!["overtureMsRelease"] = "2026-11-18.0";
    writeFileSync(manifestPath, `${JSON.stringify(updatedManifest, null, 2)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow(
      "REBUILD_INPUT_RELEASE_MISMATCH:overtureMsRelease",
    );

    // Missing or mismatched header release/licence rejects loudly during refresh.
    delete msDoc.release;
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_INPUT_RELEASE_MISSING:overtureMs",
    );
    msDoc.release = "2027-01-15.0";
    msDoc.licence = "CC0-1.0";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_INPUT_LICENCE_MISMATCH:overtureMs",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("checks bridge clearance per building part for both surface strips and elevated vehicle lanes", () => {
  const twoWingBridge = {
    localId: "elevated-bridge",
    polylineENU: [[0, -25] as [number, number], [0, 25] as [number, number]],
    connectorIds: [],
    roadClass: "primary" as const,
    carriagewayWidth: 6,
    elevationLayer: 2,
    baseElevation: 9,
    structure: "bridge" as const,
    direction: "both" as const,
    surface: "asphalt" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  };
  const bridgeStrips = buildRoadStrips([twoWingBridge]);
  expect(bridgeStrips.length).toBeGreaterThan(0);

  // Two-wing L/rectangular footprint whose centroid (-1, 0) lies inside the low 3 m wing under the bridge while the 15 m tower is east of the bridge.
  const twoWingBuilding: Building = {
    localId: "two-wing-building",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-10, -5],
          [12, -5],
          [12, 5],
          [-10, 5],
          [-10, -5],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 15,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    parts: [
      {
        localId: "wing-low",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-10, -5],
              [6, -5],
              [6, 5],
              [-10, 5],
              [-10, -5],
            ],
          ],
        },
        wallHeight: 3,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      },
      {
        localId: "wing-tall",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [6, -5],
              [12, -5],
              [12, 5],
              [6, 5],
              [6, -5],
            ],
          ],
        },
        wallHeight: 15,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      },
    ],
  };

  // Bridge [-3, 3] passes solely over the 3 m low wing (covering the building centroid at (1, 0)).
  const lowWingOnly = measureRoadIntrusion(twoWingBuilding, bridgeStrips);
  expect(lowWingOnly.centroidInside).toBe(false);
  expect(lowWingOnly.totalOverlapArea).toBe(0);
  expect(lowWingOnly.overlapFraction).toBe(0);

  // Wide bridge [-10, 10] covers all 160 m^2 of low wing + 40 m^2 of tall wing; only the 40 m^2 tall wing overlaps.
  const wideBridgeStrips = buildRoadStrips([
    { ...twoWingBridge, localId: "wide-bridge", carriagewayWidth: 20 },
  ]);
  const tallWingIntrusion = measureRoadIntrusion(twoWingBuilding, wideBridgeStrips);
  expect(tallWingIntrusion.centroidInside).toBe(false);
  expect(tallWingIntrusion.totalOverlapArea).toBeCloseTo(40, 2);
  expect(tallWingIntrusion.overlapFraction).toBeCloseTo(40 / 220, 4);

  // Stacked podium (0..3 m) + tower (3..15 m) over the exact same footprint must not double-count overlap area.
  const stackedBuilding: Building = {
    localId: "stacked-building",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-5, -5],
          [5, -5],
          [5, 5],
          [-5, 5],
          [-5, -5],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 15,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    parts: [
      {
        localId: "podium",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-5, -5],
              [5, -5],
              [5, 5],
              [-5, 5],
              [-5, -5],
            ],
          ],
        },
        wallHeight: 3,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      },
      {
        localId: "tower",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-5, -5],
              [5, -5],
              [5, 5],
              [-5, 5],
              [-5, -5],
            ],
          ],
        },
        baseElevation: 3,
        wallHeight: 12,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      },
    ],
  };
  const stackedIntrusion = measureRoadIntrusion(stackedBuilding, bridgeStrips);
  expect(stackedIntrusion.centroidInside).toBe(true);
  expect(stackedIntrusion.totalOverlapArea).toBeCloseTo(60, 2);
  expect(stackedIntrusion.overlapFraction).toBeCloseTo(0.6, 4);

  // Upper part wholly above bridge deck + vehicle clearance (Y = 15-20 m over 9 m deck) produces zero bridge intrusion.
  const skywalkPartBuilding: Building = {
    localId: "bridge-part-above",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-5, -5],
          [5, -5],
          [5, 5],
          [-5, 5],
          [-5, -5],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 15,
    wallHeight: 5,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    parts: [
      {
        localId: "skybridge-span",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-5, -5],
              [5, -5],
              [5, 5],
              [-5, 5],
              [-5, -5],
            ],
          ],
        },
        baseElevation: 15,
        wallHeight: 5,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
        attributes: { wallHeight: { source: "osm", quality: "source_only" } },
      },
    ],
  };
  const skywalkIntrusion = measureRoadIntrusion(skywalkPartBuilding, bridgeStrips);
  expect(skywalkIntrusion.centroidInside).toBe(false);
  expect(skywalkIntrusion.totalOverlapArea).toBe(0);
  expect(skywalkIntrusion.overlapFraction).toBe(0);

  // Full rebuild check: multi-part low-wing and wholly-above skybridge survive elevated strips and lanes while intersecting parts fail.
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-bridge-parts-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const focalPath = path.join(tmp, "pipeline/data/home-300m/focal-survey-and-roads.json");
    const osmPath = path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const gobPath = path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");
    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");

    const focalData = JSON.parse(readFileSync(focalPath, "utf8")) as {
      roads: Array<Record<string, unknown>>;
    };
    focalData.roads.push({
      localId: "test-viaduct",
      polylineENU: [
        [-135, -180],
        [-135, -90],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 6,
      elevationLayer: 2,
      baseElevation: 9,
      structure: "bridge",
      direction: "both",
      surface: "asphalt",
      provenance: { source: "osm", quality: "source_only" },
    });
    writeFileSync(focalPath, JSON.stringify(focalData));

    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkRect = (
      baseNodeId: number,
      x0: number,
      z0: number,
      x1: number,
      z1: number,
    ): {
      nodes: Array<{ type: "node"; id: number; lon: number; lat: number }>;
      nodeIds: number[];
    } => {
      const corners = [toLonLat(x0, z0), toLonLat(x1, z0), toLonLat(x1, z1), toLonLat(x0, z1)];
      const nodes = corners.map((c, idx) => ({
        type: "node" as const,
        id: baseNodeId + idx,
        lon: c.lon,
        lat: c.lat,
      }));
      const nodeIds = [...nodes.map((n) => n.id), baseNodeId];
      return { nodes, nodeIds };
    };

    const parentRect = mkRect(1, -140, -140, -120, -130);
    const lowWingRect = mkRect(10, -140, -140, -130, -130);
    const tallWingRect = mkRect(20, -130, -140, -120, -130);
    const tallSingleRect = mkRect(30, -140, -120, -130, -110);
    const skybridgeRect = mkRect(40, -140, -155, -130, -147);
    const upperHitRect = mkRect(50, -140, -105, -130, -95);

    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...parentRect.nodes,
          ...lowWingRect.nodes,
          ...tallWingRect.nodes,
          ...tallSingleRect.nodes,
          ...skybridgeRect.nodes,
          ...upperHitRect.nodes,
          {
            type: "way",
            id: 990001,
            nodes: parentRect.nodeIds,
            tags: { building: "yes", height: "15" },
          },
          {
            type: "way",
            id: 990002,
            nodes: lowWingRect.nodeIds,
            tags: { "building:part": "yes", height: "3" },
          },
          {
            type: "way",
            id: 990003,
            nodes: tallWingRect.nodeIds,
            tags: { "building:part": "yes", height: "15" },
          },
          {
            type: "way",
            id: 990004,
            nodes: tallSingleRect.nodeIds,
            tags: { building: "yes", height: "15" },
          },
          {
            type: "way",
            id: 990005,
            nodes: skybridgeRect.nodeIds,
            tags: { building: "yes", min_height: "15", height: "20" },
          },
          {
            type: "way",
            id: 990006,
            nodes: upperHitRect.nodeIds,
            tags: { building: "yes", min_height: "10", height: "13" },
          },
        ],
      }),
    );
    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      gobPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );
    writeFileSync(rulesPath, "[]\n");

    const candidates = candidatesSummary(
      rebuildHome300m({
        rootDir: tmp,
        writeCandidates: true,
        allowUnpinnedInputs: true,
      }),
    );
    writeFileSync(rulesPath, readFileSync(candidates.candidatesPath, "utf8"));
    const summary = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    expect(summary.filters.osm.dropped.roadIntrusion).toBe(2);

    const rebuilt = parseWorldPackage(readFileSync(pkgPath, "utf8"));
    if (!rebuilt.ok) throw new Error("unexpected parse failure");
    expect(rebuilt.world.buildings.some((b) => b.localId.includes("990001"))).toBe(true);
    expect(rebuilt.world.buildings.some((b) => b.localId.includes("990004"))).toBe(false);
    expect(rebuilt.world.buildings.some((b) => b.localId.includes("990005"))).toBe(true);
    expect(rebuilt.world.buildings.some((b) => b.localId.includes("990006"))).toBe(false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildRoadStrips includes bridge sidewalks at deckY + 0.1 for building clearance", () => {
  const bridgeRoad = {
    localId: "bridge-with-left-sidewalk",
    polylineENU: [[-30, 0] as [number, number], [30, 0] as [number, number]],
    connectorIds: [],
    roadClass: "primary" as const,
    carriagewayWidth: 8,
    sidewalkWidths: [2, 0] as [number, number],
    elevationLayer: 1,
    baseElevation: 6,
    structure: "bridge" as const,
    direction: "both" as const,
    surface: "asphalt" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  };
  const strips = buildRoadStrips([bridgeRoad]);
  const mkSidewalkHitBox = (localId: string, wallHeight: number): Building => ({
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-2, 4.2],
          [2, 4.2],
          [2, 5.8],
          [-2, 5.8],
          [-2, 4.2],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  });

  const piercing = measureRoadIntrusion(mkSidewalkHitBox("piercing-sidewalk", 8), strips);
  expect(piercing.centroidInside).toBe(true);
  expect(piercing.totalOverlapArea).toBeGreaterThan(6);

  const cleared = measureRoadIntrusion(mkSidewalkHitBox("under-sidewalk", 4), strips);
  expect(cleared.centroidInside).toBe(false);
  expect(cleared.totalOverlapArea).toBe(0);
});

test("quarantine vehicle connectors match runtime across narrow-sidewalk junctions with nearby buildings", () => {
  const mkArm = (id: string, points: [number, number][]) => ({
    localId: id,
    polylineENU: points,
    connectorIds: [],
    roadClass: "secondary" as const,
    carriagewayWidth: 8,
    sidewalkWidths: [0.6, 0.6] as [number, number],
    elevationLayer: 0,
    structure: "surface" as const,
    direction: "both" as const,
    surface: "asphalt" as const,
    provenance: { source: "osm" as const, quality: "source_only" as const },
  });
  const roads = [
    mkArm("west", [
      [-260, 0],
      [0, 0],
    ]),
    mkArm("east", [
      [0, 0],
      [260, 0],
    ]),
    mkArm("north", [
      [0, -260],
      [0, 0],
    ]),
    mkArm("south", [
      [0, 0],
      [0, 260],
    ]),
  ];
  const obstacleBuilding: Building = {
    localId: "corner-sidewalk-pincher",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [4.2, 4.2],
          [12, 4.2],
          [12, 12],
          [4.2, 12],
          [4.2, 4.2],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 8,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
  };
  const makeWorld = (buildings: Building[]): WorldData => ({
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "quarantine-runtime-parity",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: [],
      sources: [],
      coverage: { quality: "inferred", sourceCount: 1 },
    },
    roads,
    buildings,
    lots: [],
  });
  const roadWorld = makeWorld([]);
  const fullWorld = makeWorld([obstacleBuilding]);
  const graph = buildLifeGraph(fullWorld);
  const quarantineRouting = buildRoutingNetwork(graph, () => true, 200, roadWorld);
  const fullRuntimeSafePose = createWorldSafePose(fullWorld);
  const runtimeRouting = buildRoutingNetwork(graph, fullRuntimeSafePose, 200, fullWorld);
  expect(checkVehicleLaneIntrusion(obstacleBuilding, buildVehicleLaneSamples(roads))).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  const poseQ = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const poseR = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  for (const kind of ["motorbike", "car", "bus", "tricycle", "bicycle"] as const) {
    const qKr = quarantineRouting.forKind(kind);
    const rKr = runtimeRouting.forKind(kind);
    for (let dId = 0; dId < quarantineRouting.dCount; dId += 1) {
      const qLinks = qKr.transitions[dId]!;
      const rLinks = rKr.transitions[dId]!;
      expect(qLinks.length).toBe(rLinks.length);
      for (let i = 0; i < qLinks.length; i += 1) {
        expect(qLinks[i]!.toDId).toBe(rLinks[i]!.toDId);
        expect(qLinks[i]!.fromS).toBeCloseTo(rLinks[i]!.fromS, 6);
        expect(qLinks[i]!.entryS).toBeCloseTo(rLinks[i]!.entryS, 6);
        const qConn = quarantineRouting.connectors[qLinks[i]!.connectorId]!;
        const rConn = runtimeRouting.connectors[rLinks[i]!.connectorId]!;
        samplePieceChain(qConn.pieces, 0, poseQ);
        samplePieceChain(rConn.pieces, 0, poseR);
        expect(poseQ.x).toBeCloseTo(poseR.x, 6);
        expect(poseQ.z).toBeCloseTo(poseR.z, 6);
        samplePieceChain(qConn.pieces, qConn.length, poseQ);
        samplePieceChain(rConn.pieces, rConn.length, poseR);
        expect(poseQ.x).toBeCloseTo(poseR.x, 6);
        expect(poseQ.z).toBeCloseTo(poseR.z, 6);
      }
    }
  }

  const carRuntime = runtimeRouting.forKind("car");
  const carLane = carRuntime.lanes.find(
    (l) => Boolean(carRuntime.suitableDir[l.dId]) && carRuntime.transitions[l.dId]!.length > 0,
  )!;
  const turnLink = carRuntime.transitions[carLane.dId]!.find(
    (tr) =>
      graph.edges[carLane.edgeId]!.roadId !==
      graph.edges[carRuntime.lanes[tr.toDId]!.edgeId]!.roadId,
  )!;
  const turnConn = runtimeRouting.connectors[turnLink.connectorId]!;
  samplePieceChain(turnConn.pieces, turnConn.length * 0.5, poseR);
  const clippedByTurn: Building = {
    localId: "clipped-by-live-turn",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [poseR.x - 0.3, poseR.z - 0.3],
          [poseR.x + 0.3, poseR.z - 0.3],
          [poseR.x + 0.3, poseR.z + 0.3],
          [poseR.x - 0.3, poseR.z + 0.3],
          [poseR.x - 0.3, poseR.z - 0.3],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 6,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
  };
  const intrudingWorld = makeWorld([obstacleBuilding, clippedByTurn]);
  const intrudingRuntimeSafePose = createWorldSafePose(intrudingWorld);
  expect(fullRuntimeSafePose(poseR.x, poseR.z, poseR.angle, "car")).toBe(true);
  expect(intrudingRuntimeSafePose(poseR.x, poseR.z, poseR.angle, "car")).toBe(false);
  const intrudingRuntimeRouting = buildRoutingNetwork(
    graph,
    intrudingRuntimeSafePose,
    200,
    intrudingWorld,
  );
  const intrudingCarLink = intrudingRuntimeRouting
    .forKind("car")
    .transitions[carLane.dId]?.find((tr) => tr.toDId === turnLink.toDId);
  expect(intrudingCarLink).toBeUndefined();
  expect(checkVehicleLaneIntrusion(clippedByTurn, buildVehicleLaneSamples(roads))).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });

  // Tricycle-only sweep on a 3.2 m residential road (car/bus excluded, outer extent 1.425 m > motorbike 1.19 m & bicycle 1.11 m).
  const tricycleRoad: WorldData["roads"][number] = {
    localId: "tricycle-corridor",
    polylineENU: [
      [-60, 0],
      [60, 0],
    ],
    connectorIds: [],
    roadClass: "residential",
    carriagewayWidth: 3.2,
    elevationLayer: 0,
    structure: "surface",
    direction: "both",
    provenance: { source: "survey", quality: "verified" },
  };
  const tricycleClipper: Building = {
    localId: "tricycle-edge-building",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-2, 1.3],
          [2, 1.3],
          [2, 4],
          [-2, 4],
          [-2, 1.3],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 6,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
  };
  expect(
    checkVehicleLaneIntrusion(tricycleClipper, buildVehicleLaneSamples([tricycleRoad])),
  ).toEqual({ hitsNonAlley: true, hitsAny: true });

  // Bicycle-only sweep on a 1.75 m residential road (motorbike/tricycle/car/bus all excluded).
  const bicycleRoad: WorldData["roads"][number] = {
    localId: "bicycle-corridor",
    polylineENU: [
      [-60, 0],
      [60, 0],
    ],
    connectorIds: [],
    roadClass: "residential",
    carriagewayWidth: 1.75,
    elevationLayer: 0,
    structure: "surface",
    direction: "both",
    provenance: { source: "survey", quality: "verified" },
  };
  const bicycleClipper: Building = {
    localId: "bicycle-edge-building",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-2, 0.65],
          [2, 0.65],
          [2, 4],
          [-2, 4],
          [-2, 0.65],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 6,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
  };
  expect(checkVehicleLaneIntrusion(bicycleClipper, buildVehicleLaneSamples([bicycleRoad]))).toEqual(
    { hitsNonAlley: true, hitsAny: true },
  );
});

test("OSM parts with building:min_level acquire and normalize above ground roads cleanly", async () => {
  const origin = { latitude: 0, longitude: 0 };
  const payload = {
    version: 0.6,
    elements: [
      { type: "node" as const, id: 1, lon: -0.000086, lat: -0.000067 },
      { type: "node" as const, id: 2, lon: -0.000026, lat: -0.000067 },
      { type: "node" as const, id: 3, lon: -0.000026, lat: 0.000053 },
      { type: "node" as const, id: 4, lon: -0.000086, lat: 0.000053 },
      {
        type: "way" as const,
        id: 700,
        nodes: [1, 2, 3, 4, 1],
        tags: { building: "yes", "building:levels": "4" },
      },
      {
        type: "way" as const,
        id: 701,
        nodes: [1, 2, 3, 4, 1],
        tags: {
          "building:part": "yes",
          "building:parent": "way/700",
          "building:min_level": "2",
          "building:levels": "4",
        },
      },
    ],
  };
  const fetchFn = (async () =>
    new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch;
  const fetched = await fetchOsmBuildingsSnapshot({ fetchFn, origin });
  const normalized = normalizeGeoJsonSource(osmOverpassToGeoJson(fetched.snapshot), {
    origin: { ...origin, altitude: 0 },
    datasetRevision: "osm-min-level-clearance",
    source: { kind: "osm", revision: "test", licence: "ODbL-1.0" },
  });
  expect(normalized.buildings).toHaveLength(1);
  const parent = normalized.buildings[0]!;
  expect(parent.parts?.[0]?.baseElevation).toBeCloseTo(6.4, 6);
  expect(parent.parts?.[0]?.wallHeight).toBeCloseTo(6.4, 6);

  const underlyingRoad: WorldData["roads"][number] = {
    localId: "underpass-surface",
    polylineENU: [
      [3, -40],
      [3, 40],
    ],
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth: 6,
    elevationLayer: 0,
    structure: "surface",
    direction: "both",
    provenance: { source: "survey", quality: "verified" },
  };
  const roadStrips = buildRoadStrips([underlyingRoad]);
  const laneSamples = buildVehicleLaneSamples([underlyingRoad]);
  expect(measureRoadIntrusion(parent, roadStrips).totalOverlapArea).toBe(0);
  expect(checkVehicleLaneIntrusion(parent, laneSamples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });
});

test("rebuildHome300m pins enrichment massing inputs independently of basePackageSha256", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-enrichment-pin-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const enrichmentPath = path.join(tmp, "src/world/data/homeNeighborhood.enrichment.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      packageSha256: string;
      inputs: Record<string, string>;
    };
    const origEnrichment = readFileSync(enrichmentPath, "utf8");
    const parsedEnrichment = JSON.parse(origEnrichment) as EnrichmentLayer;
    expect(manifest.inputs["enrichmentMassingInputsSha256"]).toBe(
      hashEnrichmentMassingInputs(parsedEnrichment),
    );

    const mutatedSeed = structuredClone(parsedEnrichment);
    mutatedSeed.generator.seed += 1;
    writeFileSync(enrichmentPath, `${JSON.stringify(mutatedSeed, null, 2)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow(
      "REBUILD_INPUT_HASH_MISMATCH:enrichmentMassingInputsSha256",
    );

    const changedBaseOnly: { basePackageSha256: string } = structuredClone(parsedEnrichment);
    changedBaseOnly.basePackageSha256 = "0".repeat(64);
    writeFileSync(enrichmentPath, `${JSON.stringify(changedBaseOnly, null, 2)}\n`);
    const summary = rebuildHome300m({ rootDir: tmp });
    expect(summary.packageSha256).toBe(manifest.packageSha256);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("quarantine detects projecting and explicit ground-level parts outside an elevated or clear parent outline", () => {
  const groundRoad: WorldData["roads"][number] = {
    localId: "quarantine-ground-road",
    polylineENU: [
      [0, -40],
      [0, 40],
    ],
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth: 6,
    elevationLayer: 0,
    structure: "surface",
    direction: "both",
    provenance: { source: "survey", quality: "verified" },
  };
  const roadStrips = buildRoadStrips([groundRoad]);
  const laneSamples = buildVehicleLaneSamples([groundRoad]);

  const projectingWingBuilding: Building = {
    localId: "clear-parent-crossing-wing",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-18, -5],
          [-8, -5],
          [-8, 5],
          [-18, 5],
          [-18, -5],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 8,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    parts: [
      {
        localId: "parent-hall",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-18, -5],
              [-8, -5],
              [-8, 5],
              [-18, 5],
              [-18, -5],
            ],
          ],
        },
        wallHeight: 8,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
      },
      {
        localId: "crossing-wing",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-8, -5],
              [4, -5],
              [4, 5],
              [-8, 5],
              [-8, -5],
            ],
          ],
        },
        wallHeight: 6,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
      },
    ],
  };
  const wingIntrusion = measureRoadIntrusion(projectingWingBuilding, roadStrips);
  expect(wingIntrusion.totalOverlapArea).toBeCloseTo(60, 4);
  expect(wingIntrusion.overlapFraction).toBeCloseTo(60 / 220, 4);
  expect(checkVehicleLaneIntrusion(projectingWingBuilding, laneSamples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });

  const elevatedParentGroundPart: Building = {
    localId: "elevated-parent-ground-part",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-4, -5],
          [4, -5],
          [4, 5],
          [-4, 5],
          [-4, -5],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 15,
    wallHeight: 5,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    parts: [
      {
        localId: "ground-level-podium",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-4, -5],
              [4, -5],
              [4, 5],
              [-4, 5],
              [-4, -5],
            ],
          ],
        },
        baseElevation: 0,
        wallHeight: 4,
        roofType: "flat",
        provenance: { source: "osm", quality: "source_only" },
      },
    ],
  };
  const groundPartIntrusion = measureRoadIntrusion(elevatedParentGroundPart, roadStrips);
  expect(groundPartIntrusion.totalOverlapArea).toBeCloseTo(60, 4);
  expect(groundPartIntrusion.overlapFraction).toBeCloseTo(60 / 80, 4);
  expect(checkVehicleLaneIntrusion(elevatedParentGroundPart, laneSamples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("keep-both candidate and rebuild gates check rendered part geometry and vertical separation", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const enrichment = JSON.parse(
    readFileSync(path.join(repoRoot, "src/world/data/homeNeighborhood.enrichment.json"), "utf8"),
  ) as EnrichmentLayer;
  const poly = (coords: [number, number][]) => ({
    type: "Polygon" as const,
    coordinates: [[...coords, coords[0]!]],
  });
  const prov = { source: "osm" as const, quality: "source_only" as const };
  const buildingA: Building = {
    localId: "known-disjoint-a",
    geometry: poly([
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ]),
    footprintKind: "footprint",
    wallHeight: 8,
    roofType: "flat",
    provenance: prov,
    attributes: { wallHeight: prov },
    parts: [
      {
        localId: "a-wing",
        geometry: poly([
          [10, 0],
          [22, 0],
          [22, 10],
          [10, 10],
        ]),
        baseElevation: 0,
        wallHeight: 8,
        roofType: "flat",
        provenance: prov,
        attributes: { wallHeight: prov },
      },
    ],
  };
  const buildingB: Building = {
    localId: "known-disjoint-b",
    geometry: poly([
      [30, 0],
      [40, 0],
      [40, 10],
      [30, 10],
    ]),
    footprintKind: "footprint",
    wallHeight: 8,
    roofType: "flat",
    provenance: prov,
    attributes: { wallHeight: prov },
    parts: [
      {
        localId: "b-wing",
        geometry: poly([
          [18, 0],
          [30, 0],
          [30, 10],
          [18, 10],
        ]),
        baseElevation: 0,
        wallHeight: 8,
        roofType: "flat",
        provenance: prov,
        attributes: { wallHeight: prov },
      },
    ],
  };
  const mkWorld = (b: Building): WorldData => ({
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "keep-both-wing-check",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: true,
      chunks: [],
      assetHashes: {},
      licences: [],
      coverage: { quality: "source_only", sourceCount: 1 },
    },
    roads: [],
    lots: [],
    buildings: [b],
  });

  expect(() =>
    generateValidatedCandidateRules([mkWorld(buildingA), mkWorld(buildingB)], enrichment),
  ).toThrow("CANDIDATE_KEEP_BOTH_NOT_SEPARABLE");

  const partlessB: Building = {
    localId: "known-disjoint-partless-b",
    geometry: poly([
      [18, 0],
      [30, 0],
      [30, 10],
      [18, 10],
    ]),
    footprintKind: "footprint",
    wallHeight: 8,
    roofType: "flat",
    provenance: prov,
    attributes: { wallHeight: prov },
  };
  const rules = generateValidatedCandidateRules(
    [mkWorld(buildingA), mkWorld(partlessB)],
    enrichment,
  );
  expect(rules).toHaveLength(1);
  expect(rules[0]?.action).toBeUndefined();
  expect(
    generateValidatedCandidateRules(
      [mkWorld(buildingA), mkWorld({ ...partlessB, baseElevation: 15, wallHeight: 5 })],
      enrichment,
    ),
  ).toEqual([]);

  const verticalClearB: Building = {
    ...buildingB,
    parts: [{ ...buildingB.parts![0]!, baseElevation: 15, wallHeight: 5 }],
  };
  expect(
    generateValidatedCandidateRules([mkWorld(buildingA), mkWorld(verticalClearB)], enrichment),
  ).toEqual([]);

  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-keepboth-wing-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const osmPath = path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const gobPath = path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");
    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkRect = (baseId: number, x0: number, z0: number, x1: number, z1: number) => {
      const corners = [toLonLat(x0, z0), toLonLat(x1, z0), toLonLat(x1, z1), toLonLat(x0, z1)];
      const nodes = corners.map((c, idx) => ({
        type: "node" as const,
        id: baseId + idx,
        lon: c.lon,
        lat: c.lat,
      }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), baseId] };
    };
    const parentAR = mkRect(980001, -140, -140, -135, -130);
    const wingAR = mkRect(980011, -135, -140, -129, -130);
    const parentBR = mkRect(980021, -125, -140, -120, -130);
    const wingBR = mkRect(980031, -131, -140, -125, -130);
    const osmDoc = {
      version: 0.6 as const,
      source: "OpenStreetMap API v0.6 map.json",
      licence: "ODbL-1.0",
      fetchedAt: "2026-12-02T02:38:01Z",
      attribution: "© OpenStreetMap contributors (ODbL 1.0)",
      elements: [
        ...parentAR.nodes,
        ...wingAR.nodes,
        ...parentBR.nodes,
        ...wingBR.nodes,
        {
          type: "way" as const,
          id: 980101,
          nodes: parentAR.nodeIds,
          tags: { building: "yes", height: "8" },
        },
        {
          type: "way" as const,
          id: 980102,
          nodes: wingAR.nodeIds,
          tags: { "building:part": "yes", "building:parent": "way/980101", height: "8" },
        },
        {
          type: "way" as const,
          id: 980201,
          nodes: parentBR.nodeIds,
          tags: { building: "yes", height: "8" },
        },
        {
          type: "way" as const,
          id: 980202,
          nodes: wingBR.nodeIds,
          tags: { "building:part": "yes", "building:parent": "way/980201", height: "8" },
        },
      ],
    };
    writeSourceFixture(osmPath, JSON.stringify(osmDoc));
    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      gobPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );
    const osmNormalized = normalizeGeoJsonSource(osmOverpassToGeoJson(osmDoc), {
      origin: georef.origin,
      datasetRevision: "osm-300m",
      source: {
        kind: "osm",
        namespace: "osm-300m-primary",
        revision: "osm-api-0.6-2026-12-02T02:38:01Z",
        licence: "ODbL-1.0",
        observedAt: "2026-12-02T02:38:01Z",
      },
    });
    const idA = osmNormalized.buildings.find((b) => b.localId.includes("980101"))?.localId;
    const idB = osmNormalized.buildings.find((b) => b.localId.includes("980201"))?.localId;
    expect(idA).toBeDefined();
    expect(idB).toBeDefined();
    writeFileSync(
      rulesPath,
      JSON.stringify(
        [
          {
            primaryBuildingId: idA,
            duplicateBuildingId: idB,
            action: "keep-both",
            reason: "test-colliding-wings",
          },
        ],
        null,
        2,
      ),
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      /CONFLATE_KEEP_BOTH_NOT_SEPARABLE|REBUILD_KEEP_BOTH_RENDERED_OVERLAP/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("quarantine enforces 12 m home exclusion and focal overlap across building parts and pins all 15 focal buildings", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-part-focal-pin-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const focalPath = path.join(tmp, "pipeline/data/home-300m/focal-survey-and-roads.json");
    const osmPath = path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const gobPath = path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");

    const focalData = JSON.parse(readFileSync(focalPath, "utf8")) as {
      roads: unknown[];
      focalBuildings: Array<{ localId: string; wallHeight: number }>;
    };
    focalData.roads = [];
    writeFileSync(focalPath, JSON.stringify(focalData));
    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      gobPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );
    writeFileSync(rulesPath, "[]\n");

    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkRect = (baseId: number, x0: number, z0: number, x1: number, z1: number) => {
      const corners = [toLonLat(x0, z0), toLonLat(x1, z0), toLonLat(x1, z1), toLonLat(x0, z1)];
      const nodes = corners.map((c, idx) => ({
        type: "node" as const,
        id: baseId + idx,
        lon: c.lon,
        lat: c.lat,
      }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), baseId] };
    };

    const farParentA = mkRect(990101, -19, -2, -13, 2);
    const homeWingA = mkRect(990111, -13, -2, -7, 2);
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...farParentA.nodes,
          ...homeWingA.nodes,
          {
            type: "way",
            id: 991001,
            nodes: farParentA.nodeIds,
            tags: { building: "yes", height: "8" },
          },
          {
            type: "way",
            id: 991002,
            nodes: homeWingA.nodeIds,
            tags: { "building:part": "yes", "building:parent": "way/991001", height: "8" },
          },
        ],
      }),
    );
    const homeWingSummary = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    syncEnrichmentBasePin(tmp, homeWingSummary.packageSha256);
    expect(homeWingSummary.filters.osm.dropped.homeExclusion).toBe(1);
    expect(homeWingSummary.filters.osm.kept).toBe(0);

    const clearParentB = mkRect(990201, 28, -11, 34, -8);
    const focalWingB = mkRect(990211, 20, -11, 28, -8);
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...clearParentB.nodes,
          ...focalWingB.nodes,
          {
            type: "way",
            id: 992001,
            nodes: clearParentB.nodeIds,
            tags: { building: "yes", height: "8" },
          },
          {
            type: "way",
            id: 992002,
            nodes: focalWingB.nodeIds,
            tags: { "building:part": "yes", "building:parent": "way/992001", height: "8" },
          },
        ],
      }),
    );
    const focalWingSummary = packageSummary(
      rebuildHome300m({ rootDir: tmp, updateManifest: true }),
    );
    syncEnrichmentBasePin(tmp, focalWingSummary.packageSha256);
    expect(focalWingSummary.filters.osm.dropped.focalOverlap).toBe(1);
    expect(focalWingSummary.filters.osm.kept).toBe(0);

    const otherFocal = focalData.focalBuildings.find((b) => b.localId !== "building-focal-home")!;
    otherFocal.wallHeight += 1;
    writeFileSync(focalPath, JSON.stringify(focalData));
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "FOCAL_BUILDINGS_PRE_CHECK_FAILED",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bridge quarantine accounts for 17.2 m estimated roof cap and pinned rebuild verifies manifest summary fields", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-massing-manifest-check-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const focalPath = path.join(tmp, "pipeline/data/home-300m/focal-survey-and-roads.json");
    const osmPath = path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const gobPath = path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");

    const focalData = JSON.parse(readFileSync(focalPath, "utf8")) as {
      roads: Array<Record<string, unknown>>;
      focalBuildings: unknown[];
    };
    focalData.roads = [
      {
        localId: "bridge-17m",
        polylineENU: [
          [-130, -155],
          [-130, -105],
        ],
        connectorIds: [],
        roadClass: "primary",
        carriagewayWidth: 6,
        elevationLayer: 2,
        baseElevation: 17,
        structure: "bridge",
        direction: "both",
        surface: "asphalt",
        provenance: { source: "osm", quality: "source_only" },
      },
      {
        localId: "bridge-19m",
        polylineENU: [
          [-100, -155],
          [-100, -105],
        ],
        connectorIds: [],
        roadClass: "primary",
        carriagewayWidth: 6,
        elevationLayer: 2,
        baseElevation: 19,
        structure: "bridge",
        direction: "both",
        surface: "asphalt",
        provenance: { source: "osm", quality: "source_only" },
      },
    ];
    writeFileSync(focalPath, JSON.stringify(focalData));
    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      gobPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );
    writeFileSync(rulesPath, "[]\n");

    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkRect = (baseId: number, x0: number, z0: number, x1: number, z1: number) => {
      const corners = [toLonLat(x0, z0), toLonLat(x1, z0), toLonLat(x1, z1), toLonLat(x0, z1)];
      const nodes = corners.map((c, idx) => ({
        type: "node" as const,
        id: baseId + idx,
        lon: c.lon,
        lat: c.lat,
      }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), baseId] };
    };
    const under17 = mkRect(995001, -135, -135, -125, -125);
    const under19 = mkRect(995011, -105, -135, -95, -125);
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...under17.nodes,
          ...under19.nodes,
          { type: "way", id: 995101, nodes: under17.nodeIds, tags: { building: "yes" } },
          { type: "way", id: 995102, nodes: under19.nodeIds, tags: { building: "yes" } },
        ],
      }),
    );

    const summary = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    expect(summary.filters.osm.dropped.roadIntrusion).toBe(1);
    expect(summary.filters.osm.kept).toBe(1);

    const pinnedSummary = rebuildHome300m({ rootDir: tmp });
    expect(pinnedSummary.packageSha256).toBe(summary.packageSha256);

    const staleManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      roads: number;
    };
    staleManifest.roads += 1;
    writeFileSync(manifestPath, JSON.stringify(staleManifest, null, 2));
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_MANIFEST_SUMMARY_MISMATCH");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("assertNoFinalRenderedOverlaps catches non-keep-both implicit-roof and massing overlaps", () => {
  const mkBox = (
    localId: string,
    baseElevation: number,
    wallHeight: number,
    roofType: Building["roofType"],
    provenanceSource: Building["provenance"]["source"] = "osm",
  ): Building => ({
    localId,
    geometry: {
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
    },
    footprintKind: "footprint",
    baseElevation,
    wallHeight,
    roofType,
    provenance: { source: provenanceSource, quality: "source_only" },
    attributes: { wallHeight: { source: provenanceSource, quality: "source_only" } },
  });

  const lowerGabled = mkBox("lower-gabled", 0, 6, "gabled");
  const upperOverlap = mkBox("upper-at-7", 7, 4, "flat", "overture");
  const upperClear = mkBox("upper-at-10", 10, 4, "flat", "overture");

  expect(() => assertNoFinalRenderedOverlaps([lowerGabled, upperOverlap], new Map())).toThrow(
    "REBUILD_FINAL_RENDERED_OVERLAP:lower-gabled::upper-at-7",
  );
  expect(() => assertNoFinalRenderedOverlaps([lowerGabled, upperClear], new Map())).not.toThrow();

  const estimatedLower = mkBox("est-lower", 0, 0, "unknown");
  const massingBySource = new Map([
    [
      "est-lower",
      [
        {
          localId: "m-1",
          sourceBuildingId: "est-lower",
          footprint: estimatedLower.geometry,
          position: [5, 5] as [number, number],
          levels: 2,
          wallHeight: 6.4,
          roofType: "terrace_tum" as const,
          origin: "estimated_procedural" as const,
        },
      ],
    ],
  ]);
  expect(() =>
    assertNoFinalRenderedOverlaps([estimatedLower, upperOverlap], massingBySource),
  ).toThrow("REBUILD_FINAL_RENDERED_OVERLAP:est-lower::upper-at-7");
  expect(() =>
    assertNoFinalRenderedOverlaps([estimatedLower, upperClear], massingBySource),
  ).not.toThrow();
});

test("assertNoFinalRenderedOverlaps allows corner- or edge-touching buildings while rejecting positive-area overlap", () => {
  const mkRectBox = (
    localId: string,
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    provenanceSource: Building["provenance"]["source"] = "osm",
  ): Building => ({
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [minX, minZ],
          [maxX, minZ],
          [maxX, maxZ],
          [minX, maxZ],
          [minX, minZ],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 0,
    wallHeight: 10,
    roofType: "flat",
    provenance: { source: provenanceSource, quality: "source_only" },
    attributes: { wallHeight: { source: provenanceSource, quality: "source_only" } },
  });

  const baseBox = mkRectBox("base-box", 0, 0, 10, 10, "osm");
  const cornerTouchBox = mkRectBox("corner-touch", 10, 10, 20, 20, "overture");
  const edgeTouchBox = mkRectBox("edge-touch", 10, 0, 20, 10, "overture");
  const areaOverlapBox = mkRectBox("area-overlap", 9.9, 9.9, 20, 20, "overture");

  expect(() => assertNoFinalRenderedOverlaps([baseBox, cornerTouchBox], new Map())).not.toThrow();
  expect(() => assertNoFinalRenderedOverlaps([baseBox, edgeTouchBox], new Map())).not.toThrow();
  expect(() => assertNoFinalRenderedOverlaps([baseBox, areaOverlapBox], new Map())).toThrow(
    "REBUILD_FINAL_RENDERED_OVERLAP:base-box::area-overlap",
  );
});

test("uses rendered roof elevation for known roof-only parts in bridge prefilter and final overlap checks", () => {
  const poly: PolygonGeometry = {
    type: "Polygon" as const,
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
  const roofOnlyPart: Building = {
    localId: "known-roof-only",
    geometry: poly,
    footprintKind: "footprint",
    baseElevation: 18,
    wallHeight: 0,
    roofType: "gabled",
    roofHeight: 2,
    provenance: { source: "osm", quality: "source_only" },
    attributes: {
      wallHeight: { source: "osm", quality: "source_only" },
      roofHeight: { source: "osm", quality: "source_only" },
    },
  };
  const upperClear: Building = {
    localId: "upper-at-21",
    geometry: poly,
    footprintKind: "footprint",
    baseElevation: 21,
    wallHeight: 4,
    roofType: "flat",
    provenance: { source: "overture", quality: "source_only" },
    attributes: { wallHeight: { source: "overture", quality: "source_only" } },
  };
  const upperOverlap: Building = {
    localId: "upper-at-19",
    geometry: poly,
    footprintKind: "footprint",
    baseElevation: 19,
    wallHeight: 4,
    roofType: "flat",
    provenance: { source: "overture", quality: "source_only" },
    attributes: { wallHeight: { source: "overture", quality: "source_only" } },
  };
  const unknownRoofOnly: Building = {
    localId: "unknown-roof-only",
    geometry: poly,
    footprintKind: "footprint",
    baseElevation: 18,
    wallHeight: 0,
    roofType: "gabled",
    roofHeight: 2,
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "unknown" } },
  };

  expect(() => assertNoFinalRenderedOverlaps([roofOnlyPart, upperClear], new Map())).not.toThrow();
  expect(() => assertNoFinalRenderedOverlaps([roofOnlyPart, upperOverlap], new Map())).toThrow(
    "REBUILD_FINAL_RENDERED_OVERLAP:known-roof-only::upper-at-19",
  );
  expect(() => assertNoFinalRenderedOverlaps([unknownRoofOnly, upperClear], new Map())).toThrow(
    "REBUILD_FINAL_RENDERED_OVERLAP:unknown-roof-only::upper-at-21",
  );

  const mkBridge = (deckY: number): WorldData["roads"][number] => ({
    localId: `bridge-${deckY}`,
    polylineENU: [
      [-30, 5],
      [30, 5],
    ],
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth: 8,
    elevationLayer: 1,
    structure: "bridge",
    baseElevation: deckY,
    direction: "both",
    surface: "asphalt",
    provenance: { source: "osm", quality: "source_only" },
  });

  const highBridge = [mkBridge(22)];
  expect(measureRoadIntrusion(roofOnlyPart, buildRoadStrips(highBridge)).overlapFraction).toBe(0);
  expect(checkVehicleLaneIntrusion(roofOnlyPart, buildVehicleLaneSamples(highBridge))).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  const closeBridge = [mkBridge(20.5)];
  expect(
    measureRoadIntrusion(roofOnlyPart, buildRoadStrips(closeBridge)).overlapFraction,
  ).toBeGreaterThan(0);
  expect(checkVehicleLaneIntrusion(roofOnlyPart, buildVehicleLaneSamples(closeBridge))).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("allows elevated neighbors above pitched eaves while rejecting intersecting roof slopes", () => {
  const rect = (x0: number, z0: number, x1: number, z1: number) => ({
    type: "Polygon" as const,
    coordinates: [
      [
        [x0, z0] as [number, number],
        [x1, z0] as [number, number],
        [x1, z1] as [number, number],
        [x0, z1] as [number, number],
        [x0, z0] as [number, number],
      ],
    ],
  });
  const gabledLower: Building = {
    localId: "gabled-lower",
    geometry: rect(0, 0, 10, 10),
    footprintKind: "footprint",
    baseElevation: 0,
    wallHeight: 6,
    roofType: "gabled",
    roofHeight: 4,
    provenance: { source: "osm", quality: "source_only" },
    attributes: {
      wallHeight: { source: "osm", quality: "source_only" },
      roofHeight: { source: "osm", quality: "source_only" },
    },
  };
  // Across Z ∈ [0, 5], slope rises from 6 m at z=0 to 10 m at z=5 (y(z) = 6 + 0.8*z).
  const eaveClearWing: Building = {
    localId: "eave-clear-wing",
    geometry: rect(0, 0, 10, 1.5),
    footprintKind: "footprint",
    baseElevation: 8,
    wallHeight: 3,
    roofType: "flat",
    provenance: { source: "overture", quality: "source_only" },
    attributes: { wallHeight: { source: "overture", quality: "source_only" } },
  };
  const slopeHittingWing: Building = {
    ...eaveClearWing,
    localId: "slope-hitting-wing",
    geometry: rect(0, 0, 10, 3.0),
  };

  expect(renderedVolumesOverlap(gabledLower, eaveClearWing, new Map())).toBe(false);
  expect(() =>
    assertNoFinalRenderedOverlaps([gabledLower, eaveClearWing], new Map()),
  ).not.toThrow();

  expect(renderedVolumesOverlap(gabledLower, slopeHittingWing, new Map())).toBe(true);
  expect(() => assertNoFinalRenderedOverlaps([gabledLower, slopeHittingWing], new Map())).toThrow(
    "REBUILD_FINAL_RENDERED_OVERLAP:gabled-lower::slope-hitting-wing",
  );

  // Two pitched roofs above one another: upper clearing lower slope passes; overlapping slopes throw.
  const clearUpperPitched: Building = {
    localId: "clear-upper-pitched",
    geometry: rect(0, 0, 10, 2.0),
    footprintKind: "footprint",
    baseElevation: 8.5,
    wallHeight: 2,
    roofType: "hipped",
    roofHeight: 1.5,
    provenance: { source: "overture", quality: "source_only" },
    attributes: {
      wallHeight: { source: "overture", quality: "source_only" },
      roofHeight: { source: "overture", quality: "source_only" },
    },
  };
  const hittingUpperPitched: Building = {
    ...clearUpperPitched,
    localId: "hitting-upper-pitched",
    geometry: rect(0, 0, 10, 4.0),
  };
  expect(() =>
    assertNoFinalRenderedOverlaps([gabledLower, clearUpperPitched], new Map()),
  ).not.toThrow();
  expect(() =>
    assertNoFinalRenderedOverlaps([gabledLower, hittingUpperPitched], new Map()),
  ).toThrow("REBUILD_FINAL_RENDERED_OVERLAP:gabled-lower::hitting-upper-pitched");

  const repoRoot = path.resolve(import.meta.dir, "../..");
  const enrichment = JSON.parse(
    readFileSync(path.join(repoRoot, "src/world/data/homeNeighborhood.enrichment.json"), "utf8"),
  ) as EnrichmentLayer;
  const candidateTemplate: EnrichmentLayer = {
    ...enrichment,
    buildingFacts: [],
    generator: { ...enrichment.generator, homeExclusionRadius: 0 },
  };
  const mkWorld = (building: Building): WorldData => ({
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: building.localId,
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: ["ODbL-1.0"],
      coverage: { quality: "source_only", sourceCount: 1 },
    },
    roads: [],
    lots: [],
    buildings: [building],
  });
  expect(
    generateValidatedCandidateRules(
      [mkWorld(gabledLower), mkWorld(eaveClearWing)],
      candidateTemplate,
    ),
  ).toEqual([]);
  expect(
    generateValidatedCandidateRules(
      [mkWorld(gabledLower), mkWorld(clearUpperPitched)],
      candidateTemplate,
    ),
  ).toEqual([]);
  expect(
    generateValidatedCandidateRules(
      [mkWorld(gabledLower), mkWorld(slopeHittingWing)],
      candidateTemplate,
    ),
  ).toEqual([
    expect.objectContaining({
      primaryBuildingId: "gabled-lower",
      duplicateBuildingId: "slope-hitting-wing",
    }),
  ]);
  expect(
    generateValidatedCandidateRules(
      [mkWorld(gabledLower), mkWorld(hittingUpperPitched)],
      candidateTemplate,
    ),
  ).toEqual([
    expect.objectContaining({
      primaryBuildingId: "gabled-lower",
      duplicateBuildingId: "hitting-upper-pitched",
    }),
  ]);
});

test("rebuildHome300m isolates candidate recovery from canonical outputs and rejects untrusted journals", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-untrusted-journal-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const candidatesPath = path.join(
      tmp,
      "pipeline/data/home-300m/conflation-rules.candidates.json",
    );
    const journalPath = path.join(tmp, "pipeline/data/home-300m/.rebuild-write-journal.json");
    const origPkg = readFileSync(pkgPath, "utf8");
    const origGeoref = readFileSync(georefPath, "utf8");
    const origManifest = readFileSync(manifestPath, "utf8");

    // Deletion marker in canonical journal must block writeCandidates without deleting pkgPath, and fail untrusted in canonical rebuild.
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: `${pkgPath}.tmp.1.0`,
            backupBase64: null,
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, writeCandidates: true })).toThrow(
      "REBUILD_PENDING_CANONICAL_RECOVERY",
    );
    expect(existsSync(candidatesPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);

    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    expect(readFileSync(georefPath, "utf8") === origGeoref).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);

    // Crafted package backup with forged #58 must fail writeCandidates (pending recovery) AND canonical recovery before overwriting.
    const parsedPkg = JSON.parse(origPkg) as {
      world: { buildings: Array<{ localId: string; wallHeight: number }> };
    };
    const forgedPkg = structuredClone(parsedPkg);
    forgedPkg.world.buildings.find((b) => b.localId === "building-focal-home")!.wallHeight = 99;
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: `${pkgPath}.tmp.1.0`,
            backupBase64: Buffer.from(JSON.stringify(forgedPkg)).toString("base64"),
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, writeCandidates: true })).toThrow(
      "REBUILD_PENDING_CANONICAL_RECOVERY",
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    rmSync(journalPath, { force: true });

    // A null backup is a deletion, not proof that an old manifest never existed.
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: `${pkgPath}.tmp.1.0`,
            backupBase64: Buffer.from(origPkg, "utf8").toString("base64"),
          },
          {
            targetPath: georefPath,
            tmpPath: `${georefPath}.tmp.1.0`,
            backupBase64: Buffer.from(origGeoref, "utf8").toString("base64"),
          },
          {
            targetPath: manifestPath,
            tmpPath: `${manifestPath}.tmp.1.0`,
            backupBase64: null,
          },
        ],
      })}\n`,
    );
    for (const diskManifest of [origManifest, '{"partial":true}\n']) {
      writeFileSync(manifestPath, diskManifest);
      expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      expect(existsSync(journalPath)).toBe(true);
      expect(readFileSync(manifestPath, "utf8")).toBe(diskManifest);
      expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
      expect(readFileSync(georefPath, "utf8") === origGeoref).toBe(true);
    }
    rmSync(journalPath);
    rmSync(manifestPath);
    const pinPath = path.join(tmp, "pipeline/cache/home-300m-manifest-recovery-pin.json");
    const releasePath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const originalRelease = readSourceFixture(releasePath);
    writeSourceFixture(
      releasePath,
      JSON.stringify({ ...JSON.parse(originalRelease), release: "2026-11-18.1" }),
    );
    let firstJournal = "";
    let firstPin = "";
    const published = rebuildHome300m({
      rootDir: tmp,
      updateManifest: true,
      syncDir(dir) {
        if (existsSync(journalPath)) {
          firstJournal = readFileSync(journalPath, "utf8");
          firstPin = readFileSync(pinPath, "utf8");
        }
        syncDirectory(dir);
      },
    });
    expect(published.packageSha256).not.toBe(JSON.parse(origManifest).packageSha256);
    expect(JSON.parse(firstPin)).toMatchObject({
      packageSha256: JSON.parse(origManifest).packageSha256,
      manifestSha256: null,
    });
    expect(JSON.parse(firstJournal).targets).toContainEqual(
      expect.objectContaining({ targetPath: manifestPath, backupBase64: null }),
    );
    const substituted = JSON.parse(firstJournal) as {
      targets: Array<{ targetPath: string; backupBase64: string | null }>;
    };
    substituted.targets.find((t) => t.targetPath === manifestPath)!.backupBase64 =
      Buffer.from(origManifest).toString("base64");
    writeFileSync(journalPath, JSON.stringify(substituted));
    writeFileSync(pinPath, firstPin);
    const publishedManifest = readFileSync(manifestPath, "utf8");
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(readFileSync(manifestPath, "utf8")).toBe(publishedManifest);
    expect(existsSync(journalPath)).toBe(true);
    writeSourceFixture(releasePath, originalRelease);
    writeFileSync(journalPath, firstJournal);
    const pendingFiles = [pkgPath, georefPath, journalPath, pinPath].map(
      (file) => [file, readFileSync(file)] as const,
    );
    const heldManifest = `${manifestPath}.pending`;
    renameSync(manifestPath, heldManifest);
    mkdirSync(manifestPath);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow(/^REBUILD_WRITE_JOURNAL_UNTRUSTED$/);
    expect(statSync(manifestPath).isDirectory()).toBe(true);
    expect(readdirSync(manifestPath)).toEqual([]);
    for (const [file, bytes] of pendingFiles) {
      expect(readFileSync(file).equals(bytes)).toBe(true);
    }
    rmSync(manifestPath, { recursive: true });
    renameSync(heldManifest, manifestPath);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_MANIFEST_MISSING");
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(manifestPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    expect(readFileSync(georefPath, "utf8") === origGeoref).toBe(true);

    expect(existsSync(pinPath)).toBe(false);

    // Manifest-only null deletion marker without valid package+georef backups must still fail untrusted.
    writeFileSync(manifestPath, origManifest);
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: manifestPath,
            tmpPath: `${manifestPath}.tmp.1.0`,
            backupBase64: null,
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(existsSync(journalPath)).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);
    rmSync(journalPath, { force: true });

    // Manifest-only non-null backup without package/georef entries must also fail untrusted before overwriting manifest.json.
    const parsedOrigManifest = JSON.parse(origManifest) as {
      home58Sha256: string;
      inputs: Record<string, string>;
      inputReleases: Record<string, string>;
    };
    const forgedManifestBackup = {
      ...parsedOrigManifest,
      packageSha256: "a".repeat(64),
    };
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: manifestPath,
            tmpPath: `${manifestPath}.tmp.1.0`,
            backupBase64: Buffer.from(JSON.stringify(forgedManifestBackup), "utf8").toString(
              "base64",
            ),
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(existsSync(journalPath)).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);
    rmSync(journalPath, { force: true });

    // Missing canonical package must fail closed before staging a journal that records a null package backup.
    rmSync(pkgPath);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_CANONICAL_PACKAGE_MISSING");
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(pkgPath)).toBe(false);
    writeFileSync(pkgPath, origPkg);

    // writeCandidates must validate pins first and recover its own candidate journal separately.
    const candJournal = path.join(tmp, "pipeline/data/home-300m/.candidates-write-journal.json");
    writeFileSync(candidatesPath, '{"stale":true}\n');
    writeFileSync(
      candJournal,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: candidatesPath,
            tmpPath: `${candidatesPath}.tmp.1.0`,
            backupBase64: Buffer.from("[]\n").toString("base64"),
          },
        ],
      })}\n`,
    );
    const candSummary = rebuildHome300m({ rootDir: tmp, writeCandidates: true });
    expect("mode" in candSummary ? candSummary.mode : undefined).toBe("write-candidates");
    expect(existsSync(candJournal)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);

    // Malformed or non-array backups in .candidates-write-journal.json must not wedge regenerable candidate recovery.
    for (const badBackup of ["{corrupt", '{"stale":true}\n']) {
      writeFileSync(candidatesPath, "{corrupt-on-disk");
      writeFileSync(
        candJournal,
        `${JSON.stringify({
          version: 1,
          targets: [
            {
              targetPath: candidatesPath,
              tmpPath: `${candidatesPath}.tmp.1.0`,
              backupBase64: Buffer.from(badBackup).toString("base64"),
            },
          ],
        })}\n`,
      );
      const recovered = rebuildHome300m({ rootDir: tmp, writeCandidates: true });
      expect("mode" in recovered ? recovered.mode : undefined).toBe("write-candidates");
      expect(existsSync(candJournal)).toBe(false);
      expect(Array.isArray(JSON.parse(readFileSync(candidatesPath, "utf8")))).toBe(true);
      expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    }

    // Malformed existing candidates file without a pending journal must also be sanitized before staging.
    writeFileSync(candidatesPath, "{corrupt-before-stage");
    const sanitized = rebuildHome300m({ rootDir: tmp, writeCandidates: true });
    expect("mode" in sanitized ? sanitized.mode : undefined).toBe("write-candidates");
    expect(Array.isArray(JSON.parse(readFileSync(candidatesPath, "utf8")))).toBe(true);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);

    // Non-candidate targets inside .candidates-write-journal.json must still be rejected.
    writeFileSync(
      candJournal,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: `${pkgPath}.tmp.1.0`,
            backupBase64: Buffer.from(origPkg).toString("base64"),
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, writeCandidates: true })).toThrow(
      "REBUILD_WRITE_JOURNAL_PATH_FORBIDDEN",
    );
    rmSync(candJournal, { force: true });

    // Journal georef backup with matching packageSha256 but shifted origin or extra altitude must fail before touching disk.
    const parsedOrigGeoref = JSON.parse(origGeoref) as {
      schemaVersion: "1.0";
      packageSha256: string;
      origin: { latitude: number; longitude: number };
    };
    const forgedGeorefVariants = [
      {
        ...parsedOrigGeoref,
        origin: {
          latitude: parsedOrigGeoref.origin.latitude + 0.01,
          longitude: parsedOrigGeoref.origin.longitude + 0.01,
        },
      },
      {
        ...parsedOrigGeoref,
        origin: { ...parsedOrigGeoref.origin, altitude: 5 },
      },
    ];
    for (const forgedGeoref of forgedGeorefVariants) {
      writeFileSync(
        journalPath,
        `${JSON.stringify({
          version: 1,
          targets: [
            {
              targetPath: georefPath,
              tmpPath: `${georefPath}.tmp.1.0`,
              backupBase64: Buffer.from(`${JSON.stringify(forgedGeoref, null, 2)}\n`).toString(
                "base64",
              ),
            },
          ],
        })}\n`,
      );
      expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      expect(existsSync(journalPath)).toBe(true);
      expect(readFileSync(georefPath, "utf8") === origGeoref).toBe(true);
      expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    }
    rmSync(journalPath, { force: true });

    // On-disk georef with shifted finite coordinates (matching packageSha256) must fail origin pin before rebuilding.
    writeFileSync(georefPath, `${JSON.stringify(forgedGeorefVariants[0], null, 2)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_GEOREF_ORIGIN_MISMATCH");
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    writeFileSync(georefPath, origGeoref);

    // Self-consistent forged 3-file journal altering a non-focal building or manifest inputs must fail REBUILD_WRITE_JOURNAL_UNTRUSTED before overwriting disk.
    const parsedFullOrigPkg = JSON.parse(origPkg) as {
      world: {
        buildings: Array<{ localId: string; wallHeight: number; provenance?: { source?: string } }>;
      };
    };
    const forgedNonFocalPkg = structuredClone(parsedFullOrigPkg);
    const nonFocalBuilding = forgedNonFocalPkg.world.buildings.find(
      (b) => b.provenance?.source !== "survey" && b.localId !== "building-focal-home",
    )!;
    nonFocalBuilding.wallHeight = 77;
    const forgedNonFocalPkgText = JSON.stringify(forgedNonFocalPkg);
    const forgedNonFocalSha = createHash("sha256").update(forgedNonFocalPkgText).digest("hex");
    const parsedOrigManifestFull = JSON.parse(origManifest) as Record<string, unknown>;
    const forgedFullJournal = {
      version: 1,
      targets: [
        {
          targetPath: pkgPath,
          tmpPath: `${pkgPath}.tmp.1.0`,
          backupBase64: Buffer.from(forgedNonFocalPkgText, "utf8").toString("base64"),
        },
        {
          targetPath: georefPath,
          tmpPath: `${georefPath}.tmp.1.1`,
          backupBase64: Buffer.from(
            `${JSON.stringify({ ...parsedOrigGeoref, packageSha256: forgedNonFocalSha }, null, 2)}\n`,
            "utf8",
          ).toString("base64"),
        },
        {
          targetPath: manifestPath,
          tmpPath: `${manifestPath}.tmp.1.2`,
          backupBase64: Buffer.from(
            `${JSON.stringify({ ...parsedOrigManifestFull, packageSha256: forgedNonFocalSha }, null, 2)}\n`,
            "utf8",
          ).toString("base64"),
        },
      ],
    };
    writeFileSync(journalPath, `${JSON.stringify(forgedFullJournal)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_WRITE_JOURNAL_UNTRUSTED",
    );
    expect(() => rebuildHome300m({ rootDir: tmp, repairCanonicalPackage: true })).toThrow(
      "REBUILD_WRITE_JOURNAL_UNTRUSTED",
    );
    expect(existsSync(journalPath)).toBe(true);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    expect(readFileSync(georefPath, "utf8") === origGeoref).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);

    // Journal with authentic pkg/georef backups but tampered manifest metadata/inputs must fail before touching disk.
    const forgedManifestMeta = structuredClone(parsedOrigManifestFull);
    (forgedManifestMeta["inputs"] as Record<string, string>)["conflationRulesSha256"] = "b".repeat(
      64,
    );
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: `${pkgPath}.tmp.1.0`,
            backupBase64: Buffer.from(origPkg, "utf8").toString("base64"),
          },
          {
            targetPath: georefPath,
            tmpPath: `${georefPath}.tmp.1.1`,
            backupBase64: Buffer.from(origGeoref, "utf8").toString("base64"),
          },
          {
            targetPath: manifestPath,
            tmpPath: `${manifestPath}.tmp.1.2`,
            backupBase64: Buffer.from(
              `${JSON.stringify(forgedManifestMeta, null, 2)}\n`,
              "utf8",
            ).toString("base64"),
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(existsSync(journalPath)).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);
    rmSync(journalPath, { force: true });

    // Consecutive --update-manifest before syncing enrichment basePackageSha256 must fail closed without creating a journal; once synchronized, interrupted second repins recover cleanly.
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const msBeforeThird = readSourceFixture(msPath);
    const msDoc = JSON.parse(msBeforeThird) as { release: string };
    msDoc.release = "2026-11-18.1";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    const firstRepin = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    const pkgAfterFirst = readFileSync(pkgPath, "utf8");
    const georefAfterFirst = readFileSync(georefPath, "utf8");
    const manifestAfterFirst = readFileSync(manifestPath, "utf8");

    msDoc.release = "2026-11-18.2";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_ENRICHMENT_PIN_DESYNC",
    );
    expect(existsSync(journalPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgAfterFirst);
    expect(readFileSync(georefPath, "utf8") === georefAfterFirst).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestAfterFirst);

    syncEnrichmentBasePin(tmp, firstRepin.packageSha256);
    msDoc.release = "2026-11-18.2";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    const syncJournal = {
      version: 1,
      targets: [
        {
          targetPath: pkgPath,
          tmpPath: `${pkgPath}.tmp.1.0`,
          backupBase64: Buffer.from(pkgAfterFirst, "utf8").toString("base64"),
        },
        {
          targetPath: georefPath,
          tmpPath: `${georefPath}.tmp.1.1`,
          backupBase64: Buffer.from(georefAfterFirst, "utf8").toString("base64"),
        },
        {
          targetPath: manifestPath,
          tmpPath: `${manifestPath}.tmp.1.2`,
          backupBase64: Buffer.from(manifestAfterFirst, "utf8").toString("base64"),
        },
      ],
    };
    // Interrupted --update-manifest after source refresh must roll back cleanly in normal mode before failing input-hash validation (pre-manifest-rename crash).
    writeFileSync(journalPath, `${JSON.stringify(syncJournal)}\n`);
    writeFileSync(pkgPath, '{"partialSecondRepin":true}\n');
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow(
      "REBUILD_INPUT_HASH_MISMATCH:overtureMsSha256",
    );
    expect(existsSync(journalPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgAfterFirst);
    expect(readFileSync(georefPath, "utf8") === georefAfterFirst).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestAfterFirst);

    const secondRepin = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    expect(existsSync(journalPath)).toBe(false);
    expect(secondRepin.inputReleases.overtureMsRelease).toBe("2026-11-18.2");
    const pkgAfterSecond = readFileSync(pkgPath, "utf8");
    const georefAfterSecond = readFileSync(georefPath, "utf8");
    const manifestAfterSecond = readFileSync(manifestPath, "utf8");
    const manifestRecoveryPinPath = path.join(
      tmp,
      "pipeline/cache/home-300m-manifest-recovery-pin.json",
    );
    expect(existsSync(manifestRecoveryPinPath)).toBe(false);

    // Without an independent recovery pin after manifest rename, recovery must fail closed leaving journal and disk untouched.
    writeFileSync(journalPath, `${JSON.stringify(syncJournal)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(existsSync(journalPath)).toBe(true);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgAfterSecond);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestAfterSecond);

    // Even with an authentic independent recovery pin on disk, a journal carrying forged old manifest metadata (filters/inputs) must fail closed.
    mkdirSync(path.dirname(manifestRecoveryPinPath), { recursive: true });
    const recoveryPinContent = `${JSON.stringify(
      {
        version: 1,
        packageSha256: firstRepin.packageSha256,
        manifestSha256: createHash("sha256").update(manifestAfterFirst).digest("hex"),
      },
      null,
      2,
    )}\n`;
    writeFileSync(manifestRecoveryPinPath, recoveryPinContent);
    const forgedPostRenameManifest = structuredClone(
      JSON.parse(manifestAfterFirst) as Record<string, unknown>,
    );
    (forgedPostRenameManifest["filters"] as Record<string, unknown>)["tampered"] = true;
    const forgedSyncJournal = structuredClone(syncJournal);
    forgedSyncJournal.targets[2]!.backupBase64 = Buffer.from(
      `${JSON.stringify(forgedPostRenameManifest, null, 2)}\n`,
      "utf8",
    ).toString("base64");
    writeFileSync(journalPath, `${JSON.stringify(forgedSyncJournal)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(existsSync(journalPath)).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestAfterSecond);

    // Crash after manifest rename with authentic independent pin + authentic journal must roll back all three files cleanly and remove the pin.
    writeFileSync(journalPath, `${JSON.stringify(syncJournal)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow(
      "REBUILD_INPUT_HASH_MISMATCH:overtureMsSha256",
    );
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(manifestRecoveryPinPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgAfterFirst);
    expect(readFileSync(georefPath, "utf8") === georefAfterFirst).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestAfterFirst);

    writeFileSync(pkgPath, pkgAfterSecond);
    writeFileSync(georefPath, georefAfterSecond);
    writeFileSync(manifestPath, manifestAfterSecond);
    msDoc.release = "2026-11-18.1";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    writeFileSync(manifestRecoveryPinPath, recoveryPinContent);
    writeFileSync(journalPath, `${JSON.stringify(syncJournal)}\n`);
    const rolledBackPinned = rebuildHome300m({ rootDir: tmp });
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(manifestRecoveryPinPath)).toBe(false);
    expect(rolledBackPinned.packageSha256).toBe(firstRepin.packageSha256);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgAfterFirst);
    expect(readFileSync(georefPath, "utf8") === georefAfterFirst).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestAfterFirst);

    msDoc.release = "2026-11-18.2";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    const reappliedSecond = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(manifestRecoveryPinPath)).toBe(false);
    expect(reappliedSecond.inputReleases.overtureMsRelease).toBe("2026-11-18.2");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 30_000);

test("rebuildHome300m preserves manifest recovery pin until post-commit journal sync succeeds", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-post-commit-pin-sync-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const journalPath = path.join(tmp, "pipeline/data/home-300m/.rebuild-write-journal.json");
    const manifestRecoveryPinPath = path.join(
      tmp,
      "pipeline/cache/home-300m-manifest-recovery-pin.json",
    );
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const msBeforeThird = readSourceFixture(msPath);
    const msDoc = JSON.parse(msBeforeThird) as { release: string };

    if (process.platform !== "win32") chmodSync(pkgPath, 0o644);
    const pkgBeforeThird = readFileSync(pkgPath, "utf8");
    const georefBeforeThird = readFileSync(georefPath, "utf8");
    const manifestBeforeThird = readFileSync(manifestPath, "utf8");
    const thirdJournal = {
      version: 1,
      targets: [
        {
          targetPath: pkgPath,
          tmpPath: `${pkgPath}.tmp.1.0`,
          backupBase64: Buffer.from(pkgBeforeThird, "utf8").toString("base64"),
          backupMode: statSync(pkgPath).mode & 0o777,
        },
        {
          targetPath: georefPath,
          tmpPath: `${georefPath}.tmp.1.1`,
          backupBase64: Buffer.from(georefBeforeThird, "utf8").toString("base64"),
        },
        {
          targetPath: manifestPath,
          tmpPath: `${manifestPath}.tmp.1.2`,
          backupBase64: Buffer.from(manifestBeforeThird, "utf8").toString("base64"),
        },
      ],
    };
    msDoc.release = "2026-11-18.1";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    const journalDirResolved = path.resolve(path.dirname(journalPath));
    const failPostCommitSync = (dirPath: string) => {
      if (path.resolve(dirPath) === journalDirResolved && !existsSync(journalPath)) {
        const err = new Error("EACCES: post-commit journal dir sync blocked") as Error & {
          code?: string;
        };
        err.code = "EACCES";
        throw err;
      }
      syncDirectory(dirPath);
    };
    expect(() =>
      rebuildHome300m({ rootDir: tmp, updateManifest: true, syncDir: failPostCommitSync }),
    ).toThrow("REBUILD_POST_COMMIT_SYNC_FAILED");
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(manifestRecoveryPinPath)).toBe(true);

    // Crash restoring the write journal while post-commit sync was unconfirmed authenticates via the preserved pin and rolls back cleanly.
    writeSourceFixture(msPath, msBeforeThird);
    const pendingCompanion = path.join(tmp, "pending-companion.json");
    const pinBeforeRecovery = readFileSync(manifestRecoveryPinPath);
    const manifestBeforeRecovery = readFileSync(manifestPath);
    renameSync(georefPath, pendingCompanion);
    for (const backupMode of [0o000, 0o200]) {
      const targets = thirdJournal.targets.map((entry) =>
        entry.targetPath === georefPath ? { ...entry, backupMode } : entry,
      );
      const journalText = JSON.stringify({ ...thirdJournal, targets });
      writeFileSync(journalPath, journalText, { mode: PRIVATE_FILE_MODE });
      expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      expect(existsSync(georefPath)).toBe(false);
      expect(readFileSync(journalPath, "utf8") === journalText).toBe(true);
      expect(readFileSync(manifestRecoveryPinPath).equals(pinBeforeRecovery)).toBe(true);
      expect(readFileSync(manifestPath).equals(manifestBeforeRecovery)).toBe(true);
    }
    renameSync(pendingCompanion, georefPath);
    writeFileSync(journalPath, `${JSON.stringify(thirdJournal)}\n`);
    const privateMode = statSync(manifestRecoveryPinPath).mode & 0o777;
    rmSync(pkgPath);
    let checkpointMode: number | undefined;
    expect(() =>
      rebuildHome300m({
        rootDir: tmp,
        syncDir(dir) {
          if (existsSync(pkgPath)) throw new Error("RECOVERY_TARGET_SYNC_FAILED");
          syncDirectory(dir);
          if (path.resolve(dir) === journalDirResolved) {
            const raw = readFileSync(journalPath, "utf8");
            const pending = JSON.parse(raw) as typeof thirdJournal;
            expect(raw === JSON.stringify(thirdJournal) + "\n").toBe(true);
            const marker =
              journalPath + ".mode." + createHash("sha256").update(raw).digest("hex") + ".0.600";
            checkpointMode = existsSync(marker)
              ? statSync(marker).mode & 0o777
              : pending.targets[0]?.backupMode;
          }
        },
      }),
    ).toThrow("RECOVERY_TARGET_SYNC_FAILED");
    expect(checkpointMode).toBe(privateMode);
    expect(existsSync(journalPath)).toBe(true);
    expect(existsSync(manifestRecoveryPinPath)).toBe(true);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgBeforeThird);
    expect(readFileSync(georefPath, "utf8") === georefBeforeThird).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestBeforeThird);
    expect(statSync(pkgPath).mode & 0o777).toBe(privateMode);
    const rolledBackAfterPostSyncFail = packageSummary(rebuildHome300m({ rootDir: tmp }));
    expect(rolledBackAfterPostSyncFail.inputReleases.overtureMsRelease).toBe("2026-11-18.0");
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(manifestRecoveryPinPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgBeforeThird);
    expect(readFileSync(georefPath, "utf8") === georefBeforeThird).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestBeforeThird);
    expect(statSync(pkgPath).mode & 0o777).toBe(privateMode);

    // Without a restored journal, retry clears the preserved pin only after journalDir sync succeeds.
    msDoc.release = "2026-11-18.1";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    expect(() =>
      rebuildHome300m({ rootDir: tmp, updateManifest: true, syncDir: failPostCommitSync }),
    ).toThrow("REBUILD_POST_COMMIT_SYNC_FAILED");
    expect(existsSync(manifestRecoveryPinPath)).toBe(true);
    expect(() => rebuildHome300m({ rootDir: tmp, syncDir: failPostCommitSync })).toThrow(
      "EACCES: post-commit journal dir sync blocked",
    );
    expect(existsSync(manifestRecoveryPinPath)).toBe(true);
    const syncedCleanly = packageSummary(rebuildHome300m({ rootDir: tmp }));
    expect(syncedCleanly.inputReleases.overtureMsRelease).toBe("2026-11-18.1");
    expect(existsSync(manifestRecoveryPinPath)).toBe(false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 15_000);

test("rebuildHome300m repins and recovers manifests written under an earlier extraction policy and rejects tampered journal policies", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-policy-change-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const journalPath = path.join(tmp, "pipeline/data/home-300m/.rebuild-write-journal.json");
    const recoveryPinPath = path.join(tmp, "pipeline/cache/home-300m-manifest-recovery-pin.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const sha256Of = (text: string) => createHash("sha256").update(text).digest("hex");
    const readManifest = () =>
      JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown> & {
        packageSha256: string;
        extractionPolicy: Record<string, unknown>;
      };

    // The pinned manifest was written by a pipeline revision with a wider disk, a lower
    // confidence floor and a smaller home quarantine than the current policy.
    const pinnedManifest = readManifest();
    const currentPolicy = pinnedManifest.extractionPolicy;
    const pinnedPackageSha256 = pinnedManifest.packageSha256;
    const originalManifestText = readFileSync(manifestPath, "utf8");
    const { precedence } = packageSummary(rebuildHome300m({ rootDir: tmp })).extractionPolicy;
    precedence.reverse();
    try {
      for (const updateManifest of [false, true]) {
        const next = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest }));
        expect(next.extractionPolicy).toEqual(currentPolicy);
        expect(readFileSync(manifestPath, "utf8")).toBe(originalManifestText);
      }
    } finally {
      precedence.reverse();
    }

    const earlierPolicy = {
      ...currentPolicy,
      retainDiskRadiusMetres: 320,
      openBuildingsMinConfidence: 0.65,
      homeExclusionRadiusMetres: 10,
    };
    expect(earlierPolicy).not.toEqual(currentPolicy);
    const earlierManifestText = `${JSON.stringify(
      { ...pinnedManifest, extractionPolicy: earlierPolicy },
      null,
      2,
    )}\n`;
    if (process.platform !== "win32") chmodSync(georefPath, PRIVATE_FILE_MODE);
    const originalGeorefMode = statSync(georefPath).mode & 0o777;
    writeFileSync(manifestPath, earlierManifestText);
    const pkgBefore = readFileSync(pkgPath, "utf8");
    const georefBefore = readFileSync(georefPath, "utf8");
    const msBefore = readSourceFixture(msPath);

    // Verification mode still holds the current policy against the pinned manifest.
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_MANIFEST_SUMMARY_MISMATCH");
    expect(readFileSync(manifestPath, "utf8")).toBe(earlierManifestText);

    expect(() => rebuildHome300m({ rootDir: tmp, writeCandidates: true })).toThrow(
      "REBUILD_MANIFEST_SUMMARY_MISMATCH",
    );
    expect(
      existsSync(path.join(path.dirname(manifestPath), "conflation-rules.candidates.json")),
    ).toBe(false);

    // A package-changing repin starts from the earlier-policy manifest and commits the current one.
    const msDoc = JSON.parse(msBefore) as { release: string };
    msDoc.release = "2026-11-18.1";
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    const repinned = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    expect(repinned.packageSha256).not.toBe(pinnedPackageSha256);
    expect(repinned.extractionPolicy).toEqual(currentPolicy);
    expect(readManifest().extractionPolicy).toEqual(currentPolicy);
    expect(readManifest().packageSha256).toBe(repinned.packageSha256);
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(recoveryPinPath)).toBe(false);
    expect(() => rebuildHome300m({ rootDir: tmp })).not.toThrow();
    const pkgAfterRepin = readFileSync(pkgPath, "utf8");
    const georefAfterRepin = readFileSync(georefPath, "utf8");
    const manifestAfterRepin = readFileSync(manifestPath, "utf8");

    // The same commit interrupted before its journal was deleted: backups and recovery pin still
    // describe the earlier-policy manifest.
    const interruptedJournal = (manifestBackupText: string, backupMode?: number) =>
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: `${pkgPath}.tmp.1.0`,
            backupBase64: Buffer.from(pkgBefore, "utf8").toString("base64"),
          },
          {
            targetPath: georefPath,
            tmpPath: `${georefPath}.tmp.1.1`,
            backupBase64: Buffer.from(georefBefore, "utf8").toString("base64"),
            backupMode,
          },
          {
            targetPath: manifestPath,
            tmpPath: `${manifestPath}.tmp.1.2`,
            backupBase64: Buffer.from(manifestBackupText, "utf8").toString("base64"),
          },
        ],
      })}\n`;
    const writeRecoveryPin = (manifestText: string) => {
      mkdirSync(path.dirname(recoveryPinPath), { recursive: true });
      writeFileSync(
        recoveryPinPath,
        `${JSON.stringify({
          version: 1,
          packageSha256: pinnedPackageSha256,
          manifestSha256: sha256Of(manifestText),
        })}\n`,
      );
    };
    const expectCommittedStateUntouched = () => {
      expect(existsSync(journalPath)).toBe(true);
      expect(readFileSync(pkgPath, "utf8")).toBe(pkgAfterRepin);
      expect(readFileSync(georefPath, "utf8") === georefAfterRepin).toBe(true);
      expect(readFileSync(manifestPath, "utf8")).toBe(manifestAfterRepin);
    };

    // A journal whose policy was edited no longer matches the pinned pre-transaction hash.
    const tamperedManifestText = `${JSON.stringify(
      {
        ...pinnedManifest,
        extractionPolicy: { ...earlierPolicy, retainDiskRadiusMetres: 5000 },
      },
      null,
      2,
    )}\n`;
    writeSourceFixture(msPath, msBefore);
    writeRecoveryPin(earlierManifestText);
    writeFileSync(journalPath, interruptedJournal(tamperedManifestText));
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_WRITE_JOURNAL_UNTRUSTED",
    );
    expectCommittedStateUntouched();

    // The pin authenticates the exact bytes, even for semantically identical historical JSON.
    writeFileSync(journalPath, interruptedJournal(earlierManifestText.trim()));
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expectCommittedStateUntouched();

    const genuineJournal = JSON.parse(interruptedJournal(earlierManifestText)) as {
      targets: Array<{ targetPath: string; tmpPath: string; backupBase64: string | null }>;
    };
    const stagedPackage = genuineJournal.targets[0]!.tmpPath;
    writeFileSync(stagedPackage, "pending");
    writeFileSync(journalPath, interruptedJournal(earlierManifestText, 0));
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expectCommittedStateUntouched();
    expect(existsSync(recoveryPinPath)).toBe(true);
    expect(existsSync(stagedPackage)).toBe(true);
    expect(statSync(georefPath).mode & 0o777).toBe(originalGeorefMode);

    for (const targets of [
      genuineJournal.targets.filter((t) => t.targetPath !== manifestPath),
      genuineJournal.targets.map((t) =>
        t.targetPath === manifestPath ? { ...t, backupBase64: null } : t,
      ),
    ]) {
      writeFileSync(journalPath, JSON.stringify({ ...genuineJournal, targets }));
      expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
      expectCommittedStateUntouched();
      expect(existsSync(recoveryPinPath)).toBe(true);
    }

    // A pre-transaction manifest must still carry a policy record, even when its hash is pinned.
    const policylessManifestText = `${JSON.stringify(
      { ...pinnedManifest, extractionPolicy: "legacy" },
      null,
      2,
    )}\n`;
    writeRecoveryPin(policylessManifestText);
    writeFileSync(journalPath, interruptedJournal(policylessManifestText));
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");
    expectCommittedStateUntouched();

    // The genuine journal restores the earlier-policy state byte for byte; verification then
    // reports the policy difference instead of distrusting the journal.
    writeRecoveryPin(earlierManifestText);
    writeFileSync(journalPath, interruptedJournal(earlierManifestText, originalGeorefMode));
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_MANIFEST_SUMMARY_MISMATCH");
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(recoveryPinPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgBefore);
    expect(readFileSync(georefPath, "utf8") === georefBefore).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(earlierManifestText);
    expect(statSync(georefPath).mode & 0o777).toBe(originalGeorefMode);
    expect(existsSync(stagedPackage)).toBe(false);

    // Recovery and repin in one run: the interrupted commit is rolled back, then redone.
    writeSourceFixture(msPath, JSON.stringify(msDoc));
    writeFileSync(pkgPath, pkgAfterRepin);
    writeFileSync(georefPath, georefAfterRepin);
    writeFileSync(manifestPath, manifestAfterRepin);
    writeRecoveryPin(earlierManifestText);
    writeFileSync(journalPath, interruptedJournal(earlierManifestText));
    const recoveredAndRepinned = packageSummary(
      rebuildHome300m({ rootDir: tmp, updateManifest: true }),
    );
    expect(recoveredAndRepinned.packageSha256).toBe(repinned.packageSha256);
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(recoveryPinPath)).toBe(false);
    expect(readFileSync(pkgPath, "utf8")).toBe(pkgAfterRepin);
    expect(readFileSync(georefPath, "utf8") === georefAfterRepin).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestAfterRepin);
    expect(statSync(georefPath).mode & 0o777).toBe(originalGeorefMode);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 30_000);

test("packagesMatchWithinFloatNoise only tolerates projected footprint vertices", () => {
  const manifest: WorldData["manifest"] = {
    schemaVersion: "1.0",
    datasetRevision: "noise",
    units: "metres",
    isSynthetic: false,
    frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
    chunks: [],
    assetHashes: {},
    licences: [],
    coverage: { quality: "inferred", sourceCount: 1 },
  };
  const make = (x: number, wallHeight = 6, source: Building["provenance"]["source"] = "osm") => {
    const building = {
      localId: "b-1",
      wallHeight,
      provenance: { source, quality: "source_only" as const },
      footprintKind: "footprint" as const,
      roofType: "flat" as const,
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [x, 0],
            [10, 0],
            [10, 10],
            [x, 0],
          ] as Position2[],
        ],
      },
    };
    return {
      manifest,
      world: { manifest, buildings: [building], roads: [], lots: [] },
    } satisfies WorldPackage;
  };
  const exact = make(1);
  expect(packagesMatchWithinFloatNoise(exact, make(1))).toBe(true);
  expect(packagesMatchWithinFloatNoise(exact, make(1 + 4e-10))).toBe(true);
  expect(
    packagesMatchWithinFloatNoise(exact, make(1 - HOST_FLOAT_NOISE_TOLERANCE_METRES / 2)),
  ).toBe(true);
  expect(
    packagesMatchWithinFloatNoise(exact, make(1 + HOST_FLOAT_NOISE_TOLERANCE_METRES * 2)),
  ).toBe(false);
  expect(packagesMatchWithinFloatNoise(exact, make(1, 6 + 4e-10))).toBe(false);
  const shared = structuredClone(exact);
  const shape = shared.world.buildings[0]!.geometry;
  if (shape.type !== "Polygon") throw new Error("Expected polygon fixture");
  const tuple = shape.coordinates[0]![0]!;
  Object.assign(shared.world, { roads: [{ polylineENU: [tuple] }] });
  const independent = structuredClone(shared);
  expect(packagesMatchWithinFloatNoise(independent, shared)).toBe(true);
  Object.assign(independent.world.roads[0]!, { polylineENU: [[tuple[0] + 1e-10, tuple[1]]] });
  expect(packagesMatchWithinFloatNoise(independent, shared)).toBe(false);
  for (const ordinate of [String(tuple[1]), [tuple[1]], null, Number.POSITIVE_INFINITY]) {
    const invalid = structuredClone(exact);
    Object.assign(invalid.world.buildings[0]!.geometry.coordinates[0]![0]!, { 1: ordinate });
    const roundTrip = JSON.parse(JSON.stringify(invalid)) as WorldPackage;
    expect(packagesMatchWithinFloatNoise(exact, invalid)).toBe(false);
    expect(packagesMatchWithinFloatNoise(exact, roundTrip)).toBe(false);
    expect(packagesMatchWithinFloatNoise(roundTrip, exact)).toBe(false);
  }
  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(packagesMatchWithinFloatNoise(exact, make(invalid))).toBe(false);
    expect(packagesMatchWithinFloatNoise(make(invalid), make(invalid))).toBe(false);
    const invalidHeight = structuredClone(exact);
    Object.assign(invalidHeight.world.buildings[0]!, { wallHeight: invalid });
    expect(packagesMatchWithinFloatNoise(invalidHeight, structuredClone(invalidHeight))).toBe(
      false,
    );
    expect(packagesMatchWithinFloatNoise(invalidHeight, invalidHeight)).toBe(false);
  }
  expect(packagesMatchWithinFloatNoise(make(1, 6, "survey"), make(1 + 4e-10, 6, "survey"))).toBe(
    false,
  );
  expect(
    packagesMatchWithinFloatNoise(
      make(1, 6, "manual_override"),
      make(1 + 4e-10, 6, "manual_override"),
    ),
  ).toBe(false);
  const withPart = (x: number): WorldPackage => {
    const b = make(1).world.buildings[0]!;
    const part = make(x).world.buildings[0]!;
    return {
      ...exact,
      world: {
        ...exact.world,
        buildings: [
          {
            ...b,
            parts: [
              {
                ...part,
                localId: "part",
                geometry: { type: "MultiPolygon", coordinates: [part.geometry.coordinates] },
              },
            ],
          },
        ],
      },
    };
  };
  expect(packagesMatchWithinFloatNoise(withPart(1), withPart(1 + 4e-10))).toBe(true);
  expect(packagesMatchWithinFloatNoise(withPart(1), withPart(1 + 2e-9))).toBe(false);
  const withMetadata = (x: number) => ({
    ...exact,
    manifest: { ...manifest, metadata: { geometry: { coordinates: [[x, 0]] } } },
  });
  expect(packagesMatchWithinFloatNoise(withMetadata(1), withMetadata(1 + 4e-10))).toBe(false);
  const reordered = make(1);
  const { localId, ...rest } = reordered.world.buildings[0]!;
  reordered.world.buildings[0] = { ...rest, localId };
  expect(packagesMatchWithinFloatNoise(exact, reordered)).toBe(false);
  const renamed = make(1);
  renamed.world.buildings[0]!.localId = "b-2";
  expect(packagesMatchWithinFloatNoise(exact, renamed)).toBe(false);
  const extraVertex = make(1);
  extraVertex.world.buildings[0]!.geometry.coordinates[0]!.push([1, 0]);
  expect(packagesMatchWithinFloatNoise(exact, extraVertex)).toBe(false);
  expect(packagesMatchWithinFloatNoise({ ...exact, overrides: [] }, exact)).toBe(false);
  expect(packagesMatchWithinFloatNoise(null, exact)).toBe(false);
  const malformed = (coordinates: unknown) => ({
    ...exact,
    world: {
      ...exact.world,
      buildings: [{ ...exact.world.buildings[0], geometry: { type: "Polygon", coordinates } }],
    },
  });
  expect(
    packagesMatchWithinFloatNoise(
      malformed([
        [
          ["1", 0],
          [10, 0],
          [10, 10],
          [1, 0],
        ],
      ]),
      exact,
    ),
  ).toBe(false);
  expect(
    packagesMatchWithinFloatNoise(malformed([[{ 0: 1, 1: 0 }, [10, 0], [10, 10], [1, 0]]]), exact),
  ).toBe(false);
});

test("rebuildHome300m keeps a pinned package that differs from this host's rebuild only by coordinate float noise", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-float-noise-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const pinnedPkgText = readFileSync(pkgPath, "utf8");
    const pinnedGeorefText = readFileSync(georefPath, "utf8");
    const pinnedManifestText = readFileSync(manifestPath, "utf8");

    // Pins the package, georef and manifest in the temp root to an edited copy of the package.
    const pinEditedPackage = (edit: (building: Building) => void) => {
      const doc = JSON.parse(pinnedPkgText) as { world: { buildings: Building[] } };
      const target = doc.world.buildings.find(
        (b) => b.provenance.source === "osm" && b.geometry.type === "Polygon",
      );
      if (!target) throw new Error("expected a re-projected OSM polygon in the pinned package");
      edit(target);
      const text = JSON.stringify(doc);
      const packageSha256 = createHash("sha256").update(text).digest("hex");
      writeFileSync(pkgPath, text);
      writeFileSync(
        georefPath,
        `${JSON.stringify({ ...(JSON.parse(pinnedGeorefText) as object), packageSha256 }, null, 2)}\n`,
      );
      writeFileSync(
        manifestPath,
        `${JSON.stringify({ ...(JSON.parse(pinnedManifestText) as object), packageSha256 }, null, 2)}\n`,
      );
      return { text, packageSha256 };
    };
    const shiftFirstVertex = (delta: number) => (building: Building) => {
      if (building.geometry.type !== "Polygon") throw new Error("expected a Polygon footprint");
      const ring = building.geometry.coordinates[0]!;
      // The closing vertex repeats the first one, so both move together.
      ring[0]![0] += delta;
      ring[ring.length - 1]![0] += delta;
    };

    // Half a nanometre is what a host with a differently rounded sin/cos produces.
    const noisy = pinEditedPackage(shiftFirstVertex(5e-10));
    // Georef and manifest alone cannot promote a modified disk package to a projection reference.
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_OUTPUT_HASH_MISMATCH");
    expect(readFileSync(pkgPath, "utf8")).toBe(noisy.text);
    syncEnrichmentBasePin(tmp, noisy.packageSha256);
    const kept = packageSummary(rebuildHome300m({ rootDir: tmp }));
    expect(kept.packageSha256).toBe(noisy.packageSha256);
    expect(kept.conflation).toEqual({ resolvedCount: 62, unresolvedCount: 0 });
    expect(readFileSync(pkgPath, "utf8")).toBe(noisy.text);
    // Asking for bit-exact floats turns the same difference back into drift.
    expect(() => rebuildHome300m({ rootDir: tmp, exactFloats: true })).toThrow(
      "REBUILD_OUTPUT_HASH_MISMATCH",
    );
    expect(readFileSync(pkgPath, "utf8")).toBe(noisy.text);

    // Once the package itself is lost there is nothing to reconcile with: a host that cannot
    // reproduce the pinned floats refuses to repair rather than write a differently hashed file.
    const truncated = '{"truncated":true\n';
    writeFileSync(pkgPath, truncated);
    expect(() => rebuildHome300m({ rootDir: tmp, repairCanonicalPackage: true })).toThrow(
      "REBUILD_OUTPUT_HASH_MISMATCH",
    );
    expect(readFileSync(pkgPath, "utf8")).toBe(truncated);
    expect(
      readdirSync(path.join(tmp, "pipeline/cache")).filter((name) => name.startsWith("damaged-")),
    ).toEqual([]);

    // Ten micrometres is real geometry drift, not float noise.
    const drifted = pinEditedPackage(shiftFirstVertex(1e-5));
    syncEnrichmentBasePin(tmp, drifted.packageSha256);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_OUTPUT_HASH_MISMATCH");
    expect(readFileSync(pkgPath, "utf8")).toBe(drifted.text);

    // Noise-sized changes outside geometry coordinates are never reconciled.
    const retagged = pinEditedPackage((building) => {
      building.wallHeight = (building.wallHeight ?? 0) + 5e-10;
    });
    syncEnrichmentBasePin(tmp, retagged.packageSha256);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_OUTPUT_HASH_MISMATCH");
    expect(readFileSync(pkgPath, "utf8")).toBe(retagged.text);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 30_000);

test("a real input change below projection tolerance is rebuilt, not reconciled", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-subnanometre-input-"));
  try {
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    copyRebuildInputs(path.join(repoRoot, "pipeline/data/home-300m"), inputDir);
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const hostPin = rebuildHome300m({
      rootDir: tmp,
      updateManifest: true,
      exactFloats: true,
    }).packageSha256;
    syncEnrichmentBasePin(tmp, hostPin);
    const before = JSON.parse(readFileSync(pkgPath, "utf8")) as WorldPackage;
    const gobPath = path.join(inputDir, "open-buildings-350m.offsets.json");
    const gob = JSON.parse(readSourceFixture(gobPath)) as { features: GeoJsonFeature[] };
    const kept = before.world.buildings.filter((b) => b.provenance.source === "open_buildings");
    const feature = gob.features.find(
      (f) => f.geometry?.type === "Polygon" && kept.some((b) => b.localId.endsWith(String(f.id))),
    );
    if (feature?.geometry?.type !== "Polygon")
      throw new Error("expected a retained projected footprint");
    // Nudge each latitude by about one ULP (including the duplicate closing vertex).
    for (const ring of feature.geometry.coordinates) {
      for (const pos of ring) pos[1] = pos[1]! * (1 + Number.EPSILON);
    }
    writeSourceFixture(gobPath, JSON.stringify(gob));
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow(
      "REBUILD_INPUT_HASH_MISMATCH:openBuildingsSha256",
    );

    const candidate = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect(candidate.packageSha256).not.toBe(hostPin);
    const updated = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect(updated.packageSha256).toBe(candidate.packageSha256);
    expect(updated.packageSha256).not.toBe(hostPin);
    const after = JSON.parse(readFileSync(pkgPath, "utf8")) as WorldPackage;
    expect(packagesMatchWithinFloatNoise(before, after)).toBe(true);
    expect(rebuildHome300m({ rootDir: tmp, exactFloats: true }).packageSha256).toBe(
      updated.packageSha256,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 30_000);

test("rebuildHome300m recovers input-only repins cleanly when manifest hashes change without changing packageSha256", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-input-only-repin-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const journalPath = path.join(tmp, "pipeline/data/home-300m/.rebuild-write-journal.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");

    // With changed inputs the builder must use exact host floats, even for a whitespace-only edit.
    const hostPin = rebuildHome300m({ rootDir: tmp, updateManifest: true, exactFloats: true });
    syncEnrichmentBasePin(tmp, hostPin.packageSha256);
    const msDoc = JSON.parse(readSourceFixture(msPath)) as Record<string, unknown>;
    const manifestBeforeReformat = readFileSync(manifestPath, "utf8");
    const parsedBeforeReformat = JSON.parse(manifestBeforeReformat) as {
      packageSha256: string;
      inputs: { overtureMsSha256: string };
    };
    writeSourceFixture(msPath, `${JSON.stringify(msDoc, null, 2)}\n`);

    const staleManifestTmp = `${manifestPath}.tmp.99999.2.abcdef012345`;
    writeFileSync(staleManifestTmp, '{"partial":"manifest"}\n');
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow(
      "REBUILD_INPUT_HASH_MISMATCH:overtureMsSha256",
    );
    expect(existsSync(staleManifestTmp)).toBe(false);
    expect(existsSync(journalPath)).toBe(false);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestBeforeReformat);

    const candWhileDirty = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in candWhileDirty ? candWhileDirty.mode : undefined).toBe("write-candidates");

    writeFileSync(
      pkgPath,
      `${JSON.stringify(JSON.parse(readFileSync(pkgPath, "utf8")), null, 2)}\n`,
    );
    const staleManifestTmp2 = `${manifestPath}.tmp.99998.2.fedcba987654`;
    writeFileSync(staleManifestTmp2, '{"partial":"repin"}\n');
    const inputOnlyRepin = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    expect(existsSync(staleManifestTmp2)).toBe(false);
    expect(existsSync(journalPath)).toBe(false);
    expect(inputOnlyRepin.packageSha256).toBe(parsedBeforeReformat.packageSha256);
    expect(inputOnlyRepin.inputs.overtureMsSha256).not.toBe(
      parsedBeforeReformat.inputs.overtureMsSha256,
    );
    expect(readFileSync(pkgPath, "utf8")).not.toContain("\n  ");

    const normalAfterInputOnly = rebuildHome300m({ rootDir: tmp });
    expect(normalAfterInputOnly.packageSha256).toBe(parsedBeforeReformat.packageSha256);
    const candAfterInputOnly = rebuildHome300m({ rootDir: tmp, writeCandidates: true });
    expect("mode" in candAfterInputOnly ? candAfterInputOnly.mode : undefined).toBe(
      "write-candidates",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 15_000);

test("rebuildHome300m filters Open Buildings confidence to the closed [0.7, 1] interval", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-gob-conf-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      world: { buildings: Array<{ localId: string; provenance: { source: string } }> };
    };
    const survivingGob = pkg.world.buildings.filter(
      (b) => b.provenance.source === "open_buildings",
    );

    const gobPath = path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json");
    const gob = JSON.parse(readSourceFixture(gobPath)) as {
      type: "FeatureCollection";
      release: string;
      licence: string;
      features: Array<{
        type: "Feature";
        id: string;
        properties: Record<string, unknown>;
        geometry: { type: "Polygon"; coordinates: number[][][] };
      }>;
    };
    const matched = gob.features.filter((f) =>
      survivingGob.some((b) => b.localId.includes(String(f.id))),
    );
    expect(matched.length).toBeGreaterThanOrEqual(5);
    const seedFeature = matched[0]!;
    const boundaryCases: Array<[unknown, number]> = [
      [0.69, 0],
      [0.7, 1],
      [1.0, 1],
      [1.2, 0],
      ["0.9", 0],
    ];
    const rejectedHashes: string[] = [];
    const acceptedHashes: string[] = [];
    for (const [score, expectedKept] of boundaryCases) {
      gob.features = [
        {
          ...seedFeature,
          properties: { ...seedFeature.properties, confidence: score },
        },
      ];
      writeSourceFixture(gobPath, JSON.stringify(gob));

      const summary = rebuildHome300m({
        rootDir: tmp,
        writeCandidates: true,
        allowUnpinnedInputs: true,
      });
      if (!("mode" in summary)) throw new Error("EXPECTED_WRITE_CANDIDATES_SUMMARY");
      expect(summary.buildings.bySource["open_buildings"] ?? 0).toBe(expectedKept);
      if (expectedKept === 0) {
        rejectedHashes.push(summary.packageSha256);
      } else {
        acceptedHashes.push(summary.packageSha256);
      }
    }
    expect(rejectedHashes).toHaveLength(3);
    expect(acceptedHashes).toHaveLength(2);
    expect(new Set(rejectedHashes).size).toBe(1);
    expect(new Set(acceptedHashes).size).toBe(1);
    expect(acceptedHashes[0]).not.toBe(rejectedHashes[0]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildVehicleLaneSamples rejects unsupported unequal-deck vehicle transitions and preserves same-deck clearance", () => {
  const prov = { source: "osm" as const, quality: "source_only" as const };
  const uphillRoads: WorldData["roads"] = [
    {
      localId: "arm-low",
      polylineENU: [
        [-60, 0],
        [0, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 26,
      elevationLayer: 0,
      structure: "surface",
      direction: "forward",
      surface: "asphalt",
      baseElevation: 2.0,
      provenance: prov,
    },
    {
      localId: "arm-high",
      polylineENU: [
        [0, 0],
        [0, 60],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 26,
      elevationLayer: 0,
      structure: "surface",
      direction: "forward",
      surface: "asphalt",
      baseElevation: 2.9,
      provenance: prov,
    },
    {
      localId: "arm-branch",
      polylineENU: [
        [0, 0],
        [60, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      elevationLayer: 0,
      structure: "surface",
      direction: "reverse",
      surface: "asphalt",
      baseElevation: 2.0,
      provenance: prov,
    },
  ];
  const uphillSamples = buildVehicleLaneSamples(uphillRoads);
  const sameDeckTurnRoads: WorldData["roads"] = [
    uphillRoads[0]!,
    {
      ...uphillRoads[1]!,
      baseElevation: 2.0,
    },
    uphillRoads[2]!,
  ];
  const sameDeckSamples = buildVehicleLaneSamples(sameDeckTurnRoads);
  const box = (
    localId: string,
    baseElevation: number,
    wallHeight: number,
  ): WorldData["buildings"][number] => ({
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-5.93, 5.72],
          [-5.73, 5.72],
          [-5.73, 5.92],
          [-5.93, 5.92],
          [-5.93, 5.72],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation,
    wallHeight,
    roofType: "flat",
    provenance: prov,
    attributes: { wallHeight: prov },
  });

  // Unsupported unequal 2.0 m -> 2.9 m vehicle transitions are rejected, so no phantom ramp sweeps hit overhead boxes.
  expect(checkVehicleLaneIntrusion(box("unequal-overhang", 6.75, 2.0), uphillSamples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });
  expect(checkVehicleLaneIntrusion(box("unequal-mid-ramp", 2.6, 2.0), uphillSamples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  // Same-deck 2.0 m -> 2.0 m turns keep full swept vehicle clearance at 2.0 m while passing underneath (< 2.0 - 1.1 m) and overhead.
  expect(checkVehicleLaneIntrusion(box("same-low-under", 0, 0.85), sameDeckSamples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });
  expect(checkVehicleLaneIntrusion(box("same-deck-hit", 2.5, 2.0), sameDeckSamples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
  expect(checkVehicleLaneIntrusion(box("same-above-deck", 6.75, 2.0), sameDeckSamples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });
});

test("buildVehicleLaneSamples applies signalIntersection entry policy on short opposing-axis links", () => {
  const prov = { source: "osm" as const, quality: "source_only" as const };
  const sigRoads: WorldData["roads"] = [
    {
      localId: "w-arm",
      polylineENU: [
        [-60, 0],
        [0, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
    {
      localId: "n0-arm",
      polylineENU: [
        [0, -60],
        [0, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
    {
      localId: "link-mid",
      polylineENU: [
        [0, 0],
        [8, -5],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 4,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
    {
      localId: "e-arm",
      polylineENU: [
        [8, -5],
        [68, -5],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
    {
      localId: "s1-arm",
      polylineENU: [
        [8, -5],
        [8, 55],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 10,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
  ];
  const obstacle: WorldData["buildings"][number] = {
    localId: "signal-turn-obstacle",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [3.7, 0.45],
          [3.8, 0.45],
          [3.8, 0.55],
          [3.7, 0.55],
          [3.7, 0.45],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 0,
    wallHeight: 4,
    roofType: "flat",
    provenance: prov,
    attributes: { wallHeight: prov },
  };
  const signalIntersection = { centerX: 4, centerZ: -2.5, innerRadius: 12 };
  expect(checkVehicleLaneIntrusion(obstacle, buildVehicleLaneSamples(sigRoads))).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });
  expect(
    checkVehicleLaneIntrusion(obstacle, buildVehicleLaneSamples(sigRoads, { signalIntersection })),
  ).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("rebuildHome300m routes STANDALONE_OUTER_REQUIRES_REVIEW to explicit conflation decisions while rejecting geometry errors", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-osm-review-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const osmPath = path.join(inputDir, "osm-buildings-350m.offsets.json");
    const msPath = path.join(inputDir, "overture-ms-350m.offsets.json");
    const gobPath = path.join(inputDir, "open-buildings-350m.offsets.json");
    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const candidatesPath = path.join(inputDir, "conflation-rules.candidates.json");

    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      gobPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const corners = [
      toLonLat(-220, -60),
      toLonLat(-212, -60),
      toLonLat(-212, -52),
      toLonLat(-220, -52),
    ];
    const outerNodes = corners.map((c, idx) => ({
      type: "node" as const,
      id: 999100 + idx,
      lon: c.lon,
      lat: c.lat,
    }));
    const outerNodeIds = [...outerNodes.map((n) => n.id), outerNodes[0]!.id];
    const innerCorners = [
      toLonLat(-218, -58),
      toLonLat(-214, -58),
      toLonLat(-214, -54),
      toLonLat(-218, -54),
    ];
    const innerNodes = innerCorners.map((c, idx) => ({
      type: "node" as const,
      id: 999200 + idx,
      lon: c.lon,
      lat: c.lat,
    }));
    const innerNodeIds = [...innerNodes.map((n) => n.id), innerNodes[0]!.id];

    const writeReviewOsm = (
      relationTags: Record<string, string>,
      innerWayTags?: Record<string, string>,
    ) => {
      writeSourceFixture(
        osmPath,
        JSON.stringify({
          version: 0.6,
          source: "OpenStreetMap API v0.6 map.json",
          licence: "ODbL-1.0",
          fetchedAt: "2026-12-02T02:38:01Z",
          attribution: "© OpenStreetMap contributors (ODbL 1.0)",
          elements: [
            ...outerNodes,
            ...innerNodes,
            {
              type: "way",
              id: 999801,
              nodes: outerNodeIds,
              tags: { building: "yes", height: "14" },
            },
            {
              type: "way",
              id: 999802,
              nodes: innerNodeIds,
              ...(innerWayTags ? { tags: innerWayTags } : {}),
            },
            {
              type: "relation",
              id: 999002,
              tags: relationTags,
              members: [
                { type: "way", ref: 999801, role: "outer" },
                { type: "way", ref: 999802, role: "inner" },
              ],
            },
          ],
        }),
      );
    };

    const captureReviewIds = (): { relationId: string; wayId: string } => {
      let caught = "";
      try {
        rebuildHome300m({
          rootDir: tmp,
          writeCandidates: true,
          allowUnpinnedInputs: true,
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      expect(caught).toContain("REBUILD_UNRESOLVED_OSM_REVIEW:");
      const pairs = JSON.parse(caught.slice(caught.indexOf("["))) as Array<[string, string]>;
      const pairIds = pairs.flat();
      const relationId = pairIds.find((id) => id.includes("relation-999002"));
      const wayId = pairIds.find((id) => id.includes("way-999801"));
      expect(relationId).toBeDefined();
      expect(wayId).toBeDefined();
      return { relationId: relationId!, wayId: wayId! };
    };

    // Co-planar courtyarded multipolygon + standalone outer way fails closed until decided, then preserves explicit choice over solid outer area.
    writeReviewOsm({ type: "multipolygon", building: "yes" });
    writeFileSync(rulesPath, "[]\n");
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_UNRESOLVED_CONFLATION",
    );
    const { relationId, wayId } = captureReviewIds();
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: relationId,
            duplicateBuildingId: wayId,
            reason: "preserve courtyarded relation over duplicate solid outer way",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const candOverlap = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in candOverlap ? candOverlap.mode : undefined).toBe("write-candidates");
    const overlapRules = JSON.parse(readFileSync(candidatesPath, "utf8")) as Array<{
      primaryBuildingId: string;
      duplicateBuildingId: string;
      action?: string;
    }>;
    expect(
      overlapRules.some(
        (r) =>
          r.primaryBuildingId === relationId &&
          r.duplicateBuildingId === wayId &&
          (r.action ?? "suppress") === "suppress",
      ),
    ).toBe(true);
    const resolvedOverlap = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, resolvedOverlap.packageSha256);
    expect(
      "buildings" in resolvedOverlap ? (resolvedOverlap.buildings.bySource["osm"] ?? 0) : 0,
    ).toBe(1);
    const rebuiltOverlapPkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(rebuiltOverlapPkg.ok).toBe(true);
    const keptCourtyard = rebuiltOverlapPkg.ok
      ? rebuiltOverlapPkg.world.buildings.find((b) => b.localId === relationId)
      : undefined;
    expect(keptCourtyard?.geometry.type).toBe("Polygon");
    expect(keptCourtyard?.geometry.coordinates).toHaveLength(2);

    // Vertically disjoint courtyarded multipolygon + standalone outer way also fails closed in both rebuild and writeCandidates until explicitly decided.
    writeReviewOsm({
      type: "multipolygon",
      building: "yes",
      "building:min_height": "20",
      height: "30",
    });
    writeFileSync(rulesPath, "[]\n");
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_UNRESOLVED_OSM_REVIEW",
    );
    captureReviewIds();
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: relationId,
            duplicateBuildingId: wayId,
            action: "keep-both",
            reason: "vertically disjoint courtyarded multipolygon above standalone outer way",
          },
        ],
        null,
        2,
      )}\n`,
    );
    rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true });
    const disjointRules = JSON.parse(readFileSync(candidatesPath, "utf8")) as Array<{
      primaryBuildingId: string;
      duplicateBuildingId: string;
      action?: string;
    }>;
    expect(
      disjointRules.some(
        (r) =>
          r.primaryBuildingId === relationId &&
          r.duplicateBuildingId === wayId &&
          r.action === "keep-both",
      ),
    ).toBe(true);
    const resolvedDisjoint = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, resolvedDisjoint.packageSha256);
    expect(
      "buildings" in resolvedDisjoint ? (resolvedDisjoint.buildings.bySource["osm"] ?? 0) : 0,
    ).toBe(2);
    const rebuiltDisjointPkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(rebuiltDisjointPkg.ok).toBe(true);
    const disjointCourtyard = rebuiltDisjointPkg.ok
      ? rebuiltDisjointPkg.world.buildings.find((b) => b.localId === relationId)
      : undefined;
    expect(disjointCourtyard?.geometry.type).toBe("Polygon");
    expect(disjointCourtyard?.geometry.coordinates).toHaveLength(2);

    // Part-only relation sharing standalone outer building way must also fail closed until explicitly decided.
    writeReviewOsm(
      {
        type: "multipolygon",
        "building:part": "yes",
        height: "30",
      },
      {
        "building:part": "yes",
        height: "8",
      },
    );
    writeFileSync(rulesPath, "[]\n");
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_UNRESOLVED_OSM_REVIEW",
    );
    const partReview = captureReviewIds();
    expect(partReview.relationId).toContain("part-");
    expect(partReview.wayId).toContain("building-");
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: partReview.relationId,
            duplicateBuildingId: partReview.wayId,
            action: "keep-both",
            reason:
              "preserve courtyard perimeter part relation and atrium partition inside standalone outer way",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const partCand = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in partCand ? partCand.mode : undefined).toBe("write-candidates");
    const partCandRules = JSON.parse(readFileSync(candidatesPath, "utf8")) as Array<{
      primaryBuildingId: string;
      duplicateBuildingId: string;
      action?: string;
    }>;
    expect(
      partCandRules.some(
        (r) =>
          r.primaryBuildingId === partReview.relationId &&
          r.duplicateBuildingId === partReview.wayId &&
          r.action === "keep-both",
      ),
    ).toBe(true);
    const parentWithPartSummary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, parentWithPartSummary.packageSha256);
    const rebuiltPartPkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(rebuiltPartPkg.ok).toBe(true);
    const parentWithPart = rebuiltPartPkg.ok
      ? rebuiltPartPkg.world.buildings.find((b) => b.localId === partReview.wayId)
      : undefined;
    expect(parentWithPart?.parts).toHaveLength(2);
    expect(parentWithPart?.parts?.some((p) => p.localId === partReview.relationId)).toBe(true);

    writeReviewOsm({
      type: "multipolygon",
      "building:part": "yes",
      height: "14",
    });
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: partReview.wayId,
            duplicateBuildingId: partReview.relationId,
            action: "suppress",
            reason: "drop duplicate coplanar part relation in favor of outer building",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const suppressedPartSummary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, suppressedPartSummary.packageSha256);
    const suppressedPartPkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(suppressedPartPkg.ok).toBe(true);
    const parentWithoutPart = suppressedPartPkg.ok
      ? suppressedPartPkg.world.buildings.find((b) => b.localId === partReview.wayId)
      : undefined;
    expect(parentWithoutPart?.parts).toBeUndefined();

    // Shared outer way covered by one matching relation and one independent part relation must never lose its review diagnostic.
    const extraInnerCorners = [
      toLonLat(-219.5, -59.5),
      toLonLat(-218.5, -59.5),
      toLonLat(-218.5, -58.5),
      toLonLat(-219.5, -58.5),
    ];
    const extraInnerNodes = extraInnerCorners.map((c, idx) => ({
      type: "node" as const,
      id: 999300 + idx,
      lon: c.lon,
      lat: c.lat,
    }));
    const extraInnerNodeIds = [...extraInnerNodes.map((n) => n.id), extraInnerNodes[0]!.id];
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...outerNodes,
          ...innerNodes,
          ...extraInnerNodes,
          {
            type: "way",
            id: 999801,
            nodes: outerNodeIds,
            tags: { building: "yes", height: "14" },
          },
          { type: "way", id: 999802, nodes: innerNodeIds },
          { type: "way", id: 999803, nodes: extraInnerNodeIds },
          {
            type: "relation",
            id: 999001,
            tags: { type: "multipolygon", building: "yes", height: "14" },
            members: [
              { type: "way", ref: 999801, role: "outer" },
              { type: "way", ref: 999803, role: "inner" },
            ],
          },
          {
            type: "relation",
            id: 999002,
            tags: { type: "multipolygon", "building:part": "yes", height: "30" },
            members: [
              { type: "way", ref: 999801, role: "outer" },
              { type: "way", ref: 999802, role: "inner" },
            ],
          },
        ],
      }),
    );
    writeFileSync(rulesPath, "[]\n");
    const sharedPartPair = captureReviewIds();
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: sharedPartPair.relationId,
            duplicateBuildingId: sharedPartPair.wayId,
            action: "keep-both",
            reason: "resolve part relation first to expose remaining matching-relation review",
          },
        ],
        null,
        2,
      )}\n`,
    );
    let sharedBuildingReviewCaught = "";
    try {
      rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true });
    } catch (err) {
      sharedBuildingReviewCaught = err instanceof Error ? err.message : String(err);
    }
    expect(sharedBuildingReviewCaught).toContain("REBUILD_UNRESOLVED_OSM_REVIEW:");
    expect(sharedBuildingReviewCaught).toContain("relation-999001");
    expect(sharedBuildingReviewCaught).toContain("way-999801");

    // Severity: "error" diagnostics must remain fatal.
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...outerNodes.slice(0, 3),
          { type: "way", id: 999805, nodes: [999100, 999101, 999102] },
          {
            type: "relation",
            id: 999005,
            tags: { type: "multipolygon", building: "yes" },
            members: [{ type: "way", ref: 999805, role: "outer" }],
          },
        ],
      }),
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "OSM_DIAGNOSTICS_PRESENT",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildVehicleLaneSamples excludes unused lane heads/tails beyond connector endpoints and perimeter limits", () => {
  const prov = { source: "osm" as const, quality: "source_only" as const };
  const tRoads: WorldData["roads"] = [
    {
      localId: "t-w",
      polylineENU: [
        [-260, 0],
        [0, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 7,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
    {
      localId: "t-e",
      polylineENU: [
        [0, 0],
        [260, 0],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 7,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
    {
      localId: "t-s",
      polylineENU: [
        [0, 0],
        [0, 260],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 7,
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
  ];
  const strips = buildRoadStrips(tRoads);
  const samples = buildVehicleLaneSamples(tRoads);
  const mkBox = (
    localId: string,
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
  ): Building => ({
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [minX, minZ],
          [maxX, minZ],
          [maxX, maxZ],
          [minX, maxZ],
          [minX, minZ],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 0,
    wallHeight: 4,
    roofType: "flat",
    provenance: prov,
    attributes: { wallHeight: prov },
  });

  // Across the dead side of the T-junction (north of t-w/t-e), an unsampled bus/car tail past connector departure at z = 0 would protrude into z < -3.5.
  const northOfJunction = mkBox("north-of-t", -3, -5.2, 3, -3.7);
  expect(measureRoadIntrusion(northOfJunction, strips).totalOverlapArea).toBe(0);
  expect(checkVehicleLaneIntrusion(northOfJunction, samples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  // Check unused head [0, entryS) on a one-way southbound stem and unused tail (fromS, length] on a one-way northbound stem independently.
  const oneWayStem = (dir: "forward" | "reverse"): WorldData["roads"] => [
    tRoads[0]!,
    tRoads[1]!,
    { ...tRoads[2]!, direction: dir },
  ];
  expect(
    checkVehicleLaneIntrusion(northOfJunction, buildVehicleLaneSamples(oneWayStem("forward"))),
  ).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });
  expect(
    checkVehicleLaneIntrusion(northOfJunction, buildVehicleLaneSamples(oneWayStem("reverse"))),
  ).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  // The perimeter exit fade interval immediately past exitS (~224.99 m + 1.613 m fade travel) is sampled for intrusion, whereas poses past the fade window and past x = 260 m are excluded.
  const insideFadeInterval = mkBox("inside-fade-interval", 225.4, 0.5, 226.4, 3.0);
  expect(checkVehicleLaneIntrusion(insideFadeInterval, samples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
  const pastFadeBeforeRoadEnd = mkBox("past-fade-before-road-end", 235, 0.5, 240, 3.0);
  expect(measureRoadIntrusion(pastFadeBeforeRoadEnd, strips).totalOverlapArea).toBeGreaterThan(0);
  expect(checkVehicleLaneIntrusion(pastFadeBeforeRoadEnd, samples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });
  const pastPerimeterEnd = mkBox("past-perimeter-end", 260.2, -3, 263, 3);
  expect(measureRoadIntrusion(pastPerimeterEnd, strips).totalOverlapArea).toBe(0);
  expect(checkVehicleLaneIntrusion(pastPerimeterEnd, samples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  // Traversed lane body and turn connector interior still flag non-alley intrusion.
  expect(checkVehicleLaneIntrusion(mkBox("active-stem", -2, 20, 2, 24), samples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
  expect(checkVehicleLaneIntrusion(mkBox("active-turn", -1.5, -1.5, 1.5, 1.5), samples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("buildVehicleLaneSamples sweeps runtime reverse-yield intervals on lanes shorter than 16 m", () => {
  const prov = { source: "osm" as const, quality: "source_only" as const };
  const mkCorridor = (len: number): WorldData["roads"] => [
    {
      localId: "west-cross",
      polylineENU: [
        [0, 60],
        [0, -60],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 6,
      sidewalkWidths: [3, 3],
      elevationLayer: 0,
      structure: "surface",
      direction: "forward",
      surface: "asphalt",
      provenance: prov,
    },
    {
      localId: "east-cross",
      polylineENU: [
        [len, -60],
        [len, 60],
      ],
      connectorIds: [],
      roadClass: "primary",
      carriagewayWidth: 6,
      sidewalkWidths: [3, 3],
      elevationLayer: 0,
      structure: "surface",
      direction: "forward",
      surface: "asphalt",
      provenance: prov,
    },
    {
      localId: "short-link",
      polylineENU: [
        [0, 0],
        [len, 0],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 4.4,
      sidewalkWidths: [0, 0],
      elevationLayer: 0,
      structure: "surface",
      direction: "both",
      surface: "asphalt",
      provenance: prov,
    },
  ];
  const shortRoads = mkCorridor(14);
  const longRoads = mkCorridor(17);
  const shortGraph = buildLifeGraph({
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "reverse-yield-short",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: ["ODbL-1.0"],
      coverage: { quality: "inferred", sourceCount: 1 },
    },
    roads: shortRoads,
    buildings: [],
    lots: [],
  });
  const shortNet = buildRoutingNetwork(shortGraph, () => true, 200);
  const carRouting = shortNet.forKind("car");
  const eastboundLane = carRouting.lanes.find(
    (lane, dId) =>
      carRouting.suitableDir[dId] === 1 &&
      shortGraph.edges[lane.edgeId]?.roadId === "short-link" &&
      lane.dir === 1,
  );
  expect(eastboundLane).toBeDefined();
  expect(eastboundLane!.length).toBeLessThan(16);
  expect(eastboundLane!.trimStart).toBeGreaterThan(2);

  const reverseYieldBox: Building = {
    localId: "reverse-yield-box",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [2.25, 0.22],
          [2.75, 0.22],
          [2.75, 0.34],
          [2.25, 0.34],
          [2.25, 0.22],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 0,
    wallHeight: 4,
    roofType: "flat",
    provenance: prov,
    attributes: { wallHeight: prov },
  };
  expect(checkVehicleLaneIntrusion(reverseYieldBox, buildVehicleLaneSamples(shortRoads))).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
  expect(checkVehicleLaneIntrusion(reverseYieldBox, buildVehicleLaneSamples(longRoads))).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });
});

test("summarizeBuildings accumulates ringAreasM2 at full precision before rounding once per ring", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-ring-area-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const dataDir = path.join(tmp, "pipeline/data/home-300m");
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const osmSnapshot = JSON.parse(
      readSourceFixture(path.join(dataDir, "osm-buildings-350m.offsets.json")),
    ) as Record<string, unknown>;
    writeSourceFixture(
      path.join(dataDir, "osm-buildings-350m.offsets.json"),
      JSON.stringify({ ...osmSnapshot, elements: [] }),
    );
    const gob = JSON.parse(
      readSourceFixture(path.join(dataDir, "open-buildings-350m.offsets.json")),
    ) as Record<string, unknown>;
    writeSourceFixture(
      path.join(dataDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({ ...gob, features: [] }),
    );
    writeFileSync(path.join(dataDir, "conflation-rules.json"), "[]\n");

    const enuBoxToGeoRing = (minX: number, minZ: number, widthX: number, depthZ: number) => {
      const corners: ReadonlyArray<[number, number]> = [
        [minX, minZ],
        [minX + widthX, minZ],
        [minX + widthX, minZ + depthZ],
        [minX, minZ + depthZ],
        [minX, minZ],
      ];
      return corners.map(([east, z]) => {
        const pt = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
        return [pt.longitude, pt.latitude];
      });
    };

    const msPath = path.join(dataDir, "overture-ms-350m.offsets.json");
    const ms = JSON.parse(readSourceFixture(msPath)) as {
      type: "FeatureCollection";
      release: string;
      licence: string;
    };
    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: ms.release,
        licence: ms.licence,
        features: [
          {
            type: "Feature",
            id: "ms-precision-a",
            properties: { building: "yes" },
            geometry: { type: "Polygon", coordinates: [enuBoxToGeoRing(285, 0, 1.004, 1.0)] },
          },
          {
            type: "Feature",
            id: "ms-precision-b",
            properties: { building: "yes" },
            geometry: { type: "Polygon", coordinates: [enuBoxToGeoRing(285, 5, 1.004, 1.0)] },
          },
        ],
      }),
    );

    const summary = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect(summary.buildings.ringCounts["280_300"]).toBe(2);
    expect(summary.buildings.ringAreasM2["280_300"]).toBe(2.01);

    const canonicalPkg = parseWorldPackage(
      readFileSync(path.join(repoRoot, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    if (!canonicalPkg.ok) throw new Error(canonicalPkg.errorCode);
    const canonicalManifest = JSON.parse(
      readFileSync(path.join(repoRoot, "pipeline/data/home-300m/manifest.json"), "utf8"),
    ) as { buildings: { ringAreasM2: Record<string, number> } };
    const rawSums: Record<string, number> = {
      "0_180": 0,
      "180_280": 0,
      "280_300": 0,
      crossing_gt300_centroid: 0,
    };
    for (const b of canonicalPkg.world.buildings) {
      const [cx, cz] = surfaceCentroid(b.geometry);
      const r = Math.hypot(cx, cz);
      const ringKey =
        r <= 180
          ? "0_180"
          : r <= 280
            ? "180_280"
            : r <= 300
              ? "280_300"
              : "crossing_gt300_centroid";
      rawSums[ringKey] = (rawSums[ringKey] ?? 0) + surfaceArea(b.geometry);
    }
    const round2 = (n: number) => Math.round(n * 100) / 100;
    expect(canonicalManifest.buildings.ringAreasM2).toEqual({
      "0_180": round2(rawSums["0_180"]!),
      "180_280": round2(rawSums["180_280"]!),
      "280_300": round2(rawSums["280_300"]!),
      crossing_gt300_centroid: round2(rawSums["crossing_gt300_centroid"]!),
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rebuildHome300m repairs truncated or missing homeNeighborhood.json while preserving damaged bytes and honoring untrusted journals", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-repair-pkg-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const journalPath = path.join(tmp, "pipeline/data/home-300m/.rebuild-write-journal.json");
    // A lost package can only be rebuilt with this host's own float rounding, so the temp root
    // is first pinned to exactly what this host produces (a no-op where the pin was generated).
    rebuildHome300m({ rootDir: tmp, updateManifest: true, exactFloats: true });
    expect(() => rebuildHome300m({ rootDir: tmp, exactFloats: true })).not.toThrow();
    const origPkg = readFileSync(pkgPath, "utf8");

    const truncated = '{"truncated":true\n';
    writeFileSync(pkgPath, truncated);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_WRITE_JOURNAL_UNTRUSTED");

    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const savedCompanion = path.join(tmp, "saved-companion.json");
    const cacheDir = path.join(tmp, "pipeline/cache");
    const cacheBefore = readdirSync(cacheDir).sort();
    renameSync(georefPath, savedCompanion);
    mkdirSync(georefPath);
    expect(() => rebuildHome300m({ rootDir: tmp, repairCanonicalPackage: true })).toThrow(
      "REBUILD_TARGET_NOT_FILE",
    );
    expect(readFileSync(pkgPath, "utf8")).toBe(truncated);
    expect(readdirSync(cacheDir).sort()).toEqual(cacheBefore);
    rmSync(georefPath, { recursive: true });
    renameSync(savedCompanion, georefPath);

    const repairedTrunc = rebuildHome300m({ rootDir: tmp, repairCanonicalPackage: true });
    expect("repairedPackage" in repairedTrunc ? repairedTrunc.repairedPackage : undefined).toBe(
      true,
    );
    const preservedPath =
      "preservedDamagedPath" in repairedTrunc ? repairedTrunc.preservedDamagedPath : null;
    expect(typeof preservedPath).toBe("string");
    expect(preservedPath!.startsWith(path.join(tmp, "pipeline/cache"))).toBe(true);
    expect(readFileSync(preservedPath!, "utf8")).toBe(truncated);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);
    expect(() => rebuildHome300m({ rootDir: tmp })).not.toThrow();

    const healthyRun = rebuildHome300m({ rootDir: tmp, repairCanonicalPackage: true });
    expect("repairedPackage" in healthyRun ? healthyRun.repairedPackage : undefined).toBe(false);
    expect("preservedDamagedPath" in healthyRun ? healthyRun.preservedDamagedPath : undefined).toBe(
      null,
    );

    rmSync(pkgPath);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_CANONICAL_PACKAGE_MISSING");
    const repairedMissing = rebuildHome300m({ rootDir: tmp, repairCanonicalPackage: true });
    expect("repairedPackage" in repairedMissing ? repairedMissing.repairedPackage : undefined).toBe(
      true,
    );
    expect(
      "preservedDamagedPath" in repairedMissing ? repairedMissing.preservedDamagedPath : undefined,
    ).toBe(null);
    expect(readFileSync(pkgPath, "utf8")).toBe(origPkg);

    writeFileSync(
      journalPath,
      `${JSON.stringify({
        version: 1,
        targets: [
          {
            targetPath: pkgPath,
            tmpPath: `${pkgPath}.tmp.1.0`,
            backupBase64: null,
          },
        ],
      })}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, repairCanonicalPackage: true })).toThrow(
      "REBUILD_WRITE_JOURNAL_UNTRUSTED",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 30_000);

test("assertNoFinalRenderedOverlaps and rebuildHome300m reject overlapping sibling parts and keep-both part conflicts", () => {
  const mkRect = (minX: number, minZ: number, maxX: number, maxZ: number): PolygonGeometry => ({
    type: "Polygon" as const,
    coordinates: [
      [
        [minX, minZ],
        [maxX, minZ],
        [maxX, maxZ],
        [minX, maxZ],
        [minX, minZ],
      ],
    ],
  });
  const prov = { source: "osm" as const, quality: "source_only" as const };
  const attrs = { wallHeight: prov };

  expect(() =>
    assertNoFinalRenderedOverlaps(
      [
        {
          localId: "parent-overlap-siblings",
          geometry: mkRect(0, 0, 8, 8),
          footprintKind: "footprint",
          wallHeight: 6,
          roofType: "flat",
          provenance: prov,
          attributes: attrs,
          parts: [
            {
              localId: "part-a",
              geometry: mkRect(0, 0, 6, 8),
              wallHeight: 6,
              roofType: "flat",
              provenance: prov,
              attributes: attrs,
            },
            {
              localId: "part-b",
              geometry: mkRect(4, 0, 8, 8),
              wallHeight: 6,
              roofType: "flat",
              provenance: prov,
              attributes: attrs,
            },
          ],
        },
      ],
      new Map(),
    ),
  ).toThrow("REBUILD_FINAL_RENDERED_OVERLAP:part-a::part-b");

  expect(() =>
    assertNoFinalRenderedOverlaps(
      [
        {
          localId: "parent-clean-partition",
          geometry: mkRect(0, 0, 8, 8),
          footprintKind: "footprint",
          wallHeight: 6,
          roofType: "flat",
          provenance: prov,
          attributes: attrs,
          parts: [
            {
              localId: "part-left",
              geometry: mkRect(0, 0, 4, 8),
              wallHeight: 6,
              roofType: "flat",
              provenance: prov,
              attributes: attrs,
            },
            {
              localId: "part-right",
              geometry: mkRect(4, 0, 8, 8),
              wallHeight: 6,
              roofType: "flat",
              provenance: prov,
              attributes: attrs,
            },
          ],
        },
        {
          localId: "parent-disjoint-vertical",
          geometry: mkRect(10, 0, 18, 8),
          footprintKind: "footprint",
          wallHeight: 12,
          roofType: "flat",
          provenance: prov,
          attributes: attrs,
          parts: [
            {
              localId: "part-lower",
              geometry: mkRect(10, 0, 18, 8),
              baseElevation: 0,
              wallHeight: 4,
              roofType: "flat",
              provenance: prov,
              attributes: attrs,
            },
            {
              localId: "part-upper",
              geometry: mkRect(12, 2, 16, 6),
              baseElevation: 6,
              wallHeight: 6,
              roofType: "flat",
              provenance: prov,
              attributes: attrs,
            },
          ],
        },
      ],
      new Map(),
    ),
  ).not.toThrow();

  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-part-keepboth-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkNodes = (baseId: number, corners: Array<[number, number]>) =>
      corners.map(([e, z], idx) => {
        const ll = toLonLat(e, z);
        return { type: "node" as const, id: baseId + idx, lon: ll.lon, lat: ll.lat };
      });
    const outerNodes = mkNodes(998100, [
      [-220, -60],
      [-212, -60],
      [-212, -52],
      [-220, -52],
    ]);
    const innerNodes = mkNodes(998200, [
      [-218, -58],
      [-214, -58],
      [-214, -54],
      [-218, -54],
    ]);
    const outerIds = [...outerNodes.map((n) => n.id), outerNodes[0]!.id];
    const innerIds = [...innerNodes.map((n) => n.id), innerNodes[0]!.id];
    writeSourceFixture(
      path.join(inputDir, "overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      path.join(inputDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );
    // Parent way lacks height so planMassing overrides its parts visually; keep-both part rule must fail closed rather than silently bypassing separability.
    writeSourceFixture(
      path.join(inputDir, "osm-buildings-350m.offsets.json"),
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...outerNodes,
          ...innerNodes,
          { type: "way", id: 998801, nodes: outerIds, tags: { building: "yes" } },
          {
            type: "way",
            id: 998802,
            nodes: innerIds,
            tags: { "building:part": "yes", height: "8" },
          },
          {
            type: "relation",
            id: 998002,
            tags: { type: "multipolygon", "building:part": "yes", height: "30" },
            members: [
              { type: "way", ref: 998801, role: "outer" },
              { type: "way", ref: 998802, role: "inner" },
            ],
          },
        ],
      }),
    );
    writeFileSync(path.join(inputDir, "conflation-rules.json"), "[]\n");
    let caughtIds = "";
    try {
      rebuildHome300m({ rootDir: tmp, updateManifest: true });
    } catch (err) {
      caughtIds = err instanceof Error ? err.message : String(err);
    }
    expect(caughtIds).toContain("REBUILD_UNRESOLVED_OSM_REVIEW:");
    const pairs = JSON.parse(caughtIds.slice(caughtIds.indexOf("["))) as Array<[string, string]>;
    const partTargetId = pairs.flat().find((id) => id.includes("relation-998002"))!;
    const wayTargetId = pairs.flat().find((id) => id.includes("way-998801"))!;
    writeFileSync(
      path.join(inputDir, "conflation-rules.json"),
      `${JSON.stringify(
        [
          {
            primaryBuildingId: partTargetId,
            duplicateBuildingId: wayTargetId,
            action: "keep-both",
            reason: "test keep-both part rule when parent height is replaced by massing",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_KEEP_BOTH_RENDERED_OVERLAP",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("assertKeepBothRulesRenderSeparately requires both keep-both endpoints to survive as rendered entities", () => {
  const mkRect = (minX: number, minZ: number, maxX: number, maxZ: number): PolygonGeometry => ({
    type: "Polygon",
    coordinates: [
      [
        [minX, minZ],
        [maxX, minZ],
        [maxX, maxZ],
        [minX, maxZ],
        [minX, minZ],
      ],
    ],
  });
  const prov = { source: "osm" as const, quality: "source_only" as const };
  const attrs = { wallHeight: prov };
  const mkPart = (localId: string, geometry: PolygonGeometry) => ({
    localId,
    geometry,
    wallHeight: 8,
    roofType: "flat" as const,
    provenance: prov,
    attributes: attrs,
  });
  const mkBuilding = (
    localId: string,
    geometry: PolygonGeometry,
    extra: Partial<Building> = {},
  ): Building => ({
    localId,
    geometry,
    footprintKind: "footprint",
    baseElevation: 0,
    wallHeight: 6,
    roofType: "flat",
    provenance: prov,
    attributes: attrs,
    ...extra,
  });
  // Every pair below is disjoint in plan, so only the rendered-entity requirement can reject it.
  const massed = mkBuilding("massed", mkRect(0, 0, 8, 8), {
    wallHeight: 0,
    roofType: "unknown",
    parts: [mkPart("massed-west", mkRect(1, 2, 3, 6)), mkPart("massed-east", mkRect(5, 2, 7, 6))],
  });
  const neighbor = mkBuilding("neighbor", mkRect(20, 0, 26, 8));
  const explicit = mkBuilding("explicit", mkRect(40, 0, 48, 8), {
    parts: [
      mkPart("explicit-west", mkRect(40, 0, 44, 8)),
      mkPart("explicit-east", mkRect(44, 0, 48, 8)),
    ],
  });
  const hiddenOwner = mkBuilding("hidden-owner", mkRect(60, 0, 68, 8), {
    hidden: true,
    parts: [
      mkPart("hidden-west", mkRect(60, 0, 63, 8)),
      mkPart("hidden-east", mkRect(65, 0, 68, 8)),
    ],
  });
  const hiddenNeighbor = mkBuilding("hidden-neighbor", mkRect(80, 0, 86, 8), { hidden: true });
  const onlyPart = mkBuilding("only-part-parent", mkRect(90, 0, 98, 8), {
    parts: [mkPart("sole-part", mkRect(90, 0, 98, 8))],
  });
  const buildings = [massed, neighbor, explicit, hiddenOwner, hiddenNeighbor, onlyPart];
  const massingBySource = new Map([
    [
      "massed",
      [
        {
          localId: "m-massed",
          sourceBuildingId: "massed",
          footprint: massed.geometry,
          position: [4, 4] as [number, number],
          levels: 2,
          wallHeight: 6.4,
          roofType: "terrace_tum" as const,
          origin: "estimated_procedural" as const,
        },
      ],
    ],
  ]);
  const keepBoth = (primaryBuildingId: string, duplicateBuildingId: string) => () =>
    assertKeepBothRulesRenderSeparately(
      [{ primaryBuildingId, duplicateBuildingId, action: "keep-both" }],
      buildings,
      massingBySource,
    );

  // Procedural massing replaces the parent's explicit parts, so those parts are not drawn.
  expect(keepBoth("massed-west", "neighbor")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:massed-west::neighbor",
  );
  expect(keepBoth("neighbor", "massed-east")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:neighbor::massed-east",
  );
  expect(keepBoth("massed-west", "massed-east")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:massed-west::massed-east",
  );
  expect(keepBoth("massed-west", "explicit-west")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:massed-west::explicit-west",
  );
  // Hidden buildings and their parts are not drawn either.
  expect(keepBoth("hidden-west", "neighbor")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:hidden-west::neighbor",
  );
  expect(keepBoth("hidden-west", "hidden-east")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:hidden-west::hidden-east",
  );
  expect(keepBoth("neighbor", "hidden-neighbor")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:neighbor::hidden-neighbor",
  );
  expect(keepBoth("hidden-owner", "neighbor")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:hidden-owner::neighbor",
  );
  // An endpoint that no longer exists cannot be kept, and a building is not kept beside itself.
  expect(keepBoth("neighbor", "removed-building")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:neighbor::removed-building",
  );
  expect(keepBoth("neighbor", "neighbor")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:neighbor::neighbor",
  );

  expect(keepBoth("explicit-west", "explicit-west")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:explicit-west::explicit-west",
  );
  expect(keepBoth("sole-part", "only-part-parent")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:sole-part::only-part-parent",
  );
  expect(keepBoth("only-part-parent", "sole-part")).toThrow(
    "REBUILD_KEEP_BOTH_RENDERED_OVERLAP:only-part-parent::sole-part",
  );
  expect(keepBoth("explicit", "explicit-west")).not.toThrow();
  // Rendered endpoints that stay clear of each other are accepted: explicit parts, plain
  // buildings, and a massed building standing in for its parts.
  expect(keepBoth("explicit-west", "explicit-east")).not.toThrow();
  expect(keepBoth("explicit-west", "neighbor")).not.toThrow();
  expect(keepBoth("explicit", "neighbor")).not.toThrow();
  expect(keepBoth("massed", "neighbor")).not.toThrow();
  // Without massing the very same parts are drawn, so the same rules are accepted.
  for (const [primaryBuildingId, duplicateBuildingId] of [
    ["massed-west", "neighbor"],
    ["massed-west", "massed-east"],
  ] as const) {
    expect(() =>
      assertKeepBothRulesRenderSeparately(
        [{ primaryBuildingId, duplicateBuildingId, action: "keep-both" }],
        buildings,
        new Map(),
      ),
    ).not.toThrow();
  }
  // Rendered endpoints that collide are still rejected.
  const collidingNeighbor = mkBuilding("colliding", mkRect(22, 2, 30, 6));
  expect(() =>
    assertKeepBothRulesRenderSeparately(
      [{ primaryBuildingId: "neighbor", duplicateBuildingId: "colliding", action: "keep-both" }],
      [...buildings, collidingNeighbor],
      massingBySource,
    ),
  ).toThrow("REBUILD_KEEP_BOTH_RENDERED_OVERLAP:neighbor::colliding");
  // Suppress rules are not keep-both decisions.
  expect(() =>
    assertKeepBothRulesRenderSeparately(
      [
        { primaryBuildingId: "massed-west", duplicateBuildingId: "neighbor", action: "suppress" },
        { primaryBuildingId: "hidden-west", duplicateBuildingId: "removed-building" },
      ],
      buildings,
      massingBySource,
    ),
  ).not.toThrow();

  const left = mkPart("left-shell", mkRect(0, 0, 4, 4));
  const right = mkPart("right-shell", mkRect(4, 0, 8, 4));
  const split = mkBuilding("split-shell", mkRect(0, 0, 8, 4), {
    parts: [
      { ...left, wallHeight: 3 },
      { ...right, wallHeight: 7 },
    ],
  });
  const replacement: PlannedMassingItem = {
    localId: "inset-shell",
    sourceBuildingId: split.localId,
    footprint: mkRect(1, 1, 3, 3),
    position: [2, 2],
    levels: 2,
    wallHeight: 6,
    roofType: "flat",
    origin: "estimated_procedural",
  };
  const raycastRoofHeights = (building: Building, items: PlannedMassingItem[]) => {
    const material = new THREE.MeshStandardMaterial();
    const bundle = buildWorldMeshes(
      {
        ...SYNTHETIC_NEIGHBORHOOD,
        manifest: { ...SYNTHETIC_NEIGHBORHOOD.manifest, isSynthetic: false },
        buildings: [building],
        lots: [],
        roads: [],
        trees: [],
        props: [],
      },
      () => material,
      "en",
      { seed: 1, items, skippedSourceBuildingIds: [] },
    );
    try {
      bundle.group.updateMatrixWorld(true);
      return [2, 6].map((x) => {
        const ray = new THREE.Raycaster(new THREE.Vector3(x, 100, 2), new THREE.Vector3(0, -1, 0));
        return ray.intersectObject(bundle.layers.buildings, true).find(({ object }) => {
          for (let ancestor: THREE.Object3D | null = object; ancestor; ancestor = ancestor.parent) {
            if (!ancestor.visible) return false;
          }
          return true;
        })?.point.y;
      });
    } finally {
      bundle.dispose();
      material.dispose();
    }
  };
  const keepParts = (building: Building, items: PlannedMassingItem[]) =>
    assertKeepBothRulesRenderSeparately(
      [
        {
          action: "keep-both",
          primaryBuildingId: left.localId,
          duplicateBuildingId: right.localId,
        },
      ],
      [building],
      new Map(items.length ? [[building.localId, items]] : []),
    );
  const explicitHeights = raycastRoofHeights(split, []);
  expect(explicitHeights[0]).toBeCloseTo(3, 1);
  expect(explicitHeights[1]).toBeCloseTo(7, 1);
  expect(() => keepParts(split, [])).not.toThrow();

  const replaced = {
    ...split,
    wallHeight: massed.wallHeight,
    roofType: massed.roofType,
    attributes: { ...split.attributes, wallHeight: { ...prov, quality: "unknown" as const } },
  };
  const replacementHeights = raycastRoofHeights(replaced, [replacement]);
  expect(replacementHeights[0]).toBeCloseTo(6.16, 2);
  expect(replacementHeights[1]).toBeUndefined();
  expect(() => keepParts(replaced, [replacement])).toThrow();

  const hidden = { ...split, hidden: true };
  expect(raycastRoofHeights(hidden, [])).toEqual([undefined, undefined]);
  expect(() => keepParts(hidden, [])).toThrow();
});

test("rebuildHome300m rejects keep-both rules on unrendered parts of a massed building even when raw part volumes do not overlap", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-keepboth-unrendered-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const enrichment = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.enrichment.json"), "utf8"),
    ) as EnrichmentLayer;
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const mkWay = (id: number, tags: Record<string, string>, corners: Array<[number, number]>) => {
      const nodes = corners.map(([east, z], idx) => {
        const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
        return { type: "node" as const, id: id * 10 + idx, lon: geo.longitude, lat: geo.latitude };
      });
      const nodeIds = nodes.map((n) => n.id);
      return [...nodes, { type: "way" as const, id, nodes: [...nodeIds, nodeIds[0]!], tags }];
    };
    const rect = (
      minX: number,
      minZ: number,
      maxX: number,
      maxZ: number,
    ): Array<[number, number]> => [
      [minX, minZ],
      [maxX, minZ],
      [maxX, maxZ],
      [minX, maxZ],
    ];
    writeSourceFixture(
      path.join(inputDir, "overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      path.join(inputDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );
    // The parent way has no height, so procedural massing stands in for both of its parts.
    writeSourceFixture(
      path.join(inputDir, "osm-buildings-350m.offsets.json"),
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...mkWay(997801, { building: "yes" }, rect(-220, -60, -212, -52)),
          ...mkWay(997802, { "building:part": "yes", height: "8" }, rect(-220, -60, -216, -52)),
          ...mkWay(997803, { "building:part": "yes", height: "8" }, rect(-216, -60, -212, -52)),
          ...mkWay(997804, { building: "yes", height: "9" }, rect(-205, -60, -199, -52)),
        ],
      }),
    );
    writeFileSync(rulesPath, "[]\n");
    const baseline = packageSummary(rebuildHome300m({ rootDir: tmp, updateManifest: true }));
    syncEnrichmentBasePin(tmp, baseline.packageSha256);

    const built = parseWorldPackage(readFileSync(pkgPath, "utf8"));
    if (!built.ok) throw new Error(`expected a valid rebuilt package: ${built.errorCode}`);
    const parent = built.world.buildings.find((b) => b.localId.includes("way-997801"));
    const neighbor = built.world.buildings.find((b) => b.localId.includes("way-997804"));
    if (!parent || !neighbor) throw new Error("expected the fixture buildings to be retained");
    const [westPart, eastPart] = [...(parent.parts ?? [])].sort((a, b) =>
      a.localId.localeCompare(b.localId),
    );
    if (!westPart || !eastPart) throw new Error("expected both fixture parts on the parent");
    expect(parent.parts).toHaveLength(2);
    // Premises: the parent is drawn as procedural massing, the sibling parts only share an edge,
    // and the neighbour stands clear of both.
    expect(
      planMassing(built.world, enrichment).items.some(
        (item) => item.sourceBuildingId === parent.localId,
      ),
    ).toBe(true);
    expect(surfaceIntersectionArea(westPart.geometry, eastPart.geometry)).toBeCloseTo(0, 9);
    expect(surfaceIntersects(westPart.geometry, neighbor.geometry)).toBe(false);
    expect(surfaceIntersects(eastPart.geometry, neighbor.geometry)).toBe(false);

    const expectKeepBothRejected = (primaryBuildingId: string, duplicateBuildingId: string) => {
      const pkgBefore = readFileSync(pkgPath, "utf8");
      writeFileSync(
        rulesPath,
        `${JSON.stringify(
          [
            {
              primaryBuildingId,
              duplicateBuildingId,
              action: "keep-both",
              reason: "test keep-both on a part that procedural massing replaced",
            },
          ],
          null,
          2,
        )}\n`,
      );
      expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
        `REBUILD_KEEP_BOTH_RENDERED_OVERLAP:${primaryBuildingId}::${duplicateBuildingId}`,
      );
      expect(readFileSync(pkgPath, "utf8")).toBe(pkgBefore);
    };
    // Different owners: a replaced part against an unrelated building.
    expectKeepBothRejected(westPart.localId, neighbor.localId);
    // Same owner: two sibling parts that are both replaced.
    expectKeepBothRejected(westPart.localId, eastPart.localId);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 30_000);

test("protects surviving top-level part-rule endpoints from explicit and candidate building suppression", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-part-survivor-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkPolyCoords = (minX: number, maxX: number, minZ: number, maxZ: number) => [
      [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
        toLonLat(minX, minZ),
      ].map((p) => [p.lon, p.lat]),
    ];
    const mkNodeRing = (baseId: number, minX: number, maxX: number, minZ: number, maxZ: number) => {
      const nodes = [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
      ].map((p, idx) => ({ type: "node" as const, id: baseId + idx, lon: p.lon, lat: p.lat }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), nodes[0]!.id] };
    };

    writeSourceFixture(
      path.join(inputDir, "overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      path.join(inputDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const osmRaw = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          id: "way/997801",
          properties: { building: "yes", height: "14" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-222, -215, -60, -52) },
        },
        {
          type: "Feature" as const,
          id: "way/997802",
          properties: { building: "yes", height: "14" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-214, -210, -60, -52) },
        },
        {
          type: "Feature" as const,
          id: "way/997803",
          properties: { "building:part": "yes", "building:parent": "way/997802", height: "14" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-218, -214, -60, -52) },
        },
        {
          type: "Feature" as const,
          id: "way/997804",
          properties: { "building:part": "yes", height: "20" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-214, -210, -60, -52) },
        },
        {
          type: "Feature" as const,
          id: "way/997805",
          properties: { building: "yes", height: "14" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-224, -214.5, -62, -50) },
        },
      ],
    };
    const normOsm = normalizeGeoJsonSource(osmRaw, {
      origin: georef.origin,
      datasetRevision: "osm-300m",
      source: {
        kind: "osm",
        namespace: "osm-300m-primary",
        revision: "osm-api-0.6-2026-12-02T02:38:01Z",
        licence: "ODbL-1.0",
        observedAt: "2026-12-02T02:38:01Z",
      },
    });
    const buildingAId = normOsm.buildings.find((b) => b.localId.includes("way-997801"))!.localId;
    const buildingB = normOsm.buildings.find((b) => b.localId.includes("way-997802"))!;
    const partBLeftId = buildingB.parts!.find((p) => p.localId.includes("way-997803"))!.localId;
    const buildingCId = normOsm.buildings.find((b) => b.localId.includes("way-997805"))!.localId;

    const ringA = mkNodeRing(997100, -222, -215, -60, -52);
    const ringB = mkNodeRing(997200, -214, -210, -60, -52);
    const ringPart3 = mkNodeRing(997300, -218, -214, -60, -52);
    const ringPart4 = mkNodeRing(997400, -214, -210, -60, -52);
    const ringC = mkNodeRing(997500, -224, -214.5, -62, -50);
    writeSourceFixture(
      path.join(inputDir, "osm-buildings-350m.offsets.json"),
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...ringA.nodes,
          ...ringB.nodes,
          ...ringPart3.nodes,
          ...ringPart4.nodes,
          ...ringC.nodes,
          {
            type: "way",
            id: 997801,
            nodes: ringA.nodeIds,
            tags: { building: "yes", height: "14" },
          },
          {
            type: "way",
            id: 997802,
            nodes: ringB.nodeIds,
            tags: { building: "yes", height: "14" },
          },
          {
            type: "way",
            id: 997803,
            nodes: ringPart3.nodeIds,
            tags: { "building:part": "yes", "building:parent": "way/997802", height: "14" },
          },
          {
            type: "way",
            id: 997804,
            nodes: ringPart4.nodeIds,
            tags: { "building:part": "yes", height: "20" },
          },
          {
            type: "way",
            id: 997805,
            nodes: ringC.nodeIds,
            tags: { building: "yes", height: "14" },
          },
        ],
      }),
    );

    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const candidatesPath = path.join(inputDir, "conflation-rules.candidates.json");

    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: buildingAId,
            duplicateBuildingId: partBLeftId,
            action: "suppress",
            reason: "building A suppresses overlapping left part of B",
          },
          {
            primaryBuildingId: buildingCId,
            duplicateBuildingId: buildingAId,
            action: "suppress",
            reason: "invalid attempt to also suppress part-rule survivor A",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "CONFLATE_PRIMARY_ALREADY_REMOVED",
    );

    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: buildingAId,
            duplicateBuildingId: partBLeftId,
            action: "suppress",
            reason: "building A suppresses overlapping left part of B",
          },
        ],
        null,
        2,
      )}\n`,
    );
    rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true });
    const candRules = JSON.parse(readFileSync(candidatesPath, "utf8")) as Array<{
      primaryBuildingId: string;
      duplicateBuildingId: string;
      action?: string;
    }>;
    expect(candRules).toContainEqual(
      expect.objectContaining({
        primaryBuildingId: buildingAId,
        duplicateBuildingId: buildingCId,
      }),
    );
    expect(
      candRules.some(
        (r) => r.duplicateBuildingId === buildingAId && (r.action ?? "suppress") === "suppress",
      ),
    ).toBe(false);

    // Keep-both part rule must likewise protect its surviving top-level building endpoint from later suppression.
    writeSourceFixture(
      path.join(inputDir, "osm-buildings-350m.offsets.json"),
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...ringA.nodes,
          ...ringB.nodes,
          ...ringPart3.nodes,
          ...ringPart4.nodes,
          ...ringC.nodes,
          { type: "way", id: 997801, nodes: ringA.nodeIds, tags: { building: "yes", height: "6" } },
          {
            type: "way",
            id: 997802,
            nodes: ringB.nodeIds,
            tags: { building: "yes", height: "14" },
          },
          {
            type: "way",
            id: 997803,
            nodes: ringPart3.nodeIds,
            tags: {
              "building:part": "yes",
              "building:parent": "way/997802",
              "building:min_height": "10",
              height: "16",
            },
          },
          {
            type: "way",
            id: 997804,
            nodes: ringPart4.nodeIds,
            tags: { "building:part": "yes", height: "20" },
          },
          {
            type: "way",
            id: 997805,
            nodes: ringC.nodeIds,
            tags: { building: "yes", height: "14" },
          },
        ],
      }),
    );
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: partBLeftId,
            duplicateBuildingId: buildingAId,
            action: "keep-both",
            reason: "vertically separated part and building A",
          },
          {
            primaryBuildingId: buildingCId,
            duplicateBuildingId: buildingAId,
            action: "suppress",
            reason: "invalid attempt to suppress keep-both part-rule endpoint A",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "CONFLATE_PRIMARY_ALREADY_REMOVED",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("quarantine and final validation slice pitched roof prisms at bridge clearance elevation", () => {
  const gableBuilding: Building = {
    localId: "gable-10x10",
    geometry: {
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
    },
    footprintKind: "footprint",
    baseElevation: 0,
    wallHeight: 6,
    roofHeight: 4,
    roofType: "gabled",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  };
  const mkBridge = (localId: string, zCenter: number) => ({
    localId,
    polylineENU: [[-20, zCenter] as [number, number], [20, zCenter] as [number, number]],
    connectorIds: [],
    roadClass: "primary" as const,
    carriagewayWidth: 4,
    elevationLayer: 1,
    structure: "bridge" as const,
    direction: "both" as const,
    surface: "asphalt" as const,
    baseElevation: 9.5,
    provenance: { source: "survey" as const, quality: "verified" as const },
  });

  const eaveClearBridge = [mkBridge("bridge-eave-clear", 0.5)];
  const eaveStrips = buildRoadStrips(eaveClearBridge);
  const eaveSamples = buildVehicleLaneSamples(eaveClearBridge);
  const preConflationClear = measureRoadIntrusion(gableBuilding, eaveStrips);
  const preConflationLaneClear = checkVehicleLaneIntrusion(gableBuilding, eaveSamples);
  expect(preConflationClear).toEqual({
    centroidInside: false,
    totalOverlapArea: 0,
    overlapFraction: 0,
    bridgeSidewalkOverlapArea: 0,
  });
  expect(preConflationLaneClear).toEqual({ hitsNonAlley: false, hitsAny: false });

  const elev = renderedBuildingElementTopElevation(gableBuilding, 0, Infinity, undefined);
  const roofPrism = createPitchedRoofPrism(gableBuilding.geometry, 6, "gabled", 4)!;
  const renderedVolume = [
    {
      geometry: gableBuilding.geometry,
      bounds: { minX: 0, minZ: 0, maxX: 10, maxZ: 10 },
      baseY: elev.baseY,
      topY: elev.topY,
      eaveY: 6,
      roofPrism,
    },
  ];
  expect(measureRoadIntrusion(gableBuilding, eaveStrips, 17.2, renderedVolume)).toEqual({
    centroidInside: false,
    totalOverlapArea: 0,
    overlapFraction: 0,
    bridgeSidewalkOverlapArea: 0,
  });
  expect(checkVehicleLaneIntrusion(gableBuilding, eaveSamples, 17.2, renderedVolume)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  // Shift bridge inward so the 9.5 m deck crosses inside the y = 8.4 m cross-section (z >= 3.0 m).
  const slopeHitBridge = [mkBridge("bridge-slope-hit", 2.0)];
  const hitStrips = buildRoadStrips(slopeHitBridge);
  const hitSamples = buildVehicleLaneSamples(slopeHitBridge);
  const preHit = measureRoadIntrusion(gableBuilding, hitStrips);
  const renderedHit = measureRoadIntrusion(gableBuilding, hitStrips, 17.2, renderedVolume);
  expect(preHit.totalOverlapArea).toBeGreaterThan(8.5);
  expect(preHit.totalOverlapArea).toBeLessThan(10);
  expect(renderedHit.totalOverlapArea).toBeCloseTo(preHit.totalOverlapArea, 4);
  expect(checkVehicleLaneIntrusion(gableBuilding, hitSamples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
  expect(checkVehicleLaneIntrusion(gableBuilding, hitSamples, 17.2, renderedVolume)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("rejects vertically disjoint part suppression rules while reporting stale part rules during candidate refresh", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-part-stale-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkPolyCoords = (minX: number, maxX: number, minZ: number, maxZ: number) => [
      [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
        toLonLat(minX, minZ),
      ].map((p) => [p.lon, p.lat]),
    ];
    const mkNodeRing = (baseId: number, minX: number, maxX: number, minZ: number, maxZ: number) => {
      const nodes = [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
      ].map((p, idx) => ({ type: "node" as const, id: baseId + idx, lon: p.lon, lat: p.lat }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), nodes[0]!.id] };
    };

    writeSourceFixture(
      path.join(inputDir, "overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      path.join(inputDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const osmRaw = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          id: "way/996801",
          properties: { building: "yes", height: "6" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-218, -214, -60, -52) },
        },
        {
          type: "Feature" as const,
          id: "way/996802",
          properties: { building: "yes", "building:min_height": "10", height: "16" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-218, -214, -60, -52) },
        },
        {
          type: "Feature" as const,
          id: "way/996803",
          properties: {
            "building:part": "yes",
            "building:parent": "way/996802",
            "building:min_height": "10",
            height: "16",
          },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-218, -214, -60, -52) },
        },
      ],
    };
    const normOsm = normalizeGeoJsonSource(osmRaw, {
      origin: georef.origin,
      datasetRevision: "osm-300m",
      source: {
        kind: "osm",
        namespace: "osm-300m-primary",
        revision: "osm-api-0.6-2026-12-02T02:38:01Z",
        licence: "ODbL-1.0",
        observedAt: "2026-12-02T02:38:01Z",
      },
    });
    const buildingAId = normOsm.buildings.find((b) => b.localId.includes("way-996801"))!.localId;
    const buildingB = normOsm.buildings.find((b) => b.localId.includes("way-996802"))!;
    const skybridgePartId = buildingB.parts!.find((p) => p.localId.includes("way-996803"))!.localId;

    const ringA = mkNodeRing(996100, -218, -214, -60, -52);
    const ringB = mkNodeRing(996200, -218, -214, -60, -52);
    const ringPart3 = mkNodeRing(996300, -218, -214, -60, -52);
    const writeOsmSnapshot = (includeSkybridgePart: boolean) =>
      writeSourceFixture(
        path.join(inputDir, "osm-buildings-350m.offsets.json"),
        JSON.stringify({
          version: 0.6,
          source: "OpenStreetMap API v0.6 map.json",
          licence: "ODbL-1.0",
          fetchedAt: "2026-12-02T02:38:01Z",
          attribution: "© OpenStreetMap contributors (ODbL 1.0)",
          elements: [
            ...ringA.nodes,
            ...ringB.nodes,
            ...(includeSkybridgePart ? ringPart3.nodes : []),
            {
              type: "way",
              id: 996801,
              nodes: ringA.nodeIds,
              tags: { building: "yes", height: "6" },
            },
            {
              type: "way",
              id: 996802,
              nodes: ringB.nodeIds,
              tags: { building: "yes", "building:min_height": "10", height: "16" },
            },
            ...(includeSkybridgePart
              ? [
                  {
                    type: "way",
                    id: 996803,
                    nodes: ringPart3.nodeIds,
                    tags: {
                      "building:part": "yes",
                      "building:parent": "way/996802",
                      "building:min_height": "10",
                      height: "16",
                    },
                  },
                ]
              : []),
          ],
        }),
      );

    writeOsmSnapshot(true);
    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const candidatesPath = path.join(inputDir, "conflation-rules.candidates.json");

    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: buildingAId,
            duplicateBuildingId: skybridgePartId,
            action: "suppress",
            reason: "stale rule across vertically separated skybridge part",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "CONFLATE_STALE_SUPPRESS_RULE",
    );

    const candDisjoint = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in candDisjoint ? candDisjoint.stalePartRules : undefined).toEqual([
      {
        primaryBuildingId: buildingAId,
        duplicateBuildingId: skybridgePartId,
        action: "suppress",
        reason: "stale rule across vertically separated skybridge part",
        staleCode: "CONFLATE_STALE_SUPPRESS_RULE",
      },
    ]);
    expect(JSON.parse(readFileSync(candidatesPath, "utf8"))).toEqual([]);

    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: buildingAId,
            duplicateBuildingId: skybridgePartId,
            action: "suppress",
            allowNonOverlapping: true,
            reason: "explicit override allowing non-overlapping suppression",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const allowedSummary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, allowedSummary.packageSha256);
    expect(
      "buildings" in allowedSummary ? (allowedSummary.buildings.bySource["osm"] ?? 0) : 0,
    ).toBe(2);

    // When a refreshed snapshot removes the reviewed part, publication fails closed while candidate refresh emits stalePartRules cleanly.
    writeOsmSnapshot(false);
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "CONFLATE_RULE_TARGET_NOT_FOUND",
    );
    const candRemoved = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in candRemoved ? candRemoved.stalePartRules : undefined).toEqual([
      {
        primaryBuildingId: buildingAId,
        duplicateBuildingId: skybridgePartId,
        action: "suppress",
        reason: "explicit override allowing non-overlapping suppression",
        staleCode: "CONFLATE_RULE_TARGET_NOT_FOUND",
      },
    ]);
    expect(JSON.parse(readFileSync(candidatesPath, "utf8"))).toEqual([]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("detects and validates overlaps introduced by rendered procedural massing on parted buildings", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-massing-part-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkPolyCoords = (minX: number, maxX: number, minZ: number, maxZ: number) => [
      [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
        toLonLat(minX, minZ),
      ].map((p) => [p.lon, p.lat]),
    ];
    const mkNodeRing = (baseId: number, minX: number, maxX: number, minZ: number, maxZ: number) => {
      const nodes = [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
      ].map((p, idx) => ({ type: "node" as const, id: baseId + idx, lon: p.lon, lat: p.lat }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), nodes[0]!.id] };
    };

    writeSourceFixture(
      path.join(inputDir, "overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      path.join(inputDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const osmRaw = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          id: "way/998801",
          properties: { building: "yes" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-222, -212, -60, -50) },
        },
        {
          type: "Feature" as const,
          id: "way/998802",
          properties: {
            "building:part": "yes",
            "building:parent": "way/998801",
            "building:min_height": "12",
            height: "18",
          },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-222, -217, -60, -50) },
        },
        {
          type: "Feature" as const,
          id: "way/998803",
          properties: {
            "building:part": "yes",
            "building:parent": "way/998801",
            "building:min_height": "12",
            height: "18",
          },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-217, -212, -60, -50) },
        },
        {
          type: "Feature" as const,
          id: "way/998804",
          properties: { building: "yes", height: "6" },
          geometry: { type: "Polygon" as const, coordinates: mkPolyCoords(-221, -215, -59, -51) },
        },
      ],
    };
    const normOsm = normalizeGeoJsonSource(osmRaw, {
      origin: georef.origin,
      datasetRevision: "osm-300m",
      source: {
        kind: "osm",
        namespace: "osm-300m-primary",
        revision: "osm-api-0.6-2026-12-02T02:38:01Z",
        licence: "ODbL-1.0",
        observedAt: "2026-12-02T02:38:01Z",
      },
    });
    const parentAId = normOsm.buildings.find((b) => b.localId.includes("way-998801"))!.localId;
    const neighborBId = normOsm.buildings.find((b) => b.localId.includes("way-998804"))!.localId;

    const ringParent = mkNodeRing(998100, -222, -212, -60, -50);
    const ringPartLeft = mkNodeRing(998200, -222, -217, -60, -50);
    const ringPartRight = mkNodeRing(998250, -217, -212, -60, -50);
    const ringNeighbor = mkNodeRing(998300, -221, -215, -59, -51);
    writeSourceFixture(
      path.join(inputDir, "osm-buildings-350m.offsets.json"),
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...ringParent.nodes,
          ...ringPartLeft.nodes,
          ...ringPartRight.nodes,
          ...ringNeighbor.nodes,
          {
            type: "way",
            id: 998801,
            nodes: ringParent.nodeIds,
            tags: { building: "yes" },
          },
          {
            type: "way",
            id: 998802,
            nodes: ringPartLeft.nodeIds,
            tags: {
              "building:part": "yes",
              "building:parent": "way/998801",
              "building:min_height": "12",
              height: "18",
            },
          },
          {
            type: "way",
            id: 998803,
            nodes: ringPartRight.nodeIds,
            tags: {
              "building:part": "yes",
              "building:parent": "way/998801",
              "building:min_height": "12",
              height: "18",
            },
          },
          {
            type: "way",
            id: 998804,
            nodes: ringNeighbor.nodeIds,
            tags: { building: "yes", height: "6" },
          },
        ],
      }),
    );

    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const candidatesPath = path.join(inputDir, "conflation-rules.candidates.json");
    writeFileSync(rulesPath, "[]\n");

    const candResult = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in candResult ? candResult.mode : undefined).toBe("write-candidates");
    const candRules = JSON.parse(readFileSync(candidatesPath, "utf8")) as Array<{
      primaryBuildingId: string;
      duplicateBuildingId: string;
      action?: string;
      allowNonOverlapping?: boolean;
    }>;
    expect(candRules).toHaveLength(1);
    expect(candRules[0]).toMatchObject({
      primaryBuildingId: parentAId,
      duplicateBuildingId: neighborBId,
    });
    expect(candRules[0]!.action ?? "suppress").toBe("suppress");
    expect(candRules[0]!.allowNonOverlapping).toBeUndefined();

    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: parentAId,
            duplicateBuildingId: neighborBId,
            action: "suppress",
            reason: "neighbor overlaps rendered procedural massing on parted building",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const rebuilt = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, rebuilt.packageSha256);
    expect("buildings" in rebuilt ? (rebuilt.buildings.bySource["osm"] ?? 0) : 0).toBe(1);

    // A non-rendered part (replaced on parentA by procedural massing) must NOT justify suppressing neighborB even when their raw elevations overlap.
    const partLeftId = normOsm.buildings.find((b) => b.localId === parentAId)!.parts![0]!.localId;
    const rawOsmDoc = JSON.parse(
      readSourceFixture(path.join(inputDir, "osm-buildings-350m.offsets.json")),
    ) as {
      elements: Array<{ type: string; id: number; tags?: Record<string, string> }>;
    };
    rawOsmDoc.elements.find((el) => el.type === "way" && el.id === 998804)!.tags = {
      building: "yes",
      "building:min_height": "13",
      height: "17",
    };
    writeSourceFixture(
      path.join(inputDir, "osm-buildings-350m.offsets.json"),
      JSON.stringify(rawOsmDoc),
    );
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: partLeftId,
            duplicateBuildingId: neighborBId,
            action: "suppress",
            reason: "invalid attempt to suppress neighbor using part overridden by parent massing",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const candWithOverriddenPart = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect(
      "stalePartRules" in candWithOverriddenPart ? candWithOverriddenPart.stalePartRules : [],
    ).toContainEqual(
      expect.objectContaining({
        primaryBuildingId: partLeftId,
        duplicateBuildingId: neighborBId,
        staleCode: "CONFLATE_STALE_SUPPRESS_RULE",
      }),
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "CONFLATE_STALE_SUPPRESS_RULE",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("applies OSM review suppression waivers identically in candidate refresh and canonical rebuild", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-review-waiver-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkNodeRing = (baseId: number, minX: number, maxX: number, minZ: number, maxZ: number) => {
      const nodes = [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
      ].map((p, idx) => ({ type: "node" as const, id: baseId + idx, lon: p.lon, lat: p.lat }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), nodes[0]!.id] };
    };

    writeSourceFixture(
      path.join(inputDir, "overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      path.join(inputDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const outerRing = mkNodeRing(999100, -222, -214, -60, -52);
    const innerRingA = mkNodeRing(999200, -220, -219, -58, -57);
    const innerRingB = mkNodeRing(999300, -217, -216, -55, -54);
    const otherRing = mkNodeRing(999400, -222, -214, -60, -52);

    const buildSnapshot = (includeOtherOsm: boolean) => ({
      version: 0.6,
      source: "OpenStreetMap API v0.6 map.json",
      licence: "ODbL-1.0",
      fetchedAt: "2026-12-02T02:38:01Z",
      attribution: "© OpenStreetMap contributors (ODbL 1.0)",
      elements: [
        ...outerRing.nodes,
        ...innerRingA.nodes,
        ...innerRingB.nodes,
        ...(includeOtherOsm ? otherRing.nodes : []),
        {
          type: "way" as const,
          id: 999801,
          nodes: outerRing.nodeIds,
          tags: { building: "yes", height: "12" },
        },
        {
          type: "way" as const,
          id: 999802,
          nodes: innerRingA.nodeIds,
        },
        {
          type: "way" as const,
          id: 999803,
          nodes: innerRingB.nodeIds,
        },
        ...(includeOtherOsm
          ? [
              {
                type: "way" as const,
                id: 999804,
                nodes: otherRing.nodeIds,
                tags: {
                  building: "yes",
                  "building:min_height": "7",
                  height: "9",
                },
              },
            ]
          : []),
        {
          type: "relation" as const,
          id: 999901,
          tags: { type: "multipolygon", building: "apartments", height: "6" },
          members: [
            { type: "way" as const, ref: 999801, role: "outer" },
            { type: "way" as const, ref: 999802, role: "inner" },
          ],
        },
        {
          type: "relation" as const,
          id: 999902,
          tags: {
            type: "multipolygon",
            building: "commercial",
            "building:min_height": "10",
            height: "16",
          },
          members: [
            { type: "way" as const, ref: 999801, role: "outer" },
            { type: "way" as const, ref: 999803, role: "inner" },
          ],
        },
      ],
    });

    const convertedWithOther = osmOverpassToGeoJson(buildSnapshot(true));
    const normOsm = normalizeGeoJsonSource(convertedWithOther, {
      origin: georef.origin,
      datasetRevision: "osm-300m",
      source: {
        kind: "osm",
        namespace: "osm-300m-primary",
        revision: "osm-api-0.6-2026-12-02T02:38:01Z",
        licence: "ODbL-1.0",
        observedAt: "2026-12-02T02:38:01Z",
      },
    });
    const relAId = normOsm.buildings.find((b) => b.localId.includes("relation-999901"))!.localId;
    const relBId = normOsm.buildings.find((b) => b.localId.includes("relation-999902"))!.localId;
    const wayXId = normOsm.buildings.find((b) => b.localId.includes("way-999801"))!.localId;
    const otherOsmId = normOsm.buildings.find((b) => b.localId.includes("way-999804"))!.localId;

    const snapshotPath = path.join(inputDir, "osm-buildings-350m.offsets.json");
    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const candidatesPath = path.join(inputDir, "conflation-rules.candidates.json");

    // Case (a): one reviewed suppress rule waives the sibling relation's review pair on the shared outer way.
    writeSourceFixture(snapshotPath, JSON.stringify(buildSnapshot(false)));
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: relAId,
            duplicateBuildingId: wayXId,
            action: "suppress",
            reason: "reviewed shared outer suppressed under relA",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const candA = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in candA ? candA.mode : undefined).toBe("write-candidates");
    expect(JSON.parse(readFileSync(candidatesPath, "utf8"))).toHaveLength(1);
    const rebuildA = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, rebuildA.packageSha256);
    expect("buildings" in rebuildA ? (rebuildA.buildings.bySource["osm"] ?? 0) : 0).toBe(2);

    // Case (b): a non-review explicit suppress rule targeting the shared outer way waives both review pairs.
    writeSourceFixture(snapshotPath, JSON.stringify(buildSnapshot(true)));
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: otherOsmId,
            duplicateBuildingId: wayXId,
            action: "suppress",
            reason: "explicit non-review rule suppresses shared outer way",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const candB = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in candB ? candB.mode : undefined).toBe("write-candidates");
    expect(JSON.parse(readFileSync(candidatesPath, "utf8"))).toHaveLength(1);
    const rebuildB = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, rebuildB.packageSha256);
    expect("buildings" in rebuildB ? (rebuildB.buildings.bySource["osm"] ?? 0) : 0).toBe(3);

    // Case (c): keep-both on a vertically disjoint relA::wayX leaves wayX unsuppressed so relB::wayX still fails closed in both modes.
    writeSourceFixture(
      snapshotPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...outerRing.nodes,
          ...innerRingA.nodes,
          ...innerRingB.nodes,
          {
            type: "way" as const,
            id: 999801,
            nodes: outerRing.nodeIds,
            tags: {
              building: "yes",
              "building:min_height": "6.5",
              height: "9",
            },
          },
          {
            type: "way" as const,
            id: 999802,
            nodes: innerRingA.nodeIds,
          },
          {
            type: "way" as const,
            id: 999803,
            nodes: innerRingB.nodeIds,
          },
          {
            type: "relation" as const,
            id: 999901,
            tags: { type: "multipolygon", building: "apartments", height: "6" },
            members: [
              { type: "way" as const, ref: 999801, role: "outer" },
              { type: "way" as const, ref: 999802, role: "inner" },
            ],
          },
          {
            type: "relation" as const,
            id: 999902,
            tags: {
              type: "multipolygon",
              building: "commercial",
              "building:min_height": "10",
              height: "16",
            },
            members: [
              { type: "way" as const, ref: 999801, role: "outer" },
              { type: "way" as const, ref: 999803, role: "inner" },
            ],
          },
        ],
      }),
    );
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: relAId,
            duplicateBuildingId: wayXId,
            action: "keep-both",
            reason: "keep-both does not waive sibling relation review",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() =>
      rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true }),
    ).toThrow(`REBUILD_UNRESOLVED_OSM_REVIEW:${JSON.stringify([[relBId, wayXId]])}`);
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      `REBUILD_UNRESOLVED_OSM_REVIEW:${JSON.stringify([[relBId, wayXId]])}`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("allows valid part suppression to clear an OSM standalone outer building review pair", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-part-review-waiver-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkNodeRing = (baseId: number, minX: number, maxX: number, minZ: number, maxZ: number) => {
      const nodes = [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
      ].map((p, idx) => ({ type: "node" as const, id: baseId + idx, lon: p.lon, lat: p.lat }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), nodes[0]!.id] };
    };

    writeSourceFixture(
      path.join(inputDir, "overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      path.join(inputDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const outerRing = mkNodeRing(999500, -222, -214, -60, -52);
    const innerRing = mkNodeRing(999550, -220, -219, -58, -57);
    const partParentRing = mkNodeRing(999600, -222, -214, -60, -52);
    const partLeftRing = mkNodeRing(999650, -222, -218, -60, -52);
    const partRightRing = mkNodeRing(999700, -218, -214, -60, -52);
    const snapshot = {
      version: 0.6,
      source: "OpenStreetMap API v0.6 map.json",
      licence: "ODbL-1.0",
      fetchedAt: "2026-12-02T02:38:01Z",
      attribution: "© OpenStreetMap contributors (ODbL 1.0)",
      elements: [
        ...outerRing.nodes,
        ...innerRing.nodes,
        ...partParentRing.nodes,
        ...partLeftRing.nodes,
        ...partRightRing.nodes,
        {
          type: "way" as const,
          id: 999811,
          nodes: outerRing.nodeIds,
          tags: {
            building: "yes",
            "building:min_height": "6",
            height: "14",
          },
        },
        {
          type: "way" as const,
          id: 999812,
          nodes: innerRing.nodeIds,
        },
        {
          type: "way" as const,
          id: 999810,
          nodes: partParentRing.nodeIds,
          tags: {
            building: "yes",
            "building:min_height": "8",
            height: "12",
          },
        },
        {
          type: "way" as const,
          id: 999813,
          nodes: partLeftRing.nodeIds,
          tags: {
            "building:part": "yes",
            "building:parent": "way/999810",
            "building:min_height": "8",
            height: "12",
          },
        },
        {
          type: "way" as const,
          id: 999814,
          nodes: partRightRing.nodeIds,
          tags: {
            "building:part": "yes",
            "building:parent": "way/999810",
            "building:min_height": "8",
            height: "12",
          },
        },
        {
          type: "relation" as const,
          id: 999911,
          tags: { type: "multipolygon", building: "apartments", height: "6" },
          members: [
            { type: "way" as const, ref: 999811, role: "outer" },
            { type: "way" as const, ref: 999812, role: "inner" },
          ],
        },
      ],
    };

    const converted = osmOverpassToGeoJson(snapshot);
    const normOsm = normalizeGeoJsonSource(converted, {
      origin: georef.origin,
      datasetRevision: "osm-300m",
      source: {
        kind: "osm",
        namespace: "osm-300m-primary",
        revision: "osm-api-0.6-2026-12-02T02:38:01Z",
        licence: "ODbL-1.0",
        observedAt: "2026-12-02T02:38:01Z",
      },
    });
    const relBuilding = normOsm.buildings.find((b) => b.localId.includes("relation-999911"))!;
    const partParent = normOsm.buildings.find((b) => b.localId.includes("way-999810"))!;
    const wayOuterId = normOsm.buildings.find((b) => b.localId.includes("way-999811"))!.localId;
    const partId = partParent.parts!.find((p) => p.localId.includes("way-999813"))!.localId;

    const snapshotPath = path.join(inputDir, "osm-buildings-350m.offsets.json");
    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const candidatesPath = path.join(inputDir, "conflation-rules.candidates.json");
    const outputPackagePath = path.join(tmp, "src/world/data/homeNeighborhood.json");

    writeSourceFixture(snapshotPath, JSON.stringify(snapshot));
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: partId,
            duplicateBuildingId: wayOuterId,
            action: "suppress",
            reason: "part suppression supersedes overlapping standalone outer way",
          },
        ],
        null,
        2,
      )}\n`,
    );

    const cand = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in cand ? cand.mode : undefined).toBe("write-candidates");
    expect(JSON.parse(readFileSync(candidatesPath, "utf8"))).toHaveLength(1);

    const rebuilt = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, rebuilt.packageSha256);
    expect("buildings" in rebuilt ? (rebuilt.buildings.bySource["osm"] ?? 0) : 0).toBe(2);
    const parsedPkg = parseWorldPackage(readFileSync(outputPackagePath, "utf8"));
    expect(parsedPkg.ok).toBe(true);
    if (!parsedPkg.ok) throw new Error(parsedPkg.errorCode);
    expect(parsedPkg.world.buildings.some((b) => b.localId === relBuilding.localId)).toBe(true);
    expect(parsedPkg.world.buildings.some((b) => b.localId === partParent.localId)).toBe(true);
    expect(parsedPkg.world.buildings.some((b) => b.localId === wayOuterId)).toBe(false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("generateValidatedCandidateRules preserves valid reviewed same-source decisions, reports stale building rules, and enforces pinned hash in writeCandidates", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const enrichment = JSON.parse(
    readFileSync(path.join(repoRoot, "src/world/data/homeNeighborhood.enrichment.json"), "utf8"),
  ) as EnrichmentLayer;
  const box = (
    id: string,
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    source: "osm" | "overture" = "osm",
  ): Building => ({
    localId: id,
    geometry: {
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
    },
    footprintKind: "footprint",
    wallHeight: 6,
    roofType: "flat",
    provenance: { source, quality: "source_only" },
  });
  const mkWorld = (buildings: Building[]): WorldData => ({
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "cand-review-preserve",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: true,
      chunks: [],
      assetHashes: {},
      licences: ["ODbL-1.0"],
      coverage: { quality: "source_only", sourceCount: 1 },
    },
    roads: [],
    lots: [],
    buildings,
  });

  // Same-source pair where small (4x4 = 16 m2) is reviewed as winner over large (10x10 = 100 m2).
  const smallWinner = box("osm-small-winner", 0, 0, 4, 4);
  const largeDuplicate = box("osm-large-dup", 0, 0, 10, 10);
  const isolatedA = box("osm-isolated-a", 40, 0, 45, 5);
  const isolatedB = box("osm-isolated-b", 60, 0, 65, 5);
  const overlapC = box("osm-overlap-c", 80, 0, 90, 10);
  const overlapD = box("osm-overlap-d", 85, 0, 95, 10);

  const staleOut: StaleConflationRule[] = [];
  const reviewedSmallerWins: ConflationRule = {
    primaryBuildingId: smallWinner.localId,
    duplicateBuildingId: largeDuplicate.localId,
    reason: "owner verified smaller building matches current survey",
  };
  const explicitInputs: ConflationRule[] = [
    reviewedSmallerWins,
    {
      primaryBuildingId: "osm-missing-primary",
      duplicateBuildingId: isolatedA.localId,
      reason: "removed building from prior snapshot",
    },
    {
      primaryBuildingId: isolatedA.localId,
      duplicateBuildingId: isolatedB.localId,
      reason: "previously overlapped before footprint edit",
    },
    {
      primaryBuildingId: isolatedA.localId,
      duplicateBuildingId: isolatedB.localId,
      action: "keep-both",
      reason: "previously grazed before footprint edit",
    },
    {
      primaryBuildingId: overlapC.localId,
      duplicateBuildingId: overlapD.localId,
      action: "keep-both",
      reason: "deep overlap with known wallHeight cannot be inset-separated",
    },
  ];
  const candidateRules = generateValidatedCandidateRules(
    [mkWorld([smallWinner, largeDuplicate, isolatedA, isolatedB, overlapC, overlapD])],
    enrichment,
    [],
    explicitInputs,
    undefined,
    staleOut,
  );
  expect(
    candidateRules.some(
      (r) =>
        r.primaryBuildingId === smallWinner.localId &&
        r.duplicateBuildingId === largeDuplicate.localId &&
        (r.action ?? "suppress") === "suppress" &&
        r.reason === reviewedSmallerWins.reason,
    ),
  ).toBe(true);
  expect(
    candidateRules.some(
      (r) =>
        r.primaryBuildingId === largeDuplicate.localId &&
        r.duplicateBuildingId === smallWinner.localId,
    ),
  ).toBe(false);
  expect(staleOut.map((entry) => entry.staleCode)).toEqual([
    "CONFLATE_RULE_TARGET_NOT_FOUND",
    "CONFLATE_STALE_SUPPRESS_RULE",
    "CONFLATE_STALE_KEEP_BOTH_RULE",
    "CONFLATE_KEEP_BOTH_NOT_SEPARABLE",
  ]);

  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-cand-pin-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const georefPath = path.join(tmp, "src/world/data/homeNeighborhood.georef.json");
    const candidatesPath = path.join(
      tmp,
      "pipeline/data/home-300m/conflation-rules.candidates.json",
    );

    const canonicalCand = rebuildHome300m({ rootDir: tmp, writeCandidates: true });
    expect("mode" in canonicalCand ? canonicalCand.mode : undefined).toBe("write-candidates");
    expect(
      "staleBuildingRules" in canonicalCand ? canonicalCand.staleBuildingRules : undefined,
    ).toEqual([]);
    expect("stalePartRules" in canonicalCand ? canonicalCand.stalePartRules : undefined).toEqual(
      [],
    );
    expect(existsSync(candidatesPath)).toBe(true);
    rmSync(candidatesPath);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { packageSha256: string };
    manifest.packageSha256 = "0".repeat(64);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp, writeCandidates: true })).toThrow(
      "REBUILD_OUTPUT_HASH_MISMATCH",
    );
    expect(existsSync(candidatesPath)).toBe(false);

    const georef = JSON.parse(readFileSync(georefPath, "utf8")) as {
      schemaVersion: "1.0";
      packageSha256: string;
      origin: { latitude: number; longitude: number };
    };
    const origManifest = readFileSync(
      path.join(repoRoot, "pipeline/data/home-300m/manifest.json"),
      "utf8",
    );
    writeFileSync(manifestPath, origManifest);
    georef.packageSha256 = "f".repeat(64);
    writeFileSync(georefPath, `${JSON.stringify(georef, null, 2)}\n`);
    expect(() => rebuildHome300m({ rootDir: tmp, writeCandidates: true })).toThrow(
      "REBUILD_OUTPUT_HASH_MISMATCH",
    );
    expect(existsSync(candidatesPath)).toBe(false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("sweepTargetTempFiles and rebuildHome300m clean both legacy repair.tmp and standard tmp orphan package files", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-repair-sweep-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const legacyRepairOrphan = path.join(
      tmp,
      "src/world/data/homeNeighborhood.json.repair.tmp.4242.abcdef012345",
    );
    const standardTmpOrphan = path.join(
      tmp,
      "src/world/data/homeNeighborhood.json.tmp.4242.fedcba987654",
    );
    const keepSibling = path.join(tmp, "src/world/data/homeNeighborhood.json.keep");
    writeFileSync(legacyRepairOrphan, '{"orphan":"legacy-repair"}\n');
    writeFileSync(standardTmpOrphan, '{"orphan":"standard-tmp"}\n');
    writeFileSync(keepSibling, "preserve-me\n");

    const repaired = rebuildHome300m({ rootDir: tmp });
    expect("packageSha256" in repaired).toBe(true);
    expect(existsSync(legacyRepairOrphan)).toBe(false);
    expect(existsSync(standardTmpOrphan)).toBe(false);
    expect(existsSync(keepSibling)).toBe(true);

    writeFileSync(legacyRepairOrphan, '{"orphan":"legacy-repair-2"}\n');
    expect(sweepTargetTempFiles([pkgPath])).toBe(true);
    expect(existsSync(legacyRepairOrphan)).toBe(false);
    expect(existsSync(keepSibling)).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("validates part suppression rules against final surviving volumes when another rule removes the overlapping part", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-surviving-part-rule-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkNodeRing = (baseId: number, minX: number, maxX: number, minZ: number, maxZ: number) => {
      const nodes = [
        toLonLat(minX, minZ),
        toLonLat(maxX, minZ),
        toLonLat(maxX, maxZ),
        toLonLat(minX, maxZ),
      ].map((p, idx) => ({ type: "node" as const, id: baseId + idx, lon: p.lon, lat: p.lat }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), nodes[0]!.id] };
    };

    writeSourceFixture(
      path.join(inputDir, "overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      path.join(inputDir, "open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const aOuter = mkNodeRing(997100, -222, -214, -60, -52);
    const partP = mkNodeRing(997200, -222, -214, -60, -52);
    const bOuter = mkNodeRing(997400, -222, -218, -60, -52);
    const partR = mkNodeRing(997500, -222, -218, -60, -52);
    const cPoly = mkNodeRing(997700, -218, -214, -60, -52);

    const snapshot = {
      version: 0.6,
      source: "OpenStreetMap API v0.6 map.json",
      licence: "ODbL-1.0",
      fetchedAt: "2026-12-02T02:38:01Z",
      attribution: "© OpenStreetMap contributors (ODbL 1.0)",
      elements: [
        ...aOuter.nodes,
        ...partP.nodes,
        ...bOuter.nodes,
        ...partR.nodes,
        ...cPoly.nodes,
        {
          type: "way" as const,
          id: 997801,
          nodes: aOuter.nodeIds,
          tags: { building: "yes", "building:min_height": "18", height: "24" },
        },
        {
          type: "way" as const,
          id: 997802,
          nodes: partP.nodeIds,
          tags: {
            "building:part": "yes",
            "building:parent": "way/997801",
            "building:min_height": "0",
            height: "12",
          },
        },
        {
          type: "way" as const,
          id: 997804,
          nodes: bOuter.nodeIds,
          tags: { building: "yes", "building:min_height": "18", height: "24" },
        },
        {
          type: "way" as const,
          id: 997805,
          nodes: partR.nodeIds,
          tags: {
            "building:part": "yes",
            "building:parent": "way/997804",
            "building:min_height": "0",
            height: "12",
          },
        },
        {
          type: "way" as const,
          id: 997807,
          nodes: cPoly.nodeIds,
          tags: { building: "yes", height: "12" },
        },
      ],
    };

    const normOsm = normalizeGeoJsonSource(osmOverpassToGeoJson(snapshot), {
      origin: georef.origin,
      datasetRevision: "osm-300m",
      source: {
        kind: "osm",
        namespace: "osm-300m-primary",
        revision: "osm-api-0.6-2026-12-02T02:38:01Z",
        licence: "ODbL-1.0",
        observedAt: "2026-12-02T02:38:01Z",
      },
    });
    const bldgA = normOsm.buildings.find((b) => b.localId.includes("way-997801"))!;
    const bldgB = normOsm.buildings.find((b) => b.localId.includes("way-997804"))!;
    const bldgCId = normOsm.buildings.find((b) => b.localId.includes("way-997807"))!.localId;
    const partPId = bldgA.parts!.find((p) => p.localId.includes("way-997802"))!.localId;
    const partRId = bldgB.parts!.find((p) => p.localId.includes("way-997805"))!.localId;

    const snapshotPath = path.join(inputDir, "osm-buildings-350m.offsets.json");
    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const candidatesPath = path.join(inputDir, "conflation-rules.candidates.json");

    writeSourceFixture(snapshotPath, JSON.stringify(snapshot));
    const missingBuildingRule = {
      primaryBuildingId: "synthetic-missing-primary",
      duplicateBuildingId: "synthetic-missing-duplicate",
      reason: "synthetic-building-note",
    };
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: bldgA.localId,
            duplicateBuildingId: partRId,
            action: "suppress",
            reason: "relies on wing P overlapping part R",
          },
          {
            primaryBuildingId: bldgCId,
            duplicateBuildingId: partPId,
            action: "suppress",
            reason: "removes wing P cleanly",
          },
          missingBuildingRule,
        ],
        null,
        2,
      )}\n`,
    );

    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "CONFLATE_STALE_SUPPRESS_RULE",
    );

    const cand = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in cand ? cand.stalePartRules : undefined).toEqual([
      {
        primaryBuildingId: bldgA.localId,
        duplicateBuildingId: partRId,
        action: "suppress",
        reason: "relies on wing P overlapping part R",
        staleCode: "CONFLATE_STALE_SUPPRESS_RULE",
      },
    ]);
    expect(JSON.parse(readFileSync(candidatesPath, "utf8"))).toEqual([
      {
        primaryBuildingId: bldgCId,
        duplicateBuildingId: partPId,
        action: "suppress",
        reason: "removes wing P cleanly",
      },
    ]);

    const api = candidatesSummary(cand);
    expect(api.staleBuildingRules).toEqual([
      { ...missingBuildingRule, action: "suppress", staleCode: "CONFLATE_RULE_TARGET_NOT_FOUND" },
    ]);
    const entry = path.join(import.meta.dir, "rebuild-home-300m.ts");
    const invoke =
      'const { runRebuildCli } = require(process.argv[1]); runRebuildCli(["--write-candidates", "--allow-unpinned-inputs"], process.cwd());';
    const result = spawnSync(process.execPath, ["-e", invoke, entry], {
      cwd: tmp,
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report).toMatchObject({
      mode: "write-candidates",
      candidateRuleCount: 1,
      stalePartRuleCount: 1,
      staleBuildingRuleCount: 1,
    });
    expect(report["stalePartRules"]).toEqual([{ staleCode: "CONFLATE_STALE_SUPPRESS_RULE" }]);
    expect(report["staleBuildingRules"]).toEqual([{ staleCode: "CONFLATE_RULE_TARGET_NOT_FOUND" }]);
    expect(report["candidatesPath"]).toBeUndefined();
    for (const note of [api.stalePartRules[0]!.reason, missingBuildingRule.reason]) {
      expect(result.stdout + result.stderr).not.toContain(note);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildVehicleLaneSamples gates elevated perimeter-exit fade samples on deck support", () => {
  const bridgeExitRoad: WorldData["roads"][number] = {
    localId: "elevated-perimeter-bridge-exit",
    polylineENU: [
      [180, 0],
      [210, 0],
    ],
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth: 6,
    sidewalkWidths: [0, 0],
    elevationLayer: 1,
    structure: "bridge",
    baseElevation: 5,
    direction: "forward",
    provenance: { source: "survey", quality: "verified" },
  };
  const laneSamples = buildVehicleLaneSamples([bridgeExitRoad]);

  const beyondDeckBuilding: Building = {
    localId: "beyond-bridge-end",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [210.5, -3],
          [216, -3],
          [216, 3],
          [210.5, 3],
          [210.5, -3],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 4.5,
    wallHeight: 4,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  };
  expect(checkVehicleLaneIntrusion(beyondDeckBuilding, laneSamples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  const onDeckBuilding: Building = {
    ...beyondDeckBuilding,
    localId: "on-supported-bridge-deck",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [195, -2],
          [200, -2],
          [200, 2],
          [195, 2],
          [195, -2],
        ],
      ],
    },
  };
  expect(checkVehicleLaneIntrusion(onDeckBuilding, laneSamples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("buildVehicleLaneSamples gates elevated reverse-yield intervals on deck support", () => {
  const mkBridge = (
    localId: string,
    polylineENU: [number, number][],
    carriagewayWidth: number,
  ): WorldData["roads"][number] => ({
    localId,
    polylineENU,
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth,
    sidewalkWidths: [0, 0],
    elevationLayer: 1,
    structure: "bridge",
    baseElevation: 5,
    direction: "both",
    provenance: { source: "survey", quality: "verified" },
  });
  const roads: WorldData["roads"] = [
    mkBridge(
      "north-arm",
      [
        [0, -60],
        [0, 0],
      ],
      5,
    ),
    mkBridge(
      "south-arm",
      [
        [0, 0],
        [0, 60],
      ],
      5,
    ),
    mkBridge(
      "short-bridge-leg",
      [
        [0, 0],
        [14, 0],
      ],
      5,
    ),
    mkBridge(
      "east-bridge-out",
      [
        [14, 0],
        [120, 0],
      ],
      5,
    ),
  ];
  const laneSamples = buildVehicleLaneSamples(roads);

  // Bus center at minBackS=0.2 places its rear at x = 0.2 - 3.4 = -3.2, off the [-2.5, 2.5] deck head.
  const beyondHeadBuilding: Building = {
    localId: "beside-unsupported-bridge-reverse-head",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-3.3, -1.6],
          [-2.6, -1.6],
          [-2.6, 1.6],
          [-3.3, 1.6],
          [-3.3, -1.6],
        ],
      ],
    },
    footprintKind: "footprint",
    baseElevation: 4.5,
    wallHeight: 4,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  };
  expect(checkVehicleLaneIntrusion(beyondHeadBuilding, laneSamples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  // Inside [-2.4, 2.4] behind forwardStartS, reverse-yield IS deck-supported for buses backing inside the junction.
  const supportedReverseBuilding: Building = {
    ...beyondHeadBuilding,
    localId: "inside-supported-bridge-reverse-interval",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-1.5, -1.8],
          [0.5, -1.8],
          [0.5, 1.8],
          [-1.5, 1.8],
          [-1.5, -1.8],
        ],
      ],
    },
  };
  expect(checkVehicleLaneIntrusion(supportedReverseBuilding, laneSamples)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("rejects suppressing an OSM building that still carries unsuppressed parts", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-suppress-with-parts-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const osmPath = path.join(inputDir, "osm-buildings-350m.offsets.json");
    const msPath = path.join(inputDir, "overture-ms-350m.offsets.json");
    const gobPath = path.join(inputDir, "open-buildings-350m.offsets.json");
    const rulesPath = path.join(inputDir, "conflation-rules.json");
    const outputPkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");

    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      gobPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkNodes = (baseId: number, corners: Array<[number, number]>) => {
      const nodes = corners.map(([e, z], idx) => {
        const ll = toLonLat(e, z);
        return { type: "node" as const, id: baseId + idx, lon: ll.lon, lat: ll.lat };
      });
      return { nodes, nodeIds: [...nodes.map((n) => n.id), nodes[0]!.id] };
    };
    const outer = mkNodes(994100, [
      [-220, -60],
      [-212, -60],
      [-212, -52],
      [-220, -52],
    ]);
    const inner = mkNodes(994200, [
      [-218, -58],
      [-214, -58],
      [-214, -54],
      [-218, -54],
    ]);
    const projectingPart = mkNodes(994300, [
      [-220, -60],
      [-216, -60],
      [-216, -52],
      [-220, -52],
    ]);
    const rightWingPart = mkNodes(994400, [
      [-216, -60],
      [-212, -60],
      [-212, -52],
      [-216, -52],
    ]);

    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...outer.nodes,
          ...inner.nodes,
          ...projectingPart.nodes,
          ...rightWingPart.nodes,
          {
            type: "way",
            id: 994801,
            nodes: outer.nodeIds,
            tags: { building: "yes", height: "14" },
          },
          { type: "way", id: 994802, nodes: inner.nodeIds },
          {
            type: "way",
            id: 994803,
            nodes: projectingPart.nodeIds,
            tags: { "building:part": "yes", "building:parent": "way/994801", height: "9" },
          },
          {
            type: "way",
            id: 994804,
            nodes: rightWingPart.nodeIds,
            tags: { "building:part": "yes", "building:parent": "way/994801", height: "14" },
          },
          {
            type: "relation",
            id: 994002,
            tags: { type: "multipolygon", building: "yes" },
            members: [
              { type: "way", ref: 994801, role: "outer" },
              { type: "way", ref: 994802, role: "inner" },
            ],
          },
        ],
      }),
    );

    writeFileSync(rulesPath, "[]\n");
    let caughtPairs = "";
    try {
      rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true });
    } catch (err) {
      caughtPairs = err instanceof Error ? err.message : String(err);
    }
    expect(caughtPairs).toContain("REBUILD_UNRESOLVED_OSM_REVIEW:");
    const pairs = JSON.parse(caughtPairs.slice(caughtPairs.indexOf("["))) as Array<
      [string, string]
    >;
    const relationId = pairs.flat().find((id) => id.includes("relation-994002"))!;
    const wayId = pairs.flat().find((id) => id.includes("way-994801"))!;
    expect(relationId).toBeDefined();
    expect(wayId).toBeDefined();

    const pkgBeforeSuppress = readFileSync(outputPkgPath, "utf8");
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: relationId,
            duplicateBuildingId: wayId,
            reason: "suppress duplicate outer way without handling attached parts",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_SUPPRESSED_BUILDING_HAS_PARTS",
    );
    expect(() =>
      rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true }),
    ).toThrow("REBUILD_SUPPRESSED_BUILDING_HAS_PARTS");
    expect(readFileSync(outputPkgPath, "utf8")).toBe(pkgBeforeSuppress);

    // Explicitly suppressing the attached parts first allows suppressing the duplicate outer way cleanly.
    const snapshotNormalized = normalizeGeoJsonSource(
      osmOverpassToGeoJson(JSON.parse(readSourceFixture(osmPath))),
      {
        origin: { ...georef.origin, altitude: 0 },
        datasetRevision: "part-id-lookup",
        source: { kind: "osm", namespace: "osm-300m-primary", revision: "1", licence: "ODbL-1.0" },
      },
    );
    const attachedPartIds = snapshotNormalized.buildings
      .find((b) => b.localId === wayId)!
      .parts!.map((p) => p.localId);
    expect(attachedPartIds).toHaveLength(2);
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          ...attachedPartIds.map((partId) => ({
            primaryBuildingId: relationId,
            duplicateBuildingId: partId,
            action: "suppress" as const,
            allowNonOverlapping: true,
            reason: "explicitly suppress independent part attached to suppressed outer way",
          })),
          {
            primaryBuildingId: relationId,
            duplicateBuildingId: wayId,
            action: "suppress",
            reason: "suppress duplicate outer way after explicit part disposition",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const suppressedBothSummary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, suppressedBothSummary.packageSha256);
    expect(
      "buildings" in suppressedBothSummary ? suppressedBothSummary.buildings.bySource["osm"] : 0,
    ).toBe(1);
    const rebuiltSuppressed = parseWorldPackage(readFileSync(outputPkgPath, "utf8"));
    expect(rebuiltSuppressed.ok).toBe(true);
    const keptRel = rebuiltSuppressed.ok
      ? rebuiltSuppressed.world.buildings.find((b) => b.localId === relationId)
      : undefined;
    expect(keptRel?.geometry.coordinates).toHaveLength(2);
    expect(keptRel?.parts).toBeUndefined();

    // Keeping both preserves both the courtyarded relation and the outer way's parts when vertically disjoint.
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: relationId,
            duplicateBuildingId: wayId,
            action: "keep-both",
            reason:
              "retain vertically disjoint courtyarded relation alongside outer way and its parts",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const rawOsm = JSON.parse(readSourceFixture(osmPath)) as {
      elements: Array<{ type: string; id: number; tags?: Record<string, string> }>;
    };
    const relEl = rawOsm.elements.find((e) => e.type === "relation" && e.id === 994002)!;
    relEl.tags = {
      type: "multipolygon",
      building: "yes",
      "building:min_height": "20",
      height: "30",
    };
    writeSourceFixture(osmPath, JSON.stringify(rawOsm));
    const keptBothSummary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("buildings" in keptBothSummary ? keptBothSummary.buildings.bySource["osm"] : 0).toBe(2);
    const rebuiltKeptBoth = parseWorldPackage(readFileSync(outputPkgPath, "utf8"));
    expect(rebuiltKeptBoth.ok).toBe(true);
    if (rebuiltKeptBoth.ok) {
      const keptWay = rebuiltKeptBoth.world.buildings.find((b) => b.localId === wayId);
      expect(keptWay?.parts?.map((p) => p.localId).sort()).toEqual([...attachedPartIds].sort());
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("quarantines and rejects buildings that intersect unclipped bridge sidewalks", () => {
  const bridge: WorldData["roads"][number] = {
    localId: "bridge-sidewalk-quarantine",
    polylineENU: [
      [-150, -130],
      [-90, -130],
    ],
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth: 6,
    sidewalkWidths: [1.5, 1.5],
    elevationLayer: 2,
    baseElevation: 5,
    structure: "bridge",
    direction: "both",
    surface: "asphalt",
    provenance: { source: "survey", quality: "verified" },
  };
  const strips = buildRoadStrips([bridge]);
  const samples = buildVehicleLaneSamples([bridge]);
  const mkBox = (
    localId: string,
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    wallHeight: number,
  ): Building => ({
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [minX, minZ],
          [maxX, minZ],
          [maxX, maxZ],
          [minX, maxZ],
          [minX, minZ],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  });

  // Sidewalk extends to z = -125.5; this building cuts 1 m inside (-126.5..-125.5), <35% area, centroid outside, zero vehicle-lane hit.
  const hittingSidewalk = mkBox("sidewalk-intruder", -135, -126.5, -115, -106.5, 10);
  const intrusion = measureRoadIntrusion(hittingSidewalk, strips);
  expect(intrusion.centroidInside).toBe(false);
  expect(intrusion.overlapFraction).toBeLessThan(0.35);
  expect(intrusion.bridgeSidewalkOverlapArea).toBeCloseTo(20, 4);
  expect(checkVehicleLaneIntrusion(hittingSidewalk, samples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  const edgeTouching = mkBox("sidewalk-edge-clear", -135, -125.5, -115, -105.5, 10);
  expect(measureRoadIntrusion(edgeTouching, strips).bridgeSidewalkOverlapArea).toBe(0);

  const underBridgeClear = mkBox("under-sidewalk-clear", -110, -126.5, -95, -106.5, 3);
  expect(measureRoadIntrusion(underBridgeClear, strips).bridgeSidewalkOverlapArea).toBe(0);

  const overheadSidewalkClear = {
    ...mkBox("overhead-sidewalk-clear", -135, -126.5, -115, -106.5, 4),
    baseElevation: 8.5,
  };
  expect(measureRoadIntrusion(overheadSidewalkClear, strips).bridgeSidewalkOverlapArea).toBe(0);
  expect(measureRoadIntrusion(overheadSidewalkClear, strips).totalOverlapArea).toBe(0);

  const overheadSidewalkHit = {
    ...mkBox("overhead-sidewalk-hit", -135, -126.5, -115, -106.5, 4),
    baseElevation: 7.0,
  };
  expect(measureRoadIntrusion(overheadSidewalkHit, strips).bridgeSidewalkOverlapArea).toBeCloseTo(
    20,
    4,
  );

  const overheadCarriagewayHit = {
    ...mkBox("overhead-carriageway-hit", -135, -129, -115, -127.5, 4),
    baseElevation: 8.5,
  };
  expect(measureRoadIntrusion(overheadCarriagewayHit, strips).bridgeSidewalkOverlapArea).toBe(0);
  expect(measureRoadIntrusion(overheadCarriagewayHit, strips).totalOverlapArea).toBeGreaterThan(0);

  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-bridge-sidewalk-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const focalPath = path.join(tmp, "pipeline/data/home-300m/focal-survey-and-roads.json");
    const osmPath = path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const gobPath = path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");

    const focalData = JSON.parse(readFileSync(focalPath, "utf8")) as {
      roads: Array<Record<string, unknown>>;
      focalBuildings: unknown[];
    };
    focalData.roads = [bridge as unknown as Record<string, unknown>];
    writeFileSync(focalPath, JSON.stringify(focalData));
    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      gobPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );
    writeFileSync(rulesPath, "[]\n");

    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkRect = (baseId: number, x0: number, z0: number, x1: number, z1: number) => {
      const corners = [toLonLat(x0, z0), toLonLat(x1, z0), toLonLat(x1, z1), toLonLat(x0, z1)];
      const nodes = corners.map((c, idx) => ({
        type: "node" as const,
        id: baseId + idx,
        lon: c.lon,
        lat: c.lat,
      }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), baseId] };
    };
    const hitPoly = mkRect(993100, -135, -126.5, -115, -106.5);
    const clearPoly = mkRect(993200, -135, -125.5, -115, -105.5);
    const underPoly = mkRect(993300, -110, -126.5, -95, -106.5);
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...hitPoly.nodes,
          ...clearPoly.nodes,
          ...underPoly.nodes,
          {
            type: "way",
            id: 993801,
            nodes: hitPoly.nodeIds,
            tags: { building: "yes", height: "10" },
          },
          {
            type: "way",
            id: 993802,
            nodes: clearPoly.nodeIds,
            tags: { building: "yes", height: "10" },
          },
          {
            type: "way",
            id: 993803,
            nodes: underPoly.nodeIds,
            tags: { building: "yes", height: "3" },
          },
        ],
      }),
    );

    const summary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    syncEnrichmentBasePin(tmp, summary.packageSha256);
    expect("filters" in summary ? summary.filters.osm.dropped.roadIntrusion : 0).toBe(1);
    expect("filters" in summary ? summary.filters.osm.kept : 0).toBe(2);
    const pkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(pkg.ok).toBe(true);
    if (pkg.ok) {
      const osmIds = pkg.world.buildings
        .filter((b) => b.provenance.source === "osm")
        .map((b) => b.localId);
      expect(osmIds.some((id) => id.includes("way-993801"))).toBe(false);
      expect(osmIds.some((id) => id.includes("way-993802"))).toBe(true);
      expect(osmIds.some((id) => id.includes("way-993803"))).toBe(true);
    }

    // Post-massing check must also reject a building whose unknown-height parent passes pre-filter beneath the bridge via a low part, then rises into the bridge sidewalk under estimated massing.
    const enrichPath = path.join(tmp, "src/world/data/homeNeighborhood.enrichment.json");
    const enrichJson = JSON.parse(readFileSync(enrichPath, "utf8")) as EnrichmentLayer;
    enrichJson.generator.massing.levelsWeights = [0, 0, 1, 0];
    writeFileSync(enrichPath, JSON.stringify(enrichJson));
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...underPoly.nodes,
          { type: "way", id: 993804, nodes: underPoly.nodeIds, tags: { building: "yes" } },
          {
            type: "way",
            id: 993805,
            nodes: underPoly.nodeIds,
            tags: { "building:part": "yes", "building:parent": "way/993804", height: "3" },
          },
        ],
      }),
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_FINAL_MASSING_ROAD_INTRUSION",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("quarantines buildings intersecting only raised sidewalks on elevated surface roads", () => {
  const elevatedSurface: WorldData["roads"][number] = {
    localId: "elevated-surface-sidewalk-quarantine",
    polylineENU: [
      [-150, -130],
      [-90, -130],
    ],
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth: 6,
    sidewalkWidths: [1.5, 1.5],
    elevationLayer: 1,
    baseElevation: 5,
    structure: "surface",
    direction: "both",
    surface: "asphalt",
    provenance: { source: "survey", quality: "verified" },
  };
  const strips = buildRoadStrips([elevatedSurface]);
  const samples = buildVehicleLaneSamples([elevatedSurface]);
  const mkBox = (
    localId: string,
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    wallHeight: number,
  ): Building => ({
    localId,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [minX, minZ],
          [maxX, minZ],
          [maxX, maxZ],
          [minX, maxZ],
          [minX, minZ],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight,
    roofType: "flat",
    provenance: { source: "osm", quality: "source_only" },
    attributes: { wallHeight: { source: "osm", quality: "source_only" } },
  });

  const hittingSidewalk = mkBox("elev-surface-sw-intruder", -135, -126.5, -115, -106.5, 10);
  const intrusion = measureRoadIntrusion(hittingSidewalk, strips);
  expect(intrusion.centroidInside).toBe(false);
  expect(intrusion.overlapFraction).toBeLessThan(0.35);
  expect(intrusion.bridgeSidewalkOverlapArea).toBeCloseTo(20, 4);
  expect(checkVehicleLaneIntrusion(hittingSidewalk, samples)).toEqual({
    hitsNonAlley: false,
    hitsAny: false,
  });

  const edgeTouching = mkBox("elev-surface-sw-edge-clear", -135, -125.5, -115, -105.5, 10);
  expect(measureRoadIntrusion(edgeTouching, strips).bridgeSidewalkOverlapArea).toBe(0);

  const underClear = mkBox("elev-surface-sw-under-clear", -110, -126.5, -95, -106.5, 3);
  expect(measureRoadIntrusion(underClear, strips).bridgeSidewalkOverlapArea).toBe(0);

  const overheadSidewalkClear = {
    ...mkBox("elev-surface-overhead-sw-clear", -135, -126.5, -115, -106.5, 4),
    baseElevation: 8.5,
  };
  expect(measureRoadIntrusion(overheadSidewalkClear, strips).bridgeSidewalkOverlapArea).toBe(0);
  expect(measureRoadIntrusion(overheadSidewalkClear, strips).totalOverlapArea).toBe(0);

  const overheadSidewalkHit = {
    ...mkBox("elev-surface-overhead-sw-hit", -135, -126.5, -115, -106.5, 4),
    baseElevation: 7.0,
  };
  expect(measureRoadIntrusion(overheadSidewalkHit, strips).bridgeSidewalkOverlapArea).toBeCloseTo(
    20,
    4,
  );

  const overheadCarriagewayHit = {
    ...mkBox("elev-surface-overhead-carriageway-hit", -135, -129, -115, -127.5, 4),
    baseElevation: 8.5,
  };
  expect(measureRoadIntrusion(overheadCarriagewayHit, strips).bridgeSidewalkOverlapArea).toBe(0);
  expect(measureRoadIntrusion(overheadCarriagewayHit, strips).totalOverlapArea).toBeGreaterThan(0);

  // Upward ramps and skewed seams can exceed run.deckTopY; quarantine must use emitted triangle elevations.
  const crossLow: WorldData["roads"][number] = {
    localId: "elev-cross-low",
    polylineENU: [
      [-130, -130],
      [-90, -130],
    ],
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth: 6,
    sidewalkWidths: [1.5, 1.5],
    elevationLayer: 1,
    baseElevation: 5.0,
    structure: "surface",
    direction: "both",
    surface: "asphalt",
    provenance: { source: "survey", quality: "verified" },
  };
  const crossHigh: WorldData["roads"][number] = {
    localId: "elev-cross-high",
    polylineENU: [
      [-110, -150],
      [-110, -110],
    ],
    connectorIds: [],
    roadClass: "primary",
    carriagewayWidth: 8,
    sidewalkWidths: [1.5, 1.5],
    elevationLayer: 1,
    baseElevation: 5.35,
    structure: "surface",
    direction: "both",
    surface: "asphalt",
    provenance: { source: "survey", quality: "verified" },
  };
  const rampStrips = buildRoadStrips([crossLow, crossHigh]);
  const plateauOverhangClear = {
    ...mkBox("elev-cross-plateau-clear", -125, -127, -120, -125, 4),
    baseElevation: 7.5,
  };
  expect(measureRoadIntrusion(plateauOverhangClear, rampStrips).bridgeSidewalkOverlapArea).toBe(0);
  const skewCurbLowClear = {
    ...mkBox("elev-cross-skew-low-clear", -116.2, -127, -115.4, -126.82, 4),
    baseElevation: 7.5,
  };
  expect(measureRoadIntrusion(skewCurbLowClear, rampStrips).bridgeSidewalkOverlapArea).toBe(0);
  const skewOuterRampHit = {
    ...mkBox("elev-cross-skew-ramp-hit", -116.1, -126.2, -115.5, -125.5, 4),
    baseElevation: 7.5,
  };
  expect(measureRoadIntrusion(skewOuterRampHit, rampStrips).bridgeSidewalkOverlapArea).toBeCloseTo(
    0.228,
    3,
  );

  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-elevated-surface-sw-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const focalPath = path.join(tmp, "pipeline/data/home-300m/focal-survey-and-roads.json");
    const osmPath = path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const gobPath = path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");

    const focalData = JSON.parse(readFileSync(focalPath, "utf8")) as {
      roads: Array<Record<string, unknown>>;
      focalBuildings: unknown[];
    };
    focalData.roads = [elevatedSurface as unknown as Record<string, unknown>];
    writeFileSync(focalPath, JSON.stringify(focalData));
    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(
      gobPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );
    writeFileSync(rulesPath, "[]\n");

    const toLonLat = (east: number, z: number) => {
      const geo = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { lon: geo.longitude, lat: geo.latitude };
    };
    const mkRect = (baseId: number, x0: number, z0: number, x1: number, z1: number) => {
      const corners = [toLonLat(x0, z0), toLonLat(x1, z0), toLonLat(x1, z1), toLonLat(x0, z1)];
      const nodes = corners.map((c, idx) => ({
        type: "node" as const,
        id: baseId + idx,
        lon: c.lon,
        lat: c.lat,
      }));
      return { nodes, nodeIds: [...nodes.map((n) => n.id), baseId] };
    };
    const hitPoly = mkRect(994100, -135, -126.5, -115, -106.5);
    const clearPoly = mkRect(994200, -135, -125.5, -115, -105.5);
    const underPoly = mkRect(994300, -110, -126.5, -95, -106.5);
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...hitPoly.nodes,
          ...clearPoly.nodes,
          ...underPoly.nodes,
          {
            type: "way",
            id: 994801,
            nodes: hitPoly.nodeIds,
            tags: { building: "yes", height: "10" },
          },
          {
            type: "way",
            id: 994802,
            nodes: clearPoly.nodeIds,
            tags: { building: "yes", height: "10" },
          },
          {
            type: "way",
            id: 994803,
            nodes: underPoly.nodeIds,
            tags: { building: "yes", height: "3" },
          },
        ],
      }),
    );

    const summary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("filters" in summary ? summary.filters.osm.dropped.roadIntrusion : 0).toBe(1);
    expect("filters" in summary ? summary.filters.osm.kept : 0).toBe(2);
    const pkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(pkg.ok).toBe(true);
    if (pkg.ok) {
      const osmIds = pkg.world.buildings
        .filter((b) => b.provenance.source === "osm")
        .map((b) => b.localId);
      expect(osmIds.some((id) => id.includes("way-994801"))).toBe(false);
      expect(osmIds.some((id) => id.includes("way-994802"))).toBe(true);
      expect(osmIds.some((id) => id.includes("way-994803"))).toBe(true);
    }

    // End-to-end rebuild with ramp-top overhead intrusion at 7.5 m must quarantine the ramp-toe overhang while keeping the plateau overhang.
    syncEnrichmentBasePin(tmp, summary.packageSha256);
    focalData.roads = [
      crossLow as unknown as Record<string, unknown>,
      crossHigh as unknown as Record<string, unknown>,
    ];
    writeFileSync(focalPath, JSON.stringify(focalData));
    const plateauBox = mkRect(994400, -125, -127, -120, -125);
    const rampHitBox = mkRect(994500, -116.1, -126.2, -115.5, -125.5);
    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...plateauBox.nodes,
          ...rampHitBox.nodes,
          {
            type: "way",
            id: 994804,
            nodes: plateauBox.nodeIds,
            tags: { building: "yes", "building:min_height": "7.5", height: "11.5" },
          },
          {
            type: "way",
            id: 994805,
            nodes: rampHitBox.nodeIds,
            tags: { building: "yes", "building:min_height": "7.5", height: "11.5" },
          },
        ],
      }),
    );
    const rampSummary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("filters" in rampSummary ? rampSummary.filters.osm.dropped.roadIntrusion : 0).toBe(1);
    expect("filters" in rampSummary ? rampSummary.filters.osm.kept : 0).toBe(1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rejects suppressing Overture or Open Buildings buildings that carry surviving parts", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-secondary-parts-gate-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const inputDir = path.join(tmp, "pipeline/data/home-300m");
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const osmPath = path.join(inputDir, "osm-buildings-350m.offsets.json");
    const msPath = path.join(inputDir, "overture-ms-350m.offsets.json");
    const gobPath = path.join(inputDir, "open-buildings-350m.offsets.json");
    const rulesPath = path.join(inputDir, "conflation-rules.json");

    const toRingCoords = (corners: Array<[number, number]>) => {
      const pts = corners.map(([east, z]) => {
        const ll = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
        return [ll.longitude, ll.latitude];
      });
      pts.push([...pts[0]!]);
      return pts;
    };
    const mainBox: Array<[number, number]> = [
      [-220, -60],
      [-210, -60],
      [-210, -50],
      [-220, -50],
    ];
    const wingBox: Array<[number, number]> = [
      [-210, -60],
      [-208, -60],
      [-208, -56],
      [-210, -56],
    ];
    const osmNodes = mainBox.map(([east, z], idx) => {
      const ll = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
      return { type: "node" as const, id: 995100 + idx, lon: ll.longitude, lat: ll.latitude };
    });
    const osmNodeIds = [...osmNodes.map((n) => n.id), osmNodes[0]!.id];

    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...osmNodes,
          {
            type: "way",
            id: 995801,
            nodes: osmNodeIds,
            tags: { building: "yes", height: "10" },
          },
        ],
      }),
    );

    const makeSecondaryFeatures = (prefix: string, confidence?: number): GeoJsonFeature[] => [
      {
        type: "Feature",
        id: `${prefix}-parent`,
        properties: {
          building: "yes",
          height: "10",
          ...(confidence !== undefined ? { confidence } : {}),
        },
        geometry: { type: "Polygon", coordinates: [toRingCoords(mainBox)] },
      },
      {
        type: "Feature",
        id: `${prefix}-part-main`,
        properties: {
          "building:part": "yes",
          "building:parent": `${prefix}-parent`,
          height: "10",
          ...(confidence !== undefined ? { confidence } : {}),
        },
        geometry: { type: "Polygon", coordinates: [toRingCoords(mainBox)] },
      },
      {
        type: "Feature",
        id: `${prefix}-part-wing`,
        properties: {
          "building:part": "yes",
          "building:parent": `${prefix}-parent`,
          height: "10",
          ...(confidence !== undefined ? { confidence } : {}),
        },
        geometry: { type: "Polygon", coordinates: [toRingCoords(wingBox)] },
      },
    ];

    const osmNorm = normalizeGeoJsonSource(
      osmOverpassToGeoJson(JSON.parse(readSourceFixture(osmPath))),
      {
        origin: { ...georef.origin, altitude: 0 },
        datasetRevision: "osm-id",
        source: { kind: "osm", namespace: "osm-300m-primary", revision: "1", licence: "ODbL-1.0" },
      },
    );
    const osmBuildingId = osmNorm.buildings[0]!.localId;

    // Case 1: Overture parent carrying 100 m^2 main + 8 m^2 wing must never auto-suppress or accept explicit suppress.
    const msCollection = {
      type: "FeatureCollection" as const,
      release: "2026-11-18.0",
      licence: "ODbL-1.0",
      features: makeSecondaryFeatures("ov-winged"),
    };
    const emptyGob = {
      type: "FeatureCollection" as const,
      release: "2026-11-18.0",
      licence: "CC-BY-4.0",
      minConfidence: 0.7,
      features: [],
    };
    writeSourceFixture(msPath, JSON.stringify(msCollection));
    writeSourceFixture(gobPath, JSON.stringify(emptyGob));
    writeFileSync(rulesPath, "[]\n");

    const msNormalized = normalizeGeoJsonSource(msCollection, {
      origin: { ...georef.origin, altitude: 0 },
      datasetRevision: "ms-id",
      source: {
        kind: "overture",
        namespace: "overture-2026-11-18",
        revision: "2026-11-18.0",
        licence: "ODbL-1.0",
      },
    }).buildings[0]!;
    const msParentId = msNormalized.localId;
    const msPartMainId = msNormalized.parts![0]!.localId;
    const msPartWingId = msNormalized.parts![1]!.localId;

    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_UNRESOLVED_CONFLATION",
    );
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: msParentId,
            reason: "explicit suppress of overture building with parts must fail",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_SUPPRESSED_BUILDING_HAS_PARTS",
    );
    expect(() =>
      rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true }),
    ).toThrow("REBUILD_SUPPRESSED_BUILDING_HAS_PARTS");

    // Reversed tier precedence on a part rule must fail with CONFLATE_RULE_SOURCE_ROLE_INVALID.
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: msPartMainId,
            duplicateBuildingId: osmBuildingId,
            reason: "reversed overture-over-osm part rule",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "CONFLATE_RULE_SOURCE_ROLE_INVALID",
    );

    // Suppressing only a projecting secondary part keeps the valid partitioning base part on the surviving parent.
    const hostBox: Array<[number, number]> = [
      [-232, -60],
      [-222, -60],
      [-222, -50],
      [-232, -50],
    ];
    const projectingWingBox: Array<[number, number]> = [
      [-222, -60],
      [-218, -60],
      [-218, -56],
      [-222, -56],
    ];
    const makeProjectingHostFeatures = (prefix: string, confidence?: number): GeoJsonFeature[] => [
      {
        type: "Feature",
        id: `${prefix}-host-parent`,
        properties: {
          building: "yes",
          height: "10",
          ...(confidence !== undefined ? { confidence } : {}),
        },
        geometry: { type: "Polygon", coordinates: [toRingCoords(hostBox)] },
      },
      {
        type: "Feature",
        id: `${prefix}-host-part-base`,
        properties: {
          "building:part": "yes",
          "building:parent": `${prefix}-host-parent`,
          height: "10",
          ...(confidence !== undefined ? { confidence } : {}),
        },
        geometry: { type: "Polygon", coordinates: [toRingCoords(hostBox)] },
      },
      {
        type: "Feature",
        id: `${prefix}-host-part-proj`,
        properties: {
          "building:part": "yes",
          "building:parent": `${prefix}-host-parent`,
          height: "10",
          ...(confidence !== undefined ? { confidence } : {}),
        },
        geometry: { type: "Polygon", coordinates: [toRingCoords(projectingWingBox)] },
      },
    ];
    const msProjCollection = {
      type: "FeatureCollection" as const,
      release: "2026-11-18.0",
      licence: "ODbL-1.0",
      features: makeProjectingHostFeatures("ov-proj"),
    };
    const msProjNorm = normalizeGeoJsonSource(msProjCollection, {
      origin: { ...georef.origin, altitude: 0 },
      datasetRevision: "ms-proj-id",
      source: {
        kind: "overture",
        namespace: "overture-2026-11-18",
        revision: "2026-11-18.0",
        licence: "ODbL-1.0",
      },
    }).buildings[0]!;
    const msHostParentId = msProjNorm.localId;
    const msHostBasePartId = msProjNorm.parts![0]!.localId;
    const msHostProjPartId = msProjNorm.parts![1]!.localId;
    writeSourceFixture(msPath, JSON.stringify(msProjCollection));
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: msHostProjPartId,
            reason: "suppress overlapping projecting overture part while preserving base part",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const msPartial = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("conflation" in msPartial ? msPartial.conflation.unresolvedCount : -1).toBe(0);
    syncEnrichmentBasePin(tmp, msPartial.packageSha256);
    const msPartialPkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(msPartialPkg.ok).toBe(true);
    if (msPartialPkg.ok) {
      const keptMsParent = msPartialPkg.world.buildings.find((b) => b.localId === msHostParentId);
      expect(keptMsParent?.parts?.map((p) => p.localId)).toEqual([msHostBasePartId]);
    }

    // Disposing all Overture parts first allows suppressing the Overture parent cleanly.
    writeSourceFixture(msPath, JSON.stringify(msCollection));
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: msPartMainId,
            reason: "suppress overlapping overture main part",
          },
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: msPartWingId,
            allowNonOverlapping: true,
            reason: "retire attached overture wing part with duplicate parent",
          },
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: msParentId,
            reason: "suppress empty overture parent after disposing all parts",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const msDisposed = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("conflation" in msDisposed ? msDisposed.conflation.unresolvedCount : -1).toBe(0);
    syncEnrichmentBasePin(tmp, msDisposed.packageSha256);
    const msDisposedPkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(msDisposedPkg.ok).toBe(true);
    if (msDisposedPkg.ok) {
      expect(msDisposedPkg.world.buildings.some((b) => b.localId === msParentId)).toBe(false);
    }

    // Case 2: Open Buildings parent carrying 100 m^2 main + 8 m^2 wing must hit the exact same gate and allow part-level resolution.
    const gobCollection = {
      type: "FeatureCollection" as const,
      release: "2026-11-18.0",
      licence: "CC-BY-4.0",
      minConfidence: 0.7,
      features: makeSecondaryFeatures("gob-winged", 0.95),
    };
    writeSourceFixture(
      msPath,
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeSourceFixture(gobPath, JSON.stringify(gobCollection));
    writeFileSync(rulesPath, "[]\n");
    const gobNormalized = normalizeGeoJsonSource(gobCollection, {
      origin: { ...georef.origin, altitude: 0 },
      datasetRevision: "gob-id",
      source: {
        kind: "open_buildings",
        namespace: "overture-2026-11-18-open-buildings",
        revision: "2026-11-18.0",
        licence: "CC-BY-4.0",
      },
    }).buildings[0]!;
    const gobParentId = gobNormalized.localId;
    const gobPartMainId = gobNormalized.parts![0]!.localId;
    const gobPartWingId = gobNormalized.parts![1]!.localId;

    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_UNRESOLVED_CONFLATION",
    );
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: gobParentId,
            reason: "explicit suppress of open_buildings building with parts must fail",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_SUPPRESSED_BUILDING_HAS_PARTS",
    );

    const gobProjCollection = {
      type: "FeatureCollection" as const,
      release: "2026-11-18.0",
      licence: "CC-BY-4.0",
      minConfidence: 0.7,
      features: makeProjectingHostFeatures("gob-proj", 0.95),
    };
    const gobProjNorm = normalizeGeoJsonSource(gobProjCollection, {
      origin: { ...georef.origin, altitude: 0 },
      datasetRevision: "gob-proj-id",
      source: {
        kind: "open_buildings",
        namespace: "overture-2026-11-18-open-buildings",
        revision: "2026-11-18.0",
        licence: "CC-BY-4.0",
      },
    }).buildings[0]!;
    const gobHostParentId = gobProjNorm.localId;
    const gobHostBasePartId = gobProjNorm.parts![0]!.localId;
    const gobHostProjPartId = gobProjNorm.parts![1]!.localId;
    writeSourceFixture(gobPath, JSON.stringify(gobProjCollection));
    const msBeforeWaiverConflict = readFileSync(msPath);
    writeSourceFixture(msPath, JSON.stringify(msProjCollection));
    const strictWingRule: ConflationRule = {
      primaryBuildingId: msHostParentId,
      duplicateBuildingId: gobHostProjPartId,
      reason: "The duplicate wing overlaps the primary projecting part",
    };
    const waivedWingRule = { ...strictWingRule, allowNonOverlapping: true };
    const suppressPrimaryWing: ConflationRule = {
      primaryBuildingId: osmBuildingId,
      duplicateBuildingId: msHostProjPartId,
      reason: "Remove the sole overlapping part of the primary host",
    };
    const wingPair = [msHostParentId, gobHostProjPartId].sort().join("::");
    for (const decisions of [
      [strictWingRule, waivedWingRule],
      [waivedWingRule, strictWingRule],
    ]) {
      writeFileSync(rulesPath, JSON.stringify([...decisions, suppressPrimaryWing]));
      expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
        `REBUILD_CONFLICTING_OSM_REVIEW_RULE:${wingPair}`,
      );
    }
    writeFileSync(msPath, msBeforeWaiverConflict);

    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: gobHostProjPartId,
            reason:
              "suppress overlapping projecting open_buildings part while preserving base part",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const gobPartial = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("conflation" in gobPartial ? gobPartial.conflation.unresolvedCount : -1).toBe(0);
    syncEnrichmentBasePin(tmp, gobPartial.packageSha256);
    const gobPartialPkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(gobPartialPkg.ok).toBe(true);
    if (gobPartialPkg.ok) {
      const keptGobParent = gobPartialPkg.world.buildings.find(
        (b) => b.localId === gobHostParentId,
      );
      expect(keptGobParent?.parts?.map((p) => p.localId)).toEqual([gobHostBasePartId]);
    }

    writeSourceFixture(gobPath, JSON.stringify(gobCollection));
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: gobPartMainId,
            reason: "suppress overlapping open_buildings main part",
          },
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: gobPartWingId,
            allowNonOverlapping: true,
            reason: "retire attached open_buildings wing part",
          },
          {
            primaryBuildingId: osmBuildingId,
            duplicateBuildingId: gobParentId,
            reason: "suppress empty open_buildings parent after disposing all parts",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const gobDisposed = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("conflation" in gobDisposed ? gobDisposed.conflation.unresolvedCount : -1).toBe(0);
    const gobDisposedPkg = parseWorldPackage(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.json"), "utf8"),
    );
    expect(gobDisposedPkg.ok).toBe(true);
    if (gobDisposedPkg.ok) {
      expect(gobDisposedPkg.world.buildings.some((b) => b.localId === gobParentId)).toBe(false);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rebuildHome300m skips journaling during the post-update-manifest window before enrichment pin sync", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-post-repin-window-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });

    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const journalPath = path.join(tmp, "pipeline/data/home-300m/.rebuild-write-journal.json");
    const msPath = path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json");
    const msBeforeThird = readSourceFixture(msPath);
    const msDoc = JSON.parse(msBeforeThird) as { release: string };
    msDoc.release = "2026-11-18.1";
    writeSourceFixture(msPath, JSON.stringify(msDoc));

    // Step 1: --update-manifest transitions packageSha256 while enrichment basePackageSha256 still holds the old hash.
    const firstRepin = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect(existsSync(journalPath)).toBe(false);

    // Step 2: Normal rebuild during that window skips byte-identical writes and creates no journal.
    const normalNoDiff = rebuildHome300m({ rootDir: tmp });
    expect(normalNoDiff.packageSha256).toBe(firstRepin.packageSha256);
    expect(existsSync(journalPath)).toBe(false);

    // Step 3: Reformatted package (different bytes, same packageSha256) swaps atomically without journaling.
    writeFileSync(
      pkgPath,
      `${JSON.stringify(JSON.parse(readFileSync(pkgPath, "utf8")), null, 2)}\n`,
    );
    const normalReformatted = rebuildHome300m({ rootDir: tmp });
    expect(normalReformatted.packageSha256).toBe(firstRepin.packageSha256);
    expect(readFileSync(pkgPath, "utf8")).not.toContain("\n  ");
    expect(existsSync(journalPath)).toBe(false);

    // Step 4: Repair mode during the desync window restores the package atomically without leaving a journal.
    writeFileSync(pkgPath, "{damaged");
    const repaired = rebuildHome300m({ rootDir: tmp, repairCanonicalPackage: true });
    expect("repairedPackage" in repaired ? repaired.repairedPackage : undefined).toBe(true);
    expect(repaired.packageSha256).toBe(firstRepin.packageSha256);
    expect(existsSync(journalPath)).toBe(false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildWorldPackage rejects explicit suppress rules targeting a secondary building with attached parts", () => {
  const origin = { longitude: 0, latitude: 0, altitude: 0 };
  const primaryFeatureCollection = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: "osm-main",
        properties: { building: "yes", height: "10" },
        geometry: {
          type: "Polygon" as const,
          coordinates: [
            [
              [0, 0],
              [0.0001, 0],
              [0.0001, 0.0001],
              [0, 0.0001],
              [0, 0],
            ],
          ],
        },
      },
    ],
  };
  const secondaryCollection = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        id: "ov-parent",
        properties: { building: "yes", height: "10" },
        geometry: {
          type: "Polygon" as const,
          coordinates: [
            [
              [0, 0],
              [0.0001, 0],
              [0.0001, 0.0001],
              [0, 0.0001],
              [0, 0],
            ],
          ],
        },
      },
      {
        type: "Feature" as const,
        id: "ov-wing",
        properties: { "building:part": "yes", "building:parent": "ov-parent", height: "8" },
        geometry: {
          type: "Polygon" as const,
          coordinates: [
            [
              [0.0001, 0.00002],
              [0.00018, 0.00002],
              [0.00018, 0.00008],
              [0.0001, 0.00008],
              [0.0001, 0.00002],
            ],
          ],
        },
      },
    ],
  };

  const secondaryWorld = normalizeGeoJsonSource(secondaryCollection, {
    origin,
    datasetRevision: "ov-winged-build",
    source: { kind: "overture", namespace: "ov-winged", revision: "1", licence: "ODbL-1.0" },
  });
  const primaryWorld = normalizeGeoJsonSource(primaryFeatureCollection, {
    origin,
    datasetRevision: "osm-build",
    source: { kind: "osm", namespace: "osm-base", revision: "1", licence: "ODbL-1.0" },
  });

  expect(() =>
    buildWorldPackage(
      primaryFeatureCollection,
      {
        schemaVersion: "1.0",
        datasetRevision: "osm-build",
        origin,
        input: { kind: "file", path: "osm-base.geojson", format: "geojson" },
        source: { kind: "osm", namespace: "osm-base", revision: "1", licence: "ODbL-1.0" },
        output: { packagePath: "out/package.json", reportPath: "out/report.json" },
      },
      {
        secondarySources: [
          {
            source: secondaryCollection,
            config: {
              schemaVersion: "1.0",
              datasetRevision: "ov-winged-build",
              origin,
              input: { kind: "file", path: "ov-winged.geojson", format: "geojson" },
              output: { packagePath: "out/package.json", reportPath: "out/report.json" },
              source: {
                kind: "overture",
                namespace: "ov-winged",
                revision: "1",
                licence: "ODbL-1.0",
              },
            },
          },
        ],
        conflationRules: [
          {
            primaryBuildingId: primaryWorld.buildings[0]!.localId,
            duplicateBuildingId: secondaryWorld.buildings[0]!.localId,
            action: "suppress",
            reason: "must fail before deleting secondary projecting wing",
          },
        ],
      },
    ),
  ).toThrow(`CONFLATE_SUPPRESSED_BUILDING_HAS_PARTS:${secondaryWorld.buildings[0]!.localId}:`);
});

test("allows a validated top-level building suppression to clear an OSM part-review pair", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-part-review-bldg-suppress-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { longitude: number; latitude: number } };
    const osmPath = path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json");
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");
    const outputPkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const emptyFc = (revision: string, licence: string) =>
      JSON.stringify({ type: "FeatureCollection", release: revision, licence, features: [] });
    writeSourceFixture(
      path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json"),
      emptyFc("2026-11-18.0", "ODbL-1.0"),
    );
    writeSourceFixture(
      path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [],
      }),
    );

    const earthR = 6378137;
    const latRad = (georef.origin.latitude * Math.PI) / 180;
    const toLonLat = (eastM: number, southM: number) => ({
      lon: georef.origin.longitude + (eastM / (earthR * Math.cos(latRad))) * (180 / Math.PI),
      lat: georef.origin.latitude + (-southM / earthR) * (180 / Math.PI),
    });
    const rectNodes = (startId: number, x0: number, z0: number, x1: number, z1: number) => {
      const nodes = [toLonLat(x0, z0), toLonLat(x1, z0), toLonLat(x1, z1), toLonLat(x0, z1)].map(
        (c, idx) => ({ type: "node" as const, id: startId + idx, lon: c.lon, lat: c.lat }),
      );
      return { nodes, nodeIds: [...nodes.map((n) => n.id), nodes[0]!.id] };
    };

    const parentBox = rectNodes(996100, -225, -75, -205, -55);
    const dupBox = rectNodes(996200, -225, -75, -205, -55);
    const holeBox = rectNodes(996300, -220, -70, -210, -60);
    const distantBox = rectNodes(996400, -170, -80, -155, -65);

    writeSourceFixture(
      osmPath,
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [
          ...parentBox.nodes,
          ...dupBox.nodes,
          ...holeBox.nodes,
          ...distantBox.nodes,
          {
            type: "way",
            id: 996800,
            nodes: parentBox.nodeIds,
            tags: { building: "yes", height: "14" },
          },
          {
            type: "way",
            id: 996801,
            nodes: dupBox.nodeIds,
            tags: { building: "yes", height: "14" },
          },
          {
            type: "way",
            id: 996802,
            nodes: holeBox.nodeIds,
            tags: { "building:part": "yes", "building:parent": "way/996800", height: "8" },
          },
          {
            type: "way",
            id: 996803,
            nodes: distantBox.nodeIds,
            tags: { building: "yes", height: "10" },
          },
          {
            type: "relation",
            id: 996900,
            tags: {
              type: "multipolygon",
              "building:part": "yes",
              "building:parent": "way/996800",
              height: "20",
            },
            members: [
              { type: "way", ref: 996801, role: "outer" },
              { type: "way", ref: 996802, role: "inner" },
            ],
          },
        ],
      }),
    );

    const normalizedOsm = normalizeGeoJsonSource(
      osmOverpassToGeoJson(JSON.parse(readSourceFixture(osmPath))),
      {
        origin: { ...georef.origin, altitude: 0 },
        datasetRevision: "osm-part-review-bldg",
        source: { kind: "osm", namespace: "osm-300m-primary", revision: "1", licence: "ODbL-1.0" },
      },
    );
    const parentId = normalizedOsm.buildings.find((b) => b.localId.includes("way-996800"))!.localId;
    const dupId = normalizedOsm.buildings.find((b) => b.localId.includes("way-996801"))!.localId;
    const distantId = normalizedOsm.buildings.find((b) =>
      b.localId.includes("way-996803"),
    )!.localId;
    const partId = normalizedOsm.buildings
      .find((b) => b.localId === parentId)!
      .parts!.find((p) => p.localId.includes("relation-996900"))!.localId;

    // 1. Empty rules must fail closed with REBUILD_UNRESOLVED_OSM_REVIEW naming the part review pair.
    writeFileSync(rulesPath, "[]\n");
    for (const runUnresolved of [
      () => rebuildHome300m({ rootDir: tmp, updateManifest: true }),
      () => rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true }),
    ]) {
      let msg = "";
      try {
        runUnresolved();
      } catch (err) {
        msg = err instanceof Error ? err.message : String(err);
      }
      expect(msg).toContain("REBUILD_UNRESOLVED_OSM_REVIEW:");
      expect(msg).toContain(partId);
      expect(msg).toContain(dupId);
    }

    // 2. Non-overlapping stale building rule must never waive the part review pair.
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: distantId,
            duplicateBuildingId: dupId,
            action: "suppress",
            reason: "stale non-overlapping suppress must not clear part review",
          },
        ],
        null,
        2,
      )}\n`,
    );
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "CONFLATE_STALE_SUPPRESS_RULE",
    );
    expect(() =>
      rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true }),
    ).toThrow("REBUILD_UNRESOLVED_OSM_REVIEW");

    // 3. Valid top-level building suppression removes the standalone outer building and clears the part-review gate.
    writeFileSync(
      rulesPath,
      `${JSON.stringify(
        [
          {
            primaryBuildingId: parentId,
            duplicateBuildingId: dupId,
            action: "suppress",
            reason: "suppress duplicate outer building already represented under parent part",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const cand = rebuildHome300m({
      rootDir: tmp,
      writeCandidates: true,
      allowUnpinnedInputs: true,
    });
    expect("mode" in cand ? cand.mode : undefined).toBe("write-candidates");
    const rebuilt = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("packageSha256" in rebuilt).toBe(true);
    const parsedPkg = parseWorldPackage(readFileSync(outputPkgPath, "utf8"));
    expect(parsedPkg.ok).toBe(true);
    if (parsedPkg.ok) {
      expect(parsedPkg.world.buildings.some((b) => b.localId === dupId)).toBe(false);
      const keptParent = parsedPkg.world.buildings.find((b) => b.localId === parentId);
      expect(keptParent?.parts?.some((p) => p.localId === partId)).toBe(true);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("detects a narrow obstruction swept between 0.8 m vehicle stations on a turn", () => {
  const prov: Provenance = { source: "synthetic", quality: "synthetic" };
  const roads: WorldData["roads"] = [
    {
      localId: "r-in",
      roadClass: "primary",
      carriagewayWidth: 7,
      elevationLayer: 0,
      polylineENU: [
        [-30, 0],
        [0, 0],
      ],
      connectorIds: ["r-out"],
      direction: "both",
      provenance: prov,
    },
    {
      localId: "r-out",
      roadClass: "primary",
      carriagewayWidth: 7,
      elevationLayer: 0,
      polylineENU: [
        [0, 0],
        [0, 30],
      ],
      connectorIds: ["r-in"],
      direction: "both",
      provenance: prov,
    },
  ];
  const pillarFootprint: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [-0.393, 3.788],
        [-0.373, 3.788],
        [-0.373, 3.808],
        [-0.393, 3.808],
        [-0.393, 3.788],
      ],
    ],
  };
  const pillar: Building = {
    localId: "corner-pillar",
    footprintKind: "footprint",
    roofType: "flat",
    provenance: prov,
    geometry: pillarFootprint,
    baseElevation: 0,
    wallHeight: 4,
  };

  const roadWorld: WorldData = {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "sweep-turn-test",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: ["ODbL-1.0"],
      sources: [],
      coverage: { quality: "inferred", sourceCount: 1 },
    },
    roads,
    buildings: [pillar],
    lots: [],
  };
  expect(validateWorld(roadWorld).valid).toBe(true);
  const graph = buildLifeGraph(roadWorld);
  const routing = buildRoutingNetwork(graph, () => true, 200, roadWorld);
  const pose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const vehicleKinds: readonly LifeKind[] = ["motorbike", "car", "bus", "tricycle", "bicycle"];
  let discreteHit = false;
  for (const kind of vehicleKinds) {
    const dims = LIFE_DIMENSIONS[kind];
    const kr = routing.forKind(kind);
    for (let d = 0; d < routing.dCount; d++) {
      if (!kr.suitableDir[d]) continue;
      const lane = kr.lanes[d]!;
      for (let s = 0; ; s += 0.8) {
        const ds = Math.min(s, lane.length);
        samplePieceChain(lane.pieces, ds, pose);
        if (
          orientedBoxOverlapsPolygon(
            pose.x,
            pose.z,
            pose.angle,
            dims.halfLength,
            dims.halfWidth,
            pillarFootprint.coordinates,
          )
        ) {
          discreteHit = true;
        }
        if (ds >= lane.length) break;
      }
      for (const link of kr.transitions[d] ?? []) {
        const conn = routing.connectors[link.connectorId]!;
        for (let s = 0; ; s += 0.8) {
          const ds = Math.min(s, conn.length);
          samplePieceChain(conn.pieces, ds, pose);
          if (
            orientedBoxOverlapsPolygon(
              pose.x,
              pose.z,
              pose.angle,
              dims.halfLength,
              dims.halfWidth,
              pillarFootprint.coordinates,
            )
          ) {
            discreteHit = true;
          }
          if (ds >= conn.length) break;
        }
      }
    }
  }
  expect(discreteHit).toBe(false);

  const sweptGrid = buildVehicleLaneSamples(roads);
  expect(checkVehicleLaneIntrusion(pillar, sweptGrid)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("detects a narrow obstruction on a rotating corner arc across grid boundaries outside endpoint-box hulls", () => {
  const prov: Provenance = { source: "synthetic", quality: "synthetic" };
  const roads: WorldData["roads"] = [
    {
      localId: "r-in",
      roadClass: "primary",
      carriagewayWidth: 7,
      elevationLayer: 0,
      polylineENU: [
        [-10, 0],
        [24, 0],
      ],
      connectorIds: ["r-out"],
      direction: "both",
      provenance: prov,
    },
    {
      localId: "r-out",
      roadClass: "primary",
      carriagewayWidth: 7,
      elevationLayer: 0,
      polylineENU: [
        [24, 0],
        [24, 30],
      ],
      connectorIds: ["r-in"],
      direction: "both",
      provenance: prov,
    },
  ];
  const cornerArcPillar: Building = {
    localId: "corner-arc-pillar",
    footprintKind: "footprint",
    roofType: "flat",
    provenance: prov,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [24.2484, 5.1009],
          [24.2584, 5.1009],
          [24.2584, 5.1109],
          [24.2484, 5.1109],
          [24.2484, 5.1009],
        ],
      ],
    },
    baseElevation: 0,
    wallHeight: 4,
  };

  const roadWorld: WorldData = {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: "sweep-arc-test",
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: false,
      chunks: [],
      assetHashes: {},
      licences: ["ODbL-1.0"],
      sources: [],
      coverage: { quality: "inferred", sourceCount: 1 },
    },
    roads,
    buildings: [cornerArcPillar],
    lots: [],
  };
  expect(validateWorld(roadWorld).valid).toBe(true);
  const graph = buildLifeGraph(roadWorld);
  const routing = buildRoutingNetwork(graph, () => true, 200, roadWorld);
  const pose = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const wrapDelta = (a: number, b: number) => {
    let d = (b - a + Math.PI) % (Math.PI * 2);
    if (d < 0) d += Math.PI * 2;
    return d - Math.PI;
  };
  const boxCorners = (cx: number, cz: number, ang: number, hl: number, hw: number): Position2[] => {
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const fx = c * hl;
    const fz = s * hl;
    const sx = -s * hw;
    const sz = c * hw;
    return [
      [cx + fx + sx, cz + fz + sz],
      [cx + fx - sx, cz + fz - sz],
      [cx - fx - sx, cz - fz - sz],
      [cx - fx + sx, cz - fz + sz],
    ];
  };
  const hull2d = (pts: readonly Position2[]): Position2[] => {
    const sorted = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const unique: Position2[] = [];
    for (const pt of sorted) {
      const prev = unique.at(-1);
      if (!prev || (pt[0] - prev[0]) ** 2 + (pt[1] - prev[1]) ** 2 > 1e-18) unique.push(pt);
    }
    const cross = (a: Position2, b: Position2, c: Position2) =>
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const lower: Position2[] = [];
    for (const pt of unique) {
      while (lower.length >= 2 && cross(lower.at(-2)!, lower.at(-1)!, pt) <= 1e-9) lower.pop();
      lower.push(pt);
    }
    const upper: Position2[] = [];
    for (let i = unique.length - 1; i >= 0; i -= 1) {
      const pt = unique[i]!;
      while (upper.length >= 2 && cross(upper.at(-2)!, upper.at(-1)!, pt) <= 1e-9) upper.pop();
      upper.push(pt);
    }
    lower.pop();
    upper.pop();
    return [...lower, ...upper];
  };

  let endpointHullHit = false;
  const checkSpanHull = (
    pieces: ReturnType<typeof routing.forKind>["lanes"][number]["pieces"],
    s0: number,
    s1: number,
    hl: number,
    hw: number,
  ) => {
    samplePieceChain(pieces, s0, pose);
    const x0 = pose.x;
    const z0 = pose.z;
    const a0 = pose.angle;
    samplePieceChain(pieces, s1, pose);
    const x1 = pose.x;
    const z1 = pose.z;
    const a1 = pose.angle;
    if (s1 - s0 > 0.05 && Math.abs(wrapDelta(a0, a1)) > 0.08) {
      const mid = (s0 + s1) * 0.5;
      checkSpanHull(pieces, s0, mid, hl, hw);
      checkSpanHull(pieces, mid, s1, hl, hw);
      return;
    }
    const hull = hull2d([...boxCorners(x0, z0, a0, hl, hw), ...boxCorners(x1, z1, a1, hl, hw)]);
    if (hull.length >= 3) {
      const poly: PolygonGeometry = { type: "Polygon", coordinates: [[...hull, hull[0]!]] };
      if (surfaceIntersects(poly, cornerArcPillar.geometry)) endpointHullHit = true;
    }
  };
  const checkChainHulls = (
    pieces: ReturnType<typeof routing.forKind>["lanes"][number]["pieces"],
    len: number,
    hl: number,
    hw: number,
  ) => {
    const anchors = [
      0,
      len,
      ...pieces.map((p) => p.sEnd).filter((s) => s > 1e-6 && s < len - 1e-6),
    ].sort((a, b) => a - b);
    for (let i = 0; i < anchors.length - 1; i += 1) {
      const segA = anchors[i]!;
      const segB = anchors[i + 1]!;
      const steps = Math.max(1, Math.ceil((segB - segA) / 1.6));
      for (let k = 0; k < steps; k += 1) {
        checkSpanHull(
          pieces,
          segA + ((segB - segA) * k) / steps,
          segA + ((segB - segA) * (k + 1)) / steps,
          hl,
          hw,
        );
      }
    }
  };

  for (const kind of ["motorbike", "car", "bus", "tricycle", "bicycle"] as const) {
    const dims = LIFE_DIMENSIONS[kind];
    const kr = routing.forKind(kind);
    for (let d = 0; d < routing.dCount; d++) {
      if (!kr.suitableDir[d]) continue;
      checkChainHulls(kr.lanes[d]!.pieces, kr.lanes[d]!.length, dims.halfLength, dims.halfWidth);
      for (const link of kr.transitions[d] ?? []) {
        const conn = routing.connectors[link.connectorId]!;
        checkChainHulls(conn.pieces, conn.length, dims.halfLength, dims.halfWidth);
      }
    }
  }
  expect(endpointHullHit).toBe(false);

  const sweptGrid = buildVehicleLaneSamples(roads);
  expect(checkVehicleLaneIntrusion(cornerArcPillar, sweptGrid)).toEqual({
    hitsNonAlley: true,
    hitsAny: true,
  });
});

test("rebuildHome300m validates malformed conflation rule entries before classifying them", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-malformed-rules-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const rulesPath = path.join(tmp, "pipeline/data/home-300m/conflation-rules.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      inputs: { conflationRulesSha256: string };
    };
    const writeRulesWithPin = (rules: unknown) => {
      const raw = `${JSON.stringify(rules, null, 2)}\n`;
      writeFileSync(rulesPath, raw);
      manifest.inputs.conflationRulesSha256 = createHash("sha256").update(raw).digest("hex");
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    };

    for (const invalidPayload of [[{}], [null], [[]], [{ primaryBuildingId: "a", reason: "ok" }]]) {
      writeRulesWithPin(invalidPayload);
      expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("CONFLATE_REASON_REQUIRED");
    }

    writeRulesWithPin([
      { primaryBuildingId: "a", duplicateBuildingId: "b", reason: "ok", action: "drop" },
    ]);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("CONFLATE_RULE_ACTION_INVALID");
    expect(() =>
      rebuildHome300m({ rootDir: tmp, writeCandidates: true, allowUnpinnedInputs: true }),
    ).toThrow("CONFLATE_RULE_ACTION_INVALID");

    writeRulesWithPin([
      {
        primaryBuildingId: "a",
        duplicateBuildingId: "b",
        reason: "ok",
        allowNonOverlapping: "yes",
      },
    ]);
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("CONFLATE_RULE_FLAG_INVALID");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rebuildHome300m validates OSM snapshot source and licence before repinning", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-osm-attribution-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const osmPath = path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json");
    const manifestPath = path.join(tmp, "pipeline/data/home-300m/manifest.json");
    const pkgPath = path.join(tmp, "src/world/data/homeNeighborhood.json");
    const baselineManifest = readFileSync(manifestPath, "utf8");
    const baselinePkg = readFileSync(pkgPath, "utf8");
    const originalOsm = JSON.parse(readSourceFixture(osmPath)) as Record<string, unknown>;

    const badSource = { ...originalOsm, source: "ThirdPartyScraper v1" };
    writeSourceFixture(osmPath, JSON.stringify(badSource));
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_INPUT_SOURCE_MISMATCH:osm",
    );

    const missingLicence = { ...originalOsm };
    delete missingLicence["licence"];
    writeSourceFixture(osmPath, JSON.stringify(missingLicence));
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_INPUT_LICENCE_MISMATCH:osm",
    );

    const wrongLicence = { ...originalOsm, licence: "CC-BY-4.0" };
    writeSourceFixture(osmPath, JSON.stringify(wrongLicence));
    expect(() => rebuildHome300m({ rootDir: tmp, updateManifest: true })).toThrow(
      "REBUILD_INPUT_LICENCE_MISMATCH:osm",
    );
    expect(() => rebuildHome300m({ rootDir: tmp })).toThrow("REBUILD_INPUT_LICENCE_MISMATCH:osm");

    expect(readFileSync(manifestPath, "utf8")).toBe(baselineManifest);
    expect(readFileSync(pkgPath, "utf8")).toBe(baselinePkg);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rebuildHome300m reports raw feature counts separately from normalized building filter counts", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  const tmp = mkdtempSync(path.join(tmpdir(), "home300m-feature-vs-building-counts-"));
  try {
    copyRebuildInputs(
      path.join(repoRoot, "pipeline/data/home-300m"),
      path.join(tmp, "pipeline/data/home-300m"),
    );
    cpSync(path.join(repoRoot, "src/world/data"), path.join(tmp, "src/world/data"), {
      recursive: true,
    });
    const georef = JSON.parse(
      readFileSync(path.join(tmp, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    ) as { origin: { latitude: number; longitude: number } };
    const toRing = (coords: Array<[number, number]>) => {
      const pts = coords.map(([east, z]) => {
        const ll = enuToGeodetic({ east, north: -z, up: 0 }, georef.origin);
        return [ll.longitude, ll.latitude];
      });
      pts.push([...pts[0]!]);
      return pts;
    };

    writeSourceFixture(
      path.join(tmp, "pipeline/data/home-300m/osm-buildings-350m.offsets.json"),
      JSON.stringify({
        version: 0.6,
        source: "OpenStreetMap API v0.6 map.json",
        licence: "ODbL-1.0",
        fetchedAt: "2026-12-02T02:38:01Z",
        attribution: "© OpenStreetMap contributors (ODbL 1.0)",
        elements: [],
      }),
    );
    writeSourceFixture(
      path.join(tmp, "pipeline/data/home-300m/overture-ms-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "ODbL-1.0",
        features: [],
      }),
    );
    writeFileSync(path.join(tmp, "pipeline/data/home-300m/conflation-rules.json"), "[]\n");
    writeSourceFixture(
      path.join(tmp, "pipeline/data/home-300m/open-buildings-350m.offsets.json"),
      JSON.stringify({
        type: "FeatureCollection",
        release: "2026-11-18.0",
        licence: "CC-BY-4.0",
        minConfidence: 0.7,
        features: [
          {
            type: "Feature",
            id: "gob-low-conf",
            properties: { building: "yes", confidence: 0.45, height: "6" },
            geometry: {
              type: "Polygon",
              coordinates: [
                toRing([
                  [-160, -160],
                  [-150, -160],
                  [-150, -150],
                  [-160, -150],
                ]),
              ],
            },
          },
          {
            type: "Feature",
            id: "gob-parent",
            properties: { building: "yes", confidence: 0.92, height: "10" },
            geometry: {
              type: "Polygon",
              coordinates: [
                toRing([
                  [-200, -100],
                  [-190, -100],
                  [-190, -90],
                  [-200, -90],
                ]),
              ],
            },
          },
          {
            type: "Feature",
            id: "gob-part-1",
            properties: {
              "building:part": "yes",
              "building:parent": "gob-parent",
              confidence: 0.91,
              height: "10",
            },
            geometry: {
              type: "Polygon",
              coordinates: [
                toRing([
                  [-200, -100],
                  [-195, -100],
                  [-195, -90],
                  [-200, -90],
                ]),
              ],
            },
          },
          {
            type: "Feature",
            id: "gob-part-2",
            properties: {
              "building:part": "yes",
              "building:parent": "gob-parent",
              confidence: 0.9,
              height: "14",
            },
            geometry: {
              type: "Polygon",
              coordinates: [
                toRing([
                  [-195, -100],
                  [-190, -100],
                  [-190, -90],
                  [-195, -90],
                ]),
              ],
            },
          },
        ],
      }),
    );

    const summary = rebuildHome300m({ rootDir: tmp, updateManifest: true });
    expect("filters" in summary ? summary.filters.openBuildings : null).toEqual({
      features: { input: 4, belowMinConfidence: 1, normalizedInput: 3 },
      input: 1,
      kept: 1,
      clippedRecovered: 0,
      partyWallTrimmed: 0,
      dropped: {
        outside300m: 0,
        invalidGeometry: 0,
        roadIntrusion: 0,
        focalOverlap: 0,
        homeExclusion: 0,
      },
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rejects unknown rebuild options without disclosing caller input", () => {
  const marker = "synthetic-private-marker";
  const script = path.join(import.meta.dir, "rebuild-home-300m.ts");
  const result = spawnSync(process.execPath, [script, "--unknown=" + marker], { encoding: "utf8" });

  expect(result.error).toBeUndefined();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Unknown rebuild option");
  expect(result.stdout + result.stderr).not.toContain(marker);
});

test("tryRecoverRoadClippedBuilding clips surface road encroachment without raising wallHeight or violating home/focal exclusion", () => {
  const surfaceRoad: RoadSegment = {
    localId: "road-surface-clip-test",
    polylineENU: [
      [40, -20],
      [40, 40],
    ],
    connectorIds: [],
    roadClass: "residential",
    carriagewayWidth: 6,
    elevationLayer: 0,
    structure: "surface",
    direction: "both",
    provenance: { source: "osm", quality: "source_only", licence: "ODbL-1.0" },
  };
  const roadStrips = buildRoadStrips([surfaceRoad]);
  const laneSamples = buildVehicleLaneSamples([surfaceRoad]);
  const lFootprint: Building = {
    localId: "building-clip-l",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [42, 0],
          [54, 0],
          [54, 5],
          [47, 5],
          [47, 12],
          [42, 12],
          [42, 0],
        ],
      ],
    },
    footprintKind: "footprint",
    wallHeight: 6,
    roofType: "unknown",
    provenance: { source: "osm", quality: "source_only", licence: "ODbL-1.0" },
    attributes: { wallHeight: { source: "osm", quality: "unknown" } },
  };
  const recovered = tryRecoverRoadClippedBuilding(lFootprint, roadStrips, laneSamples, []);
  expect(recovered).not.toBe(null);
  expect(recovered!.provenance.quality).toBe("source_only");
  expect(recovered!.attributes?.["geometry"]?.quality).toBe("inferred");
  expect(recovered!.attributes?.["wallHeight"]?.quality).toBe("unknown");
  expect(measureRoadIntrusion(recovered!, roadStrips).totalOverlapArea).toBeLessThan(1e-4);
  expect(checkVehicleLaneIntrusion(recovered!, laneSamples).hitsAny).toBe(false);
  expect(surfaceArea(recovered!.geometry)).toBeGreaterThan(60);

  // Buildings encroaching within the 12 m #58 home exclusion or touching focal survey buildings remain rejected.
  const homeNearRoad: RoadSegment = {
    ...surfaceRoad,
    localId: "road-near-home-test",
    polylineENU: [
      [8, -20],
      [8, 20],
    ],
  };
  const homeNearBuilding: Building = {
    ...lFootprint,
    localId: "building-near-home-58",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [10, -4],
          [18, -4],
          [18, 4],
          [10, 4],
          [10, -4],
        ],
      ],
    },
  };
  expect(
    tryRecoverRoadClippedBuilding(
      homeNearBuilding,
      buildRoadStrips([homeNearRoad]),
      buildVehicleLaneSamples([homeNearRoad]),
      [],
    ),
  ).toBe(null);
});

test("applyPartyWallTrim prevents ghost-chips from suppressed intermediates and enforces cumulative area floor deterministically", () => {
  const mkBox = (
    localId: string,
    source: "osm" | "open_buildings",
    x0: number,
    z0: number,
    x1: number,
    z1: number,
  ): Building => ({
    localId,
    geometry: {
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
    },
    footprintKind: "footprint",
    wallHeight: 6,
    roofType: "unknown",
    provenance: {
      source,
      quality: "source_only",
      licence: source === "osm" ? "ODbL-1.0" : "CC-BY-4.0",
    },
    attributes: { wallHeight: { source, quality: "unknown" } },
  });

  // A (OSM) heavily overlaps B (OB, >=50% -> suppressed); B grazes C (OB, 10%). C must stay untouched (zero ghost-chip).
  const a = mkBox("b-osm-a", "osm", 50, 50, 60, 60);
  const b = mkBox("b-ob-b", "open_buildings", 52, 50, 62, 60);
  const c = mkBox("b-ob-c", "open_buildings", 61, 50, 71, 60);
  // D (OB) grazes A (10% overlap) with Stage-1 area 100 m² and immutable origArea 100 m² -> trimmed cleanly.
  const d = mkBox("b-ob-d", "open_buildings", 41, 50, 51, 60);
  // E (OB) was already reduced in Stage 1 from origArea 100 m² down to 52 m²; trimming 6 m² drops below 50% cumulative -> rejected.
  const e = mkBox("b-ob-e", "open_buildings", 50, 59, 58, 65.5);

  const rawOrigArea = new Map<string, number>([
    [a.localId, 100],
    [b.localId, 100],
    [c.localId, 100],
    [d.localId, 100],
    [e.localId, 100],
  ]);
  const emptyLanes = new Map();
  const run1 = applyPartyWallTrim(
    [[], [a], [], [b, c, d, e]],
    rawOrigArea,
    new Set([b.localId]),
    new Set(),
    [],
    emptyLanes,
    [],
  );
  const run2 = applyPartyWallTrim(
    [[], [a], [], [e, d, c, b]],
    rawOrigArea,
    new Set([b.localId]),
    new Set(),
    [],
    emptyLanes,
    [],
  );

  const byId = new Map(run1.tiers[3]!.map((item) => [item.localId, item]));
  // C is completely untouched by suppressed B.
  expect(surfaceArea(byId.get(c.localId)!.geometry)).toBeCloseTo(100, 4);
  expect(byId.get(c.localId)!.attributes?.["geometry"]).toBeUndefined();
  // D is trimmed cleanly against finalized survivor A with inferred geometry provenance and unchanged wallHeight.
  expect(surfaceArea(byId.get(d.localId)!.geometry)).toBeCloseTo(89.8, 1);
  expect(byId.get(d.localId)!.attributes?.["geometry"]?.quality).toBe("inferred");
  expect(byId.get(d.localId)!.attributes?.["wallHeight"]?.quality).toBe("unknown");
  expect(surfaceIntersectionArea(byId.get(d.localId)!.geometry, a.geometry)).toBeLessThan(1e-4);
  // E stays untrimmed because cumulative area would fall below 50% of immutable origArea (100 m²).
  expect(byId.get(e.localId)!.attributes?.["geometry"]).toBeUndefined();
  // Reversed input order yields byte-identical trimmed geometry for D.
  const d2 = run2.tiers[3]!.find((item) => item.localId === d.localId)!;
  expect(JSON.stringify(d2.geometry)).toBe(JSON.stringify(byId.get(d.localId)!.geometry));
});
