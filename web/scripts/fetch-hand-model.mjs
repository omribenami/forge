#!/usr/bin/env node
// Best-effort download of the MediaPipe hand-landmarker model into web/.cache/ (gitignored) so the
// build can bundle it for offline use. Never fails the build: without the model the HUD simply
// reports that hand tracking is unavailable.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const URL_ = process.env.HAND_MODEL_URL
  || 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.cache');
const out = path.join(dir, 'hand_landmarker.task');

if (process.env.SKIP_HAND_MODEL === '1') process.exit(0);
if (fs.existsSync(out) && fs.statSync(out).size > 1_000_000) process.exit(0);
fs.mkdirSync(dir, { recursive: true });
try {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 60_000);
  const res = await fetch(URL_, { signal: ctrl.signal });
  clearTimeout(t);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1_000_000) throw new Error(`unexpected size ${buf.length}`);
  fs.writeFileSync(out + '.tmp', buf);
  fs.renameSync(out + '.tmp', out);
  console.log(`hand model: ${(buf.length / 1e6).toFixed(1)} MB → .cache/hand_landmarker.task`);
} catch (e) {
  console.warn(`hand model not downloaded (${e.message}); gesture control will be unavailable in this build`);
}
