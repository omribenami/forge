// How the parts of a model can move against each other, read from their shapes: where two surfaces nearly touch,
// which motions do they leave free? Millimetres.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { Solid } from './sim';

const V = THREE.Vector3;
export type Joint = {
  a: number; b: number;
  /** `fixed`: pressed or drawn together, one piece */
  kind: 'fixed' | 'hinge' | 'ball' | 'slide';
  at: THREE.Vector3; axis: THREE.Vector3;
  /** how far b goes against a: radians, or mm for a slide; none when it turns all the way round */
  limits?: [number, number];
};
/** Print-in-place parts leave less than this between them; closer than `TIGHT` nothing moves. */
const LOOSE = 0.9, TIGHT = 0.05;

/** Eigenvectors of a symmetric matrix, smallest eigenvalue first (Jacobi). */
export function eigen(m: number[][]) {
  const n = m.length, a = m.map((r) => [...r]), v = a.map((_, i) => a.map((_, j) => +(i === j)));
  for (let sweep = 0; sweep < 40; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      off += Math.abs(a[p][q]);
      if (Math.abs(a[p][q]) < 1e-14) continue;
      const t0 = (a[q][q] - a[p][p]) / (2 * a[p][q]), t = Math.sign(t0 || 1) / (Math.abs(t0) + Math.hypot(t0, 1)), c = 1 / Math.hypot(t, 1), s = t * c;
      for (let k = 0; k < n; k++) { const x = a[k][p], y = a[k][q]; a[k][p] = c * x - s * y; a[k][q] = s * x + c * y; }
      for (let k = 0; k < n; k++) { const x = a[p][k], y = a[q][k]; a[p][k] = c * x - s * y; a[q][k] = s * x + c * y; }
      for (let k = 0; k < n; k++) { const x = v[k][p], y = v[k][q]; v[k][p] = c * x - s * y; v[k][q] = s * x + c * y; }
    }
    if (off < 1e-12) break;
  }
  return a.map((_, i) => ({ value: a[i][i], vector: v.map((r) => r[i]) })).sort((x, y) => x.value - y.value);
}

export const geometry = (vertices: Float32Array, index: Uint32Array) => new THREE.BufferGeometry()
  .setAttribute('position', new THREE.BufferAttribute(vertices, 3)).setIndex(new THREE.BufferAttribute(index, 1));
/** Only the triangles that reach into a box. */
export function near(s: Solid, box: THREE.Box3): Uint32Array {
  const { vertices: v, indices: ix } = s, out: number[] = [], { min, max } = box;
  for (let i = 0; i < ix.length; i += 3) {
    let inside = true;
    for (let k = 0; k < 3 && inside; k++) {
      const a = v[ix[i] * 3 + k], b = v[ix[i + 1] * 3 + k], c = v[ix[i + 2] * 3 + k], lo = min.getComponent(k), hi = max.getComponent(k);
      inside = !((a < lo && b < lo && c < lo) || (a > hi && b > hi && c > hi));
    }
    if (inside) out.push(ix[i], ix[i + 1], ix[i + 2]);
  }
  return new Uint32Array(out);
}

type Touch = { p: THREE.Vector3; n: THREE.Vector3; w: number; gap: number };
/** Points of a that face b across a narrow gap. */
export function facing(a: Solid, ia: Uint32Array, b: Solid, ib: Uint32Array, box: THREE.Box3): Touch[] {
  if (!ia.length || !ib.length) return [];
  const tree = new MeshBVH(geometry(b.vertices, ib.slice())), [p, q, r] = [new V(), new V(), new V()], n = new V(), all: Touch[] = [];
  let total = 0;
  const areas = new Float64Array(ia.length / 3);
  for (let i = 0; i < areas.length; i++) {
    p.fromArray(a.vertices, ia[i * 3] * 3); q.fromArray(a.vertices, ia[i * 3 + 1] * 3); r.fromArray(a.vertices, ia[i * 3 + 2] * 3);
    total += areas[i] = q.sub(p).cross(r.sub(p)).length() / 2;
  }
  const step = Math.max(total / 2500, 0.002), hit = { point: new V(), distance: 0, faceIndex: 0 };
  let owed = 0;
  for (let i = 0; i < areas.length; i++) {
    owed += areas[i];
    const count = Math.min(60, Math.floor(owed / step));
    if (!count) continue;
    owed -= count * step;
    p.fromArray(a.vertices, ia[i * 3] * 3); q.fromArray(a.vertices, ia[i * 3 + 1] * 3).sub(p); r.fromArray(a.vertices, ia[i * 3 + 2] * 3).sub(p);
    n.copy(q).cross(r).normalize();
    for (let k = 0; k < count; k++) {
      let u = (0.5 + k * 0.7548777) % 1, w = (0.5 + k * 0.5698403) % 1;
      if (u + w > 1) { u = 1 - u; w = 1 - w; }
      const at = p.clone().addScaledVector(q, u).addScaledVector(r, w);
      if (!box.containsPoint(at) || !tree.closestPointToPoint(at, hit, 0, LOOSE)) continue;
      if (hit.distance > 1e-3 && hit.point.clone().sub(at).dot(n) < 0.5 * hit.distance) continue;     // the far side of a thin wall
      all.push({ p: at, n: n.clone(), w: step, gap: hit.distance });
    }
  }
  return all;
}

/** The free motions of surfaces that slide on each other: turns `r` and shifts `t` that cross no surface. */
function freedoms(points: Touch[]) {
  const c = new V(), sum = points.reduce((s, x) => { c.addScaledVector(x.p, x.w); return s + x.w; }, 0);
  c.divideScalar(sum);
  const size = Math.sqrt(points.reduce((s, x) => s + x.w * x.p.distanceToSquared(c), 0) / sum) || 1;
  const m = Array.from({ length: 6 }, () => new Array(6).fill(0));
  for (const { p, n, w } of points) {
    const arm = p.clone().sub(c).divideScalar(size).cross(n), row = [arm.x, arm.y, arm.z, n.x, n.y, n.z];
    for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) m[i][j] += row[i] * row[j] * w / sum;
  }
  return { c, size, free: eigen(m).filter((e) => e.value < 0.012).map(({ vector: x }) => ({ r: new V(x[0], x[1], x[2]).divideScalar(size), t: new V(x[3], x[4], x[5]), turn: Math.hypot(x[0], x[1], x[2]) })) };
}

/** Trying turns takes time. When this much of it is gone, ms, what was not tried counts as free. */
const PATIENCE = 6000;
/** Points spread evenly over a surface. */
export function spread(vertices: Float32Array, ix: Uint32Array, count: number): THREE.Vector3[] {
  const [p, q, r] = [new V(), new V(), new V()], areas = new Float64Array(ix.length / 3), out: THREE.Vector3[] = [];
  let total = 0, owed = 0;
  const corner = (i: number) => { p.fromArray(vertices, ix[i * 3] * 3); q.fromArray(vertices, ix[i * 3 + 1] * 3).sub(p); r.fromArray(vertices, ix[i * 3 + 2] * 3).sub(p); };
  for (let i = 0; i < areas.length; i++) { corner(i); total += areas[i] = q.clone().cross(r).length(); }
  for (let i = 0; i < areas.length; i++) {
    owed += areas[i] * count / total;
    if (owed < 1) continue;
    corner(i);
    for (let k = 0; owed >= 1; k++, owed--) {
      let u = (0.5 + k * 0.7548777) % 1, w = (0.5 + k * 0.5698403) % 1;
      if (u + w > 1) { u = 1 - u; w = 1 - w; }
      out.push(p.clone().addScaledVector(q, u).addScaledVector(r, w));
    }
  }
  return out;
}
type Hits = (move: THREE.Matrix4) => boolean;
/** Do two shapes cross when one is moved? Dense meshes are compared at points of their surfaces: every pair of
 * triangles takes minutes, and a crossing smaller than the spacing of the points is no reason for a joint to stop. */
export function crossing(a: Float32Array, ia: Uint32Array, b: Float32Array, ib: Uint32Array): Hits {
  const still = new MeshBVH(geometry(a, ia.slice())), moving = geometry(b, ib.slice()), tree = moving.boundsTree = new MeshBVH(moving);
  const exact: Hits = (m) => still.intersectsGeometry(moving, m);
  if (ia.length + ib.length < 3 * 6000) return exact;
  const REACH = 1, at = new V(), [p, q, r] = [new V(), new V(), new V()], hit = { point: new V(), distance: 0, faceIndex: 0 };
  const inside = (t: MeshBVH) => {
    const { index, attributes: { position } } = t.geometry, box = t.getBoundingBox(new THREE.Box3());
    return (x: THREE.Vector3, m: THREE.Matrix4) => {
      if (!box.containsPoint(at.copy(x).applyMatrix4(m)) || !t.closestPointToPoint(at, hit, 0, REACH) || hit.distance < 0.03) return false;
      const f = hit.faceIndex * 3;
      p.fromBufferAttribute(position, index!.getX(f)); q.fromBufferAttribute(position, index!.getX(f + 1)).sub(p); r.fromBufferAttribute(position, index!.getX(f + 2)).sub(p);
      return at.sub(hit.point).dot(q.cross(r).normalize()) < -0.7 * hit.distance;
    };
  };
  const inA = inside(still), inB = inside(tree), own = spread(a, ia, 1200), other = spread(b, ib, 1200);
  // Faces inside a wall make a point look wrong where it is not: only the triangles can say that they cross. They
  // are quick to find a crossing and slow to find none, and that part the points take over.
  return (m) => { const back = m.clone().invert(); return (other.some((x) => inA(x, m)) || own.some((x) => inB(x, back))) && exact(m); };
}
/** How far b swings before the shapes around the joint meet. */
function sweep(hits: Hits, move: (x: number) => THREE.Matrix4, step: number, most: number, spent: { ms: number }): [number, number] {
  const start = performance.now();
  const go = (sign: number) => {
    let x = 0;
    // Big strides, then a small one where it stopped.
    for (const s of [step * 4, step]) while (x + s <= most + 1e-6 && (spent.ms + performance.now() - start > PATIENCE || !hits(move(sign * (x + s))))) x += s;
    return sign * x;
  };
  const limits: [number, number] = [go(-1), go(1)];
  spent.ms += performance.now() - start;
  return limits;
}

export function joints(parts: Solid[]): Joint[] {
  const boxes = parts.map((p) => new THREE.Box3().setFromArray(p.vertices)), found: Joint[] = [], spent = { ms: 0 };
  for (let a = 0; a < parts.length; a++) for (let b = a + 1; b < parts.length; b++) {
    const box = boxes[a].clone().expandByScalar(LOOSE).intersect(boxes[b].clone().expandByScalar(LOOSE));
    if (box.isEmpty()) continue;
    const ia = near(parts[a], box), ib = near(parts[b], box);
    if (!ia.length || !ib.length) continue;
    if (crossing(parts[a].vertices, ia, parts[b].vertices, ib)(new THREE.Matrix4())) {
      found.push({ a, b, kind: 'fixed', at: box.getCenter(new V()), axis: new V(0, 0, 1) });
      continue;
    }
    const points = [...facing(parts[a], ia, parts[b], ib, box), ...facing(parts[b], ib, parts[a], ia, box).map((x) => ({ ...x, n: x.n.negate() }))];
    if (points.reduce((s, x) => s + x.w, 0) < 4) continue;
    const { c, free } = freedoms(points), close = points.map((x) => x.gap).sort((x, y) => x - y)[Math.floor(points.length * 0.1)];
    const span = new THREE.Box3().setFromPoints(points.map((x) => x.p)), around = span.clone().expandByScalar(span.getSize(new V()).length() * 0.35 + 1);
    const base: Joint = { a, b, kind: 'fixed', at: c, axis: new V(0, 0, 1) };
    if (close < TIGHT) { found.push(base); continue; }
    const hits = crossing(parts[a].vertices, near(parts[a], around), parts[b].vertices, near(parts[b], around));
    const about = (at: THREE.Vector3, axis: THREE.Vector3) => (x: number) => new THREE.Matrix4().makeTranslation(at.x, at.y, at.z)
      .multiply(new THREE.Matrix4().makeRotationAxis(axis, x)).multiply(new THREE.Matrix4().makeTranslation(-at.x, -at.y, -at.z));
    const hinge = (at: THREE.Vector3, axis: THREE.Vector3): Joint => {
      const limits = sweep(hits, about(at, axis), Math.PI / 45, Math.PI, spent);
      return { ...base, kind: 'hinge', at, axis, limits: limits[1] - limits[0] > 6.2 ? undefined : limits };
    };
    const turns = free.filter((f) => f.turn > 0.35), pivot = (f: { r: THREE.Vector3; t: THREE.Vector3 }) => c.clone().add(f.r.clone().cross(f.t).divideScalar(f.r.lengthSq()));
    if (free.length === 3 && turns.length === 3) {
      // Every turn is free: a ball. Its centre is where no turn shifts anything.
      // (Each turn only tells where it is across its own axis, hence the least squares.)
      const m = new THREE.Matrix3().set(0, 0, 0, 0, 0, 0, 0, 0, 0), at = new V();
      for (const { r, t } of turns) {
        const l = r.lengthSq(), e = [r.x, r.y, r.z];
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m.elements[i + j * 3] += (i === j ? l : 0) - e[i] * e[j];
        at.add(r.clone().cross(t));
      }
      at.applyMatrix3(m.invert()).add(c);
      // It points from the socket to the rest of the part, and swings to the nearest edge.
      const axis = boxes[b].getCenter(new V()).sub(at);
      if (axis.length() < 0.5) axis.set(0, 0, 1);
      axis.normalize();
      const side = new V(Math.abs(axis.x) < 0.8 ? 1 : 0, Math.abs(axis.x) < 0.8 ? 0 : 1, 0).cross(axis).normalize(), up = side.clone().cross(axis);
      const most = Math.min(...[side, up].flatMap((way) => sweep(hits, about(at, way), Math.PI / 45, Math.PI / 2, spent).map(Math.abs)));
      found.push({ ...base, kind: 'ball', at, axis, limits: [0, most] });
    } else if (free.length > 2) continue;       // flat faces lying on each other: two separate things
    else if (turns.length) {
      const f = turns.reduce((x, y) => (y.turn > x.turn ? y : x));
      found.push(hinge(pivot(f), f.r.clone().normalize()));
    } else if (free.length) {
      const axis = free[0].t.clone().normalize(), long = span.getSize(new V()).length();
      found.push({ ...base, kind: 'slide', axis, limits: sweep(hits, (x) => new THREE.Matrix4().makeTranslation(axis.x * x, axis.y * x, axis.z * x), long / 40, long, spent) });
    } else {
      // Rattling hooks and loops, as in articulated animals: they swing about whichever axis gives most room.
      const best = [new V(0, 0, 1), new V(0, 1, 0), new V(1, 0, 0)].map((axis) => hinge(c, axis))
        .reduce((x, y) => (room(y) > room(x) * 1.2 ? y : x));
      found.push(room(best) > 0.06 ? best : base);
    }
  }
  return found;
}
export const room = (j: Joint) => (j.limits ? j.limits[1] - j.limits[0] : 2 * Math.PI);
