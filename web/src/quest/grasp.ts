// What a hand is doing, from its joints: an open hand, a fist, or fingers closing on something from two sides.
// Points are in the bench frame, metres.
import * as T from 'three';

const V = T.Vector3;
const FINGERS = ['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'] as const;
/** Every joint WebXR tracks, in the order of the specification. */
export const JOINTS = ['wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  ...FINGERS.flatMap(f => [f + '-metacarpal', f + '-phalanx-proximal', f + '-phalanx-intermediate', f + '-phalanx-distal', f + '-tip'])] as XRHandJoint[];
const at = (finger: number, k: number) => 5 + finger * 5 + k;
/** Thumb, index, middle, ring, little finger. */
export const TIPS = [4, at(0, 4), at(1, 4), at(2, 4), at(3, 4)];

export type Pose = {
  joints: T.Vector3[];
  /** middle of the palm, and the way it faces */
  palm: T.Vector3; out: T.Vector3;
  /** 1: a straight finger, about .4: rolled into the palm. Index to little finger. */
  straight: number[];
};
/** Undefined when the tracking gives no usable hand. */
export function read(joints: (T.Vector3 | undefined)[], side: 'left' | 'right'): Pose | undefined {
  if (joints.length !== JOINTS.length || joints.some(j => !j)) return;
  const j = joints as T.Vector3[], palm = j[at(1, 0)].clone().lerp(j[at(1, 1)], .55);
  if (j[0].distanceTo(j[at(1, 1)]) < .04) return;
  const out = j[at(3, 1)].clone().sub(j[0]).cross(j[at(0, 1)].clone().sub(j[0])).normalize().multiplyScalar(side === 'left' ? 1 : -1);
  const straight = FINGERS.map((_, f) => {
    let long = 0;
    for (let k = 1; k < 4; k++) long += j[at(f, k)].distanceTo(j[at(f, k + 1)]);
    return j[at(f, 1)].distanceTo(j[at(f, 4)]) / (long || 1);
  });
  return { joints: j, palm, out, straight };
}

/** The flesh of a hand as rounded bones, thick enough that nothing slips between them, the palm first. */
export type Bone = { a: T.Vector3; b: T.Vector3; r: number };
export const PALM = 6;
export function flesh({ joints: j }: Pose, radius: number[]): Bone[] {
  const thick = (i: number) => T.MathUtils.clamp(radius[i] * 1.1, .008, .016), bone = (a: number, b: number, r = Math.max(thick(a), thick(b))) => ({ a: j[a], b: j[b], r });
  return [
    ...[0, 1, 2, 3].map(f => bone(at(f, 0), at(f, 1), Math.max(.012, thick(at(f, 0))))), bone(1, 2, Math.max(.012, thick(1))), bone(2, at(0, 1)),
    ...[0, 1, 2, 3].flatMap(f => [bone(at(f, 1), at(f, 2)), bone(at(f, 2), at(f, 3)), bone(at(f, 3), at(f, 4), thick(at(f, 3)))]), bone(2, 3), bone(3, 4),
  ];
}

/** Where a finger touches a part: the distance (negative inside), and the way its surface faces there. */
export type Contact = { part: object; at: T.Vector3; distance: number; normal: T.Vector3 };
export type Feel = (point: T.Vector3, reach: number) => Contact | undefined;
export type Hold = { kind: 'fist' | 'span'; point: T.Vector3; on: Contact };

/** Fingers closing around something, and opening again. Real fingers meet no resistance here, so what counts is
 * how they move: a hold ends when they open clearly from the tightest they were. */
export class Grasp {
  kind?: 'fist' | 'span';
  private tight = 1;
  /** when the hand was last open */
  private opened = -1e9;
  private gaps: { t: number; gap: number[] }[] = [];
  private finger = 0;

  private static curl(p: Pose) { return (p.straight[1] + p.straight[2] + p.straight[3]) / 3; }
  private static gap(p: Pose, f: number) { return p.joints[TIPS[0]].distanceTo(p.joints[TIPS[f]]); }
  /** A rolled up hand. */
  static fist(p: Pose) { return Grasp.curl(p) < .64; }
  reset() { this.kind = undefined; this.opened = -1e9; this.gaps = []; }

  /** Take over a hold that began as a pinch, when the other fingers have closed as well. */
  adopt(p: Pose) { if (!this.kind && Grasp.fist(p)) { this.kind = 'fist'; this.tight = Grasp.curl(p); } return !!this.kind; }

  /** Has the hand just closed on something? `feel` tells what is near a point. */
  closing(p: Pose, now: number, feel: Feel): Hold | undefined {
    const curl = Grasp.curl(p), gap = [1, 2, 3, 4].map(f => Grasp.gap(p, f)), { gaps } = this;
    if (curl > .78) this.opened = now;
    gaps.push({ t: now, gap });
    while (now - gaps[0].t > 350) gaps.shift();
    if (curl < .64 && now - this.opened < 900) {
      this.opened = -1e9;      // once for every time the hand closes
      const inside = p.palm.clone().addScaledVector(p.out, .035);
      for (const probe of [inside, p.palm.clone().addScaledVector(p.out, .015), p.joints[TIPS[2]], p.joints[TIPS[1]]])
        { const on = feel(probe, .03); if (on) { this.kind = 'fist'; this.tight = curl; return { kind: 'fist', point: inside, on }; } }
    }
    // Thumb on one side, a finger on the other, and coming together.
    const thumb = p.joints[TIPS[0]];
    let on: Contact | undefined;
    for (const f of [1, 2, 3]) {
      const most = Math.max(...gaps.map(g => g.gap[f - 1]));
      if (gap[f - 1] > .13 || most - gap[f - 1] < .008) continue;
      on ??= feel(thumb, .011);
      if (!on) return;
      const tip = p.joints[TIPS[f]], other = feel(tip, .011);
      if (!other || other.part !== on.part || on.normal.dot(other.normal) > -.35) continue;
      this.kind = 'span'; this.finger = f; this.tight = gap[f - 1];
      return { kind: 'span', point: thumb.clone().lerp(tip, .5), on };
    }
  }

  /** Does the hold go on? */
  holding(p: Pose): boolean {
    if (!this.kind) return false;
    const now = this.kind === 'fist' ? Grasp.curl(p) : Grasp.gap(p, this.finger);
    this.tight = Math.min(this.tight, now);
    if (this.kind === 'span' && Grasp.fist(p)) { this.kind = 'fist'; this.tight = Grasp.curl(p); return true; }
    if (this.kind === 'fist' ? now < Math.max(.72, this.tight + .2) : now < this.tight + .016) return true;
    this.kind = undefined;
    this.opened = -1e9;
    this.gaps = [];
    return false;
  }
}

/** The user's hands in the scene. In the room they are not drawn: they only hide what is behind them, so that real
 * fingers show in front of the models they hold. In the lab, where nothing else shows them, they are solid. */
export class Skin {
  readonly root = new T.Group();
  private readonly mask = new T.MeshBasicMaterial({ colorWrite: false });
  private readonly solid = new T.ShaderMaterial({
    vertexShader: 'varying vec3 vN, vP; void main() { vec4 p = modelViewMatrix * instanceMatrix * vec4(position, 1.); vP = p.xyz; vN = normalMatrix * mat3(instanceMatrix) * normal; gl_Position = projectionMatrix * p; }',
    fragmentShader: 'varying vec3 vN, vP; void main() { vec3 n = normalize(vN); float up = .5 + .5 * dot(n, normalize(vec3(.3, 1., .5))), rim = pow(1. - abs(dot(n, normalize(vP))), 3.); gl_FragColor = vec4(mix(vec3(.10, .15, .20), vec3(.42, .52, .60), up) + rim * vec3(.05, .16, .22), 1.); }',
  });
  private readonly bones: T.InstancedMesh;
  private readonly knots: T.InstancedMesh;
  constructor() {
    this.bones = new T.InstancedMesh(new T.CylinderGeometry(1, 1, 1, 18, 1, true), this.mask, 24);
    this.knots = new T.InstancedMesh(new T.SphereGeometry(1, 18, 12), this.mask, 48);
    for (const m of [this.bones, this.knots]) { m.frustumCulled = false; m.renderOrder = -5; this.root.add(m); }
    this.root.visible = false;
  }
  show(p: Pose | undefined, radius: number[], drawn: boolean) {
    this.root.visible = !!p;
    if (!p) return;
    const m = new T.Matrix4(), q = new T.Quaternion(), up = new V(0, 1, 0), way = new V(), size = new V(), all = flesh(p, radius);
    this.bones.material = this.knots.material = drawn ? this.solid : this.mask;
    this.bones.count = all.length; this.knots.count = all.length * 2;
    all.forEach(({ a, b, r }, i) => {
      const long = way.copy(b).sub(a).length();
      this.knots.setMatrixAt(i * 2, m.compose(a, q.identity(), size.setScalar(r)));
      this.knots.setMatrixAt(i * 2 + 1, m.compose(b, q, size));
      q.setFromUnitVectors(up, long > 1e-6 ? way.divideScalar(long) : up);
      this.bones.setMatrixAt(i, m.compose(way.copy(a).add(b).multiplyScalar(.5), q, size.set(r, long, r)));
    });
    this.bones.instanceMatrix.needsUpdate = this.knots.instanceMatrix.needsUpdate = true;
  }
  dispose() { for (const m of [this.bones, this.knots]) { m.geometry.dispose(); m.dispose(); } this.mask.dispose(); this.solid.dispose(); }
}
