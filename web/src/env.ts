// Display/environment detection from the URL and the device.
//   ?display=pc|tablet|phone|projector|<name>   ?kiosk=1   ?boot=0   ?quality=auto|high|medium|low   ?layout=...
export type DisplayKind = 'pc' | 'tablet' | 'phone' | 'projector';
export type Layout = DisplayKind;
export type QualityPref = 'auto' | 'ultra' | 'high' | 'medium' | 'low';

const params = new URLSearchParams(location.search);
const KINDS: DisplayKind[] = ['pc', 'tablet', 'phone', 'projector'];

function detectKind(): DisplayKind {
  const ua = navigator.userAgent;
  const coarse = matchMedia('(pointer: coarse)').matches;
  const minSide = Math.min(screen.width, screen.height);
  if (/Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(ua) || (coarse && minSide < 600)) return 'phone';
  if (/iPad|Tablet|Android/i.test(ua) || (coarse && minSide >= 600) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'tablet';
  return 'pc';
}

const displayParam = (params.get('display') || '').trim();
const paramKind = KINDS.includes(displayParam as DisplayKind) ? (displayParam as DisplayKind) : null;
const kind: DisplayKind = paramKind || detectKind();

function detectWeakGpu(): boolean {
  const cores = navigator.hardwareConcurrency || 4;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory || 8;
  return cores <= 4 || mem <= 3;
}

const review = kind === 'projector' ? params.get('review') : null;

export const env = {
  review,
  onPlate: review === 'plate' || review === 'sliced' || review === 'live',
  params,
  kind,
  /** what we announce in the WS hello: the explicit name if one was given, else the detected kind */
  displayName: displayParam || kind,
  projector: kind === 'projector',
  kiosk: params.get('kiosk') === '1' || kind === 'projector',
  /** playground area: the composed scene alone, fullscreen, no HUD chrome */
  playground: params.get('playground') === '1',
  boot: params.get('boot') !== '0',
  quality: ((params.get('quality') as QualityPref) || (kind === 'projector' ? 'low' : 'auto')) as QualityPref,
  layoutParam: params.get('layout') as Layout | null,
  touch: matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0,
  weak: detectWeakGpu() || kind === 'projector',
  debug: params.has('debug'),
  reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
};

export function computeLayout(): Layout {
  if (env.layoutParam && KINDS.includes(env.layoutParam)) return env.layoutParam;
  if (env.kind === 'projector') return 'projector';
  const w = innerWidth, h = innerHeight;
  if (w < 760) return 'phone';
  if (env.kind === 'phone') return w > h && w >= 900 ? 'tablet' : 'phone';
  if (env.kind === 'tablet') return 'tablet';
  return w >= 1500 ? 'pc' : 'tablet';
}
