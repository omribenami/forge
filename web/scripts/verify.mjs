#!/usr/bin/env node
// Headless verification of the built HUD against the mock backend:
//   - serves ../src/forge/static through mock/server.mjs --static (run `npm run build` first)
//   - loads PC 1920×1080, tablet 1280×800, phone 412×915 and projector 1280×720 (?display=projector&kiosk=1)
//   - fails on console errors / page errors / missing WebGL canvas
//   - drives viewer commands over the mock (explode, annotate, focus, live, say, attention) and screenshots each
// Screenshots go to $SHOTS (default /tmp/claude-1000/forge-hud-shots).
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.SHOTS || '/tmp/claude-1000/forge-hud-shots';
const PORT = Number(process.env.VERIFY_PORT || 8497);
const BASE = `http://127.0.0.1:${PORT}`;
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failed = false;
const check = (name, ok, detail = '') => {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed = true;
};

async function post(p, body = {}) {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}

const mock = spawn(process.execPath, [path.join(here, '../mock/server.mjs'), '--static', '--port', String(PORT), '--scenario', 'printing'], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
mock.stderr.on('data', (d) => process.stderr.write(`[mock] ${d}`));
for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* not yet */ }
  await sleep(100);
}

const browser = await chromium.launch({
  args: [...(process.env.VERIFY_GL === 'swiftshader'
    ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist']
    : ['--use-gl=angle', '--use-angle=gl-egl', '--enable-gpu', '--ignore-gpu-blocklist']),
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  ignoreDefaultArgs: ['--mute-audio'],
});

async function open(name, viewport, query, opts = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: opts.dpr || 1, hasTouch: !!opts.touch, isMobile: !!opts.mobile });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}/${query}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__forge && window.__forge.ready && window.__forge.viewer.model, null, { timeout: 45000 });
  await sleep(opts.settle ?? 3200);
  const info = await page.evaluate(() => {
    const c = document.querySelector('canvas.gl');
    const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
    const f = window.__forge;
    return {
      canvas: !!c, webgl: !!gl, w: c?.width, h: c?.height, layout: [...document.getElementById('app').classList].find((x) => x.startsWith('layout-')),
      parts: f.viewer.model?.parts.length, quality: f.viewer.quality.level.name, link: f.store.link.value,
    };
  });
  check(`${name}: WebGL canvas`, info.canvas && info.webgl, `${info.w}×${info.h} ${info.layout} q=${info.quality} parts=${info.parts} link=${info.link}`);
  return { ctx, page, errors };
}

async function shot(page, file) {
  const p = path.join(OUT, file);
  await page.screenshot({ path: p });
  return fs.readFileSync(p);
}

function done(name, errors) {
  check(`${name}: no console errors`, errors.length === 0, errors.slice(0, 5).join(' | '));
}

const want = (k) => !ONLY || ONLY.includes(k);

if (want('dismiss')) {
  await post('/mock/attention', { kind: 'done', title: 'Completed print' });
  await post('/mock/attention', { kind: 'print_failure', title: 'Failed print' });
  const ctx = await browser.newContext({ viewport: { width: 480, height: 360 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/?boot=0&quality=low', { waitUntil: 'domcontentloaded' });
  const tab = await ctx.newPage();
  await tab.goto(page.url(), { waitUntil: 'domcontentloaded' });
  const title = '.attention-layer.show .att-title';
  await tab.locator(title, { hasText: 'Failed print' }).waitFor();
  await page.getByText('DISMISS HERE').click();
  await tab.locator(title, { hasText: 'Completed print' }).waitFor();
  check('dismiss: existing tab advances to next alert', true);
  await tab.close();
  await page.reload();
  await page.locator(title).waitFor();
  check('dismiss: reload skips dismissed failure', await page.locator(title).textContent() === 'Completed print');
  await page.getByText('DISMISS HERE').click();
  const fresh = await ctx.newPage();
  await fresh.goto(page.url(), { waitUntil: 'domcontentloaded' });
  await fresh.waitForFunction(() => window.__forge?.store.attention.value.length >= 2);
  check('dismiss: new tab hides both open alerts', await fresh.locator(title).count() === 0);
  await post('/mock/attention', { kind: 'done', title: 'New completion' });
  await fresh.locator(title, { hasText: 'New completion' }).waitFor();
  check('dismiss: new completion still appears', true);
  await ctx.close();
  for (const a of await (await fetch(BASE + '/api/attention')).json()) {
    if (a.status === 'open') await post('/api/attention/' + a.id + '/answer', { action: 'ignore' });
  }
}

// A model link must not be hidden behind historical completion notifications.
if (want('projector')) {
  await post('/mock/attention', { kind: 'done', title: 'Old completed print' });
  await post('/mock/attention', { kind: 'print_failure', title: 'Old failure' });
  const { ctx, page, errors } = await open('projector presentation', { width: 1280, height: 720 },
    '?display=projector&kiosk=1&boot=0&model=m_gearbx01');
  check('projector: explicit model hides old completion locally',
    await page.locator('.attention-layer.show').count() === 0);
  const notices = await (await fetch(BASE + '/api/attention')).json();
  check('projector: old completion remains open on server',
    notices.some((a) => a.title === 'Old completed print' && a.status === 'open'));
  await post('/mock/attention', { kind: 'print_failure', title: 'New failure' });
  await page.waitForSelector('.attention-layer.show');
  check('projector: new failures still interrupt presentation', true);
  await shot(page, 'projector-new-failure.png');
  done('projector presentation', errors);
  await ctx.close();
  for (const a of await (await fetch(BASE + '/api/attention')).json()) {
    if (a.status === 'open') await post('/api/attention/' + a.id + '/answer', { action: 'ignore' });
  }
}

// ---------------------------------------------------------------- PC
if (want('pc')) {
  const { ctx, page, errors } = await open('pc', { width: 1920, height: 1080 }, '?display=pc&quality=high&boot=0');
  const before = await shot(page, 'pc-1-hologram.png');
  await post('/api/viewer/command', { cmd: 'explode', args: { amount: 1 }, target: 'all' });
  await sleep(2600);
  const after = await shot(page, 'pc-2-explode.png');
  const ex = await page.evaluate(() => {
    const v = window.__forge.viewer;
    const moved = v.model.parts.filter((p) => p.object.position.distanceTo(p.basePos) > 1).length;
    return { explode: v.explode, moved, total: v.model.parts.length };
  });
  check('pc: explode over the mock WS changes the view', ex.explode === 1 && ex.moved >= ex.total - 1 && !before.equals(after),
    `explode=${ex.explode} parts moved=${ex.moved}/${ex.total} screenshot changed=${!before.equals(after)}`);
  await post('/api/viewer/command', { cmd: 'annotate', args: { on: true } });
  await post('/api/viewer/command', { cmd: 'set_view', args: { preset: 'iso' } });
  await sleep(2200);
  await shot(page, 'pc-3-annotate.png');
  await post('/api/viewer/command', { cmd: 'annotate', args: { on: false } });
  await post('/api/viewer/command', { cmd: 'focus_part', args: { part_id: 'p6' } });
  await post('/mock/say', { text: 'This is the planet carrier. It collects the orbit of the three planets and turns four times slower than the sun gear.' });
  await sleep(3000);
  const foc = await page.evaluate(() => window.__forge.viewer.focusId);
  check('pc: focus_part + say', foc === 'p6', `focus=${foc}`);
  await shot(page, 'pc-4-focus-say.png');
  await post('/api/viewer/command', { cmd: 'show_all' });
  await post('/api/viewer/command', { cmd: 'mode', args: { mode: 'xray' } });
  await post('/api/viewer/command', { cmd: 'explode', args: { amount: 0.45 } });
  await sleep(2200);
  await shot(page, 'pc-5-xray.png');
  await post('/api/viewer/command', { cmd: 'mode', args: { mode: 'solid' } });
  await post('/api/viewer/command', { cmd: 'explode', args: { amount: 0 } });
  await sleep(2400);
  await shot(page, 'pc-6-solid.png');
  await post('/api/viewer/command', { cmd: 'mode', args: { mode: 'wireframe' } });
  await sleep(1500);
  await shot(page, 'pc-7-wireframe.png');
  await post('/api/viewer/command', { cmd: 'live' });
  await sleep(4000);
  const live = await page.evaluate(() => ({ mode: window.__forge.viewer.mode, tp: !!window.__forge.viewer.toolpath, nozzle: window.__forge.viewer.toolpath?.nozzle.visible }));
  check('pc: live mode loads the job toolpath', live.mode === 'live' && live.tp && live.nozzle, JSON.stringify(live));
  await shot(page, 'pc-8-live.png');
  await post('/api/viewer/command', { cmd: 'layer', args: { index: 20 } });
  await sleep(1500);
  await shot(page, 'pc-9-toolpath-layer.png');
  await post('/mock/attention', {});
  await sleep(1500);
  const att = await page.evaluate(() => document.querySelector('.attention-layer')?.classList.contains('show'));
  check('pc: attention.new shows the alert overlay', !!att);
  await shot(page, 'pc-10-attention.png');
  // answer it through the overlay button (resume)
  await page.click('.att-opts .btn.primary');
  await sleep(1200);
  const attGone = await page.evaluate(() => !document.querySelector('.attention-layer')?.classList.contains('show'));
  check('pc: answering the alert closes it', attGone);
  await post('/api/viewer/command', { cmd: 'load_model', args: { model_id: 'm_gearbx01' } });
  await sleep(2600);
  await page.click('.col-tabs .tab.lib');
  await page.fill('.search-row .search', 'gear');
  await page.press('.search-row .search', 'Enter');
  await sleep(1800);
  await shot(page, 'pc-11-library.png');
  await page.keyboard.press('Escape');
  await sleep(300);
  // keyboard: E explodes, 1 = front view
  await page.mouse.click(960, 500);
  await page.keyboard.press('e');
  await page.keyboard.press('1');
  await sleep(1800);
  const kb = await page.evaluate(() => ({ ex: window.__forge.viewer.explode, yaw: Math.round(window.__forge.viewer.rig.tYaw % 360) }));
  check('pc: keyboard E + 1', kb.ex === 1 && Math.abs(kb.yaw) % 360 === 0, JSON.stringify(kb));
  await page.click('.col-tabs [data-tab="model"]');
  await sleep(800);
  await shot(page, 'pc-12-model-panel.png');
  done('pc', errors);
  await ctx.close();
}

// ---------------------------------------------------------------- tablet
if (want('tablet')) {
  const { ctx, page, errors } = await open('tablet', { width: 1280, height: 800 }, '?display=tablet&quality=high&boot=0', { touch: true });
  await shot(page, 'tablet-1.png');
  await post('/api/viewer/command', { cmd: 'explode', args: { amount: 0.7 } });
  await sleep(2400);
  await shot(page, 'tablet-2-explode.png');
  await page.click('.left-handle');
  await sleep(900);
  await shot(page, 'tablet-3-parts.png');
  await post('/api/viewer/command', { cmd: 'explode', args: { amount: 0 } });
  // every remaining contract command, checked against viewer state
  const st = () => page.evaluate(() => {
    const v = window.__forge.viewer;
    return {
      yaw: v.rig.tYaw, dist: v.rig.tDist, auto: v.rig.autoRotate, focus: v.focusId, iso: v.isolated, explode: v.explode,
      visible: v.model.parts.filter((p) => p.visT > 0.5).length, hi: v.model.parts.filter((p) => p.hiT > 0.9).map((p) => p.id),
      mode: v.mode, layer: v.toolpath?.layerIndex ?? null, scanning: !!v.scanState, annotate: v.annotate, gcode: v.toolpath?.meta.id ?? null,
    };
  });
  const cmd = async (c, args = {}) => { await post('/api/viewer/command', { cmd: c, args }); await sleep(450); return st(); };
  await cmd('auto_rotate', { on: false });
  const s0 = await st();
  const r1 = await cmd('rotate', { yaw: 90, pitch: 10 });
  check('cmd rotate', Math.abs(r1.yaw - s0.yaw - 90) < 0.01, `Δyaw=${(r1.yaw - s0.yaw).toFixed(1)}`);
  const z1 = await cmd('zoom', { factor: 2 });
  check('cmd zoom', z1.dist < s0.dist * 0.6, `dist ${s0.dist.toFixed(2)}→${z1.dist.toFixed(2)}`);
  const i1 = await cmd('isolate_part', { part_id: 'p1' });
  check('cmd isolate_part', i1.focus === 'p1' && i1.iso && i1.visible === 1, `visible=${i1.visible}`);
  await shot(page, 'tablet-4-isolate.png');
  const sa = await cmd('show_all');
  check('cmd show_all', sa.focus === null && sa.visible === 10);
  const h1 = await cmd('highlight_part', { part_id: 'p3' });
  check('cmd highlight_part', h1.hi.includes('p3'), `hi=${h1.hi}`);
  const a1 = await cmd('auto_rotate', { on: true, speed: 20 });
  check('cmd auto_rotate', a1.auto === true);
  const sc = await cmd('scan');
  check('cmd scan', sc.scanning === true);
  const an = await cmd('annotate', { on: true });
  check('cmd annotate', an.annotate === true);
  await cmd('annotate', { on: false });
  await cmd('explode', { amount: 0.6 });
  const rs = await cmd('reset');
  check('cmd reset', rs.explode === 0 && rs.focus === null);
  await post('/api/viewer/command', { cmd: 'load_gcode', args: { gcode_id: 'g_gearbox01' } });
  await sleep(2500);
  const lg = await st();
  check('cmd load_gcode', lg.mode === 'toolpath' && lg.gcode === 'g_gearbox01', `mode=${lg.mode} gcode=${lg.gcode}`);
  const ly = await cmd('layer', { fraction: 0.5 });
  check('cmd layer (fraction)', ly.layer === 30, `layer=${ly.layer}`);
  await shot(page, 'tablet-5-toolpath.png');
  const md = await cmd('mode', { mode: 'hologram' });
  check('cmd mode', md.mode === 'hologram');
  await post('/api/viewer/command', { cmd: 'load_model', args: { model_id: 'm_bitbox02' } });
  await sleep(2500);
  const lm = await page.evaluate(() => window.__forge.viewer.model.info.id);
  check('cmd load_model', lm === 'm_bitbox02', lm);
  await shot(page, 'tablet-6-bitholder.png');
  done('tablet', errors);
  await ctx.close();
}

// ---------------------------------------------------------------- phone
if (want('phone')) {
  const { ctx, page, errors } = await open('phone', { width: 412, height: 915 }, '?display=phone&quality=high&boot=0', { touch: true, mobile: true, dpr: 2 });
  await shot(page, 'phone-1.png');
  await page.click('.sheet-tabs [data-tab="print"]');
  await sleep(800);
  await shot(page, 'phone-2-print.png');
  await page.click('.sheet-tabs [data-tab="camera"]');
  await sleep(1500);
  await shot(page, 'phone-3-camera.png');
  done('phone', errors);
  await ctx.close();
}

// ---------------------------------------------------------------- projector (HY300-class, low preset)
if (want('phone-kiosk')) {
  const { ctx, page, errors } = await open('phone-kiosk', { width: 412, height: 650 }, '?display=phone&kiosk=1&model=m_bitbox02&boot=0', { touch: true, mobile: true, dpr: 2 });
  const state = await page.evaluate(() => {
    const v = window.__forge.viewer;
    return { model: v.model?.info.id, stageHeight: v.container.getBoundingClientRect().height, height: innerHeight };
  });
  check('phone kiosk fills its viewport', Math.abs(state.stageHeight - state.height) < 2, JSON.stringify(state));
  check('phone kiosk loads the requested model', state.model === 'm_bitbox02', state.model);
  await shot(page, 'phone-kiosk.png');
  done('phone-kiosk', errors);
  await ctx.close();
}

if (want('projector')) {
  const { ctx, page, errors } = await open('projector', { width: 1280, height: 720 }, '?display=projector&kiosk=1&boot=0');
  const q = await page.evaluate(() => {
    const v = window.__forge.viewer;
    return { level: v.quality.level.name, pr: v.renderer.getPixelRatio(), bloom: !!v.bloom, adaptive: v.quality.adaptive, bg: getComputedStyle(document.body).backgroundColor };
  });
  check('projector: LOW preset (pr 1, no bloom, fixed)', q.level === 'low' && q.pr === 1 && !q.bloom && !q.adaptive, JSON.stringify(q));
  await shot(page, 'projector-1.png');
  await post('/mock/say', { text: 'Print is at layer twenty-three of sixty. Everything looks nominal.' });
  await post('/api/viewer/command', { cmd: 'explode', args: { amount: 1 } });
  await sleep(3200);
  await shot(page, 'projector-2-explode-say.png');
  await post('/api/viewer/command', { cmd: 'explode', args: { amount: 0 } });
  done('projector', errors);
  await ctx.close();
}

// ---------------------------------------------------------------- tablet kiosk
if (want('kiosk')) {
  const { ctx, page, errors } = await open('kiosk', { width: 1280, height: 800 }, '?display=tablet&kiosk=1&quality=high&boot=0', { touch: true });
  await shot(page, 'kiosk-tablet.png');
  done('kiosk', errors);
  await ctx.close();
}

// ---------------------------------------------------------------- hand gestures (fake camera: loads wasm + model, no hands)
if (want('gestures')) {
  const { ctx, page, errors } = await open('gestures', { width: 1920, height: 1080 }, '?display=pc&quality=high&boot=0');
  await ctx.grantPermissions(['camera']);
  await page.click('.tog.hands');
  let state = null;
  for (let i = 0; i < 90 && !state; i++) {   // headless MediaPipe init can take 10s+ under load
    await sleep(500);
    state = await page.evaluate(() => {
      const b = document.querySelector('.hand-pip .hand-lbl b');
      return b && b.textContent !== 'SEARCHING' ? b.textContent : null;
    });
  }
  check('gestures: MediaPipe loads from the bundle and tracks', !!state, `state=${state}`);
  await shot(page, 'gestures.png');
  await page.click('.tog.hands');
  done('gestures', errors);
  await ctx.close();
}

// ---------------------------------------------------------------- boot sequence (first frame)
if (want('boot')) {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/?display=pc&quality=high`, { waitUntil: 'load' });
  await sleep(1300);
  await shot(page, 'boot.png');
  await ctx.close();
}

await browser.close();
mock.kill();
console.log(results.join('\n'));
console.log(`\nscreenshots: ${OUT}`);
process.exit(failed ? 1 : 0);
