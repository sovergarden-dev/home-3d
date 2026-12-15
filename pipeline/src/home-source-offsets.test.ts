import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parsePackageGeoreference } from "../../src/world/packageGeoreference";
import { refreshOsmBuildingsSnapshot } from "./fetch-home-300m-inputs";
import { decodeHomeSource, encodeHomeSource } from "./home-source-offsets";

const origin = { latitude: -1, longitude: 1 };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

test("OSM offsets preserve E7 cells, finer doubles, node key order and source whitespace", () => {
  const nodes = [
    { type: "node", id: 1, lat: origin.latitude - 1e-7, lon: origin.longitude + 2e-7 },
    { id: 2, lon: origin.longitude + Number.EPSILON, type: "node", lat: origin.latitude },
  ];
  for (const indent of [0, 2]) {
    const raw = "\n" + JSON.stringify({ elements: nodes }, null, indent) + "\r\n";
    const stored = encodeHomeSource(raw, origin);
    const local = JSON.parse(stored);
    expect(local.elements[0]).toEqual({ type: "node", id: 1, dLatE7: -1, dLonE7: 2 });
    expect(local.elements[1].dLonE7).toEqual([0, Number.EPSILON]);
    expect(decodeHomeSource(stored, origin)).toBe(raw);
  }
});

test("multipolygon holes and Open Buildings location IDs stay relative, including across cell edges", () => {
  const alphabet = "23456789CFGHJMPQRVWX";
  const sourceId = [4, 9, 10, 0].map((i) => alphabet[i]).join("") + "2222+22";
  const ring = [
    [1, -1],
    [1.001, -1],
    [1, -0.999],
    [1, -1],
  ];
  const feature = {
    type: "Feature",
    properties: { source_record_id: sourceId, primary_dataset: "Synthetic", confidence: 1 },
    geometry: { type: "MultiPolygon", coordinates: [[ring, ring], [ring]] },
  };
  const raw = JSON.stringify({ type: "FeatureCollection", features: [feature] });
  const stored = encodeHomeSource(raw, origin);
  const local = JSON.parse(stored).features[0];
  expect(local.properties.local_record_id).toEqual([1, -1, "2222+22"]);
  expect(local.geometry.offsetsE7[0][1][2]).toEqual([0, 10000]);
  expect(stored.includes(sourceId)).toBe(false);
  expect(decodeHomeSource(stored, origin)).toBe(raw);
});

test("unmarked raw inputs, unsupported layouts and unhandled location fields fail closed", () => {
  expect(() => decodeHomeSource('{"elements":[]}', origin)).toThrow("HOME_SOURCE_OFFSETS_INVALID");
  expect(() => encodeHomeSource('{ "elements": [] }', origin)).toThrow(
    "HOME_SOURCE_LAYOUT_UNSUPPORTED",
  );
  const geometry = { type: "Polygon", coordinates: [], bbox: [0, 0, 1, 1] };
  const feature = { type: "Feature", geometry };
  const raw = JSON.stringify({ type: "FeatureCollection", features: [feature] });
  expect(() => encodeHomeSource(raw, origin)).toThrow("HOME_SOURCE_OFFSETS_INVALID");
  expect(() =>
    encodeHomeSource(
      JSON.stringify({ elements: [{ type: "way", id: 4, nodes: [], center: {} }] }),
      origin,
    ),
  ).toThrow("HOME_SOURCE_OFFSETS_INVALID");
});

function syntheticOsmSnapshot(building: string | number = "yes") {
  const nodes = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ].map(([x, y], i) => ({
    type: "node",
    id: i + 1,
    lon: origin.longitude + x! / 10000,
    lat: origin.latitude + y! / 10000,
  }));
  const way = { type: "way", id: 10, nodes: [1, 2, 3, 4, 1], tags: { building } };
  return { version: 0.6, elements: [...nodes, way] };
}

for (const building of [0, 1]) {
  test(`rejects numeric OSM building tag ${building} during encoding`, () => {
    const raw = JSON.stringify(syntheticOsmSnapshot(building));
    expect(() => encodeHomeSource(raw, origin)).toThrow("HOME_SOURCE_OFFSETS_INVALID");
  });

  test(`rejects numeric OSM building tag ${building} during decoding`, () => {
    const raw = JSON.stringify(syntheticOsmSnapshot());
    const stored = JSON.parse(encodeHomeSource(raw, origin));
    stored.elements.at(-1).tags.building = building;
    expect(() => decodeHomeSource(JSON.stringify(stored), origin)).toThrow(
      "HOME_SOURCE_OFFSETS_INVALID",
    );
  });
}

test("OSM offsets reject location-bearing licence text in both directions", () => {
  const raw = JSON.stringify({ ...syntheticOsmSnapshot(), licence: "ODbL-1.0" });
  const stored = encodeHomeSource(raw, origin);
  expect(decodeHomeSource(stored, origin)).toBe(raw);
  const invalidLicence = "latE7-" + origin.latitude * 1e7 + "-lonE7-" + origin.longitude * 1e7;
  expect(() => encodeHomeSource(raw.replace("ODbL-1.0", invalidLicence), origin)).toThrow(
    "HOME_SOURCE_OFFSETS_INVALID",
  );
  expect(() => decodeHomeSource(stored.replace("ODbL-1.0", invalidLicence), origin)).toThrow(
    "HOME_SOURCE_OFFSETS_INVALID",
  );
});

test("OSM acquisition publishes offsets, but reports the source byte hash", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "home-source-acquisition-"));
  try {
    const targetPath = path.join(dir, "osm.offsets.json");
    const fetchFn = (async () => Response.json(syntheticOsmSnapshot())) as typeof fetch;
    const result = await refreshOsmBuildingsSnapshot({ targetPath, origin, fetchFn });
    const stored = readFileSync(targetPath, "utf8");
    expect(JSON.parse(stored).elements[0].dLonE7).toBe(0);
    expect(hash(decodeHomeSource(stored, origin))).toBe(result.sha256);
    expect(hash(stored)).not.toBe(result.sha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the three committed offset snapshots reconstruct the pinned source bytes offline", () => {
  const root = path.resolve(import.meta.dir, "../..");
  const companion = parsePackageGeoreference(
    readFileSync(path.join(root, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
  );
  if (!companion) throw new Error("invalid companion");
  const dir = path.join(root, "pipeline/data/home-300m");
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
  for (const [name, key] of [
    ["osm-buildings", "osmBuildingsSha256"],
    ["overture-ms", "overtureMsSha256"],
    ["open-buildings", "openBuildingsSha256"],
  ] as const) {
    const stored = readFileSync(path.join(dir, name + "-350m.offsets.json"), "utf8");
    expect(/"(?:lat|lon|coordinates|bbox|origin|source_record_id)"\s*:/.test(stored)).toBe(false);
    expect(/[23456789CFGHJMPQRVWX]{8}\+[23456789CFGHJMPQRVWX]{2}/.test(stored)).toBe(false);
    expect(hash(decodeHomeSource(stored, companion.origin))).toBe(manifest.inputs[key]);
  }
});

test("boundary coordinates and a folded point just past a degree cell round-trip exactly", () => {
  const poles = [
    { latitude: 90 - 1 / 100_000, longitude: 180 },
    { latitude: -90 + 1 / 100_000, longitude: -180 },
    { latitude: 2 - 1 / 100_000, longitude: 3 + 1 / 100_000 },
  ];
  for (const anchor of poles) {
    for (const [lon, lat] of [
      [-180, -90],
      [180, 90],
      [anchor.longitude, anchor.latitude],
    ] as const) {
      const raw = JSON.stringify({ elements: [{ type: "node", id: 1, lon, lat }] });
      expect(decodeHomeSource(encodeHomeSource(raw, anchor), anchor)).toBe(raw);
    }
  }
});

test("rejects ambiguous cells, malformed residuals and Plus Codes outside the world grid", () => {
  const osm = JSON.parse(
    encodeHomeSource(
      JSON.stringify({
        elements: [{ id: 1, type: "node", lat: origin.latitude, lon: origin.longitude }],
      }),
      origin,
    ),
  );
  for (const v of [
    [0, 0],
    [0, 0.505 / 10_000_000],
    [0, -0.505 / 10_000_000],
    [0, 1],
    [0],
    [0, 1, 2],
    Number.MAX_SAFE_INTEGER,
  ]) {
    osm.elements[0].dLonE7 = v;
    expect(() => decodeHomeSource(JSON.stringify(osm), origin)).toThrow(
      "HOME_SOURCE_OFFSETS_INVALID",
    );
  }
  const suffix = "2".repeat(4) + "+" + "2".repeat(2);
  const id = "2".repeat(4) + suffix;
  const raw = JSON.stringify({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { source_record_id: id },
        geometry: { type: "Polygon", coordinates: [] },
      },
    ],
  });
  const stored = JSON.parse(encodeHomeSource(raw, origin));
  for (const [row, col] of [
    [-91, 0],
    [180, 0],
    [0, -361],
    [0, 360],
  ]) {
    stored.features[0].properties.local_record_id = [row, col, suffix];
    expect(() => decodeHomeSource(JSON.stringify(stored), origin)).toThrow(
      "HOME_SOURCE_OFFSETS_INVALID",
    );
  }
});

test("rejects nested metadata, free-form relation members and unsanitized feature identifiers", () => {
  const node = { type: "node", id: 1, lon: origin.longitude, lat: origin.latitude };
  const way = { type: "way", id: 3, nodes: [1] };
  const member = { type: "way", ref: 3, role: "outer" };
  const relation = { type: "relation", id: 4, members: [member] };
  const geometry = { type: "Polygon", coordinates: [] };
  const feature = { type: "Feature", properties: {}, geometry };
  for (const doc of [
    { source: { name: "nested" }, elements: [node] },
    { elements: [{ ...node, id: { x: 1 } }] },
    { elements: [{ ...way, nodes: [{ id: 1 }] }] },
    { elements: [{ ...relation, members: [{ ...member, ref: "3" }] }] },
    { elements: [{ ...relation, members: [{ ...member, role: "unexpected" }] }] },
    { elements: [{ ...relation, independentOuterWayIds: [{ id: 3 }] }] },
    { type: "FeatureCollection", release: { value: "nested" }, features: [] },
    { type: "FeatureCollection", features: [{ ...feature, type: "Point" }] },
    { type: "FeatureCollection", features: [{ ...feature, id: { id: 1 } }] },
    {
      type: "FeatureCollection",
      features: [{ ...feature, id: "2".repeat(8) + "+" + "2".repeat(2) }],
    },
    {
      type: "FeatureCollection",
      features: [{ ...feature, properties: { building: "free form 123" } }],
    },
    { type: "FeatureCollection", features: [{ ...feature, properties: { extra: { x: 2 } } }] },
  ])
    expect(() => encodeHomeSource(JSON.stringify(doc), origin)).toThrow(
      "HOME_SOURCE_OFFSETS_INVALID",
    );
});

const runConversion = (input: string, output: string) =>
  spawnSync(
    process.execPath,
    [path.join(import.meta.dir, "encode-home-source.ts"), input, output],
    {
      encoding: "utf8",
    },
  );

function withConversionFixture(check: (dir: string, raw: string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "home-source-convert-"));
  try {
    const raw =
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "synthetic-shape",
            properties: { building: "yes" },
            geometry: {
              type: "Polygon",
              coordinates: [
                Array.from({ length: 4 }, (_, index) => [
                  origin.longitude + Number(index === 1) / 100,
                  origin.latitude + Number(index === 2) / 100,
                ]),
              ],
            },
          },
        ],
      }) + "\n";
    check(dir, raw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const viaAlias of [false, true]) {
  test(`conversion preserves its raw input ${viaAlias ? "through a directory alias" : "at the same path"}`, () => {
    withConversionFixture((dir, raw) => {
      const sourceDir = path.join(dir, "source");
      mkdirSync(sourceDir);
      const input = path.join(sourceDir, "raw.offsets.json");
      writeFileSync(input, raw);
      const original = readFileSync(input);
      const control = runConversion(input, path.join(dir, "converted.offsets.json"));
      expect(control.status).toBe(0);
      expect(control.stdout.trim()).toBe("sourceSha256 " + hash(raw));

      let output = input;
      if (viaAlias) {
        const alias = path.join(dir, "alias");
        symlinkSync(sourceDir, alias, process.platform === "win32" ? "junction" : "dir");
        output = path.join(alias, path.basename(input));
        expect(readFileSync(output)).toEqual(original);
      }
      const rejected = runConversion(input, output);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr.trim()).toBe("HOME_SOURCE_OUTPUT_INVALID");
      expect(readFileSync(input)).toEqual(original);
    });
  });
}

test("conversion rejects a distinct output with the wrong suffix", () => {
  withConversionFixture((dir, raw) => {
    const input = path.join(dir, "source.geojson");
    writeFileSync(input, raw);
    const rejected = runConversion(input, path.join(dir, "other.geojson"));
    expect(rejected.status).toBe(1);
    expect(rejected.stderr.trim()).toBe("HOME_SOURCE_OUTPUT_INVALID");
    expect(readFileSync(input, "utf8")).toBe(raw);
  });
});

test("conversion rejects repository input before decoding it", () => {
  withConversionFixture((dir, raw) => {
    const input = path.resolve(import.meta.dir, "../data/home-300m/overture-ms-350m.offsets.json");
    const output = path.join(dir, "existing.offsets.json");
    const previous = encodeHomeSource(raw, origin);
    writeFileSync(output, previous);
    const rejected = runConversion(input, output);
    expect(rejected.status).toBe(1);
    expect(rejected.stderr.trim()).toBe("HOME_SOURCE_INPUT_MUST_BE_EXTERNAL");
    expect(readFileSync(output, "utf8")).toBe(previous);
  });
});

test("the offline GeoJSON conversion command writes only offsets and returns the original byte hash", () => {
  withConversionFixture((dir, raw) => {
    const root = path.resolve(import.meta.dir, "../..");
    const companion = parsePackageGeoreference(
      readFileSync(path.join(root, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    );
    if (!companion) throw new Error("invalid companion");
    const input = path.join(dir, "source.geojson");
    const output = path.join(dir, "source.offsets.json");
    writeFileSync(input, raw);
    const ok = runConversion(input, output);
    expect(ok.status).toBe(0);
    expect(ok.stdout.trim()).toBe("sourceSha256 " + hash(raw));
    const saved = readFileSync(output, "utf8");
    expect(decodeHomeSource(saved, companion.origin)).toBe(raw);
    expect(runConversion(input, input).status).toBe(1);
    expect(readFileSync(input, "utf8")).toBe(raw);
    writeFileSync(input, "invalid document");
    const bad = runConversion(input, output);
    expect(bad.status).toBe(1);
    expect(bad.stderr.trim()).toBe("HOME_SOURCE_OFFSETS_INVALID");
    expect(readFileSync(output, "utf8")).toBe(saved);
  });
});

test("provider identifiers and build fixture IDs retain their exact spelling through offsets", () => {
  withConversionFixture((_dir, raw) => {
    const feature = JSON.parse(raw).features[0];
    const compact = hash("synthetic-shape").slice(0, 32);
    const uuid = [
      compact.slice(0, 8),
      compact.slice(8, 12),
      compact.slice(12, 16),
      compact.slice(16, 20),
      compact.slice(20),
    ].join("-");
    const ids = [
      42,
      "42",
      "node/42",
      "way/42",
      "relation/42",
      compact,
      uuid,
      "synthetic-shape",
      "dup-0",
      "gob-part-0",
      "ms-precision-a",
    ];
    for (const licence of ["ODbL-1.0", "CC-BY-4.0", "CC0-1.0"]) {
      const source = JSON.stringify({
        type: "FeatureCollection",
        licence,
        features: ids.map((id) => ({ ...feature, id })),
      });
      const stored = encodeHomeSource(source, origin);
      expect(JSON.parse(stored).features.map((item: { id: string | number }) => item.id)).toEqual(
        ids,
      );
      expect(hash(decodeHomeSource(stored, origin))).toBe(hash(source));
    }
  });
});

test("rejects numeric category and parent fields before publishing provider offsets", () => {
  withConversionFixture((dir, raw) => {
    const input = path.join(dir, "source.geojson");
    const output = path.join(dir, "source.offsets.json");
    const valid = encodeHomeSource(raw, origin);
    writeFileSync(output, valid);
    for (const field of [
      "type",
      "building",
      "building:part",
      "roof:shape",
      "roof",
      "building:parent",
    ]) {
      for (const value of [origin.latitude, String(origin.longitude + 0.25)]) {
        const source = JSON.parse(raw);
        source.features[0].properties[field] = value;
        expect(() => encodeHomeSource(JSON.stringify(source), origin)).toThrow(
          "HOME_SOURCE_OFFSETS_INVALID",
        );
        const altered = JSON.parse(valid);
        altered.features[0].properties[field] = value;
        expect(() => decodeHomeSource(JSON.stringify(altered), origin)).toThrow(
          "HOME_SOURCE_OFFSETS_INVALID",
        );
        if (field === "type") {
          writeFileSync(input, JSON.stringify(source));
          const rejected = runConversion(input, output);
          expect(rejected.status).toBe(1);
          expect(rejected.stderr.trim()).toBe("HOME_SOURCE_OFFSETS_INVALID");
          expect(readFileSync(output, "utf8") === valid).toBe(true);
        }
      }
    }
  });
});

test("conversion rejects location-bearing IDs and licences before replacing a provider snapshot", () => {
  withConversionFixture((dir, raw) => {
    const input = path.join(dir, "source.geojson");
    const output = path.join(dir, "source.offsets.json");
    const convert = (id: string, licence?: string) => {
      const source = JSON.parse(raw);
      source.features[0].id = id;
      source.licence = licence;
      writeFileSync(input, JSON.stringify(source) + "\n");
      return runConversion(input, output);
    };
    expect(convert("way/42").status).toBe(0);
    const previous = readFileSync(output, "utf8");
    expect(JSON.parse(previous).features[0].id).toBe("way/42");
    const latitude = Math.abs(origin.latitude).toFixed(6).replace(".", "_");
    const longitude = Math.abs(origin.longitude).toFixed(6).replace(".", "_");
    const hemisphereId = `${origin.latitude < 0 ? "S" : "N"}${latitude}_${origin.longitude < 0 ? "W" : "E"}${longitude}`;
    const labelledLicence = `latE7-${Math.round(origin.latitude * 1e7)}-lonE7-${Math.round(origin.longitude * 1e7)}`;
    const validOffsets = encodeHomeSource(raw, origin);
    for (const [id, licence] of [
      [`lat_${origin.latitude * 1e7}_lon_${origin.longitude * 1e7}`, undefined],
      [`feature_${origin.latitude * 1e7}_${origin.longitude * 1e7}`, undefined],
      [`latitudeE7_${origin.latitude * 1e7}`, undefined],
      [hemisphereId, undefined],
      [["synthetic", "street", "name", 123].join("-"), undefined],
      ["way/42", labelledLicence],
    ] as const) {
      const rejected = convert(id, licence);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr.trim()).toBe("HOME_SOURCE_OFFSETS_INVALID");
      expect(readFileSync(output, "utf8") === previous).toBe(true);
      const altered = JSON.parse(validOffsets);
      altered.features[0].id = id;
      altered.licence = licence;
      expect(() => decodeHomeSource(JSON.stringify(altered), origin)).toThrow(
        "HOME_SOURCE_OFFSETS_INVALID",
      );
    }
  });
});
