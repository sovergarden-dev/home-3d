import {
  Camera,
  Clock,
  Download,
  Footprints,
  Link2,
  SlidersHorizontal,
  Sparkles,
  Sunset,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  getLifeServerStatus,
  getLifeStatus,
  sendLifeCommand,
  subscribeLifeStatus,
} from "@/engine/life/session";
import { SITE_CONFIG } from "@/config/site";
import { useT } from "@/i18n";
import { useAppStore, type Festival } from "@/state/appStore";
import { CAMERA_PRESETS, readCurrentCameraPose, type CameraPresetId } from "@/world/cameraPresets";
import { Dock } from "./Dock";
import { LifeControls } from "./LifeControls";

const FESTIVAL_OPTIONS: readonly Festival[] = ["normal", "tet", "midautumn"];

const PRESET_LABEL_KEY: Record<
  CameraPresetId,
  "homeFacade" | "intersection" | "tranHungDao" | "overview"
> = {
  "home-facade": "homeFacade",
  intersection: "intersection",
  "tran-hung-dao": "tranHungDao",
  overview: "overview",
};

function formatTimeHHMM(minutes: number) {
  const safe = ((Math.round(minutes) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(safe / 60)).padStart(2, "0");
  const mm = String(safe % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function SceneExtras({ compact = false }: { compact?: boolean }) {
  const t = useT();
  const ready = useAppStore((s) => s.sceneStatus === "ready");
  const { walkAvailable } = useSyncExternalStore(
    subscribeLifeStatus,
    getLifeStatus,
    getLifeServerStatus,
  );
  const minutes = useAppStore((s) => s.timeOfDayMinutes);
  const selectedDate = useAppStore((s) => s.selectedDate);
  const realTimeEnabled = useAppStore((s) => s.realTimeEnabled);
  const festival = useAppStore((s) => s.festival);
  const setMinutes = useAppStore((s) => s.setTimeOfDayMinutes);
  const setRealTimeEnabled = useAppStore((s) => s.setRealTimeEnabled);
  const setFestival = useAppStore((s) => s.setFestival);
  const flyToCamera = useAppStore((s) => s.flyToCamera);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !containerRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setOpen(false);
        toggleRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const sunsetActive = !realTimeEnabled && minutes >= 1020 && minutes < 1110;
  const active = open || sunsetActive || realTimeEnabled || festival !== "normal";

  const handleSavePostcard = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      const { createPostcard, shareOrDownload } = await import("@/memories/postcard");
      const result = await createPostcard({
        ward: t.homePinSubtitle,
        date: selectedDate,
        minutes,
        mobile: true,
      });
      await shareOrDownload(result, "pho-nha-minh-2k.png", false);
      setNotice(t.extras.postcardSaved);
    } catch {
      setNotice(t.extras.postcardError);
    } finally {
      setSaving(false);
    }
  };

  const handleCopyViewLink = async () => {
    if (!ready) return;
    const { buildMemoryHash } = await import("@/memories/deepLink");
    const pose = readCurrentCameraPose();
    const hash = buildMemoryHash({
      ...(pose ? { pose } : {}),
      time: minutes,
    });
    window.history.replaceState(null, "", hash);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(window.location.href);
        setNotice(t.extras.linkCopied);
        return;
      }
    } catch {
      /* Fallback to address bar update notice when clipboard permission is unavailable. */
    }
    setNotice(t.extras.linkUpdated);
  };

  return (
    <>
      {compact && !open && <Dock />}
      <div
        ref={containerRef}
        className="h6-scene-extras pointer-events-none relative flex items-end self-stretch"
      >
        {open && (
          <div
            id="scene-extras-popover"
            ref={panelRef}
            tabIndex={-1}
            role="dialog"
            aria-label={t.extras.label}
            className="glass pointer-events-auto absolute bottom-full right-0 mb-2 flex w-80 flex-col gap-2 overflow-y-auto overscroll-contain rounded-2xl bg-background p-3 shadow-lg"
          >
            {compact && <Dock />}
            {ready && walkAvailable && (
              <div>
                <button
                  type="button"
                  data-testid="street-walk"
                  className="chip w-full justify-start gap-2 px-3 text-xs"
                  onClick={() => {
                    setOpen(false);
                    sendLifeCommand({ kind: "startStreetWalk" });
                  }}
                >
                  <Footprints className="h-4 w-4" aria-hidden />
                  {t.life.streetWalk}
                </button>
                <p className="px-1 pt-1 text-xs text-muted-foreground">{t.life.walkHint}</p>
              </div>
            )}
            <div className="flex flex-col gap-1 px-1 py-1">
              <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                <span>{t.timeSlider}</span>
                <span data-testid="time-scrubber-value" className="tabular-nums text-foreground">
                  {formatTimeHHMM(minutes)}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={1435}
                step={5}
                value={Math.min(1435, Math.max(0, Math.round(minutes / 5) * 5))}
                data-testid="time-scrubber"
                aria-label={t.timeSlider}
                onChange={(event) => {
                  setRealTimeEnabled(false);
                  setMinutes(Number(event.target.value));
                }}
                className="h-11 w-full cursor-pointer accent-primary"
              />
            </div>
            <button
              type="button"
              data-testid="sunset-preset-toggle"
              aria-pressed={sunsetActive}
              onClick={() => {
                setRealTimeEnabled(false);
                setMinutes(SITE_CONFIG.sunsetMinutes);
                setOpen(false);
              }}
              className="chip min-h-11 justify-start gap-2 px-3 text-xs font-medium"
            >
              <Sunset className="h-4 w-4 shrink-0" />
              <span>{t.extras.sunset1745}</span>
            </button>
            <button
              type="button"
              data-testid="live-clock-toggle"
              aria-pressed={realTimeEnabled}
              onClick={() => setRealTimeEnabled(!realTimeEnabled)}
              className="chip min-h-11 justify-start gap-2 px-3 text-xs font-medium"
            >
              <Clock className="h-4 w-4 shrink-0" />
              <span>{t.extras.liveClock}</span>
            </button>

            <LifeControls />
            <div className="mt-0.5 border-t border-border/60 pt-1.5">
              <div className="mb-1 flex items-center gap-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                <Camera className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{t.extras.cameraPresetsTitle}</span>
              </div>
              <div className="grid grid-cols-2 gap-1">
                {CAMERA_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={!ready}
                    data-testid={`camera-preset-${preset.id}`}
                    onClick={() => {
                      flyToCamera(preset.fly);
                      setOpen(false);
                    }}
                    className="chip justify-start whitespace-normal px-2.5 text-left text-xs font-medium disabled:opacity-50"
                  >
                    {t.extras.cameraPresets[PRESET_LABEL_KEY[preset.id]]}
                  </button>
                ))}
              </div>
            </div>

            <div
              role="radiogroup"
              aria-label={t.tabs.festival}
              className="mt-0.5 border-t border-border/60 pt-1.5"
            >
              <div className="mb-1 flex items-center gap-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{t.tabs.festival}</span>
              </div>
              <div className="flex flex-wrap gap-1">
                {FESTIVAL_OPTIONS.map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    data-testid={`festival-${option}`}
                    aria-checked={festival === option}
                    onClick={() => setFestival(option)}
                    className="chip px-2.5 text-xs font-medium"
                  >
                    {t.festival[option]}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              data-testid="copy-view-link-btn"
              disabled={!ready}
              onClick={handleCopyViewLink}
              className="chip mt-0.5 min-h-11 justify-start gap-2 border-t border-border/60 px-3 text-xs font-medium disabled:opacity-50"
            >
              <Link2 className="h-4 w-4 shrink-0" />
              <span>{t.extras.copyViewLink}</span>
            </button>

            <button
              type="button"
              data-testid="postcard-download-btn"
              disabled={!ready || saving}
              onClick={handleSavePostcard}
              className="chip min-h-11 justify-start gap-2 px-3 text-xs font-medium disabled:opacity-50"
            >
              <Download className="h-4 w-4 shrink-0" />
              <span>{saving ? t.extras.savingPostcard : t.extras.savePostcard}</span>
            </button>
            {notice && (
              <p role="status" className="px-1 text-[11px] text-muted-foreground">
                {notice}
              </p>
            )}
          </div>
        )}
        <button
          type="button"
          data-testid="scene-extras-toggle"
          ref={toggleRef}
          aria-expanded={open}
          aria-controls="scene-extras-popover"
          aria-label={t.extras.label}
          title={t.extras.label}
          onClick={() => setOpen((value) => !value)}
          className={
            active
              ? "ctl pointer-events-auto h-11 w-11 rounded-2xl bg-primary text-primary-foreground shadow-lg"
              : "ctl glass pointer-events-auto h-11 w-11 rounded-2xl text-foreground hover:bg-secondary shadow-lg"
          }
        >
          <SlidersHorizontal className="h-4 w-4" />
        </button>
      </div>
    </>
  );
}
