import type { Provenance } from "./schema";

export type WallHeightStatus = "known" | "inferred" | "synthetic" | "unknown";

export interface WallHeightAssessment {
  status: WallHeightStatus;
  renderedHeight: number;
}

type HeightFeature = {
  wallHeight: number;
  levels?: number | undefined;
  roofHeight?: number | undefined;
  baseElevation?: number | undefined;
  attributes?: Record<string, Provenance> | undefined;
};

function sameHeightSource(wall: Provenance, field: Provenance): boolean {
  return (
    wall.source === field.source &&
    wall.sourceNamespace === field.sourceNamespace &&
    wall.sourceRevision === field.sourceRevision &&
    wall.observedAt === field.observedAt
  );
}

function hasDerivedWallEvidence(feature: HeightFeature, wall: Provenance): boolean {
  const total = feature.attributes?.["height"];
  if (total !== undefined) {
    return (
      (total.quality === "source_only" || total.quality === "verified") &&
      sameHeightSource(wall, total)
    );
  }

  // Earlier imports split a measured height into an inferred roof and its remaining wall.
  const roof = feature.attributes?.["roofHeight"];
  return (
    feature.roofHeight !== undefined && roof?.quality === "inferred" && sameHeightSource(wall, roof)
  );
}

/**
 * A class-prior height without measured height or source levels is not evidence of a real wall.
 * Keep its footprint, but render it flat. Level-derived and explicit user overrides remain visible
 * with their inferred status preserved by the UI.
 */
export function assessWallHeight(
  feature: HeightFeature,
  syntheticWorld: boolean,
): WallHeightAssessment {
  if (syntheticWorld) return { status: "synthetic", renderedHeight: feature.wallHeight };

  const evidence = feature.attributes?.["wallHeight"];
  if (evidence?.quality === "verified" || evidence?.quality === "source_only") {
    return { status: "known", renderedHeight: feature.wallHeight };
  }
  if (
    evidence?.quality === "inferred" &&
    (feature.levels !== undefined ||
      evidence.source === "manual_override" ||
      evidence.source === "open_buildings" ||
      hasDerivedWallEvidence(feature, evidence))
  ) {
    return { status: "inferred", renderedHeight: feature.wallHeight };
  }
  return { status: "unknown", renderedHeight: 0 };
}
