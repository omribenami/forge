// REST client. Token: read once from ?token= into localStorage, sent as Bearer on fetch and as ?token= on
// URLs the browser fetches itself (WebSocket, <img>, MJPEG streams).
const KEY = 'forge.token';
let memToken = '';

export function keepToken(t: string): void {
  memToken = t;
  try { localStorage.setItem(KEY, t); } catch { /* private mode: keep it in memory */ }
}

export function initToken(): void {
  const url = new URL(location.href);
  const t = url.searchParams.get('token');
  if (!t) return;
  keepToken(t);
  url.searchParams.delete('token');
  history.replaceState(null, '', url.pathname + (url.search ? url.search : '') + url.hash);
}

export function token(): string {
  if (memToken) return memToken;
  try { return localStorage.getItem(KEY) || ''; } catch { return ''; }
}

/** Absolute-path URL with ?token= appended when a token is set (for img/src, streams, WS). */
export function authUrl(url: string | null | undefined): string {
  if (!url) return '';
  const t = token();
  if (!t || /[?&]token=/.test(url)) return url;
  return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(t);
}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function headers(extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = { ...(extra || {}) };
  const t = token();
  if (t) h.Authorization = `Bearer ${t}`;
  return h;
}

async function check(res: Response): Promise<Response> {
  if (res.ok) return res;
  let detail = res.statusText;
  try {
    const body = await res.json();
    detail = typeof body?.detail === 'string' ? body.detail : JSON.stringify(body?.detail ?? body);
  } catch { /* not json */ }
  throw new ApiError(res.status, detail || `HTTP ${res.status}`);
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: headers(body !== undefined ? { 'Content-Type': 'application/json' } : undefined) };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await check(await fetch(path, init));
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown = {}) => request<T>('PUT', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
  async upload<T>(path: string, file: File, field = 'file'): Promise<T> {
    const fd = new FormData();
    fd.append(field, file, file.name);
    const res = await check(await fetch(path, { method: 'POST', headers: headers(), body: fd }));
    return (await res.json()) as T;
  },
  /** Binary GET with optional progress (0..1, or -1 when the size is unknown). */
  async binary(path: string, onProgress?: (f: number) => void): Promise<ArrayBuffer> {
    const res = await check(await fetch(path, { headers: headers() }));
    const total = Number(res.headers.get('content-length')) || 0;
    if (!res.body || !onProgress) return res.arrayBuffer();
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.byteLength;
      onProgress(total ? got / total : -1);
    }
    const out = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.byteLength; }
    return out.buffer;
  },
};

export function errText(e: unknown): string {
  if (e instanceof ApiError) return `${e.status} · ${e.message}`;
  if (e instanceof Error) return e.message;
  return String(e);
}
