import * as T from 'three';
import { api, authUrl, errText } from '../net/api';
import { store } from '../store';
import type { GcodeFile, Model } from '../types';
import { shared } from '../viewer/shared';
import { Card, INK } from './card';
import { bounds, Content, grips, loadParts, partId, stages, type Stage } from './content';
import { Desk, DESK_Y, length } from './desk';
import { Dial, type Item } from './dial';
import { Callout, Contact, laboratory, Portal, Sparks } from './effects';
import { Guides } from './guides';
import { Hands, type Host, type Target } from './hands';
import { clashAway } from './heavy';
import { cut, styles, type Style } from './hologram';
import { link, solve, type Stick } from './magnet';
import { pick, suspects, transform, Piece, type Side } from './manipulation';
import { Physics, type Kept, type World } from './physics';
import { angled, angles, plateText, settled } from './plate';
import { advise, MOST, readRoom, type Room } from './room';
import { MATERIALS } from '../physics/sim';
import { Sound } from './sound';
import { alike, choose, describe, findModel, findParts, name, relate, say } from './sense';
import { shelve, SITES, Tray, type Found, type Shelved } from './tray';
import { Signs } from './signs';
import { Voice, type Request } from './voice';
import { Wake } from './wake';

const V = T.Vector3;
const mm = (v: T.Vector3) => v.toArray().map(x => +((x * 1000).toFixed(2)));
const xyz = ([x,y,z]: number[]) => new V(x, z, -y);
const clock = (s: number) => Math.floor(s / 3600) + 'h ' + String(Math.floor(s / 60) % 60).padStart(2, '0') + 'm';
type Menu = 'root' | 'scenes' | 'view' | 'object' | 'tests' | 'material' | 'surfaces' | 'steel' | 'desk' | 'print';
const gravities: [string, number][] = [['Earth', 1], ['Mars', .38], ['Moon', .165], ['Zero g', 0]];
// Where the user keeps the dial and the gallery, relative to the bench.
const KEEP = 'forge.quest.places2';
/** Longest that physics may take to prepare a scene, s. */
const PATIENCE = 90;
// The work surface as it was locked: its size and height come back, in front of the user.
const DESK = 'forge.quest.desk';
type Fit = { pairs: { id: string; state: string; gap_mm: number; intersection_mm3: number | null }[] };

export class Workshop implements Host {
  readonly scene = new T.Scene();
  readonly camera = new T.PerspectiveCamera(70, 1, .014, 50);
  readonly bench = new T.Group();
  /** Everything that is interface rather than the work itself. */
  private chrome = new T.Group();
  readonly sound = new Sound();
  readonly dial = new Dial(cue => this.sound.play(cue, this.dial.root.position.x), () => this.pin(!this.dial.pinned));
  readonly guides = new Guides();
  readonly desk = new Desk({
    lock: on => this.lockDesk(on), recommend: () => this.adviseDesk(), units: () => { this.desk.unit = this.desk.unit === 'cm' ? 'in' : 'cm'; this.keepDesk(); },
    sized: () => { this.settle = false; this.fitDesk(); },
    moved: by => { this.settle = false; this.moveBench(() => this.bench.position.add(by.clone().applyQuaternion(this.bench.quaternion))); },
    turned: angle => { this.settle = false; this.moveBench(() => { this.bench.rotation.y += angle; }); },
  });
  private room: Room = { walls: [], tables: [] };
  private spaces: { floor?: XRReferenceSpace; fence?: XRBoundedReferenceSpace } = {};
  private looked = 0;
  private placedAt = 0;
  readonly signs = new Signs(this.desk, { unsaved: () => this.unsaved(), reload: this.task(() => this.renew()) });
  /** The room is still being read, and the user has not touched anything: the surface follows the advice. */
  private settle = true;
  private head = new V();
  private yaw = 0;
  private arranged = false;
  readonly tray = new Tray(this.chrome, {
    sound: cue => this.sound.play(cue, this.tray.root.position.x),
    place: (m, at) => this.place(m, at),
    moved: () => { this.shifted = 'tray'; },
  });
  /** What a search brought has a gallery of its own: above the library, or in its place while that is closed. */
  readonly finds = new Tray(this.chrome, {
    sound: cue => this.sound.play(cue, this.finds.root.position.x),
    place: (m, at) => this.place(m, at),
    moved: () => { this.shifted = 'finds'; this.carried = true; },
  });
  private found?: Shelved[];
  private carried = false;
  /** The gallery the user faces. */
  private front?: Tray;
  private shifted?: 'dial' | 'tray' | 'finds' | 'bench';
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
  readonly voice = new Voice({
    command: r => this.command(r), order: r => this.order(r), message: text => this.tell(text),
    joined: () => { this.told = { focus: '', scene: '', at: 0, settled: 0 }; this.sound.play('build'); this.tell('Omarchy is listening'); },
  });
  /** Her name, heard while no call is open, starts one. */
  readonly wake = new Wake(() => { this.sound.play('snap'); this.tell('Calling Omarchy…', 20); void this.voice.toggle(); },
    () => { if (performance.now() > this.until) this.tell('Listening  /  Say “Omarchy” to call her', 4); });
  /** The user's right, while they look at the open gallery. */
  browsing?: T.Vector3;
  private summoned = 0;
  /** What the user's face is turned to. */
  private gaze: { part?: Piece; gallery: boolean; at: number } = { gallery: false, at: 0 };
  private told = { focus: '', scene: '', at: 0, settled: 0 };
  content = new Content('Model');
  measuring = false;
  /** Running while the physics mode is on. The layout comes back when it ends. */
  physics?: Physics;
  /** Where everything lay when an edit interrupted it. */
  private kept?: Kept;
  private world: World = { magnets: true, moving: true, gravity: 1, materials: new Map(), counts: new Map(), plate: 'auto', floor: 0 };
  /** An edit needs the layout, so physics pauses for it and goes on by itself afterwards, from this moment. */
  private again = 0;
  /** What the running test found, in words. */
  private verdict?: { found: Promise<string>; tell: (what: string) => void };
  private added?: { id: string; at: number; done: Promise<void> };
  private heard = 0;
  private parked?: Content;
  private busy = false;
  private adding = false;
  private closed = false;
  private placed = false;
  private immersed = false;
  get virtual() { return this.immersed; }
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
    this.toast.plane.position.set(0, .30, -.22);
    this.telemetry.plane.position.set(-.62, .30, -.22);
    this.camera2d.plane.position.set(-.62, .10, -.20);
    this.telemetry.plane.rotation.y = this.camera2d.plane.rotation.y = .75;
    const session = renderer.xr.getSession();
    void session?.requestReferenceSpace('local-floor').then(s => { this.spaces.floor = s; }, () => {});
    void session?.requestReferenceSpace('bounded-floor').then(s => { this.spaces.fence = s as XRBoundedReferenceSpace; }, () => {});
    this.chrome.add(this.desk.root, this.signs.root, this.dial.root, this.hands.nodes, this.tray.root, this.finds.root, this.portal.root, this.contact.root,
      this.callout.root, this.toast.plane, this.telemetry.plane, this.camera2d.plane, this.ruler.line, this.ruler.label.plane);
    this.bench.add(this.chrome, this.guides.brackets, this.sparks.points);
    this.seen = store.playground.value;
    this.recall();
  }

  /** Nothing can be picked up while the scene is being replaced. One more model on its way in is no reason. */
  get loading() { return this.busy && !this.adding; }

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
      this.pausePhysics();
      this.world.place = undefined;
      const current = this.content;
      const from = this.parked || current;
      // Plate, slices and Model show what is selected, else the primary.
      const model = id || from.selected?.modelId || from.modelId || store.model.value?.id || store.models.value[0]?.id || '';
      const next = !id && this.parked?.stage === stage ? this.parked : new Content(stage);
      if (next !== this.parked) {
        try { await next.load(model, gcode, stage === 'Plate' && model ? this.printable(model).parts : undefined); }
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
      this.sparks.burst(new V(0, DESK_Y, 0), 70, .3, 0x59d8ff, new V(0, .22, 0));
      if (next.warning) this.tell(next.warning);
    });
  }

  private async add(id: string, at?: T.Vector3) {
    const c = this.content;
    if (!c.editable) throw new Error('Open Model or Playground first');
    await this.run(async () => {
      this.adding = true;
      const { parts, owner } = await loadParts(id, { id: 'q' + Date.now().toString(36) }).finally(() => { this.adding = false; });
      if (this.closed || c !== this.content) { for (const p of parts) p.dispose(); return; }
      // Physics makes room for it and goes on: what fell or was put somewhere stays there.
      const lying = this.physics ? c.parts.map(p => p.box()) : [];
      this.pausePhysics();
      c.checkpoint();
      // Nothing is there to match: an earlier zoom does not count.
      if (!c.parts.length) { c.view.position.set(0, 0, 0); c.view.scale.setScalar(1); }
      const existing = bounds(c.parts), near = existing.clone().expandByScalar(.4);
      for (const b of lying) if (near.intersectsBox(b)) existing.union(b);
      // Same design scale and orientation as the scene, to the right of what is there.
      const { position, quaternion, scale } = c.view;
      transform(parts, new V(), position, quaternion, scale.x);
      const box = bounds(parts), move = new V();
      if (at) move.copy(at).sub(box.getCenter(new V()));
      else if (!existing.isEmpty()) {
        move.copy(existing.getCenter(new V())).sub(box.getCenter(new V()));
        move.x = existing.max.x + .03 - box.min.x;
        move.y = existing.min.y - box.min.y;      // on the same level
      }
      for (const p of parts) p.position.add(move);
      c.adopt(parts, owner);
      if (!c.chosen && c.grip === 'Part') c.grip = 'Model';      // as in the Playground: what was added is one thing
      c.focus(parts[0]);
      // Life-size stays life-size: then it only comes to the middle. With physics on nothing else moves.
      if (!at && !this.again && !this.hands.busy) c.animate(() => Math.abs(c.view.scale.x - 1) < .002 && !existing.isEmpty() ? c.fit(true) : c.frameAll());
      this.sparks.burst(at || parts[0].position, 40, .14, 0x59d8ff);
      this.touched = performance.now();
      this.sound.play('build');
      if (this.again) this.enterPhysics(true);
      this.tell(c.label(parts[0]) + ' added' + (c.stage === 'Playground' ? '  /  Save sends it to Forge' : ''));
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
  private async place(m: Shelved, at: T.Vector3) {
    try {
      if (this.busy) throw new Error('Still loading. Try again in a moment');
      if (!this.content.editable) await this.open('Playground');
      await this.add(m.found ? await this.fetch(m.found) : m.id, at);
    } catch (e) { this.refuse(errText(e)); }
  }

  /** Look for models on the model sites and hang them in the gallery, as pictures to choose from. */
  private async search(query: string) {
    if (!query.trim()) throw new Error('Need query: what to look for');
    this.tell('Searching the model sites for ' + query + ' …', 30);
    const [{ results }] = await Promise.all([api.get<{ results: Omit<Found, 'n'>[] }>('/api/quest/find?q=' + encodeURIComponent(query.trim().slice(0, 200))),
      this.models().catch(() => {})]);
    const own = [...new Set(alike(query).map(m => m.title))];
    const mine = own.length ? `. Already in the user's own library, in case they mean one of those: ${own.slice(0, 6).join('; ')} (add brings it)` : '';
    if (this.closed) return '';
    if (!results.length) { this.tell('Nothing found for ' + query); return `nothing was found for "${query}". Try other words, in English` + mine; }
    const search = Date.now();
    this.found = results.map((f, i) => shelve({ ...f, n: i + 1 }, search));
    this.finds.title = `Found: ${query}`;
    this.finds.rewind();
    if (!this.finds.open) { this.carried = false; this.finds.open = true; }
    const free = results.filter(f => f.free).length;
    this.tell(results.length + ' models found  /  Pull one onto the bench, or tell Omarchy its number', 10);
    return `${results.length} models float in front of the user as numbered pictures, ${free} of them can be brought in: `
      + this.found.map(({ found: f }) => `${f!.n}. ${f!.title} (${SITES[f!.source] || f!.source}${f!.free ? '' : ', look only'})`).join('; ') + mine;
  }

  /** The library id of something found, downloading it unless it is there already. */
  private async fetch(f: Found) {
    const site = SITES[f.source] || f.source;
    if (!f.free) throw new Error(`${site} gives files only to people signed in there. Choose one that is not marked "look only"`);
    // What was fetched as one file of several is not the design: get the rest too.
    const have = store.models.value.find(m => m.source === f.source && m.source_id === f.id && (m.complete || !m.other_files?.some(n => /\.(stl|3mf|obj)$/i.test(n))));
    if (have) return have.id;
    this.tell('Downloading ' + f.title + ' …', 60);
    const { id } = await api.post<Model>('/api/models/import', { source: f.source, id: f.id });
    await this.models().catch(() => {});
    while (this.busy && !this.closed) await new Promise(r => setTimeout(r, 100));
    return id;
  }

  private pin(on: boolean) {
    const { dial } = this;
    dial.pinned = on;
    dial.rest.position.copy(dial.root.position);
    dial.rest.quaternion.copy(dial.root.quaternion);
    this.tell(on ? 'Menu pinned here  /  Move it by its gem' : 'Menu follows your open left palm');
    this.keep();
  }

  private toggleLibrary(open = !this.tray.open) {
    this.tray.open = open;
    // What was found goes with it, and can still be named by its number.
    if (!open) { this.finds.open = false; return; }
    this.tell('Wave to scroll  /  Grab a model and pull it onto the bench', 6);
    // Kiosk displays have no desktop library panel to populate this list.
    this.task(() => this.models())();
  }
  private async models() { store.models.set(await api.get<Model[]>('/api/models')); }

  private keep() {
    const { rest } = this.dial, { position: p, quaternion: q } = this.tray.root;
    try {
      localStorage.setItem(KEEP, JSON.stringify([...[rest.position, rest.quaternion, p, q].map(v => v.toArray()), 'gallery', this.dial.pinned]));
    } catch { /* private browsing: it lasts for this session */ }
  }
  private recall() {
    try {
      const [a, b, c, d, kind, pinned] = JSON.parse(localStorage.getItem(KEEP) || 'null') as [number[], number[], number[], number[], string?, boolean?];
      if (![...a, ...b, ...c, ...d].every(Number.isFinite) || new V(...a).length() > 1.5 || new V(...c).length() > 1.5) return;
      this.dial.rest.position.fromArray(a);
      this.dial.rest.quaternion.fromArray(b as [number, number, number, number]);
      this.dial.pinned = !!pinned;
      if (!kind) return;
      this.arranged = true;
      this.tray.root.position.fromArray(c);
      this.tray.root.quaternion.fromArray(d as [number, number, number, number]);
    } catch { /* first visit */ }
  }

  /** Weight, magnets and gears for what is on the bench. Restarting takes the present settings. */
  private enterPhysics(goOn = false) {
    const c = this.content, kept = goOn ? this.physics?.keep() || this.kept : undefined, ground = kept?.ground ?? this.physics?.ground;
    if (!c.editable || !c.parts.length) throw new Error('Open Model or Playground with something on the bench');
    this.leavePhysics();
    this.hands.cancel();
    this.menu = 'root';
    this.clearRuler();
    this.crossing = undefined;
    if (c.spread.size) c.explode(false);
    this.again = 0;
    c.whole = false;
    const p = this.physics = new Physics(c, this.world, kept, ground);
    this.kept = undefined;
    this.tell('Preparing physics…', 60);
    p.onerror = why => { if (this.physics === p) { this.leavePhysics(); this.refuse('Physics stopped: ' + why); void this.jot('Physics stopped: ' + why, true); } };
    p.onfeel = ({ kind, at, joules = 0 }) => {
      if (kind === 'knock') {
        const now = performance.now();
        if (now - this.heard < 60) return;
        this.heard = now;
        this.sound.play(kind, at.x, Math.min(1.5, .15 + Math.sqrt(joules) * 4));
        return;
      }
      this.sound.play(kind, at.x);
      this.sparks.burst(at, kind === 'snap' ? 34 : 10, .16, kind === 'snap' ? 0x6dffd0 : 0xffbd65);
    };
    p.onreport = r => {
      const heard = this.verdict, name = c.owners.get(r.id)?.title || r.id, share = r.load == null ? '' : r.load > 1 ? ', more than it should take. It may crack' : `, ${(r.load * 100).toFixed(0)}% of what it should take`;
      this.touched = performance.now();
      if (!r.done) {
        if (r.test === 'tilt') this.tell(`Leaning the ground  /  ${r.value.toFixed(0)}°`, 3);
        else if (r.test === 'pull') this.tell(`Pulling  /  ${r.value.toFixed(0)} N`, 3);
        return;
      }
      this.sound.play('snap');
      this.tell(r.broke ? `${name} comes apart  /  ${r.value.toFixed(1)} J, more than it should take. Restart mends it` : r.test === 'tilt' ? r.how === 'holds' ? 'Nothing moves  /  Even at 80°' : `${name} ${r.how}  /  At ${r.value.toFixed(0)}°`
        : r.test === 'pull' ? r.how === 'holds' ? `${name} holds  /  Over ${r.value.toFixed(0)} N` : r.value < .5 ? `${name} is loose  /  Nothing holds it but its weight` : `${name} lets go  /  At about ${r.value.toFixed(r.value < 10 ? 1 : 0)} N, ${(r.value / 9.81).toFixed(r.value < 98 ? 1 : 0)} kg`
          : r.value < .001 ? 'A soft landing  /  No hit worth measuring' : `Hardest hit: ${name}  /  ${r.value.toFixed(2)} J${share}`, 15);
      heard?.tell(this.note);
    };
    p.onready = () => {
      const { gears, links, magnets, crossing, clips, joined } = p.built!, name = (id: string) => c.owners.get(id)?.title || id;
      this.sound.play('build');
      this.touched = performance.now();
      this.tell(crossing.length ? `${name(crossing[0][0])} and ${name(crossing[0][1])} overlap  /  They will push apart`
        : gears.length ? 'Physics on  /  Flick a gear with a fingertip, or take it and swipe'
          : magnets.length ? `Physics on  /  ${magnets.length} magnets ${magnets[0].size.join(' × ')} mm put into the pockets of ${name(magnets[0].id)}`
            : joined.length ? `Physics on  /  ${name(joined[0].a)} and ${name(joined[0].b)} ${joined[0].how === 'chain' ? 'hang in each other. Pick up one, the other follows' : 'are clipped together. Take one in each hand to pull them apart'}`
            : clips.length ? `Physics on  /  ${name(clips[0])} comes apart. Take a part in each hand and pull; push them together until they click`
            : links.length ? `Physics on  /  ${name(links[0].id)} moves in ${links[0].kinds.length} joint${links[0].kinds.length === 1 ? '' : 's'}. Pick it up by one part`
              : 'Physics on  /  Pick up, drop and throw', 9);
    };
  }
  /** While physics is being prepared the user sees what it is busy with. It never takes for ever. */
  private waiting(now: number) {
    const s0 = this.slicing && store.slice.value, step = s0 ? Math.round(s0.progress * 50) : -1;
    if (s0 && step !== this.stepped) this.tell(`Slicing ${this.slicing!.title}  /  ${Math.round(s0.progress * 100)}%  ${s0.message}`, 60);
    this.stepped = step;
    const p = this.physics;
    if (!p || p.ready) return;
    const s = Math.floor((now - p.since) / 1000);
    if (s > PATIENCE) {
      const what = p.doing ? `"${p.doing}"` : 'this scene';
      this.again = 0;
      this.leavePhysics(true);
      this.refuse(`Physics gave up on ${what}  /  It is too detailed. Take it off the bench and try again`);
      void this.jot(`Physics gave up after ${s} s, reading ${what}`, true);
    } else if (s > 1 && s !== this.waited) this.tell(`Preparing physics  /  ${p.doing ? p.doing + ', ' : ''}${s} s`, 3);
    this.waited = s;
  }
  private waited = 0;
  private stepped = -1;
  // ------------------------------------------------------------------ slicing and printing
  /** How the next slice is made. */
  private plan = { supports: false, brim: false, largest: false, layer: .2, infill: 20 };
  /** The plan as it was when the shown slice was made: anything else is not what would be printed. */
  private sliced = '';
  private slicing?: { id: string; title: string; parts?: string[]; done: Promise<string> };
  private sure = -1e9;
  private planText() { const p = this.plan; return `${p.supports ? 'with' : 'no'} supports, ${p.brim ? 'with a' : 'no'} brim, ${p.largest ? 'as large as fits the printer' : 'size as on the bench'}, ${p.layer} mm layers, ${p.infill}% infill`; }
  private numbers(g: GcodeFile) {
    const size = g.settings?.scale as number | undefined;
    const parts = (g.settings?.parts as string[] | undefined)?.length;
    return [g.est_seconds ? clock(g.est_seconds) : '', g.filament_g ? Math.round(g.filament_g) + ' g' : '', g.layer_count ? g.layer_count + ' layers' : '', size && Math.abs(size - 1) > .002 ? Math.round(size * 100) + '% size' : '', parts ? `only ${parts} part${parts > 1 ? 's' : ''}` : ''].filter(Boolean).join('  ·  ');
  }
  /** The library model that is meant, and how large it is on the bench. Undefined size: it is not there.
   *  `parts`: what is left of it, when parts were thrown away, or `only` these pieces; `without`: the names of the rest. */
  private printable(id?: string, only?: Piece[]): { id: string; title: string; scale?: number; parts?: string[]; without: string } {
    const from = this.parked || this.content, p = id ? from.parts.find(q => q.modelId === id) : from.selected?.modelId ? from.selected : from.parts.find(q => q.modelId);
    const model = id || (this.content.path ? this.content.path.meta.model_id : p?.modelId) || from.modelId, found = store.models.value.find(m => m.id === model);
    if (!model) throw new Error('Select a model of the library first');
    const on = p?.modelId === model ? p : from.parts.find(q => q.modelId === model);
    const shown = this.content.path?.meta, design = (on && from.owners.get(on.owner)?.design) || [];
    // A slice in view is sliced again as it is: the same parts.
    const kept = only ? only.map(partId) : shown?.model_id === model ? shown.settings?.parts as string[] | undefined
      : on && from.editable ? from.family(on).map(partId) : undefined;
    const rest = kept ? design.filter(d => !kept.includes(d.id)) : [];
    return { id: model, title: found?.title || 'the model', parts: kept && (rest.length || !design.length) ? [...new Set(kept)].sort() : undefined,
      without: rest.map(d => d.name).join(', '), scale: on && from.editable ? from.target(on).scale.x / from.target(from.view).scale.x : undefined };
  }
  /** Slices on the server and shows the layers. The library model stays as it is. */
  private toLayers(id?: string, only?: Piece[]): Promise<string> {
    const what = this.printable(id, only);
    if (this.slicing) {
      if (this.slicing.id === what.id && String(this.slicing.parts) === String(what.parts)) return this.slicing.done;
      throw new Error(`"${this.slicing.title}" is still being sliced. One at a time`);
    }
    const { plan } = this, made = this.planText(), scale = plan.largest ? 'fit' : what.scale && Math.abs(what.scale - 1) > .002 ? +what.scale.toFixed(4) : undefined;
    store.slice.set({ model_id: what.id, progress: 0, message: 'starting' });
    const work = async () => {
      try {
        const g = await api.post<GcodeFile>(`/api/models/${encodeURIComponent(what.id)}/slice?wait=1`,
          { overrides: { supports: plan.supports, brim: plan.brim, layer_height: plan.layer, infill_percent: plan.infill, ...(scale ? { scale } : {}) }, ...(what.parts ? { parts: what.parts } : {}) });
        if (this.closed) return '';
        store.gcodes.set([g, ...store.gcodes.value.filter(x => x.id !== g.id)]);
        await this.idle();
        await this.open('Sliced', what.id, g.id);
        this.sliced = made;
        this.tell(`Sliced  /  ${this.numbers(g)}`, 12);
        return `"${what.title}" is sliced${what.without ? `, without ${what.without},` : what.parts ? '' : ', all of it,'} and its layers are in view: ${this.numbers(g).replace(/  ·  /g, ', ')}; ${made}. Nothing is printing. To print it: print_menu`;
      } finally { this.slicing = undefined; store.slice.set(null); }
    };
    const done = work();
    done.catch(e => { if (!this.closed) this.refuse('Not sliced: ' + errText(e)); });
    this.slicing = { ...what, done };
    return done;
  }
  /** The latest slice of a model with the parts it has on the bench; made now when there is none. */
  private async showSlice(id?: string, gcode?: string): Promise<string> {
    const what = gcode ? undefined : this.printable(id);
    const made = () => store.gcodes.value.find(g => g.model_id === what?.id && String([...(g.settings?.parts as string[] | undefined || [])].sort()) === String(what?.parts || []));
    if (what && !made()) store.gcodes.set(await api.get<GcodeFile[]>('/api/gcode'));
    if (what && !made()) return this.toLayers(id);
    await this.open('Sliced', what?.id, gcode || made()?.id);
    this.sliced = this.planText();
    const g = this.content.path?.meta;
    return g ? `a slice made earlier: ${this.numbers(g).replace(/  ·  /g, ', ')}. slice makes a new one` : '';
  }
  /** What was said about how to slice. */
  private planned(what: string) {
    const { plan } = this, w = what.toLowerCase();
    for (const part of w.split(/,|;|\band\b|\bwith\b(?!out)/)) {
      const on = !/\b(no|without|off|none|false)\b/.test(part);
      if (/support/.test(part)) plan.supports = on;
      if (/brim/.test(part)) plan.brim = on;
    }
    if (/larg|max|big|fit/.test(w)) plan.largest = true; else if (/as shown|as is|actual|original|design|bench/.test(w)) plan.largest = false;
    const layer = /(\d*\.\d+)/.exec(w), infill = /infill:? ?(\d+)|(\d+) ?%/.exec(w);
    if (layer) { if (+layer[1] < .08 || +layer[1] > .32) throw new Error('Layers are between 0.08 and 0.32 mm'); plan.layer = +layer[1]; }
    if (infill) plan.infill = Math.min(100, +(infill[1] || infill[2]));
  }
  /** Two presses, apart: a finger that slips through the menu starts nothing. */
  private async startPrint() {
    const g = this.content.path?.meta, now = performance.now();
    if (!g || this.content.stage !== 'Sliced') throw new Error('Slice it first');
    if (this.sliced !== this.planText()) throw new Error('The settings have changed  /  Slice again first');
    if (now - this.sure > 8000) { this.sure = now; this.tell(`Is the plate empty?  /  Press again to print  ·  ${this.numbers(g)}`, 8); return; }
    if (now - this.sure < 700) return;
    this.sure = -1e9;
    await api.post('/api/jobs', { gcode_id: g.id });
    this.tell('Print started', 8);
    this.menu = 'root';
    for (const end = performance.now() + 5000; performance.now() < end && store.job.value?.gcode_id !== g.id;) await new Promise(r => setTimeout(r, 200));
    if (store.job.value?.gcode_id === g.id) await this.open('Live');
  }

  /** Write something down in Forge's log, with what was going on: for whoever looks into it later. */
  private async jot(text: string, own = false) {
    const c = this.content, p = this.physics;
    const state = [`stage ${c.stage} "${c.title}", ${c.parts.length} parts`, 'models: ' + ([...new Set(c.parts.map(q => c.owners.get(q.owner)?.title || q.owner))].join(', ') || 'none'),
      'physics ' + (!p ? 'off' : p.ready ? 'on' : `preparing for ${Math.round((performance.now() - p.since) / 1000)} s` + (p.doing ? `, at ${p.doing}` : '')), 'surface ' + this.desk.text() + (this.desk.locked ? ', locked' : '')].join('; ');
    await api.post('/api/quest/note', { text: text.slice(0, 600), state: state.slice(0, 1500), by: own ? 'workshop' : 'user' }).catch(e => { if (!own) throw e; });
  }
  private leavePhysics(abandon = false) {
    const p = this.physics;
    if (!p) return;
    this.hands.cancel();
    this.physics = undefined;
    this.verdict?.tell('');
    this.verdict = undefined;
    if (['tests', 'material', 'surfaces', 'steel'].includes(this.menu)) this.menu = 'root';
    p.dispose(abandon);
  }
  private pausePhysics() {
    if (this.physics) { this.again = performance.now() + 700; this.kept = this.physics.keep(); }
    this.leavePhysics();
    this.content.whole = !!this.again;
  }
  /** For good: the next run starts with magnets in place again. */
  private stopPhysics() {
    this.again = 0;
    this.kept = undefined;
    this.world.magnets = true;
    this.world.counts.clear();
    this.world.floor = 0;
    this.content.whole = false;
    this.leavePhysics(true);
  }
  private resume(now: number) {
    if (!this.again || this.closed) return;
    if (this.busy || this.hands.busy) { this.again = Math.max(this.again, now + 700); return; }
    if (now < this.again) return;
    this.again = 0;
    this.content.whole = false;
    if (this.content.editable && this.content.parts.length) this.task(async () => this.enterPhysics(true))();
  }
  /** One setting or test by name, for the dial and for Omarchy. */
  private tryOut(what: string, piece?: Piece): string {
    if (!this.physics) this.enterPhysics();
    const wish = what.toLowerCase().trim(), on = this.physics!, { world } = this, one = () => {
      const c = this.content, p = piece || c.selected || (new Set(c.parts.map(q => q.owner)).size === 1 ? c.parts[0] : undefined);
      if (!p) throw new Error('Grab or point at a part first');
      return p;
    };
    const g = gravities.find(([n]) => n.toLowerCase() === wish), stuff = Object.entries(MATERIALS).find(([k, m]) => k === wish || m.label.toLowerCase() === wish || (wish === 'magnet' && k === 'n42'))?.[0];
    if (g) { world.gravity = g[1]; on.setGravity(g[1]); this.tell(`Gravity  /  ${g[0]}`); return `gravity is ${g[0]}`; }
    if (stuff) {
      const p = one();
      world.materials.set(p.owner, stuff);
      this.enterPhysics(true);
      return `${this.content.label(p)} is now ${MATERIALS[stuff].label}`;
    }
    const surface = ({ 'steel above': 'above', 'steel below': 'below', 'steel wall': 'wall', 'steel vertical': 'wall', 'vertical steel': 'wall', 'steel upright': 'wall', 'no steel': 'none', 'steel auto': 'auto' } as const)[wish];
    if (surface) {
      world.place = undefined;
      world.plate = surface;
      this.enterPhysics();
      return surface === 'none' ? 'no steel plate' : surface === 'auto' ? 'the steel plate is where the magnets face' : surface === 'wall' ? 'an upright steel plate stands ' + (on.built?.magnets.length ? 'where magnets can reach it, or behind the models when they face up or down' : 'behind the models') : `a steel plate is ${surface} the models`;
    }
    const steel = this.steelOrder(wish);
    if (steel) return steel;
    const level = /^(?:floor|ground) (up|down)(?:(?: by)? (\d+(?:\.\d+)?) ?(mm|cm|m)?)?$/.exec(wish);
    if (level) {
      const by = Math.round(Math.min(2000, +(level[2] || 50) * ({ cm: 10, m: 1000 }[level[3]] || 1))) * (level[1] === 'up' ? 1 : -1), was = on.built?.floor;
      on.moveFloor(by);
      const stuck = by > 0 && on.built && on.built.floor === was;
      this.tell(stuck ? 'The ground is as high as it goes  /  It touches the lowest part' : `Ground ${by > 0 ? 'up' : 'down'}  /  ${Math.abs(by)} mm`);
      return stuck ? 'the ground cannot go higher: it touches the lowest part' : `the ground is ${Math.abs(by)} mm ${by > 0 ? 'higher' : 'lower'}`;
    }
    const some = /^(?:(\d+|no) magnets?|magnets? (\d+))$/.exec(wish);
    if (some) {
      const n = +(some[2] ?? (some[1] === 'no' ? 0 : some[1])), at = on.magnetic(piece || this.content.selected);
      if (on.built && !at) throw new Error(Object.keys(on.built.pockets).length ? 'Which model? Several have pockets for magnets' : 'No model here has pockets for magnets');
      const id = at?.id || one().owner, title = this.content.owners.get(id)?.title || id, fits = Math.min(n, at?.pockets ?? n);
      world.magnets = true;
      world.counts.set(id, fits);
      const { menu } = this;
      this.enterPhysics(true);
      this.menu = menu;      // the next one is a tap away
      return `${title} now has ${fits} magnet${fits === 1 ? '' : 's'}` + (at ? ` in its ${at.pockets} pockets` + (n > fits ? ', more do not fit' : '') : ', if it has that many pockets');
    }
    this.hands.cancel();
    const test = () => { this.verdict?.tell(''); let tell = (_: string) => {}; this.verdict = { found: new Promise(r => { tell = r; }), tell }; };
    const fall = /^drop(?: high|(?: from)? (\d+(?:\.\d+)?) ?(m|cm)?)?$/.exec(wish);
    if (fall) {
      const cm = Math.min(500, fall[1] ? +fall[1] * (fall[2] === 'm' ? 100 : 1) : wish === 'drop high' ? 100 : 25), far = cm < 100 ? cm + ' cm' : cm / 100 + ' m';
      test();
      on.drop(cm * 10);
      this.tell('Dropped from ' + far);
      return 'dropped from ' + far;
    }
    switch (wish) {
      case 'restart': on.restart(); this.tell('Back to the start'); return 'everything is back at the start';
      case 'pull': { const p = one(); test(); on.pull(p); return 'pulled harder and harder'; }
      case 'tilt': test(); on.tilt(); return 'leaned the ground'; 
      case 'clamp': {
        const p = one(), own = on.part(p), gear = on.isGear(p), what = own.length > 1 || this.content.parts.filter(q => q.owner === p.owner).length === 1 ? this.content.label(p) : p.name;
        on.clamp(p);
        const held = on.isClamped(p);
        this.tell(held ? `${what} is clamped  /  ${gear ? 'The whole drive stands still' : 'The amber frame stays where it is'}` : what + ' is free again');
        return held ? `${what} is clamped where it is, shown by an amber frame` + (gear ? '; that stops all the gears' : on.hasGears(p) ? '; its gears still turn' : '') : what + ' is free again';
      }
      case 'slow': case 'normal speed': on.setPace(wish === 'slow' ? .2 : 1); return wish === 'slow' ? 'slow motion, a fifth of real speed' : 'real speed';
      case 'magnets on': case 'magnets off': world.magnets = wish === 'magnets on'; world.counts.clear(); this.enterPhysics(); return wish;
      case 'joints on': case 'joints off': world.moving = wish === 'joints on'; this.enterPhysics(); return wish;
    }
    throw new Error('Physics can try: drop, drop high, pull, tilt, clamp, slow, normal speed, restart, drop 2 m (up to 5 m), magnets on or off, magnets 3 (how many), steel above, steel below, steel wall (upright), no steel, steel auto, steel angle 30 (0 flat, 90 upright), steel turn 45, steel up, down, left, right, closer or away 5 cm, floor up or down (mm), joints on or off, '
      + gravities.map(([n]) => n.toLowerCase()).join(', ') + ', or a material: ' + Object.keys(MATERIALS).join(', '));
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
      this.dial.pinned = true;      // put somewhere by hand
    } };
    const target = this.tray.hit(ray, point, true) || this.finds.hit(ray, point, true) || moveDial(this.dial.handle(ray, point, true))
      || this.dial.hit(ray) || moveDial(this.dial.handle(ray, point, false));
    if (target) return target;
    const sign = this.signs.hit(ray);
    if (sign) return sign;
    const desk = this.desk.hit(ray, point);
    if (desk) return desk;
    const steel = this.steelAt(ray, point);
    if (steel) return steel;
    // The gallery hangs behind the bench: whatever stands in front of it comes first.
    const shelf = this.tray.hit(ray, point, false) || this.finds.hit(ray, point, false);
    return shelf && !pick(this.content.parts, point, ray, new V()) ? shelf : undefined;
  }
  poke(side: Side, tip: T.Vector3) { return this.dial.poke(side, tip) || this.signs.poke(side, tip) || this.desk.poke(side, tip) || this.tray.poke(side, tip) || this.finds.poke(side, tip); }

  // ------------------------------------------------------------------ work surface
  /** The bench goes somewhere else. The dial and the galleries stay where they are in the room. */
  private moveBench(change: () => void) {
    this.bench.updateMatrixWorld(true);
    const was = this.bench.matrixWorld.clone(), stay = [this.dial.root, this.dial.rest, this.tray.root, this.finds.root];
    change();
    this.bench.updateMatrixWorld(true);
    const m = this.bench.matrixWorld.clone().invert().multiply(was), q = new T.Quaternion().setFromRotationMatrix(m);
    for (const o of stay) { o.position.applyMatrix4(m); o.quaternion.premultiply(q); }
    this.shifted = 'bench';
  }
  private get floor() { return this.room.floor; }
  private get deskY() { return this.bench.position.y + DESK_Y; }
  private fitDesk() { Content.reach = T.MathUtils.clamp(Math.min(this.desk.w * .5, this.desk.d), .4, .9); }
  private keepDesk() {
    const { w, d, unit, locked } = this.desk;
    try { localStorage.setItem(DESK, JSON.stringify({ w, d, unit, locked, below: this.head.y - this.deskY, h: this.floor === undefined ? undefined : this.deskY - this.floor })); } catch { /* private browsing */ }
  }
  private savedDesk() {
    try {
      const s = JSON.parse(localStorage.getItem(DESK) || 'null') as { w: number; d: number; unit: string; locked: boolean; below: number; h?: number };
      return s && [s.w, s.d, s.below].every(Number.isFinite) ? s : undefined;
    } catch { return undefined; }
  }
  /** Set the bench up for someone standing or sitting here. `fresh`: by the advice, whatever was kept. */
  private setBench(fresh = false) {
    const { desk, head } = this, advice = desk.advice = advise(head, this.yaw, this.room), saved = this.savedDesk();
    let { w, d, y, x, z, yaw } = advice;
    if (saved?.unit === 'in') desk.unit = 'in';
    if (!fresh && saved?.locked) {
      const own = this.floor !== undefined && Number.isFinite(saved.h) ? this.floor + saved.h! : head.y - saved.below;
      // On the same table as before it lies flat on it again.
      if (advice.how !== 'table' || Math.abs(own - y) > .06) { y = own; yaw = this.yaw; x = head.x - Math.sin(yaw) * (.25 + saved.d / 2); z = head.z - Math.cos(yaw) * (.25 + saved.d / 2); }
      ({ w, d } = saved);
      desk.locked = true;
    }
    desk.size(w, d);
    // Models float over the part within easy reach.
    desk.at.set(0, -(desk.d / 2 - Math.min(desk.d / 2, .33)));
    desk.layout();
    this.bench.rotation.y = yaw;
    this.bench.position.set(x, y - DESK_Y, z).sub(new V(desk.at.x, 0, desk.at.y).applyQuaternion(this.bench.quaternion));
    this.fitDesk();
    // What hangs in the air stays at eye level, however low the surface is.
    const up = T.MathUtils.clamp(head.y - this.bench.position.y - .10, 0, .7);
    this.tray.start.y = this.finds.start.y = .235 + up * .6;
    if (!this.arranged) this.tray.home();
  }
  private adviseDesk() {
    this.settle = false;
    if (this.desk.locked) throw new Error('The surface is locked. Unlock it first');
    this.setBench(true);
    const { how, measured } = this.desk.advice!;
    this.tell('Surface  /  ' + this.desk.text() + (how === 'table' ? ', on your table' : '') + (measured ? '' : '. The room is not known yet: run Space setup on the headset for a better size'), 8);
  }
  private lockDesk(on: boolean) {
    this.settle = false;
    this.desk.locked = on;
    this.sound.play(on ? 'snap' : 'release');
    this.keepDesk();
    this.tell(on ? 'Surface locked  /  ' + this.desk.text() : 'Surface free  /  Pull a corner, its height, or move and turn it', 7);
  }
  /** One order for the surface, for the dial and for Omarchy. */
  private deskOrder(what: string): string {
    const { desk } = this, wish = what.toLowerCase().trim().replace(/centimet(?:er|re)s?/g, 'cm').replace(/inch(?:es)?|"|\bins\b/g, 'in').replace(/×|\bby\b/g, 'x'), now = () => 'the work surface is ' + desk.text() + (desk.locked ? ', locked' : ', not locked yet');
    const metres = (n: string, unit?: string) => +n * ({ cm: .01, mm: .001, m: 1, in: .0254 }[unit || desk.unit] || .01), N = '(\\d+(?:\\.\\d+)?)', U = ' ?(cm|mm|m|in)?';
    if (!wish || wish === 'status') return now() + `. Recommended here: ${desk.adviceText(this.floor)}`;
    if (wish === 'lock' || wish === 'unlock') { this.lockDesk(wish === 'lock'); return now(); }
    if (wish === 'cm' || wish === 'in') { desk.unit = wish; this.keepDesk(); return `its scale is in ${wish === 'cm' ? 'centimetres' : 'inches'}`; }
    if (desk.locked) throw new Error('The surface is locked where it is. Unlock it first');
    if (/^recommend/.test(wish)) { this.adviseDesk(); return now(); }
    const size = new RegExp(`^${N}${U} ?x ?${N}${U}$`).exec(wish), high = new RegExp(`^height ${N}${U}$`).exec(wish), step = new RegExp(`^(up|down|higher|lower)(?: (?:x )?${N}${U})?$`).exec(wish);
    this.settle = false;
    const resize = (w: number, d: number) => {      // the edge towards the user stays
      const front = desk.at.y + desk.d / 2;
      desk.size(w, d);
      desk.at.y = front - desk.d / 2;
      desk.layout(); this.fitDesk();
    };
    if (size) resize(metres(size[1], size[2] || size[4]), metres(size[3], size[4] || size[2]));
    else if (wish === 'larger' || wish === 'smaller') { const k = wish === 'larger' ? 1 : -1; resize(desk.w + k * .2, desk.d + k * .1); }
    else if (high) {
      if (this.floor === undefined) throw new Error('The headset does not know where the floor is. Say how far up or down instead');
      const y = T.MathUtils.clamp(metres(high[1], high[2]), .3, 1.6) + this.floor - this.deskY;
      this.moveBench(() => { this.bench.position.y += y; });
    } else if (step) {
      const by = Math.min(.6, metres(step[2] || (desk.unit === 'cm' ? '2' : '1'), step[3])) * (/up|higher/.test(step[1]) ? 1 : -1);
      this.moveBench(() => { this.bench.position.y += by; });
    } else throw new Error(`The surface can: lock, unlock, recommended, cm, inches, 120 x 60 cm (up to ${length(MOST.w, 'cm')} x ${length(MOST.d, 'cm')}), larger, smaller, height 75 cm, up 5 cm, down 5 cm`);
    desk.height = this.floor === undefined ? undefined : this.deskY - this.floor;
    this.tell('Surface  /  ' + desk.text());
    return now();
  }

  // ------------------------------------------------------------------ steel plate
  /** The plate under a hand: carried and turned by the wrist, like a part. */
  private steelAt(ray: T.Ray, point: T.Vector3): Target | undefined {
    const p = this.physics, steel = p?.steelPlate;
    if (!p || !steel) return;
    const { mesh, half } = steel;
    mesh.updateMatrix();
    const inverse = mesh.matrix.clone().invert(), gem = mesh.userData.gem.position.clone().applyMatrix4(mesh.matrix) as T.Vector3;
    let at: T.Vector3 | undefined = point.distanceTo(gem) < .035 || ray.distanceSqToPoint(gem) < .018 ** 2 ? gem : undefined;
    if (!at && !pick(this.content.parts, point, ray, new V())) {
      const box = new T.Box3(half.clone().negate(), half.clone()), local = point.clone().applyMatrix4(inverse);
      at = box.clone().expandByScalar(.012).containsPoint(local) ? point.clone() : ray.clone().applyMatrix4(inverse).intersectBox(box, new V())?.applyMatrix4(mesh.matrix);
    }
    if (!at) return;
    const held = at.clone(), start = mesh.position.clone().sub(held), turn = mesh.quaternion.clone();
    let from: T.Vector3 | undefined, wrist0: T.Quaternion;
    return { point: at, hold: (to, wrist) => {
      if (this.physics !== p) return;
      if (!from) { from = to.clone(); wrist0 = wrist.clone().invert(); this.sound.play('grab'); return; }
      const q = settled(wrist.clone().multiply(wrist0).multiply(turn), half.toArray());
      p.putPlate(held.clone().add(to).sub(from).add(start.clone().applyQuaternion(q.clone().multiply(turn.clone().invert()))), q);
      this.tell('Steel  /  ' + this.steelText(), 4);
    }, drop: () => this.sound.play('release') };
  }
  private steelText() {
    const steel = this.physics?.steelPlate;
    if (!steel) return 'none';
    const up = steel.at.y - DESK_Y;
    return plateText(steel.q, steel.half.toArray()) + `, ${length(Math.abs(up), this.desk.unit)} ${this.desk.unit} ${up < 0 ? 'below' : 'above'} the surface`;
  }
  /** "steel angle 30", "steel up 5 cm": undefined when it is something else. */
  private steelOrder(wish: string): string | undefined {
    const turn = /^steel (angle|lean|tilt|turn) ([+-]?\d+(?:\.\d+)?)(?: ?(?:°|deg(?:rees)?))?$/.exec(wish), move = /^steel (up|down|left|right|closer|away|higher|lower)(?:(?: by)? (\d+(?:\.\d+)?) ?(mm|cm|m|in|inch|inches)?)?$/.exec(wish);
    if (!turn && !move) return;
    const apply = () => {
      const p = this.physics, steel = p?.steelPlate;
      if (!p || !steel) return false;
      const { half, at, q } = steel, size = half.toArray();
      if (turn) {
        const now = angles(q, size), by = +turn[2], relative = /^[+-]/.test(turn[2]);
        // Over the top it goes on down the other side.
        const about = (axis: T.Vector3) => q.premultiply(new T.Quaternion().setFromAxisAngle(axis, T.MathUtils.degToRad(by)));
        if (turn[1] === 'turn') { if (relative || now.lean < .5) about(new V(0, 1, 0)); else q.copy(angled(now.lean, by, size, q)); }
        else if (relative) { const t = T.MathUtils.degToRad(now.turn), s = Math.cos(t) < -1e-6 ? -1 : 1; about(new V(s * Math.cos(t), 0, -s * Math.sin(t))); }
        else q.copy(angled(by, now.turn, size, q));
      } else {
        const way = ({ up: [0, 1, 0], higher: [0, 1, 0], down: [0, -1, 0], lower: [0, -1, 0], left: [-1, 0, 0], right: [1, 0, 0], closer: [0, 0, 1], away: [0, 0, -1] } as Record<string, number[]>)[move![1]];
        const unit = move![3], far = +(move![2] || 1) * (unit ? ({ mm: .001, cm: .01, m: 1 } as Record<string, number>)[unit] || .0254 : .01);
        at.addScaledVector(new V().fromArray(way), Math.min(1.5, far));
      }
      p.putPlate(at, q);
      this.tell('Steel  /  ' + this.steelText(), 6);
      return true;
    };
    if (apply()) return 'the steel plate is ' + this.steelText();
    // Still being prepared, or there is no plate yet: it comes first.
    const p = this.physics!, { onready } = p;
    if (p.ready) {
      if (p.built?.plate) throw new Error('The plate is out of the way for the drop test. Say restart first');
      this.world.plate = 'below';
      this.enterPhysics(true);
      return this.steelOrder(wish);
    }
    p.onready = () => { onready?.(); if (!apply() && this.physics === p && !p.built?.plate) this.task(async () => { this.steelOrder(wish); })(); };
    return 'the steel plate goes there as soon as physics is ready';
  }

  waved(side: number, speed: number) { this.front?.wave(side, speed); }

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
    this.settle = false;
    if (!this.physics) this.content.checkpoint();
    this.touched = performance.now();
    this.sound.play('grab', piece.position.x);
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
  }

  private discard(parts: Piece[], speed?: T.Vector3) {
    this.pausePhysics();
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
    this.pausePhysics();
    if (!this.content.undo(back)) { this.tell(back ? 'Nothing to undo' : 'Nothing to redo'); return; }
    this.crossing = undefined;
    this.touched = performance.now();
    this.sync();
  }
  private edit(fn: () => void) { this.pausePhysics(); this.content.checkpoint(); fn(); this.touched = performance.now(); }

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
    if (this.physics || !held.size || !c.editable || c.grip === 'All' || this.checking) return;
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

  /** Leaves for the new version of this page. Only a Playground is saved: another stage would replace it. */
  private async renew() {
    if (this.unsaved() === 'saved') await this.save();
    location.reload();
  }
  private unsaved() { const c = this.content; return !c.dirty ? '' as const : c.stage === 'Playground' ? 'saved' as const : 'lost' as const; }
  private async save() {
    this.pausePhysics();
    const c = this.content;
    await this.syncing;
    const loose = await c.save();
    this.sound.play('snap');
    this.sparks.burst(new V(0, -.16, .1), 50, .2, 0x6dffd0, new V(0, .15, 0));
    this.tell(loose?.length ? 'Saved. ' + loose.join(', ') + ' was taken apart: Forge stores whole models, so its parts stay in this session'
      : 'Layout saved to Forge', 8);
  }

  // ------------------------------------------------------------------ Omarchy
  /** What the user is dealing with, most certain first: in hand, pointed at, faced, selected. */
  private attention(): [string, Piece[]][] {
    const c = this.content, { held } = this.hands, { left, right } = this.hands.pair;
    const inHand = c.parts.filter(p => held.has(p)), hover = right.hover || left.hover;
    const whole = (p: Piece) => c.grip === 'Model' ? c.family(p) : [p];
    return ([['Holding', inHand], ['Pointing at', hover ? whole(hover) : []], ['Looking at', this.gaze.part && c.parts.includes(this.gaze.part) ? whole(this.gaze.part) : []],
      ['Selected', c.selected && c.parts.includes(c.selected) ? whole(c.selected) : []]] as [string, Piece[]][]).filter(([, l]) => l.length);
  }
  /** Parts by id or name; without one, what the user means by "this". */
  private meant(query?: string): Piece[] {
    const c = this.content, that = this.attention().filter(([how]) => how !== 'Looking at' || !c.selected).map(([, l]) => l)[0];
    if (query && !/^(this|that|it|these|selected)$/i.test(query.trim())) return findParts(c, query);
    if (!that) throw new Error('Nothing is held, pointed at or selected. Name the part');
    return that;
  }
  /** How large things look next to the real ones, and what has been resized. */
  private sizeText() {
    const c = this.content, view = c.target(c.view).scale.x, off = c.parts.filter(p => Math.abs(c.target(p).scale.x / view - 1) > .002);
    return (Math.abs(view - 1) < .002 ? 'Shown life-size.' : `Shown at ${view.toFixed(2)} times life-size (actual makes it life-size).`)
      + (off.length ? ` Resized: ${off.slice(0, 4).map(p => `${name(p)} to ${Math.round(c.target(p).scale.x / view * 100)}%`).join(', ')}${off.length > 4 ? ` and ${off.length - 4} more` : ''}.` : '');
  }
  private focusText() {
    const c = this.content, job = store.job.value, list = (l: Piece[]) => l.slice(0, 5).map(name).join(', ') + (l.length > 5 ? ` and ${l.length - 5} more` : '');
    return [...this.attention().map(([how, l]) => `${how}: ${list(l)}.`),
      this.found && this.finds.open ? `A gallery of its own shows what was found (${this.finds.title.slice(7)}), in view: ${this.finds.view.map(m => `${m.found?.n}. ${m.title}`).join('; ')}.`
        + (this.finds.pointed?.found ? ` Pointing at number ${this.finds.pointed.found.n}, "${this.finds.pointed.title}".` : '') : '',
      this.tray.open ? `${this.gaze.gallery ? 'Looking at the gallery of the library' : 'The gallery of the library is open'}, showing: ${this.tray.view.map(m => m.title).join(', ') || 'nothing yet'} (${store.models.value.length} models in all).` : 'The gallery is closed.',
      `Style ${c.style}${this.section !== null ? ', cut open' : ''}${c.spread.size ? ', exploded' : ''}${c.isolated ? ', one part isolated' : ''}, magnet ${this.hands.magnet ? 'on' : 'off'}, a hand picks up: ${c.grip}.`,
      `Work surface ${this.desk.text()}, ${this.desk.locked ? 'locked in place' : 'not locked'}.`,
      this.physics ? this.physics.summary() : '',
      this.crossing ? `Overlapping now: ${this.crossing.map(name).join(' and ')}.` : '',
      this.ruler.points.length === 2 ? `The user's ruler reads ${this.distance()}.` : '',
      this.slicing ? `"${this.slicing.title}" is being sliced, ${Math.round((store.slice.value?.progress || 0) * 20) * 5}%: not done yet.` : '',
      c.path ? '' : this.sizeText(), c.dirty ? 'Unsaved changes.' : '', c.path ? `Slice layer ${c.path.layerIndex + 1}.` : '',
      c.stage === 'Live' && job ? `Print ${job.name}: ${job.state}, ${(job.progress * 100).toFixed(1)}%, layer ${job.layer + 1} of ${job.layer_count}${job.remaining_s ? ', ' + clock(job.remaining_s) + ' left' : ''}.` : ''].filter(Boolean).join(' ');
  }
  private async sceneText() {
    const first = this.attention()[0]?.[1].slice(0, 4) || [];
    return await describe(this.content, this.hands.busy ? [] : first) + '\nNow: ' + this.focusText();
  }

  /** Keep her up to date without repeating: the scene when it changes, the user's focus when it settles. */
  private inform(now: number) {
    const { told } = this, c = this.content;
    if (!this.voice.live || this.busy || now < told.at) return;
    told.at = now + 400;
    const focus = this.focusText();
    const scene = this.hands.busy || this.physics ? told.scene : [c.stage, c.title, c.path?.meta.id, ...c.parts.map(p => { const t = c.target(p);
      return p.key + p.visible + [...t.position, ...t.quaternion, t.scale.x].map(v => v.toFixed(3)); })].join();
    if (scene !== told.scene) {
      told.scene = scene;
      told.focus = focus;
      told.at = now + 4000;
      void this.sceneText().then(text => { if (c === this.content) this.voice.context('scene', text); }).catch(() => { told.scene = ''; });
    } else if (focus !== told.focus) {
      // Hands and eyes wander: only what lasts is worth telling.
      if (!told.settled) { told.settled = now; return; }
      told.settled = 0;
      told.focus = focus;
      told.at = now + 1200;
      this.voice.context('focus', 'Now: ' + focus);
    } else told.settled = 0;
  }

  /** An action asked for by voice, answered in words. Distances are design millimetres. */
  async order(r: Request): Promise<string> {
    const c = this.content, now = () => '\nNow: ' + this.focusText();
    if (r.action === 'status') return this.sceneText();
    if (r.action === 'look') {
      await this.idle();
      const jpeg = this.capture(), scene = await this.sceneText();
      const { seen } = await api.post<{ seen: string }>('/api/quest/look', { jpeg, question: r.question?.slice(0, 600), scene: scene.slice(0, 12000) })
        .catch(e => ({ seen: 'The picture could not be examined (' + errText(e) + '). Go by the measurements.' }));
      return 'Seen: ' + seen + '\nMeasured: ' + scene;
    }
    if (r.action === 'gap') {
      const a = this.meant(r.part), rest = r.to ? findParts(c, r.to) : c.parts.filter(p => p.visible && !a.includes(p));
      const found = (await relate(c, a, rest.filter(p => !a.includes(p)))).sort((x, y) => (x.state === 'overlapping' ? -1 : x.gap) - (y.state === 'overlapping' ? -1 : y.gap));
      if (!found.length) throw new Error('There is nothing else to measure to');
      return found.slice(0, 5).map(say).join('.\n') + '.';
    }
    const zoom = c.view.scale.x, before = this.note;
    const reply = await this.command({ ...r, index: r.index === undefined ? undefined : r.action === 'layer' ? r.index - 1 : r.index,
      delta_mm: r.delta_mm?.map(v => v * zoom) }) as { said?: string };
    if (r.action === 'exit') return 'Leaving the workshop.';
    const moved = ['move', 'rotate', 'scale', 'actual', 'its_size', 'put', 'add', 'pick', 'detach', 'reset', 'undo', 'redo', 'playground', 'model'].includes(r.action);
    const said = reply.said || (this.note !== before && performance.now() < this.until ? this.note : '');
    return 'Done' + (said ? ': ' + said : '') + (moved ? '.\n' + await this.sceneText() : '.' + now());
  }

  /** A model may still be on its way in: wait for it, rather than have her ask again and again. */
  private async idle() {
    for (const end = performance.now() + 20000; this.busy && !this.closed && performance.now() < end;) await new Promise(r => setTimeout(r, 100));
    if (this.busy) throw new Error('A model is still loading. Try again in a moment');
  }
  /** Asked twice within moments, one model is meant: an interrupted request goes on here and is then repeated. */
  private async addOnce(id: string): Promise<string | undefined> {
    const last = this.added;
    if (last?.id === id && performance.now() - last.at < 15000 && await last.done.then(() => this.content.parts.some(p => p.modelId === id), () => false))
      return 'it is already on the bench from a moment ago. For a second one use duplicate';
    await this.idle();
    const done = this.add(id), mine = this.added = { id, at: Infinity, done };
    await done;
    mine.at = performance.now();
  }

  async command(r: Request): Promise<object> {
    if (r.action === 'status') return this.status();
    if (r.action === 'look' || r.action === 'gap') return { said: await this.order(r) };
    if (r.action === 'search') return { ...this.status(), said: await this.search(r.query || r.model || '') };
    if (r.action !== 'add') await this.idle();
    const c = this.content;
    if (r.action === 'inspect') {
      this.tell('Omarchy requested a view of the virtual workspace');
      return { ...this.status(), jpeg: this.capture() };
    }
    const tries = r.action === 'physics_try' || r.action === 'physics_on';
    if (tries) this.verdict = undefined;
    if (r.action === 'note') {
      if (!r.value?.trim()) throw new Error('Need value: what to write down');
      await this.jot(r.value.trim());
      this.tell('Written down in the log', 5);
      return { ...this.status(), said: "it is written down in Forge's log, with what was going on in the workshop" };
    }
    let said = this.arrange(r);
    if (tries && this.verdict) {
      const { found } = this.verdict, result = await Promise.race([found, new Promise<string>(done => setTimeout(done, 15000, ''))]);
      this.verdict = undefined;
      said += result ? '. Result: ' + result : '; no result yet, it appears in the workshop';
    }
    if (said === undefined) {
      // "Throw this away" with the part in hand: she takes it from the hand.
      if (r.action === 'discard' && this.hands.busy) {
        const parts = this.meant(r.part || r.part_id);
        this.hands.cancel();
        this.discard(parts);
        return this.status();
      }
      if (['clear', 'slice', 'print_menu', ...stages.map(s => s.toLowerCase())].includes(r.action)) this.hands.cancel();
      if (this.hands.busy && !['add', 'pick'].includes(r.action)) throw new Error('Release the part before editing');
      said = await this.alter(r);
    }
    return { ...this.status(), ...(said ? { said } : {}) };
  }

  /** What changes only the view or the interface, so it works with a part in hand. Undefined: not one of these. */
  private arrange(r: Request): string | undefined {
    const c = this.content, { tray, dial } = this;
    switch (r.action) {
      case 'gallery_open': this.toggleLibrary(true); return 'the library is open' + (this.finds.open ? ', below what was found' : '');
      case 'gallery_close': this.toggleLibrary(false); return 'the gallery is closed';
      case 'gallery_scroll': {
        const other = this.finds.open && (this.front === this.finds || !tray.open);
        if (!other && !tray.open) this.toggleLibrary(true);
        (other ? this.finds : tray).scrollBy(r.by ?? 4);
        return other ? 'scrolled what was found' : 'scrolled the library';
      }
      case 'gallery_find': {
        const m = findModel(r.model || r.model_id || r.query || '');
        if (!tray.open) this.toggleLibrary(true);
        tray.show(m.id);
        return `"${m.title}" is in view`;
      }
      case 'physics_on':
        // A setting said along with it is meant.
        if (r.value?.trim() && !/^(on|start|physics)$/i.test(r.value.trim())) return this.tryOut(r.value, r.part ? this.meant(r.part)[0] : undefined);
        if (this.physics) return this.physics.ready ? 'physics was on already and goes on' : this.physics.summary();
        this.enterPhysics(); return 'physics is being prepared, which takes from a second to half a minute with detailed models. It is NOT on yet: status says when it is. Then things have weight, magnets pull and gears turn, until it is stopped';
      case 'physics_try': return this.tryOut(r.value || '', r.part ? this.meant(r.part)[0] : undefined);
      case 'physics_off': this.stopPhysics(); return 'physics is off, the layout is as it was before';
      case 'surface': return this.deskOrder(r.value || '');
      case 'magnet_on': case 'magnet_off': if (this.physics) return this.tryOut(r.action === 'magnet_on' ? 'magnets on' : 'magnets off'); this.magnet(r.action === 'magnet_on'); return '';
      case 'style': {
        const wish = (r.value || '').toLowerCase();
        const style: Style | undefined = /holo|blue|wire/.test(wish) ? 'Blueprint' : /trans|ray/.test(wish) ? 'X-ray' : styles.find(x => x.toLowerCase().replace(/\W/g, '') === wish.replace(/\W/g, ''));
        if (!style) throw new Error('Styles are ' + styles.join(', '));
        c.restyle(style);
        return style + ' style';
      }
      case 'section_on': this.section ??= c.selected?.position.z ?? 0; return 'the view is cut open; the user can pull the cut with a pinch in empty space';
      case 'section_off': this.section = null; return '';
      case 'ruler_on': this.clearRuler(); this.measuring = true; this.tell('Pinch two surface points', 8); return 'the user now pinches two points';
      case 'ruler_off': this.clearRuler(); return '';
      case 'lab_on': case 'lab_off': this.immersed = r.action === 'lab_on'; return '';
      case 'grab': {
        const grip = grips.find(g => g.toLowerCase() === (r.value || '').toLowerCase());
        if (!grip) throw new Error('A hand can pick up ' + grips.join(', '));
        c.grip = grip;
        c.chosen = true;
        return '';
      }
      case 'menu_open':
        if (!dial.usable) { dial.root.position.copy(dial.dock.position); dial.root.quaternion.copy(dial.dock.quaternion); }
        this.pin(true);
        return 'the menu is pinned in front of the user';
      case 'menu_close': this.pin(false); return 'the menu is hidden; the open left palm shows it';
      case 'recenter':
        this.recenter();
        if (!this.physics) return this.desk.locked ? 'the work surface is locked, so it stayed; the menu and the gallery are back beside it' : '';
        this.hands.cancel();
        this.physics.restart();
        return (this.desk.locked ? 'the work surface is locked and stayed where it is' : 'the bench is in front of the user') + ', and everything is back on it';
      case 'show_all': c.focus(c.selected); return '';
      case 'exit': setTimeout(this.exit, 2500); return '';
    }
  }

  private recenter() {
    // Locked means locked: then only the menu and the galleries come back.
    if (this.desk.locked) this.tell('Surface locked  /  Unlock it to move it here'); else { this.placed = false; this.settle = true; }
    this.arranged = false;
    this.dial.rest.position.copy(this.dial.dock.position);
    this.dial.rest.quaternion.copy(this.dial.dock.quaternion);
    this.tray.home();
    this.carried = false;
    this.keep();
  }

  private named(r: Request) {
    const parts = r.part_id ? this.content.parts.filter(p => p.key === r.part_id) : this.meant(r.part);
    if (!parts.length) throw new Error('Choose a model part');
    return parts;
  }

  private async alter(r: Request): Promise<string | undefined> {
    const c = this.content, stage = stages.find(s => s.toLowerCase() === r.action);
    if (r.action !== 'select' && r.action !== 'add') this.pausePhysics();
    if (r.action === 'slice') {
      const wish = r.model || r.query;
      this.planned(r.value || '');
      if (wish || r.model_id) await this.models();
      const named = r.part || r.part_id ? this.named(r) : undefined, part = named?.[0];
      if (part && !part.modelId) throw new Error(part.name + ' is not a model of the library');
      const id = r.model_id || (wish ? findModel(wish).id : part?.modelId);
      const work = this.toLayers(id, part && part.modelId === id ? named!.filter(p => p.owner === part.owner) : undefined), said = await Promise.race([work, new Promise<undefined>(done => setTimeout(done, 11000))]);
      return said ?? `NOT done yet: "${this.slicing?.title}" is being sliced on the server, ${Math.round((store.slice.value?.progress || 0) * 100)}% so far; ${this.planText()}. Its layers appear in front of the user by themselves. Do not ask again, status tells how far it is`;
    }
    if (r.action === 'print_menu') {
      if (this.slicing) throw new Error(`"${this.slicing.title}" is still being sliced. Print when its layers are in view`);
      if (c.stage !== 'Sliced') throw new Error('Nothing sliced is in view. Call slice first');
      this.menu = 'print'; this.dial.pinned = true; this.touched = performance.now();
      this.tell('Start print is on the menu  /  Press it twice', 10);
      return `the print menu is open. Nothing is printing yet: the user presses Start print twice. ${this.numbers(c.path!.meta).replace(/  ·  /g, ', ')}`;
    }
    if (stage) {
      const wish = r.model || r.query;
      if (wish) await this.models();
      if (stage === 'Sliced') return this.showSlice(r.model_id || (wish ? findModel(wish).id : undefined), r.gcode_id);
      await this.open(stage, r.model_id || (wish ? findModel(wish).id : undefined), r.gcode_id);
      return;
    }
    const turnBy = (degrees: number[]) => {
      const q = new T.Quaternion().setFromEuler(new T.Euler(...degrees.map(T.MathUtils.degToRad) as [number,number,number]));
      return new T.Quaternion(q.x, q.z, -q.y, q.w);
    };
    switch (r.action) {
      case 'its_size': case 'actual': {
        // "Its true size" with nothing named means the real thing: life-size, and no part resized.
        const parts = r.action === 'its_size' && (r.part || r.part_id) ? this.named(r) : undefined;
        if (!parts) {
          this.edit(() => c.actual());
          return 'everything is life-size now, as large as the real things, and every part has its design size';
        }
        const stuck = parts.find(p => p.frozen);
        if (stuck) throw new Error(stuck.name + ' is locked in place. Unlock it first');
        this.edit(() => c.animate(() => { for (const p of parts) { const at = bounds([p]).getCenter(new V()); transform([p], at, at, undefined, c.view.scale.x / p.scale.x); } }));
        return `${parts.length > 1 ? c.label(parts[0]) : parts[0].name} has its design size again. ${this.sizeText()}`;
      }
      case 'reset': this.edit(() => c.reset()); return;
      case 'fit': c.animate(() => c.fit()); return;
      case 'zoom': {
        const factor = r.factor;
        if (!factor) throw new Error('Need factor');
        c.animate(() => { const at = bounds(c.parts).getCenter(new V()); transform([c.view, ...c.parts], at, at, undefined, factor); });
        return;
      }
      case 'turn': this.turn(T.MathUtils.degToRad(r.yaw ?? 45)); return;
      case 'undo': case 'redo': this.step(r.action === 'undo'); return;
      case 'save': await this.save(); return this.note;
      case 'check_fit': {
        const [p] = r.part ? this.meant(r.part) : [];
        if (p) c.focus(p);
        await this.checkFit();
        return this.note;
      }
      case 'add': {
        const wish = r.model || r.query;
        if (!r.model_id && !wish) throw new Error('Need model: its name');
        if (wish) await this.models();
        if (!c.editable) await this.open('Playground');
        return this.addOnce(r.model_id || findModel(wish!).id);
      }
      case 'pick': {
        const list = this.found;
        if (!list && r.model) return this.addOnce(findModel(r.model).id);
        if (!list) throw new Error('Nothing has been searched for. Call search first, or add for a library model');
        const m = r.index ? list[r.index - 1] : r.model ? choose(r.model, list, x => x.title, 'found model') : this.finds.pointed;
        if (!m?.found) throw new Error(r.index ? `There are ${list.length} found models` : 'Which one? Give its number');
        const { found } = m, bring = async () => {
          const id = await this.fetch(found);
          if (!this.content.editable) await this.open('Playground');
          await this.add(id);
          const { kit, missing_files: gone } = store.models.value.find(x => x.id === id) || {};
          return `number ${found.n}, ${m.title}, is on the bench` + (kit ? `, all ${kit.files.length} files of it, ` + (kit.arranged === 'as designed' ? 'put together as designed' : 'laid out side by side: the site has each piece in its printing position and does not say how they go together') : '')
            + (gone?.length ? `. ${gone.length} files could not be downloaded: ${gone.slice(0, 5).join(', ')}` : '');
        }, coming = bring();
        // Many files take a while, and she would be cut off: what comes later says so by itself.
        const said = await Promise.race([coming, new Promise<undefined>(done => setTimeout(done, 11000))]);
        if (said === undefined) coming.then(text => { this.tell(text[0].toUpperCase() + text.slice(1), 10); }, e => { if (!this.closed) this.refuse(errText(e)); });
        return said ?? `number ${found.n}, ${m.title}, is still being downloaded, all of its files. It appears on the bench by itself: do not pick it again`;
      }
      case 'layer':
        if (!c.path || c.stage === 'Live' || r.index === undefined) throw new Error('Choose a sliced layer first');
        c.path.setLayer(r.index);
        return;
    }
    if (!c.editable) throw new Error('Open Model or Playground first');
    if (r.action === 'explode') { this.edit(() => c.explode(true)); return; }
    if (r.action === 'assemble') {
      const wish = r.part || r.part_id, parts = wish ? this.named(r) : c.parts, was = c.spread.size > 0;
      let n = 0;
      this.edit(() => { n = c.assemble(parts); });
      const what = wish ? `"${c.label(parts[0])}"` : 'every model';
      if (!n && !was) return `nothing had to move: the parts of ${what} are where they belong in the design. If it still looks wrong, use look`;
      return (was ? 'the exploded view is together again' : '') + (was && n ? '; ' : '') + (n ? `${n} part${n === 1 ? '' : 's'} of ${what} went back to where they belong in the design` : '');
    }
    if (r.action === 'clear') {
      const n = new Set(c.parts.map(q => q.owner)).size;
      if (!n) return 'the bench was empty already';
      c.checkpoint();
      this.discard([...c.parts]);
      this.tell('The bench is empty  /  Undo brings everything back', 8);
      return `the bench is empty, ${n} model${n > 1 ? 's' : ''} removed; undo brings all back`;
    }
    const named = this.named(r), [p] = named;
    const label = named.length > 1 ? c.label(p) : p.name;
    switch (r.action) {
      case 'select': case 'isolate':
        if (named.length > 1) c.grip = 'Model';
        c.focus(p, r.action === 'isolate');
        this.touched = performance.now();
        return;
      case 'lock': case 'unlock': for (const q of named) q.frozen = r.action === 'lock'; return;
      case 'detach': this.edit(() => c.unlink(named)); return;
      case 'discard': {
        const rest = c.parts.filter(q => q.owner === p.owner && !named.includes(q)).length, whole = c.label(p);
        c.checkpoint();
        this.discard(named);
        return rest ? `only the part ${p.name} is gone, ${rest} more of "${whole}" are still there. To remove all of it name the model; clear empties the bench` : `"${whole}" is gone, all of it`;
      }
      case 'duplicate': {
        const { grip } = c;
        c.grip = named.length > 1 ? 'Model' : 'Part';
        try { this.edit(() => c.duplicate(p)); } finally { c.grip = grip; }
        return;
      }
    }
    c.settle();
    const set = new Set(named.flatMap(q => [...q.links])), centre = bounds(named).getCenter(new V());
    const stuck = [...set].find(q => q.frozen);
    if (stuck) throw new Error(stuck.name + ' is locked in place. Unlock it first');
    let change: () => void;
    if (r.action === 'move' && r.delta_mm) change = () => transform(set, centre, centre.clone().addScaledVector(xyz(r.delta_mm!), .001));
    else if (r.action === 'scale' && r.factor) change = () => transform(set, centre, centre, undefined, r.factor);
    else if (r.action === 'rotate' && r.rotation) change = () => transform(set, centre, centre, turnBy(r.rotation!));
    else if (r.action === 'put' && r.to) {
      const other = findParts(c, r.to).filter(q => !named.includes(q));
      if (!other.length) throw new Error('Put it against another part');
      for (const q of named) for (const o of other) if (q.links.has(o)) c.separate(named);
      const mine = bounds(named), target = bounds(other), half = mine.getSize(new V()).add(target.getSize(new V())).multiplyScalar(.5);
      const [axis, sign] = ({ top: ['y', 1], bottom: ['y', -1], right: ['x', 1], left: ['x', -1], front: ['z', 1], back: ['z', -1] } as Record<string, ['x' | 'y' | 'z', number]>)[r.side || 'top'] || ['y', 0];
      const end = target.getCenter(new V());
      end[axis] += sign * half[axis];
      change = () => transform(named, mine.getCenter(new V()), end);
    } else throw new Error('Missing or invalid preview action parameters');
    this.edit(() => c.animate(change));
    c.focus(p);
    void this.inspectClash([...set]);
    return r.action === 'put' ? `${label} is at the ${r.side || 'top'}, flush by outer size; gap measures the real contact` : undefined;
  }

  // Render virtual objects only from the headset angle. No framebuffer from the
  // compositor, hand joints, navigation panel, or room pixels enter the image.
  private capture() {
    const renderer = this.renderer;
    const old = renderer.getRenderTarget();
    const viewport = renderer.getViewport(new T.Vector4());
    const camera = this.camera.clone();
    const c = this.content;
    if (!this.physics) c.settle();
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
        label: s, on: s === c.stage, act: this.task(() => s === 'Sliced' ? this.showSlice() : this.open(s)) })),
      { icon: 'call', label: this.voice.active ? 'End call' : 'Omarchy', on: this.voice.active, act: () => {
        if (this.paired) void this.voice.toggle();
        else this.tell('Omarchy voice is optional and is not paired yet');
      } },
      { icon: 'desk', label: 'Surface', act: to('desk') },
      { icon: 'frame', label: 'Recenter', act: () => this.recenter() },
      { icon: 'exit', label: 'Exit', warn: true, act: this.exit },
    ], back];
    if (this.menu === 'desk') {
      const { desk } = this, go = (what: string) => () => { try { this.deskOrder(what); } catch (e) { this.refuse(errText(e)); } };
      return [`${length(desk.w, desk.unit)} × ${length(desk.d, desk.unit)} ${desk.unit}`, [
        { icon: 'lock', label: desk.locked ? 'Unlock' : 'Lock', on: desk.locked, act: go(desk.locked ? 'unlock' : 'lock') },
        { icon: 'check', label: 'Best fit', act: go('recommended') },
        { icon: 'plus', label: 'Larger', act: go('larger') },
        { icon: 'minus', label: 'Smaller', act: go('smaller') },
        { icon: 'measure', label: desk.unit === 'cm' ? 'Inches' : 'cm', act: go(desk.unit === 'cm' ? 'in' : 'cm') },
        { icon: 'drop', label: 'Lower', act: go('down') },
        { icon: 'pull', label: 'Higher', act: go('up') },
      ], { ...back, act: to('scenes') }];
    }
    if (this.menu === 'print') {
      const { plan } = this, set = (change: () => void) => () => { change(); this.sure = -1e9; }, ready = c.stage === 'Sliced' && path, asked = performance.now() - this.sure < 8000;
      const next = (list: number[], v: number) => list[(list.indexOf(v) + 1) % list.length];
      return [this.slicing ? 'Slicing ' + Math.round((store.slice.value?.progress || 0) * 100) + '%' : 'Print', [
        ...(ready ? [{ icon: 'print', label: asked ? 'Sure? Print' : 'Start print', on: asked, warn: true, act: this.task(() => this.startPrint()) } as Item] : []),
        { icon: 'section', label: this.slicing ? 'Slicing…' : ready ? 'Slice again' : 'Slice', on: !!this.slicing, act: () => { try { void this.toLayers().catch(() => {}); } catch (e) { this.refuse(errText(e)); } } },
        { icon: 'size', label: plan.largest ? 'Largest' : 'As shown', on: plan.largest, act: set(() => { plan.largest = !plan.largest; }) },
        { icon: 'pull', label: plan.supports ? 'Supports' : 'No supports', on: plan.supports, act: set(() => { plan.supports = !plan.supports; }) },
        { icon: 'frame', label: plan.brim ? 'Brim' : 'No brim', on: plan.brim, act: set(() => { plan.brim = !plan.brim; }) },
        { icon: 'scenes', label: plan.layer + ' mm', act: set(() => { plan.layer = next([.12, .16, .2, .28], plan.layer); }) },
        { icon: 'lab', label: plan.infill + '% infill', act: set(() => { plan.infill = next([10, 15, 20, 30, 50], plan.infill); }) },
      ], back];
    }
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

    if (this.physics) {
      const on = this.physics, { world } = this, go = (what: string) => () => { try { this.tryOut(what); } catch (e) { this.refuse(errText(e)); } };
      const stop: Item = { icon: 'physics', label: 'Stop', on: true, act: () => { this.stopPhysics(); this.tell('Physics off  /  Everything is back where it was'); } };
      const up: Item = { icon: 'prev', label: 'Back', act: to('root') }, now = gravities.findIndex(([, v]) => v === world.gravity), few = on.magnetic(p);
      if (this.menu === 'tests') return ['Tests', [
        { icon: 'drop', label: 'Drop 25 cm', act: go('drop') },
        { icon: 'drop', label: 'Drop 1 m', act: go('drop high') },
        { icon: 'drop', label: 'Drop 2 m', act: go('drop 2 m') },
        { icon: 'pull', label: 'Pull off', act: go('pull') },
        { icon: 'tilt', label: 'Tilt', act: go('tilt') },
        { icon: 'slow', label: on.pace < 1 ? 'Slow motion' : 'Real speed', on: on.pace < 1, act: go(on.pace < 1 ? 'normal speed' : 'slow') },
        { icon: 'reset', label: 'Restart', act: go('restart') },
      ], up];
      if (this.menu === 'material') return [p ? c.label(p) : 'Material', ['pla', 'petg', 'abs', 'tpu', 'rubber', 'wood', 'steel', 'n42'].map((m): Item => (
        { icon: m === 'n42' ? 'magnet' : 'material', label: MATERIALS[m].label.replace(/ \(.*|.*· /, ''), on: on.material(p) === m, act: go(m) })), up];
      if (this.menu === 'steel') {
        const steel = on.steelPlate, { lean } = steel ? angles(steel.q, steel.half.toArray()) : { lean: 0 };
        return [steel ? `Steel ${Math.round(lean)}°` : 'Steel', [
          { icon: 'pull', label: 'Up 1 cm', act: go('steel up 1 cm') },
          { icon: 'tilt', label: 'Lean +5°', act: go('steel lean +5') },
          { icon: 'turn', label: 'Turn +15°', act: go('steel turn +15') },
          { icon: 'next', label: 'Closer', act: go('steel closer 1 cm') },
          { icon: 'drop', label: 'Down 1 cm', act: go('steel down 1 cm') },
          { icon: 'prev', label: 'Away', act: go('steel away 1 cm') },
          { icon: 'turn', label: 'Turn −15°', act: go('steel turn -15') },
          { icon: 'tilt', label: 'Lean −5°', act: go('steel lean -5') },
        ], { ...up, act: to('surfaces') }];
      }
      if (this.menu === 'surfaces') return ['Surfaces', [
        { icon: 'turn', label: 'Steel angle', on: !!world.place, act: to('steel') },
        { icon: 'magnet', label: 'Steel: auto', on: !world.place && world.plate === 'auto', act: go('steel auto') },
        { icon: 'frame', label: 'Steel above', on: !world.place && world.plate === 'above', act: go('steel above') },
        { icon: 'frame', label: 'Steel below', on: !world.place && world.plate === 'below', act: go('steel below') },
        { icon: 'section', label: 'Steel wall', on: !world.place && world.plate === 'wall', act: go('steel wall') },
        { icon: 'minus', label: 'No steel', on: !world.place && world.plate === 'none', act: go('no steel') },
        { icon: 'next', label: 'Ground up', act: go('floor up') },
        { icon: 'drop', label: 'Ground down', act: go('floor down') },
        ...(few ? [{ icon: 'magnet', label: `Magnets ${few.filled}/${few.pockets}`, on: few.filled > 0, act: go('magnets ' + (few.filled > 1 ? few.filled - 1 : few.pockets)) } as Item] : []),
      ], up];
      return ['Physics', [
        { icon: 'frame', label: 'Surfaces', act: to('surfaces') },
        { icon: 'reset', label: 'Restart', act: go('restart') },
        { icon: 'test', label: 'Tests', act: to('tests') },
        { icon: 'material', label: 'Material', act: to('material') },
        { icon: 'lock', label: on.isClamped(p) ? 'Clamped' : 'Clamp', on: on.isClamped(p), act: go('clamp') },
        { icon: 'joint', label: world.moving ? 'Joints' : 'One solid', on: world.moving, act: go(world.moving ? 'joints off' : 'joints on') },
        { icon: 'magnet', label: world.magnets ? 'Magnets: on' : 'Magnets: off', on: world.magnets, act: go(world.magnets ? 'magnets off' : 'magnets on') },
        { icon: 'gravity', label: gravities[now][0], on: world.gravity > 0, act: go(gravities[(now + 1) % gravities.length][0]) },
      ], stop];
    }
    const shared: Item[] = [
      { icon: 'scenes', label: 'Scenes', act: to('scenes') },
    ];
    const size: Item = { icon: 'size', label: 'True size', act: () => this.edit(() => c.actual()) };
    if (c.stage === 'Sliced' && path) return ['Layer ' + (path.layerIndex + 1), [...shared,
      ...[1, 10, -10, -1].map((d): Item => ({ icon: d > 0 ? 'plus' : 'minus', label: Math.abs(d) + (Math.abs(d) > 1 ? ' layers' : ' layer'),
        act: () => path.setLayer(path.layerIndex + d) })),
      { icon: 'turn', label: 'Turn', act: () => this.turn() },
      { icon: 'print', label: 'Print', act: to('print') },
    ], size];
    if (!c.editable) return [c.stage, [...shared,
      ...(c.stage === 'Plate' ? [{ icon: 'print', label: 'Print', act: to('print') } as Item] : []),
      { icon: 'turn', label: 'Turn', act: () => this.turn() },
      { icon: 'frame', label: 'Fit', act: () => c.animate(() => c.fit()) },
      { icon: 'lab', label: this.immersed ? 'Room' : 'Lab', on: this.immersed, act: () => { this.immersed = !this.immersed; } },
    ], size];
    return [c.view.scale.x.toPrecision(3) + '× view', [...shared,
      { icon: 'object', label: 'Object', act: to('object') },
      { icon: 'view', label: 'View', act: to('view') },
      { icon: 'hand', label: 'Grab: ' + c.grip, on: c.grip !== 'Part', act: () => {
        c.grip = grips[(grips.indexOf(c.grip) + 1) % grips.length];
        c.chosen = true;
        this.tell({ Part: 'Hands move single parts', Model: 'Hands move complete models', Group: 'Hands move everything that is attached together', All: 'Hands move the whole scene' }[c.grip]);
      } },
      { icon: 'magnet', label: 'Magnet', on: this.hands.magnet, act: () => {
        this.magnet(!this.hands.magnet);
        this.tell(this.hands.magnet ? 'Magnet on  /  Parts stick when close. Pull gently to take them off' : 'Magnet off  /  Links released');
      } },
      { icon: 'physics', label: 'Physics', act: () => { try { this.enterPhysics(); } catch (e) { this.refuse(errText(e)); } } },
      { icon: 'print', label: 'Print', act: to('print') },
      { icon: 'undo', label: 'Undo', act: () => this.step(true) },
      { icon: 'save', label: c.stage === 'Playground' ? c.dirty ? 'Save' : 'Saved' : 'Save', on: c.stage === 'Playground' && c.dirty,
        act: this.task(() => this.save()) },
    ], size];
  }

  private turn(angle = Math.PI / 4) {
    const c = this.content;
    c.animate(() => transform([c.view, ...c.parts], new V(), new V(), new T.Quaternion().setFromAxisAngle(new V(0,1,0), angle)));
  }

  // ------------------------------------------------------------------ readouts
  private readouts(now: number, dt: number, eye: T.Vector3) {
    const c = this.content, p = c.selected, card = this.callout.card;
    const facing = (at: T.Vector3) => new T.Quaternion().setFromRotationMatrix(new T.Matrix4().lookAt(eye, at, new V(0,1,0)));
    const chosen = this.chosen(), holding = this.hands.busy;
    const box = chosen.length ? bounds(chosen) : undefined;
    const hover = Object.values(this.hands.pair).some(h => h.hover);
    if (hover || holding || this.physics?.spinning) this.touched = now;
    const face = facing(box ? box.getCenter(new V()) : new V());
    this.callout.tick(dt, !!box && c.editable && now - this.touched < 3500, box, face);
    if (p && box) {
      const own = new T.Box3();
      for (const q of chosen) own.union(new T.Box3().copy(q.bounds).translate(q.home));
      const s = mm(own.getSize(new V())), zoom = p.scale.x / c.view.scale.x;
      const hit = this.crossing?.find(q => !chosen.includes(q));
      const state = this.physics?.say(p) || (this.crossing ? 'INTERFERENCE  ·  ' + (hit?.name || '') : p.frozen ? 'LOCKED IN PLACE'
        : p.links.size > chosen.length ? 'LINKED  ·  ' + p.links.size + ' PIECES' : holding && this.hands.stick ? 'ATTACHED  ·  ' + this.nameOf(this.hands.stick.other) : holding && this.hands.magnet ? 'MAGNET SEEKING' : chosen.length > 1 ? chosen.length + ' PARTS' : 'FREE');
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
    const live = this.content.stage === 'Live' && !this.tray.open && !this.finds.open, { telemetry: t, camera2d: view, feed } = this;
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
    if (scene === this.seen || this.busy || this.hands.busy || this.physics) return;
    this.seen = scene;
    if (c.stage !== 'Playground' || !scene) return;
    void this.syncing.then(() => {
      if (this.closed || c !== this.content || JSON.stringify(scene) === JSON.stringify(c.known) || scene !== store.playground.value) return;
      if (c.dirty) this.tell('Forge changed on another display  /  Open Playground to load it', 9);
      else this.task(() => this.open('Playground'))();
    });
  }

  /** Where the user's face points, a few times a second. */
  private notice({ position: p, orientation: o }: XRRigidTransform, now: number) {
    const turned = new T.Quaternion().copy(o), back = this.bench.quaternion.clone().invert(), inverse = this.bench.matrixWorld.clone().invert();
    const ray = new T.Ray(new V().copy(p), new V(0, 0, -1).applyQuaternion(turned)).applyMatrix4(inverse);
    const off = (t: Tray) => ray.direction.angleTo(t.root.position.clone().sub(ray.origin));
    this.front = [this.tray, this.finds].filter(t => t.open && off(t) < .65).sort((a, b) => off(a) - off(b))[0];
    this.browsing = this.front ? new V(1, 0, 0).applyQuaternion(turned).applyQuaternion(back) : undefined;
    if (now < this.gaze.at) return;
    const part = this.hands.busy || this.busy ? undefined : pick(this.content.parts.filter(q => q.key !== 'plate'), new V(9, 9, 9), ray, new V());
    this.gaze = { part, gallery: !part && !!this.browsing, at: now + 300 };
  }

  /** Read the room a few times a second while the surface is not settled, and put it where it belongs. */
  private survey(now: number, frame: XRFrame, space: XRReferenceSpace) {
    const { desk, head } = this;
    if (!this.placed || now > this.looked && (!desk.locked || this.floor === undefined)) {
      this.looked = now + 500;
      this.room = readRoom(frame, space, head, this.spaces.floor, this.spaces.fence);
      const was = desk.advice, next = desk.advice = advise(head, this.yaw, this.room);
      // The scan of the room arrives a moment after the first picture.
      const news = this.settle && was && now - this.placedAt < 8000 && !this.hands.busy && (next.how !== was.how || next.measured !== was.measured);
      if (!this.placed || news) {
        if (!this.placed) this.placedAt = now;
        this.placed = true;
        this.setBench();
        if (!desk.locked) this.tell(`Recommended surface  /  ${desk.adviceText(this.floor)}. Adjust it by its amber handles, then Lock`, 12);
      }
      this.lab.root.position.set(head.x, this.floor ?? head.y - 1.45, head.z);
    }
    desk.height = this.floor === undefined ? undefined : this.deskY - this.floor;
  }

  frame(now: number, frame: XRFrame) {
    const space = this.renderer.xr.getReferenceSpace()!;
    const pose = frame.getViewerPose(space);
    if (!pose) { this.hands.cancel(); return; }
    const head = new V().copy(pose.transform.position);
    const look = new V(0,0,-1).applyQuaternion(new T.Quaternion().copy(pose.transform.orientation));
    this.head.copy(head);
    if (Math.hypot(look.x, look.z) > .2) this.yaw = Math.atan2(-look.x, -look.z);
    this.survey(now, frame, space);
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
    this.notice(pose.transform, now);
    this.hands.update(frame, space, this.bench, head, now);
    this.watch();
    this.resume(performance.now());
    this.waiting(performance.now());
    this.follow();

    const eye = this.bench.worldToLocal(head.clone()), palm = this.hands.palm, { root, rest } = this.dial;
    const facing = (at: T.Vector3) => new T.Quaternion().setFromRotationMatrix(new T.Matrix4().lookAt(eye, at, new V(0,1,0)));
    const { dial } = this, follow = !!palm && !dial.pinned;
    if (follow) {
      if (dial.shown < .05) { root.position.copy(palm.position); root.quaternion.copy(facing(palm.position)); }
      root.position.lerp(palm.position, Math.min(1, dt * 14));
      root.quaternion.slerp(facing(root.position), Math.min(1, dt * 14));
      rest.position.copy(root.position);
      rest.quaternion.copy(root.quaternion);
      this.summoned = now;
    } else {
      // Whatever is dragged keeps facing the user.
      if (this.shifted === 'dial') rest.quaternion.copy(facing(rest.position));
      root.position.lerp(rest.position, Math.min(1, dt * 8));
      root.quaternion.slerp(rest.quaternion, Math.min(1, dt * 8));
    }
    if (this.shifted === 'finds') this.finds.root.quaternion.copy(facing(this.finds.root.position));
    if (this.shifted === 'tray') this.tray.root.quaternion.copy(facing(this.tray.root.position));
    if (this.shifted) this.keep();
    this.shifted = undefined;
    // Gone when the palm closes, unless it is pinned. A moment's grace covers a tracking hiccup.
    const wanted = dial.pinned || follow || now - this.summoned < 350;
    dial.shown += ((wanted ? 1 : 0) - dial.shown) * Math.min(1, dt * 12);
    root.visible = dial.shown > .03;
    root.scale.setScalar(Math.max(.001, (follow ? .7 : .84) * dial.shown));
    this.dial.update(now, ...this.items(), { icon: 'library', label: 'Library', on: this.tray.open, act: () => this.toggleLibrary() });
    if (this.paired && !this.voice.active && this.wake.state === 'off' && now > this.wake.retry) void this.wake.start();
    else if (this.voice.active && this.wake.state !== 'off') this.wake.stop();
    else this.wake.check(performance.now());
    this.inform(now);

    const disposable = !this.physics && this.hands.busy && c.editable && c.grip !== 'All';
    this.portal.hot = disposable && this.hands.reach.some(p => this.portal.inside(p));
    this.portal.tick(dt, disposable);
    if (!this.carried) {
      const { position: p, quaternion: q } = this.finds.root, above = this.tray.open;
      const to = this.tray.root.position.clone().add(new V(0, above ? .385 : 0, above ? .03 : 0).applyQuaternion(this.tray.root.quaternion));
      if (this.finds.root.visible) p.lerp(to, Math.min(1, dt * 7)); else p.copy(to);
      q.copy(this.tray.root.quaternion).multiply(new T.Quaternion().setFromAxisAngle(new V(1, 0, 0), above ? .3 : 0));      // it leans towards the eyes
    }
    this.tray.tick(dt, now, store.models.value);
    this.finds.tick(dt, now, this.found || []);
    // Words and the print's figures hang at eye level, well behind the work.
    const level = T.MathUtils.clamp(eye.y - .10, 0, .7);
    this.toast.plane.position.y = this.finds.open ? this.finds.root.position.y + .23 : this.tray.open ? this.tray.root.position.y + .23 : .24 + level * .55;
    this.telemetry.plane.position.y = .13 + level * .6; this.camera2d.plane.position.y = -.07 + level * .6;
    this.sparks.tick(dt);
    this.desk.tick(now, this.busy, this.floor, eye, dt);
    this.signs.tick(now, eye, this.physics?.where);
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
    this.leavePhysics();
    cut.value.w = 1e5;
    this.voice.stop();
    this.wake.dispose();
    for (const o of [this.guides, this.desk, this.signs, this.dial, this.hands, this.tray, this.finds, this.portal, this.contact, this.sparks, this.callout, this.lab,
      this.toast, this.telemetry, this.camera2d, this.ruler.label, this.sound, this.content]) o.dispose();
    this.ruler.line.geometry.dispose();
    this.ruler.line.material.dispose();
    this.parked?.dispose();
  }
}
