// Runs the workbench off the display thread, so a busy simulation never costs a frame.
import RAPIER from '@dimforge/rapier3d-compat';
import { Workbench, type Act, type Built, type Report, type Setup, type State } from './workbench';

export type Order = { setup: Setup } | { act: Act[] };
export type News = { built: Built } | { state: State[]; handN: number; report?: Report; knock?: { id: string; joules: number } | null } | { error: string };
const post = (news: News) => (self as unknown as Worker).postMessage(news);
let bench: Workbench | undefined, last = 0;

const tick = () => {
  const now = performance.now();
  bench!.run((now - last) / 1000);
  last = now;
  post({ state: bench!.state(), handN: bench!.handN, report: bench!.report, knock: bench!.knock() });
};
self.onmessage = async ({ data }: MessageEvent<Order>) => {
  try {
    if ('act' in data) { for (const a of data.act) bench?.act(a); return; }
    await RAPIER.init();
    bench = new Workbench(RAPIER, data.setup);
    post({ built: bench.built });
    last = performance.now();
    setInterval(() => { try { tick(); } catch (e) { bench = undefined; post({ error: String(e) }); self.close(); } }, 8);
  } catch (e) { post({ error: String(e) }); }
};
