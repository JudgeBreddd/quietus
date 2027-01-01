#!/usr/bin/env bash
# Live check (0.3.1): a protected stack on auto-minor installs small updates by itself, in its window, on a real Docker.
# 1. qtest-upd runs busybox 1.36, tagged protected, on auto-minor, with an update window that is closed now.
# 2. The watcher reports 1.36.1: nothing happens while the window is closed. The window opens: the scheduler installs it,
#    and the backup was finished before the new container was made.
# 3. The watcher reports 2.0 (a major; the same image under another tag): three more rounds go by and nothing changes;
#    no agent job waits or runs. Installing it by hand without the typed name answers 409.
# 4. The watcher reports 1.37, which fails its health check: the stack is back on 1.36.1, healthy, with the data it had,
#    the failed version is recorded and not tried again, and the work log tells the owner.
source "$(dirname "$0")/lib.sh"

STACK=qtest-upd
TICK_MS=4000
QT_RUN_ARGS=(-e "QUIETUS_WINDOW_TICK_MS=$TICK_MS")
image_of() { docker inspect -f '{{.Config.Image}}' "$1"; }
app() { qt_container "$STACK" app; }
rounds() { sleep $((TICK_MS * $1 / 1000 + 1)); }

qt_registry busybox:1.36 busybox:1.36.1 busybox:1.37
# A major that would come up fine, so only the rule can keep it out.
docker tag busybox:1.36.1 "$QT_REGISTRY/busybox:2.0"
docker push -q "$QT_REGISTRY/busybox:2.0" >/dev/null || qt_fail "could not push busybox:2.0"

qt_start "$STACK"
qt_admin
qt_api POST /stacks/sync
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
id0=$(app)
qt_wait_health "$id0" healthy
docker exec "$id0" sh -c 'echo kept-by-the-owner > /data/owner.txt'

# The rollback in step 4 restores the data folder: same step as check-update-rollback.sh.
root=$(docker info -f '{{.DockerRootDir}}')
readers=$(docker ps -q | xargs -r docker inspect -f '{{.Name}}{{range .Mounts}} {{.Source}}:{{.RW}}{{end}}' | awk -v r="$root" '{for (i = 2; i <= NF; i++) if ($i == "/:false" || $i == r ":false") { print substr($1, 2); break }}')
secret="qtest-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
qt_api PATCH /settings "$(printf '%s\n' $readers | jq -Rnc --arg s "$secret" '{restoreAllowedReaders: [inputs | select(length > 0)], watcherWebhookSecret: $s}')"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS: $QT_BODY"

# report FROM TO: what WUD's http trigger posts.
report() {
  local name
  name=$(docker inspect -f '{{.Name}}' "$(app)" | sed 's|^/||')
  hook=$(curl -sS -H 'Content-Type: application/json' -H "X-Quietus-Secret: $secret" --data-binary @- "$QT_BASE/api/webhooks/watcher/wud" \
    <<<"{\"name\":\"$name\",\"image\":{\"name\":\"$QT_REGISTRY/busybox\",\"tag\":{\"value\":\"$1\"}},\"result\":{\"tag\":\"$2\"}}")
  qt_log "the watcher reports $1 -> $2: $hook"
}
pending() { qt_api GET /stacks; jq -r --arg s "$STACK" '.stacks[] | select(.name == $s) | .pendingUpdate.newTag // "none"' <<<"$QT_BODY"; }
active_jobs() { qt_api GET /queue; jq '[.. | objects | select(.stackName? == "qtest-upd" and (.status? == "pending" or .status? == "running" or .status? == "deferred"))] | length' <<<"$QT_BODY"; }

# --- 1. protected, auto-minor, a window half a day away ---
h=$(docker exec "$QT_NAME" date +%-H)
closed=$(printf 'window:%02d-%02d' $(((h + 11) % 24)) $(((h + 12) % 24)))
qt_api PATCH "/stacks/$STACK" "{\"tier\":\"auto-minor\",\"tags\":[\"protected\",\"$closed\"],\"startupGraceSec\":20}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack returned HTTP $QT_STATUS: $QT_BODY"

# --- 2. a minor: waits for the window, then goes in by itself ---
report 1.36 1.36.1
jq -e '.decision == "auto-update"' <<<"$hook" >/dev/null || qt_fail "a small update was not accepted"
rounds 2
[ "$(app)" = "$id0" ] || qt_fail "it was installed outside its window ($closed)"
qt_log "window $closed is closed: still $(image_of "$id0"), waiting: $(pending)"
qt_api PATCH "/stacks/$STACK" '{"tags":["protected"]}'
[ "$QT_STATUS" = 200 ] || qt_fail "opening the window returned HTTP $QT_STATUS: $QT_BODY"
for i in $(seq 1 60); do
  [ "$(pending)" = none ] && break
  sleep 2
done
id1=$(app)
[ "$(image_of "$id1")" = "$QT_REGISTRY/busybox:1.36.1" ] || qt_fail "after 120 s it runs $(image_of "$id1"), not 1.36.1"
qt_wait_health "$id1" healthy
qt_api GET "/stacks/$STACK/backups"
[ "$(jq '.backups | length' <<<"$QT_BODY")" = 1 ] || qt_fail "wanted one backup, got $(jq -c .backups <<<"$QT_BODY")"
made=$(jq -r '.backups[0].createdAt' <<<"$QT_BODY"); born=$(docker inspect -f '{{.Created}}' "$id1")
[ "$(date -d "$made" +%s%N)" -lt "$(date -d "$born" +%s%N)" ] || qt_fail "the backup ($made) is not older than the new container ($born)"
qt_log "installed by itself: 1.36 -> 1.36.1; backup $made, new container $born"

# --- 3. a major stays ---
report 1.36.1 2.0
rounds 3
[ "$(app)" = "$id1" ] || qt_fail "the major was installed: $(image_of "$(app)")"
[ "$(pending)" = 2.0 ] || qt_fail "the major is not waiting: $(pending)"
n=$(active_jobs)
[ "$n" = 0 ] || qt_fail "$n agent jobs wait or run on a protected stack"
qt_api POST "/stacks/$STACK/update" '{"serviceName":"app","force":true}'
[ "$QT_STATUS" = 409 ] || qt_fail "an update by hand without the name returned HTTP $QT_STATUS: $QT_BODY"
qt_log "2.0 waits after 3 rounds, no agent job, by hand without the name: HTTP 409 $(jq -r '.reason // .error' <<<"$QT_BODY")"

# --- 4. a small update that does not come up ---
report 1.36.1 1.37
bad() { qt_api GET /stacks; jq -r --arg s "$STACK" '.stacks[] | select(.name == $s) | .failedUpdates[]? | select(.tag == "1.37") | .message' <<<"$QT_BODY"; }
for i in $(seq 1 90); do
  why=$(bad)
  [ -n "$why" ] && [[ "$why" != *interrupted* ]] && break
  sleep 2
done
[[ "$why" == *"Health check failed"* ]] || qt_fail "1.37 was not rejected by its health check: [$why]"
id2=$(app)
[ "$(image_of "$id2")" = "$QT_REGISTRY/busybox:1.36.1" ] || qt_fail "after the rollback it runs $(image_of "$id2")"
qt_wait_health "$id2" healthy
[ "$id2" != "$id1" ] || qt_fail "the container was never recreated"
[ "$(docker exec "$id2" cat /data/owner.txt)" = kept-by-the-owner ] || qt_fail "the owner's file is gone after the rollback"
qt_api GET '/stacks'
jq -e --arg s "$STACK" '.stacks[] | select(.name == $s) | .hold == null' <<<"$QT_BODY" >/dev/null || qt_fail "the stack is held after a clean rollback"
rounds 3
[ "$(app)" = "$id2" ] || qt_fail "1.37 was tried again"
n=$(active_jobs)
[ "$n" = 0 ] || qt_fail "$n agent jobs wait or run after the failure"
# escalate writes its line to Quietus's own database; the newest lines of the stack hold it.
told=$(docker exec "$QT_NAME" node --no-warnings -e '
  const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs");
  const f = fs.readdirSync("/data").find((n) => n.endsWith(".db"));
  for (const r of new DatabaseSync("/data/" + f, { readOnly: true }).prepare("select * from work_logs").all()) console.log(JSON.stringify(r));' | grep -c "update of app to 1.37 failed" || true)
[ "$told" -ge 1 ] || qt_fail "no line tells the owner that 1.37 failed"
qt_log "1.37 failed its health check: back on 1.36.1, healthy, data kept, not tried again, owner told ($told line)"

qt_log "PASS: a protected stack takes a minor by itself after a backup, leaves a major, and goes back when the new version fails"
