# Forge

A fabrication server for one 3D printer: it finds models online (Printables, Thingiverse,
MyMiniFactory), designs new ones from a description (Forma CAD, or OpenSCAD), modifies, analyzes and
explains them part by part, slices them with PrusaSlicer, drives the printer end to end (Marlin over
USB, or OctoPrint / Moonraker), watches the print through a camera with a vision model (it pauses a
failing print and asks what to do), records timelapses, and shows everything in a holographic
workshop HUD that runs in any browser: a PC, a wall tablet, a projector, a phone.

Any assistant or script controls it over HTTP and a WebSocket; Forge depends on none of them. The
API, the events and the viewer commands are the contract in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Run it with Docker

On the machine the printer is plugged into (Docker with Compose 2.20 or later), one command builds
the image, writes `~/forge` (compose file, config, data) and starts it:

    deploy/install.sh                                   # Marlin over USB, OctoPrint, Moonraker...
    deploy/install.sh --klipper biqu-b1-skr-v1.4        # with Klipper + Moonraker bundled

Run it again to update; your `forge.yaml` and Klipper calibration are kept. By hand instead:

    docker build -f deploy/Dockerfile -t forge:latest .
    mkdir -p ~/forge/config/secrets ~/forge/data && cp deploy/compose.yaml ~/forge/
    cp forge.example.yaml ~/forge/config/forge.yaml        # then edit it
    cd ~/forge && docker compose up -d
    curl http://localhost:8484/api/health

Then open `http://<host>:8484/` in a browser.

Or from another computer, over SSH (builds, installs config and secret files, starts, waits for the
health check, and refuses to restart Forge while a print is running unless `--force`):

    deploy/install-remote.sh --config my-forge.yaml --secret ~/keys/ai-gateway-key:ai-gateway-key printer-host

The image (`deploy/Dockerfile`) is Python 3.12 on Debian trixie with the PrusaSlicer CLI, OpenSCAD,
[Forma](https://github.com/wrong-nebula/forma) (a pinned release binary, GPLv3, run as a separate
program), ffmpeg and DejaVu fonts; none of them needs a display. It runs as an unprivileged user in
the `dialout` and `video` groups. `--build-arg BUILD_HUD=0` builds it without the web HUD;
`FORMA_VERSION` / `FORMA_SHA256` pin Forma.

`deploy/compose.yaml` keeps USB devices hot-pluggable: the host's `/dev` is bind-mounted and the
device cgroup allows only USB serial (`ttyACM*`, `ttyUSB*`) and video4linux devices, so a printer
that is switched off and on again comes back without restarting the container. Use a
`/dev/serial/by-id/...` path as `printer.port` for a name that never changes. Memory and CPU are
capped (`FORGE_MEM_LIMIT`, `FORGE_CPUS`) so slicing does not starve other services on the host.

### Verify an image

    docker run --rm --entrypoint bash forge:latest -c '
      prusa-slicer --help | head -1; openscad --version; forma --version; ffmpeg -version | head -1
      printf "cube([20,20,10]);" > /tmp/c.scad && openscad -o /tmp/c.stl /tmp/c.scad
      prusa-slicer --export-gcode --load /app/profiles/biqu-b1.ini -o /tmp/c.gcode /tmp/c.stl'

### Klipper

`--klipper <printer>` runs [Klipper](https://www.klipper3d.org/) and Moonraker in Docker next to
Forge (compose profile `klipper`; `--mainsail` adds the Mainsail UI): input shaping, pressure
advance, an adaptive bed mesh on every print and the whole Klipper macro ecosystem, on the same
board. `deploy/klipper/firmware.sh <board>` builds the board's firmware in Docker,
`deploy/klipper/check.sh` checks a printer config offline, and [docs/KLIPPER.md](docs/KLIPPER.md)
walks through flashing, the first start and calibration. Printer configs:
[deploy/klipper/printers](deploy/klipper/printers); board presets:
[deploy/klipper/boards](deploy/klipper/boards).

## Configure

Everything is in `forge.yaml` ([forge.example.yaml](forge.example.yaml) documents every setting):
the printer backend and port, slicer profiles (`profiles/*.ini`), the AI endpoint (any
OpenAI-compatible API; the default is the Vercel AI Gateway) and models, the cameras (HTTP
snapshot, MJPEG, RTSP, Frigate, a USB webcam), the vision thresholds and notifiers. Secrets are
never in the file: each is a `*_file` path. With `api_token_file` set, every API call needs the
token (`Authorization: Bearer ...`, or `?token=` once in a HUD link).

## Assistants

[integrations/omarchy](integrations/omarchy/README.md): a user tool and a skill for the Omarchy
voice assistant (design, find, show on any display, turn/explode/zoom by voice, slice, print after
confirmation, answer the printer's questions), and a bridge service that brings Forge's questions,
with the camera photo, to the user's phone and into an open conversation.

## Develop

    uv venv && uv pip install -e '.[dev]'
    forge --config forge.yaml              # printer.backend: simulator needs no hardware
    pytest

The HUD lives in `web/` (Vite + three.js) and builds into `src/forge/static/`
(`cd web && npm install && npm run build`).
