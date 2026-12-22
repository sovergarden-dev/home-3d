import type { LifeGenerationProfile } from "./life/simulation";
import type { RaisedSidewalkPlan } from "./world/streetStyling";
import type { PackedNeighborhoodLayout } from "./world/neighborhoodHouses";
import type { MassingPlan } from "@/world/enrichment/planMassing";
import type { MassingFacadePlan } from "@/world/enrichment/planMassingFacades";
import type { UrbanInfillPlan } from "@/world/enrichment/planUrbanInfill";

export interface HomeStreets {
  houses: PackedNeighborhoodLayout;
  massing: MassingPlan;
  facades: MassingFacadePlan;
  infill: UrbanInfillPlan;
  sidewalks: RaisedSidewalkPlan;
  laneLayouts: NonNullable<LifeGenerationProfile["laneLayouts"]>;
}

let loaded: HomeStreets | null = null;
const WORKER_TIMEOUT_MS = 500;

function canPreloadStreets() {
  if (navigator.serviceWorker?.controller) return true;
  if (!window.matchMedia("(pointer: coarse)").matches) return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return false;

  // Estimate the cost of the compressed worker from a real, uncached shell transfer.
  const assetRoot = location.origin + "/assets/";
  const workerBytes = 1_200_000;
  return performance.getEntriesByType("resource").some((entry) => {
    const resource = entry as PerformanceResourceTiming;
    return (
      resource.name.startsWith(assetRoot) &&
      resource.name.endsWith(".js") &&
      resource.transferSize > 0 &&
      resource.encodedBodySize >= 64 * 1024 &&
      resource.duration > 0 &&
      resource.encodedBodySize / resource.duration >= workerBytes / WORKER_TIMEOUT_MS
    );
  });
}

export function loadHomeStreets(signal: AbortSignal) {
  if (
    !import.meta.env.PROD ||
    window.top !== window ||
    typeof DecompressionStream === "undefined" ||
    signal.aborted
  )
    return null;
  if (loaded) return loaded;
  if (!canPreloadStreets()) return null;
  return new Promise<HomeStreets | null>((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./homeStreets.worker.ts", import.meta.url), { type: "module" });
    } catch {
      resolve(null);
      return;
    }
    const finish = (plan: HomeStreets | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      worker.terminate();
      if (plan) loaded = plan;
      resolve(plan);
    };
    const cancel = () => finish(null);
    const timer = window.setTimeout(cancel, WORKER_TIMEOUT_MS);
    signal.addEventListener("abort", cancel, { once: true });
    worker.onmessage = (event: MessageEvent<HomeStreets | null>) => finish(event.data);
    worker.onmessageerror = cancel;
    worker.onerror = (event) => {
      event.preventDefault();
      cancel();
    };
  });
}
