// Geometry work that is too slow for a headset frame. Pure functions: they run in worker.ts, or
// inline where there is no Worker (unit checks).
import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshBVH } from 'three-mesh-bvh';

const V = T.Vector3;

/** A flat region of a piece: centre, normal and a bounding rectangle, in the piece's design mm. */
export type Facet = { c: number[]; n: number[]; u: number[]; v: number[]; hu: number; hv: number; area: number };
export type Raw = { id: string; position: Float32Array; normal?: Float32Array; index?: Uint32Array; matrix: number[] };
export type Baked = {
  meshes: { id: string; position: Float32Array; normal: Float32Array; index: Uint32Array | Uint16Array; roots: ArrayBuffer[]; edges?: Float32Array }[];
  facets: Facet[];
  /** Points spread over the surface, for shapes without flat faces. */
  samples: Float32Array;
};

const FACETS = 36, SAMPLES = 180;

/** Large flat regions, found by hashing triangle planes. Coplanar islands (feet, rims) count as one. */
export function flats(meshes: { position: ArrayLike<number>; index: ArrayLike<number> }[]): Facet[] {
  type Plane = { n: T.Vector3; area: number; id: number };
  const planes = new Map<string, Plane>(), list: Plane[] = [], owner: Int32Array[] = [];
  const a = new V(), b = new V(), c = new V(), n = new V();
  let total = 0;
  for (const { position: p, index } of meshes) {
    const own = new Int32Array(index.length / 3).fill(-1);
    owner.push(own);
    for (let t = 0; t < own.length; t++) {
      a.fromArray(p as number[], index[t*3] * 3); b.fromArray(p as number[], index[t*3+1] * 3); c.fromArray(p as number[], index[t*3+2] * 3);
      n.copy(b).sub(a).cross(c.sub(a));
      const area = n.length() / 2;
      if (area < 1e-9) continue;
      total += area;
      n.divideScalar(area * 2);
      const key = Math.round(n.x * 40) + ',' + Math.round(n.y * 40) + ',' + Math.round(n.z * 40) + ',' + Math.round(n.dot(a) * 8);
      let plane = planes.get(key);
      if (!plane) { planes.set(key, plane = { n: new V(), area: 0, id: list.length }); list.push(plane); }
      plane.n.addScaledVector(n, area);
      plane.area += area;
      own[t] = plane.id;
    }
  }
  const best = list.filter(f => f.area > total * .002).sort((x, y) => y.area - x.area).slice(0, FACETS);
  const slot = new Map(best.map((f, i) => [f.id, i]));
  const frames = best.map(f => {
    f.n.normalize();
    // CAD faces follow the model's axes, so edges line up with these.
    const { x, y, z } = f.n, k = [x, y, z].map(Math.abs), axis = k.indexOf(Math.min(...k));
    const u = new V().setComponent(axis, 1).cross(f.n).normalize(), v = f.n.clone().cross(u);
    return { u, v, box: new T.Box3() };
  });
  meshes.forEach(({ position: p, index }, m) => owner[m].forEach((id, t) => {
    const i = slot.get(id);
    if (i === undefined) return;
    for (let k = 0; k < 3; k++) {
      a.fromArray(p as number[], index[t*3+k] * 3);
      frames[i].box.expandByPoint(b.set(a.dot(frames[i].u), a.dot(frames[i].v), a.dot(best[i].n)));
    }
  }));
  return best.map((f, i) => {
    const { u, v, box } = frames[i], mid = box.getCenter(new V());
    const centre = u.clone().multiplyScalar(mid.x).addScaledVector(v, mid.y).addScaledVector(f.n, mid.z);
    return { c: centre.toArray(), n: f.n.toArray(), u: u.toArray(), v: v.toArray(),
      hu: (box.max.x - box.min.x) / 2, hv: (box.max.y - box.min.y) / 2, area: f.area };
  });
}

function spread(meshes: { position: ArrayLike<number>; index: ArrayLike<number> }[]) {
  const count = meshes.reduce((n, m) => n + m.index.length / 3, 0), step = Math.max(1, count / SAMPLES), out: number[] = [];
  let seen = 0, next = 0;
  for (const { position: p, index } of meshes) for (let t = 0; t < index.length / 3; t++, seen++) {
    if (seen < next) continue;
    next += step;
    for (let k = 0; k < 3; k++) out.push((p[index[t*3]*3+k] + p[index[t*3+1]*3+k] + p[index[t*3+2]*3+k]) / 3);
  }
  // Scattered order, so that any run of neighbours in the list covers the whole surface.
  const n = out.length / 3, order = Array.from({ length: n }, (_, i) => i).sort((a, b) => (a * .618034) % 1 - (b * .618034) % 1);
  return new Float32Array(order.flatMap(i => out.slice(i * 3, i * 3 + 3)));
}

export function bake({ list, edges }: { list: Raw[]; edges: boolean }): Baked {
  const meshes = list.map(raw => {
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.BufferAttribute(raw.position, 3));
    if (raw.normal) g.setAttribute('normal', new T.BufferAttribute(raw.normal, 3));
    if (raw.index) g.setIndex(new T.BufferAttribute(raw.index, 1));
    g.applyMatrix4(new T.Matrix4().fromArray(raw.matrix));
    if (!raw.normal) g.computeVertexNormals();
    const lines = edges ? new T.EdgesGeometry(g, 28).attributes.position.array as Float32Array : undefined;
    const { roots, index } = MeshBVH.serialize(new MeshBVH(g), { cloneBuffers: false });
    return { id: raw.id, position: raw.position, normal: g.attributes.normal.array as Float32Array,
      index: index as Uint32Array, roots: roots as ArrayBuffer[], edges: lines };
  });
  return { meshes, facets: flats(meshes), samples: spread(meshes) };
}

export function geometryOf(m: { position: Float32Array; normal?: Float32Array; index: Uint32Array | Uint16Array; roots: ArrayBuffer[] }) {
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.BufferAttribute(m.position, 3));
  if (m.normal) g.setAttribute('normal', new T.BufferAttribute(m.normal, 3));
  g.setIndex(new T.BufferAttribute(m.index, 1));
  const tree = MeshBVH.deserialize({ version: 1, roots: m.roots, index: m.index, indirectBuffer: null } as never, g, { setIndex: false });
  g.boundsTree = tree;
  return { geometry: g, tree };
}

/** Index of the first pair whose surfaces cross, or -1. `relative` maps the second mesh into the first. */
export function crossing(pairs: { a: MeshBVH; b: T.BufferGeometry; relative: T.Matrix4; tag: number }[]) {
  return pairs.find(p => p.a.intersectsGeometry(p.b, p.relative))?.tag ?? -1;
}

/** Least surface distance per tag, in the first mesh's mm. 0 when the surfaces cross. `inner` is `relative` for a slightly
 *  smaller first mesh, so that faces lying on each other count as touching (a distance near 0), not crossing.
 *  Pairs not finished within `budget` ms are left out. */
export function gaps(pairs: { a: MeshBVH; b: T.BufferGeometry; relative: T.Matrix4; inner: T.Matrix4; tag: number }[], budget = Infinity) {
  const end = performance.now() + budget;
  const out: Record<number, { gap: number; cross: boolean }> = {};
  for (const { a, b, relative, inner, tag } of pairs) {
    if (performance.now() > end) { if (!out[tag]?.cross) delete out[tag]; continue; }
    const best = out[tag] ||= { gap: Infinity, cross: false };
    if (best.cross) continue;
    if (a.intersectsGeometry(b, inner)) { best.cross = true; best.gap = 0; continue; }
    const hit = a.closestPointToGeometry(b, relative, {} as never, {} as never, .04, best.gap);
    if (hit && hit.distance < best.gap) best.gap = hit.distance;
  }
  return out;
}

const GRID = 40;
/** Vertex clustering: plenty for something the size of a walnut. Input is one triangle soup in mm. */
export function shrink(soup: Float32Array, box: T.Box3) {
  const n = soup.length / 9;
  if (n < 4000) return soup;
  const size = box.getSize(new V()), step = Math.max(size.x, size.y, size.z) / (GRID - 1) || 1;
  const seen = new Set<number>(), corner = new Map<number, number>(), out: number[] = [];
  const cell = [0, 0, 0];
  for (let t = 0; t < n; t++) {
    for (let k = 0; k < 3; k++) {
      const o = t * 9 + k * 3;
      cell[k] = Math.round((soup[o] - box.min.x) / step) + GRID * (Math.round((soup[o+1] - box.min.y) / step)
        + GRID * Math.round((soup[o+2] - box.min.z) / step));
      if (!corner.has(cell[k])) corner.set(cell[k], o);
    }
    const [a, b, c] = cell;
    if (a === b || b === c || a === c) continue;
    const lo = Math.min(a, b, c), hi = Math.max(a, b, c), key = (lo * 64000 + (a + b + c - lo - hi)) * 64000 + hi;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const id of cell) { const o = corner.get(id)!; out.push(soup[o], soup[o+1], soup[o+2]); }
  }
  return new Float32Array(out);
}

/** A GLB as a small upright triangle soup for the library tray. */
export async function mini(data: ArrayBuffer) {
  const { scene } = await new GLTFLoader().parseAsync(data, '');
  scene.rotation.x = -Math.PI / 2;
  scene.updateMatrixWorld(true);
  const chunks: Float32Array[] = [];
  scene.traverse(o => {
    if (!(o instanceof T.Mesh)) return;
    const g = (o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone()).applyMatrix4(o.matrixWorld) as T.BufferGeometry;
    const p = g.attributes.position, flat = new Float32Array(p.count * 3), v = new V();
    for (let i = 0; i < p.count; i++) v.fromBufferAttribute(p, i).toArray(flat, i * 3);
    chunks.push(flat);
  });
  const soup = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { soup.set(c, at); at += c.length; }
  if (!soup.length) throw new Error('empty');
  return shrink(soup, new T.Box3().setFromArray(soup));
}
