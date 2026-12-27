#!/usr/bin/env bash
# Live check (phase 12, R02): a forced failing automatic update is attempted once across two real scheduler ticks,
# with one alert and backups within retention. Driven only through Quietus's HTTP API on a real Docker daemon.
# 1. Fixture qtest-p12fail runs busybox 1.36 (healthy); 1.37 always fails its healthcheck.
# 2. The stack is auto-all with an update window that opens after the watcher webhook and stays open to the end.
#    The webhook arrives outside the window, so Quietus stores the update for the scheduler instead of running it.
#    The window scheduler is the real one, its tick shortened to 30 s (QUIETUS_WINDOW_TICK_MS; 15 min by default).
# 3. The first tick inside the window runs the update: it fails and rolls back. At least two more ticks then pass
#    inside the window with the update still pending, and none may try 1.37 again.
# 4. Counted from Docker and a local stub webhook, not from Quietus's own word: attempts = containers created on
#    busybox:1.37 (docker events), alerts = POSTs the stub received, backups = the stack's backup list vs retention.
# Takes about 6 minutes. The alert goes to a stub on this host only (genericWebhookUrl); Discord stays empty.
source "$(dirname "$0")/lib.sh"

STACK=qtest-p12fail
HOOK="qtest-hook-$QT_BRANCH"
stack_get() {  # QT_BODY = {stack: <this stack's record>}
  qt_api GET /stacks
  [ "$QT_STATUS" = 200 ] || qt_fail "GET /stacks returned HTTP $QT_STATUS"
  QT_BODY=$(jq -c --arg s "$STACK" '{stack: (.stacks[] | select(.name == $s))}' <<<"$QT_BODY")
}

TICK=30
QT_RUN_ARGS=(-e "QUIETUS_WINDOW_TICK_MS=$((TICK * 1000))")
qt_registry busybox:1.36 busybox:1.37
qt_start "$STACK"
qt_admin
qt_log "head $(git -C "$QT_REPO" rev-parse HEAD), image $QT_IMAGE $(docker image inspect -f '{{.Id}}' "$QT_IMAGE")"
boot=$(date -d "$(docker inspect -f '{{.State.StartedAt}}' "$QT_NAME")" +%s)

# Stub webhook: Node from the image under test, on the default bridge beside the test Quietus. Logs one line per POST.
QT_MINE+=("$HOOK")
docker run -d --name "$HOOK" --label quietus-test=1 --memory 128m --cpus 0.5 --entrypoint node "$QT_IMAGE" -e '
require("http").createServer((q, s) => {
  let b = "";
  q.on("data", (d) => (b += d));
  q.on("end", () => {
    let j = null;
    try { j = JSON.parse(b); } catch {}
    console.log("ALERT", new Date().toISOString(), q.method, q.url, j ? "json" : "not-json", j?.event, j?.stackName);
    s.end("ok");
  });
}).listen(8080);' >/dev/null
hook_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$HOOK")
[ -n "$hook_ip" ] || qt_fail "the stub webhook has no address"
secret=$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')
# The rollback restores the volume; a host monitor that mounts a folder above Docker's volumes read-only would make
# Quietus refuse that restore (and hold the stack), so such readers are named up front, as an operator would.
readers=$(docker ps --format '{{.Names}}' | while read -r n; do
  docker inspect -f '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' "$n" | grep -qxE '/|/var|/var/lib|/var/lib/docker|/var/lib/docker/volumes' && echo "$n" || true
done | jq -Rnc '[inputs]')
qt_api PATCH /settings "$(jq -nc --arg u "http://$hook_ip:8080/hook" --arg s "$secret" --argjson r "$readers" '{genericWebhookUrl: $u, discordWebhookUrl: "", watcherWebhookSecret: $s, restoreAllowedReaders: $r}')"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
qt_api GET /settings
hooks=$(jq -c '{genericWebhookUrl: .settings.genericWebhookUrl, discordWebhookUrl: .settings.discordWebhookUrl}' <<<"$QT_BODY")
[ "$hooks" = "$(jq -nc --arg u "http://$hook_ip:8080/hook" '{genericWebhookUrl: $u, discordWebhookUrl: ""}')" ] || qt_fail "webhook settings read back as $hooks"
qt_log "webhooks read back: $hooks (the stub is the only one); allowed read-only readers $readers"
qt_log "window scheduler tick: ${TICK}s here (QUIETUS_WINDOW_TICK_MS=$((TICK * 1000))), production default 15 min"

qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
id0=$(qt_container "$STACK" app)
[ -n "$id0" ] || qt_fail "no app container after lifecycle up"
qt_wait_health "$id0" healthy 60
qt_api POST /stacks/sync

# The window, in the test Quietus's own clock: opens on the first whole minute at least 45 s from now, for 20 min.
hm() { docker exec "$QT_NAME" node -e 'const d = new Date(Number(process.argv[1]) * 1000); console.log(String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"))' "$1"; }
open=$(( ($(date +%s) + 45 + 59) / 60 * 60 ))
window="window:$(hm "$open")-$(hm $((open + 20 * 60)))"
qt_api PATCH "/stacks/$STACK" "$(jq -nc --arg w "$window" '{tier: "auto-all", tags: [$w], startupGraceSec: 20}')"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack returned HTTP $QT_STATUS: $QT_BODY"
retention=$(jq -r .stack.retentionCount <<<"$QT_BODY")
qt_log "stack $STACK: tier auto-all, $window (Quietus started $(date -d "@$boot" +%H:%M:%S)), retention $retention"

# Container creates are recorded live from here: the daemon's event history is short (healthcheck execs fill it), so
# `docker events --since` read afterwards can miss them. Bounded, so it never outlives the check.
timeout 600 docker events --filter "label=com.docker.compose.project=$STACK" --filter event=create \
  --format '{{.Time}} {{.Actor.Attributes.image}}' >"$QT_RUN_DIR/creates" &
ev_pid=$!
sleep 2
name=$(docker inspect -f '{{.Name}}' "$id0" | tr -d /)
code=$(curl -sS -o "$QT_RUN_DIR/hook-response" -w '%{http_code}' -H 'Content-Type: application/json' -H "X-Quietus-Secret: $secret" \
  -d "$(jq -nc --arg c "$name" '{container: $c, currentTag: "1.36", newTag: "1.37"}')" "$QT_BASE/api/webhooks/watcher/custom")
qt_log "watcher webhook 1.36 -> 1.37: HTTP $code $(cat "$QT_RUN_DIR/hook-response")"
[ "$code" = 200 ] || qt_fail "watcher webhook returned HTTP $code"
stack_get
jq -e '.stack.pendingUpdate.newTag == "1.37"' <<<"$QT_BODY" >/dev/null || qt_fail "the update to 1.37 is not pending"
[ ! -s "$QT_RUN_DIR/creates" ] || qt_fail "the webhook ran the update outside its window: $(cat "$QT_RUN_DIR/creates")"
qt_log "pending: 1.37 stored for the scheduler, nothing run yet; window opens $(date -d "@$open" +%H:%M:%S), tick every ${TICK}s"

# Wait for the attempt to fail (its record) and the rollback to finish (app running on 1.36 again), then for two more
# ticks plus a margin, all inside the window.
deadline=$((open + 5 * 60))
back() {
  local c
  c=$(qt_container "$STACK" app)
  [ -n "$c" ] && [ "$(docker inspect -f '{{.State.Running}} {{.Config.Image}}' "$c" 2>/dev/null)" = "true $QT_REGISTRY/busybox:1.36" ]
}
until stack_get && jq -e '[.stack.failedUpdates[]? | select(.tag == "1.37")] | length > 0' <<<"$QT_BODY" >/dev/null && back; do
  [ "$(date +%s)" -lt "$deadline" ] || qt_fail "no failed 1.37 record with the app back on 1.36 5 min after the window opened"
  sleep 5
done
failed_at=$(date +%s)
qt_log "the 1.37 attempt failed and rolled back by $(date -d "@$failed_at" +%H:%M:%S); waiting $((2 * TICK + 15))s for two more ticks"
sleep $((2 * TICK + 15))
qt_log "now $(date +%H:%M:%S): $(( ($(date +%s) - failed_at) / TICK )) full tick intervals passed after the failure, window still open"

kill "$ev_pid" 2>/dev/null || true
creates=$(cat "$QT_RUN_DIR/creates")
while read -r t img; do
  [ -z "$t" ] || qt_log "container created $(date -d "@$t" +%H:%M:%S) on $img"
done <<<"$creates"
attempts=$(grep -c 'busybox:1.37$' <<<"$creates" || true)
first=$(grep 'busybox:1.37$' <<<"$creates" | head -1 | cut -d' ' -f1)
alerts=$(docker logs "$HOOK" 2>&1 | grep -c '^ALERT' || true)
docker logs "$HOOK" 2>&1 | grep '^ALERT' | while read -r line; do qt_log "stub received: $line"; done
qt_api GET "/stacks/$STACK/backups"
backups=$(jq '.backups | length' <<<"$QT_BODY")
stack_get
qt_log "stack after: pending $(jq -c '.stack.pendingUpdate | {newTag}' <<<"$QT_BODY"), failed $(jq -c '[.stack.failedUpdates[]? | {serviceName, tag}]' <<<"$QT_BODY"), window still open: $(jq -r '.stack.tags | join(",")' <<<"$QT_BODY")"
# Tick 2 must have skipped 1.37 because it already failed (R02), not because a failed rollback held the stack.
jq -e '.stack.hold == null and .stack.pendingUpdate.newTag == "1.37" and ([.stack.failedUpdates[]? | select(.tag == "1.37")] | length) == 1' <<<"$QT_BODY" >/dev/null ||
  qt_fail "expected no hold, 1.37 still pending and one failed record: $(jq -c '{hold: .stack.hold.reason, failed: [.stack.failedUpdates[]?.message]}' <<<"$QT_BODY")"
id1=$(qt_container "$STACK" app)
qt_log "app now runs $(docker inspect -f '{{.Config.Image}}' "$id1"), $(docker inspect -f '{{.State.Health.Status}}' "$id1")"

qt_log "attempts $attempts, alerts $alerts, backups $backups (retention $retention)"
[ "$attempts" = 1 ] || qt_fail "expected 1 attempt at 1.37, saw $attempts"
[ -n "$first" ] && [ "$first" -ge "$open" ] || qt_fail "the attempt was not made by a scheduler tick inside the window (at $first)"
[ "$alerts" = 1 ] || qt_fail "expected 1 alert, the stub received $alerts"
docker logs "$HOOK" 2>&1 | grep -q "^ALERT [^ ]* POST /hook json quietus.escalation $STACK\$" || qt_fail "the one request the stub received is not an escalation body for $STACK"
[ "$backups" -le "$retention" ] || qt_fail "$backups backups is more than the retention $retention"
docker inspect -f '{{.Config.Image}}' "$id1" | grep -q 'busybox:1.36$' || qt_fail "the app was not rolled back to 1.36"
qt_log "PASS: attempts 1, alerts 1, backups $backups <= retention $retention"
