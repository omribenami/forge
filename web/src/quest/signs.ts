// Two signs at the back of the work surface: which computer does the physics, and that Forge has been updated
// while this page stayed open. A page keeps the program it was loaded with, however often it reconnects.
import * as T from 'three';
import { store } from '../store';
import { Card, INK } from './card';
import type { Desk } from './desk';
import type { Target } from './hands';

const V = T.Vector3;
const program = (html: string) => html.match(/\/assets\/index-[\w-]+\.js/)?.[0];
const mine = [...document.scripts].map((s) => program(s.src)).find(Boolean);

/** Whether Forge has another version of this page by now. */
async function outdated(): Promise<boolean> {
  try {
    const r = await fetch('/', { cache: 'no-store' }), now = r.ok && program(await r.text());
    return !!mine && !!now && now !== mine;
  } catch { return false; }      // away for a moment: asked again when it is back
}

export type Where = { on: 'pc' | 'headset'; name?: string };
/** "Intel(R) Core(TM) i7-12700 CPU @ 2.1GHz" -> "i7-12700" */
const short = (cpu = '') => cpu.match(/\bi\d-\w+|Ryzen \d \w+|Ultra \d \w+/)?.[0] || '';
export const whereText = (w: Where) => (w.on === 'pc' ? 'PC' + (short(w.name) && ` (${short(w.name)})`) : 'headset');

export class Signs {
  readonly root = new T.Group();
  private readonly place = new Card(.17, .026, 680, 106);
  private readonly update = new Card(.34, .15, 1020, 112);
  private newer = false;
  private later = false;
  private asked = 0;
  private hot = '';
  private fingers = new Map<string, number>();
  private readonly buttons = [{ label: 'RELOAD', x: 34, w: 560 }, { label: 'LATER', x: 624, w: 362 }];
  private readonly off = store.link.on((s) => { if (s === 'online') this.asked = 0; });

  constructor(private readonly desk: Desk, private readonly host: { /** what reloading does to unsaved work */ unsaved(): 'saved' | 'lost' | ''; reload(): void }) {
    this.root.add(this.place.plane, this.update.plane);
    this.place.plane.visible = this.update.plane.visible = false;
  }

  tick(now: number, eye: T.Vector3, where?: Where) {
    if (!this.asked || now - this.asked > 60000) { this.asked = now; void outdated().then((yes) => { this.newer = yes; }); }
    const { at, w, d } = this.desk, y = this.desk.root.position.y, face = (o: T.Object3D) => o.quaternion.setFromRotationMatrix(new T.Matrix4().lookAt(eye, o.position, new V(0, 1, 0)));
    const { plane } = this.place;
    plane.visible = !!where;
    if (where) {
      plane.position.set(at.x - Math.min(.12, w / 4), y + .018, at.y - d / 2 - .01);
      face(plane);
      const text = 'PHYSICS ON ' + whereText(where).toUpperCase(), ink = where.on === 'pc' ? INK.cyan : INK.amber;
      this.place.draw(text, (_, width, h) => { this.place.frame(ink); this.place.text(text, width / 2, h * .7, 58, ink, width - 40, 'center'); });
    }
    this.update.plane.visible = this.newer && !this.later;
    if (this.update.plane.visible) {
      this.update.plane.position.set(at.x - .08, y + .32, at.y - d / 2 - .02);
      face(this.update.plane);
      const unsaved = this.host.unsaved(), say = unsaved === 'saved' ? 'Your changes are saved first' : unsaved === 'lost' ? 'Changes on the bench are not saved' : 'Then enter the workshop again';
      this.update.draw([say, this.hot].join(), (c, width) => {
        this.update.frame(INK.amber);
        this.update.text('Forge has been updated', 34, 92, 64, INK.white, width - 68);
        this.update.text(say, 34, 164, 44, unsaved === 'lost' ? INK.amber : INK.dim, width - 68);
        for (const b of this.buttons) {
          const on = b.label === this.hot || b.label === 'RELOAD';
          c.fillStyle = on ? 'rgba(255,189,101,.28)' : 'rgba(60,170,215,.22)'; c.beginPath(); c.roundRect(b.x, 230, b.w, 180, 22); c.fill();
          c.lineWidth = 3; c.strokeStyle = on ? INK.amber : INK.cyan; c.stroke();
          this.update.text(b.label, b.x + b.w / 2, 342, 62, INK.white, b.w - 20, 'center');
        }
      });
    }
    this.hot = '';
  }

  private press(label: string) { if (label === 'LATER') this.later = true; else this.host.reload(); }
  private on(ray: T.Ray) {
    const { plane, w, h, canvas } = this.update;
    if (!plane.visible) return;
    plane.updateMatrix();
    const p = ray.clone().applyMatrix4(plane.matrix.clone().invert()).intersectPlane(new T.Plane(new V(0, 0, 1)), new V());
    if (!p || Math.abs(p.x) > w / 2 || Math.abs(p.y) > h / 2) return;
    const x = (p.x / w + .5) * canvas.width, y = (.5 - p.y / h) * canvas.height;
    return { point: p.applyMatrix4(plane.matrix), label: y > 220 && y < 420 ? this.buttons.find((b) => x > b.x && x < b.x + b.w)?.label : undefined };
  }
  hit(ray: T.Ray): Target | undefined {
    const p = this.on(ray);
    if (!p) return;
    this.hot = p.label || '';
    return { point: p.point, press: () => { if (p.label) this.press(p.label); } };
  }
  /** A fingertip pressing a button. True while it is at the sign. */
  poke(side: string, tip: T.Vector3) {
    const out = new V(0, 0, 1).applyQuaternion(this.update.plane.quaternion), p = this.on(new T.Ray(tip.clone().addScaledVector(out, .2), out.clone().negate()));
    const high = p ? tip.clone().sub(p.point).dot(out) : 1, was = this.fingers.get(side) ?? 1;
    this.fingers.set(side, high);
    if (!p || high > .05 || high < -.05) return false;
    this.hot = p.label || '';
    if (p.label && was > .004 && was < .2 && high <= .004) this.press(p.label);
    return true;
  }
  dispose() { this.off(); this.place.dispose(); this.update.dispose(); }
}
