// One material family for every workshop part: lit solid, X-ray and blueprint, with scan-in,
// dissolve and section cut. Positions arrive in mm (the piece's own frame), lighting is in world space.
import * as T from 'three';
import { shared } from '../viewer/shared';

export const styles = ['Solid', 'X-ray', 'Blueprint'] as const;
export type Style = typeof styles[number];
/** World plane: everything with dot(xyz, p) > w is cut away. */
export const cut = { value: new T.Vector4(0, 0, 1, 1e5) };

const VERT = /* glsl */`
uniform vec2 uSpan;
varying vec3 vN, vW, vP;
varying float vH;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  vP = position;
  vH = (position.y - uSpan.x) / max(uSpan.y - uSpan.x, 1e-4);
  #ifdef EDGES
    vN = vec3(0.0, 1.0, 0.0);
  #else
    vN = mat3(modelMatrix) * normal;
  #endif
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FRAG = /* glsl */`
uniform vec3 uColor, uGlow;
uniform vec4 uCut;
uniform float uTime, uReveal, uDissolve, uStyle, uCell;
varying vec3 vN, vW, vP;
varying float vH;
float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
void main() {
  if (dot(vW, uCut.xyz) > uCut.w) discard;
  float n = hash(floor(vP / uCell));
  if (vH > uReveal - 0.06 * n || n < uDissolve) discard;
  vec3 cyan = vec3(0.10, 0.68, 1.0);
  float scan = uReveal < 1.08 ? smoothstep(0.12, 0.0, uReveal - vH) : 0.0;
  float burn = uDissolve > 0.0 ? smoothstep(0.16, 0.0, n - uDissolve) : 0.0;
  vec3 c;
  float a = 1.0;
#ifdef EDGES
  float k = uStyle < 0.5 ? 0.26 : uStyle < 1.5 ? 0.07 : 0.30;
  c = (mix(uColor, cyan, 0.65) + uGlow * 1.5) * k;
  a = k * 0.6;
#else
  vec3 N = normalize(vN), V = normalize(cameraPosition - vW);
  bool inside = !gl_FrontFacing;
  if (dot(N, V) < 0.0) N = -N;
  float rim = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 2.6);
  if (uStyle < 0.5) {
    vec3 L = normalize(vec3(0.35, 0.9, 0.45));
    float diff = max(dot(N, L), 0.0), sky = 0.5 + 0.5 * N.y;
    float spec = pow(max(dot(N, normalize(L + V)), 0.0), 46.0);
    // The part colour stays recognisable but cools towards light, like glass over metal.
    float lum = dot(uColor, vec3(0.25, 0.60, 0.15));
    vec3 base = mix(uColor, vec3(0.16, 0.52, 0.80) * (0.35 + lum), 0.52);
    c = base * (0.05 + 0.30 * diff * diff + 0.07 * sky) + vec3(0.6, 0.9, 1.0) * spec * 0.30 + cyan * rim * 0.75;
    float sweep = fract(uTime * 0.09) * 1.8 - 0.4;
    c += cyan * 0.20 * smoothstep(0.05, 0.0, abs(vH - sweep));
    if (inside && uCut.w < 1e4) {   // the opened interior reads as a hatched engineering section
      float h = step(0.5, fract((vW.x + vW.y) * 260.0));
      c = mix(vec3(0.42, 0.19, 0.03), vec3(1.0, 0.55, 0.12), h) * 0.7;
    }
    c += uGlow * (0.22 + 0.9 * rim);
  } else {
    float body = uStyle < 1.5 ? 0.010 : 0.003;
    float line = uStyle < 1.5 ? 0.012 * step(0.6, fract(vW.y * 420.0 - uTime * 0.7)) : 0.0;
    c = mix(uColor, cyan, 0.45) * (body + line + rim * (uStyle < 1.5 ? 0.26 : 0.05)) + uGlow * (0.06 + 0.5 * rim);
    a = clamp(max(c.g, c.b) * 0.55, 0.0, 0.6);    // additive over passthrough: light, never a dark film
  }
#endif
  c += vec3(0.55, 0.92, 1.0) * scan * 1.3 + vec3(1.0, 0.42, 0.08) * burn * 1.6;
  gl_FragColor = vec4(c, a);
  #include <colorspace_fragment>
}`;

export class Holo {
  readonly uniforms;
  readonly fill: T.ShaderMaterial;
  readonly edge: T.ShaderMaterial;
  readonly color: T.Color;
  readonly glow = new T.Color(0);
  /** Pieces too dense for feature edges show X-ray in blueprint style. */
  lined = false;
  private style: Style = 'Solid';

  constructor(color: string) {
    this.color = new T.Color(color);
    this.uniforms = {
      uColor: { value: this.color }, uGlow: { value: this.glow }, uCut: cut, uTime: shared.uTime,
      uReveal: { value: 1.2 }, uDissolve: { value: 0 }, uStyle: { value: 0 }, uCell: { value: 1 },
      uSpan: { value: new T.Vector2(0, 1) },
    };
    const make = (extra: T.ShaderMaterialParameters) =>
      new T.ShaderMaterial({ uniforms: this.uniforms, vertexShader: VERT, fragmentShader: FRAG, ...extra });
    this.fill = make({ side: T.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.edge = make({ defines: { EDGES: '' }, transparent: true, depthWrite: false,
      blending: T.AdditiveBlending, premultipliedAlpha: true });
  }

  span(box: T.Box3) {
    this.uniforms.uSpan.value.set(box.min.y, box.max.y);
    this.uniforms.uCell.value = Math.max(.05, box.getSize(new T.Vector3()).length() / 60);
  }

  set(style: Style) {
    if (style === this.style) return;
    this.style = style;
    const solid = style === 'Solid';
    this.uniforms.uStyle.value = solid ? 0 : style === 'X-ray' || !this.lined ? 1 : 2;
    this.fill.transparent = !solid;
    this.fill.depthWrite = solid;
    this.fill.blending = solid ? T.NormalBlending : T.AdditiveBlending;
    this.fill.premultipliedAlpha = !solid;
    this.fill.needsUpdate = true;
  }

  dispose() { this.fill.dispose(); this.edge.dispose(); }
}
