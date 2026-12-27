#!/usr/bin/env bash
# Live check (C04 step 7 UI): the rehearsal report on the stack, the recipe's steps, the approval screen for a recipe
# with a cost, and the Rehearsed updates settings card, in a real browser at 390 and 1440 px (ui-rehearse.mjs C04=...).
# Fixture qtest-needsenv (apply-lib.sh): app v2 refuses to start unless conf/app.env says NEW_FLAG=1.
# 1. Out of the window, the watcher reports v2: the row says Not rehearsed.
# 2. The plain swap fails on the copy: the badge says failed and the report says why (NEW_FLAG must be 1).
# 3. The conf/app.env recipe with one cost passes on the copy. In the window the webhook holds it (policy wait): the
#    button says Review and approve, the drawer lists the steps and the cost, the click opens the approval screen.
#    Decline at both widths changes nothing (live still v1).
# 3b. C04 UI review P1-1: the stack made PROTECTED and the update reported again (no recipeHold: a protected stack never
#    gets one). The button still says Review and approve (the stacks list's recipeCosts) and the plain click opens the approval screen (the server's 409). Decline at 390 px; at
#    1440 px Approve, then the typed-name dialog, then the update runs: app on v2, conf/app.env NEW_FLAG=1, rows equal.
# 4. Settings: the card with the radio rows worded as asked, the stop patterns and the max age.
# Screenshots c04-ui-*.png in QT_SHOTS_DIR. The log's first line is the head sha, its last line PASS or FAIL.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
source "$(dirname "$0")/apply-lib.sh"
COST="the app's session cache is cleared (everyone signs in again)"
# The image under test must be built from this head (qt_build labels it; run-all.sh rebuilds): a direct run tests an old image otherwise.
[ "$(docker image inspect -f '{{index .Config.Labels "quietus.head"}}' "$QT_IMAGE" 2>/dev/null)" = "$(git -C "$QT_REPO" rev-parse HEAD)" ] || qt_fail "image $QT_IMAGE was not built from head $(git -C "$QT_REPO" rev-parse --short HEAD): run it through run-all.sh (or qt_build)"

apply_setup
OUT=${QT_SHOTS_DIR:-$QT_RUN_DIR/shots}
mkdir -p "$OUT"
ui() { TMPDIR=/tmp C04=$1 COST=$COST QT_BASE=$QT_BASE QT_COOKIES=$QT_COOKIES STACK=$STACK OUT=$OUT node "$(dirname "$0")/ui-rehearse.mjs" || qt_fail "browser stage $1 failed"; }

# 1. A pending update, no rehearsal yet.
webhook 1 2 "$D2"
ui none

# 2. The plain swap fails on the copy.
reh_run "{\"service\":\"app\",\"newDigest\":\"$QT_REGISTRY/qtest-needsenv@$D2\"}"
[ "$(jq -r .result <<<"$REH_ROW")" = failed ] || qt_fail "the plain swap was expected to fail: $(jq -c '{result,reasons}' <<<"$REH_ROW")"
reh_nothing_left
ui failed

# 3. A recipe with a cost: proven, then held in the window, then declined and approved in the browser.
prove "$(env_recipe | jq -c --arg c "$COST" '.costs = [$c]')"
before=$(row_counts)
qt_api PATCH "/stacks/$STACK" '{"tags":[]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tags returned HTTP $QT_STATUS: $QT_BODY"
webhook 1 2 "$D2"
for i in $(seq 1 60); do
  qt_api GET /stacks
  hold=$(jq -c --arg s "$STACK" '.stacks[] | select(.name == $s) | .pendingUpdate.recipeHold // empty' <<<"$QT_BODY")
  [ -n "$hold" ] && break
  sleep 1
done
jq -e '.wayOut | index("click")' <<<"$hold" >/dev/null || qt_fail "the costly recipe did not hold for a click: '$hold'"
qt_log "held for approval: $(jq -c '{reason, wayOut}' <<<"$hold")"
[ "$(app_image_id)" = "$(image_id 1)" ] || qt_fail "the held update touched live"
ui approve
[ "$(app_image_id)" = "$(image_id 1)" ] || qt_fail "Decline touched live"

# 3b. The same recipe on a protected stack, which never gets a recipeHold.
qt_api PATCH "/stacks/$STACK" '{"tags":["protected"]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tags protected returned HTTP $QT_STATUS: $QT_BODY"
webhook 1 2 "$D2"
qt_api GET /stacks
pend=$(jq -c --arg s "$STACK" '.stacks[] | select(.name == $s) | .pendingUpdate' <<<"$QT_BODY")
[ "$(jq -r '.newTag' <<<"$pend")" = 2 ] && [ "$(jq -r '.recipeHold // "none"' <<<"$pend")" = none ] || qt_fail "protected: expected a pending update to 2 with no recipeHold: $pend"
qt_log "protected: pending update to 2, no recipeHold"
qt_api POST "/stacks/$STACK/update" '{"serviceName":"app","newTag":"2"}'
[ "$QT_STATUS" = 409 ] && [ "$(jq -r .needsApproval <<<"$QT_BODY")" = true ] && [ "$(jq -r .recipeId <<<"$QT_BODY")" = "$RID" ] || qt_fail "protected plain click: expected 409 needsApproval for $RID, got HTTP $QT_STATUS: $QT_BODY"
qt_log "protected plain click (API, no name): HTTP 409 $(jq -c '{needsApproval, recipeId}' <<<"$QT_BODY")"
[ "$(app_image_id)" = "$(image_id 1)" ] || qt_fail "the plain click touched live"
ui protected
qt_wait_health "$(app_id)" healthy 60
[ "$(app_image_id)" = "$(image_id 2)" ] || qt_fail "app does not run v2 after Approve"
[ "$(cat "$(conf_file)")" = NEW_FLAG=1 ] || qt_fail "conf/app.env reads '$(cat "$(conf_file)")' after Approve"
after=$(row_counts)
[ "$before" = "$after" ] || qt_fail "row counts changed: before [$before], after [$after]"
qt_log "approved in the browser on the protected stack: app $(compose_tag) healthy, conf/app.env NEW_FLAG=1, rows [$(tr '\n' ' ' <<<"$after")]"

# 4. Settings.
ui settings
qt_log "screenshots in $OUT: $(ls "$OUT"/c04-ui-*.png | xargs -n1 basename | tr "\n" " ")"
APPLY_OK=1
