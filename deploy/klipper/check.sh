#!/usr/bin/env bash
# Check a Klipper printer config offline: no printer, no flashing. Klipper runs in batch mode
# against the firmware's data dictionary, loads printer.cfg (with forge.cfg), and runs a G-code
# file through it: config errors, unknown commands and macro errors (PRINT_START, PAUSE, ...) and
# moves outside the printer's limits all fail the check.
#
#   deploy/klipper/check.sh <printer.cfg> <klipper.dict> [file.gcode ...]
#
# klipper.dict comes from deploy/klipper/firmware.sh. Without a G-code file a short built-in one is
# run (home, PRINT_START, a few moves, PAUSE/RESUME, PRINT_END, CANCEL_PRINT). Batch mode has no
# real sensors: the probe and endstops report what Klipper expects, the heaters reach any target
# at once, and the bed mesh is flat.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
tag=${KLIPPER_TAG:-v0.14.0}
image=${KLIPPER_IMAGE:-mkuf/klipper:$tag}
die() { echo "check: $*" >&2; exit 1; }

cfg=${1:-}; dict=${2:-}
[[ -f $cfg && -f $dict ]] || die "usage: $0 <printer.cfg> <klipper.dict> [file.gcode ...]"
shift 2
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
chmod 755 "$work"
cp "$cfg" "$work/printer.cfg"
cp "$here/config/forge.cfg" "$work/forge.cfg"
cp "$dict" "$work/klipper.dict"
# Batch mode needs a settled printer: the probe deploys/retracts instantly and never reports an
# error, the heaters have no feedback, and adaptive meshing needs real probe results.
python3 - "$work/printer.cfg" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path).read()
text = re.sub(r"(?m)^pin_up_touch_mode_reports_triggered:.*$", "pin_up_touch_mode_reports_triggered: False", text)
text = re.sub(r"(?m)^\[bltouch\]$", "[bltouch]\nprobe_with_touch_mode: False\nstow_on_each_sample: False", text, count=1)
text = re.sub(r"(?ms)^#\*# <-+ SAVE_CONFIG -+>.*", "", text)
open(path, "w").write(text)
PY
if (($#)); then
  for g in "$@"; do [[ -f $g ]] || die "no such file: $g"; done
  cat "$@" > "$work/input.gcode"
else
  cat > "$work/input.gcode" <<'EOF'
PRINT_START BED=60 HOTEND=205
G1 X100 Y100 Z0.2 F3000
G1 X120 Y100 E1 F1500
G1 X120 Y120 E1
PAUSE
RESUME
G1 X100 Y120 E1
PRINT_END
CANCEL_PRINT
EOF
fi
# Batch mode's probe is not real (every probe reads the same height), so the bed mesh it would
# make is meaningless: PRINT_START runs without one. BED_MESH_CALIBRATE itself is still checked.
sed -i "1i G28\\nBED_MESH_CALIBRATE\\nBED_MESH_CLEAR\\nSET_GCODE_VARIABLE MACRO=_FORGE VARIABLE=bed_mesh VALUE='\"none\"'" "$work/input.gcode"

echo "==> klippy batch run: $(basename "$cfg") with $(wc -l < "$work/input.gcode") G-code lines"
set +e
docker run --rm --user "$(id -u):$(id -g)" -v "$work:/w" --entrypoint /opt/venv/bin/python "$image" \
  /opt/klipper/klippy/klippy.py /w/printer.cfg -i /w/input.gcode -o /dev/null -d /w/klipper.dict -l /w/klippy.log
rc=$?
set -e
# Batch mode exits 0 even when a command fails: the log says what happened.
errors=$(grep -E "^(!! |Error|Config error|Internal error)|Unknown command|Must home|Move out of range|Extrude below minimum|Error evaluating|Traceback" "$work/klippy.log" | sort | uniq -c | head -40 || true)
if ((rc != 0)) || [[ -n $errors ]]; then
  echo "$errors"
  tail -30 "$work/klippy.log"
  die "FAILED (exit $rc)"
fi
echo "==> OK: config loaded and every command ran ($(grep -c . "$work/input.gcode") lines)"
