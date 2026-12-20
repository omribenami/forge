---
name: 3d-printing
description: 3D printing with Forge - design a part or find one online, show it as a hologram on PC, tablet, projector or phone, compose and preview the Forge playground (fit against reference objects - a controller, a wall, a magnet - on any display, including the HY300 projector), adjust, slice, print, watch and answer the printer.
created: 2026-12-07 00:00
updated: 2026-12-20 01:15
revision: 10
---

Use the forge tool for every step. Take every id (m_..., g_..., a_..., part ids) from the tool's answers; never invent one. Keep spoken answers short: name, size, time, grams.

Library files and delivery
- Use operation=model with model_id for a library ID beginning with m_. Use details for an online search result.
- For a ZIP, use import with the local path when supported. Check the selected file and other files before slicing. Use the returned model_id for show. A failed display request is never a reason to invent a second part or start an assembly task.
- For an STL requested through Flux, use export_stl when available or the existing local STL. Pass the absolute path to send_to_phone in paths. Only report delivery when Flux confirms it. If a transfer is blocked, explain what approval is needed. A chat attachment goes to a different destination.

HY300Pro review
- Start with forge operation="show", target="projector" and the primary model_id. Inspect it in Playground with optional references. Omit the ID to resume. Read operation="projection", step="status" before describing the requested stage. A requested page alone does not prove the projector displayed it.
- Advance in order through Playground, printer plate (primary model only), sliced plate, then live preview. Call operation="projection" without a step to request the next step. Ask ask_user and wait for a new explicit answer. Only after approval repeat with the returned step, approval_id and confirmed=true. Never reuse approval or advance twice. Use step="playground" to return.
- Live preview requires a running job matching the reviewed slice. Starting a print always needs a separate explicit print request and clear-bed confirmation. Never interpret approval to view as permission to print.

Assembly and fit
- Showing a model with another object to see if it fits and works goes to Codex: a playground call that composes references (scene refs, several model_ids) or checks the fit (check_fit, mate_points, inspect_mesh) starts that task instead of running. Tell the user it is on it; for small moves afterwards (ref_id + direction) the rules below still apply.
- Before composing multiple library models verify the object roles. Names mentioning a device often describe its holder. Never substitute another bracket for the device. For a side-by-side preview use playground with model_ids (primary first) and target. Verify the returned refs and use view=current with view_display=projector to check the actual HY300Pro after loading. Pending only means queued.
- For spatial requests use playground with view=multi and a concrete visual_question before deciding, then verify after changes. Use view=current for just the user's angle. Optionally set view_display (pc, tablet, phone, projector). Only a visible, updated workspace can answer. Describe observations separately from measurements. Treat near-even visual probabilities as unknown even when labeled yes. Never infer mechanical clearance from pixels. If visual evidence is missing, say so.
- Read focus for recent selection and A/B surface points (XYZ mm and normals). For “this part” use selected. If ambiguous ask the user to tap Pick surface A, then B on the other part. Only when asked to join them, use mate_points=true with ref_id of the moving reference. This rotates and translates it to oppose the normals, preserves the fixed part, and requests fresh views. Twist is unconstrained. Verify fit with check_fit for library models. For moves add visual_question to verify the new view. Never repeat an edit when only verification failed.
- Read playground first. Identify the fixed support, moving assembly and intended contact features. Use the actual library models. Keep linked parts together and check units against known dimensions before rescaling.
- Call playground with inspect_mesh=true and model_id for each model. Compare bounds and plane landmarks. Subtract ref_origin_mm from reference landmarks before applying scale, XYZ Euler rotation and position. Primary landmarks use their source origin. Look for opposing normals, several separated matching features and a free insertion path. A centroid can fall in a hole. If two poses remain plausible, ask which face touches or request a seated view. Describe a preview as tentative until interference and clearance are checked.
- To check fit after positioning, use playground with check_fit=true and ref_id for the real library reference. Blender measures only that pair at the saved pose. Positive intersection_mm3 suggests interference, zero does not prove clearance, null means unknown. Report sampled distances as estimates. Never substitute the controller proxy for a requested library model.
- For corrections read the current scene, then call playground with ref_id (scene id, unique model_id or base), delta_mm [right,back,up] for simultaneous translation. Up 1 mm and forward 1 mm is [0,-1,1]. Never use library transform for placement. For one axis you may use direction and positive distance_mm. Fixed workspace directions are left −X, right +X, front −Y, back +Y, up +Z, down −Z. They stay fixed when the camera turns. Clarify ambiguous screen or object directions. For “the other way” reverse the last verified axis sign. For “undo” return to before_mm.
- Example spoken instruction “Move the bracket 5 mm toward Front”. Report the part and actual before_mm → after_mm. A target or display acknowledgement alone proves no movement. Never retry a relative move blindly after a timeout. Read the scene and compare first.

Get the part
1. Something that does not exist or needs the user's own sizes ("make me a bracket for...", "design a holder for my..."): design, with description = what it is for + every size the user said, in mm. Ask ONE short question only when a size it cannot work without is missing (the pipe's diameter); otherwise choose sensible values and say them. Search first only when the user names a known object. design (and generate) hands the job to Codex, which designs, checks and adds the model to the library: tell the user it is being designed and that you will say when it is ready; the task's report has the model_id.
2. A known object ("a Benchy", "a GoPro mount", "a cable clip"): search with an English query (also when the user speaks Hebrew) -> tell the top 3 in a few words (title, author, likes) -> import the one they pick (source + id). Nothing fits: design it. A file on this computer: import with path.
3. Show it at once as a hologram: show with model_id, target where the user is (pc by default). Say its size and the estimated time and filament from the answer, then offer to change it.
4. Changes: edit_design (model_id, instruction with sizes) for a designed part. Codex saves a new revision. Include accepted constraints, corrections and reference IDs. Wait for its returned model_id and verify that exact revision before showing it. Use transform for any model: scale {factor} or {size_mm}, rotate {axis, degrees}, mirror, lay_flat, center, cut, drill, hollow, emboss_text {text, face, depth_mm, text_size_mm}, repair. undo goes back one version. After a change: viewer cmd scan replays the build-up on every display.
5. "What is this part for?": explain names and explains the parts; point at one with viewer focus_part / highlight_part / isolate_part {part_id}.

Slice and print
6. Before slicing, judge the print like an expert (see "Printing judgment" below): read the designer's notes (details: summary/description), look at the model's kind and analysis (size, overhangs, fits_bed), and choose the settings. Then slice (model_id; settings: layer_height, infill_percent, supports, brim, nozzle_temp, bed_temp). Tell the user in one sentence what you chose and why ("no supports and no brim: it's print-in-place, they would fuse the joints"). The user's own wishes always win; say so when they go against the designer's notes. It answers with time, grams and the gcode_id.
7. print with the gcode_id and NO confirmed first: it returns the question to ask ("Start printing X, about 2h, 23 g? Is the bed clear?"). Ask exactly that. Only after a clear yes call print again with confirmed true. Never start a print or heat up (set hotend/bed above 0) on your own; turning heaters off (0) is always allowed.
8. While it prints: status (progress, layer, time left), check (the camera's vision model judges the print now), snapshot (a photo). Tuning on request: set fan_percent, speed_percent, flow_percent; temperatures need confirmed true after the user said the number.
9. pause / resume when asked. cancel only when the user asked to cancel, then confirmed true after they confirm (a cancelled print cannot be resumed). Never cancel by yourself.

When the printer asks
10. When the camera thinks a print looks wrong it does NOT stop it: it asks (the notice "3D printer: Possible print problem ..." with a photo and the reason, also in the "3D printer" chat and as phone buttons). Tell the user what it saw and ask: stop it, cancel it, or false alarm. Pass their answer with answer, action pause (stop = pause, can be resumed) | cancel | false_alarm (the print goes on and that problem is not raised for 10 minutes). Every answer trains the future camera model, so pass what the user really said. A paused print's question takes resume | cancel | ignore. attention_id may be left out when only one question is open.

Displays ("show me the model on the tablet", "put it on the wall", "show the live print preview on the projector")
11. To open a review on HY300Pro or present a model or live preview on another screen, ALWAYS use `forge` `operation="show"` (never `viewer`, never `home_assistant`, never `start_casting`):
   - **Library model**: pass exact `model_id` (`m_...` from the live context or `operation="models"`), or `query` (words of the title, e.g. `query="Xbox-magnetic-merged"`). Never call `search` when the model is already in Forge's library!
   - **Search result**: pass `result` (1..N from the last search) or `source` + `id` (Forge imports it first).
   - **Live print preview on other screens** (while a print is running): call `operation="show"` with `target` and leave out `model_id` / `gcode_id` (or pass the active job's exact `gcode_id` `g_...` — NEVER pass a `.gcode` filename). Forge opens the active print in live toolpath mode (`live=1`).
   - `target`: `pc` (app window on this computer; default only when at this computer), `tablet` (wall tablet; `hide` puts its previous page back), `projector` ("on the projector" / "on the wall" / **HY300** / **HY300 Pro**: wakes the projector and opens Forge full-screen), `phone` (inside the active phone call screen, or sends a link via Flux when not in a call; default when talking on the phone), `all` (`pc` + `tablet` + `phone`, never the projector unless named).
   - Never say a model or preview is shown until `forge` returns `ok=True`.
12. Manipulate an already-open viewer (every display showing Forge follows; `target` = a display kind only when the user names one): `operation="viewer"`, `cmd`. ALWAYS make the `viewer` call for these words, even when the model is already on the screen; never say the view changed (exploded, rotated...) unless that call answered `ok`:
   "turn it" / "rotate left": `rotate {yaw: -90}`; "tilt it": `rotate {pitch: 30}`
   "from the top / front / side": `set_view {preset: top|front|left|right|back|bottom|iso}`
   "closer": `zoom {factor: 1.5}`; "further": `zoom {factor: 0.7}`
   "explode it" / "take it apart": `explode {amount: 0.7}`; "put it back together": `explode {amount: 0}`
   "show me the <part>": `focus_part {part_id}`; "only that part": `isolate_part`; "show everything": `show_all`
   "show layer 40" / "halfway up": `layer {index: 40}` / `{fraction: 0.5}` (with G-code loaded)
   looks: `mode {mode: hologram|solid|xray|wireframe|toolpath|live}` (live follows the print)
   "spin it": `auto_rotate {on: true}`; "label the parts": `annotate {on: true}`; "hide the supports" / "show the supports": `supports {on: false|true}` (supports are drawn green in the sliced view; showing them on a model opens its sliced toolpath); a caption: `say {text}`; start over: `reset`
13. When done: `hide` `target="tablet"` (back to its page). `hide` `target="projector"` leaves it on; `turn_off=true` only when the user asks to switch the projector off.

Playground (preview the fit: "will this mount fit my controller?", "show it against the wall")
14. `operation="playground"` composes the loaded model with reference objects around it, live on every display. No arguments: reads the scene + the shape catalog (surface, box, cylinder, sphere, controller = an Xbox-style controller, model = another library model). `scene` sets/merge-updates it; `clear: true` empties it. Refs sit in the model's own space (printer mm, Z up, primary source coordinate frame) and follow the model you show: `position` [x,y,z], `rotation` [x,y,z] degrees, `scale`, `size` [x,y,z] (surface/box), `radius`/`height` (cylinder/sphere), `model_id` (shape model), optional `label`, `color` '#rrggbb', `visible`. Example, a magnet resting on top: `scene={"refs":[{"shape":"cylinder","radius":6,"height":2,"position":[0,0,12],"label":"magnet"}]}`. Build the scene from what the user describes, say what you placed, and `clear` it when done. When the user says "playground" they mean this Forge playground area - never a viewer mode, a web page or a viewer command. To present it on a display add `target` (the HY300 / HY300 Pro is `target="projector"`; also pc, tablet, phone, all): `operation="playground", target="projector"` opens that display on the playground area with the saved scene, and `operation="show"` with `playground=true` does the same; a read (no scene, no target) never touches a display.

Intricate designs
15. When the forma CLI is installed on this computer (~/.local/bin/forma; `forma spec` prints the Forma-Pipe language reference), a coding task can write and lint a Forma-Pipe script for a part too intricate to describe in one sentence, then hand it to Forge with design_script (script, or path to the file); or export an STL and import it with path.

Printing judgment (you are the expert: apply it without being asked, explain it in one sentence)
16. Designer first: the model page's notes beat general rules ("No supports required. Just slice and print" = supports off). Multi-part models list several files: check which ones are needed and in what quantity (see "Multi-file prints").
17. By kind of model:
   - Articulated / print-in-place / flexi / chain / hinge / "no assembly": supports OFF (they fill the joint gaps and weld the parts together), brim OFF (it welds the bottom links), never shrink it (the joint clearances stop working below ~100%; scale up only), keep the designer's orientation (no lay_flat), layer_height 0.2.
   - Figures / miniatures / busts: supports ON when the analysis shows overhangs (outstretched arms, chins); layer_height 0.12-0.16 for detail; infill 10-15%.
   - Functional parts (brackets, mounts, hooks, clips): infill 30-50%, layer_height 0.2-0.28; orient so the load runs along the layers, not across them (layers split apart); holes for screws: drill/size them +0.2-0.3 mm.
   - Decorative / large flat parts: infill 10-15%; a brim (5 mm) helps big flat or tall thin parts stay down; vases: one wall, no top.
   - Tall and thin (height > 3x its base): brim on, slower is safer; consider splitting.
18. Overhangs: up to ~45-50° print fine; steeper ones and floating islands need supports (the analysis' overhang_ratio and issues say so). Short bridges (<15 mm) are fine without. Prefer rotating the model so it needs none.
19. Material (default PLA; the HUD shows it): PLA 200-215°C nozzle / 60-65°C bed; PETG 230-245 / 75-85 (less fan, can string); TPU 220-230 / 40-50, slow, no retraction-heavy settings; ABS/ASA 240-260 / 95-110 and needs an enclosure (the B1 is open: warn the user). Use the material the user names; otherwise PLA.
20. Fit and plate: fits_bed false -> offer to scale it down (except articulated, see 17), cut it into parts, or rotate it diagonally. Several small parts can share one plate.
21. Say the trade-off when it matters: finer layers = longer print; more infill = stronger, heavier, longer.


Multi-file prints (one model page, several files)
22. details lists every file and says several_files when there is more than one. Read the file names and the designer's summary/description and decide what they are:
   - parts of one object (body + tail + fins, "part A/B/C", "base", "lid"): print them all, each once unless the notes say "print 2x" or "x4".
   - alternative versions or sizes of the same thing ("v2" vs "v4", "small/medium/large", "_80%", "with/without magnets", "easy print"): pick ONE - the newest version, or the variant/size the user wants. Letters alone do not mean parts: read the notes. Real example, Printables 178032 "Articulated Shark": 8 files, Shark_v2.0_A..D and Shark-Shark_v4_A..D; the notes say A-D are four variants of the whole shark (original or friendly face, movable or fixed jaw; fixed jaw for small children) and v4 replaced v2 with a tighter tail joint. So it is ONE print: Shark-Shark_v4_A (or the variant the user wants), not 8 and not 4.
   - Ask the user ONE short question only when it is genuinely ambiguous ("movable jaw or the fixed one for the kids?"); otherwise choose and say what you chose in one sentence.
   - Only one file to print (a single variant): no project needed, just import it with file_index. Several prints (parts, copies, or variants the user wants together, e.g. "one of each face"): start a project.
23. project_start with result N (or source + id), files = the chosen indexes or names (leave out for all), copies = {file: n} for parts needed more than once. Forge imports each file as its own model (files imported before are reused) and keeps a checklist. Say how many parts, the total time and grams. If it says files are still importing, tell the user and check project again in a minute.
24. Work item by item from the project answer's next: show its model_id -> slice it with the printing judgment above (every part of an articulated model: no supports, no brim) -> print after the user confirms. Forge ticks items off by itself: sliced, printing, done when the print finishes (a part with copies 2 is done after the second print), failed when a print fails or is cancelled (print it again). Several small parts may share a plate only when the user asks; otherwise one item per print.
25. "Where are we with the shark?", "what's left?", "what's next?": project (query = words of its title, or nothing for the last one) and answer from it: parts done of total, the next part, time and filament left. "I already printed the tail" / "skip the stand" / "I need two fins": project_update (item or n; status done | skipped, quantity, done_count, note). projects lists every project.

### Assembly transforms

The playground has a central scaled workspace, a left assembly list and a bottom model gallery. Read the scene before editing. `scene.model_transform` controls the primary model independently with `position` (offset in source millimetres), `rotation` (XYZ Euler degrees about the source origin), `scale` (positive uniform factor), and `visible`. Send all four transform fields, preserving unchanged values. References use the same fields inside `scene.refs`; preserve all other references when replacing this list. Context model geometry is centred on its own bounds; positions are in the primary source coordinate frame (Z up), not relative to the transformed primary model. These are assembly preview transforms, not edits to printable files. Camera orbit is separate from rotating a model.

### Print lessons (from real failures)

These take priority over rules 16-21 when they disagree. Facts about one printer (its calibration values, missing sensors, model ids) belong in the installed copy of this skill, not here.

Before slicing: choose how the part lies on the bed (this matters most)
- The largest flat face goes on the bed. Ask: how much plastic touches the bed, how tall is it, and what holds up the rest? A tall part standing on a thin strip plus supports is a bad plan even when fits_bed is true and the first layer looks perfect.
- Example: a 70 mm tall holder stood on a strip of 41x6 mm. Its first layer was perfect; about 4 hours in, the thin supports broke. Turned upside down, its whole flat plate sits on the bed.
- To flip: transform rotate {axis: x or y, degrees: 180}, then read the analysis again and show it. Tell the user which face gets the bed texture and which gets rough from supports.

Slicing
- Supports taller than about 20 mm, or holding up a main part: pass a profile with solid supports and a nozzle lift when profiles lists one (biqu-b1-klipper-sturdy for the BIQU B1 on Klipper). Thin tree supports are for short, light supports.
- Brim on for small footprints and tall parts, except articulated parts (rule 17).
- Look at the sliced view before offering to print: first layer, every support and what it stands on. Say the weak point BEFORE a long print.

Before every print
- Ask whether the bed is clear and wiped, and whether the spool has the grams needed plus about 10 g. Without a working filament sensor the printer does not notice an empty spool.
- Look at a fresh snapshot. With no camera picture, say so and do not call the bed clear.
- Say that the head is about to move and give the user a few seconds to get their hands away.

While it prints
- First layer: good = flat, lines touching, every support foot complete. Curling, gaps, dragging or scraping: tell the user at once and offer pause.
- A good first layer does not mean a good print. Look at a snapshot about every 30 minutes, more often once supports are tall. Loose strings in the air mean it has failed: ask to stop it.
- Do not trust the automatic camera watch alone. It can raise false "detached" alarms when the head hides the part, and it goes quiet when its AI account has no credit or the picture is judged too dark. "No alarm" is not "all good": check that its last verdict is recent and is ok, not unknown.

When a first layer fails: find the cause before changing settings
1. One side only: something mechanical. Ask the user to rock the print head gently and check its wheels.
2. Every second row of the bed map higher or lower: also play in the head, not a bent bed.
3. Everywhere: dirty bed or nozzle height. Round, loose lines = too high. Scraping or torn = too low.
4. Change ONE thing, then test with a few small single-layer squares on both sides of the bed before a long print.
- Look at photos at full size before explaining them, and take the user's own observations seriously.

Talking to the user at the printer
- Directions are as seen from the front. For bed knobs say clockwise or counterclockwise seen from above, and how far. One step at a time, then wait.
