import * as T from 'three';
import { api, authUrl, errText } from '../net/api';
import { store } from '../store';
import type { Model } from '../types';
import { shared } from '../viewer/shared';
import { Card, INK } from './card';
import { bounds, Content, grips, loadParts, stages, type Stage } from './content';
import { Dial, type Item } from './dial';
import { Callout, Contact, laboratory, Portal, Sparks } from './effects';
import { Guides } from './guides';
import { Hands, type Host, type Target } from './hands';
import { clashAway } from './heavy';
import { cut } from './hologram';
import { link, solve, type Stick } from './magnet';
import { suspects, transform, Piece, type Side } from './manipulation';
import { Sound } from './sound';
import { Tray } from './tray';
import { Voice, type Request } from './voice';

const V = T.Vector3;
const mm = (v: T.Vector3) => v.toArray().map(x => +((x * 1000).toFixed(2)));
const xyz = ([x,y,z]: number[]) => new V(x, z, -y);
const clock = (s: number) => Math.floor(s / 3600) + 'h ' + String(Math.floor(s / 60) % 60).padStart(2, '0') + 'm';
type Menu = 'root' | 'scenes' | 'view' | 'object';
// Where the user keeps the dial and the tray, relative to the bench.
const KEEP = 'forge.quest.places';
type Fit = { pairs: { id: string; state: string; gap_mm: number; intersection_mm3: number | null }[] };

export class Workshop implements Host {
  readonly scene = new T.Scene();
  readonly camera = new T.PerspectiveCamera(70, 1, .014, 50);
  readonly bench = new T.Group();
  /** Everything that is interface rather than the work itself. */
  private chrome = new T.Group();
  readonly sound = new Sound();
  readonly dial = new Dial(cue => this.sound.play(cue, this.dial.root.position.x));
  readonly guides = new Guides();
  readonly tray = new Tray(this.chrome, {
    sound: cue => this.sound.play(cue, this.tray.root.position.x),
    place: (m, at) => this.place(m, at),
    moved: () => { this.shifted = 'tray'; },
  });
  private carried = false;
  private shifted?: 'dial' | 'tray' | 'bench';
  private portal = new Portal();
  private contact = new Contact();
  private sparks = new Sparks();
  private callout = new Callout();
  private lab = laboratory();
  private toast = new Card(.44, .05, 1024, 115);
  private telemetry = new Card(.26, .20, 768);
  private camera2d = new Card(.26, .156, 640);
  private ruler = { points: [] as T.Vector3[], line: new T.Line(new T.BufferGeometry().setFromPoints([new V(), new V()]),
    new T.LineBasicMaterial({ color: 0xffbd65, depthTest: false, transparent: true })), label: new Card(.12, .034, 420, 118) };
  readonly hands = new Hands(this);
  readonly voice = new Voice(r => this.command(r), message => this.tell(message));
  content = new Content('Model');
  measuring = false;
  private parked?: Content;
  private busy = false;
  private closed = false;
  private placed = false;
  private immersed = false;
  private section: number | null = null;
  private note = '';
  private until = 0;
  private menu: Menu = 'root';
  private last = 0;
  private touched = 0;
  private checking = false;
  private checked = '';
  private checks = 0;
  private crossing?: [Piece, Piece];
  private feed = { id: '', at: 0, image: undefined as HTMLImageElement | undefined };
  private syncing: Promise<void> = Promise.resolve();
  private seen: unknown;

  constructor(private renderer: T.WebGLRenderer, private exit: () => void, private paired: boolean) {
    this.scene.add(this.bench, this.lab.root);
    this.ruler.line.visible = this.ruler.label.plane.visible = false;
    this.ruler.line.frustumCulled = false;
    this.toast.plane.position.set(0, .185, -.10);
    this.telemetry.plane.position.set(-.36, .07, -.03);
    this.camera2d.plane.position.set(-.36, -.125, -.01);
    this.telemetry.plane.rotation.y = this.camera2d.plane.rotation.y = .5;
    this.chrome.add(this.guides.ring, this.dial.root, this.hands.nodes, this.tray.root, this.portal.root, this.contact.root,
      this.callout.root, this.toast.plane, this.telemetry.plane, this.camera2d.plane, this.ruler.line, this.ruler.label.plane);
    this.bench.add(this.chrome, this.guides.brackets, this.sparks.points);
    this.seen = store.playground.value;
    this.recall();
  }

  get loading() { return this.busy; }

  tell(message: string, seconds = 5) {
    this.note = message;
    this.until = performance.now() + seconds * 1000;
  }
  refuse(why: string) { this.tell(why); this.sound.play('warn'); }
  private task(fn: () => Promise<unknown>) { return () => void fn().catch(e => this.refuse(errText(e))); }

  private async run(action: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.note = '';
    try { await action(); }
    finally { this.busy = false; }
  }

  async open(stage: Stage, id?: string, gcode?: string) {
    await this.run(async () => {
      const current = this.content;
      const from = this.parked || current;
      // Plate, slices and Model show what is selected, else the primary.
      const model = id || from.selected?.modelId || from.modelId || store.model.value?.id || store.models.value[0]?.id || '';
      const next = !id && this.parked?.stage === stage ? this.parked : new Content(stage);
      if (next !== this.parked) {
        try { await next.load(model, gcode); }
        catch (e) { next.dispose(); throw e; }
      }
      if (this.closed) { next.dispose(); return; }
      this.hands.cancel();
      // Keep the hand-built layout while reviewing plate, layers and telemetry.
      if (current.parts.length && current === from && current.editable && !['Model','Playground'].includes(stage)) {
        this.parked = current;
        current.group.removeFromParent();
      } else if (current !== next) current.dispose();
      if (next.editable) {
        if (this.parked !== next) this.parked?.dispose();
        this.parked = undefined;
      }
      this.content = next;
      this.bench.add(next.group);
      this.crossing = undefined;
      this.clearRuler();
      this.menu = 'root';
      this.touched = performance.now();
      this.sound.play('build');
      this.sparks.burst(new V(0, -.16, 0), 70, .16, 0x59d8ff, new V(0, .22, 0));
      if (next.warning) this.tell(next.warning);
      if (this.voice.live) this.voice.context(this.status());
    });
  }

  private async add(id: string, at?: T.Vector3) {
    const c = this.content;
    if (!c.editable) throw new Error('Open Model or Playground first');
    await this.run(async () => {
      const { parts, owner } = await loadParts(id, { id: 'q' + Date.now().toString(36) });
      if (this.closed || c !== this.content) { for (const p of parts) p.dispose(); return; }
      c.checkpoint();
      const existing = bounds(c.parts);
      // Same design scale and orientation as the scene, to the right of what is there.
      const { position, quaternion, scale } = c.view;
      transform(parts, new V(), position, quaternion, scale.x);
      const box = bounds(parts), move = new V();
      if (at) move.copy(at).sub(box.getCenter(new V()));
      else if (!existing.isEmpty()) {
        move.copy(existing.getCenter(new V())).sub(box.getCenter(new V()));
        move.x = existing.max.x + .03 - box.min.x;
      }
      for (const p of parts) p.position.add(move);
      c.adopt(parts, owner);
      c.focus(parts[0]);
      if (!at) c.animate(() => c.fit());
      this.sparks.burst(at || parts[0].position, 40, .14, 0x59d8ff);
      this.touched = performance.now();
      this.sound.play('build');
      this.tell(c.label(parts[0]) + ' added' + (c.stage === 'Playground' ? '  /  Save sends it to Forge' : ''));
      if (this.voice.live) this.voice.context(this.status());
    });
  }

  private status() {
    const c = this.content;
    return {
      stage: c.stage, model_id: c.path ? c.path.meta.model_id : c.modelId, gcode_id: c.path?.meta.id,
      layer: c.path?.layerIndex, selected: c.selected?.key, magnet: this.hands.magnet,
      holding: this.hands.busy, title: c.title, warning: c.warning, count: c.parts.length,
      units: 'Local preview mm [right,back,up], XYZ rotation degrees relative to loaded pose. Display scale includes fit.',
      parts: c.parts.map(p => {
        const at = c.target(p), {x,y,z} = at.position, r = at.quaternion;
        const e = new T.Euler().setFromQuaternion(new T.Quaternion(r.x, -r.z, r.y, r.w));
        const size = p.bounds.getSize(new V());
        return { id: p.key, model_id: p.modelId, name: p.name, visible: p.visible, center: mm(new V(x,-z,y)),
          size_mm: mm(new V(size.x,size.z,size.y)), rotation: [e.x,e.y,e.z].map(n => +T.MathUtils.radToDeg(n).toFixed(1)),
          scale: +at.scale.x.toFixed(5), group: p.links.values().next().value?.key };
      }),
    };
  }

  /** A miniature let go over the bench. Reviewing something else first returns to the Playground. */
  private async place(m: Model, at: T.Vector3) {
    try {
      if (this.busy) throw new Error('Still loading. Try again in a moment');
      if (!this.content.editable) await this.open('Playground');
      await this.add(m.id, at);
    } catch (e) { this.refuse(errText(e)); }
  }

  private toggleLibrary() {
    this.tray.open = !this.tray.open;
    if (!this.tray.open) return;
    this.tell('Pinch a miniature and pull it onto the bench', 6);
    // Kiosk displays have no desktop library panel to populate this list.
    this.task(async () => store.models.set(await api.get<Model[]>('/api/models')))();
  }

  private keep() {
    const { rest } = this.dial, { position: p, quaternion: q } = this.tray.root;
    try {
      localStorage.setItem(KEEP, JSON.stringify([rest.position, rest.quaternion, p, q].map(v => v.toArray())));
    } catch { /* private browsing: it lasts for this session */ }
  }
  private recall() {
    try {
      const [a, b, c, d] = JSON.parse(localStorage.getItem(KEEP) || 'null') as number[][];
      if (![...a, ...b, ...c, ...d].every(Number.isFinite) || new V(...a).length() > 1.5 || new V(...c).length() > 1.5) return;
      this.dial.rest.position.fromArray(a);
      this.dial.rest.quaternion.fromArray(b as [number, number, number, number]);
      this.tray.root.position.fromArray(c);
      this.tray.root.quaternion.fromArray(d as [number, number, number, number]);
    } catch { /* first visit */ }
  }

  private magnet(on: boolean) {
    this.hands.magnet = on;
    if (!on) {
      this.content.unlink();
      this.parked?.unlink();
    }
  }

  // ------------------------------------------------------------------ hands
  aim(ray: T.Ray, point: T.Vector3): Target | undefined {
    const moveDial = (at: T.Vector3 | undefined): Target | undefined => at && { point: at, drag: by => {
      this.dial.rest.position.add(by);
      this.dial.root.position.add(by);
      this.shifted = 'dial';
    } };
    const target = this.tray.hit(ray, point, true) || moveDial(this.dial.handle(ray, point, true))
      || this.dial.hit(ray) || moveDial(this.dial.handle(ray, point, false)) || this.tray.hit(ray, point, false);
    if (target) return target;
    const handle = this.guides.handle.position.clone().add(this.guides.ring.position);
    if (point.distanceTo(handle) < .045 || ray.distanceSqToPoint(handle) < .018 ** 2)
      return { point: handle, drag: by => {
        this.bench.position.add(by.clone().applyQuaternion(this.bench.quaternion));
        // The bench moves. The dial and tray stay where they were put.
        for (const p of [this.dial.rest.position, this.dial.root.position, this.tray.root.position]) p.sub(by);
        this.shifted = 'bench';
      } };
    return undefined;
  }
  poke(side: Side, tip: T.Vector3) { return this.dial.poke(side, tip) || this.tray.poke(side, tip); }

  mark(point: T.Vector3) {
    // Kept in design space so the figure survives moving and zooming the bench.
    const { points } = this.ruler;
    if (points.length === 2) points.length = 0;
    this.content.view.updateMatrix();
    points.push(point.applyMatrix4(this.content.view.matrix.clone().invert()));
    this.sound.play('press', point.x);
    this.tell(points.length === 2 ? 'Distance ' + this.distance() : 'Pinch the second point', 8);
  }
  private distance() { return (this.ruler.points[0].distanceTo(this.ruler.points[1]) * 1000).toFixed(2) + ' mm'; }
  private clearRuler() { this.ruler.points.length = 0; this.measuring = false; }

  slice(dz: number) { if (this.section !== null) this.section = T.MathUtils.clamp(this.section + dz, -.4, .4); }

  grabbed(piece: Piece) {
    this.content.checkpoint();
    this.touched = performance.now();
    this.sound.play('grab', piece.position.x);
    if (this.voice.live) this.voice.context(this.status());
  }

  private nameOf(p: Piece) { return this.content.grip === 'Model' ? this.content.label(p) : p.name; }
  caught(stick: Stick, piece: Piece) {
    this.sound.play('snap', piece.position.x);
    this.sparks.burst(stick.pivot.clone().add(stick.shift), 14, .12, 0x6dffd0);
  }

  freed(parts: Piece[]) {
    this.content.separate(parts);
    this.sound.play('release', parts[0].position.x);
    this.sparks.burst(parts[0].position, 8, .08, 0xffbd65);
  }

  dropped(set: Set<T.Object3D>, piece: Piece, point: T.Vector3, speed: T.Vector3, stick?: Stick) {
    const c = this.content, parts = c.parts.filter(p => set.has(p));
    this.touched = performance.now();
    const thrown = Hands.thrown(speed);
    if (c.editable && c.grip !== 'All' && (thrown || this.portal.inside(point))) {
      this.discard(parts, thrown ? speed.clampLength(0, 2.6) : this.portal.root.position.clone().sub(piece.position).multiplyScalar(2));
      return;
    }
    if (stick) {
      link(parts, stick.other);
      this.tell('Attached to ' + this.nameOf(stick.other) + '  /  Pull gently to take it off');
      this.sound.play('snap', piece.position.x);
      this.sparks.burst(piece.position, 34, .22, 0x6dffd0);
    } else {
      // Moved some other way, such as a resize with both hands: no longer touching means no longer attached.
      const near = c.attached(parts);
      if (near.length && c.grip !== 'All' && !solve(parts, near)) c.separate(parts);
      this.sound.play('release', piece.position.x);
    }
    if (c.editable && c.grip !== 'All') void this.inspectClash(parts);
    if (this.voice.live) this.voice.context(this.status());
  }

  private discard(parts: Piece[], speed?: T.Vector3) {
    const c = this.content;
    if (!parts.length) return;
    const [first] = parts, name = c.stage === 'Playground' ? c.label(first) : first.name;
    const partial = c.stage === 'Playground' && c.parts.some(p => p.owner === first.owner && !parts.includes(p));
    for (const p of parts.slice(0, 6)) this.sparks.burst(p.position, 26, .25, 0xff8a3c, speed?.clone().multiplyScalar(.6));
    this.sound.play('toss', first.position.x);
    c.discard(parts, speed);
    this.crossing = undefined;
    this.tell(partial ? first.name + ' hidden here  /  Forge keeps whole models. Use Grab: Model to remove it all'
      : name + ' discarded  /  Undo brings it back', 8);
    this.sync();
  }
  private sync() {
    const c = this.content;
    this.syncing = this.syncing.then(() => c.sync()).catch(e => this.refuse('Forge was not updated: ' + errText(e)));
  }
  private step(back: boolean) {
    if (!this.content.undo(back)) { this.tell(back ? 'Nothing to undo' : 'Nothing to redo'); return; }
    this.crossing = undefined;
    this.touched = performance.now();
    this.sync();
  }
  private edit(fn: () => void) { this.content.checkpoint(); fn(); this.touched = performance.now(); }

  // Exact collision checks run in a worker, so dense or touching meshes cannot stall the headset.
  private async inspectClash(parts: Piece[]) {
    const c = this.content, { pieces, pairs } = suspects(parts, c.parts.filter(p => !parts.includes(p)));
    const mine = ++this.checks;
    this.checking = true;
    try {
      const hit = pairs.length ? await clashAway(pairs) : -1;
      if (mine !== this.checks || c !== this.content || this.closed) return;
      const before = this.crossing, found = pieces[hit];
      this.crossing = found?.every(p => c.parts.includes(p)) ? found : undefined;
      if (this.crossing && !before) this.sound.play('warn');
    } catch { /* The warning is an aid. Check fit remains the measurement. */ }
    finally { if (mine === this.checks) this.checking = false; }
  }

  private watch() {
    const c = this.content, held = this.hands.held;
    if (!held.size || !c.editable || c.grip === 'All' || this.checking) return;
    const parts = c.parts.filter(p => held.has(p));
    const pose = parts.map(p => [...p.position, ...p.quaternion, p.scale.x].map(v => v.toFixed(4))).join();
    if (pose === this.checked) return;
    this.checked = pose;
    void this.inspectClash(parts);
  }

  private async checkFit() {
    const c = this.content, id = c.selected?.owner;
    if (c.stage !== 'Playground' || !id) throw new Error('Open Playground and select a model');
    if (c.dirty || !c.owners.get(id)?.saved) throw new Error('Save first. Forge measures the saved layout');
    this.tell('Measuring exact solids…', 30);
    const { pairs } = await api.post<Fit>('/api/playground/contact', { ref_id: id });
    if (!pairs.length) { this.tell('Nothing else in the scene to check against'); return; }
    const name = (owner: string) => c.owners.get(owner)?.title || owner;
    this.tell(pairs.slice(0, 2).map(p => name(p.id) + ': ' + (p.state === 'overlap'
      ? 'OVERLAP' + (p.intersection_mm3 ? ' ' + p.intersection_mm3.toFixed(1) + ' mm³' : '')
      : p.state === 'contact' ? 'touching' : p.gap_mm.toFixed(2) + ' mm clear')).join('   '), 15);
    if (pairs.some(p => p.state === 'overlap')) this.sound.play('warn');
  }

  private async save() {
    const c = this.content;
    await this.syncing;
    const loose = await c.save();
    this.sound.play('snap');
    this.sparks.burst(new V(0, -.16, .1), 50, .2, 0x6dffd0, new V(0, .15, 0));
    this.tell(loose?.length ? 'Saved. ' + loose.join(', ') + ' was taken apart: Forge stores whole models, so its parts stay in this session'
      : 'Layout saved to Forge', 8);
  }

  async command(r: Request): Promise<object> {
    const c = this.content;
    if (r.action === 'status') return this.status();
    if (this.busy) throw new Error('Wait for loading');
    if (r.action === 'inspect') {
      this.tell('Omarchy requested a view of the virtual workspace');
      return { ...this.status(), jpeg: this.capture() };
    }
    if (this.hands.busy) throw new Error('Release the part before editing');
    const stage = stages.find(s => s.toLowerCase() === r.action);
    if (stage) await this.open(stage, r.model_id, r.gcode_id);
    else {
      const p = r.part_id ? c.parts.find(p => p.key === r.part_id) : c.selected;
      switch (r.action) {
        case 'magnet_on': case 'magnet_off': this.magnet(r.action === 'magnet_on'); break;
        case 'show_all': c.focus(c.selected); break;
        case 'actual': this.edit(() => c.actual()); break;
        case 'reset': this.edit(() => c.reset()); break;
        case 'add':
          if (!r.model_id) throw new Error('Need model_id');
          await this.add(r.model_id);
          break;
        case 'layer':
          if (!c.path || c.stage === 'Live' || r.index === undefined) throw new Error('Choose a sliced layer first');
          c.path.setLayer(r.index);
          break;
        default: {
          if (!p || !c.editable) throw new Error('Choose a model part');
          if (r.action === 'explode') { this.edit(() => c.explode(true)); break; }
          if (r.action === 'select' || r.action === 'isolate') { c.focus(p, r.action === 'isolate'); this.touched = performance.now(); break; }
          c.settle();
          const center = p.position.clone();
          let change: () => void;
          if (r.action === 'move' && r.delta_mm)
            change = () => transform(p.links, center, center.clone().addScaledVector(xyz(r.delta_mm!), .001));
          else if (r.action === 'scale' && r.factor) change = () => transform(p.links, center, center, undefined, r.factor);
          else if (r.action === 'rotate' && r.rotation) {
            const q = new T.Quaternion().setFromEuler(new T.Euler(...r.rotation.map(T.MathUtils.degToRad) as [number,number,number]));
            change = () => transform(p.links, center, center, new T.Quaternion(q.x, q.z, -q.y, q.w));
          } else throw new Error('Missing or invalid preview action parameters');
          this.edit(() => c.animate(change));
          c.focus(p);
        }
      }
    }
    return this.status();
  }

  // Render virtual objects only from the headset angle. No framebuffer from the
  // compositor, hand joints, navigation panel, or room pixels enter the image.
  private capture() {
    const renderer = this.renderer;
    const old = renderer.getRenderTarget();
    const viewport = renderer.getViewport(new T.Vector4());
    const camera = this.camera.clone();
    const c = this.content;
    c.settle();
    for (const p of c.parts) p.paint.uniforms.uReveal.value = 1.2;
    const box = bounds(c.parts.filter(p => p.visible));
    if (box.isEmpty()) throw new Error('Nothing visible');
    const center = this.bench.localToWorld(box.getCenter(new V()));
    const size = Math.max(.01, box.getSize(new V()).length());
    camera.position.sub(center).normalize().multiplyScalar(size * 1.4).add(center);
    camera.lookAt(center);
    camera.fov = 47;
    camera.aspect = 1;
    camera.near = size * .01;
    camera.far = size * 4;
    camera.updateProjectionMatrix();
    const n = 768;
    const target = new T.WebGLRenderTarget(n, n, { colorSpace: T.SRGBColorSpace });
    const canvas = document.createElement('canvas');
    canvas.width = n;
    canvas.height = n + n/2;
    const ctx = canvas.getContext('2d')!;
    try {
      renderer.xr.enabled = false;
      this.chrome.visible = this.lab.root.visible = false;
      this.guides.select(this.chosen());
      renderer.setRenderTarget(target);
      const draw = (x: number, y: number, width: number) => {
        renderer.setViewport(0, 0, width, width);
        renderer.render(this.scene, camera);
        const pixels = new Uint8Array(width * width * 4);
        renderer.readRenderTargetPixels(target, 0, 0, width, width, pixels);
        const image = ctx.createImageData(width, width);
        for (let i = 0; i < width; i++)
          image.data.set(pixels.subarray(i*width*4, (i+1)*width*4), (width-1-i)*width*4);
        ctx.putImageData(image, x, y);
      };
      draw(0, 0, n);
      // Two smaller angles reveal details hidden behind the selected object.
      for (const [i, axis] of [new V(1,0,0), new V(0,1,0)].entries()) {
        camera.position.copy(axis).applyQuaternion(this.bench.quaternion).multiplyScalar(size*1.4).add(center);
        camera.up.set(0, 1-i, -i).applyQuaternion(this.bench.quaternion);
        camera.lookAt(center);
        draw(i*n/2, n, n/2);
      }
      return canvas.toDataURL('image/jpeg', .86).split(',')[1];
    } finally {
      renderer.setViewport(viewport);
      renderer.setRenderTarget(old);
      renderer.xr.enabled = true;
      this.chrome.visible = true;
      this.lab.root.visible = this.immersed;
      target.dispose();
    }
  }

  // ------------------------------------------------------------------ menus
  private chosen() {
    const c = this.content, p = c.selected;
    return !p || c.path || !c.editable ? [] : c.grip === 'Model' ? c.family(p) : c.grip === 'Group' ? c.parts.filter(q => c.grabSet(p).has(q)) : [p];
  }

  private items(): [string, Item[], Item] {
    const c = this.content, path = c.path, p = c.selected;
    const to = (menu: Menu) => () => { this.menu = menu; };
    const back: Item = { icon: 'prev', label: 'Back', act: to('root') };
    const need = (fn: (p: Piece) => void) => () => { if (p) fn(p); else this.tell('Grab or point at a part first'); };
    if (this.menu === 'scenes') return ['Scenes', [
      ...stages.map(s => ({ icon: ({ Model: 'object', Playground: 'scenes', Plate: 'frame', Sliced: 'library', Live: 'live' } as const)[s],
        label: s, on: s === c.stage, act: this.task(() => this.open(s)) })),
      { icon: 'call', label: this.voice.active ? 'End call' : 'Omarchy', on: this.voice.active, act: () => {
        if (this.paired) void this.voice.toggle();
        else this.tell('Omarchy voice is optional and is not paired yet');
      } },
      { icon: 'frame', label: 'Recenter', act: () => {
        this.placed = false;
        this.dial.rest.position.copy(this.dial.dock.position);
        this.dial.rest.quaternion.copy(this.dial.dock.quaternion);
        this.tray.home();
        this.keep();
      } },
      { icon: 'exit', label: 'Exit', warn: true, act: this.exit },
    ], back];
    if (this.menu === 'view') return ['View', [
      { icon: 'style', label: c.style, on: c.style !== 'Solid', act: () => c.restyle() },
      { icon: 'section', label: 'Section', on: this.section !== null, act: () => {
        this.section = this.section === null ? p?.position.z ?? 0 : null;
        if (this.section !== null) this.tell('Pinch empty space and pull to move the cut', 7);
      } },
      { icon: 'explode', label: c.spread.size ? 'Assemble' : 'Explode', on: c.spread.size > 0, act: () => this.edit(() => c.explode(!c.spread.size)) },
      { icon: 'measure', label: 'Measure', on: this.measuring, act: () => {
        const on = !this.measuring;
        this.clearRuler();
        this.measuring = on;
        if (on) this.tell('Pinch two surface points', 8);
      } },
      { icon: 'frame', label: 'Fit', act: () => c.animate(() => c.fit()) },
      { icon: 'lab', label: this.immersed ? 'Room' : 'Lab', on: this.immersed, act: () => { this.immersed = !this.immersed; } },
      { icon: 'reset', label: 'Reset', act: () => this.edit(() => c.reset()) },
      { icon: 'redo', label: 'Redo', act: () => this.step(false) },
    ], back];
    if (this.menu === 'object') return [p ? c.grip === 'Model' ? c.label(p) : p.name : 'Object', [
      { icon: 'copy', label: 'Duplicate', act: need(p => this.edit(() => { c.duplicate(p); this.sound.play('build'); })) },
      { icon: 'isolate', label: c.isolated ? 'Show all' : 'Isolate', on: c.isolated, act: need(p => c.focus(p, !c.isolated)) },
      { icon: 'lock', label: p?.frozen ? 'Unlock' : 'Lock', on: p?.frozen, act: need(p => {
        const locked = !p.frozen;
        for (const q of this.chosen()) q.frozen = locked;
      }) },
      { icon: 'detach', label: 'Detach', act: need(() => this.edit(() => c.unlink(this.chosen()))) },
      { icon: 'trash', label: 'Discard', warn: true, act: need(() => { const parts = this.chosen(); c.checkpoint(); this.discard(parts); }) },
      { icon: 'size', label: 'Its size', act: need(() => this.edit(() => c.animate(() => {
        const parts = this.chosen(), centre = bounds(parts).getCenter(new V());
        transform(parts, centre, centre, undefined, c.view.scale.x / parts[0].scale.x);
      }))) },
      { icon: 'check', label: 'Check fit', act: this.task(() => this.checkFit()) },
      { icon: 'next', label: 'Next', act: () => {
        const owners = c.grip === 'Model' ? c.parts.filter((q, i) => c.parts.findIndex(o => o.owner === q.owner) === i) : c.parts;
        const i = owners.findIndex(q => c.grip === 'Model' ? q.owner === p?.owner : q === p);
        c.focus(owners[(i + 1) % owners.length], c.isolated);
        this.touched = performance.now();
      } },
    ], back];

    const shared: Item[] = [
      { icon: 'scenes', label: 'Scenes', act: to('scenes') },
    ];
    const size: Item = { icon: 'size', label: 'True size', act: () => this.edit(() => c.actual()) };
    if (c.stage === 'Sliced' && path) return ['Layer ' + (path.layerIndex + 1), [...shared,
      ...[1, 10, -10, -1].map((d): Item => ({ icon: d > 0 ? 'plus' : 'minus', label: Math.abs(d) + (Math.abs(d) > 1 ? ' layers' : ' layer'),
        act: () => path.setLayer(path.layerIndex + d) })),
      { icon: 'turn', label: 'Turn', act: () => this.turn() },
    ], size];
    if (!c.editable) return [c.stage, [...shared,
      { icon: 'turn', label: 'Turn', act: () => this.turn() },
      { icon: 'frame', label: 'Fit', act: () => c.animate(() => c.fit()) },
      { icon: 'lab', label: this.immersed ? 'Room' : 'Lab', on: this.immersed, act: () => { this.immersed = !this.immersed; } },
    ], size];
    return [c.view.scale.x.toPrecision(3) + '× view', [...shared,
      { icon: 'object', label: 'Object', act: to('object') },
      { icon: 'view', label: 'View', act: to('view') },
      { icon: 'hand', label: 'Grab: ' + c.grip, on: c.grip !== 'Part', act: () => {
        c.grip = grips[(grips.indexOf(c.grip) + 1) % grips.length];
        this.tell({ Part: 'Hands move single parts', Model: 'Hands move complete models', Group: 'Hands move everything that is attached together', All: 'Hands move the whole scene' }[c.grip]);
      } },
      { icon: 'magnet', label: 'Magnet', on: this.hands.magnet, act: () => {
        this.magnet(!this.hands.magnet);
        this.tell(this.hands.magnet ? 'Magnet on  /  Parts stick when close. Pull gently to take them off' : 'Magnet off  /  Links released');
      } },
      { icon: 'undo', label: 'Undo', act: () => this.step(true) },
      { icon: 'save', label: c.stage === 'Playground' ? c.dirty ? 'Save' : 'Saved' : 'Save', on: c.stage === 'Playground' && c.dirty,
        act: this.task(() => this.save()) },
    ], size];
  }

  private turn() {
    const c = this.content;
    c.animate(() => transform([c.view, ...c.parts], new V(), new V(), new T.Quaternion().setFromAxisAngle(new V(0,1,0), Math.PI/4)));
  }

  // ------------------------------------------------------------------ readouts
  private readouts(now: number, dt: number, eye: T.Vector3) {
    const c = this.content, p = c.selected, card = this.callout.card;
    const facing = (at: T.Vector3) => new T.Quaternion().setFromRotationMatrix(new T.Matrix4().lookAt(eye, at, new V(0,1,0)));
    const chosen = this.chosen(), holding = this.hands.busy;
    const box = chosen.length ? bounds(chosen) : undefined;
    const hover = Object.values(this.hands.pair).some(h => h.hover);
    if (hover || holding) this.touched = now;
    const face = facing(box ? box.getCenter(new V()) : new V());
    this.callout.tick(dt, !!box && c.editable && now - this.touched < 3500, box, face);
    if (p && box) {
      const own = new T.Box3();
      for (const q of chosen) own.union(new T.Box3().copy(q.bounds).translate(q.home));
      const s = mm(own.getSize(new V())), zoom = p.scale.x / c.view.scale.x;
      const hit = this.crossing?.find(q => !chosen.includes(q));
      const state = this.crossing ? 'INTERFERENCE  ·  ' + (hit?.name || '') : p.frozen ? 'LOCKED IN PLACE'
        : p.links.size > chosen.length ? 'LINKED  ·  ' + p.links.size + ' PIECES' : holding && this.hands.stick ? 'ATTACHED  ·  ' + this.nameOf(this.hands.stick.other) : holding && this.hands.magnet ? 'MAGNET SEEKING' : chosen.length > 1 ? chosen.length + ' PARTS' : 'FREE';
      const size = Math.abs(zoom - 1) > .002 ? 'Preview resized to ' + (zoom * 100).toFixed(0) + '%' : 'Design size  ·  shown at ' + p.scale.x.toPrecision(3) + '×';
      const name = c.grip === 'Model' ? c.label(p) : p.name;
      card.draw([name, s, state, size].join('|'), (_, w) => {
        card.frame(this.crossing ? INK.red : holding ? INK.amber : INK.cyan);
        card.text(name, 40, 82, 60, INK.white, w - 80);
        card.text([s[0], s[2], s[1]].map(v => v.toFixed(1)).join(' × ') + ' mm', 40, 160, 66, INK.cyan, w - 80);
        card.text(size, 40, 226, 42, Math.abs(zoom - 1) > .002 ? INK.amber : INK.dim, w - 80);
        card.text(state, 40, 302, 40, this.crossing ? INK.red : INK.amber, w - 80);
      });
    }

    const speak = this.busy ? 'Reconstructing geometry…' : this.note && now < this.until ? this.note
      : !this.hands.tracked ? 'Raise your hands' : this.measuring ? 'Measure  /  Pinch two surface points' : '';
    this.toast.plane.visible = !!speak;
    if (speak) {
      this.toast.draw(speak, (k, w, h) => {
        k.font = '600 42px Rajdhani, sans-serif';
        const width = Math.min(w - 8, k.measureText(speak).width + 90), x = (w - width) / 2;
        k.fillStyle = INK.glass; k.beginPath(); k.roundRect(x, 6, width, h - 12, 26); k.fill();
        k.strokeStyle = INK.cyan; k.globalAlpha = .5; k.lineWidth = 2; k.stroke(); k.globalAlpha = 1;
        const lines = speak.length > 64 && k.measureText(speak).width > w - 90 ? 30 : 42;
        this.toast.text(speak, w / 2, h / 2 + lines / 3, lines, INK.white, w - 60, 'center');
      });
      this.toast.plane.quaternion.copy(facing(this.toast.plane.position));
    }

    const { points, line, label } = this.ruler;
    line.visible = label.plane.visible = points.length === 2;
    if (points.length === 2) {
      c.view.updateMatrix();
      const [a, b] = points.map(q => q.clone().applyMatrix4(c.view.matrix)), at = line.geometry.attributes.position;
      at.setXYZ(0, ...a.toArray()); at.setXYZ(1, ...b.toArray()); at.needsUpdate = true;
      label.plane.position.copy(a).lerp(b, .5).add(new V(0, .022, 0));
      label.plane.quaternion.copy(facing(label.plane.position));
      const text = this.distance();
      label.draw(text, (_, w, h) => { label.frame(INK.amber); label.text(text, w / 2, h / 2 + 20, 62, INK.white, w - 40, 'center', 'Share Tech Mono'); });
    }
    this.printer(now);
  }

  private printer(now: number) {
    const live = this.content.stage === 'Live' && !this.tray.open, { telemetry: t, camera2d: view, feed } = this;
    t.plane.visible = live;
    view.plane.visible = live && !!feed.image;
    if (!live) return;
    const j = store.job.value, s = store.printer.value, online = store.link.value === 'online';
    const temp = (x?: { actual: number; target: number }) => x ? Math.round(x.actual) + ' / ' + Math.round(x.target) + ' °C' : '–';
    const rows: [string, string][] = j && online ? [['LAYER', j.layer + 1 + ' / ' + j.layer_count], ['REMAINING', j.remaining_s ? clock(j.remaining_s) : '–'],
      ['ELAPSED', clock(j.elapsed_s)], ['NOZZLE', temp(s?.temps.hotend)], ['BED', temp(s?.temps.bed)]] : [];
    t.draw(JSON.stringify([j?.name, j?.state, j && Math.round(j.progress * 1000), rows, online]), (k, w) => {
      t.frame(online ? INK.cyan : INK.red);
      t.text(online ? (j?.state || 'idle').toUpperCase() : 'TELEMETRY LOST', 40, 74, 52, j?.state === 'printing' ? INK.cyan : INK.amber, 420);
      if (j) t.text((j.progress * 100).toFixed(1) + '%', w - 40, 78, 66, INK.white, 260, 'right');
      t.text(j?.name || '', 40, 128, 38, INK.dim, w - 80);
      k.fillStyle = '#123a50'; k.fillRect(40, 152, w - 80, 10);
      k.fillStyle = INK.cyan; k.fillRect(40, 152, (w - 80) * (j?.progress || 0), 10);
      rows.forEach(([a, b], i) => {
        t.text(a, 40, 226 + i * 72, 40, INK.dim, 300);
        t.text(b, w - 40, 226 + i * 72, 52, INK.white, 400, 'right');
      });
    });
    if (now < feed.at) return;
    feed.at = now + 2500;
    if (!feed.id) {
      void api.get<{ id: string }[]>('/api/vision/cameras').then(list => { feed.id = list[0]?.id || ''; feed.at = 0; }).catch(() => {});
      return;
    }
    const image = new Image();
    image.onload = () => {
      if (this.closed) return;
      feed.image = image;
      view.draw(String(now), (k, w, h) => {
        k.drawImage(image, 6, 6, w - 12, h - 12);
        k.strokeStyle = INK.cyan; k.lineWidth = 3; k.strokeRect(4, 4, w - 8, h - 8);
        view.text('PRINTER CAMERA', 24, 44, 30, INK.amber, 300);
      });
    };
    image.src = authUrl('/api/vision/cameras/' + encodeURIComponent(feed.id) + '/snapshot.jpg?t=' + Math.round(now));
  }

  /** Follow edits made on the desktop, unless there is unsaved work in hand. */
  private follow() {
    const scene = store.playground.value, c = this.content;
    if (scene === this.seen || this.busy || this.hands.busy) return;
    this.seen = scene;
    if (c.stage !== 'Playground' || !scene) return;
    void this.syncing.then(() => {
      if (this.closed || c !== this.content || JSON.stringify(scene) === JSON.stringify(c.known) || scene !== store.playground.value) return;
      if (c.dirty) this.tell('Forge changed on another display  /  Open Playground to load it', 9);
      else this.task(() => this.open('Playground'))();
    });
  }

  frame(now: number, frame: XRFrame) {
    const space = this.renderer.xr.getReferenceSpace()!;
    const pose = frame.getViewerPose(space);
    if (!pose) { this.hands.cancel(); return; }
    const head = new V().copy(pose.transform.position);
    if (!this.placed) {
      const heading = new V(0,0,-1).applyQuaternion(new T.Quaternion().copy(pose.transform.orientation));
      this.bench.rotation.y = Math.atan2(-heading.x, -heading.z);
      this.bench.position.set(0, -.10, -.55).applyQuaternion(this.bench.quaternion).add(head);
      this.lab.root.position.set(head.x, head.y - 1.35, head.z);
      this.placed = true;
    }
    this.bench.updateMatrixWorld(true);
    const dt = Math.min(.1, Math.max(0, now - this.last) / 1000), c = this.content, path = c.path;
    this.last = now;
    shared.uTime.value = now / 1000;
    if (path && c.stage === 'Live') {
      const j = store.job.value;
      if (store.link.value === 'online' && j && j.gcode_id === path.meta.id && !['done','failed','cancelled'].includes(j.state))
        path.setLiveProgress(j.line, j.z, now, store.printer.value?.position);
      else path.stopLive();
      path.update(dt, now);
    }
    c.tick(dt);
    this.hands.update(frame, space, this.bench, head, now);
    this.watch();
    this.follow();

    const eye = this.bench.worldToLocal(head.clone()), palm = this.hands.palm, { root, rest } = this.dial;
    const facing = (at: T.Vector3) => new T.Quaternion().setFromRotationMatrix(new T.Matrix4().lookAt(eye, at, new V(0,1,0)));
    if (palm) {
      root.position.lerp(palm.position, Math.min(1, dt * 14));
      root.quaternion.slerp(facing(root.position), Math.min(1, dt * 14));
      rest.position.copy(root.position);
      rest.quaternion.copy(root.quaternion);
    } else {
      // Whatever is dragged keeps facing the user.
      if (this.shifted === 'dial') rest.quaternion.copy(facing(rest.position));
      root.position.lerp(rest.position, Math.min(1, dt * 8));
      root.quaternion.slerp(rest.quaternion, Math.min(1, dt * 8));
    }
    if (this.shifted === 'tray') this.tray.root.quaternion.copy(facing(this.tray.root.position));
    if (this.shifted || (this.carried && !palm)) this.keep();
    this.carried = !!palm;
    this.shifted = undefined;
    root.scale.lerp(new V().setScalar(palm ? .7 : .84), Math.min(1, dt * 8));
    this.dial.update(now, ...this.items(), { icon: 'library', label: 'Library', on: this.tray.open, act: () => this.toggleLibrary() });

    const disposable = this.hands.busy && c.editable && c.grip !== 'All';
    this.portal.hot = disposable && this.hands.reach.some(p => this.portal.inside(p));
    this.portal.tick(dt, disposable);
    this.tray.tick(dt, now, store.models.value);
    this.sparks.tick(dt);
    this.guides.tick(now, this.busy);
    this.guides.select(this.chosen());
    this.contact.tick(now, this.hands.stick);
    this.readouts(performance.now(), dt, eye);

    this.lab.root.visible = this.immersed;
    const n = new V(0,0,1).applyQuaternion(this.bench.quaternion);
    cut.value.set(n.x, n.y, n.z, this.section === null ? 1e5
      : n.dot(this.bench.localToWorld(new V(0, 0, this.section))));
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.closed = true;
    cut.value.w = 1e5;
    this.voice.stop();
    for (const o of [this.guides, this.dial, this.hands, this.tray, this.portal, this.contact, this.sparks, this.callout, this.lab,
      this.toast, this.telemetry, this.camera2d, this.ruler.label, this.sound, this.content]) o.dispose();
    this.guides.brackets.geometry.dispose();
    this.ruler.line.geometry.dispose();
    this.ruler.line.material.dispose();
    this.parked?.dispose();
  }
}
