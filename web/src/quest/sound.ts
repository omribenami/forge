// Small synthesised cues, panned to where they happen. No audio files.
type Cue = 'hover' | 'press' | 'grab' | 'release' | 'snap' | 'toss' | 'build' | 'warn' | 'knock';
const cues: Record<Cue, [type: OscillatorType, from: number, to: number, seconds: number, gain: number][]> = {
  hover: [['sine', 1900, 2100, .03, .018]],
  press: [['sine', 880, 1320, .07, .07], ['triangle', 2640, 2640, .04, .02]],
  grab: [['sine', 300, 520, .11, .09]],
  release: [['sine', 480, 280, .13, .06]],
  snap: [['square', 1500, 700, .035, .04], ['sine', 660, 990, .22, .09]],
  toss: [['sawtooth', 900, 60, .5, .05], ['sine', 420, 50, .55, .10]],
  build: [['sine', 160, 640, .9, .05], ['triangle', 640, 1280, .9, .015]],
  knock: [['triangle', 210, 70, .07, .16], ['square', 900, 300, .018, .03]],
  warn: [['triangle', 330, 300, .12, .08], ['triangle', 250, 230, .22, .06]],
};

export class Sound {
  private context?: AudioContext;
  constructor() { try { this.context = new AudioContext(); void this.context.resume(); } catch { /* silent */ } }

  play(cue: Cue, x = 0, loud = 1) {
    const ctx = this.context;
    if (!ctx || ctx.state !== 'running') return;
    const pan = ctx.createStereoPanner(), t = ctx.currentTime;
    pan.pan.value = Math.max(-.8, Math.min(.8, x * 1.6));
    pan.connect(ctx.destination);
    for (const [type, from, to, seconds, level] of cues[cue]) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(from, t);
      o.frequency.exponentialRampToValueAtTime(to, t + seconds);
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level * loud, t + Math.min(.02, seconds / 3));
      g.gain.exponentialRampToValueAtTime(.0001, t + seconds);
      o.connect(g).connect(pan);
      o.start(t);
      o.stop(t + seconds + .02);
    }
    setTimeout(() => pan.disconnect(), 1500);
  }

  dispose() { void this.context?.close().catch(() => {}); }
}
