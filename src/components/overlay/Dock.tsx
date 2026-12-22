import { CloudRain, Clock, Moon, Sun } from "lucide-react";
import { SITE_CONFIG } from "@/config/site";
import { useT } from "@/i18n";
import { useAppStore } from "@/state/appStore";

const timeIcons = { noon: Clock, night: Moon } as const;
const weatherIcons = { sunny: Sun, rain: CloudRain } as const;

export function Dock() {
  const t = useT();
  const lang = useAppStore((s) => s.language);
  const minutes = useAppStore((s) => s.timeOfDayMinutes);
  const setMinutes = useAppStore((s) => s.setTimeOfDayMinutes);
  const setRealTimeEnabled = useAppStore((s) => s.setRealTimeEnabled);
  const weather = useAppStore((s) => s.weather);
  const setWeather = useAppStore((s) => s.setWeather);

  const activeTimeKey = minutes < 1020 ? "noon" : minutes < 1110 ? null : "night";
  const activeWeather = SITE_CONFIG.weatherDisplay[weather];
  const selectPresetMinutes = (presetMinutes: number) => {
    setRealTimeEnabled(false);
    setMinutes(presetMinutes);
  };

  return (
    <div
      role="region"
      aria-label={t.dockLabel}
      className="h6-dock glass pointer-events-auto flex flex-col gap-2 rounded-2xl p-2.5 shadow-lg"
    >
      <div role="radiogroup" aria-label={t.tabs.time} className="grid grid-cols-2 gap-1.5">
        {SITE_CONFIG.timePresets.map(({ key, minutes: presetMinutes, labelVi, labelEn }) => {
          const Icon = timeIcons[key];
          const active = activeTimeKey === key;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={lang === "vi" ? labelVi : labelEn}
              onClick={() => selectPresetMinutes(presetMinutes)}
              className={`chip justify-center gap-1.5 px-3 py-2 text-xs font-medium sm:text-sm ${
                active ? "chip-active shadow-sm" : ""
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" />
              <span>{lang === "vi" ? labelVi : labelEn}</span>
            </button>
          );
        })}
      </div>

      <div role="radiogroup" aria-label={t.tabs.weather} className="grid grid-cols-2 gap-1.5">
        {SITE_CONFIG.weatherPresets.map(({ key, weather: presetWeather, labelVi, labelEn }) => {
          const Icon = weatherIcons[key];
          const active = activeWeather === key;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={lang === "vi" ? labelVi : labelEn}
              onClick={() => setWeather(presetWeather)}
              className={`chip justify-center gap-1.5 px-3 py-2 text-xs font-medium sm:text-sm ${
                active ? "chip-active shadow-sm" : ""
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" />
              <span>{lang === "vi" ? labelVi : labelEn}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
