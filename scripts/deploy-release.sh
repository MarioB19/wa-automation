#!/usr/bin/env bash
set -Eeuo pipefail

# Installs one release received from the trusted GitHub Actions workflow.
# This script intentionally never reads application secrets from GitHub: the
# production env file and the persistent Docker volume live only on the VM.

DEPLOY_ROOT="${VIBE_DEPLOY_ROOT:-/opt/vibe-conversa-deploy}"
APP_ENV_FILE="${VIBE_ENV_FILE:-/etc/vibe-conversa/.env.production}"
BACKUP_ROOT="${VIBE_BACKUP_ROOT:-/var/backups/vibe-conversa}"
LOCK_FILE="${VIBE_DEPLOY_LOCK:-/var/lock/vibe-conversa-deploy.lock}"
COMPOSE_PROJECT="vibe-conversa"
DEFAULT_DATA_VOLUME="vibe-conversa_vibe_conversa_data"
HEALTH_TIMEOUT_SECONDS="${VIBE_HEALTH_TIMEOUT_SECONDS:-240}"

release_sha=""
archive_path=""
checksum_path=""
stage_dir=""
release_dir=""
previous_container=""
previous_image_id=""
rollback_image=""
rollback_release_dir=""
deployment_started=false
deployment_succeeded=false

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/deploy-release.sh \
  --sha <40-character-git-sha> \
  --archive </tmp/vibe-conversa-<sha>.tar.gz> \
  --checksum </tmp/vibe-conversa-<sha>.tar.gz.sha256>
EOF
}

log() {
  printf '[deploy] %s\n' "$*"
}

fail() {
  printf '[deploy] ERROR: %s\n' "$*" >&2
  exit 1
}

while (($#)); do
  case "$1" in
    --sha)
      release_sha="${2:-}"
      shift 2
      ;;
    --archive)
      archive_path="${2:-}"
      shift 2
      ;;
    --checksum)
      checksum_path="${2:-}"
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
[[ "$release_sha" =~ ^[0-9a-f]{40}$ ]] || fail "invalid Git commit SHA"
[[ "$archive_path" == "/tmp/vibe-conversa-$release_sha.tar.gz" && -f "$archive_path" ]] || fail "release archive path is invalid or missing"
[[ "$checksum_path" == "$archive_path.sha256" && -f "$checksum_path" ]] || fail "checksum path is invalid or missing"
[[ "$DEPLOY_ROOT" = /opt/* ]] || fail "VIBE_DEPLOY_ROOT must be a directory below /opt"
[[ "$BACKUP_ROOT" = /var/backups/* ]] || fail "VIBE_BACKUP_ROOT must be below /var/backups"
[[ "$LOCK_FILE" = /var/lock/* ]] || fail "VIBE_DEPLOY_LOCK must be below /var/lock"
[[ "$APP_ENV_FILE" = /* && -f "$APP_ENV_FILE" ]] || fail "production env file is missing"
[[ "$HEALTH_TIMEOUT_SECONDS" =~ ^[0-9]+$ ]] || fail "invalid health timeout"

for required_command in docker flock sha256sum tar curl; do
  command -v "$required_command" >/dev/null || fail "$required_command is required"
done
docker compose version >/dev/null || fail "Docker Compose v2 is required"

install -d -m 0750 "$DEPLOY_ROOT" "$DEPLOY_ROOT/releases" "$DEPLOY_ROOT/state"
install -d -m 0700 "$BACKUP_ROOT"
touch "$LOCK_FILE"
chmod 0600 "$LOCK_FILE"
exec 9>"$LOCK_FILE"
flock -n 9 || fail "another production deployment is already running"

cleanup() {
  local status=$?
  set +e

  if [[ "$deployment_started" == true && "$deployment_succeeded" != true && -n "$previous_image_id" ]]; then
    log "new release failed; restoring the previous application image"
    rollback_to_previous_image
    if wait_for_app_health; then
      log "automatic image rollback passed its health check"
    else
      printf '[deploy] CRITICAL: automatic rollback did not become healthy\n' >&2
    fi
  fi

  if [[ -n "$stage_dir" && "$stage_dir" == "$DEPLOY_ROOT/releases/.stage-"* && -d "$stage_dir" ]]; then
    rm -rf -- "$stage_dir"
  fi
  rm -f -- "$archive_path" "$checksum_path"
  exit "$status"
}
trap cleanup EXIT

compose_at() {
  local compose_release_dir="$1"
  shift
  local override_file="$compose_release_dir/.compose.release.yaml"
  ENV_FILE="$APP_ENV_FILE" docker compose \
    --project-directory "$compose_release_dir" \
    --env-file "$APP_ENV_FILE" \
    -f "$compose_release_dir/compose.yaml" \
    -f "$override_file" \
    "$@"
}

compose() {
  compose_at "$release_dir" "$@"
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

rollback_to_previous_image() {
  local rollback_override="$rollback_release_dir/.compose.release.yaml"
  [[ -n "$rollback_image" ]] || return 1
  cat >"$rollback_override" <<EOF
services:
  app:
    image: $rollback_image
EOF
  compose_at "$rollback_release_dir" up -d --no-build app caddy >/dev/null 2>&1
}

expected_checksum="$(awk 'NR == 1 {print $1}' "$checksum_path")"
actual_checksum="$(sha256sum "$archive_path" | awk '{print $1}')"
[[ "$expected_checksum" =~ ^[0-9a-f]{64}$ ]] || fail "invalid checksum file"
[[ "$actual_checksum" == "$expected_checksum" ]] || fail "release checksum mismatch"

while IFS= read -r archive_entry; do
  case "$archive_entry" in
    /*|../*|*/../*|*/..)
      fail "unsafe path in release archive"
      ;;
  esac
done < <(tar -tzf "$archive_path")

release_dir="$DEPLOY_ROOT/releases/$release_sha"
if [[ -d "$release_dir" ]]; then
  [[ -f "$release_dir/.release-sha" ]] || fail "existing release directory is not trusted"
  [[ "$(<"$release_dir/.release-sha")" == "$release_sha" ]] || fail "existing release marker does not match"
  log "reusing previously verified release $release_sha"
else
  stage_dir="$(mktemp -d "$DEPLOY_ROOT/releases/.stage-$release_sha-XXXXXX")"
  tar -xzf "$archive_path" --no-same-owner --no-same-permissions -C "$stage_dir"
  [[ -f "$stage_dir/compose.yaml" && -f "$stage_dir/Dockerfile" ]] || fail "archive is not a deployable release"
  printf '%s\n' "$release_sha" >"$stage_dir/.release-sha"
  chmod -R go-w "$stage_dir"
  mv "$stage_dir" "$release_dir"
  stage_dir=""
fi

rollback_release_dir="$release_dir"
if [[ -L "$DEPLOY_ROOT/current" ]]; then
  candidate_rollback_release="$(readlink -f "$DEPLOY_ROOT/current")"
  if [[ "$candidate_rollback_release" == "$DEPLOY_ROOT/releases/"* && -f "$candidate_rollback_release/compose.yaml" ]]; then
    rollback_release_dir="$candidate_rollback_release"
  fi
fi

env_permissions="$(stat -c '%a' "$APP_ENV_FILE")"
[[ "$env_permissions" == "600" ]] || fail "$APP_ENV_FILE must have mode 0600 (found $env_permissions)"

release_image="vibe-conversa-app:release-$release_sha"
cat >"$release_dir/.compose.release.yaml" <<EOF
services:
  app:
    image: $release_image
EOF

compose config --quiet
log "building release image $release_sha while the current app remains online"
docker build --pull \
  --label "online.inovaris.vibe-conversa.commit=$release_sha" \
  --tag "$release_image" \
  "$release_dir"

previous_container="$(find_app_container)"
if [[ -n "$previous_container" ]]; then
  previous_image_id="$(docker inspect --format '{{.Image}}' "$previous_container")"
  rollback_image="vibe-conversa-app:before-$release_sha"
  docker tag "$previous_image_id" "$rollback_image"
fi

# Pull the tiny backup helper before entering the short maintenance window.
docker image inspect alpine:3.21 >/dev/null 2>&1 || docker pull alpine:3.21 >/dev/null

data_volume="$DEFAULT_DATA_VOLUME"
if [[ -n "$previous_container" ]]; then
  discovered_volume="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Name}}{{end}}{{end}}' "$previous_container")"
  [[ -z "$discovered_volume" || "$discovered_volume" =~ ^[a-zA-Z0-9_.-]+$ ]] || fail "unsafe data volume name"
  data_volume="${discovered_volume:-$DEFAULT_DATA_VOLUME}"
fi

deployment_started=true
if [[ -n "$previous_container" && "$(docker inspect --format '{{.State.Running}}' "$previous_container")" == "true" ]]; then
  log "stopping the app briefly to take a consistent persistent-volume backup"
  docker stop --time 45 "$previous_container" >/dev/null
fi

if docker volume inspect "$data_volume" >/dev/null 2>&1; then
  backup_name="vibe-conversa-data-$(date -u +%Y%m%dT%H%M%SZ)-before-$release_sha.tgz"
  docker run --rm \
    --volume "$data_volume:/source:ro" \
    --volume "$BACKUP_ROOT:/backup" \
    alpine:3.21 \
    tar -czf "/backup/$backup_name" -C /source .
  chmod 0600 "$BACKUP_ROOT/$backup_name"
  log "persistent data backed up to $BACKUP_ROOT/$backup_name"
fi

log "starting release $release_sha"
compose up -d --no-build app
wait_for_app_health || fail "application did not pass its health check"

compose up -d --no-build caddy
caddy_container="$(docker ps -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter 'label=com.docker.compose.service=caddy' | head -n 1)"
[[ -n "$caddy_container" ]] || fail "Caddy is not running"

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
[[ "$public_ok" == true ]] || fail "public HTTPS endpoint did not answer successfully"

old_current=""
if [[ -L "$DEPLOY_ROOT/current" ]]; then
  old_current="$(readlink -f "$DEPLOY_ROOT/current")"
fi
if [[ -n "$old_current" && "$old_current" == "$DEPLOY_ROOT/releases/"* && "$old_current" != "$release_dir" ]]; then
  ln -sfn "$old_current" "$DEPLOY_ROOT/previous.new"
  mv -Tf "$DEPLOY_ROOT/previous.new" "$DEPLOY_ROOT/previous"
fi
ln -sfn "$release_dir" "$DEPLOY_ROOT/current.new"
mv -Tf "$DEPLOY_ROOT/current.new" "$DEPLOY_ROOT/current"

cat >"$DEPLOY_ROOT/state/last-successful" <<EOF
release_sha=$release_sha
deployed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
image=$release_image
backup=${backup_name:-none}
EOF
chmod 0640 "$DEPLOY_ROOT/state/last-successful"

deployment_succeeded=true
log "release $release_sha is healthy and active"
compose ps
