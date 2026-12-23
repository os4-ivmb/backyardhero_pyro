#!/usr/bin/env bash
# Portable show loader and playback tests. No Arduino tools or hardware.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$(mktemp "${TMPDIR:-/tmp}/byh_dmx_engine.XXXXXX")"
trap 'rm -f "$out"' EXIT
"${CXX:-c++}" -std=c++17 -O2 -Wall -Wextra -Werror -I"$here/.." \
  "$here/dmx_engine_test.cpp" "$here/../omni_dmx_engine.cpp" -lz -o "$out"
"$out"
