// What the headset knows about the room, and the work surface it suggests from that. Metres, Y up.
import * as T from 'three';

const V = T.Vector3, V2 = T.Vector2;
type Line = [T.Vector2, T.Vector2];
/** A real table top. `yaw` turns the long side's outward direction, towards the user, onto +Z. */
export type Table = { centre: T.Vector3; corners: T.Vector2[] };
export type Room = {
  /** height of the floor */
  floor?: number;
  /** seen from above (x, z) */
  walls: Line[]; bounds?: T.Vector2[]; tables: Table[];
};
export type Advice = {
  /** size across and away from the user, and the height of the surface */
  w: number; d: number; y: number;
  /** middle of the surface, and where it faces */
  x: number; z: number; yaw: number;
  /** standing or sitting in front of nothing, or on a real table */
  how: 'table' | 'sitting' | 'standing';
  /** whether walls or a boundary were known */
  measured: boolean;
};
export const LEAST = { w: .3, d: .2 }, MOST = { w: 2.4, d: 1.4 };
const SIZES = [[1.6, .8], [1.4, .7], [1.2, .6], [1, .6], [.8, .5], [.6, .4]];
/** Between the surface and a wall. */
const MARGIN = .08;

/** Everything the session has found so far. `spaces` are those that were granted. */
export function readRoom(frame: XRFrame, space: XRReferenceSpace, head: T.Vector3, floor?: XRReferenceSpace, fence?: XRBoundedReferenceSpace): Room {
  const room: Room = { walls: [], tables: [] };
  const matrix = (s: XRSpace) => { const p = frame.getPose(s, space)?.transform; return p && new T.Matrix4().compose(new V().copy(p.position), new T.Quaternion().copy(p.orientation), new V(1, 1, 1)); };
  const real = (y: number) => head.y - y > .5 && head.y - y < 2.4;
  const ground = floor && matrix(floor);
  if (ground && real(ground.elements[13])) room.floor = ground.elements[13];
  const flat = (p: T.Vector3) => new V2(p.x, p.z);
  const planes = [...(frame.detectedPlanes || [])].flatMap(p => {
    const m = matrix(p.planeSpace);
    return m && p.polygon.length > 2 ? [{ p, points: p.polygon.map(q => new V(q.x, q.y, q.z).applyMatrix4(m)) }] : [];
  });
  for (const { p, points } of planes) if (/floor/.test(p.semanticLabel || '') && real(points[0].y)) room.floor = points[0].y;
  for (const { p, points } of planes) {
    const label = p.semanticLabel || '', size = new T.Box3().setFromPoints(points);
    if (p.orientation === 'vertical') {
      const flats = points.map(flat);
      let best: Line = [flats[0], flats[0]];
      for (const a of flats) for (const b of flats) if (a.distanceTo(b) > best[0].distanceTo(best[1])) best = [a, b];
      // Pictures and lamps on it do not close off the room.
      if (best[0].distanceTo(best[1]) > .3 && size.max.y - size.min.y > .8) room.walls.push(best);
    } else {
      const y = points.reduce((n, q) => n + q.y, 0) / points.length, up = room.floor === undefined ? undefined : y - room.floor;
      const desk = /desk|table/.test(label) || (!label || label === 'other') && up !== undefined && up > .55 && up < 1.15;
      if (desk && head.y - y > .15 && head.y - y < 1.2) {
        const corners = rectangle(points.map(flat)), mid = corners.reduce((a, c) => a.add(c), new V2()).divideScalar(4);
        room.tables.push({ corners, centre: new V(mid.x, y, mid.y) });
      }
    }
  }
  const edge = fence && matrix(fence);
  if (edge && fence!.boundsGeometry?.length > 2) room.bounds = fence!.boundsGeometry.map(q => flat(new V(q.x, 0, q.z).applyMatrix4(edge)));
  return room;
}

/** The smallest rectangle around these points, in order. */
export function rectangle(points: T.Vector2[]): T.Vector2[] {
  let best: T.Vector2[] = [], least = Infinity;
  points.forEach((a, i) => {
    const b = points[(i + 1) % points.length], turn = Math.atan2(b.y - a.y, b.x - a.x), at = new V2();
    if (a.distanceTo(b) < .01) return;
    const box = new T.Box2().setFromPoints(points.map(p => p.clone().rotateAround(at, -turn))), size = box.getSize(new V2());
    if (size.x * size.y >= least) return;
    least = size.x * size.y;
    best = [[box.min.x, box.min.y], [box.max.x, box.min.y], [box.max.x, box.max.y], [box.min.x, box.max.y]].map(([x, y]) => new V2(x, y).rotateAround(at, turn));
  });
  return best;
}

const side = (a: T.Vector2, b: T.Vector2, p: T.Vector2) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
const crosses = ([a, b]: Line, [c, d]: Line) => side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
const inside = (p: T.Vector2, ring: T.Vector2[]) => {
  let is = false;
  ring.forEach((a, i) => { const b = ring[(i + 1) % ring.length]; if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) is = !is; });
  return is;
};
/** Corners of a rectangle that faces `yaw`. */
const outline = (x: number, z: number, w: number, d: number, yaw: number) => [[-1, 1], [1, 1], [1, -1], [-1, -1]].map(([i, k]) => {
  const p = new V(i * w / 2, 0, k * d / 2).applyAxisAngle(new V(0, 1, 0), yaw);
  return new V2(p.x + x, p.z + z);
});

/** How large and how high the work surface should be for someone here, looking along `yaw`. */
export function advise(head: T.Vector3, yaw: number, room: Room): Advice {
  const eye = new V2(head.x, head.z), ahead = new V2(-Math.sin(yaw), -Math.cos(yaw)), measured = room.walls.length > 0 || !!room.bounds;
  // A real table within reach comes first: its size, height and direction.
  for (const t of [...room.tables].sort((a, b) => Math.hypot(a.centre.x - eye.x, a.centre.z - eye.y) - Math.hypot(b.centre.x - eye.x, b.centre.z - eye.y))) {
    const mid = new V2(t.centre.x, t.centre.z), to = mid.clone().sub(eye);
    if (inside(eye, t.corners) || to.clone().normalize().dot(ahead) < .5) continue;
    // Its side that lies towards the user becomes the front.
    const [a, b, , e] = t.corners, one = b.clone().sub(a), two = e.clone().sub(a);
    const fronts = [one, two].flatMap(across => [1, -1].map(s => ({ w: across.length(), d: (across === one ? two : one).length(), out: (across === one ? two : one).clone().normalize().multiplyScalar(s) })));
    const front = fronts.sort((p, q) => q.out.dot(to) - p.out.dot(to)).pop()!, face = Math.atan2(front.out.x, front.out.y), right = new V2(front.out.y, -front.out.x);
    const edge = -to.dot(front.out) - front.d / 2;      // from the user to its front edge
    if (edge > .9 || front.w < .4 || front.d < .3) continue;
    const w = Math.min(front.w, 1.8) - .02, d = Math.min(front.d, .9) - .02, along = T.MathUtils.clamp(-to.dot(right), -(front.w - w) / 2, (front.w - w) / 2);
    const at = mid.clone().addScaledVector(right, along).addScaledVector(front.out, (front.d - d) / 2 - .01);
    return { w: tidy(w), d: tidy(d), y: t.centre.y, x: at.x, z: at.y, yaw: face, how: 'table', measured: true };
  }
  const tall = room.floor === undefined ? 1.6 : head.y - room.floor, how = tall < 1.35 ? 'sitting' : 'standing';
  // Just below the elbows, where fine work is done.
  let y = head.y - (room.floor === undefined ? .55 : how === 'sitting' ? .5 : .6);
  if (room.floor !== undefined) y = room.floor + T.MathUtils.clamp(y - room.floor, .6, 1.15);
  const free = (w: number, d: number) => {
    const at = eye.clone().addScaledVector(ahead, .25 + d / 2), points = outline(at.x, at.y, w + 2 * MARGIN, d + 2 * MARGIN, yaw);
    const edges = points.map((p, i): Line => [p, points[(i + 1) % 4]]);
    return !points.some(p => room.bounds && !inside(p, room.bounds) || room.walls.some(l => crosses(l, [eye, p]))) && !edges.some(l => room.walls.some(o => crosses(l, o)));
  };
  const [w, d] = !measured ? [1.2, .6] : SIZES.find(([a, b]) => free(a, b)) || SIZES.at(-1)!;
  const at = eye.clone().addScaledVector(ahead, .25 + d / 2);
  return { w, d, y, x: at.x, z: at.y, yaw, how, measured };
}
const tidy = (v: number) => Math.floor(v * 100 + 1e-6) / 100;
