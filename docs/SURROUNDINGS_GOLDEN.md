# Surroundings goldens (PR-2 & PR #54)

`src/test/surroundings-plan.test.ts` pins the SHA-256 of `JSON.stringify(planSurroundings(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, tier))` for each tier, on the fixed home neighbourhood (`778326b8…975a`, `138` OSM roads and `742` footprints out to `300 m` combining `307` OSM, `6` Overture `2026-11-18.0`, `414` Overture/Google Open Buildings `2026-11-18.0`, and `15` focal-block buildings) and the committed layer `src/world/data/homeNeighborhood.enrichment.json` (layer revision `osm-surroundings-2026-11-13`, `midFactor = 0.25`, generator seed `20261113`).

| Tier | Trees | Props | SHA-256                                                            |
| ---- | ----: | ----: | ------------------------------------------------------------------ |
| low  |   150 |    80 | `5ed4c1dc0e12d4d4b6d06f93bdf6bbd1052c049867bccbc11a3b5a338b6123ce` |
| mid  |   240 |   200 | `d8e51c1dba6c0e990287ce00a3f30d81bd661086d5df83c82c3a40cd828be12f` |
| high |   240 |   333 | `807186274079c103bc3819f9880f5d31d80ba6e3edd6bc8cb3e02d9244aebb33` |

Composition (mid): 239 procedural + 1 OSM tree, 200 props (`mid` and `high` share `240` trees because all 240 road-clear candidates fit under the `mid` cap of 400).

_(Updated 2026-12-02 in PR #54 after offline rebuild of `homeNeighborhood.json` out to the 300 m ENU disk from pinned OSM + Overture + Open Buildings inputs while keeping `building-focal-home` #58 and all 15 focal survey buildings unchanged.)_

## What changes a golden

Any of these changes the hashes and must be an explicit, reviewed update of this file and the test literals, never a silent regeneration:

- the generator code in `src/world/enrichment/planSurroundings.ts` (spacing, offsets, rejection rules, PRNG keys, tier caps in `src/world/enrichment/schema.ts`);
- `generator` parameters or `pointFacts` in the layer file;
- re-running `scripts/osm-surroundings-snapshot.ts` (the OSM `sourceRevision` is part of each fact's provenance);
- the canonical package (requires an approved, coordinated G1 repin following the complete offline rebuild and pin checklist in [`docs/ATTRIBUTION.md`](./ATTRIBUTION.md) alongside every golden table here, while keeping `building-focal-home` #58 byte-identical).

The same test also checks that the plan is identical across repeated runs and under shuffled road/building order, and that `low ⊆ mid ⊆ high`.

## What it does not guard

Surroundings are decoration only. They are not colliders and are never passed to `buildPovRoute` or to life solids, so the POV route golden in `docs/POV_ROUTE_GOLDEN.md` is unaffected by construction (and is still asserted by `p9-pov-route-golden.test.ts`).

## Estimated building massing golden (PR-3)

`src/test/planMassing.test.ts` pins the canonical-JSON SHA-256 of `planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT)` on the canonical neighborhood package (`778326b8…975a`) and enrichment layer (seed `20261113`, `floorHeight = 3.3`, `levelsWeights = [3, 4, 2, 1]`, `roofWeights = { corrugated: 4, flat: 3, terrace_tum: 3 }`, `homeExclusionRadius = 12`, `homeDominanceRadius = 30`, `homeMaxNeighbourLevels = 3`):

| Plan          | Items | Skipped (known / sourced heights) | SHA-256                                                            |
| ------------- | ----: | --------------------------------: | ------------------------------------------------------------------ |
| `planMassing` |   727 |                                15 | `0a3f26c4630a986fac6ab890be53a8901e0fb0b7cb3dae99847590fdaeb4e6ad` |

Skipped set (`15` buildings): `15` owner-authorized focal-block buildings (`source: "survey"`, verified heights/parts). Every estimated item (`727`) carries `origin: "estimated_procedural"` and is inset `0.08 m` inside its footprint so party-wall neighbours neither intersect nor z-fight (`0` overlaps across all `742` buildings).

## Procedural street styling & raised sidewalks goldens (PR-5 & PR #54)

`src/test/worldMesh.test.ts` pins the `JSON.stringify` SHA-256 of `planProceduralStreetTrim(HOME_NEIGHBORHOOD)` and `planRaisedSidewalks(HOME_NEIGHBORHOOD)` on the committed world (`138` OSM roads, `742` building footprints):

| Plan                       | Lane-marking quads | Alley-trim quads | Raised sidewalk runs | SHA-256                                                            |
| -------------------------- | -----------------: | ---------------: | -------------------: | ------------------------------------------------------------------ |
| `planProceduralStreetTrim` |               1102 |               83 |                    — | `2be6fda7293d9f6e0eab2a9ee34019de3671f8c05d40ecdf05b9de5daeda1969` |
| `planRaisedSidewalks`      |                  — |                — |                  404 | `cdc3a7d839f972d5deb7a9ec619bb1edc06ca9ad2c5968db9db471c557ee33c4` |

Carriageway style classes across the 138 canonical roads (`surface: "unknown"`): 35 `primary_asphalt`, 26 `secondary_asphalt`, 20 `residential_asphalt` (11 `residential` + 9 `unknown`), 39 `service_pavement`, 18 `alley_concrete`. Every procedural trim quad (`1185` total) renders in `street-trim:instanced` (`receiveShadow = false`, non-pickable), while surface sidewalks unify into `raised-sidewalks:source` (`origin: "source"`, stays visible under `setConfidenceVisible(true)`) and `raised-sidewalks:mesh` (`origin: "estimated_procedural"`, hidden under `setConfidenceVisible(true)`, `1` mesh on `HOME_NEIGHBORHOOD`) with `+0.140 m` top rise, `0.18 m` curb band inside width, hard-edge outward normals, `0.6 m` flush crossing ramps, full curb-to-back clearance, and zero building overlaps.

## Procedural massing facades golden (PR-6)

`src/test/planMassing.test.ts` pins the canonical-JSON SHA-256 of `planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT))` (`balconyProbability = 0.6`, `shopProbabilityOnPrimary = 0.5`, `floorHeight = 3.3`):

| Plan                 | Balcony buildings | Primary-road shop buildings | Box instances | SHA-256                                                            |
| -------------------- | ----------------: | --------------------------: | ------------: | ------------------------------------------------------------------ |
| `planMassingFacades` |               171 |                          20 |           600 | `26902ea95bab5efc536c9c78cb15bf9d1bc0432360a6e84b310cbdf125fdc4c2` |

Rendered in a single `InstancedMesh` (`estimated-facades:instanced`, `castShadow = false`, `receiveShadow = false`, no-op `raycast`, `0` neighbor building overlaps across all `742` buildings, hidden under `setConfidenceVisible(true)`).

## Procedural urban infill golden (PR #54)

`src/test/planUrbanInfill.test.ts` pins the canonical-JSON SHA-256 of `planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT)` (`algoVersion = "v1"`, `280 m` max disk, widths `4–5.5 m`, depths `12–16 m`, `2–4` floors at `3.2 m/floor`):

| Plan              | Items | Sectors (`NW_cvl / SW_cvl / NW_out / SW_out / NE_out / SE_out`) | SHA-256                                                            |
| ----------------- | ----: | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `planUrbanInfill` |   148 | `25 / 40 / 17 / 15 / 19 / 32`                                   | `cc069f2708dbe25a413d7b2ffd022ae922f93b213bb83d8ba6e955a4d2912c0e` |

Rendered exclusively as visual background scenery (`origin: "estimated_infill"`, never passed to `planMassing`, non-pickable, `<= 2` `InstancedMesh` batches, hidden under `setConfidenceVisible(true)`).
