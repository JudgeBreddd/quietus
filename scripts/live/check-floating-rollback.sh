#!/usr/bin/env bash
# Live check (R30): a failed update that pulled a floating tag BY TAG rolls back to the image the service ran before.
# The fixture registry plays the upstream: busybox:latest is first 1.36, then re-pushed as 1.35, which fails the
# fixture's healthcheck. A watcher webhook reports latest -> latest with NO digest, and Quietus's own registry check
# has no pending update (it is never asked here), so the update pulls `busybox:latest` by tag: the host's local tag
# moves to the 1.35 image. The health check fails and the rollback restores the compose file, still `busybox:latest`.
# 1. The stack starts on the 1.36 image; the local latest tag is the 1.36 image.
# 2. Webhook (wud, no digest) under auto-all: decision auto-update; the update runs and fails its health check.
# 3. After the rollback: the container runs the 1.36 image ID, the local latest tag points at the 1.36 image again,
#    the compose file is byte-for-byte the old one, and the work log's rolled-back row says the tag was pointed back
#    (which also proves the pull had moved it: the row is only written then).
# The test Quietus runs on the host network (bound to 127.0.0.1) so it reaches the fixture registry on 127.0.0.1,
# the same address Docker pulls from; the fixture itself uses network_mode none.
source "$(dirname "$0")/lib.sh"

STACK=qtest-float
QT_INNER_PORT=$QT_PORT
QT_RUN_ARGS=(--network host -e "QUIETUS_HOST=127.0.0.1" -e "QUIETUS_PORT=$QT_PORT")

qt_registry busybox:1.35 busybox:1.36
image_id() { docker image inspect -f '{{.Id}}' "$1"; }
ID35=$(image_id "$QT_REGISTRY/busybox:1.35"); ID36=$(image_id "$QT_REGISTRY/busybox:1.36")
qt_log "image IDs: 1.35 $ID35, 1.36 $ID36"
# push_latest BUSYBOX-TAG: push that image as the registry's busybox:latest. The local latest tag goes back to 1.36
# at once (docker tag moved it only to push), so only Quietus's own pull by tag can move it afterwards.
push_latest() {
  docker tag "$QT_REGISTRY/busybox:$1" "$QT_REGISTRY/busybox:latest"
  docker push -q "$QT_REGISTRY/busybox:latest" >/dev/null || qt_fail "could not push busybox:$1 as latest"
  docker tag "$QT_REGISTRY/busybox:1.36" "$QT_REGISTRY/busybox:latest"
}
runs() { docker inspect -f '{{.Image}}' "$(qt_container "$STACK" app)"; }
push_latest 1.36

# --- 1. the stack on 1.36 ---
qt_start "$STACK"
qt_admin
qt_api POST /stacks/sync
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up of $STACK returned HTTP $QT_STATUS: $QT_BODY"
id0=$(qt_container "$STACK" app)
qt_wait_health "$id0" healthy
[ "$(runs)" = "$ID36" ] || qt_fail "$STACK does not start on the 1.36 image"
COMPOSE="$QT_RUN_DIR/stacks/$STACK/docker-compose.yml"
cp "$COMPOSE" "$QT_RUN_DIR/compose.before"
# A short grace so the failed update gives up in ~20 s instead of 120 s; auto-all so the webhook applies it.
qt_api PATCH "/stacks/$STACK" '{"startupGraceSec":20,"tier":"auto-all"}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack returned HTTP $QT_STATUS: $QT_BODY"
qt_api POST /stacks/sync
qt_api GET /stacks
p=$(jq -c --arg s "$STACK" '.stacks[] | select(.name == $s) | .pendingUpdate' <<<"$QT_BODY")
[ "$p" = null ] || qt_fail "$STACK already has a pending update before the webhook (the check needs none from the registry): $p"

# --- 2. a bad rebuild upstream, reported by a webhook with no digest ---
push_latest 1.35
[ "$(image_id "$QT_REGISTRY/busybox:latest")" = "$ID36" ] || qt_fail "the local latest tag is not the 1.36 image before the webhook"
qt_log "fixture registry: busybox:latest = 1.35 (fails its healthcheck); the local latest tag is still the 1.36 image"
secret="qtest-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
qt_api PATCH /settings "{\"watcherWebhookSecret\":\"$secret\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
name=$(docker inspect -f '{{.Name}}' "$id0" | sed 's|^/||')
hook=$(curl -sS -H 'Content-Type: application/json' -H "X-Quietus-Secret: $secret" --data-binary @- "$QT_BASE/api/webhooks/watcher/wud" \
  <<<"{\"name\":\"$name\",\"image\":{\"name\":\"$QT_REGISTRY/busybox\",\"tag\":{\"value\":\"latest\"}},\"result\":{\"tag\":\"latest\"}}")
qt_log "webhook latest -> latest, no digest, under auto-all: $hook"
jq -e '.decision == "auto-update"' <<<"$hook" >/dev/null || qt_fail "the webhook was not an auto-update: $hook"

# --- 3. the update fails and is rolled back to the old image ID ---
# rollback_rows: this stack's work-log rows about the failed update's end, newest first.
rollback_rows() {
  qt_api GET /queue
  jq -c --arg s "$STACK" '[.workLogs[] | select(.stackName == $s and (.summary | test("^Rolled back app|^Rollback of app|refused before the container was touched")))]' <<<"$QT_BODY"
}
rows='[]'
for i in $(seq 1 90); do
  rows=$(rollback_rows)
  [ "$(jq length <<<"$rows")" -gt 0 ] && break
  sleep 2
done
[ "$(jq length <<<"$rows")" = 1 ] || qt_fail "wanted one rollback row for $STACK within 180 s, got $rows"
qt_log "work log: $(jq -c '.[0] | {outcome, summary, details: (.details // "" | .[0:600])}' <<<"$rows")"
jq -e '.[0].outcome == "rolled-back" and (.[0].summary | test("^Rolled back app"))' <<<"$rows" >/dev/null ||
  qt_fail "the update was not reported as rolled back"
jq -e '.[0].details | test("Health check failed")' <<<"$rows" >/dev/null || qt_fail "the update was not rejected by its healthcheck"
jq -e '.[0].details | test("The pull moved the local tag")' <<<"$rows" >/dev/null ||
  qt_fail "the rolled-back row does not say the local tag was pointed back (was the image pulled by tag at all?)"
id1=$(qt_container "$STACK" app)
[ "$(wc -w <<<"$id1")" = 1 ] || qt_fail "expected one app container in project $STACK, found: $id1"
[ "$id1" != "$id0" ] || qt_fail "the container was never recreated (still $id0)"
[ "$(runs)" = "$ID36" ] || qt_fail "after the rollback $STACK runs $(runs), not the 1.36 image $ID36 (1.35 is $ID35)"
qt_wait_health "$id1" healthy 30
[ "$(image_id "$QT_REGISTRY/busybox:latest")" = "$ID36" ] ||
  qt_fail "after the rollback the local latest tag is $(image_id "$QT_REGISTRY/busybox:latest"), not the 1.36 image"
cmp -s "$COMPOSE" "$QT_RUN_DIR/compose.before" || qt_fail "the compose file is not byte-for-byte the old one"
qt_log "PASS: a failed by-tag update of latest rolled back to the old image ID $ID36; the local tag points at it again"
