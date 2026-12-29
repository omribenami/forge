// In the workbench frame, +X is right, +Y up and -Z away. Distances are metres.
// Bake source transforms once so even offset, nested meshes have a uniform metric.
import * as T from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { bakeAway, forget } from './heavy';
import { Holo } from './hologram';
import { Magnet } from './magnet';
import { bake, geometryOf, type Baked, type Facet, type Raw } from './tasks';

const V = T.Vector3;
const Q = T.Quaternion;
export class Piece extends T.Group {
  readonly surfaces: { mesh: T.Mesh; tree: MeshBVH }[] = [];
  readonly bounds = new T.Box3();
  readonly home = new V();
  readonly paint: Holo;
  links = new Set([this] as Piece[]);
  /** The model or reference this piece came with. */
  owner = '';
  frozen = false;

  constructor(readonly key: string, label: string, color: string, readonly modelId?: string) {
    super();
    this.name = label;
    this.paint = new Holo(color);
  }

  /** Flat faces and surface points for the magnet, in mm. `origin` is where the mm frame sits in the piece. */
  facets: Facet[] = [];
  samples: Float32Array = new Float32Array();
  readonly origin = new V();

  // Mesh coordinates stay in mm for precision. All interactions happen on the centred parent.
  private static raw(meshes: T.Mesh[], transform: T.Matrix4): Raw[] {
    const flat = (at?: T.BufferAttribute | T.InterleavedBufferAttribute) => {
      if (!at) return;
      const out = new Float32Array(at.count * 3);
      for (let i = 0; i < at.count; i++) { out[i*3] = at.getX(i); out[i*3+1] = at.getY(i); out[i*3+2] = at.getZ(i); }
      return out;
    };
    return meshes.map(({ geometry: g, matrixWorld }) => ({ id: T.MathUtils.generateUUID(), position: flat(g.attributes.position)!, normal: flat(g.attributes.normal),
      index: g.index ? new Uint32Array(g.index.array) : undefined, matrix: transform.clone().multiply(matrixWorld).toArray() }));
  }
  build(meshes: T.Mesh[], transform: T.Matrix4, edges = false) {
    return this.assemble(bake({ list: Piece.raw(meshes, transform), edges }));
  }
  /** The same, prepared off the display thread. */
  async buildAway(meshes: T.Mesh[], transform: T.Matrix4, edges = false) {
    return this.assemble(await bakeAway(Piece.raw(meshes, transform), edges));
  }

  private assemble({ meshes, facets, samples }: Baked) {
    const edges = meshes.some(m => m.edges);
    this.facets = facets;
    this.samples = samples;
    for (const m of meshes) {
      const { geometry, tree } = geometryOf(m);
      geometry.uuid = m.id;
      geometry.computeBoundingBox();
      this.bounds.union(geometry.boundingBox!);
      const mesh = new T.Mesh(geometry, this.paint.fill);
      this.add(mesh);
      this.surfaces.push({ mesh, tree });
      if (m.edges) mesh.add(new T.LineSegments(new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(m.edges, 3)), this.paint.edge));
    }
    this.paint.lined = edges;
    this.paint.span(this.bounds);
    const center = this.bounds.getCenter(new V());
    this.home.copy(center).multiplyScalar(.001);
    this.bounds.translate(center.negate());
    this.bounds.min.multiplyScalar(.001);
    this.bounds.max.multiplyScalar(.001);
    for (const { mesh } of this.surfaces) {
      mesh.position.copy(center).multiplyScalar(.001);
      mesh.scale.setScalar(.001);
    }
    this.origin.copy(center).multiplyScalar(.001);
    this.position.copy(this.home);
    return this;
  }

  /** Same geometry, own pose, colour and identity. */
  twin(key: string) {
    const p = new Piece(key, this.name, '#' + this.paint.color.getHexString(), this.modelId);
    for (const { mesh, tree } of this.surfaces) {
      const m = new T.Mesh(mesh.geometry, p.paint.fill);
      m.position.copy(mesh.position);
      m.scale.copy(mesh.scale);
      for (const line of mesh.children) if (line instanceof T.LineSegments) m.add(new T.LineSegments(line.geometry, p.paint.edge));
      p.add(m);
      p.surfaces.push({ mesh: m, tree });
    }
    p.bounds.copy(this.bounds);
    p.home.copy(this.home);
    p.facets = this.facets;
    p.samples = this.samples;
    p.origin.copy(this.origin);
    p.paint.lined = this.paint.lined;
    p.paint.uniforms.uSpan.value.copy(this.paint.uniforms.uSpan.value);
    p.paint.uniforms.uCell.value = this.paint.uniforms.uCell.value;
    p.position.copy(this.position);
    p.quaternion.copy(this.quaternion);
    p.scale.copy(this.scale);
    return p;
  }

  dispose() {
    this.removeFromParent();
    this.paint.dispose();
    forget(this.surfaces.map(s => s.mesh.geometry.uuid));
    for (const { mesh } of this.surfaces) {
      mesh.geometry.dispose();
      for (const line of mesh.children) if (line instanceof T.LineSegments) line.geometry.dispose();
    }
  }

  /** How far a point is from the surface, negative inside, and which way the surface faces there. */
  touch(point: T.Vector3, reach: number): { at: T.Vector3; distance: number; normal: T.Vector3 } | undefined {
    this.updateMatrix();
    let found: { at: T.Vector3; distance: number; normal: T.Vector3 } | undefined;
    const [a, b, c] = [new V(), new V(), new V()];
    for (const { mesh, tree } of this.surfaces) {
      mesh.updateMatrix();
      const m = this.matrix.clone().multiply(mesh.matrix), scale = this.scale.x * .001, local = point.clone().applyMatrix4(m.clone().invert());
      const hit = tree.closestPointToPoint(local, undefined, 0, reach / scale);
      if (!hit || (found && hit.distance * scale >= Math.abs(found.distance))) continue;
      const { index, attributes: { position } } = mesh.geometry, f = hit.faceIndex * 3;
      a.fromBufferAttribute(position, index!.getX(f)); b.fromBufferAttribute(position, index!.getX(f + 1)).sub(a); c.fromBufferAttribute(position, index!.getX(f + 2)).sub(a);
      const normal = b.clone().cross(c).normalize(), inside = local.sub(hit.point).dot(normal) < 0;
      found = { at: hit.point.clone().applyMatrix4(m), distance: hit.distance * scale * (inside ? -1 : 1), normal: normal.applyQuaternion(this.quaternion) };
    }
    return found;
  }

  box() {
    this.updateMatrix();
    return this.bounds.clone().applyMatrix4(this.matrix);
  }
}

/** `at` receives the surface point under the hand. */
export function pick(parts: Piece[], point: T.Vector3, ray: T.Ray, at?: T.Vector3) {
  let near = .035, far = 3;
  let target: Piece | undefined;
  const cursor = new V();
  for (const part of parts) {
    if (!part.visible) continue;
    const box = part.box();
    if (box.distanceToPoint(point) > near && (near < .035 || !ray.intersectsBox(box))) continue;
    if (!part.surfaces.length) { // Line-based toolpath.
      if (box.distanceToPoint(point) < near || ray.intersectBox(box, cursor)) target = part;
      continue;
    }
    for (const { mesh, tree } of part.surfaces) {
      mesh.updateMatrix();
      const inverse = part.matrix.clone().multiply(mesh.matrix).invert();
      const scale = part.scale.x * .001;
      const close = tree.closestPointToPoint(point.clone().applyMatrix4(inverse), undefined, .1, near / scale);
      if (close && close.distance * scale < near) {
        near = close.distance * scale;
        target = part;
        at?.copy(close.point).applyMatrix4(part.matrix.clone().multiply(mesh.matrix));
      }
      if (near < .035) continue;
      const hit = tree.raycastFirst(ray.clone().applyMatrix4(inverse), T.DoubleSide, 0, far / scale);
      if (hit && hit.distance * scale < far) {
        far = hit.distance * scale;
        target = part;
        at?.copy(hit.point).applyMatrix4(part.matrix.clone().multiply(mesh.matrix));
      }
    }
  }
  return target;
}

/** Surface pairs that might cross. Touching faces are tolerated (each side is tested 0.4% small). */
export function suspects(moving: Iterable<Piece>, fixed: Piece[]) {
  const own = new Set(moving), pieces: [Piece, Piece][] = [];
  const pairs: { a: string; b: string; relative: number[]; tag: number; shapes: T.BufferGeometry[] }[] = [];
  for (const part of own) for (const target of fixed) {
    if (own.has(target) || !target.visible || !part.box().intersectsBox(target.box())) continue;
    const tag = pieces.push([part, target]) - 1;
    for (const { mesh } of part.surfaces) {
      mesh.updateMatrix();
      const shrunk = part.matrix.clone().scale(new V(.996, .996, .996)).multiply(mesh.matrix).invert();
      for (const { mesh: other } of target.surfaces) {
        other.updateMatrix();
        pairs.push({ a: mesh.geometry.uuid, b: other.geometry.uuid, tag, shapes: [mesh.geometry, other.geometry],
          relative: shrunk.clone().multiply(target.matrix).multiply(other.matrix).toArray() });
      }
    }
  }
  return { pieces, pairs };
}

export type Grip = { point: T.Vector3; wrist: T.Quaternion };
export type Side = 'left' | 'right';
export function pinched(distance: number, held: boolean) {
  return distance < (held ? .032 : .019);
}

export function transform(parts: Iterable<T.Object3D>, pivot: T.Vector3, end: T.Vector3, turn = new Q(), factor = 1) {
  for (const part of parts) {
    part.position.sub(pivot).multiplyScalar(factor).applyQuaternion(turn).add(end);
    part.quaternion.premultiply(turn).normalize();
    part.scale.multiplyScalar(factor);
  }
}

export class Grab {
  readonly magnet = new Magnet();
  /** How far the hand has carried the piece since it closed. */
  moved = 0;
  private initial: [T.Object3D, T.Matrix4][] = [];
  readonly hands = new Map<Side, Grip>();
  private start: Grip[] = [];

  constructor(readonly parts: Set<T.Object3D>) {}

  // Rebase whenever a hand arrives or leaves, avoiding jumps at handoff.
  rebase() {
    this.magnet.reset();
    this.moved = 0;
    this.start = [...this.hands.values()];
    this.initial = [...this.parts].map(p => {
      p.updateMatrix();
      return [p, p.matrix.clone()];
    });
  }

  move() {
    const [a, b] = this.start;
    const [c, d] = this.hands.values();
    const pivot = a.point.clone(), end = c.point.clone();
    const turn = c.wrist.clone().multiply(a.wrist.clone().invert());
    let factor = 1;
    if (b && d) {
      const before = b.point.clone().sub(pivot), after = d.point.clone().sub(end);
      if (before.length() < .025) { this.rebase(); return; }
      if (after.length() < .025) return;
      // Steadying a part or passing it on is not resizing: the size holds until the hands clearly part or close.
      const wide = before.length(), by = after.length() - wide, slack = Math.max(.02, wide * .12);
      factor = T.MathUtils.clamp(1 + Math.sign(by) * Math.max(0, Math.abs(by) - slack) / wide, .05, 20);
      turn.setFromUnitVectors(before.normalize(), after.normalize());
      pivot.lerp(b.point, .5);
      end.lerp(d.point, .5);
    }
    for (const [part, matrix] of this.initial) matrix.decompose(part.position, part.quaternion, part.scale);
    transform(this.parts, pivot, end, turn, factor);
    this.moved = Math.max(this.moved, pivot.distanceTo(end), turn.angleTo(new Q()) * .06);
  }
}
