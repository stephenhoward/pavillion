#!/usr/bin/env bash
#
# Starts and provisions the S3-compatible server for the off-host copy suite
# (offsite-copy-s3.test.ts, beside this file). It is the only thing that
# configures that server, and the suite is its only consumer.
#
# The server is set up the way docs/guides/instance-administrators/backups.md
# tells an operator to set up a bucket:
#   - a bucket with Object Lock on (which turns versioning on) and a
#     compliance-mode default retention of 1 day;
#   - writer: the guide's write-only key policy for the pavillion-backups/
#     prefix, rendered from the guide by test/helpers/guide-policy.ts, never
#     copied here, so the guide and the test cannot drift apart;
#   - writer-a: the same policy rendered for the instance-a/ prefix, so it
#     cannot write under pavillion-backups/;
#   - writer-b: the same policy rendered for the instance-b/ prefix, the key of
#     a second instance sharing the bucket with writer-a's;
#   - reader: a separate read key, used only by the suite to read copies back.
# Every key, the server's root credentials included, is generated per run.
#
# Usage:
#   In GitHub Actions: setup.sh
#     Masks every generated value with ::add-mask:: and appends the suite's
#     variables to $GITHUB_ENV, so a later step can run
#     `npm run test:offsite-s3`. The server container is left running for that
#     step; the runner is discarded with it.
#   Locally: setup.sh npm run test:offsite-s3
#     Runs the given command with the suite's variables in its environment,
#     then removes the server container and the credentials file.
#
# Needs docker, curl, openssl, zip and the repository's node_modules (for tsx).
# Never run it with `bash -x`: that would print every generated key.

set -euo pipefail

# MinIO, built from source by Chainguard. The upstream minio/minio images are
# no longer published (MinIO moved its community edition to source-only
# distribution in 2025). Pinned by index digest, here only (Renovate refreshes
# the digests through the customManagers entry in .github/renovate-config.json;
# Chainguard's free tier publishes only `latest`, hence the tag): the CI workflow
# (.github/workflows/offsite_s3.ci.yaml) runs this script rather than its own
# server.
readonly MINIO_IMAGE='cgr.dev/chainguard/minio:latest@sha256:b76ffa2ab2e8ce1e2616995370c6c512c8acca40643f3c4240be6b1a67ae504c'
readonly MC_IMAGE='cgr.dev/chainguard/minio-client:latest@sha256:56fc06cf128a1398407497cadae256989dd244e2d15865cf81fc3c7aa06e3356'

readonly BUCKET='pavillion-offsite-test'
readonly REGION='us-east-1'
readonly DEFAULT_PREFIX='pavillion-backups/'
readonly WRITER_A_PREFIX='instance-a/'
readonly WRITER_B_PREFIX='instance-b/'
readonly READY_ATTEMPTS=60

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)"
readonly repo_root

if [[ "${GITHUB_ACTIONS:-}" == 'true' ]]; then
  ci=true
  if [[ -z "${GITHUB_ENV:-}" ]]; then
    echo 'GITHUB_ENV is not set; cannot hand the suite its variables.' >&2
    exit 1
  fi
else
  ci=false
  if [[ $# -eq 0 ]]; then
    echo 'Usage: setup.sh <command...>   (for example: setup.sh npm run test:offsite-s3)' >&2
    exit 2
  fi
fi

# Everything written here (credentials, mc's host alias, policies) is private
# to this user and removed on exit.
umask 077
work="$(mktemp -d)"
container="pavillion-offsite-s3-$$-$(openssl rand -hex 4)"

cleanup() {
  rm -rf "$work"
  if [[ "$ci" == 'false' ]]; then
    docker rm -f "$container" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# Random hex, so a value never needs quoting in an env file.
random_hex() {
  openssl rand -hex "$1"
}

root_user="$(random_hex 10)"
root_password="$(random_hex 20)"
writer_access="$(random_hex 10)"
writer_secret="$(random_hex 20)"
writer_a_access="$(random_hex 10)"
writer_a_secret="$(random_hex 20)"
writer_b_access="$(random_hex 10)"
writer_b_secret="$(random_hex 20)"
reader_access="$(random_hex 10)"
reader_secret="$(random_hex 20)"

if [[ "$ci" == 'true' ]]; then
  for value in "$root_user" "$root_password" "$writer_access" "$writer_secret" \
    "$writer_a_access" "$writer_a_secret" "$writer_b_access" "$writer_b_secret" \
    "$reader_access" "$reader_secret"; do
    echo "::add-mask::$value"
  done
fi

# Credentials reach the containers through files (env files here, the IAM
# import archive below), never the command line, so they do not appear in a
# process listing. printf is a shell builtin, so writing them starts no process.
printf 'MINIO_ROOT_USER=%s\nMINIO_ROOT_PASSWORD=%s\n' "$root_user" "$root_password" > "$work/server.env"
printf 'MC_HOST_pv=http://%s:%s@127.0.0.1:9000\nMC_CONFIG_DIR=/tmp/.mc\n' "$root_user" "$root_password" > "$work/mc.env"

echo "Starting the S3-compatible server (container $container)"
docker run -d --name "$container" \
  --env-file "$work/server.env" \
  -p 127.0.0.1::9000 \
  "$MINIO_IMAGE" server /tmp/data >/dev/null

host_port="$(docker port "$container" 9000/tcp | head -n 1)"
port="${host_port##*:}"
endpoint="http://127.0.0.1:${port}"

attempt=0
until curl -fsS -o /dev/null "${endpoint}/minio/health/ready" 2>/dev/null; do
  attempt=$((attempt + 1))
  if [[ "$attempt" -ge "$READY_ATTEMPTS" ]]; then
    echo "The server was not ready after ${READY_ATTEMPTS} seconds." >&2
    exit 1
  fi
  sleep 1
done

# The admin CLI, run in the server container's network namespace so it
# reaches the server on 127.0.0.1:9000.
mc() {
  docker run --rm -i --network "container:${container}" --env-file "$work/mc.env" "$MC_IMAGE" "$@"
}

# Object Lock implies versioning; the default retention applies to every new
# object version without the writer needing s3:PutObjectRetention.
mc mb --with-lock "pv/${BUCKET}" >/dev/null
mc retention set --default COMPLIANCE 1d "pv/${BUCKET}" >/dev/null

render_guide_policy() {
  (cd "$repo_root" && npx tsx src/server/housekeeping/test/helpers/guide-policy.ts "$BUCKET" "$1")
}

render_guide_policy "$DEFAULT_PREFIX" > "$work/writer.json"
render_guide_policy "$WRITER_A_PREFIX" > "$work/writer-a.json"
render_guide_policy "$WRITER_B_PREFIX" > "$work/writer-b.json"

cat > "$work/reader.json" <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:GetObjectVersion", "s3:GetObjectRetention"],
      "Resource": "arn:aws:s3:::${BUCKET}/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:ListBucketVersions", "s3:GetBucketObjectLockConfiguration"],
      "Resource": "arn:aws:s3:::${BUCKET}"
    }
  ]
}
JSON

# Policies go over stdin: the files are private to this user, which the
# admin CLI container's user may not be.
for role in writer writer-a writer-b reader; do
  mc admin policy create pv "offsite-${role}" /dev/stdin < "$work/${role}.json" >/dev/null
done

# Users and their policies go in as one IAM import archive. mc takes a user
# only as a --user argument when attaching a policy, which would put the
# access key in a process listing; the archive carries both keys in a file.
# Only users.json and user_mappings.json are needed; the policies exist above.
mkdir -p "$work/iam/iam-assets"
printf '{"%s":{"secretKey":"%s","status":"enabled"},"%s":{"secretKey":"%s","status":"enabled"},"%s":{"secretKey":"%s","status":"enabled"},"%s":{"secretKey":"%s","status":"enabled"}}\n' \
  "$writer_access" "$writer_secret" \
  "$writer_a_access" "$writer_a_secret" \
  "$writer_b_access" "$writer_b_secret" \
  "$reader_access" "$reader_secret" > "$work/iam/iam-assets/users.json"
printf '{"%s":{"policy":"offsite-writer"},"%s":{"policy":"offsite-writer-a"},"%s":{"policy":"offsite-writer-b"},"%s":{"policy":"offsite-reader"}}\n' \
  "$writer_access" "$writer_a_access" "$writer_b_access" "$reader_access" > "$work/iam/iam-assets/user_mappings.json"
(cd "$work/iam" && zip -q -r ../iam.zip iam-assets)

# Run as this user so the CLI can read the private archive. Its output names
# every imported user, so it is discarded and a failure is reported plainly.
if ! docker run --rm --user "$(id -u):$(id -g)" --network "container:${container}" \
  --env-file "$work/mc.env" -v "$work/iam.zip:/tmp/iam.zip:ro" \
  "$MC_IMAGE" admin cluster iam import pv /tmp/iam.zip >/dev/null 2>&1; then
  echo 'mc step failed: import users' >&2
  exit 1
fi

{
  printf 'OFFSITE_S3_PROVIDER=minio\n'
  printf 'OFFSITE_S3_ENDPOINT=%s\n' "$endpoint"
  printf 'OFFSITE_S3_REGION=%s\n' "$REGION"
  printf 'OFFSITE_S3_BUCKET=%s\n' "$BUCKET"
  printf 'OFFSITE_S3_WRITER_ACCESS_KEY=%s\n' "$writer_access"
  printf 'OFFSITE_S3_WRITER_SECRET_KEY=%s\n' "$writer_secret"
  printf 'OFFSITE_S3_WRITER_A_ACCESS_KEY=%s\n' "$writer_a_access"
  printf 'OFFSITE_S3_WRITER_A_SECRET_KEY=%s\n' "$writer_a_secret"
  printf 'OFFSITE_S3_WRITER_B_ACCESS_KEY=%s\n' "$writer_b_access"
  printf 'OFFSITE_S3_WRITER_B_SECRET_KEY=%s\n' "$writer_b_secret"
  printf 'OFFSITE_S3_READER_ACCESS_KEY=%s\n' "$reader_access"
  printf 'OFFSITE_S3_READER_SECRET_KEY=%s\n' "$reader_secret"
} > "$work/suite.env"

echo "Server ready at ${endpoint}, bucket ${BUCKET}"

if [[ "$ci" == 'true' ]]; then
  cat "$work/suite.env" >> "$GITHUB_ENV"
  exit 0
fi

# Not exec: the trap must still run to remove the container and the file.
status=0
(
  set -a
  # shellcheck source=/dev/null
  . "$work/suite.env"
  set +a
  "$@"
) || status=$?
exit "$status"
