// Playground reference objects: catalog primitives (surface, box, cylinder, sphere), a stylised game
// controller proxy and library models used as context. Refs live in the model's content space
// (printer mm, Z up) and are mounted under the ModelView normalising root, so they inherit exactly
// the model's Z-up mm → Y-up transform and sit where the scene says they sit relative to the part.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { api } from '../net/api';
import type { Model, PlaygroundRef, PlaygroundScene } from '../types';
import type { ModelView } from './model';
import { revealPlane, sectionPlane } from './shared';
import { lineMaterial, hologramMaterial } from './materials';
import { env } from '../env';

export const REF_PALETTE = ['#4ade80', '#f8fafc', '#f472b6', '#fb923c', '#a78bfa', '#22d3ee', '#facc15', '#94a3b8'];

const DEFAULT_SIZE: Record<string, [number, number, number]> = {
  surface: [200, 200, 2],
  box: [40, 40, 40],
};

function refMaterial(color: string): THREE.Material {
  if (env.playground) {
    const material = hologramMaterial(new THREE.Color(color));
    material.uniforms.uOpacity.value = 0.75;
    return material;
  }
  return new THREE.MeshStandardMaterial({
    color,
    emissive: color,
    emissiveIntensity: 0.6,    // reads in its own colour from every angle, lit side or not
    transparent: false,
    opacity: 1,
    roughness: 0.5,
    metalness: 0.1,
    side: THREE.DoubleSide,
    depthWrite: true,
    clippingPlanes: [revealPlane, sectionPlane],
    clipShadows: true,
  });
}

function noPick(o: THREE.Object3D): void {
  o.traverse((c) => { c.raycast = () => {}; });
}

/** Stylised Xbox-style controller proxy, mm, face up (+Z), ~150 × 100 × 55. */
function buildController(mat: THREE.Material): THREE.Group {
  const g = new THREE.Group();
  const add = (geo: THREE.BufferGeometry, x: number, y: number, z: number,
                sx = 1, sy = 1, sz = 1, rz = 0, rx = 0) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.scale.set(sx, sy, sz);
    m.rotation.set(rx, 0, rz);
    g.add(m);
  };
  const unit = new THREE.SphereGeometry(1, 20, 14);
  // body: wide ellipsoid
  add(unit, 0, 8, 0, 74, 40, 21);
  // grips: splayed downward ellipsoids
  add(unit, -46, -30, -4, 24, 46, 21, 0.35);
  add(unit, 46, -30, -4, 24, 46, 21, -0.35);
  // shoulder bumpers along the back edge
  const bumper = new THREE.BoxGeometry(52, 10, 12);
  add(bumper, -32, 44, 8, 1, 1, 1, 0.18);
  add(bumper, 32, 44, 8, 1, 1, 1, -0.18);
  // thumbsticks: stick + cap
  const stick = new THREE.CylinderGeometry(6, 7, 12, 16);
  stick.rotateX(Math.PI / 2);
  const cap = new THREE.CylinderGeometry(9.5, 8.5, 4, 18);
  cap.rotateX(Math.PI / 2);
  add(stick, -30, 12, 20);
  add(cap, -30, 12, 27);
  add(stick, 26, -16, 20);
  add(cap, 26, -16, 27);
  // d-pad (left) and action buttons (right)
  const dpadH = new THREE.BoxGeometry(24, 8, 4);
  const dpadV = new THREE.BoxGeometry(8, 24, 4);
  add(dpadH, -30, -16, 21);
  add(dpadV, -30, -16, 21);
  const btnGeo = new THREE.CylinderGeometry(4.2, 4.2, 4, 14);
  btnGeo.rotateX(Math.PI / 2);
  add(btnGeo, 30, 16, 22); add(btnGeo, 38, 8, 22); add(btnGeo, 22, 8, 22); add(btnGeo, 30, 0, 22);
  // home + menu dots
  const dot = new THREE.CylinderGeometry(3, 3, 3, 12);
  dot.rotateX(Math.PI / 2);
  add(dot, 0, 22, 21);
  noPick(g);
  return g;
}

/** Primitive geometry for one ref, centred on the ref's origin (content space, Z up). */
export function buildPrimitive(ref: PlaygroundRef, mat: THREE.Material): THREE.Object3D {
  const shape = ref.shape;
  if (shape === 'controller') return buildController(mat);
  if (shape === 'cylinder') {
    const r = Math.max(0.1, ref.radius ?? 10);
    const hgt = Math.max(0.1, ref.height ?? 5);
    const geo = new THREE.CylinderGeometry(r, r, hgt, 48);
    geo.rotateX(Math.PI / 2); // cylinder axis along content Z
    const m = new THREE.Mesh(geo, mat);
    return m;
  }
  if (shape === 'sphere') {
    const r = Math.max(0.1, ref.radius ?? 10);
    return new THREE.Mesh(new THREE.SphereGeometry(r, 32, 24), mat);
  }
  // surface / box / anything with a size
  const [sx, sy, sz] = ref.size || DEFAULT_SIZE[shape] || DEFAULT_SIZE.box;
  const geo = new THREE.BoxGeometry(Math.max(0.1, sx), Math.max(0.1, sy), Math.max(0.1, sz));
  const mesh = new THREE.Mesh(geo, mat);
  if (shape === 'surface' && !env.playground) {
    // faint grid on the top face so orientation reads (content space is Z up: the GridHelper
    // already lies in XZ, so it must NOT be rotated)
    const grid = new THREE.GridHelper(Math.max(sx, sy), 8, '#46d9ff', '#2a4a60');
    const gm = grid.material as THREE.Material;
    gm.transparent = true;
    gm.opacity = 0.25;
    grid.position.z = sz / 2 + 0.05;
    noPick(grid);
    mesh.add(grid);
  }
  return mesh;
}

/** Crisp edges over a primitive (not the controller or context models). */
function addEdges(obj: THREE.Object3D, color: THREE.Color, ref: PlaygroundRef): void {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh || !mesh.geometry || ref.shape === 'controller') return;
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 24), lineMaterial(color, 0.55));
  edges.raycast = () => {};
  mesh.add(edges);
}

export class RefsView {
  /** Mounted under the ModelView root so refs inherit the model normalisation. */
  readonly root = new THREE.Group();
  private mountedOn: ModelView | null = null;
  private lastJson = '';
  onLoaded: (() => void) | null = null;
  onError: ((label: string) => void) | null = null;
  onProgress: (() => void) | null = null;

  constructor() {
    this.root.name = 'playground-refs';
  }

  get count(): number { return this.root.children.length; }

  sync(scene: PlaygroundScene | null, mv: ModelView | null): void {
    if (!scene?.refs.length || !mv || (scene.model_id && scene.model_id !== mv.info.id)) {
      this.unmount();
      return;
    }
    const json = JSON.stringify(scene.refs);
    if (this.mountedOn === mv && json === this.lastJson) return;
    if (this.mountedOn !== mv) {
      this.unmount();
      this.mountedOn = mv;
      mv.root.add(this.root);
    }
    // Keep loaded and in-flight meshes alive when siblings change.
    const old = new Map(this.root.children.map(g => [g.name, g]));
    for (const [i, ref] of scene.refs.entries()) {
      const name = 'ref-' + ref.id;
      const tint = ref.color || REF_PALETTE[i % REF_PALETTE.length];
      const key = JSON.stringify([ref.shape, ref.model_id, ref.size, ref.radius, ref.height]);
      const prior = old.get(name);
      const reuse = prior?.userData.key === key && !prior.userData.retry;
      const group = reuse ? prior! : new THREE.Group();
      group.name = name;
      group.userData.key = key;
      group.position.fromArray(ref.position);
      group.rotation.set(...ref.rotation.map(THREE.MathUtils.degToRad) as [number, number, number]);
      group.scale.setScalar(ref.scale);
      group.visible = ref.visible !== false;
      this.root.add(group);
      const color = new THREE.Color(tint);
      if (reuse) {
        old.delete(name);
        if (group.userData.tint !== tint) group.traverse(o => {
          if (!(o instanceof THREE.Mesh || o instanceof THREE.LineSegments)) return;
          const mat = o.material;
          mat.uniforms?.uColor?.value.copy(color);
          mat.color?.copy(color);
          mat.emissive?.copy(color);
        });
        group.userData.tint = tint;
        continue;
      }
      group.userData.tint = tint;
      if (ref.shape === 'model') {
        void this.loadContextModel(ref, group);
      } else {
        const prim = buildPrimitive(ref, refMaterial('#' + color.getHexString()));
        if ((prim as THREE.Mesh).isMesh) addEdges(prim, color, ref);
        noPick(prim);
        group.add(prim);
      }
    }
    for (const group of old.values()) this.dispose(group);
    this.lastJson = json;
  }

  retry(id: string, scene: PlaygroundScene, mv: ModelView): void {
    const group = this.root.getObjectByName('ref-' + id);
    if (!group?.userData.failed) return;
    group.userData.retry = true;
    this.lastJson = '';
    this.sync(scene, mv);
    this.onProgress?.();
  }

  /** A library model as context: fetched, centred on its own bounds, ghosted in the ref tint. */
  private async loadContextModel(ref: PlaygroundRef, group: THREE.Object3D): Promise<void> {
    const id = ref.model_id;
    if (!id) return;
    try {
      const info = await api.get<Model>(`/api/models/${encodeURIComponent(id)}`);
      const buf = await api.binary(info.glb_url || `/api/models/${encodeURIComponent(id)}/glb`);
      if (group.parent !== this.root) return;
      const gltf = await new GLTFLoader().parseAsync(buf, '');
      if (group.parent !== this.root) { this.dispose(gltf.scene); return; }
      const scene = gltf.scene;
      const box = new THREE.Box3().setFromObject(scene, true);
      if (box.isEmpty() || !Number.isFinite(box.min.length() + box.max.length())) {
        this.dispose(scene);
        throw new Error('Invalid geometry');
      }
      const center = box.getCenter(new THREE.Vector3());
      const mat = refMaterial(group.userData.tint);
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) {
          if (!m.geometry.hasAttribute('normal')) {
            if (m.geometry.index && m.geometry.index.count < 300000) m.geometry = m.geometry.toNonIndexed();
            m.geometry.computeVertexNormals();
          }
          m.material = mat;
        }
      });
      const inner = new THREE.Group();
      inner.position.copy(center).negate();
      inner.add(scene);
      noPick(inner);
      group.add(inner);
      this.onLoaded?.();
    } catch {
      if (group.parent === this.root) {
        group.userData.failed = true;
        this.onError?.(ref.label || id);
      }
    } finally {
      if (group.parent === this.root) this.onProgress?.();
    }
  }

  unmount(): void {
    this.mountedOn = null;
    this.lastJson = '';
    this.root.removeFromParent();
    for (const group of [...this.root.children]) this.dispose(group);
  }

  private dispose(group: THREE.Object3D): void {
    group.removeFromParent();
    group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      const mat = m.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
      else if (mat) mat.dispose();
    });
  }
}

/** Park a new part to the right of the visible assembly in source millimetres. */
export function beside(view: ModelView, refs: PlaygroundRef[], models: Model[], width: number | PlaygroundRef): [number, number, number] {
  view.assembly.updateMatrix();
  const box = view.bounds.clone().applyMatrix4(view.assembly.matrix);
  const center = box.getCenter(new THREE.Vector3());
  let edge = box.max.x;
  function halfWidth(ref: PlaygroundRef) {
    const dims = models.find(m => m.id === ref.model_id)?.analysis?.bbox_mm;
    const size = dims ? [dims.x, dims.y, dims.z] : ref.size || (ref.shape === 'controller'
      ? [160, 160, 60] : ref.radius ? [ref.radius * 2, ref.radius * 2, ref.height ?? ref.radius * 2] : [100, 100, 100]);
    const bounds = new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3().fromArray(size));
    const rotation = new THREE.Euler(...ref.rotation.map(THREE.MathUtils.degToRad) as [number, number, number]);
    bounds.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(rotation));
    return bounds.max.x * ref.scale;
  }
  for (const ref of refs) {
    if (ref.visible) edge = Math.max(edge, ref.position[0] + halfWidth(ref));
  }
  return [edge + (typeof width === 'number' ? width / 2 : halfWidth(width)) + 10, center.y, center.z];
}
