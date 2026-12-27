import * as T from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { bake, crossing, gaps, geometryOf, mini, type Baked } from './tasks';
import type { Ask } from './heavy';

const shapes = new Map<string, { geometry: T.BufferGeometry; tree: MeshBVH }>();
const post = (message: unknown, move: Transferable[] = []) => (self as unknown as Worker).postMessage(message, move);
type Kept = Pick<Baked['meshes'][number], 'id' | 'position' | 'index' | 'roots'>;
// The page gets the originals, so collision checks here need their own copy.
const keep = (m: Kept, copy: boolean) => shapes.set(m.id, geometryOf(copy
  ? { position: m.position.slice(), index: m.index.slice(), roots: m.roots.map(r => r.slice(0)) } : m));

self.onmessage = async ({ data }: MessageEvent<Ask>) => {
  try {
    if (data.kind === 'bake') {
      const out = bake(data);
      for (const m of out.meshes) keep(m, true);
      post({ key: data.key, out }, [...new Set([out.samples.buffer, ...out.meshes.flatMap(m =>
        [m.position.buffer, m.normal.buffer, m.index.buffer, ...m.roots, ...(m.edges ? [m.edges.buffer] : [])])])] as Transferable[]);
    } else if (data.kind === 'mini') {
      const out = await mini(data.data);
      post({ key: data.key, out }, [out.buffer]);
    } else if (data.kind === 'clash') {
      for (const m of data.fresh) keep(m, false);
      const out = crossing(data.pairs.flatMap(({ a, b, relative, tag }) => {
        const x = shapes.get(a), y = shapes.get(b);
        return x && y ? [{ a: x.tree, b: y.geometry, relative: new T.Matrix4().fromArray(relative), tag }] : [];
      }));
      post({ key: data.key, out });
    } else if (data.kind === 'gap') {
      for (const m of data.fresh) keep(m, false);
      post({ key: data.key, out: gaps(data.pairs.flatMap(({ a, b, relative, inner, tag }) => {
        const x = shapes.get(a), y = shapes.get(b);
        return x && y ? [{ a: x.tree, b: y.geometry, relative: new T.Matrix4().fromArray(relative), inner: new T.Matrix4().fromArray(inner), tag }] : [];
      }), data.budget) });
    } else for (const id of data.ids) shapes.delete(id);
  } catch (e) { post({ key: data.key, error: String(e) }); }
};
