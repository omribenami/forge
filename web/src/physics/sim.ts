// Rigid-body check of the assembly: gravity, friction, bounce, impacts and magnets.
// Everything inside is CGS (cm, g, s), which keeps printed parts near the engine's preferred size and
// makes magnet pole forces plain q1*q2/r² in dyn. Callers speak millimetres, grams and newtons.
import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { PartPhysics, PlaygroundRef } from '../types';
import { columns, husk, open, thin, type Foot, type Train } from './shape';

type Rapier = typeof RAPIER;
const V = THREE.Vector3, Q = THREE.Quaternion;
const DYN = 1e5; // dyn per newton
export const EARTH = 981;

export type Material = {
  label: string;
  /** g/cm³ */
  density: number;
  friction: number;
  /** share of the speed kept after a bounce */
  bounce: number;
  /** printed plastics: yield strength and stiffness, MPa */
  strength?: number;
  stiffness?: number;
  /** residual flux density of a magnet, tesla */
  magnet?: number;
  /** drawn to magnets */
  iron?: boolean;
};

export const MATERIALS: Record<string, Material> = {
  pla: { label: 'PLA', density: 1.24, friction: 0.35, bounce: 0.4, strength: 50, stiffness: 3500 },
  petg: { label: 'PETG', density: 1.27, friction: 0.35, bounce: 0.45, strength: 45, stiffness: 2100 },
  abs: { label: 'ABS', density: 1.04, friction: 0.35, bounce: 0.45, strength: 38, stiffness: 2200 },
  tpu: { label: 'TPU (flexible)', density: 1.21, friction: 0.75, bounce: 0.7, strength: 10, stiffness: 30 },
  rubber: { label: 'Rubber', density: 1.1, friction: 0.95, bounce: 0.8 },
  wood: { label: 'Wood', density: 0.65, friction: 0.45, bounce: 0.4 },
  steel: { label: 'Steel', density: 7.85, friction: 0.4, bounce: 0.5, iron: true },
  ferrite: { label: 'Magnet · ferrite', density: 4.9, friction: 0.35, bounce: 0.1, magnet: 0.39 },
  n35: { label: 'Magnet · N35', density: 7.5, friction: 0.3, bounce: 0.1, magnet: 1.19 },
  n42: { label: 'Magnet · N42', density: 7.5, friction: 0.3, bounce: 0.1, magnet: 1.3 },
  n52: { label: 'Magnet · N52', density: 7.5, friction: 0.3, bounce: 0.1, magnet: 1.45 },
};

/** What a part is until the user says otherwise. Walls and desks stay put. */
export function partPhysics(saved: PartPhysics | undefined, ref?: PlaygroundRef): Required<PartPhysics> {
  return {
    material: ref?.shape === 'surface' ? 'wood' : /magnet/i.test(ref?.label || '') && ref?.shape !== 'model' ? 'n42' : 'pla',
    held: ref?.shape === 'surface', glued_to: null, flip: false, ...saved,
  };
}

export type Solid = { vertices: Float32Array; indices: Uint32Array };
export type SimPart = {
  id: string;
  /** mm, scene space, Z up */
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  /** triangles in the part's own frame, mm, scale already applied */
  solids: Solid[];
  /** simple shapes collide exactly instead of through their triangles (mm, scaled) */
  shape?: { kind: string; size?: number[]; radius?: number; height?: number };
  physics: Required<PartPhysics>;
  /** weight of the printed part when known; otherwise it is solid */
  grams?: number;
  /** plastic between an embedded magnet and the face behind it (local -Z): it carries the press of the magnet */
  roof?: number;
  /** its surface has holes, so it is filled with solid columns; found out here when not given */
  shell?: boolean;
  /** what collides for each of `solids`, when already known */
  lean?: Lean[];
  /** gears inside this part that turn; members index `solids` */
  train?: Train;
};

/** Two parts that share a pivot or a rail. `at` (mm) and `axis` are in the frame the parts have in common at the start. */
export type Link = { a: string; b: string; kind: 'hinge' | 'ball' | 'slide'; at: THREE.Vector3; axis: THREE.Vector3; limits?: [number, number];
  /** between two models that hang in each other: they stay solid to everything but the two parts */
  across?: boolean };
/** Two parts that clip together, as they are at the start: b comes off along `out` (in the frame of a), past a catch at
 * `bump`, clear of a at `exit`, mm. `newtons`: what the catch holds. */
export type Snap = { a: string; b: string; out: THREE.Vector3; bump: number; exit: number; newtons: number };
type Catch = { a: Body; b: Body; mate: THREE.Matrix4; out: THREE.Vector3; bump: number; exit: number; most: number;
  /** how far b is out, cm: 0 when it is clipped in, nothing when the two are apart */
  s?: number; joint?: RAPIER.ImpulseJoint;
  /** snapping past the catch, to here */
  to?: number;
  /** where a hand brought it, not yet in line */
  off: THREE.Vector3; turn: THREE.Quaternion;
  /** just came off, so it does not slip back in at once */
  shy: boolean;
  /** both as one body, in their place while the clip holds, and what their parts were like before */
  whole?: Body; on?: boolean; was?: Pick<Part, 'body' | 'local' | 'colliders' | 'ground'>[] };

type Pole = { at: THREE.Vector3; q: number };
type Part = SimPart & {
  body: Body; mat: Material; colliders: RAPIER.Collider[]; ground: RAPIER.Collider[]; mass: number; local: THREE.Matrix4;
  /** local centre, and radius of the sphere around it, cm */
  center: THREE.Vector3; radius: number;
  poles: Pole[]; far: Pole[]; spacing: number;
  /** strongest possible pull between touching faces, dyn (B²A/2μ0) */
  most: number;
  /** net magnetic force right now, dyn */
  pull: THREE.Vector3;
  /** hardest hit so far, joules, and what the part should survive */
  hit: number; limit: number | null;
};
/** Gears that turn inside a body, all driven by one angle: how far the middle gear has turned. cm. */
type Gears = { locked?: boolean;
  center: THREE.Vector3; axis: THREE.Vector3; members: (Train['members'][number])[];
  angle: number; speed: number;
};
/** A hand on a part. `turn` is the wrist; without it the part swings freely from the grabbed point. */
type Hold = {
  part: Part; local: THREE.Vector3; to: THREE.Vector3; strength: number;
  turn?: THREE.Quaternion; grip?: THREE.Quaternion;
  /** where the hand really went lately, to tell a throw from a tracking jump on letting go */
  path: { t: number; at: THREE.Vector3 }[];
  gear?: { member: number; from: number; twist: number; last: THREE.Quaternion; swing: number };
};
const SPIN_LIMIT = 250, SPIN_LASTS = 5, SPIN_DRAG = 0.8;
type Body = { rb: RAPIER.RigidBody; parts: Part[]; held: boolean; start: THREE.Matrix4; mass: number;
  force: THREE.Vector3; torque: THREE.Vector3; spin: number;
  /** extra inertia while a magnet dominates, as a multiple of its own; see `steady` */
  heavy: number; calm: number; was: number; inertia: THREE.Vector3; frame: THREE.Quaternion; com: THREE.Vector3; gears?: Gears;
  /** everything that hangs together by joints, and how much more inertia this one has while a hand carries it all */
  chain?: Body[]; hand: number;
  /** the part of `chain` that never comes apart */
  own?: Body[];

  /** its pieces, flying apart after a hit that was too hard; the body itself is out of the world meanwhile */
  debris?: RAPIER.RigidBody[] };
/** A ball joint swings this far, radians, about its socket. */
type Cone = { a: Body; b: Body; ina: THREE.Vector3; inb: THREE.Vector3; most: number };

export type PullResult = { id: string; newtons: number; released: boolean };
export type Reading = {
  grams: number; held: boolean; magnetN: number; hitJ: number;
  /** share of the estimated safe impact used by the hardest hit; null when not a printed plastic */
  load: number | null; turned: number; moving: boolean;
};

/** Who collides with whom. On flat ground a hollow part behaves exactly like its convex hull, and its many
 * triangles would only cost time and snag, so `ground` hulls meet the floor in place of the surface. */
/** The bones of a user's hand meet everything but the ground, gears and each other. */
const HAND = 0x1000;
/** Mass of a round one, g (a long one has more), its top speed, and how fast it makes up for being held back, cm/s. Together they limit how hard a hand can push. */
const PALM = { mass: 30, speed: 250, give: 40 };
/** How fast flesh takes its place around something that is in the way, cm/s. */
const SWELL = 6;
const GROUPS = { floor: 0x8000, ground: 0x4000, parts: 0x0fff };
const meets = (member: number, others: number) => ((member << 16) | others) >>> 0;
/** How fast a printed joint stops moving by itself, 1/s. */
const JOINT_RUB = 12;
/** Fastest that a hand throws (cm/s) and spins (rad/s) a part. */
const THROW = 400, TWIRL = 20;
/** Clips: how hard a hand pulls for each cm that it is ahead of what it holds, dyn, how fast a catch snaps, cm/s, and how close two parts have to come to slip together, cm and radians. */
const PULL = 20 * DYN, SNAP = 15, AIM = { ahead: 0.25, side: 0.35, turn: 0.35 };
const PULL_LIMIT = 500 * DYN;
/** Share of a printed part that carries a typical corner or edge impact. */
const LOADED = 0.03;

export function meshVolume({ vertices: v, indices: ix }: Solid): number {
  let sum = 0;
  for (let i = 0; i < ix.length; i += 3) {
    const a = ix[i] * 3, b = ix[i + 1] * 3, c = ix[i + 2] * 3;
    sum += v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1])
      + v[a + 1] * (v[b + 2] * v[c] - v[b] * v[c + 2])
      + v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
  }
  return sum / 6;
}

/** To cm. Dense meshes are thinned: contact is checked hundreds of times a second. */
function weld(solid: Solid, detail: number): Solid {
  const size = new THREE.Box3().setFromArray(solid.vertices).getSize(new V());
  const { vertices, indices } = thin(solid, solid.indices.length > detail * 300 ? Math.max(size.x, size.y, size.z) / detail : 1e-3);
  return { vertices: vertices.map((v) => v / 10), indices };
}

/** What collides in place of a solid, cm: its thinned surface, and the corners of its hull and points to stand on. */
export type Lean = { mesh: Solid; hull: Float32Array; feet: Foot[] };
export function lean(solid: Solid, detail: number): Lean {
  const mesh = weld(solid, detail);
  if (meshVolume(mesh) < 0) for (let i = 0; i < mesh.indices.length; i += 3) mesh.indices.subarray(i, i + 2).reverse(); // inside out
  return { mesh, ...husk(mesh.vertices) };
}
/** The same, made larger or smaller. */
export const resize = ({ mesh, hull, feet }: Lean, k: number): Lean => ({ mesh: { vertices: mesh.vertices.map((v) => v * k), indices: mesh.indices },
  hull: hull.map((v) => v * k), feet: feet.map(({ at, way }) => ({ at: at.clone().multiplyScalar(k), way })) });

/** Even points over a disc, a rectangle or a sphere. */
function disc(radius: number, n = 61): THREE.Vector2[] {
  return Array.from({ length: n }, (_, i) => {
    const r = radius * Math.sqrt((i + 0.5) / n), a = i * 2.399963;
    return new THREE.Vector2(r * Math.cos(a), r * Math.sin(a));
  });
}

/** Magnetised along local Z: north on +Z. Each face carries evenly spread poles. */
function magnetPoles(part: SimPart, tesla: number, box: THREE.Box3, volume: number) {
  const M = tesla * 1e4 / (4 * Math.PI) * (part.physics.flip ? -1 : 1);
  const poles: Pole[] = [], s = part.shape, mid = box.getCenter(new V()), size = box.getSize(new V());
  let spacing: number, moment: number, area: number, half = size.z / 2;
  if (s?.kind === 'sphere') {
    const r = s.radius! / 10, n = 122, dA = 4 * Math.PI * r * r / n;
    for (let i = 0; i < n; i++) {
      const z = 1 - (2 * i + 1) / n, a = i * 2.399963, w = Math.sqrt(1 - z * z);
      poles.push({ at: new V(w * Math.cos(a) * r, w * Math.sin(a) * r, z * r), q: M * z * dA });
    }
    spacing = Math.sqrt(dA);
    moment = M * 4 / 3 * Math.PI * r ** 3;
    half = r / 2;
    area = Math.PI * r * r;
  } else {
    let face: THREE.Vector2[];
    if (s?.kind === 'cylinder') {
      const r = s.radius! / 10;
      face = disc(r);
      area = Math.PI * r * r;
    } else {
      // A magnet imported as a model is approximated by its bounding block, at its real volume.
      const k = Math.sqrt(61 / (size.x * size.y)), nx = Math.max(1, Math.min(61, Math.round(size.x * k))), ny = Math.max(1, Math.round(61 / nx));
      face = [];
      for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) face.push(new THREE.Vector2(((i + 0.5) / nx - 0.5) * size.x, ((j + 0.5) / ny - 0.5) * size.y));
      area = s ? size.x * size.y : volume / size.z;
    }
    const q = M * area / face.length;
    for (const sign of [1, -1]) for (const p of face) poles.push({ at: new V(p.x + mid.x, p.y + mid.y, mid.z + sign * half), q: sign * q });
    spacing = Math.sqrt(area / face.length);
    moment = M * area * size.z;
  }
  const q = moment / (2 * half);
  const far = [1, -1].map((sign) => ({ at: new V(mid.x, mid.y, mid.z + sign * half), q: sign * q }));
  return { poles, far, spacing, most: 2 * Math.PI * M * M * area };
}

const tmp = { a: new V(), b: new V(), q: new Q() };

/** Force on `a` and its torque about `about`, from poles `b` (both x, y, z, q in a row). Evenly charged faces
 * are only valid down to about one pole spacing, so closer pairs are evaluated at that distance: a small,
 * honest underestimate. */
function poleForce(a: Float64Array, b: Float64Array, gap: number, apart: THREE.Vector3, about: THREE.Vector3, force: THREE.Vector3, torque: THREE.Vector3) {
  let push = 0;
  for (let round = 0; gap && round < 6; round++) {
    const dx = apart.x * push, dy = apart.y * push, dz = apart.z * push;
    let near = Infinity;
    for (let i = 0; i < a.length; i += 4) {
      const x = a[i] + dx, y = a[i + 1] + dy, z = a[i + 2] + dz;
      for (let j = 0; j < b.length; j += 4) {
        const u = x - b[j], v = y - b[j + 1], w = z - b[j + 2], d = u * u + v * v + w * w;
        if (d < near) near = d;
      }
    }
    const short = gap - Math.sqrt(near);
    if (short < 0.02 * gap) break;
    push += short;
  }
  const dx = apart.x * push, dy = apart.y * push, dz = apart.z * push;
  let fx = 0, fy = 0, fz = 0, tx = 0, ty = 0, tz = 0;
  for (let i = 0; i < a.length; i += 4) {
    const x = a[i] + dx, y = a[i + 1] + dy, z = a[i + 2] + dz, q = a[i + 3];
    let px = 0, py = 0, pz = 0;
    for (let j = 0; j < b.length; j += 4) {
      const u = x - b[j], v = y - b[j + 1], w = z - b[j + 2], d = u * u + v * v + w * w, k = q * b[j + 3] / (d * Math.sqrt(d));
      px += u * k; py += v * k; pz += w * k;
    }
    const rx = a[i] - about.x, ry = a[i + 1] - about.y, rz = a[i + 2] - about.z;
    fx += px; fy += py; fz += pz;
    tx += ry * pz - rz * py; ty += rz * px - rx * pz; tz += rx * py - ry * px;
  }
  force.set(fx, fy, fz); torque.set(tx, ty, tz);
}

export class Sim {
  readonly world: RAPIER.World;
  private parts = new Map<string, Part>();
  private bodies: Body[] = [];
  private magnets: Part[] = [];
  private irons: Part[] = [];
  private owner = new Map<number, Part>();
  readonly dt: number;
  time = 0;
  private holds = new Map<string, Hold>();
  private tips = new Map<string, { at: THREE.Vector3; was: THREE.Vector3; speed: THREE.Vector3 }>();
  private palms = new Map<string, { rb: RAPIER.RigidBody; c: RAPIER.Collider; mass: number; /** its middle, and from there to one end */ to: THREE.Vector3; half: THREE.Vector3; /** where the hand is by now on its way there, its speed, cm/s, when it was seen and when it arrives */ way: THREE.Vector3; v: THREE.Vector3; seen: number; due: number; full: number; /** 0: passes through everything */ r: number; from: number; /** something is in reach */ on: boolean }[]>();
  /** how many times slower than real life this runs, for want of computing power */
  slow = 1;
  private look = 0;
  private boxes = new WeakMap<Part, THREE.Box3>();
  /** When a hand last let go, and whether it threw. */
  private freed = new Map<string, { time: number; thrown: boolean }>();
  /** hands that just let go of a gear: opening over it must not brake it */
  private leaving = new Set<string>();
  /** magnet forces between parts that have not moved against each other */
  private still = new Map<string, { rel: number[]; force: THREE.Vector3; torque: THREE.Vector3 }>();
  private cones: Cone[] = [];
  private catches: Catch[] = [];
  private across: { a: Body; b: Body; ina: THREE.Vector3; inb: THREE.Vector3; joint?: RAPIER.ImpulseJoint }[] = [];
  private ground: RAPIER.Collider;
  /** things made of several pieces come apart when hit harder than they should take */
  fragile = false;
  /** hardest knock since it was last read, J */
  knock: { id: string; joules: number } | null = null;
  /** force the user's hand applies right now, newtons */
  handN = 0;
  private test: { part: Part; dir: THREE.Vector3; force: number; from: THREE.Vector3; t: number } | null = null;
  pulled: PullResult | null = null;
  /** pairs that already overlapped at the start */
  readonly overlaps: [string, string][] = [];

  /** `rate`: steps a second while there are magnets. `detail`: how many times the smallest feature that
   * collisions see in a dense mesh fits its size. Lower both for a slow device. */
  constructor(private R: Rapier, parts: SimPart[], private floorMm: number, rate = 480, private detail = 80, links: Link[] = [], snaps: Snap[] = []) {
    this.world = new R.World({ x: 0, y: 0, z: -EARTH });
    const ids = new Map(parts.map((p) => [p.id, p]));
    this.dt = parts.some((p) => MATERIALS[p.physics.material]?.magnet) ? 1 / rate : 1 / Math.min(rate, 240);
    this.world.timestep = this.dt;
    const solver = this.world.integrationParameters;
    solver.numSolverIterations = 12;
    // A firm hand on one end of a light chain: its joints only keep their limits when solved thoroughly.
    if (links.length || snaps.length) solver.numInternalPgsIterations = 4;
    // A small magnet is pressed on with hundreds of times its weight: contacts must be stiff and seen early.
    solver.normalizedPredictionDistance = 0.02;
    solver.contact_natural_frequency = 0.25 / this.dt;
    this.ground = this.world.createCollider(R.ColliderDesc.cuboid(1e4, 1e4, 50)
      .setTranslation(0, 0, floorMm / 10 - 50).setFriction(0.45).setRestitution(0.5).setCollisionGroups(meets(GROUPS.floor, 0xffff)));

    // Glued parts share one rigid body.
    const root = new Map(parts.map((p) => [p.id, p.id]));
    const find = (id: string): string => { while (root.get(id) !== id) id = root.get(id)!; return id; };
    for (const p of parts) if (p.physics.glued_to && ids.has(p.physics.glued_to)) root.set(find(p.id), find(p.physics.glued_to));
    const groups = new Map<string, SimPart[]>();
    for (const p of parts) groups.set(find(p.id), [...(groups.get(find(p.id)) || []), p]);
    for (const [id, group] of groups) this.addBody(ids.get(id)!, group);
    this.link(links);
    for (const { a, b, out, bump, exit, newtons } of snaps) {
      const p = this.parts.get(a)?.body, q = this.parts.get(b)?.body;
      if (!p || !q || p === q) continue;
      const c: Catch = { a: p, b: q, mate: p.start.clone().invert().multiply(q.start), out: out.clone(), bump: bump / 10, exit: exit / 10, most: newtons * DYN, off: new V(), turn: new Q(), shy: false };
      this.catches.push(c);
      this.join(c, 0);
    }
    this.rechain();
    this.world.step();   // fills contacts; every body is put back below
    this.giveWay();
    for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
      const a = this.parts.get(parts[i].id)!, b = this.parts.get(parts[j].id)!;
      if (a.body !== b.body && this.depth(a, b) > 0.03) this.overlaps.push([a.id, b.id]);
    }
    this.reset();
  }

  /** Joints. Parts joined to each other run in their own clearance, so they do not also collide. */
  private link(links: Link[]): void {
    const { R, world } = this;
    for (const l of links) {
      const p = this.parts.get(l.a), q = this.parts.get(l.b);
      if (!p || !q || p.body === q.body) continue;
      const world0 = new THREE.Matrix4().compose(p.position.clone().divideScalar(10), p.quaternion, new V(1, 1, 1));
      const spot = (b: Body) => l.at.clone().divideScalar(10).applyMatrix4(world0).applyMatrix4(b.start.clone().invert());
      const way = (b: Body) => l.axis.clone().transformDirection(world0).transformDirection(b.start.clone().invert());
      const a = p.body, b = q.body, axis = way(a);
      const joint = l.kind === 'ball' ? R.JointData.spherical(spot(a), spot(b)) : l.kind === 'slide' ? R.JointData.prismatic(spot(a), spot(b), axis) : R.JointData.revolute(spot(a), spot(b), axis);
      const made = world.createImpulseJoint(joint, a.rb, b.rb, true);
      if (l.across) {
        made.setContactsEnabled(false);
        this.across.push({ a, b, ina: spot(a), inb: spot(b), joint: made });
        continue;
      }
      if (l.kind !== 'ball') {
        const unit = made as RAPIER.UnitImpulseJoint;
        // Set on the joint itself: the engine ignores the limits of a hinge's description.
        if (l.limits) unit.setLimits(...l.limits.map((v) => (l.kind === 'slide' ? v / 10 : v)) as [number, number]);
        unit.configureMotorVelocity(0, JOINT_RUB);
      }
      if (l.kind === 'ball' && l.limits) this.cones.push({ a, b, ina: axis, inb: way(b), most: l.limits[1] });
      const chain = [...new Set([...(a.chain || [a]), ...(b.chain || [b])])];
      for (const c of chain) c.chain = c.own = chain;
    }
    const chains = [...new Set(this.bodies.flatMap((b) => (b.chain ? [b.chain] : [])))];
    chains.forEach((chain, i) => {
      const bit = 1 << Math.min(i, 11);
      for (const b of chain) {
        b.rb.setAngularDamping(3);      // printed joints rub
        for (const p of b.parts) for (const c of p.colliders) c.setCollisionGroups(meets(bit, c.collisionGroups() & 0xffff & ~bit));
      }
    });
  }

  /** Who a hand carries along when it takes one: joints, and clips while they hold. */
  private rechain(): void {
    if (!this.catches.length && !this.across.length) return;
    for (const b of this.bodies) b.chain = b.own;
    for (const { a, b } of [...this.catches, ...this.across].filter((c) => c.joint)) {
      const chain = [...new Set([...(a.chain || [a]), ...(b.chain || [b])])];
      for (const c of chain) c.chain = chain;
    }
    for (const b of this.bodies) if (b.chain) this.brace(b); else b.hand = 1;
  }

  // Clips. The two parts are rigid and their stand-ins coarse, so the catch is not left to contacts: from the moment
  // one is lined up in front of the other they are joined, and what the hands do decides how far it is in.
  private join(c: Catch, s: number): void {
    const { com } = c.b, frame = this.matrix(c.a).invert().multiply(this.matrix(c.b));
    c.s = s;
    c.to = undefined;
    c.off = com.clone().applyMatrix4(frame).sub(this.seat(c));
    c.turn = new Q().setFromRotationMatrix(frame).multiply(new Q().setFromRotationMatrix(c.mate).invert());
    if (c.joint) return;
    c.joint = this.world.createImpulseJoint(this.R.JointData.fixed(this.seat(c), new Q().setFromRotationMatrix(c.mate), com, new Q()), c.a.rb, c.b.rb, true);
    c.joint.setContactsEnabled(false);
  }
  /** A joint between two bodies turns every knock into a bounce. While a clip holds and nobody pulls, the two are one body. */
  private weld(c: Catch): void {
    const { a, b } = c, all = [...a.parts, ...b.parts];
    if (c.on || a.own || b.own || !this.bodies.includes(a) || !this.bodies.includes(b) || this.across.some((l) => l.joint && [a, b].some((x) => x === l.a || x === l.b))) return;
    if (c.joint) { this.world.removeImpulseJoint(c.joint, true); c.joint = undefined; }
    let w = c.whole;
    const into = (p: Part) => (a.parts.includes(p) ? new THREE.Matrix4() : c.mate.clone());
    if (!w) {
      const rb = this.world.createRigidBody(this.R.RigidBodyDesc.dynamic().setCcdEnabled(true).setAngularDamping(0.15).setLinearDamping(0.02));
      w = c.whole = { ...a, rb, parts: all, mass: a.mass + b.mass, force: new V(), torque: new V(), hand: 1, heavy: 1, calm: 0, was: 0, inertia: new V(), frame: new Q(), com: new V(), chain: undefined };
      c.was = all.map((p) => {
        const copy = (o: RAPIER.Collider) => {
          const at = into(p).multiply(new THREE.Matrix4().compose(new V().copy(o.translationWrtParent()!), new Q().copy(o.rotationWrtParent()!), new V(1, 1, 1))), t = new V(), q = new Q();
          at.decompose(t, q, new V());
          const n = this.world.createCollider(new this.R.ColliderDesc(o.shape).setTranslation(t.x, t.y, t.z).setRotation(q).setMass(o.mass()).setFriction(o.friction()).setRestitution(o.restitution())
            .setRestitutionCombineRule(o.restitutionCombineRule()).setCollisionGroups(o.collisionGroups()), rb);
          return n;
        };
        const extra = Array.from({ length: p.body.rb.numColliders() }, (_, i) => p.body.rb.collider(i)).filter((o) => p === p.body.parts[0] && !p.body.parts.some((x) => x.colliders.includes(o) || x.ground.includes(o)));
        const next = { body: w!, local: into(p).multiply(p.local), colliders: p.colliders.map(copy), ground: p.ground.map(copy) };
        extra.forEach(copy);
        for (const o of next.colliders) this.owner.set(o.handle, p);
        return next;
      });
      rb.recomputeMassPropertiesFromColliders();
      const i = w.inertia.copy(rb.principalInertia());
      w.frame.copy(rb.principalInertiaLocalFrame() as THREE.Quaternion);
      w.com.copy(rb.localCom());
      w.spin = Math.min(i.x, i.y, i.z);
    }
    const speed = new V().copy(a.rb.linvel()), turning = new V().copy(a.rb.angvel()), at = this.matrix(a);
    this.trade(c, w);
    w.held = a.held || b.held;
    w.rb.setEnabled(true);
    w.rb.setBodyType(w.held ? this.R.RigidBodyType.Fixed : this.R.RigidBodyType.Dynamic, true);
    this.place(w, at);
    if (!w.held) { w.rb.setLinvel(speed.add(turning.clone().cross(new V().copy(w.rb.worldCom()).sub(a.rb.worldCom()))), true); w.rb.setAngvel(turning, true); }
    for (const x of [a, b]) x.rb.setEnabled(false);
    this.bodies = [...this.bodies.filter((x) => x !== a && x !== b), w];
    w.force.set(0, 0, 0); w.torque.set(0, 0, 0);
    c.on = true;
  }
  /** Two again, joined where they were. */
  private split(c: Catch): void {
    if (!c.on) return;
    const { a, b } = c, w = c.whole!, at = this.matrix(w), speed = new V().copy(w.rb.linvel()), turning = new V().copy(w.rb.angvel()), com = new V().copy(w.rb.worldCom());
    this.trade(c, w);
    w.rb.setEnabled(false);
    for (const x of [a, b]) {
      x.rb.setEnabled(true);
      x.rb.setBodyType(x.held ? this.R.RigidBodyType.Fixed : this.R.RigidBodyType.Dynamic, true);
      this.place(x, x === a ? at : at.clone().multiply(c.mate));
      x.force.set(0, 0, 0); x.torque.set(0, 0, 0);
      if (!x.held) { x.rb.setLinvel(turning.clone().cross(new V().copy(x.rb.worldCom()).sub(com)).add(speed), true); x.rb.setAngvel(turning, true); }
    }
    this.bodies = [...this.bodies.filter((x) => x !== w), a, b];
    c.on = false;
  }
  /** What the parts are to the rest of the world changes places with what they were. The hands on them stay where they are. */
  private trade(c: Catch, w: Body): void {
    const turn = new Q().setFromRotationMatrix(c.mate), back = c.mate.clone().invert();
    w.parts.forEach((p, i) => {
      const next = c.was![i];
      c.was![i] = { body: p.body, local: p.local, colliders: p.colliders, ground: p.ground };
      if (c.b.parts.includes(p)) for (const h of this.holds.values()) if (h.part === p) {
        h.local.applyMatrix4(next.body === w ? c.mate : back);
        h.grip?.multiply(next.body === w ? turn.clone().invert() : turn);
      }
      Object.assign(p, next);
    });
  }
  private part(c: Catch): void {
    this.split(c);
    if (c.joint) this.world.removeImpulseJoint(c.joint, true);
    c.joint = c.s = undefined;
    c.shy = true;
  }
  /** Where the middle of b belongs, in the frame of a. */
  private seat(c: Catch) { return c.b.com.clone().applyMatrix4(c.mate).addScaledVector(c.out, c.s || 0); }
  /** How b lies in front of a, from where it would be clipped in: along the way out, beside it, and turned. */
  private aside(c: Catch) {
    const frame = this.matrix(c.a).invert().multiply(this.matrix(c.b)), o = c.b.com.clone().applyMatrix4(frame).sub(c.b.com.clone().applyMatrix4(c.mate)), along = o.dot(c.out);
    return { along, side: o.addScaledVector(c.out, -along).length(), turn: new Q().setFromRotationMatrix(frame).angleTo(new Q().setFromRotationMatrix(c.mate)) };
  }
  /** Which clips hold, after everything was put somewhere. */
  settle(): void {
    for (const c of this.catches) this.split(c);
    for (const c of this.catches) {
      const { along, side, turn } = this.aside(c), near = side < 0.12 && turn < 0.1;
      if (near && along > -0.12 && along < c.exit) this.join(c, along <= Math.max(0.02, c.bump * 0.6) ? 0 : Math.max(along, c.bump)); else { this.part(c); c.shy = false; }
    }
    for (const l of this.across) if (l.joint && l.ina.clone().applyMatrix4(this.matrix(l.a)).distanceTo(l.inb.clone().applyMatrix4(this.matrix(l.b))) > 1) { this.world.removeImpulseJoint(l.joint, true); l.joint = undefined; }
    for (const c of this.catches) if (c.s === 0) this.weld(c);
    this.rechain();
  }
  /** How many clips of a part hold right now. */
  clipped(id: string): number { return this.catches.filter((c) => c.s === 0 && c.a.parts.some((p) => p.id === id)).length; }
  private rests(b: Body): boolean {
    let yes = false;
    for (const p of b.parts) for (const c of [...p.colliders, ...p.ground]) if (!yes) this.world.contactPairsWith(c, (o) => { if (!yes) this.world.contactPair(c, o, (m) => { yes ||= m.numContacts() > 0; }); });
    return yes;
  }
  private clip(): void {
    const { dt } = this;
    let changed = false;
    for (const c of this.catches) {
      if ((c.a.debris || c.b.debris) && !c.on) { if (c.joint) { this.part(c); changed = true; } continue; }
      const way = c.out.clone().applyQuaternion(tmp.q.copy((c.on ? c.whole! : c.a).rb.rotation())), fixed = (b: Body) => (c.on ? b.held : b.rb.isFixed());
      const now = (b: Body) => (c.on ? this.matrix(c.whole!).multiply(b === c.b ? c.mate : new THREE.Matrix4()) : this.matrix(b));
      /** Where a hand wants its half to be. Pulled at an edge both halves only tilt, and still the hands move apart. */
      const wanted = (b: Body) => {
        const h = [...this.holds.values()].find((x) => b.parts.includes(x.part) && !x.gear);
        if (!h) return undefined;
        const turn = h.turn && h.grip ? h.turn.clone().multiply(h.grip) : new Q().copy(h.part.body.rb.rotation() as THREE.Quaternion);
        const m = new THREE.Matrix4().compose(h.to.clone().sub(h.local.clone().applyQuaternion(turn)), turn, new V(1, 1, 1));
        return c.on && b === c.b ? m.multiply(c.mate) : m;
      };
      if (this.test) {
        // Pulled harder and harder, against everything else held fast.
        const { part: { body }, dir, force } = this.test, pull = force * dir.dot(way) * (body === c.b ? 1 : body === c.a ? -1 : 0);
        if (c.joint && pull > c.most) { this.part(c); changed = true; }
        continue;
      }
      const la = wanted(c.a), lb = wanted(c.b);
      if (c.s === undefined) {
        if (la === undefined && lb === undefined) { c.shy = false; continue; }
        const { along, side, turn } = this.aside(c), there = along < c.exit + AIM.ahead && along > c.bump * 0.5 && side < AIM.side && turn < AIM.turn;
        if (along > c.exit + 2 * AIM.ahead || side > 2 * AIM.side || turn > 2 * AIM.turn) c.shy = false;
        if (!there || c.shy) continue;
        this.join(c, Math.min(along, c.exit * 0.95));      // well inside, or it would slip off again at once
        changed = true;
        continue;
      }
      // Two hands pull against each other. One pulls against what is clamped, and presses against what lies on something.
      let stretch = 0, pull = 0;
      if (la || lb) {
        const { com } = c.b, far = com.clone().applyMatrix4((la || now(c.a)).clone().invert().multiply(lb || now(c.b))).sub(com.clone().applyMatrix4(c.mate)).dot(c.out) - c.s, other = lb ? c.a : c.b;
        if (la && lb) { stretch = far; pull = far / 2; }
        else if (fixed(other) || c.s && far < -0.15 && this.rests(other)) stretch = pull = far;
      }
      pull *= PULL;
      if (c.to !== undefined) {
        // Quick, but no jolt: in one step it would throw the parts into the air.
        c.s += THREE.MathUtils.clamp(c.to - c.s, -SNAP * dt, SNAP * dt);
        if (c.s === c.to) c.to = undefined;
      } else if (c.s === 0) {
        if (pull > c.most) {
          if (c.on) { this.split(c); this.join(c, 0); }
          c.to = Math.max(c.bump, 0.01);
          changed = true;
        } else if (!c.on) { this.weld(c); changed ||= !!c.on; }
        if (c.on) continue;
      } else if (la === undefined && lb === undefined) {
        // Let go of half way: it closes, or falls off.
        if (c.s < c.exit / 2) c.to = 0; else { this.part(c); changed = true; continue; }
      } else {
        c.s += Math.sign(stretch) * Math.min(Math.max(0, Math.abs(stretch) - 0.08) * 0.35, 40 * dt);
        if (c.s <= c.bump) { c.s = c.bump; if (stretch < 0 && pull < -0.4 * c.most) c.to = 0; }
        if (c.s >= c.exit) { this.part(c); changed = true; continue; }
      }
      c.off.multiplyScalar(Math.exp(-dt / 0.05));
      c.turn.slerp(new Q(), 1 - Math.exp(-dt / 0.05));
      c.joint!.setAnchor1(this.seat(c).add(c.off));
      c.joint!.setFrameX1(c.turn.clone().multiply(new Q().setFromRotationMatrix(c.mate)));
      if (stretch) { c.a.rb.wakeUp(); c.b.rb.wakeUp(); }
    }
    if (changed) this.rechain();
  }

  private addBody(origin: SimPart, group: SimPart[]): void {
    const { R, world } = this;
    const start = new THREE.Matrix4().compose(origin.position.clone().divideScalar(10), origin.quaternion, new V(1, 1, 1));
    const held = group.some((p) => p.physics.held), inverse = start.clone().invert();
    const rb = world.createRigidBody((held ? R.RigidBodyDesc.fixed() : R.RigidBodyDesc.dynamic()).setCcdEnabled(true).setAngularDamping(0.15).setLinearDamping(0.02));
    const body: Body = { rb, parts: [], held, start, mass: 0, force: new V(), torque: new V(), spin: 0,
      hand: 1, heavy: 1, calm: 0, was: 0, inertia: new V(), frame: new Q(), com: new V() };
    this.bodies.push(body);
    if (group.some((p) => MATERIALS[p.physics.material]?.magnet)) rb.setSoftCcdPrediction(0.5);
    for (const p of group) {
      const mat = MATERIALS[p.physics.material] || MATERIALS.pla;
      const local = inverse.clone().multiply(new THREE.Matrix4().compose(p.position.clone().divideScalar(10), p.quaternion, new V(1, 1, 1)));
      const at = new V(), turn = new Q();
      local.decompose(at, turn, new V());
      const colliders: RAPIER.Collider[] = [], ground: RAPIER.Collider[] = [], rests: RAPIER.Collider[] = [], volumes: number[] = [];
      const place = (desc: RAPIER.ColliderDesc) => {
        const c = world.createCollider(desc.setFriction(mat.friction).setRestitution(mat.bounce)
          .setRestitutionCombineRule(mat.magnet ? R.CoefficientCombineRule.Min : R.CoefficientCombineRule.Average)
          .setCollisionGroups(meets(GROUPS.parts, 0xffff)).setTranslation(at.x, at.y, at.z).setRotation(turn), rb);
        colliders.push(c);
        return c;
      };
      const s = p.shape;
      if (s?.kind === 'sphere') place(R.ColliderDesc.ball(s.radius! / 10));
      else if (s?.kind === 'cylinder') {
        // The engine's cylinder runs along Y; ours runs along Z.
        const c = place(R.ColliderDesc.cylinder(s.height! / 20, s.radius! / 10));
        const q = turn.clone().multiply(new Q().setFromAxisAngle(new V(1, 0, 0), Math.PI / 2));
        c.setRotationWrtParent(q);
      } else if (s) place(R.ColliderDesc.cuboid(s.size![0] / 20, s.size![1] / 20, s.size![2] / 20));
      if (s && p.roof) {
        const [w, l] = s.size || [s.radius! * 1.4, s.radius! * 1.4], h = p.roof / 20;
        place(R.ColliderDesc.cuboid(w / 20, l / 20, h)).setTranslationWrtParent(new V(0, 0, -(s.size?.[2] ?? s.height!) / 20 - h).applyQuaternion(turn).add(at));
      }
      if (s) volumes.push(...colliders.map((c) => c.volume()));
      else if (p.shell ?? p.solids.some(open)) {
        const fill = (points: Float32Array) => R.ColliderDesc.convexHull(points.map((n) => n / 10)), fine = columns(p.solids);
        for (const points of fine) {
          const desc = fill(points);
          if (desc) volumes.push(place(desc).volume());
        }
        // Touching many of these columns at once takes too long: a hand, as thick as several, meets wider ones, and flat
        // ground the hull around them all.
        const around = fine.length > 30 && fill(Float32Array.from(fine.flatMap((points) => [...points])));
        if (around) {
          for (const c of colliders) c.setCollisionGroups(meets(GROUPS.parts, GROUPS.parts));
          const hull = place(around.setMass(0));
          colliders.pop();
          hull.setCollisionGroups(meets(GROUPS.ground, GROUPS.floor));
          ground.push(hull);
          for (const points of columns(p.solids, 5)) {
            const desc = fill(points);
            if (desc) { place(desc.setMass(0)).setCollisionGroups(meets(GROUPS.parts, HAND)); colliders.pop(); }
          }
        }
      } else for (const [i, raw] of p.solids.entries()) {
        // A gear only ever meets its own neighbours: outside it is a plain disc.
        const gear = p.train?.members.find((m) => m.index === i);
        if (gear) {
          const c = place(R.ColliderDesc.cylinder(gear.half / 10, gear.radius / 10)), mid = tmp.a.copy(gear.center).divideScalar(10);
          c.setTranslationWrtParent(mid.applyQuaternion(turn).add(at));
          c.setRotationWrtParent(turn.clone().multiply(new Q().setFromUnitVectors(new V(0, 1, 0), p.train!.axis)));
          c.setCollisionGroups(meets(GROUPS.parts, 0xffff & ~HAND));      // fingers drive gears by `touch`
          volumes.push(Math.abs(meshVolume(raw)) / 1000);
          continue;
        }
        const { mesh, hull: corners, feet } = p.lean?.[i] || lean(raw, this.detail), real = Math.abs(meshVolume(mesh));
        const desc = R.ColliderDesc.convexHull(corners);
        if (!desc) continue;
        const hull = place(desc), full = hull.volume(), stand: RAPIER.Collider[] = [];
        for (const { at: corner, way } of feet) {
          const c = place(R.ColliderDesc.ball(0.03));
          colliders.pop();
          c.setTranslationWrtParent(corner.clone().addScaledVector(way, 0.03).applyQuaternion(turn).add(at));
          c.setMass(0);
          stand.push(c);
        }
        // Pockets and holes matter for a fit, so anything hollow keeps its real surface.
        if (real > 0.02 * full && real < 0.97 * full && mesh.indices.length) {
          colliders.pop();
          hull.setMass(0);
          for (const c of [hull, ...stand]) c.setCollisionGroups(meets(GROUPS.ground, GROUPS.floor));
          ground.push(hull, ...stand);
          place(R.ColliderDesc.trimesh(mesh.vertices, mesh.indices, R.TriMeshFlags.FIX_INTERNAL_EDGES)).setCollisionGroups(meets(GROUPS.parts, GROUPS.parts | HAND));
          volumes.push(real);
        } else {
          volumes.push(full);
          rests.push(...stand);
        }
      }
      const volume = volumes.reduce((x, y) => x + y, 0), mass = Math.max(0.01, p.grams ?? volume * mat.density);
      colliders.forEach((c, i) => c.setMass(mass * volumes[i] / volume));
      colliders.push(...rests);
      const box = new THREE.Box3();
      for (const m of p.solids) box.union(new THREE.Box3().setFromArray(m.vertices));
      box.min.divideScalar(10); box.max.divideScalar(10);
      const yields = mat.strength && mat.stiffness
        // Energy per cm³ a material takes before lasting damage (modulus of resilience); MPa = J/cm³.
        ? mat.strength ** 2 / (2 * mat.stiffness) * (mass / mat.density) * LOADED : null;
      const part: Part = { ...p, body, mat, colliders, ground, mass, local, center: box.getCenter(new V()), radius: box.getSize(new V()).length() / 2,
        poles: [], far: [], spacing: 0, most: 0, ...(mat.magnet ? magnetPoles(p, mat.magnet, box, volume) : {}), pull: new V(), hit: 0, limit: yields };
      if (mat.magnet) this.magnets.push(part);
      if (mat.iron) this.irons.push(part);
      for (const c of colliders) this.owner.set(c.handle, part);
      body.mass += mass;
      body.parts.push(part);
      this.parts.set(p.id, part);
    }
    this.place(body, start);
    rb.recomputeMassPropertiesFromColliders();
    const inertia = body.inertia.copy(rb.principalInertia()), frame = rb.principalInertiaLocalFrame();
    body.frame.set(frame.x, frame.y, frame.z, frame.w);
    body.com.copy(rb.localCom());
    body.spin = Math.min(inertia.x, inertia.y, inertia.z);
    const geared = group.find((p) => p.train);
    if (geared) {
      const t = geared.train!, local = this.parts.get(geared.id)!.local, cm = (v: THREE.Vector3) => v.clone().divideScalar(10).applyMatrix4(local);
      body.gears = { center: cm(t.center), axis: t.axis.clone().transformDirection(local), angle: 0, speed: 0,
        members: t.members.map((m) => ({ ...m, center: cm(m.center), radius: m.radius / 10, half: m.half / 10 })) };
    }
  }

  /** A magnet can press a 10 g part with hundreds of newtons, more than any step can follow. While that
   * lasts the part gets extra inertia but keeps its weight: forces, holds and balance stay true and only
   * the final snap is slower than in life. */
  private steady(b: Body): void {
    const heavy = Math.max(b.hand, b.force.length() * this.dt / (b.mass * 1.5), b.torque.length() * this.dt / (b.spin * 1.5));
    if (Math.abs(heavy - b.heavy) < 0.02 * b.heavy) return;
    b.heavy = heavy;
    b.rb.setAdditionalMassProperties(b.mass * (heavy - 1), b.com, b.inertia.clone().multiplyScalar(heavy - 1), b.frame, true);
    b.rb.setGravityScale(1 / heavy, true);
  }

  /** Clips and nubs of a print flex a little. Pieces of a shell that start less than 2 mm inside a neighbour
   * step back that far, so a part drawn in its seat stays there instead of being thrown out. */
  private giveWay(): void {
    for (let round = 0; round < 4; round++) {
      let any = false;
      for (const p of this.parts.values()) if (!p.shape && (p.shell ?? p.solids.some(open))) for (const c of p.colliders) {
        const back = new V();
        this.world.contactPairsWith(c, (o) => {
          const other = this.owner.get(o.handle);
          if (!other || other.body === p.body) return;
          this.world.contactPair(c, o, (m, flipped) => {
            let deep = 0;
            for (let i = 0; i < m.numContacts(); i++) deep = Math.max(deep, -m.contactDist(i));
            if (deep < 0.002 || deep > 0.2) return;
            const n = tmp.a.copy(m.normal()).multiplyScalar(flipped ? 1 : -1), more = deep - back.dot(n);
            if (more > 0) back.addScaledVector(n, more);
          });
        });
        if (back.lengthSq() < 1e-6 || back.length() > 0.3) continue;
        const at = c.translationWrtParent()!, turn = new Q().copy(p.body.rb.rotation()).invert();
        c.setTranslationWrtParent(back.applyQuaternion(turn).add(tmp.b.copy(at)));
        any = true;
      }
      if (!any) break;
      for (const b of this.bodies) this.place(b, b.start);
      this.world.step();
    }
  }

  private depth(a: Part, b: Part): number {
    let deep = 0;
    for (const x of a.colliders) for (const y of b.colliders) {
      this.world.contactPair(x, y, (m) => { for (let i = 0; i < m.numContacts(); i++) deep = Math.max(deep, -m.contactDist(i)); });
    }
    return deep;
  }

  private place(body: Body, m: THREE.Matrix4): void {
    const p = new V(), q = new Q();
    m.decompose(p, q, new V());
    body.rb.setTranslation(p, true);
    body.rb.setRotation(q, true);
    if (!body.rb.isFixed()) {
      body.rb.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
  }

  private matrix(body: Body): THREE.Matrix4 {
    const p = body.rb.translation(), q = body.rb.rotation();
    return new THREE.Matrix4().compose(new V(p.x, p.y, p.z), new Q(q.x, q.y, q.z, q.w), new V(1, 1, 1));
  }

  /** Fix a part where it is, or let it go. */
  /** Hold it where it is. With `gear`, its gears stand still too. */
  clamp(id: string, on: boolean, gear = false): void {
    const b = this.parts.get(id)?.body;
    if (!b || this.test || b.debris) return;
    if (b.gears) b.gears.locked = on && gear;
    for (const [hand, h] of this.holds) if (h.part.body === b) this.release(hand);
    const c = this.catches.find((x) => x.on && x.whole === b), part = this.parts.get(id)!;
    if (c) {
      (c.a.parts.includes(part) ? c.a : c.b).held = on;
      on = c.a.held || c.b.held;
    }
    b.held = on;
    b.rb.setBodyType(on ? this.R.RigidBodyType.Fixed : this.R.RigidBodyType.Dynamic, true);
    for (const o of this.bodies) o.rb.wakeUp();
  }
  /** Move the ground. What lies on it is carried along when it rises. */
  level(mm: number): void {
    const up = (mm - this.floorMm) / 10;
    this.floorMm = mm;
    this.ground.setTranslation({ x: 0, y: 0, z: mm / 10 - 50 });
    for (const rb of this.bodies.flatMap((b) => [b.rb, ...(b.debris || [])])) {
      const p = rb.translation();
      if (up > 0 && !rb.isFixed()) rb.setTranslation({ x: p.x, y: p.y, z: p.z + up }, true);
      rb.wakeUp();
    }
  }
  /** The pieces of a part go their own ways. They meet the ground and everything else, but not each other:
   * they start inside one another. */
  private shatter(part: Part): void {
    for (const c of this.catches) if (c.on && c.whole === part.body) this.part(c);
    const { R, world } = this, b = part.body;
    if (part.solids.length < 2 || b.parts.length > 1 || b.gears || b.chain || b.debris || b.held || [...this.holds.values()].some((h) => h.part === part)) return;
    const at = new V(), turn = new Q(), speed = new V().copy(b.rb.linvel()), swing = new V().copy(b.rb.angvel()), com = new V().copy(b.rb.worldCom());
    this.matrix(b).multiply(part.local).decompose(at, turn, new V());
    const volume = part.solids.map((s) => Math.abs(meshVolume(s))), all = volume.reduce((x, y) => x + y, 0) || 1, burst = 0.1 * Math.max(speed.length(), 200);
    b.debris = part.solids.flatMap((s, i) => {
      const desc = R.ColliderDesc.convexHull(part.lean?.[i].hull || lean(s, this.detail).hull);
      if (!desc) return [];
      const rb = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(at.x, at.y, at.z).setRotation(turn).setAngularDamping(8).setLinearDamping(3).setCcdEnabled(true));
      world.createCollider(desc.setMass(Math.max(0.05, part.mass * volume[i] / all)).setFriction(part.mat.friction).setRestitution(part.mat.bounce).setCollisionGroups(meets(0x2000, 0xffff & ~0x2000)), rb);
      const out = new V().copy(rb.worldCom()).sub(com), way = out.clone().setZ(Math.abs(out.z)).normalize();
      rb.setLinvel(speed.clone().multiplyScalar(0.5).add(swing.clone().cross(out)).addScaledVector(way, burst), true);
      rb.setAngvel(swing.clone().add(new V(way.y, -way.x, 0).multiplyScalar(3)), true);
      return [rb];
    });
    // A piece without any volume has no hull and stays with the first.
    b.rb.setLinvel({ x: 0, y: 0, z: 0 }, false);
    b.rb.setAngvel({ x: 0, y: 0, z: 0 }, false);
    b.rb.setEnabled(false);
  }
  /** Where the pieces of a part that came apart are, in its own frame (mm). */
  pieces(id: string): THREE.Matrix4[] | null {
    const p = this.parts.get(id), debris = p?.body.debris;
    if (!p || !debris?.length) return null;
    const inverse = this.matrix(p.body).multiply(p.local).invert();
    return p.solids.map((_, i) => {
      const rb = debris[Math.min(i, debris.length - 1)], m = inverse.clone().multiply(new THREE.Matrix4().compose(new V().copy(rb.translation()), new Q().copy(rb.rotation()), new V(1, 1, 1)));
      return m.setPosition(tmp.a.setFromMatrixPosition(m).multiplyScalar(10));
    });
  }

  /** Put a part somewhere, at rest (mm). */
  put(id: string, position: THREE.Vector3, quaternion: THREE.Quaternion): void {
    for (const c of this.catches) this.split(c);
    const p = this.parts.get(id);
    if (p && !p.body.held) this.place(p.body, new THREE.Matrix4().compose(position.clone().divideScalar(10), quaternion, new V(1, 1, 1)).multiply(p.local.clone().invert()));
  }
  private moving = new Map<Body, { to: THREE.Matrix4; speed: THREE.Vector3; swing: THREE.Vector3; push: THREE.Vector3; twist: THREE.Vector3 }>();
  /** Take something that is held to another place, by hand: it pushes and carries what it touches on the way. */
  carry(id: string, position: THREE.Vector3, quaternion: THREE.Quaternion): void {
    const p = this.parts.get(id), b = p?.body;
    if (!p || !b?.held) return;
    const to = new THREE.Matrix4().compose(position.clone().divideScalar(10), quaternion, new V(1, 1, 1)).multiply(p.local.clone().invert());
    if (!this.clinging) this.findClinging();
    b.start = to;      // a restart leaves it there
    // From far away, as after a drop test, it comes at once.
    if (tmp.a.setFromMatrixPosition(this.matrix(b)).distanceTo(tmp.b.setFromMatrixPosition(to)) > 300) { this.moving.delete(b); this.place(b, to); }
    else {
      const on = this.moving.get(b);
      if (on) on.to = to; else { this.moving.set(b, { to, speed: new V(), swing: new V(), push: new V(), twist: new V() }); b.rb.setBodyType(this.R.RigidBodyType.KinematicPositionBased, true); }
    }
    for (const o of this.bodies) if (o !== b) o.rb.wakeUp();
  }
  /** It has weight in the hand: it speeds up and slows down no faster than what clings to it can follow. */
  private carryOn(): void {
    const at = new V(), q = new Q(), goal = new V(), turn = new Q(), by = new Q(), { dt } = this;
    const steer = (speed: THREE.Vector3, way: THREE.Vector3, gain: number, most: number) => {
      const far = way.length(), want = way.multiplyScalar(far ? Math.min(most, 0.8 * Math.sqrt(2 * gain * far), far / dt) / far : 0).sub(speed), change = want.length();
      speed.addScaledVector(want, change > gain * dt ? gain * dt / change : 1);
      return far;
    };
    for (const [b, m] of this.moving) {
      m.to.decompose(goal, turn, new V());
      at.copy(b.rb.translation()); q.copy(b.rb.rotation());
      by.copy(turn).multiply(tmp.q.copy(q).invert());
      if (by.w < 0) by.set(-by.x, -by.y, -by.z, -by.w);
      const angle = 2 * Math.acos(Math.min(1, by.w)), spin = tmp.b.set(by.x, by.y, by.z);
      if (angle > 1e-6) spin.normalize().multiplyScalar(angle); else spin.set(0, 0, 0);
      m.push.copy(m.speed); m.twist.copy(m.swing);
      const far = steer(m.speed, tmp.a.copy(goal).sub(at), 200, 100);
      steer(m.swing, spin, 15, 4);
      m.push.sub(m.speed).divideScalar(-dt); m.twist.sub(m.swing).divideScalar(-dt);
      const there = far < 1e-3 && angle < 1e-3 && m.speed.length() < 1 && m.swing.length() < 0.1;
      if (there) { this.place(b, m.to); b.rb.setBodyType(this.R.RigidBodyType.Fixed, true); this.moving.delete(b); continue; }
      const w = m.swing.length() * dt;
      b.rb.setNextKinematicTranslation(at.addScaledVector(m.speed, dt));
      b.rb.setNextKinematicRotation(w > 1e-9 ? q.premultiply(by.setFromAxisAngle(tmp.a.copy(m.swing).normalize(), w)) : q);
      for (const o of this.bodies) if (o !== b && o.rb.isSleeping()) o.rb.wakeUp();
    }
  }
  /** The extra inertia of `steady` goes along with the plate it clings to: only the real weight has to be dragged. */
  private carryAlong(): void {
    for (const [b, m] of this.moving) for (const o of this.bodies) {
      if (o.heavy <= 1 || !o.rb.isDynamic() || !this.meets(o, b)) continue;
      const r = new V().copy(o.rb.worldCom()).sub(tmp.a.copy(b.rb.translation())), extra = o.heavy - 1;
      const a = m.twist.clone().cross(r).add(m.push).add(m.swing.clone().cross(m.swing.clone().cross(r)));
      o.force.addScaledVector(a, o.mass * extra);
      const turn = new Q().copy(o.rb.rotation()).multiply(o.frame), back = turn.clone().invert();
      o.torque.add(m.twist.clone().applyQuaternion(back).multiply(o.inertia).multiplyScalar(extra).applyQuaternion(turn));
    }
  }
  private meets(a: Body, b: Body): boolean {
    let met = false;
    for (let i = 0; i < a.rb.numColliders() && !met; i++) for (let k = 0; k < b.rb.numColliders() && !met; k++)
      this.world.contactPair(a.rb.collider(i), b.rb.collider(k), (c) => { met ||= c.numContacts() > 0; });
    return met;
  }
  /** What hangs on something held, the steel, soon after the start: a restart puts it back there, wherever that was carried. */
  private clinging?: { to: Body; first: THREE.Matrix4; bodies: Body[] }[];
  private findClinging(): void {
    const taken = new Set<Body>();
    this.clinging = this.bodies.filter((b) => b.held).map((to) => {
      const bodies: Body[] = [], find = (at: Body) => { for (const b of this.bodies) if (b.rb.isDynamic() && !taken.has(b) && (at.chain?.includes(b) || this.meets(at, b))) { taken.add(b); bodies.push(b); find(b); } };
      if (this.magnets.length) find(to);
      return { to, first: to.start.clone(), bodies };
    });
  }

  /** Out of the way until the next reset. */
  banish(id: string): void {
    const b = this.parts.get(id)?.body;
    if (b) this.place(b, new THREE.Matrix4().makeTranslation(0, 0, 1000).multiply(b.start));
  }

  /** Back to the assembly as designed, optionally lifted for a drop. */
  reset(liftMm = 0): void {
    for (const c of this.catches) this.split(c);
    for (const b of this.moving.keys()) b.rb.setBodyType(this.R.RigidBodyType.Fixed, true);
    this.moving.clear();
    this.stopPull();
    this.holds.clear();
    for (const hand of [...this.palms.keys()]) this.hand(hand, null);
    this.tips.clear();
    this.leaving.clear();
    this.freed.clear();
    this.pulled = null;
    this.handN = 0;
    this.knock = null;
    this.time = 0;
    for (const b of this.bodies) {
      if (b.debris) { for (const rb of b.debris) this.world.removeRigidBody(rb); b.debris = undefined; b.rb.setEnabled(true); }
      if (b.gears) b.gears.angle = b.gears.speed = 0;
      if (!b.held && b.rb.isFixed()) b.rb.setBodyType(this.R.RigidBodyType.Dynamic, true);
      const on = !liftMm && this.clinging?.find((c) => c.bodies.some((x) => x === b || this.catches.some((k) => k.whole === x && (k.a === b || k.b === b))));
      this.place(b, b.held ? b.start : on ? on.to.start.clone().multiply(on.first.clone().invert()).multiply(b.start)
        : new THREE.Matrix4().makeTranslation(0, 0, liftMm / 10).multiply(b.start));
      b.rb.resetForces(true); b.rb.resetTorques(true);
      for (const p of b.parts) { p.hit = 0; p.pull.set(0, 0, 0); }
    }
    if (this.catches.length || this.across.length) this.settle();
  }

  /** `g` in units of Earth gravity; `tilt` leans the floor and everything on it towards +X. */
  gravity(g: number, tilt: number): void {
    const a = THREE.MathUtils.degToRad(tilt);
    this.world.gravity = { x: EARTH * g * Math.sin(a), y: 0, z: -EARTH * g * Math.cos(a) };
    for (const b of this.bodies) b.rb.wakeUp();
  }

  /** Part pose in scene millimetres. */
  pose(id: string, position: THREE.Vector3, quaternion: THREE.Quaternion): void {
    const p = this.parts.get(id);
    if (!p) return;
    this.matrix(p.body).multiply(p.local).decompose(position, quaternion, new V());
    position.multiplyScalar(10);
  }

  /** The body a part has when the clips of it are open. */
  private half(p: Part): Body { const c = this.catches.find((x) => x.on && x.whole === p.body); return c ? (c.a.parts.includes(p) ? c.a : c.b) : p.body; }
  /** Take hold of a part, or of gear number `gear` inside it. `hand` tells several hands apart. */
  grab(id: string, pointMm: THREE.Vector3, hand = 'mouse', turn?: THREE.Quaternion, gear?: number): boolean {
    const part = this.parts.get(id);
    if (!part || this.test || part.body.debris || (this.half(part).held && gear === undefined)) return false;
    this.release(hand);
    const to = pointMm.clone().divideScalar(10), { body } = part, frame = this.matrix(body);
    const hold: Hold = { part, to, local: to.clone().applyMatrix4(frame.clone().invert()), turn: turn?.clone(), strength: turn ? 2e6 : 3e5, path: [{ t: this.time, at: to.clone() }] };
    if (turn) hold.grip = turn.clone().invert().multiply(new Q().copy(body.rb.rotation()));
    if (gear !== undefined && body.gears) {
      hold.local.applyMatrix4(this.gearMatrix(body.gears, gear).invert());
      body.gears.speed = 0;      // fingers closing on it stop it
      hold.gear = { member: gear, from: body.gears.angle, twist: 0, last: turn?.clone() || new Q(), swing: 0 };
    }
    this.holds.set(hand, hold);
    this.brace(body);
    return true;
  }
  pullTo(pointMm: THREE.Vector3, hand = 'mouse', turn?: THREE.Quaternion): void {
    const h = this.holds.get(hand);
    h?.to.copy(pointMm).divideScalar(10);
    if (turn) h?.turn?.copy(turn);
    if (h) {
      h.path.push({ t: this.time, at: h.to.clone() });
      while (h.path.length > 2 && h.path[1].t < this.time - 0.12) h.path.shift();
    }
  }
  release(hand = 'mouse'): void {
    const h = this.holds.get(hand);
    this.holds.delete(hand);
    if (h) {
      const [a] = h.path, b = h.path[h.path.length - 1];
      this.freed.set(hand, { time: this.time, thrown: b.t - a.t > 0.02 && b.at.distanceTo(a.at) / (b.t - a.t) > 60 * this.slow });
    }
    if (h?.gear) { h.part.body.gears!.speed = h.gear.swing; for (const k of [hand, hand + '2', hand + '3']) this.leaving.add(k); }
    if (h?.turn && !h.gear) this.letGo(h);
    if (h) this.brace(h.part.body);
    if (!this.holds.size) this.handN = 0;
  }
  /** A part leaves the hand no faster than the hand was moving. Opening fingers often make the tracking jump,
   * so the middle speed of the last moments counts, not the latest. */
  private letGo({ part: { body }, local, path }: Hold): void {
    if (body.rb.isFixed() || [...this.holds.values()].some((h) => h.part.body === body)) return;
    const speeds = path.slice(1).map((p, i) => p.at.distanceTo(path[i].at) / Math.max(p.t - path[i].t, 1 / 240)).sort((a, b) => a - b);
    const hand = Math.min(THROW, 1.3 * (speeds[speeds.length >> 1] || 0) / this.slow + 10);     // as fast as it was in real life
    const speed = new V().copy(body.rb.velocityAtPoint(local.clone().applyMatrix4(this.matrix(body)))).length(), turning = new V().copy(body.rb.angvel()).length();
    const share = Math.min(1, hand / Math.max(speed, 1e-6), TWIRL / Math.max(turning, 1e-6));
    // One factor for all that hangs together keeps the joints together.
    if (share < 1) for (const b of body.chain || [body]) {
      b.rb.setLinvel(new V().copy(b.rb.linvel()).multiplyScalar(share), true);
      b.rb.setAngvel(new V().copy(b.rb.angvel()).multiplyScalar(share), true);
    }
  }
  /** Turning a gear takes a second hand on the frame. When the user has none there, the frame holds still by itself. */
  private brace(body: Body): void {
    // A wrist carries everything that hangs from its joints.
    if (body.chain) {
      const at = new V().copy(body.rb.worldCom()), mass = body.chain.reduce((m, b) => m + b.mass, 0);
      const reach = Math.max(1, ...body.chain.map((b) => new V().copy(b.rb.worldCom()).distanceTo(at)));
      const mine = [...this.holds.values()].some((h) => h.part.body === body && h.turn);
      body.hand = mine ? Math.min(2000, body.own ? Math.max(20 * mass / body.mass, 8 * mass * reach / body.spin) : 3 * mass / body.mass) : 1;
    }
    if (body.held || this.test) return;
    const mine = [...this.holds.values()].filter((h) => h.part.body === body), alone = mine.length > 0 && mine.every((h) => h.gear);
    if (alone !== body.rb.isFixed()) body.rb.setBodyType(alone ? this.R.RigidBodyType.Fixed : this.R.RigidBodyType.Dynamic, true);
  }

  /** A fingertip that is not holding anything: brushing a gear drives it, resting on it stops it. */
  touch(hand: string, pointMm: THREE.Vector3 | null, seconds = 1 / 60): void {
    if (!pointMm) { this.tips.delete(hand); return; }
    const at = pointMm.clone().divideScalar(10), t = this.tips.get(hand);
    // A hand that jumps was lost and found again: that is no flick.
    if (!t || t.at.distanceTo(at) > 5) this.tips.set(hand, { at, was: at.clone(), speed: new V() });
    else {
      t.was.copy(t.at); t.at.copy(at);
      t.speed.copy(t.at).sub(t.was).divideScalar(Math.max(seconds, 1e-3));
    }
  }

  /** A hand is solid: it pushes, scoops, catches and carries. `bones`: both ends and the radius of each, mm, the first
   * `palm` of them in the palm; null when it holds something or is out of sight. */
  hand(hand: string, bones: ArrayLike<number> | null, palm = 0): void {
    let flesh = this.palms.get(hand);
    if (flesh && (!bones || flesh.length !== bones.length / 7)) { for (const { rb } of flesh) this.world.removeRigidBody(rb); this.palms.delete(hand); flesh = undefined; }
    if (!bones || this.test) return;
    const { R, world } = this;
    if (!flesh) {
      const last = this.freed.get(hand), just = last && this.time - last.time < 0.1 ? last : undefined;
      this.palms.set(hand, flesh = Array.from({ length: bones.length / 7 }, (_, i) => {
        const [a, b] = [0, 3].map((k) => new V(bones[i * 7 + k], bones[i * 7 + k + 1], bones[i * 7 + k + 2]).divideScalar(10)), full = bones[i * 7 + 6] / 10;
        const to = a.clone().add(b).multiplyScalar(0.5), half = b.sub(to);
        const rb = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(to.x, to.y, to.z).setGravityScale(0).lockRotations().setEnabled(false));
        const mass = PALM.mass * (1 + half.length() / full);
        const c = world.createCollider(R.ColliderDesc.capsule(Math.max(half.length(), 0.01), full).setMass(mass).setFriction(1).setRestitution(0)
          .setRestitutionCombineRule(R.CoefficientCombineRule.Min).setCollisionGroups(meets(HAND, GROUPS.parts)).setSensor(true), rb);
        // What was thrown leaves the hand first. Opening fingers do not hold back what they drop, the palm under it does.
        return { rb, c, mass, to, half, way: to.clone(), v: new V(), seen: this.time, due: 0, full, r: 0, from: just ? this.time + (just.thrown ? 0.3 : i < palm ? 0 : 0.2) : 0, on: false };
      }));
    }
    flesh.forEach((b, i) => {
      const k = i * 7, up = tmp.b.set(0, 1, 0);
      b.to.set(bones[k] + bones[k + 3], bones[k + 1] + bones[k + 4], bones[k + 2] + bones[k + 5]).divideScalar(20);
      b.half.set(bones[k + 3], bones[k + 4], bones[k + 5]).divideScalar(10).sub(b.to);
      b.rb.setRotation(tmp.q.setFromUnitVectors(up, b.half.lengthSq() > 1e-8 ? tmp.a.copy(b.half).normalize() : up), false);
      // In slow motion every hand is too quick, so it sets off and stops more softly, or it would slip away under what it carries.
      // Seen now and then: it takes as long to get there as it took to be seen again, and stops there.
      if (this.time > b.seen) { b.due = this.time + Math.min(Math.max(this.time - b.seen, this.slow > 1.3 ? 0.04 * this.slow : 0), 0.12); b.seen = this.time; }
    });
  }
  /** Only the parts of a hand that something can reach soon take part: the rest would cost most of a step. */
  private wake(): void {
    const near: { box: THREE.Box3; back: THREE.Matrix4; at: THREE.Vector3; far: number; fast: number }[] = [];
    for (const body of this.bodies) {
      if (body.debris) continue;
      const frame = this.matrix(body), fast = tmp.a.copy(body.rb.linvel()).length();
      for (const p of body.parts) {
        let box = this.boxes.get(p);
        if (!box) {
          box = new THREE.Box3().setFromCenterAndSize(p.center, new V().setScalar(p.radius * 2));
          const real = new THREE.Box3(), q = new V();
          for (const { vertices: v } of p.solids) for (let i = 0; i < v.length; i += 3) real.expandByPoint(q.set(v[i], v[i + 1], v[i + 2]).divideScalar(10));
          this.boxes.set(p, box = real.isEmpty() ? box : real);
        }
        const place = frame.clone().multiply(p.local);
        near.push({ box, at: box.getCenter(new V()).applyMatrix4(place), far: box.getSize(new V()).length() / 2, back: place.invert(), fast });
      }
    }
    for (const flesh of this.palms.values()) {
      const middle = flesh[0].to, close = near.filter((n) => n.at.distanceTo(middle) < n.far + 25 + n.fast * 0.05);
      for (const b of flesh) {
        const reach = 2.5 + b.full + b.half.length() + 0.05 * b.v.length();
        const on = close.some((n) => n.box.distanceToPoint(tmp.a.copy(b.way).applyMatrix4(n.back)) < reach + 0.05 * n.fast);
        if (on === b.on) continue;
        b.on = on;
        b.r = 0;
        b.c.setSensor(true);
        b.rb.setEnabled(on);
        if (on) { b.rb.setTranslation(b.way, true); b.rb.setLinvel(b.v, true); b.rb.resetForces(true); }
      }
    }
  }
  private moveHands(): void {
    const { dt } = this;
    if (!this.palms.size) return;
    if (this.time - this.look > 0.012 || this.time < this.look) { this.look = this.time; this.wake(); }
    for (const flesh of this.palms.values()) for (const b of flesh) {
      const left = b.v.copy(b.to).sub(b.way), long = left.length();
      if (long > 15) { b.way.copy(b.to); b.v.set(0, 0, 0); }
      else { b.v.divideScalar(Math.max(b.due - this.time, dt)).clampLength(0, PALM.speed); b.way.addScaledVector(b.v, dt); }
      if (!b.on) continue;
      const way = tmp.a.copy(b.way).sub(b.rb.translation()), far = way.length();
      // Lost and found elsewhere, or stuck behind something: it does not sweep up what lies between.
      if (far > 6) { b.rb.setTranslation(b.way, true); b.rb.setLinvel({ x: 0, y: 0, z: 0 }, true); b.rb.resetForces(true); b.c.setSensor(true); b.r = 0; continue; }
      // It moves as the hand does, and closes what is left between them gently: a hand that is held up gives way.
      way.multiplyScalar(Math.min(0.35 / dt, PALM.give / Math.max(far, 1e-6))).add(b.v);
      // As a force, not a speed: it has to press through the whole step, or nothing it squeezes would stay between two hands.
      b.rb.resetForces(true);
      b.rb.addForce(way.sub(b.rb.linvel()).multiplyScalar(b.mass / dt), true);
      if (b.r >= b.full || this.time < b.from) continue;
      // It appears at the size there is room for and swells from there, so it eases under a thing instead of kicking it.
      const at = b.rb.translation();
      let room = Infinity;
      for (const k of [-1, 0, 1]) {
        const x = { x: at.x + b.half.x * k, y: at.y + b.half.y * k, z: at.z + b.half.z * k }, near = this.world.projectPoint(x, true, undefined, meets(HAND, GROUPS.parts));
        if (near) room = Math.min(room, near.isInside ? 0 : Math.hypot(near.point.x - x.x, near.point.y - x.y, near.point.z - x.z) - 0.01);
      }
      if (!b.r && room < 0.1) continue;
      b.r = Math.min(b.full, room >= b.full ? b.full : b.r ? b.r + SWELL * dt : room);
      b.c.setRadius(b.r);
      b.c.setMass(b.mass);
      b.c.setSensor(false);
    }
  }
  /** How many bones of a hand something rests on or leans against. */
  felt(hand: string): number {
    return (this.palms.get(hand) || []).filter((b) => this.pressed(b)).length;
  }
  private pressed(b: { c: RAPIER.Collider; r: number }): boolean {
    let met = false;
    if (b.r) this.world.contactPairsWith(b.c, (o) => { if (!met) this.world.contactPair(b.c, o, (m) => { met ||= m.numContacts() > 0; }); });
    return met;
  }

  /** Where a gear is now, relative to the body it runs in (cm). */
  private gearMatrix(g: Gears, member: number): THREE.Matrix4 {
    const m = g.members[member], orbit = new Q().setFromAxisAngle(g.axis, g.angle * m.orbit), turn = new Q().setFromAxisAngle(g.axis, g.angle * m.spin);
    const at = m.center.clone().sub(g.center).applyQuaternion(orbit).add(g.center);
    return new THREE.Matrix4().compose(at.sub(m.center.clone().applyQuaternion(turn)), turn, new V(1, 1, 1));
  }
  /** Motion of gears inside a part since the start, in the part's own frame (mm); one matrix per member. */
  gears(id: string): { matrices: THREE.Matrix4[]; rpm: number } | null {
    const p = this.parts.get(id), g = p?.body.gears;
    if (!p || !g) return null;
    const inverse = p.local.clone().invert();
    return { rpm: g.speed * 60 / (2 * Math.PI), matrices: g.members.map((_, i) => {
      const m = inverse.clone().multiply(this.gearMatrix(g, i)).multiply(p.local);
      return m.setPosition(tmp.a.setFromMatrixPosition(m).multiplyScalar(10));
    }) };
  }

  private turnGears(b: Body, g: Gears): void {
    if (g.locked) { g.speed = 0; return; }
    const { dt } = this, frame = this.matrix(b), axis = g.axis.clone().transformDirection(frame);
    /** How a point fixed to a gear moves per radian of the middle gear. */
    const lever = (world: THREE.Vector3, m: Gears['members'][number]) => {
      const hub = g.center.clone().applyMatrix4(frame), c = m.center.clone().sub(g.center)
        .applyQuaternion(new Q().setFromAxisAngle(g.axis, g.angle * m.orbit)).add(g.center).applyMatrix4(frame);
      return { hub: c, along: axis.clone().cross(world.clone().sub(c)).multiplyScalar(m.spin).add(axis.clone().cross(c.clone().sub(hub)).multiplyScalar(m.orbit)) };
    };
    let driven = false;
    for (const h of this.holds.values()) {
      if (!h.gear || h.part.body !== b) continue;
      const m = g.members[h.gear.member], at = h.local.clone().applyMatrix4(this.gearMatrix(g, h.gear.member)).applyMatrix4(frame);
      const { along } = lever(at, m), pull = h.to.clone().sub(at);
      let want = along.lengthSq() > 0.04 ? pull.dot(along) / along.lengthSq() : 0;
      if (h.turn) {
        // Fingers on a knob barely travel: there the wrist says how far.
        const by = h.turn.clone().multiply(h.gear.last.invert());
        h.gear.last.copy(h.turn);
        if (by.w < 0) by.set(-by.x, -by.y, -by.z, -by.w);
        h.gear.twist += 2 * Math.atan2(tmp.b.set(by.x, by.y, by.z).dot(axis), by.w);
        const wrist = h.gear.from + h.gear.twist / m.spin - g.angle;
        if (Math.abs(g.angle + want - h.gear.from) < Math.abs(h.gear.twist / m.spin) && m.orbit === 0) want = wrist;
      }
      g.speed += (want * 3600 - g.speed * 2 * 60) * dt;
      // Fingers slow down as they open: what counts is the swing just before.
      const kept = h.gear.swing * Math.exp(-dt / 0.09);
      h.gear.swing = Math.abs(g.speed) > Math.abs(kept) ? g.speed : kept;
      driven = true;
    }
    if (!driven) {
      for (const [hand, t] of this.tips) {
        let best = 0.9, on: Gears['members'][number] | undefined;
        for (const m of g.members) {
          const { hub } = lever(t.at, m), off = t.at.clone().sub(hub), up = off.dot(axis), out = off.addScaledVector(axis, -up).length();
          const d = Math.hypot(Math.max(0, Math.abs(up) - m.half), Math.max(0, out - m.radius));
          if (d < best) { best = d; on = m; }
        }
        if (!on) { this.leaving.delete(hand); continue; }
        if (this.leaving.has(hand)) continue;
        const { along } = lever(t.at, on), l = along.length();
        if (l < 0.2) continue;
        // Friction pulls the gear towards the speed of the finger, no harder than a light touch can.
        const want = t.speed.dot(along) / (l * l);
        g.speed += THREE.MathUtils.clamp((want - g.speed) * 30, -900, 900) * dt;
      }
      g.speed *= Math.exp(-dt / SPIN_LASTS);
      g.speed -= Math.sign(g.speed) * Math.min(Math.abs(g.speed), SPIN_DRAG * dt);
    }
    g.speed = THREE.MathUtils.clamp(g.speed, -SPIN_LIMIT, SPIN_LIMIT);
    g.angle += g.speed * dt;
  }

  /** Do two parts touch right now? */
  touching(a: string, b: string): boolean {
    const p = this.parts.get(a), q = this.parts.get(b);
    let yes = false;
    if (p && q) for (const x of p.body.parts.flatMap((o) => o.colliders)) for (const y of q.body.parts.flatMap((o) => o.colliders))
      if (!yes) this.world.contactPair(x, y, (m) => { for (let i = 0; i < m.numContacts(); i++) yes ||= m.contactDist(i) < 0.02; });
    return yes;
  }

  /** Clamp everything else and pull harder and harder until the part lets go. */
  startPull(id: string, dir: THREE.Vector3): void {
    const part = this.parts.get(id);
    if (!part) return;
    this.stopPull();
    for (const hand of [...this.palms.keys()]) this.hand(hand, null);
    this.holds.clear();
    this.handN = 0;
    this.pulled = null;
    this.moving.clear();
    for (const c of this.catches) if (c.on) { this.split(c); this.join(c, 0); }
    this.rechain();
    for (const b of this.bodies) b.rb.setBodyType(b === part.body || (part.body.own?.includes(b) && !b.held) ? this.R.RigidBodyType.Dynamic : this.R.RigidBodyType.Fixed, true);
    this.test = { part, dir: dir.clone().normalize(), force: 0, from: new V().copy(part.body.rb.translation()), t: 0 };
  }
  get pulling(): number | null { return this.test ? this.test.force / DYN : null; }
  private stopPull(): void {
    if (!this.test) return;
    this.test = null;
    this.moving.clear();
    for (const b of this.bodies) b.rb.setBodyType(b.held ? this.R.RigidBodyType.Fixed : this.R.RigidBodyType.Dynamic, true);
  }

  private worldPoles(poles: Pole[], m: THREE.Matrix4): Float64Array {
    const out = new Float64Array(poles.length * 4);
    poles.forEach((p, i) => { tmp.a.copy(p.at).applyMatrix4(m).toArray(out, i * 4); out[i * 4 + 3] = p.q; });
    return out;
  }

  private magnetics(): void {
    if (!this.magnets.length) return;
    for (const p of this.parts.values()) p.pull.set(0, 0, 0);
    const spots = new Map([...this.magnets, ...this.irons].map((p) => {
      const m = this.matrix(p.body).multiply(p.local);
      return [p, { m, center: p.center.clone().applyMatrix4(m), near: null as Float64Array | null }];
    }));
    const full = (p: Part) => { const s = spots.get(p)!; return s.near ??= this.worldPoles(p.poles, s.m); };
    const force = new V(), torque = new V(), apart = new V();
    const limit = (most: number) => {
      const k = most / force.length();
      if (k < 1) { force.multiplyScalar(k); torque.multiplyScalar(k); }
    };
    /** The same pair in the same position: last time's answer, turned along. */
    const known = (a: Part, b: Part) => {
      const rel = spots.get(a)!.m.clone().invert().multiply(spots.get(b)!.m).elements, old = this.still.get(a.id + '|' + b.id);
      const turn = new Q().setFromRotationMatrix(spots.get(a)!.m);
      if (old?.rel.every((v, i) => Math.abs(v - rel[i]) < 2e-4)) {
        force.copy(old.force).applyQuaternion(turn); torque.copy(old.torque).applyQuaternion(turn);
        return true;
      }
      return () => {
        turn.invert();
        this.still.set(a.id + '|' + b.id, { rel: [...rel], force: force.clone().applyQuaternion(turn), torque: torque.clone().applyQuaternion(turn) });
      };
    };
    const apply = (p: Part, f: THREE.Vector3, t: THREE.Vector3, at: THREE.Vector3, sign: number) => {
      p.pull.addScaledVector(f, sign);
      const com = p.body.rb.worldCom();
      p.body.force.addScaledVector(f, sign);
      p.body.torque.addScaledVector(t, sign).addScaledVector(tmp.a.copy(at).sub(com).cross(f), sign);
    };
    for (let i = 0; i < this.magnets.length; i++) for (let j = i + 1; j < this.magnets.length; j++) {
      const a = this.magnets[i], b = this.magnets[j];
      if (a.body === b.body || (a.body.rb.isFixed() && b.body.rb.isFixed())) continue;
      const ca = spots.get(a)!.center, cb = spots.get(b)!.center;
      apart.copy(ca).sub(cb);
      const d = apart.length(), far = d > 2.5 * (a.radius + b.radius);
      if (d < 1e-4) continue;
      apart.divideScalar(d);
      const keep = known(a, b);
      if (keep !== true) poleForce(far ? this.worldPoles(a.far, spots.get(a)!.m) : full(a), far ? this.worldPoles(b.far, spots.get(b)!.m) : full(b),
        far ? 0 : 0.7 * Math.max(a.spacing, b.spacing), apart, ca, force, torque);
      if (keep !== true) { limit(Math.min(a.most, b.most)); keep(); }
      apply(a, force, torque, ca, 1);
      // The reaction acts along the same line, so b's torque follows from the total.
      apply(b, force, torque, ca, -1);
    }
    // Iron answers with a mirror image of the magnet behind its nearest surface.
    for (const a of this.magnets) for (const b of this.irons) {
      if (a.body === b.body || (a.body.rb.isFixed() && b.body.rb.isFixed())) continue;
      const ca = spots.get(a)!.center, keep = known(a, b);
      if (keep === true) { apply(a, force, torque, ca, 1); apply(b, force, torque, ca, -1); continue; }
      let d = Infinity;
      const on = new V();
      for (const c of b.colliders) {
        const hit = c.projectPoint(ca, false);
        if (!hit || hit.isInside) continue;
        const near = tmp.b.copy(hit.point).distanceTo(ca);
        if (near < d) { d = near; on.copy(hit.point); }
      }
      if (!(d < 8 * a.radius) || d < 1e-4) continue;
      apart.copy(ca).sub(on).divideScalar(d);
      const real = full(a);
      const image = new Float64Array(real.length);
      for (let i = 0; i < real.length; i += 4) {
        tmp.b.fromArray(real, i);
        tmp.b.addScaledVector(apart, -2 * tmp.a.copy(tmp.b).sub(on).dot(apart)).toArray(image, i);
        image[i + 3] = -real[i + 3];
      }
      poleForce(real, image, 0.7 * a.spacing, apart, ca, force, torque);
      // A small piece of iron gathers less of the field than the endless plate the mirror assumes.
      const share = b.radius ** 2 / (b.radius ** 2 + d ** 2);
      force.multiplyScalar(share); torque.multiplyScalar(share);
      limit(a.most);
      keep();
      apply(a, force, torque, ca, 1);
      apply(b, force, torque, ca, -1);
    }
  }

  /** A ball joint pushes back at the edge of its socket. */
  private swing({ a, b, ina, inb, most }: Cone): void {
    const p = ina.clone().applyQuaternion(tmp.q.copy(a.rb.rotation())), q = inb.clone().applyQuaternion(tmp.q.copy(b.rb.rotation()));
    const over = p.angleTo(q) - most;
    if (over <= 0) return;
    const way = q.cross(p).normalize(), stiff = Math.min(a.spin, b.spin) * 0.05 / (this.dt * this.dt), rate = tmp.a.copy(b.rb.angvel()).sub(tmp.b.copy(a.rb.angvel())).dot(way);
    way.multiplyScalar(Math.max(0, over * stiff - rate * Math.sqrt(stiff * Math.min(a.spin, b.spin))));
    b.torque.add(way); a.torque.sub(way);
  }

  /** Nothing goes faster than 400 length units a second, and a fall of 5 m reaches 990 cm/s. So the unit grows
   * while something is that fast; the tolerances, given in the same unit, keep their size. */
  private hurry(): void {
    const fast = this.bodies.some((b) => !b.debris && new V().copy(b.rb.linvel()).lengthSq() > 300 ** 2), unit = fast ? 2.5 : 1, solver = this.world.integrationParameters, was = solver.lengthUnit;
    if (unit === was) return;
    solver.lengthUnit = unit;
    solver.normalizedAllowedLinearError *= was / unit;
    solver.normalizedPredictionDistance *= was / unit;
  }

  step(): void {
    const { dt } = this, g = this.world.gravity;
    for (const b of this.bodies) { b.force.set(0, 0, 0); b.torque.set(0, 0, 0); }
    this.carryOn();
    this.magnetics();
    for (const b of this.bodies) if (b.rb.isDynamic() && (this.magnets.length || b.hand !== b.heavy)) this.steady(b);
    if (this.moving.size) this.carryAlong();
    for (const c of this.cones) this.swing(c);
    this.handN = 0;
    for (const { part, local, to, turn, grip, gear, strength } of this.holds.values()) {
      if (gear) continue;
      const { rb, mass: m, com } = part.body, spin = part.body.spin * part.body.hand, at = local.clone().applyMatrix4(this.matrix(part.body));
      const k = Math.min(m * 200 + strength, 0.1 * m * part.body.heavy / (dt * dt));
      const f = to.clone().sub(at).multiplyScalar(k).addScaledVector(new V().copy(turn ? rb.velocityAtPoint(at) : rb.linvel()), -1.6 * Math.sqrt(k * m * part.body.heavy));
      f.addScaledVector(new V(g.x, g.y, g.z), -m);
      this.handN += f.length() / DYN;
      part.body.force.add(f);
      const { torque } = part.body, swing = new V().copy(rb.angvel());
      if (turn && grip) {
        // A closed hand also turns the part, and can lever it off a magnet.
        const by = turn.clone().multiply(grip).multiply(new Q().copy(rb.rotation()).invert());
        if (by.w < 0) by.set(-by.x, -by.y, -by.z, -by.w);
        const angle = 2 * Math.acos(Math.min(1, by.w)), stiff = spin * Math.min(3600, 0.05 / (dt * dt));
        torque.add(at.sub(tmp.b.copy(com).applyMatrix4(this.matrix(part.body))).cross(f).multiplyScalar(0.5));
        if (angle > 1e-5) torque.addScaledVector(tmp.a.set(by.x, by.y, by.z).normalize(), angle * stiff);
        torque.addScaledVector(swing, -1.8 * Math.sqrt(stiff * spin));
      // Hold it near the grabbed point, but do not whip it around.
      } else torque.add(at.sub(rb.worldCom()).cross(f).multiplyScalar(0.3)).addScaledVector(swing, -spin * 12);
    }
    for (const b of this.bodies) if (b.gears) this.turnGears(b, b.gears);
    if (this.catches.length) this.clip();
    if (this.test) {
      const t = this.test, weight = (t.part.body.own || [t.part.body]).reduce((s, b) => s + b.mass, 0) * EARTH;
      t.t += dt;
      // Let it settle first, then ramp: gently at first, faster once the hold proves strong.
      if (t.t > 0.3) t.force += dt * Math.max(1 * DYN, weight, t.force * 0.6);
      else t.from.copy(t.part.body.rb.translation());
      t.part.body.force.addScaledVector(t.dir, t.force);
    }
    const held = new Set([...this.holds.values()].map((h) => h.part.body));
    if (this.test) held.add(this.test.part.body);
    const before = this.bodies.map((b) => b.held || b.debris ? null : new V().copy(b.rb.linvel()));
    for (const b of this.bodies) {
      if (!b.rb.isDynamic() || b.debris) continue;
      // Held fast by a magnet and lying still, a part may fall asleep like any other.
      const busy = b.force.lengthSq() > 0, moving = tmp.a.copy(b.rb.linvel()).length() + tmp.b.copy(b.rb.angvel()).length();
      const quiet = !held.has(b) && moving < 0.6 && Math.abs(b.force.length() - b.was) < 0.02 * b.was;
      b.was = b.force.length();
      b.calm = quiet ? b.calm + dt : 0;
      const wake = b.calm < 0.4;
      if (!wake && b.rb.isSleeping()) continue;
      b.rb.resetForces(false); b.rb.resetTorques(false);
      if (busy || b.torque.lengthSq() > 0) {
        b.rb.addForce(b.force, wake);
        b.rb.addTorque(b.torque, wake);
      }
    }
    this.hurry();
    this.moveHands();
    this.world.step();
    this.time += dt;
    if (!this.clinging && this.time > 0.15) this.findClinging();
    this.bodies.forEach((b, i) => {
      if (!before[i] || b.rb.isFixed() || b.rb.isSleeping()) return;
      // Whatever the known forces do not explain came from a collision.
      const kick = new V().copy(b.rb.linvel()).sub(before[i]!).addScaledVector(tmp.a.set(g.x, g.y, g.z), -dt / b.heavy).addScaledVector(b.force, -dt / (b.mass * b.heavy));
      const speed = kick.length();
      if (speed < 8) return;
      const steady = b.force.length() * dt / (b.mass * b.heavy); // a magnet pressing on its neighbour is not an impact
      const hit = 0.5 * b.mass * Math.max(0, speed - steady - EARTH * dt) ** 2 * 1e-7 / (1 + b.parts[0].mat.bounce) ** 2;
      const struck = new Set(b.parts), floor = b.parts.some((p) => [...p.colliders, ...p.ground].some((c) => { let any = false; this.world.contactPairsWith(c, () => { any = true; }); return any; }));
      if (b.chain && (!floor || b.chain.some((o) => held.has(o)))) return;      // only its own joints tugged at it
      for (const p of b.parts) for (const c of p.colliders) this.world.contactPairsWith(c, (o) => {
        const other = this.owner.get(o.handle);
        if (other) struck.add(other);
      });
      for (const p of struck) {
        // The two halves of a closed clip share a blow as one solid thing would.
        const mine = p.body === b && this.catches.some((c) => c.on && c.whole === b) ? hit * p.mass / b.mass : hit;
        p.hit = Math.max(p.hit, mine);
        if (this.fragile && p.limit !== null && mine > p.limit) this.shatter(p);
      }
      if (hit > (this.knock?.joules ?? 1e-5)) this.knock = { id: b.parts[0].id, joules: hit };
    });
    if (this.test) {
      const t = this.test, id = t.part.id, moved = tmp.a.copy(t.part.body.rb.translation()).sub(t.from).dot(t.dir);
      if (moved > 0.1 || t.force > PULL_LIMIT) {
        // Report the hold itself: lifting has to beat the part's own weight too.
        const weight = (t.part.body.own || [t.part.body]).reduce((s, b) => s + (b.held ? 0 : b.mass), 0) * -t.dir.dot(tmp.b.set(g.x, g.y, g.z));
        this.pulled = { id, newtons: Math.max(0, t.force - Math.max(0, weight)) / DYN, released: moved > 0.1 };
        this.stopPull();
      }
    }
  }

  reading(id: string): Reading | null {
    const p = this.parts.get(id);
    if (!p) return null;
    const { rb, held, start } = p.body, q = rb.rotation();
    const was = new Q().setFromRotationMatrix(start);
    return {
      grams: p.mass, held, magnetN: p.pull.length() / DYN, hitJ: p.hit,
      load: p.limit === null ? null : p.hit / p.limit,
      turned: THREE.MathUtils.radToDeg(was.angleTo(new Q(q.x, q.y, q.z, q.w))),
      moving: rb.isDynamic() && !rb.isSleeping() && new V().copy(rb.linvel()).length() > 0.5,
    };
  }

  dispose(): void { this.world.free(); }
}
