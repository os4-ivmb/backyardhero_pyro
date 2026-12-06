#!/usr/bin/env bash
# build_omni.sh -- compile byh_omni.ino and stash versioned binaries
# into devices/byh_omni/bin/.
#
# Outputs (per FW_VERSION):
#   byh_omni_v<N>.bin                -- the app partition (~340 KB).
#                                       Flashed at 0x10000 for routine
#                                       firmware updates.
#   byh_omni_v<N>.bootloader.bin     -- chip bootloader. Flashed at 0x1000
#                                       for first-time / recovery flashes.
#   byh_omni_v<N>.partitions.bin     -- partition table. Flashed at 0x8000
#                                       for first-time / recovery flashes.
#   byh_omni_v<N>.boot_app0.bin      -- OTA "next-app" pointer. Flashed
#                                       at 0xe000 on EVERY flash (default
#                                       and --full) so the chip always
#                                       boots app0 -- otherwise an
#                                       app-only flash following an OTA
#                                       would silently keep booting the
#                                       OTA'd image in app1. Static,
#                                       copied from the arduino-esp32
#                                       install -- byte-identical across
#                                       FW_VERSIONs.
#
# This is exactly the file set the Arduino IDE flashes -- the default
# ESP32-S2 partition table puts NVS at 0x9000-0xdfff, sandwiched between
# the partition table (0x8000-0x8fff) and boot_app0 (0xe000-0xffff), so
# flashing only these four regions naturally preserves NVS (and therefore
# the omni's NODE_ID / RECEIVER_IDENT) on every flash.
#
# Symlinks:
#   bin/latest.bin             -> newest byh_omni_v<N>.bin
#   bin/latest.bootloader.bin  -> newest byh_omni_v<N>.bootloader.bin
#   bin/latest.partitions.bin  -> newest byh_omni_v<N>.partitions.bin
#   bin/latest.boot_app0.bin   -> newest byh_omni_v<N>.boot_app0.bin
#
# FW_VERSION is read directly from `#define FW_VERSION` in
# devices/byh_omni/omni_version.h (shared with ver.c, which stamps it and the
# supported radios into the app descriptor). Re-running at the same FW_VERSION
# overwrites the existing bins (with a warning) -- bump FW_VERSION in the
# sketch to produce new artifacts alongside the old ones.
#
# Radios (byh_omni v45+): the default build is the SX1280-only image
# ("byh-omni <N> sx1280" in the app descriptor). --dual builds the image that
# also drives the nRF24 (-DOMNI_FW_NRF24=1, devices/byh_omni/omni_build.h) as
# byh_omni_v<N>-dual.* and leaves the latest.* symlinks alone. The release
# workflow builds both and publishes the dual image for nRF24 omnis.
#
# Size gate: the build fails if the app image exceeds OMNI_APP_MAX_PCT
# (default 90) percent of the 1.25 MB OTA app slot, so an image that would
# leave no room to grow is caught before it ships.
#
# Requires: arduino-cli + the ESP32 core + libraries RF24, Adafruit
# NeoPixel, ArduinoJson and RadioLib 7.8.1 (SX1280, omni v11). Sketch-level
# build_opt.h trims RadioLib to the SX128x driver. arduino-cli reuses your existing
# ~/Library/Arduino15 install for the core, so no extra setup is needed
# on a machine that already builds via the Arduino IDE.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKETCH_DIR="$(cd "${SCRIPT_DIR}/../byh_omni" && pwd)"
SKETCH_INO="${SKETCH_DIR}/byh_omni.ino"
VERSION_H="${SKETCH_DIR}/omni_version.h"
RADIOLIB_VERSION="7.8.1"
# The default ESP32-S2 4 MB partition table gives each OTA slot 0x140000.
APP_SLOT_BYTES=1310720
OMNI_APP_MAX_PCT="${OMNI_APP_MAX_PCT:-90}"
BIN_DIR="${SKETCH_DIR}/bin"
BUILD_DIR="${SKETCH_DIR}/.build"

FQBN="esp32:esp32:lolin_s2_mini:CDCOnBoot=default,MSCOnBoot=default,DFUOnBoot=default,PartitionScheme=default,DebugLevel=none,EraseFlash=none"

err()  { echo "[build_omni] ERROR: $*" >&2; exit 1; }
info() { echo "[build_omni] $*"; }

resolve_arduino_data_dir() {
  # Where arduino-cli stores cores/tools. We need it to find boot_app0.bin
  # under packages/esp32/hardware/esp32/<ver>/tools/partitions/. Ask
  # arduino-cli first (works on macOS, Linux, and CI runners regardless of
  # the default location), then fall back to the per-OS default.
  local from_cli
  from_cli="$(arduino-cli config dump --format json 2>/dev/null \
    | python3 -c "import json, sys
try:
    print(json.load(sys.stdin).get('directories', {}).get('data', ''))
except Exception:
    pass" 2>/dev/null || true)"
  if [[ -n "${from_cli}" && -d "${from_cli}" ]]; then
    echo "${from_cli}"
    return
  fi
  case "$(uname -s)" in
    Darwin) echo "${HOME}/Library/Arduino15" ;;
    *)      echo "${HOME}/.arduino15" ;;
  esac
}

[[ -f "${SKETCH_INO}" ]] || err "sketch not found: ${SKETCH_INO}"

if ! command -v arduino-cli >/dev/null 2>&1; then
  cat >&2 <<EOF
[build_omni] ERROR: arduino-cli not found.

Install it with:
    brew install arduino-cli

It will reuse your existing Arduino IDE install (~/Library/Arduino15)
for the ESP32 core, so no extra setup is required.
EOF
  exit 1
fi

FW_VERSION="$(awk '/^#define[[:space:]]+FW_VERSION[[:space:]]+/ { print $3; exit }' "${VERSION_H}")"
[[ -n "${FW_VERSION}" ]] || err "couldn't parse FW_VERSION from ${VERSION_H}"
info "FW_VERSION = ${FW_VERSION}"

if ! arduino-cli core list 2>/dev/null | awk 'NR>1 {print $1}' | grep -qx "esp32:esp32"; then
  cat >&2 <<EOF
[build_omni] ERROR: arduino-cli can't see the esp32:esp32 core.

If you build via the Arduino IDE today, run:
    arduino-cli config init --overwrite
    arduino-cli config set directories.data ~/Library/Arduino15
    arduino-cli config set board_manager.additional_urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
    arduino-cli core update-index
    arduino-cli core install esp32:esp32

(The first three lines only need to be run once.)
EOF
  exit 1
fi

# RadioLib drives the SX1280 on omni v11. omni_sx.cpp relies on SX128x
# details that change between releases, so insist on the tested version.
installed_radiolib="$(arduino-cli lib list 2>/dev/null | awk '$1 == "RadioLib" { print $2; exit }')"
if [[ "${installed_radiolib}" != "${RADIOLIB_VERSION}" ]]; then
  err "RadioLib ${RADIOLIB_VERSION} required (found '${installed_radiolib:-none}'). Run:
    arduino-cli lib install \"RadioLib@${RADIOLIB_VERSION}\""
fi

# arduino-esp32 ships boot_app0.bin in its tools/partitions/ folder. We copy
# it next to the rest of the per-version bins so flash_omni.py doesn't have
# to dig through the arduino data dir at flash time. The data dir differs by
# platform (macOS ~/Library/Arduino15, Linux/CI ~/.arduino15), so resolve it
# via arduino-cli instead of hardcoding.
ARDUINO_ESP32_PARTITIONS_GLOB="$(resolve_arduino_data_dir)/packages/esp32/hardware/esp32/*/tools/partitions"

# Find the freshest boot_app0.bin from the installed arduino-esp32 core.
# shellcheck disable=SC2086
BOOT_APP0_SRC="$(ls -t ${ARDUINO_ESP32_PARTITIONS_GLOB}/boot_app0.bin 2>/dev/null | head -1)"
[[ -n "${BOOT_APP0_SRC}" && -f "${BOOT_APP0_SRC}" ]] || \
  err "couldn't find boot_app0.bin under ${ARDUINO_ESP32_PARTITIONS_GLOB}/"

DUAL=0
for arg in "$@"; do
  case "${arg}" in
    --dual) DUAL=1 ;;
    *) err "unknown option '${arg}' (only --dual)" ;;
  esac
done
SUFFIX=""
EXTRA_PROPS=()
if (( DUAL )); then
  SUFFIX="-dual"
  BUILD_DIR="${BUILD_DIR}-dual"
  EXTRA_PROPS=(--build-property "compiler.cpp.extra_flags=-DOMNI_FW_NRF24=1"
               --build-property "compiler.c.extra_flags=-DOMNI_FW_NRF24=1")
  info "building the dual-radio (nRF24 + SX1280) image"
fi

mkdir -p "${BIN_DIR}" "${BUILD_DIR}"

OUT_APP="${BIN_DIR}/byh_omni_v${FW_VERSION}${SUFFIX}.bin"
OUT_BL="${BIN_DIR}/byh_omni_v${FW_VERSION}${SUFFIX}.bootloader.bin"
OUT_PT="${BIN_DIR}/byh_omni_v${FW_VERSION}${SUFFIX}.partitions.bin"
OUT_BA="${BIN_DIR}/byh_omni_v${FW_VERSION}${SUFFIX}.boot_app0.bin"
for f in "${OUT_APP}" "${OUT_BL}" "${OUT_PT}" "${OUT_BA}"; do
  if [[ -f "${f}" ]]; then
    info "WARNING: ${f##*/} already exists -- overwriting (bump FW_VERSION to keep both)."
  fi
done

info "compiling ${SKETCH_DIR##*/}..."
arduino-cli compile \
  --fqbn "${FQBN}" \
  --build-path "${BUILD_DIR}" \
  --warnings none \
  ${EXTRA_PROPS[@]+"${EXTRA_PROPS[@]}"} \
  "${SKETCH_DIR}"

APP_SRC="${BUILD_DIR}/byh_omni.ino.bin"
BL_SRC="${BUILD_DIR}/byh_omni.ino.bootloader.bin"
PT_SRC="${BUILD_DIR}/byh_omni.ino.partitions.bin"
[[ -f "${APP_SRC}" ]] || err "expected app binary not produced: ${APP_SRC}"
[[ -f "${BL_SRC}" ]]  || err "expected bootloader binary not produced: ${BL_SRC}"
[[ -f "${PT_SRC}" ]]  || err "expected partitions binary not produced: ${PT_SRC}"

# Size gate, before anything is copied into bin/.
app_bytes="$(stat -f%z "${APP_SRC}" 2>/dev/null || stat -c%s "${APP_SRC}")"
app_pct=$(( app_bytes * 100 / APP_SLOT_BYTES ))
info "app image ${app_bytes} B = ${app_pct}% of the ${APP_SLOT_BYTES} B OTA slot (limit ${OMNI_APP_MAX_PCT}%)"
if (( app_bytes * 100 > APP_SLOT_BYTES * OMNI_APP_MAX_PCT )); then
  err "app image is over ${OMNI_APP_MAX_PCT}% of the OTA slot; trim it (or raise OMNI_APP_MAX_PCT knowingly)"
fi

cp "${APP_SRC}"      "${OUT_APP}"
cp "${BL_SRC}"       "${OUT_BL}"
cp "${PT_SRC}"       "${OUT_PT}"
cp "${BOOT_APP0_SRC}" "${OUT_BA}"

# Clean up the superseded merged.bin layout from earlier iterations of
# this script so old artifacts don't confuse the flash helper.
rm -f "${BIN_DIR}/byh_omni_v${FW_VERSION}_full.bin" \
      "${BIN_DIR}/latest_full.bin"

if (( ! DUAL )); then
  ln -sfn "$(basename "${OUT_APP}")" "${BIN_DIR}/latest.bin"
  ln -sfn "$(basename "${OUT_BL}")"  "${BIN_DIR}/latest.bootloader.bin"
  ln -sfn "$(basename "${OUT_PT}")"  "${BIN_DIR}/latest.partitions.bin"
  ln -sfn "$(basename "${OUT_BA}")"  "${BIN_DIR}/latest.boot_app0.bin"
fi

bytes() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1"; }
info "wrote ${OUT_APP##*/} ($(( $(bytes "${OUT_APP}") / 1024 )) KB, app)"
info "wrote ${OUT_BL##*/}  ($(( $(bytes "${OUT_BL}") / 1024 )) KB, bootloader)"
info "wrote ${OUT_PT##*/}  ($(( $(bytes "${OUT_PT}") )) B, partition table)"
info "wrote ${OUT_BA##*/}  ($(( $(bytes "${OUT_BA}") )) B, boot_app0)"
info "done."
