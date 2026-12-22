#!/usr/bin/env bash
# Runs on the VPS, started over SSH by .github/workflows/deploy-vps.yml after it
# copies this script, docker-compose.yml, .env and db.env to $APP_DIR/.incoming.
# Reads a short-lived GitHub token for ghcr.io on stdin; it's used for one pull
# with a throwaway Docker config, so no registry login stays on the VPS.
#
# Starts the new image and waits until every service is healthy. If it isn't,
# it prints the API's last log lines and puts the previous files and image back.
# Never prints the values in .env.
#
# Usage: remote-deploy.sh APP_DIR IMAGE REGISTRY_USER API_PORT PROFILES IMAGE_SOURCE < token
# PROFILES: compose profiles to run beside the API, comma-separated
# (postgres, redis), or none.
set -Eeuo pipefail

if [ "$#" -ne 6 ]; then
  echo "usage: $0 APP_DIR IMAGE REGISTRY_USER API_PORT PROFILES IMAGE_SOURCE < token" >&2
  exit 2
fi
app_dir=$1
image=$2
registry_user=$3
api_port=$4
profiles=$5
image_source=$6
incoming="$app_dir/.incoming"
state_files=(.env db.env redis.env compose.env docker-compose.yml)

log() { printf '==> %s\n' "$*"; }
# ::error:: lines show as errors in the GitHub Actions run.
fail() {
  printf '::error::%s\n' "$*"
  exit 1
}

# First, before any command can read stdin.
token=$(cat)

umask 077
cd "$app_dir"

registry_config=$(mktemp -d)
# shellcheck disable=SC2329 # called by the trap
cleanup() { rm -rf "$registry_config" "$incoming"; }
trap cleanup EXIT

command -v docker > /dev/null || fail "Docker isn't installed on the VPS (see docs/deploy-hostinger.md)."
docker info > /dev/null 2>&1 || fail "$(id -un) can't reach the Docker daemon: add it to the docker group and log in again."
compose_version=$(docker compose version --short 2> /dev/null) || fail "The Docker Compose plugin isn't installed (docker-compose-plugin)."
compose_version=${compose_version#v}
if [ "$(printf '%s\n' 2.30.0 "$compose_version" | sort -V | head -n1)" != 2.30.0 ]; then
  fail "Docker Compose $compose_version is too old: 2.30 or newer reads .env as raw values. Update docker-compose-plugin."
fi
for f in docker-compose.yml .env db.env redis.env; do
  [ -f "$incoming/$f" ] || fail "$incoming/$f wasn't uploaded."
done
[ -n "$token" ] || fail "No registry token on stdin."

log "Pulling $image"
printf '%s' "$token" | DOCKER_CONFIG="$registry_config" docker login ghcr.io --username "$registry_user" --password-stdin > /dev/null
unset token
DOCKER_CONFIG="$registry_config" docker pull --quiet "$image" > /dev/null
DOCKER_CONFIG="$registry_config" docker logout ghcr.io > /dev/null 2>&1 || true
rm -rf "$registry_config"

compose=(docker compose --env-file compose.env)
if [ "$profiles" != none ]; then
  IFS=, read -ra profile_list <<< "$profiles"
  for profile in "${profile_list[@]}"; do
    case "$profile" in
      postgres | redis) compose+=(--profile "$profile") ;;
      *) fail "Unknown compose profile: $profile" ;;
    esac
  done
fi

# Keep what's running now, to put back if the new version fails.
had_previous=false
if [ -f compose.env ]; then
  had_previous=true
  for f in "${state_files[@]}"; do
    if [ -f "$f" ]; then cp -p "$f" "$f.previous"; else rm -f "$f.previous"; fi
  done
fi

log "Writing .env, db.env, redis.env and compose.env in $app_dir"
install -m 600 "$incoming/.env" .env
install -m 600 "$incoming/db.env" db.env
install -m 600 "$incoming/redis.env" redis.env
install -m 644 "$incoming/docker-compose.yml" docker-compose.yml
printf 'API_IMAGE=%s\nAPI_HOST_PORT=%s\n' "$image" "$api_port" > compose.env
chmod 600 compose.env

"${compose[@]}" config --quiet || fail "docker-compose.yml or the env files don't validate."

start() { "${compose[@]}" up --detach --wait --wait-timeout 300; }

log "Starting the new version and waiting until it's healthy"
if start; then
  log "Healthy: $image"
  for f in "${state_files[@]}"; do rm -f "$f.previous"; done
  # Old API images, but not the one running.
  docker image prune --all --force \
    --filter "label=org.opencontainers.image.source=$image_source" \
    --filter "until=168h" > /dev/null || true
  exit 0
fi

echo "::group::Last 80 lines of the API's logs"
"${compose[@]}" logs --no-color --tail 80 api || true
echo "::endgroup::"

if [ "$had_previous" != true ]; then
  fail "The API didn't become healthy, and there's no earlier version to go back to. Check the logs above and the .env values."
fi

log "Putting the previous version back"
for f in "${state_files[@]}"; do
  if [ -f "$f.previous" ]; then mv -f "$f.previous" "$f"; else rm -f "$f"; fi
done
if start; then
  fail "The new version didn't become healthy, so the previous one is running again. Check the logs above."
fi
fail "The new version didn't become healthy, and the previous one didn't start again either. Check the VPS: cd $app_dir && docker compose --env-file compose.env ps"
