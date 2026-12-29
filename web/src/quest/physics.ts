// Physics on the bench: what the hands pick up has weight, magnets pull, gears turn. The simulation runs in
// a worker; here its poses are shown and the hands are passed on. The layout itself is never changed.
import * as T from 'three';
import { store } from '../store';
import { MATERIALS, partPhysics } from '../physics/sim';
import type { News, Order } from '../physics/bench-worker';
import type { Act, Built, Report, Setup, State, Thing, Turn } from '../physics/workbench';
import { bounds, type Content } from './content';
import { PALM, type Bone } from './grasp';
import { DESK_Y } from './desk';
import { plateText } from './plate';
import type { Grip, Piece, Side } from './manipulation';

const V = T.Vector3, Q = T.Quaternion;
type Rig = { id: string; pieces: Piece[]; /** pose of each piece relative to its thing */ rest: T.Matrix4[]; gears: number[]; /** weighed as the real thing, not as a print */ real: boolean;
  /** pieces that move as one inside the thing */
  groups: number[][]; material: string; extras: T.Group; seen?: State };
export type Feel = { kind: 'snap' | 'release' | 'knock'; at: T.Vector3; joules?: number };
/** Physics settings of the workshop, kept from one run to the next. */
export type World = { magnets: boolean; /** magnets per model, where not every pocket gets one */ counts: Map<string, number>; moving: boolean; gravity: number; materials: Map<string, string>; plate: NonNullable<Setup['plate']>; /** where the user put the plate, relative to the view; size in design mm */ place?: { m: T.Matrix4; size: [number, number, number] }; /** mm above where the ground would be */ floor: number };
/** Where things are by now, relative to the view, for the next run: after an edit physics goes on from there. */
export type Kept = { things: Map<string, { /** as laid out: only what was not edited itself stays */ laid: string; groups: T.Matrix4[]; pieces: Map<string, T.Matrix4> }>;
  clamped: string[]; /** design metres */ ground: number };
/** One worker for all runs, and the shapes it has read already. */
let worker: Worker | undefined, runs = 0;
const read = new Set<string>();
const retire = () => { worker?.terminate(); worker = undefined; read.clear(); };

export class Physics {
  private readonly run = ++runs;
  private over = false;
  private laid = new Map<string, string>();
  private rigs: Rig[] = [];
  private poses: [Piece, T.Vector3, T.Quaternion, T.Vector3][];
  private decor: T.Object3D[] = [];
  private acts: Act[] = [];
  private holds = new Map<Side, { rig: Rig; piece: Piece; offset: T.Vector3 }>();
  private tips = new Map<string, number>();
  /** design millimetres to bench metres */
  private readonly k: number;
  /** how far everything is raised, m, so that the ground of the simulation is the work surface */
  private up = 0;
  built?: Built;
  handN = 0;
  ready = false;
  onfeel?: (f: Feel) => void;
  onready?: () => void;
  onreport?: (r: Report) => void;
  /** Being prepared since then, and what is being read at the moment. */
  readonly since = performance.now();
  doing = '';
  /** Bones of each hand that feel something. */
  felt = { left: 0, right: 0 };
  pace = 1;
  private clamped = new Set<Piece>();
  private marks = new Map<Piece, T.Object3D>();
  private plate?: T.Mesh;
  private floor?: T.Object3D;
  private told?: Report;
  onerror?: (why: string) => void;

  constructor(readonly content: Content, private world: World, private kept?: Kept, /** see `ground` */ ground = kept?.ground) {
    content.settle();
    worker ??= new Worker(new URL('../physics/bench-worker.ts', import.meta.url), { type: 'module' });
    const full = read.size > 12;
    if (full) read.clear();
    const view = this.view(), sent: string[] = [];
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
      // The same model in the same arrangement, at any size and wherever it stands.
      const unit = pieces[0].scale.x, digits = (v: number[]) => v.map((n) => n.toFixed(5)).join(' ');
      const shape = [owner?.modelId ? `${owner.modelId}@${model?.version}` : id, ...pieces.map((p, i) => {
        const e = rest[i].elements.map((v, k) => (k > 11 && k < 15 ? v / unit * 1000 : k < 11 ? v / unit : v));
        return `${p.key.split('/').pop()}:${digits(e)}:${digits([...p.bounds.min.toArray(), ...p.bounds.max.toArray()].map((v) => v * 1000))}`; })].join();
      const known = read.has(shape), laid = shape + '|' + zoom.toFixed(4) + '|' + digits(view.clone().invert().multiply(frame).elements.map((v, k) => (k < 12 ? v * view.elements[15] * content.view.scale.x : v * 10)));
      this.laid.set(id, laid);
      const was = kept?.things.get(id), stays = was?.laid === laid ? was : undefined;
      if (!known) sent.push(shape);
      things.push({ id, physics, magnets: world.counts.get(id), position: at.toArray(), quaternion: turn.toArray() as Turn, shape, zoom,
        now: stays?.groups.map((g) => this.pose(view.clone().multiply(g))),
        // The real thing is heavier than its print: a gamepad with its batteries.
        grams: real ? 287
          : printed && plastic ? printed * zoom ** 3 * plastic : undefined,
        solids: known ? [] : pieces.map((p) => this.solid(p, inverse, zoom)) });
      if (stays) for (const p of pieces) { const m = stays.pieces.get(p.key); if (m) view.clone().multiply(m).decompose(p.position, p.quaternion, new V()); }
      const extras = new T.Group();
      content.group.add(extras);
      this.decor.push(extras);
      this.rigs.push({ id, pieces, gears: [], real, groups: [], material: physics.material, extras, rest });
    }
    worker.onmessage = ({ data }: MessageEvent<News>) => {
      if (data.run !== this.run || this.over) return;      // news still on its way when it ended
      if ('error' in data) { retire(); this.onerror?.(data.error); }
      else if ('doing' in data) this.doing = content.owners.get(data.doing)?.title || '';
      else if ('built' in data) { for (const shape of sent) read.add(shape); this.show(data.built); }
      else {
        this.handN = data.handN;
        this.felt = data.felt;
        this.follow(data.state);
        // Seen where the simulation has it, with what clings to it, a little behind a fast hand.
        if (data.plate && this.plate?.visible) { this.plate.position.copy(this.into(data.plate.position)); this.plate.quaternion.copy(this.intoTurn(data.plate.quaternion)); }
        const hit = data.knock && this.rigs.find((r) => r.id === data.knock!.id);
        if (hit) this.onfeel?.({ kind: 'knock', at: hit.pieces[0].position, joules: data.knock!.joules });
        const { report } = data;
        if (report && (report.done !== this.told?.done || report.test !== this.told?.test || Math.floor(report.value) !== Math.floor(this.told?.value || 0))) this.onreport?.(report);
        this.told = report;
      }
    };
    worker.onerror = (e) => { retire(); this.onerror?.(e.message || 'Physics could not start'); };
    const order: Order = { run: this.run, forget: full, setup: { things, magnets: world.magnets, gravity: world.gravity, moving: world.moving, plate: world.plate, floor: world.floor, surface: DESK_Y / this.k, place: this.placed(),
      ground: ground === undefined ? undefined : (ground * content.view.scale.y + content.view.position.y) / this.k } };
    worker.postMessage(order, things.flatMap((t) => t.solids.flatMap((s) => [s.vertices.buffer, s.indices.buffer])) as Transferable[]);
  }

  // Bench metres, Y up, and simulation millimetres, Z up.
  private out(p: T.Vector3) { return new V(p.x, -p.z, p.y - this.up).divideScalar(this.k); }
  private outTurn(q: T.Quaternion) { return new Q(q.x, -q.z, q.y, q.w); }
  private into(p: number[]) { return this.by(p).setY(p[2] * this.k + this.up); }
  /** The same for a distance. */
  private by(p: number[]) { return new V(p[0], p[2], -p[1]).multiplyScalar(this.k); }
  private intoTurn(q: Turn) { return new Q(q[0], q[2], -q[1], q[3]); }

  private view() { const { view } = this.content; view.updateMatrix(); return view.matrix.clone(); }
  private pose(m: T.Matrix4) {
    const p = new V(), q = new Q();
    m.decompose(p, q, new V());
    return { position: this.out(p).toArray(), quaternion: this.outTurn(q).toArray() as Turn };
  }
  /** The plate where the user put it, for the simulation. */
  private placed() {
    const { place } = this.world;
    return place && { ...this.pose(this.view().multiply(place.m)), size: place.size };
  }
  /** Height of the ground among the models: with other settings they do not jump up or down. */
  get ground() { const { view } = this.content; return this.built && (this.built.floor * this.k + this.up - view.position.y) / view.scale.y; }
  /** Everything as it lies now, for the next run. */
  keep(): Kept | undefined {
    if (!this.ready) return this.kept;
    const back = this.view().invert(), things: Kept['things'] = new Map();
    for (const r of this.rigs) {
      const s = r.seen;
      // What came apart is mended.
      if (!s || s.loose || r.gears.length) continue;
      const frame = back.clone().multiply(new T.Matrix4().compose(this.into(s.position), this.intoTurn(s.quaternion), new V(1, 1, 1)));
      things.set(r.id, { laid: this.laid.get(r.id)!, groups: s.inner?.map((g) => frame.clone().multiply(this.inner(g))) || [frame],
        pieces: new Map(r.pieces.map((p) => [p.key, back.clone().multiply(new T.Matrix4().compose(p.position, p.quaternion, new V(1, 1, 1)))])) });
    }
    return { things, clamped: [...this.clamped].map((p) => p.key), ground: this.ground! };
  }
  /** Motion inside a thing, from simulation to bench. */
  private inner(g: number[]) {
    const turn = new T.Matrix4().fromArray(g), q = new Q().setFromRotationMatrix(turn), at = new V().setFromMatrixPosition(turn);
    return new T.Matrix4().compose(this.by(at.toArray()), this.intoTurn(q.toArray() as Turn), new V(1, 1, 1));
  }

  /** A piece in the frame of its thing, mm, at its design size. */
  private solid(p: Piece, inverse: T.Matrix4, zoom: number) {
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
        v.fromBufferAttribute(from, i).applyMatrix4(m).divideScalar(this.k * zoom);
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
    // What reached below the work surface, or needs room to hang, is raised with everything else: things fall on the surface itself.
    this.up = DESK_Y + (this.world.floor - built.floor) * this.k;
    if (Math.abs(this.up) > 1e-6) for (const at of [this.content.view.position, ...this.content.parts.map((p) => p.position)]) at.y += this.up;
    const steel = new T.MeshBasicMaterial({ color: 0x8fa3b0, transparent: true, opacity: .55, depthWrite: false, side: T.DoubleSide });
    const shiny = new T.MeshBasicMaterial({ color: 0xffbd65, transparent: true, opacity: .85, depthTest: false });
    const box = (size: number[], paint: T.Material, round = false) => {
      const [w, l, t] = size.map((v) => v * this.k), geo = round ? new T.CylinderGeometry(w / 2, w / 2, t, 32) : new T.BoxGeometry(w, t, l);
      const mesh = new T.Mesh(geo, paint);
      mesh.add(new T.LineSegments(new T.EdgesGeometry(geo, 40), new T.LineBasicMaterial({ color: (paint as T.MeshBasicMaterial).color, transparent: true, opacity: .8 })));
      return mesh;
    };
    for (const m of built.magnets) {
      const mesh = box(m.size, shiny, m.round);
      mesh.position.copy(this.by(m.position));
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
      // A place to take it by, clear of the magnets and models on it.
      const half = this.half(), gem = new T.Mesh(new T.OctahedronGeometry(.011), new T.MeshBasicMaterial({ color: 0xffbd65, toneMapped: false }));
      const t = half.toArray().indexOf(Math.min(...half.toArray()));
      gem.position.copy(half).addScalar(.012).setComponent(t, 0);
      mesh.add(gem); mesh.userData.gem = gem;
      this.decor.push(this.plate = mesh);
    }
    const all = bounds(this.content.parts), mid = all.getCenter(new V()), floor = new T.Group();
    for (const r of [.06, .13, .2]) floor.add(new T.Mesh(new T.RingGeometry(r - .0008, r, 72).rotateX(-Math.PI / 2),
      new T.MeshBasicMaterial({ color: 0x59d8ff, transparent: true, opacity: .35, depthWrite: false, side: T.DoubleSide })));
    floor.position.set(mid.x, built.floor * this.k + this.up, mid.z);
    floor.visible = Math.abs(floor.position.y - DESK_Y) > .002;      // else the work surface is the ground
    this.content.group.add(floor);
    this.decor.push(this.floor = floor);
    for (const g of built.gears) this.rigs.find((r) => r.id === g.id)!.gears = g.pieces;
    for (const r of this.rigs) r.groups = built.links.find((l) => l.id === r.id)?.groups || r.gears.map((i) => [i]);
    this.ready = true;
    for (const key of this.kept?.clamped || []) { const p = this.content.parts.find((q) => q.key === key); if (p && this.laid.get(p.owner) === this.kept!.things.get(p.owner)?.laid) this.clamp(p, true); }
    this.onready?.();
  }

  private follow(states: State[]) {
    for (const s of states) {
      const rig = this.rigs.find((r) => r.id === s.id);
      if (!rig) continue;
      const frame = new T.Matrix4().compose(this.into(s.position), this.intoTurn(s.quaternion), new V(1, 1, 1));
      rig.extras.position.copy(this.into(s.position));
      rig.extras.quaternion.copy(this.intoTurn(s.quaternion));
      const inner = s.inner?.map((g) => this.inner(g));
      rig.pieces.forEach((p, i) => {
        const m = frame.clone(), g = inner?.[s.loose ? i : rig.groups.findIndex((o) => o.includes(i))];
        if (g) m.multiply(g);
        m.multiply(rig.rest[i]).decompose(p.position, p.quaternion, new V());
      });
      if (inner && !rig.gears.length && !s.loose) for (const m of rig.extras.children)
        inner[m.userData.group].clone().multiply(m.userData.rest).decompose(m.position, m.quaternion, m.scale);
      if (rig.seen && rig.seen.clipped !== s.clipped) this.onfeel?.({ kind: s.clipped > rig.seen.clipped ? 'snap' : 'release', at: rig.pieces[0].position.clone() });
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
  touch(side: Side, tip: T.Vector3 | undefined, now: number, finger = '') {
    const hand = side + finger, was = this.tips.get(hand);
    if (!tip) { if (was !== undefined) { this.tips.delete(hand); this.acts.push({ do: 'touch', hand, point: null, seconds: 0 }); } return; }
    this.tips.set(hand, now);
    this.acts.push({ do: 'touch', hand, point: this.out(tip).toArray(), seconds: was === undefined ? 1 / 72 : (now - was) / 1000 });
  }
  /** The hand itself, solid. Undefined when it holds something or is gone. */
  hand(side: Side, bones?: Bone[]) {
    if (!bones && !this.open.has(side)) return;
    if (bones) this.open.add(side); else { this.open.delete(side); this.felt[side] = 0; }
    this.acts.push({ do: 'hand', hand: side, bones: bones ? bones.flatMap(({ a, b, r }) => [...this.out(a).toArray(), ...this.out(b).toArray(), r / this.k]) : null, palm: PALM });
  }
  private open = new Set<Side>();
  held(side: Side) { return this.holds.get(side)?.piece; }
  /** Once a frame, after the hands. */
  flush() {
    // What is asked for while the models are being prepared waits for them.
    if (!this.ready) { this.acts = this.acts.filter((a) => a.do !== 'touch' && a.do !== 'hand'); return; }
    if (this.acts.length) worker?.postMessage({ run: this.run, act: this.acts } satisfies Order);
    this.acts = [];
  }
  restart() { this.holds.clear(); this.steel(true); this.acts.push({ do: 'reset' }); }
  /** The steel plate as it is shown: a hand can take it, and turn it with the wrist. */
  get steelPlate() { return this.ready && this.plate?.visible ? { mesh: this.plate, half: this.half(), /** where it is going */ at: this.into(this.built!.plate!.position), q: this.intoTurn(this.built!.plate!.quaternion) } : undefined; }
  private half() { const [w, l, t] = this.built!.plate!.size; return new V(w, t, l).multiplyScalar(this.k / 2); }
  /** Put it there, bench frame. It stays there in later runs too. */
  putPlate(position: T.Vector3, quaternion: T.Quaternion) {
    const { plate, built } = this;
    if (!plate || !built?.plate) return;
    const at = this.pose(new T.Matrix4().compose(position, quaternion, new V(1, 1, 1)));
    Object.assign(built.plate, at);
    this.world.place = { m: this.view().invert().multiply(new T.Matrix4().compose(position, quaternion, new V(1, 1, 1))), size: built.plate.size };
    if (this.acts.at(-1)?.do === 'plate') this.acts.pop();
    this.acts.push({ do: 'plate', ...at });
  }
  private steel(on: boolean) { if (this.plate) this.plate.visible = on; }

  // ------------------------------------------------------------------ settings and tests
  setGravity(g: number) { this.acts.push({ do: 'gravity', g }); }
  /** Raise or lower the ground, mm. It stops at the lowest part. */
  moveFloor(by: number) {
    const { built, world } = this;
    if (!built) { world.floor += by; return; }
    built.floor = Math.min(built.low, built.floor + by);
    world.floor = built.floor + (this.up - DESK_Y) / this.k;
    if (this.floor) { this.floor.position.y = built.floor * this.k + this.up; this.floor.visible = Math.abs(this.floor.position.y - DESK_Y) > .002; }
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
  /** The model magnets are meant for: this one if it has pockets, else the only one that has. Undefined until physics is ready. */
  magnetic(piece?: Piece) {
    const all = Object.entries(this.built?.pockets || {}), [id, pockets] = all.find(([k]) => k === piece?.owner) || (all.length === 1 ? all[0] : []);
    return id && pockets ? { id, pockets, filled: this.world.magnets ? Math.min(pockets, this.world.counts.get(id) ?? pockets) : 0 } : undefined;
  }
  material(piece?: Piece) { return this.rigs.find((r) => piece && r.pieces.includes(piece))?.material; }

  get spinning() { return this.rigs.some((r) => Math.abs(r.seen?.rpm || 0) > 3); }
  /** In words, for Omarchy: what everything is made of, and what holds, is clamped or came apart. */
  summary(): string {
    if (!this.ready) return `Physics is NOT on yet: it is still being prepared, for ${Math.round((performance.now() - this.since) / 1000)} s now${this.doing ? `, reading "${this.doing}"` : ''}. Things have no weight until it is ready.`;
    const { built, world } = this, title = (r: Rig) => this.content.owners.get(r.id)?.title || r.id;
    return 'Physics is on. ' + this.rigs.map((r) => {
      const n = built!.magnets.filter((m) => m.id === r.id).length, clamped = [...this.clamped].filter((p) => r.pieces.includes(p)), [middle, ...rest] = r.gears.map((i) => r.pieces[i]);
      return `"${title(r)}": ${r.real ? 'weighed as the real thing' : MATERIALS[r.material].label}, ${(r.seen?.grams || 0).toFixed(0)} g` + (built!.pockets[r.id] ? `, ${n} magnet${n === 1 ? '' : 's'} in its ${built!.pockets[r.id]} pockets${r.seen?.holding ? ', holding on' : ''}` : '')
        + (middle ? `, middle gear "${middle.name}" [${middle.key}], ${rest.length} gears around it` : '') + (clamped.length ? `, clamped: ${clamped.map((p) => p.name).join(', ')}` : '') + (r.seen?.loose ? ', came apart (restart mends it)' : '');
    }).join('; ') + '.' + built!.clips.map((id) => { const r = this.rigs.find((x) => x.id === id); return ` "${r && title(r)}" clips together and is ${r?.seen?.clipped ? 'closed' : 'apart now'}.`; }).join('')
      + built!.joined.map(({ a, b, how }) => { const [p, q] = [a, b].map((id) => this.content.owners.get(id)?.title || id); return ` "${p}" and "${q}" ${how === 'chain' ? 'hang in each other like a chain' : 'are clipped together'}.`; }).join('') + ` Magnets ${world.magnets ? 'in' : 'taken out'}. ` + (built!.plate && this.plate ? `A steel plate for magnets to hold on to is ${plateText(this.intoTurn(built!.plate.quaternion), this.half().toArray())}, its middle ${((built!.plate.position[2] - built!.floor) / 10).toFixed(1)} cm above the ground; the user can carry it by hand, or say an angle or a distance.` : 'No steel plate.');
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
    if (this.built!.clips.includes(rig.id) && !s.clipped) return weight + '  ·  APART, PUSH TOGETHER TO CLICK' + pull;
    if (this.isClamped(piece)) return weight + '  ·  CLAMPED';
    // A hit worth knowing about: a tenth of what the print should take, or more.
    if (s.load !== null && s.load > .1) return s.load > 1 ? `HIT ${s.hitJ.toFixed(2)} J  ·  MAY CRACK` : `HIT ${s.hitJ.toFixed(2)} J  ·  ${(s.load * 100).toFixed(0)}% OF ITS LIMIT`;
    return weight + (s.on.length ? '  ·  ON ' + title(s.on[0]).toUpperCase() : '') + pull;
  }

  /** Everything back where it was before. */
  dispose(abandon = false) {
    this.over = true;
    // Ended while it was being prepared: nobody waits for that any more.
    if (!this.ready && abandon) retire(); else worker?.postMessage({ run: this.run, stop: true } satisfies Order);
    this.content.view.position.y -= this.up;
    for (const [p, at, turn, scale] of this.poses) { p.position.copy(at); p.quaternion.copy(turn); p.scale.copy(scale); }
    for (const o of this.decor) {
      o.removeFromParent();
      o.traverse((m) => { if (m instanceof T.Mesh || m instanceof T.LineSegments) { m.geometry.dispose(); (m.material as T.Material).dispose(); } });
    }
  }
}
