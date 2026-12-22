import { resolveSidewalkWidths } from "@/engine/world/streetStyling";
import { FOCAL_HOME_ID } from "../homeNeighborhood";
import {
  partitionConvexDomain,
  polygonsOf,
  ringWithoutClosure,
  surfaceCentroid,
} from "../geometry";
import type { Building, PolygonGeometry, Position2, SurfaceGeometry, WorldData } from "../schema";
import { EASTERN_CARRIAGEWAY } from "./boulevard";
import type { MassingPlan, PlannedMassingItem } from "./planMassing";

export const EAST_GLASS_FRONT = "building-focal-north-d017af94";
export const EAST_BANK_FRONT = "building-focal-north-0c10a948";

const storefronts = new Set([
  "building-focal-corner-ne",
  FOCAL_HOME_ID,
  "building-focal-north-orange",
  "building-focal-north-awning",
  EAST_GLASS_FRONT,
  EAST_BANK_FRONT,
]);

const northBlock = new Set([
  "building-osm-300m-primary-way-1493380376-971c464a91",
  "building-osm-300m-primary-way-1493380377-801b27c107",
  "building-osm-300m-primary-way-1493380343-45db09ba78",
  "building-osm-300m-primary-way-1493380347-98de486126",
  "building-osm-300m-primary-way-1493380348-916d176fde",
  "building-osm-300m-primary-way-1493380349-519c71b1fa",
]);

export function planEasternFrontages(world: WorldData, massing: MassingPlan) {
  const road = world.roads.find((r) => r.localId === EASTERN_CARRIAGEWAY)!;
  const start = road.polylineENU[0]!;
  const end = road.polylineENU[1]!;
  const heading = Math.atan2(end[1] - start[1], end[0] - start[0]);
  const ex = Math.cos(heading);
  const ez = Math.sin(heading);
  const curb = road.carriagewayWidth! / 2;
  const trim = 0.3;
  const depth = resolveSidewalkWidths(road).rightMax + trim;
  const setback = ([x, z]: Position2) => (z - start[1]) * ex - (x - start[0]) * ez - curb - depth;
  let south = Infinity;
  let north = -Infinity;

  // Each pinned street edge crosses the setback twice. Keep the party walls and rear edges in place.
  function fit(geometry: SurfaceGeometry): SurfaceGeometry {
    const ring = ringWithoutClosure(polygonsOf(geometry)[0]!.coordinates[0]!);
    const [, retained] = partitionConvexDomain(ring, [setback]);
    if (!retained) return geometry;
    for (const point of retained) {
      if (Math.abs(setback(point)) > 1e-6) continue;
      const along = (point[0] - start[0]) * ex + (point[1] - start[1]) * ez;
      south = Math.min(south, along);
      north = Math.max(north, along);
    }
    return { type: "Polygon", coordinates: [[...retained, retained[0]!]] };
  }

  const easternRow = new Map<string, Building>();
  for (const building of world.buildings) {
    if (!storefronts.has(building.localId)) continue;
    easternRow.set(building.localId, {
      ...building,
      geometry: fit(building.geometry),
      ...(building.parts && {
        parts: building.parts.map((part) => ({ ...part, geometry: fit(part.geometry) })),
      }),
    });
  }
  const easternMassing = new Map<string, PlannedMassingItem>();
  for (const item of massing.items) {
    if (!northBlock.has(item.sourceBuildingId)) continue;
    const footprint = fit(item.footprint);
    easternMassing.set(item.sourceBuildingId, {
      ...item,
      footprint,
      position: surfaceCentroid(footprint),
    });
  }
  const point = (along: number, width: number): Position2 => [
    start[0] + along * ex - (curb + width) * ez,
    start[1] + along * ez + (curb + width) * ex,
  ];
  const first = point(south, 0);
  const pavement: PolygonGeometry = {
    type: "Polygon",
    coordinates: [[first, point(north, 0), point(north, depth), point(south, depth), first]],
  };
  return { easternRow, easternMassing, pavement };
}
