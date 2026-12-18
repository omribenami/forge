// Project panel: a multi-file print (parts, versions, sizes) as a checklist — status per item (pending dim,
// sliced cyan, printing pulsing, done green ✓, failed red), copies "2/3", per-item time/grams, totals and an
// overall progress ring. Tap an item to load its model. The project of the shown model is the active one,
// else the most recent. Also the one-line kiosk/projector summary under the spec dock.
import { api, authUrl, errText } from '../net/api';
import { store } from '../store';
import type { Commander } from '../commands';
import type { Project, ProjectItem } from '../types';
import { add, armConfirm, clear, h } from '../util';
import { btn, panel, Ring, type PanelRefs } from '../hud/widgets';

const ICON: Record<string, string> = { pending: '○', sliced: '◆', printing: '▶', done: '✓', failed: '✕', skipped: '–' };
const WORD: Record<string, string> = {
  pending: 'TO DO', sliced: 'SLICED · READY', printing: 'PRINTING', done: 'DONE', failed: 'FAILED · REPRINT', skipped: 'SKIPPED',
};
const JOB_ACTIVE = ['starting', 'printing', 'pausing', 'paused', 'resuming', 'cancelling'];

const itemName = (it: ProjectItem) => it.label || it.name;

/** Compact duration: 25m · 1h05 · 2d 3h. */
function dur(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 60) return `${m}m`;
  const hh = Math.floor(m / 60), mm = m % 60;
  if (hh < 48) return `${hh}h${String(mm).padStart(2, '0')}`;
  return `${Math.floor(hh / 24)}d ${hh % 24}h`;
}

const grams = (g: number | null | undefined) => (g === null || g === undefined || !Number.isFinite(g) ? '--' : `${g < 100 ? g.toFixed(1) : Math.round(g)} g`);

function shownModelId(): string | null {
  return store.model.value?.id ?? store.gcode.value?.model_id ?? null;
}

const recency = (p: Project) => Number(p.updated_at ?? p.created_at ?? 0);

/** The project to show: the one holding the model on screen, else the most recently changed one. */
export function activeProject(pinned: string | null = null): Project | null {
  const list = store.projects.value;
  if (!list.length) return null;
  if (pinned) {
    const p = list.find((x) => x.id === pinned);
    if (p) return p;
  }
  const mid = shownModelId();
  const sorted = [...list].sort((a, b) => recency(b) - recency(a));
  return (mid && sorted.find((p) => p.items.some((it) => it.model_id === mid))) || sorted[0];
}

let loading: Promise<void> | null = null;
/** Fetch every project once (and again after a reconnect). */
export function loadProjects(): Promise<void> {
  loading ??= api.get<Project[]>('/api/projects')
    .then((list) => { if (Array.isArray(list)) store.projects.set(list); })
    .catch(() => { /* an older server without projects: the panel stays empty */ })
    .finally(() => { loading = null; });
  return loading;
}

/** `project.updated` over the WebSocket: the whole project, or {id, deleted}. */
export function projectUpdated(p: Project | { id: string; deleted: true }): void {
  if (!p || !p.id) return;
  const rest = store.projects.value.filter((x) => x.id !== p.id);
  store.projects.set('deleted' in p && p.deleted ? rest : [p as Project, ...rest]);
}

export function buildProject(cmd: Commander, notify: (level: 'info' | 'error', text: string) => void): PanelRefs {
  const p = panel('project', '07', 'PROJECT', 'project');
  const pick = h('select', { class: 'inp pj-pick', title: 'Projects' });
  p.actions.append(pick);
  const ring = new Ring(112, 'pj-ring');
  const title = h('div', { class: 'pj-title' });
  const src = h('div', { class: 'pj-src' });
  const stats = h('div', { class: 'jstats pj-stats' });
  const list = h('ol', { class: 'pj-list' });
  const empty = h('div', { class: 'empty' }, 'Choose library models to track parts and quantities as they print.');
  const top = h('div', { class: 'pj-top' }, ring.el, h('div', { class: 'pj-side' }, title, src, stats));
  const name = h('input', { class: 'inp wide', placeholder: 'Project title' });
  const choices = h('div', { style: { maxHeight: '14em', overflow: 'auto' } });
  const selected = new Set<string>();
  store.models.on(models => {
    for (const id of selected) if (!models.some(m => m.id === id)) selected.delete(id);
    choices.replaceChildren(...models.map(m => h('label', { class: 'trow' },
      h('input', { type: 'checkbox', checked: selected.has(m.id), onchange: (e: Event) => {
        if ((e.target as HTMLInputElement).checked) selected.add(m.id);
        else selected.delete(m.id);
      } }), m.title)));
  });
  const create = btn('CREATE PROJECT', async () => {
    if (!selected.size) return notify('error', 'Select at least one library model');
    create.disabled = true;
    try {
      const pr = await api.post<Project>('/api/projects', { title: name.value.trim(), model_ids: [...selected] });
      pinned = pr.id;
      pinnedFor = shownModelId();
      selected.clear();
      choices.querySelectorAll('input').forEach(input => { input.checked = false; });
      name.value = '';
      form.open = false;
      projectUpdated(pr);
    } catch (e) { notify('error', errText(e)); }
    finally { create.disabled = false; }
  }, 'small primary');
  const form = h('details', { class: 'sect' }, h('summary', null, 'NEW PROJECT'), name, choices, create);
  const edit = h('details', { class: 'sect' }, h('summary', null, 'EDIT PARTS'));
  const editor = h('div');
  edit.append(editor);
  let editing: Project | null = null;
  edit.ontoggle = () => {
    if (!edit.open || !editing) return;
    const pr = editing;
    clear(editor);
    const path = '/api/projects/' + encodeURIComponent(pr.id);
    for (const it of pr.items) {
      const qty = h('input', { class: 'inp', type: 'number', min: 1, value: it.quantity, style: { width: '5em' } });
      const done = h('input', { class: 'inp', type: 'number', min: 0, value: it.done_count, style: { width: '5em' } });
      const note = h('input', { class: 'inp wide', value: it.note || '', placeholder: 'Part note' });
      const state = h('select', { class: 'inp' }, ...Object.keys(WORD).map(key =>
        h('option', { value: key, selected: key === it.status }, key)));
      editor.append(h('b', null, itemName(it)), h('div', { class: 'trow' }, 'Copies', qty, 'Done', done), note,
        h('div', { class: 'trow' }, state, btn('SAVE', async () => {
          const changes = { quantity: qty.valueAsNumber, done_count: done.valueAsNumber, status: state.value, note: note.value };
          const patch = Object.fromEntries(Object.entries(changes).filter(([k, v]) => v !== it[k as keyof ProjectItem]));
          if (!Object.keys(patch).length) return;
          try {
            projectUpdated(await api.patch<Project>(path + '/items/' + it.n, patch));
            edit.open = false;
          } catch (e) { notify('error', errText(e)); }
        }, 'small')));
    }
    const remove = btn('DELETE PROJECT', () => {}, 'small danger');
    armConfirm(remove, 'KEEP MODELS & DELETE?', async () => {
      try {
        await api.del(path);
        projectUpdated({ id: pr.id, deleted: true });
      } catch (e) { notify('error', errText(e)); }
    });
    editor.append(remove);
  };
  p.body.append(form, empty, top, edit, list);

  let pinned: string | null = null;
  let pinnedFor: string | null = null;     // the shown model when the pick was made: a new model unpins
  pick.addEventListener('change', () => { pinned = pick.value || null; pinnedFor = shownModelId(); render(); });

  const kv = (k: string, v: string, cls = '') => h('div', { class: cls }, h('span', null, k), h('b', null, v));

  const render = () => {
    if (pinned && pinnedFor !== shownModelId()) pinned = null;
    const all = [...store.projects.value].sort((a, b) => recency(b) - recency(a));
    const pr = activeProject(pinned);
    if (editing?.id !== pr?.id) edit.open = false;
    editing = pr ?? null;
    edit.hidden = !pr;
    empty.hidden = !!pr;
    top.hidden = list.hidden = !pr;
    pick.hidden = all.length < 2;
    clear(pick);
    for (const x of all) pick.append(h('option', { value: x.id, selected: x.id === pr?.id }, x.title));
    p.status.textContent = pr ? `${pr.progress.items_done}/${pr.progress.items_total}` : '';
    p.status.className = `ps ${pr && pr.progress.items_total && pr.progress.items_done >= pr.progress.items_total ? 'live' : ''}`;
    clear(list);
    clear(stats);
    if (!pr) return;
    const job = store.job.value;
    const printing = pr.items.find((it) => it.status === 'printing');
    const jobFrac = printing && job && JOB_ACTIVE.includes(job.state) && (job.gcode_id === printing.gcode_id || printing.job_ids?.includes(job.id)) ? job.progress : null;
    ring.set(pr.progress.fraction, jobFrac, `${pr.progress.items_done}/${pr.progress.items_total}`, 'PARTS DONE');
    title.textContent = pr.title;
    src.textContent = [pr.source === 'library' ? 'LIBRARY' : `${pr.source.toUpperCase()} ${pr.source_id ?? ''}`.trim(),
      pr.importing ? `IMPORTING ${pr.importing}` : ''].filter(Boolean).join(' · ');
    const t = pr.totals, est = t.estimated ? '~' : '';
    const next = pr.items.find((it) => it.n === pr.next_item);
    stats.append(
      kv('TIME LEFT', t.remaining_seconds ? `${est}${dur(t.remaining_seconds)}` : pr.progress.fraction >= 1 ? 'DONE' : '--', 'hl'),
      kv('FILAMENT LEFT', t.remaining_g ? `${est}${grams(t.remaining_g)}` : '--'),
      kv('TOTAL', `${est}${dur(t.est_seconds)} · ${grams(t.filament_g)}`),
      kv('NEXT', next ? itemName(next) : pr.progress.fraction >= 1 ? 'ALL DONE' : '--'),
    );
    const mid = shownModelId();
    for (const it of pr.items) {
      const status = it.importing ? 'importing' : it.error ? 'failed' : it.status;
      const sub = it.importing ? 'IMPORTING…' : it.error ? it.error : [WORD[it.status] ?? it.status, it.note].filter(Boolean).join(' · ');
      const copies = it.quantity > 1 ? h('span', { class: 'pj-q', title: 'printed / copies' }, `${Math.min(it.done_count, it.quantity)}/${it.quantity}`) : h('span');
      const thumb = it.thumbnail_url ? h('img', { class: 'pj-th', src: authUrl(it.thumbnail_url), alt: itemName(it), loading: 'lazy' }) : h('i', { class: 'pj-th' });
      const row = h('li', {
        class: `pj-row s-${status}${it.model_id && it.model_id === mid ? ' on' : ''}${it.n === pr.next_item ? ' next' : ''}`,
        title: it.name,
      },
        h('span', { class: 'pj-ic' }, it.importing ? '◌' : ICON[it.status] ?? '○'),
        h('span', { class: 'tag' }, String(it.n).padStart(2, '0')),
        thumb,
        h('div', { class: 'nm' }, h('b', null, itemName(it)), h('small', null, sub)),
        copies,
        h('div', { class: 'pj-est' }, h('b', null, `${it.est ? '~' : ''}${dur(it.est_seconds)}`), h('small', null, grams(it.filament_g))),
      );
      if (it.model_id) row.addEventListener('click', () => cmd.act('load_model', { model_id: it.model_id }));
      else row.classList.add('nolink');
      list.append(row);
    }
  };
  for (const sig of [store.projects, store.model, store.gcode, store.job] as const) {
    (sig as { on: (fn: () => void, lazy?: boolean) => void }).on(render, true);
  }
  render();
  return p;
}

/** Kiosk/projector: "PROJECT 3/8 PARTS DONE · NEXT: tail", placed under the spec dock by main.ts. */
export function buildProjectLine(): HTMLElement {
  const el = h('div', { class: 'pj-line' });
  const render = () => {
    const pr = activeProject();
    const mid = shownModelId();
    const mine = !!pr && !!mid && pr.items.some((it) => it.model_id === mid);
    const finished = !!pr && pr.progress.items_total > 0 && pr.progress.items_done >= pr.progress.items_total;
    // a finished project only shows next to its own models
    el.classList.toggle('on', !!pr && (mine || !finished));
    if (!pr) return;
    const next = pr.items.find((it) => it.n === pr.next_item);
    const printing = pr.items.find((it) => it.status === 'printing');
    clear(el);
    add(el,
      h('i'),
      h('b', null, 'PROJECT'),
      h('span', { class: 'n' }, `${pr.progress.items_done}/${pr.progress.items_total}`),
      h('span', null, 'PARTS DONE'),
      printing ? h('span', { class: 'sep' }, '·') : false,
      printing ? h('span', { class: 'pr' }, `PRINTING: ${itemName(printing)}`) : false,
      next ? h('span', { class: 'sep' }, '·') : false,
      next ? h('span', { class: 'nx' }, `NEXT: ${itemName(next)}`) : finished ? h('span', { class: 'nx' }, '· COMPLETE') : false,
    );
  };
  for (const sig of [store.projects, store.model, store.gcode] as const) {
    (sig as { on: (fn: () => void, lazy?: boolean) => void }).on(render, true);
  }
  render();
  return el;
}
