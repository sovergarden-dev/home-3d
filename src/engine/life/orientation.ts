export interface OrientationSample {
  alpha: number;
  beta: number;
  gamma: number;
}

export type OrientationPermission = "granted" | "denied" | "unsupported";
export type OrientationStatus = OrientationPermission | "off";

export interface OrientationController {
  readonly supported: boolean;
  readonly permissionRequired: boolean;
  start(): Promise<OrientationPermission>;
  stop(): void;
  dispose(): void;
}

type OrientationWindow = Window & {
  DeviceOrientationEvent?: {
    requestPermission?: () => Promise<"granted" | "denied">;
  };
};

export function createOrientationController(
  onSample: (sample: OrientationSample) => void,
  suppliedWindow?: OrientationWindow,
  onStatus?: (status: OrientationStatus) => void,
): OrientationController {
  const win =
    suppliedWindow ?? (typeof window !== "undefined" ? (window as OrientationWindow) : undefined);
  const eventType = "deviceorientation";
  const supported = Boolean(win && "DeviceOrientationEvent" in win);
  const permissionRequired = Boolean(win?.DeviceOrientationEvent?.requestPermission);
  let active = false;
  let disposed = false;
  let epoch = 0;
  const listener = (event: Event) => {
    if (!active || disposed) return;
    const value = event as DeviceOrientationEvent;
    if ([value.alpha, value.beta, value.gamma].some((item) => typeof item !== "number")) return;
    onSample({ alpha: value.alpha ?? 0, beta: value.beta ?? 0, gamma: value.gamma ?? 0 });
  };
  const stop = () => {
    epoch += 1;
    active = false;
    win?.removeEventListener(eventType, listener);
    onStatus?.("off");
  };
  return {
    supported,
    permissionRequired,
    async start() {
      if (disposed) return "unsupported";
      if (!win || !supported) {
        onStatus?.("unsupported");
        return "unsupported";
      }
      if (active) return "granted";
      const requestEpoch = ++epoch;
      let permission: "granted" | "denied" = "granted";
      try {
        if (win.DeviceOrientationEvent?.requestPermission) {
          permission = await win.DeviceOrientationEvent.requestPermission();
        }
      } catch {
        permission = "denied";
      }
      if (requestEpoch !== epoch) return "denied";
      if (permission === "granted") {
        active = true;
        win.addEventListener(eventType, listener);
      }
      onStatus?.(permission);
      return permission;
    },
    stop,
    dispose() {
      disposed = true;
      stop();
    },
  };
}
