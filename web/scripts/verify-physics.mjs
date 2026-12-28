// Drives the Playground's physics check in a browser against a disposable mock server.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const port = Number(process.env.VERIFY_PORT || 18546), base = `http://localhost:${port}`;
const mock = spawn(process.execPath, [fileURLToPath(new URL('../mock/server.mjs', import.meta.url)), '--static', '--port', String(port)], { stdio: 'ignore' });
for (let i = 0; i < 50; i++) {
  try { if ((await fetch(base + '/api/health')).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}
const out = '/tmp/forge-physics-review';
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-gpu', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(base + '/?playground=1');
  await page.waitForFunction(() => window.__forge?.viewer.model);
  const put = (body) => fetch(base + '/api/playground', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const model = await page.evaluate(() => ({ id: window.__forge.viewer.model.info.id, x: window.__forge.viewer.model.bounds.max.x, z: window.__forge.viewer.model.bounds.min.z }));
  const disc = (id, z) => ({ id, shape: 'cylinder', label: 'Magnet ' + id, visible: true, position: [model.x + 40, 0, z], rotation: [0, 0, 0], scale: 1, radius: 10, height: 5 });
  await put({ model_id: model.id, refs: [disc('low', model.z + 2.5), disc('up', model.z + 7.6)], physics: { low: { held: true } } });
  await page.waitForFunction(() => window.__forge.viewer.refs.count === 2);
  const saved = await page.evaluate(() => JSON.stringify(window.__forge.store.playground.value));
  const z = (id) => page.evaluate((n) => window.__forge.viewer.refs.root.getObjectByName('ref-' + n).position.z, id);
  const ready = () => page.waitForFunction(() => document.querySelector('.pg-physics-readings').textContent && !document.querySelector('.pg-physics-warning').textContent.includes('Preparing'), null, { timeout: 20000 });

  await page.locator('.pg-part', { hasText: 'Magnet up' }).click();
  await page.getByRole('button', { name: 'Physics', exact: true }).click();
  await ready();
  for (const c of ['.pg-adjust', '.pg-edit-tools', '.pg-points']) assert.equal(await page.locator(c).isVisible(), false, c);
  assert.equal(await page.getByRole('combobox', { name: 'Material' }).inputValue(), 'n42');
  await page.screenshot({ path: out + '/ready.png' });

  console.log('Pull test');
  await page.getByRole('button', { name: 'Pull test' }).click();
  await page.getByText(/^Let go at/).waitFor({ timeout: 40000 });
  const text = await page.locator('.pg-physics-readings').innerText();
  console.log(text.replace(/\n+/g, ' | '));
  const newtons = Number(text.match(/Let go at ([\d.]+) N/)[1]);
  assert(newtons > 50 && newtons < 75);
  await page.screenshot({ path: out + '/pulled.png' });

  console.log('Drop and speed');
  await page.locator('.pg-part').first().click();
  await page.getByRole('button', { name: 'Drop', exact: true }).click();
  await page.waitForTimeout(300);
  const speed = await page.evaluate(async () => {
    let frames = 0; const t = performance.now();
    await new Promise((done) => { const f = () => { frames++; performance.now() - t < 1500 ? requestAnimationFrame(f) : done(); }; f(); });
    return frames / 1.5;
  });
  console.log('frames per second while two magnets and a model fall:', speed.toFixed(0));
  await page.getByText(/^Hardest hit$/).waitFor({ timeout: 10000 });
  console.log((await page.locator('.pg-physics-readings').innerText()).replace(/\n+/g, ' | '));
  await page.screenshot({ path: out + '/dropped.png' });
  assert.equal(await page.evaluate(() => JSON.stringify(window.__forge.store.playground.value)), saved, 'simulation leaves the saved scene alone');

  console.log('Material, reset, drag');
  await page.getByRole('combobox', { name: 'Material' }).selectOption('tpu');
  await page.waitForFunction(() => window.__forge.store.playground.value.physics.base?.material === 'tpu');
  await ready();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  assert(Math.abs(await z('up') - (model.z + 7.6)) < 0.01);
  const at = await page.evaluate(() => {
    const v = window.__forge.viewer, p = v.refs.root.getObjectByName('ref-up').getWorldPosition(v.camera.position.clone()).project(v.camera), c = v.canvasRect;
    return [c.x + (p.x + 1) * c.w / 2, c.y + (1 - p.y) * c.h / 2];
  });
  await page.mouse.move(...at);
  await page.mouse.down();
  await page.mouse.move(at[0], at[1] - 200, { steps: 12 });
  await page.getByText('Your pull').waitFor({ timeout: 5000 });
  await page.waitForFunction((from) => window.__forge.viewer.refs.root.getObjectByName('ref-up').position.z > from + 10, model.z + 7.6, { timeout: 8000 });
  await page.mouse.up();

  console.log('Keep, undo, leave');
  await page.getByRole('button', { name: 'Keep this pose' }).click();
  await page.waitForFunction((from) => window.__forge.store.playground.value.refs[1].position[2] !== from, model.z + 7.6);
  await ready();
  await page.getByRole('button', { name: 'Physics', exact: true }).click();
  assert(await page.locator('.pg-adjust').isVisible());
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await page.waitForFunction((want) => Math.abs(window.__forge.viewer.refs.root.getObjectByName('ref-up').position.z - want) < 0.01, model.z + 7.6);

  await page.setViewportSize({ width: 412, height: 915 });
  await page.getByRole('button', { name: 'Physics', exact: true }).click();
  await ready();
  await page.waitForTimeout(800);
  await page.screenshot({ path: out + '/phone.png' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
  console.log('PASS: physics panel ·', out);
} finally { await browser.close(); mock.kill(); }
