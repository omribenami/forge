# Forge — architecture and contract

Forge is a standalone fabrication server: it finds, downloads, generates, modifies and explains
3D models, slices them, drives a 3D printer end to end, watches the print through a camera with a
vision model, and presents everything in a holographic "workshop HUD" that runs in any browser
(PC, wall tablet, phone). Any assistant (Omarchy, Home Assistant, scripts) controls it over the
HTTP/WebSocket API below. Forge never depends on the assistant.

This file is the CONTRACT between components. Change it only together with every side.

## Runtime

- Python >= 3.11, FastAPI + uvicorn, one process. Default port **8484**.
- Runs next to the printer (USB). Ships as a Docker image (`deploy/`), with the serial device and
  `prusa-slicer` + `openscad` + `ffmpeg` inside.
- Data dir (`config.data_dir`, default `./data`):
  ```
  data/models/<model_id>/meta.json            Model record (below)
  data/models/<model_id>/v<N>.stl|.3mf        versions (v0 = original download)
  data/models/<model_id>/current.glb          viewer mesh of the current version, one node per part
  data/models/<model_id>/thumb.png
  data/gcode/<gcode_id>.gcode + <gcode_id>.json (meta) + <gcode_id>.toolpath.bin + <gcode_id>.layers.json
  data/snapshots/<yyyymmdd>/<ts>-<camera>.jpg
  data/timelapse/<job_id>/<frame>.jpg (+ <job_id>.mp4 when done)
  data/state/*.json                           job history, vision settings, attention requests, the playground scene
  ```
- IDs: short url-safe strings (`forge.store.new_id(prefix)`, e.g. `m_8f3k2a`, `g_...`, `j_...`, `a_...`).

## Module ownership

| Area | Files |
|---|---|
| core (shared, already written) | `config.py`, `events.py`, `store.py`, `ai.py` |
| server + printer | `app.py`, `printer/*`, `viewer.py`, `api/printer.py`, `api/viewer.py`, `api/system.py` |
| models | `models/*`, `api/models.py`, `api/gcode.py` |
| vision | `vision/*`, `api/vision.py` |
| HUD | `web/` (Vite + three.js) building into `src/forge/static/` |
| integration + deploy | `deploy/`, `integrations/omarchy/`, `README.md` |

Each `api/<x>.py` exposes `router = fastapi.APIRouter()`; `app.py` mounts every router under
`/api` and serves `src/forge/static/` at `/` (SPA fallback to `index.html`).
Services are reached through `forge.app.services(request)` → an object with attributes
`config, bus, printer (PrinterManager), jobs (JobManager), library (ModelLibrary),
gcode (GcodeStore), slicer (Slicer), vision (Watchdog), attention (AttentionBoard), viewer (ViewerHub),
projects (ProjectStore)`.
Each component exposes a `create(config, bus, services) -> obj` factory plus optional async
`start()` / `stop()`; app.py builds them in that order and starts them on startup.

## Auth

If `config.api_token` is set, every `/api` request except `GET /api/health` must carry
`Authorization: Bearer <token>` or `?token=<token>` (the HUD gets it from its URL once and keeps it
in localStorage). Unset = open on the LAN.

## Quest 3

The [Quest workshop](QUEST.md) uses the normal HUD store and reads model and toolpath
assets over the existing API. Each immersive session owns its part poses and magnetic links.
Save writes whole-model placement through `PUT /playground`. Discarding a model calls
`POST /playground/remove` (or hides the primary) at once, and undo puts it back.
The optional Gemini Live integration requires Forge token authentication and a configured
HTTPS Omarchy bridge. All routes below use the `/api/quest` prefix.

- `GET /voice` reports configuration and the presence of a pairing cookie.
- `POST /pair` exchanges `{token}` with the configured bridge and sets a scoped Secure, HttpOnly cookie.
- `WS /call` requires the cookie, accepts one WebRTC offer as SDP text and returns an answer as `{sdp}`. Audio flows over WebRTC. One headset call is active per server process. It posts the offer to the bridge's `/api/live/offer`. With it goes `app`: the name, instructions, control schema (`ACTIONS`, `PARAMETERS` in `api/quest.py`) and the tools that act on other screens. The bridge then runs those actions over the call's data channel: `omarchy.tool_call {id, arguments}` to the headset, `omarchy.tool_result {id, ok, message}` back. The headset sends `omarchy.context {part: scene|focus, text}` when either changes. A call within 30 minutes of the last continues its conversation.
- `POST /invite` `{token}` stores an Omarchy pairing token and returns `{code, expires_s}`: six digits, one use, five minutes, five guesses.
- `POST /join` `{code}` is the one route here that needs no API token. The right code pairs the headset as `/pair` does and returns `{paired, token}` with the Forge API token.
- `POST /look {jpeg, question, scene}` describes a render with `ai.vision_model`: `{seen}`. 503 without a model.
- `GET /find?q=` searches the model sites for the gallery: `{results: [{source, id, title, author, license, free, picture}]}`, what can be imported (`free`) first. `GET /find/{source}/{id}.jpg` is the small picture of a recent result. The headset imports through `POST /models/import`.
- `POST /note {text, state, by}` (`by`: `user` or `workshop`) writes a remark about the workshop to the log and appends it to `data/state/quest-notes.jsonl` with the time (`at`). 204.
- `WS /physics` runs the workshop's physics in a Node process on Forge's computer, one per headset and three at most. Binary messages are pieces of one stream of orders, each framed as in `web/src/physics/wire.ts`; text messages are news, first `{ready: true, cpu}`, then `News` of `web/src/physics/bench.ts`. It closes at once where Node or the HUD build is missing, and the headset then runs its own.
- `POST /wake/report` logs how the headset's detector is doing: numbers only.
- `GET /wake` and `GET /wake/{melspectrogram|embedding|wake}.onnx` pass on the wake word of the paired Omarchy, for detection in the headset.
- `POST /command` sends the same actions (and `inspect`) over the active call socket with a fresh correlation key. The headset replies with that key and its current workspace state. Only `inspect` includes a base64 JPEG. A second concurrent request returns 409. A missing acknowledgement returns 504 after 15 seconds (45 for `look`). Check status before repeating any relative edit. The socket bypasses shared event history.

## Events (WebSocket `GET /api/ws`)

Server → client frames: `{"type": str, "data": {...}, "ts": float}`. On connect the server sends
`hello` with a snapshot: `{"printer": PrinterState, "job": JobState|null, "viewer": ViewerState,
"vision": VisionStatus, "attention": [Attention open]}`.
Client → server: `{"type":"hello","display":"pc|tablet|phone|projector|<name>"}` and
`{"type":"viewer.command","data":ViewerCommand}`.

`forge.events.EventBus.publish(type, data)` is the only way to emit. Types:

| type | data |
|---|---|
| `printer.state` | PrinterState (≤ 10 Hz while printing, otherwise ≤ 2 Hz, and on every change of `state`) |
| `printer.log` | `{"dir":"tx"|"rx","line":str}` (only when a terminal client asked: throttled) |
| `job.update` | JobState |
| `job.finished` | JobState (state done/cancelled/failed) |
| `model.updated` | Model |
| `model.parts` | `{"model_id", "parts":[Part]}` |
| `slice.progress` | `{"model_id","progress":0..1,"message"}` |
| `slice.done` | GcodeFile |
| `vision.check` | VisionCheck |
| `attention.new` / `attention.answered` | Attention |
| `viewer.command` | ViewerCommand (to every display) |
| `viewer.state` | ViewerState |
| `notice` | `{"level":"info|warn|error","text":str}` (spoken/shown by clients) |
| `project.updated` | Project (as GET returns it), or `{"id", "deleted": true}` |

## Data shapes (JSON)

```
PrinterState {
  connected: bool, backend: "marlin"|"octoprint"|"moonraker"|"simulator",
  state: "offline"|"connecting"|"idle"|"heating"|"printing"|"pausing"|"paused"|"cancelling"|"error",
  message: str,                                   # last firmware/backend message or error
  temps: { hotend: {actual, target}, bed: {actual, target}, chamber?: {...} },
  position: {x, y, z, e} | null,
  fan_percent: num, speed_percent: num, flow_percent: num,
  bed: {x, y, z}                                  # build volume mm
  job: JobState | null
}
JobState {
  id, gcode_id, name, state: "starting"|"printing"|"pausing"|"paused"|"resuming"|"cancelling"|"done"|"cancelled"|"failed",
  progress: 0..1 (by bytes/lines sent), line: int, line_count: int,
  layer: int, layer_count: int, z: float,
  elapsed_s, remaining_s (slicer estimate scaled by progress) | null,
  started_at, finished_at | null, paused_reason: str | null, filament_used_mm
}
Model {
  id, title, source: "printables"|"thingiverse"|"myminifactory"|"makerworld"|"nasa"|"smithsonian"|"url"|"upload"|"generated",
  source_url, author, license, description, created_at,
  version: int, versions: [{n, op_summary, created_at}],
  files: [{name, kind:"stl"|"3mf"|"obj"|"step"|"scad"}],
  analysis: Analysis | null, parts: [Part], thumbnail_url, glb_url
}
Analysis {
  bbox_mm: {x,y,z}, volume_cm3, surface_area_cm2, triangles, watertight: bool,
  est_filament_g, est_print_minutes | null, overhang_ratio, fits_bed: bool,
  issues: [{level:"info|warn|error", text}]
}
Part {
  id ("p0".."pN", also the GLB node name), name, description, function, print_notes,
  color: "#rrggbb", bbox_mm: {min:[x,y,z], max:[x,y,z]}, centroid: [x,y,z], volume_cm3,
  explode: [dx,dy,dz]   # unit direction for the exploded view
}
GcodeFile {
  id, name, model_id | null, created_at, size_bytes, line_count, layer_count,
  est_seconds | null, filament_mm | null, filament_g | null, max_z,
  bbox: {min:[x,y,z], max:[x,y,z]}, slicer, profile, settings: {layer_height, infill, supports, ...}
}
VisionCheck {
  id, at, job_id | null, camera_id, snapshot_url,
  verdict: "ok"|"warning"|"failure"|"unknown", confidence: 0..1,
  issues: [{kind:"spaghetti"|"detached"|"broken_off"|"layer_shift"|"blob"|"warping"|"stringing"|"under_extrusion"|"no_extrusion"|"bed_empty"|"obstruction"|"other", text}],
  summary: str, action_taken: "none"|"paused"|"asked",
  part_area: "clear"|"partly_hidden"|"hidden"|"out_of_view"|null   # how much of the part's spot the camera saw
}
VisionStatus { enabled, camera_id, interval_s, pause_threshold, warn_threshold, last: VisionCheck | null }
Attention {
  id, created_at, kind: "print_failure"|"needs_input"|"filament"|"done", job_id | null,
  title, message, snapshot_url | null,
  options: [{action:"resume"|"cancel"|"ignore"|"retry_check"|"custom", label}],
  status: "open"|"answered"|"expired", answer: {action, note, by, at} | null
}
ViewerState {
  model_id | null, gcode_id | null, mode, explode: 0..1, focus_part | null, isolated: bool,
  layer: int | null, auto_rotate: bool, camera: {yaw, pitch, distance} , displays: [{id, kind, since}]
}
ViewerCommand { cmd, args: {...}, target: "all" | <display id> }
```

## REST endpoints (all under `/api`)

System: `GET /health` → `{ok, version}`; `GET /system` → `{version, config_summary, capabilities:{slicer, openscad, ffmpeg, ai, cameras}}`.

Printer (server+printer owner):
- `GET /printer` → PrinterState
- `POST /printer/connect` `{port?, baud?}`; `POST /printer/disconnect`
- `POST /printer/gcode` `{lines:[str]}` (refused while printing unless the line is in the live-tune allow list: M104/M140/M106/M107/M220/M221/M290 babystep)
- `POST /printer/home` `{axes:"XYZ"}`; `POST /printer/jog` `{x?,y?,z?,feed?}` (relative); `POST /printer/temperature` `{hotend?, bed?}`
- `POST /printer/fan` `{percent}`; `POST /printer/speed` `{percent}`; `POST /printer/flow` `{percent}`; `POST /printer/babystep` `{z_mm}`
- `POST /printer/emergency_stop` (M112, then reconnect required)
- `POST /jobs` `{gcode_id}` → JobState (409 if busy/offline); `GET /jobs/current` → JobState|null; `GET /jobs` → history
- `POST /jobs/current/pause` `{reason?}`, `POST /jobs/current/resume`, `POST /jobs/current/cancel` `{reason?}`

Models (models owner):
- `GET /models/search?q=&source=all|printables|thingiverse|myminifactory|makerworld|nasa|smithsonian&limit=20` → `[SearchHit{source, id, title, author, thumbnail, url, likes, downloads, license, summary}]`
- `GET /models/search/{source}/{id}` → detail with `files:[{index,name,size}]` and images
- `POST /models/import` `{source, id, file_index?}` or `{url}` → Model. Without `file_index` the whole design comes as one
  model: all its model files, one of each version, each file a part (or only the 3MF or "assembled" file that holds everything).
  Files that share coordinates stay as designed, others are laid out side by side: `kit {files, arranged: "as designed"|"side by side"}`.
  `complete: true` when nothing is missing, else `missing_files`; `other_files` = what was left out. `file_index` takes that one file.
- `POST /models/upload` (multipart `file`) → Model
- `POST /models/generate` `{prompt?, script?, engine?:"forma"|"openscad"}` → Model. Default engine is
  Forma (external `forma` binary, GPLv3, called as a subprocess only): the LLM writes Forma-Pipe (each
  named top-level shape becomes a Part), Forge evaluates it with `--strict --critique` and feeds errors
  back. `script` = raw Forma-Pipe from the caller, evaluated without an LLM. OpenSCAD is the fallback.
  The script (.forma/.scad) is kept as the version file so `edit`/`set_param` re-render.
- `GET /models` → [Model]; `GET /models/{id}` → Model; `DELETE /models/{id}`
- `GET /models/{id}/glb` → the current version as binary glTF, for display: above 300,000 triangles it is simplified (0.01 mm, at most 0.08 mm), while the model's files, slicing and analysis keep every triangle; one mesh node per part, node.name = part id; units mm, Z up as in the printer (the viewer rotates to Y-up itself)
- `GET /models/{id}/stl` → current version STL; `GET /models/{id}/thumb.png`
- `POST /models/{id}/transform` `{ops:[Op]}` → Model (new version). Op is one of
  `{op:"scale", factor?:num, size_mm?:{x?,y?,z?}, uniform?:true}`, `{op:"rotate", axis:"x|y|z", degrees}`,
  `{op:"mirror", axis}`, `{op:"lay_flat"}` (best face down), `{op:"center"}` (bed centre, z=0),
  `{op:"cut", axis, at_mm, keep:"below|above|both"}`, `{op:"repair"}`, `{op:"hollow", wall_mm}`,
  `{op:"drill", diameter_mm, axis, at:[x,y]}`, `{op:"emboss_text", text, face:"top|front|...", depth_mm, size_mm}`,
  `{op:"set_param", name, value}` (generated/.scad models only), `{op:"edit", instruction}` (LLM edit of a .scad model)
- `POST /models/{id}/undo` → Model; `GET /models/{id}/analysis` → Analysis
- `POST /models/{id}/parts/explain` → 202; emits `model.parts` when the LLM has named/explained the parts
- `POST /models/{id}/slice` `{profile?, overrides?:{layer_height, infill_percent, supports:bool, brim:bool, nozzle_temp, bed_temp, scale:number|"fit"}, parts?:[part id]}` (`scale` enlarges only this print, the model stays as it is; `"fit"` fills the printer's volume; `parts` slices only those parts, listed again in the GcodeFile's `settings.parts`, which is absent for a whole model) → 202 + `slice.progress`/`slice.done`; or `?wait=1` → GcodeFile
- `GET /profiles` → `[{id, name, printer, kind}]`

G-code (models owner): `GET /gcode`, `GET /gcode/{id}`, `POST /gcode/upload` (multipart), `DELETE /gcode/{id}`,
`GET /gcode/{id}/file`, `GET /gcode/{id}/layers` → `[{z, line_start, line_end, seg_start, seg_count}]`,
`GET /gcode/{id}/toolpath.bin` → little-endian Float32Array, 7 floats per extrusion segment:
`x0,y0,z0,x1,y1,z1,type` in file order; type: 1 outer wall, 2 inner wall, 3 infill, 4 solid infill,
5 top solid, 6 support, 7 skirt/brim, 8 bridge, 9 other. Travel moves are omitted.
The JobManager uses `layers` (`line_start`) to turn the current line into `layer`.

Vision (vision owner):
- `GET /vision/cameras` → `[{id, name, kind}]`; `GET /vision/cameras/{id}/snapshot.jpg`; `GET /vision/cameras/{id}/stream` (MJPEG)
- `GET /vision/status` → VisionStatus; `PUT /vision/settings` `{enabled?, camera_id?, interval_s?, pause_threshold?, warn_threshold?}`
- `POST /vision/check` → VisionCheck (now); `GET /vision/checks?job_id=` → [VisionCheck]
- `GET /snapshots/{path}` → stored jpg
- `GET /attention` → [Attention]; `POST /attention/{id}/answer` `{action, note?, by?}` → Attention
  (resume → jobs.resume, cancel → jobs.cancel, ignore → resume and suppress the same issue kind for 10 min)
- `GET /timelapse/{job_id}.mp4`

Playground stores the assembly in printer mm, Z up. `GET /playground` returns scene, catalog and recent focus. `PUT /playground` merges fields and `DELETE /playground` clears the scene. The scene is stored and survives a restart; models deleted meanwhile are left out. `POST /playground/remove` takes a unique reference `ref_id`. Changes broadcast as `playground.state`.

The optional scene field `physics` holds part settings for the physics check, by scene id (`base` for the primary): `{material?, held?, glued_to?, flip?}`. `material` is one of pla, petg, abs, tpu, rubber, wood, steel, ferrite, n35, n42, n52; `glued_to` is another scene id; `flip` turns a magnet's north to local −Z. Sending `physics` replaces the whole map, `{}` clears it, and settings of removed parts are dropped. The simulation itself runs in one browser and is never broadcast.

`POST /playground/contact` takes a scene `ref_id` (or `base`) and returns per-visible-part state, gap_mm, intersection_mm3 (null for open meshes, where only surface distance is known), proxies and scene. Optional direction (left/right, front/back, down/up) commits a rigid translation along the corresponding signed axis to first contact within 0.005 mm. Rotations are intrinsic XYZ degrees. The primary uses the source origin and references are centred on their bounds. Hidden parts are excluded. Unverified solids, failed sweeps and concurrent scene changes leave placement untouched.

Viewer (server owner): `GET /viewer/state`; `POST /viewer/command` ViewerCommand → ViewerState; `GET /viewer/displays`.
Commands (`cmd` → `args`): `load_model{model_id}`, `load_gcode{gcode_id}`, `live{}` (follow the active job),
`rotate{yaw?, pitch?, roll?}` (degrees, relative), `set_view{preset:"front|back|left|right|top|bottom|iso"}`,
`zoom{factor}` (>1 closer), `explode{amount:0..1}`, `focus_part{part_id}`, `isolate_part{part_id}`, `show_all{}`,
`highlight_part{part_id}`, `layer{index? , fraction?}`, `mode{mode:"hologram|solid|xray|wireframe|toolpath|live"}`,
`auto_rotate{on, speed?}`, `annotate{on}`, `reset{}`, `scan{}` (replay the hologram build-up effect), `say{text}` (caption on screen).
The hub keeps ViewerState for late joiners and rebroadcasts each command as `viewer.command`.

## AI

`forge.ai.AI` (already written): OpenAI-compatible chat completions (default the Vercel AI Gateway).
`await ai.complete(system, user, *, images=[jpeg bytes], json_schema=None, model=None)` → str or parsed dict.
Models from config: `ai.text_model`, `ai.vision_model`. `ai.available` is False without a key; every
caller must degrade gracefully (no explanations, vision verdict "unknown").

## Safety rules (printer)

- Never start a job unless state is idle and temps are not in error; never send G-code to a
  disconnected backend; thermal runaway / firmware `Error:` → state error + `notice` + Attention.
- Pause = finish the current move, retract 1 mm, lift Z 5 mm (bounded by max Z), park at
  (min X, max Y-10), keep temps; Resume = restore position, temps, prime, continue.
- Cancel = stop streaming, turn off heaters and fan, lift Z 10 mm, home X/Y, disable steppers (M84).
- Vision may only pause, never cancel, on its own.

## Contract additions (models, as built)

- Positions in `cut.at_mm` and `drill.at` are measured from the model's bbox minimum; Analysis has `bounds {min, max}`.
- Extra op options: `hollow.drain_hole_mm`, `emboss_text.mode: "emboss"|"engrave"`, `scale.factor` may be `[x,y,z]`.
  A Z `cut` with `keep:"both"` flips the top half onto its cut face beside the bottom half.
- Model extra fields: `params [{name, value, min, max, description}]`, `engine`, `prompt`, `generation`,
  `original_name`, `other_files`; versions carry `file`, `script`, `parts`. Model file kind may be `"forma"`.
- `POST /models/generate` also takes `title`; a bad caller `script` → 422 with Forma's errors.
- GcodeFile has `segment_count`; all timestamps are epoch seconds. Layer `line_start`/`line_end` are 0-based
  physical file lines (comments included), `line_end` exclusive; start G-code belongs to layer 0.
- Profile `kind`: `bundle|print|printer|filament|partial`.
- Slicing lays out a plate: touching bodies print as one object, separate bodies are dropped flat and arranged.
- Camera `view` hint (`top|front|iso`) in each camera's config; `GET /vision/cameras` returns it.
- Attention answers accept a per-attention `?key=` (notification buttons) checked by the vision router.

## Contract additions (server + printer, as built)

- WS: client may send `{"type":"terminal","on":bool}` to receive `printer.log`; after a client hello the server
  answers `{"type":"display", data:{id, kind, since}}`; an invalid viewer command gets an `error` frame.
- ViewerCommand `target` may be a display id or a display kind (`tablet`, `projector`...). Targeted commands do
  not change the shared ViewerState. ViewerState adds `highlight_part`, `annotate`, `auto_rotate_speed`.
- PrinterState adds `name`, `firmware`; JobState adds `message` (why it failed/cancelled).
  JobState `layer` is a 0-based index into the layer table (show `layer + 1` to people).
- A job may start while preheating; homing is refused while a job exists; jog/G-code allowed while paused.
- File pauses: M600 → pause + Attention `filament`; M0/M1/M25/M226/M601 → pause + Attention `needs_input`.
- Auth exemptions: `GET /api/snapshots/*` and `POST /api/attention/{id}/answer?key=…` (key checked by vision).
- JobManager starts a job with `jobs.start_job(gcode_id)`; "done" attentions come from the vision side.

## Contract additions (print projects, as built)

A model page often has several files (parts, versions, sizes). A project plans and tracks printing
some of them over days. Owner: `forge/projects.py` (ProjectStore, built last, optional like the
models area) + `api/projects.py`; stored in `data/state/projects.json`.

```
Project {
  id ("p_..."), title, source: "printables"|"thingiverse"|"myminifactory"|"makerworld"|"nasa"|"smithsonian"|"library", source_id | null, source_url,
  created_at, updated_at, notes, description (the designer's summary),
  items: [Item],
  # derived on every read:
  progress: {done, total, fraction, items_done, items_total},   # done/total count copies (quantity); skipped items left out
  next_item: n | null,                                          # first pending/sliced item, else the first failed one
  importing: int,                                               # files still being imported
  totals: {est_seconds, filament_g, remaining_seconds, remaining_g, estimated: bool}   # x quantity
}
Item {
  n (1-based), name (the source file name), label (readable: "Shark_v2.0_A.stl" -> "Shark v2.0 A"),
  model_id | null (null while importing), quantity (default 1), done_count,
  status: "pending"|"sliced"|"printing"|"done"|"failed"|"skipped", gcode_id | null, job_ids: [], note,
  file_index (source projects), importing?: true, error?: str (import failed),
  est_seconds, filament_g, est: bool   # per copy: the slice's numbers, else the model analysis (est true)
  title, thumbnail_url                 # of the model, on reads
}
```

- `POST /projects` `{source, id, files?: [index | name] | "all", quantity?: {name|label|n: copies}, title?, notes?}`
  -> Project. "all" (default) = every STL/3MF/OBJ/zip file of the source model. Each file becomes its own Model;
  a file already imported from the same source+id+file name (Model `source_file` or `original_name`) is reused.
  Imports run in the background one after the other (`project.updated` after each); `?wait=1` waits for them.
  New models of a several-file project are titled `"<model title> · <label>"` and carry `source_file`.
- `POST /projects` `{title?, model_ids: [...], quantity?, notes?}` -> Project from library models (source `library`).
- `GET /projects` (newest change first), `GET /projects/{id}`, `DELETE /projects/{id}` (models stay).
- `PATCH /projects/{id}/items/{n}` `{status?, quantity?, done_count?, note?}` -> Project. Manual tracking: status
  `done` raises done_count to quantity; changing done_count/quantity alone re-derives done/sliced/pending.
- Automatic tracking (bus listener; every project holding the model/G-code is updated):
  `slice.done` for an item's model -> gcode_id, est numbers, status `sliced` (not while `printing`; `done`/`skipped`
  keep their status). A model sliced before it joined a project is adopted the same way.
  `job.update` with an active state and a new job id whose gcode_id is an item's (else whose G-code's model is the
  item's model), for items pending/sliced/failed -> `printing`, job id appended.
  `job.finished` for that job: done -> done_count + 1, `done` once done_count >= quantity else back to `sliced`;
  failed/cancelled -> `failed` (gcode kept). On start, items left `printing` are settled from the job history.

