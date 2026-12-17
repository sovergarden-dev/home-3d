import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { createSignCanvasTexture, type FaceFrame } from "./focalDetails";
import { createLightPoolTexture } from "./nightIllumination";

export type LandmarkSign = {
  face: FaceFrame;
  height: number;
  offset: number;
  width: number;
  rise: number;
  lightEntrance?: boolean;
} & ({ title: string; ink: string; ground: string } | { poster: "sunset" | "moon" });

function paintPoster(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  poster: "sunset" | "moon",
) {
  ctx.save();
  ctx.scale(width / 80, height / 120);
  ctx.fillStyle = poster === "moon" ? "#173853" : "#bd5034";
  ctx.fillRect(0, 0, 80, 120);
  ctx.fillStyle = "#ffdc84";
  ctx.beginPath();
  ctx.arc(poster === "moon" ? 53 : 30, 37, 19, 0, 2 * Math.PI);
  ctx.fill();
  for (let i = 0; i < 7; i++) {
    const skyline = 58 + Math.cos(i * 3.7) * 12;
    ctx.fillStyle = "#263541";
    ctx.fillRect(i * 12, skyline, 11, 120 - skyline);
    ctx.fillStyle = "#fff0bc";
    for (let row = 0; row < 3; row++) ctx.fillRect(i * 12 + 2, skyline + 4 + row * 6, 6, 2);
  }
  ctx.fillStyle = "#f6e3b7";
  for (let i = 0; i < 8; i++) {
    ctx.fillRect(3 + 10 * i, 7, 5, 4);
    ctx.fillRect(3 + 10 * i, 108, 5, 4);
  }
  ctx.restore();
}

function entranceLights(
  signs: LandmarkSign[],
  group: THREE.Group,
  disposables: { dispose(): void }[],
) {
  const entrances = signs.filter((sign) => sign.lightEntrance);
  if (!entrances.length) return null;
  const texture = createLightPoolTexture();
  if (!texture) return null;
  const washes: THREE.PlaneGeometry[] = [];
  for (const { face, offset, width } of entrances) {
    const yaw = Math.atan2(face.nx, face.nz);
    const spread = Math.min(face.length, width * 1.45);
    const sidewalk = new THREE.PlaneGeometry(spread + 1.5, 4.8);
    sidewalk.rotateX(-Math.PI / 2);
    sidewalk.rotateY(yaw);
    sidewalk.translate(face.midX + face.nx * 1.35, 0.215, face.midZ + face.nz * 1.35);
    const door = new THREE.PlaneGeometry(spread, 5.4);
    door.rotateY(yaw);
    door.translate(face.midX + face.nx * offset, 2.42, face.midZ + face.nz * offset);
    washes.push(door, sidewalk);
  }
  const geometry = mergeGeometries(washes);
  for (const wash of washes) wash.dispose();
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    color: "#ffbd74",
    transparent: true,
    opacity: 0.48,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "focal-streetscape:entrance-light";
  mesh.raycast = () => {};
  mesh.visible = false;
  disposables.push(texture, geometry, material);
  group.add(mesh);
  return mesh;
}

export function addLandmarkSigns(
  signs: LandmarkSign[],
  group: THREE.Group,
  disposables: { dispose(): void }[],
) {
  if (!signs.length) return null;
  const slotHeight = 128;
  const atlas = createSignCanvasTexture(
    768,
    slotHeight * signs.length,
    (ctx, width) => {
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      signs.forEach((sign, index) => {
        ctx.save();
        ctx.translate(0, slotHeight * index);
        if ("poster" in sign) {
          paintPoster(ctx, width, slotHeight, sign.poster);
          ctx.restore();
          return;
        }
        const { title, ink, ground, rise, width: span } = sign;
        ctx.fillStyle = ground;
        ctx.fillRect(0, 0, width, slotHeight);
        ctx.fillStyle = ink;
        for (const y of [10, slotHeight - 14]) ctx.fillRect(10, y, width - 20, 4);
        ctx.font = "bold 84px Arial, sans-serif";
        ctx.translate(width / 2, slotHeight / 2 + 3);
        ctx.scale(
          Math.min(
            (width * 0.88) / ctx.measureText(title).width,
            (width * rise) / (slotHeight * span),
          ),
          1,
        );
        ctx.fillText(title, 0, 0);
        ctx.restore();
      });
    },
    disposables,
  );
  if (!atlas) return null;

  const planes = signs.map(({ face, width, rise, offset, height }, index) => {
    const plane = new THREE.PlaneGeometry(width, rise);
    const uv = plane.getAttribute("uv");
    for (let i = 0; i < uv.count; i++) {
      uv.setY(i, 1 - (index + 0.96 - 0.92 * uv.getY(i)) / signs.length);
    }
    plane.rotateY(Math.atan2(face.nx, face.nz));
    plane.translate(face.midX + face.nx * offset, height, face.midZ + face.nz * offset);
    return plane;
  });
  const geometry = mergeGeometries(planes);
  for (const plane of planes) plane.dispose();
  const material = new THREE.MeshLambertMaterial({
    map: atlas,
    emissiveMap: atlas,
    emissive: "#fff2d5",
    emissiveIntensity: 0.18,
  });
  const boards = new THREE.Mesh(geometry, material);
  boards.name = "focal-streetscape:landmark-signs";
  boards.userData = { nonPickable: true, illustrationOnly: true };
  boards.raycast = () => {};
  group.add(boards);
  disposables.push(geometry, material);
  const lights = entranceLights(signs, group, disposables);
  return (night: boolean) => {
    material.emissiveIntensity = night ? 1.18 : 0.18;
    if (lights) lights.visible = night;
  };
}
