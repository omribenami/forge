// Floating labels with leader lines (HTML + one SVG), positioned every frame from projected 3D anchors.
// Few labels: each floats beside its part. Many (annotate): two technical-drawing columns, no overlaps.
import * as THREE from 'three';
import { h, s } from '../util';

export interface CalloutItem {
  key: string;
  world: THREE.Vector3;
  title: string;
  sub?: string;
  tag?: string;
  kind: 'part' | 'dim' | 'marker';
  accent?: boolean;
}

interface El {
  box: HTMLDivElement;
  title: HTMLElement;
  sub: HTMLElement;
  tag: HTMLElement;
  line: SVGPolylineElement;
  dot: SVGCircleElement;
  ring: SVGCircleElement;
  w: number;
  h: number;
  text: string;
  seen: boolean;
}

export interface Rect { x: number; y: number; w: number; h: number }

const v = new THREE.Vector3();

export class Callouts {
  readonly el: HTMLDivElement;
  private svg: SVGSVGElement;
  private items = new Map<string, El>();

  constructor(parent: HTMLElement) {
    this.svg = s('svg', { class: 'callout-svg' });
    this.el = h('div', { class: 'callouts' }, this.svg);
    parent.append(this.el);
  }

  private get(item: CalloutItem): El {
    let e = this.items.get(item.key);
    if (!e) {
      const title = h('b');
      const sub = h('span', { class: 'sub' });
      const tag = h('i', { class: 'tag' });
      const box = h('div', { class: `callout ${item.kind}` }, tag, h('div', { class: 'txt' }, title, sub));
      const line = s('polyline', { class: `lead ${item.kind}` });
      const ring = s('circle', { class: 'ring', r: 7 });
      const dot = s('circle', { class: 'dot', r: 2.6 });
      this.svg.append(line, ring, dot);
      this.el.append(box);
      e = { box, title, sub, tag, line, dot, ring, w: 0, h: 0, text: '', seen: true };
      this.items.set(item.key, e);
      requestAnimationFrame(() => box.classList.add('in'));
    }
    const text = `${item.tag}|${item.title}|${item.sub}|${item.accent}`;
    if (text !== e.text) {
      e.text = text;
      e.title.textContent = item.title;
      e.sub.textContent = item.sub || '';
      e.sub.style.display = item.sub ? '' : 'none';
      e.tag.textContent = item.tag || '';
      e.tag.style.display = item.tag ? '' : 'none';
      e.box.classList.toggle('accent', !!item.accent);
      e.line.classList.toggle('accent', !!item.accent);
      e.w = e.box.offsetWidth;
      e.h = e.box.offsetHeight;
    }
    return e;
  }

  update(list: CalloutItem[], camera: THREE.Camera, canvas: Rect, free: Rect): void {
    for (const e of this.items.values()) e.seen = false;
    const cx = free.x + free.w / 2;
    const parts: { it: CalloutItem; e: El; x: number; y: number }[] = [];
    for (const it of list) {
      v.copy(it.world).project(camera);
      if (v.z > 1 || v.z < -1) continue;
      const x = canvas.x + ((v.x + 1) / 2) * canvas.w;
      const y = canvas.y + ((1 - v.y) / 2) * canvas.h;
      const e = this.get(it);
      e.seen = true;
      if (it.kind === 'part') { parts.push({ it, e, x, y }); continue; }
      if (it.kind === 'dim') {
        this.place(e, x - e.w / 2, y - e.h / 2);
        e.line.setAttribute('points', '');
        e.dot.setAttribute('r', '0');
        e.ring.setAttribute('r', '0');
        continue;
      }
      const lx = x + 26, ly = y - 34 - e.h / 2;
      this.place(e, lx, ly);
      e.line.setAttribute('points', `${x},${y} ${x + 14},${y - 22} ${lx},${ly + e.h / 2}`);
      this.dot(e, x, y);
    }
    const columns = parts.length > 3;
    if (columns) {
      const gap = 6;
      for (const side of [-1, 1]) {
        const col = parts.filter((p) => (side < 0 ? p.x < cx : p.x >= cx)).sort((a, b) => a.y - b.y);
        const top = free.y + 8, bottom = free.y + free.h - 8;
        const ys = col.map((p) => p.y - p.e.h / 2);
        for (let i = 0; i < ys.length; i++) ys[i] = Math.max(ys[i], i ? ys[i - 1] + col[i - 1].e.h + gap : top);
        for (let i = ys.length - 1; i >= 0; i--) {
          const lim = i < ys.length - 1 ? ys[i + 1] - col[i].e.h - gap : bottom - col[i].e.h;
          ys[i] = Math.min(ys[i], lim);
        }
        col.forEach((p, i) => {
          const y = ys[i];
          const lx = side < 0 ? free.x + 12 : free.x + free.w - 12 - p.e.w;
          const edge = side < 0 ? lx + p.e.w : lx;
          const mid = y + p.e.h / 2;
          const elbow = edge + side * -18;
          this.place(p.e, lx, y);
          p.e.line.setAttribute('points', `${p.x},${p.y} ${elbow + (p.x - elbow) * 0.35},${mid} ${edge},${mid}`);
          this.dot(p.e, p.x, p.y);
        });
      }
    } else {
      for (const p of parts) {
        const side = p.x < cx ? -1 : 1;
        const ly = Math.max(free.y + 8, Math.min(free.y + free.h - p.e.h - 8, p.y - 64 - p.e.h / 2));
        let lx = side < 0 ? p.x - 74 - p.e.w : p.x + 74;
        lx = Math.max(free.x + 8, Math.min(free.x + free.w - p.e.w - 8, lx));
        const edge = side < 0 ? lx + p.e.w : lx;
        const mid = ly + p.e.h / 2;
        this.place(p.e, lx, ly);
        p.e.line.setAttribute('points', `${p.x},${p.y} ${p.x + side * 28},${mid} ${edge},${mid}`);
        this.dot(p.e, p.x, p.y);
      }
    }
    for (const [k, e] of this.items) {
      if (e.seen) continue;
      e.box.remove();
      e.line.remove();
      e.dot.remove();
      e.ring.remove();
      this.items.delete(k);
    }
  }

  private place(e: El, x: number, y: number): void {
    e.box.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  private dot(e: El, x: number, y: number): void {
    e.dot.setAttribute('cx', String(x));
    e.dot.setAttribute('cy', String(y));
    e.ring.setAttribute('cx', String(x));
    e.ring.setAttribute('cy', String(y));
    if (e.dot.getAttribute('r') === '0') { e.dot.setAttribute('r', '2.6'); e.ring.setAttribute('r', '7'); }
  }

  clear(): void {
    this.update([], new THREE.Camera(), { x: 0, y: 0, w: 1, h: 1 }, { x: 0, y: 0, w: 1, h: 1 });
  }
}
