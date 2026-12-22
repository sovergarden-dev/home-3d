import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { confidenceColor } from "@/engine/confidence/wallConfidence";
import { buildSelectedFeatureInfo } from "@/engine/demoScene";
import { createLifeRenderer } from "@/engine/life/rendering";
import { buildLifeGraph } from "@/engine/life/graph";
import { LIFE_DIMENSIONS } from "@/engine/life/dimensions";
import { junctionTrafficRoads, SHELTER, SOUTHEAST_APPROACH } from "@/world/enrichment/boulevard";
import { buildPovRoute } from "@/engine/life/pov";
import { createLifeRuntime } from "@/engine/life/runtime";
import { useAppStore } from "@/state/appStore";
import { getLifeStatus, updateLifeStatus } from "@/engine/life/session";
import { isConfidenceVisible, setConfidenceVisible } from "@/world/featureSelection";
import { addDaiQuangTheatre } from "./daiQuangTheatre";
import { layJunctionPaint } from "./focalCrossings";
import { planFocalHome } from "./focalHome";
import type { LandmarkSign } from "./landmarkSigns";
import {
  buildRoutingNetwork,
  HOME_SIGNAL_INTERSECTION,
  isNodeInSignalIntersection,
  sampleCurvePiece,
} from "@/engine/life/routing";
import { buildCollisionBvh, resolveMovement } from "@/engine/life/collision";
import { createLifeSimulation, createWorldSafePose } from "@/engine/life/simulation";
import { pickFeature } from "@/engine/interaction/featurePicking";
import { JUNCTION_SIGNALS, planFocalLandmarks } from "@/world/enrichment/focalLandmarks";
import {
  pointInPolygon,
  polygonsOf,
  ringEdges,
  ringWithoutClosure,
  segmentsIntersect,
  signedRingArea,
  surfaceAreaIntersects,
  surfaceCentroid,
  validateSurfaceGeometry,
} from "@/world/geometry";
import { HOME_ENRICHMENT } from "@/world/enrichment/homeEnrichment";
import { planMassing } from "@/world/enrichment/planMassing";
import { planMassingFacades } from "@/world/enrichment/planMassingFacades";
import { planUrbanInfill } from "@/world/enrichment/planUrbanInfill";
import { planSurroundings } from "@/world/enrichment/planSurroundings";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";
import { SYNTHETIC_NEIGHBORHOOD } from "@/world/fixtures/syntheticNeighborhood";
import type { Building, PolygonGeometry, WorldData } from "@/world/schema";
import { buildWorldMeshes } from "./buildWorldMeshes";
import {
  footprintWalls,
  HouseGeometry,
  paintExtrudedShellColors,
  rotatedRectFitsPolygon,
} from "./houseGeometry";
import { createHouseMaterialSet } from "./houseMaterials";
import { addHouseRoof } from "./houseRoofs";
import { buildNeighborhoodHouses } from "./neighborhoodHouses";
import { createWorldNightWindows } from "./nightIllumination";
import { createSurroundingsMeshes } from "./surroundingsMeshes";

function sharedMaterials() {
  const map = new Map<string, THREE.MeshStandardMaterial>();
  return {
    factory(color: string, roughness = 0.82, metalness = 0) {
      const key = `${color}:${roughness}:${metalness}`;
      let mat = map.get(key);
      if (!mat) {
        mat = new THREE.MeshStandardMaterial({ color, roughness, metalness });
        map.set(key, mat);
      }
      return mat;
    },
    dispose() {
      map.forEach((m) => m.dispose());
    },
  };
}

function countVisibleLayer0Meshes(root: THREE.Object3D): number {
  let count = 0;
  const walk = (obj: THREE.Object3D) => {
    if (!obj.visible) return;
    if (obj instanceof THREE.InstancedMesh) {
      if (obj.layers.isEnabled(0) && obj.count > 0) count += 1;
    } else if (obj instanceof THREE.Mesh && obj.layers.isEnabled(0)) {
      count += 1;
    }
    for (const child of obj.children) walk(child);
  };
  walk(root);
  return count;
}

describe("Saigon neighborhood visuals and presentation controls", () => {
  let cachedPlans: {
    massingPlan: ReturnType<typeof planMassing>;
    facadePlan: ReturnType<typeof planMassingFacades>;
    infillPlan: ReturnType<typeof planUrbanInfill>;
  } | null = null;

  function canonicalPlans() {
    if (!cachedPlans) {
      const massingPlan = planMassing(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
      const facadePlan = planMassingFacades(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, massingPlan);
      const infillPlan = planUrbanInfill(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!);
      cachedPlans = { massingPlan, facadePlan, infillPlan };
    }
    return cachedPlans;
  }

  it("keeps the theatre clear of existing buildings and protects its interior from moving actors", () => {
    const { massingPlan, infillPlan } = canonicalPlans();
    const plan = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
    const canStand = createWorldSafePose(HOME_NEIGHBORHOOD, massingPlan);
    const existing = [...HOME_NEIGHBORHOOD.buildings, ...infillPlan.items];
    for (const wing of [plan.hall, plan.lobby, plan.service]) {
      const overlap = existing.filter((item) =>
        surfaceAreaIntersects(item.geometry, wing.footprint),
      );
      expect(overlap.map((item) => item.localId)).toEqual([]);
      expect(canStand(wing.x, wing.z, 0, "pedestrian")).toBe(false);
    }
    expect(
      infillPlan.items.filter((item) => canStand(item.center[0], item.center[1], 0, "pedestrian")),
    ).toHaveLength(0);
    expect(planFocalLandmarks(HOME_NEIGHBORHOOD, null)).toBeNull();
    expect(planFocalLandmarks(SYNTHETIC_NEIGHBORHOOD, massingPlan)).toBeNull();
    expect(planFocalLandmarks(structuredClone(HOME_NEIGHBORHOOD), massingPlan)).toBeNull();
  });

  it("fits the four corners around the source buildings and leaves both porches walkable", () => {
    const { massingPlan, infillPlan } = canonicalPlans();
    const plan = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
    const { shells, loft, canopy, posts } = plan.frontages;
    const safe = createWorldSafePose(HOME_NEIGHBORHOOD, massingPlan);
    const sources = [...HOME_NEIGHBORHOOD.buildings, ...infillPlan.items].map(
      (item) => item.geometry,
    );
    const neighbours = [plan.bankWing, plan.portal, plan.hall, plan.lobby, plan.service];
    for (const [index, shell] of shells.entries()) {
      const { footprint, minY, maxY } = shell;
      expect(validateSurfaceGeometry(footprint)).toEqual([]);
      expect(sources.some((source) => surfaceAreaIntersects(source, footprint))).toBe(false);
      for (const other of [...neighbours, ...shells.slice(0, index)]) {
        if ("minY" in other && (other.maxY <= minY || other.minY >= maxY)) continue;
        expect(surfaceAreaIntersects(other.footprint, footprint)).toBe(false);
      }
      if (minY === 0) expect(safe(...surfaceCentroid(footprint), 0, "pedestrian", 0)).toBe(false);
    }
    const shop = footprintWalls(loft.footprint).find((wall) => wall.nz > 0.9)!;
    expect(safe(shop.midX - shop.nx, shop.midZ - shop.nz, 0, "pedestrian", 0)).toBe(true);
    expect(safe(...surfaceCentroid(canopy.footprint), 0, "pedestrian", 0)).toBe(true);
    const bvh = buildCollisionBvh(HOME_NEIGHBORHOOD, [], shells);
    const walk = resolveMovement(
      bvh,
      { x: shop.midX + shop.nx, z: shop.midZ + shop.nz, minY: 0, maxY: 1.8 },
      { x: -2 * shop.nx, z: -2 * shop.nz },
    );
    expect(walk.collisions).toBe(0);
    expect(
      resolveMovement(
        bvh,
        { ...walk.position, minY: 0, maxY: 1.8 },
        { x: -2 * shop.nx, z: -2 * shop.nz },
      ).collisions,
    ).toBeGreaterThan(0);
    for (const post of posts) {
      const center = surfaceCentroid(post.footprint);
      expect(pointInPolygon(center, canopy.footprint)).toBe(true);
      expect(safe(...center, 0, "pedestrian", 0)).toBe(false);
    }
  });

  function bankRearProbe(bank: Building): [number, number] {
    const back = footprintWalls(bank.geometry).find((wall) => wall.nz < -0.9)!;
    return [back.midX, back.midZ - 2];
  }

  it("connects the bank to the row while keeping the alley and rounded corner clear", () => {
    const { massingPlan, infillPlan } = canonicalPlans();
    const plan = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
    const bank = plan.bankWing.bank;
    const row = HOME_NEIGHBORHOOD.buildings.find((b) => b.localId === plan.row.sourceBuildingId)!;
    const [sharedStart, sharedEnd] = polygonsOf(row.geometry)[0]!.coordinates[0]!;
    const [probeX, probeZ] = bankRearProbe(bank);
    const safe = createWorldSafePose(HOME_NEIGHBORHOOD, massingPlan);
    expect(safe(probeX, probeZ, 0, "pedestrian")).toBe(false);
    expect(safe(probeX, probeZ - 6, 0, "pedestrian")).toBe(true);
    const east = footprintWalls(bank.geometry).find((wall) => wall.nx > 0.9)!;
    const cornerX = east.bx - (east.ex + east.nx) * 0.42;
    const cornerZ = east.bz - (east.ez + east.nz) * 0.42;
    for (let i = 0; i <= 40; i++) {
      const angle = Math.atan2(east.nz, east.nx) + (i * Math.PI) / 80;
      const stand = (radius: number) =>
        safe(
          cornerX + radius * Math.cos(angle),
          cornerZ + radius * Math.sin(angle),
          0,
          "pedestrian",
        );
      expect(stand(0.58)).toBe(false);
      expect(stand(1.24)).toBe(true);
      const plinth = plan.bankCorner.footprint;
      const point = (r: number): [number, number] => [
        cornerX + r * Math.cos(angle),
        cornerZ + r * Math.sin(angle),
      ];
      expect(pointInPolygon(point(0.61), plinth)).toBe(true);
      expect(pointInPolygon(point(0.63), plinth)).toBe(false);
    }
    const wing = plan.bankWing.footprint;
    expect(ringEdges(wing.coordinates[0]!)).toContainEqual([sharedEnd, sharedStart]);
    const overlaps = [...HOME_NEIGHBORHOOD.buildings, ...infillPlan.items].filter((item) =>
      surfaceAreaIntersects(item.geometry, wing),
    );
    expect(overlaps.map((item) => item.localId)).toEqual([]);
    for (const part of [plan.portal, plan.hall, plan.lobby, plan.service]) {
      expect(surfaceAreaIntersects(part.footprint, wing)).toBe(false);
    }
  });

  it("keeps the same pickable theatre entrance without the supporting infill slot", () => {
    const { massingPlan, infillPlan } = canonicalPlans();
    const plan = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
    const disposables: { dispose(): void }[] = [];
    try {
      const signs: LandmarkSign[] = [];
      const original = addDaiQuangTheatre(plan, infillPlan, [], signs, [], disposables);
      const face = signs.find((sign) => "title" in sign && sign.title === "ĐẠI QUANG")!.face;
      const items = infillPlan.items.filter(
        ({ facadeFrontCenter: [x, z] }) => Math.hypot(x - face.midX, z - face.midZ) > 0.01,
      );
      expect(items).toHaveLength(infillPlan.items.length - 1);
      for (const partial of [{ ...infillPlan, items: items.reverse() }, null]) {
        const titles: LandmarkSign[] = [];
        const shell = addDaiQuangTheatre(plan, partial, [], titles, [], disposables);
        expect(titles.filter((sign) => "title" in sign)).toEqual(
          signs.filter((sign) => "title" in sign),
        );
        expect(shell.geometry.getAttribute("position").count).toBeGreaterThan(
          original.geometry.getAttribute("position").count,
        );
        const ray = new THREE.Raycaster(
          new THREE.Vector3(face.midX + 4 * face.nx, 5, face.midZ + 4 * face.nz),
          new THREE.Vector3(-face.nx, 0, -face.nz),
        );
        expect(ray.intersectObject(shell)[0]?.object.userData["featureId"]).toBe(
          "illustration-dai-quang",
        );
      }
    } finally {
      disposables.forEach((item) => item.dispose());
    }
  });

  it("keeps walkers outside visible theatre and infill when restoring the street layer", () => {
    const { massingPlan, infillPlan } = canonicalPlans();
    const plan = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
    const camera = new THREE.PerspectiveCamera();
    const inspecting = isConfidenceVisible();
    const status = getLifeStatus();
    const runtime = createLifeRuntime({
      world: HOME_NEIGHBORHOOD,
      massingPlan,
      camera,
      canvas: document.createElement("canvas"),
      target: new THREE.Vector3(),
      reducedMotion: false,
      invalidate() {},
    });
    try {
      setConfidenceVisible(false);
      runtime.setMode("walk");
      const { pov } = runtime;
      const solids = [
        ...infillPlan.items.map((item) => item.geometry),
        plan.hall.footprint,
        plan.lobby.footprint,
        plan.service.footprint,
        plan.bankWing.footprint,
        plan.bankCorner.footprint,
      ];
      for (const shape of solids) {
        const [x, z] = surfaceCentroid(shape);
        camera.position.x = x;
        camera.position.z = z;
        pov.update(0);
        expect(
          solids.some((polygon) => pointInPolygon([camera.position.x, camera.position.z], polygon)),
        ).toBe(false);
      }
      const [x, z] = plan.portal.facadeFrontCenter;
      const [nx, nz] = infillPlan.items.find(plan.portal.matches)!.outwardNormal;
      camera.position.x = x + 2 * nx;
      camera.position.z = z + 2 * nz;
      pov.look({ yaw: Math.atan2(nx, nz) });
      pov.move({ x: 0, z: 1 });
      for (let frame = 0; frame < 30; frame++) pov.update(1 / 30);
      const gap = (camera.position.x - x) * nx + (camera.position.z - z) * nz;
      expect(gap).toBeCloseTo(0.58, 3);
      pov.move({ x: 0, z: 0 });
      for (const inspect of [false, true, false]) {
        setConfidenceVisible(inspect);
        runtime.configure();
        for (const { x, z } of JUNCTION_SIGNALS) {
          camera.position.x = x;
          camera.position.z = z;
          pov.update(0);
          const moved = Math.hypot(camera.position.x - x, camera.position.z - z);
          if (inspect) expect(moved).toBeCloseTo(0, 5);
          else expect(moved).toBeGreaterThan(0.2);
        }
      }
      setConfidenceVisible(true);
      runtime.configure();
      camera.position.x = plan.hall.x;
      camera.position.z = plan.hall.z;
      pov.update(0);
      expect(camera.position.x).toBe(plan.hall.x);
      expect(camera.position.z).toBe(plan.hall.z);
      setConfidenceVisible(false);
      runtime.configure();
      expect(pointInPolygon([camera.position.x, camera.position.z], plan.hall.footprint)).toBe(
        false,
      );
    } finally {
      runtime.dispose();
      setConfidenceVisible(inspecting);
      updateLifeStatus(status);
    }
  }, 20000);

  it.each([
    ["B1", 0],
    ["B2", 1],
  ] as const)(
    "walks from %s to the theatre doors, past both neighbours and back to the crossing",
    (_, index) => {
      const { massingPlan, infillPlan } = canonicalPlans();
      const { boulevard, bankWing, portal } = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
      const { face, stop, beds, width } = boulevard[index]!;
      const island = (along: number, out: number) =>
        new THREE.Vector2(
          face.midX + face.ex * along + face.nx * out,
          face.midZ + face.ez * along + face.nz * out,
        );
      const { bank, center, kiosk } = layJunctionPaint([], HOME_NEIGHBORHOOD.roads);
      const wall = footprintWalls(bankWing.bank.geometry).find((wall) => wall.nx > 0.9)!;
      const turn = new THREE.Vector2(wall.ax + 1.2 * wall.nx, wall.az + 1.2 * wall.nz);
      const front = new THREE.Vector2(...portal.facadeFrontCenter);
      const normal = new THREE.Vector2(...infillPlan.items.find(portal.matches)!.outwardNormal);
      const camera = new THREE.PerspectiveCamera();
      const inspecting = isConfidenceVisible();
      const status = getLifeStatus();
      const runtime = createLifeRuntime({
        world: HOME_NEIGHBORHOOD,
        massingPlan,
        camera,
        canvas: document.createElement("canvas"),
        target: new THREE.Vector3(),
        reducedMotion: false,
        invalidate() {},
      });
      const { pov } = runtime;
      const position = () => new THREE.Vector2(camera.position.x, camera.position.z);
      const dt = 1 / 30;
      function walkTo(
        label: string,
        target: THREE.Vector2,
        { clearance = 0, strafe = 0 }: { clearance?: number; strafe?: number } = {},
      ) {
        const direction = target.clone().sub(position());
        const collisions = pov.diagnostics().collisions;
        const yaw = strafe
          ? Math.atan2(normal.x, normal.y)
          : Math.atan2(-direction.x, -direction.y);
        pov.look({ yaw });
        pov.move({ x: strafe, z: strafe ? 0 : 1 });
        const frames = Math.ceil((direction.length() + 1) / (3 * dt));
        let maxStep = 0;
        for (let frame = 0; frame < frames; frame++) {
          const before = position();
          pov.update(dt);
          const after = position();
          maxStep = Math.max(maxStep, after.distanceTo(before));
          if (after.distanceTo(target) < 0.1 || pov.diagnostics().collisions > collisions) break;
        }
        pov.move({ x: 0, z: 0 });
        pov.update(0.1);
        expect(maxStep, label).toBeLessThanOrEqual(3.2 * dt + 1e-6);
        expect(pov.diagnostics().collisions > collisions, label).toBe(clearance > 0);
        expect(Math.abs(position().distanceTo(target) - clearance), label).toBeLessThan(0.1);
      }
      try {
        setConfidenceVisible(false);
        runtime.setMode("walk");
        const start = island(stop, 0.65);
        camera.position.set(start.x, camera.position.y, start.y);
        const radius = 0.35;
        walkTo("bench", island(stop, SHELTER.bench.front), { clearance: radius });
        const exit = (stop - SHELTER.post.offset + beds[0]!.end) / 2;
        walkTo("shelter exit", island(exit, 0.65));
        walkTo("planter", island(beds[0]!.end, 0.65), { clearance: radius });
        const outside = width / 2 + 0.5;
        walkTo("around the planter", island(exit, outside));
        walkTo("island tip", island(-face.length / 2 - 1, outside));
        if (index === 1) walkTo("east refuge", center.end.clone().lerp(kiosk.start, 0.5));
        walkTo("west refuge", bank.end.clone().lerp(center.start, 0.5));
        walkTo("bank crossing", bank.start);
        walkTo("bank corner", turn);
        walkTo("under the canopy", front.clone().addScaledVector(normal, 1.3));
        const doorContact = { clearance: portal.trimDepth + radius };
        walkTo("glass doors", front, doorContact);
        const atDoor = position();
        expect(atDoor.clone().sub(front).dot(normal)).toBeCloseTo(0.58, 3);
        const segments = pov.diagnostics().bvhSegments;
        setConfidenceVisible(true);
        runtime.configure();
        expect(pov.diagnostics().bvhSegments).toBeLessThan(segments);
        expect(position().distanceTo(atDoor)).toBe(0);
        setConfidenceVisible(false);
        runtime.configure();
        expect(pov.diagnostics().bvhSegments).toBe(segments);
        expect(position().distanceTo(atDoor)).toBe(0);
        walkTo("restored doors", front, doorContact);

        const along = new THREE.Vector2(-normal.y, normal.x).multiplyScalar(portal.width);
        walkTo("south neighbour", atDoor.clone().add(along), { strafe: -1 });
        walkTo("north neighbour", atDoor.clone().sub(along), { strafe: 1 });
        walkTo("return past the bank", turn);
        walkTo("return to crossing", bank.start);
      } finally {
        runtime.dispose();
        setConfidenceVisible(inspecting);
        updateLifeStatus(status);
      }
    },
    20000,
  );

  it("completes a 4x ride alongside traffic, including a pause and a mid-ride layer change", () => {
    const { massingPlan } = canonicalPlans();
    const camera = new THREE.PerspectiveCamera();
    const inspecting = isConfidenceVisible();
    const state = useAppStore.getState();
    const status = getLifeStatus();
    const runtime = createLifeRuntime({
      world: HOME_NEIGHBORHOOD,
      massingPlan,
      camera,
      canvas: document.createElement("canvas"),
      target: new THREE.Vector3(),
      reducedMotion: false,
      tier: "mid",
      invalidate() {},
    });
    try {
      setConfidenceVisible(false);
      useAppStore.setState({
        viewMode: "ride",
        ridePaused: false,
        lifeEnabled: true,
        lifeDensity: 1,
        timeSpeed: 4,
      });
      runtime.setMode("ride");
      let travel = 0;
      let furthest = 0;
      let maxStep = 0;
      for (let frame = 0; frame < 810 && !getLifeStatus().rideEnded; frame++) {
        if (frame === 120) {
          const stop = camera.position.clone();
          state.setRidePaused(true);
          runtime.update(1 / 30, 30, true);
          expect(camera.position.equals(stop)).toBe(true);
          state.setRidePaused(false);
        }
        if (frame === 260 || frame === 320) setConfidenceVisible(frame === 260);
        const { x, z } = camera.position;
        runtime.update(1 / 30, 30, true);
        const step = Math.hypot(camera.position.x - x, camera.position.z - z);
        maxStep = Math.max(maxStep, step);
        travel += step;
        furthest = Math.max(furthest, Math.hypot(camera.position.x, camera.position.z));
      }
      expect(runtime.simulation.diagnostics.agentCount).toBeGreaterThan(0);
      expect(getLifeStatus().rideEnded).toBe(true);
      expect(travel).toBeCloseTo(399, 0);
      expect(maxStep).toBeLessThanOrEqual(16 / 30 + 1e-6);
      expect(furthest).toBeLessThanOrEqual(300);
      runtime.setMode(null);
      expect(getLifeStatus().rideEnded).toBe(false);
    } finally {
      runtime.dispose();
      useAppStore.setState(state, true);
      setConfidenceVisible(inspecting);
      updateLifeStatus(status);
    }
  }, 20000);

  it("identifies the illustrated cinema at its entrance and vaulted hall only in street presentation", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan, infillPlan } = canonicalPlans();
    const { hall, lobby, service } = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );
    try {
      const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 70);
      const pickAt = (target: THREE.Vector3, offset: THREE.Vector3) => {
        camera.position.copy(target).add(offset);
        camera.lookAt(target);
        camera.updateMatrixWorld(true);
        bundle.group.updateMatrixWorld(true);
        return pickFeature(new THREE.Raycaster(), new THREE.Vector2(), camera, bundle.group);
      };
      const roof = () =>
        pickAt(new THREE.Vector3(hall.x, hall.height, hall.z), new THREE.Vector3(0, 35, 1));
      const cinema = {
        featureId: "illustration-dai-quang",
        featureType: "building",
        estimatedOrigin: "estimated_procedural",
      };
      expect(roof()).toMatchObject(cinema);
      const entrance = infillPlan.items.find(
        (item) =>
          item.outwardNormal[0] > 0.9 &&
          Math.abs(item.center[1] - lobby.z) < item.width / 2 &&
          Math.abs(item.center[0] - lobby.x) < 20,
      )!;
      const [x, z] = entrance.facadeFrontCenter;
      const [nx, nz] = entrance.outwardNormal;
      expect(
        pickAt(new THREE.Vector3(x, 5, z), new THREE.Vector3(8 * nx, 0, 8 * nz)),
      ).toMatchObject(cinema);
      const canopy = new THREE.Vector3(x + nx * 1.3, 3.7, z + nz * 1.3);
      expect(pickAt(canopy, new THREE.Vector3(0, 8, 0))).toMatchObject(cinema);
      const rearX = x - nx * entrance.depth;
      const rearZ = z - nz * entrance.depth;
      const connector = new THREE.Vector3(
        (lobby.x + lobby.width / 2 + rearX) / 2,
        lobby.height,
        rearZ,
      );
      const eave = new THREE.Vector3(
        service.x,
        service.height,
        service.z + service.depth / 2 + 0.12,
      );
      expect([
        pickAt(connector, new THREE.Vector3(0, 12, 0)),
        pickAt(eave, new THREE.Vector3(0, 12, 0)),
      ]).toMatchObject([cinema, cinema]);
      bundle.setConfidenceVisible(true);
      expect(roof()?.featureId).not.toBe(cinema.featureId);
      bundle.setConfidenceVisible(false);
      expect(roof()).toMatchObject(cinema);
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20000);

  it("keeps the central carriageway for cars and buses and connects both directions of each crossing before signal filtering", () => {
    const { massingPlan } = canonicalPlans();
    const world = HOME_NEIGHBORHOOD;
    const graph = buildLifeGraph(world);
    const routing = buildRoutingNetwork(graph, createWorldSafePose(world, massingPlan), 200, world);
    const { boulevard } = planFocalLandmarks(world, massingPlan)!;
    const central = "road-osm-300m-primary-way-1539068826-4fcded68d1";
    const pedestrians = routing.forKind("pedestrian");
    const reachable = new Set(pedestrians.entryDIds);
    for (const id of reachable) {
      for (const link of pedestrians.transitions[id]!) reachable.add(link.toDId);
    }
    for (const way of [723180040, 716738900, 716735608]) {
      const crossing = pedestrians.lanes.filter(
        (lane) =>
          pedestrians.suitableDir[lane.dId] &&
          graph.edges[lane.edgeId]!.roadId.includes(`-way-${way}-`),
      );
      expect(new Set(crossing.map((lane) => lane.dir))).toEqual(new Set([-1, 1]));
      for (const lane of crossing) {
        expect(Math.abs(lane.offset)).toBeLessThan(1);
        expect(reachable.has(lane.dId), String(way)).toBe(true);
        expect(pedestrians.continuable[lane.dId], String(way)).toBe(1);
        expect(pedestrians.exitRank[lane.dId], String(way)).toBeGreaterThanOrEqual(0);
        if (way === 723180040) continue;
        const from = graph.nodes[lane.fromNode]!;
        const to = graph.nodes[lane.toNode]!;
        const origin = new THREE.Vector2(from.x, from.z);
        const axis = new THREE.Vector2(to.x, to.z).sub(origin).normalize();
        const outerTurns = new Set<string>();
        const pose = { x: 0, z: 0, tx: 0, tz: 0, angle: 0, vCap: 0 };
        for (const links of pedestrians.transitions) {
          for (const link of links) {
            const entering = link.toDId === lane.dId;
            if (!entering && link.fromDId !== lane.dId) continue;
            if (!reachable.has(link.fromDId) || !pedestrians.continuable[link.toDId]) continue;
            const node = entering ? from : to;
            const direction = entering ? -1 : 1;
            for (const piece of routing.connectors[link.connectorId]!.pieces) {
              for (let s = 0; s <= piece.len; s += 0.1) {
                sampleCurvePiece(piece, s, pose);
                const delta = new THREE.Vector2(pose.x - node.x, pose.z - node.z);
                const along = direction * delta.dot(axis);
                if (Math.abs(along) > 5.12) continue;
                expect(Math.abs(delta.cross(axis)), String(way)).toBeLessThan(1.1);
                if (along > 5) outerTurns.add(entering ? "enter" : "leave");
              }
            }
          }
        }
        expect(outerTurns, String(way)).toEqual(new Set(["enter", "leave"]));
      }
    }
    const sidewalks = pedestrians.lanes.filter(
      (lane) => pedestrians.suitableDir[lane.dId] && graph.edges[lane.edgeId]!.roadId === central,
    );
    expect(sidewalks.map((lane) => lane.dir).sort()).toEqual([-1, 1]);
    for (const lane of sidewalks) {
      expect(Math.abs(lane.offset)).toBeGreaterThan(graph.edges[lane.edgeId]!.width / 2);
      const arrives = pedestrians.transitions.some(
        (links, from) =>
          graph.edges[pedestrians.lanes[from]!.edgeId]!.roadId !== central &&
          links.some((link) => link.toDId === lane.dId),
      );
      const leaves = pedestrians.transitions[lane.dId]!.some(
        (link) => graph.edges[pedestrians.lanes[link.toDId]!.edgeId]!.roadId !== central,
      );
      expect(arrives && leaves).toBe(true);
    }
    const approach = junctionTrafficRoads(world).find(
      (road) => road.localId === SOUTHEAST_APPROACH,
    )!;
    const signalHalfWidth = approach.carriagewayWidth! / 2;
    const waitingLines = pedestrians.lanes.filter(
      (lane) =>
        pedestrians.continuable[lane.dId] &&
        graph.edges[lane.edgeId]!.roadId === SOUTHEAST_APPROACH &&
        [lane.fromNode, lane.toNode].some((node) =>
          isNodeInSignalIntersection(graph.nodes[node]!, HOME_SIGNAL_INTERSECTION),
        ),
    );
    expect(waitingLines).toHaveLength(2);
    for (const lane of waitingLines) {
      expect(Math.abs(lane.offset) - LIFE_DIMENSIONS.pedestrian.halfWidth).toBeGreaterThan(
        signalHalfWidth,
      );
      for (const kind of ["cat", "dog", "chicken"] as const) {
        const animals = routing.forKind(kind);
        const opposing = animals.lanes.find(
          (other) => other.edgeId === lane.edgeId && other.dir !== lane.dir,
        )!;
        expect(animals.suitableDir[opposing.dId], kind).toBe(1);
        // Offsets are measured to the right of each lane's own direction.
        expect(Math.abs(lane.offset + opposing.offset), kind).toBeGreaterThan(
          LIFE_DIMENSIONS.pedestrian.halfWidth + LIFE_DIMENSIONS[kind].halfWidth,
        );
        expect(opposing.trimStart, kind).toBeCloseTo(lane.trimEnd);
        expect(opposing.trimEnd, kind).toBeCloseTo(lane.trimStart);
      }
    }
    const paths = world.roads.filter((road) => road.roadClass === "alley");
    expect(paths).toHaveLength(18);
    for (const kind of ["motorbike", "bicycle", "tricycle", "car", "bus"] as const) {
      const { lanes, suitableDir, transitions } = routing.forKind(kind);
      const accepted = new Set(
        lanes
          .filter((lane) => suitableDir[lane.dId])
          .map((lane) => graph.edges[lane.edgeId]!.roadId),
      );
      expect(accepted.has(central), kind).toBe(kind === "car" || kind === "bus");
      expect(
        paths.filter((road) => accepted.has(road.localId)),
        kind,
      ).toEqual([]);
      if (kind === "motorbike") {
        for (const way of [466671837, 722622674, 722622675]) {
          expect([...accepted].some((id) => id.includes(`-way-${way}-`))).toBe(false);
        }
      }
      const positions = [
        [466671834, 3],
        [706575585, 2.25],
        [32575864, kind === "motorbike" ? 4 : 0],
        [720034787, kind === "car" ? -3 : kind === "motorbike" ? 3 : 0],
      ] as const;
      for (const [way, expectedOffset] of positions) {
        const offsets = lanes
          .filter(
            (lane) =>
              suitableDir[lane.dId] && graph.edges[lane.edgeId]!.roadId.includes(`-way-${way}-`),
          )
          .map((lane) => lane.offset);
        expect(new Set(offsets), kind).toEqual(new Set([expectedOffset]));
        if (way === 32575864) {
          expect(Math.abs(expectedOffset) + LIFE_DIMENSIONS[kind].halfWidth).toBeLessThan(
            signalHalfWidth,
          );
        }
      }
      const links = transitions.flat();
      const roadId = (laneId: number) => graph.edges[lanes[laneId]!.edgeId]!.roadId;
      for (const { sideRoadId } of boulevard) {
        expect(accepted.has(sideRoadId), kind).toBe(true);
        if (kind === "car" || kind === "bus") continue;
        expect(
          links.some(
            ({ fromDId, toDId }) => roadId(fromDId) !== sideRoadId && roadId(toDId) === sideRoadId,
          ),
          kind,
        ).toBe(true);
        expect(
          links.some(
            ({ fromDId, toDId }) => roadId(fromDId) === sideRoadId && roadId(toDId) !== sideRoadId,
          ),
          kind,
        ).toBe(true);
      }
    }
  });

  it("blocks signal bases and keeps a continuous path across both ends of the southern planted median", () => {
    const { massingPlan } = canonicalPlans();
    const world = HOME_NEIGHBORHOOD;
    const safe = createWorldSafePose(world, massingPlan);
    expect(JUNCTION_SIGNALS).toHaveLength(4);
    for (const { x, z } of JUNCTION_SIGNALS) {
      expect(safe(x, z, 0, "pedestrian", 0.02)).toBe(false);
    }
    const { median } = planFocalLandmarks(world, massingPlan)!;
    for (const way of [716738900, 716735608]) {
      const [a, b] = world.roads.find((road) => road.localId.includes(`-way-${way}-`))!.polylineENU;
      const angle = Math.atan2(b![1] - a![1], b![0] - a![0]);
      for (let i = 0; i <= 40; i++) {
        const x = a![0] + ((b![0] - a![0]) * i) / 40;
        const z = a![1] + ((b![1] - a![1]) * i) / 40;
        expect(safe(x, z, angle, "pedestrian", 0)).toBe(true);
      }
    }
    expect(median.beds).toHaveLength(7);
    for (const bed of median.beds) {
      expect(safe(...surfaceCentroid(bed.footprint), 0, "pedestrian", 0)).toBe(false);
    }
  });

  it("keeps both bus platforms walkable in front of the benches and clear of the ride route", () => {
    const { massingPlan } = canonicalPlans();
    const { boulevard } = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
    const safe = createWorldSafePose(HOME_NEIGHBORHOOD, massingPlan);
    const footprint = boulevard.flatMap((island) => island.obstacles);
    const route = buildPovRoute(HOME_NEIGHBORHOOD);
    const bvh = buildCollisionBvh(HOME_NEIGHBORHOOD, [], footprint);
    expect(boulevard).toHaveLength(2);
    for (const { face, stop } of boulevard) {
      const x = face.midX + face.ex * stop;
      const z = face.midZ + face.ez * stop;
      const angle = Math.atan2(face.ez, face.ex);
      expect(safe(x - 0.5 * face.nx, z - 0.5 * face.nz, angle, "pedestrian")).toBe(false);
      expect(safe(x + 0.67 * face.nx, z + 0.67 * face.nz, angle, "pedestrian")).toBe(true);
      const boardX = x + 1.56 * face.ex;
      const boardZ = z + 1.56 * face.ez;
      expect(safe(boardX, boardZ, angle, "pedestrian")).toBe(true);
      const approach = resolveMovement(
        bvh,
        { x: boardX + face.nx, z: boardZ + face.nz },
        { x: -face.nx, z: -face.nz },
      );
      expect(approach.collisions).toBe(0);
      const blocked = resolveMovement(bvh, approach.position, { x: -face.nx, z: -face.nz });
      expect(blocked.collisions).toBeGreaterThan(0);
      const boardContact =
        (blocked.position.x - boardX) * face.nx + (blocked.position.z - boardZ) * face.nz;
      expect(boardContact).toBeCloseTo(-0.26, 2);
      const walk = resolveMovement(
        bvh,
        { x: x + face.nx, z: z + face.nz },
        { x: -2 * face.nx, z: -2 * face.nz },
      );
      expect(walk.collisions).toBeGreaterThan(0);
      expect((walk.position.x - x) * face.nx + (walk.position.z - z) * face.nz).toBeCloseTo(
        0.22,
        2,
      );
    }
    expect(route.length).toBeGreaterThan(0);
    for (const segment of route) {
      for (const poly of footprint) {
        for (const [a, b] of ringEdges(poly.coordinates[0]!)) {
          expect(segmentsIntersect([segment.ax, segment.az], [segment.bx, segment.bz], a, b)).toBe(
            false,
          );
        }
      }
    }
  });

  it("keeps bilingual crossings and picks only the visible junction buildings when switching layers", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan, infillPlan } = canonicalPlans();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
      "baked",
    );
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 80);
    const pickAt = (x: number, z: number) => {
      camera.position.set(x, 36, z);
      camera.lookAt(x, 0, z);
      camera.updateMatrixWorld(true);
      bundle.group.updateMatrixWorld(true);
      return pickFeature(new THREE.Raycaster(), new THREE.Vector2(), camera, bundle.group);
    };
    const pickRoof = (id: string, partIndex?: number) => {
      const source = HOME_NEIGHBORHOOD.buildings.find((b) => b.localId === id)!;
      const geometry =
        partIndex === undefined ? source.geometry : source.parts![partIndex]!.geometry;
      return pickAt(...surfaceCentroid(geometry));
    };
    try {
      const bank = HOME_NEIGHBORHOOD.buildings.find(
        (b) => b.localId === "building-focal-corner-nw",
      )!;
      const annex = { featureId: bank.localId, estimatedOrigin: "estimated_procedural" };
      const labels = () => bundle.layers.labels.children.map((item) => item.userData["label"]);
      expect(labels()).toContain("Lối sang đường");
      expect(labels()).toContain("Vỉa hè");
      bundle.setLabelLanguage("en");
      expect(labels()).toContain("Pedestrian crossing");
      expect(labels()).toContain("Sidewalk");
      const crossing = HOME_NEIGHBORHOOD.roads.find((road) =>
        road.localId.includes("-716738900-"),
      )!;
      const [a, b] = crossing.polylineENU;
      const hit = pickAt((a![0] + b![0]) / 2, (a![1] + b![1]) / 2);
      expect(hit?.featureId).toBe(crossing.localId);
      const info = buildSelectedFeatureInfo(HOME_NEIGHBORHOOD, hit!);
      expect(info).toMatchObject({ nameVi: "Lối sang đường", nameEn: "Pedestrian crossing" });
      expect(info?.roadClass).toBeUndefined();
      bundle.setLabelLanguage("vi");
      const rear = bankRearProbe(bank);
      const { row, frontages } = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
      const rowId = row.sourceBuildingId;
      const roofTargets = [
        frontages.loft,
        frontages.townhouse,
        frontages.returnShop,
        frontages.southShop,
        frontages.rear,
        frontages.canopy,
      ];
      for (const shell of roofTargets) {
        const hit = pickAt(...surfaceCentroid(shell.footprint));
        expect(hit).toMatchObject({
          featureId: shell.featureId,
          estimatedOrigin: "estimated_procedural",
        });
        expect(buildSelectedFeatureInfo(HOME_NEIGHBORHOOD, hit!)).toMatchObject({
          estimated: true,
          nameVi: expect.stringMatching(/\S/),
          nameEn: expect.stringMatching(/\S/),
        });
      }
      const shops = { featureId: rowId, estimatedLevels: 2, estimatedWallHeight: 6.6 };
      expect(pickAt(...rear)).toMatchObject(annex);
      expect(pickRoof(rowId)).toMatchObject(shops);
      const trees = bundle.layers.trees.getObjectByName("focal-streetscape:street-trees")!;
      const signals = bundle.group.getObjectByName("focal-streetscape:signal-lenses")!;
      for (const inspect of [false, true, false]) {
        bundle.setConfidenceVisible(inspect);
        let visible = false;
        bundle.group.traverseVisible((item) => {
          if (item === signals) visible = true;
        });
        expect(visible).toBe(!inspect);
      }
      bundle.setLayerVisible("buildings", false);
      expect(trees.visible).toBe(false);
      bundle.setLayerVisible("buildings", true);
      expect(trees.visible).toBe(true);
      for (const id of ["building-focal-south-2ce8d238", "building-focal-south-838e6ff5"]) {
        expect(pickRoof(id)?.featureId).not.toBe(id);
        bundle.setConfidenceVisible(true);
        expect(pickRoof(id)).toMatchObject({ featureId: id, confidence: "known" });
        expect(countVisibleLayer0Meshes(bundle.group)).toBeLessThanOrEqual(120);
        const ray = new THREE.Raycaster();
        ray.setFromCamera(new THREE.Vector2(), camera);
        const colors = new Set<string>();
        bundle.layers.buildings.traverseVisible((mesh) => {
          if (
            !(mesh instanceof THREE.Mesh) ||
            !mesh.userData["mergedStatic"] ||
            !mesh.layers.isEnabled(0)
          )
            return;
          const hits: THREE.Intersection[] = [];
          THREE.Mesh.prototype.raycast.call(mesh, ray, hits);
          if (hits.some((hit) => hit.point.y > 9))
            colors.add("#" + mesh.material.color.getHexString());
        });
        expect(colors).toEqual(new Set([confidenceColor("known")]));
        bundle.setSelectedFeature(id);
        const selected = bundle.layers.buildings
          .getObjectByName("building:" + id)!
          .getObjectByProperty("isMesh", true) as THREE.Mesh;
        expect(selected.layers.isEnabled(0)).toBe(true);
        expect((selected.material as THREE.MeshStandardMaterial).emissiveIntensity).toBeCloseTo(
          0.4,
        );
        bundle.setConfidenceVisible(false);
        expect(pickRoof(id)?.featureId).not.toBe(id);
        bundle.setSelectedFeature(null);
      }
      const corner = "building-focal-corner-ne";
      expect(pickRoof(corner, 0)?.featureId).not.toBe("building-focal-corner-ne-yard");
      expect(pickRoof(corner, 1)).toMatchObject({
        featureId: "building-focal-corner-ne-shop",
        parentFeatureId: corner,
      });
      bundle.setConfidenceVisible(true);
      expect(pickRoof(corner, 0)?.featureId).toBe("building-focal-corner-ne-yard");
      expect(pickAt(...rear)?.featureId).not.toBe(bank.localId);
      for (const shell of roofTargets) {
        expect(pickAt(...surfaceCentroid(shell.footprint))?.featureId).not.toBe(shell.featureId);
      }
      const sourceRow = pickRoof(rowId);
      expect(sourceRow?.featureId).toBe(rowId);
      expect(sourceRow?.estimatedOrigin).toBeUndefined();
      const sourceSlab = bundle.layers.buildings.getObjectByName("confidence-footprints");
      expect(sourceSlab).toBeInstanceOf(THREE.Mesh);
      const slabRay = new THREE.Raycaster();
      slabRay.setFromCamera(new THREE.Vector2(), camera);
      const slabHits: THREE.Intersection[] = [];
      THREE.Mesh.prototype.raycast.call(sourceSlab, slabRay, slabHits);
      expect(slabHits[0]?.point.y).toBeCloseTo(0.05);
      bundle.setSelectedFeature(rowId);
      const selectedRow = bundle.layers.buildings.getObjectByName("building:" + rowId)!;
      expect(selectedRow.getObjectByProperty("isMesh", true)?.layers.isEnabled(0)).toBe(true);
      bundle.setSelectedFeature(null);
      expect(pickRoof(bank.localId)).toMatchObject({
        featureId: bank.localId,
        confidence: "known",
      });
      bundle.setConfidenceVisible(false);
      expect(pickRoof(corner, 0)?.featureId).not.toBe("building-focal-corner-ne-yard");
      expect(pickAt(...rear)).toMatchObject(annex);
      expect(pickRoof(rowId)).toMatchObject(shops);
      expect(pickRoof("building-focal-home")?.parentFeatureId).toBe("building-focal-home");
      const plan = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
      const home = planFocalHome(HOME_NEIGHBORHOOD, plan)!;
      const { midX, midZ, nx, nz } = home.front!;
      const outside = { x: midX + nx, z: midZ + nz };
      const inside = { x: midX - nx, z: midZ - nz };
      expect(pickAt(inside.x, inside.z)?.parentFeatureId).toBe(home.shell.localId);
      expect(pickAt(outside.x, outside.z)?.parentFeatureId).not.toBe(home.shell.localId);
      const safe = createWorldSafePose(HOME_NEIGHBORHOOD, massingPlan);
      expect(safe(outside.x, outside.z, 0, "pedestrian")).toBe(true);
      expect(safe(inside.x, inside.z, 0, "pedestrian")).toBe(false);
      const bvh = buildCollisionBvh(plan.streetWorld);
      const walk = resolveMovement(bvh, outside, { x: -2 * nx, z: -2 * nz });
      expect(walk.collisions).toBeGreaterThan(0);
      const clearance = (walk.position.x - midX) * nx + (walk.position.z - midZ) * nz;
      expect(clearance).toBeCloseTo(0.35, 2);
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20000);

  it("fits the pitched roof behind the striped awning to the source eaves and ridge", () => {
    const { massingPlan, facadePlan, infillPlan } = canonicalPlans();
    const { factory, dispose } = sharedMaterials();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );
    try {
      const house = HOME_NEIGHBORHOOD.buildings.find(
        (b) => b.localId === "building-focal-north-awning",
      )!;
      const rear = house.parts![1]!;
      const [footprint] = polygonsOf(rear.geometry);
      const glazedHouse = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!.streetBuildings.get(
        "building-focal-north-d017af94",
      )!;
      const [glazedFootprint] = polygonsOf(glazedHouse.geometry);
      const terrace = footprintWalls(glazedHouse.geometry).find((wall) => wall.nx < -0.9)!;
      let setback = Infinity;
      const roofs = bundle.group.getObjectByName("neighborhood-roofs:corrugated") as THREE.Mesh;
      const position = roofs.geometry.getAttribute("position");
      let area = 0;
      let crown = 0;
      let eave = Infinity;
      const slopes = new Set<number>();
      for (let i = 0; i < position.count; i += 3) {
        const a = new THREE.Vector3().fromBufferAttribute(position, i);
        const b = new THREE.Vector3().fromBufferAttribute(position, i + 1);
        const c = new THREE.Vector3().fromBufferAttribute(position, i + 2);
        const center: [number, number] = [(a.x + b.x + c.x) / 3, (a.z + b.z + c.z) / 3];
        if (pointInPolygon(center, glazedFootprint!)) {
          for (const vertex of [a, b, c]) {
            const depth =
              (terrace.midX - vertex.x) * terrace.nx + (terrace.midZ - vertex.z) * terrace.nz;
            setback = Math.min(setback, depth);
          }
        }
        if (!pointInPolygon(center, footprint!)) continue;
        for (const vertex of [a, b, c]) {
          expect(pointInPolygon([vertex.x, vertex.z], footprint!, 1e-4)).toBe(true);
          crown = Math.max(crown, vertex.y);
          eave = Math.min(eave, vertex.y);
        }
        const normal = new THREE.Triangle(a, b, c).getNormal(new THREE.Vector3());
        if (Math.abs(normal.z) > 0.01) slopes.add(Math.sign(normal.z));
        area += Math.abs((b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z)) / 2;
      }
      expect(area).toBeCloseTo(Math.abs(signedRingArea(footprint!.coordinates[0]!)), 3);
      expect(crown).toBeCloseTo(rear.wallHeight + rear.roofHeight!, 4);
      expect(eave).toBeCloseTo(rear.wallHeight + 0.04, 4);
      expect(slopes).toEqual(new Set([-1, 1]));
      expect(setback).toBeCloseTo(2.4, 3);
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20000);

  it("picks one estimated tower from both levels and restores the surveyed corner on inspection", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan, infillPlan } = canonicalPlans();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );
    try {
      const theatre = bundle.group.getObjectByName("dai-quang:auditorium")!;
      const visible = () => {
        let found = false;
        bundle.group.traverseVisible((obj) => {
          if (obj === theatre) found = true;
        });
        return found;
      };
      const { corner } = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!.tower;
      const [x, z] = surfaceCentroid(corner.geometry);
      const pick = (height: number) => {
        const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
        camera.position.set(x + 20, height, z);
        camera.lookAt(x, height, z);
        camera.updateMatrixWorld(true);
        bundle.group.updateMatrixWorld(true);
        return pickFeature(new THREE.Raycaster(), new THREE.Vector2(), camera, bundle.group);
      };
      const tower = {
        featureId: "building-focal-corner-sw",
        estimatedOrigin: "estimated_procedural",
        confidence: "inferred",
        estimatedLevels: 10,
      };
      expect(visible()).toBe(true);
      expect(pick(24)).toMatchObject(tower);
      expect(pick(5)).toMatchObject(tower);
      bundle.setConfidenceVisible(true);
      expect(visible()).toBe(false);
      expect(pick(24)?.featureId).not.toBe(tower.featureId);
      const source = pick(5);
      expect(source?.featureId).toBe(tower.featureId);
      expect(source?.estimatedOrigin).toBeUndefined();
      expect(source?.confidence).toBe("known");
      bundle.setConfidenceVisible(false);
      expect(pick(5)).toMatchObject(tower);
      expect(visible()).toBe(true);
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20000);

  it("highlights a selected massing building via single overlay proxy without exploding layer-0 meshes", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan, infillPlan } = canonicalPlans();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );
    try {
      const beforeCount = countVisibleLayer0Meshes(bundle.group);
      const targetId = massingPlan.items[0]!.sourceBuildingId;

      bundle.setSelectedFeature(targetId);
      const afterCount = countVisibleLayer0Meshes(bundle.group);
      expect(afterCount - beforeCount).toBeGreaterThanOrEqual(1);
      expect(afterCount - beforeCount).toBeLessThanOrEqual(3);

      const estimatedGroup = bundle.layers.buildings.getObjectByName("estimated-massing")!;
      let selectedOverlay: THREE.Mesh | null = null;
      let mergedShellVisible = false;
      estimatedGroup.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh) || obj instanceof THREE.InstancedMesh) return;
        if (obj.userData["mergedStatic"] && obj.visible) mergedShellVisible = true;
        if (obj.userData["staticPickProxy"] && obj.layers.isEnabled(0)) selectedOverlay = obj;
      });
      expect(mergedShellVisible).toBe(true);
      expect(selectedOverlay).not.toBeNull();
      const overlayMat = (selectedOverlay as unknown as THREE.Mesh)
        .material as THREE.MeshStandardMaterial;
      expect(overlayMat.emissive.getHexString()).toBe("c99422");
      expect(overlayMat.polygonOffset).toBe(true);

      bundle.setSelectedFeature(null);
      expect(countVisibleLayer0Meshes(bundle.group)).toBe(beforeCount);

      // Hiding estimated-urban-infill must leave zero orphaned infill roofs/trim inside estimated-massing.
      const infillGroup = bundle.layers.buildings.getObjectByName("estimated-urban-infill")!;
      infillGroup.visible = false;
      bundle.group.updateMatrixWorld(true);
      const down = new THREE.Vector3(0, -1, 0);
      const origin = new THREE.Vector3();
      const ray = new THREE.Raycaster();
      let leakedHits = 0;
      for (const item of infillPlan.items) {
        origin.set(item.center[0], 100, item.center[1]);
        ray.set(origin, down);
        if (ray.intersectObject(estimatedGroup, true).length > 0) leakedHits += 1;
      }
      expect(leakedHits).toBe(0);
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20_000);

  it("applies flat untextured confidence materials and toggles neighborhood night windows cleanly", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan } = canonicalPlans();
    const bundle = buildWorldMeshes(HOME_NEIGHBORHOOD, factory, "vi", massingPlan, facadePlan);
    try {
      const nightMesh = bundle.group.getObjectByName(
        "night-building-windows",
      ) as THREE.InstancedMesh;
      const fullNightCount = nightMesh.count;
      expect(fullNightCount).toBeGreaterThan(0);
      expect(fullNightCount).toBeLessThanOrEqual(2600);

      bundle.setConfidenceVisible(true);
      expect(bundle.layers.buildings.getObjectByName("estimated-massing")?.visible).toBe(false);
      expect(nightMesh.count).toBeLessThan(fullNightCount);
      expect(nightMesh.count).toBeGreaterThan(0);

      const focalMesh = bundle.layers.buildings
        .getObjectByName("building:building-focal-home")!
        .getObjectByProperty("isMesh", true) as THREE.Mesh;
      const focalMat = focalMesh.material as THREE.MeshStandardMaterial;
      expect(focalMat.vertexColors).toBe(false);
      expect(focalMat.map).toBeNull();
      expect(`#${focalMat.color.getHexString()}`).toBe(confidenceColor("known"));

      const unknownId = massingPlan.items[0]!.sourceBuildingId;
      const unknownMesh = bundle.layers.buildings
        .getObjectByName(`building:${unknownId}`)!
        .getObjectByProperty("isMesh", true) as THREE.Mesh;
      const unknownMat = unknownMesh.material as THREE.MeshStandardMaterial;
      expect(unknownMat.vertexColors).toBe(false);
      expect(unknownMat.map).toBeNull();
      expect(`#${unknownMat.color.getHexString()}`).toBe(confidenceColor("unknown"));

      bundle.setConfidenceVisible(false);
      expect(nightMesh.count).toBe(fullNightCount);
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20_000);

  it("disposes every neighborhood geometry and material on bundle teardown", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan } = canonicalPlans();
    const bundle = buildWorldMeshes(HOME_NEIGHBORHOOD, factory, "vi", massingPlan);
    const hoodGroup = bundle.layers.buildings.getObjectByName("neighborhood-houses")!;
    expect(hoodGroup).toBeTruthy();

    const geoDisposes: ReturnType<typeof vi.fn>[] = [];
    const matDisposes = new Map<THREE.Material, ReturnType<typeof vi.fn>>();
    hoodGroup.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const gSpy = vi.fn();
      obj.geometry.addEventListener("dispose", gSpy);
      geoDisposes.push(gSpy);
      const mat = obj.material as THREE.Material;
      if (!matDisposes.has(mat)) {
        const mSpy = vi.fn();
        mat.addEventListener("dispose", mSpy);
        matDisposes.set(mat, mSpy);
      }
    });
    expect(geoDisposes.length).toBeGreaterThanOrEqual(3);
    expect(matDisposes.size).toBeGreaterThanOrEqual(3);

    bundle.dispose();
    for (const spy of geoDisposes) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of matDisposes.values()) expect(spy).toHaveBeenCalledTimes(1);
    dispose();
  }, 20_000);

  it("occludes shared party walls and keeps projections clear of adjacent buildings and roads", () => {
    const makeRect = (id: string, x0: number, x1: number, z0: number, z1: number): Building => ({
      localId: id,
      footprintKind: "footprint",
      wallHeight: 0,
      roofType: "flat",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [x0, z0],
            [x1, z0],
            [x1, z1],
            [x0, z1],
            [x0, z0],
          ],
        ],
      },
      provenance: { source: "osm", quality: "unknown" },
    });
    const world: WorldData = {
      manifest: { ...structuredClone(SYNTHETIC_NEIGHBORHOOD.manifest), isSynthetic: false },
      roads: [
        {
          localId: "test-main",
          polylineENU: [
            [-20, -4.4],
            [20, -4.4],
          ],
          connectorIds: [],
          roadClass: "primary",
          carriagewayWidth: 8,
          elevationLayer: 0,
          structure: "surface",
          direction: "both",
          surface: "asphalt",
          provenance: { source: "osm", quality: "unknown" },
        },
      ],
      buildings: [
        makeRect("house-a", 0, 5, 0, 10),
        makeRect("house-b", 5.04, 10.04, 0, 10),
        makeRect("house-c-partial", -4.04, -0.04, 0, 3.6),
      ],
      lots: [],
    };
    const massingPlan = {
      origin: "estimated_procedural" as const,
      seed: 42,
      items: world.buildings.map((b) => ({
        localId: `massing-${b.localId}`,
        sourceBuildingId: b.localId,
        origin: "estimated_procedural" as const,
        footprint: b.geometry,
        position:
          b.localId === "house-a"
            ? ([2.5, 5] as [number, number])
            : b.localId === "house-b"
              ? ([7.54, 5] as [number, number])
              : ([-2.04, 1.8] as [number, number]),
        levels: 3,
        wallHeight: 9.9,
        roofType: "flat" as const,
      })),
      skippedSourceBuildingIds: [],
    };
    const disposables: { dispose: () => void }[] = [];
    const houseMats = createHouseMaterialSet(disposables);
    const result = buildNeighborhoodHouses(world, massingPlan, null, null, houseMats, disposables);
    try {
      const trimMesh = result.group.getObjectByName("neighborhood-facades:trim") as THREE.Mesh;
      expect(trimMesh).toBeInstanceOf(THREE.Mesh);
      const pos = trimMesh.geometry.getAttribute("position");
      const norm = trimMesh.geometry.getAttribute("normal");
      let sharedPartyWallQuads = 0;
      let partialNeighborPenetrations = 0;
      let exposedPartialSideQuads = 0;
      let roadEncroachments = 0;
      for (let i = 0; i < pos.count; i += 3) {
        const cx = (pos.getX(i) + pos.getX(i + 1) + pos.getX(i + 2)) / 3;
        const cy = (pos.getY(i) + pos.getY(i + 1) + pos.getY(i + 2)) / 3;
        const cz = (pos.getZ(i) + pos.getZ(i + 1) + pos.getZ(i + 2)) / 3;
        const nx = (norm.getX(i) + norm.getX(i + 1) + norm.getX(i + 2)) / 3;
        const ny = (norm.getY(i) + norm.getY(i + 1) + norm.getY(i + 2)) / 3;
        // Shared party gap is x in [5.0, 5.04] below roofline (cy < 9.85).
        if (Math.abs(ny) < 0.2 && Math.abs(nx) > 0.7 && cy < 9.85 && cx > 4.98 && cx < 5.06) {
          sharedPartyWallQuads += 1;
        }
        // Partially adjoining gap is x in [-0.06, 0.02], z in [0, 3.6]; exposed half is z in (3.6, 10).
        if (Math.abs(ny) < 0.2 && nx < -0.7 && cy < 9.85 && cx > -0.08 && cx < 0.02) {
          if (cz < 3.6) partialNeighborPenetrations += 1;
          else if (cz > 3.7 && cz < 10.0) exposedPartialSideQuads += 1;
        }
        // Carriageway edge is at z = -0.4; clearance requires z >= -0.05 (road halfWidth + 0.35 m).
        if (cy < 9.85 && cz < -0.06) {
          roadEncroachments += 1;
        }
      }
      expect(sharedPartyWallQuads).toBe(0);
      expect(partialNeighborPenetrations).toBe(0);
      expect(exposedPartialSideQuads).toBeGreaterThan(0);
      expect(roadEncroachments).toBe(0);
      result.group.updateMatrixWorld(true);
      const roofRay = new THREE.Raycaster(
        new THREE.Vector3(2.5, 50, 5),
        new THREE.Vector3(0, -1, 0),
      );
      const roofHit = roofRay.intersectObject(result.group, true)[0];
      expect(roofHit?.point.y).toBeCloseTo(9.9 + 0.16, 2);
    } finally {
      disposables.forEach((d) => d.dispose());
    }
  });

  it("enforces rotated tum polygon containment, outward FrontSide winding, and strict roof height limits", () => {
    const lShape: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [8, 0],
          [8, 3],
          [3, 3],
          [3, 8],
          [0, 8],
          [0, 0],
        ],
      ],
    };
    // Center of bbox (4, 4) lies inside the concave notch -> rotated tum MUST be rejected.
    expect(rotatedRectFitsPolygon(lShape, 4, 4, 1, 0, 1.1, 1.1)).toBe(false);
    // Inside the bottom-left wing (1.5, 1.5) fits cleanly.
    expect(rotatedRectFitsPolygon(lShape, 1.5, 1.5, 1, 0, 1.0, 1.0)).toBe(true);

    // Off-center courtyard hole fully enclosed inside a candidate rectangle must be rejected.
    const offCenterCourtyard: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
          [0, 0],
        ],
        [
          [5.4, 5.2],
          [6.2, 5.2],
          [6.2, 6.0],
          [5.4, 6.0],
          [5.4, 5.2],
        ],
      ],
    };
    // Center (5,5), all 4 corners, and all 4 edge midpoints lie outside the off-center hole.
    expect(rotatedRectFitsPolygon(offCenterCourtyard, 5, 5, 1, 0, 2, 2)).toBe(false);
    expect(
      rotatedRectFitsPolygon(offCenterCourtyard, 5, 5, Math.SQRT1_2, Math.SQRT1_2, 2.2, 2.2),
    ).toBe(false);
    // Touching the hole edge at x = 5.4 is also rejected.
    expect(rotatedRectFitsPolygon(offCenterCourtyard, 4.4, 5.6, 1, 0, 1.0, 1.0)).toBe(false);
    // Clear wing away from the courtyard hole fits cleanly (including touching outer wall).
    expect(rotatedRectFitsPolygon(offCenterCourtyard, 2.5, 5, 1, 0, 1.5, 1.5)).toBe(true);
    expect(rotatedRectFitsPolygon(offCenterCourtyard, 2, 2, 1, 0, 2, 2)).toBe(true);

    const rect: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [7, 0],
          [7, 6],
          [0, 6],
          [0, 0],
        ],
      ],
    };
    const limits: ReadonlyArray<readonly ["corrugated" | "flat" | "terrace_tum", number]> = [
      ["corrugated", 0.18],
      ["flat", 0.16],
      ["terrace_tum", 2.26],
    ];
    for (const [roofType, maxAllowance] of limits) {
      const builders = {
        corrugated: new HouseGeometry(),
        terrace: new HouseGeometry(),
        clay: new HouseGeometry(),
        trim: new HouseGeometry(),
      };
      addHouseRoof(
        {
          id: `roof-check-${roofType}`,
          footprint: rect,
          baseElevation: 0,
          wallHeight: 6.6,
          roofType,
          wallColor: "#dfd3be",
          levels: 2,
        },
        builders,
      );
      let totalVerts = 0;
      for (const builder of Object.values(builders)) {
        const geo = builder.build();
        if (!geo) continue;
        const pos = geo.getAttribute("position");
        const norm = geo.getAttribute("normal");
        totalVerts += pos.count;
        const a = new THREE.Vector3();
        const b = new THREE.Vector3();
        const c = new THREE.Vector3();
        const n = new THREE.Vector3();
        for (let i = 0; i < pos.count; i += 3) {
          a.fromBufferAttribute(pos, i);
          b.fromBufferAttribute(pos, i + 1);
          c.fromBufferAttribute(pos, i + 2);
          expect(Math.max(a.y, b.y, c.y)).toBeLessThanOrEqual(6.6 + maxAllowance + 1e-4);
          n.fromBufferAttribute(norm, i);
          const faceCross = b.clone().sub(a).cross(c.clone().sub(a));
          expect(faceCross.dot(n)).toBeGreaterThanOrEqual(0);
        }
        geo.dispose();
      }
      expect(totalVerts).toBeGreaterThan(0);
    }
  });

  it("clips pitched corrugated roofs to footprints across skewed/concave quads and all 916 canonical massing items", () => {
    const triArea2D = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number) =>
      Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) * 0.5;

    const surfaceArea2D = (polys: readonly PolygonGeometry[]) => {
      let area = 0;
      for (const poly of polys) {
        let polyArea = Math.abs(signedRingArea(ringWithoutClosure(poly.coordinates[0] ?? [])));
        for (let h = 1; h < poly.coordinates.length; h += 1) {
          polyArea -= Math.abs(signedRingArea(ringWithoutClosure(poly.coordinates[h] ?? [])));
        }
        area += Math.max(0, polyArea);
      }
      return area;
    };

    const assertRoofContained = (
      id: string,
      footprint: PolygonGeometry,
      roofType: "corrugated" | "flat" | "terrace_tum",
      wallHeight: number,
      levels: number,
      expectPitched: boolean,
    ) => {
      const builders = {
        corrugated: new HouseGeometry(),
        terrace: new HouseGeometry(),
        clay: new HouseGeometry(),
        trim: new HouseGeometry(),
      };
      addHouseRoof(
        {
          id,
          footprint,
          baseElevation: 0,
          wallHeight,
          roofType,
          wallColor: "#dfd3be",
          levels,
          detailed: true,
        },
        builders,
      );
      const footArea = surfaceArea2D([footprint]);
      const deckBuilders =
        roofType === "corrugated" ? [builders.corrugated, builders.clay] : [builders.terrace];
      let roofArea = 0;
      let maxY = -Infinity;
      let minY = Infinity;
      const allowance = roofType === "corrugated" ? 0.18 : roofType === "flat" ? 0.16 : 2.26;
      for (const builder of deckBuilders) {
        const geo = builder.build();
        if (!geo) continue;
        const pos = geo.getAttribute("position");
        const norm = geo.getAttribute("normal");
        for (let i = 0; i < pos.count; i += 3) {
          const ax = pos.getX(i),
            ay = pos.getY(i),
            az = pos.getZ(i);
          const bx = pos.getX(i + 1),
            by = pos.getY(i + 1),
            bz = pos.getZ(i + 1);
          const cx = pos.getX(i + 2),
            cy = pos.getY(i + 2),
            cz = pos.getZ(i + 2);
          roofArea += triArea2D(ax, az, bx, bz, cx, cz);
          maxY = Math.max(maxY, ay, by, cy);
          minY = Math.min(minY, ay, by, cy);
          expect(Math.max(ay, by, cy)).toBeLessThanOrEqual(wallHeight + allowance + 1e-4);
          const e1x = bx - ax,
            e1y = by - ay,
            e1z = bz - az;
          const e2x = cx - ax,
            e2y = cy - ay,
            e2z = cz - az;
          const crossDot =
            (e1y * e2z - e1z * e2y) * norm.getX(i) +
            (e1z * e2x - e1x * e2z) * norm.getY(i) +
            (e1x * e2y - e1y * e2x) * norm.getZ(i);
          expect(crossDot).toBeGreaterThanOrEqual(0);
          const mx = (ax + bx + cx) / 3;
          const mz = (az + bz + cz) / 3;
          expect(pointInPolygon([mx, mz], footprint, 1e-3)).toBe(true);
          for (const [vx, vz] of [
            [ax, az],
            [bx, bz],
            [cx, cz],
          ] as const) {
            // Pull slightly toward triangle centroid so hole-boundary vertices stay strictly inside solid area.
            const px = vx + (mx - vx) * 0.02;
            const pz = vz + (mz - vz) * 0.02;
            expect(pointInPolygon([px, pz], footprint, 1e-3)).toBe(true);
          }
        }
        geo.dispose();
      }
      expect(Math.abs(roofArea - footArea)).toBeLessThanOrEqual(0.01);
      if (expectPitched) {
        expect(maxY - minY).toBeGreaterThan(0.05);
      } else if (roofType === "corrugated") {
        expect(maxY - minY).toBeLessThan(1e-3);
      }
      // Verify corrugated ridge flashing caps / skylights stay strictly inside the footprint.
      if (roofType === "corrugated") {
        const trimGeo = builders.trim.build();
        if (trimGeo) {
          const pos = trimGeo.getAttribute("position");
          const norm = trimGeo.getAttribute("normal");
          for (let i = 0; i < pos.count; i += 3) {
            if (norm.getY(i) < 0.5) continue;
            for (let k = 0; k < 3; k += 1) {
              expect(pointInPolygon([pos.getX(i + k), pos.getZ(i + k)], footprint, 1e-3)).toBe(
                true,
              );
            }
          }
          trimGeo.dispose();
        }
      }
    };

    // 1. Skewed parallelogram quad: must emit pitched ridge clipped strictly inside the footprint.
    const skewedQuad: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [8, 0],
          [12, 5],
          [4, 5],
          [0, 0],
        ],
      ],
    };
    assertRoofContained("skewed-quad", skewedQuad, "corrugated", 6.6, 2, true);

    // 2. Concave dart quad (4 vertices, non-convex): must fall back cleanly to a flat corrugated deck.
    const concaveDart: PolygonGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [10, 0],
          [5, 2],
          [5, 8],
          [0, 0],
        ],
      ],
    };
    assertRoofContained("concave-dart", concaveDart, "corrugated", 6.6, 2, false);

    // 3. All 916 canonical massing items: <= 0.01 m² overflow, 0 neighbor overhangs, full footprint coverage.
    const { massingPlan } = canonicalPlans();
    expect(massingPlan.items).toHaveLength(916);
    const landmarks = planFocalLandmarks(HOME_NEIGHBORHOOD, massingPlan)!;
    const neighborBounds = massingPlan.items.map((item) => {
      const polys = polygonsOf(item.footprint);
      let minX = Infinity,
        minZ = Infinity,
        maxX = -Infinity,
        maxZ = -Infinity;
      for (const poly of polys) {
        for (const [x, z] of ringWithoutClosure(poly.coordinates[0] ?? [])) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
        }
      }
      return { id: item.localId, polys, minX, minZ, maxX, maxZ };
    });

    let pitchedCorrugatedCount = 0;
    let maxOverflowArea = 0;
    let maxCoverageGap = 0;
    let neighborOverhangHits = 0;

    for (let idx = 0; idx < massingPlan.items.length; idx += 1) {
      const item = massingPlan.items[idx]!;
      const polys = neighborBounds[idx]!.polys;
      const footArea = surfaceArea2D(polys);
      const builders = {
        corrugated: new HouseGeometry(),
        terrace: new HouseGeometry(),
        clay: new HouseGeometry(),
        trim: new HouseGeometry(),
      };
      addHouseRoof(
        {
          id: item.localId,
          footprint: item.footprint,
          baseElevation: 0,
          wallHeight: item.wallHeight,
          roofType: item.roofType,
          wallColor: "#dfd3be",
          levels: item.levels,
          roofBays: item === landmarks.row ? landmarks.shopCount : 1,
          detailed: true,
        },
        builders,
      );
      const deckBuilders =
        item.roofType === "corrugated" ? [builders.corrugated, builders.clay] : [builders.terrace];
      let roofArea = 0;
      let overflowArea = 0;
      let maxY = -Infinity;
      let minY = Infinity;
      const allowance =
        item.roofType === "corrugated" ? 0.18 : item.roofType === "flat" ? 0.16 : 2.26;

      for (const builder of deckBuilders) {
        const geo = builder.build();
        if (!geo) continue;
        const pos = geo.getAttribute("position");
        for (let i = 0; i < pos.count; i += 3) {
          const ax = pos.getX(i),
            ay = pos.getY(i),
            az = pos.getZ(i);
          const bx = pos.getX(i + 1),
            by = pos.getY(i + 1),
            bz = pos.getZ(i + 1);
          const cx = pos.getX(i + 2),
            cy = pos.getY(i + 2),
            cz = pos.getZ(i + 2);
          const area = triArea2D(ax, az, bx, bz, cx, cz);
          roofArea += area;
          maxY = Math.max(maxY, ay, by, cy);
          minY = Math.min(minY, ay, by, cy);
          expect(Math.max(ay, by, cy)).toBeLessThanOrEqual(item.wallHeight + allowance + 1e-4);
          const mx = (ax + bx + cx) / 3;
          const mz = (az + bz + cz) / 3;
          const samples: readonly (readonly [number, number])[] = [
            [mx, mz],
            [ax + (mx - ax) * 0.02, az + (mz - az) * 0.02],
            [bx + (mx - bx) * 0.02, bz + (mz - bz) * 0.02],
            [cx + (mx - cx) * 0.02, cz + (mz - cz) * 0.02],
          ];
          const outsideCount = samples.filter(
            ([sx, sz]) => !polys.some((poly) => pointInPolygon([sx, sz], poly, 1e-3)),
          ).length;
          if (outsideCount > 0) overflowArea += (area * outsideCount) / samples.length;

          if (item.roofType === "corrugated") {
            const triMinX = Math.min(ax, bx, cx);
            const triMaxX = Math.max(ax, bx, cx);
            const triMinZ = Math.min(az, bz, cz);
            const triMaxZ = Math.max(az, bz, cz);
            for (let nIdx = 0; nIdx < neighborBounds.length; nIdx += 1) {
              if (nIdx === idx) continue;
              const nb = neighborBounds[nIdx]!;
              if (
                triMaxX < nb.minX ||
                triMinX > nb.maxX ||
                triMaxZ < nb.minZ ||
                triMinZ > nb.maxZ
              ) {
                continue;
              }
              if (
                samples.some(([sx, sz]) => nb.polys.some((poly) => pointInPolygon([sx, sz], poly)))
              ) {
                neighborOverhangHits += 1;
              }
            }
          }
        }
        geo.dispose();
      }
      if (item.roofType === "corrugated" && maxY - minY > 0.01) pitchedCorrugatedCount += 1;
      if (overflowArea > maxOverflowArea) maxOverflowArea = overflowArea;
      const gap = Math.abs(roofArea - footArea);
      if (gap > maxCoverageGap) maxCoverageGap = gap;

      if (item.roofType === "corrugated") {
        const trimGeo = builders.trim.build();
        if (trimGeo) {
          const pos = trimGeo.getAttribute("position");
          const norm = trimGeo.getAttribute("normal");
          for (let i = 0; i < pos.count; i += 3) {
            if (norm.getY(i) < 0.5) continue;
            for (let k = 0; k < 3; k += 1) {
              const x = pos.getX(i + k);
              const z = pos.getZ(i + k);
              expect(polys.some((poly) => pointInPolygon([x, z], poly, 1e-3))).toBe(true);
            }
          }
          trimGeo.dispose();
        }
      }
    }

    expect(pitchedCorrugatedCount).toBeGreaterThanOrEqual(200);
    expect(maxOverflowArea).toBeLessThanOrEqual(0.01);
    expect(maxCoverageGap).toBeLessThanOrEqual(0.01);
    expect(neighborOverhangHits).toBe(0);
  }, 20_000);

  it("seals pitched corrugated perimeter gables up to the clipped slope height with outward winding", () => {
    const cases: ReadonlyArray<{ id: string; footprint: PolygonGeometry; distant: boolean }> = [
      {
        id: "gable-rect-near",
        distant: false,
        footprint: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [7, 0],
              [7, 6],
              [0, 6],
              [0, 0],
            ],
          ],
        },
      },
      {
        id: "gable-skewed-near",
        distant: false,
        footprint: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [8, 0],
              [12, 5],
              [4, 5],
              [0, 0],
            ],
          ],
        },
      },
      {
        id: "gable-skewed-distant",
        distant: true,
        footprint: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [8, 0],
              [12, 5],
              [4, 5],
              [0, 0],
            ],
          ],
        },
      },
    ];

    for (const tc of cases) {
      const wallHeight = 6.6;
      const builders = {
        corrugated: new HouseGeometry(),
        terrace: new HouseGeometry(),
        clay: new HouseGeometry(),
        trim: new HouseGeometry(),
      };
      addHouseRoof(
        {
          id: tc.id,
          footprint: tc.footprint,
          baseElevation: 0,
          wallHeight,
          roofType: "corrugated",
          wallColor: "#dfd3be",
          levels: 2,
          detailed: true,
          distant: tc.distant,
        },
        builders,
      );

      // Collect boundary ridge crown points from the clipped pitched roof surface (y ~= wallHeight + 0.175).
      const crownBoundaryPts: Array<readonly [number, number, number]> = [];
      for (const deck of [builders.corrugated, builders.clay]) {
        const geo = deck.build();
        if (!geo) continue;
        const pos = geo.getAttribute("position");
        for (let i = 0; i < pos.count; i += 1) {
          const x = pos.getX(i),
            y = pos.getY(i),
            z = pos.getZ(i);
          if (
            y >= wallHeight + 0.17 &&
            !crownBoundaryPts.some(([px, , pz]) => Math.hypot(px - x, pz - z) < 1e-3)
          ) {
            crownBoundaryPts.push([x, y, z]);
          }
        }
        geo.dispose();
      }
      expect(crownBoundaryPts).toHaveLength(2);

      const trimGeo = builders.trim.build();
      expect(trimGeo).not.toBeNull();
      const pos = trimGeo!.getAttribute("position");
      const norm = trimGeo!.getAttribute("normal");
      let verticalGableTris = 0;
      let interiorRidgeWallTris = 0;
      const crownMaxClosureY = crownBoundaryPts.map(() => -Infinity);
      const a = new THREE.Vector3();
      const b = new THREE.Vector3();
      const c = new THREE.Vector3();
      const n = new THREE.Vector3();

      for (let i = 0; i < pos.count; i += 3) {
        a.fromBufferAttribute(pos, i);
        b.fromBufferAttribute(pos, i + 1);
        c.fromBufferAttribute(pos, i + 2);
        n.fromBufferAttribute(norm, i);
        expect(Math.max(a.y, b.y, c.y)).toBeLessThanOrEqual(wallHeight + 0.18 + 1e-4);
        expect(b.clone().sub(a).cross(c.clone().sub(a)).dot(n)).toBeGreaterThanOrEqual(0);
        if (Math.abs(n.y) > 0.1) continue;
        const triMaxY = Math.max(a.y, b.y, c.y);
        const triMinY = Math.min(a.y, b.y, c.y);
        if (triMinY > wallHeight + 0.05) continue; // skip ridge flashing cap side faces
        verticalGableTris += 1;
        // No vertical closure quad should ever sit strictly inside the footprint along the internal ridge chord.
        const midX = (a.x + b.x + c.x) / 3;
        const midZ = (a.z + b.z + c.z) / 3;
        const minDistToCrownLine = Math.min(
          ...crownBoundaryPts.map(([cx, , cz]) => Math.hypot(midX - cx, midZ - cz)),
        );
        if (
          minDistToCrownLine > 0.25 &&
          pointInPolygon([midX, midZ], tc.footprint) &&
          pointInPolygon([midX + n.x * 0.02, midZ + n.z * 0.02], tc.footprint)
        ) {
          interiorRidgeWallTris += 1;
        }
        for (let ci = 0; ci < crownBoundaryPts.length; ci += 1) {
          const [cx, , cz] = crownBoundaryPts[ci]!;
          for (const v of [a, b, c]) {
            if (Math.hypot(v.x - cx, v.z - cz) <= 0.02 && v.y > crownMaxClosureY[ci]!) {
              crownMaxClosureY[ci] = v.y;
            }
          }
        }
        // Strict 0 mm footprint containment: every perimeter gable closure vertex lies on/inside the footprint.
        for (const v of [a, b, c]) {
          expect(pointInPolygon([v.x, v.z], tc.footprint, 1e-4)).toBe(true);
        }
        expect(triMaxY).toBeLessThanOrEqual(wallHeight + 0.176);
      }
      trimGeo!.dispose();

      expect(verticalGableTris).toBeGreaterThanOrEqual(8);
      expect(interiorRidgeWallTris).toBe(0);
      for (let ci = 0; ci < crownBoundaryPts.length; ci += 1) {
        // Perimeter gable closure reaches the exact clipped ridge crown (+0.175 m), leaving 0 gap.
        expect(crownBoundaryPts[ci]![1] - crownMaxClosureY[ci]!).toBeLessThanOrEqual(1e-3);
      }
    }
  });

  it("grounds wall bases with AO vertex darkening, illuminates core night crossings, and diversifies tree yaw", () => {
    // 1. Wall-base AO darkening via paintExtrudedShellColors (zero extra draws/tris).
    const wallBox = new THREE.BoxGeometry(4, 10, 4);
    wallBox.translate(0, 5, 0);
    paintExtrudedShellColors(wallBox, "#dfd3be", 10);
    const posAttr = wallBox.getAttribute("position");
    const normAttr = wallBox.getAttribute("normal");
    const colAttr = wallBox.getAttribute("color");
    let bottomSum = 0,
      bottomCount = 0,
      topWallSum = 0,
      topWallCount = 0;
    for (let i = 0; i < posAttr.count; i += 1) {
      if (Math.abs(normAttr.getY(i)) > 0.5) continue;
      const lum = (colAttr.getX(i) + colAttr.getY(i) + colAttr.getZ(i)) / 3;
      if (posAttr.getY(i) < 1) {
        bottomSum += lum;
        bottomCount += 1;
      } else if (posAttr.getY(i) > 9) {
        topWallSum += lum;
        topWallCount += 1;
      }
    }
    expect(bottomCount).toBeGreaterThan(0);
    expect(topWallCount).toBeGreaterThan(0);
    const bottomMean = bottomSum / bottomCount;
    const topMean = topWallSum / topWallCount;
    // Bottom vertices carry ~12-14% perceived (sRGB) / ~18-24% linear darkening vs upper plaster.
    expect(bottomMean / topMean).toBeGreaterThan(0.7);
    expect(bottomMean / topMean).toBeLessThan(0.88);
    wallBox.dispose();

    // 2. Night-only street glow pools illuminate the central 30 m intersection with fog disabled, <= 1.8k tris, and 0 PointLights.
    const disposables: Array<{ dispose: () => void }> = [];
    const { massingPlan } = canonicalPlans();
    const nightLayer = createWorldNightWindows(HOME_NEIGHBORHOOD, massingPlan, disposables);
    try {
      expect(nightLayer.group.visible).toBe(false);
      const glowMesh = nightLayer.group.getObjectByName("night-street-glow-pools") as THREE.Mesh;
      expect(glowMesh).toBeInstanceOf(THREE.Mesh);
      const glowMat = glowMesh.material as THREE.MeshBasicMaterial;
      expect(glowMat.blending).toBe(THREE.AdditiveBlending);
      expect(glowMat.depthWrite).toBe(false);
      expect(glowMat.fog).toBe(false);
      expect(glowMat.polygonOffset).toBe(true);
      expect(glowMat.map).toBeNull();
      const glowTris = glowMesh.geometry.index!.count / 3;
      expect(glowTris).toBeGreaterThan(0);
      expect(glowTris).toBeLessThanOrEqual(1800);
      const glowPos = glowMesh.geometry.getAttribute("position");
      const poolCount = glowTris / 48;
      let poolsWithin30m = 0;
      for (let p = 0; p < poolCount; p += 1) {
        const x = glowPos.getX(p * 33);
        const z = glowPos.getZ(p * 33);
        if (x * x + z * z <= 30 * 30) poolsWithin30m += 1;
      }
      expect(poolsWithin30m).toBeGreaterThanOrEqual(4);
      const hits: THREE.Intersection[] = [];
      glowMesh.raycast(new THREE.Raycaster(), hits);
      expect(hits).toHaveLength(0);
      nightLayer.setNight(true);
      expect(nightLayer.group.visible).toBe(true);
      nightLayer.setNight(false);
      expect(nightLayer.group.visible).toBe(false);
    } finally {
      disposables.forEach((d) => d.dispose());
    }

    // 3. Full-ID tree yaw variation removes the 5-angle length-only repetition on canonical mid trees.
    const surroundingsPlan = planSurroundings(HOME_NEIGHBORHOOD, HOME_ENRICHMENT!, "mid");
    const surroundingsMeshes = createSurroundingsMeshes(surroundingsPlan);
    try {
      const distinctYaws = new Set<string>();
      const m4 = new THREE.Matrix4();
      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      const euler = new THREE.Euler();
      for (const child of surroundingsMeshes.trees.children) {
        if (!(child instanceof THREE.InstancedMesh) || child.name === "surroundings-tree-trunk") {
          continue;
        }
        for (let i = 0; i < child.count; i += 1) {
          child.getMatrixAt(i, m4);
          m4.decompose(pos, quat, scale);
          euler.setFromQuaternion(quat, "YXZ");
          distinctYaws.add(euler.y.toFixed(3));
        }
      }
      expect(distinctYaws.size).toBeGreaterThanOrEqual(100);
    } finally {
      surroundingsMeshes.dispose();
    }
  });

  it("emits 4-tri positive-determinant night windows capped at 2600 instances", () => {
    const { factory, dispose } = sharedMaterials();
    const { massingPlan, facadePlan, infillPlan } = canonicalPlans();
    const bundle = buildWorldMeshes(
      HOME_NEIGHBORHOOD,
      factory,
      "vi",
      massingPlan,
      facadePlan,
      infillPlan,
    );
    try {
      const windows = bundle.group.getObjectByName("night-building-windows") as THREE.InstancedMesh;
      expect(windows).toBeInstanceOf(THREE.InstancedMesh);
      expect(windows.count).toBeGreaterThan(200);
      expect(windows.count).toBeLessThanOrEqual(2600);
      // 4-triangle skirtless double-face quad = 12 vertices (67% fewer tris than 12-tri BoxGeometry).
      expect(windows.geometry.getAttribute("position").count).toBe(12);
      const mat = new THREE.Matrix4();
      for (let i = 0; i < windows.count; i += 1) {
        windows.getMatrixAt(i, mat);
        expect(mat.determinant()).toBeGreaterThan(0);
      }
    } finally {
      bundle.dispose();
      dispose();
    }
  }, 20_000);

  it("swaps and disposes life renderer geometries cleanly when switching between mid and low tiers", () => {
    const sim = createLifeSimulation(SYNTHETIC_NEIGHBORHOOD, 12345);
    const renderer = createLifeRenderer(sim, "mid");
    try {
      const kindMeshes = renderer.group.children.filter(
        (child): child is THREE.InstancedMesh =>
          child instanceof THREE.InstancedMesh && child.name !== "life-headlamps",
      );
      expect(kindMeshes).toHaveLength(20);
      const midGeos = kindMeshes.map((m) => m.geometry);
      const midDisposeSpies = midGeos.map((g) => {
        const spy = vi.fn();
        g.addEventListener("dispose", spy);
        return spy;
      });

      renderer.update(1 / 30, { tier: "low", fps: 60, density: 1, hour: 12, speed: 1 });
      for (const spy of midDisposeSpies) expect(spy).toHaveBeenCalledTimes(1);
      const lowGeos = kindMeshes.map((m) => m.geometry);
      for (let i = 0; i < lowGeos.length; i += 1) {
        expect(lowGeos[i]).not.toBe(midGeos[i]);
      }

      const lowDisposeSpies = lowGeos.map((g) => {
        const spy = vi.fn();
        g.addEventListener("dispose", spy);
        return spy;
      });
      renderer.update(1 / 30, { tier: "mid", fps: 60, density: 1, hour: 12, speed: 1 });
      for (const spy of lowDisposeSpies) expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      renderer.dispose();
      sim.dispose();
    }
  });
});
