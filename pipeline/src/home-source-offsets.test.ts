import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    properties: { source_record_id: sourceId, primary_dataset: "Synthetic" },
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

test("OSM acquisition publishes offsets, but reports the source byte hash", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "home-source-acquisition-"));
  try {
    const targetPath = path.join(dir, "osm.offsets.json");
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
    const elements = [
      ...nodes,
      { type: "way", id: 10, nodes: [1, 2, 3, 4, 1], tags: { building: "yes" } },
    ];
    const fetchFn = (async () =>
      Response.json({ version: 0.6, elements })) as unknown as typeof fetch;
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

test("the offline GeoJSON conversion command writes only offsets and returns the original byte hash", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "home-source-convert-"));
  const root = path.resolve(import.meta.dir, "../..");
  try {
    const companion = parsePackageGeoreference(
      readFileSync(path.join(root, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
    );
    if (!companion) throw new Error("invalid companion");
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
    const input = path.join(dir, "source.geojson"),
      output = path.join(dir, "source.offsets.json");
    writeFileSync(input, raw);
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [path.join(root, "pipeline/src/encode-home-source.ts"), ...args],
        { encoding: "utf8" },
      );
    const ok = run(input, output);
    expect(ok.status).toBe(0);
    expect(ok.stdout.trim()).toBe("sourceSha256 " + hash(raw));
    const saved = readFileSync(output, "utf8");
    expect(decodeHomeSource(saved, companion.origin)).toBe(raw);
    expect(run(input, input).status).toBe(1);
    expect(readFileSync(input, "utf8")).toBe(raw);
    expect(
      run(path.join(root, "pipeline/data/home-300m/overture-ms-350m.offsets.json"), output).status,
    ).toBe(1);
    writeFileSync(input, "invalid document");
    const bad = run(input, output);
    expect(bad.status).toBe(1);
    expect(bad.stderr.trim()).toBe("HOME_SOURCE_OFFSETS_INVALID");
    expect(readFileSync(output, "utf8")).toBe(saved);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
