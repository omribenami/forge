// Data shapes from docs/ARCHITECTURE.md. Fields the backend may omit are optional so the HUD degrades.

export type Vec3 = [number, number, number];

export interface Temp { actual: number; target: number }

export type PrinterStateName =
  | 'offline' | 'connecting' | 'idle' | 'heating' | 'printing' | 'pausing' | 'paused' | 'cancelling' | 'error';

export interface PrinterState {
  connected: boolean;
  backend: string;
  state: PrinterStateName;
  message: string;
  temps: { hotend?: Temp; bed?: Temp; chamber?: Temp };
  position: { x: number; y: number; z: number; e: number } | null;
  fan_percent: number;
  speed_percent: number;
  flow_percent: number;
  bed: { x: number; y: number; z: number };
  job: JobState | null;
}

export type JobStateName =
  | 'starting' | 'printing' | 'pausing' | 'paused' | 'resuming' | 'cancelling' | 'done' | 'cancelled' | 'failed';

export interface JobState {
  id: string;
  gcode_id: string;
  name: string;
  state: JobStateName;
  progress: number;
  line: number;
  line_count: number;
  layer: number;
  layer_count: number;
  z: number;
  elapsed_s: number;
  remaining_s: number | null;
  started_at: number | string;
  finished_at: number | string | null;
  paused_reason: string | null;
  filament_used_mm: number;
}

export interface Part {
  id: string;
  name: string;
  description?: string;
  function?: string;
  print_notes?: string;
  color?: string;
  bbox_mm?: { min: Vec3; max: Vec3 };
  centroid?: Vec3;
  volume_cm3?: number;
  explode?: Vec3;
}

export interface Issue { level: 'info' | 'warn' | 'error'; text: string }

export interface Analysis {
  bbox_mm: { x: number; y: number; z: number };
  volume_cm3: number;
  surface_area_cm2?: number;
  triangles?: number;
  watertight?: boolean;
  est_filament_g?: number;
  est_print_minutes?: number | null;
  overhang_ratio?: number;
  fits_bed?: boolean;
  issues?: Issue[];
}

export interface Model {
  id: string;
  title: string;
  source: string;
  source_url?: string;
  source_id?: string | null;
  /** A design of several files, imported whole. */
  kit?: { files: string[]; arranged: 'as designed' | 'side by side' };
  complete?: boolean;
  missing_files?: string[];
  other_files?: string[];
  author?: string;
  license?: string;
  description?: string;
  created_at?: number | string;
  version: number;
  versions?: { n: number; op_summary: string; created_at?: number | string }[];
  files?: { name: string; kind: string }[];
  analysis: Analysis | null;
  parts: Part[];
  thumbnail_url?: string;
  glb_url?: string;
}

export interface GcodeFile {
  id: string;
  name: string;
  model_id: string | null;
  created_at?: number | string;
  size_bytes?: number;
  line_count?: number;
  layer_count?: number;
  est_seconds?: number | null;
  filament_mm?: number | null;
  filament_g?: number | null;
  max_z?: number;
  bbox?: { min: Vec3; max: Vec3 };
  slicer?: string;
  profile?: string;
  settings?: Record<string, unknown>;
}

export interface GcodeLayer { z: number; line_start: number; line_end: number; seg_start: number; seg_count: number }

export type Verdict = 'ok' | 'warning' | 'failure' | 'unknown';

export interface VisionCheck {
  id: string;
  at: number | string;
  job_id: string | null;
  camera_id: string;
  snapshot_url: string;
  verdict: Verdict;
  confidence: number;
  issues: { kind: string; text: string }[];
  summary: string;
  action_taken: 'none' | 'paused' | 'asked';
}

export interface VisionStatus {
  enabled: boolean;
  camera_id: string;
  interval_s: number;
  first_check_after_layers: number;
  timelapse: boolean;
  pause_threshold: number;
  warn_threshold: number;
  last: VisionCheck | null;
}

export interface AttentionOption { action: string; label: string }

export interface Attention {
  id: string;
  created_at: number | string;
  kind: 'print_failure' | 'needs_input' | 'filament' | 'done' | string;
  job_id: string | null;
  title: string;
  message: string;
  snapshot_url: string | null;
  options: AttentionOption[];
  status: 'open' | 'answered' | 'expired';
  answer: { action: string; note?: string; by?: string; at?: number | string } | null;
}

export type ViewerMode = 'hologram' | 'solid' | 'xray' | 'wireframe' | 'toolpath' | 'live';

export interface DisplayInfo { id: string; kind: string; since?: number | string }

export interface ViewerState {
  model_id: string | null;
  gcode_id: string | null;
  mode: ViewerMode;
  explode: number;
  focus_part: string | null;
  isolated: boolean;
  layer: number | null;
  auto_rotate: boolean;
  supports?: boolean;
  camera?: { yaw?: number; pitch?: number; distance?: number } | null;
  displays?: DisplayInfo[];
}

export interface ViewerCommand {
  cmd: string;
  args?: Record<string, any>;
  target?: string;
}

// ------------------------------------------------------------------ playground

export type PlaygroundShape = 'surface' | 'box' | 'cylinder' | 'sphere' | 'controller' | 'model';

export interface PlaygroundRef {
  id: string;
  shape: PlaygroundShape | string;
  label?: string | null;
  color?: string | null;
  visible: boolean;
  /** content space of the scene's model: printer mm, Z up */
  position: Vec3;
  /** degrees, content space */
  rotation: Vec3;
  scale: number;
  /** box-ish shapes (surface, box) */
  size?: Vec3;
  /** cylinder, sphere */
  radius?: number;
  height?: number;
  /** shape 'model': the library model used as context */
  model_id?: string | null;
}

export interface PlaygroundTransform {
  position: Vec3;
  rotation: Vec3;
  scale: number;
  visible: boolean;
}

/** How a part behaves in the physics check. Missing fields use the defaults in physics/sim.ts. */
export interface PartPhysics {
  material?: string;
  /** clamped in place */
  held?: boolean;
  /** scene id of the part it moves with */
  glued_to?: string | null;
  /** magnets: north on local -Z instead of +Z */
  flip?: boolean;
}

export interface PlaygroundScene {
  /** by scene id; the primary model is 'base' */
  physics?: Record<string, PartPhysics>;
  model_transform?: PlaygroundTransform;
  model_id: string | null;
  name: string | null;
  refs: PlaygroundRef[];
}

export interface PlaygroundCatalogItem {
  shape: PlaygroundShape | string;
  label: string;
  size?: Vec3;
  radius?: number;
  height?: number;
}

export interface SearchHit {
  source: string;
  id: string;
  title: string;
  author?: string;
  thumbnail?: string;
  url?: string;
  likes?: number;
  downloads?: number;
  license?: string;
  summary?: string;
}

export interface SearchDetail extends SearchHit {
  description?: string;
  files: { index: number; name: string; size?: number }[];
  images?: string[];
}

export interface Profile { id: string; name: string; printer?: string; kind?: string }

export interface Frame<T = any> { type: string; data: T; ts: number }

export interface Hello {
  printer: PrinterState | null;
  job: JobState | null;
  viewer: ViewerState | null;
  playground?: PlaygroundScene | null;
  vision: VisionStatus | null;
  attention: Attention[];
}

export type ProjectItemStatus = 'pending' | 'sliced' | 'printing' | 'done' | 'failed' | 'skipped';

export interface ProjectItem {
  n: number;
  name: string;
  label?: string;
  model_id: string | null;
  quantity: number;
  done_count: number;
  status: ProjectItemStatus;
  gcode_id: string | null;
  job_ids?: string[];
  note?: string;
  importing?: boolean;
  error?: string;
  est_seconds?: number | null;
  filament_g?: number | null;
  est?: boolean;
  title?: string;
  thumbnail_url?: string;
}

export interface Project {
  id: string;
  title: string;
  source: string;
  source_id?: string | null;
  source_url?: string;
  created_at?: number;
  updated_at?: number;
  notes?: string;
  description?: string;
  items: ProjectItem[];
  progress: { done: number; total: number; fraction: number; items_done: number; items_total: number };
  next_item: number | null;
  importing?: number;
  totals: { est_seconds: number | null; filament_g: number | null; remaining_seconds: number | null; remaining_g: number | null; estimated: boolean };
}
