// The physics check against textbook results. Runs without a browser.
import assert from 'node:assert/strict';
import * as T from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, logLevel: 'error', server: { middlewareMode: true, hmr: false } });
try {
  await RAPIER.init();
  const { Sim, MATERIALS } = await server.ssrLoadModule('/src/physics/sim.ts');
  const solid = (geo) => {
    const g = geo.index ? geo : geo.clone(), n = g.attributes.position.count;
    return { vertices: new Float32Array(g.attributes.position.array), indices: g.index ? new Uint32Array(g.index.array) : Uint32Array.from({ length: n }, (_, i) => i) };
  };
  const part = (id, z, geo, physics = {}, shape, x = 0) => ({ id, position: new T.Vector3(x, 0, z), quaternion: new T.Quaternion(),
    solids: [solid(geo)], shape, physics: { material: 'pla', held: false, glued_to: null, flip: false, ...physics } });
  const box = (id, z, size, physics, x) => part(id, z, new T.BoxGeometry(...size), physics, { kind: 'box', size }, x);
  const disc = (id, z, physics, r = 10, height = 5) => part(id, z, new T.CylinderGeometry(r, r, height, 48).rotateX(Math.PI / 2), physics, { kind: 'cylinder', radius: r, height });
  const at = (sim, id) => { const p = new T.Vector3(), q = new T.Quaternion(); sim.pose(id, p, q); return Object.assign(p, { q }); };
  const run = (sim, seconds) => { for (let t = 0; t < seconds && !sim.pulled; t += sim.dt) sim.step(); };
  const near = (got, want, share, what) => { console.log(`${what}: ${got.toFixed(3)} (expected ${want.toFixed(3)})`); assert(Math.abs(got - want) <= Math.abs(want) * share, what); };

  // Fall, land, stay.
  let sim = new Sim(RAPIER, [box('a', 500, [20, 20, 20])], 0);
  run(sim, 0.25);
  near(500 - at(sim, 'a').z, 306.6, 0.03, 'fall in 0.25 s, mm');
  run(sim, 4);
  near(at(sim, 'a').z, 10, 0.02, 'rests on the floor, mm');
  near(sim.reading('a').grams, 9.92, 0.01, 'solid PLA cube, g');
  near(sim.reading('a').hitJ, 0.00992 * 9.81 * 0.49, 0.25, 'impact energy, J');
  // Same drop, softer plastic: more in reserve.
  const load = (material) => { const s = new Sim(RAPIER, [box('a', 500, [20, 20, 20], { material })], 0); run(s, 1.5); return s.reading('a').load; };
  assert(load('tpu') < load('pla') / 2 && load('pla') > 0.1 && load('pla') < 1);

  // Friction: PLA on the floor averages 0.4, so it slides at 21.8 degrees. A tall block tips at 14.
  const slides = (deg, size) => { const s = new Sim(RAPIER, [box('a', size[2] / 2, size)], 0); run(s, 0.2); s.gravity(1, deg); run(s, 1.5); return { x: at(s, 'a').x, turned: s.reading('a').turned }; };
  assert(Math.abs(slides(19, [30, 30, 10]).x) < 1 && slides(25, [30, 30, 10]).x > 20);
  assert(slides(12, [10, 10, 40]).turned < 2 && slides(17, [10, 10, 40]).turned > 60);

  // A hollow, finely faceted part slides at the same angle as a solid one.
  const frame = new T.Shape([[-20, -20], [20, -20], [20, 20], [-20, 20]].map((p) => new T.Vector2(...p)));
  frame.holes.push(new T.Path(Array.from({ length: 480 }, (_, i) => { const a = i / 480 * 2 * Math.PI, r = 14 + Math.cos(40 * a); return new T.Vector2(r * Math.cos(a), r * Math.sin(a)); })));
  const slip = (deg) => { const s = new Sim(RAPIER, [part('f', 0, new T.ExtrudeGeometry(frame, { depth: 10, bevelEnabled: false }))], 0); run(s, 0.2); s.gravity(1, deg); run(s, 1); return at(s, 'f').x; };
  assert(Math.abs(slip(19)) < 1 && slip(25) > 10, 'hollow part slides like a solid one');

  // A ball drops through a ring: holes stay open. A ball on a plate does not.
  const ring = new T.TorusGeometry(20, 5, 16, 48);
  sim = new Sim(RAPIER, [part('ring', 60, ring, { held: true }), part('ball', 100, new T.SphereGeometry(8), {}, { kind: 'sphere', radius: 8 })], 0);
  run(sim, 2);
  near(at(sim, 'ball').z, 8, 0.05, 'ball through a ring, mm');
  sim = new Sim(RAPIER, [part('ring', 60, ring, { held: true }), part('ball', 100, new T.SphereGeometry(18), {}, { kind: 'sphere', radius: 18 })], 0);
  run(sim, 2);
  assert(at(sim, 'ball').z > 60, 'a larger ball stays on the ring');
  // A loose hollow part comes to rest too, and rotates as one with what is glued to it.
  sim = new Sim(RAPIER, [part('ring', 60, ring), disc('m', 60, { glued_to: 'ring' }, 5, 5)], 0);
  run(sim, 3);
  near(at(sim, 'ring').z, 5, 0.06, 'loose ring rests, mm');
  assert(at(sim, 'ring').distanceTo(at(sim, 'm')) < 0.01);

  // Coaxial discs, N42, D20x5: integrate the four charged faces densely as the reference.
  const reference = (gap) => {
    const M = 13000 / (4 * Math.PI), r = 1, n = 600, pts = Array.from({ length: n }, (_, i) => [r * Math.sqrt((i + .5) / n), i * 2.399963]);
    let f = 0;
    for (const [za, qa] of [[0, 1], [.5, -1]]) for (const [zb, qb] of [[-gap, -1], [-gap - .5, 1]]) for (const [ra, a] of pts) for (const [rb, b] of pts) {
      const z = za - zb, d2 = z * z + (ra * Math.cos(a) - rb * Math.cos(b)) ** 2 + (ra * Math.sin(a) - rb * Math.sin(b)) ** 2;
      f -= qa * qb * z / d2 ** 1.5;
    }
    return f * (M * Math.PI * r * r / n) ** 2 / 1e5;
  };
  const pull = (gap, lower = { material: 'n42', held: true }, upper = { material: 'n42', held: true }) => {
    const s = new Sim(RAPIER, [disc('low', 2.5, lower), disc('up', 7.5 + gap, { ...upper, held: false })], -100);
    s.step();
    return s.reading('up').magnetN;
  };
  for (const gap of [3, 5, 10, 20]) near(pull(gap), reference(gap / 10), 0.06, `magnets ${gap} mm apart, N`);
  sim = new Sim(RAPIER, [disc('low', 2.5, { material: 'n42', held: true }), disc('up', 7.6, { material: 'n42' })], 0);
  sim.startPull('up', new T.Vector3(0, 0, 1));
  run(sim, 12);
  const hold = sim.pulled;
  assert(hold?.released);
  // The exact answer rises from 63 N at 0.5 mm to 81 N at an ideal zero gap; real discs are coated.
  near(hold.newtons, 63.4, 0.15, 'pull test on touching magnets, N');
  assert.equal(at(sim, 'low').z, 2.5);

  // Loose magnets snap together; a flipped one is pushed away. Neither explodes.
  sim = new Sim(RAPIER, [disc('low', 2.5, { material: 'n42', held: true }), disc('up', 20, { material: 'n42' })], 0);
  run(sim, 1.5);
  near(at(sim, 'up').z, 7.5, 0.03, 'snaps onto the other magnet, mm');
  assert(sim.reading('up').load === null);
  sim = new Sim(RAPIER, [disc('low', 2.5, { material: 'n42', held: true }), disc('up', 9, { material: 'n42', flip: true })], 0);
  let far = 0, fastest = 0, last = at(sim, 'up');
  for (let i = 0; i < 480; i++) { sim.step(); const p = at(sim, 'up'); far = Math.max(far, p.length()); fastest = Math.max(fastest, p.distanceTo(last) / sim.dt / 1000); last = p; }
  console.log('repelled to', far.toFixed(0), 'mm at up to', fastest.toFixed(1), 'm/s');
  assert(far > 20 && fastest < 30);

  // Steel is drawn in from either pole, and a magnet holds onto a held plate upside down.
  sim = new Sim(RAPIER, [box('plate', 101, [100, 100, 2], { material: 'steel', held: true }), disc('m', 94, { material: 'n42', flip: true })], 0);
  run(sim, 1);
  near(at(sim, 'm').z, 97.5, 0.01, 'hangs under a steel plate, mm');
  sim.startPull('m', new T.Vector3(0, 0, -1));
  run(sim, 12);
  console.log('pull off steel', sim.pulled.newtons.toFixed(1), 'N; magnet pair', hold.newtons.toFixed(1), 'N; N52/ferrite', pull(3, { material: 'n52', held: true }, { material: 'n52' }).toFixed(1), pull(3, { material: 'ferrite', held: true }, { material: 'ferrite' }).toFixed(1));
  assert(sim.pulled.newtons > 20);
  // Side by side with opposite poles up, two free magnets slide together and settle instead of buzzing.
  sim = new Sim(RAPIER, [disc('a', 2.5, { material: 'n42' }), { ...disc('b', 2.5, { material: 'n42', flip: true }), position: new T.Vector3(35, 0, 2.5) }], 0);
  run(sim, 3);
  const p0 = at(sim, 'b'); run(sim, 0.5);
  console.log('two loose magnets: apart', at(sim, 'a').distanceTo(at(sim, 'b')).toFixed(2), 'mm, drift', at(sim, 'b').distanceTo(p0).toFixed(3), 'mm');
  assert(at(sim, 'b').distanceTo(p0) < 1 && at(sim, 'a').distanceTo(at(sim, 'b')) < 21);

  // Hand and overlap.
  sim = new Sim(RAPIER, [box('a', 10, [20, 20, 20]), box('b', 14, [20, 20, 20])], 0);
  assert.deepEqual(sim.overlaps, [['a', 'b']]);
  sim = new Sim(RAPIER, [box('a', 10, [20, 20, 20])], 0);
  assert(sim.grab('a', new T.Vector3(0, 0, 20)));
  sim.pullTo(new T.Vector3(0, 0, 80));
  run(sim, 2);
  near(at(sim, 'a').z, 70, 0.05, 'lifted by hand, mm');
  sim.reset(200);
  near(at(sim, 'a').z, 210, 0.001, 'reset with lift, mm');
  assert(MATERIALS.n42.magnet);

  // Joints, read from the shapes alone, 0.4 mm of play as in a print.
  const { joints } = await server.ssrLoadModule('/src/physics/joints.ts');
  const { Workbench } = await server.ssrLoadModule('/src/physics/workbench.ts');
  const plate = (w, h, holes, depth, x, y, z) => {
    const s = new T.Shape([[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map((p) => new T.Vector2(...p)));
    for (const [hx, hy, r] of holes) s.holes.push(new T.Path().absarc(hx, hy, r, 0, 2 * Math.PI, true));
    return new T.ExtrudeGeometry(s, { depth, bevelEnabled: false, curveSegments: 32 }).translate(x, y, z);
  };
  const raw = (g) => solid(g.index ? g.toNonIndexed() : g);
  // An eye round a pin; the pin has a head on both sides, so it can only turn.
  const eye = plate(20, 10, [[0, 0, 3.4]], 6, 0, 0, 0), pin = new T.LatheGeometry([[0, -2.4], [5, -2.4], [5, -.4], [3, -.4], [3, 6.4], [5, 6.4], [5, 8.4], [0, 8.4]].map((p) => new T.Vector2(...p)), 32).rotateX(Math.PI / 2);
  const [hinge] = joints([raw(eye), raw(pin)]);
  console.log('hinge', hinge.kind, hinge.axis.toArray().map((v) => v.toFixed(2)).join(), 'free', !hinge.limits);
  assert(hinge.kind === 'hinge' && Math.abs(hinge.axis.z) > .99 && Math.hypot(hinge.at.x, hinge.at.y) < .3 && !hinge.limits);
  // A bar in a square tunnel slides; a bar drawn into the plate is one piece with it.
  const sleeve = new T.Shape([[-8, -8], [8, -8], [8, 8], [-8, 8]].map((p) => new T.Vector2(...p)));
  sleeve.holes.push(new T.Path([[-4.4, -4.4], [-4.4, 4.4], [4.4, 4.4], [4.4, -4.4]].map((p) => new T.Vector2(...p))));
  const tunnel = new T.ExtrudeGeometry(sleeve, { depth: 20, bevelEnabled: false });
  const [slide] = joints([raw(tunnel), raw(new T.BoxGeometry(8, 8, 60).translate(0, 0, 10))]);
  assert(slide.kind === 'slide' && Math.abs(slide.axis.z) > .99, 'slide: ' + slide.kind);
  const [one] = joints([raw(tunnel), raw(new T.BoxGeometry(9, 9, 60).translate(0, 0, 10))]);
  assert.equal(one.kind, 'fixed');
  // A ball in a socket that covers more than half of it.
  const cup = new T.LatheGeometry([...Array.from({ length: 17 }, (_, i) => { const a = -Math.PI / 2 + i / 16 * 2; return [6.4 * Math.cos(a), 6.4 * Math.sin(a)]; }), ...Array.from({ length: 17 }, (_, i) => { const a = -Math.PI / 2 + (16 - i) / 16 * 2; return [9 * Math.cos(a), 9 * Math.sin(a)]; })].map((p) => new T.Vector2(Math.max(0, p[0]), p[1])), 48);
  const [ball] = joints([raw(cup), raw(new T.SphereGeometry(6, 48, 24))]);
  console.log('ball', ball.kind, 'swings', T.MathUtils.radToDeg(ball.limits[1]).toFixed(0) + '°'); assert(ball.kind === 'ball' && ball.at.length() < .3);
  // Two bars on one pin, the first clamped: the other swings down, stays on, and comes back to rest hanging.
  const arm = (x0) => plate(40, 10, [[x0, 0, 3.4]], 4, -x0, 0, 0);
  const things = [{ id: 'arms', position: [0, 0, 200], quaternion: [Math.SQRT1_2, 0, 0, Math.SQRT1_2], solids: [raw(pin), raw(arm(-15))], physics: { material: 'pla', held: false, glued_to: null, flip: false }, grams: 10 },
    { id: 'low', position: [90, 0, 0], quaternion: [0, 0, 0, 1], solids: [solid(new T.BoxGeometry(10, 10, 10))], physics: { material: 'pla', held: false, glued_to: null, flip: false } }];
  const bench = new Workbench(RAPIER, { things, magnets: true, gravity: 1, moving: true });
  assert.deepEqual(bench.built.links[0]?.kinds, ['hinge']);
  bench.act({ do: 'clamp', id: 'arms', piece: 0, on: true });
  const live = (seconds, b = bench) => { for (let t = 0; t < seconds; t += .02) b.run(.02, 1e3); };
  live(5);
  const swung = new T.Matrix4().fromArray(bench.state()[0].inner[1]), down = new T.Vector3(1, 0, 0).transformDirection(swung);
  console.log('arm hangs', down.toArray().map((v) => v.toFixed(2)).join()); assert(down.y < -.97, 'the free arm hangs straight down');
  assert(Math.abs(new T.Vector3().applyMatrix4(swung).length()) < .5, 'the pin holds it');
  near(bench.state()[0].grams, 10, .001, 'links share the weight, g');
  // A joint stops at its limits, and what is held does not fly off when the fingers open and the tracking jumps.
  const bars = [0, 1, 2, 3].map((i) => ({ id: 'b' + i, position: new T.Vector3(i * 30, 0, 200), quaternion: new T.Quaternion(), shape: { kind: 'box', size: [28, 10, 8] },
    solids: [solid(new T.BoxGeometry(28, 10, 8))], physics: { material: 'pla', held: false, glued_to: null, flip: false } }));
  const tail = new Sim(RAPIER, bars, 0, 160, 40, [0, 1, 2].map((i) => ({ a: 'b' + i, b: 'b' + (i + 1), kind: 'hinge', at: new T.Vector3(15, 0, 0), axis: new T.Vector3(0, 1, 0), limits: [-.35, .35] })));
  const pose = (id) => { const p = new T.Vector3(), q = new T.Quaternion(); tail.pose(id, p, q); return { p, q }; };
  const still = new T.Quaternion(); let bend = 0, stir = 0;
  tail.grab('b0', new T.Vector3(0, 0, 200), 'left', still);
  for (let i = 0; i < 480; i++) {
    tail.pullTo(new T.Vector3(0, 0, 200), 'left', still);
    const was = pose('b3').p; tail.step();
    for (let k = 0; k < 3; k++) bend = Math.max(bend, pose('b' + k).q.angleTo(pose('b' + (k + 1)).q));
    if (i > 320) stir = Math.max(stir, pose('b3').p.distanceTo(was) / tail.dt);
  }
  console.log('tail bends', T.MathUtils.radToDeg(bend).toFixed(0) + '°', 'stirs', stir.toFixed(1), 'mm/s in a still hand');
  assert(bend < .45, 'hinges stop at 20 degrees'); assert(stir < 5, 'hangs still');
  for (let i = 0; i < 4; i++) { tail.pullTo(new T.Vector3(0, 300, 200), 'left', still); tail.step(); }
  const left = pose('b0').p; tail.release('left');
  for (let i = 0; i < 480; i++) tail.step();
  const went = Math.hypot(pose('b0').p.x - left.x, pose('b0').p.y - left.y);
  console.log('let go during a tracking jump: went', went.toFixed(0), 'mm'); assert(went < 120, 'drops where it was let go');
  // Tests that end by themselves.
  const cube = (material) => new Workbench(RAPIER, { things: [{ id: 'c', position: [0, 0, 15], quaternion: [0, 0, 0, 1], solids: [solid(new T.BoxGeometry(30, 30, 30))], physics: { material, held: false, glued_to: null, flip: false } }], magnets: true, gravity: 1, moving: true });
  const c = cube('pla'); c.act({ do: 'tilt' }); live(5, c);
  console.log('tilt', JSON.stringify(c.report)); assert(c.report.done && c.report.how === 'slides'); near(c.report.value, 21.8, .08, 'slides at, degrees');
  c.act({ do: 'drop', mm: 250 }); live(5, c);
  near(c.report.value, .0335 * 9.81 * .25, .3, 'drop, J'); assert(c.report.done && c.report.load > 0);
  // The ground moves, and carries what lies on it.
  const high = () => c.state()[0].position[2];
  c.act({ do: 'reset' }); live(1, c); c.act({ do: 'floor', mm: -100 }); live(2, c); near(high(), -85, .01, 'on lower ground, mm');
  c.act({ do: 'floor', mm: -40 }); live(1, c); near(high(), -25, .02, 'carried up, mm');
  c.act({ do: 'floor', mm: 50 }); live(1, c); near(high(), 15, .04, 'never above the lowest part, mm');
  // Falls are not slowed: three times the height, three times the energy.
  const falls = [1000, 3000].map((mm) => { c.act({ do: 'reset' }); c.act({ do: 'drop', mm }); live(5, c); return c.report.value; });
  near(falls[1] / falls[0], 3, .2, 'energy of 3 m against 1 m');
  // Several pieces come apart when hit too hard, stay on the ground, and are whole again after a restart.
  const pair = (mm) => { const b = new Workbench(RAPIER, { things: [{ id: 'p', grams: 2000, position: [0, 0, 20], quaternion: [0, 0, 0, 1], solids: [solid(new T.BoxGeometry(40, 40, 40)), solid(new T.BoxGeometry(20, 20, 20).translate(30, 0, 0))],
    physics: { material: 'pla', held: false, glued_to: null, flip: false } }], magnets: true, gravity: 1, moving: false }); b.act({ do: 'drop', mm }); live(4, b); return b; };
  const soft = pair(20), hard = pair(2000), [broken] = hard.state();
  console.log('2 cm', JSON.stringify(soft.report), '2 m', JSON.stringify(hard.report));
  assert(!soft.report.broke && !soft.state()[0].loose); assert(hard.report.broke && hard.report.done && broken.loose && broken.inner.length === 2);
  const spot = (m) => new T.Vector3().setFromMatrixPosition(new T.Matrix4().compose(new T.Vector3(...broken.position), new T.Quaternion(...broken.quaternion), new T.Vector3(1, 1, 1)).multiply(new T.Matrix4().fromArray(m)));
  for (const m of broken.inner) assert(spot(m).length() < 600, 'pieces stay near');
  hard.act({ do: 'reset' }); live(1, hard); assert(!hard.state()[0].loose); near(hard.state()[0].position[2], 20, .02, 'whole again, mm');
  // A model made larger is the same model: same joints, same time for a fall, no slow motion; read once, used again.
  const flexi = (zoom, extra = {}) => new Workbench(RAPIER, { things: [{ id: 'f', shape: 'arms', zoom, position: [0, 0, 300], quaternion: [0, 0, 0, 1], solids: zoom === 1 ? [raw(pin), raw(arm(-15))] : [], physics: { material: 'pla', held: false, glued_to: null, flip: false }, ...extra }], magnets: true, gravity: 1, moving: true });
  for (const zoom of [1, 2, 4, .5]) {
    const b = flexi(zoom);
    assert.deepEqual(b.built.links[0]?.kinds, ['hinge'], `${zoom} times the size, still a hinge`);
    b.sim.level(-2000); live(.3, b);
    near(300 - b.state()[0].position[2], 441, .05, `fall in 0.3 s at ${zoom} times the size, mm`);
    near(b.state()[0].grams / flexi(1).state()[0].grams, zoom ** 3, .02, 'weight by volume');
  }
  // It goes on from where it lay, on the ground that was there, and still restarts as laid out.
  const lay = flexi(1); live(3, lay);
  const [there] = lay.state(), world0 = new T.Matrix4().compose(new T.Vector3(...there.position), new T.Quaternion(...there.quaternion), new T.Vector3(1, 1, 1));
  const now = there.inner.map((g) => { const p = new T.Vector3(), q = new T.Quaternion(); world0.clone().multiply(new T.Matrix4().fromArray(g)).decompose(p, q, new T.Vector3()); return { position: p.toArray(), quaternion: q.toArray() }; });
  const on = flexi(1, { now }); live(1, on);
  assert(new T.Vector3(...on.state()[0].position).distanceTo(new T.Vector3(...there.position)) < 2, 'stays where it lay');
  on.act({ do: 'reset' }); near(on.state()[0].position[2], 300, .01, 'restart as laid out, mm');
  // A finely faceted part costs the engine no more than a plain one: only the corners that matter meet the ground.
  const fine = new Sim(RAPIER, [part('n', 60, new T.TorusKnotGeometry(30, 9, 300, 40))], 0);
  const corners = fine.bodies[0].parts[0].ground.concat(fine.bodies[0].parts[0].colliders).filter((c) => c.shape.type === RAPIER.ShapeType.ConvexPolyhedron).map((c) => c.vertices().length / 3);
  console.log('corners of a fine hull', corners.join()); assert(corners.length && Math.max(...corners) < 250);
  run(fine, 4); assert(!fine.reading('n').moving, 'it comes to rest');
  // Dropped in from above, everything lies still before the ground leans.
  const late = new Workbench(RAPIER, { things: [{ id: 'c', position: [0, 0, 415], quaternion: [0, 0, 0, 1], solids: [solid(new T.BoxGeometry(30, 30, 30))], physics: { material: 'pla', held: false, glued_to: null, flip: false } }], magnets: true, gravity: 1, moving: true, floor: -400 });
  late.act({ do: 'tilt' }); live(8, late); console.log('tilt after a fall', JSON.stringify(late.report)); near(late.report.value, 21.8, .1, 'slides at, degrees');
  // Steel where it is asked for.
  const plated = (plate) => new Workbench(RAPIER, { things: [{ id: 'c', position: [0, 0, 15], quaternion: [0, 0, 0, 1], solids: [solid(new T.BoxGeometry(30, 30, 30))], physics: { material: 'pla', held: false, glued_to: null, flip: false } }], magnets: true, gravity: 1, moving: true, plate });
  assert(!plated('auto').built.plate && !plated('none').built.plate); assert(plated('above').built.plate.position[2] > 100);
  const wall = plated('wall').built.plate; assert(wall.size[1] < 5 && wall.size[2] >= 200 && wall.position[1] > 40, 'an upright plate behind');
  const under = plated('below'); live(1, under); assert.deepEqual(under.state()[0].on, ['steel']);
  // Put somewhere by the user, and carried: a magnet with 380 g on it comes along up, sideways and round, in small steps or in one jump.
  for (const steps of [1, 60]) {
    const at = [0, 0, 204.6], b = new Workbench(RAPIER, { things: [{ id: 'm', grams: 380, position: [0, 0, 200], quaternion: [0, 0, 0, 1], solids: [solid(new T.BoxGeometry(20, 10, 5))], physics: { material: 'n42', held: false, glued_to: null, flip: false } }], magnets: true, gravity: 1, moving: true,
      surface: -300, place: { position: at, quaternion: [0, 0, 0, 1], size: [120, 90, 4] } }), here = () => new T.Vector3(...b.state()[0].position);
    assert.equal(b.built.floor, -300, 'the work surface is the ground'); live(1, b); near(here().z, 200.1, .003, 'hangs on the plate, mm');
    const turn = new T.Quaternion();
    for (let i = 1; i <= steps; i++) { b.act({ do: 'plate', position: [60 * i / steps, 0, at[2] + 100 * i / steps], quaternion: turn.toArray() }); live(1 / 60, b); }
    live(steps > 1 ? .4 : .9, b); near(here().z, 300.1, .003, 'carried up, mm'); near(here().x, 60, .03, 'carried sideways, mm');
    for (let i = 1; i <= steps; i++) { turn.setFromAxisAngle(new T.Vector3(1, 0, 0), i / steps * Math.PI / 6); b.act({ do: 'plate', position: [60, 0, at[2] + 100], quaternion: turn.toArray() }); live(1 / 60, b); }
    live(1.5, b); const under = new T.Vector3(0, 0, -1).applyQuaternion(turn), off = here().sub(new T.Vector3(60, 0, at[2] + 100)).dot(under);
    near(off, 4.5, .03, 'on the leaning plate, mm'); assert.deepEqual(b.state()[0].on, ['steel']);
    // A restart puts it back on the plate where that is now, not in the air where the plate used to be.
    b.act({ do: 'reset' }); live(1.5, b);
    near(here().sub(new T.Vector3(60, 0, at[2] + 100)).dot(under), 4.5, .03, 'after a restart, on the leaning plate, mm'); assert.deepEqual(b.state()[0].on, ['steel']);
    b.act({ do: 'reset' }); live(.5, b); assert(new T.Quaternion(...b.plate().quaternion).angleTo(turn) < 1e-3, 'it stays after a restart');
  }
  // An open hand pushes and carries, but never tosses or presses anything through the floor.
  const palm = (x, y, z) => [-22, 0, 22].flatMap((a) => [-22, 0, 22].flatMap((b) => [x + a, y + b, z, x + a, y + b, z, 9]));
  const glide = (s, from, to, seconds, top = { v: 0 }) => { for (let t = 0; t < seconds; t += s.dt) { const k = t / seconds; s.hand('right', palm(...from.map((v, i) => v + (to[i] - v) * k))); s.step(); const was = top.p, p = at(s, 'a'); if (was) top.v = Math.max(top.v, p.distanceTo(was) / s.dt / 1000); top.p = p; } return top; };
  sim = new Sim(RAPIER, [box('a', 15, [30, 30, 30])], 0); run(sim, .3);
  let top = glide(sim, [-80, 0, 20], [40, 0, 20], .8); near(at(sim, 'a').x, 86, .05, 'pushed along, mm'); assert(top.v < .5 && sim.felt('right') > 0, `speed ${top.v} m/s`);
  sim = new Sim(RAPIER, [box('a', 330, [30, 30, 30])], 0); glide(sim, [0, 0, 185], [0, 0, 185], 1);
  near(at(sim, 'a').z, 209, .03, 'caught on the palm, mm'); assert(sim.felt('right') > 2);
  top = glide(sim, [0, 0, 185], [60, 0, 285], .8); near(at(sim, 'a').z, 309, .03, 'carried up, mm'); near(at(sim, 'a').x, 60, .2, 'and along, mm');
  sim = new Sim(RAPIER, [box('a', 15, [30, 30, 30])], 0); run(sim, .3); top = glide(sim, [0, 0, 80], [0, 0, 5], .5, { v: 0 }); console.log('pressed, mm and m/s', at(sim, 'a').z.toFixed(1), top.v.toFixed(2)); assert(at(sim, 'a').z > 13 && top.v < 1.5, 'pressed on the floor');
  // A hand that appears inside it, or takes it and lets go, leaves it in peace.
  sim = new Sim(RAPIER, [box('a', 15, [30, 30, 30])], 0); run(sim, .3); top = glide(sim, [0, 0, 15], [0, 0, 15], .5); assert(top.v < .1 && at(sim, 'a').distanceTo(new T.Vector3(0, 0, 15)) < 4, `left in peace, ${top.v} m/s`);
  glide(sim, [0, 0, 15], [0, 0, 150], .4); sim.hand('right', null); assert.equal(sim.felt('right'), 0);
  // Whole hands: one catches what the other drops, wherever on it, however small. An opened hand keeps what lies on it, a throw flies.
  {
    const { flesh, read, JOINTS, PALM } = await server.ssrLoadModule('/src/quest/grasp.ts'), { handPose } = await import('./pose.mjs');
    const bones = (o) => { const j = handPose(o), mm = (p) => [p.x * 1000, -p.z * 1000, p.y * 1000]; return flesh(read(JOINTS.map((n) => new T.Vector3(...j[n])), 'right'), JOINTS.map(() => .009)).flatMap(({ a, b, r }) => [...mm(a), ...mm(b), r * 1000]); };
    const show = (s, name, o) => s.hand(name, bones(o), PALM);
    for (const size of [10, 30, 60]) for (const [x, y] of [[0, 0], [15, 10], [-15, -10], [10, 60]]) {
      const s = new Sim(RAPIER, [box('a', 260, [size, size, size], {}, x)], 0); s.place(s.bodies[0], s.bodies[0].start.clone().setPosition(x / 10, y / 10, 26));
      s.grab('a', at(s, 'a'), 'left', new T.Quaternion());
      for (let t = 0; t < 1.6; t += s.dt) { show(s, 'right', { at: [0, .15, 0], up: true, curl: .12 }); if (t > .3) s.release('left'); s.step(); }
      const p = at(s, 'a'); assert(p.z > 150 && p.z < 170 + size, `a ${size} mm cube over ${x}, ${y} is caught: ${p.toArray().map((v) => v.toFixed(0))}`);
      for (let t = 0; t < 1; t += s.dt) { show(s, 'right', { at: [.12 * t, .15 + .1 * t, 0], up: true, curl: .12 }); s.step(); }
      const q = at(s, 'a'); assert(q.z > 245 && Math.abs(q.x - p.x - 120) < 25, `and carried: ${q.toArray().map((v) => v.toFixed(0))}`);
    }
    // Seen only now and then, and unevenly, as on a busy headset: caught, carried, and nothing is knocked away.
    for (const every of [3, 8, 16]) {
      const s = new Sim(RAPIER, [box('a', 260, [104, 60, 32])], 0); let n = 0, next = 0, fast = 0, was; s.grab('a', at(s, 'a'), 'left', new T.Quaternion());
      for (let t = 0; t < 3.2; t += s.dt) { const k = Math.min(1, Math.max(0, t - 1.6) / .7); if (n++ >= next) { next = n + every * (1 + (n % 3) / 2); show(s, 'right', { at: [-.08 * k, .15 + .06 * k, 0], up: true, curl: .1 }); } if (t > .3) s.release('left'); s.step();
        const p = at(s, 'a'); if (was && t > .7) fast = Math.max(fast, p.distanceTo(was) / s.dt / 1000); was = p; }
      const p = at(s, 'a'); console.log('seen every', every, 'steps:', p.toArray().map((v) => v.toFixed(0)).join(), 'fastest', fast.toFixed(2)); assert(p.z > 215 && Math.abs(p.x + 80) < 25 && fast < .8);
    }
    // On a device too slow for it all a hand is several times too quick: what lies on it still comes along.
    for (const slow of [2, 4]) {
      const s = new Sim(RAPIER, [box('a', 175, [104, 60, 32])], 0); let n = 0; s.slow = slow;
      for (let t = 0; t < 2; t += s.dt) { const k = Math.min(1, Math.max(0, t - .5) / (.7 / slow)); if (n++ % 4 === 0) show(s, 'right', { at: [-.08 * k, .15 + .06 * k, 0], up: true, curl: .1 }); s.step(); }
      const p = at(s, 'a'); console.log(slow, 'times too slow:', p.toArray().map((v) => v.toFixed(0)).join()); assert(p.z > 215 && Math.abs(p.x + 80) < 40);
    }
    // The fist opens with the palm up: it stays there. With the palm down it falls.
    for (const up of [true, false]) {
      const s = new Sim(RAPIER, [box('a', 200 + (up ? 32 : -32), [40, 40, 40])], 0); s.grab('a', at(s, 'a'), 'right', new T.Quaternion()); run(s, .3); s.release('right');
      for (let t = 0; t < 1.2; t += s.dt) { show(s, 'right', { at: [0, .2, 0], up, curl: Math.max(.1, .8 - t * 3) }); s.step(); }
      const { z } = at(s, 'a'); console.log('opened, palm', up ? 'up' : 'down', z.toFixed(0), 'mm high'); assert(up ? z > 195 : z < 25);
    }
    // Thrown forward: the hand that stops behind it does not hold it back.
    { const s = new Sim(RAPIER, [box('a', 900, [30, 30, 30])], 0); s.grab('a', at(s, 'a'), 'right', new T.Quaternion()); run(s, .2);
      let x = 0; for (let t = 0; t < .2; t += s.dt) { x = 1500 * t; s.pullTo(new T.Vector3(x, 0, 900), 'right', new T.Quaternion()); s.step(); } s.release('right');
      const from = at(s, 'a').x; for (let t = 0; t < .2; t += s.dt) { show(s, 'right', { at: [(x + 300 * t) / 1000, .9, 0], up: true, curl: .4 }); s.step(); }
      const far = at(s, 'a').x - from; console.log('thrown, mm in 0.2 s', far.toFixed(0)); assert(far > 180); }
    // Lifted between two flat hands.
    { const s = new Sim(RAPIER, [box('a', 25, [80, 80, 50])], 0), side = (sign, x, z) => [-20, 0, 20].flatMap((y) => [-14, 0, 14].flatMap((h) => [sign * x, y, z + h, sign * x, y, z + h, 10])); run(s, .2);
      for (let t = 0; t < 1.8; t += s.dt) { const x = 80 - Math.min(1, t / .5) * 45, z = 30 + Math.max(0, Math.min(1, t - .7)) * 100; s.hand('left', side(-1, x, z)); s.hand('right', side(1, x, z)); s.step(); }
      near(at(s, 'a').z, 125, .08, 'lifted between two hands, mm'); }
    const s = new Sim(RAPIER, [box('a', 260, [30, 30, 30])], 0), t0 = performance.now(); for (let i = 0; i < 300; i++) { show(s, 'right', { at: [0, .15, 0], up: true }); show(s, 'left', { at: [.3, .15, 0] }); s.step(); } console.log('two hands, ms a step', ((performance.now() - t0) / 300).toFixed(2));
  }
  console.log('PASS: physics');
} finally { await server.close(); }
