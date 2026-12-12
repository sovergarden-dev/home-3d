import {
  isSimpleRing,
  pointInRing,
  polygonRingIntersectionArea,
  polygonsHaveAreaOverlap,
  ringEdges,
  ringWithoutClosure,
  segmentsCrossProper,
  segmentsIntersect,
  signedRingArea,
} from "../../src/world/geometry";
import type { GeoJsonFeature, GeoJsonFeatureCollection } from "./normalize";

interface OsmNode {
  type: "node";
  id: number;
  lon: number;
  lat: number;
}

interface OsmWay {
  type: "way";
  id: number;
  nodes: number[];
  tags?: Record<string, string>;
}

interface OsmRelationMember {
  type: "node" | "way" | "relation";
  ref: number;
  role?: string;
}

interface OsmRelation {
  type: "relation";
  id: number;
  members: OsmRelationMember[];
  tags?: Record<string, string>;
  independentOuterWayIds?: number[];
}

export interface OsmOverpassSnapshot {
  version: number;
  elements: Array<OsmNode | OsmWay | OsmRelation>;
}

export interface OsmConversionDiagnostic {
  elementId: string;
  memberId?: string;
  code: string;
  severity: "error" | "review";
}

export interface OsmConversionResult {
  collection: GeoJsonFeatureCollection;
  diagnostics: OsmConversionDiagnostic[];
}

const LOCAL_METRES_LAT = 110_600;
const LOCAL_METRES_LON = 111_320;
const COMPARE_IGNORES = new Set(["source", "created_by"]);

function isFinitePosition(node: OsmNode) {
  return (
    Number.isFinite(node.lon) &&
    Number.isFinite(node.lat) &&
    node.lon >= -180 &&
    node.lon <= 180 &&
    node.lat >= -90 &&
    node.lat <= 90
  );
}

function coordinatesForNodes(nodeIds: readonly number[], nodes: Map<number, OsmNode>) {
  const coordinates: [number, number][] = [];
  for (const nodeId of nodeIds) {
    const node = nodes.get(nodeId);
    if (!node || !isFinitePosition(node)) return null;
    coordinates.push([node.lon, node.lat]);
  }
  return coordinates;
}

function dedupConsecutiveNodeIds(nodeIds: readonly number[]) {
  const deduped: number[] = [];
  for (const nodeId of nodeIds) {
    if (deduped.at(-1) !== nodeId) deduped.push(nodeId);
  }
  return deduped;
}

function isClosedNodeIds(nodeIds: readonly number[]) {
  return nodeIds.length >= 2 && nodeIds[0] === nodeIds.at(-1);
}

function tagsFor(element: { tags?: Record<string, string> }) {
  return element.tags ?? {};
}

function hasTruthyTag(value: string | undefined) {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== "no";
}

const NON_BUILDING_PRIMARY_FEATURE_KEYS = new Set([
  "landuse",
  "natural",
  "water",
  "waterway",
  "boundary",
  "place",
  "highway",
  "area:highway",
  "railway",
  "aeroway",
  "route",
  "restriction",
  "enforcement",
  "geological",
]);

function isBuilding(tags: Record<string, string>) {
  return hasTruthyTag(tags["building"]) || hasTruthyTag(tags["building:part"]);
}

export function isIndependentNonBuildingRelation(
  tags: Record<string, string> | undefined,
): boolean {
  if (!tags) return false;
  let hasPrimaryFeature = false;
  let hasExplicitNoBuilding = false;
  for (const [key, value] of Object.entries(tags)) {
    if (typeof value !== "string") continue;
    const lower = key.toLowerCase();
    const trimmed = value.trim().toLowerCase();
    if (lower === "building" || lower === "building:part") {
      if (trimmed.length > 0 && trimmed !== "no") return false;
      if (trimmed === "no") hasExplicitNoBuilding = true;
      continue;
    }
    if (trimmed.length > 0 && trimmed !== "no" && NON_BUILDING_PRIMARY_FEATURE_KEYS.has(lower)) {
      hasPrimaryFeature = true;
    }
  }
  return hasPrimaryFeature || hasExplicitNoBuilding;
}

function isRoad(tags: Record<string, string>) {
  return Boolean(tags["highway"]?.trim());
}

function feature(
  id: string,
  properties: Record<string, string>,
  geometry: GeoJsonFeature["geometry"],
): GeoJsonFeature {
  return { type: "Feature", id, properties, geometry };
}

function unwrapLongitudeDelta(lon: number, refLon: number): number {
  let delta = lon - refLon;
  while (delta > 180) delta -= 360;
  while (delta < -180) delta += 360;
  return delta;
}

function fitsLocalLongitudeFrame(rings: readonly [number, number][][], refLon: number): boolean {
  let min = 0;
  let max = 0;
  for (const ring of rings) {
    for (const [lon] of ring) {
      const delta = unwrapLongitudeDelta(lon, refLon);
      min = Math.min(min, delta);
      max = Math.max(max, delta);
    }
  }
  return max - min < 180;
}

function toLocalMetreRing(
  ring: readonly [number, number][],
  refLon: number,
  refLat: number,
  cosLat: number,
): [number, number][] {
  return ring.map(([lon, lat]) => [
    unwrapLongitudeDelta(lon, refLon) * LOCAL_METRES_LON * cosLat,
    -(lat - refLat) * LOCAL_METRES_LAT,
  ]);
}

function ringEdgesTouchOrCross(
  ringA: readonly [number, number][],
  ringB: readonly [number, number][],
) {
  const edgesA = ringEdges(ringA as [number, number][]);
  const edgesB = ringEdges(ringB as [number, number][]);
  for (const [a1, a2] of edgesA) {
    for (const [b1, b2] of edgesB) {
      if (segmentsIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function ringEdgesCrossProper(
  ringA: readonly [number, number][],
  ringB: readonly [number, number][],
) {
  const edgesA = ringEdges(ringA as [number, number][]);
  const edgesB = ringEdges(ringB as [number, number][]);
  for (const [a1, a2] of edgesA) {
    for (const [b1, b2] of edgesB) {
      if (segmentsCrossProper(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function segmentContactPoint(
  a1: [number, number],
  a2: [number, number],
  b1: [number, number],
  b2: [number, number],
): [number, number] | null {
  if (!segmentsIntersect(a1, a2, b1, b2)) return null;
  const dx1 = a2[0] - a1[0];
  const dz1 = a2[1] - a1[1];
  const dx2 = b2[0] - b1[0];
  const dz2 = b2[1] - b1[1];
  const den = dx1 * dz2 - dz1 * dx2;
  if (Math.abs(den) > 1e-12) {
    const rx = b1[0] - a1[0];
    const rz = b1[1] - a1[1];
    const t = Math.max(0, Math.min(1, (rx * dz2 - rz * dx2) / den));
    return [a1[0] + t * dx1, a1[1] + t * dz1];
  }
  for (const p of [a1, a2]) {
    if (
      p[0] >= Math.min(b1[0], b2[0]) - 1e-9 &&
      p[0] <= Math.max(b1[0], b2[0]) + 1e-9 &&
      p[1] >= Math.min(b1[1], b2[1]) - 1e-9 &&
      p[1] <= Math.max(b1[1], b2[1]) + 1e-9
    ) {
      return p;
    }
  }
  return b1;
}

function distinctBoundaryContactCount(
  ringA: readonly [number, number][],
  ringB: readonly [number, number][],
): number {
  const edgesA = ringEdges(ringA as [number, number][]);
  const edgesB = ringEdges(ringB as [number, number][]);
  const contacts: [number, number][] = [];
  for (const [a1, a2] of edgesA) {
    for (const [b1, b2] of edgesB) {
      const pt = segmentContactPoint(a1, a2, b1, b2);
      if (!pt) continue;
      if (!contacts.some((c) => Math.hypot(c[0] - pt[0], c[1] - pt[1]) <= 1e-4)) {
        contacts.push(pt);
        if (contacts.length > 1) return contacts.length;
      }
    }
  }
  return contacts.length;
}

function collectBoundaryContactPoints(
  ringA: readonly [number, number][],
  ringB: readonly [number, number][],
): [number, number][] | null {
  if (ringsShareCollinearEdge(ringA, ringB) || ringEdgesCrossProper(ringA, ringB)) {
    return null;
  }
  const edgesA = ringEdges(ringA as [number, number][]);
  const edgesB = ringEdges(ringB as [number, number][]);
  const contacts: [number, number][] = [];
  for (const [a1, a2] of edgesA) {
    for (const [b1, b2] of edgesB) {
      const pt = segmentContactPoint(a1, a2, b1, b2);
      if (!pt) continue;
      if (!contacts.some((c) => Math.hypot(c[0] - pt[0], c[1] - pt[1]) <= 1e-4)) {
        contacts.push(pt);
      }
    }
  }
  return contacts;
}

function hasDisconnectingRingContactCycle(
  outer: readonly [number, number][],
  holes: ReadonlyArray<readonly [number, number][]>,
): boolean {
  const rings = [outer, ...holes];
  const points: [number, number][] = [];
  const edgePairs: Array<[number, number]> = [];
  const edgeKeys = new Set<string>();
  const addLink = (ringIdx: number, ptIdx: number) => {
    const key = `${ringIdx}:${ptIdx}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edgePairs.push([ringIdx, ptIdx]);
  };
  for (let i = 0; i < rings.length; i += 1) {
    for (let j = i + 1; j < rings.length; j += 1) {
      const pts = collectBoundaryContactPoints(rings[i]!, rings[j]!);
      if (pts === null) return true;
      for (const pt of pts) {
        let ptIdx = points.findIndex((c) => Math.hypot(c[0] - pt[0], c[1] - pt[1]) <= 1e-4);
        if (ptIdx < 0) {
          ptIdx = points.length;
          points.push(pt);
        }
        addLink(i, ptIdx);
        addLink(j, ptIdx);
      }
    }
  }
  const parent = Array.from({ length: rings.length + points.length }, (_, idx) => idx);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  for (const [ringIdx, ptIdx] of edgePairs) {
    const ra = find(ringIdx);
    const rb = find(rings.length + ptIdx);
    if (ra === rb) return true;
    parent[rb] = ra;
  }
  return false;
}

function ringContainedAllowingPointTouch(
  inner: { local: [number, number][]; absArea: number },
  outer: { local: [number, number][]; absArea: number },
): { contained: boolean; touchesBoundary: boolean } {
  if (outer.absArea <= inner.absArea + 1e-6) {
    return { contained: false, touchesBoundary: false };
  }
  if (
    ringsShareCollinearEdge(inner.local, outer.local) ||
    ringEdgesCrossProper(inner.local, outer.local)
  ) {
    return { contained: false, touchesBoundary: false };
  }
  if (!ringWithoutClosure(inner.local).every((point) => pointInRing(point, outer.local))) {
    return { contained: false, touchesBoundary: false };
  }
  const touchesBoundary = ringEdgesTouchOrCross(inner.local, outer.local);
  if (!touchesBoundary) {
    return { contained: true, touchesBoundary: false };
  }
  const areaTol = Math.min(1e-4, inner.absArea * 1e-3);
  const contained =
    polygonRingIntersectionArea(inner.local, outer.local) >= inner.absArea - areaTol;
  return { contained, touchesBoundary: contained };
}

function ringsShareCollinearEdge(
  ringA: readonly [number, number][],
  ringB: readonly [number, number][],
) {
  const edgesA = ringEdges(ringA as [number, number][]);
  const edgesB = ringEdges(ringB as [number, number][]);
  const eps = 1e-4;
  for (const [a1, a2] of edgesA) {
    const dx = a2[0] - a1[0];
    const dz = a2[1] - a1[1];
    const len = Math.hypot(dx, dz);
    if (len <= 1e-6) continue;
    const ux = dx / len;
    const uz = dz / len;
    for (const [b1, b2] of edgesB) {
      const rx1 = b1[0] - a1[0];
      const rz1 = b1[1] - a1[1];
      const rx2 = b2[0] - a1[0];
      const rz2 = b2[1] - a1[1];
      if (Math.abs(rx1 * uz - rz1 * ux) > eps || Math.abs(rx2 * uz - rz2 * ux) > eps) {
        continue;
      }
      const t1 = rx1 * ux + rz1 * uz;
      const t2 = rx2 * ux + rz2 * uz;
      if (Math.min(len, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2)) > eps) return true;
    }
  }
  return false;
}

function rotateAndOrientRing(ring: ValidatedRing, wantCcw: boolean): [number, number][] {
  const open = ring.coords.slice(0, -1);
  const isBefore = (a: readonly [number, number], b: readonly [number, number]) =>
    a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  // Compare unwrapped longitudes from a vertex-set anchor, but emit the original wrapped vertices.
  let anchor = open[0]!;
  for (const vertex of open) {
    if (isBefore(vertex, anchor)) anchor = vertex;
  }
  const unwrapped = open.map(([lon, lat]): [number, number] => [
    unwrapLongitudeDelta(lon, anchor[0]),
    lat,
  ]);
  const area = -signedRingArea(ring.local);
  const order = open.map((_, index) => index);
  if (wantCcw ? area < 0 : area > 0) order.reverse();
  let minPos = 0;
  for (let pos = 1; pos < order.length; pos += 1) {
    if (isBefore(unwrapped[order[pos]!]!, unwrapped[order[minPos]!]!)) minPos = pos;
  }
  const rotated = [...order.slice(minPos), ...order.slice(0, minPos)].map(
    (index): [number, number] => [open[index]![0], open[index]![1]],
  );
  rotated.push([rotated[0]![0], rotated[0]![1]]);
  return rotated;
}

function ringKey(ring: readonly [number, number][]) {
  return JSON.stringify(ring);
}

function isIgnoredCompareTag(key: string): boolean {
  return key === "type" || COMPARE_IGNORES.has(key) || key.startsWith("source:");
}

function hasExplicitNoBuildingTag(tags: Record<string, string>): boolean {
  const b = tags["building"]?.trim().toLowerCase();
  const p = tags["building:part"]?.trim().toLowerCase();
  return b === "no" || p === "no";
}

export function hasLegacyOuterTagConflict(
  wayTags: Record<string, string>,
  relTags: Record<string, string>,
  peerOuterWayTags: ReadonlyArray<Record<string, string>> = [],
): boolean {
  for (const [key, value] of Object.entries(wayTags)) {
    if (isIgnoredCompareTag(key)) continue;
    if (Object.hasOwn(relTags, key) && relTags[key] !== value) {
      return true;
    }
  }
  for (const peerTags of peerOuterWayTags) {
    for (const [key, value] of Object.entries(wayTags)) {
      if (isIgnoredCompareTag(key)) continue;
      if (peerTags[key] !== value) return true;
    }
    for (const [key, value] of Object.entries(peerTags)) {
      if (isIgnoredCompareTag(key)) continue;
      if (wayTags[key] !== value) return true;
    }
  }
  return false;
}

export function hasIndependentBuildingSemantics(
  wayTags: Record<string, string>,
  relTags: Record<string, string>,
) {
  if (hasTruthyTag(wayTags["building:part"])) return true;
  for (const [key, value] of Object.entries(wayTags)) {
    if (COMPARE_IGNORES.has(key) || key.startsWith("source:")) continue;
    if (key === "building") {
      if (!hasTruthyTag(relTags["building"]) || value !== relTags["building"]) return true;
      continue;
    }
    if (relTags[key] !== value) return true;
  }
  return false;
}

interface AssembledRing {
  coords: [number, number][];
  closedSingleWayIds: number[];
  memberWayIds: number[];
}

function stitchRoleRings(
  relationId: string,
  wayIds: readonly number[],
  ways: Map<number, OsmWay>,
  nodes: Map<number, OsmNode>,
  diagnostics: OsmConversionDiagnostic[],
  roleByWayId?: ReadonlyMap<number, "outer" | "inner" | "">,
): AssembledRing[] | null {
  const closedRings: AssembledRing[] = [];
  const openEntries: Array<{
    id: number;
    nodes: number[];
    coords: [number, number][];
    used: boolean;
  }> = [];
  let hasWayError = false;

  for (const wayId of [...wayIds].sort((a, b) => a - b)) {
    const way = ways.get(wayId);
    if (!way) {
      diagnostics.push({
        elementId: relationId,
        memberId: `way/${wayId}`,
        code: "MISSING_WAY_REF",
        severity: "error",
      });
      hasWayError = true;
      continue;
    }
    const deduped = dedupConsecutiveNodeIds(way.nodes);
    const coords = coordinatesForNodes(deduped, nodes);
    if (!coords) {
      diagnostics.push({
        elementId: relationId,
        memberId: `way/${wayId}`,
        code: "MISSING_NODE_REF",
        severity: "error",
      });
      hasWayError = true;
      continue;
    }
    const isClosedById = isClosedNodeIds(deduped);
    if (isClosedById) {
      if (deduped.length < 4) {
        diagnostics.push({
          elementId: relationId,
          memberId: `way/${wayId}`,
          code: "RING_TOO_FEW_VERTICES",
          severity: "error",
        });
        hasWayError = true;
        continue;
      }
      closedRings.push({ coords, closedSingleWayIds: [wayId], memberWayIds: [wayId] });
      continue;
    }
    if (deduped.length < 2) {
      diagnostics.push({
        elementId: relationId,
        memberId: `way/${wayId}`,
        code: "RING_TOO_FEW_VERTICES",
        severity: "error",
      });
      hasWayError = true;
      continue;
    }
    openEntries.push({ id: wayId, nodes: deduped, coords, used: false });
  }
  if (hasWayError) return null;

  if (openEntries.length > 0) {
    openEntries.sort((a, b) => a.id - b.id);
    const adjacency = new Map<number, Array<(typeof openEntries)[number]>>();
    const addAdj = (nodeId: number, entry: (typeof openEntries)[number]) => {
      const list = adjacency.get(nodeId);
      if (list) list.push(entry);
      else adjacency.set(nodeId, [entry]);
    };
    for (const entry of openEntries) {
      addAdj(entry.nodes[0]!, entry);
      addAdj(entry.nodes.at(-1)!, entry);
    }
    let hasAdjError = false;
    for (const [nodeId, incident] of [...adjacency.entries()].sort(([a], [b]) => a - b)) {
      if (incident.length % 2 !== 0) {
        diagnostics.push({
          elementId: relationId,
          memberId: `node/${nodeId}`,
          code: "OPEN_RING_DANGLING_OR_BRANCHED",
          severity: "error",
        });
        hasAdjError = true;
      }
    }
    if (hasAdjError) return null;

    type OpenWayEntry = (typeof openEntries)[number];
    const sameCoord = (a: readonly [number, number], b: readonly [number, number]) =>
      Math.abs(unwrapLongitudeDelta(a[0], b[0])) <= 1e-12 && Math.abs(a[1] - b[1]) <= 1e-12;

    const firstDistinctFrom = (
      coords: readonly [number, number][],
      index: number,
      step: 1 | -1,
    ): [number, number] | null => {
      const origin = coords[index]!;
      for (let k = index + step; k >= 0 && k < coords.length; k += step) {
        if (!sameCoord(coords[k]!, origin)) return coords[k]!;
      }
      return null;
    };

    const pickOuterStartEntry = (): { entry: OpenWayEntry; forward: boolean } | null => {
      let refLon: number | null = null;
      let bestRelLon = Infinity;
      let bestLon = Infinity;
      let bestLat = Infinity;
      let hasUnused = false;
      for (const entry of openEntries) {
        if (entry.used) continue;
        hasUnused = true;
        for (const [lon, lat] of entry.coords) {
          if (refLon === null) refLon = lon;
          const relLon = unwrapLongitudeDelta(lon, refLon);
          if (
            relLon < bestRelLon - 1e-12 ||
            (Math.abs(relLon - bestRelLon) <= 1e-12 && lat < bestLat - 1e-12)
          ) {
            bestRelLon = relLon;
            bestLon = lon;
            bestLat = lat;
          }
        }
      }
      if (!hasUnused) return null;

      const cosLat = Math.max(0.01, Math.cos((bestLat * Math.PI) / 180));
      let bestChoice: { entry: OpenWayEntry; forward: boolean; angle: number } | null = null;
      for (const entry of openEntries) {
        if (entry.used) continue;
        for (let k = 0; k < entry.coords.length; k += 1) {
          const coord = entry.coords[k]!;
          if (!sameCoord(coord, [bestLon, bestLat])) continue;
          for (const forward of [true, false] as const) {
            const nextCoord = firstDistinctFrom(entry.coords, k, forward ? 1 : -1);
            if (!nextCoord) continue;
            const angle = Math.atan2(
              nextCoord[1] - coord[1],
              unwrapLongitudeDelta(nextCoord[0], coord[0]) * cosLat,
            );
            if (
              !bestChoice ||
              angle > bestChoice.angle + 1e-12 ||
              (Math.abs(angle - bestChoice.angle) <= 1e-12 && entry.id < bestChoice.entry.id)
            ) {
              bestChoice = { entry, forward, angle };
            }
          }
        }
      }
      return bestChoice ? { entry: bestChoice.entry, forward: bestChoice.forward } : null;
    };

    const twoPi = Math.PI * 2;
    while (true) {
      const start = pickOuterStartEntry();
      if (!start) break;
      const startEntry = start.entry;
      startEntry.used = true;
      const startNodes = start.forward ? startEntry.nodes : [...startEntry.nodes].reverse();
      const startCoords = start.forward ? startEntry.coords : [...startEntry.coords].reverse();
      const nodeStack: number[] = [startNodes[0]!];
      const coordStack: [number, number][] = [startCoords[0]!];
      const edgeWayStack: number[] = [];

      const appendSegment = (
        segWayId: number,
        segNodes: readonly number[],
        segCoords: readonly [number, number][],
      ): boolean => {
        for (let k = 1; k < segNodes.length; k += 1) {
          const nodeId = segNodes[k]!;
          const coord = segCoords[k]!;
          nodeStack.push(nodeId);
          coordStack.push(coord);
          edgeWayStack.push(segWayId);
          const prevIdx = nodeStack.indexOf(nodeId);
          if (prevIdx >= 0 && prevIdx < nodeStack.length - 1) {
            const ringNodes = nodeStack.slice(prevIdx);
            const ringCoords = coordStack.slice(prevIdx);
            if (ringNodes.length < 4) {
              diagnostics.push({
                elementId: relationId,
                code: "RING_TOO_FEW_VERTICES",
                severity: "error",
              });
              return false;
            }
            const memberWayIds = [...new Set(edgeWayStack.slice(prevIdx))];
            closedRings.push({ coords: ringCoords, closedSingleWayIds: [], memberWayIds });
            nodeStack.length = prevIdx + 1;
            coordStack.length = prevIdx + 1;
            edgeWayStack.length = prevIdx;
          }
        }
        return true;
      };

      if (!appendSegment(startEntry.id, startNodes, startCoords)) return null;

      while (nodeStack.length > 1) {
        const cur = nodeStack[nodeStack.length - 1]!;
        const curCoord = coordStack[coordStack.length - 1]!;
        const prevCoord = coordStack[coordStack.length - 2]!;
        const candidates = (adjacency.get(cur) ?? []).filter((entry) => !entry.used);
        if (candidates.length === 0) {
          diagnostics.push({
            elementId: relationId,
            memberId: `node/${cur}`,
            code: "OPEN_RING_UNCLOSED",
            severity: "error",
          });
          return null;
        }
        candidates.sort((a, b) => a.id - b.id);
        const chainExplicitRoles = new Set<"outer" | "inner">();
        for (const wid of edgeWayStack) {
          const r = roleByWayId?.get(wid);
          if (r === "outer" || r === "inner") chainExplicitRoles.add(r);
        }
        const activeRole = chainExplicitRoles.size === 1 ? [...chainExplicitRoles][0]! : null;
        const roleCompatible = activeRole
          ? candidates.filter((candidate) => {
              const r = roleByWayId?.get(candidate.id) ?? "";
              return r === "" || r === activeRole;
            })
          : candidates;
        const branchCandidates = roleCompatible.length > 0 ? roleCompatible : candidates;
        let nextEntry = branchCandidates[0]!;
        if (branchCandidates.length > 1) {
          const cosLat = Math.max(0.01, Math.cos((curCoord[1] * Math.PI) / 180));
          const backAngle = Math.atan2(
            prevCoord[1] - curCoord[1],
            unwrapLongitudeDelta(prevCoord[0], curCoord[0]) * cosLat,
          );
          let bestTurn = Infinity;
          for (const candidate of branchCandidates) {
            const stepCoord =
              candidate.nodes[0] === cur
                ? (firstDistinctFrom(candidate.coords, 0, 1) ?? candidate.coords[1]!)
                : (firstDistinctFrom(candidate.coords, candidate.coords.length - 1, -1) ??
                  candidate.coords.at(-2)!);
            const outAngle = Math.atan2(
              stepCoord[1] - curCoord[1],
              unwrapLongitudeDelta(stepCoord[0], curCoord[0]) * cosLat,
            );
            let turn = (((outAngle - backAngle) % twoPi) + twoPi) % twoPi;
            if (turn <= 1e-12) turn = twoPi;
            if (turn < bestTurn - 1e-12) {
              bestTurn = turn;
              nextEntry = candidate;
            }
          }
        }
        nextEntry.used = true;
        if (nextEntry.nodes[0] === cur) {
          if (!appendSegment(nextEntry.id, nextEntry.nodes, nextEntry.coords)) return null;
        } else if (nextEntry.nodes.at(-1) === cur) {
          const revNodes = [...nextEntry.nodes].reverse();
          const revCoords = [...nextEntry.coords].reverse();
          if (!appendSegment(nextEntry.id, revNodes, revCoords)) return null;
        } else {
          diagnostics.push({
            elementId: relationId,
            memberId: `way/${nextEntry.id}`,
            code: "OPEN_RING_STITCH_MISMATCH",
            severity: "error",
          });
          return null;
        }
      }
    }
    const leftover = openEntries.find((entry) => !entry.used);
    if (leftover) {
      diagnostics.push({
        elementId: relationId,
        memberId: `way/${leftover.id}`,
        code: "RING_DEGENERATE_COORDINATES",
        severity: "error",
      });
      return null;
    }
  }

  return closedRings;
}

interface ValidatedRing extends AssembledRing {
  local: [number, number][];
  absArea: number;
}

function classifyMultipolygonRings(
  relationId: string,
  boundaryWayIds: readonly number[],
  roleByWayId: ReadonlyMap<number, "outer" | "inner" | "">,
  ways: Map<number, OsmWay>,
  nodes: Map<number, OsmNode>,
  diagnostics: OsmConversionDiagnostic[],
): { outers: ValidatedRing[]; inners: ValidatedRing[] } | null {
  if (!boundaryWayIds.some((wid) => roleByWayId.get(wid) !== "inner")) {
    diagnostics.push({ elementId: relationId, code: "NO_OUTER_RING", severity: "error" });
    return null;
  }

  const assembled = stitchRoleRings(
    relationId,
    [...boundaryWayIds].sort((a, b) => a - b),
    ways,
    nodes,
    diagnostics,
    roleByWayId,
  );
  if (!assembled || assembled.length === 0) return null;

  const refPoint = assembled[0]!.coords[0]!;
  if (
    !fitsLocalLongitudeFrame(
      assembled.map((ring) => ring.coords),
      refPoint[0],
    )
  ) {
    diagnostics.push({
      elementId: relationId,
      code: "NONLOCAL_BUILDING_LONGITUDES",
      severity: "error",
    });
    return null;
  }
  const cosLat = Math.max(0.01, Math.cos((refPoint[1] * Math.PI) / 180));

  const validatedRings: ValidatedRing[] = assembled.map((ring) => {
    const local = toLocalMetreRing(ring.coords, refPoint[0], refPoint[1], cosLat);
    return { ...ring, local, absArea: Math.abs(signedRingArea(local)) };
  });

  // Degree-scale EPSILON in shared geometry helpers is for metres; check ring validity in local metres.
  for (const ring of validatedRings) {
    if (ringWithoutClosure(ring.local).length < 3) {
      diagnostics.push({ elementId: relationId, code: "RING_TOO_FEW_VERTICES", severity: "error" });
      return null;
    }
    if (ring.absArea <= 1e-4) {
      diagnostics.push({ elementId: relationId, code: "RING_ZERO_AREA", severity: "error" });
      return null;
    }
    if (!isSimpleRing(ring.local)) {
      diagnostics.push({ elementId: relationId, code: "RING_SELF_INTERSECTS", severity: "error" });
      return null;
    }
  }

  const outers: ValidatedRing[] = [];
  const inners: ValidatedRing[] = [];
  const blankRings: ValidatedRing[] = [];
  for (const ring of validatedRings) {
    const hasExplicitOuter = ring.memberWayIds.some((wid) => roleByWayId.get(wid) === "outer");
    const hasExplicitInner = ring.memberWayIds.some((wid) => roleByWayId.get(wid) === "inner");
    if (hasExplicitOuter && hasExplicitInner) {
      diagnostics.push({
        elementId: relationId,
        code: "CONFLICTING_RING_ROLES",
        severity: "error",
      });
      return null;
    }
    if (hasExplicitOuter) outers.push(ring);
    else if (hasExplicitInner) inners.push(ring);
    else blankRings.push(ring);
  }

  // Classify blank-role rings by nesting depth; single-contact and disconnecting-cycle checks run on all inners below.
  for (const candidate of blankRings) {
    const containers: Array<{ absArea: number }> = [];
    for (const other of validatedRings) {
      if (other === candidate) continue;
      const containment = ringContainedAllowingPointTouch(candidate, other);
      if (containment.contained) {
        containers.push({ absArea: other.absArea });
      }
    }
    if (containers.length % 2 === 1) {
      inners.push(candidate);
    } else {
      outers.push(candidate);
    }
  }
  if (outers.length === 0) {
    diagnostics.push({ elementId: relationId, code: "NO_OUTER_RING", severity: "error" });
    return null;
  }

  return { outers, inners };
}

export function resolveNonBuildingOuterBuildingWayIds(
  relation: {
    id: number;
    members?: ReadonlyArray<OsmRelationMember>;
    tags?: Record<string, string>;
  },
  ways: ReadonlyMap<
    number,
    { id: number; nodes?: readonly number[]; tags?: Record<string, string> }
  >,
  nodes: ReadonlyMap<number, { id: number; lon?: number; lat?: number }>,
): number[] {
  const members = relation.members ?? [];
  const explicitOuterBuildingWayIds = new Set<number>();
  const blankBuildingWayIds = new Set<number>();
  const boundaryWayIds: number[] = [];
  const roleByWayId = new Map<number, "outer" | "inner" | "">();
  const seenRefs = new Set<number>();
  let memberError = false;

  for (const member of members) {
    const rawRole = (member.role ?? "").trim();
    const isBoundaryRole = rawRole === "" || rawRole === "outer" || rawRole === "inner";
    if (!isBoundaryRole) {
      if (member.type === "way") memberError = true;
      continue;
    }
    if (member.type !== "way") {
      memberError = true;
      continue;
    }
    if (seenRefs.has(member.ref)) {
      memberError = true;
      continue;
    }
    seenRefs.add(member.ref);
    boundaryWayIds.push(member.ref);
    const typedRole = rawRole as "outer" | "inner" | "";
    roleByWayId.set(member.ref, typedRole);
    const way = ways.get(member.ref);
    if (way && isBuilding(tagsFor(way))) {
      if (typedRole === "outer") explicitOuterBuildingWayIds.add(member.ref);
      else if (typedRole === "") blankBuildingWayIds.add(member.ref);
    }
  }

  const fallbackIds = [...new Set([...explicitOuterBuildingWayIds, ...blankBuildingWayIds])].sort(
    (a, b) => a - b,
  );
  if (blankBuildingWayIds.size === 0 || memberError) return fallbackIds;

  const validWays = new Map<number, OsmWay>();
  const validNodes = new Map<number, OsmNode>();
  for (const wid of boundaryWayIds) {
    const w = ways.get(wid);
    if (!w || !Array.isArray(w.nodes)) return fallbackIds;
    validWays.set(wid, {
      type: "way",
      id: w.id,
      nodes: [...w.nodes],
      ...(w.tags ? { tags: w.tags } : {}),
    });
    for (const nid of w.nodes) {
      const n = nodes.get(nid);
      if (!n || typeof n.lon !== "number" || typeof n.lat !== "number") return fallbackIds;
      validNodes.set(nid, { type: "node", id: n.id, lon: n.lon, lat: n.lat });
    }
  }

  const classified = classifyMultipolygonRings(
    `relation/${relation.id}`,
    boundaryWayIds,
    roleByWayId,
    validWays,
    validNodes,
    [],
  );
  if (!classified) return fallbackIds;

  const verifiedInnerWayIds = new Set<number>();
  for (const inner of classified.inners) {
    const hasContainer = classified.outers.some((outer) => {
      const containment = ringContainedAllowingPointTouch(inner, outer);
      return (
        containment.contained &&
        (!containment.touchesBoundary ||
          distinctBoundaryContactCount(inner.local, outer.local) <= 1)
      );
    });
    if (!hasContainer) continue;
    for (const wid of inner.memberWayIds) {
      verifiedInnerWayIds.add(wid);
    }
  }

  return [
    ...new Set([
      ...explicitOuterBuildingWayIds,
      ...[...blankBuildingWayIds].filter((wid) => !verifiedInnerWayIds.has(wid)),
    ]),
  ].sort((a, b) => a - b);
}

function resolveLegacyBuildingTags(
  relTags: Record<string, string>,
  outers: readonly ValidatedRing[],
  ways: ReadonlyMap<number, OsmWay>,
  declaredIndependentOuterWayIds: ReadonlySet<number>,
):
  | { ok: true; tags: Record<string, string>; reviewWayIds: number[]; matchingWayIds: number[] }
  | { ok: false } {
  if (outers.length === 0 || hasExplicitNoBuildingTag(relTags)) {
    return { ok: false };
  }
  const allClosedSingleWays = outers.every((ring) => ring.closedSingleWayIds.length === 1);
  if (allClosedSingleWays) {
    const outerWays: OsmWay[] = [];
    for (const ring of outers) {
      const wid = ring.closedSingleWayIds[0]!;
      const way = ways.get(wid);
      if (!way || !isBuilding(tagsFor(way))) return { ok: false };
      outerWays.push(way);
    }
    const outerTagsList = outerWays.map((w) => tagsFor(w));
    const mergedTags: Record<string, string> = {};
    const candidateKeys = new Set<string>();
    for (const tags of outerTagsList) {
      for (const key of Object.keys(tags)) {
        if (!isIgnoredCompareTag(key)) candidateKeys.add(key);
      }
    }
    for (const key of candidateKeys) {
      const firstVal = outerTagsList[0]![key];
      if (
        firstVal !== undefined &&
        outerTagsList.every((tags) => Object.hasOwn(tags, key) && tags[key] === firstVal)
      ) {
        mergedTags[key] = firstVal;
      }
    }
    if (outerTagsList.every((t) => hasTruthyTag(t["building"]))) {
      if (!hasTruthyTag(mergedTags["building"])) mergedTags["building"] = "yes";
    } else if (outerTagsList.every((t) => hasTruthyTag(t["building:part"]))) {
      if (!hasTruthyTag(mergedTags["building:part"])) mergedTags["building:part"] = "yes";
    } else {
      mergedTags["building"] = "yes";
    }
    const effectiveTags: Record<string, string> = { ...mergedTags, ...relTags };
    const reviewWayIds: number[] = [];
    const matchingWayIds: number[] = [];
    for (let idx = 0; idx < outerWays.length; idx += 1) {
      const way = outerWays[idx]!;
      const peerTags = outerTagsList.filter((_, peerIdx) => peerIdx !== idx);
      if (
        declaredIndependentOuterWayIds.has(way.id) ||
        hasLegacyOuterTagConflict(outerTagsList[idx]!, relTags, peerTags)
      ) {
        reviewWayIds.push(way.id);
      } else {
        matchingWayIds.push(way.id);
      }
    }
    return { ok: true, tags: effectiveTags, reviewWayIds, matchingWayIds };
  }

  const outerMemberIds = [...new Set(outers.flatMap((ring) => ring.memberWayIds))];
  if (outerMemberIds.length === 0) return { ok: false };
  const memberTagsList: Record<string, string>[] = [];
  for (const wid of outerMemberIds) {
    if (declaredIndependentOuterWayIds.has(wid)) return { ok: false };
    const way = ways.get(wid);
    if (!way || !isBuilding(tagsFor(way))) return { ok: false };
    memberTagsList.push(tagsFor(way));
  }
  for (let idx = 0; idx < memberTagsList.length; idx += 1) {
    const peerTags = memberTagsList.filter((_, peerIdx) => peerIdx !== idx);
    if (hasLegacyOuterTagConflict(memberTagsList[idx]!, relTags, peerTags)) {
      return { ok: false };
    }
  }
  const inheritedTags: Record<string, string> = {};
  for (const [key, value] of Object.entries(memberTagsList[0]!)) {
    if (!isIgnoredCompareTag(key)) inheritedTags[key] = value;
  }
  return {
    ok: true,
    tags: { ...inheritedTags, ...relTags },
    reviewWayIds: [],
    matchingWayIds: outers.flatMap((ring) => ring.closedSingleWayIds),
  };
}

function assembleBuildingMultipolygon(
  relation: OsmRelation,
  ways: Map<number, OsmWay>,
  nodes: Map<number, OsmNode>,
  diagnostics: OsmConversionDiagnostic[],
  options?: { legacyOuterTagged?: boolean },
): {
  feature: GeoJsonFeature;
  suppressedOuterCandidateIds: number[];
  legacyReviewWayIds?: number[];
  tags: Record<string, string>;
} | null {
  const relationId = `relation/${relation.id}`;
  const tags = tagsFor(relation);
  const boundaryWayIds: number[] = [];
  const roleByWayId = new Map<number, "outer" | "inner" | "">();
  const seenRefs = new Set<number>();
  let memberError = false;

  for (const member of relation.members) {
    const rawRole = (member.role ?? "").trim();
    const isBoundaryRole = rawRole === "" || rawRole === "outer" || rawRole === "inner";
    if (!isBoundaryRole) {
      if (member.type === "way") {
        diagnostics.push({
          elementId: relationId,
          memberId: `way/${member.ref}`,
          code: "UNSUPPORTED_BOUNDARY_ROLE",
          severity: "error",
        });
        memberError = true;
      }
      continue;
    }
    if (member.type !== "way") {
      diagnostics.push({
        elementId: relationId,
        memberId: `${member.type}/${member.ref}`,
        code: "UNSUPPORTED_BOUNDARY_MEMBER_TYPE",
        severity: "error",
      });
      memberError = true;
      continue;
    }
    if (seenRefs.has(member.ref)) {
      diagnostics.push({
        elementId: relationId,
        memberId: `way/${member.ref}`,
        code: "REPEATED_MEMBER_REF",
        severity: "error",
      });
      memberError = true;
      continue;
    }
    seenRefs.add(member.ref);
    boundaryWayIds.push(member.ref);
    roleByWayId.set(member.ref, rawRole as "outer" | "inner" | "");
  }
  if (memberError) return null;

  const classified = classifyMultipolygonRings(
    relationId,
    boundaryWayIds,
    roleByWayId,
    ways,
    nodes,
    diagnostics,
  );
  if (!classified) return null;
  const { outers, inners } = classified;

  const holesByOuter = outers.map(() => [] as typeof inners);
  for (const inner of inners) {
    const validContainers: Array<{ outerIndex: number; area: number }> = [];
    let touchedOrCrossedOuter = false;

    for (let outerIndex = 0; outerIndex < outers.length; outerIndex += 1) {
      const outer = outers[outerIndex]!;
      const containment = ringContainedAllowingPointTouch(inner, outer);
      if (containment.contained) {
        if (
          !containment.touchesBoundary ||
          distinctBoundaryContactCount(inner.local, outer.local) <= 1
        ) {
          validContainers.push({ outerIndex, area: outer.absArea });
        } else {
          touchedOrCrossedOuter = true;
        }
        continue;
      }
      if (ringEdgesTouchOrCross(inner.local, outer.local)) {
        touchedOrCrossedOuter = true;
      }
    }

    if (validContainers.length === 0) {
      diagnostics.push({
        elementId: relationId,
        code: touchedOrCrossedOuter ? "HOLE_TOUCHES_OR_CROSSES_OUTER" : "UNCONTAINED_HOLE",
        severity: "error",
      });
      return null;
    }
    validContainers.sort((a, b) => a.area - b.area);
    if (
      validContainers.length > 1 &&
      Math.abs(validContainers[1]!.area - validContainers[0]!.area) <= 1e-6
    ) {
      diagnostics.push({ elementId: relationId, code: "AMBIGUOUS_HOLE_OUTER", severity: "error" });
      return null;
    }
    holesByOuter[validContainers[0]!.outerIndex]!.push(inner);
  }

  for (let outerIndex = 0; outerIndex < holesByOuter.length; outerIndex += 1) {
    const holes = holesByOuter[outerIndex]!;
    for (let a = 0; a < holes.length; a += 1) {
      for (let b = a + 1; b < holes.length; b += 1) {
        if (
          polygonsHaveAreaOverlap(
            { type: "Polygon", coordinates: [holes[a]!.local] },
            { type: "Polygon", coordinates: [holes[b]!.local] },
          ) ||
          ringsShareCollinearEdge(holes[a]!.local, holes[b]!.local)
        ) {
          diagnostics.push({ elementId: relationId, code: "OVERLAPPING_HOLES", severity: "error" });
          return null;
        }
      }
    }
    if (
      holes.length > 0 &&
      hasDisconnectingRingContactCycle(
        outers[outerIndex]!.local,
        holes.map((hole) => hole.local),
      )
    ) {
      diagnostics.push({ elementId: relationId, code: "OVERLAPPING_HOLES", severity: "error" });
      return null;
    }
  }

  const localComponents = outers.map((outer, index) => ({
    type: "Polygon" as const,
    coordinates: [outer.local, ...holesByOuter[index]!.map((hole) => hole.local)],
  }));
  for (let a = 0; a < localComponents.length; a += 1) {
    for (let b = a + 1; b < localComponents.length; b += 1) {
      const sharesRingEdge = localComponents[a]!.coordinates.some((ringA) =>
        localComponents[b]!.coordinates.some((ringB) => ringsShareCollinearEdge(ringA, ringB)),
      );
      if (polygonsHaveAreaOverlap(localComponents[a]!, localComponents[b]!) || sharesRingEdge) {
        diagnostics.push({
          elementId: relationId,
          code: "MULTIPOLYGON_COMPONENTS_OVERLAP",
          severity: "error",
        });
        return null;
      }
    }
  }

  const canonicalComponents = outers
    .map((outer, index) => {
      const canonicalOuter = rotateAndOrientRing(outer, true);
      const canonicalHoles = holesByOuter[index]!.map((hole) =>
        rotateAndOrientRing(hole, false),
      ).sort((a, b) => ringKey(a).localeCompare(ringKey(b)));
      return [canonicalOuter, ...canonicalHoles];
    })
    .sort((a, b) => ringKey(a[0]!).localeCompare(ringKey(b[0]!)));

  const geometry: GeoJsonFeature["geometry"] =
    canonicalComponents.length === 1
      ? { type: "Polygon", coordinates: canonicalComponents[0]! }
      : { type: "MultiPolygon", coordinates: canonicalComponents };

  let effectiveTags = tags;
  let suppressedOuterCandidateIds = outers.flatMap((ring) => ring.closedSingleWayIds);
  let legacyReviewWayIds: number[] | undefined;
  if (options?.legacyOuterTagged) {
    const declaredIndependent = new Set(relation.independentOuterWayIds ?? []);
    const resolved = resolveLegacyBuildingTags(tags, outers, ways, declaredIndependent);
    if (!resolved.ok) {
      for (const wayId of resolveNonBuildingOuterBuildingWayIds(relation, ways, nodes)) {
        diagnostics.push({
          elementId: relationId,
          memberId: `way/${wayId}`,
          code: "OUTER_TAGGED_BUILDING_MULTIPOLYGON",
          severity: "error",
        });
      }
      return null;
    }
    effectiveTags = resolved.tags;
    suppressedOuterCandidateIds = resolved.matchingWayIds;
    legacyReviewWayIds = resolved.reviewWayIds;
  }

  return {
    feature: feature(relationId, effectiveTags, geometry),
    suppressedOuterCandidateIds,
    ...(legacyReviewWayIds !== undefined ? { legacyReviewWayIds } : {}),
    tags: effectiveTags,
  };
}

export function osmOverpassToGeoJsonWithDiagnostics(
  snapshot: OsmOverpassSnapshot,
): OsmConversionResult {
  if (!Number.isFinite(snapshot.version) || !Array.isArray(snapshot.elements)) {
    throw new Error("OSM_OVERPASS_SNAPSHOT_INVALID");
  }
  const nodes = new Map<number, OsmNode>();
  const ways = new Map<number, OsmWay>();
  const relations: OsmRelation[] = [];
  const seenRelationIds = new Set<number>();
  const duplicateKeys = new Set<string>();

  for (const element of snapshot.elements) {
    if (element.type === "node") {
      if (nodes.has(element.id)) duplicateKeys.add(`node/${element.id}`);
      nodes.set(element.id, element);
    } else if (element.type === "way") {
      if (ways.has(element.id)) duplicateKeys.add(`way/${element.id}`);
      ways.set(element.id, element);
    } else if (element.type === "relation") {
      if (seenRelationIds.has(element.id)) duplicateKeys.add(`relation/${element.id}`);
      seenRelationIds.add(element.id);
      relations.push(element);
    }
  }
  if (duplicateKeys.size > 0) {
    throw new Error(`OSM_OVERPASS_DUPLICATE_ELEMENT:${[...duplicateKeys].sort().join(",")}`);
  }

  const multipolygonRelations = relations
    .filter((relation) => tagsFor(relation)["type"] === "multipolygon")
    .sort((a, b) => a.id - b.id);

  const diagnostics: OsmConversionDiagnostic[] = [];
  const relationFeatures: GeoJsonFeature[] = [];
  const suppressedOuterWayIds = new Set<number>();
  const reviewedOuterWayIds = new Set<number>();
  const buildingMultipolygonWayIds = new Set<number>();
  const assembledBuildingRelations: Array<{
    relationId: number;
    assembled: NonNullable<ReturnType<typeof assembleBuildingMultipolygon>>;
    reviewWayIds: number[];
    matchingWayIds: number[];
  }> = [];

  const registerBoundaryWays = (relation: OsmRelation) => {
    for (const member of relation.members) {
      const role = (member.role ?? "").trim();
      if (member.type === "way" && (role === "" || role === "outer" || role === "inner")) {
        buildingMultipolygonWayIds.add(member.ref);
      }
    }
  };

  for (const relation of multipolygonRelations) {
    const relTags = tagsFor(relation);
    const legacyOuterTagged = !isBuilding(relTags);
    if (legacyOuterTagged) {
      if (isIndependentNonBuildingRelation(relTags)) {
        continue;
      }
      if (resolveNonBuildingOuterBuildingWayIds(relation, ways, nodes).length === 0) {
        continue;
      }
    }
    registerBoundaryWays(relation);
    const assembled = assembleBuildingMultipolygon(relation, ways, nodes, diagnostics, {
      legacyOuterTagged,
    });
    if (!assembled) {
      continue;
    }
    if (legacyOuterTagged && assembled.legacyReviewWayIds !== undefined) {
      for (const wayId of assembled.legacyReviewWayIds) {
        reviewedOuterWayIds.add(wayId);
      }
      assembledBuildingRelations.push({
        relationId: relation.id,
        assembled,
        reviewWayIds: assembled.legacyReviewWayIds,
        matchingWayIds: assembled.suppressedOuterCandidateIds,
      });
      continue;
    }
    const reviewWayIds: number[] = [];
    const matchingWayIds: number[] = [];
    const declaredIndependentOuterWayIds = new Set(relation.independentOuterWayIds ?? []);
    for (const wayId of assembled.suppressedOuterCandidateIds) {
      const way = ways.get(wayId);
      if (!way) continue;
      const wayTags = tagsFor(way);
      if (!isBuilding(wayTags)) continue;
      if (
        declaredIndependentOuterWayIds.has(wayId) ||
        hasIndependentBuildingSemantics(wayTags, assembled.tags)
      ) {
        reviewWayIds.push(wayId);
        reviewedOuterWayIds.add(wayId);
      } else {
        matchingWayIds.push(wayId);
      }
    }
    assembledBuildingRelations.push({
      relationId: relation.id,
      assembled,
      reviewWayIds,
      matchingWayIds,
    });
  }

  for (const entry of assembledBuildingRelations) {
    const suppressedForRelation: number[] = [];
    for (const wayId of entry.reviewWayIds) {
      diagnostics.push({
        elementId: `relation/${entry.relationId}`,
        memberId: `way/${wayId}`,
        code: "STANDALONE_OUTER_REQUIRES_REVIEW",
        severity: "review",
      });
    }
    for (const wayId of entry.matchingWayIds) {
      if (reviewedOuterWayIds.has(wayId)) {
        diagnostics.push({
          elementId: `relation/${entry.relationId}`,
          memberId: `way/${wayId}`,
          code: "STANDALONE_OUTER_REQUIRES_REVIEW",
          severity: "review",
        });
      } else {
        suppressedOuterWayIds.add(wayId);
        suppressedForRelation.push(wayId);
      }
    }
    if (suppressedForRelation.length > 0) {
      entry.assembled.feature.aliasIds = [...new Set(suppressedForRelation)]
        .sort((a, b) => a - b)
        .map((id) => `way/${id}`);
    }
    relationFeatures.push(entry.assembled.feature);
  }

  const standaloneFeatures: GeoJsonFeature[] = [];
  const sortedWays = [...ways.values()].sort((a, b) => a.id - b.id);
  for (const way of sortedWays) {
    const tags = tagsFor(way);
    const deduped = dedupConsecutiveNodeIds(way.nodes);
    const coordinates = coordinatesForNodes(deduped, nodes);
    if (!coordinates) {
      if (
        isBuilding(tags) &&
        (!suppressedOuterWayIds.has(way.id) || reviewedOuterWayIds.has(way.id)) &&
        !buildingMultipolygonWayIds.has(way.id)
      ) {
        diagnostics.push({
          elementId: `way/${way.id}`,
          code: "MISSING_NODE_REF",
          severity: "error",
        });
      }
      continue;
    }
    if (isBuilding(tags)) {
      if (suppressedOuterWayIds.has(way.id) && !reviewedOuterWayIds.has(way.id)) continue;
      if (!isClosedNodeIds(deduped)) {
        if (buildingMultipolygonWayIds.has(way.id)) continue;
        diagnostics.push({
          elementId: `way/${way.id}`,
          code: "OPEN_RING_UNCLOSED",
          severity: "error",
        });
        continue;
      }
      const refPoint = coordinates[0]!;
      if (!fitsLocalLongitudeFrame([coordinates], refPoint[0])) {
        diagnostics.push({
          elementId: `way/${way.id}`,
          code: "NONLOCAL_BUILDING_LONGITUDES",
          severity: "error",
        });
        continue;
      }
      const cosLat = Math.max(0.01, Math.cos((refPoint[1] * Math.PI) / 180));
      const local = toLocalMetreRing(coordinates, refPoint[0], refPoint[1], cosLat);
      if (coordinates.length < 4 || ringWithoutClosure(local).length < 3) {
        diagnostics.push({
          elementId: `way/${way.id}`,
          code: "RING_TOO_FEW_VERTICES",
          severity: "error",
        });
        continue;
      }
      const localArea = signedRingArea(local);
      if (Math.abs(localArea) <= 1e-4) {
        diagnostics.push({
          elementId: `way/${way.id}`,
          code: "RING_ZERO_AREA",
          severity: "error",
        });
        continue;
      }
      if (!isSimpleRing(local)) {
        diagnostics.push({
          elementId: `way/${way.id}`,
          code: "RING_SELF_INTERSECTS",
          severity: "error",
        });
        continue;
      }
      // Local north is -Z: positive X/Z area is clockwise in longitude/latitude.
      const reversed = localArea > 0;
      const standalone = feature(`way/${way.id}`, tags, {
        type: "Polygon",
        coordinates: [reversed ? coordinates.reverse() : coordinates],
      });
      if (reversed) standalone.osmWayReversed = true;
      standaloneFeatures.push(standalone);
      continue;
    }
    if (isRoad(tags) && coordinates.length >= 2) {
      standaloneFeatures.push(feature(`way/${way.id}`, tags, { type: "LineString", coordinates }));
    }
  }

  diagnostics.sort(
    (a, b) =>
      a.elementId.localeCompare(b.elementId) ||
      a.code.localeCompare(b.code) ||
      (a.memberId ?? "").localeCompare(b.memberId ?? ""),
  );

  return {
    collection: {
      type: "FeatureCollection",
      features: [...relationFeatures, ...standaloneFeatures],
    },
    diagnostics,
  };
}

export function osmOverpassToGeoJson(snapshot: OsmOverpassSnapshot): GeoJsonFeatureCollection {
  const result = osmOverpassToGeoJsonWithDiagnostics(snapshot);
  const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      `OSM_CONVERSION_FAILED:${errors.map((diagnostic) => `${diagnostic.code}:${diagnostic.elementId}`).join(",")}`,
    );
  }
  return result.collection;
}
