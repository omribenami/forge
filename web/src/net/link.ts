// WebSocket link to /api/ws: hello handshake, typed frame dispatch, reconnect with jittered backoff.
import { authUrl } from './api';
import type { Frame } from '../types';

export type LinkStatus = 'connecting' | 'online' | 'offline';
type Handler = (data: any, frame: Frame) => void;

export class Link {
  status: LinkStatus = 'connecting';
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private statusFns = new Set<(s: LinkStatus) => void>();
  private retry = 0;
  private timer = 0;
  private lastFrameAt = 0;
  private watchdog = 0;
  connectedAt = 0;

  constructor(private displayName: string) {}

  connect(): void {
    clearTimeout(this.timer);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws: WebSocket;
    try {
      ws = new WebSocket(authUrl(`${proto}://${location.host}/api/ws`));
    } catch {
      this.schedule();
      return;
    }
    this.ws = ws;
    this.setStatus('connecting');
    ws.onopen = () => {
      this.retry = 0;
      this.connectedAt = Date.now();
      this.lastFrameAt = Date.now();
      this.setStatus('online');
      this.send({ type: 'hello', display: this.displayName });
    };
    ws.onmessage = (ev) => {
      this.lastFrameAt = Date.now();
      let frame: Frame;
      try { frame = JSON.parse(typeof ev.data === 'string' ? ev.data : ''); } catch { return; }
      if (!frame || typeof frame.type !== 'string') return;
      this.emit(frame.type, frame);
      this.emit('*', frame);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setStatus('offline');
      this.schedule();
    };
    ws.onerror = () => { /* onclose follows */ };
    // A half-open socket (wifi sleep on tablets) never closes by itself: recycle when silent too long.
    clearInterval(this.watchdog);
    this.watchdog = window.setInterval(() => {
      if (this.ws === ws && ws.readyState === WebSocket.OPEN && Date.now() - this.lastFrameAt > 45000) ws.close();
    }, 10000);
  }

  private schedule(): void {
    const base = Math.min(10000, 500 * 2 ** this.retry);
    this.retry = Math.min(this.retry + 1, 6);
    this.timer = window.setTimeout(() => this.connect(), base * (0.75 + Math.random() * 0.5));
  }

  private setStatus(s: LinkStatus): void {
    this.status = s;
    for (const fn of this.statusFns) fn(s);
  }

  private emit(type: string, frame: Frame): void {
    const set = this.handlers.get(type);
    if (!set) return;
    for (const fn of set) {
      try { fn(frame.data, frame); } catch (e) { console.warn('[forge] handler for', type, 'failed:', e); }
    }
  }

  on(type: string, fn: Handler): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  onStatus(fn: (s: LinkStatus) => void): void {
    this.statusFns.add(fn);
    fn(this.status);
  }

  send(msg: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /** Reconnect right away (e.g. when the tab becomes visible again). */
  kick(): void {
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) {
      this.retry = 0;
      this.connect();
    }
  }
}
