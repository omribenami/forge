// G-code toolpath view: toolpath.bin (7 floats per extrusion segment) rendered as line segments coloured
// by feature type. Three draw ranges share one set of buffers: printed (solid), current layer (bright),
// remaining (faint hologram ghost). Live mode adds the nozzle marker and layer pulses.
import * as THREE from 'three';
import type { GcodeFile, GcodeLayer } from '../types';
import { shared } from './shared';
import { clamp, damp } from '../util';

export const FEATURE_COLORS: [number, string, string][] = [
  [1, '#46d9ff', 'Outer wall'], [2, '#2f7dff', 'Inner wall'], [3, '#ff9d3c', 'Infill'], [4, '#c06bff', 'Solid infill'],
  [5, '#ff5d8f', 'Top solid'], [6, '#2bff6e', 'Support'], [7, '#9fb4c8', 'Skirt / brim'], [8, '#3dffd8', 'Bridge'],
  [9, '#e8f4ff', 'Other'],
];

const VERT = /* glsl */ `
attribute float aType;
uniform vec3 uPal[10];
varying vec3 vCol;
varying float vY;
varying float vSupport;
void main() {
  vCol = uPal[int(clamp(aType, 0.0, 9.0) + 0.5)];
  vSupport = abs(aType - 6.0) < 0.5 ? 1.0 : 0.0;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vY = w.y;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const FRAG = /* glsl */ `
uniform float uMode, uTime, uClipY, uScanEdge, uGain, uSupports;
uniform vec3 uGhost;
varying vec3 vCol;
varying float vY;
varying float vSupport;
void main() {
  if (vY > uClipY) discard;
  if (vSupport > 0.5 && uSupports < 0.5) discard;   // supports hidden
  vec3 c;
  if (uMode < 0.5) c = vSupport > 0.5 ? vCol * (1.15 + 0.2 * sin(uTime * 3.0)) : vCol * 0.68;   // supports: bright pulsing green
  else if (uMode < 1.5) c = (vSupport > 0.5 ? vCol * 0.16 : uGhost * 0.035) * uGain;  // still green when not yet printed
  else c = mix(vCol, vec3(1.0), 0.3) * (0.8 + 0.25 * sin(uTime * 8.0)) * uGain;
  float edge = smoothstep(uClipY - 0.05, uClipY, vY) * uScanEdge;
  c += vec3(0.75, 0.96, 1.0) * edge * 2.0;
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function makeMat(mode: number): THREE.ShaderMaterial {
  const pal = [new THREE.Color('#ffffff')];
  for (const [, hex] of FEATURE_COLORS) pal.push(new THREE.Color(hex));
  return new THREE.ShaderMaterial({
    uniforms: {
      uPal: { value: pal }, uMode: { value: mode }, uTime: shared.uTime, uClipY: shared.uClipY,
      uScanEdge: shared.uScanEdge, uGain: shared.uGain, uSupports: shared.uSupports, uGhost: { value: new THREE.Color('#46d9ff') },
    },
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: mode !== 0,
    depthWrite: mode === 0,
    blending: mode === 0 ? THREE.NormalBlending : THREE.AdditiveBlending,
  });
}

export class ToolpathView {
  readonly root = new THREE.Group();
  readonly layers: GcodeLayer[];
  readonly segCount: number;
  readonly bounds = new THREE.Box3();
  readonly size = new THREE.Vector3();
  readonly center = new THREE.Vector3();
  scale = 1;
  layerIndex = 0;
  live = false;
  private printed: THREE.LineSegments;
  private current: THREE.LineSegments;
  private ghost: THREE.LineSegments;
  readonly nozzle = new THREE.Group();
  private nozzleTarget = new THREE.Vector3();
  private pulses: { mesh: THREE.Mesh; t0: number }[] = [];
  private lastPulseLayer = -1;
  private seg: Float32Array;

  constructor(buf: ArrayBuffer, layers: GcodeLayer[], readonly meta: GcodeFile) {
    const f = new Float32Array(buf, 0, Math.floor(buf.byteLength / 28) * 7);
    const n = (this.segCount = f.length / 7);
    this.seg = f;
    const pos = new Float32Array(n * 6);
    const typ = new Uint8Array(n * 2);
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    // bounds of the print itself, without the start G-code's purge line at the bed edge (type 9)
    let pX0 = Infinity, pY0 = Infinity, pZ0 = Infinity, pX1 = -Infinity, pY1 = -Infinity, pZ1 = -Infinity;
    const derived: GcodeLayer[] = [];
    let lastZ = NaN;
    for (let i = 0; i < n; i++) {
      const o = i * 7, j = i * 6;
      const x0 = f[o], y0 = f[o + 1], z0 = f[o + 2], x1 = f[o + 3], y1 = f[o + 4], z1 = f[o + 5];
      pos[j] = x0; pos[j + 1] = y0; pos[j + 2] = z0; pos[j + 3] = x1; pos[j + 4] = y1; pos[j + 5] = z1;
      const t = clamp(Math.round(f[o + 6]), 1, 9);
      typ[i * 2] = t; typ[i * 2 + 1] = t;
      if (x0 < minX) minX = x0; if (x1 < minX) minX = x1; if (x0 > maxX) maxX = x0; if (x1 > maxX) maxX = x1;
      if (y0 < minY) minY = y0; if (y1 < minY) minY = y1; if (y0 > maxY) maxY = y0; if (y1 > maxY) maxY = y1;
      if (z0 < minZ) minZ = z0; if (z1 > maxZ) maxZ = z1;
      if (t !== 9) {
        pX0 = Math.min(pX0, x0, x1); pX1 = Math.max(pX1, x0, x1);
        pY0 = Math.min(pY0, y0, y1); pY1 = Math.max(pY1, y0, y1);
        pZ0 = Math.min(pZ0, z0, z1); pZ1 = Math.max(pZ1, z0, z1);
      }
      if (!layers.length && Math.abs(z0 - lastZ) > 1e-4) {
        if (derived.length) derived[derived.length - 1].seg_count = i - derived[derived.length - 1].seg_start;
        derived.push({ z: z0, line_start: 0, line_end: 0, seg_start: i, seg_count: 0 });
        lastZ = z0;
      }
    }
    if (derived.length) derived[derived.length - 1].seg_count = n - derived[derived.length - 1].seg_start;
    this.layers = layers.length ? layers : derived;
    if (pX1 >= pX0) this.bounds.set(new THREE.Vector3(pX0, pY0, Math.min(pZ0, 0)), new THREE.Vector3(pX1, pY1, pZ1));
    else if (n) this.bounds.set(new THREE.Vector3(minX, minY, Math.min(minZ, 0)), new THREE.Vector3(maxX, maxY, maxZ));
    else this.bounds.set(new THREE.Vector3(0, 0, 0), new THREE.Vector3(1, 1, 1));
    this.bounds.getSize(this.size);
    this.bounds.getCenter(this.center);

    const posAttr = new THREE.BufferAttribute(pos, 3);
    const typeAttr = new THREE.BufferAttribute(typ, 1);
    const sphere = new THREE.Sphere(this.center.clone(), Math.max(1, this.size.length() / 2));
    const mk = (mode: number, order: number) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', posAttr);
      g.setAttribute('aType', typeAttr);
      g.boundingSphere = sphere;
      const ls = new THREE.LineSegments(g, makeMat(mode));
      ls.frustumCulled = false;
      ls.renderOrder = order;
      this.root.add(ls);
      return ls;
    };
    this.printed = mk(0, 0);
    this.ghost = mk(1, 2);
    this.current = mk(2, 3);

    this.normalise();
    this.buildNozzle();
    this.setLayer(this.layers.length - 1);
  }

  private normalise(): void {
    const R = Math.max(1e-3, this.size.length() / 2);
    const s = (this.scale = 1.05 / R);
    this.root.rotation.set(-Math.PI / 2, 0, 0);
    this.root.scale.setScalar(s);
    this.root.position.set(-this.center.x * s, 0.14 - this.bounds.min.z * s, this.center.y * s);
    this.root.updateMatrixWorld(true);
  }

  get worldHeight(): number { return this.size.z * this.scale; }
  get worldRadius(): number { return (this.size.length() / 2) * this.scale; }

  private buildNozzle(): void {
    const k = 1 / this.scale; // nozzle parts are sized in world units
    const glow = (color: string, opacity: number) => new THREE.MeshBasicMaterial({
      color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const h = 0.11;
    const coneGeo = new THREE.ConeGeometry(0.045, h, 24, 1, true);
    coneGeo.translate(0, -h / 2, 0);
    coneGeo.rotateX(-Math.PI / 2);
    const cone = new THREE.Mesh(coneGeo, glow('#ffcf7a', 0.75));
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.018, 16, 12), glow('#fff2d6', 1));
    const beamGeo = new THREE.CylinderGeometry(0.004, 0.004, 0.7, 6, 1, true);
    beamGeo.translate(0, 0.35 + h, 0);
    beamGeo.rotateX(Math.PI / 2);
    const beam = new THREE.Mesh(beamGeo, glow('#ffb347', 0.5));
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.05, 0.058, 48), glow('#ffd28a', 0.9));
    this.nozzle.add(cone, tip, beam, ring);
    this.nozzle.scale.setScalar(k);
    this.nozzle.visible = false;
    this.nozzle.renderOrder = 10;
    this.root.add(this.nozzle);
  }

  private range(ls: THREE.LineSegments, start: number, end: number): void {
    const s = clamp(start, 0, this.segCount), e = clamp(end, s, this.segCount);
    ls.geometry.setDrawRange(s * 2, (e - s) * 2);
    ls.visible = e > s;
  }

  layerEnd(i: number): number {
    const L = this.layers[i];
    return L ? L.seg_start + L.seg_count : this.segCount;
  }

  /** Static preview: layers below `index` solid, `index` highlighted, the rest a faint ghost. */
  setLayer(index: number): void {
    if (!this.layers.length) return;
    const i = clamp(Math.round(index), 0, this.layers.length - 1);
    this.layerIndex = i;
    const L = this.layers[i];
    this.range(this.printed, 0, L.seg_start);
    this.range(this.current, L.seg_start, this.layerEnd(i));
    this.range(this.ghost, this.layerEnd(i), this.segCount);
  }

  /** Layer index for a G-code line number (JobState.line) or, failing that, a Z height. */
  layerFor(line: number | null | undefined, z: number | null | undefined): number {
    const Ls = this.layers;
    if (!Ls.length) return 0;
    if (line && Ls[Ls.length - 1].line_end > 0) {
      let lo = 0, hi = Ls.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (Ls[mid].line_start <= line) lo = mid; else hi = mid - 1;
      }
      return lo;
    }
    if (z !== null && z !== undefined) {
      let best = 0;
      for (let i = 0; i < Ls.length; i++) if (Ls[i].z <= z + 1e-3) best = i;
      return best;
    }
    return 0;
  }

  /** Live: everything up to the nozzle solid, the layer in progress bright, the remainder ghosted. */
  setLiveProgress(line: number | null | undefined, z: number | null | undefined, now: number,
                  position?: { x: number; y: number; z: number } | null): number {
    this.live = true;
    const i = this.layerFor(line, z);
    const L = this.layers[i];
    let seg = this.layerEnd(i);
    if (line && L.line_end > L.line_start) {
      const f = clamp((line - L.line_start) / (L.line_end - L.line_start), 0, 1);
      seg = Math.round(L.seg_start + f * L.seg_count);
    }
    this.layerIndex = i;
    this.range(this.printed, 0, seg);
    this.range(this.current, L.seg_start, Math.max(seg, L.seg_start + 1));
    this.range(this.ghost, seg, this.segCount);
    if (i !== this.lastPulseLayer) {
      if (this.lastPulseLayer >= 0) this.pulse(L.z, now);
      this.lastPulseLayer = i;
    }
    if (position && [position.x, position.y, position.z].every(Number.isFinite)) {
      this.nozzleTarget.set(position.x, position.y, position.z);
    } else if (line && line >= L.line_start && L.line_end > L.line_start && seg > 0) {
      // Hosts without XYZ telemetry can still track progress through the file.
      const o = (Math.min(seg, this.segCount) - 1) * 7;
      this.nozzleTarget.fromArray(this.seg, o + 3);
    } else {
      this.nozzle.visible = false;
      return i;
    }
    if (!this.nozzle.visible) this.nozzle.position.copy(this.nozzleTarget);
    this.nozzle.visible = true;
    return i;
  }

  stopLive(): void {
    this.live = false;
    this.nozzle.visible = false;
    this.lastPulseLayer = -1;
  }

  private pulse(z: number, now: number): void {
    const r = Math.max(this.size.x, this.size.y) * 0.5;
    const mesh = new THREE.Mesh(new THREE.RingGeometry(r * 0.98, r, 96), new THREE.MeshBasicMaterial({
      color: '#7fe9ff', transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    }));
    mesh.position.set(this.center.x, this.center.y, z);
    this.root.add(mesh);
    this.pulses.push({ mesh, t0: now });
  }

  anchorWorld(out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.nozzle.position).applyMatrix4(this.root.matrixWorld);
  }

  update(dt: number, now: number): void {
    if (this.nozzle.visible) {
      this.nozzle.position.lerp(this.nozzleTarget, damp(dt, 8));
      const ring = this.nozzle.children[3];
      ring.scale.setScalar(1 + 0.25 * Math.sin(now * 0.008));
    }
    for (let i = this.pulses.length - 1; i >= 0; i--) {
      const p = this.pulses[i];
      const t = (now - p.t0) / 1400;
      if (t >= 1) {
        p.mesh.geometry.dispose();
        (p.mesh.material as THREE.Material).dispose();
        p.mesh.removeFromParent();
        this.pulses.splice(i, 1);
        continue;
      }
      p.mesh.scale.setScalar(1 + t * 0.5);
      (p.mesh.material as THREE.MeshBasicMaterial).opacity = 0.8 * (1 - t) * (1 - t);
    }
  }

  worldBounds(): THREE.Box3 {
    return this.bounds.clone().applyMatrix4(this.root.matrixWorld);
  }

  dispose(): void {
    this.printed.geometry.dispose();
    this.ghost.geometry.dispose();
    this.current.geometry.dispose();
    for (const ls of [this.printed, this.ghost, this.current]) (ls.material as THREE.Material).dispose();
    this.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); }
    });
    this.root.removeFromParent();
  }
}
