#!/usr/bin/env bash
#
# Pavillion Backup Restore Drill
#
# Proves that a backup can actually be restored. The drill restores the most
# recent database dump into a throwaway Postgres container, checks that the
# restored database looks like a real Pavillion instance, prints row counts,
# and destroys the container. It never writes to the backup directory.
#
# The restore and every check run inside a --network none container that cannot
# reach the live database at all. The one and only thing the drill writes to the
# live database is a single row recording that the drill happened and what it
# concluded, appended after all of that is over, through the app's own CLI. A
# drill nobody can date is operationally a drill that did not happen; see
# record_drill_result below for why that one append is not a licence for others.
#
# Usage:
#   ./scripts/restore-drill.sh [backup-filename]
#   ./scripts/restore-drill.sh --help
#
# Arguments:
#   backup-filename   Optional. A bare filename inside the backup volume
#                     (for example pavillion_20260315_020000_scheduled.dump).
#                     Defaults to the newest .dump file present.
#
# Environment:
#   PAVILLION_BACKUP_VOLUME   Docker volume holding the backups.
#                             Default: pavillion-backups
#   PAVILLION_BACKUP_DIR      Host directory holding the backups. When set it
#                             replaces the volume. Useful for drilling a dump
#                             that lives outside the compose deployment.
#   PAVILLION_DRILL_IMAGE     Postgres image for the scratch database. Must
#                             match the deployed db service. Default: postgres:17
#   PAVILLION_DRILL_TIMEOUT   Seconds to wait for the scratch database to accept
#                             connections. Default: 90. Capped at 3600: the
#                             container is holding a full unencrypted copy of
#                             production for the whole wait, so an unbounded
#                             timeout is a longer exposure rather than a
#                             kindness. A larger value is rejected, not clamped.
#   PAVILLION_MIGRATIONS_DIR  Directory holding the migration files the dump is
#                             compared against. Default: <repo>/migrations
#   PAVILLION_CONTAINER       The running Pavillion worker container, used only to
#                             record the drill's outcome once the drill is over.
#                             Default: pavillion-worker. Same variable name
#                             scripts/backup.sh already documents. If the
#                             container is not running the outcome is not
#                             recorded and the drill's verdict is unaffected.
#   PAVILLION_DRILL_MAX_DUMP_AGE_DAYS
#                             The drilled dump may be at most this many days
#                             old, read from the time in its filename. Default:
#                             3, which tolerates one or two missed nightly
#                             backups. 0 skips the check; set it to 0 to drill a
#                             dump whose filename is not BackupService's
#                             pavillion_YYYYMMDD_HHMMSS_<type>.dump. At most
#                             3650; a larger value is rejected, not clamped.
#   PAVILLION_DRILL_MAX_EVENT_AGE_DAYS
#                             The newest event in the dump may have been created
#                             at most this many days before the dump was taken,
#                             read from the time in its filename. Default: 365,
#                             wide enough for a quiet instance. 0 skips the
#                             check; like the dump-age window, set it to 0 to
#                             drill a dump whose filename is not BackupService's.
#                             At most 3650; a larger value is rejected, not
#                             clamped.
#
# Skipped checks: a window of 0 prints SKIP for its check instead of PASS, and a
# passing drill with skipped checks is recorded with the detail
# "skipped: <check names>", so a pass with a check switched off is never
# recorded as an unqualified one.
#
# Examples:
#   ./scripts/restore-drill.sh
#   ./scripts/restore-drill.sh pavillion_20260315_020000_scheduled.dump
#   PAVILLION_BACKUP_DIR=/tmp/dumps ./scripts/restore-drill.sh
#
# Exit codes:
#   0  every check passed and the scratch container was torn down
#   1  a check failed, a prerequisite was missing, or another drill holds the
#      lock; the reason is on stderr
#   3  every check passed, but the scratch container could not be removed. The
#      backup is fine; the host is not. A container holding a full unencrypted
#      copy of the production database is still running and needs removing by
#      hand — the WARNING on stderr names it. Split out from 0 so a monitor
#      watching exit codes cannot read this as an unqualified pass.
#   130  interrupted (SIGINT/SIGTERM); teardown is attempted first, and a leak
#        is reported on stderr. There is no 3-style split here: an interrupted
#        run exits 130 whether or not the container survived, so a monitor
#        watching exit codes must read the stderr to learn which it was.
#
# Safety properties, all of them mechanically visible in the docker run below:
#   - The scratch container runs with --network none, so it cannot reach the
#     compose project network or the live db service even by accident.
#   - The backup source is mounted at /backup with an explicit :ro suffix, so
#     the drill cannot modify or delete a backup.
#   - pg_restore executes the archive's SQL as the scratch superuser, and the
#     archive may come from outside this deployment, so the container is
#     additionally capped with --cap-drop ALL (re-adding only the three
#     capabilities the postgres entrypoint needs), --security-opt
#     no-new-privileges, --pids-limit and --memory. A hostile archive gets no
#     network, a read-only view of the backups, and a bounded, disposable
#     container stripped of every capability it does not need.
#   - The container is created with --rm and torn down, together with its
#     anonymous PGDATA volume, by an EXIT/INT/TERM trap installed before it is
#     created, so an interrupted run leaves nothing behind.
#   - pg_restore is never given -c. The target is a virgin scratch database,
#     so there is nothing to drop.
#   - The scratch superuser password is generated per run, passed to Docker by
#     variable name so it never appears on a command line or in the shell
#     history, and never echoed. Verification connects over the container's
#     unix socket, which needs no password at all.
#
# Unattended runs. The drill is meant to run on a schedule, so it also:
#   - Takes an exclusive, non-blocking lock before anything else, on
#     /run/lock/pavillion-restore-drill.lock, or /var/lock/ where /run/lock is
#     absent. A second drill started while one is running exits 1 with "another
#     restore drill is running" rather than waiting. The lock needs flock from
#     util-linux; without it the drill exits 1 rather than run unlocked. A lock
#     path that is a symlink is refused, not opened.
#   - Labels its scratch container pavillion.restore-drill=1, and before
#     starting it removes (docker rm -fv) every container carrying that label
#     whose name starts with pavillion-restore-drill- — scratch containers an
#     earlier drill left behind after a reboot, a SIGKILL or an exit 3 — naming
#     each one it removes. The lock is what makes this safe: no other drill can
#     be running, so nothing it matches is live.
#
# Not covered: media. Pavillion's backup system runs pg_dump only and produces
# no media archive, so a passing drill says nothing about whether media is
# backed up. Media backup is an operator-owned volume snapshot documented
# separately.
#

# Strict mode applies only when this file is executed. bin/test/restore_drill_test.sh
# sources it to call the pure functions directly, and must not inherit -e.
__DRILL_EXECUTED=0
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  __DRILL_EXECUTED=1
  set -euo pipefail
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

BACKUP_VOLUME="${PAVILLION_BACKUP_VOLUME:-pavillion-backups}"
BACKUP_DIR="${PAVILLION_BACKUP_DIR:-}"
DRILL_IMAGE="${PAVILLION_DRILL_IMAGE:-postgres:17}"
DRILL_TIMEOUT="${PAVILLION_DRILL_TIMEOUT:-90}"
MIGRATIONS_DIR="${PAVILLION_MIGRATIONS_DIR:-${REPO_ROOT}/migrations}"
# The running Pavillion worker container, used only by record_drill_result. Same
# variable name scripts/backup.sh documents, rather than a second one meaning
# the same thing. Not to be confused with CONTAINER_NAME below, which is the
# throwaway scratch database.
WORKER_CONTAINER="${PAVILLION_CONTAINER:-pavillion-worker}"
# How many days old the drilled dump may be. 0 skips the dump-fresh check.
MAX_DUMP_AGE_DAYS="${PAVILLION_DRILL_MAX_DUMP_AGE_DAYS:-3}"
# How many days before the dump the newest event may have been created. 0 skips
# the recent-events check.
MAX_EVENT_AGE_DAYS="${PAVILLION_DRILL_MAX_EVENT_AGE_DAYS:-365}"

# Upper bound on PAVILLION_DRILL_TIMEOUT. An hour is far longer than any real
# postgres start-up and short enough that a mistyped value cannot leave a
# container holding a copy of production alive overnight.
DRILL_TIMEOUT_MAX=3600

# Upper bound on every day-window setting. Ten years is past any window that
# still means something; the cap exists so the value has a known size before it
# reaches arithmetic, not to second-guess the operator.
DRILL_DAY_WINDOW_MAX=3650

# The filename BackupService writes (generateFilename in
# src/server/housekeeping/service/backup.ts): pavillion_YYYYMMDD_HHMMSS_<type>.dump.
# backup.test.ts asserts a generated name matches this, so the two cannot drift
# apart silently.
DUMP_FILENAME_PATTERN='^pavillion_([0-9]{8})_([0-9]{6})_[a-z]+\.dump$'

# The scratch database name. Deliberately not the production database name, so
# a mistyped connection string cannot resolve to anything real.
SCRATCH_DB="restore_drill"

# Tables whose emptiness in a live instance's backup means the dump is not
# what the operator thinks it is.
CORE_TABLES=(account calendar event)

# Every scratch container is created with this label and named with this
# prefix. The leaked-container sweep removes only containers carrying both, so
# neither alone can make it touch a container the drill did not create.
DRILL_CONTAINER_LABEL="pavillion.restore-drill=1"
DRILL_CONTAINER_PREFIX="pavillion-restore-drill-"

# The lock file's name, inside /run/lock or, where that is absent, /var/lock.
DRILL_LOCK_NAME="pavillion-restore-drill.lock"

CONTAINER_NAME=""
_CLEANED_UP=0
# Set when cleanup finished with the container still present. Read by on_exit,
# which turns it into exit code 3 so a passing drill that leaked a container is
# not reported to a monitor as an unqualified success.
_TEARDOWN_LEAKED=0

err() {
  echo "$@" >&2
}

# Prints the header comment block: it is this script's only documentation, so
# --help renders it rather than restating it out of sync.
usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^#[[:space:]]?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

# Removes the drill container. Safe to call repeatedly and safe to call before
# the container exists, so a double signal cannot turn cleanup into an error.
cleanup_drill() {
  if (( _CLEANED_UP == 1 )); then
    return 0
  fi
  _CLEANED_UP=1
  if [[ -z "${CONTAINER_NAME}" ]]; then
    return 0
  fi

  # -v is load-bearing: the postgres image declares a VOLUME at PGDATA, so
  # every run creates an anonymous volume. Without -v the container goes but
  # the volume stays behind, one per drill.
  docker rm --force --volumes "${CONTAINER_NAME}" >/dev/null 2>&1 || true

  # A signal delivered between `docker run` returning and the daemon finishing
  # create+start can let the rm above fire before the container is registered,
  # in which case it removes nothing and the container appears a moment later.
  # Retry once before deciding the removal really failed.
  if [[ -n "$(drill_container_ids)" ]]; then
    sleep 2
    docker rm --force --volumes "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  fi

  # The exit status of `docker rm` is deliberately ignored — cleanup must never
  # be the thing that fails a drill — but a surviving container is not silent:
  # it is a running postgres holding a full unencrypted copy of the production
  # database, so the operator is told how to remove it by hand.
  if [[ -n "$(drill_container_ids)" ]]; then
    _TEARDOWN_LEAKED=1
    err ""
    err "WARNING: the drill container ${CONTAINER_NAME} could not be removed."
    err "         It still holds a full copy of the restored database. Remove it with:"
    err "           docker rm -fv ${CONTAINER_NAME}"
  fi
  return 0
}

# The EXIT trap. Tears the container down, then decides what the exit status
# should say about a teardown that did not work.
#
# A failed teardown is not a failed backup, so it does not turn a passing drill
# into exit 1 and does not retract the PASSED verdict on stdout. But it must not
# be reported as a plain 0 either: the drill is documented as a cron job, and an
# exit-code-driven monitor seeing 0 would record an unqualified success while a
# postgres container still holds a full unencrypted copy of production. So the
# leak gets its own code, and stdout's verdict is qualified on the way out.
on_exit() {
  local status=$?
  cleanup_drill
  if (( _TEARDOWN_LEAKED == 1 && status == 0 )); then
    err ""
    err "The drill itself PASSED — the backup restores. Exiting 3 rather than 0"
    err "because the scratch container above outlived the drill and still needs"
    err "removing by hand."
    exit 3
  fi
  exit "${status}"
}

# Reports the drill container's id if the daemon still knows about it. Anchored
# so a container whose name merely contains this one's cannot mask a leak.
drill_container_ids() {
  docker ps -aq --filter "name=^${CONTAINER_NAME}$" 2>/dev/null || true
}

on_signal() {
  err ""
  err "Interrupted. Removing the drill container."
  cleanup_drill
  exit 130
}

# Prints the lock file path: inside the run-lock directory when it exists,
# otherwise inside the var-lock one. The directories are arguments so the choice
# is testable; main passes /run/lock and /var/lock.
drill_lock_path() {
  local run_lock_dir="$1" var_lock_dir="$2"
  if [[ -d "${run_lock_dir}" ]]; then
    echo "${run_lock_dir}/${DRILL_LOCK_NAME}"
  else
    echo "${var_lock_dir}/${DRILL_LOCK_NAME}"
  fi
}

# Takes the exclusive drill lock for the rest of the process's life, or fails.
#
# The drill is scheduled, so two runs can overlap — a slow restore still going
# when the next one fires, or an operator's manual run landing on a scheduled
# one. Overlapping drills hold two full copies of production at once, and the
# second's leaked-container sweep would remove the first's live container. So a
# second drill refuses to start rather than queueing: -n, never a blocking wait.
#
# Fails closed when flock is missing. A drill that ran unlocked would make the
# sweep unsafe, and the host that lacks flock (macOS, a minimal image) is not the
# drill's target, so the cost is a stated error on a host that was never going
# to run it on a schedule.
#
# A lock path that is a symlink is refused before it is opened, because opening
# follows the link and would create or open a file of whoever planted it. Any
# other path that exists but is not a regular file is refused too: opening a
# FIFO blocks until something opens its other end, which would hang a scheduled
# drill without a word, and a directory or device is no lock file.
#
# These checks are made before the open, not by it, so a symlink or FIFO planted
# between the check and the open is still followed or waited on — run as root,
# that can create a file anywhere the link points. Linux's fs.protected_symlinks
# and fs.protected_fifos close that window in a sticky world-writable directory
# like /run/lock; the checks here do not.
#
# The file is created only when absent, then opened read-only, which flock
# accepts. Under fs.protected_regular even root cannot open for writing a file
# another user created in sticky /run/lock, so an open-for-append would let one
# manual run by a docker-group user break every later scheduled root run.
#
# fd 9 rather than an allocated descriptor: `exec {fd}>` needs bash 4.1, and the
# shell tests run on macOS's bash 3.2. The lock is released when the process
# exits, however it exits, so no trap is needed to drop it.
acquire_drill_lock() {
  local lockfile="$1"
  if ! command -v flock >/dev/null 2>&1; then
    err "Error: flock is not on PATH. The drill takes an exclusive lock so two drills"
    err "       never overlap, and will not run without one. Install util-linux."
    return 1
  fi
  if [[ -L "${lockfile}" ]]; then
    err "Error: the drill lock ${lockfile} is a symlink. Refusing to open it."
    err "       Remove it and run the drill again."
    return 1
  fi
  if [[ -e "${lockfile}" && ! -f "${lockfile}" ]]; then
    err "Error: the drill lock ${lockfile} is not a regular file. Refusing to open it."
    err "       Remove it and run the drill again."
    return 1
  fi
  if [[ ! -e "${lockfile}" ]] && ! : >>"${lockfile}"; then
    err "Error: could not create the drill lock ${lockfile}."
    return 1
  fi
  if ! exec 9<"${lockfile}"; then
    err "Error: could not open the drill lock ${lockfile}."
    return 1
  fi
  if ! flock -n 9; then
    err "Error: another restore drill is running (it holds ${lockfile})."
    return 1
  fi
  return 0
}

# Keeps the names in a container listing that carry the drill's prefix. Anchored
# at the start, so a name that merely contains the prefix is not the drill's.
filter_drill_container_names() {
  normalize_list "$1" | LC_ALL=C grep -e "^${DRILL_CONTAINER_PREFIX}" || true
}

# Removes scratch containers an earlier drill left behind: a host reboot, a
# SIGKILL, or a teardown that exited 3. Each holds a full unencrypted copy of
# production, and a scheduled drill would otherwise add one per failure.
#
# A container is removed only when it carries the drill's label AND its name has
# the drill's prefix. Safe only because main() holds the drill lock first: no
# other drill can be running, so every matching container is a leftover rather
# than a live run's. -v takes the anonymous PGDATA volume with it, as in
# cleanup_drill. A removal that fails is warned about and does not fail the
# drill; this run's own container is unaffected by it.
sweep_leaked_drill_containers() {
  local listing names name
  listing=$(docker ps -a --filter "label=${DRILL_CONTAINER_LABEL}" --format '{{.Names}}' 2>/dev/null) || listing=""
  names=$(filter_drill_container_names "${listing}")
  if [[ -z "${names}" ]]; then
    return 0
  fi
  while IFS= read -r name; do
    if docker rm --force --volumes "${name}" >/dev/null 2>&1; then
      echo "Removed a scratch container left by an earlier drill: ${name}"
    else
      err "WARNING: could not remove ${name}, a scratch container left by an earlier drill."
      err "         It may hold a full copy of a restored database. Remove it with:"
      err "           docker rm -fv ${name}"
    fi
  done <<< "${names}"
  return 0
}

# Appends this drill's verdict to the instance's durable drill log.
#
# THIS IS THE DRILL'S ONLY WRITE TO THE LIVE DATABASE, and it is a deliberate,
# recorded exception rather than a precedent. It is one INSERT into one
# operational table — no UPDATE, no DELETE, nothing that touches backup metadata
# and in particular nothing that touches backup_metadata.verified, which is a
# retention policy input and means something narrower. It happens only after the
# restore and every check are finished, outside the throwaway container, and it
# goes through the app's own domain interface rather than psql, so no credential
# is ever assembled on this side: the CLI reads the database config from inside
# the container. That routing is the whole reason the call is a `docker exec`.
#
# Called from main() at its terminal points, NEVER from the EXIT trap. The trap
# fires for --help and for prerequisite failures where no backup was ever
# selected and there is nothing truthful to record, and it runs after teardown,
# which would make a recorded pass contingent on a successful `docker rm`.
#
# RECORDING NEVER CHANGES THE DRILL'S VERDICT OR ITS EXIT CODE. A failure here
# warns on stderr and returns 0. The documented exit contract (0/1/3/130) is
# consumed by operators' cron monitors, so a fifth code would break them; a drill
# that stops being recorded shows up instead as the last-successful-drill value
# going stale, which is the signal built on top of this table.
record_drill_result() {
  local filename="$1" result="$2" detail="${3:-}"
  local -a cmd

  # The laptop case: PAVILLION_BACKUP_DIR pointed at a directory of dumps on a
  # host where the stack is not up. The drill has still done its job.
  if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -q "^${WORKER_CONTAINER}$"; then
    err ""
    err "WARNING: the worker container ${WORKER_CONTAINER} is not running, so this drill's"
    err "         outcome was not recorded. Set PAVILLION_CONTAINER if the container"
    err "         has a different name. The drill's own verdict above is unaffected."
    return 0
  fi

  cmd=(node /app/bin/pavillion backup record-drill --file "${filename}" --result "${result}")
  if [[ -n "${detail}" ]]; then
    cmd+=(--detail "${detail}")
  fi

  # No -it. scripts/backup.sh uses `docker exec -it` because it is an interactive
  # operator wrapper; this drill is documented as a cron job and has no tty, where
  # -it fails outright with "the input device is not a TTY". Deliberate divergence.
  if ! docker exec "${WORKER_CONTAINER}" "${cmd[@]}" >/dev/null 2>&1; then
    err ""
    err "WARNING: could not record this drill's outcome in ${WORKER_CONTAINER}."
    err "         The verdict above stands; only the durable record is missing."
  fi
  return 0
}

# Strips blank lines so an empty input is an empty set rather than a set
# containing the empty string.
normalize_list() {
  printf '%s\n' "$1" | sed '/^[[:space:]]*$/d'
}

# Builds the docker run volume argument for the backup source. The default
# mounts the named compose volume rather than its host path: the host bind
# (the BACKUP_HOST_DIR path, /opt/pavillion/backups by default) is owned by the
# container user and closed to other users, so a host path approach would need
# sudo, and would break for an operator who repointed the volume at non-bind
# storage. Mounting the volume keeps the only filesystem assumption to the
# volume name, which docker-compose.yml pins.
backup_mount_spec() {
  if [[ -n "${BACKUP_DIR}" ]]; then
    # A relative path passes the -d test below and then fails inside Docker
    # with an opaque mount error, because the daemon resolves it against its
    # own root rather than this shell's working directory.
    if [[ "${BACKUP_DIR}" != /* ]]; then
      err "Error: PAVILLION_BACKUP_DIR must be an absolute path: ${BACKUP_DIR}"
      return 1
    fi
    if [[ ! -d "${BACKUP_DIR}" ]]; then
      err "Error: backup directory not found: ${BACKUP_DIR}"
      return 1
    fi
    echo "${BACKUP_DIR}:/backup:ro"
    return 0
  fi

  if [[ -z "${BACKUP_VOLUME}" ]]; then
    err "Error: PAVILLION_BACKUP_VOLUME is empty. Set it to a docker volume name,"
    err "       or set PAVILLION_BACKUP_DIR to a host directory."
    return 1
  fi

  # This is a volume name, not a path. A value containing / silently becomes a
  # bind mount that the daemon creates as root; a value containing : rewrites
  # the mount options, including the :ro suffix. Both fail open, so reject them.
  if [[ "${BACKUP_VOLUME}" == */* || "${BACKUP_VOLUME}" == *:* ]]; then
    err "Error: PAVILLION_BACKUP_VOLUME must be a docker volume name, not a path: ${BACKUP_VOLUME}"
    err "       Use PAVILLION_BACKUP_DIR to drill a dump from a host directory."
    return 1
  fi

  echo "${BACKUP_VOLUME}:/backup:ro"
}

# Picks the newest dump from a directory listing. BackupService names files
# pavillion_YYYYMMDD_HHMMSS_<type>.dump, so a lexical sort is a chronological
# sort. Partial files written by an in-flight backup do not end in .dump and
# are therefore never selected.
select_newest_backup() {
  local listing="$1"
  local newest
  newest=$(normalize_list "${listing}" | grep -E '\.dump$' | LC_ALL=C sort | tail -n 1) || true
  if [[ -z "${newest}" ]]; then
    err "Error: no backup files found in the backup source."
    err "       Looked for *.dump. Check that backups have run, and that"
    err "       PAVILLION_BACKUP_VOLUME/PAVILLION_BACKUP_DIR point at them."
    return 1
  fi
  echo "${newest}"
}

# Resolves which dump to drill: the operator's choice if they named one,
# otherwise the newest. A requested name must be a bare filename inside the
# backup source — accepting a host path would invite drilling a file the
# container cannot see.
resolve_requested_backup() {
  local listing="$1"
  local requested="$2"

  if [[ -z "${requested}" ]]; then
    select_newest_backup "${listing}"
    return $?
  fi

  if [[ "${requested}" == */* ]]; then
    err "Error: expected a bare filename inside the backup source, not a path: ${requested}"
    return 1
  fi

  # -- so a requested name beginning with - is matched as a pattern rather than
  # read as a grep option.
  if ! normalize_list "${listing}" | grep -qxF -- "${requested}"; then
    err "Error: backup file not found in the backup source: ${requested}"
    return 1
  fi

  echo "${requested}"
}

# Lists the migration filenames the current checkout expects, counted at
# runtime rather than hardcoded so the check stays correct as migrations land.
# README.md and anything else non-.ts is excluded.
list_expected_migrations() {
  local dir="$1"
  local f
  local -a names=()

  if [[ ! -d "${dir}" ]]; then
    err "Error: migrations directory not found: ${dir}"
    return 1
  fi

  shopt -s nullglob
  for f in "${dir}"/*.ts; do
    names+=("$(basename "${f}")")
  done
  shopt -u nullglob

  if (( ${#names[@]} == 0 )); then
    err "Error: no migration files found in ${dir}"
    return 1
  fi

  printf '%s\n' "${names[@]}" | LC_ALL=C sort
}

# Compares the migrations on disk against the ones the dump recorded in
# "SequelizeMeta". Stored values include the .ts extension, which is why the
# expected set is basenames rather than stems.
#
# The comparison is SET EQUALITY, in both directions, and both directions are
# failures. Rationale: the drill's job is to answer "could I stand this
# instance back up from this dump", and the answer is no in either direction.
# A dump missing a migration predates the deployed schema and would restore an
# instance the current image cannot run. A dump carrying a migration the
# checkout does not have was taken from a newer image than the one on this
# host, so a restore here would silently downgrade. Both are real operator
# problems that deserve a stop, and the two cases are reported separately so
# the operator can tell which one they are looking at.
compare_migration_sets() {
  local expected applied missing extra

  expected=$(normalize_list "$1" | LC_ALL=C sort -u)
  applied=$(normalize_list "$2" | LC_ALL=C sort -u)

  missing=$(LC_ALL=C comm -23 <(printf '%s\n' "${expected}" | sed '/^$/d') <(printf '%s\n' "${applied}" | sed '/^$/d'))
  extra=$(LC_ALL=C comm -13 <(printf '%s\n' "${expected}" | sed '/^$/d') <(printf '%s\n' "${applied}" | sed '/^$/d'))

  if [[ -z "${missing}" && -z "${extra}" ]]; then
    return 0
  fi

  # Quoted and indented by sed rather than by printf's format-reuse: the extra
  # set comes from the dump's "SequelizeMeta" table, which is untrusted input
  # when drilling a foreign dump. Unquoted, a stored name of * would glob against
  # the working directory and a name with spaces would mis-split.
  err "FAIL: migration mismatch between the dump and migrations/"
  if [[ -n "${missing}" ]]; then
    err "      Applied in migrations/ but absent from the dump (dump predates this checkout):"
    printf '%s\n' "${missing}" | sed 's/^/        /' >&2
  fi
  if [[ -n "${extra}" ]]; then
    err "      Present in the dump but absent from migrations/ (dump is newer than this checkout):"
    printf '%s\n' "${extra}" | sed 's/^/        /' >&2
  fi
  return 1
}

# Confirms the restored schema has the tables a Pavillion database must have.
check_tables_present() {
  local present required missing=()
  present=$(normalize_list "$1")

  for required in "SequelizeMeta" "${CORE_TABLES[@]}"; do
    if ! printf '%s\n' "${present}" | grep -qxF -- "${required}"; then
      missing+=("${required}")
    fi
  done

  if (( ${#missing[@]} > 0 )); then
    err "FAIL: restored schema is missing expected tables: ${missing[*]}"
    return 1
  fi
  return 0
}

# Takes "table|count" lines and fails naming every empty core table, not just
# the first — an operator fixing one wants to see the rest in the same run.
#
# The test is "prove this count is a positive integer", not "prove it is the
# string 0". A silent pass is this script's worst possible outcome, so an empty
# or unparseable count — a query that failed, a truncated result — is a failure
# rather than a table scored as populated.
evaluate_core_table_counts() {
  local line table count empty=()

  while IFS= read -r line; do
    [[ -z "${line}" ]] && continue
    table="${line%%|*}"
    count="${line##*|}"
    if [[ ! "${count}" =~ ^[1-9][0-9]*$ ]]; then
      empty+=("${table}")
    fi
  done <<< "$(normalize_list "$1")"

  if (( ${#empty[@]} > 0 )); then
    err "FAIL: core tables are empty or unreadable in the restored database: ${empty[*]}"
    err "      An empty ${empty[0]} table in a live instance's backup means the"
    err "      dump does not hold the data the operator expects."
    return 1
  fi
  return 0
}

# Decides whether the restored database holds at least one admin account. An
# instance restored without one boots but cannot be administered, so a dump
# that lost its admin role rows is not one the operator can stand back up.
#
# Takes the result of a count(*) and, like evaluate_core_table_counts, proves it
# is a positive integer rather than testing for the string 0: an empty or
# unparseable count — a query that failed with its stderr discarded — fails.
evaluate_admin_present() {
  local count="$1"
  if [[ "${count}" =~ ^[1-9][0-9]*$ ]]; then
    return 0
  fi
  if [[ "${count}" == "0" ]]; then
    err "FAIL: admin account present: the restored database has no admin account."
    err "      An instance restored from this dump could not be administered."
  else
    err "FAIL: admin account present: the admin accounts could not be counted."
  fi
  return 1
}

# Decides whether the dump holds recently created events. Returns 0 for a pass,
# 1 for a fail and 2 when the window is 0 and the check is skipped, matching
# evaluate_dump_age.
#
# The age is measured from the newest event's creation to the dump's own time,
# not to now: a fresh dump of an instance whose event table stopped growing a
# year ago is what this catches — a backup of a stale or wrong database — while
# an old dump of a busy instance is the dump-fresh check's business.
#
# Fails closed like evaluate_dump_age: an empty newest-event epoch (max() over
# an empty table is NULL, which psql -At prints as nothing, and a failed query
# leaves the same) or an unreadable dump epoch is a failure. Each epoch is
# bounded to 12 digits before it reaches arithmetic, and the window is skipped
# before either epoch is read, because 0 is the setting for a foreign dump whose
# filename does not parse.
#
# Messages carry the check name and an age in days, never a timestamp.
evaluate_event_recency() {
  local newest_event_epoch="$1" dump_epoch="$2" max_days="$3" age age_days

  if [[ ! "${max_days}" =~ ^[0-9]{1,4}$ ]]; then
    err "FAIL: recent events: the age limit is not a whole number of days."
    return 1
  fi
  max_days=$((10#${max_days}))
  if (( max_days == 0 )); then
    return 2
  fi

  if [[ ! "${newest_event_epoch}" =~ ^[0-9]{1,12}$ ]]; then
    err "FAIL: recent events: the restored database has no event with a readable creation time."
    return 1
  fi
  if [[ ! "${dump_epoch}" =~ ^[0-9]{1,12}$ ]]; then
    err "FAIL: recent events: the dump's date could not be read from its filename."
    err "      To drill a dump from elsewhere, set PAVILLION_DRILL_MAX_EVENT_AGE_DAYS=0."
    return 1
  fi

  age=$(( 10#${dump_epoch} - 10#${newest_event_epoch} ))
  if (( age > max_days * 86400 )); then
    age_days=$(( (age + 86399) / 86400 ))
    err "FAIL: recent events: the newest event is ${age_days} days older than the dump, past the ${max_days}-day limit."
    err "      A live instance's backup should hold recently created events."
    return 1
  fi
  return 0
}

# Builds the detail recorded for a pass that skipped checks. The "skipped:"
# prefix is a contract: the server reads a pass whose detail starts with it as a
# pass with checks skipped. Names are joined with ", " because they are
# multi-word and would run together space-joined.
skipped_detail() {
  local joined="" name
  for name in "$@"; do
    joined+="${joined:+, }${name}"
  done
  printf 'skipped: %s\n' "${joined}"
}

# Prints the UTC epoch encoded in a BackupService dump filename, or prints
# nothing and returns 1 when the name is not in that form or does not hold a
# real date and time. The time is read as UTC: BackupService stamps it in the
# container's zone, UTC by default, and an offset of hours does not matter
# against a window measured in days.
#
# GNU date first, because the drill's target is a Linux host; BSD date second,
# because the shell tests run on macOS, where -d is an illegal option and fails
# rather than misreading the string. If neither converts it, the caller's check
# fails closed on the empty result.
parse_dump_epoch() {
  local filename="$1" ymd hms epoch
  if [[ ! "${filename}" =~ ${DUMP_FILENAME_PATTERN} ]]; then
    return 1
  fi
  ymd="${BASH_REMATCH[1]}"
  hms="${BASH_REMATCH[2]}"
  epoch=$(date -u -d "${ymd:0:4}-${ymd:4:2}-${ymd:6:2} ${hms:0:2}:${hms:2:2}:${hms:4:2}" +%s 2>/dev/null) \
    || epoch=$(date -u -j -f '%Y%m%d%H%M%S' "${ymd}${hms}" +%s 2>/dev/null) \
    || return 1
  if [[ ! "${epoch}" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  echo "${epoch}"
}

# Decides whether the drilled dump is recent enough. Returns 0 for a pass, 1 for
# a fail and 2 when the window is 0 and the check is skipped, so the caller can
# show a skip as a skip rather than as a pass.
#
# Without this check a scheduled drill, which always picks the newest dump, would
# keep passing against an ever-older one after backups stopped, and the last
# successful drill would read as healthy.
#
# "now" is an argument so the decision is pure. Like evaluate_core_table_counts it
# fails closed: an empty or non-numeric epoch means the dump's age is unknown, and
# an unknown age is a failure rather than a pass. Each epoch is bounded to 12
# digits before it reaches arithmetic, for the same wrap reason as the timeout.
# The window is skipped before the dump's epoch is read, because 0 is the setting
# for a foreign dump whose filename does not parse.
#
# Messages carry the check name and an age in days, never the filename.
evaluate_dump_age() {
  local dump_epoch="$1" now_epoch="$2" max_days="$3" age age_days

  if [[ ! "${max_days}" =~ ^[0-9]{1,4}$ ]]; then
    err "FAIL: dump fresh: the age limit is not a whole number of days."
    return 1
  fi
  max_days=$((10#${max_days}))
  if (( max_days == 0 )); then
    return 2
  fi

  if [[ ! "${dump_epoch}" =~ ^[0-9]{1,12}$ ]]; then
    err "FAIL: dump fresh: the dump's age could not be read from its filename."
    err "      The drill reads it from BackupService's pavillion_YYYYMMDD_HHMMSS_<type>.dump form."
    err "      To drill a dump from elsewhere, set PAVILLION_DRILL_MAX_DUMP_AGE_DAYS=0."
    return 1
  fi
  if [[ ! "${now_epoch}" =~ ^[0-9]{1,12}$ ]]; then
    err "FAIL: dump fresh: the current time could not be read."
    return 1
  fi

  age=$(( 10#${now_epoch} - 10#${dump_epoch} ))
  # A day of slack for a container zone ahead of UTC. Past that, a dump dated in
  # the future would pass for as long as the clock or the name stayed wrong.
  if (( age < -86400 )); then
    err "FAIL: dump fresh: the dump is dated more than a day in the future. Check the host clock."
    return 1
  fi
  if (( age > max_days * 86400 )); then
    age_days=$(( (age + 86399) / 86400 ))
    err "FAIL: dump fresh: the dump is ${age_days} days old, past the ${max_days}-day limit."
    err "      Check that scheduled backups are still running."
    return 1
  fi
  return 0
}

# Reduces pg_restore's own output to the part that is safe to print.
#
# What this guarantees: the operator sees which pg_restore operation failed —
# the verb and the table or archive member — and never a value that came out of
# the dump. It does NOT get that from the line-prefix filter alone, because a
# "pg_restore: error:" line is not self-limiting. pg_restore prepends its own
# prefix to the whole PostgreSQL server message, and that message quotes the
# offending value INLINE, on the error line itself, with no labelled clause
# after it to strip. Verified against a real postgres:17:
#
#   pg_restore: error: COPY failed for table "account": ERROR:  invalid input
#     syntax for type integer: "multi@example.com"
#
# and identically for uuid, for "value too long for type character varying(n)",
# and for "invalid byte sequence for encoding". Those are precisely the failures
# a corrupt, truncated, or mismatched dump produces — the class this drill
# exists to provoke — so an allow-list of line prefixes is not a redaction.
#
# THE RULE IS COARSE, AND DELIBERATELY SO. Two earlier versions tried to keep
# more of the message by locating where the row value began: first by truncating
# at a whitespace-preceded ALL-CAPS severity label, then by matching the quotes
# around the value. Both were defeated, because both parsed a message written in
# a language this script does not control:
#
#   - The severity label embedded in the message is the SERVER's, printed in the
#     server's lc_messages, which is fixed when the postmaster starts from the
#     image's baked-in LANG. `docker exec --env LC_ALL=C` sets pg_restore's own
#     client-side catalog and nothing else; no client-side variable can
#     retroactively change an already-running server's message language. A
#     zh_CN.utf8 image says "错误:", which has no case distinction for an
#     ALL-CAPS rule to key on at all, and a de/fr/ru image can quote a value
#     with »…« or « … » rather than "…".
#   - PostgreSQL does not escape a double quote inside the value it quotes back,
#     so a "[^"]*" pairing stops at the first embedded quote and leaves the rest
#     of the value in the log. Any free-text, name or email field containing a "
#     de-syncs it. So does a value long enough to wrap, whose closing quote
#     lands on a physical line the line filter drops.
#
# So this parses no part of the message body. On a retained line it keeps the
# text up to the FIRST colon that follows the "pg_restore: error: " prefix — the
# operation and the table or archive member it names — and replaces everything
# from that colon onward with [redacted], unconditionally. Nothing about the
# server's message language, its quoting glyphs, its capitalisation or its
# escaping can change what is kept, because none of it is consulted. A table
# name whose own text contains a colon simply gets cut short: that direction of
# error redacts more, not less.
#
# The rule is TWO substitutions and a branch, and the branch is what makes it
# fail closed:
#
#   s/^(pg_restore: error: [^:]*):.*$/\1: [redacted]/
#   t
#   s/^.*$/pg_restore: error: [redacted]/
#
# `t` branches to the end of the script when the first substitution fired, so
# the second one only ever sees a line the first did not match — a line with no
# colon after the prefix, or one whose prefix is not the "error: " shape at all.
# Such a line loses everything, including whatever prefix shape it arrived with,
# and is reissued as the fixed string. THIS IS THE CATCH-ALL, and it is not
# optional decoration: an earlier version had a second anchored substitution
# here instead, so a line matching neither rule — `pg_restore: error:COPY
# failed: <value>`, with no space after the prefix, or with a tab there — was
# emitted verbatim after passing the (space-less) line filter. That is not a
# shape real pg_restore can produce; it is a shape a ROW VALUE can produce, via
# the injection described below. With the catch-all, anything reaching this
# function's sed leaves it as one of exactly two shapes, so the default really
# is redact rather than pass through.
#
# LINE INJECTION FROM A ROW VALUE. PostgreSQL does not escape an embedded
# newline when it quotes a row value back into an error message, and pg_restore
# does not re-prefix the continuation lines. A stored value containing newlines
# therefore injects attacker-chosen PHYSICAL LINES into this stream, and such a
# line may carry the "pg_restore: error:" prefix itself, so the line filter is
# no defence against it. It is the reason the catch-all above matters, and the
# reason the allow-list below is gated on position.
#
# The one exception to the redaction is an ALLOW-LIST of archive-level
# diagnostics, matched as fully-anchored exact strings. pg_restore emits these
# before it reads any table's data, so they carry no row value, and they are the
# operator's entire diagnosis when the archive itself is the problem — a
# truncated file, a non-archive, a bad header — which the drill's acceptance
# criteria require it to be able to name. Matching one means the line IS that
# literal text, so there is nowhere in it for a value to hide.
#
# But a row value can REPRODUCE one of those literals byte for byte on an
# injected line, and an exemption keyed on the text alone would then hand the
# operator a false "truncated archive" diagnosis for what was really a row or
# type error. Verified live against postgres:17. So the exemption is gated on
# the SHAPE OF THE BATCH as well as the text: a genuine archive-level failure is
# the only error pg_restore emits, because it stops before reading any table's
# data. A literal is therefore exempt ONLY WHEN THE SURVIVING BATCH IS EXACTLY
# ONE LINE. An injected literal arrives underneath the error line whose message
# carried it, so it is never alone. Off the allow-list, such a line is redacted
# like any other, so a forgery still costs the attacker the ": [redacted]" that a
# genuine diagnostic does not carry.
#
# One line, rather than the earlier "first line of a batch carrying no COPY
# failure": that two-part rule could be re-enabled by flooding. `head -n 20`
# truncates the batch before the gate reads it, so 25 filler error lines pushed
# the disabling COPY line off the end and an injected literal on line 1 was
# exempted again. The one-line rule is strictly tighter and has nothing to flood.
# It costs the drill nothing: a truncated archive, a bad header and a non-archive
# each produce a one-line batch, which is the case the acceptance criteria ask
# this function to name.
#
# The residue it does not close: the gate sees only the lines the filter kept, so
# a carrier line wearing some OTHER prefix — `pg_restore: warning: ...` — would be
# dropped and leave an injected literal alone in a one-line batch, byte-identical
# to the genuine diagnostic. Once the filter has run the two batches are the same
# text, so nothing at this layer can tell them apart. No capture of real
# pg_restore quoting a row value under a non-error prefix exists; this is
# residual rather than exploited.
#
# The cheap bounds around all of that, none of which has ever been defeated:
# only "pg_restore: error:" lines are kept at all (which is also what drops
# DETAIL:/CONTEXT:, since real pg_restore puts them on their own physical
# lines, along with progress chatter), at most 20 lines, at most 200 bytes each.
#
# LC_ALL=C here is byte semantics for the host's own grep/sed/cut, not a
# language assumption: a corrupt dump can put invalid UTF-8 into this text, and a
# multibyte locale mishandles it in one of two ways, neither acceptable. GNU sed
# — the one that matters most, since the drill is documented as a Linux cron job
# — treats an invalid byte as matching nothing, so an unpinned `s/^.*$/…/` can
# FAIL TO MATCH a line containing one and pass that line through UNMODIFIED. That
# defeats the catch-all itself, and it is a fail-OPEN in the one function whose
# job is to fail closed. BSD sed instead aborts the stream with "RE error:
# illegal byte sequence", so the diagnostics are lost rather than leaked —
# fail-closed, but a broken drill. The pin removes both. It is on every command
# in the pipeline for that reason, the indent included, even where the current
# regex would not evaluate a character class.
#
# The 200-byte bound is bytes, not characters, so a kept prefix longer than that
# can be cut mid-UTF-8-sequence and emit an invalid byte. That is cosmetic and
# deliberately left alone: redaction has already run by then, so the only text
# the cut can mangle is the operation and table name this rule chose to keep,
# and no row value can be exposed by splitting it. Widening the bound to count
# characters would mean interpreting the encoding of untrusted text, which is
# the class of thing this function exists to avoid.
#
# The output is safe to paste into an issue in the sense that matters: it names
# operations and table names, never a row value. One residue remains, and it is
# a spoofing risk rather than a disclosure one — on an injected line, the text
# before the first colon is attacker-chosen, so a hostile dump can put a short
# string of its choosing where an operation name normally sits.
redact_restore_output() {
  local kept exemptions=''
  # The line filter and the 20-line cap run first and their result is held,
  # because the allow-list gate below is a property of the surviving BATCH
  # rather than of any line read on its own.
  kept=$(printf '%s\n' "$1" | LC_ALL=C grep '^pg_restore: error:' | head -n 20) || true
  # An empty batch means nothing here came from pg_restore at all, and it must
  # leave with nothing. restore_output is `docker exec ... 2>&1`, so a
  # daemon-level failure ("Error response from daemon: ...", "OCI runtime exec
  # failed: ...") really does arrive with zero matching lines. Without this
  # return the catch-all below matches the one empty line the printf produces
  # and FABRICATES `pg_restore: error: [redacted]`, reporting a pg_restore
  # failure for what was a Docker problem.
  if [[ -z "${kept}" ]]; then
    return 0
  fi

  # The gate: the allow-list is part of the sed script only for a ONE-LINE batch,
  # which is the only shape a genuine archive-level failure produces. For any
  # longer batch the block is simply not there and every line, literal or not,
  # goes through the redaction below.
  if [[ "${kept}" != *$'\n'* ]]; then
    exemptions='/^pg_restore: error: could not read from input file: end of file$/b
/^pg_restore: error: did not find magic string in file header$/b
/^pg_restore: error: (input file )?does not appear to be a valid archive \(too short\?\)$/b
'
  fi

  printf '%s\n' "${kept}" \
    | LC_ALL=C sed -E "${exemptions}"'
s/^(pg_restore: error: [^:]*):.*$/\1: [redacted]/
t
s/^.*$/pg_restore: error: [redacted]/
' \
    | LC_ALL=C cut -c 1-200 \
    | LC_ALL=C sed 's/^/        /'
}

# Validates the two settings that leave the environment and reach a context
# where a non-value is more than a bad value.
#
# PAVILLION_DRILL_TIMEOUT reaches a bash arithmetic context in
# wait_for_scratch_db. Arithmetic evaluation is recursive, and an array
# subscript inside it is itself evaluated, so a value like
# 'waited[$(some-command)]' executes that command. set -u blocks the naive
# payload but not one naming a variable that is in scope. That matters here
# because the drill is documented as a cron job: whoever can write a systemd
# EnvironmentFile, without being able to touch this script, would otherwise get
# execution as a user who can reach the Docker socket.
#
# PAVILLION_DRILL_IMAGE lands in the option-parsing region of a docker run, so a
# leading dash is read as a flag rather than an image. It is passed as argv, so
# this is not injection — but it is the same class of unvalidated input, and the
# guard is a line.
#
# PAVILLION_CONTAINER is the same hazard one command over: it lands in the
# option-parsing region of the `docker exec` in record_drill_result, where
# --privileged, --user and --env all live. Today the existence check in front of
# it (`docker ps ... grep -q "^${WORKER_CONTAINER}$"`) happens to stop a dashed
# value, because Docker's own naming rules forbid a leading dash so no such
# container can exist — but that is incidental protection resting on a rule
# documented nowhere in this script, and it evaporates the moment the order of
# those two steps changes. So the sibling gets the sibling's guard.
#
# The day windows reach arithmetic in their evaluate_* checks just as the timeout
# does, so each gets the timeout's guard through validate_day_window.
validate_drill_settings() {
  if [[ ! "${DRILL_TIMEOUT}" =~ ^[0-9]+$ ]]; then
    err "Error: PAVILLION_DRILL_TIMEOUT must be a whole number of seconds: ${DRILL_TIMEOUT}"
    return 1
  fi
  if (( 10#${DRILL_TIMEOUT} == 0 )); then
    err "Error: PAVILLION_DRILL_TIMEOUT must be at least 1 second."
    return 1
  fi
  # The digit-count test is not decoration: bash arithmetic is 64-bit and wraps,
  # so a 20-digit value compared against the cap can come out negative and pass.
  # Bounding the length first is what makes the numeric comparison mean anything.
  # A too-large value is rejected rather than clamped — silently drilling for an
  # hour when the operator asked for a year is its own surprise.
  if (( ${#DRILL_TIMEOUT} > 4 )) || (( 10#${DRILL_TIMEOUT} > DRILL_TIMEOUT_MAX )); then
    err "Error: PAVILLION_DRILL_TIMEOUT must be at most ${DRILL_TIMEOUT_MAX} seconds: ${DRILL_TIMEOUT}"
    err "       The scratch container holds a full copy of production while it waits."
    return 1
  fi
  validate_day_window PAVILLION_DRILL_MAX_DUMP_AGE_DAYS "${MAX_DUMP_AGE_DAYS}" || return 1
  validate_day_window PAVILLION_DRILL_MAX_EVENT_AGE_DAYS "${MAX_EVENT_AGE_DAYS}" || return 1
  if [[ -z "${DRILL_IMAGE}" ]]; then
    err "Error: PAVILLION_DRILL_IMAGE is empty. Set it to a Postgres image reference."
    return 1
  fi
  if [[ "${DRILL_IMAGE}" == -* ]]; then
    err "Error: PAVILLION_DRILL_IMAGE must be an image reference, not an option: ${DRILL_IMAGE}"
    return 1
  fi
  if [[ "${WORKER_CONTAINER}" == -* ]]; then
    err "Error: PAVILLION_CONTAINER must be a container name, not an option: ${WORKER_CONTAINER}"
    return 1
  fi
  return 0
}

# Validates one day-window setting, in the timeout check's style: digits only,
# the digit count bounded before any comparison (bash arithmetic is 64-bit and
# wraps), and a too-large value rejected rather than clamped. 0 is valid and
# disables the window's check. Called from validate_drill_settings, so it runs
# before any container starts.
validate_day_window() {
  local name="$1" value="$2"
  if [[ ! "${value}" =~ ^[0-9]+$ ]]; then
    err "Error: ${name} must be a whole number of days: ${value}"
    return 1
  fi
  if (( ${#value} > 4 )) || (( 10#${value} > DRILL_DAY_WINDOW_MAX )); then
    err "Error: ${name} must be at most ${DRILL_DAY_WINDOW_MAX} days: ${value}"
    return 1
  fi
  return 0
}

# --- Docker-dependent phases -------------------------------------------------

# Every command the drill runs inside the scratch container goes through here.
#
# LC_ALL=C pins the CLIENT-side message catalog of the tool being exec'd, so the
# text pg_restore writes itself is the ASCII an English capture would show, on
# every image an operator can point PAVILLION_DRILL_IMAGE at. Two things in
# redact_restore_output read that text as English literals: the line filter, which
# keys on the "pg_restore: error:" prefix, and the three archive-level diagnostics
# its allow-list matches exactly. Those two are the whole of what this pin buys,
# and neither is what makes the redaction safe — unpinned, a translated pg_restore
# writes a prefix the filter does not recognise and a diagnostic the allow-list
# does not match, so its lines are dropped or redacted whole. The operator loses
# the archive-level diagnosis; no row value is exposed by losing it. What the pin
# does NOT reach is the severity label and the quoting glyphs inside the message
# body, because those are the SERVER's, printed in its lc_messages, fixed when the
# postmaster started from the image's baked-in LANG — no client-side variable can
# change an already-running server's message language. redact_restore_output
# therefore assumes nothing about the message body and does not parse it at all;
# see its header. This pin buys the operator a readable diagnosis, not the
# redaction's safety.
# It is applied to every exec rather than to pg_restore alone: the psql calls'
# diagnostics reach the operator too, one of them deliberately unfiltered, and one
# pinned wrapper is one invariant to hold rather than two paths to keep in step.
#
# --env carries a constant, never a credential. The value is on the docker command
# line, which is fine for a locale and is exactly why POSTGRES_PASSWORD is passed by
# name to docker run instead and never appears here.
drill_exec() {
  docker exec --env LC_ALL=C "${CONTAINER_NAME}" "$@"
}

drill_psql() {
  # -At: unaligned, tuples only. ON_ERROR_STOP turns any SQL error into a
  # non-zero exit rather than a silent empty result.
  drill_exec psql -v ON_ERROR_STOP=1 -qAt -U postgres -d "$1" -c "$2"
}

wait_for_scratch_db() {
  local waited=0
  # Revalidated here, not just in main(), because this is the function that puts
  # DRILL_TIMEOUT into an arithmetic context — so the guard lives with the
  # hazard rather than depending on a caller having run it first.
  validate_drill_settings || return 1
  # 10# to match the validator. Without it the two arithmetic sites disagree
  # about the same string: the validator reads 010 as ten and this loop would
  # read it as eight, and 008 would abort here with a raw bash "value too great
  # for base" after the validator had already called it acceptable.
  while (( waited < 10#${DRILL_TIMEOUT} )); do
    if drill_exec pg_isready -q -U postgres >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
    waited=$((waited + 1))
  done
  err "FAIL: the scratch database did not accept connections within ${DRILL_TIMEOUT}s."
  return 1
}

main() {
  local requested="" listing backup mount_spec expected applied present counts restore_output
  local dump_epoch dump_age_status admin_count newest_event_epoch event_recency_status
  local pass_detail=""
  local -a failures=() skipped=()

  case "${1:-}" in
    --help|-h)
      usage
      return 0
      ;;
    -*)
      err "Error: unknown option: $1"
      err "Run ./scripts/restore-drill.sh --help for usage."
      return 1
      ;;
    *)
      requested="${1:-}"
      ;;
  esac

  # Before anything else the drill does, so an overlapping run stops here with
  # nothing started. Held until the process exits.
  acquire_drill_lock "$(drill_lock_path /run/lock /var/lock)" || return 1

  if ! command -v docker >/dev/null 2>&1; then
    err "Error: docker is not on PATH. The drill needs Docker to create its scratch database."
    return 1
  fi

  validate_drill_settings || return 1

  mount_spec=$(backup_mount_spec) || return 1

  # Under the lock and before this run's own container exists, so everything it
  # can match is a leftover.
  sweep_leaked_drill_containers

  # The trap is installed before the container is created so that an interrupt
  # during docker run still tears down whatever was started.
  trap on_exit EXIT
  trap on_signal INT TERM

  CONTAINER_NAME="${DRILL_CONTAINER_PREFIX}$$-${RANDOM}"

  # Generated per run, exported so docker run can take it by name. It is never
  # written to a command line, so it cannot appear in `ps` output or in shell
  # history, and it is never printed.
  POSTGRES_PASSWORD="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  export POSTGRES_PASSWORD

  echo "Pavillion restore drill"
  echo "  image:     ${DRILL_IMAGE}"
  echo "  source:    ${mount_spec}"
  echo "  container: ${CONTAINER_NAME}"
  echo ""

  echo "Starting the throwaway database..."
  # pg_restore runs the archive's SQL as the scratch superuser, and a -Fc archive
  # can carry COPY ... FROM PROGRAM, so the container is treated as if the dump
  # were hostile. Code execution inside the container is the assumed starting
  # point, which is exactly when the capability set left to it decides how far
  # that goes — so it is dropped to the three the postgres entrypoint actually
  # needs: SETGID and SETUID for the gosu from root to postgres, and
  # DAC_OVERRIDE for the PGDATA permissions it fixes up on the way. That leaves
  # ~11 defaults dropped, CAP_MKNOD, CAP_SYS_CHROOT, CAP_NET_RAW, CAP_SETFCAP
  # and CAP_SETPCAP among them. Verified end to end against postgres:17: the
  # container starts, and createdb, pg_dump -Fc, pg_restore and the verification
  # queries all succeed under it.
  if ! docker run \
    --detach \
    --rm \
    --name "${CONTAINER_NAME}" \
    --label "${DRILL_CONTAINER_LABEL}" \
    --network none \
    --cap-drop ALL \
    --cap-add DAC_OVERRIDE \
    --cap-add SETGID \
    --cap-add SETUID \
    --security-opt no-new-privileges \
    --pids-limit 512 \
    --memory 2g \
    --env POSTGRES_PASSWORD \
    --env POSTGRES_DB=postgres \
    --volume "${mount_spec}" \
    "${DRILL_IMAGE}" >/dev/null; then
    err "FAIL: could not start the scratch database container."
    return 1
  fi

  # The container has the password now, and verification connects over its unix
  # socket, so nothing on this side needs the value again. This is not what keeps
  # it out of the container's later exec sessions — the only --env drill_exec
  # passes is the LC_ALL=C locale pin, so docker exec was never forwarding the
  # password. It shortens the value's lifetime in this
  # script's own process instead, so it is not sitting in the environment of
  # everything main() shells out to for the rest of the run.
  unset POSTGRES_PASSWORD

  wait_for_scratch_db || return 1

  echo "Locating the backup..."
  if ! listing=$(drill_exec sh -c 'ls -1 /backup 2>/dev/null'); then
    err "Error: could not read the backup source mounted at /backup."
    err "       Check that ${mount_spec%%:*} exists and holds the backups."
    return 1
  fi

  backup=$(resolve_requested_backup "${listing}" "${requested}") || return 1
  echo "  drilling: ${backup}"
  echo ""

  echo "Restoring into the scratch database..."
  if ! drill_exec createdb -U postgres "${SCRATCH_DB}" >/dev/null 2>&1; then
    err "FAIL: could not create the scratch database ${SCRATCH_DB} in the container."
    return 1
  fi

  # No -c: the target is a database created moments ago, so there is nothing to
  # drop. --exit-on-error makes any restore error fatal rather than leaving the
  # operator to judge an ignorable-vs-fatal line for themselves.
  #
  # The child's output is CAPTURED, not inherited, and passes through
  # redact_restore_output before any of it reaches a terminal or a cron log.
  if ! restore_output=$(drill_exec pg_restore \
    --username postgres \
    --dbname "${SCRATCH_DB}" \
    --no-owner \
    --no-privileges \
    --exit-on-error \
    "/backup/${backup}" 2>&1); then
    err "FAIL: pg_restore could not restore ${backup} into the scratch database."
    err "      The dump is corrupt, truncated, or not a pg_dump -Fc archive."
    err "      pg_restore reported:"
    redact_restore_output "${restore_output}" >&2 || true
    # A fixed literal, never ${restore_output} — redacted or not. The redaction
    # documents a residue: on a line injected by a row value, the text before the
    # first colon is attacker-chosen. Nothing derived from the archive may reach
    # a stored column, so the stored reason says only which phase failed and the
    # operator reads the detail from the output above.
    record_drill_result "${backup}" fail "pg_restore failed"
    return 1
  fi
  echo "  restore completed"
  echo ""

  echo "Checking the restored database..."

  # Read from the filename, not the restored data, so it needs no query. It sits
  # with the other checks rather than failing early so one run reports every
  # failed check together.
  dump_epoch=$(parse_dump_epoch "${backup}") || dump_epoch=""
  dump_age_status=0
  evaluate_dump_age "${dump_epoch}" "$(date -u +%s)" "${MAX_DUMP_AGE_DAYS}" || dump_age_status=$?
  case "${dump_age_status}" in
    0) echo "  PASS  dump fresh" ;;
    2) echo "  SKIP  dump fresh"; skipped+=("dump fresh") ;;
    *) failures+=("dump fresh") ;;
  esac

  # stderr is left visible on this query alone: it has no fallback value, so its
  # own error text is the operator's only diagnosis. What it can print is psql's
  # connection and syntax diagnostics for a query whose result set is table
  # names from the catalog — unlike pg_restore's COPY failures, there is no row
  # value for the server to quote back here. Every query below suppresses
  # stderr because each falls back to a value the checks treat as a failure.
  if ! present=$(drill_psql "${SCRATCH_DB}" \
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;"); then
    err "FAIL: could not list the tables in the restored database."
    return 1
  fi
  if check_tables_present "${present}"; then
    echo "  PASS  schema present"
  else
    failures+=("schema present")
  fi

  expected=$(list_expected_migrations "${MIGRATIONS_DIR}") || return 1
  # "SequelizeMeta" must stay double-quoted: unquoted, Postgres folds it to
  # sequelizemeta and the query errors.
  applied=$(drill_psql "${SCRATCH_DB}" 'SELECT name FROM "SequelizeMeta" ORDER BY name;' 2>/dev/null) || applied=""
  if compare_migration_sets "${expected}" "${applied}"; then
    echo "  PASS  migrations consistent ($(normalize_list "${expected}" | wc -l | tr -d ' ') migrations)"
  else
    failures+=("migrations consistent")
  fi

  counts=""
  local table count
  for table in "${CORE_TABLES[@]}"; do
    count=$(drill_psql "${SCRATCH_DB}" "SELECT count(*) FROM \"${table}\";" 2>/dev/null) || count="0"
    counts+="${table}|${count}"$'\n'
  done

  if evaluate_core_table_counts "${counts}"; then
    echo "  PASS  core tables non-empty"
  else
    failures+=("core tables non-empty")
  fi

  # Both are fixed SQL literals returning one aggregate each — a count and an
  # epoch — so no row value of the dump leaves the scratch container. 'admin' is
  # the role literal the accounts service queries for.
  admin_count=$(drill_psql "${SCRATCH_DB}" "SELECT count(*) FROM account_role WHERE role = 'admin';" 2>/dev/null) || admin_count=""
  if evaluate_admin_present "${admin_count}"; then
    echo "  PASS  admin account present"
  else
    failures+=("admin account present")
  fi

  # "createdAt" must stay double-quoted: unquoted, Postgres folds it to
  # createdat and the query errors.
  newest_event_epoch=$(drill_psql "${SCRATCH_DB}" 'SELECT EXTRACT(EPOCH FROM max("createdAt"))::bigint FROM event;' 2>/dev/null) || newest_event_epoch=""
  event_recency_status=0
  evaluate_event_recency "${newest_event_epoch}" "${dump_epoch}" "${MAX_EVENT_AGE_DAYS}" || event_recency_status=$?
  case "${event_recency_status}" in
    0) echo "  PASS  recent events" ;;
    2) echo "  SKIP  recent events"; skipped+=("recent events") ;;
    *) failures+=("recent events") ;;
  esac

  echo ""
  echo "Row counts:"
  while IFS='|' read -r table count; do
    [[ -z "${table}" ]] && continue
    printf '  %-12s %s\n' "${table}" "${count}"
  done <<< "$(normalize_list "${counts}")"

  echo ""
  if (( ${#failures[@]} > 0 )); then
    err "RESTORE DRILL FAILED: ${#failures[@]} check(s) failed: ${failures[*]}"
    # failures[@] holds only this script's own fixed literals — "dump fresh",
    # "schema present", "migrations consistent", "core tables non-empty",
    # "admin account present", "recent events" — so the recorded reason is the
    # same verdict printed above and carries nothing from the dump.
    record_drill_result "${backup}" fail "failed checks: ${failures[*]}"
    return 1
  fi

  echo "RESTORE DRILL PASSED for ${backup}"
  echo ""
  echo "Note: this drill covers the database only. Pavillion's backup system"
  echo "runs pg_dump and produces no media archive, so media backup remains"
  echo "an operator-owned volume snapshot and is not verified here."
  # Recorded here rather than in the EXIT trap, so a teardown that leaks the
  # scratch container (exit 3) still records the pass it earned: a container the
  # host could not remove is a host fact, not a fact about the backup.
  #
  # A pass with skipped checks says so in its detail, built from skipped[@],
  # which like failures[@] holds only fixed check names. The length guard is for
  # bash before 4.4, where expanding an empty array under set -u aborts.
  if (( ${#skipped[@]} > 0 )); then
    pass_detail=$(skipped_detail "${skipped[@]}")
  fi
  record_drill_result "${backup}" pass "${pass_detail}"
  return 0
}

if (( __DRILL_EXECUTED == 1 )); then
  main "$@"
fi
