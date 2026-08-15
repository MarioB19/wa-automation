#!/usr/bin/env bash
set -Eeuo pipefail

# One-time, non-disruptive preparation of the VM for artifact-based deploys.
# It does not start, stop, or recreate the running Compose project.

DEPLOY_ROOT="${VIBE_DEPLOY_ROOT:-/opt/vibe-conversa-deploy}"
APP_ENV_FILE="${VIBE_ENV_FILE:-/etc/vibe-conversa/.env.production}"
BACKUP_ROOT="${VIBE_BACKUP_ROOT:-/var/backups/vibe-conversa}"
source_env=""
current_project_dir=""

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/bootstrap-deploy-host.sh \
  [--source-env /absolute/path/to/existing/.env.production] \
  [--current-project-dir /absolute/path/to/current/repository]

--source-env is required only when /etc/vibe-conversa/.env.production does not
already exist. The current project is normally detected from Docker Compose.
Existing production configuration is never overwritten.
EOF
}

fail() {
  printf '[bootstrap-host] ERROR: %s\n' "$*" >&2
  exit 1
}

while (($#)); do
  case "$1" in
    --source-env)
      source_env="${2:-}"
      shift 2
      ;;
    --current-project-dir)
      current_project_dir="${2:-}"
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
[[ "$DEPLOY_ROOT" = /opt/* ]] || fail "VIBE_DEPLOY_ROOT must be a directory below /opt"
[[ "$APP_ENV_FILE" = /* ]] || fail "VIBE_ENV_FILE must be an absolute path"
[[ "$BACKUP_ROOT" = /var/backups/* ]] || fail "VIBE_BACKUP_ROOT must be below /var/backups"

for required_command in docker curl flock git tar sha256sum; do
  command -v "$required_command" >/dev/null || fail "$required_command is required"
done
docker compose version >/dev/null || fail "Docker Compose v2 is required"

install -d -m 0750 "$DEPLOY_ROOT" "$DEPLOY_ROOT/releases" "$DEPLOY_ROOT/state"
install -d -m 0700 "$(dirname "$APP_ENV_FILE")" "$BACKUP_ROOT"
install -m 0600 /dev/null /var/lock/vibe-conversa-deploy.lock

existing_container="$(docker ps -aq --filter 'label=com.docker.compose.project=vibe-conversa' --filter 'label=com.docker.compose.service=app' | head -n 1)"
if [[ -z "$current_project_dir" && -n "$existing_container" ]]; then
  current_project_dir="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$existing_container")"
fi
[[ -z "$current_project_dir" || "$current_project_dir" = /* ]] || fail "current project directory must be absolute"

if [[ ! -f "$APP_ENV_FILE" ]]; then
  if [[ -z "$source_env" ]]; then
    if [[ -n "$current_project_dir" && -f "$current_project_dir/.env.production" ]]; then
      source_env="$current_project_dir/.env.production"
    fi
  fi
  [[ "$source_env" = /* && -f "$source_env" ]] || fail "pass the existing production env with --source-env"
  install -m 0600 "$source_env" "$APP_ENV_FILE"
  printf '[bootstrap-host] Copied the existing env without displaying its values.\n'
else
  chmod 0600 "$APP_ENV_FILE"
  printf '[bootstrap-host] Preserved the existing production env.\n'
fi

for required_key in APP_DOMAIN ADMIN_USER ADMIN_PASSWORD_HASH; do
  if ! awk -F= -v key="$required_key" '$1 == key && length($0) > length(key) + 1 {found=1} END {exit !found}' "$APP_ENV_FILE"; then
    fail "$required_key is missing or empty in the production env"
  fi
done

if [[ -n "$existing_container" ]]; then
  [[ -n "$current_project_dir" && -d "$current_project_dir/.git" ]] || fail "could not find the Git repository for the running app; pass --current-project-dir"
  [[ -f "$current_project_dir/compose.yaml" ]] || fail "the current project has no compose.yaml"
  production_git=(git -c "safe.directory=$current_project_dir" -C "$current_project_dir")
  "${production_git[@]}" diff --quiet || fail "the current production repository has unstaged tracked changes"
  "${production_git[@]}" diff --cached --quiet || fail "the current production repository has staged changes"
  current_sha="$("${production_git[@]}" rev-parse HEAD)"
  [[ "$current_sha" =~ ^[0-9a-f]{40}$ ]] || fail "could not resolve the current production SHA"

  seeded_release="$DEPLOY_ROOT/releases/$current_sha"
  if [[ ! -d "$seeded_release" ]]; then
    seed_stage="$(mktemp -d "$DEPLOY_ROOT/releases/.stage-$current_sha-XXXXXX")"
    "${production_git[@]}" archive "$current_sha" | tar -x -C "$seed_stage"
    printf '%s\n' "$current_sha" >"$seed_stage/.release-sha"
    chmod -R go-w "$seed_stage"
    mv "$seed_stage" "$seeded_release"
  else
    [[ -f "$seeded_release/.release-sha" ]] || fail "existing seeded release has no trust marker"
    [[ "$(<"$seeded_release/.release-sha")" == "$current_sha" ]] || fail "existing seeded release marker does not match"
  fi

  current_image_id="$(docker inspect --format '{{.Image}}' "$existing_container")"
  current_image="vibe-conversa-app:release-$current_sha"
  docker tag "$current_image_id" "$current_image"
  cat >"$seeded_release/.compose.release.yaml" <<EOF
services:
  app:
    image: $current_image
EOF
  ln -sfn "$seeded_release" "$DEPLOY_ROOT/current.new"
  mv -Tf "$DEPLOY_ROOT/current.new" "$DEPLOY_ROOT/current"
  printf '[bootstrap-host] Seeded rollback release %s; the running container was not modified.\n' "$current_sha"
else
  printf '[bootstrap-host] No existing app container detected; the first workflow deploy will create it.\n'
fi

printf '[bootstrap-host] Host ready. Env: %s · releases: %s\n' "$APP_ENV_FILE" "$DEPLOY_ROOT/releases"
