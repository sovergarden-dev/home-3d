import {
  createPitchedRoofPrism,
  EPSILON,
  pitchedRoofSliceAt,
  renderedBuildingElementTopElevation,
  renderedRoofAllowance,
  surfaceArea,
  surfaceBounds,
  surfaceIntersectionArea,
  surfacePairIntersectionUnionArea,
  surfaceUnionArea,
  type PitchedRoofPrism,
} from "../../src/world/geometry";
import type {
  Building,
  QualityStatus,
  SurfaceGeometry,
  WorldData,
  WorldSourceMetadata,
} from "../../src/world/schema";
import { sha256 } from "./identity";

export type ConflationAction = "suppress" | "keep-both";

export interface ConflationRule {
  primaryBuildingId: string;
  duplicateBuildingId: string;
  reason: string;
  action?: ConflationAction;
  allowNonOverlapping?: boolean;
}

export interface ConflationResolution {
  primaryBuildingId: string;
  duplicateBuildingId: string;
  reason: string;
  action?: ConflationAction;
}

export interface ConflationCandidate {
  buildingIds: [string, string];
  boundsIou: number;
  overlapArea?: number;
  coverA?: number;
  coverB?: number;
  reason?: string;
}

export interface ConflationBuildingVolume {
  geometry: SurfaceGeometry;
  bounds: ReturnType<typeof surfaceBounds>;
  baseY: number;
  topY: number;
  eaveY: number;
  roofPrism?: PitchedRoofPrism;
  hasPitchedRoof: boolean;
}

export interface ConflationOptions {
  /** Auto-suppress only unique 1:1 reciprocal matches (IoU >= 0.75, coverage >= 0.85 each). */
  autoResolveReciprocal?: boolean;
  canKeepBoth?: (primary: Building, duplicate: Building) => boolean;
  resolveBuildingVolumes?: (
    building: Building,
    syntheticWorld: boolean,
  ) => readonly ConflationBuildingVolume[] | undefined;
  protectedSurvivorIds?: ReadonlySet<string>;
  pendingVolumeIds?: ReadonlySet<string>;
}

export interface ConflationResult {
  world: WorldData;
  report: {
    resolved: ConflationResolution[];
    unresolved: ConflationCandidate[];
  };
}

interface OverlapMetric {
  a: Building;
  b: Building;
  sameSource: boolean;
  overlapArea: number;
  iou: number;
  coverA: number;
  coverB: number;
  volumesA: readonly BuildingVolume[];
  volumesB: readonly BuildingVolume[];
}

const OVERLAP_AREA_EPSILON = 1e-4;
const VERTICAL_OVERLAP_EPSILON = 1e-4;
const AUTO_MIN_IOU = 0.75;
const AUTO_MIN_COVER = 0.85;

type BuildingVolume = ConflationBuildingVolume;

export { renderedRoofAllowance };

function buildingVolumes(building: Building, syntheticWorld = false): BuildingVolume[] {
  const fallbackBaseY = building.baseElevation ?? 0;
  const elements = building.parts?.length ? building.parts : [building];
  return elements.map((el) => {
    const roofColor = Boolean(el.roofColor ?? building.roofColor);
    const { baseY, topY, heightKnown } = renderedBuildingElementTopElevation(
      el,
      fallbackBaseY,
      Infinity,
      building.roofColor,
      syntheticWorld,
    );
    const roofAllowance = heightKnown
      ? renderedRoofAllowance(el.geometry, el.roofType, el.roofHeight, false, roofColor)
      : 0;
    const eaveY = heightKnown ? topY - roofAllowance : topY;
    const roofPrism = heightKnown
      ? createPitchedRoofPrism(el.geometry, eaveY, el.roofType, el.roofHeight)
      : undefined;
    const hasPitchedRoof =
      heightKnown &&
      (el.roofType === "gabled" || el.roofType === "hipped" || el.roofType === "corrugated") &&
      roofAllowance > 0;
    return {
      geometry: el.geometry,
      bounds: surfaceBounds(el.geometry),
      baseY,
      topY,
      eaveY: roofPrism ? eaveY : topY,
      ...(roofPrism ? { roofPrism } : {}),
      hasPitchedRoof,
    };
  });
}

function verticalRangesOverlap(a: BuildingVolume, b: BuildingVolume): boolean {
  return Math.min(a.topY, b.topY) - Math.max(a.baseY, b.baseY) > VERTICAL_OVERLAP_EPSILON;
}

function bounds2dOverlap(
  a: ReturnType<typeof surfaceBounds>,
  b: ReturnType<typeof surfaceBounds>,
): boolean {
  return (
    a.maxX + EPSILON >= b.minX &&
    b.maxX + EPSILON >= a.minX &&
    a.maxZ + EPSILON >= b.minZ &&
    b.maxZ + EPSILON >= a.minZ
  );
}

function volumeUnionBounds(
  volumes: readonly BuildingVolume[],
  fallback: ReturnType<typeof surfaceBounds>,
) {
  if (volumes.length === 0) return fallback;
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const vol of volumes) {
    if (vol.bounds.minX < minX) minX = vol.bounds.minX;
    if (vol.bounds.minZ < minZ) minZ = vol.bounds.minZ;
    if (vol.bounds.maxX > maxX) maxX = vol.bounds.maxX;
    if (vol.bounds.maxZ > maxZ) maxZ = vol.bounds.maxZ;
  }
  return { minX, minZ, maxX, maxZ };
}

function buildingFootprintArea(volumes: readonly BuildingVolume[]): number {
  return volumes.length === 1
    ? surfaceArea(volumes[0]!.geometry)
    : surfaceUnionArea(volumes.map((vol) => vol.geometry));
}

function volumeBands(vol: BuildingVolume): Array<{ minY: number; maxY: number; isRoof: boolean }> {
  const bands: Array<{ minY: number; maxY: number; isRoof: boolean }> = [];
  if (vol.eaveY > vol.baseY + VERTICAL_OVERLAP_EPSILON) {
    bands.push({ minY: vol.baseY, maxY: vol.eaveY, isRoof: false });
  }
  if (vol.roofPrism && vol.topY > vol.eaveY + VERTICAL_OVERLAP_EPSILON) {
    bands.push({ minY: vol.eaveY, maxY: vol.topY, isRoof: true });
  }
  return bands;
}

function pushOverlappingVolumePairs(
  volA: BuildingVolume,
  volB: BuildingVolume,
  out: Array<readonly [SurfaceGeometry, SurfaceGeometry]>,
): void {
  if (!verticalRangesOverlap(volA, volB) || !bounds2dOverlap(volA.bounds, volB.bounds)) {
    return;
  }
  if (!volA.roofPrism && !volB.roofPrism) {
    out.push([volA.geometry, volB.geometry]);
    return;
  }
  for (const ba of volumeBands(volA)) {
    for (const bb of volumeBands(volB)) {
      const yLo = Math.max(ba.minY, bb.minY);
      const yHi = Math.min(ba.maxY, bb.maxY);
      if (yHi <= yLo + VERTICAL_OVERLAP_EPSILON) continue;
      const geomA = ba.isRoof
        ? pitchedRoofSliceAt(volA.roofPrism!, yLo + VERTICAL_OVERLAP_EPSILON)
        : volA.geometry;
      const geomB = bb.isRoof
        ? pitchedRoofSliceAt(volB.roofPrism!, yLo + VERTICAL_OVERLAP_EPSILON)
        : volB.geometry;
      if (geomA && geomB && bounds2dOverlap(surfaceBounds(geomA), surfaceBounds(geomB))) {
        out.push([geomA, geomB]);
      }
    }
  }
}

function buildingOverlapArea(
  volumesA: readonly BuildingVolume[],
  areaA: number,
  volumesB: readonly BuildingVolume[],
  areaB: number,
): number {
  if (
    volumesA.length === 1 &&
    volumesB.length === 1 &&
    !volumesA[0]!.roofPrism &&
    !volumesB[0]!.roofPrism
  ) {
    const volA = volumesA[0]!;
    const volB = volumesB[0]!;
    if (!verticalRangesOverlap(volA, volB) || !bounds2dOverlap(volA.bounds, volB.bounds)) {
      return 0;
    }
    return surfaceIntersectionArea(volA.geometry, volB.geometry);
  }
  const overlappingPairs: Array<readonly [SurfaceGeometry, SurfaceGeometry]> = [];
  for (const volA of volumesA) {
    for (const volB of volumesB) {
      pushOverlappingVolumePairs(volA, volB, overlappingPairs);
    }
  }
  if (overlappingPairs.length === 0) return 0;
  const overlap =
    overlappingPairs.length === 1
      ? surfaceIntersectionArea(overlappingPairs[0]![0], overlappingPairs[0]![1])
      : surfacePairIntersectionUnionArea(overlappingPairs);
  if (overlap <= OVERLAP_AREA_EPSILON) return 0;
  return Math.min(areaA, areaB, overlap);
}

export function conflationBuildingsOverlap(
  primary: Building,
  duplicate: Building,
  options?: {
    primarySynthetic?: boolean;
    duplicateSynthetic?: boolean;
    resolveBuildingVolumes?: ConflationOptions["resolveBuildingVolumes"];
  },
): boolean {
  if (primary.hidden || duplicate.hidden) return false;
  const resolve = (b: Building, synthetic: boolean) =>
    options?.resolveBuildingVolumes?.(b, synthetic) ?? buildingVolumes(b, synthetic);
  const volumesA = resolve(primary, Boolean(options?.primarySynthetic));
  const volumesB = resolve(duplicate, Boolean(options?.duplicateSynthetic));
  return (
    buildingOverlapArea(
      volumesA,
      buildingFootprintArea(volumesA),
      volumesB,
      buildingFootprintArea(volumesB),
    ) > OVERLAP_AREA_EPSILON
  );
}

function buildingVolumeOverlapMetrics(
  volumesA: readonly BuildingVolume[],
  volumesB: readonly BuildingVolume[],
): { volIou: number; volCoverA: number; volCoverB: number } | null {
  if (
    volumesA.length === 0 ||
    volumesB.length === 0 ||
    volumesA.some((v) => !Number.isFinite(v.topY)) ||
    volumesB.some((v) => !Number.isFinite(v.topY))
  ) {
    return null;
  }
  const breakpoints = [...volumesA, ...volumesB]
    .flatMap((v) => [v.baseY, v.topY])
    .sort((a, b) => a - b);
  const ys: number[] = [];
  for (const y of breakpoints) {
    if (ys.length === 0 || y - ys[ys.length - 1]! > 1e-6) {
      ys.push(y);
    }
  }
  let volA = 0;
  let volB = 0;
  let volInter = 0;
  for (let i = 0; i < ys.length - 1; i += 1) {
    const y0 = ys[i]!;
    const y1 = ys[i + 1]!;
    const dy = y1 - y0;
    if (dy <= VERTICAL_OVERLAP_EPSILON) continue;
    const activeA = volumesA.filter((v) => v.baseY <= y0 + 1e-6 && v.topY >= y1 - 1e-6);
    const activeB = volumesB.filter((v) => v.baseY <= y0 + 1e-6 && v.topY >= y1 - 1e-6);
    if (activeA.length > 0) {
      volA += surfaceUnionArea(activeA.map((v) => v.geometry)) * dy;
    }
    if (activeB.length > 0) {
      volB += surfaceUnionArea(activeB.map((v) => v.geometry)) * dy;
    }
    if (activeA.length > 0 && activeB.length > 0) {
      const pairs: Array<readonly [SurfaceGeometry, SurfaceGeometry]> = [];
      for (const va of activeA) {
        for (const vb of activeB) {
          if (bounds2dOverlap(va.bounds, vb.bounds)) pairs.push([va.geometry, vb.geometry]);
        }
      }
      if (pairs.length > 0) {
        volInter += surfacePairIntersectionUnionArea(pairs) * dy;
      }
    }
  }
  const volUnion = volA + volB - volInter;
  return {
    volIou: volUnion > 0 ? volInter / volUnion : 0,
    volCoverA: volA > 0 ? volInter / volA : 0,
    volCoverB: volB > 0 ? volInter / volB : 0,
  };
}

function canUseFootprintFallback(
  volumesA: readonly BuildingVolume[],
  volumesB: readonly BuildingVolume[],
): boolean {
  if (volumesA.length === 0 || volumesB.length === 0) return false;
  const baseY = volumesA[0]!.baseY;
  return [volumesA, volumesB].every((volumes) => {
    const heightKnown = Number.isFinite(volumes[0]!.topY);
    return volumes.every(
      (volume) =>
        Math.abs(volume.baseY - baseY) <= VERTICAL_OVERLAP_EPSILON &&
        Number.isFinite(volume.topY) === heightKnown,
    );
  });
}

function cloneWorld(world: WorldData) {
  return structuredClone(world) as WorldData;
}

function appendUniqueById<T extends { localId: string }>(
  target: T[],
  incoming: T[],
  featureKind: string,
) {
  const ids = new Set(target.map((item) => item.localId));
  for (const item of incoming) {
    if (ids.has(item.localId)) throw new Error(`CONFLATE_DUPLICATE_${featureKind}_ID`);
    ids.add(item.localId);
    target.push(structuredClone(item) as T);
  }
}

function combinedQuality(qualities: QualityStatus[]): QualityStatus {
  if (qualities.length > 0 && qualities.every((quality) => quality === "synthetic"))
    return "synthetic";
  if (qualities.includes("conflict")) return "conflict";
  if (qualities.includes("unknown")) return "unknown";
  if (qualities.includes("inferred") || qualities.includes("synthetic")) return "inferred";
  if (qualities.includes("source_only")) return "source_only";
  return "verified";
}

export function conflationPairKey(firstId: string, secondId: string) {
  return JSON.stringify(firstId < secondId ? [firstId, secondId] : [secondId, firstId]);
}

export function conflateWorlds(
  worlds: WorldData[],
  rules: ConflationRule[],
  options?: ConflationOptions,
): ConflationResult {
  if (worlds.length === 0) throw new Error("CONFLATE_WORLD_REQUIRED");
  const allSourceBuildings = worlds.flatMap((source, sourceIndex) =>
    source.buildings.map((building) => ({
      sourceIndex,
      building,
      syntheticWorld: Boolean(source.manifest.isSynthetic),
    })),
  );
  const byId = new Map<
    string,
    { sourceIndex: number; building: Building; syntheticWorld: boolean }
  >();
  for (const item of allSourceBuildings) {
    if (byId.has(item.building.localId)) throw new Error("CONFLATE_DUPLICATE_BUILDING_ID");
    byId.set(item.building.localId, item);
  }

  const orderedRules = rules
    .map((rule) => {
      if (
        !rule ||
        typeof rule.primaryBuildingId !== "string" ||
        typeof rule.duplicateBuildingId !== "string" ||
        typeof rule.reason !== "string" ||
        !rule.reason.trim()
      ) {
        throw new Error("CONFLATE_REASON_REQUIRED");
      }
      const action = rule.action === undefined ? "suppress" : rule.action;
      if (action !== "suppress" && action !== "keep-both") {
        throw new Error("CONFLATE_RULE_ACTION_INVALID");
      }
      if (rule.allowNonOverlapping !== undefined && typeof rule.allowNonOverlapping !== "boolean") {
        throw new Error("CONFLATE_RULE_FLAG_INVALID");
      }
      const primary = byId.get(rule.primaryBuildingId);
      const duplicate = byId.get(rule.duplicateBuildingId);
      if (!primary || !duplicate) throw new Error("CONFLATE_RULE_TARGET_NOT_FOUND");
      if (rule.primaryBuildingId === rule.duplicateBuildingId)
        throw new Error("CONFLATE_RULE_SELF_REFERENCE");
      if (primary.sourceIndex > duplicate.sourceIndex) {
        throw new Error("CONFLATE_RULE_SOURCE_ROLE_INVALID");
      }
      return {
        rule,
        action,
        primaryIndex: primary.sourceIndex,
        duplicateIndex: duplicate.sourceIndex,
      };
    })
    .sort(
      (a, b) =>
        a.primaryIndex - b.primaryIndex ||
        a.duplicateIndex - b.duplicateIndex ||
        a.action.localeCompare(b.action) ||
        a.rule.primaryBuildingId.localeCompare(b.rule.primaryBuildingId) ||
        a.rule.duplicateBuildingId.localeCompare(b.rule.duplicateBuildingId),
    );

  const removals = new Set<string>();
  const resolvedPairs = new Set<string>();
  const keepBothRules = new Map<string, { primary: Building; duplicate: Building }>();
  const resolved: ConflationResolution[] = [];
  const suppressedTargets = new Set<string>();
  const protectedManualSurvivors = new Set<string>(options?.protectedSurvivorIds);
  for (const { rule, action } of orderedRules) {
    if (action === "suppress") {
      if (suppressedTargets.has(rule.duplicateBuildingId)) {
        throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
      }
      suppressedTargets.add(rule.duplicateBuildingId);
      protectedManualSurvivors.add(rule.primaryBuildingId);
    } else {
      protectedManualSurvivors.add(rule.primaryBuildingId);
      protectedManualSurvivors.add(rule.duplicateBuildingId);
    }
  }
  const resolveVolumes = (building: Building, syntheticWorld: boolean) =>
    options?.resolveBuildingVolumes?.(building, syntheticWorld) ??
    buildingVolumes(building, syntheticWorld);

  for (const { rule, action } of orderedRules) {
    if (
      suppressedTargets.has(rule.primaryBuildingId) ||
      (action === "suppress" && options?.protectedSurvivorIds?.has(rule.duplicateBuildingId))
    ) {
      throw new Error("CONFLATE_PRIMARY_ALREADY_REMOVED");
    }
    const key = conflationPairKey(rule.primaryBuildingId, rule.duplicateBuildingId);
    if (resolvedPairs.has(key)) {
      throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
    }
    if (action === "suppress") {
      if (removals.has(rule.duplicateBuildingId)) {
        throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
      }
      const primaryEntry = byId.get(rule.primaryBuildingId)!;
      const duplicateEntry = byId.get(rule.duplicateBuildingId)!;
      if (primaryEntry.building.hidden) {
        throw new Error("CONFLATE_HIDDEN_RULE_PRIMARY");
      }
      if (duplicateEntry.building.parts?.length) {
        throw new Error(
          `CONFLATE_SUPPRESSED_BUILDING_HAS_PARTS:${duplicateEntry.building.localId}:${duplicateEntry.building.parts.map((part) => part.localId).join(",")}`,
        );
      }
      if (duplicateEntry.building.hidden) {
        if (rule.allowNonOverlapping !== true) {
          throw new Error("CONFLATE_STALE_SUPPRESS_RULE");
        }
      } else {
        const primaryVolumes = resolveVolumes(primaryEntry.building, primaryEntry.syntheticWorld);
        const duplicateVolumes = resolveVolumes(
          duplicateEntry.building,
          duplicateEntry.syntheticWorld,
        );
        if (
          rule.allowNonOverlapping !== true &&
          buildingOverlapArea(
            primaryVolumes,
            buildingFootprintArea(primaryVolumes),
            duplicateVolumes,
            buildingFootprintArea(duplicateVolumes),
          ) <= OVERLAP_AREA_EPSILON
        ) {
          throw new Error("CONFLATE_STALE_SUPPRESS_RULE");
        }
      }
      removals.add(rule.duplicateBuildingId);
    } else if (suppressedTargets.has(rule.duplicateBuildingId)) {
      throw new Error("CONFLATE_DUPLICATE_RULE_TARGET");
    } else {
      const primary = byId.get(rule.primaryBuildingId)!.building;
      const duplicate = byId.get(rule.duplicateBuildingId)!.building;
      if (primary.hidden || duplicate.hidden) throw new Error("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");
      keepBothRules.set(key, { primary, duplicate });
    }
    resolvedPairs.add(key);
    resolved.push({ ...rule, ...(action !== "suppress" ? { action } : {}) });
  }

  // Evaluate exact ENU rendered-footprint overlaps across visible cross-source and same-source pairs.
  const surviving = allSourceBuildings.filter(
    (item) => !removals.has(item.building.localId) && !item.building.hidden,
  );
  const geomInfo = surviving.map((item) => {
    const volumes = resolveVolumes(item.building, item.syntheticWorld);
    return {
      ...item,
      volumes,
      bounds: volumeUnionBounds(volumes, surfaceBounds(item.building.geometry)),
      area: buildingFootprintArea(volumes),
    };
  });

  const overlaps: OverlapMetric[] = [];
  const crossOverlapPartners = new Map<string, number>();
  const unresolvedSameSourceIds = new Set<string>();
  for (let first = 0; first < geomInfo.length; first += 1) {
    const itemA = geomInfo[first]!;
    for (let second = first + 1; second < geomInfo.length; second += 1) {
      const itemB = geomInfo[second]!;
      if (!bounds2dOverlap(itemA.bounds, itemB.bounds)) {
        continue;
      }
      const overlapArea = buildingOverlapArea(itemA.volumes, itemA.area, itemB.volumes, itemB.area);
      if (overlapArea <= OVERLAP_AREA_EPSILON) continue;
      const union = itemA.area + itemB.area - overlapArea;
      const iou = union > 0 ? overlapArea / union : 0;
      const coverA = itemA.area > 0 ? overlapArea / itemA.area : 0;
      const coverB = itemB.area > 0 ? overlapArea / itemB.area : 0;
      const sameSource =
        itemA.sourceIndex === itemB.sourceIndex ||
        itemA.building.provenance.source === itemB.building.provenance.source;
      const aWins =
        itemA.sourceIndex !== itemB.sourceIndex
          ? itemA.sourceIndex < itemB.sourceIndex
          : itemA.area > itemB.area ||
            (itemA.area === itemB.area && itemA.building.localId < itemB.building.localId);
      const primary = aWins ? itemA : itemB;
      const dup = aWins ? itemB : itemA;
      overlaps.push({
        a: primary.building,
        b: dup.building,
        sameSource,
        overlapArea,
        iou,
        coverA: primary === itemA ? coverA : coverB,
        coverB: primary === itemA ? coverB : coverA,
        volumesA: primary === itemA ? itemA.volumes : itemB.volumes,
        volumesB: primary === itemA ? itemB.volumes : itemA.volumes,
      });
      if (!resolvedPairs.has(conflationPairKey(primary.building.localId, dup.building.localId))) {
        if (sameSource) {
          unresolvedSameSourceIds.add(primary.building.localId);
          unresolvedSameSourceIds.add(dup.building.localId);
        } else {
          crossOverlapPartners.set(
            primary.building.localId,
            (crossOverlapPartners.get(primary.building.localId) ?? 0) + 1,
          );
          crossOverlapPartners.set(
            dup.building.localId,
            (crossOverlapPartners.get(dup.building.localId) ?? 0) + 1,
          );
        }
      }
    }
  }

  const canKeepBoth = options?.canKeepBoth ?? (() => false);
  for (const metric of overlaps) {
    const keepRule = keepBothRules.get(conflationPairKey(metric.a.localId, metric.b.localId));
    if (keepRule && !canKeepBoth(keepRule.primary, keepRule.duplicate)) {
      throw new Error("CONFLATE_KEEP_BOTH_NOT_SEPARABLE");
    }
  }

  if (options?.autoResolveReciprocal) {
    for (const metric of overlaps) {
      if (metric.sameSource || removals.has(metric.a.localId) || removals.has(metric.b.localId)) {
        continue;
      }
      if (
        protectedManualSurvivors.has(metric.b.localId) ||
        options.pendingVolumeIds?.has(metric.a.localId) ||
        options.pendingVolumeIds?.has(metric.b.localId)
      ) {
        continue;
      }
      if (metric.b.parts?.length) continue;
      if (unresolvedSameSourceIds.has(metric.b.localId)) continue;
      const key = conflationPairKey(metric.a.localId, metric.b.localId);
      if (resolvedPairs.has(key)) continue;
      const isUniqueReciprocal =
        crossOverlapPartners.get(metric.a.localId) === 1 &&
        crossOverlapPartners.get(metric.b.localId) === 1;
      if (
        isUniqueReciprocal &&
        metric.iou >= AUTO_MIN_IOU &&
        metric.coverA >= AUTO_MIN_COVER &&
        metric.coverB >= AUTO_MIN_COVER
      ) {
        const hasPitchedRoof =
          metric.volumesA.some((v) => v.hasPitchedRoof) ||
          metric.volumesB.some((v) => v.hasPitchedRoof);
        if (hasPitchedRoof) continue;
        const volMetrics = buildingVolumeOverlapMetrics(metric.volumesA, metric.volumesB);
        if (
          volMetrics === null
            ? !canUseFootprintFallback(metric.volumesA, metric.volumesB)
            : volMetrics.volIou < AUTO_MIN_IOU ||
              volMetrics.volCoverA < AUTO_MIN_COVER ||
              volMetrics.volCoverB < AUTO_MIN_COVER
        ) {
          continue;
        }
        removals.add(metric.b.localId);
        resolved.push({
          primaryBuildingId: metric.a.localId,
          duplicateBuildingId: metric.b.localId,
          reason: "auto-reciprocal-polygon-iou",
        });
        resolvedPairs.add(key);
      }
    }
  }

  const unresolved: ConflationCandidate[] = [];
  for (const metric of overlaps) {
    if (removals.has(metric.a.localId) || removals.has(metric.b.localId)) continue;
    const key = conflationPairKey(metric.a.localId, metric.b.localId);
    if (resolvedPairs.has(key)) continue;
    const partnerCountA = crossOverlapPartners.get(metric.a.localId) ?? 0;
    const partnerCountB = crossOverlapPartners.get(metric.b.localId) ?? 0;
    const reason = metric.sameSource
      ? "same-source-overlap-review"
      : protectedManualSurvivors.has(metric.b.localId)
        ? "manual-survivor-conflict-review"
        : metric.b.parts?.length
          ? "surviving-parts-overlap-review"
          : unresolvedSameSourceIds.has(metric.b.localId)
            ? "same-source-partner-overlap-review"
            : partnerCountA > 1 || partnerCountB > 1
              ? "one-to-many-overlap-review"
              : "partial-or-asymmetric-overlap-review";
    unresolved.push({
      buildingIds: [metric.a.localId, metric.b.localId],
      boundsIou: metric.iou,
      overlapArea: metric.overlapArea,
      coverA: metric.coverA,
      coverB: metric.coverB,
      reason,
    });
  }

  const world = cloneWorld(worlds[0]!);
  world.buildings = world.buildings
    .filter((building) => !removals.has(building.localId))
    .map((building) => structuredClone(building));

  for (let sourceIndex = 1; sourceIndex < worlds.length; sourceIndex += 1) {
    const source = worlds[sourceIndex]!;
    appendUniqueById(
      world.buildings,
      source.buildings.filter((building) => !removals.has(building.localId)),
      "BUILDING",
    );
    appendUniqueById(world.roads, source.roads, "ROAD");
    appendUniqueById(world.lots, source.lots, "LOT");
    world.trees ??= [];
    world.props ??= [];
    appendUniqueById(world.trees, source.trees ?? [], "TREE");
    appendUniqueById(world.props, source.props ?? [], "PROP");
  }

  const sourceMetadata = worlds.flatMap((source) => source.manifest.sources ?? []);
  const sourceNamespaces = new Set<string>();
  for (const source of sourceMetadata) {
    if (sourceNamespaces.has(source.namespace))
      throw new Error("CONFLATE_SOURCE_NAMESPACE_DUPLICATE");
    sourceNamespaces.add(source.namespace);
  }
  const licences = [...new Set(worlds.flatMap((source) => source.manifest.licences))].sort();
  const sourceCount = worlds.reduce(
    (sum, { manifest }) =>
      sum + Math.max(manifest.coverage.sourceCount, manifest.sources?.length ?? 0),
    0,
  );
  const revisionParts = worlds.flatMap(({ manifest }) => {
    const sources = manifest.sources ?? [];
    const contributions = sources.map(({ namespace, revision }: WorldSourceMetadata) => [
      "named",
      namespace,
      revision,
    ]);
    if (sources.length === 0 || sources.length < manifest.coverage.sourceCount) {
      contributions.unshift(["legacy", manifest.datasetRevision]);
    }
    return contributions;
  });
  const ordered = (parts: string[]) => (sourceMetadata.length > 0 ? parts.sort() : parts);
  const readableParts = revisionParts.map(([, ...fields]) => fields.join("@"));
  const revisionLimit = 512;
  let combinedRevision = ordered(readableParts).join("+");
  if (
    combinedRevision.length > revisionLimit ||
    revisionParts.some((part) => part.some((field) => /[+@]/.test(field)))
  ) {
    const identities = revisionParts.map((part) => JSON.stringify(part));
    combinedRevision = sha256(JSON.stringify(ordered(identities)));
  }
  world.manifest = {
    ...world.manifest,
    datasetRevision: worlds.length === 1 ? world.manifest.datasetRevision : combinedRevision,
    isSynthetic: worlds.every((source) => source.manifest.isSynthetic),
    licences,
    ...(sourceMetadata.length > 0 ? { sources: sourceMetadata } : {}),
    coverage: {
      quality: combinedQuality(worlds.map((source) => source.manifest.coverage.quality)),
      sourceCount,
    },
  };

  return { world, report: { resolved, unresolved } };
}
