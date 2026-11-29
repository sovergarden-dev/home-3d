import type { CameraPose } from "../memories/camera";

export type CameraPresetId = "home-facade" | "intersection" | "tran-hung-dao" | "overview";

export interface CameraFlyTarget {
  target: readonly [number, number, number];
  yaw: number;
  pitch: number;
  distance: number;
  mode?: "diorama" | "topdown";
  zoom?: number;
  immediate?: boolean;
}

export const CAMERA_PRESETS: readonly { id: CameraPresetId; fly: CameraFlyTarget }[] = [
  {
    id: "home-facade",
    fly: { target: [0, 2.5, -1.5], yaw: -1.35, pitch: 0.28, distance: 26, mode: "diorama" },
  },
  {
    id: "intersection",
    fly: { target: [-14, 1.5, 18.5], yaw: -0.7, pitch: 0.45, distance: 54, mode: "diorama" },
  },
  {
    id: "tran-hung-dao",
    fly: { target: [10, 2, 18.5], yaw: -1.42, pitch: 0.34, distance: 50, mode: "diorama" },
  },
  {
    id: "overview",
    fly: { target: [-6, 0.8, 8], yaw: -0.52, pitch: 0.68, distance: 115, mode: "diorama" },
  },
];

let poseReader: (() => CameraPose | null) | null = null;

export function bindCameraPoseReader(reader: (() => CameraPose | null) | null) {
  poseReader = reader;
}

export function readCurrentCameraPose(): CameraPose | null {
  return poseReader ? poseReader() : null;
}
