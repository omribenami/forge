// Runs the workbench off the display thread, so a busy simulation never costs a frame. It outlives a run:
// what it has read from a model once is there for the next.
import RAPIER from '@dimforge/rapier3d-compat';
import { forget, Workbench, type Act, type Built, type Report, type Setup, type State, type Turn } from './workbench';

/** `run` counts the runs, so that news of an earlier one is not mistaken for this one's. */
export type Order = { run: number } & ({ setup: Setup; forget?: boolean } | { act: Act[] } | { stop: true });
export type News = { run: number } & ({ built: Built } | { state: State[]; plate?: { position: number[]; quaternion: Turn }; handN: number; report?: Report; knock?: { id: string; joules: number } | null } | { error: string });
const post = (news: News) => (self as unknown as Worker).postMessage(news);
let bench: Workbench | undefined, last = 0, run = 0, timer = 0;

const stop = () => { clearInterval(timer); bench?.dispose(); bench = undefined; };
const tick = () => {
  const now = performance.now();
  bench!.run((now - last) / 1000);
  last = now;
  post({ run, state: bench!.state(), plate: bench!.plate(), handN: bench!.handN, report: bench!.report, knock: bench!.knock() });
};
/** One order after the other: preparing the engine takes a moment the first time. */
let queue = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<Order>) => {
  queue = queue.then(async () => {
    try {
      if ('act' in data) { if (data.run === run) for (const a of data.act) bench?.act(a); return; }
      if ('stop' in data) { if (data.run === run) stop(); return; }
      stop();
      run = data.run;
      if (data.forget) forget();
      await RAPIER.init();
      bench = new Workbench(RAPIER, data.setup);
      post({ run, built: bench.built });
      last = performance.now();
      timer = self.setInterval(() => { try { tick(); } catch (e) { clearInterval(timer); bench = undefined; post({ run, error: String(e) }); } }, 8);
    } catch (e) { bench = undefined; post({ run: data.run, error: String(e) }); }
  });
};
