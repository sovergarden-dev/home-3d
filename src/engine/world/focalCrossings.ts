import * as THREE from "three";
import type { StreetTrimQuad } from "./streetStyling";
import type { RoadSegment } from "@/world/schema";
import { junctionCrossings } from "@/world/enrichment/boulevard";
import type { DetailBox } from "./focalDetails";

export const crossingDepthBias = {
  polygonOffset: true,
  polygonOffsetFactor: -3,
  polygonOffsetUnits: -4,
};

function addZebraCrosswalk(
  list: DetailBox[],
  centerX: number,
  centerZ: number,
  roadDirX: number,
  roadDirZ: number,
  crossingWidth: number,
  stripeCount = 6,
  insets?: readonly [number, number],
) {
  const len = Math.hypot(roadDirX, roadDirZ) || 1;
  const ux = roadDirX / len;
  const uz = roadDirZ / len;
  // Perpendicular across carriageway
  const px = -uz;
  const pz = ux;
  const yaw = -Math.atan2(pz, px);
  const step = crossingWidth / stripeCount;
  const startStep = step - (2 * (insets?.[0] ?? 0)) / stripeCount;
  const endStep = step - (2 * (insets?.[1] ?? 0)) / stripeCount;
  const stripeW = Math.min(step * 0.52, Math.min(startStep, endStep) * 0.68);
  const stripeLen = insets ? 3 : 2.6;
  const middle = (stripeCount - 1) / 2;
  for (let i = 0; i < stripeCount; i += 1) {
    const off = (i - middle) * (i < middle ? startStep : endStep);
    list.push({
      x: centerX + px * off,
      y: 0.048,
      z: centerZ + pz * off,
      sx: stripeW,
      sy: 0.012,
      sz: stripeLen,
      yaw,
      color: "#ede8dc",
    });
  }
  const edge = (distance: number) =>
    new THREE.Vector2(centerX + px * distance, centerZ + pz * distance);
  return {
    start: edge(-middle * startStep - stripeW / 2),
    end: edge(middle * endStep + stripeW / 2),
  };
}

export function layJunctionPaint(details: DetailBox[], roads: readonly RoadSegment[]) {
  const { north, south, farSouth, approaches } = junctionCrossings(roads);
  const a = north[0]!;
  const middle = north[1]!;
  const b = north[2]!;
  const westSpan = Math.hypot(middle[0] - a[0], middle[1] - a[1]);
  const eastSpan = Math.hypot(b[0] - middle[0], b[1] - middle[1]);
  const dx = b[1] - a[1];
  const dz = a[0] - b[0];
  const bank = addZebraCrosswalk(details, a[0], a[1], dx, dz, westSpan, 7, [0, 1]);
  const center = addZebraCrosswalk(
    details,
    middle[0],
    middle[1],
    dx,
    dz,
    (westSpan + eastSpan) / 2,
    7,
    [1, 1],
  );
  const kiosk = addZebraCrosswalk(details, b[0], b[1], dx, dz, eastSpan, 7, [1, 2.25]);
  const medianCrossings = [south, farSouth].map((path) => {
    const from = path[0]!;
    const to = path[1]!;
    const mark = ([x, z]: typeof from) =>
      addZebraCrosswalk(details, x, z, to[1] - from[1], from[0] - to[0], 11, 7, [0, 0]);
    return { first: mark(from), last: mark(to) };
  });
  const arms = approaches.map(([start, end]) =>
    addZebraCrosswalk(details, end[0], end[1], end[0] - start[0], end[1] - start[1], 7.6),
  );
  return { bank, center, kiosk, west: arms[0]!, east: arms[1]!, medianCrossings };
}

export function laySourcePaint(details: DetailBox[]) {
  addZebraCrosswalk(details, 2.8, 18.7, 0.9998, -0.015, 7.6);
  addZebraCrosswalk(details, -35.6, 19.3, -0.9998, 0.018, 7.6);
  addZebraCrosswalk(details, -7.8, 1.5, -0.178, -0.984, 10.2, 7);
  addZebraCrosswalk(details, -19.8, 2.4, -0.189, -0.982, 10.2, 7);
  addZebraCrosswalk(details, -6.2, 28.4, 0.181, 0.983, 10.2, 7);
  addZebraCrosswalk(details, -25.2, 29.8, 0.15, 0.989, 10.2, 7);
}

const markingGap = 0.35;

function trimLaneDashes(
  lanes: THREE.InstancedMesh,
  quads: readonly StreetTrimQuad[],
  stripes: THREE.Matrix4[],
) {
  const dash = new THREE.Matrix4();
  const inverse = new THREE.Matrix4();
  const local = new THREE.Matrix4();
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();

  for (const [index, quad] of quads.entries()) {
    if (quad.kind !== "lane_marking") continue;
    lanes.getMatrixAt(index, dash);
    size.setFromMatrixScale(dash);
    inverse.copy(dash).invert();
    let start = -0.5;
    let end = 0.5;
    for (const stripe of stripes) {
      local.multiplyMatrices(inverse, stripe);
      center.setFromMatrixPosition(local);
      if (Math.abs(center.y) > 0.1) continue;
      // Project the complete stripe onto the dash axes, including the gaps between bars.
      const halfWidth = (Math.abs(local.elements[2]) + Math.abs(local.elements[10])) / 2;
      if (Math.abs(center.z) > 0.5 + halfWidth + markingGap / size.z) continue;
      const halfLength = (Math.abs(local.elements[0]) + Math.abs(local.elements[8])) / 2;
      const clearance = halfLength + markingGap / size.x;
      if (center.x < 0) start = Math.max(start, center.x + clearance);
      else end = Math.min(end, center.x - clearance);
    }
    if (start === -0.5 && end === 0.5) continue;
    const length = Math.max(0, end - start);
    dash.multiply(local.makeTranslation((start + end) / 2, 0, 0));
    dash.scale(size.set(length, 1, 1));
    lanes.setMatrixAt(index, dash);
  }
  lanes.instanceMatrix.needsUpdate = true;
}

export function addFocalCrossings(
  group: THREE.Group,
  lanes: THREE.InstancedMesh | null,
  quads: readonly StreetTrimQuad[],
  disposables: { dispose(): void }[],
) {
  const details = group.getObjectByName("focal-streetscape:details");
  if (!(details instanceof THREE.InstancedMesh) || !details.instanceColor) return;

  // Only the authored ground-level paint needs the same depth bias as the lane markings.
  const stripes: THREE.Matrix4[] = [];
  const colors: THREE.Color[] = [];
  const matrix = new THREE.Matrix4();
  const size = new THREE.Vector3();
  const color = new THREE.Color();
  let kept = 0;
  for (let index = 0; index < details.count; index++) {
    details.getMatrixAt(index, matrix);
    details.getColorAt(index, color);
    size.setFromMatrixScale(matrix);
    if (matrix.elements[13] < 0.1 && size.y < 0.02 && size.x > 0.5 && size.z > 2) {
      stripes.push(matrix.clone());
      colors.push(color.clone());
    } else {
      if (kept !== index) {
        details.setMatrixAt(kept, matrix);
        details.setColorAt(kept, color);
      }
      kept++;
    }
  }
  if (!stripes.length) return;
  details.count = kept;
  details.instanceMatrix.needsUpdate = true;
  details.instanceColor.needsUpdate = true;

  const paint = new THREE.MeshLambertMaterial(crossingDepthBias);
  const crossings = new THREE.InstancedMesh(details.geometry, paint, stripes.length);
  crossings.name = "focal-streetscape:crossings";
  crossings.receiveShadow = true;
  stripes.forEach((stripe, index) => {
    crossings.setMatrixAt(index, stripe);
    crossings.setColorAt(index, colors[index]!);
  });
  group.add(crossings);
  disposables.push(crossings, paint);
  if (lanes) trimLaneDashes(lanes, quads, stripes);
}
