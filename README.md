# Forge

**A self-hosted fabrication server for your 3D printer.** Forge finds models online or designs them
from a sentence, explains them part by part, slices them, runs the print from start to finish, watches
it through a camera with a vision model, and shows all of it in a holographic workshop HUD that works
in any browser: a PC, a wall tablet, a projector or a phone.

![Forge HUD: a planetary gearbox hologram, printer temperatures, job progress and the bed camera](docs/images/hud-printing.jpg)

It runs in Docker on the computer the printer is plugged into, and you can control it from any
assistant or script over HTTP and a WebSocket. Forge doesn't depend on any of them. It drives Marlin
over USB, OctoPrint, or **Klipper**, which it can install and set up for you (see
[Klipper](#klipper-faster-prints-better-quality)).

## Watch it work

The holographic HUD during a print — job progress, temperatures and the bed camera:

https://github.com/user-attachments/assets/73672231-ceeb-4a54-a889-4fae9a60f903

A longer walkthrough:

https://github.com/user-attachments/assets/783fc649-ec37-4907-bf71-148d26217a42


---

## What it does

| | |
|---|---|
| **Find** | Search Printables, Thingiverse, MyMiniFactory, MakerWorld, NASA and the Smithsonian from one box, then import with one click (MakerWorld files need a browser). |
| **Design** | Describe a part ("a wall hook for a 30 mm broom handle, 4 mm screw holes"). The AI writes the CAD (Forma or OpenSCAD) and Forge renders it. You can also upload STL or 3MF files. |
| **Understand** | Every model is split into parts, and each part is explained: what it does and how to print it. You can explode, section, isolate and X-ray the model. |
| **Modify** | Scale, rotate, mirror, or cut the model to fit the bed, with undo. Every change is kept as a version. |
| **Slice** | Built-in PrusaSlicer with ready profiles. The toolpath preview shows the model layer by layer, before and during the print. |
| **Print** | Upload, start, pause, resume, cancel, babystep, jog, and change temperatures, fan, speed and flow. Forge refuses G-code sliced for the wrong firmware. |
| **Watch** | Cameras (HTTP snapshot, MJPEG, RTSP, Frigate, USB webcam) plus a vision model. Spaghetti, a part knocked off the bed or a blob pauses the print and **asks you** what to do, with the photo. Every print gets a timelapse. |
| **Show** | One HUD on every screen, kept in sync. Displays can follow each other, there's a kiosk mode for a wall tablet, and hand-gesture control works through a webcam. |
| **Quest 3** | [Open the hand workshop](docs/QUEST.md) to pick up individual parts, resize assemblies, snap surfaces together and ask Omarchy about the design. |
| **Talk** | A REST + WebSocket API. There's a ready integration for a voice assistant ([integrations/omarchy](integrations/omarchy/README.md)) that brings Forge's questions to your phone. |

### Screenshots

<table>
<tr>
<td width="50%"><img src="docs/images/hud-library.jpg" alt="Library: search results from Printables, Thingiverse and MyMiniFactory, text-to-model, uploads, your models"><br><b>Library</b>: search three sites at once, generate from text, or upload</td>
<td width="50%"><img src="docs/images/hud-explode.jpg" alt="Exploded view of the gearbox showing the gears inside"><br><b>Explode</b>: pull the model apart to see how its parts fit</td>
</tr>
<tr>
<td><img src="docs/images/hud-toolpath.jpg" alt="Toolpath view of a spur gear at layer 21 of 60, with part notes"><br><b>Toolpath</b>: scrub through the layers; part notes explain how to print each part</td>
<td><img src="docs/images/hud-vision-pause.jpg" alt="Vision watchdog detected spaghetti at layer 42 and paused the print, asking to resume, cancel or ignore"><br><b>Vision watchdog</b>: a failing print is paused and you choose what happens next</td>
</tr>
<tr>
<td><img src="docs/images/hud-tablet.jpg" alt="The HUD on a 1280×800 tablet"><br><b>Tablet layout</b>: the same HUD on a wall tablet (phone and projector layouts too)</td>
<td>

**Layouts**: `?display=pc|tablet|phone|projector` (picked automatically when not set)<br>
**Kiosk**: `?kiosk=1` shows only the hologram, captions and one status line<br>
**Quality**: `?quality=auto|ultra|high|medium|low` (`auto` adjusts to the frame rate)<br>
**Follow**: one screen mirrors what another is showing<br>
**Hands**: pinch and turn the model in front of a webcam

</td>
</tr>
</table>

*(Screenshots come from the HUD's built-in mock backend, `web/mock`, with a simulated printer and camera.)*

---

### Manual controls

Choose **Projector** in the top toolbar to preview Playground, the plate, the selected toolpath, or a running print in a new tab. To drive a second screen, open `/?display=projector` there once, then choose **Send to projector**. This changes the view on every connected projector. Print starts remain separate.

In **Library**, select files from a search result to start a project, upload a ZIP, or paste a model URL. **Project** also builds checklists from library models. Use **Edit parts** to correct quantities and progress.

### Checking an assembly

Open **Playground → Open workspace**. Add a library model or a reference shape. Drag a part to move it in the camera plane, switch to **Rotate** to turn it, or drag empty space to orbit. **Front** and **Top** make precise placement easier. Use **×** or Delete to remove a reference, **Hide** for the primary, and **Undo** for recent local edits. These changes are shared across displays and leave the printable files intact.

For a joint, pick one surface on each part and use **Align faces**. Check the twist around the joint. To approach from a distance, select a part, choose a fixed axis and use **Slide to contact**. **Check fit** reports gaps and overlap volumes against visible parts. For open meshes it measures surface distance only. Contact means within 0.005 mm in the mesh. The controller proxy is approximate. Use the actual device model for fit decisions and allow for print tolerances and flex.

## How it fits together

```mermaid
flowchart LR
  subgraph clients[Any screen or assistant]
    hud[HUD in a browser<br/>PC · tablet · phone · projector]
    bot[Voice assistant /<br/>scripts / Home Assistant]
  end
  subgraph forge[Forge container]
    api[FastAPI<br/>REST + WebSocket :8484]
    lib[Model library<br/>search · import · versions]
    cad[CAD + AI<br/>Forma · OpenSCAD]
    slicer[PrusaSlicer]
    jobs[Job manager]
    vision[Vision watchdog<br/>+ timelapse]
  end
  subgraph printers[Printer backends]
    marlin[Marlin over USB]
    octo[OctoPrint]
    moon[Moonraker → Klipper]
  end
  cams[(Cameras<br/>RTSP · MJPEG · Frigate · USB)]
  ai[(Any OpenAI-compatible<br/>AI endpoint)]

  hud <--> api
  bot <--> api
  api --- lib & cad & slicer & jobs & vision
  cad --> ai
  vision --> ai
  vision --- cams
  jobs --> marlin & octo & moon
```

The life of a print:

```mermaid
flowchart LR
  A[Find / design /<br/>upload] --> B[Analyze &<br/>explain parts] --> C[Modify<br/>to fit] --> D[Slice] --> E[Print]
  E --> F{Camera +<br/>vision}
  F -- looks good --> E
  F -- spaghetti / detached --> G[Pause + ask you<br/>photo on your phone]
  G -- resume --> E
  G -- cancel --> H[Stop]
  E -- done --> I[Timelapse,<br/>job history]
```

The full contract (endpoints, events, viewer commands) is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Install

You need a Linux machine the printer is plugged into over USB (a mini PC, an old laptop or a
Raspberry Pi 4/5), with **Docker** and **Docker Compose 2.20 or later**.

```sh
git clone https://github.com/omribenami/forge.git && cd forge
deploy/install.sh                                     # Marlin over USB, OctoPrint or Moonraker
deploy/install.sh --klipper biqu-b1-skr-v1.4          # …or with Klipper + Moonraker bundled
deploy/install.sh --klipper biqu-b1-skr-v1.4 --mainsail   # …plus the Mainsail web UI on :8485
deploy/install.sh --klipper biqu-b1-skr-v1.4 --mainsail --spoolman   # …plus Spoolman (filament inventory) on :7912
```

Then open **`http://<that-machine>:8484/`**.

The installer:
1. checks Docker and Compose, and **refuses to restart Forge while a print is running** (use `--force` to override);
2. builds the image from the repository (or `--image ghcr.io/...` to use a published one);
3. writes `~/forge/` (or `--dir`) with `compose.yaml`, `.env`, `config/forge.yaml` and `data/`;
4. starts everything and waits for the health check.

**Updating** is the same command: `git pull && deploy/install.sh`. Your `forge.yaml`, Klipper
`printer.cfg` and calibration are never overwritten.

**From another computer** over SSH (copies the config and secret files, builds and starts):

```sh
deploy/install-remote.sh --config my-forge.yaml --secret ~/keys/ai-key:ai-gateway-key printer-host
```

<details>
<summary><b>By hand, without the installer</b></summary>

```sh
docker build -f deploy/Dockerfile -t forge:latest .
mkdir -p ~/forge/config/secrets ~/forge/data && cp deploy/compose.yaml ~/forge/
cp forge.example.yaml ~/forge/config/forge.yaml        # then edit it
cd ~/forge && docker compose up -d
curl http://localhost:8484/api/health
```

</details>

<details>
<summary><b>What's in the image</b></summary>

Python 3.12 on Debian trixie with the PrusaSlicer CLI, OpenSCAD,
[Forma](https://github.com/wrong-nebula/forma) (a pinned release binary, GPLv3, run as a separate
program), ffmpeg and DejaVu fonts. None of them needs a display. Forge runs as an unprivileged user
in the `dialout` and `video` groups. `--build-arg BUILD_HUD=0` builds without the web HUD, and
`FORMA_VERSION` / `FORMA_SHA256` pin Forma.

USB stays hot-pluggable: the host's `/dev` is bind-mounted, and the device cgroup allows only USB
serial (`ttyACM*`, `ttyUSB*`) and video4linux, so a printer that is switched off and on again comes
back without a restart. Use a `/dev/serial/by-id/...` path as `printer.port` so the name never
changes. Memory and CPU are capped (`FORGE_MEM_LIMIT`, `FORGE_CPUS`) so slicing can't starve other
services.

Check an image:

```sh
docker run --rm --entrypoint bash forge:latest -c '
  prusa-slicer --help | head -1; openscad --version; forma --version; ffmpeg -version | head -1
  printf "cube([20,20,10]);" > /tmp/c.scad && openscad -o /tmp/c.stl /tmp/c.scad
  prusa-slicer --export-gcode --load /app/profiles/biqu-b1.ini -o /tmp/c.gcode /tmp/c.stl'
```

</details>

---

## Configure

Everything is in **`~/forge/config/forge.yaml`**. [forge.example.yaml](forge.example.yaml) documents
every setting:

| Section | What you set |
|---|---|
| `printer` | `backend: marlin \| octoprint \| moonraker \| simulator`, the USB port or URL, bed size, `default_profile` |
| `slicer` | profiles from [`profiles/`](profiles) (`biqu-b1`, `biqu-b1-klipper`, …), or your own PrusaSlicer `.ini` |
| `ai` | any OpenAI-compatible endpoint and the models to use (default: the Vercel AI Gateway) |
| `vision` | the cameras (HTTP snapshot, MJPEG, RTSP, Frigate, USB webcam), how often to check, confidence thresholds, what pauses a print |
| `notify` | where questions and "print done" go |
| `sources` | optional API keys for the model sites (Printables needs none) |
| `api_token_file` | with this set, every API call needs `Authorization: Bearer …` (or `?token=` once in a HUD link) |

Secrets never go in the file: each is a `*_file` path under `config/secrets/`. After editing, run
`docker compose restart forge` in `~/forge`.

---

## Klipper: faster prints, better quality

[Klipper](https://www.klipper3d.org/) moves the motion math from the printer's small chip to the
computer Forge already runs on. On the same hardware you get:

- **Input shaping**: cancels ringing (ghosting), so you can print at 2–3× the acceleration
- **Pressure advance**: sharp corners, no blobs where a line starts or stops
- **An adaptive bed mesh on every print**: probes only the area the print covers
- **Exclude object**: cancel one failed part on a full plate and keep printing the rest
- **Macros and plugins**: the whole Klipper ecosystem, plus [Mainsail](https://docs.mainsail.xyz/) and
  [Spoolman](https://github.com/Donkie/Spoolman) (spool inventory, filament use per print) if you want them

Forge bundles all of it. `--klipper <printer>` adds two containers (Klipper and Moonraker, from
pinned [prind](https://github.com/mkuf/prind) images) next to Forge, and Forge talks to them:

```mermaid
flowchart LR
  subgraph host[The computer next to the printer · docker compose]
    forge[Forge :8484]
    moon[Moonraker :7125]
    klip[Klipper<br/>printer.cfg + forge.cfg macros]
    ms[Mainsail :8485<br/>optional]
  end
  board[Printer mainboard<br/>flashed with Klipper]
  forge -- HTTP --> moon
  ms -. HTTP .-> moon
  moon -- unix socket --> klip
  klip -- USB --> board
```

**Moving a printer from Marlin to Klipper:**

```mermaid
flowchart TD
  a["1 · Install<br/><code>deploy/install.sh --klipper &lt;printer&gt;</code>"] --> b
  b["2 · Build the firmware<br/><code>deploy/klipper/firmware.sh &lt;board&gt;</code>"] --> c
  c["3 · Flash<br/>firmware.bin on a microSD in the mainboard → power on"] --> d
  d["4 · Connect<br/>run install.sh again: it finds the board's USB name"] --> e
  e["5 · First-start checks<br/>directions, endstops, probe, heaters"] --> f
  f["6 · Calibrate<br/>PID · Z offset · input shaper · pressure advance"] --> g
  g["7 · Switch Forge<br/><code>printer.backend: moonraker</code> + a Klipper slicing profile"]
```

Each step, with the exact commands, is in **[docs/KLIPPER.md](docs/KLIPPER.md)**. Going back to
Marlin means flashing the old firmware and changing one line.

| Included | |
|---|---|
| Printer configs | [`deploy/klipper/printers/`](deploy/klipper/printers): BIQU B1 with BTT SKR V1.4 / V1.4 Turbo |
| Board presets | [`deploy/klipper/boards/`](deploy/klipper/boards): SKR V1.4, V1.4 Turbo, SKR 2 (F407/F429), SKR Mini E3 V3 |
| Forge macros | [`forge.cfg`](deploy/klipper/config/forge.cfg): `PRINT_START` (heat, home, adaptive mesh, purge), `PRINT_END`, `PAUSE`/`RESUME` with park, `CANCEL_PRINT`, `M600` |
| Slicing profile | [`profiles/biqu-b1-klipper.ini`](profiles/biqu-b1-klipper.ini): Klipper start/end, labelled objects, gentle cooling on the first layers |
| `firmware.sh <board>` | builds the board's firmware in Docker, no toolchain to install |
| `check.sh <printer.cfg>` | runs a config and any G-code through Klipper offline, so mistakes show up **before** you flash |

Forge with Klipper behaves exactly as with Marlin: filament runout asks you to load new filament,
the vision watchdog pauses the print, and a G-code file sliced for Marlin is refused, so Klipper
never skips its bed leveling.

**Add your printer:** copy a file from `deploy/klipper/printers/`, change the pins and sizes, and run
`deploy/klipper/check.sh your.cfg`. CI checks every shipped config against firmware built from its
board preset.

---

## API

Everything the HUD does goes through the same API, so a script can do it too:

```sh
curl -s localhost:8484/api/printer                                    # state, temperatures, job
curl -s -XPOST localhost:8484/api/models/import -H 'content-type: application/json' \
     -d '{"url":"https://www.printables.com/model/..."}'               # import a model
curl -s -XPOST localhost:8484/api/models/<id>/slice -d '{}' -H 'content-type: application/json'
curl -s -XPOST localhost:8484/api/jobs -H 'content-type: application/json' -d '{"gcode_id":"g_..."}'
curl -s -XPOST localhost:8484/api/printer/gcode -H 'content-type: application/json' \
     -d '{"lines":["M115"]}'                                           # raw G-code, returns the replies
curl -s -XPOST localhost:8484/api/viewer/command -H 'content-type: application/json' \
     -d '{"cmd":"explode","args":{"amount":1}}'                         # drive every open HUD
```

Live events (printer state, job progress, vision checks, questions) stream on `ws://…/api/ws`.
Endpoints, events and viewer commands: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Assistants

[Omarchy AI](https://github.com/omribenami/Omarchy-AI#what-it-does) can control Forge by voice
or text. [Install the tool and skill](integrations/omarchy/README.md#install) to search the library,
show a model on a projector, preview a slice or send an STL to your phone through Flux.
The optional [bridge](integrations/omarchy/README.md#the-bridge) sends printer questions and
camera photos to your phone so you can reply from the conversation.

For a custom part, try *“Show the controller seated in the mount. Keep the mounting holes
and move the retaining tabs inward.”* With [Codex modeling enabled](integrations/omarchy/README.md#optional-codex-modeling),
Omarchy AI can delegate the revision and check the assembly against the controller mesh.
A virtual fit check cannot establish how much weight the printed part will hold.
Starting a print requires a separate confirmation in Omarchy AI.

---

## Develop

```sh
uv sync --extra dev                         # Python deps, locked
uv run forge --config forge.yaml            # printer.backend: simulator needs no hardware
uv run pytest                               # unit tests
```

The HUD lives in [`web/`](web/README.md) (Vite + three.js) and builds into `src/forge/static/`:

```sh
cd web && npm ci
npm run mock      # a fake Forge (simulated printer, camera, toolpath) on :8485
npm run dev       # the HUD on :5173 against the mock
npm run verify    # headless Chromium on every layout, with screenshots
```

Klipper end-to-end: [`tests/klipper-e2e/run.sh`](tests/klipper-e2e/run.sh) runs Klipper and
Moonraker from `deploy/compose.yaml` on a **simulated mainboard** (simulavr), with Forge from your
checkout. It uploads a file, prints, pauses, resumes and finishes it, and checks that a Marlin file
is refused. CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the tests, checks every
printer config and validates the compose file. Version tags publish the image to GHCR.
