import { expect, test } from "bun:test";
import { buildWorldPackage } from "./build";
import type { PipelineConfig } from "./config";
import type { GeoJsonFeatureCollection } from "./normalize";
import { surfaceBounds } from "../../src/world/geometry";
import { parseWorldPackage } from "../../src/world/package";
import { conflateWorlds, conflationBuildingsOverlap, type ConflationAction } from "./conflate";
import type { Building, WorldData, WorldOverride } from "../../src/world/schema";

function polyBuilding(
  id: string,
  outer: [number, number][],
  holes: [number, number][][] = [],
  source: Building["provenance"]["source"] = "synthetic",
): Building {
  return {
    localId: id,
    geometry: {
      type: "Polygon",
      coordinates: [[...outer, outer[0]!], ...holes.map((h) => [...h, h[0]!])],
    },
    footprintKind: "footprint",
    wallHeight: 6,
    roofType: "unknown",
    provenance: { source, quality: source === "synthetic" ? "synthetic" : "source_only" },
    attributes: {
      wallHeight: { source, quality: source === "synthetic" ? "synthetic" : "source_only" },
    },
  };
}

function world(
  id: string,
  buildingId: string,
  source: Building["provenance"]["source"] = "synthetic",
): WorldData {
  return {
    manifest: {
      schemaVersion: "1.0",
      datasetRevision: id,
      units: "metres",
      frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
      isSynthetic: source === "synthetic",
      chunks: [],
      assetHashes: {},
      licences: [],
      coverage: { quality: source === "synthetic" ? "synthetic" : "source_only", sourceCount: 1 },
    },
    roads: [],
    lots: [],
    buildings: [
      polyBuilding(
        buildingId,
        [
          [0, 0],
          [4, 0],
          [4, 8],
          [0, 8],
        ],
        [],
        source,
      ),
    ],
  };
}

test("conflation keeps an explicit resolver decision and never deletes overlap candidates blindly", () => {
  const result = conflateWorlds(
    [world("first", "building-a"), world("second", "building-b")],
    [
      {
        primaryBuildingId: "building-a",
        duplicateBuildingId: "building-b",
        reason: "synthetic source mapping",
      },
    ],
  );

  expect(result.world.buildings.map((building) => building.localId)).toEqual(["building-a"]);
  expect(result.report.resolved).toContainEqual(
    expect.objectContaining({ reason: "synthetic source mapping" }),
  );
  expect(result.report.unresolved).toEqual([]);
});

test("conflation reports high-overlap candidates without merging them when no resolver rule exists", () => {
  const result = conflateWorlds([world("first", "building-a"), world("second", "building-b")], []);

  expect(result.world.buildings).toHaveLength(2);
  expect(result.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["building-a", "building-b"] }),
  );
});

test("conflation uses exact polygon intersection (ignoring AABB-only overlaps above 0.70 box IoU and accounting for courtyards)", () => {
  // L-shaped frame occupying [0..10]x[0..10] minus [1..10]x[1..10]; innerPocket occupies [1.2..10]x[1.2..10].
  // AABB IoU = 8.8^2 / 10^2 = 0.7744 (> 0.70 old threshold) while exact polygon overlap is 0.
  const lOuter: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 1],
    [1, 1],
    [1, 10],
    [0, 10],
  ];
  const innerPocket = polyBuilding("inner-pocket", [
    [1.2, 1.2],
    [10, 1.2],
    [10, 10],
    [1.2, 10],
  ]);
  // Courtyard outer [20..30, 0..10] with hole [20.6..29.4, 0.6..9.4] and island [20.7..29.3, 0.7..9.3].
  // AABB IoU = 8.6^2 / 10^2 = 0.7396 (> 0.70 old threshold) while exact polygon overlap is 0.
  const courtyardParent = polyBuilding(
    "courtyard-parent",
    [
      [20, 0],
      [30, 0],
      [30, 10],
      [20, 10],
    ],
    [
      [
        [20.6, 0.6],
        [29.4, 0.6],
        [29.4, 9.4],
        [20.6, 9.4],
      ],
    ],
  );
  const courtyardInfill = polyBuilding("courtyard-island", [
    [20.7, 0.7],
    [29.3, 0.7],
    [29.3, 9.3],
    [20.7, 9.3],
  ]);

  const boxIou = (a: Building, b: Building) => {
    const ba = surfaceBounds(a.geometry);
    const bb = surfaceBounds(b.geometry);
    const ix = Math.max(0, Math.min(ba.maxX, bb.maxX) - Math.max(ba.minX, bb.minX));
    const iz = Math.max(0, Math.min(ba.maxZ, bb.maxZ) - Math.max(ba.minZ, bb.minZ));
    const inter = ix * iz;
    const union =
      (ba.maxX - ba.minX) * (ba.maxZ - ba.minZ) + (bb.maxX - bb.minX) * (bb.maxZ - bb.minZ) - inter;
    return inter / union;
  };
  const lBuilding = polyBuilding("l-shape", lOuter);
  expect(boxIou(lBuilding, innerPocket)).toBeGreaterThan(0.7);
  expect(boxIou(courtyardParent, courtyardInfill)).toBeGreaterThan(0.7);

  const w0 = world("p", "tmp");
  w0.buildings = [lBuilding, courtyardParent];
  const w1 = world("s", "tmp");
  w1.buildings = [innerPocket, courtyardInfill];

  const result = conflateWorlds([w0, w1], [], { autoResolveReciprocal: true });
  expect(result.report.resolved).toEqual([]);
  expect(result.report.unresolved).toEqual([]);
  expect(result.world.buildings).toHaveLength(4);
});

test("supports multi-tier suppression, unique reciprocal auto-resolve, 1-to-many review, and forbids removed winners", () => {
  const tier0 = world("t0", "t0-only", "survey");
  const tier1 = world("t1", "t1-primary", "osm");
  tier1.buildings.push(
    polyBuilding(
      "t1-a",
      [
        [20, 0],
        [25, 0],
        [25, 5],
        [20, 5],
      ],
      [],
      "osm",
    ),
    // One big primary spanning two secondary footprints -> 1-to-many must stay unresolved
    polyBuilding(
      "t1-wide",
      [
        [40, 0],
        [50, 0],
        [50, 5],
        [40, 5],
      ],
      [],
      "osm",
    ),
  );
  const tier2 = world("t2", "t2-dup-of-t1-a", "open_buildings");
  tier2.buildings = [
    polyBuilding(
      "t2-dup-of-t1-a",
      [
        [20, 0],
        [25, 0],
        [25, 5],
        [20, 5],
      ],
      [],
      "open_buildings",
    ),
    polyBuilding(
      "t2-explicit-dup",
      [
        [0, 0],
        [4, 0],
        [4, 8],
        [0, 8],
      ],
      [],
      "open_buildings",
    ),
    polyBuilding(
      "t2-wide-left",
      [
        [40, 0],
        [45, 0],
        [45, 5],
        [40, 5],
      ],
      [],
      "open_buildings",
    ),
    polyBuilding(
      "t2-wide-right",
      [
        [45, 0],
        [50, 0],
        [50, 5],
        [45, 5],
      ],
      [],
      "open_buildings",
    ),
  ];

  // Auto-resolve should suppress unique 1:1 t2-dup-of-t1-a cleanly, keep t1->t2 rule valid, and route 1-to-many to unresolved
  const autoResult = conflateWorlds(
    [tier0, tier1, tier2],
    [
      {
        primaryBuildingId: "t1-primary",
        duplicateBuildingId: "t2-explicit-dup",
        reason: "secondary tier-1 suppresses tier-2 duplicate",
      },
    ],
    { autoResolveReciprocal: true },
  );
  expect(autoResult.world.buildings.map((b) => b.localId)).not.toContain("t2-dup-of-t1-a");
  expect(autoResult.world.buildings.map((b) => b.localId)).not.toContain("t2-explicit-dup");
  expect(autoResult.report.resolved).toContainEqual(
    expect.objectContaining({
      primaryBuildingId: "t1-a",
      duplicateBuildingId: "t2-dup-of-t1-a",
      reason: "auto-reciprocal-polygon-iou",
    }),
  );
  // t1-wide overlaps BOTH t2-wide-left and t2-wide-right (and t0-only overlaps t1-primary) -> all sent to review
  expect(autoResult.report.unresolved).toContainEqual(
    expect.objectContaining({
      buildingIds: ["t1-wide", "t2-wide-left"],
      reason: "one-to-many-overlap-review",
    }),
  );

  // Separate extracts sharing the same provider identity ("osm") never auto-delete reciprocal overlaps
  const osmExtractA = world("osm-a", "osm-a-1", "osm");
  osmExtractA.manifest.sources = [
    { namespace: "osm-a", kind: "osm", revision: "r1", licence: "ODbL-1.0" },
  ];
  const osmExtractB = world("osm-b", "osm-b-1", "osm");
  osmExtractB.manifest.sources = [
    { namespace: "osm-b", kind: "osm", revision: "r2", licence: "ODbL-1.0" },
  ];
  const sameProviderSplit = conflateWorlds([osmExtractA, osmExtractB], [], {
    autoResolveReciprocal: true,
  });
  expect(sameProviderSplit.report.resolved).toEqual([]);
  expect(sameProviderSplit.world.buildings.map((b) => b.localId)).toEqual(["osm-a-1", "osm-b-1"]);
  expect(sameProviderSplit.report.unresolved).toEqual([
    expect.objectContaining({
      buildingIds: ["osm-a-1", "osm-b-1"],
      reason: "same-source-overlap-review",
    }),
  ]);

  // Rule referencing a removed winner (t1-primary removed by t0-only rule) must throw
  expect(() =>
    conflateWorlds(
      [tier0, tier1, tier2],
      [
        {
          primaryBuildingId: "t1-primary",
          duplicateBuildingId: "t2-explicit-dup",
          reason: "tier1->2",
        },
        { primaryBuildingId: "t0-only", duplicateBuildingId: "t1-primary", reason: "tier0->1" },
      ],
    ),
  ).toThrow("CONFLATE_PRIMARY_ALREADY_REMOVED");
});

test("conflation preserves every supported secondary category and aggregates source metadata", () => {
  const primary = world("primary", "building-a");
  primary.manifest.licences = ["CC0-1.0"];
  primary.manifest.sources = [
    { namespace: "primary", kind: "synthetic", revision: "p1", licence: "CC0-1.0" },
  ];
  const secondary = world("secondary", "building-b");
  secondary.manifest.licences = ["CC-BY-4.0"];
  secondary.manifest.sources = [
    { namespace: "overture", kind: "overture", revision: "s1", licence: "CC-BY-4.0" },
  ];
  secondary.roads = [
    {
      localId: "road-secondary",
      polylineENU: [
        [0, 0],
        [10, 0],
      ],
      connectorIds: [],
      roadClass: "residential",
      carriagewayWidth: 5,
      elevationLayer: 0,
      direction: "both",
      provenance: { source: "overture", quality: "source_only", sourceNamespace: "overture" },
    },
  ];
  secondary.lots = [
    {
      localId: "lot-secondary",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [20, 20],
            [25, 20],
            [25, 25],
            [20, 25],
            [20, 20],
          ],
        ],
      },
      status: "unknown",
      confirmed: false,
      provenance: { source: "overture", quality: "source_only", sourceNamespace: "overture" },
    },
  ];
  secondary.trees = [
    {
      localId: "tree-secondary",
      position: [30, 30],
      height: 4,
      provenance: { source: "overture", quality: "source_only", sourceNamespace: "overture" },
    },
  ];
  secondary.props = [
    {
      localId: "prop-secondary",
      position: [40, 40],
      kind: "bench",
      provenance: { source: "overture", quality: "source_only", sourceNamespace: "overture" },
    },
  ];

  const result = conflateWorlds([primary, secondary], []);
  expect(result.world.roads.map((road) => road.localId)).toEqual(["road-secondary"]);
  expect(result.world.lots.map((lot) => lot.localId)).toEqual(["lot-secondary"]);
  expect(result.world.trees?.map((tree) => tree.localId)).toEqual(["tree-secondary"]);
  expect(result.world.props?.map((prop) => prop.localId)).toEqual(["prop-secondary"]);
  expect(result.world.manifest.licences).toEqual(["CC-BY-4.0", "CC0-1.0"]);
  expect(result.world.manifest.sources?.map((source) => source.namespace)).toEqual([
    "primary",
    "overture",
  ]);
  expect(result.world.manifest.coverage.sourceCount).toBe(2);
});

test("mixed source metadata preserves legacy coverage and revision contributions", () => {
  const named = world("named-dataset", "a");
  named.manifest.licences = ["CC0-1.0"];
  named.manifest.sources = [
    { namespace: "named", kind: "synthetic", revision: "r1", licence: "CC0-1.0" },
  ];
  const legacy = world("legacy-1", "b");
  legacy.buildings = [
    polyBuilding("b", [
      [8, 0],
      [12, 0],
      [12, 8],
      [8, 8],
    ]),
  ];
  const first = conflateWorlds([named, legacy], []);
  expect(first.report.unresolved).toEqual([]);
  expect(first.world.buildings.map((building) => building.localId)).toEqual(["a", "b"]);
  expect(first.world.manifest.coverage.sourceCount).toBe(2);
  expect(first.world.manifest.sources).toEqual(named.manifest.sources);
  expect(first.world.manifest.datasetRevision).toBe("legacy-1+named@r1");
  expect(conflateWorlds([first.world], []).world.manifest.coverage.sourceCount).toBe(2);

  legacy.manifest.datasetRevision = "legacy-2";
  const second = conflateWorlds([named, legacy], []);
  expect(second.world.manifest.datasetRevision).toBe("legacy-2+named@r1");
  expect(second.world.manifest.coverage.sourceCount).toBe(2);

  const partial = structuredClone(first.world);
  const additional = world("t".repeat(510), "c");
  const nested = conflateWorlds([partial, additional], []).world.manifest;
  partial.manifest.sources = [{ ...partial.manifest.sources![0]!, revision: "r2" }];
  const revised = conflateWorlds([partial, additional], []).world.manifest;
  expect(revised.datasetRevision).not.toBe(nested.datasetRevision);
  expect(conflateWorlds([second.world, additional], []).world.manifest.datasetRevision).not.toBe(
    nested.datasetRevision,
  );
  expect(nested.coverage.sourceCount).toBe(3);
  expect(revised.coverage.sourceCount).toBe(3);
  expect(revised.sources).toEqual(partial.manifest.sources);
  expect(nested.datasetRevision.length <= 512).toBe(true);
  expect(revised.datasetRevision.length <= 512).toBe(true);

  const prefix = "z".repeat(510);
  legacy.manifest.datasetRevision = prefix + "1";
  const longFirst = conflateWorlds([named, legacy], []).world.manifest.datasetRevision;
  legacy.manifest.datasetRevision = prefix + "2";
  const longSecond = conflateWorlds([named, legacy], []).world.manifest.datasetRevision;
  expect(longSecond).not.toBe(longFirst);
  expect(longSecond.length <= 512).toBe(true);
});

function mixedRevision(revision: string, legacyRevision: string, namespace = "a") {
  const named = world("named", "named");
  named.manifest.licences = ["CC0-1.0"];
  named.manifest.sources = [{ namespace, kind: "synthetic", revision, licence: "CC0-1.0" }];
  const legacy = world(legacyRevision, "legacy");
  const run = () => conflateWorlds([named, legacy], []).world.manifest;
  const combined = run();
  expect(combined.coverage.sourceCount).toBe(2);
  expect(combined.datasetRevision.length <= 512).toBe(true);
  expect(run().datasetRevision).toBe(combined.datasetRevision);
  expect(conflateWorlds([legacy, named], []).world.manifest.datasetRevision).toBe(
    combined.datasetRevision,
  );
  return combined.datasetRevision;
}

test("distinguishes embedded plus signs from mixed revision boundaries", () => {
  expect(mixedRevision("1+beta", "z2")).not.toBe(mixedRevision("1", "beta+z2"));
});

test("distinguishes named revisions from legacy revisions with the same readable spelling", () => {
  expect(mixedRevision("r1", "a@r2")).not.toBe(mixedRevision("r2", "a@r1"));
  expect(mixedRevision("r1", "legacy")).toBe("a@r1+legacy");
});

test("preserves namespace and revision boundaries inside ambiguous contributions", () => {
  expect(mixedRevision("b@r1", "legacy")).not.toBe(mixedRevision("r1", "legacy", "a@b"));
});

for (const metadata of ["complete", "legacy"]) {
  test(`oversized ${metadata} revisions preserve the final source contribution`, () => {
    const inputs = ["a", "b", "c", "d", "e"].map((letter) => {
      const namespace = letter.repeat(120);
      const input = world(namespace, `building-${letter}`);
      if (metadata === "complete") {
        input.manifest.licences = ["CC0-1.0"];
        input.manifest.sources = [
          { namespace, kind: "synthetic", revision: "r1", licence: "CC0-1.0" },
        ];
      }
      return input;
    });
    const revision = () => conflateWorlds(inputs, []).world.manifest.datasetRevision;
    const first = revision();
    const last = inputs.at(-1)!.manifest;
    if (last.sources) last.sources = [{ ...last.sources[0]!, revision: "r2" }];
    else last.datasetRevision += "-r2";
    const second = revision();
    expect(second).not.toBe(first);
    expect(first.length <= 512).toBe(true);
    expect(second.length <= 512).toBe(true);
  });
}

test("detects same-source overlaps for review, honors keep-both/suppress actions, and rejects reversed-ID chains", () => {
  const single = world("osm", "same-a");
  single.buildings.push(
    polyBuilding("same-b", [
      [0.2, 0.2],
      [4, 0.2],
      [4, 8],
      [0.2, 8],
    ]),
  );

  // Even near-1.0 same-source overlaps are never auto-deleted without a rule
  const flagged = conflateWorlds([single], [], { autoResolveReciprocal: true });
  expect(flagged.world.buildings).toHaveLength(2);
  expect(flagged.report.unresolved).toEqual([
    expect.objectContaining({
      buildingIds: ["same-a", "same-b"],
      reason: "same-source-overlap-review",
    }),
  ]);

  expect(() =>
    conflateWorlds(
      [single],
      [
        {
          primaryBuildingId: "same-a",
          duplicateBuildingId: "same-b",
          action: "keep-both",
          reason: "overlapping keep-both rejected by default",
        },
      ],
      { autoResolveReciprocal: true },
    ),
  ).toThrow("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");

  expect(() =>
    conflateWorlds(
      [single],
      [
        {
          primaryBuildingId: "same-a",
          duplicateBuildingId: "same-b",
          action: "keep-both",
          reason: "overlapping keep-both rejected by canKeepBoth",
        },
      ],
      { autoResolveReciprocal: true, canKeepBoth: () => false },
    ),
  ).toThrow("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");

  const kept = conflateWorlds(
    [single],
    [
      {
        primaryBuildingId: "same-a",
        duplicateBuildingId: "same-b",
        action: "keep-both",
        reason: "intentional adjacent footprint pair",
      },
    ],
    { autoResolveReciprocal: true, canKeepBoth: () => true },
  );
  expect(kept.world.buildings).toHaveLength(2);
  expect(kept.report.unresolved).toEqual([]);

  const suppressed = conflateWorlds(
    [single],
    [
      {
        primaryBuildingId: "same-a",
        duplicateBuildingId: "same-b",
        action: "suppress",
        reason: "reviewed duplicate in same source",
      },
    ],
  );
  expect(suppressed.world.buildings.map((b) => b.localId)).toEqual(["same-a"]);
  expect(suppressed.report.unresolved).toEqual([]);

  const chainWorld = world("osm", "z-primary");
  chainWorld.buildings.push(
    polyBuilding("m-middle", [
      [1, 0],
      [5, 0],
      [5, 8],
      [1, 8],
    ]),
    polyBuilding("a-dup", [
      [2, 0],
      [6, 0],
      [6, 8],
      [2, 8],
    ]),
  );
  expect(() =>
    conflateWorlds(
      [chainWorld],
      [
        { primaryBuildingId: "m-middle", duplicateBuildingId: "a-dup", reason: "step 1" },
        { primaryBuildingId: "z-primary", duplicateBuildingId: "m-middle", reason: "step 2" },
      ],
    ),
  ).toThrow("CONFLATE_PRIMARY_ALREADY_REMOVED");
});

test("rejects invalid rule actions and shields explicit suppress/keep-both survivors from auto-resolution", () => {
  const t0 = world("t0", "t0-overlap", "survey");
  const t1 = world("t1", "t1-manual-winner", "osm");
  t1.buildings.push(
    polyBuilding(
      "t1-kept-a",
      [
        [30, 0],
        [34, 0],
        [34, 8],
        [30, 8],
      ],
      [],
      "osm",
    ),
    polyBuilding(
      "t1-kept-b",
      [
        [30.2, 0.2],
        [34.2, 0.2],
        [34.2, 8.2],
        [30.2, 8.2],
      ],
      [],
      "osm",
    ),
  );
  const t2 = world("t2", "t2-dup", "open_buildings");
  t0.buildings.push(
    polyBuilding(
      "t0-over-kept-a",
      [
        [30, 0],
        [34, 0],
        [34, 8],
        [30, 8],
      ],
      [],
      "survey",
    ),
  );

  // Unknown rule action must throw instead of silently marking a conflict resolved
  expect(() =>
    conflateWorlds(
      [t0, t1],
      [
        {
          primaryBuildingId: "t0-overlap",
          duplicateBuildingId: "t1-manual-winner",
          action: "supress" as unknown as "suppress",
          reason: "typo action",
        },
      ],
    ),
  ).toThrow("CONFLATE_RULE_ACTION_INVALID");

  // Explicit tier-1 winner suppressing tier-2 must not be auto-deleted by tier-0; conflict stays unresolved
  const winnerProtected = conflateWorlds(
    [t0, t1, t2],
    [
      {
        primaryBuildingId: "t1-manual-winner",
        duplicateBuildingId: "t2-dup",
        reason: "tier-1 explicit winner over tier-2",
      },
    ],
    { autoResolveReciprocal: true },
  );
  expect(winnerProtected.world.buildings.map((b) => b.localId)).toContain("t1-manual-winner");
  expect(winnerProtected.world.buildings.map((b) => b.localId)).not.toContain("t2-dup");
  expect(winnerProtected.report.unresolved).toContainEqual(
    expect.objectContaining({
      buildingIds: ["t0-overlap", "t1-manual-winner"],
      reason: "manual-survivor-conflict-review",
    }),
  );

  // Explicit keep-both members must also be shielded from auto-suppression across other tiers
  const keepBothProtected = conflateWorlds(
    [t0, t1],
    [
      {
        primaryBuildingId: "t1-kept-a",
        duplicateBuildingId: "t1-kept-b",
        action: "keep-both",
        reason: "intentional kept pair",
      },
      {
        primaryBuildingId: "t0-overlap",
        duplicateBuildingId: "t1-manual-winner",
        reason: "resolve first cluster",
      },
    ],
    { autoResolveReciprocal: true, canKeepBoth: () => true },
  );
  expect(keepBothProtected.world.buildings.map((b) => b.localId)).toContain("t1-kept-a");
  expect(keepBothProtected.report.unresolved).toContainEqual(
    expect.objectContaining({
      buildingIds: ["t0-over-kept-a", "t1-kept-a"],
      reason: "manual-survivor-conflict-review",
    }),
  );

  // Overlapping keep-both fails when canKeepBoth rejects it and passes when approved
  expect(() =>
    conflateWorlds(
      [t1],
      [
        {
          primaryBuildingId: "t1-kept-a",
          duplicateBuildingId: "t1-kept-b",
          action: "keep-both",
          reason: "heavy overlap rejected by inset check",
        },
      ],
      { canKeepBoth: () => false },
    ),
  ).toThrow("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");
  const validatedKeepBoth = conflateWorlds(
    [t1],
    [
      {
        primaryBuildingId: "t1-kept-a",
        duplicateBuildingId: "t1-kept-b",
        action: "keep-both",
        reason: "verified separated",
      },
    ],
    { canKeepBoth: () => true },
  );
  expect(validatedKeepBoth.report.unresolved).toEqual([]);

  // Stale suppress rule on disjoint footprints fails closed unless allowNonOverlapping is true
  const disjointWorld = world("disjoint", "d-primary");
  disjointWorld.buildings.push(
    polyBuilding("d-far", [
      [50, 50],
      [54, 50],
      [54, 54],
      [50, 54],
    ]),
  );
  expect(() =>
    conflateWorlds(
      [disjointWorld],
      [
        {
          primaryBuildingId: "d-primary",
          duplicateBuildingId: "d-far",
          reason: "explicit null action must not silently coerce to suppress",
          action: null as unknown as ConflationAction,
        },
      ],
    ),
  ).toThrow("CONFLATE_RULE_ACTION_INVALID");

  expect(() =>
    conflateWorlds(
      [disjointWorld],
      [
        {
          primaryBuildingId: "d-primary",
          duplicateBuildingId: "d-far",
          reason: "stale rule after geometry refresh",
        },
      ],
    ),
  ).toThrow("CONFLATE_STALE_SUPPRESS_RULE");

  expect(() =>
    conflateWorlds(
      [disjointWorld],
      [
        {
          primaryBuildingId: "d-primary",
          duplicateBuildingId: "d-far",
          reason: "malformed string flag must not bypass stale check",
          allowNonOverlapping: "false" as unknown as boolean,
        },
      ],
    ),
  ).toThrow("CONFLATE_RULE_FLAG_INVALID");

  expect(() =>
    conflateWorlds(
      [disjointWorld],
      [
        {
          primaryBuildingId: "d-primary",
          duplicateBuildingId: "d-far",
          reason: "explicit false flag enforces overlap check",
          allowNonOverlapping: false,
        },
      ],
    ),
  ).toThrow("CONFLATE_STALE_SUPPRESS_RULE");

  const explicitlyAllowedNonOverlap = conflateWorlds(
    [disjointWorld],
    [
      {
        primaryBuildingId: "d-primary",
        duplicateBuildingId: "d-far",
        reason: "intentional non-overlapping suppression",
        allowNonOverlapping: true,
      },
    ],
  );
  expect(explicitlyAllowedNonOverlap.world.buildings.map((b) => b.localId)).toEqual(["d-primary"]);
});

test("conflation keeps vertically disjoint stacked footprints and suppresses only vertically overlapping volumes", () => {
  const footprint: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  const osmWorld = world("osm-ground", "ground-hall", "osm");
  osmWorld.buildings = [
    { ...polyBuilding("ground-hall", footprint, [], "osm"), baseElevation: 0, wallHeight: 6 },
  ];
  const overtureWorld = world("overture-sky", "skybridge", "overture");
  overtureWorld.buildings = [
    { ...polyBuilding("skybridge", footprint, [], "overture"), baseElevation: 15, wallHeight: 5 },
  ];

  const separated = conflateWorlds([osmWorld, overtureWorld], [], { autoResolveReciprocal: true });
  expect(separated.world.buildings.map((b) => b.localId)).toEqual(["ground-hall", "skybridge"]);
  expect(separated.report.resolved).toEqual([]);
  expect(separated.report.unresolved).toEqual([]);

  const touchingCeilingWorld = world("overture-floor6", "upper-deck", "overture");
  touchingCeilingWorld.buildings = [
    { ...polyBuilding("upper-deck", footprint, [], "overture"), baseElevation: 6, wallHeight: 6 },
  ];
  const exactStack = conflateWorlds([osmWorld, touchingCeilingWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(exactStack.world.buildings.map((b) => b.localId)).toEqual(["ground-hall", "upper-deck"]);
  expect(exactStack.report.resolved).toEqual([]);
  expect(exactStack.report.unresolved).toEqual([]);

  expect(() =>
    conflateWorlds(
      [osmWorld, overtureWorld],
      [
        {
          primaryBuildingId: "ground-hall",
          duplicateBuildingId: "skybridge",
          reason: "stale vertical rule",
        },
      ],
    ),
  ).toThrow("CONFLATE_STALE_SUPPRESS_RULE");

  // Multi-part building: podium [0..6] on full [0..10]^2 plus tower [6..30] on [7..10]x[0..10].
  const multiPartBase = polyBuilding("podium-tower", footprint, [], "osm");
  multiPartBase.wallHeight = 30;
  multiPartBase.parts = [
    {
      localId: "podium-part",
      geometry: polyBuilding("tmp1", footprint).geometry,
      baseElevation: 0,
      wallHeight: 6,
      roofType: "flat",
      provenance: multiPartBase.provenance,
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
    {
      localId: "tower-part",
      geometry: polyBuilding("tmp2", [
        [7, 0],
        [10, 0],
        [10, 10],
        [7, 10],
      ]).geometry,
      baseElevation: 6,
      wallHeight: 24,
      roofType: "flat",
      provenance: multiPartBase.provenance,
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
  ];
  const multiWorld = world("osm-multi", "podium-tower", "osm");
  multiWorld.buildings = [multiPartBase];

  const disjointSkybridgeWorld = world("overture-west-sky", "west-skybridge", "overture");
  disjointSkybridgeWorld.buildings = [
    {
      ...polyBuilding(
        "west-skybridge",
        [
          [0, 0],
          [5, 0],
          [5, 10],
          [0, 10],
        ],
        [],
        "overture",
      ),
      baseElevation: 15,
      wallHeight: 5,
    },
  ];
  const multiClear = conflateWorlds([multiWorld, disjointSkybridgeWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(multiClear.world.buildings.map((b) => b.localId)).toEqual([
    "podium-tower",
    "west-skybridge",
  ]);
  expect(multiClear.report.unresolved).toEqual([]);

  const collidingSkybridgeWorld = world("overture-east-sky", "east-skybridge", "overture");
  collidingSkybridgeWorld.buildings = [
    {
      ...polyBuilding("east-skybridge", footprint, [], "overture"),
      baseElevation: 15,
      wallHeight: 5,
    },
  ];
  const multiOverlap = conflateWorlds([multiWorld, collidingSkybridgeWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(multiOverlap.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["podium-tower", "east-skybridge"] }),
  );

  // Distinct-elevation overlapping footprints ([0..16] hall vs [15..20] skybridge) must go to review instead of auto-suppressing.
  const tallGround = world("osm-tall", "tall-hall", "osm");
  tallGround.buildings = [
    { ...polyBuilding("tall-hall", footprint, [], "osm"), baseElevation: 0, wallHeight: 16 },
  ];
  const overlapping = conflateWorlds([tallGround, overtureWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(overlapping.world.buildings.map((b) => b.localId)).toEqual(["tall-hall", "skybridge"]);
  expect(overlapping.report.resolved).toEqual([]);
  expect(overlapping.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["tall-hall", "skybridge"] }),
  );

  // Matching elevated duplicates ([15..20] vs [15..19.5]) auto-suppress cleanly, while distinct-height ground pairs ([0..10] vs [0..25]) go to review.
  const elevPrimaryWorld = world("osm-elev-dup-a", "elev-a", "osm");
  elevPrimaryWorld.buildings = [
    { ...polyBuilding("elev-a", footprint, [], "osm"), baseElevation: 15, wallHeight: 5 },
  ];
  const elevDupWorld = world("ov-elev-dup-b", "elev-b", "overture");
  elevDupWorld.buildings = [
    { ...polyBuilding("elev-b", footprint, [], "overture"), baseElevation: 15, wallHeight: 4.5 },
  ];
  const elevAuto = conflateWorlds([elevPrimaryWorld, elevDupWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(elevAuto.world.buildings.map((b) => b.localId)).toEqual(["elev-a"]);
  expect(elevAuto.report.resolved).toContainEqual(
    expect.objectContaining({
      primaryBuildingId: "elev-a",
      duplicateBuildingId: "elev-b",
      reason: "auto-reciprocal-polygon-iou",
    }),
  );

  const groundLowWorld = world("osm-ground-low", "low-10", "osm");
  groundLowWorld.buildings = [
    { ...polyBuilding("low-10", footprint, [], "osm"), baseElevation: 0, wallHeight: 10 },
  ];
  const groundHighWorld = world("ov-ground-high", "high-25", "overture");
  groundHighWorld.buildings = [
    { ...polyBuilding("high-25", footprint, [], "overture"), baseElevation: 0, wallHeight: 25 },
  ];
  const distinctHeightReview = conflateWorlds([groundLowWorld, groundHighWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(distinctHeightReview.world.buildings.map((b) => b.localId)).toEqual(["low-10", "high-25"]);
  expect(distinctHeightReview.report.resolved).toEqual([]);
  expect(distinctHeightReview.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["low-10", "high-25"] }),
  );

  // Stacked identical parts covering the same 50 m^2 against a 100 m^2 neighbor must union to 50 m^2, not double-count to 100 m^2.
  const full100: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  const half50Geom = polyBuilding("half-geom", [
    [0, 0],
    [5, 0],
    [5, 10],
    [0, 10],
  ]).geometry;
  const stackedHalfParent = polyBuilding("stacked-half-parent", full100, [], "osm");
  stackedHalfParent.wallHeight = 20;
  stackedHalfParent.parts = [
    {
      localId: "half-lower",
      geometry: half50Geom,
      baseElevation: 0,
      wallHeight: 10,
      roofType: "flat",
      provenance: stackedHalfParent.provenance,
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
    {
      localId: "half-upper",
      geometry: half50Geom,
      baseElevation: 10,
      wallHeight: 10,
      roofType: "flat",
      provenance: stackedHalfParent.provenance,
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
  ];
  const osmStackedWorld = world("osm-stacked-Union", "stacked-half-parent", "osm");
  osmStackedWorld.buildings = [stackedHalfParent];
  const overture100World = world("ov-100", "full-100", "overture");
  overture100World.buildings = [
    { ...polyBuilding("full-100", full100, [], "overture"), baseElevation: 0, wallHeight: 20 },
  ];

  const stackedResult = conflateWorlds([osmStackedWorld, overture100World], [], {
    autoResolveReciprocal: true,
  });
  expect(stackedResult.world.buildings.map((b) => b.localId)).toEqual([
    "stacked-half-parent",
    "full-100",
  ]);
  expect(stackedResult.report.resolved).toEqual([]);
  expect(stackedResult.report.unresolved).toHaveLength(1);
  expect(stackedResult.report.unresolved[0]?.overlapArea).toBeCloseTo(50, 4);
  expect(stackedResult.report.unresolved[0]?.boundsIou).toBeCloseTo(50 / 100, 4);
  expect(stackedResult.report.unresolved[0]?.coverA).toBeCloseTo(1, 4);
  expect(stackedResult.report.unresolved[0]?.coverB).toBeCloseTo(0.5, 4);

  // Partially overlapping stacked parts ([0..6]x[0..10] and [4..8]x[0..10]) must union to 80 m^2 instead of 100 m^2.
  const offsetStackedParent = polyBuilding("offset-stacked", full100, [], "osm");
  offsetStackedParent.wallHeight = 20;
  offsetStackedParent.parts = [
    {
      localId: "strip-0-6",
      geometry: polyBuilding("g06", [
        [0, 0],
        [6, 0],
        [6, 10],
        [0, 10],
      ]).geometry,
      baseElevation: 0,
      wallHeight: 10,
      roofType: "flat",
      provenance: offsetStackedParent.provenance,
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
    {
      localId: "strip-4-8",
      geometry: polyBuilding("g48", [
        [4, 0],
        [8, 0],
        [8, 10],
        [4, 10],
      ]).geometry,
      baseElevation: 10,
      wallHeight: 10,
      roofType: "flat",
      provenance: offsetStackedParent.provenance,
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
  ];
  const partialUnionResult = conflateWorlds(
    [{ ...osmStackedWorld, buildings: [offsetStackedParent] }, overture100World],
    [],
    { autoResolveReciprocal: true },
  );
  expect(partialUnionResult.report.resolved).toEqual([]);
  expect(partialUnionResult.report.unresolved).toHaveLength(1);
  expect(partialUnionResult.report.unresolved[0]?.overlapArea).toBeCloseTo(80, 4);
  expect(partialUnionResult.report.unresolved[0]?.boundsIou).toBeCloseTo(80 / 100, 4);
  expect(partialUnionResult.report.unresolved[0]?.coverA).toBeCloseTo(1, 4);
  expect(partialUnionResult.report.unresolved[0]?.coverB).toBeCloseTo(0.8, 4);

  const unknownGroundWorld = world("osm-unknown-ground", "unknown-ground", "osm");
  unknownGroundWorld.buildings = [
    {
      ...polyBuilding("unknown-ground", full100, [], "osm"),
      wallHeight: 0,
      attributes: { wallHeight: { source: "osm", quality: "unknown" } },
    },
  ];
  const highOverWorld = world("ov-high-over-unknown", "high-20-25", "overture");
  highOverWorld.buildings = [
    { ...polyBuilding("high-20-25", full100, [], "overture"), baseElevation: 20, wallHeight: 5 },
  ];
  const unknownVsElevated = conflateWorlds([unknownGroundWorld, highOverWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(unknownVsElevated.world.buildings.map((b) => b.localId)).toEqual([
    "unknown-ground",
    "high-20-25",
  ]);
  expect(unknownVsElevated.report.resolved).toEqual([]);
  expect(unknownVsElevated.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["unknown-ground", "high-20-25"] }),
  );

  const groundKnownWorld = world("ov-ground-known", "ground-12", "overture");
  groundKnownWorld.buildings = [
    { ...polyBuilding("ground-12", full100, [], "overture"), baseElevation: 0, wallHeight: 12 },
  ];
  const unknownVsGround = conflateWorlds([unknownGroundWorld, groundKnownWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(unknownVsGround.world.buildings.map((b) => b.localId)).toEqual(["unknown-ground"]);
  expect(unknownVsGround.report.resolved).toContainEqual(
    expect.objectContaining({
      primaryBuildingId: "unknown-ground",
      duplicateBuildingId: "ground-12",
      reason: "auto-reciprocal-polygon-iou",
    }),
  );

  for (const roofType of ["gabled", "hipped", "corrugated"] as const) {
    const pitched: WorldData = {
      ...groundKnownWorld,
      buildings: [{ ...groundKnownWorld.buildings[0]!, roofType, roofHeight: 4 }],
    };
    const review = conflateWorlds([unknownGroundWorld, pitched], [], {
      autoResolveReciprocal: true,
    });
    expect(review.world.buildings.map((building) => building.localId)).toEqual([
      "unknown-ground",
      "ground-12",
    ]);
    expect(review.world.buildings[1]?.roofType).toBe(roofType);
    expect(review.report.resolved).toEqual([]);
    expect(review.report.unresolved.map((candidate) => candidate.buildingIds)).toEqual([
      ["unknown-ground", "ground-12"],
    ]);
  }
});

test("rejects suppression by a zero-thickness interior volume", () => {
  const primary = world("primary", "main", "osm");
  const secondary = world("secondary", "duplicate", "overture");
  const rule = { primaryBuildingId: "main", duplicateBuildingId: "duplicate", reason: "reviewed" };
  const merge = (span: number) =>
    conflateWorlds([primary, secondary], [rule], {
      resolveBuildingVolumes(building) {
        const isMain = building.localId === "main";
        const topY = isMain ? 4 + span : 10;
        return [
          {
            geometry: building.geometry,
            bounds: surfaceBounds(building.geometry),
            baseY: isMain ? 4 : 0,
            topY,
            eaveY: topY,
            hasPitchedRoof: false,
          },
        ];
      },
    });
  expect(() => merge(0)).toThrow("CONFLATE_STALE_SUPPRESS_RULE");
  expect(() => merge(0.00005)).toThrow("CONFLATE_STALE_SUPPRESS_RULE");
  expect(merge(0.001).world.buildings.map((b) => b.localId)).toEqual(["main"]);
});

test("requires review for mixed height evidence while resolving equivalent finite volumes", () => {
  const primary = world("primary", "composite", "osm");
  const secondary = world("secondary", "single", "overture");
  const { minX, maxX, minZ, maxZ } = surfaceBounds(primary.buildings[0]!.geometry);
  const split = minX + (maxX - minX) * 0.9;
  const compare = (mainTop: number, wingTop: number) =>
    conflateWorlds([primary, secondary], [], {
      autoResolveReciprocal: true,
      resolveBuildingVolumes(building) {
        const spans: [number, number, number][] =
          building.localId === "composite"
            ? [
                [minX, split, mainTop],
                [split, maxX, wingTop],
              ]
            : [[minX, maxX, 20]];
        return spans.map(([left, right, topY]) => {
          const geometry = polyBuilding(building.localId, [
            [left, minZ],
            [right, minZ],
            [right, maxZ],
            [left, maxZ],
          ]).geometry;
          return {
            geometry,
            bounds: surfaceBounds(geometry),
            baseY: 0,
            topY,
            eaveY: topY,
            hasPitchedRoof: false,
          };
        });
      },
    });

  const mixed = compare(4, Infinity);
  expect(mixed.world.buildings.map(({ localId }) => localId)).toEqual(["composite", "single"]);
  expect(mixed.report.resolved).toEqual([]);
  expect(mixed.report.unresolved).toEqual([
    expect.objectContaining({
      buildingIds: ["composite", "single"],
      reason: "partial-or-asymmetric-overlap-review",
    }),
  ]);
  expect(mixed.report.unresolved[0]?.coverA).toBeCloseTo(1, 6);
  expect(mixed.report.unresolved[0]?.coverB).toBeCloseTo(1, 6);

  const equivalent = compare(20, 20);
  expect(equivalent.world.buildings.map(({ localId }) => localId)).toEqual(["composite"]);
  expect(equivalent.report.resolved).toEqual([
    {
      primaryBuildingId: "composite",
      duplicateBuildingId: "single",
      reason: "auto-reciprocal-polygon-iou",
    },
  ]);
  expect(equivalent.report.unresolved).toEqual([]);
});

test("conflation uses rendered part footprint area for small parents with large wings and explicit ground parts", () => {
  const smallParentWithWing = polyBuilding(
    "small-parent-big-wing",
    [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ],
    [],
    "osm",
  );
  smallParentWithWing.baseElevation = 0;
  smallParentWithWing.wallHeight = 12;
  smallParentWithWing.parts = [
    {
      localId: "projecting-400m2-wing",
      geometry: polyBuilding("wing-400", [
        [20, 0],
        [40, 0],
        [40, 20],
        [20, 20],
      ]).geometry,
      baseElevation: 0,
      wallHeight: 12,
      roofType: "flat",
      provenance: smallParentWithWing.provenance,
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
  ];
  const secondaryBox = {
    ...polyBuilding(
      "ov-100-box",
      [
        [20, 0],
        [30, 0],
        [30, 10],
        [20, 10],
      ],
      [],
      "overture",
    ),
    baseElevation: 0,
    wallHeight: 12,
  };
  const wingResult = conflateWorlds(
    [
      world("w-osm-wing", "small-parent-big-wing", "osm"),
      world("w-ov-box", "ov-100-box", "overture"),
    ].map((w, idx) => ({
      ...w,
      buildings: [idx === 0 ? smallParentWithWing : secondaryBox],
    })),
    [],
    { autoResolveReciprocal: true },
  );
  expect(wingResult.report.resolved).toEqual([]);
  expect(wingResult.report.unresolved).toHaveLength(1);
  expect(wingResult.report.unresolved[0]?.overlapArea).toBeCloseTo(100, 4);
  expect(wingResult.report.unresolved[0]?.boundsIou).toBeCloseTo(0.25, 4);
  expect(wingResult.report.unresolved[0]?.coverA).toBeCloseTo(0.25, 4);
  expect(wingResult.report.unresolved[0]?.coverB).toBeCloseTo(1, 4);
  expect(wingResult.world.buildings.map((b) => b.localId)).toEqual([
    "small-parent-big-wing",
    "ov-100-box",
  ]);

  const elevatedParentGroundPart = polyBuilding(
    "elevated-parent-ground-part",
    [
      [20, 0],
      [30, 0],
      [30, 10],
      [20, 10],
    ],
    [],
    "osm",
  );
  elevatedParentGroundPart.baseElevation = 15;
  elevatedParentGroundPart.wallHeight = 5;
  elevatedParentGroundPart.parts = [
    {
      localId: "ground-part",
      geometry: polyBuilding("gp", [
        [20, 0],
        [30, 0],
        [30, 10],
        [20, 10],
      ]).geometry,
      baseElevation: 0,
      wallHeight: 6,
      roofType: "flat",
      provenance: elevatedParentGroundPart.provenance,
      attributes: { wallHeight: { source: "osm", quality: "source_only" } },
    },
  ];
  const groundNeighbor = {
    ...polyBuilding(
      "ground-overture",
      [
        [20, 0],
        [30, 0],
        [30, 10],
        [20, 10],
      ],
      [],
      "overture",
    ),
    baseElevation: 0,
    wallHeight: 6,
  };
  const groundPartResult = conflateWorlds(
    [
      {
        ...world("w-osm-g", "elevated-parent-ground-part", "osm"),
        buildings: [elevatedParentGroundPart],
      },
      { ...world("w-ov-g", "ground-overture", "overture"), buildings: [groundNeighbor] },
    ],
    [],
  );
  expect(groundPartResult.report.unresolved).toHaveLength(1);
  expect(groundPartResult.report.unresolved[0]?.overlapArea).toBeCloseTo(100, 4);
});

test("detects conflation collisions with implicit gabled, hipped, corrugated, and colored flat roofs", () => {
  const footprint: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  for (const roofType of ["gabled", "hipped", "corrugated"] as const) {
    const lowerWorld = world(`lower-${roofType}`, `lower-${roofType}`, "osm");
    lowerWorld.buildings = [
      {
        ...polyBuilding(`lower-${roofType}`, footprint, [], "osm"),
        baseElevation: 0,
        wallHeight: 6,
        roofType,
      },
    ];
    const collidingUpper = world("upper-collide", "upper-7", "overture");
    collidingUpper.buildings = [
      {
        ...polyBuilding("upper-7", footprint, [], "overture"),
        baseElevation: 7,
        wallHeight: 4,
        roofType: "flat",
      },
    ];
    const collide = conflateWorlds([lowerWorld, collidingUpper], [], {
      autoResolveReciprocal: true,
    });
    expect(collide.report.unresolved).toContainEqual(
      expect.objectContaining({ buildingIds: [`lower-${roofType}`, "upper-7"] }),
    );

    const clearUpper = world("upper-clear", "upper-10", "overture");
    clearUpper.buildings = [
      {
        ...polyBuilding("upper-10", footprint, [], "overture"),
        baseElevation: 10,
        wallHeight: 4,
        roofType: "flat",
      },
    ];
    const clear = conflateWorlds([lowerWorld, clearUpper], [], { autoResolveReciprocal: true });
    expect(clear.report.unresolved).toEqual([]);
  }

  const coloredFlat = world("colored-flat", "flat-cap", "osm");
  coloredFlat.buildings = [
    {
      ...polyBuilding("flat-cap", footprint, [], "osm"),
      baseElevation: 0,
      wallHeight: 6,
      roofType: "flat",
      roofColor: "#884433",
    },
  ];
  const touchingUpper = world("upper-touch", "upper-605", "overture");
  touchingUpper.buildings = [
    {
      ...polyBuilding("upper-605", footprint, [], "overture"),
      baseElevation: 6.05,
      wallHeight: 4,
      roofType: "flat",
    },
  ];
  const capCollide = conflateWorlds([coloredFlat, touchingUpper], [], {
    autoResolveReciprocal: true,
  });
  expect(capCollide.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["flat-cap", "upper-605"] }),
  );
});

test("sends identical-footprint pitched-roof vs flat-roof matches of equal peak height to manual review", () => {
  const footprint: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  for (const roofType of ["gabled", "hipped", "corrugated"] as const) {
    const pitchedWorld = world(`pitched-${roofType}`, `pitched-${roofType}`, "osm");
    pitchedWorld.buildings = [
      {
        ...polyBuilding(`pitched-${roofType}`, footprint, [], "osm"),
        baseElevation: 0,
        wallHeight: 2,
        roofHeight: 4,
        roofType,
      },
    ];
    const flatWorld = world("flat-peak", "flat-peak", "overture");
    flatWorld.buildings = [
      {
        ...polyBuilding("flat-peak", footprint, [], "overture"),
        baseElevation: 0,
        wallHeight: 6,
        roofType: "flat",
      },
    ];
    const result = conflateWorlds([pitchedWorld, flatWorld], [], { autoResolveReciprocal: true });
    expect(result.report.resolved).toEqual([]);
    expect(result.report.unresolved).toContainEqual(
      expect.objectContaining({ buildingIds: [`pitched-${roofType}`, "flat-peak"] }),
    );
  }

  const flatA = world("flat-a", "flat-a", "osm");
  flatA.buildings = [
    {
      ...polyBuilding("flat-a", footprint, [], "osm"),
      baseElevation: 0,
      wallHeight: 6,
      roofType: "flat",
    },
  ];
  const flatB = world("flat-b", "flat-b", "overture");
  flatB.buildings = [
    {
      ...polyBuilding("flat-b", footprint, [], "overture"),
      baseElevation: 0,
      wallHeight: 6,
      roofType: "flat",
    },
  ];
  const flatResult = conflateWorlds([flatA, flatB], [], { autoResolveReciprocal: true });
  expect(flatResult.report.resolved).toHaveLength(1);
  expect(flatResult.report.unresolved).toEqual([]);
});

test("treats bare inferred wallHeight without supporting evidence as unknown in conflation", () => {
  const footprint: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  const bareInferredWorld = world("osm-bare-inferred", "bare-inferred", "osm");
  bareInferredWorld.buildings = [
    {
      ...polyBuilding("bare-inferred", footprint, [], "osm"),
      wallHeight: 7.2,
      attributes: { wallHeight: { source: "osm", quality: "inferred" } },
    },
  ];
  const elevatedUpperWorld = world("ov-elevated", "elevated-15", "overture");
  elevatedUpperWorld.buildings = [
    {
      ...polyBuilding("elevated-15", footprint, [], "overture"),
      baseElevation: 15,
      wallHeight: 5,
    },
  ];

  const flagged = conflateWorlds([bareInferredWorld, elevatedUpperWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(flagged.world.buildings.map((b) => b.localId)).toEqual(["bare-inferred", "elevated-15"]);
  expect(flagged.report.resolved).toEqual([]);
  expect(flagged.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["bare-inferred", "elevated-15"] }),
  );

  const levelsSupportedWorld = world("osm-levels-supported", "levels-supported", "osm");
  levelsSupportedWorld.buildings = [
    {
      ...polyBuilding("levels-supported", footprint, [], "osm"),
      wallHeight: 7.2,
      levels: 2,
      attributes: { wallHeight: { source: "osm", quality: "inferred" } },
    },
  ];
  const separated = conflateWorlds([levelsSupportedWorld, elevatedUpperWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(separated.world.buildings.map((b) => b.localId)).toEqual([
    "levels-supported",
    "elevated-15",
  ]);
  expect(separated.report.resolved).toEqual([]);
  expect(separated.report.unresolved).toEqual([]);
});

test("enforces externally protectedSurvivorIds in both explicit rules and auto-reciprocal conflation", () => {
  const footprint: [number, number][] = [
    [0, 0],
    [8, 0],
    [8, 8],
    [0, 8],
  ];
  const higherTier = world("focal", "focal-other", "survey");
  higherTier.buildings = [polyBuilding("focal-other", footprint, [], "survey")];
  const lowerTier = world("osm", "osm-protected", "osm");
  lowerTier.buildings = [polyBuilding("osm-protected", footprint, [], "osm")];

  const blockedReciprocal = conflateWorlds([higherTier, lowerTier], [], {
    autoResolveReciprocal: true,
    protectedSurvivorIds: new Set(["osm-protected"]),
  });
  expect(blockedReciprocal.world.buildings.map((b) => b.localId)).toEqual([
    "focal-other",
    "osm-protected",
  ]);
  expect(blockedReciprocal.report.resolved).toEqual([]);
  expect(blockedReciprocal.report.unresolved).toEqual([
    expect.objectContaining({
      buildingIds: ["focal-other", "osm-protected"],
      reason: "manual-survivor-conflict-review",
    }),
  ]);

  expect(() =>
    conflateWorlds(
      [higherTier, lowerTier],
      [
        {
          primaryBuildingId: "focal-other",
          duplicateBuildingId: "osm-protected",
          reason: "attempt to delete protected part-rule survivor",
        },
      ],
      {
        autoResolveReciprocal: true,
        protectedSurvivorIds: new Set(["osm-protected"]),
      },
    ),
  ).toThrow("CONFLATE_PRIMARY_ALREADY_REMOVED");
});

test("slices pitched roofs vertically before accepting explicit suppress rules or reporting overlap", () => {
  const footprint = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ];
  const lowerWorld = world("osm-gabled-lower", "gabled-lower", "osm");
  lowerWorld.buildings = [
    {
      ...polyBuilding("gabled-lower", footprint(0, 0, 10, 10), [], "osm"),
      baseElevation: 0,
      wallHeight: 6,
      roofType: "gabled",
      roofHeight: 4,
      attributes: {
        wallHeight: { source: "osm", quality: "source_only" },
        roofHeight: { source: "osm", quality: "source_only" },
      },
    },
  ];
  const eaveClearWorld = world("ov-eave-clear", "eave-clear-wing", "overture");
  eaveClearWorld.buildings = [
    {
      ...polyBuilding("eave-clear-wing", footprint(0, 0, 10, 1.5), [], "overture"),
      baseElevation: 8,
      wallHeight: 3,
      roofType: "flat",
    },
  ];
  const slopeHittingWorld = world("ov-slope-hit", "slope-hitting-wing", "overture");
  slopeHittingWorld.buildings = [
    {
      ...polyBuilding("slope-hitting-wing", footprint(0, 0, 10, 3.0), [], "overture"),
      baseElevation: 8,
      wallHeight: 3,
      roofType: "flat",
    },
  ];
  const clearUpperPitchedWorld = world("ov-pitched-clear", "clear-upper-pitched", "overture");
  clearUpperPitchedWorld.buildings = [
    {
      ...polyBuilding("clear-upper-pitched", footprint(0, 0, 10, 2.0), [], "overture"),
      baseElevation: 8.5,
      wallHeight: 2,
      roofType: "hipped",
      roofHeight: 1.5,
      attributes: {
        wallHeight: { source: "overture", quality: "source_only" },
        roofHeight: { source: "overture", quality: "source_only" },
      },
    },
  ];
  const hittingUpperPitchedWorld = world("ov-pitched-hit", "hitting-upper-pitched", "overture");
  hittingUpperPitchedWorld.buildings = [
    {
      ...polyBuilding("hitting-upper-pitched", footprint(0, 0, 10, 4.0), [], "overture"),
      baseElevation: 8.5,
      wallHeight: 2,
      roofType: "hipped",
      roofHeight: 1.5,
      attributes: {
        wallHeight: { source: "overture", quality: "source_only" },
        roofHeight: { source: "overture", quality: "source_only" },
      },
    },
  ];

  const clearFlat = conflateWorlds([lowerWorld, eaveClearWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(clearFlat.report.unresolved).toEqual([]);
  expect(clearFlat.world.buildings.map((b) => b.localId)).toEqual([
    "gabled-lower",
    "eave-clear-wing",
  ]);
  expect(() =>
    conflateWorlds(
      [lowerWorld, eaveClearWorld],
      [
        {
          primaryBuildingId: "gabled-lower",
          duplicateBuildingId: "eave-clear-wing",
          reason: "stale suppress above pitched eaves",
        },
      ],
    ),
  ).toThrow("CONFLATE_STALE_SUPPRESS_RULE");

  const hittingFlat = conflateWorlds([lowerWorld, slopeHittingWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(hittingFlat.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["gabled-lower", "slope-hitting-wing"] }),
  );
  const suppressedFlat = conflateWorlds(
    [lowerWorld, slopeHittingWorld],
    [
      {
        primaryBuildingId: "gabled-lower",
        duplicateBuildingId: "slope-hitting-wing",
        reason: "suppress wing intersecting pitched roof slope",
      },
    ],
  );
  expect(suppressedFlat.world.buildings.map((b) => b.localId)).toEqual(["gabled-lower"]);

  const clearPitched = conflateWorlds([lowerWorld, clearUpperPitchedWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(clearPitched.report.unresolved).toEqual([]);
  expect(() =>
    conflateWorlds(
      [lowerWorld, clearUpperPitchedWorld],
      [
        {
          primaryBuildingId: "gabled-lower",
          duplicateBuildingId: "clear-upper-pitched",
          reason: "stale suppress above pitched roof",
        },
      ],
    ),
  ).toThrow("CONFLATE_STALE_SUPPRESS_RULE");

  const hittingPitched = conflateWorlds([lowerWorld, hittingUpperPitchedWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(hittingPitched.report.unresolved).toContainEqual(
    expect.objectContaining({ buildingIds: ["gabled-lower", "hitting-upper-pitched"] }),
  );
});

test("excludes hidden buildings from automatic conflation matching and guards explicit hidden suppress rules", () => {
  const footprint: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  const hiddenHigherWorld = world("osm-hidden", "hidden-primary", "osm");
  hiddenHigherWorld.buildings = [
    { ...polyBuilding("hidden-primary", footprint, [], "osm"), hidden: true },
  ];
  const visibleLowerWorld = world("overture-visible", "visible-secondary", "overture");
  visibleLowerWorld.buildings = [polyBuilding("visible-secondary", footprint, [], "overture")];

  expect(
    conflationBuildingsOverlap(hiddenHigherWorld.buildings[0]!, visibleLowerWorld.buildings[0]!),
  ).toBe(false);

  const untouched = conflateWorlds([hiddenHigherWorld, visibleLowerWorld], [], {
    autoResolveReciprocal: true,
  });
  expect(untouched.world.buildings.map((b) => b.localId)).toEqual([
    "hidden-primary",
    "visible-secondary",
  ]);
  expect(untouched.report.resolved).toEqual([]);
  expect(untouched.report.unresolved).toEqual([]);

  expect(() =>
    conflateWorlds(
      [hiddenHigherWorld, visibleLowerWorld],
      [
        {
          primaryBuildingId: "hidden-primary",
          duplicateBuildingId: "visible-secondary",
          reason: "hidden primary cannot suppress visible building",
          allowNonOverlapping: true,
        },
      ],
    ),
  ).toThrow("CONFLATE_HIDDEN_RULE_PRIMARY");

  const visibleHigherWorld = world("osm-visible", "visible-primary", "osm");
  visibleHigherWorld.buildings = [polyBuilding("visible-primary", footprint, [], "osm")];
  const hiddenLowerWorld = world("overture-hidden", "hidden-dup", "overture");
  hiddenLowerWorld.buildings = [
    { ...polyBuilding("hidden-dup", footprint, [], "overture"), hidden: true },
  ];

  expect(() =>
    conflateWorlds(
      [visibleHigherWorld, hiddenLowerWorld],
      [
        {
          primaryBuildingId: "visible-primary",
          duplicateBuildingId: "hidden-dup",
          reason: "hidden duplicate requires explicit non-overlapping opt-in",
        },
      ],
    ),
  ).toThrow("CONFLATE_STALE_SUPPRESS_RULE");

  const explicitlyPruned = conflateWorlds(
    [visibleHigherWorld, hiddenLowerWorld],
    [
      {
        primaryBuildingId: "visible-primary",
        duplicateBuildingId: "hidden-dup",
        reason: "prune redundant hidden shell",
        allowNonOverlapping: true,
      },
    ],
  );
  expect(explicitlyPruned.world.buildings.map((b) => b.localId)).toEqual(["visible-primary"]);
});

function packageConflationFixture() {
  const config: PipelineConfig = {
    schemaVersion: "1.0",
    datasetRevision: "effective-conflation",
    origin: { longitude: 0, latitude: 0 },
    source: { kind: "synthetic", revision: "1", licence: "CC0-1.0" },
    input: { kind: "file", path: "fixture.geojson", format: "geojson" },
    output: { packagePath: "out/package.json", reportPath: "out/report.json" },
  };
  const input: GeoJsonFeatureCollection = {
    type: "FeatureCollection",
    features: [0, 0.001].map((x, index) => ({
      type: "Feature",
      id: index + 1,
      properties: { building: "yes", height: 6 },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [x, 0],
            [x + 0.0001, 0],
            [x + 0.0001, 0.0001],
            [x, 0.0001],
            [x, 0],
          ],
        ],
      },
    })),
  };
  const [primary, neighbor] = buildWorldPackage(input, config).package.world.buildings;
  return { input, config, primary, neighbor };
}

test("package conflation checks visible keep-both endpoints and overlaps after overrides", () => {
  const { input, config, primary, neighbor } = packageConflationFixture();
  const keepBoth = [
    {
      primaryBuildingId: primary!.localId,
      duplicateBuildingId: neighbor!.localId,
      reason: "separate footprints",
      action: "keep-both" as const,
    },
  ];
  const apply = (
    patch: WorldOverride["patch"],
    conflationRules = keepBoth,
    failOnUnresolvedConflation = true,
  ) =>
    buildWorldPackage(input, config, {
      conflationRules,
      failOnUnresolvedConflation,
      autoResolveReciprocalConflation: true,
      overrides: {
        schemaVersion: "1.0",
        overrides: [{ localId: "test-edit", revision: 1, reason: "fixture", patch }],
      },
    });

  for (const endpoint of [primary!, neighbor!]) {
    expect(() =>
      apply({ operation: "patch_building", featureId: endpoint.localId, patch: { hidden: true } }),
    ).toThrow("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");
  }
  const overlap = {
    operation: "replace_building_geometry" as const,
    featureId: neighbor!.localId,
    geometry: primary!.geometry,
  };
  expect(() => apply(overlap)).toThrow("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");
  expect(() => apply(overlap, [])).toThrow("PIPELINE_CONFLATION_UNRESOLVED");
  const result = apply(overlap, [], false);
  expect(result.package.manifest.datasetRevision).toBe(config.datasetRevision);
  const { conflation } = result.report;
  expect(conflation?.passesQualityGate).toBe(false);
  expect(conflation?.unresolved[0]?.buildingIds).toEqual([primary!.localId, neighbor!.localId]);

  input.features[1]!.geometry = input.features[0]!.geometry;
  expect(() => buildWorldPackage(input, config, { failOnUnresolvedConflation: true })).toThrow(
    "PIPELINE_CONFLATION_UNRESOLVED",
  );
  const separation = { ...overlap, geometry: neighbor!.geometry };
  const separated = apply(separation, []);
  expect(separated.package.world.buildings).toHaveLength(2);
  expect(separated.package.world.buildings[1]?.geometry).toEqual(primary!.geometry);
  expect(separated.report.conflation).toEqual({
    resolved: [],
    unresolved: [],
    passesQualityGate: true,
  });

  const kept = apply(separation);
  expect(kept.package.world.buildings.map(({ localId }) => localId)).toEqual([
    primary!.localId,
    neighbor!.localId,
  ]);
  expect(kept.package.world.buildings[1]?.geometry).toEqual(primary!.geometry);
  expect(kept.report.conflation).toEqual({
    resolved: keepBoth,
    unresolved: [],
    passesQualityGate: true,
  });
  expect(() =>
    apply(
      { operation: "patch_building", featureId: neighbor!.localId, patch: { wallHeight: 7 } },
      keepBoth,
      false,
    ),
  ).toThrow("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");
});

function suppressionFixture() {
  const { input, config, primary, neighbor } = packageConflationFixture();
  if (!primary || !neighbor) throw new Error("Expected two source buildings");
  const rule = {
    primaryBuildingId: primary.localId,
    duplicateBuildingId: neighbor.localId,
    action: "suppress" as const,
    reason: "reviewed duplicate",
  };
  const apply = (patch: WorldOverride["patch"], allowNonOverlapping = false) =>
    buildWorldPackage(input, config, {
      conflationRules: [{ ...rule, allowNonOverlapping }],
      autoResolveReciprocalConflation: true,
      failOnUnresolvedConflation: true,
      overrides: {
        schemaVersion: "1.0",
        overrides: [{ localId: "edit", revision: 1, reason: "fixture", patch }],
      },
    });
  return { input, primary, neighbor, rule, apply };
}

test("requires suppression overlap in both the source and effective world unless opted in", () => {
  const { input, primary, neighbor, rule, apply } = suppressionFixture();
  const move = {
    operation: "replace_building_geometry" as const,
    featureId: primary.localId,
    geometry: neighbor.geometry,
  };
  expect(() => apply(move)).toThrow("CONFLATE_STALE_SUPPRESS_RULE");
  input.features[1]!.geometry = input.features[0]!.geometry;
  expect(() => apply(move)).toThrow("CONFLATE_STALE_SUPPRESS_RULE");

  const allowed = apply(move, true);
  expect(allowed.package.world.buildings).toEqual([primary]);
  expect(allowed.package.overrides?.overrides[0]?.patch).toEqual(move);
  expect(allowed.report.conflation).toEqual({
    resolved: [{ ...rule, allowNonOverlapping: true }],
    unresolved: [],
    passesQualityGate: true,
  });
  const opened = parseWorldPackage(JSON.stringify(allowed.package));
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.errorCode);
  expect(
    JSON.stringify(opened.world.buildings[0]?.geometry) === JSON.stringify(neighbor.geometry),
  ).toBe(true);
});

test("rejects an effectively hidden suppression primary even with non-overlap permission", () => {
  const { input, primary, apply } = suppressionFixture();
  input.features[1]!.geometry = input.features[0]!.geometry;
  expect(() =>
    apply(
      { operation: "patch_building", featureId: primary.localId, patch: { hidden: true } },
      true,
    ),
  ).toThrow("CONFLATE_HIDDEN_RULE_PRIMARY");
});

test("rejects overrides targeting a manually suppressed duplicate", () => {
  const { input, neighbor, apply } = suppressionFixture();
  input.features[1]!.geometry = input.features[0]!.geometry;
  expect(() =>
    apply({ operation: "patch_building", featureId: neighbor.localId, patch: { wallHeight: 7 } }),
  ).toThrow("PIPELINE_OVERRIDE_FAILED:OVERRIDE_TARGET_NOT_FOUND");
});

function reciprocalSources() {
  const { input, config, neighbor } = packageConflationFixture();
  const sharedFootprint: GeoJsonFeatureCollection = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { building: "yes", height: "10", "roof:shape": "flat" },
        geometry: input.features[0]!.geometry,
      },
    ],
  };
  const osmConfig: PipelineConfig = {
    ...config,
    source: { kind: "osm", namespace: "osm-fixture", revision: "r1", licence: "ODbL-1.0" },
  };
  const overtureConfig: PipelineConfig = {
    ...config,
    source: {
      kind: "overture",
      namespace: "overture-fixture",
      revision: "r1",
      licence: "ODbL-1.0",
    },
  };
  return { input, neighbor, sharedFootprint, osmConfig, overtureConfig };
}

function reciprocalFixture() {
  const { neighbor, sharedFootprint, osmConfig, overtureConfig } = reciprocalSources();
  const reciprocalOptions = {
    secondarySources: [{ source: sharedFootprint, config: overtureConfig }],
    autoResolveReciprocalConflation: true,
    failOnUnresolvedConflation: true,
  };
  const duplicate = buildWorldPackage(sharedFootprint, overtureConfig).package.world.buildings[0]!;
  const automatic = buildWorldPackage(sharedFootprint, osmConfig, reciprocalOptions);
  const winner = automatic.package.world.buildings[0]!;
  const buildEdited = (patch: WorldOverride["patch"], failOnUnresolvedConflation = true) =>
    buildWorldPackage(sharedFootprint, osmConfig, {
      ...reciprocalOptions,
      failOnUnresolvedConflation,
      overrides: {
        schemaVersion: "1.0",
        overrides: [{ localId: "test-edit", revision: 1, reason: "fixture", patch }],
      },
    });
  return { automatic, winner, duplicate, destination: neighbor!.geometry, buildEdited };
}

test("auto-resolves identical cross-provider buildings without overrides", () => {
  const { automatic, winner, duplicate } = reciprocalFixture();
  expect(automatic.package.world.buildings).toHaveLength(1);
  expect(winner.provenance.source).toBe("osm");
  expect(automatic.report.conflation).toEqual({
    resolved: [
      {
        primaryBuildingId: winner.localId,
        duplicateBuildingId: duplicate.localId,
        reason: "auto-reciprocal-polygon-iou",
      },
    ],
    unresolved: [],
    passesQualityGate: true,
  });
});

for (const target of ["winner", "duplicate"] as const) {
  test(`keeps both source buildings when the ${target} moves away`, () => {
    const pair = reciprocalFixture();
    const { winner, duplicate } = pair;
    const move = {
      operation: "replace_building_geometry" as const,
      featureId: pair[target].localId,
      geometry: pair.destination,
    };
    const moved = pair.buildEdited(move);
    expect(moved.package.world.buildings).toEqual([winner, duplicate]);
    expect(moved.package.overrides?.overrides[0]?.patch).toEqual(move);
    expect(moved.report.conflation).toEqual({
      resolved: [],
      unresolved: [],
      passesQualityGate: true,
    });
  });

  test(`reviews the effective overlap when the ${target} becomes taller`, () => {
    const pair = reciprocalFixture();
    const { winner, duplicate } = pair;
    const raise = {
      operation: "patch_building" as const,
      featureId: pair[target].localId,
      patch: { wallHeight: 25 },
    };
    const raised = pair.buildEdited(raise, false);
    expect(raised.package.world.buildings).toEqual([winner, duplicate]);
    expect(raised.package.overrides?.overrides[0]?.patch).toEqual(raise);
    expect(raised.report.conflation).toEqual({
      resolved: [],
      unresolved: [expect.objectContaining({ buildingIds: [winner.localId, duplicate.localId] })],
      passesQualityGate: false,
    });
    const opened = parseWorldPackage(JSON.stringify(raised.package));
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.errorCode);
    const edited = opened.world.buildings.find(({ localId }) => localId === raise.featureId);
    expect(edited?.wallHeight).toBe(25);
    expect(() => pair.buildEdited(raise)).toThrow("PIPELINE_CONFLATION_UNRESOLVED");
  });
}

test("rejects an override left without a target by automatic suppression", () => {
  const { duplicate, buildEdited } = reciprocalFixture();
  expect(() =>
    buildEdited({ operation: "patch_building", featureId: duplicate.localId, patch: {} }),
  ).toThrow("PIPELINE_OVERRIDE_FAILED:OVERRIDE_TARGET_NOT_FOUND");
});

test("never auto-suppresses secondary buildings carrying surviving parts across Overture or Open Buildings", () => {
  const mainCoords: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  const wingCoords: [number, number][] = [
    [10, 0],
    [12, 0],
    [12, 4],
    [10, 4],
  ];
  const shiftCoords = (coords: [number, number][], dx: number): [number, number][] =>
    coords.map(([x, z]) => [x + dx, z]);

  const osmWorld = world("osm-winged-primary", "osm-main", "osm");
  osmWorld.buildings = [
    { ...polyBuilding("osm-main", mainCoords, [], "osm"), baseElevation: 0, wallHeight: 10 },
    {
      ...polyBuilding("osm-gob-main", shiftCoords(mainCoords, 50), [], "osm"),
      baseElevation: 0,
      wallHeight: 10,
    },
  ];
  const ovWinged = {
    ...polyBuilding("ov-winged", mainCoords, [], "overture"),
    baseElevation: 0,
    wallHeight: 10,
    parts: [
      {
        localId: "ov-part-main",
        geometry: polyBuilding("p1", mainCoords).geometry,
        baseElevation: 0,
        wallHeight: 10,
        roofType: "unknown" as const,
        provenance: { source: "overture" as const, quality: "source_only" as const },
        attributes: {
          wallHeight: { source: "overture" as const, quality: "source_only" as const },
        },
      },
      {
        localId: "ov-part-wing",
        geometry: polyBuilding("p2", wingCoords).geometry,
        baseElevation: 0,
        wallHeight: 10,
        roofType: "unknown" as const,
        provenance: { source: "overture" as const, quality: "source_only" as const },
        attributes: {
          wallHeight: { source: "overture" as const, quality: "source_only" as const },
        },
      },
    ],
  };
  const gobWinged = {
    ...polyBuilding("gob-winged", shiftCoords(mainCoords, 50), [], "open_buildings"),
    baseElevation: 0,
    wallHeight: 10,
    parts: [
      {
        localId: "gob-part-main",
        geometry: polyBuilding("gp1", shiftCoords(mainCoords, 50)).geometry,
        baseElevation: 0,
        wallHeight: 10,
        roofType: "unknown" as const,
        provenance: { source: "open_buildings" as const, quality: "source_only" as const },
        attributes: {
          wallHeight: { source: "open_buildings" as const, quality: "source_only" as const },
        },
      },
      {
        localId: "gob-part-wing",
        geometry: polyBuilding("gp2", shiftCoords(wingCoords, 50)).geometry,
        baseElevation: 0,
        wallHeight: 10,
        roofType: "unknown" as const,
        provenance: { source: "open_buildings" as const, quality: "source_only" as const },
        attributes: {
          wallHeight: { source: "open_buildings" as const, quality: "source_only" as const },
        },
      },
    ],
  };

  const result = conflateWorlds(
    [
      osmWorld,
      { ...world("ov-src", "ov-winged", "overture"), buildings: [ovWinged] },
      { ...world("gob-src", "gob-winged", "open_buildings"), buildings: [gobWinged] },
    ],
    [],
    { autoResolveReciprocal: true },
  );

  expect(result.report.resolved).toEqual([]);
  expect(result.world.buildings.map((b) => b.localId)).toEqual([
    "osm-main",
    "osm-gob-main",
    "ov-winged",
    "gob-winged",
  ]);
  expect(result.report.unresolved).toEqual([
    expect.objectContaining({
      buildingIds: ["osm-main", "ov-winged"],
      reason: "surviving-parts-overlap-review",
    }),
    expect.objectContaining({
      buildingIds: ["osm-gob-main", "gob-winged"],
      reason: "surviving-parts-overlap-review",
    }),
  ]);
});

test("conflateWorlds rejects explicit suppress targeting a building that still carries parts", () => {
  const mainCoords: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  const wingCoords: [number, number][] = [
    [10, 2],
    [14, 2],
    [14, 8],
    [10, 8],
  ];
  const osmWorld = world("osm-src", "osm-primary", "osm");
  osmWorld.buildings = [
    { ...polyBuilding("osm-primary", mainCoords, [], "osm"), baseElevation: 0, wallHeight: 10 },
  ];
  const ovWinged = {
    ...polyBuilding("ov-winged", mainCoords, [], "overture"),
    baseElevation: 0,
    wallHeight: 10,
    parts: [
      {
        localId: "ov-part-main",
        geometry: polyBuilding("p1", mainCoords).geometry,
        baseElevation: 0,
        wallHeight: 10,
        roofType: "unknown" as const,
        provenance: { source: "overture" as const, quality: "source_only" as const },
        attributes: {
          wallHeight: { source: "overture" as const, quality: "source_only" as const },
        },
      },
      {
        localId: "ov-part-wing",
        geometry: polyBuilding("p2", wingCoords).geometry,
        baseElevation: 0,
        wallHeight: 10,
        roofType: "unknown" as const,
        provenance: { source: "overture" as const, quality: "source_only" as const },
        attributes: {
          wallHeight: { source: "overture" as const, quality: "source_only" as const },
        },
      },
    ],
  };

  for (const allowNonOverlapping of [false, true]) {
    expect(() =>
      conflateWorlds(
        [osmWorld, { ...world("ov-src", "ov-winged", "overture"), buildings: [ovWinged] }],
        [
          {
            primaryBuildingId: "osm-primary",
            duplicateBuildingId: "ov-winged",
            action: "suppress",
            ...(allowNonOverlapping ? { allowNonOverlapping: true } : {}),
            reason: "cannot silently suppress building carrying projecting wing part",
          },
        ],
      ),
    ).toThrow("CONFLATE_SUPPRESSED_BUILDING_HAS_PARTS:ov-winged:ov-part-main,ov-part-wing");
  }
});

test("autoResolveReciprocal refuses to auto-suppress a duplicate that has an unresolved same-source overlap", () => {
  const rect = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ];
  const mk = (
    id: string,
    coords: [number, number][],
    source: Building["provenance"]["source"],
  ): Building => ({
    ...polyBuilding(id, coords, [], source),
    baseElevation: 0,
    wallHeight: 10,
  });

  const osmWorld = {
    ...world("osm-src", "osm-a", "osm"),
    buildings: [mk("osm-a", rect(0, 0, 10, 10), "osm")],
  };
  const ovB = mk("ov-b", rect(0.5, 0, 10.5, 10), "overture");
  const ovC = mk("ov-c", rect(10.25, 0, 12, 10), "overture");

  const withSameSourcePartner = conflateWorlds(
    [osmWorld, { ...world("ov-src", "ov-b", "overture"), buildings: [ovB, ovC] }],
    [],
    { autoResolveReciprocal: true },
  );
  expect(withSameSourcePartner.report.resolved).toEqual([]);
  expect(withSameSourcePartner.world.buildings.map((b) => b.localId)).toEqual([
    "osm-a",
    "ov-b",
    "ov-c",
  ]);
  expect(withSameSourcePartner.report.unresolved).toEqual([
    expect.objectContaining({
      buildingIds: ["osm-a", "ov-b"],
      reason: "same-source-partner-overlap-review",
    }),
    expect.objectContaining({
      buildingIds: ["ov-b", "ov-c"],
      reason: "same-source-overlap-review",
    }),
  ]);

  const withoutSameSourcePartner = conflateWorlds(
    [osmWorld, { ...world("ov-src", "ov-b", "overture"), buildings: [ovB] }],
    [],
    { autoResolveReciprocal: true },
  );
  expect(withoutSameSourcePartner.report.resolved).toEqual([
    {
      primaryBuildingId: "osm-a",
      duplicateBuildingId: "ov-b",
      reason: "auto-reciprocal-polygon-iou",
    },
  ]);
  expect(withoutSameSourcePartner.report.unresolved).toEqual([]);
});

function effectivePartnerFixture() {
  const { input, osmConfig, overtureConfig } = reciprocalSources();
  const main = { ...input, features: [structuredClone(input.features[0]!)] };
  const shifted = input.features[0]!.geometry;
  if (shifted?.type !== "Polygon") throw new Error("Expected a polygon fixture");
  const ring = shifted.coordinates[0]!;
  const offset = (ring[1]![0]! - ring[0]![0]!) * 0.05;
  for (const point of ring) point[0] = point[0]! + offset;

  const secondarySources = [{ source: input, config: overtureConfig }];
  const base = buildWorldPackage(main, osmConfig, { secondarySources }).package.world;
  const [primary, duplicate, third] = base.buildings;
  if (!primary || !duplicate || !third) throw new Error("Expected three source buildings");
  const { minX, maxX, minZ, maxZ } = surfaceBounds(primary.geometry);
  const width = maxX - minX;
  const moveTo = (start: number, end: number) => {
    const left = minX + start * width;
    const right = minX + end * width;
    const geometry = polyBuilding("destination", [
      [left, minZ],
      [right, minZ],
      [right, maxZ],
      [left, maxZ],
    ]).geometry;
    return {
      localId: "move-third",
      revision: 1,
      reason: "fixture",
      patch: {
        operation: "replace_building_geometry" as const,
        featureId: third.localId,
        geometry,
      },
    };
  };
  const build = (overrides: WorldOverride[], failOnUnresolvedConflation = false) =>
    buildWorldPackage(main, osmConfig, {
      secondarySources,
      autoResolveReciprocalConflation: true,
      failOnUnresolvedConflation,
      overrides: { schemaVersion: "1.0", overrides },
    });
  return { primary, duplicate, third, moveTo, build };
}

test("retains a reciprocal duplicate when a moved third building overlaps only that duplicate", () => {
  const { primary, duplicate, third, moveTo, build } = effectivePartnerFixture();
  const move = moveTo(1.025, 1.2);
  const result = build([move]);
  expect(result.package.world.buildings).toEqual([primary, duplicate, third]);
  expect(result.package.overrides?.overrides[0]?.patch).toEqual(move.patch);
  expect(result.report.conflation).toEqual({
    resolved: [],
    unresolved: [
      expect.objectContaining({
        buildingIds: [primary.localId, duplicate.localId],
        reason: "same-source-partner-overlap-review",
      }),
      expect.objectContaining({
        buildingIds: [duplicate.localId, third.localId],
        reason: "same-source-overlap-review",
      }),
    ],
    passesQualityGate: false,
  });
  expect(() => build([move], true)).toThrow("PIPELINE_CONFLATION_UNRESOLVED");
});

test("counts a new cross-provider partner before choosing a reciprocal match", () => {
  const { primary, duplicate, third, moveTo, build } = effectivePartnerFixture();
  const result = build([moveTo(-0.2, 0.025)]);
  expect(result.package.world.buildings).toEqual([primary, duplicate, third]);
  expect(result.report.conflation).toEqual({
    resolved: [],
    unresolved: [
      expect.objectContaining({
        buildingIds: [primary.localId, duplicate.localId],
        reason: "one-to-many-overlap-review",
      }),
      expect.objectContaining({ buildingIds: [primary.localId, third.localId] }),
    ],
    passesQualityGate: false,
  });
});

test("uses final override visibility and persists original survivors after automatic matching", () => {
  const { primary, duplicate, third, moveTo, build } = effectivePartnerFixture();
  const move = moveTo(1.025, 1.2);
  const visibility = (revision: number, hidden: boolean): WorldOverride => ({
    localId: `visibility-${revision}`,
    revision,
    reason: "fixture",
    patch: { operation: "patch_building", featureId: third.localId, patch: { hidden } },
  });
  const result = build([visibility(3, true), visibility(2, false), move], true);
  expect(result.package.world.buildings).toEqual([primary, third]);
  expect(result.report.conflation).toEqual({
    resolved: [
      {
        primaryBuildingId: primary.localId,
        duplicateBuildingId: duplicate.localId,
        reason: "auto-reciprocal-polygon-iou",
      },
    ],
    unresolved: [],
    passesQualityGate: true,
  });
  const opened = parseWorldPackage(JSON.stringify(result.package));
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.errorCode);
  const edited = opened.world.buildings.find(({ localId }) => localId === third.localId);
  expect(edited?.hidden).toBe(true);
  expect(JSON.stringify(edited?.geometry) === JSON.stringify(move.patch.geometry)).toBe(true);
});
