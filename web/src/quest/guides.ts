import * as T from 'three';
import type { Piece } from './manipulation';

function corners() {
  const vertices: number[] = [];
  for (let i = 0; i < 8; i++) {
    const v = [1, 2, 4].map(k => i & k ? .5 : -.5);
    for (let j = 0; j < 3; j++) vertices.push(...v, ...v.map((n, k) => k === j ? .66*n : n));
  }
  return new T.BufferGeometry().setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
}

export class Guides {
  readonly brackets = new T.LineSegments(corners(), new T.LineBasicMaterial({ color: 0xffbd65, transparent: true, opacity: .9 }));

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
    this.brackets.geometry.dispose(); this.brackets.material.dispose();
  }
}
