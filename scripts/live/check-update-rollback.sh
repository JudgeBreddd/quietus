#!/usr/bin/env bash
# Live check (T01): update, rollback and backup of a real compose stack, driven only through Quietus's HTTP API.
# 1. The test Quietus discovers the fixture stack and starts it (lifecycle up).
# 2. An update to busybox 1.37 (fails its healthcheck) must be rolled back: same project, back on 1.36.
# 3. An update to busybox 1.35 must recreate the container in the same compose project on 1.35. It is ready only after
#    40 s, twice the grace: Docker still says "starting", so it is waited for, not rolled back (U06).
# 4. A backup must produce an archive holding the marker file the service wrote.
source "$(dirname "$0")/lib.sh"

STACK=qtest-upd
image_of() { docker inspect -f '{{.Config.Image}}' "$1"; }

qt_registry busybox:1.35 busybox:1.36 busybox:1.37

qt_start "$STACK"
qt_admin

qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
qt_api GET /stacks
jq -e --arg s "$STACK" '.stacks[] | select(.name == $s)' <<<"$QT_BODY" >/dev/null || qt_fail "$STACK not discovered"

qt_api POST "/stacks/$STACK/lifecycle/up"; body=$QT_BODY
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $body"
id0=$(qt_container "$STACK" app)
[ -n "$id0" ] || qt_fail "no container in compose project $STACK after lifecycle up (output: $(jq -r .output <<<"$body"))"
qt_wait_health "$id0" healthy
qt_log "Quietus started fixture container $id0 ($(image_of "$id0"))"

# A grace shorter than the 40 s busybox 1.35 needs to start; Docker calls 1.37 unhealthy after its 60 s start period.
qt_api PATCH "/stacks/$STACK" '{"startupGraceSec":20}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack returned HTTP $QT_STATUS"
qt_api POST /stacks/sync
# R05: the rollback restores the data volume, and a folder restore refuses (stack left stopped) while a host monitor
# such as cAdvisor reads / or Docker's data root, unless it is named in Settings. Same step as apply-lib.sh.
root=$(docker info -f '{{.DockerRootDir}}')
readers=$(docker ps -q | xargs -r docker inspect -f '{{.Name}}{{range .Mounts}} {{.Source}}:{{.RW}}{{end}}' | awk -v r="$root" '{for (i = 2; i <= NF; i++) if ($i == "/:false" || $i == r ":false") { print substr($1, 2); break }}')
qt_api PATCH /settings "$(printf '%s\n' $readers | jq -Rnc '{restoreAllowedReaders: [inputs | select(length > 0)]}')"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH restoreAllowedReaders returned HTTP $QT_STATUS: $QT_BODY"
qt_log "read-only readers of / or $root allowed for the restore: [$(tr '\n' ' ' <<<"$readers")]"

# --- bad update: must roll back ---
qt_api POST "/stacks/$STACK/update" '{"serviceName":"app","newTag":"1.37","force":true}'; body=$QT_BODY
qt_log "bad update: HTTP $QT_STATUS $(jq -c '{ok,rolledBack,message}' <<<"$body")"
[ "$QT_STATUS" = 500 ] && jq -e '.ok == false and .rolledBack == true' <<<"$body" >/dev/null || qt_fail "update to 1.37 was not reported as rolled back"
# A pull or validation failure also "rolls back" without touching the container: demand the health path.
jq -e '.message | test("Health check failed")' <<<"$body" >/dev/null || qt_fail "1.37 was not rejected by its healthcheck"
id1=$(qt_container "$STACK" app)
[ "$(wc -w <<<"$id1")" = 1 ] || qt_fail "expected one app container in project $STACK, found: $id1"
[ "$(image_of "$id1")" = "$QT_REGISTRY/busybox:1.36" ] || qt_fail "after rollback the container runs $(image_of "$id1"), not busybox:1.36"
qt_wait_health "$id1" healthy
[ "$id1" != "$id0" ] || qt_fail "the container was never recreated (still $id0)"
grep -q "image: $QT_REGISTRY/busybox:1.36" "$QT_RUN_DIR/stacks/$STACK/docker-compose.yml" || qt_fail "compose file not restored to 1.36"
qt_log "rolled back: $id1 on busybox:1.36, healthy"

# --- good update: same project, new image ---
t0=$SECONDS
qt_api POST "/stacks/$STACK/update" '{"serviceName":"app","newTag":"1.35","force":true}'; body=$QT_BODY
qt_log "good update: HTTP $QT_STATUS $(jq -c '{ok,rolledBack,message}' <<<"$body")"
[ "$QT_STATUS" = 200 ] && jq -e '.ok == true' <<<"$body" >/dev/null || qt_fail "update to 1.35 failed"
[ $((SECONDS - t0)) -ge 40 ] || qt_fail "the update to 1.35 was called good after $((SECONDS - t0)) s, before it was ready"
qt_log "waited $((SECONDS - t0)) s for a slow start with a grace of 20 s"
id2=$(qt_container "$STACK" app)
[ "$(wc -w <<<"$id2")" = 1 ] || qt_fail "expected one app container in project $STACK, found: $id2"
[ "$(image_of "$id2")" = "$QT_REGISTRY/busybox:1.35" ] || qt_fail "after the update project $STACK runs $(image_of "$id2"), not busybox:1.35"
stray=$(docker ps -a --filter label=quietus-test=1 --format '{{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.project.working_dir"}}' |
  awk -v d="$QT_RUN_DIR/" -v p="$STACK" 'index($2, d) == 1 && $1 != p { print $1 }' | sort -u)
[ -z "$stray" ] || qt_fail "containers from this stack folder under another project name: $stray"
qt_log "updated: $id2 on busybox:1.35 in project $STACK"

# --- backup ---
qt_api POST "/stacks/$STACK/backup"; body=$QT_BODY
[ "$QT_STATUS" = 200 ] || qt_fail "backup returned HTTP $QT_STATUS: $body"
loc=$(jq -r .backup.location <<<"$body")
[ -f "$loc" ] || qt_fail "backup location $loc is not a file on the host"
# Since R07 the location is a manifest.json naming one zstd tar per folder, beside it. The archive of /data must hold
# marker.txt with the line the service wrote.
arch=$(jq -r '.mounts[] | select(.service == "app" and .destination == "/data") | .file' "$loc")
[ -n "$arch" ] && [ -f "$(dirname "$loc")/$arch" ] || qt_fail "manifest $loc names no archive on disk for /data of app: $(jq -c .mounts "$loc")"
held=$(tar --zstd -xOf "$(dirname "$loc")/$arch" ./marker.txt) || qt_fail "archive $arch of backup $loc does not hold marker.txt"
[ "$held" = qtest-marker ] || qt_fail "marker.txt in $arch holds [$held], the service wrote [qtest-marker]"
[ "$(docker exec "$id2" cat /data/marker.txt)" = "$held" ] || qt_fail "marker.txt in the backup differs from the one in the container"
qt_log "backup: $loc ($(jq -r .backup.sizeBytes <<<"$body") bytes), archive $arch holds marker.txt [$held]"

qt_log "PASS"
