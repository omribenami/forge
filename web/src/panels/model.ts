// Model panel: identity + analysis readout, transform tools (scale/rotate/lay flat/cut/mirror/emboss/undo),
// version history and slicing (options → slice.progress ring → result with view/print).
import { api, authUrl, errText } from '../net/api';
import { store } from '../store';
import type { Shell } from '../hud/shell';
import { projectorUrl, type Commander } from '../commands';
import type { GcodeFile, JobState, Model, Profile } from '../types';
import { ago, armConfirm, clear, fmtDuration, fmtNum, h } from '../util';
import { btn, panel, Ring, type PanelRefs } from '../hud/widgets';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;

export function buildModel(shell: Shell, cmd: Commander, notify: Notify, reload: (id: string) => void): PanelRefs {
  const p = panel('model', '02', 'MODEL', 'model');
  const empty = h('div', { class: 'empty' }, 'No model loaded.');
  const ident = h('div', { class: 'm-ident' });
  const analysis = h('div', { class: 'm-analysis' });
  const tools = h('div', { class: 'm-tools' });
  const versions = h('div', { class: 'm-versions' });
  const slice = h('div', { class: 'm-slice' });
  const section = (title: string, body: HTMLElement, open = true) => {
    const d = h('details', { class: 'sect', open }, h('summary', null, title), body);
    return d;
  };
  const stage = h('select', { class: 'inp wide', 'aria-label': 'Projector view' },
    h('option', { value: 'playground' }, 'Playground'),
    h('option', { value: 'plate' }, 'Build plate'),
    h('option', { value: 'sliced' }, 'Selected toolpath'),
    h('option', { value: 'live' }, 'Current print'));
  const project = async (local: boolean) => {
    const view = stage.value;
    const job = store.job.value;
    const model = store.model.value?.id;
    const gcode = store.gcode.value?.id;
    if (view === 'live' && (!job?.gcode_id || ['done', 'failed', 'cancelled'].includes(job.state)))
      return notify('warn', 'No active print');
    if (view === 'sliced' && !gcode) return notify('warn', 'View a toolpath first');
    const mesh = view === 'plate' || view === 'playground';
    if (mesh && !model) return notify('warn', 'Load a model first');
    const mid = mesh ? model : undefined;
    const gid = view === 'live' ? job?.gcode_id : view === 'sliced' ? gcode : undefined;
    if (local) {
      window.open(projectorUrl(view, mid, gid, view === 'live' ? job?.id : undefined), '_blank', 'noopener');
      return;
    }
    try {
      await api.post('/api/viewer/command', { target: 'projector', cmd: 'project',
        args: { stage: view, model_id: mid, gcode_id: gid } });
      notify('info', 'View sent to connected projectors');
    } catch (e) { notify('error', errText(e)); }
  };
  const indicator = h('span', { class: 'projector-count' });
  const connection = h('p', { class: 'projector-note' });
  const open = btn('PROJECTOR', () => {
    shell.reveal('model');
    projectionSection.open = true;
    const scroller = shell.layout === 'phone' ? shell.sheetBody : shell.leftBody;
    scroller.scrollTop = 0;
    stage.focus({ preventScroll: true });
  }, 'projector-launch');
  open.append(indicator);
  const placeButton = () => {
    const host = shell.layout === 'phone' ? shell.topbar : shell.leftTabs;
    if (open.parentElement !== host) host.append(open);
  };
  shell.onLayout(placeButton);
  const send = btn('SEND TO PROJECTOR', () => void project(false), 'small primary');
  store.displays.on(displays => {
    const count = displays.filter(d => d.kind === 'projector').length;
    indicator.textContent = String(count);
    open.classList.toggle('connected', count > 0);
    send.disabled = count === 0;
    connection.textContent = count ? count + ' connected · sends to all projectors' : 'No projector connected. Open projector mode on the second screen or use Omarchy to wake it.';
  });
  const projection = h('div', { class: 'projector-options' }, connection,
    h('a', { href: '/?display=projector&boot=0', target: '_blank', rel: 'noopener' }, 'OPEN PROJECTOR MODE ↗'),
    stage, h('div', { class: 'trow end' },
    btn('OPEN IN TAB', () => void project(true), 'small ghost'),
    send));
  const projectionSection = section('PROJECTOR', projection);
  p.body.append(projectionSection, empty, ident, section('ANALYSIS', analysis), section('TRANSFORM', tools), section('SLICE', slice), section('VERSIONS', versions, false));

  // ------------------------------------------------------------ transform tools
  let busy = false;
  const transform = async (ops: Record<string, unknown>[], label: string) => {
    const m = store.model.value;
    if (!m || busy) return;
    busy = true;
    tools.classList.add('busy');
    try {
      const res = await api.post<Model>(`/api/models/${encodeURIComponent(m.id)}/transform`, { ops });
      store.model.set(res);
      notify('info', `${label} → v${res.version}`);
      reload(res.id);
    } catch (e) {
      notify('error', `${label} failed: ${errText(e)}`);
    } finally {
      busy = false;
      tools.classList.remove('busy');
    }
  };
  const instruction = h('input', { class: 'inp wide', placeholder: 'Describe a change to the generated design' });
  tools.append(instruction, btn('EDIT DESIGN', () => {
    if (instruction.value.trim()) void transform([{ op: 'edit', instruction: instruction.value.trim() }], 'Design edit');
  }, 'small'));
  const undo = async () => {
    const m = store.model.value;
    if (!m || busy) return;
    busy = true;
    try {
      const res = await api.post<Model>(`/api/models/${encodeURIComponent(m.id)}/undo`);
      store.model.set(res);
      notify('info', `Undo → v${res.version}`);
      reload(res.id);
    } catch (e) {
      notify('error', `Undo failed: ${errText(e)}`);
    } finally {
      busy = false;
    }
  };
  const axisSel = (v = 'z') => h('select', { class: 'inp' }, ...['x', 'y', 'z'].map((a) => h('option', { value: a, selected: a === v }, a.toUpperCase())));
  const num = (v: string, w = '5.5em', step = 'any') => h('input', { class: 'inp', type: 'number', value: v, step, style: { width: w } });

  const sizeIn = num('50'), sizeAxis = axisSel('z');
  const factorIn = num('1.5', '4.5em');
  const cutAxis = axisSel('z'), cutAt = num('10', '4em'), cutKeep = h('select', { class: 'inp' }, ...['below', 'above', 'both'].map((k) => h('option', { value: k }, k.toUpperCase())));
  const embossText = h('input', { class: 'inp', type: 'text', placeholder: 'TEXT', style: { width: '6.5em' } });
  const embossFace = h('select', { class: 'inp' }, ...['top', 'front', 'back', 'left', 'right'].map((f) => h('option', { value: f }, f.toUpperCase())));
  const embossDepth = num('0.8', '3.4em'), embossSize = num('8', '3.4em');
  embossDepth.title = 'depth mm';
  embossSize.title = 'letter size mm';
  const row = (label: string, ...kids: (Node | null)[]) => h('div', { class: 'trow' }, h('span', { class: 'tl' }, label), h('div', { class: 'tc' }, ...kids));
  tools.append(
    row('SCALE TO', sizeIn, h('span', { class: 'u' }, 'mm'), sizeAxis,
      btn('SET', () => transform([{ op: 'scale', size_mm: { [sizeAxis.value]: Number(sizeIn.value) }, uniform: true }], `Scale ${sizeAxis.value.toUpperCase()}=${sizeIn.value} mm`), 'small')),
    row('SCALE ×', factorIn, btn('APPLY', () => transform([{ op: 'scale', factor: Number(factorIn.value) }], `Scale ×${factorIn.value}`), 'small'),
      btn('½', () => transform([{ op: 'scale', factor: 0.5 }], 'Scale ×0.5'), 'small ghost'), btn('2×', () => transform([{ op: 'scale', factor: 2 }], 'Scale ×2'), 'small ghost')),
    row('ROTATE 90°', ...(['x', 'y', 'z'] as const).map((a) => btn(a.toUpperCase(), () => transform([{ op: 'rotate', axis: a, degrees: 90 }], `Rotate ${a.toUpperCase()} 90°`), 'small'))),
    row('MIRROR', ...(['x', 'y', 'z'] as const).map((a) => btn(a.toUpperCase(), () => transform([{ op: 'mirror', axis: a }], `Mirror ${a.toUpperCase()}`), 'small'))),
    row('ORIENT', btn('LAY FLAT', () => transform([{ op: 'lay_flat' }], 'Lay flat'), 'small'), btn('CENTER', () => transform([{ op: 'center' }], 'Center'), 'small')),
    row('CUT', cutAxis, h('span', { class: 'u' }, '@'), cutAt, cutKeep,
      btn('CUT', () => transform([{ op: 'cut', axis: cutAxis.value, at_mm: Number(cutAt.value), keep: cutKeep.value }], `Cut ${cutAxis.value.toUpperCase()}@${cutAt.value}`), 'small')),
    row('EMBOSS', embossText, embossFace, embossDepth, embossSize,
      btn('GO', () => {
        if (!embossText.value.trim()) return notify('warn', 'Type the text to emboss first.');
        void transform([{ op: 'emboss_text', text: embossText.value.trim(), face: embossFace.value, depth_mm: Number(embossDepth.value), size_mm: Number(embossSize.value) }], `Emboss "${embossText.value.trim()}"`);
      }, 'small')),
    h('div', { class: 'trow end' }, btn('↶ UNDO', undo, 'ghost'), btn('◫ DIMENSIONS', () => cmd.act('annotate', { on: !store.view.value.annotate }), 'ghost')),
  );

  // ------------------------------------------------------------ slicing
  const profile = h('select', { class: 'inp wide' }, h('option', { value: '' }, 'DEFAULT PROFILE'));
  const layerH = h('select', { class: 'inp' }, ...['0.12', '0.16', '0.20', '0.28'].map((v) => h('option', { value: v, selected: v === '0.20' }, `${v} mm`)));
  const infill = h('input', { class: 'slider', type: 'range', min: '0', max: '100', step: '5', value: '20' });
  const infillVal = h('b', null, '20%');
  infill.addEventListener('input', () => { infillVal.textContent = `${infill.value}%`; });
  const supports = h('input', { type: 'checkbox' });
  const brim = h('input', { type: 'checkbox' });
  const nozzle = num('', '4.5em'), bedT = num('', '4.5em');
  nozzle.placeholder = 'auto';
  bedT.placeholder = 'auto';
  const ring = new Ring(96, 'slice-ring');
  const sliceMsg = h('div', { class: 'slice-msg' });
  const result = h('div', { class: 'slice-result' });
  const sliceBtn = btn('▶ SLICE', async () => {
    const m = store.model.value;
    if (!m) return;
    const overrides: Record<string, unknown> = { layer_height: Number(layerH.value), infill_percent: Number(infill.value), supports: supports.checked, brim: brim.checked };
    if (nozzle.value) overrides.nozzle_temp = Number(nozzle.value);
    if (bedT.value) overrides.bed_temp = Number(bedT.value);
    store.slice.set({ model_id: m.id, progress: 0, message: 'Queued' });
    try {
      const body: Record<string, unknown> = { overrides };
      if (profile.value) body.profile = profile.value;
      const res = await api.post<GcodeFile | { ok: boolean }>(`/api/models/${encodeURIComponent(m.id)}/slice`, body);
      if (res && (res as GcodeFile).id) store.lastSlice.set(res as GcodeFile);
    } catch (e) {
      store.slice.set(null);
      notify('error', `Slice failed: ${errText(e)}`);
    }
  }, 'primary');
  slice.append(
    h('div', { class: 'srow' }, h('span', null, 'PROFILE'), profile),
    h('div', { class: 'srow' }, h('span', null, 'LAYER'), layerH, h('span', null, 'INFILL'), infill, infillVal),
    h('div', { class: 'srow' }, h('label', { class: 'chk' }, supports, ' SUPPORTS'), h('label', { class: 'chk' }, brim, ' BRIM'),
      h('span', null, 'NOZZLE'), nozzle, h('span', null, 'BED'), bedT),
    h('div', { class: 'srow go' }, sliceBtn, h('div', { class: 'slice-prog' }, ring.el, sliceMsg)),
    result,
  );
  let profilesLoaded = false;
  const loadProfiles = async () => {
    if (profilesLoaded) return;
    profilesLoaded = true;
    try {
      const list = await api.get<Profile[]>('/api/profiles');
      for (const pr of list || []) profile.append(h('option', { value: pr.id }, pr.name || pr.id));
    } catch { profilesLoaded = false; }
  };

  store.slice.on((s) => {
    const m = store.model.value;
    const mine = s && (!m || s.model_id === m.id);
    slice.classList.toggle('slicing', !!mine && s!.progress < 1);
    ring.set(mine ? s!.progress : 0, null, mine ? `${Math.round(s!.progress * 100)}%` : '--', mine ? 'SLICING' : 'IDLE');
    sliceMsg.textContent = mine ? s!.message || '' : '';
  });
  store.lastSlice.on((g) => {
    clear(result);
    const m = store.model.value;
    if (!g || (m && g.model_id && g.model_id !== m.id)) return;
    const startBtn = btn('▶ PRINT', () => {}, 'primary');
    armConfirm(startBtn, 'CONFIRM PRINT', async () => {
      try {
        await api.post<JobState>('/api/jobs', { gcode_id: g.id });
        notify('info', `Print started: ${g.name}`);
        cmd.act('live');
      } catch (e) {
        notify('error', `Cannot start: ${errText(e)}`);
      }
    });
    result.append(
      h('div', { class: 'sr-head' }, h('b', null, g.name), h('span', null, g.slicer || '')),
      h('div', { class: 'sr-grid' },
        h('div', null, h('span', null, 'TIME'), h('b', null, fmtDuration(g.est_seconds))),
        h('div', null, h('span', null, 'FILAMENT'), h('b', null, g.filament_g ? `${fmtNum(g.filament_g, 1)} g` : '--')),
        h('div', null, h('span', null, 'LAYERS'), h('b', null, String(g.layer_count ?? '--'))),
        h('div', null, h('span', null, 'HEIGHT'), h('b', null, g.max_z ? `${fmtNum(g.max_z, 1)} mm` : '--'))),
      h('div', { class: 'trow end' }, btn('◈ VIEW TOOLPATH', () => cmd.act('load_gcode', { gcode_id: g.id }), 'ghost'), startBtn),
    );
  });

  // ------------------------------------------------------------ render model info
  store.model.on((m) => {
    empty.hidden = !!m;
    for (const el of [ident, analysis, tools, versions, slice]) (el.closest('details') || el).toggleAttribute('hidden', !m);
    ident.hidden = !m;
    p.status.textContent = m ? `V${m.version}` : '';
    clear(ident);
    clear(analysis);
    clear(versions);
    if (!m) return;
    void loadProfiles();
    ident.append(
      m.thumbnail_url ? h('img', { class: 'thumb', src: authUrl(m.thumbnail_url), alt: '' }) : h('div', { class: 'thumb ph' }),
      h('div', { class: 'id-txt' },
        h('b', null, m.title),
        h('span', null, [m.source?.toUpperCase(), m.author, m.license].filter(Boolean).join(' · ')),
        m.description ? h('p', null, m.description) : null,
        h('div', { class: 'id-links' },
          h('a', { href: authUrl(`/api/models/${encodeURIComponent(m.id)}/stl`), download: `${m.id}.stl` }, '⤓ STL'),
          m.source_url ? h('a', { href: m.source_url, target: '_blank', rel: 'noopener' }, '↗ SOURCE') : null)),
    );
    const a = m.analysis;
    if (a) {
      const fits = a.fits_bed !== false;
      analysis.append(
        h('div', { class: 'dims' },
          ...(['x', 'y', 'z'] as const).map((k) => h('div', { class: `dim ${k}` }, h('span', null, k.toUpperCase()), h('b', null, fmtNum(a.bbox_mm?.[k], 1)), h('small', null, 'mm')))),
        h('div', { class: 'agrid' },
          h('div', null, h('span', null, 'VOLUME'), h('b', null, `${fmtNum(a.volume_cm3, 1)} cm³`)),
          h('div', null, h('span', null, 'FILAMENT'), h('b', null, a.est_filament_g !== undefined ? `${fmtNum(a.est_filament_g, 0)} g` : '--')),
          h('div', null, h('span', null, 'PRINT'), h('b', null, a.est_print_minutes ? fmtDuration(a.est_print_minutes * 60) : '--')),
          h('div', null, h('span', null, 'TRIANGLES'), h('b', null, a.triangles ? a.triangles.toLocaleString('en') : '--')),
          h('div', null, h('span', null, 'OVERHANG'), h('b', null, a.overhang_ratio !== undefined ? `${Math.round(a.overhang_ratio * 100)}%` : '--')),
          h('div', { class: a.watertight === false ? 'bad' : 'good' }, h('span', null, 'WATERTIGHT'), h('b', null, a.watertight === false ? 'NO' : 'YES')),
          h('div', { class: fits ? 'good' : 'bad' }, h('span', null, 'FITS BED'), h('b', null, fits ? 'YES' : 'NO'))),
        h('ul', { class: 'issues' }, ...(a.issues || []).map((i) => h('li', { class: i.level }, h('i'), i.text))),
      );
    } else analysis.append(h('div', { class: 'muted' }, 'No analysis yet.'));
    const vs = [...(m.versions || [])].reverse();
    versions.append(h('ol', { class: 'vlist' }, ...vs.map((v) => h('li', { class: v.n === m.version ? 'on' : '' },
      h('span', { class: 'vn' }, `v${v.n}`), h('span', null, v.op_summary || '—'), h('small', null, ago(v.created_at))))));
    if (store.lastSlice.value && store.lastSlice.value.model_id !== m.id) store.lastSlice.set(store.lastSlice.value);
  });
  return p;
}
