import {
  CAR_AND_BUS_ROADS,
  EAST_ARM,
  isHomeFootway,
  JUNCTION_LANES,
  MOTORBIKE_RESTRICTED_LINKS,
  NORTH_CROSSING,
  NORTHEAST_APPROACH,
  NORTHWEST_APPROACH,
  SOUTHEAST_APPROACH,
  SOUTHERN_FOOTWAYS,
  SOUTHWEST_APPROACH,
} from "@/world/enrichment/boulevard";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { LIFE_DIMENSIONS, type LifeKind } from "./dimensions";
import type { LifeEdge, LifeGraph, LifeNode } from "./graph";
import {
  getCachedRaisedSidewalkElevationIndex,
  getCachedRaisedSidewalks,
  getCachedRoadSurfaceIndex,
  getCachedStructureSidewalks,
  hasCrossingDeckInBounds,
  hasGroundLayerGrades,
  isElevatedFootprintStepSupported,
  ROAD_AGENT_LIFT_METRES,
  isInterpolatedFootprintSupported,
  isRaisedRoadDeck,
  isWalkerLaneStepClear,
  matchesRoadDeck,
  MAX_SUPPORT_SURFACE_STEP_METRES,
  SIDEWALK_PEDESTRIAN_HEADROOM_METRES,
  SpatialGrid,
  resolveRoadStructure,
  resolveSidewalkWidths,
  roadDisplayElevation,
  roadSurfaceRenderElevation,
  sampleRoadSurfaceElevation,
  sampleWalkerSupportElevation,
  segmentIntervalsInPolygon,
  groundSurfaceElevation,
  type RaisedSidewalkElevationIndex,
  type RaisedSidewalkRun,
  type RoadSurfaceIndex,
  type StructureSidewalkPiece,
  type WalkerSupportElevationOut,
} from "@/engine/world/streetStyling";
import type { RoadSegment, WorldData } from "@/world/schema";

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
  readonly angle?: number;
}

export interface LanePoseOut {
  x: number;
  z: number;
  tx: number;
  tz: number;
  angle: number;
  vCap: number;
}

export interface PieceChainSampleMetaOut {
  pieceIndex: number;
  vCapUpcoming: number;
  distToNextCurve: number;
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

// Only the immutable street layout is shared. Turns, signal phases and actor state belong to the scene.
type LaneLayout = Pick<
  DirectedLane,
  | "offset"
  | "trimStart"
  | "trimEnd"
  | "stopLineS"
  | "exitS"
  | "isPerimeterExit"
  | "portalEntryS"
  | "isPerimeterEntry"
>;
interface KindLayout {
  lanes: LaneLayout[];
  suitable: number[];
  directTurns: number[];
}

export type LaneLayouts = Partial<Record<LifeKind, KindLayout>>;

export function laneReverseYieldMinS(
  lane: Pick<DirectedLane, "length" | "trimStart" | "fromNode">,
  physicalDeg: ArrayLike<number>,
  halfLength: number,
): number {
  if ((physicalDeg[lane.fromNode] ?? 0) <= 1) {
    return Math.max(0.2, lane.trimStart, halfLength + 0.35);
  }
  return lane.length < 16 ? 0.2 : Math.max(0.2, lane.trimStart);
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
  readonly connectsPavement?: boolean;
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
    readonly fromEdgeId: number;
    readonly toEdgeId: number;
    readonly endX: number;
    readonly endZ: number;
    readonly endAngle: number;
    readonly pts: Float32Array;
    readonly tans: Float32Array;
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
    readonly y0: number;
    readonly y1: number;
    readonly minY: number;
    readonly maxY: number;
  }[];
  forKind(kind: LifeKind): KindRouting;
}

export type SafePoseFn = (
  x: number,
  z: number,
  angle: number,
  kind: LifeKind,
  deckY?: number,
  footY?: number,
) => boolean;

export type ConnectorFilterFn = (info: {
  kind: LifeKind;
  fromEdgeId: number;
  toEdgeId: number;
  toNode: number;
  toNodeDeg: number;
  pieces: readonly CurvePiece[];
  length: number;
  minVCap: number;
  toLaneFromNode: number;
  toLaneToNode: number;
  toLanePieces: readonly CurvePiece[];
  entryS: number;
}) => boolean;

export type ConnectorEntrySResolverFn = (info: {
  kind: LifeKind;
  fromDId: number;
  toDId: number;
  fromNode: number;
  toNode: number;
  toLaneLength: number;
  toStopLineS: number;
  defaultEntryS: number;
}) => number;

export interface SignalIntersectionConfig {
  readonly centerX: number;
  readonly centerZ: number;
  readonly innerRadius: number;
  readonly elevationLayer?: number;
  readonly structure?: RoadSegment["structure"];
}

export const HOME_SIGNAL_INTERSECTION: SignalIntersectionConfig = {
  centerX: -17,
  centerZ: 19,
  innerRadius: 16,
  elevationLayer: 0,
  structure: "surface",
};

export function isNodeInSignalIntersection(
  node: LifeNode,
  signalIntersection: SignalIntersectionConfig,
): boolean {
  const targetLayer = signalIntersection.elevationLayer ?? 0;
  const targetStructure = signalIntersection.structure ?? "surface";
  return (
    (node.elevationLayer ?? 0) === targetLayer &&
    (node.structure ?? "surface") === targetStructure &&
    Math.hypot(node.x - signalIntersection.centerX, node.z - signalIntersection.centerZ) <=
      signalIntersection.innerRadius
  );
}

export function terminalApproachAxis(graph: LifeGraph, edge: LifeEdge, dir: 1 | -1): 1 | 2 {
  const nVerts = Math.floor(edge.points.length / 2);
  if (dir > 0) {
    for (let i = nVerts - 1; i >= 1; i--) {
      const dx = edge.points[i * 2]! - edge.points[(i - 1) * 2]!;
      const dz = edge.points[i * 2 + 1]! - edge.points[(i - 1) * 2 + 1]!;
      if (Math.hypot(dx, dz) > 1e-4) {
        return Math.abs(dz) >= Math.abs(dx) ? 1 : 2;
      }
    }
  } else {
    for (let i = 0; i <= nVerts - 2; i++) {
      const dx = edge.points[i * 2]! - edge.points[(i + 1) * 2]!;
      const dz = edge.points[i * 2 + 1]! - edge.points[(i + 1) * 2 + 1]!;
      if (Math.hypot(dx, dz) > 1e-4) {
        return Math.abs(dz) >= Math.abs(dx) ? 1 : 2;
      }
    }
  }
  const fromNode = graph.nodes[edge.from]!;
  const toNode = graph.nodes[edge.to]!;
  return Math.abs(toNode.z - fromNode.z) >= Math.abs(toNode.x - fromNode.x) ? 1 : 2;
}

export function computeSignalApproachState(
  graph: LifeGraph,
  signalIntersection?: SignalIntersectionConfig,
): {
  graphPhysicalDeg: Int32Array;
  signalNode: Uint8Array;
  signalAxis: Uint8Array;
} {
  const graphPhysicalDeg = new Int32Array(graph.nodes.length);
  for (const e of graph.edges) {
    if (e.from !== e.to) {
      graphPhysicalDeg[e.from]!++;
      graphPhysicalDeg[e.to]!++;
    }
  }
  const signalNode = new Uint8Array(graph.nodes.length);
  const signalAxis = new Uint8Array(graph.edges.length * 2); // 0 = none, 1 = ns, 2 = ew
  if (!signalIntersection) {
    return { graphPhysicalDeg, signalNode, signalAxis };
  }
  for (const node of graph.nodes) {
    if (graphPhysicalDeg[node.id]! >= 3 && isNodeInSignalIntersection(node, signalIntersection)) {
      signalNode[node.id] = 1;
    }
  }
  for (const edge of graph.edges) {
    if (edge.direction !== "reverse" && signalNode[edge.to]) {
      signalAxis[edge.id * 2] = terminalApproachAxis(graph, edge, 1);
    }
    if (edge.direction !== "forward" && signalNode[edge.from]) {
      signalAxis[edge.id * 2 + 1] = terminalApproachAxis(graph, edge, -1);
    }
  }
  return { graphPhysicalDeg, signalNode, signalAxis };
}

export function createSignalConnectorEntrySResolver(
  graph: LifeGraph,
  signalIntersection?: SignalIntersectionConfig,
  precomputed?: { signalNode: Uint8Array; signalAxis: Uint8Array },
): ConnectorEntrySResolverFn | undefined {
  if (!signalIntersection) return undefined;
  const { signalNode, signalAxis } =
    precomputed ?? computeSignalApproachState(graph, signalIntersection);
  return ({ kind, fromDId, toDId, fromNode, toNode, toStopLineS, defaultEntryS }) => {
    if (isWalkerKind(kind) || !signalNode[fromNode] || !signalNode[toNode]) {
      return defaultEntryS;
    }
    const fromAx = signalAxis[fromDId]!;
    const nextAx = signalAxis[toDId]!;
    if (fromAx === 0 || nextAx === 0) return defaultEntryS;
    return Math.min(
      defaultEntryS,
      Math.max(0.1, toStopLineS - LIFE_DIMENSIONS[kind].halfLength - 0.25),
    );
  };
}

const ARC_STEPS = 16;
const OMEGA_MAX_RAD = (120 * Math.PI) / 180;

export const isWalkerKind = (kind: LifeKind) =>
  kind === "pedestrian" ||
  kind === "vendor" ||
  kind === "dog" ||
  kind === "cat" ||
  kind === "chicken";

export function resolveWalkerSurfaceElevation(
  x: number,
  z: number,
  expectedRoadY: number,
  expectedLayer: number,
  unequalConn: boolean,
  sidewalkIndex: RaisedSidewalkElevationIndex | null,
  roadSurfaceIndex: RoadSurfaceIndex | null,
  groundSurfaceY = groundSurfaceElevation(roadSurfaceIndex),
  includeEstimatedSidewalks = true,
  out?: WalkerSupportElevationOut,
): WalkerSupportElevationOut {
  const target = out ?? { deckY: 0, agentY: 0 };
  if (
    sampleWalkerSupportElevation(
      sidewalkIndex,
      roadSurfaceIndex,
      x,
      z,
      expectedRoadY,
      expectedLayer,
      includeEstimatedSidewalks,
      target,
    )
  ) {
    return target;
  }
  if ((unequalConn || !roadSurfaceIndex) && isRaisedRoadDeck(expectedLayer, expectedRoadY)) {
    target.deckY = expectedRoadY;
    target.agentY = expectedRoadY + ROAD_AGENT_LIFT_METRES;
    return target;
  }
  target.deckY = groundSurfaceY;
  target.agentY = groundSurfaceY + ROAD_AGENT_LIFT_METRES;
  return target;
}

// Follows the resolved surface height across consecutive chain cuts. Each cut is validated
// against its own expected deck, so without this an agent could be handed between overlapping
// surfaces of different heights exactly where the expected deck changes.
export function createSupportSeamTracker(
  sampleSurfaceY: (x: number, z: number, expectedRoadY: number, expectedLayer: number) => number,
): (
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
  expectedRoadY: number,
  expectedLayer: number,
  raised: boolean,
  endRoadY?: number,
  endLayer?: number,
  endRaised?: boolean,
) => boolean {
  let hasPrev = false;
  let prevY = 0;
  let prevRaised = false;
  return (
    startX,
    startZ,
    endX,
    endZ,
    expectedRoadY,
    expectedLayer,
    raised,
    endRoadY = expectedRoadY,
    endLayer = expectedLayer,
    endRaised = raised,
  ) => {
    if (hasPrev && (raised || prevRaised)) {
      const startY = sampleSurfaceY(startX, startZ, expectedRoadY, expectedLayer);
      if (Math.abs(startY - prevY) > MAX_SUPPORT_SURFACE_STEP_METRES) return false;
    }
    prevY = sampleSurfaceY(endX, endZ, endRoadY, endLayer);
    prevRaised = endRaised;
    hasPrev = true;
    return true;
  };
}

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
    angle: Math.atan2(tz, tx),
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
    out.angle = piece.angle ?? Math.atan2(out.tz, out.tx);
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

const sampleCurvePiecePosition = (piece: CurvePiece, localS: number, out: LanePoseOut): void => {
  const s = localS <= 0 ? 0 : localS >= piece.len ? piece.len : localS;
  if (piece.kind === 0) {
    const u = s / piece.len;
    out.x = piece.p0x + (piece.p1x - piece.p0x) * u;
    out.z = piece.p0z + (piece.p1z - piece.p0z) * u;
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
};

export const samplePieceChain = (
  pieces: readonly CurvePiece[],
  sMeters: number,
  out: LanePoseOut,
  metaOut?: PieceChainSampleMetaOut,
): PieceChainSampleMetaOut => {
  const meta =
    metaOut ??
    ({
      pieceIndex: 0,
      vCapUpcoming: Infinity,
      distToNextCurve: Infinity,
    } as PieceChainSampleMetaOut);
  if (pieces.length === 0) {
    out.x = 0;
    out.z = 0;
    out.tx = 1;
    out.tz = 0;
    out.angle = 0;
    out.vCap = 0;
    meta.pieceIndex = 0;
    meta.vCapUpcoming = Infinity;
    meta.distToNextCurve = Infinity;
    return meta;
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
  meta.pieceIndex = idx;
  meta.vCapUpcoming = vCapUpcoming;
  meta.distToNextCurve = distToNextCurve;
  return meta;
};

function cornerDistances(
  dx: number,
  dz: number,
  t0x: number,
  t0z: number,
  t1x: number,
  t1z: number,
) {
  const cross = t0x * t1z - t0z * t1x;
  if (Math.abs(cross) <= 1e-3) return { lead: 0, remaining: 0 };
  return {
    lead: (dx * t1z - dz * t1x) / cross,
    remaining: (t0x * dz - t0z * dx) / cross,
  };
}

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
  walkingTurn = false,
  followCorner = false,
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

  const { lead: cornerA, remaining: cornerB } =
    dotT > -0.85 ? cornerDistances(dx, dz, t0x, t0z, t1x, t1z) : { lead: 0, remaining: 0 };
  const clampCorner = cornerA > 0 && cornerB > 0;
  const maxHandle = Math.max(4.5, chord * 2.2);
  if (
    walkingTurn &&
    cornerA > 0.08 &&
    cornerB < -0.08 &&
    Math.max(cornerA, -cornerB) <= maxHandle
  ) {
    // When the tangent intersection overshoots a short arm, round the last part of the turn back onto the outgoing tangent.
    const cornerX = p0x + cornerA * t0x;
    const cornerZ = p0z + cornerA * t0z;
    const overshoot = -cornerB;
    const fraction = Math.min(0.45, 0.35 / overshoot);
    const split = 1 - fraction;
    const ax = p0x + split * (cornerX - p0x);
    const az = p0z + split * (cornerZ - p0z);
    // A collinear last control point would double back along the landing tangent.
    const inset = Math.min(overshoot * fraction, cornerA * fraction * 0.5);
    const bx = cornerX + split * (p1x - cornerX) - inset * t0x;
    const bz = cornerZ + split * (p1z - cornerZ) - inset * t0z;
    const mx = ax + split * (bx - ax);
    const mz = az + split * (bz - az);
    const tail = Math.min(0.18, overshoot * fraction);
    const ex = p1x - tail * t1x;
    const ez = p1z - tail * t1z;
    const joinX = (bx + ex) / 2;
    const joinZ = (bz + ez) / 2;
    const approach = buildQuadPiece(p0x, p0z, ax, az, mx, mz, 0, aLat, baseSpeed);
    const turn =
      approach && buildQuadPiece(mx, mz, bx, bz, joinX, joinZ, approach.sEnd, aLat, baseSpeed);
    const landing =
      turn && buildQuadPiece(joinX, joinZ, ex, ez, p1x, p1z, turn.sEnd, aLat, baseSpeed);
    if (approach && turn && landing) return [approach, turn, landing];
  }
  const scales = followCorner ? [0.8] : [0.35, 0.25, 0.45, 0.15];
  for (const sc of scales) {
    const h = Math.max(0.2, Math.min(4.0, chord * sc));
    const h0 = clampCorner ? Math.min(h, Math.max(0.35, cornerA)) : h;
    const h1 = clampCorner ? Math.min(h, Math.max(0.35, cornerB)) : h;
    const c0x = p0x + h0 * t0x;
    const c0z = p0z + h0 * t0z;
    const c1x = p1x - h1 * t1x;
    const c1z = p1z - h1 * t1z;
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

const sidewalkDeckWidthFor = (
  edge: LifeEdge,
  dir: 1 | -1,
  road?: RoadSegment,
  emittedWidth?: number | null,
  includeEstimatedSidewalks = true,
): number => {
  if (emittedWidth !== undefined && emittedWidth !== null) {
    return emittedWidth;
  }
  if (road) {
    const res = resolveSidewalkWidths(road);
    if (!includeEstimatedSidewalks && res.origin === "estimated_procedural") {
      return 0;
    }
    return dir > 0 ? res.leftMax : res.rightMax;
  }
  if (!edge.inferredSidewalk) return Math.max(0, edge.sidewalkWidth);
  return 0;
};

const walkerKerbOffset = (
  edge: LifeEdge,
  dir: 1 | -1,
  road?: RoadSegment,
  emittedWidth?: number | null,
  halfWidth = LIFE_DIMENSIONS.pedestrian.halfWidth,
  includeEstimatedSidewalks = true,
): number => {
  const deckW = sidewalkDeckWidthFor(edge, dir, road, emittedWidth, includeEstimatedSidewalks);
  if (deckW > 0) {
    if (deckW + 1e-6 < halfWidth * 2) return deckW * 0.5;
    return Math.max(halfWidth, Math.min(Math.max(1.25, deckW * 0.65), deckW - halfWidth));
  }
  const fallbackSidewalkWidth =
    road &&
    !includeEstimatedSidewalks &&
    resolveSidewalkWidths(road).origin === "estimated_procedural"
      ? 0
      : edge.sidewalkWidth;
  return Math.max(1.25, fallbackSidewalkWidth * 0.65);
};

export function buildRoutingNetwork(
  graph: LifeGraph,
  safePose: SafePoseFn,
  coreRadius: number | null,
  world?: WorldData,
  allowConnector?: ConnectorFilterFn,
  resolveConnectorEntryS?: ConnectorEntrySResolverFn,
  includeEstimatedSidewalks = true,
  layouts?: LaneLayouts,
): RoutingNetwork {
  const roadById = new Map((world?.roads ?? []).map((road) => [road.localId, road]));
  const runsByRoadSide = new Map<string, RaisedSidewalkRun[]>();
  const structurePiecesByRoadSide = new Map<string, StructureSidewalkPiece[]>();
  const structureSpansCache = new Map<
    string,
    { common: Array<[number, number]>; fallback: Array<[number, number]>; maxOuter: number }
  >();
  const emittedDeckWidthCache = new Float64Array(graph.edges.length * 2).fill(Number.NaN);
  let walkerIndexesReady = false;
  let sidewalkIndex: ReturnType<typeof getCachedRaisedSidewalkElevationIndex> | null = null;
  let roadSurfaceIndex: ReturnType<typeof getCachedRoadSurfaceIndex> | null = null;
  let cachedGroundSurfaceY = groundSurfaceElevation(null);
  let edgeSpatialGrid: SpatialGrid<LifeEdge> | null = null;
  const walkerSurfaceOut: WalkerSupportElevationOut = { deckY: 0, agentY: 0 };
  interface CachedWalkerLaneCandidate {
    pieces: CurvePiece[];
    totalLen: number;
    rF: number;
    rT: number;
    overlapsOtherRoad: boolean | null;
    ringEntry: number | null | undefined;
    ringExit: number | null | undefined;
    // Flat stride-5 cache of [x, z, angle, deckY, agentY] for pieceChainSafe samples along this lane.
    safeSamples: number[];
  }
  interface CachedWalkerConnector {
    pieces: CurvePiece[] | null;
    safeSamples: number[];
  }
  const walkerLaneCandidateCache = new Map<string, CachedWalkerLaneCandidate>();
  const walkerConnectorCache = new Map<string, CachedWalkerConnector>();
  const multipleRoadDecks =
    world?.roads.some((road, _, roads) => {
      const first = roads[0]!;
      return (
        road.elevationLayer !== first.elevationLayer ||
        roadDisplayElevation(road) !== roadDisplayElevation(first)
      );
    }) ?? false;
  let edgeConflictHalf: Float32Array | null = null;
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

  const clipLinearInterval = (
    v0: number,
    v1: number,
    a: number,
    b: number,
    lo: number,
    hi: number,
  ): [number, number] | null => {
    const d = b - a;
    if (Math.abs(d) <= 1e-9) return a >= lo && a <= hi ? [v0, v1] : null;
    const u1 = (lo - a) / d;
    const u2 = (hi - a) / d;
    const vLo = Math.max(v0, Math.min(u1, u2));
    const vHi = Math.min(v1, Math.max(u1, u2));
    return vLo <= vHi ? [vLo, vHi] : null;
  };

  const intersectLateralIntervals = (
    a: ReadonlyArray<readonly [number, number]>,
    b: ReadonlyArray<readonly [number, number]>,
  ): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    for (const [aLo, aHi] of a) {
      for (const [bLo, bHi] of b) {
        const lo = Math.max(aLo, bLo);
        const hi = Math.min(aHi, bHi);
        if (hi - lo > 1e-4) out.push([lo, hi]);
      }
    }
    return out;
  };

  const emittedStructureSidewalkSpans = (
    edge: LifeEdge,
    dir: 1 | -1,
  ): {
    common: Array<[number, number]>;
    fallback: Array<[number, number]>;
    maxOuter: number;
  } => {
    const cacheKey = `${edge.id}:${dir}`;
    const cached = structureSpansCache.get(cacheKey);
    if (cached) return cached;
    const empty = {
      common: [] as Array<[number, number]>,
      fallback: [] as Array<[number, number]>,
      maxOuter: 0,
    };
    const road = roadById.get(edge.roadId);
    const pieces = structurePiecesByRoadSide.get(`${edge.roadId}:${dir}`);
    if (!road || !pieces || pieces.length === 0) {
      structureSpansCache.set(cacheKey, empty);
      return empty;
    }
    const res = resolveSidewalkWidths(road);
    if (!includeEstimatedSidewalks && res.origin === "estimated_procedural") {
      structureSpansCache.set(cacheKey, empty);
      return empty;
    }
    const maxSpan = dir > 0 ? res.leftMax : res.rightMax;
    if (maxSpan <= 1e-6) {
      structureSpansCache.set(cacheKey, empty);
      return empty;
    }
    const half = (road.carriagewayWidth ?? edge.width) * 0.5;
    const nPts = edge.points.length / 2;
    let common: Array<[number, number]> | null = null;
    const fallbackCoverage = new Map<string, { lo: number; hi: number; len: number }>();
    let maxOuter = 0;

    for (let k = 0; k < nPts - 1; k += 1) {
      const px = edge.points[k * 2]!;
      const pz = edge.points[k * 2 + 1]!;
      const qx = edge.points[(k + 1) * 2]!;
      const qz = edge.points[(k + 1) * 2 + 1]!;
      const edx = qx - px;
      const edz = qz - pz;
      const eLen = Math.hypot(edx, edz);
      if (eLen <= 1e-6) continue;
      const ux = edx / eLen;
      const uz = edz / eLen;
      const nx = -uz * dir;
      const nz = ux * dir;
      const segMinX = Math.min(px, qx) - half - maxSpan - 0.5;
      const segMaxX = Math.max(px, qx) + half + maxSpan + 0.5;
      const segMinZ = Math.min(pz, qz) - half - maxSpan - 0.5;
      const segMaxZ = Math.max(pz, qz) + half + maxSpan + 0.5;
      const candPieces = pieces.filter(
        (piece) =>
          !(
            piece.bounds.maxX < segMinX ||
            piece.bounds.minX > segMaxX ||
            piece.bounds.maxZ < segMinZ ||
            piece.bounds.minZ > segMaxZ
          ),
      );
      if (candPieces.length === 0) continue;

      const rawTs: number[] = [0, eLen];
      const stepCount = Math.max(1, Math.ceil(eLen / Math.min(2.0, eLen / 4)));
      for (let s = 1; s < stepCount; s += 1) {
        rawTs.push((eLen * s) / stepCount);
      }
      for (const piece of candPieces) {
        const ring = piece.polygon.coordinates[0] ?? [];
        for (const [vx, vz] of ring) {
          const tProj = (vx - px) * ux + (vz - pz) * uz;
          if (tProj > 1e-5 && tProj < eLen - 1e-5) rawTs.push(tProj);
        }
      }
      rawTs.sort((a, b) => a - b);
      const ts: number[] = [];
      for (const t of rawTs) {
        if (ts.length === 0 || t - ts[ts.length - 1]! > 1e-4) ts.push(t);
      }

      for (let i = 0; i < ts.length - 1; i += 1) {
        const t0 = ts[i]!;
        const t1 = ts[i + 1]!;
        if (t1 - t0 <= 1e-4) continue;
        const tMid = (t0 + t1) * 0.5;
        const cx = px + ux * tMid;
        const cz = pz + uz * tMid;
        const probeA: [number, number] = [cx + nx * half, cz + nz * half];
        const probeB: [number, number] = [cx + nx * (half + maxSpan), cz + nz * (half + maxSpan)];
        const rawIntervals: Array<[number, number]> = [];
        for (const piece of candPieces) {
          for (const [u0, u1] of segmentIntervalsInPolygon(probeA, probeB, piece.polygon)) {
            if (u1 - u0 > 1e-6) rawIntervals.push([u0 * maxSpan, u1 * maxSpan]);
          }
        }
        if (rawIntervals.length === 0) continue;
        rawIntervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        const merged: Array<[number, number]> = [];
        for (const [lo, hi] of rawIntervals) {
          const prev = merged[merged.length - 1];
          if (prev && lo <= prev[1] + 1e-4) {
            if (hi > prev[1]) prev[1] = hi;
          } else {
            merged.push([lo, hi]);
          }
        }
        common = common === null ? merged : intersectLateralIntervals(common, merged);
        for (const [lo, hi] of merged) {
          if (hi > maxOuter) maxOuter = hi;
          const spanKey = `${lo.toFixed(3)}:${hi.toFixed(3)}`;
          const entry = fallbackCoverage.get(spanKey);
          if (entry) entry.len += t1 - t0;
          else fallbackCoverage.set(spanKey, { lo, hi, len: t1 - t0 });
        }
      }
    }

    const fallback = [...fallbackCoverage.values()]
      .sort((a, b) => b.len - a.len || b.hi - b.lo - (a.hi - a.lo))
      .map(({ lo, hi }): [number, number] => [lo, hi]);
    const result = { common: common ?? [], fallback, maxOuter };
    structureSpansCache.set(cacheKey, result);
    return result;
  };

  const structureKerbCandidates = (
    spans: {
      common: ReadonlyArray<readonly [number, number]>;
      fallback: ReadonlyArray<readonly [number, number]>;
    },
    halfWidth: number,
  ): number[] => {
    const ordered: number[] = [];
    const pushUnique = (val: number) => {
      if (!Number.isFinite(val)) return;
      if (!ordered.some((existing) => Math.abs(existing - val) < 1e-4)) ordered.push(val);
    };
    for (const [lo, hi] of [...spans.common, ...spans.fallback]) {
      if (hi - lo + 1e-6 < halfWidth * 2) continue;
      const minOff = lo + halfWidth;
      const maxOff = Math.max(minOff, hi - halfWidth);
      const mid = (lo + hi) * 0.5;
      const pref = Math.max(minOff, Math.min(maxOff, Math.max(1.25, hi * 0.65)));
      if (lo > 1e-4) {
        pushUnique(mid);
        pushUnique(pref);
        pushUnique(maxOff);
        pushUnique(minOff);
      } else {
        pushUnique(pref);
        pushUnique(mid);
        pushUnique(maxOff);
        pushUnique(minOff);
      }
    }
    return ordered;
  };

  const emittedSidewalkDeckWidth = (edge: LifeEdge, dir: 1 | -1): number | null => {
    if (!world) return null;
    const dId = edge.id * 2 + (dir < 0 ? 1 : 0);
    const cached = emittedDeckWidthCache[dId]!;
    if (!Number.isNaN(cached)) return cached;
    const road = roadById.get(edge.roadId);
    if (road && resolveRoadStructure(road) !== "surface") {
      const spans = emittedStructureSidewalkSpans(edge, dir);
      const active = spans.common.length > 0 ? spans.common : spans.fallback;
      let maxWidth = 0;
      for (const [lo, hi] of active) {
        const w = hi - lo;
        if (w > maxWidth) maxWidth = w;
      }
      emittedDeckWidthCache[dId] = maxWidth;
      return maxWidth;
    }
    const runs = runsByRoadSide.get(`${edge.roadId}:${dir}`);
    if (!runs || runs.length === 0) {
      emittedDeckWidthCache[dId] = 0;
      return 0;
    }
    const eb = edgeBounds[edge.id]!;
    const nPts = edge.points.length / 2;
    let minWidth = Infinity;
    const half = (road?.carriagewayWidth ?? edge.width) * 0.5;
    const minLat = half - 0.6;
    const maxLat = half + 0.6;
    const minOverlap = Math.min(0.02, edge.length * 0.25);

    for (const run of runs) {
      const pad = run.width + 0.5;
      if (
        run.bounds.maxX < eb.minX - pad ||
        run.bounds.minX > eb.maxX + pad ||
        run.bounds.maxZ < eb.minZ - pad ||
        run.bounds.minZ > eb.maxZ + pad
      ) {
        continue;
      }
      let coveredLength = 0;
      for (let k = 0; k < nPts - 1 && coveredLength <= minOverlap; k++) {
        const px = edge.points[k * 2]!;
        const pz = edge.points[k * 2 + 1]!;
        const qx = edge.points[(k + 1) * 2]!;
        const qz = edge.points[(k + 1) * 2 + 1]!;
        const edx = qx - px;
        const edz = qz - pz;
        const eLen = Math.hypot(edx, edz);
        if (eLen <= 1e-6) continue;
        const ux = edx / eLen;
        const uz = edz / eLen;
        const nx = -uz * dir;
        const nz = ux * dir;
        const segMinX = (px < qx ? px : qx) - maxLat;
        const segMaxX = (px > qx ? px : qx) + maxLat;
        const segMinZ = (pz < qz ? pz : qz) - maxLat;
        const segMaxZ = (pz > qz ? pz : qz) + maxLat;
        for (let i = 0; i < run.points.length - 1; i++) {
          const a = run.points[i]!.inner;
          const b = run.points[i + 1]!.inner;
          if (
            (a[0] > b[0] ? a[0] : b[0]) < segMinX ||
            (a[0] < b[0] ? a[0] : b[0]) > segMaxX ||
            (a[1] > b[1] ? a[1] : b[1]) < segMinZ ||
            (a[1] < b[1] ? a[1] : b[1]) > segMaxZ
          ) {
            continue;
          }
          const rdx = b[0] - a[0];
          const rdz = b[1] - a[1];
          const rLen = Math.hypot(rdx, rdz);
          if (rLen <= 1e-6 || (rdx * ux + rdz * uz) / rLen < 0.7) continue;
          const tA = (a[0] - px) * ux + (a[1] - pz) * uz;
          const tB = (b[0] - px) * ux + (b[1] - pz) * uz;
          const latA = (a[0] - px) * nx + (a[1] - pz) * nz;
          const latB = (b[0] - px) * nx + (b[1] - pz) * nz;
          let vLo = 0;
          let vHi = 1;
          const dLat = latB - latA;
          if (Math.abs(dLat) <= 1e-9) {
            if (latA < minLat || latA > maxLat) continue;
          } else {
            const u1 = (minLat - latA) / dLat;
            const u2 = (maxLat - latA) / dLat;
            vLo = Math.max(0, u1 < u2 ? u1 : u2);
            vHi = Math.min(1, u1 > u2 ? u1 : u2);
            if (vLo > vHi) continue;
          }
          const dT = tB - tA;
          if (Math.abs(dT) <= 1e-9) {
            if (tA < 0 || tA > eLen) continue;
          } else {
            const u1 = -tA / dT;
            const u2 = (eLen - tA) / dT;
            const nLo = u1 < u2 ? u1 : u2;
            const nHi = u1 > u2 ? u1 : u2;
            if (nLo > vLo) vLo = nLo;
            if (nHi < vHi) vHi = nHi;
            if (vLo > vHi) continue;
          }
          coveredLength += (vHi - vLo) * Math.abs(dT);
          if (coveredLength > minOverlap) break;
        }
      }
      if (coveredLength > minOverlap && run.width < minWidth) {
        minWidth = run.width;
      }
    }
    const widthOut = minWidth < Infinity ? minWidth : 0;
    emittedDeckWidthCache[dId] = widthOut;
    return widthOut;
  };

  const nNodes = graph.nodes.length;
  const dCount = graph.edges.length * 2;
  const physicalDeg = new Int32Array(nNodes);
  const incidentEdges: LifeEdge[][] = Array.from({ length: nNodes }, () => []);
  for (const e of graph.edges) {
    if (e.from !== e.to) {
      physicalDeg[e.from]!++;
      physicalDeg[e.to]!++;
      incidentEdges[e.from]!.push(e);
      incidentEdges[e.to]!.push(e);
    }
  }

  const outgoingUnitAtNode = (e: LifeEdge, nodeId: number): [number, number] | null => {
    const nPts = e.points.length / 2;
    if (e.from === nodeId) {
      for (let k = 0; k < nPts - 1; k++) {
        const dx = e.points[(k + 1) * 2]! - e.points[k * 2]!;
        const dz = e.points[(k + 1) * 2 + 1]! - e.points[k * 2 + 1]!;
        const len = Math.hypot(dx, dz);
        if (len > 1e-5) return [dx / len, dz / len];
      }
      return null;
    }
    if (e.to === nodeId) {
      for (let k = nPts - 1; k >= 1; k--) {
        const dx = e.points[(k - 1) * 2]! - e.points[k * 2]!;
        const dz = e.points[(k - 1) * 2 + 1]! - e.points[k * 2 + 1]!;
        const len = Math.hypot(dx, dz);
        if (len > 1e-5) return [dx / len, dz / len];
      }
    }
    return null;
  };

  const joinsGroundSidewalk = (edge: LifeEdge, node: number): boolean => {
    const direction = outgoingUnitAtNode(edge, node);
    if (!direction) return false;
    return incidentEdges[node]!.some((other) => {
      if (other.roadId === edge.roadId) return false;
      const road = roadById.get(other.roadId);
      if (!road || isRaisedRoadDeck(road.elevationLayer, roadSurfaceRenderElevation(road)))
        return false;
      const next = outgoingUnitAtNode(other, node);
      return next !== null && direction[0] * next[0] + direction[1] * next[1] < -0.9998;
    });
  };

  const raisedDeg2CornerClearance = (
    nodeId: number,
    edge: LifeEdge,
    atStart: boolean,
    candLen: number,
    offsetVal: number,
    halfLength: number,
    halfWidth: number,
  ): number => {
    if (physicalDeg[nodeId] !== 2) return 0;
    const other = incidentEdges[nodeId]!.find((cand) => cand.id !== edge.id);
    if (!other || other.width <= 0) return 0;
    const u1 = outgoingUnitAtNode(edge, nodeId);
    const u2 = outgoingUnitAtNode(other, nodeId);
    if (!u1 || !u2) return 0;
    const c = u1[0] * -u2[1] + u1[1] * u2[0];
    if (Math.abs(c) <= 1e-3) return 0;
    const d = u1[0] * u2[0] + u1[1] * u2[1];
    const latX = atStart ? -u1[1] * offsetVal : u1[1] * offsetVal;
    const latZ = atStart ? u1[0] * offsetVal : -u1[0] * offsetVal;
    const lN = latX * -u2[1] + latZ * u2[0];
    const lU = latX * u2[0] + latZ * u2[1];
    const hwEff = other.width * 0.5 + Math.abs(c) * halfLength + Math.abs(d) * halfWidth + 0.05;
    const tPad = Math.abs(d) * halfLength + Math.abs(c) * halfWidth + 0.05;
    const maxClear = candLen * 0.45;
    if (maxClear <= 1e-5) return 0;
    const wRange = clipLinearInterval(0, 1, lN, maxClear * c + lN, -hwEff, hwEff);
    if (!wRange) return 0;
    const tRange = clipLinearInterval(
      wRange[0],
      wRange[1],
      lU,
      maxClear * d + lU,
      -tPad,
      other.length,
    );
    if (!tRange) return 0;
    return tRange[1] * maxClear;
  };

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

  const vehicleConflictHalf = new Float32Array(nNodes);
  for (const e of graph.edges) {
    const vehicleHalf = e.width * 0.5 + walkerKerbOffset(e, 1, undefined, null) + 1.4;
    if (vehicleHalf > vehicleConflictHalf[e.from]!) vehicleConflictHalf[e.from] = vehicleHalf;
    if (vehicleHalf > vehicleConflictHalf[e.to]!) vehicleConflictHalf[e.to] = vehicleHalf;
  }

  const ensureRoadSurfaceIndex = (): RoadSurfaceIndex | null => {
    if (!roadSurfaceIndex && world) {
      roadSurfaceIndex = getCachedRoadSurfaceIndex(world);
      cachedGroundSurfaceY = groundSurfaceElevation(roadSurfaceIndex);
    }
    return roadSurfaceIndex;
  };

  const ensureWalkerIndexes = (): Float32Array => {
    if (walkerIndexesReady) return edgeConflictHalf!;
    walkerIndexesReady = true;
    edgeSpatialGrid = new SpatialGrid<LifeEdge>(24, true);
    for (let i = 0; i < graph.edges.length; i += 1) {
      const e = graph.edges[i]!;
      const eb = edgeBounds[e.id]!;
      edgeSpatialGrid.insert(eb.minX, eb.minZ, eb.maxX, eb.maxZ, e);
    }
    if (world) {
      sidewalkIndex = getCachedRaisedSidewalkElevationIndex(world);
      ensureRoadSurfaceIndex();
      for (const run of getCachedRaisedSidewalks(world).runs) {
        if (!includeEstimatedSidewalks && run.origin === "estimated_procedural") continue;
        const key = `${run.roadId}:${run.side}`;
        const bucket = runsByRoadSide.get(key);
        if (bucket) bucket.push(run);
        else runsByRoadSide.set(key, [run]);
      }
      for (const piece of getCachedStructureSidewalks(world)) {
        if (!includeEstimatedSidewalks && piece.origin === "estimated_procedural") continue;
        const key = `${piece.roadId}:${piece.side}`;
        const bucket = structurePiecesByRoadSide.get(key);
        if (bucket) bucket.push(piece);
        else structurePiecesByRoadSide.set(key, [piece]);
      }
    }
    const walkConflict = new Float32Array(nNodes);
    for (const e of graph.edges) {
      const road = roadById.get(e.roadId);
      const structure = road && resolveRoadStructure(road) !== "surface";
      const maxWalkOff = Math.max(
        walkerKerbOffset(
          e,
          1,
          road,
          emittedSidewalkDeckWidth(e, 1),
          LIFE_DIMENSIONS.pedestrian.halfWidth,
          includeEstimatedSidewalks,
        ),
        walkerKerbOffset(
          e,
          -1,
          road,
          emittedSidewalkDeckWidth(e, -1),
          LIFE_DIMENSIONS.pedestrian.halfWidth,
          includeEstimatedSidewalks,
        ),
        structure ? emittedStructureSidewalkSpans(e, 1).maxOuter : 0,
        structure ? emittedStructureSidewalkSpans(e, -1).maxOuter : 0,
      );
      const walkHalf = e.width * 0.5 + maxWalkOff + 1.4;
      if (walkHalf > walkConflict[e.from]!) walkConflict[e.from] = walkHalf;
      if (walkHalf > walkConflict[e.to]!) walkConflict[e.to] = walkHalf;
    }
    edgeConflictHalf = walkConflict;
    return walkConflict;
  };

  const connectors: {
    pieces: CurvePiece[];
    length: number;
    minVCap: number;
    fromEdgeId: number;
    toEdgeId: number;
    endX: number;
    endZ: number;
    endAngle: number;
    pts: Float32Array;
    tans: Float32Array;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    y0: number;
    y1: number;
    minY: number;
    maxY: number;
  }[] = [];
  const cache: Partial<Record<LifeKind, KindRouting>> = Object.create(null);
  const pose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
  const discardChainMeta: PieceChainSampleMetaOut = {
    pieceIndex: 0,
    vCapUpcoming: Infinity,
    distToNextCurve: Infinity,
  };

  const sidewalkOverlapsOtherRoad = (pieces: readonly CurvePiece[], edge: LifeEdge): boolean => {
    if (pieces.length === 0) return false;
    const walkConflictHalf = ensureWalkerIndexes();
    const road = roadById.get(edge.roadId);
    const deckY = road && roadSurfaceRenderElevation(road);
    const totalLen = pieces[pieces.length - 1]!.sEnd;
    const nPieces = pieces.length;
    const fn = graph.nodes[edge.from]!;
    const tn = graph.nodes[edge.to]!;
    const fnWalkHalf = walkConflictHalf[edge.from]!;
    const tnWalkHalf = walkConflictHalf[edge.to]!;

    const checkAt = (ds: number, pIdx: number): boolean => {
      const piece = pieces[pIdx]!;
      sampleCurvePiecePosition(piece, ds - piece.sStart, pose);
      const sx = pose.x;
      const sz = pose.z;
      const nearbyEdges = edgeSpatialGrid ? edgeSpatialGrid.queryXZ(sx, sz) : graph.edges;
      let resolvedAgentY = Number.NaN;
      for (let ei = 0; ei < nearbyEdges.length; ei += 1) {
        const other = nearbyEdges[ei]!;
        if (other.id === edge.id) continue;
        const b = edgeBounds[other.id]!;
        if (sx < b.minX || sx > b.maxX || sz < b.minZ || sz > b.maxZ) continue;
        let skipCorner = false;
        const baseReach = Math.max(edge.width, other.width) * 0.5 + 2.5;
        if (other.from === edge.from || other.to === edge.from) {
          const reach = Math.max(fnWalkHalf, baseReach);
          if ((sx - fn.x) ** 2 + (sz - fn.z) ** 2 <= reach * reach) skipCorner = true;
        }
        if (!skipCorner && (other.from === edge.to || other.to === edge.to)) {
          const reach = Math.max(tnWalkHalf, baseReach);
          if ((sx - tn.x) ** 2 + (sz - tn.z) ** 2 <= reach * reach) skipCorner = true;
        }
        if (skipCorner) continue;

        const maxDist = other.width * 0.45;
        const maxDistSq = maxDist * maxDist;
        const nPts = other.points.length / 2;
        let hitsRoad = false;
        for (let i = 0; i < nPts - 1; i++) {
          const ax = other.points[i * 2]!;
          const az = other.points[i * 2 + 1]!;
          const bx = other.points[(i + 1) * 2]!;
          const bz = other.points[(i + 1) * 2 + 1]!;
          if (
            sx + maxDist < (ax < bx ? ax : bx) ||
            sx - maxDist > (ax > bx ? ax : bx) ||
            sz + maxDist < (az < bz ? az : bz) ||
            sz - maxDist > (az > bz ? az : bz)
          ) {
            continue;
          }
          const dSq = pointSegDistSq(sx, sz, ax, az, bx, bz);
          if (dSq < maxDistSq) {
            hitsRoad = true;
            break;
          }
        }
        if (!hitsRoad) continue;

        const crossing = roadById.get(other.roadId);
        if (road && crossing && deckY !== undefined) {
          if (Number.isNaN(resolvedAgentY)) {
            resolvedAgentY = resolveWalkerSurfaceElevation(
              sx,
              sz,
              deckY,
              road.elevationLayer,
              false,
              sidewalkIndex,
              roadSurfaceIndex,
              cachedGroundSurfaceY,
              includeEstimatedSidewalks,
              walkerSurfaceOut,
            ).agentY;
          }
          const crossingY = roadSurfaceRenderElevation(crossing);
          if (
            Math.abs(resolvedAgentY - crossingY) >= SIDEWALK_PEDESTRIAN_HEADROOM_METRES ||
            (crossingY <= resolvedAgentY &&
              !matchesRoadDeck(crossingY, crossing.elevationLayer, deckY, road.elevationLayer))
          ) {
            continue;
          }
        }
        return true;
      }
      return false;
    };

    let pieceIdx = 0;
    for (let s = 0; s < totalLen; s += 2.5) {
      while (pieceIdx < nPieces - 1 && s > pieces[pieceIdx]!.sEnd) pieceIdx++;
      if (checkAt(s, pieceIdx)) return true;
    }
    const midS = 0.5 * totalLen;
    let midIdx = 0;
    while (midIdx < nPieces - 1 && midS > pieces[midIdx]!.sEnd) midIdx++;
    if (checkAt(midS, midIdx)) return true;
    return checkAt(totalLen, nPieces - 1);
  };

  const roadDeckY = (road: RoadSegment | undefined): number | undefined =>
    road ? roadSurfaceRenderElevation(road) : undefined;

  const pieceChainSafe = (
    pieces: readonly CurvePiece[],
    kind: LifeKind,
    deckYStart?: number,
    deckYEnd = deckYStart,
    roadStart?: RoadSegment,
    roadEnd = roadStart,
    cachedSamples?: number[],
  ): boolean => {
    if (pieces.length === 0) return false;
    const nPieces = pieces.length;
    const totalLen = pieces[nPieces - 1]!.sEnd;
    const interpolateDeckY =
      deckYStart !== undefined && deckYEnd !== undefined && totalLen > 0 && deckYEnd !== deckYStart;
    const walkerWithWorld = isWalkerKind(kind) && world !== undefined && deckYStart !== undefined;
    const layerStart = roadStart?.elevationLayer ?? 0;
    const layerEnd = roadEnd?.elevationLayer ?? layerStart;
    const unequalConn = Boolean(
      roadStart &&
      roadEnd &&
      (Math.abs(roadDisplayElevation(roadEnd) - roadDisplayElevation(roadStart)) > 1e-6 ||
        roadEnd.elevationLayer !== roadStart.elevationLayer),
    );
    const step = Math.min(1, totalLen);
    if (
      cachedSamples &&
      walkerWithWorld &&
      !interpolateDeckY &&
      !unequalConn &&
      deckYStart !== undefined
    ) {
      let idx = 0;
      let pieceIdx = 0;
      for (let s = 0; ; s += step) {
        const ds = s >= totalLen ? totalLen : s;
        const offset = idx * 5;
        let x: number;
        let z: number;
        let angle: number;
        let surfDeckY: number;
        let surfAgentY: number;
        if (offset + 4 < cachedSamples.length) {
          x = cachedSamples[offset]!;
          z = cachedSamples[offset + 1]!;
          angle = cachedSamples[offset + 2]!;
          surfDeckY = cachedSamples[offset + 3]!;
          surfAgentY = cachedSamples[offset + 4]!;
        } else {
          while (pieceIdx < nPieces - 1 && ds > pieces[pieceIdx]!.sEnd) pieceIdx++;
          const piece = pieces[pieceIdx]!;
          sampleCurvePiece(piece, ds - piece.sStart, pose);
          const surf = resolveWalkerSurfaceElevation(
            pose.x,
            pose.z,
            deckYStart,
            layerStart,
            false,
            sidewalkIndex,
            roadSurfaceIndex,
            cachedGroundSurfaceY,
            includeEstimatedSidewalks,
            walkerSurfaceOut,
          );
          x = pose.x;
          z = pose.z;
          angle = pose.angle;
          surfDeckY = surf.deckY;
          surfAgentY = surf.agentY;
          cachedSamples.push(x, z, angle, surfDeckY, surfAgentY);
        }
        if (!safePose(x, z, angle, kind, surfDeckY, surfAgentY)) return false;
        idx += 1;
        if (ds >= totalLen) break;
      }
      return true;
    }
    let pieceIdx = 0;
    for (let s = 0; ; s += step) {
      const ds = s >= totalLen ? totalLen : s;
      const frac = totalLen > 0 ? ds / totalLen : 0;
      while (pieceIdx < nPieces - 1 && ds > pieces[pieceIdx]!.sEnd) pieceIdx++;
      const piece = pieces[pieceIdx]!;
      sampleCurvePiece(piece, ds - piece.sStart, pose);
      const deckY =
        interpolateDeckY && frac !== 1 ? deckYStart + (deckYEnd - deckYStart) * frac : deckYEnd;
      if (walkerWithWorld && deckY !== undefined) {
        const expectedLayer =
          layerStart === layerEnd ? layerStart : frac < 0.5 ? layerStart : layerEnd;
        const surf = resolveWalkerSurfaceElevation(
          pose.x,
          pose.z,
          deckY,
          expectedLayer,
          unequalConn,
          sidewalkIndex,
          roadSurfaceIndex,
          cachedGroundSurfaceY,
          includeEstimatedSidewalks,
          walkerSurfaceOut,
        );
        if (!safePose(pose.x, pose.z, pose.angle, kind, surf.deckY, surf.agentY)) return false;
      } else if (!safePose(pose.x, pose.z, pose.angle, kind, deckY)) {
        return false;
      }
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
    samplePieceChain(pieces, 0, pose, discardChainMeta);
    let prevR = Math.hypot(pose.x, pose.z);
    for (let s = step; ; s += step) {
      const ds = Math.min(s, total);
      samplePieceChain(pieces, ds, pose, discardChainMeta);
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

  const home = world === HOME_NEIGHBORHOOD;
  const medianEnds = new Map<number, number>();
  const roundaboutApproaches = new Set<number>();
  if (home) {
    for (const edge of graph.edges) {
      if (!SOUTHERN_FOOTWAYS.has(edge.roadId)) continue;
      medianEnds.set(edge.from, edge.width / 2);
      medianEnds.set(edge.to, edge.width / 2);
    }
    for (const edge of graph.edges) {
      if (edge.roadId !== SOUTHWEST_APPROACH && edge.roadId !== SOUTHEAST_APPROACH) continue;
      if (medianEnds.has(edge.from) === medianEnds.has(edge.to)) continue;
      const otherNode = medianEnds.has(edge.from) ? edge.to : edge.from;
      if (!isNodeInSignalIntersection(graph.nodes[otherNode]!, HOME_SIGNAL_INTERSECTION)) {
        roundaboutApproaches.add(edge.id);
      }
    }
  }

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
      if (isHomeFootway(world, edge.roadClass)) return false;
      if (home) {
        if (CAR_AND_BUS_ROADS.has(edge.roadId) && kind !== "car" && kind !== "bus") return false;
        if (kind === "motorbike" && MOTORBIKE_RESTRICTED_LINKS.has(edge.roadId)) return false;
      }
      const twoWayTooNarrow = edge.direction === "both" && edge.width * 0.48 < dims.width + 0.12;
      const oneWayTooNarrow = edge.direction !== "both" && edge.width * 0.96 < dims.width + 0.16;
      if (twoWayTooNarrow || oneWayTooNarrow) return false;
      if (
        kind === "bus" &&
        (edge.width < 7 || edge.roadClass === "alley" || edge.roadClass === "service")
      ) {
        return false;
      }
      if (dir > 0 && edge.direction === "reverse") return false;
      if (dir < 0 && edge.direction === "forward") return false;
    }
    return true;
  };

  const elevatedChainSupported = (
    pieces: readonly CurvePiece[],
    roadStart: RoadSegment | undefined,
    startS: number,
    endS: number,
    halfWidth = 0,
    support: boolean | "carriageway" = false,
    roadEnd: RoadSegment | undefined = roadStart,
    halfLength = 0,
  ): boolean => {
    const anchorStart = roadStart ?? roadEnd;
    const anchorEnd = roadEnd ?? anchorStart;
    if (!anchorStart || !anchorEnd || pieces.length === 0) {
      return true;
    }
    const y0 = roadSurfaceRenderElevation(anchorStart);
    const y1 = roadSurfaceRenderElevation(anchorEnd);
    const layer0 = anchorStart.elevationLayer;
    const layer1 = anchorEnd.elevationLayer;
    const needsSupport =
      isRaisedRoadDeck(layer0, y0) ||
      isRaisedRoadDeck(layer1, y1) ||
      (support !== "carriageway" && hasGroundLayerGrades(roadSurfaceIndex));
    const checkHeadroom = support !== "carriageway" && multipleRoadDecks;
    if (!needsSupport && !checkHeadroom) return true;
    const surfaceIdx = ensureRoadSurfaceIndex();
    const swIdx = support === "carriageway" ? null : sidewalkIndex;
    if (!surfaceIdx || (support !== "carriageway" && !swIdx)) return true;
    const totalLen = pieces[pieces.length - 1]!.sEnd;
    const lo = endS > startS ? startS : 0;
    const hi = endS > startS ? endS : totalLen;
    if (!needsSupport && checkHeadroom) {
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < pieces.length; i += 1) {
        const p = pieces[i]!;
        if (p.sEnd < lo - 1e-6 || p.sStart > hi + 1e-6) continue;
        if (p.p0x < minX) minX = p.p0x;
        if (p.p0x > maxX) maxX = p.p0x;
        if (p.p0z < minZ) minZ = p.p0z;
        if (p.p0z > maxZ) maxZ = p.p0z;
        if (p.p1x < minX) minX = p.p1x;
        if (p.p1x > maxX) maxX = p.p1x;
        if (p.p1z < minZ) minZ = p.p1z;
        if (p.p1z > maxZ) maxZ = p.p1z;
        if (p.kind === 1) {
          if (p.cx < minX) minX = p.cx;
          if (p.cx > maxX) maxX = p.cx;
          if (p.cz < minZ) minZ = p.cz;
          if (p.cz > maxZ) maxZ = p.cz;
        }
      }
      if (minX <= maxX) {
        const pad = Math.hypot(halfLength, halfWidth) + 0.02;
        if (
          !hasCrossingDeckInBounds(
            swIdx,
            surfaceIdx,
            minX - pad,
            minZ - pad,
            maxX + pad,
            maxZ + pad,
            y0,
            layer0,
            y1,
            layer1,
            includeEstimatedSidewalks,
          )
        ) {
          return true;
        }
      }
    }
    const segmentFootprintSupported = (
      a: Pick<LanePoseOut, "x" | "z" | "tx" | "tz">,
      b: LanePoseOut,
    ): boolean => {
      if (
        checkHeadroom &&
        !isWalkerLaneStepClear(
          swIdx,
          surfaceIdx,
          a,
          b,
          halfLength,
          halfWidth,
          y0,
          layer0,
          includeEstimatedSidewalks,
        )
      )
        return false;
      return (
        !needsSupport ||
        isElevatedFootprintStepSupported(
          swIdx,
          surfaceIdx,
          a.x,
          a.z,
          a.tx,
          a.tz,
          b.x,
          b.z,
          b.tx,
          b.tz,
          halfLength,
          halfWidth,
          y0,
          layer0,
          support,
          includeEstimatedSidewalks,
          true,
        )
      );
    };
    const unequalConn =
      Math.abs(roadDisplayElevation(anchorEnd) - roadDisplayElevation(anchorStart)) > 1e-6 ||
      layer1 !== layer0;
    const interpolateDeck = y1 !== y0 || layer1 !== layer0;
    const deckAt = (s: number) => {
      const t = interpolateDeck && totalLen > 0 ? s / totalLen : 0;
      return { y: t === 1 ? y1 : y0 + (y1 - y0) * t, layer: t < 0.5 ? layer0 : layer1 };
    };
    const seamTracker =
      needsSupport && interpolateDeck
        ? createSupportSeamTracker((x, z, expectedRoadY, expectedLayer) =>
            support === "carriageway"
              ? (sampleRoadSurfaceElevation(surfaceIdx, x, z, expectedRoadY, expectedLayer, true) ??
                expectedRoadY)
              : resolveWalkerSurfaceElevation(
                  x,
                  z,
                  expectedRoadY,
                  expectedLayer,
                  unequalConn,
                  swIdx,
                  surfaceIdx,
                  cachedGroundSurfaceY,
                  includeEstimatedSidewalks,
                  walkerSurfaceOut,
                ).agentY,
          )
        : null;
    const startPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    const subPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
    for (const piece of pieces) {
      const pLo = Math.max(lo, piece.sStart);
      const pHi = Math.min(hi, piece.sEnd);
      if (pHi < pLo - 1e-6) continue;
      if (piece.kind === 0 && !interpolateDeck) {
        samplePieceChain(pieces, pLo, startPose, discardChainMeta);
        samplePieceChain(pieces, pHi, subPose, discardChainMeta);
        if (!segmentFootprintSupported(startPose, subPose)) return false;
      } else {
        const subLen = Math.max(0, pHi - pLo);
        const lenSteps = Math.ceil(subLen / 0.15);
        const elevSteps = interpolateDeck ? Math.ceil(Math.abs(y1 - y0) / 0.1) : 1;
        const steps = Math.max(1, lenSteps, elevSteps);
        const cuts: number[] = [pLo];
        for (let i = 1; i < steps; i += 1) {
          cuts.push(pLo + (subLen * i) / steps);
        }
        const layerMidS = totalLen * 0.5;
        if (layer0 !== layer1 && layerMidS > pLo + 1e-6 && layerMidS < pHi - 1e-6) {
          cuts.push(layerMidS);
        }
        cuts.push(pHi);
        cuts.sort((a, b) => a - b);
        samplePieceChain(pieces, cuts[0]!, startPose, discardChainMeta);
        let prevS = cuts[0]!;
        let prevX = startPose.x;
        let prevZ = startPose.z;
        let prevTx = startPose.tx;
        let prevTz = startPose.tz;
        for (let i = 1; i < cuts.length; i += 1) {
          const s = cuts[i]!;
          if (s <= prevS + 1e-7) continue;
          samplePieceChain(pieces, s, subPose, discardChainMeta);
          const from = deckAt(prevS),
            to = deckAt(s);
          if (
            seamTracker &&
            !seamTracker(
              prevX,
              prevZ,
              subPose.x,
              subPose.z,
              from.y,
              from.layer,
              isRaisedRoadDeck(from.layer, from.y),
              to.y,
              to.layer,
              isRaisedRoadDeck(to.layer, to.y),
            )
          )
            return false;
          if (checkHeadroom && !interpolateDeck) {
            if (!segmentFootprintSupported({ x: prevX, z: prevZ, tx: prevTx, tz: prevTz }, subPose))
              return false;
          } else if (
            !isInterpolatedFootprintSupported(
              swIdx,
              surfaceIdx,
              { x: prevX, z: prevZ, tx: prevTx, tz: prevTz },
              subPose,
              halfLength,
              halfWidth,
              (t) => deckAt(prevS + (s - prevS) * t),
              support,
              includeEstimatedSidewalks,
              (totalLen * 0.5 - prevS) / (s - prevS),
              checkHeadroom ? (needsSupport ? "both" : "headroom") : "support",
            )
          )
            return false;
          prevS = s;
          prevX = subPose.x;
          prevZ = subPose.z;
          prevTx = subPose.tx;
          prevTz = subPose.tz;
        }
      }
    }
    return true;
  };

  const buildForKind = (kind: LifeKind): KindRouting => {
    const dims = LIFE_DIMENSIONS[kind];
    const walker = isWalkerKind(kind);
    const walkConflictHalf = walker ? ensureWalkerIndexes() : vehicleConflictHalf;
    const minPortalTravel = 1;
    const aLat = walker ? 1.0 : 1.5;
    const baseSpeed = baseSpeedFor(kind);
    const lanes: DirectedLane[] = new Array(dCount);
    const suitableDir = new Uint8Array(dCount);
    const saved = layouts?.[kind];

    for (const edge of graph.edges) {
      for (const dir of [1, -1] as const) {
        const dId = edge.id * 2 + (dir < 0 ? 1 : 0);
        const fromNode = dir > 0 ? edge.from : edge.to;
        const toNode = dir > 0 ? edge.to : edge.from;
        if (saved) {
          const layout = saved.lanes[dId]!;
          const pieces = buildDirectedLanePieces(edge, dir, layout.offset, aLat, baseSpeed);
          lanes[dId] = {
            ...layout,
            dId,
            edgeId: edge.id,
            dir,
            fromNode,
            toNode,
            laneSlot: 0,
            length: pieces[pieces.length - 1]!.sEnd,
            pieces,
          };
          suitableDir[dId] = saved.suitable[dId]!;
          continue;
        }
        const degFrom = physicalDeg[fromNode]!;
        const degTo = physicalDeg[toNode]!;
        const accessOk = suitableAccess(edge, kind, dir);
        const onFootway = walker && isHomeFootway(world, edge.roadClass);
        const homeWalker = home && kind === "pedestrian";
        const cornerLanding = homeWalker && edge.roadId === NORTHEAST_APPROACH;
        const bankLanding =
          homeWalker &&
          edge.roadId === NORTHWEST_APPROACH &&
          isNodeInSignalIntersection(graph.nodes[edge.from]!, HOME_SIGNAL_INTERSECTION);
        const sharesCrossing = home && walker && kind !== "vendor";
        const westPavement =
          homeWalker &&
          edge.roadId === SOUTHWEST_APPROACH &&
          isNodeInSignalIntersection(graph.nodes[edge.from]!, HOME_SIGNAL_INTERSECTION);
        // Only the forward animal lane shares the apartment-side pavement. The return lane follows the median.
        const eastPavement =
          (homeWalker || (sharesCrossing && dir > 0)) &&
          edge.roadId === SOUTHEAST_APPROACH &&
          isNodeInSignalIntersection(graph.nodes[edge.to]!, HOME_SIGNAL_INTERSECTION);
        const roundaboutApproach = homeWalker && roundaboutApproaches.has(edge.id);
        const edgeRoad = roadById.get(edge.roadId);
        const edgeDeckY = roadDeckY(edgeRoad);
        const isRaisedDeck =
          edgeRoad !== undefined &&
          edgeDeckY !== undefined &&
          isRaisedRoadDeck(edgeRoad.elevationLayer, edgeDeckY);
        // A graded sidewalk can end above bare ground. Keep the whole footprint inside the terminal edge.
        const insetTerminal = isRaisedDeck || (walker && hasGroundLayerGrades(roadSurfaceIndex));

        const resolvePerimeterEndpoints = (
          candPieces: readonly CurvePiece[],
          candLen: number,
          rF: number,
          rT: number,
          cachedWalkerLane?: CachedWalkerLaneCandidate,
        ) => {
          let perimEntry = false;
          let entryS = Math.min(candLen * 0.4, dims.halfLength + 0.25);
          let perimExit = false;
          let candExitS = candLen;
          if (coreRadius !== null) {
            const entryRing = coreRadius + 5;
            const exitRing = coreRadius + 25;
            const rOriginFrom = Math.hypot(graph.nodes[fromNode]!.x, graph.nodes[fromNode]!.z);
            const rOriginTo = Math.hypot(graph.nodes[toNode]!.x, graph.nodes[toNode]!.z);
            let ringEntry: number | null;
            if (cachedWalkerLane && cachedWalkerLane.ringEntry !== undefined) {
              ringEntry = cachedWalkerLane.ringEntry;
            } else {
              ringEntry = distanceToRadius(candPieces, entryRing, true);
              if (cachedWalkerLane) cachedWalkerLane.ringEntry = ringEntry;
            }
            if (ringEntry !== null) {
              perimEntry = true;
              entryS = ringEntry;
            } else if (degFrom === 1 && rOriginFrom >= coreRadius && rOriginFrom <= exitRing + 30) {
              perimEntry = true;
              entryS = Math.min(candLen * 0.4, dims.halfLength + 0.25);
            }
            let ringExit: number | null;
            if (cachedWalkerLane && cachedWalkerLane.ringExit !== undefined) {
              ringExit = cachedWalkerLane.ringExit;
            } else {
              ringExit = distanceToRadius(candPieces, exitRing, false);
              if (cachedWalkerLane) cachedWalkerLane.ringExit = ringExit;
            }
            if (ringExit !== null && (!perimEntry || ringExit > entryS + minPortalTravel)) {
              perimExit = true;
              candExitS = ringExit;
            } else if (degTo === 1 && rOriginTo >= coreRadius) {
              perimExit = true;
              candExitS = candLen;
            }
          } else {
            if (degFrom === 1 && rF >= maxR * 0.72) {
              perimEntry = true;
              entryS = Math.min(candLen * 0.4, dims.halfLength + 0.25);
            }
            if (degTo === 1 && rT >= maxR * 0.72) {
              perimExit = true;
              candExitS = candLen;
            }
          }
          if (insetTerminal && degFrom === 1 && perimEntry) {
            entryS = Math.max(entryS, Math.min(candLen * 0.5, dims.halfLength + 0.05));
          }
          if (insetTerminal && degTo === 1 && perimExit) {
            candExitS = Math.min(candExitS, Math.max(0.1, candLen - dims.halfLength - 0.05));
          }
          return {
            isPerimeterEntry: perimEntry,
            portalEntryS: entryS,
            isPerimeterExit: perimExit,
            exitS: candExitS,
          };
        };

        const resolveTrimRange = (
          candLen: number,
          offsetVal: number,
          perimEntry: boolean,
          perimExit: boolean,
        ) => {
          let reqStart =
            degFrom > 2
              ? Math.max(
                  1.5,
                  walker
                    ? Math.max(walkConflictHalf[fromNode]!, offsetVal + 0.8)
                    : vehicleConflictHalf[fromNode]!,
                )
              : degFrom === 1 && walker && !perimEntry
                ? Math.max(1.2, offsetVal + 0.5)
                : degFrom === 1
                  ? 0
                  : Math.min(candLen * 0.12, 0.8);
          let reqEnd =
            degTo > 2
              ? Math.max(
                  1.5,
                  walker
                    ? Math.max(walkConflictHalf[toNode]!, offsetVal + 0.8)
                    : vehicleConflictHalf[toNode]!,
                )
              : degTo === 1 && walker && !perimExit
                ? Math.max(1.2, offsetVal + 0.5)
                : degTo === 1
                  ? 0
                  : Math.min(candLen * 0.12, 0.8);
          if (insetTerminal && degFrom === 1) {
            reqStart = Math.max(reqStart, dims.halfLength + 0.05);
          }
          if (insetTerminal && degTo === 1) {
            reqEnd = Math.max(reqEnd, dims.halfLength + 0.05);
          }
          if (isRaisedDeck && degFrom === 2) {
            reqStart = Math.max(reqStart, Math.min(candLen * 0.12, dims.halfLength));
          }
          if (isRaisedDeck && degTo === 2) {
            reqEnd = Math.max(reqEnd, Math.min(candLen * 0.12, dims.halfLength));
          }
          if (isRaisedDeck && walker && degFrom === 2) {
            reqStart = Math.max(
              reqStart,
              raisedDeg2CornerClearance(
                fromNode,
                edge,
                true,
                candLen,
                offsetVal,
                dims.halfLength,
                dims.halfWidth,
              ),
            );
          }
          if (isRaisedDeck && walker && degTo === 2) {
            reqEnd = Math.max(
              reqEnd,
              raisedDeg2CornerClearance(
                toNode,
                edge,
                false,
                candLen,
                offsetVal,
                dims.halfLength,
                dims.halfWidth,
              ),
            );
          }
          const maxTrimSum = Math.max(0, candLen - 0.5);
          // A shared turn point keeps pedestrians from queuing inside an animal's crossing path.
          if (sharesCrossing && !onFootway) {
            reqStart = medianEnds.get(fromNode) ?? reqStart;
            reqEnd = medianEnds.get(toNode) ?? reqEnd;
          }
          // Keep the short wait between successive turns on the corner, clear of the transverse lanes.
          if (bankLanding || cornerLanding) {
            const inset = Math.min(maxTrimSum, bankLanding ? 1 : 5.3);
            reqStart = dir > 0 ? inset : maxTrimSum - inset;
            reqEnd = maxTrimSum - reqStart;
          }
          let trimStart = reqStart;
          let trimEnd = reqEnd;
          if (trimStart + trimEnd > maxTrimSum && trimStart + trimEnd > 1e-5) {
            const scale = maxTrimSum / (trimStart + trimEnd);
            trimStart *= scale;
            trimEnd *= scale;
          }
          const stopLineS = Math.max(0.1, candLen - trimEnd);
          return { trimStart, trimEnd, stopLineS };
        };

        const emittedW = walker ? emittedSidewalkDeckWidth(edge, dir) : null;
        const deckW = walker
          ? sidewalkDeckWidthFor(edge, dir, edgeRoad, emittedW, includeEstimatedSidewalks)
          : 0;
        const deckFits = !walker || deckW <= 0 || deckW + 1e-6 >= dims.halfWidth * 2;
        const laneAccessOk = accessOk && deckFits;
        const getWalkerLaneCandidate = (offsetVal: number): CachedWalkerLaneCandidate => {
          const cacheKey = `${dId}:${offsetVal}:${baseSpeed}`;
          let entry = walkerLaneCandidateCache.get(cacheKey);
          if (!entry) {
            const candPieces = buildDirectedLanePieces(edge, dir, offsetVal, aLat, baseSpeed);
            const totalLen = candPieces[candPieces.length - 1]!.sEnd;
            samplePieceChain(candPieces, 0, pose, discardChainMeta);
            const rF = Math.hypot(pose.x - centerX, pose.z - centerZ);
            samplePieceChain(candPieces, totalLen, pose, discardChainMeta);
            const rT = Math.hypot(pose.x - centerX, pose.z - centerZ);
            entry = {
              pieces: candPieces,
              totalLen,
              rF,
              rT,
              overlapsOtherRoad: null,
              ringEntry: undefined,
              ringExit: undefined,
              safeSamples: [],
            };
            walkerLaneCandidateCache.set(cacheKey, entry);
          }
          return entry;
        };

        const evaluateCandidate = (
          candPieces: readonly CurvePiece[],
          offsetVal: number,
          cachedWalkerLane?: CachedWalkerLaneCandidate,
        ) => {
          let candLen: number;
          let rF: number;
          let rT: number;
          if (cachedWalkerLane) {
            candLen = cachedWalkerLane.totalLen;
            rF = cachedWalkerLane.rF;
            rT = cachedWalkerLane.rT;
          } else {
            candLen = candPieces[candPieces.length - 1]!.sEnd;
            samplePieceChain(candPieces, 0, pose, discardChainMeta);
            rF = Math.hypot(pose.x - centerX, pose.z - centerZ);
            samplePieceChain(candPieces, candLen, pose, discardChainMeta);
            rT = Math.hypot(pose.x - centerX, pose.z - centerZ);
          }
          // The turns at the kiosk and roundabout replace the ends of the straight sidewalk.
          let walkablePieces = candPieces;
          if (
            (cornerLanding || roundaboutApproach) &&
            candPieces.length === 1 &&
            candPieces[0]!.kind === 0
          ) {
            const line = candPieces[0]!;
            const { isPerimeterEntry, isPerimeterExit } = resolvePerimeterEndpoints(
              candPieces,
              candLen,
              rF,
              rT,
              cachedWalkerLane,
            );
            const { trimStart, trimEnd } = resolveTrimRange(
              candLen,
              offsetVal,
              isPerimeterEntry,
              isPerimeterExit,
            );
            walkablePieces = [
              linePiece(
                line.p0x + line.t0x * (isPerimeterEntry ? 0 : trimStart),
                line.p0z + line.t0z * (isPerimeterEntry ? 0 : trimStart),
                line.p1x - line.t1x * (isPerimeterExit ? 0 : trimEnd),
                line.p1z - line.t1z * (isPerimeterExit ? 0 : trimEnd),
                0,
              ),
            ];
          }
          let geoSafe =
            laneAccessOk &&
            pieceChainSafe(
              walkablePieces,
              kind,
              edgeDeckY,
              edgeDeckY,
              edgeRoad,
              edgeRoad,
              walkablePieces === candPieces ? cachedWalkerLane?.safeSamples : undefined,
            );
          if (geoSafe && walker && !onFootway) {
            if (roundaboutApproach) {
              geoSafe = !sidewalkOverlapsOtherRoad(walkablePieces, edge);
            } else if (cachedWalkerLane) {
              if (cachedWalkerLane.overlapsOtherRoad === null) {
                cachedWalkerLane.overlapsOtherRoad = sidewalkOverlapsOtherRoad(candPieces, edge);
              }
              geoSafe = !cachedWalkerLane.overlapsOtherRoad;
            } else {
              geoSafe = !sidewalkOverlapsOtherRoad(candPieces, edge);
            }
          }
          const perim = geoSafe
            ? resolvePerimeterEndpoints(candPieces, candLen, rF, rT, cachedWalkerLane)
            : {
                isPerimeterEntry: false,
                portalEntryS: Math.min(candLen * 0.4, dims.halfLength + 0.25),
                isPerimeterExit: false,
                exitS: candLen,
              };
          const trim = resolveTrimRange(
            candLen,
            offsetVal,
            perim.isPerimeterEntry,
            perim.isPerimeterExit,
          );
          const startS = Math.max(
            0,
            Math.min(trim.trimStart, perim.isPerimeterEntry ? perim.portalEntryS : trim.trimStart),
          );
          const endS = Math.min(
            candLen,
            Math.max(
              trim.stopLineS,
              candLen - trim.trimEnd,
              perim.isPerimeterExit ? perim.exitS : 0,
            ),
          );
          const safe =
            geoSafe &&
            elevatedChainSupported(
              candPieces,
              edgeRoad,
              startS,
              endS,
              dims.halfWidth,
              walker ? false : "carriageway",
              edgeRoad,
              dims.halfLength,
            );
          if (!safe) {
            perim.isPerimeterEntry = false;
            perim.isPerimeterExit = false;
            const fallbackTrim = resolveTrimRange(candLen, offsetVal, false, false);
            return { isSafe: false, totalLen: candLen, perim, trim: fallbackTrim };
          }
          return { isSafe: true, totalLen: candLen, perim, trim };
        };

        const isStructureSidewalk =
          walker &&
          kind !== "vendor" &&
          edgeRoad !== undefined &&
          resolveRoadStructure(edgeRoad) !== "surface";
        const structureCandidates = isStructureSidewalk
          ? structureKerbCandidates(emittedStructureSidewalkSpans(edge, dir), dims.halfWidth)
          : [];
        let chosenOffset: number;
        if (kind === "vendor") {
          chosenOffset = edge.width / 2 + Math.max(0.36, dims.halfWidth);
        } else if (homeWalker && edge.roadId === NORTH_CROSSING) {
          // The two walking lines pass north of the diagonal turning lanes, inside the marked strip.
          chosenOffset = -0.36 - dir * 0.63;
        } else if (onFootway) {
          chosenOffset = edge.width / 6;
        } else if (roundaboutApproach) {
          // The eastern shop wall narrows the approach beyond the last crossing.
          const half = edge.width / 2;
          if (edge.roadId === SOUTHEAST_APPROACH) {
            chosenOffset = dir > 0 ? half + dims.halfWidth - 1 : -half;
          } else {
            chosenOffset = dir > 0 ? half + 1.25 : -half - 0.35;
          }
        } else if (eastPavement) {
          // Leave two walking lines between the outer motorbike lane and the apartment wall.
          chosenOffset = dir > 0 ? edge.width / 2 - 0.35 : -edge.width / 2 - 0.4;
        } else if (cornerLanding || bankLanding || westPavement) {
          const outer = edge.width / 2 + dims.halfWidth;
          chosenOffset = dir > 0 ? outer - 1 : -outer;
        } else if (structureCandidates.length > 0) {
          chosenOffset = edge.width / 2 + structureCandidates[0]!;
        } else if (walker) {
          // Leave room for both feet to turn at the exposed edges of adjoining sidewalks.
          const centerWalk =
            deckW > 0 &&
            !isRaisedDeck &&
            hasGroundLayerGrades(roadSurfaceIndex) &&
            (joinsGroundSidewalk(edge, fromNode) || joinsGroundSidewalk(edge, toNode));
          const kerbOffset = centerWalk
            ? deckW / 2
            : walkerKerbOffset(
                edge,
                dir,
                edgeRoad,
                emittedW,
                dims.halfWidth,
                includeEstimatedSidewalks,
              );
          chosenOffset = edge.width / 2 + kerbOffset;
        } else {
          const laneCount = home ? JUNCTION_LANES.get(edge.roadId) : undefined;
          if (edge.direction === "both" || laneCount === 2) {
            chosenOffset = Math.min(
              Math.max(0, edge.width * 0.48 - dims.halfWidth),
              edge.width / 4,
            );
          } else if (laneCount === 3 && kind === "motorbike") {
            chosenOffset = edge.width / 3;
          } else if (home && edge.roadId === EAST_ARM && kind === "car") {
            chosenOffset = -edge.width / 3;
          } else {
            chosenOffset = 0;
          }
        }
        let walkerCand = walker ? getWalkerLaneCandidate(chosenOffset) : undefined;
        let pieces = walkerCand
          ? walkerCand.pieces
          : buildDirectedLanePieces(edge, dir, chosenOffset, aLat, baseSpeed);
        let evaluated = evaluateCandidate(pieces, chosenOffset, walkerCand);

        if (
          !evaluated.isSafe &&
          laneAccessOk &&
          walker &&
          !onFootway &&
          !cornerLanding &&
          kind !== "vendor"
        ) {
          const clampDeck = (off: number) =>
            Math.max(dims.halfWidth, Math.min(deckW - dims.halfWidth, off));
          const minOffDeck = Math.max(0.35, dims.halfWidth);
          const fallbackSidewalkWidth =
            edgeRoad &&
            !includeEstimatedSidewalks &&
            resolveSidewalkWidths(edgeRoad).origin === "estimated_procedural"
              ? 0
              : edge.sidewalkWidth;
          const fallbackKerbOffsets =
            structureCandidates.length > 0
              ? structureCandidates.slice(1)
              : deckW > 0
                ? [
                    clampDeck(Math.min(deckW * 0.5, edge.sidewalkWidth * 0.5)),
                    clampDeck(dims.halfWidth),
                  ]
                : [Math.max(minOffDeck, fallbackSidewalkWidth / 2), minOffDeck];
          // A divided road can have only one clear sidewalk between consecutive crossings.
          if (
            home &&
            kind === "pedestrian" &&
            JUNCTION_LANES.has(edge.roadId) &&
            edge.direction !== "both"
          ) {
            fallbackKerbOffsets.push(-edge.width - minOffDeck);
          }
          for (const kerbOffset of fallbackKerbOffsets) {
            chosenOffset = edge.width / 2 + kerbOffset;
            walkerCand = getWalkerLaneCandidate(chosenOffset);
            pieces = walkerCand.pieces;
            evaluated = evaluateCandidate(pieces, chosenOffset, walkerCand);
            if (evaluated.isSafe) break;
          }
        }

        const isSafe = evaluated.isSafe;
        const totalLen = evaluated.totalLen;
        suitableDir[dId] = isSafe ? 1 : 0;

        let { isPerimeterEntry, portalEntryS } = evaluated.perim;
        const { isPerimeterExit, exitS } = evaluated.perim;
        const { trimStart, trimEnd, stopLineS } = evaluated.trim;

        if (isSafe && isPerimeterEntry) {
          const minPortalS = Math.max(0.2, trimStart + dims.halfLength + 0.35);
          const maxPortalS = totalLen - trimEnd - dims.halfLength - 0.35;
          if (maxPortalS <= minPortalS) {
            isPerimeterEntry = false;
          } else {
            if (portalEntryS > maxPortalS) portalEntryS = maxPortalS;
            if (portalEntryS < minPortalS) portalEntryS = minPortalS;
            samplePieceChain(pieces, portalEntryS, pose, discardChainMeta);
            let portalPoseSafe = safePose(pose.x, pose.z, pose.angle, kind, edgeDeckY);
            if (walker && world !== undefined && edgeDeckY !== undefined) {
              const surf = resolveWalkerSurfaceElevation(
                pose.x,
                pose.z,
                edgeDeckY,
                edgeRoad?.elevationLayer ?? 0,
                false,
                sidewalkIndex,
                roadSurfaceIndex,
                cachedGroundSurfaceY,
                includeEstimatedSidewalks,
                walkerSurfaceOut,
              );
              portalPoseSafe = safePose(pose.x, pose.z, pose.angle, kind, surf.deckY, surf.agentY);
            }
            if (
              !portalPoseSafe ||
              (isPerimeterExit && exitS <= portalEntryS + minPortalTravel) ||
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

    const verifiedTurns = saved?.directTurns && new Set(saved.directTurns);
    const directTurns: number[] = [];
    if (layouts && !saved) {
      layouts[kind] = {
        lanes: lanes.map((lane) => ({
          offset: lane.offset,
          trimStart: lane.trimStart,
          trimEnd: lane.trimEnd,
          stopLineS: lane.stopLineS,
          exitS: lane.exitS,
          isPerimeterExit: lane.isPerimeterExit,
          portalEntryS: lane.portalEntryS,
          isPerimeterEntry: lane.isPerimeterEntry,
        })),
        suitable: Array.from(suitableDir),
        directTurns,
      };
    }
    const transitions: TransitionLink[][] = Array.from({ length: dCount }, () => []);
    const incomingTo = Array.from({ length: dCount }, () => [] as number[]);
    const rawOutgoing: DirectedLane[][] = Array.from({ length: nNodes }, () => []);
    for (let dId = 0; dId < dCount; dId++) {
      const lane = lanes[dId]!;
      if (suitableDir[dId]) rawOutgoing[lane.fromNode]!.push(lane);
    }

    const buildCurbCrossing = (
      laneA: DirectedLane,
      laneB: DirectedLane,
      p0: LanePoseOut,
      p1: LanePoseOut,
      aroundEnd = false,
    ): CurvePiece[] | null => {
      // A cut sidewalk can be too high to step straight onto bare ground. Step down onto its own road first.
      const span = Math.hypot(p1.x - p0.x, p1.z - p0.z) / 2;
      const radius = Math.hypot(dims.halfWidth, dims.halfLength);
      const curbLanding = (lane: DirectedLane, pose: LanePoseOut, incoming: boolean) => {
        const roadId = graph.edges[lane.edgeId]!.roadId;
        const runs = runsByRoadSide.get(`${roadId}:${lane.dir}`);
        if (!runs) return null;
        let nearest = span;
        let landing = null;
        for (const run of runs) {
          const end = lane.dir === (incoming ? 1 : -1) ? run.points.at(-1)! : run.points[0]!;
          const dx = end.inner[0] - pose.x;
          const dz = end.inner[1] - pose.z;
          const distance = (dx * pose.tx + dz * pose.tz) * (incoming ? 1 : -1);
          if (distance <= radius || distance >= nearest) continue;
          const across = dx * pose.tz - dz * pose.tx;
          if (across < 0 || across > run.width) continue;
          nearest = distance;
          landing = {
            x: end.inner[0] + pose.tz * radius,
            z: end.inner[1] - pose.tx * radius,
          };
        }
        return landing;
      };

      const leaving = curbLanding(laneA, p0, true);
      const arriving = curbLanding(laneB, p1, false);
      if (!leaving || !arriving) return null;
      if (aroundEnd) {
        // Cross past the end of a raised arm when there is no headroom on the direct crossing.
        const node = graph.nodes[laneA.toNode]!;
        const margin = radius + 0.08;
        const turn = (pose: LanePoseOut, landing: { x: number; z: number }, sign: number) => {
          const offset = (node.x - pose.x) * pose.tz - (node.z - pose.z) * pose.tx + margin;
          const run =
            ((landing.x - pose.x) * pose.tx + (landing.z - pose.z) * pose.tz) * sign - 3 * margin;
          if (run < margin || offset < 2 * margin) return null;
          const at = (along: number, across: number) => ({
            x: pose.x + pose.tx * along * sign + pose.tz * across,
            z: pose.z + pose.tz * along * sign - pose.tx * across,
          });
          return [
            at(run, 0),
            at(run, offset / 2),
            at(run, offset),
            at(run + margin, offset),
          ] as const;
        };
        const a = turn(p0, leaving, 1),
          b = turn(p1, arriving, -1);
        if (!a || !b) return null;
        const bend = (
          from: { x: number; z: number },
          via: { x: number; z: number },
          to: { x: number; z: number },
          s: number,
        ) => buildQuadPiece(from.x, from.z, via.x, via.z, to.x, to.z, s, aLat, baseSpeed);
        const enter = bend(p0, a[0], a[1], 0);
        const start = enter && bend(a[1], a[2], a[3], enter.sEnd);
        if (!enter || !start) return null;
        const across = linePiece(a[3].x, a[3].z, b[3].x, b[3].z, start.sEnd);
        const end = bend(b[3], b[2], b[1], across.sEnd);
        const exit = end && bend(b[1], b[0], p1, end.sEnd);
        return end && exit ? [enter, start, across, end, exit] : null;
      }
      const middle = { x: (p0.x + p1.x) / 2, z: (p0.z + p1.z) / 2 };
      const stops = [p0, leaving, middle, arriving, p1];
      const pieces: CurvePiece[] = [];
      let distance = 0;
      for (let i = 1; i < stops.length; i++) {
        const a = stops[i - 1]!;
        const b = stops[i]!;
        const leg = buildConnectorPieces(
          a.x,
          a.z,
          p0.tx,
          p0.tz,
          b.x,
          b.z,
          p1.tx,
          p1.tz,
          aLat,
          baseSpeed,
          true,
        );
        if (!leg) return null;
        for (const piece of leg) {
          pieces.push({ ...piece, sStart: distance, sEnd: distance + piece.len });
          distance += piece.len;
        }
      }
      return pieces;
    };

    const pushLink = (
      laneA: DirectedLane,
      laneB: DirectedLane,
      fromEndS: number,
      toStartS: number,
      turnaround: boolean,
    ) => {
      const p0: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
      const p1: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
      samplePieceChain(laneA.pieces, fromEndS, p0, discardChainMeta);
      samplePieceChain(laneB.pieces, toStartS, p1, discardChainMeta);
      if (walker && !turnaround) {
        // A landing beyond the corner avoids turning back on a trimmed approach.
        const { lead, remaining } = cornerDistances(
          p1.x - p0.x,
          p1.z - p0.z,
          p0.tx,
          p0.tz,
          p1.tx,
          p1.tz,
        );
        const landing = toStartS - remaining + 0.35;
        if (lead > 0.08 && remaining < -0.08 && landing < laneB.stopLineS) {
          toStartS = landing;
          samplePieceChain(laneB.pieces, toStartS, p1, discardChainMeta);
        }
      }
      const connectorPath = (followCorner: boolean) =>
        turnaround
          ? buildTurnaroundPieces(
              p0.x,
              p0.z,
              p0.tx,
              p0.tz,
              p1.x,
              p1.z,
              p1.tx,
              p1.tz,
              aLat,
              baseSpeed,
            )
          : buildConnectorPieces(
              p0.x,
              p0.z,
              p0.tx,
              p0.tz,
              p1.x,
              p1.z,
              p1.tx,
              p1.tz,
              aLat,
              baseSpeed,
              walker,
              followCorner,
            );
      const roadA = roadById.get(graph.edges[laneA.edgeId]!.roadId);
      const roadB = roadById.get(graph.edges[laneB.edgeId]!.roadId);
      if (
        !walker &&
        roadA &&
        roadB &&
        (roadA.elevationLayer !== roadB.elevationLayer ||
          Math.abs(roadDisplayElevation(roadB) - roadDisplayElevation(roadA)) > 0.001)
      ) {
        return;
      }
      const supported = (path: CurvePiece[], cachedSamples?: number[]) =>
        pieceChainSafe(
          path,
          kind,
          roadDeckY(roadA),
          roadDeckY(roadB),
          roadA,
          roadB,
          cachedSamples,
        ) &&
        elevatedChainSupported(
          path,
          roadA,
          0,
          path[path.length - 1]!.sEnd,
          dims.halfWidth,
          walker ? true : "carriageway",
          roadB,
          dims.halfLength,
        );
      let pieces: CurvePiece[] | null;
      let primarySamples: number[] | undefined;
      if (walker) {
        const connKey = `${laneA.dId}:${laneB.dId}:${laneA.offset}:${laneB.offset}:${fromEndS}:${toStartS}:${turnaround ? 1 : 0}:${baseSpeed}`;
        let cachedConn = walkerConnectorCache.get(connKey);
        if (!cachedConn) {
          cachedConn = { pieces: connectorPath(false), safeSamples: [] };
          walkerConnectorCache.set(connKey, cachedConn);
        }
        pieces = cachedConn.pieces;
        primarySamples = cachedConn.safeSamples;
      } else {
        pieces = connectorPath(false);
      }
      // The build tested this exact lane pair against the static decks and building footprints.
      const turnId = laneA.dId * dCount + laneB.dId;
      if (!pieces || (!verifiedTurns?.has(turnId) && !supported(pieces, primarySamples))) {
        if (!walker || turnaround || !hasGroundLayerGrades(roadSurfaceIndex)) return;
        const straight = p0.tx * p1.tx + p0.tz * p1.tz > 0.9998;
        pieces = straight ? buildCurbCrossing(laneA, laneB, p0, p1) : connectorPath(true);
        if (!pieces || !supported(pieces)) {
          if (!straight || roadA?.elevationLayer !== 0 || roadB?.elevationLayer !== 0) return;
          pieces = buildCurbCrossing(laneA, laneB, p0, p1, true);
          if (!pieces || !supported(pieces)) return;
        }
      } else if (layouts && !saved) {
        directTurns.push(turnId);
      }
      const totalLen = pieces[pieces.length - 1]!.sEnd;
      const laneSupportMode: false | "carriageway" = walker ? false : "carriageway";
      const validatedStartB = Math.max(
        0,
        Math.min(laneB.trimStart, laneB.isPerimeterEntry ? laneB.portalEntryS : laneB.trimStart),
      );
      if (
        toStartS < validatedStartB &&
        !elevatedChainSupported(
          laneB.pieces,
          roadB,
          toStartS,
          validatedStartB,
          dims.halfWidth,
          laneSupportMode,
          roadB,
          dims.halfLength,
        )
      ) {
        return;
      }
      const validatedEndA = Math.min(
        laneA.length,
        Math.max(
          laneA.stopLineS,
          laneA.length - laneA.trimEnd,
          laneA.isPerimeterExit ? laneA.exitS : 0,
        ),
      );
      if (
        fromEndS > validatedEndA &&
        !elevatedChainSupported(
          laneA.pieces,
          roadA,
          validatedEndA,
          fromEndS,
          dims.halfWidth,
          laneSupportMode,
          roadA,
          dims.halfLength,
        )
      ) {
        return;
      }
      let minVCap = Infinity;
      for (const p of pieces) {
        if (p.vCap < minVCap) minVCap = p.vCap;
      }
      if (
        allowConnector &&
        !allowConnector({
          kind,
          fromEdgeId: laneA.edgeId,
          toEdgeId: laneB.edgeId,
          toNode: laneA.toNode,
          toNodeDeg: physicalDeg[laneA.toNode]!,
          pieces,
          length: totalLen,
          minVCap,
          toLaneFromNode: laneB.fromNode,
          toLaneToNode: laneB.toNode,
          toLanePieces: laneB.pieces,
          entryS: toStartS,
        })
      ) {
        return;
      }
      const pts = new Float32Array(10);
      const tans = new Float32Array(8);
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < 5; i++) {
        samplePieceChain(pieces, (totalLen * i) / 4, pose, discardChainMeta);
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
      const endPose: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
      samplePieceChain(pieces, totalLen, endPose, discardChainMeta);
      const y0 = roadDeckY(roadA) ?? 0.02;
      const y1 = roadDeckY(roadB) ?? y0;
      const connectorId = connectors.length;
      connectors.push({
        pieces,
        length: totalLen,
        minVCap,
        fromEdgeId: laneA.edgeId,
        toEdgeId: laneB.edgeId,
        endX: endPose.x,
        endZ: endPose.z,
        endAngle: endPose.angle,
        pts,
        tans,
        minX,
        maxX,
        minZ,
        maxZ,
        y0,
        y1,
        minY: Math.min(y0, y1),
        maxY: Math.max(y0, y1),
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
        connectsPavement:
          kind === "pedestrian" &&
          ((roundaboutApproaches.has(laneA.edgeId) && SOUTHERN_FOOTWAYS.has(edgeB.roadId)) ||
            (roundaboutApproaches.has(laneB.edgeId) && SOUTHERN_FOOTWAYS.has(edgeA.roadId))),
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
        const defaultEntryS = Math.min(laneB.length - 0.05, laneB.trimStart);
        let entryS = defaultEntryS;
        let rejectEntryFallback = false;
        if (!walker && resolveConnectorEntryS) {
          const targetEntryS = resolveConnectorEntryS({
            kind,
            fromDId: laneA.dId,
            toDId: laneB.dId,
            fromNode: laneA.toNode,
            toNode: laneB.toNode,
            toLaneLength: laneB.length,
            toStopLineS: laneB.stopLineS,
            defaultEntryS,
          });
          if (Number.isFinite(targetEntryS) && targetEntryS < defaultEntryS) {
            if (targetEntryS < 0.05) {
              rejectEntryFallback = true;
            } else {
              const p0: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
              const p1: LanePoseOut = { x: 0, z: 0, tx: 1, tz: 0, angle: 0, vCap: 0 };
              samplePieceChain(laneA.pieces, fromS, p0, discardChainMeta);
              samplePieceChain(laneB.pieces, targetEntryS, p1, discardChainMeta);
              const dx = p1.x - p0.x;
              const dz = p1.z - p0.z;
              if (dx * p0.tx + dz * p0.tz >= 0.25 && dx * p1.tx + dz * p1.tz >= 0.25) {
                entryS = targetEntryS;
              } else {
                rejectEntryFallback = true;
              }
            }
          }
        }
        if (rejectEntryFallback) continue;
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
      const lane = lanes[dId]!;
      // Short links inside the signal box are waiting places entered from a protected turn.
      const insideJunction =
        home &&
        kind === "pedestrian" &&
        isNodeInSignalIntersection(graph.nodes[lane.fromNode]!, HOME_SIGNAL_INTERSECTION) &&
        isNodeInSignalIntersection(graph.nodes[lane.toNode]!, HOME_SIGNAL_INTERSECTION);
      // These short approaches are checked between their turns and entered from the connecting walk.
      const turnOnly = kind === "pedestrian" && roundaboutApproaches.has(lane.edgeId);
      if ((!insideJunction && !turnOnly) || lane.isPerimeterEntry) spawnableDIds.push(dId);
      if (lane.isPerimeterEntry) entryDIds.push(dId);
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
    get edgeConflictHalf() {
      return ensureWalkerIndexes();
    },
    connectors,
    forKind(kind: LifeKind): KindRouting {
      let cached = cache[kind];
      if (!cached) {
        cached = buildForKind(kind);
        cache[kind] = cached;
      }
      return cached;
    },
  };
}
