// Spec dock: the three numbers that decide a print, floating by the hologram in every layout —
// print time, material, size (with the footprint on the bed). Sliced numbers win over estimates;
// during a print the time ring becomes the time left.
import { store } from '../store';
import type { GcodeFile, JobState, Model, PrinterState } from '../types';
import { fmtNum, h, s } from '../util';
import { api } from '../net/api';

const SPOOL_G = 1000;              // a standard spool
const G_PER_M = 2.98;              // 1.75 mm PLA: about 3 g per meter
const R = 26, C = 2 * Math.PI * R; // ring gauge geometry

interface Specs {
  seconds: number | null; timeLabel: string; timeFrac: number;
  grams: number | null; meters: number | null; materialLabel: string;
  material: string; temps: string;
  size: { x: number; y: number; z: number } | null; fits: boolean | null;
  bed: { x: number; y: number; z: number };
  layers: number | null;
}

function ring(cls: string): { svg: SVGSVGElement; arc: SVGCircleElement } {
  const arc = s('circle', { class: 'arc', cx: 32, cy: 32, r: R, 'stroke-dasharray': `${C} ${C}`, 'stroke-dashoffset': `${C}` });
  const ticks = s('g', { class: 'ticks' }, ...Array.from({ length: 24 }, (_, i) =>
    s('line', { x1: 32, y1: 2, x2: 32, y2: i % 6 ? 4.5 : 7, transform: `rotate(${i * 15} 32 32)` })));
  const svg = s('svg', { class: `ring ${cls}`, viewBox: '0 0 64 64' },
    s('circle', { class: 'track', cx: 32, cy: 32, r: R }), ticks, arc);
  return { svg, arc };
}

function clock(sec: number | null): [string, string] {
  if (sec === null || !Number.isFinite(sec)) return ['--', ''];
  const m = Math.max(0, Math.round(sec / 60));
  const hh = Math.floor(m / 60), mm = m % 60;
  return hh ? [`${hh}:${String(mm).padStart(2, '0')}`, 'H:MM'] : [`${mm}`, 'MIN'];
}

/** The sliced file that belongs to the shown model, if any. */
export function slicedFor(model: Model | null): GcodeFile | null {
  const g = store.gcode.value;
  if (g && (!model || g.model_id === model.id)) return g;
  const last = store.lastSlice.value;
  if (last && model && last.model_id === model.id) return last;
  if (!model) return null;
  const mine = store.gcodes.value.filter((x) => x.model_id === model.id);
  return mine.length ? mine[mine.length - 1] : null;
}

function compute(model: Model | null, job: JobState | null, printer: PrinterState | null): Specs | null {
  const g = slicedFor(model);
  const a = model?.analysis ?? null;
  if (!g && !a) return null;
  const bed = printer?.bed ?? { x: 235, y: 235, z: 270 };
  const total = g?.est_seconds ?? (a?.est_print_minutes ? a.est_print_minutes * 60 : null);
  const live = job && g && job.gcode_id === g.id && !['done', 'cancelled', 'failed'].includes(job.state);
  let seconds = total, timeLabel = g ? 'PRINT TIME' : 'PRINT TIME · EST', timeFrac = total ? Math.min(1, total / (12 * 3600)) : 0;
  if (live) {
    seconds = job!.remaining_s ?? (total !== null ? total * (1 - job!.progress) : null);
    timeLabel = 'TIME LEFT';
    timeFrac = 1 - Math.min(1, Math.max(0, job!.progress));
  }
  const grams = g?.filament_g ?? a?.est_filament_g ?? null;
  const meters = g?.filament_mm ? g.filament_mm / 1000 : grams !== null ? grams / G_PER_M : null;
  let size: Specs['size'] = a?.bbox_mm ?? null;
  if (!size && g?.bbox) size = { x: g.bbox.max[0] - g.bbox.min[0], y: g.bbox.max[1] - g.bbox.min[1], z: g.bbox.max[2] - g.bbox.min[2] };
  const fits = a?.fits_bed ?? (size ? size.x <= bed.x && size.y <= bed.y && size.z <= bed.z : null);
  const st = (g?.settings ?? {}) as Record<string, unknown>;
  const material = String(st.filament_type || 'PLA').toUpperCase().slice(0, 8);   // PLA unless the slice says otherwise
  const nozzle = Number(st.nozzle_temp), bedT = Number(st.bed_temp);
  const temps = Number.isFinite(nozzle) && nozzle > 0 ? `${Math.round(nozzle)}°/${Math.round(bedT || 0)}°` : '';
  return {
    material, temps,
    seconds, timeLabel, timeFrac, grams, meters, materialLabel: g ? 'MATERIAL' : 'MATERIAL · EST',
    size, fits, bed, layers: g?.layer_count ?? null,
  };
}

/** Builds the dock; returns it (the shell places it by the hologram). */
export function buildSpecs(): HTMLElement {
  const time = ring('time'), mat = ring('mat');
  const tVal = h('b'), tUnit = h('small'), tLab = h('span', { class: 'lab' }), tSub = h('em');
  const mVal = h('b'), mUnit = h('small', null, 'g'), mLab = h('span', { class: 'lab' }), mSub = h('em');
  const mChip = h('i', { class: 'chip' }, 'PLA');
  const zVal = h('b'), zLab = h('span', { class: 'lab' }, 'SIZE'), zSub = h('em');
  const bedRect = s('rect', { class: 'bed', x: 2, y: 2, width: 60, height: 60, rx: 3 });
  const part = s('rect', { class: 'part', x: 32, y: 32, width: 0, height: 0, rx: 1.5 });
  const bedSvg = s('svg', { class: 'footprint', viewBox: '0 0 64 64' }, bedRect,
    s('line', { class: 'axis', x1: 32, y1: 4, x2: 32, y2: 60 }), s('line', { class: 'axis', x1: 4, y1: 32, x2: 60, y2: 32 }), part);

  const tile = (gauge: Element, lab: HTMLElement, val: HTMLElement, unit: HTMLElement | null, sub: HTMLElement, cls: string) =>
    h('div', { class: `spec ${cls}` }, h('div', { class: 'gauge' }, gauge),
      h('div', { class: 'txt' }, lab, h('div', { class: 'val' }, val, unit), sub));
  const timeTile = tile(time.svg, tLab, tVal, tUnit, tSub, 'time');
  const matTile = tile(mat.svg, mLab, mVal, mUnit, mSub, 'mat');
  matTile.querySelector('.val')!.append(mChip);
  const sizeTile = tile(bedSvg, zLab, zVal, h('small', null, 'mm'), zSub, 'size');
  const dock = h('div', { class: 'specs' }, timeTile, matTile, sizeTile);

  let shown = '';
  const render = () => {
    const sp = compute(store.model.value, store.job.value, store.printer.value);
    dock.classList.toggle('on', !!sp);
    if (!sp) return;
    const [tv, tu] = clock(sp.seconds);
    tVal.textContent = tv; tUnit.textContent = tu; tLab.textContent = sp.timeLabel;
    tSub.textContent = sp.layers ? `${sp.layers} LAYERS` : 'NOT SLICED YET';
    time.arc.setAttribute('stroke-dashoffset', String(C * (1 - sp.timeFrac)));
    mLab.textContent = sp.materialLabel;
    mChip.textContent = sp.material;
    mChip.dataset.m = sp.material;
    mVal.textContent = sp.grams !== null ? fmtNum(sp.grams, sp.grams < 100 ? 1 : 0) : '--';
    mSub.textContent = [sp.meters !== null ? `${fmtNum(sp.meters, 1)} m` : '',
      sp.grams !== null ? `${Math.max(1, Math.round((sp.grams / SPOOL_G) * 100))}% SPOOL` : '', sp.temps].filter(Boolean).join(' · ');
    mat.arc.setAttribute('stroke-dashoffset', String(C * (1 - Math.min(1, (sp.grams ?? 0) / SPOOL_G))));
    if (sp.size) {
      zVal.textContent = `${fmtNum(sp.size.x, 0)}×${fmtNum(sp.size.y, 0)}×${fmtNum(sp.size.z, 0)}`;
      const k = 56 / Math.max(sp.bed.x, sp.bed.y, sp.size.x, sp.size.y);
      const w = sp.size.x * k, hgt = sp.size.y * k;
      part.setAttribute('x', String(32 - w / 2)); part.setAttribute('y', String(32 - hgt / 2));
      part.setAttribute('width', String(w)); part.setAttribute('height', String(hgt));
      bedRect.setAttribute('width', String(sp.bed.x * k)); bedRect.setAttribute('height', String(sp.bed.y * k));
      bedRect.setAttribute('x', String(32 - (sp.bed.x * k) / 2)); bedRect.setAttribute('y', String(32 - (sp.bed.y * k) / 2));
    } else {
      zVal.textContent = '--';
    }
    sizeTile.classList.toggle('bad', sp.fits === false);
    zSub.textContent = sp.fits === false ? 'TOO BIG FOR THE BED' : sp.fits ? `FITS ${sp.bed.x}×${sp.bed.y}×${sp.bed.z}` : '';
    // a fresh model replays the reveal
    const key = `${store.model.value?.id ?? ''}|${slicedFor(store.model.value)?.id ?? ''}`;
    if (key !== shown) {
      shown = key;
      dock.classList.remove('reveal');
      void dock.offsetWidth;
      dock.classList.add('reveal');
    }
  };
  for (const sig of [store.model, store.gcode, store.lastSlice, store.gcodes, store.job] as const) {
    (sig as { on: (fn: () => void, lazy?: boolean) => void }).on(render, true);
  }
  let lastBed = '';
  store.printer.on((p) => {
    const b = p?.bed ? `${p.bed.x}x${p.bed.y}` : '';
    if (b !== lastBed) { lastBed = b; render(); }
  }, true);
  // Kiosk/projector displays have no library panel to load the sliced files: fetch them once here.
  let fetched = false;
  store.model.on((m) => {
    if (!m || fetched || store.gcodes.value.length || slicedFor(m)) return;
    fetched = true;
    api.get<GcodeFile[]>('/api/gcode').then((list) => { if (!store.gcodes.value.length) store.gcodes.set(list); }).catch(() => { fetched = false; });
  });
  render();
  return dock;
}
