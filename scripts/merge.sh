#!/usr/bin/env bash
# scripts/merge.sh [--go] [PR...]
# Adapted from P9's merge workflow for Quietus.
# Dry-run by default; pass --go to merge. Merges at most ONE PR per pass so each main CI run blames one PR.
# Checks: base=main, not draft, all PR CI checks green, clean git merge-tree against origin/main, --match-head-commit.
set -euo pipefail

GO=0
if [ "${1:-}" = "--go" ]; then
  GO=1
  shift
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# Local mode: no `origin` remote yet (nothing has been pushed). scripts/merge.sh [--go] <branch>...
# Same idea as the PR path: one merge per pass, and three checks a script can make instead of an agent's word.
#   _private/reviews/<branch>.pass  first word = the branch head sha the reviewer passed
#   _private/runs/<branch>.run      "<head sha> <exit code> <test run id>" written after the test run
#   git merge-tree against main is clean
if ! git remote | grep -qx origin; then
  [ "$(git branch --show-current)" = "main" ] || { echo "run from the main checkout"; exit 1; }
  [ -z "$(git status --porcelain)" ] || { echo "main checkout is not clean"; exit 1; }
  [ $# -gt 0 ] || { echo "usage: scripts/merge.sh [--go] <branch>..."; exit 1; }
  for B in "$@"; do
    SHA="$(git rev-parse "$B")"; F="${B//\//-}"
    why=""
    { read -r RSHA _ < "_private/reviews/$F.pass"; } 2>/dev/null || why="no review pass file"
    [ -z "$why" ] && { [ "$RSHA" = "$SHA" ] || why="review passed ${RSHA:0:8}, head is ${SHA:0:8}"; }
    if [ -z "$why" ]; then
      { read -r TSHA TEXIT TRUN < "_private/runs/$F.run"; } 2>/dev/null || why="no test run file"
      [ -z "$why" ] && { [ "$TSHA" = "$SHA" ] || why="tests ran on ${TSHA:0:8}, head is ${SHA:0:8}"; }
      [ -z "$why" ] && { [ "$TEXIT" = "0" ] || why="test run $TRUN exited $TEXIT"; }
    fi
    [ -z "$why" ] && { git merge-tree --write-tree main "$SHA" >/dev/null 2>&1 || why="merge conflicts with main"; }
    if [ -n "$why" ]; then echo "$B (${SHA:0:8}) skip: $why"; continue; fi
    if [ "$GO" -ne 1 ]; then echo "$B (${SHA:0:8}) WOULD MERGE"; continue; fi
    git merge -q --no-ff -m "Merge $B" "$SHA"
    echo "Merged $B (${SHA:0:8}) as $(git rev-parse --short HEAD)"
    break
  done
  exit 0
fi
git fetch -q origin

PRS="${*:-$(gh pr list --state open --base main --limit 50 --json number -q '.[].number')}"
if [ -z "$PRS" ]; then
  echo "No open PRs targeting main."
  exit 0
fi

for N in $PRS; do
  read -r HEAD_SHA BRANCH BASE DRAFT < <(
    gh pr view "$N" --json headRefOid,headRefName,baseRefName,isDraft \
      -q '"\(.headRefOid) \(.headRefName) \(.baseRefName) \(.isDraft)"'
  )

  why=""
  [ "$BASE" = "main" ] || why="base is $BASE"
  [ -z "$why" ] && [ "$DRAFT" = "false" ] || why="${why:-draft}"
  [ -z "$why" ] && { gh pr checks "$N" >/dev/null 2>&1 || why="CI checks not all green"; }
  [ -z "$why" ] && { git merge-tree --write-tree origin/main "$HEAD_SHA" >/dev/null 2>&1 || why="merge conflicts with main"; }

  if [ -n "$why" ]; then
    echo "#$N (${BRANCH} @ ${HEAD_SHA:0:8}) skip: $why"
    continue
  fi

  if [ "$GO" -ne 1 ]; then
    echo "#$N (${BRANCH} @ ${HEAD_SHA:0:8}) WOULD MERGE"
    continue
  fi

  gh pr merge "$N" --merge --match-head-commit "$HEAD_SHA"
  git fetch -q origin
  MERGED_SHA="$(git rev-parse --short origin/main)"
  echo "Merged #$N ($BRANCH @ ${HEAD_SHA:0:8}) as $MERGED_SHA"
  # One merge per pass so main CI attributes any regression to a single PR.
  break
done
