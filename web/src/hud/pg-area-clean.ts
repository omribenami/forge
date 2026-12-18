// The playground area (URL ?playground=1): the composed scene alone — no build plate, no HUD chrome.
// On top of the clean scene this module adds the two things the area needs to stay usable:
//   · a dimension scale (millimetres and inches) for the loaded model,
//   · a small list of related library models (name + spinning mini preview) so a model can be
//     named to the assistant — or clicked — and added to the scene as context.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { api } from '../net/api';
import { store } from '../store';
import type { Model, PlaygroundScene } from '../types';
import type { Viewer } from '../viewer/viewer';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;

const VOCAB = ['xbox', 'controller', 'mount', 'magnet', 'magnetic', 'hook', 'shelf', 'stand',
  'holder', 'wall', 'grip', 'cradle', 'merge'];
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
  const holder = new THREE.Group();
  holder.add(scene);
  holder.scale.setScalar(70 / Math.max(size.x, size.y, size.z, 1e-3));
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
  return sheet.toDataURL('image/png');
}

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
  list.append(title, rows);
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
          const refs = [...(scene?.refs ?? []), { shape: 'model', model_id: m.id, label: m.title }];
          const next = await api.put<PlaygroundScene>('/api/playground', { ...(scene ?? {}), refs });
          store.playground.set(next);
          notify('info', `${m.title} added to the playground as context`);
        } catch (e) {
          notify('warn', `Could not add ${m.title}: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      rows.append(row);
      void spriteSheet(m.id)
        .then((sheet) => {
          if (!row.isConnected) return;
          spin.style.backgroundImage = `url(${sheet})`;
          spin.classList.add('spinning');
        })
        .catch(() => { /* a preview that fails to bake simply stays empty */ });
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
