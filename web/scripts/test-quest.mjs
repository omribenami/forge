import assert from 'node:assert/strict';
import * as T from 'three';
import { createServer } from 'vite';

// The content module reads page parameters on import.
Object.assign(globalThis, { location: new URL('http://forge.test/'), innerWidth: 1280, innerHeight: 960, screen: { width: 1280, height: 960 }, matchMedia: () => ({ matches: false }) });
const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false } });
try {
  const { Piece, Grab, pinched, pick, suspects } = await server.ssrLoadModule('/src/quest/manipulation.ts');
  const { solve, apply, link } = await server.ssrLoadModule('/src/quest/magnet.ts');
  const { crossing } = await server.ssrLoadModule('/src/quest/tasks.ts');
  const join = (moving, fixed) => { const s = solve([...moving], fixed); if (s) { apply(moving, s); link(moving, s.other); } return s?.other; };
  const clash = (moving, fixed) => {
    const { pieces, pairs } = suspects(moving, fixed), all = [...moving, ...fixed].flatMap(p => p.surfaces);
    return pieces[crossing(pairs.map(q => ({ a: all.find(s => s.mesh.geometry.uuid === q.a).tree, b: q.shapes[1], tag: q.tag, relative: new T.Matrix4().fromArray(q.relative) })))];
  };
  const V = T.Vector3, Q = T.Quaternion;
  const near3 = (t, d, y) => assert(Math.abs(t.distance - d) < 1e-5 && Math.abs(t.normal.y - y) < 1e-5, JSON.stringify(t));
  const part = (id, x, geo = new T.BoxGeometry(30,30,30)) =>
    new Piece(id, id, '#00aaff').build([new T.Mesh(geo)], new T.Matrix4().makeTranslation(x,0,0));
  const a = part('a', 100), b = part('b', 140), c = part('c', 176);
  // Whole hands: a fist and a grasp from two sides take hold, opening lets go, and nothing happens in empty air.
  {
    const { Grasp, JOINTS, read } = await server.ssrLoadModule('/src/quest/grasp.ts'), { handPose } = await import('./pose.mjs');
    const hand = (o) => { const j = handPose(o); return read(JOINTS.map((n) => new V(...j[n])), 'right'); };
    const flat = hand({ at: [0, 0, 0] }); assert(flat.out.y < -.99 && flat.straight.every((s) => s > .99)); assert(Grasp.fist(hand({ at: [0, 0, 0], curl: 1 })));
    assert.equal(read(JOINTS.map(() => new V()), 'right'), undefined, 'no usable tracking');
    assert(hand({ at: [0, 0, 0], up: true }).out.y > .99, 'palm up');
    const cube = part('cube', 0), feel = (p, reach) => { const t = cube.touch(p, reach); return t && { part: cube, ...t }; };
    near3(cube.touch(new V(0, .02, 0), .01), .005, 1); near3(cube.touch(new V(0, .013, 0), .01), -.002, 1); assert.equal(cube.touch(new V(0, .04, 0), .01), undefined);
    const play = (poses, sense = feel) => { const g = new Grasp(); let t = 1000, hold; for (const o of poses) { hold ||= g.closing(hand(o), t += 40, sense); if (hold) break; } return { g, hold }; };
    const steps = (from, to, more, key) => Array.from({ length: 9 }, (_, i) => ({ ...more, [key]: from + (to - from) * i / 8 }));
    const fist = play(steps(0, 1, { at: [0, .045, 0] }, 'curl')); assert.equal(fist.hold?.kind, 'fist'); assert.equal(fist.hold.on.part, cube);
    assert.equal(play(steps(0, 1, { at: [0, .3, 0] }, 'curl')).hold, undefined, 'a fist in the air');
    assert.equal(play(steps(1, 1, { at: [0, .045, 0] }, 'curl')).hold, undefined, 'a fist that comes along closed');
    assert(fist.g.holding(hand({ at: [0, .5, 0], curl: .95 })), 'carried'); assert(!fist.g.holding(hand({ at: [0, .5, 0], curl: .1 })), 'opened');
    // Fingers above, thumb below: they stop at the surface, 30 mm apart.
    const about = { at: [0, .019, .118], curl: 0 }, span = play(steps(.07, .036, about, 'gap')); assert.equal(span.hold?.kind, 'span');
    assert(span.g.holding(hand({ ...about, gap: .035 }))); assert(span.g.holding(hand({ ...about, gap: .045 }))); assert(!span.g.holding(hand({ ...about, gap: .06 })));
    assert.equal(play(steps(.036, .036, about, 'gap')).hold, undefined, 'fingers that only rest on it');
    assert.equal(play(steps(.09, .06, about, 'gap')).hold, undefined, 'only one side touched');
  }
  // The work surface: what is recommended for a person and a room.
  {
    const { advise, readRoom } = await server.ssrLoadModule('/src/quest/room.ts'), at = (x, z) => new T.Vector2(x, z), near = (a, b, e = .011) => assert(Math.abs(a - b) < e, `${a} is not ${b}`);
    const open = { walls: [], tables: [] }, stand = advise(new V(0, 1.65, 0), 0, { ...open, floor: 0 }), sit = advise(new V(0, 1.2, 0), 0, { ...open, floor: 0 });
    assert.equal(stand.how, 'standing'); near(stand.y, 1.05); assert.equal(sit.how, 'sitting'); near(sit.y, .7); near(stand.z, -.55); assert.equal(stand.measured, false);
    near(advise(new V(0, 0, 0), 0, open).y, -.55);
    // Large where there is room, smaller between walls, whichever way they are known.
    const wall = (x) => [at(x, -3), at(x, 3)], up = new V(0, 1.65, 0), here = (more) => advise(up, 0, { ...open, floor: 0, ...more });
    assert.equal(here({ walls: [wall(-2), wall(2)] }).w, 1.6);
    assert.equal(here({ walls: [wall(-.65), wall(2)] }).w, 1);
    assert.equal(here({ walls: [[at(-3, -.9), at(3, -.9)]] }).d, .5);
    assert.equal(here({ bounds: [at(-.6, -2), at(.6, -2), at(.6, 1), at(-.6, 1)] }).w, 1);
    // A real table wins: its height, size and direction, read from what the headset reports.
    const turn = new Q().setFromAxisAngle(new V(0, 1, 0), .3), polygon = [[-.7, -.35], [.7, -.35], [.7, .35], [-.7, .35]].map(([x, z]) => ({ x, y: 0, z })), middle = new V(0, .74, -.65);
    const table = { position: middle, orientation: turn }, floor = { position: new V(), orientation: new Q() };
    const frame = { getPose: (s) => ({ transform: s }), detectedPlanes: new Set([{ orientation: 'horizontal', semanticLabel: 'desk', planeSpace: table, polygon }]) };
    const room = readRoom(frame, {}, new V(0, 1.2, 0), floor), on = advise(new V(0, 1.2, 0), 0, room);
    assert.equal(on.how, 'table'); near(on.y, .74); near(on.w, 1.38); near(on.d, .68); near(on.yaw, .3); near(Math.hypot(on.x - middle.x, on.z - middle.z), 0, .03);
    assert.equal(advise(new V(0, 1.2, 0), Math.PI, room).how, 'sitting', 'A table behind the user is not the one');
  }
  // The steel plate: angles go in and come out, whichever side of it is the thin one, and a hand settles on round ones.
  {
    const { angled, angles, settled } = await server.ssrLoadModule('/src/quest/plate.ts');
    for (const size of [[.1, .002, .15], [.1, .15, .002], [.002, .1, .15]]) for (const [lean, turn] of [[30, 0], [45, 60], [90, 0], [75, -120], [10, 170]]) {
      const q = angled(lean, turn, size), a = angles(q, size);
      assert(Math.abs(a.lean - lean) < 1e-3 && Math.abs(a.turn - turn) < 1e-3, JSON.stringify([size, lean, turn, a]));
      const back = angles(settled(q.clone().premultiply(new Q().setFromAxisAngle(new V(1, 0, 0), .04)), size), size);
      if (!(lean % 15) && !(turn % 15)) assert(Math.abs(back.lean - lean) < 1e-3, JSON.stringify([size, lean, turn, back]));
    }
    const tip = (deg) => angles(settled(new Q().setFromAxisAngle(new V(1, 0, 0), T.MathUtils.degToRad(deg)), [.1, .002, .1]), [.1, .002, .1]).lean;
    assert(tip(3) < .01); assert(Math.abs(tip(22) - 22) < .01, 'Between the round angles it goes where the hand turns it');
  }
  assert(pinched(.018, false) && pinched(.026, true) && !pinched(.026, false));
  assert.equal(pick([a,b], new V(.102,0,0), new T.Ray()), a);
  assert.equal(pick([a,b], new V(), new T.Ray(new V(.14,0,.2), new V(0,0,-1))), b);
  assert.equal(join(a.links, [part('far', 190)]), undefined);
  assert.equal(join(a.links, [b,c]), b);
  assert(Math.abs(a.position.x - .11) < .00001);
  assert.equal(a.links, b.links);
  assert.equal(join(b.links, [c]), c);
  assert.equal(a.links.size, 3);
  const ring = part('ring', 0, new T.TorusGeometry(70, 10, 12, 32));
  assert.equal(join(ring.links, [part('insert',0)]), undefined);
  const g = new Grab(a.links);
  const hand = (x, wrist = new Q()) => ({ point: new V(x,0,0), wrist });
  g.hands.set('left', hand(.116));
  g.rebase();
  g.hands.set('left', hand(.2, new Q().setFromAxisAngle(new V(0,1,0), Math.PI/2)));
  g.move();
  assert(c.position.distanceTo(new V(.2,0,-.06)) < 1e-5);
  g.hands.set('right', hand(.3));
  g.rebase();
  // A second hand that only steadies the part does not resize it.
  for (const x of [.31, .285, .318]) { g.hands.set('right', hand(x)); g.move(); assert.equal(c.scale.x, 1); }
  g.hands.set('right', hand(.42));
  g.move();
  assert(Math.abs(c.scale.x - 2) < 1e-6);
  const held = c.position.clone();
  g.hands.delete('left'); g.rebase(); g.move();
  assert(c.position.distanceTo(held) < 1e-6);
  // Nearly parallel faces become flush, and touching is not a clash.
  const d = part('d', 0), e = part('e', 40);
  e.quaternion.setFromAxisAngle(new V(0,0,1), .15);
  assert.equal(join(new Set([e]), [d]), d);
  assert(e.quaternion.angleTo(new Q()) < 1e-4);
  assert(Math.abs(e.position.x - .03) < 1e-5);
  assert.equal(clash([e], [d]), undefined);
  e.position.x = .02;
  assert.deepEqual(clash([e], [d]), [e, d]);

  // Sticky in the hand: catches, holds, squares up, slides, and lets go only when pulled away.
  const still = part('still', 0, new T.BoxGeometry(60, 60, 60)), tool = part('tool', 90);
  const carry = new Grab(new Set([tool])), at = (x, y = 0, wrist = new Q()) => ({ point: new V(x, y, 0), wrist });
  carry.hands.set('left', at(.09)); carry.rebase();
  const go = (x, y = 0, wrist, frames = 40) => {
    for (let i = 0; i < frames; i++) { carry.hands.set('left', at(x, y, wrist)); carry.move(); carry.magnet.pull(carry, [tool], [still], 1/72, 0); }
    return tool.position;
  };
  go(.068); assert(!carry.magnet.stick, 'Caught from too far');
  go(.047, .002, new Q().setFromAxisAngle(new V(1,0,.5).normalize(), .1));
  assert.equal(carry.magnet.stick?.other, still);
  assert(Math.abs(tool.position.x - .045) < 1e-4 && Math.abs(tool.position.y) < 1e-4 && tool.quaternion.angleTo(new Q()) < 1e-3, 'Not flush, centred and square');
  go(.047, .0075); assert(Math.abs(tool.position.y - .0075) < 1e-4, 'Should slide along the face');
  go(.047, .014); assert(Math.abs(tool.position.y - .015) < 1e-4, 'Edges should line up');
  // A gentle pull stretches, springs back when released, and pops off soon after.
  const stretch = [.050, .056, .062, .066].map(x => go(x, 0).x - .045);
  assert(stretch[0] < .002 && stretch.every((d, i) => !i || d > stretch[i-1]) && stretch[3] > .005 && stretch[3] < .015, 'Stretch ' + stretch);
  assert(carry.magnet.finish([tool], [still])); assert(Math.abs(tool.position.x - .045) < 1e-9, 'Should spring back');
  // Picked up where it was attached, it starts out held and comes off on its own.
  carry.hands.set('left', at(.045)); carry.rebase(); carry.magnet.prime([tool], [still]);
  assert.equal(go(.047).x.toFixed(4), '0.0450');
  const events = [];
  for (let x = .047; x < .075; x += .0005) { carry.hands.set('left', at(x)); carry.move(); const e = carry.magnet.pull(carry, [tool], [still], 1/72, .04); if (e) events.push([e, +(x - .045).toFixed(4)]); }
  assert.equal(events.length, 1); assert.equal(events[0][0], 'freed'); assert(events[0][1] > .018 && events[0][1] < .026, 'Came off at ' + events[0][1]);
  go(.075); assert(!carry.magnet.stick && Math.abs(tool.position.x - .075) < 1e-4);
  go(.047); assert.equal(carry.magnet.finish([tool], [still])?.other, still, 'Should attach again');
  assert.equal(clash([tool], [still]), undefined);
  // Parts of one model return to their designed fit, even where no flat faces meet.
  const pin = part('pin', 10, new T.SphereGeometry(6)), socket = part('socket', 0, new T.TorusGeometry(20, 5, 24, 48));
  pin.owner = socket.owner = 'base';
  socket.position.set(.3, .1, 0); socket.quaternion.setFromAxisAngle(new V(0,1,0), Math.PI / 2);
  pin.position.set(.308, .110, -.014);
  assert.notEqual(solve([pin], [socket])?.how, 'seat');           // turned a quarter away: not that way round
  pin.quaternion.setFromAxisAngle(new V(0,1,0), 1.3);
  const fit = solve([pin], [socket]);
  assert.equal(fit.how, 'seat'); apply([pin], fit);
  assert(pin.position.distanceTo(new V(.3, .1, -.01)) < 1e-6);
  // Dense, touching meshes were what froze the headset.
  const big = (id, x) => part(id, x, new T.BoxGeometry(60, 60, 60, 110, 110, 110)), left = big('l', 0), right = big('r', 61);
  const round = (id, x) => part(id, x, new T.SphereGeometry(30, 280, 200)), ball1 = round('b1', 0), ball2 = round('b2', 61);
  const worst = (m, f) => { const times = []; let key; const cursor = { i: 0 }; for (let i = 0; i < 80; i++) { m.position.x = .0605 + i * 1e-5; const t = performance.now(); key = solve([m], [f], key, cursor)?.key; if (i > 20) assert(key, 'Lost hold'); if (i > 20) { times.push(performance.now() - t); } } times.sort((a, b) => a - b); return times; };
  const cost = [worst(right, left), worst(ball2, ball1)];
  console.log('magnet worst ms, flat and round, ' + left.surfaces[0].tree.geometry.index.count / 3 + ' triangles:', cost.map(x => [x[30], x.at(-1)].map(v => v.toFixed(2)).join(' median, ')).join(' max  |  '));
  assert(cost.every(x => x[30] < 1.5), 'Magnet too slow for a headset frame');

  // Layout in Forge terms: inspection zoom and bench turns never leak into the saved millimetres.
  // Thinning a big toolpath keeps its layers, line numbers and outer size.
  const { Content, lighten } = await server.ssrLoadModule('/src/quest/content.ts');
  const { transform } = await server.ssrLoadModule('/src/quest/manipulation.ts');
  const many = new Float32Array(200000 * 7);
  for (let i = 0; i < 200000; i++) many.set([i % 100, 0, Math.floor(i / 2000), i % 100 + 1, 5, Math.floor(i / 2000), i % 5 === 0 ? 1 : i % 5 === 1 ? 6 : 3], i * 7);
  const table = Array.from({ length: 100 }, (_, i) => ({ z: i, line_start: i * 50, line_end: i * 50 + 49, seg_start: i * 2000, seg_count: 2000 }));
  const thin = lighten(many.buffer, table);
  assert.equal(thin.layers.length, 100);
  assert(thin.layers.every((l, i) => l.line_start === i * 50 && l.seg_count >= 400));
  assert.equal(thin.layers.reduce((n, l) => n + l.seg_count, 0) * 28, thin.data.byteLength);
  assert.deepEqual(thin.walls.max.toArray(), [96, 5, 99]);
  // Miniatures: far fewer triangles, same silhouette.
  const { shrink } = await server.ssrLoadModule('/src/quest/tasks.ts');
  const ball = new T.SphereGeometry(20, 200, 150).toNonIndexed().attributes.position.array;
  const full = new T.Box3().setFromArray(ball), small = shrink(ball, full), mini = new T.Box3().setFromArray(small);
  assert(small.length < ball.length / 4 && small.length > 9000);
  assert(mini.min.distanceTo(full.min) < 1.5 && mini.max.distanceTo(full.max) < 1.5);
  const c2 = new Content('Playground');
  const pose = { position: [100, 20, 5], rotation: [0, 0, 90], scale: 1, visible: true };
  const upright = new T.Matrix4().makeRotationX(-Math.PI / 2);
  const local = new T.Matrix4().compose(new V(100,20,5), new Q().setFromEuler(new T.Euler(0,0,Math.PI/2)), new V(1,1,1));
  const f = new Piece('f', 'f', '#00aaff').build([new T.Mesh(new T.BoxGeometry(30,20,10))], upright.clone().multiply(local));
  f.owner = 'f';
  c2.adopt([f], { id: 'f', pose, center: new V(), saved: true });
  const other = part('o', 0); other.owner = 'o';
  c2.adopt([other], { id: 'o', pose: { position: [0,0,0], rotation: [0,0,0], scale: 1, visible: true }, center: new V(), saved: true });
  c2.fit();
  transform([c2.view, ...c2.parts], new V(), new V(.1,.2,.3), new Q().setFromAxisAngle(new V(0,1,0), .7), 3);
  assert.deepEqual(c2.layout().poses.get('f'), pose);
  c2.checkpoint();
  // 10 mm to the right in the design, whatever the zoom and turn.
  f.position.add(new V(.01,0,0).applyQuaternion(c2.view.quaternion).multiplyScalar(c2.view.scale.x));
  const moved = c2.layout().poses.get('f');
  assert(Math.abs(moved.position[0] - 110) < .01 && Math.abs(moved.position[1] - 20) < .01 && Math.abs(moved.scale - 1) < 1e-4, JSON.stringify(moved));
  c2.explode(true); c2.settle(); c2.explode(false); c2.settle();
  assert(Math.abs(c2.layout().poses.get('f').position[0] - 110) < .01);
  c2.discard([f]);
  assert.equal(c2.parts.length, 1);
  c2.undo(); c2.settle();
  assert.deepEqual(c2.layout().poses.get('f'), pose);
  c2.undo(false); c2.settle();
  assert.equal(c2.parts.length, 1);
  // Taking one piece off leaves the others attached.
  const trio = [0, 40, 80].map((x, i) => { const p = part('t' + i, x); p.owner = 't' + i; return p; });
  link([trio[0]], trio[1]); link([trio[2]], trio[1]); c2.separate([trio[2]]);
  assert.deepEqual(trio.map(p => p.links.size), [2, 2, 1]);
  c2.actual(); c2.settle();
  assert(Math.abs(c2.view.scale.x - 1) < 1e-9);
  console.log('PASS: sticky magnet, designed fit, flush faces, clash, design-space layout, explode round trip, discard and undo');
  console.log('PASS: pinch hysteresis, direct/ray picks, surface gap, linked rotation, resize and handoff');
} finally { await server.close(); }
