#!/usr/bin/env bash
# Live check (U07): quietus.* labels in a real compose file set the stack's policy.
# 1. A fresh Quietus takes tier, tags, backup schedule and probe from the labels Docker reports.
# 2. An edit of a labelled field is refused with the label's name.
# 3. A label baked into the image is ignored: that stack stays unassigned and says why.
# 4. A tier with a typo makes the stack unassigned; with the label gone the field can be edited again.
source "$(dirname "$0")/lib.sh"

STACK=qtest-labels BAKED=qtest-baked
qt_registry busybox:1.36
docker build -q -t "$QT_REGISTRY/$BAKED:1" - >/dev/null <<D
FROM $QT_REGISTRY/busybox:1.36
LABEL quietus.tier=auto-all
D

qt_start "$STACK" "$BAKED"
qt_admin
file="$QT_RUN_DIR/stacks/$STACK/docker-compose.yml"

up() {
  qt_api POST "/stacks/$1/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up of $1 returned HTTP $QT_STATUS: $QT_BODY"
  qt_api POST /stacks/sync
  [ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
}
# stack NAME: the stack as the API gives it, in $QT_BODY
stack() {
  qt_api GET /stacks
  QT_BODY=$(jq -c --arg s "$1" '.stacks[] | select(.name == $s) | {tier, tags, backupSchedule, httpProbeUrl, labelFields, labelWarnings}' <<<"$QT_BODY")
}

qt_api POST /stacks/sync
up "$STACK"
stack "$STACK"
qt_log "labelled: $QT_BODY"
jq -e '.tier == "auto-minor" and (.tags | sort) == ["media", "window:02-05"] and .backupSchedule == "daily-03" and .httpProbeUrl == "http://127.0.0.1:9/health" and .labelFields.tier == "quietus.tier" and (.labelWarnings | length) == 0' <<<"$QT_BODY" >/dev/null || qt_fail "the labels did not set the policy"

qt_api PATCH "/stacks/$STACK" '{"tier":"auto-all"}'
[ "$QT_STATUS" = 409 ] && jq -e '.code == "set-by-label" and (.error | test("quietus.tier"))' <<<"$QT_BODY" >/dev/null || qt_fail "editing a labelled tier gave HTTP $QT_STATUS: $QT_BODY"
qt_log "edit refused: $(jq -r .error <<<"$QT_BODY")"

up "$BAKED"
id=$(qt_container "$BAKED" app)
[ "$(docker inspect -f '{{index .Config.Labels "quietus.tier"}}' "$id")" = auto-all ] || qt_fail "the fixture image does not carry quietus.tier, so this proves nothing"
stack "$BAKED"
qt_log "baked into the image: $QT_BODY"
jq -e '.tier == "unassigned" and .labelFields == null and (.labelWarnings | length) == 1' <<<"$QT_BODY" >/dev/null || qt_fail "a label from the image was used"

sed -i 's/quietus.tier: auto-minor/quietus.tier: auto-minr/' "$file"
up "$STACK"
stack "$STACK"
qt_log "typo: $QT_BODY"
jq -e '.tier == "unassigned" and (.labelWarnings[0] | test("auto-minr"))' <<<"$QT_BODY" >/dev/null || qt_fail "a tier with a typo did not read as unassigned"

sed -i '/quietus.tier:/d' "$file"
up "$STACK"
qt_api PATCH "/stacks/$STACK" '{"tier":"pinned"}'
[ "$QT_STATUS" = 200 ] || qt_fail "the tier could not be edited after its label was removed: HTTP $QT_STATUS $QT_BODY"
qt_api POST /stacks/sync
stack "$STACK"
jq -e '.tier == "pinned" and .labelFields.tier == null and .labelFields.tags == "quietus.tags"' <<<"$QT_BODY" >/dev/null || qt_fail "after removing the tier label: $QT_BODY"

qt_log "PASS"
