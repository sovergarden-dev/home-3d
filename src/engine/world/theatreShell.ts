import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { THEATRE_ID, type FocalLandmarks } from "@/world/enrichment/focalLandmarks";
import type { FaceFrame } from "./focalDetails";
import { paintExtrudedShellColors } from "./houseGeometry";

function paint(piece: THREE.BufferGeometry, color: string, top: number) {
  const geometry = piece.toNonIndexed();
  paintExtrudedShellColors(geometry, color, top);
  return geometry;
}

function entranceGeometry(face: FaceFrame) {
  const radius = face.length * 0.39;
  const drumHeight = 8.65;
  const dome = new THREE.SphereGeometry(radius, 32, 10, 0, Math.PI * 2, 0, Math.PI / 2);
  dome.scale(1, 0.75, 1);
  dome.translate(0, drumHeight, 0);
  const crown = paint(dome, "#b77d48", drumHeight + radius);
  const colors = crown.getAttribute("color");
  const uv = crown.getAttribute("uv");
  for (let i = 0; i < colors.count; i++) {
    const ridge = Math.round(uv.getX(i) * 32) % 4 === 0;
    const patina = ridge ? 1.32 : 0.75 + uv.getY(i) * 0.24;
    colors.setXYZ(i, colors.getX(i) * patina, colors.getY(i) * patina, colors.getZ(i) * patina);
  }
  const drum = new THREE.CylinderGeometry(radius, radius + 0.12, 2.4, 32);
  drum.translate(0, drumHeight - 1.2, 0);
  const cornice = new THREE.CylinderGeometry(radius + 0.2, radius + 0.2, 0.2, 32);
  cornice.translate(0, drumHeight, 0);
  const parts = [crown, paint(drum, "#d3b078", drumHeight), paint(cornice, "#744733", drumHeight)];
  for (const piece of parts) {
    piece.translate(0, 0, -radius - 0.28);
  }
  const canopyBase = 3.2;
  const parapetTop = 8.9;
  const front = new THREE.BoxGeometry(face.length * 0.99, parapetTop - canopyBase, 0.24);
  front.translate(0, (parapetTop + canopyBase) / 2, 0.07);
  const soffit = new THREE.BoxGeometry(face.length, 0.22, 1.3);
  soffit.translate(0, canopyBase + 0.11, 0.83);
  const marquee = new THREE.BoxGeometry(face.length, 0.32, 1.3);
  marquee.translate(0, 3.56, 0.87);
  parts.push(
    paint(front, "#805125", parapetTop),
    paint(soffit, "#805125", canopyBase + 0.22),
    paint(marquee, "#e8ba61", 3.72),
  );
  for (const piece of parts) {
    piece.rotateY(Math.atan2(face.nx, face.nz));
    piece.translate(face.midX, 0, face.midZ);
  }
  return parts;
}

export function createTheatreShell(
  plan: FocalLandmarks,
  profile: THREE.Shape,
  entrance: { face: FaceFrame; rear: FaceFrame; needsBody: boolean },
  disposables: { dispose(): void }[],
) {
  const { hall, lobby, service } = plan;
  const shell = new THREE.ExtrudeGeometry(profile, { depth: hall.width, bevelEnabled: false });
  shell.rotateY(Math.PI / 2);
  shell.translate(hall.x - hall.width / 2, 0, hall.z);
  paintExtrudedShellColors(shell, "#dec8a5", hall.height);
  const normals = shell.getAttribute("normal");
  const colors = shell.getAttribute("color");
  const roof = new THREE.Color("#8f5542");
  const position = shell.getAttribute("position");
  for (let i = 0; i < normals.count; i++) {
    if (normals.getY(i) <= 0.5) continue;
    const ridge = (position.getY(i) - hall.height) / plan.vaultRise;
    const tint = 0.77 + 0.31 * ridge;
    colors.setXYZ(i, roof.r * tint, roof.g * tint, roof.b * tint);
  }

  const parts: THREE.BufferGeometry[] = [shell];
  for (const wing of [lobby, service]) {
    const body = new THREE.BoxGeometry(wing.width, wing.height, wing.depth);
    body.translate(wing.x, wing.height / 2, wing.z);
    const cap = new THREE.BoxGeometry(wing.width + 0.16, 0.16, wing.depth + 0.3);
    cap.translate(wing.x, wing.height + 0.08, wing.z);
    parts.push(paint(body, "#c6b598", wing.height), paint(cap, "#748486", wing.height + 0.16));
  }
  const { face, rear, needsBody } = entrance;
  if (needsBody) {
    const { width, height, depth, center } = plan.portal;
    const body = new THREE.BoxGeometry(width, height, depth);
    body.rotateY(Math.atan2(face.nx, face.nz));
    body.translate(center[0], height / 2, center[1]);
    parts.push(paint(body, "#dfdcd4", height));
  }
  const width = lobby.depth * 0.85;
  const end = lobby.x + lobby.width / 2;
  const reach = (rear.midX - end + (Math.abs(rear.ex) * width) / 2) / -rear.nx;
  const connector = new THREE.BoxGeometry(width, 0.32, reach);
  connector.translate(0, lobby.height - 0.17, reach / 2);
  connector.rotateY(Math.atan2(rear.nx, rear.nz));
  connector.translate(rear.midX, 0, rear.midZ);
  parts.push(...entranceGeometry(face), paint(connector, "#748486", lobby.height));

  // One draw and one pick target for the complete illustration, separate from the infill shells.
  const geometry = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  const theatre = new THREE.Mesh(geometry, material);
  theatre.name = "dai-quang:auditorium";
  theatre.castShadow = true;
  theatre.receiveShadow = true;
  theatre.userData = {
    featureId: THEATRE_ID,
    featureType: "building",
    origin: "estimated_procedural",
    estimated: true,
    confidence: "inferred",
    illustrationOnly: true,
  };
  disposables.push(geometry, material);
  return theatre;
}
