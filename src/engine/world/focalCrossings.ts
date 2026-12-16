import * as THREE from "three";
import type { StreetTrimQuad } from "./streetStyling";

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

  const paint = new THREE.MeshLambertMaterial({
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -4,
  });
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
