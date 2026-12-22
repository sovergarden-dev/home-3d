import { polygonsOf, surfaceBounds } from "@/world/geometry";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import type { Building, PolygonGeometry, Position2, RoadSegment, WorldData } from "@/world/schema";
import { computeInfillFrame, type PlannedInfillBuilding } from "./planUrbanInfill";
import { getHomeUrbanInfillPlan } from "./homeInfill";
import type { MassingPlan } from "./planMassing";
import { planBoulevard, planSouthMedian } from "./boulevard";
import { planIntersectionInfill } from "./intersectionInfill";
import { planEasternFrontages } from "./frontageAlignment";
import { planStreetSetbacks } from "./streetSetbacks";

const SHOP_ROW = "building-osm-300m-primary-way-1587327901-088235559b";
const NORTH_WALL =
  "building-overture-2026-11-18-open-buildin-46a48dcd-d7f8f94e-213e-45d0-9614-d5edd8ae86fc";
const RESTAURANT = "building-focal-corner-sw";
export const YARD_FRONTAGES: ReadonlySet<string> = new Set([
  "building-focal-south-2ce8d238",
  "building-focal-south-838e6ff5",
]);
export const THEATRE_ID = "illustration-dai-quang";
export const SIGNAL_BASE_WIDTH = 0.42;
export const JUNCTION_SIGNALS = [
  { x: -3.5, z: 13.2, armX: 0, armZ: 1 },
  { x: 0.7, z: 24.9, armX: -1, armZ: 0 },
  { x: -32.3, z: 14.4, armX: 1, armZ: 0 },
  { x: -33.2, z: 25.1, armX: 0, armZ: -1 },
] as const;

function wing(x: number, z: number, width: number, depth: number, height: number) {
  const west = x - width / 2;
  const east = x + width / 2;
  const north = z - depth / 2;
  const south = z + depth / 2;
  const footprint: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        [west, north],
        [east, north],
        [east, south],
        [west, south],
        [west, north],
      ],
    ],
  };
  return { x, z, width, depth, height, footprint };
}

// Pin the existing v1 illustration to its carriageway, independently of slot acceptance and order.
function theatrePortal(road: RoadSegment) {
  const start = road.polylineENU[8]!;
  const end = road.polylineENU[9]!;
  const heading = Math.atan2(end[1] - start[1], end[0] - start[0]);
  const along = 58.935;
  const width = 5.41;
  const depth = 14.09;
  const inset = road.carriagewayWidth! / 2 + 2.05 + depth / 2;
  const round = (value: number) => Math.round(value * 1000) / 1000;
  const center: Position2 = [
    round(start[0] + along * Math.cos(heading) - inset * Math.sin(heading)),
    round(start[1] + along * Math.sin(heading) + inset * Math.cos(heading)),
  ];
  const angle = round(heading);
  const frame = computeInfillFrame(center, angle, width, depth, 1);
  const trimDepth = 0.23;
  const clearance = computeInfillFrame(
    [center[0] + (frame.ox * trimDepth) / 2, center[1] + (frame.oz * trimDepth) / 2],
    angle,
    width,
    depth + trimDepth,
    1,
  );
  return {
    roadId: road.localId,
    center,
    width,
    depth,
    height: 6.4,
    trimDepth,
    geometry: frame.shellPoly,
    footprint: clearance.shellPoly,
    facadeFrontCenter: frame.frontCenter,
    matches(item: PlannedInfillBuilding) {
      return (
        item.roadId === road.localId &&
        item.center[0] === center[0] &&
        item.center[1] === center[1] &&
        item.width === width &&
        item.depth === depth &&
        item.angle === angle
      );
    },
  };
}

export function cornerArc(
  x: number,
  z: number,
  heading: number,
  side: -1 | 1,
  radius: number,
  projection = 0.97,
) {
  const inset = radius - projection;
  const nx = Math.cos(heading);
  const nz = Math.sin(heading);
  const cx = x - inset * (nx - side * nz);
  const cz = z - inset * (nz + side * nx);
  const panels = 8;
  const step = Math.PI / (2 * panels);
  return { cx, cz, heading, side, radius, inset, panels, step };
}

function planBankCorner(bank: Building) {
  const edge = polygonsOf(bank.geometry)[0]!.coordinates[0]!;
  const a = edge[3]!;
  const b = edge[4]!;
  const heading = Math.atan2(a[0] - b[0], b[1] - a[1]);
  const canopy = cornerArc(b[0], b[1], heading, 1, 2.82);
  const arc = cornerArc(b[0], b[1], heading, 1, 0.62, 0.2);
  const extent = arc.radius / Math.cos(arc.step / 2);
  const center: Position2 = [arc.cx, arc.cz];
  const ring = [center];
  for (let i = 0; i <= arc.panels; i++) {
    const angle = heading + i * arc.step;
    ring.push([arc.cx + extent * Math.cos(angle), arc.cz + extent * Math.sin(angle)]);
  }
  ring.push(center);
  const footprint: PolygonGeometry = { type: "Polygon", coordinates: [ring] };
  return { ...canopy, footprint, plinth: arc };
}

// OSM ways 1491399184 and 1587327901 share the first edge of the row, before massing inset.
function planBankWing(bank: Building, row: Building) {
  const shared = polygonsOf(row.geometry)[0]!.coordinates[0]!;
  const outline = polygonsOf(bank.geometry)[0]!.coordinates[0]!;
  const north = shared[0]!;
  const south = shared[1]!;
  const recess = outline[1]!;
  const west = outline[2]!;
  const east = outline[3]!;
  const dx = east[0] - west[0];
  const dz = east[1] - west[1];
  const rear: Position2 = [north[0] + dx, north[1] + dz];
  const joint: Position2 = [west[0] + dx * 0.8, west[1] + dz * 0.8];
  const footprint: PolygonGeometry = {
    type: "Polygon",
    coordinates: [[north, rear, joint, west, recess, south, north]],
  };
  const levels = bank.levels! - 1;
  const height = (bank.wallHeight / bank.levels!) * levels;
  return { bank, footprint, height, levels };
}

function buildLandmarks(world: WorldData, massing: MassingPlan) {
  const eastern = planEasternFrontages(world, massing);
  const { streetBuildings, streetMassing, paving, fitPolygon } = planStreetSetbacks(
    world,
    massing,
    eastern,
    SHOP_ROW,
  );
  const baseRow =
    streetMassing.get(SHOP_ROW) ?? massing.items.find((item) => item.sourceBuildingId === SHOP_ROW);
  const north = world.buildings.find((b) => b.localId === NORTH_WALL && !b.hidden);
  const restaurant = world.buildings.find((b) => b.localId === RESTAURANT && !b.hidden);
  const corner = streetBuildings.get(RESTAURANT) ?? restaurant;
  if (!baseRow || !north || !restaurant || !corner?.levels) return null;
  const bank = streetBuildings.get("building-focal-corner-nw")!;
  const shops = world.buildings.find((b) => b.localId === SHOP_ROW)!;
  const storey = baseRow.wallHeight / baseRow.levels;
  const row = { ...baseRow, levels: 2, wallHeight: 2 * storey };

  const frontage = surfaceBounds(row.footprint);
  const back = surfaceBounds(north.geometry).maxZ;
  const span = frontage.minZ - back;
  const axis = (frontage.minZ + back) / 2;
  const shopCount = Math.round((frontage.maxX - frontage.minX) / 4.6);
  const center = (frontage.minX + frontage.maxX) / 2;
  const hall = wing(center, axis, (frontage.maxX - frontage.minX) * 0.56, span * 0.68, 7.6);
  const hallEnd = center + hall.width / 2;
  const lobbyEnd = frontage.maxX + 3;
  const lobby = wing((hallEnd + lobbyEnd) / 2, axis + 2, lobbyEnd - hallEnd, 4.2, 4.5);
  const serviceDepth = 3.3;
  const service = wing(
    center,
    axis + (hall.depth + serviceDepth) / 2,
    hall.width * 0.8,
    serviceDepth,
    3.8,
  );
  const vaultRise = hall.depth * 0.15;
  const levels = 10;
  const floorHeight = corner.wallHeight / corner.levels;
  const base = corner.baseElevation ?? 0;
  const top = base + levels * floorHeight;
  const tower = {
    corner,
    levels,
    selection: {
      featureId: corner.localId,
      featureType: "building",
      estimatedOrigin: "estimated_procedural",
      estimatedLevels: levels,
      estimatedWallHeight: top - base,
      estimatedRoofType: "terrace_tum",
      confidence: "inferred",
    } as const,
    sourceLevels: corner.levels,
    floorHeight,
    start: base + corner.wallHeight + (corner.roofColor ? 0.16 : 0),
    top,
    roofTop: top + 3,
  };
  const boulevard = planBoulevard(world.roads);
  const northeast = world.buildings.find(
    (building) => building.localId === "building-focal-corner-ne",
  )!;
  const kiosk = streetBuildings
    .get(northeast.localId)!
    .parts!.find((part) => part.localId === "building-focal-corner-ne-shop")!;
  const yard = streetBuildings
    .get(northeast.localId)!
    .parts!.find((part) => part.localId === "building-focal-corner-ne-yard")!;
  // Keep the original survey separate for confidence inspection.
  const streetWorld: WorldData = {
    ...world,
    buildings: world.buildings.map((source) => {
      const aligned = streetBuildings.get(source.localId);
      if (aligned) return aligned;
      const mass = streetMassing.get(source.localId);
      return mass ? { ...source, geometry: mass.footprint } : source;
    }),
  };
  return {
    ...eastern,
    streetWorld,
    streetMassing,
    streetBuildings,
    paving,
    row,
    bankWing: planBankWing(bank, shops),
    frontages: planIntersectionInfill(world, shops, bank, restaurant, storey, fitPolygon),
    bankCorner: planBankCorner(bank),
    shopCount,
    hall,
    lobby,
    service,
    vaultRise,
    tower,
    boulevard,
    median: planSouthMedian(world.roads),
    portal: theatrePortal(world.roads.find((road) => road.localId === boulevard[0]!.sideRoadId)!),
    northeast,
    kiosk,
    yard,
    yardFrontages: YARD_FRONTAGES,
  };
}

export type FocalLandmarks = NonNullable<ReturnType<typeof buildLandmarks>>;

const plans = new WeakMap<MassingPlan, FocalLandmarks>();

export function planFocalLandmarks(world: WorldData, massing?: MassingPlan | null) {
  if (!massing || world !== HOME_NEIGHBORHOOD) return null;
  const cached = plans.get(massing);
  if (cached) return cached;
  const plan = buildLandmarks(world, massing);
  if (plan) plans.set(massing, plan);
  return plan;
}

export function estimatedStreetSolids(world: WorldData, massing?: MassingPlan | null) {
  const plan = planFocalLandmarks(world, massing);
  if (!plan || !massing) return [];
  const { hall, lobby, service, portal, vaultRise, boulevard, tower, bankWing, row } = plan;
  const solids = [
    { footprint: plan.bankCorner.footprint, minY: 0, maxY: bankWing.bank.wallHeight },
    { footprint: bankWing.footprint, minY: 0, maxY: bankWing.height },
    ...plan.frontages.shells,
    ...plan.median.beds,
    { footprint: row.footprint, minY: row.wallHeight / row.levels, maxY: row.wallHeight },
    { footprint: hall.footprint, minY: 0, maxY: hall.height + vaultRise + 0.65 },
    { footprint: lobby.footprint, minY: 0, maxY: lobby.height + 0.22 },
    { footprint: service.footprint, minY: 0, maxY: service.height + 0.22 },
    { footprint: portal.footprint, minY: 0, maxY: portal.height },
    { footprint: tower.corner.geometry, minY: tower.start, maxY: tower.roofTop },
  ];
  for (const { x, z } of JUNCTION_SIGNALS) {
    const base = wing(x, z, SIGNAL_BASE_WIDTH, SIGNAL_BASE_WIDTH, 5.6);
    solids.push({ footprint: base.footprint, minY: 0, maxY: base.height });
  }
  for (const island of boulevard) {
    for (const footprint of island.obstacles) solids.push({ footprint, minY: 0, maxY: 3 });
  }
  for (const item of getHomeUrbanInfillPlan(massing)?.items ?? []) {
    if (!portal.matches(item))
      solids.push({ footprint: item.geometry, minY: 0, maxY: item.heightMetres });
  }
  return solids;
}
