// HUD building blocks: panels, progress rings, sparklines, chips, meters.
import { h, s } from '../util';

export interface PanelRefs {
  el: HTMLElement;
  head: HTMLElement;
  body: HTMLElement;
  status: HTMLElement;
  actions: HTMLElement;
}

export function panel(key: string, index: string, title: string, cls = ''): PanelRefs {
  const status = h('span', { class: 'ps' });
  const actions = h('div', { class: 'pa' });
  const head = h('header', { class: 'ph' }, h('span', { class: 'pi' }, index), h('h3', null, title), status, actions);
  const body = h('div', { class: 'pb' });
  const el = h('section', { class: `panel ${cls}`, dataset: { panel: key } }, head, body);
  return { el, head, body, status, actions };
}

export function btn(label: string, onClick: (e: MouseEvent) => void, cls = '', title = ''): HTMLButtonElement {
  return h('button', { class: `btn ${cls}`, type: 'button', title: title || undefined, onclick: onClick }, label);
}

export function chip(text: string, cls = ''): HTMLSpanElement {
  return h('span', { class: `chip ${cls}` }, text);
}

/** Concentric progress ring (SVG). set(fraction, inner fraction?) */
export class Ring {
  readonly el: SVGSVGElement;
  private arc: SVGCircleElement;
  private inner: SVGCircleElement;
  private label: SVGTextElement;
  private sub: SVGTextElement;
  private readonly C: number;
  private readonly Ci: number;

  constructor(size = 140, cls = '') {
    const r = 44, ri = 36;
    this.C = 2 * Math.PI * r;
    this.Ci = 2 * Math.PI * ri;
    const ticks: SVGLineElement[] = [];
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2;
      const r0 = i % 5 ? 49 : 47.5;
      ticks.push(s('line', { x1: 50 + Math.cos(a) * r0, y1: 50 + Math.sin(a) * r0, x2: 50 + Math.cos(a) * 51, y2: 50 + Math.sin(a) * 51, class: 'tick' }));
    }
    this.arc = s('circle', { cx: 50, cy: 50, r, class: 'arc', 'stroke-dasharray': `0 ${this.C}`, transform: 'rotate(-90 50 50)' });
    this.inner = s('circle', { cx: 50, cy: 50, r: ri, class: 'arc inner', 'stroke-dasharray': `0 ${this.Ci}`, transform: 'rotate(-90 50 50)' });
    this.label = s('text', { x: 50, y: 52, class: 'val' }, '--');
    this.sub = s('text', { x: 50, y: 64, class: 'sub' }, '');
    this.el = s('svg', { viewBox: '0 0 100 100', width: size, height: size, class: `ring ${cls}` },
      s('g', { class: 'spin' }, ...ticks),
      s('circle', { cx: 50, cy: 50, r, class: 'track' }),
      s('circle', { cx: 50, cy: 50, r: ri, class: 'track inner' }),
      s('circle', { cx: 50, cy: 50, r: 30, class: 'core' }),
      this.arc, this.inner, this.label, this.sub,
    );
  }

  set(frac: number | null, innerFrac: number | null = null, label?: string, sub?: string): void {
    const f = frac === null || !Number.isFinite(frac) ? 0 : Math.max(0, Math.min(1, frac));
    this.arc.setAttribute('stroke-dasharray', `${f * this.C} ${this.C}`);
    const fi = innerFrac === null || !Number.isFinite(innerFrac) ? 0 : Math.max(0, Math.min(1, innerFrac));
    this.inner.setAttribute('stroke-dasharray', `${fi * this.Ci} ${this.Ci}`);
    this.label.textContent = label ?? (frac === null ? '--' : `${Math.round(f * 100)}%`);
    this.sub.textContent = sub ?? '';
  }
}

/** Canvas sparkline with a dashed target line. */
export class Spark {
  readonly el: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  constructor(private color = '#46d9ff', w = 150, hgt = 34) {
    this.el = h('canvas', { class: 'spark', width: w * 2, height: hgt * 2 });
    this.el.style.width = `${w}px`;
    this.el.style.height = `${hgt}px`;
    this.ctx = this.el.getContext('2d')!;
  }

  draw(values: number[], targets: number[]): void {
    const c = this.ctx, W = this.el.width, H = this.el.height;
    c.clearRect(0, 0, W, H);
    const pts = values.filter(Number.isFinite);
    if (pts.length < 2) return;
    const tg = targets.filter((v) => Number.isFinite(v) && v > 0);
    let lo = Math.min(...pts, ...(tg.length ? tg : [])), hi = Math.max(...pts, ...(tg.length ? tg : []));
    if (hi - lo < 10) { const m = (hi + lo) / 2; lo = m - 5; hi = m + 5; }
    const pad = 6;
    const X = (i: number) => (i / (values.length - 1)) * W;
    const Y = (v: number) => H - pad - ((v - lo) / (hi - lo)) * (H - pad * 2);
    // grid
    c.strokeStyle = 'rgba(70,217,255,0.10)';
    c.lineWidth = 1;
    for (let i = 1; i < 4; i++) { c.beginPath(); c.moveTo(0, (H / 4) * i); c.lineTo(W, (H / 4) * i); c.stroke(); }
    // target
    const last = targets[targets.length - 1];
    if (Number.isFinite(last) && last > 0) {
      c.setLineDash([6, 6]);
      c.strokeStyle = 'rgba(255,179,71,0.75)';
      c.beginPath(); c.moveTo(0, Y(last)); c.lineTo(W, Y(last)); c.stroke();
      c.setLineDash([]);
    }
    // area + line
    c.beginPath();
    let started = false;
    values.forEach((v, i) => {
      if (!Number.isFinite(v)) return;
      if (!started) { c.moveTo(X(i), Y(v)); started = true; } else c.lineTo(X(i), Y(v));
    });
    c.strokeStyle = this.color;
    c.lineWidth = 3;
    c.shadowColor = this.color;
    c.shadowBlur = 8;
    c.stroke();
    c.shadowBlur = 0;
    c.lineTo(W, H);
    c.lineTo(0, H);
    c.closePath();
    const g = c.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, hexA(this.color, 0.28));
    g.addColorStop(1, hexA(this.color, 0));
    c.fillStyle = g;
    c.fill();
    // head dot
    const lv = values[values.length - 1];
    if (Number.isFinite(lv)) {
      c.fillStyle = '#fff';
      c.beginPath(); c.arc(W - 3, Y(lv), 4, 0, Math.PI * 2); c.fill();
    }
  }
}

function hexA(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** Thin labelled bar (fan / speed / flow). */
export class Meter {
  readonly el: HTMLElement;
  private fill: HTMLElement;
  private val: HTMLElement;
  constructor(label: string, private max = 100) {
    this.fill = h('i');
    this.val = h('b', null, '--');
    this.el = h('div', { class: 'meter' }, h('span', null, label), h('div', { class: 'bar' }, this.fill), this.val);
  }
  set(v: number | null | undefined, text?: string): void {
    const f = v === null || v === undefined || !Number.isFinite(v) ? 0 : Math.max(0, Math.min(1, v / this.max));
    this.fill.style.transform = `scaleX(${f})`;
    this.val.textContent = text ?? (v === null || v === undefined ? '--' : `${Math.round(v)}%`);
  }
}

export function kv(label: string, value: string | Node, cls = ''): HTMLElement {
  return h('div', { class: `kv ${cls}` }, h('span', null, label), typeof value === 'string' ? h('b', null, value) : value);
}

export const ICONS = {
  logo: '<svg viewBox="0 0 48 48" class="logo"><path d="M24 3 42 13.5v21L24 45 6 34.5v-21z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M24 10 36 17v14l-12 7-12-7V17z" fill="none" stroke="currentColor" stroke-width="1" opacity=".5"/><circle cx="24" cy="24" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M24 14v4M24 30v4M14 24h4M30 24h4" stroke="currentColor" stroke-width="2"/></svg>',
  warn: '<svg viewBox="0 0 100 90" class="warn-icon"><path d="M50 4 96 86H4z" fill="none" stroke="currentColor" stroke-width="5" stroke-linejoin="round"/><path d="M50 30v28" stroke="currentColor" stroke-width="8" stroke-linecap="round"/><circle cx="50" cy="72" r="5" fill="currentColor"/></svg>',
  check: '<svg viewBox="0 0 100 100" class="warn-icon"><circle cx="50" cy="50" r="44" fill="none" stroke="currentColor" stroke-width="5"/><path d="M28 52l15 15 30-32" fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
