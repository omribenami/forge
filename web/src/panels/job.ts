// Job panel: progress ring (outer = job, inner = current layer), layer/Z/ETA/elapsed/filament, pause/
// resume/cancel with confirm, and — when idle — start a G-code from the list.
import { api, authUrl, errText } from '../net/api';
import { store } from '../store';
import type { Commander } from '../commands';
import type { JobState } from '../types';
import { armConfirm, clear, fmtDuration, fmtNum, h, toEpochMs } from '../util';
import { btn, panel, Ring, type PanelRefs } from '../hud/widgets';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;
const ACTIVE = ['starting', 'printing', 'pausing', 'paused', 'resuming', 'cancelling'];

export function buildJob(cmd: Commander, notify: Notify): PanelRefs {
  const p = panel('job', '05', 'JOB', 'job');
  const ring = new Ring(148, 'job-ring');
  const name = h('div', { class: 'jname' });
  const stats = h('div', { class: 'jstats' });
  const reason = h('div', { class: 'jreason' });
  const controls = h('div', { class: 'jctl' });
  const idle = h('div', { class: 'jidle' });
  p.body.append(h('div', { class: 'jtop' }, ring.el, h('div', { class: 'jside' }, name, stats)), reason, controls, idle);

  const rows = h('div');
  const history = h('details', { class: 'sect' }, h('summary', null, 'PRINT HISTORY'), rows);
  history.ontoggle = async () => {
    if (!history.open) return;
    rows.textContent = 'Loading…';
    try {
      const jobs = await api.get<JobState[]>('/api/jobs');
      rows.textContent = jobs.length ? '' : 'No previous jobs';
      for (const j of jobs) rows.append(h('div', { class: 'trow' },
        h('span', null, j.name + ' · ' + j.state + ' · ' + fmtDuration(j.elapsed_s)),
        btn('VIEW', () => cmd.act('load_gcode', { gcode_id: j.gcode_id }), 'small ghost'),
        h('a', { href: authUrl('/api/timelapse/' + encodeURIComponent(j.id) + '.mp4'),
          title: 'Download if recorded', target: '_blank', rel: 'noopener' }, 'MP4')));
    } catch (e) { rows.textContent = errText(e); }
  };
  p.body.append(history);

  const post = async (path: string, body: unknown, label: string) => {
    try {
      await api.post<JobState>(path, body);
    } catch (e) {
      notify('error', `${label}: ${errText(e)}`);
    }
  };
  const pauseBtn = btn('❚❚ PAUSE', () => void post('/api/jobs/current/pause', { reason: 'hud' }, 'Pause'), 'primary');
  const resumeBtn = btn('▶ RESUME', () => void post('/api/jobs/current/resume', {}, 'Resume'), 'primary');
  const cancelBtn = btn('■ CANCEL', () => {}, 'danger');
  armConfirm(cancelBtn, 'CONFIRM CANCEL', () => void post('/api/jobs/current/cancel', { reason: 'hud' }, 'Cancel'));
  const liveBtn = btn('◉ LIVE VIEW', () => cmd.act('live'), 'ghost');
  controls.append(pauseBtn, resumeBtn, cancelBtn, liveBtn);

  const sel = h('select', { class: 'inp wide' });
  const start = btn('▶ START PRINT', () => {}, 'primary');
  armConfirm(start, 'CONFIRM START', async () => {
    if (!sel.value) return;
    try {
      await api.post<JobState>('/api/jobs', { gcode_id: sel.value });
      notify('info', 'Print starting');
      cmd.act('live');
    } catch (e) {
      notify('error', `Cannot start: ${errText(e)}`);
    }
  });
  const preview = btn('◈ PREVIEW', () => { if (sel.value) cmd.act('load_gcode', { gcode_id: sel.value }); }, 'ghost');
  idle.append(h('div', { class: 'sub-h' }, 'START A PRINT'), sel, h('div', { class: 'trow end' }, preview, start));

  store.gcodes.on((list) => {
    const cur = sel.value;
    clear(sel);
    if (!list.length) sel.append(h('option', { value: '' }, 'NO G-CODE — SLICE A MODEL'));
    for (const g of list) sel.append(h('option', { value: g.id, selected: g.id === cur }, `${g.name} · ${fmtDuration(g.est_seconds)}`));
  });

  const render = () => {
    const j = store.job.value;
    const active = !!j && ACTIVE.includes(j.state);
    p.el.classList.toggle('active', active);
    idle.hidden = active;
    controls.hidden = !active;
    p.status.textContent = j ? j.state.toUpperCase() : 'IDLE';
    p.status.className = `ps ${j ? (j.state === 'paused' || j.state === 'pausing' ? 'warn' : active ? 'live' : '') : ''}`;
    if (!j) {
      ring.set(null, null, '--', 'NO JOB');
      name.textContent = 'NO ACTIVE PRINT';
      clear(stats);
      reason.hidden = true;
      return;
    }
    const layerFrac = j.layer_count ? j.layer / j.layer_count : null;
    ring.set(j.progress, layerFrac, `${Math.round(j.progress * 100)}%`, j.state.toUpperCase());
    name.textContent = j.name;
    clear(stats);
    const started = toEpochMs(j.started_at);
    const eta = j.remaining_s !== null && j.remaining_s !== undefined ? new Date(Date.now() + j.remaining_s * 1000) : null;
    const kv = (k: string, v: string, cls = '') => h('div', { class: cls }, h('span', null, k), h('b', null, v));
    stats.append(
      kv('LAYER', `${j.layer ?? '--'} / ${j.layer_count ?? '--'}`),
      kv('Z', `${fmtNum(j.z, 2)} mm`),
      kv('ELAPSED', fmtDuration(j.elapsed_s ?? (started ? (Date.now() - started) / 1000 : null))),
      kv('REMAINING', fmtDuration(j.remaining_s), 'hl'),
      kv('ETA', eta ? eta.toTimeString().slice(0, 5) : '--'),
      kv('FILAMENT', j.filament_used_mm ? `${(j.filament_used_mm / 1000).toFixed(2)} m` : '--'),
    );
    reason.hidden = !j.paused_reason;
    reason.textContent = j.paused_reason ? `PAUSED · ${j.paused_reason}` : '';
    const paused = j.state === 'paused' || j.state === 'pausing';
    pauseBtn.hidden = paused;
    resumeBtn.hidden = !paused;
  };
  store.job.on(render);
  return p;
}
