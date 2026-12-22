import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import {
  JUNCTION_SIGNALS,
  planFocalLandmarks,
  SIGNAL_BASE_WIDTH,
} from "@/world/enrichment/focalLandmarks";
import { segmentsIntersect, surfaceBounds } from "@/world/geometry";
import { buildWorldMeshes } from "./buildWorldMeshes";
import { resolveOutwardFace } from "./focalDetails";
import { createFocalStreetscape } from "./focalStreetscape";
import { addStorefrontJoinery } from "./storefrontJoinery";
import { SpatialGrid } from "./streetStyling";

function paintFootprint(bounds: THREE.Box3, matrix: THREE.Matrix4) {
  const center = bounds.getCenter(new THREE.Vector3()).applyMatrix4(matrix);
  const size = bounds.getSize(new THREE.Vector3());
  const elements = matrix.elements;
  return {
    center: new THREE.Vector2(center.x, center.z),
    halfX: new THREE.Vector2(elements[0], elements[2]).multiplyScalar(size.x / 2),
    halfZ: new THREE.Vector2(elements[8], elements[10]).multiplyScalar(size.z / 2),
  };
}

type PaintFootprint = ReturnType<typeof paintFootprint>;

function sharesPaintArea(a: PaintFootprint, b: PaintFootprint) {
  const separation = b.center.clone().sub(a.center);
  const halfEdges = [a.halfX, a.halfZ, b.halfX, b.halfZ];
  return halfEdges.every((edge) => {
    const reach = halfEdges.reduce((sum, side) => sum + Math.abs(edge.cross(side)), 0);
    return Math.abs(edge.cross(separation)) < reach;
  });
}

function visibleInScene(root: THREE.Object3D, target: THREE.Object3D): boolean {
  let visible = false;
  root.traverseVisible((object) => {
    if (object === target) visible = true;
  });
  return visible;
}

describe("surveyed street openings", () => {
  it("keeps full boxes at street level and restores them after overview and plan views", () => {
    const street = new THREE.Group();
    const panels = new THREE.InstancedMesh(
      new THREE.BoxGeometry(),
      new THREE.MeshLambertMaterial(),
      2,
    );
    panels.name = "focal-streetscape:details";
    panels.userData["sourceDetailCount"] = 0;
    panels.setMatrixAt(0, new THREE.Matrix4().makeScale(2, 2, 1));
    panels.setMatrixAt(1, new THREE.Matrix4().makeScale(0.1, 1, 0.1));
    panels.setColorAt(0, new THREE.Color("red"));
    panels.setColorAt(1, new THREE.Color("blue"));
    street.add(panels);
    const disposables: { dispose(): void }[] = [panels, panels.geometry, panels.material];
    try {
      addStorefrontJoinery(street, disposables);
      const mesh = street.getObjectByName("focal-streetscape:landmark-boxes");
      if (!(mesh instanceof THREE.Mesh)) throw new Error("Missing landmark details");
      const scene = new THREE.Scene();
      const renderer = { domElement: { height: 800 } } as THREE.WebGLRenderer;
      const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 2000);
      const draw = (view: THREE.Camera) => {
        mesh.onBeforeRender(renderer, scene, view, mesh.geometry, mesh.material, street);
        return mesh.geometry.drawRange.count;
      };
      camera.position.z = 5;
      expect(draw(camera)).toBe(72);
      camera.position.z = 800;
      expect(draw(camera)).toBe(36);
      const { start, count } = mesh.geometry.drawRange;
      for (let i = start; i < start + count; i++) {
        const vertex = mesh.geometry.index!.getX(i);
        expect(mesh.geometry.getAttribute("color").getX(vertex)).toBe(1);
      }
      const plan = new THREE.OrthographicCamera();
      plan.rotation.x = -Math.PI / 2;
      expect(draw(plan)).toBe(12);
      renderer.domElement.height = 4000;
      expect(draw(camera)).toBe(72);
      renderer.domElement.height = 800;
      camera.position.z = 5;
      expect(draw(camera)).toBe(72);
    } finally {
      disposables.forEach((item) => item.dispose());
    }
  });

  it("keeps the theatre pulls clear of both glazed leaves inside the walking boundary", () => {
    const massing = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
    const plan = planFocalLandmarks(HOME_NEIGHBORHOOD, massing)!;
    const face = resolveOutwardFace(plan.portal.geometry, 1, 0)!;
    const disposables: { dispose(): void }[] = [];
    try {
      const street = createFocalStreetscape(HOME_NEIGHBORHOOD, disposables, plan)!;
      addStorefrontJoinery(street.group, disposables);
      const batch = street.group.getObjectByName("focal-streetscape:landmark-boxes");
      if (!(batch instanceof THREE.Mesh)) throw new Error("Missing landmark details");
      const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
      disposables.push(material);
      const surface = new THREE.Mesh(batch.geometry, material);
      if (!street.theatre) throw new Error("Missing theatre shell");
      const entrance = [surface, street.theatre];
      const normal = new THREE.Vector3(face.nx, 0, face.nz);
      const atHandle = (along: number) => {
        const start = new THREE.Vector3(face.midX, 1.42, face.midZ)
          .addScaledVector(normal, 1)
          .addScaledVector(new THREE.Vector3(face.ex, 0, face.ez), along);
        const ray = new THREE.Raycaster(start, normal.clone().negate());
        return ray.intersectObjects(entrance, false).map((hit) => 1 - hit.distance);
      };
      for (const side of [-1, 1]) {
        const [front, back, pane] = atHandle(side * 0.12);
        expect(front).toBeLessThanOrEqual(plan.portal.trimDepth);
        expect(back! - pane!).toBeGreaterThan(0.05);
        expect(atHandle(side * 0.68)[0]).toBeCloseTo(pane!, 4);
        expect(atHandle(side * 0.76)[0]! - pane!).toBeGreaterThan(0.04);
      }
    } finally {
      disposables.forEach((item) => item.dispose());
    }
  });

  it("bakes trimmed lane markings and window frames without changing their positions or colors", () => {
    const factory = (color: string) => new THREE.MeshStandardMaterial({ color });
    const source = buildWorldMeshes(HOME_NEIGHBORHOOD, factory);
    const scene = buildWorldMeshes(HOME_NEIGHBORHOOD, factory, "vi", null, null, null, "baked");
    try {
      for (const name of [
        "street-trim:instanced",
        "focal-streetscape:joinery",
        "focal-streetscape:details",
      ]) {
        const instances = source.group.getObjectByName(name) as THREE.InstancedMesh;
        const mesh = scene.group.getObjectByName(name) as THREE.Mesh;
        expect(instances.count).toBeGreaterThan(0);
        expect(mesh).toBeInstanceOf(THREE.Mesh);
        expect(mesh).not.toBeInstanceOf(THREE.InstancedMesh);
        expect(mesh.material).toMatchObject({ vertexColors: true });
        const template = instances.geometry.getAttribute("position");
        const positions = mesh.geometry.getAttribute("position");
        const colors = mesh.geometry.getAttribute("color");
        expect(positions.count).toBe(template.count * instances.count);
        const transform = new THREE.Matrix4();
        const color = new THREE.Color();
        const original = new THREE.Vector3();
        const baked = new THREE.Vector3();
        let maxError = 0;
        let maxColorError = 0;
        for (let i = 0; i < instances.count; i++) {
          instances.getMatrixAt(i, transform);
          instances.getColorAt(i, color);
          const start = i * template.count;
          for (let j = 0; j < template.count; j++) {
            original.fromBufferAttribute(template, j).applyMatrix4(transform);
            baked.fromBufferAttribute(positions, start + j);
            maxError = Math.max(maxError, original.distanceTo(baked));
            maxColorError = Math.max(
              maxColorError,
              Math.abs(colors.getX(start + j) - color.r),
              Math.abs(colors.getY(start + j) - color.g),
              Math.abs(colors.getZ(start + j) - color.b),
            );
          }
        }
        expect(maxError).toBeLessThan(0.0001);
        expect(maxColorError).toBe(0);
      }
    } finally {
      source.dispose();
      scene.dispose();
    }
  });

  it.each([
    { view: "source", illustrated: false, count: 40 },
    { view: "illustrated", illustrated: true, count: 61 },
  ])("separates $view crossings from dashes", ({ illustrated, count }) => {
    const massing = illustrated ? planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!) : null;
    const world = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      (color, roughness = 1, metalness = 0) =>
        new THREE.MeshStandardMaterial({ color, roughness, metalness }),
      "vi",
      massing,
    );
    try {
      const stripes = world.group.getObjectByName("focal-streetscape:crossings");
      const dashes = world.group.getObjectByName("street-trim:instanced");
      if (!(stripes instanceof THREE.InstancedMesh) || !(dashes instanceof THREE.InstancedMesh)) {
        throw new Error("Missing crossing or lane markings");
      }
      expect(stripes.count).toBe(count);
      const roads: THREE.Mesh[] = [];
      world.layers.roads.traverseVisible((object) => {
        if (
          object instanceof THREE.Mesh &&
          (object.userData["mergedStatic"] || object.parent?.userData["featureType"] === "road")
        )
          roads.push(object);
      });
      expect(roads.length).toBeGreaterThan(0);
      expect(stripes.material.polygonOffset).toBe(true);
      expect(stripes.material.polygonOffsetFactor).toBeLessThanOrEqual(
        dashes.material.polygonOffsetFactor,
      );
      expect(stripes.material.depthTest).toBe(true);
      world.group.updateWorldMatrix(true, true);
      stripes.geometry.computeBoundingBox();
      dashes.geometry.computeBoundingBox();
      const stripeFootprints: PaintFootprint[] = [];
      const ray = new THREE.Raycaster();
      const matrix = new THREE.Matrix4();
      const down = new THREE.Vector3(0, -1, 0);
      for (let index = 0; index < stripes.count; index++) {
        stripes.getMatrixAt(index, matrix);
        matrix.premultiply(stripes.matrixWorld);
        stripeFootprints.push(paintFootprint(stripes.geometry.boundingBox!, matrix));
        const center = new THREE.Vector3().setFromMatrixPosition(matrix);
        ray.set(center.clone().setY(1), down);
        const [stripe] = ray.intersectObject(stripes);
        const [surface] = ray.intersectObjects(roads, false);
        expect(stripe?.instanceId).toBe(index);
        if (!stripe || !surface) throw new Error("Missing paint or road surface");
        const gap = stripe.point.y - surface.point.y;
        expect(gap).toBeGreaterThanOrEqual(-1e-6);
        expect(gap).toBeLessThan(0.05);
      }
      const landings = world.group.getObjectByName("focal-streetscape:landings");
      if (illustrated) {
        if (!(landings instanceof THREE.Mesh)) throw new Error("Missing crossing landings");
        expect(landings.material.depthTest).toBe(true);
        expect(landings.material.polygonOffset).toBe(true);
        expect(landings.material.polygonOffsetFactor).toBe(stripes.material.polygonOffsetFactor);
        expect(landings.material.polygonOffsetUnits).toBe(stripes.material.polygonOffsetUnits);
        expect(landings.material.side).toBe(THREE.FrontSide);
        const tiles = new SpatialGrid<THREE.Triangle>(2, true);
        const geometry = landings.geometry;
        const positions = geometry.getAttribute("position");
        const vertex = (i: number) =>
          new THREE.Vector3()
            .fromBufferAttribute(positions, geometry.index?.getX(i) ?? i)
            .applyMatrix4(landings.matrixWorld);
        const bounds = new THREE.Box3();
        const vertexCount = geometry.index?.count ?? positions.count;
        for (let i = 0; i < vertexCount; i += 3) {
          const triangle = new THREE.Triangle(vertex(i), vertex(i + 1), vertex(i + 2));
          bounds.setFromPoints([triangle.a, triangle.b, triangle.c]);
          tiles.insert(bounds.min.x, bounds.min.z, bounds.max.x, bounds.max.z, triangle);
        }
        const hit = new THREE.Vector3();
        ray.ray.direction.copy(down);
        const paved = ({ x, y: z }: THREE.Vector2) => {
          ray.ray.origin.set(x, 1, z);
          return tiles
            .queryXZ(x, z)
            .some(({ a, b, c }) => ray.ray.intersectTriangle(a, b, c, true, hit) !== null);
        };
        for (const { center, halfX, halfZ } of stripeFootprints) {
          for (const across of [-1, 1]) {
            for (const along of [-1, 1]) {
              const corner = center
                .clone()
                .addScaledVector(halfX, across)
                .addScaledVector(halfZ, along);
              expect(paved(corner)).toBe(false);
            }
          }
        }
        const roads = HOME_NEIGHBORHOOD.roads;
        const crossing = (way: number) =>
          roads.find((road) => road.localId.includes(`-way-${way}-`))!.polylineENU;
        const path = crossing(723180040);
        const crossingNodes = [
          ...path,
          ...crossing(716738900),
          ...crossing(716735608),
          crossing(706575585)[1]!,
          crossing(720034787).at(-2)!,
        ];
        for (const [x, z] of crossingNodes) {
          const point = new THREE.Vector2(x, z);
          const distance = Math.min(
            ...stripeFootprints.map(({ center }) => center.distanceTo(point)),
          );
          expect(distance).toBeLessThan(0.8);
        }
        for (const way of [716738900, 716735608]) {
          const [a, b] = crossing(way);
          const origin = new THREE.Vector2(...a!);
          const axis = new THREE.Vector2(...b!).sub(origin);
          const length = axis.length();
          axis.normalize();
          const onPath = stripeFootprints.filter(
            ({ center }) => Math.abs(axis.cross(center.clone().sub(origin))) < 0.01,
          );
          for (const node of [a!, b!]) {
            const at = new THREE.Vector2(...node);
            expect(onPath.filter(({ center }) => center.distanceTo(at) < 6)).toHaveLength(7);
          }
          for (const offset of [-0.5, 0.5]) {
            const line = origin
              .clone()
              .add(new THREE.Vector2(-axis.y, axis.x).multiplyScalar(offset));
            for (const distance of [-5.75, 5.75, length / 2, length - 5.75, length + 5.75]) {
              expect(paved(line.clone().addScaledVector(axis, distance)), String(way)).toBe(true);
            }
          }
        }
        const bank = planFocalLandmarks(HOME_NEIGHBORHOOD, massing)!.bankWing.bank;
        const wall = resolveOutwardFace(bank.geometry, 1, 0)!;
        const source = HOME_NEIGHBORHOOD.buildings.find(
          (building) => building.localId === bank.localId,
        )!;
        const eastWall = surfaceBounds(source.geometry).maxX;
        for (let distance = 0; distance < wall.length; distance += 0.25) {
          const along = distance - wall.length / 2;
          const sample = new THREE.Vector2(
            wall.midX + along * wall.ex + 0.8 * wall.nx,
            wall.midZ + along * wall.ez + 0.8 * wall.nz,
          );
          expect(paved(sample), `bank approach ${distance}`).toBe(true);
        }
        const start = new THREE.Vector2(...path[0]!);
        const direction = new THREE.Vector2(...path[2]!).sub(start).normalize();
        const north = stripeFootprints.filter(
          ({ center }) => Math.abs(direction.cross(center.clone().sub(start))) < 0.01,
        );
        expect(north).toHaveLength(21);
        const normal = new THREE.Vector2(-direction.y, direction.x);
        for (const side of [-1, 1]) {
          const node = side === -1 ? start : new THREE.Vector2(...path[2]!);
          const approach = node.clone().addScaledVector(direction, side * 5.35);
          for (const offset of [-0.99, 0.27]) {
            expect(paved(approach.clone().addScaledVector(normal, offset))).toBe(true);
          }
          for (const arm of [crossing(706575585)[1], crossing(720034787).at(-2)]) {
            expect(paved(new THREE.Vector2(arm![0], arm![1] + side * 4.45))).toBe(true);
          }
        }
        for (const [index, { x, z }] of JUNCTION_SIGNALS.entries()) {
          for (const dx of [-1, 1]) {
            for (const dz of [-1, 1]) {
              const corner = new THREE.Vector2(
                x + (dx * SIGNAL_BASE_WIDTH) / 2,
                z + (dz * SIGNAL_BASE_WIDTH) / 2,
              );
              const edge = `${dz < 0 ? "north" : "south"}${dx < 0 ? "west" : "east"}`;
              expect(paved(corner), `Signal ${index + 1}, ${edge} corner`).toBe(true);
            }
          }
          const half = SIGNAL_BASE_WIDTH / 2 + 0.25;
          const base = {
            center: new THREE.Vector2(x, z),
            halfX: new THREE.Vector2(half, 0),
            halfZ: new THREE.Vector2(0, half),
          };
          expect(stripeFootprints.some((stripe) => sharesPaintArea(stripe, base))).toBe(false);
        }
        for (const [index, node] of path.slice(1).entries()) {
          const midpoint = new THREE.Vector2(...path[index]!).lerp(new THREE.Vector2(...node), 0.5);
          const clearance = Math.min(
            ...north.map(({ center, halfX }) => center.distanceTo(midpoint) - halfX.length()),
          );
          expect(clearance).toBeGreaterThan(0.75);
          for (const offset of [-0.99, 0.27]) {
            expect(paved(midpoint.clone().addScaledVector(normal, offset))).toBe(true);
          }
        }
        const nearest = Math.min(...north.map(({ center }) => center.x - eastWall));
        expect(nearest).toBeGreaterThan(0.6);
        expect(nearest).toBeLessThan(2.5);
        const front = surfaceBounds(bank.geometry).maxX;
        expect(Math.min(...north.map(({ center }) => center.x - front))).toBeGreaterThan(3.5);
        const kiosk = HOME_NEIGHBORHOOD.buildings.find(
          (b) => b.localId === "building-focal-corner-ne",
        )!;
        const kioskWall = surfaceBounds(kiosk.geometry).minX;
        const lastPaint = Math.max(
          ...north.map(
            ({ center, halfX, halfZ }) => center.x + Math.abs(halfX.x) + Math.abs(halfZ.x),
          ),
        );
        expect(kioskWall - lastPaint).toBeGreaterThan(2);
        const crossed = new Set<string>();
        for (const { center, halfX } of north) {
          const left = center.clone().sub(halfX).toArray();
          const right = center.clone().add(halfX).toArray();
          for (const { localId, polylineENU, roadClass } of roads) {
            if (roadClass !== "primary") continue;
            for (let i = 1; i < polylineENU.length; i++) {
              const node = new THREE.Vector2(...polylineENU[i]!);
              const atJunction =
                node.distanceTo(center) < 0.001 ||
                (i === 1 && new THREE.Vector2(...polylineENU[0]!).distanceTo(center) < 0.001);
              if (
                atJunction ||
                segmentsIntersect(left, right, polylineENU[i - 1]!, polylineENU[i]!)
              ) {
                crossed.add(localId);
              }
            }
          }
        }
        expect(crossed).toEqual(
          new Set([
            "road-osm-300m-primary-way-326848001-b1ab121f47",
            "road-osm-300m-primary-way-1539068826-4fcded68d1",
            "road-osm-300m-primary-way-466671836-ff4216d06e",
            "road-osm-300m-primary-way-1486203687-e187516186",
          ]),
        );
        world.setConfidenceVisible(true);
        expect(visibleInScene(world.group, landings)).toBe(false);
        world.setConfidenceVisible(false);
        expect(visibleInScene(world.group, landings)).toBe(true);
      } else {
        expect(landings).toBeUndefined();
      }
      const dash = new THREE.Matrix4();
      const point = new THREE.Vector3();
      const laneLines: PaintFootprint[] = [];
      let checkedDashes = 0;
      for (let index = 0; index < dashes.count; index++) {
        dashes.getMatrixAt(index, dash);
        dash.premultiply(dashes.matrixWorld);
        point.setFromMatrixPosition(dash);
        if (point.y > 0.1) continue;
        for (const end of [-0.5, 0.5]) {
          point.set(end, 0, 0).applyMatrix4(dash);
          ray.set(point.setY(1), down);
          expect(ray.intersectObject(stripes)).toHaveLength(0);
        }
        const marking = paintFootprint(dashes.geometry.boundingBox!, dash);
        if (marking.halfX.cross(marking.halfZ) === 0) continue;
        checkedDashes++;
        laneLines.push(marking);
        expect(
          stripeFootprints.some((stripe) => sharesPaintArea(marking, stripe)),
          `Ground marking ${index}`,
        ).toBe(false);
      }
      expect(checkedDashes).toBeGreaterThan(0);
      const dividers = (way: number, startIndex: number, endIndex: number) => {
        const road = HOME_NEIGHBORHOOD.roads.find((item) => item.localId.includes(`-way-${way}-`))!;
        const start = new THREE.Vector2(...road.polylineENU.at(startIndex)!);
        const axis = new THREE.Vector2(...road.polylineENU.at(endIndex)!).sub(start).normalize();
        const offsets = new Set<number>();
        for (const { center } of laneLines) {
          const delta = center.clone().sub(start);
          const along = axis.dot(delta);
          const offset = axis.cross(delta);
          if (along > 6 && along < 48 && Math.abs(offset) < road.carriagewayWidth! / 2 - 0.3) {
            offsets.add(Math.round(offset * 100) / 100);
          }
        }
        return [...offsets].sort((a, b) => a - b);
      };
      expect(dividers(466671834, 1, 2)).toEqual([0]);
      expect(dividers(32575864, 2, 1)).toEqual([-2, 2]);
      expect(dividers(720034787, -2, -3)).toEqual([-1.5, 1.5]);
      expect(dividers(706575585, 1, 2)).toEqual([0]);
      expect(dividers(326848001, -2, -3)).toEqual([]);
      expect(dividers(466671836, 0, 1)).toEqual([]);
    } finally {
      world.dispose();
    }
  });

  it("follows the authored opening axes and leaves the lanterns attached to their mounts", () => {
    const world = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      (color, roughness = 1, metalness = 0) =>
        new THREE.MeshStandardMaterial({ color, roughness, metalness }),
    );
    try {
      const windows = world.group.getObjectByName("focal-streetscape:details");
      const lanterns = world.group.getObjectByName("focal-streetscape:lanterns");
      const trim = world.group.getObjectByName("focal-streetscape:joinery");
      expect(trim).toBeInstanceOf(THREE.InstancedMesh);
      if (
        !(trim instanceof THREE.InstancedMesh) ||
        !(windows instanceof THREE.InstancedMesh) ||
        !(lanterns instanceof THREE.InstancedMesh)
      ) {
        throw new Error("Missing surveyed street meshes");
      }
      expect(trim.parent).toBe(windows.parent);
      world.group.updateWorldMatrix(true, true);
      const matrix = new THREE.Matrix4();
      const parent = new THREE.Matrix4();
      const center = new THREE.Vector3();
      const bounds = new THREE.Box3();
      expect(trim.parent).toBe(lanterns.parent);
      trim.geometry.computeBoundingBox();
      const hangers: THREE.Matrix4[] = [];
      const color = new THREE.Color();
      for (let index = 0; index < trim.count; index++) {
        trim.getMatrixAt(index, matrix);
        matrix.premultiply(trim.matrixWorld);
        expect(matrix.determinant()).toBeGreaterThan(0);
        trim.getColorAt(index, color);
        if (color.getHex() === 0x42342d) hangers.push(matrix.clone().invert());
      }
      let doors = 0;
      let panes = 0;
      const axis = new THREE.Vector3();
      const dimensions = new THREE.Vector3();
      const local = new THREE.Matrix4();
      for (let index = 0; index < windows.count; index++) {
        windows.getMatrixAt(index, parent);
        parent.premultiply(windows.matrixWorld);
        dimensions.setFromMatrixScale(parent);
        center.setFromMatrixPosition(parent);
        if (dimensions.z > 0.1 || dimensions.x < 0.7 || dimensions.y < 0.9) continue;
        const door = center.y - dimensions.y / 2 < 0.5 && dimensions.y >= 2;
        const window = center.y - dimensions.y / 2 > 2 && dimensions.y <= 1.6;
        if (!door && !window) continue;
        const inverse = parent.clone().invert();
        let left = false;
        let right = false;
        for (let i = 0; i < trim.count && !(left && right); i++) {
          trim.getMatrixAt(i, matrix);
          matrix.premultiply(trim.matrixWorld);
          local.multiplyMatrices(inverse, matrix);
          axis.setFromMatrixPosition(local);
          if (Math.abs(axis.y) > 0.05 || Math.abs(axis.z) > 1) continue;
          if (Math.abs(local.elements[5]!) < 0.8) continue;
          if (Math.abs(axis.x + 0.5) < 0.07) left = true;
          if (Math.abs(axis.x - 0.5) < 0.07) right = true;
        }
        expect(left && right).toBe(true);
        if (door) doors++;
        if (window) panes++;
      }
      expect(doors).toBeGreaterThanOrEqual(15);
      expect(panes).toBeGreaterThan(100);
      expect(lanterns.count).toBeGreaterThan(0);
      expect(hangers).toHaveLength(lanterns.count);
      lanterns.geometry.computeBoundingBox();
      for (let index = 0; index < lanterns.count; index++) {
        lanterns.getMatrixAt(index, parent);
        parent.premultiply(lanterns.matrixWorld);
        bounds.copy(lanterns.geometry.boundingBox!).applyMatrix4(parent);
        bounds.getCenter(center).setY(bounds.max.y);
        const matches = hangers.filter((inverse) =>
          trim.geometry.boundingBox!.containsPoint(center.clone().applyMatrix4(inverse)),
        );
        expect(matches).toHaveLength(1);
      }
    } finally {
      world.dispose();
    }
  });

  it("lights only the glass inside fitted upper window frames at night", () => {
    const world = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      (color, roughness = 1, metalness = 0) =>
        new THREE.MeshStandardMaterial({ color, roughness, metalness }),
    );
    try {
      const panels = world.group.getObjectByName("focal-streetscape:details");
      const windows = world.group.getObjectByName("night-building-windows");
      if (!(panels instanceof THREE.InstancedMesh) || !(windows instanceof THREE.InstancedMesh)) {
        throw new Error("Missing facade panels or night windows");
      }
      world.setAtmospherePresentation("dry", true);
      expect(windows.parent?.visible).toBe(true);
      expect(visibleInScene(world.group, windows)).toBe(true);
      world.group.updateWorldMatrix(true, true);
      const pane = new THREE.Matrix4();
      const panel = new THREE.Matrix4();
      const size = new THREE.Vector3();
      const fitted = new Set<number>();
      windows.geometry.computeBoundingBox();
      const paneBounds = windows.geometry.boundingBox!;
      const box = paneBounds.getSize(new THREE.Vector3());
      panels.geometry.computeBoundingBox();
      const frameBounds = panels.geometry.boundingBox!;
      const frames = Array.from({ length: panels.count }, (_, index) => {
        panels.getMatrixAt(index, panel);
        const { x: width, y: height, z: depth } = size.setFromMatrixScale(panel);
        const upperWindow =
          depth <= 0.1 &&
          width >= 0.7 &&
          height >= 0.9 &&
          height <= 1.6 &&
          panel.elements[13]! - height / 2 > 2;
        panel.premultiply(panels.matrixWorld);
        return {
          index,
          center: new THREE.Vector3().setFromMatrixPosition(panel),
          inverse: upperWindow ? panel.clone().invert() : null,
        };
      });
      const local = new THREE.Matrix4();
      const projected = new THREE.Box3();
      const center = new THREE.Vector3();
      for (let i = 0; i < windows.count; i++) {
        windows.getMatrixAt(i, pane);
        pane.premultiply(windows.matrixWorld);
        size.setFromMatrixScale(pane).multiply(box);
        center.setFromMatrixPosition(pane);
        let match = -1;
        for (const frame of frames) {
          if (!frame.inverse) {
            if (center.distanceToSquared(frame.center) <= 1e-8)
              throw new Error("Night glass centered on a non-window panel");
            continue;
          }
          local.multiplyMatrices(frame.inverse, pane);
          projected.copy(paneBounds).applyMatrix4(local);
          if (!frameBounds.intersectsBox(projected)) continue;
          expect(match).toBe(-1);
          match = frame.index;
          expect(center.distanceTo(frame.center)).toBeLessThanOrEqual(1e-4);
          expect(center.y).toBeGreaterThan(3);
          expect(size.distanceTo(box)).toBeGreaterThan(1e-5);
          const extents = new THREE.Vector3().setFromMatrixScale(local).multiply(box);
          expect(Math.abs(local.elements[2]!)).toBeLessThan(1e-4);
          expect(extents.x).toBeGreaterThan(0);
          expect(extents.y).toBeGreaterThan(0);
          expect(extents.x).toBeLessThan(1);
          expect(extents.y).toBeLessThan(1);
          expect(extents.z).toBeGreaterThan(1);
          expect(extents.z).toBeLessThan(1.5);
          const { elements } = local;
          const edgeX = new THREE.Vector2(elements[0], elements[1]).multiplyScalar(box.x);
          const edgeY = new THREE.Vector2(elements[4], elements[5]).multiplyScalar(box.y);
          expect(Math.abs(edgeX.cross(edgeY))).toBeGreaterThan(1e-6);
          for (const axis of ["x", "y"] as const) {
            expect(projected.min[axis]).toBeGreaterThan(frameBounds.min[axis]);
            expect(projected.max[axis]).toBeLessThan(frameBounds.max[axis]);
          }
        }
        if (match < 0) {
          expect(size.distanceTo(box)).toBeLessThan(1e-5);
          continue;
        }
        expect(fitted.has(match)).toBe(false);
        fitted.add(match);
      }
      expect(fitted.size).toBeGreaterThan(0);
      expect(fitted.size).toBeLessThan(163);
      world.setAtmospherePresentation("wet", false);
      expect(windows.parent?.visible).toBe(false);
      world.setAtmospherePresentation("wet", true);
      expect(windows.parent?.visible).toBe(true);
      expect(visibleInScene(world.group, windows)).toBe(true);
      for (const weather of ["wet", "dry"] as const) {
        world.setAtmospherePresentation(weather, false);
        expect(windows.parent?.visible).toBe(false);
      }
    } finally {
      world.dispose();
    }
  });

  it("illuminates each lantern row with non-pickable additive spill quads at night and adds zero PointLights", () => {
    const world = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      (color) => new THREE.MeshStandardMaterial({ color }),
    );
    let disposedCount = 0;
    try {
      const pointLights: THREE.PointLight[] = [];
      const spills: THREE.Mesh[] = [];
      world.group.traverse((object) => {
        if (object instanceof THREE.PointLight) pointLights.push(object);
        if (object instanceof THREE.Mesh && object.name === "focal-streetscape:lantern-spill") {
          spills.push(object);
        }
      });
      expect(pointLights).toHaveLength(0);
      expect(spills).toHaveLength(2);
      expect(spills.every((spill) => spill.visible === false)).toBe(true);
      const lanterns = world.group.getObjectByName("focal-streetscape:lanterns");
      if (!(lanterns instanceof THREE.InstancedMesh)) throw new Error("Missing lantern rows");
      world.group.updateWorldMatrix(true, true);
      lanterns.geometry.computeBoundingBox();
      const matrix = new THREE.Matrix4();
      const centers = Array.from({ length: lanterns.count }, (_, i) => {
        lanterns.getMatrixAt(i, matrix);
        return lanterns.geometry
          .boundingBox!.getCenter(new THREE.Vector3())
          .applyMatrix4(matrix)
          .applyMatrix4(lanterns.matrixWorld);
      });
      const rows = spills.map(() => [] as THREE.Vector3[]);
      const positions = spills.map((spill) => spill.getWorldPosition(new THREE.Vector3()));
      for (const center of centers) {
        const d0 = Math.hypot(center.x - positions[0]!.x, center.z - positions[0]!.z);
        const d1 = Math.hypot(center.x - positions[1]!.x, center.z - positions[1]!.z);
        rows[d0 < d1 ? 0 : 1]!.push(center);
      }
      expect(rows.map((row) => row.length).sort()).toEqual([4, 6]);
      const seenMaterials = new Set<THREE.Material>();
      for (const [i, spill] of spills.entries()) {
        const row = rows[i]!;
        const midpoint = row
          .reduce((sum, point) => sum.add(point), new THREE.Vector3())
          .divideScalar(row.length);
        expect(Math.hypot(midpoint.x - positions[i]!.x, midpoint.z - positions[i]!.z)).toBeLessThan(
          1e-4,
        );
        const spillBounds = new THREE.Box3().setFromObject(spill);
        for (const point of row) {
          expect(point.x).toBeGreaterThanOrEqual(spillBounds.min.x);
          expect(point.x).toBeLessThanOrEqual(spillBounds.max.x);
          expect(point.z).toBeGreaterThanOrEqual(spillBounds.min.z);
          expect(point.z).toBeLessThanOrEqual(spillBounds.max.z);
        }
        expect(spill.castShadow).toBe(false);
        expect(spill.receiveShadow).toBe(false);
        expect(spill.userData["nonPickable"]).toBe(true);
        const hits: THREE.Intersection[] = [];
        spill.raycast(
          new THREE.Raycaster(
            new THREE.Vector3(positions[i]!.x, 5, positions[i]!.z),
            new THREE.Vector3(0, -1, 0),
          ),
          hits,
        );
        expect(hits).toHaveLength(0);
        const mat = spill.material as THREE.MeshBasicMaterial;
        expect(mat).toBeInstanceOf(THREE.MeshBasicMaterial);
        expect(mat.blending).toBe(THREE.AdditiveBlending);
        expect(mat.depthWrite).toBe(false);
        expect(mat.transparent).toBe(true);
        expect(mat.opacity).toBe(0);
        const origGeoDispose = spill.geometry.dispose.bind(spill.geometry);
        spill.geometry.dispose = () => {
          disposedCount += 1;
          origGeoDispose();
        };
        if (!seenMaterials.has(mat)) {
          seenMaterials.add(mat);
          const origMatDispose = mat.dispose.bind(mat);
          mat.dispose = () => {
            disposedCount += 1;
            origMatDispose();
          };
        }
      }
      for (const weather of ["dry", "wet"] as const) {
        for (const night of [true, false]) {
          world.setAtmospherePresentation(weather, night);
          for (const spill of spills) {
            const mat = spill.material as THREE.MeshBasicMaterial;
            if (night) {
              expect(visibleInScene(world.group, spill)).toBe(true);
              expect(mat.opacity).toBeGreaterThan(0);
            } else {
              expect(spill.visible).toBe(false);
              expect(mat.opacity).toBe(0);
            }
          }
        }
      }
      expect(spills.every((spill) => spill.visible === false)).toBe(true);
    } finally {
      world.dispose();
    }
    expect(disposedCount).toBe(3);
  });
});
