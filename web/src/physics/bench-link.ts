// The way to a workbench: on the computer Forge runs on, which is many times faster than a headset, or in a
// worker right here when that one cannot be reached.
import { authUrl } from '../net/api';
import type { News, Order } from './bench';
import { encode } from './wire';

const PIECE = 1 << 20, PATIENCE = 4000;

export class Bench {
  onnews?: (news: News) => void;
  onerror?: (why: string) => void;
  where: 'pc' | 'headset' | undefined;
  /** its processor */
  name?: string;
  private worker?: Worker;
  private socket?: WebSocket;
  /** orders until it is known who takes them */
  private waiting: Order[] = [];

  constructor() {
    const ws = this.socket = new WebSocket(authUrl(location.origin.replace(/^http/, 'ws') + '/api/quest/physics'));
    const late = setTimeout(() => this.local(), PATIENCE);
    ws.onmessage = ({ data }) => {
      if (this.socket !== ws) return;
      const news = JSON.parse(data);
      if (!news.ready) { this.onnews?.(news); return; }
      clearTimeout(late);
      this.where = 'pc';
      this.name = news.cpu;
      for (const order of this.waiting.splice(0)) this.send(order);
    };
    ws.onclose = () => {
      clearTimeout(late);
      if (this.socket !== ws) return;
      if (this.where) { this.socket = undefined; this.onerror?.('Lost the computer that runs physics. Start it again'); } else this.local();
    };
  }
  private local() {
    const ws = this.socket;
    this.socket = undefined;
    ws?.close();
    this.where = 'headset';
    const w = this.worker = new Worker(new URL('./bench-worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }: MessageEvent<News>) => this.onnews?.(data);
    w.onerror = (e) => this.onerror?.(e.message || 'Physics could not start');
    for (const order of this.waiting.splice(0)) this.send(order);
  }
  send(order: Order) {
    if (this.worker) {
      const solids = 'setup' in order ? order.setup.things.flatMap((t) => t.solids) : [];
      this.worker.postMessage(order, solids.flatMap((s) => [s.vertices.buffer, s.indices.buffer]) as Transferable[]);
    } else if (this.where) {
      const all = encode(order);
      for (let at = 0; at < all.length; at += PIECE) this.socket?.send(all.subarray(at, at + PIECE));
    } else this.waiting.push(order);
  }
  terminate() {
    const ws = this.socket;
    this.socket = undefined;
    ws?.close();
    this.worker?.terminate();
  }
}
