import * as T from 'three';
import type { Content } from './content';
import { flesh, Grasp, JOINTS, read, Skin, TIPS, type Contact, type Pose } from './grasp';
import type { Stick } from './magnet';
import type { Physics } from './physics';
import { Grab, pick, pinched, Piece, type Grip, type Side } from './manipulation';

const V = T.Vector3;
const sides = ['left', 'right'] as const;
/** Release faster than this and the part leaves the bench. */
const THROW = 1.35;
/** A ray that meets nothing: only what the hand itself reaches counts. */
const NOWHERE = new T.Ray(new V(99, 99, 99), new V(1, 1, 1).normalize());

export type Target = {
  point: T.Vector3;
  press?: () => void;
  drag?: (by: T.Vector3) => void;
  /** Follows the fingers until `drop`. `sure` is false when tracking was lost rather than released. */
  hold?: (at: T.Vector3, wrist: T.Quaternion) => void;
  drop?: (at: T.Vector3, sure: boolean) => void;
};
export interface Host {
  content: Content;
  loading: boolean;
  measuring: boolean;
  /** The user's right, in bench axes, while they look at the open gallery. */
  browsing?: T.Vector3;
  /** Nothing else shows the user's hands. */
  virtual?: boolean;
  /** While it runs, hands push and pull instead of placing. */
  physics?: Physics;
  waved(side: number, speed: number): void;
  aim(ray: T.Ray, point: T.Vector3): Target | undefined;
  poke(side: Side, tip: T.Vector3): boolean;
  mark(point: T.Vector3): void;
  slice(dz: number): void;
  grabbed(piece: Piece): void;
  dropped(parts: Set<T.Object3D>, piece: Piece, point: T.Vector3, speed: T.Vector3, stick?: Stick): void;
  /** A carried piece has just caught on a neighbour. */
  caught(stick: Stick, piece: Piece): void;
  /** Carried pieces have been pulled off what they were attached to. */
  freed(parts: Piece[]): void;
  refuse(why: string): void;
}

class Hand {
  down = false;
  armed = false;
  grab?: Grab;
  piece?: Piece;
  hover?: Piece;
  drag?: Target['drag'];
  carry?: Target;
  /** Last place the carried thing was held. Opening the fingers shifts their midpoint. */
  readonly holding = new V();
  /** `p` in the bench frame, `w` on the same axes but fixed to the room (the bench may move). */
  trail: { t: number; p: T.Vector3; w: T.Vector3 }[] = [];
  palm?: { position: T.Vector3; since: number };
  /** The whole hand around something. From then on the hand itself carries it, not the fingertips. */
  readonly grasp = new Grasp();
  rigid?: T.Vector3;
  pose?: Pose;
  readonly skin = new Skin();
  /** With physics on: when it last held or felt something. */
  used = -1e9;
  /** Waving: when the hand last moved fast sideways and which way, and the way it last scrolled. */
  fast = -1e9;
  stroke = 0;
  scrolled = 0;
  readonly surface = new V();
  // A reticle that closes with the pinch.
  readonly ring = new T.Mesh(new T.RingGeometry(.0062, .0078, 32),
    new T.MeshBasicMaterial({ depthTest: false, depthWrite: false, transparent: true, side: T.DoubleSide, toneMapped: false }));
  readonly line = new T.Line(new T.BufferGeometry().setFromPoints([new V(), new V()]),
    new T.LineBasicMaterial({ color: '#8ffaff', opacity: .5, transparent: true, depthTest: false }));
  constructor() {
    this.ring.renderOrder = 121;
    this.line.renderOrder = 120;
    this.line.frustumCulled = false;
  }
}

export class Hands {
  readonly nodes = new T.Group();
  readonly pair = { left: new Hand(), right: new Hand() };
  magnet = false;
  tracked = 0;
  private now = 0;
  /** What the magnet is holding right now. */
  get stick() { return sides.map(s => this.pair[s].grab?.magnet.stick).find(Boolean); }
  get busy() { return !!(this.pair.left.grab || this.pair.right.grab || this.feeling); }
  private get feeling() { return sides.some(s => this.host.physics?.held(s)); }
  /** The open left palm, which carries the dial. */
  get palm() { const { palm } = this.pair.left; return palm && this.now - palm.since > 300 ? palm : undefined; }
  /** Pieces in hand and whether they could be thrown away. */
  get held() { return new Set(sides.flatMap(s => [...this.pair[s].grab?.parts || []])); }
  get reach() { return sides.filter(s => this.pair[s].grab).map(s => this.pair[s].trail.at(-1)!.p); }

  constructor(private host: Host) {
    for (const h of Object.values(this.pair)) this.nodes.add(h.ring, h.line, h.skin.root);
  }

  private begin(side: Side, grip: Grip) {
    const { host } = this, { content } = host;
    const hand = this.pair[side];
    const other = this.pair[side === 'left' ? 'right' : 'left'].grab;
    const target = hand.hover;
    if (host.measuring) { if (target) host.mark(hand.surface.clone()); return; }
    if (host.physics) {
      if (!target || !host.physics.grab(side, target, hand.surface.clone(), grip)) return;
      content.focus(target, content.isolated);
      host.grabbed(target);
      return;
    }
    if (other && (!target || other.parts.has(target))) {
      // Resizing takes both hands on the part. A resting hand that happens to close, or points at it, changes nothing.
      if (!target || hand.surface.distanceTo(grip.point) > .05) return;
      hand.grab = other;
    } else if (target) {
      const set = content.grabSet(target);
      if (!set.size) { host.refuse(target.name + ' is locked in place'); return; }
      content.settle();
      hand.grab = new Grab(set);
      content.focus(target, content.isolated);
      host.grabbed(target);
    } else { host.slice(0); hand.drag = by => host.slice(by.z); return; }
    hand.piece = target || content.selected;
    hand.grab!.hands.set(side, grip);
    hand.grab!.rebase();
    this.prime(hand.grab!);
  }

  /** What a point of the hand touches: a part, or something with a handle. */
  private feel(at: T.Vector3, reach: number): Contact | undefined {
    let best: Contact | undefined;
    for (const part of this.host.content.parts) {
      if (!part.visible || part.box().distanceToPoint(at) > reach) continue;
      const c = part.touch(at, reach);
      if (c && (!best || c.distance < best.distance)) best = { part, ...c };
    }
    // Handles, miniatures and the steel are taken by the fist, which asks for a longer reach.
    const t = !best && reach > .02 ? this.host.aim(NOWHERE, at) : undefined;
    if (t && !t.press) best = { part: t, at: t.point, distance: 0, normal: new V(0, 1, 0) };
    return best;
  }

  private prime(grab: Grab) {
    if (!this.magnet || grab.hands.size > 1 || this.host.content.grip === 'All') return;
    const [moving] = this.sides(grab);
    grab.magnet.prime(moving, this.host.content.attached(moving));
  }

  private release(side: Side, tracked = false) {
    const h = this.pair[side], grab = h.grab, { trail } = h;
    this.host.physics?.release(side);
    h.grab = undefined;
    h.down = false;
    h.rigid = undefined;
    h.grasp.kind = undefined;
    h.hover = undefined;
    h.drag = undefined;
    const { carry } = h;
    h.carry = undefined;
    carry?.drop?.(h.holding.clone(), tracked);
    if (!grab) return;
    grab.hands.delete(side);
    if (grab.hands.size) { grab.rebase(); this.prime(grab); return; }
    // Tracking loss never throws or joins: the part stays where it was last seen.
    // After a dropped frame only the last sample is that recent: then the one before it counts.
    const last = trail.at(-1), recent = trail.findIndex(s => last && last.t - s.t < 110), first = trail[Math.max(0, Math.min(recent, trail.length - 2))];
    const speed = tracked && last && first && last.t - first.t > 25
      ? last.w.clone().sub(first.w).multiplyScalar(1000 / (last.t - first.t)) : new V();
    const stick = tracked && !Hands.thrown(speed) && grab.magnet.stick ? grab.magnet.finish(...this.sides(grab)) : undefined;
    if (tracked && h.piece) this.host.dropped(grab.parts, h.piece, last!.p, speed, stick);
  }

  /** Carried pieces, and those they may attach to. */
  private sides(grab: Grab, skip?: Set<T.Object3D>): [Piece[], Piece[]] {
    const { parts } = this.host.content;
    return [parts.filter(p => grab.parts.has(p)), parts.filter(p => !grab.parts.has(p) && !skip?.has(p))];
  }
  private attract(hand: Hand, dt: number, skip?: Set<T.Object3D>) {
    const { content: c } = this.host, { grab, trail } = hand;
    if (!grab) return;
    if (!this.magnet || !c.editable || c.grip === 'All' || c.isolated || grab.hands.size > 1) { grab.magnet.reset(); return; }
    // The other hand took hold of the neighbour: from now on that hand does the pulling.
    if (grab.magnet.stick && skip?.has(grab.magnet.stick.other)) grab.magnet.reset();
    const [moving, fixed] = this.sides(grab, skip), last = trail.at(-1)!, first = trail.find(s => last.t - s.t < 110)!;
    if (!moving.length) return;
    const speed = last.t - first.t > 25 ? last.w.distanceTo(first.w) * 1000 / (last.t - first.t) : 0;
    const event = grab.magnet.pull(grab, moving, fixed, dt, speed);
    if (event === 'caught') this.host.caught(grab.magnet.stick!, moving[0]);
    else if (event === 'freed') this.host.freed(moving);
  }

  static thrown(speed: T.Vector3) { return speed.length() > THROW; }

  cancel() {
    for (const side of sides) {
      this.release(side);
      this.pair[side].armed = false;
      this.pair[side].palm = undefined;
    }
  }

  update(frame: XRFrame, space: XRReferenceSpace, bench: T.Group, head: T.Vector3, now: number) {
    const { content, loading } = this.host;
    const inverse = bench.matrixWorld.clone().invert();
    const rotation = bench.quaternion.clone().invert();
    const dt = Math.min(.1, Math.max(0, now - this.now) / 1000);
    this.tracked = 0;
    this.now = now;
    for (const side of sides) {
      const hand = this.pair[side];
      hand.ring.visible = hand.line.visible = false;
      const source = Array.from(frame.session.inputSources).find(s => s.handedness === side && s.hand);
      const joint = (name: XRHandJoint) => {
        const spaceId = source?.hand?.get(name);
        return spaceId && frame.getJointPose?.(spaceId, space)?.transform;
      };
      const index = joint('index-finger-tip'), thumb = joint('thumb-tip'), wrist = joint('wrist');
      if (!source || !index || !thumb || !wrist || frame.session.visibilityState !== 'visible') {
        this.release(side);
        hand.armed = false;
        hand.palm = hand.pose = undefined;
        hand.grasp.reset();
        hand.skin.show(undefined, [], false);
        this.host.physics?.hand(side);
        this.host.physics?.touch(side, undefined, now);
        for (const f of ['2', '3']) this.host.physics?.touch(side, undefined, now, f);
        continue;
      }
      this.tracked++;
      const point = new V().copy(index.position), tip = point.clone().applyMatrix4(inverse);
      const gap = point.distanceTo(thumb.position);
      // A hand that reappears already closed must open before it can click again.
      if (!pinched(gap, true)) hand.armed = true;
      const radius: number[] = [], pose = hand.pose = read(JOINTS.map(name => {
        const id = source.hand!.get(name), j = id && frame.getJointPose?.(id, space);
        radius.push(j?.radius || .008);
        return j ? new V().copy(j.transform.position).applyMatrix4(inverse) : undefined;
      }), side);
      const turned = new T.Quaternion().copy(wrist.orientation).premultiply(rotation);
      let down = hand.armed && pinched(gap, hand.down && !hand.rigid), started: Contact | undefined;
      point.lerp(thumb.position, .5).applyMatrix4(inverse);
      if (pose) {
        const keep = (at: T.Vector3) => { hand.rigid = at.clone().sub(pose.palm).applyQuaternion(turned.clone().invert()); };
        if (hand.down) {
          if (!hand.grasp.kind && hand.grasp.adopt(pose)) keep(hand.trail.at(-1)?.p || point);
          if (hand.rigid) down = hand.grasp.holding(pose) || down;
        } else if (!loading && !hand.palm && !this.host.measuring) {
          const hold = hand.grasp.closing(pose, now, (at, reach) => this.feel(at, reach));
          // A pinch that comes at the same moment is part of the same grip.
          if (hold) { started = hold.on; down = true; keep(hold.point); }
        }
        if (hand.rigid) point.copy(hand.rigid).applyQuaternion(turned).add(pose.palm);
      }
      const previous = hand.trail.at(-1)?.w, room = point.clone().applyMatrix4(bench.matrixWorld).applyQuaternion(rotation);
      hand.trail.push({ t: now, p: point.clone(), w: room });
      while (now - hand.trail[0].t > 260) hand.trail.shift();
      const eye = head.clone().applyMatrix4(inverse);
      if (side === 'left') this.watchPalm(hand, eye, inverse, gap, now, joint);
      if (!down && !hand.palm && !hand.grab && !hand.carry && !hand.drag) this.watchWave(hand, now);

      const grip = { point, wrist: turned };
      const aim = frame.getPose(source.targetRaySpace, space)?.transform;
      const ray = started ? NOWHERE : aim ? new T.Ray(new V().copy(aim.position),
        new V(0,0,-1).applyQuaternion(new T.Quaternion().copy(aim.orientation))).applyMatrix4(inverse)
        : new T.Ray(point, point.clone().sub(new V().copy(wrist.position).applyMatrix4(inverse)).normalize());
      const { physics } = this.host, free = !hand.palm && !hand.grab && !hand.drag && !hand.carry && !physics?.held(side);
      const poking = free && !down && !(pose && Grasp.fist(pose)) && now - hand.fast > 200 && this.host.poke(side, tip);
      const taken = started?.part instanceof Piece ? started.part : undefined;
      const target = free && !taken && (!this.busy || !!physics) && !poking ? this.host.aim(ray, point) : undefined;
      if (taken) hand.surface.copy(started!.at);
      hand.hover = taken || (free && !loading && !target && !poking ? pick(content.parts, point, ray, hand.surface) : undefined);

      hand.ring.visible = !hand.palm;
      hand.ring.position.copy(target ? target.point : point);
      hand.ring.lookAt(bench.localToWorld(eye.clone()));
      hand.ring.scale.setScalar(T.MathUtils.clamp(gap / .032, .5, 1.7));
      hand.ring.material.color.set(down ? '#ffbd6f' : '#8ffaff');
      const end = target?.point || (hand.hover && hand.surface);
      if (end && end.distanceTo(point) > .04) {
        hand.line.visible = true;
        const pos = hand.line.geometry.attributes.position;
        pos.setXYZ(0, ...point.toArray()); pos.setXYZ(1, ...end.toArray()); pos.needsUpdate = true;
      }
      if (down && !hand.down && !hand.palm) {
        if (target?.drag) hand.drag = target.drag;
        else if (target?.hold) { hand.carry = target; hand.holding.copy(point); target.hold(point, grip.wrist); }
        else if (target) { if (!started) target.press?.(); }
        else if (!loading && !poking) this.begin(side, grip);
      } else if (!down && hand.down) this.release(side, true);
      else if (down) {
        hand.grab?.hands.set(side, grip);
        physics?.move(side, grip);
        if (hand.carry) { hand.holding.copy(point); hand.carry.hold?.(point, grip.wrist); }
        if (hand.drag && previous) hand.drag(room.clone().sub(previous));
      }
      const idle = !down && !hand.palm && !poking && !physics?.held(side);
      physics?.touch(side, idle ? tip : undefined, now);
      if (pose) {
        for (const f of [2, 3]) physics?.touch(side, idle ? pose.joints[TIPS[f]] : undefined, now, String(f));
      }
      // Solid whatever the fingers do, open, closed or with the menu over it, except around what it holds.
      const body = physics && pose && !physics.held(side) && !hand.grab && !hand.carry && !hand.drag ? flesh(pose, radius) : undefined;
      physics?.hand(side, body);
      if (physics && (physics.held(side) || physics.felt[side])) hand.used = now;
      hand.skin.show(pose, radius, !!this.host.virtual);
      // A real hand at the thing itself needs no mark.
      if (pose && (hand.rigid || physics?.felt[side])) hand.ring.visible = false;
      hand.down = down;
    }
    this.host.physics?.flush();
    const { left, right } = this.pair;
    left.grab?.move();
    if (right.grab !== left.grab) {
      right.grab?.move();
      // With a part in each hand, the right one gives way to the left.
      this.attract(right, dt);
    }
    this.attract(left, dt, right.grab !== left.grab ? right.grab?.parts : undefined);
    const { physics } = this.host;
    const hovered = new Set<T.Object3D>([left.hover, right.hover].flatMap(p => p ? physics ? physics.part(p) : [...content.grabSet(p), p] : []));
    const felt = new Set(sides.flatMap(s => { const p = physics?.held(s); return p ? physics!.part(p) : []; }));
    const { stick } = this;
    for (const part of content.parts) {
      const held = felt.has(part) || left.grab?.parts.has(part) || right.grab?.parts.has(part);
      part.paint.glow.set(held ? stick && stick.strain < .5 ? '#0b7a4c' : '#a35410' : stick?.other === part ? '#0b7a4c' : hovered.has(part) ? '#0c5f80'
        : part === content.selected ? '#3d2205' : part.links.size > 1 ? '#00452f' : part.frozen ? '#20204a' : '#000000');
    }
  }

  // A quick sideways sweep, anywhere in view, turns the gallery. The hand coming back does not turn it back.
  private watchWave(hand: Hand, now: number) {
    const right = this.host.browsing, last = hand.trail.at(-1)!, first = hand.trail.find(s => last.t - s.t < 170)!;
    if (!right || last.t - first.t < 60) return;
    const span = last.w.clone().sub(first.w), x = span.dot(right), speed = Math.abs(x) / (last.t - first.t) * 1000;
    if (speed < .7 || Math.abs(x) < .08 || Math.abs(x) < 1.8 * span.addScaledVector(right, -x).length()) return;
    const way = Math.sign(x), quiet = now - hand.fast;
    const fresh = way === hand.scrolled ? hand.stroke !== way || quiet > 140 : quiet > 900;
    hand.stroke = way;
    hand.fast = now;
    if (!fresh) return;
    hand.scrolled = way;
    this.host.waved(way, speed);
  }

  // The open left hand turned towards the face is asking for the dial.
  private watchPalm(hand: Hand, eye: T.Vector3, inverse: T.Matrix4, gap: number, now: number,
                    joint: (name: XRHandJoint) => XRRigidTransform | undefined) {
    const [w, i, p, m] = (['wrist', 'index-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'middle-finger-phalanx-proximal'] as XRHandJoint[])
      .map(name => joint(name)).map(t => t && new V().copy(t.position).applyMatrix4(inverse));
    let open = false;
    // A palm held out to catch or carry something is no call for the dial.
    const { physics } = this.host, taken = physics && (physics.held('left') || physics.held('right') || now - Math.max(hand.used, this.pair.right.used) < 1200);
    if (w && i && p && m && !taken && !hand.grab && !hand.drag && !hand.carry) {
      const normal = p.clone().sub(w).cross(i.clone().sub(w));      // out of a left palm
      const at = m.clone().lerp(w, .35), look = eye.clone().sub(at).normalize();
      // Entering takes a deliberate turn. Leaving tolerates some wobble.
      if (normal.lengthSq() > 1e-9) open = gap > .042 && normal.normalize().dot(look) > (hand.palm ? .5 : .8);
      if (open) hand.palm = { position: at.addScaledVector(look, .05).add(new V(0, .09, 0)), since: hand.palm?.since ?? now };
    }
    if (!open) hand.palm = undefined;
  }

  dispose() {
    for (const h of Object.values(this.pair)) {
      h.ring.geometry.dispose(); h.line.geometry.dispose();
      h.ring.material.dispose(); h.line.material.dispose();
      h.skin.dispose();
    }
  }
}
