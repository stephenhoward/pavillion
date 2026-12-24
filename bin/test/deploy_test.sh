#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/lib.sh"

DEPLOY="${SCRIPT_DIR}/../deploy.sh"
FIXTURES="${SCRIPT_DIR}/fixtures"

echo "deploy_test.sh"

echo "test: --help prints usage"
output=$("${DEPLOY}" --help 2>&1)
assert_contains "$output" "deploy.sh" "help output mentions the script name"
assert_contains "$output" "--non-interactive" "help output mentions --non-interactive"
assert_contains "$output" "--skip-git-pull" "help output lists --skip-git-pull"
assert_contains "$output" "--domain" "help output lists --domain"
assert_contains "$output" "BACKUP_HOST_DIR" "help output documents BACKUP_HOST_DIR"
assert_contains "$output" "config/local.yaml access:" "help output documents who can read config/local.yaml"
assert_contains "$output" "--health-timeout" "help output lists --health-timeout, the flag after the settings text"
assert_contains "$output" "never sourced or evaled" "help output states the .env parsing rule"

echo "test: unknown flag exits non-zero"
output=$("${DEPLOY}" --bogus 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "1" "$exit_code" "unknown flag exits 1"
assert_contains "$output" "unknown" "error message mentions unknown flag"

# ---- secret resolution tests ----

# Create a temp workspace that mimics a repo root.
setup_workspace() {
  local ws="$1"
  local env_fixture="$2"
  mkdir -p "${ws}/bin/lib" "${ws}/secrets"
  cp "${SCRIPT_DIR}/../lib/manifest.sh" "${ws}/bin/lib/"
  cp "${SCRIPT_DIR}/../deploy.sh" "${ws}/bin/"
  chmod +x "${ws}/bin/deploy.sh"
  if [[ -n "$env_fixture" ]]; then
    cp "${env_fixture}" "${ws}/.env"
  fi
}

# use_existing_backup_dir <ws>: create <ws>/backups and point the .env's
# BACKUP_HOST_DIR at it, so a run that reaches docker finds the directory in
# place and creates nothing.
use_existing_backup_dir() {
  mkdir "$1/backups"
  printf 'BACKUP_HOST_DIR=%s\n' "$1/backups" >> "$1/.env"
}

echo "test: --diff-only reports missing secret names"
tmp=$(mktemp_dir)
setup_workspace "$tmp" "${FIXTURES}/env_missing_one"
# Note: use `printf` not `echo` — `\t` interpretation in echo varies by shell/platform.
{
  printf 'JWT_SECRET\topenssl_rand_base64_32\tstable\tA.\n'
  printf 'SESSION_SECRET\topenssl_rand_base64_32\tstable\tB.\n'
  printf 'DB_PASSWORD\topenssl_rand_base64_32\tstable\tC.\n'
  printf 'EMAIL_HASH_SECRET\topenssl_rand_base64_32\tstable\tD.\n'
  printf 'ENCRYPTION_KEY\topenssl_rand_hex_32\tstable\tE.\n'
} > "${tmp}/bin/deploy-manifest.tsv"
output=$(cd "$tmp" && bash bin/deploy.sh --diff-only 2>&1 || true)
assert_contains "$output" "ENCRYPTION_KEY" "diff reports the missing secret"

echo "test: generate_secret emits base64-32 for openssl_rand_base64_32"
out=$(cd "$tmp" && bash bin/deploy.sh --generate=openssl_rand_base64_32 2>&1)
# base64-32 secrets are ~44 characters long.
len=${#out}
if (( len < 40 || len > 48 )); then
  fail "base64-32 length out of range: ${len} (${out})"
else
  echo "  PASS: base64-32 generator emits a ~44-char string"
  _TESTS=$((_TESTS+1))
fi

echo "test: generate_secret emits hex-64 for openssl_rand_hex_32"
out=$(cd "$tmp" && bash bin/deploy.sh --generate=openssl_rand_hex_32 2>&1)
len=${#out}
# hex-64 is exactly 64 hex chars.
if (( len != 64 )); then
  fail "hex-64 length should be 64, got ${len}"
else
  echo "  PASS: hex-64 generator emits a 64-char string"
  _TESTS=$((_TESTS+1))
fi

echo "test: resolve_missing auto-generates 'regenerable' silently"
# Use a fixture manifest with one regenerable secret missing from .env.
{
  printf 'JWT_SECRET\topenssl_rand_base64_32\tstable\tA.\n'
  printf 'IMPORT_HMAC\topenssl_rand_base64_32\tregenerable\tB.\n'
} > "${tmp}/bin/deploy-manifest.tsv"
cat > "${tmp}/.env" <<'EOF'
JWT_SECRET=existing
EOF
# Ensure prior state from earlier tests is cleared.
rm -f "${tmp}/.deploy-state"
rm -rf "${tmp}/secrets"
mkdir -p "${tmp}/secrets"
output=$(cd "$tmp" && bash bin/deploy.sh --resolve-only 2>&1)
assert_contains "$output" "IMPORT_HMAC" "output mentions the auto-generated secret"
# Verify .env now contains the new secret.
if grep -q "^IMPORT_HMAC=" "${tmp}/.env"; then
  echo "  PASS: .env updated with IMPORT_HMAC"
  _TESTS=$((_TESTS+1))
else
  fail ".env should contain IMPORT_HMAC after resolve"
fi
# Verify secrets/import_hmac.txt exists with mode 600.
if [[ -f "${tmp}/secrets/import_hmac.txt" ]]; then
  if [[ "$(uname)" == "Darwin" ]]; then
    perms=$(stat -f "%Lp" "${tmp}/secrets/import_hmac.txt")
  else
    perms=$(stat -c "%a" "${tmp}/secrets/import_hmac.txt")
  fi
  assert_eq "600" "$perms" "secrets/import_hmac.txt is mode 600"
else
  fail "secrets/import_hmac.txt should exist"
fi

echo "test: resolve_missing auto-generates a NEWLY-INTRODUCED 'stable' secret (not in .deploy-state)"
# Pre-seed .deploy-state with one secret; the manifest declares two; the second
# is stable but has never been provisioned. It should auto-generate without prompting.
rm -rf "${tmp}/secrets" "${tmp}/.deploy-state"
mkdir -p "${tmp}/secrets"
cat > "${tmp}/.env" <<'EOF'
JWT_SECRET=existing
EOF
cat > "${tmp}/.deploy-state" <<'EOF'
# managed by bin/deploy.sh
JWT_SECRET
EOF
{
  printf 'JWT_SECRET\topenssl_rand_base64_32\tstable\tA.\n'
  printf 'NEW_STABLE_SECRET\topenssl_rand_base64_32\tstable\tNewly introduced this release.\n'
} > "${tmp}/bin/deploy-manifest.tsv"
output=$(cd "$tmp" && bash bin/deploy.sh --non-interactive --resolve-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "exit 0 when missing stable secret is newly-introduced (not in .deploy-state)"
assert_contains "$output" "newly-introduced" "log message identifies it as newly-introduced"
if grep -q "^NEW_STABLE_SECRET=" "${tmp}/.env"; then
  echo "  PASS: .env updated with NEW_STABLE_SECRET"
  _TESTS=$((_TESTS+1))
else
  fail ".env should contain NEW_STABLE_SECRET"
fi
if grep -qx "NEW_STABLE_SECRET" "${tmp}/.deploy-state"; then
  echo "  PASS: .deploy-state recorded NEW_STABLE_SECRET"
  _TESTS=$((_TESTS+1))
else
  fail ".deploy-state should now include NEW_STABLE_SECRET"
fi

echo "test: resolve_missing bails on PREVIOUSLY-PROVISIONED 'stable' missing in non-interactive mode"
# Seed .deploy-state with the secret name to simulate "admin had it but lost it".
rm -rf "${tmp}/secrets"
mkdir -p "${tmp}/secrets"
: > "${tmp}/.env"
cat > "${tmp}/.deploy-state" <<'EOF'
# managed by bin/deploy.sh
JWT_SECRET
EOF
{
  printf 'JWT_SECRET\topenssl_rand_base64_32\tstable\tA.\n'
} > "${tmp}/bin/deploy-manifest.tsv"
output=$(cd "$tmp" && bash bin/deploy.sh --non-interactive --resolve-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "2" "$exit_code" "exit 2 when previously-provisioned stable secret is missing in non-interactive mode"
assert_contains "$output" "JWT_SECRET" "error names the missing stable secret"
assert_contains "$output" "previously provisioned" "error explains the secret was previously provisioned"

# ---- interactive stable-secret recovery tests ----
#
# These tests cover the highest-risk path in deploy.sh: when a 'stable' secret
# is missing from .env but recorded in .deploy-state, an interactive operator
# is prompted to either paste the original value or type GENERATE. A bug here
# silently destroys encrypted credentials in production, so the path needs
# explicit coverage.
#
# bin/deploy.sh auto-flips to NON_INTERACTIVE when stdin is not a TTY (for
# safety in CI). To exercise the interactive branch from a test we set
# DEPLOY_FORCE_INTERACTIVE=1, which is the test-only escape hatch documented
# alongside that auto-flip in deploy.sh.

setup_recovery_workspace() {
  # Build a workspace where JWT_SECRET is recorded as previously-provisioned
  # but missing from .env, forcing the resolve_missing 'stable' interactive
  # prompt. Echoes the workspace dir on stdout.
  local ws
  ws=$(mktemp_dir)
  setup_workspace "$ws" ""
  : > "${ws}/.env"
  cat > "${ws}/.deploy-state" <<DSEOF
# managed by bin/deploy.sh
JWT_SECRET
DSEOF
  printf 'JWT_SECRET\topenssl_rand_base64_32\tstable\tTest JWT secret.\n' \
    > "${ws}/bin/deploy-manifest.tsv"
  echo "$ws"
}

echo "test: resolve_missing interactive: typing GENERATE creates a fresh secret"
tmp_recover_gen=$(setup_recovery_workspace)
output=$(cd "$tmp_recover_gen" && \
  printf 'GENERATE\n' | DEPLOY_FORCE_INTERACTIVE=1 bash bin/deploy.sh --resolve-only 2>&1; \
  echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "GENERATE keyword causes resolve_missing to exit 0"
assert_contains "$output" "Generated new JWT_SECRET" "log records that a new value was generated"
if grep -q "^JWT_SECRET=" "${tmp_recover_gen}/.env"; then
  echo "  PASS: .env now contains JWT_SECRET"
  _TESTS=$((_TESTS+1))
else
  fail ".env should contain JWT_SECRET after GENERATE"
fi
# Recovered value must be non-empty and not the literal sentinel.
recovered_gen=$(grep '^JWT_SECRET=' "${tmp_recover_gen}/.env" | head -n1 | cut -d= -f2-)
if [[ -n "$recovered_gen" && "$recovered_gen" != "GENERATE" ]]; then
  echo "  PASS: generated JWT_SECRET is a real value (not the GENERATE keyword)"
  _TESTS=$((_TESTS+1))
else
  fail "generated JWT_SECRET should be a real value, got: ${recovered_gen}"
fi

echo "test: resolve_missing interactive: pasted value is stored verbatim"
tmp_recover_paste=$(setup_recovery_workspace)
PASTED='pasted-secret-12345'
output=$(cd "$tmp_recover_paste" && \
  printf '%s\n' "$PASTED" | DEPLOY_FORCE_INTERACTIVE=1 bash bin/deploy.sh --resolve-only 2>&1; \
  echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "pasted value causes resolve_missing to exit 0"
recovered_paste=$(grep '^JWT_SECRET=' "${tmp_recover_paste}/.env" | head -n1 | cut -d= -f2-)
assert_eq "$PASTED" "$recovered_paste" "pasted value lands verbatim in .env"
# The paste path must NOT log "Generated new" — that would mean we silently
# regenerated when the operator was trying to restore.
if [[ "$output" != *"Generated new JWT_SECRET"* ]]; then
  echo "  PASS: paste path did not regenerate the secret"
  _TESTS=$((_TESTS+1))
else
  fail "paste path should not have generated a new secret"
fi

echo "test: resolve_missing interactive: empty input aborts with non-zero exit"
tmp_recover_empty=$(setup_recovery_workspace)
output=$(cd "$tmp_recover_empty" && \
  printf '\n' | DEPLOY_FORCE_INTERACTIVE=1 bash bin/deploy.sh --resolve-only 2>&1; \
  echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
# resolve_missing returns 2 on stable-secret failure (any non-zero is a
# correct fail-safe; we assert the documented code).
assert_eq "2" "$exit_code" "empty input aborts with exit 2"
assert_contains "$output" "Empty response" "error message identifies the empty input"
# .env must NOT contain JWT_SECRET — the script has to fail closed rather
# than write garbage.
if ! grep -q "^JWT_SECRET=" "${tmp_recover_empty}/.env"; then
  echo "  PASS: .env unchanged after empty-input abort"
  _TESTS=$((_TESTS+1))
else
  fail ".env should NOT contain JWT_SECRET after empty-input abort"
fi

echo "test: deploy_state_init seeds from .env when .deploy-state is absent (one-time migration)"
rm -rf "${tmp}/secrets" "${tmp}/.deploy-state"
mkdir -p "${tmp}/secrets"
cat > "${tmp}/.env" <<'EOF'
JWT_SECRET=existing
SESSION_SECRET=existing
EOF
{
  printf 'JWT_SECRET\topenssl_rand_base64_32\tstable\tA.\n'
  printf 'SESSION_SECRET\topenssl_rand_base64_32\tstable\tB.\n'
} > "${tmp}/bin/deploy-manifest.tsv"
output=$(cd "$tmp" && bash bin/deploy.sh --non-interactive --resolve-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "exit 0: nothing missing, deploy-state seeded silently"
if [[ -f "${tmp}/.deploy-state" ]]; then
  echo "  PASS: .deploy-state created"
  _TESTS=$((_TESTS+1))
else
  fail ".deploy-state should exist"
fi
if grep -qx "JWT_SECRET" "${tmp}/.deploy-state"; then
  echo "  PASS: .deploy-state seeded with JWT_SECRET"
  _TESTS=$((_TESTS+1))
else
  fail "JWT_SECRET should be in seeded .deploy-state"
fi
if grep -qx "SESSION_SECRET" "${tmp}/.deploy-state"; then
  echo "  PASS: .deploy-state seeded with SESSION_SECRET"
  _TESTS=$((_TESTS+1))
else
  fail "SESSION_SECRET should be in seeded .deploy-state"
fi

# ---- install-mode tests ----

echo "test: install mode non-interactive requires --domain"
tmp2=$(mktemp_dir)
setup_workspace "$tmp2" ""
cp "${SCRIPT_DIR}/../deploy-manifest.tsv" "${tmp2}/bin/"
# Provide a local.yaml.example with the substitution target.
mkdir -p "${tmp2}/config"
echo 'domain: "pavillion.example.org"' > "${tmp2}/config/local.yaml.example"

output=$(cd "$tmp2" && bash bin/deploy.sh --non-interactive --install-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "1" "$exit_code" "install mode without --domain fails in non-interactive mode"
assert_contains "$output" "--domain" "error message mentions --domain"

echo "test: install mode non-interactive with --domain succeeds"
output=$(cd "$tmp2" && bash bin/deploy.sh --non-interactive --domain=test.example.org --install-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "install with --domain succeeds (exit 0)"
# Verify local.yaml was created with the domain substituted.
if grep -q "test.example.org" "${tmp2}/config/local.yaml"; then
  echo "  PASS: local.yaml contains substituted domain"
  _TESTS=$((_TESTS+1))
else
  fail "local.yaml should contain test.example.org"
fi
if [[ "$(uname)" == "Darwin" ]]; then
  perms=$(stat -f "%Lp" "${tmp2}/config/local.yaml")
else
  perms=$(stat -c "%a" "${tmp2}/config/local.yaml")
fi
assert_eq "600" "$perms" "config/local.yaml is mode 600"

echo "test: install mode leaves existing config/local.yaml untouched"
tmp2b=$(mktemp_dir)
setup_workspace "$tmp2b" ""
cp "${SCRIPT_DIR}/../deploy-manifest.tsv" "${tmp2b}/bin/"
mkdir -p "${tmp2b}/config"
echo 'domain: "pavillion.example.org"' > "${tmp2b}/config/local.yaml.example"
echo 'domain: "preexisting.example.org"' > "${tmp2b}/config/local.yaml"
output=$(cd "$tmp2b" && bash bin/deploy.sh --non-interactive --domain=test.example.org --install-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "install with existing local.yaml succeeds (exit 0)"
assert_contains "$output" "already exists" "warns that local.yaml already exists"
if grep -q "preexisting.example.org" "${tmp2b}/config/local.yaml"; then
  echo "  PASS: existing local.yaml left untouched"
  _TESTS=$((_TESTS+1))
else
  fail "existing local.yaml should not have been overwritten"
fi

echo "test: install mode errors when local.yaml.example is missing"
tmp2c=$(mktemp_dir)
setup_workspace "$tmp2c" ""
cp "${SCRIPT_DIR}/../deploy-manifest.tsv" "${tmp2c}/bin/"
# Intentionally do NOT create config/local.yaml.example
output=$(cd "$tmp2c" && bash bin/deploy.sh --non-interactive --domain=test.example.org --install-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "1" "$exit_code" "install fails when local.yaml.example is missing"
assert_contains "$output" "local.yaml.example" "error mentions local.yaml.example"

# ---- upgrade-mode git pull tests ----

echo "test: upgrade mode fails on dirty working tree"
tmp3=$(mktemp_dir)
setup_workspace "$tmp3" "${FIXTURES}/env_complete"
cp "${SCRIPT_DIR}/../deploy-manifest.tsv" "${tmp3}/bin/"
# Init a git repo with an uncommitted change.
(cd "$tmp3" && git init -q && git config user.email "t@e.co" && git config user.name "t" && \
   echo "initial" > file.txt && git add . && git commit -qm "initial" && \
   echo "change" >> file.txt)

output=$(cd "$tmp3" && bash bin/deploy.sh --non-interactive --git-pull-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "3" "$exit_code" "dirty tree fails with exit 3"
assert_contains "$output" "working tree" "error mentions the dirty tree"

echo "test: upgrade mode honors --skip-git-pull"
# Reset the dirty tree fixture to a clean one first for this test.
(cd "$tmp3" && git checkout -q -- file.txt)
output=$(cd "$tmp3" && bash bin/deploy.sh --non-interactive --skip-git-pull --git-pull-only 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "--skip-git-pull bypasses the pull and the dirty-tree check (exit 0)"

# ---- docker / health-check tests (using shims) ----

# write_deploy_shims <ws> <docker log> <curl log>: install logging docker and
# curl shims in <ws>/shim, and id, getent, chown and chgrp shims so that no case
# depends on the account the tests run as. The heredocs are unquoted so the
# paths are interpolated into the shims themselves.
#   docker: logs every call; on `compose up` copies .env to <ws>/env_at_up;
#     answers `compose logs ... caddy` with the file SHIM_CADDY_LOG names,
#     `compose config --images` with postgres then the application image (as
#     real Compose lists them; postgres alone when SHIM_NO_WORKER_IMAGE is
#     set), and `volume inspect` with SHIM_VOLUME_DEVICE, which may be empty,
#     or a failure (no volume) when that is unset. A `run` whose entrypoint is
#     chown exits SHIM_RUN_CHOWN_EXIT, and one whose entrypoint is sh (the
#     write test) SHIM_RUN_WRITE_EXIT, both 0 by default. One whose entrypoint
#     is cat (the config/local.yaml read check) exits with the next value of
#     the comma list SHIM_RUN_CAT_EXITS, counted in <ws>/cat_calls, or 0 once
#     the list is used up or unset; it prints "shim file contents" on stdout,
#     and a Docker error on stderr when that value is 125. One whose
#     entrypoint is chgrp exits SHIM_RUN_CHGRP_EXIT (default 0). Everything
#     else succeeds silently.
#   id: uid SHIM_UID (default 4242), gid 4243, user name operator.
#   getent: `passwd 1001` prints SHIM_PASSWD_1001, `passwd` SHIM_PASSWD and
#     `group` SHIM_GROUP; exits 2 (not found) when that is unset.
#   chown: logs the call to the docker log, so the two can be ordered, and
#     exits SHIM_CHOWN_EXIT (default 0) without changing ownership.
#   chgrp: the same, exiting SHIM_CHGRP_EXIT (default 0).
#   mkdir: the real one, except that SHIM_MKDIR_NO_SETGID=1 makes -m drop the
#     setuid/setgid/sticky digit, as the uutils mkdir of Ubuntu 26.04 does.
#   chmod: the real one, except that setting mode SHIM_CHMOD_MODE (default
#     2750) exits SHIM_CHMOD_EXIT instead, when that is set. Calls setting g=
#     or g=r are logged to the docker log, failing ones included.
#   sed: the real one, except that when SHIM_SED_EXIT is set and the last
#     argument is config/local.yaml.example, it prints one partial line and
#     exits SHIM_SED_EXIT.
#   mv: the real one, except that when the last argument is
#     config/local.yaml, it writes the source to <ws>/mv_source and, when
#     SHIM_MV_EXIT is set, moves nothing and exits SHIM_MV_EXIT.
#   curl: logs every call; an https:// URL (the proxy check) exits
#     SHIM_PROXY_EXIT, an http:// URL (the health poll) SHIM_HEALTH_EXIT,
#     both 0 by default.
write_deploy_shims() {
  local ws="$1" docker_log="$2" curl_log="$3"
  mkdir -p "${ws}/shim"
  cat > "${ws}/shim/docker" <<EOF
#!/usr/bin/env bash
echo "docker \$*" >> "${docker_log}"
case "\${1:-} \${2:-}" in
  "compose up")
    if [[ -f "${ws}/.env" ]]; then cp "${ws}/.env" "${ws}/env_at_up"; fi ;;
  "compose logs")
    if [[ " \$* " == *" caddy "* && -n "\${SHIM_CADDY_LOG:-}" ]]; then cat "\${SHIM_CADDY_LOG}"; fi ;;
  "compose config")
    echo 'postgres:17'
    if [[ -z "\${SHIM_NO_WORKER_IMAGE:-}" ]]; then echo 'ghcr.io/stephenhoward/pavillion:latest'; fi ;;
  "volume inspect")
    if [[ -z "\${SHIM_VOLUME_DEVICE+set}" ]]; then exit 1; fi
    echo "\${SHIM_VOLUME_DEVICE}" ;;
  "run "*)
    case " \$* " in
      *" --entrypoint chown "*) exit "\${SHIM_RUN_CHOWN_EXIT:-0}" ;;
      *" --entrypoint sh "*)    exit "\${SHIM_RUN_WRITE_EXIT:-0}" ;;
      *" --entrypoint chgrp "*) exit "\${SHIM_RUN_CHGRP_EXIT:-0}" ;;
      *" --entrypoint cat "*)
        calls=\$(cat "${ws}/cat_calls" 2>/dev/null || echo 0)
        echo "\$((calls+1))" > "${ws}/cat_calls"
        IFS=, read -r -a exits <<< "\${SHIM_RUN_CAT_EXITS:-}"
        echo 'shim file contents'
        if [[ "\${exits[calls]:-0}" == 125 ]]; then echo 'docker: shim daemon error' >&2; fi
        exit "\${exits[calls]:-0}" ;;
    esac ;;
esac
exit 0
EOF
  cat > "${ws}/shim/id" <<EOF
#!/usr/bin/env bash
case "\${1:-}" in
  -u)  echo "\${SHIM_UID:-4242}" ;;
  -g)  echo 4243 ;;
  -un) echo operator ;;
  *)   exit 1 ;;
esac
EOF
  cat > "${ws}/shim/getent" <<EOF
#!/usr/bin/env bash
case "\$*" in
  "passwd 1001") entry="\${SHIM_PASSWD_1001:-}" ;;
  passwd)        entry="\${SHIM_PASSWD:-}" ;;
  "group "*)     entry="\${SHIM_GROUP:-}" ;;
  *)             exit 1 ;;
esac
[[ -n "\$entry" ]] || exit 2
echo "\$entry"
EOF
  cat > "${ws}/shim/chown" <<EOF
#!/usr/bin/env bash
echo "chown \$*" >> "${docker_log}"
exit "\${SHIM_CHOWN_EXIT:-0}"
EOF
  cat > "${ws}/shim/chgrp" <<EOF
#!/usr/bin/env bash
echo "chgrp \$*" >> "${docker_log}"
exit "\${SHIM_CHGRP_EXIT:-0}"
EOF
  cat > "${ws}/shim/mkdir" <<EOF
#!/usr/bin/env bash
if [[ -n "\${SHIM_MKDIR_NO_SETGID:-}" && "\${1:-}" == -m && "\${2:-}" =~ ^[0-7]{4}\$ ]]; then
  mode="\${2:1}"
  shift 2
  set -- -m "\$mode" "\$@"
fi
exec "$(command -v mkdir)" "\$@"
EOF
  cat > "${ws}/shim/chmod" <<EOF
#!/usr/bin/env bash
case "\${1:-}" in
  g=|g=r) echo "chmod \$*" >> "${docker_log}" ;;
esac
if [[ -n "\${SHIM_CHMOD_EXIT:-}" && "\${1:-}" == "\${SHIM_CHMOD_MODE:-2750}" ]]; then exit "\${SHIM_CHMOD_EXIT}"; fi
exec "$(command -v chmod)" "\$@"
EOF
  cat > "${ws}/shim/sed" <<EOF
#!/usr/bin/env bash
if [[ -n "\${SHIM_SED_EXIT:-}" && "\${!#}" == */config/local.yaml.example ]]; then
  echo '# partial'
  exit "\${SHIM_SED_EXIT}"
fi
exec "$(command -v sed)" "\$@"
EOF
  cat > "${ws}/shim/mv" <<EOF
#!/usr/bin/env bash
if [[ "\${!#}" == */config/local.yaml ]]; then
  echo "\${@: -2:1}" > "${ws}/mv_source"
  if [[ -n "\${SHIM_MV_EXIT:-}" ]]; then exit "\${SHIM_MV_EXIT}"; fi
fi
exec "$(command -v mv)" "\$@"
EOF
  cat > "${ws}/shim/curl" <<EOF
#!/usr/bin/env bash
echo "curl \$*" >> "${curl_log}"
for arg in "\$@"; do
  case "\$arg" in
    https://*) exit "\${SHIM_PROXY_EXIT:-0}" ;;
    http://*)  exit "\${SHIM_HEALTH_EXIT:-0}" ;;
  esac
done
exit 0
EOF
  chmod +x "${ws}/shim/"*
}

echo "test: docker ops call the expected commands (shim)"
tmp4=$(mktemp_dir)
setup_workspace "$tmp4" "${FIXTURES}/env_complete"
use_existing_backup_dir "$tmp4"
cp "${SCRIPT_DIR}/../deploy-manifest.tsv" "${tmp4}/bin/"
# Per-test workspace paths for shim state. Keeping these inside ${tmp4} (as
# opposed to a fixed /tmp path) avoids cross-talk between parallel CI runs and
# leaves no residue between local invocations.
DOCKER_LOG="${tmp4}/deploy_test_docker.log"
CURL_LOG="${tmp4}/deploy_test_curl.log"
CURL_STATE="${tmp4}/deploy_test_curl_state"
write_deploy_shims "$tmp4" "$DOCKER_LOG" "$CURL_LOG"

rm -f "${DOCKER_LOG}" "${CURL_LOG}"

output=$(cd "$tmp4" && PATH="${tmp4}/shim:${PATH}" bash bin/deploy.sh --non-interactive --docker-only --health-timeout=5 2>&1; echo "EXIT:$?")
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "docker-only path exits 0 with successful shims"
assert_contains "$(cat "${DOCKER_LOG}")" "compose pull" "docker compose pull was invoked"
assert_contains "$(cat "${DOCKER_LOG}")" "compose up -d" "docker compose up -d was invoked"

echo "test: health check polls until success"
# Simulate curl failing twice then succeeding. CURL_STATE is interpolated
# into the heredoc so each test gets its own counter file.
cat > "${tmp4}/shim/curl" <<EOF
#!/usr/bin/env bash
STATE_FILE="${CURL_STATE}"
count=\$(cat "\$STATE_FILE" 2>/dev/null || echo 0)
count=\$((count+1))
echo "\$count" > "\$STATE_FILE"
if (( count < 3 )); then
  exit 7   # connection refused
fi
exit 0
EOF
chmod +x "${tmp4}/shim/curl"
rm -f "${CURL_STATE}" "${DOCKER_LOG}"
output=$(cd "$tmp4" && PATH="${tmp4}/shim:${PATH}" bash bin/deploy.sh --non-interactive --docker-only --health-timeout=10 2>&1; echo "EXIT:$?")
exit_code="${output##*EXIT:}"
assert_eq "0" "$exit_code" "health check succeeds after initial failures"

echo "test: health check URL follows APP_PORT (bare port, host:port, default)"
cat > "${tmp4}/shim/curl" <<EOF
#!/usr/bin/env bash
echo "curl \$*" >> "${CURL_LOG}"
exit 0
EOF
chmod +x "${tmp4}/shim/curl"
rm -f "${CURL_LOG}"
(cd "$tmp4" && APP_PORT=8080 PATH="${tmp4}/shim:${PATH}" bash bin/deploy.sh --non-interactive --docker-only --health-timeout=5 >/dev/null 2>&1)
assert_contains "$(cat "${CURL_LOG}")" "http://localhost:8080/health" "bare APP_PORT polls localhost on that port"
rm -f "${CURL_LOG}"
(cd "$tmp4" && APP_PORT=127.0.0.1:3000 PATH="${tmp4}/shim:${PATH}" bash bin/deploy.sh --non-interactive --docker-only --health-timeout=5 >/dev/null 2>&1)
assert_contains "$(cat "${CURL_LOG}")" "http://127.0.0.1:3000/health" "host:port APP_PORT polls that host and port"
rm -f "${CURL_LOG}"
(cd "$tmp4" && unset APP_PORT && PATH="${tmp4}/shim:${PATH}" bash bin/deploy.sh --non-interactive --docker-only --health-timeout=5 >/dev/null 2>&1)
assert_contains "$(cat "${CURL_LOG}")" "http://127.0.0.1:3000/health" "unset APP_PORT polls the loopback default"

echo "test: health check times out with exit 4"
cat > "${tmp4}/shim/curl" <<'EOF'
#!/usr/bin/env bash
exit 7
EOF
chmod +x "${tmp4}/shim/curl"
output=$(cd "$tmp4" && PATH="${tmp4}/shim:${PATH}" bash bin/deploy.sh --non-interactive --docker-only --health-timeout=3 2>&1; echo "EXIT:$?") || true
exit_code="${output##*EXIT:}"
assert_eq "4" "$exit_code" "health-check timeout exits with code 4"

# tmp4 (and its shim state files) is cleaned up by mktemp_dir's EXIT trap.

# ---- application image retention (stateful docker shim) ----
#
# The shim below keeps a fake image store and container list and answers
# the docker calls bin/deploy.sh makes, so each case can check what an
# upgrade leaves behind. Output shapes (12-character short ids, '<none>' tag
# rows for images that keep only a digest, sizes in bytes from image
# inspect, `compose config --images app` listing app's dependency first)
# were taken from Docker 20.10 with the classic (overlay2) image store; every
# value — ids, digests, repository names, sizes — is synthetic. Writing
# `containerd` to the state's `store` file switches in the one difference
# that matters here, seen on Docker 29 with the containerd image store: an
# image that loses its last tag in a repository loses that repository's
# digests with it, so it has no references and `image ls <repository>`
# no longer lists it.

DOCKER_SHIM="${_MKTEMP_ROOT}/docker-shim"
cat > "$DOCKER_SHIM" <<'SHIM'
#!/usr/bin/env bash
# State lives in $SHIM_STATE:
#   images         id|size|ref,ref,...     (refs are repo:tag or repo@digest)
#   containers     container id|image id|config image|running or exited|service
#   config_images  what `compose config --images app` prints
#   app_ref        the reference `compose up` starts app from
#   pull_plan      ref|image id|size|digest ref, applied by `compose pull`
#   fail           keys that make a call fail: pull, up, ps, inspect,
#                  image_ls, tag, rm:<arg>
#   labels         image id|org.opencontainers.image.source value (optional)
#   store          `containerd` to model the containerd image store (optional)
#   calls          every call, its arguments joined by '|'
set -u
S="$SHIM_STATE"
{ printf 'docker'; printf '|%s' "$@"; printf '\n'; } >> "$S/calls"

fails() { grep -Fqx -- "$1" "$S/fail" 2>/dev/null; }

ref_repo() {
  local r="${1%%@*}"
  if [[ "${r##*/}" == *:* ]]; then echo "${r%:*}"; else echo "$r"; fi
}

is_id() { [[ "$1" =~ ^(sha256:)?[abcdef0123456789]{12,64}$ ]]; }

# find_image <id, short id or reference> -> stdout: the stored id.
find_image() {
  local want="$1" id size refs
  while IFS='|' read -r id size refs; do
    [[ -n "$id" ]] || continue
    if is_id "$want"; then
      [[ "$id" == "sha256:${want#sha256:}"* ]] && { echo "$id"; return 0; }
    else
      [[ ",${refs}," == *",${want},"* ]] && { echo "$id"; return 0; }
    fi
  done < "$S/images"
  return 1
}

field() { awk -F'|' -v id="$1" -v n="$2" '$1 == id { print $n }' "$S/images"; }

set_refs() {
  awk -F'|' -v OFS='|' -v id="$1" -v refs="$2" '$1 == id { $3 = refs } { print }' \
    "$S/images" > "$S/images.new" && mv "$S/images.new" "$S/images"
}

delete_image() {
  awk -F'|' -v id="$1" '$1 != id' "$S/images" > "$S/images.new" && mv "$S/images.new" "$S/images"
}

# drop_ref <ref>: remove <ref> from every image.
drop_ref() {
  local id size refs out r
  while IFS='|' read -r id size refs; do
    out=""
    for r in ${refs//,/ }; do [[ "$r" == "$1" ]] || out="${out:+${out},}${r}"; done
    printf '%s|%s|%s\n' "$id" "$size" "$out"
  done < "$S/images" > "$S/images.new" && mv "$S/images.new" "$S/images"
}

add_ref() {
  local refs
  refs=$(field "$1" 3)
  set_refs "$1" "${refs:+${refs},}$2"
}

containerd_store() { [[ "$(cat "$S/store" 2>/dev/null)" == containerd ]]; }

# move_ref <ref>: drop the tag <ref> from whichever image holds it. Under the
# containerd store, an image left with no tag in that repository also loses
# the repository's digests.
move_ref() {
  local holder refs r repo out=""
  holder=$(find_image "$1") || holder=""
  drop_ref "$1"
  [[ -n "$holder" ]] && containerd_store || return 0
  repo=$(ref_repo "$1")
  refs=$(field "$holder" 3)
  for r in ${refs//,/ }; do
    [[ "$r" != *@* && "$(ref_repo "$r")" == "$repo" ]] && return 0
  done
  for r in ${refs//,/ }; do
    [[ "$r" == *@* && "$(ref_repo "$r")" == "$repo" ]] || out="${out:+${out},}${r}"
  done
  set_refs "$holder" "$out"
}

label_of() { awk -F'|' -v id="$1" '$1 == id { print $2 }' "$S/labels" 2>/dev/null; }

in_use() { awk -F'|' -v id="$1" '$2 == id { found = 1 } END { exit !found }' "$S/containers"; }

json_refs() {
  local kind="$1" refs="$2" out="" r
  for r in ${refs//,/ }; do
    if [[ "$kind" == tags && "$r" != *@* ]] || [[ "$kind" == digests && "$r" == *@* ]]; then
      out="${out:+${out},}\"${r}\""
    fi
  done
  printf '[%s]' "$out"
}

image_inspect() {
  local format="$1"; shift
  local rc=0 ref id out label
  for ref in "$@"; do
    if ! id=$(find_image "$ref"); then
      echo "Error: No such image: ${ref}" >&2
      rc=1
      continue
    fi
    out="$format"
    out="${out//\{\{.Id\}\}/$id}"
    out="${out//\{\{.Size\}\}/$(field "$id" 2)}"
    out="${out//\{\{json .RepoTags\}\}/$(json_refs tags "$(field "$id" 3)")}"
    out="${out//\{\{json .RepoDigests\}\}/$(json_refs digests "$(field "$id" 3)")}"
    label=$(label_of "$id")
    out="${out//\{\{index .Config.Labels \"org.opencontainers.image.source\"\}\}/${label:-<no value>}}"
    echo "$out"
  done
  return "$rc"
}

container_inspect() {
  local format="$1"; shift
  [[ "$format" == '{{.Image}}' ]] && fails inspect && { echo "inspect failed" >&2; exit 1; }
  local want cid img cfg state svc out
  for want in "$@"; do
    while IFS='|' read -r cid img cfg state svc; do
      [[ "$cid" == "$want" ]] || continue
      out="${format//\{\{.Image\}\}/$img}"
      echo "${out//\{\{.Config.Image\}\}/$cfg}"
    done < "$S/containers"
  done
}

image_ls() {
  fails image_ls && { echo "image ls failed" >&2; exit 1; }
  local repo="$1" id size refs r tags digest short
  while IFS='|' read -r id size refs; do
    [[ -n "$id" ]] || continue
    tags=""; digest=""
    for r in ${refs//,/ }; do
      [[ "$(ref_repo "$r")" == "$repo" ]] || continue
      if [[ "$r" == *@* ]]; then digest=1; else tags="${tags} ${r##*:}"; fi
    done
    short="${id#sha256:}"; short="${short:0:12}"
    if [[ -n "$tags" ]]; then
      for r in $tags; do echo "${short} ${r}"; done
    elif [[ -n "$digest" ]]; then
      echo "${short} <none>"
    fi
  done < "$S/images"
}

# image_ls_filtered <args...>: `image ls --filter dangling=true
# --filter label=<key>=<value> --format ...` — untagged images whose source
# label is <value>.
image_ls_filtered() {
  fails image_ls && { echo "image ls failed" >&2; exit 1; }
  local want="" dangling="" a
  while [[ $# -gt 0 ]]; do
    a="$1"; shift
    case "$a" in
      --filter)
        case "$1" in
          dangling=true) dangling=1 ;;
          label=org.opencontainers.image.source=*) want="${1#label=org.opencontainers.image.source=}" ;;
          *) echo "unsupported filter: $1" >&2; exit 1 ;;
        esac
        shift
        ;;
      --format) shift ;;
    esac
  done
  [[ -n "$dangling" && -n "$want" ]] || { echo "unsupported image ls" >&2; exit 1; }
  local id size refs r short tagged
  while IFS='|' read -r id size refs; do
    [[ -n "$id" ]] || continue
    tagged=""
    for r in ${refs//,/ }; do [[ "$r" == *@* ]] || tagged=1; done
    [[ -z "$tagged" && "$(label_of "$id")" == "$want" ]] || continue
    short="${id#sha256:}"
    echo "${short:0:12} <none>"
  done < "$S/images"
}

image_rm() {
  local x="$1" id
  fails "rm:${x}" && { echo "Error response from daemon: conflict: unable to remove ${x}" >&2; exit 1; }
  id=$(find_image "$x") || { echo "Error: No such image: ${x}" >&2; exit 1; }
  local refs r repo kept=""
  refs=$(field "$id" 3)
  if is_id "$x"; then
    in_use "$id" && { echo "Error response from daemon: conflict: image is being used by a container" >&2; exit 1; }
    local repos=""
    for r in ${refs//,/ }; do repo=$(ref_repo "$r"); [[ " $repos " == *" $repo "* ]] || repos="${repos} ${repo}"; done
    [[ "$(echo $repos | wc -w)" -le 1 ]] || { echo "Error response from daemon: conflict: image is referenced in multiple repositories" >&2; exit 1; }
    delete_image "$id"
    echo "Deleted: ${id}"
    return 0
  fi
  repo=$(ref_repo "$x")
  local tag_left=""
  for r in ${refs//,/ }; do
    [[ "$r" == "$x" ]] && continue
    [[ "$r" != *@* && "$(ref_repo "$r")" == "$repo" ]] && tag_left=1
    kept="${kept:+${kept},}${r}"
  done
  if [[ -z "$tag_left" ]]; then
    local rest=""
    for r in ${kept//,/ }; do
      [[ "$r" == *@* && "$(ref_repo "$r")" == "$repo" ]] || rest="${rest:+${rest},}${r}"
    done
    kept="$rest"
  fi
  echo "Untagged: ${x}"
  if [[ -z "$kept" ]] && ! in_use "$id"; then
    delete_image "$id"
    echo "Deleted: ${id}"
  else
    set_refs "$id" "$kept"
  fi
}

compose() {
  case "${1:-}" in
    config) cat "$S/config_images" ;;
    ps)
      local cid img cfg state svc
      while IFS='|' read -r cid img cfg state svc; do
        [[ "$svc" == app && "$state" == running ]] && echo "$cid"
      done < "$S/containers"
      return 0
      ;;
    pull)
      fails pull && { echo "Error: pull failed" >&2; exit 1; }
      local ref id size digest
      while IFS='|' read -r ref id size digest; do
        [[ -n "$ref" ]] || continue
        move_ref "$ref"
        if find_image "$id" >/dev/null; then
          add_ref "$id" "$ref"
        else
          printf '%s|%s|%s,%s\n' "$id" "$size" "$ref" "$digest" >> "$S/images"
        fi
      done < "$S/pull_plan"
      ;;
    up)
      fails up && { echo "Error: up failed" >&2; exit 1; }
      local ref id
      ref=$(cat "$S/app_ref")
      id=$(find_image "$ref") || exit 1
      awk -F'|' '$5 != "app"' "$S/containers" > "$S/containers.new"
      printf '%s|%s|%s|running|app\n' "$(printf 'a%.0s' $(seq 1 64))" "$id" "$ref" >> "$S/containers.new"
      mv "$S/containers.new" "$S/containers"
      ;;
  esac
  return 0
}

case "${1:-}" in
  compose) shift; compose "$@" ;;
  inspect) shift; [[ "$1" == --format ]] && shift; f="$1"; shift; container_inspect "$f" "$@" ;;
  volume) exit 1 ;;
  ps) fails ps && { echo "ps failed" >&2; exit 1; }; cut -d'|' -f1 "$S/containers" | grep -v '^$' || true ;;
  image)
    case "${2:-}" in
      inspect) shift 2; [[ "$1" == --format ]] && shift; f="$1"; shift; image_inspect "$f" "$@" ;;
      ls) if [[ "${3:-}" == --filter ]]; then shift 2; image_ls_filtered "$@"; else image_ls "$3"; fi ;;
      rm) image_rm "$3" ;;
    esac
    ;;
  tag)
    fails tag && { echo "Error response from daemon: tag failed" >&2; exit 1; }
    id=$(find_image "$2") || { echo "Error: No such image: $2" >&2; exit 1; }
    move_ref "$3"
    add_ref "$id" "$3"
    ;;
esac
exit $?
SHIM
chmod +x "$DOCKER_SHIM"

# rep <char> <count> -> stdout: <char> repeated <count> times.
rep() { local out="" i; for ((i = 0; i < $2; i++)); do out="${out}$1"; done; printf '%s' "$out"; }
# Synthetic ids: image n is sha256:nnnn…, its digest sha256:ffff…nnnn…,
# container n is cccc…n.
img_id() { printf 'sha256:%s' "$(rep "$1" 64)"; }
img_digest() { printf 'sha256:%s%s' "$(rep f 32)" "$(rep "$1" 32)"; }
ctr_id() { printf '%s%s' "$(rep c 63)" "$1"; }

IMG_SIZE=400000000
APP_REPO="ghcr.example.test/pavillion"

# image_ws <repo> <configured tag> -> stdout: a workspace whose shim state
# has a running database container, the app's dependency listed first in
# `compose config --images app`, and an unrelated repository's image.
image_ws() {
  local repo="$1" tag="$2" ws
  ws=$(mktemp_dir)
  setup_workspace "$ws" "${FIXTURES}/env_complete"
  use_existing_backup_dir "$ws"
  mkdir -p "${ws}/shim" "${ws}/state"
  cp "$DOCKER_SHIM" "${ws}/shim/docker"
  printf '#!/usr/bin/env bash\nexit 0\n' > "${ws}/shim/curl"
  chmod +x "${ws}/shim/curl"
  printf 'postgres:17\n%s:%s\n' "$repo" "$tag" > "${ws}/state/config_images"
  printf '%s:%s\n' "$repo" "$tag" > "${ws}/state/app_ref"
  {
    printf '%s|300000000|postgres:17,postgres@%s\n' "$(img_id 9)" "$(img_digest 9)"
    printf '%s|90000000|other.example.test/tool:1\n' "$(img_id 8)"
  } > "${ws}/state/images"
  printf '%s|%s|postgres:17|running|db\n' "$(ctr_id 9)" "$(img_id 9)" > "${ws}/state/containers"
  : > "${ws}/state/pull_plan"
  : > "${ws}/state/fail"
  : > "${ws}/state/calls"
  echo "$ws"
}

# add_image <ws> <n> <refs> — refs comma-separated.
add_image() { printf '%s|%s|%s\n' "$(img_id "$2")" "$IMG_SIZE" "$3" >> "$1/state/images"; }
# label_image <ws> <n> <source> — image n's org.opencontainers.image.source.
label_image() { printf '%s|%s\n' "$(img_id "$2")" "$3" >> "$1/state/labels"; }
APP_SOURCE="https://git.example.test/pavillion"
# add_container <ws> <n> <image n> <config image> <running|exited> <service>
add_container() {
  printf '%s|%s|%s|%s|%s\n' "$(ctr_id "$2")" "$(img_id "$3")" "$4" "$5" "$6" >> "$1/state/containers"
}
# plan_pull <ws> <ref> <image n> — the next pull moves <ref> to image n.
plan_pull() { printf '%s|%s|%s|%s\n' "$2" "$(img_id "$3")" "$IMG_SIZE" "${2%:*}@$(img_digest "$3")" > "$1/state/pull_plan"; }

# deploy_images <ws> [NAME=value ...] -> stdout: the run's output, then EXIT:<code>.
deploy_images() {
  local ws="$1"
  shift
  (
    unset PAVILLION_IMAGE_TAG APP_PORT BACKUP_HOST_DIR
    cd "$ws" && env "$@" PATH="${ws}/shim:${PATH}" SHIM_STATE="${ws}/state" \
      bash bin/deploy.sh --non-interactive --docker-only --health-timeout=3 2>&1
    echo "EXIT:$?"
  ) || true
}

has_image() {
  if awk -F'|' -v id="$(img_id "$2")" '$1 == id { found = 1 } END { exit !found }' "$1/state/images"; then
    echo yes
  else
    echo no
  fi
}
refs_of() { awk -F'|' -v id="$(img_id "$2")" '$1 == id { print $3 }' "$1/state/images"; }
# tagged <ws> <image n> <ref> -> yes if image n carries <ref>.
tagged() { if [[ ",$(refs_of "$1" "$2")," == *",$3,"* ]]; then echo yes; else echo no; fi; }
count_lines() { printf '%s\n' "$1" | grep -c -- "$2" || true; }

# assert_safe_calls <ws> <repo> <label> [expected image rm argument ...]
# The shared check every image case runs: each docker call is one of the
# allowlisted subcommands; every `image rm` has exactly one, non-empty,
# expected argument; every `tag` targets exactly <repo>:previous; and no call
# forces, prunes, or touches a volume beyond inspecting pavillion-backups.
assert_safe_calls() {
  local ws="$1" repo="$2" label="$3"
  shift 3
  local expected=" $* "
  local problems="" line
  local -a a
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    case "$line" in
      'docker|volume|inspect|pavillion-backups|'*) continue ;;
      *--force*|*'|-f|'*|*'|-f'|*volume*|*'system|prune'*|*'image|prune'*|*'down|-v'*)
        problems="${problems} forbidden:[${line}]" ;;
    esac
    IFS='|' read -r -a a <<< "$line"
    case "${a[1]:-}|${a[2]:-}" in
      compose\|config|compose\|ps|compose\|pull|compose\|up|compose\|logs) ;;
      inspect\|*|ps\|*|image\|inspect|image\|ls) ;;
      image\|rm)
        if [[ ${#a[@]} -ne 4 || -z "${a[3]:-}" || "$expected" != *" ${a[3]:-} "* ]]; then
          problems="${problems} unexpected-rm:[${line}]"
        fi
        ;;
      tag\|*)
        if [[ ${#a[@]} -ne 4 || "${a[3]:-}" != "${repo}:previous" ]]; then
          problems="${problems} unexpected-tag:[${line}]"
        fi
        ;;
      *) problems="${problems} not-allowlisted:[${line}]" ;;
    esac
  done < "${ws}/state/calls"
  assert_eq "" "$problems" "${label}: docker calls stay inside the cleanup allowlist"
}

echo "test: two successive healthy upgrades remove the oldest image and keep the running and :previous ones"
ws=$(image_ws "$APP_REPO" latest)
add_image "$ws" 1 "${APP_REPO}:latest,${APP_REPO}@$(img_digest 1)"
add_container "$ws" 1 1 "${APP_REPO}:latest" running app
plan_pull "$ws" "${APP_REPO}:latest" 2
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "first upgrade exits 0"
assert_eq "yes" "$(tagged "$ws" 1 "${APP_REPO}:previous")" "first upgrade tags the replaced image :previous"
assert_eq "yes" "$(has_image "$ws" 2)" "first upgrade keeps the new image"
assert_contains "$output" "Removed 0 old application images, reclaimed 0 B" "first upgrade has nothing older to remove"
assert_safe_calls "$ws" "$APP_REPO" "first upgrade"
: > "${ws}/state/calls"
plan_pull "$ws" "${APP_REPO}:latest" 3
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "second upgrade exits 0"
assert_eq "no" "$(has_image "$ws" 1)" "second upgrade removes the oldest application image"
assert_eq "yes" "$(tagged "$ws" 2 "${APP_REPO}:previous")" "second upgrade moves :previous to the image it replaced"
assert_eq "yes" "$(tagged "$ws" 3 "${APP_REPO}:latest")" "the running image keeps the configured tag"
assert_eq "yes" "$(has_image "$ws" 9)" "the database image is untouched"
assert_eq "yes" "$(has_image "$ws" 8)" "another repository's image is untouched"
assert_eq "1" "$(count_lines "$output" 'Removed ')" "the reclaim line is logged once"
assert_contains "$output" "Removed 1 old application images, reclaimed 400.0 MB" "the reclaim line names the count and the size"
assert_safe_calls "$ws" "$APP_REPO" "second upgrade" "$(img_id 1)"
assert_eq "" "$(grep -F "|image|rm|" "${ws}/state/calls" | grep -F -e "$(img_id 2)" -e "$(img_id 3)" || true)" \
  "full keep-set ids match the short ids image ls prints, so kept images are never removed"

echo "test: a healthy redeploy with no new image leaves :previous alone and still removes superseded images"
add_image "$ws" 4 "${APP_REPO}@$(img_digest 4)"
: > "${ws}/state/calls"
plan_pull "$ws" "${APP_REPO}:latest" 3
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "redeploy exits 0"
assert_contains "$output" "No new application image" "redeploy reports no new image"
assert_eq "yes" "$(tagged "$ws" 2 "${APP_REPO}:previous")" "redeploy leaves :previous where it was"
assert_eq "no" "$(has_image "$ws" 4)" "redeploy removes a superseded <none> image"
assert_eq "" "$(grep -F '|tag|' "${ws}/state/calls" || true)" "redeploy tags nothing"
assert_safe_calls "$ws" "$APP_REPO" "redeploy" "$(img_id 4)"

echo "test: with a pinned PAVILLION_IMAGE_TAG a superseded image still carrying its version tag is removed"
ws=$(image_ws "$APP_REPO" v3)
add_image "$ws" 1 "${APP_REPO}:v1,${APP_REPO}@$(img_digest 1)"
add_image "$ws" 2 "${APP_REPO}:v2,${APP_REPO}@$(img_digest 2)"
add_container "$ws" 2 2 "${APP_REPO}:v2" running app
plan_pull "$ws" "${APP_REPO}:v3" 3
output=$(deploy_images "$ws" PAVILLION_IMAGE_TAG=v3)
assert_eq "0" "${output##*EXIT:}" "pinned upgrade exits 0"
assert_eq "no" "$(has_image "$ws" 1)" "the v1 image is removed"
assert_eq "yes" "$(tagged "$ws" 2 "${APP_REPO}:previous")" "the replaced v2 image is tagged :previous"
assert_eq "yes" "$(tagged "$ws" 2 "${APP_REPO}:v2")" "the replaced image keeps its own version tag"
assert_safe_calls "$ws" "$APP_REPO" "pinned upgrade" "${APP_REPO}:v1" "$(img_id 1)"

echo "test: cleanup keeps stopped containers' images, other repositories and shared ids, and skips invalid tags"
ws=$(image_ws "$APP_REPO" latest)
add_image "$ws" 2 "${APP_REPO}:previous,${APP_REPO}@$(img_digest 2)"
add_image "$ws" 3 "${APP_REPO}:latest,${APP_REPO}@$(img_digest 3)"
add_container "$ws" 3 3 "${APP_REPO}:latest" running app
add_image "$ws" 4 "${APP_REPO}@$(img_digest 4)"
add_container "$ws" 4 4 "${APP_REPO}:latest" exited migrate
add_image "$ws" 5 "${APP_REPO}:old,mirror.example.test/pavillion:old"
add_image "$ws" 6 "${APP_REPO}@$(img_digest 6),other.example.test/pavillion@$(img_digest 6)"
add_image "$ws" 7 "${APP_REPO}:-bad,${APP_REPO}@$(img_digest 7)"
plan_pull "$ws" "${APP_REPO}:latest" 3
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "cleanup run exits 0"
assert_eq "yes" "$(has_image "$ws" 4)" "an image used only by a stopped container is kept"
assert_eq "yes" "$(has_image "$ws" 8)" "another repository's image is kept"
assert_eq "yes" "$(has_image "$ws" 5)" "an id also tagged in another repository is not removed"
assert_eq "mirror.example.test/pavillion:old" "$(refs_of "$ws" 5)" "an id shared by tag loses only this repository's tag"
assert_eq "yes" "$(has_image "$ws" 6)" "an id shared by digest is not removed by id"
assert_eq "yes" "$(has_image "$ws" 7)" "an image with a tag failing Docker's tag grammar is kept, not removed by id"
assert_contains "$output" "not a valid Docker tag or is previous; keeping it" "the image with the invalid tag is kept with a warning"
assert_contains "$output" "Removed 0 old application images" "no image with a kept reference is counted"
assert_safe_calls "$ws" "$APP_REPO" "cleanup neighbours" "${APP_REPO}:old"

echo "test: a registry with a port keeps the port in the repository"
port_repo="registry.example.test:5000/pavillion"
ws=$(image_ws "$port_repo" latest)
add_image "$ws" 1 "${port_repo}@$(img_digest 1)"
add_image "$ws" 2 "${port_repo}:latest,${port_repo}@$(img_digest 2)"
add_container "$ws" 2 2 "${port_repo}:latest" running app
add_image "$ws" 5 "${port_repo}-extra:latest"
plan_pull "$ws" "${port_repo}:latest" 3
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "port-registry upgrade exits 0"
assert_eq "yes" "$(tagged "$ws" 2 "${port_repo}:previous")" "the replaced image is tagged <registry:port>/<name>:previous"
assert_eq "no" "$(has_image "$ws" 1)" "the superseded image is removed"
assert_eq "yes" "$(has_image "$ws" 5)" "a repository sharing the name as a prefix is untouched"
assert_safe_calls "$ws" "$port_repo" "port registry" "$(img_id 1)"

# failing_ws -> stdout: a workspace mid-upgrade with a superseded image (4).
failing_ws() {
  local ws
  ws=$(image_ws "$APP_REPO" latest)
  add_image "$ws" 2 "${APP_REPO}:latest,${APP_REPO}@$(img_digest 2)"
  add_container "$ws" 2 2 "${APP_REPO}:latest" running app
  add_image "$ws" 4 "${APP_REPO}@$(img_digest 4)"
  plan_pull "$ws" "${APP_REPO}:latest" 3
  echo "$ws"
}

echo "test: health-check timeout, failed pull, failed up and fresh install remove nothing"
ws=$(failing_ws)
printf '#!/usr/bin/env bash\nexit 7\n' > "${ws}/shim/curl"
output=$(deploy_images "$ws")
assert_eq "4" "${output##*EXIT:}" "health-check timeout exits 4"
assert_eq "yes" "$(has_image "$ws" 4)" "health-check timeout removes nothing"
assert_eq "yes" "$(tagged "$ws" 2 "${APP_REPO}:previous")" "health-check timeout leaves the replaced image tagged :previous"
assert_safe_calls "$ws" "$APP_REPO" "health-check timeout"

ws=$(failing_ws)
echo pull > "${ws}/state/fail"
output=$(deploy_images "$ws")
assert_eq "1" "${output##*EXIT:}" "failed pull exits 1"
assert_eq "yes" "$(has_image "$ws" 4)" "failed pull removes nothing"
assert_contains "$output" "monitoring-and-logs#when-the-disk-alert-arrives" "failed pull points at the disk alert guide"
assert_safe_calls "$ws" "$APP_REPO" "failed pull"

ws=$(failing_ws)
echo up > "${ws}/state/fail"
output=$(deploy_images "$ws")
assert_eq "1" "${output##*EXIT:}" "failed up exits 1"
assert_eq "yes" "$(has_image "$ws" 4)" "failed up removes nothing"
assert_eq "yes" "$(tagged "$ws" 2 "${APP_REPO}:previous")" "failed up leaves the replaced image tagged :previous"
assert_safe_calls "$ws" "$APP_REPO" "failed up"

ws=$(image_ws "$APP_REPO" latest)
add_image "$ws" 4 "${APP_REPO}@$(img_digest 4)"
plan_pull "$ws" "${APP_REPO}:latest" 3
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "fresh install exits 0"
assert_eq "yes" "$(has_image "$ws" 4)" "fresh install removes nothing"
assert_contains "$output" "No running app container" "fresh install says why nothing is tagged or removed"
assert_eq "" "$(grep -F -e '|tag|' -e '|image|rm|' "${ws}/state/calls" || true)" "fresh install tags and removes nothing"
assert_safe_calls "$ws" "$APP_REPO" "fresh install"

echo "test: PAVILLION_IMAGE_TAG=previous refuses before pulling"
for source in shell env; do
  ws=$(failing_ws)
  if [[ "$source" == env ]]; then
    printf 'PAVILLION_IMAGE_TAG=previous\n' >> "${ws}/.env"
    output=$(deploy_images "$ws")
  else
    output=$(deploy_images "$ws" PAVILLION_IMAGE_TAG=previous)
  fi
  assert_eq "3" "${output##*EXIT:}" "previous from the ${source} exits 3"
  assert_contains "$output" "To resume upgrades" "previous from the ${source} says how to resume upgrades"
  assert_eq "" "$(grep -F '|compose|pull' "${ws}/state/calls" || true)" "previous from the ${source} does not pull"
  assert_eq "yes" "$(has_image "$ws" 4)" "previous from the ${source} removes nothing"
  assert_safe_calls "$ws" "$APP_REPO" "previous from the ${source}"
done

echo "test: an empty, multi-line or invalid application repository skips cleanup"
for variant in empty multi-line invalid; do
  ws=$(failing_ws)
  case "$variant" in
    empty) printf 'postgres:17\n' > "${ws}/state/config_images" ;;
    multi-line) printf 'postgres:17\n%s:latest\n%s:v2\n' "$APP_REPO" "$APP_REPO" > "${ws}/state/config_images" ;;
    invalid)
      printf 'postgres:17\nGhcr.Example.test/Pavillion:latest\n' > "${ws}/state/config_images"
      awk -F'|' -v OFS='|' '$5 == "app" { $3 = "Ghcr.Example.test/Pavillion:latest" } { print }' \
        "${ws}/state/containers" > "${ws}/state/containers.new"
      mv "${ws}/state/containers.new" "${ws}/state/containers"
      ;;
  esac
  output=$(deploy_images "$ws")
  assert_eq "0" "${output##*EXIT:}" "${variant} repository: deploy still exits 0"
  assert_contains "$output" "old application images will not be removed" "${variant} repository: cleanup is skipped with a warning"
  assert_eq "yes" "$(has_image "$ws" 4)" "${variant} repository: nothing is removed"
  assert_eq "" "$(grep -F -e '|tag|' -e '|image|rm|' "${ws}/state/calls" || true)" "${variant} repository: nothing is tagged or removed"
  assert_safe_calls "$ws" "$APP_REPO" "${variant} repository"
done

echo "test: a failing keep-set command aborts cleanup"
for key in ps inspect image_ls; do
  ws=$(failing_ws)
  echo "$key" > "${ws}/state/fail"
  output=$(deploy_images "$ws")
  assert_eq "0" "${output##*EXIT:}" "failing ${key}: deploy still exits 0"
  assert_contains "$output" "no images removed" "failing ${key}: cleanup aborts with a warning"
  assert_eq "yes" "$(has_image "$ws" 4)" "failing ${key}: nothing is removed"
  assert_safe_calls "$ws" "$APP_REPO" "failing ${key}"
done

echo "test: an image id that is not a full sha256: id aborts cleanup"
ws=$(failing_ws)
printf 'sha256:%s|%s|%s@%s\n' "$(rep 5 40)" "$IMG_SIZE" "$APP_REPO" "$(img_digest 5)" >> "${ws}/state/images"
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "short id: deploy still exits 0"
assert_contains "$output" "no images removed" "short id: cleanup aborts with a warning"
assert_eq "yes" "$(has_image "$ws" 4)" "short id: nothing is removed"
assert_safe_calls "$ws" "$APP_REPO" "short id"

echo "test: a running image with no tag or digest at all is tagged :previous"
ws=$(image_ws "$APP_REPO" latest)
add_image "$ws" 2 ""
add_container "$ws" 2 2 "${APP_REPO}:latest" running app
plan_pull "$ws" "${APP_REPO}:latest" 3
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "unreferenced running image: deploy exits 0"
assert_eq "${APP_REPO}:previous" "$(refs_of "$ws" 2)" "unreferenced running image: it is tagged :previous"
assert_eq "0" "$(count_lines "$output" "not tagging it previous")" "unreferenced running image: no skip warning"
assert_safe_calls "$ws" "$APP_REPO" "unreferenced running image"

echo "test: a running image referenced only outside the repository is not tagged :previous"
ws=$(image_ws "$APP_REPO" latest)
add_image "$ws" 2 "mirror.example.test/pavillion:latest"
add_container "$ws" 2 2 "${APP_REPO}:latest" running app
plan_pull "$ws" "${APP_REPO}:latest" 3
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "foreign running image: deploy exits 0"
assert_contains "$output" "referenced only outside ${APP_REPO}; not tagging it previous" "foreign running image: tagging is skipped with a warning"
assert_eq "" "$(grep -F '|tag|' "${ws}/state/calls" || true)" "foreign running image: no tag call"
assert_eq "yes" "$(has_image "$ws" 2)" "foreign running image: it is not removed"
assert_safe_calls "$ws" "$APP_REPO" "foreign running image"

echo "test: under the containerd image store, upgrades keep :previous and remove orphaned application images"
ws=$(image_ws "$APP_REPO" main)
echo containerd > "${ws}/state/store"
add_image "$ws" 1 "${APP_REPO}:main,${APP_REPO}@$(img_digest 1)"
add_container "$ws" 1 1 "${APP_REPO}:main" running app
add_image "$ws" 4 ""
add_image "$ws" 5 ""
add_image "$ws" 6 ""
add_image "$ws" 7 "${APP_REPO}@$(img_digest 7),other.example.test/pavillion@$(img_digest 7)"
for n in 1 2 3 4 7; do label_image "$ws" "$n" "$APP_SOURCE"; done
label_image "$ws" 5 "https://git.example.test/other"
plan_pull "$ws" "${APP_REPO}:main" 2
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "containerd first upgrade exits 0"
assert_eq "${APP_REPO}:previous" "$(refs_of "$ws" 1)" "containerd: the replaced image, left with no references by the pull, is tagged :previous"
assert_eq "0" "$(count_lines "$output" "not tagging it previous")" "containerd: tagging is not skipped"
assert_eq "no" "$(has_image "$ws" 4)" "containerd: an untagged image with the application's source label is removed"
assert_eq "yes" "$(has_image "$ws" 5)" "containerd: an untagged image with another source label is kept"
assert_eq "yes" "$(has_image "$ws" 6)" "containerd: an untagged image with no source label is kept"
assert_eq "yes" "$(has_image "$ws" 7)" "containerd: an untagged image also referenced by another repository is kept"
assert_eq "yes" "$(has_image "$ws" 9)" "containerd: the database image is untouched"
assert_eq "yes" "$(has_image "$ws" 8)" "containerd: another repository's image is untouched"
assert_contains "$output" "Removed 1 old application images, reclaimed 400.0 MB" "containerd: the orphan is counted"
assert_safe_calls "$ws" "$APP_REPO" "containerd first upgrade" "$(img_id 4)" "$(img_id 7)"
: > "${ws}/state/calls"
plan_pull "$ws" "${APP_REPO}:main" 3
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "containerd second upgrade exits 0"
assert_eq "no" "$(has_image "$ws" 1)" "containerd: the image :previous moved off is removed"
assert_eq "${APP_REPO}:previous" "$(refs_of "$ws" 2)" "containerd: :previous moves to the image the second upgrade replaced"
assert_eq "yes" "$(tagged "$ws" 3 "${APP_REPO}:main")" "containerd: the running image keeps the configured tag"
assert_contains "$output" "Removed 1 old application images, reclaimed 400.0 MB" "containerd: the second upgrade removes one image"
assert_safe_calls "$ws" "$APP_REPO" "containerd second upgrade" "$(img_id 1)" "$(img_id 7)"

echo "test: a configured image without a usable source label lists no untagged images"
for variant in none invalid; do
  ws=$(image_ws "$APP_REPO" main)
  echo containerd > "${ws}/state/store"
  add_image "$ws" 1 "${APP_REPO}:main,${APP_REPO}@$(img_digest 1)"
  add_container "$ws" 1 1 "${APP_REPO}:main" running app
  add_image "$ws" 4 ""
  label_image "$ws" 4 "$APP_SOURCE"
  [[ "$variant" == invalid ]] && label_image "$ws" 2 'https://git.example.test/pavillion x'
  plan_pull "$ws" "${APP_REPO}:main" 2
  output=$(deploy_images "$ws")
  assert_eq "0" "${output##*EXIT:}" "${variant} source label: deploy exits 0"
  assert_eq "yes" "$(has_image "$ws" 4)" "${variant} source label: the untagged image is kept"
  assert_eq "" "$(grep -F -- '--filter' "${ws}/state/calls" || true)" "${variant} source label: no filtered listing is made"
  assert_safe_calls "$ws" "$APP_REPO" "${variant} source label"
done

echo "test: a removal Docker refuses warns and the deploy exits 0"
ws=$(failing_ws)
echo "rm:$(img_id 4)" > "${ws}/state/fail"
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "refused removal: deploy exits 0"
assert_contains "$output" "Could not remove $(img_id 4)" "refused removal: a warning names the image"
assert_eq "yes" "$(has_image "$ws" 4)" "refused removal: the image is kept"
assert_contains "$output" "Removed 0 old application images" "refused removal: it is not counted"
assert_safe_calls "$ws" "$APP_REPO" "refused removal" "$(img_id 4)"

echo "test: a failing docker tag removes nothing"
ws=$(failing_ws)
echo tag > "${ws}/state/fail"
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "failing tag: deploy still exits 0"
assert_contains "$output" "Could not tag the running image" "failing tag: a warning says the tag failed"
assert_eq "yes" "$(has_image "$ws" 4)" "failing tag: nothing is removed"
assert_eq "" "$(grep -F '|image|rm|' "${ws}/state/calls" || true)" "failing tag: no removal is attempted"
assert_safe_calls "$ws" "$APP_REPO" "failing tag"

echo "test: an app image configured as :previous outside PAVILLION_IMAGE_TAG refuses before pulling"
ws=$(failing_ws)
printf 'postgres:17\n%s:previous\n' "$APP_REPO" > "${ws}/state/config_images"
output=$(deploy_images "$ws")
assert_eq "3" "${output##*EXIT:}" "a configured :previous reference exits 3"
assert_contains "$output" "To resume upgrades" "a configured :previous reference says how to resume upgrades"
assert_eq "" "$(grep -F '|compose|pull' "${ws}/state/calls" || true)" "a configured :previous reference does not pull"
assert_eq "yes" "$(has_image "$ws" 4)" "a configured :previous reference removes nothing"
assert_safe_calls "$ws" "$APP_REPO" "configured :previous reference"

echo "test: an image size with a leading zero is read as decimal"
ws=$(failing_ws)
awk -F'|' -v OFS='|' -v id="$(img_id 4)" '$1 == id { $2 = "0900000000" } { print }' \
  "${ws}/state/images" > "${ws}/state/images.new"
mv "${ws}/state/images.new" "${ws}/state/images"
output=$(deploy_images "$ws")
assert_eq "0" "${output##*EXIT:}" "leading-zero size: deploy exits 0"
assert_contains "$output" "Removed 1 old application images, reclaimed 900.0 MB" "leading-zero size: reclaimed space is the decimal value"
assert_safe_calls "$ws" "$APP_REPO" "leading-zero size" "$(img_id 4)"

echo "test: assert_safe_calls reports forged forbidden calls"
ws=$(image_ws "$APP_REPO" latest)
printf 'docker|image|rm|%s\ndocker|volume|rm|pavillion-media\n' "$(img_id 9)" > "${ws}/state/calls"
self_test=$(_FAILS=0; assert_safe_calls "$ws" "$APP_REPO" "forged calls" "$(img_id 4)")
assert_contains "$self_test" "FAIL: forged calls" "the shared helper fails on forged calls"
assert_contains "$self_test" "unexpected-rm:[docker|image|rm|$(img_id 9)]" "the shared helper names an unexpected image rm argument"
assert_contains "$self_test" "forbidden:[docker|volume|rm|pavillion-media]" "the shared helper names a volume call"

# ---- helper table tests (deploy.sh sourced; main is guarded) ----

# outcome <command...> -> prints "yes" if the command succeeds, "no" otherwise
outcome() {
  if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi
}

ws_helpers=$(mktemp_dir)

echo "test: standalone_active reads COMPOSE_PROFILES as a comma list"
while IFS='|' read -r profiles expected label; do
  printf 'COMPOSE_PROFILES=%s\n' "$profiles" > "${ws_helpers}/.env"
  assert_eq "$expected" "$(outcome with_deploy "$ws_helpers" standalone_active)" "standalone_active: ${label}"
done <<'TABLE'
standalone|yes|standalone alone
foo,standalone|yes|standalone among others
standalone-x|no|a name that only starts with standalone
|no|empty value
TABLE
printf 'COMPOSE_PROFILES=foo\n' > "${ws_helpers}/.env"
assert_eq "yes" "$(outcome with_deploy "$ws_helpers" COMPOSE_PROFILES=standalone standalone_active)" \
  "standalone_active: shell value wins over .env"
printf 'COMPOSE_PROFILES=standalone\n' > "${ws_helpers}/.env"
assert_eq "no" "$(outcome with_deploy "$ws_helpers" COMPOSE_PROFILES=foo standalone_active)" \
  "standalone_active: shell value without standalone wins over .env with it"

echo "test: local_yaml_domain reads the top-level domain key"
mkdir -p "${ws_helpers}/config"
while IFS='|' read -r content expected label; do
  printf '%b' "$content" > "${ws_helpers}/config/local.yaml"
  assert_eq "$expected" "$(with_deploy "$ws_helpers" local_yaml_domain)" "local_yaml_domain: ${label}"
done <<'TABLE'
# comment\ndomain: "events.example.org"\n|events.example.org|quoted
domain: events.example.org\n|events.example.org|unquoted
domain: 'events.example.org' # note\n|events.example.org|single-quoted with a trailing comment
db:\n  host: x\n||absent
federation:\n  domain: "nested.example.org"\n||indented under a nested key
TABLE
rm -f "${ws_helpers}/config/local.yaml"
assert_eq "" "$(with_deploy "$ws_helpers" local_yaml_domain)" "local_yaml_domain: no file prints nothing"

echo "test: env_get parses .env without sourcing it"
cat > "${ws_helpers}/.env" <<'ENVEOF'
DQ="double quoted"
SQ='single quoted'
MIXED="unmatched'
TWICE=first
TWICE=second
COMMENTED=x.example.org # note
ONLY_COMMENT= # note
HASH=#x
EMPTY=
INJECT=$(touch injected)
ENVEOF
while IFS='|' read -r name expected label; do
  assert_eq "$expected" "$(with_deploy "$ws_helpers" env_get "${ws_helpers}/.env" "$name")" "env_get: ${label}"
done <<'TABLE'
DQ|double quoted|double quotes removed
SQ|single quoted|single quotes removed
MIXED|"unmatched'|unmatched quotes kept
TWICE|second|last of two lines wins
COMMENTED|x.example.org|unquoted inline comment stripped, as Compose does
ONLY_COMMENT||a comment after an empty value is not the value
HASH|#x|a '#' with no whitespace before it is part of the value
EMPTY||empty value
MISSING||missing name prints nothing
INJECT|$(touch injected)|command substitution is returned literally
TABLE
if [[ ! -e "${ws_helpers}/injected" ]]; then
  echo "  PASS: env_get never evaluates a value"
  _TESTS=$((_TESTS+1))
else
  fail "env_get evaluated a value"
fi

echo "test: resolve_setting precedence is shell, then .env, then default"
printf 'APP_PORT=9000\n' > "${ws_helpers}/.env"
assert_eq "8080" "$(with_deploy "$ws_helpers" APP_PORT=8080 resolve_setting APP_PORT 3000)" "resolve_setting: shell value wins"
assert_eq "9000" "$(with_deploy "$ws_helpers" resolve_setting APP_PORT 3000)" "resolve_setting: .env value next"
assert_eq "3000" "$(with_deploy "$ws_helpers" APP_PORT= resolve_setting APP_PORT 3000)" \
  "resolve_setting: a variable exported empty wins over .env and falls to the default"
: > "${ws_helpers}/.env"
assert_eq "3000" "$(with_deploy "$ws_helpers" resolve_setting APP_PORT 3000)" "resolve_setting: default last"
printf 'APP_PORT=\n' > "${ws_helpers}/.env"
assert_eq "3000" "$(with_deploy "$ws_helpers" resolve_setting APP_PORT 3000)" "resolve_setting: an empty .env value is absent"
printf 'APP_PORT=""\n' > "${ws_helpers}/.env"
assert_eq "3000" "$(with_deploy "$ws_helpers" resolve_setting APP_PORT 3000)" "resolve_setting: an empty quoted .env value is absent"
printf 'APP_PORT= # note\n' > "${ws_helpers}/.env"
assert_eq "3000" "$(with_deploy "$ws_helpers" resolve_setting APP_PORT 3000)" "resolve_setting: a .env value that is only a comment is absent"
rm -f "${ws_helpers}/.env"
assert_eq "3000" "$(with_deploy "$ws_helpers" resolve_setting APP_PORT 3000)" "resolve_setting: no .env falls to the default"

echo "test: env_append keeps a last line that has no trailing newline"
printf 'JWT_SECRET=abc' > "${ws_helpers}/.env"
with_deploy "$ws_helpers" env_append "${ws_helpers}/.env" DOMAIN events.example.org
assert_eq "$(printf 'JWT_SECRET=abc\nDOMAIN=events.example.org')" "$(cat "${ws_helpers}/.env")" \
  "env_append writes a newline before appending to an unterminated file"
with_deploy "$ws_helpers" env_append "${ws_helpers}/.env" APP_PORT 8080
assert_eq "$(printf 'JWT_SECRET=abc\nDOMAIN=events.example.org\nAPP_PORT=8080')" "$(cat "${ws_helpers}/.env")" \
  "env_append adds no blank line to a terminated file"
rm -f "${ws_helpers}/.env"
with_deploy "$ws_helpers" env_append "${ws_helpers}/.env" DOMAIN events.example.org
assert_eq "DOMAIN=events.example.org" "$(cat "${ws_helpers}/.env")" "env_append creates a missing file with no leading blank line"
if [[ "$(uname)" == "Darwin" ]]; then
  perms=$(stat -f "%Lp" "${ws_helpers}/.env")
else
  perms=$(stat -c "%a" "${ws_helpers}/.env")
fi
assert_eq "600" "$perms" "env_append creates a missing .env with mode 600"

echo "test: validate_domain applies the lowercase RFC 1123 rule"
label63=$(printf 'a%.0s' $(seq 1 63))
label64=$(printf 'a%.0s' $(seq 1 64))
too_long="${label63}.${label63}.${label63}.${label63}"
while IFS='|' read -r value expected label; do
  assert_eq "$expected" "$(outcome with_deploy "$ws_helpers" validate_domain "$value")" "validate_domain: ${label}"
done <<TABLE
events.example.org|yes|accepts a normal subdomain
a-b.example.org|yes|accepts an interior hyphen
${label63}.example.org|yes|accepts a 63-character label
https://events.example.org|no|rejects a scheme
events.example.org:443|no|rejects a port
events.example.org/path|no|rejects a path
admin@events.example.org|no|rejects userinfo
Events.example.org|no|rejects uppercase letters
events example.org|no|rejects a space
${too_long}|no|rejects input over 253 characters
${label64}.example.org|no|rejects a label over 63 characters
-events.example.org|no|rejects a leading hyphen in a label
events-.example.org|no|rejects a trailing hyphen in a label
events.example.org.|no|rejects a trailing dot
events..example.org|no|rejects an empty label
203.0.113.10|no|rejects an all-numeric name
|no|rejects empty input
TABLE

echo "test: validate_app_port accepts a port or address:port"
while IFS='|' read -r value expected label; do
  assert_eq "$expected" "$(outcome with_deploy "$ws_helpers" validate_app_port "$value")" "validate_app_port: ${label}"
done <<'TABLE'
8080|yes|accepts a bare port
127.0.0.1:3000|yes|accepts address:port
[::1]:3000|yes|accepts a bracketed IPv6 loopback with a port
[2001:db8::1]:3000|yes|accepts a bracketed IPv6 address with a port
::1:3000|no|rejects an unbracketed IPv6 address
[::1]|no|rejects a bracketed IPv6 address with no port
[]:3000|no|rejects empty brackets
|no|rejects empty input
abc|no|rejects letters
127.0.0.1:|no|rejects a missing port
:3000|no|rejects a missing address
localhost:3000|no|rejects a hostname
8080 |no|rejects trailing whitespace
3000/tcp|no|rejects a protocol suffix
TABLE

echo "test: an exported DOMAIN reaches child processes unchanged"
tmp5=$(mktemp_dir)
setup_workspace "$tmp5" "${FIXTURES}/env_complete"
use_existing_backup_dir "$tmp5"
mkdir -p "${tmp5}/shim"
cat > "${tmp5}/shim/docker" <<EOF
#!/usr/bin/env bash
echo "DOMAIN=\${DOMAIN-<unset>}" >> "${tmp5}/docker_env.log"
[[ "\${1:-}" != volume ]]   # no volume exists
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "${tmp5}/shim/curl"
chmod +x "${tmp5}/shim/docker" "${tmp5}/shim/curl"
(cd "$tmp5" && DOMAIN=operator.example.org PATH="${tmp5}/shim:${PATH}" \
  bash bin/deploy.sh --non-interactive --domain=flag.example.org --docker-only --health-timeout=5 >/dev/null 2>&1)
assert_eq "DOMAIN=operator.example.org" "$(head -n1 "${tmp5}/docker_env.log")" "--domain does not clobber an exported DOMAIN"
rm -f "${tmp5}/docker_env.log"
(cd "$tmp5" && unset DOMAIN && PATH="${tmp5}/shim:${PATH}" \
  bash bin/deploy.sh --non-interactive --domain=flag.example.org --docker-only --health-timeout=5 >/dev/null 2>&1)
assert_eq "DOMAIN=<unset>" "$(head -n1 "${tmp5}/docker_env.log")" "--domain is never exported as DOMAIN"

echo "test: select_candidates keeps a kept id however large the keep set"
kept_id=$(img_id 4)
big_keep="${kept_id}"$'\n'"$(for ((i = 0; i < 4000; i++)); do img_id 9; echo; done)"
assert_eq "" "$(with_deploy "$ws_helpers" select_candidates "${kept_id} <none>" "$big_keep")" \
  "select_candidates: an id early in a keep set larger than a pipe buffer is still kept"

# ---- instance domain and standalone profile (full main, PATH shims) ----
#
# These cases run main end to end with write_deploy_shims: docker calls go
# to <ws>/docker.log, curl calls to <ws>/curl.log, and .env is copied to
# <ws>/env_at_up on `compose up` so a case can tell what was written before
# the stack started.

# add_deploy_shims <ws>: install the logging docker and curl shims in <ws>/shim.
add_deploy_shims() {
  local ws="$1"
  write_deploy_shims "$ws" "${ws}/docker.log" "${ws}/curl.log"
  : > "${ws}/docker.log"
  : > "${ws}/curl.log"
}

# main_ws -> stdout: a workspace with the real manifest, the real
# config/local.yaml.example and the deploy shims, and no .env (install mode).
main_ws() {
  local ws
  ws=$(mktemp_dir)
  setup_workspace "$ws" ""
  cp "${SCRIPT_DIR}/../deploy-manifest.tsv" "${ws}/bin/"
  mkdir -p "${ws}/config"
  cp "${SCRIPT_DIR}/../../config/local.yaml.example" "${ws}/config/"
  add_deploy_shims "$ws"
  echo "$ws"
}

# upgrade_ws <local.yaml domain or ""> [.env line ...] -> stdout: a main_ws
# whose .env (mode 600, as install leaves it) holds every manifest secret and
# the BACKUP_HOST_DIR of an existing directory, followed by the given lines,
# and whose config/local.yaml (mode 600, as install leaves it) sets that
# domain (no domain: key when it is empty). Both files exist, as on every
# working install, so main detects upgrade mode.
upgrade_ws() {
  local domain="$1"
  shift
  local ws
  ws=$(main_ws)
  {
    cat "${FIXTURES}/env_complete"
    echo "CALENDAR_IMPORT_HMAC_SECRET=existing"
  } > "${ws}/.env"
  use_existing_backup_dir "$ws"
  if [[ $# -gt 0 ]]; then printf '%s\n' "$@" >> "${ws}/.env"; fi
  chmod 600 "${ws}/.env"
  if [[ -n "$domain" ]]; then
    printf '# Pavillion Local Configuration\ndomain: "%s"\n' "$domain" > "${ws}/config/local.yaml"
  else
    printf '# Pavillion Local Configuration\n' > "${ws}/config/local.yaml"
  fi
  chmod 600 "${ws}/config/local.yaml"
  echo "$ws"
}

# deploy_main <ws> [NAME=value ...] [-- deploy argument ...] -> stdout: the
# run's output, then EXIT:<code>. Runs non-interactively with the shims on
# PATH, after unsetting the settings deploy.sh resolves.
deploy_main() {
  local ws="$1"
  shift
  local -a envs=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do
    envs+=("$1")
    shift
  done
  if [[ $# -gt 0 ]]; then shift; fi
  (
    unset DOMAIN APP_PORT COMPOSE_PROFILES BACKUP_HOST_DIR PAVILLION_IMAGE_TAG SUDO_USER SUDO_GID
    cd "$ws" && env ${envs[@]+"${envs[@]}"} PATH="${ws}/shim:${PATH}" \
      bash bin/deploy.sh --non-interactive --health-timeout=3 "$@" 2>&1
    echo "EXIT:$?"
  ) || true
}

# save_files <ws> / files_unchanged <ws>: snapshot .env and config/local.yaml,
# then report "yes" if both are byte-identical to the snapshot.
save_files() {
  cp "$1/.env" "$1/saved.env"
  cp "$1/config/local.yaml" "$1/saved.local.yaml"
}
files_unchanged() {
  if cmp -s "$1/.env" "$1/saved.env" && cmp -s "$1/config/local.yaml" "$1/saved.local.yaml"; then
    echo yes
  else
    echo no
  fi
}

# composed_up <ws> -> "yes" if the run reached docker compose up.
composed_up() { if grep -q 'compose up' "$1/docker.log"; then echo yes; else echo no; fi; }
# pulled <ws> -> "yes" if the run reached docker compose pull.
pulled() { if grep -q 'compose pull' "$1/docker.log"; then echo yes; else echo no; fi; }
# proxy_calls <ws> -> stdout: the https curl calls the run made.
proxy_calls() { grep 'https://' "$1/curl.log" || true; }
# warn_lines <output> / error_lines <output> -> stdout: the run's [WARN] or
# [ERROR] lines.
warn_lines() { printf '%s\n' "$1" | grep -F '[WARN]' || true; }
error_lines() { printf '%s\n' "$1" | grep -F '[ERROR]' || true; }

# file_mode <path> -> stdout: the file's permission bits, e.g. 600.
file_mode() {
  if [[ "$(uname)" == "Darwin" ]]; then stat -f "%Lp" "$1"; else stat -c "%a" "$1"; fi
}

# assert_private_files <ws> <label>: .env and every file in secrets/ are
# mode 600.
assert_private_files() {
  local ws="$1" label="$2" path loose=""
  for path in "${ws}/.env" "${ws}/secrets/"*; do
    [[ -e "$path" ]] || continue
    [[ "$(file_mode "$path")" == 600 ]] || loose="${loose} ${path#"${ws}/"}:$(file_mode "$path")"
  done
  assert_eq "" "$loose" "${label}: .env and secrets/ files are mode 600"
}

# wrote_nothing <ws> -> "yes" if the run left no .env, .deploy-state,
# config/local.yaml, backups directory or file in secrets/ (setup_workspace creates the
# directory itself) and never reached docker compose up.
wrote_nothing() {
  if [[ ! -e "$1/.env" && ! -e "$1/.deploy-state" && ! -e "$1/config/local.yaml" \
    && ! -e "$1/backups" && -z "$(ls -A "$1/secrets")" && "$(composed_up "$1")" == no ]]; then
    echo yes
  else
    echo no
  fi
}

echo "test: install with --domain writes DOMAIN to .env and the domain to config/local.yaml"
ws=$(main_ws)
output=$(deploy_main "$ws" -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "install exits 0"
assert_eq "DOMAIN=events.example.org" "$(grep '^DOMAIN=' "${ws}/.env" || true)" "install writes one DOMAIN line to .env"
assert_eq 'domain: "events.example.org"' "$(grep '^domain:' "${ws}/config/local.yaml" || true)" \
  "install writes the domain to config/local.yaml"
assert_eq "yes" "$(sed 's|events\.example\.org|pavillion.example.org|g' "${ws}/config/local.yaml" \
  | cmp -s - "${ws}/config/local.yaml.example" && echo yes || echo no)" \
  "config/local.yaml differs from the example only where the placeholder domain was"
assert_eq "DOMAIN=events.example.org" "$(grep '^DOMAIN=' "${ws}/env_at_up" || true)" "DOMAIN is in .env before docker compose up"
assert_eq "" "$(grep '^COMPOSE_PROFILES=' "${ws}/.env" || true)" "without the standalone profile, COMPOSE_PROFILES is not written"
assert_private_files "$ws" "install"

echo "test: install with COMPOSE_PROFILES=standalone in the environment records the profile"
ws=$(main_ws)
output=$(deploy_main "$ws" COMPOSE_PROFILES=standalone -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "standalone install exits 0"
assert_eq "COMPOSE_PROFILES=standalone" "$(grep '^COMPOSE_PROFILES=' "${ws}/env_at_up" || true)" \
  "COMPOSE_PROFILES=standalone is in .env before docker compose up"
assert_eq "DOMAIN=events.example.org" "$(grep '^DOMAIN=' "${ws}/env_at_up" || true)" "standalone install also writes DOMAIN"

echo "test: install with standalone in the shell and another profile in .env warns and keeps the line"
ws=$(main_ws)
printf 'COMPOSE_PROFILES=foo\n' > "${ws}/.env"
output=$(deploy_main "$ws" COMPOSE_PROFILES=standalone -- --domain=events.example.org --install-only)
assert_eq "0" "${output##*EXIT:}" "install with a stored profile exits 0"
assert_eq "1" "$(count_lines "$(warn_lines "$output")" 'COMPOSE_PROFILES=foo')" "one warning names the line to change"
assert_eq "COMPOSE_PROFILES=foo" "$(grep '^COMPOSE_PROFILES=' "${ws}/.env" || true)" ".env keeps its one COMPOSE_PROFILES line"

echo "test: install with an invalid --domain exits 1 and writes no domain"
ws=$(main_ws)
output=$(deploy_main "$ws" -- '--domain=Events.example.org')
assert_eq "1" "${output##*EXIT:}" "an uppercase --domain exits 1"
assert_contains "$output" "lowercase hostname such as events.example.org" "the error names the accepted form"
assert_contains "$output" "--domain" "the error names where the value came from"
assert_eq "no" "$([[ -f "${ws}/config/local.yaml" ]] && echo yes || echo no)" "no config/local.yaml is written"
assert_eq "" "$(grep '^DOMAIN=' "${ws}/.env" 2>/dev/null || true)" "no DOMAIN is written to .env"
assert_eq "no" "$(composed_up "$ws")" "an invalid --domain never reaches docker compose up"
assert_eq "yes" "$(wrote_nothing "$ws")" "an invalid --domain writes no secret, .env or .deploy-state"

echo "test: an existing .env DOMAIN wins over a different --domain"
ws=$(main_ws)
printf 'DOMAIN=stored.example.org\n' > "${ws}/.env"
output=$(deploy_main "$ws" -- --domain=flag.example.org --install-only)
assert_eq "0" "${output##*EXIT:}" "install with a stored DOMAIN exits 0"
warnings=$(warn_lines "$output")
assert_eq "1" "$(count_lines "$warnings" 'stored.example.org')" "one warning names the kept value"
assert_contains "$warnings" "flag.example.org" "the warning also names the --domain value"
assert_eq "DOMAIN=stored.example.org" "$(grep '^DOMAIN=' "${ws}/.env" || true)" ".env keeps its one DOMAIN line"
assert_eq 'domain: "stored.example.org"' "$(grep '^domain:' "${ws}/config/local.yaml" || true)" \
  "config/local.yaml gets the kept value"

echo "test: upgrade with standalone active and no DOMAIN backfills it from config/local.yaml"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone)
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "backfill upgrade exits 0"
assert_eq "DOMAIN=events.example.org" "$(tail -n1 "${ws}/.env")" "DOMAIN is appended as the last line of .env"
assert_contains "$output" "DOMAIN=events.example.org" "the backfill is logged"
assert_eq "DOMAIN=events.example.org" "$(grep '^DOMAIN=' "${ws}/env_at_up" | tail -n1)" "DOMAIN is in .env before docker compose up"
assert_private_files "$ws" "backfill upgrade"

echo "test: upgrade with standalone active and an empty DOMAIN backfills it"
for empty_line in 'DOMAIN=' 'DOMAIN=""' 'DOMAIN= # set me'; do
  ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone "$empty_line")
  output=$(deploy_main "$ws" -- --skip-git-pull)
  assert_eq "0" "${output##*EXIT:}" "[${empty_line}] upgrade exits 0"
  assert_eq "DOMAIN=events.example.org" "$(tail -n1 "${ws}/.env")" "[${empty_line}] the last line of .env is the domain"
done

echo "test: upgrade leaves an .env that sets DOMAIN byte-identical"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone DOMAIN=events.example.org)
save_files "$ws"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "upgrade with DOMAIN set exits 0"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"
assert_eq "" "$(warn_lines "$output")" "agreeing values produce no warning"

echo "test: upgrade without the standalone profile backfills nothing"
ws=$(upgrade_ws events.example.org)
save_files "$ws"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "non-standalone upgrade exits 0"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

echo "test: upgrade with standalone only in the shell records it, so a plain re-run still checks the proxy"
ws=$(upgrade_ws events.example.org)
output=$(deploy_main "$ws" COMPOSE_PROFILES=standalone -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "upgrade with a shell profile exits 0"
assert_eq "COMPOSE_PROFILES=standalone" "$(grep '^COMPOSE_PROFILES=' "${ws}/env_at_up" || true)" \
  "COMPOSE_PROFILES=standalone is in .env before docker compose up"
assert_eq "" "$(warn_lines "$output")" "recording the profile produces no warning"
assert_private_files "$ws" "upgrade with a shell profile"
save_files "$ws"
: > "${ws}/curl.log"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "the plain re-run exits 0"
assert_eq "yes" "$([[ -n "$(proxy_calls "$ws")" ]] && echo yes || echo no)" "the plain re-run checks the proxy over https"
assert_eq "yes" "$(files_unchanged "$ws")" "the plain re-run leaves .env byte-identical"

echo "test: upgrade with no profile in the shell writes no COMPOSE_PROFILES"
ws=$(upgrade_ws events.example.org DOMAIN=events.example.org)
save_files "$ws"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "upgrade with no shell profile exits 0"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

echo "test: upgrade with a shell profile list without standalone writes no COMPOSE_PROFILES"
ws=$(upgrade_ws events.example.org DOMAIN=events.example.org)
save_files "$ws"
output=$(deploy_main "$ws" COMPOSE_PROFILES=foo -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "upgrade with another shell profile exits 0"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

echo "test: upgrade with standalone among other shell profiles records only standalone"
ws=$(upgrade_ws events.example.org DOMAIN=events.example.org)
output=$(deploy_main "$ws" COMPOSE_PROFILES=foo,standalone -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "upgrade with a shell profile list exits 0"
assert_eq "COMPOSE_PROFILES=standalone" "$(grep '^COMPOSE_PROFILES=' "${ws}/.env" || true)" "only standalone is recorded"

echo "test: upgrade with standalone in the shell and another profile in .env warns and keeps the line"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=foo DOMAIN=events.example.org)
save_files "$ws"
output=$(deploy_main "$ws" COMPOSE_PROFILES=standalone -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "upgrade with a stored profile exits 0"
warnings=$(warn_lines "$output")
assert_eq "1" "$(count_lines "$warnings" 'COMPOSE_PROFILES=foo')" "one warning names the line to change"
assert_eq "1" "$(count_lines "$warnings" 'WARN')" "it is the only warning"
assert_contains "$warnings" "COMPOSE_PROFILES=foo,standalone" "the warning gives the corrected line"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

echo "test: upgrade with standalone in the shell and already in .env's list is silent"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone,foo DOMAIN=events.example.org)
save_files "$ws"
output=$(deploy_main "$ws" COMPOSE_PROFILES=standalone -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "upgrade with standalone stored exits 0"
assert_eq "" "$(warn_lines "$output")" "a stored list with standalone produces no warning"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

echo "test: without standalone, .env and config/local.yaml disagreeing warns and rewrites neither"
ws=$(upgrade_ws yaml.example.org DOMAIN=env.example.org)
save_files "$ws"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "disagreeing non-standalone upgrade exits 0"
warnings=$(warn_lines "$output")
assert_eq "1" "$(count_lines "$warnings" 'env.example.org')" "one warning names the .env value"
assert_contains "$warnings" "yaml.example.org" "the warning names the config/local.yaml value"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

# The [WARN] line for a disagreement already names both values and both
# files, so the refusal cases below assert on the [ERROR] lines alone.
echo "test: under standalone, .env and config/local.yaml disagreeing exits 3 before compose pull"
ws=$(upgrade_ws yaml.example.org COMPOSE_PROFILES=standalone DOMAIN=env.example.org)
save_files "$ws"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "3" "${output##*EXIT:}" "disagreeing standalone upgrade exits 3"
errors=$(error_lines "$output")
assert_contains "$errors" "(Caddy) would serve 'env.example.org' (DOMAIN in ${ws}/.env)" \
  "the error names the proxy's value and where it is set"
assert_contains "$errors" "the app answers as 'yaml.example.org' (domain: in config/local.yaml)" \
  "the error names the app's value and where it is set"
assert_contains "$errors" "Set DOMAIN=yaml.example.org in ${ws}/.env" "the error gives the fix and where to make it"
assert_eq "no" "$(pulled "$ws")" "docker compose pull never runs"
assert_eq "no" "$(composed_up "$ws")" "docker compose up never runs"
assert_eq "" "$(proxy_calls "$ws")" "no https call is made"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"
assert_eq "0" "$(count_lines "$output" 'Deploy complete.')" "Deploy complete. is never printed"

echo "test: under standalone, a shell DOMAIN is the one compared with config/local.yaml"
ws=$(upgrade_ws yaml.example.org COMPOSE_PROFILES=standalone DOMAIN=yaml.example.org)
output=$(deploy_main "$ws" DOMAIN=shell.example.org -- --skip-git-pull)
assert_eq "3" "${output##*EXIT:}" "a shell DOMAIN naming another host exits 3"
errors=$(error_lines "$output")
assert_contains "$errors" "would serve 'shell.example.org' (DOMAIN in the shell environment)" \
  "the error names the shell value and the shell environment"
assert_contains "$errors" "Set DOMAIN=yaml.example.org in the shell environment" "the fix is to be made in the shell environment"
assert_eq "no" "$(pulled "$ws")" "docker compose pull never runs"

echo "test: under standalone, a DOMAIN exported empty exits 3, as Compose would give Caddy its default"
ws=$(upgrade_ws yaml.example.org COMPOSE_PROFILES=standalone DOMAIN=yaml.example.org)
output=$(deploy_main "$ws" DOMAIN= -- --skip-git-pull)
assert_eq "3" "${output##*EXIT:}" "a DOMAIN exported empty exits 3"
errors=$(error_lines "$output")
assert_contains "$errors" "no domain is set for its proxy" "the error says the proxy has no domain"
assert_contains "$errors" "Set DOMAIN=yaml.example.org in the shell environment" "the fix names the domain and the shell environment"
assert_eq "no" "$(pulled "$ws")" "docker compose pull never runs"

echo "test: under standalone, domains differing only in case deploy"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone DOMAIN=Events.example.org)
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "a case-only difference exits 0"
assert_eq "yes" "$(composed_up "$ws")" "a case-only difference reaches docker compose up"

echo "test: --docker-only under standalone with a domain only in config/local.yaml exits 3"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone)
save_files "$ws"
output=$(deploy_main "$ws" -- --docker-only)
assert_eq "3" "${output##*EXIT:}" "--docker-only with no DOMAIN exits 3"
errors=$(error_lines "$output")
assert_contains "$errors" "no domain is set for its proxy" "the error says the proxy has no domain"
assert_contains "$errors" "Set DOMAIN=events.example.org in ${ws}/.env" "the fix names the config/local.yaml domain"
assert_eq "no" "$(pulled "$ws")" "docker compose pull never runs"
assert_eq "" "$(proxy_calls "$ws")" "no https call is made"
assert_eq "0" "$(count_lines "$output" 'Usual causes: DNS')" "no DNS or ports diagnosis is printed"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

echo "test: an unusable config/local.yaml domain is never suggested as DOMAIN"
ws=$(upgrade_ws https://events.example.org COMPOSE_PROFILES=standalone)
output=$(deploy_main "$ws" -- --docker-only)
assert_eq "3" "${output##*EXIT:}" "a scheme in config/local.yaml exits 3 on --docker-only"
assert_contains "$(error_lines "$output")" "(domain: in config/local.yaml) is not a bare hostname" \
  "the error says the config/local.yaml value is not a bare hostname"
assert_eq "0" "$(count_lines "$output" 'DOMAIN=https://')" "the unusable value is never suggested"

echo "test: an unusable DOMAIN is reported as unusable, not as a disagreement"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone 'DOMAIN=https://events.example.org')
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "3" "${output##*EXIT:}" "a scheme in DOMAIN exits 3"
assert_contains "$(error_lines "$output")" "(DOMAIN in ${ws}/.env) is not a bare hostname" \
  "the error says the DOMAIN value is not a bare hostname"
assert_eq "0" "$(count_lines "$output" 'would serve')" "no disagreement error is printed"

echo "test: a standalone install refused for a disagreement shows the DOMAIN line it wrote"
ws=$(main_ws)
printf 'domain: "yaml.example.org"\n' > "${ws}/config/local.yaml"
output=$(deploy_main "$ws" COMPOSE_PROFILES=standalone DOMAIN=shell.example.org)
assert_eq "3" "${output##*EXIT:}" "a disagreeing standalone install exits 3"
assert_contains "$output" "Wrote DOMAIN=shell.example.org to .env" "the line written to .env is logged"
assert_contains "${output#*Wrote DOMAIN=shell.example.org to .env}" "would serve 'shell.example.org'" \
  "the disagreement error follows it"
assert_eq "no" "$(composed_up "$ws")" "docker compose up never runs"

echo "test: a standalone install takes config/local.yaml's domain over --domain"
ws=$(main_ws)
printf 'domain: "yaml.example.org"\n' > "${ws}/config/local.yaml"
cp "${ws}/config/local.yaml" "${ws}/saved.local.yaml"
output=$(deploy_main "$ws" COMPOSE_PROFILES=standalone -- --domain=other.example.org)
assert_eq "0" "${output##*EXIT:}" "a differing --domain exits 0"
assert_eq "yes" "$(composed_up "$ws")" "the install reaches docker compose up"
assert_eq "DOMAIN=yaml.example.org" "$(grep '^DOMAIN=' "${ws}/.env" || true)" ".env gets config/local.yaml's domain"
assert_eq "1" "$(count_lines "$(warn_lines "$output")" 'other.example.org')" "one warning names the --domain value"
assert_eq "yes" "$(cmp -s "${ws}/config/local.yaml" "${ws}/saved.local.yaml" && echo yes || echo no)" \
  "config/local.yaml is unchanged"

echo "test: upgrade with standalone active and no resolvable domain exits 3 before compose up"
ws=$(upgrade_ws "" COMPOSE_PROFILES=standalone)
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "3" "${output##*EXIT:}" "no domain under standalone exits 3"
assert_contains "$output" "DOMAIN=<your domain>" "the error says to add DOMAIN to .env"
assert_eq "no" "$(composed_up "$ws")" "docker compose up never runs"
output=$(deploy_main "$ws" -- --docker-only)
assert_eq "3" "${output##*EXIT:}" "--docker-only with no domain under standalone exits 3"
assert_eq "no" "$(composed_up "$ws")" "--docker-only never reaches docker compose up"

echo "test: a stored domain failing the hostname rule warns and never blocks the upgrade"
ws=$(upgrade_ws Events.Example.org DOMAIN=Events.Example.org)
save_files "$ws"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "an uppercase stored domain exits 0"
assert_contains "$(warn_lines "$output")" "Events.Example.org" "a warning names the stored value"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

echo "test: a standalone backfill copies an uppercase stored domain verbatim, with a warning"
ws=$(upgrade_ws Events.Example.org COMPOSE_PROFILES=standalone)
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "uppercase backfill exits 0"
assert_contains "$(warn_lines "$output")" "Events.Example.org" "a warning names the stored value"
assert_eq "DOMAIN=Events.Example.org" "$(tail -n1 "${ws}/.env")" "the stored value is copied verbatim"

echo "test: a standalone stored domain containing a scheme exits 3 before compose up"
ws=$(upgrade_ws https://events.example.org COMPOSE_PROFILES=standalone)
cp "${ws}/.env" "${ws}/saved.env"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "3" "${output##*EXIT:}" "a scheme in config/local.yaml exits 3"
assert_contains "$output" "https://events.example.org" "the error names the stored value"
assert_eq "no" "$(composed_up "$ws")" "docker compose up never runs"
assert_eq "yes" "$(cmp -s "${ws}/.env" "${ws}/saved.env" && echo yes || echo no)" "the value is not copied to .env"
ws=$(upgrade_ws "" COMPOSE_PROFILES=standalone 'DOMAIN=https://events.example.org')
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "3" "${output##*EXIT:}" "a scheme in .env exits 3"
assert_eq "no" "$(composed_up "$ws")" "docker compose up never runs"

echo "test: a shell-exported DOMAIN differing from .env warns once and wins"
ws=$(upgrade_ws "" DOMAIN=env.example.org)
save_files_env=$(cat "${ws}/.env")
output=$(deploy_main "$ws" DOMAIN=shell.example.org -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "shell-versus-.env upgrade exits 0"
warnings=$(warn_lines "$output")
assert_eq "1" "$(count_lines "$warnings" 'shell.example.org')" "one warning names the shell value"
assert_contains "$warnings" "keeping 'shell.example.org'" "the shell value is the one kept"
assert_contains "$warnings" "env.example.org" "the warning names the .env value"
assert_eq "$save_files_env" "$(cat "${ws}/.env")" ".env is not rewritten"
ws=$(upgrade_ws "" COMPOSE_PROFILES=standalone 'DOMAIN=https://events.example.org')
output=$(deploy_main "$ws" DOMAIN=shell.example.org -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "a usable shell DOMAIN wins over an unusable .env value under standalone"

echo "test: --domain on upgrade is compared, warned about and never written"
ws=$(upgrade_ws events.example.org DOMAIN=events.example.org)
save_files "$ws"
output=$(deploy_main "$ws" -- --skip-git-pull --domain=other.example.org)
assert_eq "0" "${output##*EXIT:}" "upgrade with a differing --domain exits 0"
assert_contains "$(warn_lines "$output")" "other.example.org" "a warning names the --domain value"
assert_eq "yes" "$(files_unchanged "$ws")" ".env and config/local.yaml are byte-identical"

# ---- incomplete install, finished on re-run ----

echo "test: detect_mode is upgrade only when both .env and config/local.yaml exist"
ws_detect=$(mktemp_dir)
mkdir -p "${ws_detect}/config"
# A config/local.yaml of "dir" is the empty directory Docker creates when
# docker compose up runs before the file exists: it counts as present.
while IFS='|' read -r has_env has_yaml expected; do
  rm -rf "${ws_detect}/.env" "${ws_detect}/config/local.yaml"
  if [[ "$has_env" == yes ]]; then printf 'JWT_SECRET=x\n' > "${ws_detect}/.env"; fi
  if [[ "$has_yaml" == yes ]]; then printf 'domain: "events.example.org"\n' > "${ws_detect}/config/local.yaml"; fi
  if [[ "$has_yaml" == dir ]]; then mkdir "${ws_detect}/config/local.yaml"; fi
  assert_eq "$expected" "$(with_deploy "$ws_detect" detect_mode)" \
    "detect_mode: .env ${has_env}, config/local.yaml ${has_yaml} -> ${expected}"
done <<'TABLE'
no|no|install
yes|no|install
no|yes|install
yes|yes|upgrade
yes|dir|upgrade
TABLE

# assert_directory_remedy <output> <ws> <run>: the refusal names, in order, the
# removal of the failed run's containers, the rmdir and the re-run, and the
# script ran none of it.
assert_directory_remedy() {
  local output="$1" ws="$2" run="$3" removal rmdir_step rerun
  removal=$(printf '%s\n' "$output" | grep -n -F "cd ${ws} && docker compose rm --stop --force app worker" | cut -d: -f1 || true)
  rmdir_step=$(printf '%s\n' "$output" | grep -n -F "rmdir ${ws}/config/local.yaml" | cut -d: -f1 || true)
  rerun=$(printf '%s\n' "$output" | grep -n -F "re-run bin/deploy.sh" | cut -d: -f1 || true)
  assert_eq "yes" "$([[ -n "$removal" && -n "$rmdir_step" && -n "$rerun" ]] \
    && (( removal < rmdir_step && rmdir_step < rerun )) && echo yes || echo no)" \
    "${run}: the error says to remove the app and worker containers, then rmdir, then re-run"
  assert_contains "$output" "deletes no data" "${run}: the error says removing the containers deletes no data"
  assert_eq "" "$(cat "${ws}/docker.log" 2>/dev/null || true)" "${run}: the run makes no docker call, so it removes no container"
  assert_eq "yes" "$([[ -d "${ws}/config/local.yaml" ]] && echo yes || echo no)" "${run}: the run leaves the directory in place"
}

echo "test: an install refuses a config/local.yaml that is a directory, before writing anything"
ws=$(main_ws)
mkdir "${ws}/config/local.yaml"
output=$(deploy_main "$ws" -- --domain=events.example.org)
assert_eq "1" "${output##*EXIT:}" "a directory at config/local.yaml exits 1"
assert_contains "$output" "config/local.yaml is a directory" "the error says config/local.yaml is a directory"
assert_directory_remedy "$output" "$ws" "install"
assert_eq "" "$(printf '%s\n' "$output" | grep -F "Created config/local.yaml" || true)" "the run does not claim to have created config/local.yaml"
assert_eq "no" "$([[ -e "${ws}/.env" || -e "${ws}/.deploy-state" ]] && echo yes || echo no)" \
  "no .env or .deploy-state is written"
assert_eq "" "$(ls -A "${ws}/secrets")" "no secret file is written"
assert_eq "no" "$(composed_up "$ws")" "the run never reaches docker compose up"

echo "test: an upgrade refuses a config/local.yaml that is a directory"
ws=$(upgrade_ws "")
rm -f "${ws}/config/local.yaml"
mkdir "${ws}/config/local.yaml"
cp "${ws}/.env" "${ws}/saved.env"
output=$(deploy_main "$ws")
assert_eq "1" "${output##*EXIT:}" "a directory at config/local.yaml with .env present exits 1"
assert_contains "$output" "config/local.yaml is a directory" "the error says config/local.yaml is a directory"
assert_directory_remedy "$output" "$ws" "upgrade"
assert_eq "yes" "$(cmp -s "${ws}/.env" "${ws}/saved.env" && echo yes || echo no)" ".env is byte-identical"
assert_eq "no" "$(composed_up "$ws")" "the run never reaches docker compose up"

echo "test: the directory remedy quotes an install path with a space and a backslash"
ws="$(main_ws)/my \\;site"
mkdir -p "${ws}/config/local.yaml"
cp -R "${ws%/*}/bin" "${ws}/"
output=$(with_deploy "$ws" require_local_yaml_not_directory 2>&1; echo "EXIT:$?")
assert_eq "1" "${output##*EXIT:}" "require_local_yaml_not_directory returns 1"
quoted=$(printf '%q' "$ws")
assert_contains "$output" "cd ${quoted} && docker compose rm" "the cd path is quoted"
assert_contains "$output" "rmdir ${quoted}/config/local.yaml" "the rmdir path is quoted"

echo "test: write_local_yaml refuses a directory at config/local.yaml"
ws=$(main_ws)
mkdir "${ws}/config/local.yaml"
output=$(with_deploy "$ws" write_local_yaml events.example.org 2>&1; echo "EXIT:$?")
assert_eq "1" "${output##*EXIT:}" "write_local_yaml returns 1"
assert_contains "$output" "config/local.yaml is a directory" "write_local_yaml says why"
assert_eq "" "$(printf '%s\n' "$output" | grep -F "Created config/local.yaml" || true)" "write_local_yaml does not claim success"

# local_yaml_temps <ws> -> stdout: everything named config/.local.yaml.*.
local_yaml_temps() { find "$1/config" -name '.local.yaml.*'; }

echo "test: a failed write_local_yaml leaves no file behind, and the next run is an install"
while IFS='|' read -r label settings; do
  ws=$(main_ws)
  # With .env present, a config/local.yaml left behind would mean an upgrade.
  printf 'DOMAIN=events.example.org\n' > "${ws}/.env"
  chmod 600 "${ws}/.env"
  # shellcheck disable=SC2086 # settings is a list of NAME=value words
  output=$(with_deploy "$ws" PATH="${ws}/shim:${PATH}" $settings \
    write_local_yaml events.example.org 2>&1; echo "EXIT:$?")
  assert_eq "1" "${output##*EXIT:}" "failed ${label}: write_local_yaml returns 1"
  assert_contains "$output" "Could not write config/local.yaml" "failed ${label}: the error names config/local.yaml"
  assert_eq "" "$(printf '%s\n' "$output" | grep -F "Created config/local.yaml" || true)" \
    "failed ${label}: write_local_yaml does not claim success"
  assert_eq "no" "$([[ -e "${ws}/config/local.yaml" ]] && echo yes || echo no)" "failed ${label}: no config/local.yaml"
  assert_eq "" "$(local_yaml_temps "$ws")" "failed ${label}: no temporary file"
  output=$(deploy_main "$ws" -- --domain=events.example.org)
  assert_eq "0" "${output##*EXIT:}" "failed ${label}: the next run exits 0"
  assert_contains "$output" "Detected mode: install" "failed ${label}: the next run is an install"
  assert_contains "$output" "Created config/local.yaml" "failed ${label}: the next run writes config/local.yaml"
done <<'TABLE'
sed|SHIM_SED_EXIT=1
chmod|SHIM_CHMOD_MODE=600 SHIM_CHMOD_EXIT=1
mv|SHIM_MV_EXIT=1
TABLE

echo "test: write_local_yaml removes leftover temporary files, and nothing else"
ws=$(main_ws)
echo '# partial' > "${ws}/config/.local.yaml.AbC123"
echo '# partial' > "${ws}/config/.local.yaml.dEf456"
echo 'swap' > "${ws}/config/.local.yaml.swp"
mkdir "${ws}/config/.local.yaml.direct"
echo 'kept' > "${ws}/link-target"
ln -s "${ws}/link-target" "${ws}/config/.local.yaml.linked"
output=$(with_deploy "$ws" write_local_yaml events.example.org 2>&1; echo "EXIT:$?")
assert_eq "0" "${output##*EXIT:}" "write_local_yaml succeeds past the leftovers"
assert_eq "${ws}/config/.local.yaml.direct
${ws}/config/.local.yaml.linked
${ws}/config/.local.yaml.swp" "$(local_yaml_temps "$ws" | sort)" "the directory, the symlink and the Vim swap file remain"
assert_eq "kept" "$(cat "${ws}/link-target")" "the symlink's target is untouched"
assert_eq 'domain: "events.example.org"' "$(grep '^domain:' "${ws}/config/local.yaml" || true)" \
  "config/local.yaml carries the domain"

echo "test: write_local_yaml renames a temporary file beside config/local.yaml, whose name git ignores"
ws=$(main_ws)
output=$(with_deploy "$ws" PATH="${ws}/shim:${PATH}" write_local_yaml events.example.org 2>&1; echo "EXIT:$?")
assert_eq "0" "${output##*EXIT:}" "write_local_yaml succeeds"
# In the same directory, so that mv is a rename and never a copy; and named as
# the leftover clean-up expects.
mv_source=$(cat "${ws}/mv_source" 2>/dev/null || true)
temp_name="${mv_source#"${ws}/"}"
assert_eq "yes" "$([[ "$temp_name" == config/.local.yaml.?????? ]] && echo yes || echo no)" \
  "the temporary file is config/.local.yaml. plus six characters (got '${mv_source}')"
# The repository's own .gitignore in a scratch repository: a source archive has
# no .git, and git refuses a checkout another user owns.
ignore_repo=$(mktemp_dir)
git init -q "$ignore_repo"
cp "${SCRIPT_DIR}/../../.gitignore" "${ignore_repo}/.gitignore"
assert_eq "yes" "$(outcome git -C "$ignore_repo" check-ignore -q "$temp_name")" \
  "the temporary name '${temp_name}' is ignored"
assert_eq "no" "$(outcome git -C "$ignore_repo" check-ignore -q config/local.yaml.example)" \
  "config/local.yaml.example is not ignored"

echo "test: an install whose stored .env DOMAIN cannot be copied writes nothing and exits non-zero"
ws=$(main_ws)
printf 'DOMAIN=https://events.example.org\n' > "${ws}/.env"
chmod 600 "${ws}/.env"
cp "${ws}/.env" "${ws}/saved.env"
output=$(deploy_main "$ws")
assert_eq "3" "${output##*EXIT:}" "an unstorable stored DOMAIN exits 3"
assert_contains "$output" "is not a bare hostname" "the error explains the stored DOMAIN"
assert_eq "yes" "$(cmp -s "${ws}/.env" "${ws}/saved.env" && echo yes || echo no)" ".env is byte-identical"
assert_eq "no" "$([[ -e "${ws}/.deploy-state" || -e "${ws}/config/local.yaml" ]] && echo yes || echo no)" \
  "no .deploy-state or config/local.yaml is written"
assert_eq "" "$(ls -A "${ws}/secrets")" "no secret file is written"
assert_eq "no" "$(composed_up "$ws")" "the run never reaches docker compose up"

echo "test: an install that cannot resolve a domain writes nothing and exits 1"
ws=$(main_ws)
output=$(deploy_main "$ws")
assert_eq "1" "${output##*EXIT:}" "a non-interactive install without --domain exits 1"
assert_contains "$output" "--domain" "the error names --domain"
assert_eq "yes" "$(wrote_nothing "$ws")" "no .env, .deploy-state, secret file or config/local.yaml is written"
for answer in '' 'Events.example.org'; do
  ws=$(main_ws)
  output=$( (unset DOMAIN APP_PORT COMPOSE_PROFILES BACKUP_HOST_DIR PAVILLION_IMAGE_TAG
    cd "$ws" && printf '%s\n' "$answer" | DEPLOY_FORCE_INTERACTIVE=1 PATH="${ws}/shim:${PATH}" \
      bash bin/deploy.sh --health-timeout=3 2>&1; echo "EXIT:$?") || true)
  assert_eq "1" "${output##*EXIT:}" "prompted answer '${answer}' exits 1"
  assert_eq "yes" "$(wrote_nothing "$ws")" "prompted answer '${answer}' writes nothing"
done

# add_openssl_shim <ws>: a deterministic openssl in <ws>/shim, so two
# workspaces generate the same secrets and their end states can be compared.
add_openssl_shim() {
  cat > "$1/shim/openssl" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "rand -base64 32") echo "ZGV0ZXJtaW5pc3RpYy1iYXNlNjQtc2VjcmV0LXZhbHVl" ;;
  "rand -hex 32") echo "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" ;;
  *) exit 1 ;;
esac
EOF
  chmod +x "$1/shim/openssl"
}

# install_ws -> stdout: a main_ws with the deterministic openssl shim.
install_ws() {
  local ws
  ws=$(main_ws)
  add_openssl_shim "$ws"
  echo "$ws"
}

# same_install <ws a> <ws b> -> "yes" if the two have the same .env lines
# (in any order: two paths may append in different orders, which means
# nothing to Compose or env_get for distinct keys; each workspace's own path
# reads <ws>), the same files in secrets/ and the same config/local.yaml.
same_install() {
  if [[ "$(sed "s|$1|<ws>|g" "$1/.env" | sort)" == "$(sed "s|$2|<ws>|g" "$2/.env" | sort)" ]] \
    && diff -r "$1/secrets" "$2/secrets" >/dev/null \
    && cmp -s "$1/config/local.yaml" "$2/config/local.yaml"; then
    echo yes
  else
    echo no
  fi
}

echo "test: an interrupted install finishes on re-run with the end state of one clean run"
clean=$(install_ws)
output=$(deploy_main "$clean" -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "the clean install exits 0"
assert_private_files "$clean" "clean install"
assert_eq "BACKUP_HOST_DIR=${clean}/backups" "$(grep '^BACKUP_HOST_DIR=' "${clean}/.env" || true)" \
  "the clean install writes BACKUP_HOST_DIR once"

retry=$(install_ws)
output=$(deploy_main "$retry")
assert_eq "1" "${output##*EXIT:}" "a run with no domain stops with exit 1"
output=$(deploy_main "$retry" -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "the re-run after a missing domain exits 0"
assert_eq "yes" "$(same_install "$clean" "$retry")" "stopped before .env: the re-run matches a clean install"
assert_private_files "$retry" "retry after a missing domain"

retry=$(install_ws)
mv "${retry}/config/local.yaml.example" "${retry}/local.yaml.example.aside"
output=$(deploy_main "$retry" -- --domain=events.example.org)
assert_eq "1" "${output##*EXIT:}" "a run with no config/local.yaml.example stops with exit 1"
assert_eq "DOMAIN=events.example.org" "$(grep '^DOMAIN=' "${retry}/.env" || true)" \
  "the stopped run had written DOMAIN to .env"
assert_eq "no" "$([[ -e "${retry}/config/local.yaml" ]] && echo yes || echo no)" \
  "the stopped run wrote no config/local.yaml"
mv "${retry}/local.yaml.example.aside" "${retry}/config/local.yaml.example"
cp "${retry}/.env" "${retry}/stopped.env"
output=$(deploy_main "$retry" -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "the re-run after a missing example exits 0"
assert_contains "$output" "Detected mode: install" "a .env without config/local.yaml is detected as install"
assert_eq "$(cat "${retry}/stopped.env")" "$(cat "${retry}/.env")" "the re-run appends nothing to a complete .env"
assert_eq "yes" "$(same_install "$clean" "$retry")" "stopped after .env: the re-run matches a clean install"
assert_eq "BACKUP_HOST_DIR=${retry}/backups" "$(grep '^BACKUP_HOST_DIR=' "${retry}/.env" || true)" \
  "the re-run leaves one BACKUP_HOST_DIR"
assert_eq "yes" "$([[ -d "${retry}/backups" ]] && echo yes || echo no)" "the re-run creates the backups directory"
assert_eq "yes" "$(composed_up "$retry")" "the re-run reaches docker compose up"
assert_private_files "$retry" "retry after a missing example"

echo "test: a re-run without --domain after a stop past .env takes the domain from .env"
retry=$(install_ws)
mv "${retry}/config/local.yaml.example" "${retry}/local.yaml.example.aside"
output=$(deploy_main "$retry" -- --domain=events.example.org)
assert_eq "1" "${output##*EXIT:}" "a run with no config/local.yaml.example stops with exit 1"
mv "${retry}/local.yaml.example.aside" "${retry}/config/local.yaml.example"
output=$(deploy_main "$retry")
assert_eq "0" "${output##*EXIT:}" "the re-run without --domain exits 0"
assert_eq 'domain: "events.example.org"' "$(grep '^domain:' "${retry}/config/local.yaml" || true)" \
  "config/local.yaml carries the domain stored in .env"
assert_eq "yes" "$(same_install "$clean" "$retry")" "the re-run without --domain matches a clean install"
assert_private_files "$retry" "retry without --domain"

echo "test: an older version's failed run (every secret, no DOMAIN, no config/local.yaml) finishes on re-run"
ws=$(main_ws)
{
  cat "${FIXTURES}/env_complete"
  echo "CALENDAR_IMPORT_HMAC_SECRET=existing"
} > "${ws}/.env"
chmod 600 "${ws}/.env"
while IFS='=' read -r name value; do
  secret_file="${ws}/secrets/$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]').txt"
  printf '%s' "$value" > "$secret_file"
  chmod 600 "$secret_file"
done < "${ws}/.env"
cp "${ws}/.env" "${ws}/saved.env"
cp -R "${ws}/secrets" "${ws}/saved.secrets"
output=$(deploy_main "$ws" -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "the re-run exits 0"
assert_contains "$output" "Detected mode: install" "the half-finished install is detected as install"
assert_eq "$(cat "${ws}/saved.env")" "$(head -n "$(wc -l < "${ws}/saved.env")" "${ws}/.env")" \
  "every existing .env line stays in place, in order"
assert_eq "DOMAIN=events.example.org"$'\n'"BACKUP_HOST_DIR=${ws}/backups" \
  "$(tail -n +"$(( $(wc -l < "${ws}/saved.env") + 1 ))" "${ws}/.env")" \
  "only DOMAIN and BACKUP_HOST_DIR are appended"
assert_eq "yes" "$(diff -r "${ws}/saved.secrets" "${ws}/secrets" >/dev/null && echo yes || echo no)" \
  "no secret file is regenerated"
assert_eq 'domain: "events.example.org"' "$(grep '^domain:' "${ws}/config/local.yaml" || true)" \
  "config/local.yaml is written with the domain"
assert_eq "yes" "$(composed_up "$ws")" "the re-run reaches docker compose up"
assert_private_files "$ws" "older version's failed run"

# ---- health port and proxy check ----

# health_urls <ws> -> stdout: the http curl calls the run made.
health_urls() { grep -o 'http://[^ ]*' "$1/curl.log" || true; }

echo "test: the health poll reads APP_PORT from the shell, then .env, then the default"
ws=$(upgrade_ws "" APP_PORT=8181)
output=$(deploy_main "$ws" APP_PORT=8080 -- --docker-only)
assert_eq "0" "${output##*EXIT:}" "a shell APP_PORT run exits 0"
assert_eq "http://localhost:8080/health" "$(health_urls "$ws" | sort -u)" "the shell APP_PORT wins over .env"
: > "${ws}/curl.log"
output=$(deploy_main "$ws" -- --docker-only)
assert_eq "0" "${output##*EXIT:}" "an .env-only APP_PORT run exits 0, with no false timeout"
assert_eq "http://localhost:8181/health" "$(health_urls "$ws" | sort -u)" "an APP_PORT set only in .env is polled"
ws=$(upgrade_ws "")
output=$(deploy_main "$ws" -- --docker-only)
assert_eq "http://127.0.0.1:3000/health" "$(health_urls "$ws" | sort -u)" "no APP_PORT polls docker-compose.yml's default"

echo "test: a bracketed IPv6 APP_PORT in .env is polled on that address"
ws=$(upgrade_ws "" 'APP_PORT=[::1]:3000')
output=$(deploy_main "$ws" -- --docker-only)
assert_eq "0" "${output##*EXIT:}" "an IPv6 APP_PORT exits 0"
assert_eq "http://[::1]:3000/health" "$(health_urls "$ws" | sort -u)" "the IPv6 address and port are polled"

echo "test: a malformed APP_PORT exits 1 before any compose pull"
for bad in 'APP_PORT=localhost:3000' 'APP_PORT=3000/tcp'; do
  ws=$(upgrade_ws "" "$bad")
  output=$(deploy_main "$ws" -- --docker-only)
  assert_eq "1" "${output##*EXIT:}" "[${bad}] exits 1"
  errors=$(printf '%s\n' "$output" | grep -F '[ERROR]' || true)
  assert_contains "$errors" "APP_PORT" "[${bad}] the error names the variable"
  assert_contains "$errors" "127.0.0.1:3000" "[${bad}] the error shows the accepted form"
  assert_eq "" "$(grep 'compose pull' "${ws}/docker.log" || true)" "[${bad}] docker compose pull never runs"
done
ws=$(upgrade_ws "")
output=$(deploy_main "$ws" APP_PORT=abc -- --docker-only)
assert_eq "1" "${output##*EXIT:}" "a malformed shell APP_PORT exits 1"

echo "test: the proxy check runs only with the standalone profile"
ws=$(upgrade_ws events.example.org DOMAIN=events.example.org)
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "a non-standalone upgrade exits 0"
assert_eq "" "$(proxy_calls "$ws")" "without standalone, no https call is made"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone DOMAIN=events.example.org)
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "a standalone upgrade whose proxy answers exits 0"
assert_contains "$output" "Deploy complete." "proxy success prints Deploy complete."
calls=$(proxy_calls "$ws")
assert_contains "$calls" "--resolve events.example.org:443:127.0.0.1" "the proxy check pins the domain to this host's port 443"
assert_contains "$calls" "https://events.example.org/health" "the proxy check fetches the domain's /health over https"
assert_eq "" "$(printf '%s\n' "$calls" | grep -E -- '(^| )(-k|--insecure)( |$)' || true)" "the proxy check never disables certificate verification"

echo "test: the proxy check does not run after a failed health poll"
ws=$(upgrade_ws events.example.org COMPOSE_PROFILES=standalone DOMAIN=events.example.org)
output=$(deploy_main "$ws" SHIM_HEALTH_EXIT=7 -- --skip-git-pull --health-timeout=1)
assert_eq "4" "${output##*EXIT:}" "a failed health poll still exits 4"
assert_eq "" "$(proxy_calls "$ws")" "no https call follows a failed health poll"

echo "test: a proxy that never answers exits 5 and leaves the stack up"
caddy_log="${ws}/caddy.log"
# 40 older matching lines, then the lines the filter must drop or redact,
# then the latest ACME error. The excerpt keeps the most recent 30.
{
  for ((i = 1; i <= 40; i++)); do
    echo "pavillion-caddy  | {\"level\":\"info\",\"logger\":\"tls.obtain\",\"msg\":\"obtaining certificate\",\"attempt\":${i}}"
  done
  echo 'pavillion-caddy  | {"level":"debug","logger":"http.stdlib","msg":"http: TLS handshake error from 203.0.113.9:443: no certificate available for 172.18.0.3"}'
  echo 'pavillion-caddy  | {"level":"info","logger":"http","msg":"certificate request","remote_ip":"203.0.113.10"}'
  echo 'pavillion-caddy  | {"level":"info","logger":"tls","msg":"acme challenge from 2001:db8::5 rejected"}'
  echo 'pavillion-caddy  | {"level":"info","logger":"http.log","msg":"served request"}'
  echo 'pavillion-caddy  | {"level":"error","logger":"tls.obtain","msg":"could not get certificate from issuer","identifier":"events.example.org","error":"[events.example.org] solving challenges: 198.51.100.7: Timeout during connect (likely firewall problem)"}'
  echo 'pavillion-caddy  | {"level":"error","logger":"tls.issuance.acme","msg":"challenge failed","identifier":"events.example.org"}'
} > "$caddy_log"
: > "${ws}/docker.log"
: > "${ws}/curl.log"
output=$(deploy_main "$ws" SHIM_PROXY_EXIT=60 SHIM_CADDY_LOG="$caddy_log" -- --skip-git-pull --health-timeout=1)
assert_eq "5" "${output##*EXIT:}" "a proxy timeout exits 5"
assert_contains "$output" "events.example.org" "the message names the domain"
assert_contains "$output" "running" "the message says the app is running"
assert_contains "$output" "left up" "the message says the stack is left up"
assert_contains "$output" "rollback" "the message says there is no rollback"
assert_contains "$output" "DNS" "the message names DNS"
assert_contains "$output" "443" "the message names port 443"
assert_eq "" "$(printf '%s\n' "$output" | grep -F 'Deploy complete.' || true)" "Deploy complete. is never printed"
assert_eq "yes" "$(composed_up "$ws")" "docker compose up ran"
assert_eq "" "$(grep -E 'compose (down|stop|rm)' "${ws}/docker.log" || true)" "the stack is not taken down"
excerpt=$(printf '%s\n' "$output" | grep -F 'pavillion-caddy' || true)
assert_contains "$excerpt" '"msg":"challenge failed"' "the excerpt includes the latest ACME line"
assert_contains "$excerpt" "solving challenges" "the excerpt includes the ACME error naming the cause"
assert_eq "" "$(printf '%s\n' "$excerpt" | grep -F '"attempt":1}' || true)" "the oldest matching lines are the ones dropped"
assert_eq "" "$(printf '%s\n' "$output" | grep -F '203.0.113.9' || true)" "no handshake address appears"
assert_eq "" "$(printf '%s\n' "$output" | grep -F '203.0.113.10' || true)" "no remote_ip line appears"
assert_eq "" "$(printf '%s\n' "$output" | grep -iF 'handshake' || true)" "no handshake line appears"
assert_eq "" "$(printf '%s\n' "$output" | grep -E '198\.51\.100\.7|2001:db8::5' || true)" "IPv4 and IPv6 addresses in kept lines are redacted"
assert_contains "$excerpt" "<ip>" "a redacted address reads <ip>"
assert_eq "" "$(printf '%s\n' "$excerpt" | grep -F 'served request' || true)" "lines about anything but certificates are dropped"
excerpt_lines=$(printf '%s\n' "$excerpt" | grep -c . || true)
if (( excerpt_lines >= 1 && excerpt_lines <= 30 )); then
  echo "  PASS: the excerpt has at most 30 lines (${excerpt_lines})"
  _TESTS=$((_TESTS+1))
else
  fail "the excerpt should have 1-30 lines, got ${excerpt_lines}"
fi
logs_call=$(grep 'compose logs' "${ws}/docker.log" | grep caddy || true)
assert_contains "$logs_call" "--since " "the caddy logs call is bounded by --since"
since_re='--since [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z'
assert_eq "yes" "$([[ "$logs_call" =~ $since_re ]] && echo yes || echo no)" "--since is a UTC timestamp"

echo "test: an empty caddy excerpt still exits 5"
: > "$caddy_log"
output=$(deploy_main "$ws" SHIM_PROXY_EXIT=60 SHIM_CADDY_LOG="$caddy_log" -- --skip-git-pull --health-timeout=1)
assert_eq "5" "${output##*EXIT:}" "a proxy timeout with no matching log lines exits 5"
output=$(deploy_main "$ws" SHIM_PROXY_EXIT=60 -- --docker-only --health-timeout=1)
assert_eq "5" "${output##*EXIT:}" "--docker-only propagates exit 5"

echo "test: DOMAIN=localhost under standalone skips the proxy check"
ws=$(upgrade_ws localhost COMPOSE_PROFILES=standalone DOMAIN=localhost)
output=$(deploy_main "$ws" SHIM_PROXY_EXIT=60 -- --skip-git-pull --health-timeout=1)
assert_eq "0" "${output##*EXIT:}" "DOMAIN=localhost exits 0"
assert_contains "$output" "Deploy complete." "DOMAIN=localhost reaches Deploy complete."
assert_eq "" "$(proxy_calls "$ws")" "DOMAIN=localhost makes no https call"
assert_contains "$output" "DOMAIN=localhost is a local-development setup" "the skip is logged"
ws=$(upgrade_ws localhost.example.org COMPOSE_PROFILES=standalone DOMAIN=localhost.example.org)
output=$(deploy_main "$ws" SHIM_PROXY_EXIT=60 -- --skip-git-pull --health-timeout=1)
assert_eq "5" "${output##*EXIT:}" "only the exact name localhost is exempt"

# ---- backups directory ----

# full_mode <path> -> stdout: the mode with its setuid/setgid/sticky digit,
# e.g. 2750. Plain %Lp on macOS leaves that digit out.
full_mode() {
  if [[ "$(uname)" == "Darwin" ]]; then stat -f '%Mp%Lp' "$1"; else stat -c '%a' "$1"; fi
}

# exists <path> -> "yes" if anything, a dangling symlink included, is there.
exists() { if [[ -e "$1" || -L "$1" ]]; then echo yes; else echo no; fi; }

# dir_listing <dir> -> stdout: its mode, its entries and every file's checksum.
dir_listing() {
  full_mode "$1"
  ls -lA "$1"
  find "$1" -type f -exec cksum {} + | sort
}

# docker_steps <ws> -> stdout: the ordered steps of the run, from docker.log.
docker_steps() {
  local line
  while IFS= read -r line; do
    case "$line" in
      "docker compose pull"*)              echo pull ;;
      "docker compose up"*)                echo up ;;
      "docker volume inspect "*)            echo volume-inspect ;;
      "docker run "*"--entrypoint chown "*) echo run-chown ;;
      "docker run "*"--entrypoint sh "*)    echo run-write-test ;;
      "docker run "*"--entrypoint cat "*)   echo run-read ;;
      "docker run "*"--entrypoint chgrp "*) echo run-chgrp ;;
      "docker run "*)                       echo run-other ;;
      "chown "*)                            echo chown ;;
      "chgrp "*)                            echo chgrp ;;
      "chmod g=r "*)                        echo chmod-g-r ;;
      "chmod g= "*)                         echo chmod-g-none ;;
    esac
  done < "$1/docker.log" | tr '\n' ' '
}

# missing_backups_ws [.env line ...] -> stdout: an upgrade_ws whose
# BACKUP_HOST_DIR, <ws>/backups, does not exist.
missing_backups_ws() {
  local ws
  ws=$(upgrade_ws "" "$@")
  rmdir "${ws}/backups"
  echo "$ws"
}

# deploy_default_backups <ws> <default dir> [NAME=value ...] -> stdout: a full
# upgrade run of <ws> with no BACKUP_HOST_DIR, then EXIT:<code>. deploy.sh is
# sourced so its DEFAULT_BACKUP_HOST_DIR can name a path the test owns.
deploy_default_backups() {
  local ws="$1" default_dir="$2"
  shift 2
  grep -v '^BACKUP_HOST_DIR=' "${ws}/.env" > "${ws}/stripped.env"
  cat "${ws}/stripped.env" > "${ws}/.env"
  rm "${ws}/stripped.env"
  (
    unset DOMAIN APP_PORT COMPOSE_PROFILES BACKUP_HOST_DIR PAVILLION_IMAGE_TAG SUDO_USER SUDO_GID
    while [[ $# -gt 0 ]]; do export "$1"; shift; done
    export PATH="${ws}/shim:${PATH}"
    cd "$ws"
    # shellcheck source=../deploy.sh
    source "${ws}/bin/deploy.sh"
    DEFAULT_BACKUP_HOST_DIR="$default_dir"
    main --non-interactive --health-timeout=3 --skip-git-pull
  ) 2>&1 && echo "EXIT:0" || echo "EXIT:$?"
}

echo "test: validate_backup_host_dir accepts a plain absolute path"
ws_paths=$(mktemp_dir)
mkdir "${ws_paths}/target"
ln -s "${ws_paths}/target" "${ws_paths}/link"
while IFS='|' read -r value expected label; do
  assert_eq "$expected" "$(outcome with_deploy "$ws_helpers" validate_backup_host_dir "$value")" "validate_backup_host_dir: ${label}"
done <<TABLE
/srv/pavillion-2/back_ups.d|yes|accepts letters, digits and _ . / -
/srv/pavillion/backups/|yes|accepts a trailing slash
${ws_paths}/target|yes|accepts an existing directory
${ws_paths}/link/sub|yes|accepts a symlink above the final component
backups|no|rejects a relative path
./backups|no|rejects a dot-relative path
/srv/back:ups|no|rejects a colon
/srv/back ups|no|rejects a space
/srv/back,ups|no|rejects a comma
/srv/../backups|no|rejects a .. component
/srv/backups/..|no|rejects a final .. component
/srv/./backups|no|rejects a . component
/srv//backups|no|rejects //
/|no|rejects the filesystem root
${ws_paths}/link|no|rejects a symlink
${ws_paths}/link/|no|rejects a symlink with a trailing slash
|no|rejects empty input
TABLE

echo "test: an unusable BACKUP_HOST_DIR exits 1 before any compose pull"
ws=$(upgrade_ws "")
ln -s "${ws}/backups" "${ws}/link"
for bad in 'backups' '/srv/back:ups' '/srv/back ups' '/srv/../backups' '/srv//backups' "${ws}/link"; do
  : > "${ws}/docker.log"
  output=$(deploy_main "$ws" "BACKUP_HOST_DIR=${bad}" -- --skip-git-pull)
  assert_eq "1" "${output##*EXIT:}" "[${bad}] exits 1"
  errors=$(printf '%s\n' "$output" | grep -F '[ERROR]' || true)
  assert_contains "$errors" "BACKUP_HOST_DIR='${bad}'" "[${bad}] the error names the variable and value"
  assert_contains "$errors" "absolute path" "[${bad}] the error names the accepted form"
  assert_eq "" "$(grep 'compose pull' "${ws}/docker.log" || true)" "[${bad}] docker compose pull never runs"
done

echo "test: an install creates <repo>/backups and records it as BACKUP_HOST_DIR"
ws=$(main_ws)
output=$(deploy_main "$ws" -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "the install exits 0"
assert_eq "BACKUP_HOST_DIR=${ws}/backups" "$(grep '^BACKUP_HOST_DIR=' "${ws}/env_at_up" || true)" \
  "BACKUP_HOST_DIR is in .env, once, before docker compose up"
assert_eq "yes" "$([[ -d "${ws}/backups" ]] && echo yes || echo no)" "the backups directory exists"
assert_eq "2750" "$(full_mode "${ws}/backups")" "the backups directory is mode 2750"
assert_eq "" "$(ls -A "${ws}/backups")" "the backups directory is empty"
assert_eq "" "$(warn_lines "$output")" "no account or group is shared, so nothing is warned about"

echo "test: the directory is setgid even where mkdir -m drops that bit"
ws_setgid=$(missing_backups_ws)
output=$(deploy_main "$ws_setgid" SHIM_MKDIR_NO_SETGID=1 -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "the run exits 0"
assert_eq "2750" "$(full_mode "${ws_setgid}/backups")" "the backups directory is mode 2750"

echo "test: neither root nor uid 1001: the worker's own image does the chown, hardened"
assert_eq "pull volume-inspect run-chown run-write-test run-read up " "$(docker_steps "$ws")" \
  "the order is pull, volume inspect, chown, write test, read check, up"
chown_call=$(grep -F -- '--entrypoint chown' "${ws}/docker.log" || true)
write_call=$(grep -F -- '--entrypoint sh' "${ws}/docker.log" || true)
assert_contains "$chown_call" " ghcr.io/stephenhoward/pavillion:latest 1001:4243 /b" \
  "the chown runs in the application image compose resolved for worker, to 1001:<gid>"
assert_contains "$chown_call" "--user 0 " "the chown runs as root"
assert_contains "$chown_call" "--cap-add CHOWN" "the chown keeps only the CHOWN capability"
assert_contains "$write_call" "--user 1001 " "the write test runs as the container user"
assert_contains "$write_call" "ghcr.io/stephenhoward/pavillion:latest -c touch /b/.write-test && rm /b/.write-test" \
  "the write test creates and removes a file"
assert_eq "" "$(printf '%s\n' "$write_call" | grep -F -- '--cap-add' || true)" "the write test adds no capability"
for call in "$chown_call" "$write_call"; do
  for flag in "--rm" "--network none" "--cap-drop ALL" "--security-opt no-new-privileges" "--read-only" \
    "--mount type=bind,src=${ws}/backups,dst=/b"; do
    assert_contains "$call" "${flag} " "the $([[ "$call" == "$chown_call" ]] && echo chown || echo 'write test') run passes ${flag}"
  done
done
assert_contains "$(cat "${ws}/docker.log")" "compose config --images worker" "the image comes from the worker service"

echo "test: a re-run leaves the directory the first run created alone"
before=$(dir_listing "${ws}/backups")
: > "${ws}/docker.log"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "the re-run exits 0"
assert_eq "pull volume-inspect run-read up " "$(docker_steps "$ws")" "no chown and no container but the read check follows"
assert_eq "$before" "$(dir_listing "${ws}/backups")" "the directory is unchanged"

echo "test: root and uid 1001 chown the directory directly"
for uid in 0 1001; do
  ws=$(missing_backups_ws)
  output=$(deploy_main "$ws" "SHIM_UID=${uid}" -- --skip-git-pull)
  assert_eq "0" "${output##*EXIT:}" "[uid ${uid}] exits 0"
  assert_eq "pull volume-inspect chown run-write-test run-read up " "$(docker_steps "$ws")" "[uid ${uid}] plain chown, then the write test and the read check, no docker run chown"
  assert_eq "chown 1001:4243 ${ws}/backups" "$(grep '^chown ' "${ws}/docker.log" || true)" "[uid ${uid}] chown gets 1001:<gid>"
done

echo "test: under sudo the directory's group is the operator's"
ws=$(missing_backups_ws)
output=$(deploy_main "$ws" SHIM_UID=0 SUDO_USER=operator SUDO_GID=5001 -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "a sudo run exits 0"
assert_eq "chown 1001:5001 ${ws}/backups" "$(grep '^chown ' "${ws}/docker.log" || true)" "SUDO_GID is the group"

echo "test: BACKUP_HOST_DIR from the shell decides where an install puts backups"
ws=$(main_ws)
output=$(deploy_main "$ws" "BACKUP_HOST_DIR=${ws}/dumps/" -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "the install exits 0"
assert_eq "2750" "$(full_mode "${ws}/dumps")" "the shell's path is created"
assert_eq "no" "$(exists "${ws}/backups")" "<repo>/backups is not"
assert_eq "BACKUP_HOST_DIR=${ws}/dumps/" "$(grep '^BACKUP_HOST_DIR=' "${ws}/.env" || true)" \
  "the shell's path is recorded, so a later plain run binds the same directory"

echo "test: a failed chmod, chown or write test removes the directory and never starts the stack"
while IFS='|' read -r uid failure message; do
  ws=$(missing_backups_ws)
  output=$(deploy_main "$ws" "SHIM_UID=${uid}" "$failure" -- --skip-git-pull)
  assert_eq "1" "${output##*EXIT:}" "[${failure}] exits 1"
  assert_contains "$(printf '%s\n' "$output" | grep -F '[ERROR]' || true)" "$message" "[${failure}] the error says what failed"
  assert_eq "no" "$(exists "${ws}/backups")" "[${failure}] the directory is removed"
  assert_eq "no" "$(composed_up "$ws")" "[${failure}] docker compose up never runs"
  output=$(deploy_main "$ws" "SHIM_UID=${uid}" -- --skip-git-pull)
  assert_eq "0" "${output##*EXIT:}" "[${failure}] the next run, with the fault gone, exits 0"
  assert_eq "2750" "$(full_mode "${ws}/backups")" "[${failure}] and creates the directory"
done <<'TABLE'
4242|SHIM_CHMOD_EXIT=1|mode
4242|SHIM_RUN_CHOWN_EXIT=1|owner
0|SHIM_CHOWN_EXIT=1|owner
4242|SHIM_RUN_WRITE_EXIT=1|write
0|SHIM_RUN_WRITE_EXIT=1|write
TABLE

echo "test: an unknown worker image stops before anything is created"
ws=$(missing_backups_ws)
output=$(deploy_main "$ws" SHIM_NO_WORKER_IMAGE=1 -- --skip-git-pull)
assert_eq "1" "${output##*EXIT:}" "no application image exits 1"
assert_contains "$output" "docker compose config --images worker" "the error names the lookup that failed"
assert_eq "no" "$(exists "${ws}/backups")" "no directory is created"
assert_eq "pull volume-inspect " "$(docker_steps "$ws")" "no container runs, postgres's image included"

echo "test: a missing parent under the install tree exits 1"
ws=$(missing_backups_ws)
output=$(deploy_main "$ws" "BACKUP_HOST_DIR=${ws}/nested/backups" -- --skip-git-pull)
assert_eq "1" "${output##*EXIT:}" "a missing parent exits 1"
assert_contains "$output" "${ws}/nested" "the error names the missing parent"
assert_eq "no" "$(exists "${ws}/nested")" "nothing is created"

echo "test: an existing backups directory is left alone on upgrade"
for contents in files empty; do
  ws=$(upgrade_ws events.example.org DOMAIN=events.example.org)
  default_dir="${ws}/old-backups"
  mkdir "$default_dir"
  if [[ "$contents" == files ]]; then
    printf 'dump one' > "${default_dir}/pavillion_20260315_020000_scheduled.dump"
    printf 'dump two' > "${default_dir}/pavillion_20260316_020000_scheduled.dump"
  fi
  chmod 750 "$default_dir"
  before=$(dir_listing "$default_dir")
  grep -v '^BACKUP_HOST_DIR=' "${ws}/.env" > "${ws}/expected.env"
  # Every condition that warns about a new directory is set.
  output=$(deploy_default_backups "$ws" "$default_dir" SHIM_PASSWD_1001=pavillion:x:1001:1001::/home/pavillion:/bin/bash \
    SHIM_GROUP=staff:x:4243:operator,alice)
  assert_eq "0" "${output##*EXIT:}" "[${contents}] the upgrade exits 0"
  assert_eq "pull volume-inspect run-read up " "$(docker_steps "$ws")" "[${contents}] no chown and no container but the read check"
  assert_eq "$before" "$(dir_listing "$default_dir")" "[${contents}] mode, file list and contents are unchanged"
  assert_eq "" "$(warn_lines "$output")" "[${contents}] nothing is warned about"
  assert_eq "" "$(printf '%s\n' "$output" | grep -iF 'backup' || true)" "[${contents}] nothing is said about backups"
  assert_eq "yes" "$(cmp -s "${ws}/.env" "${ws}/expected.env" && echo yes || echo no)" "[${contents}] no BACKUP_HOST_DIR is added to .env"
done

echo "test: a default path that is a symlink to a larger disk keeps working"
ws=$(upgrade_ws "")
mkdir "${ws}/larger-disk"
ln -s "${ws}/larger-disk" "${ws}/linked-backups"
output=$(deploy_default_backups "$ws" "${ws}/linked-backups")
assert_eq "0" "${output##*EXIT:}" "the rule on BACKUP_HOST_DIR does not bind the default path"
assert_eq "pull volume-inspect run-read up " "$(docker_steps "$ws")" "no chown and no container but the read check"

echo "test: a missing backups path outside the install tree exits 3 and creates nothing"
outside=$(mktemp_dir)
ws=$(upgrade_ws "")
cp "${ws}/.env" "${ws}/saved.env"
mkdir "${ws}-old"
ln -s "$outside" "${ws}/escape"
# No parent at all; an existing parent; a sibling sharing the install tree's
# name as a prefix; a symlink inside the tree that leads out of it.
while IFS='|' read -r missing label; do
  : > "${ws}/docker.log"
  output=$(deploy_default_backups "$ws" "$missing")
  assert_eq "3" "${output##*EXIT:}" "[${label}] exits 3"
  assert_contains "$output" "BACKUP_HOST_DIR=${ws}/backups" "[${label}] the instructions name a BACKUP_HOST_DIR to set"
  assert_contains "$output" "$missing" "[${label}] the instructions name the missing directory"
  assert_eq "no" "$(exists "$missing")" "[${label}] nothing is created"
  assert_eq "pull volume-inspect " "$(docker_steps "$ws")" "[${label}] no container runs and docker compose up never does"
done <<TABLE
${outside}/opt/pavillion/backups|no parent
${outside}/backups|parent exists
${ws}-old/backups|name prefix
${ws}/escape/backups|symlinked parent
TABLE
cp "${ws}/saved.env" "${ws}/.env"
output=$(deploy_main "$ws" "BACKUP_HOST_DIR=${outside}/backups" -- --skip-git-pull)
assert_eq "3" "${output##*EXIT:}" "an explicit BACKUP_HOST_DIR outside the tree exits 3 too"
assert_eq "no" "$(exists "${outside}/backups")" "and is not created"

echo "test: creating the directory warns when other accounts can read dumps"
uid_warning="account 'alice'"
while IFS='|' read -r sets expect label; do
  ws=$(missing_backups_ws)
  output=$(deploy_main "$ws" "$sets" -- --skip-git-pull)
  assert_eq "0" "${output##*EXIT:}" "[${label}] a warning never fails the run"
  if [[ -n "$expect" ]]; then
    assert_contains "$(warn_lines "$output")" "$expect" "[${label}] the warning names who can read them"
  else
    assert_eq "" "$(warn_lines "$output")" "[${label}] no warning"
  fi
done <<TABLE
SHIM_PASSWD_1001=alice:x:1001:1001::/home/alice:/bin/bash|${uid_warning}|uid 1001 is another account
SHIM_PASSWD_1001=operator:x:1001:1001::/home/operator:/bin/bash||uid 1001 is the operator
SHIM_GROUP=users:x:4243:operator,bob,carol|bob, carol|shared group
SHIM_GROUP=operator:x:4243:operator||the operator's own group
SHIM_PASSWD=dave:x:1500:4243::/home/dave:/bin/bash|dave|shared primary group
SHIM_PASSWD=daemon:x:7:4243::/:/sbin/nologin||a system account's primary group
TABLE

echo "test: a clone path BACKUP_HOST_DIR cannot hold refuses the install until .env names another"
ws=$(main_ws)
mv "$ws" "${ws} clone"
ws="${ws} clone"
add_deploy_shims "$ws"
output=$(deploy_main "$ws" -- --domain=events.example.org)
assert_eq "1" "${output##*EXIT:}" "a clone path with a space exits 1"
assert_contains "$output" "BACKUP_HOST_DIR" "the error names BACKUP_HOST_DIR"
assert_contains "$output" "${ws}/.env" "the error says where to set it"
assert_eq "yes" "$(wrote_nothing "$ws")" "nothing is written"
elsewhere=$(mktemp_dir)
printf 'BACKUP_HOST_DIR=%s\n' "$elsewhere" > "${ws}/.env"
output=$(deploy_main "$ws" -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "the same command completes with a valid BACKUP_HOST_DIR in .env"
assert_eq "BACKUP_HOST_DIR=${elsewhere}" "$(grep '^BACKUP_HOST_DIR=' "${ws}/.env" || true)" "the operator's value is the only one"
assert_eq "yes" "$(composed_up "$ws")" "the run reaches docker compose up"

# ---- config/local.yaml access ----

# local_yaml_ws <mode> -> stdout: an upgrade_ws whose config/local.yaml has
# that mode.
local_yaml_ws() {
  local ws
  ws=$(upgrade_ws "")
  chmod "$1" "${ws}/config/local.yaml"
  echo "$ws"
}

# link_local_yaml <ws>: move config/local.yaml to <ws>/real.yaml and leave a
# symlink to it in its place.
link_local_yaml() {
  mv "$1/config/local.yaml" "$1/real.yaml"
  ln -s "$1/real.yaml" "$1/config/local.yaml"
}

echo "test: a config/local.yaml the container user can read is left alone"
ws=$(main_ws)
output=$(deploy_main "$ws" SHIM_UID=1001 -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "[uid 1001 install] exits 0"
assert_eq "pull volume-inspect chown run-write-test run-read up " "$(docker_steps "$ws")" "[uid 1001 install] one read check, no repair"
assert_eq "600" "$(file_mode "${ws}/config/local.yaml")" "[uid 1001 install] the mode is still 600"
while IFS='|' read -r mode expect; do
  ws=$(local_yaml_ws "$mode")
  output=$(deploy_main "$ws" -- --skip-git-pull)
  assert_eq "0" "${output##*EXIT:}" "[${mode}] exits 0"
  assert_eq "pull volume-inspect run-read up " "$(docker_steps "$ws")" "[${mode}] one read check, no chmod or chgrp"
  assert_eq "$mode" "$(file_mode "${ws}/config/local.yaml")" "[${mode}] the mode is unchanged"
  warnings=$(warn_lines "$output")
  if [[ -n "$expect" ]]; then
    assert_eq "1" "$(count_lines "$warnings" 'config/local.yaml')" "[${mode}] one warning names the file"
    assert_contains "$warnings" "${expect} ${ws}/config/local.yaml, then re-run bin/deploy.sh" "[${mode}] the warning gives the fix and the re-run it needs"
  else
    assert_eq "" "$warnings" "[${mode}] no warning"
  fi
done <<'TABLE'
600|
640|
644|chmod o-r
TABLE

echo "test: a readable config/local.yaml that is a symlink is accepted, its target untouched"
while IFS='|' read -r mode warning_count; do
  ws=$(local_yaml_ws "$mode")
  link_local_yaml "$ws"
  output=$(deploy_main "$ws" -- --skip-git-pull)
  assert_eq "0" "${output##*EXIT:}" "[target ${mode}] exits 0"
  assert_eq "pull volume-inspect run-read up " "$(docker_steps "$ws")" "[target ${mode}] one read check, no chmod or chgrp"
  assert_eq "$mode" "$(file_mode "${ws}/real.yaml")" "[target ${mode}] the target's mode is unchanged"
  assert_eq "$warning_count" "$(count_lines "$(warn_lines "$output")" '.')" "[target ${mode}] warnings: ${warning_count}"
done <<'TABLE'
600|0
644|1
TABLE

echo "test: the read check runs as the image's own user and cannot write the file"
read_call=$(grep -F -- '--entrypoint cat' "${ws}/docker.log" || true)
assert_contains "$read_call" "--mount type=bind,src=${ws}/config/local.yaml,dst=/b,readonly " "the file is mounted read-only"
assert_contains "$read_call" "--cap-drop ALL " "the check has no capabilities"
assert_contains "$read_call" " ghcr.io/stephenhoward/pavillion:latest /b" "the check runs in the application image"
assert_eq "" "$(printf '%s\n' "$read_call" | grep -E -- '--user|--cap-add' || true)" "the check sets no user and adds no capability"
assert_contains "$read_call" "--log-driver none " "the file's contents stay out of the Docker daemon's logs"

echo "test: a config/local.yaml the container user cannot read is repaired before the start"
while IFS='|' read -r uid mode chgrp_step; do
  ws=$(local_yaml_ws "$mode")
  output=$(deploy_main "$ws" "SHIM_UID=${uid}" SHIM_RUN_CAT_EXITS=1,0 -- --skip-git-pull)
  label="uid ${uid}, mode ${mode}"
  assert_eq "0" "${output##*EXIT:}" "[${label}] the upgrade exits 0"
  assert_eq "pull volume-inspect run-read chmod-g-none ${chgrp_step} chmod-g-r run-read up " "$(docker_steps "$ws")" \
    "[${label}] the group loses its access, changes, and gets read access, before up"
  assert_eq "640" "$(file_mode "${ws}/config/local.yaml")" "[${label}] the file ends at mode 640"
  assert_eq "1" "$(count_lines "$output" '\[OK\].*config/local.yaml')" "[${label}] one success line"
  assert_eq "" "$(warn_lines "$output")" "[${label}] nobody else is in the group, so no warning"
  if [[ "$uid" == 0 ]]; then
    assert_eq "chgrp 1001 ${ws}/config/local.yaml" "$(grep '^chgrp ' "${ws}/docker.log" || true)" "[${label}] chgrp gets 1001"
  else
    chgrp_call=$(grep -F -- '--entrypoint chgrp' "${ws}/docker.log" || true)
    assert_contains "$chgrp_call" "--cap-drop ALL " "[${label}] the chgrp container drops every capability"
    assert_contains "$chgrp_call" "--user 0 --cap-add CHOWN " "[${label}] and runs as root with only CHOWN"
    assert_contains "$chgrp_call" "src=${ws}/config/local.yaml,dst=/b " "[${label}] and sees only the file"
    assert_contains "$chgrp_call" " ghcr.io/stephenhoward/pavillion:latest 1001 /b" "[${label}] and sets group 1001"
  fi
done <<'TABLE'
4242|600|run-chgrp
4242|660|run-chgrp
0|600|chgrp
TABLE

echo "test: an install repairs the config/local.yaml it created"
ws=$(main_ws)
output=$(deploy_main "$ws" SHIM_RUN_CAT_EXITS=1,0 -- --domain=events.example.org)
assert_eq "0" "${output##*EXIT:}" "the install exits 0"
assert_eq "640" "$(file_mode "${ws}/config/local.yaml")" "the file ends at mode 640"

echo "test: a config/local.yaml that cannot be repaired exits 1 before the start"
while IFS='|' read -r uid mode sets steps end_mode label reason; do
  ws=$(local_yaml_ws "$mode")
  file="${ws}/config/local.yaml"
  read -r -a envs <<< "$sets"
  output=$(deploy_main "$ws" "SHIM_UID=${uid}" "${envs[@]}" -- --skip-git-pull)
  errors=$(error_lines "$output")
  assert_eq "1" "${output##*EXIT:}" "[${label}] exits 1"
  assert_eq "pull volume-inspect ${steps} " "$(docker_steps "$ws")" "[${label}] stops at the failed step, before up"
  assert_eq "$end_mode" "$(file_mode "$file")" "[${label}] the file is left at mode ${end_mode}"
  assert_contains "$errors" "config/local.yaml" "[${label}] the error names the file"
  assert_contains "$errors" "$reason" "[${label}] the error says which step failed"
  assert_contains "$errors" "$(ls -ld "$file")" "[${label}] the error shows its owner, group and mode"
  for fix in "sudo chmod g= ${file}" "sudo chgrp 1001 ${file}" "sudo chmod g=r ${file}" "re-run bin/deploy.sh"; do
    assert_contains "$errors" "$fix" "[${label}] the error says: ${fix%% "${file}"}"
  done
  rm -f "${ws}/cat_calls"
  output=$(deploy_main "$ws" "SHIM_UID=${uid}" SHIM_RUN_CAT_EXITS=1,0 -- --skip-git-pull)
  assert_eq "0" "${output##*EXIT:}" "[${label}] the next run, with the fault gone, exits 0"
  assert_eq "640" "$(file_mode "$file")" "[${label}] and finishes the repair"
done <<'TABLE'
4242|600|SHIM_RUN_CAT_EXITS=1,1|run-read chmod-g-none run-chgrp chmod-g-r run-read|640|still unreadable|It is still unreadable after setting its group to 1001
0|600|SHIM_RUN_CAT_EXITS=1 SHIM_CHGRP_EXIT=1|run-read chmod-g-none chgrp|600|host chgrp fails|Could not set its group to 1001.
4242|600|SHIM_RUN_CAT_EXITS=1 SHIM_RUN_CHGRP_EXIT=1|run-read chmod-g-none run-chgrp|600|container chgrp fails|Could not set its group to 1001.
4242|660|SHIM_RUN_CAT_EXITS=1 SHIM_CHMOD_MODE=g= SHIM_CHMOD_EXIT=1|run-read chmod-g-none|660|first chmod fails|Could not remove its group's access.
4242|600|SHIM_RUN_CAT_EXITS=1 SHIM_CHMOD_MODE=g=r SHIM_CHMOD_EXIT=1|run-read chmod-g-none run-chgrp chmod-g-r|600|last chmod fails|Could not give its group read access.
TABLE

echo "test: an unreadable config/local.yaml that is a symlink is refused, its target untouched"
ws=$(local_yaml_ws 600)
link_local_yaml "$ws"
output=$(deploy_main "$ws" SHIM_RUN_CAT_EXITS=1 -- --skip-git-pull)
assert_eq "1" "${output##*EXIT:}" "exits 1"
assert_eq "pull volume-inspect run-read " "$(docker_steps "$ws")" "no chmod, chgrp or up follows the read check"
assert_eq "600" "$(file_mode "${ws}/real.yaml")" "the target's mode is unchanged"
assert_contains "$(error_lines "$output")" "config/local.yaml is a symlink" "the error says why it was not repaired"
assert_contains "$(error_lines "$output")" "sudo chgrp 1001 ${ws}/config/local.yaml" "the error gives the fix"
assert_contains "$(error_lines "$output")" "$(ls -ld "${ws}/config/local.yaml")" "the error shows the link"
assert_contains "$(error_lines "$output")" "$(ls -ldL "${ws}/config/local.yaml")" "the error shows the target's owner, group and mode"

echo "test: the fix commands quote a path that contains a space"
ws=$(local_yaml_ws 600)
spaced="$(mktemp_dir)/with space"
cp -Rp "$ws" "$spaced"
add_deploy_shims "$spaced"
output=$(deploy_main "$spaced" SHIM_RUN_CAT_EXITS=1,1 -- --skip-git-pull)
assert_eq "1" "${output##*EXIT:}" "exits 1"
quoted="${spaced% space}\\ space/config/local.yaml"
for fix in "sudo chmod g= ${quoted}" "sudo chgrp 1001 ${quoted}" "sudo chmod g=r ${quoted}"; do
  assert_contains "$(error_lines "$output")" "$fix" "the path is quoted in: ${fix%% "${quoted}"}"
done

echo "test: a read check Docker cannot run stops the run without blaming the file"
while IFS='|' read -r exits steps end_mode label; do
  ws=$(local_yaml_ws 600)
  output=$(deploy_main "$ws" "SHIM_RUN_CAT_EXITS=${exits}" -- --skip-git-pull)
  assert_eq "1" "${output##*EXIT:}" "[${label}] exits 1"
  assert_eq "pull volume-inspect ${steps} " "$(docker_steps "$ws")" "[${label}] nothing follows the failed check"
  assert_eq "$end_mode" "$(file_mode "${ws}/config/local.yaml")" "[${label}] the file is left at mode ${end_mode}"
  assert_contains "$(error_lines "$output")" "Could not check whether the container user can read config/local.yaml: docker run exited 125." \
    "[${label}] the error says the check did not run"
  assert_contains "$output" "docker: shim daemon error" "[${label}] Docker's own error is shown"
  assert_eq "" "$(printf '%s\n' "$output" | grep -E 'cannot read config|sudo|shim file contents' || true)" \
    "[${label}] no permission problem is claimed and no file contents are shown"
done <<'TABLE'
125|run-read|600|first check
1,125|run-read chmod-g-none run-chgrp chmod-g-r run-read|640|check after the repair
TABLE

echo "test: an unknown worker image stops before config/local.yaml is checked"
ws=$(local_yaml_ws 600)
output=$(deploy_main "$ws" SHIM_NO_WORKER_IMAGE=1 -- --skip-git-pull)
assert_eq "1" "${output##*EXIT:}" "exits 1"
assert_eq "pull volume-inspect " "$(docker_steps "$ws")" "no container runs"
assert_contains "$(error_lines "$output")" "docker compose config --images worker" "the error names the lookup that failed"
assert_contains "$(error_lines "$output")" "config/local.yaml" "the error names the file"

echo "test: a repair warns when other accounts are in group 1001"
ws=$(local_yaml_ws 600)
output=$(deploy_main "$ws" SHIM_RUN_CAT_EXITS=1,0 SHIM_PASSWD=dave:x:1500:1001::/home/dave:/bin/bash \
  SHIM_GROUP=shared:x:1001:operator,erin -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "the warning never fails the run"
assert_eq "[WARN] config/local.yaml is readable by group 1001, which other accounts on this host belong to: dave, erin." \
  "$(warn_lines "$output")" "one warning names the primary-group account and the listed member"
ws=$(local_yaml_ws 600)
output=$(deploy_main "$ws" SHIM_RUN_CAT_EXITS=1,1 SHIM_GROUP=shared:x:1001:operator,erin -- --skip-git-pull)
assert_eq "1" "${output##*EXIT:}" "[still unreadable] exits 1"
assert_eq "[WARN] config/local.yaml is readable by group 1001, which other accounts on this host belong to: erin." \
  "$(warn_lines "$output")" "[still unreadable] the group has access already, so its member is named"

# ---- stale pavillion-backups volume ----

# assert_stale_volume_refusal <ws> <output> <device> <dir> <label>: the run
# exited 3 naming the volume's device and the configured directory, gave the
# check and the fix, and neither removed the volume nor started the stack.
assert_stale_volume_refusal() {
  local ws="$1" output="$2" device="$3" dir="$4" label="$5" errors
  errors=$(printf '%s\n' "$output" | grep -F '[ERROR]' || true)
  assert_eq "3" "${output##*EXIT:}" "[${label}] exits 3"
  assert_contains "$errors" "$device" "[${label}] the error names the volume's path"
  assert_contains "$errors" "$dir" "[${label}] the error names the configured path"
  assert_contains "$errors" "docker ps -a --filter volume=pavillion-backups" "[${label}] the error gives the in-use check"
  assert_contains "$errors" "docker volume rm pavillion-backups" "[${label}] the error gives the fix"
  assert_eq "" "$(grep -F 'volume rm' "${ws}/docker.log" || true)" "[${label}] the script removes no volume"
  assert_eq "pull volume-inspect " "$(docker_steps "$ws")" "[${label}] no container runs and docker compose up never does"
}

echo "test: BACKUP_HOST_DIR set and a pavillion-backups volume bound elsewhere exits 3"
for source in .env shell; do
  ws=$(missing_backups_ws)
  dir="${ws}/backups"
  envs=(SHIM_VOLUME_DEVICE=/opt/pavillion/backups)
  if [[ "$source" == shell ]]; then
    dir="${ws}/dumps"
    envs+=("BACKUP_HOST_DIR=${dir}")
  fi
  output=$(deploy_main "$ws" "${envs[@]}" -- --skip-git-pull)
  assert_stale_volume_refusal "$ws" "$output" /opt/pavillion/backups "$dir" "key in ${source}"
  assert_contains "$output" "does not delete the files" "[key in ${source}] the error says the files survive removing the volume"
  assert_eq "no" "$(exists "$dir")" "[key in ${source}] no directory is created"
done
assert_contains "$(cat "${ws}/docker.log")" "docker volume inspect pavillion-backups --format {{ index .Options \"device\" }}" \
  "the device is read from the volume's options"

echo "test: a pavillion-backups volume that is not a bind is never described as safe to remove"
ws=$(upgrade_ws "")
output=$(deploy_main "$ws" SHIM_VOLUME_DEVICE= -- --skip-git-pull)
assert_stale_volume_refusal "$ws" "$output" "no host path" "${ws}/backups" "no device"
assert_contains "$output" "deletes any backups" "the error says removing it deletes the backups it holds"
assert_eq "" "$(printf '%s\n' "$output" | grep -F 'does not delete' || true)" "and never says they survive"

echo "test: BACKUP_HOST_DIR set and a volume bound to it proceeds"
for slash in "" "/"; do
  ws=$(missing_backups_ws)
  output=$(deploy_main "$ws" "SHIM_VOLUME_DEVICE=${ws}/backups${slash}" -- --skip-git-pull)
  assert_eq "0" "${output##*EXIT:}" "[device ending '${slash}'] exits 0"
  assert_eq "pull volume-inspect run-chown run-write-test run-read up " "$(docker_steps "$ws")" \
    "[device ending '${slash}'] the directory is created and the stack starts"
done
ws=$(missing_backups_ws)
output=$(deploy_main "$ws" "SHIM_VOLUME_DEVICE=${ws}/backups" "BACKUP_HOST_DIR=${ws}/backups/" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "a trailing slash on BACKUP_HOST_DIR is no mismatch either"

echo "test: no BACKUP_HOST_DIR and a volume that is the operator's is left alone"
# A volume bound to the default path counts as the operator's while that path
# exists; one bound anywhere else always does.
for case in nfs other-path default-exists; do
  ws=$(upgrade_ws "")
  rmdir "${ws}/backups"
  default_dir="${ws}/default-backups"
  case "$case" in
    nfs)            device=":/share" ;;
    other-path)     device="/mnt/dumps" ;;
    default-exists) device="$default_dir"; mkdir "$default_dir" ;;
  esac
  grep -v '^BACKUP_HOST_DIR=' "${ws}/.env" > "${ws}/expected.env"
  output=$(deploy_default_backups "$ws" "$default_dir" "SHIM_VOLUME_DEVICE=${device}")
  assert_eq "0" "${output##*EXIT:}" "[${case}] the upgrade exits 0"
  assert_eq "pull volume-inspect run-read up " "$(docker_steps "$ws")" "[${case}] the stack starts and nothing but the read check runs"
  assert_eq "no" "$(exists "${ws}/backups")" "[${case}] no backups directory is created"
  assert_eq "$([[ "$case" == default-exists ]] && echo yes || echo no)" "$(exists "$default_dir")" \
    "[${case}] the default path is left as it was"
  assert_eq "yes" "$(cmp -s "${ws}/.env" "${ws}/expected.env" && echo yes || echo no)" "[${case}] .env is unchanged"
done

echo "test: no BACKUP_HOST_DIR and a volume left by an older failed run outside /opt is refused with the key recorded"
ws=$(missing_backups_ws)
default_dir="${ws}-default/backups"
output=$(deploy_default_backups "$ws" "$default_dir" "SHIM_VOLUME_DEVICE=${default_dir}/")
assert_stale_volume_refusal "$ws" "$output" "$default_dir" "${ws}/backups" "older failed run"
assert_eq "BACKUP_HOST_DIR=${ws}/backups" "$(grep '^BACKUP_HOST_DIR=' "${ws}/.env" || true)" "BACKUP_HOST_DIR is recorded in .env, once"
assert_contains "$(printf '%s\n' "$output" | grep -F '[INFO]' || true)" "BACKUP_HOST_DIR=${ws}/backups" "the run says what it recorded"
assert_eq "no" "$(exists "${ws}/backups")" "no directory is created yet"
: > "${ws}/docker.log"
output=$(deploy_main "$ws" -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "once the volume is gone, the next run exits 0"
assert_eq "2750" "$(full_mode "${ws}/backups")" "and creates the directory, as a clean install does"

echo "test: the same state where the default path is this repository's backups finishes in one run"
ws=$(missing_backups_ws)
output=$(deploy_default_backups "$ws" "${ws}/backups" "SHIM_VOLUME_DEVICE=${ws}/backups")
assert_eq "0" "${output##*EXIT:}" "the run exits 0"
assert_eq "BACKUP_HOST_DIR=${ws}/backups" "$(grep '^BACKUP_HOST_DIR=' "${ws}/.env" || true)" "BACKUP_HOST_DIR is recorded in .env"
assert_eq "2750" "$(full_mode "${ws}/backups")" "the directory is created"

echo "test: an .env that sets BACKUP_HOST_DIR keeps it when the shell exports it empty"
ws=$(missing_backups_ws)
cp "${ws}/.env" "${ws}/saved.env"
output=$(deploy_main "$ws" BACKUP_HOST_DIR= SHIM_VOLUME_DEVICE=/opt/pavillion/backups -- --skip-git-pull)
assert_eq "0" "${output##*EXIT:}" "an empty exported key counts as unset, so the volume is left alone"
assert_eq "yes" "$(cmp -s "${ws}/.env" "${ws}/saved.env" && echo yes || echo no)" ".env is unchanged"

report_results
