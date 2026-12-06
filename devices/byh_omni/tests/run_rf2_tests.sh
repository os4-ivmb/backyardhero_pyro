#!/usr/bin/env bash
# Builds and runs the RF2 link-layer tests on the host (no hardware).
# Needs a C++17 compiler and OpenSSL 3 (Homebrew: brew install openssl@3).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SK="$(cd "${HERE}/.." && pwd)"
OUT="${TMPDIR:-/tmp}/byh_rf2_tests"
SSL="${OPENSSL_PREFIX:-$(brew --prefix openssl@3 2>/dev/null || echo /usr)}"
c++ -std=c++17 -O1 -Wall -Wextra -I"${SK}" -I"${SSL}/include" \
  "${HERE}/rf2_test.cpp" "${SK}/omni_rf2.cpp" -L"${SSL}/lib" -lcrypto -o "${OUT}"
"${OUT}"
