import { HOME_NEIGHBORHOOD } from "../homeNeighborhood";
import { HOME_ENRICHMENT } from "./homeEnrichment";
import type { MassingPlan } from "./planMassing";
import type { MassingFacadePlan } from "./planMassingFacades";
import { planUrbanInfill, type UrbanInfillPlan } from "./planUrbanInfill";

const plans = new WeakMap<MassingPlan, UrbanInfillPlan>();

export function getHomeUrbanInfillPlan(
  massingPlan: MassingPlan | null,
  facadePlan?: MassingFacadePlan | null,
  prepared?: UrbanInfillPlan,
) {
  if (!HOME_ENRICHMENT || !massingPlan) return null;
  let plan = plans.get(massingPlan);
  if (!plan) {
    plan =
      prepared ??
      planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, {
        massingPlan,
        ...(facadePlan ? { facadePlan } : {}),
      });
    plans.set(massingPlan, plan);
  }
  return plan;
}
