import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { createSignCanvasTexture, type FaceFrame } from "./focalDetails";
import { createLightPoolTexture } from "./nightIllumination";

type Poster = "sunset" | "moon" | "lanterns";

export type LandmarkSign = {
  face: FaceFrame;
  height: number;
  offset: number;
  width: number;
  rise: number;
  lightEntrance?: boolean;
  radius?: number;
} & ({ title: string; ink: string; ground: string } | { poster: Poster });

function paintPoster(ctx: CanvasRenderingContext2D, width: number, height: number, poster: Poster) {
  ctx.save();
  ctx.scale(width / 80, height / 120);
  if (poster === "lanterns") {
    const sky = ctx.createLinearGradient(0, 0, 0, 120);
    sky.addColorStop(0, "#182737");
    sky.addColorStop(1, "#773632");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 80, 120);
    ctx.strokeStyle = "#f7b856";
    ctx.lineWidth = 0.9;
    for (let row = 0; row < 4; row++) {
      const y = 88 + row * 6;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.bezierCurveTo(28, y - 17, 49, y + 31, 80, y - 3);
      ctx.stroke();
    }
    for (const [x, y, r] of [
      [13, 25, 9],
      [58, 30, 17],
      [29, 57, 13],
    ] as const) {
      ctx.fillStyle = "#ffcd76";
      ctx.fillRect(x - 0.6, 0, 1.2, y);
      ctx.fillRect(x - 1, y + r, 2, r * 0.75);
      ctx.fillStyle = "#dc422b";
      ctx.beginPath();
      ctx.ellipse(x, y, r, r * 1.1, 0, 0, Math.PI * 2);
      ctx.fill();
      for (const size of [0.36, 0.74, 1]) {
        ctx.beginPath();
        ctx.ellipse(x, y, r * size, r * 1.1, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
    return;
  }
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

export type EntranceLight = Pick<LandmarkSign, "face" | "offset" | "width"> & { floorY?: number };

function entranceLights(
  entrances: EntranceLight[],
  group: THREE.Group,
  disposables: { dispose(): void }[],
) {
  if (!entrances.length) return null;
  const texture = createLightPoolTexture();
  if (!texture) return null;
  const washes: THREE.PlaneGeometry[] = [];
  for (const { face, offset, width, floorY = 0.215 } of entrances) {
    const yaw = Math.atan2(face.nx, face.nz);
    const spread = Math.min(face.length, width * 1.45);
    const sidewalk = new THREE.PlaneGeometry(spread + 1.5, 4.8);
    sidewalk.rotateX(-Math.PI / 2);
    sidewalk.rotateY(yaw);
    sidewalk.translate(face.midX + face.nx * 1.35, floorY, face.midZ + face.nz * 1.35);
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
  recessedLights: EntranceLight[],
) {
  if (!signs.length) return null;
  const width = 768;
  const slotHeight = 128;
  const columns = Math.ceil((signs.length * slotHeight) / 2048);
  const rows = Math.ceil(signs.length / columns);
  const atlas = createSignCanvasTexture(
    width * columns,
    slotHeight * rows,
    (ctx) => {
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      signs.forEach((sign, index) => {
        ctx.save();
        ctx.translate((index % columns) * width, Math.floor(index / columns) * slotHeight);
        ctx.beginPath();
        ctx.rect(0, 0, width, slotHeight);
        ctx.clip();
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

  const planes = signs.map(({ face, width, rise, offset, height, radius }, index) => {
    const plane = new THREE.PlaneGeometry(width, rise, radius ? 12 : 1);
    if (radius) {
      const position = plane.getAttribute("position");
      const normal = plane.getAttribute("normal");
      for (let i = 0; i < position.count; i++) {
        const arc = position.getX(i) / radius;
        position.setX(i, Math.sin(arc) * radius);
        position.setZ(i, (Math.cos(arc) - 1) * radius);
        normal.setXYZ(i, Math.sin(arc), 0, Math.cos(arc));
      }
    }
    const uv = plane.getAttribute("uv");
    for (let i = 0; i < uv.count; i++) {
      uv.setX(i, ((index % columns) + 0.005 + 0.99 * uv.getX(i)) / columns);
      uv.setY(i, 1 - (Math.floor(index / columns) + 0.96 - 0.92 * uv.getY(i)) / rows);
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
  const lights = entranceLights(
    [...signs.filter((sign) => sign.lightEntrance), ...recessedLights],
    group,
    disposables,
  );
  return (night: boolean) => {
    material.emissiveIntensity = night ? 1.18 : 0.18;
    if (lights) lights.visible = night;
  };
}
