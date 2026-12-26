// The library as a tray of miniatures. Pinch one, pull it out, let go over the bench.
import * as T from 'three';
import { api, authUrl } from '../net/api';
import type { Model } from '../types';
import { HOLO_TINTS } from '../viewer/shared';
import { Card, INK } from './card';
import type { Target } from './hands';
import { miniAway } from './heavy';
import { Holo } from './hologram';

const V = T.Vector3;
const COLS = 4, ROWS = 3, CELL_W = .098, CELL_H = .104, HEAD = .046, MINI = .062;
const W = COLS * CELL_W + .02, H = ROWS * CELL_H + HEAD + .012;
/** Above this a model is shown by its picture: downloading it just to browse would stall the headset. */
const HEAVY = 250000;
class Mini {
  readonly root = new T.Group();
  readonly body = new T.Group();
  readonly paint: Holo;
  picture?: HTMLImageElement;
  state: 'waiting' | 'loading' | 'ready' = 'waiting';
  constructor(readonly model: Model, tint: string) {
    this.paint = new Holo(tint);
    this.root.add(this.body);
  }
  async load() {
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
      image.onload = () => { this.picture = image; };
      if (this.model.thumbnail_url) image.src = authUrl(this.model.thumbnail_url);
    }
    this.state = 'ready';
  }
  dispose() {
    this.root.removeFromParent();
    this.paint.dispose();
    for (const m of this.body.children) if (m instanceof T.Mesh) m.geometry.dispose();
  }
}

export class Tray {
  readonly root = new T.Group();
  readonly start = { position: new V(-.35, .065, .03), yaw: .6 };
  private face = new Card(W, H, 1024, 90);
  private gem = new T.Mesh(new T.OctahedronGeometry(.011), new T.MeshBasicMaterial({ color: 0xffbd65, toneMapped: false }));
  private minis = new Map<string, Mini>();
  private models: Model[] = [];
  private hot = '';
  private before = '';
  private loading = 0;
  private held?: { mini: Mini; at: T.Vector3; from: T.Vector3 };
  private placing = new Set<Mini>();
  private shown = 0;
  private tips = new Map<string, number>();
  page = 0;
  open = false;

  constructor(private bench: T.Object3D, private host: {
    sound(cue: 'hover' | 'press' | 'grab' | 'release'): void;
    place(model: Model, at: T.Vector3): Promise<void>;
    moved(by: T.Vector3): void;
  }) {
    this.face.pace = 120;
    this.face.plane.material.depthTest = true;    // the miniatures stand in front of the glass
    this.gem.position.set(0, -H / 2 - .016, 0);
    this.root.add(this.face.plane, this.gem);
    this.root.visible = false;
    this.home();
  }
  home() { this.root.position.copy(this.start.position); this.root.rotation.set(0, this.start.yaw, 0); }

  private get pages() { return Math.max(1, Math.ceil(this.models.length / (COLS * ROWS))); }
  private get visible() { return this.models.slice(this.page * COLS * ROWS, (this.page + 1) * COLS * ROWS); }
  private slot(i: number) {
    return new V((i % COLS - (COLS - 1) / 2) * CELL_W, H / 2 - HEAD - CELL_H * (Math.floor(i / COLS) + .43), .028);
  }
  private turn(d: number) { this.page = (this.page + d + this.pages) % this.pages; }
  private press(name: string) {
    this.host.sound('press');
    if (name === 'close') this.open = false;
    else this.turn(name === 'next' ? 1 : -1);
  }
  private button(x: number, y: number) {
    if (y < H / 2 - HEAD || y > H / 2) return;
    return x > W / 2 - .05 ? 'close' : x > W / 2 - .11 ? 'next' : x > W / 2 - .17 ? 'prev' : undefined;
  }

  /** Bench position of a miniature or header button (also used by the browser check). */
  spot(name: string) {
    this.root.updateMatrix();
    const i = this.visible.findIndex(m => m.id === name);
    const p = i >= 0 ? this.slot(i) : new V({ close: W/2 - .025, next: W/2 - .08, prev: W/2 - .14 }[name] ?? 0, H/2 - HEAD/2, 0);
    return p.applyMatrix4(this.root.matrix);
  }

  /** `near` looks only at what the fingers touch, so a hand at the tray never presses something behind it. */
  hit(ray: T.Ray, point: T.Vector3, near: boolean): Target | undefined {
    if (!this.open || this.shown < .5) return;
    this.root.updateMatrix();
    const inverse = this.root.matrix.clone().invert();
    const local = ray.clone().applyMatrix4(inverse), p = point.clone().applyMatrix4(inverse);
    const grip = this.gem.position.clone();
    if (near ? p.distanceTo(grip) < .035 : local.distanceSqToPoint(grip) < .016 ** 2) {
      this.hot = 'grip';
      return { point: grip.applyMatrix4(this.root.matrix), drag: by => { this.root.position.add(by); this.host.moved(by); } };
    }
    let best = near ? .046 : .038, found = -1;
    this.visible.forEach((_, i) => {
      const s = this.slot(i), d = near ? p.distanceTo(s) : Math.sqrt(local.distanceSqToPoint(s));
      if (d < best) { best = d; found = i; }
    });
    if (found >= 0) {
      const model = this.visible[found], mini = this.minis.get(model.id);
      this.hot = model.id;
      if (!mini || mini === this.held?.mini || this.placing.has(mini)) return;
      return { point: this.slot(found).applyMatrix4(this.root.matrix),
        hold: at => {
          if (!this.held) { this.held = { mini, at: at.clone(), from: at.clone() }; this.host.sound('grab'); }
          this.held.at.copy(at);
        },
        drop: (at, sure) => this.drop(at, sure) };
    }
    if (near) return;
    const f = local.intersectPlane(new T.Plane(new V(0,0,1)), new V());
    if (!f || Math.abs(f.x) > W / 2 || Math.abs(f.y) > H / 2) return;
    const name = this.button(f.x, f.y);
    if (name) this.hot = name;
    return { point: f.applyMatrix4(this.root.matrix), press: () => { if (name) this.press(name); } };
  }

  poke(side: string, tip: T.Vector3) {
    if (!this.open || this.shown < .5) return false;
    this.root.updateMatrix();
    const p = tip.clone().applyMatrix4(this.root.matrix.clone().invert());
    const name = Math.abs(p.z) < .06 ? this.button(p.x, p.y) : undefined, was = this.tips.get(side) ?? 0;
    this.tips.set(side, name ? p.z : 0);
    if (!name) return false;
    this.hot = name;
    if (was > .006 && p.z <= .006) this.press(name);
    return true;
  }

  private drop(at: T.Vector3, sure: boolean) {
    const held = this.held;
    this.held = undefined;
    if (!held) return;
    this.root.updateMatrix();
    const local = at.clone().applyMatrix4(this.root.matrix.clone().invert());
    const inside = Math.abs(local.x) < W / 2 && Math.abs(local.y) < H / 2 && Math.abs(local.z) < .09;
    // Lost tracking, a mere tap, or a second thought: it goes back to its place.
    if (!sure || inside || at.distanceTo(held.from) < .06) { this.host.sound('release'); return; }
    this.placing.add(held.mini);
    held.mini.root.position.copy(at);
    void this.host.place(held.mini.model, at.clone()).finally(() => {
      this.placing.delete(held.mini);
      held.mini.root.scale.setScalar(.01);        // it reappears on the tray
    });
  }

  tick(dt: number, now: number, models: Model[]) {
    this.models = models;
    this.page = Math.min(this.page, this.pages - 1);
    this.shown += ((this.open ? 1 : 0) - this.shown) * Math.min(1, dt * 9);
    this.root.visible = this.shown > .02;
    this.root.scale.setScalar(.8 + .2 * this.shown);
    this.face.plane.material.opacity = this.shown;
    if (this.hot && this.hot !== this.before) this.host.sound('hover');
    this.gem.rotation.y = now / 900;
    this.root.updateMatrix();
    const list = this.visible;
    list.forEach((m, i) => {
      let mini = this.minis.get(m.id);
      if (mini && mini.model.version !== m.version) { mini.dispose(); this.minis.delete(m.id); mini = undefined; }
      if (!mini) this.minis.set(m.id, mini = new Mini(m, m.parts?.[0]?.color || HOLO_TINTS[i % HOLO_TINTS.length]));
      if (mini.state === 'waiting' && this.open && this.loading < 2) {
        this.loading++;
        void mini.load().finally(() => { this.loading--; });
      }
    });
    for (const [id, mini] of this.minis) {
      const i = list.findIndex(m => m.id === id), held = this.held?.mini === mini, busy = this.placing.has(mini);
      const out = held || busy;
      if (!out && (i < 0 || !this.root.visible)) { mini.root.removeFromParent(); continue; }
      // In the hand it belongs to the bench, so closing or moving the tray does not touch it.
      if (mini.root.parent !== this.bench) this.bench.add(mini.root);
      mini.root.visible = true;
      const hot = this.hot === id;
      const goal = held ? this.held!.at : busy ? mini.root.position : this.slot(i).setZ(hot ? .04 : .028).applyMatrix4(this.root.matrix);
      if (mini.root.userData.placed) mini.root.position.lerp(goal, Math.min(1, dt * (held ? 26 : 12)));
      else { mini.root.position.copy(goal); mini.root.userData.placed = true; }
      const size = out ? 1.35 : hot ? 1.2 : 1;
      mini.root.scale.lerp(new V().setScalar(size * (out ? 1 : Math.max(.01, this.shown))), Math.min(1, dt * 12));
      if (!out) mini.root.quaternion.copy(this.root.quaternion);
      mini.body.rotation.y = now / (busy ? 160 : 2600);
      mini.paint.glow.set(held ? '#6b370b' : hot ? '#0c5f80' : '#000000');
    }
    this.face.draw(JSON.stringify([list.map(m => [m.id, m.title, this.minis.get(m.id)?.state, !!this.minis.get(m.id)?.picture]), this.page, this.pages, this.hot]), (c, w) => {
      const px = w / W, card = this.face, h = this.face.canvas.height;
      card.frame(INK.cyan);
      card.text('LIBRARY', 34, HEAD * px * .68, 46, INK.cyan, 240);
      card.text(this.page + 1 + ' / ' + this.pages, 250, HEAD * px * .66, 36, INK.dim, 160);
      for (const [name, label, x] of [['prev', '‹', W/2 - .14], ['next', '›', W/2 - .08], ['close', '×', W/2 - .025]] as const)
        card.text(label, w / 2 + x * px, HEAD * px * .74, 74, this.hot === name ? INK.amber : INK.white, 90, 'center');
      list.forEach((m, i) => {
        const s = this.slot(i), x = w / 2 + s.x * px, y = h / 2 - s.y * px, cw = CELL_W * px, ch = CELL_H * px, hot = this.hot === m.id;
        c.strokeStyle = hot ? INK.amber : INK.cyan;
        c.globalAlpha = hot ? .9 : .22; c.lineWidth = 2;
        c.beginPath(); c.roundRect(x - cw/2 + 6, y - ch * .43 + 6, cw - 12, ch - 12, 14); c.stroke();
        c.globalAlpha = 1;
        const mini = this.minis.get(m.id), image = mini?.picture;
        if (image) {
          const k = Math.min(cw * .66 / image.naturalWidth, ch * .62 / image.naturalHeight);
          c.drawImage(image, x - image.naturalWidth * k / 2, y - image.naturalHeight * k / 2, image.naturalWidth * k, image.naturalHeight * k);
        } else if (mini?.state !== 'ready') card.text('· · ·', x, y + 8, 40, INK.dim, 100, 'center');
        card.text(m.title, x, y + ch * .47, 25, hot ? INK.amber : INK.white, cw - 26, 'center');
      });
    });
    this.before = this.hot;
    this.hot = '';
  }

  dispose() { this.face.dispose(); this.gem.geometry.dispose(); this.gem.material.dispose(); for (const m of this.minis.values()) m.dispose(); }
}
