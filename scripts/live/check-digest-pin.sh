#!/usr/bin/env bash
# Live check (C03): an update of a floating tag pins the digest the watcher sent, driven only through Quietus's API.
# 1. The fixture registry gets qtest-pin:stable twice with different content (busybox 1.36 = D1, then 1.37 = D2);
#    the host's local `stable` tag stays on the 1.36 image, as an old pull would leave it.
# 2. A webhook names D2, the owner clicks Update: the compose file says repo:stable@D2, the container runs the 1.37
#    image, and the local `stable` tag did not move.
# 3. The same with the tag in .env (APP_TAG): .env says stable@D2 and the bundled Compose brings it up.
# 4. stable is pushed a third time (busybox 1.35 = D3, fails its healthcheck): the update to D3 rolls back from the
#    .bak to repo:stable@D2 and the 1.37 image.
source "$(dirname "$0")/lib.sh"

PIN=qtest-pin
ENVS=qtest-pinenv
HOOK_SECRET="qtest-hook-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
REPO=""

image_id() { docker image inspect -f '{{.Id}}' "$1"; }
# The id D2 has on this host, asked by digest: the containerd image store numbers a pulled manifest differently from the
# multi-platform image it was pushed from, so the id of busybox:1.37 is not it.
d2_id() { image_id "$REPO@$D2"; }
version() { docker exec "$(qt_container "$1" app)" busybox | head -1 | grep -o 'v1\.[0-9]*'; }
runs_id() { docker inspect -f '{{.Image}}' "$(qt_container "$1" app)"; }

# push_stable BUSYBOX-TAG: push that busybox image as qtest-pin:stable; prints the digest the registry gave it.
push_stable() {
  local i
  docker tag "$QT_REGISTRY/busybox:$1" "$REPO:stable"
  for i in $(seq 1 10); do
    docker push -q "$REPO:stable" >/dev/null 2>&1 && break
    [ "$i" = 10 ] && qt_fail "could not push busybox:$1 as qtest-pin:stable"
    sleep 1
  done
  qt_registry_digest qtest-pin stable
}

# webhook STACK DIGEST: a watcher saw a new image under the same tag (custom webhook, shared secret in the header).
webhook() {
  local name body code
  name=$(docker inspect -f '{{.Name}}' "$(qt_container "$1" app)" | tr -d /)
  body=$(jq -nc --arg c "$name" --arg i "$REPO" --arg d "$2" '{container: $c, image: $i, currentTag: "stable", newTag: "stable", digest: $d}')
  code=$(curl -sS -o "$QT_RUN_DIR/last-hook" -w '%{http_code}' -H 'Content-Type: application/json' -H "X-Quietus-Secret: $HOOK_SECRET" -d "$body" "$QT_BASE/api/webhooks/watcher/custom")
  [ "$code" = 200 ] || qt_fail "webhook returned HTTP $code: $(cat "$QT_RUN_DIR/last-hook")"
  qt_log "webhook $1 stable@$2: $(jq -c '{decision,action}' "$QT_RUN_DIR/last-hook")"
  qt_api GET /stacks
  [ "$(jq -r --arg s "$1" '.stacks[] | select(.name == $s) | .pendingUpdate.digest' <<<"$QT_BODY")" = "$2" ] || qt_fail "no pending update with digest $2 on $1"
}

# click STACK: the owner's Update click on the stack page; it takes the pending update's digest.
click() {
  qt_api POST "/stacks/$1/update" '{"serviceName":"app","newTag":"stable","force":true}'
  qt_log "click $1: HTTP $QT_STATUS $(jq -c '{ok,rolledBack,message}' <<<"$QT_BODY")"
}

qt_registry busybox:1.35 busybox:1.36 busybox:1.37
REPO="$QT_REGISTRY/qtest-pin"
ID35=$(image_id "$QT_REGISTRY/busybox:1.35"); ID36=$(image_id "$QT_REGISTRY/busybox:1.36")
D1=$(push_stable 1.36)
D2=$(push_stable 1.37)
[ -n "$D1" ] && [ -n "$D2" ] && [ "$D1" != "$D2" ] || qt_fail "stable was not pushed twice with different digests (D1 $D1, D2 $D2)"
docker tag "$QT_REGISTRY/busybox:1.36" "$REPO:stable"  # the host's stable is the old one
[ "$(image_id "$REPO:stable")" = "$ID36" ] || qt_fail "local stable is not the 1.36 image"
qt_log "registry stable: D1 $D1 (1.36), then D2 $D2 (1.37); local stable is 1.36"

qt_start "$PIN" "$ENVS"
printf 'APP_TAG=stable\n' >"$QT_RUN_DIR/stacks/$ENVS/.env"  # written here: the repo ignores .env files
qt_admin
qt_api POST /stacks/sync
for s in "$PIN" "$ENVS"; do
  qt_api POST "/stacks/$s/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up $s returned HTTP $QT_STATUS: $QT_BODY"
  qt_wait_health "$(qt_container "$s" app)" healthy 30
  [ "$(runs_id "$s")" = "$ID36" ] || qt_fail "$s does not start on the 1.36 image"
done
qt_api POST /stacks/sync
qt_api PATCH /settings "{\"watcherWebhookSecret\":\"$HOOK_SECRET\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS: $QT_BODY"
# Out of the update window (12 h from now): a webhook only stores the pending update; the click runs it.
away="window:$(printf '%02d' $(( (10#$(date -u +%H) + 12) % 24 )))"
for s in "$PIN" "$ENVS"; do
  qt_api PATCH "/stacks/$s" "{\"tier\":\"auto-all\",\"startupGraceSec\":15,\"tags\":[\"$away\"]}"
  [ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack $s returned HTTP $QT_STATUS: $QT_BODY"
done

# --- 2. pin in the compose file ---
webhook "$PIN" "$D2"
click "$PIN"
[ "$QT_STATUS" = 200 ] && jq -e '.ok == true' <<<"$QT_BODY" >/dev/null || qt_fail "update of $PIN to stable@D2 failed"
grep -n "image:" "$QT_RUN_DIR/stacks/$PIN/docker-compose.yml" | sed 's/^/  compose: /'
grep -qx "    image: $REPO:stable@$D2" "$QT_RUN_DIR/stacks/$PIN/docker-compose.yml" || qt_fail "compose file does not pin $REPO:stable@$D2"
qt_wait_health "$(qt_container "$PIN" app)" healthy 30
[ "$(runs_id "$PIN")" = "$(d2_id)" ] && [ "$(version "$PIN")" = v1.37 ] || qt_fail "$PIN runs $(runs_id "$PIN"), not D2's image $(d2_id)"
[ "$(image_id "$REPO:stable")" = "$ID36" ] || qt_fail "the local stable tag moved to $(image_id "$REPO:stable")"
qt_log "pinned: compose says stable@D2, container runs $(d2_id) (1.37), local stable still $ID36 (1.36)"
qt_api GET /queue
jq -r '.workLogs[] | "\(.summary) | \(.details // "")"' <<<"$QT_BODY" | grep -F "Pinned:$REPO:stable@$D2" | sed 's/^/  work log: /' | head -3
jq -r '.workLogs[] | .details // ""' <<<"$QT_BODY" | grep -qF "Previous image: $REPO@$D1" || qt_fail "the work log does not name the previous digest D1"

# --- 3. pin in .env, brought up by the bundled Compose ---
qt_log "Compose inside the test Quietus: $(docker exec "$QT_NAME" docker compose version)"
webhook "$ENVS" "$D2"
click "$ENVS"
[ "$QT_STATUS" = 200 ] && jq -e '.ok == true' <<<"$QT_BODY" >/dev/null || qt_fail "update of $ENVS to stable@D2 failed"
sed 's/^/  .env: /' "$QT_RUN_DIR/stacks/$ENVS/.env"
grep -qx "APP_TAG=stable@$D2" "$QT_RUN_DIR/stacks/$ENVS/.env" || qt_fail ".env does not say APP_TAG=stable@$D2"
grep -q "qtest-pin:\${APP_TAG}" "$QT_RUN_DIR/stacks/$ENVS/docker-compose.yml" || qt_fail "the compose file of $ENVS was edited instead of .env"
qt_wait_health "$(qt_container "$ENVS" app)" healthy 30
[ "$(runs_id "$ENVS")" = "$(d2_id)" ] && [ "$(version "$ENVS")" = v1.37 ] || qt_fail "$ENVS runs $(runs_id "$ENVS"), not D2's image $(d2_id)"
[ "$(image_id "$REPO:stable")" = "$ID36" ] || qt_fail "the local stable tag moved to $(image_id "$REPO:stable")"
qt_log ".env pin: APP_TAG=stable@D2 came up on $(d2_id) (1.37); local stable still 1.36"

# --- 4. a bad image under the same tag rolls back to the pinned D2 ---
D3=$(push_stable 1.35)
[ -n "$D3" ] && [ "$D3" != "$D2" ] || qt_fail "stable was not pushed a third time (D3 $D3)"
docker tag "$QT_REGISTRY/busybox:1.36" "$REPO:stable"
qt_log "registry stable: D3 $D3 (1.35, fails its healthcheck)"
webhook "$PIN" "$D3"
click "$PIN"
[ "$QT_STATUS" = 500 ] && jq -e '.ok == false and .rolledBack == true' <<<"$QT_BODY" >/dev/null || qt_fail "update to stable@D3 was not reported as rolled back"
jq -e '.message | test("Health check failed")' <<<"$QT_BODY" >/dev/null || qt_fail "D3 was not rejected by its healthcheck"
grep -n "image:" "$QT_RUN_DIR/stacks/$PIN/docker-compose.yml" | sed 's/^/  compose: /'
grep -qx "    image: $REPO:stable@$D2" "$QT_RUN_DIR/stacks/$PIN/docker-compose.yml" || qt_fail "compose file not restored to stable@D2"
qt_wait_health "$(qt_container "$PIN" app)" healthy 30
[ "$(runs_id "$PIN")" = "$(d2_id)" ] && [ "$(version "$PIN")" = v1.37 ] || qt_fail "after the rollback $PIN runs $(runs_id "$PIN"), not D2's image $(d2_id) (1.35 is $ID35)"
[ "$(image_id "$REPO:stable")" = "$ID36" ] || qt_fail "the local stable tag moved to $(image_id "$REPO:stable")"
qt_log "rolled back: compose says stable@D2 again, container runs $(d2_id) (1.37), local stable still 1.36"

qt_log "PASS"
