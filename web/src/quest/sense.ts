// What Omarchy is told about the workshop: measured, in design millimetres, and as the user sees it.
import * as T from 'three';
import { store } from '../store';
import type { Model } from '../types';
import type { Content } from './content';
import { gapAway } from './heavy';
import type { Piece } from './manipulation';

const V = T.Vector3;
export type Relation = { a: Piece; b: Piece; state: 'touching' | 'overlapping' | 'apart'; gap: number; measured: boolean };
/** Beyond this a surface measurement would hold up the geometry worker. */
const DENSE = 500000, PAIRS = 10;

const triangles = (p: Piece) => p.surfaces.reduce((n, s) => n + (s.mesh.geometry.index?.count || 0) / 3, 0);
const round = (x: number) => Math.abs(x) >= 100 ? Math.round(x) : +x.toFixed(1);
const apart = (a: T.Box3, b: T.Box3) => new V(...[0, 1, 2].map(i =>
  Math.max(0, a.min.getComponent(i) - b.max.getComponent(i), b.min.getComponent(i) - a.max.getComponent(i)))).length();

/** Exact surface distances, between `first` and the others when given, else between the closest pairs. */
export async function relate(c: Content, first: Piece[] = [], second?: Piece[]): Promise<Relation[]> {
  c.settle();
  const seen = c.parts.filter(p => p.visible && p.surfaces.length), view = c.view.scale.x;
  const boxes = new Map([...seen, ...first, ...second || []].map(p => [p, p.box()]));
  const all: { a: Piece; b: Piece; far: number }[] = [];
  const consider = (a: Piece, b: Piece) => { if (a !== b) all.push({ a, b, far: apart(boxes.get(a)!, boxes.get(b)!) }); };
  if (second) for (const a of first) for (const b of second) consider(a, b);
  else seen.forEach((a, i) => { for (const b of seen.slice(i + 1)) consider(a, b); });
  const focus = new Set(first);
  all.sort((x, y) => (second ? 0 : +(focus.has(y.a) || focus.has(y.b)) - +(focus.has(x.a) || focus.has(x.b))) || x.far - y.far);
  const chosen = all.slice(0, PAIRS), pairs: Parameters<typeof gapAway>[0] = [];
  chosen.forEach(({ a, b }, tag) => {
    if (triangles(a) + triangles(b) > DENSE) return;
    for (const { mesh } of a.surfaces) for (const { mesh: other } of b.surfaces) {
      mesh.updateMatrix();
      other.updateMatrix();
      const to = b.matrix.clone().multiply(other.matrix), from = (k: number) =>
        a.matrix.clone().scale(new V(k, k, k)).multiply(mesh.matrix).invert().multiply(to).toArray();
      pairs.push({ a: mesh.geometry.uuid, b: other.geometry.uuid, tag, shapes: [mesh.geometry, other.geometry], relative: from(1), inner: from(.996) });
    }
  });
  // Asked for a distance, take the time. Describing the scene must not keep her waiting: meshed gears can take a minute.
  const budget = second ? 12000 : 1200;
  const found: Awaited<ReturnType<typeof gapAway>> = pairs.length ? await gapAway(pairs, budget) : {};
  return chosen.map(({ a, b, far }, tag) => {
    const hit = found[tag], gap = hit ? hit.gap * a.scale.x / view : far * 1000 / view;
    return { a, b, gap, measured: !!hit, state: hit?.cross ? 'overlapping' : hit && gap < .06 ? 'touching' : 'apart' };
  });
}

/** Where `b` is, seen from `a`, in the user's words. */
export function whereabouts(a: Piece, b: Piece) {
  const x = a.box(), y = b.box(), d = y.getCenter(new V()).sub(x.getCenter(new V()));
  const reach = x.getSize(new V()).add(y.getSize(new V())).multiplyScalar(.5);
  const words = [['to the right of', 'to the left of'], ['above', 'below'], ['nearer to the user than', 'behind']];
  const list = [0, 1, 2].map(i => ({ i, k: d.getComponent(i) / Math.max(1e-6, reach.getComponent(i)) }))
    .filter(e => Math.abs(e.k) > .3).sort((p, q) => Math.abs(q.k) - Math.abs(p.k)).slice(0, 2);
  return list.length ? list.map(e => words[e.i][e.k > 0 ? 0 : 1]).join(' and ') : 'in the same place as';
}
const tell = (r: Relation) => !r.measured && r.gap < .1 ? 'close together (not measured; the gap action measures it)' : r.state === 'apart' ? (r.measured ? round(r.gap) + ' mm apart' : 'about ' + round(r.gap) + ' mm apart (outer sizes only)')
  : r.state === 'touching' ? 'touching' : 'overlapping: their surfaces cross';
export const say = (r: Relation) => `${name(r.a)} and ${name(r.b)} are ${tell(r)}; ${name(r.b)} is ${whereabouts(r.a, r.b)} ${name(r.a)}`;

export const name = (p: Piece) => `"${p.name}" [${p.key}]`;
const size = (c: Content, p: Piece) => {
  const s = p.bounds.getSize(new V()).multiplyScalar(1000 * c.target(p).scale.x / c.view.scale.x);
  return [s.x, s.z, s.y].map(round).join(' × ') + ' mm';
};

function about(p: Piece) {
  const model = store.models.value.find(m => m.id === p.modelId), part = model?.parts.find(q => q.id === p.key.split('/').pop());
  return [part?.function, part?.description].filter(Boolean).join('. ').slice(0, 160);
}

/** The whole scene in words. `first`: what the user is dealing with, measured first. */
export async function describe(c: Content, first: Piece[]) {
  if (c.path) return `Stage ${c.stage}: toolpath of "${c.title}", layer ${c.path.layerIndex + 1}.`;
  const parts = c.parts.filter(p => p.key !== 'plate'), shown = parts.slice(0, 24), relations = await relate(c, first);
  const middle = new T.Box3();
  for (const p of parts) middle.union(p.box());
  const centre = middle.getCenter(new V());
  const lines = shown.map(p => {
    const at = p.box().getCenter(new V()).sub(centre).multiplyScalar(1000 / c.view.scale.x), e = new T.Euler().setFromQuaternion(
      new T.Quaternion(p.quaternion.x, -p.quaternion.z, p.quaternion.y, p.quaternion.w)), turn = [e.x, e.y, e.z].map(a => Math.round(T.MathUtils.radToDeg(a)));
    const zoom = p.scale.x / c.view.scale.x, owner = c.label(p);
    return `- ${name(p)}${owner && !p.name.includes(owner) ? ' of model "' + owner + '"' : ''}: ${size(c, p)}, at [${[at.x, -at.z, at.y].map(round).join(', ')}]`
      + (turn.some(Boolean) ? `, turned [${turn.join(', ')}]°` : '') + (Math.abs(zoom - 1) > .002 ? `, resized to ${Math.round(zoom * 100)}% of the design` : '')
      + (p.visible ? '' : ', hidden') + (p.frozen ? ', locked' : '') + (p.links.size > 1 ? ', attached to ' + [...p.links].filter(q => q !== p).slice(0, 4).map(name).join(', ') : '')
      + (about(p) ? '. ' + about(p) : '');
  });
  return [`Stage ${c.stage}: "${c.title}", ${parts.length} part${parts.length === 1 ? '' : 's'}. Sizes and gaps are real design mm. Sizes are width × depth × height, positions [right, away, up] from the middle, as the user sees them.`,
    ...lines, parts.length > shown.length ? `- and ${parts.length - shown.length} more` : '',
    relations.length ? 'Measured between them:' : '', ...relations.map(r => '- ' + say(r)), c.warning ? 'Note: ' + c.warning : ''].filter(Boolean).join('\n');
}

const plain = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function likeness(query: string, title: string) {
  const q = plain(query), t = plain(title);
  if (!q || !t) return 0;
  if (q === t) return 1;
  if (t.includes(q) || q.includes(t)) return .8 + .1 * Math.min(q.length, t.length) / Math.max(q.length, t.length);
  const words = q.split(' '), others = t.split(' ');
  return .7 * words.filter(w => others.some(o => o === w || (w.length > 3 && (o.startsWith(w) || w.startsWith(o) && o.length > 3)))).length / words.length;
}
export function choose<X>(query: string, list: X[], title: (x: X) => string, what: string): X {
  const ranked = list.map(x => ({ x, k: likeness(query, title(x)) })).sort((a, b) => b.k - a.k), [best, next] = ranked;
  const names = (l: typeof ranked) => l.slice(0, 12).map(r => title(r.x)).join(', ');
  if (!best || best.k < .34) throw new Error(`No ${what} is called "${query}". There are: ${names(ranked) || 'none'}`);
  if (next && best.k < 1 && best.k - next.k < .04) throw new Error(`"${query}" could be: ${names(ranked.filter(r => best.k - r.k < .04))}. Say which`);
  return best.x;
}

export function findModel(query: string): Model {
  if (!query.trim()) throw new Error('Need model: the name of a library model');
  const list = store.models.value;
  return list.find(m => m.id === query) || choose(query, list, m => m.title, 'library model');
}
/** Library models a few words might mean, best first. */
export const alike = (query: string) => store.models.value.map(m => ({ m, k: likeness(query, m.title) })).filter(x => x.k >= .5)
  .sort((a, b) => b.k - a.k).map(x => x.m);
/** A part by id or name, or every part of a model by its title. */
export function findParts(c: Content, query: string): Piece[] {
  const exact = c.parts.find(p => p.key === query);
  if (exact) return [exact];
  const own = c.parts.filter(p => p.owner === query);
  if (own.length) return own;
  const owners = [...c.owners.values()].filter(o => c.parts.some(p => p.owner === o.id));
  type Option = { title: string; parts: Piece[] };
  const models: Option[] = owners.map(o => ({ title: o.title || o.id, parts: c.parts.filter(p => p.owner === o.id) }));
  const whole = models.filter(m => likeness(query, m.title) >= .8);
  if (whole.length === 1) return whole[0].parts;
  return choose(query, [...models, ...c.parts.filter(p => !models.some(m => m.title === p.name)).map(p => ({ title: p.name, parts: [p] }))], o => o.title, 'part').parts;
}
