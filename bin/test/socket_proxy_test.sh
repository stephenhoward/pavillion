#!/usr/bin/env bash
# Tests the Docker socket proxy that docker-compose.yml ships for autoheal: the
# pinned image, docker/socket-proxy.cfg and the healthcheck, started by Compose
# from the shipped file with a stand-in for the Docker socket. Needs a Docker
# engine and Compose; skips without them, except in CI, where that fails.
#
# The host's real Docker socket is never mounted: an override file replaces that
# mount, and the test stops before starting anything if it did not.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/lib.sh"

REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# Runs the stand-in for Docker and sends the requests. Pinned here, apart from
# the image under test, so that an update to that image cannot break both.
HELPER_IMAGE=haproxy:3.2-alpine@sha256:8599e41b8a250dbec0e12c70f3a824cd3e447354aacc0083c27cfbec8cd0bcf5
# Tried in order, because any of them may rate-limit a shared CI address. The
# digest makes every registry serve the same image.
BASE_REGISTRIES=(mirror.gcr.io docker.io public.ecr.aws/docker)

echo "socket_proxy_test.sh"

missing=""
if ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
  missing="needs a Docker engine this account can use (docker info failed)"
elif ! docker compose version >/dev/null 2>&1; then
  missing="needs Docker Compose"
fi
if [[ -n "$missing" ]]; then
  skip_test "$missing"
  report_results
fi

PROJECT="pavillion-socket-proxy-test-$$"
OVERRIDE="${_MKTEMP_ROOT}/override.yml"

# shipped_compose <args...>: Compose on docker-compose.yml alone. The empty env
# file keeps an operator's .env out of the test.
shipped_compose() {
  docker compose --project-name "$PROJECT" --project-directory "$REPO_ROOT" \
    --env-file /dev/null -f "${REPO_ROOT}/docker-compose.yml" "$@"
}

# test_compose <args...>: the same, with the stand-in in place.
test_compose() {
  shipped_compose -f "$OVERRIDE" "$@"
}

# Replaces lib.sh's EXIT trap, so it removes lib.sh's directory too.
cleanup() {
  if [[ -f "$OVERRIDE" ]]; then
    test_compose kill stand-in socket-proxy >/dev/null 2>&1
    test_compose rm -f stand-in socket-proxy >/dev/null 2>&1
    docker volume rm -f "${PROJECT}-docker" "${PROJECT}-proxy" >/dev/null 2>&1
    docker network rm "${PROJECT}_default" >/dev/null 2>&1
  fi
  rm -rf -- "${_MKTEMP_ROOT}"
}
trap cleanup EXIT

# pull_official <image>: pull a Docker Official Image from the first registry
# that serves it, and print the reference that worked.
pull_official() {
  local registry
  for registry in "${BASE_REGISTRIES[@]}"; do
    if docker pull -q "${registry}/library/$1" >/dev/null; then
      printf '%s\n' "${registry}/library/$1"
      return 0
    fi
    echo "  could not pull $1 from ${registry}" >&2
  done
  return 1
}

shipped_image=$(shipped_compose config --images socket-proxy)
echo "  image under test: ${shipped_image}"
if ! proxy_ref=$(pull_official "$shipped_image") || ! helper_ref=$(pull_official "$HELPER_IMAGE"); then
  fail "could not pull the images from any registry"
  report_results
fi

# Everything not named here comes from docker-compose.yml. Compose merges mounts
# by their path in the container, so the stand-in's socket takes the place of
# the host's. Container and volume names are replaced because the shipped ones
# are fixed, and belong to a deployment that may be running on this host.
cat > "$OVERRIDE" <<YAML
services:
  socket-proxy:
    image: ${proxy_ref}
    container_name: ${PROJECT}-proxy
    depends_on:
      stand-in:
        condition: service_healthy
    volumes:
      - type: volume
        source: stand-in-docker
        target: /var/run/docker.sock
        read_only: true
        volume:
          subpath: docker.sock
  stand-in:
    image: ${helper_ref}
    container_name: ${PROJECT}-stand-in
    user: "0:0"
    configs:
      - source: stand-in
        target: /usr/local/etc/haproxy/haproxy.cfg
    volumes:
      - stand-in-docker:/stand-in
      - autoheal-proxy-sock:/run/proxy
    healthcheck:
      test: ["CMD", "test", "-S", "/stand-in/docker.sock"]
      interval: 1s
      retries: 30
configs:
  # Answers every request, so a refusal can only come from the proxy.
  stand-in:
    content: |
      defaults
        mode http
        timeout connect 5s
        timeout client 10s
        timeout server 10s
      frontend docker
        bind unix@/stand-in/docker.sock mode 660
        http-request return status 204 if METH_POST { path_end /restart }
        http-request return status 200 content-type text/plain string stand-in-docker
volumes:
  stand-in-docker:
    name: ${PROJECT}-docker
  autoheal-proxy-sock:
    name: ${PROJECT}-proxy
YAML

merged=$(test_compose config) || { fail "Compose rejected the merged configuration"; report_results; }
if grep -q 'source:.*docker\.sock' <<<"$merged"; then
  fail "the merged configuration still mounts the host's Docker socket; nothing was started"
  report_results
fi

if ! output=$(test_compose up -d --pull never socket-proxy 2>&1); then
  echo "$output"
  fail "the proxy did not start"
  report_results
fi

# request <method> <path>: send one request through the proxy, over the socket
# autoheal uses, and print the whole response. shut-none keeps the connection
# open while waiting for it, as autoheal's curl does.
request() {
  printf '%s %s HTTP/1.0\r\nContent-Length: 0\r\n\r\n' "$1" "$2" \
    | docker exec -i "${PROJECT}-stand-in" socat -t 10 - UNIX-CONNECT:/run/proxy/docker.sock,shut-none 2>&1
}

# assert_status <expected> <method> <path> <message>
assert_status() {
  local response
  response=$(request "$2" "$3")
  assert_eq "$1" "$(sed -n '1s/^HTTP[^ ]* \([0-9]*\).*/\1/p' <<<"$response")" "$4 ($2 $3)"
}

# run_healthcheck: run the healthcheck Compose gave the proxy container, as the
# engine would, and return its exit status.
run_healthcheck() {
  docker exec "${PROJECT}-proxy" sh -c "$healthcheck"
}

ready=""
for _ in $(seq 1 30); do
  if docker exec "${PROJECT}-proxy" test -S /run/proxy/docker.sock 2>/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
if [[ -z "$ready" ]]; then
  docker logs "${PROJECT}-proxy" 2>&1 | tail -20
  fail "the proxy did not open its socket within 30 seconds"
  report_results
fi

echo "test: what autoheal needs reaches Docker"
assert_status 200 GET "/containers/json?filters=%7B%22health%22%3A%5B%22unhealthy%22%5D%7D" "listing containers is answered"
assert_contains "$(request GET /containers/json)" stand-in-docker "the listing comes from the Docker socket"
assert_status 204 POST "/containers/0123abcdef/restart?t=10" "restarting a container is answered"
assert_status 200 GET /_ping "a ping is answered"

echo "test: everything else is refused by the proxy"
assert_status 403 POST /containers/create "creating a container"
assert_status 403 POST /v1.43/containers/create "creating a container, with an API version"
assert_status 403 POST /containers/0123abcdef/start "starting a container"
assert_status 403 POST /containers/0123abcdef/exec "running a command in a container"
assert_status 403 POST /containers/0123abcdef/update "updating a container"
assert_status 403 POST /containers/0123abcdef/attach "attaching to a container"
assert_status 403 POST /containers/0123abcdef/stop "stopping a container"
assert_status 403 GET /images/json "listing images"
assert_status 403 DELETE /containers/0123abcdef "deleting a container"
assert_status 403 DELETE /images/0123abcdef "deleting an image"
assert_status 403 DELETE /containers/0123abcdef/restart "a DELETE on an allowed path"

echo "test: the healthcheck reports whether Docker can be reached"
assert_eq CMD-SHELL "$(docker inspect --format '{{index .Config.Healthcheck.Test 0}}' "${PROJECT}-proxy")" \
  "the healthcheck is a shell command"
healthcheck=$(docker inspect --format '{{index .Config.Healthcheck.Test 1}}' "${PROJECT}-proxy")

status=0
run_healthcheck || status=$?
assert_exit_code 0 "$status" "it passes while Docker answers"

# Killed, not removed: its socket file stays, as a stopped Docker engine's does.
docker kill "${PROJECT}-stand-in" >/dev/null
status=0
run_healthcheck || status=$?
_TESTS=$((_TESTS+1))
if [[ "$status" != 0 ]]; then
  echo "  PASS: it fails once Docker has stopped answering"
else
  echo "  FAIL: it fails once Docker has stopped answering (got exit 0)"
  _FAILS=$((_FAILS+1))
fi

report_results
