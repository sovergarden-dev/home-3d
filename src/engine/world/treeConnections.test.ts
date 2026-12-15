import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planSurroundings } from "@/world/enrichment/planSurroundings";
import { createSurroundingsMeshes } from "./surroundingsMeshes";

describe("street tree geometry", () => {
  it.each(["low", "mid", "high"] as const)(
    "joins every trunk to its own crown at %s detail",
    (tier) => {
      if (!HOME_ENRICHMENT) throw new Error("Missing home enrichment");
      const plan = planSurroundings(HOME_NEIGHBORHOOD, HOME_ENRICHMENT, tier);
      const meshes = createSurroundingsMeshes(plan);
      try {
        const trunkTips: THREE.Vector3[] = [];
        const crowns: { axis: THREE.Vector3; bounds: THREE.Box3; mesh: THREE.Mesh }[] = [];
        const matrix = new THREE.Matrix4();
        meshes.trees.updateWorldMatrix(true, true);
        for (const tree of meshes.trees.children) {
          if (!(tree instanceof THREE.InstancedMesh)) continue;
          tree.geometry.computeBoundingBox();
          const local = tree.geometry.boundingBox;
          if (!local) throw new Error("Missing tree geometry bounds");
          const tip = new THREE.Vector3();
          if (tree.geometry.type === "CylinderGeometry") {
            const positions = tree.geometry.getAttribute("position");
            const rim = new Set<string>();
            const vertex = new THREE.Vector3();
            for (let i = 0; i < positions.count; i++) {
              vertex.fromBufferAttribute(positions, i);
              if (vertex.y !== local.max.y) continue;
              const key = Math.round(vertex.x * 1e6) + "," + Math.round(vertex.z * 1e6);
              if (rim.has(key)) continue;
              rim.add(key);
              tip.add(vertex);
            }
            expect(rim.size).toBeGreaterThanOrEqual(3);
            tip.divideScalar(rim.size);
          }
          for (let i = 0; i < tree.count; i++) {
            tree.getMatrixAt(i, matrix);
            matrix.premultiply(tree.matrixWorld);
            const bounds = local.clone().applyMatrix4(matrix);
            const axis = new THREE.Vector3().setFromMatrixPosition(matrix);
            if (tree.geometry.type === "CylinderGeometry")
              trunkTips.push(tip.clone().applyMatrix4(matrix));
            else {
              // The decorated instances intentionally opt out of application picking.
              const mesh = new THREE.Mesh(tree.geometry, tree.material);
              mesh.matrixWorld.copy(matrix);
              crowns.push({ axis, bounds, mesh });
            }
          }
        }
        expect(trunkTips.length).toBeGreaterThan(0);
        expect(trunkTips).toHaveLength(plan.trees.length);
        const up = new THREE.Vector3(0, 1, 0);
        const ray = new THREE.Raycaster();
        const remainingTrees = [...plan.trees];
        for (const tip of trunkTips) {
          const treeIndex = remainingTrees.findIndex(
            ({ position: [x, z] }) => Math.hypot(tip.x - x, tip.z - z) < 0.001,
          );
          expect(treeIndex).toBeGreaterThanOrEqual(0);
          const [tree] = remainingTrees.splice(treeIndex, 1);
          const crownIndex = crowns.findIndex(({ axis, bounds, mesh }) => {
            if (
              Math.hypot(axis.x - tip.x, axis.z - tip.z) >= 0.001 ||
              tip.y <= bounds.min.y ||
              tip.y >= bounds.max.y
            )
              return false;
            ray.set(tip.clone().setY(bounds.min.y - 1), up);
            const [base] = ray.intersectObject(mesh, false);
            ray.set(tip.clone().setY(bounds.max.y + 1), up.clone().negate());
            const [top] = ray.intersectObject(mesh, false);
            return !!base && !!top && base.point.y < tip.y && top.point.y > tip.y;
          });
          expect(crownIndex).toBeGreaterThanOrEqual(0);
          crowns.splice(crownIndex, 1);
          if (tree!.archetype === "flowering") {
            const blossomIndex = crowns.findIndex(
              ({ axis }) => Math.hypot(axis.x - tip.x, axis.z - tip.z) < 0.001,
            );
            expect(blossomIndex).toBeGreaterThanOrEqual(0);
            crowns.splice(blossomIndex, 1);
          }
        }
        expect(remainingTrees.length).toBe(0);
        expect(crowns.length).toBe(0);
      } finally {
        meshes.dispose();
      }
    },
  );
});
