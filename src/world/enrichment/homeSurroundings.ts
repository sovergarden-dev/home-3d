import { HOME_NEIGHBORHOOD } from "../homeNeighborhood";
import { clearCrossingLandings } from "./boulevard";
import { planFocalLandmarks } from "./focalLandmarks";
import { HOME_ENRICHMENT } from "./homeEnrichment";
import { planMassing, type MassingPlan } from "./planMassing";
import { planSurroundings, type SurroundingsPlan } from "./planSurroundings";
import type { DetailTier } from "./schema";

let massing: MassingPlan | null = null;
const plans: Partial<Record<DetailTier, SurroundingsPlan>> = {};

export function getHomeMassingPlan(prepared?: MassingPlan): MassingPlan | null {
  if (!HOME_ENRICHMENT) return null;
  massing ??= prepared ?? planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT);
  return massing;
}

export function getHomeSurroundingsPlan(tier: DetailTier): SurroundingsPlan | null {
  if (!HOME_ENRICHMENT) return null;
  const existing = plans[tier];
  if (existing) return existing;
  const computed = planSurroundings(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, tier);
  const shop = planFocalLandmarks(HOME_NEIGHBORHOOD, getHomeMassingPlan())?.frontages.loft;
  const fitted = clearCrossingLandings(HOME_NEIGHBORHOOD.roads, computed, shop?.footprint);
  plans[tier] = fitted;
  return fitted;
}
