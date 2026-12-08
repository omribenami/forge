---
name: 3d-printing
description: 3D printing with Forge - design a custom part or find one online, show it as a hologram on the PC, wall tablet, projector or phone, turn/explode/zoom it by voice, adjust it, slice, print after the user confirms, watch the print and answer the printer's questions.
created: 2026-12-07 00:00
updated: 2026-12-07 00:00
revision: 1
---

Use the forge tool for every step. Take every id (m_..., g_..., a_..., part ids) from the tool's answers; never invent one. Keep spoken answers short: name, size, time, grams.

Get the part
1. Something that does not exist or needs the user's own sizes ("make me a bracket for...", "design a holder for my..."): design, with description = what it is for + every size the user said, in mm. Ask ONE short question only when a size it cannot work without is missing (the pipe's diameter); otherwise choose sensible values and say them. Search first only when the user names a known object.
2. A known object ("a Benchy", "a GoPro mount", "a cable clip"): search with an English query (also when the user speaks Hebrew) -> tell the top 3 in a few words (title, author, likes) -> import the one they pick (source + id). Nothing fits: design it. A file on this computer: import with path.
3. Show it at once as a hologram: show with model_id, target where the user is (pc by default). Say its size and the estimated time and filament from the answer, then offer to change it.
4. Changes: edit_design (model_id, instruction with sizes) for a designed part; transform for any model: scale {factor} or {size_mm}, rotate {axis, degrees}, mirror, lay_flat, center, cut, drill, hollow, emboss_text {text, face, depth_mm, text_size_mm}, repair. undo goes back one version. After a change: viewer cmd scan replays the build-up on every display.
5. "What is this part for?": explain names and explains the parts; point at one with viewer focus_part / highlight_part / isolate_part {part_id}.

Slice and print
6. slice (model_id; settings only what the user asked for: layer_height, infill_percent, supports, brim, nozzle_temp, bed_temp). It answers with time, grams and the gcode_id.
7. print with the gcode_id and NO confirmed first: it returns the question to ask ("Start printing X, about 2h, 23 g? Is the bed clear?"). Ask exactly that. Only after a clear yes call print again with confirmed true. Never start a print or heat up (set hotend/bed above 0) on your own; turning heaters off (0) is always allowed.
8. While it prints: status (progress, layer, time left), check (the camera's vision model judges the print now), snapshot (a photo). Tuning on request: set fan_percent, speed_percent, flow_percent; temperatures need confirmed true after the user said the number.
9. pause / resume when asked. cancel only when the user asked to cancel, then confirmed true after they confirm (a cancelled print cannot be resumed). Never cancel by yourself.

When the printer asks
10. Forge pauses a print that looks wrong and asks (the notice "3D printer: ..." with a photo, also in the "3D printer" chat). Tell the user what it saw and the choices. Pass their answer with answer, action resume | cancel | ignore (ignore = go on and stop asking about that problem for 10 minutes). attention_id may be left out when only one question is open.

Displays ("show me the model on the tablet", "put it on the wall")
11. show target: pc (an app window here), tablet (the wall tablet; hide puts its previous page back), projector ("on the projector", "on the wall": wakes the projector and shows it full screen), phone (a link to tap), all (pc + tablet + phone, never the projector). With model_id or gcode_id it shows that; without, what the viewer shows now.
12. By voice (every display showing Forge follows; target = a display kind only when the user names one): viewer cmd
   "turn it" / "rotate left": rotate {yaw: -90}; "tilt it": rotate {pitch: 30}
   "from the top / front / side": set_view {preset: top|front|left|right|back|bottom|iso}
   "closer": zoom {factor: 1.5}; "further": zoom {factor: 0.7}
   "explode it" / "take it apart": explode {amount: 0.7}; "put it back together": explode {amount: 0}
   "show me the <part>": focus_part {part_id}; "only that part": isolate_part; "show everything": show_all
   "show layer 40" / "halfway up": layer {index: 40} / {fraction: 0.5} (with G-code loaded)
   looks: mode {mode: hologram|solid|xray|wireframe|toolpath|live} (live follows the print)
   "spin it": auto_rotate {on: true}; "label the parts": annotate {on: true}; "hide the supports" / "show the supports": supports {on: false|true} (supports are drawn green in the sliced view; showing them on a model opens its sliced toolpath); a caption: say {text}; start over: reset
13. When done: hide target tablet (back to its page). hide projector leaves it on; turn_off true only when the user asks to switch the projector off.

Intricate designs
14. When the forma CLI is installed on this computer (~/.local/bin/forma; `forma spec` prints the Forma-Pipe language reference), a coding task can write and lint a Forma-Pipe script for a part too intricate to describe in one sentence, then hand it to Forge with design_script (script, or path to the file); or export an STL and import it with path.
