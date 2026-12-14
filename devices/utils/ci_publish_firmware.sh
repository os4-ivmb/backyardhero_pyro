#!/usr/bin/env bash
set -euo pipefail
case "${DEVICE:-}" in receiver|dongle|omni) ;; *) echo 'Unknown firmware product' >&2; exit 1 ;; esac
exec "$(dirname "$0")/../../.github/scripts/promote.sh"
