// Physics check of the assembly: play gravity, drops, pushes and magnets on the parts as they are placed.
// The simulation runs on this display only. The saved assembly moves only through "Keep this pose".
import * as THREE from 'three';
import { store } from '../store';
import type { Model, PartPhysics, PlaygroundRef, PlaygroundScene, Vec3 } from '../types';
import type { Viewer } from '../viewer/viewer';
import { pickAssembly } from '../viewer/perception';
import { EARTH, MATERIALS, partPhysics, Sim, type SimPart, type Solid } from '../physics/sim';
import { h } from '../util';

type Host = {
  scene(): PlaygroundScene;
  save(patch: Partial<PlaygroundScene>): Promise<void>;
  select(id: string): void;
  selected(): string;
  blocked(): boolean;
  notify(level: 'info' | 'warn' | 'error', text: string): void;
  onToggle(on: boolean): void;
};

const PLA = 1.24; // the library estimates filament weight as PLA
const DIRECTIONS: Record<string, Vec3> = { up: [0, 0, 1], down: [0, 0, -1], right: [1, 0, 0], left: [-1, 0, 0], back: [0, 1, 0], front: [0, -1, 0] };

/** Triangles of some meshes in the frame of `inverse`, as one solid. */
function gather(meshes: THREE.Mesh[], inverse: THREE.Matrix4): Solid {
  const vertices: number[] = [], indices: number[] = [], p = new THREE.Vector3(), m = new THREE.Matrix4();
  for (const mesh of meshes) {
    const at = mesh.geometry.getAttribute('position'), ix = mesh.geometry.index, base = vertices.length / 3;
    m.multiplyMatrices(inverse, mesh.matrixWorld);
    for (let i = 0; i < at.count; i++) {
      p.fromBufferAttribute(at, i).applyMatrix4(m);
      vertices.push(p.x, p.y, p.z);
    }
    const n = ix ? ix.count : at.count, mirrored = m.determinant() < 0;
    for (let i = 0; i + 2 < n; i += 3) {
      const [a, b, c] = [i, i + 1, i + 2].map((k) => base + (ix ? ix.getX(k) : k));
      indices.push(a, mirrored ? c : b, mirrored ? b : c);
    }
  }
  return { vertices: new Float32Array(vertices), indices: new Uint32Array(indices) };
}

export function buildPhysics(viewer: Viewer, host: Host) {
  const button = (label: string, action: () => void, title = label) =>
    h('button', { type: 'button', class: 'pg-button', title, onclick: action }, label);
  const toggle = button('Physics', () => { if (on) stop(); else void start(); }, 'Check how the assembly behaves: gravity, drops, magnets and pulls');
  toggle.classList.add('pg-physics-toggle');
  toggle.setAttribute('aria-pressed', 'false');
  const part = h('div', { class: 'pg-physics-part' });
  const readings = h('dl', { class: 'pg-physics-readings', role: 'status' });
  const warning = h('p', { class: 'pg-physics-warning', role: 'alert' });
  const play = button('Play', () => setRunning(!running));
  const height = h('input', { class: 'inp', type: 'number', min: '1', max: '300', step: '10', value: '50', 'aria-label': 'Drop height in centimetres' });
  const gravity = h('select', { class: 'inp', 'aria-label': 'Gravity' },
    h('option', { value: '1' }, 'Earth gravity'), h('option', { value: '0.165' }, 'Moon gravity'), h('option', { value: '0' }, 'No gravity'));
  const tilt = h('input', { type: 'range', min: '0', max: '60', step: '1', value: '0', 'aria-label': 'Tilt towards +X in degrees' });
  const tiltText = h('span', null, 'Tilt 0°');
  const direction = h('select', { class: 'inp', 'aria-label': 'Pull direction' },
    ...Object.keys(DIRECTIONS).map((d) => h('option', { value: d }, 'Pull ' + d)));
  const pull = button('Pull test', () => {
    if (!sim) return;
    sim.startPull(host.selected(), new THREE.Vector3(...DIRECTIONS[direction.value]));
    setRunning(true);
  }, 'Clamp the other parts and pull the selected one until it lets go');
  const el = h('div', { class: 'pg-physics', hidden: true },
    h('div', { class: 'pg-physics-row' }, play,
      button('Reset', () => { sim?.reset(); setRunning(false); pose(); }, 'Back to the assembly as designed'),
      button('Drop', () => {
        const cm = Math.min(300, Math.max(1, Number(height.value) || 50));
        height.value = String(cm);
        sim?.reset(cm * 10);
        pose();
        viewer.frameContent();
        setRunning(true);
      }, 'Lift every loose part and let it fall'), height, h('span', null, 'cm')),
    warning, readings, part,
    h('div', { class: 'pg-physics-row' }, direction, pull),
    h('div', { class: 'pg-physics-row' }, gravity, h('label', null, tiltText, tilt)),
    button('Keep this pose', () => void keep(), 'Save where the parts are now as the assembly'),
    h('p', null, 'Estimates for comparing designs. Shown on this display only.'));

  let on = false, running = false, sim: Sim | null = null, busy = 0, debt = 0, readAt = 0, built = '';
  let floor: THREE.GridHelper | null = null;

  function group(id: string): THREE.Object3D | undefined {
    return id === 'base' ? viewer.model?.assembly : viewer.refs.root.getObjectByName('ref-' + id);
  }
  function setRunning(value: boolean): void {
    running = value && !!sim;
    debt = 0;
    play.textContent = running ? 'Pause' : 'Play';
    readAt = 0;
  }
  function weather(): void {
    tiltText.textContent = `Tilt ${tilt.value}°`;
    sim?.gravity(Number(gravity.value), Number(tilt.value));
  }
  gravity.onchange = tilt.oninput = weather;

  // ------------------------------------------------------------------ scene → simulation
  function grams(info: Model | undefined, scale: number, settings: PartPhysics): number | undefined {
    const mat = MATERIALS[settings.material!], g = info?.analysis?.est_filament_g;
    return mat?.strength && g ? g * scale ** 3 * mat.density / PLA : undefined;
  }
  function parts(): SimPart[] {
    const mv = viewer.model, s = host.scene(), out: SimPart[] = [];
    if (!mv) return out;
    const frame = (g: THREE.Object3D) => {
      // Everything but the scale, which is baked into the triangles.
      g.updateWorldMatrix(true, true);
      return new THREE.Matrix4().multiplyMatrices(mv.root.matrixWorld, new THREE.Matrix4().compose(g.position, g.quaternion, new THREE.Vector3(1, 1, 1))).invert();
    };
    place();
    if (mv.assembly.visible) {
      const moved = mv.parts.map((p) => p.object.position.clone());
      for (const p of mv.parts) p.object.position.copy(p.basePos); // an exploded view is not the assembly
      const inverse = frame(mv.assembly), physics = partPhysics(s.physics?.base);
      out.push({ id: 'base', position: mv.assembly.position.clone(), quaternion: mv.assembly.quaternion.clone(),
        solids: mv.parts.filter((p) => p.meshes.length).map((p) => gather(p.meshes, inverse)), physics,
        grams: grams(mv.info, mv.assembly.scale.x, physics) });
      mv.parts.forEach((p, i) => p.object.position.copy(moved[i]));
      mv.root.updateMatrixWorld(true);
    }
    for (const ref of s.refs) {
      const g = group(ref.id);
      if (!g?.visible || !g.children.length) continue;
      const inverse = frame(g), meshes: THREE.Mesh[] = [];
      g.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
      const physics = partPhysics(s.physics?.[ref.id], ref), k = ref.scale;
      const simple = ref.shape !== 'model' && ref.shape !== 'controller';
      out.push({ id: ref.id, position: g.position.clone(), quaternion: g.quaternion.clone(), physics,
        solids: ref.shape === 'controller' ? meshes.map((m) => gather([m], inverse)) : [gather(meshes, inverse)],
        shape: simple ? { kind: ref.shape, size: ref.size?.map((v) => v * k), radius: ref.radius && ref.radius * k, height: ref.height && ref.height * k } : undefined,
        grams: ref.shape === 'model' ? grams(store.models.value.find((m) => m.id === ref.model_id), k, physics) : undefined });
    }
    return out.filter((p) => p.solids.some((x) => x.indices.length));
  }
  /** Show the saved assembly again. */
  function place(): void {
    const s = host.scene();
    viewer.model?.setAssemblyTransform(s.model_transform);
    for (const ref of s.refs) {
      const g = group(ref.id);
      g?.position.fromArray(ref.position);
      g?.rotation.set(...ref.rotation.map(THREE.MathUtils.degToRad) as Vec3);
    }
  }
  function pose(): void {
    if (!sim) return;
    for (const id of ['base', ...host.scene().refs.map((r) => r.id)]) {
      const g = group(id);
      if (g) sim.pose(id, g.position, g.quaternion);
    }
    viewer.model?.root.updateMatrixWorld(true);
  }
  function drop(): void {
    sim?.dispose();
    sim = null;
    floor?.removeFromParent();
    floor?.geometry.dispose();
    (floor?.material as THREE.Material | undefined)?.dispose();
    floor = null;
  }
  const signature = () => JSON.stringify([viewer.model?.info.id, viewer.model?.info.version, host.scene(),
    viewer.refs.root.children.map((g) => g.children.length)]);

  async function build(): Promise<void> {
    const turn = ++busy, again = running;
    built = signature();
    setRunning(false);
    drop();
    warning.textContent = 'Preparing parts…';
    try {
      const { default: R } = await import('@dimforge/rapier3d-compat');
      await R.init();
      await new Promise((r) => setTimeout(r, 30)); // let the message show before a dense mesh is processed
      if (turn !== busy || !on) return;
      const list = parts();
      if (!list.length) { warning.textContent = 'Show at least one part.'; return; }
      let low = Infinity;
      const p = new THREE.Vector3(), box = new THREE.Box3();
      for (const it of list) for (const s of it.solids) for (let i = 0; i < s.vertices.length; i += 3) {
        p.fromArray(s.vertices, i).applyQuaternion(it.quaternion).add(it.position);
        box.expandByPoint(p);
        low = Math.min(low, p.z);
      }
      sim = new Sim(R, list, low);
      const span = Math.max(box.max.x - box.min.x, box.max.y - box.min.y, 40) * 3;
      floor = new THREE.GridHelper(span, 24, '#2f7f92', '#17424e');
      floor.rotation.x = Math.PI / 2;
      floor.position.set((box.min.x + box.max.x) / 2, (box.min.y + box.max.y) / 2, low - 0.1);
      viewer.model!.root.add(floor);
      const name = (id: string) => id === 'base' ? viewer.model?.info.title : host.scene().refs.find((r) => r.id === id)?.label || 'Part';
      warning.textContent = sim.overlaps.length
        ? sim.overlaps.map(([a, b]) => `${name(a)} and ${name(b)} overlap and will push apart. Glue them if they are fixed together.`).join(' ') : '';
      weather();
      setRunning(again);
    } catch (e) {
      drop();
      warning.textContent = 'Physics could not start.';
      host.notify('error', `Physics: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function start(): Promise<void> {
    if (!viewer.model) { host.notify('warn', 'Add a model first.'); return; }
    if (host.blocked()) return;
    on = true;
    el.hidden = false;
    toggle.setAttribute('aria-pressed', 'true');
    viewer.setExplode(0);
    host.onToggle(true);
    refresh();
  }
  function stop(): void {
    on = false;
    busy++;
    setRunning(false);
    drop();
    place();
    built = '';
    el.hidden = true;
    toggle.setAttribute('aria-pressed', 'false');
    host.onToggle(false);
    viewer.frameContent();
  }
  async function keep(): Promise<void> {
    if (!sim || host.blocked()) return;
    setRunning(false);
    const s = host.scene(), now = (id: string) => {
      const g = group(id)!;
      return { position: g.position.toArray() as Vec3, rotation: [g.rotation.x, g.rotation.y, g.rotation.z].map(THREE.MathUtils.radToDeg) as Vec3 };
    };
    await host.save({
      model_transform: { scale: 1, visible: true, ...s.model_transform, ...now('base') },
      refs: s.refs.map((r) => ({ ...r, ...now(r.id) })),
    });
  }

  // ------------------------------------------------------------------ part settings and readings
  function refresh(): void {
    if (!on) return;
    if (!viewer.model || (host.scene().model_id && host.scene().model_id !== viewer.model.info.id)) { stop(); return; }
    if (signature() !== built) void build();
    const s = host.scene(), id = host.selected(), ref = s.refs.find((r) => r.id === id) as PlaygroundRef | undefined;
    const p = partPhysics(s.physics?.[id], ref);
    const patch = (change: PartPhysics) => void host.save({ physics: { ...s.physics, [id]: { ...s.physics?.[id], ...change } } });
    const material = h('select', { class: 'inp', 'aria-label': 'Material' },
      ...Object.entries(MATERIALS).map(([key, m]) => h('option', { value: key, selected: key === p.material }, m.label)));
    material.onchange = () => patch({ material: material.value });
    const check = (label: string, value: boolean, change: (v: boolean) => void) => {
      const box = h('input', { type: 'checkbox', checked: value });
      box.onchange = () => change(box.checked);
      return h('label', null, box, label);
    };
    const glue = h('select', { class: 'inp', 'aria-label': 'Glued to' }, h('option', { value: '' }, 'Not glued'),
      ...[{ id: 'base', label: viewer.model.info.title }, ...s.refs.map((r) => ({ id: r.id, label: r.label || r.shape }))]
        .filter((r) => r.id !== id).map((r) => h('option', { value: r.id, selected: r.id === p.glued_to }, 'Glued to ' + r.label)));
    glue.onchange = () => patch({ glued_to: glue.value || null });
    part.replaceChildren(h('h3', null, ref ? ref.label || ref.shape : viewer.model.info.title), material, glue,
      check('Held in place', p.held, (held) => patch({ held })),
      ...(MATERIALS[p.material]?.magnet ? [check('Flip poles', p.flip, (flip) => patch({ flip }))] : []));
    readAt = 0;
  }
  const force = (n: number) => `${n.toFixed(n < 10 ? 2 : 1)} N (${n * 1e5 / EARTH >= 1000 ? (n * 1e5 / EARTH / 1000).toFixed(1) + ' kg' : (n * 1e5 / EARTH).toFixed(0) + ' g'})`;
  function read(): void {
    const r = sim?.reading(host.selected());
    const rows: [string, string, string?][] = [];
    if (sim && r) {
      rows.push(['Weight', `${r.grams.toFixed(r.grams < 10 ? 1 : 0)} g`]);
      if (r.magnetN > 0.005) rows.push(['Magnet pull', force(r.magnetN)]);
      if (sim.handN) rows.push(['Your pull', force(sim.handN)]);
      if (r.hitJ >= 0.001) rows.push(['Hardest hit', `${r.hitJ.toFixed(3)} J` + (r.load === null ? '' : ` · ${r.load < 0.6 ? 'fine' : r.load < 1 ? 'near its limit' : 'may crack or dent'} (${Math.round(r.load * 100)}%)`),
        r.load !== null && r.load >= 1 ? 'bad' : undefined]);
      if (r.turned > 1) rows.push(['Turned', `${r.turned.toFixed(0)}°`]);
      if (sim.pulling !== null) rows.push(['Pull test', force(sim.pulling)]);
      else if (sim.pulled?.id === host.selected()) {
        const { newtons, released } = sim.pulled;
        rows.push(['Pull test', !released ? 'Still holding at 500 N' : newtons < 0.02 ? 'Nothing holds it' : `Let go at ${force(newtons)}`]);
      }
    }
    readings.replaceChildren(...rows.flatMap(([k, v, tone]) => [h('dt', null, k), h('dd', { class: tone || '' }, v)]));
  }

  viewer.onPose = (dt) => {
    if (!on || !sim) return;
    if (running) {
      debt = Math.min(debt + dt, 0.05);
      // On a slow device time runs slower instead of the page freezing.
      for (const until = performance.now() + 11; debt >= sim.dt && performance.now() < until; debt -= sim.dt) sim.step();
      pose();
    }
    if (performance.now() > readAt) { readAt = performance.now() + 200; read(); }
  };

  // ------------------------------------------------------------------ push and pull by hand
  const stage = viewer.container;
  stage.addEventListener('pointerdown', (e) => {
    if (!on || !sim || host.blocked() || e.button !== 0 || e.shiftKey || e.ctrlKey || !e.isPrimary) return;
    const { hit, owners, ray } = pickAssembly(viewer, e);
    if (!hit) return;
    const id = owners.get(hit.object)!, held = sim, root = viewer.model!.root;
    host.select(id);
    if (!held.grab(id, root.worldToLocal(hit.point.clone()))) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    stage.setPointerCapture(e.pointerId);
    viewer.rig.autoRotate = false;
    viewer.rig.touch(true);
    setRunning(true);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(viewer.camera.getWorldDirection(new THREE.Vector3()), hit.point);
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const c = viewer.canvasRect;
      ray.setFromCamera(new THREE.Vector2((ev.clientX - c.x) * 2 / c.w - 1, 1 - (ev.clientY - c.y) * 2 / c.h), viewer.camera);
      const point = ray.ray.intersectPlane(plane, new THREE.Vector3());
      if (point) held.pullTo(root.worldToLocal(point));
      viewer.rig.touch(true);
    };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      stage.removeEventListener('pointermove', move);
      stage.removeEventListener('pointerup', end);
      stage.removeEventListener('lostpointercapture', end);
      held.release();
    };
    stage.addEventListener('pointermove', move);
    stage.addEventListener('pointerup', end);
    stage.addEventListener('lostpointercapture', end);
  }, true);

  return { el, toggle, active: () => on, refresh };
}
