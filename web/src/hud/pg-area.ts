// Assembly workspace: model list, precise transforms, perimeter rulers and related model gallery.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { perception } from '../viewer/perception';
import type { Link } from '../net/link';
import { api, authUrl } from '../net/api';
import { env } from '../env';
import { store } from '../store';
import type { Model, PlaygroundScene, PlaygroundRef, PlaygroundTransform } from '../types';
import type { Viewer } from '../viewer/viewer';
import { h } from '../util';
import { REF_PALETTE } from '../viewer/refs';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;

const FRAMES = 12;
const SPIN_PX = 96;

// one shared offscreen renderer bakes every preview into a sprite sheet: no WebGL context per row
let spinRenderer: THREE.WebGLRenderer | null = null;
function renderer(): THREE.WebGLRenderer {
  if (!spinRenderer) {
    spinRenderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
    spinRenderer.setSize(SPIN_PX, SPIN_PX);
  }
  return spinRenderer;
}

async function spriteSheet(id: string): Promise<string> {
  const info = await api.get<Model>(`/api/models/${encodeURIComponent(id)}`);
  const buf = await api.binary(info.glb_url || `/api/models/${encodeURIComponent(id)}/glb`);
  const gltf = await new GLTFLoader().parseAsync(buf, '');
  const scene = gltf.scene;
  const box = new THREE.Box3().setFromObject(scene);
  const size = box.getSize(new THREE.Vector3());
  scene.position.sub(box.getCenter(new THREE.Vector3()));
  scene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const old = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    old.forEach((m) => m.dispose());
    mesh.material = new THREE.MeshBasicMaterial({ color: '#56ddf5', transparent: true,
      opacity: 0.22, depthWrite: false, blending: THREE.AdditiveBlending });
    if (mesh.geometry.getAttribute('position').count < 150000) {
      mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 35),
        new THREE.LineBasicMaterial({ color: '#83ebff', transparent: true, opacity: 0.65 })));
    }
  });
  const holder = new THREE.Group();
  holder.add(scene);
  holder.rotation.x = -Math.PI / 2;
  holder.scale.setScalar(1.2 / Math.max(size.x, size.y, size.z, 1e-3));
  const sc = new THREE.Scene();
  sc.add(holder);
  sc.add(new THREE.AmbientLight(0xffffff, 1.0));
  const key = new THREE.DirectionalLight(0xbfe9ff, 1.8);
  key.position.set(1, 1.4, 1.2);
  sc.add(key);
  const cam = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  cam.position.set(0, 0.35, 2.2);
  cam.lookAt(0, 0, 0);
  const r = renderer();
  const sheet = document.createElement('canvas');
  sheet.width = SPIN_PX * FRAMES;
  sheet.height = SPIN_PX;
  const g = sheet.getContext('2d')!;
  for (let i = 0; i < FRAMES; i++) {
    holder.rotation.y = (i / FRAMES) * Math.PI * 2;
    r.render(sc, cam);
    g.drawImage(r.domElement, i * SPIN_PX, 0);
  }
  const url = sheet.toDataURL('image/png');
  scene.traverse((o) => {
    const m = o as THREE.Mesh;
    m.geometry?.dispose();
    if (Array.isArray(m.material)) m.material.forEach((v) => v.dispose());
    else m.material?.dispose();
  });
  return url;
}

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
  const side = h('aside', { class: 'pg-sidebar' }, h('h2', null, 'ASSEMBLY'), used, adjust);
  const tools = h('nav', { class: 'pg-view-tools', 'aria-label': 'Camera views' });
  function button(label: string, action: () => void, title = label): HTMLButtonElement {
    return h('button', { type: 'button', class: 'pg-button', title, onclick: action }, label);
  }
  for (const preset of ['iso', 'front', 'top', 'right']) tools.append(button(preset.toUpperCase(), () => viewer.rig.setView(preset)));
  tools.append(button('FIT ALL', () => viewer.frameContent({ keepAngles: true })));
  tools.append(button('ORBIT', () => {
    viewer.rig.autoRotate = !viewer.rig.autoRotate;
    tools.lastElementChild?.setAttribute('aria-pressed', String(viewer.rig.autoRotate));
  }, 'Toggle camera orbit around the assembly'));
  const scale = h('div', { class: 'pg-scale' });
  const hint = h('div', { class: 'pg-workspace-hint' }, 'Select a part to move it or pick two surfaces to align them');
  const search = h('input', { class: 'inp', type: 'search', placeholder: 'Find a model…', 'aria-label': 'Find a library model' });
  const rows = h('div', { class: 'pg-gallery-rows' });
  const gallery = h('section', { class: 'pg-gallery', 'aria-label': 'Related models' },
    h('div', { class: 'pg-gallery-head' }, h('h2', null, 'RELATED MODELS'), h('span', null, 'Add to assembly'), search), rows);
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
  viewer.refs.onLoaded = () => viewer.frameContent({ keepAngles: true });
  let selected = 'base';
  const points = h('div', { class: 'pg-points' });
  side.insertBefore(points, adjust);
  const publishFocus = perception(viewer, link, points, () => selected);
  let stepMm = 1;
  let saving = false;
  let models: Model[] = store.models.value;
  let lastModel = '';
  const previews = new Map<string, Promise<string>>();
  let grid: THREE.Group | null = null;
  let gridModel: object | null = null;
  let gridStep = 10;

  function scene(): PlaygroundScene {
    return store.playground.value ?? { model_id: viewer.model?.info.id ?? null, name: null, refs: [] };
  }
  async function save(patch: Partial<PlaygroundScene>): Promise<void> {
    if (saving) return;
    saving = true;
    el.classList.add('pg-saving');
    status.textContent = 'SAVING…';
    try {
      store.playground.set(await api.put<PlaygroundScene>('/api/playground', {
        model_id: scene().model_id ?? viewer.model?.info.id ?? null, ...patch,
      }));
      status.textContent = 'SCENE SYNCED';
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
    if (selected !== 'base' && !s.refs.some((r) => r.id === selected)) selected = 'base';
    used.replaceChildren();
    const entries = [...(viewer.model ? [{ id: 'base', label: viewer.model.info.title, color: '#46d9ff', ...s.model_transform }] : []),
      ...s.refs.map((r, i) => ({ ...r, label: r.label || models.find((m) => m.id === r.model_id)?.title || r.shape,
        color: r.color || REF_PALETTE[i % REF_PALETTE.length] }))];
    for (const [i, entry] of entries.entries()) {
      const row = button('', () => { selected = entry.id; renderParts(); publishFocus(); });
      row.title = entry.label || 'Model';
      // Keep the distinguishing suffix for related library parts with the same prefix.
      const title = env.projector && row.title.length > 24 && row.title.includes(' · ')
        ? row.title.split(' · ').pop()! : row.title;
      row.className = 'pg-part' + (selected === entry.id ? ' selected' : '');
      row.setAttribute('aria-pressed', String(selected === entry.id));
      row.style.setProperty('--part-color', entry.color ?? '#46d9ff');
      row.append(h('span', { class: 'pg-part-index' }, String(i + 1).padStart(2, '0')),
        h('span', null, title), h('small', null, entry.visible === false ? 'HIDDEN' : entry.id === 'base' ? 'PRIMARY' : 'PART'));
      used.append(row);
    }
    inspector.replaceChildren();
    if (!entries.length) { used.append(h('p', null, 'Add a model from the gallery to begin.')); return; }
    const t = transform();
    const ref = s.refs.find((r) => r.id === selected);
    const name = selected === 'base' ? viewer.model?.info.title : entries.find((e) => e.id === selected)?.label;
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
      void save({ refs: [...s.refs, { ...ref, id: selected, position: [ref.position[0] + 20, ref.position[1], ref.position[2]] }] });
    }), button('REMOVE', () => void save({ refs: scene().refs.filter((r) => r.id !== selected) })));
    inspector.append(actions, h('p', { class: 'pg-help' }, 'Z is up. Changes sync to Omarchy and connected displays.'));
    if (s.model_id && viewer.model && s.model_id !== viewer.model.info.id) inspector.replaceChildren(
      h('p', null, 'This scene belongs to a different primary model.'), button('LOAD ASSEMBLY', () => { void viewer.loadModel(s.model_id!); }));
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
  async function addModel(m: Model): Promise<void> {
    if (saving) return;
    if (!viewer.model) {
      if (await viewer.loadModel(m.id)) await save({ model_id: m.id, model_transform: identity() });
      return;
    }
    if (scene().refs.length >= 12) { status.textContent = '12 PART LIMIT'; return; }
    const id = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const mv = viewer.model;
    const ref: PlaygroundRef = { ...identity(), id, shape: 'model', model_id: m.id, label: m.title,
      position: [mv.bounds.max.x + 25, mv.center.y, mv.center.z] };
    selected = id;
    await save({ refs: [...scene().refs, ref] });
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
      // Avoid loading the entire gallery as 3D geometry on the projector.
      if (env.projector) {
        const thumb = new Image();
        thumb.loading = 'lazy';
        thumb.alt = '';
        thumb.style.cssText = 'width:100%;height:100%;object-fit:contain';
        thumb.src = authUrl('/api/models/' + encodeURIComponent(m.id) + '/thumb.png');
        spin.style.animation = 'none';
        spin.append(thumb);
        continue;
      }
      if (!previews.has(m.id)) previews.set(m.id, spriteSheet(m.id));
      void previews.get(m.id)!.then((url) => { spin.style.backgroundImage = `url(${url})`; }).catch(() => { spin.textContent = '⬡'; });
    }
    if (!ranked.length) rows.append(h('p', { class: 'pg-empty' }, query ? 'No matching models.' : 'Your library is empty. Import a model in Forge to begin.'));
  }
  search.oninput = renderGallery;
  store.playground.on(() => {
    if (!saving) renderParts();
  });
  store.models.on((value) => { models = value; renderGallery(); });
  viewer.onChange(() => {
    const id = viewer.model?.info.id ?? '';
    if (id !== lastModel) { lastModel = id; renderParts(); renderGallery(); }
  });
  renderParts(); renderGallery(); drawScale();
  void api.get<Model[]>('/api/models').then((value) => { models = value; renderGallery(); }).catch(() => { status.textContent = 'LIBRARY OFFLINE'; });
  return el;
}
