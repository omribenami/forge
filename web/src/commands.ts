// Viewer command dispatch. Remote `viewer.command` frames and local UI actions both land here, in order
// (a load finishes before the next command applies). Lead mode re-broadcasts local actions to every display.
import { env } from './env';
import { store } from './store';
import type { Link } from './net/link';
import type { ViewerCommand, ViewerMode, ViewerState } from './types';
import { ALL_MODES, type Viewer } from './viewer/viewer';
import { slicedFor } from './hud/specs';

export function projectorUrl(stage: string, model?: string, gcode?: string, job?: string): string {
  const query = new URLSearchParams({ display: 'projector', boot: '0', review: stage });
  if (stage === 'playground') query.set('playground', '1');
  if (model) query.set('model', model);
  if (gcode) query.set('gcode', gcode);
  if (job) query.set('job', job);
  return '/?' + query.toString();
}

export interface CommandHooks {
  say(text: string): void;
  feed(c: ViewerCommand, remote: boolean): void;
}

const num = (v: unknown, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

export class Commander {
  readonly clientId = Math.random().toString(36).slice(2, 10);
  /** server-side ids that address this display (from hello/viewer.state) */
  readonly myIds = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private viewer: Viewer, private link: Link, private hooks: CommandHooks) {}

  /** Local UI action: apply here, and broadcast to the other displays when this one leads. */
  act(cmd: string, args: Record<string, any> = {}): void {
    this.enqueue({ cmd, args }, false);
    if (store.share.value === 'lead') this.broadcast(cmd, args);
  }

  /** Broadcast without applying locally (camera gestures that already happened here). */
  broadcast(cmd: string, args: Record<string, any> = {}): void {
    this.link.send({ type: 'viewer.command', data: { cmd, args: { ...args, _from: this.clientId }, target: 'all' } });
  }

  remote(c: ViewerCommand): void {
    if (!c || typeof c.cmd !== 'string') return;
    if (c.args && c.args._from === this.clientId) return;
    if (store.share.value === 'solo') return;
    if (!this.targetsMe(c.target)) return;
    this.enqueue(c, true);
  }

  targetsMe(target?: string | null): boolean {
    if (!target || target === 'all' || target === '*') return true;
    const t = String(target).toLowerCase();
    return t === env.displayName.toLowerCase() || t === env.kind || this.myIds.has(String(target));
  }

  /** Full ViewerState sync (hello / REST fallback), ordered with the commands. */
  sync(s: ViewerState): void {
    this.chain = this.chain.then(() => this.viewer.applyState(s)).catch((e) => console.warn('[forge] state sync failed', e));
  }

  private enqueue(c: ViewerCommand, remote: boolean): void {
    this.chain = this.chain.then(() => this.apply(c, remote)).catch((e) => console.warn('[forge] command failed', c, e));
  }

  async apply(c: ViewerCommand, remote: boolean): Promise<void> {
    const a = c.args || {};
    const v = this.viewer;
    if (c.cmd === 'project' && env.projector && c.target === 'projector') {
      location.replace(projectorUrl(a.stage, a.model_id, a.gcode_id, a.job_id));
      return;
    }
    if (env.review) {
      // Only a newly approved projector URL may change the reviewed asset or stage.
      if (remote && ['load_model', 'load_gcode', 'live'].includes(c.cmd)) return;
      if (c.cmd === 'mode' && (env.params.has('gcode') || ['toolpath','live'].includes(a.mode))) return;
      if (c.cmd === 'supports' && !v.toolpath) return;
      if (c.cmd === 'layer' && env.review === 'live') return;
    }
    this.hooks.feed(c, remote);
    switch (c.cmd) {
      case 'load_model':
        if (a.model_id) await v.loadModel(String(a.model_id), { fresh: true });
        break;
      case 'load_gcode':
        if (a.gcode_id) await v.loadGcode(String(a.gcode_id), { mode: 'toolpath' });
        break;
      case 'live':
        await v.goLive();
        break;
      case 'rotate':
        v.rig.rotate(num(a.yaw), num(a.pitch), num(a.roll));
        break;
      case 'set_view':
        if (!v.rig.setView(String(a.preset))) v.notify('warn', `Unknown view "${a.preset}"`);
        v.emit();
        break;
      case 'zoom':
        v.rig.zoom(num(a.factor, 1));
        break;
      case 'explode':
        v.setExplode(num(a.amount, 1));
        break;
      case 'focus_part':
        v.focusPart(String(a.part_id ?? ''));
        break;
      case 'isolate_part':
        v.focusPart(String(a.part_id ?? ''), true);
        break;
      case 'show_all':
        v.showAll();
        break;
      case 'highlight_part':
        v.highlightPart(String(a.part_id ?? ''));
        break;
      case 'layer':
        v.setLayer({
          index: a.index === undefined || a.index === null ? null : num(a.index),
          fraction: a.fraction === undefined || a.fraction === null ? null : num(a.fraction),
        });
        break;
      case 'mode':
        if (ALL_MODES.includes(a.mode as ViewerMode)) await v.setMode(a.mode as ViewerMode);
        else v.notify('warn', `Unknown mode "${a.mode}"`);
        break;
      case 'auto_rotate':
        v.setAutoRotate(a.on !== false, a.speed);
        break;
      case 'annotate':
        v.setAnnotate(a.on !== false);
        break;
      case 'supports': {
        const on = a.on !== false;
        v.setSupports(on);
        // Supports come from the slicer: showing them on a model means looking at its sliced toolpath.
        const sliced = slicedFor(store.model.value);
        if (on && !v.toolpath && sliced) await v.loadGcode(sliced.id, { mode: 'toolpath' });
        break;
      }
      case 'reset':
        v.reset();
        break;
      case 'scan':
        v.scan();
        break;
      case 'say':
        if (a.text) this.hooks.say(String(a.text));
        break;
      default:
        console.info('[forge] ignoring unknown viewer command', c.cmd);
    }
  }
}
