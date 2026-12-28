// The holographic viewer: renderer + bloom, the projection stage, model/toolpath content, camera rig,
// callouts, scan-in effect and adaptive quality. Everything the contract's viewer commands need.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { api, errText } from '../net/api';
import { env } from '../env';
import { store } from '../store';
import type { GcodeFile, GcodeLayer, Model, ViewerMode, ViewerState } from '../types';
import { CameraRig } from './rig';
import { ModelView, type PartView } from './model';
import { RefsView } from './refs';
import { ToolpathView } from './toolpath';
import { Callouts, type CalloutItem, type Rect } from './callouts';
import { Quality, type QualityLevel } from './quality';
import { Stage } from './stage';
import { setReveal, setSection, shared } from './shared';
import { hologramMaterial, lineMaterial } from './materials';
import { clamp, easeInOutCubic, lerp } from '../util';

export const MODEL_MODES: ViewerMode[] = ['hologram', 'solid', 'xray', 'wireframe'];
export const ALL_MODES: ViewerMode[] = ['hologram', 'solid', 'xray', 'wireframe', 'toolpath', 'live'];

type Notify = (level: 'info' | 'warn' | 'error', text: string) => void;

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly rig: CameraRig;
  readonly stage: Stage;
  readonly callouts: Callouts;
  readonly quality: Quality;
  private composer: EffectComposer | null = null;
  private bloom: UnrealBloomPass | null = null;
  private bloomScale = 1;
  private envReady = false;
  private standby: THREE.Group;
  model: ModelView | null = null;
  toolpath: ToolpathView | null = null;
  /** Playground reference objects, mounted under the model's normalising root. */
  readonly refs = new RefsView();
  mode: ViewerMode = 'hologram';
  explode = 0;
  annotate = false;
  supports = true;
  focusId: string | null = null;
  isolated = false;
  selectedId: string | null = null;
  hoverId: string | null = null;
  section: number | null = null;
  loading: string | null = null;
  private highlight: { id: string; until: number } | null = null;
  private scanState: { t0: number; dur: number; y0: number; y1: number; r: number } | null = null;
  private loadSeq = 0;
  private gcodeSeq = 0;
  private pendingGcode: string | null = null;
  canvasRect: Rect = { x: 0, y: 0, w: 1, h: 1 };
  freeRect: Rect = { x: 0, y: 0, w: 1, h: 1 };
  private last = performance.now();
  private lastRender = 0;
  private glitchAt = performance.now() + 5000;
  private glitchUntil = 0;
  private fpsCap = 60;
  private lost = false;
  private frameTimer = 0;
  readonly pickRay = new THREE.Raycaster();
  /** Runs before the camera and overlays use this frame's part poses. */
  onPose: ((dt: number) => void) | null = null;
  onFrame: ((dt: number, now: number) => void) | null = null;
  notify: Notify = () => {};

  constructor(readonly container: HTMLElement, overlay: HTMLElement) {
    const canvas = document.createElement('canvas');
    canvas.className = 'gl';
    container.append(canvas);
    this.renderer = new THREE.WebGLRenderer({
      canvas, antialias: !env.weak, alpha: false, stencil: false, powerPreference: 'high-performance',
    });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.localClippingEnabled = true;
    this.renderer.setClearColor((env.projector || env.playground) ? 0x000000 : 0x02060b, 1);
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => location.reload());

    this.camera = new THREE.PerspectiveCamera(env.kind === 'phone' ? 40 : 34, 1, 0.02, 300);
    this.rig = new CameraRig(this.camera);
    if (env.projector) {
      this.rig.base = 2.2;
      this.rig.idleSpeed = 5;
      this.rig.defaultPitch = env.onPlate ? 42 : env.playground ? 32 : 16;
      this.rig.pitch = this.rig.tPitch = this.rig.defaultPitch;
    }
    if (env.playground && !env.projector) {
      this.rig.yaw = this.rig.tYaw = this.rig.defaultYaw = 12;
      this.rig.pitch = this.rig.tPitch = this.rig.defaultPitch = 24;
    }
    this.stage = new Stage({ projector: env.projector, particles: 600 });
    if (env.onPlate) {
      this.stage.base.visible = true;
      this.stage.table.position.y = 0.135;
    }
    if (env.playground) this.stage.group.visible = false;   // the playground area shows no build plate
    this.scene.add(this.stage.group);

    this.scene.add(new THREE.HemisphereLight('#bfe8ff', '#0a1622', 0.35));
    const key = new THREE.DirectionalLight('#ffffff', 1.05);
    key.position.set(3, 6, 4);
    const rim = new THREE.DirectionalLight('#46d9ff', 1.3);
    rim.position.set(-4, 2.5, -5);
    this.scene.add(key, rim);

    this.standby = this.buildStandby();
    this.scene.add(this.standby);

    this.callouts = new Callouts(overlay);
    this.quality = new Quality(env.quality, env.kind, env.weak, (l) => this.applyQuality(l));
    this.applyQuality(this.quality.level);

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.frameContent();
    this.rig.dist = this.rig.tDist;
    store.printer.on(() => this.updateRange());
    this.refs.onLoaded = () => {
      if (!this.pathVisible()) this.showAll();
    };
    this.refs.onError = label => this.notify('error', 'Could not load ' + label);
    store.playground.on((scene, previous) => {
      this.syncRefs();
      if (!this.model || this.pathVisible() || (!scene && !previous)) return;
      if (scene?.model_id && scene.model_id !== this.model.info.id && previous?.model_id !== this.model.info.id) return;
      const layout = (s: typeof scene) => JSON.stringify([s?.model_id, s?.model_transform?.visible,
        s?.refs.map(r => [r.id, r.visible, r.size, r.radius, r.height])]);
      if (layout(scene) !== layout(previous)) this.showAll();
      else if (env.playground) {
        const sphere = this.contentBounds(false).getBoundingSphere(new THREE.Sphere());
        if (this.fitDistance(sphere.radius + sphere.center.distanceTo(this.fitCenter)) > this.rig.fitDist * 1.15)
          this.frameContent();
      }
    });
    requestAnimationFrame(this.loop);
  }

  // ------------------------------------------------------------------ rendering setup

  private applyQuality(l: QualityLevel): void {
    this.renderer.setPixelRatio(l.pr);
    this.stage.setParticles(env.projector ? Math.min(l.particles, 140) : l.particles);
    this.stage.setPixelRatio(l.pr);
    this.fpsCap = l.fps;
    this.bloomScale = l.bloomScale;
    if (l.bloom) this.ensureComposer();
    else if (this.composer) {
      this.composer.dispose();
      this.composer = null;
      this.bloom = null;
    }
    shared.uGain.value = 0.65;
    this.stage.setHalo(0);
    this.resize();
    this.emit();
  }

  private ensureComposer(): void {
    if (this.composer) return;
    const c = new EffectComposer(this.renderer);
    c.addPass(new RenderPass(this.scene, this.camera));
    const b = new UnrealBloomPass(new THREE.Vector2(256, 256), 1, 0.5, 0.2);
    const setSize = b.setSize.bind(b);
    b.setSize = (w: number, h: number) => setSize(Math.max(2, Math.round(w * this.bloomScale)), Math.max(2, Math.round(h * this.bloomScale)));
    c.addPass(b);
    c.addPass(new OutputPass());
    this.composer = c;
    this.bloom = b;
    this.updateBloom();
  }

  private updateBloom(): void {
    const b = this.bloom;
    if (!b) return;
    const solid = this.mode === 'solid' && !!this.model?.root.visible;
    const path = this.pathVisible();
    const xray = this.mode === 'xray' && !path;
    b.strength = solid ? 0.08 : path ? 0.18 : xray ? 0.22 : 0.25;
    b.radius = solid ? 0.3 : path ? 0.3 : 0.42;
    b.threshold = solid ? 1.2 : 0.85;
  }

  private ensureEnv(): void {
    if (this.envReady) return;
    this.envReady = true;
    const pm = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
    pm.dispose();
  }

  resize(): void {
    if (this.renderer.xr.isPresenting) return;
    const r = this.container.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
    this.canvasRect = { x: r.left, y: r.top, w, h };
    if (this.freeRect.w <= 1) this.freeRect = { ...this.canvasRect };
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.applyViewOffset();
    if (this.composer) {
      this.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.composer.setSize(w, h);
    }
  }

  /** The visible area not covered by panels (page px). The hologram centres and fits inside it. */
  setFreeRect(rect: Rect): void {
    const changed = Math.abs(rect.w - this.freeRect.w) > 2 || Math.abs(rect.h - this.freeRect.h) > 2
      || Math.abs(rect.x - this.freeRect.x) > 2 || Math.abs(rect.y - this.freeRect.y) > 2;
    this.freeRect = rect;
    this.applyViewOffset();
    if (changed) this.frameContent({ keepAngles: true });
  }

  private applyViewOffset(): void {
    const c = this.canvasRect, f = this.freeRect;
    const fcx = f.x + f.w / 2 - c.x, fcy = f.y + f.h / 2 - c.y;
    this.camera.setViewOffset(c.w, c.h, c.w / 2 - fcx, c.h / 2 - fcy, c.w, c.h);
    this.camera.updateProjectionMatrix();
  }

  /** Camera distance that fits a sphere of `radius` inside the free rect. */
  fitDistance(radius: number): number {
    const c = this.canvasRect, f = this.freeRect;
    const t = Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2);
    const tv = t * (Math.min(f.h, c.h) / c.h), th = t * (Math.min(f.w, c.w) / c.h);
    const margin = env.projector ? 1.08 : env.kiosk ? 1.04 : 1.1;
    return (radius / Math.sin(Math.atan(Math.min(tv, th)))) * margin;
  }

  // ------------------------------------------------------------------ content

  private buildStandby(): THREE.Group {
    const g = new THREE.Group();
    const ico = new THREE.IcosahedronGeometry(0.62, 1);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(ico), lineMaterial(new THREE.Color('#46d9ff'), 0.55));
    const core = new THREE.Mesh(new THREE.IcosahedronGeometry(0.34, 3), hologramMaterial(new THREE.Color('#5fc4ff')));
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.85, 0.004, 6, 160), lineMaterial(new THREE.Color('#ffb347'), 0.7));
    ring.rotation.x = Math.PI / 2 + 0.3;
    g.add(edges, core, ring);
    g.position.y = 0.95;
    return g;
  }

  private pathVisible(): boolean {
    return (this.mode === 'toolpath' || this.mode === 'live') && !!this.toolpath;
  }

  /** Playground reference objects follow the loaded model (they inherit its normalisation). */
  syncRefs(): void {
    const scene = env.onPlate ? null : store.playground.value;
    this.model?.setAssemblyTransform(!scene?.model_id || scene.model_id === this.model?.info.id
      ? scene?.model_transform : undefined);
    this.refs.sync(scene, this.model);
  }

  /** World bounds of what is on the table (at the explode target when `atTarget`). */
  contentBounds(atTarget: boolean): THREE.Box3 {
    if (this.pathVisible()) return this.toolpath!.worldBounds();
    if (this.model) {
      const bounds = this.model.worldBounds(atTarget);
      this.refs.root.updateWorldMatrix(true, true);
      for (const ref of this.refs.root.children) if (ref.visible) bounds.union(new THREE.Box3().setFromObject(ref));
      if (!bounds.isEmpty()) return bounds;
    }
    return new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(0, 0.95, 0), new THREE.Vector3(1.4, 1.4, 1.4));
  }

  frameContent(opts: { keepAngles?: boolean } = {}): void {
    const b = this.contentBounds(true);
    if (b.isEmpty()) return;
    if (env.onPlate) b.union(new THREE.Box3().setFromObject(this.stage.disc));
    const sph = b.getBoundingSphere(new THREE.Sphere());
    if (this.focusId && this.model && !this.pathVisible()) {
      const p = this.model.byId.get(this.focusId);
      if (p) {
        const ps = this.model.partWorldBox(p, true).getBoundingSphere(new THREE.Sphere());
        this.rig.frameTo(ps.center, this.fitDistance(ps.radius * (this.isolated ? 1.2 : 1.7)));
        this.rig.fitDist = this.fitDistance(sph.radius);
        return;
      }
    }
    this.rig.frameTo(sph.center, this.fitDistance(sph.radius), { fit: true });
    if (env.playground || this.refs.count) {
      this.camera.far = Math.max(300, this.rig.fitDist * 6);
      this.camera.updateProjectionMatrix();
      // Logarithmic dolly and linear pan can travel through a large assembly.
      if (this.rig.fitDist > 3 * this.rig.dist || this.rig.dist > 3 * this.rig.fitDist) {
        this.rig.target.copy(sph.center);
        this.rig.dist = this.rig.tDist;
      }
    }
    if (env.onPlate) {
      this.rig.target.copy(sph.center);
      this.rig.dist = this.rig.fitDist;
      this.camera.far = Math.max(300, this.rig.fitDist * 6);
    }
    this.fitCenter.copy(sph.center);
    this.nextFit = 0;
    void opts;
  }

  private fitCenter = new THREE.Vector3();
  private nextFit = 0;

  // The enclosing sphere wastes most of a low-resolution screen on shallow parts.
  // Measure the visible silhouette at the nominal fit distance so pan and zoom still work.
  private fitProjection(now: number): void {
    if ((!this.model && !this.toolpath) || this.focusId || (this.pathVisible() && !env.onPlate)) {
      this.camera.zoom = 1;
      this.applyViewOffset();
      return;
    }
    if (now < this.nextFit) return;
    this.nextFit = now + 100;
    const c = this.canvasRect, f = this.freeRect;
    const eye = this.camera.clone();
    eye.clearViewOffset();
    eye.zoom = 1;
    eye.updateProjectionMatrix();
    eye.position.set(0, 0, this.rig.fitDist).applyQuaternion(eye.quaternion).add(this.fitCenter);
    eye.updateMatrixWorld();
    const vp = eye.projectionMatrix.clone().multiply(eye.matrixWorldInverse);
    const matrix = new THREE.Matrix4(), point = new THREE.Vector3();
    const bounds = new THREE.Box2(), projected = new THREE.Vector2();
    if (env.onPlate) {
      const box = this.contentBounds(false).union(new THREE.Box3().setFromObject(this.stage.disc));
      for (let i=0; i<8; i++) {
        point.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y,
          i & 4 ? box.max.z : box.min.z).applyMatrix4(vp);
        bounds.expandByPoint(projected.set(point.x, point.y));
      }
    }
    const roots = !env.onPlate && this.model ? [this.model.assembly, this.refs.root] : [];
    for (const root of roots) {
      root.updateWorldMatrix(true, true);
      root.traverseVisible(mesh => {
        if (!(mesh instanceof THREE.Mesh) || mesh.material.colorWrite === false) return;
        const positions = mesh.geometry.getAttribute('position');
        matrix.multiplyMatrices(vp, mesh.matrixWorld);
        const step = Math.max(1, Math.ceil(positions.count / 6000));
        for (let i = 0; i < positions.count; i += step) {
          point.fromBufferAttribute(positions, i).applyMatrix4(matrix);
          if (point.z < 1) bounds.expandByPoint(projected.set(point.x, point.y));
        }
      });
    }
    if (bounds.isEmpty()) return;
    const size = bounds.getSize(new THREE.Vector2());
    const center = bounds.getCenter(new THREE.Vector2());
    const zoom = Math.min(8, 1.94 * f.w / (c.w * size.x), 1.94 * f.h / (c.h * size.y));
    this.camera.zoom = zoom;
    this.camera.setViewOffset(c.w, c.h,
      c.w * (1 + center.x * zoom) / 2 - (f.x + f.w / 2 - c.x),
      c.h * (1 - center.y * zoom) / 2 - (f.y + f.h / 2 - c.y), c.w, c.h);
  }

  private frameSoon(): void {
    clearTimeout(this.frameTimer);
    this.frameTimer = window.setTimeout(() => this.frameContent(), 120);
  }

  private updateRange(): void {
    const bed = store.printer.value?.bed;
    const content = this.pathVisible() ? this.toolpath : this.model;
    if (bed && content) {
      const previous = this.stage.table.scale.clone();
      this.stage.setBed(bed.x, bed.y, content.scale);
      if (env.onPlate && !previous.equals(this.stage.table.scale)) this.frameContent();
    }
    const b = this.contentBounds(false);
    if (b.isEmpty()) return;
    shared.uMinY.value = b.min.y;
    shared.uMaxY.value = b.max.y;
    this.stage.fitTo(b.max.y - b.min.y, (Math.max(b.max.x - b.min.x, b.max.z - b.min.z) / 2) * 1.12);
  }

  private applyMode(): void {
    const path = this.pathVisible();
    if (this.model) {
      this.model.root.visible = !path;
      if (!path) this.model.setMode(MODEL_MODES.includes(this.mode) ? this.mode : 'hologram');
    }
    if (this.toolpath) {
      this.toolpath.root.visible = path;
      if (this.mode !== 'live') this.toolpath.stopLive();
    }
    this.standby.visible = !path && !this.model;
    if (this.mode === 'solid') this.ensureEnv();
    this.updateBloom();
    this.updateRange();
  }

  private setLoading(text: string | null): void {
    if (text === this.loading) return;
    this.loading = text;
    this.emit();
  }

  /** Fetch + show a model. `fresh` resets explode/focus (a load command); otherwise current state is kept. */
  async loadModel(id: string, opts: { fresh?: boolean; scan?: boolean } = {}): Promise<boolean> {
    const seq = ++this.loadSeq;
    this.setLoading('ACQUIRING MODEL');
    try {
      const info = await api.get<Model>(`/api/models/${encodeURIComponent(id)}`);
      if (seq !== this.loadSeq) return false;
      const buf = await api.binary(info.glb_url || `/api/models/${encodeURIComponent(id)}/glb`, (f) => {
        if (seq === this.loadSeq) this.setLoading(f >= 0 ? `ACQUIRING MODEL ${Math.round(f * 100)}%` : 'ACQUIRING MODEL');
      });
      if (seq !== this.loadSeq) return false;
      this.setLoading('RECONSTRUCTING GEOMETRY');
      this.quality.hold(4000);
      const gltf = await new GLTFLoader().parseAsync(buf, '');
      if (seq !== this.loadSeq) return false;
      const sameModel = this.model?.info.id === info.id;
      this.refs.unmount();   // the old root is disposed with the model; refs remount on the new one
      this.model?.dispose();
      const mv = new ModelView(gltf.scene, info);
      this.model = mv;
      this.scene.add(mv.root);
      store.model.set(info);
      if (opts.fresh) this.explode = 0;
      if (!sameModel || opts.fresh) {
        this.focusId = null; this.isolated = false; this.selectedId = null; this.hoverId = null;
        this.highlight = null; this.section = null;
        setSection(1e5);
      }
      if (this.mode === 'toolpath' || this.mode === 'live') this.mode = 'hologram';
      this.applyMode();
      mv.setDims(this.annotate, info.analysis?.bbox_mm);
      if (this.explode > 0) mv.setExplode(this.explode, performance.now() + (opts.scan === false ? 0 : 1500));
      if (this.focusId && mv.byId.has(this.focusId)) {
        mv.setFocus(this.focusId, this.isolated);
        mv.setSelected(this.focusId);
      } else this.focusId = null;
      this.applySection();
      this.updateRange();
      this.syncRefs();
      this.frameContent();
      if (opts.scan !== false) this.scan();
      this.emit();
      return true;
    } catch (e) {
      if (seq === this.loadSeq) this.notify('error', `Model ${id}: ${errText(e)}`);
      return false;
    } finally {
      if (seq === this.loadSeq) this.setLoading(null);
    }
  }

  /** Server says the model changed (new version / parts explained). */
  modelUpdated(m: Model): void {
    if (!this.model || this.model.info.id !== m.id) return;
    if (m.version !== this.model.info.version) {
      void this.loadModel(m.id, { scan: true });
      return;
    }
    this.partsUpdated(m.parts || []);
  }

  partsUpdated(parts: Model['parts']): void {
    if (!this.model) return;
    for (const p of parts) {
      const pv = this.model.byId.get(p.id);
      if (pv) pv.info = { ...pv.info, ...p };
    }
    this.model.info.parts = parts;
    this.emit();
  }

  async loadGcode(id: string, opts: { mode?: 'toolpath' | 'live'; scan?: boolean } = {}): Promise<boolean> {
    const seq = ++this.gcodeSeq;
    this.pendingGcode = id;
    this.setLoading('LOADING TOOLPATH');
    try {
      const enc = encodeURIComponent(id);
      const [meta, layers, buf] = await Promise.all([
        api.get<GcodeFile>(`/api/gcode/${enc}`),
        api.get<GcodeLayer[]>(`/api/gcode/${enc}/layers`).catch(() => [] as GcodeLayer[]),
        api.binary(`/api/gcode/${enc}/toolpath.bin`, (f) => {
          if (seq === this.gcodeSeq) this.setLoading(f >= 0 ? `LOADING TOOLPATH ${Math.round(f * 100)}%` : 'LOADING TOOLPATH');
        }),
      ]);
      if (seq !== this.gcodeSeq) return false;
      this.quality.hold(3000);
      this.toolpath?.dispose();
      const tp = new ToolpathView(buf, Array.isArray(layers) ? layers : [], meta);
      this.toolpath = tp;
      this.scene.add(tp.root);
      store.gcode.set(meta);
      this.mode = opts.mode || (this.mode === 'live' ? 'live' : 'toolpath');
      this.applyMode();
      if (this.mode === 'live') this.updateLive();
      this.frameContent();
      if (opts.scan !== false) this.scan();
      this.emit();
      return true;
    } catch (e) {
      if (seq === this.gcodeSeq) this.notify('error', `Toolpath ${id}: ${errText(e)}`);
      return false;
    } finally {
      if (seq === this.gcodeSeq) {
        this.setLoading(null);
        this.pendingGcode = null;
      }
    }
  }

  // ------------------------------------------------------------------ commands

  async setMode(mode: ViewerMode): Promise<void> {
    if (mode === 'live') return this.goLive();
    if (mode === 'toolpath' && !this.toolpath) {
      const gid = this.guessGcode();
      if (gid) {
        await this.loadGcode(gid, { mode: 'toolpath' });
        return;
      }
      this.notify('warn', 'No toolpath loaded — slice the model or load a G-code first.');
      return;
    }
    const wasPath = this.pathVisible();
    this.mode = mode;
    this.applyMode();
    if (wasPath !== this.pathVisible()) {
      this.frameContent({ keepAngles: true });
      this.scan();
    }
    this.emit();
  }

  private guessGcode(): string | null {
    const m = this.model?.info.id;
    const last = store.lastSlice.value;
    if (last && (!m || last.model_id === m)) return last.id;
    const g = store.gcodes.value.find((x) => x.model_id === m) || (m ? null : store.gcodes.value[0]);
    return g ? g.id : null;
  }

  async goLive(): Promise<void> {
    const job = store.job.value;
    const prevPath = this.pathVisible();
    this.mode = 'live';
    if (job?.gcode_id && this.toolpath?.meta.id !== job.gcode_id) {
      await this.loadGcode(job.gcode_id, { mode: 'live' });
      return;
    }
    if (!job) this.notify('info', 'No active print — showing the last toolpath.');
    if (!this.toolpath) {
      const gid = this.guessGcode();
      if (gid) {
        await this.loadGcode(gid, { mode: 'live' });
        return;
      }
    }
    this.applyMode();
    this.updateLive();
    if (!prevPath) this.frameContent();
    this.emit();
  }

  /** Re-evaluate live progress (job.update / printer.state). */
  updateLive(): void {
    const tp = this.toolpath;
    if (this.mode !== 'live' || !tp) return;
    const job = store.job.value;
    if (env.review === 'live' && (job?.id !== env.params.get('job') || job?.gcode_id !== tp.meta.id)) {
      tp.stopLive();
      return;
    }
    if (job && job.gcode_id && job.gcode_id !== tp.meta.id && this.pendingGcode !== job.gcode_id
        && !['done', 'cancelled', 'failed'].includes(job.state)) {
      void this.loadGcode(job.gcode_id, { mode: 'live' });
      return;
    }
    if (!job || job.gcode_id !== tp.meta.id || ['done', 'cancelled', 'failed'].includes(job.state)) {
      tp.stopLive();
      tp.setLayer(tp.layers.length - 1);
    } else {
      tp.setLiveProgress(job.line, job.z, performance.now(), store.printer.value?.position);
    }
    this.emitSoon();
  }

  setExplode(amount: number): void {
    const a = clamp(Number(amount) || 0, 0, 1);
    this.explode = a;
    if (this.model) {
      if (this.pathVisible() && a > 0) {
        this.mode = 'hologram';
        this.applyMode();
      }
      this.model.setExplode(a, performance.now());
      this.frameSoon();
    }
    this.emit();
  }

  findPart(id: string): PartView | null {
    const m = this.model;
    if (!m || !id) return null;
    const want = String(id).toLowerCase();
    return m.byId.get(id) || m.parts.find((p) => p.id.toLowerCase() === want || (p.info.name || '').toLowerCase() === want) || null;
  }

  private showModelIfPath(): void {
    if (this.pathVisible() && this.model) {
      this.mode = 'hologram';
      this.applyMode();
    }
  }

  focusPart(id: string, isolate = false): boolean {
    const p = this.findPart(id);
    if (!p || !this.model) {
      this.notify('warn', `No part "${id}" in this model.`);
      return false;
    }
    this.showModelIfPath();
    this.focusId = p.id;
    this.isolated = isolate;
    this.selectedId = p.id;
    this.model.setFocus(p.id, isolate);
    this.model.setSelected(p.id);
    this.frameContent();
    this.emit();
    return true;
  }

  showAll(): void {
    this.focusId = null;
    this.isolated = false;
    this.model?.setFocus(null, false);
    this.frameContent();
    this.emit();
  }

  highlightPart(id: string): void {
    const p = this.findPart(id);
    if (!p || !this.model) return;
    this.showModelIfPath();
    this.highlight = { id: p.id, until: performance.now() + 4500 };
    this.refreshHighlight();
    this.emit();
  }

  select(id: string | null): void {
    this.selectedId = id;
    this.model?.setSelected(id);
    this.emit();
  }

  setHover(id: string | null): void {
    if (id === this.hoverId) return;
    this.hoverId = id;
    this.refreshHighlight();
  }

  private refreshHighlight(): void {
    const m = this.model;
    if (!m) return;
    for (const p of m.parts) {
      p.hiT = this.highlight?.id === p.id ? 1 : this.hoverId === p.id ? 0.55 : 0;
    }
  }

  setLayer(args: { index?: number | null; fraction?: number | null }): void {
    const idx = args.index ?? null, frac = args.fraction ?? null;
    if (this.toolpath && (this.pathVisible() || idx !== null || !this.model)) {
      const n = this.toolpath.layers.length;
      const i = idx !== null ? Number(idx) : Math.round(clamp(Number(frac ?? 1), 0, 1) * (n - 1));
      if (this.mode !== 'toolpath') {
        this.mode = 'toolpath';
        this.applyMode();
      }
      this.toolpath.setLayer(clamp(i, 0, n - 1));
    } else if (this.model) {
      let f = frac;
      if (f === null && idx !== null) f = (Number(idx) * 0.2) / Math.max(0.2, this.model.size.z);
      this.section = f === null || f >= 0.999 ? null : clamp(f, 0, 1);
      this.applySection();
    }
    this.emit();
  }

  /** Step the layer (toolpath) or the model section by `d` (keyboard [ ]). */
  stepLayer(d: number): void {
    if (this.pathVisible() && this.toolpath) {
      if (this.mode === 'live') { this.mode = 'toolpath'; this.applyMode(); }
      this.toolpath.setLayer(this.toolpath.layerIndex + d);
      this.emit();
    } else if (this.model) {
      const cur = this.section ?? 1;
      this.setLayer({ fraction: clamp(cur + d * 0.02, 0, 1) });
    }
  }

  private applySection(): void {
    if (!this.model || this.section === null) {
      setSection(1e5);
      return;
    }
    const b = this.model.worldBounds(false, false);
    setSection(lerp(b.min.y, b.max.y, this.section));
  }

  setAutoRotate(on: boolean, speed?: number): void {
    this.rig.autoRotate = !!on;
    if (speed !== undefined && Number.isFinite(Number(speed)) && Number(speed) !== 0) this.rig.autoSpeed = clamp(Number(speed), -120, 120);
    this.rig.touch(false);
    this.emit();
  }

  /** Support structures of the sliced toolpath: drawn green, or hidden. */
  setSupports(on: boolean): void {
    this.supports = !!on;
    shared.uSupports.value = this.supports ? 1 : 0;
    this.emit();
  }

  setAnnotate(on: boolean): void {
    this.annotate = !!on;
    this.model?.setDims(this.annotate, this.model.info.analysis?.bbox_mm);
    this.emit();
  }

  reset(): void {
    this.rig.reset();
    this.explode = 0;
    this.model?.setExplode(0, performance.now());
    this.focusId = null;
    this.isolated = false;
    this.selectedId = null;
    this.highlight = null;
    this.model?.setFocus(null, false);
    this.model?.setSelected(null);
    this.refreshHighlight();
    this.section = null;
    this.applySection();
    if (this.toolpath && this.mode === 'toolpath') this.toolpath.setLayer(this.toolpath.layers.length - 1);
    this.frameContent();
    this.emit();
  }

  /** Replay the hologram build-up: a clip plane rises through the content with a bright scan line. */
  scan(): void {
    const b = this.contentBounds(false);
    if (b.isEmpty()) return;
    const r = Math.max(b.max.x - b.min.x, b.max.z - b.min.z) * 0.62 + 0.1;
    this.scanState = { t0: performance.now(), dur: env.projector ? 2600 : 1900, y0: b.min.y - 0.03, y1: b.max.y + 0.06, r };
    setReveal(this.scanState.y0);
    shared.uScanEdge.value = 1;
  }

  private updateScan(now: number): void {
    const s = this.scanState;
    if (!s) return;
    const t = (now - s.t0) / s.dur;
    if (t >= 1) {
      this.scanState = null;
      setReveal(1e5);
      shared.uScanEdge.value = 0;
      this.stage.setScan(null);
      return;
    }
    const y = lerp(s.y0, s.y1, easeInOutCubic(clamp(t, 0, 1)));
    setReveal(y);
    const fade = t > 0.85 ? (1 - t) / 0.15 : 1;
    shared.uScanEdge.value = fade;
    this.stage.setScan(y, s.r, fade);
  }

  /** Apply a full ViewerState (hello / late join). */
  async applyState(s: ViewerState): Promise<void> {
    const wantPath = s.mode === 'toolpath' || s.mode === 'live';
    if (s.model_id && s.model_id !== this.model?.info.id) await this.loadModel(s.model_id, { scan: true });
    if (s.gcode_id && s.gcode_id !== this.toolpath?.meta.id && (wantPath || !s.model_id)) {
      await this.loadGcode(s.gcode_id, { mode: s.mode === 'live' ? 'live' : 'toolpath', scan: !s.model_id });
    }
    if (s.mode && s.mode !== this.mode) await this.setMode(s.mode);
    if (typeof s.explode === 'number' && Math.abs(s.explode - this.explode) > 1e-3) this.setExplode(s.explode);
    if (s.focus_part && this.findPart(s.focus_part)) this.focusPart(s.focus_part, !!s.isolated);
    if (s.layer !== null && s.layer !== undefined && this.toolpath && this.mode === 'toolpath') this.toolpath.setLayer(s.layer);
    if (typeof s.auto_rotate === 'boolean' && !(env.projector && !s.auto_rotate)) this.setAutoRotate(s.auto_rotate);
    if (typeof s.supports === 'boolean' && s.supports !== this.supports) this.setSupports(s.supports);
    const cam = s.camera;
    if (cam && Number.isFinite(cam.yaw) && Number.isFinite(cam.pitch)) this.rig.setAngles(cam.yaw!, cam.pitch!);
    if (cam && Number(cam.distance) > 0.05 && Number(cam.distance) < 20) this.rig.tDist = this.rig.fitDist * Number(cam.distance);
    this.emit();
  }

  afterDraw: (() => void) | null = null;
  drawScene(dt: number): void {
    if (this.composer) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
  }

  pickAt(clientX: number, clientY: number): string | null {
    if (!this.model || !this.model.root.visible) return null;
    const c = this.canvasRect;
    const ndc = new THREE.Vector2(((clientX - c.x) / c.w) * 2 - 1, -((clientY - c.y) / c.h) * 2 + 1);
    this.pickRay.setFromCamera(ndc, this.camera);
    return this.model.pick(this.pickRay);
  }

  // ------------------------------------------------------------------ state out

  private listeners = new Set<() => void>();
  private emitTimer = 0;

  onChange(fn: () => void): void {
    this.listeners.add(fn);
  }

  private emitSoon(): void {
    if (this.emitTimer) return;
    this.emitTimer = window.setTimeout(() => { this.emitTimer = 0; this.emit(); }, 250);
  }

  emit(): void {
    const tp = this.toolpath;
    store.view.set({
      mode: this.mode,
      explode: this.explode,
      focus: this.focusId,
      isolated: this.isolated,
      selected: this.selectedId,
      layer: tp ? tp.layerIndex : null,
      layerCount: tp ? tp.layers.length : 0,
      section: this.section,
      autoRotate: this.rig.autoRotate,
      annotate: this.annotate,
      supports: this.supports,
      hasModel: !!this.model,
      hasToolpath: !!tp,
      loading: this.loading,
    });
    for (const fn of this.listeners) fn();
  }

  // ------------------------------------------------------------------ frame loop

  private calloutItems(): CalloutItem[] {
    const out: CalloutItem[] = [];
    const m = this.model;
    if (m && m.root.visible) {
      const ids = new Set<string>();
      if (this.annotate) for (const p of m.parts) if (p.vis > 0.5) ids.add(p.id);
      if (this.focusId) ids.add(this.focusId);
      if (this.selectedId) ids.add(this.selectedId);
      if (this.hoverId) ids.add(this.hoverId);
      if (this.highlight) ids.add(this.highlight.id);
      for (const id of ids) {
        const p = m.byId.get(id);
        if (!p || p.vis < 0.3) continue;
        out.push({
          key: `part-${id}`, world: m.anchorWorld(p), kind: 'part', tag: `P${String(p.index + 1).padStart(2, '0')}`,
          title: p.info.name || p.id, sub: p.info.function || '',
          accent: id === this.focusId || id === this.selectedId || id === this.highlight?.id,
        });
      }
      if (this.annotate) for (const d of m.dimLabels) out.push({ key: d.key, world: m.dimWorld(d.pos), title: d.text, kind: 'dim' });
    }
    const tp = this.toolpath;
    if (tp && tp.root.visible && this.mode === 'live' && tp.nozzle.visible) {
      const job = store.job.value;
      out.push({
        key: 'nozzle', world: tp.anchorWorld(), kind: 'marker', title: `NOZZLE · Z ${(job?.z ?? 0).toFixed(2)}`,
        sub: `LAYER ${tp.layerIndex + 1} / ${tp.layers.length}`,
      });
    }
    return out;
  }

  private loop = (now: number): void => {
    requestAnimationFrame(this.loop);
    if (this.lost || this.renderer.xr.isPresenting) return;
    if (now - this.lastRender < 1000 / this.fpsCap - 4) return;
    const dt = Math.min(0.1, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    this.lastRender = now;
    shared.uTime.value = (now / 1000) % 7200;

    if (!env.reducedMotion && !env.review && !(env.projector && env.playground)) {
      if (now > this.glitchAt) {
        this.glitchUntil = now + 70 + Math.random() * 120;
        this.glitchAt = now + 4500 + Math.random() * 7000;
      }
      shared.uGlitch.value = now < this.glitchUntil ? (env.projector ? 0.5 : 1) : 0;
    }
    if (this.highlight && now > this.highlight.until) {
      this.highlight = null;
      this.refreshHighlight();
    }
    this.rig.update(dt, now);
    this.model?.update(dt, now);
    this.onPose?.(dt);
    if (env.projector && (env.playground || env.onPlate)) this.fitProjection(now);
    this.toolpath?.update(dt, now);
    if (this.standby.visible) {
      this.standby.rotation.y += dt * 0.35;
      this.standby.children[0].rotation.x += dt * 0.12;
    }
    this.stage.update(dt, now / 1000);
    this.updateScan(now);
    this.onFrame?.(dt, now);

    this.drawScene(dt);
    const capture = this.afterDraw;
    this.afterDraw = null;
    if (capture) {
      try { capture(); } catch (error) { console.warn('Playground capture failed', error); }
    }

    this.callouts.update(this.calloutItems(), this.camera, this.canvasRect, this.freeRect);
    this.quality.sample(dt, now);
  };
}
