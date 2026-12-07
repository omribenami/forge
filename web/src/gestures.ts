// Hand-gesture control from the device webcam (opt-in, lazy-loaded with its own chunk + bundled wasm/model):
//   open palm, move   → rotate        pinch, move toward/away → zoom
//   two open hands, spread apart → explode (closer = assemble)        fist → pause tracking
import { FilesetResolver, HandLandmarker, type NormalizedLandmark } from '@mediapipe/tasks-vision';
import type { Commander } from './commands';
import type { Viewer } from './viewer/viewer';
import { clamp, h } from './util';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;
type Pt = { x: number; y: number };

const BASE = new URL('vendor/mediapipe/', `${location.origin}/`).href;
const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [0, 17], [17, 18], [18, 19], [19, 20]];

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

function palm(l: NormalizedLandmark[]): Pt {
  const ids = [0, 5, 9, 13, 17];
  return { x: ids.reduce((s, i) => s + l[i].x, 0) / 5, y: ids.reduce((s, i) => s + l[i].y, 0) / 5 };
}

function extended(l: NormalizedLandmark[]): number {
  let n = 0;
  for (const [tip, pip] of [[8, 6], [12, 10], [16, 14], [20, 18]]) if (dist(l[tip], l[0]) > dist(l[pip], l[0]) * 1.12) n++;
  return n;
}

export async function startGestures(viewer: Viewer, cmd: Commander, notify: Notify): Promise<() => void> {
  const probe = await fetch(`${BASE}hand_landmarker.task`, { method: 'HEAD' }).catch(() => null);
  if (!probe || !probe.ok) throw new Error('the hand model is not bundled in this build (it downloads during npm run build)');
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera access in this browser (needs https or localhost)');

  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
  const fileset = await FilesetResolver.forVisionTasks(`${BASE}wasm`);
  const make = (delegate: 'GPU' | 'CPU') => HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${BASE}hand_landmarker.task`, delegate },
    runningMode: 'VIDEO',
    numHands: 2,
    minHandDetectionConfidence: 0.6,
    minTrackingConfidence: 0.5,
  });
  let marker: HandLandmarker;
  try { marker = await make('GPU'); } catch { marker = await make('CPU'); }

  const video = h('video', { class: 'hand-video', muted: true, playsinline: true, autoplay: true });
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play().catch(() => {});
  const canvas = h('canvas', { width: 192, height: 144 });
  const label = h('b', null, 'SEARCHING');
  const box = h('div', { class: 'hand-pip' }, video, canvas, h('div', { class: 'hand-lbl' }, h('i'), label));
  document.querySelector('.forge')?.append(box);
  const ctx = canvas.getContext('2d')!;
  notify('info', 'Hand tracking on: open palm to rotate, pinch to zoom, two hands apart to explode.');

  let running = true;
  let last = -1;
  let prevPalm: Pt | null = null;
  let pinchScale = 0;
  let explodeStart: { d: number; e: number } | null = null;
  let explodeVal = viewer.explode;
  let lastExplodeSend = 0;
  let mode = '';

  const frame = () => {
    if (!running) return;
    requestAnimationFrame(frame);
    const now = performance.now();
    if (video.readyState < 2 || now - last < 33) return;
    last = now;
    const res = marker.detectForVideo(video, now);
    const hands = res.landmarks || [];
    // draw the mirrored preview skeleton
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#46d9ff';
    ctx.fillStyle = '#ffb347';
    ctx.lineWidth = 2;
    for (const l of hands) {
      const P = (i: number) => [(1 - l[i].x) * canvas.width, l[i].y * canvas.height] as const;
      ctx.beginPath();
      for (const [a, b] of BONES) { const pa = P(a), pb = P(b); ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]); }
      ctx.stroke();
      for (const i of [4, 8, 12, 16, 20]) { const p = P(i); ctx.fillRect(p[0] - 2, p[1] - 2, 4, 4); }
    }

    if (hands.length >= 2 && extended(hands[0]) >= 3 && extended(hands[1]) >= 3) {
      const d = dist(palm(hands[0]), palm(hands[1]));
      if (!explodeStart) explodeStart = { d, e: viewer.explode };
      const target = clamp(explodeStart.e + (d - explodeStart.d) * 2.2, 0, 1);
      explodeVal += (target - explodeVal) * 0.35;
      if (Math.abs(explodeVal - viewer.explode) > 0.01) viewer.setExplode(Math.round(explodeVal * 100) / 100);
      if (now - lastExplodeSend > 600) { lastExplodeSend = now; cmd.act('explode', { amount: Math.round(explodeVal * 100) / 100 }); }
      mode = `EXPLODE ${Math.round(explodeVal * 100)}%`;
      prevPalm = null;
      pinchScale = 0;
    } else if (hands.length >= 1) {
      explodeStart = null;
      const l = hands[0];
      const scale = dist(l[0], l[9]);
      const pinching = dist(l[4], l[8]) / Math.max(scale, 1e-3) < 0.32;
      const open = extended(l);
      const p = palm(l);
      if (pinching) {
        if (pinchScale) {
          const f = scale / pinchScale;
          if (Math.abs(f - 1) > 0.004) viewer.rig.zoom(Math.pow(f, 1.6), true);
        }
        pinchScale = scale;
        prevPalm = null;
        mode = 'ZOOM';
      } else if (open >= 4) {
        if (prevPalm) {
          const dx = p.x - prevPalm.x, dy = p.y - prevPalm.y;
          if (Math.abs(dx) + Math.abs(dy) > 0.002) viewer.rig.rotate(dx * 280, dy * 180, 0, true);
        }
        prevPalm = p;
        pinchScale = 0;
        mode = 'ROTATE';
      } else {
        prevPalm = null;
        pinchScale = 0;
        mode = open === 0 ? 'HOLD' : 'TRACKING';
      }
    } else {
      prevPalm = null;
      pinchScale = 0;
      explodeStart = null;
      mode = 'NO HAND';
    }
    if (label.textContent !== mode) label.textContent = mode;
    box.classList.toggle('active', hands.length > 0);
  };
  requestAnimationFrame(frame);

  return () => {
    running = false;
    for (const t of stream.getTracks()) t.stop();
    marker.close();
    box.remove();
  };
}
