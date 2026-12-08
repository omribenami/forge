// HUD chrome: top bar, view controls, readouts, captions (`say`), remote-command feed, toasts,
// kiosk/projector status line and the loading indicator.
import { env } from '../env';
import { store, type ShareMode } from '../store';
import type { Commander } from '../commands';
import type { ViewerCommand, ViewerMode } from '../types';
import type { Viewer } from '../viewer/viewer';
import { PRESET_KEYS } from '../viewer/rig';
import { clear, fmtDuration, h, pad } from '../util';
import { ICONS } from './widgets';
import type { Shell } from './shell';

const MODE_LABELS: [ViewerMode, string][] = [
  ['hologram', 'HOLO'], ['solid', 'SOLID'], ['xray', 'X-RAY'], ['wireframe', 'WIRE'], ['toolpath', 'PATH'], ['live', 'LIVE'],
];
const VIEW_LABELS: Record<string, string> = { front: 'FRT', back: 'BCK', left: 'LFT', right: 'RGT', top: 'TOP', bottom: 'BTM', iso: 'ISO' };

export const STATE_CLASS: Record<string, string> = {
  offline: 'off', connecting: 'warn', idle: 'ok', heating: 'warn', printing: 'live', pausing: 'warn', paused: 'warn',
  cancelling: 'warn', error: 'bad',
};

// ------------------------------------------------------------------ top bar

export function buildTopbar(shell: Shell, viewer: Viewer, cmd: Commander, onShare: (m: ShareMode) => void): void {
  const linkEl = h('span', { class: 'st link' }, h('i'), h('b', null, 'LINK'));
  const printerEl = h('span', { class: 'st printer' });
  const displaysEl = h('span', { class: 'st displays', title: 'Displays connected' });
  const kindEl = h('span', { class: 'st kind' }, env.displayName.toUpperCase());
  const shareBtn = h('button', { class: 'btn ghost share', type: 'button' });
  const clock = h('span', { class: 'clock' });
  const titleMain = h('span', { class: 't-main' }, 'AWAITING MODEL');
  const titleSub = h('span', { class: 't-sub' }, 'FORGE WORKSHOP');
  shell.topbar.append(
    h('div', { class: 'brand', html: `${ICONS.logo}<div><b>FORGE</b><small>FABRICATION&nbsp;·&nbsp;WORKSHOP</small></div>` }),
    h('div', { class: 'title' }, titleMain, titleSub),
    h('div', { class: 'status' }, linkEl, printerEl, displaysEl, kindEl, shareBtn, clock),
  );

  const order: ShareMode[] = ['follow', 'lead', 'solo'];
  const tips: Record<ShareMode, string> = {
    follow: 'FOLLOW: this display obeys the assistant and lead displays',
    lead: 'LEAD: your moves here are mirrored on every display',
    solo: 'SOLO: ignore remote view commands',
  };
  shareBtn.addEventListener('click', () => onShare(order[(order.indexOf(store.share.value) + 1) % order.length]));
  store.share.on((m) => {
    shareBtn.textContent = m.toUpperCase();
    shareBtn.title = tips[m];
    shareBtn.classList.toggle('on', m === 'lead');
    shareBtn.classList.toggle('warn', m === 'solo');
  });
  store.link.on((s) => {
    linkEl.className = `st link ${s}`;
    linkEl.querySelector('b')!.textContent = s === 'online' ? 'LINK' : s === 'connecting' ? 'LINKING' : 'NO LINK';
  });
  const renderPrinter = () => {
    const p = store.printer.value, j = store.job.value;
    if (!p) { printerEl.textContent = 'PRINTER --'; printerEl.className = 'st printer off'; return; }
    const pct = j && ['printing', 'paused', 'pausing', 'resuming', 'starting'].includes(j.state) ? ` ${Math.round(j.progress * 100)}%` : '';
    printerEl.textContent = `${p.state.toUpperCase()}${pct}`;
    printerEl.className = `st printer ${STATE_CLASS[p.state] || ''}`;
  };
  store.printer.on(renderPrinter);
  store.job.on(renderPrinter);
  store.displays.on((d) => { displaysEl.textContent = `⧉ ${d.length || 1}`; });
  const renderTitle = () => {
    const v = store.view.value, m = store.model.value, g = store.gcode.value;
    const path = (v.mode === 'toolpath' || v.mode === 'live') && g;
    if (path && g) {
      titleMain.textContent = g.name.replace(/\.gcode$/i, '').replace(/[_-]+/g, ' ').toUpperCase();
      titleSub.textContent = `TOOLPATH · ${g.layer_count ?? '--'} LAYERS · ${g.slicer || 'SLICER'}${v.mode === 'live' ? ' · LIVE' : ''}`;
    } else if (m) {
      titleMain.textContent = m.title.toUpperCase();
      titleSub.textContent = `V${m.version} · ${(m.parts || []).length || 1} PART${(m.parts || []).length === 1 ? '' : 'S'} · ${m.source.toUpperCase()}`;
    } else {
      titleMain.textContent = 'AWAITING MODEL';
      titleSub.textContent = 'FORGE WORKSHOP';
    }
  };
  store.model.on(renderTitle);
  store.gcode.on(renderTitle);
  store.view.on(renderTitle);
  const tick = () => {
    const d = new Date();
    clock.textContent = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  tick();
  setInterval(tick, 1000);
  void viewer;
  void cmd;
}

// ------------------------------------------------------------------ view bar

export function buildViewbar(shell: Shell, viewer: Viewer, cmd: Commander, extra: { gestures?: () => void } = {}): void {
  const el = shell.viewbar;
  const modeBtns = MODE_LABELS.map(([m, label]) =>
    h('button', { class: 'seg', type: 'button', dataset: { mode: m }, onclick: () => cmd.act('mode', { mode: m }) }, label));
  const viewBtns = PRESET_KEYS.map((k, i) =>
    h('button', { class: 'seg view', type: 'button', title: `${k} view (${i + 1})`, onclick: () => cmd.act('set_view', { preset: k }) }, VIEW_LABELS[k]));
  const explode = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: '0', class: 'slider' });
  const explodeVal = h('b', null, '0%');
  explode.addEventListener('input', () => { viewer.setExplode(Number(explode.value)); });
  explode.addEventListener('change', () => cmd.act('explode', { amount: Number(explode.value) }));
  const layer = h('input', { type: 'range', min: '0', max: '1', step: '1', value: '0', class: 'slider' });
  const layerLbl = h('span', null, 'LAYER');
  const layerVal = h('b', null, '--');
  layer.addEventListener('input', () => {
    const v = store.view.value;
    if (v.hasToolpath && (v.mode === 'toolpath' || v.mode === 'live' || !v.hasModel)) cmd.act('layer', { index: Number(layer.value) });
    else cmd.act('layer', { fraction: Number(layer.value) / 100 });
  });
  const toggle = (icon: string, label: string, title: string, fn: () => void) =>
    h('button', { class: 'tog', type: 'button', title, onclick: fn }, h('i', null, icon), h('span', { class: 'lbl' }, label));
  const autoBtn = toggle('⟳', 'AUTO', 'Auto-rotate (Space)', () => cmd.act('auto_rotate', { on: !viewer.rig.autoRotate }));
  const labelBtn = toggle('◫', 'LABELS', 'Callouts + dimensions', () => cmd.act('annotate', { on: !viewer.annotate }));
  const supportBtn = toggle('⫶', 'SUPPORTS', 'Show or hide support structures (green)', () => cmd.act('supports', { on: !viewer.supports }));
  supportBtn.classList.add('supports');
  const scanBtn = toggle('▤', 'SCAN', 'Replay the scan-in', () => cmd.act('scan'));
  const resetBtn = toggle('⌖', 'RESET', 'Reset view (R)', () => cmd.act('reset'));
  const allBtn = toggle('◎', 'ALL', 'Show all parts (Esc)', () => cmd.act('show_all'));
  const handsBtn = extra.gestures ? toggle('✋', 'HANDS', 'Hand-gesture control (webcam)', extra.gestures) : null;
  if (handsBtn) handsBtn.classList.add('hands');
  const layerWrap = h('label', { class: 'sl layer' }, layerLbl, layer, layerVal);
  el.append(
    h('div', { class: 'vb-row' },
      h('div', { class: 'segs modes' }, ...modeBtns),
      h('div', { class: 'segs views' }, ...viewBtns)),
    h('div', { class: 'vb-row' },
      h('label', { class: 'sl explode' }, h('span', null, 'EXPLODE'), explode, explodeVal),
      layerWrap,
      h('div', { class: 'togs' }, autoBtn, labelBtn, supportBtn, scanBtn, allBtn, resetBtn, handsBtn)),
  );
  store.view.on((v) => {
    for (const b of modeBtns) b.classList.toggle('on', b.dataset.mode === v.mode);
    if (document.activeElement !== explode) explode.value = String(v.explode);
    explodeVal.textContent = `${Math.round(v.explode * 100)}%`;
    const pathy = v.hasToolpath && (v.mode === 'toolpath' || v.mode === 'live' || !v.hasModel);
    layerWrap.classList.toggle('off', !pathy && !v.hasModel);
    if (pathy) {
      layer.max = String(Math.max(0, v.layerCount - 1));
      if (document.activeElement !== layer) layer.value = String(v.layer ?? v.layerCount - 1);
      layerLbl.textContent = v.mode === 'live' ? 'LIVE' : 'LAYER';
      layerVal.textContent = `${(v.layer ?? 0) + 1}/${v.layerCount}`;
    } else {
      layer.max = '100';
      if (document.activeElement !== layer) layer.value = String(Math.round((v.section ?? 1) * 100));
      layerLbl.textContent = 'SECTION';
      layerVal.textContent = v.section === null ? 'OFF' : `${Math.round(v.section * 100)}%`;
    }
    autoBtn.classList.toggle('on', v.autoRotate);
    labelBtn.classList.toggle('on', v.annotate);
    supportBtn.classList.toggle('on', v.supports);
    supportBtn.style.display = v.hasToolpath ? '' : 'none';
    allBtn.classList.toggle('on', !!v.focus);
  });
}

// ------------------------------------------------------------------ readouts + frame overlays

export function buildReadout(shell: Shell, viewer: Viewer): (now: number) => void {
  const az = h('b'), el = h('b'), zm = h('b'), md = h('b'), q = h('b');
  shell.readout.append(
    h('span', null, 'AZ ', az), h('span', null, 'EL ', el), h('span', null, 'ZOOM ', zm), h('span', null, 'MODE ', md),
    h('span', { class: 'q' }, 'RENDER ', q),
  );
  const spinner = h('div', { class: 'ld-ring' }, h('i'), h('i'), h('i'));
  const ldText = h('b');
  shell.loading.append(spinner, ldText);
  store.view.on((v) => {
    shell.loading.classList.toggle('show', !!v.loading);
    ldText.textContent = v.loading || '';
  });
  let next = 0;
  return (now: number) => {
    if (now < next) return;
    next = now + 120;
    const r = viewer.rig;
    az.textContent = `${r.yawDeg.toFixed(1).padStart(5, '0')}°`;
    el.textContent = `${r.pitch >= 0 ? '+' : ''}${r.pitch.toFixed(1)}°`;
    zm.textContent = `×${r.zoomFactor.toFixed(2)}`;
    md.textContent = viewer.mode.toUpperCase();
    q.textContent = `${viewer.quality.level.name.toUpperCase()} ${Math.round(viewer.quality.fps)}FPS`;
    const f = viewer.freeRect;
    shell.readout.style.transform = `translate(${Math.round(f.x + 6)}px, ${Math.round(f.y + f.h - 22)}px)`;
    shell.loading.style.transform = `translate(${Math.round(f.x + f.w / 2)}px, ${Math.round(f.y + f.h / 2)}px)`;
  };
}

// ------------------------------------------------------------------ captions + feed + toasts

export class Caption {
  private timers: number[] = [];
  private text = h('span', { class: 'typed' });
  constructor(private el: HTMLElement) {
    el.append(h('div', { class: 'cap-head' }, h('i'), 'FORGE'), h('div', { class: 'cap-body' }, this.text, h('span', { class: 'cursor' })));
  }

  say(text: string): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.el.classList.remove('show', 'done');
    void this.el.offsetWidth;
    this.el.classList.add('show');
    this.text.textContent = '';
    const step = Math.max(8, Math.min(32, 2600 / Math.max(1, text.length)));
    let i = 0;
    const type = () => {
      i = Math.min(text.length, i + (step < 12 ? 2 : 1));
      this.text.textContent = text.slice(0, i);
      if (i < text.length) this.timers.push(window.setTimeout(type, step));
      else {
        this.el.classList.add('done');
        const hold = Math.max(env.kiosk ? 6000 : 4500, text.length * 70);
        this.timers.push(window.setTimeout(() => this.el.classList.remove('show'), hold));
      }
    };
    type();
  }
}

export class Feed {
  private timer = 0;
  constructor(private el: HTMLElement) {}

  show(c: ViewerCommand, remote: boolean): void {
    if (!remote || c.cmd === 'say') return;
    const a = c.args || {};
    const detail: Record<string, string> = {
      explode: `${Math.round((Number(a.amount) || 0) * 100)}%`,
      mode: String(a.mode || '').toUpperCase(),
      set_view: String(a.preset || '').toUpperCase(),
      rotate: [a.yaw && `YAW ${a.yaw}°`, a.pitch && `PITCH ${a.pitch}°`, a.roll && `ROLL ${a.roll}°`].filter(Boolean).join(' '),
      zoom: `×${a.factor}`,
      focus_part: String(a.part_id || ''),
      isolate_part: String(a.part_id || ''),
      highlight_part: String(a.part_id || ''),
      layer: a.index !== undefined ? `#${a.index}` : `${Math.round((Number(a.fraction) || 0) * 100)}%`,
      auto_rotate: a.on === false ? 'OFF' : 'ON',
      annotate: a.on === false ? 'OFF' : 'ON',
      supports: a.on === false ? 'HIDDEN' : 'SHOWN',
      load_model: String(a.model_id || ''),
      load_gcode: String(a.gcode_id || ''),
    };
    clear(this.el);
    this.el.append(h('i'), h('span', null, 'REMOTE'), h('b', null, `${c.cmd.replace(/_/g, ' ').toUpperCase()} ${detail[c.cmd] || ''}`.trim()));
    this.el.classList.remove('show');
    void this.el.offsetWidth;
    this.el.classList.add('show');
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.el.classList.remove('show'), 2600);
  }
}

export class Toasts {
  constructor(private el: HTMLElement) {}
  show(level: 'info' | 'warn' | 'error', text: string, ms = 5200): void {
    const t = h('div', { class: `toast ${level}` }, h('i'), h('span', null, text));
    this.el.prepend(t);
    while (this.el.children.length > 4) this.el.lastElementChild!.remove();
    requestAnimationFrame(() => t.classList.add('in'));
    setTimeout(() => { t.classList.remove('in'); setTimeout(() => t.remove(), 400); }, ms);
  }
}

// ------------------------------------------------------------------ kiosk / projector status line

export function buildKioskStatus(shell: Shell): void {
  const dot = h('i');
  const state = h('b');
  const job = h('span', { class: 'job' });
  const temps = h('span', { class: 'temps' });
  const clock = h('span', { class: 'clock' });
  const bar = h('div', { class: 'kbar' }, h('i'));
  shell.kioskStatus.append(dot, state, job, temps, clock, bar);
  const render = () => {
    const p = store.printer.value, j = store.job.value, link = store.link.value;
    const st = link !== 'online' ? 'offline' : p?.state || 'offline';
    shell.kioskStatus.className = `kiosk-status ${STATE_CLASS[st] || ''}`;
    state.textContent = link !== 'online' ? 'NO LINK' : (p?.state || '--').toUpperCase();
    const active = j && !['done', 'cancelled', 'failed'].includes(j.state);
    job.textContent = active
      ? `${j!.name.replace(/\.gcode$/i, '')} · ${Math.round(j!.progress * 100)}% · L${j!.layer}/${j!.layer_count} · ETA ${fmtDuration(j!.remaining_s)}`
      : '';
    const ht = p?.temps?.hotend, bt = p?.temps?.bed;
    temps.textContent = p ? `${Math.round(ht?.actual ?? 0)}° / ${Math.round(bt?.actual ?? 0)}°` : '';
    (bar.firstChild as HTMLElement).style.transform = `scaleX(${active ? j!.progress : 0})`;
  };
  store.printer.on(render);
  store.job.on(render);
  store.link.on(render);
  const tick = () => {
    const d = new Date();
    clock.textContent = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  tick();
  setInterval(tick, 10000);
}
