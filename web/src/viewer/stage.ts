// Printer build plate with a subdued grid and optional holographic effects.
import * as THREE from 'three';
import { shared } from './shared';

const OUT = /* glsl */ `
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
`;

const FLAT_VERT = /* glsl */ `
varying vec2 vP;
uniform float uScale;
void main() {
  vP = position.xy / uScale;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FLOOR_VERT = /* glsl */ `
varying vec2 vP;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vP = w.xz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const FLOOR_FRAG = /* glsl */ `
uniform float uTime, uIntensity;
uniform vec3 uColor;
varying vec2 vP;
float gridLine(vec2 p) {
  vec2 g = abs(fract(p - 0.5) - 0.5) / max(fwidth(p), vec2(1e-4));
  return 1.0 - min(min(g.x, g.y), 1.0);
}
void main() {
  float r = length(vP);
  float fade = exp(-r * 0.2);
  float g = gridLine(vP * 2.0) * 0.22 + gridLine(vP * 0.5) * 0.5;
  float glow = exp(-r * r * 0.28) * 0.22;
  float pr = fract(uTime * 0.09) * 16.0;
  float pulse = exp(-pow((r - pr) * 2.5, 2.0)) * (1.0 - pr / 16.0) * 0.45;
  vec3 col = uColor * ((g * (1.0 + pulse * 3.0)) * fade + glow + pulse * fade * 0.4) * uIntensity;
  gl_FragColor = vec4(col, 1.0);
  ${OUT}
}
`;

// A quiet square outline and 10 mm grid, with no radar sweep or central glow.
const DISC_FRAG = /* glsl */ `
uniform float uIntensity;
uniform vec3 uColor;
uniform vec2 uBed;
varying vec2 vP;
void main() {
  vec2 mm = (vP + 1.0) * 0.5 * uBed;
  vec2 g = abs(fract(mm / 10.0 - 0.5) - 0.5) / max(fwidth(mm / 10.0), vec2(1e-4));
  float grid = 1.0 - min(min(g.x, g.y), 1.0);
  float edge = max(abs(vP.x), abs(vP.y));
  float border = smoothstep(0.99 - fwidth(edge), 0.99, edge);
  gl_FragColor = vec4(uColor * (grid * 0.09 + border * 0.35) * uIntensity, 1.0);
  ${OUT}
}
`;

const CONE_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  vUv = uv;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vV = cameraPosition - w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const CONE_FRAG = /* glsl */ `
uniform float uTime, uIntensity;
uniform vec3 uColor;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  float h = vUv.y;
  float fall = pow(1.0 - h, 2.6);
  float st = 0.5 + 0.5 * sin(vUv.x * 6.2831 * 29.0 + uTime * 0.7) * sin(vUv.x * 6.2831 * 11.0 - uTime * 0.45);
  float rim = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.3);
  float a = fall * (0.012 + 0.085 * rim) * (0.55 + 0.45 * st) * uIntensity;
  gl_FragColor = vec4(uColor * a, 1.0);
  ${OUT}
}
`;

const RING_FRAG = /* glsl */ `
uniform float uTime, uSpeed, uCount, uDuty, uIntensity, uInner, uOuter, uSegs;
uniform vec3 uColor;
varying vec2 vP;
void main() {
  float r = length(vP);
  float u = fract(atan(vP.y, vP.x) / 6.2831853 + 0.5 + uTime * uSpeed);
  float dash = step(fract(u * uCount), uDuty);
  float segs = uSegs > 0.0 ? step(fract(u * uSegs), 0.62) : 1.0;
  float t = clamp((r - uInner) / (uOuter - uInner), 0.0, 1.0);
  float edge = smoothstep(0.0, 0.2, t) * smoothstep(1.0, 0.8, t);
  gl_FragColor = vec4(uColor * dash * segs * edge * uIntensity, 1.0);
  ${OUT}
}
`;

const DUST_VERT = /* glsl */ `
uniform float uTime, uSize, uHeight, uPR;
attribute float aSeed;
varying float vA;
void main() {
  vec3 p = position;
  float speed = 0.03 + aSeed * 0.07;
  p.y = mod(position.y + uTime * speed, uHeight);
  p.x += sin(uTime * 0.3 + aSeed * 20.0) * 0.06;
  p.z += cos(uTime * 0.27 + aSeed * 13.0) * 0.06;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uSize * uPR * (0.4 + aSeed) / max(-mv.z, 0.1);
  float tw = 0.45 + 0.55 * sin(uTime * (0.8 + aSeed * 2.5) + aSeed * 40.0);
  vA = tw * smoothstep(0.0, 0.35, p.y) * (1.0 - smoothstep(uHeight * 0.6, uHeight, p.y));
}
`;

const DUST_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uIntensity;
varying float vA;
void main() {
  float d = length(gl_PointCoord - 0.5);
  float a = smoothstep(0.5, 0.0, d);
  gl_FragColor = vec4(uColor * a * a * vA * uIntensity, 1.0);
  ${OUT}
}
`;

const SCAN_FRAG = /* glsl */ `
uniform float uTime, uIntensity;
uniform vec3 uColor;
varying vec2 vP;
float lines(float v) {
  float d = abs(fract(v + 0.5) - 0.5);
  return 1.0 - smoothstep(0.5, 1.5, d / max(fwidth(v), 1e-4));
}
void main() {
  float r = length(vP);
  if (r > 1.0) discard;
  float grid = max(lines(vP.x * 12.0), lines(vP.y * 12.0));
  float edge = 1.0 - smoothstep(0.0, 0.035, abs(r - 0.97));
  float fill = 0.05 + 0.1 * r * r;
  float u = fract(atan(vP.y, vP.x) / 6.2831853 + uTime * 0.4);
  float seg = step(u, 0.25);
  vec3 col = uColor * (fill + grid * 0.28 * (1.0 - r * 0.5) + edge * (0.8 + seg * 1.2));
  gl_FragColor = vec4(col * uIntensity, 1.0);
  ${OUT}
}
`;

function flatMat(frag: string, scale: number, extra: Record<string, THREE.IUniform> = {}): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uTime: shared.uTime, uScale: { value: scale }, uIntensity: { value: 1 }, uColor: { value: new THREE.Color('#46d9ff') }, ...extra },
    vertexShader: FLAT_VERT,
    fragmentShader: frag,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

function radialTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, 'rgba(120,230,255,0.9)');
  grd.addColorStop(0.25, 'rgba(70,200,255,0.35)');
  grd.addColorStop(0.6, 'rgba(40,140,255,0.08)');
  grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export const DISC_R = 1.55;

export class Stage {
  readonly group = new THREE.Group();
  readonly floor: THREE.Mesh;
  readonly disc: THREE.Mesh;
  readonly base: THREE.Mesh;
  readonly cone: THREE.Mesh;
  readonly rings: THREE.Mesh[] = [];
  readonly gyro: THREE.Group;
  /** Plate geometry: scaled from the configured bed dimensions. */
  readonly table = new THREE.Group();
  readonly dust: THREE.Points;
  readonly scan: THREE.Mesh;
  readonly halo: THREE.Sprite;
  private dustMax: number;

  constructor(opts: { projector: boolean; particles: number }) {
    const g = this.group;
    g.add(this.table);

    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.ShaderMaterial({
      uniforms: { uTime: shared.uTime, uIntensity: { value: 0.15 }, uColor: { value: new THREE.Color('#1f7fb8') } },
      vertexShader: FLOOR_VERT, fragmentShader: FLOOR_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.position.y = -0.06;
    this.floor.renderOrder = -10;
    g.add(this.floor);

    // Dark square build plate under the grid.
    this.base = new THREE.Mesh(
      new THREE.BoxGeometry(DISC_R * 2, 0.09, DISC_R * 2),
      new THREE.MeshStandardMaterial({ color: '#05121c', metalness: 0.8, roughness: 0.35 }),
    );
    this.base.position.y = -0.05;
    this.table.add(this.base);

    this.disc = new THREE.Mesh(new THREE.PlaneGeometry(DISC_R * 2, DISC_R * 2), flatMat(DISC_FRAG, DISC_R, { uBed: { value: new THREE.Vector2(235, 235) } }));
    this.disc.rotation.x = -Math.PI / 2;
    this.disc.position.y = 0.002;
    this.disc.renderOrder = -5;
    this.table.add(this.disc);

    const coneGeo = new THREE.CylinderGeometry(DISC_R * 0.92, DISC_R * 0.62, 2.9, 96, 1, true);
    coneGeo.translate(0, 1.45, 0);
    this.cone = new THREE.Mesh(coneGeo, new THREE.ShaderMaterial({
      uniforms: { uTime: shared.uTime, uIntensity: { value: 1 }, uColor: { value: new THREE.Color('#3fbfff') } },
      vertexShader: CONE_VERT, fragmentShader: CONE_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    }));
    this.cone.renderOrder = 5;
    this.table.add(this.cone);

    const ring = (inner: number, outer: number, y: number, u: Record<string, number>) => {
      const m = new THREE.Mesh(new THREE.RingGeometry(inner, outer, 256, 1), flatMat(RING_FRAG, 1, {
        uSpeed: { value: u.speed }, uCount: { value: u.count }, uDuty: { value: u.duty }, uSegs: { value: u.segs ?? 0 },
        uInner: { value: inner }, uOuter: { value: outer },
      }));
      (m.material as THREE.ShaderMaterial).uniforms.uIntensity.value = u.intensity ?? 1;
      m.rotation.x = -Math.PI / 2;
      m.position.y = y;
      this.rings.push(m);
      this.table.add(m);
      return m;
    };
    ring(DISC_R * 1.1, DISC_R * 1.125, 0.01, { speed: 0.012, count: 120, duty: 0.55, intensity: 0.9 });
    ring(DISC_R * 1.17, DISC_R * 1.19, 0.01, { speed: -0.02, count: 6, duty: 0.8, segs: 0, intensity: 0.75 });
    ring(DISC_R * 1.24, DISC_R * 1.245, 0.01, { speed: 0.006, count: 360, duty: 0.3, intensity: 0.6 });

    // gyroscope rings floating around the model
    this.gyro = new THREE.Group();
    const gy1 = new THREE.Mesh(new THREE.RingGeometry(1.42, 1.435, 256, 1), flatMat(RING_FRAG, 1, {
      uSpeed: { value: 0.05 }, uCount: { value: 3 }, uDuty: { value: 0.28 }, uSegs: { value: 0 }, uInner: { value: 1.42 }, uOuter: { value: 1.435 },
    }));
    const gy2 = new THREE.Mesh(new THREE.RingGeometry(1.5, 1.507, 256, 1), flatMat(RING_FRAG, 1, {
      uSpeed: { value: -0.03 }, uCount: { value: 90 }, uDuty: { value: 0.5 }, uSegs: { value: 2 }, uInner: { value: 1.5 }, uOuter: { value: 1.507 },
    }));
    (gy1.material as THREE.ShaderMaterial).uniforms.uIntensity.value = 0.9;
    (gy2.material as THREE.ShaderMaterial).uniforms.uIntensity.value = 0.55;
    gy1.rotation.x = -Math.PI / 2 + 0.22;
    gy2.rotation.x = -Math.PI / 2 - 0.16;
    gy2.rotation.y = 0.3;
    this.gyro.add(gy1, gy2);
    this.gyro.position.y = 0.9;
    g.add(this.gyro);

    // particle dust in a cylinder over the table
    this.dustMax = 1200;
    const pos = new Float32Array(this.dustMax * 3);
    const seed = new Float32Array(this.dustMax);
    for (let i = 0; i < this.dustMax; i++) {
      const r = Math.sqrt(Math.random()) * 2.4;
      const a = Math.random() * Math.PI * 2;
      pos[i * 3] = Math.cos(a) * r;
      pos[i * 3 + 1] = Math.random() * 3.2;
      pos[i * 3 + 2] = Math.sin(a) * r;
      seed[i] = Math.random();
    }
    const dg = new THREE.BufferGeometry();
    dg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    dg.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    dg.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 1.6, 0), 3.5);
    this.dust = new THREE.Points(dg, new THREE.ShaderMaterial({
      uniforms: {
        uTime: shared.uTime, uSize: { value: 9 }, uHeight: { value: 3.2 }, uPR: { value: 1 },
        uColor: { value: new THREE.Color('#7fe6ff') }, uIntensity: { value: 0.9 },
      },
      vertexShader: DUST_VERT, fragmentShader: DUST_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    this.dust.renderOrder = 6;
    g.add(this.dust);
    this.setParticles(opts.particles);

    this.scan = new THREE.Mesh(new THREE.CircleGeometry(1, 96), flatMat(SCAN_FRAG, 1));
    (this.scan.material as THREE.ShaderMaterial).uniforms.uColor.value = new THREE.Color('#7fe9ff');
    this.scan.rotation.x = -Math.PI / 2;
    this.scan.visible = false;
    this.scan.renderOrder = 8;
    g.add(this.scan);

    this.halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: radialTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.2,
    }));
    this.halo.scale.set(4.2, 4.2, 1);
    this.halo.position.y = 1.0;
    this.halo.renderOrder = -1;
    g.add(this.halo);

    // Keep decorative light out of the model silhouette.
    this.cone.visible = false;
    this.gyro.visible = false;
    for (const ring of this.rings) ring.visible = false;
    this.setProjector(opts.projector);
  }

  setParticles(n: number): void {
    this.dust.geometry.setDrawRange(0, Math.max(0, Math.min(this.dustMax, Math.round(n))));
    this.dust.visible = n > 0;
  }

  setPixelRatio(pr: number): void {
    (this.dust.material as THREE.ShaderMaterial).uniforms.uPR.value = pr;
  }

  /** Projector: black wall, so drop the floor and keep only light that reads as the hologram itself. */
  setProjector(on: boolean): void {
    this.floor.visible = !on;
    this.base.visible = !on;
    (this.cone.material as THREE.ShaderMaterial).uniforms.uIntensity.value = on ? 0.55 : 1;
    (this.disc.material as THREE.ShaderMaterial).uniforms.uIntensity.value = on ? 0.85 : 1;
  }

  setHalo(opacity: number): void {
    (this.halo.material as THREE.SpriteMaterial).opacity = opacity;
    this.halo.visible = opacity > 0.001;
  }

  /** Content height drives decorative placement; plate dimensions remain physical. */
  fitTo(height: number, foot: number): void {
    const k = 1;
    this.halo.position.y = 0.15 + height / 2;
    const hs = Math.max(1.4, Math.max(foot, height / 2) * 3.0);
    this.halo.scale.set(hs, hs, 1);
    this.gyro.scale.setScalar(Math.max(0.55, k * 0.95));
    this.gyro.position.y = 0.15 + height * 0.55;
  }


  /** Use the same mm-to-world conversion as the visible model or toolpath. */
  setBed(x: number, y: number, scale: number): void {
    if (![x, y, scale].every(v => Number.isFinite(v) && v > 0)) return;
    this.table.scale.set(x * scale / (2 * DISC_R), 1, y * scale / (2 * DISC_R));
    (this.disc.material as THREE.ShaderMaterial).uniforms.uBed.value.set(x, y);
  }

  setScan(y: number | null, radius = 1.3, intensity = 1): void {
    if (y === null) {
      this.scan.visible = false;
      return;
    }
    this.scan.visible = true;
    this.scan.position.y = y;
    this.scan.scale.setScalar(radius);
    (this.scan.material as THREE.ShaderMaterial).uniforms.uIntensity.value = intensity * 0.25;
  }

  update(dt: number, t: number): void {
    this.gyro.rotation.y += dt * 0.12;
    this.gyro.children[0].rotation.z = Math.sin(t * 0.21) * 0.06;
    this.gyro.children[1].rotation.z = Math.cos(t * 0.17) * 0.08;
  }
}
