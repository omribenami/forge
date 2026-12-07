// Orbit camera rig: spherical (yaw/pitch/distance) around a target, every change damped so commands,
// keys and drags all animate. Pitch is clamped short of the poles.
import * as THREE from 'three';
import { clamp, damp } from '../util';

const DEG = Math.PI / 180;

export const PRESETS: Record<string, [number, number]> = {
  front: [0, 0], back: [180, 0], left: [-90, 0], right: [90, 0], top: [0, 89], bottom: [0, -89], iso: [45, 30],
};
export const PRESET_KEYS = ['front', 'back', 'left', 'right', 'top', 'bottom', 'iso'];

export class CameraRig {
  yaw = 35; pitch = 20; dist = 4.4; roll = 0;
  tYaw = 35; tPitch = 20; tDist = 4.4; tRoll = 0;
  readonly target = new THREE.Vector3(0, 0.7, 0);
  readonly tTarget = new THREE.Vector3(0, 0.7, 0);
  vYaw = 0; vPitch = 0;
  autoRotate = false;
  autoSpeed = 10;
  /** projector: drift slowly once nobody has touched or commanded the view for a while */
  idleSpeed = 0;
  idleAfter = 15000;
  lastActivity = performance.now();
  dragging = false;
  /** smoothing rate for commanded moves; user input switches to `fast` until the move settles */
  base = 4.5;
  fast = 16;
  private k = 4.5;
  fitDist = 4.4;
  defaultYaw = 35;
  defaultPitch = 20;

  constructor(readonly camera: THREE.PerspectiveCamera) {}

  get minDist(): number { return Math.max(0.15, this.fitDist * 0.08); }
  get maxDist(): number { return this.fitDist * 4; }

  /** Mark user/command activity (stops idle drift for a while). */
  touch(user: boolean): void {
    this.lastActivity = performance.now();
    this.k = user ? this.fast : this.base;
  }

  rotate(dYaw = 0, dPitch = 0, dRoll = 0, user = false): void {
    this.touch(user);
    this.tYaw += dYaw;
    this.tPitch = clamp(this.tPitch + dPitch, -89, 89);
    this.tRoll += dRoll;
  }

  setView(preset: string): boolean {
    const p = PRESETS[preset];
    if (!p) return false;
    this.touch(false);
    this.autoRotate = false;
    this.tYaw = this.nearestYaw(p[0]);
    this.tPitch = p[1];
    this.tRoll = 0;
    return true;
  }

  setAngles(yaw: number, pitch: number): void {
    this.touch(false);
    this.tYaw = this.nearestYaw(yaw);
    this.tPitch = clamp(pitch, -89, 89);
  }

  private nearestYaw(yaw: number): number {
    const d = ((((yaw - this.tYaw) % 360) + 540) % 360) - 180;
    return this.tYaw + d;
  }

  zoom(factor: number, user = false): void {
    if (!(factor > 0)) return;
    this.touch(user);
    this.tDist = clamp(this.tDist / factor, this.minDist, this.maxDist);
  }

  /** Pan in screen pixels, relative to a viewport of height `viewH`. */
  pan(dx: number, dy: number, viewH: number): void {
    this.touch(true);
    const scale = (2 * this.dist * Math.tan((this.camera.fov * DEG) / 2)) / Math.max(1, viewH);
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 1);
    this.tTarget.addScaledVector(right, -dx * scale).addScaledVector(up, dy * scale);
  }

  /** Aim at `center` from `dist`. `fit` makes this the content's reference distance (zoom limits, zoom factor). */
  frameTo(center: THREE.Vector3, dist: number, opts: { keepDist?: boolean; fit?: boolean } = {}): void {
    this.touch(false);
    this.tTarget.copy(center);
    if (opts.fit) this.fitDist = dist;
    if (!opts.keepDist) this.tDist = clamp(dist, 0.05, 1e4);
  }

  setFitDist(d: number): void {
    this.fitDist = d;
  }

  reset(): void {
    this.touch(false);
    this.tYaw = this.nearestYaw(this.defaultYaw);
    this.tPitch = this.defaultPitch;
    this.tRoll = 0;
    this.vYaw = this.vPitch = 0;
  }

  update(dt: number, now: number): void {
    if (!this.dragging) {
      if (this.autoRotate) this.tYaw += this.autoSpeed * dt;
      else if (this.idleSpeed && now - this.lastActivity > this.idleAfter) {
        this.k = this.base;
        this.tYaw += this.idleSpeed * dt;
      }
      if (Math.abs(this.vYaw) + Math.abs(this.vPitch) > 0.05) {
        this.tYaw += this.vYaw * dt;
        this.tPitch = clamp(this.tPitch + this.vPitch * dt, -89, 89);
        const f = Math.exp(-dt * 3.2);
        this.vYaw *= f;
        this.vPitch *= f;
      }
    }
    const k = damp(dt, this.k);
    this.yaw += (this.tYaw - this.yaw) * k;
    this.pitch += (this.tPitch - this.pitch) * k;
    this.roll += (this.tRoll - this.roll) * k;
    // zoom in log space so in/out feel symmetric
    this.dist = Math.exp(Math.log(this.dist) + (Math.log(this.tDist) - Math.log(this.dist)) * k);
    this.target.lerp(this.tTarget, k);
    if (this.k !== this.base && Math.abs(this.tYaw - this.yaw) < 0.05 && Math.abs(this.tPitch - this.pitch) < 0.05 && !this.dragging) {
      this.k = this.base;
    }
    const yr = this.yaw * DEG, pr = this.pitch * DEG, cp = Math.cos(pr);
    const c = this.camera;
    c.position.set(
      this.target.x + this.dist * Math.sin(yr) * cp,
      this.target.y + this.dist * Math.sin(pr),
      this.target.z + this.dist * Math.cos(yr) * cp,
    );
    c.up.set(0, 1, 0);
    c.lookAt(this.target);
    if (Math.abs(this.roll) > 0.01) c.rotateZ(this.roll * DEG);
    c.updateMatrixWorld();
  }

  /** Relative zoom factor vs the fitted distance (ViewerState.camera.distance). */
  get zoomFactor(): number {
    return this.fitDist / this.dist;
  }

  /** Normalised yaw for display (0..360). */
  get yawDeg(): number {
    return ((this.yaw % 360) + 360) % 360;
  }
}
