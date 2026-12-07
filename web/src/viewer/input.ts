// Mouse / touch / keyboard control of the viewer. Drags orbit (with inertia), right/shift-drag or two
// fingers pan, wheel/pinch zoom, tap selects a part, double-tap focuses it. Keys per the HUD spec.
import { store } from '../store';
import type { Commander } from '../commands';
import { PRESET_KEYS } from './rig';
import type { Viewer } from './viewer';

interface Ptr { x: number; y: number; type: string }

export class Input {
  private pointers = new Map<number, Ptr>();
  private mode: 'none' | 'rotate' | 'pan' | 'pinch' = 'none';
  private downAt = { x: 0, y: 0, t: 0 };
  private moved = 0;
  private lastMove = { x: 0, y: 0, t: 0 };
  private vel = { yaw: 0, pitch: 0 };
  private gesture = { yaw: 0, pitch: 0 };
  private pinch = { d: 0, x: 0, y: 0 };
  private lastTap = { t: 0, id: null as string | null, x: 0, y: 0 };
  private hover: { x: number; y: number } | null = null;
  private hoverAt = 0;
  private wheelZoom = 1;
  private wheelTimer = 0;

  constructor(private viewer: Viewer, private el: HTMLElement, private cmd: Commander) {
    el.style.touchAction = 'none';
    el.addEventListener('pointerdown', this.down);
    window.addEventListener('pointermove', this.move, { passive: true });
    window.addEventListener('pointerup', this.up);
    window.addEventListener('pointercancel', this.up);
    el.addEventListener('wheel', this.wheel, { passive: false });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('pointerleave', () => { this.hover = null; this.viewer.setHover(null); });
    window.addEventListener('keydown', this.key);
  }

  private get lead(): boolean {
    return store.share.value === 'lead';
  }

  private down = (e: PointerEvent): void => {
    if (e.button === 1 || e.button === 2 || e.button === 0) e.preventDefault();
    this.el.setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    this.viewer.rig.vYaw = this.viewer.rig.vPitch = 0;
    if (this.pointers.size === 1) {
      this.mode = e.button === 2 || e.button === 1 || e.shiftKey || e.ctrlKey ? 'pan' : 'rotate';
      this.downAt = { x: e.clientX, y: e.clientY, t: performance.now() };
      this.lastMove = { ...this.downAt };
      this.moved = 0;
      this.gesture = { yaw: 0, pitch: 0 };
      this.vel = { yaw: 0, pitch: 0 };
      this.viewer.rig.dragging = this.mode === 'rotate';
    } else if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.mode = 'pinch';
      this.viewer.rig.dragging = false;
      this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      this.moved = 99;
    }
    this.el.classList.add('dragging');
  };

  private move = (e: PointerEvent): void => {
    const p = this.pointers.get(e.pointerId);
    if (!p) {
      if (e.pointerType === 'mouse' && e.target === this.el.querySelector('canvas')) this.hover = { x: e.clientX, y: e.clientY };
      return;
    }
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    const rig = this.viewer.rig;
    if (this.mode === 'pinch' && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if (this.pinch.d > 10 && d > 10) {
        const f = d / this.pinch.d;
        rig.zoom(f, true);
        this.wheelZoom *= f;
      }
      rig.pan(mx - this.pinch.x, my - this.pinch.y, this.viewer.canvasRect.h);
      this.pinch = { d, x: mx, y: my };
      return;
    }
    if (this.pointers.size !== 1) return;
    this.moved += Math.abs(dx) + Math.abs(dy);
    if (this.mode === 'pan') {
      rig.pan(dx, dy, this.viewer.canvasRect.h);
      return;
    }
    const k = e.pointerType === 'touch' ? 0.42 : 0.32;
    const dYaw = -dx * k, dPitch = dy * k * 0.8;
    rig.rotate(dYaw, dPitch, 0, true);
    this.gesture.yaw += dYaw;
    this.gesture.pitch += dPitch;
    const now = performance.now();
    const dt = Math.max(1, now - this.lastMove.t) / 1000;
    this.vel.yaw = this.vel.yaw * 0.6 + (dYaw / dt) * 0.4;
    this.vel.pitch = this.vel.pitch * 0.6 + (dPitch / dt) * 0.4;
    this.lastMove = { x: e.clientX, y: e.clientY, t: now };
  };

  private up = (e: PointerEvent): void => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    const rig = this.viewer.rig;
    if (this.pointers.size === 1 && this.mode === 'pinch') {
      // back to one finger: continue as a rotate without a jump
      const [p] = [...this.pointers.values()];
      this.mode = 'rotate';
      this.lastMove = { x: p.x, y: p.y, t: performance.now() };
      rig.dragging = true;
      return;
    }
    if (this.pointers.size) return;
    rig.dragging = false;
    this.el.classList.remove('dragging');
    const now = performance.now();
    const wasTap = this.moved < 8 && now - this.downAt.t < 400 && this.mode !== 'pinch';
    if (this.mode === 'rotate' && !wasTap) {
      if (this.lead) {
        if (Math.abs(this.gesture.yaw) + Math.abs(this.gesture.pitch) > 0.5) {
          this.cmd.broadcast('rotate', { yaw: round(this.gesture.yaw), pitch: round(this.gesture.pitch) });
        }
      } else if (now - this.lastMove.t < 80) {
        const sp = Math.hypot(this.vel.yaw, this.vel.pitch);
        if (sp > 25) {
          const cap = Math.min(1, 540 / sp);
          rig.vYaw = this.vel.yaw * cap;
          rig.vPitch = this.vel.pitch * cap;
        }
      }
    }
    if (this.mode === 'pinch' && this.lead) this.flushZoomSoon();
    if (wasTap) this.tap(e.clientX, e.clientY, now);
    this.mode = 'none';
  };

  private tap(x: number, y: number, now: number): void {
    const id = this.viewer.pickAt(x, y);
    const dbl = now - this.lastTap.t < 340 && Math.hypot(x - this.lastTap.x, y - this.lastTap.y) < 36 && id === this.lastTap.id;
    this.lastTap = { t: dbl ? 0 : now, id, x, y };
    if (dbl) {
      if (id) this.cmd.act('focus_part', { part_id: id });
      else this.cmd.act('show_all');
      return;
    }
    this.viewer.select(id);
  }

  private wheel = (e: WheelEvent): void => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const f = Math.exp(-e.deltaY * unit * 0.0015);
    this.viewer.rig.zoom(f, true);
    this.wheelZoom *= f;
    if (this.lead) this.flushZoomSoon();
  };

  private flushZoomSoon(): void {
    clearTimeout(this.wheelTimer);
    this.wheelTimer = window.setTimeout(() => {
      if (Math.abs(this.wheelZoom - 1) > 0.01) this.cmd.broadcast('zoom', { factor: round(this.wheelZoom, 3) });
      this.wheelZoom = 1;
    }, 250);
  }

  /** Called every frame: throttled hover picking for mice. */
  update(now: number): void {
    if (!this.hover || this.pointers.size || now - this.hoverAt < 70) return;
    this.hoverAt = now;
    const id = this.viewer.pickAt(this.hover.x, this.hover.y);
    this.hover = null;
    this.viewer.setHover(id);
    this.el.style.cursor = id ? 'pointer' : 'grab';
  }

  private key = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (document.body.classList.contains('modal-open')) return;
    const v = this.viewer, act = this.cmd.act.bind(this.cmd);
    const big = e.shiftKey;
    switch (e.key) {
      case 'ArrowLeft': act('rotate', { yaw: big ? 45 : 15 }); break;
      case 'ArrowRight': act('rotate', { yaw: big ? -45 : -15 }); break;
      case 'ArrowUp': act('rotate', { pitch: big ? -30 : -10 }); break;
      case 'ArrowDown': act('rotate', { pitch: big ? 30 : 10 }); break;
      case '+': case '=': act('zoom', { factor: 1.25 }); break;
      case '-': case '_': act('zoom', { factor: 0.8 }); break;
      case '1': case '2': case '3': case '4': case '5': case '6': case '7':
        act('set_view', { preset: PRESET_KEYS[Number(e.key) - 1] });
        break;
      case 'e': case 'E': act('explode', { amount: v.explode > 0.01 ? 0 : 1 }); break;
      case 'x': case 'X': act('mode', { mode: v.mode === 'xray' ? 'hologram' : 'xray' }); break;
      case 'h': case 'H': act('mode', { mode: 'hologram' }); break;
      case 'r': case 'R': act('reset'); break;
      case ' ': act('auto_rotate', { on: !v.rig.autoRotate }); break;
      case '[': case ']': {
        const d = (e.key === '[' ? -1 : 1) * (big ? 10 : 1);
        if (v.toolpath && (v.mode === 'toolpath' || v.mode === 'live' || !v.model)) act('layer', { index: v.toolpath.layerIndex + d });
        else if (v.model) act('layer', { fraction: Math.max(0, Math.min(1, (v.section ?? 1) + d * 0.02)) });
        break;
      }
      case 'Tab': {
        const parts = v.model?.parts;
        if (!parts?.length) return;
        const cur = parts.findIndex((p) => p.id === (v.focusId || v.selectedId));
        const next = parts[(cur + (e.shiftKey ? -1 : 1) + parts.length) % parts.length];
        act('focus_part', { part_id: next.id });
        break;
      }
      case 'Escape': act('show_all'); v.select(null); break;
      default: return;
    }
    e.preventDefault();
  };
}

function round(v: number, d = 1): number {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}
