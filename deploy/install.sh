#!/usr/bin/env bash
# Install Forge on this machine (the one the printer is plugged into), with Docker.
#
#   deploy/install.sh [options]
#
# Creates <dir> (default ~/forge) with compose.yaml, .env, config/forge.yaml (from
# forge.example.yaml, the first time only), data/ and, with --klipper, klipper/ (printer.cfg,
# forge.cfg, moonraker.conf); builds the image from this repository (or uses --image) and starts
# it. Run it again to update: config/forge.yaml, klipper/printer.cfg and klipper/moonraker.conf are
# never overwritten (they hold your settings and calibration); klipper/forge.cfg (Forge's macros)
# is refreshed.
#
# Options:
#   --dir DIR            install into DIR (default ~/forge)
#   --klipper PRINTER    also run Klipper + Moonraker, with deploy/klipper/printers/PRINTER.cfg as
#                        the first printer.cfg (--list-printers); Forge's backend becomes moonraker
#   --mainsail           with --klipper: also run the Mainsail web UI (port 8485)
#   --spoolman           with --klipper: also run Spoolman (filament spool inventory, port 7912)
#                        and have Moonraker track filament use into it
#   --image IMAGE        use a prebuilt Forge image instead of building one
#   --build-arg K=V      passed to docker build; repeat for more
#   --port PORT          Forge's port on the host (default 8484)
#   --no-start           install only
#   --force              restart even while a print is running (the print would be lost)
#   --list-printers      the printer configs deploy/klipper ships
#
# Klipper also needs the printer's board flashed with Klipper: docs/KLIPPER.md.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
dir=$HOME/forge klipper="" mainsail=0 spoolman=0 image="" port="" start=1 force=0
build_args=()
restart=()          # running services whose config files this run changed

die() { echo "install: $*" >&2; exit 1; }
say() { echo "==> $*"; }

list_printers() {
  for f in "$repo"/deploy/klipper/printers/*.cfg; do
    printf '  %-24s %s\n' "$(basename "$f" .cfg)" "$(sed -n '1s/^# //p' "$f")"
  done
}

while (($#)); do
  case $1 in
    --dir) dir=${2:?--dir needs a directory}; shift 2 ;;
    --klipper) klipper=${2:?--klipper needs a printer (--list-printers)}; shift 2 ;;
    --mainsail) mainsail=1; shift ;;
    --spoolman) spoolman=1; shift ;;
    --image) image=${2:?--image needs an image}; shift 2 ;;
    --build-arg) build_args+=(--build-arg "${2:?--build-arg needs KEY=VALUE}"); shift 2 ;;
    --port) port=${2:?--port needs a number}; shift 2 ;;
    --no-start) start=0; shift ;;
    --force) force=1; shift ;;
    --list-printers) list_printers; exit 0 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (--help)" ;;
  esac
done
((mainsail == 0)) || [[ -n $klipper ]] || die "--mainsail needs --klipper"
((spoolman == 0)) || [[ -n $klipper ]] || die "--spoolman needs --klipper"
printer_cfg=""
if [[ -n $klipper ]]; then
  printer_cfg=$repo/deploy/klipper/printers/$klipper.cfg
  [[ -f $printer_cfg ]] || { echo "printers:"; list_printers; die "no printer config '$klipper'"; }
fi
[[ -z $port || $port =~ ^[0-9]+$ ]] || die "--port must be a number"

# ------------------------------------------------------------------------------ checks
command -v docker >/dev/null || die "Docker is not installed (https://docs.docker.com/engine/install/)"
docker info >/dev/null 2>&1 || die "Docker is not running, or $USER is not in the docker group"
compose=$(docker compose version --short 2>/dev/null) || die "needs the Docker Compose plugin"
IFS=. read -r cmaj cmin _ <<<"${compose#v}"
((cmaj > 2 || (cmaj == 2 && cmin >= 20))) || die "needs Docker Compose 2.20 or later (have $compose)"
mkdir -p "$dir"
dir=$(cd "$dir" && pwd)

if ((start)) && [[ $(docker inspect -f '{{.State.Running}}' forge 2>/dev/null) == true ]]; then
  job=$(docker exec -i forge python - <<'PY' 2>/dev/null || echo unknown
import json, urllib.request
from forge import config
cfg = config.load()
headers = {"Authorization": "Bearer " + cfg.api_token} if cfg.api_token else {}
try:
    req = urllib.request.Request(f"http://127.0.0.1:{cfg.port}/api/jobs/current", headers=headers)
    print((json.load(urllib.request.urlopen(req, timeout=5)) or {}).get("state") or "none")
except Exception:
    print("unknown")
PY
)
  case $job in
    starting|printing|pausing|paused|resuming|cancelling)
      ((force)) || die "a print is $job: install after it ends, or pass --force (the print would be lost)" ;;
  esac
fi

# ------------------------------------------------------------------------------- image
version=$(sed -n 's/^version *= *"\(.*\)"/\1/p' "$repo/pyproject.toml" | head -1)
if [[ -z $image ]]; then
  commit=$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo nogit)
  git -C "$repo" diff --quiet HEAD -- 2>/dev/null || commit="$commit-dirty"
  image=forge:${version:-0}-$commit
  say "building $image"
  docker build -f "$repo/deploy/Dockerfile" -t "$image" -t forge:latest "${build_args[@]}" "$repo"
else
  docker image inspect "$image" >/dev/null 2>&1 || { say "pulling $image"; docker pull "$image"; }
fi

# ------------------------------------------------------------------------------- files
say "installing into $dir"
mkdir -p "$dir/data" "$dir/config/secrets"
chmod 700 "$dir/config/secrets"
cp "$repo/deploy/compose.yaml" "$dir/compose.yaml"

profiles=""
[[ -n $klipper ]] && profiles=klipper
((mainsail)) && profiles+=,mainsail
((spoolman)) && profiles+=,spoolman
# .env: keep the user's other settings, replace the ones the installer owns
env_file=$dir/.env
touch "$env_file"
set_env() {
  local key=$1 value=$2
  if grep -q "^$key=" "$env_file"; then sed -i "s|^$key=.*|$key=$value|" "$env_file"
  else printf '%s=%s\n' "$key" "$value" >> "$env_file"; fi
}
set_env FORGE_IMAGE "$image"
[[ -n $port ]] && set_env FORGE_PORT "$port"
if [[ -n $profiles ]]; then set_env COMPOSE_PROFILES "$profiles"
elif grep -q '^COMPOSE_PROFILES=' "$env_file"; then
  say "keeping COMPOSE_PROFILES=$(sed -n 's/^COMPOSE_PROFILES=//p' "$env_file") from .env"
fi

config=$dir/config/forge.yaml
if [[ ! -f $config ]]; then
  say "config/forge.yaml from forge.example.yaml (edit it: cameras, AI key, notifications)"
  cp "$repo/forge.example.yaml" "$config"
  if [[ -n $klipper ]]; then
    sed -i -e 's|^\(  backend:\) marlin\( *#\)|\1 moonraker\2|' \
           -e 's|^\(  moonraker_url:\) ""|\1 http://moonraker:7125|' "$config"
    profile=$(sed -n 's/^# Forge slicing profile: //p' "$printer_cfg" | head -1)
    [[ -n $profile ]] && sed -i "s|^\(  default_profile:\) [A-Za-z0-9_-]*|\1 $profile|" "$config"
  fi
elif [[ -n $klipper ]] && ! grep -Eq '^  backend: *moonraker' "$config"; then
  say "NOTE: config/forge.yaml is kept as it is: for Klipper set printer.backend: moonraker and"
  say "      printer.moonraker_url: http://moonraker:7125 in it (and a Klipper slicing profile)"
fi

if [[ -n $klipper ]]; then
  kdir=$dir/klipper
  mkdir -p "$kdir"
  cmp -s "$repo/deploy/klipper/config/forge.cfg" "$kdir/forge.cfg" || restart+=(klipper)
  cp "$repo/deploy/klipper/config/forge.cfg" "$kdir/forge.cfg"
  cmp -s "$repo/deploy/klipper/config/mainsail-moonraker.conf" "$kdir/mainsail-moonraker.conf" \
    || restart+=(mainsail)
  cp "$repo/deploy/klipper/config/mainsail-moonraker.conf" "$kdir/mainsail-moonraker.conf"
  [[ -f $kdir/moonraker.conf ]] || cp "$repo/deploy/klipper/config/moonraker.conf" "$kdir/moonraker.conf"
  if ((spoolman)) && ! grep -q '^\[spoolman\]' "$kdir/moonraker.conf"; then
    say "klipper/moonraker.conf: + [spoolman]"
    cat "$repo/deploy/klipper/config/moonraker-spoolman.conf" >> "$kdir/moonraker.conf"
    restart+=(moonraker)
  fi
  if [[ -f $kdir/printer.cfg ]]; then
    say "klipper/printer.cfg is kept as it is (it holds your calibration)"
  else
    say "klipper/printer.cfg from $klipper"
    cp "$printer_cfg" "$kdir/printer.cfg"
  fi
  # A board already running Klipper: put its USB name into printer.cfg
  if grep -q 'CHANGE_ME' "$kdir/printer.cfg"; then
    mapfile -t boards < <(ls /dev/serial/by-id/usb-Klipper_* 2>/dev/null || true)
    if ((${#boards[@]} == 1)); then
      say "Klipper board found: ${boards[0]}"
      sed -i "s|^serial: .*CHANGE_ME.*|serial: ${boards[0]}|" "$kdir/printer.cfg"
    elif ((${#boards[@]} > 1)); then
      say "several Klipper boards found: set [mcu] serial in klipper/printer.cfg to one of"
      printf '      %s\n' "${boards[@]}"
    else
      say "no board runs Klipper yet: flash it (docs/KLIPPER.md), then run this again or set"
      say "      [mcu] serial in klipper/printer.cfg (ls /dev/serial/by-id/)"
    fi
  fi
fi

# ------------------------------------------------------------------------------- start
((start)) || { say "installed (not started): cd $dir && docker compose up -d"; exit 0; }
say "starting"
(cd "$dir" && docker compose up -d --remove-orphans)
# config files are bind-mounted: a running Klipper/Moonraker only reads them when it starts
for svc in "${restart[@]}"; do
  [[ $(docker inspect -f '{{.State.Running}}' "forge-$svc" 2>/dev/null) == true ]] || continue
  say "restarting $svc (its config changed)"
  (cd "$dir" && docker compose restart "$svc")
done
status=missing
for _ in $(seq 60); do
  status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' forge 2>/dev/null || echo missing)
  [[ $status == healthy || $status == exited || $status == dead ]] && break
  sleep 3
done
(cd "$dir" && docker compose ps)
if [[ $status != healthy ]]; then
  docker logs --tail 40 forge 2>&1 || true
  die "forge is $status"
fi
port=$(sed -n 's/^FORGE_PORT=//p' "$env_file")
say "Forge is up: http://$(hostname):${port:-8484}/"
if [[ -n $klipper ]]; then
  say "Klipper: docker logs forge-klipper   (until the board is flashed it reports no MCU)"
  ((mainsail)) && say "Mainsail: http://$(hostname):$(sed -n 's/^MAINSAIL_PORT=//p' "$env_file" | grep . || echo 8485)/"
  ((spoolman)) && say "Spoolman: http://$(hostname):$(sed -n 's/^SPOOLMAN_PORT=//p' "$env_file" | grep . || echo 7912)/"
fi
