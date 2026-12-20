import { CubicBezierCurve, QuadraticBezierCurve, Vector2 } from "three";
import type { Building, Position2 } from "@/world/schema";
import type { layJunctionPaint } from "./focalCrossings";
import { HouseGeometry, footprintWalls } from "./houseGeometry";
import { SIDEWALK_CURB_WIDTH_METRES, WORLD_GROUND_SURFACE_Y } from "./streetStyling";

type Crossings = ReturnType<typeof layJunctionPaint>;

// Flush paving above the overlapping road decks, below the top of the painted stripes.
const pavingY = 0.039;
const joint = 0.012;

function pave(builder: HouseGeometry, outline: Vector2[], axis: Vector2) {
  const ring: Position2[] = outline.map(({ x, y }) => [x, y]);
  ring.push(ring[0]!);
  builder.addMetricRoofPolygon(
    { type: "Polygon", coordinates: [ring] },
    () => pavingY,
    axis.x,
    axis.y,
    2,
    2,
    "#bcbdb5",
  );
}

function edging(builder: HouseGeometry, path: Vector2[]) {
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!;
    const b = path[i]!;
    const axis = b.clone().sub(a);
    const length = axis.length();
    const count = Math.ceil(length / 0.85);
    const pitch = length / count;
    axis.normalize();
    for (let j = 0; j < count; j++) {
      const p = a.clone().lerp(b, (j + 0.5) / count);
      builder.addWorldBox(
        p.x,
        WORLD_GROUND_SURFACE_Y,
        p.y,
        axis.x,
        axis.y,
        pitch - joint,
        SIDEWALK_CURB_WIDTH_METRES,
        pavingY + 0.011 - WORLD_GROUND_SURFACE_Y,
        {},
        j % 2 ? "#d8d5c8" : "#d1cfc2",
        true,
      );
    }
  }
}

function warningTiles(builder: HouseGeometry, center: Vector2, along: Vector2) {
  const across = new Vector2(-along.y, along.x);
  const pitch = 0.3;
  for (let i = 0; i < 6; i++) {
    const p = center.clone().addScaledVector(across, (i - 2.5) * pitch);
    builder.addWorldBox(
      p.x,
      pavingY,
      p.y,
      along.x,
      along.y,
      pitch,
      pitch - joint,
      0.008,
      {},
      "#edb24e",
      true,
    );
    for (const x of [-0.07, 0.07]) {
      for (const z of [-0.07, 0.07]) {
        const stud = p.clone().addScaledVector(along, x).addScaledVector(across, z);
        builder.addCylinder(
          stud.x,
          pavingY + 0.008,
          stud.y,
          0.032,
          0.008,
          6,
          "paint",
          "paint",
          "#ffce72",
        );
      }
    }
  }
}

function waitingArea(builder: HouseGeometry, start: Vector2, end: Vector2, offset: number) {
  const center = start.clone().lerp(end, 0.5);
  const axis = end.clone().sub(start).normalize();
  const normal = new Vector2(-axis.y, axis.x);
  const half = start.distanceTo(end) / 2 - 0.24;
  const point = (x: number, z: number) =>
    center.clone().addScaledVector(axis, x).addScaledVector(normal, z);
  const outline = [point(-half, -1.5), point(half, -1.5), point(half, 1.5), point(-half, 1.5)];
  pave(builder, outline, axis);
  edging(builder, [...outline, outline[0]!]);
  for (const side of [-1, 1]) warningTiles(builder, point(side * (half - 0.32), offset), axis);
}

function curbLanding(builder: HouseGeometry, edge: Vector2, outward: Vector2) {
  const normal = new Vector2(-outward.y, outward.x);
  const point = (depth: number, width: number) =>
    edge.clone().addScaledVector(outward, depth).addScaledVector(normal, width);
  const curb = [point(0.2, -1.5), point(0.2, 1.5)];
  pave(builder, [...curb, point(0.9, 1.5), point(0.9, -1.5)], outward);
  edging(builder, curb);
  warningTiles(builder, point(0.5, 0), outward);
}

function cornerPair(
  builder: HouseGeometry,
  frontage: Building,
  crossingEnd: Vector2,
  towardWall: Vector2,
  arm: Crossings["west"],
) {
  const west = towardWall.x < 0;
  const northEdge = west ? arm.end : arm.start;
  const southEdge = west ? arm.start : arm.end;
  const south = southEdge.clone().sub(northEdge).normalize();
  const out = new Vector2(south.y, -south.x).multiplyScalar(west ? -1 : 1);
  const north = (along: number, depth: number) =>
    northEdge.clone().addScaledVector(out, along).addScaledVector(south, -depth);
  const southPoint = (along: number, depth: number) =>
    southEdge.clone().addScaledVector(out, along).addScaledVector(south, depth);
  const setback = 0.62;
  const front = crossingEnd.clone().addScaledVector(towardWall, 0.22);
  const downStreet = new Vector2(-towardWall.y, towardWall.x).multiplyScalar(west ? -1 : 1);
  const turn = front.clone().addScaledVector(downStreet, 1.56);
  const walls = footprintWalls(frontage.geometry);
  const wall = walls.find(({ nx }) => nx * towardWall.x < -0.9)!;
  const near = west ? new Vector2(wall.bx, wall.bz) : new Vector2(wall.ax, wall.az);
  const far = west ? new Vector2(wall.ax, wall.az) : new Vector2(wall.bx, wall.bz);
  const shoulder = far.clone().addScaledVector(towardWall, -1.8);
  const tieIn = west
    ? far.clone().addScaledVector(out, 1.25).addScaledVector(downStreet, -0.4)
    : far.clone().addScaledVector(downStreet, -3);
  const taper = tieIn.clone().addScaledVector(towardWall, -1.35);
  const entry = front.clone().addScaledVector(downStreet, -1.6);
  // The kiosk is farther from the east crossing than the bank is from the west crossing.
  const bend = west
    ? new CubicBezierCurve(turn, north(-1.95, 2.1), north(-2.3, setback), north(-1.35, setback))
    : new CubicBezierCurve(turn, north(-4.8, 4.5), north(-4.7, setback), north(-2.15, setback));
  const southWall = walls.find(({ nz }) => nz > 0.9)!;
  const limit = west
    ? new Vector2(southWall.bx, southWall.bz)
    : near.clone().addScaledVector(out, 2.3);
  const reach = limit.clone().sub(northEdge).dot(out);
  const rim = [taper, shoulder, entry, ...bend.getPoints(8), north(reach, setback)];
  pave(builder, [...rim, limit, near, far, tieIn], out);
  edging(builder, rim);
  warningTiles(
    builder,
    front.clone().addScaledVector(towardWall, 0.4).addScaledVector(downStreet, -0.35),
    towardWall,
  );
  warningTiles(builder, north(0, setback + 0.27), south);

  const returnCurve = new QuadraticBezierCurve(
    southPoint(-1.42, 2.35),
    southPoint(-1.8, setback),
    southPoint(-1.06, setback),
  );
  const southRim = [southPoint(-0.45, 3.1), ...returnCurve.getPoints(6), southPoint(1.65, setback)];
  pave(builder, [...southRim, southPoint(1.65, 3.1)], out);
  edging(builder, southRim);
  warningTiles(builder, southPoint(0, setback + 0.39), south);
}

export function buildCrossingLandings(
  { bank, center, kiosk, west, east, medianCrossings }: Crossings,
  buildings: ReadonlyMap<string, Building>,
) {
  const builder = new HouseGeometry();
  const axis = kiosk.end.clone().sub(bank.start).normalize();
  cornerPair(
    builder,
    buildings.get("building-focal-corner-nw")!,
    bank.start,
    axis.clone().negate(),
    west,
  );
  cornerPair(builder, buildings.get("building-focal-corner-ne")!, kiosk.end, axis, east);
  waitingArea(builder, bank.end, center.start, -0.35);
  waitingArea(builder, center.end, kiosk.start, -0.35);
  for (const { first, last } of medianCrossings) {
    const forward = last.end.clone().sub(first.start).normalize();
    waitingArea(builder, first.end, last.start, 0);
    curbLanding(builder, last.end, forward);
    curbLanding(builder, first.start, forward.clone().negate());
  }
  return builder.build()!;
}
