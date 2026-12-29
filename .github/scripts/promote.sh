#!/usr/bin/env bash
set -euo pipefail
if [[ "${DRY_RUN:-0}" != 1 ]]; then
  [[ "${GITHUB_ACTIONS:-}" == true && "${GITHUB_EVENT_NAME:-}" == push && "${GITHUB_REF_TYPE:-}" == tag ]] ||
    { echo 'Production publication requires a tag workflow' >&2; exit 1; }
  keys="$(mktemp -d)"
  trap 'rm -rf -- "$keys"' EXIT
  export REMOTE_SSH_KEY="$keys/deploy"
  export REMOTE_KNOWN_HOSTS="$keys/known_hosts"
  printf '%s\n' "${DEPLOY_KEY:?}" > "$REMOTE_SSH_KEY"
  chmod 600 "$REMOTE_SSH_KEY"
  printf '%s\n' "${KNOWN_HOSTS:?}" > "$REMOTE_KNOWN_HOSTS"
  unset DEPLOY_KEY KNOWN_HOSTS
fi
node "$(dirname "$0")/${1:-promote.cjs}"
