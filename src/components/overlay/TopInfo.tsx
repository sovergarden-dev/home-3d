import { MapPin } from "lucide-react";
import { BUILD_SHA, PUBLIC_BUILD_VERSION } from "@/config/buildInfo";
import { SITE_CONFIG } from "@/config/site";
import { useT } from "@/i18n";
import { useAppStore } from "@/state/appStore";

export function TopInfo() {
  const lang = useAppStore((s) => s.language);
  const t = useT();
  const minutes = useAppStore((s) => s.timeOfDayMinutes);
  const weather = useAppStore((s) => s.weather);
  const activeWeather = SITE_CONFIG.weatherDisplay[weather];
  const periodKey =
    minutes < 720 ? "commute" : minutes < 1020 ? "noon" : minutes < 1110 ? "sunset" : "night";
  const shortSha = BUILD_SHA ? BUILD_SHA.slice(0, 7) : null;
  const compactBuildInfo = shortSha
    ? `${PUBLIC_BUILD_VERSION} · ${shortSha}`
    : PUBLIC_BUILD_VERSION;
  const fullBuildInfo = BUILD_SHA
    ? `${PUBLIC_BUILD_VERSION} · SHA ${BUILD_SHA}`
    : PUBLIC_BUILD_VERSION;

  return (
    <div
      className="h6-top-info pointer-events-auto glass px-4 py-3 sm:px-5 sm:py-3.5"
      aria-live="polite"
    >
      <div className="flex items-center gap-2 text-lg font-semibold text-primary sm:text-xl">
        <MapPin className="h-4 w-4 shrink-0 text-accent" aria-hidden />
        <span className="truncate" title={SITE_CONFIG.homeLabel[lang]}>
          {SITE_CONFIG.homeLabel[lang]}
        </span>
      </div>
      <div className="mt-1 text-xs font-medium text-muted-foreground">
        <span className="h6-sources">{t.sceneSummary} · </span>
        {t.presets[periodKey]} · {t.weather[activeWeather]}
      </div>
      <a
        className="inline-flex min-h-11 items-center text-[10px] text-muted-foreground underline decoration-dotted underline-offset-2"
        href="https://www.openstreetmap.org/copyright"
        target="_blank"
        rel="noreferrer"
      >
        {t.mapAttribution}
      </a>
      <span
        className="relative mt-1 block text-[10px] text-muted-foreground"
        data-testid="build-info"
        data-build-sha={BUILD_SHA ?? undefined}
        title={fullBuildInfo}
      >
        {shortSha ? (
          <>
            <span aria-hidden="true">{compactBuildInfo}</span>
            <span className="sr-only left-0 top-0 select-none">{fullBuildInfo}</span>
          </>
        ) : (
          compactBuildInfo
        )}
      </span>
    </div>
  );
}
