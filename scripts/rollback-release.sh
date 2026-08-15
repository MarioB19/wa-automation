#!/usr/bin/env bash
set -Eeuo pipefail

# Rolls the application image and release configuration back without restoring
# the persistent volume. Data restoration is intentionally a separate,
# operator-reviewed disaster-recovery action.

DEPLOY_ROOT="${VIBE_DEPLOY_ROOT:-/opt/vibe-conversa-deploy}"
APP_ENV_FILE="${VIBE_ENV_FILE:-/etc/vibe-conversa/.env.production}"
LOCK_FILE="${VIBE_DEPLOY_LOCK:-/var/lock/vibe-conversa-deploy.lock}"
COMPOSE_PROJECT="vibe-conversa"
HEALTH_TIMEOUT_SECONDS="${VIBE_HEALTH_TIMEOUT_SECONDS:-240}"

requested_sha=""
original_release=""
target_release=""
switched=false
succeeded=false

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/rollback-release.sh [--sha <40-character-git-sha>]

Without --sha, the release referenced by /opt/vibe-conversa-deploy/previous is
selected. The persistent data volume is never restored or deleted.
EOF
}

log() {
  printf '[rollback] %s\n' "$*"
}

fail() {
  printf '[rollback] ERROR: %s\n' "$*" >&2
  exit 1
}

while (($#)); do
  case "$1" in
    --sha)
      requested_sha="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "unknown argument: $1"
      ;;
  esac
done

[[ "${EUID}" -eq 0 ]] || fail "run this script as root"
[[ -z "$requested_sha" || "$requested_sha" =~ ^[0-9a-f]{40}$ ]] || fail "invalid Git commit SHA"
[[ "$DEPLOY_ROOT" = /opt/* ]] || fail "VIBE_DEPLOY_ROOT must be a directory below /opt"
[[ "$LOCK_FILE" = /var/lock/* ]] || fail "VIBE_DEPLOY_LOCK must be below /var/lock"
[[ -f "$APP_ENV_FILE" ]] || fail "production env file is missing"
[[ -L "$DEPLOY_ROOT/current" ]] || fail "there is no current release"
[[ "$HEALTH_TIMEOUT_SECONDS" =~ ^[0-9]+$ ]] || fail "invalid health timeout"
for required_command in docker flock curl readlink stat; do
  command -v "$required_command" >/dev/null || fail "$required_command is required"
done
docker compose version >/dev/null || fail "Docker Compose v2 is required"
[[ "$(stat -c '%a' "$APP_ENV_FILE")" == "600" ]] || fail "$APP_ENV_FILE must have mode 0600"

touch "$LOCK_FILE"
chmod 0600 "$LOCK_FILE"
exec 9>"$LOCK_FILE"
flock -n 9 || fail "another production deployment is already running"

original_release="$(readlink -f "$DEPLOY_ROOT/current")"
[[ "$original_release" == "$DEPLOY_ROOT/releases/"* ]] || fail "current release points outside the release root"
original_sha="$(basename "$original_release")"
[[ "$original_sha" =~ ^[0-9a-f]{40}$ ]] || fail "current release has an invalid name"

if [[ -n "$requested_sha" ]]; then
  target_release="$DEPLOY_ROOT/releases/$requested_sha"
else
  [[ -L "$DEPLOY_ROOT/previous" ]] || fail "there is no previous release"
  target_release="$(readlink -f "$DEPLOY_ROOT/previous")"
fi

[[ "$target_release" == "$DEPLOY_ROOT/releases/"* && -d "$target_release" ]] || fail "target release is unavailable"
target_sha="$(basename "$target_release")"
[[ "$target_sha" =~ ^[0-9a-f]{40}$ ]] || fail "target release has an invalid name"
[[ "$target_sha" != "$original_sha" ]] || fail "target release is already active"

original_image="vibe-conversa-app:release-$original_sha"
target_image="vibe-conversa-app:release-$target_sha"
docker image inspect "$original_image" >/dev/null || fail "current release image is missing"
docker image inspect "$target_image" >/dev/null || fail "target release image is missing"

write_override() {
  local release_dir="$1"
  local image_name="$2"
  cat >"$release_dir/.compose.release.yaml" <<EOF
services:
  app:
    image: $image_name
EOF
}

compose_release() {
  local release_dir="$1"
  shift
  ENV_FILE="$APP_ENV_FILE" docker compose \
    --project-directory "$release_dir" \
    --env-file "$APP_ENV_FILE" \
    -f "$release_dir/compose.yaml" \
    -f "$release_dir/.compose.release.yaml" \
    "$@"
}

find_app_container() {
  docker ps -aq \
    --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" \
    --filter 'label=com.docker.compose.service=app' \
    | head -n 1
}

wait_for_app_health() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
  local container_id=""
  local status=""
  while ((SECONDS < deadline)); do
    container_id="$(find_app_container)"
    if [[ -n "$container_id" ]]; then
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true)"
      if [[ "$status" == "healthy" ]]; then
        docker exec "$container_id" node -e \
          "Promise.all([fetch('http://127.0.0.1:8787/api/health').then(async r=>{const b=await r.json();if(!r.ok||!b.ok)throw Error('api')}),fetch('http://127.0.0.1:3000/').then(r=>{if(!r.ok)throw Error('dashboard')})]).catch(()=>process.exit(1))" \
          >/dev/null 2>&1 && return 0
      elif [[ "$status" == "unhealthy" || "$status" == "exited" || "$status" == "dead" ]]; then
        return 1
      fi
    fi
    sleep 5
  done
  return 1
}

recover_original() {
  set +e
  log "rollback target failed; restoring release $original_sha"
  write_override "$original_release" "$original_image"
  compose_release "$original_release" up -d --no-build app caddy >/dev/null 2>&1
  wait_for_app_health
}

cleanup() {
  local status=$?
  if [[ "$switched" == true && "$succeeded" != true ]]; then
    recover_original
  fi
  exit "$status"
}
trap cleanup EXIT

write_override "$target_release" "$target_image"
compose_release "$target_release" config --quiet
log "switching application from $original_sha to $target_sha"
switched=true
compose_release "$target_release" up -d --no-build app caddy
wait_for_app_health || fail "target release did not pass its health check"

app_domain="$(awk -F= '$1 == "APP_DOMAIN" {sub(/^[^=]*=/, ""); gsub(/^['"'"']|['"'"']$/, ""); print; exit}' "$APP_ENV_FILE")"
[[ "$app_domain" =~ ^[a-zA-Z0-9.-]+$ ]] || fail "APP_DOMAIN is invalid"
public_ok=false
for _ in {1..24}; do
  public_status="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' --max-time 10 "https://$app_domain/api/health" || true)"
  if [[ "$public_status" == "200" || "$public_status" == "401" ]]; then
    public_ok=true
    break
  fi
  sleep 5
done
[[ "$public_ok" == true ]] || fail "target release did not pass the public HTTPS check"

ln -sfn "$original_release" "$DEPLOY_ROOT/previous.new"
mv -Tf "$DEPLOY_ROOT/previous.new" "$DEPLOY_ROOT/previous"
ln -sfn "$target_release" "$DEPLOY_ROOT/current.new"
mv -Tf "$DEPLOY_ROOT/current.new" "$DEPLOY_ROOT/current"

cat >"$DEPLOY_ROOT/state/last-rollback" <<EOF
from_sha=$original_sha
to_sha=$target_sha
rolled_back_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF
chmod 0640 "$DEPLOY_ROOT/state/last-rollback"

succeeded=true
log "release $target_sha is healthy and active"
compose_release "$target_release" ps
