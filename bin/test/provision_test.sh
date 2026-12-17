#!/usr/bin/env bash
# Unit tests for bin/provision.sh.
#
# Provisioning only runs as root on a fresh server, so nothing here executes a
# real step. The script is sourced (its main() is guarded), every step that
# touches the host is replaced by a no-op, `su` runs the deploy command in the
# current user's shell, and bin/deploy.sh is a stub in a temp APP_DIR. What is
# left to test is the part that decides the operator's next move: whether a
# failed deploy stops provisioning, and what the closing summary tells them.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/lib.sh"

PROVISION="$(cd "${SCRIPT_DIR}/.." && pwd)/provision.sh"

assert_absent() {
  # assert_absent <haystack> <needle> <message>
  local haystack="$1"
  local needle="$2"
  local msg="${3:-assertion}"
  _TESTS=$((_TESTS+1))
  if [[ "$haystack" == *"$needle"* ]]; then
    echo "  FAIL: ${msg}"
    echo "    forbidden text is present: ${needle}"
    _FAILS=$((_FAILS+1))
  else
    echo "  PASS: ${msg}"
  fi
}

# Safety net: if a step this file does not stub ever reaches a privileged or
# networked command, it hits one of these and fails instead of touching the host.
STUB_BIN="$(mktemp_dir)"
for cmd in apt-get ufw systemctl useradd groupadd usermod sshd curl git docker openssl locale-gen update-locale; do
  printf '#!/bin/sh\necho "unexpected call: %s $*" >&2\nexit 99\n' "$cmd" > "${STUB_BIN}/${cmd}"
  chmod +x "${STUB_BIN}/${cmd}"
done

# run_provision <deploy_exit_code> <args...>
# Runs provision.sh's main() with every host step stubbed and a deploy.sh stub
# that exits with <deploy_exit_code>. The stub prints the arguments and
# COMPOSE_PROFILES it was given and writes an .env that sets no
# COMPOSE_PROFILES; that .env is printed, each line prefixed "env: ", when the
# run ends. app_dir is local to this function, which runs inside $(...), so
# the file has to be read here rather than by the caller. Prints combined
# output then EXIT:<code>.
run_provision() {
  local deploy_exit="$1"
  shift
  local app_dir
  app_dir="$(mktemp_dir)"
  mkdir -p "${app_dir}/bin"
  cat > "${app_dir}/bin/deploy.sh" <<EOF
#!/bin/sh
echo "deploy stub ran"
echo "deploy stub args: \$*"
echo "deploy stub profiles=[\${COMPOSE_PROFILES:-}]"
echo "PAVILLION_STUB_ENV=1" > "${app_dir}/.env"
exit ${deploy_exit}
EOF
  chmod +x "${app_dir}/bin/deploy.sh"

  (
    PATH="${STUB_BIN}:${PATH}"
    unset COMPOSE_PROFILES
    # shellcheck source=../provision.sh
    source "${PROVISION}"
    APP_DIR="${app_dir}"
    # An EXIT trap keeps the subshell's exit status and runs on both main's
    # exit and its return. The path is expanded now: by the time an exit from
    # inside main runs the trap, run_provision's locals are gone.
    # shellcheck disable=SC2064
    trap "if [ -f '${app_dir}/.env' ]; then sed 's/^/env: /' '${app_dir}/.env'; fi" EXIT
    preflight() { :; }
    configure_locale() { :; }
    create_deploy_user() { :; }
    harden_ssh() { :; }
    configure_firewall() { :; }
    install_docker() { :; }
    configure_docker_access() { :; }
    create_app_directory() { :; }
    install_webhook() { :; }
    clone_repo() { :; }
    create_runtime_directories() { :; }
    configure_staging() { echo "configure_staging stub ran"; }
    # su - <user> -c <command>
    su() { bash -c "$4"; }
    hostname() { echo "203.0.113.10"; }
    main "$@"
  ) 2>&1
  echo "EXIT:$?"
}

echo "provision_test.sh"

echo "test: a failed deploy.sh stops provisioning with a non-zero exit"
output=$(run_provision 1 --standalone --domain=events.example.org)
exit_code="${output##*EXIT:}"
assert_contains "$output" "deploy stub ran" "the deploy step ran"
if [[ "$exit_code" != "0" ]]; then
  echo "  PASS: provisioning exits non-zero (${exit_code})"
  _TESTS=$((_TESTS+1))
else
  fail "provisioning should exit non-zero when deploy.sh fails"
fi
assert_contains "$output" "Deploy had errors" "the deploy warning is printed"
assert_contains "$output" "re-run ./bin/deploy.sh as the deploy user from the install directory" "the deploy warning names re-running bin/deploy.sh"
assert_absent "$output" "Complete manually" "the deploy warning does not send the operator to finish by hand"
assert_absent "$output" "Deploy script completed" "no deploy success line after a failed deploy"
assert_absent "$output" "Provisioning Complete" "no completion banner after a failed deploy"
assert_absent "$output" "HTTPS for" "a failed deploy does not claim the app is running"

echo "test: --standalone passes the profile and the domain to deploy.sh"
output=$(run_provision 0 --standalone --domain=events.example.org)
assert_contains "$output" "deploy stub args: --non-interactive --domain=events.example.org" "deploy.sh gets --domain"
assert_contains "$output" "deploy stub profiles=[standalone]" "deploy.sh gets COMPOSE_PROFILES=standalone"

echo "test: without --standalone, deploy.sh gets no profile"
output=$(run_provision 0 --domain=events.example.org)
assert_contains "$output" "deploy stub args: --non-interactive --domain=events.example.org" "deploy.sh gets --domain"
assert_contains "$output" "deploy stub profiles=[]" "deploy.sh gets no COMPOSE_PROFILES"

echo "test: provisioning leaves .env to deploy.sh"
output=$(run_provision 0 --standalone --domain=events.example.org)
assert_contains "$output" "env: PAVILLION_STUB_ENV=1" "the .env deploy.sh wrote is read back"
assert_absent "$output" "env: COMPOSE_PROFILES=" "provision.sh does not append COMPOSE_PROFILES to .env"

echo "test: deploy.sh exiting 5 says the app runs but HTTPS is not served"
output=$(run_provision 5 --standalone --domain=events.example.org)
exit_code="${output##*EXIT:}"
assert_eq "1" "$exit_code" "provisioning exits 1"
assert_contains "$output" "The app is running, but HTTPS for events.example.org is not served yet" "the running-but-not-HTTPS message is printed"
assert_absent "$output" "Deploy had errors" "the generic deploy warning is not printed"
assert_absent "$output" "Provisioning Complete" "no completion banner"
assert_absent "$output" "Deploy script completed" "no deploy success line"
assert_absent "$output" "staging webhook" "no staging line without --staging"

echo "test: with --staging, deploy.sh exiting 5 says the webhook still needs setting up"
output=$(run_provision 0 --staging --standalone --domain=events.example.org)
assert_contains "$output" "configure_staging stub ran" "control: a successful staging deploy configures staging"
output=$(run_provision 5 --staging --standalone --domain=events.example.org)
exit_code="${output##*EXIT:}"
assert_eq "1" "$exit_code" "provisioning exits 1"
assert_contains "$output" "The staging webhook was not configured because HTTPS is not served yet" "the staging line is printed"
assert_absent "$output" "configure_staging stub ran" "configure_staging is not called"
assert_absent "$output" "Provisioning Complete" "no completion banner"

echo "test: deploy.sh exiting 1 keeps the generic failure path"
output=$(run_provision 1 --standalone --domain=events.example.org)
exit_code="${output##*EXIT:}"
assert_eq "1" "$exit_code" "provisioning exits 1"
assert_contains "$output" "bin/deploy.sh failed." "the deploy error is printed"

echo "test: a successful deploy prints the next steps the guide gives"
output=$(run_provision 0 --standalone --domain=events.example.org)
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "provisioning exits 0"
assert_contains "$output" "Provisioning Complete" "completion banner is printed"
assert_absent "$output" "docker compose up -d" "summary does not tell the operator to start the stack"
assert_contains "$output" "https://events.example.org" "summary names the instance URL"
assert_contains "$output" "serving https://events.example.org" "standalone summary says https is being served"
assert_absent "$output" "fetching a TLS certificate" "standalone summary does not say the certificate is pending"
assert_absent "$output" "certificate is issued" "standalone summary does not warn of a slow first load"

echo "test: the summary without --standalone says nothing about a certificate"
output=$(run_provision 0 --domain=events.example.org)
assert_contains "$output" "Provisioning Complete" "completion banner is printed"
assert_contains "$output" "once your own reverse proxy is in place" "summary says to open the address once the operator's proxy is in place"
assert_absent "$output" "certificate" "no certificate claim without --standalone"
assert_contains "$output" 'docker compose logs app | grep "Setup token"' "summary gives the guide's setup-token command"
assert_contains "$output" ".env" "summary lists .env for backup"
assert_contains "$output" "secrets/" "summary lists secrets/ for backup"
assert_contains "$output" "config/local.yaml" "summary lists config/local.yaml for backup"

echo "test: a --domain with shell metacharacters is refused before any step runs"
for bad in 'x.org;touch /tmp/pv-injected' 'a b.org' '$(id).org' 'Events.Example.org'; do
  output=$(run_provision 0 --standalone "--domain=${bad}")
  exit_code="${output##*EXIT:}"
  if [[ "$exit_code" != "0" ]]; then
    echo "  PASS: '${bad}' exits non-zero (${exit_code})"
    _TESTS=$((_TESTS+1))
  else
    fail "'${bad}' should be refused"
  fi
  assert_contains "$output" "Invalid domain" "'${bad}' is named invalid"
  assert_absent "$output" "deploy stub ran" "deploy.sh does not run for '${bad}'"
  assert_absent "$output" "Server Provisioning" "no step banner is printed for '${bad}'"
done

echo "test: create_runtime_directories creates media storage and leaves backups to deploy.sh"
runtime_app_dir="$(mktemp_dir)"
output=$(
  exec 2>&1
  PATH="${STUB_BIN}:${PATH}"
  # shellcheck source=../provision.sh
  source "${PROVISION}"
  APP_DIR="${runtime_app_dir}"
  # A test run need not be root, where the real chown to uid 1001 fails.
  chown() { :; }
  create_runtime_directories
)
assert_eq "0" "$?" "create_runtime_directories succeeds"
assert_eq "storage" "$(ls -A "${runtime_app_dir}")" "storage/ is the only directory created"
assert_eq "media" "$(ls -A "${runtime_app_dir}/storage" 2>/dev/null)" "storage/media is created"
assert_absent "$output" "backups" "no line claims a backups directory"

echo "test: every apt-get call runs non-interactively"
apt_calls=$(grep -cE '^[^#]*apt-get ' "${PROVISION}")
noninteractive_calls=$(grep -cE '^[^#]*DEBIAN_FRONTEND=noninteractive apt-get ' "${PROVISION}")
if [[ "$apt_calls" -gt 0 ]]; then
  echo "  PASS: found ${apt_calls} apt-get calls"
  _TESTS=$((_TESTS+1))
else
  fail "no apt-get calls found; the check is not looking at the script"
fi
assert_eq "$apt_calls" "$noninteractive_calls" "every apt-get call sets DEBIAN_FRONTEND=noninteractive"

report_results
