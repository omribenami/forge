/** All 25 joints of a flat right hand, fingers forward (-Z), palm down, for the checks. `at`: middle of the palm.
 * `curl` 0..1 rolls the fingers in; `gap` puts the thumb tip that far below the index fingertip; `up` turns the palm up, `left` makes it a left hand,
 * `pitch` tips it about the middle of the palm, radians, fingers up.
 * Self-contained: it also runs inside the page. */
export function handPose({ at, curl = 0, gap, up = false, left = false, pitch = 0 }) {
  const out = up ? 1 : -1, side = up !== left ? -1 : 1, w = [at[0], at[1], at[2] + .062], j = { wrist: w };
  ['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'].forEach((f, i) => {
    const x = w[0] + side * (i - 1) * .02;
    j[f + '-metacarpal'] = [x, w[1], w[2] - .03];
    let p = [x, w[1], w[2] - .09], a = 0;
    j[f + '-phalanx-proximal'] = p;
    [['-phalanx-intermediate', .042], ['-phalanx-distal', .026], ['-tip', .022]].forEach(([n, long]) => {
      a += curl * 1.5;
      j[f + n] = p = [p[0], p[1] + out * Math.sin(a) * long, p[2] - Math.cos(a) * long];
    });
  });
  const root = [w[0] - side * .03, w[1], w[2] - .03], i = j['index-finger-tip'];
  const tip = gap === undefined ? [w[0] - side * .07, w[1], w[2] - .07] : [i[0], i[1] + out * gap, i[2]];
  ['thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'].forEach((n, k) => { j[n] = root.map((v, c) => v + (tip[c] - v) * k / 3); });
  const c = Math.cos(pitch), n = Math.sin(pitch);
  for (const k in j) { const y = j[k][1] - at[1], z = j[k][2] - at[2]; j[k] = [j[k][0], at[1] + y * c - z * n, at[2] + y * n + z * c]; }
  return j;
}
