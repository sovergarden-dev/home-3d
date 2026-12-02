import { LIFE_DIMENSIONS, type LifeKind } from "./dimensions";
import type { LifeEdge, LifeGraph } from "./graph";

export interface CurvePiece {
  readonly kind: 0 | 1; // 0 = line, 1 = quadratic Bezier
  readonly p0x: number;
  readonly p0z: number;
  readonly cx: number;
  readonly cz: number;
  readonly p1x: number;
  readonly p1z: number;
  readonly t0x: number;
  readonly t0z: number;
  readonly t1x: number;
  readonly t1z: number;
  readonly len: number;
  readonly sStart: number;
  readonly sEnd: number;
  readonly vCap: number;
  readonly arcSamples: Float32Array | null;
}

export interface LanePoseOut {
  x: number;
  z: number;
  tx: number;
  tz: number;
  angle: number;
  vCap: number;
}

export interface DirectedLane {
  readonly dId: number;
  readonly edgeId: number;
  readonly dir: 1 | -1;
  readonly fromNode: number;
  readonly toNode: number;
  readonly offset: number;
  readonly laneSlot: number;
  readonly length: number;
  readonly pieces: readonly CurvePiece[];
  readonly stopLineS: number;
  readonly trimStart: number;
  readonly trimEnd: number;
  readonly exitS: number;
  readonly isPerimeterExit: boolean;
  readonly portalEntryS: number;
  readonly isPerimeterEntry: boolean;
}

export interface TransitionLink {
  readonly fromDId: number;
  readonly toDId: number;
  readonly connectorId: number;
  readonly fromS: number;
  readonly entryS: number;
  readonly score: number;
  readonly sameRoad: boolean;
  readonly dotHeading: number;
  readonly rankDelta: number;
}

export interface KindRouting {
  readonly kind: LifeKind;
  readonly lanes: readonly DirectedLane[];
  readonly suitableDir: Uint8Array;
  readonly exitRank: Int32Array;
  readonly continuable: Uint8Array;
  readonly entryDIds: readonly number[];
  readonly spawnableDIds: readonly number[];
  readonly transitions: readonly TransitionLink[][];
}

export interface RoutingNetwork {
  readonly dCount: number;
  readonly physicalDeg: Int32Array;
  readonly maxR: number;
  readonly centerX: number;
  readonly centerZ: number;
  readonly edgeConflictHalf: Float32Array;
  readonly connectors: readonly {
    readonly pieces: readonly CurvePiece[];
    readonly length: number;
    readonly minVCap: number;
    readonly endX: number;
    readonly endZ: number;
    readonly endAngle: number;
    readonly pts: Float32Array;
    readonly tans: Float32Array;
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  }[];
  forKind(kind: LifeKind): KindRouting;
}

export type SafePoseFn = (x: number, z: number, angle: number, kind: LifeKind) => boolean;

const ARC_STEPS = 16;
const OMEGA_MAX_RAD = (120 * Math.PI) / 180;

export const isWalkerKind = (kind: LifeKind) =>
  kind === "pedestrian" ||
  kind === "vendor" ||
  kind === "dog" ||
  kind === "cat" ||
  kind === "chicken";

const classWeight = (roadClass: LifeEdge["roadClass"]): number =>
  roadClass === "primary"
    ? 1.5
    : roadClass === "secondary"
      ? 1.0
      : roadClass === "alley" || roadClass === "service"
        ? -1.0
        : 0;

const pointSegDistSq = (
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const abx = bx - ax;
  const abz = bz - az;
  const abLenSq = abx * abx + abz * abz;
  if (abLenSq <= 1e-10) {
    const dx = px - ax;
    const dz = pz - az;
    return dx * dx + dz * dz;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / abLenSq));
  const dx = px - (ax + t * abx);
  const dz = pz - (az + t * abz);
  return dx * dx + dz * dz;
};

const linePiece = (x0: number, z0: number, x1: number, z1: number, sStart: number): CurvePiece => {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const len = Math.hypot(dx, dz) || 1e-4;
  const tx = dx / len;
  const tz = dz / len;
  return {
    kind: 0,
    p0x: x0,
    p0z: z0,
    cx: (x0 + x1) * 0.5,
    cz: (z0 + z1) * 0.5,
    p1x: x1,
    p1z: z1,
    t0x: tx,
    t0z: tz,
    t1x: tx,
    t1z: tz,
    len,
    sStart,
    sEnd: sStart + len,
    vCap: Infinity,
    arcSamples: null,
  };
};

const buildQuadPiece = (
  p0x: number,
  p0z: number,
  cx: number,
  cz: number,
  p1x: number,
  p1z: number,
  sStart: number,
  aLat: number,
  baseSpeed: number,
): CurvePiece | null => {
  const ax = cx - p0x;
  const az = cz - p0z;
  const bx = p1x - 2 * cx + p0x;
  const bz = p1z - 2 * cz + p0z;

  const arcSamples = new Float32Array(ARC_STEPS + 1);
  let total = 0;
  let maxKappa = 0;
  const num = Math.abs(2 * ax * (2 * bz) - 2 * az * (2 * bx)); // 4 * |cross(A, B)| constant

  let prevSpeed = 0;
  for (let i = 0; i <= ARC_STEPS; i++) {
    const u = i / ARC_STEPS;
    const qpx = 2 * (ax + u * bx);
    const qpz = 2 * (az + u * bz);
    const sp = Math.hypot(qpx, qpz);
    if (sp < 1e-5) return null;
    if (i > 0) {
      total += 0.5 * (prevSpeed + sp) * (1 / ARC_STEPS);
    }
    arcSamples[i] = total;
    prevSpeed = sp;
    const kappa = num / (sp * sp * sp);
    if (kappa > maxKappa) maxKappa = kappa;
  }
  if (total < 1e-4) return null;
  for (let i = 1; i <= ARC_STEPS; i++) {
    arcSamples[i] = (arcSamples[i]! / total) * total;
  }
  arcSamples[ARC_STEPS] = total;

  const s0 = Math.hypot(ax, az) || 1;
  const s1x = p1x - cx;
  const s1z = p1z - cz;
  const s1 = Math.hypot(s1x, s1z) || 1;

  const minCurveSpeed = aLat >= 1.2 ? 0.75 : 0.45;
  const vCap =
    maxKappa > 1e-5
      ? Math.max(
          Math.min(baseSpeed, minCurveSpeed),
          Math.min(baseSpeed, Math.sqrt(aLat / maxKappa), OMEGA_MAX_RAD / maxKappa),
        )
      : baseSpeed;

  return {
    kind: 1,
    p0x,
    p0z,
    cx,
    cz,
    p1x,
    p1z,
    t0x: ax / s0,
    t0z: az / s0,
    t1x: s1x / s1,
    t1z: s1z / s1,
    len: total,
    sStart,
    sEnd: sStart + total,
    vCap,
    arcSamples,
  };
};

export const sampleCurvePiece = (piece: CurvePiece, localS: number, out: LanePoseOut): void => {
  const s = localS <= 0 ? 0 : localS >= piece.len ? piece.len : localS;
  if (piece.kind === 0) {
    const u = s / piece.len;
    out.x = piece.p0x + (piece.p1x - piece.p0x) * u;
    out.z = piece.p0z + (piece.p1z - piece.p0z) * u;
    out.tx = piece.t0x;
    out.tz = piece.t0z;
    out.angle = Math.atan2(out.tz, out.tx);
    out.vCap = piece.vCap;
    return;
  }
  const lut = piece.arcSamples!;
  let lo = 0;
  let hi = ARC_STEPS;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (lut[mid]! <= s) lo = mid;
    else hi = mid;
  }
  const span = lut[lo + 1]! - lut[lo]!;
  const frac = span > 1e-7 ? (s - lut[lo]!) / span : 0;
  const u = (lo + frac) / ARC_STEPS;
  const omt = 1 - u;
  out.x = omt * omt * piece.p0x + 2 * omt * u * piece.cx + u * u * piece.p1x;
  out.z = omt * omt * piece.p0z + 2 * omt * u * piece.cz + u * u * piece.p1z;
  const dux = 2 * (omt * (piece.cx - piece.p0x) + u * (piece.p1x - piece.cx));
  const duz = 2 * (omt * (piece.cz - piece.p0z) + u * (piece.p1z - piece.cz));
  const dLen = Math.hypot(dux, duz) || 1;
  out.tx = dux / dLen;
  out.tz = duz / dLen;
  out.angle = Math.atan2(out.tz, out.tx);
  out.vCap = piece.vCap;
};

export const samplePieceChain = (
  pieces: readonly CurvePiece[],
  sMeters: number,
  out: LanePoseOut,
): { pieceIndex: number; vCapUpcoming: number; distToNextCurve: number } => {
  if (pieces.length === 0) {
    out.x = 0;
    out.z = 0;
    out.tx = 1;
    out.tz = 0;
    out.angle = 0;
    out.vCap = 0;
    return { pieceIndex: 0, vCapUpcoming: Infinity, distToNextCurve: Infinity };
  }
  const last = pieces[pieces.length - 1]!;
  const clamped = sMeters <= 0 ? 0 : sMeters >= last.sEnd ? last.sEnd : sMeters;
  let idx = 0;
  while (idx < pieces.length - 1 && clamped > pieces[idx]!.sEnd) idx++;
  const piece = pieces[idx]!;
  sampleCurvePiece(piece, clamped - piece.sStart, out);

  let vCapUpcoming = Infinity;
  let distToNextCurve = Infinity;
  for (let j = idx + 1; j < pieces.length; j++) {
    const next = pieces[j]!;
    if (Number.isFinite(next.vCap) && next.vCap < vCapUpcoming) {
      vCapUpcoming = next.vCap;
      distToNextCurve = Math.max(0, next.sStart - clamped);
      break;
    }
  }
  return { pieceIndex: idx, vCapUpcoming, distToNextCurve };
};

const buildConnectorPieces = (
  p0x: number,
  p0z: number,
  t0x: number,
  t0z: number,
  p1x: number,
  p1z: number,
  t1x: number,
  t1z: number,
  aLat: number,
  baseSpeed: number,
): CurvePiece[] | null => {
  const dx = p1x - p0x;
  const dz = p1z - p0z;
  const chord = Math.hypot(dx, dz);
  if (chord < 0.02) {
    return [linePiece(p0x, p0z, p1x, p1z, 0)];
  }
  const dotT = t0x * t1x + t0z * t1z;
  const ux = dx / chord;
  const uz = dz / chord;
  const alignA = t0x * ux + t0z * uz;
  const alignB = t1x * ux + t1z * uz;
  if (dotT > 0.9998 && alignA > 0.9998 && alignB > 0.9998) {
    return [linePiece(p0x, p0z, p1x, p1z, 0)];
  }

  const den = t0x * t1z - t0z * t1x;
  if (Math.abs(den) > 1e-3 && dotT > -0.85) {
    const a = (dx * t1z - dz * t1x) / den;
    const b = (dx * t0z - dz * t0x) / den;
    const maxHandle = Math.max(4.5, chord * 2.2);
    if (a > 0.08 && b > 0.08 && a <= maxHandle && b <= maxHandle) {
      const cx = p0x + a * t0x;
      const cz = p0z + a * t0z;
      const q = buildQuadPiece(p0x, p0z, cx, cz, p1x, p1z, 0, aLat, baseSpeed);
      if (q) return [q];
    }
  }

  const scales = [0.35, 0.25, 0.45, 0.15];
  for (const sc of scales) {
    const h = Math.max(0.2, Math.min(4.0, chord * sc));
    const c0x = p0x + h * t0x;
    const c0z = p0z + h * t0z;
    const c1x = p1x - h * t1x;
    const c1z = p1z - h * t1z;
    const mx = 0.5 * (c0x + c1x);
    const mz = 0.5 * (c0z + c1z);
    const q1 = buildQuadPiece(p0x, p0z, c0x, c0z, mx, mz, 0, aLat, baseSpeed);
    if (!q1) continue;
    const q2 = buildQuadPiece(mx, mz, c1x, c1z, p1x, p1z, q1.len, aLat, baseSpeed);
    if (!q2) continue;
    return [q1, q2];
  }
  return [linePiece(p0x, p0z, p1x, p1z, 0)];
};

const buildTurnaroundPieces = (
  p0x: number,
  p0z: number,
  t0x: number,
  t0z: number,
  p1x: number,
  p1z: number,
  t1x: number,
  t1z: number,
  aLat: number,
  baseSpeed: number,
): CurvePiece[] | null => {
  const dx = p1x - p0x;
  const dz = p1z - p0z;
  const width = Math.hypot(dx, dz);
  if (width < 0.4) return null;
  const radius = width * 0.5;
  const midX = 0.5 * (p0x + p1x) + t0x * radius;
  const midZ = 0.5 * (p0z + p1z) + t0z * radius;
  const nx = dx / width;
  const nz = dz / width;
  const c0x = p0x + t0x * radius;
  const c0z = p0z + t0z * radius;
  const c1x = p1x - t1x * radius;
  const c1z = p1z - t1z * radius;
  const m1x = midX - nx * 0.001;
  const m1z = midZ - nz * 0.001;
  const q1 = buildQuadPiece(p0x, p0z, c0x, c0z, m1x, m1z, 0, aLat, baseSpeed);
  if (!q1) return null;
  const q2 = buildQuadPiece(m1x, m1z, c1x, c1z, p1x, p1z, q1.len, aLat, baseSpeed);
  if (!q2) return null;
  return [q1, q2];
};

const buildDirectedLanePieces = (
  edge: LifeEdge,
  dir: 1 | -1,
  offsetMag: number,
  aLat: number,
  baseSpeed: number,
): CurvePiece[] => {
  const nVerts = edge.points.length / 2;
  const rawX: number[] = [];
  const rawZ: number[] = [];
  if (dir > 0) {
    for (let i = 0; i < nVerts; i++) {
      rawX.push(edge.points[i * 2]!);
      rawZ.push(edge.points[i * 2 + 1]!);
    }
  } else {
    for (let i = nVerts - 1; i >= 0; i--) {
      rawX.push(edge.points[i * 2]!);
      rawZ.push(edge.points[i * 2 + 1]!);
    }
  }

  interface ShiftedSeg {
    ax: number;
    az: number;
    bx: number;
    bz: number;
    tx: number;
    tz: number;
    len: number;
  }
  const segs: ShiftedSeg[] = [];
  for (let i = 0; i < rawX.length - 1; i++) {
    const dx = rawX[i + 1]! - rawX[i]!;
    const dz = rawZ[i + 1]! - rawZ[i]!;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) continue;
    const tx = dx / len;
    const tz = dz / len;
    const ox = -tz * offsetMag;
    const oz = tx * offsetMag;
    segs.push({
      ax: rawX[i]! + ox,
      az: rawZ[i]! + oz,
      bx: rawX[i + 1]! + ox,
      bz: rawZ[i + 1]! + oz,
      tx,
      tz,
      len,
    });
  }
  if (segs.length === 0) {
    const p0x = rawX[0]!;
    const p0z = rawZ[0]!;
    return [linePiece(p0x, p0z, p0x + 0.05, p0z, 0)];
  }
  if (segs.length === 1) {
    const s = segs[0]!;
    return [linePiece(s.ax, s.az, s.bx, s.bz, 0)];
  }

  const trimStart = new Float64Array(segs.length);
  const trimEnd = new Float64Array(segs.length);
  for (let i = 0; i < segs.length - 1; i++) {
    const a = segs[i]!;
    const b = segs[i + 1]!;
    const dot = a.tx * b.tx + a.tz * b.tz;
    if (dot > 0.9998 && Math.hypot(a.bx - b.ax, a.bz - b.az) < 0.01) continue;
    const tA = Math.min(2.0, a.len * 0.32);
    const tB = Math.min(2.0, b.len * 0.32);
    trimEnd[i] = tA;
    trimStart[i + 1] = tB;
  }

  const pieces: CurvePiece[] = [];
  let cursorS = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const ts = trimStart[i]!;
    const te = trimEnd[i]!;
    const usable = s.len - ts - te;
    const sx = s.ax + s.tx * ts;
    const sz = s.az + s.tz * ts;
    const ex = s.bx - s.tx * te;
    const ez = s.bz - s.tz * te;
    if (usable > 0.02) {
      const lp = linePiece(sx, sz, ex, ez, cursorS);
      pieces.push(lp);
      cursorS = lp.sEnd;
    }
    if (i < segs.length - 1) {
      const next = segs[i + 1]!;
      const nsx = next.ax + next.tx * trimStart[i + 1]!;
      const nsz = next.az + next.tz * trimStart[i + 1]!;
      const dot = s.tx * next.tx + s.tz * next.tz;
      if (dot <= 0.9998 || Math.hypot(ex - nsx, ez - nsz) >= 0.01) {
        const join = buildConnectorPieces(
          ex,
          ez,
          s.tx,
          s.tz,
          nsx,
          nsz,
          next.tx,
          next.tz,
          aLat,
          baseSpeed,
        );
        if (join) {
          for (const jp of join) {
            const shifted: CurvePiece = {
              ...jp,
              sStart: cursorS,
              sEnd: cursorS + jp.len,
            };
            pieces.push(shifted);
            cursorS = shifted.sEnd;
          }
        }
      }
    }
  }
  if (pieces.length === 0) {
    const s = segs[0]!;
    pieces.push(linePiece(s.ax, s.az, s.bx, s.bz, 0));
  }
  return pieces;
};

const baseSpeedFor = (kind: LifeKind): number =>
  kind === "vendor"
    ? 0
    : isWalkerKind(kind)
      ? 1.15
      : kind === "bicycle"
        ? 3
        : kind === "bus"
          ? 4.5
          : kind === "car"
            ? 6
            : 7;

export function buildRoutingNetwork(
  graph: LifeGraph,
  safePose: SafePoseFn,
  coreRadius: number | null,
): RoutingNetwork {
  const nNodes = graph.nodes.length;
  const dCount = graph.edges.length * 2;
  const physicalDeg = new Int32Array(nNodes);
  for (const e of graph.edges) {
    if (e.from !== e.to) {
      physicalDeg[e.from]!++;
      physicalDeg[e.to]!++;
    }
  }

  let sumX = 0;
  let sumZ = 0;
  for (const node of graph.nodes) {
    sumX += node.x;
    sumZ += node.z;
  }
  const centerX = nNodes > 0 ? sumX / nNodes : 0;
  const centerZ = nNodes > 0 ? sumZ / nNodes : 0;
  let maxR = 0;
  for (const node of graph.nodes) {
    const r = Math.hypot(node.x - centerX, node.z - centerZ);
    if (r > maxR) maxR = r;
  }

  const edgeConflictHalf = new Float32Array(nNodes);
  for (const e of graph.edges) {
    const walkHalf = e.width * 0.5 + Math.max(1.25, e.sidewalkWidth * 0.65) + 1.4;
    if (walkHalf > edgeConflictHalf[e.from]!) edgeConflictHalf[e.from] = walkHalf;
    if (walkHalf > edgeConflictHalf[e.to]!) edgeConflictHalf[e.to] = walkHalf;
  }

  const connectors: {
    pieces: CurvePiece[];
    length: number;
    minVCap: number;
    endX: number;
    endZ: number;
    endAngle: number;
    pts: Float32Array;
    tans: Float32Array;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
  }[] = [];
  const cache = new Map<LifeKind, KindRouting>();
  const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };

  const edgeBounds = graph.edges.map((edge) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < edge.points.length; i += 2) {
      const px = edge.points[i]!;
      const pz = edge.points[i + 1]!;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
    }
    const pad = edge.width * 0.5;
    return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
  });

  const sidewalkOverlapsOtherRoad = (pieces: readonly CurvePiece[], edge: LifeEdge): boolean => {
    if (pieces.length === 0) return false;
    const totalLen = pieces[pieces.length - 1]!.sEnd;
    const sampleDistances: number[] = [];
    for (let s = 0; s < totalLen; s += 2.5) sampleDistances.push(s);
    sampleDistances.push(0.5 * totalLen, totalLen);

    for (const ds of sampleDistances) {
      samplePieceChain(pieces, ds, pose);
      const sx = pose.x;
      const sz = pose.z;
      for (const other of graph.edges) {
        if (other.id === edge.id) continue;
        const b = edgeBounds[other.id]!;
        if (sx < b.minX || sx > b.maxX || sz < b.minZ || sz > b.maxZ) continue;
        let skipCorner = false;
        const baseReach = Math.max(edge.width, other.width) * 0.5 + 2.5;
        if (other.from === edge.from || other.to === edge.from) {
          const fn = graph.nodes[edge.from]!;
          const reach = Math.max(edgeConflictHalf[edge.from]!, baseReach);
          if ((sx - fn.x) ** 2 + (sz - fn.z) ** 2 <= reach * reach) skipCorner = true;
        }
        if (!skipCorner && (other.from === edge.to || other.to === edge.to)) {
          const tn = graph.nodes[edge.to]!;
          const reach = Math.max(edgeConflictHalf[edge.to]!, baseReach);
          if ((sx - tn.x) ** 2 + (sz - tn.z) ** 2 <= reach * reach) skipCorner = true;
        }
        if (skipCorner) continue;

        const maxDistSq = (other.width * 0.45) ** 2;
        const nPts = other.points.length / 2;
        for (let i = 0; i < nPts - 1; i++) {
          const dSq = pointSegDistSq(
            sx,
            sz,
            other.points[i * 2]!,
            other.points[i * 2 + 1]!,
            other.points[(i + 1) * 2]!,
            other.points[(i + 1) * 2 + 1]!,
          );
          if (dSq < maxDistSq) return true;
        }
      }
    }
    return false;
  };

  const pieceChainSafe = (pieces: readonly CurvePiece[], kind: LifeKind): boolean => {
    if (pieces.length === 0) return false;
    const totalLen = pieces[pieces.length - 1]!.sEnd;
    for (let s = 0; ; s += Math.min(1, totalLen)) {
      const ds = Math.min(s, totalLen);
      samplePieceChain(pieces, ds, pose);
      if (!safePose(pose.x, pose.z, pose.angle, kind)) return false;
      if (ds >= totalLen) break;
    }
    return true;
  };

  const distanceToRadius = (
    pieces: readonly CurvePiece[],
    targetR: number,
    inward: boolean,
  ): number | null => {
    const total = pieces[pieces.length - 1]!.sEnd;
    const step = 1.0;
    let prevS = 0;
    samplePieceChain(pieces, 0, pose);
    let prevR = Math.hypot(pose.x, pose.z);
    for (let s = step; ; s += step) {
      const ds = Math.min(s, total);
      samplePieceChain(pieces, ds, pose);
      const r = Math.hypot(pose.x, pose.z);
      if (inward && prevR > targetR && r <= targetR) {
        const t = prevR - r > 1e-5 ? (prevR - targetR) / (prevR - r) : 0.5;
        return prevS + (ds - prevS) * t;
      }
      if (!inward && prevR <= targetR && r > targetR) {
        const t = r - prevR > 1e-5 ? (targetR - prevR) / (r - prevR) : 0.5;
        return prevS + (ds - prevS) * t;
      }
      prevS = ds;
      prevR = r;
      if (ds >= total) break;
    }
    return null;
  };

  const suitableAccess = (edge: LifeEdge, kind: LifeKind, dir: 1 | -1): boolean => {
    const dims = LIFE_DIMENSIONS[kind];
    if (edge.length < dims.length + 0.5) return false;
    if (
      kind === "vendor" &&
      (edge.width < 5.5 || edge.roadClass === "alley" || edge.roadClass === "service")
    ) {
      return false;
    }
    if (!isWalkerKind(kind)) {
      const twoWayTooNarrow = edge.direction === "both" && edge.width * 0.48 < dims.width + 0.12;
      const oneWayTooNarrow = edge.direction !== "both" && edge.width * 0.96 < dims.width + 0.16;
      if (twoWayTooNarrow || oneWayTooNarrow) return false;
      if (
        kind === "bus" &&
        (edge.width < 7 || edge.roadClass === "alley" || edge.roadClass === "service")
      ) {
        return false;
      }
    }
    if (!isWalkerKind(kind)) {
      if (dir > 0 && edge.direction === "reverse") return false;
      if (dir < 0 && edge.direction === "forward") return false;
    }
    return true;
  };

  const buildForKind = (kind: LifeKind): KindRouting => {
    const dims = LIFE_DIMENSIONS[kind];
    const walker = isWalkerKind(kind);
    const aLat = walker ? 1.0 : 1.5;
    const baseSpeed = baseSpeedFor(kind);
    const lanes: DirectedLane[] = new Array(dCount);
    const suitableDir = new Uint8Array(dCount);

    for (const edge of graph.edges) {
      for (const dir of [1, -1] as const) {
        const dId = edge.id * 2 + (dir < 0 ? 1 : 0);
        const fromNode = dir > 0 ? edge.from : edge.to;
        const toNode = dir > 0 ? edge.to : edge.from;
        const accessOk = suitableAccess(edge, kind, dir);

        let chosenOffset =
          kind === "vendor"
            ? edge.width / 2 + 0.36
            : walker
              ? edge.width / 2 + Math.max(1.25, edge.sidewalkWidth * 0.65)
              : edge.direction !== "both"
                ? 0
                : Math.min(Math.max(0, edge.width * 0.48 - dims.halfWidth), edge.width / 4);
        let pieces = buildDirectedLanePieces(edge, dir, chosenOffset, aLat, baseSpeed);
        let isSafe =
          accessOk &&
          pieceChainSafe(pieces, kind) &&
          !(walker && sidewalkOverlapsOtherRoad(pieces, edge));

        if (!isSafe && accessOk && walker && kind !== "vendor") {
          for (const fallbackOffset of [
            edge.width / 2 + Math.max(0.35, edge.sidewalkWidth / 2),
            edge.width / 2 + 0.35,
          ]) {
            chosenOffset = fallbackOffset;
            pieces = buildDirectedLanePieces(edge, dir, chosenOffset, aLat, baseSpeed);
            isSafe = pieceChainSafe(pieces, kind) && !sidewalkOverlapsOtherRoad(pieces, edge);
            if (isSafe) break;
          }
        }

        const totalLen = pieces[pieces.length - 1]!.sEnd;
        suitableDir[dId] = isSafe ? 1 : 0;

        const degFrom = physicalDeg[fromNode]!;
        const degTo = physicalDeg[toNode]!;

        samplePieceChain(pieces, 0, pose);
        const rFrom = Math.hypot(pose.x - centerX, pose.z - centerZ);
        samplePieceChain(pieces, totalLen, pose);
        const rTo = Math.hypot(pose.x - centerX, pose.z - centerZ);

        let isPerimeterEntry = false;
        let portalEntryS = Math.min(totalLen * 0.4, dims.halfLength + 0.25);
        let isPerimeterExit = false;
        let exitS = totalLen;

        if (isSafe) {
          if (coreRadius !== null) {
            const entryRing = coreRadius + 5;
            const exitRing = coreRadius + 25;
            const rOriginFrom = Math.hypot(graph.nodes[fromNode]!.x, graph.nodes[fromNode]!.z);
            const rOriginTo = Math.hypot(graph.nodes[toNode]!.x, graph.nodes[toNode]!.z);
            const ringEntry = distanceToRadius(pieces, entryRing, true);
            if (ringEntry !== null) {
              isPerimeterEntry = true;
              portalEntryS = ringEntry;
            } else if (degFrom === 1 && rOriginFrom >= coreRadius && rOriginFrom <= exitRing + 30) {
              isPerimeterEntry = true;
              portalEntryS = Math.min(totalLen * 0.4, dims.halfLength + 0.25);
            }

            const ringExit = distanceToRadius(pieces, exitRing, false);
            if (ringExit !== null && (!isPerimeterEntry || ringExit > portalEntryS + 1.0)) {
              isPerimeterExit = true;
              exitS = ringExit;
            } else if (degTo === 1 && rOriginTo >= coreRadius) {
              isPerimeterExit = true;
              exitS = totalLen;
            }
          } else {
            if (degFrom === 1 && rFrom >= maxR * 0.72) {
              isPerimeterEntry = true;
              portalEntryS = Math.min(totalLen * 0.4, dims.halfLength + 0.25);
            }
            if (degTo === 1 && rTo >= maxR * 0.72) {
              isPerimeterExit = true;
              exitS = totalLen;
            }
          }
        }

        const reqStart =
          degFrom > 2
            ? Math.max(
                1.5,
                walker
                  ? Math.max(edgeConflictHalf[fromNode]!, chosenOffset + 0.8)
                  : edgeConflictHalf[fromNode]!,
              )
            : degFrom === 1 && walker && !isPerimeterEntry
              ? Math.max(1.2, chosenOffset + 0.5)
              : degFrom === 1
                ? 0
                : Math.min(totalLen * 0.12, 0.8);
        const reqEnd =
          degTo > 2
            ? Math.max(
                1.5,
                walker
                  ? Math.max(edgeConflictHalf[toNode]!, chosenOffset + 0.8)
                  : edgeConflictHalf[toNode]!,
              )
            : degTo === 1 && walker && !isPerimeterExit
              ? Math.max(1.2, chosenOffset + 0.5)
              : degTo === 1
                ? 0
                : Math.min(totalLen * 0.12, 0.8);
        const maxTrimSum = Math.max(0, totalLen - 0.5);
        let trimStart = reqStart;
        let trimEnd = reqEnd;
        if (trimStart + trimEnd > maxTrimSum && trimStart + trimEnd > 1e-5) {
          const scale = maxTrimSum / (trimStart + trimEnd);
          trimStart *= scale;
          trimEnd *= scale;
        }
        const stopLineS = Math.max(0.1, totalLen - trimEnd);

        if (isSafe && isPerimeterEntry) {
          const minPortalS = Math.max(0.2, trimStart + dims.halfLength + 0.35);
          const maxPortalS = totalLen - trimEnd - dims.halfLength - 0.35;
          if (maxPortalS <= minPortalS) {
            isPerimeterEntry = false;
          } else {
            if (portalEntryS > maxPortalS) portalEntryS = maxPortalS;
            if (portalEntryS < minPortalS) portalEntryS = minPortalS;
            samplePieceChain(pieces, portalEntryS, pose);
            if (
              !safePose(pose.x, pose.z, pose.angle, kind) ||
              (coreRadius !== null && Math.hypot(pose.x, pose.z) < coreRadius - 5)
            ) {
              isPerimeterEntry = false;
            }
          }
        }

        lanes[dId] = {
          dId,
          edgeId: edge.id,
          dir,
          fromNode,
          toNode,
          offset: chosenOffset,
          laneSlot: 0,
          length: totalLen,
          pieces,
          stopLineS,
          trimStart,
          trimEnd,
          exitS,
          isPerimeterExit,
          portalEntryS,
          isPerimeterEntry,
        };
      }
    }

    const transitions: TransitionLink[][] = Array.from({ length: dCount }, () => []);
    const incomingTo = Array.from({ length: dCount }, () => [] as number[]);
    const rawOutgoing: DirectedLane[][] = Array.from({ length: nNodes }, () => []);
    for (let dId = 0; dId < dCount; dId++) {
      const lane = lanes[dId]!;
      if (suitableDir[dId]) rawOutgoing[lane.fromNode]!.push(lane);
    }

    const pushLink = (
      laneA: DirectedLane,
      laneB: DirectedLane,
      fromEndS: number,
      toStartS: number,
      turnaround: boolean,
    ) => {
      const p0: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
      const p1: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
      samplePieceChain(laneA.pieces, fromEndS, p0);
      samplePieceChain(laneB.pieces, toStartS, p1);
      const pieces = turnaround
        ? buildTurnaroundPieces(p0.x, p0.z, p0.tx, p0.tz, p1.x, p1.z, p1.tx, p1.tz, aLat, baseSpeed)
        : buildConnectorPieces(p0.x, p0.z, p0.tx, p0.tz, p1.x, p1.z, p1.tx, p1.tz, aLat, baseSpeed);
      if (!pieces || !pieceChainSafe(pieces, kind)) return;

      const totalLen = pieces[pieces.length - 1]!.sEnd;
      let minVCap = Infinity;
      for (const p of pieces) {
        if (p.vCap < minVCap) minVCap = p.vCap;
      }
      const pts = new Float32Array(10);
      const tans = new Float32Array(8);
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < 5; i++) {
        samplePieceChain(pieces, (totalLen * i) / 4, pose);
        pts[i * 2] = pose.x;
        pts[i * 2 + 1] = pose.z;
        if (pose.x < minX) minX = pose.x;
        if (pose.x > maxX) maxX = pose.x;
        if (pose.z < minZ) minZ = pose.z;
        if (pose.z > maxZ) maxZ = pose.z;
      }
      for (let i = 0; i < 4; i++) {
        const dx = pts[(i + 1) * 2]! - pts[i * 2]!;
        const dz = pts[(i + 1) * 2 + 1]! - pts[i * 2 + 1]!;
        const segLen = Math.hypot(dx, dz);
        if (segLen > 1e-5) {
          tans[i * 2] = dx / segLen;
          tans[i * 2 + 1] = dz / segLen;
        } else {
          tans[i * 2] = p0.tx;
          tans[i * 2 + 1] = p0.tz;
        }
      }
      const connectorId = connectors.length;
      connectors.push({
        pieces,
        length: totalLen,
        minVCap,
        endX: pose.x,
        endZ: pose.z,
        endAngle: pose.angle,
        pts,
        tans,
        minX,
        maxX,
        minZ,
        maxZ,
      });

      const edgeA = graph.edges[laneA.edgeId]!;
      const edgeB = graph.edges[laneB.edgeId]!;
      const dotHeading = p0.tx * p1.tx + p0.tz * p1.tz;
      const sameRoad = edgeA.roadId === edgeB.roadId;
      const score = 3 * dotHeading + classWeight(edgeB.roadClass) + (sameRoad ? 0.5 : 0);

      transitions[laneA.dId]!.push({
        fromDId: laneA.dId,
        toDId: laneB.dId,
        connectorId,
        fromS: fromEndS,
        entryS: toStartS,
        score,
        sameRoad,
        dotHeading,
        rankDelta: 0,
      });
      incomingTo[laneB.dId]!.push(laneA.dId);
    };

    for (let dId = 0; dId < dCount; dId++) {
      if (!suitableDir[dId]) continue;
      const laneA = lanes[dId]!;
      const node = laneA.toNode;
      const degNode = physicalDeg[node]!;
      const fromS = Math.max(0.05, laneA.length - laneA.trimEnd);

      for (const laneB of rawOutgoing[node]!) {
        if (laneB.edgeId === laneA.edgeId) continue;
        const entryS = Math.min(laneB.length - 0.05, laneB.trimStart);
        pushLink(laneA, laneB, fromS, entryS, false);
      }

      if (walker && degNode === 1 && !laneA.isPerimeterExit) {
        const oppDId = laneA.edgeId * 2 + (laneA.dir > 0 ? 1 : 0);
        if (suitableDir[oppDId]) {
          const laneB = lanes[oppDId]!;
          const turnFromS = Math.max(0.05, laneA.length - laneA.trimEnd);
          const turnEntryS = Math.min(laneB.length - 0.05, laneB.trimStart);
          if (turnFromS > 0.2 && laneB.length - turnEntryS > 0.2) {
            pushLink(laneA, laneB, turnFromS, turnEntryS, true);
          }
        }
      }
    }

    const exitRank = new Int32Array(dCount).fill(-1);
    const queue: number[] = [];
    let hasAnyExit = false;
    for (let dId = 0; dId < dCount; dId++) {
      if (suitableDir[dId] && lanes[dId]!.isPerimeterExit) {
        exitRank[dId] = 0;
        queue.push(dId);
        hasAnyExit = true;
      }
    }

    if (hasAnyExit) {
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++]!;
        const r = exitRank[cur]!;
        for (const prev of incomingTo[cur]!) {
          if (exitRank[prev] === -1) {
            exitRank[prev] = r + 1;
            queue.push(prev);
          }
        }
      }
    }

    const continuable = new Uint8Array(dCount);
    const entryDIds: number[] = [];
    const spawnableDIds: number[] = [];

    for (let dId = 0; dId < dCount; dId++) {
      if (!suitableDir[dId]) continue;
      const lane = lanes[dId]!;
      const interiorDeadStub =
        !walker && !lane.isPerimeterEntry && physicalDeg[lane.fromNode]! === 1;
      const canContinue = hasAnyExit ? exitRank[dId]! >= 0 : transitions[dId]!.length > 0;
      if (canContinue && !interiorDeadStub) {
        continuable[dId] = 1;
        spawnableDIds.push(dId);
        if (lane.isPerimeterEntry) entryDIds.push(dId);
      }
    }

    let pruned = true;
    while (pruned) {
      pruned = false;
      for (let dId = 0; dId < dCount; dId++) {
        if (!continuable[dId]) continue;
        const list = transitions[dId]!;
        for (let i = list.length - 1; i >= 0; i--) {
          if (!continuable[list[i]!.toDId]) list.splice(i, 1);
        }
        if (!lanes[dId]!.isPerimeterExit && list.length === 0) {
          continuable[dId] = 0;
          pruned = true;
        }
      }
    }
    entryDIds.length = 0;
    spawnableDIds.length = 0;

    for (let dId = 0; dId < dCount; dId++) {
      if (!continuable[dId]) continue;
      spawnableDIds.push(dId);
      if (lanes[dId]!.isPerimeterEntry) entryDIds.push(dId);
      const list = transitions[dId]!;
      if (list.length === 0) continue;
      const rankFrom = exitRank[dId]!;
      for (let i = 0; i < list.length; i++) {
        const link = list[i]!;
        const rankTo = exitRank[link.toDId]!;
        const mutable = link as { rankDelta: number };
        mutable.rankDelta = hasAnyExit ? rankTo - rankFrom : -1;
      }
      list.sort((a, b) => {
        const aDescent = a.rankDelta < 0 ? 1 : 0;
        const bDescent = b.rankDelta < 0 ? 1 : 0;
        if (coreRadius === null && aDescent !== bDescent) return bDescent - aDescent;
        if (Math.abs(b.score - a.score) > 1e-4) return b.score - a.score;
        return a.toDId - b.toDId;
      });
    }

    return {
      kind,
      lanes,
      suitableDir,
      exitRank,
      continuable,
      entryDIds,
      spawnableDIds,
      transitions,
    };
  };

  return {
    dCount,
    physicalDeg,
    maxR,
    centerX,
    centerZ,
    edgeConflictHalf,
    connectors,
    forKind(kind: LifeKind): KindRouting {
      let cached = cache.get(kind);
      if (!cached) {
        cached = buildForKind(kind);
        cache.set(kind, cached);
      }
      return cached;
    },
  };
}
