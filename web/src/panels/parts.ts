// Parts panel: every part of the loaded model (name, function, volume); click to fly to it, ISO to isolate.
// The focused/selected part gets a detail card (description, print notes, size).
import { api, errText } from '../net/api';
import { store } from '../store';
import type { Commander } from '../commands';
import type { Viewer } from '../viewer/viewer';
import { add, clear, fmtNum, h } from '../util';
import { btn, panel, type PanelRefs } from '../hud/widgets';

export function buildParts(viewer: Viewer, cmd: Commander, notify: (l: 'info' | 'warn' | 'error', t: string) => void): PanelRefs {
  const p = panel('parts', '01', 'PARTS', 'parts');
  const explain = btn('EXPLAIN', async () => {
    const m = store.model.value;
    if (!m) return;
    explain.classList.add('busy');
    try {
      await api.post(`/api/models/${encodeURIComponent(m.id)}/parts/explain`);
      notify('info', 'Analysing parts — names and explanations will appear shortly.');
    } catch (e) {
      notify('error', `Explain failed: ${errText(e)}`);
    } finally {
      setTimeout(() => explain.classList.remove('busy'), 1200);
    }
  }, 'ghost small', 'Ask the AI to name and explain each part');
  const all = btn('ALL', () => cmd.act('show_all'), 'ghost small', 'Show all parts');
  p.actions.append(explain, all);
  const list = h('ol', { class: 'parts-list' });
  const detail = h('div', { class: 'part-detail' });
  const empty = h('div', { class: 'empty' }, 'No model on the table. Open the LIBRARY to find, import or generate one.');
  p.body.append(empty, list, detail);
  detail.hidden = true;

  let sig = '';
  const rows = new Map<string, HTMLElement>();
  const renderList = () => {
    const m = viewer.model;
    const s = m ? `${m.info.id}:${m.info.version}:${m.parts.map((x) => `${x.id}|${x.info.name}|${x.info.function}`).join(',')}` : '';
    if (s === sig) return;
    sig = s;
    clear(list);
    rows.clear();
    empty.hidden = !!m;
    p.status.textContent = m ? `${m.parts.length}` : '';
    if (!m) return;
    for (const part of m.parts) {
      const iso = h('button', { class: 'mini', type: 'button', title: 'Isolate' }, 'ISO');
      iso.addEventListener('click', (e) => { e.stopPropagation(); cmd.act('isolate_part', { part_id: part.id }); });
      const row = h('li', { class: 'part-row', dataset: { id: part.id } },
        h('i', { class: 'sw', style: { background: `#${part.holoColor.getHexString()}`, color: `#${part.holoColor.getHexString()}` } }),
        h('span', { class: 'tag' }, `P${String(part.index + 1).padStart(2, '0')}`),
        h('div', { class: 'nm' }, h('b', null, part.info.name || part.id), h('small', null, part.info.function || '—')),
        h('span', { class: 'vol' }, part.info.volume_cm3 !== undefined ? `${fmtNum(part.info.volume_cm3, 1)} cm³` : ''),
        iso,
      );
      row.addEventListener('click', () => cmd.act('focus_part', { part_id: part.id }));
      row.addEventListener('pointerenter', () => viewer.setHover(part.id));
      row.addEventListener('pointerleave', () => viewer.setHover(null));
      rows.set(part.id, row);
      list.append(row);
    }
  };

  let detailFor = '';
  const renderDetail = () => {
    const v = store.view.value;
    const id = v.focus || v.selected;
    for (const [rid, row] of rows) {
      row.classList.toggle('on', rid === id);
      row.classList.toggle('dim', !!v.focus && v.isolated && rid !== v.focus);
    }
    const part = id ? viewer.model?.byId.get(id) : null;
    const key = part ? `${part.id}:${part.info.name}:${part.info.description}:${v.isolated}` : '';
    if (key === detailFor) return;
    detailFor = key;
    clear(detail);
    detail.hidden = !part;
    if (!part) return;
    const size = part.box.getSize(new (part.center.constructor as any)());
    const row = rows.get(part.id);
    row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    add(detail,
      h('div', { class: 'pd-head' },
        h('span', { class: 'tag' }, `P${String(part.index + 1).padStart(2, '0')}`),
        h('b', null, part.info.name || part.id),
        h('button', { class: 'mini', type: 'button', onclick: () => cmd.act(v.isolated ? 'show_all' : 'isolate_part', { part_id: part.id }) }, v.isolated ? 'SHOW ALL' : 'ISOLATE'),
        h('button', { class: 'mini', type: 'button', onclick: () => cmd.act('highlight_part', { part_id: part.id }) }, 'PULSE')),
      part.info.function ? h('div', { class: 'pd-fn' }, part.info.function) : null,
      part.info.description ? h('p', null, part.info.description) : h('p', { class: 'muted' }, 'No explanation yet — press EXPLAIN.'),
      part.info.print_notes ? h('div', { class: 'pd-notes' }, h('span', null, 'PRINT NOTES'), part.info.print_notes) : null,
      h('div', { class: 'pd-grid' },
        h('div', null, h('span', null, 'SIZE'), h('b', null, `${fmtNum(size.x, 1)} × ${fmtNum(size.y, 1)} × ${fmtNum(size.z, 1)} mm`)),
        h('div', null, h('span', null, 'VOLUME'), h('b', null, part.info.volume_cm3 !== undefined ? `${fmtNum(part.info.volume_cm3, 2)} cm³` : '--'))),
    );
  };

  viewer.onChange(() => { renderList(); renderDetail(); });
  store.view.on(renderDetail);
  return p;
}
