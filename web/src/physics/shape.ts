// What a mesh means physically: solid pieces for an open shell, pockets made for magnets, and gears.
// All lengths are millimetres.
import * as THREE from 'three';
import { ConvexHull } from 'three/examples/jsm/math/ConvexHull.js';
import type { Solid } from './sim';

const V = THREE.Vector3;

type Net = { /** x, y, z of every vertex */ at: Float64Array; /** three vertices a triangle */ tri: Uint32Array; count: number };
const nets = new WeakMap<Solid, Net>();
/** Same vertices, once. Asked for several times on the way, so the answer is kept with the solid. */
function merge(solid: Solid): Net {
  const old = nets.get(solid);
  if (old) return old;
  const { vertices: v, indices: ix } = solid, n = v.length / 3, map = new Uint32Array(n), at = new Float64Array(v.length);
  // One number per grid point: 17 bits a side, so very large models use a slightly coarser grid.
  const box = new THREE.Box3().setFromArray(v), size = box.getSize(new V()), { x: x0, y: y0, z: z0 } = box.min;
  const cell = Math.max(1e-3, Math.max(size.x, size.y, size.z) / 131000);
  const slots = 2 ** Math.ceil(Math.log2(n * 2 + 2)), keys = new Float64Array(slots).fill(-1), owner = new Uint32Array(slots);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.round((v[i * 3] - x0) / cell), b = Math.round((v[i * 3 + 1] - y0) / cell), c = Math.round((v[i * 3 + 2] - z0) / cell);
    const key = (a * 131072 + b) * 131072 + c;
    let k = (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791)) & (slots - 1);
    while (keys[k] !== -1 && keys[k] !== key) k = (k + 1) & (slots - 1);
    if (keys[k] === -1) {
      keys[k] = key; owner[k] = count;
      at[count * 3] = v[i * 3]; at[count * 3 + 1] = v[i * 3 + 1]; at[count * 3 + 2] = v[i * 3 + 2];
      count++;
    }
    map[i] = owner[k];
  }
  const tri = new Uint32Array(ix.length);
  let m = 0;
  for (let i = 0; i < ix.length; i += 3) {
    const a = map[ix[i]], b = map[ix[i + 1]], c = map[ix[i + 2]];
    if (a !== b && b !== c && a !== c) { tri[m++] = a; tri[m++] = b; tri[m++] = c; }
  }
  const net = { at: at.slice(0, count * 3), tri: tri.slice(0, m), count };
  nets.set(solid, net);
  return net;
}
/** For every side of every triangle (side k runs from corner k to the next) the sides that share its edge, as a
 * ring: `next[side]` leads to the next of them, and to itself when there is no other. */
function sides({ tri, count }: Net): Uint32Array {
  const from = new Uint32Array(count + 1), n = tri.length, next = new Uint32Array(n), low = new Uint32Array(n), high = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const p = tri[i], q = tri[i % 3 === 2 ? i - 2 : i + 1];
    low[i] = Math.min(p, q); high[i] = Math.max(p, q); next[i] = i;
    from[low[i] + 1]++;
  }
  for (let i = 0; i < count; i++) from[i + 1] += from[i];
  const put = from.slice(), list = new Uint32Array(n);
  for (let i = 0; i < n; i++) list[put[low[i]]++] = i;
  for (let v = 0; v < count; v++) for (let a = from[v]; a < from[v + 1]; a++) for (let b = a + 1; b < from[v + 1]; b++) {
    const i = list[a], j = list[b];
    // Joining each side only to the first later one links them all into one ring.
    if (high[i] === high[j]) { const t = next[i]; next[i] = next[j]; next[j] = t; break; }
  }
  return next;
}

/** A surface with real holes in it encloses nothing: scans and reference models often are such shells. */
export function open(solid: Solid): boolean {
  const next = sides(merge(solid));
  let loose = 0;
  for (let i = 0; i < next.length; i++) if (next[i] === i) loose++;
  return loose > (loose + (next.length - loose) / 2) * 0.002;
}

/** The part of a triangle inside [lo, hi] along one axis. */
function clip(poly: THREE.Vector3[], axis: number, lo: number, hi: number): THREE.Vector3[] {
  for (const [limit, sign] of [[lo, 1], [hi, -1]]) {
    const out: THREE.Vector3[] = [];
    poly.forEach((p, i) => {
      const q = poly[(i + 1) % poly.length], a = (p.getComponent(axis) - limit) * sign, b = (q.getComponent(axis) - limit) * sign;
      if (a >= 0) out.push(p);
      if ((a > 0 && b < 0) || (a < 0 && b > 0)) out.push(p.clone().lerp(q, a / (a - b)));
    });
    poly = out;
  }
  return poly;
}

/** Slivers and flat scraps have no inside. */
function thick(points: Float32Array): boolean {
  const p = Array.from({ length: points.length / 3 }, (_, i) => new V().fromArray(points, i * 3)), n = new V(), w = new V();
  const far = (f: (q: THREE.Vector3) => number) => p.reduce((a, b) => (f(b) > f(a) ? b : a));
  const b = far((q) => q.distanceToSquared(p[0])), line = b.clone().sub(p[0]);
  const c = far((q) => n.copy(q).sub(p[0]).cross(line).lengthSq());
  n.copy(c).sub(p[0]).cross(line);
  if (n.length() < 0.2 * line.length()) return false;
  n.normalize();
  return Math.abs(w.copy(far((q) => Math.abs(w.copy(q).sub(p[0]).dot(n)))).sub(p[0]).dot(n)) > 0.1;
}

/** Solid columns through the thin direction of a shell: each is convex, together they follow its outside
 * to within what the surface bends across one column. */
export function columns(solids: Solid[], across = 16): Float32Array[] {
  const box = new THREE.Box3();
  for (const s of solids) box.union(new THREE.Box3().setFromArray(s.vertices));
  const size = box.getSize(new V()).toArray(), thin = size.indexOf(Math.min(...size));
  const [u, w] = [0, 1, 2].filter((k) => k !== thin), cell = Math.max(size[u], size[w]) / across, lo = box.min.toArray();
  // The outermost points in evenly spread directions describe a column well enough, and keep contact quick.
  const D = 32, ways = Array.from({ length: D }, (_, i) => { const y = 1 - (2 * i + 1) / D, r = Math.sqrt(1 - y * y), a = i * 2.399963; return [r * Math.cos(a), y, r * Math.sin(a)]; });
  const cells = new Map<number, { far: Float32Array; at: Float32Array }>();
  for (const s of solids) {
    const p = [0, 1, 2].map(() => new V());
    for (let i = 0; i < s.indices.length; i += 3) {
      p.forEach((q, k) => q.fromArray(s.vertices, s.indices[i + k] * 3));
      const cellOf = (k: number, pick: (...n: number[]) => number) => Math.floor((pick(p[0].getComponent(k), p[1].getComponent(k), p[2].getComponent(k)) - lo[k]) / cell);
      const a0 = cellOf(u, Math.min), a1 = cellOf(u, Math.max), b0 = cellOf(w, Math.min), b1 = cellOf(w, Math.max);
      for (let a = a0; a <= a1; a++) for (let b = b0; b <= b1; b++) {
        let part: THREE.Vector3[] = p;
        if (a0 !== a1) part = clip(part, u, lo[u] + a * cell, lo[u] + (a + 1) * cell);
        if (b0 !== b1 && part.length) part = clip(part, w, lo[w] + b * cell, lo[w] + (b + 1) * cell);
        if (!part.length) continue;
        const key = a * 4096 + b, c = cells.get(key) || { far: new Float32Array(D).fill(-Infinity), at: new Float32Array(D * 3) };
        cells.set(key, c);
        for (const { x, y, z } of part) for (let d = 0; d < D; d++) {
          const w = ways[d], far = w[0] * x + w[1] * y + w[2] * z;
          if (far > c.far[d]) { c.far[d] = far; c.at[d * 3] = x; c.at[d * 3 + 1] = y; c.at[d * 3 + 2] = z; }
        }
      }
    }
  }
  return [...cells.values()].map((c) => c.at).filter(thick);
}

/** The same surface with fewer triangles, for collisions: one original vertex per grid cell, the one at the
 * sharpest corner, so flat faces and edges stay exactly where they are. */
export function thin(solid: Solid, cell: number): Solid {
  const { at, tri, count } = merge(solid), sum = new Float64Array(count * 3), total = new Float64Array(count);
  for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t] * 3, b = tri[t + 1] * 3, c = tri[t + 2] * 3;
    const ux = at[b] - at[a], uy = at[b + 1] - at[a + 1], uz = at[b + 2] - at[a + 2], wx = at[c] - at[a], wy = at[c + 1] - at[a + 1], wz = at[c + 2] - at[a + 2];
    const x = uy * wz - uz * wy, y = uz * wx - ux * wz, z = ux * wy - uy * wx, l = Math.hypot(x, y, z);
    for (let k = 0; k < 3; k++) { const i = tri[t + k]; sum[i * 3] += x; sum[i * 3 + 1] += y; sum[i * 3 + 2] += z; total[i] += l; }
  }
  const flat = (i: number) => Math.hypot(sum[i * 3], sum[i * 3 + 1], sum[i * 3 + 2]) / (total[i] || 1);
  const pick = new Map<string, number>(), cells: string[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const k = cells[i] = Math.floor(at[i * 3] / cell) + ',' + Math.floor(at[i * 3 + 1] / cell) + ',' + Math.floor(at[i * 3 + 2] / cell), j = pick.get(k);
    if (j === undefined || flat(i) < flat(j)) pick.set(k, i);
  }
  const chosen = cells.map((k) => pick.get(k)!), used = new Int32Array(count).fill(-1), vertices: number[] = [], indices: number[] = [];
  const put = (i: number) => { if (used[i] < 0) { used[i] = vertices.length / 3; vertices.push(at[i * 3], at[i * 3 + 1], at[i * 3 + 2]); } return used[i]; };
  for (let t = 0; t < tri.length; t += 3) {
    const a = chosen[tri[t]], b = chosen[tri[t + 1]], c = chosen[tri[t + 2]];
    if (a !== b && b !== c && a !== c) indices.push(put(a), put(b), put(c));
  }
  return { vertices: new Float32Array(vertices), indices: new Uint32Array(indices) };
}

export type Pocket = {
  /** middle of the magnet, resting on the bottom of the pocket */
  center: THREE.Vector3;
  /** out of the pocket */
  open: THREE.Vector3;
  quaternion: THREE.Quaternion;
  /** nominal magnet: block [x, y, thickness], or a disc */
  size: [number, number, number];
  round: boolean;
};

/** Blind recesses with a flat bottom and straight walls, wide for their depth: where magnets are glued in.
 * `zoom`: how much larger than `solid` it is made; the answer is for that size. */
export function pockets(solid: Solid, zoom = 1): Pocket[] {
  const own = merge(solid), net = zoom === 1 ? own : { ...own, at: own.at.map((v) => v * zoom) }, next = sides(net), T = net.tri.length / 3, normal = new Float64Array(T * 3), area = new Float64Array(T);
  const at = (i: number) => new V().fromArray(net.at, i * 3), tri = (t: number) => net.tri.subarray(t * 3, t * 3 + 3), facing = (t: number) => new V().fromArray(normal, t * 3);
  for (let t = 0; t < T; t++) {
    const p = net.at, a = net.tri[t * 3] * 3, b = net.tri[t * 3 + 1] * 3, c = net.tri[t * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2], wx = p[c] - p[a], wy = p[c + 1] - p[a + 1], wz = p[c + 2] - p[a + 2];
    const x = uy * wz - uz * wy, y = uz * wx - ux * wz, z = ux * wy - uy * wx, l = Math.hypot(x, y, z);
    area[t] = l / 2;
    if (l) { normal[t * 3] = x / l; normal[t * 3 + 1] = y / l; normal[t * 3 + 2] = z / l; }
  }
  // Flat faces.
  const root = Uint32Array.from({ length: T }, (_, i) => i);
  const find = (i: number) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i; };
  for (let s = 0; s < next.length; s++) {
    const i = Math.floor(s / 3), j = Math.floor(next[s] / 3);
    if (i !== j && normal[i * 3] * normal[j * 3] + normal[i * 3 + 1] * normal[j * 3 + 1] + normal[i * 3 + 2] * normal[j * 3 + 2] > 0.9999) root[find(i)] = find(j);
  }
  const sizes = new Float64Array(T), faces = new Map<number, number[]>();
  for (let i = 0; i < T; i++) sizes[find(i)] += area[i];
  // Only faces of a fitting size can be the bottom of one, but any can be a wall.
  const members = (k: number) => {
    if (!faces.size) for (let i = 0; i < T; i++) { const r = find(i), list = faces.get(r); if (list) list.push(i); else faces.set(r, [i]); }
    return faces.get(k)!;
  };

  const found: Pocket[] = [];
  const nominal = (mm: number) => Math.floor((mm + 0.05) * 2) / 2;
  for (let k = 0; k < T; k++) {
    const total = sizes[k];
    if (total < 7 || total > 3000) continue;
    const list = members(k), n = facing(list.reduce((a, b) => (area[b] > area[a] ? b : a)));
    const mine = new Set(list), rim: [number, number, number][] = [];
    let blind = true;
    for (const i of list) for (let k = 0; k < 3 && blind; k++) {
      const side = i * 3 + k, p = net.tri[side], q = net.tri[i * 3 + (k + 1) % 3];
      let wall: number | undefined;
      for (let s = next[side]; s !== side && wall === undefined; s = next[s]) if (!mine.has(Math.floor(s / 3))) wall = Math.floor(s / 3);
      if (wall === undefined) { blind = next[side] !== side; continue; }
      const top = tri(wall).find((x) => x !== p && x !== q)!;
      blind = Math.abs(facing(wall).dot(n)) < 0.05 && at(top).sub(at(p)).dot(n) > 0.05;
      rim.push([p, q, wall]);
    }
    if (!blind || rim.length < 4) continue;
    let depth = Infinity;
    const base = at(rim[0][0]).dot(n);
    for (const [, , wall] of rim) depth = Math.min(depth, members(find(wall)).reduce((m, j) => Math.max(m, ...[...tri(j)].map((x) => at(x).dot(n) - base)), -Infinity));
    // Rectangle along its longest edge, or a disc.
    const [p, q] = rim.reduce((a, b) => (at(b[0]).distanceTo(at(b[1])) > at(a[0]).distanceTo(at(a[1])) ? b : a));
    const x = at(q).sub(at(p)).normalize(), y = n.clone().cross(x), box = new THREE.Box2();
    for (const [a] of rim) box.expandByPoint(new THREE.Vector2(at(a).dot(x), at(a).dot(y)));
    const [w, l] = box.getSize(new THREE.Vector2()).toArray(), mid = box.getCenter(new THREE.Vector2());
    const round = rim.length > 10 && Math.abs(w / l - 1) < 0.05 && Math.abs(total / (Math.PI / 4 * w * l) - 1) < 0.04;
    if (!round && total / (w * l) < 0.97) continue;
    const size: Pocket['size'] = [nominal(w), nominal(l), nominal(depth)];
    if (Math.min(w, l) < 2.9 || Math.max(w, l) > 60 || size[2] < 1 || size[2] > 12 || depth > 1.2 * Math.min(w, l)) continue;
    found.push({ open: n.clone(), size, round, quaternion: new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, n)),
      center: x.clone().multiplyScalar(mid.x).addScaledVector(y, mid.y).addScaledVector(n, base + size[2] / 2) });
  }
  return found;
}

export type Member = {
  /** which of the given parts */
  index: number;
  center: THREE.Vector3; radius: number; half: number;
  /** its turn, and its travel around the main axis, for one turn of the middle gear */
  spin: number; orbit: number;
};
export type Train = { center: THREE.Vector3; axis: THREE.Vector3; teeth: { sun: number; planet: number; ring: number }; members: Member[] };

/** Directions in an outline, and the sine of each. */
const N = 1440, WAVE = Float64Array.from({ length: N }, (_, i) => Math.sin(2 * Math.PI * i / N));
/** Outline of a part halfway up, as seen along an axis: its middle and the radius in every direction. */
function outline(solid: Solid, axis: number) {
  const { vertices: v, indices: ix } = solid, u = (axis + 1) % 3, w = (axis + 2) % 3;
  const box = new THREE.Box3().setFromArray(v), lo = box.min.getComponent(axis), hi = box.max.getComponent(axis);
  const level = (lo + hi) / 2 + (hi - lo) * 0.0137;      // off any edge exactly halfway
  const lines: number[][] = [];
  for (let i = 0; i < ix.length; i += 3) {
    const p = [0, 1, 2].map((k) => ix[i + k] * 3), cut: number[][] = [];
    for (let k = 0; k < 3; k++) {
      const a = p[k], b = p[(k + 1) % 3], da = v[a + axis] - level, db = v[b + axis] - level;
      if ((da > 0) !== (db > 0)) { const t = da / (da - db); cut.push([v[a + u] + (v[b + u] - v[a + u]) * t, v[a + w] + (v[b + w] - v[a + w]) * t, da > 0 ? 1 : 0]); }
    }
    if (cut.length === 2) lines.push(cut[0][2] ? [cut[0][0], cut[0][1], cut[1][0], cut[1][1]] : [cut[1][0], cut[1][1], cut[0][0], cut[0][1]]);
  }
  let area = 0, x = 0, y = 0;
  for (const [a, b, c, d] of lines) { const k = a * d - c * b; area += k; x += (a + c) * k; y += (b + d) * k; }
  if (Math.abs(area) < 1) return;
  x /= 3 * area; y /= 3 * area;
  const outer = new Float32Array(N), inner = new Float32Array(N).fill(Infinity);
  for (const [a, b, c, d] of lines) {
    const steps = Math.min(200, Math.ceil(Math.hypot(c - a, d - b) / 0.05) + 1);
    for (let i = 0; i <= steps; i++) {
      const p = a + (c - a) * i / steps - x, q = b + (d - b) * i / steps - y, r = Math.hypot(p, q);
      const at = Math.floor((Math.atan2(q, p) / (2 * Math.PI) + 1) * N) % N;
      outer[at] = Math.max(outer[at], r);
      inner[at] = Math.min(inner[at], r);
    }
  }
  const center = new V().setComponent(u, x).setComponent(w, y).setComponent(axis, (lo + hi) / 2);
  return { center, outer, inner, half: (hi - lo) / 2 };
}

/** How much of a radius profile repeats `k` times a turn, for k = 1 to 160. */
function rhythm(profile: Float32Array) {
  const known = [...profile].map((r, i) => [r, i]).filter(([r]) => r > 0 && r < Infinity);
  const mean = known.reduce((s, [r]) => s + r, 0) / known.length, power: number[] = [];
  let all = 0;
  for (const [r] of known) all += (r - mean) ** 2;
  for (let k = 1; k <= 160; k++) {
    let a = 0, b = 0;
    for (const [r, i] of known) { const t = k * i % N; a += (r - mean) * WAVE[(t + N / 4) % N]; b += (r - mean) * WAVE[t]; }
    power.push(2 * (a * a + b * b) / known.length / all);
  }
  return { mean, power, depth: all / known.length, whole: known.length > profile.length * 0.6 };
}
function teeth(profile: Float32Array): { count: number; mean: number } | undefined {
  const { mean, power, depth, whole } = rhythm(profile), best = power.indexOf(Math.max(...power));
  return whole && best >= 5 && power[best] > 0.45 && depth > 0.01 ? { count: best + 1, mean } : undefined;
}

/** A planetary set: a middle gear, planets evenly around it, and a toothed ring that holds them. The ring's
 * tooth count follows from the others; openings in its wall can hide it from a direct count. */
export function train(parts: Solid[]): Train | undefined {
  if (parts.length < 4) return;
  for (const axis of [2, 1, 0]) {
    const seen = parts.map((p) => outline(p, axis)), gears = seen.map((s) => s && teeth(s.outer));
    const apart = (i: number, j: number) => seen[i]!.center.clone().sub(seen[j]!.center).setComponent(axis, 0).length();
    for (const [s, sun] of gears.entries()) {
      if (!sun) continue;
      const near = gears.flatMap((g, i) => (g && i !== s && Math.abs(apart(i, s) / (sun.mean + g.mean) - 1) < 0.1 ? [i] : []));
      const count = near.length ? gears[near[0]]!.count : 0, planets = near.filter((i) => gears[i]!.count === count);
      const rim = sun.count + 2 * count;
      if (planets.length < 2 || (sun.count + rim) % planets.length) continue;
      const reach = apart(planets[0], s) + gears[planets[0]]!.mean;
      const ring = seen.findIndex((o, i) => {
        if (!o || i === s || planets.includes(i) || apart(i, s) > 1) return false;
        const r = Math.min(...o.inner);
        return Math.abs(r / reach - 1) < 0.1 && rhythm(o.inner).power[rim - 1] > 0.1;
      });
      if (ring < 0) continue;
      const orbit = sun.count / (sun.count + rim);
      const member = (i: number, spin: number, turn: number): Member =>
        ({ index: i, center: seen[i]!.center, radius: Math.max(...seen[i]!.outer), half: seen[i]!.half, spin, orbit: turn });
      return { center: seen[s]!.center, axis: new V().setComponent(axis, 1), teeth: { sun: sun.count, planet: count, ring: rim },
        members: [member(s, 1, 0), ...planets.map((i) => member(i, orbit * (1 - rim / count), orbit))] };
    }
  }
}

/** What a solid is to the ground: the corners of its convex hull, thinned where there are very many, since the
 * engine looks at each of them in every step, and points to stand on. Any unit.
 * Those are spread along the rim of each large flat face of the hull with more than four corners: the engine
 * supports a face by four neighbouring corners, on which a round base would rock for ever.
 * Each is a corner and the way, in units of the inset, to go inside from there. */
export type Foot = { at: THREE.Vector3; way: THREE.Vector3 };
export function husk(vertices: Float32Array): { hull: Float32Array; feet: Foot[] } {
  const points: THREE.Vector3[] = [], seen = new Set<string>();
  for (let i = 0; i < vertices.length; i += 3) {
    const p = new THREE.Vector3().fromArray(vertices, i), key = p.toArray().map((v) => v.toFixed(4)).join();
    if (!seen.has(key)) { seen.add(key); points.push(p); }
  }
  if (points.length < 9) return { hull: vertices, feet: [] };
  const size = new THREE.Box3().setFromPoints(points).getSize(new THREE.Vector3()).length(), tight = size * 1e-3, corner = new Set<THREE.Vector3>();
  type Face = { n: THREE.Vector3; d: number; area: number; rim: Set<THREE.Vector3> };
  const faces: Face[] = [], e = new THREE.Vector3(), f = new THREE.Vector3();
  for (const face of new ConvexHull().setFromPoints(points).faces) {
    const corners: THREE.Vector3[] = [];
    let edge = face.edge;
    do { corners.push(edge.head().point); corner.add(edge.head().point); edge = edge.next!; } while (edge !== face.edge);
    let area = 0;
    for (let i = 2; i < corners.length; i++) area += e.copy(corners[i - 1]).sub(corners[0]).cross(f.copy(corners[i]).sub(corners[0])).length() / 2;
    let flat = faces.find((o) => o.n.dot(face.normal) > 0.9998 && corners.every((c) => Math.abs(c.dot(o.n) - o.d) < tight));
    if (!flat) faces.push(flat = { n: face.normal.clone(), d: corners[0].dot(face.normal), area: 0, rim: new Set() });
    flat.area += area;
    for (const c of corners) flat.rim.add(c);
  }
  let kept = [...corner];
  if (kept.length > MOST) {
    // The outermost corner in evenly spread directions, and every corner of the faces it can lie on.
    const some = new Set(faces.filter((o) => o.area > 0.004 * size * size).flatMap((o) => (o.rim.size > 40 ? [] : [...o.rim])));
    for (let i = 0; i < MOST; i++) {
      const y = 1 - (2 * i + 1) / MOST, r = Math.sqrt(1 - y * y), a = i * 2.399963;
      e.set(r * Math.cos(a), y, r * Math.sin(a));
      let best = kept[0], far = -Infinity;
      for (const p of kept) { const d = p.dot(e); if (d > far) { far = d; best = p; } }
      some.add(best);
    }
    kept = [...some];
  }
  const feet = faces.filter((o) => o.rim.size > 4 && o.area > 0.02 * size * size).sort((a, b) => b.area - a.area).slice(0, 8).flatMap(({ n, rim }) => {
    const all = [...rim], mid = all.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(all.length);
    const x = new THREE.Vector3(Math.abs(n.x) < 0.8 ? 1 : 0, Math.abs(n.x) < 0.8 ? 0 : 1, 0).cross(n).normalize(), y = n.clone().cross(x), picked = new Set<THREE.Vector3>();
    for (let i = 0; i < 8; i++) {
      const way = x.clone().multiplyScalar(Math.cos(i * Math.PI / 4)).addScaledVector(y, Math.sin(i * Math.PI / 4));
      picked.add(all.reduce((a, b) => (b.dot(way) > a.dot(way) ? b : a)));
    }
    return [...picked].map((p) => ({ at: p.clone(), way: mid.clone().sub(p).normalize().sub(n) }));
  });
  return { hull: new Float32Array(kept.flatMap((p) => p.toArray())), feet };
}
const MOST = 120;
