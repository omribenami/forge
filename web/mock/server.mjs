#!/usr/bin/env node
// Forge HUD dev mock: serves the ARCHITECTURE.md contract (REST + /api/ws) with fake data, a simulated
// printer streaming a real toolpath, a fake camera, and mock-only triggers under /mock/*.
//
//   node mock/server.mjs [--port 8485] [--static] [--scenario printing|idle] [--speed 1]
//
// --static also serves the built HUD from ../src/forge/static (SPA fallback), like FastAPI does.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as geo from './geometry.mjs';
import { cameraFrame, thumbnail } from './raster.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const PORT = Number(opt('--port', process.env.MOCK_PORT || 8485));
const STATIC = argv.includes('--static') ? path.resolve(here, '../../src/forge/static') : null;
const SPEED = Number(opt('--speed', process.env.MOCK_SPEED || 1));
const TOKEN = process.env.MOCK_TOKEN || '';
let scenario = opt('--scenario', process.env.MOCK_SCENARIO || 'printing');

const now = () => Date.now() / 1000;
const rid = (p) => `${p}_${Math.random().toString(36).slice(2, 10)}`;
const BED = { x: 235, y: 235, z: 270 };

// ------------------------------------------------------------------ assets
const ASSETS = {
  gearbox: geo.planetaryGearbox(),
  bitholder: geo.bitHolder(),
  knob: geo.knob(),
};
const TOOLPATH = geo.gearToolpath();

const thumbCache = new Map();
const thumbJpeg = (seed) => {
  if (!thumbCache.has(seed)) thumbCache.set(seed, Buffer.from(thumbnail(seed)));
  return thumbCache.get(seed);
};
setTimeout(() => { for (let i = 0; i < 12; i++) thumbJpeg(i); for (let i = 0; i < 4; i++) thumbJpeg(i * 3 + 1); }, 50);
let camFrame = { at: 0, buf: null };
const liveFrame = () => {
  if (!camFrame.buf || Date.now() - camFrame.at > 380) {
    camFrame = { at: Date.now(), buf: Buffer.from(cameraFrame({ t: Date.now() / 1000, progress: job ? job.progress : 0.0, empty: !job })) };
  }
  return camFrame.buf;
};
const models = new Map(); // id → {model, asset}
const gcodes = new Map(); // id → {meta, tp}

function analysisFor(asset, scale = 1) {
  const b = asset.bbox;
  const vol = asset.volume_cm3 * scale ** 3;
  const bx = { x: +(b.x * scale).toFixed(2), y: +(b.y * scale).toFixed(2), z: +(b.z * scale).toFixed(2) };
  const fits = bx.x <= BED.x && bx.y <= BED.y && bx.z <= BED.z;
  const issues = [{ level: 'info', text: 'Mesh is watertight and manifold.' }];
  if (asset === ASSETS.gearbox) issues.push({ level: 'warn', text: 'Gear teeth are 1.5 mm module — print at ≤0.15 mm layers for clean flanks.' });
  if (!fits) issues.push({ level: 'error', text: `Does not fit the ${BED.x}×${BED.y}×${BED.z} mm bed — scale down or cut.` });
  return {
    bbox_mm: bx, volume_cm3: +vol.toFixed(2), surface_area_cm2: +(vol * 4.1).toFixed(1), triangles: asset.triangles,
    watertight: true, est_filament_g: +(vol * 1.24 * 0.55).toFixed(1), est_print_minutes: Math.round(vol * 5.2 + 12),
    overhang_ratio: 0.06, fits_bed: fits, issues,
  };
}

function addModel({ id = rid('m'), title, source, asset, author = 'unknown', license = 'CC-BY 4.0', description = '', source_url = '', versions }) {
  const created = now() - Math.random() * 86400 * 5;
  const model = {
    id, title, source, source_url, author, license, description, created_at: created,
    version: 0, versions: versions || [{ n: 0, op_summary: 'original', created_at: created }],
    files: [{ name: `${title.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.stl`, kind: 'stl' }],
    analysis: analysisFor(asset), parts: structuredClone(asset.parts),
    thumbnail_url: `/api/models/${id}/thumb.png`, glb_url: `/api/models/${id}/glb`,
    _scale: 1, _asset: asset, _history: [],
  };
  model.version = model.versions[model.versions.length - 1].n;
  models.set(id, model);
  return model;
}

function publicModel(m) {
  const { _scale, _asset, _history, ...rest } = m;
  return rest;
}

addModel({
  id: 'm_gearbx01', title: 'Planetary Gearbox 4:1', source: 'printables', asset: ASSETS.gearbox,
  author: 'kinematic_lab', source_url: 'https://www.printables.com/model/000000-planetary-gearbox',
  description: 'Compact 4:1 planetary reduction for NEMA17 builds. Printable housing, sun, three planets, carrier and cover.',
  versions: [
    { n: 0, op_summary: 'original download', created_at: now() - 7200 },
    { n: 1, op_summary: 'scale ×1.10 (uniform)', created_at: now() - 3600 },
    { n: 2, op_summary: 'center on bed', created_at: now() - 1800 },
  ],
});
addModel({ id: 'm_bitbox02', title: 'Hex Bit Holder', source: 'upload', asset: ASSETS.bitholder, author: 'you', license: 'private',
  description: 'Wall-mounted 14-bit holder with magnet pockets.' });
addModel({ id: 'm_knob0003', title: 'Potentiometer Knob', source: 'generated', asset: ASSETS.knob, author: 'forge', license: 'CC0',
  description: 'Generated: "a grippy knob for a 6 mm D-shaft with a pointer".' });

function addGcode({ id = rid('g'), name, model_id = null, settings }) {
  const meta = {
    id, name, model_id, created_at: now() - 900, size_bytes: TOOLPATH.meta.size_bytes, line_count: TOOLPATH.meta.line_count,
    layer_count: TOOLPATH.meta.layer_count, est_seconds: 5160, filament_mm: TOOLPATH.meta.filament_mm,
    filament_g: TOOLPATH.meta.filament_g, max_z: TOOLPATH.meta.max_z, bbox: TOOLPATH.meta.bbox,
    slicer: 'PrusaSlicer 2.9.2', profile: 'biqu-b1',
    settings: settings || { layer_height: 0.2, infill: '20%', supports: false, brim: false, nozzle_temp: 210, bed_temp: 60 },
  };
  gcodes.set(id, { meta, tp: TOOLPATH });
  return meta;
}
addGcode({ id: 'g_spurgear1', name: 'spur_gear_24t_0.2mm_PLA.gcode' });
addGcode({ id: 'g_gearbox01', name: 'planetary_sun_gear_0.2mm_PLA.gcode', model_id: 'm_gearbx01' });

// ------------------------------------------------------------------ print projects (multi-file models)
const projects = [];
function projectView(pr) {
  const items = pr.items.map((it) => {
    const m = it.model_id ? models.get(it.model_id) : null;
    const g = it.gcode_id ? gcodes.get(it.gcode_id)?.meta : null;
    const est = !g;
    const a = m ? m.analysis : null;
    return { ...it, title: m?.title, thumbnail_url: m?.thumbnail_url, est,
      est_seconds: g ? it.est_seconds ?? g.est_seconds : a ? a.est_print_minutes * 60 : null,
      filament_g: g ? it.filament_g ?? g.filament_g : a ? a.est_filament_g : null };
  });
  const live = items.filter((it) => it.status !== 'skipped');
  const total = live.reduce((t, it) => t + it.quantity, 0);
  const done = live.reduce((t, it) => t + Math.min(it.done_count, it.quantity), 0);
  const left = (k) => live.filter((it) => it.status !== 'done').reduce((t, it) => t + (it[k] || 0) * (it.quantity - Math.min(it.done_count, it.quantity)), 0);
  const all = (k) => live.reduce((t, it) => t + (it[k] || 0) * it.quantity, 0);
  const next = (items.find((it) => it.status === 'pending' || it.status === 'sliced') || items.find((it) => it.status === 'failed'))?.n ?? null;
  return { ...pr, items,
    progress: { done, total, fraction: total ? +(done / total).toFixed(4) : 0, items_done: live.filter((it) => it.status === 'done').length, items_total: live.length },
    next_item: next, importing: items.filter((it) => it.importing).length,
    totals: { est_seconds: Math.round(all('est_seconds')) || null, filament_g: +all('filament_g').toFixed(1) || null,
      remaining_seconds: Math.round(left('est_seconds')) || null, remaining_g: +left('filament_g').toFixed(1) || null,
      estimated: live.some((it) => it.est) } };
}
const item = (n, name, model_id, status, extra = {}) => ({
  n, name, label: name.replace(/\.(stl|3mf|obj)$/i, '').replace(/[_\s]+/g, ' ').trim(), model_id, quantity: 1, done_count: status === 'done' ? 1 : 0,
  status, gcode_id: null, job_ids: [], note: '', ...extra,
});
// one model per project file, as Forge imports them (titled "<model> · <file>")
for (const [id, label, asset] of [['m_gbsun002', 'Sun Gear 24T', ASSETS.knob], ['m_gbpln003', 'Planet Gear 12T', ASSETS.knob],
  ['m_gbcar004', 'Planet Carrier', ASSETS.bitholder], ['m_gbcov005', 'Ring Gear Cover', ASSETS.gearbox], ['m_gbsht006', 'Output Shaft 8mm', ASSETS.knob],
  ['m_gbsht007', 'Output Shaft 5mm alt', ASSETS.knob]]) {
  addModel({ id, title: `Planetary Gearbox 4:1 · ${label}`, source: 'printables', asset, author: 'kinematic_lab' });
}
projects.push({
  id: 'p_gearbox1', title: 'Planetary Gearbox 4:1', source: 'printables', source_id: '000000',
  source_url: 'https://www.printables.com/model/000000-planetary-gearbox', created_at: now() - 86400 * 2, updated_at: now() - 600,
  notes: 'Black PETG for the gears', description: 'Housing, sun, three planets, carrier and cover. Print the planets 3x.',
  items: [
    item(1, 'Gearbox_Housing_v3.stl', 'm_gearbx01', 'done'),
    item(2, 'Sun_Gear_24T.stl', 'm_gbsun002', 'done', { gcode_id: 'g_gearbox01' }),
    item(3, 'Planet_Gear_12T.stl', 'm_gbpln003', 'printing', { quantity: 3, done_count: 1, gcode_id: 'g_spurgear1', note: 'print 3x' }),
    item(4, 'Planet_Carrier.stl', 'm_gbcar004', 'sliced', { gcode_id: 'g_gearbox01' }),
    item(5, 'Ring_Gear_Cover.stl', 'm_gbcov005', 'failed', { gcode_id: 'g_gearbox01', note: 'warped corner' }),
    item(6, 'Output_Shaft_8mm.stl', 'm_gbsht006', 'pending'),
    item(7, 'Output_Shaft_5mm_alt.stl', 'm_gbsht007', 'skipped', { note: 'alternative size' }),
    item(8, 'Mounting_Plate_NEMA17.stl', null, 'pending', { importing: true }),
  ],
});
projects.push({
  id: 'p_deskset2', title: 'Desk Set', source: 'library', source_id: null, source_url: '', created_at: now() - 86400 * 4, updated_at: now() - 86400,
  notes: '', description: '', items: [item(1, 'Hex Bit Holder', 'm_bitbox02', 'done'), item(2, 'Potentiometer Knob', 'm_knob0003', 'pending', { quantity: 4 })],
});

const CATALOG = [
  ['printables', '214337', 'Planetary Gearbox 4:1 (NEMA17)', 'kinematic_lab', 2140, 18700],
  ['thingiverse', '4821775', 'Parametric Spur Gear Set', 'gearhead', 980, 25400],
  ['printables', '532110', 'Cable Chain — Snap Links', 'drag_chain_co', 3120, 40100],
  ['myminifactory', '88112', 'Articulated Robot Arm', 'servoworks', 1560, 9100],
  ['thingiverse', '2210933', 'Hex Bit Holder (wall)', 'toolwall', 450, 12000],
  ['printables', '120044', 'Calibration Cube XYZ', 'iDig3D', 9900, 190000],
  ['printables', '774201', 'Desk Headphone Hook', 'minimal_mounts', 760, 8800],
  ['myminifactory', '56021', 'Iron Repulsor Gauntlet Cosplay', 'stark_fan', 4410, 33000],
  ['thingiverse', '3011209', 'Fan Duct 5015 Blower', 'coolprint', 1220, 23000],
  ['printables', '640880', 'Potentiometer Knob Pack', 'knobbly', 310, 5600],
];

function searchHits(q, source, limit) {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  let hits = CATALOG.map(([src, id, title, author, likes, downloads], i) => ({
    source: src, id, title, author, likes, downloads, license: i % 3 ? 'CC-BY 4.0' : 'CC-BY-NC 4.0',
    thumbnail: `/mock/thumb/${i}.jpg`, url: `https://example.invalid/${src}/${id}`,
    summary: `${title} — community favourite with ${downloads.toLocaleString('en')} downloads.`,
    _score: words.reduce((s, w) => s + (title.toLowerCase().includes(w) ? 2 : 0), 0),
  }));
  if (source && source !== 'all') hits = hits.filter((h) => h.source === source);
  hits.sort((a, b) => b._score - a._score || b.downloads - a.downloads);
  return hits.slice(0, Number(limit) || 20).map(({ _score, ...h }) => h);
}

// ------------------------------------------------------------------ printer + jobs
const printer = {
  connected: true, backend: 'simulator', state: 'idle', message: 'Simulator ready',
  temps: { hotend: { actual: 24.1, target: 0 }, bed: { actual: 23.6, target: 0 } },
  position: { x: 0, y: 0, z: 0, e: 0 }, fan_percent: 0, speed_percent: 100, flow_percent: 100, bed: BED, job: null,
};
let job = null;
const jobHistory = [];
const PRINT_SECONDS = 600; // simulated print duration at --speed 1

function startJob(gcode_id, { progress = 0, heated = false } = {}) {
  const g = gcodes.get(gcode_id);
  job = {
    id: rid('j'), gcode_id, name: g.meta.name, state: heated ? 'printing' : 'starting', progress, line: 0,
    line_count: g.meta.line_count, layer: 0, layer_count: g.meta.layer_count, z: 0,
    elapsed_s: progress * PRINT_SECONDS, remaining_s: null, started_at: now() - progress * PRINT_SECONDS,
    finished_at: null, paused_reason: null, filament_used_mm: 0,
  };
  printer.temps.hotend.target = 210; printer.temps.bed.target = 60;
  if (heated) { printer.temps.hotend.actual = 209.6; printer.temps.bed.actual = 59.8; printer.fan_percent = 100; }
  printer.state = heated ? 'printing' : 'heating';
  printer.message = heated ? 'Printing' : 'Heating hotend and bed';
  updateJobDerived();
  publish('job.update', job);
}

function layerForSeg(layers, seg) {
  let lo = 0, hi = layers.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (layers[mid].seg_start <= seg) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function updateJobDerived() {
  if (!job) return;
  const g = gcodes.get(job.gcode_id);
  const tp = g.tp;
  const total = tp.meta.segments;
  const seg = Math.min(total - 1, Math.floor(job.progress * total));
  const L = layerForSeg(tp.layers, seg);
  const f = new Float32Array(tp.bin.buffer, tp.bin.byteOffset + seg * 28, 7);
  job.layer = L + 1;
  job.z = tp.layers[L].z;
  job.line = Math.round(job.progress * job.line_count);
  job.remaining_s = Math.max(0, Math.round((1 - job.progress) * PRINT_SECONDS * 8.6));
  job.elapsed_s = Math.round(job.progress * PRINT_SECONDS * 8.6);
  job.filament_used_mm = Math.round(g.meta.filament_mm * job.progress);
  if (job.state === 'printing') printer.position = { x: +f[3].toFixed(2), y: +f[4].toFixed(2), z: +f[5].toFixed(2), e: job.filament_used_mm };
}

function finishJob(state) {
  job.state = state;
  job.finished_at = now();
  printer.state = 'idle';
  printer.message = state === 'done' ? 'Print finished' : `Job ${state}`;
  printer.temps.hotend.target = 0; printer.temps.bed.target = 0; printer.fan_percent = 0;
  jobHistory.unshift({ ...job });
  publish('job.update', job);
  publish('job.finished', job);
  if (state === 'done') {
    const att = makeAttention({ kind: 'done', title: 'Print complete', message: `${job.name} finished. Remove the part when the bed cools below 35 °C.`,
      options: [{ action: 'ignore', label: 'Got it' }] });
    publish('attention.new', att);
  }
  job = null;
  printer.job = null;
}

let lastTick = Date.now();
let layerSeen = -1;
setInterval(() => {
  const t = Date.now();
  const dt = ((t - lastTick) / 1000) * SPEED;
  lastTick = t;
  for (const k of ['hotend', 'bed']) {
    const tt = printer.temps[k];
    const goal = tt.target > 0 ? tt.target : 23.5;
    tt.actual += (goal - tt.actual) * Math.min(1, dt * (k === 'bed' ? 0.12 : 0.3)) + (Math.random() - 0.5) * (tt.target > 0 ? 0.5 : 0.1);
    tt.actual = Math.round(tt.actual * 10) / 10;
  }
  if (job) {
    if (job.state === 'starting' && Math.abs(printer.temps.hotend.actual - 210) < 3 && Math.abs(printer.temps.bed.actual - 60) < 2) {
      job.state = 'printing'; printer.state = 'printing'; printer.message = 'Printing'; printer.fan_percent = 100;
    }
    if (job.state === 'pausing') { job.state = 'paused'; printer.state = 'paused'; printer.message = 'Paused'; }
    if (job.state === 'resuming') { job.state = 'printing'; printer.state = 'printing'; printer.message = 'Printing'; }
    if (job.state === 'cancelling') { finishJob('cancelled'); }
    else if (job.state === 'printing') {
      job.progress = Math.min(1, job.progress + (dt / PRINT_SECONDS) * (printer.speed_percent / 100));
      updateJobDerived();
      if (job.layer !== layerSeen) { layerSeen = job.layer; }
      if (job.progress >= 1) finishJob('done');
    }
    if (job) publish('job.update', job);
  }
  printer.job = job;
  publish('printer.state', printer);
}, 500);

// vision: periodic checks while printing
const vision = { enabled: true, camera_id: 'bed', interval_s: 30, pause_threshold: 0.8, warn_threshold: 0.5, last: null };
const checks = [];
function makeCheck(verdict = 'ok') {
  const conf = verdict === 'ok' ? 0.9 + Math.random() * 0.08 : verdict === 'failure' ? 0.91 : 0.62;
  const chk = {
    id: rid('v'), at: now(), job_id: job ? job.id : null, camera_id: 'bed',
    snapshot_url: `/api/snapshots/${new Date().toISOString().slice(0, 10).replace(/-/g, '')}/${Date.now()}-bed${verdict === 'failure' ? '-fail' : ''}.jpg`,
    verdict, confidence: +conf.toFixed(2),
    issues: verdict === 'ok' ? [] : verdict === 'failure'
      ? [{ kind: 'spaghetti', text: 'Loose extruded strands above the part — the print has detached or the nozzle is printing in air.' }]
      : [{ kind: 'stringing', text: 'Light stringing between the gear teeth.' }],
    summary: verdict === 'ok' ? `Layer ${job ? job.layer : '-'} looks clean: walls are even and the part is firmly on the bed.`
      : verdict === 'failure' ? 'Spaghetti detected above the part. Print paused for your decision.' : 'Minor stringing; continuing.',
    action_taken: verdict === 'failure' ? 'paused' : 'none',
  };
  checks.unshift(chk);
  vision.last = chk;
  publish('vision.check', chk);
  return chk;
}
setInterval(() => { if (job && job.state === 'printing' && vision.enabled) makeCheck(Math.random() < 0.15 ? 'warning' : 'ok'); }, 30000 / SPEED);

const attention = [];
function makeAttention({ kind = 'print_failure', title, message, options, snapshot_url = null }) {
  const att = {
    id: rid('a'), created_at: now(), kind, job_id: job ? job.id : null, title, message, snapshot_url,
    options: options || [{ action: 'resume', label: 'Resume' }, { action: 'cancel', label: 'Cancel print' }, { action: 'ignore', label: 'Ignore 10 min' }],
    status: 'open', answer: null,
  };
  attention.unshift(att);
  return att;
}

// ------------------------------------------------------------------ viewer hub
const viewer = {
  model_id: 'm_gearbx01', gcode_id: null, mode: 'hologram', explode: 0, focus_part: null, isolated: false,
  layer: null, auto_rotate: true, camera: { yaw: 35, pitch: 22, distance: 1 }, displays: [],
};
const VIEWS = { front: [0, 0], back: [180, 0], left: [-90, 0], right: [90, 0], top: [0, 89], bottom: [0, -89], iso: [45, 30] };
function applyCommand(c) {
  const a = c.args || {};
  switch (c.cmd) {
    case 'load_model': viewer.model_id = a.model_id; viewer.explode = 0; viewer.focus_part = null; viewer.isolated = false;
      if (viewer.mode === 'toolpath' || viewer.mode === 'live') viewer.mode = 'hologram'; break;
    case 'load_gcode': viewer.gcode_id = a.gcode_id; viewer.mode = 'toolpath'; viewer.layer = null; break;
    case 'live': viewer.mode = 'live'; if (job) viewer.gcode_id = job.gcode_id; break;
    case 'rotate': viewer.camera.yaw += a.yaw || 0; viewer.camera.pitch = Math.max(-89, Math.min(89, viewer.camera.pitch + (a.pitch || 0))); break;
    case 'set_view': if (VIEWS[a.preset]) [viewer.camera.yaw, viewer.camera.pitch] = VIEWS[a.preset]; break;
    case 'zoom': viewer.camera.distance = +(viewer.camera.distance / (a.factor || 1)).toFixed(3); break;
    case 'explode': viewer.explode = Math.max(0, Math.min(1, Number(a.amount) || 0)); break;
    case 'focus_part': viewer.focus_part = a.part_id; viewer.isolated = false; break;
    case 'isolate_part': viewer.focus_part = a.part_id; viewer.isolated = true; break;
    case 'show_all': viewer.focus_part = null; viewer.isolated = false; break;
    case 'layer': viewer.layer = a.index ?? null; break;
    case 'mode': viewer.mode = a.mode; break;
    case 'auto_rotate': viewer.auto_rotate = !!a.on; break;
    case 'reset': viewer.explode = 0; viewer.focus_part = null; viewer.isolated = false; viewer.layer = null;
      viewer.camera = { yaw: 35, pitch: 22, distance: 1 }; break;
    default: break;
  }
}
function command(c) {
  const cmd = { cmd: c.cmd, args: c.args || {}, target: c.target || 'all' };
  applyCommand(cmd);
  publish('viewer.command', cmd);
  return viewer;
}

// ------------------------------------------------------------------ playground
const playgroundCatalog = [
  { shape: 'surface', label: 'flat surface (wall, desk, plate)', size: [200, 200, 2] },
  { shape: 'box', label: 'box', size: [40, 40, 40] },
  { shape: 'cylinder', label: 'cylinder (magnet, boss, hole gauge)', radius: 10, height: 5 },
  { shape: 'sphere', label: 'sphere (magnet, knob)', radius: 10 },
  { shape: 'controller', label: 'game controller (fit proxy)' },
  { shape: 'model', label: 'library model used as context' },
];
const playground = { model_id: null, name: null, refs: [] };
function setPlayground(body) {
  const data = body && typeof body === 'object' ? body : {};
  if ('model_id' in data) playground.model_id = data.model_id || null;
  if ('model_transform' in data) playground.model_transform = data.model_transform;
  if (data.physics) playground.physics = data.physics;
  if ('name' in data) playground.name = data.name || null;
  if ('refs' in data) playground.refs = (data.refs || []).map((r, i) => ({ ...r, id: r.id || 'r' + (i + 1) }));
  publish('playground.state', playground);
  return playground;
}
function clearPlayground() {
  delete playground.model_transform;
  delete playground.physics;
  playground.model_id = null;
  playground.name = null;
  playground.refs = [];
  publish('playground.state', playground);
  return playground;
}

// ------------------------------------------------------------------ websocket
const clients = new Set();
function publish(type, data) {
  const frame = JSON.stringify({ type, data: data ?? {}, ts: now() });
  for (const ws of clients) if (ws.readyState === 1) ws.send(frame);
}
function snapshot() {
  return { printer: { ...printer, job }, job, viewer, vision, attention: attention.filter((a) => a.status === 'open'),
           playground: { ...playground, refs: playground.refs.map((r) => ({ ...r })) } };
}

// ------------------------------------------------------------------ http
const routes = [];
const route = (method, pattern, fn) => routes.push([method, new RegExp(`^${pattern}$`), fn]);

const send = (res, code, body, type = 'application/json') => {
  const buf = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(buf);
};
const json = (res, body, code = 200) => send(res, code, body);
const err = (res, code, detail) => send(res, code, { detail });
const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

route('GET', '/api/health', (req, res) => json(res, { ok: true, version: '0.1.0-mock' }));
route('GET', '/api/system', (req, res) => json(res, {
  version: '0.1.0-mock',
  config_summary: { printer: { backend: 'simulator', name: 'BIQU B1', port: 'auto', bed: BED }, auth: !!TOKEN },
  capabilities: { slicer: true, openscad: true, ffmpeg: true, ai: true, cameras: ['bed'] },
}));

route('GET', '/api/printer', (req, res) => json(res, { ...printer, job }));
route('POST', '/api/printer/connect', (req, res) => {
  printer.connected = true; printer.state = 'connecting'; printer.message = 'Connecting…';
  setTimeout(() => { printer.state = 'idle'; printer.message = 'Simulator ready'; }, 1200);
  json(res, printer);
});
route('POST', '/api/printer/disconnect', (req, res) => {
  printer.connected = false; printer.state = 'offline'; printer.message = 'Disconnected'; json(res, printer);
});
route('POST', '/api/printer/gcode', (req, res, body) => {
  if (!printer.connected) return err(res, 409, 'printer offline');
  const lines = body.lines || [];
  if (job && !lines.every((l) => /^(M104|M140|M106|M107|M220|M221|M290)\b/i.test(l.trim()))) return err(res, 409, 'refused while printing');
  json(res, { ok: true, sent: lines.length });
});
route('POST', '/api/printer/home', (req, res, body) => {
  if (job) return err(res, 409, 'busy');
  for (const a of String(body.axes || 'XYZ').toLowerCase()) if ('xyz'.includes(a)) printer.position[a] = 0;
  json(res, { ok: true });
});
route('POST', '/api/printer/jog', (req, res, body) => {
  if (job) return err(res, 409, 'busy');
  for (const a of ['x', 'y', 'z']) if (body[a]) printer.position[a] = Math.max(0, Math.min(BED[a], +(printer.position[a] + Number(body[a])).toFixed(2)));
  json(res, { ok: true, position: printer.position });
});
route('POST', '/api/printer/temperature', (req, res, body) => {
  if (body.hotend != null) printer.temps.hotend.target = Number(body.hotend);
  if (body.bed != null) printer.temps.bed.target = Number(body.bed);
  if (!job) printer.state = printer.temps.hotend.target > 0 || printer.temps.bed.target > 0 ? 'heating' : 'idle';
  json(res, { ok: true });
});
route('POST', '/api/printer/fan', (req, res, body) => { printer.fan_percent = Number(body.percent) || 0; json(res, { ok: true }); });
route('POST', '/api/printer/speed', (req, res, body) => { printer.speed_percent = Number(body.percent) || 100; json(res, { ok: true }); });
route('POST', '/api/printer/flow', (req, res, body) => { printer.flow_percent = Number(body.percent) || 100; json(res, { ok: true }); });
route('POST', '/api/printer/babystep', (req, res) => json(res, { ok: true }));
route('POST', '/api/printer/emergency_stop', (req, res) => {
  if (job) { job.state = 'failed'; finishJob('failed'); }
  printer.state = 'error'; printer.connected = false; printer.message = 'Emergency stop (M112) — reconnect required';
  publish('notice', { level: 'error', text: 'Emergency stop sent. Reconnect the printer to continue.' });
  json(res, { ok: true });
});
route('POST', '/api/jobs', (req, res, body) => {
  if (job || printer.state !== 'idle') return err(res, 409, `printer is ${printer.state}`);
  if (!gcodes.has(body.gcode_id)) return err(res, 404, 'unknown gcode');
  startJob(body.gcode_id);
  json(res, job);
});
route('GET', '/api/jobs/current', (req, res) => json(res, job));
route('GET', '/api/jobs', (req, res) => json(res, jobHistory));
route('POST', '/api/jobs/current/pause', (req, res, body) => {
  if (!job) return err(res, 409, 'no job');
  job.state = 'pausing'; job.paused_reason = body.reason || 'user'; printer.state = 'pausing'; publish('job.update', job); json(res, job);
});
route('POST', '/api/jobs/current/resume', (req, res) => {
  if (!job) return err(res, 409, 'no job');
  job.state = 'resuming'; job.paused_reason = null; publish('job.update', job); json(res, job);
});
route('POST', '/api/jobs/current/cancel', (req, res) => {
  if (!job) return err(res, 409, 'no job');
  job.state = 'cancelling'; printer.state = 'cancelling'; publish('job.update', job); json(res, job);
});

// models
route('GET', '/api/models/search', (req, res, body, q) => json(res, searchHits(q.get('q'), q.get('source'), q.get('limit'))));
route('GET', '/api/models/search/([^/]+)/([^/]+)', (req, res, body, q, m) => {
  const hit = searchHits('', 'all', 50).find((h) => h.source === m[1] && h.id === m[2]);
  if (!hit) return err(res, 404, 'not found');
  json(res, { ...hit, description: `${hit.summary} Includes printing instructions and assembly notes.`,
    files: [{ index: 0, name: 'main_body.stl', size: 2_340_112 }, { index: 1, name: 'all_parts.3mf', size: 4_100_870 }, { index: 2, name: 'variant_small.stl', size: 1_210_000 }],
    images: [hit.thumbnail] });
});
route('POST', '/api/models/import', async (req, res, body) => {
  await sleep(900);
  const hit = body.url ? null : searchHits('', 'all', 50).find((h) => h.source === body.source && h.id === body.id);
  const title = hit ? hit.title : decodeURIComponent(String(body.url || 'Imported model').split('/').pop() || 'Imported model');
  const asset = /gear|robot|gauntlet/i.test(title) ? ASSETS.gearbox : /knob/i.test(title) ? ASSETS.knob : ASSETS.bitholder;
  const m = addModel({ title, source: hit ? hit.source : 'url', asset, author: hit ? hit.author : 'unknown', source_url: hit ? hit.url : body.url || '' });
  publish('model.updated', publicModel(m));
  json(res, publicModel(m));
});
route('POST', '/api/models/upload', async (req, res, body, q, mm, raw) => {
  const name = (/filename="([^"]+)"/.exec(raw.toString('latin1')) || [])[1] || 'upload.stl';
  const m = addModel({ title: name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '), source: 'upload', asset: ASSETS.bitholder, author: 'you', license: 'private' });
  m.files = [{ name, kind: name.toLowerCase().endsWith('.3mf') ? '3mf' : 'stl' }];
  publish('model.updated', publicModel(m));
  json(res, publicModel(m));
});
route('POST', '/api/models/generate', async (req, res, body) => {
  await sleep(2500);
  const prompt = String(body.prompt || 'a part');
  const m = addModel({ title: prompt.slice(0, 48).replace(/^./, (c) => c.toUpperCase()), source: 'generated', asset: ASSETS.knob,
    author: 'forge', license: 'CC0', description: `Generated from: "${prompt}"` });
  m.files.push({ name: 'model.scad', kind: 'scad' });
  publish('model.updated', publicModel(m));
  json(res, publicModel(m));
});
route('GET', '/api/models', (req, res) => json(res, [...models.values()].map(publicModel).sort((a, b) => b.created_at - a.created_at)));
route('GET', '/api/models/([^/]+)', (req, res, body, q, m) => {
  const mo = models.get(m[1]);
  return mo ? json(res, publicModel(mo)) : err(res, 404, 'unknown model');
});
route('DELETE', '/api/models/([^/]+)', (req, res, body, q, m) => { models.delete(m[1]); json(res, { ok: true }); });
route('GET', '/api/models/([^/]+)/glb', (req, res, body, q, m) => {
  const mo = models.get(m[1]);
  if (!mo) return err(res, 404, 'unknown model');
  send(res, 200, mo._asset.glb, 'model/gltf-binary');
});
route('GET', '/api/models/([^/]+)/thumb.png', (req, res, body, q, m) => {
  const idx = [...models.keys()].indexOf(m[1]);
  send(res, 200, thumbJpeg(Math.max(0, idx) * 3 + 1), 'image/jpeg');
});
route('POST', '/api/models/([^/]+)/transform', async (req, res, body, q, m) => {
  const mo = models.get(m[1]);
  if (!mo) return err(res, 404, 'unknown model');
  await sleep(500);
  const summaries = [];
  for (const op of body.ops || []) {
    if (op.op === 'scale') {
      if (op.factor) mo._scale *= op.factor;
      else if (op.size_mm) {
        const [k, v] = Object.entries(op.size_mm).find(([, val]) => val) || [];
        if (k) mo._scale = v / mo._asset.bbox[k];
      }
    }
    summaries.push(Object.entries(op).map(([k, v]) => (k === 'op' ? v : `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)).join(' '));
  }
  mo._history.push({ scale: mo._scale });
  mo.version += 1;
  mo.versions.push({ n: mo.version, op_summary: summaries.join('; '), created_at: now() });
  mo.analysis = analysisFor(mo._asset, mo._scale);
  publish('model.updated', publicModel(mo));
  json(res, publicModel(mo));
});
route('POST', '/api/models/([^/]+)/undo', (req, res, body, q, m) => {
  const mo = models.get(m[1]);
  if (!mo) return err(res, 404, 'unknown model');
  if (mo.versions.length > 1) {
    mo.versions.pop();
    mo._history.pop();
    mo._scale = mo._history.length ? mo._history[mo._history.length - 1].scale : 1;
    mo.version = mo.versions[mo.versions.length - 1].n;
    mo.analysis = analysisFor(mo._asset, mo._scale);
  }
  publish('model.updated', publicModel(mo));
  json(res, publicModel(mo));
});
route('GET', '/api/models/([^/]+)/analysis', (req, res, body, q, m) => {
  const mo = models.get(m[1]);
  return mo ? json(res, mo.analysis) : err(res, 404, 'unknown model');
});
route('POST', '/api/models/([^/]+)/parts/explain', (req, res, body, q, m) => {
  const mo = models.get(m[1]);
  if (!mo) return err(res, 404, 'unknown model');
  setTimeout(() => publish('model.parts', { model_id: mo.id, parts: mo.parts }), 1500);
  send(res, 202, { ok: true });
});
route('POST', '/api/models/([^/]+)/slice', async (req, res, body, q, m) => {
  const mo = models.get(m[1]);
  if (!mo) return err(res, 404, 'unknown model');
  if (body.parts && (!body.parts.length || body.parts.some((id) => !mo.parts.some((p) => p.id === id)))) return err(res, 422, 'parts must name parts of the model');
  const run = async () => {
    const steps = ['Loading mesh', 'Slicing layers', 'Generating perimeters', 'Generating infill', 'Generating G-code', 'Analysing toolpath'];
    for (let i = 0; i <= 10; i++) {
      publish('slice.progress', { model_id: mo.id, progress: i / 10, message: steps[Math.min(steps.length - 1, Math.floor(i / 2))] });
      await sleep(350);
    }
    const o = body.overrides || {};
    const meta = addGcode({ name: `${mo.title.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${o.layer_height || 0.2}mm.gcode`, model_id: mo.id,
      settings: { layer_height: o.layer_height || 0.2, infill: `${o.infill_percent ?? 20}%`, supports: !!o.supports, brim: !!o.brim,
        nozzle_temp: o.nozzle_temp || 210, bed_temp: o.bed_temp || 60, ...(body.parts ? { parts: body.parts } : {}) } });
    publish('slice.done', meta);
    return meta;
  };
  if (q.get('wait') === '1') return json(res, await run());
  run();
  send(res, 202, { ok: true });
});
route('GET', '/api/profiles', (req, res) => json(res, [
  { id: 'biqu-b1', name: 'BIQU B1 · 0.20 mm PLA', printer: 'BIQU B1', kind: 'print' },
  { id: 'biqu-b1-fine', name: 'BIQU B1 · 0.12 mm detail PLA', printer: 'BIQU B1', kind: 'print' },
  { id: 'biqu-b1-petg', name: 'BIQU B1 · 0.20 mm PETG', printer: 'BIQU B1', kind: 'print' },
]));

// gcode
route('GET', '/api/gcode', (req, res) => json(res, [...gcodes.values()].map((g) => g.meta).sort((a, b) => b.created_at - a.created_at)));
route('POST', '/api/gcode/upload', async (req, res, body, q, mm, raw) => {
  const name = (/filename="([^"]+)"/.exec(raw.toString('latin1')) || [])[1] || 'upload.gcode';
  json(res, addGcode({ name }));
});
route('GET', '/api/gcode/([^/]+)', (req, res, body, q, m) => {
  const g = gcodes.get(m[1]);
  return g ? json(res, g.meta) : err(res, 404, 'unknown gcode');
});
route('DELETE', '/api/gcode/([^/]+)', (req, res, body, q, m) => { gcodes.delete(m[1]); json(res, { ok: true }); });
route('GET', '/api/gcode/([^/]+)/file', (req, res) => send(res, 200, '; mock gcode\nG28\n', 'text/plain'));
route('GET', '/api/gcode/([^/]+)/layers', (req, res, body, q, m) => {
  const g = gcodes.get(m[1]);
  return g ? json(res, g.tp.layers) : err(res, 404, 'unknown gcode');
});
route('GET', '/api/gcode/([^/]+)/toolpath.bin', (req, res, body, q, m) => {
  const g = gcodes.get(m[1]);
  return g ? send(res, 200, g.tp.bin, 'application/octet-stream') : err(res, 404, 'unknown gcode');
});

// vision
route('GET', '/api/vision/cameras', (req, res) => json(res, [{ id: 'bed', name: 'Bed camera', kind: 'simulator' }]));
route('GET', '/api/vision/cameras/([^/]+)/snapshot.jpg', (req, res) => send(res, 200, liveFrame(), 'image/jpeg'));
route('GET', '/api/vision/cameras/([^/]+)/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store', Connection: 'close' });
  const tick = () => {
    const img = liveFrame();
    res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${img.length}\r\n\r\n`);
    res.write(img);
    res.write('\r\n');
  };
  tick();
  const iv = setInterval(tick, 400);
  req.on('close', () => clearInterval(iv));
});
route('GET', '/api/vision/status', (req, res) => json(res, vision));
route('PUT', '/api/vision/settings', (req, res, body) => { Object.assign(vision, body); json(res, vision); });
route('POST', '/api/vision/check', (req, res) => json(res, makeCheck('ok')));
route('GET', '/api/vision/checks', (req, res, body, q) => json(res, checks.filter((c) => !q.get('job_id') || c.job_id === q.get('job_id'))));
route('GET', '/api/snapshots/(.+)', (req, res, body, q, m) =>
  send(res, 200, Buffer.from(cameraFrame({ t: 3, progress: 0.42, failure: m[1].includes('fail'), seed: 11 })), 'image/jpeg'));
route('GET', '/api/attention', (req, res) => json(res, attention));
route('POST', '/api/attention/([^/]+)/answer', (req, res, body, q, m) => {
  const att = attention.find((a) => a.id === m[1]);
  if (!att) return err(res, 404, 'unknown attention');
  att.status = 'answered';
  att.answer = { action: body.action, note: body.note || '', by: body.by || 'hud', at: now() };
  if (job && (body.action === 'resume' || body.action === 'ignore') && job.state === 'paused') { job.state = 'resuming'; job.paused_reason = null; }
  if (job && body.action === 'cancel') { job.state = 'cancelling'; printer.state = 'cancelling'; }
  publish('attention.answered', att);
  json(res, att);
});
route('GET', '/api/timelapse/(.+)', (req, res) => err(res, 404, 'no timelapse in the mock'));

// viewer
route('GET', '/api/projects', (req, res) => json(res, [...projects].sort((a, b) => b.updated_at - a.updated_at).map(projectView)));
route('GET', '/api/projects/([^/]+)', (req, res, body, q, m) => {
  const pr = projects.find((x) => x.id === m[1]);
  return pr ? json(res, projectView(pr)) : err(res, 404, `project ${m[1]} not found`);
});
route('PATCH', '/api/projects/([^/]+)/items/(\\d+)', (req, res, body, q, m) => {
  const pr = projects.find((x) => x.id === m[1]);
  const it = pr?.items.find((x) => x.n === Number(m[2]));
  if (!it) return err(res, 404, 'no such project item');
  for (const k of ['status', 'quantity', 'note', 'done_count']) if (body[k] !== undefined) it[k] = body[k];
  if (body.status === 'done') it.done_count = Math.max(it.done_count, it.quantity);
  pr.updated_at = now();
  const view = projectView(pr);
  publish('project.updated', view);
  json(res, view);
});
route('POST', '/api/projects', (req, res, body) => {
  const ids = Array.isArray(body.model_ids) ? body.model_ids.filter((id) => models.has(id)) : [];
  if (!ids.length) return err(res, 422, 'the mock only makes projects from model_ids');
  const pr = { id: rid('p'), title: body.title || models.get(ids[0]).title, source: 'library', source_id: null, source_url: '',
    created_at: now(), updated_at: now(), notes: body.notes || '', description: '',
    items: ids.map((id, k) => item(k + 1, models.get(id).title, id, 'pending')) };
  projects.push(pr);
  const view = projectView(pr);
  publish('project.updated', view);
  json(res, view);
});
route('DELETE', '/api/projects/([^/]+)', (req, res, body, q, m) => {
  const k = projects.findIndex((x) => x.id === m[1]);
  if (k >= 0) projects.splice(k, 1);
  publish('project.updated', { id: m[1], deleted: true });
  json(res, { ok: true });
});

route('GET', '/api/viewer/state', (req, res) => json(res, viewer));
route('POST', '/api/viewer/command', (req, res, body) => json(res, command(body)));
route('GET', '/api/viewer/displays', (req, res) => json(res, viewer.displays));

let focus = null;
let captureResponse;
route('POST', '/api/playground/remove', (req, res, body) => {
  if (!playground.refs.some((r) => r.id === body.ref_id)) return json(res, { detail: 'Choose an existing reference ID' }, 404);
  json(res, setPlayground({ refs: playground.refs.filter((r) => r.id !== body.ref_id) }));
});
route('POST', '/api/playground/contact', (req, res, body) => json(res, { ref_id: body.ref_id, pairs: playground.refs
  .filter((r) => r.id !== body.ref_id).map((r) => ({ id: r.id, state: 'separated', gap_mm: 12.5, intersection_mm3: 0 })), scene: playground }));
route('POST', '/api/playground/focus', (req,res,body) => { focus = body; json(res,{}); });
route('POST', '/api/playground/capture', (req,res,body) => {
  captureResponse = res;
  publish('playground.capture', { ...body, key:'test' });
});
route('POST', '/api/playground/capture/test', (req,res,body) => {
  json(captureResponse, {scene:playground, ...body});
  json(res,{accepted:true});
});
route('GET', '/api/playground', (req, res) => json(res, { focus, scene: { ...playground, refs: playground.refs.map((r) => ({ ...r })) }, catalog: playgroundCatalog }));
route('PUT', '/api/playground', (req, res, body) => json(res, setPlayground(body)));
route('DELETE', '/api/playground', (req, res) => json(res, clearPlayground()));

// mock-only triggers
route('GET', '/mock/thumb/(\\d+)\\.jpg', (req, res, body, q, m) => send(res, 200, thumbJpeg(Number(m[1])), 'image/jpeg'));
route('POST', '/mock/attention', (req, res, body) => {
  if (job && job.state === 'printing') { job.state = 'paused'; job.paused_reason = 'vision: spaghetti'; printer.state = 'paused'; printer.message = 'Paused by vision'; }
  const chk = makeCheck('failure');
  const att = makeAttention({
    kind: body.kind || 'print_failure', title: body.title || 'Possible print failure',
    message: body.message || `Spaghetti detected at layer ${job ? job.layer : '?'} (confidence ${Math.round(chk.confidence * 100)}%). The print is paused, hotend held at temperature.`,
    snapshot_url: chk.snapshot_url,
  });
  publish('attention.new', att);
  json(res, att);
});
route('POST', '/mock/project', (req, res, body) => {
  const pr = projects[0];
  const it = pr.items.find((x) => x.n === Number(body.n || 3));
  if (!it) return err(res, 404, 'no such item');
  it.status = body.status || 'done';
  if (it.status === 'done') it.done_count = it.quantity;
  pr.updated_at = now();
  publish('project.updated', projectView(pr));
  json(res, projectView(pr));
});
route('POST', '/mock/say', (req, res, body) => json(res, command({ cmd: 'say', args: { text: body.text || 'Hello.' } })));
route('POST', '/mock/notice', (req, res, body) => { publish('notice', { level: body.level || 'info', text: body.text || 'Notice' }); json(res, { ok: true }); });
route('POST', '/mock/scenario', (req, res, body) => { setScenario(body.name || 'idle'); json(res, { ok: true, scenario }); });
route('GET', '/mock', (req, res) => json(res, {
  triggers: ['POST /mock/attention {kind?,title?,message?}', 'POST /mock/project {status?, n?} (project item update)', 'POST /mock/say {text}', 'POST /mock/notice {level,text}', 'POST /mock/scenario {name: idle|printing}'],
}));

function setScenario(name) {
  scenario = name;
  if (job) { jobHistory.unshift({ ...job, state: 'cancelled' }); job = null; }
  printer.state = 'idle'; printer.message = 'Simulator ready';
  printer.temps.hotend.target = 0; printer.temps.bed.target = 0; printer.fan_percent = 0;
  if (name === 'printing') {
    startJob('g_spurgear1', { progress: 0.38, heated: true });
    makeCheck('ok');
  }
}
setScenario(scenario);

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.wasm': 'application/wasm',
  '.task': 'application/octet-stream', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function authorized(req, q) {
  if (!TOKEN) return true;
  return req.headers.authorization === `Bearer ${TOKEN}` || q.get('token') === TOKEN;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/api/') && p !== '/api/health' && !authorized(req, u.searchParams)) return err(res, 401, 'unauthorized');
  for (const [method, re, fn] of routes) {
    if (method !== req.method) continue;
    const m = re.exec(p);
    if (!m) continue;
    const raw = await readBody(req);
    let body = {};
    if (raw.length && (req.headers['content-type'] || '').includes('json')) {
      try { body = JSON.parse(raw.toString()); } catch { return err(res, 400, 'bad json'); }
    }
    try { return await fn(req, res, body, u.searchParams, m, raw); } catch (e) { console.error(e); return err(res, 500, String(e)); }
  }
  if (p.startsWith('/api/') || p.startsWith('/mock')) return err(res, 404, `no mock route for ${req.method} ${p}`);
  if (!STATIC) return err(res, 404, 'static serving off (use --static)');
  let file = path.join(STATIC, decodeURIComponent(p));
  if (!file.startsWith(STATIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(STATIC, 'index.html');
  fs.readFile(file, (e, data) => (e ? err(res, 404, 'not built — run npm run build') : send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream')));
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/api/ws' || !authorized(req, u.searchParams)) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const display = { id: rid('d'), kind: 'unknown', since: now() };
    clients.add(ws);
    viewer.displays.push(display);
    ws.send(JSON.stringify({ type: 'hello', data: snapshot(), ts: now() }));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'hello') { display.kind = String(msg.display || 'unknown'); publish('viewer.state', viewer); }
      if (msg.type === 'viewer.command' && msg.data) command(msg.data);
      if (msg.type === 'playground.set') setPlayground(msg.data);
    });
    ws.on('close', () => {
      clients.delete(ws);
      viewer.displays = viewer.displays.filter((d) => d !== display);
      publish('viewer.state', viewer);
    });
  });
});

server.listen(PORT, () => {
  console.log(`forge mock on http://localhost:${PORT} (scenario=${scenario}${STATIC ? ', serving ' + STATIC : ''}${TOKEN ? ', token required' : ''})`);
});
