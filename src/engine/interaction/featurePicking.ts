import * as THREE from "three";
import type { FeatureSelection } from "@/world/featureSelection";

/** Rendered merged meshes stay on layer 0; per-feature pick proxies use this layer. */
export const FEATURE_PICK_LAYER = 1;

export interface PickableMesh extends THREE.Object3D {
  userData: THREE.Object3D["userData"] & {
    featureId?: string;
    featureType?: FeatureSelection["featureType"];
    confidence?: FeatureSelection["confidence"];
  };
}

function syncDetachedPickGroup(root: THREE.Object3D): THREE.Object3D | null {
  const ensurePickGroup = root.userData["ensurePickGroup"];
  if (typeof ensurePickGroup === "function") {
    ensurePickGroup();
  }
  const pickGroup = root.userData["pickGroup"];
  if (!(pickGroup instanceof THREE.Object3D)) return null;
  const mirrorPairs = pickGroup.userData["mirrorPairs"] as
    ReadonlyArray<readonly [THREE.Object3D, THREE.Object3D]> | undefined;
  if (mirrorPairs) {
    for (const [mirror, source] of mirrorPairs) {
      mirror.visible = source.visible;
    }
  }
  root.updateWorldMatrix(true, false);
  pickGroup.visible = root.visible;
  if (pickGroup.matrixAutoUpdate) pickGroup.matrixAutoUpdate = false;
  if (!pickGroup.matrix.equals(root.matrixWorld)) {
    pickGroup.matrix.copy(root.matrixWorld);
    pickGroup.matrixWorldNeedsUpdate = true;
  }
  pickGroup.updateMatrixWorld(false);
  return pickGroup;
}

function collectPickableObjects(
  node: THREE.Object3D,
  hiddenLayers: ReadonlySet<string>,
  skipCoveredPick: boolean,
  out: THREE.Object3D[],
): void {
  if (!node.visible) return;
  if (node.userData["mergedStatic"] || node.userData["nonPickable"]) return;
  if (skipCoveredPick && node.userData["coveredByMassing"]) return;
  if (node.name.startsWith("layer:") && hiddenLayers.has(node.name.slice(6))) return;
  if (
    node instanceof THREE.Mesh ||
    node instanceof THREE.Sprite ||
    node instanceof THREE.Line ||
    node instanceof THREE.Points
  ) {
    out.push(node);
  }
  const children = node.children;
  for (let i = 0; i < children.length; i++) {
    collectPickableObjects(children[i]!, hiddenLayers, skipCoveredPick, out);
  }
}

export function pickFeature(
  raycaster: THREE.Raycaster,
  pointerNdc: THREE.Vector2,
  camera: THREE.Camera,
  root: THREE.Object3D,
  hiddenLayers: ReadonlySet<string> = new Set(),
): FeatureSelection | null {
  raycaster.layers.enable(0);
  raycaster.layers.enable(FEATURE_PICK_LAYER);
  raycaster.setFromCamera(pointerNdc, camera);
  const skipCoveredPick = Boolean(root.userData["skipCoveredPick"]);
  const preparePickForRay = root.userData["preparePickForRay"] as
    ((ray: THREE.Ray, hiddenLayers: ReadonlySet<string>) => THREE.Object3D[]) | undefined;
  let pickGroup: THREE.Object3D | null = null;
  const targets: THREE.Object3D[] = [];
  if (typeof preparePickForRay === "function") {
    root.updateWorldMatrix(true, false);
    const candidateObjects = preparePickForRay(raycaster.ray, hiddenLayers);
    const rawPickGroup = root.userData["pickGroup"];
    pickGroup = rawPickGroup instanceof THREE.Object3D ? rawPickGroup : null;
    collectPickableObjects(root, hiddenLayers, skipCoveredPick, targets);
    for (let i = 0; i < candidateObjects.length; i++) {
      collectPickableObjects(candidateObjects[i]!, hiddenLayers, skipCoveredPick, targets);
    }
  } else {
    pickGroup = syncDetachedPickGroup(root);
    collectPickableObjects(root, hiddenLayers, skipCoveredPick, targets);
    if (pickGroup) {
      collectPickableObjects(pickGroup, hiddenLayers, skipCoveredPick, targets);
    }
  }
  const hits = targets.length > 0 ? raycaster.intersectObjects(targets, false) : [];
  const radius = root.userData["districtRadius"] as number | undefined;
  for (const hit of hits) {
    if (radius && hit.point.x ** 2 + hit.point.z ** 2 > radius ** 2) continue;
    if (hit.object.userData["mergedStatic"]) continue;
    let current: THREE.Object3D | null = hit.object;
    let hidden = false;
    let candidate: FeatureSelection | null = null;
    while (current && current !== root && current !== pickGroup) {
      const layerName = current.name.startsWith("layer:") ? current.name.slice(6) : null;
      if (
        !current.visible ||
        (layerName && hiddenLayers.has(layerName)) ||
        (skipCoveredPick && Boolean(current.userData["coveredByMassing"]))
      ) {
        hidden = true;
        break;
      }
      const data = (current as PickableMesh).userData;
      if (!candidate && data.featureId && data.featureType) {
        candidate = {
          featureId: data.featureId,
          featureType: data.featureType,
          ...(data.confidence ? { confidence: data.confidence } : {}),
          ...(typeof current.userData["parentFeatureId"] === "string"
            ? { parentFeatureId: current.userData["parentFeatureId"] as string }
            : {}),
          ...(current.userData["origin"] === "estimated_procedural"
            ? {
                estimatedOrigin: "estimated_procedural" as const,
                ...(typeof current.userData["estimatedLevels"] === "number"
                  ? { estimatedLevels: current.userData["estimatedLevels"] as number }
                  : {}),
                ...(typeof current.userData["estimatedWallHeight"] === "number"
                  ? { estimatedWallHeight: current.userData["estimatedWallHeight"] as number }
                  : {}),
                ...(typeof current.userData["estimatedRoofType"] === "string"
                  ? {
                      estimatedRoofType: current.userData["estimatedRoofType"] as NonNullable<
                        FeatureSelection["estimatedRoofType"]
                      >,
                    }
                  : {}),
              }
            : {}),
        };
      }
      current = current.parent;
    }
    if (hidden) continue;
    if (candidate) return candidate;
  }
  return null;
}

export function isTap(start: THREE.Vector2, end: THREE.Vector2, maxDistanceCss = 6) {
  return start.distanceTo(end) <= maxDistanceCss;
}
