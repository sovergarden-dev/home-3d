import type { Position2 } from "@/world/schema";

export const SITE_CONFIG = {
  name: "Phố Nhà Mình",
  homeLabel: {
    vi: "Nhà của tôi",
    en: "My house",
  },
  description: {
    vi: "Đường OSM, nhà quanh khu (Overture · Open Buildings) và cụm nhà tâm điểm.",
    en: "OSM roads, neighborhood buildings (Overture · Open Buildings), and focal block.",
  },
  defaultTime: 930,
  sunsetMinutes: 1065,
  defaultWeather: "sunny" as const,
  defaultViewMode: "diorama" as const,
  heroCenter: [0, 0] as Position2,
  districtRadius: 300,
  timePresets: [
    { key: "noon" as const, minutes: 930, labelVi: "Chiều", labelEn: "Afternoon" },
    { key: "night" as const, minutes: 1170, labelVi: "Tối", labelEn: "Evening" },
  ],
  weatherPresets: [
    { key: "sunny" as const, weather: "sunny" as const, labelVi: "Nắng", labelEn: "Sunny" },
    { key: "rain" as const, weather: "storm" as const, labelVi: "Mưa", labelEn: "Rain" },
  ],
  weatherDisplay: {
    sunny: "sunny",
    cloudy: "cloudy",
    rain: "rain",
    storm: "rain",
  } as const,
} as const;
