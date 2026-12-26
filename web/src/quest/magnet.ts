// Sticky assembly. While a hand carries a piece this finds where it belongs next to its neighbours
// and holds it there like a weak magnet: it stretches a little under a pull, then pops off. Everything here runs inside a headset frame:
// only precomputed flat faces are compared, never the full meshes.
import * as T from 'three';
import type { Grab, Piece } from './manipulation';

const V = T.Vector3, Q = T.Quaternion;
/** Metres in the bench frame: where a neighbour catches, and how far to pull before it lets go. */
const CATCH = .016, HOLD = .022, SEAT = .020;
/** Part of the hold that feels solid, and how far a piece follows the hand just before it pops off. */
const SOLID = .22, GIVE = .5;
const TILT = T.MathUtils.degToRad(35), TILT_HELD = T.MathUtils.degToRad(42), TWIST = T.MathUtils.degToRad(16);
const DETENT = .007;
/** Slower than this the hand is placing something, faster it is passing by or throwing. */
const CALM = .8;

export type Stick = {
  key: string; other: Piece; how: 'seat' | 'face' | 'touch';
  /** Rigid correction: turn about `pivot`, then move by `shift`. */
  turn: T.Quaternion; pivot: T.Vector3; shift: T.Vector3;
  /** How hard the hand is pulling: 0 at rest, 1 when it lets go. */
  strain: number;
  /** Contact rectangle on the neighbour. */
  spot?: { c: T.Vector3; u: T.Vector3; v: T.Vector3; hu: number; hv: number };
};

type Face = { c: T.Vector3; n: T.Vector3; u: T.Vector3; v: T.Vector3; hu: number; hv: number; id: string };
const cache = new WeakMap<Piece, { m: T.Matrix4; faces: Face[] }>();
/** A piece's flat faces in the bench frame, recomputed only when it has moved. */
function facesOf(p: Piece) {
  p.updateMatrix();
  let entry = cache.get(p);
  if (entry?.m.equals(p.matrix)) return entry.faces;
  if (!entry) cache.set(p, entry = { m: new T.Matrix4(), faces: p.facets.map((f, i) => ({ c: new V(), n: new V(), u: new V(), v: new V(), hu: 0, hv: 0, id: p.key + '#' + i })) });
  entry.m.copy(p.matrix);
  const k = p.scale.x * .001;
  p.facets.forEach((f, i) => {
    const w = entry!.faces[i];
    w.c.fromArray(f.c).multiplyScalar(.001).add(p.origin).applyMatrix4(p.matrix);
    w.n.fromArray(f.n).applyQuaternion(p.quaternion);
    w.u.fromArray(f.u).applyQuaternion(p.quaternion);
    w.v.fromArray(f.v).applyQuaternion(p.quaternion);
    w.hu = f.hu * k; w.hv = f.hv * k;
  });
  return entry.faces;
}

const size = (p: Piece) => p.bounds.getSize(new V()).multiplyScalar(p.scale.x);
/** Nearest useful alignment along one axis: centres, or either pair of edges. */
function detent(offset: number, fixed: number, moving: number) {
  let best = offset, near = DETENT;
  for (const at of [0, fixed - moving, moving - fixed]) if (Math.abs(offset - at) < near) { near = Math.abs(offset - at); best = at; }
  return best;
}

/** Two halves of one model belong exactly where they were designed. */
function seat(moving: Piece[], fixed: Piece[], held?: string): [Stick, number] | undefined {
  let best: Stick | undefined, score = Infinity;
  for (const m of moving) for (const f of fixed) {
    if (!f.visible || m.owner !== f.owner || !m.owner || m.home.equals(f.home) || Math.abs(m.scale.x / f.scale.x - 1) > .01) continue;
    const key = 'seat:' + m.key + ':' + f.key, stuck = key === held;
    const spot = m.home.clone().sub(f.home).multiplyScalar(f.scale.x).applyQuaternion(f.quaternion).add(f.position);
    const turn = f.quaternion.clone().multiply(m.quaternion.clone().invert()).normalize();
    const d = spot.distanceTo(m.position), angle = 2 * Math.acos(Math.min(1, Math.abs(turn.w)));
    if (d > (stuck ? HOLD + .004 : SEAT) || angle > (stuck ? TILT_HELD : TILT)) continue;
    const s = d + angle * .02 - (stuck ? .01 : 0);
    if (s >= score) continue;
    score = s;
    best = { key, other: f, how: 'seat', turn, pivot: m.position.clone(), shift: spot.sub(m.position),
      strain: Math.max(d / (HOLD + .004), angle / TILT_HELD) };
  }
  return best && [best, score];
}

function faces(moving: Piece[], fixed: Piece[], held?: string, firm = false): [Stick, number] | undefined {
  let best: { a: Face; b: Face; other: Piece; strain: number } | undefined, score = Infinity;
  const plan = { turn: new Q(), shift: new V() };
  for (const m of moving) {
    const near = m.box().expandByScalar(HOLD), ms = size(m), mine = facesOf(m);
    for (const f of fixed) {
      if (!f.visible || !near.intersectsBox(f.box())) continue;
      // Small parts need a shorter reach, or their far side would catch as well.
      const reach = T.MathUtils.clamp(Math.min(ms.length(), size(f).length()) * .5, .008, CATCH);
      for (const b of facesOf(f)) for (const a of mine) {
        const facing = a.n.dot(b.n);
        if (facing > -.57) continue;
        const dx = a.c.x - b.c.x, dy = a.c.y - b.c.y, dz = a.c.z - b.c.z, d = dx * b.n.x + dy * b.n.y + dz * b.n.z;
        const stuck = held === a.id + '|' + b.id;
        if (Math.abs(d) > (stuck ? HOLD : reach)) continue;
        const angle = Math.acos(Math.min(1, -facing));
        if (angle > (stuck ? TILT_HELD : TILT)) continue;
        const base = Math.abs(d) * (d < -.002 ? 1.5 : 1) + angle * .015 - (stuck ? firm ? 1 : .012 : 0);
        if (base >= score) continue;
        // Flush, then square to the neighbour's edges when nearly so.
        const turn = new Q().setFromUnitVectors(a.n, b.n.clone().negate());
        const u = a.u.clone().applyQuaternion(turn), x = u.dot(b.u), y = u.dot(b.v);
        const yaw = Math.atan2(y, x), square = Math.round(yaw / (Math.PI / 2)), off = yaw - square * Math.PI / 2;
        let eu = Math.abs(x) * a.hu + Math.abs(y) * a.hv, ev = Math.abs(y) * a.hu + Math.abs(x) * a.hv;
        const aligned = Math.abs(off) < TWIST;
        if (aligned) {
          turn.premultiply(new Q().setFromAxisAngle(b.n, -off));
          [eu, ev] = square % 2 ? [a.hv, a.hu] : [a.hu, a.hv];
        }
        let du = dx * b.u.x + dy * b.u.y + dz * b.u.z, dv = dx * b.v.x + dy * b.v.y + dz * b.v.z;
        const lap = (o: number, p: number, q: number) => (Math.min(p, o + q) - Math.max(-p, o - q)) / (2 * Math.min(p, q) || 1);
        const cover = Math.min(1, lap(du, b.hu, eu)) * Math.min(1, lap(dv, b.hv, ev));
        if (lap(du, b.hu, eu) < .12 || lap(dv, b.hv, ev) < .12) continue;
        const s = base + .008 * (1 - cover);
        if (s >= score) continue;
        score = s;
        if (aligned) { du = detent(du, b.hu, eu); dv = detent(dv, b.hv, ev); }
        else if (Math.hypot(du, dv) < DETENT) du = dv = 0;
        best = { a, b, other: f, strain: Math.max(d / HOLD, angle / TILT_HELD, 0) };
        plan.turn = turn;
        plan.shift = b.c.clone().addScaledVector(b.u, du).addScaledVector(b.v, dv).sub(a.c);
      }
    }
  }
  if (!best) return;
  const { a, b, other, strain } = best;
  return [{ key: a.id + '|' + b.id, other, how: 'face', turn: plan.turn, pivot: a.c.clone(), shift: plan.shift, strain,
    spot: { c: b.c, u: b.u, v: b.v, hu: b.hu, hv: b.hv } }, score];
}

/** Round and organic shapes: the closest of a few surface points, within a strict time budget. */
function touch(moving: Piece[], fixed: Piece[], held: string | undefined, turnOf: { i: number }): [Stick, number] | undefined {
  const until = performance.now() + 1.2, limit = held?.startsWith('touch:') ? HOLD : .014;
  let near = limit, best: Stick | undefined;
  const first = turnOf.i;
  const p = new V(), q = new V(), hit = { point: new V(), distance: 0, faceIndex: 0 };
  for (const m of moving) {
    const box = m.box().expandByScalar(near), n = m.samples.length / 3;
    for (const f of fixed) {
      if (!f.visible || !box.intersectsBox(f.box())) continue;
      for (const { mesh, tree } of f.surfaces) {
        mesh.updateMatrix();
        const matrix = f.matrix.clone().multiply(mesh.matrix), inverse = matrix.clone().invert(), k = f.scale.x * .001;
        for (let i = 0; i < n; i++) {
          // The point in contact always gets its turn, however late the frame is.
          if (i > 3 && performance.now() > until) {
            if (!best) turnOf.i = first + Math.max(1, i);      // carry on from here in the next frame
            return best && [best, near + .01];
          }
          const s = (first + i) % n;
          p.fromArray(m.samples, s * 3).multiplyScalar(.001).add(m.origin).applyMatrix4(m.matrix);
          const got = tree.closestPointToPoint(q.copy(p).applyMatrix4(inverse), hit, 0, near / k);
          if (!got || got.distance * k >= near) continue;
          near = got.distance * k;
          turnOf.i = s;                       // start with the best point next time
          best = { key: 'touch:' + m.key + ':' + f.key, other: f, how: 'touch', turn: new Q(), pivot: p.clone(),
            shift: got.point.clone().applyMatrix4(matrix).sub(p), strain: near / HOLD };
        }
      }
    }
  }
  return best && [best, near + .01];
}

export function solve(moving: Piece[], fixed: Piece[], held?: string, turnOf = { i: 0 }, firm = false): Stick | undefined {
  const s = seat(moving, fixed, held);
  if (s) return s[0];
  const f = faces(moving, fixed, held, firm);
  return (f || touch(moving, fixed, held, turnOf))?.[0];
}

export function apply(parts: Iterable<Piece>, { turn, pivot, shift }: Pick<Stick, 'turn' | 'pivot' | 'shift'>) {
  for (const p of parts) {
    p.position.sub(pivot).applyQuaternion(turn).add(pivot).add(shift);
    p.quaternion.premultiply(turn).normalize();
  }
}

export function link(moving: Iterable<Piece>, other: Piece) {
  const links = new Set([...moving, ...other.links]);
  for (const p of links) p.links = links;
}

/** The hold on one grab. Pieces arrive in the hand's free pose every frame and leave corrected. */
export class Magnet {
  stick?: Stick;
  private turn = new Q();
  private shift = new V();
  private cursor = { i: 0 };
  private idle = true;
  /** The piece has rested against its neighbour, so a pull is a pull and not an approach. */
  private firm = false;
  /** Just pulled off this one: it may not catch again until the hand has moved clear or paused. */
  private loose?: { piece: Piece; time: number };

  reset() { this.firm = false; this.loose = undefined; this.stick = undefined; this.turn.identity(); this.shift.set(0, 0, 0); this.idle = true; }

  /** A piece picked up where it was attached starts out held, so the first pull is felt. */
  prime(moving: Piece[], neighbours: Piece[]) {
    this.stick = neighbours.length && moving.length ? solve(moving, neighbours) : undefined;
    if (this.stick) { this.firm = true; this.idle = false; }
  }

  /** Says when a neighbour catches or lets go. */
  pull(grab: Grab, moving: Piece[], fixed: Piece[], dt: number, speed: number): 'caught' | 'freed' | undefined {
    const was = this.stick, { loose } = this;
    if (loose) {
      loose.time += speed < .12 ? dt : 0;
      if (loose.time > .8 || !solve(moving, [loose.piece], undefined, this.cursor)) this.loose = undefined;
      else fixed = fixed.filter(p => p !== loose.piece);
    }
    // Picking something up must not nudge it: wait for a deliberate move.
    const ready = was || (grab.moved > .004 && speed < CALM);
    let s = ready ? solve(moving, fixed, was?.key, this.cursor, this.firm) : undefined;
    // Pulled off its neighbour: do not hop to the next ledge of the same piece.
    if (was && this.firm && s && s.other === was.other && s.key !== was.key && s.strain > .2) s = undefined;
    const freed = !!was && s?.other !== was.other;
    if (freed && !s) this.loose = { piece: was.other, time: 0 };
    if (s?.key !== was?.key) this.firm = false;
    if (s && s.strain < .2) this.firm = true;
    this.stick = s;
    if (!s && this.idle) return;
    // The correction is eased, about one point of the piece, so catching and letting go feel elastic.
    const centre = moving[0].position.clone(), goal = new V(), turn = new Q();
    if (s) {
      goal.copy(centre).sub(s.pivot).applyQuaternion(s.turn).add(s.pivot).add(s.shift).sub(centre);
      // Under a pull the piece gives way progressively, so the hand can tell it is about to come off.
      const hold = 1 - GIVE * Math.min(1, Math.max(0, (s.strain - SOLID) / (1 - SOLID)));
      goal.multiplyScalar(hold);
      turn.slerp(s.turn, hold);
    }
    const k = 1 - Math.exp(-dt * 24);
    this.turn.slerp(turn, k);
    this.shift.lerp(goal, k);
    this.idle = !s && this.shift.length() < 1e-4 && 1 - Math.abs(this.turn.w) < 1e-7;
    if (this.idle) { this.turn.identity(); this.shift.set(0, 0, 0); }
    else apply(moving, { turn: this.turn, pivot: centre, shift: this.shift });
    return freed ? 'freed' : s && !was ? 'caught' : undefined;
  }

  /** On release: finish the move exactly. */
  finish(moving: Piece[], fixed: Piece[]) {
    const s = this.stick && solve(moving, fixed, this.stick.key, this.cursor, this.firm);
    if (s) apply(moving, s);
    this.reset();
    return s;
  }
}
