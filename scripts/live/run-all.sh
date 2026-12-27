#!/usr/bin/env bash
# Run the live checks one after another and print one line per check.
#   scripts/live/run-all.sh                  build the image, run every scripts/live/check-*.sh
#   scripts/live/run-all.sh update-rollback  run only check-update-rollback.sh (others: "not requested")
# A check listed in QT_ONLY_NAMED (space-separated names; one that costs money, say) never runs unless it is named:
# a plain run-all lists it as "not requested".
# A check passes with exit 0. Exit 77 means it skipped itself (a missing prerequisite): a requested check
# that skips counts as a failure, never as a pass. Exit code: 0 only when every requested check passed.
# QT_SKIP_BUILD=1 (and QT_DRY_RUN=1) skips the image build (use QT_IMAGE for a prebuilt image). QT_CHECKS_DIR overrides
# where checks are looked up (used by the unit test).
set -uo pipefail

dir=$(cd "$(dirname "$0")" && pwd)
checks_dir=${QT_CHECKS_DIR:-$dir}
ONLY_NAMED=${QT_ONLY_NAMED:-}
declare -A requested=()
for name in "$@"; do requested["${name#check-}"]=1; done

# A dry run (QT_DRY_RUN=1) starts no test Quietus, so it never builds the image.
if [ -z "${QT_SKIP_BUILD:-}" ] && [ -z "${QT_DRY_RUN:-}" ]; then
  (source "$dir/lib.sh" && qt_build) || { echo "FAILED: image build"; exit 1; }
fi

passed=0 failed=0 lines=""
for f in "$checks_dir"/check-*.sh; do
  [ -e "$f" ] || continue
  name=$(basename "$f" .sh)
  name=${name#check-}
  if [ -z "${requested[$name]:-}" ] && { [ $# -gt 0 ] || [[ " $ONLY_NAMED " == *" $name "* ]]; }; then
    lines+="not requested  $name$([ $# -gt 0 ] || echo ' (runs only when named)')"$'\n'
    continue
  fi
  unset 'requested[$name]'
  bash "$f"
  rc=$?
  if [ $rc -eq 0 ]; then
    passed=$((passed + 1)); lines+="passed         $name"$'\n'
  elif [ $rc -eq 77 ]; then
    failed=$((failed + 1)); lines+="failed         $name (skipped itself, but it was requested)"$'\n'
  else
    failed=$((failed + 1)); lines+="failed         $name (exit $rc)"$'\n'
  fi
done
for name in "${!requested[@]}"; do
  failed=$((failed + 1)); lines+="failed         $name (no such check)"$'\n'
done

echo "---- live checks ----"
printf '%s' "$lines"
echo "passed $passed, failed $failed"
[ $failed -eq 0 ] && [ $passed -gt 0 ]
