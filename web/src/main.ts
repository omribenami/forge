// Forge workshop HUD — entry point. Wires the WebSocket link, the store, the holographic viewer, the HUD
// chrome and the panels; then plays the boot sequence.
import '@fontsource/rajdhani/latin-400.css';
import '@fontsource/rajdhani/latin-500.css';
import '@fontsource/rajdhani/latin-600.css';
import '@fontsource/rajdhani/latin-700.css';
import '@fontsource/orbitron/latin-500.css';
import '@fontsource/orbitron/latin-700.css';
import '@fontsource/share-tech-mono/latin-400.css';
import './styles/main.css';

import { api, initToken } from './net/api';
import { env } from './env';
import { Link } from './net/link';
import { store, type ShareMode } from './store';
import type { Attention, DisplayInfo, GcodeFile, Hello, JobState, Model, Part, PrinterState, ViewerCommand, ViewerState, VisionCheck } from './types';
import { Shell } from './hud/shell';
import { Viewer } from './viewer/viewer';
import { Commander } from './commands';
import { Input } from './viewer/input';
import { buildSpecs } from './hud/specs';
import { buildKioskStatus, buildReadout, buildTopbar, buildViewbar, Caption, Feed, Toasts } from './hud/hud';
import { AttentionOverlay, unlockAudio } from './hud/attention';
import { runBoot } from './hud/boot';
import { buildParts } from './panels/parts';
import { buildModel } from './panels/model';
import { buildLibrary } from './panels/library';
import { buildPrinter } from './panels/printer';
import { buildJob } from './panels/job';
import { buildCamera } from './panels/camera';
import { buildProject, buildProjectLine, loadProjects, projectUpdated } from './panels/project';

initToken();

const shell = new Shell(document.getElementById('app')!);
const toasts = new Toasts(shell.toasts);
const notify = (level: 'info' | 'warn' | 'error', text: string) => toasts.show(level, text);
const viewer = new Viewer(shell.stage, shell.overlay);
viewer.notify = notify;
const link = new Link(env.displayName);
const caption = new Caption(shell.caption);
const feed = new Feed(shell.feed);
const commander = new Commander(viewer, link, {
  say: (text) => caption.say(text),
  feed: (c, remote) => feed.show(c, remote),
});
// An explicit display link must work even when the server has no current model.
const requestedModel = env.params.get('model');
const requestedGcode = env.params.get('gcode');
if (requestedGcode) commander.act('load_gcode', { gcode_id: requestedGcode });
else if (requestedModel) commander.act('load_model', { model_id: requestedModel });
let initialSelection = true;
function syncViewer(state: ViewerState): void {
  if (initialSelection && (requestedModel || requestedGcode)) {
    initialSelection = false;
    return;
  }
  initialSelection = false;
  commander.sync(state);
}
const input = new Input(viewer, shell.stage, commander);
const readout = buildReadout(shell, viewer);
const specs = buildSpecs();
shell.app.append(specs);
// kiosk/projector: one project line under the spec dock (its own element; the dock stays as it is)
const projectLine = env.kiosk || env.projector ? buildProjectLine() : null;
if (projectLine) shell.app.append(projectLine);
const placeFloating = () => {
  const f = viewer.freeRect;
  // The spec dock: a column beside the hologram on wide screens, a row above it on phone/kiosk/projector.
  const row = env.kiosk || env.projector || shell.layout === 'phone';
  specs.classList.toggle('row', row);
  specs.style.left = row ? `${Math.round(f.x + f.w / 2)}px` : `${Math.round(f.x + 14)}px`;
  specs.style.top = `${Math.round(f.y + (row ? 4 : 56))}px`;
  if (projectLine) {
    const dock = specs.classList.contains('on') ? specs.getBoundingClientRect() : null;
    projectLine.style.left = `${Math.round(f.x + f.w / 2)}px`;
    projectLine.style.top = `${Math.round(dock && dock.height ? dock.bottom + 8 : f.y + 4)}px`;
  }
  shell.caption.style.left = `${Math.round(f.x + f.w / 2)}px`;
  shell.caption.style.bottom = env.projector ? '13vh' : `${Math.round(innerHeight - (f.y + f.h) + 14)}px`;
  shell.feed.style.left = `${Math.round(f.x + f.w / 2)}px`;
  shell.feed.style.top = `${Math.round(f.y + 6)}px`;
};
if (projectLine) {
  // the dock grows when its numbers arrive: keep the line right under it
  new ResizeObserver(() => placeFloating()).observe(specs);
  for (const sig of [store.model, store.projects] as const) (sig as { on: (fn: () => void, lazy?: boolean) => void }).on(() => requestAnimationFrame(placeFloating), true);
}
viewer.onFrame = (_dt, now) => {
  input.update(now);
  readout(now);
};
shell.onFree = (r) => {
  viewer.setFreeRect(r);
  placeFloating();
};

// ------------------------------------------------------------------ gestures (optional, lazy)
let gestureStop: (() => void) | null = null;
const toggleGestures = async () => {
  if (gestureStop) {
    gestureStop();
    gestureStop = null;
    document.querySelector('.tog.hands')?.classList.remove('on');
    return;
  }
  try {
    const mod = await import('./gestures');
    gestureStop = await mod.startGestures(viewer, commander, notify);
    document.querySelector('.tog.hands')?.classList.add('on');
  } catch (e) {
    notify('warn', `Hand tracking unavailable: ${e instanceof Error ? e.message : String(e)}`);
  }
};

// ------------------------------------------------------------------ chrome + panels
const setShare = (m: ShareMode) => {
  store.share.set(m);
  try { localStorage.setItem('forge.share', m); } catch { /* ignore */ }
};
try {
  const s = localStorage.getItem('forge.share');
  if (s === 'lead' || s === 'solo') store.share.set(s);
} catch { /* ignore */ }
buildTopbar(shell, viewer, commander, setShare);
buildViewbar(shell, viewer, commander, env.projector || env.kind === 'phone' ? {} : { gestures: () => void toggleGestures() });
if (env.kiosk) buildKioskStatus(shell);
else {
  shell.register('parts', buildParts(viewer, commander, notify).el);
  shell.register('model', buildModel(commander, notify, (id) => void viewer.loadModel(id, { scan: true })).el);
  shell.register('library', buildLibrary(shell, commander, notify).el);
  shell.register('printer', buildPrinter(notify).el);
  shell.register('job', buildJob(commander, notify).el);
  shell.register('camera', buildCamera(shell, notify).el);
  shell.register('project', buildProject(commander).el);
}
shell.apply();
const attention = new AttentionOverlay(shell.attention, notify);
unlockAudio();

// ------------------------------------------------------------------ link → store
let helloSeen = false;

function identify(displays: DisplayInfo[] | undefined): void {
  if (!Array.isArray(displays)) return;
  store.displays.set(displays);
  const mine = displays.filter((d) => String(d.kind).toLowerCase() === env.displayName.toLowerCase());
  if (!mine.length) return;
  const since = (d: DisplayInfo) => {
    const t = typeof d.since === 'number' ? (d.since > 1e12 ? d.since : d.since * 1000) : Date.parse(String(d.since));
    return Number.isFinite(t) ? t : 0;
  };
  const best = mine.length === 1 ? mine[0] : mine.reduce((a, b) => (Math.abs(since(a) - link.connectedAt) <= Math.abs(since(b) - link.connectedAt) ? a : b));
  commander.myIds.add(best.id);
}

link.onStatus((s) => {
  store.link.set(s);
  if (s === 'connecting') commander.myIds.clear();
});
link.on('hello', (d: Hello & Record<string, any>) => {
  helloSeen = true;
  void loadProjects();
  if (d.printer) store.printer.set(d.printer);
  store.job.set(d.job ?? d.printer?.job ?? null);
  if (d.vision) store.vision.set(d.vision);
  store.attention.set(Array.isArray(d.attention) ? d.attention : []);
  for (const k of ['display_id', 'id']) if (typeof d[k] === 'string') commander.myIds.add(d[k]);
  if (d.you?.id) commander.myIds.add(String(d.you.id));
  if (d.viewer) {
    identify(d.viewer.displays);
    if (store.share.value !== 'solo' || !viewer.model) syncViewer(d.viewer);
  }
});
link.on('printer.state', (p: PrinterState) => {
  store.printer.set(p);
  if (p && 'job' in p) store.job.set(p.job ?? null);
  viewer.updateLive();
});
link.on('job.update', (j: JobState) => { store.job.set(j); viewer.updateLive(); });
link.on('job.finished', (j: JobState) => {
  store.job.set(j);
  viewer.updateLive();
  notify(j.state === 'done' ? 'info' : 'warn', `Job ${j.state}: ${j.name}`);
});
link.on('model.updated', (m: Model) => {
  viewer.modelUpdated(m);
  if (store.model.value?.id === m.id) store.model.set(m);
  const list = store.models.value;
  store.models.set(list.some((x) => x.id === m.id) ? list.map((x) => (x.id === m.id ? m : x)) : [m, ...list]);
});
link.on('model.parts', (d: { model_id: string; parts: Part[] }) => {
  if (viewer.model?.info.id === d.model_id) {
    viewer.partsUpdated(d.parts || []);
    const m = store.model.value;
    if (m && m.id === d.model_id) store.model.set({ ...m, parts: d.parts || [] });
    notify('info', 'Parts explained.');
  }
});
link.on('slice.progress', (d: { model_id: string; progress: number; message: string }) => store.slice.set(d));
link.on('slice.done', (g: GcodeFile) => {
  store.slice.set(null);
  store.lastSlice.set(g);
  store.gcodes.set([g, ...store.gcodes.value.filter((x) => x.id !== g.id)]);
  notify('info', `Sliced: ${g.name}`);
});
link.on('vision.check', (c: VisionCheck) => store.lastCheck.set(c));
link.on('project.updated', (p) => projectUpdated(p));
link.on('attention.new', (a: Attention) => attention.push(a));
link.on('attention.answered', (a: Attention) => attention.answered(a));
link.on('viewer.command', (c: ViewerCommand) => commander.remote(c));
link.on('viewer.state', (s: ViewerState) => identify(s?.displays));
link.on('notice', (n: { level?: 'info' | 'warn' | 'error'; text?: string }) => {
  if (n?.text) notify(n.level === 'error' || n.level === 'warn' ? n.level : 'info', n.text);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) link.kick(); });
link.connect();

// No WebSocket hello (proxy without WS, server restarting…): fall back to REST once.
setTimeout(async () => {
  if (helloSeen) return;
  try {
    const [state, printer] = await Promise.all([
      api.get<ViewerState>('/api/viewer/state').catch(() => null),
      api.get<PrinterState>('/api/printer').catch(() => null),
    ]);
    if (printer) { store.printer.set(printer); store.job.set(printer.job ?? null); }
    void loadProjects();
    if (state && !helloSeen) syncViewer(state);
  } catch { /* offline: standby hologram stays */ }
}, 4000);

if (env.kiosk) {
  // keep wall displays awake where the browser allows it (secure contexts only)
  const wl = (navigator as Navigator & { wakeLock?: { request(t: string): Promise<unknown> } }).wakeLock;
  if (wl) {
    const req = () => wl.request('screen').catch(() => {});
    void req();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void req(); });
  }
}

// ------------------------------------------------------------------ boot
const forge = { viewer, store, commander, link, shell, ready: false };
(window as unknown as { __forge: typeof forge }).__forge = forge;
void runBoot(shell.boot).then(() => {
  if (viewer.model || viewer.toolpath) viewer.scan();
  forge.ready = true;
  document.body.classList.add('booted');
});
