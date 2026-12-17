#!/usr/bin/env bash
# Build Klipper firmware for a printer's mainboard, in Docker (nothing to install on the host).
#
#   deploy/klipper/firmware.sh <board> [out-dir]
#   deploy/klipper/firmware.sh --list
#
# <board> is a preset in deploy/klipper/boards/<board>.config (the board's chip, bootloader offset,
# USB), or a path to a full Klipper .config. out-dir (default ./klipper-firmware) receives:
#   firmware.bin    copy to the root of a microSD card, put it in the board's slot, power on
#   klipper.dict    the firmware's data dictionary (offline checks: deploy/klipper/check.sh)
#   build.config    the complete Klipper build configuration that was used
#
# The Klipper version is the one the bundled stack runs (KLIPPER_TAG, default below): firmware and
# host must match, or Klipper refuses to start ("MCU Protocol error").
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
tag=${KLIPPER_TAG:-v0.14.0}
image=${KLIPPER_TOOLS_IMAGE:-mkuf/klipper:$tag-tools}

die() { echo "firmware: $*" >&2; exit 1; }

if [[ ${1:-} == --list || -z ${1:-} ]]; then
  echo "boards (deploy/klipper/boards):"
  for f in "$here"/boards/*.config; do
    printf '  %-22s %s\n' "$(basename "$f" .config)" "$(sed -n '1s/^# //p' "$f")"
  done
  [[ -n ${1:-} ]] && exit 0
  die "usage: $0 <board> [out-dir]"
fi

board=$1
out=${2:-klipper-firmware}
if [[ -f $board ]]; then preset=$(cd "$(dirname "$board")" && pwd)/$(basename "$board")
else preset=$here/boards/$board.config; fi
[[ -f $preset ]] || die "no board preset '$board' (see $0 --list)"
command -v docker >/dev/null || die "needs Docker"
mkdir -p "$out"
out=$(cd "$out" && pwd)

echo "==> building Klipper $tag for $(basename "$preset" .config) ($image)"
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$preset:/preset.config:ro" -v "$out:/out" \
  --entrypoint bash "$image" -euo pipefail -c '
    work=$(mktemp -d); cp -a /opt/klipper/. "$work/"; cd "$work"
    rm -rf out .config
    cp /preset.config .config
    make olddefconfig >/dev/null
    # olddefconfig silently drops symbols it does not know: every preset line must have survived.
    missing=0
    while IFS= read -r line; do
      case $line in CONFIG_*=*) grep -qxF "$line" .config || { echo "not applied: $line" >&2; missing=1; } ;; esac
    done < /preset.config
    [ "$missing" = 0 ] || { echo "the preset does not match this Klipper version" >&2; exit 1; }
    make -j"$(nproc)" >/tmp/build.log 2>&1 || { tail -40 /tmp/build.log >&2; exit 1; }
    cp out/klipper.bin /out/firmware.bin
    cp out/klipper.dict /out/klipper.dict
    grep "^CONFIG_" .config > /out/build.config
    printf "    %s, %s bytes\n" "$(sed -n "s/^CONFIG_MCU=\"\(.*\)\"/\1/p" .config)" "$(stat -c %s out/klipper.bin)"
  '
echo "==> $out/firmware.bin"
echo "    Copy it to the root of a FAT32 microSD card, put the card in the mainboard's slot and power"
echo "    the printer on; the bootloader flashes it and renames it FIRMWARE.CUR. Then:"
echo "    ls /dev/serial/by-id/   (usb-Klipper_...) -> [mcu] serial in printer.cfg"
