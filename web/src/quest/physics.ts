// Physics on the bench: what the hands pick up has weight, magnets pull, gears turn. The simulation runs in
// a worker; here its poses are shown and the hands are passed on. The layout itself is never changed.
import * as T from 'three';
import { store } from '../store';
import { MATERIALS, partPhysics } from '../physics/sim';
import type { Joint } from '../physics/joints';
import type { News, Order } from '../physics/bench-worker';
import type { Act, Built, Report, Setup, State, Thing, Turn } from '../physics/workbench';
import { bounds, type Content } from './content';
import type { Grip, Piece, Side } from './manipulation';

const V = T.Vector3, Q = T.Quaternion;
type Rig = { id: string; pieces: Piece[]; /** pose of each piece relative to its thing */ rest: T.Matrix4[]; gears: number[]; /** weighed as the real thing, not as a print */ real: boolean;
  /** pieces that move as one inside the thing */
  groups: number[][]; material: string; shape: string; extras: T.Group; seen?: State };
export type Feel = { kind: 'snap' | 'release' | 'knock'; at: T.Vector3; joules?: number };
/** Physics settings of the workshop, kept from one run to the next. */
export type World = { magnets: boolean; moving: boolean; gravity: number; materials: Map<string, string>; plate: NonNullable<Setup['plate']>; /** mm above where the ground would be */ floor: number };
/** Reading the joints of a model takes a moment, so they are remembered by its shape. */
const known = new Map<string, Joint[]>();

export class Physics {
  private worker = new Worker(new URL('../physics/bench-worker.ts', import.meta.url), { type: 'module' });
  private rigs: Rig[] = [];
  private poses: [Piece, T.Vector3, T.Quaternion, T.Vector3][];
  private decor: T.Object3D[] = [];
  private acts: Act[] = [];
  private holds = new Map<Side, { rig: Rig; piece: Piece; offset: T.Vector3 }>();
  private tips = new Map<Side, number>();
  /** design millimetres to bench metres */
  private readonly k: number;
  built?: Built;
  handN = 0;
  ready = false;
  onfeel?: (f: Feel) => void;
  onready?: () => void;
  onreport?: (r: Report) => void;
  pace = 1;
  private clamped = new Set<Piece>();
  private marks = new Map<Piece, T.Object3D>();
  private plate?: T.Object3D;
  private floor?: T.Object3D;
  private told?: Report;
  onerror?: (why: string) => void;

  constructor(readonly content: Content, private world: World) {
    content.settle();
    this.k = content.view.scale.x / 1000;
    this.poses = content.parts.map((p) => [p, p.position.clone(), p.quaternion.clone(), p.scale.clone()]);
    const owners = [...new Set(content.parts.map((p) => p.owner))], things: Thing[] = [];
    for (const id of owners) {
      const pieces = content.parts.filter((p) => p.owner === id && p.visible && p.surfaces.length);
      if (!pieces.length) continue;
      const { position, quaternion } = pieces[0], frame = new T.Matrix4().compose(position, quaternion, new V(1, 1, 1)), inverse = frame.clone().invert();
      const at = this.out(position), turn = this.outTurn(quaternion);
      const owner = content.owners.get(id), model = store.models.value.find((m) => m.id === owner?.modelId), zoom = pieces[0].scale.x / content.view.scale.x;
      const physics = partPhysics(content.known?.physics?.[id], owner?.ref);
      // Attached with the workshop's magnet, or locked: that holds here too.
      const other = pieces.flatMap((p) => [...p.links]).find((q) => q.owner !== id && owners.indexOf(q.owner) < owners.indexOf(id));
      if (other) physics.glued_to = other.owner;
      if (pieces.some((p) => p.frozen)) physics.held = true;
      const chosen = world.materials.get(id), printed = model?.analysis?.est_filament_g;
      if (chosen) physics.material = chosen;
      const plastic = MATERIALS[physics.material].strength ? MATERIALS[physics.material].density / MATERIALS.pla.density : 0;
      const rest = pieces.map((p) => { p.updateMatrix(); return inverse.clone().multiply(p.matrix); });
      const real = /controller|gamepad/i.test(owner?.title || model?.title || '') && pieces.length > 1 && !chosen;
      const shape = [owner?.modelId, zoom.toFixed(3), ...pieces.map((p, i) => p.key + ':' + rest[i].elements.map((v) => v.toFixed(4)))].join();
      things.push({ id, physics, position: at.toArray(), quaternion: turn.toArray() as Turn, joints: known.get(shape),
        // The real thing is heavier than its print: a gamepad with its batteries.
        grams: real ? 287
          : printed && plastic ? printed * zoom ** 3 * plastic : undefined,
        solids: pieces.map((p) => this.solid(p, inverse)) });
      const extras = new T.Group();
      content.group.add(extras);
      this.decor.push(extras);
      this.rigs.push({ id, pieces, gears: [], real, groups: [], material: physics.material, shape, extras, rest });
    }
    this.worker.onmessage = ({ data }: MessageEvent<News>) => {
      if ('error' in data) this.onerror?.(data.error);
      else if ('built' in data) this.show(data.built);
      else {
        this.handN = data.handN;
        this.follow(data.state);
        const hit = data.knock && this.rigs.find((r) => r.id === data.knock!.id);
        if (hit) this.onfeel?.({ kind: 'knock', at: hit.pieces[0].position, joules: data.knock!.joules });
        const { report } = data;
        if (report && (report.done !== this.told?.done || report.test !== this.told?.test || Math.floor(report.value) !== Math.floor(this.told?.value || 0))) this.onreport?.(report);
        this.told = report;
      }
    };
    this.worker.onerror = (e) => this.onerror?.(e.message || 'Physics could not start');
    const order: Order = { setup: { things, magnets: world.magnets, gravity: world.gravity, moving: world.moving, plate: world.plate, floor: world.floor } };
    this.worker.postMessage(order, things.flatMap((t) => t.solids.flatMap((s) => [s.vertices.buffer, s.indices.buffer])) as Transferable[]);
  }

  // Bench metres, Y up, and simulation millimetres, Z up.
  private out(p: T.Vector3) { return new V(p.x, -p.z, p.y).divideScalar(this.k); }
  private outTurn(q: T.Quaternion) { return new Q(q.x, -q.z, q.y, q.w); }
  private into(p: number[]) { return new V(p[0], p[2], -p[1]).multiplyScalar(this.k); }
  private intoTurn(q: Turn) { return new Q(q[0], q[2], -q[1], q[3]); }

  private solid(p: Piece, inverse: T.Matrix4) {
    const list = p.surfaces.map(({ mesh }) => {
      p.updateMatrix(); mesh.updateMatrix();
      return { mesh, m: inverse.clone().multiply(p.matrix).multiply(mesh.matrix) };
    });
    const count = list.reduce((n, { mesh }) => n + mesh.geometry.attributes.position.count, 0);
    const vertices = new Float32Array(count * 3), v = new V(), indices: Uint32Array[] = [];
    let at = 0;
    for (const { mesh, m } of list) {
      const from = mesh.geometry.attributes.position, base = at;
      for (let i = 0; i < from.count; i++, at++) {
        v.fromBufferAttribute(from, i).applyMatrix4(m).divideScalar(this.k);
        vertices[at * 3] = v.x; vertices[at * 3 + 1] = -v.z; vertices[at * 3 + 2] = v.y;
      }
      indices.push(Uint32Array.from(mesh.geometry.index!.array, (i) => i + base));
    }
    const all = new Uint32Array(indices.reduce((n, a) => n + a.length, 0));
    indices.reduce((n, a) => { all.set(a, n); return n + a.length; }, 0);
    return { vertices, indices: all };
  }

  /** Magnets in their pockets, the steel above, and the level things fall to. */
  private show(built: Built) {
    this.built = built;
    const steel = new T.MeshBasicMaterial({ color: 0x9fb8c6, transparent: true, opacity: .22, depthWrite: false, side: T.DoubleSide });
    const shiny = new T.MeshBasicMaterial({ color: 0xffbd65, transparent: true, opacity: .85, depthTest: false });
    const box = (size: number[], paint: T.Material, round = false) => {
      const [w, l, t] = size.map((v) => v * this.k), geo = round ? new T.CylinderGeometry(w / 2, w / 2, t, 32) : new T.BoxGeometry(w, t, l);
      const mesh = new T.Mesh(geo, paint);
      mesh.add(new T.LineSegments(new T.EdgesGeometry(geo, 40), new T.LineBasicMaterial({ color: (paint as T.MeshBasicMaterial).color, transparent: true, opacity: .8 })));
      return mesh;
    };
    for (const m of built.magnets) {
      const mesh = box(m.size, shiny, m.round);
      mesh.position.copy(this.into(m.position));
      mesh.quaternion.copy(this.intoTurn(m.quaternion));
      mesh.renderOrder = 5;
      mesh.userData.rest = new T.Matrix4().compose(mesh.position, mesh.quaternion, new V(1, 1, 1));
      mesh.userData.group = m.group;
      this.rigs.find((r) => r.id === m.id)?.extras.add(mesh);
    }
    if (built.plate) {
      const mesh = box(built.plate.size, steel);
      mesh.position.copy(this.into(built.plate.position));
      mesh.quaternion.copy(this.intoTurn(built.plate.quaternion));
      this.content.group.add(mesh);
      this.decor.push(this.plate = mesh);
    }
    const all = bounds(this.content.parts), mid = all.getCenter(new V()), floor = new T.Group();
    for (const r of [.06, .13, .2]) floor.add(new T.Mesh(new T.RingGeometry(r - .0008, r, 72).rotateX(-Math.PI / 2),
      new T.MeshBasicMaterial({ color: 0x59d8ff, transparent: true, opacity: .35, depthWrite: false, side: T.DoubleSide })));
    floor.position.set(mid.x, built.floor * this.k, mid.z);
    this.content.group.add(floor);
    this.decor.push(this.floor = floor);
    for (const g of built.gears) this.rigs.find((r) => r.id === g.id)!.gears = g.pieces;
    for (const r of this.rigs) r.groups = built.links.find((l) => l.id === r.id)?.groups || r.gears.map((i) => [i]);
    for (const { id, joints } of built.joints) known.set(this.rigs.find((r) => r.id === id)!.shape, joints);
    this.ready = true;
    this.onready?.();
  }

  private follow(states: State[]) {
    for (const s of states) {
      const rig = this.rigs.find((r) => r.id === s.id);
      if (!rig) continue;
      const frame = new T.Matrix4().compose(this.into(s.position), this.intoTurn(s.quaternion), new V(1, 1, 1));
      rig.extras.position.copy(this.into(s.position));
      rig.extras.quaternion.copy(this.intoTurn(s.quaternion));
      const inner = s.inner?.map((g) => {
        const turn = new T.Matrix4().fromArray(g), q = new Q().setFromRotationMatrix(turn), at = new V().setFromMatrixPosition(turn);
        return new T.Matrix4().compose(this.into(at.toArray()), this.intoTurn(q.toArray() as Turn), new V(1, 1, 1));
      });
      rig.pieces.forEach((p, i) => {
        const m = frame.clone(), g = inner?.[s.loose ? i : rig.groups.findIndex((o) => o.includes(i))];
        if (g) m.multiply(g);
        m.multiply(rig.rest[i]).decompose(p.position, p.quaternion, new V());
      });
      if (inner && !rig.gears.length && !s.loose) for (const m of rig.extras.children)
        inner[m.userData.group].clone().multiply(m.userData.rest).decompose(m.position, m.quaternion, m.scale);
      if (rig.seen && rig.seen.holding !== s.holding) this.onfeel?.({ kind: s.holding ? 'snap' : 'release', at: this.magnetsOf(rig) });
      rig.seen = s;
    }
  }
  private magnetsOf(rig: Rig) {
    const at = new V(), { children } = rig.extras;
    for (const m of children) at.add(m.position);
    return children.length ? at.divideScalar(children.length).applyQuaternion(rig.extras.quaternion).add(rig.extras.position) : rig.pieces[0].position.clone();
  }

  // ------------------------------------------------------------------ hands
  /** What a hand closing on this piece takes hold of: one gear, or the whole model. */
  part(piece: Piece): Piece[] {
    const rig = this.rigs.find((r) => r.pieces.includes(piece));
    if (!rig) return [];
    const i = rig.pieces.indexOf(piece), group = rig.groups.find((g) => g.includes(i));
    return group ? group.map((k) => rig.pieces[k]) : rig.pieces.filter((_, k) => !rig.gears.includes(k));
  }
  hasGears(piece: Piece) { return !!this.rigs.find((r) => r.pieces.includes(piece))?.gears.length; }
  isGear(piece: Piece) { return this.rigs.some((r) => r.gears.includes(r.pieces.indexOf(piece))); }
  grab(side: Side, piece: Piece, surface: T.Vector3, grip: Grip) {
    const rig = this.rigs.find((r) => r.pieces.includes(piece));
    if (!rig || !this.ready || rig.seen?.loose) return false;
    // At arm's length the hand drives the point it aimed at.
    const point = surface.distanceTo(grip.point) > .035 || this.isGear(piece) ? surface : grip.point;
    this.holds.set(side, { rig, piece, offset: point.clone().sub(grip.point) });
    this.acts.push({ do: 'grab', hand: side, id: rig.id, piece: rig.pieces.indexOf(piece), point: this.out(point).toArray(), turn: this.outTurn(grip.wrist).toArray() as Turn });
    return true;
  }
  move(side: Side, grip: Grip) {
    const h = this.holds.get(side);
    if (h) this.acts.push({ do: 'move', hand: side, point: this.out(grip.point.clone().add(h.offset)).toArray(), turn: this.outTurn(grip.wrist).toArray() as Turn });
  }
  release(side: Side) { if (this.holds.delete(side)) this.acts.push({ do: 'release', hand: side }); }
  /** An open hand brushes past: its fingertip can flick a gear. */
  touch(side: Side, tip: T.Vector3 | undefined, now: number) {
    const was = this.tips.get(side);
    if (!tip) { if (was !== undefined) { this.tips.delete(side); this.acts.push({ do: 'touch', hand: side, point: null, seconds: 0 }); } return; }
    this.tips.set(side, now);
    this.acts.push({ do: 'touch', hand: side, point: this.out(tip).toArray(), seconds: was === undefined ? 1 / 72 : (now - was) / 1000 });
  }
  held(side: Side) { return this.holds.get(side)?.piece; }
  /** Once a frame, after the hands. */
  flush() {
    // What is asked for while the models are being prepared waits for them.
    if (!this.ready) { this.acts = this.acts.filter((a) => a.do !== 'touch'); return; }
    if (this.acts.length) this.worker.postMessage({ act: this.acts } satisfies Order);
    this.acts = [];
  }
  restart() { this.holds.clear(); this.steel(true); this.acts.push({ do: 'reset' }); }
  private steel(on: boolean) { if (this.plate) this.plate.visible = on; }

  // ------------------------------------------------------------------ settings and tests
  setGravity(g: number) { this.acts.push({ do: 'gravity', g }); }
  /** Raise or lower the ground, mm. It stops at the lowest part. */
  moveFloor(by: number) {
    const { built, world } = this;
    if (!built) { world.floor += by; return; }
    built.floor = Math.min(built.low, built.floor + by);
    world.floor = built.floor - built.base;
    if (this.floor) this.floor.position.y = built.floor * this.k;
    this.acts.push({ do: 'floor', mm: built.floor });
  }
  setPace(pace: number) { this.pace = pace; this.acts.push({ do: 'pace', pace }); }
  private mark(piece: Piece) { return this.part(piece)[0] || piece; }
  isClamped(piece?: Piece) { return !!piece && this.clamped.has(this.mark(piece)); }
  clamp(piece: Piece, on = !this.isClamped(piece)) {
    const rig = this.rigs.find((r) => r.pieces.includes(piece)), mark = this.mark(piece);
    if (!rig) return;
    if (on) this.clamped.add(mark); else this.clamped.delete(mark);
    // An amber cage shows what stands still.
    for (const p of this.part(piece)) {
      let cage = this.marks.get(p);
      if (on && !cage) {
        const box = p.bounds.getSize(new V()), geo = new T.BoxGeometry(box.x, box.y, box.z);
        cage = new T.LineSegments(new T.EdgesGeometry(geo), new T.LineBasicMaterial({ color: 0xffbd65, transparent: true, opacity: .9, depthTest: false }));
        cage.add(new T.Mesh(geo, new T.MeshBasicMaterial({ color: 0xffbd65, transparent: true, opacity: .2, depthWrite: false, depthTest: false })));
        cage.position.copy(p.bounds.getCenter(new V()));
        cage.scale.setScalar(1.02);
        cage.renderOrder = 6;
        p.add(cage);
        this.marks.set(p, cage);
        this.decor.push(cage);
      }
      if (cage) cage.visible = on;
    }
    this.acts.push({ do: 'clamp', id: rig.id, piece: rig.pieces.indexOf(piece), on });
  }
  /** Everything as designed, but `mm` higher, and let go. */
  drop(mm: number) { this.holds.clear(); this.told = undefined; this.steel(false); this.acts.push({ do: 'drop', mm }); }
  /** Harder and harder until it lets go. */
  pull(piece: Piece) {
    const rig = this.rigs.find((r) => r.pieces.includes(piece));
    if (!rig) return;
    this.holds.clear(); this.told = undefined;
    this.acts.push({ do: 'pull', id: rig.id, piece: rig.pieces.indexOf(piece) });
  }
  /** Lean the ground until something slides or tips. */
  tilt() { this.holds.clear(); this.told = undefined; this.steel(true); this.acts.push({ do: 'tilt' }); }
  material(piece?: Piece) { return this.rigs.find((r) => piece && r.pieces.includes(piece))?.material; }

  get spinning() { return this.rigs.some((r) => Math.abs(r.seen?.rpm || 0) > 3); }
  /** In words, for Omarchy: what everything is made of, and what holds, is clamped or came apart. */
  summary(): string {
    if (!this.ready) return 'Physics is being prepared.';
    const { built, world } = this, title = (r: Rig) => this.content.owners.get(r.id)?.title || r.id;
    return 'Physics is on. ' + this.rigs.map((r) => {
      const n = built!.magnets.filter((m) => m.id === r.id).length, clamped = [...this.clamped].filter((p) => r.pieces.includes(p)), [middle, ...rest] = r.gears.map((i) => r.pieces[i]);
      return `"${title(r)}": ${r.real ? 'weighed as the real thing' : MATERIALS[r.material].label}, ${(r.seen?.grams || 0).toFixed(0)} g` + (n ? `, ${n} magnets were put into its empty pockets${r.seen?.holding ? ' and hold on' : ''}` : '')
        + (middle ? `, middle gear "${middle.name}" [${middle.key}], ${rest.length} gears around it` : '') + (clamped.length ? `, clamped: ${clamped.map((p) => p.name).join(', ')}` : '') + (r.seen?.loose ? ', came apart (restart mends it)' : '');
    }).join('; ') + `. Magnets ${world.magnets ? 'in' : 'taken out'}. ` + (built!.plate ? 'A steel plate is there for magnets to hold on to; it can be above, below or gone.' : 'No steel plate.');
  }
  /** What to say about a piece. */
  say(piece?: Piece): string {
    const rig = piece && this.rigs.find((r) => r.pieces.includes(piece)), s = rig?.seen;
    if (!rig || !s) return '';
    const title = (id: string) => (id === 'steel' ? 'steel' : this.content.owners.get(id)?.title || id), weight = `${s.grams.toFixed(s.grams < 10 ? 1 : 0)} g${rig.real ? '' : ' ' + MATERIALS[rig.material].label}`.toUpperCase();
    if (s.loose) return 'CAME APART  ·  RESTART MENDS IT';
    const pull = [...this.holds.values()].some((h) => h.rig === rig) && this.handN > .5 ? `  ·  YOU PULL ${this.handN.toFixed(this.handN < 10 ? 1 : 0)} N` : '';
    if (rig.gears.length) return Math.abs(s.rpm) > 3 ? `SPINNING  ·  ${Math.abs(s.rpm).toFixed(0)} RPM` : `${weight}  ·  FLICK A GEAR`;
    if (rig.extras.children.length) return (s.holding ? `MAGNETS HOLD ${(s.magnetN / 9.81).toFixed(s.magnetN < 98 ? 1 : 0)} KG` : s.magnetN > .1 ? `MAGNETS PULL ${s.magnetN.toFixed(1)} N` : 'MAGNETS FREE') + pull;
    if (this.isClamped(piece)) return weight + '  ·  CLAMPED';
    // A hit worth knowing about: a tenth of what the print should take, or more.
    if (s.load !== null && s.load > .1) return s.load > 1 ? `HIT ${s.hitJ.toFixed(2)} J  ·  MAY CRACK` : `HIT ${s.hitJ.toFixed(2)} J  ·  ${(s.load * 100).toFixed(0)}% OF ITS LIMIT`;
    return weight + (s.on.length ? '  ·  ON ' + title(s.on[0]).toUpperCase() : '') + pull;
  }

  /** Everything back where it was before. */
  dispose() {
    this.worker.terminate();
    for (const [p, at, turn, scale] of this.poses) { p.position.copy(at); p.quaternion.copy(turn); p.scale.copy(scale); }
    for (const o of this.decor) {
      o.removeFromParent();
      o.traverse((m) => { if (m instanceof T.Mesh || m instanceof T.LineSegments) { m.geometry.dispose(); (m.material as T.Material).dispose(); } });
    }
  }
}
