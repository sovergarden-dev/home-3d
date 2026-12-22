import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { pointInPolygon } from "@/world/geometry";
import type { PolygonGeometry, Position2, RoadClass, RoadSegment, WorldData } from "@/world/schema";
import type { SurroundingsPlan } from "./planSurroundings";

export const CENTRAL_CARRIAGEWAY = "road-osm-300m-primary-way-1539068826-4fcded68d1";
export const NORTH_CROSSING = "road-osm-300m-primary-way-723180040-4af1651a39";
const SOUTH_CROSSING = "road-osm-300m-primary-way-716738900-26a3e409fd";
const FAR_SOUTH_CROSSING = "road-osm-300m-primary-way-716735608-aea36c5654";
export const SOUTHERN_FOOTWAYS: ReadonlySet<string> = new Set([SOUTH_CROSSING, FAR_SOUTH_CROSSING]);
const WEST_ARM = "road-osm-300m-primary-way-706575585-0162a47d57";
export const EAST_ARM = "road-osm-300m-primary-way-720034787-5f2878ec44";
export const NORTHEAST_APPROACH = "road-osm-300m-primary-way-1486203687-e187516186";
export const EASTERN_CARRIAGEWAY = "road-osm-300m-primary-way-466671836-ff4216d06e";
export const NORTHWEST_APPROACH = "road-osm-300m-primary-way-326848001-b1ab121f47";
export const SOUTHWEST_APPROACH = "road-osm-300m-primary-way-466671834-d059a29bb9";
export const SOUTHEAST_APPROACH = "road-osm-300m-primary-way-32575864-1047ada6fe";
export const COURT_SHOP_ID = `infill-v1-${WEST_ARM}-s1-R-6`;
const NORTH_EXTENSION = "road-osm-300m-primary-way-466671837-35de416ee8";
const CENTRAL_LINKS = [
  "road-osm-300m-primary-way-722622674-a77fde5389",
  "road-osm-300m-primary-way-722622675-f090e1d84a",
] as const;
export const CAR_AND_BUS_ROADS: ReadonlySet<string> = new Set([
  CENTRAL_CARRIAGEWAY,
  NORTH_EXTENSION,
]);
export const MOTORBIKE_RESTRICTED_LINKS: ReadonlySet<string> = new Set(CENTRAL_LINKS);
const SINGLE_LANE_ROADS = [NORTHWEST_APPROACH, EASTERN_CARRIAGEWAY];
// G1 normalizes carriageway widths. Keep the lane counts from the corresponding OSM ways.
export const JUNCTION_LANES: ReadonlyMap<string, 1 | 2 | 3> = new Map([
  [SINGLE_LANE_ROADS[0]!, 1],
  [SINGLE_LANE_ROADS[1]!, 1],
  [CENTRAL_CARRIAGEWAY, 2],
  [NORTH_EXTENSION, 2],
  [CENTRAL_LINKS[0], 1],
  [CENTRAL_LINKS[1], 1],
  [NORTHEAST_APPROACH, 1],
  [SOUTHWEST_APPROACH, 2],
  [SOUTHEAST_APPROACH, 3],
  [WEST_ARM, 2],
  [EAST_ARM, 3],
]);
// All 18 G1 alley records correspond to footways. Other packages can have drivable alleys.
export function isHomeFootway(world: WorldData | undefined, roadClass: RoadClass) {
  return world === HOME_NEIGHBORHOOD && roadClass === "alley";
}

// G1's paved strips overlap across the median. Only motorbikes use the outer lane beside the southeast waiting line.
export function junctionTrafficRoads(world: WorldData): RoadSegment[] {
  return world.roads
    .filter((road) => !isHomeFootway(world, road.roadClass))
    .map((road) => {
      const lanes = JUNCTION_LANES.get(road.localId);
      const width = road.carriagewayWidth;
      if (!lanes || !width) return road;
      const outerOffset = (width * (lanes - 1)) / (2 * lanes);
      const margin = road.localId === SOUTHEAST_APPROACH ? 1.3 : 1.5;
      return { ...road, carriagewayWidth: Math.min(width, 2 * (outerOffset + margin)) };
    });
}

export const PLATFORM_HALF_WIDTH = 2.7;
export const BED_HALF_WIDTH = 1;
export const SHELTER = {
  deck: 0.19,
  bench: { center: -0.69, width: 3.04, back: -0.73, front: -0.13 },
  board: { center: 1.56, width: 1.39, back: -0.94, front: -0.61 },
  post: { offset: 2.34, width: 0.34, back: -0.99, front: -0.61 },
  rail: { width: 4.65, back: -0.84, front: -0.75 },
} as const;

interface IslandFrame {
  midX: number;
  midZ: number;
  ex: number;
  ez: number;
  nx: number;
  nz: number;
}

export function junctionCrossings(roads: readonly RoadSegment[]) {
  const path = (id: string) => roads.find((road) => road.localId === id)!.polylineENU;
  const west = path(WEST_ARM);
  const east = path(EAST_ARM);
  return {
    north: path(NORTH_CROSSING),
    south: path(SOUTH_CROSSING),
    farSouth: path(FAR_SOUTH_CROSSING),
    approaches: [
      [west[0]!, west[1]!],
      [east.at(-1)!, east.at(-2)!],
    ] as const,
  };
}

export function clearCrossingLandings(
  roads: readonly RoadSegment[],
  plan: SurroundingsPlan,
  shop?: PolygonGeometry,
): SurroundingsPlan {
  const { south, farSouth, approaches } = junctionCrossings(roads);
  const [inside, outside] = approaches[0];
  const dx = outside[0] - inside[0];
  const dz = outside[1] - inside[1];
  const length = Math.hypot(dx, dz);
  const alongX = dx / length;
  const alongZ = dz / length;
  const rack = shop
    ? plan.props
        .filter(
          (item) =>
            item.kind === "parked_motorbike" &&
            item.origin === "estimated_procedural" &&
            pointInPolygon(item.position, shop, 0.32),
        )
        .sort(
          (a, b) =>
            (b.position[0] - a.position[0]) * alongX + (b.position[1] - a.position[1]) * alongZ,
        )
    : [];
  // The two footways are digitised in opposite directions. Use the same east-to-west frame.
  const crossings = [south, farSouth].map((path) => {
    const [east, west] = path[0]![0] > path[1]![0] ? [path[0]!, path[1]!] : [path[1]!, path[0]!];
    const length = Math.hypot(west[0] - east[0], west[1] - east[1]);
    return { east, length, ux: (west[0] - east[0]) / length, uz: (west[1] - east[1]) / length };
  });
  function place<T extends SurroundingsPlan["trees"][number] | SurroundingsPlan["props"][number]>(
    item: T,
  ): T {
    if (item.origin !== "estimated_procedural") return item;
    const [x, z] = item.position;
    if ("kind" in item && item.kind === "parked_motorbike") {
      const slot = rack.indexOf(item);
      if (slot !== -1) {
        const [startX, startZ] = rack[0]!.position;
        const along = 0.42 - 0.74 * slot;
        return {
          ...item,
          position: [
            startX + alongX * along - alongZ * 0.05,
            startZ + alongZ * along + alongX * 0.05,
          ],
        };
      }
    }
    for (const { east, length, ux, uz } of crossings) {
      const along = (x - east[0]) * ux + (z - east[1]) * uz;
      const side = (x - east[0]) * uz - (z - east[1]) * ux;
      const onMedian = Math.abs(along - length / 2) < 4;
      const edge = Math.max(-along, along - length);
      if (!onMedian && (edge < 6 || edge > 8)) continue;
      const tree = "archetype" in item;
      if (Math.abs(side) > (onMedian && tree ? 4.5 : 2.6)) continue;
      let shift = 4;
      if (onMedian) shift = (side < 0 ? -1 : 1) * (tree ? 4 : 2.5);
      else if ("kind" in item && item.kind === "electric_pole") shift = 1.75;
      let inset = 0;
      if (tree && onMedian) inset = length / 2 - along;
      else if (tree && along < 0) inset = 0.35;
      const position: Position2 = [x + shift * uz + inset * ux, z - shift * ux + inset * uz];
      return { ...item, position };
    }
    return item;
  }
  return { ...plan, trees: plan.trees.map(place), props: plan.props.map(place) };
}

// The two OSM platforms face opposite carriageways. Their positions along the pinned road are approximate.
export function planBoulevard(roads: readonly RoadSegment[]) {
  const road = roads.find((item) => item.localId === CENTRAL_CARRIAGEWAY)!;
  const a = road.polylineENU[1]!;
  const b = road.polylineENU[2]!;
  const span = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ex = (b[0] - a[0]) / span;
  const ez = (b[1] - a[1]) / span;
  const half = road.carriagewayWidth! / 2;
  const clearance = half * 1.7;
  const length = span - clearance * 2;
  const width = 2.6;
  return ([-1, 1] as const).map((side, index) => {
    const nx = -ez * side;
    const nz = ex * side;
    const midX = (a[0] + b[0]) / 2 + nx * half;
    const midZ = (a[1] + b[1]) / 2 + nz * half;
    const stop = side === -1 ? 0 : -span / 8;
    const face = { midX, midZ, ex, ez, nx, nz, yaw: Math.atan2(nx, nz), length };
    const beds = [
      { start: -length / 2 + 0.85, end: stop - 5 },
      { start: stop + 5, end: length / 2 - 0.85 },
    ];
    const obstacles = beds.map(({ start, end }) =>
      islandFootprint(face, start, end, -BED_HALF_WIDTH, BED_HALF_WIDTH),
    );
    const { bench, board, post, rail } = SHELTER;
    for (const part of [
      bench,
      board,
      { ...rail, center: 0 },
      { ...post, center: -post.offset },
      { ...post, center: post.offset },
    ]) {
      const center = stop + part.center;
      obstacles.push(
        islandFootprint(
          face,
          center - part.width / 2,
          center + part.width / 2,
          part.back,
          part.front,
        ),
      );
    }
    return { face, stop, beds, width, obstacles, sideRoadId: SINGLE_LANE_ROADS[index]! };
  });
}

export type TrafficIsland = ReturnType<typeof planBoulevard>[number];

export function planSouthMedian(roads: readonly RoadSegment[]) {
  const midpoint = (id: string): Position2 => {
    const [a, b] = roads.find((road) => road.localId === id)!.polylineENU;
    return [(a![0] + b![0]) / 2, (a![1] + b![1]) / 2];
  };
  const [midX, midZ] = midpoint(SOUTH_CROSSING);
  const [x, z] = midpoint(FAR_SOUTH_CROSSING);
  const span = Math.hypot(x - midX, z - midZ);
  const ex = (x - midX) / span;
  const ez = (z - midZ) / span;
  const face = { midX, midZ, ex, ez, nx: -ez, nz: ex, yaw: -Math.atan2(ez, ex), length: span };
  const bed = (start: number, end: number) => ({
    start,
    end,
    footprint: islandFootprint(face, start, end, -BED_HALF_WIDTH, BED_HALF_WIDTH),
    minY: 0,
    maxY: 0.7,
  });
  const clearance = 4;
  const gap = 1.5;
  const count = 6;
  const pitch = (span - 2 * clearance + gap) / count;
  const beds = [bed(-12, -clearance)];
  for (let i = 0; i < count; i++) {
    const start = clearance + i * pitch;
    beds.push(bed(start, start + pitch - gap));
  }
  return { face, beds };
}

function islandFootprint(
  face: IslandFrame,
  start: number,
  end: number,
  inner: number,
  outer: number,
): PolygonGeometry {
  const corner = (along: number, out: number): Position2 => [
    face.midX + face.ex * along + face.nx * out,
    face.midZ + face.ez * along + face.nz * out,
  ];
  const first = corner(start, inner);
  return {
    type: "Polygon",
    coordinates: [[first, corner(end, inner), corner(end, outer), corner(start, outer), first]],
  };
}
