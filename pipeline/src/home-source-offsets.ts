// Storage codec for sanitized home source snapshots. No projection or origin is stored.
import type { GeodeticPoint } from "../../src/geo/enu";

const FORMAT = "g1-offsets-v1";
const SCALE = 10_000_000;
const OLC = "23456789CFGHJMPQRVWX";
const CODE_TAIL = /^[23456789CFGHJMPQRVWX]{4}\+[23456789CFGHJMPQRVWX]{2,7}$/;
type RecordValue = Record<string, unknown>;

function invalid(): never {
  throw new Error("HOME_SOURCE_OFFSETS_INVALID");
}

function record(value: unknown): RecordValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as RecordValue;
}

function parse(text: string): RecordValue {
  try {
    return record(JSON.parse(text));
  } catch {
    return invalid(); // Parser diagnostics may contain source bytes.
  }
}

function onlyKeys(value: RecordValue, keys: readonly string[]) {
  if (Object.keys(value).some((key) => !keys.includes(key))) invalid();
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid();
}

// Most sources are on the E7 grid. An exact residual preserves finer source doubles.
function ordinate(value: unknown, base: number, limit: number, encode: boolean) {
  const anchor = Math.round(base * SCALE);
  if (encode) {
    if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > limit) invalid();
    const cell = Math.round(value * SCALE);
    const residual = value - cell / SCALE;
    return residual === 0 ? cell - anchor : [cell - anchor, residual];
  }
  const [delta, residual] = Array.isArray(value) ? value : [value, 0];
  if (
    (Array.isArray(value) && value.length !== 2) ||
    !Number.isSafeInteger(delta) ||
    typeof residual !== "number" ||
    !Number.isFinite(residual) ||
    Math.abs(residual) > 0.51 / SCALE
  )
    invalid();
  const absolute = (anchor + delta) / SCALE + residual;
  const cell = Math.round(absolute * SCALE);
  if (
    Math.abs(absolute) > limit ||
    cell - anchor !== delta ||
    absolute - cell / SCALE !== residual ||
    (Array.isArray(value) && residual === 0)
  )
    invalid();
  return absolute;
}

// Open Buildings source IDs are full Plus Codes. The first four digits identify
// the one-degree cell; store its row/column relative to G1 and only the suffix.
function recordId(value: unknown, origin: GeodeticPoint, encode: boolean) {
  const originRow = Math.floor(origin.latitude + 90);
  const originColumn = Math.floor(origin.longitude + 180);
  if (encode) {
    if (typeof value !== "string" || !CODE_TAIL.test(value.slice(4))) invalid();
    const digits = [...value.slice(0, 4)].map((c) => OLC.indexOf(c));
    if (digits.length !== 4 || digits.some((n) => n < 0) || digits[0]! >= 9 || digits[1]! >= 18)
      invalid();
    return [
      digits[0]! * 20 + digits[2]! - originRow,
      digits[1]! * 20 + digits[3]! - originColumn,
      value.slice(4),
    ];
  }
  if (!Array.isArray(value) || value.length !== 3) invalid();
  const [dy, dx, tail] = value;
  if (
    !Number.isInteger(dy) ||
    !Number.isInteger(dx) ||
    typeof tail !== "string" ||
    !CODE_TAIL.test(tail)
  )
    invalid();
  const row = originRow + dy;
  const column = originColumn + dx;
  if (row < 0 || row >= 180 || column < 0 || column >= 360) invalid();
  return (
    OLC[Math.floor(row / 20)]! +
    OLC[Math.floor(column / 20)]! +
    OLC[row % 20]! +
    OLC[column % 20]! +
    tail
  );
}

function remap(
  value: RecordValue,
  fields: ReadonlyArray<[from: string, to: string, convert: (v: unknown) => unknown]>,
): RecordValue {
  for (const [from, to] of fields) {
    if (!Object.hasOwn(value, from) || Object.hasOwn(value, to)) invalid();
  }
  // Replace keys in position: legacy node order is part of the pinned source bytes.
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      const field = fields.find(([from]) => from === key);
      return field ? [field[1], field[2](v)] : [key, v];
    }),
  );
}

export const HOME_OSM_BUILDING_TAGS: ReadonlySet<string> = new Set([
  "type",
  "building",
  "building:part",
  "building:levels",
  "building:height",
  "building:min_height",
  "building:min_level",
  "min_level",
  "building:parent",
  "levels",
  "height",
  "min_height",
  "roof:shape",
  "roof",
  "roof:height",
  "roof:levels",
  "layer",
  "ele",
]);

const featureProperties = new Set([...HOME_OSM_BUILDING_TAGS, "primary_dataset", "confidence"]);

function validateProperties(props: RecordValue, locationId?: string) {
  const allowed = locationId ? featureProperties : HOME_OSM_BUILDING_TAGS;
  for (const [key, value] of Object.entries(props)) {
    if (key === locationId) continue;
    if (!allowed.has(key)) invalid();
    if (key === "primary_dataset") {
      if (typeof value !== "string" || !/^[A-Za-z]+(?: [A-Za-z]+)*$/.test(value)) invalid();
    } else if (key === "confidence") {
      const numericString =
        typeof value === "string" &&
        /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) &&
        Number.isFinite(Number(value));
      if (!numericString && (typeof value !== "number" || !Number.isFinite(value))) invalid();
    } else if (key === "building:parent") {
      if (
        typeof value !== "string" ||
        !(locationId ? isSafeFeatureId(value) : /^(?:way|relation)\/[1-9]\d{0,14}$/.test(value))
      )
        invalid();
    } else if (
      key === "building" ||
      key === "building:part" ||
      key === "roof" ||
      key === "roof:shape" ||
      key === "type"
    ) {
      if (typeof value !== "string" || !/^[a-zA-Z][a-zA-Z_-]*$/.test(value)) invalid();
    } else if (locationId !== undefined && typeof value === "number") {
      if (!Number.isFinite(value)) invalid();
    } else if (
      typeof value !== "string" ||
      !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:\s*(?:m|ft))?$/.test(value)
    ) {
      invalid();
    }
  }
}

function positiveId(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isSafeFeatureId(value: unknown): boolean {
  if (positiveId(value)) return true;
  if (typeof value !== "string") return false;
  const numeric = /^(?:(?:way|relation|node)\/)?([1-9]\d{0,15})$/.exec(value);
  if (numeric) return positiveId(Number(numeric[1]));
  if (/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) return true;
  return (
    value === "synthetic-shape" ||
    /^(?:dup|gob-part)-\d{1,6}$/.test(value) ||
    /^ms-precision-[a-z]$/.test(value) ||
    /^(?:ov|gob)-(?:parent|wing|low-conf|winged-(?:parent|part-(?:main|wing))|proj-host-(?:parent|part-(?:base|proj)))$/.test(
      value,
    )
  );
}

function isSnapshotLicence(value: unknown): boolean {
  return value === "ODbL-1.0" || value === "CC-BY-4.0" || value === "CC0-1.0";
}

function optionalField(doc: RecordValue, key: string, accepts: (value: unknown) => boolean) {
  if (Object.hasOwn(doc, key) && !accepts(doc[key])) invalid();
}

function transform(doc: RecordValue, origin: GeodeticPoint, encode: boolean) {
  if (
    !Number.isFinite(origin.longitude) ||
    Math.abs(origin.longitude) > 180 ||
    !Number.isFinite(origin.latitude) ||
    Math.abs(origin.latitude) >= 90
  )
    invalid();
  const x = (v: unknown) => ordinate(v, origin.longitude, 180, encode);
  const y = (v: unknown) => ordinate(v, origin.latitude, 90, encode);
  const field = (
    raw: string,
    local: string,
    convert: (v: unknown) => unknown,
  ): [string, string, typeof convert] => (encode ? [raw, local, convert] : [local, raw, convert]);
  if (Array.isArray(doc["elements"])) {
    onlyKeys(doc, ["version", "source", "licence", "fetchedAt", "attribution", "elements"]);
    optionalField(doc, "version", (v) => typeof v === "number" && Number.isFinite(v));
    optionalField(
      doc,
      "source",
      (v) =>
        typeof v === "string" &&
        /^[A-Za-z][A-Za-z ]+(?: v[0-9]+(?:\.[0-9]+)?(?: map\.json)?)?$/.test(v),
    );
    optionalField(doc, "licence", isSnapshotLicence);
    optionalField(doc, "attribution", (v) => v === "© OpenStreetMap contributors (ODbL 1.0)");
    optionalField(
      doc,
      "fetchedAt",
      (v) =>
        typeof v === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v),
    );
    doc["elements"] = doc["elements"].map((e: unknown) => {
      const element = record(e);
      if (!positiveId(element["id"])) invalid();
      if (element["type"] === "node") {
        onlyKeys(element, ["type", "id", encode ? "lon" : "dLonE7", encode ? "lat" : "dLatE7"]);
        return remap(element, [field("lon", "dLonE7", x), field("lat", "dLatE7", y)]);
      }
      if (element["type"] === "way") {
        onlyKeys(element, ["type", "id", "nodes", "tags"]);
        if (!list(element["nodes"]).every(positiveId)) invalid();
      } else if (element["type"] === "relation") {
        onlyKeys(element, ["type", "id", "members", "tags", "independentOuterWayIds"]);
        for (const value of list(element["members"])) {
          const member = record(value);
          onlyKeys(member, ["type", "ref", "role"]);
          if (member["type"] !== "way" || !positiveId(member["ref"])) invalid();
          optionalField(member, "role", (v) => v === "" || v === "outer" || v === "inner");
        }
        optionalField(
          element,
          "independentOuterWayIds",
          (v) => Array.isArray(v) && v.every(positiveId),
        );
      } else invalid();
      if (Object.hasOwn(element, "tags")) validateProperties(record(element["tags"]));
      return element;
    });
  } else if (doc["type"] === "FeatureCollection") {
    onlyKeys(doc, ["type", "release", "licence", "minConfidence", "features"]);
    optionalField(
      doc,
      "release",
      (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}\.\d+$/.test(v),
    );
    optionalField(doc, "licence", isSnapshotLicence);
    optionalField(doc, "minConfidence", (v) => typeof v === "number" && Number.isFinite(v));
    const coords = (v: unknown, depth: number): unknown => {
      const array = list(v);
      if (depth > 0) return array.map((item) => coords(item, depth - 1));
      if (array.length !== 2) invalid();
      return [x(array[0]), y(array[1])];
    };
    for (const f of list(doc["features"])) {
      const feature = record(f);
      onlyKeys(feature, ["type", "id", "properties", "geometry"]);
      if (feature["type"] !== "Feature") invalid();
      optionalField(feature, "id", isSafeFeatureId);
      const geometry = record(feature["geometry"]);
      onlyKeys(geometry, ["type", encode ? "coordinates" : "offsetsE7"]);
      const depth =
        geometry["type"] === "Polygon" ? 2 : geometry["type"] === "MultiPolygon" ? 3 : invalid();
      feature["geometry"] = remap(geometry, [
        field("coordinates", "offsetsE7", (v) => coords(v, depth)),
      ]);
      if (Object.hasOwn(feature, "properties") && feature["properties"] !== null) {
        const props = record(feature["properties"]);
        validateProperties(props, encode ? "source_record_id" : "local_record_id");
        if (Object.hasOwn(props, "source_record_id") || Object.hasOwn(props, "local_record_id")) {
          feature["properties"] = remap(props, [
            field("source_record_id", "local_record_id", (v) => recordId(v, origin, encode)),
          ]);
        }
      }
    }
  } else invalid();
  return doc;
}

export function encodeHomeSource(raw: string, origin: GeodeticPoint): string {
  const doc = parse(raw);
  if (Object.hasOwn(doc, "g1Offsets")) invalid();
  const body = raw.trim();
  const indent = body.includes("\n") ? 2 : 0;
  // The acquisition format is JSON.stringify (compact or two-space source edits).
  // Reject any unsupported spelling instead of silently changing a source hash.
  if (JSON.stringify(doc, null, indent) !== body) throw new Error("HOME_SOURCE_LAYOUT_UNSUPPORTED");
  const start = raw.indexOf(body);
  const layout = [indent, raw.slice(0, start), raw.slice(start + body.length)];
  const encoded = transform(doc, origin, true);
  return JSON.stringify({ g1Offsets: [FORMAT, ...layout], ...encoded }) + "\n";
}

export function decodeHomeSource(stored: string, origin: GeodeticPoint): string {
  const { g1Offsets, ...doc } = parse(stored);
  if (!Array.isArray(g1Offsets) || g1Offsets.length !== 4) invalid();
  const [format, indent, before, after] = g1Offsets;
  if (
    format !== FORMAT ||
    (indent !== 0 && indent !== 2) ||
    typeof before !== "string" ||
    typeof after !== "string" ||
    /[^ \t\r\n]/.test(before) ||
    /[^ \t\r\n]/.test(after)
  )
    invalid();
  return before + JSON.stringify(transform(doc, origin, false), null, indent) + after;
}
