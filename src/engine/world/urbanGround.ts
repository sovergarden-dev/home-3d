import * as THREE from "three";
import { DISTRICT_RADIUS, RIM_SEGMENTS } from "./districtDisc";

const URBAN_GROUND_CORE_HALF_M = 150;
const URBAN_GROUND_NEIGHBORHOOD_HALF_M = 320;
const URBAN_GROUND_CORE_SEGMENTS = 16;
const URBAN_GROUND_RING_SEGMENTS = 4;

function groundLatticeHash(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function groundSmoothNoise(x: number, z: number, cellSize: number, seed: number): number {
  const gx = x / cellSize;
  const gz = z / cellSize;
  const ix = Math.floor(gx);
  const iz = Math.floor(gz);
  const fx = gx - ix;
  const fz = gz - iz;
  const sx = fx * fx * (3 - 2 * fx);
  const sz = fz * fz * (3 - 2 * fz);
  const n00 = groundLatticeHash(ix, iz, seed);
  const n10 = groundLatticeHash(ix + 1, iz, seed);
  const n01 = groundLatticeHash(ix, iz + 1, seed);
  const n11 = groundLatticeHash(ix + 1, iz + 1, seed);
  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sz;
}

function buildUrbanGroundAxisStops(halfTotal: number): number[] {
  const stops: number[] = [];
  const coreHalf = Math.min(URBAN_GROUND_CORE_HALF_M, halfTotal);
  const neighborhoodHalf = Math.min(URBAN_GROUND_NEIGHBORHOOD_HALF_M, halfTotal);
  const pushStop = (value: number) => {
    if (stops.length === 0 || value - stops[stops.length - 1]! > 1e-3) {
      stops.push(value);
    }
  };
  if (halfTotal > neighborhoodHalf + 1) pushStop(-halfTotal);
  if (neighborhoodHalf > coreHalf + 1) {
    for (let i = 0; i < URBAN_GROUND_RING_SEGMENTS; i++) {
      const t = i / URBAN_GROUND_RING_SEGMENTS;
      pushStop(-neighborhoodHalf + (neighborhoodHalf - coreHalf) * t);
    }
  }
  for (let i = 0; i <= URBAN_GROUND_CORE_SEGMENTS; i++) {
    const t = i / URBAN_GROUND_CORE_SEGMENTS;
    pushStop(-coreHalf + coreHalf * 2 * t);
  }
  if (neighborhoodHalf > coreHalf + 1) {
    for (let i = 1; i <= URBAN_GROUND_RING_SEGMENTS; i++) {
      const t = i / URBAN_GROUND_RING_SEGMENTS;
      pushStop(coreHalf + (neighborhoodHalf - coreHalf) * t);
    }
  }
  if (halfTotal > neighborhoodHalf + 1) pushStop(halfTotal);
  return stops;
}

function squareGround(groundSize: number) {
  const halfTotal = Math.max(400, Number.isFinite(groundSize) ? groundSize / 2 : 400);
  const stops = buildUrbanGroundAxisStops(halfTotal);
  const count = stops.length;
  const vertexCount = count * count;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  for (let iy = 0; iy < count; iy++) {
    const localY = stops[iy]!;
    for (let ix = 0; ix < count; ix++) {
      const localX = stops[ix]!;
      const idx = (iy * count + ix) * 3;
      positions[idx] = localX;
      positions[idx + 1] = localY;
      positions[idx + 2] = 0;
      normals[idx] = 0;
      normals[idx + 1] = 0;
      normals[idx + 2] = 1;
    }
  }

  const cells = count - 1;
  const indices = new Uint16Array(cells * cells * 6);
  let ptr = 0;
  for (let iy = 0; iy < cells; iy++) {
    for (let ix = 0; ix < cells; ix++) {
      const a = iy * count + ix;
      const b = a + 1;
      const c = a + count;
      const d = c + 1;
      indices[ptr++] = a;
      indices[ptr++] = b;
      indices[ptr++] = d;
      indices[ptr++] = a;
      indices[ptr++] = d;
      indices[ptr++] = c;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return geometry;
}

export function createUrbanGroundMesh(groundSize: number, circular = false): THREE.Mesh {
  const geometry = circular
    ? new THREE.RingGeometry(0, DISTRICT_RADIUS, RIM_SEGMENTS, 12)
    : squareGround(groundSize);
  const vertices = geometry.getAttribute("position");
  const colors = new Float32Array(vertices.count * 3);
  const coolConcrete = new THREE.Color("#939590");
  const baseConcrete = new THREE.Color("#a8a69e");
  const warmConcrete = new THREE.Color("#bcb4a3");
  const outerConcrete = new THREE.Color("#a6a8a5");
  const scratchColor = new THREE.Color();
  for (let index = 0; index < vertices.count; index++) {
    const localX = vertices.getX(index);
    const worldZ = -vertices.getY(index);
    const radial = Math.hypot(localX, worldZ);
    const coreWeight = 1 - Math.min(1, Math.max(0, (radial - 135) / 85));
    const broad = groundSmoothNoise(localX, worldZ, 72, 17);
    const medium = groundSmoothNoise(localX, worldZ, 24, 53);
    const warmth = groundSmoothNoise(localX, worldZ, 44, 97);
    const rawTone = broad * 0.52 + medium * 0.48;
    const tone = Math.min(1, Math.max(0, 0.5 + (rawTone - 0.5) * (1.25 + 0.35 * coreWeight)));
    if (tone < 0.5) {
      scratchColor.copy(coolConcrete).lerp(baseConcrete, tone * 2);
    } else {
      scratchColor.copy(baseConcrete).lerp(warmConcrete, (tone - 0.5) * 2);
    }
    if (warmth > 0.5) {
      scratchColor.lerp(warmConcrete, (warmth - 0.5) * (0.3 + 0.12 * coreWeight));
    } else {
      scratchColor.lerp(coolConcrete, (0.5 - warmth) * (0.25 + 0.1 * coreWeight));
    }
    if (radial > 290) {
      const edgeFade = Math.min(1, (radial - 290) / 140);
      scratchColor.lerp(outerConcrete, edgeFade);
    }

    scratchColor.toArray(colors, index * 3);
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: true }));
  mesh.name = "urban-concrete-ground";
  mesh.rotation.x = -Math.PI / 2;
  mesh.receiveShadow = true;
  // Render ground after opaque world geometry so Early-Z rejects covered ground pixels.
  mesh.renderOrder = 5;
  return mesh;
}
