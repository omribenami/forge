import * as T from 'three';
import type { Piece } from './manipulation';

// A fixed 300 mm reference circle. Each long tick marks 30 degrees.
function dial() {
  const vertices: number[] = [];
  function point(i: number, r: number) {
    const theta = Math.PI * i / 180;
    vertices.push(Math.cos(theta)*r, 0, Math.sin(theta)*r);
  }
  for (let i = 0; i < 360; i++) {
    point(i, .15); point(i+1, .15);
    if (i%30 < 21) { point(i, .137); point(i+1, .137); }
    if (!(i%3)) { point(i, .153); point(i, i%30 ? .157 : .166); }
  }
  return new T.BufferGeometry().setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
}

function corners() {
  const vertices: number[] = [];
  for (let i = 0; i < 8; i++) {
    const v = [1, 2, 4].map(k => i & k ? .5 : -.5);
    for (let j = 0; j < 3; j++) vertices.push(...v, ...v.map((n, k) => k === j ? .66*n : n));
  }
  return new T.BufferGeometry().setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
}

export class Guides {
  readonly ring = new T.Group();
  private dial = new T.LineSegments(dial(), new T.LineBasicMaterial({ color: 0x56dfff, transparent: true, opacity: .55, depthWrite: false }));
  private sweep = new T.Mesh(new T.RingGeometry(.168, .172, 48, 1, 0, 1.3), new T.MeshBasicMaterial({ color: 0x8cecff,
    transparent: true, opacity: .8, depthWrite: false, side: T.DoubleSide, toneMapped: false }));
  private glow = new T.Mesh(new T.CircleGeometry(.166, 64), new T.ShaderMaterial({ transparent: true, depthWrite: false, side: T.DoubleSide,
    vertexShader: 'varying vec2 p; void main(){ p = position.xy / .166; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }',
    fragmentShader: 'varying vec2 p; void main(){ float r = length(p); gl_FragColor = vec4(.10,.62,.95, .05 + .22*pow(r,5.)); }' }));
  /** Pinch and carry this to put the bench on a real desk. */
  readonly handle = new T.Mesh(new T.OctahedronGeometry(.011), new T.MeshBasicMaterial({ color: 0xffbd65, toneMapped: false }));
  readonly brackets = new T.LineSegments(corners(), new T.LineBasicMaterial({ color: 0xffbd65, transparent: true, opacity: .9 }));

  constructor() {
    this.ring.position.y = -.177;
    this.sweep.rotation.x = this.glow.rotation.x = -Math.PI / 2;
    this.handle.position.set(.205, 0, .06);
    this.ring.add(this.dial, this.sweep, this.glow, this.handle);
  }

  tick(now: number, busy: boolean) {
    this.dial.rotation.y = now / 26000;
    this.sweep.rotation.z = -now / (busy ? 220 : 1900);
    this.handle.rotation.y = now / 900;
  }

  select(parts: Piece[]) {
    this.brackets.visible = parts.length > 0;
    if (!parts.length) return;
    const [p] = parts;
    if (parts.length === 1) {
      this.brackets.position.copy(p.position);
      this.brackets.quaternion.copy(p.quaternion);
      p.bounds.getSize(this.brackets.scale).multiplyScalar(p.scale.x).addScalar(.008);
      return;
    }
    const box = new T.Box3();
    for (const q of parts) box.union(q.box());
    box.getCenter(this.brackets.position);
    this.brackets.quaternion.identity();
    box.getSize(this.brackets.scale).addScalar(.008);
  }

  dispose() {
    for (const o of [this.dial, this.sweep, this.glow, this.handle, this.brackets]) { o.geometry.dispose(); o.material.dispose(); }
  }
}
