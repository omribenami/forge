// The page's side of worker.ts. Two workers, so loading a library never delays a collision check.
import type * as T from 'three';
import { bake, mini, type Baked, type Raw } from './tasks';

type Fresh = Pick<Baked['meshes'][number], 'id' | 'position' | 'index' | 'roots'>;
export type Pair = { a: string; b: string; relative: number[]; tag: number };
export type Ask = { key: number } & ({ kind: 'bake'; list: Raw[]; edges: boolean } | { kind: 'mini'; data: ArrayBuffer }
  | { kind: 'clash'; fresh: Fresh[]; pairs: Pair[] } | { kind: 'gap'; fresh: Fresh[]; pairs: (Pair & { inner: number[] })[]; budget: number } | { kind: 'drop'; ids: string[] });
type Body = Ask extends infer A ? A extends { key: number } ? Omit<A, 'key'> : never : never;

class Crew {
  private worker?: Worker;
  private waiting = new Map<number, { yes: (v: never) => void; no: (e: Error) => void }>();
  private key = 0;
  send<R>(body: Body, move: Transferable[] = []): Promise<R> {
    if (!this.worker) {
      const w = this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = ({ data }) => {
        const job = this.waiting.get(data.key);
        this.waiting.delete(data.key);
        if (data.error) job?.no(new Error(data.error)); else job?.yes(data.out as never);
      };
      w.onerror = e => {
        for (const job of this.waiting.values()) job.no(new Error(e.message || 'Geometry worker failed'));
        this.waiting.clear();
      };
    }
    const key = ++this.key;
    return new Promise<R>((yes, no) => {
      if (body.kind !== 'drop') this.waiting.set(key, { yes, no });
      this.worker!.postMessage({ ...body, key }, move);
    });
  }
}
const threaded = typeof Worker !== 'undefined';
const shapes = new Crew(), pictures = new Crew();
const known = new Set<string>();

export async function bakeAway(list: Raw[], edges: boolean): Promise<Baked> {
  if (!threaded) return bake({ list, edges });
  const move = [...new Set(list.flatMap(r => [r.position.buffer, ...(r.normal ? [r.normal.buffer] : []), ...(r.index ? [r.index.buffer] : [])]))];
  const out = await shapes.send<Baked>({ kind: 'bake', list, edges }, move as Transferable[]);
  for (const m of out.meshes) known.add(m.id);
  return out;
}

export const miniAway = (data: ArrayBuffer): Promise<Float32Array> =>
  threaded ? pictures.send({ kind: 'mini', data }, [data]) : mini(data);

/** Shapes the worker has not been given yet. */
function unseen(pairs: { shapes: T.BufferGeometry[] }[]) {
  const fresh: Fresh[] = [];
  for (const { shapes } of pairs) for (const g of shapes) if (!known.has(g.uuid)) {
    known.add(g.uuid);
    fresh.push({ id: g.uuid, position: g.attributes.position.array as Float32Array, index: g.index!.array as Uint32Array,
      roots: (g.boundsTree as unknown as { _roots: ArrayBuffer[] })._roots });
  }
  return fresh;
}

/** Tag of the first crossing pair, or -1. */
export function clashAway(pairs: (Pair & { shapes: T.BufferGeometry[] })[]): Promise<number> {
  return shapes.send({ kind: 'clash', fresh: unseen(pairs), pairs: pairs.map(({ a, b, relative, tag }) => ({ a, b, relative, tag })) });
}

export function gapAway(pairs: (Pair & { inner: number[]; shapes: T.BufferGeometry[] })[], budget: number): Promise<Record<number, { gap: number; cross: boolean }>> {
  return shapes.send({ kind: 'gap', budget, fresh: unseen(pairs), pairs: pairs.map(({ a, b, relative, inner, tag }) => ({ a, b, relative, inner, tag })) });
}

export function forget(ids: string[]) {
  const mine = ids.filter(id => known.delete(id));
  if (threaded && mine.length) void shapes.send({ kind: 'drop', ids: mine });
}
