import * as THREE from "three";
import { isPlanCameraZenith } from "../view/planCamera";
import { bakeStaticParts } from "./surroundingsMeshes";

type Finish = { matrix: THREE.Matrix4; color: THREE.Color };

function trimOpening(
  panes: THREE.Matrix4[],
  pieces: Finish[],
  placement: THREE.Matrix4,
  paint: THREE.Color,
) {
  const size = new THREE.Vector3();
  const position = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  placement.decompose(position, rotation, size);
  const { x: width, y: height, z: depth } = size;
  const bottom = position.y - height / 2;

  // Only the thin vertical inserts carry opening detail. Signs, walls and canopies share the batch.
  if (depth > 0.1 || width < 0.7 || height < 0.9) return;
  const shutter = bottom < 0.5 && height >= 2;
  const window = bottom > 2 && height <= 1.6;
  if (!shutter && !window) return;

  const basis = new THREE.Matrix4().makeRotationFromQuaternion(rotation).setPosition(position);
  const strip = (
    x: number,
    y: number,
    span: number,
    rise: number,
    relief: number,
    color: THREE.Color,
  ) => {
    const local = new THREE.Matrix4().makeScale(span, rise, depth + relief * 2);
    local.setPosition(x, y, 0);
    pieces.push({ matrix: basis.clone().multiply(local), color });
  };

  const rail = shutter ? 0.075 : 0.045;
  const frame = new THREE.Color(shutter ? 0x485051 : 0x586367);
  const edge = new THREE.Color(shutter ? 0x919895 : 0xc5c9c3);
  const clearWidth = width - 2 * rail;
  for (const sign of [-1, 1]) {
    strip((sign * (width - rail)) / 2, 0, rail, height, 0.036, frame);
  }
  strip(0, (height - rail) / 2, clearWidth, rail, 0.032, frame);

  if (window) {
    strip(0, -(height - rail) / 2, clearWidth, rail, 0.062, edge);
    strip(0, 0, 0.034, height - 2 * rail, 0.018, frame);
    strip(0, height * 0.24, clearWidth, 0.032, 0.022, frame);
    // Glass sits just above the backing panel and below the mullions on both faces.
    panes.push(basis.scale(size.set(width - 2 * rail, height - 2 * rail, depth + 0.008)));
    return;
  }

  const enamel = paint.clone().lerp(new THREE.Color(0x8a928f), 0.11);
  const rows = Math.round((height - 2 * rail) / 0.125);
  const pitch = (height - 2 * rail) / rows;
  for (let row = 0; row < rows; row++) {
    strip(0, -height / 2 + rail + (row + 0.5) * pitch, clearWidth, pitch * 0.89, 0.012, enamel);
  }
  strip(0, -(height - rail) / 2, clearWidth, rail, 0.026, frame);

  const bays = Math.ceil(clearWidth / 4);
  const bayWidth = clearWidth / bays;
  for (let bay = 0; bay < bays; bay++) {
    const left = -clearWidth / 2 + bay * bayWidth;
    if (bay > 0) strip(left, 0, rail, height - 2 * rail, 0.029, frame);
    const grip = left + bayWidth / 2;
    const base = -height / 2 + 0.32;
    for (const side of [-1, 1]) {
      strip(grip + side * 0.09, base, 0.026, 0.07, 0.031, frame);
    }
    strip(grip, base, 0.19, 0.024, 0.041, edge);
  }
}

type LanternRow = {
  anchor: THREE.Matrix4;
  positions: THREE.Vector3[];
};

function overheadRail(
  panels: THREE.InstancedMesh,
  center: THREE.Vector3,
  top: number,
): number | undefined {
  const matrix = new THREE.Matrix4();
  const size = new THREE.Vector3();
  const local = new THREE.Vector3();
  let nearest: number | undefined;
  let shortest = Infinity;
  for (let i = 0; i < panels.count; i++) {
    panels.getMatrixAt(i, matrix);
    size.setFromMatrixScale(matrix);
    const gap = matrix.elements[13] - size.y / 2 - top;
    if (gap < 0 || gap > 1 || size.x < size.y) continue;
    local.copy(center).applyMatrix4(matrix.invert());
    if (Math.abs(local.x) > 0.5) continue;
    const overhang = Math.max(0, Math.abs(local.z) - 0.5) * size.z;
    const distance = Math.hypot(gap, overhang);
    if (overhang <= 0.3 && distance < shortest) {
      nearest = i;
      shortest = distance;
    }
  }
  return nearest;
}

function fitLanterns(
  pieces: Finish[],
  lanterns: THREE.InstancedMesh,
  panels: THREE.InstancedMesh,
  street: THREE.Group,
  disposables: { dispose(): void }[],
): { spills: THREE.Mesh[]; spillMaterial: THREE.MeshBasicMaterial | null } {
  const matrix = new THREE.Matrix4();
  const bounds = new THREE.Box3();
  const center = new THREE.Vector3();
  const brass = new THREE.Color(0xa37335);
  const cord = new THREE.Color(0x42342d);
  const rows = new Map<number, LanternRow>();
  lanterns.geometry.computeBoundingBox();
  const localBounds = lanterns.geometry.boundingBox;
  if (!localBounds) return { spills: [], spillMaterial: null };
  for (let i = 0; i < lanterns.count; i++) {
    lanterns.getMatrixAt(i, matrix);
    bounds.copy(localBounds).applyMatrix4(matrix);
    bounds.getCenter(center);
    const rail = overheadRail(panels, center, bounds.max.y);
    if (rail === undefined) continue;
    let row = rows.get(rail);
    if (!row) {
      const anchor = new THREE.Matrix4();
      panels.getMatrixAt(rail, anchor);
      row = { anchor, positions: [] };
      rows.set(rail, row);
    }
    row.positions.push(center.clone());

    const cap = (bounds.max.x - bounds.min.x) * 0.36;
    for (const y of [bounds.min.y, bounds.max.y]) {
      const mount = new THREE.Matrix4().makeScale(cap, 0.04, cap);
      mount.setPosition(center.x, y, center.z);
      pieces.push({ matrix: mount, color: brass });
    }
    const top = center.clone().setY(bounds.max.y);
    const local = top.clone().applyMatrix4(row.anchor.clone().invert());
    local.y = -0.5;
    local.z = THREE.MathUtils.clamp(local.z, -0.46, 0.46);
    const anchor = local.applyMatrix4(row.anchor);
    const direction = anchor.clone().sub(top);
    const rotation = new THREE.Quaternion().setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      direction.clone().normalize(),
    );
    const hanger = new THREE.Matrix4().compose(
      top.clone().lerp(anchor, 0.5),
      rotation,
      new THREE.Vector3(0.016, direction.length() + 0.01, 0.016),
    );
    pieces.push({ matrix: hanger, color: cord });
    const tassel = new THREE.Matrix4().makeScale(0.026, 0.105, 0.026);
    tassel.setPosition(center.x, bounds.min.y - 0.05, center.z);
    pieces.push({ matrix: tassel, color: brass });
  }

  if (rows.size === 0) return { spills: [], spillMaterial: null };
  const spillMaterial = new THREE.MeshBasicMaterial({
    color: 0xffb570,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  disposables.push(spillMaterial);

  const anchorPos = new THREE.Vector3();
  const anchorQuat = new THREE.Quaternion();
  const anchorScale = new THREE.Vector3();
  const axisX = new THREE.Vector3();
  const axisZ = new THREE.Vector3();
  const delta = new THREE.Vector3();
  const spills: THREE.Mesh[] = [];
  for (const { anchor, positions } of rows.values()) {
    const midpoint = new THREE.Vector3();
    for (const lamp of positions) midpoint.add(lamp);
    midpoint.divideScalar(positions.length);

    anchor.decompose(anchorPos, anchorQuat, anchorScale);
    axisX.set(1, 0, 0).applyQuaternion(anchorQuat);
    axisX.y = 0;
    if (axisX.lengthSq() < 1e-6) axisX.set(1, 0, 0);
    else axisX.normalize();
    axisZ.set(0, 0, 1).applyQuaternion(anchorQuat);
    axisZ.y = 0;
    if (axisZ.lengthSq() < 1e-6) axisZ.set(-axisX.z, 0, axisX.x);
    else axisZ.normalize();

    let minAlong = 0;
    let maxAlong = 0;
    for (const lamp of positions) {
      delta.subVectors(lamp, midpoint);
      const along = delta.dot(axisX);
      if (along < minAlong) minAlong = along;
      if (along > maxAlong) maxAlong = along;
    }
    const span = Math.max(1.8, maxAlong - minAlong + 1.4);
    const spillGeo = new THREE.PlaneGeometry(span, 2.0);
    const spill = new THREE.Mesh(spillGeo, spillMaterial);
    spill.name = "focal-streetscape:lantern-spill";
    spill.position.set(midpoint.x, 0.055, midpoint.z);
    spill.rotation.order = "YXZ";
    spill.rotation.y = Math.atan2(axisZ.x, axisZ.z);
    spill.rotation.x = -Math.PI / 2;
    spill.visible = false;
    spill.castShadow = false;
    spill.receiveShadow = false;
    spill.raycast = () => {};
    spill.userData["nonPickable"] = true;
    disposables.push(spillGeo);
    street.add(spill);
    spills.push(spill);
  }
  return { spills, spillMaterial };
}

function limitPlanDrawRange(mesh: THREE.Mesh) {
  const geometry = mesh.geometry;
  const indices = geometry.getIndex()!;
  const normals = geometry.getAttribute("normal");
  const order = indices.array.slice();
  let topCount = 0;
  let end = order.length;
  // Each box triangle has a single flat normal, including the sloped awnings and vaulted roof.
  for (let i = 0; i < indices.count; i += 3) {
    const upward = normals.getY(indices.getX(i)) > 0;
    if (!upward) end -= 3;
    const offset = upward ? topCount : end;
    order[offset] = indices.getX(i);
    order[offset + 1] = indices.getX(i + 1);
    order[offset + 2] = indices.getX(i + 2);
    if (upward) topCount += 3;
  }
  indices.array.set(order);
  mesh.onBeforeRender = (_renderer, _scene, camera) => {
    const plan = camera instanceof THREE.OrthographicCamera && isPlanCameraZenith(camera);
    geometry.setDrawRange(0, plan ? topCount : indices.count);
  };
}

export function bakeStreetBatch(
  source: THREE.Object3D | null | undefined,
  disposables: { dispose(): void }[],
) {
  if (!(source instanceof THREE.InstancedMesh) || !source.parent || !source.instanceColor) return;
  const parts: Finish[] = [];
  for (let i = 0; i < source.count; i++) {
    const matrix = new THREE.Matrix4();
    const color = new THREE.Color();
    source.getMatrixAt(i, matrix);
    source.getColorAt(i, color);
    parts.push({ matrix, color });
  }
  const geometry = bakeStaticParts(source.geometry, parts);
  if (!geometry) return;
  const mesh = new THREE.Mesh(geometry, source.material);
  mesh.material.vertexColors = true;
  mesh.name = source.name;
  mesh.userData = source.userData;
  mesh.raycast = () => {};
  if (source.geometry instanceof THREE.BoxGeometry) limitPlanDrawRange(mesh);
  source.parent.add(mesh);
  source.removeFromParent();
  disposables.push(geometry);
}

function addLandmarkBoxes(
  street: THREE.Group,
  box: THREE.BufferGeometry,
  parts: Finish[],
  disposables: { dispose(): void }[],
) {
  const geometry = bakeStaticParts(box, parts);
  if (!geometry) return;
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "focal-streetscape:landmark-boxes";
  mesh.userData["nonPickable"] = true;
  mesh.raycast = () => {};
  limitPlanDrawRange(mesh);
  street.add(mesh);
  disposables.push(geometry, material);
}

export function addStorefrontJoinery(street: THREE.Group, disposables: { dispose(): void }[]) {
  const panels = street.getObjectByName("focal-streetscape:details");
  if (!(panels instanceof THREE.InstancedMesh))
    return { panes: [], sourcePaneCount: 0, setNight: () => {} };
  const pieces: Finish[] = [];
  const panes: THREE.Matrix4[] = [];
  const matrix = new THREE.Matrix4();
  const paint = new THREE.Color();
  const sourceDetailCount = panels.userData["sourceDetailCount"] ?? panels.count;
  const landmarkBoxes: Finish[] = [];
  let sourcePaneCount = 0;
  for (let i = 0; i < panels.count; i++) {
    panels.getMatrixAt(i, matrix);
    panels.getColorAt(i, paint);
    if (i < sourceDetailCount) {
      trimOpening(panes, pieces, matrix, paint);
      sourcePaneCount = panes.length;
    } else {
      landmarkBoxes.push({ matrix: matrix.clone(), color: paint.clone() });
      trimOpening(panes, landmarkBoxes, matrix, paint);
    }
  }
  panels.count = sourceDetailCount;
  addLandmarkBoxes(street, panels.geometry, landmarkBoxes, disposables);
  const lanterns = street.getObjectByName("focal-streetscape:lanterns");
  const { spills, spillMaterial } =
    lanterns instanceof THREE.InstancedMesh
      ? fitLanterns(pieces, lanterns, panels, street, disposables)
      : { spills: [], spillMaterial: null };
  const setNight = (night: boolean) => {
    if (spillMaterial) spillMaterial.opacity = night ? 0.24 : 0;
    for (const spill of spills) spill.visible = night;
  };
  if (!pieces.length) return { panes, sourcePaneCount, setNight };

  const geometry = new THREE.BoxGeometry();
  const material = new THREE.MeshLambertMaterial();
  const trim = new THREE.InstancedMesh(geometry, material, pieces.length);
  trim.name = "focal-streetscape:joinery";
  pieces.forEach(({ matrix, color }, i) => {
    trim.setMatrixAt(i, matrix);
    trim.setColorAt(i, color);
  });
  trim.computeBoundingSphere();
  street.add(trim);
  disposables.push(trim, geometry, material);
  return { panes, sourcePaneCount, setNight };
}
