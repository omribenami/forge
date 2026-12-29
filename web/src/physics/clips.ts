// Parts that hold each other by their shape: clipped together, or linked like a chain. Both are found by trying
// which ways one can leave the other. Millimetres.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { crossing, eigen, facing, geometry, near, spread } from './joints';
import type { Solid } from './sim';

const V = THREE.Vector3;
export type Clip = {
  a: number; b: number;
  /** the way b comes off a */
  out: THREE.Vector3;
  /** how far until it has passed what holds it, how deep that is, and how far until they are clear of each other */
  bump: number; deep: number; exit: number;
};
/** Deeper than `GIVE` it is not a catch that bends out of the way, but a wall. A gap up to `PLAY` is still a good fit. */
const GIVE = 0.6, PLAY = 1.5, DEEP = 0.04;
const LINES = [new V(0.31, 0.52, 0.79), new V(-0.67, 0.23, 0.71), new V(0.19, -0.88, -0.43)].map((v) => v.normalize());
const AXES = [new V(1, 0, 0), new V(0, 1, 0), new V(0, 0, 1)];

const boxOf = (s: Solid) => new THREE.Box3().setFromArray(s.vertices);
const extent = (v: Float32Array, d: THREE.Vector3) => {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < v.length; i += 3) { const x = v[i] * d.x + v[i + 1] * d.y + v[i + 2] * d.z; if (x < lo) lo = x; if (x > hi) hi = x; }
  return [lo, hi];
};
/** How far b has to go along `d` to be clear of a. */
const clear = (a: Solid, b: Solid, d: THREE.Vector3) => extent(a.vertices, d)[1] - extent(b.vertices, d)[0];

/** How deep one surface reaches into the other when b is moved: 0 when they only touch. */
export function depths(a: Solid, b: Solid) {
  const side = (s: Solid) => {
    const tree = new MeshBVH(geometry(s.vertices, s.indices.slice())), points = spread(s.vertices, s.indices, 1500), step = Math.max(1, Math.ceil(s.vertices.length / 3 / 1500));
    for (let i = 0; i < s.vertices.length; i += 3 * step) points.push(new V().fromArray(s.vertices, i));
    return { tree, points, box: boxOf(s) };
  };
  const A = side(a), B = side(b), hit = { point: new V(), distance: 0, faceIndex: 0 }, at = new V(), ray = new THREE.Ray();
  // A point is inside when a line from it leaves through an odd number of walls. An edge can fool one line, not two of three.
  const odd = (tree: MeshBVH, l: THREE.Vector3) => { ray.set(at, l); return new Set(tree.raycast(ray, THREE.DoubleSide).map((h) => h.distance.toFixed(4))).size % 2; };
  const inside = (tree: MeshBVH) => LINES.reduce((n, l, i) => (i === 2 && n !== 1 ? n : n + odd(tree, l)), 0) > 1;
  const into = ({ tree, box }: typeof A, points: THREE.Vector3[], by: THREE.Vector3, enough: number) => {
    let most = 0;
    for (const x of points) {
      if (!box.containsPoint(at.copy(x).add(by)) || !inside(tree) || !tree.closestPointToPoint(at, hit, Math.max(DEEP, most)) || hit.distance < DEEP || hit.distance <= most) continue;
      if ((most = hit.distance) >= enough) return most;
    }
    return most;
  };
  return (by: THREE.Vector3, enough = Infinity) => { const m = into(A, B.points, by, enough); return m >= enough ? m : Math.max(m, into(B, A.points, by.clone().negate(), enough)); };
}

/** Is b held in a by its shape, so that it leaves one way only, at most past something that gives? */
export function clip(a: Solid, b: Solid): Omit<Clip, 'a' | 'b'> | undefined {
  const box = boxOf(a).expandByScalar(0.9).intersect(boxOf(b).expandByScalar(0.9));
  if (box.isEmpty()) return;
  const ia = near(a, box), ib = near(b, box);
  if (!ia.length || !ib.length) return;
  // Along the axes of the design, or whichever way the faces that meet do not look.
  const m = Array.from({ length: 3 }, () => [0, 0, 0]);
  for (const { n, w } of facing(a, ia, b, ib, box)) { const x = n.toArray(); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i][j] += x[i] * x[j] * w; }
  const ways = [...AXES];
  for (const own of eigen(m).map(({ vector: [x, y, z] }) => new V(x, y, z))) if (ways.every((w) => Math.abs(w.dot(own)) < 0.995)) ways.push(own);
  const deep = depths(a, b);
  if (deep(new V()) > 0.3) return;      // they start inside one another
  const hits = (d: THREE.Vector3, s: number) => deep(d.clone().multiplyScalar(s), DEEP) >= DEEP;
  const blocked = (d: THREE.Vector3) => [0.3, 0.7, 1.1, PLAY].some((s) => hits(d, s));
  let best: Omit<Clip, 'a' | 'b'> | undefined;
  for (const [i, way] of ways.entries()) for (const sign of [1, -1]) {
    if (best && i > 2) return best;      // the design's own axes come first
    const out = way.clone().multiplyScalar(sign), exit = clear(a, b, out);
    if (exit < 1 || exit > 400 || best && exit >= best.exit) continue;
    if (Array.from({ length: 14 }, (_, i) => exit * (i + 1) / 15).some((s) => deep(out.clone().multiplyScalar(s), GIVE) >= GIVE)) continue;
    const side = new V(Math.abs(out.x) < 0.8 ? 1 : 0, Math.abs(out.x) < 0.8 ? 0 : 1, 0).cross(out).normalize(), up = side.clone().cross(out);
    if (![side, up].every((d) => blocked(d) && blocked(d.clone().negate())) || !blocked(out.clone().negate())) continue;
    let bump = 0, most = 0;
    // Finely where a catch usually is, then in strides.
    for (let s = 0.15; s < exit; s += s < 3 ? 0.15 : Math.max(0.15, exit / 30)) { const now = deep(out.clone().multiplyScalar(s)); if (now >= DEEP) { bump = s + 0.15; most = Math.max(most, now); } }
    best = { out, bump: Math.min(bump, exit), deep: most, exit };
  }
  return best;
}

/** Can b not get away from a at all, like two links of a chain? Says where they hold each other. With `stuck`, also when
 * they reach so far into one another that no small step frees them. */
export function linked(a: Solid, b: Solid, stuck = false): THREE.Vector3 | undefined {
  const box = boxOf(a).intersect(boxOf(b));
  if (box.isEmpty()) return;
  const ways: THREE.Vector3[] = [];
  for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) if (x || y || z) ways.push(new V(x, y, z).normalize());
  const hits = crossing(a.vertices, a.indices, b.vertices, b.indices), at = (v: THREE.Vector3) => hits(new THREE.Matrix4().makeTranslation(v.x, v.y, v.z));
  const caught = (from: THREE.Vector3) => ways.every((way) => {
    const far = clear(a, b, way), step = Math.max(0.6, far / 40);
    for (let s = step; s < far; s += step) if (at(way.clone().multiplyScalar(s).add(from))) return true;
    return false;
  });
  // Hooked into each other by hand they often cross a little: then what counts is whether they are caught a small step away.
  const none = new V();
  const near = at(none) ? [1, 2, 3.5, 5].flatMap((s) => ways.map((w) => w.clone().multiplyScalar(s))).filter((v) => !at(v)) : [none];
  const end = performance.now() + 2500, yes = near.length ? near.some((v) => performance.now() < end && caught(v)) : stuck;
  return yes ? box.getCenter(new V()) : undefined;
}
