// Tiny software rasterizer for the mock's fake camera frames, snapshots and thumbnails (JPEG via jpeg-js).
import jpeg from 'jpeg-js';

export function makeCanvas(w, h) {
  return { w, h, d: new Uint8ClampedArray(w * h * 4) };
}

function blendPx(c, i, r, g, b, a) {
  const d = c.d;
  d[i] = d[i] + (r - d[i]) * a;
  d[i + 1] = d[i + 1] + (g - d[i + 1]) * a;
  d[i + 2] = d[i + 2] + (b - d[i + 2]) * a;
  d[i + 3] = 255;
}

export function gradient(c, top, bottom) {
  for (let y = 0; y < c.h; y++) {
    const t = y / (c.h - 1);
    const r = top[0] + (bottom[0] - top[0]) * t, g = top[1] + (bottom[1] - top[1]) * t, b = top[2] + (bottom[2] - top[2]) * t;
    for (let x = 0; x < c.w; x++) {
      const i = (y * c.w + x) * 4;
      c.d[i] = r; c.d[i + 1] = g; c.d[i + 2] = b; c.d[i + 3] = 255;
    }
  }
}

/** Scanline polygon fill. pts: [[x,y],...]; color [r,g,b]; alpha 0..1; shade(x,y) optional multiplier. */
export function fillPoly(c, pts, color, alpha = 1, shade) {
  let minY = Infinity, maxY = -Infinity;
  for (const p of pts) { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
  minY = Math.max(0, Math.floor(minY)); maxY = Math.min(c.h - 1, Math.ceil(maxY));
  const xs = [];
  for (let y = minY; y <= maxY; y++) {
    xs.length = 0;
    const sy = y + 0.5;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [x0, y0] = pts[j], [x1, y1] = pts[i];
      if ((y0 <= sy && y1 > sy) || (y1 <= sy && y0 > sy)) xs.push(x0 + ((sy - y0) / (y1 - y0)) * (x1 - x0));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.ceil(xs[k] - 0.5)), xb = Math.min(c.w - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = xa; x <= xb; x++) {
        const m = shade ? shade(x, y) : 1;
        blendPx(c, (y * c.w + x) * 4, color[0] * m, color[1] * m, color[2] * m, alpha);
      }
    }
  }
}

export function line(c, x0, y0, x1, y1, color, alpha = 1, width = 1) {
  const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0)) + 1;
  for (let s = 0; s <= n; s++) {
    const x = x0 + ((x1 - x0) * s) / n, y = y0 + ((y1 - y0) * s) / n;
    for (let oy = -width / 2; oy <= width / 2; oy++) {
      for (let ox = -width / 2; ox <= width / 2; ox++) {
        const px = Math.round(x + ox), py = Math.round(y + oy);
        if (px >= 0 && py >= 0 && px < c.w && py < c.h) blendPx(c, (py * c.w + px) * 4, color[0], color[1], color[2], alpha);
      }
    }
  }
}

export function noise(c, amount, seed = 1) {
  let s = seed >>> 0 || 1;
  for (let i = 0; i < c.d.length; i += 4) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    const n = ((s >>> 0) / 4294967295 - 0.5) * amount;
    c.d[i] = clamp(c.d[i] + n); c.d[i + 1] = clamp(c.d[i + 1] + n); c.d[i + 2] = clamp(c.d[i + 2] + n);
  }
}

export function vignette(c, k = 0.55) {
  const cx = c.w / 2, cy = c.h / 2, R = Math.hypot(cx, cy);
  for (let y = 0; y < c.h; y++) {
    for (let x = 0; x < c.w; x++) {
      const m = 1 - k * Math.pow(Math.hypot(x - cx, y - cy) / R, 2);
      const i = (y * c.w + x) * 4;
      c.d[i] *= m; c.d[i + 1] *= m; c.d[i + 2] *= m;
    }
  }
}

const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

export function toJpeg(c, quality = 72) {
  return jpeg.encode({ data: c.d, width: c.w, height: c.h }, quality).data;
}

/** Outline radius function for a few object kinds, used for extruded "printed object" drawings. */
function radiusFn(kind, teeth = 24) {
  if (kind === 'gear') return (a) => 1 + 0.08 * Math.sign(Math.sin(a * teeth)) * Math.min(1, Math.abs(Math.sin(a * teeth)) * 3);
  if (kind === 'star') return (a) => 0.75 + 0.25 * Math.cos(a * 5);
  if (kind === 'square') return (a) => 1 / Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a))) * 0.8;
  if (kind === 'hex') return (a) => Math.cos(Math.PI / 6) / Math.cos(((a % (Math.PI / 3)) + Math.PI / 3) % (Math.PI / 3) - Math.PI / 6) * 0.95;
  return () => 1;
}

/** Draw an extruded object (stacked ellipses) at (cx, cy) radius r, height h px. */
export function extrudedObject(c, { cx, cy, r, h, kind = 'gear', color = [235, 120, 40], tilt = 0.42, hole = 0.3 }) {
  const rf = radiusFn(kind);
  const ring = (dy, scale = 1) => {
    const pts = [];
    for (let i = 0; i < 160; i++) {
      const a = (i / 160) * Math.PI * 2;
      const rr = r * rf(a) * scale;
      pts.push([cx + Math.cos(a) * rr, cy - dy + Math.sin(a) * rr * tilt]);
    }
    return pts;
  };
  for (let k = 0; k <= h; k += 1) {
    const side = 0.55 + 0.25 * (k / Math.max(1, h));
    fillPoly(c, ring(k), color, 1, (x) => side * (0.75 + 0.35 * ((x - cx + r) / (2 * r))));
  }
  fillPoly(c, ring(h), color, 1, (x, y) => 1.05 + 0.1 * Math.sin((x + y) * 0.9));
  if (hole > 0) fillPoly(c, ring(h, hole), [30, 26, 24], 1);
}

export function cameraFrame({ w = 640, h = 360, t = 0, progress = 0.4, failure = false, empty = false, seed = 7 }) {
  const c = makeCanvas(w, h);
  gradient(c, [38, 40, 44], [16, 17, 20]);
  // back frame + gantry
  fillPoly(c, [[0, 0], [w, 0], [w, h * 0.16], [0, h * 0.16]], [26, 27, 30]);
  fillPoly(c, [[w * 0.08, h * 0.12], [w * 0.92, h * 0.12], [w * 0.92, h * 0.18], [w * 0.08, h * 0.18]], [52, 54, 58]);
  // bed (textured PEI) in perspective
  const bed = [[w * 0.12, h * 0.92], [w * 0.88, h * 0.92], [w * 0.76, h * 0.42], [w * 0.24, h * 0.42]];
  fillPoly(c, bed, [70, 58, 34], 1, (x, y) => 0.75 + 0.25 * ((Math.sin(x * 0.7) * Math.sin(y * 0.9)) > 0.2 ? 1 : 0.6) * (0.6 + 0.4 * (y / h)));
  for (let i = 1; i < 8; i++) {
    const t0 = i / 8;
    line(c, w * (0.12 + 0.12 * 0) + (w * 0.76) * t0 * 1, h * 0.92, w * 0.24 + w * 0.52 * t0, h * 0.42, [90, 78, 50], 0.25);
  }
  const cx = w * 0.5, cy = h * 0.7;
  if (!empty) {
    const ph = Math.max(2, Math.round(70 * progress));
    extrudedObject(c, { cx, cy, r: w * 0.13, h: ph, kind: 'gear', color: [240, 118, 36] });
    if (failure) {
      let s = seed;
      const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
      for (let k = 0; k < 26; k++) {
        let x = cx + (rnd() - 0.5) * w * 0.3, y = cy - ph - 10 - rnd() * 40;
        for (let j = 0; j < 14; j++) {
          const nx = x + (rnd() - 0.5) * 34, ny = y + (rnd() - 0.4) * 22;
          line(c, x, y, nx, ny, [250, 140, 60], 0.9, 2);
          x = nx; y = ny;
        }
      }
    }
  }
  // hotend carriage
  const nx = cx + Math.sin(t * 2.2) * w * 0.12;
  const ny = empty ? h * 0.3 : cy - Math.max(2, Math.round(70 * progress)) - 26;
  fillPoly(c, [[nx - 34, ny - 70], [nx + 34, ny - 70], [nx + 30, ny - 8], [nx - 30, ny - 8]], [34, 36, 40]);
  fillPoly(c, [[nx - 30, ny - 66], [nx + 30, ny - 66], [nx + 30, ny - 56], [nx - 30, ny - 56]], [60, 160, 230], 0.8);
  fillPoly(c, [[nx - 6, ny - 8], [nx + 6, ny - 8], [nx + 2, ny + 6], [nx - 2, ny + 6]], [190, 170, 120]);
  fillPoly(c, [[nx - 2, ny + 4], [nx + 2, ny + 4], [nx + 1, ny + 8], [nx - 1, ny + 8]], [255, 190, 120]);
  vignette(c, 0.6);
  noise(c, 14, seed + Math.floor(t * 10));
  return toJpeg(c, 70);
}

const PALETTE = [[64, 170, 255], [255, 170, 60], [120, 240, 200], [180, 140, 255], [255, 110, 130], [220, 230, 240]];
const KINDS = ['gear', 'square', 'hex', 'circle', 'star', 'gear'];

export function thumbnail(seed = 0, w = 320, h = 240) {
  const c = makeCanvas(w, h);
  gradient(c, [10, 22, 34], [4, 9, 16]);
  const col = PALETTE[seed % PALETTE.length];
  const kind = KINDS[(seed >> 1) % KINDS.length];
  // floor grid
  for (let i = -6; i <= 6; i++) line(c, w / 2 + i * 30, h, w / 2 + i * 10, h * 0.55, [40, 120, 170], 0.25);
  for (let j = 0; j < 5; j++) line(c, 0, h * (0.62 + j * 0.09), w, h * (0.62 + j * 0.09), [40, 120, 170], 0.18);
  extrudedObject(c, { cx: w / 2, cy: h * 0.66, r: w * 0.24, h: 26 + (seed % 4) * 12, kind, color: col, hole: kind === 'gear' ? 0.28 : 0 });
  vignette(c, 0.5);
  noise(c, 6, seed + 3);
  return toJpeg(c, 82);
}
