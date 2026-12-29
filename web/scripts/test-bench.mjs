// Physics on Forge's computer: orders and news survive the way there and back. Needs a build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as T from 'three';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, logLevel: 'error', server: { middlewareMode: true, hmr: false } });
const { encode, decoder } = await server.ssrLoadModule('/src/physics/wire.ts');
await server.close();
const same = { run: 1, text: 'é×', a: new Float32Array([1.5, -2]), b: [{ c: new Uint32Array([7, 8, 9]), none: null }], d: new Uint16Array([3]) }, got = [];
const take = decoder((o) => got.push(o)), twice = Buffer.concat([encode(same), encode({ run: 2 })]);
for (let at = 0; at < twice.length; at += 7) take(twice.subarray(at, at + 7));
assert.deepEqual(got, [same, { run: 2 }]);

const bench = spawn(process.execPath, [fileURLToPath(new URL('../../src/forge/static/physics/bench-node.mjs', import.meta.url))], { env: {}, stdio: ['pipe', 'pipe', 'inherit'] });
const news = [], until = async (what, yes) => { for (let i = 0; i < 400; i++) { const n = news.find(yes); if (n) return n; await new Promise((d) => setTimeout(d, 10)); } throw new Error('No news: ' + what); };
createInterface({ input: bench.stdout }).on('line', (l) => news.push(JSON.parse(l)));
try {
  const geo = new T.BoxGeometry(20, 20, 20);
  await until('ready', (n) => n.ready);
  bench.stdin.write(encode({ run: 1, setup: { magnets: true, gravity: 1, moving: true, floor: -190, things: [{ id: 'box', position: [0, 0, 200], quaternion: [0, 0, 0, 1],
    physics: { material: 'pla', held: false, glued_to: null, flip: false }, solids: [{ vertices: geo.attributes.position.array, indices: new Uint32Array(geo.index.array) }] }] } }));
  const { built } = await until('built', (n) => n.built), t0 = performance.now(), floor = built.floor;
  await until('landed', (n) => n.state && n.state[0].position[2] < floor + 10.5);
  const ms = performance.now() - t0, fall = Math.sqrt(2 * (190 - floor) / 9810) * 1000;
  console.log(`falls ${190 - floor} mm in ${ms.toFixed(0)} ms (expected ${fall.toFixed(0)})`);
  assert(fall > 150 && Math.abs(ms - fall) < 60, 'It falls in real time');
  bench.stdin.write(encode({ run: 1, stop: true }));
} finally { bench.kill(); }
console.log('PASS: physics on another computer');
