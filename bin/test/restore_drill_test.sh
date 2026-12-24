#!/usr/bin/env bash
# Unit tests for scripts/restore-drill.sh.
#
# The drill's Docker-dependent phases are not run here: this file does not use
# Docker (deploy_container_test.sh is the one shell test that does). What is
# covered is every decision the script makes in pure bash: which dump is
# newest, which migrations are expected, whether the applied-migration set
# matches, and whether the core tables are populated. The script is written so
# those functions are reachable by sourcing it, which does not run main().
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/lib.sh"

# Held separately: sourcing the drill below overwrites SCRIPT_DIR with its own.
TEST_DIR="${SCRIPT_DIR}"
REPO="$(cd "${TEST_DIR}/../.." && pwd)"
DRILL="${REPO}/scripts/restore-drill.sh"

# One work directory for the whole file, removed by lib.sh's EXIT trap.
WORK="$(mktemp_dir)"

# Records a failure when forbidden text IS present. The suite's source-level
# assertions were otherwise all of the "this flag is still here" kind, which
# guards against a flag being deleted and says nothing about a dangerous one
# being added — and adding is the cheaper mistake to make.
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

echo "restore_drill_test.sh"

echo "test: the script parses"
if bash -n "${DRILL}"; then
  echo "  PASS: bash -n scripts/restore-drill.sh"
  _TESTS=$((_TESTS+1))
else
  fail "bash -n reported a syntax error"
fi

echo "test: the script is executable"
if [[ -x "${DRILL}" ]]; then
  echo "  PASS: scripts/restore-drill.sh has the executable bit"
  _TESTS=$((_TESTS+1))
else
  fail "scripts/restore-drill.sh is not executable"
fi

# --- Source-level safety assertions ------------------------------------------
#
# Every extraction below is anchored to the real invocation. The obvious form —
# grep -A n 'docker run' — matches the header comment first, and that comment
# quotes --network none and --rm while explaining them, so the assertions would
# pass against an invocation that had lost both flags. An assertion that cannot
# fail on a mutant is not an assertion.

echo "test: the safety-critical flags are on the real docker run invocation"
run_block=$(sed -n '/^  if ! docker run/,/DRILL_IMAGE/p' "${DRILL}")
run_first=$(printf '%s\n' "${run_block}" | head -n 1)
run_last=$(printf '%s\n' "${run_block}" | tail -n 1)
assert_contains "$run_first" 'if ! docker run' "the extracted block starts at the docker run invocation"
# Matched by reference rather than by literal braces, so rewriting the argument
# as "$DRILL_IMAGE" is a cosmetic change and not a test failure.
if printf '%s\n' "${run_last}" | grep -qE '\$\{?DRILL_IMAGE\}?'; then
  echo "  PASS: the extracted block ends at the image argument"
  _TESTS=$((_TESTS+1))
else
  fail "the extracted block does not end at the image argument (got: ${run_last})"
fi

# Docker reads --flag=value and --flag value identically, and every extraction
# here originally saw only the second spelling: --cap-add=SYS_ADMIN,
# --network=host, --user=root and --volume=/:/host all survived the suite, as did
# a --cap-add tucked mid-line where a line-anchored sed never looks. Normalising
# `=` to a space once, and tokenising the result on whitespace, collapses both
# spellings into the one the assertions below already understand. Deny-list
# needles are therefore written in the space form even where Docker only accepts
# the `=` one.
run_norm=$(printf '%s\n' "${run_block}" | tr '=' ' ')
run_tokens=$(printf '%s\n' "${run_norm}" | tr '[:space:]' '\n' | sed '/^[[:space:]]*$/d')

assert_contains "$run_norm" '--network none' "docker run uses --network none"
assert_contains "$run_norm" '--rm' "docker run creates a self-removing container"
assert_contains "$run_norm" '--volume "${mount_spec}"' "docker run mounts the validated backup spec"

echo "test: docker run carries exactly the reviewed set of flags"
# Set equality, not a deny-list. A deny-list only ever forbids what someone
# thought of; this fails on any flag that was not reviewed, whichever spelling it
# arrives in — and it fails on a deletion too, so it does not need pairing with a
# presence assertion for each name.
run_flags=$(printf '%s\n' "${run_tokens}" \
  | grep -E '^--[a-z][a-z-]*$' \
  | LC_ALL=C sort -u | tr '\n' ' ' | sed 's/[[:space:]]*$//')
assert_eq "--cap-add --cap-drop --detach --env --label --memory --name --network --pids-limit --rm --security-opt --volume" \
  "$run_flags" "no flag has been added to or removed from the docker run"

echo "test: the scratch container carries the label the leaked-container sweep filters on"
# The sweep removes only containers carrying this label, so a drill container
# created without it would never be swept, and one labelled differently from the
# sweep's filter would be swept by nothing. Both sides read the one constant.
assert_eq "1" "$(printf '%s\n' "${run_tokens}" | grep -c '^--label$')" "docker run sets exactly one label"
assert_contains "$run_norm" '--label "${DRILL_CONTAINER_LABEL}"' "the label is the drill's own constant"
assert_contains "$(cat "${DRILL}")" "DRILL_CONTAINER_LABEL=\"pavillion.restore-drill=1\"" \
  "the label is pavillion.restore-drill=1"
assert_contains "$(cat "${DRILL}")" "DRILL_CONTAINER_PREFIX=\"pavillion-restore-drill-\"" \
  "the name prefix the sweep matches is pavillion-restore-drill-"
sweep_src=$(sed -n '/^sweep_leaked_drill_containers() {/,/^}/p' "${DRILL}")
assert_contains "$sweep_src" 'docker ps -a --filter "label=${DRILL_CONTAINER_LABEL}"' \
  "the sweep lists containers by the same label the scratch container is given"

echo "test: the scratch container is capped while it parses an untrusted archive"
# no-new-privileges is asserted by VALUE. Docker parses it with strconv.ParseBool,
# so `:false` is one spelling out of many — `:0`, `=0`, `:f`, `:FALSE` and
# `=False` all disable it and a deny-list caught none of them. This is the same
# value-blindness already fixed for --pids-limit and --memory below, so it gets
# the same treatment: state what the value must be, rather than one thing it
# must not be.
nnp_value=$(printf '%s\n' "${run_block}" | sed -nE 's/.*--security-opt[[:space:]=]+([^[:space:]\\]+).*/\1/p')
if [[ "${nnp_value}" =~ ^no-new-privileges([=:]true)?$ ]]; then
  echo "  PASS: no-new-privileges is set to a value Docker reads as true (${nnp_value})"
  _TESTS=$((_TESTS+1))
else
  fail "--security-opt does not positively enable no-new-privileges (got: ${nnp_value:-none})"
fi
assert_contains "$run_norm" '--pids-limit' "the container has a pid cap"
assert_contains "$run_norm" '--memory' "the container has a memory cap"

echo "test: the container keeps only the capabilities the postgres entrypoint needs"
# The entrypoint gosu's from root to postgres (SETGID/SETUID) and fixes up PGDATA
# permissions (DAC_OVERRIDE). Everything else — CAP_MKNOD, CAP_SYS_CHROOT,
# CAP_NET_RAW, CAP_SETFCAP, CAP_SETPCAP among them — is dropped, because
# execution inside this container is the assumed starting point of the threat
# model, not the end of it. An allow-list: a fourth --cap-add is a failure.
assert_contains "$run_norm" '--cap-drop ALL' "every capability is dropped first"
# Read off the token stream rather than with a line-anchored sed: --cap-add=SYS_ADMIN
# and a second --cap-add sharing a line with the first were both invisible to the
# anchored form, so the allow-list passed while a capability was added.
cap_adds=$(printf '%s\n' "${run_tokens}" \
  | awk '/^--cap-add$/ { getline value; print value }' \
  | LC_ALL=C sort | tr '\n' ' ' | sed 's/[[:space:]]*$//')
assert_eq "DAC_OVERRIDE SETGID SETUID" "$cap_adds" \
  "exactly the three needed capabilities are re-added, and no others"

echo "test: no dangerous flag has been added to the docker run"
# The assertions above all guard against deletion. These guard against addition:
# every one of them passed against the invocation before they were written.
# Read against the normalised block, so `--network=host` and `--network host` are
# the same string here — which is why the needles are written in the space form
# even for `seccomp=unconfined`, which Docker only spells with an `=`.
assert_absent "$run_norm" '--privileged' "the container is not privileged"
assert_absent "$run_norm" '--network host' "the container does not join the host network"
assert_absent "$run_norm" '--pid host' "the container does not share the host pid namespace"
assert_absent "$run_norm" '--ipc host' "the container does not share the host ipc namespace"
assert_absent "$run_norm" '--user root' "the container does not force the root user"
assert_absent "$run_norm" '--user 0' "the container does not force uid 0"
assert_absent "$run_norm" 'seccomp unconfined' "the seccomp profile is not disabled"
assert_absent "$run_norm" 'apparmor unconfined' "the apparmor profile is not disabled"
assert_absent "$run_norm" '--device' "no host device is passed through"
assert_absent "$run_norm" '--cap-add ALL' "capabilities are not re-added wholesale"

echo "test: the backup mount is the only mount, and it is read-only"
# A second --volume is how a drill container would acquire a writable view of
# the host while every existing assertion still passed.
mount_count=$(printf '%s\n' "${run_norm}" | grep -cE '(^|[[:space:]])(--volume|--mount|-v)[[:space:]]')
assert_eq "1" "$mount_count" "exactly one mount is passed to docker run"
assert_contains "$(grep -n 'echo "${BACKUP_VOLUME}:/backup:ro"' "${DRILL}")" ':ro' "the volume spec is built read-only"

echo "test: the pid and memory caps carry real values, not just the flag names"
# Presence-only assertions passed against --pids-limit 999999999 and --memory 0
# (which means "unlimited"), so the values themselves are asserted.
pids_value=$(printf '%s\n' "${run_norm}" | sed -nE 's/^[[:space:]]*--pids-limit[[:space:]]+([^[:space:]\\]+).*/\1/p')
if [[ "${pids_value}" =~ ^[0-9]+$ ]] && (( pids_value > 0 && pids_value <= 4096 )); then
  echo "  PASS: --pids-limit is a real bound (${pids_value})"
  _TESTS=$((_TESTS+1))
else
  fail "--pids-limit is not a real bound (got: ${pids_value:-none}); 0 and -1 mean unlimited"
fi
mem_value=$(printf '%s\n' "${run_norm}" | sed -nE 's/^[[:space:]]*--memory[[:space:]]+([^[:space:]\\]+).*/\1/p')
if [[ "${mem_value}" =~ ^([0-9]+)([mMgG])$ ]]; then
  mem_mb="${BASH_REMATCH[1]}"
  [[ "${BASH_REMATCH[2]}" == [gG] ]] && mem_mb=$(( mem_mb * 1024 ))
  if (( mem_mb >= 256 && mem_mb <= 4096 )); then
    echo "  PASS: --memory is a real bound (${mem_value})"
    _TESTS=$((_TESTS+1))
  else
    fail "--memory ${mem_value} is outside the sane 256m-4g range for a scratch database"
  fi
else
  fail "--memory is not a bounded size (got: ${mem_value:-none}); 0 means unlimited"
fi

echo "test: the pg_restore invocation never carries the destructive -c/--clean flag"
# The end anchor tolerates whitespace around the `;`. Pinned to `); then$` it
# would find no end line if the closing line were reformatted as `) ; then`,
# and sed would then run the range to EOF — extracting the whole rest of the
# file, which is the one input that makes the deny-grep below vacuous.
restore_block=$(sed -n '/drill_exec pg_restore/,/)[[:space:]]*;[[:space:]]*then/p' "${DRILL}")
assert_contains "$restore_block" 'drill_exec pg_restore' "the pg_restore invocation was located"
assert_contains "$restore_block" '"/backup/${backup}"' "the extracted block ends at the archive argument"
# Matches a bare -c and a line-continued `--clean \` on its own continuation
# line, which is the shape a real regression would take here.
if printf '%s\n' "${restore_block}" | grep -qE '(^|[[:space:]])(-c|--clean)([[:space:]]|\\|$)'; then
  fail "the pg_restore invocation carries -c/--clean"
else
  echo "  PASS: no -c and no line-continued --clean in the pg_restore invocation"
  _TESTS=$((_TESTS+1))
fi
assert_contains "$restore_block" '--exit-on-error' "any restore error is fatal"

echo "test: pg_restore output is captured, not inherited"
# PostgreSQL quotes the offending row in CONTEXT:/DETAIL: lines on exactly the
# corrupt-dump failures this drill exists to catch, so the child's output must
# not stream to the cron log unfiltered.
assert_contains "$restore_block" 'restore_output=$(drill_exec pg_restore' "the child's output is captured into a variable"
assert_contains "$restore_block" '2>&1)' "stderr is folded into the captured output rather than inherited"
filter_block=$(sed -n '/pg_restore reported:/,/return 1/p' "${DRILL}")
assert_contains "$filter_block" 'redact_restore_output "${restore_output}"' "the captured output is redacted before it is printed"

echo "test: the scratch password is never expanded into a command line"
# Inverted from a shape-matching deny-list to an invariant: the value is only
# ever referenced by name. The generation line uses a command substitution, so
# no legitimate line in the script expands POSTGRES_PASSWORD at all.
run_cred_lines=$(printf '%s\n' "${run_block}" | grep 'POSTGRES_PASSWORD' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
assert_eq '--env POSTGRES_PASSWORD \' "$run_cred_lines" "the only password line in the docker run is the name-only form"
expanded=$(grep -nE '\$\{?POSTGRES_PASSWORD' "${DRILL}" | grep -v '^[0-9]*:[[:space:]]*#')
assert_eq "" "$expanded" "no line expands the password value"
pgpassword=$(grep -n 'PGPASSWORD=' "${DRILL}" | grep -v '^[0-9]*:[[:space:]]*#')
assert_eq "" "$pgpassword" "no PGPASSWORD= assignment (the handleBackupRestore anti-pattern)"
uri_credential=$(grep -nF ':${POSTGRES_PASSWORD}' "${DRILL}")
assert_eq "" "$uri_credential" "no credential embedded in a connection URI"
assert_contains "$(cat "${DRILL}")" 'unset POSTGRES_PASSWORD' "the password is dropped once the container holds it"

echo "test: no interpolating sh -c string reaches a container command"
if grep -qE 'sh -c "' "${DRILL}"; then
  fail "a double-quoted shell string is interpolated into a container command"
else
  echo "  PASS: no interpolating sh -c string anywhere in the drill"
  _TESTS=$((_TESTS+1))
fi

echo "test: the teardown traps exist and are installed before the container"
assert_eq "1" "$(grep -c 'trap on_exit EXIT' "${DRILL}")" "an EXIT trap tears the container down"
assert_eq "1" "$(grep -c 'trap on_signal INT TERM' "${DRILL}")" "an INT/TERM trap tears the container down"
trap_line=$(grep -n 'trap on_signal INT TERM' "${DRILL}" | cut -d: -f1)
name_line=$(grep -n 'CONTAINER_NAME="${DRILL_CONTAINER_PREFIX}' "${DRILL}" | cut -d: -f1)
run_line=$(grep -n '^  if ! docker run' "${DRILL}" | cut -d: -f1)
if (( trap_line > 0 && trap_line < name_line && name_line < run_line )); then
  echo "  PASS: traps installed (${trap_line}), then CONTAINER_NAME set (${name_line}), then docker run (${run_line})"
  _TESTS=$((_TESTS+1))
else
  fail "trap / CONTAINER_NAME / docker run are out of order (${trap_line:-none}/${name_line:-none}/${run_line:-none})"
fi

echo "test: cleanup verifies the removal instead of discarding its outcome"
cleanup_body=$(sed -n '/^cleanup_drill() {/,/^}/p' "${DRILL}")
# Counted, not merely present. cleanup_drill has two rm call sites — the first
# attempt and the retry — and presence passed with --volumes dropped from the
# first. If that regressed and the first rm succeeded, the anonymous PGDATA
# volume (a full unencrypted copy of production) would be orphaned on the host
# while the drill printed PASSED and exited 0.
assert_eq "2" "$(printf '%s\n' "${cleanup_body}" | grep -c 'docker rm --force --volumes')" \
  "both removal call sites take the anonymous PGDATA volume with them"
assert_contains "$cleanup_body" 'drill_container_ids' "cleanup checks whether the container survived"
ids_body=$(sed -n '/^drill_container_ids() {/,/^}/p' "${DRILL}")
assert_contains "$ids_body" 'docker ps -aq --filter "name=^${CONTAINER_NAME}$"' "the survivor check is name-anchored"

# Sourcing must not run the drill. If the entry guard is wrong this hangs or
# fails here rather than silently launching Docker.
source "${DRILL}"

echo "test: drill_exec hands docker argv, never a shell string"
# Behavioural, not source-shape. The old form grepped for the exact text
# `docker exec "${CONTAINER_NAME}" "$@"`, which failed on a harmless reformat
# (`docker exec -- "${CONTAINER_NAME}" "$@"`) and caught a real regression only
# because the regression happened to change that same text. Here `docker` is
# shadowed and the argv it actually received is inspected: this is what keeps an
# attacker-influenced dump filename out of a shell.
docker() {
  local a
  for a in "$@"; do printf '[%s]\n' "$a"; done
}
CONTAINER_NAME="drill-argv-probe"
# The canary lives under the per-run work directory, not at a fixed /tmp path: on
# a shared host anyone can plant a symlink at a name they can predict, and the
# test would then either report a leak that did not happen or overwrite something
# that is not its own.
argv_canary="${WORK}/pv-drill-pwned"
rm -f "${argv_canary}"
argv_payload="SELECT * FROM \"a b\"; \$(touch ${argv_canary}) *"
argv_out=$(drill_exec psql -c "${argv_payload}")

# The container name must be the FIRST argv element after `exec`, allowing only
# the flags below in front of it. Presence alone was not the invariant: `docker
# exec --privileged "${CONTAINER_NAME}" "$@"` puts the name in the argv too, and
# it takes the exec'd process from CapEff 00000000000000c2 to 0000003fffffffff —
# silently undoing --cap-drop for pg_restore, the one process here that parses the
# untrusted archive. `--user root` and `--env PGPASSWORD=...` sit in the same
# position and were equally invisible. The allow-list is exactly the client-side
# locale pin, plus a bare `--` separator, so a reformat stays tolerated and
# anything else in front of the name is a failure.
argv_elems=()
while IFS= read -r argv_line; do
  argv_elems+=("${argv_line}")
done <<< "${argv_out}"
assert_eq '[exec]' "${argv_elems[0]:-none}" "docker is invoked as docker exec"
argv_i=1
while (( argv_i < ${#argv_elems[@]} )); do
  if [[ "${argv_elems[argv_i]}" == '[--env]' && "${argv_elems[argv_i+1]:-}" == '[LC_ALL=C]' ]]; then
    argv_i=$((argv_i + 2))
  elif [[ "${argv_elems[argv_i]}" == '[--]' ]]; then
    argv_i=$((argv_i + 1))
  else
    break
  fi
done
assert_eq '[drill-argv-probe]' "${argv_elems[argv_i]:-none}" \
  "the container name is the first argv element after exec and the allowed flags"
assert_contains "$argv_out" '[LC_ALL=C]' "every exec carries the client-side locale pin that keeps pg_restore's own prefix ASCII"
# Asserted on the tail rather than on a total count, so inserting a `--`
# separator stays a tolerated reformat while any re-splitting, globbing or
# re-joining of the three arguments is not.
assert_eq "$(printf '%s\n' '[psql]' '[-c]' "[${argv_payload}]")" \
  "$(printf '%s\n' "${argv_out}" | tail -n 3)" \
  "the three arguments arrive as three elements, spaces and metacharacters unexpanded"
unset -f docker
CONTAINER_NAME=""
if [[ -e "${argv_canary}" ]]; then
  rm -f "${argv_canary}"
  fail "drill_exec let a command substitution in an argument execute"
else
  echo "  PASS: the command substitution in the argument never executed"
  _TESTS=$((_TESTS+1))
fi

echo "test: select_newest_backup picks the lexically-last dump"
listing=$(printf '%s\n' \
  'pavillion_20260101_010101_scheduled.dump' \
  'pavillion_20260315_235959_manual.dump' \
  'pavillion_20260214_120000_scheduled.dump')
out=$(select_newest_backup "${listing}")
assert_eq "pavillion_20260315_235959_manual.dump" "$out" "newest by timestamp-sortable filename"

echo "test: select_newest_backup ignores non-dump entries"
listing=$(printf '%s\n' \
  'README.md' \
  'pavillion_20260101_010101_scheduled.dump' \
  'pavillion_20260401_000000_manual.dump.tmp')
out=$(select_newest_backup "${listing}")
assert_eq "pavillion_20260101_010101_scheduled.dump" "$out" "only .dump files are candidates"

echo "test: select_newest_backup fails and names the reason on an empty listing"
err_out=$(select_newest_backup "" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "empty backup listing is a failure"
assert_contains "$err_out" "no backup files" "message names the missing-backups reason"

echo "test: select_newest_backup fails when the listing holds no .dump files"
err_out=$(select_newest_backup "notes.txt" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "a listing without dumps is a failure"
assert_contains "$err_out" "no backup files" "message names the missing-backups reason"

echo "test: resolve_requested_backup accepts a file present in the listing"
listing=$(printf '%s\n' 'a.dump' 'b.dump')
out=$(resolve_requested_backup "${listing}" "a.dump")
assert_eq "a.dump" "$out" "explicit filename is honoured"

echo "test: resolve_requested_backup rejects a file absent from the listing"
err_out=$(resolve_requested_backup "${listing}" "missing.dump" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "unknown filename is a failure"
assert_contains "$err_out" "missing.dump" "message names the file that was not found"

echo "test: resolve_requested_backup rejects a path rather than a bare filename"
err_out=$(resolve_requested_backup "${listing}" "/opt/pavillion/backups/a.dump" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "a host path is a failure"
assert_contains "$err_out" "filename" "message explains a bare filename is expected"

echo "test: resolve_requested_backup falls back to newest when no file is requested"
out=$(resolve_requested_backup "${listing}" "")
assert_eq "b.dump" "$out" "empty request selects the newest dump"

echo "test: resolve_requested_backup reads a leading-dash argument as a filename, not a grep option"
# Asserted on the exact output: without the -- guard the name reaches grep as an
# option and grep's own usage text joins the drill's error on stderr.
err_out=$(resolve_requested_backup "${listing}" "-x" 2>&1)
assert_eq "Error: backup file not found in the backup source: -x" "$err_out" \
  "a leading-dash name produces the drill's error and nothing else"

echo "test: main rejects a leading-dash argument before touching Docker"
# `docker` is shadowed for this one because the test's own failure mode is
# expensive: if the -*) guard is ever dropped, --bogus falls through as a
# requested filename and main() reaches a real `docker run`, pulling an image
# and creating a container on a dev machine or in CI instead of failing an
# assertion. The stub makes that outcome a visible failed assertion.
docker() { echo "REAL-DOCKER-INVOKED $*"; return 1; }
err_out=$(main --bogus 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
unset -f docker
assert_exit_code "1" "$err_code" "an unknown option is a failure"
assert_contains "$err_out" "unknown option" "message names the rejected option"
assert_absent "$err_out" "REAL-DOCKER-INVOKED" "the option was rejected before any docker command ran"

echo "test: validate_drill_settings rejects a timeout that is not a plain number"
# PAVILLION_DRILL_TIMEOUT reaches `(( waited < DRILL_TIMEOUT ))`. Bash evaluates
# arithmetic recursively and evaluates array subscripts inside it, so a value
# naming a bound variable with a command substitution as its subscript executes
# that command. set -u does not stop it. The drill is documented as a cron job,
# so the attacker here is whoever can write an EnvironmentFile without being
# able to touch the script — and they would land as a user with Docker socket
# access.
#
# The last two are the upper bound. Without one, 99999999999999999999 passed
# validation and then wrapped in 64-bit arithmetic, hanging the drill for as long
# as it liked while a container held a copy of production — so the cap is checked
# on the digit count before the comparison, which is what the 20-digit case here
# exercises and the 3601 case does not.
for bad_timeout in 'waited[$(echo PWNED)]' 'abc' '' '9 9' '-5' '1e3' '0x10' '0' '3601' '99999999999999999999'; do
  err_out=$(DRILL_TIMEOUT="${bad_timeout}" DRILL_IMAGE="postgres:17" validate_drill_settings 2>&1; echo "EXIT:$?")
  assert_exit_code "1" "${err_out##*EXIT:}" "timeout '${bad_timeout}' is rejected"
done

echo "test: the arithmetic context itself is guarded, not just main()"
# wait_for_scratch_db is where the value actually reaches arithmetic, so it
# revalidates rather than trusting a caller. Asserted by running the auditor's
# working payload straight at that function.
#
# The canary is a file, not a marker in the output: the rejection message
# echoes the offending value back to the operator, so the payload's own text
# appears in stderr either way. Only a side effect on disk distinguishes
# "executed" from "quoted in an error".
canary="${WORK}/pv-arith-canary"
rm -f "${canary}"
probe=$(DRILL_TIMEOUT="waited[\$(touch ${canary})]" DRILL_IMAGE="postgres:17" \
  wait_for_scratch_db 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${probe##*EXIT:}" "a non-numeric timeout fails wait_for_scratch_db cleanly"
if [[ -e "${canary}" ]]; then
  rm -f "${canary}"
  fail "the command substitution in the array subscript executed"
else
  echo "  PASS: the command substitution in the subscript never executed"
  _TESTS=$((_TESTS+1))
fi
assert_absent "$probe" "unbound variable" "the failure is a stated error, not an obscure bash abort"
assert_contains "$probe" "PAVILLION_DRILL_TIMEOUT" "the error names the variable the operator set"

echo "test: main validates the settings before it starts a container"
# The guard in wait_for_scratch_db alone would still stop the exploit, but only
# after docker run has already created a postgres container — which is the
# obscure late abort the review called out. main() must reject the setting
# first, so the operator gets a stated error and no container.
#
# main() is called in a subshell because it installs its own EXIT trap, which
# would otherwise replace this suite's cleanup trap and exit the test process.
#
# acquire_drill_lock is stubbed in every test that runs main(): it takes a real
# lock under /run/lock, and macOS has no flock at all. The lock's own behaviour
# is tested directly further down.
docker() { case "$1" in run) echo "DOCKER-CALLED-RUN" ;; esac; return 1; }
probe=$( (acquire_drill_lock() { return 0; }; DRILL_TIMEOUT="abc"; main) 2>&1; echo "EXIT:$?")
unset -f docker
assert_exit_code "1" "${probe##*EXIT:}" "a bad timeout fails the drill"
assert_contains "$probe" "PAVILLION_DRILL_TIMEOUT" "the error names the variable the operator set"
assert_absent "$probe" "DOCKER-CALLED-RUN" "no container was created before the setting was rejected"

echo "test: validate_drill_settings accepts a plain positive timeout"
DRILL_TIMEOUT="90" DRILL_IMAGE="postgres:17" validate_drill_settings >/dev/null 2>&1
assert_exit_code "0" "$?" "the documented default passes validation"

echo "test: validate_drill_settings rejects an image that would parse as an option"
# The image sits in the option-parsing region of `docker run`, so a leading dash
# is read as a flag. It is argv, so this is not injection — it is the same class
# of unvalidated input as the timeout, and the guard costs a line.
for bad_image in '-v/:/host' '--privileged' ''; do
  err_out=$(DRILL_TIMEOUT="90" DRILL_IMAGE="${bad_image}" validate_drill_settings 2>&1; echo "EXIT:$?")
  assert_exit_code "1" "${err_out##*EXIT:}" "image '${bad_image}' is rejected"
  assert_contains "$err_out" "PAVILLION_DRILL_IMAGE" "the error names the variable the operator set"
done
DRILL_TIMEOUT="90" DRILL_IMAGE="ghcr.io/example/postgres:17-alpine" validate_drill_settings >/dev/null 2>&1
assert_exit_code "0" "$?" "an ordinary registry reference passes validation"

echo "test: validate_drill_settings rejects an worker container name that would parse as an option"
# PAVILLION_CONTAINER lands in the option-parsing region of record_drill_result's
# `docker exec` — the region holding --privileged, --user and --env — which is
# the same hazard PAVILLION_DRILL_IMAGE is guarded for, one command over. The
# existence probe in front of it happens to stop a dashed value today, because
# Docker's naming rules mean no such container can exist, but that is incidental
# and undocumented protection rather than a check.
for bad_container in '-v/:/host' '--privileged'; do
  err_out=$(DRILL_TIMEOUT="90" DRILL_IMAGE="postgres:17" WORKER_CONTAINER="${bad_container}" \
    validate_drill_settings 2>&1; echo "EXIT:$?")
  assert_exit_code "1" "${err_out##*EXIT:}" "worker container '${bad_container}' is rejected"
  assert_contains "$err_out" "PAVILLION_CONTAINER" "the error names the variable the operator set"
done
DRILL_TIMEOUT="90" DRILL_IMAGE="postgres:17" WORKER_CONTAINER="pavillion-worker" \
  validate_drill_settings >/dev/null 2>&1
assert_exit_code "0" "$?" "an ordinary container name passes validation"

echo "test: validate_day_window accepts 0 and the cap, and nothing past either end"
# A day window reaches the same bash arithmetic the timeout does, so it gets the
# timeout's guard: digits only, a digit-count bound before any comparison (a
# 20-digit value wraps in 64-bit arithmetic and would otherwise compare as small),
# and rejection rather than clamping. 0 is a valid value — it disables the check.
for good_window in '0' '3' '365' '3650'; do
  validate_day_window PAVILLION_DRILL_MAX_DUMP_AGE_DAYS "${good_window}" >/dev/null 2>&1
  assert_exit_code "0" "$?" "day window '${good_window}' is accepted"
done
for bad_window in '3651' 'abc' '' '-1' '1e3' '0x10' '9 9' '99999999999999999999' 'waited[$(echo PWNED)]'; do
  err_out=$(validate_day_window PAVILLION_DRILL_MAX_DUMP_AGE_DAYS "${bad_window}" 2>&1; echo "EXIT:$?")
  assert_exit_code "1" "${err_out##*EXIT:}" "day window '${bad_window}' is rejected"
  assert_contains "$err_out" "PAVILLION_DRILL_MAX_DUMP_AGE_DAYS" "the error names the variable the operator set"
done

echo "test: validate_drill_settings validates the dump-age window"
err_out=$(DRILL_TIMEOUT="90" DRILL_IMAGE="postgres:17" MAX_DUMP_AGE_DAYS="3651" \
  validate_drill_settings 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${err_out##*EXIT:}" "a dump-age window past the cap fails the settings check"
assert_contains "$err_out" "PAVILLION_DRILL_MAX_DUMP_AGE_DAYS" "the error names the variable the operator set"
DRILL_TIMEOUT="90" DRILL_IMAGE="postgres:17" MAX_DUMP_AGE_DAYS="0" validate_drill_settings >/dev/null 2>&1
assert_exit_code "0" "$?" "a dump-age window of 0 (check disabled) passes the settings check"

echo "test: main rejects a bad dump-age window before it starts a container"
docker() { case "$1" in run) echo "DOCKER-CALLED-RUN" ;; esac; return 1; }
probe=$( (acquire_drill_lock() { return 0; }; MAX_DUMP_AGE_DAYS="abc"; main) 2>&1; echo "EXIT:$?")
unset -f docker
assert_exit_code "1" "${probe##*EXIT:}" "a bad dump-age window fails the drill"
assert_contains "$probe" "PAVILLION_DRILL_MAX_DUMP_AGE_DAYS" "the error names the variable the operator set"
assert_absent "$probe" "DOCKER-CALLED-RUN" "no container was created before the window was rejected"

echo "test: main --help renders the header block and exits 0"
help_out=$(main --help 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${help_out##*EXIT:}" "--help is a success"
assert_contains "$help_out" "Usage:" "--help renders the usage section"

echo "test: usage() documents every environment variable the script reads"
usage_out=$(usage)
assert_contains "$usage_out" "Usage:" "usage output has a Usage section"
assert_contains "$usage_out" "PAVILLION_BACKUP_VOLUME" "PAVILLION_BACKUP_VOLUME is documented"
assert_contains "$usage_out" "PAVILLION_BACKUP_DIR" "PAVILLION_BACKUP_DIR is documented"
assert_contains "$usage_out" "PAVILLION_DRILL_IMAGE" "PAVILLION_DRILL_IMAGE is documented"
assert_contains "$usage_out" "PAVILLION_DRILL_TIMEOUT" "PAVILLION_DRILL_TIMEOUT is documented"
assert_contains "$usage_out" "PAVILLION_MIGRATIONS_DIR" "PAVILLION_MIGRATIONS_DIR is documented"
assert_contains "$usage_out" "PAVILLION_DRILL_MAX_DUMP_AGE_DAYS" "PAVILLION_DRILL_MAX_DUMP_AGE_DAYS is documented"
assert_contains "$usage_out" "PAVILLION_DRILL_MAX_EVENT_AGE_DAYS" "PAVILLION_DRILL_MAX_EVENT_AGE_DAYS is documented"
assert_contains "$usage_out" "130" "exit code 130 (interrupted) is documented"

echo "test: list_expected_migrations reads .ts basenames and ignores README.md"
fixture="${WORK}/migrations"
mkdir -p "${fixture}"
touch "${fixture}/0002_second.ts" "${fixture}/0001_first.ts" "${fixture}/README.md"
out=$(list_expected_migrations "${fixture}")
expected=$(printf '%s\n' '0001_first.ts' '0002_second.ts')
assert_eq "$expected" "$out" "sorted .ts basenames only"

echo "test: list_expected_migrations fails on a directory with no migrations"
empty_dir="${WORK}/empty-migrations"
mkdir -p "${empty_dir}"
err_out=$(list_expected_migrations "${empty_dir}" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "an empty migrations directory is a failure"
assert_contains "$err_out" "no migration files" "message names the missing migrations"

echo "test: list_expected_migrations fails on a missing directory"
err_out=$(list_expected_migrations "${empty_dir}/nope" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "a missing migrations directory is a failure"
assert_contains "$err_out" "not found" "message names the missing directory"

echo "test: the repository's own migrations directory is readable and non-empty"
repo_migrations=$(list_expected_migrations "${REPO}/migrations")
repo_count=$(printf '%s\n' "${repo_migrations}" | grep -c '\.ts$')
if (( repo_count > 0 )); then
  echo "  PASS: counted ${repo_count} migrations at runtime (never hardcoded)"
  _TESTS=$((_TESTS+1))
else
  fail "expected at least one migration in migrations/"
fi
assert_contains "$repo_migrations" "0001_initial_schema.ts" "the initial migration is in the expected set"

echo "test: compare_migration_sets passes on identical sets"
set_a=$(printf '%s\n' '0001_a.ts' '0002_b.ts')
compare_migration_sets "${set_a}" "${set_a}" >/dev/null 2>&1
assert_exit_code "0" "$?" "equal sets compare clean"

echo "test: compare_migration_sets fails when the dump is missing a migration"
applied=$(printf '%s\n' '0001_a.ts')
err_out=$(compare_migration_sets "${set_a}" "${applied}" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "a dump predating the checkout fails"
assert_contains "$err_out" "migration mismatch" "message names the migration mismatch"
assert_contains "$err_out" "0002_b.ts" "message names the migration missing from the dump"

echo "test: compare_migration_sets fails when the dump carries an unknown migration"
applied=$(printf '%s\n' '0001_a.ts' '0002_b.ts' '0003_c.ts')
err_out=$(compare_migration_sets "${set_a}" "${applied}" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "a dump newer than the checkout fails (set equality)"
assert_contains "$err_out" "0003_c.ts" "message names the unexpected migration"

echo "test: compare_migration_sets prints untrusted migration names literally"
# The `extra` set comes straight out of the dump's "SequelizeMeta" table, which
# is attacker-controlled when drilling a foreign dump. Printed unquoted, a
# stored name of `*` globs against the working directory and a name with spaces
# splits across lines — so the report would show the operator this host's
# filenames and a mangled list instead of what the dump actually holds.
# Re-unquoting the printf in compare_migration_sets passed the whole suite
# before this test existed.
hostile=$(printf '%s\n' '*' 'a b c.ts' '0001_a.ts')
err_out=$(compare_migration_sets "$(printf '%s\n' '0001_a.ts')" "${hostile}" 2>&1)
assert_eq "1" "$(printf '%s\n' "${err_out}" | grep -cxF '        *')" \
  "a stored name of * is printed literally, not glob-expanded"
assert_eq "1" "$(printf '%s\n' "${err_out}" | grep -cxF '        a b c.ts')" \
  "a stored name with spaces stays one line"
assert_absent "$err_out" "restore-drill.sh" "no working-directory filename leaked into the report"

echo "test: compare_migration_sets prints untrusted names literally in the missing set too"
err_out=$(compare_migration_sets "${hostile}" "$(printf '%s\n' '0001_a.ts')" 2>&1)
assert_eq "1" "$(printf '%s\n' "${err_out}" | grep -cxF '        *')" \
  "a missing name of * is printed literally"
assert_eq "1" "$(printf '%s\n' "${err_out}" | grep -cxF '        a b c.ts')" \
  "a missing name with spaces stays one line"

echo "test: compare_migration_sets fails when the dump applied nothing"
err_out=$(compare_migration_sets "${set_a}" "" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "an empty SequelizeMeta fails"
assert_contains "$err_out" "0001_a.ts" "message names every missing migration"

echo "test: evaluate_core_table_counts passes when every core table is populated"
counts=$(printf '%s\n' 'account|3' 'calendar|2' 'event|17')
evaluate_core_table_counts "${counts}" >/dev/null 2>&1
assert_exit_code "0" "$?" "populated core tables pass"

echo "test: evaluate_core_table_counts fails and names an empty table"
counts=$(printf '%s\n' 'account|0' 'calendar|2' 'event|17')
err_out=$(evaluate_core_table_counts "${counts}" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "an empty core table is a failure"
assert_contains "$err_out" "account" "message names the empty table"

echo "test: evaluate_core_table_counts names every empty table, not just the first"
counts=$(printf '%s\n' 'account|0' 'calendar|0' 'event|4')
err_out=$(evaluate_core_table_counts "${counts}" 2>&1; echo "EXIT:$?")
assert_contains "$err_out" "account" "message names the first empty table"
assert_contains "$err_out" "calendar" "message names the second empty table"

echo "test: evaluate_core_table_counts fails on a count that is not a positive integer"
# Fail-closed: an unreadable or truncated count must not score as populated,
# because a silent pass is this script's worst outcome.
counts=$(printf '%s\n' 'account|' 'calendar|2' 'event|17')
err_out=$(evaluate_core_table_counts "${counts}" 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${err_out##*EXIT:}" "an empty count is a failure"
assert_contains "$err_out" "account" "message names the unreadable table"

counts=$(printf '%s\n' 'account|ERROR' 'calendar|2' 'event|17')
err_out=$(evaluate_core_table_counts "${counts}" 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${err_out##*EXIT:}" "a non-numeric count is a failure"

counts=$(printf '%s\n' 'account|1' 'calendar|2' 'event|17')
evaluate_core_table_counts "${counts}" >/dev/null 2>&1
assert_exit_code "0" "$?" "a count of 1 still passes"

# --- Dump freshness -----------------------------------------------------------

# 2026-03-15 02:00:00 UTC, the time encoded in the fixture filenames below.
DUMP_EPOCH=1773540000
DAY=86400

echo "test: parse_dump_epoch reads the UTC time from a BackupService filename"
# Both backup types, on whichever date(1) this host has: the drill runs on a Linux
# host with GNU date and these tests run on macOS with BSD date.
assert_eq "${DUMP_EPOCH}" "$(parse_dump_epoch 'pavillion_20260315_020000_scheduled.dump')" \
  "a scheduled dump's filename yields its epoch"
assert_eq "${DUMP_EPOCH}" "$(parse_dump_epoch 'pavillion_20260315_020000_manual.dump')" \
  "a manual dump's filename yields its epoch"
assert_eq "$((DUMP_EPOCH + 3600 + 61))" "$(parse_dump_epoch 'pavillion_20260315_030101_scheduled.dump')" \
  "the time of day is read to the second"

echo "test: parse_dump_epoch fails on a filename BackupService did not write"
for foreign in 'backup.dump' 'pavillion_20260315_020000_scheduled.dump.partial' \
  'pavillion_2026031_0200000_scheduled.dump' 'pavillion_20260315_020000_Scheduled.dump' \
  'pavillion_20260315_020000_.dump' 'xpavillion_20260315_020000_scheduled.dump' \
  'pavillion_20261301_020000_scheduled.dump' 'pavillion_20260315_250000_scheduled.dump' ''; do
  parse_out=$(parse_dump_epoch "${foreign}" 2>&1; echo "EXIT:$?")
  assert_exit_code "1" "${parse_out##*EXIT:}" "filename '${foreign}' is not parsed"
  assert_eq "EXIT:1" "${parse_out}" "nothing is printed for '${foreign}'"
done

echo "test: evaluate_dump_age passes a dump inside the window, up to exactly N days"
evaluate_dump_age "${DUMP_EPOCH}" "$((DUMP_EPOCH + DAY))" 3 >/dev/null 2>&1
assert_exit_code "0" "$?" "a day-old dump passes a 3-day window"
evaluate_dump_age "${DUMP_EPOCH}" "$((DUMP_EPOCH + 3 * DAY))" 3 >/dev/null 2>&1
assert_exit_code "0" "$?" "a dump exactly 3 days old passes a 3-day window"
evaluate_dump_age "${DUMP_EPOCH}" "${DUMP_EPOCH}" 3 >/dev/null 2>&1
assert_exit_code "0" "$?" "a dump taken this second passes"
evaluate_dump_age "${DUMP_EPOCH}" "$((DUMP_EPOCH + 3 * DAY))" 003 >/dev/null 2>&1
assert_exit_code "0" "$?" "a zero-padded window is read as decimal, not octal"

echo "test: evaluate_dump_age fails one second past the window, with the age in days"
age_out=$(evaluate_dump_age "${DUMP_EPOCH}" "$((DUMP_EPOCH + 3 * DAY + 1))" 3 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${age_out##*EXIT:}" "a dump 3 days and 1 second old fails a 3-day window"
assert_contains "$age_out" "dump fresh" "the failure names the check"
assert_contains "$age_out" "4 days old" "the age is reported in whole days, rounded up"
assert_contains "$age_out" "3-day limit" "the failure names the window"
age_out=$(evaluate_dump_age "${DUMP_EPOCH}" "$((DUMP_EPOCH + 30 * DAY))" 3 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${age_out##*EXIT:}" "a month-old dump fails"
assert_contains "$age_out" "30 days old" "an exact number of days is not rounded up"

echo "test: evaluate_dump_age fails a dump dated more than a day in the future"
# A clock or filename that puts the dump ahead of the host would otherwise pass
# forever, which is the silent pass this check exists to prevent. A day of slack
# covers a container whose zone is not UTC.
evaluate_dump_age "$((DUMP_EPOCH + 3600 * 14))" "${DUMP_EPOCH}" 3 >/dev/null 2>&1
assert_exit_code "0" "$?" "a dump a few hours ahead (a zone offset) passes"
future_out=$(evaluate_dump_age "$((DUMP_EPOCH + 2 * DAY))" "${DUMP_EPOCH}" 3 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${future_out##*EXIT:}" "a dump two days in the future fails"
assert_contains "$future_out" "dump fresh" "the failure names the check"

echo "test: evaluate_dump_age fails closed when the dump's date is unknown"
unknown_out=$(evaluate_dump_age "" "$((DUMP_EPOCH + DAY))" 3 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${unknown_out##*EXIT:}" "an unparseable filename (empty epoch) fails"
assert_contains "$unknown_out" "dump fresh" "the failure names the check"
assert_contains "$unknown_out" "PAVILLION_DRILL_MAX_DUMP_AGE_DAYS=0" \
  "the operator drilling a foreign dump is told how to skip the check"
for bad_args in 'abc|1773626400|3' '1773540000||3' '1773540000|now|3' '1773540000|1773626400|' \
  '1773540000|1773626400|x' '-5|1773626400|3' '99999999999999999999|1773626400|3'; do
  IFS='|' read -r a_dump a_now a_max <<< "${bad_args}"
  evaluate_dump_age "${a_dump}" "${a_now}" "${a_max}" >/dev/null 2>&1
  assert_exit_code "1" "$?" "arguments '${bad_args}' fail closed"
done

echo "test: evaluate_dump_age skips at a window of 0, whatever the dump's date"
# Distinct from pass so the caller can show the check as skipped rather than
# passed. 0 is the documented setting for drilling a foreign dump, whose
# filename does not parse, so the skip must not depend on the epoch.
evaluate_dump_age "" "$((DUMP_EPOCH + DAY))" 0 >/dev/null 2>&1
assert_exit_code "2" "$?" "window 0 skips a dump with no readable date"
evaluate_dump_age "${DUMP_EPOCH}" "$((DUMP_EPOCH + 400 * DAY))" 0 >/dev/null 2>&1
assert_exit_code "2" "$?" "window 0 skips an old dump"

echo "test: main runs the dump-fresh check and adds it to the failed checks"
main_src=$(sed -n '/^main() {/,/^}/p' "${DRILL}")
assert_contains "$main_src" 'evaluate_dump_age' "main() evaluates the dump's age"
assert_contains "$main_src" 'failures+=("dump fresh")' "a stale dump joins the failed checks by its fixed name"

# --- Admin account present ------------------------------------------------------

echo "test: evaluate_admin_present passes when the dump holds at least one admin"
evaluate_admin_present 1 >/dev/null 2>&1
assert_exit_code "0" "$?" "one admin passes"
evaluate_admin_present 3 >/dev/null 2>&1
assert_exit_code "0" "$?" "three admins pass"

echo "test: evaluate_admin_present fails with no admin, and fails closed on an unreadable count"
admin_out=$(evaluate_admin_present 0 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${admin_out##*EXIT:}" "no admin account fails"
assert_contains "$admin_out" "admin account present" "the failure names the check"
# An empty count is what a failed query leaves behind once its stderr is
# discarded, so it must not score as an instance that has an admin.
for bad_count in '' 'ERROR' '-1' '1 2' '00' '1.0'; do
  admin_out=$(evaluate_admin_present "${bad_count}" 2>&1; echo "EXIT:$?")
  assert_exit_code "1" "${admin_out##*EXIT:}" "admin count '${bad_count}' fails closed"
  assert_contains "$admin_out" "admin account present" "the failure for '${bad_count}' names the check"
done

# --- Recent events ---------------------------------------------------------------

echo "test: evaluate_event_recency passes when the newest event is inside the window before the dump"
evaluate_event_recency "$((DUMP_EPOCH - 10 * DAY))" "${DUMP_EPOCH}" 365 >/dev/null 2>&1
assert_exit_code "0" "$?" "an event 10 days older than the dump passes a 365-day window"
evaluate_event_recency "$((DUMP_EPOCH - 365 * DAY))" "${DUMP_EPOCH}" 365 >/dev/null 2>&1
assert_exit_code "0" "$?" "an event exactly 365 days older than the dump passes"
# Measured against the dump's own time, not the drill's: an old dump of a busy
# instance is the dump-fresh check's business, not this one's.
evaluate_event_recency "$((DUMP_EPOCH - 10 * DAY))" "${DUMP_EPOCH}" 030 >/dev/null 2>&1
assert_exit_code "0" "$?" "a zero-padded window is read as decimal, not octal"

echo "test: evaluate_event_recency fails when the newest event is older than the window before the dump"
recency_out=$(evaluate_event_recency "$((DUMP_EPOCH - 365 * DAY - 1))" "${DUMP_EPOCH}" 365 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${recency_out##*EXIT:}" "an event 365 days and 1 second older than the dump fails"
assert_contains "$recency_out" "recent events" "the failure names the check"
assert_contains "$recency_out" "366 days" "the age is reported in whole days, rounded up"
assert_contains "$recency_out" "365-day limit" "the failure names the window"
assert_absent "$recency_out" "$((DUMP_EPOCH - 365 * DAY - 1))" "the message carries an age in days, not the raw timestamp"

echo "test: evaluate_event_recency fails closed when either time is unknown"
# An empty newest-event epoch is what max() over an empty table returns (NULL,
# printed as nothing by psql -At), and also what a failed query leaves behind.
recency_out=$(evaluate_event_recency "" "${DUMP_EPOCH}" 365 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${recency_out##*EXIT:}" "no newest event (NULL max) fails"
assert_contains "$recency_out" "recent events" "the failure names the check"
recency_out=$(evaluate_event_recency "$((DUMP_EPOCH - DAY))" "" 365 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${recency_out##*EXIT:}" "a dump with no readable date fails"
assert_contains "$recency_out" "PAVILLION_DRILL_MAX_EVENT_AGE_DAYS=0" \
  "the operator drilling a foreign dump is told how to skip the check"
for bad_args in 'abc|1773540000|365' '1773540000|now|365' '1773540000|1773540000|' \
  '1773540000|1773540000|x' '-5|1773540000|365' '99999999999999999999|1773540000|365' \
  '1773540000|99999999999999999999|365' '1773540000.5|1773540000|365'; do
  IFS='|' read -r a_event a_dump a_max <<< "${bad_args}"
  evaluate_event_recency "${a_event}" "${a_dump}" "${a_max}" >/dev/null 2>&1
  assert_exit_code "1" "$?" "arguments '${bad_args}' fail closed"
done

echo "test: evaluate_event_recency skips at a window of 0, whatever the times"
evaluate_event_recency "" "" 0 >/dev/null 2>&1
assert_exit_code "2" "$?" "window 0 skips when neither time is known"
evaluate_event_recency "$((DUMP_EPOCH - 4000 * DAY))" "${DUMP_EPOCH}" 0 >/dev/null 2>&1
assert_exit_code "2" "$?" "window 0 skips an ancient newest event"

echo "test: validate_drill_settings validates the event-age window"
err_out=$(DRILL_TIMEOUT="90" DRILL_IMAGE="postgres:17" MAX_EVENT_AGE_DAYS="3651" \
  validate_drill_settings 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${err_out##*EXIT:}" "an event-age window past the cap fails the settings check"
assert_contains "$err_out" "PAVILLION_DRILL_MAX_EVENT_AGE_DAYS" "the error names the variable the operator set"
DRILL_TIMEOUT="90" DRILL_IMAGE="postgres:17" MAX_EVENT_AGE_DAYS="0" validate_drill_settings >/dev/null 2>&1
assert_exit_code "0" "$?" "an event-age window of 0 (check disabled) passes the settings check"
assert_contains "$(cat "${DRILL}")" 'MAX_EVENT_AGE_DAYS="${PAVILLION_DRILL_MAX_EVENT_AGE_DAYS:-365}"' \
  "the event-age window defaults to 365 days"

echo "test: main rejects a bad event-age window before it starts a container"
docker() { case "$1" in run) echo "DOCKER-CALLED-RUN" ;; esac; return 1; }
probe=$( (acquire_drill_lock() { return 0; }; MAX_EVENT_AGE_DAYS="abc"; main) 2>&1; echo "EXIT:$?")
unset -f docker
assert_exit_code "1" "${probe##*EXIT:}" "a bad event-age window fails the drill"
assert_contains "$probe" "PAVILLION_DRILL_MAX_EVENT_AGE_DAYS" "the error names the variable the operator set"
assert_absent "$probe" "DOCKER-CALLED-RUN" "no container was created before the window was rejected"

# --- Skipped checks ----------------------------------------------------------------

echo "test: skipped_detail names every skipped check, comma-separated"
# The server reads a pass whose detail starts with the literal "skipped:" as a
# pass with checks skipped, so the prefix is a contract. The names are joined
# with ", " because they are multi-word and would run together space-joined.
assert_eq "skipped: dump fresh" "$(skipped_detail "dump fresh")" "one skipped check"
assert_eq "skipped: dump fresh, recent events" "$(skipped_detail "dump fresh" "recent events")" \
  "two skipped checks"

echo "test: the new checks' queries are aggregate-only, run in the scratch container, and discard stderr"
assert_contains "$main_src" \
  "drill_psql \"\${SCRATCH_DB}\" \"SELECT count(*) FROM account_role WHERE role = 'admin';\" 2>/dev/null" \
  "the admin count is one aggregate through drill_psql with stderr discarded"
assert_contains "$main_src" \
  "drill_psql \"\${SCRATCH_DB}\" 'SELECT EXTRACT(EPOCH FROM max(\"createdAt\"))::bigint FROM event;' 2>/dev/null" \
  "the newest event time is one aggregate through drill_psql with stderr discarded"

# --- The drill lock ---------------------------------------------------------------
#
# Every test runs acquire_drill_lock in a subshell: it opens fd 9 on the lock file
# with exec, and in this shell that descriptor would stay open for the rest of the
# suite. flock is shadowed with a function where the test is about the script's
# handling of flock's answer rather than flock itself; `command -v` finds a
# function as readily as a binary. The real-flock tests run wherever util-linux is
# installed, which is CI but not macOS.

echo "test: drill_lock_path prefers /run/lock and falls back to /var/lock"
mkdir -p "${WORK}/lock-run" "${WORK}/lock-var"
assert_eq "${WORK}/lock-run/pavillion-restore-drill.lock" \
  "$(drill_lock_path "${WORK}/lock-run" "${WORK}/lock-var")" "the run-lock directory is used when it exists"
assert_eq "${WORK}/lock-var/pavillion-restore-drill.lock" \
  "$(drill_lock_path "${WORK}/lock-absent" "${WORK}/lock-var")" "the var-lock directory is used when the run-lock one is absent"
touch "${WORK}/lock-run-file"
assert_eq "${WORK}/lock-var/pavillion-restore-drill.lock" \
  "$(drill_lock_path "${WORK}/lock-run-file" "${WORK}/lock-var")" "a run-lock path that is not a directory is passed over"

FLOCK_LOG="${WORK}/flock-calls"

echo "test: acquire_drill_lock takes the lock non-blocking on fd 9 when it is free"
flock() { printf '%s\n' "$*" >> "${FLOCK_LOG}"; return 0; }
: > "${FLOCK_LOG}"
free_lock="${WORK}/lock-run/free.lock"
lock_out=$(acquire_drill_lock "${free_lock}" 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${lock_out##*EXIT:}" "a free lock is acquired"
assert_eq "-n 9" "$(cat "${FLOCK_LOG}")" "flock is asked once, non-blocking, on the descriptor the file was opened on"
if [[ -f "${free_lock}" ]]; then
  echo "  PASS: the lock file is created"
  _TESTS=$((_TESTS+1))
else
  fail "the lock file was not created"
fi

echo "test: acquire_drill_lock refuses a held lock with exit 1"
flock() { printf '%s\n' "$*" >> "${FLOCK_LOG}"; return 1; }
held_out=$(acquire_drill_lock "${free_lock}" 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${held_out##*EXIT:}" "a held lock fails the drill"
assert_contains "$held_out" "another restore drill is running" "the message says why"

echo "test: acquire_drill_lock refuses a lock path that is a symlink, without opening it"
# Opening the path would follow the link, so a planted link could make the drill
# create or touch a file of the planter's choosing. Refused before the open, and
# flock is never asked.
flock() { printf '%s\n' "$*" >> "${FLOCK_LOG}"; return 0; }
: > "${FLOCK_LOG}"
link_target="${WORK}/lock-link-target"
printf 'keep\n' > "${link_target}"
link_lock="${WORK}/lock-run/linked.lock"
ln -s "${link_target}" "${link_lock}"
link_out=$(acquire_drill_lock "${link_lock}" 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${link_out##*EXIT:}" "a symlinked lock path fails the drill"
assert_contains "$link_out" "symlink" "the message names the symlink"
assert_eq "keep" "$(cat "${link_target}")" "the link's target is untouched"
assert_eq "" "$(cat "${FLOCK_LOG}")" "flock is never asked about a symlinked path"
dangling_lock="${WORK}/lock-run/dangling.lock"
ln -s "${WORK}/lock-nowhere" "${dangling_lock}"
dangling_out=$(acquire_drill_lock "${dangling_lock}" 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${dangling_out##*EXIT:}" "a dangling symlink is refused too"
if [[ -e "${WORK}/lock-nowhere" ]]; then
  fail "the dangling symlink's target was created"
else
  echo "  PASS: the dangling symlink's target was not created"
  _TESTS=$((_TESTS+1))
fi

echo "test: acquire_drill_lock refuses a FIFO at the lock path without blocking"
# Opening a FIFO blocks until the other end is opened, so a planted one would
# hang a scheduled drill silently. The call runs in the background under a
# watchdog, so a regression fails this test instead of hanging the suite.
: > "${FLOCK_LOG}"
fifo_lock="${WORK}/lock-run/fifo.lock"
mkfifo "${fifo_lock}"
fifo_out_file="${WORK}/fifo-out"
( acquire_drill_lock "${fifo_lock}" > "${fifo_out_file}" 2>&1; echo "EXIT:$?" >> "${fifo_out_file}" ) &
fifo_pid=$!
fifo_waited=0
while kill -0 "${fifo_pid}" 2>/dev/null && [[ ${fifo_waited} -lt 50 ]]; do
  sleep 0.1
  fifo_waited=$((fifo_waited+1))
done
if kill -0 "${fifo_pid}" 2>/dev/null; then
  # Opening the FIFO's write end releases a reader blocked on it, and vice versa.
  kill "${fifo_pid}" 2>/dev/null
  ( exec 7<>"${fifo_lock}" ) 2>/dev/null
  wait "${fifo_pid}" 2>/dev/null
  fail "acquire_drill_lock blocked on a FIFO at the lock path"
else
  wait "${fifo_pid}" 2>/dev/null
  fifo_out=$(cat "${fifo_out_file}")
  assert_exit_code "1" "${fifo_out##*EXIT:}" "a FIFO at the lock path fails the drill"
  assert_contains "$fifo_out" "not a regular file" "the message says what is wrong with the path"
fi
assert_eq "" "$(cat "${FLOCK_LOG}")" "flock is never asked about a FIFO"

echo "test: acquire_drill_lock refuses a directory at the lock path"
: > "${FLOCK_LOG}"
dir_lock="${WORK}/lock-run/dir.lock"
mkdir -p "${dir_lock}"
dir_out=$(acquire_drill_lock "${dir_lock}" 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${dir_out##*EXIT:}" "a directory at the lock path fails the drill"
assert_contains "$dir_out" "not a regular file" "the message says what is wrong with the path"
assert_eq "" "$(cat "${FLOCK_LOG}")" "flock is never asked about a directory"

echo "test: acquire_drill_lock opens an existing lock file read-only, never writing it"
# Under fs.protected_regular, root cannot open-for-write a file another user
# created in sticky /run/lock, so one manual run as a docker-group user would
# break every later scheduled root run. An existing file is opened read-only,
# which flock accepts. A mode-0444 file stands in for "not writable by us";
# root ignores the mode bits, so there the test only checks the contents.
: > "${FLOCK_LOG}"
ro_lock="${WORK}/lock-run/readonly.lock"
printf 'keep\n' > "${ro_lock}"
chmod 0444 "${ro_lock}"
ro_out=$(acquire_drill_lock "${ro_lock}" 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${ro_out##*EXIT:}" "an existing lock file that is not writable is still locked"
assert_eq "-n 9" "$(cat "${FLOCK_LOG}")" "flock is asked on the read-only descriptor"
assert_eq "keep" "$(cat "${ro_lock}")" "the existing lock file is neither truncated nor written"
chmod 0644 "${ro_lock}"

echo "test: acquire_drill_lock fails closed, naming util-linux, when flock is missing"
unset -f flock
mkdir -p "${WORK}/empty-path"
noflock_out=$( (PATH="${WORK}/empty-path"; acquire_drill_lock "${WORK}/lock-run/noflock.lock") 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${noflock_out##*EXIT:}" "a missing flock fails the drill rather than running it unlocked"
assert_contains "$noflock_out" "util-linux" "the message names the package that provides flock"

echo "test: acquire_drill_lock against a real flock"
if command -v flock >/dev/null 2>&1; then
  real_lock="${WORK}/lock-run/real.lock"
  real_free=$( (acquire_drill_lock "${real_lock}") 2>&1; echo "EXIT:$?")
  assert_exit_code "0" "${real_free##*EXIT:}" "a free lock is acquired"
  # fd 8 holds the lock on its own open file description; acquire_drill_lock
  # opens a second one on fd 9, which flock(2) treats as a competing holder.
  real_held=$( (exec 8>>"${real_lock}"; flock -n 8 && acquire_drill_lock "${real_lock}") 2>&1; echo "EXIT:$?")
  assert_exit_code "1" "${real_held##*EXIT:}" "an overlapping drill is refused"
  assert_contains "$real_held" "another restore drill is running" "the overlap is reported"
else
  echo "  SKIP: flock is not installed on this host"
fi

echo "test: main takes the lock before it validates or touches Docker"
docker() { echo "DOCKER-CALLED $1"; return 1; }
lock_probe=$( (acquire_drill_lock() { echo "LOCK-ATTEMPTED $1"; return 1; }; DRILL_TIMEOUT="abc"; main) 2>&1; echo "EXIT:$?")
unset -f docker
assert_exit_code "1" "${lock_probe##*EXIT:}" "a lock that cannot be taken fails the drill"
assert_contains "$lock_probe" "LOCK-ATTEMPTED $(drill_lock_path /run/lock /var/lock)" \
  "main asks for the lock at the run-lock path, falling back to var-lock"
assert_absent "$lock_probe" "PAVILLION_DRILL_TIMEOUT" "the lock comes before the settings are validated"
assert_absent "$lock_probe" "DOCKER-CALLED" "the lock comes before any docker command"

echo "test: main --help does not take the lock"
help_lock=$( (acquire_drill_lock() { echo "LOCK-ATTEMPTED"; return 1; }; main --help) 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${help_lock##*EXIT:}" "--help still succeeds"
assert_absent "$help_lock" "LOCK-ATTEMPTED" "--help never asks for the lock"

echo "test: the lock is taken only from main, so sourcing the drill never reaches it"
lock_calls=$(grep -n 'acquire_drill_lock "' "${DRILL}" | grep -v '^[0-9]*:[[:space:]]*#')
assert_eq "1" "$(printf '%s\n' "${lock_calls}" | sed '/^$/d' | wc -l | tr -d ' ')" "there is exactly one call site"
assert_contains "$main_src" 'acquire_drill_lock "$(drill_lock_path /run/lock /var/lock)"' \
  "the call site is in main"

# --- The leaked-container sweep ------------------------------------------------------

echo "test: filter_drill_container_names keeps only names with the drill's prefix"
names_in=$(printf '%s\n' \
  'pavillion-restore-drill-123-456' \
  'pavillion-app' \
  'my-pavillion-restore-drill-x' \
  'pavillion-restore-drill' \
  '' \
  'pavillion-worker' \
  'pavillion-restore-drill-9-9')
assert_eq "$(printf '%s\n' 'pavillion-restore-drill-123-456' 'pavillion-restore-drill-9-9')" \
  "$(filter_drill_container_names "${names_in}")" "only prefix matches survive, in order"
assert_eq "" "$(filter_drill_container_names "")" "an empty listing filters to nothing"

SWEEP_LOG="${WORK}/sweep-docker-calls"
SWEEP_RM_STATUS=0
# Lists a labelled drill container, a labelled container whose name does not carry
# the drill's prefix, and nothing else; logs every call one argv element per line.
docker() {
  local a
  for a in "$@"; do printf '[%s]' "$a" >> "${SWEEP_LOG}"; done
  printf '\n' >> "${SWEEP_LOG}"
  case "$1" in
    ps) printf '%s\n' 'pavillion-restore-drill-77-88' 'someone-elses-labelled-container' ;;
    rm) return "${SWEEP_RM_STATUS}" ;;
  esac
  return 0
}

echo "test: sweep_leaked_drill_containers removes each labelled drill container with its volumes"
: > "${SWEEP_LOG}"
sweep_out=$(sweep_leaked_drill_containers 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${sweep_out##*EXIT:}" "the sweep succeeds"
assert_eq "$(printf '%s\n' \
  '[ps][-a][--filter][label=pavillion.restore-drill=1][--format][{{.Names}}]' \
  '[rm][--force][--volumes][pavillion-restore-drill-77-88]')" \
  "$(cat "${SWEEP_LOG}")" "it lists by label and removes only the prefixed name, volumes included"
assert_contains "$sweep_out" "pavillion-restore-drill-77-88" "the removal is reported by name"
assert_absent "$sweep_out" "someone-elses-labelled-container" "an unrelated container is neither removed nor mentioned"

echo "test: sweep_leaked_drill_containers warns, and still returns 0, when a removal fails"
SWEEP_RM_STATUS=1
: > "${SWEEP_LOG}"
sweep_out=$(sweep_leaked_drill_containers 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${sweep_out##*EXIT:}" "a failed removal does not fail the drill"
assert_contains "$sweep_out" "WARNING" "the failed removal is reported"
assert_contains "$sweep_out" "docker rm -fv pavillion-restore-drill-77-88" "the operator is given the manual command"
SWEEP_RM_STATUS=0

echo "test: sweep_leaked_drill_containers is silent when nothing has leaked"
docker() { printf '%s\n' "$1" >> "${SWEEP_LOG}"; return 0; }
: > "${SWEEP_LOG}"
sweep_out=$(sweep_leaked_drill_containers 2>&1; echo "EXIT:$?")
assert_eq "EXIT:0" "$sweep_out" "no output and success"
assert_eq "ps" "$(cat "${SWEEP_LOG}")" "no removal is attempted"

echo "test: main sweeps after the lock and before it starts its own container"
docker() {
  local last a
  for a in "$@"; do last="$a"; done
  case "$1" in
    ps)
      if [[ "$*" == *label=* ]]; then
        echo "ps-label" >> "${SWEEP_LOG}"
        echo 'pavillion-restore-drill-1-2'
      fi
      ;;
    rm) [[ "${last}" == pavillion-restore-drill-1-2 ]] && echo "rm ${last}" >> "${SWEEP_LOG}" ;;
    run) echo "run" >> "${SWEEP_LOG}"; return 1 ;;
  esac
  return 0
}
: > "${SWEEP_LOG}"
order_out=$( (acquire_drill_lock() { echo "lock" >> "${SWEEP_LOG}"; return 0; }; main) 2>&1; echo "EXIT:$?")
unset -f docker
assert_exit_code "1" "${order_out##*EXIT:}" "the stubbed docker run fails the drill"
assert_eq "$(printf '%s\n' lock ps-label 'rm pavillion-restore-drill-1-2' run)" "$(cat "${SWEEP_LOG}")" \
  "lock, then list, then remove the leaked container, then start the new one"
assert_contains "$order_out" "pavillion-restore-drill-1-2" "main reports the swept container"

# --- main(), exercised with Docker and the scratch database stubbed ------------
#
# The status-to-verdict mapping in main() — which check joins failures, which
# prints SKIP, what reaches record_drill_result — is otherwise only readable as
# source text. Here main() runs end to end in a subshell (it installs its own
# EXIT trap) with docker, drill_exec, drill_psql and record_drill_result
# replaced by shell functions, so the assertions are on what it does.
MAIN_MIGRATIONS="${WORK}/main-migrations"
mkdir -p "${MAIN_MIGRATIONS}"
touch "${MAIN_MIGRATIONS}/0001_initial_schema.ts"
RECORD_LOG="${WORK}/record-drill-argv"
NOW_EPOCH=$(date -u +%s)
FRESH_DUMP="pavillion_$(date -u +%Y%m%d_%H%M%S)_scheduled.dump"
STALE_DUMP="pavillion_20260315_020000_scheduled.dump"

# run_main_stubbed <dump> <admin count> <newest event epoch> <dump window> <event window>
run_main_stubbed() {
  local stub_dump="$1" stub_admins="$2" stub_newest="$3"
  : > "${RECORD_LOG}"
  (
    MAX_DUMP_AGE_DAYS="$4"
    MAX_EVENT_AGE_DAYS="$5"
    MIGRATIONS_DIR="${MAIN_MIGRATIONS}"
    acquire_drill_lock() { return 0; }
    # docker run succeeds and docker ps lists nothing, so the sweep finds nothing
    # and teardown sees no leak.
    docker() { return 0; }
    drill_exec() {
      case "$1" in
        sh) printf '%s\n' "${stub_dump}" ;;
      esac
      return 0
    }
    drill_psql() {
      case "$2" in
        *pg_tables*) printf '%s\n' SequelizeMeta account calendar event ;;
        *SequelizeMeta*) echo "0001_initial_schema.ts" ;;
        *account_role*) printf '%s\n' "${stub_admins}" ;;
        *'max("createdAt")'*) printf '%s\n' "${stub_newest}" ;;
        *'count(*)'*) echo 5 ;;
        *) return 1 ;;
      esac
    }
    record_drill_result() { printf '[%s]\n' "$@" >> "${RECORD_LOG}"; }
    main
  ) 2>&1
}

echo "test: main passes and records a plain pass when every check passes"
main_out=$(run_main_stubbed "${FRESH_DUMP}" 1 "$((NOW_EPOCH - 10 * DAY))" 3 365; echo "EXIT:$?")
assert_exit_code "0" "${main_out##*EXIT:}" "the drill passes"
assert_contains "$main_out" "  PASS  dump fresh" "dump fresh is reported as a pass"
assert_contains "$main_out" "  PASS  admin account present" "admin account present is reported as a pass"
assert_contains "$main_out" "  PASS  recent events" "recent events is reported as a pass"
assert_absent "$main_out" "SKIP" "nothing is reported as skipped"
assert_eq "$(printf '%s\n' "[${FRESH_DUMP}]" '[pass]' '[]')" "$(cat "${RECORD_LOG}")" \
  "a pass with nothing skipped is recorded with no detail"

echo "test: main fails and records the check when the dump has no admin account"
main_out=$(run_main_stubbed "${FRESH_DUMP}" 0 "$((NOW_EPOCH - 10 * DAY))" 3 365; echo "EXIT:$?")
assert_exit_code "1" "${main_out##*EXIT:}" "the drill fails"
assert_contains "$main_out" "RESTORE DRILL FAILED: 1 check(s) failed: admin account present" \
  "the verdict names the failed check"
assert_eq "$(printf '%s\n' "[${FRESH_DUMP}]" '[fail]' '[failed checks: admin account present]')" \
  "$(cat "${RECORD_LOG}")" "the failure is recorded with the check's fixed name"

echo "test: main fails and records the check when the newest event is too old"
stale_event=$((NOW_EPOCH - 400 * DAY))
main_out=$(run_main_stubbed "${FRESH_DUMP}" 1 "${stale_event}" 3 365; echo "EXIT:$?")
assert_exit_code "1" "${main_out##*EXIT:}" "the drill fails"
assert_contains "$main_out" "RESTORE DRILL FAILED: 1 check(s) failed: recent events" \
  "the verdict names the failed check"
assert_absent "$main_out" "${stale_event}" "the output carries no raw event timestamp"
assert_eq "$(printf '%s\n' "[${FRESH_DUMP}]" '[fail]' '[failed checks: recent events]')" \
  "$(cat "${RECORD_LOG}")" "the failure is recorded with the check's fixed name"

echo "test: main fails and records dump fresh for a stale dump"
main_out=$(run_main_stubbed "${STALE_DUMP}" 1 "$((DUMP_EPOCH - 10 * DAY))" 3 365; echo "EXIT:$?")
assert_exit_code "1" "${main_out##*EXIT:}" "the drill fails"
assert_eq "$(printf '%s\n' "[${STALE_DUMP}]" '[fail]' '[failed checks: dump fresh]')" \
  "$(cat "${RECORD_LOG}")" "a stale dump is recorded as dump fresh"

echo "test: main shows skipped checks as SKIP and records them on the pass"
# A foreign filename with both windows at 0: the date-dependent checks are skipped,
# not passed, and the record says which.
main_out=$(run_main_stubbed "foreign.dump" 1 "" 0 0; echo "EXIT:$?")
assert_exit_code "0" "${main_out##*EXIT:}" "the drill passes"
assert_contains "$main_out" "  SKIP  dump fresh" "dump fresh is reported as skipped"
assert_contains "$main_out" "  SKIP  recent events" "recent events is reported as skipped"
assert_absent "$main_out" "PASS  dump fresh" "a skipped dump fresh is not reported as a pass"
assert_absent "$main_out" "PASS  recent events" "a skipped recent events is not reported as a pass"
assert_eq "$(printf '%s\n' '[foreign.dump]' '[pass]' '[skipped: dump fresh, recent events]')" \
  "$(cat "${RECORD_LOG}")" "the pass records exactly which checks were skipped"

echo "test: main fails both new checks together and reports them in one run"
main_out=$(run_main_stubbed "${FRESH_DUMP}" "" "" 3 365; echo "EXIT:$?")
assert_exit_code "1" "${main_out##*EXIT:}" "the drill fails"
assert_eq "$(printf '%s\n' "[${FRESH_DUMP}]" '[fail]' '[failed checks: admin account present recent events]')" \
  "$(cat "${RECORD_LOG}")" "unreadable query results fail closed and are recorded together"

# --- Redaction --------------------------------------------------------------
#
# PROVENANCE OF THESE FIXTURES. Every one below was captured from a real
# postgres:17 container, not written from imagination. The previous fixtures
# were hand-authored, and hand-authoring is what encoded the wrong assumption
# they were then used to confirm: that only DETAIL:/CONTEXT: carries row data.
# Real pg_restore contradicts that twice over — it puts DETAIL:/CONTEXT: on
# their own physical lines (so a line-prefix filter drops them for free), and it
# quotes the offending value INLINE on the "pg_restore: error:" line itself,
# where no label follows it to strip.
#
# How each was provoked, all against postgres:17 with a source table
# `account (id text, email text, token text)` dumped with pg_dump -Fc:
#   integer / uuid            — restored --data-only into a database whose
#     matching column had a mismatched type. Verbatim captures.
#   duplicate key             — restored --data-only over a conflicting row.
#     Verbatim capture, DETAIL:/CONTEXT: line placement included.
#   truncated / not-an-archive— restored a head -c'd dump, and a text file.
#     Verbatim captures.
# Two are composites, and are marked as such because it matters which:
#   encoding — the message body (`ERROR:  invalid byte sequence for encoding
#     "UTF8": 0xff`) is a verbatim capture from the same postgres:17, spliced
#     onto the verbatim `pg_restore: error: COPY failed for table "account": `
#     prefix, because a SQL_ASCII dump round-tripped through pg_restore without
#     erroring and would not produce the line on its own.
#   varchar — capture put the too-long value on the CONTEXT: line and left the
#     ERROR: line valueless (`value too long for type character varying(8)`).
#     The fixture below is instead the inline variant the audit reported. Both
#     are covered: the CONTEXT: line is dropped by the line filter, and the
#     inline variant by the redaction this fixture exercises.
#   zh_CN — the fixture in the round-4 test below was captured live from a
#     zh_CN.utf8 postgres:17 image built for the purpose, not translated by
#     hand. It is what defeated the two rules this file no longer tests,
#     because they no longer exist.

echo "test: redact_restore_output drops the value pg_restore quotes inline"
# The shapes a corrupt, truncated or mismatched dump actually produces — the
# failure class this drill exists to provoke. All of them survived the previous
# prefix-allow-list implementation verbatim.
while IFS='|' read -r shape secret line; do
  [[ -z "${shape}" ]] && continue
  redacted=$(redact_restore_output "${line}")
  if printf '%s\n' "${redacted}" | grep -qF -- "${secret}"; then
    fail "${shape}: the quoted value '${secret}' survived redaction"
  else
    echo "  PASS: ${shape}: the inline value is redacted"
    _TESTS=$((_TESTS+1))
  fi
  assert_contains "$redacted" 'COPY failed for table' "${shape}: the failing operation is still named"
  assert_contains "$redacted" 'account' "${shape}: the table name is still named"
done <<'FIXTURES'
integer|multi@example.com|pg_restore: error: COPY failed for table "account": ERROR:  invalid input syntax for type integer: "multi@example.com"
uuid|secret-token-abc123|pg_restore: error: COPY failed for table "account": ERROR:  invalid input syntax for type uuid: "secret-token-abc123"
encoding|0xff|pg_restore: error: COPY failed for table "account": ERROR:  invalid byte sequence for encoding "UTF8": 0xff
varchar|multi@example.com|pg_restore: error: COPY failed for table "account": ERROR:  value too long for type character varying(8): "multi@example.com"
FIXTURES

echo "test: redact_restore_output keeps the failing operation and drops the row content"
# Captured verbatim from pg_restore restoring --data-only over a conflicting
# row: note that DETAIL: and CONTEXT: arrive on their own physical lines, which
# is why the line filter alone already removes them.
restore_stderr=$(printf '%s\n' \
  'pg_restore: connecting to database for restore' \
  'pg_restore: error: COPY failed for table "account": ERROR:  duplicate key value violates unique constraint "account_email_key"' \
  'DETAIL:  Key (email)=(user1@example.com) already exists.' \
  'CONTEXT:  COPY account, line 1' \
  'pg_restore: error: could not read from input file: end of file')
redacted=$(redact_restore_output "${restore_stderr}")
assert_contains "$redacted" 'COPY failed for table' "the failing operation is still named"
assert_contains "$redacted" 'could not read from input file' "every error line is reported, not just the first"
if printf '%s\n' "${redacted}" | grep -qE '(user1@example\.com|account_email_key)'; then
  fail "redacted output still carries row content from the dump"
else
  echo "  PASS: no row value survives redaction"
  _TESTS=$((_TESTS+1))
fi
assert_eq "" "$(printf '%s\n' "${redacted}" | grep -E '(DETAIL|CONTEXT):')" "no DETAIL/CONTEXT line survives"
assert_eq "" "$(printf '%s\n' "${redacted}" | grep -F 'connecting to database')" "non-error chatter is dropped"

echo "test: redact_restore_output keeps the archive-level diagnostics whole"
# Redaction that eats the whole line would be safe and useless. These are the
# allow-list, and they are the operator's entire diagnosis when the archive
# itself is the problem — the drill's acceptance criteria require a failure to
# name which step failed. Asserted on the EXACT output, so a rule that kept them
# by accident (a stray wildcard in the allow-list, or a body-parsing heuristic
# that happened to stop in the right place) is not the same as one that kept
# them on purpose.
#
# Each fixture is a one-line batch, which is what a genuine archive-level
# failure looks like: pg_restore stops before it reads any table's data, so the
# diagnostic is the only error it emits. Being alone in the batch is also what
# qualifies it for the exemption — see the forgery tests below for the other
# side of it.
while IFS='|' read -r shape line; do
  [[ -z "${shape}" ]] && continue
  assert_eq "        ${line}" "$(redact_restore_output "${line}")" \
    "${shape}: the archive-level diagnostic survives byte-for-byte"
done <<'FIXTURES'
truncated|pg_restore: error: could not read from input file: end of file
bad header|pg_restore: error: did not find magic string in file header
not an archive|pg_restore: error: input file does not appear to be a valid archive (too short?)
FIXTURES

echo "test: redact_restore_output redacts an unrecognised shape rather than passing it through"
# The fail-closed default, and the reason the allow-list above is an allow-list.
# A pg_restore message this script has never seen — a future release's wording, a
# patched build's, a shape no capture covered — must lose its body, not keep it
# on the strength of not matching anything.
assert_eq '        pg_restore: error: some unrecognised operation: [redacted]' \
  "$(redact_restore_output 'pg_restore: error: some unrecognised operation: fatality at "person@example.com"')" \
  "an unknown message with a colon keeps only the operation"
assert_eq '        pg_restore: error: [redacted]' \
  "$(redact_restore_output 'pg_restore: error: an unknown colonless message naming person@example.com')" \
  "an unknown message with no colon is redacted whole"
# The two above both happen to MATCH a substitution, which is why neither of
# them caught the hole these two cover: a line matching NEITHER rule. Both rules
# were anchored, one needing a space after `error:` and the other needing a
# colonless body, so a line with a non-space after the prefix and a colon later
# on matched nothing and was emitted verbatim — while the line filter, anchored
# at `^pg_restore: error:` with no trailing space, let it through. Real
# pg_restore always writes `error: ` with a space; these shapes come from a row
# value, through the newline injection the next two tests exercise.
assert_eq '        pg_restore: error: [redacted]' \
  "$(redact_restore_output 'pg_restore: error:COPY failed: leak@example.com')" \
  "a line with no space after the prefix loses its body, prefix shape included"
assert_eq '        pg_restore: error: [redacted]' \
  "$(redact_restore_output "$(printf 'pg_restore: error:\tCOPY failed: leak@example.com')")" \
  "a line with a tab after the prefix loses its body too"

echo "test: redact_restore_output redacts an injected line that carries the prefix itself"
# PostgreSQL does not escape an embedded newline when it quotes a row value back
# into an error message, and pg_restore does not re-prefix the continuation
# lines, so a stored value containing newlines injects physical lines of the
# attacker's choosing — including lines wearing the `pg_restore: error:` prefix,
# which the line filter therefore keeps. The existing multi-line test covers a
# continuation line that does NOT carry the prefix (and is dropped for free);
# this covers the one that does and must be redacted like any other line.
prefix_injection=$(printf '%s\n' \
  'pg_restore: error: COPY failed for table "account": ERROR:  invalid input syntax for type integer: "x' \
  'pg_restore: error: leak@example.com owns this line' \
  'tail"')
assert_eq "$(printf '%s\n' \
  '        pg_restore: error: COPY failed for table "account": [redacted]' \
  '        pg_restore: error: [redacted]')" \
  "$(redact_restore_output "${prefix_injection}")" \
  "the injected line is redacted and the unprefixed fragment is dropped"

echo "test: an injected line cannot forge an archive-level diagnostic"
# Verified live: inserting a row value of 'x\npg_restore: error: could not read
# from input file: end of file\ntail' and forcing a COPY error made pg_restore
# print that literal on a line of its own, where the text-only allow-list
# exempted it byte-for-byte — showing the operator a false "truncated archive"
# diagnosis for what was really a row/type error. The allow-list is now gated on
# the batch: exempt only when the surviving batch is exactly one line, which an
# injected literal never is — it arrives underneath the error line whose message
# carried it.
forged=$(printf '%s\n' \
  'pg_restore: error: COPY failed for table "account": ERROR:  invalid input syntax for type integer: "x' \
  'pg_restore: error: could not read from input file: end of file' \
  'tail"')
assert_eq "$(printf '%s\n' \
  '        pg_restore: error: COPY failed for table "account": [redacted]' \
  '        pg_restore: error: could not read from input file: [redacted]')" \
  "$(redact_restore_output "${forged}")" \
  "the forged diagnostic is redacted, so it no longer reads as the genuine one"
# Two more shapes, kept from when the gate had two halves ("first surviving line"
# AND "no COPY failed for table anywhere") and each needed a payload only it could
# stop. There is one rule now — the batch is one line, or the allow-list is not
# live — so all three payloads exercise it, and they are kept because each is a
# distinct way an injected literal reaches the batch. What they assert is the
# outcome: a forged literal is not exempted.
#
# The failure is not always a COPY: pg_restore says "could not execute query" for
# an index or constraint, and that message quotes a value too. Nothing in this
# batch mentions COPY, which under the old rule was what made the allow-list live.
non_copy_forgery=$(printf '%s\n' \
  'pg_restore: error: could not execute query: ERROR:  invalid input syntax for type integer: "x' \
  'pg_restore: error: did not find magic string in file header' \
  'tail"')
assert_eq "$(printf '%s\n' \
  '        pg_restore: error: could not execute query: [redacted]' \
  '        pg_restore: error: [redacted]')" \
  "$(redact_restore_output "${non_copy_forgery}")" \
  "a literal injected below the first line is not exempted, COPY or no COPY"
# And the literal is not always second: here it IS the first line, which under
# the old rule was what made it eligible. An archive pg_restore could not read is
# not an archive it then failed to COPY out of, whatever order the lines arrived
# in, and either way the batch is two lines.
co_occurring=$(printf '%s\n' \
  'pg_restore: error: could not read from input file: end of file' \
  'pg_restore: error: COPY failed for table "account": ERROR:  nope')
assert_eq "$(printf '%s\n' \
  '        pg_restore: error: could not read from input file: [redacted]' \
  '        pg_restore: error: COPY failed for table "account": [redacted]')" \
  "$(redact_restore_output "${co_occurring}")" \
  "a literal first in a batch that carries a COPY failure is not exempted either"

echo "test: redact_restore_output drops a value that is split across physical lines"
# Round-3 defeat, captured live from postgres:17. The value wraps, so its closing
# quote lands on a physical line the "^pg_restore: error:" filter drops, and the
# quote-pairing rule that used to run here was left an opening quote with no
# partner — it matched nothing and a fragment of a production row reached output
# the header calls safe to paste into an issue. The coarse rule never looks for
# the quote at all, so where the value ends stopped mattering.
multiline_leak=$(printf '%s\n' \
  'pg_restore: error: COPY failed for table "account": erreur: syntaxe invalide pour le type integer : "multi@' \
  'example.com"')
assert_eq '        pg_restore: error: COPY failed for table "account": [redacted]' \
  "$(redact_restore_output "${multiline_leak}")" \
  "the operation and table are named and the orphaned fragment is gone"

echo "test: redact_restore_output drops a value holding a quote, behind a label with no case"
# Round-4 defeat, captured live against a zh_CN.utf8 postgres image. Two rules
# died on this one line. The ALL-CAPS truncation no-oped, because 错误: has no
# case distinction to key on — and LC_ALL=C cannot fix that, since the label is
# the SERVER's, fixed when the postmaster started from the image's baked-in LANG.
# The quote pairing then stopped at the " embedded in the value, because
# PostgreSQL does not escape it, and published the rest.
zh_leak='pg_restore: error: COPY failed for table "account2": 错误:  无效的类型 integer 输入语法: "quote"embed@example.com"'
redacted=$(redact_restore_output "${zh_leak}")
assert_eq '        pg_restore: error: COPY failed for table "account2": [redacted]' "$redacted" \
  "the operation and table are named and nothing of the message body survives"
assert_absent "$redacted" 'embed@example.com' "the value behind the embedded quote does not reach the log"

echo "test: redact_restore_output bounds the length of a single line"
# A pathological single line cannot dump the archive into a cron log. The long
# part is the archive member's own name, which is the part the rule KEEPS — so
# this exercises the byte bound rather than being shortened by redaction first.
long_line="pg_restore: error: COPY failed for table \"$(printf 'x%.0s' $(seq 1 4000))\": ERROR:  nope"
assert_eq "1" "$(redact_restore_output "${long_line}" | wc -l | tr -d ' ')" "the long line stays one line"
line_len=$(redact_restore_output "${long_line}" | sed 's/^        //' | awk '{ print length }')
assert_eq "200" "${line_len}" "a single line is truncated to the 200-byte bound"

echo "test: redact_restore_output caps a flood of error lines"
restore_stderr=$(for i in $(seq 1 60); do echo "pg_restore: error: line ${i}"; done)
redacted=$(redact_restore_output "${restore_stderr}")
assert_eq "20" "$(printf '%s\n' "${redacted}" | grep -c 'pg_restore: error:')" "at most 20 error lines are echoed"

echo "test: redact_restore_output invents no diagnostic when nothing came from pg_restore"
# The empty-batch guard, which the rest of the suite never touched: deleting
# `if [[ -z "${kept}" ]]; then return 0; fi` passed every other assertion here.
# Without it the printf that feeds the pipeline emits one empty line, the
# catch-all substitution matches it, and the function fabricates
# `pg_restore: error: [redacted]` out of a stream pg_restore never wrote.
#
# That is reachable, not theoretical: restore_output is `docker exec ... 2>&1`,
# so a daemon-level failure arrives with no pg_restore line in it at all and the
# drill would blame the dump for what was a Docker problem.
assert_eq "" "$(redact_restore_output 'Error response from daemon: container not running')" \
  "a Docker daemon message is not reissued as a pg_restore error"
assert_eq "" "$(redact_restore_output '')" \
  "an empty restore output produces no output at all"

echo "test: every regex command in the redaction pipeline is locale-pinned"
# Not style. On BSD sed an unpinned substitution given invalid UTF-8 — which a
# corrupt dump can put into this text — aborts with "RE error: illegal byte
# sequence" and passes the line through UNMODIFIED. That is a fail-open in the
# one function whose job is to fail closed. Asserted as an invariant over the
# whole pipeline rather than per-command, so a future stage added here has to
# arrive pinned too; the indent sed was the one command left unpinned and
# survived only because `^` evaluates no character class.
redact_body=$(sed -n '/^redact_restore_output() {/,/^}/p' "${DRILL}")
# Comment lines are dropped first — the function's own header prose names sed
# more than once — and the remainder is split on the pipes so each stage is
# judged on its own text rather than by where a line happens to break.
unpinned=$(printf '%s\n' "${redact_body}" \
  | grep -vE '^[[:space:]]*#' \
  | tr '|' '\n' \
  | grep -E '(^|[[:space:]])(grep|sed|cut)[[:space:]]' \
  | grep -vE 'LC_ALL=C[[:space:]]+(grep|sed|cut)[[:space:]]')
# The extraction ends at the first `}` in the first column, so anything that puts
# one inside this function — an embedded sed block, a brace-expansion — cuts the
# body off above the pipeline and leaves the check above vacuous, which is how it
# first passed against an unpinned indent sed. Folded into the same assertion so a
# truncated extraction reports as a failure rather than a pass. Anchored on the
# presence of the `cut` STAGE, independently of both its byte bound and its
# locale pin, so that the only thing able to fire it is a body that really stops
# early. Pinned to `cut -c 1-200` it would fire on a changed bound, and pinned to
# `LC_ALL=C cut` it would fire on an unpinned cut — in each case reporting a
# truncated extraction that had not happened and sending a maintainer to the
# wrong place. An unpinned cut is the scan's finding above, not this one's.
if ! printf '%s\n' "${redact_body}" | grep -qE '\|[[:space:]]*(LC_ALL=C[[:space:]]+)?cut[[:space:]]'; then
  unpinned="the extracted function body stops before the end of the pipeline"
fi
assert_eq "" "${unpinned}" "no grep/sed/cut in redact_restore_output runs in the host's locale"

echo "test: check_tables_present passes when every required table exists"
present=$(printf '%s\n' 'SequelizeMeta' 'account' 'calendar' 'event' 'media')
check_tables_present "${present}" >/dev/null 2>&1
assert_exit_code "0" "$?" "a complete schema passes"

echo "test: check_tables_present fails and names the missing table"
present=$(printf '%s\n' 'SequelizeMeta' 'account' 'calendar')
err_out=$(check_tables_present "${present}" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "a missing table is a failure"
assert_contains "$err_out" "event" "message names the missing table"

echo "test: check_tables_present fails when SequelizeMeta is absent"
present=$(printf '%s\n' 'account' 'calendar' 'event')
err_out=$(check_tables_present "${present}" 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "a dump without SequelizeMeta is a failure"
assert_contains "$err_out" "SequelizeMeta" "message names SequelizeMeta"

echo "test: backup_mount_spec defaults to the named compose volume, read-only"
out=$(BACKUP_DIR="" BACKUP_VOLUME="pavillion-backups" backup_mount_spec)
assert_eq "pavillion-backups:/backup:ro" "$out" "named volume mounted read-only"

echo "test: backup_mount_spec honours an explicit host directory"
host_dir="${WORK}/backups"
mkdir -p "${host_dir}"
out=$(BACKUP_DIR="${host_dir}" backup_mount_spec)
assert_eq "${host_dir}:/backup:ro" "$out" "host directory mounted read-only"

echo "test: backup_mount_spec fails when the host directory does not exist"
err_out=$(BACKUP_DIR="${host_dir}/nope" backup_mount_spec 2>&1; echo "EXIT:$?")
err_code="${err_out##*EXIT:}"
assert_exit_code "1" "$err_code" "a missing backup directory is a failure"
assert_contains "$err_out" "not found" "message names the unreadable directory"

echo "test: backup_mount_spec rejects a relative host directory"
err_out=$(BACKUP_DIR="relative/backups" backup_mount_spec 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${err_out##*EXIT:}" "a relative path is a failure, not an opaque Docker mount error"
assert_contains "$err_out" "absolute path" "message says the path must be absolute"

echo "test: backup_mount_spec rejects a volume name that is really a path"
err_out=$(BACKUP_DIR="" BACKUP_VOLUME="/opt/pavillion/backups" backup_mount_spec 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${err_out##*EXIT:}" "an absolute path as a volume name is a failure"
assert_contains "$err_out" "volume name" "message says a volume name was expected"

echo "test: backup_mount_spec rejects a volume name carrying mount options"
err_out=$(BACKUP_DIR="" BACKUP_VOLUME="pavillion-backups:/backup:rw" backup_mount_spec 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${err_out##*EXIT:}" "a colon in the volume name is a failure"

echo "test: backup_mount_spec rejects an empty backup source"
err_out=$(BACKUP_DIR="" BACKUP_VOLUME="" backup_mount_spec 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${err_out##*EXIT:}" "no volume and no directory is a failure"

echo "test: cleanup_drill is idempotent"
CONTAINER_NAME=""
_CLEANED_UP=0
cleanup_drill >/dev/null 2>&1
first=$?
cleanup_drill >/dev/null 2>&1
second=$?
assert_exit_code "0" "$first" "first cleanup succeeds with nothing to remove"
assert_exit_code "0" "$second" "second cleanup is a no-op, not an error"

# The two tests below shadow `docker` with a shell function so the cleanup path
# can be exercised without a daemon. Both restore the real command afterwards.
echo "test: cleanup_drill says nothing when the container is really gone"
docker() { return 0; }
CONTAINER_NAME="pavillion-restore-drill-fake"
_CLEANED_UP=0
out=$(cleanup_drill 2>&1)
assert_eq "" "$out" "a successful removal is silent"
unset -f docker

echo "test: cleanup_drill warns, and names the container, when removal fails"
# The old form discarded every failure mode, so a surviving container — a live
# postgres holding a full copy of the production database — was invisible and
# the drill still printed RESTORE DRILL PASSED.
#
# The stub COUNTS its rm invocations rather than only failing them. With a stub
# that merely returns 1, deleting the retry block entirely still passed this
# test: nothing observed how many times rm was called. The counter is a file
# because cleanup_drill is called inside a command substitution, so a shell
# variable incremented by the stub would die with the subshell.
RM_LOG="${WORK}/docker-rm-calls"
: > "${RM_LOG}"
docker() {
  case "$1" in
    rm) echo "rm" >> "${RM_LOG}"; return 1 ;;
    ps) echo "deadbeefcafe" ;;
  esac
  return 0
}
sleep() { :; }
CONTAINER_NAME="pavillion-restore-drill-fake"
_CLEANED_UP=0
_TEARDOWN_LEAKED=0
warn_out=$(cleanup_drill 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${warn_out##*EXIT:}" "cleanup still succeeds — it must never be what fails a drill"
assert_contains "$warn_out" "WARNING" "a surviving container is reported"
assert_contains "$warn_out" "pavillion-restore-drill-fake" "the warning names the surviving container"
assert_contains "$warn_out" "docker rm -fv" "the warning names the manual removal command"
assert_eq "2" "$(wc -l < "${RM_LOG}" | tr -d ' ')" \
  "removal is retried once — a container that appears late is still removed"

echo "test: a drill that passes but leaks its container does not exit 0"
# An exit-code-driven monitor must not read a plain success while a postgres
# container still holds a full unencrypted copy of production. The drill verdict
# stays PASSED (teardown failure is not a backup failure) and the status becomes
# 3, which the header documents.
#
# on_exit calls exit, so it runs in a nested subshell — otherwise it would take
# the capturing command substitution with it and the EXIT: marker would never
# be appended.
_CLEANED_UP=0
_TEARDOWN_LEAKED=0
leak_out=$( ( (exit 0); on_exit ) 2>&1; echo "EXIT:$?")
assert_exit_code "3" "${leak_out##*EXIT:}" "a leaked container turns a passing drill into exit 3"
assert_contains "$leak_out" "PASSED" "the drill verdict is still reported as a pass"
assert_contains "$leak_out" "Exiting 3" "the message says which code is being used and why"
assert_contains "$(cat "${DRILL}")" "#   3  every check passed, but the scratch container could not be removed" \
  "exit code 3 is documented in the header's exit-code list"

echo "test: a clean teardown leaves the drill's own exit status alone"
unset -f docker
docker() { return 0; }
_CLEANED_UP=0
_TEARDOWN_LEAKED=0
clean_out=$( ( (exit 0); on_exit ) >/dev/null 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${clean_out##*EXIT:}" "a passing drill with a clean teardown still exits 0"
_CLEANED_UP=0
_TEARDOWN_LEAKED=0
fail_out=$( ( (exit 1); on_exit ) >/dev/null 2>&1; echo "EXIT:$?")
assert_exit_code "1" "${fail_out##*EXIT:}" "a failing drill still exits 1"
unset -f docker
unset -f sleep
CONTAINER_NAME=""

# --- Recording the drill outcome ---------------------------------------------
#
# The recording is one INSERT into the live database — the drill's only write to
# it — made through the worker container's CLI once the drill is over. Every
# property that makes that acceptable is a property of the script's text, so the
# assertions are source-level like the docker-run ones above, and each was shown
# to fail against a mutated script before being kept.

# Every extraction in this section reads LOGICAL commands, not physical lines.
# A physical-line grep is evadable by the cheapest edit in shell: a backslash
# continuation. Against
#
#     record_drill_result "${backup}" fail \
#       "$(redact_restore_output "${restore_output}")"
#
# a line-based `grep record_drill_result` captures only the first physical line,
# so every argument assertion below reads a truncated call and passes while the
# redactor's output is being written into the stored column. So the file is
# flattened once here — each continued line joined to its successor — and the
# assertions read the result. A call split over five lines is then the same text
# to this suite as a call written on one.
drill_logical=$(awk '
  {
    line = $0
    while (line ~ /\\$/) {
      if ((getline nextline) <= 0) { break }
      sub(/\\$/, "", line)
      line = line nextline
    }
    print line
  }
' "${DRILL}")

record_body=$(printf '%s\n' "${drill_logical}" | sed -n '/^record_drill_result() {/,/^}/p')
# Deny-list assertions run against the CODE only. The function's comments explain
# what it must not do — "scripts/backup.sh uses docker exec -it, this must not" —
# and a deny-list that reads them fails on the explanation rather than the
# behaviour, which is the same trap the docker-run block above documents.
record_code=$(printf '%s\n' "${record_body}" | sed '/^[[:space:]]*#/d')
main_body=$(printf '%s\n' "${drill_logical}" | sed -n '/^main() {/,/^}/p')
on_exit_body=$(printf '%s\n' "${drill_logical}" | sed -n '/^on_exit() {/,/^}/p')
# The call sites, not the definition: the definition line has no space after the
# function name.
record_calls=$(printf '%s\n' "${drill_logical}" | grep -E '^[[:space:]]*record_drill_result ')

echo "test: the recording goes to the worker container, not the scratch container"
assert_contains "$record_code" 'docker exec "${WORKER_CONTAINER}"' \
  "the recording execs against the worker container"
assert_contains "$(cat "${DRILL}")" 'WORKER_CONTAINER="${PAVILLION_CONTAINER:-pavillion-worker}"' \
  "the worker container name reuses the PAVILLION_CONTAINER variable scripts/backup.sh documents"
# drill_exec targets the --network none scratch container, which holds no
# Pavillion code and cannot reach the database. Reusing it here would be a silent
# no-op dressed as a recording.
assert_absent "$record_code" 'drill_exec' "the recording does not go through drill_exec"
assert_absent "$record_code" 'CONTAINER_NAME' "the recording does not target the scratch container"
# The drill is documented as a cron job and has no tty, where -it fails outright.
assert_absent "$record_code" 'docker exec -it' "the recording does not ask for a tty"
assert_contains "$(cat "${DRILL}")" '#   PAVILLION_CONTAINER' \
  "PAVILLION_CONTAINER is documented in the header --help renders"

echo "test: a failed recording cannot change the drill's verdict or exit code"
# The documented exit contract is 0/1/3/130 and operators' cron monitors consume
# it. A `return 1` anywhere in here would turn an unreachable worker container into
# a failed backup.
assert_absent "$record_code" 'return 1' "the recording path never returns a failure"
assert_eq "2" "$(printf '%s\n' "${record_code}" | grep -c 'return 0')" \
  "both recording bail-outs return success (container absent, and exec failed)"
# Counted, not merely present: there are two ways the recording can fail to
# happen (no worker container, and an exec that errored) and a silent one is
# indistinguishable from a recorded drill until the staleness signal fires weeks
# later.
assert_eq "2" "$(printf '%s\n' "${record_code}" | grep -c 'err "WARNING')" \
  "both ways of not recording are reported on stderr"

echo "test: the recording happens at main()'s terminal points, never in the EXIT trap"
# The trap fires for --help and for prerequisite failures where no backup was
# ever selected, and it runs after teardown — which would make a recorded pass
# contingent on a successful docker rm.
assert_absent "$on_exit_body" 'record_drill_result' "the EXIT trap does not record"
assert_absent "$(sed -n '/^on_signal() {/,/^}/p' "${DRILL}")" 'record_drill_result' \
  "an interrupted drill records nothing"
assert_absent "$(sed -n '/^cleanup_drill() {/,/^}/p' "${DRILL}")" 'record_drill_result' \
  "teardown does not record"
assert_eq "3" "$(printf '%s\n' "${main_body}" | grep -c '^[[:space:]]*record_drill_result ')" \
  "main() records at exactly its three completed-drill outcomes (pass, failed checks, failed restore)"
assert_eq "3" "$(printf '%s\n' "${record_calls}" | wc -l | tr -d ' ')" \
  "there are no recording call sites outside main()"
assert_eq "1" "$(printf '%s\n' "${record_calls}" | grep -cE ' pass( |$)')" \
  "exactly one outcome is recorded as a pass"
assert_eq "2" "$(printf '%s\n' "${record_calls}" | grep -c ' fail ')" \
  "both failure outcomes are recorded as failures"

echo "test: no detail argument can carry anything derived from the dump"
# redact_restore_output documents a residue — on a line injected by a row value
# the text before the first colon is attacker-chosen — so no part of pg_restore's
# output may reach a stored column, redacted or not.
assert_absent "$record_calls" 'restore_output' "no recorded detail comes from pg_restore's output"
assert_absent "$record_calls" 'redact' "no recorded detail comes from the redactor"
# Set subtraction rather than a deny-list: strip the three expansions that are
# allowed — the resolved backup filename, the script's own fixed check names in
# failures[@], and pass_detail, which is built only from the fixed names in
# skipped[@] (asserted below) — and nothing expandable may remain. Any other
# interpolation, including one nobody thought to forbid, leaves a $ behind and
# fails here.
record_calls_literal=$(printf '%s\n' "${record_calls}" \
  | sed 's/\${backup}//g; s/\${failures\[\*\]}//g; s/\${pass_detail}//g')
assert_absent "$record_calls_literal" '$' \
  "every recorded detail is a fixed literal of this script's own"
# The $ gate keys on a literal dollar sign, and bash has a second substitution
# syntax that carries none: `cmd` is command substitution too. A detail argument
# written as "`redact_restore_output "${restore_output}"`" leaves no $ behind
# once the two allowed expansions are stripped, so the gate above would pass it.
# Backticks appear nowhere in this script, so forbidding them outright here costs
# nothing and closes the older spelling of the same hazard.
assert_absent "$record_calls_literal" '`' \
  "no recorded detail uses backtick command substitution either"

echo "test: the allowed expansions in a recorded detail hold only this script's fixed check names"
# The set subtraction above trusts failures[@] and pass_detail. That trust holds
# only while every append to failures and skipped is a quoted literal and
# pass_detail is built from skipped alone, so each of those is pinned here: an
# append of anything expandable, or a second way of setting pass_detail, fails.
array_appends=$(printf '%s\n' "${main_body}" | grep -E '(failures|skipped)\+=')
assert_eq "0" "$(printf '%s\n' "${array_appends}" | grep -cvE '(failures|skipped)\+=\("[a-z -]+"\)')" \
  "every append to failures and skipped is a fixed lowercase literal"
assert_eq "$(printf '%s\n' 'pass_detail=""' 'pass_detail=$(skipped_detail "${skipped[@]}")')" \
  "$(printf '%s\n' "${main_body}" | grep -oE 'pass_detail=[^ ;]*( "\$\{skipped\[@\]\}"\))?')" \
  "pass_detail is set only empty or from skipped_detail over skipped[@]"

# --- Recording, exercised rather than read -----------------------------------
#
# Everything above this point reads record_drill_result's TEXT, and text cannot
# see a polarity change. Two mutants — each of them exactly what a dropped `!`
# produces in a refactor — survived the whole source-level set:
#
#   if docker exec "${WORKER_CONTAINER}" ... ; then   (warns on success)
#   if docker ps ... | grep -q ... ; then          (skips when the container IS there)
#
# Both invert the property the recording exists for: record when the container is
# running, warn and carry on when the write did not happen. So the function is
# called here, with `docker` shadowed the way the drill_exec and cleanup_drill
# probes above shadow it, and judged on what it does — the argv it hands Docker,
# what reaches stderr, and the status it returns.
EXEC_LOG="${WORK}/docker-exec-argv"
DOCKER_WORKER_PRESENT=1
DOCKER_EXEC_STATUS=0
docker() {
  case "$1" in
    ps)
      # The existence probe: `docker ps --format '{{.Names}}'`.
      if (( DOCKER_WORKER_PRESENT == 1 )); then printf '%s\n' "${WORKER_CONTAINER}"; fi
      return 0
      ;;
    exec)
      # Logged to a file, not to stdout: the real call is `>/dev/null 2>&1` and
      # runs inside a command substitution, so neither stream survives to be
      # asserted on. One element per line, so a re-split or re-joined argument
      # is visible rather than flattened back into the string it came from.
      shift
      local a
      for a in "$@"; do printf '[%s]\n' "$a" >> "${EXEC_LOG}"; done
      return "${DOCKER_EXEC_STATUS}"
      ;;
  esac
  return 0
}
WORKER_CONTAINER="pavillion-worker-probe"

echo "test: record_drill_result skips the recording, and says so, when the worker container is absent"
# The laptop case the function documents: PAVILLION_BACKUP_DIR pointed at dumps
# on a host where the stack is not up. Nothing may be exec'd, and the operator
# must be told the drill went unrecorded — a silent skip is indistinguishable
# from a recorded drill until the staleness signal fires weeks later.
DOCKER_WORKER_PRESENT=0
: > "${EXEC_LOG}"
absent_out=$(record_drill_result "pavillion_20260315_020000_scheduled.dump" pass 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${absent_out##*EXIT:}" "an absent worker container is not a failed drill"
assert_contains "$absent_out" "WARNING: the worker container pavillion-worker-probe is not running" \
  "the skipped recording is reported and names the container it looked for"
assert_contains "$absent_out" "PAVILLION_CONTAINER" "the warning names the variable that fixes it"
assert_eq "" "$(cat "${EXEC_LOG}")" "nothing is exec'd when the worker container is absent"

echo "test: record_drill_result records through the worker container's CLI when it is running"
DOCKER_WORKER_PRESENT=1
DOCKER_EXEC_STATUS=0
: > "${EXEC_LOG}"
ok_out=$(record_drill_result "pavillion_20260315_020000_scheduled.dump" pass 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${ok_out##*EXIT:}" "a recorded drill returns success"
assert_absent "$ok_out" "WARNING" "a recording that worked says nothing"
assert_eq "$(printf '%s\n' '[pavillion-worker-probe]' '[node]' '[/app/bin/pavillion]' '[backup]' \
  '[record-drill]' '[--file]' '[pavillion_20260315_020000_scheduled.dump]' '[--result]' '[pass]')" \
  "$(cat "${EXEC_LOG}")" \
  "the exec targets the worker container and runs the CLI's record-drill, one element per argument"

echo "test: a failure detail reaches the CLI as a single argv element"
: > "${EXEC_LOG}"
detail_out=$(record_drill_result "pavillion_20260315_020000_scheduled.dump" fail \
  "failed checks: schema present core tables non-empty" 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${detail_out##*EXIT:}" "recording a failed drill also returns success"
assert_contains "$(cat "${EXEC_LOG}")" \
  "$(printf '%s\n' '[--result]' '[fail]' '[--detail]' '[failed checks: schema present core tables non-empty]')" \
  "the detail is one argv element, its spaces intact and unexpanded"

echo "test: a recording that fails warns and still leaves the drill's verdict alone"
# The documented exit contract is 0/1/3/130 and operators' cron monitors consume
# it, so an exec that errored must not become a fifth outcome. It must also not
# be silent: a drill that stops being recorded is only visible later, as the
# last-successful-drill value going stale.
DOCKER_EXEC_STATUS=1
: > "${EXEC_LOG}"
failed_rec=$(record_drill_result "pavillion_20260315_020000_scheduled.dump" pass 2>&1; echo "EXIT:$?")
assert_exit_code "0" "${failed_rec##*EXIT:}" "a failed recording never becomes a failed drill"
assert_contains "$failed_rec" "WARNING: could not record this drill's outcome" \
  "the failed write is reported on stderr"
assert_contains "$failed_rec" "The verdict above stands" \
  "the operator is told the verdict is unaffected"
unset -f docker
WORKER_CONTAINER="pavillion-worker"

report_results
