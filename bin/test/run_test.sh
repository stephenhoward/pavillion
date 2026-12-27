#!/usr/bin/env bash
# Unit tests for run.sh, run from a copy beside stub test scripts.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/lib.sh"

echo "run_test.sh"

tmp=$(mktemp_dir)
cp "${SCRIPT_DIR}/run.sh" "$tmp/"
echo 'exit 0' > "${tmp}/a_test.sh"

echo "test: a run where every script passes exits 0 and names none"
status=0
output=$(bash "${tmp}/run.sh" 2>&1) || status=$?
assert_exit_code 0 "$status" "the run succeeds"
assert_contains "$output" "Overall: 1/1 test scripts passed" "the summary counts the script"
assert_eq "" "$(grep '^Failed:' <<< "$output")" "no failed script is listed"

echo "test: a run with failures runs every script, names the failed ones and exits 1"
echo 'exit 3' > "${tmp}/b_test.sh"
echo 'exit 1' > "${tmp}/c_test.sh"
echo 'exit 0' > "${tmp}/d_test.sh"
status=0
output=$(bash "${tmp}/run.sh" 2>&1) || status=$?
assert_exit_code 1 "$status" "the run fails"
assert_contains "$output" "Overall: 2/4 test scripts passed" "the summary counts every script"
assert_contains "$output" "Failed: b_test.sh c_test.sh" "the summary names the failed scripts"

report_results
