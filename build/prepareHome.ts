import { HOME_NEIGHBORHOOD } from "../src/world/homeNeighborhood";
import { getHomeMassingPlan } from "../src/world/enrichment/homeSurroundings";
import { HOME_ENRICHMENT } from "../src/world/enrichment/homeEnrichment";
import { getHomeUrbanInfillPlan } from "../src/world/enrichment/homeInfill";
import { planMassingFacades } from "../src/world/enrichment/planMassingFacades";
import { planFocalLandmarks } from "../src/world/enrichment/focalLandmarks";
import { alignStreetFacades } from "../src/world/enrichment/streetSetbacks";
import { computeNeighborhoodLayout } from "../src/engine/world/neighborhoodHouses";
import { getCachedRaisedSidewalks } from "../src/engine/world/streetStyling";
import { HOME_TRAFFIC } from "../src/engine/life/homeTraffic";
import { createLifeSimulation } from "../src/engine/life/simulation";
import { planStreetWalk } from "../src/engine/life/streetWalk";
import type { HomeStreets } from "../src/engine/homeStreets";

export function prepareHome(): HomeStreets {
  const massing = getHomeMassingPlan();
  const landmarks = planFocalLandmarks(HOME_NEIGHBORHOOD, massing);
  if (!massing || !landmarks || !HOME_ENRICHMENT) throw new Error("HOME_LAYOUT_REQUIRED");
  const facades = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, massing);
  const infill = getHomeUrbanInfillPlan(massing, facades);
  if (!infill) throw new Error("HOME_INFILL_REQUIRED");
  const sidewalks = getCachedRaisedSidewalks(HOME_NEIGHBORHOOD);
  const houses = computeNeighborhoodLayout(
    HOME_NEIGHBORHOOD,
    massing,
    alignStreetFacades(facades, massing, landmarks.streetMassing),
    infill,
  );
  const laneLayouts = { street: {}, inspection: {} };
  const profile = {
    ...HOME_TRAFFIC,
    laneLayouts,
    streetWalk: planStreetWalk(HOME_NEIGHBORHOOD, landmarks),
  };
  const simulation = createLifeSimulation(HOME_NEIGHBORHOOD, 90421, profile, massing, "high");
  try {
    simulation.warmInspectionRoutes();
    return { massing, facades, infill, sidewalks, laneLayouts, houses };
  } finally {
    simulation.dispose();
  }
}
