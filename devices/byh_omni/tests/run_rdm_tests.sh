#!/usr/bin/env bash
# Run simulated RDM lights on a computer. No Arduino libraries or hardware.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$(mktemp "${TMPDIR:-/tmp}/byh_rdm_tests.XXXXXX")"
trap 'rm -f "$OUT"' EXIT
"${CXX:-c++}" -std=c++17 -O1 -Wall -Wextra -Werror -I"${HERE}/.." \
  "${HERE}/rdm_test.cpp" "${HERE}/../omni_rdm.cpp" -o "$OUT"
"$OUT"
