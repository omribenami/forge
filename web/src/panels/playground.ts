// Playground panel: compose the loaded model with reference objects (surface, box, cylinder, sphere,
// controller proxy, another library model) and preview the fit in 3D. The scene lives on the server
// (PUT /api/playground); every display follows it through the playground.state broadcast.
import { api, errText } from '../net/api';
import { store } from '../store';
import type { PlaygroundCatalogItem, PlaygroundRef, PlaygroundScene } from '../types';
import type { Commander } from '../commands';
import { beside } from '../viewer/refs';
import type { Viewer } from '../viewer/viewer';
import { add, armConfirm, clear, h } from '../util';
import { btn, panel, type PanelRefs } from '../hud/widgets';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;

const SHAPE_GLYPH: Record<string, string> = {
  surface: '▭', box: '▣', cylinder: '◯', sphere: '◉', controller: '🎮', model: '⬡',
};

const FALLBACK_CATALOG: PlaygroundCatalogItem[] = [
  { shape: 'surface', label: 'flat surface (wall, desk, plate)', size: [200, 200, 2] },
  { shape: 'box', label: 'box', size: [40, 40, 40] },
  { shape: 'cylinder', label: 'cylinder (magnet, boss, hole gauge)', radius: 10, height: 5 },
  { shape: 'sphere', label: 'sphere (magnet, knob)', radius: 10 },
  { shape: 'controller', label: 'game controller (fit proxy)' },
  { shape: 'model', label: 'library model used as context' },
];

function numInput(value: number, step: number, onCommit: (v: number) => void): HTMLElement {
  const el = h('input', {
    class: 'inp pg-num', type: 'number', step: String(step), value: String(value),
  }) as HTMLInputElement;
  el.addEventListener('change', () => {
    const v = Number(el.value);
    if (Number.isFinite(v)) onCommit(v);
  });
  return el;
}

function xyzRow(label: string, values: [number, number, number], step: number,
  onCommit: (axis: number, v: number) => void): HTMLElement {
  const inputs = values.map((v, i) => numInput(v, step, (nv) => onCommit(i, nv)));
  return h('div', { class: 'pg-xyz' }, h('span', null, label), ...inputs);
}

export function buildPlayground(viewer: Viewer, notify: Notify): PanelRefs {
  const p = panel('playground', '08', 'PLAYGROUND', 'playground');
  const clearBtn = btn('CLEAR', () => {}, 'ghost small danger', 'Remove every reference object');
  p.actions.append(btn('OPEN WORKSPACE', () => {
    const url = new URL(location.href);
    url.searchParams.set('playground', '1');
    for (const key of ['gcode', 'live', 'pg']) url.searchParams.delete(key);
    const id = store.playground.value?.model_id || viewer.model?.info.id;
    if (id) url.searchParams.set('model', id);
    location.href = url.toString();
  }, 'small'), clearBtn);

  const bindRow = h('div', { class: 'pg-bind' });
  const addRow = h('div', { class: 'pg-add' });
  const list = h('div', { class: 'pg-list' });
  const empty = h('div', { class: 'empty' }, 'Compose the model with reference objects — a wall, a magnet, a controller — and preview the fit.');
  p.body.append(bindRow, addRow, list, empty);

  let catalog: PlaygroundCatalogItem[] = FALLBACK_CATALOG;
  let busy = false;

  // ------------------------------------------------------------------ server sync
  async function put(body: Record<string, unknown>): Promise<boolean> {
    busy = true;
    p.status.textContent = '…';
    try {
      const scene = await api.put<PlaygroundScene>('/api/playground', body);
      store.playground.set(scene);
      return true;
    } catch (e) {
      notify('error', `Playground: ${errText(e)}`);
      return false;
    } finally {
      busy = false;
      renderAll();
    }
  }

  function refsOf(scene: PlaygroundScene | null): PlaygroundRef[] {
    return scene?.refs ?? [];
  }

  async function setRefs(refs: PlaygroundRef[]): Promise<void> {
    await put({ model_id: store.playground.value?.model_id || viewer.model?.info.id, refs });
  }

  async function bindModel(): Promise<void> {
    const m = viewer.model;
    if (!m) { notify('warn', 'Load a model first — the playground composes around it.'); return; }
    await put({ model_id: m.info.id });
  }

  armConfirm(clearBtn, 'CLEAR', () => {
    void (async () => {
      try {
        const scene = await api.del<PlaygroundScene>('/api/playground');
        store.playground.set(scene);
      } catch (e) {
        notify('error', `Playground: ${errText(e)}`);
      }
    })();
  });

  // ------------------------------------------------------------------ add / edit refs
  function addRef(item: PlaygroundCatalogItem): void {
    const scene = store.playground.value;
    const m = viewer.model;
    if (!m || (scene?.model_id && scene.model_id !== m.info.id)) {
      notify('warn', 'Load and bind the primary model first.');
      return;
    }
    if (item.shape === 'model') {
      const models = store.models.value;
      if (!models.length) { notify('warn', 'The library is empty — import a model first.'); return; }
      const pick = models.find((x) => x.id !== m.info.id) || models[0];
      void setRefs([...refsOf(scene), {
        id: `r${Date.now().toString(36)}`, shape: 'model', visible: true,
        position: beside(m, refsOf(scene), models, pick.analysis?.bbox_mm?.x || 100), rotation: [0, 0, 0], scale: 1,
        model_id: pick.id, label: pick.title || pick.id,
      }]);
      return;
    }
    const ref: PlaygroundRef = {
      id: `r${Date.now().toString(36)}`, shape: item.shape, visible: true,
      position: beside(m, refsOf(scene), store.models.value, item.size?.[0] || (item.radius ? 2 * item.radius : 160)), rotation: [0, 0, 0], scale: 1,
    };
    if (item.size) ref.size = [...item.size] as [number, number, number];
    if (item.radius !== undefined) ref.radius = item.radius;
    if (item.height !== undefined) ref.height = item.height;
    void setRefs([...refsOf(scene), ref]);
  }

  function patchRef(id: string, patch: Partial<PlaygroundRef>): void {
    const scene = store.playground.value;
    void setRefs(refsOf(scene).map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }

  function moveRef(ref: PlaygroundRef, axis: number, v: number, key: 'position' | 'rotation'): void {
    const next = [...ref[key]] as [number, number, number];
    next[axis] = v;
    patchRef(ref.id, { [key]: next });
  }

  // ------------------------------------------------------------------ render
  function renderBind(): void {
    clear(bindRow);
    const scene = store.playground.value;
    const m = viewer.model;
    if (!m) {
      bindRow.append(h('span', { class: 'muted' }, 'Load a model to compose around it.'));
      return;
    }
    const bound = scene?.model_id;
    const state = !bound ? 'unbound' : bound === m.info.id ? 'bound' : 'other';
    add(bindRow,
      h('span', { class: 'pg-bindlab' }, 'SCENE'),
      h('b', { class: state === 'other' ? 'dim' : '' }, m.info.title || m.info.id),
      state === 'other'
        ? h('span', { class: 'chip warn', title: `Scene is bound to ${bound}` }, 'OTHER MODEL')
        : null,
      h('button', { class: 'mini', type: 'button', onclick: () => void bindModel() },
        state === 'bound' ? 'RE-BIND' : 'BIND'),
    );
  }

  function renderAdd(): void {
    clear(addRow);
    addRow.append(h('span', { class: 'pg-bindlab' }, 'ADD'));
    for (const item of catalog) {
      const b = btn(`${SHAPE_GLYPH[item.shape] || '·'} ${item.shape.toUpperCase()}`, () => addRef(item), 'small', item.label);
      addRow.append(b);
    }
  }

  function refRow(ref: PlaygroundRef, index: number): HTMLElement {
    const def = catalog.find((c) => c.shape === ref.shape);
    const eye = h('button', {
      class: 'mini pg-eye', type: 'button', title: ref.visible ? 'Hide' : 'Show',
      onclick: () => patchRef(ref.id, { visible: !ref.visible }),
    }, ref.visible ? '◉' : '○');

    const ed = h('div', { class: 'pg-edit' });
    if (ref.size) {
      const sizeInputs = ref.size.map((v, axis) => numInput(v, 1, (nv) => {
        const next = [...ref.size!] as [number, number, number];
        next[axis] = nv;
        patchRef(ref.id, { size: next });
      }));
      ed.append(h('div', { class: 'pg-xyz' }, h('span', null, 'SIZE'), ...sizeInputs));
    }
    if (ref.radius !== undefined) {
      ed.append(h('div', { class: 'pg-xyz' }, h('span', null, 'RAD'),
        numInput(ref.radius, 0.5, (v) => patchRef(ref.id, { radius: v }))));
    }
    if (ref.height !== undefined) {
      ed.append(h('div', { class: 'pg-xyz' }, h('span', null, 'HGT'),
        numInput(ref.height, 0.5, (v) => patchRef(ref.id, { height: v }))));
    }
    ed.append(
      xyzRow('POS', ref.position, 1, (axis, v) => moveRef(ref, axis, v, 'position')),
      xyzRow('ROT', ref.rotation, 5, (axis, v) => moveRef(ref, axis, v, 'rotation')),
      h('div', { class: 'pg-xyz' }, h('span', null, 'SCL'),
        numInput(ref.scale, 0.05, (v) => patchRef(ref.id, { scale: v > 0 ? v : 1 }))),
      h('div', { class: 'pg-xyz' }, h('span', null, 'CLR'),
        h('input', {
          class: 'inp pg-color', type: 'color', value: ref.color || '#57c7a5',
          onchange: (e: Event) => patchRef(ref.id, { color: (e.target as HTMLInputElement).value }),
        })),
      h('div', { class: 'pg-xyz' }, h('span', null, 'NAME'),
        h('input', {
          class: 'inp wide', type: 'text', value: ref.label || '', placeholder: def?.label || ref.shape,
          onchange: (e: Event) => patchRef(ref.id, { label: (e.target as HTMLInputElement).value || null }),
        })),
    );
    if (ref.shape === 'model') {
      const models = store.models.value;
      const sel = h('select', { class: 'inp wide' },
        ...models.map((m) => h('option', {
          value: m.id, selected: m.id === ref.model_id,
        }, m.title || m.id)),
      );
      sel.addEventListener('change', () => {
        const pick = models.find(m => m.id === sel.value);
        if (!pick || !viewer.model) return;
        const others = refsOf(store.playground.value).filter(r => r.id !== ref.id);
        patchRef(ref.id, { model_id: sel.value, label: pick.title,
          position: beside(viewer.model, others, models, (pick.analysis?.bbox_mm?.x || 100) * ref.scale) });
      });
      ed.append(h('div', { class: 'pg-xyz' }, h('span', null, 'MDL'), sel));
    }

    const head = h('div', { class: 'pg-refhead' },
      eye,
      h('span', { class: 'pg-tag' }, `${SHAPE_GLYPH[ref.shape] || '·'} ${String(index + 1).padStart(2, '0')}`),
      h('b', { class: ref.visible ? '' : 'dim' }, ref.label || def?.label || ref.shape),
      h('span', { class: 'pg-pos' }, ref.position.map((v) => Math.round(v)).join(', ')),
      h('button', {
        class: 'mini danger pg-x', type: 'button', title: 'Remove',
        onclick: () => void setRefs(refsOf(store.playground.value).filter((r) => r.id !== ref.id)),
      }, '✕'),
    );
    const body = h('details', { class: 'pg-refbody' }, h('summary', null, 'adjust'), ed);
    return h('div', { class: 'pg-ref' }, head, body);
  }

  function renderList(): void {
    const scene = store.playground.value;
    const refs = refsOf(scene);
    const expanded = new Set([...list.querySelectorAll('details[open]')].map(el => el.parentElement?.dataset.id));
    clear(list);
    empty.hidden = refs.length > 0;
    p.status.textContent = refs.length ? `${refs.length}` : '';
    refs.forEach((ref, i) => {
      const row = refRow(ref, i);
      row.dataset.id = ref.id;
      row.querySelector('details')!.open = expanded.has(ref.id);
      list.append(row);
    });
    // a scene bound to another model: references would be hidden by the viewer
    const m = viewer.model;
    if (scene?.model_id && m && scene.model_id !== m.info.id) {
      list.append(h('div', { class: 'empty' }, `Scene is bound to a different model — press BIND on the loaded one to preview.`));
    }
  }

  function renderAll(): void {
    renderBind();
    renderAdd();
    renderList();
  }

  store.playground.on(() => { if (!busy) renderAll(); });
  store.models.on(() => renderList());
  viewer.onChange(() => renderBind());
  renderAll();

  // catalog once (labels + defaults); the fallback above covers a cold start
  void api.get<{ scene: PlaygroundScene; catalog: PlaygroundCatalogItem[] }>('/api/playground')
    .then((d) => {
      if (Array.isArray(d.catalog) && d.catalog.length) {
        catalog = d.catalog;
        store.playgroundCatalog.set(catalog);
      }
      if (d.scene) store.playground.set(d.scene);
      renderAll();
    })
    .catch(() => { /* offline: keep fallback catalog */ });

  return p;
}
