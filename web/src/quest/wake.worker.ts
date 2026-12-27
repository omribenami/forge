// openWakeWord's streaming pipeline: audio > mel spectrogram > speech embedding > the word's own small model.
import * as ort from 'onnxruntime-web/wasm';

const FRAME = 1280, OVERLAP = 480, MELS = 76, FEATURES = 16;
/** Louder than this (of 32767), and than the room's own noise, may be speech. Otherwise nothing is computed, which spares the headset. */
const SOUND = 20, ABOVE = 1.6;
/** What Omarchy's speakers accept. Ordinary talk stays near 0; a real call can be as low as 0.35. */
const ENOUGH = .25;
/** This much counts in a single frame. On a real headset a clear call scored .73 in one frame and too little in the next. */
const CLEAR = .6;
/** The word's score depends on where the frames cut it, so it is heard several times, each cut later by this share of a frame. */
const CUTS = [0, .25, .5, .75];
/** Frames waiting before the second cut is skipped. */
const BEHIND = 6;
type Run = (data: Float32Array, dims: number[]) => Promise<Float32Array>;

export class Detector {
  private tail = new Float32Array(OVERLAP);
  private mels = new Float32Array(0);
  private features = new Float32Array(0);
  constructor(private mel: Run, private embedding: Run, private word: Run) {}
  reset() { this.tail.fill(0); this.mels = new Float32Array(0); this.features = new Float32Array(0); }

  /** One 80 ms frame. How much it sounds like the end of the word, 0 to 1. */
  async hear(frame: Float32Array) {
    const sound = join(this.tail, frame, OVERLAP + FRAME);
    this.tail = sound.slice(-OVERLAP);
    const mel = (await this.mel(sound, [1, sound.length])).map(x => x / 10 + 2);
    this.mels = join(this.mels, mel, MELS * 32);
    if (this.mels.length < MELS * 32) return 0;
    this.features = join(this.features, await this.embedding(this.mels, [1, MELS, 32, 1]), FEATURES * 96);
    if (this.features.length < FEATURES * 96) return 0;
    return (await this.word(this.features, [1, FEATURES, 96]))[0];
  }
}
function join(a: Float32Array, b: Float32Array, keep: number) {
  const all = new Float32Array(a.length + b.length);
  all.set(a); all.set(b, a.length);
  return all.length > keep ? all.slice(-keep) : all;
}

let detectors: Detector[] = [], threshold = ENOUGH;
const post = (message: unknown) => (self as unknown as Worker).postMessage(message);

self.onmessage = async ({ data }) => {
  if (data.listen) { listen(data.listen); return; }
  try {
    ort.env.wasm.numThreads = 1;
    const load = async (bytes: ArrayBuffer): Promise<Run> => {
      const model = await ort.InferenceSession.create(new Uint8Array(bytes), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      return async (values, dims) => (await model.run({ [model.inputNames[0]]: new ort.Tensor('float32', values, dims) }))[model.outputNames[0]].data as Float32Array;
    };
    const runs = [await load(data.mel), await load(data.embedding), await load(data.word)] as const;
    detectors = CUTS.map(() => new Detector(...runs));
    threshold = Math.min(ENOUGH, data.threshold);
    post('ready');
  } catch (e) { post({ error: String(e) }); }
};

function listen(port: MessagePort) {
  // The last 0.8 s wait here while it is quiet, so the start of a word is never missed. `todo` of them are to be heard.
  const queue: Float32Array[] = [], [plain, ...shifted] = detectors;
  let busy = false, hits = 0, todo = 0, awake = 30, floor = -1, last: Float32Array | undefined;
  let frames = 0, seen = 0, spent = 0, best = 0, level = 0, behind = 0, dropped = 0;
  const report = (heard = false) => {
    post({ heard, sound: level > 0, report: { heard, best: +best.toFixed(3), level: Math.round(level), floor: Math.round(floor), ms: seen ? +(spent / seen).toFixed(1) : 0,
      share: +(seen / Math.max(1, frames)).toFixed(2), behind, dropped } });
    frames = seen = spent = best = level = behind = dropped = 0;
  };
  plain.reset();
  const hear = async (frame: Float32Array) => {
    const from = performance.now(), before = last;
    last = frame;
    let score = await plain.hear(frame);
    for (const [i, detector] of shifted.entries()) {
      if (!before || todo >= BEHIND) { detector.reset(); continue; }
      const cut = new Float32Array(FRAME), at = FRAME * CUTS[i + 1];
      cut.set(before.subarray(at)); cut.set(frame.subarray(0, at), FRAME - at);
      score = Math.max(score, await detector.hear(cut));
    }
    best = Math.max(best, score);
    seen++;
    spent += performance.now() - from;
    hits = score >= threshold ? hits + 1 : 0;
    return hits === 2 || score >= CLEAR;       // a single weak frame is often noise
  };
  port.onmessage = async ({ data }: MessageEvent<Float32Array>) => {
    queue.push(data);
    const loud = Math.sqrt(data.reduce((n, x) => n + x * x, 0) / data.length);
    // Falls quickly to the quietest moments, rises slowly: a fan is noise, a sentence is not.
    floor = floor < 0 ? loud : floor + (loud - floor) * (loud < floor ? .3 : .004);
    level = Math.max(level, loud);
    if (loud > Math.max(SOUND, floor * ABOVE)) awake = 20; else awake--;
    if (++frames >= 60) report();
    if (awake > 0) todo = queue.length;
    while (queue.length > Math.max(10, todo)) { queue.shift(); if (todo > queue.length) todo--; }
    behind = Math.max(behind, todo);
    while (todo > 75) { queue.shift(); todo--; dropped++; }
    if (busy) return;
    busy = true;
    try { while (todo > 0) if (todo--, await hear(queue.shift()!)) { port.close(); report(true); return; } }
    finally { busy = false; }
  };
}
