// The playground area (URL ?playground=1): the composed scene alone — no build plate, no HUD chrome.
// On top of the clean scene this module adds the two things the area needs to stay usable:
//   · a dimension scale (millimetres and inches) for the loaded model,
//   · a small list of related library models (name + thumbnail) so a model can be
//     named to the assistant — or clicked — and added to the scene as context.
import { beside } from '../viewer/refs';
import { api, authUrl } from '../net/api';
import { store } from '../store';
import type { Model, PlaygroundScene } from '../types';
import type { Viewer } from '../viewer/viewer';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;

const VOCAB = ['xbox', 'controller', 'mount', 'magnet', 'magnetic', 'hook', 'shelf', 'stand',
  'holder', 'wall', 'grip', 'cradle', 'merge'];
const IN = (mm: number) => `${(mm / 25.4).toFixed(2)} in`;

export function buildPgAreaClean(viewer: Viewer, notify: Notify): HTMLElement {
  const el = document.createElement('div');
  el.className = 'pg-area';

  // ---------------------------------------------------------------- dimension scale (mm + inches)
  const scale = document.createElement('div');
  scale.className = 'pg-scale';
  el.append(scale);

  // ---------------------------------------------------------------- related-models list
  const list = document.createElement('div');
  list.className = 'pg-list';
  const title = document.createElement('div');
  title.className = 'pg-list-title';
  title.textContent = 'RELATED MODELS';
  const rows = document.createElement('div');
  rows.className = 'pg-rows';
  const edit = document.createElement('button');
  edit.className = 'pg-button';
  edit.textContent = 'Edit assembly';
  edit.onclick = () => {
    const url = new URL(location.href);
    url.searchParams.delete('pg');
    location.href = url.href;
  };
  list.append(edit, title, rows);
  el.append(list);

  function renderScale(): void {
    const bbox = viewer.model?.info?.analysis?.bbox_mm as
      { x: number; y: number; z: number } | undefined;
    scale.replaceChildren();
    if (!bbox) {
      const none = document.createElement('div');
      none.className = 'pg-dim';
      none.textContent = 'no model loaded';
      scale.append(none);
      return;
    }
    const ppm = Math.min(1.2, 220 / Math.max(bbox.x, 1));
    for (const [axis, v] of [['W', bbox.x], ['H', bbox.z], ['D', bbox.y]] as [string, number][]) {
      const line = document.createElement('div');
      line.className = 'pg-dim';
      line.innerHTML = `<b>${axis}</b> ${Math.round(v)} mm · ${IN(v)}`;
      scale.append(line);
    }
    const bar = document.createElement('div');
    bar.className = 'pg-ruler-bar';
    bar.style.width = `${Math.round(bbox.x * ppm)}px`;
    for (let m = 0; m <= bbox.x; m += 10) {
      const t = document.createElement('i');
      t.className = m % 50 === 0 ? 'maj' : 'min';
      t.style.left = `${m * ppm}px`;
      bar.append(t);
      if (m % 50 === 0) {
        const lab = document.createElement('s');
        lab.textContent = `${m}`;
        lab.style.left = `${m * ppm}px`;
        bar.append(lab);
      }
    }
    const cap = document.createElement('span');
    cap.className = 'pg-ruler-cap';
    cap.textContent = `mm (${(bbox.x / 25.4).toFixed(2)} in)`;
    bar.append(cap);
    scale.append(bar);
  }

  function related(models: Model[]): Model[] {
    const words = `${viewer.model?.info?.title ?? ''} ${store.playground.value?.name ?? ''}`.toLowerCase();
    const tokens = words.split(/\W+/).filter((w) => w.length > 3);
    const scored = models
      .filter((m) => m.id !== viewer.model?.info?.id)
      .map((m) => {
        const t = `${m.title}`.toLowerCase();
        return { m, s: VOCAB.filter((v) => t.includes(v)).length
          + tokens.filter((w) => t.includes(w)).length };
      })
      .sort((a, b) => b.s - a.s || Number(b.m.created_at ?? 0) - Number(a.m.created_at ?? 0));
    const top = scored.filter((x) => x.s > 0).map((x) => x.m).slice(0, 6);
    return top.length >= 3 ? top : [...top, ...scored.map((x) => x.m).slice(0, 6 - top.length)];
  }

  async function renderList(): Promise<void> {
    let models: Model[] = [];
    try {
      models = await api.get<Model[]>('/api/models');
    } catch {
      rows.replaceChildren();
      return;
    }
    const picks = related(models);
    rows.replaceChildren();
    for (const m of picks) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'pg-row';
      row.title = `Add ${m.title} to the playground as context (or ask the assistant)`;
      const spin = document.createElement('i');
      spin.className = 'pg-spin';
      const text = document.createElement('span');
      text.className = 'pg-rowtext';
      const name = document.createElement('span');
      name.className = 'pg-name';
      name.textContent = m.title || m.id;
      const id = document.createElement('s');
      id.textContent = m.id;
      text.append(name, id);
      row.append(spin, text);
      row.onclick = async () => {
        try {
          const scene = store.playground.value;
          const primary = viewer.model;
          if (!primary || (scene?.model_id && scene.model_id !== primary.info.id)) {
            notify('warn', 'Open Edit assembly and load the primary first.');
            return;
          }
          const position = beside(primary, scene?.refs || [], models, m.analysis?.bbox_mm?.x || 100);
          const refs = [...(scene?.refs ?? []), { shape: 'model', model_id: m.id, label: m.title, position }];
          const next = await api.put<PlaygroundScene>('/api/playground', { model_id: primary.info.id, refs });
          store.playground.set(next);
          notify('info', `${m.title} added to the playground as context`);
        } catch (e) {
          notify('warn', `Could not add ${m.title}: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      rows.append(row);
      const thumb = new Image(42, 42);
      thumb.alt = '';
      thumb.src = authUrl('/api/models/' + encodeURIComponent(m.id) + '/thumb.png');
      spin.append(thumb);
    }
    if (!picks.length) {
      const empty = document.createElement('div');
      empty.className = 'pg-empty';
      empty.textContent = 'no models yet';
      rows.append(empty);
    }
  }

  renderScale();
  void renderList();
  store.playground.on(() => { void renderList(); });
  viewer.onChange(() => { renderScale(); void renderList(); });
  return el;
}
