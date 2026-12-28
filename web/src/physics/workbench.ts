// Everything the headset's physics mode simulates: the models on the bench, the magnets that belong in
// their pockets, the steel they hold on to, and gears that turn. No DOM: it runs in a worker.
// Millimetres, Z up.
import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { PartPhysics } from '../types';
import { open, pockets, train, type Pocket } from './shape';
import { joints, room, type Joint } from './joints';
import { MATERIALS, meshVolume, Sim, type Link, type SimPart, type Solid } from './sim';

const V = THREE.Vector3, Q = THREE.Quaternion;
export type Turn = [number, number, number, number];
/** One model on the bench. `solids` are its pieces, in the frame that `position` and `quaternion` place. */
export type Thing = {
  id: string; position: number[]; quaternion: Turn; solids: Solid[]; physics: Required<PartPhysics>; grams?: number;
  /** how its pieces move against each other, when that is known from an earlier run */
  joints?: Joint[];
};
export type Setup = { things: Thing[]; magnets: boolean; gravity: number;
  /** let the pieces of a model move in its joints; otherwise each model is one solid thing */
  moving: boolean;
  /** steel to hold on to: where the magnets face when nothing else is steel, over everything, under it, or none */
  plate?: 'auto' | 'above' | 'below' | 'none';
  /** ground, mm above where it would be; never above the lowest part */
  floor?: number };
/** What a test found. */
export type Report = { test: 'drop' | 'pull' | 'tilt'; done: boolean; id: string;
  /** newtons, degrees or joules */
  value: number; how?: 'slides' | 'tips' | 'holds'; load?: number | null;
  /** it came apart */
  broke?: boolean };
export type Plate = { position: number[]; quaternion: Turn; size: [number, number, number] };
/** What was found and added, for display. Magnet positions are in the frame of their thing. */
export type Built = {
  magnets: { id: string; group: number; position: number[]; quaternion: Turn; size: [number, number, number]; round: boolean }[];
  plate?: Plate; floor: number;
  /** the highest the ground can be, and where it is by itself */
  low: number; base: number; gears: { id: string; pieces: number[]; teeth: { sun: number; planet: number; ring: number } }[];
  /** pieces that move on their own; each group is one solid */
  links: { id: string; groups: number[][]; kinds: string[] }[];
  joints: { id: string; joints: Joint[] }[];
  /** pairs that already cross */
  crossing: [string, string][];
};
export type State = {
  id: string; position: number[]; quaternion: Turn;
  /** motion of each gear or link group inside its thing, as 4×4 matrices */
  inner?: number[][]; rpm: number;
  /** `inner` now has one matrix for every single piece */
  loose?: boolean;
  /** hardest hit, J, and as a share of what the print should take */
  hitJ: number; load: number | null;
  grams: number;
  /** pull of all its magnets together, N, and whether they have hold of something */
  magnetN: number; holding: boolean; moving: boolean;
  /** what it rests on or in */
  on: string[];
};
export type Act =
  | { do: 'grab'; hand: string; id: string; piece: number; point: number[]; turn: Turn }
  | { do: 'move'; hand: string; point: number[]; turn: Turn }
  | { do: 'release'; hand: string }
  | { do: 'touch'; hand: string; point: number[] | null; seconds: number }
  | { do: 'gravity'; g: number }
  | { do: 'clamp'; id: string; piece: number; on: boolean }
  | { do: 'pace'; pace: number }
  | { do: 'floor'; mm: number }
  | { do: 'drop'; mm: number }
  | { do: 'pull'; id: string; piece: number }
  | { do: 'tilt' }
  | { do: 'reset' };

const PLATE = 4, FLOOR = '#plate';
/** Which pieces are one solid, and the joints between those solids. A ring of joints is opened at its tightest one. */
function apart(thing: Thing, found: Joint[]) {
  const forest = () => { const up = thing.solids.map((_, i) => i), top = (i: number): number => (up[i] === i ? i : top(up[i])); return { top, join: (a: number, b: number) => { up[Math.max(top(a), top(b))] = Math.min(top(a), top(b)); } }; };
  const solid = forest(), chain = forest(), links: Link[] = [];
  for (const j of found) if (j.kind === 'fixed') { solid.join(j.a, j.b); chain.join(j.a, j.b); }
  const tops = [...new Set(thing.solids.map((_, i) => solid.top(i)))], name = (i: number) => { const k = tops.indexOf(solid.top(i)); return k ? thing.id + '#' + k : thing.id; };
  for (const j of found.filter((x) => x.kind !== 'fixed').sort((x, y) => room(y) - room(x))) {
    if (chain.top(j.a) === chain.top(j.b)) continue;
    chain.join(j.a, j.b);
    links.push({ a: name(j.a), b: name(j.b), kind: j.kind as Link['kind'], at: new V().copy(j.at), axis: new V().copy(j.axis), limits: j.limits });
  }
  return { links, groups: tops.map((t, k) => ({ id: k ? thing.id + '#' + k : thing.id, pieces: thing.solids.flatMap((_, i) => (solid.top(i) === t ? [i] : [])) })) };
}
const vec = (a: number[]) => new V(a[0], a[1], a[2]), quat = (a: Turn) => new Q(a[0], a[1], a[2], a[3]);

export class Workbench {
  readonly built: Built;
  private sim: Sim;
  private behind = 0;
  private pace = 1;
  private g: number;
  private test?: { report: Report; from: number; deg: number; at?: Map<string, { p: THREE.Vector3; q: THREE.Quaternion; /** when it began to give way */ deg?: number }> };
  private things: { thing: Thing; groups: { id: string; pieces: number[] }[]; off?: THREE.Vector3; magnets: string[]; pieces: number[]; holding: boolean; on: string[] }[];
  private next = 0;

  constructor(R: typeof RAPIER, { things, magnets, gravity, moving, plate = 'auto', floor = 0 }: Setup) {
    const parts: SimPart[] = [], built: Built = this.built = { magnets: [], floor: 0, low: 0, base: 0, gears: [], links: [], joints: [], crossing: [] }, links: Link[] = [];
    this.g = gravity;
    const box = new THREE.Box3(), found: { thing: Thing; pocket: Pocket }[] = [];
    this.things = things.map((thing) => {
      const shell = thing.solids.some(open), gears = shell ? undefined : train(thing.solids), position = vec(thing.position), quaternion = quat(thing.quaternion);
      const groups = [{ id: thing.id, pieces: thing.solids.map((_, i) => i) }];
      let off: THREE.Vector3 | undefined;
      if (moving && !shell && !gears && thing.solids.length > 1) {
        const found = thing.joints || joints(thing.solids);
        built.joints.push({ id: thing.id, joints: found });
        const split = apart(thing, found);
        if (split.groups.length > 1) {
          groups.splice(0, 1, ...split.groups);
          links.push(...split.links);
          built.links.push({ id: thing.id, groups: groups.map((g) => g.pieces), kinds: split.links.map((l) => l.kind) });
        }
      }
      const volume = thing.solids.map((s) => Math.abs(meshVolume(s))), all = volume.reduce((a, b) => a + b, 0) || 1;
      for (const g of groups) parts.push({ id: g.id, position, quaternion, solids: groups.length > 1 ? g.pieces.map((i) => thing.solids[i]) : thing.solids,
        physics: thing.physics, grams: thing.grams && thing.grams * g.pieces.reduce((n, i) => n + volume[i], 0) / all, train: gears, shell });
      if (gears) built.gears.push({ id: thing.id, pieces: gears.members.map((m) => m.index), teeth: gears.teeth });
      for (const p of this.outside(thing)) box.expandByPoint(p);
      const mine: string[] = [], inverse = quaternion.clone().invert(), own = this.outside(thing).map((p) => p.sub(position).applyQuaternion(inverse));
      if (!shell && !MATERIALS[thing.physics.material]?.magnet) for (const [i, s] of thing.solids.entries()) for (const pocket of pockets(s)) {
        found.push({ thing, pocket });
        if (!magnets) continue;      // empty pockets: what they would hold on to stays, for comparison
        const id = thing.id + '#magnet' + mine.length, { size: [w, l, t] } = pocket;
        mine.push(id);
        off ??= pocket.open.clone().applyQuaternion(quaternion);
        const carrier = groups.findIndex((g) => g.pieces.includes(i));
        built.magnets.push({ id: thing.id, group: carrier, position: pocket.center.toArray(), quaternion: pocket.quaternion.toArray() as Turn, size: pocket.size, round: pocket.round });
        const back = pocket.center.dot(pocket.open) - t / 2 - own.reduce((m, p) => Math.min(m, p.dot(pocket.open)), Infinity);
        const geo = pocket.round ? new THREE.CylinderGeometry(w / 2, w / 2, t, 24).rotateX(Math.PI / 2) : new THREE.BoxGeometry(w, l, t);
        parts.push({ id, position: pocket.center.clone().applyQuaternion(quaternion).add(position), quaternion: quaternion.clone().multiply(pocket.quaternion),
          solids: [{ vertices: new Float32Array(geo.attributes.position.array), indices: new Uint32Array(geo.index!.array) }],
          roof: back > 0.05 && back < 3 ? back : undefined,
          shape: pocket.round ? { kind: 'cylinder', radius: w / 2, height: t } : { kind: 'box', size: [w, l, t] },
          physics: { material: 'n42', held: false, glued_to: groups[carrier].id, flip: false } });
      }
      return { thing, groups, off, magnets: mine, pieces: gears?.members.map((m) => m.index) || [], holding: false, on: [] };
    });
    // Magnets need something to hold on to. Without steel in the scene, a plate waits where they face.
    built.low = box.min.z;
    const hanging = plate === 'auto' && found.length > 0 && !things.some((t) => MATERIALS[t.physics.material]?.iron);
    if (hanging) {
      const { thing, pocket } = found[0], q = quat(thing.quaternion).multiply(pocket.quaternion), mine = found.filter((f) => f.thing === thing);
      // Seen from the magnets: x and y across the plate, z back into the model.
      const frame = new THREE.Matrix4().compose(pocket.center.clone().applyQuaternion(quat(thing.quaternion)).add(vec(thing.position)), q, new V(1, 1, 1)), back = frame.clone().invert();
      const body = new THREE.Box3().setFromPoints(this.outside(thing).map((p) => p.applyMatrix4(back))), field = new THREE.Box3();
      for (const f of mine) {
        const at = f.pocket.center.clone().applyQuaternion(quat(thing.quaternion)).add(vec(thing.position)).applyMatrix4(back), half = Math.max(f.pocket.size[0], f.pocket.size[1]) / 2;
        field.expandByPoint(at.clone().addScalar(half)).expandByPoint(at.clone().addScalar(-half));
      }
      // It reaches beyond the magnets, but never over the side where the model itself continues: that side
      // hangs past the edge, and whatever it holds needs the room.
      const lo = new V(), hi = new V();
      for (const k of [0, 1]) {
        const a = field.min.getComponent(k) - body.min.getComponent(k), b = body.max.getComponent(k) - field.max.getComponent(k);
        lo.setComponent(k, field.min.getComponent(k) - (a > 20 ? 1 : 60));
        hi.setComponent(k, field.max.getComponent(k) + (b > 20 ? 1 : 60));
      }
      const at = lo.clone().add(hi).multiplyScalar(0.5).setZ(body.min.z - PLATE / 2).applyMatrix4(frame), turn = q;
      const out = new V(0, 0, -1).applyQuaternion(q);
      built.plate = { position: at.toArray(), quaternion: turn.toArray() as Turn, size: [hi.x - lo.x, hi.y - lo.y, PLATE] };
      const geo = new THREE.BoxGeometry(...built.plate.size);
      parts.push({ id: FLOOR, position: at, quaternion: turn, shape: { kind: 'box', size: [...built.plate.size] },
        solids: [{ vertices: new Float32Array(geo.attributes.position.array), indices: new Uint32Array(geo.index!.array) }],
        physics: { material: 'steel', held: true, glued_to: null, flip: false } });
      // Room below for whatever hangs there.
      if (out.z > 0.5) box.min.z -= 90;
    }
    if (plate === 'above' || plate === 'below') {
      const up = plate === 'above', faces = found.some(({ thing, pocket }) => pocket.open.clone().applyQuaternion(quat(thing.quaternion)).z * (up ? 1 : -1) > 0.7);
      const size: [number, number, number] = [box.max.x - box.min.x + 80, box.max.y - box.min.y + 80, PLATE], at = box.getCenter(new V());
      // Within reach of magnets that face it; otherwise with room to bring a model up to it by hand.
      at.z = up ? box.max.z + (faces ? 0 : 80) + PLATE / 2 : box.min.z - PLATE / 2;
      built.plate = { position: at.toArray(), quaternion: [0, 0, 0, 1], size };
      const geo = new THREE.BoxGeometry(...size);
      parts.push({ id: FLOOR, position: at, quaternion: new Q(), shape: { kind: 'box', size: [...size] },
        solids: [{ vertices: new Float32Array(geo.attributes.position.array), indices: new Uint32Array(geo.index!.array) }],
        physics: { material: 'steel', held: true, glued_to: null, flip: false } });
      if (up && faces) box.min.z -= 90;
      if (!up) { box.min.z -= PLATE; built.low -= PLATE; }
    }
    built.base = box.min.z;
    built.floor = Math.min(built.low, built.base + floor);
    this.sim = new Sim(R, parts, built.floor, 160, 40, links);
    this.sim.fragile = true;
    this.sim.gravity(gravity, 0);
    built.crossing = this.sim.overlaps.filter((pair) => !pair.some((id) => id.includes('#'))) as [string, string][];
  }

  private outside(t: Thing) {
    const p = vec(t.position), q = quat(t.quaternion);
    return t.solids.flatMap((s) => {
      const out: THREE.Vector3[] = [];
      for (let i = 0; i < s.vertices.length; i += 3) out.push(new V().fromArray(s.vertices, i).applyQuaternion(q).add(p));
      return out;
    });
  }

  act(a: Act): void {
    const { sim } = this;
    if (a.do === 'grab') {
      const gear = this.things.find((t) => t.thing.id === a.id)?.pieces.indexOf(a.piece) ?? -1;
      this.test = undefined;
      sim.gravity(this.g, 0);
      sim.grab(this.solid(a.id, a.piece), vec(a.point), a.hand, quat(a.turn), gear < 0 ? undefined : gear);
    } else if (a.do === 'move') sim.pullTo(vec(a.point), a.hand, quat(a.turn));
    else if (a.do === 'release') sim.release(a.hand);
    else if (a.do === 'touch') sim.touch(a.hand, a.point && vec(a.point), a.seconds);
    else if (a.do === 'gravity') sim.gravity(this.g = a.g, 0);
    else if (a.do === 'clamp') sim.clamp(this.solid(a.id, a.piece), a.on, this.things.some((t) => t.thing.id === a.id && t.pieces.includes(a.piece)));
    else if (a.do === 'floor') sim.level(this.built.floor = Math.min(this.built.low, a.mm));
    else if (a.do === 'pace') this.pace = a.pace;
    else {
      const start = (test: Report['test'], id = '') => { this.test = { report: { test, done: false, id, value: 0 }, from: sim.time, deg: 0 }; };
      this.test = undefined;
      sim.gravity(this.g, 0);
      if (a.do === 'reset') sim.reset();
      else if (a.do === 'drop') {
        sim.reset(a.mm);
        if (this.built.plate) sim.banish(FLOOR);
        start('drop');
      } else if (a.do === 'pull') {
        const t = this.things.find((x) => x.thing.id === a.id), id = this.solid(a.id, a.piece);
        // Straight off its magnets, or straight up.
        sim.startPull(id, (t?.off && t.holding ? t.off.clone().applyQuaternion(quat(t.thing.quaternion).invert()).applyQuaternion(this.turn(a.id)) : new V(0, 0, 1)));
        start('pull', a.id);
      } else { sim.reset(); start('tilt'); }
    }
  }
  private turn(id: string) { const q = new Q(); this.sim.pose(id, new V(), q); return q; }
  /** The simulated solid that a piece of a thing belongs to. */
  private solid(id: string, piece: number) { return this.things.find((t) => t.thing.id === id)?.groups.find((g) => g.pieces.includes(piece))?.id || id; }

  /** Watch a running test; called after the steps of a tick. */
  private judge() {
    const { sim, test } = this;
    if (!test || test.report.done) return;
    const { report: r } = test, passed = sim.time - test.from, all = this.things.flatMap((t) => t.groups.map((g) => ({ g, t })));
    if (r.test === 'pull') {
      r.value = sim.pulling ?? r.value;
      if (sim.pulled) { r.value = sim.pulled.newtons; r.how = sim.pulled.released ? undefined : 'holds'; r.done = true; }
      return;
    }
    if (r.test === 'drop') {
      for (const { g, t } of all) {
        const s = sim.reading(g.id)!;
        if (s.hitJ > r.value) { r.value = s.hitJ; r.id = t.thing.id; r.load = s.load; r.broke = !!sim.pieces(g.id); }
      }
      r.done = passed > 0.6 && (passed > 4 || !all.some(({ g }) => sim.reading(g.id)!.moving));
      return;
    }
    // Let it settle, then lean the ground until something goes.
    if (passed < 0.5) return;
    const pose = (id: string) => { const p = new V(), q = new Q(); sim.pose(id, p, q); return { p, q }; };
    test.at ||= new Map(all.map(({ g }) => [g.id, pose(g.id)]));
    r.value = test.deg = Math.min(80, (passed - 0.5) * 10);
    sim.gravity(this.g || 1, test.deg);
    for (const { g, t } of all) {
      const was = test.at.get(g.id)!, now = pose(g.id), turned = THREE.MathUtils.radToDeg(now.q.angleTo(was.q));
      if (turned > 0.5 || now.p.distanceTo(was.p) > 0.5) was.deg ??= test.deg; else was.deg = undefined;
      if (turned > 5 || now.p.distanceTo(was.p) > 5) { r.id = t.thing.id; r.how = turned > 5 ? 'tips' : 'slides'; r.value = was.deg!; r.done = true; break; }
    }
    if (!r.done && test.deg >= 80) { r.how = 'holds'; r.done = true; }
    if (r.done) sim.gravity(this.g, 0);
  }

  /** Advance by real time. A slow device gets slow motion, never a growing backlog. */
  run(seconds: number, budgetMs = 12): void {
    this.behind = Math.min(this.behind + seconds * this.pace, 0.05);
    const start = performance.now();
    while (this.behind >= this.sim.dt) {
      this.sim.step();
      this.behind -= this.sim.dt;
      if (performance.now() - start > budgetMs) { this.behind = 0; break; }
    }
    this.judge();
  }

  get handN() { return this.sim.handN; }
  get report() { return this.test?.report; }
  /** The hardest knock since the last call. */
  knock() { const k = this.sim.knock; this.sim.knock = null; return k && { id: k.id.split('#')[0], joules: k.joules }; }
  state(): State[] {
    const p = new V(), q = new Q(), { sim } = this, fresh = sim.time >= this.next || sim.time === 0;
    // Who touches whom changes slowly and costs more to find out.
    if (fresh) {
      this.next = sim.time + 0.1;
      const ids = [...this.things.map((t) => t.thing.id), ...(this.built.plate ? [FLOOR] : [])];
      for (const t of this.things) {
        t.on = ids.filter((id) => id !== t.thing.id && t.groups.some((g) => (id === FLOOR ? [{ id }] : this.things.find((o) => o.thing.id === id)!.groups).some((o) => sim.touching(g.id, o.id))));
        t.holding = t.magnets.length > 0 && t.on.some((id) => id === FLOOR || MATERIALS[this.things.find((o) => o.thing.id === id)!.thing.physics.material]?.iron);
      }
    }
    return this.things.map(({ thing, groups, magnets, holding, on }) => {
      sim.pose(thing.id, p, q);
      const g = sim.gears(thing.id), all = groups.map((o) => sim.reading(o.id)!), worst = all.reduce((a, b) => (b.hitJ > a.hitJ ? b : a));
      let inner = g?.matrices.map((m) => m.toArray());
      if (groups.length > 1) {
        const inverse = new THREE.Matrix4().compose(p, q, new V(1, 1, 1)).invert(), at = new V(), turn = new Q();
        inner = groups.map((o) => { sim.pose(o.id, at, turn); return inverse.clone().multiply(new THREE.Matrix4().compose(at, turn, new V(1, 1, 1))).toArray(); });
      }
      const parted = groups.map((o) => sim.pieces(o.id)), loose = parted.some(Boolean);
      if (loose) {
        const all = groups.map((_, i) => (groups.length > 1 ? new THREE.Matrix4().fromArray(inner![i]) : new THREE.Matrix4()));
        inner = thing.solids.map((_, i) => { const k = groups.findIndex((o) => o.pieces.includes(i)), own = parted[k]; return (own ? all[k].clone().multiply(own[groups[k].pieces.indexOf(i)]) : all[k]).toArray(); });
      }
      return { id: thing.id, loose, position: p.toArray(), quaternion: q.toArray() as Turn, inner, rpm: g?.rpm || 0, hitJ: worst.hitJ, load: worst.load,
        grams: all.reduce((s, r) => s + r.grams, 0) + magnets.reduce((s, id) => s + sim.reading(id)!.grams, 0),
        magnetN: magnets.reduce((s, id) => s + sim.reading(id)!.magnetN, 0), holding, moving: all.some((r) => r.moving), on: on.map((id) => (id === FLOOR ? 'steel' : id)) };
    });
  }
  dispose(): void { this.sim.dispose(); }
}
