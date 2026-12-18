import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { createOrientationController } from "@/engine/life/orientation";
import { buildPovRoute, createPovController } from "@/engine/life/pov";
import type { WorldData } from "@/world/schema";

const base = {
  manifest: {
    schemaVersion: "1.0",
    datasetRevision: "test",
    units: "metres",
    frameConvention: "ENU_X_EAST_Y_UP_NEG_Z_NORTH",
    isSynthetic: true,
    chunks: [],
    assetHashes: {},
    licences: [],
    coverage: { quality: "synthetic", sourceCount: 1 },
  },
  lots: [],
  buildings: [],
};
const road = (
  localId: string,
  points: [number, number][],
  direction: "forward" | "reverse" | "both" = "both",
) => ({
  localId,
  polylineENU: points,
  roadClass: "residential",
  direction,
  carriagewayWidth: 4,
  sidewalkWidths: [1, 1],
  attributes: {},
});
const world = {
  ...base,
  roads: [
    road(
      "a",
      [
        [0, 0],
        [10, 0],
      ],
      "forward",
    ),
    road(
      "b",
      [
        [10, 0],
        [10, 10],
      ],
      "reverse",
    ),
  ],
} as unknown as WorldData;

function canvasStub() {
  const canvas = document.createElement("canvas");
  Object.assign(canvas, {
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => false),
  });
  return canvas;
}
function pointer(type: string, values: Record<string, number>) {
  const event = new MouseEvent(type, {
    bubbles: true,
    clientX: values["clientX"] ?? 0,
    clientY: values["clientY"] ?? 0,
  });
  Object.defineProperty(event, "pointerId", { value: values["pointerId"] ?? 1 });
  Object.defineProperty(event, "movementX", { value: values["movementX"] ?? 0 });
  Object.defineProperty(event, "movementY", { value: values["movementY"] ?? 0 });
  return event;
}

describe("P9 POV lifecycle", () => {
  it("handles pointer drag, pointer-lock Esc, blur, WASD release, ignored text input, and exact restore", () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(2, 8, 3);
    camera.quaternion.setFromEuler(new THREE.Euler(0.2, 0.4, 0.1));
    const target = new THREE.Vector3(4, 0, 5),
      originalPosition = camera.position.clone(),
      originalQuaternion = camera.quaternion.clone(),
      originalTarget = target.clone();
    const canvas = canvasStub();
    const controller = createPovController({ camera, canvas, world, orbitTarget: target });
    controller.setMode("walk");
    canvas.dispatchEvent(pointer("pointerdown", { pointerId: 1, clientX: 10, clientY: 10 }));
    canvas.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 30, clientY: 10 }));
    canvas.dispatchEvent(pointer("pointerup", { pointerId: 1 }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w" }));
    controller.update(0.1);
    const moved = camera.position.clone();
    const velocityWhileHeld = Math.hypot(
      controller.diagnostics().velocity.x,
      controller.diagnostics().velocity.z,
    );
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "w" }));
    controller.update(0.1);
    const afterRelease = camera.position.clone();
    expect(
      Math.hypot(controller.diagnostics().velocity.x, controller.diagnostics().velocity.z),
    ).toBeLessThan(velocityWhileHeld);
    const input = document.createElement("input");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "w", bubbles: true }));
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "w" }));
    controller.setMode("walk");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(controller.diagnostics().mode).toBeNull();
    expect(camera.position.equals(originalPosition)).toBe(true);
    expect(camera.quaternion.equals(originalQuaternion)).toBe(true);
    expect(target.equals(originalTarget)).toBe(true);
    controller.dispose();
  });

  it("builds finite continuous route segments respecting forward/reverse edges and ride completion", () => {
    const route = buildPovRoute(world);
    expect(route.length).toBeGreaterThan(0);
    for (let i = 0; i < route.length; i++) {
      const segment = route[i]!;
      expect(
        [segment.ax, segment.az, segment.bx, segment.bz, segment.length].every(Number.isFinite),
      ).toBe(true);
      expect(segment.length).toBeGreaterThan(0);
      if (i)
        expect(
          Math.hypot(segment.ax - route[i - 1]!.bx, segment.az - route[i - 1]!.bz),
        ).toBeLessThan(0.001);
    }
    const camera = new THREE.PerspectiveCamera();
    const controller = createPovController({
      camera,
      canvas: canvasStub(),
      world,
      reducedMotion: true,
    });
    controller.setMode("ride");
    for (let i = 0; i < 1000 && !controller.diagnostics().rideEnded; i++) controller.update(0.1);
    expect(controller.diagnostics().rideEnded).toBe(true);
    expect(Number.isFinite(camera.position.x) && Number.isFinite(camera.position.z)).toBe(true);
    controller.dispose();
  });

  it("waits on the route when traffic crosses the camera, then resumes without a jump", () => {
    const camera = new THREE.PerspectiveCamera();
    const traffic = [{ minX: 4, maxX: 6, minZ: -1, maxZ: 1 }];
    const pov = createPovController({
      camera,
      canvas: canvasStub(),
      world,
      dynamicObstacles: traffic,
    });
    try {
      pov.setMode("ride");
      for (let i = 0; i < 25; i++) pov.update(0.1);
      expect(camera.position.x).toBeCloseTo(3.65, 3);
      traffic[0]!.minX = 1;
      pov.update(0.1);
      expect(camera.position.z).toBe(0);
      expect(camera.position.x).toBeCloseTo(3.65, 3);
      expect(pov.diagnostics().rideEnded).toBe(false);
      traffic.length = 0;
      const stop = camera.position.x;
      pov.pause();
      pov.update(0.1);
      expect(camera.position.x).toBe(stop);
      pov.pause(false);
      for (let i = 0; i < 30; i++) {
        const previous = camera.position.x;
        pov.update(0.1);
        expect(camera.position.x - previous).toBeGreaterThanOrEqual(0);
        expect(camera.position.x - previous).toBeLessThanOrEqual(0.400001);
      }
      expect(pov.diagnostics().rideEnded).toBe(true);
      expect(camera.position.x).toBeCloseTo(10);
      pov.setMode("walk");
      expect(pov.diagnostics().rideEnded).toBe(false);
      expect(pov.diagnostics().rideLabel).toBeNull();
    } finally {
      pov.dispose();
    }
  });

  it.each([
    {
      wallX: -0.24,
      wallZ: -0.24,
      start: 0.01475,
      obstacle: { minX: 3, maxX: 4, minZ: -1, maxZ: 1 },
      stop: 2.65,
    },
    {
      wallX: -0.24,
      wallZ: -0.24,
      start: 0.01475,
      obstacle: { minX: 0.15, maxX: 0.2, minZ: 0.336, maxZ: 1 },
      stop: 0.052,
    },
    {
      wallX: 0.15,
      wallZ: -0.336,
      start: 0.248,
      obstacle: { minX: 3, maxX: 4, minZ: -1, maxZ: 1 },
      stop: 2.65,
    },
  ])(
    "clears the starting wall at $start m and stops at $stop m",
    ({ wallX, wallZ, start, obstacle, stop }) => {
      const camera = new THREE.PerspectiveCamera();
      const pov = createPovController({
        camera,
        canvas: canvasStub(),
        world,
        obstacles: [{ minX: -2, maxX: wallX, minZ: -2, maxZ: wallZ }, obstacle],
      });
      try {
        pov.setMode("ride");
        expect(pov.diagnostics().rideEnded).toBe(false);
        expect(camera.position.x).toBeCloseTo(start, 3);
        expect(camera.position.z).toBe(0);
        for (let tick = 0; tick < 20; tick++) pov.update(0.1);
        expect(pov.diagnostics().rideEnded).toBe(true);
        expect(camera.position.x).toBeCloseTo(stop, 3);
      } finally {
        pov.dispose();
      }
    },
  );

  it("starts inside the playable part of a road that enters through the package boundary", () => {
    const camera = new THREE.PerspectiveCamera();
    const scene: WorldData = {
      ...world,
      manifest: {
        ...world.manifest,
        chunks: [{ localId: "c", bounds: [-0.34, -2, 12, 2], tier: "core" }],
      },
    };
    const pov = createPovController({ camera, canvas: canvasStub(), world: scene });
    try {
      pov.setMode("ride");
      expect(camera.position.x).toBeCloseTo(0.01);
      expect(pov.diagnostics().rideEnded).toBe(false);
      for (let tick = 0; tick < 40; tick++) pov.update(0.1);
      expect(pov.diagnostics().rideEnded).toBe(true);
      expect(camera.position.x).toBeCloseTo(10);
    } finally {
      pov.dispose();
    }
  });

  it("finishes a clipped first segment and rechecks the remaining ride on layer changes", () => {
    const camera = new THREE.PerspectiveCamera();
    const scene: WorldData = {
      ...world,
      manifest: {
        ...world.manifest,
        chunks: [{ localId: "c", bounds: [-5, -5, 8, 5], tier: "core" }],
      },
    };
    const pov = createPovController({ camera, canvas: canvasStub(), world: scene });
    try {
      pov.setMode("ride");
      for (let i = 0; i < 30; i++) pov.update(0.1);
      expect(camera.position.x).toBeCloseTo(7.65, 3);
      expect(pov.diagnostics().rideEnded).toBe(true);
      pov.setMode(null);
      pov.setMode("ride");
      pov.update(0.1);
      const start = camera.position.x;
      pov.setObstacles([{ minX: 4, maxX: 5, minZ: -2, maxZ: 2 }]);
      expect(camera.position.x).toBe(start);
      for (let i = 0; i < 30; i++) pov.update(0.1);
      expect(camera.position.x).toBeCloseTo(3.65, 3);
      expect(pov.diagnostics().rideEnded).toBe(true);
    } finally {
      pov.dispose();
    }
  });

  it.each(["walk", "ride"] as const)(
    "uses the configured observer span for dynamic obstacle callbacks in %s mode",
    (mode) => {
      const camera = new THREE.PerspectiveCamera();
      const eyeHeight = 1.2;
      const obstacles = [
        { minX: 1, maxX: 2, minZ: -1, maxZ: 1, minY: eyeHeight, maxY: 4 },
        { minX: 3, maxX: 4, minZ: -1, maxZ: 1, minY: -2, maxY: 0 },
        { minX: 5, maxX: 6, minZ: -1, maxZ: 1, minY: -1, maxY: 0.15 },
      ];
      const controller = createPovController({
        camera,
        canvas: canvasStub(),
        world,
        eyeHeight,
        dynamicObstacles: () => obstacles,
      });
      try {
        controller.setMode(mode);
        controller.move({ x: 0, z: 1 });
        for (let tick = 0; tick < 30; tick++) controller.update(0.1);
        expect(camera.position.x).toBeCloseTo(4.65, 3);
        expect(controller.diagnostics().collisions).toBeGreaterThan(0);
      } finally {
        controller.dispose();
      }
    },
  );

  it("starts walking on the first key and releases movement even after focus moves to a control", () => {
    const canvas = canvasStub();
    canvas.tabIndex = 0;
    const control = document.createElement("button");
    document.body.append(control, canvas);
    const camera = new THREE.PerspectiveCamera();
    const pov = createPovController({ camera, canvas, world });
    try {
      control.focus();
      pov.setMode("walk");
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", bubbles: true }),
      );
      pov.update(0.1);
      expect(camera.position.x).toBeGreaterThan(0);
      const stop = camera.position.clone();
      control.focus();
      control.dispatchEvent(new KeyboardEvent("keyup", { key: "w", bubbles: true }));
      pov.update(0.1);
      expect(camera.position.equals(stop)).toBe(true);
      const shortcut = new KeyboardEvent("keydown", {
        key: "s",
        ctrlKey: true,
        cancelable: true,
        bubbles: true,
      });
      canvas.dispatchEvent(shortcut);
      expect(shortcut.defaultPrevented).toBe(false);
    } finally {
      pov.dispose();
      control.remove();
      canvas.remove();
    }
  });

  it("ends opt-in tilt on arrival or when switching directly from riding to walking", async () => {
    vi.stubGlobal("DeviceOrientationEvent", class {});
    const camera = new THREE.PerspectiveCamera();
    const onOrientationChange = vi.fn();
    const pov = createPovController({ camera, canvas: canvasStub(), world, onOrientationChange });
    try {
      pov.setMode("ride");
      expect(await pov.requestOrientationPermission()).toBe("granted");
      pov.setMode("walk");
      pov.update(0);
      window.dispatchEvent(
        Object.assign(new Event("deviceorientation"), { alpha: 0, beta: 0, gamma: 20 }),
      );
      expect(pov.active()).toBe(false);
      expect(onOrientationChange).toHaveBeenLastCalledWith("off");
      pov.setMode("ride");
      await pov.requestOrientationPermission();
      expect(onOrientationChange).toHaveBeenLastCalledWith("granted");
      for (let i = 0; i < 40; i++) pov.update(0.1);
      expect(pov.diagnostics().rideEnded).toBe(true);
      expect(onOrientationChange).toHaveBeenLastCalledWith("off");
    } finally {
      pov.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("does not reattach orientation after stop while permission is pending", async () => {
    let resolve!: (value: "granted" | "denied") => void;
    const listeners = new Map<string, EventListener>();
    const suppliedWindow = {
      DeviceOrientationEvent: {
        requestPermission: () =>
          new Promise<"granted" | "denied">((r) => {
            resolve = r;
          }),
      },
      addEventListener: (type: string, cb: EventListener) => listeners.set(type, cb),
      removeEventListener: (type: string) => listeners.delete(type),
    } as unknown as Window;
    const samples: number[] = [];
    const onStatus = vi.fn();
    const controller = createOrientationController(() => samples.push(1), suppliedWindow, onStatus);
    const pending = controller.start();
    controller.stop();
    resolve("granted");
    expect(await pending).toBe("denied");
    expect(onStatus.mock.calls).toEqual([["off"]]);
    listeners.get("deviceorientation")?.(new Event("deviceorientation"));
    expect(samples).toHaveLength(0);
    controller.dispose();
  });

  it("ignores window keyboard controls in walk and ride while main is inert or startup input is blocked", () => {
    const host = document.createElement("main");
    host.setAttribute("inert", "");
    const canvas = canvasStub();
    host.appendChild(canvas);
    document.body.appendChild(host);
    let blocked = false;
    const camera = new THREE.PerspectiveCamera();
    const controller = createPovController({
      camera,
      canvas,
      world,
      isInputBlocked: () => blocked,
    });
    try {
      controller.setMode("walk");
      const inertWalkKey = new KeyboardEvent("keydown", { key: "w", cancelable: true });
      window.dispatchEvent(inertWalkKey);
      controller.update(0.1);
      expect(inertWalkKey.defaultPrevented).toBe(false);
      expect(
        Math.hypot(controller.diagnostics().velocity.x, controller.diagnostics().velocity.z),
      ).toBe(0);

      const inertEsc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      window.dispatchEvent(inertEsc);
      expect(inertEsc.defaultPrevented).toBe(false);
      expect(controller.diagnostics().mode).toBe("walk");

      host.removeAttribute("inert");
      blocked = true;
      controller.setMode("ride");
      const blockedRideEsc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      window.dispatchEvent(blockedRideEsc);
      expect(blockedRideEsc.defaultPrevented).toBe(false);
      expect(controller.diagnostics().mode).toBe("ride");

      blocked = false;
      controller.setMode("walk");
      const activeWalkKey = new KeyboardEvent("keydown", { key: "w", cancelable: true });
      window.dispatchEvent(activeWalkKey);
      controller.update(0.1);
      expect(activeWalkKey.defaultPrevented).toBe(true);
      expect(
        Math.hypot(controller.diagnostics().velocity.x, controller.diagnostics().velocity.z),
      ).toBeGreaterThan(0);
      // Releasing a pre-recovery key must not leave movement latched after the splash.
      blocked = true;
      const release = new KeyboardEvent("keyup", { key: "w", cancelable: true });
      window.dispatchEvent(release);
      expect(release.defaultPrevented).toBe(false);
      blocked = false;
      controller.update(0.1);
      expect(
        Math.hypot(controller.diagnostics().velocity.x, controller.diagnostics().velocity.z),
      ).toBe(0);

      const activeEsc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      window.dispatchEvent(activeEsc);
      expect(activeEsc.defaultPrevented).toBe(true);
      expect(controller.diagnostics().mode).toBeNull();
    } finally {
      controller.dispose();
      host.remove();
    }
  });
});

it("delivers complete orientation samples once while active and releases the listener on stop", async () => {
  const events = Object.assign(new EventTarget(), { DeviceOrientationEvent: {} });
  const onSample = vi.fn();
  const controller = createOrientationController(onSample, events as unknown as Window);
  const emit = (alpha: number | null) =>
    events.dispatchEvent(
      Object.assign(new Event("deviceorientation"), { alpha, beta: 1, gamma: 2 }),
    );
  try {
    expect(await controller.start()).toBe("granted");
    expect(await controller.start()).toBe("granted");
    emit(null);
    expect(onSample).toHaveBeenCalledTimes(0);
    emit(3);
    expect(onSample).toHaveBeenCalledTimes(1);
    expect(onSample).toHaveBeenLastCalledWith({ alpha: 3, beta: 1, gamma: 2 });
    controller.stop();
    emit(4);
    expect(onSample).toHaveBeenCalledTimes(1);
  } finally {
    controller.dispose();
  }
});

it("denies orientation when the platform permission request rejects", async () => {
  const events = Object.assign(new EventTarget(), {
    DeviceOrientationEvent: {
      requestPermission: () => Promise.reject(new Error("permission unavailable")),
    },
  });
  const sample = vi.fn();
  const controller = createOrientationController(sample, events as unknown as Window);
  try {
    expect(await controller.start()).toBe("denied");
    events.dispatchEvent(
      Object.assign(new Event("deviceorientation"), { alpha: 1, beta: 2, gamma: 3 }),
    );
    expect(sample).toHaveBeenCalledTimes(0);
  } finally {
    controller.dispose();
  }
});
