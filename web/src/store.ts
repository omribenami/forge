// Tiny reactive store: one Signal per slice of server/UI state.
import type {
  Attention, DisplayInfo, GcodeFile, JobState, Model, PlaygroundCatalogItem, PlaygroundScene, PrinterState, Project,
  VisionCheck, VisionStatus, ViewerMode,
} from './types';
import type { LinkStatus } from './net/link';

export class Signal<T> {
  private subs = new Set<(v: T, prev: T) => void>();
  constructor(public value: T) {}
  set(v: T): void {
    const prev = this.value;
    this.value = v;
    for (const fn of this.subs) fn(v, prev);
  }
  /** Subscribe; fires immediately with the current value unless lazy. */
  on(fn: (v: T, prev: T) => void, lazy = false): () => void {
    this.subs.add(fn);
    if (!lazy) fn(this.value, this.value);
    return () => this.subs.delete(fn);
  }
}

export interface ViewSnapshot {
  mode: ViewerMode;
  explode: number;
  focus: string | null;
  isolated: boolean;
  selected: string | null;
  layer: number | null;
  layerCount: number;
  section: number | null;
  autoRotate: boolean;
  annotate: boolean;
  supports: boolean;
  hasModel: boolean;
  hasToolpath: boolean;
  loading: string | null;
}

export type ShareMode = 'follow' | 'lead' | 'solo';

const HISTORY = 240;

export const store = {
  link: new Signal<LinkStatus>('connecting'),
  printer: new Signal<PrinterState | null>(null),
  job: new Signal<JobState | null>(null),
  vision: new Signal<VisionStatus | null>(null),
  lastCheck: new Signal<VisionCheck | null>(null),
  attention: new Signal<Attention[]>([]),
  displays: new Signal<DisplayInfo[]>([]),
  model: new Signal<Model | null>(null),
  gcode: new Signal<GcodeFile | null>(null),
  models: new Signal<Model[]>([]),
  gcodes: new Signal<GcodeFile[]>([]),
  slice: new Signal<{ model_id: string; progress: number; message: string } | null>(null),
  lastSlice: new Signal<GcodeFile | null>(null),
  projects: new Signal<Project[]>([]),
  playground: new Signal<PlaygroundScene | null>(null),
  playgroundCatalog: new Signal<PlaygroundCatalogItem[]>([]),
  view: new Signal<ViewSnapshot>({
    mode: 'hologram', explode: 0, focus: null, isolated: false, selected: null, layer: null, layerCount: 0, section: null,
    autoRotate: false, annotate: false, supports: true, hasModel: false, hasToolpath: false, loading: null,
  }),
  share: new Signal<ShareMode>('follow'),
  temps: {
    hotend: [] as number[],
    bed: [] as number[],
    hotendTarget: [] as number[],
    bedTarget: [] as number[],
  },
};

export function pushTemps(p: PrinterState): void {
  const t = store.temps;
  const push = (arr: number[], v: number | undefined) => {
    arr.push(Number.isFinite(v) ? (v as number) : NaN);
    if (arr.length > HISTORY) arr.shift();
  };
  push(t.hotend, p.temps?.hotend?.actual);
  push(t.bed, p.temps?.bed?.actual);
  push(t.hotendTarget, p.temps?.hotend?.target);
  push(t.bedTarget, p.temps?.bed?.target);
}
