// A loaded model: GLB nodes (one per part, Z-up mm) wrapped in a normalising root (→ Y-up, ~unit size),
// per-part hologram/xray/solid/edge materials, staggered explode, dim/isolate/highlight fades, dimensions.
import * as THREE from 'three';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Model, Part, ViewerMode, PlaygroundTransform } from '../types';
import { env } from '../env';
import { HOLO_TINTS } from './shared';
import { depthMaterial, hologramMaterial, lineMaterial, solidMaterial, xrayMaterial } from './materials';
import { clamp, damp, easeInOutCubic } from '../util';

const SOLID_COLORS = ['#8796ab', '#e39b4a', '#c9d1dc', '#57c7a5', '#8f7be0', '#5aa0e6', '#e0686f', '#d9d2c3'];
const EX_DUR = 1100;
const EDGE_TRI_LIMIT = 300_000;
const PICK_BOX_LIMIT = 400_000;

export interface PartView {
  id: string;
  index: number;
  info: Part;
  object: THREE.Object3D;
  meshes: THREE.Mesh[];
  basePos: THREE.Vector3;
  dir: THREE.Vector3;
  dirParent: THREE.Vector3;
  dist: number;
  order: number;
  box: THREE.Box3;
  center: THREE.Vector3;
  radius: number;
  holoColor: THREE.Color;
  solidColor: THREE.Color;
  holo: THREE.ShaderMaterial;
  xray?: THREE.ShaderMaterial;
  solid?: THREE.MeshStandardMaterial;
  line: THREE.ShaderMaterial;
  /** the same edges drawn without depth test: hidden lines, faint */
  lineHidden: THREE.ShaderMaterial;
  wire?: THREE.ShaderMaterial;
  edges: THREE.LineSegments[];
  depth: THREE.Mesh[];
  ex: { from: number; to: number; t0: number; cur: number };
  dim: number; dimT: number;
  hi: number; hiT: number;
  sel: number; selT: number;
  vis: number; visT: number;
  triangles: number;
}

function findByName(root: THREE.Object3D, name: string): THREE.Object3D | null {
  return root.getObjectByName(name) || root.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(name)) || null;
}

function isUnder(o: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p === ancestor) return true;
  return false;
}

/** Resolve the same independently movable GLB nodes in the HUD and in WebXR. */
export function modelParts(scene: THREE.Object3D, info: Model, meshes: THREE.Mesh[]) {
  // which node is which part
  type Def = { id: string; info: Part; object: THREE.Object3D };
  const defs: Def[] = [];
  for (const p of info.parts || []) {
    const obj = findByName(scene, p.id);
    if (obj && !defs.some((d) => d.object === obj)) defs.push({ id: p.id, info: p, object: obj });
  }
  if (!defs.length) {
    scene.traverse((o) => {
      if (/^p\d+$/.test(o.name) && !defs.some((d) => isUnder(o, d.object))) {
        defs.push({ id: o.name, info: { id: o.name, name: `Part ${o.name.slice(1)}` }, object: o });
      }
    });
  }
  if (!defs.length) {
    if (meshes.length > 1 && meshes.length <= 256) {
      meshes.forEach((m, i) => defs.push({ id: m.name || `p${i}`, info: { id: m.name || `p${i}`, name: m.name || `Part ${i + 1}` }, object: m }));
    } else {
      defs.push({ id: 'p0', info: { id: 'p0', name: info.title || 'Model' }, object: scene });
    }
  }
  const rest = meshes.filter((m) => !defs.some((d) => isUnder(m, d.object)));
  if (rest.length) {
    const g = new THREE.Group();
    g.name = '_rest';
    scene.add(g);
    for (const m of rest) g.attach(m);
    defs.push({ id: '_rest', info: { id: '_rest', name: 'Other geometry' }, object: g });
    scene.updateMatrixWorld(true);
  }
  return defs;
}

export class ModelView {
  readonly root = new THREE.Group();
  readonly assembly = new THREE.Group();
  readonly parts: PartView[] = [];
  readonly byId = new Map<string, PartView>();
  /** content-space (printer mm, Z up) bounds at explode 0 */
  readonly bounds = new THREE.Box3();
  readonly size = new THREE.Vector3();
  readonly center = new THREE.Vector3();
  scale = 1;
  triangles = 0;
  mode: ViewerMode = 'hologram';
  edgesOn = true;
  /** depth prepass on (hologram/wireframe): front shell lit, interiors as hidden lines */
  prepass = true;
  private dims: THREE.Group | null = null;
  private readonly depthMat = depthMaterial();
  dimLabels: { key: string; pos: THREE.Vector3; text: string }[] = [];

  constructor(scene: THREE.Object3D, readonly info: Model) {
    this.root.name = 'model-root';
    this.root.add(scene);
    this.root.updateMatrixWorld(true);

    const meshes: THREE.Mesh[] = [];
    scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      if (!m.geometry.getAttribute('normal')) m.geometry = toCreasedNormals(m.geometry, Math.PI / 6);
      m.geometry.computeBoundingBox();
      const pos = m.geometry.getAttribute('position');
      this.triangles += (m.geometry.index ? m.geometry.index.count : pos.count) / 3;
      m.frustumCulled = false;
      meshes.push(m);
    });

    const defs = modelParts(scene, info, meshes);
    defs.forEach((d, i) => {
      const pm: THREE.Mesh[] = [];
      d.object.traverse((o) => { if ((o as THREE.Mesh).isMesh) pm.push(o as THREE.Mesh); });
      const box = new THREE.Box3();
      let tris = 0;
      for (const m of pm) {
        box.union(m.geometry.boundingBox!.clone().applyMatrix4(m.matrixWorld));
        const pos = m.geometry.getAttribute('position');
        tris += (m.geometry.index ? m.geometry.index.count : pos.count) / 3;
        m.userData.partId = d.id;
      }
      if (box.isEmpty()) box.set(new THREE.Vector3(), new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const holoColor = new THREE.Color(HOLO_TINTS[i % HOLO_TINTS.length]);
      const solidColor = new THREE.Color(d.info.color && /^#[0-9a-f]{6}$/i.test(d.info.color) ? d.info.color : SOLID_COLORS[i % SOLID_COLORS.length]);
      const holo = hologramMaterial(holoColor);
      const line = lineMaterial(holoColor.clone().lerp(new THREE.Color('#ffffff'), 0.2), 0.4);
      const lineHidden = lineMaterial(holoColor, 0.09);
      lineHidden.depthTest = false;
      const depth: THREE.Mesh[] = [];
      for (const m of pm) {
        m.material = holo;
        const dm = new THREE.Mesh(m.geometry, this.depthMat);
        dm.renderOrder = -2;
        dm.frustumCulled = false;
        dm.raycast = () => {};
        m.add(dm);
        depth.push(dm);
      }
      this.bounds.union(box);
      this.parts.push({
        id: d.id, index: i, info: d.info, object: d.object, meshes: pm, basePos: d.object.position.clone(),
        dir: new THREE.Vector3(0, 0, 1), dirParent: new THREE.Vector3(0, 0, 1), dist: 0, order: 0,
        box, center, radius: Math.max(1e-3, box.getSize(new THREE.Vector3()).length() / 2),
        holoColor, solidColor, holo, line, lineHidden, edges: [], depth,
        ex: { from: 0, to: 0, t0: 0, cur: 0 },
        dim: 0, dimT: 0, hi: 0, hiT: 0, sel: 0, selT: 0, vis: 1, visT: 1, triangles: tris,
      });
    });
    for (const p of this.parts) this.byId.set(p.id, p);
    if (this.bounds.isEmpty()) this.bounds.set(new THREE.Vector3(-10, -10, 0), new THREE.Vector3(10, 10, 20));
    this.bounds.getSize(this.size);
    this.bounds.getCenter(this.center);

    this.computeExplode();
    if (this.triangles < EDGE_TRI_LIMIT) this.buildEdges();
    this.normalise();
    this.root.add(this.assembly);
    this.assembly.add(scene);
  }

  /** Explode travel: parts sharing a direction stack outward in order of how far they reach. */
  private computeExplode(): void {
    const S = Math.max(this.size.x, this.size.y, this.size.z, 1);
    const c = this.center;
    for (const p of this.parts) {
      const e = p.info.explode;
      if (e && e.length === 3 && Math.hypot(e[0], e[1], e[2]) > 1e-6) p.dir.set(e[0], e[1], e[2]).normalize();
      else {
        p.dir.copy(p.center).sub(c);
        if (p.dir.lengthSq() < 1e-6) p.dir.set(0, 0, 1);
        p.dir.normalize();
      }
      const parent = p.object.parent!;
      const inv = new THREE.Matrix4().copy(parent.matrixWorld).invert();
      p.dirParent.copy(p.dir).applyMatrix3(new THREE.Matrix3().setFromMatrix4(inv));
    }
    const groups: PartView[][] = [];
    for (const p of this.parts) {
      let g = groups.find((gr) => gr[0].dir.dot(p.dir) > 0.96);
      if (!g) groups.push((g = []));
      g.push(p);
    }
    const corner = new THREE.Vector3();
    const far = (p: PartView) => {
      let m = -Infinity;
      for (let i = 0; i < 8; i++) {
        corner.set(i & 1 ? p.box.max.x : p.box.min.x, i & 2 ? p.box.max.y : p.box.min.y, i & 4 ? p.box.max.z : p.box.min.z);
        m = Math.max(m, corner.sub(c).dot(p.dir));
      }
      return m;
    };
    for (const g of groups) {
      const keyed = g.map((p) => ({ p, f: far(p), m: p.center.clone().sub(c).dot(p.dir) }));
      keyed.sort((a, b) => a.f - b.f || a.m - b.m);
      keyed.forEach(({ p }, k) => { p.dist = S * (0.24 + 0.2 * k); });
    }
    [...this.parts].sort((a, b) => a.dist - b.dist).forEach((p, i) => { p.order = i; });
  }

  private buildEdges(): void {
    for (const p of this.parts) {
      if (p.edges.length) continue;
      for (const m of p.meshes) {
        const eg = new THREE.EdgesGeometry(m.geometry, 28);
        for (const mat of [p.line, p.lineHidden]) {
          const ls = new THREE.LineSegments(eg, mat);
          ls.frustumCulled = false;
          ls.raycast = () => {};
          ls.renderOrder = mat === p.lineHidden ? 1 : 2;
          m.add(ls);
          p.edges.push(ls);
        }
      }
    }
  }

  /** Z-up mm → Y-up, scaled to a ~1.05 radius, centred on the table, bottom just above the disc. */
  private normalise(): void {
    const R = Math.max(1e-3, this.size.length() / 2);
    const s = (this.scale = 1.05 / R);
    this.root.rotation.set(-Math.PI / 2, 0, 0);
    this.root.scale.setScalar(s);
    this.root.position.set(-this.center.x * s, 0.14 - this.bounds.min.z * s, this.center.y * s);
    this.root.updateMatrixWorld(true);
  }

  setAssemblyTransform(t?: PlaygroundTransform): void {
    this.assembly.position.fromArray(t?.position ?? [0, 0, 0]);
    this.assembly.rotation.set(...(t?.rotation ?? [0, 0, 0]).map(THREE.MathUtils.degToRad) as [number, number, number]);
    this.assembly.scale.setScalar(t?.scale ?? 1);
    this.assembly.visible = t?.visible !== false;
    this.root.updateMatrixWorld(true);
  }

  get worldHeight(): number { return this.size.z * this.scale; }
  get worldRadius(): number { return (this.size.length() / 2) * this.scale; }

  setMode(mode: ViewerMode): void {
    this.mode = mode;
    const wireframe = mode === 'wireframe';
    if (wireframe && this.triangles < 2_000_000) this.buildEdges();
    for (const p of this.parts) {
      let mat: THREE.Material = p.holo;
      if (mode === 'solid') mat = p.solid ??= solidMaterial(p.solidColor);
      else if (mode === 'xray') mat = p.xray ??= xrayMaterial(p.holoColor);
      else if (wireframe && !p.edges.length) {
        mat = p.wire ??= (() => { const w = lineMaterial(p.holoColor, 0.5); w.wireframe = true; return w; })();
      }
      for (const m of p.meshes) m.material = mat;
      p.holo.uniforms.uFill.value = wireframe ? 0.0 : 1.0;
      const edgesVisible = wireframe || (mode === 'hologram' && this.edgesOn);
      for (const e of p.edges) e.visible = edgesVisible;
      this.prepass = mode === 'hologram' || wireframe;
    }
  }

  private baseOpacity(mat: THREE.Material, p: PartView): number {
    if (mat === p.holo) return this.mode === 'wireframe' ? 0.35 : 1;
    if (mat === p.wire) return 0.5;
    return 1;
  }

  setExplode(amount: number, now: number): void {
    const maxOrder = this.parts.length - 1;
    for (const p of this.parts) {
      const collapsing = amount < p.ex.to;
      p.ex.from = p.ex.cur;
      p.ex.to = amount;
      p.ex.t0 = now + (collapsing ? maxOrder - p.order : p.order) * 45;
    }
  }

  /** focus: others dim; isolate: others fade out; null: everyone back. */
  setFocus(id: string | null, isolate: boolean): void {
    for (const p of this.parts) {
      const on = !id || p.id === id;
      p.dimT = on ? 0 : isolate ? 0 : 1;
      p.visT = on || !isolate ? 1 : 0;
    }
  }

  setHighlight(id: string | null): void {
    for (const p of this.parts) p.hiT = p.id === id ? 1 : 0;
  }

  setSelected(id: string | null): void {
    for (const p of this.parts) p.selT = p.id === id ? 1 : 0;
  }

  update(dt: number, now: number): void {
    const k = damp(dt, 7);
    for (const p of this.parts) {
      const e = p.ex;
      if (e.cur !== e.to) {
        const t = clamp((now - e.t0) / EX_DUR, 0, 1);
        e.cur = t >= 1 ? e.to : e.from + (e.to - e.from) * easeInOutCubic(t);
        p.object.position.copy(p.basePos).addScaledVector(p.dirParent, p.dist * e.cur);
      }
      p.dim += (p.dimT - p.dim) * k;
      p.hi += (p.hiT - p.hi) * k;
      p.sel += (p.selT - p.sel) * k;
      p.vis += (p.visT - p.vis) * k;
      if (Math.abs(p.visT - p.vis) < 0.004) p.vis = p.visT;
      const show = p.vis > 0.01;
      const mat = p.meshes[0]?.material as THREE.Material | undefined;
      for (const m of p.meshes) m.visible = show;
      if (!mat) continue;
      if ((mat as THREE.ShaderMaterial).isShaderMaterial) {
        const u = (mat as THREE.ShaderMaterial).uniforms;
        u.uDim.value = p.dim;
        u.uHighlight.value = p.hi;
        u.uSelect.value = p.sel;
        u.uOpacity.value = this.baseOpacity(mat, p) * p.vis;
      } else if (mat === p.solid) {
        const s = p.solid;
        s.emissive.copy(p.holoColor).multiplyScalar(p.hi * 0.35 + p.sel * 0.18);
        const op = (1 - p.dim * 0.82) * p.vis;
        const tr = op < 0.995;
        s.transparent = tr;
        s.opacity = op;
        s.depthWrite = !tr || op > 0.9;
      }
      // dimmed parts stop occluding, so a focused part inside an assembly stays visible
      const occlude = this.prepass && show && p.dimT < 0.5 && p.visT > 0.5;
      for (const d of p.depth) d.visible = occlude;
      if (p.edges.length) {
        const wf = this.mode === 'wireframe';
        for (const [mat, base] of [[p.line, wf ? 0.85 : 0.4], [p.lineHidden, wf ? 0.22 : env.projector && env.playground ? 0.015 : 0.09]] as const) {
          const u = mat.uniforms;
          u.uDim.value = p.dim;
          u.uHighlight.value = p.hi;
          u.uSelect.value = p.sel;
          u.uOpacity.value = base * p.vis;
        }
      }
    }
  }

  explodeTarget(): number {
    return this.parts.length ? this.parts[0].ex.to : 0;
  }

  /** Content-space offset of a part at its current (or target) explode amount. */
  offset(p: PartView, atTarget: boolean, out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(p.dir).multiplyScalar(p.dist * (atTarget ? p.ex.to : p.ex.cur));
  }

  anchorWorld(p: PartView, out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(p.center).add(this.offset(p, false)).applyMatrix4(this.assembly.matrixWorld);
  }

  partWorldBox(p: PartView, atTarget: boolean): THREE.Box3 {
    return p.box.clone().translate(this.offset(p, atTarget)).applyMatrix4(this.assembly.matrixWorld);
  }

  worldBounds(atTarget: boolean, onlyVisible = true): THREE.Box3 {
    const b = new THREE.Box3();
    if (!this.assembly.visible) return b;
    for (const p of this.parts) {
      if (onlyVisible && p.visT < 0.5) continue;
      b.union(this.partWorldBox(p, atTarget));
    }
    return b;
  }

  pick(ray: THREE.Raycaster): string | null {
    if (this.triangles > PICK_BOX_LIMIT) {
      let best: string | null = null, bestD = Infinity;
      const hit = new THREE.Vector3();
      for (const p of this.parts) {
        if (p.vis < 0.5) continue;
        if (ray.ray.intersectBox(this.partWorldBox(p, false), hit)) {
          const d = hit.distanceTo(ray.ray.origin);
          if (d < bestD) { bestD = d; best = p.id; }
        }
      }
      return best;
    }
    const targets: THREE.Object3D[] = [];
    for (const p of this.parts) if (p.vis > 0.5) targets.push(...p.meshes);
    const hits = ray.intersectObjects(targets, false);
    for (const h of hits) {
      const id = h.object.userData.partId as string | undefined;
      if (id) return id;
    }
    return null;
  }

  /** Dimension callouts (X/Y/Z of the assembled bounds) drawn in content space. */
  setDims(on: boolean, values?: { x: number; y: number; z: number } | null): void {
    if (!on) {
      if (this.dims) this.dims.visible = false;
      this.dimLabels = [];
      return;
    }
    const b = this.bounds, S = Math.max(this.size.x, this.size.y, this.size.z);
    const o = S * 0.09, t = S * 0.025;
    const [x0, y0, z0] = [b.min.x, b.min.y, b.min.z];
    const [x1, y1, z1] = [b.max.x, b.max.y, b.max.z];
    if (!this.dims) {
      const v: number[] = [];
      const L = (a: number[], c: number[]) => v.push(...a, ...c);
      // X along the front edge
      L([x0, y0 - o, z0], [x1, y0 - o, z0]);
      L([x0, y0, z0], [x0, y0 - o * 1.35, z0]); L([x1, y0, z0], [x1, y0 - o * 1.35, z0]);
      L([x0 - t, y0 - o + t, z0], [x0 + t, y0 - o - t, z0]); L([x1 - t, y0 - o + t, z0], [x1 + t, y0 - o - t, z0]);
      // Y along the right edge
      L([x1 + o, y0, z0], [x1 + o, y1, z0]);
      L([x1, y0, z0], [x1 + o * 1.35, y0, z0]); L([x1, y1, z0], [x1 + o * 1.35, y1, z0]);
      L([x1 + o - t, y0 - t, z0], [x1 + o + t, y0 + t, z0]); L([x1 + o - t, y1 - t, z0], [x1 + o + t, y1 + t, z0]);
      // Z up the front-right corner
      L([x1 + o, y0 - o, z0], [x1 + o, y0 - o, z1]);
      L([x1, y0, z1], [x1 + o * 1.35, y0 - o * 1.35, z1]);
      L([x1 + o - t, y0 - o, z0 - t], [x1 + o + t, y0 - o, z0 + t]); L([x1 + o - t, y0 - o, z1 - t], [x1 + o + t, y0 - o, z1 + t]);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
      const ls = new THREE.LineSegments(g, lineMaterial(new THREE.Color('#ffc46b'), 0.95));
      ls.frustumCulled = false;
      ls.raycast = () => {};
      this.dims = new THREE.Group();
      this.dims.add(ls);
      this.assembly.add(this.dims);
    }
    this.dims.visible = true;
    const val = values || { x: this.size.x, y: this.size.y, z: this.size.z };
    this.dimLabels = [
      { key: 'dim-x', pos: new THREE.Vector3((x0 + x1) / 2, y0 - o * 1.6, z0), text: `X ${val.x.toFixed(1)} mm` },
      { key: 'dim-y', pos: new THREE.Vector3(x1 + o * 1.6, (y0 + y1) / 2, z0), text: `Y ${val.y.toFixed(1)} mm` },
      { key: 'dim-z', pos: new THREE.Vector3(x1 + o * 1.3, y0 - o * 1.3, (z0 + z1) / 2), text: `Z ${val.z.toFixed(1)} mm` },
    ];
  }

  dimWorld(pos: THREE.Vector3, out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(pos).applyMatrix4(this.assembly.matrixWorld);
  }

  dispose(): void {
    this.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
    });
    for (const p of this.parts) {
      p.holo.dispose(); p.line.dispose(); p.lineHidden.dispose(); p.xray?.dispose(); p.solid?.dispose(); p.wire?.dispose();
    }
    this.depthMat.dispose();
    this.root.removeFromParent();
  }
}
