import * as THREE from 'three';
import { env } from '../env';
import { api, errText } from '../net/api';
import { store } from '../store';
import type { Viewer } from './viewer';
import type { Link } from '../net/link';

type Mark = { part: string; mesh: THREE.Mesh; point: THREE.Vector3; normal: THREE.Vector3; pin: THREE.Sprite };
type Request = { key: string; display?: string; views: boolean };

export function pickAssembly(viewer: Viewer, e: PointerEvent) {
  const model = viewer.model!;
  const c = viewer.canvasRect;
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2((e.clientX-c.x)*2/c.w-1, 1-(e.clientY-c.y)*2/c.h), viewer.camera);
  model.root.updateWorldMatrix(true, true);
  const hits: THREE.Intersection[] = [];
  const owners = new Map<THREE.Object3D, string>();
  for (const root of [model.assembly, ...viewer.refs.root.children]) {
    root.traverseVisible(o => {
      if (!(o instanceof THREE.Mesh) || o.material.colorWrite === false) return;
      owners.set(o, root === model.assembly ? 'base' : root.name.slice(4));
      // References normally opt out of the viewer's part-selection raycaster.
      THREE.Mesh.prototype.raycast.call(o, ray, hits);
    });
  }
  const hit = hits.sort((a,b) => a.distance-b.distance)[0];
  return { hit, owners, ray };
}

export function perception(viewer: Viewer, link: Link, controls: HTMLElement, selected: () => string) {
  let armed = false;
  let marks: Mark[] = [];
  const pick = document.createElement('button');
  const clear = document.createElement('button');
  pick.className = clear.className = 'pg-button';
  clear.textContent = 'Clear points';
  const mate = document.createElement('button');
  mate.className = 'pg-button';
  mate.textContent = 'Align faces';
  const feedback = document.createElement('small');
  controls.append(pick, clear, mate, feedback);
  mate.onclick = async () => {
    if (!viewer.model) return;
    const focus = state();
    if (focus.picks.length !== 2 || focus.picks[0].part === focus.picks[1].part) return;
    const ref = focus.picks.find(p => p.part === focus.selected && p.part !== 'base')
      ?? focus.picks.find(p => p.part !== 'base');
    if (!ref) return;
    mate.disabled = true;
    try {
      await api.post('/api/playground/focus', focus);
      store.playground.set(await api.post('/api/playground/mate', { ref_id: ref.part, picks: focus.picks }));
      clear.click();
      feedback.textContent = 'Faces aligned. Check rotation around the joint.';
    } catch (e) { feedback.textContent = errText(e); }
    finally { mate.disabled = false; }
  };
  function update() {
    pick.textContent = armed ? 'Tap surface · cancel' : marks.length === 2 ? 'Pick again' : 'Pick surface ' + (marks.length ? 'B' : 'A');
    pick.setAttribute('aria-pressed', String(armed));
    clear.hidden = !marks.length;
    mate.hidden = marks.length !== 2 || marks[0].part === marks[1].part;
    if (!mate.hidden) {
      const a = marks[0].point.clone().applyMatrix4(marks[0].mesh.matrixWorld);
      const b = marks[1].point.clone().applyMatrix4(marks[1].mesh.matrixWorld);
      if (viewer.model) {
        const inverse = viewer.model.root.matrixWorld.clone().invert();
        feedback.textContent = a.applyMatrix4(inverse).distanceTo(b.applyMatrix4(inverse)).toFixed(2) + ' mm apart';
      }
    } else feedback.textContent = '';
  }
  function remove(mark: Mark) {
    mark.pin.removeFromParent();
    mark.pin.material.map?.dispose();
    mark.pin.material.dispose();
  }
  function state() {
    const model = viewer.model!;
    model.root.updateWorldMatrix(true, true);
    const inverse = model.root.matrixWorld.clone().invert();
    marks = marks.filter(m => {
      let parent: THREE.Object3D | null = m.mesh;
      while (parent && parent !== model.root && parent.visible) parent = parent.parent;
      if (parent === model.root) return true;
      remove(m);
      return false;
    });
    update();
    const picks = marks.map(m => {
      const matrix = inverse.clone().multiply(m.mesh.matrixWorld);
      const normal = m.normal.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(matrix));
      return { part: m.part, point_mm: m.point.clone().applyMatrix4(matrix).toArray(), normal: normal.toArray() };
    });
    return { model_id: model.info.id, display: env.kind, selected: selected(), picks };
  }
  function publish() {
    if (viewer.model) void api.post('/api/playground/focus', state()).catch(() => {
      pick.title = 'Cannot share points with Omarchy';
    });
  }
  clear.onclick = () => { marks.forEach(remove); marks = []; armed = false; publish(); update(); };
  pick.onclick = () => { armed = !armed; update(); };
  update();
  viewer.container.addEventListener('pointerdown', e => {
    const model = viewer.model;
    if (!armed || !model || e.button !== 0) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const { hit, owners } = pickAssembly(viewer, e);
    if (!hit?.face) return;
    if (marks.length === 2) { marks.forEach(remove); marks = []; }
    const mesh = hit.object as THREE.Mesh;
    const point = mesh.worldToLocal(hit.point.clone());
    const label = document.createElement('canvas');
    label.width = label.height = 64;
    const ctx = label.getContext('2d')!;
    ctx.fillStyle = marks.length ? '#ffe285' : '#87fff0';
    ctx.beginPath(); ctx.arc(32,32,29,0,Math.PI*2); ctx.fill();
    ctx.fillStyle = '#041524'; ctx.font = 'bold 40px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(marks.length ? 'B' : 'A',32,46);
    const pin = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(label), depthTest:false, depthWrite:false }));
    pin.renderOrder = 999;
    pin.position.copy(point);
    pin.scale.setScalar(0.09 / mesh.getWorldScale(new THREE.Vector3()).x);
    mesh.add(pin);
    marks.push({ part: owners.get(mesh)!, mesh, point, normal: hit.face.normal.clone(), pin });
    armed = false; publish();
  }, true);

  link.on('playground.capture', (request: Request) => {
    if (document.hidden || !viewer.model || (request.display && request.display !== env.kind)) return;
    const scene = store.playground.value;
    const model = viewer.model;
    const respond = () => {
      if (viewer.model !== model || scene !== store.playground.value || document.hidden) return;
      if (viewer.refs.root.children.some(g => g.visible && !g.children.length)) {
        if (performance.now() < deadline) setTimeout(respond, 100);
        return;
      }
      viewer.afterDraw = () => {
        if (viewer.model !== model || scene !== store.playground.value) return;
        const sheet = document.createElement('canvas');
        const canvas = viewer.renderer.domElement;
        sheet.width = 1200;
        const height = Math.min(900, Math.round(1200*canvas.height/canvas.width));
        sheet.height = height + (request.views ? 400 : 0);
        const ctx = sheet.getContext('2d')!;
        const width = height*canvas.width/canvas.height;
        ctx.drawImage(canvas, (1200-width)/2, 0, width, height);
        if (request.views) {
          const sphere = viewer.contentBounds(false).getBoundingSphere(new THREE.Sphere());
          const r = Math.max(0.01, sphere.radius*1.09);
          const camera = new THREE.OrthographicCamera(-r,r,r,-r,0.001,8*r);
          const renderer = viewer.renderer;
          const old = renderer.getViewport(new THREE.Vector4());
          const size = Math.min(old.z, old.w, 500);
          try {
            renderer.setViewport(0,0,size,size);
            for (const [i, direction] of [[0,0,1],[1,0,0],[0,1,0]].entries()) {
              camera.position.fromArray(direction).multiplyScalar(3*r).add(sphere.center);
              camera.up.set(0, i === 2 ? 0 : 1, i === 2 ? -1 : 0);
              camera.lookAt(sphere.center);
              renderer.render(viewer.scene, camera);
              const px = size*renderer.getPixelRatio();
              ctx.drawImage(canvas,0,canvas.height-px,px,px,i*400,height,400,400);
            }
          } finally {
            renderer.setViewport(old);
            viewer.drawScene(0);
          }
        }
        void api.post('/api/playground/capture/'+request.key, {
          ...state(), jpeg: sheet.toDataURL('image/jpeg',0.86).split(',')[1],
        }).catch(() => {});
      };
    };
    const deadline = performance.now()+5500;
    respond();
  });
  store.playground.on(() => {
    if (marks.length && viewer.model) state();
  });
  return publish;
}
