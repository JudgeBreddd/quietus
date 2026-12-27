#!/usr/bin/env bash
# Live check (row R31): a recipe's set-env step is rehearsed on a copy, then applied to the live stack.
# Fixture qtest-needsenv: app v2 refuses to start unless NEW_FLAG=1; a Postgres sidecar holds rows.
# 1. The recipe set-image v2 + set-env app NEW_FLAG=1 passes on the copy; the live compose file is byte for byte as it
#    was, and live still runs v1.
# 2. In the update window, the watcher webhook runs the update unattended: it replays that recipe live. Afterwards app
#    runs v2 healthy with NEW_FLAG=1 in its environment, the compose file says :2 and sets NEW_FLAG under app,
#    conf/app.env is untouched (the variable came from the compose file, not from the mounted file), no backup file is
#    left in the stack folder, the row counts equal those before, no alert.
# The log's first line is the head sha, its last line PASS or FAIL; cleanup removes the fixture images.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
source "$(dirname "$0")/apply-lib.sh"

apply_setup
compose_file="$QT_RUN_DIR/stacks/$STACK/docker-compose.yml"
app_env() { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(app_id)" | grep '^NEW_FLAG=' || true; }
sum0=$(sha256sum "$compose_file" | cut -d' ' -f1)
[ -z "$(app_env)" ] || qt_fail "app already has NEW_FLAG in its environment before the recipe: $(app_env)"

# 1. The set-env recipe passes on the copy; live is as it was.
prove "$(jq -nc --arg d "$D2" '{v: 1, costs: [], steps: [{type: "set-image", service: "app", digest: $d}, {type: "set-env", service: "app", name: "NEW_FLAG", value: "1"}]}')"
[ "$(sha256sum "$compose_file" | cut -d' ' -f1)" = "$sum0" ] || qt_fail "the rehearsal changed the live compose file"
[ "$(app_image_id)" = "$(image_id 1)" ] && [ -z "$(app_env)" ] || qt_fail "the rehearsal touched the live app"
before=$(row_counts)
qt_log "after the rehearsal: live compose file sha256 $sum0 (unchanged), app on v1; rows [$(tr '\n' ' ' <<<"$before")]"

# 2. In the window: the webhook replays the recipe live, unattended.
qt_api PATCH "/stacks/$STACK" '{"tags":[]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tags returned HTTP $QT_STATUS: $QT_BODY"
webhook 1 2 "$D2"
wait_note '^Updated app from 1 to 2 ' 600
qt_wait_health "$(app_id)" healthy 60
work_logs | grep -A3 '^Recipe before-up steps on app' | sed 's/^/  work log: /'
[ "$(app_image_id)" = "$(image_id 2)" ] || qt_fail "app does not run qtest-needsenv:2 after the update"
[ "$(compose_tag)" = qtest-needsenv:2 ] || qt_fail "the compose file says $(compose_tag), not qtest-needsenv:2"
[ "$(app_env)" = NEW_FLAG=1 ] || qt_fail "the live app's environment has '$(app_env)', not NEW_FLAG=1"
set_line=$(grep -E '^ +(- )?NEW_FLAG[:=]' "$compose_file" || true)
[ -n "$set_line" ] || qt_fail "the live compose file does not set NEW_FLAG"
[ "$(sha256sum "$(conf_file)" | cut -d' ' -f1)" = "$CONF0_SUM" ] || qt_fail "conf/app.env changed: '$(cat "$(conf_file)")'"
baks=$(find "$QT_RUN_DIR/stacks/$STACK" -maxdepth 1 -name '*.bak*')
[ -z "$baks" ] || qt_fail "a backup file was left in the stack folder: $baks"
after=$(row_counts)
[ "$before" = "$after" ] || qt_fail "row counts changed: before [$before], after [$after]"
alerts=$(summaries | grep -c '^Alert: ' || true)
[ "$alerts" = 0 ] || qt_fail "$alerts ladder alerts after a clean apply: $(summaries | grep '^Alert: ')"
qt_log "applied live: app $(compose_tag) healthy with $(app_env); compose file line '$(sed 's/^ *//' <<<"$set_line")'; conf/app.env $(cat "$(conf_file)") (unchanged), rows before [$(tr '\n' ' ' <<<"$before")] after [$(tr '\n' ' ' <<<"$after")], 0 alerts"
APPLY_OK=1
