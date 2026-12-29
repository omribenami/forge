# Forge on Quest 3

Open your Forge address with `/?quest=1` in Quest Browser and pinch **Enter workshop**.
You can also select **Quest 3** in the normal HUD. Enable hand tracking on the headset
and allow spatial tracking when prompted. The workshop requests
[WebXR hands](https://developers.meta.com/vr/documentation/web/webxr-hands/) and
[passthrough](https://developers.meta.com/vr/documentation/web/webxr-mixed-reality/).
It uses immersive VR if the browser reports only VR support.

![Simulated view of the holographic bench, a selected model and the radial dial](images/quest-workshop.png)

*Browser simulation with a sample gearbox. The black background leaves room for passthrough on the headset.*

## Serving Forge

1. Build the HUD from `web/` with `npm ci && npm run build`. Run the updated Forge server with your usual configuration. For development use the simulator.
2. Serve Forge over HTTPS with a certificate the headset trusts. The proxy must pass HTTP and WebSocket upgrades for `/api/` to the same Forge instance. An HTTP LAN address will show the setup dialog but cannot launch WebXR. For example, with a trusted certificate and key you can serve a local checkout directly from its root.

   ```sh
   FORGE_CONFIG=/path/to/forge.yaml .venv/bin/uvicorn forge.app:create_app --factory \
     --host 0.0.0.0 --port 8443 --ssl-certfile /path/to/fullchain.pem --ssl-keyfile /path/to/private.key
   ```

3. Open `https://your-forge-host:8443/?quest=1` using the certificate's hostname and your actual port. Use Forge's usual authenticated link on first access. Keep the link private. An optional `&model=m_...` opens a specific library model. Without an explicit selection, a populated Playground takes priority over the normal model view.

## Working with your hands

The workshop has no flat panels. A glass work surface with a scale lies in front of you. Turn your open
**left** palm towards your face and a radial **dial** appears at that hand; touch it with a
finger of the right hand. Close or turn the palm away and the dial is gone. The small **pin** at
its top left keeps it where it is, without a hand, also on your next visit. A pinned dial can be
pointed at and pinched, and dragged by the amber gem under it. Touch the pin again to let it go.

**The work surface.** Models stand on it. It opens at the size and height recommended for where you are: on your
real table if the headset knows one in reach, otherwise as large as the walls and boundary leave room
for, at elbow height for standing or sitting. For the measured version, run the headset's **Space
setup** and allow Forge to use it; without it the recommendation comes from your eye height alone.
Pull an amber corner to resize it (the opposite corner stays), and use the other handles to carry it,
raise or lower it, and turn it. The card beside it shows the size, switches the ruler between
**cm and inches**, returns to the recommendation, and has **Lock**. Locked, the handles are gone and
nothing moves the surface until you touch **Unlock**. A locked surface comes back at the
same size and height next time, but in front of you: its place in the room is not remembered. The same controls are under
**Scenes → Surface**. The dial and gallery stay put when the surface moves. **Scenes → Recenter**
brings everything back in front of you, or only the dial and gallery while the surface is locked.

| Goal | Gesture or control |
|---|---|
| Pick up | Close your hand around a part, take it between thumb and finger from two sides, or pinch on or near its surface. Point and pinch for what is out of reach. Open the hand to let go. Your own hands show in front of what they hold. In the **Lab**, where you cannot see them, solid ones take their place. Turn your wrist to rotate. **Grab** cycles between single parts, complete models (the Playground default), attached groups and the whole scene. |
| Resize | Take the part itself with both hands, then move them clearly apart or together. One hand never resizes, whatever the other one does elsewhere. This is a preview: the callout shows the design size in mm and warns when an object is not at 100%. **True size** (centre of the dial) returns everything to one metre per 1,000 Forge millimetres and keeps the arrangement. Models come in life-size, or smaller when they would not fit in front of you; **Fit** enlarges small ones. |
| Remove a model | Throw it, or release it in the amber disposal field that opens while you hold something. In the Playground this removes it from Forge at once (the primary model is hidden instead, as elsewhere in Forge). **Undo** restores it. |
| Assemble | Turn **Magnet** on and carry a part near another. It jumps into place in your hand, turns flush, squares up and lines up with centres and edges. The face it holds on to lights up green. Slide it along the face to adjust, let go to attach. It holds like a weak magnet: pick an attached part up again and pull gently. It stretches, then comes off after about 22 mm, and the rest stays put. Let go earlier and it springs back. Parts of one model go to the position they were designed for when you bring them within 20 mm at roughly the right angle (use **Grab: Part**). Round shapes stick where they touch. A model whose parts were pulled apart goes together again when you ask Omarchy to assemble it. **Grab: Group** carries everything that is attached together, and **Object → Detach** separates a part without moving it. A red callout marks surfaces that cross. |
| Object | Duplicate, Isolate, Lock, Detach, Discard, Its size, Check fit, Next. **Check fit** asks Forge for exact clearance or overlap of the saved layout. |
| View | Solid, X-ray and Blueprint, Section (pinch empty space and pull to move the cut), Explode, Measure (pinch two surface points), Fit, Reset, Redo, and **Lab**, which replaces the room with a virtual laboratory. |
| Physics | **Physics** on the dial gives everything weight. Pick up, drop, throw, stack. Hands are solid: push with a finger or a fist, scoop things up, catch in one hand what the other drops, carry it on your palm or between two hands. While something is in your hands the palm does not call the dial. While a detailed model is prepared the callout names it and counts the seconds; after a minute and a half physics gives up and says which model it was. Magnets are put into pockets made for them and hold on to steel (a plate appears where they face when the scene has none; **Surfaces** puts it above, below or upright, removes it, and moves the ground up or down). Take that plate by hand to carry it, and turn your wrist to tilt it: it settles on every 15°, and what clings to it comes along. **Surfaces → Steel angle** does the same in small steps, and choosing a fixed place there puts it back. Flick a planetary gear with a fingertip, or pinch and swipe it. Things fall on the work surface itself: what reached below it, or needs room to hang, is raised first. Articulated prints bend in their joints, and loose parts come apart. Parts that **clip** together do too: take one in each hand and pull until the catch gives way, or clamp one and pull the other; line them up and push, and they click in again. The catch is read from the shapes of a model that is stored assembled, and **pull off** says what it holds, an estimate. Parts of different models that are hooked into each other when physics starts hang together like a chain; to undo that, stop physics and move them apart. **Tests**: drop from 25 cm, 1 m or 2 m, pull off (the force it holds), tilt (the angle where it slides or tips), slow motion. **Material** is chosen per model; **Clamp** fixes a part, shown by an amber frame; **Surfaces** also sets how many pockets of a model get a magnet. **Joints**, **Magnets** and gravity (Earth, Mars, Moon, none) can be switched. **Stop** puts the layout back exactly. After an edit physics goes on, and everything that was not edited stays where it lies; **Restart** brings it all back. Nothing is saved. |
| Print | **Print** on the dial: choose the size (as on the bench, or the largest that fits the printer), supports, brim, layer height and infill, then **Slice**. The server slices the library model as it is stored there, moved parts do not count, and the layers appear on the bench with the time and filament. **Start print** needs two presses. By voice: “slice it as large as possible without supports”; Omarchy can open the print menu but cannot start a print. |
| Notes | Tell Omarchy to write something down (“log that physics got stuck”). It goes to Forge's log and to `data/state/quest-notes.jsonl`, with what was on the bench. |
| Add models | Touch the round **Library** button on the right side of the dial. Your models float in an arc above the bench. Pinch one (with your fingers, or point and pinch), pull it over the bench and let go: it appears there at its real size (times the current view scale). A short pull puts it back. To see the rest, look at the gallery and wave a hand left or right, from anywhere: the models follow the hand, further for a faster wave. You can also touch the blue arrows at the ends of the arc, or pinch between the models and pull sideways. Drag the amber gem under the arc to move the gallery. Touch **Library** again to close it. Models above 1.5 million triangles show a picture. |
| Find new models | Ask Omarchy, for example “find me a cable clip”. What the model sites have appears as numbered pictures in a gallery of its own, above the library when that is open. Pull one onto the bench, or say its number: Forge downloads the whole design into the library, all its files as one model. Files that share their coordinates arrive put together; others were each saved for printing and lie side by side. Dimmed ones marked “look only” come from a site that gives files only to people signed in there. Closing the library puts both away. |
| Save | **Save** writes the Playground layout to Forge. Forge keeps one placement per model, so parts pulled out of a model stay in the session, and the message says so. A scene changed on another display is never overwritten. |
| Review a print | **Scenes → Plate** shows the bed and build volume, **Sliced** steps through layers, and **Live** follows the running job with its telemetry and the printer camera. The unprinted remainder appears as an X-ray of the model when it lines up with the G-code. These views never start, pause or stop a print. |

Unsaved edits stay available when you visit Plate, Sliced or Live and return to the same
workspace. Loading another scene or leaving XR discards them. Magnetic contact and the red
callout are visual aids; use **Check fit** for measured clearances.

### What physics can and cannot tell

Forces, angles and impact limits are estimates for choosing and comparing, not for safety. Magnets are taken as
N42 at the size of their pocket. A pocket is recognised by its shape. Joints are read from the gaps between the parts
of a model (about 0.05 to 0.9 mm at the model's design size; enlarging it keeps them), so parts have to be separate in the file; the first run of a dense model takes
several seconds, and later ones are quick until the page is reloaded. Of planetary gears, the exact ratio turns them, not the contact of their teeth. A model made of several
pieces comes apart when it is hit harder than its material should take; a single piece does not break. Parts do not bend
or stretch: TPU is grippy and bouncy but stiff, snap-fits do not flex, and threads do not screw. Physics
runs on the computer Forge runs on, which needs Node (the Docker image has it), and in the headset when that is not
possible. A slow one shows slow motion instead of dropping frames. A sign at the back of the work
surface says which: **Physics on PC** with its processor, or **Physics on headset**. When Forge is updated while the
workshop is open, a card offers to reload the page.

`npm run verify:physics` checks the engine and `npm run verify:quest` the headset.

## Talk to Omarchy

The optional voice path uses **Omarchy AI with Gemini Live**, its phone bridge and the Forge user tool.
The hand workshop works without them.

1. On the Omarchy desktop, enable phone access in **Settings → Connections → Phone Bridge**. Configure Gemini Live for calls and Omarchy vision for visual questions. The headset and desktop need a direct WebRTC network path. A new call can end an existing phone call.
2. [Install the updated Forge tool and skill](../integrations/omarchy/README.md#install) on the Omarchy desktop. When upgrading, keep your existing tool settings in the draft. The new schema must include `operation=quest`. Complete Omarchy's tool approval prompt. Use the same Forge server and API token as the headset.
3. Set the following fields in your private `forge.yaml` and restart Forge. Use an address reachable **from Forge** that matches the bridge certificate. The loopback example assumes both services run directly on the same host. For a container, mount a trusted copy of the bridge's public `cert.pem` and use the desktop address. Keep the private key on the desktop.

   ```yaml
   api_token_file: /path/to/forge-token
   omarchy_url: https://127.0.0.1:8766
   omarchy_ca_file: ~/.config/omarchy-ai/phone_bridge/cert.pem
   ```

   Omarchy issues a new certificate at every start but keeps its key. Forge compares the key, so the copy stays valid.

4. On the desktop, run `integrations/omarchy/quest-pair`. It shows a 6-digit code that works once, for five minutes.
   Five wrong guesses cancel it. The code gives the headset both the Forge API token and its own Omarchy pairing.

5. In the **Quest 3** setup dialog, type the code under **Omarchy voice** and pinch **Pair**. The page reloads. Enter the workshop and select **Scenes → Omarchy**. Allow microphone access. End the call with **Scenes → End call** or **Exit**. A phone pairing link or token from Omarchy also works in this field once the headset has the Forge token.

**Say her name.** While you are in the workshop and no call is open, the headset listens for
Omarchy's own wake word and then starts the call. It uses the models of your Omarchy, runs in
the headset, and sends no audio anywhere until the word is heard. This needs microphone access.
It reports scores and timings (never sound) to Forge's log as `headset wake word`: `best` is how close
the last seconds came, and .25 twice in a row starts the call.

In a call from the headset, Omarchy knows you are inside the workshop. "The gallery", "hologram",
"this part" or "throw it away" mean what is in front of you, and she acts there directly: every
control of the dial, the gallery, styles, sections, moving, turning, placing a part against
another, discarding, undo and save. A call for a PC window or another screen is sent back to her
once, unless you named that screen. This needs an Omarchy version with app calls
(`src/omarchy_ai/phone/app_call.py`); an older one still answers through the Forge tool.

She is told what you hold, point at, face and have selected, and the scene in measured design
millimetres: sizes, positions, what each part is for, and the distance between surfaces (touching,
apart by how much, or crossing). When looks matter she examines a render from your side, from the
right and from above, with Forge's `ai.vision_model` and those measurements.

Try “What am I holding?”, “Is there a gap between these two?”, “Put the box on top of the
bracket”, “Make it look like a hologram”, “Open the gallery and find the gearbox”, or “Throw this
away”, “Make the surface 120 by 60 centimetres and lock it”, or “Tilt the steel to 30 degrees”. For a printable revision, ask her to edit the library design and bring it in.

During a call the headset sends audio to the Omarchy bridge and the scene description to the
voice session. Renders of the virtual objects go to Forge's vision model and are not kept. They
contain no room image or tracked hands. Anyone with the Forge API token can also use the Quest
command endpoint during that call. Only use this on a trusted Forge instance. The workshop's
controls start no print: slicing and printer actions stay with the Forge tool and its confirmations.

[Example of the three views sent for inspection](images/quest-inspection.jpg)

## Verification

From `web/`, run `npm run build && npm run verify:quest` with Playwright Chromium installed.
The browser test uses synthetic hand poses, a fake microphone and a local WebRTC peer.
From the repository root, run `pytest tests/test_quest.py` for the authenticated bridge.
On a real headset, check comfortable reach, object scale against a known dimension, hand
occlusion, release distance, permission prompts, microphone playback and the live assistant.
