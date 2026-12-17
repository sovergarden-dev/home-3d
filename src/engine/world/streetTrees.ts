import * as THREE from "three";
import { bakeStaticParts } from "./surroundingsMeshes";

export interface StreetTree {
  x: number;
  z: number;
  base: number;
  height: number;
}

type Part = { matrix: THREE.Matrix4; color: number };

export function buildStreetTrees(trees: StreetTree[], disposables: { dispose(): void }[]) {
  const group = new THREE.Group();
  group.name = "focal-streetscape:street-trees";
  group.userData = { nonPickable: true, illustrationOnly: true };
  const timber: Part[] = [];
  const leaves: Part[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const branch = (from: THREE.Vector3, to: THREE.Vector3, diameter: number) => {
    const axis = to.clone().sub(from);
    const scale = new THREE.Vector3(diameter, axis.length(), diameter);
    const rotation = new THREE.Quaternion().setFromUnitVectors(up, axis.normalize());
    const middle = from.clone().lerp(to, 0.5);
    timber.push({ matrix: new THREE.Matrix4().compose(middle, rotation, scale), color: 0x6e5945 });
  };
  const colors = [0x4f7936, 0x66883e, 0x3e713c, 0x799b4b, 0x598342];
  for (const [index, tree] of trees.entries()) {
    const { x, z, base, height } = tree;
    const root = new THREE.Vector3(x, base, z);
    const fork = root.clone().setY(base + height * 0.5);
    branch(root, fork, height * 0.055);
    for (let i = 0; i < 7; i++) {
      const angle = index * 1.73 + i * 2.4;
      const reach = height * (0.17 + 0.04 * Math.sin(angle * 2));
      const tip = new THREE.Vector3(
        x + Math.cos(angle) * reach,
        base + height * (0.66 + i * 0.033),
        z + Math.sin(angle) * reach,
      );
      branch(fork, tip, height * 0.021);
      for (let j = 0; j < 3; j++) {
        const size = height * (j === 0 ? 0.37 : 0.24);
        const matrix = new THREE.Matrix4().makeRotationY(angle + j);
        matrix.scale(new THREE.Vector3(size, size * 0.81, size * 0.92));
        matrix.setPosition(
          tip.x + Math.cos(angle + j) * j * size * 0.21,
          tip.y + j * size * 0.09,
          tip.z + Math.sin(angle + j) * j * size * 0.21,
        );
        leaves.push({ matrix, color: colors[(index + i + j) % colors.length]! });
      }
    }
  }

  const material = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  disposables.push(material);
  const attach = (prototype: THREE.BufferGeometry, parts: Part[]) => {
    const geometry = bakeStaticParts(prototype, parts);
    prototype.dispose();
    if (!geometry) return;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.raycast = () => {};
    group.add(mesh);
    disposables.push(geometry);
  };
  attach(new THREE.CylinderGeometry(0.31, 0.5, 1, 6), timber);
  attach(new THREE.IcosahedronGeometry(0.5), leaves);
  return group;
}
