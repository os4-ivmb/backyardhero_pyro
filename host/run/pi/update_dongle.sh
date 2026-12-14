#!/usr/bin/env bash
# Update a dedicated base from the signed release. Use --from-source for development.
# Download and validate before pausing the host. Restore the previous service state on exit.
#   --from-source      Build with the pinned local toolchain.
#   --no-pull          Skip the git pull (use whatever's checked out now).
#   --no-service       Don't stop/start byh-host (use if you've already
#                      stopped it, or aren't running it as a service).
#   --full             First-time / recovery flash (bootloader +
#                      partitions + boot_app0 + app). Use for a brand-
#                      new dongle. Routine updates don't need this.
#   --port PATH        Force a specific serial port (otherwise we use
#                      /dev/byh_dongle when present, or auto-detect).
#   --branch BRANCH    git pull this branch instead of the current one.
#   -y, --yes          Non-interactive: never prompt for port/branch.
#   -h, --help         Show this.
#
# Exit codes:
#   0   success
#   1   anything else (logs explain)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# host/run/pi/update_dongle.sh -> host/run -> host -> <repo root>
REPO_DIR="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
BUILD_SCRIPT="${REPO_DIR}/devices/utils/build_dongle.sh"
FLASH_SCRIPT="${REPO_DIR}/devices/utils/flash_dongle.py"

SERVICE_NAME="byh-host.service"

DO_PULL=1
SOURCE=0
DO_SERVICE=1
DO_FULL=0
ASSUME_YES=0
PORT=""
BRANCH=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-source) SOURCE=1; shift ;;
    --no-pull)    SOURCE=1; DO_PULL=0; shift ;;
    --no-service) DO_SERVICE=0; shift ;;
    --full)       DO_FULL=1; shift ;;
    --port)       PORT="$2"; shift 2 ;;
    --branch)     SOURCE=1; BRANCH="$2"; shift 2 ;;
    -y|--yes)     ASSUME_YES=1; shift ;;
    -h|--help)    sed -n '2,/^$/p' "$0"; exit 0 ;;
    *)            echo "[update_dongle] unknown arg: $1" >&2; exit 1 ;;
  esac
done

log()  { printf "\033[1;36m[update_dongle]\033[0m %s\n" "$*"; }
warn() { printf "\033[1;33m[update_dongle] WARN:\033[0m %s\n" "$*" >&2; }
err()  { printf "\033[1;31m[update_dongle] ERROR:\033[0m %s\n" "$*" >&2; }
die()  { err "$*"; exit 1; }
git_repo() { git -c safe.directory="${REPO_DIR}" "$@"; }

ensure_git_safe_directory() {
  if git config --global --get-all safe.directory 2>/dev/null | grep -Fxq "${REPO_DIR}"; then
    return
  fi
  git config --global --add safe.directory "${REPO_DIR}" 2>/dev/null \
    || warn "couldn't add Git safe.directory for ${REPO_DIR}; continuing with per-command override"
}

section() { printf "\n\033[1;35m==[ %s ]==\033[0m\n" "$*"; }

[[ -x "${BUILD_SCRIPT}" ]] || die "build script not found / not executable: ${BUILD_SCRIPT}"
[[ -x "${FLASH_SCRIPT}" ]] || die "flash script not found / not executable: ${FLASH_SCRIPT}"

# We need root for the service stop/start. The build + flash steps work
# fine as the invoking user as long as they're in the dialout group
# (which install_pi.sh sets up automatically).
SUDO=""
if [[ "${DO_SERVICE}" -eq 1 ]] && [[ "$(id -u)" -ne 0 ]]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    die "sudo required to manage the host service"
  fi
fi

# Confirmation prompt before we start ripping things up.
if [[ "$SOURCE" == 0 ]]; then DO_PULL=0; fi
if [[ "${ASSUME_YES}" -ne 1 ]]; then
  echo ""
  log "About to:"
  if [[ "${DO_SERVICE}" -eq 1 ]]; then
    log "  - stop ${SERVICE_NAME}"
  fi
  if [[ "${DO_PULL}" -eq 1 ]]; then
    log "  - git pull in ${REPO_DIR}${BRANCH:+ (branch ${BRANCH})}"
  fi
  if [[ "$SOURCE" == 1 ]]; then log "  - build from source"; else log "  - verify signed dongle release"; fi
  if [[ "${DO_FULL}" -eq 1 ]]; then
    log "  - FULL flash to dongle (bootloader + partitions + app)"
  else
    log "  - app-only flash to dongle"
  fi
  if [[ "${DO_SERVICE}" -eq 1 ]]; then
    log "  - restart ${SERVICE_NAME}"
  fi
  read -r -p "Continue? [Y/n] " ans
  case "${ans}" in
    ""|y|Y|yes|YES) : ;;
    *) die "aborted by user" ;;
  esac
fi

# ---------------------------------------------------------------------------
if [[ "${DO_PULL}" -eq 1 ]]; then
  section "Pulling latest from git"
  cd "${REPO_DIR}"
  ensure_git_safe_directory
  if [[ -n "${BRANCH}" ]]; then
    git_repo fetch --depth 1 origin "${BRANCH}" || die "git fetch failed"
    git_repo checkout "${BRANCH}" || die "git checkout ${BRANCH} failed"
  fi
  # Tolerate dirty working tree but warn about it -- the most common
  # cause is the operator hand-editing the dongle .ino, which we should
  # NOT silently revert. `pull --ff-only` will refuse a merge.
  if [[ -n "$(git_repo status --porcelain)" ]]; then
    warn "working tree has local changes; git pull --ff-only may fail."
  fi
  GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/true \
    git_repo pull --ff-only || die "git pull failed (use --no-pull to skip)"
fi

# ---------------------------------------------------------------------------
WAS_RUNNING=0
STAGE="$(mktemp -d)"
restore() {
  local rc=$?
  if [[ "$WAS_RUNNING" == 1 ]]; then
    ${SUDO} systemctl start "$SERVICE_NAME" || { err "could not restore $SERVICE_NAME"; rc=1; }
  fi
  rm -rf -- "$STAGE"
  exit "$rc"
}
trap restore EXIT
if [[ "$SOURCE" == 1 ]]; then
  "$BUILD_SCRIPT"
  APP="$(python3 -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).resolve(strict=True))' "$REPO_DIR/devices/os4_dongle/bin/latest.bin")"
else
  APP="$(python3 "$REPO_DIR/devices/utils/release.py" dongle --dest "$STAGE")"
fi
[[ -s "$APP" ]] || die "no app image"
# Bootstrap the CLI dependencies while the service is still available.
"$FLASH_SCRIPT" --help >/dev/null
if [[ "$DO_SERVICE" == 1 ]]; then
  if ${SUDO} systemctl is-active --quiet "$SERVICE_NAME"; then WAS_RUNNING=1; fi
  ${SUDO} systemctl stop "$SERVICE_NAME" || die "cannot stop $SERVICE_NAME"
fi
FLASH_ARGS=(--bin "$APP")
[[ "$DO_FULL" == 1 ]] && FLASH_ARGS+=(--full)
[[ -n "$PORT" ]] && FLASH_ARGS+=(--port "$PORT")
[[ "$ASSUME_YES" == 1 ]] && FLASH_ARGS+=(--yes)
"$FLASH_SCRIPT" "${FLASH_ARGS[@]}"
