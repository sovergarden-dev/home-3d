import { worldDataProvider } from "@/world/privateWorldSession";
import { useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAppStore, type SceneDetailPreference } from "@/state/appStore";
import { useT } from "@/i18n";
import {
  getLifeStatus,
  getLifeServerStatus,
  sendLifeCommand,
  subscribeLifeStatus,
} from "@/engine/life/session";
import { PovOverlay } from "./PovOverlay";

const detailChoices: SceneDetailPreference[] = ["auto", "low", "mid", "high"];

export function LifeControls() {
  const t = useT();
  const { lifeEnabled, detailTier, trafficTier, lifeDensity, soundOn } = useAppStore(
    useShallow((s) => ({
      lifeEnabled: s.lifeEnabled,
      detailTier: s.detailTier,
      trafficTier: s.trafficTier,
      lifeDensity: s.lifeDensity,
      soundOn: s.soundOn,
    })),
  );
  const status = useSyncExternalStore(subscribeLifeStatus, getLifeStatus, getLifeServerStatus);
  return (
    <div className="space-y-2 border-t border-border pt-2" data-testid="life-controls">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          role="switch"
          aria-checked={lifeEnabled}
          onClick={() => useAppStore.getState().setLifeEnabled(!lifeEnabled)}
          className="chip px-3 text-xs"
        >
          {t.life.layer}
        </button>
        <button
          type="button"
          className="chip px-3 text-xs"
          aria-pressed={soundOn}
          onClick={() => {
            sendLifeCommand({ kind: "soundGesture" });
            useAppStore.getState().toggleSound();
          }}
        >
          {t.sound}
        </button>
        <span className="text-xs text-muted-foreground">
          {t.life.label} · {t.life.audio}
        </span>
      </div>
      <label className="flex items-center justify-between gap-2 text-xs">
        {t.life.trafficLimit}
        <select
          value={trafficTier}
          onChange={(event) =>
            useAppStore.getState().setTrafficTier(event.target.value as SceneDetailPreference)
          }
          className="min-h-11 rounded-xl bg-secondary px-2 text-primary"
        >
          {detailChoices.map((tier) => (
            <option key={tier} value={tier}>
              {t.life.tiers[tier]}
            </option>
          ))}
        </select>
      </label>
      <div role="group" className="flex flex-wrap items-center gap-1" aria-label={t.life.density}>
        <span className="mr-auto text-xs">{t.life.density}</span>
        {[0.25, 0.5, 1].map((density) => (
          <button
            type="button"
            key={density}
            aria-pressed={lifeDensity === density}
            onClick={() => useAppStore.getState().setLifeDensity(density)}
            className="chip min-w-11 px-2 text-xs"
          >
            {density * 100}%
          </button>
        ))}
      </div>
      <div role="group" className="flex flex-wrap items-center gap-1" aria-label={t.life.graphics}>
        <span className="w-full text-xs">{t.life.graphics}</span>
        {detailChoices.map((tier) => (
          <button
            key={tier}
            type="button"
            aria-pressed={detailTier === tier}
            onClick={() => useAppStore.getState().setDetailTier(tier)}
            className="chip min-w-11 flex-1 px-2 text-xs"
          >
            {t.life.tiers[tier]}
          </button>
        ))}
      </div>
      {status.reason && (
        <p role="status" className="text-xs">
          {t.life.noGraph}
        </p>
      )}
    </div>
  );
}

export function PovControls({
  worldSource = "private",
}: {
  worldSource?: "private" | "home";
} = {}) {
  const world = useSyncExternalStore(
    worldDataProvider.subscribe,
    worldDataProvider.getSnapshot,
    worldDataProvider.getSnapshot,
  );
  const isSynthetic =
    worldSource === "home"
      ? false
      : world.mode === "fixture" || ("world" in world && world.world.manifest.isSynthetic);
  return <PovOverlay isSynthetic={isSynthetic} />;
}
