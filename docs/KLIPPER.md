# Klipper with Forge

[Klipper](https://www.klipper3d.org/) moves the motion planning off the printer's board onto the
computer next to it. The board only runs a small Klipper program and steps the motors; the host
does the maths. That is what makes these possible on an ordinary board:

- **Input shaping:** cancels the frame's ringing (ghosting), so the printer can accelerate several
  times harder with clean walls.
- **Pressure advance:** keeps corners sharp and seams clean at speed.
- **Adaptive bed mesh:** every print probes just the area it covers, on a hot bed.
- **Macros:** `PRINT_START`, pause/park, filament change are text in `printer.cfg`, not firmware.
- **The ecosystem:** Moonraker's API, the Mainsail and Fluidd web UIs, KlipperScreen, and the many
  macro collections (Klippain Shake&Tune, KAMP-style purges, ...) work on Forge's stack unchanged.

Forge runs Klipper and Moonraker (Klipper's API server) in Docker next to itself, talks to the
printer through Moonraker (`printer.backend: moonraker`), uploads G-code to it and follows the
print, the camera watchdog, pauses and runout questions included.

## What you need

- A board Klipper supports, connected over USB: presets in [deploy/klipper/boards](../deploy/klipper/boards)
  (`deploy/klipper/firmware.sh --list`); any other board works with a Klipper `.config` of its own.
- A printer config: [deploy/klipper/printers](../deploy/klipper/printers) (`deploy/install.sh
  --list-printers`), or one of [Klipper's own](https://github.com/Klipper3d/klipper/tree/master/config)
  with `[include forge.cfg]` added at the top.
- A microSD card for flashing (most boards), Docker with Compose 2.20 or later.

Klipper replaces the firmware on the board. Keep the board's current firmware, if you can download
it, to go back (for most boards: flash the vendor's `firmware.bin` the same way).

## 1. Install the stack

    deploy/install.sh --klipper biqu-b1-skr-v1.4            # add --mainsail for the Mainsail UI

or from another computer over SSH: `deploy/install-remote.sh --klipper biqu-b1-skr-v1.4 printer-host`.

This sets `COMPOSE_PROFILES=klipper` in `~/forge/.env`, writes `~/forge/klipper/` (`printer.cfg`,
`forge.cfg`, `moonraker.conf`) and, on a new install, a `forge.yaml` with
`printer.backend: moonraker`, `printer.moonraker_url: http://moonraker:7125` and the printer's
Klipper slicing profile. An existing `forge.yaml`, `printer.cfg` or `moonraker.conf` is never
overwritten. Until the board is flashed `docker logs forge-klipper` reports that it cannot find the
MCU, and Forge shows the printer offline.

## 2. Flash the board

    deploy/klipper/firmware.sh btt-skr-v1.4                 # -> klipper-firmware/firmware.bin

1. Copy `firmware.bin` to the root of a FAT32 microSD card (the name matters).
2. Printer off, card into the **board's** slot (not the display's), printer on. The bootloader
   flashes it in a few seconds and renames the file `FIRMWARE.CUR`.
3. `ls /dev/serial/by-id/` now shows `usb-Klipper_<chip>_<serial>-if00`. Run `deploy/install.sh
   --klipper ...` again (it fills `[mcu] serial` in when it finds exactly one Klipper board) or set
   it in `klipper/printer.cfg` yourself, then `docker restart forge-klipper`.

The firmware is built for the Klipper version the stack runs (`KLIPPER_TAG`, v0.14.0): after
changing that version, build and flash again, or Klipper stops with "MCU Protocol error".

Check a config offline before flashing, or after editing it: `deploy/klipper/check.sh
klipper/printer.cfg klipper-firmware/klipper.dict [file.gcode]` loads it in Klipper's batch mode
and runs a G-code file (by default a short one with PRINT_START, PAUSE/RESUME and PRINT_END)
through it.

## 3. First start: check before printing

Klipper does exactly what `printer.cfg` says; a wrong direction or endstop can drive an axis into
its end. Send these one at a time, with a hand on the power switch, from Mainsail's console
(`--mainsail`) or Forge's API:

    curl -s http://<host>:8484/api/printer/gcode -H 'Content-Type: application/json' \
         -d '{"lines": ["QUERY_ENDSTOPS"]}'

The answer carries Klipper's replies (`"response": ["x:open y:open z:TRIGGERED"]`); Klipper's full
log is `docker exec forge-klipper tail -50 /opt/printer_data/logs/klippy.log`. Fix the lines marked `VERIFY` in
`printer.cfg` as you go (`RESTART` after each edit):

| Check | Command | Expect | Fix |
|---|---|---|---|
| Endstops | `QUERY_ENDSTOPS` (then again holding each switch) | `open`, then `TRIGGERED` | add/remove `!` on `endstop_pin` |
| Probe | `BLTOUCH_DEBUG COMMAND=pin_down`, `QUERY_PROBE`, `pin_up`, `QUERY_PROBE` | `open` / `TRIGGERED` | the other `sensor_pin` in the comment |
| Directions | `STEPPER_BUZZ STEPPER=stepper_x` (also y, z, extruder) | the axis moves 1 mm **+** first | add/remove `!` on `dir_pin` |
| Heaters | `M104 S60`, `M140 S40` | the right one warms | swap `heater_pin`s |
| Homing | `G28` | X, Y home; Z homes with the probe at the bed centre | `home_xy_position` |
| Origin | `G1 X0 Y0 Z5` | the nozzle above the bed's front-left corner | `position_endstop` |
| Filament | `QUERY_FILAMENT_SENSOR SENSOR=runout`, with and without filament | `detected` / `empty` | add/remove `!` on `switch_pin` |

## 4. Calibrate

Each command measures and stores into the `SAVE_CONFIG` block at the end of `printer.cfg`; run
`SAVE_CONFIG` after each (Klipper restarts).

1. **PID:** `PID_CALIBRATE HEATER=extruder TARGET=210`, `PID_CALIBRATE HEATER=heater_bed TARGET=60`.
2. **Bed knobs:** `SCREWS_TILT_CALCULATE` says how far to turn each knob (e.g. `CW 00:15` = a
   quarter turn clockwise). Repeat until every knob is within a few minutes.
3. **Z offset:** `PROBE_CALIBRATE`, then the paper test with `TESTZ Z=-0.05` / `TESTZ Z=+0.025`,
   `ACCEPT`. Fine-tune on a first layer with Forge's babystep (it sends `SET_GCODE_OFFSET`) and
   keep it with `Z_OFFSET_APPLY_PROBE`.
4. **Mesh:** `BED_MESH_CALIBRATE` once (the saved `default` mesh); prints probe their own area
   (`variable_bed_mesh` in `[gcode_macro _FORGE]`: `'adaptive'`, `'default'` or `'none'`).
5. **Extruder:** mark the filament 120 mm above the extruder, `M83`, `G1 E100 F60`, measure what is
   left; `rotation_distance = old * actual / 100`.
6. **Pressure advance:** [Klipper's tower test](https://www.klipper3d.org/Pressure_Advance.html)
   (direct drive: usually 0.02-0.08); set `pressure_advance` under `[extruder]`.
7. **Input shaping:** with an ADXL345 on the toolhead (`SHAPER_CALIBRATE`), or by eye with
   [the ringing tower](https://www.klipper3d.org/Resonance_Compensation.html). Then raise
   `max_accel` in `printer.cfg` to what the recommended shaper allows, and the accelerations in
   the slicing profile with it.

## Slicing for Klipper

Klipper-flavoured G-code calls the macros in `forge.cfg` instead of Marlin's start code: Forge's
`*-klipper` profiles (e.g. `profiles/biqu-b1-klipper.ini`) set `gcode_flavor = klipper`,
`PRINT_START BED=.. HOTEND=..` / `PRINT_END`, and label objects for the adaptive mesh and
`EXCLUDE_OBJECT`. In your own slicer use the same start and end G-code.

Forge refuses to start a file sliced for other firmware on Klipper, and a Klipper file on Marlin
(the slicer's `gcode_flavor`; files that do not say are allowed): Klipper would skip Marlin's
`G29`/`M420` and print without the mesh.

## Filament sensor

Klipper reads the sensor on the board (`[filament_switch_sensor runout]`, or
`[filament_motion_sensor ...]` for an encoder sensor), pauses the print itself (`pause_on_runout`)
and parks the head (the `PAUSE` macro). Forge sees the pause with the sensor empty, marks the print
"Out of filament" and asks for new filament; `RESUME` (Forge's Resume) continues. A sensor wired
to a touchscreen (BIGTREETECH TFTs) must move to the board's E0DET/filament header: the screen's
touch mode does not run with Klipper.

## Spoolman (filament inventory)

`install.sh --klipper <printer> --spoolman` also runs [Spoolman](https://github.com/Donkie/Spoolman)
(compose profile `spoolman`, `http://<host>:7912/`, `SPOOLMAN_PORT`) and adds a `[spoolman]`
section to `klipper/moonraker.conf`, so Moonraker deducts the filament each print uses from the
active spool. Add your spools in Spoolman's web page, then pick the loaded one in Mainsail (its
Spoolman panel) or with `SET_ACTIVE_SPOOL ID=<n>` (`CLEAR_ACTIVE_SPOOL` stops tracking). Spoolman's
data stays in the `spoolman-data` volume across updates.

## Displays

BIGTREETECH TFTs work in their 12864 emulation mode ("Marlin mode", picked from the screen's mode
menu, or by holding its knob down for a few seconds): the `[display]` section drives it as an
emulated ST7920 over the EXP1/EXP2 ribbon cables. Forge's HUD, Mainsail (`--mainsail`, port 8485) and KlipperScreen work alongside it.

## Layout

    ~/forge/
      compose.yaml          COMPOSE_PROFILES=klipper[,mainsail][,spoolman] in .env adds the services below
      klipper/printer.cfg   yours: pins, limits, calibration (SAVE_CONFIG writes here)
      klipper/forge.cfg     Forge's macros (refreshed by the installer; override in printer.cfg)
      klipper/moonraker.conf  yours (kept on updates; --spoolman appends [spoolman])
      klipper/mainsail-moonraker.conf  Mainsail's pass-through to Moonraker (refreshed)

| Service | Image | Reach |
|---|---|---|
| `klipper` | `mkuf/klipper:v0.14.0` ([prind](https://github.com/mkuf/prind)) | the board over USB (`/dev/serial/by-id`, hot-pluggable) |
| `moonraker` | `mkuf/moonraker:v0.11.0` | Forge at `http://moonraker:7125`; the host at `127.0.0.1:7125` (`MOONRAKER_BIND`, `MOONRAKER_PORT`) |
| `mainsail` | `ghcr.io/mainsail-crew/mainsail:v2.19.0` | `http://<host>:8485` (`MAINSAIL_PORT`); passes Moonraker's API through on the same port |
| `spoolman` | `ghcr.io/donkie/spoolman:0.27.1` | `http://<host>:7912` (`SPOOLMAN_PORT`); Moonraker at `http://spoolman:8000` |

Images are pinned; `KLIPPER_IMAGE`, `MOONRAKER_IMAGE`, `MAINSAIL_IMAGE`, `SPOOLMAN_IMAGE` in `.env` override them
(rebuild the firmware for another Klipper version).

## Tests

- `deploy/klipper/check.sh`: a printer config offline (CI runs it for every shipped printer).
- `tests/klipper-e2e/run.sh`: the whole stack on a simulated board (simulavr): Klipper and Moonraker
  from `deploy/compose.yaml`, Forge from this checkout; uploads a file, prints, pauses, resumes and
  finishes it, and checks a Marlin file is refused. Needs the simulavr image (top of the script).

## Back to Marlin

Flash the board's Marlin `firmware.bin` the same way (microSD, power on), set
`printer.backend: marlin` in `forge.yaml`, remove `klipper` from `COMPOSE_PROFILES` and
`docker compose up -d --remove-orphans`.
