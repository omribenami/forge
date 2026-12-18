// DOM skeleton + responsive layout manager. Panels are created once and moved between containers:
//   pc/tablet: left column (parts/model tabs, library opens as an overlay) + right mission-control column
//   phone: 3D on top, bottom sheet with tabs;  kiosk/projector: no panels at all.
import { computeLayout, env, type Layout } from '../env';
import type { Rect } from '../viewer/callouts';
import { h } from '../util';

export type PanelKey = 'parts' | 'model' | 'project' | 'playground' | 'library' | 'printer' | 'job' | 'camera';
export type LeftTab = 'parts' | 'model' | 'project' | 'playground';
export type SheetTab = 'parts' | 'model' | 'project' | 'playground' | 'library' | 'print' | 'camera';

const SHEET_TABS: [SheetTab, string][] = [['parts', 'Parts'], ['model', 'Model'], ['project', 'Project'], ['playground', 'Play'], ['library', 'Library'], ['print', 'Print'], ['camera', 'Cam']];

export class Shell {
  readonly app: HTMLElement;
  readonly stage = h('div', { class: 'stage' });
  readonly fx = h('div', { class: 'fx' }, h('div', { class: 'hexgrid' }), h('div', { class: 'vignette' }), h('div', { class: 'scanlines' }), h('div', { class: 'sweep' }));
  readonly overlay = h('div', { class: 'overlay' });
  readonly vpframe = h('div', { class: 'vpframe' }, h('i', { class: 'c tl' }), h('i', { class: 'c tr' }), h('i', { class: 'c bl' }), h('i', { class: 'c br' }));
  readonly readout = h('div', { class: 'readout' });
  readonly loading = h('div', { class: 'loading' });
  readonly topbar = h('header', { class: 'topbar' });
  readonly leftTabs = h('nav', { class: 'col-tabs' });
  readonly leftBody = h('div', { class: 'col-body' });
  readonly left = h('aside', { class: 'col left' }, this.leftBody);
  readonly leftHandle = h('button', { class: 'left-handle', type: 'button', title: 'Parts & model' });
  readonly right = h('aside', { class: 'col right' });
  readonly sheetTabs = h('nav', { class: 'sheet-tabs' });
  readonly sheetBody = h('div', { class: 'sheet-body' });
  readonly sheetGrip = h('button', { class: 'sheet-grip', type: 'button', title: 'Expand' }, h('i'));
  readonly sheet = h('div', { class: 'sheet' }, this.sheetGrip, this.sheetTabs, this.sheetBody);
  readonly viewbar = h('div', { class: 'viewbar' });
  readonly vbDock = h('div', { class: 'vb-dock' }, this.viewbar);
  readonly caption = h('div', { class: 'caption' });
  readonly feed = h('div', { class: 'cmdfeed' });
  readonly toasts = h('div', { class: 'toasts' });
  readonly kioskStatus = h('div', { class: 'kiosk-status' });
  readonly libClose = h('button', { class: 'btn ghost lib-close', type: 'button', title: 'Close (Esc)' }, 'CLOSE ✕');
  readonly libFrame = h('div', { class: 'lib-frame' }, this.libClose);
  readonly libOverlay = h('div', { class: 'lib-overlay' }, this.libFrame);
  readonly attention = h('div', { class: 'attention-layer' });
  readonly boot = h('div', { class: 'boot' });
  readonly drop = h('div', { class: 'drop-hint' }, h('div', null, h('b', null, 'DROP TO IMPORT'), h('span', null, 'STL · 3MF · OBJ · STEP')));

  layout: Layout;
  panels = new Map<PanelKey, HTMLElement>();
  leftTab: LeftTab = 'model';
  sheetTab: SheetTab = 'parts';
  leftOpen: boolean;
  libraryOpen = false;
  sheetExpanded = false;
  private layoutFns: ((l: Layout) => void)[] = [];
  private visFns: (() => void)[] = [];
  onFree: (r: Rect) => void = () => {};
  private raf = 0;

  constructor(root: HTMLElement) {
    this.app = root;
    this.layout = computeLayout();
    this.leftOpen = this.layout === 'pc' || (this.layout === 'tablet' && innerWidth >= 1280);
    root.classList.add('forge', 'no-anim');
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('no-anim')));
    root.append(this.stage, this.fx, this.overlay, this.vpframe, this.readout, this.loading, this.topbar, this.leftTabs, this.left, this.leftHandle,
      this.right, this.sheet, this.vbDock, this.caption, this.feed, this.toasts, this.kioskStatus, this.libOverlay,
      this.attention, this.drop, this.boot);
    if (env.kiosk) root.classList.add('kiosk');
    if (env.playground) root.classList.add('pg-mode');
    if (env.projector) {
      root.classList.add('projector');
      document.documentElement.classList.add('projector-root');
    }
    if (env.touch) root.classList.add('touch');

    this.leftHandle.innerHTML = '<span>PARTS</span><span>MODEL</span>';
    this.leftHandle.addEventListener('click', () => this.toggleLeft(true));
    this.libClose.addEventListener('click', () => this.openLibrary(false));
    this.libOverlay.addEventListener('pointerdown', (e) => { if (e.target === this.libOverlay) this.openLibrary(false); });
    this.sheetGrip.addEventListener('click', () => {
      this.sheetExpanded = !this.sheetExpanded;
      this.app.classList.toggle('sheet-expanded', this.sheetExpanded);
      this.schedule();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.libraryOpen) { this.openLibrary(false); e.preventDefault(); }
    }, true);
    window.addEventListener('resize', () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(this.viewbar);
    this.left.addEventListener('transitionend', (e) => { if (e.target === this.left) this.schedule(); });
    this.buildTabs();
  }

  private buildTabs(): void {
    const t = (key: LeftTab, label: string) => h('button', { class: 'tab', type: 'button', dataset: { tab: key }, onclick: () => this.setLeftTab(key) }, label);
    this.leftTabs.setAttribute('aria-label', 'Workshop tools');
    this.leftTabs.append(
      h('button', { class: 'tab lib', type: 'button', onclick: () => this.openLibrary(true) }, '+ LIBRARY'),
      t('model', 'MODEL & SLICE'), t('parts', 'PARTS'), t('playground', 'PLAYGROUND'), t('project', 'PROJECTS'),
      h('button', { class: 'tab collapse', type: 'button', onclick: () => this.toggleLeft() }),
    );
    for (const [key, label] of SHEET_TABS) {
      this.sheetTabs.append(h('button', { class: 'tab', type: 'button', dataset: { tab: key }, onclick: () => this.setSheetTab(key) }, label));
    }
  }

  register(key: PanelKey, el: HTMLElement): void {
    this.panels.set(key, el);
  }

  onLayout(fn: (l: Layout) => void): void {
    this.layoutFns.push(fn);
  }

  /** Called whenever panel visibility may have changed (tabs, layout, overlay). */
  onVisibility(fn: () => void): void {
    this.visFns.push(fn);
  }

  setLeftTab(t: LeftTab): void {
    this.leftTab = t;
    this.leftOpen = true;
    this.apply();
  }

  setSheetTab(t: SheetTab): void {
    this.sheetTab = t;
    this.apply();
  }

  toggleLeft(open?: boolean): void {
    this.leftOpen = open ?? !this.leftOpen;
    this.apply();
  }

  /** Show a panel wherever it lives in this layout (parts/model/library…). */
  reveal(key: PanelKey): void {
    if (this.layout === 'phone') this.setSheetTab(key === 'printer' || key === 'job' ? 'print' : (key as SheetTab));
    else if (key === 'library') this.openLibrary(true);
    else if (key === 'parts' || key === 'model' || key === 'project' || key === 'playground') this.setLeftTab(key);
  }

  openLibrary(on: boolean): void {
    if (this.layout === 'phone') {
      if (on) this.setSheetTab('library');
      return;
    }
    this.libraryOpen = on;
    document.body.classList.toggle('modal-open', on);
    this.apply();
  }

  isVisible(key: PanelKey): boolean {
    if (env.kiosk) return false;
    if (this.layout === 'phone') {
      const tab = key === 'printer' || key === 'job' ? 'print' : key;
      return this.sheetTab === tab;
    }
    if (key === 'library') return this.libraryOpen;
    if (key === 'parts' || key === 'model' || key === 'project' || key === 'playground') return this.leftOpen && this.leftTab === key;
    return true;
  }

  apply(): void {
    const l = (this.layout = computeLayout());
    const a = this.app;
    for (const c of ['pc', 'tablet', 'phone', 'projector']) a.classList.toggle(`layout-${c}`, c === l);
    a.classList.toggle('left-open', this.leftOpen && l !== 'phone');
    a.classList.toggle('lib-open', this.libraryOpen && l !== 'phone');
    const P = (k: PanelKey) => this.panels.get(k);
    if (!env.kiosk) {
      if (l === 'phone') {
        for (const k of ['parts', 'model', 'project', 'playground', 'library', 'printer', 'job', 'camera'] as PanelKey[]) {
          const el = P(k);
          if (!el) continue;
          if (el.parentElement !== this.sheetBody) this.sheetBody.append(el);
          el.hidden = !this.isVisible(k);
        }
      } else {
        for (const k of ['parts', 'model', 'project', 'playground'] as PanelKey[]) {
          const el = P(k);
          if (!el) continue;
          if (el.parentElement !== this.leftBody) this.leftBody.append(el);
          el.hidden = this.leftTab !== k;
        }
        const lib = P('library');
        if (lib && lib.parentElement !== this.libFrame) this.libFrame.append(lib);
        if (lib) lib.hidden = false;
        for (const k of ['printer', 'job', 'camera'] as PanelKey[]) {
          const el = P(k);
          if (!el) continue;
          if (el.parentElement !== this.right) this.right.append(el);
          el.hidden = false;
        }
      }
    }
    for (const b of this.leftTabs.querySelectorAll<HTMLElement>('[data-tab]')) b.classList.toggle('on', this.leftOpen && b.dataset.tab === this.leftTab);
    this.leftTabs.querySelector('.collapse')!.textContent = this.leftOpen ? '◂ HIDE PANEL' : '▸ SHOW PANEL';
    for (const b of this.sheetTabs.querySelectorAll<HTMLElement>('[data-tab]')) b.classList.toggle('on', b.dataset.tab === this.sheetTab);
    for (const fn of this.layoutFns) fn(l);
    for (const fn of this.visFns) fn();
    this.schedule();
    // the left drawer slides; measure again once it has landed
    setTimeout(() => this.schedule(), 420);
  }

  schedule(): void {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => {
      if (computeLayout() !== this.layout) {
        this.apply();
        return;
      }
      const r = this.computeFree();
      const f = this.vpframe.style;
      f.transform = `translate(${Math.round(r.x)}px, ${Math.round(r.y)}px)`;
      f.width = `${Math.round(r.w)}px`;
      f.height = `${Math.round(r.h)}px`;
      this.onFree(r);
    });
  }

  computeFree(): Rect {
    const W = innerWidth, H = innerHeight;
    if (env.onPlate) return { x: W * 0.035, y: H * 0.115, w: W * 0.93, h: H * 0.855 };
    if (env.playground && env.projector) {
      return { x: W * 0.04, y: H * 0.055, w: W * 0.92, h: H * 0.80 };
    }
    if (env.playground) {
      const mobile = W < 700;
      return { x: mobile ? 12 : 300, y: mobile ? 66 : 76,
        w: W - (mobile ? 24 : 324), h: Math.max(100, H - (mobile ? 380 : 280)) };
    }
    // projector: generous keystone/overscan margins; the band under the hologram is kept for captions
    if (env.projector) return { x: W * 0.08, y: H * 0.07, w: W * 0.84, h: H * 0.6 };
    if (env.kiosk) return { x: W * 0.04, y: H * 0.06, w: W * 0.92, h: H * 0.74 };
    const top = (this.layout === 'phone' ? this.topbar : this.leftTabs).getBoundingClientRect().bottom + 8;
    const vb = this.viewbar.getBoundingClientRect();
    if (this.layout === 'phone') {
      const bottom = (vb.height ? vb.top : this.stage.getBoundingClientRect().bottom) - 6;
      return { x: 6, y: top, w: W - 12, h: Math.max(80, bottom - top) };
    }
    const left = this.leftOpen ? this.left.getBoundingClientRect().right + 14 : this.leftHandle.getBoundingClientRect().right + 14;
    const right = this.right.getBoundingClientRect().left - 14;
    const bottom = (vb.height ? vb.top : H) - 10;
    return { x: left, y: top, w: Math.max(120, right - left), h: Math.max(120, bottom - top) };
  }
}
