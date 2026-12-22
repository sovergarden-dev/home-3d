import { useEffect, useSyncExternalStore } from "react";
import { LogOut, Mouse, Pause, Play, Smartphone } from "lucide-react";
import { useAppStore } from "@/state/appStore";
import { useT } from "@/i18n";
import {
  getLifeStatus,
  getLifeServerStatus,
  sendLifeCommand,
  subscribeLifeStatus,
} from "@/engine/life/session";

export function PovOverlay({ isSynthetic }: { isSynthetic: boolean }) {
  const t = useT();
  const viewMode = useAppStore((s) => s.viewMode);
  const ridePaused = useAppStore((s) => s.ridePaused);
  const status = useSyncExternalStore(subscribeLifeStatus, getLifeStatus, getLifeServerStatus);
  const active = viewMode === "walk" || viewMode === "ride";
  useEffect(() => () => sendLifeCommand({ kind: "move", forward: 0, right: 0 }), []);
  if (!active) return null;
  const arrived = viewMode === "ride" && status.rideEnded;
  const rideAction = ridePaused ? t.life.resume : t.life.pause;
  const RideIcon = ridePaused ? Play : Pause;
  const guided = status.walkGuide === "playing" || status.walkGuide === "paused";
  const WalkIcon = status.walkGuide === "paused" ? Play : Pause;
  const walkAction = status.walkGuide === "paused" ? t.life.resumeWalk : t.life.pauseWalk;

  const moveButton = (label: string, forward: number, right: number, text: string) => (
    <button
      type="button"
      aria-label={label}
      className="ctl bg-secondary text-primary touch-none"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        sendLifeCommand({ kind: "move", forward, right });
      }}
      onPointerUp={() => sendLifeCommand({ kind: "move", forward: 0, right: 0 })}
      onPointerCancel={() => sendLifeCommand({ kind: "move", forward: 0, right: 0 })}
      onLostPointerCapture={() => sendLifeCommand({ kind: "move", forward: 0, right: 0 })}
      onKeyDown={(event) => {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          sendLifeCommand({ kind: "move", forward, right });
        }
      }}
      onKeyUp={() => sendLifeCommand({ kind: "move", forward: 0, right: 0 })}
      onBlur={() => sendLifeCommand({ kind: "move", forward: 0, right: 0 })}
    >
      {text}
    </button>
  );

  return (
    <section
      aria-label={t.viewMode[viewMode]}
      className="p9-pov-controls pointer-events-auto glass p-2 space-y-1"
    >
      <div className="flex flex-wrap gap-1 items-center">
        <span className="p9-style-label text-xs font-medium">{t.life.label}</span>
        {viewMode === "ride" && !arrived && (
          <button
            type="button"
            className="chip"
            aria-label={rideAction}
            title={rideAction}
            onClick={() => useAppStore.getState().setRidePaused(!ridePaused)}
            aria-pressed={ridePaused}
          >
            <RideIcon className="p9-action-icon" aria-hidden />
            <span>{rideAction}</span>
          </button>
        )}
        {viewMode === "walk" && guided && (
          <button
            type="button"
            aria-label={walkAction}
            title={walkAction}
            onClick={() => sendLifeCommand({ kind: "toggleWalkPause" })}
            className="chip"
          >
            <WalkIcon className="p9-action-icon" aria-hidden />
            <span>{walkAction}</span>
          </button>
        )}
        {viewMode === "walk" && !guided && (
          <button
            type="button"
            className="ctl px-2 text-xs"
            aria-label={t.life.lock}
            title={t.life.lock}
            onClick={() => sendLifeCommand({ kind: "pointerLock" })}
          >
            <Mouse className="p9-action-icon" aria-hidden />
            <span>{t.life.lock}</span>
          </button>
        )}
        <button
          type="button"
          className="chip"
          aria-label={t.life.exit}
          title={t.life.exit}
          onClick={() => useAppStore.getState().setViewMode("diorama")}
        >
          <LogOut className="p9-action-icon" aria-hidden />
          <span>{t.life.exit}</span>
        </button>
      </div>
      {arrived ? (
        <p role="status" className="text-xs max-w-72">
          {t.life.ended}
        </p>
      ) : (
        <p className="p9-help text-xs max-w-72">
          {guided ? t.life.walkHint : viewMode === "walk" ? t.life.walkHelp : t.life.rideHelp}
        </p>
      )}
      {viewMode === "walk" && status.walkGuide === "complete" && (
        <p role="status" className="text-xs">
          {t.life.walkDone}
        </p>
      )}
      {viewMode === "walk" ? (
        <div className="p9-directions flex gap-1">
          {moveButton(t.life.left, 0, -1, "←")}
          {moveButton(t.life.forward, 1, 0, "↑")}
          {moveButton(t.life.back, -1, 0, "↓")}
          {moveButton(t.life.right, 0, 1, "→")}
        </div>
      ) : arrived ? null : (
        <>
          <p className="p9-route text-xs max-w-72">
            {isSynthetic ? t.life.syntheticDestination : t.life.route}
          </p>
          <div className="p9-orientation-row flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="ctl px-2 text-xs"
              aria-label={t.life.tilt}
              title={t.life.tilt}
              onClick={() => sendLifeCommand({ kind: "orientation" })}
            >
              <Smartphone className="p9-action-icon" aria-hidden />
              <span>{t.life.tilt}</span>
            </button>
            <span role="status" className="block text-xs" data-orientation={status.orientation}>
              {status.orientation === "granted"
                ? t.life.tiltGranted
                : status.orientation === "denied"
                  ? t.life.tiltDenied
                  : status.orientation === "unsupported"
                    ? t.life.tiltUnsupported
                    : t.life.tiltOff}
            </span>
          </div>
        </>
      )}
    </section>
  );
}
