import * as THREE from "three";

type Disposable = { dispose: () => void };

export type AtlasTileName =
  | "paint"
  | "window"
  | "casement"
  | "doors"
  | "shutter"
  | "ironGate"
  | "shop"
  | "louvers"
  | "awning"
  | "signboard"
  | "fan"
  | "tank"
  | "grille"
  | "glass"
  | "solar";

export type UvRect = readonly [number, number, number, number];

export interface HouseMaterialSet {
  wallPlaster: THREE.MeshLambertMaterial;
  roofCorrugated: THREE.MeshLambertMaterial;
  roofTerrace: THREE.MeshLambertMaterial;
  roofClay: THREE.MeshLambertMaterial;
  trimAtlas: THREE.MeshLambertMaterial;
  plasterTexture: THREE.Texture | null;
  terraceTexture: THREE.Texture | null;
}

const SURFACE_TEX_SIZE = 128;
const ATLAS_SIZE = 512;
const ATLAS_GRID = 4;
const TILE_PX = ATLAS_SIZE / ATLAS_GRID;
const TILE_PAD = 8;
const INNER_PX = TILE_PX - TILE_PAD * 2;
const DESIGN_INNER_PX = 224;

const ATLAS_SLOTS: Record<AtlasTileName, readonly [number, number]> = {
  paint: [0, 0],
  window: [1, 0],
  casement: [2, 0],
  doors: [3, 0],
  shutter: [0, 1],
  ironGate: [1, 1],
  shop: [2, 1],
  louvers: [3, 1],
  awning: [0, 2],
  signboard: [1, 2],
  fan: [2, 2],
  tank: [3, 2],
  grille: [0, 3],
  glass: [1, 3],
  solar: [2, 3],
};

export function atlasUv(tile: AtlasTileName): UvRect {
  const [col, row] = ATLAS_SLOTS[tile];
  const u0 = (col * TILE_PX + TILE_PAD) / ATLAS_SIZE;
  const u1 = ((col + 1) * TILE_PX - TILE_PAD) / ATLAS_SIZE;
  // Canvas row 0 is at the top, which maps to WebGL V = 1 when flipY is true.
  const v1 = 1 - (row * TILE_PX + TILE_PAD) / ATLAS_SIZE;
  const v0 = 1 - ((row + 1) * TILE_PX - TILE_PAD) / ATLAS_SIZE;
  return [u0, v0, u1, v1];
}

function canUseCanvas(): boolean {
  return (
    typeof document !== "undefined" &&
    !(typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))
  );
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const cachedProceduralPixels = new Map<string, Uint8Array>();

function getOrRasterizePixels(
  cacheKey: string,
  size: number,
  draw: (ctx: CanvasRenderingContext2D, size: number) => void,
  scratchCanvas?: HTMLCanvasElement,
): Uint8Array | null {
  const cached = cachedProceduralPixels.get(cacheKey);
  if (cached) return cached;
  if (!canUseCanvas()) return null;
  const canvas =
    scratchCanvas && scratchCanvas.width === size && scratchCanvas.height === size
      ? scratchCanvas
      : document.createElement("canvas");
  if (canvas !== scratchCanvas) {
    canvas.width = size;
    canvas.height = size;
  }
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, size, size);
  draw(ctx, size);
  const src = ctx.getImageData(0, 0, size, size).data;
  // Flip rows once into an immutable Uint8Array so DataTexture uses flipY = false and retains zero <canvas> nodes.
  const flipped = new Uint8Array(src.length);
  const rowBytes = size * 4;
  for (let y = 0; y < size; y += 1) {
    const srcOff = (size - 1 - y) * rowBytes;
    flipped.set(src.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
  }
  cachedProceduralPixels.set(cacheKey, flipped);
  return flipped;
}

function createProceduralTexture(
  cacheKey: string,
  size: number,
  draw: (ctx: CanvasRenderingContext2D, size: number) => void,
  repeat: boolean,
  useMipmaps: boolean,
  disposables: Disposable[],
  scratchCanvas?: HTMLCanvasElement,
): THREE.Texture | null {
  const pixels = getOrRasterizePixels(cacheKey, size, draw, scratchCanvas);
  if (!pixels) return null;
  const texture = new THREE.DataTexture(pixels, size, size, THREE.RGBAFormat);
  texture.flipY = false;
  texture.generateMipmaps = useMipmaps;
  texture.minFilter = useMipmaps ? THREE.LinearMipmapNearestFilter : THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  texture.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  texture.anisotropy = 1;
  texture.needsUpdate = true;
  disposables.push(texture);
  return texture;
}

function drawPlasterTexture(ctx: CanvasRenderingContext2D, size: number) {
  const rng = makeRng(0x5a16011);
  ctx.fillStyle = "#f2f0ec";
  ctx.fillRect(0, 0, size, size);

  // Subtle stucco mottling patches using fast fillRects (no per-pixel getImageData or arc loops).
  for (let i = 0; i < 96; i += 1) {
    const x = rng() * size;
    const y = rng() * size;
    const w = 4 + rng() * 14;
    const h = 4 + rng() * 12;
    const shade = rng() > 0.5 ? 255 : 216;
    ctx.fillStyle = `rgba(${shade}, ${shade - 2}, ${shade - 5}, ${0.05 + rng() * 0.06})`;
    ctx.fillRect(x, y, w, h);
  }

  // Gentle floor-slab seam and tropical rain-weathering band near top of each storey.
  const rainGrad = ctx.createLinearGradient(0, 0, 0, size * 0.24);
  rainGrad.addColorStop(0, "rgba(76, 70, 62, 0.13)");
  rainGrad.addColorStop(1, "rgba(76, 70, 62, 0)");
  ctx.fillStyle = rainGrad;
  ctx.fillRect(0, 0, size, size * 0.24);

  for (let i = 0; i < 16; i += 1) {
    const x = rng() * size;
    const len = 8 + rng() * 20;
    const streak = ctx.createLinearGradient(x, 0, x, len);
    streak.addColorStop(0, "rgba(84, 78, 70, 0.09)");
    streak.addColorStop(1, "rgba(84, 78, 70, 0)");
    ctx.fillStyle = streak;
    ctx.fillRect(x, 0, 1.5 + rng() * 2, len);
  }

  ctx.fillStyle = "rgba(95, 88, 78, 0.15)";
  ctx.fillRect(0, 0, size, 1.5);
  ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
  ctx.fillRect(0, 1.5, size, 1.5);
}

function drawCorrugatedRoofTexture(ctx: CanvasRenderingContext2D, size: number) {
  const rng = makeRng(0xc02206a7);
  const ribs = 10;
  const ribW = size / ribs;
  for (let i = 0; i < ribs; i += 1) {
    const x = i * ribW;
    const grad = ctx.createLinearGradient(x, 0, x + ribW, 0);
    grad.addColorStop(0, "#d2d2d4");
    grad.addColorStop(0.28, "#f0f0f2");
    grad.addColorStop(0.55, "#dcdce0");
    grad.addColorStop(0.82, "#c6c6c8");
    grad.addColorStop(1, "#d2d2d4");
    ctx.fillStyle = grad;
    ctx.fillRect(x, 0, ribW + 0.5, size);
  }

  // Subtle tropical oxidation patches along sheet troughs.
  for (let i = 0; i < 32; i += 1) {
    const x = rng() * size;
    const y = rng() * size;
    ctx.fillStyle = `rgba(112, 82, 60, ${0.04 + rng() * 0.06})`;
    ctx.fillRect(x, y, 2 + rng() * 5, 6 + rng() * 16);
  }

  // Horizontal overlapping metal sheet seams with specular top lip.
  const mid = Math.floor(size / 2);
  ctx.fillStyle = "rgba(58, 60, 64, 0.24)";
  ctx.fillRect(0, 0, size, 2);
  ctx.fillRect(0, mid, size, 2);
  ctx.fillStyle = "rgba(255, 255, 255, 0.24)";
  ctx.fillRect(0, 2, size, 1);
  ctx.fillRect(0, mid + 2, size, 1);
}

function drawTerraceTileTexture(ctx: CanvasRenderingContext2D, size: number) {
  const rng = makeRng(0x7e22ace);
  const cells = 5;
  const step = size / cells;
  ctx.fillStyle = "#b8b4aa";
  ctx.fillRect(0, 0, size, size);

  for (let gy = 0; gy < cells; gy += 1) {
    for (let gx = 0; gx < cells; gx += 1) {
      const shade = 232 + Math.round((rng() - 0.5) * 16);
      const warm = Math.round((rng() - 0.5) * 6);
      ctx.fillStyle = `rgb(${Math.min(252, shade + warm)}, ${shade}, ${Math.max(206, shade - 4)})`;
      ctx.fillRect(gx * step + 1, gy * step + 1, step - 2, step - 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
      ctx.fillRect(gx * step + 1, gy * step + 1, step - 2, 1.5);
    }
  }

  for (let i = 0; i < 90; i += 1) {
    const x = rng() * size;
    const y = rng() * size;
    ctx.fillStyle = `rgba(92, 86, 78, ${0.04 + rng() * 0.05})`;
    ctx.fillRect(x, y, 2 + rng() * 3, 2 + rng() * 3);
  }
}

function drawClayTileTexture(ctx: CanvasRenderingContext2D, size: number) {
  const rng = makeRng(0xc1a7711e);
  const rows = 6;
  const cols = 8;
  const rowH = size / rows;
  const colW = size / cols;
  ctx.fillStyle = "#e2ddd6";
  ctx.fillRect(0, 0, size, size);

  for (let r = 0; r < rows; r += 1) {
    const y = r * rowH;
    const shift = (r % 2) * (colW * 0.5);
    for (let c = -1; c <= cols; c += 1) {
      const x = c * colW + shift;
      const tone = 228 + Math.round((rng() - 0.5) * 18);
      const grad = ctx.createLinearGradient(x, y, x + colW, y + rowH);
      grad.addColorStop(0, `rgb(${Math.min(252, tone + 12)}, ${tone + 6}, ${tone})`);
      grad.addColorStop(0.55, `rgb(${tone}, ${tone - 6}, ${tone - 10})`);
      grad.addColorStop(1, `rgb(${tone - 22}, ${tone - 26}, ${tone - 28})`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, y);
      ctx.lineTo(x + colW - 0.5, y);
      ctx.lineTo(x + colW - 0.5, y + rowH - 2);
      ctx.quadraticCurveTo(x + colW * 0.5, y + rowH + 1.5, x + 0.5, y + rowH - 2);
      ctx.closePath();
      ctx.fill();
    }
    ctx.fillStyle = "rgba(62, 42, 34, 0.24)";
    ctx.fillRect(0, y + rowH - 2, size, 2);
  }
}

function drawPaddedTile(
  ctx: CanvasRenderingContext2D,
  tileCanvas: HTMLCanvasElement,
  tctx: CanvasRenderingContext2D,
  col: number,
  row: number,
  paintInner: (tctx: CanvasRenderingContext2D, s: number) => void,
) {
  tctx.clearRect(0, 0, INNER_PX, INNER_PX);
  const tileScale = INNER_PX / DESIGN_INNER_PX;
  tctx.save();
  tctx.scale(tileScale, tileScale);
  paintInner(tctx, DESIGN_INNER_PX);
  tctx.restore();

  const ox = col * TILE_PX;
  const oy = row * TILE_PX;
  // Center content.
  ctx.drawImage(tileCanvas, ox + TILE_PAD, oy + TILE_PAD);
  // Extrude 1px borders into the pad on all four edges and corners to prevent mip bleed.
  ctx.drawImage(tileCanvas, 0, 0, INNER_PX, 1, ox + TILE_PAD, oy, INNER_PX, TILE_PAD);
  ctx.drawImage(
    tileCanvas,
    0,
    INNER_PX - 1,
    INNER_PX,
    1,
    ox + TILE_PAD,
    oy + TILE_PAD + INNER_PX,
    INNER_PX,
    TILE_PAD,
  );
  ctx.drawImage(tileCanvas, 0, 0, 1, INNER_PX, ox, oy + TILE_PAD, TILE_PAD, INNER_PX);
  ctx.drawImage(
    tileCanvas,
    INNER_PX - 1,
    0,
    1,
    INNER_PX,
    ox + TILE_PAD + INNER_PX,
    oy + TILE_PAD,
    TILE_PAD,
    INNER_PX,
  );
  ctx.drawImage(tileCanvas, 0, 0, 1, 1, ox, oy, TILE_PAD, TILE_PAD);
  ctx.drawImage(
    tileCanvas,
    INNER_PX - 1,
    0,
    1,
    1,
    ox + TILE_PAD + INNER_PX,
    oy,
    TILE_PAD,
    TILE_PAD,
  );
  ctx.drawImage(
    tileCanvas,
    0,
    INNER_PX - 1,
    1,
    1,
    ox,
    oy + TILE_PAD + INNER_PX,
    TILE_PAD,
    TILE_PAD,
  );
  ctx.drawImage(
    tileCanvas,
    INNER_PX - 1,
    INNER_PX - 1,
    1,
    1,
    ox + TILE_PAD + INNER_PX,
    oy + TILE_PAD + INNER_PX,
    TILE_PAD,
    TILE_PAD,
  );
}

function drawTrimAtlas(ctx: CanvasRenderingContext2D) {
  const rng = makeRng(0xa71a55a);
  const tileCanvas = document.createElement("canvas");
  tileCanvas.width = INNER_PX;
  tileCanvas.height = INNER_PX;
  const tileCtx = tileCanvas.getContext("2d", { willReadFrequently: true });
  if (!tileCtx) return;
  const paintTile = (
    col: number,
    row: number,
    paintInner: (tctx: CanvasRenderingContext2D, s: number) => void,
  ) => drawPaddedTile(ctx, tileCanvas, tileCtx, col, row, paintInner);

  // (0,0) paint: clean grained neutral stucco/concrete trim base.
  paintTile(0, 0, (t, s) => {
    t.fillStyle = "#f0eee9";
    t.fillRect(0, 0, s, s);
    for (let i = 0; i < 220; i += 1) {
      const shade = rng() > 0.5 ? 255 : 216;
      t.fillStyle = `rgba(${shade}, ${shade - 1}, ${shade - 3}, 0.08)`;
      t.fillRect(rng() * s, rng() * s, 4 + rng() * 10, 4 + rng() * 10);
    }
    const bevel = t.createLinearGradient(0, 0, 0, s);
    bevel.addColorStop(0, "rgba(255,255,255,0.12)");
    bevel.addColorStop(0.85, "rgba(0,0,0,0)");
    bevel.addColorStop(1, "rgba(60,55,48,0.12)");
    t.fillStyle = bevel;
    t.fillRect(0, 0, s, s);
  });

  // (1,0) window: modern Saigon aluminum sliding window with sky reflection and sheer curtain.
  paintTile(1, 0, (t, s) => {
    t.fillStyle = "#dbd5c8";
    t.fillRect(0, 0, s, s);
    t.fillStyle = "#4d4b47";
    t.fillRect(8, 8, s - 16, s - 16);
    const glass = t.createLinearGradient(0, 16, 0, s - 16);
    glass.addColorStop(0, "#4e6d7e");
    glass.addColorStop(0.45, "#2f4756");
    glass.addColorStop(1, "#1e2f3a");
    t.fillStyle = glass;
    t.fillRect(16, 16, s - 32, s - 32);
    // Subtle inner curtain and sky diagonal sheen.
    t.fillStyle = "rgba(232, 224, 206, 0.18)";
    t.fillRect(18, 18, (s - 36) * 0.24, s - 36);
    t.fillRect(s - 18 - (s - 36) * 0.2, 18, (s - 36) * 0.2, s - 36);
    t.fillStyle = "rgba(220, 238, 250, 0.16)";
    t.beginPath();
    t.moveTo(22, 18);
    t.lineTo(s * 0.56, 18);
    t.lineTo(22, s * 0.6);
    t.closePath();
    t.fill();
    // Aluminum frame, transom, and vertical mullion.
    t.fillStyle = "#3a3d40";
    t.fillRect(s * 0.5 - 4, 14, 8, s - 28);
    t.fillRect(14, s * 0.28, s - 28, 7);
    t.fillStyle = "#8a867e";
    t.fillRect(4, s - 12, s - 8, 8);
  });

  // (2,0) casement: classic Saigon louvered shutter window (cửa lá sách).
  paintTile(2, 0, (t, s) => {
    t.fillStyle = "#dfd7c6";
    t.fillRect(0, 0, s, s);
    t.fillStyle = "#2d4c3e";
    t.fillRect(8, 8, s - 16, s - 16);
    // Recessed dark interior behind center glass transom.
    t.fillStyle = "#1c2a28";
    t.fillRect(16, 14, s - 32, 34);
    t.fillStyle = "#5d8471";
    for (let x = 22; x < s - 22; x += 18) t.fillRect(x, 14, 3, 34);
    // Left and right louvered shutter wings.
    const drawWing = (wx: number, ww: number) => {
      t.fillStyle = "#36634f";
      t.fillRect(wx, 54, ww, s - 68);
      t.strokeStyle = "#224032";
      t.lineWidth = 3;
      t.strokeRect(wx + 2, 56, ww - 4, s - 72);
      for (let ly = 64; ly < s - 22; ly += 10) {
        t.fillStyle = "#203a2e";
        t.fillRect(wx + 8, ly, ww - 16, 4);
        t.fillStyle = "#52826c";
        t.fillRect(wx + 8, ly + 4, ww - 16, 2);
      }
    };
    const wingW = (s - 40) * 0.5;
    drawWing(16, wingW);
    drawWing(24 + wingW, wingW);
    t.fillStyle = "#988e7c";
    t.fillRect(4, s - 12, s - 8, 8);
  });

  // (3,0) doors: tall Saigon balcony French double doors.
  paintTile(3, 0, (t, s) => {
    t.fillStyle = "#dad3c5";
    t.fillRect(0, 0, s, s);
    t.fillStyle = "#484844";
    t.fillRect(10, 6, s - 20, s - 6);
    const glass = t.createLinearGradient(0, 14, 0, s * 0.7);
    glass.addColorStop(0, "#4f6e7e");
    glass.addColorStop(0.55, "#2b424f");
    glass.addColorStop(1, "#1e2e38");
    t.fillStyle = glass;
    t.fillRect(18, 14, s - 36, s * 0.62);
    t.fillStyle = "rgba(235, 245, 252, 0.16)";
    t.beginPath();
    t.moveTo(22, 16);
    t.lineTo(s * 0.64, 16);
    t.lineTo(22, s * 0.56);
    t.closePath();
    t.fill();
    // Solid lower kick panel and center stile + horizontal safety bars.
    t.fillStyle = "#626460";
    t.fillRect(18, s * 0.72, s - 36, s * 0.24);
    t.fillStyle = "#36383a";
    t.fillRect(s * 0.5 - 4, 10, 8, s - 12);
    for (const frac of [0.3, 0.5, 0.72]) {
      t.fillRect(16, s * frac, s - 32, 5);
    }
  });

  // (0,1) shutter: Vietnamese rolling steel security shutter (cửa cuốn).
  paintTile(0, 1, (t, s) => {
    t.fillStyle = "#8a8d8c";
    t.fillRect(0, 0, s, s);
    t.fillStyle = "#c8ccc9";
    t.fillRect(10, 8, s - 20, s - 10);
    for (let y = 10; y < s - 6; y += 9) {
      t.fillStyle = "#d9ddd9";
      t.fillRect(10, y, s - 20, 4);
      t.fillStyle = "#aeb4b1";
      t.fillRect(10, y + 4, s - 20, 3);
      t.fillStyle = "#7a807d";
      t.fillRect(10, y + 7, s - 20, 2);
    }
    // Side tracks, ventilation punch strip near top, bottom lock bar.
    t.fillStyle = "#525755";
    t.fillRect(0, 0, 10, s);
    t.fillRect(s - 10, 0, 10, s);
    t.fillRect(0, 0, s, 8);
    t.fillStyle = "#484d4b";
    for (let x = 22; x < s - 22; x += 14) {
      t.fillRect(x, 30, 8, 4);
      t.fillRect(x, 42, 8, 4);
    }
    t.fillStyle = "#686d6b";
    t.fillRect(10, s - 14, s - 20, 12);
  });

  // (1,1) ironGate: Vietnamese accordion folding iron gate (cửa sắt kéo Đài Loan).
  paintTile(1, 1, (t, s) => {
    t.fillStyle = "#262b2b";
    t.fillRect(0, 0, s, s);
    // Warm recessed inner vestibule hint.
    const inner = t.createLinearGradient(0, 0, 0, s);
    inner.addColorStop(0, "#313734");
    inner.addColorStop(1, "#1c201e");
    t.fillStyle = inner;
    t.fillRect(12, 10, s - 24, s - 12);
    // Vertical steel channels.
    for (let x = 14; x < s - 10; x += 22) {
      t.fillStyle = "#56807b";
      t.fillRect(x, 8, 7, s - 10);
      t.fillStyle = "#314d49";
      t.fillRect(x + 5, 8, 2, s - 10);
    }
    // Crisp scissor diamond lattice bands (nhíp chéo).
    t.strokeStyle = "#b8c6be";
    t.lineWidth = 3;
    for (const bandY of [42, 114, 178]) {
      t.beginPath();
      for (let x = 14; x < s - 24; x += 22) {
        t.moveTo(x + 3, bandY - 14);
        t.lineTo(x + 25, bandY + 14);
        t.moveTo(x + 25, bandY - 14);
        t.lineTo(x + 3, bandY + 14);
      }
      t.stroke();
    }
    t.fillStyle = "#3c4b49";
    t.fillRect(0, 0, s, 10);
    t.fillRect(0, 0, 12, s);
    t.fillRect(s - 12, 0, 12, s);
  });

  // (2,1) shop: open Saigon ground-floor storefront with glass + recessed warm interior shelves.
  paintTile(2, 1, (t, s) => {
    t.fillStyle = "#58554e";
    t.fillRect(0, 0, s, s);
    const interior = t.createLinearGradient(0, 12, 0, s - 12);
    interior.addColorStop(0, "#4b453d");
    interior.addColorStop(0.32, "#7c6e58");
    interior.addColorStop(0.75, "#594e3f");
    interior.addColorStop(1, "#332e28");
    t.fillStyle = interior;
    t.fillRect(10, 10, s - 20, s - 14);
    // Subtle ceiling tube glow & shelves inside shop.
    t.fillStyle = "rgba(255, 244, 214, 0.55)";
    t.fillRect(28, 20, s - 56, 7);
    t.fillStyle = "rgba(38, 34, 30, 0.45)";
    for (const sy of [74, 114, 152]) {
      t.fillRect(18, sy, s - 36, 6);
    }
    t.fillStyle = "rgba(180, 148, 102, 0.35)";
    t.fillRect(20, 158, s - 40, 48);
    // Glass reflections & slim storefront mullions.
    t.fillStyle = "rgba(210, 232, 245, 0.16)";
    t.beginPath();
    t.moveTo(14, 12);
    t.lineTo(s * 0.48, 12);
    t.lineTo(14, s * 0.72);
    t.closePath();
    t.fill();
    t.fillStyle = "#3c4042";
    t.fillRect(s * 0.34, 10, 5, s - 14);
    t.fillRect(s * 0.68, 10, 5, s - 14);
    t.fillRect(10, 42, s - 20, 5);
  });

  // (3,1) louvers: Vietnamese decorative concrete breeze blocks (gạch bông gió).
  paintTile(3, 1, (t, s) => {
    t.fillStyle = "#e6e1d6";
    t.fillRect(0, 0, s, s);
    const cells = 4;
    const step = s / cells;
    for (let gy = 0; gy < cells; gy += 1) {
      for (let gx = 0; gx < cells; gx += 1) {
        const cx = gx * step;
        const cy = gy * step;
        t.strokeStyle = "#bdb6a8";
        t.lineWidth = 3;
        t.strokeRect(cx + 2, cy + 2, step - 4, step - 4);
        t.fillStyle = "#333736";
        t.beginPath();
        t.arc(cx + step * 0.5, cy + step * 0.5, step * 0.28, 0, Math.PI * 2);
        t.fill();
        t.fillStyle = "#cfc8b9";
        t.fillRect(cx + step * 0.45, cy + 4, step * 0.1, step - 8);
        t.fillRect(cx + 4, cy + step * 0.45, step - 8, step * 0.1);
      }
    }
  });

  // (0,2) awning: retractable Saigon striped awning fabric (neutral key, tinted by vertex color).
  paintTile(0, 2, (t, s) => {
    const stripes = 8;
    const sw = s / stripes;
    for (let i = 0; i < stripes; i += 1) {
      t.fillStyle = i % 2 === 0 ? "#f2f1ed" : "#c6c5c0";
      t.fillRect(i * sw, 0, sw + 0.5, s);
    }
    const sheen = t.createLinearGradient(0, 0, 0, s);
    sheen.addColorStop(0, "rgba(255,255,255,0.16)");
    sheen.addColorStop(0.84, "rgba(0,0,0,0.04)");
    sheen.addColorStop(1, "rgba(0,0,0,0.28)");
    t.fillStyle = sheen;
    t.fillRect(0, 0, s, s);
    // Hem line near front valance edge.
    t.fillStyle = "rgba(40, 40, 40, 0.25)";
    t.fillRect(0, s - 16, s, 4);
  });

  // (1,2) signboard: muted Vietnamese commercial fascia signboard with framed typographic bars.
  paintTile(1, 2, (t, s) => {
    t.fillStyle = "#e8e6e0";
    t.fillRect(0, 0, s, s);
    // Inner subtle framed border.
    t.strokeStyle = "rgba(255, 255, 255, 0.55)";
    t.lineWidth = 6;
    t.strokeRect(10, 10, s - 20, s - 20);
    t.strokeStyle = "rgba(35, 38, 40, 0.25)";
    t.lineWidth = 3;
    t.strokeRect(16, 16, s - 32, s - 32);
    // Clean abstract typographic proportions (left badge + main title bar + subline).
    t.fillStyle = "rgba(255, 252, 242, 0.84)";
    t.beginPath();
    t.arc(44, s * 0.5, 20, 0, Math.PI * 2);
    t.fill();
    t.fillRect(78, s * 0.28, s - 108, 28);
    t.fillStyle = "rgba(248, 244, 232, 0.58)";
    t.fillRect(78, s * 0.54, (s - 108) * 0.72, 14);
    t.fillRect(78, s * 0.7, (s - 108) * 0.48, 10);
  });

  // (2,2) fan: Saigon outdoor AC condenser unit front face.
  paintTile(2, 2, (t, s) => {
    t.fillStyle = "#e4e2dc";
    t.fillRect(0, 0, s, s);
    t.strokeStyle = "#b7b5ae";
    t.lineWidth = 5;
    t.strokeRect(4, 4, s - 8, s - 8);
    // Dark recessed circular fan grill on left 62%.
    const cx = s * 0.38;
    const cy = s * 0.52;
    const r = s * 0.3;
    t.fillStyle = "#2b3033";
    t.beginPath();
    t.arc(cx, cy, r, 0, Math.PI * 2);
    t.fill();
    t.fillStyle = "#484f54";
    for (let k = 0; k < 3; k += 1) {
      const ang = (k * Math.PI * 2) / 3 + 0.4;
      t.beginPath();
      t.ellipse(
        cx + Math.cos(ang) * r * 0.42,
        cy + Math.sin(ang) * r * 0.42,
        r * 0.44,
        r * 0.16,
        ang,
        0,
        Math.PI * 2,
      );
      t.fill();
    }
    t.strokeStyle = "#8a8f92";
    t.lineWidth = 2;
    for (let rr = r * 0.35; rr <= r; rr += r * 0.22) {
      t.beginPath();
      t.arc(cx, cy, rr, 0, Math.PI * 2);
      t.stroke();
    }
    // Right service panel & louver slots.
    t.fillStyle = "#cfcdc6";
    t.fillRect(s * 0.74, 18, s * 0.2, s - 36);
    t.fillStyle = "#7c8082";
    for (let y = 36; y < s - 44; y += 14) {
      t.fillRect(s * 0.77, y, s * 0.14, 5);
    }
  });

  // (3,2) tank: stainless steel rooftop water tank (bồn nước inox).
  paintTile(3, 2, (t, s) => {
    const metal = t.createLinearGradient(0, 0, s, 0);
    metal.addColorStop(0, "#aeb6bc");
    metal.addColorStop(0.28, "#edf2f5");
    metal.addColorStop(0.54, "#c5cdd3");
    metal.addColorStop(0.78, "#f3f7f9");
    metal.addColorStop(1, "#9aa3a9");
    t.fillStyle = metal;
    t.fillRect(0, 0, s, s);
    // Horizontal rolled stiffening ribs.
    for (const frac of [0.18, 0.34, 0.66, 0.82]) {
      t.fillStyle = "rgba(65, 74, 82, 0.26)";
      t.fillRect(0, s * frac, s, 4);
      t.fillStyle = "rgba(255, 255, 255, 0.45)";
      t.fillRect(0, s * frac + 4, s, 3);
    }
    // Classic muted blue Saigon inox tank band.
    t.fillStyle = "#2b5982";
    t.fillRect(0, s * 0.44, s, s * 0.12);
    t.fillStyle = "rgba(255, 255, 255, 0.35)";
    t.fillRect(s * 0.22, s * 0.48, s * 0.56, 6);
  });

  // (0,3) grille: Saigon wrought-iron balcony railing.
  paintTile(0, 3, (t, s) => {
    t.fillStyle = "#d9d2c5";
    t.fillRect(0, 0, s, s);
    // Recessed porch shadow behind balusters.
    t.fillStyle = "rgba(44, 48, 46, 0.38)";
    t.fillRect(0, 12, s, s - 24);
    t.fillStyle = "#3a4242";
    t.fillRect(0, 8, s, 10);
    t.fillRect(0, s - 18, s, 10);
    t.fillRect(0, s * 0.5 - 3, s, 6);
    for (let x = 10; x < s; x += 20) {
      t.fillRect(x, 14, 6, s - 28);
    }
  });

  // (1,3) glass: tempered balcony glass balustrade / roof skylight.
  paintTile(1, 3, (t, s) => {
    const grad = t.createLinearGradient(0, 0, s, s);
    grad.addColorStop(0, "#a8c7d4");
    grad.addColorStop(0.45, "#789eb0");
    grad.addColorStop(1, "#5c7f90");
    t.fillStyle = grad;
    t.fillRect(0, 0, s, s);
    t.fillStyle = "rgba(240, 250, 255, 0.28)";
    t.beginPath();
    t.moveTo(0, 0);
    t.lineTo(s * 0.6, 0);
    t.lineTo(0, s * 0.72);
    t.closePath();
    t.fill();
    t.fillStyle = "#bcc5c9";
    t.fillRect(0, 0, s, 10);
    t.fillStyle = "#4c5960";
    t.fillRect(s * 0.5 - 3, 10, 6, s - 10);
  });

  // (2,3) solar: Saigon rooftop evacuated-tube solar water heater collector.
  paintTile(2, 3, (t, s) => {
    t.fillStyle = "#162133";
    t.fillRect(0, 0, s, s);
    const tubes = 10;
    const tw = s / tubes;
    for (let i = 0; i < tubes; i += 1) {
      const x = i * tw;
      const g = t.createLinearGradient(x, 0, x + tw, 0);
      g.addColorStop(0, "#0f1726");
      g.addColorStop(0.35, "#2c4870");
      g.addColorStop(0.52, "#5980b0");
      g.addColorStop(0.72, "#1c2e4a");
      g.addColorStop(1, "#0d1421");
      t.fillStyle = g;
      t.fillRect(x + 1, 8, tw - 2, s - 16);
    }
    // Silver collector header & bottom rail.
    t.fillStyle = "#c8cfd4";
    t.fillRect(0, 0, s, 10);
    t.fillRect(0, s - 10, s, 10);
  });
}

export function createHouseMaterialSet(disposables: Disposable[]): HouseMaterialSet {
  const needsSurfaceRaster =
    canUseCanvas() &&
    (!cachedProceduralPixels.has("wall-plaster") ||
      !cachedProceduralPixels.has("roof-corrugated") ||
      !cachedProceduralPixels.has("roof-terrace") ||
      !cachedProceduralPixels.has("roof-clay"));
  let surfaceScratch: HTMLCanvasElement | undefined;
  if (needsSurfaceRaster) {
    surfaceScratch = document.createElement("canvas");
    surfaceScratch.width = SURFACE_TEX_SIZE;
    surfaceScratch.height = SURFACE_TEX_SIZE;
  }

  const plasterTexture = createProceduralTexture(
    "wall-plaster",
    SURFACE_TEX_SIZE,
    drawPlasterTexture,
    true,
    false,
    disposables,
    surfaceScratch,
  );
  const corrugatedTexture = createProceduralTexture(
    "roof-corrugated",
    SURFACE_TEX_SIZE,
    drawCorrugatedRoofTexture,
    true,
    true,
    disposables,
    surfaceScratch,
  );
  const terraceTexture = createProceduralTexture(
    "roof-terrace",
    SURFACE_TEX_SIZE,
    drawTerraceTileTexture,
    true,
    true,
    disposables,
    surfaceScratch,
  );
  const clayTexture = createProceduralTexture(
    "roof-clay",
    SURFACE_TEX_SIZE,
    drawClayTileTexture,
    true,
    true,
    disposables,
    surfaceScratch,
  );
  const atlasTexture = createProceduralTexture(
    "trim-atlas",
    ATLAS_SIZE,
    drawTrimAtlas,
    false,
    true,
    disposables,
  );

  // All 5 materials share one Lambert shader permutation (map + vertexColors) for fast software & mobile rasterization.
  const wallPlaster = new THREE.MeshLambertMaterial({
    color: "#ffffff",
    vertexColors: true,
    ...(plasterTexture ? { map: plasterTexture } : {}),
    side: THREE.FrontSide,
  });
  const roofCorrugated = new THREE.MeshLambertMaterial({
    color: "#ffffff",
    vertexColors: true,
    ...(corrugatedTexture ? { map: corrugatedTexture } : {}),
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const roofTerrace = new THREE.MeshLambertMaterial({
    color: "#ffffff",
    vertexColors: true,
    ...(terraceTexture ? { map: terraceTexture } : {}),
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const roofClay = new THREE.MeshLambertMaterial({
    color: "#ffffff",
    vertexColors: true,
    ...(clayTexture ? { map: clayTexture } : {}),
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const trimAtlas = new THREE.MeshLambertMaterial({
    color: "#ffffff",
    vertexColors: true,
    ...(atlasTexture ? { map: atlasTexture } : {}),
    side: THREE.FrontSide,
  });

  disposables.push(wallPlaster, roofCorrugated, roofTerrace, roofClay, trimAtlas);
  return {
    wallPlaster,
    roofCorrugated,
    roofTerrace,
    roofClay,
    trimAtlas,
    plasterTexture,
    terraceTexture,
  };
}
