import type { PolygonGeometry, Position2, RoadSegment } from "@/world/schema";
import type { SurroundingsPlan } from "./planSurroundings";

export const CENTRAL_CARRIAGEWAY = "road-osm-300m-primary-way-1539068826-4fcded68d1";
const SOUTH_CROSSING = "road-osm-300m-primary-way-716738900-26a3e409fd";
const SINGLE_LANE_ROADS = [
  "road-osm-300m-primary-way-326848001-b1ab121f47",
  "road-osm-300m-primary-way-466671836-ff4216d06e",
];
export const PLATFORM_HALF_WIDTH = 2.7;
export const BED_HALF_WIDTH = 1;
export const SHELTER = {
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
  const west = path("road-osm-300m-primary-way-706575585-0162a47d57");
  const east = path("road-osm-300m-primary-way-720034787-5f2878ec44");
  return {
    north: path("road-osm-300m-primary-way-723180040-4af1651a39"),
    south: path(SOUTH_CROSSING),
    approaches: [
      [west[0]!, west[1]!],
      [east.at(-1)!, east.at(-2)!],
    ] as const,
  };
}

export function clearCrossingLandings(
  roads: readonly RoadSegment[],
  plan: SurroundingsPlan,
): SurroundingsPlan {
  const { south } = junctionCrossings(roads);
  const east = south[0]!;
  const west = south[1]!;
  const length = Math.hypot(west[0] - east[0], west[1] - east[1]);
  const ux = (west[0] - east[0]) / length;
  const uz = (west[1] - east[1]) / length;
  function place<T extends SurroundingsPlan["trees"][number] | SurroundingsPlan["props"][number]>(
    item: T,
  ): T {
    if (item.origin !== "estimated_procedural") return item;
    const [x, z] = item.position;
    const along = (x - east[0]) * ux + (z - east[1]) * uz;
    const side = (x - east[0]) * uz - (z - east[1]) * ux;
    if (Math.abs(side) > 2.3) return item;
    const edge = along < 0 ? -along : along - length;
    if (edge < 6 || edge > 8) return item;
    // The east pavement narrows behind the landing. Keep its tree clear of the shop wall.
    const inset = along < 0 ? 0.35 : 0;
    const position: Position2 = [x + 4 * uz + inset * ux, z - 4 * ux + inset * uz];
    return { ...item, position };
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
    return { face, stop, beds, width, obstacles, sideRoadId: SINGLE_LANE_ROADS[index]!, span };
  });
}

export type TrafficIsland = ReturnType<typeof planBoulevard>[number];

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
