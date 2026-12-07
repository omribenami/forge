// Adaptive quality: pick a starting level per device, then step down when frames are slow (and back up
// when there is headroom). Forced levels (?quality=… or the projector preset) never adapt.
import type { DisplayKind, QualityPref } from '../env';

export interface QualityLevel {
  name: string;
  pr: number;
  bloom: boolean;
  bloomScale: number;
  particles: number;
  fps: number;
}

export const LEVELS: QualityLevel[] = [
  { name: 'ultra', pr: 2, bloom: true, bloomScale: 1, particles: 1100, fps: 60 },
  { name: 'high', pr: 1.5, bloom: true, bloomScale: 1, particles: 800, fps: 60 },
  { name: 'medium', pr: 1, bloom: true, bloomScale: 0.6, particles: 500, fps: 60 },
  { name: 'low', pr: 1, bloom: false, bloomScale: 0, particles: 160, fps: 30 },
];

export class Quality {
  index: number;
  readonly adaptive: boolean;
  private ceiling: number;
  private acc = 0;
  private frames = 0;
  private slow = 0;
  private fastWins = 0;
  private holdUntil = 0;
  fps = 60;

  constructor(pref: QualityPref, kind: DisplayKind, weak: boolean, private apply: (l: QualityLevel) => void) {
    const byName = (n: string) => LEVELS.findIndex((l) => l.name === n);
    if (pref !== 'auto') {
      this.index = Math.max(0, byName(pref));
      this.adaptive = false;
    } else {
      this.index = byName(kind === 'pc' && !weak ? (devicePixelRatio > 1.5 ? 'high' : 'ultra') : 'medium');
      this.adaptive = true;
    }
    this.ceiling = this.index;
    this.holdUntil = performance.now() + 4000;
  }

  get level(): QualityLevel {
    const l = LEVELS[this.index];
    return { ...l, pr: Math.min(l.pr, Math.max(1, devicePixelRatio || 1)) };
  }

  /** Feed one frame's duration (seconds). */
  sample(dt: number, now: number): void {
    if (document.hidden) return;
    this.acc += dt;
    this.frames++;
    if (this.acc < 2) return;
    this.fps = this.frames / this.acc;
    this.acc = 0;
    this.frames = 0;
    if (!this.adaptive || now < this.holdUntil) return;
    const target = LEVELS[this.index].fps;
    if (this.fps < target * 0.75) {
      this.fastWins = 0;
      if (++this.slow >= 2 && this.index < LEVELS.length - 1) this.step(1, now);
    } else if (this.fps > target * 0.95) {
      this.slow = 0;
      if (++this.fastWins >= 4 && this.index > this.ceiling) this.step(-1, now);
    } else {
      this.slow = 0;
      this.fastWins = 0;
    }
  }

  private step(d: number, now: number): void {
    this.index += d;
    this.slow = 0;
    this.fastWins = 0;
    this.holdUntil = now + 4000;
    // a level that proved too slow is not retried
    if (d > 0) this.ceiling = this.index;
    this.apply(this.level);
  }

  /** Ignore frame times for a while (model parsing, uploads). */
  hold(ms: number): void {
    this.holdUntil = Math.max(this.holdUntil, performance.now() + ms);
    this.acc = 0;
    this.frames = 0;
  }
}
