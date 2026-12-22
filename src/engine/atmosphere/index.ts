import * as THREE from "three";
import type { StreetCanopy } from "../world/streetWeather";
import { createTireTracks, rainVertexShader } from "./rain";
export type AtmosphereWeather = "sunny" | "cloudy" | "rain" | "storm";
export type AtmosphereFestival =
  "normal" | "tet" | "midautumn" | "christmas" | "reunification" | "national";
export type AtmosphereSeason = "auto" | "dry" | "wet";
export interface AtmosphereState {
  timeOfDayMinutes: number;
  weather: AtmosphereWeather;
  festival: AtmosphereFestival;
  selectedDate?: string | Date;
  season?: AtmosphereSeason;
  atmosphereEnabled?: boolean;
  floodLevel?: number;
  moonPhase?: number;
  astronomy?: {
    sunAzimuthDeg?: number;
    sunElevationDeg?: number;
    moonAzimuthDeg?: number;
    moonElevationDeg?: number;
  } | null;
}
export interface AtmosphereLayerOptions {
  scene: THREE.Scene;
  sky: THREE.Color;
  hemisphere: THREE.HemisphereLight;
  sun: THREE.DirectionalLight;
  moon?: THREE.DirectionalLight;
  onRoadWet: (wet: boolean) => void;
  host?: HTMLElement;
  tier?: "low" | "mid" | "high";
  festivalsEnabled?: boolean;
  enabledFestivals?: readonly AtmosphereFestival[];
  warmFestivals?: boolean;
  floodEnabled?: boolean;
}

const DEFAULT_FESTIVALS: readonly AtmosphereFestival[] = [
  "normal",
  "tet",
  "midautumn",
  "christmas",
  "reunification",
  "national",
];
const clamp = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
/** Explicit art-direction fallback, not georeferencing or a site observation. */
export function solarPosition(state: Pick<AtmosphereState, "timeOfDayMinutes" | "selectedDate">) {
  const fraction = (((state.timeOfDayMinutes % 1440) + 1440) % 1440) / 1440;
  return {
    azimuthDeg: (fraction * 360) % 360,
    elevationDeg: 72 * Math.cos(fraction * Math.PI * 2 - Math.PI) - 18,
  };
}
function enu(az: number, el: number, radius: number, target: THREE.Vector3) {
  const a = THREE.MathUtils.degToRad(az),
    e = THREE.MathUtils.degToRad(el);
  target.set(
    Math.sin(a) * Math.cos(e) * radius,
    Math.sin(e) * radius,
    -Math.cos(a) * Math.cos(e) * radius,
  );
}
function starGeometry(radius: number) {
  const shape = new THREE.Shape();
  for (let i = 0; i < 10; i++) {
    const angle = Math.PI / 2 + (i * Math.PI) / 5,
      r = i % 2 === 0 ? radius : radius * 0.4;
    if (i === 0) shape.moveTo(Math.cos(angle) * r, Math.sin(angle) * r);
    else shape.lineTo(Math.cos(angle) * r, Math.sin(angle) * r);
  }
  shape.closePath();
  return new THREE.ShapeGeometry(shape);
}
export function createAtmosphereLayer(options: AtmosphereLayerOptions) {
  const { scene, sky, hemisphere, sun, moon, onRoadWet, host } = options;
  const group = new THREE.Group();
  group.name = "atmosphere-layer";
  group.userData["nonPickable"] = true;
  group.userData["illustrationOnly"] = true;
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const geometry = <T extends THREE.BufferGeometry>(g: T): T => {
    geometries.add(g);
    return g;
  };
  const material = <T extends THREE.Material>(m: T): T => {
    materials.add(m);
    return m;
  };
  const festivalsEnabled = options.festivalsEnabled !== false;
  const warmFestivals = options.warmFestivals ?? festivalsEnabled;
  const activeFestivals = options.enabledFestivals ?? DEFAULT_FESTIVALS;
  const floodEnabled = options.floodEnabled !== false;
  const decorations = new Map<AtmosphereFestival, THREE.Group>();
  if (festivalsEnabled) {
    const red = material(
      new THREE.MeshLambertMaterial({
        color: "#bf2525",
        emissive: "#ac1919",
        emissiveIntensity: 0.35,
        side: THREE.DoubleSide,
      }),
    );
    const gold = material(
      new THREE.MeshLambertMaterial({
        color: "#ffce4f",
        emissive: "#ffc23b",
        emissiveIntensity: 0.45,
        side: THREE.DoubleSide,
      }),
    );
    const green = material(new THREE.MeshLambertMaterial({ color: "#2d7352" }));
    const lanternGeo = geometry(new THREE.SphereGeometry(0.6, 8, 6));
    const flowerGeo = geometry(new THREE.CircleGeometry(0.2, 8));
    const starGeo = geometry(starGeometry(0.8));
    const flags = geometry(new THREE.PlaneGeometry(4, 2.5));
    const mesh = (
      g: THREE.BufferGeometry,
      m: THREE.Material,
      parent: THREE.Group,
      x: number,
      y: number,
      z = 0,
    ) => {
      const object = new THREE.Mesh(g, m);
      object.position.set(x, y, z);
      parent.add(object);
      return object;
    };
    for (const festival of activeFestivals) {
      const decoration = new THREE.Group();
      decoration.name = `festival-decoration-${festival}`;
      // Suspended illustration to one side of the ENU home marker, never a building on its lot.
      decoration.position.set(0, 0, -28);
      decoration.userData["illustrationOnly"] = true;
      decorations.set(festival, decoration);
      group.add(decoration);
      decoration.visible = false;
      if (festival === "normal") continue;
      if (festival === "tet" || festival === "midautumn") {
        const line = new THREE.Line(
          geometry(
            new THREE.BufferGeometry().setFromPoints([
              new THREE.Vector3(-18, 8, 0),
              new THREE.Vector3(18, 8, 0),
            ]),
          ),
          material(new THREE.LineBasicMaterial({ color: "#796046" })),
        );
        decoration.add(line);
        for (let x = -16; x <= 16; x += 4) {
          if (festival === "tet") {
            mesh(lanternGeo, red, decoration, x, 7).scale.set(0.8, 1.2, 0.8);
            for (let petal = 0; petal < 5; petal++)
              mesh(
                flowerGeo,
                gold,
                decoration,
                x + Math.cos((petal * Math.PI * 2) / 5) * 0.35,
                5.6 + Math.sin((petal * Math.PI * 2) / 5) * 0.35,
                0.1,
              );
          } else {
            mesh(starGeo, gold, decoration, x, 7);
            mesh(lanternGeo, red, decoration, x, 5.8).scale.setScalar(0.45);
          }
        }
      } else if (festival === "christmas") {
        const cone = geometry(new THREE.ConeGeometry(2, 4, 8));
        // Small suspended festive silhouette, not a mapped tree or surveyed prop.
        mesh(cone, green, decoration, -12, 6);
        mesh(starGeo, gold, decoration, -12, 8.6).scale.setScalar(0.65);
        for (let x = -5; x <= 14; x += 3)
          mesh(lanternGeo, x % 2 === 0 ? red : gold, decoration, x, 7).scale.setScalar(0.45);
      } else {
        for (const x of [-12, 0, 12]) {
          mesh(flags, red, decoration, x, 7);
          mesh(starGeo, gold, decoration, x, 7, 0.025).scale.setScalar(0.8);
        }
        decoration.userData["occasion"] = festival;
      }
    }
  }
  const streakCount = options.tier === "low" ? 750 : options.tier === "high" ? 2400 : 1600;
  const rainBoxSpan = 150;
  const rainBoxHeight = 52;
  let weatherSeed = 0x5a7e19c3;
  const nextWeatherRand = () => {
    weatherSeed = (Math.imul(1664525, weatherSeed) + 1013904223) >>> 0;
    return weatherSeed / 4294967296;
  };
  const sampleRoadCorridorXZ = (spread: number): readonly [number, number] => {
    const lanePick = nextWeatherRand();
    if (lanePick < 0.45) {
      const z = (nextWeatherRand() - 0.5) * 72 + 2;
      const laneCenter = nextWeatherRand() < 0.55 ? -8.2 - z * 0.16 : -20.5 - z * 0.16;
      return [laneCenter + (nextWeatherRand() - 0.5) * spread, z];
    }
    if (lanePick < 0.8) {
      const x = -52 + nextWeatherRand() * 92;
      const z = 18.8 + (nextWeatherRand() - 0.5) * (spread * 1.15);
      return [x, z];
    }
    const z = -16 + nextWeatherRand() * 28;
    const x = -9.8 + (nextWeatherRand() - 0.5) * (spread * 0.95);
    return [x, z];
  };
  const rainPositions = new Float32Array(streakCount * 6);
  const rainStreaks = new Float32Array(streakCount * 8);
  for (let i = 0; i < streakCount; i++) {
    const x = (nextWeatherRand() - 0.5) * rainBoxSpan;
    const y = nextWeatherRand() * rainBoxHeight;
    const z = (nextWeatherRand() - 0.5) * rainBoxSpan;
    const speed = 26 + nextWeatherRand() * 14;
    const streakLen = 2.2 + nextWeatherRand() * 2.2;
    const alphaWeight = 0.65 + nextWeatherRand() * 0.35;
    for (let v = 0; v < 2; v++) {
      const pOff = (i * 2 + v) * 3;
      rainPositions[pOff] = x;
      rainPositions[pOff + 1] = y;
      rainPositions[pOff + 2] = z;
      const aOff = (i * 2 + v) * 4;
      rainStreaks[aOff] = v;
      rainStreaks[aOff + 1] = speed;
      rainStreaks[aOff + 2] = streakLen;
      rainStreaks[aOff + 3] = alphaWeight;
    }
  }
  const rainGeometry = geometry(new THREE.BufferGeometry());
  rainGeometry.setAttribute("position", new THREE.BufferAttribute(rainPositions, 3));
  rainGeometry.setAttribute("aStreak", new THREE.BufferAttribute(rainStreaks, 4));
  const rainDayTint = new THREE.Color("#e6f2fa");
  const rainNightTint = new THREE.Color("#c4ddf5");
  const coverBounds = Array.from({ length: 4 }, () => new THREE.Vector4());
  const coverAxis = Array.from({ length: 4 }, () => new THREE.Vector3());
  const rainMaterial = material(
    new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        time: { value: 0 },
        opacity: { value: 0.78 },
        windX: { value: 5.5 },
        windZ: { value: 2.2 },
        boxHeight: { value: rainBoxHeight },
        boxSpan: { value: rainBoxSpan },
        intensity: { value: 0.65 },
        tint: { value: rainDayTint.clone() },
        coverBounds: { value: coverBounds },
        coverAxis: { value: coverAxis },
        coverCount: { value: 0 },
      },
      vertexShader: rainVertexShader,
      fragmentShader: `uniform float opacity;uniform vec3 tint;varying float vAlpha;void main(){if(vAlpha*opacity<0.01)discard;gl_FragColor=vec4(tint,vAlpha*opacity);}`,
    }),
  );
  const rain = new THREE.LineSegments(rainGeometry, rainMaterial);
  rain.name = "rain-particles";
  rain.frustumCulled = false;
  group.add(rain);
  const tracks = createTireTracks(options.tier === "low" ? 96 : 256);
  geometry(tracks.mesh.geometry);
  material(tracks.mesh.material);
  group.add(tracks.mesh);

  const puddleCount = 14;
  const puddleMaterial = material(
    new THREE.MeshStandardMaterial({
      color: "#5c788a",
      roughness: 0.1,
      metalness: 0.28,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }),
  );
  const puddles = new THREE.InstancedMesh(
    geometry(new THREE.CircleGeometry(1.45, 14).rotateX(-Math.PI / 2)),
    puddleMaterial,
    puddleCount,
  );
  puddles.name = "simulation-puddles";

  const rippleCount = options.tier === "low" ? 24 : 44;
  const rippleGeo = geometry(new THREE.PlaneGeometry(1.7, 1.7).rotateX(-Math.PI / 2));
  const ripplePhases = new Float32Array(rippleCount);
  for (let i = 0; i < rippleCount; i++) ripplePhases[i] = nextWeatherRand();
  rippleGeo.setAttribute("aPhase", new THREE.InstancedBufferAttribute(ripplePhases, 1));
  const rippleDayTint = new THREE.Color("#e8f3fa");
  const rippleNightTint = new THREE.Color("#cfe2f5");
  const rippleMaterial = material(
    new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        time: { value: 0 },
        opacity: { value: 0.58 },
        tint: { value: rippleDayTint.clone() },
      },
      vertexShader: `attribute float aPhase;varying vec2 vUv;varying float vPhase;void main(){vUv=uv;vPhase=aPhase;vec4 worldPos=vec4(position,1.0);\n#ifdef USE_INSTANCING\nworldPos=instanceMatrix*worldPos;\n#endif\ngl_Position=projectionMatrix*modelViewMatrix*worldPos;}`,
      fragmentShader: `uniform float time;uniform float opacity;uniform vec3 tint;varying vec2 vUv;varying float vPhase;void main(){vec2 p=vUv*2.0-1.0;float d=length(p);if(d>1.0)discard;float c=fract(time*1.15+vPhase);float r1=smoothstep(0.11,0.0,abs(d-c*0.92));float c2=max(0.0,c-0.22);float r2=smoothstep(0.09,0.0,abs(d-c2*0.78))*step(0.22,c)*0.65;float fade=pow(1.0-c,1.35);float a=(r1+r2)*fade*opacity;if(a<0.01)discard;gl_FragColor=vec4(tint,a);}`,
    }),
  );
  const rings = new THREE.InstancedMesh(rippleGeo, rippleMaterial, rippleCount);
  rings.name = "simulation-water-edges";
  const dummy = new THREE.Object3D();
  for (let i = 0; i < puddleCount; i++) {
    const [px, pz] = sampleRoadCorridorXZ(4.8);
    dummy.position.set(px, 0.054, pz);
    dummy.rotation.set(0, nextWeatherRand() * Math.PI, 0);
    dummy.scale.set(0.75 + nextWeatherRand() * 0.7, 1, 0.65 + nextWeatherRand() * 0.6);
    dummy.updateMatrix();
    puddles.setMatrixAt(i, dummy.matrix);
  }
  puddles.instanceMatrix.needsUpdate = true;
  puddles.computeBoundingBox();
  puddles.computeBoundingSphere();
  for (let i = 0; i < rippleCount; i++) {
    const [rx, rz] = sampleRoadCorridorXZ(5.6);
    dummy.position.set(rx, 0.06, rz);
    dummy.rotation.set(0, 0, 0);
    const s = 0.9 + nextWeatherRand() * 0.6;
    dummy.scale.set(s, 1, s);
    dummy.updateMatrix();
    rings.setMatrixAt(i, dummy.matrix);
  }
  rings.instanceMatrix.needsUpdate = true;
  rings.computeBoundingBox();
  rings.computeBoundingSphere();
  group.add(puddles, rings);
  const floodMaterial = floodEnabled
    ? material(
        new THREE.MeshStandardMaterial({
          color: "#4f90a1",
          transparent: true,
          opacity: 0.16,
          roughness: 0.2,
          metalness: 0.05,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      )
    : null;
  const flood = floodEnabled
    ? new THREE.Mesh(
        geometry(new THREE.PlaneGeometry(64, 54).rotateX(-Math.PI / 2)),
        floodMaterial!,
      )
    : null;
  if (flood) {
    flood.name = "simulation-flood-water";
    group.add(flood);
  }
  const moonMaterial = material(
    new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: { phase: { value: 0 }, opacity: { value: 0 } },
      vertexShader: `varying vec2 vUv;void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
      fragmentShader: `varying vec2 vUv;uniform float phase;uniform float opacity;void main(){vec2 p=vUv*2.-1.;float r=dot(p,p);if(r>1.)discard;vec3 n=vec3(p,sqrt(1.-r));float a=phase*6.2831853;vec3 light=vec3(sin(a),0.,-cos(a));float lit=max(.06,dot(n,light));gl_FragColor=vec4(vec3(.86,.9,.94)*lit,opacity);}`,
    }),
  );
  const moonVisual = new THREE.Mesh(geometry(new THREE.PlaneGeometry(4, 4)), moonMaterial);
  moonVisual.name = "moon-phase-disc";
  group.add(moonVisual);

  const skyDomeRadius = 420;
  const skyDomeGeo = geometry(new THREE.SphereGeometry(skyDomeRadius, 12, 8));
  const skyPosAttr = skyDomeGeo.attributes["position"] as THREE.BufferAttribute;
  const skyVertexCount = skyPosAttr.count;
  const skyVertexNy = new Float32Array(skyVertexCount);
  const skyColors = new Float32Array(skyVertexCount * 3);
  for (let i = 0; i < skyVertexCount; i += 1) {
    skyVertexNy[i] = skyPosAttr.getY(i) / skyDomeRadius;
  }
  const skyColorAttr = new THREE.BufferAttribute(skyColors, 3);
  skyDomeGeo.setAttribute("color", skyColorAttr);
  const skyDomeMat = material(
    new THREE.MeshBasicMaterial({
      vertexColors: true,
      side: THREE.BackSide,
      fog: false,
      depthTest: true,
      depthWrite: false,
      depthFunc: THREE.LessEqualDepth,
    }),
  );
  // Clamp clip-space depth just inside the far plane so sky renders after opaque world/ground and Early-Z rejects covered sky pixels.
  skyDomeMat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace(
      "#include <project_vertex>",
      "transformed += cameraPosition - modelMatrix[3].xyz;\n#include <project_vertex>\ngl_Position.z = gl_Position.w * 0.999999;",
    );
  };
  skyDomeMat.customProgramCacheKey = () => "sky-dome-far-plane";
  const skyDome = new THREE.Mesh(skyDomeGeo, skyDomeMat);
  skyDome.name = "atmosphere-sky-dome";
  skyDome.frustumCulled = false;
  skyDome.renderOrder = 8;
  group.add(skyDome);

  group.traverse((object) => {
    object.userData["nonPickable"] = true;
  });
  scene.add(group);
  const sunPosition = new THREE.Vector3(),
    moonPosition = new THREE.Vector3();
  const drySky = new THREE.Color("#b9d4de"),
    wetSky = new THREE.Color("#a1b8bf"),
    nightSky = new THREE.Color("#1c2d46"),
    nightHemi = new THREE.Color("#4c668c"),
    nightGround = new THREE.Color("#5e594f"),
    dayGround = new THREE.Color("#7c8580"),
    sunsetSky = new THREE.Color("#c99379"),
    sunsetHemi = new THREE.Color("#df9973"),
    dayZenith = new THREE.Color("#5b94c8"),
    dayHorizon = new THREE.Color("#dde8ef"),
    dayNadir = new THREE.Color("#a4aeaa"),
    wetZenith = new THREE.Color("#7594a8"),
    wetHorizon = new THREE.Color("#becdd4"),
    wetNadir = new THREE.Color("#959f9b"),
    nightZenith = new THREE.Color("#0d182d"),
    nightHorizon = new THREE.Color("#2a4166"),
    nightNadir = new THREE.Color("#141c28"),
    sunsetZenith = new THREE.Color("#364673"),
    sunsetHorizon = new THREE.Color("#f19b5a"),
    rainSkyZenith = new THREE.Color("#435769"),
    rainSkyHorizon = new THREE.Color("#8598a6"),
    blendedZenith = new THREE.Color(),
    blendedHorizon = new THREE.Color(),
    blendedNadir = new THREE.Color(),
    vertexSampleColor = new THREE.Color();
  const fog = new THREE.FogExp2("#b9c7cd", 0.001);
  let disposed = false,
    activeRain = false,
    lastWet: boolean | undefined,
    hasAppliedInitial = false,
    sunDistance = 100;
  let lastState: AtmosphereState | undefined;
  const TRANSITION_DURATION = 0.35;
  let transitionElapsed = TRANSITION_DURATION;
  const fromLighting = {
    sky: new THREE.Color(),
    hemiColor: new THREE.Color(),
    hemiGround: new THREE.Color(),
    hemiIntensity: 1,
    sunPos: new THREE.Vector3(),
    sunColor: new THREE.Color(),
    sunIntensity: 1,
    moonPos: new THREE.Vector3(),
    moonIntensity: 0,
    fogColor: new THREE.Color(),
    fogDensity: 0.001,
    skyZenith: new THREE.Color(),
    skyHorizon: new THREE.Color(),
    skyNadir: new THREE.Color(),
  };
  const toLighting = {
    sky: new THREE.Color(),
    hemiColor: new THREE.Color(),
    hemiGround: new THREE.Color(),
    hemiIntensity: 1,
    sunPos: new THREE.Vector3(),
    sunColor: new THREE.Color(),
    sunIntensity: 1,
    moonPos: new THREE.Vector3(),
    moonIntensity: 0,
    fogColor: new THREE.Color(),
    fogDensity: 0.001,
    useFog: true,
    skyZenith: new THREE.Color(),
    skyHorizon: new THREE.Color(),
    skyNadir: new THREE.Color(),
  };

  function updateSkyDomeColors(zenith: THREE.Color, horizon: THREE.Color, nadir: THREE.Color) {
    for (let i = 0; i < skyVertexCount; i += 1) {
      const ny = skyVertexNy[i]!;
      if (ny >= 0) {
        vertexSampleColor.copy(horizon).lerp(zenith, Math.pow(ny, 0.65));
      } else {
        vertexSampleColor.copy(horizon).lerp(nadir, Math.min(1, -ny * 1.4));
      }
      skyColors[i * 3] = vertexSampleColor.r;
      skyColors[i * 3 + 1] = vertexSampleColor.g;
      skyColors[i * 3 + 2] = vertexSampleColor.b;
    }
    skyColorAttr.needsUpdate = true;
  }

  function applyBlendedLighting(alpha: number) {
    const t = alpha >= 1 ? 1 : 1 - Math.pow(1 - Math.max(0, alpha), 3);
    sky.copy(fromLighting.sky).lerp(toLighting.sky, t);
    hemisphere.color.copy(fromLighting.hemiColor).lerp(toLighting.hemiColor, t);
    hemisphere.groundColor.copy(fromLighting.hemiGround).lerp(toLighting.hemiGround, t);
    hemisphere.intensity = THREE.MathUtils.lerp(
      fromLighting.hemiIntensity,
      toLighting.hemiIntensity,
      t,
    );
    sun.position.copy(fromLighting.sunPos).lerp(toLighting.sunPos, t);
    sun.color.copy(fromLighting.sunColor).lerp(toLighting.sunColor, t);
    sun.intensity = THREE.MathUtils.lerp(fromLighting.sunIntensity, toLighting.sunIntensity, t);
    if (moon) {
      moon.position.copy(fromLighting.moonPos).lerp(toLighting.moonPos, t);
      moon.intensity = THREE.MathUtils.lerp(
        fromLighting.moonIntensity,
        toLighting.moonIntensity,
        t,
      );
      moon.visible = moon.intensity > 0.001;
    }
    skyDome.visible = toLighting.useFog;
    if (skyDome.visible) {
      blendedZenith.copy(fromLighting.skyZenith).lerp(toLighting.skyZenith, t);
      blendedHorizon.copy(fromLighting.skyHorizon).lerp(toLighting.skyHorizon, t);
      blendedNadir.copy(fromLighting.skyNadir).lerp(toLighting.skyNadir, t);
      updateSkyDomeColors(blendedZenith, blendedHorizon, blendedNadir);
    }
    if (toLighting.useFog) {
      fog.color.copy(fromLighting.fogColor).lerp(toLighting.fogColor, t);
      fog.density = THREE.MathUtils.lerp(fromLighting.fogDensity, toLighting.fogDensity, t);
      scene.fog = fog;
    } else {
      scene.fog = null;
    }
  }

  const update = (
    state: AtmosphereState,
    renderable: boolean,
    anchor?: THREE.Vector3,
    transitionMs = 0,
  ) => {
    if (disposed) return;
    if (!warming) {
      lastState = { ...state };
      if (state.astronomy) lastState.astronomy = { ...state.astronomy };
    }
    const visible = state.atmosphereEnabled !== false && renderable;
    const wet = visible && (state.weather === "rain" || state.weather === "storm");
    const level = clamp(state.floodLevel ?? 0);
    const season = state.season === "wet" ? "wet" : "dry";
    const solar =
      Number.isFinite(state.astronomy?.sunAzimuthDeg) &&
      Number.isFinite(state.astronomy?.sunElevationDeg)
        ? {
            azimuthDeg: state.astronomy!.sunAzimuthDeg!,
            elevationDeg: state.astronomy!.sunElevationDeg!,
          }
        : solarPosition(state);
    const moonSolar =
      Number.isFinite(state.astronomy?.moonAzimuthDeg) &&
      Number.isFinite(state.astronomy?.moonElevationDeg)
        ? {
            azimuthDeg: state.astronomy!.moonAzimuthDeg!,
            elevationDeg: state.astronomy!.moonElevationDeg!,
          }
        : { azimuthDeg: (solar.azimuthDeg + 180) % 360, elevationDeg: -solar.elevationDeg };
    const daylight = clamp((solar.elevationDeg + 8) / 55);
    const cloud =
      state.weather === "sunny"
        ? 1
        : state.weather === "cloudy"
          ? 0.8
          : state.weather === "rain"
            ? 0.52
            : 0.38;
    const canSmooth =
      hasAppliedInitial && !warming && transitionMs > 0 && visible && toLighting.useFog;
    if (canSmooth) {
      fromLighting.sky.copy(sky);
      fromLighting.hemiColor.copy(hemisphere.color);
      fromLighting.hemiGround.copy(hemisphere.groundColor);
      fromLighting.hemiIntensity = hemisphere.intensity;
      fromLighting.sunPos.copy(sun.position);
      fromLighting.sunColor.copy(sun.color);
      fromLighting.sunIntensity = sun.intensity;
      if (moon) {
        fromLighting.moonPos.copy(moon.position);
        fromLighting.moonIntensity = moon.intensity;
      }
      fromLighting.fogColor.copy(fog.color);
      fromLighting.fogDensity = fog.density;
      fromLighting.skyZenith.copy(toLighting.skyZenith);
      fromLighting.skyHorizon.copy(toLighting.skyHorizon);
      fromLighting.skyNadir.copy(toLighting.skyNadir);
    }

    if (visible) {
      const sunsetWeight =
        solar.elevationDeg > -8 && solar.elevationDeg < 18
          ? clamp(1 - Math.abs(solar.elevationDeg - 2) / 16)
          : 0;
      toLighting.sky.copy(nightSky).lerp(season === "wet" ? wetSky : drySky, daylight);
      if (sunsetWeight > 0) toLighting.sky.lerp(sunsetSky, sunsetWeight * 0.45);
      toLighting.sky.multiplyScalar(0.8 + 0.2 * cloud);

      toLighting.skyZenith
        .copy(nightZenith)
        .lerp(season === "wet" ? wetZenith : dayZenith, daylight);
      toLighting.skyHorizon
        .copy(nightHorizon)
        .lerp(season === "wet" ? wetHorizon : dayHorizon, daylight);
      toLighting.skyNadir.copy(nightNadir).lerp(season === "wet" ? wetNadir : dayNadir, daylight);
      if (sunsetWeight > 0) {
        toLighting.skyZenith.lerp(sunsetZenith, sunsetWeight * 0.8);
        toLighting.skyHorizon.lerp(sunsetHorizon, sunsetWeight * 0.85);
      }
      const rainMood = state.weather === "storm" ? 0.58 : state.weather === "rain" ? 0.42 : 0;
      if (rainMood > 0 && daylight > 0) {
        toLighting.skyZenith.lerp(rainSkyZenith, daylight * rainMood);
        toLighting.skyHorizon.lerp(rainSkyHorizon, daylight * rainMood);
        toLighting.sky.lerp(rainSkyHorizon, daylight * rainMood * 0.45);
      }
      const cloudShade = 0.85 + 0.15 * cloud;
      toLighting.skyZenith.multiplyScalar(cloudShade);
      toLighting.skyHorizon.multiplyScalar(cloudShade);

      toLighting.hemiColor.copy(nightHemi).lerp(toLighting.sky, daylight);
      if (sunsetWeight > 0) toLighting.hemiColor.lerp(sunsetHemi, sunsetWeight * 0.45);
      toLighting.hemiGround.copy(nightGround).lerp(dayGround, daylight);
      toLighting.hemiIntensity = THREE.MathUtils.lerp(0.95, 0.65 + 1.25 * cloud, daylight);
      enu(solar.azimuthDeg, solar.elevationDeg, sunDistance, sunPosition);
      toLighting.sunPos.copy(sunPosition);
      if (anchor) {
        toLighting.sunPos.add(anchor);
        sun.target.position.copy(anchor);
        sun.target.updateMatrixWorld();
      }
      toLighting.sunIntensity = Math.max(0, daylight * cloud * 3.4);
      toLighting.sunColor.set(solar.elevationDeg < 15 ? "#ffc194" : "#fff0cd");
      if (moon) {
        enu(moonSolar.azimuthDeg, moonSolar.elevationDeg, 120, moonPosition);
        toLighting.moonPos.copy(moonPosition);
        if (anchor) {
          toLighting.moonPos.add(anchor);
          moon.target.position.copy(anchor);
          moon.target.updateMatrixWorld();
        }
        toLighting.moonIntensity = moonSolar.elevationDeg > 0 ? (1 - daylight) * 0.25 : 0;
      }
      toLighting.fogColor.copy(toLighting.sky);
      toLighting.fogDensity =
        state.weather === "storm"
          ? 0.0034
          : state.weather === "rain"
            ? 0.0024
            : season === "wet"
              ? 0.0016
              : 0.0007;
      toLighting.useFog = true;
    } else {
      toLighting.sky.set("#b8c2c8");
      toLighting.hemiColor.set("#b8c2c8");
      toLighting.hemiGround.set("#8b9295");
      toLighting.hemiIntensity = 0.8;
      toLighting.sunIntensity = 1;
      toLighting.sunColor.set("#ffffff");
      toLighting.sunPos.set(0, sunDistance, 0);
      toLighting.moonPos.set(0, -100, 0);
      toLighting.moonIntensity = 0;
      toLighting.useFog = false;
    }

    if (!warming) hasAppliedInitial = true;
    if (canSmooth) {
      transitionElapsed = 0;
      applyBlendedLighting(0);
    } else {
      transitionElapsed = TRANSITION_DURATION;
      applyBlendedLighting(1);
    }
    if (anchor) group.position.copy(anchor);
    const storm = state.weather === "storm";
    activeRain = wet;
    rain.visible = wet;
    tracks.mesh.visible = wet;
    rainGeometry.setDrawRange(0, (storm ? streakCount : Math.floor(streakCount * 0.75)) * 2);
    rainMaterial.uniforms["opacity"]!.value = storm ? 0.92 : 0.78;
    rainMaterial.uniforms["intensity"]!.value = storm ? 1.0 : 0.65;
    rainMaterial.uniforms["windX"]!.value = storm ? 8.5 : 5.5;
    rainMaterial.uniforms["windZ"]!.value = storm ? 3.4 : 2.2;
    (rainMaterial.uniforms["tint"]!.value as THREE.Color)
      .copy(rainNightTint)
      .lerp(rainDayTint, daylight);
    rippleMaterial.uniforms["opacity"]!.value = storm ? 0.72 : 0.58;
    (rippleMaterial.uniforms["tint"]!.value as THREE.Color)
      .copy(rippleNightTint)
      .lerp(rippleDayTint, daylight);
    puddles.visible = visible && (wet || (floodEnabled && level > 0));
    rings.visible = puddles.visible;
    if (flood && floodMaterial) {
      flood.visible = visible && level > 0;
      flood.position.y = 0.06 + level * 1.3;
      floodMaterial.opacity = 0.12 + level * 0.2;
    }
    const roadWet = visible && (wet || (floodEnabled && level > 0));
    if (!warming && roadWet !== lastWet) {
      onRoadWet(roadWet);
      lastWet = roadWet;
    }
    decorations.forEach((decoration, key) => {
      decoration.visible = visible && key === state.festival && key !== "normal";
    });
    enu(moonSolar.azimuthDeg, moonSolar.elevationDeg, 180, moonVisual.position);
    moonVisual.lookAt(0, 0, 0);
    moonVisual.visible = visible && moonSolar.elevationDeg > 0 && daylight < 0.45;
    moonMaterial.uniforms["phase"]!.value = clamp(state.moonPhase ?? 0.5);
    moonMaterial.uniforms["opacity"]!.value = 0.85;
    if (host) {
      host.dataset["atmosphereEnabled"] = String(state.atmosphereEnabled !== false);
      host.dataset["season"] = season;
      host.dataset["floodLevel"] = String(level);
      host.dataset["night"] = String(daylight < 0.1);
    }
  };
  const tick = (delta: number) => {
    if (disposed) return;
    const clamped = Math.max(0, Math.min(0.1, delta));
    if (activeRain) {
      rainMaterial.uniforms["time"]!.value += clamped;
      rippleMaterial.uniforms["time"]!.value += clamped;
    }
    if (transitionElapsed < TRANSITION_DURATION) {
      transitionElapsed = Math.min(TRANSITION_DURATION, transitionElapsed + Math.max(0, delta));
      applyBlendedLighting(transitionElapsed / TRANSITION_DURATION);
    }
  };
  let warming = false;
  /**
   * Compile each selectable variant, without warming their cartesian product.
   * `range` selects part of the fixed variant order so startup can spread the
   * work over short tasks. Returns the total number of variants.
   */
  const warm = (
    renderer: Pick<THREE.WebGLRenderer, "compile">,
    camera: THREE.Camera,
    range: { start: number; end: number } = { start: 0, end: Number.POSITIVE_INFINITY },
  ) => {
    const visibility = new Map<THREE.Object3D, boolean>();
    group.traverse((object) => visibility.set(object, object.visible));
    const previous = {
      fog: scene.fog,
      ownedFog: { color: fog.color.clone(), density: fog.density },
      lastState: lastState
        ? {
            ...lastState,
            ...(lastState.astronomy === undefined
              ? {}
              : { astronomy: lastState.astronomy ? { ...lastState.astronomy } : null }),
          }
        : undefined,
      sky: sky.clone(),
      hemisphere: {
        color: hemisphere.color.clone(),
        ground: hemisphere.groundColor.clone(),
        intensity: hemisphere.intensity,
      },
      sun: {
        position: sun.position.clone(),
        color: sun.color.clone(),
        intensity: sun.intensity,
        target: sun.target.position.clone(),
      },
      moon: moon
        ? {
            position: moon.position.clone(),
            visible: moon.visible,
            color: moon.color.clone(),
            intensity: moon.intensity,
            target: moon.target.position.clone(),
          }
        : undefined,
      groupPosition: group.position.clone(),
      activeRain,
      lastWet,
      rainRange: { start: rainGeometry.drawRange.start, count: rainGeometry.drawRange.count },
      rainOpacity: rainMaterial.uniforms["opacity"]!.value,
      rainIntensity: rainMaterial.uniforms["intensity"]!.value,
      rainWindX: rainMaterial.uniforms["windX"]!.value,
      rainWindZ: rainMaterial.uniforms["windZ"]!.value,
      rainTint: (rainMaterial.uniforms["tint"]!.value as THREE.Color).clone(),
      rippleOpacity: rippleMaterial.uniforms["opacity"]!.value,
      rippleTint: (rippleMaterial.uniforms["tint"]!.value as THREE.Color).clone(),
      flood:
        flood && floodMaterial
          ? { visible: flood.visible, y: flood.position.y, opacity: floodMaterial.opacity }
          : null,
      puddlesVisible: puddles.visible,
      ringsVisible: rings.visible,
      moonVisual: {
        position: moonVisual.position.clone(),
        quaternion: moonVisual.quaternion.clone(),
        visible: moonVisual.visible,
      },
      moonUniforms: {
        phase: moonMaterial.uniforms["phase"]!.value,
        opacity: moonMaterial.uniforms["opacity"]!.value,
      },
      skyDome: {
        visible: skyDome.visible,
        colors: Float32Array.from(skyColors),
      },
      hostDataset: host
        ? ["atmosphereEnabled", "season", "floodLevel", "night"].map(
            (key) => [key, host.dataset[key]] as const,
          )
        : [],
      camera: {
        matrixWorld: camera.matrixWorld.clone(),
        matrixWorldInverse: camera.matrixWorldInverse.clone(),
        projectionMatrix: camera.projectionMatrix.clone(),
      },
    };
    let variantCount = 0;
    const compile = (variant: AtmosphereState) => {
      const index = variantCount++;
      if (index < range.start || index >= range.end) return;
      update(variant, true);
      renderer.compile(scene, camera);
    };
    warming = true;
    group.visible = true;
    try {
      // Weather and festival choices are independently selectable; do not compile every combination.
      const base = {
        ...(lastState ?? { weather: "sunny" as const, festival: "normal" as const }),
        timeOfDayMinutes: 720,
        astronomy: {
          sunAzimuthDeg: 180,
          sunElevationDeg: 55,
          moonAzimuthDeg: 0,
          moonElevationDeg: -55,
        },
      };
      const night = {
        ...base,
        timeOfDayMinutes: 0,
        moonPhase: 0.5,
        astronomy: {
          sunAzimuthDeg: 180,
          sunElevationDeg: -30,
          moonAzimuthDeg: 0,
          moonElevationDeg: 40,
        },
      };
      for (const weather of ["sunny", "cloudy", "rain", "storm"] as const)
        compile({ ...base, weather, festival: "normal", atmosphereEnabled: true, floodLevel: 0 });
      if (warmFestivals) {
        for (const festival of activeFestivals)
          compile({ ...base, weather: "sunny", festival, atmosphereEnabled: true, floodLevel: 0 });
      }
      compile({
        ...night,
        weather: "rain",
        festival: "normal",
        atmosphereEnabled: true,
        floodLevel: floodEnabled ? 1 : 0,
      });
      if (floodEnabled) {
        compile({
          ...base,
          weather: "sunny",
          festival: "normal",
          atmosphereEnabled: true,
          floodLevel: 1,
        });
      }
      compile({
        ...base,
        weather: "sunny",
        festival: "normal",
        atmosphereEnabled: false,
        floodLevel: 0,
      });
      // Only a second light topology is needed at night; reuse each real decorative material.
      if (warmFestivals) {
        for (const festival of activeFestivals) {
          if (festival === "normal") continue;
          compile({
            ...night,
            weather: "sunny",
            festival,
            atmosphereEnabled: true,
            floodLevel: 0,
          });
        }
      }
    } finally {
      scene.fog = previous.fog;
      fog.color.copy(previous.ownedFog.color);
      fog.density = previous.ownedFog.density;
      lastState = previous.lastState;
      sky.copy(previous.sky);
      hemisphere.color.copy(previous.hemisphere.color);
      hemisphere.groundColor.copy(previous.hemisphere.ground);
      hemisphere.intensity = previous.hemisphere.intensity;
      sun.position.copy(previous.sun.position);
      sun.color.copy(previous.sun.color);
      sun.intensity = previous.sun.intensity;
      sun.target.position.copy(previous.sun.target);
      sun.target.updateMatrixWorld();
      if (moon && previous.moon) {
        moon.position.copy(previous.moon.position);
        moon.visible = previous.moon.visible;
        moon.color.copy(previous.moon.color);
        moon.intensity = previous.moon.intensity;
        moon.target.position.copy(previous.moon.target);
        moon.target.updateMatrixWorld();
      }
      group.position.copy(previous.groupPosition);
      activeRain = previous.activeRain;
      lastWet = previous.lastWet;
      rainGeometry.setDrawRange(previous.rainRange.start, previous.rainRange.count);
      rainMaterial.uniforms["opacity"]!.value = previous.rainOpacity;
      rainMaterial.uniforms["intensity"]!.value = previous.rainIntensity;
      rainMaterial.uniforms["windX"]!.value = previous.rainWindX;
      rainMaterial.uniforms["windZ"]!.value = previous.rainWindZ;
      (rainMaterial.uniforms["tint"]!.value as THREE.Color).copy(previous.rainTint);
      rippleMaterial.uniforms["opacity"]!.value = previous.rippleOpacity;
      (rippleMaterial.uniforms["tint"]!.value as THREE.Color).copy(previous.rippleTint);
      if (flood && floodMaterial && previous.flood) {
        flood.visible = previous.flood.visible;
        flood.position.y = previous.flood.y;
        floodMaterial.opacity = previous.flood.opacity;
      }
      puddles.visible = previous.puddlesVisible;
      rings.visible = previous.ringsVisible;
      moonVisual.position.copy(previous.moonVisual.position);
      moonVisual.quaternion.copy(previous.moonVisual.quaternion);
      moonVisual.visible = previous.moonVisual.visible;
      moonMaterial.uniforms["phase"]!.value = previous.moonUniforms.phase;
      moonMaterial.uniforms["opacity"]!.value = previous.moonUniforms.opacity;
      skyColors.set(previous.skyDome.colors);
      skyColorAttr.needsUpdate = true;
      skyDome.visible = previous.skyDome.visible;
      if (host)
        previous.hostDataset.forEach(([key, value]) => {
          if (value === undefined) delete host.dataset[key];
          else host.dataset[key] = value;
        });
      visibility.forEach((visible, object) => (object.visible = visible));
      camera.matrixWorld.copy(previous.camera.matrixWorld);
      camera.matrixWorldInverse.copy(previous.camera.matrixWorldInverse);
      camera.projectionMatrix.copy(previous.camera.projectionMatrix);
      warming = false;
    }
    return variantCount;
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    activeRain = false;
    scene.remove(group);
    if (scene.fog === fog) scene.fog = null;
    geometries.forEach((g) => g.dispose());
    materials.forEach((m) => m.dispose());
    puddles.dispose();
    rings.dispose();
    tracks.mesh.dispose();
    group.clear();
  };
  const invalidateWorld = () => {
    lastWet = undefined;
  };
  const setSunDistance = (distance: number) => {
    sunDistance = Number.isFinite(distance) && distance >= 100 ? distance : 100;
  };
  function primeRain(draw: () => void) {
    // Some mobile drivers defer shader linking and buffer uploads until a real draw.
    const hidden = [rain, puddles, rings, tracks.mesh].filter((effect) => !effect.visible);
    const trackCount = tracks.mesh.count;
    for (const effect of hidden) {
      effect.visible = true;
      effect.material.colorWrite = false;
    }
    if (hidden.includes(tracks.mesh)) tracks.mesh.count = 1;
    try {
      draw();
    } finally {
      tracks.mesh.count = trackCount;
      for (const effect of hidden) {
        effect.visible = false;
        effect.material.colorWrite = true;
      }
    }
  }
  return {
    group,
    update,
    tick,
    warm,
    primeRain,
    invalidateWorld,
    setSunDistance,
    syncTireTracks: tracks.sync,
    setCanopies(covers: readonly StreetCanopy[]) {
      const count = Math.min(covers.length, coverBounds.length);
      for (let i = 0; i < count; i++) {
        coverBounds[i]!.copy(covers[i]!.bounds);
        coverAxis[i]!.copy(covers[i]!.axis);
      }
      rainMaterial.uniforms["coverCount"]!.value = count;
    },
    markOptionChanged: () => undefined,
    dispose,
    get rainVisible() {
      return activeRain;
    },
    get transitionActive() {
      return !disposed && transitionElapsed < TRANSITION_DURATION;
    },
  };
}
