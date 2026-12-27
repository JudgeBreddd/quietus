#!/usr/bin/env bash
# Live check (row R32): a recipe that edits the compose .env is rehearsed on a copy (live .env never changed), then
# applied to the live stack.
# Fixture qtest-needsenv: app v2 refuses to start unless NEW_FLAG=1; a Postgres sidecar holds rows. This check passes
# the variable the usual Compose ways, in its run copy of the stack only (apply-lib writes NEW_FLAG=0 into .env and
# conf/app.env).
# 1. env_file (the `env_file: !override` route against the host's real Compose): app gets `env_file: [conf/app.env]`.
#    The recipe set-image v2 + edit-config-line conf/app.env NEW_FLAG=0 -> NEW_FLAG=1 passes on the copy, which it can
#    only when the copy's container got NEW_FLAG=1 from the copied env file (a variable set in the container wins over
#    the mounted /conf/app.env, see the image's run.sh). The live conf/app.env has the same sha256 as before. Then the
#    same again with the long form (`- path: conf/app.env`, `required: true`).
# From here app gets `environment: NEW_FLAG: ${NEW_FLAG}` instead (the value from .env), no env_file.
# 2. A recipe that edits ../outside.env is refused when it is saved (the recipe schema takes no `..`); the file outside
#    is unchanged. Should a build ever save it, the rehearsal must fail it with the stack-folder rule instead.
# 3. The recipe set-image v2 + edit-config-line .env NEW_FLAG=0 -> NEW_FLAG=1 passes on the copy; the live .env has the
#    same sha256 as before, and live still runs v1 with NEW_FLAG=0.
# 4. In the update window, the watcher webhook runs the update unattended: it replays that recipe live. Afterwards
#    app runs v2 healthy with NEW_FLAG=1 in its environment, .env reads NEW_FLAG=1, the compose file says :2, the row
#    counts equal those before, no alert, and no .bak file (a copy of .env) is left in the stack folder.
# The log's first line is the head sha, its last line PASS or FAIL; cleanup removes the fixture images.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
source "$(dirname "$0")/apply-lib.sh"

apply_setup
compose_file="$QT_RUN_DIR/stacks/$STACK/docker-compose.yml"
app_env() { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(app_id)" | grep '^NEW_FLAG=' || true; }

# reup WHAT: the live stack up again on the edited compose file; app must run v1 with NEW_FLAG=0 from WHAT.
reup() {
  qt_api POST "/stacks/$STACK/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
  qt_wait_health "$(app_id)" healthy 60
  qt_api POST /stacks/sync
  APP_NAME=$(docker inspect -f '{{.Name}}' "$(app_id)" | tr -d /)
  [ "$(app_env)" = NEW_FLAG=0 ] || qt_fail "app was expected to start with NEW_FLAG=0 from $1, has '$(app_env)'"
  [ "$(app_image_id)" = "$(image_id 1)" ] || qt_fail "app does not run qtest-needsenv:1"
}
# env_file_proof FORM: the conf/app.env recipe passes on the copy; live conf/app.env and the live app are as they were.
env_file_proof() {
  reup "env_file ($1)"
  prove "$(env_recipe)"
  [ "$(sha256sum "$(conf_file)" | cut -d' ' -f1)" = "$CONF0_SUM" ] || qt_fail "the rehearsal changed the live conf/app.env: '$(cat "$(conf_file)")'"
  [ "$(app_image_id)" = "$(image_id 1)" ] && [ "$(app_env)" = NEW_FLAG=0 ] || qt_fail "the rehearsal touched the live app"
  qt_log "env_file $1: v2 came up on the copy with NEW_FLAG=1 from the copied conf/app.env; live conf/app.env sha256 $CONF0_SUM (unchanged)"
}

# 1. env_file, short then long form (first stop_grace_period in the file is app's).
sed -i '0,/^    stop_grace_period: 1s$/s//&\n    env_file:\n      - conf\/app.env/' "$compose_file"
grep -q '^      - conf/app.env$' "$compose_file" || qt_fail "could not add env_file to the run copy's compose file"
env_file_proof 'short form'
sed -i 's/^      - conf\/app.env$/      - path: conf\/app.env\n        required: true/' "$compose_file"
grep -q '^      - path: conf/app.env$' "$compose_file" || qt_fail "could not switch env_file to the long form"
env_file_proof 'long form'

# From here the variable goes from .env into app's environment, no env_file.
sed -i '/^    env_file:$/,/^        required: true$/c\    environment:\n      NEW_FLAG: ${NEW_FLAG}' "$compose_file"
grep -q '^      NEW_FLAG: \${NEW_FLAG}$' "$compose_file" || qt_fail "could not add NEW_FLAG to the run copy's compose file"
! grep -q '^ *env_file:' "$compose_file" || qt_fail "env_file is still in the run copy's compose file"
reup .env
env0=$(sha256sum "$(env_file)" | cut -d' ' -f1)
outside="$QT_RUN_DIR/stacks/outside.env"
printf 'NEW_FLAG=0\n' >"$outside"

# 2. A path that leaves the stack folder is refused (at save by the schema; on the copy should a build ever save it).
qt_api POST "/stacks/$STACK/recipes" "$(env_recipe ../outside.env)"
if [ "$QT_STATUS" = 201 ]; then
  reh_run '{"service":"app","network":"sealed"}' "/stacks/$STACK/recipes/$(jq -r .id <<<"$QT_BODY")/rehearse"
  [ "$(jq -r .result <<<"$REH_ROW")" = failed ] || qt_fail "the ../outside.env recipe was expected to fail on the copy: $(jq -c '{result,reasons}' <<<"$REH_ROW")"
  why=$(jq -r '.reasons[]?' <<<"$REH_ROW" | grep -o 'edit-config-line: Path traversal rejected[^"]*' | head -1)
  [ -n "$why" ] || qt_fail "the ../outside.env recipe failed for another reason: $(jq -c .reasons <<<"$REH_ROW")"
  reh_nothing_left
else
  # Refused already when saved: as good, as long as it says why.
  why="HTTP $QT_STATUS at save: $QT_BODY"
  grep -qi 'stack folder\|traversal' <<<"$QT_BODY" || qt_fail "saving the ../outside.env recipe returned HTTP $QT_STATUS for another reason: $QT_BODY"
fi
[ "$(cat "$outside")" = NEW_FLAG=0 ] || qt_fail "the file outside the stack folder changed: '$(cat "$outside")'"
qt_log "a path out of the stack folder is refused: $why"

# 3. The .env recipe passes on the copy; the live .env is as it was (saved last: the stack's recipe is the newest one).
prove "$(env_recipe .env)"
[ "$(sha256sum "$(env_file)" | cut -d' ' -f1)" = "$env0" ] || qt_fail "the rehearsal changed the live .env: '$(cat "$(env_file)")'"
[ "$(app_image_id)" = "$(image_id 1)" ] && [ "$(app_env)" = NEW_FLAG=0 ] || qt_fail "the rehearsal touched the live app"
before=$(row_counts)
qt_log "after the rehearsal: live .env sha256 $env0 (unchanged, $(cat "$(env_file)")), app on v1; rows [$(tr '\n' ' ' <<<"$before")]"

# 4. In the window: the webhook replays the proven recipe live, unattended.
qt_api PATCH "/stacks/$STACK" '{"tags":[]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tags returned HTTP $QT_STATUS: $QT_BODY"
webhook 1 2 "$D2"
wait_note '^Updated app from 1 to 2 ' 600
qt_wait_health "$(app_id)" healthy 60
work_logs | grep -A3 '^Recipe before-up steps on app' | sed 's/^/  work log: /'
[ "$(app_image_id)" = "$(image_id 2)" ] || qt_fail "app does not run qtest-needsenv:2 after the update"
[ "$(compose_tag)" = qtest-needsenv:2 ] || qt_fail "the compose file says $(compose_tag), not qtest-needsenv:2"
[ "$(cat "$(env_file)")" = NEW_FLAG=1 ] || qt_fail ".env reads '$(cat "$(env_file)")', not NEW_FLAG=1"
[ "$(app_env)" = NEW_FLAG=1 ] || qt_fail "the live app's environment has '$(app_env)', not NEW_FLAG=1"
after=$(row_counts)
[ "$before" = "$after" ] || qt_fail "row counts changed: before [$before], after [$after]"
alerts=$(summaries | grep -c '^Alert: ' || true)
[ "$alerts" = 0 ] || qt_fail "$alerts ladder alerts after a clean apply: $(summaries | grep '^Alert: ')"
# Review P2-4: no backup copy of .env (or of the compose file) stays in the stack folder once the update is kept.
for i in $(seq 1 15); do
  left=$(find "$QT_RUN_DIR/stacks/$STACK" -name '*.bak')
  [ -z "$left" ] && break
  sleep 1
done
[ -z "$left" ] || qt_fail "backup files left in the stack folder after a kept update: $left"
qt_log "applied live: app $(compose_tag) healthy with $(app_env); .env $(cat "$(env_file)"), rows before [$(tr '\n' ' ' <<<"$before")] after [$(tr '\n' ' ' <<<"$after")], 0 alerts"
APPLY_OK=1
