import * as THREE from "three";
import { DETAIL_METRES_PER_PIXEL } from "../view/planScale";
import type { PlanLabelView } from "../view/planHud";
import type { Position2 } from "@/world/schema";

type Disposable = { dispose: () => void };

const TILE_WIDTH = 256;
const TILE_HEIGHT = 48;
const TILE_INSET = 1;
const ATLAS_COLUMNS = 8;
const ATLAS_ROWS = 42;
const MAX_LABELS_PER_ATLAS = ATLAS_COLUMNS * ATLAS_ROWS;
const LABEL_WIDTH = 8;
const LABEL_HEIGHT = 1.5;
const PLAN_WIDTH_PX = 144;
const PLAN_HEIGHT_PX = PLAN_WIDTH_PX * (LABEL_HEIGHT / LABEL_WIDTH);
const TEXT_WIDTH = TILE_WIDTH - 20;

export interface BuildingLabelInput {
  text: string;
  position: Position2;
  detail?: boolean;
  featureId?: string;
}

export interface BuildingLabelBatchResult {
  group: THREE.Group;
  batchCount: number;
  labelCount: number;
  setPlanScale: (metresPerPixel: number, view?: PlanLabelView, selected?: string | null) => void;
}

function canDrawText() {
  return (
    typeof document !== "undefined" &&
    !(typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))
  );
}

function drawLabel(context: CanvasRenderingContext2D, text: string) {
  context.font = "600 22px system-ui";
  let caption = text;
  if (context.measureText(text).width > TEXT_WIDTH) {
    const words = text.split(" ");
    while (words.length > 1 && context.measureText(caption).width > TEXT_WIDTH) {
      words.pop();
      caption = words.join(" ") + "…";
    }
  }
  const width = Math.min(TILE_WIDTH, Math.ceil(context.measureText(caption).width) + 20);
  const left = (TILE_WIDTH - width) / 2;
  context.fillStyle = "rgba(31, 42, 37, 0.88)";
  if (typeof context.roundRect === "function") {
    context.beginPath();
    context.roundRect(left, 0, width, TILE_HEIGHT, 10);
    context.fill();
  } else {
    context.fillRect(left, 0, width, TILE_HEIGHT);
  }
  context.fillStyle = "#fffaf0";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(caption, TILE_WIDTH / 2, TILE_HEIGHT / 2, TEXT_WIDTH);
  return width;
}

function createMaterial(texture: THREE.CanvasTexture) {
  const material = new THREE.ShaderMaterial({
    uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), map: { value: texture } },
    vertexShader: `
      attribute vec4 labelUv;
      varying vec2 vLabelUv;
      #include <fog_pars_vertex>
      void main() {
        vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        vec2 labelSize = vec2(${LABEL_WIDTH.toFixed(1)}, ${LABEL_HEIGHT.toFixed(1)}) * instanceMatrix[0].x;
        labelSize.x *= instanceMatrix[1].y;
        mvPosition.xy += position.xy * labelSize;
        gl_Position = projectionMatrix * mvPosition;
        if (isOrthographic) {
          vec2 centre = (projectionMatrix * modelViewMatrix * instanceMatrix[3]).xy;
          vec2 extent = labelSize * vec2(projectionMatrix[0][0], projectionMatrix[1][1]) * 0.5;
          if (any(greaterThan(abs(centre) + extent, vec2(1.0)))) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        }
        vLabelUv = labelUv.xy + uv * labelUv.zw;
        #include <fog_vertex>
      }
    `,
    fragmentShader: `
      uniform sampler2D map;
      varying vec2 vLabelUv;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        vec4 sampled = texture2D(map, vLabelUv);
        if (sampled.a < 0.01) discard;
        gl_FragColor = sampled;
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }
    `,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: true,
    toneMapped: false,
  });
  return material;
}

function makeBatch(labels: BuildingLabelInput[], disposables: Disposable[], widths: Float32Array) {
  const texts = new Set(labels.map((label) => label.text));
  const columns = Math.min(ATLAS_COLUMNS, texts.size);
  const rows = Math.ceil(texts.size / columns);
  const canvas = document.createElement("canvas");
  canvas.width = columns * TILE_WIDTH;
  canvas.height = rows * TILE_HEIGHT;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;

  const tiles = new Map<string, { uv: number[]; width: number }>();
  for (const text of texts) {
    const x = (tiles.size % columns) * TILE_WIDTH;
    const y = Math.floor(tiles.size / columns) * TILE_HEIGHT;
    context.save();
    context.translate(x, y);
    const width = drawLabel(context, text);
    context.restore();
    tiles.set(text, {
      width,
      uv: [
        (x + (TILE_WIDTH - width) / 2 + TILE_INSET) / canvas.width,
        (canvas.height - y - TILE_HEIGHT + TILE_INSET) / canvas.height,
        (width - 2 * TILE_INSET) / canvas.width,
        (TILE_HEIGHT - 2 * TILE_INSET) / canvas.height,
      ],
    });
  }

  const uvData = new Float32Array(labels.length * 4);
  labels.forEach(({ text }, index) => {
    const tile = tiles.get(text)!;
    uvData.set(tile.uv, index * 4);
    widths[index] = tile.width / TILE_WIDTH;
  });

  const texture = new THREE.CanvasTexture(canvas);
  // Three releases the GPU texture, but the browser can retain the canvas backing store until GC.
  texture.addEventListener("dispose", () => {
    canvas.width = 0;
    canvas.height = 0;
  });
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.flipY = true;
  const material = createMaterial(texture);
  const geometry = new THREE.PlaneGeometry(1, 1);
  geometry.setAttribute("labelUv", new THREE.InstancedBufferAttribute(uvData, 4));
  const mesh = new THREE.InstancedMesh(geometry, material, labels.length);
  mesh.name = "building-labels-batch";
  labels.forEach((label, index) => {
    mesh.setMatrixAt(
      index,
      new THREE.Matrix4()
        .makeScale(1, widths[index]!, 1)
        .setPosition(label.position[0], 0.5, label.position[1]),
    );
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.frustumCulled = true;
  mesh.computeBoundingSphere();
  // Shader billboard dimensions exceed the unit plane used for CPU bounds.
  if (mesh.boundingSphere) mesh.boundingSphere.radius += Math.hypot(LABEL_WIDTH, LABEL_HEIGHT) / 2;
  disposables.push(mesh, geometry, texture, material);
  return mesh;
}

/** Returns null when canvas text is unavailable so callers can retain the Sprite fallback. */
export function createBuildingLabelBatches(
  labels: BuildingLabelInput[],
  disposables: Disposable[],
): BuildingLabelBatchResult | null {
  if (!canDrawText() || labels.length === 0) return null;
  const group = new THREE.Group();
  group.name = "building-labels";
  const firstResource = disposables.length;
  const meshes: THREE.InstancedMesh[] = [];
  const widths = new Float32Array(labels.length);
  for (let start = 0; start < labels.length; start += MAX_LABELS_PER_ATLAS) {
    const mesh = makeBatch(
      labels.slice(start, start + MAX_LABELS_PER_ATLAS),
      disposables,
      widths.subarray(start),
    );
    if (!mesh) {
      disposables.splice(firstResource).forEach((resource) => resource.dispose());
      group.clear();
      return null;
    }
    group.add(mesh);
    meshes.push(mesh);
  }

  const visible: number[] = [];
  const accepted = new Uint8Array(labels.length);
  const matrix = new THREE.Matrix4();

  function place(index: number, metresPerPixel: number, view?: PlanLabelView) {
    const label = labels[index]!;
    const [x, z] = label.position;
    const halfWidth = (widths[index]! * PLAN_WIDTH_PX) / 2;
    if (view) {
      if (
        view.radius !== undefined &&
        Math.hypot(
          Math.abs(x) + halfWidth * metresPerPixel,
          Math.abs(z) + (PLAN_HEIGHT_PX * metresPerPixel) / 2,
        ) > view.radius
      )
        return;
      const px = view.width / 2 + (x - view.centreX) / metresPerPixel;
      const py = view.height / 2 + (z - view.centreZ) / metresPerPixel;
      const left = px - halfWidth - 4;
      const right = px + halfWidth + 4;
      const top = py - PLAN_HEIGHT_PX / 2 - 3;
      const bottom = py + PLAN_HEIGHT_PX / 2 + 3;
      if (left < 0 || right > view.width || top < 0 || bottom > view.height) return;
      for (const box of view.blocked) {
        if (left < box.right && right > box.left && top < box.bottom && bottom > box.top) return;
      }
    }
    for (const otherIndex of visible) {
      const other = labels[otherIndex]!;
      const dx = Math.abs(other.position[0] - x) / metresPerPixel;
      const dy = Math.abs(other.position[1] - z) / metresPerPixel;
      if (label.text === other.text && Math.hypot(dx, dy) < PLAN_WIDTH_PX * 2) return;
      if (dy < PLAN_HEIGHT_PX + 6 && dx < halfWidth + (widths[otherIndex]! * PLAN_WIDTH_PX) / 2 + 8)
        return;
    }
    visible.push(index);
    accepted[index] = 1;
  }

  function setPlanScale(metresPerPixel: number, view?: PlanLabelView, selected?: string | null) {
    visible.length = 0;
    accepted.fill(0);
    const selectedIndex = selected ? labels.findIndex((label) => label.featureId === selected) : -1;
    if (selectedIndex >= 0) place(selectedIndex, metresPerPixel, view);
    for (let index = 0; index < labels.length; index++) {
      if (index === selectedIndex) continue;
      if (labels[index]!.detail && metresPerPixel > DETAIL_METRES_PER_PIXEL) continue;
      place(index, metresPerPixel, view);
    }
    const scale = (PLAN_WIDTH_PX * metresPerPixel) / LABEL_WIDTH;
    let index = 0;
    for (const mesh of meshes) {
      const material = mesh.material as THREE.ShaderMaterial;
      material.depthTest = false;
      mesh.frustumCulled = false;
      for (let slot = 0; slot < mesh.count; slot++, index++) {
        const [x, z] = labels[index]!.position;
        matrix.makeScale(accepted[index] ? scale : 0, widths[index]!, 1).setPosition(x, 0.5, z);
        mesh.setMatrixAt(slot, matrix);
      }
      mesh.instanceMatrix.needsUpdate = true;
    }
  }
  return { group, batchCount: meshes.length, labelCount: labels.length, setPlanScale };
}

export const BUILDING_LABELS_MAX_PER_ATLAS = MAX_LABELS_PER_ATLAS;
