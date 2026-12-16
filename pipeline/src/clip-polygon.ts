import {
  cleanConvexPolygon,
  convexIntersectionArea,
  isSimpleRing,
  pointInRing,
  polygonMinLocalNeck,
  polygonMinOrientedWidth,
  polygonRingIntersectionArea,
  polygonsHaveAreaOverlap,
  polygonsOf,
  polygonSurfaceArea,
  ringEdges,
  ringWithoutClosure,
  segmentsCrossProper,
  segmentsIntersect,
  signedRingArea,
  subtractConvexPolygon,
  surfaceArea,
  surfaceContains,
  surfaceToConvexPieces,
  validateSurfaceGeometry,
} from "../../src/world/geometry";
import type {
  LinearRing,
  PolygonGeometry,
  Position2,
  SurfaceGeometry,
} from "../../src/world/schema";

export const CLIP_SNAP_GRID_METRES = 1e-4;
const CLIP_SNAP_SCALE = 1 / CLIP_SNAP_GRID_METRES;
const ORIGINAL_VERTEX_MATCH_METRES = 5e-5;
const MITER_LIMIT = 4;
const BOUNDARY_CONTACT_TOL_METRES = 1e-4;
const COLLINEAR_PERP_NEW_METRES = 1e-4;
const COLLINEAR_PERP_ORIG_METRES = 1e-6;
const MICRO_EDGE_COLLAPSE_METRES = 0.05;
const ARC_CHORD_TOL_METRES = 0.015;
const SIMPLIFY_BLOCKER_GUARD_METRES = 0.005;
const CLEARANCE_OVERLAP_EPSILON_M2 = 1e-4;

export interface SubtractBlockersOptions {
  /** Unexpanded convex blockers verified to have zero residual overlap after snapping. */
  rawBlockers?: ReadonlyArray<readonly Position2[]>;
  minComponentArea?: number;
  minComponentWidth?: number;
  minComponentNeck?: number;
}

export interface SubtractBlockersResult {
  geometry: SurfaceGeometry;
  originalArea: number;
  keptArea: number;
  cutArea: number;
  droppedArea: number;
}

interface CanonicalVertex {
  id: number;
  pos: Position2;
  isOriginal: boolean;
}

function comparePos(a: readonly [number, number], b: readonly [number, number]): number {
  return a[0] - b[0] || a[1] - b[1];
}

function compareRings(a: readonly Position2[], b: readonly Position2[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = comparePos(a[i]!, b[i]!);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

function convexBounds(poly: readonly Position2[]) {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of poly) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minZ, maxX, maxZ };
}

function boundsOverlap(
  a: { minX: number; minZ: number; maxX: number; maxZ: number },
  b: { minX: number; minZ: number; maxX: number; maxZ: number },
): boolean {
  return !(
    a.maxX + 1e-7 < b.minX ||
    b.maxX + 1e-7 < a.minX ||
    a.maxZ + 1e-7 < b.minZ ||
    b.maxZ + 1e-7 < a.minZ
  );
}

function intersectLines(
  p1: Position2,
  d1: Position2,
  p2: Position2,
  d2: Position2,
): Position2 | null {
  const det = d1[0] * d2[1] - d1[1] * d2[0];
  if (Math.abs(det) <= 1e-12) return null;
  const rx = p2[0] - p1[0];
  const rz = p2[1] - p1[1];
  const t = (rx * d2[1] - rz * d2[0]) / det;
  return [p1[0] + t * d1[0], p1[1] + t * d1[1]];
}

function pruneNearCollinearConvex(points: readonly Position2[]): Position2[] {
  const pts = [...points];
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    for (let i = 0; i < pts.length; i += 1) {
      const prev = pts[(i - 1 + pts.length) % pts.length]!;
      const cur = pts[i]!;
      const next = pts[(i + 1) % pts.length]!;
      const dx1 = cur[0] - prev[0];
      const dz1 = cur[1] - prev[1];
      const dx2 = next[0] - cur[0];
      const dz2 = next[1] - cur[1];
      if (dx1 * dx2 + dz1 * dz2 <= 0) continue;
      const spanLen = Math.hypot(next[0] - prev[0], next[1] - prev[1]);
      if (spanLen <= 1e-9) continue;
      const perp =
        Math.abs(
          (next[0] - prev[0]) * (cur[1] - prev[1]) - (next[1] - prev[1]) * (cur[0] - prev[0]),
        ) / spanLen;
      if (perp <= 1e-7) {
        pts.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return pts;
}

/** Outwardly expands a convex polygon by `margin` metres using bevel-capped miters so sharp corners stay bounded and strictly convex. */
export function expandConvexPolygon(poly: readonly Position2[], margin: number): Position2[] {
  const cleaned = pruneNearCollinearConvex(cleanConvexPolygon(poly));
  if (cleaned.length < 3 || !Number.isFinite(margin) || margin <= 0) return cleaned;

  const n = cleaned.length;
  const dirs: Position2[] = [];
  const normals: Position2[] = [];
  const shiftedStarts: Position2[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = cleaned[i]!;
    const b = cleaned[(i + 1) % n]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len <= 1e-9) return cleaned;
    const ux = dx / len;
    const uz = dz / len;
    // Outward normal for a CCW edge points to its right.
    const nx = uz;
    const nz = -ux;
    dirs.push([ux, uz]);
    normals.push([nx, nz]);
    shiftedStarts.push([a[0] + nx * margin, a[1] + nz * margin]);
  }

  const out: Position2[] = [];
  const minCosHalf = 1 / MITER_LIMIT;
  for (let i = 0; i < n; i += 1) {
    const prevIdx = (i - 1 + n) % n;
    const v = cleaned[i]!;
    const nPrev = normals[prevIdx]!;
    const nCur = normals[i]!;
    const dPrev = dirs[prevIdx]!;
    const dCur = dirs[i]!;
    const pPrev = shiftedStarts[prevIdx]!;
    const pCur = shiftedStarts[i]!;

    const sumX = nPrev[0] + nCur[0];
    const sumZ = nPrev[1] + nCur[1];
    const sumLen = Math.hypot(sumX, sumZ);
    const miterPoint = intersectLines(pPrev, dPrev, pCur, dCur);
    const cosHalf = sumLen > 1e-9 ? (sumX * nCur[0] + sumZ * nCur[1]) / sumLen : 0;

    if (miterPoint && cosHalf > minCosHalf) {
      out.push(miterPoint);
    } else if (sumLen > 1e-9) {
      // Bevel perpendicular to the outward bisector at distance `margin` from vertex `v`.
      const bx = sumX / sumLen;
      const bz = sumZ / sumLen;
      const bevelOrigin: Position2 = [v[0] + bx * margin, v[1] + bz * margin];
      const bevelDir: Position2 = [-bz, bx];
      const q1 = intersectLines(pPrev, dPrev, bevelOrigin, bevelDir) ?? [
        v[0] + nPrev[0] * margin,
        v[1] + nPrev[1] * margin,
      ];
      const q2 = intersectLines(pCur, dCur, bevelOrigin, bevelDir) ?? [
        v[0] + nCur[0] * margin,
        v[1] + nCur[1] * margin,
      ];
      out.push(q1, q2);
    } else {
      out.push(
        [v[0] + nPrev[0] * margin, v[1] + nPrev[1] * margin],
        [v[0] + nCur[0] * margin, v[1] + nCur[1] * margin],
      );
    }
  }
  return cleanConvexPolygon(out);
}

// --- osm.ts-grade strict polygon / multipolygon topology checks (fail-closed) ---

function ringsShareCollinearEdge(
  ringA: readonly Position2[],
  ringB: readonly Position2[],
): boolean {
  const edgesA = ringEdges(ringA as Position2[]);
  const edgesB = ringEdges(ringB as Position2[]);
  const eps = BOUNDARY_CONTACT_TOL_METRES;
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
      if (Math.abs(rx1 * uz - rz1 * ux) > eps || Math.abs(rx2 * uz - rz2 * ux) > eps) continue;
      const t1 = rx1 * ux + rz1 * uz;
      const t2 = rx2 * ux + rz2 * uz;
      if (Math.min(len, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2)) > eps) return true;
    }
  }
  return false;
}

function ringEdgesCrossProper(ringA: readonly Position2[], ringB: readonly Position2[]): boolean {
  const edgesA = ringEdges(ringA as Position2[]);
  const edgesB = ringEdges(ringB as Position2[]);
  for (const [a1, a2] of edgesA) {
    for (const [b1, b2] of edgesB) {
      if (segmentsCrossProper(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function ringEdgesTouchOrCross(ringA: readonly Position2[], ringB: readonly Position2[]): boolean {
  const edgesA = ringEdges(ringA as Position2[]);
  const edgesB = ringEdges(ringB as Position2[]);
  for (const [a1, a2] of edgesA) {
    for (const [b1, b2] of edgesB) {
      if (segmentsIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function segmentContactPoint(
  a1: Position2,
  a2: Position2,
  b1: Position2,
  b2: Position2,
): Position2 | null {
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

function collectBoundaryContactPoints(
  ringA: readonly Position2[],
  ringB: readonly Position2[],
): Position2[] | null {
  if (ringsShareCollinearEdge(ringA, ringB) || ringEdgesCrossProper(ringA, ringB)) return null;
  const edgesA = ringEdges(ringA as Position2[]);
  const edgesB = ringEdges(ringB as Position2[]);
  const contacts: Position2[] = [];
  for (const [a1, a2] of edgesA) {
    for (const [b1, b2] of edgesB) {
      const pt = segmentContactPoint(a1, a2, b1, b2);
      if (!pt) continue;
      if (
        !contacts.some((c) => Math.hypot(c[0] - pt[0], c[1] - pt[1]) <= BOUNDARY_CONTACT_TOL_METRES)
      ) {
        contacts.push(pt);
      }
    }
  }
  return contacts;
}

function distinctBoundaryContactCount(
  ringA: readonly Position2[],
  ringB: readonly Position2[],
): number {
  const contacts = collectBoundaryContactPoints(ringA, ringB);
  return contacts === null ? Infinity : contacts.length;
}

function hasDisconnectingRingContactCycle(
  outer: readonly Position2[],
  holes: ReadonlyArray<readonly Position2[]>,
): boolean {
  const rings = [outer, ...holes];
  const points: Position2[] = [];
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
        let ptIdx = points.findIndex(
          (c) => Math.hypot(c[0] - pt[0], c[1] - pt[1]) <= BOUNDARY_CONTACT_TOL_METRES,
        );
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

function ringContainedAllowingSinglePointTouch(
  innerRing: LinearRing,
  innerAbsArea: number,
  outerRing: LinearRing,
  outerAbsArea: number,
): boolean {
  if (outerAbsArea <= innerAbsArea + 1e-6) return false;
  if (ringsShareCollinearEdge(innerRing, outerRing) || ringEdgesCrossProper(innerRing, outerRing)) {
    return false;
  }
  if (!ringWithoutClosure(innerRing).every((pt) => pointInRing(pt, outerRing))) return false;
  if (!ringEdgesTouchOrCross(innerRing, outerRing)) return true;
  if (distinctBoundaryContactCount(innerRing, outerRing) > 1) return false;
  const areaTol = Math.min(1e-4, innerAbsArea * 1e-3);
  return polygonRingIntersectionArea(innerRing, outerRing) >= innerAbsArea - areaTol;
}

/** Validates both base geometry invariants and osm.ts-grade ring contact-cycle topology. */
export function hasValidSurfaceTopology(geometry: SurfaceGeometry): boolean {
  if (validateSurfaceGeometry(geometry).length > 0) return false;
  const polygons = polygonsOf(geometry);
  for (const polygon of polygons) {
    const [outer, ...holes] = polygon.coordinates;
    if (!outer || outer.length < 4 || !isSimpleRing(outer)) return false;
    const outerArea = Math.abs(signedRingArea(outer));
    if (outerArea <= 1e-6) return false;
    for (const hole of holes) {
      if (hole.length < 4 || !isSimpleRing(hole)) return false;
      const holeArea = Math.abs(signedRingArea(hole));
      if (holeArea <= 1e-6) return false;
      if (!ringContainedAllowingSinglePointTouch(hole, holeArea, outer, outerArea)) return false;
    }
    for (let a = 0; a < holes.length; a += 1) {
      for (let b = a + 1; b < holes.length; b += 1) {
        if (
          polygonsHaveAreaOverlap(
            { type: "Polygon", coordinates: [holes[a]!] },
            { type: "Polygon", coordinates: [holes[b]!] },
          ) ||
          ringsShareCollinearEdge(holes[a]!, holes[b]!)
        ) {
          return false;
        }
      }
    }
    if (holes.length > 0 && hasDisconnectingRingContactCycle(outer, holes)) return false;
  }
  for (let a = 0; a < polygons.length; a += 1) {
    for (let b = a + 1; b < polygons.length; b += 1) {
      const sharesEdge = polygons[a]!.coordinates.some((ringA) =>
        polygons[b]!.coordinates.some((ringB) => ringsShareCollinearEdge(ringA, ringB)),
      );
      if (polygonsHaveAreaOverlap(polygons[a]!, polygons[b]!) || sharesEdge) return false;
    }
  }
  return true;
}

// --- Selective vertex snapping & deterministic boundary stitching ---

class SelectiveVertexRegistry {
  readonly vertices: CanonicalVertex[] = [];
  private readonly originals: CanonicalVertex[] = [];
  private readonly gridMap = new Map<string, number>();

  constructor(subject: SurfaceGeometry) {
    const rawOriginals: Position2[] = [];
    for (const poly of polygonsOf(subject)) {
      for (const ring of poly.coordinates) {
        for (const pt of ringWithoutClosure(ring)) {
          rawOriginals.push([pt[0], pt[1]]);
        }
      }
    }
    rawOriginals.sort(comparePos);
    for (const pt of rawOriginals) {
      if (
        this.originals.some(
          (existing) => Math.hypot(existing.pos[0] - pt[0], existing.pos[1] - pt[1]) <= 1e-9,
        )
      ) {
        continue;
      }
      const vertex: CanonicalVertex = { id: this.vertices.length, pos: pt, isOriginal: true };
      this.vertices.push(vertex);
      this.originals.push(vertex);
    }
  }

  resolve(pt: Position2): number {
    let bestOrig: CanonicalVertex | null = null;
    let bestOrigDist = ORIGINAL_VERTEX_MATCH_METRES;
    for (const orig of this.originals) {
      const d = Math.hypot(pt[0] - orig.pos[0], pt[1] - orig.pos[1]);
      if (d <= bestOrigDist) {
        if (d < bestOrigDist || (bestOrig && orig.id < bestOrig.id)) {
          bestOrigDist = d;
          bestOrig = orig;
        }
      }
    }
    if (bestOrig) return bestOrig.id;

    const ix = Math.round(pt[0] * CLIP_SNAP_SCALE);
    const iz = Math.round(pt[1] * CLIP_SNAP_SCALE);
    const snappedPos: Position2 = [ix / CLIP_SNAP_SCALE, iz / CLIP_SNAP_SCALE];
    for (const orig of this.originals) {
      if (
        Math.hypot(snappedPos[0] - orig.pos[0], snappedPos[1] - orig.pos[1]) <=
        ORIGINAL_VERTEX_MATCH_METRES
      ) {
        return orig.id;
      }
    }
    const key = `${ix}:${iz}`;
    const existingId = this.gridMap.get(key);
    if (existingId !== undefined) return existingId;
    const id = this.vertices.length;
    this.vertices.push({ id, pos: snappedPos, isOriginal: false });
    this.gridMap.set(key, id);
    return id;
  }
}

function canonicalizeBlockerOrder(blockers: ReadonlyArray<readonly Position2[]>): Position2[][] {
  const cleaned = blockers
    .map((poly) => cleanConvexPolygon(poly))
    .filter((poly) => poly.length >= 3 && Math.abs(signedRingArea(poly)) > 1e-9)
    .map((poly) => {
      let minIdx = 0;
      for (let i = 1; i < poly.length; i += 1) {
        if (comparePos(poly[i]!, poly[minIdx]!) < 0) minIdx = i;
      }
      const rotated = [...poly.slice(minIdx), ...poly.slice(0, minIdx)];
      return {
        poly: rotated,
        bounds: convexBounds(rotated),
        area: Math.abs(signedRingArea(rotated)),
      };
    });
  cleaned.sort(
    (a, b) =>
      a.bounds.minX - b.bounds.minX ||
      a.bounds.minZ - b.bounds.minZ ||
      a.bounds.maxX - b.bounds.maxX ||
      a.bounds.maxZ - b.bounds.maxZ ||
      b.area - a.area ||
      compareRings(a.poly, b.poly),
  );
  return cleaned.map((entry) => entry.poly);
}

function subdivideSnappedHalfEdges(
  pieces: readonly number[][],
  vertices: readonly CanonicalVertex[],
): Array<[number, number]> {
  const activeIds = new Set<number>();
  for (const piece of pieces) {
    for (const vid of piece) activeIds.add(vid);
  }
  const activeVertices = [...activeIds].map((id) => vertices[id]!);
  const splitCache = new Map<string, number[]>();
  const splitEdges: Array<[number, number]> = [];

  const splitsForOrderedPair = (lo: number, hi: number): number[] => {
    const key = `${lo}:${hi}`;
    const cached = splitCache.get(key);
    if (cached) return cached;
    const pLo = vertices[lo]!.pos;
    const pHi = vertices[hi]!.pos;
    const dx = pHi[0] - pLo[0];
    const dz = pHi[1] - pLo[1];
    const lenSq = dx * dx + dz * dz;
    const len = Math.sqrt(lenSq);
    if (len <= 1e-9) {
      splitCache.set(key, []);
      return [];
    }
    const minX = Math.min(pLo[0], pHi[0]) - CLIP_SNAP_GRID_METRES;
    const maxX = Math.max(pLo[0], pHi[0]) + CLIP_SNAP_GRID_METRES;
    const minZ = Math.min(pLo[1], pHi[1]) - CLIP_SNAP_GRID_METRES;
    const maxZ = Math.max(pLo[1], pHi[1]) + CLIP_SNAP_GRID_METRES;

    const splits: Array<{ id: number; t: number }> = [];
    for (const candidate of activeVertices) {
      if (candidate.id === lo || candidate.id === hi) continue;
      const [wx, wz] = candidate.pos;
      if (wx < minX || wx > maxX || wz < minZ || wz > maxZ) continue;
      const rx = wx - pLo[0];
      const rz = wz - pLo[1];
      const t = (rx * dx + rz * dz) / lenSq;
      if (t <= 1e-9 || t >= 1 - 1e-9) continue;
      const perp = Math.abs(dx * rz - dz * rx) / len;
      if (perp > CLIP_SNAP_GRID_METRES) continue;
      if (
        Math.hypot(wx - pLo[0], wz - pLo[1]) <= 1e-6 ||
        Math.hypot(wx - pHi[0], wz - pHi[1]) <= 1e-6
      ) {
        continue;
      }
      splits.push({ id: candidate.id, t });
    }
    splits.sort((a, b) => a.t - b.t || a.id - b.id);
    const ids = splits.map((s) => s.id);
    splitCache.set(key, ids);
    return ids;
  };

  for (const piece of pieces) {
    for (let i = 0; i < piece.length; i += 1) {
      const u = piece[i]!;
      const v = piece[(i + 1) % piece.length]!;
      if (u === v) continue;
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const orderedSplits = splitsForOrderedPair(lo, hi);
      if (orderedSplits.length === 0) {
        splitEdges.push([u, v]);
      } else {
        const directed = u < v ? orderedSplits : [...orderedSplits].reverse();
        let prev = u;
        for (const id of directed) {
          if (id !== prev) {
            splitEdges.push([prev, id]);
            prev = id;
          }
        }
        if (prev !== v) splitEdges.push([prev, v]);
      }
    }
  }
  return splitEdges;
}

function cwAngleFromBack(prevPos: Position2, currPos: Position2, nextPos: Position2): number {
  const backAngle = Math.atan2(prevPos[1] - currPos[1], prevPos[0] - currPos[0]);
  const outAngle = Math.atan2(nextPos[1] - currPos[1], nextPos[0] - currPos[0]);
  let cw = (backAngle - outAngle) % (Math.PI * 2);
  if (cw <= 0) cw += Math.PI * 2;
  return cw;
}

function traceSimpleCyclesFromBoundary(
  edges: ReadonlyArray<[number, number]>,
  vertices: readonly CanonicalVertex[],
): number[][] | null {
  const counts = new Map<string, number>();
  for (const [u, v] of edges) {
    if (u === v) continue;
    const key = `${u}:${v}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const boundaryEdges: Array<{ id: number; u: number; v: number }> = [];
  const inDegree = new Map<number, number>();
  const outEdgesByVertex = new Map<number, number[]>();

  const seenPairs = new Set<string>();
  for (const [key] of counts) {
    const [uStr, vStr] = key.split(":");
    const u = Number(uStr);
    const v = Number(vStr);
    const pairKey = u < v ? `${u}:${v}` : `${v}:${u}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const fwd = counts.get(`${u}:${v}`) ?? 0;
    const rev = counts.get(`${v}:${u}`) ?? 0;
    const net = fwd - rev;
    if (net === 0) continue;
    if (Math.abs(net) !== 1) return null;
    const dirU = net > 0 ? u : v;
    const dirV = net > 0 ? v : u;
    boundaryEdges.push({ id: 0, u: dirU, v: dirV });
  }
  if (boundaryEdges.length === 0) return [];

  boundaryEdges.sort(
    (a, b) =>
      comparePos(vertices[a.u]!.pos, vertices[b.u]!.pos) ||
      comparePos(vertices[a.v]!.pos, vertices[b.v]!.pos),
  );
  boundaryEdges.forEach((edge, idx) => {
    edge.id = idx;
    inDegree.set(edge.v, (inDegree.get(edge.v) ?? 0) + 1);
    const list = outEdgesByVertex.get(edge.u);
    if (list) list.push(idx);
    else outEdgesByVertex.set(edge.u, [idx]);
  });

  for (const [v, outList] of outEdgesByVertex) {
    if ((inDegree.get(v) ?? 0) !== outList.length) return null;
  }
  for (const [v, deg] of inDegree) {
    if ((outEdgesByVertex.get(v)?.length ?? 0) !== deg) return null;
  }

  const visited = new Uint8Array(boundaryEdges.length);
  const simpleCycles: number[][] = [];
  let visitedCount = 0;

  for (let startIdx = 0; startIdx < boundaryEdges.length; startIdx += 1) {
    if (visited[startIdx]) continue;
    const startEdge = boundaryEdges[startIdx]!;
    const trail: number[] = [startEdge.u];
    const indexInTrail = new Map<number, number>([[startEdge.u, 0]]);
    visited[startIdx] = 1;
    visitedCount += 1;

    let prev = startEdge.u;
    let curr = startEdge.v;
    let guard = 0;
    while (guard <= boundaryEdges.length + 1) {
      guard += 1;
      if (curr === startEdge.u) {
        if (trail.length >= 3) simpleCycles.push([...trail]);
        break;
      }
      const existingPos = indexInTrail.get(curr);
      if (existingPos !== undefined) {
        const peeled = trail.slice(existingPos);
        if (peeled.length >= 3) simpleCycles.push(peeled);
        for (let k = existingPos + 1; k < trail.length; k += 1) {
          indexInTrail.delete(trail[k]!);
        }
        trail.length = existingPos + 1;
      } else {
        indexInTrail.set(curr, trail.length);
        trail.push(curr);
      }

      const candidates = (outEdgesByVertex.get(curr) ?? []).filter((eIdx) => !visited[eIdx]);
      if (candidates.length === 0) return null;
      let chosenIdx = candidates[0]!;
      if (candidates.length > 1) {
        let bestAngle = Infinity;
        for (const eIdx of candidates) {
          const nextV = boundaryEdges[eIdx]!.v;
          const angle = cwAngleFromBack(
            vertices[prev]!.pos,
            vertices[curr]!.pos,
            vertices[nextV]!.pos,
          );
          if (
            angle < bestAngle - 1e-12 ||
            (Math.abs(angle - bestAngle) <= 1e-12 && eIdx < chosenIdx)
          ) {
            bestAngle = angle;
            chosenIdx = eIdx;
          }
        }
      }
      visited[chosenIdx] = 1;
      visitedCount += 1;
      prev = curr;
      curr = boundaryEdges[chosenIdx]!.v;
    }
    if (curr !== startEdge.u) return null;
  }

  return visitedCount === boundaryEdges.length ? simpleCycles : null;
}

function simplifyCollinearRingIds(
  cycle: readonly number[],
  vertices: readonly CanonicalVertex[],
  sharedVertexIds: ReadonlySet<number>,
): number[] {
  const pts = [...cycle];
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    for (let i = 0; i < pts.length; i += 1) {
      const id = pts[i]!;
      if (sharedVertexIds.has(id)) continue;
      const a = vertices[pts[(i - 1 + pts.length) % pts.length]!]!.pos;
      const bVert = vertices[id]!;
      const b = bVert.pos;
      const c = vertices[pts[(i + 1) % pts.length]!]!.pos;
      const dx1 = b[0] - a[0];
      const dz1 = b[1] - a[1];
      const dx2 = c[0] - b[0];
      const dz2 = c[1] - b[1];
      // Require strictly forward direction so 180-degree spikes are never collapsed as collinear.
      if (dx1 * dx2 + dz1 * dz2 <= 0) continue;
      const acLen = Math.hypot(c[0] - a[0], c[1] - a[1]);
      if (acLen <= 1e-9) continue;
      const perp = Math.abs((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / acLen;
      const tol = bVert.isOriginal ? COLLINEAR_PERP_ORIG_METRES : COLLINEAR_PERP_NEW_METRES;
      if (perp <= tol) {
        pts.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return pts;
}

function canonicalizeClosedRing(points: readonly Position2[], wantCcw: boolean): LinearRing {
  const open = ringWithoutClosure([...points]);
  const oriented = (wantCcw ? signedRingArea(open) < 0 : signedRingArea(open) > 0)
    ? [...open].reverse()
    : [...open];
  let minIdx = 0;
  for (let i = 1; i < oriented.length; i += 1) {
    if (comparePos(oriented[i]!, oriented[minIdx]!) < 0) minIdx = i;
  }
  const rotated = [...oriented.slice(minIdx), ...oriented.slice(0, minIdx)].map(
    ([x, z]): Position2 => [x, z],
  );
  rotated.push([rotated[0]![0], rotated[0]![1]]);
  return rotated;
}

function simplifyClippedRingMicroFacets(
  ring: LinearRing,
  isOuter: boolean,
  originalPosKeys: ReadonlySet<string>,
  sharedPosKeys: ReadonlySet<string>,
  subject: SurfaceGeometry,
  guardedBlockers: ReadonlyArray<{ poly: Position2[]; bounds: ReturnType<typeof convexBounds> }>,
): LinearRing {
  const posKey = (p: Position2) => `${p[0]}:${p[1]}`;
  const pts = ringWithoutClosure(ring);
  const startArea = Math.abs(signedRingArea(pts));
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    for (let i = 0; i < pts.length; i += 1) {
      const b = pts[i]!;
      const bKey = posKey(b);
      if (originalPosKeys.has(bKey) || sharedPosKeys.has(bKey)) continue;
      const a = pts[(i - 1 + pts.length) % pts.length]!;
      const c = pts[(i + 1) % pts.length]!;
      const dx1 = b[0] - a[0];
      const dz1 = b[1] - a[1];
      const dx2 = c[0] - b[0];
      const dz2 = c[1] - b[1];
      const lenAB = Math.hypot(dx1, dz1);
      const lenBC = Math.hypot(dx2, dz2);
      const spanAC = Math.hypot(c[0] - a[0], c[1] - a[1]);
      const cross2 = dx1 * dz2 - dz1 * dx2;
      const triArea = 0.5 * Math.abs(cross2);
      const perp = spanAC > 1e-9 ? (2 * triArea) / spanAC : Math.min(lenAB, lenBC);
      const microEdge =
        (lenAB < MICRO_EDGE_COLLAPSE_METRES || lenBC < MICRO_EDGE_COLLAPSE_METRES) &&
        triArea <= 0.02;
      const smoothArc =
        dx1 * dx2 + dz1 * dz2 > 0 && perp <= ARC_CHORD_TOL_METRES && triArea <= 0.05;
      if (!microEdge && !smoothArc) continue;

      const candidate = [...pts.slice(0, i), ...pts.slice(i + 1)];
      const nextSigned = signedRingArea(candidate);
      if (isOuter ? nextSigned <= 1e-6 : nextSigned >= -1e-6) continue;
      if (Math.abs(Math.abs(nextSigned) - startArea) > Math.max(0.15, startArea * 0.005)) continue;
      const closedCandidate: LinearRing = [...candidate, candidate[0]!];
      if (!isSimpleRing(closedCandidate)) continue;

      // Both CCW outer rings and CW hole rings keep solid interior on the left, so cross2 < 0 always expands solid.
      const expandsSolid = cross2 < 0;
      if (expandsSolid && triArea > 1e-9) {
        const triCcw: Position2[] = [a, c, b];
        const triPoly: PolygonGeometry = {
          type: "Polygon",
          coordinates: [[...triCcw, triCcw[0]!]],
        };
        if (!surfaceContains(subject, triPoly, 1e-4)) continue;
        const triBounds = convexBounds(triCcw);
        let hitsBlocker = false;
        for (const blocker of guardedBlockers) {
          if (!boundsOverlap(triBounds, blocker.bounds)) continue;
          if (convexIntersectionArea(triCcw, blocker.poly) > 1e-7) {
            hitsBlocker = true;
            break;
          }
        }
        if (hitsBlocker) continue;
      }

      pts.splice(i, 1);
      changed = true;
      break;
    }
  }
  return canonicalizeClosedRing(pts, isOuter);
}

/**
 * Exact 2D subtraction of convex blockers from a Polygon or MultiPolygon subject.
 * Preserves unmodified original subject vertices, snaps only clipper-generated vertices to 1e-4 m,
 * enforces osm.ts-grade topology and post-snap area/clearance conservation, and fails closed (`null`).
 */
export function subtractConvexBlockers(
  subject: SurfaceGeometry,
  blockers: ReadonlyArray<readonly Position2[]>,
  options?: SubtractBlockersOptions,
): SubtractBlockersResult | null {
  if (!hasValidSurfaceTopology(subject)) return null;
  const originalArea = surfaceArea(subject);
  if (originalArea <= 1e-6) return null;

  const sortedBlockers = canonicalizeBlockerOrder(blockers);
  let remainingPieces = surfaceToConvexPieces(subject);
  if (remainingPieces.length === 0) return null;

  let cutArea = 0;
  for (const blocker of sortedBlockers) {
    const bBounds = convexBounds(blocker);
    const nextPieces: Position2[][] = [];
    for (const piece of remainingPieces) {
      if (!boundsOverlap(convexBounds(piece), bBounds)) {
        nextPieces.push(piece);
        continue;
      }
      const outside = subtractConvexPolygon(piece, blocker, (inter) => {
        cutArea += Math.abs(signedRingArea(inter));
      });
      nextPieces.push(...outside);
    }
    remainingPieces = nextPieces;
    if (remainingPieces.length === 0) return null;
  }

  const registry = new SelectiveVertexRegistry(subject);
  const snappedPieces: number[][] = [];
  let droppedTinyArea = 0;

  for (const piece of remainingPieces) {
    const preSnapArea = Math.abs(signedRingArea(piece));
    if (preSnapArea <= 1e-8) {
      droppedTinyArea += preSnapArea;
      continue;
    }
    const ids: number[] = [];
    for (const pt of piece) {
      const id = registry.resolve(pt);
      if (ids.at(-1) !== id) ids.push(id);
    }
    if (ids.length > 1 && ids[0] === ids.at(-1)) ids.pop();
    if (ids.length < 3) {
      droppedTinyArea += preSnapArea;
      continue;
    }
    const coords = ids.map((id) => registry.vertices[id]!.pos);
    const signed = signedRingArea(coords);
    if (signed <= 1e-8) {
      droppedTinyArea += preSnapArea;
      continue;
    }
    snappedPieces.push(ids);
  }
  if (snappedPieces.length === 0) return null;

  const splitEdges = subdivideSnappedHalfEdges(snappedPieces, registry.vertices);
  const rawCycles = traceSimpleCyclesFromBoundary(splitEdges, registry.vertices);
  if (!rawCycles || rawCycles.length === 0) return null;

  const vertexCycleCount = new Map<number, number>();
  for (const cycle of rawCycles) {
    for (const id of new Set(cycle)) {
      vertexCycleCount.set(id, (vertexCycleCount.get(id) ?? 0) + 1);
    }
  }
  const sharedVertexIds = new Set<number>();
  for (const [id, count] of vertexCycleCount) {
    if (count > 1) sharedVertexIds.add(id);
  }

  const outerRings: Array<{ ring: LinearRing; area: number }> = [];
  const holeRings: Array<{ ring: LinearRing; area: number }> = [];

  for (const rawCycle of rawCycles) {
    const simplifiedIds = simplifyCollinearRingIds(rawCycle, registry.vertices, sharedVertexIds);
    const coords = simplifiedIds.map((id) => registry.vertices[id]!.pos);
    const signed = signedRingArea(coords);
    const absArea = Math.abs(signed);
    if (absArea <= 1e-6) {
      droppedTinyArea += absArea;
      continue;
    }
    if (signed > 0) {
      const ring = canonicalizeClosedRing(coords, true);
      if (!isSimpleRing(ring)) return null;
      outerRings.push({ ring, area: absArea });
    } else {
      const ring = canonicalizeClosedRing(coords, false);
      if (!isSimpleRing(ring)) return null;
      holeRings.push({ ring, area: absArea });
    }
  }
  if (outerRings.length === 0) return null;

  const holesByOuter: LinearRing[][] = outerRings.map(() => []);
  for (const hole of holeRings) {
    const containers: Array<{ outerIdx: number; area: number }> = [];
    for (let i = 0; i < outerRings.length; i += 1) {
      const outer = outerRings[i]!;
      if (ringContainedAllowingSinglePointTouch(hole.ring, hole.area, outer.ring, outer.area)) {
        containers.push({ outerIdx: i, area: outer.area });
      }
    }
    if (containers.length === 0) return null;
    containers.sort((a, b) => a.area - b.area);
    if (containers.length > 1 && Math.abs(containers[1]!.area - containers[0]!.area) <= 1e-6) {
      return null;
    }
    holesByOuter[containers[0]!.outerIdx]!.push(hole.ring);
  }

  const allComponents: PolygonGeometry[] = outerRings.map((outer, idx) => {
    const sortedHoles = [...holesByOuter[idx]!].sort(compareRings);
    return { type: "Polygon", coordinates: [outer.ring, ...sortedHoles] };
  });

  const reconstructedArea = allComponents.reduce((sum, poly) => sum + polygonSurfaceArea(poly), 0);
  const areaConservationTol = Math.max(0.02, originalArea * 1e-3);
  if (
    Math.abs(originalArea - (reconstructedArea + cutArea + droppedTinyArea)) > areaConservationTol
  ) {
    return null;
  }

  const clearanceBlockers = options?.rawBlockers
    ? canonicalizeBlockerOrder(options.rawBlockers)
    : sortedBlockers;
  const guardedBlockers = clearanceBlockers.map((blocker) => {
    const poly = options?.rawBlockers
      ? expandConvexPolygon(blocker, SIMPLIFY_BLOCKER_GUARD_METRES)
      : blocker;
    return { poly, bounds: convexBounds(poly) };
  });
  const posKey = (p: Position2) => `${p[0]}:${p[1]}`;
  const originalPosKeys = new Set(
    registry.vertices.filter((v) => v.isOriginal).map((v) => posKey(v.pos)),
  );
  const sharedPosKeys = new Set(
    [...sharedVertexIds].map((id) => posKey(registry.vertices[id]!.pos)),
  );

  const simplifiedComponents: PolygonGeometry[] = allComponents.map((comp) => {
    const [outer, ...holes] = comp.coordinates;
    const nextOuter = simplifyClippedRingMicroFacets(
      outer!,
      true,
      originalPosKeys,
      sharedPosKeys,
      subject,
      guardedBlockers,
    );
    const nextHoles = holes
      .map((hole) =>
        simplifyClippedRingMicroFacets(
          hole,
          false,
          originalPosKeys,
          sharedPosKeys,
          subject,
          guardedBlockers,
        ),
      )
      .sort(compareRings);
    const simplified: PolygonGeometry = { type: "Polygon", coordinates: [nextOuter, ...nextHoles] };
    return hasValidSurfaceTopology(simplified) ? simplified : comp;
  });

  // Recheck aggregate area conservation after micro-facet simplification and revert the largest shifts first if tolerance is exceeded.
  const simplifiedTotalArea = simplifiedComponents.reduce(
    (sum, poly) => sum + polygonSurfaceArea(poly),
    0,
  );
  if (
    Math.abs(originalArea - (simplifiedTotalArea + cutArea + droppedTinyArea)) > areaConservationTol
  ) {
    const diffs = simplifiedComponents
      .map((comp, idx) => {
        const orig = allComponents[idx]!;
        const absDelta = Math.abs(polygonSurfaceArea(comp) - polygonSurfaceArea(orig));
        return { idx, absDelta };
      })
      .filter((entry) => entry.absDelta > 0)
      .sort((a, b) => b.absDelta - a.absDelta || a.idx - b.idx);
    for (const entry of diffs) {
      simplifiedComponents[entry.idx] = allComponents[entry.idx]!;
      const currentSimplifiedArea = simplifiedComponents.reduce(
        (sum, poly) => sum + polygonSurfaceArea(poly),
        0,
      );
      if (
        Math.abs(originalArea - (currentSimplifiedArea + cutArea + droppedTinyArea)) <=
        areaConservationTol
      ) {
        break;
      }
    }
    const finalSimplifiedArea = simplifiedComponents.reduce(
      (sum, poly) => sum + polygonSurfaceArea(poly),
      0,
    );
    if (
      Math.abs(originalArea - (finalSimplifiedArea + cutArea + droppedTinyArea)) >
      areaConservationTol
    ) {
      return null;
    }
  }

  const minCompArea = options?.minComponentArea ?? 0;
  const minCompWidth = options?.minComponentWidth ?? 0;
  const minCompNeck = options?.minComponentNeck ?? 0;

  const survivingComponents: PolygonGeometry[] = [];
  let droppedComponentArea = 0;
  for (const comp of simplifiedComponents) {
    const compArea = polygonSurfaceArea(comp);
    if (
      compArea < minCompArea ||
      (minCompWidth > 0 && polygonMinOrientedWidth(comp) < minCompWidth) ||
      (minCompNeck > 0 && polygonMinLocalNeck(comp) < minCompNeck)
    ) {
      droppedComponentArea += compArea;
      continue;
    }
    survivingComponents.push(comp);
  }
  if (survivingComponents.length === 0) return null;

  survivingComponents.sort((a, b) => compareRings(a.coordinates[0]!, b.coordinates[0]!));
  const resultGeometry: SurfaceGeometry =
    survivingComponents.length === 1
      ? survivingComponents[0]!
      : { type: "MultiPolygon", coordinates: survivingComponents.map((p) => p.coordinates) };

  if (!hasValidSurfaceTopology(resultGeometry)) return null;

  if (clearanceBlockers.length > 0) {
    const resultPieces = surfaceToConvexPieces(resultGeometry);
    for (const blocker of clearanceBlockers) {
      const bBounds = convexBounds(blocker);
      let overlapArea = 0;
      for (const piece of resultPieces) {
        if (!boundsOverlap(convexBounds(piece), bBounds)) continue;
        overlapArea += convexIntersectionArea(piece, blocker);
        if (overlapArea > CLEARANCE_OVERLAP_EPSILON_M2) return null;
      }
    }
  }

  const keptArea = surfaceArea(resultGeometry);
  return {
    geometry: resultGeometry,
    originalArea,
    keptArea,
    cutArea,
    droppedArea: droppedTinyArea + droppedComponentArea,
  };
}
