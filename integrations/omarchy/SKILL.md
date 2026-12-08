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
6. Before slicing, judge the print like an expert (see "Printing judgment" below): read the designer's notes (details: summary/description), look at the model's kind and analysis (size, overhangs, fits_bed), and choose the settings. Then slice (model_id; settings: layer_height, infill_percent, supports, brim, nozzle_temp, bed_temp). Tell the user in one sentence what you chose and why ("no supports and no brim: it's print-in-place, they would fuse the joints"). The user's own wishes always win; say so when they go against the designer's notes. It answers with time, grams and the gcode_id.
7. print with the gcode_id and NO confirmed first: it returns the question to ask ("Start printing X, about 2h, 23 g? Is the bed clear?"). Ask exactly that. Only after a clear yes call print again with confirmed true. Never start a print or heat up (set hotend/bed above 0) on your own; turning heaters off (0) is always allowed.
8. While it prints: status (progress, layer, time left), check (the camera's vision model judges the print now), snapshot (a photo). Tuning on request: set fan_percent, speed_percent, flow_percent; temperatures need confirmed true after the user said the number.
9. pause / resume when asked. cancel only when the user asked to cancel, then confirmed true after they confirm (a cancelled print cannot be resumed). Never cancel by yourself.

When the printer asks
10. Forge pauses a print that looks wrong and asks (the notice "3D printer: ..." with a photo, also in the "3D printer" chat). Tell the user what it saw and the choices. Pass their answer with answer, action resume | cancel | ignore (ignore = go on and stop asking about that problem for 10 minutes). attention_id may be left out when only one question is open.

Displays ("show me the model on the tablet", "put it on the wall")
11. show target: pc (an app window here), tablet (the wall tablet; hide puts its previous page back), projector ("on the projector", "on the wall": wakes the projector and shows it full screen), phone (a link to tap), all (pc + tablet + phone, never the projector). With model_id or gcode_id it shows that; without, what the viewer shows now.
12. By voice (every display showing Forge follows; target = a display kind only when the user names one): viewer cmd. ALWAYS make the viewer call for these words, even when the model is already on the screen; never say the view changed (exploded, rotated...) unless that call answered ok.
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

Printing judgment (you are the expert: apply it without being asked, explain it in one sentence)
15. Designer first: the model page's notes beat general rules ("No supports required. Just slice and print" = supports off). Multi-part models list several files: check which ones are needed and in what quantity (see "Multi-file prints").
16. By kind of model:
   - Articulated / print-in-place / flexi / chain / hinge / "no assembly": supports OFF (they fill the joint gaps and weld the parts together), brim OFF (it welds the bottom links), never shrink it (the joint clearances stop working below ~100%; scale up only), keep the designer's orientation (no lay_flat), layer_height 0.2.
   - Figures / miniatures / busts: supports ON when the analysis shows overhangs (outstretched arms, chins); layer_height 0.12-0.16 for detail; infill 10-15%.
   - Functional parts (brackets, mounts, hooks, clips): infill 30-50%, layer_height 0.2-0.28; orient so the load runs along the layers, not across them (layers split apart); holes for screws: drill/size them +0.2-0.3 mm.
   - Decorative / large flat parts: infill 10-15%; a brim (5 mm) helps big flat or tall thin parts stay down; vases: one wall, no top.
   - Tall and thin (height > 3x its base): brim on, slower is safer; consider splitting.
17. Overhangs: up to ~45-50° print fine; steeper ones and floating islands need supports (the analysis' overhang_ratio and issues say so). Short bridges (<15 mm) are fine without. Prefer rotating the model so it needs none.
18. Material (default PLA; the HUD shows it): PLA 200-215°C nozzle / 60-65°C bed; PETG 230-245 / 75-85 (less fan, can string); TPU 220-230 / 40-50, slow, no retraction-heavy settings; ABS/ASA 240-260 / 95-110 and needs an enclosure (the B1 is open: warn the user). Use the material the user names; otherwise PLA.
19. Fit and plate: fits_bed false -> offer to scale it down (except articulated, see 16), cut it into parts, or rotate it diagonally. Several small parts can share one plate.
20. Say the trade-off when it matters: finer layers = longer print; more infill = stronger, heavier, longer.

