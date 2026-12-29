// Clips and chains in the physics of the workshop: parts that come apart and go together again. Runs without a browser.
import assert from 'node:assert/strict';
import * as T from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, logLevel: 'error', server: { middlewareMode: true, hmr: false } });
try {
  await RAPIER.init();
  const { clip, linked } = await server.ssrLoadModule('/src/physics/clips.ts');
  const { Workbench } = await server.ssrLoadModule('/src/physics/workbench.ts');
  const solid = (g) => ({ vertices: new Float32Array(g.attributes.position.array), indices: new Uint32Array(g.index.array) });
  /** A closed profile (radius, height) turned about Z. */
  const turned = (profile) => solid(new T.LatheGeometry([...profile, profile[0]].reverse().map((p) => new T.Vector2(...p)), 48).rotateX(Math.PI / 2));
  // A box with a lid: a ridge of 0.3 mm on the lid sits in a groove of the box.
  const box = () => turned([[0, 0], [12, 0], [12, 12], [10.5, 12], [10.5, 9.6], [10.8, 9.3], [10.8, 8.9], [10.5, 8.6], [10.5, 2], [0, 3]]);
  const lid = (ridge = 0.3) => turned([[0, 7.5], [10.4, 7.5], [10.4, 8.7], [10.4 + ridge, 9], [10.4 + ridge, 9.2], [10.4, 9.5], [10.4, 12], [12, 12], [12, 14], [0, 14]]);
  const ring = (x = 0, up = false) => solid(new T.TorusGeometry(10, 2, 12, 40).rotateX(up ? Math.PI / 2 : 0).translate(x, 0, 0));

  // Read from the shapes alone.
  const found = clip(box(), lid());
  console.log('clip:', JSON.stringify(found));
  assert(found && found.out.z > 0.99 && found.bump > 2.8 && found.bump < 3.6 && found.deep > 0.12 && found.deep < 0.4 && Math.abs(found.exit - 4.5) < 0.1);
  assert(clip(lid(), box()).out.z < -0.99);
  const cube = (x, z) => solid(new T.BoxGeometry(20, 20, 20).translate(x, 0, z));
  assert(!clip(cube(0, 0), cube(0, 20)) && !clip(cube(0, 0), cube(20, 0)), 'Things that only touch are not clipped');
  assert(linked(ring(), ring(10, true)) && !linked(ring(), ring(30, true)) && !linked(box(), lid()) && !linked(cube(0, 0), cube(0, 20)));
  // Hooked in by hand, a little or a lot too far; a cube that dips into another is only in the way.
  assert(linked(ring(), ring(7, true)) && !linked(cube(0, 0), cube(0, 17), true) && linked(cube(0, 0), cube(4, 4), true) && !linked(cube(0, 0), cube(4, 4)));

  const thing = (id, solids, position = [0, 0, 0], more = {}) => ({ id, solids, position, quaternion: [0, 0, 0, 1], physics: { material: 'pla', held: false, glued_to: null, flip: false }, ...more });
  const start = (things, more = {}) => new Workbench(RAPIER, { things, magnets: false, gravity: 1, moving: true, ...more });
  const still = [0, 0, 0, 1], run = (b, s) => { for (let t = 0; t < s; t += 1 / 60) b.run(1 / 60, 1e9); };
  const seen = (b, id = 'case') => { const s = b.state().find((x) => x.id === id), m = new T.Matrix4().fromArray(s.inner?.[1] || new T.Matrix4().elements); return { ...s, at: new T.Vector3(...s.position), gap: m.elements[14], side: Math.hypot(m.elements[12], m.elements[13]), turn: new T.Quaternion().setFromRotationMatrix(m).angleTo(new T.Quaternion()) }; };
  const take = (b, hand, id, piece, point) => b.act({ do: 'grab', hand, id, piece, point, turn: still });
  const glide = (b, hands, seconds) => { for (let t = 0; t <= 1; t += 1 / (60 * seconds)) { for (const [hand, from, to] of hands) b.act({ do: 'move', hand, point: from.map((v, i) => v + (to[i] - v) * t), turn: still }); run(b, 1 / 60); } };

  let b = start([thing('case', [box(), lid()])]);
  assert.deepEqual(b.built.clips, ['case']);
  assert.equal(b.built.links[0].groups.length, 2);
  run(b, 0.5);
  assert(seen(b).clipped === 1 && Math.abs(seen(b).gap) < 0.1, 'It starts clipped together');
  // One hand carries all of it, however it is taken.
  take(b, 'right', 'case', 1, [0, 0, 13]);
  glide(b, [['right', [0, 0, 13], [40, 0, 113]]], 0.6);
  run(b, 0.5);
  assert(seen(b).clipped === 1 && seen(b).at.z > 80 && Math.abs(seen(b).gap) < 0.3, 'It comes along in one hand');
  // A second hand holds the box: a light pull does nothing, a firm one opens it.
  take(b, 'left', 'case', 0, [40, 0, 102]);
  glide(b, [['right', [40, 0, 113], [40, 0, 118]]], 0.3);
  assert.equal(seen(b).clipped, 1, 'A light pull does not open it');
  glide(b, [['right', [40, 0, 118], [40, 0, 163]]], 0.6);
  let s = seen(b);
  console.log('opened, gap mm:', s.gap.toFixed(1));
  assert(s.clipped === 0 && s.gap > 30, 'A firm pull opens it');
  // And together again, a little out of line, as hands are.
  glide(b, [['right', [40, 0, 163], [42, 1, 119]]], 0.6);
  glide(b, [['right', [42, 1, 119], [41, 0, 105]]], 0.5);
  run(b, 0.3);
  s = seen(b);
  console.log('closed, gap mm:', s.gap.toFixed(2), 'beside', s.side.toFixed(2));
  assert(s.clipped === 1 && Math.abs(s.gap) < 0.3 && s.side < 0.3 && s.turn < 0.03, 'Pushed together it clicks in');
  // Let go of the lid: it stays on.
  b.act({ do: 'release', hand: 'right' }); run(b, 0.5);
  assert(seen(b).clipped === 1);
  // Apart, both let go: two separate things on the ground. A restart puts them together.
  take(b, 'right', 'case', 1, [40, 0, 112]);
  glide(b, [['right', [40, 0, 112], [90, 0, 170]]], 0.7);
  for (const hand of ['left', 'right']) b.act({ do: 'release', hand });
  run(b, 2);
  s = seen(b);
  assert(s.clipped === 0 && Math.hypot(s.gap, s.side) > 15, 'What is apart stays apart');
  const lay = [0, 1].map((i) => { const m = new T.Matrix4().compose(s.at, new T.Quaternion(...s.quaternion), new T.Vector3(1, 1, 1)).multiply(new T.Matrix4().fromArray(s.inner[i])), p = new T.Vector3(), q = new T.Quaternion(); m.decompose(p, q, new T.Vector3()); return { position: p.toArray(), quaternion: q.toArray() }; });
  b.act({ do: 'reset' }); run(b, 0.3);
  assert(seen(b).clipped === 1 && Math.abs(seen(b).gap) < 0.1, 'A restart mends it');
  // Something is added meanwhile: what was apart is still apart.
  b = start([thing('case', [box(), lid()], [0, 0, 0], { now: lay })]);
  run(b, 0.3);
  assert(seen(b).clipped === 0 && Math.abs(Math.hypot(seen(b).gap, seen(b).side) - Math.hypot(s.gap, s.side)) < 3);

  // Lying on the table: one hand puts the lid on, and it takes the other hand, or a clamp, to get it off.
  b = start([thing('case', [box(), lid()], [0, 0, 0], { now: [{ position: [0, 0, 0], quaternion: still }, { position: [0, 0, 30], quaternion: still }] })]);
  take(b, 'right', 'case', 1, [0, 0, 43]);
  glide(b, [['right', [0, 0, 43], [1, 0, 6]]], 0.8);
  run(b, 0.2);
  assert.equal(seen(b).clipped, 1, 'One hand closes it on the table');
  b.act({ do: 'release', hand: 'right' });
  b.act({ do: 'clamp', id: 'case', piece: 0, on: true });
  take(b, 'right', 'case', 1, [0, 0, 13]);
  glide(b, [['right', [0, 0, 13], [0, 0, 60]]], 0.6);
  assert(seen(b).clipped === 0 && seen(b).gap > 25, 'Clamped, one hand opens it');

  // Taken by opposite edges it would rather tilt than open; the hands say otherwise.
  b = start([thing('case', [box(), lid()])]);
  take(b, 'left', 'case', 0, [-12, 0, 5]); take(b, 'right', 'case', 1, [12, 0, 13]);
  glide(b, [['right', [12, 0, 13], [12, 0, 19]]], 0.3); run(b, 0.3);
  assert.equal(seen(b).clipped, 1);
  glide(b, [['right', [12, 0, 19], [12, 0, 63]]], 0.6);
  assert(seen(b).clipped === 0 && seen(b).gap > 25, 'It opens by its edges');
  // The pull test measures the clip. A softer plastic lets go sooner; a fall does not open it.
  const holds = (material) => { const w = start([{ ...thing('case', [box(), lid()]), physics: { material, held: false, glued_to: null, flip: false } }]); w.act({ do: 'pull', id: 'case', piece: 1 }); run(w, 12); return w.report; };
  const pla = holds('pla'), petg = holds('petg');
  console.log(`clip holds ${pla.value.toFixed(1)} N in PLA, ${petg.value.toFixed(1)} N in PETG`);
  assert(pla.done && !pla.how && pla.value > 8 && pla.value < 30 && petg.done && petg.value < pla.value);
  b = start([thing('case', [box(), lid()])]);
  b.act({ do: 'drop', mm: 300 }); run(b, 2);
  assert.equal(seen(b).clipped, 1);
  // Closed, it falls like one solid thing: no hop, no drift.
  b = start([thing('case', [box(), lid()], [0, 0, 34])], { surface: 0, plate: 'none' });
  let high = 0; for (let i = 0; i < 40; i++) { run(b, 0.05); if (i > 1) high = Math.max(high, seen(b).at.z); }
  console.log('dropped 34 mm: bounces', high.toFixed(1), 'mm, ends at', seen(b).at.toArray().map((v) => v.toFixed(1)).join());
  assert(high < 20 && seen(b).at.length() < 8 && seen(b).clipped === 1);
  // With joints off it is one solid, as before.
  assert.equal(start([thing('case', [box(), lid()])], { moving: false }).built.links.length, 0);

  // Two models hooked into each other hang together, and only those.
  b = start([thing('one', [ring()], [0, 0, 40]), thing('two', [ring(0, true)], [10, 0, 40]), thing('three', [ring()], [60, 0, 40])]);
  assert.deepEqual(b.built.joined, [{ a: 'one', b: 'two', how: 'chain' }]);
  take(b, 'right', 'one', 0, [-10, 0, 40]);
  glide(b, [['right', [-10, 0, 40], [-10, 0, 240]]], 1);
  run(b, 0.6);
  const [one, two, three] = ['one', 'two', 'three'].map((id) => seen(b, id).at);
  console.log('chain in hand, heights mm:', one.z.toFixed(0), two.z.toFixed(0), three.z.toFixed(0));
  assert(two.z > 180 && two.distanceTo(one) < 25 && three.z < 60, 'One link lifts the other');
  // Two models clipped into each other work like the two parts of one.
  b = start([thing('box', [box()]), thing('lid', [lid()])]);
  assert.deepEqual(b.built.joined, [{ a: 'box', b: 'lid', how: 'clip' }]);
  take(b, 'right', 'lid', 0, [0, 0, 13]); take(b, 'left', 'box', 0, [0, 0, 3]);
  glide(b, [['right', [0, 0, 13], [0, 0, 70]], ['left', [0, 0, 3], [0, 0, 20]]], 0.6);
  assert(seen(b, 'lid').at.z - seen(b, 'box').at.z > 25);
  console.log('Clips and chains hold');
} finally { await server.close(); }
