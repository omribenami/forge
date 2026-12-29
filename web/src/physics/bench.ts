// Runs the workbench on order, in a worker of the headset (bench-worker.ts) or on the computer Forge runs on
// (bench-node.ts). It outlives a run: what it has read from a model once is there for the next.
import RAPIER from '@dimforge/rapier3d-compat';
import { forget, Workbench, type Act, type Built, type Report, type Setup, type State, type Turn } from './workbench';

/** `run` counts the runs, so that news of an earlier one is not mistaken for this one's. */
export type Order = { run: number } & ({ setup: Setup; forget?: boolean } | { act: Act[] } | { stop: true });
export type News = { run: number } & ({ built: Built } | { /** being prepared: this thing, now */ doing: string } | { state: State[]; plate?: { position: number[]; quaternion: Turn }; handN: number; felt: { left: number; right: number }; report?: Report; knock?: { id: string; joules: number } | null } | { error: string });

/** `free` says whether the last news are through: positions that would only wait in a queue are not sent. */
export function host(post: (news: News) => void, free = () => true): (order: Order) => void {
  let bench: Workbench | undefined, last = 0, run = 0, timer: ReturnType<typeof setInterval> | undefined;

  const stop = () => { clearInterval(timer); bench?.dispose(); bench = undefined; };
  const tick = () => {
    const now = performance.now();
    bench!.run((now - last) / 1000);
    last = now;
    if (!free()) return;
    post({ run, state: bench!.state(), plate: bench!.plate(), handN: bench!.handN, felt: { left: bench!.felt('left'), right: bench!.felt('right') }, report: bench!.report, knock: bench!.knock() });
  };
  /** One order after the other: preparing the engine takes a moment the first time. */
  let queue = Promise.resolve(), latest = 0;
  return (data) => {
    if ('setup' in data) latest = data.run;
    queue = queue.then(async () => {
      try {
        if ('act' in data) { if (data.run === run) for (const a of data.act) bench?.act(a); return; }
        if ('stop' in data) { if (data.run === run) stop(); return; }
        stop();
        run = data.run;
        if (data.forget) forget();
        await RAPIER.init();
        // Orders that came in meanwhile are read first: a scene that has changed again is not worth preparing.
        await new Promise((done) => setTimeout(done));
        if (data.run !== latest) return;
        bench = new Workbench(RAPIER, data.setup, (doing) => post({ run: data.run, doing }));
        post({ run, built: bench.built });
        last = performance.now();
        timer = setInterval(() => { try { tick(); } catch (e) { clearInterval(timer); bench = undefined; post({ run, error: String(e) }); } }, 8);
      } catch (e) { bench = undefined; post({ run: data.run, error: String(e) }); }
    });
  };
}
