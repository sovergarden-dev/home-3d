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
      (feature.roofHeight !== undefined &&
        feature.attributes?.["roofHeight"] !== undefined &&
        feature.attributes["roofHeight"].quality !== "unknown") ||
      (feature.attributes?.["baseElevation"] !== undefined &&
        feature.attributes["baseElevation"].quality !== "unknown") ||
      evidence.source === "manual_override" ||
      evidence.source === "open_buildings")
  ) {
    return { status: "inferred", renderedHeight: feature.wallHeight };
  }
  return { status: "unknown", renderedHeight: 0 };
}
