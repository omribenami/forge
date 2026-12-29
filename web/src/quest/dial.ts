// The radial control. The open left palm summons and carries it. Pinned, it stays where it is and needs no hand.
import * as T from 'three';
import { Card, INK, fit } from './card';

export type Item = { icon: keyof typeof icons; label: string; act: () => void; on?: boolean; warn?: boolean };
const R0 = .056, R1 = .150, GAP = .035, SIDE = .217, PIN = new T.Vector3(-.135, .135, 0);
// 24-unit line icons.
const icons = {
  scenes: 'M4 8l8-4 8 4-8 4zM4 12l8 4 8-4M4 16l8 4 8-4', library: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  view: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0', object: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9',
  hand: 'M7 12V6M10 11V4M13 11V4M16 12V6M7 12l-2-1c-1 2 3 9 6 9h2c3 0 4-3 4-8', magnet: 'M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4zM6 8h4M14 8h4',
  undo: 'M9 5L4 10l5 5M4 10h10a5 5 0 0 1 0 10h-3', redo: 'M15 5l5 5-5 5M20 10H10a5 5 0 0 0 0 10h3', save: 'M12 3v11M7 10l5 5 5-5M4 19h16',
  copy: 'M8 8h12v12H8zM4 16V4h12', trash: 'M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5', isolate: 'M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M9 9h6v6H9z',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3', detach: 'M4 8h6v8H4zM14 8h6v8h-6zM12 3v3M12 18v3', size: 'M4 14v6h6M20 10V4h-6M4 20L20 4', next: 'M8 4l8 8-8 8', prev: 'M16 4l-8 8 8 8',
  check: 'M4 13l5 5L20 6', style: 'M12 3a9 9 0 1 0 0 18zM12 3a9 9 0 0 1 0 18', section: 'M4 5h16v14H4zM12 2v20M15 8l3 3M15 13l3 3', explode: 'M12 9V3M12 21v-6M9 12H3M21 12h-6M10 5l2-2 2 2M10 19l2 2 2-2M5 10l-2 2 2 2M19 10l2 2-2 2',
  measure: 'M3 15L15 3l6 6L9 21zM7 11l2 2M10 8l3 3M13 5l2 2', frame: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5', lab: 'M9 3h6M10 3v6L4 20h16L14 9V3M7 15h10', reset: 'M5 5v5h5M5 10a8 8 0 1 1-1 5',
  live: 'M4 12h4l2-6 4 12 2-6h4', turn: 'M20 12a8 8 0 1 1-3-6M17 2v4h-4', call: 'M9 4h6v9H9zM6 11a6 6 0 0 0 12 0M12 17v4', exit: 'M10 4H4v16h6M14 8l5 4-5 4M19 12H9', camera: 'M3 7h4l2-3h6l2 3h4v12H3zM9 13a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  pin: 'M9 3h6M10 3v7l-4 4h12l-4-4V3M12 14v7',
  physics: 'M12 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3M3 12a9 3.6 0 1 0 18 0 9 3.6 0 1 0-18 0M7.5 4.2a9 3.6 60 1 0 9 15.6 9 3.6 60 1 0-9-15.6',
  desk: 'M3 9l4-4h14l-4 4zM3 9h14v3H3zM17 9l4-4v3l-4 4M5 12v7M15 12v7M19 9.500v6',
  test: 'M12 14l4-5M4 18a9 9 0 1 1 16 0zM12 5v2M5.5 12l1.5 1M18.5 12L17 13', material: 'M12 3l8 4-8 4-8-4zM4 7v10l8 4 8-4V7M12 11v10M4 12l8 4 8-4',
  drop: 'M8 3h8v7H8zM12 12v4M10 14l2 2 2-2M4 20h16', pull: 'M7 14h10v7H7zM12 12V3M8 7l4-4 4 4', tilt: 'M4 20h16L4 11zM11 9l5 3 2-4-5-3z', slow: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 7v5l4 2',
  joint: 'M10 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 9h6v6H3zM15.5 10l5-4M15 14l5 4', gravity: 'M12 3v12M7 10l5 5 5-5M4 20h16',
  print: 'M4 4h16v4H4zM12 8v4M9.500 12h5L12 15zM8 19h8v-2H8zM3 21h18',
  minus: 'M5 12h14', plus: 'M5 12h14M12 5v14',
};
const paths = new Map<string, Path2D>();
function icon(name: string, x: number, y: number, size: number, color: string, c: CanvasRenderingContext2D) {
  const path = paths.get(name) || new Path2D(icons[name as keyof typeof icons]);
  paths.set(name, path);
  c.save();
  c.translate(x - size/2, y - size/2); c.scale(size/24, size/24);
  c.strokeStyle = color; c.lineWidth = 1.7; c.lineJoin = c.lineCap = 'round'; c.stroke(path);
  c.restore();
}

export class Dial {
  readonly root = new T.Group();
  /** Beside the work, over the left of the surface, turned to the user's eyes. */
  readonly dock = { position: new T.Vector3(-.42, .02, .10), quaternion: new T.Quaternion().setFromRotationMatrix(new T.Matrix4().lookAt(new T.Vector3(0, .37, .55), new T.Vector3(-.42, .02, .10), new T.Vector3(0, 1, 0))) };
  /** Where it was last left, in the bench frame. */
  readonly rest = { position: this.dock.position.clone(), quaternion: this.dock.quaternion.clone() };
  /** A button of its own on the dial's right side. */
  private side = new Card(.09, .09, 320, 104);
  private aside!: Item;
  /** At its top left: keep the dial here. */
  private tack = new Card(.052, .052, 192, 104);
  pinned = false;
  /** 0 hidden, 1 fully there. */
  shown = 0;
  private gem = new T.Mesh(new T.OctahedronGeometry(.011), new T.MeshBasicMaterial({ color: 0xffbd65, toneMapped: false, depthTest: false }));
  private face = new Card(.34, .34, 1024, 104);
  private sectors: T.Mesh<T.RingGeometry, T.MeshBasicMaterial>[] = [];
  private hub: T.Mesh<T.CircleGeometry, T.MeshBasicMaterial>;
  private trim = new T.Group();
  private items: Item[] = [];
  private centre!: Item;
  private hovered = new Set<number>();
  private before = new Set<number>();
  private tips = new Map<string, number>();
  private open = 0;

  constructor(private sound: (cue: 'hover' | 'press') => void, private pin: () => void) {
    const flat = (color: number, opacity: number) => new T.MeshBasicMaterial({ color, opacity, transparent: true,
      depthTest: false, depthWrite: false, side: T.DoubleSide, toneMapped: false });
    this.hub = new T.Mesh(new T.CircleGeometry(R0 - .006, 48), flat(0x0a3852, .85));
    this.hub.renderOrder = 101;
    this.gem.position.set(0, -.187, 0);
    this.gem.renderOrder = 105;
    this.side.plane.position.set(SIDE, 0, 0);
    this.tack.plane.position.copy(PIN);
    this.root.visible = false;
    this.root.add(this.hub, this.face.plane, this.side.plane, this.tack.plane, this.trim, this.gem);
    // Counter-rotating hairline arcs give the dial its reactor look.
    for (const [r, w, arcs, speed] of [[.158, .0016, 3, .25], [.165, .0008, 8, -.12], [.0525, .0012, 4, -.5]]) {
      const ring = new T.Group();
      for (let i = 0; i < arcs; i++) {
        const m = new T.Mesh(new T.RingGeometry(r, r + w, 40, 1, i / arcs * Math.PI * 2, Math.PI * 2 / arcs * .72), flat(0x62dcff, .75));
        m.renderOrder = 103;
        ring.add(m);
      }
      ring.userData.speed = speed;
      this.trim.add(ring);
    }
    this.root.position.copy(this.dock.position);
    this.root.quaternion.copy(this.dock.quaternion);
  }

  get usable() { return this.shown > .6; }

  /** -1 is the centre, -2 the button at the side, -3 the pin. */
  private at(x: number, y: number) {
    if (Math.hypot(x - PIN.x, y - PIN.y) < .028) return -3;
    if (Math.hypot(x - SIDE, y) < .047) return -2;
    const r = Math.hypot(x, y), n = this.items.length;
    if (r < R0 - .004) return -1;
    if (r > R1 + .008 || !n) return;
    return Math.round((Math.PI / 2 - Math.atan2(y, x)) / (Math.PI * 2 / n) + n) % n;
  }

  private press(i: number) {
    this.sound('press');
    if (i === -3) this.pin();
    else (i === -2 ? this.aside : i < 0 ? this.centre : this.items[i])?.act();
  }

  /** Bench-space point of an item (also used by the browser check). */
  spot(label: string) {
    const i = this.items.findIndex(b => b.label === label), a = Math.PI / 2 - i / this.items.length * Math.PI * 2;
    this.root.updateMatrix();
    if (label === 'Pin') return PIN.clone().applyMatrix4(this.root.matrix);
    if (label === this.aside.label) return new T.Vector3(SIDE, 0, 0).applyMatrix4(this.root.matrix);
    if (i < 0 && this.centre.label !== label) return;
    const r = i < 0 ? 0 : (R0 + R1) / 2;
    return new T.Vector3(Math.cos(a) * r, Math.sin(a) * r, 0).applyMatrix4(this.root.matrix);
  }

  /** The gem under the dial, by touch or by aim. */
  handle(ray: T.Ray, point: T.Vector3, near: boolean) {
    if (!this.usable) return;
    this.root.updateMatrix();
    const at = this.gem.position.clone().applyMatrix4(this.root.matrix);
    return (near ? point.distanceTo(at) < .04 : ray.distanceSqToPoint(at) < .016 ** 2) ? at : undefined;
  }

  hit(ray: T.Ray) {
    if (!this.usable) return;
    this.root.updateMatrix();
    const local = ray.clone().applyMatrix4(this.root.matrix.clone().invert());
    const p = local.intersectPlane(new T.Plane(new T.Vector3(0, 0, 1)), new T.Vector3());
    const i = p ? this.at(p.x, p.y) : undefined;
    if (!p || i === undefined) return;
    this.hovered.add(i);
    return { press: () => this.press(i), point: p.applyMatrix4(this.root.matrix) };
  }

  /** A fingertip passing through the face presses it. Returns true while the finger is at the dial. */
  poke(side: string, tip: T.Vector3) {
    if (!this.usable) { this.tips.delete(side); return false; }
    this.root.updateMatrix();
    const p = tip.clone().applyMatrix4(this.root.matrix.clone().invert());
    const was = this.tips.get(side) ?? 0, i = this.at(p.x, p.y);
    this.tips.set(side, i === undefined ? 0 : p.z);
    if (i === undefined || p.z > .07 || p.z < -.05) return false;
    this.hovered.add(i);
    if (was > .006 && p.z <= .006) this.press(i);
    return true;
  }

  update(now: number, title: string, items: Item[], centre: Item, aside: Item) {
    this.aside = aside;
    if (items.length !== this.items.length) {
      for (const s of this.sectors) { s.geometry.dispose(); s.material.dispose(); s.removeFromParent(); }
      const step = Math.PI * 2 / items.length;
      this.sectors = items.map((_, i) => {
        const m = new T.Mesh(new T.RingGeometry(R0 + .003, R1, 24, 1, Math.PI / 2 - (i + .5) * step + GAP / 2, step - GAP),
          new T.MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false, side: T.DoubleSide, toneMapped: false }));
        m.renderOrder = 100;
        this.root.add(m);
        return m;
      });
      this.open = now;
    }
    this.items = items;
    this.centre = centre;
    for (const i of this.hovered) if (!this.before.has(i)) this.sound('hover');
    const grow = 1 - Math.pow(1 - Math.min(1, (now - this.open) / 260), 3);
    this.sectors.forEach((m, i) => {
      const hot = this.hovered.has(i), b = items[i];
      m.material.color.set(hot ? 0x2fc4f5 : b.warn ? 0x7a2c12 : b.on ? 0x0f7fa8 : 0x062a40);
      m.material.opacity = (hot ? .92 : b.on ? .88 : .76) * grow;
      m.position.z += ((hot ? .010 : 0) - m.position.z) * .35;
      m.scale.setScalar(.8 + .2 * grow);
    });
    this.hub.material.color.set(this.hovered.has(-1) ? 0x2fc4f5 : centre.on ? 0x0f7fa8 : 0x0a3852);
    this.gem.rotation.y = now / 900;
    for (const ring of this.trim.children) ring.rotation.z = now / 1000 * ring.userData.speed;
    this.face.draw(JSON.stringify([title, items.map(b => [b.icon, b.label, b.on]), centre.label]), (c, W) => {
      const px = W / .34;
      const words = (label: string, x: number, y: number, size: number, max: number, color: string) => {
        c.font = `700 ${size}px Rajdhani, sans-serif`;
        c.textAlign = 'center'; c.fillStyle = color;
        c.fillText(fit(c, label.toUpperCase(), max), x, y);
      };
      items.forEach((b, i) => {
        const a = Math.PI / 2 - i / items.length * Math.PI * 2, r = (R0 + R1) / 2 + .003;
        const x = W/2 + Math.cos(a) * r * px, y = W/2 - Math.sin(a) * r * px;
        const color = b.on ? INK.white : b.warn ? '#ffc7a8' : '#bdeeff';
        icon(b.icon, x, y - 24, 66, color, c);
        words(b.label, x, y + 46, 37, 212, color);
      });
      icon(centre.icon, W/2, W/2 - 30, 70, INK.amber, c);
      words(centre.label, W/2, W/2 + 42, 36, 250, INK.amber);
      words(title, W/2, W/2 + 80, 25, 230, INK.dim);
    });
    const lit = this.hovered.has(-2) || aside.on;
    this.side.plane.position.z += ((this.hovered.has(-2) ? .010 : 0) - this.side.plane.position.z) * .35;
    this.side.draw([lit, aside.label].join(), (c, w) => {
      const color = lit ? INK.amber : INK.cyan;
      c.lineWidth = 7; c.strokeStyle = color; c.fillStyle = INK.glass;
      c.beginPath(); c.arc(w/2, w/2, w/2 - 8, 0, Math.PI * 2); c.fill(); c.stroke();
      c.lineWidth = 6; c.lineJoin = 'round';
      for (const [x, y] of [[-34, -52], [34, -52], [0, -98]]) {     // three stacked cubes
        c.beginPath(); c.moveTo(w/2+x, w/2+y-4); c.lineTo(w/2+x+30, w/2+y+12); c.lineTo(w/2+x+30, w/2+y+46);
        c.lineTo(w/2+x, w/2+y+62); c.lineTo(w/2+x-30, w/2+y+46); c.lineTo(w/2+x-30, w/2+y+12); c.closePath();
        c.moveTo(w/2+x-30, w/2+y+12); c.lineTo(w/2+x, w/2+y+28); c.lineTo(w/2+x+30, w/2+y+12); c.moveTo(w/2+x, w/2+y+28); c.lineTo(w/2+x, w/2+y+62);
        c.stroke();
      }
      this.side.text(aside.label.toUpperCase(), w/2, w/2 + 64, 52, lit ? INK.amber : INK.white, w - 60, 'center');
    });
    const over = this.hovered.has(-3);
    this.tack.plane.position.z += ((over ? .010 : 0) - this.tack.plane.position.z) * .35;
    this.tack.draw([this.pinned, over].join(), (c, w) => {
      const color = this.pinned ? INK.amber : over ? INK.white : INK.cyan;
      c.lineWidth = 6; c.strokeStyle = color; c.fillStyle = this.pinned ? 'rgba(107,55,11,.85)' : INK.glass;
      c.beginPath(); c.arc(w/2, w/2, w/2 - 6, 0, Math.PI * 2); c.fill(); c.stroke();
      icon('pin', w/2, w/2, 104, color, c);
    });
    this.before = this.hovered;
    this.hovered = new Set();
  }

  dispose() {
    this.face.dispose();
    this.side.dispose();
    this.tack.dispose();
    this.root.traverse(o => { if (o instanceof T.Mesh && ![this.face, this.side, this.tack].some(c => c.plane === o)) { o.geometry.dispose(); o.material.dispose(); } });
  }
}
