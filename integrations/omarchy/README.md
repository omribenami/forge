# Forge for Omarchy

Lets the Omarchy AI voice assistant drive Forge: one general user
tool (`forge`), one skill (`3d-printing`) and a small bridge service that brings the printer's
questions and finished prints to the user. Forge never depends on Omarchy; this folder only uses
Forge's public API (`docs/ARCHITECTURE.md`).

| File | What it is |
|---|---|
| `tool.json`, `run`, `test`, `fit_blender.py` | the `forge` user tool (Python 3, standard library only) |
| `quest-pair` | shows the 6-digit code that pairs a Quest headset (`docs/QUEST.md`) |
| `config.example.json` | its settings: copy to `config.json` next to `run` |
| `SKILL.md` | the `3d-printing` skill: the workflows the assistant follows |
| `bridge/` | `forge-omarchy-bridge`, its systemd user unit, example config and test |

## The tool

One tool with an `operation` argument instead of many small tools: status, attention/answer,
search/details/import, design/design_script/edit_design (Forma), generate (OpenSCAD), models/model,
analyze, transform/undo, explain, profiles/slice/gcodes, print/pause/resume/cancel, set
(temperatures, fan, speed, flow), snapshot/check (camera), viewer (3D viewer commands),
playground (compose the loaded model with reference objects — a controller, a wall, a magnet — to
preview the fit), show/hide (displays). Operations are a table in `run` (`OPERATIONS`): a new one is
a function, an entry there and an enum value in `tool.json`.

Safety lives in the tool as well as in the skill: `print`, heating (`set` above 0 °C) and `cancel`
first return the question to ask the user and act only with `"confirmed": true`; temperatures,
fan, speed and flow outside sane ranges are refused.

Displays (`show` / `hide`, `target`):

- `pc`: the HUD in an app window (`omarchy-launch-webapp`, else `xdg-open`); `hide` closes the
  window it opened (Hyprland).
- `tablet`: a Fully Kiosk tablet through Home Assistant (`fully_kiosk.load_url`); the page it
  showed before is kept and `hide` loads it back (else its "Load start URL" button).
- `projector`: a Home Assistant script that wakes the projector and opens a URL
  (`displays.projector.show_script`, field `url_field`). This is asynchronous: the result is
  `pending`, not `shown`, until visibility can be independently checked. `hide` leaves it on;
  `turn_off: true` runs `displays.projector.off_script` (default `script.projector_turn_off`) —
  deliberately not `media_player.turn_off`, which on this projector is a full shutdown no remote
  can undo.
- `phone`: a link through the Flux phone link (`share.url` on the user's fluxd socket).
- `all`: pc, tablet and phone (never the projector unless named).

For a phone call, configure `forge_lan_url` and `forge_tailscale_url` with the two
addresses of the **Forge server** (which may be a different computer from Omarchy).
The phone chooses the address matching its current call connection and tries the
other address if the page cannot connect. Both links preserve model selection and
authentication. `forge_url` remains the tool's API address and the default LAN URL.

The HUD URL is `<forge_url>/?display=<kind>[&model=..|&gcode=..][&kiosk=1][&token=..]`; with a model
or G-code the tool also sends `load_model` / `load_gcode` to `/api/viewer/command`, so displays that
already show Forge switch at once, and every later `viewer` command reaches all of them.

### Secrets

Nothing secret is stored in `config.json`. Forge's API token (only when Forge has
`api_token_file` set) and the Home Assistant token come from the keyring:

    secret-tool store --label "Forge API token" application forge service api-token
    secret-tool store --label "Home Assistant token" application home-assistant service api-token

(`token_keyring` / `home_assistant.token_keyring` name the attributes; `token_file` and the
environment variables `FORGE_API_TOKEN` / `FORGE_TOOL_HA_TOKEN` work too.) Links that carry the
token are printed redacted.

### Sandbox

`tool.json` sets `"sandbox": false`: Omarchy's tool sandbox hides the session sockets this tool
needs (Hyprland for the PC window, the user's fluxd socket for phone links). Everything else it
does is HTTP to Forge and Home Assistant.

### Files and projector review

Use `import` with a ZIP path. The response identifies the selected model and lists other members when present. Pass `file_index` to select a different member in alphabetical order, starting at zero. Use `model` for a library ID and `details` for a search result.

For a single model, call `show` with `target=projector` and `model_id`. A pending result means the display request is queued. Use `projection` to advance the review. A missing Playground endpoint indicates an outdated server.

Use `export_stl` with `model_id` to save a local copy. When the user requests Flux delivery, pass the returned path to `send_to_phone` and check its result.

### Install

Run these commands from `integrations/omarchy/` in the Forge checkout on the machine running
[Omarchy AI](https://github.com/omribenami/Omarchy-AI#readme). For local mesh checks, make
Blender available to the tool.

    dir=~/.config/omarchy-ai/tools/_drafts/forge
    mkdir -p "$dir" && cp tool.json run test fit_blender.py "$dir"/ && cp config.example.json "$dir/config.json"
    $EDITOR "$dir/config.json"                        # forge_url, Home Assistant, displays
    omarchy-ai-tool check "$dir"                      # validates and runs ./test
    omarchy-ai-tool propose "$dir"
    omarchy-ai-tool install forge                     # asks the user to approve

    mkdir -p ~/.config/omarchy-ai/skills/3d-printing && cp SKILL.md ~/.config/omarchy-ai/skills/3d-printing/

`./test` runs the tool against a fake Forge, a fake Home Assistant, a fake fluxd and fake desktop
launchers; it reaches nothing real. `FORGE_TOOL_DRY_RUN=1` makes `show`/`hide` only report what they
would do.

### Optional Codex modeling

The installed tool works on its own. To delegate modeling to Codex, sign in to the Codex CLI
on the Omarchy AI host and create either or both brief files below. Omarchy AI reads them
from `~/.config/omarchy-ai/` by default. If a brief is absent, the corresponding calls
go directly to Forge. Running `./run` yourself also bypasses the handoff.

**Access:** Omarchy AI runs Codex missions with `--yolo`, which bypasses the Codex sandbox
and approval prompts. Enable this only on a trusted host. Keep credentials out of the briefs.

To use Astra 6.3 when available to your account, set the following in Omarchy AI’s
`config.yaml`. These settings apply to all Codex missions. Omit them to use the CLI defaults.

```yaml
codex_model: gpt-6.3-astra
codex_reasoning_effort: medium
```

**`forge-design-brief.md`** handles `design`, `generate` and `edit_design`. For example,

```text
Design or revise {name} using the request below. The latest correction takes priority.
{request}

Inspect the source and mating parts in millimeters. Keep approved interfaces unchanged.
Save a new revision with editable source, STL and an assembled preview. Check wall
thickness, bed fit and the insertion path. Use ~/.config/omarchy-ai/tools/forge/run
with JSON on stdin to import and analyze the revision. Return its model ID, file paths,
measurements and unresolved risks. Do not start a print.
```

**`forge-fit-brief.md`** handles Playground assembly and fit requests. For example,

```text
Request: {request}
Proposed Playground call: {call}

Use ~/.config/omarchy-ai/tools/forge/run with JSON on stdin. Verify the model IDs,
versions and roles before positioning the real meshes. Measure clearance, contact,
retention and interference along the insertion path. If asked to show the assembly,
verify the requested screen displays that revision. Report missing evidence.
Leave the printable models unchanged and do not start a print.
```

These examples assume the default tool location. Adapt the paths and add your printer’s
build volume, nozzle size and materials. Keep the filled brief within 4,000 characters.
Omarchy AI trims conversation history first. Use double braces for literal JSON in templates.
See the [handoff implementation](https://github.com/omribenami/Omarchy-AI/blob/main/src/omarchy_ai/execution/forge_missions.py)
for the exact operations and placeholders.

## The bridge

`bridge/forge-omarchy-bridge` keeps a WebSocket open to Forge (`/api/ws`). When Forge pauses a
print and asks (`attention.new`, or a question still open after a reconnect), it fetches the photo
and hands Omarchy a notice over its control socket (`notify`, Omarchy's `core/inbound.py`). Omarchy
then keeps the question and the photo in a "3D printer" chat on the phone (its push opens it),
says it in a conversation that is open, and the user answers by voice or in that chat ("resume",
"cancel it"); the assistant passes the answer with `forge` `answer`. Finished and failed prints
get a short notice; a question answered on the HUD gets a line in the chat. Without Omarchy's
notify hook (an older Omarchy, or the assistant stopped) the bridge sends a Flux phone
notification and the photo directly. Each notice goes out once (state in
`~/.local/state/forge-omarchy-bridge`).

    install -Dm755 bridge/forge-omarchy-bridge ~/.local/bin/forge-omarchy-bridge
    install -Dm644 bridge/forge-omarchy-bridge.service ~/.config/systemd/user/forge-omarchy-bridge.service
    install -Dm600 bridge/bridge.example.json ~/.config/forge-omarchy-bridge/config.json   # set forge_url
    systemctl --user daemon-reload && systemctl --user enable --now forge-omarchy-bridge
    journalctl --user -u forge-omarchy-bridge -f

`bridge/test` runs it against a fake Forge (HTTP + WebSocket), a fake Omarchy control socket and a
fake fluxd.

Omarchy's side of `notify` (one control-socket line, `notify {json}`):

    {"source": "forge", "title": "...", "body": "...", "key": "attention:a_1", "urgent": true,
     "image": "/abs/path.jpg", "chat": "3D printer", "channels": ["voice", "push", "desktop", "chat"],
     "wake": false}

`key` makes it at most once; `channels` (optional) limits where it may go; the words are treated
as outside content by the assistant.
