// Developer-only offline-pin acquisition helper for the 300 m home neighborhood package.
// Reads the georeference origin solely from src/world/data/homeNeighborhood.georef.json;
// never accepts coordinates on the CLI and never prints raw queries or responses.
import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeHomeSource, HOME_OSM_BUILDING_TAGS } from "./home-source-offsets";
import { parsePackageGeoreference } from "../../src/world/packageGeoreference";
import { enuToGeodetic } from "../../src/geo/enu";
import { surfaceContains } from "../../src/world/geometry";
import { normalizeGeoJsonSource, parseOsmLengthMetres } from "./normalize";
import {
  hasIndependentBuildingSemantics,
  hasLegacyOuterTagConflict,
  isIndependentNonBuildingRelation,
  osmOverpassToGeoJsonWithDiagnostics,
  resolveNonBuildingOuterBuildingWayIds,
  type OsmOverpassSnapshot,
} from "./osm";
import {
  DEFAULT_PUBLISHED_FILE_MODE,
  resolveRebuildLockPath,
  sweepTargetTempFiles,
  syncDirectory,
  withRebuildLock,
  withRebuildLockAsync,
  writeExclusiveTempFile,
} from "./rebuild-home-300m";

const HALF_SIZE_METRES = 350;
const OSM_API_USER_AGENT =
  "home-3d-world-snapshot/1.0 (+https://github.com/sovergarden-dev/home-3d)";
const ALLOWED_OSM_BUILDING_VALUES = new Set([
  "yes",
  "no",
  "apartments",
  "barracks",
  "bungalow",
  "cabin",
  "detached",
  "annexe",
  "dormitory",
  "farm",
  "ger",
  "hotel",
  "house",
  "houseboat",
  "residential",
  "semidetached_house",
  "static_caravan",
  "stilt_house",
  "terrace",
  "tree_house",
  "trullo",
  "commercial",
  "industrial",
  "kiosk",
  "office",
  "retail",
  "supermarket",
  "warehouse",
  "religious",
  "cathedral",
  "chapel",
  "church",
  "kingdom_hall",
  "monastery",
  "mosque",
  "pagoda",
  "presbytery",
  "shrine",
  "synagogue",
  "temple",
  "bakehouse",
  "bridge",
  "civic",
  "college",
  "fire_station",
  "government",
  "gatehouse",
  "hospital",
  "kindergarten",
  "museum",
  "public",
  "school",
  "toilets",
  "train_station",
  "transportation",
  "university",
  "barn",
  "conservatory",
  "cowshed",
  "farm_auxiliary",
  "greenhouse",
  "slurry_tank",
  "stable",
  "sty",
  "livestock",
  "grandstand",
  "pavilion",
  "riding_hall",
  "sports_hall",
  "sports_centre",
  "stadium",
  "allotment_house",
  "boathouse",
  "hangar",
  "hut",
  "shed",
  "carport",
  "garage",
  "garages",
  "parking",
  "digester",
  "service",
  "tech_cab",
  "transformer_tower",
  "water_tower",
  "storage_tank",
  "silo",
  "beach_hut",
  "bunker",
  "castle",
  "construction",
  "container",
  "guardhouse",
  "military",
  "outbuilding",
  "quonset_hut",
  "roof",
  "ruins",
  "tent",
  "tower",
  "clinic",
  "library",
  "theatre",
  "cinema",
  "market",
  "marketplace",
  "part",
  "podium",
  "wing",
  "porch",
  "balcony",
  "canopy",
  "steps",
  "column",
  "wall",
  "facade",
  "dome",
  "courtyard",
  "entrance",
  "passage",
  "hall",
]);
const ALLOWED_OSM_ROOF_VALUES = new Set([
  "flat",
  "gabled",
  "gable",
  "half-hipped",
  "hipped",
  "hip",
  "pyramidal",
  "gambrel",
  "mansard",
  "dome",
  "onion",
  "round",
  "saltbox",
  "skillion",
  "sawtooth",
  "butterfly",
  "corrugated",
  "metal",
  "pitched",
  "yes",
  "no",
]);

interface RawOsmElement {
  type: "node" | "way" | "relation";
  id: number;
  version?: number;
  lon?: number;
  lat?: number;
  nodes?: number[];
  members?: Array<{ type: "node" | "way" | "relation"; ref: number; role?: string }>;
  tags?: Record<string, string>;
  independentOuterWayIds?: number[];
}

function recordsEqual(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
) {
  const keysA = Object.keys(a ?? {}).sort();
  const keysB = Object.keys(b ?? {}).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key, idx) => key === keysB[idx] && a![key] === b![key]);
}

function isVersionDowngrade(
  prevVersion: number | undefined,
  nextVersion: number | undefined,
): boolean {
  return prevVersion !== undefined && (nextVersion === undefined || nextVersion < prevVersion);
}

function sameRevisionContent(previous: RawOsmElement, current: RawOsmElement): boolean {
  if (!recordsEqual(previous.tags, current.tags)) return false;
  if (current.type === "node") {
    return previous.lon === current.lon && previous.lat === current.lat;
  }
  if (current.type === "way") return isDeepStrictEqual(previous.nodes, current.nodes);
  const members = (element: RawOsmElement) =>
    (element.members ?? []).map(({ type, ref, role = "" }) => ({ type, ref, role }));
  return isDeepStrictEqual(members(previous), members(current));
}

function nodeChanged(prev: RawOsmElement | undefined, next: RawOsmElement) {
  if (!prev) return false;
  if (prev.lon !== next.lon || prev.lat !== next.lat) return true;
  return prev.version !== undefined && next.version !== undefined && prev.version !== next.version;
}

function wayChanged(prev: RawOsmElement | undefined, next: RawOsmElement) {
  if (!prev) return false;
  if (prev.version !== undefined && next.version !== undefined && prev.version !== next.version) {
    return true;
  }
  const prevNodes = prev.nodes ?? [];
  const nextNodes = next.nodes ?? [];
  if (prevNodes.length !== nextNodes.length || prevNodes.some((id, idx) => id !== nextNodes[idx])) {
    return true;
  }
  return !recordsEqual(sanitizeTags(prev.tags), sanitizeTags(next.tags));
}

type NumericVerticalParseResult =
  { kind: "valid"; value: string } | { kind: "freeform" } | { kind: "invalid" };

function parseNumericVerticalTag(
  lowerKey: string,
  trimmed: string,
): NumericVerticalParseResult | null {
  if (
    lowerKey === "building:levels" ||
    lowerKey === "levels" ||
    lowerKey === "building:min_level" ||
    lowerKey === "min_level" ||
    lowerKey === "roof:levels"
  ) {
    if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return { kind: "freeform" };
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0 || n > 200) return { kind: "invalid" };
    return { kind: "valid", value: trimmed.startsWith("+") ? trimmed.slice(1) : trimmed };
  }
  if (
    lowerKey === "height" ||
    lowerKey === "building:height" ||
    lowerKey === "min_height" ||
    lowerKey === "building:min_height" ||
    lowerKey === "roof:height"
  ) {
    const metres = parseOsmLengthMetres(trimmed);
    if (metres === null) return { kind: "freeform" };
    const isTotalHeight = lowerKey === "height" || lowerKey === "building:height";
    if (!Number.isFinite(metres) || (isTotalHeight ? metres <= 0 : metres < 0) || metres > 1000) {
      return { kind: "invalid" };
    }
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:\s*m)?$/i.test(trimmed)) {
      const lowerVal = trimmed.toLowerCase();
      return { kind: "valid", value: lowerVal.startsWith("+") ? lowerVal.slice(1) : lowerVal };
    }
    return { kind: "valid", value: String(metres) };
  }
  return null;
}

function validateBuildingTags(
  tags: Record<string, string> | undefined,
  inheritedPart = false,
): void {
  if (!tags) return;
  const part = tags["building:part"]?.trim().toLowerCase();
  const isPart = part ? part !== "no" : inheritedPart;
  for (const [key, value] of Object.entries(tags)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (
      isPart &&
      key.toLowerCase() === "building:parent" &&
      trimmed &&
      !sanitizeTagValue("building:parent", trimmed)
    ) {
      throw new Error("OSM_API_INVALID_BUILDING_PARENT");
    }
    if (!trimmed) continue;
    const parsed = parseNumericVerticalTag(key.toLowerCase(), trimmed);
    if (parsed?.kind === "invalid") {
      throw new Error("GEOJSON_VERTICAL_RANGE_INVALID");
    }
  }
}

function sanitizeTagValue(lowerKey: string, rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const vertical = parseNumericVerticalTag(lowerKey, trimmed);
  if (vertical !== null) {
    return vertical.kind === "valid" ? vertical.value : null;
  }
  const lowerVal = trimmed.toLowerCase();
  if (lowerKey === "type") {
    return lowerVal === "multipolygon" ? "multipolygon" : null;
  }
  if (lowerKey === "building" || lowerKey === "building:part") {
    return ALLOWED_OSM_BUILDING_VALUES.has(lowerVal) ? lowerVal : "yes";
  }
  if (lowerKey === "roof:shape" || lowerKey === "roof") {
    return ALLOWED_OSM_ROOF_VALUES.has(lowerVal) ? lowerVal : null;
  }
  if (lowerKey === "building:parent") {
    return /^(?:way|relation)\/[1-9]\d{0,14}$/.test(lowerVal) ? lowerVal : null;
  }
  if (lowerKey === "layer") {
    if (!/^[+-]?\d{1,2}$/.test(trimmed)) return null;
    const n = Number.parseInt(trimmed, 10);
    return Number.isInteger(n) && n >= -20 && n <= 20 ? trimmed : null;
  }
  if (lowerKey === "ele") {
    const metres = parseOsmLengthMetres(trimmed);
    if (metres === null || !Number.isFinite(metres) || metres < -500 || metres > 9000) return null;
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:\s*m)?$/i.test(trimmed)) {
      return lowerVal;
    }
    return String(metres);
  }
  return null;
}

export function sanitizeTags(
  tags: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!tags) return undefined;
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (typeof value !== "string") continue;
    const lower = key.toLowerCase();
    if (!HOME_OSM_BUILDING_TAGS.has(lower)) {
      continue;
    }
    const cleanValue = sanitizeTagValue(lower, value);
    if (cleanValue !== null) {
      clean[lower] = cleanValue;
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function hasBuildingOrPartTag(tags: Record<string, string> | undefined) {
  if (!tags) return false;
  const b = tags["building"]?.trim().toLowerCase();
  const p = tags["building:part"]?.trim().toLowerCase();
  return (Boolean(b) && b !== "no") || (Boolean(p) && p !== "no");
}

function parseSanitizedParentRef(
  tags: Record<string, string> | undefined,
): { type: "way" | "relation"; id: number } | null {
  const clean = sanitizeTags(tags);
  const partVal = clean?.["building:part"];
  if (!partVal || partVal === "no") return null;
  const parentVal = clean?.["building:parent"];
  if (!parentVal) return null;
  const match = /^(way|relation)\/([1-9]\d{0,14})$/.exec(parentVal);
  if (!match) return null;
  const id = Number(match[2]);
  return Number.isSafeInteger(id) ? { type: match[1] as "way" | "relation", id } : null;
}

function isOuterRole(role?: string) {
  const trimmed = (role ?? "").trim();
  return trimmed === "" || trimmed === "outer";
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validateRawOsmTags(
  rawTags: unknown,
  elementType: "NODE" | "WAY" | "RELATION",
  id: number,
  errorPrefix: string,
) {
  if (rawTags === undefined) return;
  if (!rawTags || typeof rawTags !== "object" || Array.isArray(rawTags)) {
    throw new Error(`${errorPrefix}_INVALID_${elementType}_TAGS_${id}`);
  }
  for (const value of Object.values(rawTags)) {
    if (typeof value !== "string") {
      throw new Error(`${errorPrefix}_INVALID_${elementType}_TAGS_${id}`);
    }
  }
}

function validateRawOsmElements(
  elements: readonly unknown[],
  errorPrefix: string,
): RawOsmElement[] {
  const validated: RawOsmElement[] = [];
  const seenKeys = new Set<string>();
  for (const raw of elements) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`${errorPrefix}_INVALID_ELEMENT`);
    }
    const candidate = raw as Record<string, unknown>;
    const type = candidate["type"];
    const id = candidate["id"];
    if (candidate["version"] !== undefined && !isPositiveSafeInteger(candidate["version"])) {
      throw new Error(`${errorPrefix}_INVALID_ELEMENT_VERSION`);
    }
    if (type === "node") {
      if (!isPositiveSafeInteger(id)) {
        throw new Error(`${errorPrefix}_INVALID_NODE_ID`);
      }
      const key = `node/${id}`;
      if (seenKeys.has(key)) {
        throw new Error(`${errorPrefix}_DUPLICATE_NODE_${id}`);
      }
      seenKeys.add(key);
      validateRawOsmTags(candidate["tags"], "NODE", id, errorPrefix);
      validated.push(raw as RawOsmElement);
      continue;
    }
    if (type === "way") {
      if (!isPositiveSafeInteger(id)) {
        throw new Error(`${errorPrefix}_INVALID_WAY_ID`);
      }
      const key = `way/${id}`;
      if (seenKeys.has(key)) {
        throw new Error(`${errorPrefix}_DUPLICATE_WAY_${id}`);
      }
      seenKeys.add(key);
      const nodes = candidate["nodes"];
      if (!Array.isArray(nodes) || !nodes.every(isPositiveSafeInteger)) {
        throw new Error(`${errorPrefix}_INVALID_WAY_${id}`);
      }
      validateRawOsmTags(candidate["tags"], "WAY", id, errorPrefix);
      validated.push(raw as RawOsmElement);
      continue;
    }
    if (type === "relation") {
      if (!isPositiveSafeInteger(id)) {
        throw new Error(`${errorPrefix}_INVALID_RELATION_ID`);
      }
      const key = `relation/${id}`;
      if (seenKeys.has(key)) {
        throw new Error(`${errorPrefix}_DUPLICATE_RELATION_${id}`);
      }
      seenKeys.add(key);
      validateRawOsmTags(candidate["tags"], "RELATION", id, errorPrefix);
      const members = candidate["members"];
      if (members !== undefined) {
        if (!Array.isArray(members)) {
          throw new Error(`${errorPrefix}_INVALID_RELATION_MEMBER_${id}`);
        }
        for (const member of members) {
          if (!member || typeof member !== "object" || Array.isArray(member)) {
            throw new Error(`${errorPrefix}_INVALID_RELATION_MEMBER_${id}`);
          }
          const typedMember = member as { type?: unknown; ref?: unknown; role?: unknown };
          if (
            (typedMember.type !== "node" &&
              typedMember.type !== "way" &&
              typedMember.type !== "relation") ||
            !isPositiveSafeInteger(typedMember.ref) ||
            (typedMember.role !== undefined && typeof typedMember.role !== "string")
          ) {
            throw new Error(`${errorPrefix}_INVALID_RELATION_MEMBER_${id}`);
          }
        }
      }
      validated.push(raw as RawOsmElement);
      continue;
    }
    throw new Error(`${errorPrefix}_INVALID_ELEMENT`);
  }
  return validated;
}

function sanitizeBoundaryMembers(
  members: ReadonlyArray<{ type: "node" | "way" | "relation"; ref: number; role?: string }>,
): Array<{ type: "way"; ref: number; role: "" | "outer" | "inner" }> {
  const sanitized: Array<{ type: "way"; ref: number; role: "" | "outer" | "inner" }> = [];
  for (const member of members) {
    if (member.type !== "way" || !isPositiveSafeInteger(member.ref)) continue;
    const role = (member.role ?? "").trim();
    if (role !== "" && role !== "outer" && role !== "inner") continue;
    sanitized.push({ type: "way", ref: member.ref, role });
  }
  return sanitized;
}

function parseArgs(argv: readonly string[]) {
  let dryRun = false;
  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true;
    else throw new Error("FETCH_HOME_UNKNOWN_ARGUMENT (no coordinates accepted)");
  }
  return { dryRun };
}

async function fetchOsmElements(fetchFn: typeof fetch, url: string, prefix: string, id?: number) {
  const suffix = id === undefined ? "" : `_${id}`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: { "user-agent": OSM_API_USER_AGENT, accept: "application/json" },
      signal: AbortSignal.timeout(45_000),
    });
  } catch {
    // Transport errors can carry the private bounding box in their URL or cause.
    throw new Error(`${prefix}_REQUEST_FAILED${suffix}`);
  }
  if (!response.ok) throw new Error(`${prefix}_HTTP${suffix}_${response.status}`);
  const invalid = id === undefined ? "OSM_API_RESPONSE_INVALID" : `${prefix}_INVALID${suffix}`;
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    // JSON and stream errors can contain raw response text.
    throw new Error(invalid);
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    !("elements" in payload) ||
    !Array.isArray(payload.elements) ||
    ("remark" in payload &&
      (typeof payload.remark !== "string" || payload.remark.trim().length > 0))
  ) {
    throw new Error(invalid);
  }
  return validateRawOsmElements(payload.elements, prefix + suffix);
}

function readHomeOrigin() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const companion = parsePackageGeoreference(
    readFileSync(path.join(repoRoot, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
  );
  if (!companion) throw new Error("FETCH_HOME_GEOREF_INVALID");
  return companion.origin;
}

function osmMapBounds(origin: { latitude: number; longitude: number }) {
  // Latitudes can reach their extrema at edge midpoints, and the poleward edge spans more longitude.
  const cornersAndMidpoints = [-HALF_SIZE_METRES, HALF_SIZE_METRES].flatMap((north) =>
    [-HALF_SIZE_METRES, 0, HALF_SIZE_METRES].map((east) =>
      enuToGeodetic({ east, north, up: 0 }, origin),
    ),
  );
  const delta = (longitude: number) => ((longitude - origin.longitude + 540) % 360) - 180;
  const longitudes = cornersAndMidpoints
    .map((point) => point.longitude)
    .sort((a, b) => delta(a) - delta(b));
  const latitudes = cornersAndMidpoints.map((point) => point.latitude);
  const westEdge = longitudes[0]!;
  const eastEdge = longitudes[longitudes.length - 1]!;
  if (delta(westEdge) <= -90 || delta(eastEdge) >= 90) {
    throw new Error("Unsupported polar OSM extent");
  }
  const floor = (value: number) => Math.floor(value * 1e7) / 1e7;
  const ceil = (value: number) => Math.ceil(value * 1e7) / 1e7;
  const south = floor(Math.min(...latitudes));
  const north = ceil(Math.max(...latitudes));
  const west = floor(westEdge);
  const east = ceil(eastEdge);
  const longitudeRanges: [number, number][] =
    west <= east
      ? [[west, east]]
      : [
          [west, 180],
          [-180, east],
        ];
  return { south, north, longitudeRanges };
}

export async function fetchOsmBuildingsSnapshot(options?: {
  fetchFn?: typeof fetch;
  origin?: { latitude: number; longitude: number };
}) {
  const fetchFn = options?.fetchFn ?? fetch;
  const origin = options?.origin ?? readHomeOrigin();
  const { south, north, longitudeRanges } = osmMapBounds(origin);
  // Record acquisition timestamp at start so slow /full.json follow-ups never out-rank newer fetches.
  const acquisitionStartedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const batches: RawOsmElement[][] = [];
  for (const [left, right] of longitudeRanges) {
    if (left >= right) continue;
    const bbox = [left, south, right, north].map((value) => value.toFixed(7)).join(",");
    batches.push(
      await fetchOsmElements(
        fetchFn,
        `https://api.openstreetmap.org/api/0.6/map.json?bbox=${bbox}`,
        "OSM_API",
      ),
    );
  }
  const [mapElements = [], secondHalf] = batches;
  if (secondHalf) {
    const firstHalf = new Map(
      mapElements.map((element) => [`${element.type}:${element.id}`, element]),
    );
    for (const element of secondHalf) {
      const previous = firstHalf.get(`${element.type}:${element.id}`);
      if (!previous) mapElements.push(element);
      else if (!isDeepStrictEqual(previous, element))
        throw new Error("Inconsistent OSM element across map responses");
    }
  }

  const nodeById = new Map<number, RawOsmElement>();
  const wayById = new Map<number, RawOsmElement>();
  const knownRelations = new Map<number, RawOsmElement>();
  // Discarding speculative geometry must not discard the revision it established.
  const revisions = {
    node: new Map<number, RawOsmElement>(),
    way: new Map<number, RawOsmElement>(),
    relation: new Map<number, RawOsmElement>(),
  };
  function observeFullResponse(elements: RawOsmElement[], requested: RawOsmElement) {
    const request = requested.type.toUpperCase();
    function observe(current: RawOsmElement) {
      const { type, id, version } = current;
      const seen = revisions[type];
      const previous = seen.get(id);
      const element = type === "relation" ? "REL" : type.toUpperCase();
      if (isVersionDowngrade(previous?.version, version)) {
        const suffix =
          type === "relation" && requested.type === "relation" && id === requested.id
            ? ""
            : "_" + id;
        throw new Error("OSM_" + request + "_FULL_STALE_" + element + "_" + requested.id + suffix);
      }
      if (version === undefined) return;
      if (previous && previous.version === version && !sameRevisionContent(previous, current)) {
        throw new Error(`OSM_CONCURRENT_REVISION_DRIFT_${element}_${id}`);
      }
      seen.set(id, current);
    }
    observe(requested);
    for (const element of elements) if (element !== requested) observe(element);
  }
  const selectedRelationIds = new Set<number>();
  const selectedRelations: RawOsmElement[] = [];
  const rawRelTagsById = new Map<number, Record<string, string>>();

  for (const el of mapElements) {
    if (el.version !== undefined) revisions[el.type].set(el.id, el);
    if (el.type === "node") nodeById.set(el.id, el);
    else if (el.type === "way") wayById.set(el.id, el);
    else knownRelations.set(el.id, el);
  }

  const extractBoundaryWays = (
    members: ReadonlyArray<{ type: "node" | "way" | "relation"; ref: number; role?: string }>,
  ) =>
    members.filter((m) => {
      const role = (m.role ?? "").trim();
      return m.type === "way" && (role === "" || role === "outer" || role === "inner");
    });

  const hasNonBuildingOuterBuildingWay = (rel: RawOsmElement) =>
    resolveNonBuildingOuterBuildingWayIds(
      { id: rel.id, members: rel.members ?? [], ...(rel.tags ? { tags: rel.tags } : {}) },
      wayById,
      nodeById,
    ).length > 0;

  const hasUnresolvedBoundaryWay = (rel: RawOsmElement): boolean =>
    extractBoundaryWays(rel.members ?? []).some((m) => {
      const w = wayById.get(m.ref);
      if (!w) return true;
      return (w.nodes ?? []).some((nid) => !nodeById.has(nid));
    });

  const refreshedRelIds = new Set<number>();
  const speculativeProbeRelIds = new Set<number>();
  const discardedProbeRelIds = new Set<number>();
  let epoch = 0;
  const nodeEpoch = new Map<number, number>();
  const wayEpoch = new Map<number, number>();
  const waySyncedEpoch = new Map<number, number>();
  const relSyncedEpoch = new Map<number, number>();

  const hasChangedBoundarySinceSync = (rel: RawOsmElement): boolean => {
    const synced = relSyncedEpoch.get(rel.id) ?? 0;
    return extractBoundaryWays(rel.members ?? []).some((m) => {
      const w = wayById.get(m.ref);
      if (!w) return false;
      if ((wayEpoch.get(m.ref) ?? 0) > synced) return true;
      return (w.nodes ?? []).some((nid) => (nodeEpoch.get(nid) ?? 0) > synced);
    });
  };

  const selectQualifyingRelations = () => {
    for (const el of knownRelations.values()) {
      if (selectedRelationIds.has(el.id)) continue;
      if (el.tags?.["type"] !== "multipolygon") continue;
      if (isIndependentNonBuildingRelation(el.tags)) continue;
      if (discardedProbeRelIds.has(el.id) && !hasChangedBoundarySinceSync(el)) continue;
      const confirmedBuilding = hasBuildingOrPartTag(el.tags) || hasNonBuildingOuterBuildingWay(el);
      const needsBoundaryProbe =
        !confirmedBuilding && !refreshedRelIds.has(el.id) && hasUnresolvedBoundaryWay(el);
      if (!confirmedBuilding && !needsBoundaryProbe) continue;
      discardedProbeRelIds.delete(el.id);
      if (needsBoundaryProbe) speculativeProbeRelIds.add(el.id);
      selectedRelationIds.add(el.id);
      rawRelTagsById.set(el.id, el.tags ?? {});
      const cleanRelTags = sanitizeTags(el.tags);
      selectedRelations.push({
        type: "relation",
        id: el.id,
        ...(el.version === undefined ? {} : { version: el.version }),
        members: el.members ?? [],
        ...(cleanRelTags ? { tags: cleanRelTags } : {}),
      });
    }
  };
  selectQualifyingRelations();

  const relNeedsRefresh = (rel: RawOsmElement): boolean => {
    if (isVersionDowngrade(revisions.relation.get(rel.id)?.version, rel.version)) return true;
    const synced = relSyncedEpoch.get(rel.id) ?? 0;
    return extractBoundaryWays(rel.members ?? []).some((m) => {
      const w = wayById.get(m.ref);
      if (!w) return true;
      if ((wayEpoch.get(m.ref) ?? 0) > synced) return true;
      return (w.nodes ?? []).some(
        (nid) => !nodeById.has(nid) || (nodeEpoch.get(nid) ?? 0) > synced,
      );
    });
  };

  const mergeFetchedElements = (
    nodesToMerge: Iterable<RawOsmElement>,
    waysToMerge: Iterable<RawOsmElement>,
  ): boolean => {
    const changedNodeIds: number[] = [];
    const newNodeIds: number[] = [];
    const changedWayIds: number[] = [];
    const newWayIds: number[] = [];
    const fullWayIds: number[] = [];
    for (const el of nodesToMerge) {
      const prev = nodeById.get(el.id);
      if (!prev) newNodeIds.push(el.id);
      else if (nodeChanged(prev, el)) changedNodeIds.push(el.id);
      nodeById.set(el.id, el);
    }
    for (const el of waysToMerge) {
      const prev = wayById.get(el.id);
      if (!prev) newWayIds.push(el.id);
      else if (wayChanged(prev, el)) changedWayIds.push(el.id);
      wayById.set(el.id, el);
      fullWayIds.push(el.id);
    }
    const mutated =
      changedNodeIds.length > 0 ||
      newNodeIds.length > 0 ||
      changedWayIds.length > 0 ||
      newWayIds.length > 0;
    if (mutated) {
      epoch += 1;
      for (const nid of changedNodeIds) nodeEpoch.set(nid, epoch);
      for (const nid of newNodeIds) nodeEpoch.set(nid, epoch);
      for (const wid of changedWayIds) wayEpoch.set(wid, epoch);
      for (const wid of newWayIds) wayEpoch.set(wid, epoch);
    }
    for (const wid of fullWayIds) waySyncedEpoch.set(wid, epoch);
    return mutated;
  };

  const reconcileDiscardedRelation = (
    relationId: number,
    fullNodes: ReadonlyMap<number, RawOsmElement>,
    fullWays: ReadonlyMap<number, RawOsmElement>,
  ) => {
    const retainedWays = [...fullWays.values()].filter(
      (way) => wayById.has(way.id) || hasBuildingOrPartTag(way.tags),
    );
    const requiredNodeIds = new Set(retainedWays.flatMap((way) => way.nodes ?? []));
    const retainedNodes = [...fullNodes.values()].filter(
      (node) => nodeById.has(node.id) || requiredNodeIds.has(node.id),
    );
    const changed = mergeFetchedElements(retainedNodes, retainedWays);
    discardedProbeRelIds.add(relationId);
    relSyncedEpoch.set(relationId, epoch);
    if (changed) selectQualifyingRelations();
  };

  const fetchAndValidateRelationFull = async (relId: number) => {
    const fullElements = await fetchOsmElements(
      fetchFn,
      `https://api.openstreetmap.org/api/0.6/relation/${relId}/full.json`,
      "OSM_RELATION_FULL",
      relId,
    );

    const fetchedRel = fullElements.find((el) => el.type === "relation" && el.id === relId);
    if (!fetchedRel) {
      throw new Error(`OSM_RELATION_FULL_MISSING_${relId}`);
    }
    observeFullResponse(fullElements, fetchedRel);

    const fullNodes = new Map<number, RawOsmElement>();
    const fullWays = new Map<number, RawOsmElement>();
    for (const el of fullElements) {
      if (el.type === "node") {
        if (
          typeof el.lon !== "number" ||
          !Number.isFinite(el.lon) ||
          typeof el.lat !== "number" ||
          !Number.isFinite(el.lat)
        ) {
          throw new Error(`OSM_RELATION_FULL_INVALID_NODE_${relId}_${el.id}`);
        }
        fullNodes.set(el.id, el);
      } else if (el.type === "way") {
        fullWays.set(el.id, el);
      }
    }
    for (const member of extractBoundaryWays(fetchedRel.members ?? [])) {
      if (!fullWays.has(member.ref)) {
        throw new Error(`OSM_RELATION_FULL_INCOMPLETE_WAY_${relId}_${member.ref}`);
      }
    }
    for (const [wid, w] of fullWays) {
      if (!Array.isArray(w.nodes)) {
        throw new Error(`OSM_RELATION_FULL_INVALID_WAY_${relId}_${wid}`);
      }
      for (const nid of w.nodes) {
        if (!fullNodes.has(nid)) {
          throw new Error(`OSM_RELATION_FULL_INCOMPLETE_NODE_${relId}_${wid}_${nid}`);
        }
      }
    }
    return { fetchedRel, fullNodes, fullWays };
  };

  const fetchAndValidateWayFull = async (wayId: number) => {
    const fullElements = await fetchOsmElements(
      fetchFn,
      `https://api.openstreetmap.org/api/0.6/way/${wayId}/full.json`,
      "OSM_WAY_FULL",
      wayId,
    );

    const fetchedWay = fullElements.find((el) => el.type === "way" && el.id === wayId);
    if (!fetchedWay) {
      throw new Error(`OSM_WAY_FULL_MISSING_${wayId}`);
    }
    observeFullResponse(fullElements, fetchedWay);
    const fullNodes = new Map<number, RawOsmElement>();
    for (const el of fullElements) {
      if (el.type === "node") {
        if (
          typeof el.lon !== "number" ||
          !Number.isFinite(el.lon) ||
          typeof el.lat !== "number" ||
          !Number.isFinite(el.lat)
        ) {
          throw new Error(`OSM_WAY_FULL_INVALID_NODE_${wayId}_${el.id}`);
        }
        fullNodes.set(el.id, el);
      }
    }
    if (!Array.isArray(fetchedWay.nodes)) {
      throw new Error(`OSM_WAY_FULL_INVALID_WAY_${wayId}`);
    }
    for (const nid of fetchedWay.nodes) {
      if (!fullNodes.has(nid)) {
        throw new Error(`OSM_WAY_FULL_INCOMPLETE_NODE_${wayId}_${nid}`);
      }
    }
    return { fetchedWay, fullNodes };
  };

  const fetchedParentWayIds = new Set<number>();
  const fetchedParentRelIds = new Set<number>();
  const findPendingParentRef = (): { type: "way" | "relation"; id: number } | null => {
    const candidateTags: Array<Record<string, string> | undefined> = [];
    for (const w of [...wayById.values()].sort((a, b) => a.id - b.id)) {
      candidateTags.push(w.tags);
    }
    for (const r of [...selectedRelations].sort((a, b) => a.id - b.id)) {
      candidateTags.push(rawRelTagsById.get(r.id) ?? r.tags);
    }
    for (const tags of candidateTags) {
      const ref = parseSanitizedParentRef(tags);
      if (!ref) continue;
      if (ref.type === "way") {
        if (fetchedParentWayIds.has(ref.id)) continue;
        const existingWay = wayById.get(ref.id);
        const wayComplete =
          existingWay !== undefined && (existingWay.nodes ?? []).every((nid) => nodeById.has(nid));
        if (!existingWay || !wayComplete) return ref;
      } else if (
        !selectedRelationIds.has(ref.id) &&
        !refreshedRelIds.has(ref.id) &&
        !fetchedParentRelIds.has(ref.id)
      ) {
        return ref;
      }
    }
    return null;
  };

  while (true) {
    const rel = selectedRelations.find(relNeedsRefresh);
    if (rel) {
      if (refreshedRelIds.has(rel.id)) {
        throw new Error(`OSM_CONCURRENT_REVISION_DRIFT_REL_${rel.id}`);
      }
      const { fetchedRel, fullNodes, fullWays } = await fetchAndValidateRelationFull(rel.id);

      if (speculativeProbeRelIds.has(rel.id)) {
        speculativeProbeRelIds.delete(rel.id);
        const overlayNodes = new Map(nodeById);
        for (const [nid, nodeEl] of fullNodes) overlayNodes.set(nid, nodeEl);
        const overlayWays = new Map(wayById);
        for (const [wid, wayEl] of fullWays) overlayWays.set(wid, wayEl);
        const probeQualifies =
          fetchedRel.tags?.["type"] === "multipolygon" &&
          !isIndependentNonBuildingRelation(fetchedRel.tags) &&
          (hasBuildingOrPartTag(fetchedRel.tags) ||
            resolveNonBuildingOuterBuildingWayIds(
              {
                id: fetchedRel.id,
                members: fetchedRel.members ?? [],
                ...(fetchedRel.tags ? { tags: fetchedRel.tags } : {}),
              },
              overlayWays,
              overlayNodes,
            ).length > 0);
        if (!probeQualifies) {
          knownRelations.set(fetchedRel.id, fetchedRel);
          refreshedRelIds.add(rel.id);

          const idx = selectedRelations.indexOf(rel);
          if (idx >= 0) selectedRelations.splice(idx, 1);
          selectedRelationIds.delete(rel.id);
          rawRelTagsById.delete(rel.id);
          reconcileDiscardedRelation(rel.id, fullNodes, fullWays);
          continue;
        }
      }

      const mergedAny = mergeFetchedElements(fullNodes.values(), fullWays.values());

      knownRelations.set(fetchedRel.id, fetchedRel);
      refreshedRelIds.add(rel.id);

      if (isIndependentNonBuildingRelation(fetchedRel.tags)) {
        const idx = selectedRelations.indexOf(rel);
        if (idx >= 0) selectedRelations.splice(idx, 1);
        selectedRelationIds.delete(rel.id);
        rawRelTagsById.delete(rel.id);
      } else if (fetchedRel.tags?.["type"] !== "multipolygon") {
        throw new Error(`OSM_RELATION_FULL_UNSUPPORTED_TYPE_${rel.id}`);
      } else {
        rel.members = fetchedRel.members ?? [];
        if (fetchedRel.version !== undefined) rel.version = fetchedRel.version;
        rawRelTagsById.set(rel.id, fetchedRel.tags ?? {});
        const refreshedTags = sanitizeTags(fetchedRel.tags);
        if (refreshedTags) rel.tags = refreshedTags;
        else delete rel.tags;
      }
      relSyncedEpoch.set(rel.id, epoch);
      if (mergedAny) {
        selectQualifyingRelations();
      }
      continue;
    }

    const pendingParent = findPendingParentRef();
    if (!pendingParent) break;
    if (pendingParent.type === "way") {
      const { fetchedWay, fullNodes } = await fetchAndValidateWayFull(pendingParent.id);
      fetchedParentWayIds.add(pendingParent.id);
      if (hasBuildingOrPartTag(fetchedWay.tags) || wayById.has(fetchedWay.id)) {
        const wayNodes = (fetchedWay.nodes ?? [])
          .map((nid) => fullNodes.get(nid))
          .filter((n): n is RawOsmElement => n !== undefined);
        if (mergeFetchedElements(wayNodes, [fetchedWay])) {
          selectQualifyingRelations();
        }
      } else {
        const sharedNodes = [...fullNodes.values()].filter((n) => nodeById.has(n.id));
        if (sharedNodes.length > 0 && mergeFetchedElements(sharedNodes, [])) {
          selectQualifyingRelations();
        }
      }
      continue;
    }

    const { fetchedRel, fullNodes, fullWays } = await fetchAndValidateRelationFull(
      pendingParent.id,
    );
    fetchedParentRelIds.add(pendingParent.id);
    const overlayNodes = new Map(nodeById);
    for (const [nid, nodeEl] of fullNodes) overlayNodes.set(nid, nodeEl);
    const overlayWays = new Map(wayById);
    for (const [wid, wayEl] of fullWays) overlayWays.set(wid, wayEl);
    const qualifies =
      fetchedRel.tags?.["type"] === "multipolygon" &&
      !isIndependentNonBuildingRelation(fetchedRel.tags) &&
      (hasBuildingOrPartTag(fetchedRel.tags) ||
        resolveNonBuildingOuterBuildingWayIds(
          {
            id: fetchedRel.id,
            members: fetchedRel.members ?? [],
            ...(fetchedRel.tags ? { tags: fetchedRel.tags } : {}),
          },
          overlayWays,
          overlayNodes,
        ).length > 0);
    knownRelations.set(fetchedRel.id, fetchedRel);
    refreshedRelIds.add(pendingParent.id);

    if (qualifies) {
      mergeFetchedElements(fullNodes.values(), fullWays.values());
      relSyncedEpoch.set(pendingParent.id, epoch);
      selectQualifyingRelations();
    } else {
      reconcileDiscardedRelation(pendingParent.id, fullNodes, fullWays);
    }
  }

  for (const relation of knownRelations.values()) {
    const latest = revisions.relation.get(relation.id);
    if (
      latest?.tags?.["type"] === "multipolygon" &&
      isVersionDowngrade(latest.version, relation.version)
    ) {
      throw new Error(`OSM_CONCURRENT_REVISION_DRIFT_REL_${relation.id}`);
    }
  }

  for (let i = selectedRelations.length - 1; i >= 0; i -= 1) {
    const rel = selectedRelations[i]!;
    const rawRelTags = rawRelTagsById.get(rel.id) ?? {};
    if (hasBuildingOrPartTag(rawRelTags)) continue;
    if (isIndependentNonBuildingRelation(rawRelTags) || !hasNonBuildingOuterBuildingWay(rel)) {
      selectedRelations.splice(i, 1);
      rawRelTagsById.delete(rel.id);
    }
  }
  for (const rel of selectedRelations) {
    validateBuildingTags(rawRelTagsById.get(rel.id));
  }

  const standaloneBuildingWayIds = new Set<number>();
  for (const w of wayById.values()) {
    if (hasBuildingOrPartTag(w.tags)) {
      standaloneBuildingWayIds.add(w.id);
    }
  }

  for (const wayId of standaloneBuildingWayIds) {
    const synced = waySyncedEpoch.get(wayId) ?? 0;
    const w = wayById.get(wayId);
    if (w && (w.nodes ?? []).some((nid) => (nodeEpoch.get(nid) ?? 0) > synced)) {
      throw new Error(`OSM_CONCURRENT_REVISION_DRIFT_WAY_${wayId}`);
    }
  }

  const selectedWayIds = new Set<number>(standaloneBuildingWayIds);
  for (const rel of selectedRelations) {
    for (const m of extractBoundaryWays(rel.members ?? [])) {
      if (wayById.has(m.ref)) selectedWayIds.add(m.ref);
    }
  }

  const referencedNodeIds = new Set<number>();
  const sanitizedWays: RawOsmElement[] = [];
  for (const wayId of [...selectedWayIds].sort((a, b) => a - b)) {
    const w = wayById.get(wayId);
    if (!w || !isPositiveSafeInteger(w.id)) throw new Error(`OSM_API_MISSING_WAY_${wayId}`);
    if (!Array.isArray(w.nodes) || !w.nodes.every(isPositiveSafeInteger)) {
      throw new Error(`OSM_API_INVALID_WAY_${w.id}`);
    }
    if (hasBuildingOrPartTag(w.tags)) {
      validateBuildingTags(w.tags);
    }
    const cleanTags = sanitizeTags(w.tags);
    sanitizedWays.push({
      type: "way",
      id: w.id,
      nodes: [...w.nodes],
      ...(cleanTags ? { tags: cleanTags } : {}),
    });
    for (const nid of w.nodes) referencedNodeIds.add(nid);
  }

  const sanitizedNodes: RawOsmElement[] = [];
  for (const nid of [...referencedNodeIds].sort((a, b) => a - b)) {
    const n = nodeById.get(nid);
    if (
      !n ||
      !isPositiveSafeInteger(n.id) ||
      typeof n.lon !== "number" ||
      !Number.isFinite(n.lon) ||
      typeof n.lat !== "number" ||
      !Number.isFinite(n.lat)
    ) {
      throw new Error(`OSM_API_MISSING_NODE_${nid}`);
    }
    sanitizedNodes.push({ type: "node", id: n.id, lon: n.lon, lat: n.lat });
  }

  for (const rel of selectedRelations) {
    const rawRelTags = rawRelTagsById.get(rel.id) ?? {};
    const sanitizedRelTags = rel.tags ?? {};
    const independentOuterWayIds: number[] = [];
    if (!hasBuildingOrPartTag(rawRelTags)) {
      const outerBuildingWayIds = resolveNonBuildingOuterBuildingWayIds(
        { id: rel.id, members: rel.members ?? [], tags: rawRelTags },
        wayById,
        nodeById,
      );
      const rawOuterList = outerBuildingWayIds.map((wid) => wayById.get(wid)?.tags ?? {});
      const inheritsPart =
        rawOuterList.length > 0 &&
        rawOuterList.every((tags) => {
          const part = tags["building:part"]?.trim().toLowerCase();
          return part && part !== "no";
        });
      if (inheritsPart) validateBuildingTags(rawRelTags, true);
      const sanitizedOuterList = outerBuildingWayIds.map(
        (wid) => sanitizeTags(wayById.get(wid)?.tags) ?? {},
      );
      for (let idx = 0; idx < outerBuildingWayIds.length; idx += 1) {
        const wid = outerBuildingWayIds[idx]!;
        const peerRaw = rawOuterList.filter((_, peerIdx) => peerIdx !== idx);
        const peerSanitized = sanitizedOuterList.filter((_, peerIdx) => peerIdx !== idx);
        if (
          hasLegacyOuterTagConflict(rawOuterList[idx]!, rawRelTags, peerRaw) &&
          !hasLegacyOuterTagConflict(sanitizedOuterList[idx]!, sanitizedRelTags, peerSanitized)
        ) {
          independentOuterWayIds.push(wid);
        }
      }
    } else {
      for (const member of rel.members ?? []) {
        if (member.type !== "way" || !isOuterRole(member.role)) continue;
        const rawWay = wayById.get(member.ref);
        if (!rawWay || !hasBuildingOrPartTag(rawWay.tags)) continue;
        const rawWayTags = rawWay.tags ?? {};
        const sanitizedWayTags = sanitizeTags(rawWay.tags) ?? {};
        if (
          hasIndependentBuildingSemantics(rawWayTags, rawRelTags) &&
          !hasIndependentBuildingSemantics(sanitizedWayTags, sanitizedRelTags)
        ) {
          independentOuterWayIds.push(rawWay.id);
        }
      }
    }
    const dedupedIndependentOuterWayIds = [...new Set(independentOuterWayIds)].sort(
      (a, b) => a - b,
    );
    if (dedupedIndependentOuterWayIds.length > 0) {
      rel.independentOuterWayIds = dedupedIndependentOuterWayIds;
    } else {
      delete rel.independentOuterWayIds;
    }
  }
  selectedRelations.sort((a, b) => a.id - b.id);
  const validationSnapshot: OsmOverpassSnapshot & {
    source: string;
    licence: string;
    fetchedAt: string;
    attribution: string;
  } = {
    version: 0.6,
    source: "OpenStreetMap API v0.6 map.json",
    licence: "ODbL-1.0",
    fetchedAt: acquisitionStartedAt,
    attribution: "© OpenStreetMap contributors (ODbL 1.0)",
    elements: [
      ...(sanitizedNodes as OsmOverpassSnapshot["elements"]),
      ...(sanitizedWays as OsmOverpassSnapshot["elements"]),
      ...(selectedRelations as OsmOverpassSnapshot["elements"]),
    ],
  };

  const rawCheck = osmOverpassToGeoJsonWithDiagnostics(validationSnapshot);
  const blockingDiagnostics = rawCheck.diagnostics.filter(
    (diagnostic) => diagnostic.severity !== "review",
  );
  if (blockingDiagnostics.length > 0) {
    throw new Error(`OSM_MULTIPOLYGON_VALIDATION_FAILED:${JSON.stringify(blockingDiagnostics)}`);
  }

  const sanitizedRelations: RawOsmElement[] = selectedRelations.map((rel) => ({
    type: "relation",
    id: rel.id,
    members: sanitizeBoundaryMembers(rel.members ?? []),
    ...(rel.tags ? { tags: rel.tags } : {}),
    ...(rel.independentOuterWayIds?.length
      ? { independentOuterWayIds: [...rel.independentOuterWayIds] }
      : {}),
  }));
  const snapshot: OsmOverpassSnapshot & {
    source: string;
    licence: string;
    fetchedAt: string;
    attribution: string;
  } = {
    ...validationSnapshot,
    elements: [
      ...(sanitizedNodes as OsmOverpassSnapshot["elements"]),
      ...(sanitizedWays as OsmOverpassSnapshot["elements"]),
      ...(sanitizedRelations as OsmOverpassSnapshot["elements"]),
    ],
  };

  const check = osmOverpassToGeoJsonWithDiagnostics(snapshot);
  const postSanitizeBlocking = check.diagnostics.filter(
    (diagnostic) => diagnostic.severity !== "review",
  );
  if (postSanitizeBlocking.length > 0) {
    throw new Error(`OSM_MULTIPOLYGON_VALIDATION_FAILED:${JSON.stringify(postSanitizeBlocking)}`);
  }
  const reviewDiagnostics = check.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "review",
  );
  for (const diagnostic of reviewDiagnostics) {
    if (diagnostic.code !== "STANDALONE_OUTER_REQUIRES_REVIEW" || !diagnostic.memberId) {
      throw new Error(`OSM_MULTIPOLYGON_VALIDATION_FAILED:${JSON.stringify([diagnostic])}`);
    }
  }
  const normalized = normalizeGeoJsonSource(check.collection, {
    origin,
    datasetRevision: "osm-300m",
    source: {
      kind: "osm",
      namespace: "osm-300m-primary",
      revision: `osm-api-0.6-${snapshot.fetchedAt}`,
      licence: "ODbL-1.0",
      observedAt: snapshot.fetchedAt,
    },
  });
  for (const building of normalized.buildings) {
    for (const part of building.parts ?? []) {
      if (!surfaceContains(building.geometry, part.geometry)) {
        throw new Error("BUILDING_PART_OUTSIDE_PARENT");
      }
    }
  }
  return { snapshot, check };
}

function defaultSnapshotLockPath(resolvedTarget: string): string {
  let targetDir = path.dirname(resolvedTarget);
  try {
    targetDir = realpathSync.native(targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const repoRoot = path.resolve(targetDir, "../../..");
  const canonicalDir = path.join(repoRoot, "pipeline/data/home-300m");
  if (targetDir === canonicalDir) return resolveRebuildLockPath(repoRoot);
  if (targetDir.toLowerCase() === canonicalDir.toLowerCase()) {
    const options = { bigint: true, throwIfNoEntry: false } as const;
    const target = statSync(targetDir, options);
    const canonical = statSync(canonicalDir, options);
    if (target && canonical && target.dev === canonical.dev && target.ino === canonical.ino) {
      return resolveRebuildLockPath(repoRoot);
    }
  }
  return path.join(targetDir, ".home-300m-rebuild.lock.sqlite");
}

function parseFetchedAtMs(rawText: string): number | null {
  try {
    const parsed = JSON.parse(rawText) as { fetchedAt?: unknown };
    if (typeof parsed?.fetchedAt !== "string") return null;
    const ms = Date.parse(parsed.fetchedAt);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function writeSnapshotAtomicallyUnlocked(
  resolvedTarget: string,
  content: string,
  options?: {
    renameFile?: typeof renameSync;
    syncDir?: (dirPath: string) => void;
    fchmodFd?: (fd: number, fileMode: number) => void;
  },
) {
  const targetDir = path.dirname(resolvedTarget);
  let targetStat: ReturnType<typeof lstatSync> | null = null;
  try {
    targetStat = lstatSync(resolvedTarget);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  if (targetStat && !targetStat.isFile()) {
    throw new Error("SNAPSHOT_TARGET_NOT_FILE");
  }
  if (targetStat) {
    const incomingFetchedAt = parseFetchedAtMs(content);
    const existingFetchedAt = parseFetchedAtMs(readFileSync(resolvedTarget, "utf8"));
    if (
      incomingFetchedAt !== null &&
      existingFetchedAt !== null &&
      incomingFetchedAt < existingFetchedAt
    ) {
      throw new Error("SNAPSHOT_STALE_FETCHED_AT");
    }
  }
  mkdirSync(targetDir, { recursive: true });
  sweepTargetTempFiles(
    [resolvedTarget],
    options?.syncDir ? { syncDir: options.syncDir } : undefined,
  );
  const publishMode = targetStat ? targetStat.mode & 0o777 : DEFAULT_PUBLISHED_FILE_MODE;
  const tmpPath = `${resolvedTarget}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeExclusiveTempFile(
    tmpPath,
    content,
    publishMode,
    options?.fchmodFd ? { fchmodFd: options.fchmodFd } : undefined,
  );
  try {
    (options?.renameFile ?? renameSync)(tmpPath, resolvedTarget);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup after failed rename.
    }
    throw error;
  }
  try {
    (options?.syncDir ?? syncDirectory)(targetDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`SNAPSHOT_POST_COMMIT_SYNC_FAILED:${detail}`, { cause: error });
  }
}

export function writeSnapshotAtomically(
  targetPath: string,
  content: string,
  options?: {
    renameFile?: typeof renameSync;
    syncDir?: (dirPath: string) => void;
    fchmodFd?: (fd: number, fileMode: number) => void;
    lockPath?: string;
  },
) {
  const resolvedTarget = path.resolve(targetPath);
  const lockPath = options?.lockPath ?? defaultSnapshotLockPath(resolvedTarget);
  withRebuildLock(lockPath, () => {
    writeSnapshotAtomicallyUnlocked(resolvedTarget, content, options);
  });
}

export async function refreshOsmBuildingsSnapshot(options?: {
  targetPath?: string;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  origin?: { latitude: number; longitude: number };
  lockPath?: string;
  renameFile?: typeof renameSync;
  syncDir?: (dirPath: string) => void;
  fchmodFd?: (fd: number, fileMode: number) => void;
}) {
  const dryRun = options?.dryRun ?? false;
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "../..");
  const resolvedTarget = path.resolve(
    options?.targetPath ??
      path.join(repoRoot, "pipeline/data/home-300m/osm-buildings-350m.offsets.json"),
  );

  const runAcquisition = async () => {
    if (!dryRun) {
      sweepTargetTempFiles(
        [resolvedTarget],
        options?.syncDir ? { syncDir: options.syncDir } : undefined,
      );
    }
    const fetchOpts: {
      fetchFn?: typeof fetch;
      origin?: { latitude: number; longitude: number };
    } = {};
    if (options?.fetchFn !== undefined) fetchOpts.fetchFn = options.fetchFn;
    const origin = options?.origin ?? readHomeOrigin();
    fetchOpts.origin = origin;
    const { snapshot, check } = await fetchOsmBuildingsSnapshot(fetchOpts);
    const serialized = `${JSON.stringify(snapshot)}\n`;
    const sha256 = createHash("sha256").update(serialized).digest("hex");
    if (!dryRun) {
      const writeOpts: {
        renameFile?: typeof renameSync;
        syncDir?: (dirPath: string) => void;
        fchmodFd?: (fd: number, fileMode: number) => void;
      } = {};
      if (options?.renameFile !== undefined) writeOpts.renameFile = options.renameFile;
      if (options?.syncDir !== undefined) writeOpts.syncDir = options.syncDir;
      if (options?.fchmodFd !== undefined) writeOpts.fchmodFd = options.fchmodFd;
      writeSnapshotAtomicallyUnlocked(
        resolvedTarget,
        encodeHomeSource(serialized, origin),
        writeOpts,
      );
    }
    return {
      dryRun,
      fetchedAt: snapshot.fetchedAt,
      elements: snapshot.elements.length,
      geoJsonFeatures: check.collection.features.length,
      diagnostics: check.diagnostics,
      sha256,
    };
  };

  if (dryRun) {
    return await runAcquisition();
  }
  return await withRebuildLockAsync(
    options?.lockPath ?? defaultSnapshotLockPath(resolvedTarget),
    runAcquisition,
  );
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  const { dryRun } = parseArgs(process.argv.slice(2));
  const summary = await refreshOsmBuildingsSnapshot({ dryRun });
  console.log(JSON.stringify(summary));
}
