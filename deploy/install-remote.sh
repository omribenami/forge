#!/usr/bin/env bash
# Deploy Forge over SSH to the machine the printer is plugged into.
#
#   deploy/install-remote.sh [options] <ssh-host> [remote-dir]
#
# remote-dir (default: ~/forge on the host) receives compose.yaml, .env (the image tag), config/
# (forge.yaml, secrets/) and data/. The image is built here and streamed over SSH
# (docker save | docker load), or built by the host's own Docker over SSH when this machine has no
# usable Docker (or with --build remote). Nothing secret is ever printed: secret files are copied
# file-to-file through SSH's stdin and only their names are shown.
#
# Options:
#   --config FILE          install FILE as <remote-dir>/config/forge.yaml
#   --secret FILE[:NAME]   copy FILE to <remote-dir>/config/secrets/NAME (default: its file name),
#                          mode 600; repeat for more
#   --build MODE           auto (default) | local | remote | none (the image is already there)
#   --tag TAG              image tag (default forge:<version>-<commit>); always also forge:latest
#   --build-arg KEY=VALUE  passed to docker build; repeat for more (e.g. BUILD_HUD=0)
#   --klipper PRINTER      also run Klipper + Moonraker (COMPOSE_PROFILES=klipper): copies
#                          deploy/klipper/config/* and printers/PRINTER.cfg into <remote-dir>/klipper;
#                          printer.cfg and moonraker.conf only when not there yet (docs/KLIPPER.md)
#   --mainsail             with --klipper: also run the Mainsail web UI
#   --spoolman             with --klipper: also run Spoolman and have Moonraker track filament use
#   --no-start             install and build only
#   --force                restart even while a print is running (the print would be lost)
#   --dry-run              show what would be done
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
restart=()
config="" build=auto tag="" start=1 force=0 dry=0 klipper="" mainsail=0 spoolman=0
secrets=() build_args=()

die() { echo "install-remote: $*" >&2; exit 1; }
say() { echo "==> $*"; }

while (($#)); do
  case $1 in
    --config) config=${2:?--config needs a file}; shift 2 ;;
    --secret) secrets+=("${2:?--secret needs FILE[:NAME]}"); shift 2 ;;
    --build) build=${2:?--build needs a mode}; shift 2 ;;
    --tag) tag=${2:?--tag needs a value}; shift 2 ;;
    --build-arg) build_args+=(--build-arg "${2:?--build-arg needs KEY=VALUE}"); shift 2 ;;
    --klipper) klipper=${2:?--klipper needs a printer (deploy/klipper/printers)}; shift 2 ;;
    --mainsail) mainsail=1; shift ;;
    --spoolman) spoolman=1; shift ;;
    --no-start) start=0; shift ;;
    --force) force=1; shift ;;
    --dry-run) dry=1; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) break ;;
  esac
done
host=${1:-}
[[ -n $host ]] || die "usage: $0 [options] <ssh-host> [remote-dir]"
[[ $build =~ ^(auto|local|remote|none)$ ]] || die "--build must be auto, local, remote or none"
[[ -z $config || -f $config ]] || die "no such config file: $config"
((mainsail == 0)) || [[ -n $klipper ]] || die "--mainsail needs --klipper"
((spoolman == 0)) || [[ -n $klipper ]] || die "--spoolman needs --klipper"
[[ -z $klipper || -f $repo/deploy/klipper/printers/$klipper.cfg ]] \
  || die "no printer config deploy/klipper/printers/$klipper.cfg"
for s in "${secrets[@]}"; do
  [[ -f ${s%%:*} ]] || die "no such secret file: ${s%%:*}"
  name=${s#*:}; [[ $s == *:* ]] || name=$(basename "$s")
  [[ $name =~ ^[A-Za-z0-9._-]+$ ]] || die "secret name '$name' must be letters, digits, . _ -"
done

ssh_opts=(-o BatchMode=yes -o ConnectTimeout=10)
remote() { ssh "${ssh_opts[@]}" "$host" "$@"; }
run() { if ((dry)); then echo "    [dry run] $*"; else "$@"; fi; }

say "checking $host"
remote 'command -v docker >/dev/null && docker compose version >/dev/null' \
  || die "$host needs Docker with the compose plugin (and this user in the docker group)"
remote_home=$(remote 'printf %s "$HOME"')
dir=${2:-$remote_home/forge}
[[ $dir == /* ]] || dir=$remote_home/$dir
q() { printf '%q' "$1"; }   # quote a value for the remote shell

version=$(sed -n 's/^version *= *"\(.*\)"/\1/p' "$repo/pyproject.toml" | head -1)
commit=$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo nogit)
git -C "$repo" diff --quiet HEAD -- 2>/dev/null || commit="$commit-dirty"
tag=${tag:-forge:${version:-0}-$commit}

# A running print is never cut off by a deploy unless asked.
if ((start)) && remote 'docker inspect -f "{{.State.Running}}" forge 2>/dev/null' | grep -q true; then
  job=$(remote 'docker exec -i forge python -' <<'PY' || true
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
      ((force)) || die "a print is $job on $host: deploy after it ends, or pass --force (the print would be lost)" ;;
  esac
fi

if [[ $build == auto ]]; then
  if docker info >/dev/null 2>&1; then build=local; else build=remote; fi
fi
case $build in
  local)
    say "building $tag here"
    run docker build -f "$repo/deploy/Dockerfile" -t "$tag" "${build_args[@]}" "$repo"
    say "sending the image to $host (docker save | docker load)"
    if ((dry)); then echo "    [dry run] docker save $tag | gzip -1 | ssh $host 'gunzip | docker load'"
    else docker save "$tag" | gzip -1 | remote 'gunzip | docker load'; fi
    run remote docker tag "$tag" forge:latest ;;
  remote)
    say "building $tag with $host's Docker (over SSH)"
    run env DOCKER_HOST="ssh://$host" docker build -f "$repo/deploy/Dockerfile" -t "$tag" -t forge:latest \
      "${build_args[@]}" "$repo" ;;
  none)
    remote "docker image inspect $(q "$tag") >/dev/null 2>&1" || die "$host has no image $tag (use --build)" ;;
esac

say "installing into $host:$dir"
run remote "mkdir -p $(q "$dir")/data $(q "$dir")/config/secrets && chmod 700 $(q "$dir")/config/secrets"
if ((dry)); then echo "    [dry run] copy deploy/compose.yaml and write .env (FORGE_IMAGE=$tag)"
else
  remote "cat > $(q "$dir")/compose.yaml" < "$repo/deploy/compose.yaml"
fi
# .env: set the keys this script owns, keep every other line (ports, limits, profiles)
env_set() {
  if ((dry)); then echo "    [dry run] .env: $1=$2"; return; fi
  remote "f=$(q "$dir")/.env; touch \"\$f\"; grep -v '^$1=' \"\$f\" > \"\$f.new\" || true; \
    printf '%s=%s\n' $(q "$1") $(q "$2") >> \"\$f.new\"; mv \"\$f.new\" \"\$f\""
}
env_set FORGE_IMAGE "$tag"
if [[ -n $klipper ]]; then
  env_set COMPOSE_PROFILES "klipper$( ((mainsail)) && echo ,mainsail)$( ((spoolman)) && echo ,spoolman)"
  say "klipper: forge.cfg, moonraker.conf and printer.cfg ($klipper) -> klipper/"
  if ((dry)); then echo "    [dry run] copy deploy/klipper files"
  else
    kd=$(q "$dir")/klipper
    remote "mkdir -p $kd"
    # a running Klipper/Moonraker reads its config only when it starts: restart what changes
    remote "cat $kd/forge.cfg 2>/dev/null" | cmp -s - "$repo/deploy/klipper/config/forge.cfg" \
      || restart+=(klipper)
    remote "cat > $kd/forge.cfg" < "$repo/deploy/klipper/config/forge.cfg"
    remote "cat $kd/mainsail-moonraker.conf 2>/dev/null" \
      | cmp -s - "$repo/deploy/klipper/config/mainsail-moonraker.conf" || restart+=(mainsail)
    remote "cat > $kd/mainsail-moonraker.conf" < "$repo/deploy/klipper/config/mainsail-moonraker.conf"
    remote "test -f $kd/moonraker.conf || cat > $kd/moonraker.conf" < "$repo/deploy/klipper/config/moonraker.conf"
    if ((spoolman)) && ! remote "grep -q '^\\[spoolman\\]' $kd/moonraker.conf"; then
      remote "cat >> $kd/moonraker.conf" < "$repo/deploy/klipper/config/moonraker-spoolman.conf"
      restart+=(moonraker)
    fi
    if remote "test -f $kd/printer.cfg"; then say "klipper/printer.cfg kept (it holds your calibration)"
    else remote "cat > $kd/printer.cfg" < "$repo/deploy/klipper/printers/$klipper.cfg"; fi
  fi
fi
if [[ -n $config ]]; then
  say "config: $config -> config/forge.yaml"
  if ((dry)); then echo "    [dry run] copy $config"
  else remote "cat > $(q "$dir")/config/forge.yaml.new && mv $(q "$dir")/config/forge.yaml.new $(q "$dir")/config/forge.yaml" < "$config"; fi
elif ! remote "test -f $(q "$dir")/config/forge.yaml"; then
  say "no config given and none there: starting from forge.example.yaml (edit $dir/config/forge.yaml)"
  ((dry)) || remote "cat > $(q "$dir")/config/forge.yaml" < "$repo/forge.example.yaml"
fi
for s in "${secrets[@]}"; do
  file=${s%%:*}; name=${s#*:}; [[ $s == *:* ]] || name=$(basename "$file")
  say "secret: $name (contents not shown)"
  ((dry)) || remote "umask 077 && cat > $(q "$dir")/config/secrets/$(q "$name").new && mv $(q "$dir")/config/secrets/$(q "$name").new $(q "$dir")/config/secrets/$(q "$name")" < "$file"
done

((start)) || { say "installed (not started): cd $dir && docker compose up -d"; exit 0; }
say "starting"
run remote "cd $(q "$dir") && docker compose up -d --remove-orphans"
for svc in "${restart[@]}"; do
  remote "docker inspect -f '{{.State.Running}}' forge-$svc 2>/dev/null | grep -q true" || continue
  say "restarting $svc (its config changed)"
  run remote "cd $(q "$dir") && docker compose restart $svc"
done
((dry)) && exit 0
for _ in $(seq 60); do
  status=$(remote 'docker inspect -f "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}" forge' 2>/dev/null || echo missing)
  [[ $status == healthy ]] && break
  [[ $status == exited || $status == dead ]] && break
  sleep 3
done
remote "cd $(q "$dir") && docker compose ps"
if [[ $status != healthy ]]; then
  remote 'docker logs --tail 40 forge' 2>&1 || true
  die "forge is $status on $host"
fi
port=$(remote "sed -n 's/^FORGE_PORT=//p' $(q "$dir")/.env" || true)
say "Forge $tag is up: http://$host:${port:-8484}/ (health: /api/health)"
