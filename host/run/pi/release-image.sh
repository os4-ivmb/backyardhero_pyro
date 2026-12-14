# Shared by start.sh and update.sh. Read the pin as data, never as shell input.
PIN_FILE="$SCRIPT_DIR/.release-image"

select_image() {
  if [[ -s "$PIN_FILE" ]]; then
    read -r BYH_IMAGE < "$PIN_FILE" || return 1
    [[ "$BYH_IMAGE" =~ ^os4ivmb/backyardhero@sha256:[0-9a-f]{64}$ ]] || return 1
  fi
  export BYH_IMAGE="${BYH_IMAGE:-os4ivmb/backyardhero:latest}"
}

wait_for_image() {
  local image_id state i
  image_id="$(docker image inspect --format '{{.Id}}' "$BYH_IMAGE")" || return 1
  for ((i=0; i<90; i++)); do
    state="$(docker inspect --format '{{.Image}} {{.State.Health.Status}}' firework-system 2>/dev/null || true)"
    if [[ "$state" == "$image_id healthy" ]]; then
      echo "Confirmed healthy container $image_id"
      return 0
    fi
    sleep 2
  done
  echo "Container failed to become healthy on $BYH_IMAGE. Last status $state" >&2
  return 1
}
