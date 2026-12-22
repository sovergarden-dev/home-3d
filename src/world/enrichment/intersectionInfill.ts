import { polygonsOf } from "@/world/geometry";
import type { Building, PolygonGeometry, Position2, WorldData } from "@/world/schema";

function outline(building: Building) {
  return polygonsOf(building.geometry)[0]!.coordinates[0]!;
}

function between(a: Position2, b: Position2, fraction: number): Position2 {
  return [a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction];
}

function edgeFrame(a: Position2, b: Position2) {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ex = (b[0] - a[0]) / length;
  const ez = (b[1] - a[1]) / length;
  return (along: number, out: number): Position2 => [
    a[0] + along * ex + out * ez,
    a[1] + along * ez - out * ex,
  ];
}

function shell(featureId: string, minY: number, maxY: number, ...corners: Position2[]) {
  const footprint: PolygonGeometry = {
    type: "Polygon",
    coordinates: [[...corners, corners[0]!]],
  };
  return { featureId, footprint, minY, maxY };
}

function recessedShop(shops: Building, bank: Building, floor: number) {
  const row = outline(shops);
  const side = outline(bank);
  const back = between(side[0]!, side[1]!, 0.28);
  const front = between(side[5]!, row[2]!, 0.075);
  const shared = [row[1]!, side[1]!, back];
  const id = "illustration-west-shop";
  const loft = shell(id, floor, floor * 2, ...shared, front, row[2]!);
  const arcade = shell(
    id,
    0,
    floor,
    ...shared,
    between(back, front, 0.53),
    between(row[1]!, row[2]!, 0.53),
  );
  return { arcade, loft };
}

function restaurantWings(restaurant: Building, floor: number) {
  const wall = outline(restaurant);
  const front = edgeFrame(wall[4]!, wall[5]!);
  const side = edgeFrame(wall[6]!, wall[7]!);
  const southShop = shell(
    "illustration-south-shop",
    0,
    floor,
    side(0, 0.06),
    side(11.5, 0.06),
    side(11.5, 7.6),
    side(0, 7.6),
  );
  const rear = shell(
    "illustration-rear-wing",
    0,
    floor,
    front(-14.5, -20.2),
    front(-2.5, -20.2),
    front(-2.5, -17),
    front(-5, -17),
    front(-5, -8.5),
    front(-3.8, -8.5),
    front(-3.8, -4.1),
    front(-0.5, -4.1),
    front(-0.5, 0),
    front(-7.4, 0),
    front(-7.4, -8.8),
    front(-14.5, -8.8),
  );

  const height = restaurant.wallHeight / restaurant.levels!;
  const id = restaurant.localId;
  const canopy = shell(
    id,
    height - 0.16,
    height + 0.12,
    wall[4]!,
    front(0, 5.8),
    front(14, 5.8),
    front(15.3, 5.55),
    front(16.4, 4.8),
    front(17.15, 3.7),
    front(17.4, 2.4),
    front(17.4, 0),
  );
  const posts = [0.6, 5.55, 10.5, 15.45].map((x) =>
    shell(
      id,
      0,
      canopy.minY,
      front(x - 0.18, 4.32),
      front(x - 0.18, 4.68),
      front(x + 0.18, 4.68),
      front(x + 0.18, 4.32),
    ),
  );
  const forecourt: PolygonGeometry = {
    type: "Polygon",
    coordinates: [
      [
        front(-7.4, 0),
        front(-7.4, 7.15),
        front(14, 7.15),
        front(15.35, 6.56),
        front(16.75, 5.1),
        front(17.6, 2.4),
        front(17.6, 0),
        front(-7.4, 0),
      ],
    ],
  };
  return { southShop, rear, canopy, posts, forecourt };
}

// The source edges are shared before the display inset. See docs/DECISIONS.md for the clipped areas.
export function planIntersectionInfill(
  world: WorldData,
  shops: Building,
  bank: Building,
  restaurant: Building,
  floor: number,
  fitPolygon: (geometry: PolygonGeometry, trim: number) => PolygonGeometry,
) {
  const ring = (id: string) =>
    outline(world.buildings.find((building) => building.localId === id)!);
  const { arcade, loft } = recessedShop(shops, bank, floor);
  const east = ring("building-osm-300m-primary-way-1493380350-1952be0798");
  const alongLane = edgeFrame(east[1]!, east[2]!);
  const townhouse = shell(
    "illustration-east-townhouse",
    0,
    floor * 2,
    east[1]!,
    alongLane(0, 2.94),
    alongLane(5.3, 2.94),
    alongLane(5.3, 3.5),
    alongLane(19.9, 3.5),
    alongLane(19.9, 0),
  );

  const north = ring("building-osm-300m-primary-way-1587308904-e131f23efd");
  const south = ring("building-osm-300m-primary-way-1587308898-5b6b95ee71");
  const apartment = ring("building-focal-corner-se-teal");
  const red = ring("building-focal-corner-se-red");
  const returnShop = shell(
    "illustration-apartment-shop",
    0,
    floor,
    north[0]!,
    north[3]!,
    south[4]!,
    south[5]!,
    south[0]!,
    between(apartment[7]!, apartment[6]!, 0.47),
    apartment[6]!,
    apartment[5]!,
    apartment[4]!,
    red[3]!,
    red[2]!,
  );

  returnShop.footprint = fitPolygon(returnShop.footprint, 0.24);
  const { southShop, rear, canopy, posts, forecourt } = restaurantWings(restaurant, floor);
  const shells = [arcade, loft, townhouse, returnShop, southShop, rear, canopy, ...posts];
  return { arcade, loft, townhouse, returnShop, southShop, rear, canopy, posts, forecourt, shells };
}
