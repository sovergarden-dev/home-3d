import { expect, it } from "vitest";
import { buildCollisionBvh } from "@/engine/life/collision";
import { buildLifeGraph } from "@/engine/life/graph";
import { createLifeSimulation } from "@/engine/life/simulation";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { road, world } from "./fixtures/p9-longrun-world";

it("keeps 200-actor updates within the 4ms p95 target", () => {
  const sim = createLifeSimulation(
    world([
      road(
        "long",
        [
          [-1600, 0],
          [1600, 0],
        ],
        9,
      ),
    ]),
    123,
  );
  const samples: number[] = [];
  for (let frame = 0; frame < 600; frame++) {
    const start = performance.now();
    sim.update(1 / 30, { tier: "mid", speed: 1 });
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length * 0.5)]!,
    p95 = samples[Math.floor(samples.length * 0.95)]!;
  console.info(
    `P9 life update performance: actors=${sim.agents.length} frames=600 p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms`,
  );
  expect(sim.agents.length).toBeGreaterThanOrEqual(100);
  expect(p95).toBeLessThanOrEqual(4);
});

it("keeps canonical 300m graph/BVH build and mid-tier simulation ticks within budget", () => {
  const buildStart = performance.now();
  const graph = buildLifeGraph(HOME_NEIGHBORHOOD);
  const bvh = buildCollisionBvh(HOME_NEIGHBORHOOD);
  const buildMs = performance.now() - buildStart;

  const sim = createLifeSimulation(
    HOME_NEIGHBORHOOD,
    90421,
    {
      motorbikeToCarRatio: 6,
      pedestriansPer100m: 3.5,
      coreFocusRadius: 200,
      signalIntersection: { centerX: -17, centerZ: 19, innerRadius: 14 },
    },
    planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!),
  );
  const samples: number[] = [];
  for (let frame = 0; frame < 180; frame++) {
    const start = performance.now();
    sim.update(1 / 30, { tier: "mid", speed: 1 });
    samples.push(performance.now() - start);
  }
  sim.dispose();
  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length * 0.5)]!;
  const p95 = samples[Math.floor(samples.length * 0.95)]!;
  console.info(
    `P9 canonical 300m performance: edges=${graph.edges.length} bvhSegments=${bvh.segmentCount} build=${buildMs.toFixed(2)}ms p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms`,
  );
  expect(graph.edges.length).toBeGreaterThan(0);
  expect(bvh.segmentCount).toBeGreaterThan(3000);
  expect(buildMs).toBeLessThan(250);
  expect(p95).toBeLessThanOrEqual(16);
}, 15_000);
