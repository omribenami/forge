// Physics mode in the headset workshop, driven by synthetic hands on the production bundle: a planetary fidget
// that spins, and a mount whose magnets hold it, and what hangs in it, under steel.
// MODELS=<json>: use real models instead of the ones made here: {fidget:{glb}, mount:{glb}, pad:{glb,position,rotation}}.
import { handPose } from './pose.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';
import * as T from 'three';

const port = +(process.env.PORT || 18561), base = 'http://127.0.0.1:' + port, SHOT = process.env.SHOT || '/tmp/forge-quest-physics';
fs.mkdirSync(SHOT, { recursive: true });

// ---------------------------------------------------------------- models
function glb(parts) {
  const chunks = [], views = [], accessors = [];
  let at = 0;
  const put = (array, type, componentType, extra = {}) => {
    const b = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    views.push({ buffer: 0, byteOffset: at, byteLength: b.length }); chunks.push(b); at += b.length;
    return accessors.push({ bufferView: views.length - 1, componentType, count: array.length / (type === 'VEC3' ? 3 : 1), type, ...extra }) - 1;
  };
  const meshes = parts.map(({ geo }) => {
    const p = geo.attributes.position.array, box = new T.Box3().setFromBufferAttribute(geo.attributes.position);
    const index = geo.index ? Uint32Array.from(geo.index.array) : Uint32Array.from({ length: p.length / 3 }, (_, i) => i);
    return { primitives: [{ attributes: { POSITION: put(Float32Array.from(p), 'VEC3', 5126, { min: box.min.toArray(), max: box.max.toArray() }) }, indices: put(index, 'SCALAR', 5125) }] };
  });
  const bin = Buffer.concat(chunks), json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: parts.map((_, i) => i) }],
    nodes: parts.map((p, i) => ({ mesh: i, name: p.name })), meshes, accessors, bufferViews: views, buffers: [{ byteLength: bin.length }] }));
  const text = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 32)]), head = Buffer.alloc(20), mid = Buffer.alloc(8);
  head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + text.length + bin.length, 8); head.writeUInt32LE(text.length, 12); head.write('JSON', 16);
  mid.writeUInt32LE(bin.length, 0); mid.write('BIN\0', 4);
  return Buffer.concat([head, text, mid, bin]);
}
/** A closed solid from a predicate on a grid: only faces between inside and outside. */
function carve(xs, ys, zs, inside) {
  const v = [], solid = (i, j, k) => i >= 0 && j >= 0 && k >= 0 && i < xs.length - 1 && j < ys.length - 1 && k < zs.length - 1
    && inside((xs[i] + xs[i + 1]) / 2, (ys[j] + ys[j + 1]) / 2, (zs[k] + zs[k + 1]) / 2);
  const g = [xs, ys, zs];
  for (let i = 0; i < xs.length - 1; i++) for (let j = 0; j < ys.length - 1; j++) for (let k = 0; k < zs.length - 1; k++) if (solid(i, j, k))
    for (let a = 0; a < 3; a++) for (const s of [0, 1]) {
      const n = [i, j, k]; n[a] += s ? 1 : -1;
      if (solid(...n)) continue;
      const b = (a + 1) % 3, c = (a + 2) % 3, at = (u, w) => { const p = [i, j, k]; p[a] += s; p[b] += u; p[c] += w; return p.map((q, d) => g[d][q]); };
      const quad = [at(0, 0), at(1, 0), at(1, 1), at(0, 1)];
      for (const t of s ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]) v.push(...quad[t]);
    }
  return new T.BufferGeometry().setAttribute('position', new T.Float32BufferAttribute(v, 3));
}
const gear = (teeth, r, depth, turn, x, y, hole, h = 10) => {
  const line = Array.from({ length: teeth * 12 }, (_, i) => { const a = i / teeth / 12 * 2 * Math.PI, q = r + depth * Math.tanh(3 * Math.cos(teeth * (a - turn))) / 1.0; return new T.Vector2(q * Math.cos(a), q * Math.sin(a)); });
  const shape = new T.Shape(line);
  if (hole) shape.holes.push(new T.Path().absarc(0, 0, hole, 0, 7, true));
  return new T.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false }).translate(x, y, 0);
};
function fidget() {
  const m = .75, zs = 14, zp = 22, zr = 58, d = m * (zs + zp), out = [];
  const ring = new T.Shape(Array.from({ length: 4 }, (_, i) => new T.Vector2(...[[-1, -1], [1, -1], [1, 1], [-1, 1]][i].map((s) => s * 50))));
  ring.holes.push(new T.Path(Array.from({ length: zr * 12 }, (_, i) => { const a = i / zr / 12 * 2 * Math.PI, q = m * zr + .3 + .6 * Math.tanh(3 * Math.cos(zr * a)); return new T.Vector2(q * Math.cos(a), q * Math.sin(a)); })));
  out.push({ name: 'p0', geo: new T.ExtrudeGeometry(ring, { depth: 10, bevelEnabled: false }) }, { name: 'p1', geo: gear(zs, m * zs - .3, .6, Math.PI / zs, 0, 0, 4) });
  for (let i = 0; i < 3; i++) { const a = i / 3 * 2 * Math.PI; out.push({ name: 'p' + (i + 2), geo: gear(zp, m * zp - .3, .6, a, d * Math.cos(a), d * Math.sin(a), 4) }); }
  return out;
}
const mount = () => [{ name: 'p0', geo: carve([-35, -23.2, -2.8, 2.8, 23.2, 35], [-60, -53, -42.6, -27, -16.6, 0, 6, 42, 46], [0, 5, 15, 64.2, 69.4, 70], (x, y, z) => {
  if (z > 64.2 && y < 6) return !(z < 69.4 && Math.abs(x) > 2.8 && Math.abs(x) < 23.2 && ((y > -53 && y < -42.6) || (y > -27 && y < -16.6)));
  return (y > 0 && y < 6) || (z < 5 && y > 0) || (z < 15 && y > 42);
}) }];
function pad() {    // a shell with its back missing, in several pieces, as reference models are
  const body = new T.BoxGeometry(90, 32, 60, 6, 3, 4), index = [...body.index.array].slice(0, -36);
  body.setIndex(index);
  return [{ name: 'p0', geo: body }, { name: 'p1', geo: new T.SphereGeometry(12, 20, 12).translate(-40, 0, 10) }, { name: 'p2', geo: new T.SphereGeometry(12, 20, 12).translate(40, 0, 10) }];
}
/** Links in a row, each with an eye round the pin of the one before: 0.4 mm of play, as printed in place. */
function chain() {
  const ring = new T.Shape().absarc(0, 0, 6, 0, 2 * Math.PI), block = (x0, x1, z0, z1) => new T.BoxGeometry(x1 - x0, 12, z1 - z0).translate((x0 + x1) / 2, 0, (z0 + z1) / 2);
  ring.holes.push(new T.Path().absarc(0, 0, 3.4, 0, 2 * Math.PI, true));
  const pieces = [new T.ExtrudeGeometry(ring, { depth: 4, bevelEnabled: false, curveSegments: 32 }).translate(0, 0, 4), block(4.5, 25, 4, 8), block(20, 25, 0, 12), block(20, 36, 0, 3.6), block(20, 36, 8.4, 12),
    new T.CylinderGeometry(3, 3, 12, 48).rotateX(Math.PI / 2).translate(32, 0, 6)].map((g) => (g.index ? g.toNonIndexed() : g).attributes.position.array);
  const link = new Float32Array(pieces.reduce((n, a) => n + a.length, 0));
  pieces.reduce((n, a) => { link.set(a, n); return n + a.length; }, 0);
  return [0, 1, 2, 3].map((i) => ({ name: 'p' + i, geo: new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(link.slice(), 3)).translate(i * 32, 0, 0) }));
}
/** A box and its lid, held by a ridge of 0.3 mm in a groove. */
const turned = (profile) => new T.LatheGeometry([...profile, profile[0]].reverse().map((p) => new T.Vector2(...p)), 64).rotateX(Math.PI / 2);
const boxed = () => [{ name: 'p0', geo: turned([[0, 0], [36, 0], [36, 36], [33, 36], [33, 33.6], [33.3, 33.3], [33.3, 32.9], [33, 32.6], [33, 4], [0, 5]]) },
  { name: 'p1', geo: turned([[0, 29], [32.9, 29], [32.9, 32.7], [33.2, 33], [33.2, 33.2], [32.9, 33.5], [32.9, 36], [36, 36], [36, 60], [0, 60]]) }];
const real = process.env.MODELS && JSON.parse(fs.readFileSync(process.env.MODELS, 'utf8'));
const files = real ? Object.fromEntries(['fidget', 'mount', 'pad', 'toy'].map((k) => [k, fs.readFileSync(real[k].glb)]))
  : { fidget: glb(fidget()), mount: glb(mount()), pad: glb(pad()), toy: glb(chain()) };
files.case = glb(boxed());
files.ring = glb([{ name: 'p0', geo: new T.TorusGeometry(20, 4, 16, 48) }]);
files.slab = glb([{ name: 'p0', geo: new T.BoxGeometry(240, 290, 5, 190, 190, 1) }]);      // 145000 triangles
const names = { fidget: 'Planetary fidget', mount: 'Magnetic mount', pad: 'Game controller', toy: 'Flexi chain', slab: 'Dense slab', case: 'Case with a lid', ring: 'Ring' };
const seat = real?.pad || { position: [0, 24.5, 36], rotation: [0, 0, 0] };
const count = (b) => JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12))).meshes.length;
const scenes = { mount: { model_id: 'm_mount', refs: [{ id: 'pad', shape: 'model', model_id: 'm_pad', label: names.pad, ...seat, glb: undefined, scale: 1, visible: true }] }, fidget: { model_id: 'm_fidget', refs: [] },
  // The rings hang in each other, and reach below everything else.
  case: { model_id: 'm_case', refs: [[90, 0], [110, 90]].map(([x, turn], i) => ({ id: 'ring' + i, shape: 'model', model_id: 'm_ring', label: 'Ring ' + i, position: [x, 0, -10], rotation: [turn, 0, 0], scale: 1, visible: true })) },
  toy: { model_id: 'm_toy', refs: [{ id: 'cube', shape: 'box', label: 'Cube', size: [30, 30, 30], position: [0, 90, 15], rotation: [0, 0, 0], scale: 1, visible: true }] } };

// ---------------------------------------------------------------- headset
const server = spawn(process.execPath, [fileURLToPath(new URL('../mock/server.mjs', import.meta.url)), '--static', '--port', String(port)], { stdio: 'ignore' });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-gpu', '--ignore-gpu-blocklist'] });
const errors = [];
async function enter(kind) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.setDefaultTimeout(30000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (!m.location().url.includes('/slice?') && m.type() === 'error' && !/404|401/.test(m.text())) errors.push(m.text()); });
  const sample = await (await fetch(base + '/api/models/m_knob0003')).json(), writes = [];
  page.on('request', (r) => { if (r.method() !== 'GET' && !r.url().endsWith('/quest/note')) writes.push(r.method() + ' ' + r.url()); });
  // Physics on Forge's computer (COMPUTER=1), or refused, so that the headset runs its own.
  await page.routeWebSocket('**/api/quest/physics*', (ws) => {
    if (!process.env.COMPUTER) return void ws.close();
    const bench = spawn(process.execPath, [fileURLToPath(new URL('../../src/forge/static/physics/bench-node.mjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'inherit'] });
    createInterface({ input: bench.stdout }).on('line', (line) => ws.send(line));
    ws.onMessage((piece) => bench.stdin.write(piece));
    ws.onClose(() => bench.kill());
    page.on('close', () => bench.kill());
  });
  await page.route('**/api/quest/note', (r) => r.fulfill({ status: 204 }));
  await page.route('**/api/quest/voice', (r) => r.fulfill({ json: { enabled: false, paired: false } }));
  await page.route('**/api/playground', (r) => r.fulfill({ json: { scene: scenes[kind] } }));
  await page.route('**/api/models/m_{fidget,mount,pad,toy,slab,case,ring}**', (r) => {
    const [, id, rest] = r.request().url().match(/m_(fidget|mount|pad|toy|slab|case|ring)(\/glb)?/);
    return rest ? r.fulfill({ body: files[id], contentType: 'model/gltf-binary' }) : r.fulfill({ json: { ...sample, id: 'm_' + id, title: names[id], glb_url: `/api/models/m_${id}/glb`,
      parts: Array.from({ length: count(files[id]) }, (_, i) => ({ ...sample.parts[0], id: 'p' + i, name: 'p' + i })) } });
  });
  await page.addInitScript(`window.handPose = ${handPose}`);
  await page.addInitScript(() => {
    const identity = { x: 0, y: 0, z: 0, w: 1 };
    window.XRWebGLBinding = undefined;
    WebGL2RenderingContext.prototype.makeXRCompatible = async () => {};
    window.XRWebGLLayer = class { framebufferWidth = 1280; framebufferHeight = 960; framebuffer = null; getViewport() { return { x: 0, y: 0, width: 1280, height: 960 }; } };
    const away = { x: .4, y: -.2, z: -.3, down: false };
    window.hands = { right: { ...away }, left: null };
    const sources = { right: { handedness: 'right', hand: { get: (n) => ['right', n] }, targetRaySpace: ['right'] }, left: { handedness: 'left', hand: { get: (n) => ['left', n] }, targetRaySpace: ['left'] } };
    const session = new EventTarget(), a = -.3, cos = Math.cos(a), sin = Math.sin(a);
    const transform = { position: { x: 0, y: 0, z: 0 }, orientation: { x: Math.sin(a / 2), y: 0, z: 0, w: Math.cos(a / 2) }, matrix: [1, 0, 0, 0, 0, cos, sin, 0, 0, -sin, cos, 0, 0, 0, 0, 1] };
    const frame = { session, getViewerPose: () => ({ transform, views: [{ transform, projectionMatrix: [1.6, 0, 0, 0, 0, 2.13, 0, 0, 0, 0, -1, -1, 0, 0, -.028, 0] }] }),
      getJointPose: ([side, name]) => { const h = hands[side], j = h.joints?.[name]; if (j) return { radius: .009, transform: { position: { x: j[0], y: j[1], z: j[2] }, orientation: h.turn || identity } }; return { transform: { position: { x: h.x + (name === 'thumb-tip' && !h.down ? .05 : 0), y: h.y, z: h.z }, orientation: h.turn || identity } }; },
      getPose: () => ({ transform: { position: { x: 3, y: 3, z: 0 }, orientation: identity } }) };
    Object.assign(session, { visibilityState: 'visible', environmentBlendMode: 'alpha-blend', requestReferenceSpace: async () => ({}), updateRenderState() {},
      requestAnimationFrame: (cb) => requestAnimationFrame((t) => { window.framesXR = (window.framesXR || 0) + 1; window.each?.(t); cb(t, frame); }), cancelAnimationFrame: (id) => cancelAnimationFrame(id),
      end: async () => session.dispatchEvent(new Event('end')) });
    Object.defineProperty(session, 'inputSources', { get: () => Object.entries(hands).filter(([, h]) => h).map(([s]) => sources[s]) });
    Object.defineProperty(navigator, 'xr', { value: { isSessionSupported: async () => true, requestSession: async () => session } });
  });
  await page.goto(base + '/?quest=1&boot=0&quality=low&playground=1');
  await page.getByText('Enter workshop').click();
  await page.waitForFunction(() => window.framesXR > 6 && window.__quest.content.parts.length > 0 && !window.__quest.loading, null, { polling: 50 });
  await page.addStyleTag({ content: '#app > :not(.stage), .stage > :not(canvas.gl), dialog { display: none !important; }' });
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    const q = window.__quest, v = q.bench.position;
    /** Point the hand at a bench position (metres). */
    window.reach = (side, p, down) => { const w = q.bench.localToWorld(v.clone().fromArray(p)); hands[side] = { ...hands[side], x: w.x, y: w.y, z: w.z, down }; };
    /** Move it there in a straight line, in real time. */
    window.glide = (side, to, ms) => new Promise((done) => { const h = hands[side], a = { x: h.x, y: h.y, z: h.z }, w = q.bench.localToWorld(v.clone().fromArray(to)), t0 = performance.now();
      window.each = () => { const k = Math.min(1, (performance.now() - t0) / ms); for (const c of 'xyz') h[c] = a[c] + (w[c] - a[c]) * k; if (k === 1) { window.each = undefined; done(); } }; });
    window.poses = () => q.content.parts.map((p) => [...p.position.toArray(), ...p.quaternion.toArray()].map((n) => +n.toFixed(6)));
    window.seen = (id) => q.physics.rigs.find((r) => r.id === id).seen;
    q.content.actual(); q.content.settle();
    const d = q.dial; d.rest.position.copy(d.dock.position); d.root.position.copy(d.dock.position); d.pinned = true;
  });
  await page.waitForTimeout(600);
  const press = (label) => page.evaluate((l) => { const d = window.__quest.dial, item = [...d.items, d.centre].find((i) => i.label === l); if (!item) throw Error('No ' + l + ' in ' + d.items.map((i) => i.label)); item.act(); }, label);
  const before = await page.evaluate(() => poses()), t = Date.now();
  await press('Physics');
  await page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 });
  console.log(kind, 'ready after', Date.now() - t, 'ms');
  const stop = async () => {
    await press('Stop'); await page.waitForTimeout(200);      // news still on its way must not move anything
    assert.deepEqual(await page.evaluate(() => poses()), before, 'The layout must come back exactly');
    assert.equal(await page.evaluate(() => window.__quest.content.dirty), false, 'Physics must not leave unsaved changes');
    assert.deepEqual(writes, [], 'Physics must not write to Forge');
  };
  // The ground is the work surface, whatever stood lower.
  const [ground, lift] = await page.evaluate(() => { const { up, k, built } = window.__quest.physics; return [built.floor * k + up, up]; });
  assert(Math.abs(ground + .177) < 1e-6, 'Things fall on the work surface itself');
  const say = (id) => page.evaluate((k) => { const q = window.__quest; return q.physics.say(q.content.parts.find((p) => p.owner === k)); }, id);
  const shot = (name) => page.screenshot({ path: `${SHOT}/${name}.png` });
  return { page, press, stop, say, shot, before: before.map(([x, y, ...r]) => [x, y + lift, ...r]) };
}

async function magnets() {
  const { page, press, stop, say, shot, before } = await enter('mount');
  const built = await page.evaluate(() => window.__quest.physics.built);
  console.log('magnets', built.magnets.length, built.magnets[0].size.join('×'), 'overlaps', JSON.stringify(built.crossing));
  assert.equal(built.magnets.length, real ? 6 : 4);
  assert.deepEqual(built.magnets[0].size.slice().sort((a, b) => a - b), [5, 10, 20]);
  assert(built.plate, 'Steel for the magnets to hold on to');
  await page.waitForTimeout(2500);
  const drift = await page.evaluate((was) => { const q = window.__quest; return Object.fromEntries(['base', 'pad'].map((id) => { const i = q.content.parts.findIndex((p) => p.owner === id), p = q.content.parts[i].position; return [id, Math.hypot(p.x - was[i][0], p.y - was[i][1], p.z - was[i][2]) * 1000]; })); }, before);
  console.log('after 2.5 s of gravity, mm moved:', JSON.stringify(drift), '|', await say('base'), '|', await say('pad'));
  assert(drift.base < 1, 'The magnets must hold the mount');
  assert(drift.pad < 4, 'The mount must hold the controller');
  assert((await page.evaluate(() => seen('base'))).holding);
  assert((await page.evaluate(() => seen('pad'))).on.includes('base'), 'The controller rests in the mount');
  await shot('mount-holding');
  // Without its magnets it falls, and the controller with it.
  await press('Magnets: on');
  await page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 });
  await page.waitForTimeout(1500);
  const fell = await page.evaluate((was) => (was[0][1] - window.__quest.content.parts[0].position.y) * 1000, before);
  console.log('without magnets it drops', fell.toFixed(0), 'mm'); assert(fell > 30);
  await shot('mount-no-magnets');
  await press('Magnets: off');
  await page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 });
  await page.waitForTimeout(800);
  // A hand on the plate: a light pull does nothing, a hard one takes it off, and it snaps back on.
  const grip = await page.evaluate(() => { const q = window.__quest.physics, r = q.rigs[0]; const m = r.extras.children[0].position.clone().applyQuaternion(r.extras.quaternion).add(r.extras.position); return m.toArray(); });
  await page.evaluate((p) => reach('right', p, false), grip); await page.waitForTimeout(120);
  await page.evaluate((p) => reach('right', p, true), grip); await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => window.__quest.physics.held('right')?.owner), 'base', 'Could not take hold of the mount');
  await page.evaluate((p) => glide('right', [p[0], p[1] - .02, p[2]], 250), grip); await page.waitForTimeout(350);
  const light = await page.evaluate(() => ({ ...seen('base'), n: window.__quest.physics.handN })), said = await say('base');
  console.log('pulled', light.n.toFixed(0), 'N:', said); assert(light.holding && light.n > 10);
  await shot('mount-pulling');
  await page.evaluate((p) => glide('right', [p[0], p[1] - .2, p[2]], 900), grip);
  await page.waitForFunction(() => !seen('base').holding, null, { polling: 50, timeout: 8000 }).catch(() => assert.fail('A hard pull must take it off'));
  console.log('pulled hard:', await say('base'));
  await page.evaluate((p) => glide('right', [p[0], p[1] - .005, p[2]], 700), grip); await page.waitForTimeout(250);
  await page.evaluate((p) => reach('right', [p[0], p[1] - .005, p[2]], false), grip); await page.waitForFunction(() => seen('base').holding, null, { polling: 50, timeout: 6000 }).catch(() => {});
  const back = await page.evaluate(() => seen('base'));
  console.log('brought back near the steel:', await say('base')); assert(back.holding, 'It must snap back on');
  // The pull test, from the dial: it ends by itself and says how much it took.
  await press('Restart'); await page.waitForTimeout(500);
  await page.evaluate(() => { const c = window.__quest.content; c.selected = c.parts[0]; });
  await press('Tests'); await page.waitForTimeout(80); await press('Pull off');
  await page.waitForFunction(() => /lets go|holds  \//.test(window.__quest.note), null, { polling: 50, timeout: 25000 });
  const pulled = await page.evaluate(() => window.__quest.note); console.log('pull test:', pulled); assert.match(pulled, /lets go/);
  await press('Back'); await page.waitForTimeout(80);
  await stop();
  console.log('PASS: magnets hold the mount and the controller');
  await page.close();
}

async function spin() {
  const { page, stop, say, shot, press } = await enter('fidget');
  const { gears } = await page.evaluate(() => window.__quest.physics.built);
  console.log('gears', JSON.stringify(gears)); assert.deepEqual(gears[0]?.teeth, { sun: 14, planet: 22, ring: 58 });
  const [sun, planet] = gears[0].pieces;
  await page.waitForTimeout(700);
  const hub = (i) => page.evaluate((k) => { const b = window.__quest.content.parts[k].box(); return [(b.min.x + b.max.x) / 2, b.max.y, (b.min.z + b.max.z) / 2, (b.max.x - b.min.x) / 2]; }, i);
  const angle = (i) => page.evaluate((k) => { const q = window.__quest.content.parts[k].quaternion; return 2 * Math.atan2(q.y, q.w); }, i);
  const frame0 = await page.evaluate(() => window.__quest.content.parts[0].position.toArray());
  // Pinch the rim of the middle gear, swipe, let go.
  const [x, y, z, r] = await hub(sun), a = [await angle(sun), await angle(planet)];
  await page.evaluate((p) => reach('right', p, false), [x, y, z + r * .8]); await page.waitForTimeout(120);
  await page.evaluate((p) => reach('right', p, true), [x, y, z + r * .8]); await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.__quest.content.parts.indexOf(window.__quest.physics.held('right'))), sun, 'Could not pinch the middle gear');
  await page.evaluate((p) => glide('right', p, 40), [x + r * .35, y, z + r * .7]);
  const b = [await angle(sun), await angle(planet)];
  console.log('gears follow the hand: sun', (b[0] - a[0]).toFixed(2), 'planet', (b[1] - a[1]).toFixed(2));
  // Fingers open as the swipe ends: a hand that lingers brakes, and how long it would linger depends on the machine.
  await page.evaluate(async (p) => { await glide('right', p, 70); hands.right.down = false; }, [x + r * 1.6, y, z + r * .1]); await page.waitForTimeout(80);
  await page.evaluate(() => { hands.right.x += .3; });
  const rpm = () => page.evaluate(() => Math.abs(seen('base').rpm));
  const fast = await rpm(); console.log('let go:', await say('base')); assert(fast > 40, 'It must keep spinning after the swipe');
  // Geared: the planets turn the other way, by the ratio of the teeth.
  const turned = await page.evaluate(() => new Promise((done) => { const m = () => seen('base').inner.map((g) => Math.atan2(g[1], g[0])); let last = m(), sum = [0, 0], n = 0;
    const go = () => { const now = m(); for (const k of [0, 1]) { const d = now[k] - last[k]; sum[k] += Math.atan2(Math.sin(d), Math.cos(d)); } last = now; ++n < 25 ? requestAnimationFrame(go) : done(sum); }; go(); }));
  console.log('turned while coasting: sun', turned[0].toFixed(2), 'planet', turned[1].toFixed(2), 'ratio', (turned[1] / turned[0]).toFixed(3));
  assert(Math.abs(turned[1] / turned[0] + 14 / 72 * (58 / 22 - 1)) < .03, 'The gears must keep their ratio');
  await shot('fidget-spinning');
  await page.waitForTimeout(600); const later = await rpm(); console.log('a little later', later.toFixed(0), 'rpm'); assert(later < fast);
  await page.waitForFunction(() => Math.abs(seen('base').rpm) < 1, null, { polling: 100 });
  // An open hand flicks a planet with a fingertip.
  const [px, py, pz, pr] = await hub(planet), out = Math.hypot(px - x, pz - z), dir = [(px - x) / out, (pz - z) / out];
  await page.evaluate((p) => reach('right', p, false), [px - dir[1] * pr * .9, py + .003, pz + dir[0] * pr * .9]); await page.waitForTimeout(60);
  await page.evaluate(async (p) => { await glide('right', p, 110); hands.right.x += .3; }, [px + dir[1] * pr * .9, py + .003, pz - dir[0] * pr * .9]); await page.waitForTimeout(60);
  const flick = await rpm(); console.log('fingertip flick:', flick.toFixed(0), 'rpm'); assert(flick > 25, 'A fingertip must spin it');
  const moved = await page.evaluate((f) => { const p = window.__quest.content.parts[0].position; return Math.hypot(p.x - f[0], p.y - f[1], p.z - f[2]) * 1000; }, frame0);
  console.log('frame moved', moved.toFixed(2), 'mm'); assert(moved < 15, 'A solid finger nudges the frame at most');
  // Picked up by the frame, it comes along and still spins.
  const [fx, fy, fz, fr] = await hub(0);
  await page.evaluate((p) => reach('left', p, false), [fx - fr * .97, fy, fz + fr * .9]); await page.waitForTimeout(100);
  await page.evaluate((p) => reach('left', p, true), [fx - fr * .97, fy, fz + fr * .9]); await page.waitForTimeout(80);
  await page.evaluate((p) => glide('left', p, 350), [fx - fr * .97, fy + .12, fz + fr * .9]); await page.waitForTimeout(250);
  const lifted = await page.evaluate((f) => (window.__quest.content.parts[0].position.y - f[1]) * 1000, frame0);
  console.log('lifted', lifted.toFixed(0), 'mm:', await say('base')); assert(lifted > 100, 'The frame can be carried');
  const from = await page.evaluate(() => framesXR), t = Date.now(); await page.waitForTimeout(700);
  console.log('frames per second', Math.round((await page.evaluate(() => framesXR) - from) / (Date.now() - t) * 1000));
  await shot('fidget-in-hand');
  await page.evaluate(() => { hands.left.down = false; }); await page.waitForTimeout(100); await press('Restart'); await page.waitForTimeout(200);
  // A clamped gear stands still, and so do the others.
  const held = await page.evaluate((i) => { const q = window.__quest; return q.tryOut('clamp', q.content.parts[i]); }, sun); console.log(held); assert.match(held, /stops all the gears/);
  await page.waitForTimeout(200); const still = await angle(planet), [cx, cy, cz, cr] = await hub(planet);
  await page.evaluate((p) => reach('right', p, false), [cx - cr, cy + .003, cz]); await page.waitForTimeout(60);
  await page.evaluate((p) => glide('right', p, 110), [cx + cr, cy + .003, cz]); await page.waitForTimeout(100);
  assert(Math.abs(await angle(planet) - still) < .02, 'A clamped drive must not turn'); await page.evaluate(() => { hands.right.x += .3; });
  await stop();
  console.log('PASS: the fidget spins');
  await page.close();
}

async function suite() {
  const { page, stop, say, shot, press } = await enter('toy');
  const ready = () => page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 });
  const spots = () => page.evaluate(() => window.__quest.content.parts.filter((p) => p.owner === 'base').map((p) => { const b = p.box(); return [(b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, (b.min.z + b.max.z) / 2, b.max.x - b.min.x]; }));
  const pick = (id) => page.evaluate((k) => { const c = window.__quest.content; c.select?.(c.parts.find((p) => p.owner === k)); c.selected = c.parts.find((p) => p.owner === k); }, id);
  const note = (what, timeout = 15000) => page.waitForFunction((w) => window.__quest.note?.includes(w), what, { polling: 50, timeout }).then(() => page.evaluate(() => window.__quest.note));
  const { links } = await page.evaluate(() => window.__quest.physics.built);
  console.log('joints', JSON.stringify(links)); assert.deepEqual(links[0].kinds.length, count(files.toy) - 1); assert(links[0].kinds.every((k) => k === 'hinge' || k === 'ball'));
  // Picked up by its first link, the rest follows and bends.
  await page.waitForTimeout(400);
  const a = (await spots())[0], n = links[0].groups.length;
  await page.evaluate((p) => reach('right', p, false), a); await page.waitForTimeout(120);
  await page.evaluate((p) => reach('right', p, true), a); await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__quest.physics.held('right')?.owner), 'base');
  await page.evaluate((p) => glide('right', p, 700), [a[0], a[1] + .15, a[2]]); await page.waitForTimeout(700);
  const b = await spots(), last = b.length - 1;
  console.log('lifted by link 1: heights', b.map((p) => ((p[1] - a[1]) * 1000).toFixed(0)).join(), 'mm |', await say('base'));
  assert(b[0][1] - a[1] > .12 && b[last][1] - a[1] > (real ? .01 : .11), 'The whole chain comes along'); void n;
  await shot('chain-in-hand');
  await page.evaluate(() => { hands.right.down = false; }); await page.waitForTimeout(100);
  await page.evaluate(() => { hands.right.x += .3; });
  await press('Restart');
  // Material: heavier, live gravity, clamp.
  await pick('cube'); const plastic = await say('cube');
  await press('Material'); await page.waitForTimeout(60); await press('Steel'); await ready(); await page.waitForTimeout(300);
  console.log('cube:', plastic, '->', await say('cube')); assert.match(await say('cube'), /212 G STEEL/);
  await pick('cube'); await page.waitForTimeout(60); await press('Clamp'); await page.waitForTimeout(100); assert.match(await say('cube'), /CLAMPED/);
  await page.waitForTimeout(60); await press('Clamped');
  // The tests report by themselves.
  await page.waitForTimeout(60); await press('Tests'); await page.waitForTimeout(100); await shot('tests-dial');
  await press('Tilt'); console.log('tilt:', await note('At ')); await page.waitForTimeout(100);
  await press('Drop 25 cm'); console.log('drop:', await note('Hardest hit')); await page.waitForTimeout(100); await shot('dropped');
  await pick('cube'); await press('Pull off'); console.log('pull:', await note('is loose'));
  await press('Back'); await page.waitForTimeout(100);
  await press('Earth'); await page.waitForTimeout(100); await press('Mars'); await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__quest.dial.items.at(-1).label), 'Moon');
  await stop();
  console.log('PASS: joints, materials and tests');
  await page.close();
}

/** What went wrong in a real session, asked for the way Omarchy asks. */
async function voice() {
  const { page, press } = await enter('toy');
  const ask = (r) => page.evaluate(async (q) => { try { return (await window.__quest.command({ key: 'k', ...q })).said || ''; } catch (e) { return 'NO: ' + e.message; } }, r);
  const on = () => page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 });
  const models = () => page.evaluate(() => [...new Set(window.__quest.content.parts.map((p) => p.owner))].length);
  await press('Stop'); await page.waitForTimeout(100);
  // A test asked for before the models are ready waits for them, and answers with its result.
  const drop = await ask({ action: 'physics_try', value: 'drop' }); console.log('drop:', drop); assert.match(drop, /Result: .*(J|landing|apart)/);
  // An interrupted request that is repeated adds one model, and physics goes on by itself.
  const n = await models(), both = await Promise.all([ask({ action: 'add', model_id: 'm_mount' }), ask({ action: 'add', model_id: 'm_mount' })]);
  console.log('added twice:', JSON.stringify(both)); assert.equal(await models(), n + 1); assert.match(both[1], /already on the bench/);
  await on(); console.log('physics went on after the edit');
  assert.match(await ask({ action: 'physics_on' }), /already/);
  assert.equal(await page.evaluate(() => window.__quest.physics.built.magnets.length > 0), true);
  await ask({ action: 'magnet_off' }); await on(); assert.equal(await page.evaluate(() => window.__quest.physics.built.magnets.length), 0, 'magnets out');
  await ask({ action: 'magnet_on' }); await on();
  console.log(await ask({ action: 'physics_try', value: 'steel above' })); await on();
  assert(await page.evaluate(() => { const q = window.__quest; return q.physics.steelPlate.at.y > Math.max(...q.content.parts.map((p) => p.box().max.y)) && q.physics.built.magnets.length; }), 'The plate is over everything');
  const floor = () => page.evaluate(() => window.__quest.physics.built.floor), was = await floor();
  console.log(await ask({ action: 'physics_try', value: 'floor down 100' })); assert(Math.abs(await floor() - was + 100) < .01);
  const clamp = await ask({ action: 'physics_try', value: 'clamp', part: 'cube' }); console.log(clamp); assert.match(clamp, /Cube.*amber/);
  await page.waitForTimeout(300); await page.screenshot({ path: `${SHOT}/clamped.png` });
  assert.match(await page.evaluate(() => window.__quest.focusText()), /Physics is on.*clamped: /);
  assert.match(await ask({ action: 'recenter' }), /back on it/);
  await press('Surfaces'); await page.waitForTimeout(150); await page.screenshot({ path: `${SHOT}/surfaces.png` }); await press('Back'); await page.waitForTimeout(80);
  await press('Stop'); await page.waitForTimeout(1500); assert.equal(await page.evaluate(() => !!window.__quest.physics), false, 'Stop is for good');
  console.log('PASS: what Omarchy is asked for');
  await page.close();
}

/** Which computer does the physics, and a page that is older than Forge. */
async function signs() {
  const { page } = await enter('toy'), where = await page.evaluate(() => ({ ...window.__quest.physics.where, said: window.__quest.focusText(), seen: window.__quest.signs.root.children.map((c) => c.visible) }));
  console.log('physics on', where.on, where.name || ''); assert.equal(where.on, process.env.COMPUTER ? 'pc' : 'headset'); assert.deepEqual(where.seen, [true, false]);
  assert.match(where.said, process.env.COMPUTER ? /calculated on the PC/ : /calculated on the headset/);
  await page.route(base + '/', async (r) => (r.request().resourceType() === 'fetch' ? r.fulfill({ contentType: 'text/html', body: '<script src="/assets/index-Newer_1.js"></script>' }) : r.continue()));
  await page.evaluate(() => { window.__quest.signs.asked = 0; });
  await page.waitForFunction(() => window.__quest.signs.root.children[1].visible); await page.waitForTimeout(200); await page.screenshot({ path: `${SHOT}/signs.png` });
  const tap = (x) => page.evaluate((x) => { const { signs } = window.__quest, p = signs.root.children[1], V = p.position.constructor, out = new V(0, 0, 1).applyQuaternion(p.quaternion);
    p.updateMatrix(); for (const h of [.03, .002]) signs.poke('right', new V(x, -.05, 0).applyMatrix4(p.matrix).addScaledVector(out, h)); }, x);
  await Promise.all([page.waitForEvent('load'), tap(-.06)]);
  console.log('PASS: signs for the computer and for a newer version');
  await page.close();
}
/** What went wrong for a user in a real session: enlarging, adding and lowering the ground while physics is on. */
/** What a session showed: small things filled the view, a gamepad fell to pieces in the hands, and three magnets instead of all. */
async function tidy() {
  const { page, press } = await enter('mount');
  const ask = (r) => page.evaluate(async (q) => { try { return (await window.__quest.command({ key: 'k', ...q })).said || ''; } catch (e) { return 'NO: ' + e.message; } }, r);
  const on = () => page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 });
  const view = () => page.evaluate(() => { const c = window.__quest.content; c.settle(); return c.view.scale.x; });
  // Magnets: some of the pockets, chosen by number, until all are asked for again.
  const magnets = () => page.evaluate(() => { const { built } = window.__quest.physics; return [built.magnets.length, built.pockets.base]; }), [all] = await magnets();
  const pull = async () => { await page.waitForTimeout(500); return page.evaluate(() => seen('base').magnetN); }, full = await pull();
  console.log(await ask({ action: 'physics_try', value: 'magnets 3', part: names.mount })); await on(); assert.deepEqual(await magnets(), [3, all]);
  const less = await pull(); console.log('pull', full.toFixed(0), 'N with', all, 'and', less.toFixed(0), 'N with 3'); assert(less > full * .3 && less < full * .95);
  console.log(await ask({ action: 'physics_try', value: '99 magnets' })); await on(); assert.deepEqual(await magnets(), [all, all]);
  await press('Surfaces'); await page.waitForTimeout(150); await press(`Magnets ${all}/${all}`); await on(); assert.deepEqual(await magnets(), [all - 1, all]);
  await page.waitForTimeout(200); await page.screenshot({ path: `${SHOT}/fewer-magnets.png` }); await press('Back'); await page.waitForTimeout(100);
  await press('Stop'); await page.waitForTimeout(100);
  // Parts pulled away go back, also when the model has been moved and turned since.
  const pads = () => page.evaluate(() => { const c = window.__quest.content, V = c.parts[0].position.constructor; c.settle(); const own = c.parts.filter((p) => p.owner === 'pad'), a = own[0]; a.updateMatrix(); const m = a.matrix.clone().invert();
    return own.map((p) => p.position.clone().applyMatrix4(m).add(new V()).toArray().map((v) => v * 1000)); });
  const whole = await pads(), far = (a, b) => Math.max(...a.map((p, i) => Math.hypot(...p.map((v, k) => v - b[i][k]))));
  await ask({ action: 'rotate', part: names.pad, rotation: [20, 0, 50] });
  await page.evaluate(() => { const c = window.__quest.content; c.settle(); for (const p of c.parts.filter((q) => q.owner === 'pad').slice(1)) { p.position.x += .08; p.rotateY(1); } });
  assert(far(whole, await pads()) > 40);
  const back = await ask({ action: 'assemble', part: names.pad }); console.log(back); assert.match(back, /part.* went back/); assert(far(whole, await pads()) < .01);
  assert.match(await ask({ action: 'assemble', part: names.pad }), /nothing had to move/);
  // Something small comes in life-size, also after a zoom on a bench that is empty now.
  await ask({ action: 'clear' }); await ask({ action: 'zoom', factor: 12 });
  await ask({ action: 'add', model_id: 'm_toy' }); assert(Math.abs(await view() - 1) < 1e-6, 'What is added comes in life-size');
  await ask({ action: 'reset' }); assert(Math.abs(await view() - 1) < 1e-6);
  await ask({ action: 'fit' }); const near = await view(); console.log('fit shows it at', near.toFixed(2)); assert(near > 1.2);
  // A hand takes the whole of it, unless single parts were asked for. While physics pauses for an edit too.
  const taken = () => page.evaluate(() => { const c = window.__quest.content; return c.grabSet(c.parts[0]).size; }), n = await page.evaluate(() => window.__quest.content.parts.length);
  assert.equal(await taken(), n); await ask({ action: 'grab', value: 'part' }); assert.equal(await taken(), 1);
  await ask({ action: 'physics_on' }); await on(); await ask({ action: 'rotate', rotation: [0, 0, 10] }); assert.equal(await taken(), n); await on(); await press('Stop'); assert.equal(await taken(), 1);
  console.log('PASS: life-size, together again, and some of the magnets');
  await page.close();
}

/** Two dense models are slow to measure for Omarchy. The next model must not wait for that, and hands work meanwhile. */
async function dense() {
  const { page } = await enter('fidget');
  const order = (r) => page.evaluate(async (q) => { const t = performance.now(); let said; try { said = await window.__quest.order(q); } catch (e) { said = 'NO: ' + e.message; } return { said, ms: performance.now() - t }; }, r);
  const first = await order({ action: 'add', model_id: 'm_slab' }); assert.match(first.said, /^Done/);
  const held = page.evaluate(() => new Promise((done) => { const q = window.__quest, t = performance.now(), go = () => q.busy ? done(q.loading) : performance.now() - t > 9000 ? done('never') : setTimeout(go, 1); go(); }));
  const next = await order({ action: 'add', model_id: 'm_mount' });
  console.log('dense model added in', first.ms.toFixed(0), 'ms, the next one in', next.ms.toFixed(0), 'ms; hands blocked while it loads:', await held);
  assert.match(next.said, /^Done/); assert(next.ms < 12000, 'The next model waited for a measurement'); assert.equal(await held, false);
  assert.equal(await page.evaluate(() => window.__quest.busy), false);
  console.log('PASS: dense models');
  await page.close();
}

async function session() {
  const { page, press } = await enter('toy');
  const ask = (r) => page.evaluate(async (q) => { try { return (await window.__quest.command({ key: 'k', ...q })).said || ''; } catch (e) { return 'NO: ' + e.message; } }, r);
  const on = () => page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 });
  const joints = () => page.evaluate(() => window.__quest.physics.built.links.find((l) => l.id === 'base')?.kinds.length);
  const at = () => page.evaluate(() => { const q = window.__quest; return Object.fromEntries(q.content.parts.map((p) => [p.key, [p.position.x, p.position.y, p.position.z].map((v) => v * 1000)])); });
  const apart = (a, b) => Math.max(...Object.keys(a).map((k) => Math.hypot(...a[k].map((v, i) => v - b[k][i]))));
  const laid = await at(), links = await joints(); assert(links > 0);
  // The ground follows even when it is asked for in the wrong place.
  const floor = () => page.evaluate(() => window.__quest.physics.built.floor), was = await floor();
  console.log(await ask({ action: 'physics_on', value: 'floor down 30 cm' })); assert(Math.abs(await floor() - was + 300) < .01);
  await page.waitForTimeout(2500);
  const lay = await at(); console.log('fell', apart(laid, lay).toFixed(0), 'mm'); assert(apart(laid, lay) > 200);
  // Another model comes in: what fell stays where it lies.
  const shown = page.evaluate(() => new Promise((done) => { let top = -1e9; const t = performance.now(), go = () => { const p = window.__quest.content.parts[0].position.y * 1000; if (window.__quest.physics?.ready || performance.now() - t < 300) top = Math.max(top, p); performance.now() - t < 2500 ? requestAnimationFrame(go) : done(top); }; go(); }));
  await ask({ action: 'add', model_id: 'm_mount' }); await on(); await page.waitForTimeout(900);
  const after = await at(); console.log('moved by adding a model', apart(lay, after).toFixed(1), 'mm; highest shown', (await shown).toFixed(0), 'laid at', Object.values(laid)[0][1].toFixed(0));
  assert(apart(lay, after) < 4, 'What lies there stays there'); assert(await shown < Object.values(laid)[0][1] - 150, 'It never jumps back in between');
  await page.screenshot({ path: `${SHOT}/added.png` });
  // Larger: every joint still works, and time runs as fast as before.
  for (const factor of [2, 2]) {
    const said = await ask({ action: 'scale', part: names.toy, factor }); assert(!/^NO/.test(said), said);
    await page.waitForTimeout(800); await on(); assert.equal(await joints(), links, 'Enlarging must keep the joints');
  }
  console.log('joints at 4 times the size', await joints());
  // Upright steel, solid enough to be seen.
  console.log(await ask({ action: 'physics_try', value: 'steel wall' })); await on();
  assert(await page.evaluate(() => { const { size } = window.__quest.physics.built.plate; return Math.min(size[0], size[1]) < 5 && size[2] >= 200; }));
  await page.waitForTimeout(500); await page.screenshot({ path: `${SHOT}/steel-wall.png` });
  const part = await ask({ action: 'discard', part: await page.evaluate(() => window.__quest.content.parts[0].key) }); console.log(part); assert.match(part, /only the part .* more/);
  await page.waitForTimeout(800); await on();
  console.log(await ask({ action: 'clear' })); assert.equal(await page.evaluate(() => window.__quest.content.parts.length), 0);
  await page.waitForTimeout(1200); assert.equal(await page.evaluate(() => !!window.__quest.physics), false);
  console.log('PASS: a real session');
  await page.close();
}

/** The work surface and the steel plate, by hand and by words. */
// The whole hand: a fist and a grasp from two sides pick up, an open hand pushes and carries, a fingertip presses.
async function grasp() {
  const { page, press, stop, shot } = await enter('mount');
  const ask = (r) => page.evaluate(async (q) => { try { return (await window.__quest.command({ key: 'k', ...q })).said || ''; } catch (e) { return 'NO: ' + e.message; } }, r);
  // Poses are given about a point of the bench, and played over some time.
  await page.evaluate(() => {
    window.pose = (o) => { const p = (o.pitch || 0) / 2, q = window.__quest, V = q.bench.position; (hands[o.left ? 'left' : 'right'] ||= { x: 0, y: 0, z: 0 }).turn = { x: Math.sin(p), y: 0, z: 0, w: Math.cos(p) }; hands[o.left ? 'left' : 'right'].joints = Object.fromEntries(Object.entries(handPose(o)).map(([n, p]) => [n, q.bench.localToWorld(V.clone().fromArray(p)).toArray()])); };
    window.play = (from, to, ms) => new Promise((done) => { const t0 = performance.now(), mix = (a, b, k) => Array.isArray(a) ? a.map((v, i) => mix(v, b[i], k)) : typeof a === 'number' ? a + (b - a) * k : a;
      window.each = () => { const k = Math.min(1, (performance.now() - t0) / ms); pose(Object.fromEntries(Object.keys(from).map((n) => [n, mix(from[n], to[n], k)]))); if (k === 1) { window.each = undefined; done(); } }; });
    window.where = (id) => { const b = window.__quest.content.parts.find((p) => p.owner === id).box(); return { min: b.min.toArray(), max: b.max.toArray(), mid: b.min.clone().add(b.max).multiplyScalar(.5).toArray() }; };
  });
  const play = (from, to, ms) => page.evaluate(([a, b, t]) => play(a, b, t), [from, to, ms]), where = (id) => page.evaluate((k) => where(k), id);
  const held = () => page.evaluate(() => !!window.__quest.physics.held('right')), wait = (ms) => page.waitForTimeout(ms);
  // A busy machine runs physics in slow motion: wait for the part to lie still, not for a time.
  const rest = async (what) => { let was = [0, 0, 0], still = 0; for (let i = 0; i < 80 && still < 4; i++) { await wait(100); const { mid } = await where('pad'); still = Math.hypot(...mid.map((v, k) => v - was[k])) < .0005 ? still + 1 : 0; was = mid; } assert(still >= 4, what + ' comes to rest'); };
  await wait(1500);
  const a = await where('pad'), over = [a.mid[0], a.max[1] + .03, a.mid[2]], up = [over[0], over[1] + .1, over[2]];
  await play({ at: up, curl: 0 }, { at: over, curl: 0 }, 400); await play({ at: over, curl: 0 }, { at: over, curl: 1 }, 350); await wait(80);
  assert(await held(), 'A closing hand takes the part'); await play({ at: over, curl: 1 }, { at: up, curl: 1 }, 500); await wait(150); await shot('grasp-fist');
  const b = await where('pad'); console.log('fist: lifted, mm', ((b.mid[1] - a.mid[1]) * 1000).toFixed(0)); assert(b.mid[1] - a.mid[1] > .06, 'It comes along');
  await play({ at: up, curl: 1 }, { at: up, curl: 0 }, 250); await wait(80); assert(!await held(), 'An open hand lets go');
  // It goes straight down; how it tumbles off what it lands on is its own affair.
  let c = await where('pad'); for (let i = 0; i < 60 && b.mid[1] - c.mid[1] < .04; i++) { await wait(30); c = await where('pad'); }
  console.log('let go, mm down and sideways', ((b.mid[1] - c.mid[1]) * 1000).toFixed(0), (Math.hypot(c.mid[0] - b.mid[0], c.mid[2] - b.mid[2]) * 1000).toFixed(0)); assert(b.mid[1] - c.mid[1] >= .04 && Math.hypot(c.mid[0] - b.mid[0], c.mid[2] - b.mid[2]) < .05, 'It is not tossed'); await rest('What was let go');
  await play({ at: up, curl: 0 }, { at: [up[0], up[1] + .15, up[2] + .15], curl: 0 }, 400); await wait(1500);
  c = await where('pad');
  // Pushed with the open hand.
  const y = (c.min[1] + c.max[1]) / 2, near = [c.max[0] + .07, y, c.mid[2] + .04], far = [near[0] - .09, y, near[2]];
  await play({ at: [near[0] + .1, near[1] + .1, near[2]], curl: 0 }, { at: near, curl: 0 }, 400); await wait(250); await play({ at: near, curl: 0 }, { at: far, curl: 0 }, 900); await wait(100); await shot('grasp-push');
  const d = await where('pad'), felt = await page.evaluate(() => window.__quest.physics.felt.right); console.log('pushed, mm', ((c.mid[0] - d.mid[0]) * 1000).toFixed(0), 'felt by', felt); assert(c.mid[0] - d.mid[0] > .015 && !await held(), 'An open hand pushes');
  await play({ at: far, curl: 0 }, { at: [far[0] + .2, far[1] + .3, far[2]], curl: 0 }, 400);
  // Dropped flat by one hand over the open palm of the other, which the menu would like to have: it is caught, and carried.
  {
    await page.evaluate(() => { hands.right.joints = null; window.__quest.physics.restart(); }); await wait(300); await rest('Back at the start, it');
    const e = await where('pad'), top = [e.mid[0], e.max[1] + .03, e.mid[2]], fist = { curl: 1, pitch: 0 }, high = { at: [-.1, .24, .16], curl: 1, pitch: Math.PI / 2 };
    await play({ at: [top[0], top[1] + .1, top[2]], curl: 0 }, { at: top, curl: 0 }, 300); await play({ at: top, curl: 0 }, { at: top, curl: 1 }, 350); await wait(80); assert(await held(), 'taken again');
    await play({ at: top, ...fist }, { at: [top[0], top[1] + .12, top[2]], ...fist }, 400); await play({ at: [top[0], top[1] + .12, top[2]], ...fist }, high, 700); await rest('What is held');
    const h = await where('pad'), low = [h.mid[0], h.min[1] - .1, h.mid[2]], tray = { at: low, up: true, left: true, curl: .1 };
    console.log('held over it, mm', h.max.map((v, k) => ((v - h.min[k]) * 1000).toFixed(0)).join(' x ')); assert(h.max[1] - h.min[1] < .055, 'It lies flat');
    await page.evaluate((o) => pose(o), tray); await wait(400);
    assert.equal(await page.evaluate(() => !!window.__quest.hands.palm), false, 'No menu on a palm that waits for something'); await shot('grasp-above');
    await play(high, { ...high, curl: 0 }, 200); await wait(300); await rest('What was caught'); await shot('grasp-caught');
    const f = await where('pad'); console.log('caught, mm above the palm', ((f.min[1] - low[1]) * 1000).toFixed(0), 'felt by', await page.evaluate(() => window.__quest.physics.felt.left)); assert(f.min[1] > low[1] - .01, 'The other hand catches it');
    assert.equal(await page.evaluate(() => !!window.__quest.hands.palm), false, 'nor while it lies there');
    await play(tray, { ...tray, at: [low[0] - .08, low[1] + .06, low[2]] }, 1800); await wait(300); await rest('What is carried'); const g = await where('pad'); console.log('carried, mm', ((g.mid[0] - f.mid[0]) * 1000).toFixed(0), ((g.mid[1] - f.mid[1]) * 1000).toFixed(0)); assert(g.mid[1] - f.mid[1] > .04 && f.mid[0] - g.mid[0] > .05, 'and carries it');
    await page.evaluate(() => { hands.left = null; }); await wait(600);
  }
  // A fingertip on the card of the work surface.
  await ask({ action: 'surface', value: 'adjust' });
  const button = await page.evaluate(() => { const q = window.__quest, d = q.desk, b = d.buttons.find((x) => /LOCK/i.test(x.label)); const m = d.card.plane, V = q.bench.position; m.updateMatrix(); d.root.updateMatrix();
    const at = (z) => V.clone().set(((b.x + b.w / 2) / d.card.canvas.width - .5) * m.geometry.parameters.width, (.5 - 290 / d.card.canvas.height) * m.geometry.parameters.height, z).applyMatrix4(m.matrix).applyMatrix4(d.root.matrix).toArray(); return [at(.08), at(-.006)]; });
  await page.evaluate(([from, to]) => new Promise((done) => { const q = window.__quest, base = handPose({ at: [0, 0, 0], curl: 0 }), tip = base['index-finger-tip'], t0 = performance.now();
    window.each = () => { const k = Math.min(1, (performance.now() - t0) / 500), p = from.map((v, i) => v + (to[i] - v) * k - tip[i]); pose({ at: p, curl: 0 }); if (k === 1) { window.each = undefined; done(); } }; }), button);
  await wait(150); assert(await page.evaluate(() => window.__quest.desk.locked), 'A fingertip presses LOCK');
  // Notes reach the server; the lab shows the hands.
  assert.match(await ask({ action: 'note', value: 'it got stuck' }), /written down/); assert.match(await ask({ action: 'note' }), /^NO/);
  await ask({ action: 'lab_on' }); await page.evaluate(() => pose({ at: [0, .1, .1], curl: .3 })); await wait(300); await shot('grasp-lab');
  assert(await page.evaluate(() => window.__quest.hands.pair.right.skin.root.visible), 'The hand is visible');
  await page.evaluate(() => { hands.right.joints = hands.right.turn = undefined; }); await stop();
  // While it is being prepared nobody is told that it is on, and it never takes for ever.
  assert.match(await ask({ action: 'physics_on' }), /NOT on yet/);
  const late = await page.evaluate(async () => { const q = window.__quest, was = q.physics; was.ready = false; const again = (await q.command({ key: 'k', action: 'physics_on' })).said; was.since -= 100000; await new Promise((d) => setTimeout(d, 300)); return { again, off: !q.physics, note: q.note }; });
  assert.match(late.again, /NOT on yet: it is still being prepared/); assert(late.off && /gave up/.test(late.note), JSON.stringify(late));
  await press('Physics'); await page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 }); await stop();
}

// From the bench to the printer: slice, look at the layers, and start only on two presses of the user's.
async function clips() {
  const { page, press, stop, say, shot } = await enter('case');
  const built = await page.evaluate(() => window.__quest.physics.built);
  assert.deepEqual([built.clips, built.joined], [['base'], [{ a: 'ring0', b: 'ring1', how: 'chain' }]]);
  await page.evaluate(() => { hands.left = { x: -.4, y: -.2, z: -.3, down: false }; });
  const wait = (ms) => page.waitForTimeout(ms), box = (i) => page.evaluate((k) => { const b = window.__quest.content.parts[k].box(); return { min: b.min.toArray(), max: b.max.toArray(), mid: b.min.clone().add(b.max).multiplyScalar(.5).toArray() }; }, i);
  const take = async (side, p, i) => { await page.evaluate(([s, q]) => reach(s, q, false), [side, p]); await wait(150); await page.evaluate(([s, q]) => reach(s, q, true), [side, p]); await wait(200); assert.equal(await page.evaluate((s) => window.__quest.content.parts.indexOf(window.__quest.physics.held(s)), side), i, `The ${side} hand takes part ${i}`); };
  const until = (n, what) => page.waitForFunction((k) => seen('base').clipped === k, n, { polling: 50, timeout: 8000 }).catch(() => assert.fail(what));
  await wait(600);
  assert.equal(await page.evaluate(() => seen('base').clipped), 1);
  const a = await box(0), b = await box(1), low = [a.min[0], a.mid[1], a.mid[2]], top = [b.max[0], b.mid[1] + .004, b.mid[2]];
  console.log('stands on the surface, mm off', ((a.min[1] + .177) * 1000).toFixed(1));
  await take('left', low, 0); await take('right', top, 1);
  const up = (d) => [top[0], top[1] + d, top[2]], move = (d, ms) => page.evaluate(([p, t]) => glide('right', p, t), [up(d), ms]);
  await move(.006, 300); await wait(300); assert.equal(await page.evaluate(() => seen('base').clipped), 1, 'A light pull does not open it');
  await move(.1, 900); await until(0, 'Two hands pull it apart'); await wait(400); await shot('clip-open');
  const open = (await box(1)).min[1] - (await box(0)).max[1]; console.log('pulled apart, mm between', (open * 1000).toFixed(0), '|', await say('base')); assert(open > .02); assert.match(await say('base'), /APART/);
  await move(-.012, 1200); await until(1, 'Pushed together it clicks'); await wait(300); await shot('clip-closed');
  const shut = (await box(1)).max[1] - (await box(0)).min[1]; console.log('closed again, mm high', (shut * 1000).toFixed(1)); assert(Math.abs(shut - .06) < .001);
  await page.evaluate(() => { hands.left.down = hands.right.down = false; }); await wait(300);
  // One ring lifts the other.
  const i = await page.evaluate(() => window.__quest.content.parts.findIndex((p) => p.owner === 'ring0')), r = await box(i), q = await box(i + 1), at = [r.min[0] + .004, r.mid[1], r.mid[2]];
  await take('right', at, i); await page.evaluate((p) => glide('right', p, 900), [at[0], at[1] + .12, at[2]]); await wait(500); await shot('clip-chain');
  const s = await box(i + 1); console.log('the other ring comes along, mm', ((s.mid[1] - q.mid[1]) * 1000).toFixed(0)); assert(s.mid[1] - q.mid[1] > .07);
  await page.evaluate(() => { hands.right.down = false; }); await wait(200);
  await press('Restart'); await until(1, 'Restart closes it');
  await stop();
  console.log('PASS: clips open and close in two hands, rings hang in each other');
  await page.close();
}

async function printing() {
  const { page, press, stop, shot } = await enter('mount'); await stop();
  const asked = [], jobs = [], job = await (await fetch(base + '/api/jobs/current')).json(), files = await (await fetch(base + '/api/gcode')).json(), g = files.find((x) => x.id === job?.gcode_id) || files[0]; console.log('mock prints', job?.gcode_id, job?.state, 'slice', g.id);
  await page.route('**/slice?wait=1', async (r) => { asked.push(r.request().postDataJSON().overrides); await new Promise((d) => setTimeout(d, 1500)); if (asked.length === 3) return r.fulfill({ status: 502, json: { detail: 'The model is empty' } }); await r.fulfill({ json: { ...g, model_id: new URL(r.request().url()).pathname.split('/')[3] } }); });
  await page.route('**/api/jobs', (r) => { if (r.request().method() !== 'POST') return r.continue(); jobs.push(r.request().postDataJSON()); return r.fulfill({ json: { id: 'j' } }); });
  const ask = (r) => page.evaluate(async (q) => { try { const a = await window.__quest.command({ key: 'k', ...q }); return a.said || a.stage; } catch (e) { return 'NO: ' + e.message; } }, r);
  const see = () => page.evaluate(() => { const q = window.__quest; return { stage: q.content.stage, note: q.note, items: q.dial.items.map((i) => i.label), layers: q.content.path?.meta.layer_count }; });
  assert.match(await ask({ action: 'print_menu' }), /^NO: Nothing sliced/);
  await page.evaluate(() => { const d = window.__quest.dial; d.rest.position.set(-.12, .12, .12); });
  await page.waitForTimeout(900); await shot('print-root'); await press('Print'); await page.waitForTimeout(300); await shot('print-menu');
  assert(!(await see()).items.includes('Start print'), 'nothing to print yet');
  const said = await ask({ action: 'slice', value: 'largest, no supports and no brim, infill 15' }); console.log(said); assert.match(said, /layers are in view/); assert.deepEqual(asked[0], { supports: false, brim: false, layer_height: .2, infill_percent: 15, scale: 'fit' });
  assert.equal((await see()).stage, 'Sliced'); assert((await see()).layers > 1);
  assert.match(await ask({ action: 'print_menu' }), /Nothing is printing yet/); await page.waitForTimeout(400); await shot('print-start');
  await press('Start print'); await page.waitForTimeout(200); await press('Sure? Print'); await page.waitForTimeout(200); assert.equal(jobs.length, 0, 'a double tap starts nothing');
  await page.waitForTimeout(700); await press('Sure? Print'); await page.waitForTimeout(300); assert.deepEqual(jobs, [{ gcode_id: g.id }]);
  // Other settings are another slice; a resized model is sliced as it is on the bench; a failure is told.
  if (job) await page.waitForFunction(() => window.__quest.content.stage === 'Live' && !window.__quest.busy, null, { polling: 50 }); else await page.waitForTimeout(5200);
  await ask({ action: 'sliced' }); assert.equal((await see()).stage, 'Sliced'); assert.equal(asked.length, 1, 'the slice is still there'); await ask({ action: 'print_menu' }); await page.waitForTimeout(100); await press('No brim'); await page.waitForTimeout(100); await press('Start print'); await page.waitForTimeout(100); assert.match((await see()).note, /Slice again/); assert.equal(jobs.length, 1);
  await ask({ action: 'playground' }); await ask({ action: 'scale', part: 'base', factor: 1.5 }); await page.waitForTimeout(900);
  console.log(await ask({ action: 'slice', part: 'base', value: 'as shown, supports, no brim, 0.12 mm' })); assert.deepEqual(asked[1], { supports: true, brim: false, layer_height: .12, infill_percent: 15, scale: 1.5 });
  assert.match(await ask({ action: 'slice' }), /^NO: The model is empty/); assert.match(await ask({ action: 'status' }), /./);
}

async function surface() {
  const { page, press, stop, shot } = await enter('mount');
  const ask = (r) => page.evaluate(async (q) => { try { return (await window.__quest.command({ key: 'k', ...q })).said || ''; } catch (e) { return 'NO: ' + e.message; } }, r);
  const near = (a, b, e, what) => assert(Math.abs(a - b) < e, `${what}: ${a} is not ${b}`);
  const desk = () => page.evaluate(() => { const q = window.__quest, d = q.desk; return { w: d.w, d: d.d, y: q.bench.position.y, turn: q.bench.rotation.y, locked: d.locked, at: d.at.toArray(), dial: q.dial.root.getWorldPosition(q.bench.position.clone()).toArray() }; });
  const mark = (g) => page.evaluate((k) => { const m = window.__quest.desk.marks.get(k), p = m.position.clone().add(window.__quest.desk.root.position); if (k === 'height') p.y += .13; return p.toArray(); }, g);
  const drag = async (from, by, ms = 300) => { await page.evaluate((p) => reach('right', p, false), from); await page.waitForTimeout(150); await page.evaluate((p) => reach('right', p, true), from); await page.waitForTimeout(100);
    const to = await page.evaluate(([p, d]) => { const w = window.__quest.bench.localToWorld(window.__quest.bench.position.clone().fromArray(p)); return [w.x + d[0], w.y + d[1], w.z + d[2]]; }, [from, by]);
    await page.evaluate(([t, n]) => new Promise((done) => { const h = hands.right, a = { ...h }, t0 = performance.now(); window.each = () => { const k = Math.min(1, (performance.now() - t0) / n); h.x = a.x + (t[0] - a.x) * k; h.y = a.y + (t[1] - a.y) * k; h.z = a.z + (t[2] - a.z) * k; if (k === 1) { window.each = undefined; done(); } }; }), [to, ms]);
    await page.waitForTimeout(150); };
  const open = async () => { await page.evaluate(() => { hands.right.down = false; }); await page.waitForTimeout(120); await page.evaluate(() => { hands.right.x += .5; hands.right.y += .4; }); await page.waitForTimeout(100); };
  const start = await desk(); console.log('surface', JSON.stringify(start)); assert(!start.locked); near(start.w, 1.2, .001, 'width'); near(start.d, .6, .001, 'depth');
  // A corner sizes it and the opposite corner stays. Its height and place go with the hand, the menu stays in the room.
  await drag(await mark('se'), [.2, 0, .1]); await open(); const wide = await desk(); near(wide.w, 1.4, .011, 'wider'); near(wide.d, .7, .011, 'deeper'); near(wide.at[0] - wide.w / 2, start.at[0] - start.w / 2, .001, 'the left edge');
  await drag(await mark('height'), [0, -.08, 0]); await open(); const low = await desk(); near(low.y, wide.y - .08, .012, 'lower'); near(low.dial[1], wide.dial[1], .002, 'the menu');
  await drag(await mark('turn'), [.12, 0, 0]); await open(); const round = await desk(); assert(round.turn < -.1, 'turned ' + round.turn); near(round.dial[0], low.dial[0], .003, 'the menu'); await page.waitForTimeout(300); near((await desk()).turn, round.turn, 1e-6, 'It stands still when let go');
  await shot('surface-open');
  // By words, in both units; locked, nothing moves it.
  console.log(await ask({ action: 'surface', value: '100 x 50 cm' })); near((await desk()).w, 1, .001, 'said'); await ask({ action: 'surface', value: '48 x 24 inches' }); near((await desk()).w, 1.2192, .001, 'said in inches');
  await ask({ action: 'surface', value: 'inches' }); await page.waitForTimeout(300); await shot('surface-inches');
  const locked = await ask({ action: 'surface', value: 'lock' }); console.log(locked); assert.match(locked, /48 × 24 in, locked/); const fixed = await desk();
  assert.match(await ask({ action: 'surface', value: 'up 5 cm' }), /^NO: .*locked/); await drag(await mark('se'), [.2, 0, .1]); await open(); await ask({ action: 'recenter' }); await page.waitForTimeout(400);
  const still = await desk(); near(still.w, fixed.w, 1e-9, 'locked'); near(still.y, fixed.y, 1e-9, 'locked'); near(still.turn, fixed.turn, 1e-9, 'locked'); await ask({ action: 'surface', value: 'cm' }); await shot('surface-locked');
  // The plate follows a hand and its wrist while the magnets hold on, and is there again after a restart.
  await page.waitForFunction(() => window.__quest.physics?.ready && seen('base').holding, null, { polling: 50 });
  const steel = () => page.evaluate(() => { const { mesh, half, at, q } = window.__quest.physics.steelPlate, g = mesh.userData.gem.position.clone().applyMatrix4(mesh.matrix); return { at: at.toArray(), q: q.toArray(), gem: g.toArray(), half: half.toArray(), said: window.__quest.steelText() }; });
  const was = await steel(), hung = await page.evaluate(() => window.__quest.content.parts[0].position.toArray());
  await page.evaluate(() => { hands.right.turn = undefined; }); await drag(was.gem, [0, .1, 0], 900);
  // A busy machine simulates slower than real time: wait until the plate has arrived.
  const there = () => page.waitForFunction(() => { const s = window.__quest.physics.steelPlate; return s.mesh.position.distanceTo(s.at) < .002 && s.mesh.quaternion.angleTo(s.q) < .01; }, null, { polling: 50, timeout: 15000 });
  await there(); await page.waitForTimeout(300);
  const up = await steel(), rose = await page.evaluate((h) => window.__quest.content.parts[0].position.y - h[1], hung); console.log('plate up', ((up.at[1] - was.at[1]) * 1000).toFixed(0), 'mm, the mount follows', (rose * 1000).toFixed(0), 'mm |', up.said);
  near(up.at[1], was.at[1] + .1, .01, 'the plate'); near(rose, .1, .012, 'the mount on it'); assert(await page.evaluate(() => seen('base').holding), 'It still holds on');
  await page.evaluate(() => new Promise((done) => { const t0 = performance.now(); window.each = () => { const a = Math.min(1, (performance.now() - t0) / 900) * .5; const o = window.__quest.bench.rotation.y; hands.right.turn = { x: Math.sin(a / 2) * Math.cos(o), y: 0, z: -Math.sin(a / 2) * Math.sin(o), w: Math.cos(a / 2) }; if (a === .5) { window.each = undefined; done(); } }; }));
  await there(); const leaning = await steel(); console.log('turned by the wrist:', leaning.said); assert.match(leaning.said, /leaning 30°/); await shot('steel-leaning'); await open();
  await page.evaluate(() => { hands.right.turn = undefined; });
  await page.waitForTimeout(600); await press('Restart'); await page.waitForTimeout(500); assert.deepEqual((await steel()).q.map((v) => +v.toFixed(4)), leaning.q.map((v) => +v.toFixed(4)), 'A restart leaves the plate there');
  for (const [say, is] of [['steel angle 60', /leaning 60°/], ['steel lean +30', /upright/], ['steel lean +30', /leaning 60°, turned 180°/], ['steel angle 0', /flat/], ['steel angle 45', /leaning 45°/], ['steel turn 45', /leaning 45°, turned 45° right/]]) { const said = await ask({ action: 'physics_try', value: say }); assert.match(said, is); await there(); await page.waitForTimeout(400); const on = await page.evaluate(() => seen('base').holding); console.log(say, '->', said, on ? '| holds' : '| FELL'); assert(on, 'The mount stays on: ' + say); }
  const before = await steel(); await ask({ action: 'physics_try', value: 'steel up 5 cm' }); near((await steel()).at[1], before.at[1] + .05, .001, 'said');
  const item = (l) => page.waitForFunction((x) => window.__quest.dial.items.some((i) => i.label === x), l, { polling: 50 }); await press('Surfaces'); await item('Steel angle'); await press('Steel angle'); await item('Up 1 cm'); await press('Up 1 cm'); near((await steel()).at[1], before.at[1] + .06, .001, 'the menu'); await shot('steel-menu');
  // Another run, and asked for before physics is on: the plate is where it was put, or comes first.
  await ask({ action: 'physics_try', value: 'magnets off' }); await page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 }); near((await steel()).at[1], before.at[1] + .06, .001, 'the next run');
  await ask({ action: 'physics_try', value: 'steel auto' }); await page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 }); near((await steel()).at[1], was.at[1], .001, 'auto again');
  await stop();
  await ask({ action: 'physics_try', value: 'no steel' }); await page.waitForFunction(() => window.__quest.physics?.ready, null, { polling: 50 });
  await ask({ action: 'physics_try', value: 'steel angle 30' }); await page.waitForFunction(() => window.__quest.physics?.steelPlate && /leaning 30/.test(window.__quest.steelText()), null, { polling: 50, timeout: 10000 });
  console.log('PASS: the work surface and the steel plate');
  await page.close();
}

try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  const results = [];
  for (const check of [magnets, spin, suite, voice, session, dense, tidy, surface, grasp, clips, printing, signs]) if (!process.env.ONLY || check.name === process.env.ONLY) results.push(...await Promise.allSettled([check()]));     // one headset at a time: each is timed
  for (const r of results) if (r.status === 'rejected') console.error(r.reason);
  assert(results.every((r) => r.status === 'fulfilled')); assert.deepEqual(errors, []);
} finally { await browser.close(); server.kill(); }
