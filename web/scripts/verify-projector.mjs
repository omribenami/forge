import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const port = 18547;
const base = 'http://localhost:' + port;
const server = spawn(process.execPath, [fileURLToPath(new URL('../mock/server.mjs', import.meta.url)), '--static', '--port', String(port)], {stdio:'ignore'});
const browser = await chromium.launch({args:['--use-gl=angle','--use-angle=gl-egl','--enable-gpu','--ignore-gpu-blocklist']});
try {
  for (let i=0;i<50;i++) {
    try { if ((await fetch(base+'/api/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r,100));
  }
  const models = await (await fetch(base+'/api/models')).json();
  const model = models[0].id;
  await fetch(base+'/api/playground',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    model_id:model,refs:[{id:'ctx',shape:'model',model_id:models[1].id,position:[75,0,0],rotation:[0,0,0],scale:1,visible:true}]
  })});
  const page = await browser.newPage({viewport:{width:960,height:540}});
  const errors=[];
  page.on('pageerror',e=>{ errors.push(e.message); console.log(e.message); });
  await page.addInitScript(()=>{ delete Element.prototype.replaceChildren; });
  page.on('response',r=>{if(r.url().includes('/api/models'))console.log(r.status(),r.url())});
  await page.goto(base+'/?display=projector&kiosk=1&review=playground&playground=1&model='+model);
  await page.waitForFunction(()=>window.__forge?.viewer.refs.root.children[0]?.children.length>0,null,{timeout:45000});
  await page.waitForFunction(() => {
    const rig = window.__forge.viewer.rig;
    return Math.abs(rig.dist-rig.fitDist)<0.01 && rig.target.distanceTo(rig.tTarget)<0.01;
  });
  await page.waitForTimeout(1200);
  const frame = await page.evaluate(() => {
    const v = window.__forge.viewer;
    const p = v.camera.position.clone();
    let x0=1, x1=-1, y0=1, y1=-1;
    for (const group of [v.model.assembly, v.refs.root]) group.traverseVisible(m => {
      if (!m.isMesh) return;
      const a = m.geometry.attributes.position;
      for (let i=0; i<a.count; i++) {
        p.fromBufferAttribute(a,i).applyMatrix4(m.matrixWorld).project(v.camera);
        x0=Math.min(x0,p.x); x1=Math.max(x1,p.x); y0=Math.min(y0,p.y); y1=Math.max(y1,p.y);
      }
    });
    return {width:(x1-x0)/2, height:(y1-y0)/2, edge:Math.max(-x0,x1,-y0,y1),
      font:parseFloat(getComputedStyle(document.querySelector('.pg-part')).fontSize)};
  });
  console.log(frame);
  await page.screenshot({path:'/tmp/forge-projector-large.png'});
  assert(Math.max(frame.width,frame.height)>=0.70 && frame.edge<1 && frame.font>=20);
  await page.getByRole('button',{name:'Tools',exact:true}).click();
  assert(await page.locator('.pg-gallery').isVisible());
  await page.screenshot({path:'/tmp/forge-projector-tools.png'});
  await page.getByRole('button',{name:'Close',exact:true}).click();
  assert(!await page.locator('.pg-gallery').isVisible());
  assert.deepEqual(errors,[]);
  const job = await (await fetch(base+'/api/jobs/current')).json();
  const gcode = await (await fetch(base+'/api/gcode/'+job.gcode_id)).json();
  for (const step of ['plate','sliced','live']) {
    const url = new URL(base+'/?display=projector&kiosk=1&boot=0&review='+step);
    url.searchParams.set('model',step==='plate' ? model : gcode.model_id);
    if (step!=='plate') url.searchParams.set('gcode',job.gcode_id);
    if (step==='live') {
      url.searchParams.set('job',job.id);
      url.searchParams.set('live','1');
    }
    await page.goto(url.href);
    await page.waitForFunction(mode => {
      const v=window.__forge?.viewer;
      return v && v.mode===mode && (mode==='hologram' ? v.model : v.toolpath) && v.stage.group.visible;
    }, step==='plate'?'hologram':step==='live'?'live':'toolpath',{timeout:45000});
    await page.waitForTimeout(2400);
    const pinned = await page.evaluate(async () => {
      const {viewer:v,commander:c}=window.__forge;
      const prev=v.mode;
      await c.apply({cmd:'live',args:{}},true);
      await c.apply({cmd:'load_model',args:{model_id:'m_other'}},true);
      return v.mode===prev && !v.refs.count && v.stage.base.visible;
    });
    assert(pinned);
    const plateEdges = await page.evaluate(() => {
      const v=window.__forge.viewer;
      const p=v.camera.position.clone();
      const a=v.stage.disc.geometry.attributes.position;
      let max=0;
      for(let i=0;i<a.count;i++){
        p.fromBufferAttribute(a,i).applyMatrix4(v.stage.disc.matrixWorld).project(v.camera);
        max=Math.max(max,Math.abs(p.x),Math.abs(p.y));
      }
      return max;
    });
    assert(plateEdges<1,'plate is cropped: '+plateEdges);
    await page.screenshot({path:'/tmp/forge-review-'+step+'.png'});
    console.log('Verified '+step);
  }
  assert.deepEqual(errors,[]);
} finally { await browser.close(); server.kill(); }
