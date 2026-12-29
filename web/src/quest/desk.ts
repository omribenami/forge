// The work surface: a sheet of light with a scale, as large and as high as the user wants it. Unlocked it
// has handles; locked it stays where it is.
import * as T from 'three';
import { Card, INK } from './card';
import type { Target } from './hands';
import { LEAST, MOST, type Advice } from './room';

const V = T.Vector3;
/** The surface lies this far below the middle of the bench, where models float. */
export const DESK_Y = -.177;
export type Unit = 'cm' | 'in';
const INCH = .0254, AMBER = 0xffbd65;

export function length(m: number, unit: Unit) { return unit === 'cm' ? String(+(m * 100).toFixed(0)) : String(Math.round(m / INCH * 2) / 2); }

type Grip = 'nw' | 'ne' | 'sw' | 'se' | 'move' | 'height' | 'turn';
const hands: Grip[] = ['nw', 'ne', 'sw', 'se', 'move', 'height', 'turn'];

export class Desk {
  readonly root = new T.Group();
  w = 1.2;
  d = .6;
  /** middle of the surface, in the bench frame */
  readonly at = new T.Vector2();
  unit: Unit = 'cm';
  locked = false;
  advice?: Advice;
  /** height above the floor when that is known */
  height?: number;
  private readonly sheet = new T.Mesh(new T.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new T.ShaderMaterial({
    transparent: true, depthWrite: false, side: T.DoubleSide,
    uniforms: { uSize: { value: new T.Vector2(1.2, .6) }, uSteps: { value: new T.Vector3(.01, .05, .1) }, uTime: { value: 0 }, uBusy: { value: 0 }, uOpen: { value: 0 } },
    vertexShader: 'uniform vec2 uSize; varying vec2 p; void main(){ p = vec2(position.x + .5, .5 - position.z) * uSize; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }',
    // p: metres from the front left corner.
    fragmentShader: `uniform vec2 uSize; uniform vec3 uSteps; uniform float uTime, uBusy, uOpen; varying vec2 p;
      float lines(float s, float w) { vec2 q = p / s, f = fwidth(q), a = abs(fract(q - .5) - .5); vec2 l = 1. - smoothstep(f * w * .5, f * (w * .5 + 1.), a);
        return max(l.x, l.y) * (1. - smoothstep(.25, .6, max(f.x, f.y))); }
      void main() {
        vec2 e = min(p, uSize - p); float edge = min(e.x, e.y);
        float near = smoothstep(.09, .0, edge);
        float grid = .05 * lines(uSteps.x, .6) * (.25 + near) + .10 * lines(uSteps.y, .8) + .22 * lines(uSteps.z, 1.);
        float rim = smoothstep(.0035, .0015, edge) * .85 + .20 * smoothstep(.03, .0, edge);
        // A light runs round the edge, faster while something loads.
        float round = p.y < e.x && p.y <= uSize.y - p.y ? p.x : uSize.x - p.x < e.y ? uSize.x + p.y : uSize.y - p.y < e.x ? 2. * uSize.x + uSize.y - p.x : 2. * (uSize.x + uSize.y) - p.y;
        float run = fract(round / (2. * (uSize.x + uSize.y)) - uTime * mix(.05, .45, uBusy));
        rim += smoothstep(.86, 1., run) * smoothstep(.006, .001, edge) * .8;
        float scan = smoothstep(.05, .0, abs(p.y - (fract(uTime * .07) * 1.5 - .25) * uSize.y)) * .05;
        vec3 c = mix(vec3(.10,.62,.95), vec3(1.,.74,.40), uOpen * smoothstep(.004, .001, edge));
        gl_FragColor = vec4(c, min(.95, .045 + grid + rim + scan));
      }` }));
  private readonly front = strip();
  private readonly left = strip(true);
  private readonly marks = new Map<Grip, T.Group>();
  private readonly tags: Card[] = [];
  private readonly gem = new T.OctahedronGeometry(.012);
  private readonly stem = new T.CylinderGeometry(.0012, .0012, .13, 6).translate(0, .065, 0);
  private readonly glow = new T.MeshBasicMaterial({ color: AMBER, toneMapped: false });
  private readonly card = new Card(.34, .135, 1020, 105);
  private readonly key = new Card(.085, .034, 340, 105);
  private buttons: { label: string; x: number; w: number; act: () => void }[] = [];
  private hot = '';
  private drawn = '';
  private drawnAt = 0;

  constructor(private host: { lock(on: boolean): void; recommend(): void; units(): void; sized(): void; moved(by: T.Vector3): void; turned(angle: number): void }) {
    this.root.position.y = DESK_Y;
    for (const g of hands) {
      const mark = new T.Group(), gem = new T.Mesh(this.gem, this.glow);
      mark.add(gem);
      if (g === 'height') { gem.position.y = .13; mark.add(new T.Mesh(this.stem, this.glow)); }
      if (['move', 'height', 'turn'].includes(g)) {
        const tag = new Card(.07, .022, 280, 106);
        tag.draw(g, (_, w, h) => tag.text(g.toUpperCase(), w / 2, h * .72, 58, INK.amber, w - 8, 'center'));
        tag.plane.position.y = gem.position.y + .032;
        mark.add(tag.plane);
        this.tags.push(tag);
      }
      this.marks.set(g, mark);
      this.root.add(mark);
    }
    this.sheet.renderOrder = -1;
    this.root.add(this.sheet, this.front.mesh, this.left.mesh, this.card.plane, this.key.plane);
    this.layout();
  }

  /** Whole centimetres or half inches. */
  private snap(v: number) { const s = this.unit === 'cm' ? .01 : INCH / 2; return Math.round(v / s) * s; }
  size(w: number, d: number) {
    this.w = T.MathUtils.clamp(this.snap(w), LEAST.w, MOST.w);
    this.d = T.MathUtils.clamp(this.snap(d), LEAST.d, MOST.d);
    this.layout();
  }
  /** Where a mark is, seen from the middle of the surface. */
  private spot(g: Grip) {
    const x = this.w / 2, z = this.d / 2;
    return ({ nw: new V(-x, 0, -z), ne: new V(x, 0, -z), sw: new V(-x, 0, z), se: new V(x, 0, z), move: new V(-x * .3, .012, z + .035), height: new V(x + .035, 0, z * .5), turn: new V(0, .012, -z - .035) })[g];
  }
  layout() {
    const { w, d } = this;
    this.root.position.set(this.at.x, DESK_Y, this.at.y);
    this.sheet.scale.set(w, 1, d);
    this.sheet.material.uniforms.uSize.value.set(w, d);
    for (const [g, m] of this.marks) m.position.copy(this.spot(g));
    this.front.mesh.scale.set(w, .026, 1); this.front.mesh.position.set(0, .001, d / 2 - .013);
    this.left.mesh.scale.set(d, .026, 1); this.left.mesh.position.set(-w / 2 + .013, .001, 0);
    this.left.mesh.rotation.set(-Math.PI / 2, 0, Math.PI / 2);
    // Upright at the far right, like a small display: within the view of someone who looks at the work.
    const right = T.MathUtils.clamp(w / 2 - .19, .17, .45);
    this.card.plane.position.set(right, .085, -d / 2 - .03);
    this.key.plane.position.set(right + .12, .022, -d / 2 - .01);
  }

  text() {
    const { unit } = this, h = this.height;
    return `${length(this.w, unit)} × ${length(this.d, unit)} ${unit}` + (h === undefined ? '' : `, ${length(h, unit)} ${unit} above the floor`);
  }
  adviceText(floor?: number) {
    const a = this.advice, { unit } = this;
    return a ? `${length(a.w, unit)} × ${length(a.d, unit)} ${unit}` + (floor === undefined ? '' : ` at ${length(a.y - floor, unit)} ${unit}`)
      + (a.how === 'table' ? ', your table' : floor === undefined ? '' : ', ' + a.how) + (a.measured ? '' : ', room not scanned') : '';
  }

  tick(now: number, busy: boolean, floor: number | undefined, eye: T.Vector3, dt: number) {
    const { uTime, uBusy, uOpen, uSteps } = this.sheet.material.uniforms;
    uTime.value = now / 1000; uBusy.value += ((busy ? 1 : 0) - uBusy.value) * Math.min(1, dt * 4); uOpen.value = this.locked ? 0 : 1;
    if (this.unit === 'cm') uSteps.value.set(.01, .05, .1); else uSteps.value.set(INCH / 2, INCH, INCH * 6);
    const from = eye.clone().sub(this.root.position), face = (o: T.Object3D, at: T.Vector3) => o.quaternion.setFromRotationMatrix(new T.Matrix4().lookAt(from, at, new V(0, 1, 0)));
    for (const [g, m] of this.marks) {
      m.visible = !this.locked;
      m.children[0].rotation.y = now / 900;
      m.children[0].scale.setScalar(this.hot === g ? 1.5 : 1);
      const tag = m.children.find(c => c instanceof T.Mesh && c.geometry instanceof T.PlaneGeometry);
      if (tag) face(tag, m.position);
    }
    this.card.plane.visible = !this.locked;
    this.key.plane.visible = this.locked;
    face(this.card.plane, this.card.plane.position); face(this.key.plane, this.key.plane.position);
    // Painting and sending a canvas costs milliseconds: not in every frame of a drag.
    const scale = [this.w, this.d, this.unit].join();
    if (scale !== this.drawn && now - this.drawnAt > 120) { this.drawn = scale; this.drawnAt = now; this.front.draw(this.w, this.unit); this.left.draw(this.d, this.unit); }
    const { host } = this;
    this.buttons = this.locked ? [] : [{ label: 'LOCK', x: 30, w: 250, act: () => host.lock(true) }, { label: 'USE RECOMMENDED', x: 300, w: 470, act: () => host.recommend() },
      { label: this.unit === 'cm' ? 'INCHES' : 'CM', x: 790, w: 200, act: () => host.units() }];
    if (this.locked) this.key.draw('k' + (this.hot === 'UNLOCK'), (_, w, h) => { this.key.frame(this.hot === 'UNLOCK' ? INK.amber : INK.cyan); this.key.text('UNLOCK', w / 2, h * .68, 62, INK.white, w - 30, 'center'); });
    else {
      const size = this.text(), wise = this.adviceText(floor);
      this.card.draw([size, wise, this.hot, this.unit].join('|'), (c, w) => {
        this.card.frame(INK.amber);
        this.card.text(size, 34, 92, 56, INK.white, w - 68);
        this.card.text('Recommended  ' + wise.replace(', room not scanned', ''), 34, 168, 41, INK.dim, w - 68);
        for (const b of this.buttons) {
          const on = b.label === this.hot || b.label === 'LOCK';
          c.fillStyle = on ? 'rgba(255,189,101,.28)' : 'rgba(60,170,215,.22)'; c.beginPath(); c.roundRect(b.x, 220, b.w, 140, 22); c.fill();
          c.lineWidth = 3; c.strokeStyle = on ? INK.amber : INK.cyan; c.stroke();
          this.card.text(b.label, b.x + b.w / 2, 308, 52, INK.white, b.w - 20, 'center');
        }
      });
    }
    this.hot = '';
  }

  /** What a hand points at or touches here. */
  hit(ray: T.Ray, point: T.Vector3): Target | undefined {
    const local = (v: T.Vector3) => v.clone().sub(this.root.position);
    if (this.locked) {
      const p = this.on(this.key, ray);
      if (!p) return;
      this.hot = 'UNLOCK';
      return { point: p.at, press: () => this.host.lock(false) };
    }
    const p = this.on(this.card, ray), b = p && p.y > 210 && p.y < 370 && this.buttons.find(q => p.x > q.x && p.x < q.x + q.w);
    if (p) { this.hot = b ? b.label : ''; return { point: p.at, press: () => b && b.act() }; }
    for (const g of hands) {
      const at = this.spot(g);
      if (g === 'height') at.y += .13;
      const world = at.clone().add(this.root.position);
      if (local(point).distanceTo(at) > .04 && ray.distanceSqToPoint(world) > .02 ** 2) continue;
      this.hot = g;
      return { point: world, hold: this.held(g) };
    }
  }
  /** A fingertip pressing a button of the card. True while it is at the card. */
  poke(side: string, tip: T.Vector3) {
    const card = this.locked ? this.key : this.card, out = new V(0, 0, 1).applyQuaternion(card.plane.quaternion);
    const p = this.on(card, new T.Ray(tip.clone().addScaledVector(out, .2), out.clone().negate())), high = p ? tip.clone().sub(p.at).dot(out) : 1, was = this.fingers.get(side) ?? 1;
    this.fingers.set(side, high);
    if (!p || high > .05 || high < -.05) return false;
    const b = this.locked ? { label: 'UNLOCK', act: () => this.host.lock(false) } : p.y > 210 && p.y < 370 ? this.buttons.find(q => p.x > q.x && p.x < q.x + q.w) : undefined;
    this.hot = b ? b.label : '';
    if (b && was > .004 && was < .2 && high <= .004) b.act();
    return true;
  }
  private fingers = new Map<string, number>();
  private on(card: Card, ray: T.Ray) {
    card.plane.updateMatrix();
    const m = this.root.matrix.compose(this.root.position, this.root.quaternion, this.root.scale).clone().multiply(card.plane.matrix), q = ray.clone().applyMatrix4(m.clone().invert());
    const p = q.intersectPlane(new T.Plane(new V(0, 0, 1)), new V());
    if (!p || Math.abs(p.x) > card.w / 2 || Math.abs(p.y) > card.h / 2) return;
    return { at: p.clone().applyMatrix4(m), x: (p.x / card.w + .5) * card.canvas.width, y: (.5 - p.y / card.h) * card.canvas.height };
  }
  /** Follows the hand from where it closed. The bench may move under it, so nothing is added up. */
  private held(g: Grip) {
    let from: T.Vector3 | undefined;
    const { w, d } = this, x0 = this.at.x, z0 = this.at.y;
    return (at: T.Vector3) => {
      if (!from) { from = at.clone(); return; }
      this.hot = g;
      const by = at.clone().sub(from);
      if (g === 'move') this.host.moved(by);
      else if (g === 'height') this.host.moved(new V(0, by.y, 0));
      else if (g === 'turn') {
        const a = Math.atan2(from.x, from.z), b = Math.atan2(at.x, at.z), turn = Math.atan2(Math.sin(b - a), Math.cos(b - a));
        if (Math.hypot(at.x, at.z) > .05) this.host.turned(turn);
      } else {
        // The opposite corner stays.
        const sx = g[1] === 'e' ? 1 : -1, sz = g[0] === 's' ? 1 : -1;
        this.size(w + sx * by.x, d + sz * by.z);
        this.at.set(x0 + sx * (this.w - w) / 2, z0 + sz * (this.d - d) / 2);
        this.layout();
        this.host.sized();
      }
    };
  }

  dispose() {
    for (const o of [this.sheet, this.front.mesh, this.left.mesh]) { o.geometry.dispose(); (o.material as T.Material).dispose(); }
    this.front.texture.dispose(); this.left.texture.dispose();
    for (const c of [this.card, this.key, ...this.tags]) c.dispose();
    this.gem.dispose(); this.stem.dispose(); this.glow.dispose();
  }
}

/** One edge of the scale: ticks and numbers from the front left corner. `top`: the ticks are on its upper side. */
function strip(top = false) {
  const canvas = document.createElement('canvas'), c = canvas.getContext('2d')!, texture = new T.CanvasTexture(canvas);
  texture.anisotropy = 8;
  const mesh = new T.Mesh(new T.PlaneGeometry(1, 1), new T.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, side: T.DoubleSide, toneMapped: false, color: 0xbfefff }));
  mesh.rotation.x = -Math.PI / 2;
  return { mesh, texture, draw(m: number, unit: Unit) {
    const wide = Math.min(4096, Math.round(m * 3400)), k = wide / m, tall = Math.round(.026 * k);
    // Another size needs another texture on the card.
    if (canvas.width !== wide || canvas.height !== tall) { canvas.width = wide; canvas.height = tall; texture.dispose(); }
    c.clearRect(0, 0, wide, tall);
    c.fillStyle = '#fff';
    c.font = `600 ${Math.round(.0115 * k)}px "Share Tech Mono", monospace`;
    const step = unit === 'cm' ? .005 : INCH / 4, major = unit === 'cm' ? 20 : 4, half = unit === 'cm' ? 2 : 2, named = unit === 'cm' ? 10 : 1, n = Math.floor(m / step + 1e-6);
    for (let i = 0; i <= n; i++) {
      const x = i * step * k, big = !(i % major), size = big ? .012 : !(i % (major / 2)) ? .009 : !(i % half) ? .006 : .0035;
      c.globalAlpha = big ? 1 : .6;
      c.fillRect(x - (big ? 1.5 : 1), top ? 0 : tall - size * k, big ? 3 : 2, size * k);
      if (!big || !i) continue;
      const text = String(Math.round(i / major * named)), { width } = c.measureText(text), y = top ? .0235 * k : tall - .014 * k;
      if (x + width / 2 < wide - .012 * k) c.fillText(text, x - width / 2, y);
      else if (i * step > m - 1e-6) c.fillText(text, wide - width - 4, y);
    }
    c.globalAlpha = 1;
    texture.needsUpdate = true;
  } };
}
