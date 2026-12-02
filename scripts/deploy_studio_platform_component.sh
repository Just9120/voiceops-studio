#!/usr/bin/env bash
set -euo pipefail

EXPECTED_REMOTE="${EXPECTED_REMOTE:-git@github.com:Just9120/voiceops-studio.git}"
EXPECTED_BRANCH="${EXPECTED_BRANCH:-main}"
EXPECTED_DIR="${STUDIO_DEPLOY_DIR:?STUDIO_DEPLOY_DIR is required}"
COMPOSE_FILE="deploy/studio/compose.platform.yml"
ENV_FILE="deploy/studio/.env"

log() { printf '[studio-platform-component-deploy] %s\n' "$*"; }
fail() { printf '[studio-platform-component-deploy] ERROR: %s\n' "$*" >&2; exit 1; }

[[ "$#" -eq 1 ]] || fail "expected exactly one component argument: web, api, or worker"
case "$1" in
  web)
    SERVICE="studio-web"
    IMAGE_REF="voiceops-studio-web:local"
    HEALTH_URL="http://127.0.0.1:8181/healthz"
    SUCCESS_MARKER="STUDIO_PLATFORM_WEB_DEPLOY_OK"
    ;;
  api)
    SERVICE="studio-api"
    IMAGE_REF="voiceops-studio-api:local"
    HEALTH_URL="http://127.0.0.1:8182/api/readyz"
    SUCCESS_MARKER="STUDIO_PLATFORM_API_DEPLOY_OK"
    ;;
  worker)
    SERVICE="studio-worker"
    IMAGE_REF="voiceops-studio-worker:local"
    HEALTH_URL="docker-health"
    SUCCESS_MARKER="STUDIO_PLATFORM_WORKER_DEPLOY_OK"
    ;;
  *)
    fail "unsupported component '$1'; expected web, api, or worker"
    ;;
esac

compose() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

require_file() {
  [[ -f "$1" ]] || fail "missing required file: $1"
}

fetch_expected_branch() {
  local forbidden_local_git_config fetch_bundle
  forbidden_local_git_config='^(credential\.|url\..*\.insteadof$|include(if\..*)?\.path$)'
  if git config --local --get-regexp "$forbidden_local_git_config" >/dev/null 2>&1; then
    fail "repository-local credential, URL rewrite, or include configuration is not allowed"
  fi

  fetch_bundle="${STUDIO_DEPLOY_FETCH_BUNDLE:-}"
  if [[ -n "$fetch_bundle" ]]; then
    [[ "$fetch_bundle" == /* && -f "$fetch_bundle" && ! -L "$fetch_bundle" ]] \
      || fail "deployment fetch bundle is invalid"
    git fetch --no-tags "$fetch_bundle" \
      "HEAD:refs/remotes/origin/$EXPECTED_BRANCH"
    return
  fi

  GIT_CONFIG_GLOBAL=/dev/null \
  GIT_CONFIG_SYSTEM=/dev/null \
  GIT_CONFIG_NOSYSTEM=1 \
  GIT_TERMINAL_PROMPT=0 \
    git -c 'http.https://github.com/.extraheader=' fetch --prune origin "$EXPECTED_BRANCH"
}

require_service_healthy() {
  local service="$1"
  local container_id health
  container_id="$(compose ps -q "$service")"
  [[ -n "$container_id" ]] || fail "$service must already be running and healthy; manual stateful maintenance required"
  health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id")"
  [[ "$health" == "healthy" ]] || fail "$service must already be healthy before component deployment; observed status: $health"
}

capture_revision_ids() {
  awk '$1 ~ /^[[:alnum:]_]+$/ && (NF == 1 || $2 ~ /^\(/) {print $1}'
}

require_exactly_one_revision() {
  local label="$1"
  shift
  local revisions=("$@")
  if [[ "${#revisions[@]}" -ne 1 ]]; then
    fail "manual migration required: expected exactly one $label revision, found ${#revisions[@]}"
  fi
  [[ -n "${revisions[0]}" ]] || fail "manual migration required: $label revision is empty"
}

probe_single_revision() {
  local label="$1"
  local revision_service="$2"
  local alembic_command="$3"
  local raw
  if ! raw="$(compose run --rm --no-deps -T "$revision_service" alembic "$alembic_command" </dev/null 2>/dev/null)"; then
    fail "revision probe failed: $label command exited non-zero"
  fi

  local -a revisions
  mapfile -t revisions < <(printf '%s\n' "$raw" | capture_revision_ids)
  require_exactly_one_revision "$label" "${revisions[@]}"
  printf '%s\n' "${revisions[0]}"
}

verify_database_revision_matches_new_image() {
  local revision_service="${1:-studio-api}"
  local require_redis="${2:-yes}"
  log "verifying required stateful dependencies are already healthy"
  require_service_healthy postgres
  if [[ "$require_redis" == "yes" ]]; then
    require_service_healthy redis
  fi

  log "comparing database revision with Alembic head from the newly built API image"
  local head_revision current_revision
  head_revision="$(probe_single_revision "Alembic head" "$revision_service" heads)"
  current_revision="$(probe_single_revision "current database" "$revision_service" current)"

  [[ "$current_revision" == "$head_revision" ]] || fail "manual migration required: database revision ($current_revision) does not match API image Alembic head ($head_revision)"
}

inspect_image_id() {
  local image_ref="$1" image_id
  if ! image_id="$(docker image inspect --format '{{.Id}}' "$image_ref")"; then
    fail "could not inspect built image identity for $SERVICE"
  fi
  [[ -n "$image_id" ]] || fail "built image identity for $SERVICE is empty"
  printf '%s\n' "$image_id"
}

verify_running_image_identity() {
  local expected_image_id="$1" container_id running_image_id

  log "verifying running $SERVICE image identity"
  container_id="$(compose ps -q "$SERVICE")"
  [[ -n "$container_id" ]] || fail "$SERVICE container is not running after forced recreation"

  if ! running_image_id="$(docker inspect --format '{{.Image}}' "$container_id")"; then
    fail "could not inspect running image identity for $SERVICE"
  fi
  [[ -n "$running_image_id" ]] || fail "running image identity for $SERVICE is empty"

  [[ "$running_image_id" == "$expected_image_id" ]] || fail "running $SERVICE image identity ($running_image_id) does not match built image identity ($expected_image_id)"
}

poll_health() {
  if [[ "$HEALTH_URL" == "docker-health" ]]; then
    log "checking Docker health for $SERVICE"
    local cid hs
    for _ in $(seq 1 60); do
      cid="$(compose ps -q "$SERVICE")"
      [[ -n "$cid" ]] || { sleep 2; continue; }
      hs="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid")"
      if [[ "$hs" == "healthy" ]]; then echo "$SUCCESS_MARKER"; return 0; fi
      [[ "$hs" == "unhealthy" ]] && fail "worker health check failed; no automatic rollback attempted"
      sleep 2
    done
    fail "worker did not become healthy; no automatic rollback attempted"
  fi
  log "checking localhost health: $HEALTH_URL"
  for _ in $(seq 1 30); do
    if curl -fsS "$HEALTH_URL" >/dev/null; then
      echo "$SUCCESS_MARKER"
      return 0
    fi
    sleep 2
  done
  fail "health check failed for $SERVICE; no automatic rollback attempted"
}

[[ "$(pwd -P)" == "$(cd "$EXPECTED_DIR" && pwd -P)" ]] || fail "must run inside STUDIO_DEPLOY_DIR"
[[ "$(git rev-parse --abbrev-ref HEAD)" == "$EXPECTED_BRANCH" ]] || fail "unexpected branch"
remote_url="$(git config --get remote.origin.url)"
[[ "$remote_url" == "$EXPECTED_REMOTE" || "$remote_url" == "git@github.com:Just9120/voiceops-studio" || "$remote_url" == "https://github.com/Just9120/voiceops-studio.git" ]] || fail "unexpected remote"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || fail "tracked working tree is not clean"
require_file "$ENV_FILE"

fetch_expected_branch
target_revision="$(git rev-parse "origin/$EXPECTED_BRANCH")"
[[ -n "$target_revision" ]] || fail "fetched target revision is empty"
git merge --ff-only "origin/$EXPECTED_BRANCH"
[[ "$(git rev-parse HEAD)" == "$target_revision" ]] || fail "checkout did not reach fetched target revision"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || fail "tracked working tree changed unexpectedly"
export STUDIO_RELEASE_SHA="$target_revision"
export STUDIO_RELEASE_VERSION="${STUDIO_RELEASE_VERSION:-0.1.0}"
[[ "$STUDIO_RELEASE_VERSION" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$ ]] || fail "release version is invalid"

require_file "$COMPOSE_FILE"
require_file apps/studio/Dockerfile
require_file apps/studio-api/Dockerfile
require_file apps/studio-api/alembic.ini
require_file apps/studio-api/studio_api/container_entrypoint.py
require_file apps/studio-api/studio_api/worker.py
require_file apps/studio-api/studio_api/worker_health.py
[[ -d apps/studio-api/alembic/versions ]] || fail "missing Alembic versions directory"
grep -q '^  studio-web:' "$COMPOSE_FILE" || fail "compose missing studio-web service"
grep -q '^  studio-api:' "$COMPOSE_FILE" || fail "compose missing studio-api service"
grep -q '^  postgres:' "$COMPOSE_FILE" || fail "compose missing postgres service"
grep -q '^  redis:' "$COMPOSE_FILE" || fail "compose missing redis service"
[[ "$(grep -c '^  studio-worker:' "$COMPOSE_FILE")" == "1" ]] || fail "compose must contain exactly one studio-worker service"
worker_block="$(sed -n '/^  studio-worker:/,/^  [^ ]/p' "$COMPOSE_FILE")"
[[ "$worker_block" != *"ports:"* ]] || fail "studio-worker must not publish ports"
[[ "$worker_block" == *"healthcheck:"* ]] || fail "studio-worker must define healthcheck"
grep -q '127.0.0.1:8181:8080' "$COMPOSE_FILE" || fail "studio-web must bind localhost-only 8181"
grep -q '127.0.0.1:8182:8000' "$COMPOSE_FILE" || fail "studio-api must bind localhost-only 8182"

if [[ "$SERVICE" == "studio-worker" ]]; then
  existing_worker="$(compose ps -a -q studio-worker || true)"
  if [[ "$(printf '%s\n' "$existing_worker" | sed '/^$/d' | wc -l | tr -d ' ')" -gt 1 ]]; then
    fail "STUDIO_WORKER_DEPLOY_BLOCKED reason=multiple_worker_containers"
  fi
  if [[ -n "$existing_worker" ]]; then
    worker_state="$(docker inspect --format '{{.State.Status}}' "$existing_worker" 2>/dev/null || true)"
    worker_exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$existing_worker" 2>/dev/null || true)"
    case "$worker_state" in
      running|restarting)
        fail "STUDIO_WORKER_DEPLOY_BLOCKED reason=previous_worker_active drain_required"
        ;;
      exited)
        if [[ "$worker_exit_code" != "0" ]]; then
          fail "STUDIO_WORKER_DEPLOY_BLOCKED reason=previous_worker_exit_abnormal lease_output_reconciliation_review_required"
        fi
        previous_image="$(docker inspect --format '{{.Image}}' "$existing_worker" 2>/dev/null || true)"
        [[ -n "$previous_image" ]] || fail "STUDIO_WORKER_DEPLOY_BLOCKED reason=previous_worker_image_unavailable"
        docker tag "$previous_image" voiceops-studio-worker:rollback-candidate || fail "STUDIO_WORKER_DEPLOY_BLOCKED reason=rollback_candidate_preserve_failed"
        ;;
      created)
        fail "STUDIO_WORKER_DEPLOY_BLOCKED reason=previous_worker_created_not_validated"
        ;;
      dead|unknown|"")
        fail "STUDIO_WORKER_DEPLOY_BLOCKED reason=previous_worker_state_unknown"
        ;;
      *)
        fail "STUDIO_WORKER_DEPLOY_BLOCKED reason=previous_worker_state_unknown"
        ;;
    esac
  fi
fi

log "building only $SERVICE"
compose build "$SERVICE"

log "capturing built image identity for $SERVICE"
BUILT_IMAGE_ID="$(inspect_image_id "$IMAGE_REF")"

if [[ "$SERVICE" == "studio-api" ]]; then
  verify_database_revision_matches_new_image studio-api yes
elif [[ "$SERVICE" == "studio-worker" ]]; then
  verify_database_revision_matches_new_image studio-worker no
  commit_sha="$(git rev-parse HEAD)"
  docker tag "$IMAGE_REF" "voiceops-studio-worker:${commit_sha}" || fail "could not create commit-specific worker image tag"
fi

log "force-recreating only $SERVICE without dependencies"
compose up -d --no-deps --force-recreate "$SERVICE"
verify_running_image_identity "$BUILT_IMAGE_ID"
if [[ "$SERVICE" == "studio-worker" ]]; then
  commit_sha="${commit_sha:-$(git rev-parse HEAD)}"
  running_cid="$(compose ps -q "$SERVICE")"
  running_image="$(docker inspect --format '{{.Image}}' "$running_cid")"
  commit_image="$(docker image inspect --format '{{.Id}}' "voiceops-studio-worker:${commit_sha}")"
  [[ "$running_image" == "$commit_image" ]] || fail "running worker image does not match commit-specific image identity"
  log "worker commit=$commit_sha image=$running_image"
fi
poll_health
