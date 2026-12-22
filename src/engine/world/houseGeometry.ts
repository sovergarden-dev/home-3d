import * as THREE from "three";
import { pointInPolygon, polygonsOf, ringWithoutClosure, signedRingArea } from "@/world/geometry";
import type { PolygonGeometry, Position2, SurfaceGeometry } from "@/world/schema";
import { atlasUv, type AtlasTileName, type UvRect } from "./houseMaterials";

export interface WallSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  midX: number;
  midZ: number;
  ex: number;
  ez: number;
  nx: number;
  nz: number;
  length: number;
  yaw: number;
  isHole: boolean;
}

export interface BoxTileFaces {
  front?: AtlasTileName;
  back?: AtlasTileName;
  left?: AtlasTileName;
  right?: AtlasTileName;
  top?: AtlasTileName;
  bottom?: AtlasTileName;
}

type Vec3 = readonly [number, number, number];

export function wallFrame(
  a: Position2,
  b: Position2,
  ccwSign: number,
  isHole = false,
): WallSegment | null {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const length = Math.hypot(dx, dz);
  if (length < 0.25) return null;
  const ex = dx / length;
  const ez = dz / length;
  // Signed area >= 0 in (x=East, z=South) puts interior at (-ez, ex), so outward is (ez, -ex).
  const normalSign = isHole ? -ccwSign : ccwSign;
  const nx = ez * normalSign;
  const nz = -ex * normalSign;
  return {
    ax: a[0],
    az: a[1],
    bx: b[0],
    bz: b[1],
    midX: (a[0] + b[0]) * 0.5,
    midZ: (a[1] + b[1]) * 0.5,
    ex,
    ez,
    nx,
    nz,
    length,
    yaw: -Math.atan2(ez, ex),
    isHole,
  };
}

export function footprintWalls(geometry: SurfaceGeometry, includeHoles = true): WallSegment[] {
  const walls: WallSegment[] = [];
  for (const polygon of polygonsOf(geometry)) {
    const [outer, ...holes] = polygon.coordinates;
    if (outer) {
      const ring = ringWithoutClosure(outer);
      if (ring.length >= 3) {
        const ccwSign = signedRingArea(ring) >= 0 ? 1 : -1;
        for (let i = 0; i < ring.length; i += 1) {
          const w = wallFrame(ring[i]!, ring[(i + 1) % ring.length]!, ccwSign, false);
          if (w) walls.push(w);
        }
      }
    }
    if (!includeHoles) continue;
    for (const hole of holes) {
      const ring = ringWithoutClosure(hole);
      if (ring.length < 3) continue;
      const ccwSign = signedRingArea(ring) >= 0 ? 1 : -1;
      for (let i = 0; i < ring.length; i += 1) {
        const w = wallFrame(ring[i]!, ring[(i + 1) % ring.length]!, ccwSign, true);
        if (w) walls.push(w);
      }
    }
  }
  return walls;
}

export function footprintPrincipalAxis(geometry: SurfaceGeometry): { ex: number; ez: number } {
  let bestLen = 0;
  let bestEx = 1;
  let bestEz = 0;
  for (const polygon of polygonsOf(geometry)) {
    const outer = polygon.coordinates[0];
    if (!outer) continue;
    const ring = ringWithoutClosure(outer);
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i]!;
      const b = ring[(i + 1) % ring.length]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len > bestLen) {
        bestLen = len;
        bestEx = (b[0] - a[0]) / len;
        bestEz = (b[1] - a[1]) / len;
      }
    }
  }
  // Canonicalize axis sign for consistent UV direction across symmetric edges.
  if (bestEx < -1e-6 || (Math.abs(bestEx) <= 1e-6 && bestEz < 0)) {
    bestEx = -bestEx;
    bestEz = -bestEz;
  }
  return { ex: bestEx, ez: bestEz };
}

function segmentIntersectsAxisBox(
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  halfW: number,
  halfD: number,
): boolean {
  if (halfW < 0 || halfD < 0) return false;
  let tMin = 0;
  let tMax = 1;
  const du = u1 - u0;
  const dv = v1 - v0;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) <= 1e-12) return q >= 0;
    const t = q / p;
    if (p < 0) {
      if (t > tMax) return false;
      if (t > tMin) tMin = t;
    } else {
      if (t < tMin) return false;
      if (t < tMax) tMax = t;
    }
    return true;
  };
  return (
    clip(-du, u0 + halfW) &&
    clip(du, halfW - u0) &&
    clip(-dv, v0 + halfD) &&
    clip(dv, halfD - v0) &&
    tMin <= tMax
  );
}

export function rotatedRectFitsPolygon(
  polygon: PolygonGeometry,
  cx: number,
  cz: number,
  ex: number,
  ez: number,
  halfW: number,
  halfD: number,
): boolean {
  if (halfW <= 0 || halfD <= 0) return false;
  const px = -ez;
  const pz = ex;
  const corners: [Position2, Position2, Position2, Position2] = [
    [cx - ex * halfW - px * halfD, cz - ez * halfW - pz * halfD],
    [cx + ex * halfW - px * halfD, cz + ez * halfW - pz * halfD],
    [cx + ex * halfW + px * halfD, cz + ez * halfW + pz * halfD],
    [cx - ex * halfW + px * halfD, cz - ez * halfW + pz * halfD],
  ];
  if (!pointInPolygon([cx, cz], polygon)) return false;
  for (let i = 0; i < 4; i += 1) {
    const c0 = corners[i]!;
    const c1 = corners[(i + 1) % 4]!;
    if (!pointInPolygon(c0, polygon)) return false;
    if (!pointInPolygon([(c0[0] + c1[0]) * 0.5, (c0[1] + c1[1]) * 0.5], polygon)) return false;
  }
  const innerHalfW = Math.max(0, halfW - 1e-6);
  const innerHalfD = Math.max(0, halfD - 1e-6);
  const holeHalfW = halfW + 1e-6;
  const holeHalfD = halfD + 1e-6;
  // Reject concave outer-ring intrusions and any courtyard hole overlapping or fully enclosed inside the rectangle.
  for (let ringIdx = 0; ringIdx < polygon.coordinates.length; ringIdx += 1) {
    const pts = ringWithoutClosure(polygon.coordinates[ringIdx] ?? []);
    if (pts.length < 2) continue;
    const isHole = ringIdx > 0;
    const boxW = isHole ? holeHalfW : innerHalfW;
    const boxD = isHole ? holeHalfD : innerHalfD;
    for (let j = 0; j < pts.length; j += 1) {
      const r0 = pts[j]!;
      const r1 = pts[(j + 1) % pts.length]!;
      const dx0 = r0[0] - cx;
      const dz0 = r0[1] - cz;
      const dx1 = r1[0] - cx;
      const dz1 = r1[1] - cz;
      const u0 = dx0 * ex + dz0 * ez;
      const v0 = dx0 * px + dz0 * pz;
      const u1 = dx1 * ex + dz1 * ez;
      const v1 = dx1 * px + dz1 * pz;
      if (segmentIntersectsAxisBox(u0, v0, u1, v1, boxW, boxD)) return false;
    }
  }
  return true;
}

export function createMetricExtrudeUVGenerator(
  wallTileW = 4.2,
  wallTileH = 3.4,
  capTileSize = 4.0,
) {
  return {
    generateTopUV(
      _geometry: THREE.ExtrudeGeometry,
      vertices: number[],
      indexA: number,
      indexB: number,
      indexC: number,
    ): THREE.Vector2[] {
      const ax = vertices[indexA * 3]!;
      const ay = vertices[indexA * 3 + 1]!;
      const bx = vertices[indexB * 3]!;
      const by = vertices[indexB * 3 + 1]!;
      const cx = vertices[indexC * 3]!;
      const cy = vertices[indexC * 3 + 1]!;
      return [
        new THREE.Vector2(ax / capTileSize, ay / capTileSize),
        new THREE.Vector2(bx / capTileSize, by / capTileSize),
        new THREE.Vector2(cx / capTileSize, cy / capTileSize),
      ];
    },
    generateSideWallUV(
      _geometry: THREE.ExtrudeGeometry,
      vertices: number[],
      indexA: number,
      indexB: number,
      indexC: number,
      indexD: number,
    ): THREE.Vector2[] {
      const ax = vertices[indexA * 3]!;
      const ay = vertices[indexA * 3 + 1]!;
      const az = vertices[indexA * 3 + 2]!;
      const bx = vertices[indexB * 3]!;
      const by = vertices[indexB * 3 + 1]!;
      const bz = vertices[indexB * 3 + 2]!;
      const cx = vertices[indexC * 3]!;
      const cy = vertices[indexC * 3 + 1]!;
      const cz = vertices[indexC * 3 + 2]!;
      const dx = vertices[indexD * 3]!;
      const dy = vertices[indexD * 3 + 1]!;
      const dz = vertices[indexD * 3 + 2]!;
      // Compute true horizontal span along the wall edge and vertical extrusion height in metres.
      const abSpan = Math.hypot(bx - ax, by - ay);
      const cdSpan = Math.hypot(cx - dx, cy - dy);
      const uSpan = Math.max(abSpan, cdSpan) / wallTileW;
      const anchorPhase = (((ax * 0.73 + ay * 0.68) % wallTileW) + wallTileW) % wallTileW;
      const u0 = anchorPhase / wallTileW;
      const u1 = u0 + uSpan;
      if (abSpan >= 1e-5) {
        return [
          new THREE.Vector2(u0, az / wallTileH),
          new THREE.Vector2(u1, bz / wallTileH),
          new THREE.Vector2(u1, cz / wallTileH),
          new THREE.Vector2(u0, dz / wallTileH),
        ];
      }
      const adSpan = Math.hypot(dx - ax, dy - ay) / wallTileW;
      return [
        new THREE.Vector2(u0, az / wallTileH),
        new THREE.Vector2(u0, bz / wallTileH),
        new THREE.Vector2(u0 + adSpan, cz / wallTileH),
        new THREE.Vector2(u0 + adSpan, dz / wallTileH),
      ];
    },
  };
}

export function paintExtrudedShellColors(
  geometry: THREE.BufferGeometry,
  hexColor: string | readonly string[],
  wallHeight: number,
) {
  const pos = geometry.getAttribute("position");
  const norm = geometry.getAttribute("normal");
  const count = pos.count;
  const colors = new Float32Array(count * 3);
  const base = new THREE.Color();
  const perShape = typeof hexColor === "string" ? null : hexColor;
  if (typeof hexColor === "string") base.set(hexColor);
  let nextShape = 0;
  let shapeIndex = 0;
  const safeHeight = Math.max(wallHeight, 0.5);
  for (let i = 0; i < count; i += 1) {
    if (perShape && i === nextShape) {
      // ExtrudeGeometry emits a cap group followed by a side group for each shape.
      const walls = geometry.groups[shapeIndex * 2 + 1]!;
      nextShape = walls.start + walls.count;
      base.set(perShape[shapeIndex++]!);
    }
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const nx = norm ? norm.getX(i) : 0;
    const ny = norm ? norm.getY(i) : 0;
    const nz = norm ? norm.getZ(i) : 0;
    const t = Math.max(0, Math.min(1, y / safeHeight));
    // Deterministic weathered plaster variation across exposed faces (~±3.5%) without extra textures/draws.
    const faceTone = 0.97 + (Math.sin(x * 0.37 + z * 0.29 + nx * 1.9 + nz * 2.3) + 1) * 0.5 * 0.06;
    if (ny > 0.7) {
      const capShade = 0.92 * faceTone;
      colors[i * 3] = base.r * capShade;
      colors[i * 3 + 1] = base.g * capShade;
      colors[i * 3 + 2] = base.b * capShade;
      continue;
    }
    // Linear-space ground-plinth AO & street-splash darkening (~12-14% perceived darker near base) + gentle roofline weathering.
    const baseDarken = t < 0.18 ? 0.76 + (t / 0.18) * 0.24 : 1.0;
    const topWeather = t > 0.86 ? 1.0 - ((t - 0.86) / 0.14) * 0.06 : 1.0;
    const shade = baseDarken * topWeather * faceTone;
    const dampTint = t < 0.18 ? 1 - (1 - t / 0.18) * 0.035 : 1.0;
    colors[i * 3] = base.r * shade;
    colors[i * 3 + 1] = base.g * shade * (0.99 + 0.01 * dampTint);
    colors[i * 3 + 2] = base.b * shade * dampTint;
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
}

export class HouseGeometry {
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly uvs: number[] = [];
  private readonly colors: number[] = [];
  private readonly colorScratch = new THREE.Color();

  get vertexCount(): number {
    return this.positions.length / 3;
  }

  private resolveColor(color: string | THREE.Color): THREE.Color {
    return typeof color === "string" ? this.colorScratch.set(color) : color;
  }

  addTriangle(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    uvA: readonly [number, number],
    uvB: readonly [number, number],
    uvC: readonly [number, number],
    nx: number,
    ny: number,
    nz: number,
    color: string | THREE.Color,
  ) {
    const e1x = b[0] - a[0];
    const e1y = b[1] - a[1];
    const e1z = b[2] - a[2];
    const e2x = c[0] - a[0];
    const e2y = c[1] - a[1];
    const e2z = c[2] - a[2];
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    if (cx * cx + cy * cy + cz * cz <= 1e-12) return;
    const col = this.resolveColor(color);
    const keepOrder = cx * nx + cy * ny + cz * nz >= 0;
    const pts: readonly Vec3[] = keepOrder ? [a, b, c] : [a, c, b];
    const tex: readonly (readonly [number, number])[] = keepOrder
      ? [uvA, uvB, uvC]
      : [uvA, uvC, uvB];
    for (let i = 0; i < 3; i += 1) {
      const p = pts[i]!;
      const uv = tex[i]!;
      this.positions.push(p[0], p[1], p[2]);
      this.normals.push(nx, ny, nz);
      this.uvs.push(uv[0], uv[1]);
      this.colors.push(col.r, col.g, col.b);
    }
  }

  addQuad(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    d: Vec3,
    uv: UvRect,
    nx: number,
    ny: number,
    nz: number,
    color: string | THREE.Color,
  ) {
    const [u0, v0, u1, v1] = uv;
    const col = this.resolveColor(color);
    this.addTriangle(a, b, c, [u0, v0], [u1, v0], [u1, v1], nx, ny, nz, col);
    this.addTriangle(a, c, d, [u0, v0], [u1, v1], [u0, v1], nx, ny, nz, col);
  }

  addWallPanel(
    wall: WallSegment,
    alongCenter: number,
    yBottom: number,
    width: number,
    height: number,
    outwardOffset: number,
    tile: AtlasTileName,
    color: string | THREE.Color = "#ffffff",
  ) {
    const hw = width * 0.5;
    const a0 = alongCenter - hw;
    const a1 = alongCenter + hw;
    const ox = wall.nx * outwardOffset;
    const oz = wall.nz * outwardOffset;
    const x0 = wall.ax + wall.ex * a0 + ox;
    const z0 = wall.az + wall.ez * a0 + oz;
    const x1 = wall.ax + wall.ex * a1 + ox;
    const z1 = wall.az + wall.ez * a1 + oz;
    this.addQuad(
      [x0, yBottom, z0],
      [x1, yBottom, z1],
      [x1, yBottom + height, z1],
      [x0, yBottom + height, z0],
      atlasUv(tile),
      wall.nx,
      0,
      wall.nz,
      color,
    );
  }

  addWallBox(
    wall: WallSegment,
    alongCenter: number,
    yBottom: number,
    width: number,
    height: number,
    outStart: number,
    outEnd: number,
    tiles: BoxTileFaces,
    color: string | THREE.Color = "#ffffff",
    skip?: { top?: boolean; bottom?: boolean; left?: boolean; right?: boolean },
  ) {
    const hw = width * 0.5;
    const a0 = alongCenter - hw;
    const a1 = alongCenter + hw;
    const y0 = yBottom;
    const y1 = yBottom + height;

    const pt = (along: number, out: number, y: number): Vec3 => [
      wall.ax + wall.ex * along + wall.nx * out,
      y,
      wall.az + wall.ez * along + wall.nz * out,
    ];

    const fbl = pt(a0, outEnd, y0);
    const fbr = pt(a1, outEnd, y0);
    const ftr = pt(a1, outEnd, y1);
    const ftl = pt(a0, outEnd, y1);
    const bbl = pt(a0, outStart, y0);
    const bbr = pt(a1, outStart, y0);
    const btr = pt(a1, outStart, y1);
    const btl = pt(a0, outStart, y1);

    const col = this.resolveColor(color);
    const baseUv = atlasUv(tiles.top ?? tiles.left ?? tiles.front ?? "paint");
    this.addQuad(fbl, fbr, ftr, ftl, atlasUv(tiles.front ?? "paint"), wall.nx, 0, wall.nz, col);
    if (tiles.back) {
      this.addQuad(bbr, bbl, btl, btr, atlasUv(tiles.back), -wall.nx, 0, -wall.nz, col);
    }
    if (!skip?.left) {
      this.addQuad(
        bbl,
        fbl,
        ftl,
        btl,
        tiles.left ? atlasUv(tiles.left) : baseUv,
        -wall.ex,
        0,
        -wall.ez,
        col,
      );
    }
    if (!skip?.right) {
      this.addQuad(
        fbr,
        bbr,
        btr,
        ftr,
        tiles.right ? atlasUv(tiles.right) : baseUv,
        wall.ex,
        0,
        wall.ez,
        col,
      );
    }
    if (!skip?.top) {
      this.addQuad(ftl, ftr, btr, btl, tiles.top ? atlasUv(tiles.top) : baseUv, 0, 1, 0, col);
    }
    if (!skip?.bottom) {
      this.addQuad(
        bbl,
        bbr,
        fbr,
        fbl,
        tiles.bottom ? atlasUv(tiles.bottom) : baseUv,
        0,
        -1,
        0,
        col,
      );
    }
  }

  addSlopedAwning(
    wall: WallSegment,
    alongCenter: number,
    yWallTop: number,
    width: number,
    depth: number,
    drop: number,
    valanceHeight: number,
    tile: AtlasTileName,
    color: string | THREE.Color,
  ) {
    const hw = width * 0.5;
    const a0 = alongCenter - hw;
    const a1 = alongCenter + hw;
    const yFront = yWallTop - drop;
    const yValance = yFront - valanceHeight;
    const pt = (along: number, out: number, y: number): Vec3 => [
      wall.ax + wall.ex * along + wall.nx * out,
      y,
      wall.az + wall.ez * along + wall.nz * out,
    ];
    const bL = pt(a0, 0.01, yWallTop);
    const bR = pt(a1, 0.01, yWallTop);
    const fL = pt(a0, depth, yFront);
    const fR = pt(a1, depth, yFront);
    const vL = pt(a0, depth, yValance);
    const vR = pt(a1, depth, yValance);
    const uL = pt(a0, 0.01, yWallTop - 0.04);
    const uR = pt(a1, 0.01, yWallTop - 0.04);

    const slopeLen = Math.hypot(depth, drop);
    const ny = depth / slopeLen;
    const nh = drop / slopeLen;
    const uv = atlasUv(tile);
    const col = this.resolveColor(color);
    // Top fabric face + shaded underside + front valance + thin side skirts.
    this.addQuad(fL, fR, bR, bL, uv, wall.nx * nh, ny, wall.nz * nh, col);
    this.addQuad(bL, bR, fR, fL, atlasUv("paint"), -wall.nx * nh, -ny, -wall.nz * nh, "#5a5852");
    this.addQuad(vL, vR, fR, fL, uv, wall.nx, 0, wall.nz, col);
    this.addQuad(fR, fL, vL, vR, atlasUv("paint"), -wall.nx, 0, -wall.nz, "#4e4d48");
    this.addTriangle(
      uL,
      fL,
      bL,
      [uv[0], uv[1]],
      [uv[2], uv[1]],
      [uv[0], uv[3]],
      -wall.ex,
      0,
      -wall.ez,
      col,
    );
    this.addTriangle(
      bR,
      fR,
      uR,
      [uv[0], uv[3]],
      [uv[2], uv[1]],
      [uv[0], uv[1]],
      wall.ex,
      0,
      wall.ez,
      col,
    );
  }

  addWorldBox(
    cx: number,
    yBottom: number,
    cz: number,
    ex: number,
    ez: number,
    width: number,
    depth: number,
    height: number,
    tiles: BoxTileFaces,
    color: string | THREE.Color = "#ffffff",
    skipBottom = false,
  ) {
    const px = -ez;
    const pz = ex;
    const hw = width * 0.5;
    const hd = depth * 0.5;
    const y0 = yBottom;
    const y1 = yBottom + height;

    const pt = (u: number, v: number, y: number): Vec3 => [
      cx + ex * u + px * v,
      y,
      cz + ez * u + pz * v,
    ];
    const p00 = pt(-hw, -hd, y0);
    const p10 = pt(hw, -hd, y0);
    const p11 = pt(hw, hd, y0);
    const p01 = pt(-hw, hd, y0);
    const q00 = pt(-hw, -hd, y1);
    const q10 = pt(hw, -hd, y1);
    const q11 = pt(hw, hd, y1);
    const q01 = pt(-hw, hd, y1);

    const col = this.resolveColor(color);
    const defUv = atlasUv("paint");
    this.addQuad(p01, p11, q11, q01, tiles.front ? atlasUv(tiles.front) : defUv, px, 0, pz, col);
    this.addQuad(p10, p00, q00, q10, tiles.back ? atlasUv(tiles.back) : defUv, -px, 0, -pz, col);
    this.addQuad(p11, p10, q10, q11, tiles.right ? atlasUv(tiles.right) : defUv, ex, 0, ez, col);
    this.addQuad(p00, p01, q01, q00, tiles.left ? atlasUv(tiles.left) : defUv, -ex, 0, -ez, col);
    this.addQuad(q01, q11, q10, q00, tiles.top ? atlasUv(tiles.top) : defUv, 0, 1, 0, col);
    if (!skipBottom) {
      this.addQuad(p00, p10, p11, p01, tiles.bottom ? atlasUv(tiles.bottom) : defUv, 0, -1, 0, col);
    }
  }

  addCylinder(
    cx: number,
    yBottom: number,
    cz: number,
    radius: number,
    height: number,
    segments: number,
    sideTile: AtlasTileName,
    capTile: AtlasTileName,
    color: string | THREE.Color = "#ffffff",
  ) {
    const uv = atlasUv(sideTile);
    const capUv = atlasUv(capTile);
    const col = this.resolveColor(color);
    const y0 = yBottom;
    const y1 = yBottom + height;
    const capCenter: Vec3 = [cx, y1, cz];
    const capMidU = (capUv[0] + capUv[2]) * 0.5;
    const capMidV = (capUv[1] + capUv[3]) * 0.5;
    const capRadU = (capUv[2] - capUv[0]) * 0.45;
    const capRadV = (capUv[3] - capUv[1]) * 0.45;

    for (let i = 0; i < segments; i += 1) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      const b0: Vec3 = [cx + c0 * radius, y0, cz + s0 * radius];
      const b1: Vec3 = [cx + c1 * radius, y0, cz + s1 * radius];
      const t0: Vec3 = [cx + c0 * radius, y1, cz + s0 * radius];
      const t1: Vec3 = [cx + c1 * radius, y1, cz + s1 * radius];
      const nx = Math.cos((a0 + a1) * 0.5);
      const nz = Math.sin((a0 + a1) * 0.5);
      const su0 = uv[0] + (uv[2] - uv[0]) * (i / segments);
      const su1 = uv[0] + (uv[2] - uv[0]) * ((i + 1) / segments);
      this.addQuad(b0, b1, t1, t0, [su0, uv[1], su1, uv[3]], nx, 0, nz, col);
      this.addTriangle(
        capCenter,
        t1,
        t0,
        [capMidU, capMidV],
        [capMidU + c1 * capRadU, capMidV + s1 * capRadV],
        [capMidU + c0 * capRadU, capMidV + s0 * capRadV],
        0,
        1,
        0,
        col,
      );
    }
  }

  addHorizontalCylinder(
    cx: number,
    cy: number,
    cz: number,
    ex: number,
    ez: number,
    radius: number,
    length: number,
    segments: number,
    sideTile: AtlasTileName,
    capTile: AtlasTileName,
    color: string | THREE.Color = "#ffffff",
  ) {
    const px = -ez;
    const pz = ex;
    const half = length * 0.5;
    const uv = atlasUv(sideTile);
    const capUv = atlasUv(capTile);
    const col = this.resolveColor(color);
    const cL: Vec3 = [cx - ex * half, cy, cz - ez * half];
    const cR: Vec3 = [cx + ex * half, cy, cz + ez * half];
    const capU = (capUv[0] + capUv[2]) * 0.5;
    const capV = (capUv[1] + capUv[3]) * 0.5;

    for (let i = 0; i < segments; i += 1) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      const l0: Vec3 = [cL[0] + px * c0 * radius, cy + s0 * radius, cL[2] + pz * c0 * radius];
      const l1: Vec3 = [cL[0] + px * c1 * radius, cy + s1 * radius, cL[2] + pz * c1 * radius];
      const r0: Vec3 = [cR[0] + px * c0 * radius, cy + s0 * radius, cR[2] + pz * c0 * radius];
      const r1: Vec3 = [cR[0] + px * c1 * radius, cy + s1 * radius, cR[2] + pz * c1 * radius];
      const cm = Math.cos((a0 + a1) * 0.5);
      const sm = Math.sin((a0 + a1) * 0.5);
      const sv0 = uv[1] + (uv[3] - uv[1]) * (i / segments);
      const sv1 = uv[1] + (uv[3] - uv[1]) * ((i + 1) / segments);
      this.addQuad(l0, r0, r1, l1, [uv[0], sv0, uv[2], sv1], px * cm, sm, pz * cm, col);
      this.addTriangle(
        cL,
        l0,
        l1,
        [capU, capV],
        [capUv[0], capUv[1]],
        [capUv[2], capUv[1]],
        -ex,
        0,
        -ez,
        col,
      );
      this.addTriangle(
        cR,
        r1,
        r0,
        [capU, capV],
        [capUv[2], capUv[3]],
        [capUv[0], capUv[3]],
        ex,
        0,
        ez,
        col,
      );
    }
  }

  addMetricRoofPolygon(
    polygon: PolygonGeometry,
    yAt: (x: number, z: number) => number,
    axisX: number,
    axisZ: number,
    tileW: number,
    tileH: number,
    color: string | THREE.Color,
  ) {
    const [outerRaw, ...holesRaw] = polygon.coordinates;
    if (!outerRaw) return;
    const outerPts = ringWithoutClosure(outerRaw);
    if (outerPts.length < 3) return;
    const contour = outerPts.map(([x, z]) => new THREE.Vector2(x, -z));
    const holes = holesRaw
      .map((ring) => ringWithoutClosure(ring))
      .filter((ring) => ring.length >= 3)
      .map((ring) => ring.map(([x, z]) => new THREE.Vector2(x, -z)));
    const triangles = THREE.ShapeUtils.triangulateShape(contour, holes);
    const flat: Position2[] = [...outerPts];
    for (const ring of holesRaw) {
      const cleaned = ringWithoutClosure(ring);
      if (cleaned.length >= 3) flat.push(...cleaned);
    }
    const col = this.resolveColor(color);
    const uvFor = (p: Position2): readonly [number, number] => [
      (p[0] * axisX + p[1] * axisZ) / tileW,
      (-p[0] * axisZ + p[1] * axisX) / tileH,
    ];
    for (const [ia, ib, ic] of triangles) {
      if (ia === undefined || ib === undefined || ic === undefined) continue;
      const pa = flat[ia];
      const pb = flat[ib];
      const pc = flat[ic];
      if (!pa || !pb || !pc) continue;
      const a: Vec3 = [pa[0], yAt(pa[0], pa[1]), pa[1]];
      const b: Vec3 = [pb[0], yAt(pb[0], pb[1]), pb[1]];
      const c: Vec3 = [pc[0], yAt(pc[0], pc[1]), pc[1]];
      const e1x = b[0] - a[0];
      const e1y = b[1] - a[1];
      const e1z = b[2] - a[2];
      const e2x = c[0] - a[0];
      const e2y = c[1] - a[1];
      const e2z = c[2] - a[2];
      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen <= 1e-9) continue;
      if (ny < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      this.addTriangle(
        a,
        b,
        c,
        uvFor(pa),
        uvFor(pb),
        uvFor(pc),
        nx / nLen,
        ny / nLen,
        nz / nLen,
        col,
      );
    }
  }

  pack(): PackedHouseGeometry | null {
    if (this.positions.length === 0) return null;
    const positions = new Float32Array(this.positions);
    const normals = new Float32Array(this.normals);
    const uvs = new Float32Array(this.uvs);
    const colors = new Float32Array(this.colors);
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i]!;
      const y = positions[i + 1]!;
      const z = positions[i + 2]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    let maxR2 = 0;
    for (let i = 0; i < positions.length; i += 3) {
      const dx = positions[i]! - cx;
      const dy = positions[i + 1]! - cy;
      const dz = positions[i + 2]! - cz;
      const r2 = dx * dx + dy * dy + dz * dz;
      if (r2 > maxR2) maxR2 = r2;
    }
    return {
      positions,
      normals,
      uvs,
      colors,
      boxMin: [minX, minY, minZ],
      boxMax: [maxX, maxY, maxZ],
      sphereCenter: [cx, cy, cz],
      sphereRadius: Math.sqrt(maxR2),
    };
  }

  build(): THREE.BufferGeometry | null {
    const packed = this.pack();
    return packed ? unpackHouseGeometry(packed) : null;
  }
}

export interface PackedHouseGeometry {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array;
  readonly boxMin: readonly [number, number, number];
  readonly boxMax: readonly [number, number, number];
  readonly sphereCenter: readonly [number, number, number];
  readonly sphereRadius: number;
}

export function unpackHouseGeometry(packed: PackedHouseGeometry): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(packed.positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(packed.normals, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(packed.uvs, 2));
  geometry.setAttribute("color", new THREE.BufferAttribute(packed.colors, 3));
  geometry.boundingBox = new THREE.Box3(
    new THREE.Vector3(packed.boxMin[0], packed.boxMin[1], packed.boxMin[2]),
    new THREE.Vector3(packed.boxMax[0], packed.boxMax[1], packed.boxMax[2]),
  );
  geometry.boundingSphere = new THREE.Sphere(
    new THREE.Vector3(packed.sphereCenter[0], packed.sphereCenter[1], packed.sphereCenter[2]),
    packed.sphereRadius,
  );
  return geometry;
}
