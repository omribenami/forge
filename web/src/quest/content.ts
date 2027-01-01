import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { api } from '../net/api';
import { store } from '../store';
import type { Model, PlaygroundRef, PlaygroundScene, PlaygroundTransform, GcodeLayer, GcodeFile, Vec3 } from '../types';
import { modelParts } from '../viewer/model';
import { buildPrimitive, REF_PALETTE } from '../viewer/refs';
import { HOLO_TINTS } from '../viewer/shared';
import { ToolpathView } from '../viewer/toolpath';
import { styles, type Style } from './hologram';
import { DESK_Y } from './desk';
import { Piece, transform } from './manipulation';

export const stages = ['Model', 'Playground', 'Plate', 'Sliced', 'Live'] as const;
export type Stage = typeof stages[number];
export const grips = ['Part', 'Model', 'Group', 'All'] as const;
const upright = new T.Matrix4().makeRotationX(-Math.PI / 2);
const V = T.Vector3;
// Feature edges and scans are cosmetic: skip them for scenes that would stall the headset.
const EDGE_BUDGET = 150000;

/** One entry of Forge's Playground scene. `pose` is where its geometry was baked: printer mm, Z up. */
export interface Owner {
  id: string; modelId?: string; ref?: PlaygroundRef; pose: PlaygroundTransform; center: T.Vector3; saved: boolean; title?: string;
  /** Every part of the design, also those thrown off the bench. */
  design?: { id: string; name: string }[];
}
/** Forge's id of the part a piece shows. */
export const partId = (p: Piece) => p.key.split('/').pop()!;

const still = (): PlaygroundTransform => ({ position: [0,0,0], rotation: [0,0,0], scale: 1, visible: true });
function matrixOf(t: PlaygroundTransform) {
  const q = new T.Quaternion().setFromEuler(new T.Euler(...t.rotation.map(T.MathUtils.degToRad) as [number,number,number]));
  return new T.Matrix4().compose(new V(...t.position), q, new V().setScalar(t.scale));
}
function transformOf(m: T.Matrix4): PlaygroundTransform {
  const p = new V(), q = new T.Quaternion(), s = new V();
  m.decompose(p, q, s);
  const e = new T.Euler().setFromQuaternion(q);
  const round = (v: number[]) => v.map(n => +n.toFixed(3) + 0) as Vec3;
  return { position: round(p.toArray()), rotation: round([e.x, e.y, e.z].map(T.MathUtils.radToDeg)), scale: +s.x.toFixed(5), visible: true };
}

function meshes(root: T.Object3D) {
  root.updateMatrixWorld(true);
  const list: T.Mesh[] = [];
  root.traverse(o => { if (o instanceof T.Mesh) list.push(o); });
  return list;
}

export async function loadParts(id: string, ref?: { id: string; label?: string | null; color?: string | null }, t = still()) {
  const path = '/api/models/' + encodeURIComponent(id);
  const model = await api.get<Model>(path);
  const buffer = await api.binary(model.glb_url || path + '/glb');
  const { scene } = await new GLTFLoader().parseAsync(buffer, '');
  const matrix = upright.clone().multiply(matrixOf(t));
  const center = new T.Box3().setFromObject(scene, true).getCenter(new V());
  if (ref) matrix.multiply(new T.Matrix4().makeTranslation(-center.x, -center.y, -center.z));
  const triangles = meshes(scene).reduce((n, m) => n + (m.geometry.index || m.geometry.attributes.position).count / 3, 0);
  const design: Owner['design'] = [];
  const parts = await Promise.all(modelParts(scene, model, meshes(scene)).flatMap(({ object, info }, i) => {
    const list = meshes(object);
    if (!list.length) return [];
    const name = info.name || info.id;
    design.push({ id: info.id, name });
    const part = new Piece(ref ? ref.id + '/' + info.id : info.id,
      ref ? (ref.label || model.title) + ' · ' + name : name,
      ref?.color || info.color || HOLO_TINTS[i % HOLO_TINTS.length], model.id);
    part.owner = ref?.id || 'base';
    return [part.buildAway(list, matrix, triangles < EDGE_BUDGET)];
  }));
  if (!parts.length) throw new Error('Empty model');
  const owner: Owner = { id: ref?.id || 'base', modelId: id, pose: t, center, saved: false, title: ref?.label || model.title, design };
  return { model, parts, owner };
}

export function bounds(parts: Piece[]) {
  const box = new T.Box3();
  for (const p of parts) box.union(p.box());
  return box;
}

// A large print is mostly infill, inner walls and support, hidden or dense, and too many lines for
// a standalone headset. Keep what shows from outside and thin the support. G-code line numbers in
// the layer table stay as they are, so live progress still maps exactly.
const LINE_BUDGET = 140000;
export function lighten(data: ArrayBuffer, layers: GcodeLayer[]) {
  const f = new Float32Array(data, 0, Math.floor(data.byteLength / 28) * 7), n = f.length / 7;
  const walls = new T.Box3(), a = new V();
  const count = new Array(10).fill(0);
  const type = (i: number) => T.MathUtils.clamp(Math.round(f[i * 7 + 6]), 1, 9);
  for (let i = 0; i < n; i++) {
    const t = type(i);
    count[t]++;
    if (t === 1) for (const o of [0, 3]) walls.expandByPoint(a.fromArray(f, i * 7 + o));
  }
  if (n <= LINE_BUDGET || !layers.length) return { data, layers, walls };
  const shell = count[1] + count[5] + count[7] + count[8];
  const skip = Math.max(1, Math.ceil(shell / LINE_BUDGET));             // very dense shells lose layers too
  const thin = Math.max(skip, Math.ceil(count[6] / Math.max(LINE_BUDGET - shell, LINE_BUDGET / 5)));
  const out = new Float32Array(f.length);
  let used = 0;
  const table = layers.map((layer, index) => {
    const start = used;
    for (let i = layer.seg_start, end = Math.min(n, i + layer.seg_count); i < end; i++) {
      const t = type(i);
      if (t === 6 ? index % thin : t === 2 || t === 3 || t === 4 || t === 9 || index % skip) continue;
      out.set(f.subarray(i * 7, i * 7 + 7), used++ * 7);
    }
    return { ...layer, seg_start: start, seg_count: used - start };
  });
  return used ? { data: out.slice(0, used * 7).buffer, layers: table, walls } : { data, layers, walls };
}

type Pose = [T.Vector3, T.Quaternion, T.Vector3];
type Snapshot = { parts: Piece[]; poses: Map<T.Object3D, Pose>; links: Map<Piece, Set<Piece>>; spread: Map<Piece, T.Vector3> };
const read = (o: T.Object3D): Pose => [o.position.clone(), o.quaternion.clone(), o.scale.clone()];
const write = (o: T.Object3D, [p, q, s]: Pose) => { o.position.copy(p); o.quaternion.copy(q); o.scale.copy(s); };

export class Content {
  parts: Piece[] = [];
  readonly group = new T.Group();
  /** Where the engineering scene sits in the display. Its scale is inspection zoom, never a dimension. */
  readonly view = new T.Object3D();
  readonly owners = new Map<string, Owner>();
  title = '';
  warning = '';
  path?: ToolpathView;
  modelId = '';
  selected?: Piece;
  isolated = false;
  grip: typeof grips[number] = 'Part';
  style: Style = 'Solid';
  dirty = false;
  /** The Forge scene this layout was built from. */
  known?: PlaygroundScene;
  spread = new Map<Piece, T.Vector3>();
  /** Physics is only pausing: hands take hold of complete models, as they do while it runs. */
  whole = false;
  /** The user said what a hand picks up. */
  chosen = false;
  private undone: Snapshot[] = [];
  private done: Snapshot[] = [];
  private glide?: { from: Map<T.Object3D, Pose>; to: Map<T.Object3D, Pose>; t: number };
  private dying: { part: Piece; speed: T.Vector3; t: number }[] = [];
  private everything = new Set<Piece>();
  private age = 0;
  private count = 0;

  constructor(readonly stage: Stage) {}

  get editable() { return this.stage === 'Model' || this.stage === 'Playground'; }

  adopt(parts: Piece[], owner?: Owner) {
    if (owner) this.owners.set(owner.id, owner);
    for (const [i, p] of parts.entries()) {
      this.everything.add(p);
      this.parts.push(p);
      this.group.add(p);
      p.paint.set(this.style);
      p.userData.born = this.age + Math.min(.6, i * .07);
      p.paint.uniforms.uReveal.value = 0;
    }
  }

  /** `only`: the parts of the model to show, when some were left out. */
  async load(modelId: string, gcodeId?: string, only?: string[]) {
    let pg: PlaygroundScene | null = null;
    if (this.stage === 'Playground') {
      pg = (await api.get<{ scene: PlaygroundScene }>('/api/playground')).scene;
      this.known = pg;
      this.grip = 'Model';
    }
    this.modelId = pg?.model_id || (pg?.refs.length ? '' : modelId);
    if (this.stage === 'Sliced' || this.stage === 'Live') {
      await this.loadPath(modelId, gcodeId);
    } else {
      if (!this.modelId && !pg?.refs.length) throw new Error('Choose a model in Library');
      if (this.modelId && pg?.model_transform?.visible !== false) {
        const { model, parts, owner } = await loadParts(this.modelId, undefined, pg?.model_transform);
        owner.saved = !!pg?.model_id;
        this.adopt(only ? parts.filter(p => only.includes(partId(p)) || (p.dispose(), false)) : parts, owner);
        this.title = model.title;
      }
      if (pg) {
        this.title = pg.name || this.title || 'Playground';
        for (const [i, ref] of pg.refs.entries()) {
          if (ref.visible === false) continue;
          const color = ref.color || REF_PALETTE[i % REF_PALETTE.length];
          if (ref.shape === 'model' && ref.model_id) {
            try {
              const { parts, owner } = await loadParts(ref.model_id, { ...ref, color }, ref);
              this.adopt(parts, { ...owner, ref, saved: true });
            } catch { this.warning = 'Could not load ' + (ref.label || ref.model_id); }
          } else {
            const part = new Piece(ref.id, ref.label || ref.shape, color);
            part.owner = ref.id;
            this.adopt([part.build(meshes(buildPrimitive(ref, new T.MeshBasicMaterial())), upright.clone().multiply(matrixOf(ref)), true)],
              { id: ref.id, ref, pose: ref, center: new V(), saved: true, title: ref.label || ref.shape });
          }
        }
      }
      if (!this.parts.length) this.warning = 'Playground is empty  /  Open Library to bring a model in';
      if (this.stage === 'Plate') {
        const box = bounds(this.parts);
        const bed = store.printer.value?.bed;
        if (!bed) throw new Error('Bed dimensions unavailable');
        const size = box.getSize(new V()).multiplyScalar(1000);
        const fits = size.x <= bed.x && size.z <= bed.y && size.y <= bed.z;
        this.warning = bed.x + ' × ' + bed.y + ' mm  /  ' + (fits ? 'Within bed limits' : 'Outside bed limits');
        const plate = new Piece('plate', 'Build plate', '#15405a');
        const base = box.getCenter(new V()).multiplyScalar(1000);
        base.y = box.min.y * 1000 - 1;
        const m = new T.Mesh(new T.BoxGeometry(bed.x, 2, bed.y));
        this.adopt([plate.build([m], new T.Matrix4().makeTranslation(base.x, base.y, base.z), true)]);
        // The printer's real build volume, as light.
        const volume = new T.LineSegments(new T.EdgesGeometry(new T.BoxGeometry(bed.x, bed.z, bed.y).translate(0, bed.z / 2 + 1, 0)),
          new T.LineBasicMaterial({ color: 0x3fc8f0, transparent: true, opacity: .4 }));
        volume.scale.setScalar(.001);
        plate.add(volume);
        this.grip = 'All';
      }
    }
    this.selected = this.parts[0];
    this.frameAll();
  }

  private async loadPath(modelId: string, gcodeId?: string) {
    const job = store.job.value;
    const live = this.stage === 'Live';
    if (!live && !gcodeId && !store.gcodes.value.some(g => g.model_id === modelId))
      store.gcodes.set(await api.get<GcodeFile[]>('/api/gcode'));
    const id = live ? job?.gcode_id : gcodeId || store.gcodes.value.find(g => g.model_id === modelId)?.id;
    if (!id || (live && (!job || ['done', 'cancelled', 'failed'].includes(job.state))))
      throw new Error(live ? 'No active print' : 'No slice for this model yet');
    const url = '/api/gcode/' + encodeURIComponent(id);
    const [meta, layers, data] = await Promise.all([
      api.get<GcodeFile>(url), api.get<GcodeLayer[]>(url + '/layers').catch(() => []),
      api.binary(url + '/toolpath.bin'),
    ]);
    if (data.byteLength < 28) throw new Error('Empty toolpath');
    const light = lighten(data, layers);
    const path = this.path = new ToolpathView(light.data, light.layers, meta);
    this.title = meta.name;
    this.modelId = meta.model_id || modelId;
    const part = new Piece(id, meta.name, '#ffffff');
    const box = path.bounds.clone().applyMatrix4(upright);
    const center = box.getCenter(new V());
    part.bounds.setFromCenterAndSize(new V(), box.getSize(new V()).multiplyScalar(.001));
    path.root.scale.setScalar(.001);
    path.root.position.copy(center).multiplyScalar(-.001);
    // Keep the HUD's transient scan planes out of this scene.
    const lines = path.root.children.filter(o => o instanceof T.LineSegments);
    for (const child of lines) (child.material as T.ShaderMaterial).uniforms.uClipY = { value: 1e5 };
    // Half a million unprinted segments glare in a headset and cost most of the frame.
    // The model itself, as an X-ray, shows what is still to come.
    path.root.remove(lines[1]);
    part.add(path.root);
    this.adopt([part]);
    this.grip = 'All';
    if (live && meta.model_id) try {
      const only = meta.settings?.parts as string[] | undefined;
      const parts = (await loadParts(meta.model_id)).parts.filter(p => !only || only.includes(partId(p)) || (p.dispose(), false));
      // Support and brim reach past the model, so line it up with the outer walls.
      const walls = light.walls.clone().applyMatrix4(upright), whole = new T.Box3();
      for (const p of parts) whole.union(new T.Box3().copy(p.bounds).translate(p.home));
      const off = whole.getSize(new V()).multiplyScalar(1000).sub(walls.getSize(new V()));
      if (Math.max(...off.toArray().map(Math.abs)) < 2) {
        const shift = walls.getCenter(new V()).sub(center).multiplyScalar(.001).sub(whole.getCenter(new V()));
        for (const p of parts) {
          p.position.copy(p.home).add(shift);
          p.paint.set('X-ray');
          this.everything.add(p);
          part.add(p);
        }
      } else for (const p of parts) p.dispose();
    } catch { /* The printed path stands on its own. */ }
  }

  // ------------------------------------------------------------------ motion
  private all(): T.Object3D[] { return [this.view, ...this.parts]; }
  /** Target pose while gliding, else the present one. */
  target(o: T.Object3D): T.Object3D | { position: T.Vector3; quaternion: T.Quaternion; scale: T.Vector3 } {
    const p = this.glide?.to.get(o);
    return p ? { position: p[0], quaternion: p[1], scale: p[2] } : o;
  }
  settle() {
    if (!this.glide) return;
    for (const [o, pose] of this.glide.to) write(o, pose);
    this.glide = undefined;
  }
  /** Run an instant edit, then play it as a smooth move. */
  animate(edit: () => void) {
    this.settle();
    const from = new Map(this.all().map(o => [o, read(o)]));
    edit();
    const to = new Map(this.all().map(o => [o, read(o)]));
    for (const [o, pose] of from) write(o, pose);
    this.glide = { from, to, t: 0 };
  }

  tick(dt: number) {
    this.age += dt;
    for (const p of this.parts) {
      const u = p.paint.uniforms.uReveal, t = (this.age - p.userData.born) / 1.1;
      u.value = t >= 1 ? 1.2 : Math.max(0, t) * 1.12;
    }
    const g = this.glide;
    if (g) {
      g.t = Math.min(1, g.t + dt / .45);
      const k = 1 - Math.pow(1 - g.t, 3);
      for (const [o, to] of g.to) {
        const from = g.from.get(o) || to;
        o.position.lerpVectors(from[0], to[0], k);
        o.quaternion.slerpQuaternions(from[1], to[1], k);
        o.scale.lerpVectors(from[2], to[2], k);
      }
      if (g.t === 1) this.glide = undefined;
    }
    this.dying = this.dying.filter(d => {
      d.t += dt / .7;
      d.part.position.addScaledVector(d.speed, dt);
      d.part.rotateY(dt * 5);
      d.part.scale.multiplyScalar(Math.exp(-dt * 2.2));
      d.part.paint.uniforms.uDissolve.value = d.t;
      if (d.t < 1) return true;
      d.part.removeFromParent();
      return false;
    });
  }

  // ------------------------------------------------------------------ history
  private snapshot(): Snapshot {
    this.settle();
    return { parts: [...this.parts], poses: new Map(this.all().map(o => [o, read(o)])),
      links: new Map(this.parts.map(p => [p, new Set(p.links)])), spread: new Map(this.spread) };
  }
  checkpoint() {
    this.done.push(this.snapshot());
    if (this.done.length > 40) this.done.shift();
    this.undone = [];
    if (this.editable) this.dirty = true;
  }
  /** Drop the last checkpoint: nothing happened after all. */
  forget() { this.done.pop(); }
  undo(back = true) {
    const [from, to] = back ? [this.done, this.undone] : [this.undone, this.done];
    const s = from.pop();
    if (!s) return false;
    to.push(this.snapshot());
    for (const p of this.parts) if (!s.parts.includes(p)) p.removeFromParent();
    this.dying = this.dying.filter(d => !s.parts.includes(d.part));
    const restored = s.parts.filter(p => !this.parts.includes(p));
    for (const p of restored) {
      p.paint.uniforms.uDissolve.value = 0;
      write(p, s.poses.get(p)!);
      p.userData.born = this.age;
      this.group.add(p);
    }
    this.parts = [...s.parts];
    this.spread = new Map(s.spread);
    // Members of one group share one Set again.
    const groups = new Map<Piece, Set<Piece>>();
    for (const [p, set] of s.links) {
      const first = set.values().next().value!;
      if (!groups.has(first)) groups.set(first, new Set(set));
      p.links = groups.get(first)!;
    }
    this.animate(() => { for (const o of this.all()) { const pose = s.poses.get(o); if (pose) write(o, pose); } });
    // What came back is what the user is looking for.
    this.focus(restored[0] || (this.selected && this.parts.includes(this.selected) ? this.selected : this.parts[0]));
    if (this.editable) this.dirty = true;
    return true;
  }

  // ------------------------------------------------------------------ selection
  /** Name of the model a piece came with. */
  label(p: Piece) { return this.owners.get(p.owner)?.title || p.name; }
  family(p: Piece) { return this.parts.filter(q => q.owner === p.owner); }
  /** What a hand picks up when it closes on this piece. */
  grabSet(p: Piece): Set<T.Object3D> {
    if (this.grip === 'All' || this.path) return new Set(this.all());
    const seeds = this.grip === 'Model' || (this.whole && this.grip === 'Part') ? this.family(p) : [p];
    // Attached pieces come off one at a time. Group carries everything that is attached.
    return new Set((this.grip === 'Group' ? [...p.links].flatMap(q => this.family(q)) : seeds).filter(q => !q.frozen));
  }
  focus(p?: Piece, isolate = false) {
    this.selected = p;
    this.isolated = isolate;
    const keep = isolate && p ? new Set(this.grip === 'Model' ? this.family(p) : [p]) : null;
    for (const part of this.parts) part.visible = !keep || keep.has(part);
  }
  restyle(style: Style = styles[(styles.indexOf(this.style) + 1) % styles.length]) {
    this.style = style;
    for (const p of this.parts) p.paint.set(this.style);
  }

  // ------------------------------------------------------------------ edits
  /** Everything these pieces are attached to, apart from themselves. */
  attached(parts: Piece[]) { return [...new Set(parts.flatMap(p => [...p.links]))].filter(p => !parts.includes(p)); }
  /** Take pieces off what they were attached to. They stay attached to each other. */
  separate(parts: Piece[]) {
    for (const links of new Set(parts.map(p => p.links))) {
      const mine = new Set([...links].filter(p => parts.includes(p))), rest = new Set([...links].filter(p => !parts.includes(p)));
      for (const p of mine) p.links = mine;
      for (const p of rest) p.links = rest;
    }
  }
  unlink(parts = this.parts) {
    for (const p of parts) {
      for (const q of p.links) if (q !== p) { q.links = new Set(q.links); q.links.delete(p); }
      p.links = new Set([p]);
    }
  }

  /** Throw pieces away. They burn up along `speed` and can be undone. */
  discard(parts: Piece[], speed = new T.Vector3(0, -.25, 0)) {
    this.settle();
    this.unlink(parts);
    this.parts = this.parts.filter(p => !parts.includes(p));
    for (const p of parts) { this.spread.delete(p); this.dying.push({ part: p, speed: speed.clone(), t: 0 }); }
    this.focus(this.parts[0]);
  }

  duplicate(p: Piece) {
    this.settle();
    const source = this.owners.get(p.owner);
    const whole = this.grip === 'Model' && source;
    const id = 'q' + Date.now().toString(36) + ++this.count;
    const parts = (whole ? this.family(p) : [p]).map(q => {
      const copy = q.twin(id + '/' + q.key.split('/').pop());
      copy.owner = whole ? id : q.owner;
      return copy;
    });
    if (whole) {
      // References rotate about their own centre, the primary about its origin.
      const pose = source.id === 'base'
        ? transformOf(matrixOf(source.pose).multiply(new T.Matrix4().makeTranslation(source.center.x, source.center.y, source.center.z)))
        : source.pose;
      this.owners.set(id, { ...source, id, pose, saved: false, ref: source.ref && { ...source.ref, id } });
    }
    const shift = bounds(parts).getSize(new V()).x + .02;
    this.adopt(parts);
    if (whole) this.owners.get(id)!.saved = false;
    this.animate(() => { for (const q of parts) q.position.x += shift; });
    this.focus(parts[0]);
  }

  private gather() {
    const { quaternion: q, scale: s } = this.view;
    for (const [p, offset] of this.spread) p.position.sub(offset.clone().multiplyScalar(s.x).applyQuaternion(q));
    this.spread.clear();
  }
  explode(on: boolean) {
    this.animate(() => {
      const { quaternion: q, scale: s } = this.view;
      this.gather();
      if (!on) return;
      const box = bounds(this.parts), center = box.getCenter(new V()), size = box.getSize(new V()).length();
      for (const [i, p] of this.parts.entries()) {
        const dir = p.position.clone().sub(center);
        // Separate concentric parts too.
        if (dir.length() < size * .02) dir.set(Math.cos(i * 2.4), Math.sin(i * 2.4), 0);
        dir.normalize().multiplyScalar(size * .35);
        p.position.add(dir);
        this.spread.set(p, dir.clone().applyQuaternion(q.clone().invert()).divideScalar(s.x));
      }
    });
  }

  /** Parts of a model that were pulled away go back to where they belong in it, which is where its largest part is now.
   *  Returns how many had to move. */
  assemble(parts = this.parts) {
    let n = 0;
    this.animate(() => {
      this.gather();
      for (const id of new Set(parts.map(p => p.owner))) {
        // A copy of a single part is not part of the design.
        const names = new Set<string>(), own = this.parts.filter(p => { const k = p.key.split('/').pop()!; return p.owner === id && !names.has(k) && !!names.add(k); }), volume = (p: Piece) => { const s = p.bounds.getSize(new V()); return s.x * s.y * s.z; };
        const [main, ...rest] = own.sort((a, b) => +b.frozen - +a.frozen || volume(b) - volume(a));
        main.updateMatrix();
        const frame = main.matrix.clone().multiply(new T.Matrix4().makeTranslation(-main.home.x, -main.home.y, -main.home.z));
        for (const p of rest) {
          if (p.frozen) continue;
          const to: Pose = [new V(), new T.Quaternion(), new V()];
          frame.clone().multiply(new T.Matrix4().makeTranslation(p.home.x, p.home.y, p.home.z)).decompose(...to);
          if (to[0].distanceTo(p.position) < 1e-5 * this.view.scale.x && to[1].angleTo(p.quaternion) < 1e-3 && Math.abs(to[2].x / p.scale.x - 1) < 1e-4) continue;
          if ([...p.links].some(q => q.owner !== id)) this.separate([p]);
          write(p, to);
          n++;
        }
      }
    });
    return n;
  }

  /** Back to the loaded layout. */
  reset() {
    this.unlink();
    this.spread.clear();
    this.focus(this.selected);
    this.animate(() => {
      write(this.view, [new V(), new T.Quaternion(), new V(1,1,1)]);
      for (const p of this.parts) write(p, [p.home.clone(), new T.Quaternion(), new V(1,1,1)]);
      this.frameAll();
    });
  }

  /** One metre is 1,000 Forge millimetres again. The arrangement stays. */
  actual() {
    this.animate(() => {
      const view = this.view.scale.x;
      for (const p of this.parts) p.scale.setScalar(view);
      transform(this.all(), new V().copy(bounds(this.parts).getCenter(new V())), new V(), undefined, 1 / view);
      this.view.scale.setScalar(1);
      for (const p of this.parts) p.scale.setScalar(1);
      this.stand();
    });
  }

  /** Everything in view. `keep`: only move it to the middle, at the size it has. */
  fit(keep = false) {
    const box = bounds(this.parts.filter(p => p.visible));
    if (box.isEmpty()) return;
    transform(this.all(), box.getCenter(new V()), new V(), undefined, keep ? 1 : .34 / Math.max(.00001, box.getSize(new V()).length()));
    this.stand();
  }
  /** Set it down on the work surface, where the user works. */
  private stand() {
    const box = bounds(this.parts.filter(p => p.visible));
    if (!box.isEmpty()) transform(this.all(), new V(), new V(0, DESK_Y - box.min.y, 0));
  }
  /** How large things may be shown, corner to corner: a larger work surface has room for more. */
  static reach = .5;
  /** What the workshop chooses by itself: life-size, or smaller when that would not fit in front of the user. Only `fit` enlarges. */
  frameAll() {
    const { reach } = Content;
    const size = bounds(this.parts.filter(p => p.visible)).getSize(new V()).length() / this.view.scale.x;
    this.fit();
    if (this.editable && size > 0) { transform(this.all(), new V(), new V(), undefined, Math.min(1, reach / size) / this.view.scale.x); this.stand(); }
  }

  // ------------------------------------------------------------------ Forge
  /** A piece's design-space motion since loading, in printer mm. */
  private motion(p: Piece) {
    this.view.updateMatrix();
    p.updateMatrix();
    const metres = this.view.matrix.clone().invert().multiply(p.matrix)
      .multiply(new T.Matrix4().makeTranslation(-p.home.x, -p.home.y, -p.home.z));
    const toMetres = new T.Matrix4().makeScale(.001, .001, .001).multiply(upright);
    return toMetres.clone().invert().multiply(metres).multiply(toMetres);
  }

  /** The layout in Forge's own terms. `loose` names models whose parts were moved apart: Forge
   *  stores one transform per model, so those keep their previous placement. */
  layout() {
    const loose: string[] = [], poses = new Map<string, PlaygroundTransform>();
    for (const o of this.owners.values()) {
      const parts = this.parts.filter(p => p.owner === o.id);
      if (!parts.length) continue;
      const m = this.motion(parts[0]);
      const rigid = parts.every(p => {
        const n = this.motion(p);
        return [new V(), new V(100,0,0), new V(0,100,0), new V(0,0,100)].every(v =>
          v.clone().applyMatrix4(m).distanceTo(v.clone().applyMatrix4(n)) < .05);
      });
      if (!rigid) { loose.push(this.label(parts[0])); if (o.saved) continue; }
      const moved = m.elements.some((x, i) => Math.abs(x - (i % 5 ? 0 : 1)) > (i > 11 ? 1e-3 : 1e-5));
      poses.set(o.id, moved ? transformOf(m.multiply(matrixOf(o.pose))) : { ...o.pose, visible: true });
    }
    return { loose, poses };
  }

  async save() {
    if (this.stage !== 'Playground' || !this.known) throw new Error('Open Playground to save a layout');
    if (this.spread.size) throw new Error('Assemble the exploded view before saving');
    this.settle();
    const { loose, poses } = this.layout();
    const fresh = (await api.get<{ scene: PlaygroundScene }>('/api/playground')).scene;
    if (JSON.stringify(fresh) !== JSON.stringify(this.known))
      throw new Error('Scene changed on another display. Open Playground again to load it');
    const pick = ({ position, rotation, scale }: PlaygroundTransform) => ({ position, rotation, scale });
    const refs = fresh.refs.map(r => poses.has(r.id) ? { ...r, ...pick(poses.get(r.id)!) } : r);
    for (const o of this.owners.values()) {
      if (o.id === 'base' || !poses.has(o.id) || refs.some(r => r.id === o.id)) continue;
      refs.push({ shape: 'model', model_id: o.modelId, label: o.title, ...o.ref, id: o.id, visible: true, ...pick(poses.get(o.id)!) });
    }
    const base = poses.get('base');
    this.known = await api.put<PlaygroundScene>('/api/playground', {
      ...(!fresh.model_id && base ? { model_id: this.owners.get('base')!.modelId } : {}),
      ...(base ? { model_transform: base } : {}), refs,
    });
    for (const o of this.owners.values()) if (poses.has(o.id)) {
      o.saved = true;
      if (o.id !== 'base') o.ref = this.known.refs.find(r => r.id === o.id);
    }
    this.dirty = false;
    return loose;
  }

  /** Bring removals (and their undo) to Forge at once. Unsaved placement is left alone. */
  async sync() {
    if (this.stage !== 'Playground' || !this.known) return;
    for (const o of this.owners.values()) {
      if (!o.saved) continue;
      const present = this.parts.some(p => p.owner === o.id);
      const fresh = (await api.get<{ scene: PlaygroundScene }>('/api/playground')).scene;
      const foreign = JSON.stringify(fresh) !== JSON.stringify(this.known);
      let next: PlaygroundScene | undefined;
      if (o.id === 'base') {
        if ((fresh.model_transform?.visible !== false) !== present)
          next = await api.put('/api/playground', { model_transform: { ...(fresh.model_transform || still()), visible: present } });
      } else {
        const listed = fresh.refs.some(r => r.id === o.id);
        if (listed && !present) next = await api.post('/api/playground/remove', { ref_id: o.id });
        else if (!listed && present && o.ref) next = await api.put('/api/playground', { refs: [...fresh.refs, o.ref] });
      }
      // A change made elsewhere keeps `known` stale, so Save still refuses to overwrite it.
      if (next && !foreign) this.known = next;
    }
  }

  dispose() {
    this.group.removeFromParent();
    this.path?.dispose();
    for (const part of this.everything) part.dispose();
  }
}
