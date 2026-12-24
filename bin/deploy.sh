#!/usr/bin/env bash
# bin/deploy.sh — Pavillion's single entry point for install, upgrade, and redeploy.
#
# Modes (auto-detected):
#   install   — .env or config/local.yaml absent: a first install, or one
#               that stopped before writing config/local.yaml. Resolves and
#               checks the domain first and, if it cannot, exits non-zero
#               having written nothing (exit 1 when no domain is given); a
#               config/local.yaml that is a directory is refused the same
#               way. Then generates the secrets .env lacks, writes DOMAIN
#               to .env, writes COMPOSE_PROFILES=standalone to .env when the
#               shell enables that profile and .env does not set
#               COMPOSE_PROFILES, writes BACKUP_HOST_DIR to .env (see
#               "Backups directory"), creates config/local.yaml, makes sure
#               the container user can read it (see "config/local.yaml
#               access"), and runs docker compose up. Re-running the same
#               command finishes a stopped install; a value already written
#               is never regenerated.
#   upgrade   — .env and config/local.yaml both present (a config/local.yaml
#               directory is refused, exit 1). Optionally git pulls,
#               generates any missing 'regenerable' secrets, prompts (or
#               bails) for missing 'stable' secrets, runs docker compose
#               pull + up, making sure in between that the container user
#               can read config/local.yaml. With the standalone profile
#               active and no DOMAIN in .env, appends DOMAIN from
#               config/local.yaml. With that profile enabled in the shell
#               and no COMPOSE_PROFILES in .env, appends
#               COMPOSE_PROFILES=standalone. Appends BACKUP_HOST_DIR in the
#               one case "Backups directory" names. Apart from these and the
#               missing secrets, nothing is written to .env.
#
# Flags:
#   --non-interactive
#       Do not prompt. Fail fast with an actionable error if a 'stable'
#       secret is missing or if --domain is required but absent.
#   --skip-git-pull
#       Skip the git pull step in upgrade mode.
#   --domain=<value>
#       First-install domain, a lowercase hostname such as
#       events.example.org; an invalid value exits 1. A domain already
#       stored wins over it (see "Domain"); on upgrade it is only compared.
#   --health-timeout=<seconds>
#       How long to poll /health before declaring failure, and, with the
#       standalone profile active, how long to then wait for the bundled
#       proxy to serve the domain over https. Default 120.
#   --help
#       Print this help and exit 0.
#
# Settings:
#   .env is parsed line by line, never sourced or evaled: a value is the
#   text after NAME= on the last line naming it, with one pair of matching
#   quotes removed. The script only ever appends to .env; it never edits a
#   line in place. A setting resolves as Compose resolves it: the shell
#   environment first (an exported empty value falls to the default), then
#   .env, then the default.
#
# Domain:
#   Each run resolves one domain: DOMAIN (shell, then .env), then the
#   domain: key of config/local.yaml, then --domain or the prompt (install
#   only). When these disagree, one warning names the values, the first is
#   kept and no file is rewritten. A stored value that is not a lowercase
#   hostname warns and is used as is. With the standalone profile active,
#   DOMAIN as Compose resolves it (shell, then .env) is required: it is what
#   the bundled proxy serves. It must name the same host as the domain: key
#   of config/local.yaml, ignoring case, and neither may contain a scheme,
#   port, path or whitespace; otherwise the run exits 3 before pulling,
#   rewriting neither. Without that profile a disagreement only warns.
#
# Backups directory:
#   The worker writes database dumps to the host directory BACKUP_HOST_DIR
#   (shell, then .env; default /opt/pavillion/backups). An install that has
#   none appends BACKUP_HOST_DIR=<this repository>/backups to .env. The
#   worker reaches it through the Docker volume pavillion-backups, which keeps
#   the path it was created with. Between the pull and the start, every run
#   checks that volume; this script never removes it:
#   - BACKUP_HOST_DIR is set and the volume points somewhere else: the run
#     exits 3, saying how to remove the volume.
#   - BACKUP_HOST_DIR is not set and the volume exists: the volume is the
#     operator's, and neither it nor the directory is checked. The exception
#     is a volume pointing at the default path when nothing is there, which
#     an older version's failed run leaves: BACKUP_HOST_DIR=<this
#     repository>/backups is appended to .env and the rule above applies.
#   Then it makes sure the directory exists:
#   - It exists: it is left exactly as it is.
#   - It is missing and inside this repository: it is created with mode 2750,
#     owned by uid 1001 (the container user) and the operator's group (under
#     sudo, the group of the user who ran it), and checked by writing to it
#     as that user. If that fails, it is removed and the run exits 1.
#   - It is missing and outside this repository: nothing is created and the
#     run exits 3, saying how to create it or set BACKUP_HOST_DIR.
#   BACKUP_HOST_DIR must be an absolute path of letters, digits and _ . / -
#   and may not be a symlink; any other value exits 1.
#
# config/local.yaml access:
#   The app and the worker read config/local.yaml as uid 1001, group 1001
#   (the container user). Between the pull and the start, every run checks
#   that this user can read it:
#   - It can: the file is left exactly as it is. If every account on the host
#     can read it too, one warning says so.
#   - It cannot: the file keeps its owner, its group becomes 1001 and that
#     group may read it (mode 600 becomes 640). Access for others is never
#     added. A warning names any other accounts in group 1001.
#   - It cannot, and the file is a symlink or the repair fails: the run exits
#     1 before the start, with the commands to run.
#   - Docker cannot run the check: the run exits 1 before the start, showing
#     Docker's error.
#   An editor that replaces the file when saving may undo this; re-running
#   this script repairs it, docker compose restart does not.
#
# Exit codes:
#   0  success (including "nothing to do")
#   1  generic failure, including an invalid --domain or prompted domain,
#      an APP_PORT that is not a port or address:port, an unusable
#      BACKUP_HOST_DIR, a backups directory that could not be created, or a
#      config/local.yaml the container user cannot read or that could not be
#      checked
#   2  missing 'stable' secret in non-interactive mode
#   3  safety check failed (dirty tree, wrong directory,
#      PAVILLION_IMAGE_TAG=previous, the standalone profile active with no
#      usable DOMAIN, or with DOMAIN and config/local.yaml's domain: naming
#      different hosts, a missing backups directory outside this
#      repository, a pavillion-backups volume that points somewhere other
#      than BACKUP_HOST_DIR, etc.)
#   4  docker compose up succeeded but /health never returned 200
#   5  the app is healthy, but with the standalone profile active the
#      bundled proxy never served https://<domain>/health with a valid
#      certificate. The stack is left up and nothing is rolled back. Not
#      checked when the domain is exactly localhost (local development).
#
# Application images:
#   Before pulling, the image the app container runs is noted; if the pull
#   brings a different one, the running image is tagged
#   <repository>:previous for rollback. After a healthy upgrade, images of
#   the application repository that no container uses and that are neither
#   :previous nor the configured tag are removed. Nothing is removed after
#   a failed pull, a failed start, a failed health check or a failed proxy
#   check.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
source "${SCRIPT_DIR}/lib/manifest.sh"

# Defaults. No script-level variable may be named after a setting Compose
# reads (DOMAIN, APP_PORT, COMPOSE_PROFILES, BACKUP_HOST_DIR): an operator's
# exported value must reach docker compose unchanged. Read those through
# resolve_setting.
NON_INTERACTIVE=0
SKIP_GIT_PULL=0
DOMAIN_ARG=""
HEALTH_TIMEOUT=120
# The one domain this run uses, set by resolve_instance_domain (see
# "Domain" above), and where it came from, for messages.
INSTANCE_DOMAIN=""
INSTANCE_DOMAIN_SOURCE=""
DOMAIN_RESOLVED=0
# UTC start of run_docker, bounding the Caddy log excerpt after a proxy
# timeout.
DEPLOY_STARTED_AT=""
MANIFEST="${REPO_ROOT}/bin/deploy-manifest.tsv"
ENV_FILE="${REPO_ROOT}/.env"
SECRETS_DIR="${REPO_ROOT}/secrets"
DEPLOY_STATE_FILE="${REPO_ROOT}/.deploy-state"

# Application image retention (see "Application images" above).
ROLLBACK_TAG="previous"
DISK_ALERT_GUIDE_URL="https://docs.pavillion.social/guides/instance-administrators/monitoring-and-logs#when-the-disk-alert-arrives"
APP_REPOSITORY=""
APP_IMAGE_REF=""
RUNNING_APP_IMAGE_ID=""

# Debug/test flags
DEBUG_DIFF=0
DEBUG_GENERATE=""
DEBUG_RESOLVE=0
DEBUG_INSTALL=0
DEBUG_GIT_PULL=0
DEBUG_DOCKER=0

# ANSI colors (only when stdout is a TTY)
if [[ -t 1 ]]; then
  C_RED=$'\033[0;31m'
  C_GREEN=$'\033[0;32m'
  C_YELLOW=$'\033[1;33m'
  C_BLUE=$'\033[0;34m'
  C_BOLD=$'\033[1m'
  C_RESET=$'\033[0m'
else
  C_RED=""; C_GREEN=""; C_YELLOW=""; C_BLUE=""; C_BOLD=""; C_RESET=""
fi

# printf, not echo -e: a backslash in a message, such as one in a shell-quoted
# path, must print as it is.
log_info()    { printf '%s\n' "${C_BLUE}[INFO]${C_RESET} $*"; }
log_success() { printf '%s\n' "${C_GREEN}[OK]${C_RESET} $*"; }
log_warn()    { printf '%s\n' "${C_YELLOW}[WARN]${C_RESET} $*"; }
log_error()   { printf '%s\n' "${C_RED}[ERROR]${C_RESET} $*" >&2; }

print_help() {
  sed -n '/^# bin\/deploy.sh/,/^$/p' "$0" | sed 's/^# \{0,1\}//'
}

parse_args() {
  for arg in "$@"; do
    case "$arg" in
      --non-interactive) NON_INTERACTIVE=1 ;;
      --skip-git-pull)   SKIP_GIT_PULL=1 ;;
      --domain=*)        DOMAIN_ARG="${arg#*=}" ;;
      --health-timeout=*) HEALTH_TIMEOUT="${arg#*=}" ;;
      --diff-only)       DEBUG_DIFF=1 ;;
      --generate=*)      DEBUG_GENERATE="${arg#*=}" ;;
      --resolve-only)    DEBUG_RESOLVE=1 ;;
      --install-only)    DEBUG_INSTALL=1 ;;
      --git-pull-only)   DEBUG_GIT_PULL=1 ;;
      --docker-only)     DEBUG_DOCKER=1 ;;
      -h|--help)         print_help; exit 0 ;;
      *)
        log_error "unknown argument: ${arg}"
        echo "Run '$(basename "$0") --help' for usage." >&2
        exit 1
        ;;
    esac
  done

  # Non-TTY implies non-interactive even if flag not passed.
  # DEPLOY_FORCE_INTERACTIVE=1 disables the auto-flip so that tests can pipe
  # answers to the prompts; never set this in real deployments.
  if [[ ! -t 0 && "${DEPLOY_FORCE_INTERACTIVE:-0}" != "1" ]]; then
    NON_INTERACTIVE=1
  fi
}

# detect_mode -> stdout: upgrade when both .env and config/local.yaml exist,
# install otherwise. Compose bind-mounts config/local.yaml into app and
# worker, so every working install has it; without it, install has not
# finished. Any entry at that path counts, so the empty directory Docker
# creates when compose up ran first does not send every run back to install.
detect_mode() {
  if [[ -f "$ENV_FILE" && -e "${REPO_ROOT}/config/local.yaml" ]]; then
    echo "upgrade"
  else
    echo "install"
  fi
}

# ---- Secret generators ----

generate_secret() {
  local generator="$1"
  case "$generator" in
    openssl_rand_base64_32) openssl rand -base64 32 ;;
    openssl_rand_hex_32)    openssl rand -hex 32 ;;
    *)
      log_error "unknown generator: ${generator}"
      return 1
      ;;
  esac
}

# ---- .env helpers ----

# env_has <env_file> <name> -> exit 0 if the var is set to a non-empty value
env_has() {
  local file="$1"
  local name="$2"
  [[ -f "$file" ]] || return 1
  # Match "NAME=value" where value is non-empty.
  grep -qE "^${name}=.+\$" "$file"
}

# env_names <env_file> -> stdout: one variable name per line (anything before '=')
env_names() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  # Skip blank lines and comments. Only emit lines that look like assignments.
  grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$file" | cut -d'=' -f1
}

# env_append <env_file> <name> <value> — the only writer of .env. Appends,
# creating a missing file with mode 600, and never edits a line in place. A
# hand-edited file whose last line has no newline gets one first, so the new
# assignment does not merge into that line.
env_append() {
  local file="$1"
  local name="$2"
  local value="$3"
  if [[ ! -f "$file" ]]; then
    touch "$file"
    chmod 600 "$file"
  fi
  if [[ -s "$file" && -n "$(tail -c1 "$file")" ]]; then
    echo "" >> "$file"
  fi
  echo "${name}=${value}" >> "$file"
}

# unquote_value <raw> -> stdout: <raw> trimmed of surrounding whitespace with
# one pair of matching surrounding quotes removed. A whitespace-led '#'
# comment after the value is dropped, as Compose drops one from .env.
unquote_value() {
  local value="$1"
  local trimmed="${value#"${value%%[![:space:]]*}"}"
  # 'NAME= # note' is a comment after an empty value, not the value '# note'.
  if [[ "$trimmed" != "$value" && "$trimmed" == "#"* ]]; then
    printf '\n'
    return 0
  fi
  value="$trimmed"
  local quote="${value:0:1}"
  if [[ "$quote" == '"' || "$quote" == "'" ]]; then
    local rest="${value:1}"
    if [[ "$rest" == *"$quote"* ]]; then
      local after="${rest#*"$quote"}"
      after="${after#"${after%%[![:space:]]*}"}"
      if [[ -z "$after" || "$after" == "#"* ]]; then
        printf '%s\n' "${rest%%"$quote"*}"
        return 0
      fi
    fi
  fi
  value="${value%%[[:space:]]#*}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s\n' "$value"
}

# env_get <env_file> <name> -> stdout: the value on the last NAME= line, or
# nothing. Parsed, never sourced or evaled. Use ! env_has to test "absent".
env_get() {
  local file="$1"
  local name="$2"
  [[ -f "$file" ]] || return 0
  local line
  line=$(grep -E "^${name}=" "$file" | tail -n1 || true)
  [[ -n "$line" ]] || return 0
  unquote_value "$(printf '%s' "$line" | cut -d= -f2-)"
}

# resolve_setting <name> <default> -> stdout: the setting as Compose resolves
# it — the shell environment, then .env, then <default>. printenv sees only
# exported variables and tells unset from empty; a variable exported empty
# wins over .env and then falls to <default>, as it does in Compose.
resolve_setting() {
  local name="$1"
  local default="$2"
  local value
  value=$(printenv "$name") || value=$(env_get "$ENV_FILE" "$name")
  printf '%s\n' "${value:-$default}"
}

# env_value_set <env_file> <name> -> exit 0 if <name>'s parsed value is
# non-empty. Unlike env_has, NAME="" and 'NAME= # note' count as absent, as
# they do for Compose's ${NAME:-default}.
env_value_set() {
  [[ -n "$(env_get "$1" "$2")" ]]
}

# standalone_active -> exit 0 if the resolved COMPOSE_PROFILES includes
# 'standalone'.
standalone_active() {
  profiles_include_standalone "$(resolve_setting COMPOSE_PROFILES "")"
}

# profiles_include_standalone <profiles> -> exit 0 if <profiles>, split on
# commas, contains exactly 'standalone'.
profiles_include_standalone() {
  local profiles="$1"
  [[ -n "$profiles" ]] || return 1
  local -a names
  IFS=',' read -r -a names <<< "$profiles"
  local profile
  for profile in "${names[@]}"; do
    [[ "$profile" == "standalone" ]] && return 0
  done
  return 1
}

# local_yaml_domain -> stdout: the top-level domain: of config/local.yaml with
# quotes stripped, or nothing if the file or key is absent. Indented keys
# never match.
local_yaml_domain() {
  local file="${REPO_ROOT}/config/local.yaml"
  [[ -f "$file" ]] || return 0
  local line
  line=$(grep -E '^domain:' "$file" | tail -n1 || true)
  [[ -n "$line" ]] || return 0
  unquote_value "${line#domain:}"
}

# ---- Validation ----
# Each validator reports pass (0) or fail (1) and prints nothing; the caller
# decides whether a failure is fatal and what to log.

# validate_domain <value>: lowercase RFC 1123 hostname. Labels of a-z, 0-9
# and '-', 1-63 characters, neither starting nor ending with '-', joined by
# dots, 253 characters at most. No trailing dot, scheme, port, path,
# userinfo or whitespace, and not all-numeric (an IPv4-shaped name cannot
# get an ACME hostname certificate). Character classes are spelled out so
# the locale cannot widen them.
validate_domain() {
  local value="$1"
  local chars='abcdefghijklmnopqrstuvwxyz0123456789'
  local label_re="^[${chars}]([${chars}-]{0,61}[${chars}])?\$"
  local numeric_re='^[0123456789.]+$'
  [[ -n "$value" && ${#value} -le 253 ]] || return 1
  [[ "$value" =~ $numeric_re ]] && return 1
  local rest="$value"
  local label
  while :; do
    label="${rest%%.*}"
    [[ "$label" =~ $label_re ]] || return 1
    [[ "$rest" == *.* ]] || return 0
    rest="${rest#*.}"
  done
}

# validate_app_port <value>: a bare port, IPv4-address:port or
# [IPv6-address]:port, as APP_PORT is published by docker-compose.yml. An
# IPv6 address must be bracketed and contain a ':'.
validate_app_port() {
  local hex='0123456789abcdefABCDEF'
  local port_re="^([0123456789.]+:|\\[[${hex}.:]*:[${hex}.:]*\\]:)?[0123456789]+\$"
  [[ "$1" =~ $port_re ]]
}

# domain_storable <value>: a stored domain that can be copied between .env
# and config/local.yaml and used for the proxy check — non-empty, with no
# scheme, port or path (':' or '/'), no whitespace, and none of | & \ " ' $,
# which write_local_yaml's sed, YAML quoting or Compose's .env interpolation
# would interpret. Looser than validate_domain on purpose: a stored value
# failing that rule only warns.
domain_storable() {
  local value="$1"
  [[ -n "$value" && "$value" != *[[:space:]]* ]] || return 1
  local ch
  for ch in ':' '/' '|' '&' '\' '"' "'" '$'; do
    [[ "$value" != *"$ch"* ]] || return 1
  done
  return 0
}

# validate_backup_host_dir <value>: an absolute path of letters, digits and
# _ . / - with no // and no '.' or '..' component, whose final component is
# not a symlink, since chown and docker's --mount both follow one. A trailing
# slash is dropped before that check: [ -L link/ ] is false.
validate_backup_host_dir() {
  local path_re='^/[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_./-]+$'
  [[ "$1" =~ $path_re ]] || return 1
  [[ "$1" != *//* && "$1/" != */./* && "$1/" != */../* ]] || return 1
  [[ ! -L "${1%/}" ]]
}

# write_secret_file <name> <value>
write_secret_file() {
  local name="$1"
  local value="$2"
  mkdir -p "$SECRETS_DIR"
  local filename
  filename=$(echo "$name" | tr '[:upper:]' '[:lower:]').txt
  local path="${SECRETS_DIR}/${filename}"
  printf '%s' "$value" > "$path"
  chmod 600 "$path"
}

# ---- Deploy-state helpers ----

# deploy_state_init: ensure the file exists with a header comment.
# If absent and .env exists, seed from .env names (one-time migration for
# instances that pre-date bin/deploy.sh).
deploy_state_init() {
  if [[ -f "$DEPLOY_STATE_FILE" ]]; then
    return 0
  fi
  log_info "Creating ${DEPLOY_STATE_FILE}..."
  {
    echo "# Pavillion deploy state — managed by bin/deploy.sh"
    echo "# Do not edit by hand. Lists secrets ever provisioned on this instance."
  } > "$DEPLOY_STATE_FILE"
  chmod 600 "$DEPLOY_STATE_FILE"
  if [[ -f "$ENV_FILE" ]]; then
    local seeded=0
    while IFS= read -r name; do
      [[ -z "$name" ]] && continue
      echo "$name" >> "$DEPLOY_STATE_FILE"
      seeded=$((seeded+1))
    done < <(env_names "$ENV_FILE")
    if (( seeded > 0 )); then
      log_info "Seeded ${seeded} existing secret name(s) from .env into .deploy-state."
    fi
  fi
}

# deploy_state_has <name> -> exit 0 if name is recorded
deploy_state_has() {
  local name="$1"
  [[ -f "$DEPLOY_STATE_FILE" ]] || return 1
  grep -qxE "${name}" "$DEPLOY_STATE_FILE"
}

# deploy_state_record <name>
deploy_state_record() {
  local name="$1"
  if ! deploy_state_has "$name"; then
    echo "$name" >> "$DEPLOY_STATE_FILE"
  fi
}

# ---- Manifest diff ----

# missing_secrets -> stdout: one NAME|STABILITY per line for each manifest
# entry whose NAME is not set in .env.
missing_secrets() {
  while IFS='|' read -r name generator stability description; do
    [[ -z "$name" ]] && continue
    if ! env_has "$ENV_FILE" "$name"; then
      echo "${name}|${stability}"
    fi
  done < <(parse_manifest "$MANIFEST")
}

# provision_secret <name> <generator> — generate a value, write to .env +
# secrets/, and record the name in .deploy-state.
provision_secret() {
  local name="$1"
  local generator="$2"
  local value
  value=$(generate_secret "$generator")
  env_append "$ENV_FILE" "$name" "$value"
  write_secret_file "$name" "$value"
  deploy_state_record "$name"
}

# resolve_missing: handle each missing secret per the deploy-state-aware
# rubric. Returns 0 on success, 2 if a 'stable' previously-provisioned
# secret is missing in non-interactive mode.
resolve_missing() {
  deploy_state_init

  local failures=0
  # Read missing_secrets via fd 3 so that the interactive `read` below stays
  # bound to stdin (fd 0) — otherwise the prompt would silently consume from
  # the process substitution and the interactive recovery branch would never
  # reach the operator.
  while IFS='|' read -r name stability <&3; do
    [[ -z "$name" ]] && continue
    local generator
    generator=$(manifest_field "$MANIFEST" "$name" "generator")
    local description
    description=$(manifest_field "$MANIFEST" "$name" "description")

    # Case 1: name is NOT in .deploy-state — newly-introduced secret.
    # Auto-generate regardless of stability.
    if ! deploy_state_has "$name"; then
      log_info "Generating ${name} (newly-introduced this version)..."
      provision_secret "$name" "$generator"
      log_success "Generated ${name}"
      continue
    fi

    # Case 2: name IS in .deploy-state — previously-provisioned. Apply the
    # stability rubric.
    case "$stability" in
      regenerable)
        log_warn "Regenerating ${name} (previously provisioned, but missing from .env)..."
        provision_secret "$name" "$generator"
        log_success "Regenerated ${name}"
        ;;
      stable)
        if [[ $NON_INTERACTIVE -eq 1 ]]; then
          log_error "Required secret ${name} was previously provisioned but is missing from .env."
          log_error "  ${description}"
          log_error "  Restore the value from your password manager and add ${name}=<value> to ${ENV_FILE},"
          log_error "  or re-run interactively to choose between paste and regenerate."
          failures=$((failures+1))
        else
          echo ""
          echo "${C_YELLOW}${C_BOLD}Secret ${name} was previously provisioned, but is missing from .env.${C_RESET}"
          echo "  ${description}"
          echo ""
          echo "Options:"
          echo "  1. Paste the existing value (from your password manager)"
          echo "  2. Type GENERATE to accept the documented impact and create a new one"
          echo "  3. Press Ctrl-C to abort"
          echo ""
          read -r -p "Value or GENERATE: " response
          local value
          if [[ "$response" == "GENERATE" ]]; then
            value=$(generate_secret "$generator")
            log_success "Generated new ${name}"
          elif [[ -z "$response" ]]; then
            log_error "Empty response. Aborting."
            failures=$((failures+1))
            continue
          else
            value="$response"
          fi
          env_append "$ENV_FILE" "$name" "$value"
          write_secret_file "$name" "$value"
          deploy_state_record "$name"
        fi
        ;;
      *)
        log_error "unknown stability '${stability}' for ${name}"
        failures=$((failures+1))
        ;;
    esac
  done 3< <(missing_secrets)

  if [[ $failures -gt 0 ]]; then
    return 2
  fi
  return 0
}

# ---- Install-mode helpers ----

# prompt_domain: emit the desired domain on stdout. If DOMAIN_ARG is set
# (via --domain=), use it. Otherwise prompt interactively, or fail in
# non-interactive mode.
prompt_domain() {
  if [[ -n "$DOMAIN_ARG" ]]; then
    echo "$DOMAIN_ARG"
    return 0
  fi
  if [[ $NON_INTERACTIVE -eq 1 ]]; then
    log_error "Install mode requires --domain=<value> in non-interactive mode."
    return 1
  fi
  local response
  read -r -p "Enter your domain name (e.g., events.example.org): " response
  if [[ -z "$response" ]]; then
    log_error "Domain name is required."
    return 1
  fi
  echo "$response"
}

# require_local_yaml_not_directory: return 1, with the remedy, when
# config/local.yaml is a directory — what Docker creates for the bind mount
# when docker compose up runs before the file exists. The remedy removes the
# app and worker containers first: a container keeps the directory mount it was
# created with, and docker compose up restarts it rather than replacing it, so
# it cannot start once config/local.yaml is a file. Writes and removes nothing.
require_local_yaml_not_directory() {
  local target="${REPO_ROOT}/config/local.yaml"
  [[ -d "$target" ]] || return 0
  # Quoted, so the commands can be pasted whatever the install path contains.
  log_error "config/local.yaml is a directory, not a file. Docker creates one when docker compose up"
  log_error "  runs before config/local.yaml exists."
  log_error "  1. Remove the containers that run created. This deletes no data: the database, media"
  log_error "     and backups are in Docker volumes, which stay."
  log_error "       cd $(printf '%q' "$REPO_ROOT") && docker compose rm --stop --force app worker"
  log_error "  2. Remove the directory:"
  log_error "       rmdir $(printf '%q' "$target")"
  log_error "  3. Then re-run bin/deploy.sh."
  return 1
}

# write_local_yaml <domain>: copy config/local.yaml.example to
# config/local.yaml with the placeholder domain substituted. Leaves any
# existing config/local.yaml file untouched (warns), and errors if the path
# is a directory, the example file is missing or the copy fails. The copy is
# written to a temporary file beside it and renamed into place, so a failed or
# interrupted run never leaves a partial config/local.yaml, which detect_mode
# would take for a finished install.
write_local_yaml() {
  local domain="$1"
  local tmp leftover
  local example="${REPO_ROOT}/config/local.yaml.example"
  local target="${REPO_ROOT}/config/local.yaml"

  require_local_yaml_not_directory || return 1

  if [[ -f "$target" ]]; then
    log_warn "config/local.yaml already exists. Leaving it untouched."
    return 0
  fi

  if [[ ! -f "$example" ]]; then
    log_error "config/local.yaml.example not found at ${example}"
    return 1
  fi

  # Temporary files an interrupted run left behind: only the six characters
  # mktemp writes below, so an editor's swap file or a .bak copy is kept.
  for leftover in "${REPO_ROOT}"/config/.local.yaml.??????; do
    if [[ -f "$leftover" && ! -L "$leftover" ]]; then rm -f -- "$leftover"; fi
  done

  if ! tmp=$(mktemp "${REPO_ROOT}/config/.local.yaml.XXXXXX"); then
    log_error "Could not write config/local.yaml at ${target}"
    return 1
  fi
  # Substitute the placeholder domain. Use | as the sed delimiter to avoid
  # conflict with domains containing slashes.
  #
  # Mode 600, like .env and secrets/: operators put SMTP and database
  # credentials in this file. Owner-only is the starting point: when the
  # container user is not the owner, ensure_local_yaml_readable gives its
  # group read access before the start.
  if ! sed "s|pavillion.example.org|${domain}|g" "$example" > "$tmp" \
    || ! chmod 600 "$tmp" \
    || ! mv -- "$tmp" "$target"; then
    rm -f -- "$tmp"
    log_error "Could not write config/local.yaml at ${target}"
    return 1
  fi
  log_success "Created config/local.yaml with domain '${domain}'"
}

# ---- Instance domain ----

# log_invalid_domain_input <value> <origin>: the error for new input that
# fails validate_domain.
log_invalid_domain_input() {
  log_error "Invalid domain '${1}' from ${2}."
  log_error "  DOMAIN must be a lowercase hostname such as events.example.org: letters, digits, '-' and '.',"
  log_error "  with no scheme, port, path or trailing dot."
}

# domain_in_shell -> exit 0 if the shell environment exports DOMAIN, even
# empty. Compose then ignores .env's DOMAIN, so that is where to change it.
domain_in_shell() {
  printenv DOMAIN >/dev/null
}

# resolve_instance_domain [install]: set INSTANCE_DOMAIN to the one domain
# this run uses — DOMAIN as Compose resolves it (shell, then .env), then
# config/local.yaml's domain:, then, in install mode only, --domain or the
# prompt. Other sources that differ from the kept value are named in one
# warning, and no file is rewritten. New input (flag or prompt) failing
# validate_domain returns 1; a stored value failing it warns and is used as
# is. Writes nothing. Logs to stdout, so call it directly, never in $(...).
resolve_instance_domain() {
  local mode="${1:-}"
  DOMAIN_RESOLVED=1
  INSTANCE_DOMAIN=""
  INSTANCE_DOMAIN_SOURCE=""

  if [[ "$mode" == install && -n "$DOMAIN_ARG" ]] && ! validate_domain "$DOMAIN_ARG"; then
    log_invalid_domain_input "$DOMAIN_ARG" "--domain"
    return 1
  fi

  local shell_value env_value yaml_value
  shell_value=$(printenv DOMAIN || true)
  env_value=$(env_get "$ENV_FILE" DOMAIN)
  yaml_value=$(local_yaml_domain)

  local value source=""
  value=$(resolve_setting DOMAIN "")
  if [[ -n "$value" ]] && domain_in_shell; then
    source="DOMAIN in the shell environment"
  elif [[ -n "$value" ]]; then
    source="DOMAIN in .env"
  elif [[ -n "$yaml_value" ]]; then
    value="$yaml_value"
    source="domain: in config/local.yaml"
  fi

  if [[ -n "$value" ]]; then
    local -a others=("$shell_value" "$env_value" "$yaml_value" "$DOMAIN_ARG")
    local -a labels=("DOMAIN in the shell environment" "DOMAIN in .env" "domain: in config/local.yaml" "--domain")
    local i differing=""
    for i in 0 1 2 3; do
      if [[ -n "${others[$i]}" && "${others[$i]}" != "$value" ]]; then
        differing="${differing}, '${others[$i]}' (${labels[$i]})"
      fi
    done
    if [[ -n "$differing" ]]; then
      log_warn "Domain settings disagree: keeping '${value}' (${source}) over ${differing#, }. No file is rewritten; make them agree by hand if the kept value is wrong."
    fi
    if ! validate_domain "$value"; then
      log_warn "The domain '${value}' (${source}) is not a lowercase hostname such as events.example.org. Using it as is."
    fi
    INSTANCE_DOMAIN="$value"
    INSTANCE_DOMAIN_SOURCE="$source"
    return 0
  fi

  [[ "$mode" == install ]] || return 0
  local input
  input=$(prompt_domain) || return 1
  if ! validate_domain "$input"; then
    log_invalid_domain_input "$input" "the domain prompt"
    return 1
  fi
  INSTANCE_DOMAIN="$input"
  INSTANCE_DOMAIN_SOURCE="--domain or the prompt"
  return 0
}

# require_storable_domain <value> <source>: return 3, with an explanation,
# when a stored domain cannot be copied between files or used by the proxy.
require_storable_domain() {
  domain_storable "$1" && return 0
  log_error "The domain '${1}' (${2}) is not a bare hostname: it contains a scheme, port, path,"
  log_error "  whitespace, a quote or one of | & \$ and cannot be used for the bundled proxy or copied to another file."
  log_error "  Set it to the hostname alone, e.g. DOMAIN=events.example.org in ${ENV_FILE}"
  log_error "  and domain: \"events.example.org\" in config/local.yaml, then re-run bin/deploy.sh."
  return 3
}

# require_install_domain_storable: return 3 when INSTANCE_DOMAIN is about to
# be copied to .env or config/local.yaml and fails require_storable_domain.
# Writes nothing, so run_install can check before its first write.
require_install_domain_storable() {
  if env_value_set "$ENV_FILE" DOMAIN && [[ -f "${REPO_ROOT}/config/local.yaml" ]]; then
    return 0
  fi
  require_storable_domain "$INSTANCE_DOMAIN" "$INSTANCE_DOMAIN_SOURCE"
}

# write_install_domain: append INSTANCE_DOMAIN to .env unless .env already
# sets a non-empty DOMAIN.
write_install_domain() {
  if env_value_set "$ENV_FILE" DOMAIN; then
    return 0
  fi
  env_append "$ENV_FILE" DOMAIN "$INSTANCE_DOMAIN"
  log_success "Wrote DOMAIN=${INSTANCE_DOMAIN} to .env"
}

# write_standalone_profile: when the shell environment enables the standalone
# profile and .env sets no COMPOSE_PROFILES, append COMPOSE_PROFILES=standalone
# so later runs keep managing the bundled proxy. An .env that sets
# COMPOSE_PROFILES is never changed; a list there without standalone warns.
write_standalone_profile() {
  local profiles stored
  profiles=$(printenv COMPOSE_PROFILES) || return 0
  profiles_include_standalone "$profiles" || return 0
  if env_value_set "$ENV_FILE" COMPOSE_PROFILES; then
    stored=$(env_get "$ENV_FILE" COMPOSE_PROFILES)
    if ! profiles_include_standalone "$stored"; then
      log_warn "The shell enables the standalone profile, but ${ENV_FILE} sets COMPOSE_PROFILES=${stored}: the next run without the shell's COMPOSE_PROFILES will not manage the bundled proxy. To keep it, change that line to COMPOSE_PROFILES=${stored},standalone."
    fi
    return 0
  fi
  env_append "$ENV_FILE" COMPOSE_PROFILES standalone
  log_success "Wrote COMPOSE_PROFILES=standalone to .env"
  return 0
}

# backfill_domain: on upgrade, with the standalone profile active and no
# non-empty DOMAIN in .env, append config/local.yaml's domain so the bundled
# proxy learns it. An .env that sets DOMAIN is never changed.
backfill_domain() {
  standalone_active || return 0
  if env_value_set "$ENV_FILE" DOMAIN; then
    return 0
  fi
  local yaml_value
  yaml_value=$(local_yaml_domain)
  [[ -n "$yaml_value" ]] || return 0
  require_storable_domain "$yaml_value" "domain: in config/local.yaml" || return $?
  env_append "$ENV_FILE" DOMAIN "$yaml_value"
  log_info "Added DOMAIN=${yaml_value} to .env from config/local.yaml for the bundled proxy."
  return 0
}

# require_proxy_domain: with the standalone profile active, return 3 unless
# the DOMAIN Compose hands the bundled proxy is set, usable, and names the
# same host, ignoring ASCII case, as config/local.yaml's domain:, which the
# app reads. INSTANCE_DOMAIN cannot stand in for DOMAIN here: it falls back
# to config/local.yaml, while Compose falls back to localhost. Rewrites
# nothing. Resolves the domain when no earlier step has, as on the
# --docker-only path.
require_proxy_domain() {
  if [[ $DOMAIN_RESOLVED -eq 0 ]]; then
    resolve_instance_domain || return $?
  fi
  standalone_active || return 0

  local proxy_value yaml_value where="$ENV_FILE"
  proxy_value=$(resolve_setting DOMAIN "")
  yaml_value=$(local_yaml_domain)
  if domain_in_shell; then
    where="the shell environment"
  fi

  # Checked first, so the messages below never suggest an unusable value.
  if [[ -n "$yaml_value" ]]; then
    require_storable_domain "$yaml_value" "domain: in config/local.yaml" || return $?
  fi
  if [[ -z "$proxy_value" ]]; then
    log_error "The standalone profile is active (COMPOSE_PROFILES), but no domain is set for its proxy."
    log_error "  Set DOMAIN=${yaml_value:-<your domain>} in ${where} and re-run bin/deploy.sh."
    return 3
  fi
  require_storable_domain "$proxy_value" "DOMAIN in ${where}" || return $?

  # Letters are spelled out so the locale cannot widen them.
  local upper='ABCDEFGHIJKLMNOPQRSTUVWXYZ' lower='abcdefghijklmnopqrstuvwxyz'
  local proxy_host yaml_host
  proxy_host=$(printf '%s' "$proxy_value" | tr "$upper" "$lower")
  yaml_host=$(printf '%s' "$yaml_value" | tr "$upper" "$lower")
  if [[ -n "$yaml_host" && "$proxy_host" != "$yaml_host" ]]; then
    log_error "The bundled proxy (Caddy) would serve '${proxy_value}' (DOMAIN in ${where}), but the app answers as '${yaml_value}' (domain: in config/local.yaml). No file was rewritten."
    log_error "  Set DOMAIN=${yaml_value} in ${where} (config/local.yaml's domain is the instance's identity), then re-run bin/deploy.sh."
    return 3
  fi
  return 0
}

# write_install_backup_host_dir: append BACKUP_HOST_DIR to .env unless .env
# already sets it — the shell's value when it has one, so a later run without
# it binds the same directory, or this repository's backups/.
write_install_backup_host_dir() {
  if env_value_set "$ENV_FILE" BACKUP_HOST_DIR; then
    return 0
  fi
  local dir
  dir=$(resolve_setting BACKUP_HOST_DIR "${REPO_ROOT}/backups")
  env_append "$ENV_FILE" BACKUP_HOST_DIR "$dir"
  log_success "Wrote BACKUP_HOST_DIR=${dir} to .env"
}

# run_install: install flow, also the one that finishes an install an
# earlier run left incomplete. It asks first and writes second: the domain and
# the backups path are resolved and checked before any file is written, so a
# run that has no usable one leaves nothing behind. Then, in this order, the
# missing secrets, DOMAIN, COMPOSE_PROFILES and BACKUP_HOST_DIR in .env, and
# config/local.yaml last — so a run stopped before config/local.yaml has
# already stored the domain in .env, and the re-run recovers it without
# --domain. Every step writes only what is absent; nothing already written is
# regenerated.
run_install() {
  log_info "Install mode. Writing whatever secrets, settings and config/local.yaml are missing."

  resolve_instance_domain install || return $?
  require_install_domain_storable || return $?
  require_local_yaml_not_directory || return $?
  require_backup_host_dir "${REPO_ROOT}/backups" || return $?

  resolve_missing || return $?
  write_install_domain
  write_standalone_profile
  write_install_backup_host_dir
  write_local_yaml "$INSTANCE_DOMAIN" || return $?

  log_success "Install phase complete."
  return 0
}

# ---- Upgrade-mode helpers ----

# check_working_tree_clean: exit 0 if the repo is a git checkout with no
# uncommitted changes; non-zero otherwise.
check_working_tree_clean() {
  if ! git -C "$REPO_ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    log_error "${REPO_ROOT} is not a git repository."
    return 1
  fi
  if [[ -n "$(git -C "$REPO_ROOT" status --porcelain)" ]]; then
    log_error "working tree is not clean. Commit or stash changes before upgrading:"
    git -C "$REPO_ROOT" status --short >&2
    return 1
  fi
  return 0
}

# run_git_pull: honor --skip-git-pull, otherwise verify a clean tree and
# fast-forward pull. Returns:
#   0 on success or skip
#   1 on git pull failure (e.g., not fast-forward)
#   3 on safety check failure (dirty tree, not a git repo)
run_git_pull() {
  if [[ $SKIP_GIT_PULL -eq 1 ]]; then
    log_info "Skipping git pull (--skip-git-pull)."
    return 0
  fi
  if ! check_working_tree_clean; then
    return 3
  fi
  log_info "Running git pull..."
  if ! git -C "$REPO_ROOT" pull --ff-only; then
    log_error "git pull failed. Resolve the conflict manually and re-run."
    return 1
  fi
  log_success "git pull complete."
  return 0
}

# ---- Docker-mode helpers ----

# run_docker_pull: fetch updated images.
run_docker_pull() {
  log_info "Pulling images..."
  if ! (cd "$REPO_ROOT" && docker compose pull); then
    log_error "docker compose pull failed."
    log_error "If the disk is full, see ${DISK_ALERT_GUIDE_URL}"
    return 1
  fi
  log_success "Images pulled."
  return 0
}

# run_docker_up: bring containers up in detached mode.
run_docker_up() {
  log_info "Starting containers..."
  if ! (cd "$REPO_ROOT" && docker compose up -d --remove-orphans); then
    log_error "docker compose up failed."
    return 1
  fi
  log_success "Containers started."
  return 0
}

# APP_PORT's default, identical to docker-compose.yml's ${APP_PORT:-...}.
# If the two differ, the health poll targets a port nothing publishes.
APP_PORT_DEFAULT="127.0.0.1:3000"

# require_app_port: return 1, naming the variable and the accepted forms,
# unless APP_PORT as Compose resolves it passes validate_app_port.
require_app_port() {
  local value
  value=$(resolve_setting APP_PORT "$APP_PORT_DEFAULT")
  validate_app_port "$value" && return 0
  log_error "APP_PORT='${value}' is not a port Compose can publish the app on."
  log_error "  Set APP_PORT (shell or ${ENV_FILE}) to a bare port such as 3000, an address and port"
  log_error "  such as ${APP_PORT_DEFAULT}, or a bracketed IPv6 address and port such as [::1]:3000."
  return 1
}

# ---- Backups directory ----

# BACKUP_HOST_DIR's default, identical to docker-compose.yml's
# ${BACKUP_HOST_DIR:-...}. If the two differ, the script prepares a directory
# the pavillion-backups volume does not bind.
DEFAULT_BACKUP_HOST_DIR="/opt/pavillion/backups"

# The volume's name, fixed in docker-compose.yml.
BACKUP_VOLUME="pavillion-backups"

# The uid of the image's pavillion user, which the worker runs as.
CONTAINER_UID=1001

# The gid of the image's pavillion group, that user's only group.
CONTAINER_GID=1001

# require_backup_host_dir [default]: return 1, naming the variable and the
# accepted form, when BACKUP_HOST_DIR as Compose resolves it, or [default] if
# it is unset, fails validate_backup_host_dir. With neither, return 0: the
# path is then Compose's own default, which an operator may have replaced
# with a symlink to a larger disk.
require_backup_host_dir() {
  local value
  value=$(resolve_setting BACKUP_HOST_DIR "${1:-}")
  [[ -n "$value" ]] || return 0
  validate_backup_host_dir "$value" && return 0
  log_error "BACKUP_HOST_DIR='${value}' is not a path the backups volume can use."
  log_error "  Put a valid BACKUP_HOST_DIR in ${ENV_FILE} (or the shell) and run the same command again:"
  log_error "  an absolute path such as /srv/pavillion/backups, using only letters, digits and _ . / -,"
  log_error "  with no '.' or '..' part, no '//', and not itself a symlink."
  return 1
}

# require_creatable_backup_dir <dir>: return 0 when the missing <dir> is
# inside REPO_ROOT and its parent exists, 1 when only the parent is missing,
# 3 when <dir> is outside. Paths are compared with symlinks resolved, so one
# inside the tree cannot lead the chown out of it; a parent that cannot be
# resolved is compared as written.
require_creatable_backup_dir() {
  local dir="$1"
  local root parent
  root=$(cd -P -- "$REPO_ROOT" && pwd -P) || return 1
  if parent=$(cd -P -- "$(dirname -- "$dir")" 2>/dev/null && pwd -P); then
    [[ "${parent%/}/${dir##*/}" == "$root"/* ]] && return 0
  elif [[ "$dir" == "$REPO_ROOT"/* || "$dir" == "$root"/* ]]; then
    log_error "Could not create the backups directory ${dir}: $(dirname -- "$dir") does not exist."
    log_error "  Create it, or change BACKUP_HOST_DIR, and re-run bin/deploy.sh."
    return 1
  fi
  log_error "The backups directory ${dir} does not exist, and bin/deploy.sh only creates one inside ${REPO_ROOT}."
  log_error "  Either add BACKUP_HOST_DIR=${REPO_ROOT}/backups to ${ENV_FILE}, or create the directory yourself:"
  log_error "    sudo install -d -m 2750 -o ${CONTAINER_UID} -g \"\$(id -g)\" ${dir}"
  log_error "  Then re-run bin/deploy.sh."
  return 3
}

# worker_image -> stdout: the application image Compose runs worker from.
# `docker compose config --images worker` also lists the images of worker's
# dependencies, so the application's is picked out by name.
worker_image() {
  local images image
  images=$(cd "$REPO_ROOT" && docker compose config --images worker) || return 1
  images=$(printf '%s\n' "$images" | grep -E '/pavillion[:@]') || return 1
  image="${images%%$'\n'*}"
  validate_repository "$(image_ref_repository "$image")" || return 1
  printf '%s\n' "$image"
}

# path_container <rw|ro> <path> <docker run argument ...>: run a one-off
# container that sees nothing but <path>, a file or a directory, mounted at /b
# writable or read-only, with no network, no capabilities and a read-only
# root. --mount, unlike -v, fails on a missing source instead of creating it.
# --log-driver none keeps the output out of the Docker daemon's logs, which
# would otherwise get a copy of any file the container prints, whatever the
# caller does with the output here.
path_container() {
  local access="$1" path="$2"
  shift 2
  local mount="type=bind,src=${path},dst=/b"
  if [[ "$access" == ro ]]; then mount="${mount},readonly"; fi
  docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges --read-only \
    --log-driver none --mount "$mount" "$@"
}

# chown_backup_dir <dir> <gid> <image>: give <dir> to the container user and
# <gid> — directly as root, or as the container user's own uid (the
# provisioned deploy user); otherwise through a root container, since an
# operator who can deploy can already run one and needs no sudo.
chown_backup_dir() {
  local dir="$1" gid="$2" image="$3"
  local uid
  uid=$(id -u)
  if [[ "$uid" == 0 || "$uid" == "$CONTAINER_UID" ]]; then
    chown "${CONTAINER_UID}:${gid}" "$dir"
  else
    path_container rw "$dir" --user 0 --cap-add CHOWN --entrypoint chown \
      "$image" "${CONTAINER_UID}:${gid}" /b
  fi
}

# discard_backup_dir <dir>: remove the directory this run created and could
# not finish, so that a re-run does not find it and take it for a working
# one. Removing it needs write access to its parent only, which creating it
# did too. Says what to do if even that fails.
discard_backup_dir() {
  rmdir -- "$1" && return 0
  log_error "  Could not remove ${1} either. Remove it before re-running bin/deploy.sh: sudo rm -r ${1}"
}

# other_group_members <gid>: print, on one line joined by ", ", the accounts
# other than the invoking user that are in group <gid>, whether listed as
# members or having it as their primary group. Prints nothing when there are
# none, or on a host with no getent.
other_group_members() {
  local gid="$1"
  command -v getent >/dev/null || return 0
  local operator members
  operator="${SUDO_USER:-$(id -un)}"
  # A group's member list leaves out accounts that have it as their primary
  # group, so those come from passwd; below uid 1000 they are system accounts.
  members=$({
    getent group "$gid" | cut -d: -f4 | tr ',' '\n'
    getent passwd | awk -F: -v gid="$gid" '$4 == gid && $3 >= 1000 { print $1 }'
  } | grep -vFx -- "$operator" | grep . | sort -u | tr '\n' ' ') || true
  if [[ -n "$members" ]]; then
    members="${members% }"
    printf '%s\n' "${members// /, }"
  fi
  return 0
}

# warn_backup_dir_readers <gid>: name the accounts other than the invoking
# user that can read the database dumps through the new directory's owner or
# group. Dumps are world-readable files; the directory's mode is what keeps
# everyone else out. Silent on a host with no getent.
warn_backup_dir_readers() {
  local gid="$1"
  command -v getent >/dev/null || return 0
  local operator owner members
  operator="${SUDO_USER:-$(id -un)}"
  owner=$(getent passwd "$CONTAINER_UID" | cut -d: -f1) || true
  if [[ -n "$owner" && "$owner" != "$operator" ]]; then
    log_warn "Database backups are owned by uid ${CONTAINER_UID}, which on this host is the account '${owner}': it can read them."
  fi
  members=$(other_group_members "$gid")
  if [[ -n "$members" ]]; then
    log_warn "Database backups are readable by group ${gid}, which other accounts on this host belong to: ${members}."
  fi
  return 0
}

# ensure_backup_dir: make sure the directory the pavillion-backups volume
# binds exists before the stack starts; docker compose up fails without it.
# An existing one is never touched. A missing one inside REPO_ROOT is
# created, handed to the container user and tested by writing to it as that
# user, or removed again (exit 1). A missing one elsewhere is the operator's
# to create (exit 3). Runs after the pull, so the worker image is local.
ensure_backup_dir() {
  local dir
  dir=$(resolve_setting BACKUP_HOST_DIR "$DEFAULT_BACKUP_HOST_DIR")
  dir="${dir%/}"
  if [[ -e "$dir" || -L "$dir" ]]; then
    return 0
  fi
  require_creatable_backup_dir "$dir" || return $?
  local image
  if ! image=$(worker_image); then
    log_error "Could not tell which image the worker runs (docker compose config --images worker)."
    log_error "  The backups directory ${dir} was not created."
    return 1
  fi

  # Created at 750, so it is never more open than its final mode. Setgid, which
  # makes each dump inherit the directory's group, needs its own chmod: the
  # uutils mkdir of Ubuntu 26.04 silently drops it from -m.
  if ! mkdir -m 750 -- "$dir"; then
    log_error "Could not create the backups directory ${dir}."
    return 1
  fi
  if ! chmod 2750 "$dir"; then
    log_error "Could not set the mode of the backups directory ${dir} to 2750."
    discard_backup_dir "$dir"
    return 1
  fi
  local gid="${SUDO_GID:-$(id -g)}"
  if ! chown_backup_dir "$dir" "$gid" "$image"; then
    log_error "Could not set the owner of the backups directory ${dir} to ${CONTAINER_UID}:${gid}."
    discard_backup_dir "$dir"
    return 1
  fi
  if ! path_container rw "$dir" --user "$CONTAINER_UID" --entrypoint sh \
    "$image" -c 'touch /b/.write-test && rm /b/.write-test'; then
    log_error "The container user (uid ${CONTAINER_UID}) could not write to the backups directory ${dir}."
    discard_backup_dir "$dir"
    return 1
  fi
  log_success "Created the backups directory ${dir}"
  warn_backup_dir_readers "$gid"
  return 0
}

# backup_volume_device -> stdout: the host path, or other device, the existing
# backups volume binds, without a trailing slash; empty for a volume that binds
# none. Fails when there is no such volume.
backup_volume_device() {
  local device
  device=$(docker volume inspect "$BACKUP_VOLUME" --format '{{ index .Options "device" }}' 2>/dev/null) || return 1
  printf '%s\n' "${device%/}"
}

# record_backup_host_dir_for_stale_volume <device>: with no BACKUP_HOST_DIR,
# recognize the volume an older version's failed run left — bound to the
# default path, with nothing there for it to bind — and append
# BACKUP_HOST_DIR=<this repository>/backups to .env, as an install does.
# Exits 1 for that repository path failing validate_backup_host_dir, and
# writes nothing for any other volume, or when .env sets a BACKUP_HOST_DIR
# that the shell exports empty.
record_backup_host_dir_for_stale_volume() {
  local default="${DEFAULT_BACKUP_HOST_DIR%/}"
  if [[ "$1" != "$default" || -e "$default" || -L "$default" ]] || env_value_set "$ENV_FILE" BACKUP_HOST_DIR; then
    return 0
  fi
  local dir="${REPO_ROOT}/backups"
  require_backup_host_dir "$dir" || return $?
  env_append "$ENV_FILE" BACKUP_HOST_DIR "$dir" || return 1
  log_info "Added BACKUP_HOST_DIR=${dir} to .env: the ${BACKUP_VOLUME} volume points at ${default}, which does not exist."
}

# require_backup_volume_device <device> <dir>: return 3, with the check and
# the fix, when the backups volume binds <device> and not <dir>. Removing a
# volume is left to the operator: this script cannot tell what else uses it.
require_backup_volume_device() {
  local device="$1" dir="${2%/}"
  [[ "$device" != "$dir" ]] || return 0
  local removal="Removing it does not delete the files in ${device}."
  if [[ -z "$device" ]]; then
    removal="It is not bound to a directory, so removing it deletes any backups it holds: copy them out first."
  fi
  log_error "The Docker volume ${BACKUP_VOLUME} points at ${device:-no host path}, but BACKUP_HOST_DIR is ${dir}."
  log_error "  A volume keeps the path it was created with, so backups would not go to ${dir}."
  log_error "  Confirm that nothing but this instance's worker uses the volume:"
  log_error "    docker ps -a --filter volume=${BACKUP_VOLUME}"
  log_error "  If the worker is listed, remove its container first: docker compose rm --stop --force worker"
  log_error "  Then remove the volume. ${removal}"
  log_error "    docker volume rm ${BACKUP_VOLUME}"
  log_error "  Then re-run bin/deploy.sh."
  return 3
}

# prepare_backups: get the backups volume and directory ready for the start.
# With no volume yet, only the directory needs to exist. With one, it must
# bind BACKUP_HOST_DIR (exit 3). With one and no BACKUP_HOST_DIR, the volume
# is one the operator set up — NFS, another disk, a cloud driver — and is
# left alone, unless record_backup_host_dir_for_stale_volume sets the key.
prepare_backups() {
  local device dir
  if device=$(backup_volume_device); then
    if [[ -z "$(resolve_setting BACKUP_HOST_DIR "")" ]]; then
      record_backup_host_dir_for_stale_volume "$device" || return $?
    fi
    dir=$(resolve_setting BACKUP_HOST_DIR "")
    [[ -n "$dir" ]] || return 0
    require_backup_volume_device "$device" "$dir" || return $?
  fi
  ensure_backup_dir
}

# ---- config/local.yaml access ----

# check_container_can_read <file> <image>: return 0 when the image's own user,
# which app and worker run as, can read <file>, and 1 when it cannot. Return 2,
# with Docker's own error, when the check did not run: only cat's exit 1 says
# anything about the file. The file's contents are discarded, never shown.
check_container_can_read() {
  local errors status=0
  errors=$(path_container ro "$1" --entrypoint cat "$2" /b 2>&1 >/dev/null) || status=$?
  if (( status <= 1 )); then return "$status"; fi
  log_error "Could not check whether the container user can read config/local.yaml: docker run exited ${status}."
  if [[ -n "$errors" ]]; then printf '%s\n' "$errors" >&2; fi
  log_error "  This is a problem running the check, not with the file. Fix it and re-run bin/deploy.sh."
  return 2
}

# chgrp_local_yaml <file> <image>: set <file>'s group to the container's —
# directly as root, otherwise through a root container, since an ordinary
# account cannot give a file to a group it is not in.
chgrp_local_yaml() {
  local file="$1" image="$2"
  if [[ "$(id -u)" == 0 ]]; then
    chgrp "$CONTAINER_GID" "$file"
  else
    path_container rw "$file" --user 0 --cap-add CHOWN --entrypoint chgrp \
      "$image" "$CONTAINER_GID" /b
  fi
}

# log_local_yaml_unreadable <file> <reason>: the error for a config/local.yaml
# the container user cannot read, with the file's state and the commands that
# do by hand what ensure_local_yaml_readable does. Those commands act on a
# symlink's target, so for a symlink the target's state is shown too.
log_local_yaml_unreadable() {
  local file="$1" reason="$2" quoted
  quoted=$(printf '%q' "$file")
  log_error "The container user (uid ${CONTAINER_UID}) cannot read config/local.yaml, so the app would not start."
  log_error "  ${reason}"
  log_error "    $(ls -ld "$file")"
  if [[ -L "$file" ]]; then
    log_error "  Its target's owner, group and mode:"
    log_error "    $(ls -ldL "$file")"
  fi
  log_error "  Give group ${CONTAINER_GID} read access to it:"
  log_error "    sudo chmod g= ${quoted}"
  log_error "    sudo chgrp ${CONTAINER_GID} ${quoted}"
  log_error "    sudo chmod g=r ${quoted}"
  log_error "  Then re-run bin/deploy.sh."
}

# ensure_local_yaml_readable: make sure the container user can read
# config/local.yaml before the stack starts. A readable file is never
# changed. Otherwise it keeps its owner and gets group CONTAINER_GID with
# read access only, or the run stops (exit 1). A symlink is never repaired:
# this script changes the access of this file only, not of whatever a link
# points at. Runs after the pull, so the worker image is local.
ensure_local_yaml_readable() {
  local file="${REPO_ROOT}/config/local.yaml"
  [[ -e "$file" ]] || return 0
  local image
  if ! image=$(worker_image); then
    log_error "Could not tell which image the worker runs (docker compose config --images worker)."
    log_error "  Whether the container user can read config/local.yaml was not checked."
    return 1
  fi

  local readable=0
  check_container_can_read "$file" "$image" || readable=$?
  if (( readable == 2 )); then return 1; fi
  if (( readable == 0 )); then
    local listing
    listing=$(ls -ldL "$file")
    if [[ "${listing:7:1}" == r ]]; then
      log_warn "Every account on this host can read config/local.yaml, which may hold credentials. To stop that: chmod o-r $(printf '%q' "$file"), then re-run bin/deploy.sh, which checks that the app can still read it."
    fi
    return 0
  fi

  if [[ -L "$file" ]]; then
    log_local_yaml_unreadable "$file" \
      "config/local.yaml is a symlink, and bin/deploy.sh does not follow it. The commands below act on its target."
    return 1
  fi
  # Group access is removed before the group changes, so the old access never
  # carries over to group 1001.
  if ! chmod g= "$file"; then
    log_local_yaml_unreadable "$file" "Could not remove its group's access."
    return 1
  fi
  if ! chgrp_local_yaml "$file" "$image"; then
    log_local_yaml_unreadable "$file" "Could not set its group to ${CONTAINER_GID}."
    return 1
  fi
  if ! chmod g=r "$file"; then
    log_local_yaml_unreadable "$file" "Could not give its group read access."
    return 1
  fi
  readable=0
  check_container_can_read "$file" "$image" || readable=$?
  case "$readable" in
    0) log_success "Gave the container user (group ${CONTAINER_GID}) read access to config/local.yaml" ;;
    1) log_local_yaml_unreadable "$file" "It is still unreadable after setting its group to ${CONTAINER_GID} with read access." ;;
  esac
  # The group has read access by now, whatever the second check said.
  local members
  members=$(other_group_members "$CONTAINER_GID")
  if [[ -n "$members" ]]; then
    log_warn "config/local.yaml is readable by group ${CONTAINER_GID}, which other accounts on this host belong to: ${members}."
  fi
  (( readable == 0 ))
}

# poll_health <timeout_seconds>: poll the app's /health on the address
# docker-compose.yml publishes it at until curl returns success or the timeout
# expires. APP_PORT, read as Compose resolves it (shell, then .env), may be a
# bare port (polled on localhost) or address:port (polled on that address);
# unset, it is the compose default. Returns 0 on success, 4 on timeout.
poll_health() {
  local timeout="$1"
  local bind
  bind=$(resolve_setting APP_PORT "$APP_PORT_DEFAULT")
  local host="localhost"
  local port="$bind"
  if [[ "$bind" == *:* ]]; then
    host="${bind%:*}"
    port="${bind##*:}"
  fi
  local url="http://${host}:${port}/health"
  log_info "Polling ${url} for up to ${timeout}s..."

  local elapsed=0
  local interval=2
  while (( elapsed < timeout )); do
    if curl -sS -f -o /dev/null "${url}"; then
      log_success "Health check passed."
      return 0
    fi
    sleep "$interval"
    elapsed=$((elapsed + interval))
  done
  log_error "Health check timed out after ${timeout}s."
  log_error "Tail of 'docker compose logs app':"
  (cd "$REPO_ROOT" && docker compose logs --tail=50 app) || true
  return 4
}

# poll_proxy <timeout_seconds>: with the app healthy and the standalone
# profile active, poll https://<INSTANCE_DOMAIN>/health through the bundled
# proxy until curl succeeds or the timeout expires. --resolve pins the
# connection to this host's port 443, so hosts without hairpin NAT do not
# fail falsely, while SNI and certificate verification stay those of the
# real domain: success needs a certificate the ACME challenge could only
# have issued if DNS and ports 80/443 reach this host. Verification is never
# disabled; a staging or internal CA is trusted through curl's own
# CURL_CA_BUNDLE. Returns 0 on success, 5 on timeout, leaving the stack up.
poll_proxy() {
  local timeout="$1"
  local domain="$INSTANCE_DOMAIN"
  local url="https://${domain}/health"
  log_info "Polling ${url} through the bundled proxy for up to ${timeout}s..."

  # Bounded by the clock rather than an attempt count: one attempt may take
  # up to --max-time.
  local deadline=$((SECONDS + timeout))
  while (( SECONDS < deadline )); do
    if curl -sS -f -o /dev/null --connect-timeout 5 --max-time 10 \
      --resolve "${domain}:443:127.0.0.1" "$url"; then
      log_success "The bundled proxy serves ${domain} over https."
      return 0
    fi
    sleep 2
  done
  log_error "The app is running, but the bundled proxy did not serve ${url} within ${timeout}s."
  log_error "  The stack has been left up with no rollback."
  log_error "  Usual causes: DNS for ${domain} does not point at this server, or ports 80/443"
  log_error "  are closed by a firewall or cloud security group. Fix the cause and re-run bin/deploy.sh."
  log_error "Caddy certificate log lines since ${DEPLOY_STARTED_AT} (most recent 30, addresses redacted):"
  caddy_certificate_excerpt
  return 5
}

# caddy_certificate_excerpt -> stdout: the Caddy log lines since
# DEPLOY_STARTED_AT that mention ACME, certificates, challenges or obtaining,
# most recent 30. Lines about TLS handshakes or carrying remote_ip are
# dropped and every IPv4 and IPv6 address is replaced by <ip>, so visitor and
# scanner addresses never reach the output. Never fails: an empty excerpt is
# not an error.
caddy_certificate_excerpt() {
  (cd "$REPO_ROOT" && docker compose logs --since "$DEPLOY_STARTED_AT" caddy 2>&1) \
    | grep -iE 'acme|certificate|challenge|obtain' \
    | grep -viE 'handshake|remote_ip' \
    | sed -E \
      -e 's/[0123456789]{1,3}(\.[0123456789]{1,3}){3}/<ip>/g' \
      -e 's/[0123456789abcdefABCDEF:]*::[0123456789abcdefABCDEF:]*/<ip>/g' \
      -e 's/([0123456789abcdefABCDEF]{1,4}:){3,7}[0123456789abcdefABCDEF]{1,4}/<ip>/g' \
    | tail -n 30 || true
}

# check_proxy <timeout_seconds>: run poll_proxy when the standalone profile
# is active, except for the exact domain localhost, which Caddy serves from
# its internal CA and curl cannot verify.
check_proxy() {
  standalone_active || return 0
  if [[ "$INSTANCE_DOMAIN" == "localhost" ]]; then
    log_info "DOMAIN=localhost is a local-development setup; the HTTPS check through the bundled proxy was skipped."
    return 0
  fi
  poll_proxy "$1"
}

# ---- Application image retention ----
#
# Removal is scoped to the application repository: other repositories, the
# sidecar images, volumes and stopped containers' images are never touched,
# no command is forced, and every image is compared by its full sha256: id.
# Functions whose stdout is data log nothing; their callers do the logging.

HEX_DIGITS='abcdef0123456789'

# validate_image_id <value>: a full sha256: image id.
validate_image_id() {
  local id_re="^sha256:[${HEX_DIGITS}]{64}\$"
  [[ "$1" =~ $id_re ]]
}

# validate_object_id <value>: an id as Docker lists it — short or full,
# with or without the sha256: prefix. Guards what is passed back to docker.
validate_object_id() {
  local id_re="^(sha256:)?[${HEX_DIGITS}]{12,64}\$"
  [[ "$1" =~ $id_re ]]
}

# validate_repository <value>: a lowercase repository name, registry port
# allowed. Rejects empty, multi-line and whitespace values.
validate_repository() {
  local repo_re='^[abcdefghijklmnopqrstuvwxyz0123456789][abcdefghijklmnopqrstuvwxyz0123456789._/:-]*$'
  [[ "$1" =~ $repo_re ]]
}

# validate_image_tag <value>: Docker's tag grammar. '<none>' fails it.
validate_image_tag() {
  local tag_re='^[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_][ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]{0,127}$'
  [[ "$1" =~ $tag_re ]]
}

# image_ref_repository <ref> -> stdout: <ref> without its digest and tag.
# The tag is split at the last ':' after the last '/', so a registry port
# stays part of the repository.
image_ref_repository() {
  local ref="${1%%@*}"
  if [[ "${ref##*/}" == *:* ]]; then
    printf '%s\n' "${ref%:*}"
  else
    printf '%s\n' "$ref"
  fi
}

# ref_in_repository <ref> <repository>: exit 0 if <ref> is a tag or digest
# reference of exactly <repository> (not of a longer name sharing its prefix).
ref_in_repository() {
  local ref="$1"
  local repo="$2"
  [[ "$ref" == "${repo}:"* || "$ref" == "${repo}@"* ]] || return 1
  local rest="${ref:${#repo}+1}"
  [[ -n "$rest" && "$rest" != */* ]]
}

# resolve_image_id <ref> -> stdout: the full sha256: id <ref> names.
# Fails if docker cannot inspect it or reports an id of another form.
resolve_image_id() {
  local ref="$1"
  [[ -n "$ref" && "$ref" != -* ]] || return 1
  local id
  id=$(docker image inspect --format '{{.Id}}' "$ref") || return 1
  validate_image_id "$id" || return 1
  printf '%s\n' "$id"
}

# image_refs <id> -> stdout: the image's RepoTags and RepoDigests, one per
# line, read from docker's JSON arrays.
image_refs() {
  local out
  out=$(docker image inspect --format '{{json .RepoTags}} {{json .RepoDigests}}' "$1") || return 1
  parse_ref_arrays "$out"
}

# parse_ref_arrays <text> -> stdout: the entries of the JSON string arrays
# in <text>, one per line. References contain no quotes, commas or spaces.
parse_ref_arrays() {
  local entry
  while IFS= read -r entry; do
    [[ -n "$entry" && "$entry" != "null" ]] && printf '%s\n' "$entry"
  done < <(printf '%s\n' "$1" | tr -d '[]"' | tr ', ' '\n\n')
  return 0
}

# refs_in_repository <refs> <repository>: exit 0 if any line of <refs>
# belongs to <repository>.
refs_in_repository() {
  local ref
  while IFS= read -r ref; do
    [[ -n "$ref" ]] && ref_in_repository "$ref" "$2" && return 0
  done <<< "$1"
  return 1
}

# refs_outside_repository <refs> <repository>: exit 0 if any line of <refs>
# belongs to another repository.
refs_outside_repository() {
  local ref
  while IFS= read -r ref; do
    [[ -n "$ref" ]] && ! ref_in_repository "$ref" "$2" && return 0
  done <<< "$1"
  return 1
}

# format_bytes <bytes> -> stdout: a decimal size such as "1.2 GB".
format_bytes() {
  awk -v b="$1" 'BEGIN {
    split("B KB MB GB TB", unit, " "); i = 1
    while (b >= 1000 && i < 5) { b /= 1000; i++ }
    if (i == 1) printf "%d %s\n", b, unit[i]; else printf "%.1f %s\n", b, unit[i]
  }'
}

# refuse_rollback_image_tag: exit 3 when the app is configured to run the
# local rollback tag — PAVILLION_IMAGE_TAG (shell or .env) says so, or the
# configured app image (APP_IMAGE_REF, once app_image_context has read it)
# ends in it. That tag exists only on this host, so a pull for it would
# fail, and cleanup must not run against it.
refuse_rollback_image_tag() {
  if [[ "$(resolve_setting PAVILLION_IMAGE_TAG "")" != "$ROLLBACK_TAG" \
    && "$APP_IMAGE_REF" != *":${ROLLBACK_TAG}" ]]; then
    return 0
  fi
  log_error "The app image is configured as '${ROLLBACK_TAG}': this instance is running its local rollback image."
  log_error "  To resume upgrades, remove PAVILLION_IMAGE_TAG from ${ENV_FILE} and the shell, or set it to"
  log_error "  the version to upgrade to, then re-run bin/deploy.sh."
  return 3
}

# app_image_context: read the running app container's image id, the
# application repository and the configured app image reference into
# RUNNING_APP_IMAGE_ID, APP_REPOSITORY and APP_IMAGE_REF. Exit 1 (after
# logging why) when any is unavailable; the deploy then tags and removes
# nothing. `docker compose config --images app` also lists the images of
# app's dependencies, so the configured reference is the one line naming the
# repository the running container was created from.
app_image_context() {
  RUNNING_APP_IMAGE_ID=""; APP_REPOSITORY=""; APP_IMAGE_REF=""
  local container
  if ! container=$(cd "$REPO_ROOT" && docker compose ps -q app); then
    log_warn "Could not list the app container; old application images will not be removed."
    return 1
  fi
  container="${container%%$'\n'*}"
  if [[ -z "$container" ]]; then
    log_info "No running app container: no rollback image is tagged and no images are removed."
    return 1
  fi
  local fields
  if ! validate_object_id "$container" \
    || ! fields=$(docker inspect --format '{{.Image}} {{.Config.Image}}' "$container"); then
    log_warn "Could not inspect the app container; old application images will not be removed."
    return 1
  fi
  local running_id
  if ! running_id=$(resolve_image_id "${fields%% *}"); then
    log_warn "Could not read the running application image id; old application images will not be removed."
    return 1
  fi
  local repository
  repository=$(image_ref_repository "${fields#* }")
  if ! validate_repository "$repository"; then
    log_warn "The application repository is not a valid name; old application images will not be removed."
    return 1
  fi
  local images
  if ! images=$(cd "$REPO_ROOT" && docker compose config --images app); then
    log_warn "Could not read the configured app image; old application images will not be removed."
    return 1
  fi
  local ref matches=""
  while IFS= read -r ref; do
    [[ -n "$ref" && "$(image_ref_repository "$ref")" == "$repository" ]] || continue
    [[ $'\n'"$matches" == *$'\n'"${ref}"$'\n'* ]] || matches="${matches}${ref}"$'\n'
  done <<< "$images"
  matches="${matches%$'\n'}"
  if [[ -z "$matches" || "$matches" == *$'\n'* || "$matches" == *[[:space:]]* ]]; then
    log_warn "The configured app image is not one ${repository} reference; old application images will not be removed."
    return 1
  fi
  RUNNING_APP_IMAGE_ID="$running_id"
  APP_REPOSITORY="$repository"
  APP_IMAGE_REF="$matches"
  return 0
}

# tag_rollback_image: after the pull, tag the image the app was running as
# <repository>:previous if the configured reference now names another image.
# With no new image, :previous stays where it was. Exit 1 when cleanup would
# be unsafe this run (the configured image or the tag step failed).
tag_rollback_image() {
  local configured_id
  if ! configured_id=$(resolve_image_id "$APP_IMAGE_REF"); then
    log_warn "Could not read the image ${APP_IMAGE_REF} names; old application images will not be removed."
    return 1
  fi
  if [[ "$configured_id" == "$RUNNING_APP_IMAGE_ID" ]]; then
    log_info "No new application image; ${APP_REPOSITORY}:${ROLLBACK_TAG} is unchanged."
    return 0
  fi
  local refs
  if ! refs=$(image_refs "$RUNNING_APP_IMAGE_ID"); then
    log_warn "Could not inspect the running application image; old application images will not be removed."
    return 1
  fi
  # Under Docker's containerd image store the pull leaves the replaced image
  # with no tag and no digest at all; the app container was created from
  # APP_REPOSITORY (app_image_context read it from the container), so an
  # image with no references is still that repository's.
  if [[ -n "$refs" ]] && ! refs_in_repository "$refs" "$APP_REPOSITORY"; then
    log_warn "The running application image is referenced only outside ${APP_REPOSITORY}; not tagging it ${ROLLBACK_TAG}."
    return 0
  fi
  if ! docker tag "$RUNNING_APP_IMAGE_ID" "${APP_REPOSITORY}:${ROLLBACK_TAG}"; then
    log_warn "Could not tag the running image ${ROLLBACK_TAG}; old application images will not be removed."
    return 1
  fi
  log_info "Kept the running application image as ${APP_REPOSITORY}:${ROLLBACK_TAG} for rollback."
  return 0
}

# The OCI label naming the application's source; images built by the
# project's release workflow carry it.
APP_SOURCE_LABEL="org.opencontainers.image.source"

# validate_label_value <value>: a non-empty URL-like label value, safe to
# pass inside a single --filter argument.
validate_label_value() {
  local value_re='^[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~:/@%+-]+$'
  [[ "$1" =~ $value_re ]]
}

# app_image_source -> stdout: the configured image's APP_SOURCE_LABEL, or
# nothing when it has none or the value is not URL-like. Fails only if the
# image cannot be inspected.
app_image_source() {
  local source
  source=$(docker image inspect --format "{{index .Config.Labels \"${APP_SOURCE_LABEL}\"}}" "$APP_IMAGE_REF") || return 1
  [[ "$source" == "<no value>" ]] && source=""
  if [[ -n "$source" ]] && validate_label_value "$source"; then
    printf '%s\n' "$source"
  fi
  return 0
}

# list_app_images -> stdout: one "<full id> <tag>" line per row of
# `docker image ls <repository>` (the tag may be <none>), then one
# "<full id> <none>" line per untagged image carrying the configured
# image's source label. Under Docker's containerd image store an image a
# pull replaced keeps no tag or digest, so the repository listing never
# shows it; the label is what still ties it to the application. Fails if a
# listing fails or any row's id is not a sha256: id.
list_app_images() {
  local rows source
  rows=$(docker image ls "$APP_REPOSITORY" --format '{{.ID}} {{.Tag}}') || return 1
  source=$(app_image_source) || return 1
  if [[ -n "$source" ]]; then
    local orphans
    orphans=$(docker image ls --filter dangling=true --filter "label=${APP_SOURCE_LABEL}=${source}" \
      --format '{{.ID}} {{.Tag}}') || return 1
    [[ -n "$orphans" ]] && rows="${rows:+${rows}$'\n'}${orphans}"
  fi
  local short tag id
  while read -r short tag <&3; do
    [[ -n "$short" ]] || continue
    validate_object_id "$short" || return 1
    id=$(resolve_image_id "$short") || return 1
    printf '%s %s\n' "$id" "$tag"
  done 3<<< "$rows"
}

# build_keep_set <listing> -> stdout: the full ids cleanup must keep — every
# container's image (running or stopped), the image behind :previous and
# the image behind the configured reference. Fails if any lookup fails: a
# partial keep set is how a rollback or in-use image would be deleted.
build_keep_set() {
  local listing="$1"
  local containers
  containers=$(docker ps -a -q --no-trunc) || return 1
  local -a ids=()
  local line
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    validate_object_id "$line" || return 1
    ids+=("$line")
  done <<< "$containers"
  if (( ${#ids[@]} > 0 )); then
    local images
    images=$(docker inspect --format '{{.Image}}' "${ids[@]}") || return 1
    while IFS= read -r line <&3; do
      [[ -n "$line" ]] || continue
      resolve_image_id "$line" || return 1
    done 3<<< "$images"
  fi
  local id tag
  while read -r id tag; do
    if [[ "$tag" == "$ROLLBACK_TAG" ]]; then
      printf '%s\n' "$id"
    fi
  done <<< "$listing"
  resolve_image_id "$APP_IMAGE_REF" || return 1
}

# select_candidates <listing> <keep> -> stdout: each listed id not in
# <keep>, once.
select_candidates() {
  local listing="$1"
  local keep="$2"
  local seen=""
  local id tag
  while read -r id tag; do
    [[ -n "$id" ]] || continue
    [[ $'\n'"$keep"$'\n' == *$'\n'"$id"$'\n'* ]] && continue
    [[ "$seen" == *"$id"* ]] && continue
    seen="${seen} ${id}"
    printf '%s\n' "$id"
  done <<< "$listing"
}

# remove_app_image <id> <listing>: untag the image's application tags by
# reference, then — unless another repository still references it — remove
# it by id. An image carrying a tag that cannot be untagged safely (one
# failing the tag grammar, or the rollback tag) is kept untouched. Sets
# REMOVED_IMAGE_SIZE to its size before removal (0 when unknown). Exit 0
# only when the image is gone.
remove_app_image() {
  local id="$1"
  local listing="$2"
  REMOVED_IMAGE_SIZE=0
  local info
  if ! info=$(docker image inspect --format '{{.Size}} {{json .RepoTags}} {{json .RepoDigests}}' "$id"); then
    log_warn "Could not inspect ${id}; keeping it."
    return 1
  fi
  local size="${info%% *}"
  if [[ "$size" =~ ^[0123456789]+$ ]]; then
    size=$((10#$size))
  else
    size=0
  fi
  local refs
  refs=$(parse_ref_arrays "${info#* }")

  local -a tags=()
  local row_id tag
  while read -r row_id tag; do
    [[ "$row_id" == "$id" && "$tag" != "<none>" ]] || continue
    if ! validate_image_tag "$tag" || [[ "$tag" == "$ROLLBACK_TAG" ]]; then
      log_warn "${id} has a tag that is not a valid Docker tag or is ${ROLLBACK_TAG}; keeping it."
      return 1
    fi
    tags+=("$tag")
  done <<< "$listing"

  if (( ${#tags[@]} > 0 )); then
    for tag in "${tags[@]}"; do
      if ! docker image rm "${APP_REPOSITORY}:${tag}" >/dev/null; then
        log_warn "Could not remove ${APP_REPOSITORY}:${tag}; keeping ${id}."
        return 1
      fi
    done
  fi

  if refs_outside_repository "$refs" "$APP_REPOSITORY"; then
    log_info "${id} is also referenced by another repository; removed only its ${APP_REPOSITORY} tags."
    return 1
  fi
  # Untagging the last tag already removes an image Docker no longer needs.
  if docker image inspect --format '{{.Id}}' "$id" >/dev/null 2>&1; then
    if ! docker image rm "$id" >/dev/null; then
      log_warn "Could not remove ${id}; keeping it."
      return 1
    fi
  fi
  REMOVED_IMAGE_SIZE="$size"
  return 0
}

# prune_app_images: after a healthy upgrade, remove application images that
# no container uses and that are neither :previous nor the configured image.
# Always returns 0: cleanup never fails a deploy.
prune_app_images() {
  local listing keep candidates
  if ! listing=$(list_app_images); then
    log_warn "Could not list ${APP_REPOSITORY} images; no images removed."
    return 0
  fi
  if ! keep=$(build_keep_set "$listing"); then
    log_warn "Could not tell which images are in use; no images removed."
    return 0
  fi
  if ! candidates=$(select_candidates "$listing" "$keep"); then
    log_warn "Could not select old application images; no images removed."
    return 0
  fi
  local removed=0
  local reclaimed=0
  local id
  while IFS= read -r id <&3; do
    [[ -n "$id" ]] || continue
    if remove_app_image "$id" "$listing"; then
      removed=$((removed + 1))
      reclaimed=$((reclaimed + REMOVED_IMAGE_SIZE))
    fi
  done 3<<< "$candidates"
  log_info "Removed ${removed} old application images, reclaimed $(format_bytes "$reclaimed")"
  return 0
}

# run_docker: refuse a malformed APP_PORT, an unusable BACKUP_HOST_DIR and a
# standalone deploy whose DOMAIN is unusable or names a different host from
# config/local.yaml, then pull, tag the replaced image for rollback, refuse a
# stale backups volume, make sure the backups directory exists and the
# container user can read config/local.yaml, up, poll /health, check the
# bundled proxy (standalone only), and only after all of that succeeds remove
# old application images.
run_docker() {
  DEPLOY_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  require_app_port || return $?
  require_backup_host_dir || return $?
  require_proxy_domain || return $?
  local cleanup=0
  if app_image_context; then
    cleanup=1
  fi
  refuse_rollback_image_tag || return $?
  run_docker_pull || return 1
  if (( cleanup )) && ! tag_rollback_image; then
    cleanup=0
  fi
  prepare_backups || return $?
  ensure_local_yaml_readable || return $?
  run_docker_up || return 1
  poll_health "$HEALTH_TIMEOUT" || return $?
  check_proxy "$HEALTH_TIMEOUT" || return $?
  if (( cleanup )); then
    prune_app_images
  fi
  return 0
}

main() {
  parse_args "$@"

  # Debug dispatches (kept for testability).
  if [[ $DEBUG_DIFF -eq 1 ]]; then
    missing_secrets
    exit 0
  fi
  if [[ -n "$DEBUG_GENERATE" ]]; then
    generate_secret "$DEBUG_GENERATE"
    exit 0
  fi
  if [[ $DEBUG_RESOLVE -eq 1 ]]; then
    resolve_missing
    exit $?
  fi
  if [[ $DEBUG_INSTALL -eq 1 ]]; then
    run_install
    exit $?
  fi
  if [[ $DEBUG_GIT_PULL -eq 1 ]]; then
    run_git_pull
    exit $?
  fi
  if [[ $DEBUG_DOCKER -eq 1 ]]; then
    run_docker
    exit $?
  fi

  local mode
  mode=$(detect_mode)
  log_info "Detected mode: ${mode}"

  if [[ "$mode" == "install" ]]; then
    run_install || exit $?
  else
    require_local_yaml_not_directory || exit $?
    run_git_pull || exit $?
    resolve_missing || exit $?
    resolve_instance_domain || exit $?
    backfill_domain || exit $?
    write_standalone_profile
  fi

  run_docker || exit $?

  log_success "Deploy complete."
}

# Run main only when executed, not when sourced — bin/test/deploy_test.sh
# sources this file to table-test the helpers.
if [[ "${BASH_SOURCE[0]:-$0}" == "$0" ]]; then
  main "$@"
fi
