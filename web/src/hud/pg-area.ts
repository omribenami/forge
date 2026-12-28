// Assembly workspace: model list, precise transforms, perimeter rulers and related model gallery.
import * as THREE from 'three';
import { assemblyDrag, type DragMode } from '../viewer/assembly-drag';
import { perception } from '../viewer/perception';
import type { Link } from '../net/link';
import { api, authUrl } from '../net/api';
import { env } from '../env';
import { store } from '../store';
import type { Model, PlaygroundScene, PlaygroundRef, PlaygroundTransform } from '../types';
import type { Viewer } from '../viewer/viewer';
import { armConfirm, h } from '../util';
import { beside, REF_PALETTE } from '../viewer/refs';
import { buildPhysics } from './pg-physics';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;

const identity = (): PlaygroundTransform => ({ position: [0, 0, 0], rotation: [0, 0, 0], scale: 1, visible: true });

export function buildPgArea(viewer: Viewer, notify: Notify, link: Link): HTMLElement {
  const el = h('section', { class: 'pg-area', 'aria-label': 'Assembly playground' });
  const status = h('span', { class: 'pg-save', role: 'status' }, 'SCENE SYNCED');
  const head = h('header', { class: 'pg-header' },
    h('div', null, h('small', null, 'FORGE'), h('h1', null, 'ASSEMBLY SPACE')),
    h('span', { class: 'pg-header-note' }, 'HOLOGRAPHIC WORKSPACE'), status);
  const used = h('div', { class: 'pg-used' });
  const inspector = h('div', { class: 'pg-inspector' });
  const adjust = h('details', { class: 'pg-adjust' },
    h('summary', null, 'ADJUST SELECTED MODEL'), inspector);
  const side = h('aside', { class: 'pg-sidebar' }, h('h2', null, 'ASSEMBLY'), used);
  const tools = h('nav', { class: 'pg-view-tools', 'aria-label': 'Camera views' });
  function button(label: string, action: () => void, title = label): HTMLButtonElement {
    return h('button', { type: 'button', class: 'pg-button', title, onclick: action }, label);
  }
  for (const preset of ['iso', 'front', 'top', 'right']) tools.append(button(preset.toUpperCase(), () => viewer.rig.setView(preset)));
  tools.append(button('FIT ALL', () => viewer.showAll()));
  tools.append(button('SPIN', () => {
    viewer.rig.autoRotate = !viewer.rig.autoRotate;
    tools.lastElementChild?.setAttribute('aria-pressed', String(viewer.rig.autoRotate));
  }, 'Toggle camera orbit around the assembly'));
  const scale = h('div', { class: 'pg-scale' });
  const hint = h('div', { class: 'pg-workspace-hint' }, 'Drag a part to move · Drag empty space to orbit · Scroll to zoom');
  const search = h('input', { class: 'inp', type: 'search', placeholder: 'Find a model…', 'aria-label': 'Find a library model' });
  const rows = h('div', { class: 'pg-gallery-rows' });
  const shapes = h('select', { class: 'inp pg-shapes', 'aria-label': 'Add reference shape' },
    h('option', { value: '' }, '+ Shape'),
    ...['box', 'surface', 'cylinder', 'sphere', 'controller'].map(shape =>
      h('option', { value: shape }, shape === 'controller' ? 'Controller proxy' : shape)));
  shapes.onchange = () => {
    const shape = shapes.value;
    shapes.value = '';
    if (!shape || saving || mismatch()) return;
    if (!viewer.model) { notify('warn', 'Add a primary model first.'); return; }
    const size = shape === 'box' ? 40 : shape === 'surface' ? 200 : shape === 'controller' ? 160 : 20;
    addPart({ shape, label: shape === 'controller' ? 'Controller proxy' : shape }, size);
  };
  const gallery = h('section', { class: 'pg-gallery', 'aria-label': 'Related models' },
    h('div', { class: 'pg-gallery-head' }, h('h2', null, 'RELATED MODELS'), h('span', null, 'Add to assembly'), shapes, search), rows);
  el.append(head, side, tools, scale, hint, gallery);
  if (env.projector) {
    const toggle = button('Tools', () => {
      const open = el.classList.toggle('editing');
      toggle.textContent = open ? 'Close' : 'Tools';
      toggle.setAttribute('aria-expanded', String(open));
      drawScale();
    });
    toggle.className = 'pg-toggle';
    el.classList.add('projection');
    el.append(toggle);
  }

  let selected = 'base';
  const points = h('div', { class: 'pg-points' });
  const publishFocus = perception(viewer, link, points, () => selected);
  const edit = h('div', { class: 'pg-edit-tools' });
  const feedback = h('div', { class: 'pg-result', role: 'status' });
  const fit = h('div', { class: 'pg-fit' });
  const physics = buildPhysics(viewer, {
    scene, save: (patch) => save(patch), select: (id) => select(id), selected: () => selected,
    blocked: () => saving || mismatch() || (env.projector && !el.classList.contains('editing')), notify,
    onToggle: (on) => {
      el.classList.toggle('pg-physics-on', on);
      hint.textContent = on ? 'Drag a part to push or pull it · Drag empty space to orbit' : modeHint();
    },
  });
  const controls = h('div', { class: 'pg-controls' }, physics.toggle, physics.el, edit, fit, feedback, points, adjust);
  side.append(controls);
  let mode: DragMode = 'Move';
  function modeHint() {
    return mode === 'Orbit' ? 'Drag anywhere to orbit · Scroll to zoom'
      : mode === 'Move' ? 'Drag a part to move · Drag empty space to orbit · Scroll to zoom'
      : 'Drag a part sideways to turn or vertically to tilt';
  }
  for (const action of ['Move', 'Rotate', 'Orbit'] as const) {
    const choice = button(action, () => {
      mode = action;
      for (const child of edit.querySelectorAll('[aria-pressed]')) child.setAttribute('aria-pressed', String(child === choice));
      hint.textContent = modeHint();
    });
    choice.setAttribute('aria-pressed', String(action === mode));
    edit.append(choice);
  }
  function select(id: string) {
    selected = id;
    feedback.textContent = '';
    controls.scrollTop = 0;
    renderParts();
    publishFocus();
  }
  assemblyDrag(viewer, () => physics.active() || saving || (env.projector && !el.classList.contains('editing')) || mismatch()
    ? 'Orbit' : mode, select, (id, pose) => {
      if (id === selected) patchTransform(pose);
    });
  const history: PlaygroundScene[] = [];
  const undo = button('Undo', () => {
    const previous = history.at(-1);
    if (!saving && previous && !mismatch()) void save(previous, true);
  }, 'Undo your last assembly edit');
  undo.disabled = true;
  edit.append(undo);
  function remember(before: PlaygroundScene) {
    history.push({ ...before, model_transform: before.model_transform ?? identity(), physics: before.physics ?? {} });
    if (history.length > 30) history.shift();
  }
  let stepMm = 1;
  let saving = false;
  let models: Model[] = store.models.value;
  let lastModel = '';

  let grid: THREE.Group | null = null;
  let gridModel: object | null = null;
  let gridStep = 10;

  function scene(): PlaygroundScene {
    return store.playground.value ?? { model_id: viewer.model?.info.id ?? null, name: null, refs: [] };
  }
  function mismatch() {
    return !!scene().model_id && scene().model_id !== viewer.model?.info.id;
  }
  type Report = { scene: PlaygroundScene; proxies: string[]; travel_mm: number;
    pairs: { id: string; state: string; gap_mm: number; intersection_mm3: number | null }[] };
  const direction = h('select', { class: 'inp', 'aria-label': 'Slide direction' },
    ...['left −X', 'right +X', 'down −Z', 'up +Z', 'front −Y', 'back +Y'].map(label =>
      h('option', { value: label.split(' ')[0] }, label)));
  async function contact(slide: boolean) {
    if (saving) return;
    saving = true;
    const id = selected;
    const before = scene();
    feedback.textContent = 'Checking solids…';
    el.classList.add('pg-saving');
    try {
      const report = await api.post<Report>('/api/playground/contact', {
        ref_id: id, direction: slide ? direction.value : undefined,
      });
      if (slide && report.travel_mm) {
        remember(before);
        store.playground.set(report.scene);
      }
      if (id !== selected) return;
      feedback.replaceChildren();
      if (slide) feedback.append(h('div', null, 'Moved ' + report.travel_mm + ' mm'));
      for (const pair of report.pairs) {
        const r = scene().refs.find(r => r.id === pair.id);
        const label = r ? r.label || r.shape : viewer.model?.info.title;
        const text = pair.state === 'overlap' && pair.intersection_mm3 !== null ? pair.intersection_mm3.toPrecision(4) + ' mm³ overlap'
          : pair.state === 'contact' ? 'Contact ≤ 0.005 mm'
          : pair.gap_mm.toFixed(3) + ' mm surface gap';
        feedback.append(h('div', { class: pair.state }, label + ' · ' + text));
        if (pair.intersection_mm3 === null) feedback.append(h('div', null, 'Open mesh · overlap unknown'));
      }
      if (report.proxies.length) feedback.append('Generic controller proxy · approximate');
      publishFocus();
    } catch (e) {
      feedback.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      saving = false;
      el.classList.remove('pg-saving');
      renderParts();
    }
  }
  async function save(patch: Partial<PlaygroundScene>, reverting = false): Promise<void> {
    if (saving) return;
    saving = true;
    el.classList.add('pg-saving');
    status.textContent = 'SAVING…';
    const before = scene();
    try {
      store.playground.set(await api.put<PlaygroundScene>('/api/playground', {
        model_id: scene().model_id ?? viewer.model?.info.id ?? null, ...patch,
      }));
      if (reverting) history.pop();
      else if (!before.model_id || before.model_id === scene().model_id) remember(before);
      else history.length = 0;
      status.textContent = 'SCENE SYNCED';
      if (!scene().refs.some(r => r.id === selected)) selected = 'base';
      publishFocus();
    } catch (e) {
      status.textContent = 'SAVE FAILED — TRY AGAIN';
      notify('error', `Playground: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      saving = false;
      el.classList.remove('pg-saving');
      renderParts();
    }
  }
  function transform(): PlaygroundTransform {
    return selected === 'base' ? scene().model_transform ?? identity()
      : scene().refs.find((r) => r.id === selected) ?? identity();
  }
  function patchTransform(patch: Partial<PlaygroundTransform>): void {
    if (selected === 'base') void save({ model_transform: { ...transform(), ...patch } });
    else void save({ refs: scene().refs.map((r) => r.id === selected ? { ...r, ...patch } : r) });
  }
  function input(value: number, label: string, commit: (v: number) => void, step = 1, min?: number): HTMLInputElement {
    const node = h('input', { class: 'inp', type: 'number', value: String(Math.round(value * 1000) / 1000),
      step: String(step), 'aria-label': label, ...(min !== undefined ? { min: String(min) } : {}) });
    node.onchange = () => {
      const n = Number(node.value);
      if (!node.value || !Number.isFinite(n) || (min !== undefined && n < min)) { node.value = String(value); return; }
      commit(n);
    };
    return node;
  }
  function renderParts(): void {
    const s = scene();
    physics.refresh();
    undo.disabled = !history.length || mismatch();
    if (selected !== 'base' && !s.refs.some((r) => r.id === selected)) selected = 'base';
    used.replaceChildren();
    const entries = [...(viewer.model ? [{ id: 'base', label: viewer.model.info.title, color: '#46d9ff', ...s.model_transform }] : []),
      ...s.refs.map((r, i) => ({ ...r, label: r.label || models.find((m) => m.id === r.model_id)?.title || r.shape,
        color: r.color || REF_PALETTE[i % REF_PALETTE.length] }))];
    for (const [i, entry] of entries.entries()) {
      const row = button('', () => select(entry.id));
      row.title = entry.label || 'Model';
      // Keep the distinguishing suffix for related library parts with the same prefix.
      const title = env.projector && row.title.length > 24 && row.title.includes(' · ')
        ? row.title.split(' · ').pop()! : row.title;
      row.className = 'pg-part' + (selected === entry.id ? ' selected' : '');
      row.setAttribute('aria-pressed', String(selected === entry.id));
      row.style.setProperty('--part-color', entry.color ?? '#46d9ff');
      row.append(h('span', { class: 'pg-part-index' }, String(i + 1).padStart(2, '0')),
        h('span', null, title), h('small', null, entry.visible === false ? 'HIDDEN' : entry.id === 'base' ? 'PRIMARY' : 'PART'));
      const line = h('div', { class: 'pg-entry' }, row);
      const mesh = viewer.refs.root.getObjectByName('ref-' + entry.id);
      if (mesh?.userData.failed) {
        row.querySelector('small')!.textContent = 'LOAD FAILED';
        line.append(button('Retry', () => {
          if (viewer.model) viewer.refs.retry(entry.id, scene(), viewer.model);
        }));
      } else if (mesh && !mesh.children.length) {
        row.querySelector('small')!.textContent = 'LOADING…';
      }
      if (entry.id !== 'base') {
        const remove = button('×', () => removeRef(entry.id), 'Remove ' + title + ' from assembly');
        remove.setAttribute('aria-label', 'Remove ' + title);
        line.append(remove);
      } else {
        const visible = entry.visible !== false;
        line.append(button(visible ? 'Hide' : 'Show', () => {
          void save({ model_transform: { ...(s.model_transform || identity()), visible: !visible } });
        }, visible ? 'Hide primary' : 'Show primary'));
      }
      used.append(line);
    }
    inspector.replaceChildren();
    fit.replaceChildren();
    if (mismatch()) {
      used.replaceChildren(h('p', null, 'Saved assembly uses another primary.'));
      if (!env.review) {
        used.append(button('Load assembly', () => { void viewer.loadModel(s.model_id!); }));
        const primary = viewer.model;
        if (primary) {
          const start = button('Start here', () => {}, 'Replace the saved assembly with this primary');
          armConfirm(start, 'Replace assembly?', () => {
            void save({ model_id: primary.info.id, name: null, refs: [], model_transform: identity() });
          });
          used.append(start);
        }
      }
      return;
    }
    if (!entries.length) { used.append(h('p', null, 'Add a model from the gallery to begin.')); return; }
    const active = used.querySelector<HTMLElement>('.selected');
    if (active && !env.projector) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const t = transform();
    const ref = s.refs.find((r) => r.id === selected);
    const name = selected === 'base' ? viewer.model?.info.title : entries.find((e) => e.id === selected)?.label;
    if (t.visible && !s.model_id && s.refs.length) {
      fit.append(button('Bind to check fit', () => void save({ model_id: viewer.model?.info.id })));
    } else if (t.visible && entries.some(e => e.id !== selected && e.visible !== false)) {
      fit.append(button('Check fit', () => void contact(false), 'Measure gaps and overlap against all visible parts'),
        direction, button('Slide to contact', () => void contact(true), 'Stop at the first visible solid along this axis'));
    }
    inspector.append(h('h2', null, 'TRANSFORM'), h('h3', null, name || 'Selected model'));
    const moves = h('fieldset', { class: 'pg-vector pg-moves' },
      h('legend', null, 'MOVE / fixed axes · mm per tap'));
    for (const step of [1, 5, 10]) {
      const choice = button(String(step), () => { stepMm = step; renderParts(); });
      choice.setAttribute('aria-pressed', String(step === stepMm));
      moves.append(choice);
    }
    for (const [label, axis, sign] of [
      ['Left −X', 0, -1], ['Front −Y', 1, -1], ['Up +Z', 2, 1],
      ['Right +X', 0, 1], ['Back +Y', 1, 1], ['Down −Z', 2, -1],
    ] as const) {
      moves.append(button(label, () => {
        const position = [...transform().position] as [number, number, number];
        position[axis] += sign * stepMm;
        patchTransform({ position });
      }));
    }
    inspector.append(moves);
    for (const key of ['position', 'rotation'] as const) {
      const group = h('fieldset', { class: 'pg-vector' }, h('legend', null, key === 'position' ? 'POSITION / mm' : 'ROTATION / degrees'));
      ['X', 'Y', 'Z'].forEach((axis, i) => {
        group.append(h('label', { class: `pg-axis pg-axis-${axis.toLowerCase()}` }, axis,
          input(t[key][i], `${key} ${axis}`, (v) => {
            const next = [...transform()[key]] as [number, number, number]; next[i] = v;
            patchTransform({ [key]: next });
          }, key === 'position' ? 1 : 5)));
      });
      inspector.append(group);
    }
    if (ref) {
      const resize = (patch: Partial<PlaygroundRef>) =>
        void save({ refs: s.refs.map(r => r.id === ref.id ? { ...r, ...patch } : r) });
      const size = ref.size;
      if (size) {
        const group = h('fieldset', { class: 'pg-vector' }, h('legend', null, 'SIZE / mm before scale'));
        ['X', 'Y', 'Z'].forEach((axis, i) => group.append(h('label', { class: 'pg-axis' }, axis,
          input(size[i], 'Size ' + axis, v => {
            const next: typeof size = [...size];
            next[i] = v;
            resize({ size: next });
          }, 1, 0.1))));
        inspector.append(group);
      }
      for (const key of ['radius', 'height'] as const) {
        if (ref[key] !== undefined) inspector.append(h('label', { class: 'pg-scale-input' }, key.toUpperCase() + ' / mm',
          input(ref[key], key, v => resize({ [key]: v }), 0.5, 0.1)));
      }
    }
    inspector.append(h('label', { class: 'pg-scale-input' }, 'UNIFORM SCALE / %',
      input(t.scale * 100, 'Scale percent', (v) => patchTransform({ scale: v / 100 }), 1, 0.01)));
    const dims = selected === 'base' ? viewer.model?.size : models.find((m) => m.id === ref?.model_id)?.analysis?.bbox_mm;
    if (dims) inspector.append(h('p', { class: 'pg-dimensions' },
      `${(dims.x * t.scale).toFixed(1)} × ${(dims.y * t.scale).toFixed(1)} × ${(dims.z * t.scale).toFixed(1)} mm`,
      h('small', null, 'Local dimensions · X × Y × Z')));
    const actions = h('div', { class: 'pg-part-actions' },
      button(t.visible === false ? 'SHOW' : 'HIDE', () => patchTransform({ visible: t.visible === false })),
      button('RESET', () => patchTransform(identity())),
      button('TURN Z +90°', () => patchTransform({ rotation: [t.rotation[0], t.rotation[1], t.rotation[2] + 90] })));
    if (ref) actions.append(button('DUPLICATE', () => {
      if (s.refs.length >= 12) { status.textContent = '12 PART LIMIT'; return; }
      selected = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      void save({ refs: [...s.refs, { ...ref, id: selected, position: beside(viewer.model!, s.refs, models, ref) }] });
    }), button('REMOVE', () => removeRef(selected)));
    inspector.append(actions, h('p', { class: 'pg-help' }, 'Z is up. Changes sync to Omarchy and connected displays.'));
    drawScale();
  }
  function gridLabel(text: string, x: number, y: number, size: number): THREE.Sprite {
    const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 64;
    const ctx = canvas.getContext('2d')!;
    ctx.font = '30px monospace'; ctx.fillStyle = '#80c7db'; ctx.textAlign = 'center'; ctx.fillText(text, 128, 42);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }));
    sprite.position.set(x, y, 0); sprite.scale.set(size * 2.5, size * 0.625, 1); return sprite;
  }
  function drawScale(): void {
    const mv = viewer.model;
    if (gridModel !== mv) {
      grid?.removeFromParent();
      grid?.traverse((o) => {
        const mesh = o as THREE.Mesh; mesh.geometry?.dispose();
        const mat = mesh.material as THREE.SpriteMaterial | undefined; mat?.map?.dispose(); mat?.dispose();
      });
      grid = null; gridModel = mv;
      if (mv) {
        grid = new THREE.Group(); grid.name = 'assembly-rulers';
        const span = Math.max(mv.size.x, mv.size.y, mv.size.z, 10) * 1.35;
        const unit = 10 ** Math.floor(Math.log10(span / 16));
        gridStep = [1, 2, 5, 10].map(n => n * unit).find(n => span / n <= 22)!;
        const half = Math.ceil(span / gridStep / 2) * gridStep;
        const points: number[] = [];
        // Four outside rulers leave the entire working surface clear.
        for (const sign of [-1, 1]) {
          const edge = sign * half;
          points.push(-half, edge, 0, half, edge, 0, edge, -half, 0, edge, half, 0);
          for (let i = -Math.round(half / gridStep); i <= Math.round(half / gridStep); i++) {
            const v = i * gridStep;
            const tip = edge + sign * gridStep * (i % 5 === 0 ? 0.4 : 0.16);
            points.push(v, edge, 0, v, tip, 0, edge, v, 0, tip, v, 0);
          }
        }
        const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
        grid.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
          color: '#66b4c7', transparent: true, opacity: 0.45, depthWrite: false,
        })));
        const offset = half + gridStep * 1.3;
        grid.add(gridLabel('RIGHT +X', offset, 0, gridStep),
          gridLabel('LEFT -X', -offset, 0, gridStep),
          gridLabel('BACK +Y', 0, offset, gridStep),
          gridLabel('FRONT -Y', 0, -offset, gridStep));
        grid.position.set(mv.center.x, mv.center.y, mv.bounds.min.z - 0.2);
        mv.root.add(grid);
      }
    }
    if (grid && env.projector) grid.visible = el.classList.contains('editing');
    scale.replaceChildren(h('b', null, `${Number(gridStep.toPrecision(5))} mm / TICK`), h('span', null, 'EDGE RULERS · Z UP'),
      h('small', null, '1 in = 25.4 mm · Visual fit preview'));
  }
  function removeRef(id: string) {
    if (!saving) void save({ refs: scene().refs.filter(r => r.id !== id) });
  }
  window.addEventListener('keydown', e => {
    if (e.key === 'Delete' && selected !== 'base' && !mismatch() && !env.review &&
        !(e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement)) removeRef(selected);
  });
  async function addModel(m: Model): Promise<void> {
    if (saving) return;
    if (mismatch()) { notify('warn', 'Load the saved assembly first.'); return; }
    if (!viewer.model) {
      if (await viewer.loadModel(m.id)) await save({ model_id: m.id, model_transform: identity() });
      return;
    }
    addPart({ shape: 'model', model_id: m.id, label: m.title }, m.analysis?.bbox_mm?.x || 100);
  }
  function addPart(part: Pick<PlaygroundRef, 'shape' | 'model_id' | 'label'>, width: number) {
    if (scene().refs.length >= 12) { status.textContent = '12 PART LIMIT'; return; }
    const id = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const ref: PlaygroundRef = { ...identity(), id, ...part,
      position: beside(viewer.model!, scene().refs, models, width) };
    selected = id;
    controls.scrollTop = 0;
    void save({ refs: [...scene().refs, ref] });
  }
  function renderGallery(): void {
    const words = (viewer.model?.info.title || '').toLowerCase().split(/\W+/).filter((w) => w.length > 3);
    const query = search.value.toLowerCase();
    const ranked = models.filter((m) => !query || `${m.title} ${m.id}`.toLowerCase().includes(query))
      .map((m) => ({ m, score: words.filter((w) => m.title.toLowerCase().includes(w)).length }))
      .sort((a, b) => b.score - a.score);
    rows.replaceChildren();
    for (const { m } of ranked.slice(0, 24)) {
      const card = button('', () => { void addModel(m); }, `Add ${m.title} to assembly`);
      card.className = 'pg-card'; card.setAttribute('aria-label', `Add ${m.title}`);
      const spin = h('i', { class: 'pg-spin' });
      card.append(spin, h('span', { class: 'pg-card-name' }, m.title || m.id), h('b', { class: 'pg-card-add' }, '+'));
      rows.append(card);
      // Thumbnails keep full GLBs and WebGL memory reserved for the assembly.
      const thumb = new Image();
      thumb.loading = 'lazy';
      thumb.alt = '';
      thumb.style.cssText = 'width:100%;height:100%;object-fit:contain';
      thumb.src = authUrl('/api/models/' + encodeURIComponent(m.id) + '/thumb.png');
      spin.style.animation = 'none';
      spin.append(thumb);
    }
    if (!ranked.length) rows.append(h('p', { class: 'pg-empty' }, query ? 'No matching models.' : 'Your library is empty. Import a model in Forge to begin.'));
  }
  viewer.refs.onProgress = () => {
    if (!saving && !inspector.contains(document.activeElement)) renderParts();
  };
  search.oninput = renderGallery;
  store.playground.on((next, prev) => {
    if (JSON.stringify(next) !== JSON.stringify(prev)) {
      feedback.replaceChildren();
      if (!saving) history.length = 0; // never roll back another display's edit
    }
    if (!saving) renderParts();
  });
  store.models.on((value) => { models = value; renderGallery(); });
  viewer.onChange(() => {
    const id = viewer.model?.info.id ?? '';
    if (id !== lastModel) { history.length = 0; lastModel = id; renderParts(); renderGallery(); }
  });
  renderParts(); renderGallery(); drawScale();
  void api.get<Model[]>('/api/models').then((value) => { models = value; renderGallery(); }).catch(() => { status.textContent = 'LIBRARY OFFLINE'; });
  return el;
}
