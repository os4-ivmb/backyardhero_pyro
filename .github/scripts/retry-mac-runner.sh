#!/usr/bin/env bash
# Re-run a release whose macOS job was dropped because GitHub had no Mac
# runner free. GitHub cancels such a job after 15 minutes in the queue, before
# any step runs (https://github.com/actions/runner-images/issues/15291).
#
# Real build failures and manual cancellations are left alone: neither gets
# the "not acquired" annotation.
#
# Env: GH_TOKEN, GITHUB_REPOSITORY, RUN_ID
set -euo pipefail

MAX_ATTEMPTS="${MAX_ATTEMPTS:-12}"
RETRY_DELAY="${RETRY_DELAY:-300}"
POLL_DELAY="${POLL_DELAY:-60}"
run="repos/$GITHUB_REPOSITORY/actions/runs/$RUN_ID"

attempt() { gh api "$run" --jq .run_attempt; }

# These two run as `if` conditions, where `set -e` is off, so API errors need an
# explicit exit or they would read as "no".

# Succeeds if the latest attempt has a macOS job that never got a runner.
mac_job_unassigned() {
  local ids id notes
  ids="$(gh api "$run/jobs?per_page=100" --jq \
    '.jobs[] | select(.conclusion == "cancelled" and (.runner_id // 0) == 0
      and (.labels | any(startswith("macos")))) | .id')" || exit 1
  for id in $ids; do
    notes="$(gh api "repos/$GITHUB_REPOSITORY/check-runs/$id/annotations" --jq '.[].message')" || exit 1
    if [[ "$notes" == *"not acquired by Runner"* ]]; then return 0; fi
  done
  return 1
}

# Publishing refuses to go backwards, so an older release is not worth retrying.
# A newer release candidate (host-X.Y.Z.rc.N) does not replace a release.
superseded() {
  local event workflow tag info newest
  info="$(gh api "$run" --jq '"\(.event) \(.workflow_id) \(.head_branch)"')" || exit 1
  read -r event workflow tag <<< "$info"
  [[ "$event" == push ]] || return 1
  local filter='.workflow_runs'
  if [[ "$tag" != *.rc.* ]]; then
    filter='[.workflow_runs[] | select(.head_branch | contains(".rc.") | not)]'
  fi
  newest="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow/runs?event=push&per_page=100" \
    --jq "$filter | .[0].id")" || exit 1
  [[ "$newest" != "$RUN_ID" ]]
}

# Wait for an attempt newer than $1 to finish. A failed poll is just retried.
wait_for_attempt_after() {
  local state number
  while true; do
    sleep "$POLL_DELAY"
    state="$(gh api "$run" --jq '"\(.status) \(.run_attempt)"')" || continue
    number="${state#* }"
    if [[ "${state% *}" == completed ]] && (( number > $1 )); then return; fi
  done
}

while true; do
  current="$(attempt)"
  if ! mac_job_unassigned; then
    echo "Attempt $current: the macOS job was not dropped for lack of a runner. Nothing to retry."
    exit 0
  fi
  if superseded; then
    echo "::notice::A newer release has started, so run $RUN_ID will not be retried."
    exit 0
  fi
  if (( current >= MAX_ATTEMPTS )); then
    echo "::error::No macOS runner after $current attempts. Re-run the failed jobs by hand later."
    exit 1
  fi
  echo "Attempt $current never got a macOS runner. Retrying in ${RETRY_DELAY}s."
  sleep "$RETRY_DELAY"
  # Someone may have re-run it by hand during the delay.
  if [[ "$(attempt)" == "$current" ]]; then
    gh api -X POST "$run/rerun-failed-jobs" --silent
  fi
  wait_for_attempt_after "$current"
done
