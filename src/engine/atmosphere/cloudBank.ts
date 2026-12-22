import * as THREE from "three";

function noiseLookup() {
  const size = 128;
  const values = new Uint8Array(size * size);
  let state = 0x3709a2d5;
  for (let i = 0; i < values.length; i++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    values[i] = state >>> 24;
  }
  const texture = new THREE.DataTexture(values, size, size, THREE.RedFormat);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

const CLOUD_LIFT_HEIGHT = 90;

const fragmentShader = /* glsl */ `
  varying vec3 vPosition;
  uniform sampler2D cloudNoise;
  uniform vec3 sky;
  uniform float time;
  uniform float radius;

  float noise(vec2 p) {
    vec2 f = fract(p);
    vec2 uv = floor(p) + f * f * (3.0 - 2.0 * f);
    return texture2D(cloudNoise, (uv + 0.5) / 128.0).r;
  }

  float billows(vec2 p) {
    mat2 turn = mat2(1.63, 1.25, -1.25, 1.63);
    float n = 0.5 * noise(p);
    p = turn * p;
    n += 0.26 * noise(p);
    p = turn * p;
    n += 0.14 * noise(p);
    p = turn * p;
    n += 0.065 * noise(p);
    return n + 0.035 * noise(turn * p);
  }

  void main() {
    float above = step(0.0, vPosition.y);
    float lift = smoothstep(${CLOUD_LIFT_HEIGHT.toFixed(1)}, 380.0, cameraPosition.y);
    float r = length(vPosition.xz) / radius;
    vec2 drift = vec2(0.0045, 0.0016) * time;
    vec2 p = vPosition.xz * mix(0.0048, 0.0078, above) + above * 17.2 - drift;
    float cloud = billows(p);
    float thickness = smoothstep(0.33, 0.76, cloud);
    float crest = cloud - billows(p + vec2(0.077, 0.048));
    float light = clamp(0.4 + 0.48 * thickness + crest * 1.9, 0.0, 1.0);
    float day = smoothstep(0.02, 0.54, dot(sky, vec3(0.22,0.70,0.08)));
    vec3 shaded = mix(vec3(0.014,0.03,0.072),vec3(0.37,0.53,0.67),day);
    vec3 sunlit = mix(vec3(0.095,0.145,0.22),vec3(1.18,1.17,1.09),day);
    vec3 haze = mix(shaded, sunlit, light);
    float alpha;
    if (above > 0.0) {
      float clearCenter = smoothstep(0.42,1.13,r);
      float wisp = smoothstep(0.46,0.73,cloud);
      alpha = lift * wisp * (0.055 + clearCenter * 0.61) * (1.0-smoothstep(2.0,4.5,r));
    } else {
      haze *= 1.0 - 0.29 * (1.0 - smoothstep(0.78, 1.17, r));
      haze = mix(haze, sky, smoothstep(1.7,5.0,r));
      alpha = 0.96 * smoothstep(0.01,0.105,normalize(cameraPosition-vPosition).y) * (1.0-smoothstep(2.0,4.5,r));
    }
    gl_FragColor = vec4(haze,alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export function createCloudBank(sky: THREE.Color, radius: number) {
  const texture = noiseLookup();
  const time = { value: 0 };
  const material = new THREE.ShaderMaterial({
    uniforms: {
      time,
      sky: { value: sky },
      radius: { value: radius },
      cloudNoise: { value: texture },
    },
    transparent: true,
    depthWrite: false,
    vertexShader: `
      varying vec3 vPosition;
      void main() {
        vPosition = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0);
      }
    `,
    fragmentShader,
  });
  const extent = radius * 6;
  const vertices = [];
  for (const y of [-55, 72]) {
    vertices.push(-extent, y, extent, extent, y, extent, extent, y, -extent, -extent, y, -extent);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.onBeforeRender = (_renderer, _scene, camera) => {
    geometry.setDrawRange(0, camera.position.y > CLOUD_LIFT_HEIGHT ? 12 : 6);
  };
  mesh.name = "district-cloud-bank";
  mesh.renderOrder = 10;
  mesh.raycast = () => {};
  return {
    mesh,
    time,
    dispose() {
      geometry.dispose();
      material.dispose();
      texture.dispose();
    },
  };
}
