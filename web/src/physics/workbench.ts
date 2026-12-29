// Everything the headset's physics mode simulates: the models on the bench, the magnets that belong in
// their pockets, the steel they hold on to, and gears that turn. No DOM: it runs in a worker.
// Millimetres, Z up.
import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { PartPhysics } from '../types';
import { open, pockets, train, type Pocket, type Train } from './shape';
import { clip, linked, type Clip } from './clips';
import { joints, room, type Joint } from './joints';
import { lean, MATERIALS, meshVolume, resize, Sim, type Lean, type Link, type SimPart, type Snap, type Solid } from './sim';

const V = THREE.Vector3, Q = THREE.Quaternion;
export type Turn = [number, number, number, number];
type Pose = { position: number[]; quaternion: Turn };
/** One model on the bench. `solids` are its pieces, in the frame that `position` and `quaternion` place. */
export type Thing = {
  id: string; position: number[]; quaternion: Turn; solids: Solid[]; physics: Required<PartPhysics>; grams?: number;
  /** size to use, as a multiple of `solids` */
  zoom?: number;
  /** names the shape of `solids`: what was read from it once is used again, and then `solids` may be empty */
  shape?: string;
  /** how many of its pockets get a magnet; all of them when not given */
  magnets?: number;
  /** where its groups are by now, when it goes on from an earlier run */
  now?: Pose[];
};
/** What is read from a model once: whether it is a shell, its gears, joints, and what collides. At size 1. */
type Known = { solids: Solid[]; shell: boolean; gears?: Train; joints?: (Joint & { clip?: Clip })[]; lean?: Lean[]; pockets: Map<number, Pocket[][]> };
const known = new Map<string, Known>();
/** What was found between two solids of different models in this position. */
const met = new Map<string, { at?: THREE.Vector3; c?: ReturnType<typeof clip> }>();
export const forget = () => { known.clear(); met.clear(); };
const DETAIL = 40;
function read({ shape, solids }: Thing): Known {
  const old = shape && known.get(shape);
  if (old) return old;
  const shell = solids.some(open), k: Known = { solids, shell, gears: shell ? undefined : train(solids), lean: shell ? undefined : solids.map((s) => lean(s, DETAIL)), pockets: new Map() };
  if (shape) known.set(shape, k);
  return k;
}
const larger = (s: Solid, k: number): Solid => ({ vertices: s.vertices.map((v) => v * k), indices: s.indices });
export type Setup = { things: Thing[]; magnets: boolean; gravity: number;
  /** let the pieces of a model move in its joints; otherwise each model is one solid thing */
  moving: boolean;
  /** steel to hold on to: where the magnets face when nothing else is steel, over everything, under it, upright, or none */
  plate?: 'auto' | 'above' | 'below' | 'wall' | 'none';
  /** steel put somewhere by the user, in place of `plate` */
  place?: Plate;
  /** height of the work surface, mm: the ground, unless something reaches lower */
  surface?: number;
  /** ground, mm above where it would be; never above the lowest part */
  floor?: number;
  /** height of the ground in an earlier run, mm: it stays there unless something new reaches lower */
  ground?: number };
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
  /** places for magnets in each model, filled or not */
  pockets: { [id: string]: number };
  plate?: Plate; floor: number;
  /** the highest the ground can be, and where it is by itself */
  low: number; base: number; gears: { id: string; pieces: number[]; teeth: { sun: number; planet: number; ring: number } }[];
  /** pieces that move on their own; each group is one solid */
  links: { id: string; groups: number[][]; kinds: string[] }[];
  /** models with parts that clip together, and pairs of models that hang in each other or are clipped */
  clips: string[]; joined: { a: string; b: string; how: 'clip' | 'chain' }[];
  /** pairs that already cross */
  crossing: [string, string][];
};
export type State = {
  id: string; position: number[]; quaternion: Turn;
  /** motion of each gear or link group inside its thing, as 4×4 matrices */
  inner?: number[][]; rpm: number;
  /** `inner` now has one matrix for every single piece */
  loose?: boolean;
  /** clips that hold now */
  clipped: number;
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
  /** a hand: both ends and the radius of its bones, mm; null when it holds something or is gone */
  | { do: 'hand'; hand: string; bones: number[] | null; /** how many of them, the first ones, are the palm */ palm: number }
  | { do: 'gravity'; g: number }
  | { do: 'clamp'; id: string; piece: number; on: boolean }
  | { do: 'pace'; pace: number }
  | { do: 'floor'; mm: number }
  | { do: 'plate'; position: number[]; quaternion: Turn }
  | { do: 'drop'; mm: number }
  | { do: 'pull'; id: string; piece: number }
  | { do: 'tilt' }
  | { do: 'reset' };

const PLATE = 4, FLOOR = '#plate';
/** Which `n` of these places to fill, so that the pull stays in the middle and the magnets far apart. */
export function balanced(at: THREE.Vector3[], n: number): Set<number> {
  const all = at.map((_, i) => i);
  if (n >= at.length) return new Set(all);
  if (n < 1) return new Set();
  // Too many ways to choose: evenly along the list.
  if (at.length > 14) return new Set(Array.from({ length: n }, (_, i) => Math.floor((i + 0.5) * at.length / n)));
  const middle = at.reduce((m, p) => m.add(p), new V()).divideScalar(at.length);
  let best: number[] = all.slice(0, n), least = Infinity;
  const choose = (from: number, picked: number[]) => {
    if (picked.length === n) {
      const off = picked.reduce((m, i) => m.add(at[i]), new V()).divideScalar(n).distanceTo(middle), wide = picked.reduce((s, i) => s + at[i].distanceTo(middle), 0) / n;
      if (off - wide * 0.1 < least - 1e-6) { least = off - wide * 0.1; best = picked; }
      return;
    }
    for (let i = from; i <= at.length - (n - picked.length); i++) choose(i + 1, [...picked, i]);
  };
  choose(0, []);
  return new Set(best);
}
/** What a clip holds, N: a catch bends out of the way by its depth. A stiff one of 0.3 mm takes a firm pull, as on a small case. */
const grip = (deep: number, ...of: Thing[]) => (deep ? Math.min(30, Math.max(8, 60 * deep * Math.min(...of.map((t) => MATERIALS[t.physics.material]?.stiffness ?? 3500)) / 3500)) : 5);
/** Looking for clips takes time. When this much of it is gone, ms, the rest counts as one solid, or as not joined. */
const PATIENCE = 4000;
/** Joints, and which of the parts that touch are only clipped together. */
function hunt(solids: Solid[]): (Joint & { clip?: Clip })[] {
  const found = joints(solids), start = performance.now();
  return found.map((j) => {
    const c = j.kind === 'fixed' && performance.now() - start < PATIENCE ? clip(solids[j.a], solids[j.b]) : undefined;
    return c ? { ...j, clip: { a: j.a, b: j.b, ...c } } : j;
  });
}
/** Which pieces are one solid, and the joints and clips between those solids. A ring of joints is opened at its tightest one. */
function apart(thing: Thing, found: (Joint & { clip?: Clip })[]) {
  const forest = () => { const up = thing.solids.map((_, i) => i), top = (i: number): number => (up[i] === i ? i : top(up[i])); return { top, join: (a: number, b: number) => { up[Math.max(top(a), top(b))] = Math.min(top(a), top(b)); } }; };
  const solid = forest(), chain = forest(), links: Link[] = [], snaps: Snap[] = [], all = forest();
  for (const j of found) if (!j.clip) { all.join(j.a, j.b); if (j.kind === 'fixed') { solid.join(j.a, j.b); chain.join(j.a, j.b); } }
  // Held together some other way as well: that never opens.
  const clips = found.filter((j) => j.clip && (all.top(j.a) !== all.top(j.b) || (solid.join(j.a, j.b), chain.join(j.a, j.b), false)));
  const tops = [...new Set(thing.solids.map((_, i) => solid.top(i)))], name = (i: number) => { const k = tops.indexOf(solid.top(i)); return k ? thing.id + '#' + k : thing.id; };
  for (const j of found.filter((x) => x.kind !== 'fixed').sort((x, y) => room(y) - room(x))) {
    if (chain.top(j.a) === chain.top(j.b)) continue;
    chain.join(j.a, j.b);
    links.push({ a: name(j.a), b: name(j.b), kind: j.kind as Link['kind'], at: new V().copy(j.at), axis: new V().copy(j.axis), limits: j.limits });
  }
  for (const { a, b, clip: c } of clips) if (!snaps.some((s) => [s.a, s.b].includes(name(a)) && [s.a, s.b].includes(name(b))))
    snaps.push({ a: name(a), b: name(b), out: c!.out.clone(), bump: c!.bump, exit: c!.exit, newtons: grip(c!.deep, thing) });
  return { links, snaps, groups: tops.map((t, k) => ({ id: k ? thing.id + '#' + k : thing.id, pieces: thing.solids.flatMap((_, i) => (solid.top(i) === t ? [i] : [])) })) };
}
const vec = (a: number[]) => new V(a[0], a[1], a[2]), quat = (a: Turn) => new Q(a[0], a[1], a[2], a[3]);

export class Workbench {
  readonly built: Built;
  private sim: Sim;
  private behind = 0;
  private pace = 1;
  private g: number;
  private test?: { report: Report; from: number; deg: number; /** when everything lay still, s */ level?: number; at?: Map<string, { p: THREE.Vector3; q: THREE.Quaternion; /** when it began to give way */ deg?: number }> };
  private things: { thing: Thing; groups: { id: string; pieces: number[] }[]; off?: THREE.Vector3; magnets: string[]; pieces: number[]; holding: boolean; on: string[] }[];
  private next = 0;

  constructor(R: typeof RAPIER, { things: given, magnets, gravity, moving, plate: mode = 'auto', floor = 0, ground, place, surface }: Setup, /** what is being prepared now */ doing?: (id: string) => void) {
    const plate = place ? 'none' : mode;
    const parts: SimPart[] = [], built: Built = this.built = { magnets: [], pockets: {}, floor: 0, low: 0, base: 0, gears: [], links: [], clips: [], joined: [], crossing: [] }, links: Link[] = [], snaps: Snap[] = [];
    this.g = gravity;
    const box = new THREE.Box3(), found: { thing: Thing; pocket: Pocket }[] = [];
    const infos = new Map<Thing, Known>(), things = given.map((t) => {
      if (t.solids.length) doing?.(t.id);
      const info = read(t), zoom = t.zoom ?? 1, thing = { ...t, solids: zoom === 1 ? info.solids : info.solids.map((s) => larger(s, zoom)) };
      infos.set(thing, info);
      return thing;
    });
    this.things = things.map((thing) => {
      if (thing.solids.length > 1 && !infos.get(thing)!.joints) doing?.(thing.id);
      const info = infos.get(thing)!, { shell } = info, zoom = thing.zoom ?? 1, position = vec(thing.position), quaternion = quat(thing.quaternion);
      const gears = info.gears && { ...info.gears, center: info.gears.center.clone().multiplyScalar(zoom),
        members: info.gears.members.map((m) => ({ ...m, center: m.center.clone().multiplyScalar(zoom), radius: m.radius * zoom, half: m.half * zoom })) };
      const slim = info.lean?.map((l) => (zoom === 1 ? l : resize(l, zoom)));
      this.corners.set(thing, slim ? slim.map((l) => l.hull.map((v) => v * 10)) : thing.solids.map((s) => s.vertices));
      const groups = [{ id: thing.id, pieces: thing.solids.map((_, i) => i) }];
      let off: THREE.Vector3 | undefined;
      if (moving && !shell && !gears && thing.solids.length > 1) {
        // Read at size 1: what is a narrow gap there is one at any size.
        const found = info.joints ??= hunt(info.solids);
        const split = apart(thing, found.map((j) => ({ ...j, at: j.at.clone().multiplyScalar(zoom), limits: j.kind === 'slide' && j.limits ? [j.limits[0] * zoom, j.limits[1] * zoom] : j.limits,
          clip: j.clip && { ...j.clip, bump: j.clip.bump * zoom, exit: j.clip.exit * zoom } })));
        if (split.groups.length > 1) {
          groups.splice(0, 1, ...split.groups);
          links.push(...split.links);
          snaps.push(...split.snaps);
          if (split.snaps.length) built.clips.push(thing.id);
          built.links.push({ id: thing.id, groups: groups.map((g) => g.pieces), kinds: split.links.map((l) => l.kind) });
        }
      }
      const volume = thing.solids.map((s) => Math.abs(meshVolume(s))), all = volume.reduce((a, b) => a + b, 0) || 1;
      for (const g of groups) parts.push({ id: g.id, position, quaternion, solids: groups.length > 1 ? g.pieces.map((i) => thing.solids[i]) : thing.solids,
        physics: thing.physics, grams: thing.grams && thing.grams * g.pieces.reduce((n, i) => n + volume[i], 0) / all, train: gears, shell, lean: slim && g.pieces.map((i) => slim[i]) });
      if (gears) built.gears.push({ id: thing.id, pieces: gears.members.map((m) => m.index), teeth: gears.teeth });
      for (const p of this.outside(thing)) box.expandByPoint(p);
      const mine: string[] = [], inverse = quaternion.clone().invert(), own = this.outside(thing).map((p) => p.sub(position).applyQuaternion(inverse));
      if (!shell && !MATERIALS[thing.physics.material]?.magnet) {
        const all = this.recesses(info, zoom).flatMap((list, i) => list.map((pocket) => ({ i, pocket }))), filled = balanced(all.map((x) => x.pocket.center), thing.magnets ?? all.length);
        if (all.length) built.pockets[thing.id] = all.length;
        for (const [k, { i, pocket }] of all.entries()) {
        found.push({ thing, pocket });
        if (!magnets || !filled.has(k)) continue;      // empty pockets: what they would hold on to stays, for comparison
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
      }
      return { thing, groups, off, magnets: mine, pieces: gears?.members.map((m) => m.index) || [], holding: false, on: [] };
    });
    if (moving) this.meet(links, snaps);
    // Magnets need something to hold on to. Without steel in the scene, a plate waits where they face.
    built.low = box.min.z;
    const slab = (at: THREE.Vector3, turn: THREE.Quaternion, size: [number, number, number]) => {
      built.plate = { position: at.toArray(), quaternion: turn.toArray() as Turn, size };
      const geo = new THREE.BoxGeometry(...size);
      parts.push({ id: FLOOR, position: at, quaternion: turn, shape: { kind: 'box', size: [...size] },
        solids: [{ vertices: new Float32Array(geo.attributes.position.array), indices: new Uint32Array(geo.index!.array) }],
        physics: { material: 'steel', held: true, glued_to: null, flip: false } });
    };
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
      slab(at, turn, [hi.x - lo.x, hi.y - lo.y, PLATE]);
      // Room below for whatever hangs there.
      if (out.z > 0.5) box.min.z -= 90;
    }
    if (plate === 'above' || plate === 'below') {
      const up = plate === 'above', faces = found.some(({ thing, pocket }) => pocket.open.clone().applyQuaternion(quat(thing.quaternion)).z * (up ? 1 : -1) > 0.7);
      const size: [number, number, number] = [box.max.x - box.min.x + 80, box.max.y - box.min.y + 80, PLATE], at = box.getCenter(new V());
      // Within reach of magnets that face it; otherwise with room to bring a model up to it by hand.
      at.z = up ? box.max.z + (faces ? 0 : 80) + PLATE / 2 : box.min.z - PLATE / 2;
      slab(at, new Q(), size);
      if (up && faces) box.min.z -= 90;
      if (!up) { box.min.z -= PLATE; built.low -= PLATE; }
    }
    if (plate === 'wall') {
      // Against the side the magnets face; otherwise behind everything, seen from the user, with room to bring a model up to it.
      const way = found.map(({ thing, pocket }) => pocket.open.clone().applyQuaternion(quat(thing.quaternion))).find((o) => Math.abs(o.z) < 0.3);
      const side = way && Math.abs(way.x) > Math.abs(way.y), sign = way ? Math.sign(side ? way.x : way.y) : 1, size = box.getSize(new V()), at = box.getCenter(new V()), high = Math.max(200, size.z + 60);
      const wide = Math.max(200, (side ? size.y : size.x) + 80);
      if (side) at.x = (sign > 0 ? box.max.x : box.min.x) + sign * PLATE / 2;
      else at.y = (sign > 0 ? box.max.y : box.min.y) + sign * ((way ? 0 : 60) + PLATE / 2);
      at.z = box.min.z + high / 2;
      slab(at, new Q(), side ? [PLATE, wide, high] : [wide, PLATE, high]);
    }
    if (place) slab(vec(place.position), quat(place.quaternion), place.size);
    built.base = Math.min(box.min.z, surface ?? Infinity);
    built.floor = Math.min(built.low, ground ?? built.base + floor);
    this.sim = new Sim(R, parts, built.floor, 160, DETAIL, links, snaps);
    this.sim.fragile = true;
    this.sim.gravity(gravity, 0);
    for (const { thing, groups } of this.things) if (thing.now?.length === groups.length) {
      thing.now.forEach((n, i) => this.sim.put(groups[i].id, vec(n.position), quat(n.quaternion)));
      // Its magnets ride along: they are part of the same solid.
    }
    this.sim.settle();
    built.crossing = this.sim.overlaps.filter((pair) => !pair.some((id) => id.includes('#'))) as [string, string][];
  }

  /** Parts of different models that the user has put into each other: linked like a chain, or clipped together. */
  private meet(links: Link[], snaps: Snap[]) {
    const start = performance.now(), root = (t: Thing): string => { const on = this.things.find((o) => o.thing.id === t.physics.glued_to); return on ? root(on.thing) : t.id; };
    const boxes = this.things.map(({ thing: t }) => this.corners.get(t)!.map((points) => new THREE.Box3().setFromArray(points).applyMatrix4(new THREE.Matrix4().compose(vec(t.position), quat(t.quaternion), new V(1, 1, 1)))));
    this.things.forEach((x, i) => this.things.slice(i + 1).forEach((y, k) => {
      if (root(x.thing) === root(y.thing)) return;
      const back = new THREE.Matrix4().compose(vec(x.thing.position), quat(x.thing.quaternion), new V(1, 1, 1)).invert().multiply(new THREE.Matrix4().compose(vec(y.thing.position), quat(y.thing.quaternion), new V(1, 1, 1)));
      // What stands fast, or cradles a hollow thing, may well reach into it.
      const free = ![x, y].some(({ thing: t }) => t.physics.held || read(t).shell);
      const seen = new Set<string>(), of = (t: (typeof this.things)[number], n: number) => (t.groups.find((g) => g.pieces.includes(n)) || t.groups[0]).id;
      x.thing.solids.forEach((a, m) => y.thing.solids.forEach((b, n) => {
        const pair = of(x, m) + '|' + of(y, n);
        if (seen.has(pair) || !boxes[i][m].intersectsBox(boxes[i + 1 + k][n]) || performance.now() - start > PATIENCE) return;
        const key = x.thing.shape && y.thing.shape && [x.thing.shape, y.thing.shape, x.thing.zoom, y.thing.zoom, m, n, ...back.elements.map((e) => e.toFixed(3))].join('|'), before = key ? met.get(key) : undefined;
        const v = new V(), there = { indices: b.indices, vertices: new Float32Array(b.vertices.length) };
        if (!before) for (let q = 0; q < b.vertices.length; q += 3) v.fromArray(b.vertices, q).applyMatrix4(back).toArray(there.vertices, q);
        const c = before ? before.c : clip(a, there), at = before ? before.at : c ? undefined : linked(a, there, free);
        if (key) met.set(key, { at, c });
        if (!at && !c) return;
        seen.add(pair);
        if (at) links.push({ a: of(x, m), b: of(y, n), kind: 'ball', at, axis: new V(0, 0, 1), across: true });
        else snaps.push({ a: of(x, m), b: of(y, n), out: c!.out, bump: c!.bump, exit: c!.exit, newtons: grip(c!.deep, x.thing, y.thing) });
        this.built.joined.push({ a: x.thing.id, b: y.thing.id, how: at ? 'chain' : 'clip' });
      }));
    }));
  }

  /** The outermost points of each piece, mm, in the frame of its thing. */
  private corners = new Map<Thing, Float32Array[]>();
  private outside(t: Thing) {
    const p = vec(t.position), q = quat(t.quaternion);
    return this.corners.get(t)!.flatMap((points) => Array.from({ length: points.length / 3 }, (_, i) => new V().fromArray(points, i * 3).applyQuaternion(q).add(p)));
  }
  private recesses(info: Known, zoom: number) {
    let list = info.pockets.get(zoom);
    if (!list) info.pockets.set(zoom, list = info.solids.map((s) => pockets(s, zoom)));
    return list;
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
    else if (a.do === 'hand') sim.hand(a.hand, a.bones, a.palm);
    else if (a.do === 'gravity') sim.gravity(this.g = a.g, 0);
    else if (a.do === 'clamp') sim.clamp(this.solid(a.id, a.piece), a.on, this.things.some((t) => t.thing.id === a.id && t.pieces.includes(a.piece)));
    else if (a.do === 'floor') sim.level(this.built.floor = Math.min(this.built.low, a.mm));
    else if (a.do === 'plate') { if (this.built.plate) sim.carry(FLOOR, vec(a.position), quat(a.quaternion)); }
    else if (a.do === 'pace') this.pace = a.pace;
    else {
      const start = (test: Report['test'], id = '') => { this.test = { report: { test, done: false, id, value: 0 }, from: sim.time, deg: 0 }; };
      this.test = undefined;
      sim.gravity(this.g, 0);
      this.next = 0;      // who holds on to what is news again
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
    if (!test.at && (passed < 0.5 || (passed < 6 && all.some(({ g }) => sim.reading(g.id)!.moving)))) return;
    test.level ??= passed;
    const pose = (id: string) => { const p = new V(), q = new Q(); sim.pose(id, p, q); return { p, q }; };
    test.at ||= new Map(all.map(({ g }) => [g.id, pose(g.id)]));
    r.value = test.deg = Math.min(80, (passed - test.level) * 10);
    sim.gravity(this.g || 1, test.deg);
    for (const { g, t } of all) {
      const was = test.at.get(g.id)!, now = pose(g.id), turned = THREE.MathUtils.radToDeg(now.q.angleTo(was.q));
      if (turned > 0.5 || now.p.distanceTo(was.p) > 0.5) was.deg ??= test.deg; else was.deg = undefined;
      if (turned > 5 || now.p.distanceTo(was.p) > 5) { r.id = t.thing.id; r.how = turned > 5 ? 'tips' : 'slides'; r.value = was.deg!; r.done = true; break; }
    }
    if (!r.done && test.deg >= 80) { r.how = 'holds'; r.done = true; }
    if (r.done) sim.gravity(this.g, 0);
  }

  private real = 0;
  private done = 0;
  /** Advance by real time. A slow device gets slow motion, never a growing backlog. */
  run(seconds: number, budgetMs = 12): void {
    this.behind = Math.min(this.behind + seconds * this.pace, 0.05);
    const start = performance.now(), from = this.sim.time;
    while (this.behind >= this.sim.dt) {
      this.sim.step();
      this.behind -= this.sim.dt;
      if (performance.now() - start > budgetMs) { this.behind = 0; break; }
    }
    // Over the last quarter of a second or so.
    const w = Math.exp(-seconds / 0.25);
    this.real = this.real * w + seconds * this.pace; this.done = this.done * w + this.sim.time - from;
    this.sim.slow = Math.min(8, Math.max(1, this.real / Math.max(this.done, 1e-3)));
    this.judge();
  }

  /** how many bones of a hand feel something */
  felt(hand: string) { return this.sim.felt(hand); }
  get handN() { return this.sim.handN; }
  get report() { return this.test?.report; }
  /** The hardest knock since the last call. */
  knock() { const k = this.sim.knock; this.sim.knock = null; return k && { id: k.id.split('#')[0], joules: k.joules }; }
  /** Where the steel plate is by now, while it is on its way. */
  plate() {
    if (!this.built.plate) return;
    const p = new V(), q = new Q();
    this.sim.pose(FLOOR, p, q);
    return { position: p.toArray(), quaternion: q.toArray() as Turn };
  }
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
        magnetN: magnets.reduce((s, id) => s + sim.reading(id)!.magnetN, 0), holding, clipped: groups.reduce((n, o) => n + sim.clipped(o.id), 0), moving: all.some((r) => r.moving), on: on.map((id) => (id === FLOOR ? 'steel' : id)) };
    });
  }
  dispose(): void { this.sim.dispose(); }
}
