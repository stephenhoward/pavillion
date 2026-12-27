#!/usr/bin/env bash
# Run all bash test scripts, then name the ones that failed. Exits 1 if any did.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

total_scripts=0
failed_scripts=0
failed_names=""

for test in "${SCRIPT_DIR}"/*_test.sh; do
  total_scripts=$((total_scripts+1))
  echo ""
  echo "========================================"
  echo "Running: $(basename "$test")"
  echo "========================================"
  if ! bash "$test"; then
    failed_scripts=$((failed_scripts+1))
    failed_names+=" $(basename "$test")"
  fi
done

echo ""
echo "========================================"
echo "Overall: $((total_scripts - failed_scripts))/${total_scripts} test scripts passed"
if [[ $failed_scripts -gt 0 ]]; then
  echo "Failed:${failed_names}"
fi
echo "========================================"

if [[ $failed_scripts -gt 0 ]]; then
  exit 1
fi
