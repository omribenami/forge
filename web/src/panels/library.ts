// Library: search the model sites (holographic result cards → detail → import a file), generate from a
// text prompt, upload STL/3MF (button or drag & drop anywhere), the model list and the G-code list.
import { api, authUrl, errText } from '../net/api';
import { store } from '../store';
import type { Commander } from '../commands';
import type { GcodeFile, JobState, Model, SearchDetail, SearchHit } from '../types';
import { add, ago, armConfirm, clear, fmtBytes, fmtCount, fmtDuration, h } from '../util';
import { btn, panel, type PanelRefs } from '../hud/widgets';
import type { Shell } from '../hud/shell';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;
const SUGGEST = ['planetary gearbox', 'cable clip', 'headphone hook', 'calibration cube', 'fan duct'];
const ACCEPT = '.stl,.3mf,.obj,.step,.stp';

export function buildLibrary(shell: Shell, cmd: Commander, notify: Notify): PanelRefs {
  const p = panel('library', '03', 'LIBRARY', 'library');
  const q = h('input', { class: 'inp search', type: 'search', placeholder: 'SEARCH PRINTABLES · THINGIVERSE · MYMINIFACTORY', enterkeyhint: 'search' });
  const source = h('select', { class: 'inp' }, ...['all', 'printables', 'thingiverse', 'myminifactory'].map((s) => h('option', { value: s }, s.toUpperCase())));
  const results = h('div', { class: 'cards' });
  const detail = h('div', { class: 'hit-detail' });
  const status = h('div', { class: 'lib-status' });
  const suggest = h('div', { class: 'suggest' }, ...SUGGEST.map((s) => h('button', { class: 'chip-btn', type: 'button', onclick: () => { q.value = s; void search(); } }, s)));

  const go = btn('SEARCH', () => void search(), 'primary');
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') void search(); });

  let seq = 0;
  async function search(): Promise<void> {
    const text = q.value.trim();
    if (!text) return;
    const my = ++seq;
    status.textContent = 'SCANNING THE NETWORK…';
    status.className = 'lib-status busy';
    clear(results);
    detail.hidden = true;
    try {
      const hits = await api.get<SearchHit[]>(`/api/models/search?q=${encodeURIComponent(text)}&source=${source.value}&limit=24`);
      if (my !== seq) return;
      status.textContent = `${hits.length} RESULT${hits.length === 1 ? '' : 'S'} · "${text.toUpperCase()}"`;
      status.className = 'lib-status';
      hits.forEach((hit, i) => results.append(card(hit, i)));
    } catch (e) {
      if (my !== seq) return;
      status.textContent = `SEARCH FAILED · ${errText(e)}`;
      status.className = 'lib-status bad';
    }
  }

  function card(hit: SearchHit, i: number): HTMLElement {
    const c = h('button', { class: 'card', type: 'button', style: { animationDelay: `${i * 40}ms` } },
      h('div', { class: 'card-img' }, hit.thumbnail ? h('img', { src: authUrl(hit.thumbnail), alt: '', loading: 'lazy' }) : null, h('i', { class: 'scan' }),
        h('span', { class: `src ${hit.source}` }, hit.source.toUpperCase())),
      h('div', { class: 'card-txt' },
        h('b', null, hit.title),
        h('span', null, hit.author ? `by ${hit.author}` : ''),
        h('div', { class: 'card-stats' }, h('span', null, `♥ ${fmtCount(hit.likes)}`), h('span', null, `⤓ ${fmtCount(hit.downloads)}`), h('span', null, hit.license || ''))),
    );
    c.addEventListener('click', () => void openHit(hit));
    return c;
  }

  async function openHit(hit: SearchHit): Promise<void> {
    detail.hidden = false;
    clear(detail);
    detail.append(h('div', { class: 'muted' }, 'RETRIEVING…'));
    try {
      const d = await api.get<SearchDetail>(`/api/models/search/${encodeURIComponent(hit.source)}/${encodeURIComponent(hit.id)}`);
      clear(detail);
      const files = h('ul', { class: 'files' });
      for (const f of d.files || []) {
        const b = btn('IMPORT', () => void importHit(hit, f.index, b), 'small primary');
        files.append(h('li', null, h('span', null, f.name), h('small', null, fmtBytes(f.size)), b));
      }
      add(detail,
        h('div', { class: 'hd-top' },
          (d.images?.[0] || hit.thumbnail) ? h('img', { src: authUrl(d.images?.[0] || hit.thumbnail || ''), alt: '' }) : null,
          h('div', null, h('b', null, d.title || hit.title), h('span', null, [hit.source.toUpperCase(), d.author || hit.author, d.license || hit.license].filter(Boolean).join(' · ')),
            d.url || hit.url ? h('a', { href: d.url || hit.url, target: '_blank', rel: 'noopener' }, '↗ OPEN SOURCE PAGE') : null)),
        d.description ? h('p', null, d.description) : null,
        h('div', { class: 'hd-files' }, h('span', null, 'FILES'), files),
        h('div', { class: 'trow end' }, btn('IMPORT DEFAULT', () => void importHit(hit, undefined, null), 'ghost'), btn('CLOSE', () => { detail.hidden = true; }, 'ghost')),
      );
    } catch (e) {
      clear(detail);
      detail.append(h('div', { class: 'bad' }, `Could not open: ${errText(e)}`));
    }
  }

  async function importHit(hit: SearchHit, fileIndex: number | undefined, b: HTMLButtonElement | null): Promise<void> {
    b?.classList.add('busy');
    notify('info', `Importing "${hit.title}"…`);
    try {
      const body: Record<string, unknown> = { source: hit.source, id: hit.id };
      if (fileIndex !== undefined) body.file_index = fileIndex;
      const m = await api.post<Model>('/api/models/import', body);
      afterNewModel(m, `Imported "${m.title}"`);
    } catch (e) {
      notify('error', `Import failed: ${errText(e)}`);
    } finally {
      b?.classList.remove('busy');
    }
  }

  function afterNewModel(m: Model, msg: string): void {
    notify('info', msg);
    void refreshModels();
    cmd.act('load_model', { model_id: m.id });
    if (shell.layout !== 'phone') shell.openLibrary(false);
    else shell.setSheetTab('parts');
  }

  // ------------------------------------------------------------ generate
  const prompt = h('textarea', { class: 'inp', rows: 3, placeholder: 'Describe a part… e.g. "a wall hook for a 30 mm broom handle, 4 mm screw holes"' });
  const genBtn = btn('◇ GENERATE', async () => {
    const text = prompt.value.trim();
    if (!text) return;
    genBtn.classList.add('busy');
    gen.classList.add('busy');
    try {
      const m = await api.post<Model>('/api/models/generate', { prompt: text });
      prompt.value = '';
      afterNewModel(m, `Generated "${m.title}"`);
    } catch (e) {
      notify('error', `Generate failed: ${errText(e)}`);
    } finally {
      genBtn.classList.remove('busy');
      gen.classList.remove('busy');
    }
  }, 'primary');
  const gen = h('div', { class: 'gen' }, prompt, h('div', { class: 'trow end' }, h('span', { class: 'gen-note' }, 'AI WRITES OPENSCAD · FORGE RENDERS IT'), genBtn));

  // ------------------------------------------------------------ upload
  const file = h('input', { type: 'file', accept: ACCEPT, hidden: true });
  const drop = h('div', { class: 'dropzone' }, h('b', null, 'DROP STL / 3MF HERE'), h('span', null, 'or'), btn('BROWSE', () => file.click(), 'small'));
  file.addEventListener('change', () => { if (file.files?.[0]) void upload(file.files[0]); file.value = ''; });
  async function upload(f: File): Promise<void> {
    if (/\.gcode$/i.test(f.name)) {
      try {
        const g = await api.upload<GcodeFile>('/api/gcode/upload', f);
        notify('info', `G-code uploaded: ${g.name}`);
        void refreshGcodes();
        cmd.act('load_gcode', { gcode_id: g.id });
      } catch (e) { notify('error', `Upload failed: ${errText(e)}`); }
      return;
    }
    drop.classList.add('busy');
    notify('info', `Uploading ${f.name} (${fmtBytes(f.size)})…`);
    try {
      const m = await api.upload<Model>('/api/models/upload', f);
      afterNewModel(m, `Uploaded "${m.title}"`);
    } catch (e) {
      notify('error', `Upload failed: ${errText(e)}`);
    } finally {
      drop.classList.remove('busy');
    }
  }
  // drag & drop anywhere on the HUD
  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    depth++;
    document.body.classList.add('dragging-file');
  });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; document.body.classList.remove('dragging-file'); } });
  window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    depth = 0;
    document.body.classList.remove('dragging-file');
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    e.preventDefault();
    void upload(f);
  });

  // ------------------------------------------------------------ my models + gcode
  const mine = h('ul', { class: 'mlist' });
  const gl = h('ul', { class: 'mlist gcodes' });
  async function refreshModels(): Promise<void> {
    try { store.models.set(await api.get<Model[]>('/api/models')); } catch { /* offline */ }
  }
  async function refreshGcodes(): Promise<void> {
    try { store.gcodes.set(await api.get<GcodeFile[]>('/api/gcode')); } catch { /* offline */ }
  }
  store.models.on((list) => {
    clear(mine);
    if (!list.length) mine.append(h('li', { class: 'muted' }, 'No models yet.'));
    for (const m of list) {
      const del = h('button', { class: 'mini danger', type: 'button', title: 'Delete model' }, '✕');
      armConfirm(del, 'DEL?', async () => {
        try { await api.del(`/api/models/${encodeURIComponent(m.id)}`); void refreshModels(); } catch (e) { notify('error', errText(e)); }
      });
      del.addEventListener('click', (e) => e.stopPropagation());
      const li = h('li', { class: store.model.value?.id === m.id ? 'on' : '' },
        m.thumbnail_url ? h('img', { src: authUrl(m.thumbnail_url), alt: '', loading: 'lazy' }) : h('i', { class: 'ph' }),
        h('div', null, h('b', null, m.title), h('small', null, `${m.source.toUpperCase()} · V${m.version} · ${(m.parts || []).length || 1} PARTS · ${ago(m.created_at)}`)),
        del);
      li.addEventListener('click', () => {
        cmd.act('load_model', { model_id: m.id });
        if (shell.layout !== 'phone') shell.openLibrary(false);
      });
      mine.append(li);
    }
  });
  store.gcodes.on((list) => {
    clear(gl);
    if (!list.length) gl.append(h('li', { class: 'muted' }, 'No G-code yet.'));
    for (const g of list.slice(0, 12)) {
      const print = btn('PRINT', () => {}, 'mini primary');
      armConfirm(print, 'SURE?', async () => {
        try {
          await api.post<JobState>('/api/jobs', { gcode_id: g.id });
          notify('info', `Print started: ${g.name}`);
          cmd.act('live');
        } catch (e) { notify('error', `Cannot start: ${errText(e)}`); }
      });
      print.addEventListener('click', (e) => e.stopPropagation());
      const li = h('li', null, h('i', { class: 'ph g' }, 'G'),
        h('div', null, h('b', null, g.name), h('small', null, `${g.layer_count ?? '--'} LAYERS · ${fmtDuration(g.est_seconds)} · ${g.filament_g ? `${Math.round(g.filament_g)} g` : '--'}`)),
        print);
      li.addEventListener('click', () => {
        cmd.act('load_gcode', { gcode_id: g.id });
        if (shell.layout !== 'phone') shell.openLibrary(false);
      });
      gl.append(li);
    }
  });

  p.body.append(
    h('div', { class: 'lib-grid' },
      h('div', { class: 'lib-main' },
        h('div', { class: 'search-row' }, q, source, go),
        suggest, status, detail, results),
      h('div', { class: 'lib-side' },
        h('div', { class: 'sub-h' }, 'GENERATE FROM TEXT'), gen,
        h('div', { class: 'sub-h' }, 'UPLOAD'), drop, file,
        h('div', { class: 'sub-h' }, 'MY MODELS'), mine,
        h('div', { class: 'sub-h' }, 'G-CODE'), gl)),
  );
  detail.hidden = true;
  void refreshModels();
  void refreshGcodes();
  shell.onVisibility(() => { if (shell.isVisible('library')) { void refreshModels(); void refreshGcodes(); } });
  return Object.assign(p, { search: (text: string) => { q.value = text; return search(); } });
}
