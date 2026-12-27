#!/usr/bin/env bash
# Live check (C04 gate test 3): a live failure after a clean rehearsal ends on the old version, healthy, data equal,
# with exactly one alert.
# Fixture qtest-needsenv (see check-apply-recipe.sh). The .env recipe passes on a copy; then the check drops
# /data/fail-live into the live app volume only, so v2 fails live where it passed on the copy. In the update window
# the watcher webhook runs the update unattended: the ladder tries, restores, tries once more, restores, gives up.
# Afterwards: app on v1 and healthy, the compose file on :1, conf/app.env back to NEW_FLAG=0 byte for byte, the row counts
# equal to before, the inspect comparison of every container EMPTY, one failed-update record for 2, no health-fix
# item, and exactly one alert: one ladder "Alert:" note, and one request at a stub webhook (the only notifier set).
# The log's first line is the head sha, its last line PASS or FAIL; cleanup removes the fixture images.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
source "$(dirname "$0")/apply-lib.sh"
GET_ME='If it still cannot be updated, then get me.'
HOOK="qtest-hook-$QT_BRANCH"

apply_setup

# The one notifier: a stub webhook (Node from the image under test) beside the test Quietus, one log line per POST.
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
qt_api PATCH /settings "$(jq -nc --arg u "http://$hook_ip:8080/hook" '{genericWebhookUrl: $u, discordWebhookUrl: ""}')"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH notifier settings returned HTTP $QT_STATUS: $QT_BODY"

prove "$(env_recipe)"
docker exec "$(app_id)" touch /data/fail-live
qt_log "live only: /data/fail-live dropped into the app volume after the clean rehearsal"
rows0=$(row_counts)
shape0=$(inspect_shape)
# C04 UI review P3: a diff of [] against [] would pass on nothing; the stack has app and db.
[ "$(jq length <<<"$shape0")" -ge 2 ] || qt_fail "the inspect list has $(jq length <<<"$shape0") containers, expected at least 2"
qt_log "before the update: conf/app.env sha256 $CONF0_SUM ($(cat "$(conf_file)")), data check rows [$(tr '\n' ' ' <<<"$rows0")]"

qt_api PATCH "/stacks/$STACK" '{"tags":[]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tags returned HTTP $QT_STATUS: $QT_BODY"
webhook 1 2 "$D2"
wait_note 'ladder: gave up; on the old version' 720
qt_log "the ladder gave up; waiting 30 s for anything that would follow it"
sleep 30
work_logs | tac | grep -E '^(Update of|Alert: |Data check|Rolled back|Rollback|Recipe |Health check|Recipe failed)|conf/app.env|restor' | sed 's/^/  work log: /'

qt_wait_health "$(app_id)" healthy 60
[ "$(app_image_id)" = "$(image_id 1)" ] || qt_fail "app does not run qtest-needsenv:1 after the give-up"
[ "$(compose_tag)" = qtest-needsenv:1 ] || qt_fail "the compose file says $(compose_tag), not qtest-needsenv:1"
conf1=$(sha256sum "$(conf_file)" | cut -d' ' -f1)
qt_log "after the give-up: conf/app.env sha256 $conf1 ($(cat "$(conf_file)"))"
[ "$conf1" = "$CONF0_SUM" ] && [ "$(cat "$(conf_file)")" = NEW_FLAG=0 ] ||
  qt_fail "conf/app.env is not back to NEW_FLAG=0 byte for byte: '$(cat "$(conf_file)")'"
rows1=$(row_counts)
qt_log "data check after the give-up: rows [$(tr '\n' ' ' <<<"$rows1")] (before: [$(tr '\n' ' ' <<<"$rows0")])"
[ "$rows0" = "$rows1" ] || qt_fail "row counts changed: before [$rows0], after [$rows1]"
diff_out=$(diff <(echo "$shape0") <(inspect_shape) || true)
qt_log "inspect comparison ($(jq length <<<"$shape0") containers: image, env, cmd, mounts, networks, labels): diff [${diff_out}]"
[ -z "$diff_out" ] || qt_fail "the containers differ from before the update"
! summaries | grep -q 'NOT equal to before' || qt_fail "a data check read NOT equal after a restore"

alerts=$(summaries | grep -c '^Alert: ' || true)
[ "$alerts" = 1 ] || qt_fail "$alerts ladder alerts, wanted exactly 1: $(summaries | grep '^Alert: ')"
summaries | grep '^Alert: ' | grep -qF "$GET_ME" || qt_fail "the alert does not say: $GET_ME"
sent=$(docker logs "$HOOK" 2>&1 | grep -c '^ALERT' || true)
docker logs "$HOOK" 2>&1 | grep '^ALERT' | while read -r line; do qt_log "stub received: $line"; done
[ "$sent" = 1 ] || qt_fail "the notifier received $sent requests, wanted exactly 1"
qt_api GET /queue
fixes=$(jq '[.queue[] | select(.stackName == "'"$STACK"'" and .kind == "health-fix")] | length' <<<"$QT_BODY")
[ "$fixes" = 0 ] || qt_fail "$fixes health-fix items were queued after the give-up"
qt_api GET /stacks
failed=$(jq -c --arg s "$STACK" '[.stacks[] | select(.name == $s) | .failedUpdates[]? | .tag]' <<<"$QT_BODY")
[ "$failed" = '["2"]' ] || qt_fail "failed-update records are $failed, wanted [\"2\"]"
qt_log "old version healthy: app $(compose_tag), conf/app.env NEW_FLAG=0 (sha matches), rows [$(tr '\n' ' ' <<<"$rows1")], 1 alert, 0 health-fix items, failed $failed"
APPLY_OK=1
