#!/usr/bin/env bash
# ci_publish_firmware.sh -- stage one device's freshly-built firmware and push
# it to the download/firmware tree on the static host.
#
# This is the CI counterpart of ownerutils/deploy_*_firmware. It assumes the
# four per-version bins already exist under the device's bin/ dir
# (devices/os4_<device>/bin/, or devices/byh_omni/bin/ for omni -- produced by
# build_receiver.sh / build_dongle.sh / build_omni.sh in an earlier workflow
# step). It:
#
#   1. Stages firmware/<device>/{the 4 bins, latest.json} plus an aggregate
#      firmware/manifest.json, under a tree rooted at the download/ folder.
#   2. Fetches the currently-published manifest.json over public HTTPS and merges
#      this device into it (so the *other* devices' entries survive) -- nothing is
#      read back over SSH, which lets the deploy key stay write-only.
#   3. Hands the staged tree to scoped_download_rsync.sh, which uploads it.
#
# SCOPING: the deploy key on the host is locked, via an authorized_keys forced
# command, to `rrsync -wo <.../download>` -- it can only *upload* into the
# download folder and nowhere else on the box. The staging tree's top-level
# `firmware/` dir lands at download/firmware/. We never delete, so old versions
# and the sibling device's files survive. See ownerutils/FIRMWARE_RELEASE.md.
#
# Required env:
#   DEVICE              receiver | dongle | omni
#   VERSION             FW_VERSION just built (e.g. 26)
#   REMOTE_HOST         static host (scratchy)
#   REMOTE_USER         ssh user that owns the scoped key
# Optional env:
#   DOWNLOAD_BASE_URL   default https://backyard-hero.com/download/firmware
#   REMOTE_PORT         default 22
#   REMOTE_SSH_KEY      default $HOME/.ssh/id_ed25519
#   DRY_RUN             1 to rsync --dry-run (no changes pushed)
#   OMNI_NRF24_LINE     omni only, fallback: an already-published version that
#                       still drives the nRF24 (byh_omni_v<N>.bin). Used for
#                       latest.json's by_radio.nrf24 only when no dual-radio
#                       image (byh_omni_v<VERSION>-dual.bin, build_omni.sh
#                       --dual) was built. With neither, the publish fails
#                       rather than point nRF24 omnis at a missing file.
set -euo pipefail

DEVICE="${DEVICE:?set DEVICE=receiver|dongle|omni}"
VERSION="${VERSION:?set VERSION}"
DOWNLOAD_BASE_URL="${DOWNLOAD_BASE_URL:-https://backyard-hero.com/download/firmware}"

err()  { echo "[ci_publish] ERROR: $*" >&2; exit 1; }
info() { echo "[ci_publish] $*"; }

case "${DEVICE}" in
  receiver) prefix="os4_receiver"; sketch_dir="os4_receiver" ;;
  dongle)   prefix="os4_dongle";   sketch_dir="os4_dongle" ;;
  omni)     prefix="byh_omni";     sketch_dir="byh_omni" ;;
  *) err "DEVICE must be receiver|dongle|omni, got '${DEVICE}'" ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
BIN_DIR="${REPO_ROOT}/devices/${sketch_dir}/bin"
RSYNC_HELPER="${REPO_ROOT}/.github/scripts/scoped_download_rsync.sh"
base="${DOWNLOAD_BASE_URL%/}"
link="${base}/${DEVICE}/${prefix}_v${VERSION}.bin"

# ---- stage (tree rooted at the download/ folder) -------------------------
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
pub="${work}/pub"
fwdir="${pub}/firmware/${DEVICE}"
mkdir -p "${fwdir}"

for suffix in .bin .bootloader.bin .partitions.bin .boot_app0.bin; do
  f="${BIN_DIR}/${prefix}_v${VERSION}${suffix}"
  [[ -f "${f}" ]] || err "missing built artifact: ${f} (did the build step run?)"
  cp "${f}" "${fwdir}/"
done

# Per-device latest.json -- the contract the app reads (matches write_latest_manifest).
if [[ "${DEVICE}" == "omni" ]]; then
  # byh_omni v45+: say which radios this image drives (from the build's
  # app-descriptor string, devices/byh_omni/omni_build.h) and, per radio, the
  # newest image for it. Older hosts read only version / link.
  # grep the image itself (no pipe: under pipefail, `strings | grep -q`
  # can fail on strings' SIGPIPE even when it matched).
  radios="sx1280"
  if grep -aqF "byh-omni ${VERSION} nrf24,sx1280" "${BIN_DIR}/${prefix}_v${VERSION}.bin"; then
    radios="nrf24,sx1280"
  fi
  # nRF24 omnis: this version's dual-radio image when it was built (publish
  # it next to the default one), else an older published version named in
  # OMNI_NRF24_LINE.
  nrf_line="${VERSION}"
  nrf_link="${link}"
  top_link="${link}"
  top_radios="${radios}"
  if [[ "${radios}" != *nrf24* ]]; then
    if [[ -f "${BIN_DIR}/${prefix}_v${VERSION}-dual.bin" ]]; then
      for suffix in .bin .bootloader.bin .partitions.bin .boot_app0.bin; do
        f="${BIN_DIR}/${prefix}_v${VERSION}-dual${suffix}"
        [[ -f "${f}" ]] || err "missing dual-radio artifact: ${f}"
        cp "${f}" "${fwdir}/"
      done
      nrf_link="${base}/${DEVICE}/${prefix}_v${VERSION}-dual.bin"
      # The top-level link (all that hosts before v45 read, and what they
      # flash onto boards that don't report a radio) is the dual image: it
      # runs on either radio. SX1280 boards get the SX-only one by_radio.
      top_link="${nrf_link}"
      top_radios="nrf24,sx1280"
    elif [[ -n "${OMNI_NRF24_LINE:-}" ]]; then
      nrf_line="${OMNI_NRF24_LINE}"
      nrf_link="${base}/${DEVICE}/${prefix}_v${nrf_line}.bin"
      curl -fsSI "${nrf_link}" >/dev/null \
        || err "OMNI_NRF24_LINE=${nrf_line}: ${nrf_link} is not published"
    else
      err "SX1280-only omni image and no ${prefix}_v${VERSION}-dual.bin: run build_omni.sh --dual or set OMNI_NRF24_LINE"
    fi
  fi
  python3 - "${VERSION}" "${link}" "${radios}" "${nrf_line}" \
      "${nrf_link}" "${top_link}" "${top_radios}" > "${fwdir}/latest.json" <<'PY'
import json, sys
version, link, radios, nrf_line, nrf_link, top_link, top_radios = sys.argv[1:8]
this = {"version": version, "link": link}
by_radio = {r: this for r in radios.split(",")}
if "nrf24" not in by_radio:
    by_radio["nrf24"] = {"version": nrf_line, "link": nrf_link}
top = {"version": version, "link": top_link, "radios": top_radios.split(",")}
print(json.dumps({**top, "by_radio": by_radio}, indent=4))
PY
  info "omni radios: ${radios}; nRF24 line: v$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["by_radio"]["nrf24"]["version"])' "${fwdir}/latest.json")"
else
cat > "${fwdir}/latest.json" <<JSON
{
    "version": "${VERSION}",
    "link": "${link}"
}
JSON
fi

# Aggregate manifest.json kept in the firmware root. Merge into whatever is
# currently published so we don't clobber the sibling device.
curl -fsS "${base}/manifest.json" -o "${work}/current.json" 2>/dev/null \
  || echo '{}' > "${work}/current.json"

# The omni entry points at the same image as latest.json's top-level link.
python3 - "${DEVICE}" "${VERSION}" "${top_link:-${link}}" \
  "${work}/current.json" "${pub}/firmware/manifest.json" <<'PY'
import json
import sys
from datetime import datetime, timezone

device, version, link, src, dst = sys.argv[1:6]
try:
    with open(src) as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        data = {}
except Exception:
    data = {}

data[device] = {
    "version": int(version),
    "link": link,
    "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}

with open(dst, "w") as fh:
    json.dump(data, fh, indent=4, sort_keys=True)
    fh.write("\n")
PY

info "staged tree:"
find "${pub}" -type f | sed "s|${pub}|  download|"

# ---- publish (scoped rsync into the download/ root) ----------------------
[[ -x "${RSYNC_HELPER}" ]] || err "rsync helper not found/executable: ${RSYNC_HELPER}"
info "publishing ${DEVICE} v${VERSION}"
"${RSYNC_HELPER}" "${pub}"
