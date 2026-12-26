import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const port = Number(process.env.VERIFY_PORT || 18544);
const base = `http://localhost:${port}`;
const mock = spawn(process.execPath, [fileURLToPath(new URL('../mock/server.mjs', import.meta.url)), '--static', '--port', String(port), '--scenario', 'printing'], { stdio: 'ignore' });
for (let i = 0; i < 50; i++) {
  if (mock.exitCode !== null) throw new Error('Mock server failed to start');
  try { if ((await fetch(base + '/api/health')).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}
const out = '/tmp/forge-playground-review';
fs.mkdirSync(out, { recursive: true });
// Use only the disposable mock server; this test replaces its scene.
await fetch(base + '/api/playground', { method: 'DELETE' });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-gpu', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  console.log('Opening playground');
  await page.goto(base + '/?playground=1');
  await page.waitForFunction(() => window.__forge?.viewer.model);
  await page.locator('.pg-card').first().waitFor();
  await page.waitForTimeout(1500);
  console.log('Loaded model; editing primary');
  await page.locator('.pg-adjust summary').click();
  const before = await page.evaluate(() => window.__forge.viewer.model.assembly.position.x);
  await page.getByRole('spinbutton', { name: 'position X', exact: true }).fill('35');
  await page.getByRole('spinbutton', { name: 'position X', exact: true }).press('Tab');
  await page.waitForFunction(() => window.__forge.store.playground.value?.model_transform?.position[0] === 35);
  assert.notEqual(before, 35);
  assert.equal(await page.evaluate(() => window.__forge.viewer.model.assembly.position.x), 35);
  await page.getByRole('spinbutton', { name: 'Scale percent', exact: true }).fill('125');
  await page.getByRole('spinbutton', { name: 'Scale percent', exact: true }).press('Tab');
  await page.waitForFunction(() => window.__forge.viewer.model.assembly.scale.x === 1.25);
  await page.getByRole('button', { name: '5', exact: true }).click();
  await page.getByRole('button', { name: 'Front −Y' }).click();
  await page.waitForFunction(() => window.__forge.store.playground.value?.model_transform?.position[1] === -5);
  await page.getByRole('button', { name: 'Back +Y' }).click();
  await page.waitForFunction(() => window.__forge.store.playground.value?.model_transform?.position[1] === 0);
  console.log('Adding reference');
  await page.locator('.pg-card').first().click();
  await page.waitForFunction(() => window.__forge.store.playground.value?.refs.length === 1);
  await page.waitForFunction(() => window.__forge.viewer.refs.root.children[0]?.children.length > 0);
  await page.getByRole('spinbutton', { name: 'rotation Z', exact: true }).fill('90');
  await page.getByRole('spinbutton', { name: 'rotation Z', exact: true }).press('Tab');
  await page.waitForFunction(() => window.__forge.store.playground.value?.refs[0]?.rotation[2] === 90);
  await page.getByRole('button', { name: 'DUPLICATE', exact: true }).click();
  await page.waitForFunction(() => window.__forge.store.playground.value?.refs.length === 2);
  await page.getByRole('button', { name: 'REMOVE', exact: true }).click();
  await page.waitForFunction(() => window.__forge.store.playground.value?.refs.length === 1);
  console.log('Transforms passed; checking layout');
  await page.getByRole('button', { name: 'FIT ALL', exact: true }).click();
  await page.waitForTimeout(1500);
  const bounds = await page.evaluate(() => {
    const f = window.__forge.viewer.freeRect;
    const side = document.querySelector('.pg-sidebar').getBoundingClientRect();
    const gallery = document.querySelector('.pg-gallery').getBoundingClientRect();
    return { free: f, side: side.right, gallery: gallery.top, rulers: (() => {
      const root = window.__forge.viewer.model.root;
      const lines = root.getObjectByName('assembly-rulers').children[0].geometry.attributes.position;
      const half = Math.abs(lines.getX(0));
      for (let i = 0; i < lines.count; i += 2) {
        const x = (lines.getX(i) + lines.getX(i + 1)) / 2;
        const y = (lines.getY(i) + lines.getY(i + 1)) / 2;
        if (Math.max(Math.abs(x), Math.abs(y)) < half - 0.001) return false;
      }
      return !root.getObjectByName('assembly-mm-grid');
    })() };
  });
  assert(bounds.free.x >= bounds.side);
  assert(bounds.free.y + bounds.free.h <= bounds.gallery);
  assert(bounds.rulers);
  await page.evaluate(() => {
    const rig = window.__forge.viewer.rig;
    rig.autoRotate = false;
    rig.idleSpeed = 0;
    rig.touch(true);
  });
  const camera = () => page.evaluate(() => window.__forge.viewer.camera.position.toArray());
  await page.getByRole('button', { name:'Pick surface A' }).click();
  const f = bounds.free;
  await page.mouse.click(f.x + f.w/2, f.y + f.h/2);
  await page.getByRole('button', { name:'Pick surface B' }).waitFor({timeout:4000});
  await page.getByRole('button', { name:'Pick surface B' }).click();
  await page.mouse.click(f.x + f.w/2 + 10, f.y + f.h/2);
  await page.getByRole('button', { name:'Pick again' }).waitFor({timeout:4000});
  await page.waitForFunction(() => {
    const r = window.__forge.viewer.rig;
    return Math.abs(r.dist-r.tDist)<0.002 && r.target.distanceTo(r.tTarget)<0.002 &&
      Math.abs(r.yaw-r.tYaw)<0.01 && Math.abs(r.pitch-r.tPitch)<0.01;
  }, null, {timeout:15000});
  const beforeCapture = await camera();
  const result = await fetch(base+'/api/playground/capture', {method:'POST',body:JSON.stringify({views:true}),headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(8000)});
  const shot = await result.json();
  assert.equal(shot.picks.length, 2);
  assert(shot.picks.every(p => Math.abs(Math.hypot(...p.normal)-1)<0.0001));
  assert(shot.jpeg.length > 5000);
  fs.writeFileSync(out+'/inspection.jpg',Buffer.from(shot.jpeg,'base64'));
  assert((await camera()).every((v,i) => Math.abs(v-beforeCapture[i]) < 0.02));
  await page.getByRole('button', { name:'Clear points' }).click();
  await page.screenshot({ path: out + '/desktop.png' });
  await page.reload();
  await page.waitForFunction(() => window.__forge?.viewer.model?.assembly.scale.x === 1.25);
  assert.equal(await page.locator('.pg-part').count(), 2);
  console.log('Checking drag, rotate, inline removal and undo');
  await page.evaluate(() => window.__forge.viewer.setAutoRotate(false));
  await page.getByRole('button', {name:'FRONT', exact:true}).click();
  await page.locator('.pg-shapes').selectOption('controller');
  await page.waitForFunction(() => window.__forge.viewer.refs.count === 2);
  await page.waitForTimeout(1800);
  const drag = async () => {
    const [x, y] = await page.evaluate(() => {
      const v = window.__forge.viewer;
      const p = v.refs.root.children[1].getWorldPosition(v.camera.position.clone()).project(v.camera);
      const c = v.canvasRect;
      return [c.x+(p.x+1)*c.w/2, c.y+(1-p.y)*c.h/2];
    });
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x-32,y-20,{steps:5});
    await page.mouse.up();
  };
  const startX = await page.evaluate(() => window.__forge.store.playground.value.refs[1].position[0]);
  await drag();
  await page.waitForFunction(x => window.__forge.store.playground.value.refs[1].position[0] < x, startX, {timeout:5000});
  await page.getByRole('button',{name:'Rotate',exact:true}).click();
  await drag();
  await page.waitForFunction(() => window.__forge.store.playground.value.refs[1].rotation[2] !== 0, null, {timeout:5000});
  await page.getByRole('button',{name:'Remove Controller proxy'}).click();
  await page.waitForFunction(() => window.__forge.viewer.refs.count === 1);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await page.waitForFunction(() => window.__forge.viewer.refs.count === 2);
  await page.locator('.pg-part').last().click();
  await page.keyboard.press('Delete');
  await page.waitForFunction(() => window.__forge.viewer.refs.count === 1);
  await page.setViewportSize({ width: 412, height: 915 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: out + '/phone.png' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  // A bad GLB must leave the other meshes available and the failed row removable.
  await page.route('**/api/models/*/glb*', route => route.abort());
  await page.locator('.pg-card').first().click();
  await page.getByText('LOAD FAILED', {exact:true}).waitFor({timeout:6000});
  assert(await page.evaluate(() => {
    const v = window.__forge.viewer;
    return v.model.root.visible && v.refs.root.children[0].children.length > 0;
  }));
  await page.unroute('**/api/models/*/glb*');
  await page.getByRole('button', {name:'Retry',exact:true}).click();
  await page.waitForFunction(() => window.__forge.viewer.refs.root.children[1]?.children.length > 0);
  await page.locator('.pg-entry').last().locator('button[aria-label]').click();
  await page.waitForFunction(() => window.__forge.viewer.refs.count === 1);
  // A large second model used to exceed the fixed far clipping plane.
  const scene = (await (await fetch(base+'/api/playground')).json()).scene;
  scene.refs[0].scale = 400;
  scene.refs[0].position = [12000,0,0];
  await fetch(base+'/api/playground', {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(scene)});
  await page.waitForFunction(() => window.__forge.viewer.refs.root.children[0].scale.x === 400);
  await page.waitForTimeout(1400);
  assert(await page.evaluate(() => {
    const v = window.__forge.viewer;
    return [v.model.assembly, v.refs.root.children[0]].every(g => {
      const p = g.getWorldPosition(v.camera.position.clone()).project(v.camera);
      return g.visible && g.children.length && Math.max(Math.abs(p.x),Math.abs(p.y),Math.abs(p.z)) < 1;
    });
  }));
  assert.deepEqual(errors, []);
  console.log('PASS: primary and reference transforms, add/duplicate/remove, reload, rulers, viewport bounds, phone layout; no page errors');
  console.log(out);
} finally { await browser.close(); mock.kill(); }
