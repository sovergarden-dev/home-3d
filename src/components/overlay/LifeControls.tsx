import { worldDataProvider } from "@/world/privateWorldSession";
import { useSyncExternalStore } from "react";
import { useAppStore, type SceneDetailPreference } from "@/state/appStore";
import { useT } from "@/i18n";
import { getLifeStatus, getLifeServerStatus, subscribeLifeStatus } from "@/engine/life/session";
import { PovOverlay } from "./PovOverlay";

const detailChoices: SceneDetailPreference[] = ["auto", "low", "mid", "high"];

export function LifeControls() {
  const t = useT();
  const state = useAppStore();
  const status = useSyncExternalStore(subscribeLifeStatus, getLifeStatus, getLifeServerStatus);
  return (
    <div className="space-y-2 border-t border-border pt-2" data-testid="life-controls">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          role="switch"
          aria-checked={state.lifeEnabled}
          onClick={() => state.setLifeEnabled(!state.lifeEnabled)}
          className="chip"
        >
          {t.life.layer}
        </button>
        <span className="text-xs text-muted-foreground">
          {t.life.label} · {t.life.audio}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1" aria-label={t.life.density}>
        <span className="mr-1 text-xs text-muted-foreground">{t.life.density}</span>
        {detailChoices.map((tier) => (
          <button
            key={tier}
            type="button"
            aria-pressed={state.detailTier === tier}
            onClick={() => state.setDetailTier(tier)}
            className="chip px-2.5 text-xs"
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
