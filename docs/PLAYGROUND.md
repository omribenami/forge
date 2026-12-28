# Assembly playground

Open `/?playground=1`, or use **OPEN WORKSPACE** in the Play panel. The left list selects the primary model or an added library model; the bottom gallery searches the library, ranks title-related models first, and adds a copy. Each model has independent XYZ position (mm), XYZ rotation (degrees), uniform scale (%), visibility and reset controls. References can also be duplicated or removed. Camera orbit, presets and Fit all change the viewing angle, not the assembly.

The perimeter ruler is drawn in the same millimetre coordinate system as the geometry. Its spacing is shown in the workspace, and the selected model's unrotated dimensions include its scale. This is a visual assembly preview: transforms do not change the source files or validate mechanical interference.

## Omarchy / API

`GET /api/playground` reads the scene and reference catalog. `PUT /api/playground` changes only supplied top-level fields and broadcasts `playground.state`. Invalid updates leave the previous scene intact. `DELETE /api/playground` clears it. The current hub stores the scene in memory: browser reloads recover it, server restarts reset it.

`model_transform` controls the primary model separately from its references:

```json
{"model_transform":{"position":[10,0,0],"rotation":[0,0,90],"scale":1.25,"visible":true}}
```

Position is an offset in the primary model's original source coordinates, Z up; rotation is XYZ Euler about that source origin. A context model is centred on its own bounds before its reference transform is applied. Reference positions use the primary source frame and do not inherit `model_transform`. Read the scene first and preserve unchanged transform fields and reference entries. Omarchy's `playground` operation accepts the same payload through `scene` and returns the primary transform and all reference transforms.

## Verification

- `npm --prefix web run build`
- `cd web && node scripts/verify-playground.mjs` — starts a disposable mock server; exercises editing, add/duplicate/remove, reload, rulers and desktop/phone layout. Screenshots: `/tmp/forge-playground-review/`.
- `uv run --extra dev pytest -q tests/test_server_playground.py tests/test_server_ws.py`
- `python integrations/omarchy/test`

The playground is also the projection surface: true black background, borderless floating labels and gallery models, and luminous assembly references. Numeric controls are collapsed under **ADJUST SELECTED MODEL** until needed. Use `display=projector&kiosk=1&playground=1` for projection; Omarchy continues to use the same assembly API.

## Assembly and fit

Under **Adjust selected model**, pick 1, 5 or 10 mm and tap a direction. The direction labels stay fixed as you orbit.

- Read playground first. Identify the fixed support, moving assembly and intended contact features. Use the actual library models. Keep linked parts together and check units against known dimensions before rescaling.
- Call playground with inspect_mesh=true and model_id for each model. Compare bounds and plane landmarks. Subtract ref_origin_mm from reference landmarks before applying scale, XYZ Euler rotation and position. Primary landmarks use their source origin. Look for opposing normals, several separated matching features and a free insertion path. A centroid can fall in a hole. If two poses remain plausible, ask which face touches or request a seated view. Describe a preview as tentative until interference and clearance are checked.
- To check fit after positioning, use playground with check_fit=true and ref_id for the real library reference. Blender measures only that pair at the saved pose. Positive intersection_mm3 suggests interference, zero does not prove clearance, null means unknown. Report sampled distances as estimates. Never substitute the controller proxy for a requested library model.
- For corrections read the current scene, then call playground with ref_id (exact ref id or base), direction and positive distance_mm. Fixed workspace directions are left −X, right +X, front −Y, back +Y, up +Z, down −Z. They stay fixed when the camera turns. Clarify ambiguous screen or object directions. For “the other way” reverse the last verified axis sign. For “undo” return to before_mm.
- Example spoken instruction “Move the bracket 5 mm toward Front”. Report the part and actual before_mm → after_mm. A target or display acknowledgement alone proves no movement. Never retry a relative move blindly after a timeout. Read the scene and compare first.

## Physics check

**Physics** in the assembly list swaps the placement controls for a simulation on this display. The saved assembly stays as it is unless you choose **Keep this pose**.

- **Play** lets loose parts fall, slide, tip and bounce. **Drop** lifts them first. Drag a part to push or pull it; the force you use is shown.
- Each part has a material (weight, grip, bounce, magnetism). **Held in place** clamps it, and **Glued to** makes it move with another part, such as a magnet pressed into a pocket. Surfaces start held.
- Magnets are magnetised along their local Z: the axis of a cylinder. **Flip poles** turns one around. Steel is attracted, not magnetised.
- **Pull test** clamps everything else and pulls the selected part until it lets go. Pull a magnet up for its holding force, or sideways for its grip.
- **Tilt** leans gravity towards +X to find where something slides or tips.
- **Hardest hit** compares an impact with a rough limit for printed plastic: the energy it absorbs elastically (strength² / 2 × stiffness) in 3 % of the part.

Limits: parts are rigid, so clips and flexible parts do not bend. The primary model moves as one body even when it has several parts. Library models use the estimated filament weight in plastic and are solid in other materials. A magnet that is a library model counts as a block magnetised along Z. Touching magnets read about 5 to 25 % under the ideal value, close to coated magnets. Compare designs with it; do not rate a load by it.

The model is in `web/src/physics/sim.ts`. `npm run verify:physics` checks it against known results and drives the panel.

## Pointing and inspection

In Assembly Space, select a part or choose **Pick surface A** and tap the visible surface. Repeat with **Pick surface B** on the other part. Tell Omarchy which part to move. For example, “Keep the housing fixed, align the cover to these points and check for interference.” Clear points removes the markers. The last selection is shared for five minutes or until the scene changes. Pick again after manual scene changes if needed.

- For spatial requests use playground with view=multi and a concrete visual_question before deciding, then verify after changes. Use view=current for just the user's angle. Optionally set view_display (pc, tablet, phone, projector). Only a visible, updated workspace can answer. Describe observations separately from measurements. If visual evidence is missing, say so.
- Read focus for recent selection and A/B surface points (XYZ mm and normals). For “this part” use selected. If ambiguous ask the user to tap Pick surface A, then B on the other part. Only when asked to join them, use mate_points=true with ref_id of the moving reference. This rotates and translates it to oppose the normals, preserves the fixed part, and requests fresh views. Twist is unconstrained. Verify fit with check_fit for library models. For moves add visual_question to verify the new view. Never repeat an edit when only verification failed.

Capture requests use the existing authenticated Forge connection. Only the 3D canvas is captured. The top image shows the current camera, with front, right and top below it for multi-view. The tool sends the image to the configured Omarchy vision service and removes its temporary JPEG. No continuous image stream runs. Open the regular Playground in a visible tab. The minimal pg=clean display has no picking controls.

## HY300Pro review
- Start with forge operation="show", target="projector" and the primary model_id. Inspect it in Playground with optional references. Omit the ID to resume. Read operation="projection", step="status" before describing the requested stage. A requested page alone does not prove the projector displayed it.
- Advance in order through Playground, printer plate (primary model only), sliced plate, then live preview. Call operation="projection" without a step to request the next step. Ask ask_user and wait for a new explicit answer. Only after approval repeat with the returned step, approval_id and confirmed=true. Never reuse approval or advance twice. Use step="playground" to return.
- Live preview requires a running job matching the reviewed slice. Starting a print always needs a separate explicit print request and clear-bed confirmation. Never interpret approval to view as permission to print.

