import * as T from 'three';

export const INK = { cyan: '#6fe6ff', white: '#effbff', dim: '#8fc4d6', amber: '#ffbd6f', red: '#ff7a6b', glass: 'rgba(3,18,32,.80)' };

export function fit(c: CanvasRenderingContext2D, s: string, max: number) {
  if (c.measureText(s).width <= max) return s;
  while (s.length > 2 && c.measureText(s + '…').width > max) s = s.slice(0, -1);
  return s.trimEnd() + '…';
}

/** A pane of glass with a canvas on it. Repaints only when its key changes. */
export class Card {
  readonly canvas = document.createElement('canvas');
  readonly ctx = this.canvas.getContext('2d')!;
  readonly texture = new T.CanvasTexture(this.canvas);
  readonly plane: T.Mesh<T.PlaneGeometry, T.MeshBasicMaterial>;
  private key = '';
  /** Least time between repaints in ms. Uploading a canvas costs a headset several milliseconds. */
  pace = 0;
  private painted = -1e9;

  constructor(readonly w: number, readonly h: number, readonly px: number, order = 110) {
    this.canvas.width = px;
    this.canvas.height = Math.round(px * h / w);
    this.texture.colorSpace = T.SRGBColorSpace;
    this.plane = new T.Mesh(new T.PlaneGeometry(w, h),
      new T.MeshBasicMaterial({ map: this.texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    this.plane.renderOrder = order;
  }

  draw(key: string, paint: (c: CanvasRenderingContext2D, w: number, h: number) => void) {
    if (key === this.key || performance.now() - this.painted < this.pace) return;
    this.painted = performance.now();
    this.key = key;
    const { width, height } = this.canvas;
    this.ctx.clearRect(0, 0, width, height);
    paint(this.ctx, width, height);
    this.texture.needsUpdate = true;
  }

  /** Chamfered glass with corner ticks. */
  frame(color = INK.cyan) {
    const c = this.ctx, { width: w, height: h } = this.canvas, k = Math.min(w, h) * .09;
    c.beginPath();
    c.moveTo(k, 3); c.lineTo(w-3, 3); c.lineTo(w-3, h-k); c.lineTo(w-k, h-3); c.lineTo(3, h-3); c.lineTo(3, k); c.closePath();
    c.fillStyle = INK.glass; c.fill();
    c.globalAlpha = .45; c.strokeStyle = color; c.lineWidth = 2; c.stroke();
    c.globalAlpha = 1; c.lineWidth = 6;
    c.beginPath(); c.moveTo(3, k*2.4); c.lineTo(3, k); c.lineTo(k, 3); c.lineTo(k*2.6, 3);
    c.moveTo(w-3, h-k*2.4); c.lineTo(w-3, h-k); c.lineTo(w-k, h-3); c.lineTo(w-k*2.6, h-3); c.stroke();
  }

  text(s: string, x: number, y: number, size: number, color: string, max: number, align: CanvasTextAlign = 'left', face = 'Rajdhani') {
    const c = this.ctx;
    c.font = `600 ${size}px ${face}, sans-serif`;
    c.textAlign = align;
    c.fillStyle = color;
    c.fillText(fit(c, s, max), x, y);
  }

  dispose() { this.plane.geometry.dispose(); this.plane.material.dispose(); this.texture.dispose(); }
}
