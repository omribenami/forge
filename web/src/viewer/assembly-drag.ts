import * as THREE from 'three';
import { store } from '../store';
import type { PlaygroundTransform } from '../types';
import type { Viewer } from './viewer';
import { pickAssembly } from './perception';

export type DragMode = 'Move' | 'Rotate' | 'Orbit';

// A plane through the picked point keeps the grabbed surface under the cursor
// at every camera angle. Rotate about the part centre, including off-origin STLs.
export function assemblyDrag(viewer: Viewer, mode: () => DragMode, select: (id: string) => void,
  commit: (id: string, pose: Partial<PlaygroundTransform>) => void) {
  const el = viewer.container;
  let active = false;
  el.addEventListener('pointerdown', e => {
    const model = viewer.model;
    const action = mode();
    if (!model?.root.visible || action === 'Orbit' || e.button !== 0 || e.shiftKey || e.ctrlKey || !e.isPrimary) return;
    const { hit, owners, ray } = pickAssembly(viewer, e);
    if (!hit || active) return;
    const id = owners.get(hit.object)!;
    const group = id === 'base' ? model.assembly : viewer.refs.root.getObjectByName('ref-' + id)!;
    const scene = store.playground.value;
    const position = group.position.clone(), rotation = group.rotation.clone();
    const center = id === 'base' ? model.center.clone().multiplyScalar(group.scale.x) : new THREE.Vector3();
    const pivot = center.clone().applyEuler(rotation).add(position);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
      viewer.camera.getWorldDirection(new THREE.Vector3()), hit.point);
    const inverse = model.root.matrixWorld.clone().invert();
    const start = hit.point.clone().applyMatrix4(inverse);
    const rig = viewer.rig;
    e.preventDefault();
    e.stopImmediatePropagation();
    el.setPointerCapture(e.pointerId);
    active = true;
    rig.autoRotate = false;
    rig.vYaw = rig.vPitch = 0;
    rig.touch(true);
    select(id);
    let moved = false;
    function move(ev: PointerEvent) {
      if (ev.pointerId !== e.pointerId || scene !== store.playground.value || model !== viewer.model) return;
      const dx = ev.clientX - e.clientX, dy = ev.clientY - e.clientY;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      moved = true;
      if (action === 'Rotate') {
        const turn = new THREE.Euler(dy * .01, 0, dx * .01);
        group.quaternion.setFromEuler(turn).multiply(new THREE.Quaternion().setFromEuler(rotation));
        group.position.copy(pivot).sub(center.clone().applyQuaternion(group.quaternion));
      } else {
        const c = viewer.canvasRect;
        ray.setFromCamera(new THREE.Vector2((ev.clientX - c.x)*2/c.w-1, 1-(ev.clientY - c.y)*2/c.h), viewer.camera);
        const point = ray.ray.intersectPlane(plane, new THREE.Vector3());
        if (point) group.position.copy(position).add(point.applyMatrix4(inverse).sub(start));
      }
      rig.touch(true);
    }
    function end(ev: PointerEvent) {
      if (ev.pointerId !== e.pointerId) return;
      active = false;
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('lostpointercapture', end);
      if (!moved || model !== viewer.model) return;
      const pose = {
        position: group.position.toArray(),
        rotation: [group.rotation.x, group.rotation.y, group.rotation.z].map(THREE.MathUtils.radToDeg) as [number, number, number],
      };
      // Restore the authoritative pose before saving, including on cancel or a failed PUT.
      if (scene !== store.playground.value) {
        const current = store.playground.value?.refs.find(r => r.id === id);
        if (current) {
          group.position.fromArray(current.position);
          group.rotation.set(...current.rotation.map(THREE.MathUtils.degToRad) as [number, number, number]);
        }
        return;
      }
      group.position.copy(position);
      group.rotation.copy(rotation);
      if (ev.type === 'pointerup') commit(id, pose);
    }
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('lostpointercapture', end);
  }, true);
}
