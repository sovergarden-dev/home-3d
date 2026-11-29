import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Building2 } from "lucide-react";
import type { GeodeticPoint } from "@/geo/enu";
import { useT } from "@/i18n";
import { useAppStore } from "@/state/appStore";
import { buildGoogleMapsUrl, resolveRealStreetView } from "@/geo/realStreet";
import { openRealStreetWindow, readRealStreetView } from "@/engine/view/externalMapView";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function HomeRealStreetButton() {
  const t = useT();
  const titleId = useId();
  const descId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const originRef = useRef<GeodeticPoint | null>(null);
  const ready = useAppStore((state) => state.sceneStatus === "ready");
  const [preview, setPreview] = useState<ReturnType<typeof resolveRealStreetView> | null>(null);
  const [kind, setKind] = useState<"streetview" | "satellite">("streetview");
  const [error, setError] = useState(false);

  const close = () => {
    setPreview(null);
    setError(false);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!ready && preview) {
      setPreview(null);
      setError(false);
    }
  }, [ready, preview]);

  useEffect(() => {
    if (!preview) return;
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [preview]);

  const begin = async () => {
    const view = readRealStreetView();
    if (!ready || !view) return;
    try {
      const { default: homeGeoreference } =
        await import("@/world/data/homeNeighborhood.georef.json");
      originRef.current = homeGeoreference.origin;
      const next = resolveRealStreetView(view, homeGeoreference.origin);
      if (!next) return;
      setKind("streetview");
      setError(false);
      setPreview(next);
    } catch {
      setError(true);
    }
  };

  const confirm = () => {
    const view = readRealStreetView();
    const origin = originRef.current;
    if (!preview || !ready || !view || !origin) {
      close();
      return;
    }
    const resolved = resolveRealStreetView(view, origin);
    if (!resolved) {
      setError(true);
      return;
    }
    const url = buildGoogleMapsUrl(kind, resolved);
    if (openRealStreetWindow(url)) close();
    else setError(true);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={!ready}
        aria-label={t.viewMode.real}
        title={t.viewMode.real}
        className="ctl text-foreground hover:bg-secondary disabled:opacity-40"
        onClick={begin}
      >
        <Building2 className="h-5 w-5" />
      </button>
      {preview &&
        createPortal(
          <div
            className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
            onClick={close}
          >
            <div
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              aria-describedby={descId}
              onClick={(event) => event.stopPropagation()}
              className="max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-background p-5 text-foreground shadow-xl"
            >
              <h2 id={titleId} className="text-lg font-semibold">
                {t.viewMode.real}
              </h2>
              <p id={descId} className="mt-2 text-sm">
                {t.realStreet.disclosure}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">{t.realStreet.coverage}</p>
              <p className="mt-2 text-xs">{t.realStreet.northConvention}</p>
              <p className="mt-2 break-words text-xs" data-testid="real-street-preview">
                {t.realStreet.currentTarget}: {preview.latitude.toFixed(6)},{" "}
                {preview.longitude.toFixed(6)} · {preview.heading.toFixed(1)}°
              </p>
              <div
                className="mt-4 flex flex-wrap gap-2"
                role="group"
                aria-label={t.realStreet.choose}
              >
                <button
                  type="button"
                  aria-pressed={kind === "streetview"}
                  className="chip min-h-11 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  onClick={() => setKind("streetview")}
                >
                  {t.realStreet.streetView}
                </button>
                <button
                  type="button"
                  aria-pressed={kind === "satellite"}
                  className="chip min-h-11 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  onClick={() => setKind("satellite")}
                >
                  {t.realStreet.satellite}
                </button>
              </div>
              {error && (
                <p className="mt-3 text-sm" role="alert">
                  {t.realStreet.blocked}
                </p>
              )}
              <div className="mt-4 flex flex-wrap justify-end gap-2">
                <button
                  ref={cancelRef}
                  id="p7-cancel"
                  type="button"
                  className="chip min-h-11"
                  onClick={close}
                >
                  {t.realStreet.cancel}
                </button>
                <button
                  type="button"
                  className="chip min-h-11 bg-primary text-primary-foreground"
                  onClick={confirm}
                >
                  {t.realStreet.confirm}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
