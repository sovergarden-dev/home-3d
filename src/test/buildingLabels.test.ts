import { afterEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  BUILDING_LABELS_MAX_PER_ATLAS,
  createBuildingLabelBatches,
} from "@/engine/world/buildingLabels";

const originalDocument = globalThis.document;
const originalUserAgent = globalThis.navigator?.userAgent;

function installCanvasDocument() {
  const context = {
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    fill() {},
    fillRect() {},
    fillText: vi.fn(),
    measureText: (text: string) => ({ width: text.length * 10 }),
    beginPath() {},
    roundRect() {},
    save() {},
    restore() {},
    translate() {},
  } as unknown as CanvasRenderingContext2D;
  globalThis.document = {
    createElement() {
      return {
        width: 0,
        height: 0,
        getContext: () => context,
      } as unknown as HTMLCanvasElement;
    },
  } as unknown as Document;
  if (globalThis.navigator) {
    Object.defineProperty(globalThis.navigator, "userAgent", {
      configurable: true,
      value: "vitest",
    });
  }
  return context;
}

afterEach(() => {
  globalThis.document = originalDocument;
  if (globalThis.navigator && originalUserAgent !== undefined) {
    Object.defineProperty(globalThis.navigator, "userAgent", {
      configurable: true,
      value: originalUserAgent,
    });
  }
});

describe("building label atlas batches", () => {
  it("uses the visible street segment, clears the HUD on pan and prioritises the selected feature", () => {
    installCanvasDocument();
    const resources: { dispose(): void }[] = [];
    const batch = createBuildingLabelBatches(
      [
        { text: "Main", position: [-21, 0] },
        { text: "Main", position: [0, 0] },
        { text: "Art", position: [13, 0] },
        { text: "Cinema", position: [1, 0], featureId: "cinema", detail: true },
      ],
      resources,
    )!;
    try {
      const mesh = batch.group.children[0] as THREE.InstancedMesh;
      const view = {
        centreX: 0,
        centreZ: 0,
        width: 320,
        height: 320,
        blocked: [{ left: 0, top: 120, right: 74, bottom: 200 }],
      };
      const visible = () =>
        Array.from({ length: mesh.count }, (_, i) => mesh.instanceMatrix.array[i * 16]! > 0);
      batch.setPlanScale(0.2, view);
      expect(visible()).toEqual([false, true, true, false]);
      batch.setPlanScale(0.2, view, "cinema");
      expect(visible()).toEqual([false, false, true, true]);
      batch.setPlanScale(0.2, { ...view, centreX: -27 });
      expect(visible()).toEqual([true, false, false, false]);
    } finally {
      resources.forEach((resource) => resource.dispose());
    }
  });

  it("spaces street names at the plan scale and restores detail when zooming in", () => {
    installCanvasDocument();
    const resources: { dispose(): void }[] = [];
    const batch = createBuildingLabelBatches(
      [
        { text: "Main", position: [0, 0] },
        { text: "Main", position: [0, 40] },
        { text: "Other", position: [2, 1] },
        { text: "Side", position: [0, 81], detail: true },
      ],
      resources,
    )!;
    try {
      const mesh = batch.group.children[0] as THREE.InstancedMesh;
      const matrix = new THREE.Matrix4();
      const scales = (metresPerPixel: number) => {
        batch.setPlanScale(metresPerPixel);
        return Array.from({ length: mesh.count }, (_, index) => {
          mesh.getMatrixAt(index, matrix);
          return matrix.elements[0]! / metresPerPixel;
        });
      };
      expect(scales(0.5)).toEqual([18, 0, 0, 0]);
      expect(scales(0.125)).toEqual([18, 18, 0, 18]);
      expect(scales(0.5)).toEqual([18, 0, 0, 0]);
    } finally {
      resources.forEach((resource) => resource.dispose());
    }
  });

  it("shares a tile for identical text while keeping every street at its own location", () => {
    const context = installCanvasDocument();
    const labels = Array.from({ length: 18 }, (_, index) => ({
      text: index === 1 ? "Lối sang đường cạnh công viên" : "Hẻm nội bộ",
      position: [index, index * 2] as [number, number],
    }));
    const resources: { dispose(): void }[] = [];
    const result = createBuildingLabelBatches(labels, resources)!;
    const mesh = result.group.children[0] as THREE.InstancedMesh;
    const material = mesh.material as THREE.ShaderMaterial;
    const atlas = material.uniforms["map"]!.value as THREE.CanvasTexture;
    try {
      expect(context.fillText).toHaveBeenCalledTimes(2);
      expect(context.fillText).toHaveBeenCalledWith("Lối sang đường cạnh…", 128, 24, 236);
      expect(atlas.image).toMatchObject({ width: 512, height: 48 });
      expect(atlas.generateMipmaps).toBe(false);
      const uv = mesh.geometry.getAttribute("labelUv");
      expect(uv.getX(0)).not.toBe(uv.getX(1));
      expect(uv.array.slice(0, 4)).toEqual(uv.array.slice(17 * 4, 18 * 4));
      const matrix = new THREE.Matrix4();
      mesh.getMatrixAt(17, matrix);
      expect(matrix.elements.slice(12, 15)).toEqual([17, 0.5, 34]);
      expect(mesh.count).toBe(18);
    } finally {
      resources.forEach((resource) => resource.dispose());
    }
    expect(atlas.image).toMatchObject({ width: 0, height: 0 });
  });

  it("uses at most ceil(N/336) instanced batches with bounded atlas UVs", () => {
    const context = installCanvasDocument();
    const labels = Array.from({ length: BUILDING_LABELS_MAX_PER_ATLAS + 2 }, (_, index) => ({
      text: `building-${index}`,
      position: [index, index * 2] as [number, number],
    }));
    const source = structuredClone(labels);
    const disposables: THREE.Texture[] = [];
    const result = createBuildingLabelBatches(labels, disposables);

    expect(result?.batchCount).toBe(2);
    expect(result?.batchCount).toBeLessThanOrEqual(Math.ceil(labels.length / 336));
    expect(result?.labelCount).toBe(labels.length);
    expect(result?.group.children.every((child) => child instanceof THREE.InstancedMesh)).toBe(
      true,
    );
    result?.group.children.forEach((child, batchIndex) => {
      const mesh = child as THREE.InstancedMesh;
      expect(mesh.count).toBeLessThanOrEqual(BUILDING_LABELS_MAX_PER_ATLAS);
      const uv = mesh.geometry.getAttribute("labelUv");
      for (let index = 0; index < uv.count; index += 1) {
        expect(uv.getX(index)).toBeGreaterThanOrEqual(0);
        expect(uv.getY(index)).toBeGreaterThanOrEqual(0);
        expect(uv.getX(index) + uv.getZ(index)).toBeLessThanOrEqual(1);
        expect(uv.getY(index) + uv.getW(index)).toBeLessThanOrEqual(1);
      }
      const matrix = new THREE.Matrix4();
      mesh.getMatrixAt(0, matrix);
      expect(matrix.elements[12]).toBe(batchIndex * BUILDING_LABELS_MAX_PER_ATLAS);
      expect(matrix.elements[13]).toBe(0.5);
    });
    expect(labels).toEqual(source);
    expect(context.fillText).toHaveBeenCalledWith("building-0", 128, 24, 236);
    const firstMesh = result!.group.children[0] as THREE.InstancedMesh;
    const disposed = vi.fn();
    firstMesh.addEventListener("dispose", disposed);
    expect(firstMesh.boundingSphere!.radius).toBeGreaterThan(4);
    expect((firstMesh.material as THREE.ShaderMaterial).uniforms["fogColor"]).toBeDefined();
    expect(disposables).toHaveLength(8);
    disposables.forEach((resource) => resource.dispose());
    expect(disposed).toHaveBeenCalledOnce();
  });

  it("returns the canvas-unavailable fallback signal without changing source text", () => {
    globalThis.document = undefined as unknown as Document;
    const result = createBuildingLabelBatches(
      [{ text: "exact-building-id", position: [1, 2] }],
      [],
    );
    expect(result).toBeNull();
  });
});
