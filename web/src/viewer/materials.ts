// Hologram-family shader materials. All share time/clip/scan uniforms (see shared.ts) by reference.
import * as THREE from 'three';
import { env } from '../env';
import { revealPlane, sectionPlane, shared } from './shared';

const HASH = /* glsl */ `
float h11(float p){ p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
`;

const SURFACE_VERT = /* glsl */ `
uniform float uTime;
uniform float uGlitch;
varying vec3 vW;
varying vec3 vN;
varying vec3 vV;
${HASH}
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  float band = floor(w.y * 16.0);
  float r = h11(band * 7.13 + floor(uTime * 14.0));
  w.x += (r - 0.5) * 0.09 * uGlitch * step(0.8, r);
  vW = w.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  vV = cameraPosition - w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const HOLO_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uTime, uOpacity, uDim, uHighlight, uSelect, uClipY, uSectionY, uScanEdge, uMinY, uMaxY, uGain, uFill;
varying vec3 vW;
varying vec3 vN;
varying vec3 vV;
${HASH}
void main() {
  float clipY = min(uClipY, uSectionY);
  if (vW.y > clipY) discard;
  vec3 N = normalize(vN);
  vec3 V = normalize(vV);
  float ndv = abs(dot(N, V));
  float fres = pow(1.0 - ndv, 2.0);
  float h = clamp((vW.y - uMinY) / max(uMaxY - uMinY, 1e-3), 0.0, 1.0);
  // fine scanlines in world space, drifting upward
  float sl = smoothstep(0.72, 1.0, 0.5 + 0.5 * sin(vW.y * 240.0 - uTime * 5.0));
  // bright band sweeping up the model every ~5 s
  float sweep = exp(-pow((h - fract(uTime * 0.19)) * 13.0, 2.0));
  // faint interior contour grid
  vec3 gp = vW * 9.0;
  vec3 gq = abs(fract(gp - 0.5) - 0.5) / max(fwidth(gp), vec3(1e-4));
  float grid = 1.0 - clamp(min(min(gq.x, gq.y), gq.z), 0.0, 1.0);
  float flick = 0.92 + 0.08 * h11(floor(uTime * 30.0));
  float facing = gl_FrontFacing ? 1.0 : 0.4;
  float base = uFill * (${env.projector && env.playground ? '0.12 + 0.16 * max(0.0, dot(N, normalize(vec3(-0.5, 0.8, 0.4))))' : env.playground ? '0.10 + ndv * 0.035' : '0.035 + sl * 0.07 + grid * 0.07 + sweep * 0.26'}) + fres * 0.7;
  vec3 col = uColor * base * facing;
  // bright section cap line when cutting through the model
  float cut = step(uSectionY, uClipY) * smoothstep(clipY - 0.012, clipY, vW.y);
  col += vec3(1.0, 0.75, 0.35) * cut * 1.6;
  // scan-in edge
  float edge = smoothstep(uClipY - 0.06, uClipY, vW.y) * uScanEdge;
  col += vec3(0.75, 0.96, 1.0) * edge * 2.2;
  col += uColor * uHighlight * (0.18 + 0.12 * sin(uTime * 7.0) + fres * 0.5);
  col = mix(col, vec3(1.0, 0.68, 0.26) * (0.035 + fres * 0.75), uSelect * 0.75);
  float a = uOpacity * flick * mix(1.0, 0.09, uDim) * uGain;
  gl_FragColor = vec4(col * a, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const XRAY_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uTime, uOpacity, uDim, uHighlight, uSelect, uClipY, uSectionY, uScanEdge, uGain;
varying vec3 vW;
varying vec3 vN;
varying vec3 vV;
void main() {
  if (vW.y > min(uClipY, uSectionY)) discard;
  float ndv = abs(dot(normalize(vN), normalize(vV)));
  float rim = pow(1.0 - ndv, 2.2);
  vec3 tint = mix(uColor, vec3(0.86, 0.97, 1.0), 0.55);
  vec3 col = tint * (rim * 0.32 + 0.006);
  col += uColor * uHighlight * 0.4;
  col = mix(col, vec3(1.0, 0.72, 0.3) * (0.015 + rim * 0.45), uSelect * 0.75);
  float edge = smoothstep(uClipY - 0.06, uClipY, vW.y) * uScanEdge;
  col += vec3(0.75, 0.96, 1.0) * edge * 2.0;
  float a = uOpacity * mix(1.0, 0.1, uDim) * uGain;
  gl_FragColor = vec4(col * a, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const LINE_VERT = /* glsl */ `
uniform float uTime;
uniform float uGlitch;
varying vec3 vW;
${HASH}
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  float band = floor(w.y * 16.0);
  float r = h11(band * 7.13 + floor(uTime * 14.0));
  w.x += (r - 0.5) * 0.09 * uGlitch * step(0.8, r);
  vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const LINE_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uTime, uOpacity, uDim, uHighlight, uSelect, uClipY, uSectionY, uScanEdge, uGain;
varying vec3 vW;
${HASH}
void main() {
  if (vW.y > min(uClipY, uSectionY)) discard;
  float flick = 0.9 + 0.1 * h11(floor(uTime * 24.0) + 3.0);
  vec3 col = uColor * (1.0 + uHighlight * 0.6);
  col = mix(col, vec3(1.0, 0.75, 0.38), uSelect * 0.7);
  float edge = smoothstep(uClipY - 0.06, uClipY, vW.y) * uScanEdge;
  col += vec3(0.8, 0.97, 1.0) * edge * 2.0;
  float a = uOpacity * flick * mix(1.0, 0.07, uDim) * uGain;
  gl_FragColor = vec4(col * a, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function perPart(color: THREE.Color) {
  return {
    uColor: { value: color.clone() },
    uOpacity: { value: 1 },
    uDim: { value: 0 },
    uHighlight: { value: 0 },
    uSelect: { value: 0 },
    uFill: { value: 1 },
  };
}

function sharedUniforms() {
  return {
    uTime: shared.uTime,
    uGlitch: shared.uGlitch,
    uClipY: shared.uClipY,
    uSectionY: shared.uSectionY,
    uScanEdge: shared.uScanEdge,
    uMinY: shared.uMinY,
    uMaxY: shared.uMaxY,
    uGain: shared.uGain,
  };
}

export type PartUniforms = ReturnType<typeof perPart>;

export function hologramMaterial(color: THREE.Color): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...sharedUniforms(), ...perPart(color) },
    vertexShader: SURFACE_VERT,
    fragmentShader: HOLO_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
}

export function xrayMaterial(color: THREE.Color): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...sharedUniforms(), ...perPart(color) },
    vertexShader: SURFACE_VERT,
    fragmentShader: XRAY_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
    blending: THREE.AdditiveBlending,
  });
}

export function lineMaterial(color: THREE.Color, opacity = 0.5): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({
    uniforms: { ...sharedUniforms(), ...perPart(color) },
    vertexShader: LINE_VERT,
    fragmentShader: LINE_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  m.uniforms.uOpacity.value = opacity;
  return m;
}

/** Depth-only prepass for the hologram: only the front-most shell gets lit, no additive pile-up. */
export function depthMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uTime: shared.uTime, uGlitch: shared.uGlitch, uClipY: shared.uClipY, uSectionY: shared.uSectionY },
    vertexShader: SURFACE_VERT,
    fragmentShader: /* glsl */ `
      uniform float uClipY, uSectionY;
      varying vec3 vW;
      void main() {
        if (vW.y > min(uClipY, uSectionY)) discard;
        gl_FragColor = vec4(0.0);
      }`,
    colorWrite: false,
    depthWrite: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 2,
  });
}

export function solidMaterial(color: THREE.Color): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    metalness: 0.2,
    roughness: 0.55,
    clippingPlanes: [revealPlane, sectionPlane],
    clipShadows: true,
    side: THREE.DoubleSide,
    envMapIntensity: 0.55,
  });
}
