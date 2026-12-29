import * as T from 'three';
import { Card, INK } from './card';
import type { Stick } from './magnet';

const V = T.Vector3;
const light = (color: number, opacity: number) => new T.MeshBasicMaterial({ color, opacity, transparent: true,
  blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide, toneMapped: false });
function free(root: T.Object3D) {
  root.traverse(o => { if (o instanceof T.Mesh || o instanceof T.LineSegments || o instanceof T.Points) { o.geometry.dispose(); (o.material as T.Material).dispose(); } });
}

/** Short-lived points for contact, disposal and reconstruction. One draw call. */
export class Sparks {
  private static N = 360;
  private position = new Float32Array(Sparks.N * 3);
  private color = new Float32Array(Sparks.N * 3);
  private speed = new Float32Array(Sparks.N * 3);
  private life = new Float32Array(Sparks.N);
  private tint = Array.from({ length: Sparks.N }, () => new T.Color());
  private next = 0;
  readonly points: T.Points<T.BufferGeometry, T.ShaderMaterial>;
  constructor() {
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.BufferAttribute(this.position, 3));
    g.setAttribute('color', new T.BufferAttribute(this.color, 3));
    // Light only: the sparks never write alpha. In passthrough any alpha hides the room, so a spark
    // that has faded to black would hang in the air as a black square.
    this.points = new T.Points(g, new T.ShaderMaterial({ transparent: true, depthWrite: false, toneMapped: false,
      blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneFactor, blendSrcAlpha: T.ZeroFactor, blendDstAlpha: T.OneFactor,
      uniforms: { uSize: { value: 0 } },
      vertexShader: `attribute vec3 color; varying vec3 vColor; uniform float uSize;
        void main() { vColor = color; vec4 p = modelViewMatrix * vec4(position, 1.); gl_Position = projectionMatrix * p;
          gl_PointSize = dot(color, vec3(1.)) < .004 ? 0. : uSize * projectionMatrix[1][1] / max(.05, -p.z);
          if (dot(color, vec3(1.)) < .004) gl_Position = vec4(2., 2., 2., 1.); }`,
      fragmentShader: `varying vec3 vColor; void main() { float r = length(gl_PointCoord - .5) * 2.;
          gl_FragColor = vec4(vColor * smoothstep(1., .1, r), 1.);
          #include <colorspace_fragment>
        }` }));
    this.points.onBeforeRender = (renderer) => {
      const target = renderer.getRenderTarget();
      this.points.material.uniforms.uSize.value = .0035 * (target ? target.height : renderer.domElement.height) / 2;
      this.points.material.uniformsNeedUpdate = true;
    };
    this.points.frustumCulled = false;
    this.points.visible = false;
  }
  burst(at: T.Vector3, n: number, spread: number, color: number, drift = new V()) {
    for (let k = 0; k < n; k++) {
      const i = this.next = (this.next + 1) % Sparks.N, d = new V().randomDirection().multiplyScalar(spread * (.3 + Math.random()));
      at.toArray(this.position, i * 3);
      d.add(drift).toArray(this.speed, i * 3);
      this.life[i] = .5 + Math.random() * .5;
      this.tint[i].set(color);
    }
  }
  tick(dt: number) {
    const { position, color, speed, life } = this;
    const alive = life.some(t => t > 0);
    if (!alive && !this.points.visible) return;
    this.points.visible = alive;
    for (let i = 0; i < Sparks.N; i++) {
      life[i] = Math.max(0, life[i] - dt);
      for (let a = 0; a < 3; a++) { position[i*3+a] += speed[i*3+a] * dt; speed[i*3+a] *= 1 - 2 * dt; }
      const k = Math.min(1, life[i] * 2);
      color[i*3] = this.tint[i].r * k; color[i*3+1] = this.tint[i].g * k; color[i*3+2] = this.tint[i].b * k;
    }
    this.points.geometry.attributes.position.needsUpdate = this.points.geometry.attributes.color.needsUpdate = true;
  }
  dispose() { free(this.points); }
}

/** The disposal field. It opens only while something disposable is in hand. */
export class Portal {
  readonly root = new T.Group();
  private label = new Card(.15, .035, 512, 100);
  private rings: T.Mesh[] = [];
  private shown = 0;
  hot = false;
  constructor() {
    this.root.position.set(.56, .02, -.02);
    this.root.rotation.y = -.55;
    for (let i = 0; i < 5; i++) {
      const m = new T.Mesh(new T.RingGeometry(.092 - i * .017, .0945 - i * .017, 56, 1, 0, Math.PI * (1.55 + i * .08)), light(0xff7a35, .85));
      m.position.z = -i * .014;
      this.rings.push(m);
      this.root.add(m);
    }
    this.root.add(new T.Mesh(new T.CircleGeometry(.088, 48), light(0xff4a12, .10)));
    this.label.draw('x', c => { this.label.text('RELEASE TO DISCARD', 256, 78, 50, INK.amber, 500, 'center'); c.globalAlpha = 1; });
    this.label.plane.position.y = -.125;
    this.root.add(this.label.plane);
    this.root.visible = false;
  }
  inside(p: T.Vector3) { return this.shown > .5 && p.distanceTo(this.root.position) < .125; }
  tick(dt: number, on: boolean) {
    this.shown += ((on ? 1 : 0) - this.shown) * Math.min(1, dt * 9);
    this.root.visible = this.shown > .02;
    this.root.scale.setScalar(Math.max(.001, this.shown * (this.hot ? 1.18 : 1)));
    this.rings.forEach((m, i) => { m.rotation.z += dt * (i % 2 ? -1 : 1) * (this.hot ? 5 : 1.1) * (1 + i * .3); });
  }
  dispose() { this.label.dispose(); free(this.root); }
}

const AMBER = new T.Color(0xffa040);
/** Lights up the face a carried piece is sticking to. */
export class Contact {
  readonly root = new T.Group();
  private fill = new T.Mesh(new T.PlaneGeometry(2, 2), light(0x2fffb0, .16));
  private rim = new T.LineLoop(new T.BufferGeometry().setFromPoints([new V(-1,-1), new V(1,-1), new V(1,1), new V(-1,1)]),
    new T.LineBasicMaterial({ color: 0x9bffe0, transparent: true, depthTest: false }));
  constructor() { this.root.add(this.fill, this.rim); this.root.visible = false; this.root.matrixAutoUpdate = false; this.fill.material.depthTest = false; }
  tick(now: number, stick?: Stick) {
    const s = stick?.spot;
    this.root.visible = !!s;
    if (!s) return;
    this.root.matrix.makeBasis(s.u.clone().multiplyScalar(s.hu), s.v.clone().multiplyScalar(s.hv), s.u.clone().cross(s.v)).setPosition(s.c);
    this.root.matrixWorldNeedsUpdate = true;
    // Green at rest, amber and fading as the pull grows.
    const pull = Math.min(1, Math.max(0, s ? stick!.strain : 0));
    this.rim.material.color.set(0x9bffe0).lerp(AMBER, pull);
    this.fill.material.color.set(0x2fffb0).lerp(AMBER, pull);
    this.fill.material.opacity = (.14 + .07 * Math.sin(now / 140)) * (1 - .6 * pull);
  }
  dispose() { free(this.fill); this.rim.geometry.dispose(); this.rim.material.dispose(); }
}

/** Data that hangs beside the part in question, tied to it by a hairline. */
export class Callout {
  readonly root = new T.Group();
  readonly card = new Card(.20, .092, 768);
  private lead = new T.Line(new T.BufferGeometry().setFromPoints([new V(), new V(), new V()]),
    new T.LineBasicMaterial({ color: 0x6fe6ff, transparent: true, opacity: .8, depthTest: false }));
  private shown = 0;
  constructor() { this.card.pace = 150; this.lead.frustumCulled = false; this.lead.renderOrder = 109; this.root.add(this.lead, this.card.plane); }
  tick(dt: number, on: boolean, box: T.Box3 | undefined, face: T.Quaternion) {
    this.shown += ((on && box ? 1 : 0) - this.shown) * Math.min(1, dt * (on ? 10 : 3));
    this.root.visible = this.shown > .02;
    if (!box || !this.root.visible) return;
    const right = new V(1,0,0).applyQuaternion(face), top = new V().copy(box.max);
    const half = box.getSize(new V()).length() / 2, centre = box.getCenter(new V());
    const anchor = centre.clone().addScaledVector(right, -half * .55).setY(Math.min(top.y, centre.y + half * .45));
    const elbow = centre.clone().addScaledVector(right, -Math.min(.30, half + .035)).setY(centre.y + Math.min(.20, half * .8 + .02));
    elbow.x = Math.max(elbow.x, -.24);
    this.card.plane.position.lerp(elbow.clone().addScaledVector(right, -.10), this.shown < .1 ? 1 : Math.min(1, dt * 12));
    this.card.plane.quaternion.copy(face);
    this.card.plane.material.opacity = (this.lead.material as T.LineBasicMaterial).opacity = this.shown;
    const end = this.card.plane.position.clone().addScaledVector(right, .10), p = this.lead.geometry.attributes.position;
    p.setXYZ(0, ...anchor.toArray()); p.setXYZ(1, ...end.clone().addScaledVector(right, .02).toArray()); p.setXYZ(2, ...end.toArray());
    p.needsUpdate = true;
  }
  dispose() { this.card.dispose(); this.lead.geometry.dispose(); this.lead.material.dispose(); }
}

/** The fully virtual laboratory: open country at night. Nothing stands near, and the horizon is far away. */
export function laboratory() {
  const root = new T.Group();
  const dome = new T.Mesh(new T.SphereGeometry(44, 48, 32), new T.ShaderMaterial({ side: T.BackSide, depthWrite: false,
    vertexShader: 'varying vec3 p; void main(){ p = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }',
    fragmentShader: `varying vec3 p; void main(){ float h = max(p.y, 0.);
      vec3 c = mix(vec3(.012,.055,.085), vec3(.0015,.006,.016), smoothstep(0.,.55,h));
      c += vec3(.03,.16,.22) * exp(-abs(p.y) * 22.) + vec3(.010,.045,.065) * exp(-h * 5.);
      gl_FragColor = vec4(c * 1.4, 1.);
    }` }));
  dome.renderOrder = -10;
  // The ground runs to the horizon and dissolves in its light.
  const floor = new T.Mesh(new T.CircleGeometry(43, 96).rotateX(-Math.PI / 2), new T.ShaderMaterial({ transparent: true, depthWrite: false,
    vertexShader: 'varying vec2 p; void main(){ p = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }',
    fragmentShader: `varying vec2 p;
      float lines(float s) { vec2 q = p / s, f = fwidth(q), a = abs(fract(q - .5) - .5); vec2 l = 1. - smoothstep(f * .4, f * 1.4, a); return max(l.x, l.y) * (1. - smoothstep(.15, .5, max(f.x, f.y))); }
      void main(){ float r = length(p), ring = smoothstep(.02, .0, abs(fract(r / 6. + .5) - .5) * 6.) * .25;
        gl_FragColor = vec4(.13,.55,.75, (lines(1.) * .22 + lines(5.) * .30 + ring) * exp(-r / 14.)); }` }));
  floor.renderOrder = -9;
  // Stars, further than anything else: they give the eyes something far to rest on.
  const n = 900, at = new Float32Array(n * 3), v = new V();
  for (let i = 0; i < n; i++) { v.randomDirection(); v.y = Math.abs(v.y) * .96 + .04; v.normalize().multiplyScalar(42).toArray(at, i * 3); }
  const stars = new T.Points(new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(at, 3)),
    new T.PointsMaterial({ color: 0x9fdcf5, size: 2, sizeAttenuation: false, transparent: true, opacity: .55, depthWrite: false }));
  stars.renderOrder = -9;
  root.add(dome, floor, stars);
  root.visible = false;
  return { root, dispose: () => free(root) };
}
