// The steel plate for magnets: how its position and angle are described, set and kept tidy. Y up.
import * as T from 'three';

const V = T.Vector3, UP = new V(0, 1, 0), { radToDeg, degToRad } = T.MathUtils;
/** Its faces look along this axis: the thin one. */
const thin = (size: number[]) => size.indexOf(Math.min(...size));
const axis = (i: number) => new V().setComponent(i, 1);

/** 0° lies flat, 90° stands upright; `turn` is where the face that looks up points, 0° towards the user, 90° to their right. */
export function angles(q: T.Quaternion, size: number[]): { lean: number; turn: number } {
  const n = axis(thin(size)).applyQuaternion(q);
  if (n.y < -1e-4 || Math.abs(n.y) <= 1e-4 && n.z < -1e-4) n.negate();
  const lean = radToDeg(Math.acos(T.MathUtils.clamp(n.y, -1, 1)));
  return { lean, turn: lean < .5 ? 0 : radToDeg(Math.atan2(n.x, n.z)) };
}

/** The plate at this angle, its edges level. `like` says which edge runs sideways. */
export function angled(lean: number, turn: number, size: number[], like?: T.Quaternion): T.Quaternion {
  const k = thin(size), [a, b] = [0, 1, 2].filter(i => i !== k), l = degToRad(lean), t = degToRad(turn);
  const n = new V(Math.sin(l) * Math.sin(t), Math.cos(l), Math.sin(l) * Math.cos(t)), level = new V(Math.cos(t), 0, -Math.sin(t)), down = level.clone().cross(n);
  // Of the four ways round, the one closest to how it lay.
  let best = new T.Quaternion(), least = Infinity;
  for (const s of [1, -1]) for (const [x, y] of [[level, down], [down, level]]) for (const r of [1, -1]) {
    const v = [new V(), new V(), new V()];
    v[k] = n.clone().multiplyScalar(s); v[a] = x.clone().multiplyScalar(r); v[b] = y.clone();
    if (v[0].clone().cross(v[1]).dot(v[2]) < 0) v[b].negate();
    const q = new T.Quaternion().setFromRotationMatrix(new T.Matrix4().makeBasis(v[0], v[1], v[2])), off = like ? q.angleTo(like) : 0;
    if (off < least - 1e-6) { least = off; best = q; }
  }
  return best;
}

/** In the hand it settles into round angles: every 15°, when it is within 4° of one. */
export function settled(q: T.Quaternion, size: number[]): T.Quaternion {
  const { lean, turn } = angles(q, size), round = (v: number) => (Math.abs(v - Math.round(v / 15) * 15) < 4 ? Math.round(v / 15) * 15 : v);
  // Flat, only the edges have a direction.
  if (round(lean) === 0) {
    const k = thin(size), [a] = [0, 1, 2].filter(i => i !== k), edge = axis(a).applyQuaternion(q), at = radToDeg(Math.atan2(-edge.z, edge.x)), way = round(at);
    return new T.Quaternion().setFromUnitVectors(axis(k).applyQuaternion(q), axis(k).applyQuaternion(q).y < 0 ? UP.clone().negate() : UP).multiply(q)
      .premultiply(new T.Quaternion().setFromAxisAngle(UP, degToRad(way - at)));
  }
  const to = angled(round(lean), round(turn), size, q);
  return to.angleTo(q) < degToRad(8) ? to : q.clone();
}
export const plateText = (q: T.Quaternion, size: number[]) => {
  const { lean, turn } = angles(q, size), l = Math.round(lean), t = Math.round(turn);
  return (l === 0 ? 'flat' : l === 90 ? 'upright' : `leaning ${l}°`) + (l === 0 || t === 0 ? '' : `, turned ${Math.abs(t)}° ${t > 0 ? 'right' : 'left'}`);
};
