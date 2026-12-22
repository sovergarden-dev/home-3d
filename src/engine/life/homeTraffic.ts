import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { HOME_SIGNAL_INTERSECTION } from "./routing";
import type { LifeGenerationProfile } from "./simulation";

export const HOME_TRAFFIC: LifeGenerationProfile = {
  motorbikeToCarRatio: 6,
  pedestriansPer100m: HOME_ENRICHMENT?.generator?.life?.pedestriansPer100m ?? 3.5,
  coreFocusRadius: 200,
  signalIntersection: HOME_SIGNAL_INTERSECTION,
};
