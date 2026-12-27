// Listens for the user's own Omarchy wake word while no call is open. Everything stays in the headset:
// the microphone goes to a worker here, and nothing is sent anywhere until the word is heard.
import { api } from '../net/api';

// 80 ms frames of 16 kHz audio, straight from the audio thread to the worker.
const tap = `registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() { super(); this.frame = new Float32Array(1280); this.n = 0; this.port.onmessage = e => { this.out = e.data; }; }
  process([[input]]) {
    if (input) for (const x of input) {
      this.frame[this.n++] = x * 32767;
      if (this.n === 1280) { this.out?.postMessage(this.frame, [this.frame.buffer]); this.frame = new Float32Array(1280); this.n = 0; }
    }
    return true;
  }
})`;

export class Wake {
  state: 'off' | 'starting' | 'listening' = 'off';
  /** After a failure, when to try again. */
  retry = 0;
  /** The last reason it could not listen. */
  problem = '';
  private worker?: Worker;
  private context?: AudioContext;
  private mic?: MediaStream;
  private run = 0;
  private since = 0;
  private reported = -1e9;

  constructor(private heard: () => void, private ready: () => void) {}

  async start() {
    if (this.state !== 'off') return;
    this.state = 'starting';
    this.since = performance.now() + 60000;      // the first time, the models have to load
    const run = ++this.run, current = () => run === this.run;
    try {
      const worker = this.worker ||= await this.load();
      if (!current()) return;
      this.since = performance.now();
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
      if (!current()) { mic.getTracks().forEach(t => t.stop()); return; }
      this.mic = mic;
      const context = this.context = new AudioContext({ sampleRate: 16000 });
      const url = URL.createObjectURL(new Blob([tap], { type: 'text/javascript' }));
      try { await context.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      await context.resume();
      if (!current()) return;
      const node = new AudioWorkletNode(context, 'tap', { numberOfOutputs: 0 }), pipe = new MessageChannel();
      node.port.postMessage(pipe.port1, [pipe.port1]);
      worker.onmessage = ({ data }) => {
        if (!current()) return;
        if (data.sound) this.since = performance.now();      // a dead microphone delivers perfect silence
        if (data.report) this.report(data.report);
        if (!data.heard) return;
        this.stop();
        this.heard();
      };
      worker.postMessage({ listen: pipe.port2 }, [pipe.port2]);
      context.createMediaStreamSource(mic).connect(node);
      this.state = 'listening';
      this.since = performance.now();
      if (!this.problem) this.ready();
      this.problem = '';
    } catch (e) {
      if (!current()) return;
      this.fail(e instanceof Error ? e.message : String(e), 20000);
    }
  }

  /** Taking the headset off or a system dialog can silence the microphone without an error. Any room
   *  makes some sound within seconds, so none at all means starting over. */
  check(now: number) {
    if (this.state !== 'off' && now - this.since > 15000) this.fail(this.state === 'starting' ? 'The microphone did not start' : 'The microphone went quiet', 1000);
  }
  private fail(problem: string, pause: number) {
    this.problem = problem;
    this.stop();
    this.retry = performance.now() + pause;
    this.report({ problem: problem.slice(0, 200) });
  }
  /** Numbers for Forge's log, never sound: the only way to see why a word was missed. */
  private report(numbers: { best?: number; heard?: boolean; problem?: string }) {
    const now = performance.now();
    if (!numbers.heard && !numbers.problem && (numbers.best || 0) < .08 && now - this.reported < 60000) return;
    this.reported = now;
    void api.post('/api/quest/wake/report', numbers).catch(() => {});
  }

  private async load() {
    const about = await api.get<{ threshold: number; files: Record<string, string> }>('/api/quest/wake');
    const [mel, embedding, word] = await Promise.all(['melspectrogram', 'embedding', 'wake'].map(name =>
      api.binary(`/api/quest/wake/${name}.onnx?v=${(about.files[name] || '').slice(0, 12)}`)));
    const worker = new Worker(new URL('./wake.worker.ts', import.meta.url), { type: 'module' });
    await new Promise<void>((yes, no) => {
      worker.onmessage = ({ data }) => data === 'ready' ? yes() : no(new Error(String(data?.error)));
      worker.onerror = e => no(new Error(e.message || 'Wake word unavailable'));
      worker.postMessage({ mel, embedding, word, threshold: about.threshold }, [mel, embedding, word]);
    });
    return worker;
  }

  /** Lets go of the microphone. */
  stop() {
    this.run++;
    this.state = 'off';
    this.mic?.getTracks().forEach(t => t.stop());
    this.mic = undefined;
    void this.context?.close().catch(() => {});
    this.context = undefined;
  }
  dispose() { this.stop(); this.worker?.terminate(); this.worker = undefined; }
}
