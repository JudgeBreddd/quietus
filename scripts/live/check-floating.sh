#!/usr/bin/env bash
# Live check (C03): floating tags checked against their registry by digest, and a registry pending update applied by
# that digest, driven through Quietus's HTTP API and its own window scheduler.
# The fixture registry plays the upstream: busybox:latest is first 1.36, then re-pushed (a rebuilt tag). The host's
# local `latest` tag stays on the 1.36 image throughout, as its last pull left it; only a pull by tag could move it.
# 1. Fresh: qtest-float (latest) is floating-current, qtest-float-pin (1.36) is pinned and asks nobody.
# 2. latest re-pushed as 1.37: floating-behind with the registry's new digest; a pending update (watcher registry,
#    diff unknown, that digest) is stored and nothing is applied on the default tier: same container, same image.
# 3. Registry stopped: could-not-check after its tries, the pending update unchanged, one work-log line.
# 4. latest pushed back to 1.36: floating-current again, and the registry's pending update is cleared.
# 5. latest re-pushed as 1.35 (fails its healthcheck). The Stacks row in a real browser (ui-rehearse.mjs REGISTRY=1)
#    at 1440 and 390 px: Latest, Update enabled, no hold line; screenshots in SHOTS (default the run folder). Then
#    auto-all with no window tag: the scheduler applies it by repo@digest, the health check fails, and it rolls back:
#    the compose file is byte-for-byte the old one, the container runs the old image ID, the local tag never moved.
#    Then the browser (ui-rehearse.mjs NOTE=1) at 1440 and 390 px: qtest-float's container row shows the floating note,
#    qtest-float-pin's does not; both stacks' detail saved in SHOTS.
# 6. latest re-pushed as 1.37: the scheduler applies it: the compose file pins latest@<digest>, the container runs the
#    1.37 image ID, and the local tag still never moved. Pinned by Quietus, it still floats: the check is
#    floating-current against the pinned digest and the browser still shows the note (screenshots c03-ui-note-pinned-*).
#    latest re-pushed as 1.36: floating-behind (running = the pinned 1.37 digest), and the scheduler applies it again:
#    the compose file pins latest@<1.36 digest> (one digest, never two) and the container runs the 1.36 image ID.
# 7. Under auto-minor, a watcher webhook for latest -> latest is `notify-only`: an unclassified change never auto-applies.
# The test Quietus runs on the host network (bound to 127.0.0.1) so it reaches the fixture registry on 127.0.0.1,
# the same address Docker pulls from; the fixtures themselves use network_mode none.
source "$(dirname "$0")/lib.sh"

STACK=qtest-float
PIN=qtest-float-pin
QT_INNER_PORT=$QT_PORT
TICK_MS=5000
QT_RUN_ARGS=(--network host -e "QUIETUS_HOST=127.0.0.1" -e "QUIETUS_PORT=$QT_PORT" -e "QUIETUS_WINDOW_TICK_MS=$TICK_MS")

qt_registry busybox:1.35 busybox:1.36 busybox:1.37
image_id() { docker image inspect -f '{{.Id}}' "$1"; }
ID35=$(image_id "$QT_REGISTRY/busybox:1.35"); ID36=$(image_id "$QT_REGISTRY/busybox:1.36"); ID37=$(image_id "$QT_REGISTRY/busybox:1.37")
qt_log "image IDs: 1.35 $ID35, 1.36 $ID36, 1.37 $ID37"
# push_latest BUSYBOX-TAG: push that image as the registry's busybox:latest; prints its digest. The local latest tag
# goes back to 1.36 at once (docker tag moved it only to push).
push_latest() {
  docker tag "$QT_REGISTRY/busybox:$1" "$QT_REGISTRY/busybox:latest"
  docker push -q "$QT_REGISTRY/busybox:latest" >/dev/null || qt_fail "could not push busybox:$1 as latest"
  docker tag "$QT_REGISTRY/busybox:1.36" "$QT_REGISTRY/busybox:latest"
  qt_registry_digest busybox latest
}
local_latest() {
  [ "$(image_id "$QT_REGISTRY/busybox:latest")" = "$ID36" ] || qt_fail "the local latest tag moved to $(image_id "$QT_REGISTRY/busybox:latest")"
}
d136=$(push_latest 1.36)
qt_log "fixture registry: busybox:latest = 1.36 ($d136)"

qt_start "$STACK" "$PIN"
qt_admin
qt_api POST /stacks/sync
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up of $STACK returned HTTP $QT_STATUS: $QT_BODY"
qt_wait_health "$(qt_container "$STACK" app)" healthy
qt_api POST "/stacks/$PIN/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up of $PIN returned HTTP $QT_STATUS: $QT_BODY"
qt_wait_health "$(qt_container "$PIN" app)" running
qt_api POST /stacks/sync
id0=$(qt_container "$STACK" app)
img0=$(docker inspect -f '{{.Image}}' "$id0")
[ "$img0" = "$ID36" ] || qt_fail "$STACK does not start on the 1.36 image"
COMPOSE="$QT_RUN_DIR/stacks/$STACK/docker-compose.yml"
cp "$COMPOSE" "$QT_RUN_DIR/compose.before"

check() {
  qt_api POST /updates/check-floating
  [ "$QT_STATUS" = 200 ] || qt_fail "check-floating returned HTTP $QT_STATUS: $QT_BODY"
  qt_log "check-floating: $(jq -c '[.checks[] | select(.stackName | startswith("qtest-float")) | {stackName, tag, state, runningDigest: (.runningDigest // "" | .[0:19]), remoteDigest: (.remoteDigest // "" | .[0:19]), error}]' <<<"$QT_BODY")"
}
state_of() { jq -r --arg s "$1" '[.checks[] | select(.stackName == $s)][0].state' <<<"$QT_BODY"; }
stack_json() { qt_api GET /stacks; jq -c --arg s "$1" '.stacks[] | select(.name == $s)' <<<"$QT_BODY"; }
pending() { stack_json "$1" | jq -c '.pendingUpdate'; }
runs() { docker inspect -f '{{.Image}}' "$(qt_container "$STACK" app)"; }
# registry_pending DIGEST: the stored pending update is the registry's latest -> latest at DIGEST; prints it.
registry_pending() {
  local p
  p=$(pending "$STACK")
  jq -e --arg d "$1" '.watcher == "registry" and .semverDiff == "unknown" and .digest == $d and .currentTag == "latest" and .newTag == "latest" and .heldReason == null' <<<"$p" >/dev/null ||
    qt_fail "$STACK pending update is not the registry's latest -> latest at $1 with no hold: $p"
  echo "$p"
}

# --- 1. fresh ---
check
[ "$(state_of "$STACK")" = floating-current ] || qt_fail "fresh $STACK is $(state_of "$STACK"), wanted floating-current"
[ "$(state_of "$PIN")" = pinned ] || qt_fail "$PIN is $(state_of "$PIN"), wanted pinned"
jq -e --arg s "$STACK" --arg d "$d136" '[.checks[] | select(.stackName == $s)][0] | .runningDigest == $d and .remoteDigest == $d' <<<"$QT_BODY" >/dev/null ||
  qt_fail "fresh $STACK digests are not both $d136"
p=$(pending "$STACK")
[ "$p" = null ] || qt_fail "fresh $STACK has a pending update: $p"

# --- 2. latest rebuilt upstream: recorded, not applied on the default tier ---
d137=$(push_latest 1.37)
qt_log "fixture registry: busybox:latest = 1.37 ($d137)"
check
[ "$(state_of "$STACK")" = floating-behind ] || qt_fail "$STACK after the re-push is $(state_of "$STACK"), wanted floating-behind"
[ "$(state_of "$PIN")" = pinned ] || qt_fail "$PIN is $(state_of "$PIN"), wanted pinned"
p=$(registry_pending "$d137")
qt_log "$STACK pending update: $p (tier $(stack_json "$STACK" | jq -r .tier))"
[ "$(qt_container "$STACK" app)" = "$id0" ] && [ "$(docker inspect -f '{{.Image}}' "$id0")" = "$img0" ] ||
  qt_fail "the check changed the running container (the default tier applies nothing)"

# --- 3. registry down: could-not-check, pending update unchanged ---
docker stop -t 1 "$QT_REG_NAME" >/dev/null
check
docker start "$QT_REG_NAME" >/dev/null
[ "$(state_of "$STACK")" = could-not-check ] || qt_fail "$STACK with the registry down is $(state_of "$STACK"), wanted could-not-check"
jq -e --arg s "$STACK" '[.checks[] | select(.stackName == $s)][0].error | test("3 tries")' <<<"$QT_BODY" >/dev/null ||
  qt_fail "the could-not-check error does not say it tried 3 times"
p2=$(pending "$STACK")
[ "$p2" = "$p" ] || qt_fail "the pending update changed while the registry was down: before $p, after $p2"
qt_api GET /queue
wl=$(jq -c --arg s "$STACK" '[.workLogs[] | select(.stackName == $s and (.summary | test("^Could not check"))) | .summary[0:200]]' <<<"$QT_BODY")
qt_log "work log, could-not-check lines for $STACK: $wl"
[ "$(jq length <<<"$wl")" = 1 ] || qt_fail "wanted one could-not-check work-log line for $STACK, got $wl"
for i in $(seq 1 20); do curl -fsS "http://$QT_REGISTRY/v2/" >/dev/null 2>&1 && break; sleep 0.5; done

# --- 4. latest back to 1.36: current again, registry pending update cleared ---
push_latest 1.36 >/dev/null
check
[ "$(state_of "$STACK")" = floating-current ] || qt_fail "$STACK after latest went back is $(state_of "$STACK"), wanted floating-current"
p=$(pending "$STACK")
[ "$p" = null ] || qt_fail "the registry's pending update was not cleared: $p"
qt_log "$STACK pending update after latest went back: $p"

# --- 5. a bad rebuild: the row in a browser, then the scheduler applies it by digest and rolls back ---
d135=$(push_latest 1.35)
qt_log "fixture registry: busybox:latest = 1.35 ($d135, fails its healthcheck)"
check
[ "$(state_of "$STACK")" = floating-behind ] || qt_fail "$STACK after the 1.35 push is $(state_of "$STACK"), wanted floating-behind"
p=$(registry_pending "$d135")
# auto-all, out of its window (12 h from now) while the browser looks, so the scheduler waits.
away="window:$(printf '%02d' $(( (10#$(date -u +%H) + 12) % 24 )))"
qt_api PATCH "/stacks/$STACK" "{\"tier\":\"auto-all\",\"startupGraceSec\":15,\"tags\":[\"$away\"]}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tier auto-all returned HTTP $QT_STATUS: $QT_BODY"
SHOTS=${SHOTS:-$QT_RUN_DIR/shots}
mkdir -p "$SHOTS"
# TMPDIR=/tmp for Chromium only: a long TMPDIR overflows its singleton socket path (108 bytes) and it aborts.
ui=$(TMPDIR=/tmp REGISTRY=1 QT_BASE=$QT_BASE QT_COOKIES=$QT_COOKIES STACK=$STACK OUT=$SHOTS node "$(dirname "$0")/ui-rehearse.mjs" 2>&1) ||
  qt_fail "browser check of the registry pending row failed: $ui"
qt_log "browser: $(tr '\n' ';' <<<"$ui")"
[ "$(runs)" = "$ID36" ] || qt_fail "the browser step changed the running image"
qt_api PATCH "/stacks/$STACK" '{"tags":[]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tags [] returned HTTP $QT_STATUS: $QT_BODY"
qt_log "window tag removed: the scheduler (tick ${TICK_MS} ms) runs the update now"
f=null
for i in $(seq 1 60); do
  f=$(stack_json "$STACK" | jq -c --arg d "$d135" '[.failedUpdates[]? | select(.digest == $d and (.message | test("interrupted") | not))][0]')
  [ "$f" != null ] && break
  sleep 2
done
qt_log "failed update record: $(jq -c '{tag, digest: .digest[0:19], message: .message[0:160]}' <<<"$f")"
[ "$f" != null ] || qt_fail "the scheduler did not run (and fail) the update to $d135 within 120 s"
jq -e '.message | test("Health check failed")' <<<"$f" >/dev/null || qt_fail "the 1.35 update did not fail on its health check: $f"
qt_api GET /queue
jq -r --arg s "$STACK" '.workLogs[] | select(.stackName == $s and (.outcome == "rolled-back" or .outcome == "updated")) | "\(.outcome): \(.summary[0:160])"' <<<"$QT_BODY" | sed 's/^/  work log: /' | head -3
jq -e --arg s "$STACK" '[.workLogs[] | select(.stackName == $s and .outcome == "rolled-back")] | length == 1' <<<"$QT_BODY" >/dev/null || qt_fail "no single rolled-back work-log line"
cmp -s "$COMPOSE" "$QT_RUN_DIR/compose.before" || qt_fail "the compose file was not restored: $(grep image: "$COMPOSE")"
qt_log "compose after the rollback: $(grep image: "$COMPOSE" | tr -s ' ') (byte-identical to before)"
qt_wait_health "$(qt_container "$STACK" app)" healthy 30
[ "$(runs)" = "$ID36" ] || qt_fail "after the rollback $STACK runs $(runs), not the old image $ID36 (1.35 is $ID35)"
local_latest
[ "$(image_id "$QT_REGISTRY/busybox@$d135")" = "$ID35" ] || qt_fail "the update did not pull busybox@$d135"
qt_log "rolled back: runs the old image $ID36 (1.36); local latest still $ID36; it had pulled busybox@$d135 = $ID35 by digest only"
fl=$(stack_json "$STACK" | jq -c '[.containers[] | .floating]'); fp=$(stack_json "$PIN" | jq -c '[.containers[] | .floating]')
[ "$fl" = '[true]' ] && [ "$fp" = '[false]' ] || qt_fail "floating flags: $STACK $fl (want [true]), $PIN $fp (want [false])"
ui=$(TMPDIR=/tmp NOTE=1 QT_BASE=$QT_BASE QT_COOKIES=$QT_COOKIES STACK=$STACK PIN=$PIN OUT=$SHOTS node "$(dirname "$0")/ui-rehearse.mjs" 2>&1) ||
  qt_fail "browser check of the floating note failed: $ui"
qt_log "browser (note): $(tr '\n' ';' <<<"$ui")"

# --- 6. a good rebuild: the scheduler applies it by digest ---
d137=$(push_latest 1.37)
qt_log "fixture registry: busybox:latest = 1.37 ($d137)"
check
p=$(registry_pending "$d137")
for i in $(seq 1 60); do
  [ "$(pending "$STACK")" = null ] && [ "$(runs)" = "$ID37" ] && break
  sleep 2
done
[ "$(pending "$STACK")" = null ] || qt_fail "the update to $d137 did not run within 120 s: $(pending "$STACK")"
grep -n "image:" "$COMPOSE" | sed 's/^/  compose: /'
grep -qx "    image: $QT_REGISTRY/busybox:latest@$d137" "$COMPOSE" || qt_fail "the compose file does not pin busybox:latest@$d137"
qt_wait_health "$(qt_container "$STACK" app)" healthy 30
[ "$(runs)" = "$ID37" ] || qt_fail "$STACK runs $(runs), not the 1.37 image $ID37"
local_latest
qt_log "applied: compose pins latest@$d137, the container runs $ID37 (1.37), local latest still $ID36 (1.36)"
# Quietus's own pin still floats: checked against the pinned digest, and the note stays.
check
[ "$(state_of "$STACK")" = floating-current ] || qt_fail "after Quietus's pin $STACK is $(state_of "$STACK"), wanted floating-current"
jq -e --arg s "$STACK" --arg d "$d137" '[.checks[] | select(.stackName == $s)][0] | .runningDigest == $d and .remoteDigest == $d' <<<"$QT_BODY" >/dev/null ||
  qt_fail "after Quietus's pin the running and remote digests are not both $d137"
[ "$(stack_json "$STACK" | jq -c '[.containers[] | .floating]')" = '[true]' ] || qt_fail "after Quietus's pin $STACK is not floating: $(stack_json "$STACK" | jq -c '.containers')"
qt_log "after Quietus's pin: floating-current against $d137; Quietus lists the image as $(stack_json "$STACK" | jq -r '.containers[0].image'), floating true"
ui=$(TMPDIR=/tmp NOTE=1 NOTE_TAG=-pinned QT_BASE=$QT_BASE QT_COOKIES=$QT_COOKIES STACK=$STACK PIN=$PIN OUT=$SHOTS node "$(dirname "$0")/ui-rehearse.mjs" 2>&1) ||
  qt_fail "browser check of the floating note after Quietus's pin failed: $ui"
qt_log "browser (note after the pin): $(tr '\n' ';' <<<"$ui")"

# latest moves again: the pinned service is behind, and the scheduler applies it (a second pin replaces the first).
push_latest 1.36 >/dev/null
qt_log "fixture registry: busybox:latest = 1.36 again ($d136)"
check
[ "$(state_of "$STACK")" = floating-behind ] || qt_fail "pinned $STACK after latest moved is $(state_of "$STACK"), wanted floating-behind"
jq -e --arg s "$STACK" --arg r "$d137" --arg d "$d136" '[.checks[] | select(.stackName == $s)][0] | .runningDigest == $r and .remoteDigest == $d' <<<"$QT_BODY" >/dev/null ||
  qt_fail "pinned $STACK behind: running is not $d137 or remote is not $d136"
for i in $(seq 1 60); do
  [ "$(pending "$STACK")" = null ] && [ "$(runs)" = "$ID36" ] && break
  sleep 2
done
[ "$(pending "$STACK")" = null ] || qt_fail "the second update to $d136 did not run within 120 s: $(pending "$STACK")"
grep -n "image:" "$COMPOSE" | sed 's/^/  compose: /'
grep -qx "    image: $QT_REGISTRY/busybox:latest@$d136" "$COMPOSE" || qt_fail "the compose file does not pin busybox:latest@$d136 (one digest)"
qt_wait_health "$(qt_container "$STACK" app)" healthy 30
[ "$(runs)" = "$ID36" ] || qt_fail "$STACK runs $(runs), not the 1.36 image $ID36"
local_latest
qt_log "second update applied by the scheduler: compose pins latest@$d136 (the 1.37 pin replaced), the container runs $ID36 (1.36)"

# --- 7. auto-minor: an unknown diff goes to the agent queue, nothing is applied ---
id7=$(qt_container "$STACK" app)
img7=$(runs)
qt_api GET "/stacks/$STACK/backups"
b0=$(jq '.backups | length' <<<"$QT_BODY")
qt_api PATCH "/stacks/$STACK" '{"tier":"auto-minor"}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tier returned HTTP $QT_STATUS: $QT_BODY"
secret="qtest-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
qt_api PATCH /settings "{\"watcherWebhookSecret\":\"$secret\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
name=$(docker inspect -f '{{.Name}}' "$id7" | sed 's|^/||')
hook=$(curl -sS -H 'Content-Type: application/json' -H "X-Quietus-Secret: $secret" --data-binary @- "$QT_BASE/api/webhooks/watcher/wud" \
  <<<"{\"name\":\"$name\",\"image\":{\"name\":\"$QT_REGISTRY/busybox\",\"tag\":{\"value\":\"latest\"},\"digest\":{\"value\":\"$d136\"}},\"result\":{\"tag\":\"latest\",\"digest\":\"$d136\"}}")
qt_log "webhook latest -> latest under auto-minor: $hook"
# R13: a new image of a floating tag is unclassified, so auto-minor hands it to the agent queue and never applies it.
jq -e '.decision == "queue-agent"' <<<"$hook" >/dev/null ||
  qt_fail "the webhook for latest -> latest did not go to the agent queue under auto-minor: $hook"
sleep "$((TICK_MS * 2 / 1000))"
[ "$(qt_container "$STACK" app)" = "$id7" ] && [ "$(runs)" = "$img7" ] ||
  qt_fail "the webhook changed the running container under auto-minor"
qt_api GET "/stacks/$STACK/backups"
n=$(jq '.backups | length' <<<"$QT_BODY")
qt_log "backups of $STACK before and after the webhook (an update run takes one first): $b0, $n"
[ "$n" = "$b0" ] || qt_fail "an update ran under auto-minor: backups $b0 -> $n"
qt_log "PASS: floating tags are checked by digest; a registry pending update is applied by repo@digest, a failed one rolls back to the old image ID, and the local tag never moves"
