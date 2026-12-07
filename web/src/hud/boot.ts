// Boot sequence: arc-reactor rings, FORGE wordmark and a fast typed system check. ~2 s, skippable.
import { env } from '../env';
import { store } from '../store';
import { h } from '../util';

export function runBoot(el: HTMLElement): Promise<void> {
  let seen = false;
  try { seen = sessionStorage.getItem('forge.booted') === '1'; } catch { /* ignore */ }
  if (!env.boot || env.reducedMotion) {
    el.remove();
    return Promise.resolve();
  }
  const quick = seen;
  const lines = h('div', { class: 'boot-lines' });
  const rings = h('div', { class: 'boot-rings' }, h('i'), h('i'), h('i'), h('i'), h('b'));
  el.append(
    rings,
    h('div', { class: 'boot-word' }, ...'FORGE'.split('').map((c, i) => h('span', { style: { animationDelay: `${0.15 + i * 0.07}s` } }, c))),
    h('div', { class: 'boot-sub' }, 'FABRICATION SYSTEMS · HOLOGRAPHIC WORKSHOP'),
    lines,
    h('div', { class: 'boot-skip' }, env.touch ? 'TAP TO SKIP' : 'PRESS ANY KEY'),
  );
  el.classList.add('show');
  return new Promise<void>((resolve) => {
    let done = false;
    const timers: number[] = [];
    const finish = () => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      try { sessionStorage.setItem('forge.booted', '1'); } catch { /* ignore */ }
      el.classList.add('out');
      window.removeEventListener('keydown', finish);
      el.removeEventListener('pointerdown', finish);
      setTimeout(() => { el.remove(); }, 650);
      resolve();
    };
    window.addEventListener('keydown', finish);
    el.addEventListener('pointerdown', finish);
    const status = (): [string, string][] => {
      const p = store.printer.value;
      const link = store.link.value;
      const gl = (() => {
        try {
          const c = document.createElement('canvas').getContext('webgl2');
          return c ? 'WEBGL2' : 'FALLBACK';
        } catch { return 'FALLBACK'; }
      })();
      return [
        ['HOLOGRAPHIC PROJECTOR', 'ONLINE'],
        ['RENDER CORE', gl],
        ['UPLINK /api/ws', link === 'online' ? 'LINKED' : 'NEGOTIATING'],
        ['PRINTER', p ? `${p.state.toUpperCase()}` : 'PENDING'],
        ['VISION WATCHDOG', store.vision.value?.enabled === false ? 'STANDBY' : 'ARMED'],
        ['DISPLAY', env.displayName.toUpperCase()],
      ];
    };
    const step = quick ? 70 : 190;
    const start = quick ? 200 : 520;
    for (let i = 0; i < 6; i++) {
      timers.push(window.setTimeout(() => {
        const [k, v] = status()[i];
        const ok = !/PENDING|NEGOTIATING|FALLBACK/.test(v);
        lines.append(h('div', { class: 'bl' }, h('span', null, `> ${k}`), h('i'), h('b', { class: ok ? 'ok' : 'wait' }, v)));
      }, start + i * step));
    }
    timers.push(window.setTimeout(() => lines.append(h('div', { class: 'bl ready' }, h('span', null, '> WORKSHOP READY'))), start + 6 * step + 60));
    timers.push(window.setTimeout(finish, start + 6 * step + (quick ? 260 : 620)));
  });
}
