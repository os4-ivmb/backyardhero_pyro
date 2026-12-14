#!/usr/bin/env bash
set -euo pipefail
export DEVICE=desktop
exec "$(dirname "$0")/promote.sh"
