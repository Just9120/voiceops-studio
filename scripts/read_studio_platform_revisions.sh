#!/usr/bin/env bash
set -euo pipefail

# Execute under the existing Studio deployment identity. Return only revisions
# from the running containers in the allowlisted Compose project.
docker_local() {
  docker --host unix:///var/run/docker.sock "$@"
}

running_id() {
  docker_local ps -q --no-trunc \
    --filter label=com.docker.compose.project=elevenlabs-studio-platform \
    --filter "label=com.docker.compose.service=studio-$1"
}

observe() {
  docker_local inspect --format '{{.Id}} {{.Image}} {{.State.StartedAt}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$1"
}

read_revision() {
  local component="$1" id before after revision
  id="$(running_id "$component")" || return 1
  [[ "$id" =~ ^[0-9a-f]{64}$ ]] || return 1
  before="$(observe "$id")" || return 1
  [[ "$before" == *" healthy" ]] || return 1
  case "$component" in
    web)
      revision="$(docker_local exec "$id" cat /usr/share/nginx/html/build-meta.json |
        python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["component"] == "web"; print(d["commit_sha"])')" ||
        return 1
      ;;
    api|worker)
      [[ "$(docker_local exec "$id" printenv STUDIO_RUNTIME_COMPONENT)" == "$component" ]] || return 1
      revision="$(docker_local exec "$id" printenv STUDIO_RUNTIME_COMMIT_SHA)" || return 1
      ;;
  esac
  [[ "$revision" =~ ^[0-9a-f]{40}$ ]] || return 1
  after="$(observe "$id")" || return 1
  [[ "$before" == "$after" && "$(running_id "$component")" == "$id" ]] || return 1
  printf '%s\n' "$revision"
}

for component in web api worker; do
  # A deliberately drained worker may have no running container.
  if revision="$(read_revision "$component" 2>/dev/null)"; then
    printf '%s=%s\n' "$component" "$revision"
  else
    printf '%s=unavailable\n' "$component"
  fi
done
