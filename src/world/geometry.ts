import type { LinearRing, PolygonGeometry, Position2, Provenance, SurfaceGeometry } from "./schema";
import { assessWallHeight } from "./wallHeight";

// Shared tolerance for on-boundary tests; broadphase filters must pad by exactly this much.
export const EPSILON = 1e-9;

export function samePosition(a: Position2, b: Position2, tolerance = EPSILON) {
  return Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance;
}

export function ringWithoutClosure(ring: LinearRing) {
  if (ring.length > 1 && samePosition(ring[0]!, ring.at(-1)!)) return ring.slice(0, -1);
  return [...ring];
}

export function signedRingArea(ring: LinearRing) {
  return signedAreaPrefix(ring, ring.length);
}

function signedAreaPrefix(points: LinearRing, length: number): number {
  const count = length > 1 && samePosition(points[0]!, points[length - 1]!) ? length - 1 : length;
  let twiceArea = 0;
  for (let index = 0; index < count; index += 1) {
    const current = points[index]!;
    const next = points[(index + 1) % count]!;
    twiceArea += current[0] * next[1] - next[0] * current[1];
  }
  return twiceArea / 2;
}

function orientationXZ(a: Position2, b: Position2, cx: number, cz: number) {
  return (b[0] - a[0]) * (cz - a[1]) - (b[1] - a[1]) * (cx - a[0]);
}

function orientation(a: Position2, b: Position2, c: Position2) {
  return orientationXZ(a, b, c[0], c[1]);
}

function pointOnSegmentXZ(
  x: number,
  z: number,
  start: Position2,
  end: Position2,
  boundaryMetres?: number,
) {
  const pad = boundaryMetres ?? EPSILON;
  if (
    x < Math.min(start[0], end[0]) - pad ||
    x > Math.max(start[0], end[0]) + pad ||
    z < Math.min(start[1], end[1]) - pad ||
    z > Math.max(start[1], end[1]) + pad
  )
    return false;
  const cross = Math.abs(orientationXZ(start, end, x, z));
  if (boundaryMetres === undefined) return cross <= EPSILON;
  const dx = end[0] - start[0],
    dz = end[1] - start[1];
  if (cross > pad * (Math.abs(dx) + Math.abs(dz))) return false;
  return cross <= pad * Math.hypot(dx, dz);
}

function pointOnSegment(
  point: Position2,
  start: Position2,
  end: Position2,
  boundaryMetres?: number,
) {
  return pointOnSegmentXZ(point[0], point[1], start, end, boundaryMetres);
}

export function segmentsCrossProper(
  a: Position2,
  b: Position2,
  c: Position2,
  d: Position2,
): boolean {
  const o1 = orientation(a, b, c);
  const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a);
  const o4 = orientation(c, d, b);
  return (
    ((o1 > EPSILON && o2 < -EPSILON) || (o1 < -EPSILON && o2 > EPSILON)) &&
    ((o3 > EPSILON && o4 < -EPSILON) || (o3 < -EPSILON && o4 > EPSILON))
  );
}

export function segmentsIntersect(a: Position2, b: Position2, c: Position2, d: Position2) {
  if (
    Math.max(a[0], b[0]) + EPSILON < Math.min(c[0], d[0]) ||
    Math.max(c[0], d[0]) + EPSILON < Math.min(a[0], b[0]) ||
    Math.max(a[1], b[1]) + EPSILON < Math.min(c[1], d[1]) ||
    Math.max(c[1], d[1]) + EPSILON < Math.min(a[1], b[1])
  )
    return false;
  const o1 = orientation(a, b, c);
  const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a);
  const o4 = orientation(c, d, b);

  if (Math.abs(o1) <= EPSILON && pointOnSegment(c, a, b)) return true;
  if (Math.abs(o2) <= EPSILON && pointOnSegment(d, a, b)) return true;
  if (Math.abs(o3) <= EPSILON && pointOnSegment(a, c, d)) return true;
  if (Math.abs(o4) <= EPSILON && pointOnSegment(b, c, d)) return true;

  // A zero orientation off the segment is a contact with the extended line only.
  return ((o1 < 0 && o2 > 0) || (o1 > 0 && o2 < 0)) && ((o3 < 0 && o4 > 0) || (o3 > 0 && o4 < 0));
}

export function ringEdges(ring: LinearRing): [Position2, Position2][] {
  const points = ringWithoutClosure(ring);
  if (points.length < 2) return [];
  return points.map(
    (point, index) => [point, points[(index + 1) % points.length]!] as [Position2, Position2],
  );
}

export function isSimpleRing(ring: LinearRing) {
  const points = ringWithoutClosure(ring);
  if (points.length < 3) return false;
  if (ringEdges(ring).some(([start, end]) => samePosition(start, end))) return false;

  const edges = ringEdges(ring);
  for (let first = 0; first < edges.length; first += 1) {
    for (let second = first + 1; second < edges.length; second += 1) {
      const adjacent =
        second === first + 1 ||
        (first === 0 && second === edges.length - 1) ||
        (second === 0 && first === edges.length - 1);
      if (adjacent) continue;
      const [a, b] = edges[first]!;
      const [c, d] = edges[second]!;
      if (segmentsIntersect(a, b, c, d)) return false;
    }
  }
  return true;
}

function pointInRingXZ(x: number, z: number, ring: LinearRing, boundaryMetres?: number) {
  const count =
    ring.length > 1 && samePosition(ring[0]!, ring[ring.length - 1]!)
      ? ring.length - 1
      : ring.length;
  let inside = false;
  for (let index = 0, previous = count - 1; index < count; previous = index++) {
    const currentPoint = ring[index]!;
    const previousPoint = ring[previous]!;
    if (pointOnSegmentXZ(x, z, previousPoint, currentPoint, boundaryMetres)) return true;
    const intersects =
      currentPoint[1] > z !== previousPoint[1] > z &&
      x <
        ((previousPoint[0] - currentPoint[0]) * (z - currentPoint[1])) /
          (previousPoint[1] - currentPoint[1]) +
          currentPoint[0];
    if (intersects) inside = !inside;
  }
  return inside;
}

export function pointInRing(point: Position2, ring: LinearRing, boundaryMetres?: number) {
  return pointInRingXZ(point[0], point[1], ring, boundaryMetres);
}

export function pointInPolygonXZ(
  x: number,
  z: number,
  polygon: PolygonGeometry,
  boundaryMetres?: number,
) {
  const rings = polygon.coordinates;
  if (!rings[0] || !pointInRingXZ(x, z, rings[0], boundaryMetres)) return false;
  for (let i = 1; i < rings.length; i++)
    if (pointInRingXZ(x, z, rings[i]!, boundaryMetres)) return false;
  return true;
}

export function pointInPolygon(
  point: Position2,
  polygon: PolygonGeometry,
  boundaryMetres?: number,
) {
  return pointInPolygonXZ(point[0], point[1], polygon, boundaryMetres);
}

export function polygonsOf(geometry: SurfaceGeometry): PolygonGeometry[] {
  return geometry.type === "Polygon"
    ? [geometry]
    : geometry.coordinates.map((coordinates) => ({ type: "Polygon", coordinates }));
}

function polygonBounds(polygon: PolygonGeometry) {
  let minX = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxZ = -Infinity,
    hasPoints = false;
  for (const ring of polygon.coordinates) {
    for (const [x, z] of ring) {
      hasPoints = true;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  return hasPoints ? { minX, minZ, maxX, maxZ } : null;
}

function polygonsIntersect(a: PolygonGeometry, b: PolygonGeometry) {
  const boundsA = polygonBounds(a);
  const boundsB = polygonBounds(b);
  if (
    !boundsA ||
    !boundsB ||
    boundsA.maxX + EPSILON < boundsB.minX ||
    boundsB.maxX + EPSILON < boundsA.minX ||
    boundsA.maxZ + EPSILON < boundsB.minZ ||
    boundsB.maxZ + EPSILON < boundsA.minZ
  ) {
    return false;
  }
  const bEdgesByRing = b.coordinates.map(ringEdges);
  for (const ringA of a.coordinates) {
    const edgesA = ringEdges(ringA);
    for (const edgesB of bEdgesByRing) {
      for (const [a1, a2] of edgesA) {
        for (const [b1, b2] of edgesB) {
          if (segmentsIntersect(a1, a2, b1, b2)) return true;
        }
      }
    }
  }

  const aProbe = ringWithoutClosure(a.coordinates[0] ?? [])[0];
  const bProbe = ringWithoutClosure(b.coordinates[0] ?? [])[0];
  return Boolean((aProbe && pointInPolygon(aProbe, b)) || (bProbe && pointInPolygon(bProbe, a)));
}

function clipPolygonAgainstLine(poly: Position2[], p1: Position2, p2: Position2): Position2[] {
  const out: Position2[] = [];
  clipPolygonAgainstLineInto(poly, poly.length, p1, p2, out, false);
  return out;
}

function clipPolygonAgainstLineInto(
  poly: Position2[],
  count: number,
  p1: Position2,
  p2: Position2,
  out: Position2[],
  preallocated: boolean,
): number {
  if (count === 0) return 0;
  const [x, z] = p1;
  const dx = p2[0] - x;
  const dy = p2[1] - z;
  let written = 0;
  let prev = poly[count - 1]!;
  let sideA = dx * (prev[1] - z) - dy * (prev[0] - x);
  for (let i = 0; i < count; i++) {
    const cur = poly[i]!;
    const sideB = dx * (cur[1] - z) - dy * (cur[0] - x);
    const prevInside = sideA >= 0;
    const curInside = sideB >= 0;
    if (prevInside !== curInside) {
      const dpx = cur[0] - prev[0];
      const dpy = cur[1] - prev[1];
      const denom = dx * dpy - dy * dpx;
      const hit: Position2 = preallocated ? out[written]! : [0, 0];
      if (Math.abs(denom) < 1e-10) {
        const u = sideA / (sideA - sideB);
        hit[0] = prev[0] + u * dpx;
        hit[1] = prev[1] + u * dpy;
      } else {
        const t = ((prev[0] - x) * dpy - (prev[1] - z) * dpx) / denom;
        hit[0] = x + t * dx;
        hit[1] = z + t * dy;
      }
      out[written++] = hit;
    }
    if (curInside) {
      if (preallocated) {
        const target = out[written]!;
        target[0] = cur[0];
        target[1] = cur[1];
      } else {
        out[written] = cur;
      }
      written++;
    }
    prev = cur;
    sideA = sideB;
  }
  return written;
}

// Compute the exact convex intersection of two convex polygons
function convexPolygonIntersection(convexA: Position2[], convexB: Position2[]): Position2[] {
  let result = convexA;
  const lenB = convexB.length;
  for (let i = 0; i < lenB; i++) {
    const p1 = convexB[i]!;
    const p2 = convexB[(i + 1) % lenB]!;
    result = clipPolygonAgainstLine(result, p1, p2);
    if (result.length < 3) return [];
  }
  return result;
}

export function convexIntersectionArea(subject: Position2[], clipper: Position2[]): number {
  const boundary = cleanConvexPolygon(clipper);
  if (boundary.length < 3) return 0;
  const intersection = convexPolygonIntersection(subject, boundary);
  return intersection.length < 3 ? 0 : Math.abs(signedRingArea(intersection));
}

// Each clipping half-plane can add at most one vertex to a convex subject.
export function createConvexIntersectionAreaSampler(
  maxSubjectVertices: number,
  maxBoundaryVertices: number,
) {
  const capacity = maxSubjectVertices + maxBoundaryVertices;
  const first = Array.from({ length: capacity }, (): Position2 => [0, 0]);
  const second = Array.from({ length: capacity }, (): Position2 => [0, 0]);
  return (subject: Position2[], cleanBoundary: readonly Position2[]): number => {
    if (subject.length < 3 || cleanBoundary.length < 3) return 0;
    let input = subject;
    let count = subject.length;
    for (let i = 0; i < cleanBoundary.length; i++) {
      const output = input === first ? second : first;
      count = clipPolygonAgainstLineInto(
        input,
        count,
        cleanBoundary[i]!,
        cleanBoundary[(i + 1) % cleanBoundary.length]!,
        output,
        true,
      );
      if (count < 3) return 0;
      input = output;
    }
    return Math.abs(signedAreaPrefix(input, count));
  };
}

export function convexSurfacePieces(polygon: PolygonGeometry): Position2[][] {
  const ring = ringWithoutClosure(polygon.coordinates[0] ?? []);
  if (polygon.coordinates.length !== 1 || ring.length < 3) return surfaceToConvexPieces(polygon);
  const ccw = signedRingArea(ring) < 0 ? ring.reverse() : ring;
  for (let i = 0; i < ccw.length; i++)
    if (orientation(ccw[i]!, ccw[(i + 1) % ccw.length]!, ccw[(i + 2) % ccw.length]!) < 0)
      return surfaceToConvexPieces(polygon);
  return [ccw];
}

// Triangulate any simple polygon (ear clipping)
export function triangulateSimplePolygon(ring: LinearRing): Position2[][] {
  let points = ringWithoutClosure(ring);
  if (points.length < 3) return [];
  // Ensure counter-clockwise orientation
  if (signedRingArea(points) < 0) {
    points = [...points].reverse();
  }

  const triangles: Position2[][] = [];
  const remaining = [...points];

  let iterations = 0;
  const maxIterations = remaining.length * remaining.length;

  while (remaining.length > 3 && iterations < maxIterations) {
    iterations++;
    let earFound = false;
    for (let i = 0; i < remaining.length; i++) {
      const prev = remaining[(i - 1 + remaining.length) % remaining.length]!;
      const cur = remaining[i]!;
      const next = remaining[(i + 1) % remaining.length]!;

      // Check if angle is convex (left turn)
      const cross =
        (cur[0] - prev[0]) * (next[1] - cur[1]) - (cur[1] - prev[1]) * (next[0] - cur[0]);
      if (cross <= 1e-9) continue; // Reflex angle

      // Check if any other point lies strictly inside triangle prev-cur-next
      let containsPoint = false;
      for (let j = 0; j < remaining.length; j++) {
        if (
          j === i ||
          j === (i - 1 + remaining.length) % remaining.length ||
          j === (i + 1) % remaining.length
        )
          continue;
        const pt = remaining[j]!;
        const c1 = (cur[0] - prev[0]) * (pt[1] - prev[1]) - (cur[1] - prev[1]) * (pt[0] - prev[0]);
        const c2 = (next[0] - cur[0]) * (pt[1] - cur[1]) - (next[1] - cur[1]) * (pt[0] - cur[0]);
        const c3 =
          (prev[0] - next[0]) * (pt[1] - next[1]) - (prev[1] - next[1]) * (pt[0] - next[0]);
        if (c1 >= 0 && c2 >= 0 && c3 >= 0) {
          containsPoint = true;
          break;
        }
      }

      if (!containsPoint) {
        triangles.push([prev, cur, next]);
        remaining.splice(i, 1);
        earFound = true;
        break;
      }
    }
    if (!earFound) {
      // Degenerate/nearly collinear: fan from remaining[0]
      for (let k = 1; k < remaining.length - 1; k++) {
        triangles.push([remaining[0]!, remaining[k]!, remaining[k + 1]!]);
      }
      break;
    }
  }

  if (remaining.length === 3) {
    triangles.push([remaining[0]!, remaining[1]!, remaining[2]!]);
  }

  return triangles;
}

// Compute the exact intersection area between two simple polygon rings (m²)
export function polygonRingIntersectionArea(ringA: LinearRing, ringB: LinearRing): number {
  const triA = triangulateSimplePolygon(ringA);
  const triB = triangulateSimplePolygon(ringB);

  let totalArea = 0;
  for (const tA of triA) {
    for (const tB of triB) {
      // Ensure tB is counter-clockwise for half-plane clipping
      const orderedTB = signedRingArea(tB) > 0 ? tB : [tB[0]!, tB[2]!, tB[1]!];
      const clipped = convexPolygonIntersection(tA, orderedTB);
      if (clipped.length >= 3) {
        totalArea += Math.abs(signedRingArea(clipped));
      }
    }
  }
  return totalArea;
}

function areaOfPolygonSurface(polygon: PolygonGeometry): number {
  const [outer, ...holes] = polygon.coordinates;
  if (!outer) return 0;
  const area =
    Math.abs(signedRingArea(outer)) -
    holes.reduce((sum, hole) => sum + Math.abs(signedRingArea(hole)), 0);
  return Math.max(0, area);
}

function polygonSurfaceIntersectionArea(a: PolygonGeometry, b: PolygonGeometry): number {
  const [outerA, ...holesA] = a.coordinates;
  const [outerB, ...holesB] = b.coordinates;
  if (!outerA || !outerB) return 0;

  const outerIntersection = polygonRingIntersectionArea(outerA, outerB);
  const holeAOverlap = holesA.reduce(
    (sum, hole) => sum + polygonRingIntersectionArea(hole, outerB),
    0,
  );
  const holeBOverlap = holesB.reduce(
    (sum, hole) => sum + polygonRingIntersectionArea(outerA, hole),
    0,
  );
  // A point in both holes was subtracted once for each surface above; restore the
  // hole-hole intersection once (inclusion-exclusion) to avoid a negative result
  // for identical courtyards and to preserve partial courtyard overlaps.
  const sharedHoleOverlap = holesA.reduce(
    (sumA, holeA) =>
      sumA + holesB.reduce((sumB, holeB) => sumB + polygonRingIntersectionArea(holeA, holeB), 0),
    0,
  );
  return Math.max(0, outerIntersection - holeAOverlap - holeBOverlap + sharedHoleOverlap);
}

export function polygonSurfaceArea(polygon: PolygonGeometry): number {
  return areaOfPolygonSurface(polygon);
}

export function surfaceArea(geometry: SurfaceGeometry): number {
  return polygonsOf(geometry).reduce((sum, polygon) => sum + areaOfPolygonSurface(polygon), 0);
}

export function surfaceIntersectionArea(a: SurfaceGeometry, b: SurfaceGeometry): number {
  return polygonsOf(a).reduce(
    (sumA, polygonA) =>
      sumA +
      polygonsOf(b).reduce(
        (sumB, polygonB) => sumB + polygonSurfaceIntersectionArea(polygonA, polygonB),
        0,
      ),
    0,
  );
}

export function cleanConvexPolygon(poly: readonly Position2[]): Position2[] {
  const out: Position2[] = [];
  for (const pt of poly) {
    const prev = out.at(-1);
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-8) {
      out.push([pt[0], pt[1]]);
    }
  }
  if (
    out.length > 1 &&
    Math.hypot(out[0]![0] - out.at(-1)![0], out[0]![1] - out.at(-1)![1]) <= 1e-8
  ) {
    out.pop();
  }
  if (out.length < 3 || Math.abs(signedRingArea(out)) <= 1e-9) return [];
  return signedRingArea(out) < 0 ? [...out].reverse() : out;
}

// Split a convex footprint (or a segment) into cells with shared boundary vertices.
export type PlanarCut = (point: Position2) => number;

export function partitionConvexDomain(
  domain: Position2[],
  cuts: readonly PlanarCut[],
): Position2[][] {
  let cells = [domain];
  for (const distance of cuts) {
    // An affine cut missing the original convex hull cannot split any of its children.
    if (!domain.some((p) => distance(p) < -1e-11) || !domain.some((p) => distance(p) > 1e-11))
      continue;
    const next: Position2[][] = [];
    const crossings = new Map<Position2, Map<Position2, Position2>>();
    for (const cell of cells) {
      const values = cell.map(distance);
      if (!values.some((d) => d < -1e-11) || !values.some((d) => d > 1e-11)) {
        next.push(cell);
        continue;
      }
      const negative: Position2[] = [],
        positive: Position2[] = [];
      for (let i = 0; i < cell.length; i++) {
        const j = (i + 1) % cell.length;
        const a = cell[i]!,
          b = cell[j]!,
          da = values[i]!,
          db = values[j]!;
        if (da <= 1e-11) negative.push(a);
        if (da >= -1e-11) positive.push(a);
        if (cell.length === 2 && i === 1) break;
        if (!((da < -1e-11 && db > 1e-11) || (da > 1e-11 && db < -1e-11))) continue;
        const lo = da < 0 ? a : b,
          hi = da < 0 ? b : a;
        let row = crossings.get(lo);
        if (!row) crossings.set(lo, (row = new Map()));
        let point = row.get(hi);
        if (!point) {
          const t = da / (da - db);
          point = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
          row.set(hi, point);
        }
        negative.push(point);
        positive.push(point);
      }
      next.push(negative, positive);
    }
    cells = next;
  }
  return cells;
}

function convexBounds(poly: readonly Position2[]) {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of poly) {
    if (x < minX) minX = x;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minZ, maxX, maxZ };
}

function aabbOverlap(
  a: { minX: number; minZ: number; maxX: number; maxZ: number },
  b: { minX: number; minZ: number; maxX: number; maxZ: number },
): boolean {
  return (
    a.maxX + EPSILON >= b.minX &&
    b.maxX + EPSILON >= a.minX &&
    a.maxZ + EPSILON >= b.minZ &&
    b.maxZ + EPSILON >= a.minZ
  );
}

export function subtractConvexPolygon(
  subject: Position2[],
  clip: readonly Position2[],
  onIntersection?: (vertices: Position2[]) => void,
): Position2[][] {
  const outsidePieces: Position2[][] = [];
  const clipper = cleanConvexPolygon(clip);
  if (clipper.length < 3) return [subject];
  let remaining = subject;
  for (let i = 0; i < clipper.length; i += 1) {
    const e0 = clipper[i]!;
    const e1 = clipper[(i + 1) % clipper.length]!;
    // A shared tolerance band would put narrow strips in both halves of the partition.
    const outside = cleanConvexPolygon(clipPolygonAgainstLine(remaining, e1, e0));
    if (outside.length >= 3) outsidePieces.push(outside);
    remaining = cleanConvexPolygon(clipPolygonAgainstLine(remaining, e0, e1));
    if (remaining.length < 3) break;
  }
  if (remaining.length >= 3) onIntersection?.(remaining);
  return outsidePieces;
}

export function surfaceToConvexPieces(geometry: SurfaceGeometry): Position2[][] {
  const pieces: Position2[][] = [];
  for (const poly of polygonsOf(geometry)) {
    const [outer, ...holes] = poly.coordinates;
    if (!outer) continue;
    let polyPieces = triangulateSimplePolygon(outer)
      .map((tri) => cleanConvexPolygon(tri))
      .filter((tri) => tri.length >= 3);
    for (const hole of holes) {
      const holeTris = triangulateSimplePolygon(hole)
        .map((tri) => cleanConvexPolygon(tri))
        .filter((tri) => tri.length >= 3);
      for (const hTri of holeTris) {
        const hBounds = convexBounds(hTri);
        const nextPieces: Position2[][] = [];
        for (const piece of polyPieces) {
          if (!aabbOverlap(convexBounds(piece), hBounds)) {
            nextPieces.push(piece);
            continue;
          }
          nextPieces.push(...subtractConvexPolygon(piece, hTri));
        }
        polyPieces = nextPieces;
        if (polyPieces.length === 0) break;
      }
    }
    pieces.push(...polyPieces);
  }
  return pieces;
}

function disjointConvexUnion(pieces: ReadonlyArray<readonly Position2[]>): Position2[][] {
  const disjoint: Array<{ pts: Position2[]; bounds: ReturnType<typeof convexBounds> }> = [];
  for (const rawPiece of pieces) {
    const cleaned = cleanConvexPolygon(rawPiece);
    if (cleaned.length < 3) continue;
    let remaining: Position2[][] = [cleaned];
    const rawBounds = convexBounds(cleaned);
    for (const existing of disjoint) {
      if (!aabbOverlap(rawBounds, existing.bounds)) continue;
      const nextRemaining: Position2[][] = [];
      for (const rem of remaining) {
        if (!aabbOverlap(convexBounds(rem), existing.bounds)) {
          nextRemaining.push(rem);
          continue;
        }
        nextRemaining.push(...subtractConvexPolygon(rem, existing.pts));
      }
      remaining = nextRemaining;
      if (remaining.length === 0) break;
    }
    for (const piece of remaining) {
      disjoint.push({ pts: piece, bounds: convexBounds(piece) });
    }
  }
  return disjoint.map((item) => item.pts);
}

export function convexPiecesUnionArea(pieces: ReadonlyArray<readonly Position2[]>): number {
  return disjointConvexUnion(pieces).reduce((sum, pts) => sum + Math.abs(signedRingArea(pts)), 0);
}

export function surfaceUnionMetrics(geometries: readonly SurfaceGeometry[]): {
  area: number;
  centroid: Position2;
} {
  if (geometries.length === 0) return { area: 0, centroid: [0, 0] };
  if (geometries.length === 1) {
    return { area: surfaceArea(geometries[0]!), centroid: surfaceCentroid(geometries[0]!) };
  }
  const disjoint = disjointConvexUnion(geometries.flatMap((g) => surfaceToConvexPieces(g)));
  let area = 0;
  let cx = 0;
  let cz = 0;
  for (const pts of disjoint) {
    for (let k = 1; k < pts.length - 1; k += 1) {
      const a = pts[0]!;
      const b = pts[k]!;
      const c = pts[k + 1]!;
      const triArea = Math.abs(signedRingArea([a, b, c]));
      area += triArea;
      cx += ((a[0] + b[0] + c[0]) / 3) * triArea;
      cz += ((a[1] + b[1] + c[1]) / 3) * triArea;
    }
  }
  return { area, centroid: area > 0 ? [cx / area, cz / area] : [0, 0] };
}

export function surfaceUnionArea(geometries: readonly SurfaceGeometry[]): number {
  if (geometries.length === 0) return 0;
  if (geometries.length === 1) return surfaceArea(geometries[0]!);
  return surfaceUnionMetrics(geometries).area;
}

export function surfacePairIntersectionUnionArea(
  pairs: ReadonlyArray<readonly [SurfaceGeometry, SurfaceGeometry]>,
): number {
  const pieceCache = new Map<
    SurfaceGeometry,
    Array<{ pts: Position2[]; bounds: ReturnType<typeof convexBounds> }>
  >();
  const getPieces = (geom: SurfaceGeometry) => {
    let cached = pieceCache.get(geom);
    if (!cached) {
      const face = geom.type === "Polygon" ? convexFace(geom) : undefined;
      cached = (face ? [face] : surfaceToConvexPieces(geom)).map((pts) => ({
        pts,
        bounds: convexBounds(pts),
      }));
      pieceCache.set(geom, cached);
    }
    return cached;
  };
  const intersections: Position2[][] = [];
  for (const [geomA, geomB] of pairs) {
    const piecesA = getPieces(geomA);
    const piecesB = getPieces(geomB);
    for (const pA of piecesA) {
      for (const pB of piecesB) {
        if (!aabbOverlap(pA.bounds, pB.bounds)) continue;
        const inter = cleanConvexPolygon(convexPolygonIntersection(pA.pts, pB.pts));
        if (inter.length >= 3) intersections.push(inter);
      }
    }
  }
  return convexPiecesUnionArea(intersections);
}

export function polygonHasUncoveredOverlap(
  subject: PolygonGeometry,
  target: PolygonGeometry,
  coverings: readonly PolygonGeometry[],
  minArea = 1e-4,
): boolean {
  let remaining: Position2[][] = [];
  const subjPieces = surfaceToConvexPieces(subject);
  const targPieces = surfaceToConvexPieces(target);
  for (const sPiece of subjPieces) {
    const sBounds = convexBounds(sPiece);
    for (const tPiece of targPieces) {
      if (!aabbOverlap(sBounds, convexBounds(tPiece))) continue;
      const inter = cleanConvexPolygon(convexPolygonIntersection(sPiece, tPiece));
      if (inter.length >= 3) remaining.push(inter);
    }
  }
  if (remaining.length === 0) return false;
  for (const cover of coverings) {
    for (const cPiece of surfaceToConvexPieces(cover)) {
      const cBounds = convexBounds(cPiece);
      const next: Position2[][] = [];
      for (const rem of remaining) {
        if (!aabbOverlap(convexBounds(rem), cBounds)) {
          next.push(rem);
          continue;
        }
        next.push(...subtractConvexPolygon(rem, cPiece));
      }
      remaining = next;
      if (remaining.length === 0) return false;
    }
  }
  return remaining.reduce((sum, pts) => sum + Math.abs(signedRingArea(pts)), 0) > minArea;
}

export function surfaceContains(
  container: SurfaceGeometry,
  candidate: SurfaceGeometry,
  tolerance = 1e-4,
): boolean {
  const candidateArea = surfaceArea(candidate);
  return (
    candidateArea > tolerance &&
    surfaceIntersectionArea(container, candidate) >= candidateArea - tolerance
  );
}

export function surfacePartitionCovers(
  parent: SurfaceGeometry,
  parts: SurfaceGeometry[],
  tolerance = 1e-4,
): boolean {
  if (parts.length === 0 || parts.some((part) => !surfaceContains(parent, part, tolerance)))
    return false;
  for (let first = 0; first < parts.length; first += 1) {
    for (let second = first + 1; second < parts.length; second += 1) {
      if (surfaceIntersectionArea(parts[first]!, parts[second]!) > tolerance) return false;
    }
  }
  const parentArea = surfaceArea(parent);
  const partsArea = parts.reduce((sum, part) => sum + surfaceArea(part), 0);
  return parentArea > tolerance && Math.abs(partsArea - parentArea) <= tolerance;
}

function convexFace(polygon: PolygonGeometry): Position2[] | undefined {
  if (polygon.coordinates.length !== 1) return;
  const ring = polygon.coordinates[0];
  if (!ring || ring.length < 4 || ring.length > 5) return;
  const points = ringWithoutClosure(ring);
  const n = points.length;
  if (n !== 3 && n !== 4) return;
  let orientation = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    const c = points[(i + 2) % n]!;
    const turn = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (!Number.isFinite(turn) || Math.abs(turn) <= EPSILON || turn * orientation < 0) return;
    orientation = turn;
  }
  return orientation < 0 ? points.reverse() : points;
}

export function polygonsHaveAreaOverlap(a: PolygonGeometry, b: PolygonGeometry): boolean {
  const first = convexFace(a);
  const second = first && convexFace(b);
  if (first && second) {
    const area = convexIntersectionArea(first, second);
    // Near the cutoff, preserve the rounding of the triangulated calculation.
    if (Math.abs(area - 1e-4) > 1e-8) return area > 1e-4;
  }
  return polygonSurfaceIntersectionArea(a, b) > 1e-4;
}

export function surfaceAreaIntersects(a: SurfaceGeometry, b: SurfaceGeometry): boolean {
  return surfaceIntersectionArea(a, b) > 1e-4;
}

export function surfaceIntersects(a: SurfaceGeometry, b: SurfaceGeometry) {
  return polygonsOf(a).some((polygonA) =>
    polygonsOf(b).some((polygonB) => polygonsIntersect(polygonA, polygonB)),
  );
}

export function validateSurfaceGeometry(geometry: SurfaceGeometry) {
  const issues: string[] = [];
  const polygons = polygonsOf(geometry);
  if (polygons.length === 0) issues.push("GEOMETRY_EMPTY");

  polygons.forEach((polygon, polygonIndex) => {
    const [outer, ...holes] = polygon.coordinates;
    if (!outer || outer.length < 4 || !samePosition(outer[0]!, outer.at(-1)!)) {
      issues.push(`POLYGON_${polygonIndex}_OUTER_RING_NOT_CLOSED`);
      return;
    }
    if (!isSimpleRing(outer)) issues.push(`POLYGON_${polygonIndex}_OUTER_RING_SELF_INTERSECTS`);
    if (Math.abs(signedRingArea(outer)) <= EPSILON)
      issues.push(`POLYGON_${polygonIndex}_OUTER_RING_ZERO_AREA`);

    holes.forEach((hole, holeIndex) => {
      if (hole.length < 4 || !samePosition(hole[0]!, hole.at(-1)!)) {
        issues.push(`POLYGON_${polygonIndex}_HOLE_${holeIndex}_NOT_CLOSED`);
        return;
      }
      if (!isSimpleRing(hole))
        issues.push(`POLYGON_${polygonIndex}_HOLE_${holeIndex}_SELF_INTERSECTS`);

      const holePoints = ringWithoutClosure(hole);
      // Check that ALL vertices of the hole are contained inside or on boundary of outer ring
      const allPointsInside = holePoints.every((pt) => pointInRing(pt, outer));
      if (!allPointsInside) {
        issues.push(`POLYGON_${polygonIndex}_HOLE_${holeIndex}_OUTSIDE_OUTER_RING`);
      }

      // Check that hole edges do not properly cross outer ring edges
      const outerEdges = ringEdges(outer);
      const holeEdges = ringEdges(hole);
      let holeCrossesOuter = false;
      for (const [h1, h2] of holeEdges) {
        for (const [o1, o2] of outerEdges) {
          if (segmentsCrossProper(h1, h2, o1, o2)) {
            holeCrossesOuter = true;
            break;
          }
        }
        if (holeCrossesOuter) break;
      }
      if (holeCrossesOuter && allPointsInside) {
        issues.push(`POLYGON_${polygonIndex}_HOLE_${holeIndex}_OUTSIDE_OUTER_RING`);
      }
    });

    // Check that holes within the same polygon do not overlap each other
    for (let hA = 0; hA < holes.length; hA++) {
      for (let hB = hA + 1; hB < holes.length; hB++) {
        const polyA: PolygonGeometry = { type: "Polygon", coordinates: [holes[hA]!] };
        const polyB: PolygonGeometry = { type: "Polygon", coordinates: [holes[hB]!] };
        if (polygonsHaveAreaOverlap(polyA, polyB)) {
          issues.push(`POLYGON_${polygonIndex}_HOLES_OVERLAP`);
        }
      }
    }
  });

  // For MultiPolygon, check that component polygons do not overlap with positive area
  if (geometry.type === "MultiPolygon") {
    const polys = polygonsOf(geometry);
    for (let i = 0; i < polys.length; i++) {
      for (let j = i + 1; j < polys.length; j++) {
        if (polygonsHaveAreaOverlap(polys[i]!, polys[j]!)) {
          issues.push(`MULTIPOLYGON_COMPONENTS_OVERLAP`);
        }
      }
    }
  }

  return issues;
}

export function cloneSurfaceGeometry(geometry: SurfaceGeometry): SurfaceGeometry {
  return geometry.type === "Polygon"
    ? {
        type: "Polygon",
        coordinates: geometry.coordinates.map((ring) => ring.map(([x, z]) => [x, z])),
      }
    : {
        type: "MultiPolygon",
        coordinates: geometry.coordinates.map((polygon) =>
          polygon.map((ring) => ring.map(([x, z]) => [x, z])),
        ),
      };
}

export function surfaceBounds(geometry: SurfaceGeometry) {
  let minX = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxZ = -Infinity;
  let empty = true;
  for (const polygon of polygonsOf(geometry)) {
    for (const ring of polygon.coordinates) {
      for (const point of ring) {
        empty = false;
        minX = Math.min(minX, point[0]);
        minZ = Math.min(minZ, point[1]);
        maxX = Math.max(maxX, point[0]);
        maxZ = Math.max(maxZ, point[1]);
      }
    }
  }
  if (empty) throw new Error("GEOMETRY_HAS_NO_POSITIONS");
  return { minX, minZ, maxX, maxZ };
}

export function surfaceCentroid(geometry: SurfaceGeometry): Position2 {
  const ringCentroid = (ring: LinearRing): { centroid: Position2; area: number } => {
    const points = ringWithoutClosure(ring);
    let twiceArea = 0;
    let xWeighted = 0;
    let zWeighted = 0;
    for (let index = 0; index < points.length; index += 1) {
      const current = points[index]!;
      const next = points[(index + 1) % points.length]!;
      const cross = current[0] * next[1] - next[0] * current[1];
      twiceArea += cross;
      xWeighted += (current[0] + next[0]) * cross;
      zWeighted += (current[1] + next[1]) * cross;
    }
    const signedArea = twiceArea / 2;
    if (Math.abs(signedArea) <= EPSILON) return { centroid: [0, 0], area: 0 };
    return {
      centroid: [xWeighted / (6 * signedArea), zWeighted / (6 * signedArea)],
      area: Math.abs(signedArea),
    };
  };

  let totalArea = 0;
  let weightedX = 0;
  let weightedZ = 0;
  for (const polygon of polygonsOf(geometry)) {
    const [outer, ...holes] = polygon.coordinates;
    if (!outer) continue;
    const outerMass = ringCentroid(outer);
    let polygonArea = outerMass.area;
    let polygonX = outerMass.centroid[0] * outerMass.area;
    let polygonZ = outerMass.centroid[1] * outerMass.area;
    for (const hole of holes) {
      const holeMass = ringCentroid(hole);
      polygonArea -= holeMass.area;
      polygonX -= holeMass.centroid[0] * holeMass.area;
      polygonZ -= holeMass.centroid[1] * holeMass.area;
    }
    if (polygonArea <= EPSILON) continue;
    totalArea += polygonArea;
    weightedX += polygonX;
    weightedZ += polygonZ;
  }
  if (totalArea <= EPSILON) throw new Error("GEOMETRY_HAS_NO_POSITIVE_AREA");
  return [weightedX / totalArea, weightedZ / totalArea];
}

export function isAxisAlignedRectangle(geometry: SurfaceGeometry, tolerance = 1e-4): boolean {
  if (geometry.type !== "Polygon" || geometry.coordinates.length !== 1) return false;
  const points = ringWithoutClosure(geometry.coordinates[0] ?? []);
  if (points.length !== 4) return false;
  const { minX, minZ, maxX, maxZ } = surfaceBounds(geometry);
  if (maxX - minX <= tolerance || maxZ - minZ <= tolerance) return false;
  const matched = new Set<string>();
  for (const [x, z] of points) {
    const cx = Math.abs(x - minX) <= tolerance ? 0 : Math.abs(x - maxX) <= tolerance ? 1 : -1;
    const cz = Math.abs(z - minZ) <= tolerance ? 0 : Math.abs(z - maxZ) <= tolerance ? 1 : -1;
    if (cx < 0 || cz < 0) return false;
    matched.add(`${cx},${cz}`);
  }
  return matched.size === 4;
}

export function implicitPitchedRoofHeight(geometry: SurfaceGeometry): number {
  if (!isAxisAlignedRectangle(geometry)) return 0;
  const bounds = surfaceBounds(geometry);
  const span = Math.min(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ);
  return span > 0.6 ? Math.max(1.2, Math.min(4, span * 0.35)) : 0;
}

export function renderedRoofAllowance(
  geometry: SurfaceGeometry,
  roofType: string | undefined,
  explicitRoofHeight: number | undefined,
  isEstimatedMassing: boolean,
  hasRoofColor = false,
): number {
  if (roofType === "gabled" || roofType === "hipped" || roofType === "corrugated") {
    const implicitHeight = implicitPitchedRoofHeight(geometry);
    if (implicitHeight > 0) {
      if (explicitRoofHeight !== undefined) {
        return Number.isFinite(explicitRoofHeight) && explicitRoofHeight > 0
          ? explicitRoofHeight
          : 0;
      }
      return implicitHeight;
    }
    return isEstimatedMassing && roofType === "corrugated" ? 0.18 : 0;
  }
  if (isEstimatedMassing) {
    return roofType === "terrace_tum" ? 2.26 : 0.16;
  }
  if (hasRoofColor && (roofType === "flat" || roofType === "terrace_tum")) {
    return 0.16;
  }
  return 0;
}

export interface PitchedRoofPrism {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  eaveY: number;
  roofHeight: number;
  alongX: boolean;
  inset: number;
}

export function createPitchedRoofPrism(
  geometry: SurfaceGeometry,
  eaveY: number,
  roofType: string | undefined,
  explicitRoofHeight: number | undefined,
): PitchedRoofPrism | undefined {
  if (roofType !== "gabled" && roofType !== "hipped" && roofType !== "corrugated") {
    return undefined;
  }
  if (!isAxisAlignedRectangle(geometry)) return undefined;
  const { minX, maxX, minZ, maxZ } = surfaceBounds(geometry);
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  if (spanX <= 0.6 || spanZ <= 0.6) return undefined;
  const roofHeight =
    explicitRoofHeight === undefined
      ? Math.max(1.2, Math.min(4, Math.min(spanX, spanZ) * 0.35))
      : explicitRoofHeight;
  if (!Number.isFinite(roofHeight) || roofHeight <= 0) return undefined;
  const inset = Math.min(0.6, Math.min(spanX, spanZ) * 0.08);
  return {
    minX,
    maxX,
    minZ,
    maxZ,
    eaveY,
    roofHeight,
    alongX: spanX >= spanZ,
    inset,
  };
}

export function pitchedRoofSliceAt(prism: PitchedRoofPrism, y: number): PolygonGeometry | null {
  const t = Math.max(0, (y - prism.eaveY) / prism.roofHeight);
  if (t >= 1 - 1e-12) return null;
  const x0 = prism.alongX
    ? prism.minX + prism.inset * t
    : prism.minX + (prism.maxX - prism.minX) * 0.5 * t;
  const x1 = prism.alongX
    ? prism.maxX - prism.inset * t
    : prism.maxX - (prism.maxX - prism.minX) * 0.5 * t;
  const z0 = prism.alongX
    ? prism.minZ + (prism.maxZ - prism.minZ) * 0.5 * t
    : prism.minZ + prism.inset * t;
  const z1 = prism.alongX
    ? prism.maxZ - (prism.maxZ - prism.minZ) * 0.5 * t
    : prism.maxZ - prism.inset * t;
  if (x1 - x0 <= 1e-6 || z1 - z0 <= 1e-6) return null;
  return {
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
  };
}

export interface VerticalMassingElement {
  geometry: SurfaceGeometry;
  baseElevation?: number | undefined;
  wallHeight?: number | undefined;
  levels?: number | undefined;
  roofHeight?: number | undefined;
  roofType?: string | undefined;
  roofColor?: string | undefined;
  attributes?: Record<string, Provenance> | undefined;
}

export function renderedBuildingElementTopElevation(
  element: VerticalMassingElement,
  fallbackBaseY: number,
  unknownHeightAllowance = Infinity,
  parentRoofColor?: string,
  syntheticWorld = false,
): { baseY: number; topY: number; heightKnown: boolean } {
  const baseY = Number.isFinite(element.baseElevation) ? element.baseElevation! : fallbackBaseY;
  const rawWallHeight =
    Number.isFinite(element.wallHeight) && element.wallHeight! > 0 ? element.wallHeight! : 0;
  const assessment = assessWallHeight(
    {
      wallHeight: rawWallHeight,
      levels: element.levels,
      roofHeight: element.roofHeight,
      baseElevation: element.baseElevation,
      attributes: element.attributes,
    },
    syntheticWorld,
  );
  const renderedWallHeight =
    Number.isFinite(assessment.renderedHeight) && assessment.renderedHeight > 0
      ? assessment.renderedHeight
      : 0;
  const roofAllowance = renderedRoofAllowance(
    element.geometry,
    element.roofType,
    element.roofHeight,
    false,
    Boolean(element.roofColor ?? parentRoofColor),
  );
  const hasExplicitRenderedRoof =
    typeof element.roofHeight === "number" &&
    Number.isFinite(element.roofHeight) &&
    element.roofHeight > 0 &&
    roofAllowance > 0;
  const heightKnown =
    assessment.status !== "unknown" && (renderedWallHeight > 0 || hasExplicitRenderedRoof);
  const topY = heightKnown
    ? baseY + renderedWallHeight + roofAllowance
    : Number.isFinite(unknownHeightAllowance)
      ? baseY + unknownHeightAllowance
      : Infinity;
  return { baseY, topY, heightKnown };
}

function convexHull2dOpen(points: readonly Position2[]): Position2[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const unique: Position2[] = [];
  for (const pt of sorted) {
    const prev = unique.at(-1);
    if (!prev || (pt[0] - prev[0]) ** 2 + (pt[1] - prev[1]) ** 2 > 1e-18) {
      unique.push(pt);
    }
  }
  if (unique.length < 3) return [];
  const lower: Position2[] = [];
  for (const pt of unique) {
    while (lower.length >= 2 && orientation(lower.at(-2)!, lower.at(-1)!, pt) <= 1e-9) {
      lower.pop();
    }
    lower.push(pt);
  }
  const upper: Position2[] = [];
  for (let i = unique.length - 1; i >= 0; i -= 1) {
    const pt = unique[i]!;
    while (upper.length >= 2 && orientation(upper.at(-2)!, upper.at(-1)!, pt) <= 1e-9) {
      upper.pop();
    }
    upper.push(pt);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

export function polygonMinOrientedWidth(polygon: PolygonGeometry): number {
  const outer = ringWithoutClosure(polygon.coordinates[0] ?? []);
  const hull = convexHull2dOpen(outer);
  if (hull.length < 3) return 0;
  let minWidth = Infinity;
  for (let i = 0; i < hull.length; i += 1) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len <= 1e-9) continue;
    const nx = -(b[1] - a[1]) / len;
    const nz = (b[0] - a[0]) / len;
    let minProj = Infinity;
    let maxProj = -Infinity;
    for (const [x, z] of hull) {
      const proj = x * nx + z * nz;
      if (proj < minProj) minProj = proj;
      if (proj > maxProj) maxProj = proj;
    }
    const width = maxProj - minProj;
    if (width < minWidth) minWidth = width;
  }
  return Number.isFinite(minWidth) ? minWidth : 0;
}

function projectPointOntoSegment(
  point: Position2,
  start: Position2,
  end: Position2,
): { closest: Position2; t: number; distSq: number } {
  const dx = end[0] - start[0];
  const dz = end[1] - start[1];
  const lenSq = dx * dx + dz * dz;
  const t =
    lenSq <= 1e-18
      ? 0
      : Math.max(0, Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dz) / lenSq));
  const cx = start[0] + t * dx;
  const cz = start[1] + t * dz;
  return { closest: [cx, cz], t, distSq: (point[0] - cx) ** 2 + (point[1] - cz) ** 2 };
}

function closestPointsBetweenSegments(
  a1: Position2,
  a2: Position2,
  b1: Position2,
  b2: Position2,
): { pA: Position2; pB: Position2; tA: number; tB: number; distSq: number } {
  const dAx = a2[0] - a1[0];
  const dAz = a2[1] - a1[1];
  const dBx = b2[0] - b1[0];
  const dBz = b2[1] - b1[1];
  const lenA = Math.hypot(dAx, dAz);
  const lenB = Math.hypot(dBx, dBz);
  const cross = dAx * dBz - dAz * dBx;
  if (lenA > 1e-12 && lenB > 1e-12 && Math.abs(cross) <= 1e-9 * lenA * lenB) {
    const ux = dAx / lenA;
    const uz = dAz / lenA;
    const s1 = (b1[0] - a1[0]) * ux + (b1[1] - a1[1]) * uz;
    const s2 = (b2[0] - a1[0]) * ux + (b2[1] - a1[1]) * uz;
    const lo = Math.max(0, Math.min(s1, s2));
    const hi = Math.min(lenA, Math.max(s1, s2));
    if (hi >= lo - 1e-12) {
      const tA = Math.max(0, Math.min(1, (0.5 * (lo + hi)) / lenA));
      const pA: Position2 = [a1[0] + tA * dAx, a1[1] + tA * dAz];
      const projB = projectPointOntoSegment(pA, b1, b2);
      return { pA, pB: projB.closest, tA, tB: projB.t, distSq: projB.distSq };
    }
  }
  const c1 = projectPointOntoSegment(a1, b1, b2);
  let best = { pA: a1, pB: c1.closest, tA: 0, tB: c1.t, distSq: c1.distSq };
  const c2 = projectPointOntoSegment(a2, b1, b2);
  if (c2.distSq < best.distSq) {
    best = { pA: a2, pB: c2.closest, tA: 1, tB: c2.t, distSq: c2.distSq };
  }
  const c3 = projectPointOntoSegment(b1, a1, a2);
  if (c3.distSq < best.distSq) {
    best = { pA: c3.closest, pB: b1, tA: c3.t, tB: 0, distSq: c3.distSq };
  }
  const c4 = projectPointOntoSegment(b2, a1, a2);
  if (c4.distSq < best.distSq) {
    best = { pA: c4.closest, pB: b2, tA: c4.t, tB: 1, distSq: c4.distSq };
  }
  return best;
}

function pointStrictlyInsidePolygon(point: Position2, polygon: PolygonGeometry): boolean {
  const [outer, ...holes] = polygon.coordinates;
  if (!outer || !pointInRing(point, outer)) return false;
  for (const ring of polygon.coordinates) {
    for (const [start, end] of ringEdges(ring)) {
      if (pointOnSegment(point, start, end, 1e-6)) return false;
    }
  }
  for (const hole of holes) {
    if (pointInRing(point, hole)) return false;
  }
  return true;
}

export function polygonMinLocalNeck(polygon: PolygonGeometry): number {
  const ringPerimeters: number[] = [];
  const edges: Array<{
    ringIdx: number;
    edgeIdx: number;
    ringEdgeCount: number;
    a: Position2;
    b: Position2;
    startLen: number;
    edgeLen: number;
  }> = [];

  for (let ringIdx = 0; ringIdx < polygon.coordinates.length; ringIdx += 1) {
    const open = ringWithoutClosure(polygon.coordinates[ringIdx] ?? []);
    if (open.length < 3) {
      ringPerimeters.push(0);
      continue;
    }
    let acc = 0;
    for (let edgeIdx = 0; edgeIdx < open.length; edgeIdx += 1) {
      const a = open[edgeIdx]!;
      const b = open[(edgeIdx + 1) % open.length]!;
      const edgeLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      edges.push({ ringIdx, edgeIdx, ringEdgeCount: open.length, a, b, startLen: acc, edgeLen });
      acc += edgeLen;
    }
    ringPerimeters.push(acc);
  }

  let minNeck = Infinity;
  for (let i = 0; i < edges.length; i += 1) {
    const eA = edges[i]!;
    for (let j = i + 1; j < edges.length; j += 1) {
      const eB = edges[j]!;
      if (eA.ringIdx === eB.ringIdx) {
        const diff = Math.abs(eB.edgeIdx - eA.edgeIdx);
        if (diff <= 1 || diff === eA.ringEdgeCount - 1) continue;
      }
      const closest = closestPointsBetweenSegments(eA.a, eA.b, eB.a, eB.b);
      if (closest.distSq >= minNeck * minNeck) continue;
      const d = Math.sqrt(closest.distSq);
      if (d <= 1e-6) continue;
      if (eA.ringIdx === eB.ringIdx) {
        const posA = eA.startLen + closest.tA * eA.edgeLen;
        const posB = eB.startLen + closest.tB * eB.edgeLen;
        const rawArc = Math.abs(posB - posA);
        const shortArc = Math.min(rawArc, ringPerimeters[eA.ringIdx]! - rawArc);
        if (shortArc < Math.max(1.5, 2.5 * d)) continue;
      }
      const q25: Position2 = [
        closest.pA[0] + 0.25 * (closest.pB[0] - closest.pA[0]),
        closest.pA[1] + 0.25 * (closest.pB[1] - closest.pA[1]),
      ];
      const q50: Position2 = [
        0.5 * (closest.pA[0] + closest.pB[0]),
        0.5 * (closest.pA[1] + closest.pB[1]),
      ];
      const q75: Position2 = [
        closest.pA[0] + 0.75 * (closest.pB[0] - closest.pA[0]),
        closest.pA[1] + 0.75 * (closest.pB[1] - closest.pA[1]),
      ];
      if (
        !pointStrictlyInsidePolygon(q25, polygon) ||
        !pointStrictlyInsidePolygon(q50, polygon) ||
        !pointStrictlyInsidePolygon(q75, polygon)
      ) {
        continue;
      }
      let crossesBoundary = false;
      for (const edge of edges) {
        if (segmentsCrossProper(closest.pA, closest.pB, edge.a, edge.b)) {
          crossesBoundary = true;
          break;
        }
      }
      if (!crossesBoundary) {
        minNeck = d;
      }
    }
  }
  return minNeck;
}
