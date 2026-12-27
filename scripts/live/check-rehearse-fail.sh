#!/usr/bin/env bash
# Live check (C01 branch 4): a rehearsal whose candidate exits 1 (busybox 1.37 on the fixture's app service) must be
# failed with the fast-fail reason, the old digest must run again on the same data, and the live stack is untouched.
# Then busybox 1.35, which exits 0 where the baseline's app stays up: also failed (exit 0 is no settle for it).
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"

reh_setup
before=$(reh_started_at)
digest=$(reh_digest busybox:1.37)
[ -n "$digest" ] || qt_fail "no registry digest for busybox:1.37"

reh_run "{\"service\":\"app\",\"newDigest\":\"$digest\"}"
jq -r '.report.log[]?' <<<"$REH_ROW" | sed 's/^/  log: /'
jq -r '.reasons[]?' <<<"$REH_ROW" | sed 's/^/  reason: /'

[ "$(jq -r .result <<<"$REH_ROW")" = failed ] || qt_fail "result is $(jq -c '{result,reasons}' <<<"$REH_ROW"), not failed"
jq -e '.reasons[] | select(test("exit|fast"; "i"))' <<<"$REH_ROW" >/dev/null || qt_fail "no fast-fail reason in $(jq -c .reasons <<<"$REH_ROW")"
[ "$(reh_started_at)" = "$before" ] || qt_fail "a live container restarted"
reh_nothing_left
qt_log "rehearsal $REH_ID failed fast as expected; live StartedAt unchanged; nothing left"

# P1: a candidate that exits 0 where the baseline's copy stays up is not a one-shot that settled: failed.
digest=$(reh_digest busybox:1.35)
[ -n "$digest" ] || qt_fail "no registry digest for busybox:1.35"
reh_run "{\"service\":\"app\",\"newDigest\":\"$digest\"}"
jq -r '.report.log[]?' <<<"$REH_ROW" | sed 's/^/  log: /'
jq -r '.reasons[]?' <<<"$REH_ROW" | sed 's/^/  reason: /'
[ "$(jq -r .result <<<"$REH_ROW")" = failed ] || qt_fail "exit-0 candidate: result is $(jq -c '{result,reasons}' <<<"$REH_ROW"), not failed"
[ "$(reh_started_at)" = "$before" ] || qt_fail "a live container restarted"
reh_nothing_left
qt_log "rehearsal $REH_ID (candidate exits 0, baseline long-lived) failed as expected; nothing left"
qt_log "PASS"
