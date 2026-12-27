#!/usr/bin/env bash
# Live check (C04 gate test 2): an update the plain swap cannot do is done by a rehearsed recipe, applied live.
# Fixture qtest-needsenv: app v2 refuses to start unless NEW_FLAG=1; a Postgres sidecar holds rows.
# 1. The plain swap (v1 -> v2, nothing else) fails its rehearsal on a copy; live is untouched.
# 2. The recipe set-image v2 + edit-config-line conf/app.env NEW_FLAG=0 -> NEW_FLAG=1 passes on the copy (steps printed).
# 3. In the update window, the watcher webhook runs the update unattended: it replays that recipe live. Afterwards app
#    runs v2 healthy, the compose file says :2, conf/app.env reads NEW_FLAG=1, the row counts equal those before, no
#    alert.
# A set-env step and an edit of the compose .env have their own checks: check-recipe-set-env.sh, check-recipe-dotenv.sh.
# The log's first line is the head sha, its last line PASS or FAIL; cleanup removes the fixture images.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
source "$(dirname "$0")/apply-lib.sh"

apply_setup

# 1. The plain swap fails on the copy.
reh_run "{\"service\":\"app\",\"newDigest\":\"$QT_REGISTRY/qtest-needsenv@$D2\"}"
plain=$(jq -r .result <<<"$REH_ROW")
qt_log "plain swap rehearsal: $(jq -c '{result, reasons}' <<<"$REH_ROW")"
[ "$plain" = failed ] || qt_fail "the plain swap was expected to fail its rehearsal, got '$plain'"
jq -r '.reasons[]?, .report.log[]?' <<<"$REH_ROW" | grep -q 'NEW_FLAG must be 1' || qt_fail "the plain swap failed, but not because v2 needs NEW_FLAG=1: $(jq -c '.report.log[-5:]?' <<<"$REH_ROW")"
reh_nothing_left
[ "$(app_image_id)" = "$(image_id 1)" ] || qt_fail "live app moved off v1 during the plain rehearsal"

# 2. The conf/app.env recipe passes on the copy.
prove "$(env_recipe)"
before=$(row_counts)
qt_log "data check before the update: rows [$(tr '\n' ' ' <<<"$before")]"

# 3. In the window: the webhook replays the recipe live, unattended (the ladder path).
qt_api PATCH "/stacks/$STACK" '{"tags":[]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tags returned HTTP $QT_STATUS: $QT_BODY"
webhook 1 2 "$D2"
wait_note '^Updated app from 1 to 2 ' 600
qt_wait_health "$(app_id)" healthy 60
work_logs | grep -A3 '^Recipe before-up steps on app' | sed 's/^/  work log: /'
[ "$(app_image_id)" = "$(image_id 2)" ] || qt_fail "app does not run qtest-needsenv:2 after the update"
[ "$(compose_tag)" = qtest-needsenv:2 ] || qt_fail "the compose file says $(compose_tag), not qtest-needsenv:2"
[ "$(cat "$(conf_file)")" = NEW_FLAG=1 ] || qt_fail "conf/app.env reads '$(cat "$(conf_file)")', not NEW_FLAG=1"
after=$(row_counts)
qt_log "data check after the update: rows [$(tr '\n' ' ' <<<"$after")]"
[ "$before" = "$after" ] || qt_fail "row counts changed: before [$before], after [$after]"
alerts=$(summaries | grep -c '^Alert: ' || true)
[ "$alerts" = 0 ] || qt_fail "$alerts ladder alerts after a clean apply: $(summaries | grep '^Alert: ')"
qt_log "applied live: app $(compose_tag) healthy, conf/app.env $(cat "$(conf_file)"), rows before [$(tr '\n' ' ' <<<"$before")] after [$(tr '\n' ' ' <<<"$after")], 0 alerts"
APPLY_OK=1
