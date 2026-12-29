// The library as a gallery: your models float in an arc above the bench. Pinch one, pull it out, let go.
import * as T from 'three';
import { api, authUrl } from '../net/api';
import type { Model } from '../types';
import { HOLO_TINTS } from '../viewer/shared';
import { Card, INK } from './card';
import type { Target } from './hands';
import { miniAway } from './heavy';
import { Holo } from './hologram';

const V = T.Vector3;
/** A model on one of the model sites: a picture until it is pulled out. `free`: the site gives the file away without signing in. */
export type Found = { n: number; source: string; id: string; title: string; author: string; license: string; free: boolean; picture: string };
export type Shelved = Model & { found?: Found };
export const SITES: Record<string, string> = { printables: 'Printables', thingiverse: 'Thingiverse', myminifactory: 'MyMiniFactory',
  makerworld: 'MakerWorld', nasa: 'NASA', smithsonian: 'Smithsonian' };
export const shelve = (found: Found, search: number): Shelved => ({ id: `found:${search}:${found.source}:${found.id}`, title: found.title,
  source: found.source, version: 0, analysis: null, parts: [], thumbnail_url: found.picture, found });
/** Arc radius (about arm's length, centred on the user), models across it, and their spacing. */
const R = .62, ROWS = 2, REACH = 2.45, STEP = .168 / R, RISE = .172, MINI = .104;
/** Above this only the picture is shown. */
const HEAVY = 1.5e6;
const smooth = (x: number) => T.MathUtils.smoothstep(x, 0, 1);
const halo = new T.RingGeometry(.040, .0425, 48).rotateX(-Math.PI / 2);

class Mini {
  readonly root = new T.Group();
  readonly body = new T.Group();
  readonly paint: Holo;
  readonly name = new Card(.15, .024, 480, 91);
  readonly ring = new T.Mesh(halo, new T.MeshBasicMaterial({ transparent: true, depthWrite: false, side: T.DoubleSide, toneMapped: false }));
  picture?: Card;
  state: 'waiting' | 'loading' | 'ready' = 'waiting';
  constructor(readonly model: Shelved, tint: string) {
    this.paint = new Holo(tint);
    this.name.plane.position.set(0, -.079, .012);
    this.name.plane.material.depthTest = true;
    this.ring.position.y = -.060;
    this.root.add(this.body, this.ring, this.name.plane);
  }
  /** Picture, number and site of something found. */
  private poster(found: Found) {
    const card = this.picture = new Card(.128, .128, 320, 90), image = new Image();
    const paint = (key: string) => card.draw(key, (c, w, h) => {
      card.frame(found.free ? INK.cyan : INK.dim);
      if (image.naturalWidth) {
        const k = Math.max(w / image.naturalWidth, (h - 46) / image.naturalHeight), a = image.naturalWidth * k, b = image.naturalHeight * k;
        c.save(); c.beginPath(); c.roundRect(5, 5, w - 10, h - 52, 18); c.clip();
        c.globalAlpha = found.free ? 1 : .45;
        c.drawImage(image, (w - a) / 2, 5 + (h - 52 - b) / 2, a, b);
        c.restore();
      }
      c.beginPath(); c.arc(40, 40, 30, 0, 7); c.fillStyle = found.free ? INK.amber : INK.dim; c.fill();
      card.text(String(found.n), 40, 54, 42, '#03121f', 52, 'center');
      card.text((SITES[found.source] || found.source) + (found.free ? '' : '  /  look only'), w / 2, h - 16, 28, found.free ? INK.cyan : INK.dim, w - 24, 'center');
    });
    card.plane.material.depthTest = true;
    this.root.add(card.plane);
    paint('empty');
    image.onload = () => paint('picture');
    if (found.picture) image.src = authUrl(found.picture);
    this.state = 'ready';
  }
  async load() {
    if (this.model.found) return this.poster(this.model.found);
    this.state = 'loading';
    try {
      const { model } = this;
      if ((model.analysis?.triangles || 0) > HEAVY) throw new Error('heavy');
      const data = await api.binary(model.glb_url || '/api/models/' + encodeURIComponent(model.id) + '/glb');
      const soup = await miniAway(data), box = new T.Box3().setFromArray(soup), g = new T.BufferGeometry();
      g.setAttribute('position', new T.BufferAttribute(soup, 3));
      g.computeVertexNormals();
      this.paint.span(box);
      const mesh = new T.Mesh(g, this.paint.fill), size = box.getSize(new V());
      const scale = MINI / Math.max(size.x, size.y, size.z, 1e-6);
      mesh.scale.setScalar(scale);
      mesh.position.copy(box.getCenter(new V())).multiplyScalar(-scale);
      this.body.add(mesh);
    } catch {
      const image = new Image();
      image.onload = () => {
        const card = this.picture = new Card(.092, .092, 256, 90);
        card.plane.material.depthTest = true;
        card.draw('picture', (c, w, h) => {
          const k = Math.min(w / image.naturalWidth, h / image.naturalHeight), a = image.naturalWidth * k, b = image.naturalHeight * k;
          c.beginPath(); c.roundRect(0, 0, w, h, 26); c.clip();
          c.drawImage(image, (w - a) / 2, (h - b) / 2, a, b);
        });
        this.root.add(card.plane);
      };
      if (this.model.thumbnail_url) image.src = authUrl(this.model.thumbnail_url);
    }
    this.state = 'ready';
  }
  dress(hot: boolean, held: boolean) {
    this.paint.glow.set(held ? '#6b370b' : hot ? '#0c5f80' : '#000000');
    this.ring.material.color.set(hot || held ? 0xffbd65 : 0x59d8ff);
    this.ring.material.opacity = hot || held ? .95 : .4;
    this.name.draw(this.state + hot, (_, w, h) =>
      this.name.text(this.state === 'ready' ? this.model.title : 'Loading…', w / 2, h * .72, 46, hot ? INK.amber : INK.white, w - 8, 'center'));
  }
  dispose() {
    this.root.removeFromParent();
    this.paint.dispose();
    this.name.dispose();
    this.picture?.dispose();
    this.ring.material.dispose();
    for (const m of this.body.children) if (m instanceof T.Mesh) m.geometry.dispose();
  }
}

export class Tray {
  readonly root = new T.Group();
  /** Bench position of the middle of the arc. */
  readonly start = new V(0, .235, -.24);
  private gem = new T.Mesh(new T.OctahedronGeometry(.011), new T.MeshBasicMaterial({ color: 0xffbd65, toneMapped: false }));
  private arrows = [-1, 1].map(side => {
    const cone = new T.Mesh(new T.ConeGeometry(.017, .034, 4), new T.MeshBasicMaterial({ transparent: true, toneMapped: false }));
    cone.rotation.z = -side * Math.PI / 2;
    cone.position.copy(this.bend(side * (REACH + .3), 0));
    return cone;
  });
  private minis = new Map<string, Mini>();
  private models: Shelved[] = [];
  /** Says what is on show when it is not the library. */
  title = '';
  private banner = new Card(.46, .040, 1104, 92);
  private hot = '';
  private before = '';
  private loading = 0;
  private held?: { mini: Mini; at: T.Vector3; from: T.Vector3 };
  private placing = new Set<Mini>();
  private shown = 0;
  private touching = new Map<string, string>();
  /** Column in the middle of the arc, where it is gliding to, and the speed left from a flick. */
  scroll = 0;
  private goal = 0;
  private flick = 0;
  private dragged = 0;
  private since = 1;      // seconds since the last pull
  open = false;

  constructor(private bench: T.Object3D, private host: {
    sound(cue: 'hover' | 'press' | 'grab' | 'release'): void;
    place(model: Shelved, at: T.Vector3): Promise<void>;
    moved(by: T.Vector3): void;
  }) {
    this.gem.position.set(0, -RISE / 2 - .115, .02);
    this.banner.plane.position.set(0, RISE / 2 + .092, .01);
    this.root.add(this.gem, ...this.arrows, this.banner.plane);
    this.root.visible = false;
    this.home();
  }
  home() { this.root.position.copy(this.start); this.root.rotation.set(0, 0, 0); }

  /** A point on the arc, `column` steps from its middle. The user stands on its axis. */
  private bend(column: number, y: number) { return new V(R * Math.sin(column * STEP), y, R - R * Math.cos(column * STEP)); }
  private column(i: number) { return Math.floor(i / ROWS) - this.scroll; }
  private slot(i: number) { return this.bend(this.column(i), (.5 - i % ROWS) * RISE); }
  /** 1 in view, fading to 0 past the ends of the arc. */
  private presence(i: number) { return smooth((REACH + .5 - Math.abs(this.column(i))) / .5); }
  /** First and last useful scroll positions: a short library sits centred. */
  private get limits(): [number, number] {
    const last = Math.ceil(this.models.length / ROWS) - 1, half = Math.floor(REACH);
    return last <= half * 2 ? [last / 2, last / 2] : [half, last - half];
  }
  private turn(by: number) {
    this.host.sound('press');
    this.flick = 0;
    this.goal = T.MathUtils.clamp(Math.round(this.goal) + by * 3, ...this.limits);
  }
  /** A hand waved across the view: the models follow it, further for a faster wave. */
  wave(side: number, speed: number) {
    this.host.sound('press');
    this.flick = 0;
    this.goal = T.MathUtils.clamp(Math.round(this.goal) - side * T.MathUtils.clamp(Math.round(speed * 2.2), 2, 6), ...this.limits);
  }
  /** Models in view, left to right, the upper row first. */
  get view() {
    return this.models.filter((_, i) => i % ROWS === 0 && this.presence(i) > .5)
      .concat(this.models.filter((_, i) => i % ROWS === 1 && this.presence(i) > .5));
  }
  /** The model a hand points at. */
  get pointed() { return this.models.find(m => m.id === this.before); }
  /** Something else goes on show: start at its beginning. */
  rewind() { this.flick = 0; this.goal = this.scroll = 0; }
  scrollBy(models: number) { this.flick = 0; this.goal = T.MathUtils.clamp(Math.round(this.goal + models), ...this.limits); }
  /** Bring a model into view. */
  show(id: string) {
    const i = this.models.findIndex(m => m.id === id);
    if (i >= 0) this.goal = T.MathUtils.clamp(Math.floor(i / ROWS), ...this.limits);
  }

  /** Bench position of a model in the gallery (used by the browser check). */
  spot(id: string) {
    this.root.updateMatrix();
    return this.slot(this.models.findIndex(m => m.id === id)).applyMatrix4(this.root.matrix);
  }

  /** `near` looks only at what the fingers touch, so a hand at the gallery never presses something behind it. */
  hit(ray: T.Ray, point: T.Vector3, near: boolean): Target | undefined {
    if (!this.open || this.shown < .5) return;
    this.root.updateMatrix();
    const inverse = this.root.matrix.clone().invert();
    const local = ray.clone().applyMatrix4(inverse), p = point.clone().applyMatrix4(inverse);
    const off = (q: T.Vector3) => near ? p.distanceTo(q) : Math.sqrt(local.distanceSqToPoint(q));
    const world = (q: T.Vector3) => q.clone().applyMatrix4(this.root.matrix);
    if (off(this.gem.position) < (near ? .035 : .018)) {
      this.hot = 'grip';
      return { point: world(this.gem.position), drag: by => { this.root.position.add(by); this.host.moved(by); } };
    }
    for (const [i, arrow] of this.arrows.entries()) if (arrow.visible && off(arrow.position) < .036) {
      this.hot = 'arrow' + i;
      return { point: world(arrow.position), press: () => this.turn(i ? 1 : -1) };
    }
    let best = near ? .066 : .058, found = -1;
    this.models.forEach((_, i) => {
      if (this.presence(i) < .5) return;
      const d = off(this.slot(i));
      if (d < best) { best = d; found = i; }
    });
    if (found >= 0) {
      const model = this.models[found], mini = this.minis.get(model.id);
      this.hot = model.id;
      if (!mini || mini === this.held?.mini || this.placing.has(mini)) return;
      return { point: world(this.slot(found)),
        hold: at => {
          if (!this.held) { this.held = { mini, at: at.clone(), from: at.clone() }; this.flick = 0; this.host.sound('grab'); }
          this.held.at.copy(at);
        },
        drop: (at, sure) => this.drop(at, sure) };
    }
    // Between the models: pull the whole gallery sideways.
    const at = near ? p : this.wall(local);
    if (!at || !this.over(at, .05)) return;
    return { point: world(at), drag: by => {
      const x = by.clone().applyQuaternion(this.root.quaternion.clone().invert()).x;
      this.dragged += -x * (near ? 1 : 2.6) / (R * STEP);
    } };
  }
  /** Where a ray from inside the arc meets it. */
  private wall({ origin: o, direction: d }: T.Ray) {
    const z = o.z - R, a = d.x * d.x + d.z * d.z, b = o.x * d.x + z * d.z, c = o.x * o.x + z * z - R * R;
    const root = b * b - a * c;
    if (a < 1e-9 || root < 0) return;
    const t = (-b + Math.sqrt(root)) / a;
    return t > 0 ? o.clone().addScaledVector(d, t) : undefined;
  }
  private over(p: T.Vector3, depth: number) {
    return Math.abs(Math.hypot(p.x, p.z - R) - R) < depth && Math.abs(p.y) < RISE
      && Math.abs(Math.atan2(p.x, R - p.z)) < (REACH + .4) * STEP;
  }

  poke(side: string, tip: T.Vector3) {
    if (!this.open || this.shown < .5) return false;
    this.root.updateMatrix();
    const p = tip.clone().applyMatrix4(this.root.matrix.clone().invert());
    const i = this.arrows.findIndex(a => a.visible && a.position.distanceTo(p) < .034), name = i < 0 ? '' : 'arrow' + i;
    if (name) {
      this.hot = name;
      if (this.touching.get(side) !== name) this.turn(i ? 1 : -1);
    }
    this.touching.set(side, name);
    return !!name;
  }

  private drop(at: T.Vector3, sure: boolean) {
    const held = this.held;
    this.held = undefined;
    if (!held) return;
    this.root.updateMatrix();
    // Lost tracking, a mere tap, or a second thought: it floats back to its place.
    if (!sure || at.distanceTo(held.from) < .06 || this.over(at.clone().applyMatrix4(this.root.matrix.clone().invert()), .05)) {
      this.host.sound('release');
      return;
    }
    this.placing.add(held.mini);
    held.mini.root.position.copy(at);
    void this.host.place(held.mini.model, at.clone()).finally(() => {
      this.placing.delete(held.mini);
      held.mini.root.scale.setScalar(.01);        // it reappears in the gallery
    });
  }

  private glide(dt: number) {
    const [low, high] = this.limits;
    this.since += dt;
    if (this.dragged) {
      this.flick = T.MathUtils.clamp(T.MathUtils.lerp(this.flick, this.dragged / Math.max(this.since, .008), .5), -12, 12);
      this.goal += this.dragged;
      this.dragged = this.since = 0;
    } else if (this.since > .07) {      // hands report unevenly: a gap this short is still the same pull
      this.goal += this.flick * dt;
      this.flick *= Math.exp(-dt * 4);
      if (Math.abs(this.flick) < .4) this.flick = 0;
    }
    this.goal = T.MathUtils.clamp(this.goal, low, high);
    this.scroll += (this.goal - this.scroll) * Math.min(1, dt * 14);
    this.arrows.forEach((a, i) => {
      a.visible = i ? this.goal < high - .05 : this.goal > low + .05;
      a.material.color.set(this.hot === 'arrow' + i ? 0xffbd65 : 0x59d8ff);
      a.material.opacity = this.shown;
    });
  }

  tick(dt: number, now: number, models: Shelved[]) {
    this.models = models;
    this.banner.plane.visible = !!this.title && this.shown > .5;
    if (this.title) this.banner.draw(this.title, (_, w, h) => this.banner.text(this.title, w / 2, h * .72, 50, INK.amber, w - 16, 'center'));
    this.shown += ((this.open ? 1 : 0) - this.shown) * Math.min(1, dt * 7);
    this.root.visible = this.shown > .02;
    if (this.hot && this.hot !== this.before) this.host.sound('hover');
    this.glide(dt);
    this.gem.rotation.y = now / 900;
    this.root.updateMatrix();
    const index = new Map(models.map((m, i) => [m.id, i]));
    if (this.root.visible) models.forEach((m, i) => {
      if (!this.presence(i)) return;
      let mini = this.minis.get(m.id);
      if (mini && mini.model.version !== m.version && mini !== this.held?.mini && !this.placing.has(mini)) {
        mini.dispose(); this.minis.delete(m.id); mini = undefined;
      }
      if (!mini) this.minis.set(m.id, mini = new Mini(m, m.parts?.[0]?.color || HOLO_TINTS[i % HOLO_TINTS.length]));
      if (mini.state === 'waiting' && this.loading < 2) {
        this.loading++;
        void mini.load().finally(() => { this.loading--; });
      }
    });
    const turned = new T.Quaternion();
    for (const [id, mini] of this.minis) {
      const i = index.get(id) ?? -1, held = this.held?.mini === mini, busy = this.placing.has(mini), out = held || busy;
      const there = i < 0 ? 0 : this.presence(i);
      if (i < 0 && mini.model.found && !out) { mini.dispose(); this.minis.delete(id); continue; }     // from an earlier search
      if (!out && (!there || !this.root.visible)) { mini.root.removeFromParent(); mini.root.userData.placed = false; continue; }
      // In the hand it belongs to the bench, so closing or moving the gallery does not touch it.
      if (mini.root.parent !== this.bench) this.bench.add(mini.root);
      const hot = this.hot === id, { root } = mini;
      if (out) root.position.lerp(held ? this.held!.at : root.position, Math.min(1, dt * 26));
      else {
        const at = this.slot(i), column = this.column(i);
        at.y += Math.sin(now / 1300 + i * 1.7) * .004;
        if (hot) at.addScaledVector(new V(-Math.sin(column * STEP), 0, Math.cos(column * STEP)), .03);   // it leans out to meet you
        at.applyMatrix4(this.root.matrix);
        // Follow scrolling exactly. Only the way back from a hand is a glide.
        if (root.userData.placed && !root.userData.home) {
          root.position.lerp(at, Math.min(1, dt * 12));
          root.userData.home = root.position.distanceTo(at) < .004;
        } else if (root.userData.placed) root.position.lerp(at, Math.min(1, dt * 30));
        else { root.position.copy(at); root.userData.placed = root.userData.home = true; root.scale.setScalar(.01); }
        root.quaternion.copy(this.root.quaternion).multiply(turned.setFromAxisAngle(new V(0, 1, 0), -column * STEP));
      }
      if (out) root.userData.home = false;
      // The middle of the arc opens first.
      const wave = out ? 1 : smooth(this.shown * 1.6 - Math.abs(this.column(i)) * .22);
      root.scale.lerp(new V().setScalar(Math.max(.01, (hot && !out ? 1.18 : 1) * there * wave)), Math.min(1, dt * 12));
      mini.name.plane.visible = mini.ring.visible = !out;
      mini.body.rotation.y = now / (busy ? 160 : 2600) + i;
      mini.dress(hot, out);
    }
    this.before = this.hot;
    this.hot = '';
  }

  dispose() {
    for (const m of [this.gem, ...this.arrows]) { m.geometry.dispose(); m.material.dispose(); }
    this.banner.dispose();
    for (const m of this.minis.values()) m.dispose();
  }
}
