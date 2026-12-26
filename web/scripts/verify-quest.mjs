// Drive the production bundle with a synthetic viewer, hand joints and voice peer.
// Only the disposable mock is used. No microphone, remote AI, or printer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
const port = 18557;
const base = 'http://127.0.0.1:' + port;
const server = spawn(process.execPath, [fileURLToPath(new URL('../mock/server.mjs', import.meta.url)),
  '--static', '--port', String(port), '--scenario', 'printing'], { stdio: 'ignore' });
const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-gl=angle','--use-angle=gl-egl','--enable-gpu','--ignore-gpu-blocklist'] });
try {
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) throw Error('Mock failed');
    try { if ((await fetch(base + '/api/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  await fetch(base+'/api/playground', { method:'PUT', headers:{'content-type':'application/json'},
    body: JSON.stringify({ model_id:'m_gearbx01', refs: [
      {id:'block', shape:'box', position:[120,0,0], rotation:[0,0,0], scale:1, visible:true},
      {id:'knob', shape:'model', model_id:'m_knob0003', position:[0,120,0], rotation:[0,0,0], scale:1, visible:true},
    ] }) });
  const page = await browser.newPage({ viewport:{width:1280,height:960} });
  const errors = [];
  page.on('pageerror', e => { console.error(e); errors.push(e.message); });
  page.on('console', m => { if (m.type() === 'error') { console.error(m.text()); errors.push(m.text()); } });
  await page.route('**/api/quest/voice', route => route.fulfill({json:{ enabled:true, paired:true }}));
  await page.addInitScript(() => {
    const identity = {x:0,y:0,z:0,w:1};
    window.XRWebGLBinding = undefined;
    WebGL2RenderingContext.prototype.makeXRCompatible = async () => {};
    window.XRWebGLLayer = class {
      framebufferWidth = 1280; framebufferHeight = 960; framebuffer = null;
      getViewport() { return {x:0,y:0,width:1280,height:960}; }
    };
    const hand = { handedness:'right', hand:{get:name=>name}, targetRaySpace:{} };
    const session = new EventTarget();
    const angle = -.45, cos = Math.cos(angle), sin = Math.sin(angle);
    const transform = {position:{x:0,y:0,z:0}, orientation:identity,
      matrix:[1,0,0,0,0,cos,sin,0,0,-sin,cos,0,0,0,0,1]};
    window.aim = {x:0,y:0,z:0};
    window.point = {x:.4,y:-.2,z:-.3};
    const frame = {
      session,
      getViewerPose:()=>({transform, views:[{transform, projectionMatrix:[1,0,0,0,0,1.333,0,0,0,0,-1,-1,0,0,-.028,0]}]}),
      getJointPose: name => window.lost ? null : ({transform:{position:{...point,x:point.x+(name==='thumb-tip' && !window.down ? .05 : 0)},orientation:identity}}),
      getPose: () => ({transform:{position:aim,orientation:identity}}),
    };
    Object.assign(session, { inputSources:[hand], visibilityState:'visible', environmentBlendMode:'alpha-blend',
      requestReferenceSpace: async () => ({}), updateRenderState() {},
      requestAnimationFrame: cb => requestAnimationFrame(t => { window.framesXR = (window.framesXR||0)+1; cb(t,frame); }),
      cancelAnimationFrame: id => cancelAnimationFrame(id),
      end: async () => session.dispatchEvent(new Event('end')) });
    Object.defineProperty(navigator,'xr',{value:{isSessionSupported:async()=>true,
      requestSession:async(mode,opts)=>{ window.options = {mode,opts}; return session; }}});
    const Native = WebSocket;
    window.WebSocket = class extends EventTarget {
      constructor(url) {
        super();
        if (!url.includes('/api/quest/call')) return new Native(url);
        window.socket = this;
        this.readyState = 1;
        setTimeout(()=>this.onopen(),1);
      }
      async send(text) {
        if (!text.startsWith('v=0')) { window.reply = JSON.parse(text); return; }
        // A second browser peer takes the place of Omarchy's Gemini bridge.
        const remote = this.remote = new RTCPeerConnection({iceServers:[]});
        remote.ondatachannel = ({channel}) => {
          channel.onmessage = e => { window.context = JSON.parse(e.data); };
        };
        remote.ontrack = e => { window.incoming = e.track.kind; };
        await remote.setRemoteDescription({type:'offer',sdp:text});
        await remote.setLocalDescription(await remote.createAnswer());
        if (remote.iceGatheringState !== 'complete') await new Promise(resolve => {
          remote.onicegatheringstatechange = () => {
            if (remote.iceGatheringState === 'complete') resolve();
          };
        });
        this.onmessage({data:JSON.stringify({sdp:remote.localDescription.sdp})});
      }
      close() { this.remote?.close(); this.readyState = 3; }
      static OPEN = 1;
    };
    const mic = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      const stream = await mic(constraints);
      window.micTrack = stream.getAudioTracks()[0];
      return stream;
    };
  });
  await page.goto(base+'/?quest=1&boot=0&quality=low');
  page.setDefaultTimeout(60000); console.log('Opened');
  await page.waitForFunction(()=>window.__forge?.viewer.model && window.__forge.store.playground.value?.refs.length);
  await page.screenshot({path:'/tmp/forge-quest-setup.png'});
  await page.getByText('Enter workshop').click();
  await page.waitForFunction(()=>window.framesXR>6);
  assert.deepEqual(await page.evaluate(()=>options),{mode:'immersive-ar',opts:{requiredFeatures:['hand-tracking']}});
  const tick = async change => {
    const i = await page.evaluate(values => { Object.assign(window,values); return framesXR; }, change);
    await page.waitForFunction(n => framesXR > n+1,i);
  };
  // Aim at a labelled sector of the dial and pinch.
  const press = async label => {
    const aim = await page.evaluate(l => {
      const q = window.__quest, p = q.dial.spot(l);
      return p && q.bench.localToWorld(p).setZ(0).toArray();
    }, label);
    assert(aim, 'No dial item ' + label);
    await tick({aim:{x:aim[0],y:aim[1],z:0},down:false}); await tick({down:true}); await tick({down:false,aim:{x:1.5,y:1.5,z:0}});
  };
  const calm = () => page.waitForTimeout(700);   // let a glide finish
  const scene = async () => (await (await fetch(base+'/api/playground')).json()).scene;
  await page.waitForFunction(()=>window.__quest.content.parts.length > 4);
  await press('Scenes'); await press('Omarchy'); await press('Back');
  await page.waitForFunction(()=>window.context);
  assert.equal(await page.evaluate(()=>incoming),'audio');
  assert.equal(await page.evaluate(()=>context.type),'omarchy.context');
  const cmd = async (action,extra={}) => page.evaluate(async r => {
    window.reply = undefined;
    await window.socket.onmessage({data:JSON.stringify(r)});
    return window.reply;
  },{key:'test',action,...extra});
  let start = await cmd('status');
  for(let i=0; i<50 && !start.count;i++){ await page.waitForTimeout(100); start = await cmd('status'); }
  assert(start.count > 0, 'Initial scene did not load');
  console.log(start.stage, start.count, start.parts?.map(p=>p.id));
  assert.equal(start.stage,'Playground');
  assert(start.parts.some(p=>p.id.startsWith('knob/')));
  assert(start.parts.some(p=>p.id==='block'));
  assert(start.count>4);
  await press('True size');
  const actual = await cmd('status');
  assert(actual.parts.every(p=>Math.abs(p.scale-1)<1e-4));
  await calm();
  const [x,z,y] = actual.parts.find(p=>p.id==='block').center;
  await tick({aim:{x:0,y:0,z:0},point:{x:x/1000,y:y/1000-.1,z:-z/1000-.55},down:true});
  await tick({point:{x:x/1000+.07,y:y/1000-.1,z:-z/1000-.55}});
  const held = await cmd('inspect');
  assert(held.holding && held.jpeg.length > 9000);
  assert.match((await cmd('rotate',{rotation:[0,0,30]})).error,/Release/);
  await tick({lost:true});
  await tick({lost:false,point:{x:.4,y:-.2,z:-.3}});
  assert.equal((await cmd('status')).holding,false);
  await tick({down:false});
  const moved = await cmd('status');
  assert.equal(moved.selected,'block');
  assert(Math.abs(moved.parts.find(p=>p.id==='block').center[0]-x-70) < .1);
  const turned = await cmd('rotate',{rotation:[0,0,30]});
  assert.equal(turned.parts.find(p=>p.id==='block').rotation[2],30);
  await calm();
  // Save writes design millimetres. Throwing a model away removes it from Forge, and Undo restores it.
  const before = await scene();
  await press('Save');
  await page.waitForFunction(()=>!window.__quest.content.dirty);
  const saved = (await scene()).refs.find(r=>r.id==='block');
  assert(Math.abs(saved.position[0] - before.refs.find(r=>r.id==='block').position[0] - 70) < .2, JSON.stringify(saved));
  assert(Math.abs(saved.rotation[2]-30) < .1 && Math.abs(saved.scale-1) < 1e-3);
  const at = await page.evaluate(()=>{ const q=window.__quest; return q.bench.localToWorld(q.content.parts.find(p=>p.key==='block').position.clone()).toArray(); });
  await tick({point:{x:at[0],y:at[1],z:at[2]},aim:{x:1.5,y:1.5,z:0}});
  await tick({down:true});
  assert(await page.evaluate(()=>window.__quest.hands.busy), 'Could not grab the block');
  await page.evaluate(()=>new Promise(done=>{ let last = performance.now(), n = 0;
    const move = t => { point.x += (t-last)/1000*2.4; point.y += (t-last)/1000*.6; last = t; if (++n < 9) requestAnimationFrame(move); else { window.down=false; done(); } };
    requestAnimationFrame(move); }));
  await page.waitForTimeout(130);
  for (let i=0; i<30 && (await scene()).refs.some(r=>r.id==='block'); i++) await page.waitForTimeout(100);
  assert(!(await scene()).refs.some(r=>r.id==='block'), 'Throw did not remove the block');
  assert(!(await cmd('status')).parts.some(p=>p.id==='block'));
  await tick({point:{x:.4,y:-.2,z:-.3}});
  await press('Undo');
  for (let i=0; i<30 && !(await scene()).refs.some(r=>r.id==='block'); i++) await page.waitForTimeout(100);
  assert.deepEqual((await scene()).refs.find(r=>r.id==='block').position, saved.position);
  await calm();
  // Library: open the tray, tap a miniature (nothing happens), then pull it onto the bench.
  await press('Library');
  await page.waitForFunction(()=>[...window.__quest.tray.minis.values()].some(m=>m.model.id==='m_knob0003' && m.state==='ready'));
  await page.waitForTimeout(600);
  const world = p => page.evaluate(v=>{ const q=window.__quest; return q.bench.localToWorld(q.bench.position.clone().fromArray(v)).toArray(); }, p);
  const [mx,my,mz] = await world(await page.evaluate(()=>window.__quest.tray.spot('m_knob0003').toArray()));
  const count = (await cmd('status')).count;
  await tick({point:{x:mx,y:my,z:mz},aim:{x:1.5,y:1.5,z:0}});
  await tick({down:true}); await tick({down:false});
  assert.equal((await cmd('status')).count, count, 'A tap must not add');
  const [bx,by,bz] = await world([.1,.12,0]);
  await tick({down:true}); await tick({point:{x:(mx+bx)/2,y:by,z:mz}}); await tick({point:{x:bx,y:by,z:bz}});
  if (process.env.SHOT) { await page.waitForTimeout(500); await page.screenshot({path:process.env.SHOT}); }
  await page.waitForTimeout(150); await tick({down:false});
  await page.waitForFunction(n=>window.__quest.content.parts.length > n, count);
  const landed = await page.evaluate(()=>{ const c=window.__quest.content, b=c.family(c.parts.at(-1)).map(p=>p.box()).reduce((a,x)=>a.union(x)); return b.min.clone().add(b.max).multiplyScalar(.5).toArray(); });
  assert(Math.hypot(landed[0]-.1, landed[1]-.12, landed[2]) < .002, 'Landed at ' + landed);
  await tick({point:{x:.4,y:-.2,z:-.3}});
  await press('Undo'); await press('Library'); await calm();
  assert.equal((await cmd('status')).count, count);
  // The dial stays where it is dragged, and is there next time.
  const gem = await world(await page.evaluate(()=>{ const d=window.__quest.dial; return d.gem.position.clone().applyMatrix4(d.root.matrix).toArray(); }));
  await tick({point:{x:gem[0],y:gem[1],z:gem[2]},aim:{x:1.5,y:1.5,z:0}});
  await tick({down:true}); await tick({point:{x:gem[0]+.12,y:gem[1]+.05,z:gem[2]}}); await tick({down:false});
  await page.waitForTimeout(500);
  const rest = await page.evaluate(()=>({ at: window.__quest.dial.root.position.toArray(), kept: JSON.parse(localStorage.getItem('forge.quest.places'))[0] }));
  assert(Math.abs(rest.at[0]-.12) < .01 && Math.abs(rest.kept[0]-.12) < .01, JSON.stringify(rest));
  await tick({point:{x:.4,y:-.2,z:-.3}});
  await press('Magnet');
  assert.equal((await cmd('status')).magnet,true);
  // Carry the block next to the model by hand: it sticks before release, holds, and comes off when pulled.
  await press('True size'); await calm();
  await page.evaluate(()=>{ const c=window.__quest.content; c.settle(); const b=c.parts.find(p=>p.key==='block'); b.quaternion.identity(); b.position.set(.0,.16,.12); b.updateMatrixWorld(); });
  const grip = async v => { const [x,y,z] = await world(v); return {x,y,z}; };
  const facing = await page.evaluate(()=>{ const c=window.__quest.content, o=c.parts.find(p=>p.key==='p0').box(); return {min:o.min.toArray(),max:o.max.toArray(), half:c.parts.find(p=>p.key==='block').bounds.max.toArray()}; });
  const midX = (facing.min[0]+facing.max[0])/2, midZ = (facing.min[2]+facing.max[2])/2, topY = facing.max[1]+facing.half[1];
  await tick({point:await grip([0,.16,.12]),aim:{x:1.5,y:1.5,z:0}});
  await tick({down:true});
  assert.equal(await page.evaluate(()=>window.__quest.content.selected.key),'block');
  const slide = async (to, n=7) => { const from = await page.evaluate(()=>({...point})), end = await grip(to);
    for (let i=1;i<=n;i++) { await tick({point:{x:from.x+(end.x-from.x)*i/n,y:from.y+(end.y-from.y)*i/n,z:from.z+(end.z-from.z)*i/n}}); } await page.waitForTimeout(400); };
  await slide([midX, topY+.10, midZ]);
  await slide([midX, topY+.012, midZ]);
  const stuck = await page.evaluate(()=>{ const q=window.__quest, s=q.hands.stick, b=q.content.parts.find(p=>p.key==='block'); return s && {how:s.how, other:s.other.key, y:b.position.y, box:b.box().min.y}; });
  console.log('stuck', stuck);
  assert(stuck, 'The block did not stick in the hand');
  if (process.env.SHOT) await page.screenshot({path:process.env.SHOT.replace('.png','-stick.png')});
  await slide([midX, topY+.14, midZ]);
  assert(!(await page.evaluate(()=>!!window.__quest.hands.stick)), 'Pulling away must free it');
  await slide([midX, topY+.012, midZ]);
  await tick({down:false});
  assert(await page.evaluate(()=>window.__quest.content.parts.find(p=>p.key==='block').links.size > 1), 'Release should attach');
  // Attached is not welded: pick the block up again and a gentle pull takes it off, leaving the model behind.
  const parked = () => page.evaluate(()=>{ const c=window.__quest.content; return c.parts.find(p=>p.key==='p9').position.toArray(); });
  const still = await parked(), onTop = await page.evaluate(()=>window.__quest.content.parts.find(p=>p.key==='block').position.toArray());
  await tick({point:await grip(onTop)}); await tick({down:true});
  await slide([onTop[0], onTop[1]+.010, onTop[2]]);
  assert(await page.evaluate(()=>window.__quest.hands.stick?.strain > .2), 'Should resist a small pull');
  await slide([onTop[0], onTop[1]+.05, onTop[2]]);
  assert.deepEqual(await page.evaluate(()=>[!!window.__quest.hands.stick, window.__quest.content.parts.find(p=>p.key==='block').links.size]), [false, 1]);
  assert.deepEqual(await parked(), still);
  await tick({down:false});
  await page.waitForFunction(()=>!window.__quest.checking);
  assert.equal(await page.evaluate(()=>window.__quest.crossing?.map(p=>p.name)), undefined);
  // Sparks add light but never cover the room: alpha stays empty while they fly and after they fade.
  const cover = await page.evaluate(()=>{ const q=window.__quest; q.sparks.burst(q.bench.position.clone().set(0,0,0),200,.1,0x59d8ff); q.sparks.tick(.05);
    return { visible:q.sparks.points.visible, blend:[q.sparks.points.material.blendSrcAlpha,q.sparks.points.material.blendDstAlpha] }; });
  assert(cover.visible); assert.deepEqual(cover.blend,[200,201]);
  await page.waitForFunction(()=>!window.__quest.sparks.points.visible);
  await tick({point:{x:.4,y:-.2,z:-.3}});
  const shot = await cmd('inspect');
  assert(shot.jpeg.length > 9000);
  fs.writeFileSync('/tmp/forge-quest-vision.jpg',Buffer.from(shot.jpeg,'base64'));
  // Selection survives a visit to the other stages.
  await page.evaluate(()=>{ const c=window.__quest.content; c.focus(c.parts.find(p=>p.key==='block')); });
  assert.equal((await cmd('plate')).stage,'Plate');
  assert.equal((await cmd('sliced')).stage,'Sliced');
  assert.equal((await cmd('layer',{index:2})).layer,2);
  const live = await cmd('live');
  assert.equal(live.stage,'Live');
  assert.equal((await cmd('playground')).selected,'block');
  await cmd('model',{model_id:'m_gearbx01'});
  await cmd('explode');
  await tick({aim:{x:.5,y:0,z:0}});
  await page.addStyleTag({content:'#app > :not(.stage), .stage > :not(canvas.gl) { display: none !important; }'});
  await page.screenshot({path:'/tmp/forge-quest-workshop.png'});
  await press('Scenes');
  const out = await page.evaluate(()=>{ const q=window.__quest; return q.bench.localToWorld(q.dial.spot('Exit')).toArray(); });
  await tick({aim:{x:out[0],y:out[1],z:0},down:false});
  await page.evaluate(()=>{ window.down = true; });
  await page.waitForFunction(()=>window.micTrack.readyState === 'ended' && !window.__forge.viewer.renderer.xr.isPresenting);
  assert.deepEqual(errors,[]);
  console.log('PASS: session, hands, microphone lifecycle, render, voice actions, save, throw, undo and five stages');
} finally { await browser.close(); server.kill(); }
