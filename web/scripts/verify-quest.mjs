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
  let looked;
  page.on('pageerror', e => { console.error(e); errors.push(e.message); });
  page.on('console', m => { if (m.type() === 'error') { console.error(m.text()); errors.push(m.text()); } });
  await page.route('**/api/quest/voice', route => route.fulfill({json:{ enabled:true, paired:true }}));
  await page.route('**/api/quest/wake', route => route.fulfill({json:{ threshold:.5, files:{} }}));
  await page.route('**/api/quest/wake/*', route => route.fulfill({body:'x'}));
  await page.route('**/api/quest/look', async route => { looked = route.request().postDataJSON(); await route.fulfill({json:{ seen:'A gearbox.' }}); });
  await page.route('**/api/quest/wake/report', route => route.fulfill({status:204}));
  const sites = [['thingiverse',true],['printables',true],['nasa',true],['makerworld',false]];
  await page.route('**/api/quest/find?*', route => route.fulfill({json:{ results: Array.from({length:12},(_,i)=>({ source:sites[Math.floor(i/3)][0], id:'10'+i,
    title:'Charging handle '+(i+1), author:'maker', license:'CC-BY 4.0', free:sites[Math.floor(i/3)][1], picture:`/mock/thumb/${i%6}.jpg` })) }}));
  await page.addInitScript(() => {
    const identity = {x:0,y:0,z:0,w:1};
    window.XRWebGLBinding = undefined;
    WebGL2RenderingContext.prototype.makeXRCompatible = async () => {};
    window.XRWebGLLayer = class {
      framebufferWidth = 1280; framebufferHeight = 960; framebuffer = null;
      getViewport() { return {x:0,y:0,width:1280,height:960}; }
    };
    const hand = { handedness:'right', hand:{get:name=>name}, targetRaySpace:{} };
    // The left hand, when a test needs both.
    window.other = null;
    const left = { handedness:'left', hand:{get:name=>({ of:'other', name })}, targetRaySpace:{ of:'other' } };
    // Joints of an open hand whose palm faces the user (at the origin), or its back.
    const open = { wrist:[0,-.09,0], 'index-finger-metacarpal':[-.02,-.03,0], 'pinky-finger-phalanx-proximal':[.03,0,0], 'middle-finger-phalanx-proximal':[0,0,0] };
    window.hand = hand;
    const session = new EventTarget();
    const angle = -.45, cos = Math.cos(angle), sin = Math.sin(angle);
    const transform = {position:{x:0,y:0,z:0}, orientation:identity,
      matrix:[1,0,0,0,0,cos,sin,0,0,-sin,cos,0,0,0,0,1]};
    window.aim = {x:0,y:0,z:0};
    window.point = {x:.4,y:-.2,z:-.3};
    const frame = {
      session,
      getViewerPose:()=>({transform, views:[{transform, projectionMatrix:[1,0,0,0,0,1.333,0,0,0,0,-1,-1,0,0,-.028,0]}]}),
      getJointPose: name => name.of ? {transform:{position:{...other,x:other.x+(name.name==='thumb-tip' && !other.down ? .05 : 0)},orientation:identity}} : window.lost ? null : ({transform:{position: window.palm && open[name]
        ? {x:point.x+open[name][0]*palm, y:point.y+open[name][1], z:point.z+open[name][2]}
        : {...point,x:point.x+(name==='thumb-tip' && !window.down ? .05 : 0)},orientation:identity}}),
      getPose: space => ({transform:{position:space.of ? other.aim : aim,orientation:identity}}),
    };
    Object.assign(session, { visibilityState:'visible', environmentBlendMode:'alpha-blend',
      requestReferenceSpace: async () => ({}), updateRenderState() {},
      requestAnimationFrame: cb => requestAnimationFrame(t => { window.framesXR = (window.framesXR||0)+1; cb(t,frame); }),
      cancelAnimationFrame: id => cancelAnimationFrame(id),
      end: async () => session.dispatchEvent(new Event('end')) });
    Object.defineProperty(session,'inputSources',{get:()=>window.other ? [hand, left] : [hand]});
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
          window.omarchy = channel;
          channel.onmessage = e => { const m = JSON.parse(e.data);
            if (m.type === 'omarchy.tool_result') window.result = m; else { window.context = m; (window.contexts ||= {})[m.part] = m.text; } };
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
  assert.deepEqual(await page.evaluate(()=>options),{mode:'immersive-ar',opts:{requiredFeatures:['hand-tracking'],optionalFeatures:['local-floor','bounded-floor','plane-detection']}});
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
  // The menu is hidden until the left palm opens towards the face, leaves with it, and stays once pinned.
  const dial = () => page.evaluate(()=>{ const d=window.__quest.dial; return { shown:d.shown, visible:d.root.visible, pinned:d.pinned, at:d.root.position.toArray() }; });
  const use = side => page.evaluate(s=>{ window.hand.handedness = s; }, side);
  assert.equal((await dial()).visible, false, 'The menu must start hidden');
  // Seen from the user, palm:1 is a left palm or the back of a right hand, palm:-1 the other way round.
  for (const [side, palm, what] of [['right',-1,'The right palm'],['right',1,'The back of the right hand'],['left',-1,'The back of the left hand']]) {
    await use(side); await tick({palm, point:{x:.1,y:-.2,z:-.45}}); await page.waitForTimeout(800);
    assert.equal((await dial()).visible, false, what + ' must not open the menu');
  }
  await tick({palm:1}); await page.waitForTimeout(900);
  let menu = await dial();
  assert(menu.shown > .9 && !menu.pinned, 'The left palm must open the menu ' + JSON.stringify(menu));
  if (process.env.SHOT) await page.screenshot({path:process.env.SHOT.replace('.png','-menu.png')});
  await tick({palm:0, point:{x:.4,y:-.2,z:-.3}});
  await page.waitForTimeout(1100);
  assert.equal((await dial()).visible, false, 'The menu must leave with the palm');
  await tick({palm:1, point:{x:.1,y:-.2,z:-.45}}); await page.waitForTimeout(900);
  await page.evaluate(()=>{ const q=window.__quest; q.dial.press(-3); });     // the other hand's finger on the pin
  await tick({palm:0, point:{x:.4,y:-.2,z:-.3}});
  await page.waitForTimeout(900);
  menu = await dial();
  assert(menu.pinned && menu.shown > .9, 'A pinned menu stays');
  await tick({palm:1, point:{x:-.2,y:-.1,z:-.5}}); await page.waitForTimeout(700);
  assert.deepEqual((await dial()).at.map(v=>+v.toFixed(3)), menu.at.map(v=>+v.toFixed(3)), 'The hand must not pull a pinned menu');
  await tick({palm:0, point:{x:.4,y:-.2,z:-.3}});
  await use('right'); await page.waitForTimeout(200);
  assert((await page.evaluate(()=>JSON.parse(localStorage.getItem('forge.quest.places2'))))[5] === true);
  // A pin press lets go again.
  await press('Pin'); await page.waitForTimeout(900);
  assert.equal((await dial()).visible, false);
  await page.evaluate(()=>{ const d=window.__quest.dial; d.rest.position.copy(d.dock.position); d.rest.quaternion.copy(d.dock.quaternion); d.root.position.copy(d.dock.position); d.pinned = true; });
  await page.waitForTimeout(700);
  await press('Scenes'); await press('Omarchy'); await press('Back');
  await page.waitForFunction(()=>window.context);
  assert.equal(await page.evaluate(()=>incoming),'audio');
  assert.equal(await page.evaluate(()=>context.type),'omarchy.context');
  // What Omarchy asks for over the call, answered in words.
  const ask = async (action, extra={}) => {
    await page.evaluate(r => { window.result = undefined; omarchy.send(JSON.stringify({ type:'omarchy.tool_call', id:'t', arguments:r })); }, {action,...extra});
    await page.waitForFunction(()=>window.result);
    return page.evaluate(()=>result);
  };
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
  const [gx,gy,gz] = await page.evaluate(v=>{ const q=window.__quest; return q.bench.localToWorld(q.bench.position.clone().fromArray(v)).toArray(); }, [x/1000,y/1000,-z/1000]);
  await tick({aim:{x:0,y:0,z:0},point:{x:gx,y:gy,z:gz},down:true});
  await tick({point:{x:gx+.07,y:gy,z:gz}});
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
  // One hand never resizes. The other one closing somewhere else, even pointing at the part, changes nothing. On the part, it does.
  const block = () => page.evaluate(()=>{ const q=window.__quest, p=q.content.parts.find(p=>p.key==='block'); return { at:q.bench.localToWorld(p.position.clone()).toArray(), scale:p.scale.x }; });
  const b0 = await block(), [hx,hy,hz] = b0.at;
  await tick({point:{x:hx,y:hy,z:hz},aim:{x:1.5,y:1.5,z:0}}); await tick({down:true});
  assert(await page.evaluate(()=>window.__quest.hands.busy));
  const both = async (from, to, aim) => { for (const [at,down] of [[from,false],[from,true],[to,true]]) await tick({other:{...at,down,aim}}); };
  await both({x:hx-.3,y:hy-.2,z:hz+.1},{x:hx-.6,y:hy-.2,z:hz+.1},{x:hx,y:hy,z:0});
  assert.deepEqual(await page.evaluate(()=>[__quest.hands.tracked, __quest.hands.pair.left.down]), [2, true]);
  assert.equal((await block()).scale, b0.scale, 'A hand away from the part must not resize it');
  await tick({other:null});
  await both({x:hx-.028,y:hy,z:hz},{x:hx-.12,y:hy,z:hz},{x:1.5,y:1.5,z:0});
  assert((await block()).scale > b0.scale * 1.5, 'Both hands on the part resize it');
  await tick({other:null}); await tick({down:false}); await tick({point:{x:.4,y:-.2,z:-.3}});
  assert((await cmd('undo')).parts.length); await calm();
  assert(Math.abs((await block()).scale - b0.scale) < 1e-6);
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
  // Library: open the gallery, tap a model (nothing happens), then pull it onto the bench.
  const opened = await ask('gallery_open');
  assert(opened.ok && /showing: /.test(opened.message), opened.message);
  assert.match((await ask('gallery_find',{model:'no such thing'})).message, /There are: /);
  assert((await ask('gallery_find',{model:'m_knob0003'})).ok);
  // Waving: a sweep to the left brings what is on the right, the hand coming back changes nothing.
  await page.evaluate(()=>{ const q=window.__quest, one=window.__forge.store.models.value; q.many = one;
    window.__forge.store.models.set(Array.from({length:30},(_,i)=>({...one[i%one.length], id:'x'+i, title:'Model '+i, glb_url:one[i%one.length].glb_url||'/api/models/'+one[i%one.length].id+'/glb'})));
    q.tray.root.position.set(0,.1,-.3); });
  await page.waitForTimeout(500);
  await page.evaluate(()=>{ window.__quest.tray.scrollBy(-99); }); await page.waitForTimeout(500);
  const sweep = (from, to) => page.evaluate(([a,b])=>new Promise(done=>{ const t0=performance.now();
    const go = t => { const k=Math.min(1,(t-t0)/230); point.x=a+(b-a)*k; if (k<1) requestAnimationFrame(go); else done(); }; requestAnimationFrame(go); }), [from,to]);
  const place = () => page.evaluate(()=>window.__quest.tray.goal);
  await tick({point:{x:.25,y:-.35,z:-.3},aim:{x:1.5,y:1.5,z:0}}); await page.waitForTimeout(400);
  const first = await place();
  assert(await page.evaluate(()=>!!window.__quest.browsing), 'The user faces the gallery');
  // There and back in one go, as a hand does it.
  await page.evaluate(()=>new Promise(done=>{ const t0=performance.now(); let mid;
    const go = t => { const k=(t-t0)/230; if (k>=1 && mid===undefined) mid = 1;
      point.x = k<1 ? .25-.4*k : Math.min(.25,-.15+.4*(k-1)); if (k<2.2) requestAnimationFrame(go); else done(); }; requestAnimationFrame(go); }));
  const second = await place();
  assert(second > first + 1, `A wave to the left must scroll on, and the hand coming back must not undo it: ${first} > ${second}`);
  await page.waitForTimeout(1100);
  await sweep(.25,.6); const third = await place();
  assert(third < second - 1, `A wave to the right must scroll back: ${second} > ${third}`);
  await ask('gallery_close'); await page.waitForTimeout(900);
  await sweep(.6,.1); assert.equal(await place(), third, 'Nothing scrolls while the gallery is closed');
  await tick({point:{x:.4,y:-.2,z:-.3}});
  await page.evaluate(()=>{ const q=window.__quest; window.__forge.store.models.set(q.many); q.tray.home(); });
  await press('Library');
  await page.waitForFunction(()=>[...window.__quest.tray.minis.values()].some(m=>m.model.id==='m_knob0003' && m.state==='ready'));
  await page.waitForTimeout(600);
  const world = p => page.evaluate(v=>{ const q=window.__quest; return q.bench.localToWorld(q.bench.position.clone().fromArray(v)).toArray(); }, p);
  const [mx,my,mz] = await world(await page.evaluate(()=>window.__quest.tray.spot('m_knob0003').toArray()));
  const count = (await cmd('status')).count;
  await tick({point:{x:mx,y:my,z:mz},aim:{x:1.5,y:1.5,z:0}});
  await tick({down:true}); await tick({down:false});
  assert.equal((await cmd('status')).count, count, 'A tap must not add');
  const [bx,by,bz] = await world([.1,.06,.02]);
  await tick({down:true}); await tick({point:{x:(mx+bx)/2,y:by,z:mz}}); await tick({point:{x:bx,y:by,z:bz}});
  if (process.env.SHOT) { await page.waitForTimeout(500); await page.screenshot({path:process.env.SHOT}); }
  await page.waitForTimeout(150); await tick({down:false});
  await page.waitForFunction(n=>window.__quest.content.parts.length > n, count);
  const landed = await page.evaluate(()=>{ const c=window.__quest.content, b=c.family(c.parts.at(-1)).map(p=>p.box()).reduce((a,x)=>a.union(x)); return b.min.clone().add(b.max).multiplyScalar(.5).toArray(); });
  assert(Math.hypot(landed[0]-.1, landed[1]-.06, landed[2]-.02) < .002, 'Landed at ' + landed);
  await tick({point:{x:.4,y:-.2,z:-.3}});
  await press('Undo'); await press('Library'); await calm();
  assert.equal((await cmd('status')).count, count);
  // The dial stays where it is dragged, and is there next time.
  const gem = await world(await page.evaluate(()=>{ const d=window.__quest.dial; return d.gem.position.clone().applyMatrix4(d.root.matrix).toArray(); }));
  await tick({point:{x:gem[0],y:gem[1],z:gem[2]},aim:{x:1.5,y:1.5,z:0}});
  await tick({down:true}); await tick({point:{x:gem[0]+.12,y:gem[1]+.05,z:gem[2]}}); await tick({down:false});
  await page.waitForTimeout(500);
  const rest = await page.evaluate(()=>({ dock: window.__quest.dial.dock.position.x, at: window.__quest.dial.root.position.toArray(), kept: JSON.parse(localStorage.getItem('forge.quest.places2'))[0] }));
  assert(Math.abs(rest.at[0]-rest.dock-.12) < .01 && Math.abs(rest.kept[0]-rest.dock-.12) < .01, JSON.stringify(rest));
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
  // By voice: measured facts, names instead of ids, "this", and the whole menu.
  const scene2 = await ask('status');
  assert(scene2.ok && /Measured between them:/.test(scene2.message) && /block/.test(scene2.message), scene2.message);
  console.log(scene2.message.slice(0,1600));
  assert((await ask('put',{part:'block',to:'p0',side:'right'})).ok);
  await calm();
  const flush = await ask('gap',{part:'block',to:'p0'}); console.log(flush.message);
  assert((await ask('move',{part:'block',delta_mm:[25,0,0]})).ok); await calm();
  const wide = await ask('gap',{part:'block',to:'p0'}); console.log(wide.message);
  const mmOf = t => /touching|overlapping/.test(t) ? 0 : +t.match(/([\d.]+) mm apart/)[1];
  assert(Math.abs(mmOf(wide.message) - mmOf(flush.message) - 25) < 3, 'A 25 mm move must widen the gap by about 25 mm');
  assert.match(wide.message, /to the left of|to the right of/);
  assert((await ask('style',{value:'hologram'})).ok);
  assert.equal(await page.evaluate(()=>window.__quest.content.style),'Blueprint');
  await ask('style',{value:'solid'});
  const many = (await cmd('status')).count;
  assert((await ask('select',{part:'block'})).ok);
  assert((await ask('discard')).ok);        // "throw this away"
  assert.equal((await cmd('status')).count, many - 1);
  assert((await ask('undo')).ok);
  assert.equal((await cmd('status')).count, many);
  const sight = await ask('look',{question:'What is it?'});
  assert(/A gearbox\./.test(sight.message) && looked.jpeg.length > 9000 && /What is it/.test(looked.question) && /mm/.test(looked.scene));
  assert.equal((await ask('nonsense')).ok, false);
  // "True size" is life-size with nothing resized, also when she picks the narrower action. One named part leaves the zoom alone.
  const sizes = () => page.evaluate(()=>{ const c=__quest.content; return { view:c.view.scale.x, off:c.parts.filter(p=>Math.abs(p.scale.x-c.view.scale.x)>1e-6).length }; });
  const stretch = async () => { assert((await ask('zoom',{factor:1.6})).ok); assert((await ask('scale',{part:'block',factor:2})).ok); await calm(); const s = await sizes(); assert(Math.abs(s.view-1)>.05 && s.off===1, JSON.stringify(s)); return s.view; };
  const zoomed = await stretch(), one = await ask('its_size',{part:'block'}); await calm();
  assert(/times life-size/.test(one.message), one.message);
  assert.deepEqual(await sizes(), { view:zoomed, off:0 });
  for (const action of ['actual','its_size']) {
    if (action === 'its_size') await stretch(); else assert((await ask('scale',{part:'block',factor:2})).ok);
    const real = await ask(action); await calm();
    assert(real.ok && /Shown life-size\./.test(real.message) && !/Resized:/.test(real.message), real.message);
    const s = await sizes(); assert(Math.abs(s.view-1)<1e-6 && s.off===0, action + JSON.stringify(s));
  }
  assert((await ask('gallery_find',{query:'knob'})).ok, 'A library name in the wrong field still counts');
  // New models: a search hangs numbered pictures in the gallery. The user pulls one out, or names a number.
  const had = (await cmd('status')).count;
  const search = await ask('search',{query:'charging handle'}); console.log(search.message.slice(0,400));
  assert(search.ok && /12 models/.test(search.message) && /1\. Charging handle 1 \(Thingiverse\)/.test(search.message) && /look only/.test(search.message));
  await page.waitForFunction(()=>window.__quest.finds.open && [...window.__quest.finds.minis.values()].some(m=>m.model.found && m.picture)); await page.waitForTimeout(1500);
  if (process.env.SHOT) await page.screenshot({path:process.env.SHOT.replace('.png','-found.png')});
  const refused = await ask('pick',{index:12});
  assert(!refused.ok && /signed in/.test(refused.message), refused.message);
  assert((await ask('pick',{index:2})).ok); await calm();
  assert(Math.abs((await sizes()).view - 1) < 1e-6, 'Bringing something in keeps the life-size view');
  assert(/Already in the user's own library.*[Kk]nob/.test((await ask('search',{query:'knob'})).message)); await ask('search',{query:'charging handle'});
  assert((await cmd('status')).count > had, 'The picked model must be on the bench');
  await calm();
  // The whole design comes: she says how many files, fetches the rest of a design kept as one file, and does not wait for a slow site.
  const [plain] = await page.evaluate(()=>fetch('/api/models').then(r=>r.json()));
  let library = [{ ...plain, source:'printables', source_id:'103', other_files:['arm.stl'] }], fetched = 0, wait = 0;
  await page.route('**/api/models', route => route.fulfill({json:library}));
  await page.route('**/api/models/import', async route => {
    fetched++; await new Promise(r=>setTimeout(r,wait));
    const { source, id } = route.request().postDataJSON();
    const whole = { ...plain, source, source_id:id, complete:!wait, kit:{ files:['a.stl','b.stl','c.stl'], arranged:wait?'as designed':'side by side' }, ...(wait && { missing_files:['d.stl'] }) };
    library = [whole]; await route.fulfill({json:whole});
  });
  await page.evaluate(()=>window.__quest.models());
  const whole = await ask('pick',{index:4}); console.log(whole.message.slice(0,200)); await calm();
  assert(whole.ok && fetched === 1 && /all 3 files of it, laid out side by side/.test(whole.message), whole.message);
  await ask('pick',{index:4}); await calm(); assert.equal(fetched, 1, 'A complete design is not fetched again');
  wait = 13000; const onBench = (await cmd('status')).count;
  const slow = await ask('pick',{index:5}); console.log(slow.message.slice(0,160));
  assert(slow.ok && /still being downloaded/.test(slow.message), slow.message);
  await page.waitForFunction(n=>window.__quest.content.parts.length > n, onBench, {timeout:15000}); await calm();
  await page.unroute('**/api/models'); await page.unroute('**/api/models/import'); await page.evaluate(()=>window.__quest.models());
  const more = (await cmd('status')).count, spot = await world(await page.evaluate(()=>{ const t=window.__quest.finds; return t.spot(t.view[0].id).toArray(); }));
  await tick({point:{x:spot[0],y:spot[1],z:spot[2]},aim:{x:1.5,y:1.5,z:0}}); await tick({down:true});
  const [tx,ty,tz] = await world([.12,.05,.05]);
  await tick({point:{x:(spot[0]+tx)/2,y:ty,z:tz}}); await tick({point:{x:tx,y:ty,z:tz}}); await page.waitForTimeout(150); await tick({down:false});
  await page.waitForFunction(n=>window.__quest.content.parts.length > n, more);
  await tick({point:{x:.4,y:-.2,z:-.3}});
  assert((await ask('gallery_open')).ok);
  // Both at once: the library stays the library, and what was found hangs above it.
  await page.waitForTimeout(900);
  const shelves = await page.evaluate(()=>{ const q=window.__quest; return { lib: q.tray.open && !q.tray.view[0].found, finds: q.finds.open && !!q.finds.view[0].found, apart: q.finds.root.position.y - q.tray.root.position.y }; });
  console.log('library and finds', JSON.stringify(shelves)); assert(shelves.lib && shelves.finds && shelves.apart > .34);
  if (process.env.SHOT) await page.screenshot({path:process.env.SHOT.replace('.png','-both.png')});
  await ask('gallery_close');
  assert.equal(await page.evaluate(()=>window.__quest.finds.open), false, 'Closing puts both away');
  // One order empties the bench, one undo brings it back.
  const total = (await cmd("status")).count, cleared = await ask('clear'); console.log(cleared.message.slice(0,120));
  assert(cleared.ok && (await cmd('status')).count === 0); assert((await ask('undo')).ok); await calm(); assert.equal((await cmd("status")).count, total);
  await page.waitForFunction(()=>window.contexts?.scene && window.contexts?.focus);
  console.log(await page.evaluate(()=>contexts.focus));
  // Selection survives a visit to the other stages.
  await page.evaluate(()=>{ const c=window.__quest.content; c.focus(c.parts.find(p=>p.key==='block')); });
  assert.equal((await cmd('plate')).stage,'Plate');
  assert.equal((await cmd('sliced')).stage,'Sliced');
  assert.equal((await cmd('layer',{index:2})).layer,2);
  const live = await cmd('live');
  assert.equal(live.stage,'Live');
  assert.equal((await cmd('playground')).selected,'block');
  await cmd('model',{model_id:'m_gearbx01'});
  // What was thrown off the bench is not sliced either (2027-01-01: "I want it without the squares" gave the whole model).
  const sent = []; page.on('request', r => { if (/\/slice\?/.test(r.url())) sent.push(r.postDataJSON().parts); });
  const partsOf = () => page.evaluate(()=>window.__quest.content.parts.map(p=>p.key).filter(k=>/^p\d+$/.test(k)).sort());
  const every = await partsOf(); assert(every.length > 2);
  assert((await ask('discard',{part:'p1'})).ok);
  const cut = await ask('slice'); console.log(cut.message.slice(0,200));
  assert(cut.ok && /without /.test(cut.message) && /only \d+ part/.test(cut.message), cut.message);
  assert.deepEqual(sent.pop(), every.filter(k=>k!=='p1'));
  assert((await ask('slice',{value:'brim'})).ok);
  assert.deepEqual(sent.pop(), every.filter(k=>k!=='p1'), 'Slicing again keeps the parts');
  await cmd('plate'); assert.deepEqual(await partsOf(), every.filter(k=>k!=='p1'), 'The plate shows what will print');
  await cmd('model',{model_id:'m_gearbx01'});
  assert((await ask('slice',{part:'p0'})).ok); assert.deepEqual(sent.pop(), ['p0']);
  await cmd('model',{model_id:'m_gearbx01'});
  const full = await ask('slice'); assert(/all of it/.test(full.message), full.message); assert.equal(sent.pop(), undefined);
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
