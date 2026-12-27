// Full-screen attention alerts (attention.new): holographic red/amber warning with the camera snapshot,
// the message and the answer options (POST /api/attention/{id}/answer). WebAudio cue, no assets.
import { api, authUrl, errText } from '../net/api';
import { env } from '../env';
import { store } from '../store';
import type { Attention } from '../types';
import { add, ago, clear, h } from '../util';
import { ICONS } from './widgets';

// ------------------------------------------------------------------ sound

let actx: AudioContext | null = null;

/** Browsers only allow audio after a gesture: create/resume the context on the first one. */
export function unlockAudio(): void {
  const go = () => {
    try {
      actx ??= new AudioContext();
      if (actx.state === 'suspended') void actx.resume();
    } catch { /* no audio */ }
  };
  for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, go, { once: false, passive: true });
}

function tone(freq: number, start: number, dur: number, type: OscillatorType, gain: number, slideTo?: number): void {
  if (!actx) return;
  const o = actx.createOscillator();
  const g = actx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, start);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, start + dur);
  g.gain.setValueAtTime(0.0001, start);
  g.gain.exponentialRampToValueAtTime(gain, start + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  o.connect(g).connect(actx.destination);
  o.start(start);
  o.stop(start + dur + 0.02);
}

export function cue(kind: 'alarm' | 'warn' | 'done' | 'blip'): void {
  try {
    actx ??= new AudioContext();
    if (actx.state === 'suspended') void actx.resume();
  } catch { return; }
  const t = actx.currentTime + 0.02;
  if (kind === 'alarm') {
    for (let i = 0; i < 3; i++) {
      tone(880, t + i * 0.42, 0.16, 'square', 0.08);
      tone(660, t + i * 0.42 + 0.18, 0.16, 'square', 0.08);
    }
  } else if (kind === 'warn') {
    tone(740, t, 0.14, 'triangle', 0.12);
    tone(740, t + 0.22, 0.14, 'triangle', 0.12);
  } else if (kind === 'done') {
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, t + i * 0.11, 0.35, 'sine', 0.12));
  } else {
    tone(1320, t, 0.06, 'sine', 0.05, 1760);
  }
}

// ------------------------------------------------------------------ overlay

const dismissalPrefix = 'forge.attention.dismissed.';

export class AttentionOverlay {
  private open: Attention[] = [];
  private dismissed = new Set<string>();
  private card = h('div', { class: 'att-card' });

  constructor(private layer: HTMLElement, private notify: (lvl: 'info' | 'warn' | 'error', t: string) => void) {
    layer.append(h('div', { class: 'att-bg' }), h('div', { class: 'att-stripes top' }), h('div', { class: 'att-stripes bottom' }), this.card);
    store.attention.on((list) => this.refresh(list));
    window.addEventListener('storage', (event) => {
      if (event.key?.startsWith(dismissalPrefix)) this.refresh(store.attention.value);
    });
  }

  private isDismissed(id: string): boolean {
    if (this.dismissed.has(id)) return true;
    try { return localStorage.getItem(dismissalPrefix + id) === '1'; }
    catch { return false; }
  }

  private refresh(list: Attention[]): void {
    this.open = list.filter((a) => a.status === 'open' && !this.isDismissed(a.id));
    this.render();
  }

  /** A requested model takes precedence over existing notices on this display only. */
  dismissExisting(list: Attention[]): void {
    for (const a of list) this.dismissed.add(a.id);
    this.refresh(store.attention.value);
  }

  /** attention.new from the server. */
  push(a: Attention): void {
    const list = store.attention.value.filter((x) => x.id !== a.id);
    store.attention.set([a, ...list]);
    if (this.isDismissed(a.id)) return;
    cue(a.kind === 'done' ? 'done' : a.kind === 'print_failure' ? 'alarm' : 'warn');
  }

  /** attention.answered from the server. */
  answered(a: Attention): void {
    try { localStorage.removeItem(dismissalPrefix + a.id); } catch { /* storage unavailable */ }
    store.attention.set(store.attention.value.map((x) => (x.id === a.id ? a : x)));
  }

  private render(): void {
    const a = this.open[0];
    this.layer.classList.toggle('show', !!a);
    document.body.classList.toggle('alerting', !!a);
    if (!a) return;
    const tone = a.kind === 'done' ? 'done' : a.kind === 'print_failure' ? 'bad' : 'warn';
    this.layer.dataset.tone = tone;
    clear(this.card);
    const kindLabel: Record<string, string> = {
      print_failure: 'PRINT FAILURE · VISION WATCHDOG', needs_input: 'INPUT REQUIRED', filament: 'FILAMENT', done: 'JOB COMPLETE',
    };
    const opts = h('div', { class: 'att-opts' });
    for (const o of a.options || []) {
      const b = h('button', { class: `btn big ${o.action === 'cancel' ? 'danger' : o.action === 'resume' ? 'primary' : ''}`, type: 'button' }, o.label || o.action);
      b.addEventListener('click', async () => {
        for (const x of opts.querySelectorAll('button')) (x as HTMLButtonElement).disabled = true;
        b.classList.add('busy');
        try {
          const res = await api.post<Attention>(`/api/attention/${encodeURIComponent(a.id)}/answer`, { action: o.action, by: `hud:${env.displayName}` });
          this.answered(res && res.id ? res : { ...a, status: 'answered' });
          cue('blip');
        } catch (e) {
          this.notify('error', `Answer failed: ${errText(e)}`);
          for (const x of opts.querySelectorAll('button')) (x as HTMLButtonElement).disabled = false;
          b.classList.remove('busy');
        }
      });
      opts.append(b);
    }
    const later = h('button', { class: 'btn ghost', type: 'button', title: 'Hide in this browser across tabs and reloads' }, 'DISMISS HERE');
    later.addEventListener('click', () => {
      this.dismissed.add(a.id);
      try { localStorage.setItem(dismissalPrefix + a.id, '1'); } catch { /* keep in memory */ }
      this.refresh(store.attention.value);
    });
    opts.append(later);
    const snap = a.snapshot_url
      ? h('div', { class: 'att-snap' }, h('img', { src: authUrl(a.snapshot_url), alt: 'camera snapshot' }), h('i', { class: 'scan' }), h('span', { class: 'cam-tag' }, '● CAM'))
      : null;
    add(this.card,
      h('div', { class: 'att-icon', html: a.kind === 'done' ? ICONS.check : ICONS.warn }),
      h('div', { class: 'att-kind' }, kindLabel[a.kind] || a.kind.toUpperCase(), this.open.length > 1 ? h('span', { class: 'count' }, `1 / ${this.open.length}`) : null),
      h('h2', { class: 'att-title' }, a.title),
      h('p', { class: 'att-msg' }, a.message),
      snap,
      opts,
      h('div', { class: 'att-meta' }, `${a.id} · ${ago(a.created_at)}${a.job_id ? ` · job ${a.job_id}` : ''}`),
    );
  }
}
