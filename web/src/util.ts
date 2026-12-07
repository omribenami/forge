// DOM + formatting helpers.
type Child = Node | string | number | null | undefined | false;
type Props = Record<string, any> | null | undefined;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  applyProps(el, props);
  append(el, children);
  return el;
}

const SVGNS = 'http://www.w3.org/2000/svg';
export function s<K extends keyof SVGElementTagNameMap>(tag: K, props?: Props, ...children: (Child | Child[])[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVGNS, tag);
  applyProps(el, props, true);
  append(el, children);
  return el;
}

function applyProps(el: Element, props: Props, svg = false): void {
  if (!props) return;
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.setAttribute('class', String(v));
    else if (k === 'style' && typeof v === 'object') Object.assign((el as HTMLElement).style, v);
    else if (k === 'dataset') Object.assign((el as HTMLElement).dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (!svg && (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected')) (el as any)[k] = v;
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'html') el.innerHTML = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
}

function append(el: Element, children: (Child | Child[])[]): void {
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** Element.append that skips null/undefined/false children. */
export function add(el: Element, ...kids: (Node | string | null | undefined | false)[]): void {
  for (const k of kids) if (k !== null && k !== undefined && k !== false) el.append(k);
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
export const damp = (dt: number, k: number) => 1 - Math.exp(-dt * k);

export function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
  sec = Math.max(0, Math.round(sec));
  const hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60;
  if (hh) return `${hh}h ${String(mm).padStart(2, '0')}m`;
  if (mm) return `${mm}m ${String(ss).padStart(2, '0')}s`;
  return `${ss}s`;
}

export function fmtNum(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '--';
  return v.toFixed(digits);
}

export function fmtBytes(n: number | undefined): string {
  if (!n) return '--';
  if (n > 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n > 1e3) return `${(n / 1e3).toFixed(0)} kB`;
  return `${n} B`;
}

export function fmtCount(n: number | undefined): string {
  if (n === undefined || n === null) return '--';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

export function toEpochMs(t: number | string | null | undefined): number | null {
  if (t === null || t === undefined || t === '') return null;
  if (typeof t === 'number') return t > 1e12 ? t : t * 1000;
  const n = Date.parse(t);
  return Number.isFinite(n) ? n : null;
}

export function ago(t: number | string | null | undefined): string {
  const ms = toEpochMs(t);
  if (ms === null) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number): (...a: A) => void {
  let t = 0;
  return (...a: A) => {
    clearTimeout(t);
    t = window.setTimeout(() => fn(...a), ms);
  };
}

export function pad(n: number, w = 2): string {
  return String(Math.max(0, Math.floor(n))).padStart(w, '0');
}

/** Shared "are you sure" pattern: first click arms the button for 3 s, second click confirms. */
export function armConfirm(btn: HTMLButtonElement, label: string, run: () => void): void {
  let armed = 0;
  const orig = btn.innerHTML;
  btn.addEventListener('click', () => {
    if (armed) {
      clearTimeout(armed);
      armed = 0;
      btn.classList.remove('armed');
      btn.innerHTML = orig;
      run();
      return;
    }
    btn.classList.add('armed');
    btn.textContent = label;
    armed = window.setTimeout(() => {
      armed = 0;
      btn.classList.remove('armed');
      btn.innerHTML = orig;
    }, 3000);
  });
}
