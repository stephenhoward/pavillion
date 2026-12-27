#!/usr/bin/env bash
# Tests deploy.sh's config/local.yaml repair (ensure_local_yaml_readable)
# against a real Docker engine and real file ownership, which the docker shims
# in deploy_test.sh cannot show. Needs Linux, Docker Engine, passwordless sudo
# and setpriv; skips where one is missing, except in CI, where that fails.
#
# Files are created with explicit owners, never as the invoking account: on
# GitHub's runners that account is uid 1001, the same as the container user.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/lib.sh"

DOCKER_SOCKET=/var/run/docker.sock
# busybox 1.37, by digest, so every registry below serves the same image. They
# are tried in order, because any of them may rate-limit a shared CI address.
BASE_IMAGE=library/busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
BASE_REGISTRIES=(mirror.gcr.io docker.io public.ecr.aws/docker)

echo "deploy_container_test.sh"

missing=""
if [[ "$(uname)" != Linux ]]; then
  missing="needs Linux: other hosts do not enforce ownership on bind mounts"
elif ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
  missing="needs a Docker engine this account can use (docker info failed)"
elif [[ ! -S "$DOCKER_SOCKET" ]]; then
  missing="needs the Docker engine's socket at ${DOCKER_SOCKET}"
elif ! sudo -n true 2>/dev/null; then
  missing="needs passwordless sudo"
elif ! command -v setpriv >/dev/null; then
  missing="needs setpriv (util-linux)"
fi
if [[ -n "$missing" ]]; then
  skip_test "$missing"
  report_results
fi

# Not mktemp_dir: its parent is mode 700, so uid 1000 could not get in.
WS=$(mktemp -d /tmp/pavillion-deploy-container-test.XXXXXXXXXX) || exit 1
TEST_IMAGE="pavillion-deploy-container-test:${WS##*.}"

# Replaces lib.sh's EXIT trap, so it removes lib.sh's directory too.
cleanup() {
  docker image rm -f "$TEST_IMAGE" >/dev/null 2>&1
  sudo -n rm -rf -- "$WS"
  rm -rf -- "${_MKTEMP_ROOT}"
}
trap cleanup EXIT

# build_test_image: build TEST_IMAGE from the first registry that serves the
# base image. The 1001 group is named because busybox has no passwd entry for
# uid 1001, which would otherwise run with group 0.
build_test_image() {
  local registry output
  for registry in "${BASE_REGISTRIES[@]}"; do
    if output=$(docker build -t "$TEST_IMAGE" - 2>&1 <<EOF
FROM ${registry}/${BASE_IMAGE}
USER 1001:1001
EOF
    ); then
      return 0
    fi
    echo "$output"
    echo "  could not build the test image from ${registry}"
  done
  return 1
}

if ! build_test_image; then
  fail "could not build the test image from any registry"
  report_results
fi

# uid 1000 may not be able to reach the checkout (a runner's home directory is
# private), so it sources copies.
chmod 755 "$WS"
install -d -m 755 "${WS}/bin" "${WS}/bin/lib"
install -m 644 "${SCRIPT_DIR}/../deploy.sh" "${SCRIPT_DIR}/lib.sh" "${WS}/bin/"
install -m 644 "${SCRIPT_DIR}/../lib/manifest.sh" "${WS}/bin/lib/"

# Functions do not cross sudo, so the repair runs from a script of its own.
cat > "${WS}/repair.sh" <<'EOF'
#!/usr/bin/env bash
# repair.sh <workspace> <repo root> <image>
source "$1/bin/lib.sh"
DEPLOY="$1/bin/deploy.sh"
TEST_IMAGE="$3"
repair() {
  worker_image() { printf '%s\n' "$TEST_IMAGE"; }
  ensure_local_yaml_readable
}
with_deploy "$2" repair
EOF
chmod 644 "${WS}/repair.sh"

# as_owner <uid> <command...>: run a command as root, or as another uid that
# has only its own group and the Docker socket's. HOME is set because sudo's
# may be root's, where docker could not read its config.
as_owner() {
  local uid="$1"
  shift
  if [[ "$uid" == 0 ]]; then
    sudo -n env HOME="$WS" "$@"
  else
    sudo -n setpriv --reuid "$uid" --regid "$uid" --groups "$(stat -c %g "$DOCKER_SOCKET")" \
      env HOME="$WS" "$@"
  fi
}

# in_container <uid> <file> <command...>: run a command as <uid>:<uid> in a
# container with <file> mounted read-write at /f.
in_container() {
  local uid="$1" file="$2"
  shift 2
  docker run --rm --network none --user "${uid}:${uid}" \
    --mount "type=bind,src=${file},dst=/f" "$TEST_IMAGE" "$@" 2>&1
}

# check_repair <uid>: repair a mode 600 config/local.yaml owned by <uid>, as
# <uid>, then check who can read and write it.
check_repair() {
  local owner="$1"
  local root="${WS}/owner-${owner}"
  local file="${root}/config/local.yaml"
  local output status

  sudo -n install -d -o "$owner" -g "$owner" -m 755 "$root" "${root}/config"
  echo "dummy: original" > "${WS}/dummy.yaml"
  sudo -n install -o "$owner" -g "$owner" -m 600 "${WS}/dummy.yaml" "$file"
  assert_eq "${owner}:${owner} 600" "$(stat -c '%u:%g %a' "$file")" "the file starts private to uid ${owner}"

  # Exit 1 is the command's own failure; Docker's are 125 and up.
  status=0
  output=$(in_container 1001 "$file" cat /f) || status=$?
  assert_exit_code 1 "$status" "before the repair, uid 1001 cannot read the file"
  assert_contains "$output" "Permission denied" "before the repair, the read is refused by the file's mode"

  status=0
  output=$(as_owner "$owner" bash "${WS}/repair.sh" "$WS" "$root" "$TEST_IMAGE" 2>&1) || status=$?
  assert_exit_code 0 "$status" "the repair run as uid ${owner} succeeds"
  if [[ "$status" != 0 ]]; then echo "$output"; fi
  assert_eq "${owner}:1001 640" "$(stat -c '%u:%g %a' "$file")" "the file keeps its owner and is group 1001, mode 640"

  status=0
  output=$(in_container 1001 "$file" cat /f) || status=$?
  assert_exit_code 0 "$status" "uid 1001 can read the file"
  assert_eq "dummy: original" "$output" "uid 1001 reads the file's content"

  status=0
  output=$(in_container 1002 "$file" cat /f) || status=$?
  assert_exit_code 1 "$status" "uid 1002 cannot read the file"
  assert_contains "$output" "Permission denied" "uid 1002 is refused by the file's mode"

  status=0
  output=$(in_container 1001 "$file" sh -c 'echo "dummy: container" >> /f') || status=$?
  assert_exit_code 1 "$status" "uid 1001 cannot append to the file"
  assert_contains "$output" "Permission denied" "uid 1001's append is refused by the file's mode"

  status=0
  as_owner "$owner" sh -c 'echo "dummy: owner" >> "$1"' _ "$file" || status=$?
  assert_exit_code 0 "$status" "the owner, uid ${owner}, can append to the file"
  assert_eq $'dummy: original\ndummy: owner' "$(sudo -n cat "$file")" "only the owner's append is in the file"
}

echo "test: a file owned by uid 1000, repaired as uid 1000 through a root container"
check_repair 1000

echo "test: a file owned by root, repaired directly as root"
check_repair 0

report_results
