#!/usr/bin/env bash
# Live check (R03, R03b): Quietus recreates a hand-started stack exactly as the operator would.
# 1. Start the fixture by hand from its folder under a custom project name (qtest-relcustom), with its override file.
# 2. Quietus discovers it and updates `app` (1.36 -> 1.35) through the HTTP API, which recreates the container.
# 3. Afterwards: one app container, still in project qtest-relcustom; the relative file mount is readable inside it;
#    the override-only `sidecar` is still running (same container); mounts, env names, networks and limits are unchanged.
source "$(dirname "$0")/lib.sh"

FIXTURE=qtest-relmount
PROJECT=qtest-relcustom
# What R03b compares, as docker sees it. The image is left out: changing it is what the update asked for. So are
# env names the image itself sets (busybox:1.36 sets PATH, 1.35 sets none).
shape() {
  local image_env
  image_env=$(docker image inspect "$(docker inspect -f '{{.Image}}' "$1")" | jq -c '[.[0].Config.Env // [] | .[] | split("=")[0]]')
  docker inspect "$1" | jq -S --argjson image_env "$image_env" '.[0] | {
    mounts: [.Mounts[] | {Type, Source, Destination}] | sort_by(.Destination),
    ports: .HostConfig.PortBindings,
    env: ([.Config.Env // [] | .[] | split("=")[0]] - $image_env) | sort,
    networks: .NetworkSettings.Networks | keys,
    limits: (.HostConfig | {Memory, MemoryReservation, NanoCpus, CpuShares, PidsLimit}),
    security: {privileged: .HostConfig.Privileged, cap_add: .HostConfig.CapAdd, devices: .HostConfig.Devices, user: .Config.User}
  }'
}

qt_registry busybox:1.35 busybox:1.36
qt_start "$FIXTURE"
qt_admin

dir="$QT_RUN_DIR/stacks/$FIXTURE"
docker compose -p "$PROJECT" --project-directory "$dir" -f "$dir/docker-compose.yml" -f "$dir/docker-compose.override.yml" up -d >/dev/null 2>&1 ||
  qt_fail "could not start the fixture by hand"
id0=$(qt_container "$PROJECT" app)
side0=$(qt_container "$PROJECT" sidecar)
[ -n "$id0" ] && [ -n "$side0" ] || qt_fail "hand start did not create app and sidecar"
shape "$id0" >"$QT_RUN_DIR/before.json"
jq -e --arg p "$QT_APP_PORT" '.ports["8080/tcp"][0].HostPort == $p' "$QT_RUN_DIR/before.json" >/dev/null ||
  qt_fail "fixture app does not publish port $QT_APP_PORT, so ports would not be compared"
qt_log "started by hand: project $PROJECT, app ${id0:0:12}, sidecar ${side0:0:12}"

qt_api POST /stacks/sync
qt_api GET /stacks
jq -e --arg s "$PROJECT" '.stacks[] | select(.name == $s)' <<<"$QT_BODY" >/dev/null || qt_fail "$PROJECT not discovered"

qt_api POST "/stacks/$PROJECT/update" '{"serviceName":"app","newTag":"1.35","force":true}'; body=$QT_BODY
qt_log "update: HTTP $QT_STATUS $(jq -c '{ok,rolledBack,message}' <<<"$body")"
[ "$QT_STATUS" = 200 ] && jq -e '.ok == true' <<<"$body" >/dev/null || qt_fail "update to 1.35 failed"

id1=$(qt_container "$PROJECT" app)
[ "$(wc -w <<<"$id1")" = 1 ] || qt_fail "expected one app container in project $PROJECT, found: $id1"
[ "$id1" != "$id0" ] || qt_fail "app was not recreated"
[ "$(docker inspect -f '{{.Config.Image}}' "$id1")" = "$QT_REGISTRY/busybox:1.35" ] || qt_fail "app does not run busybox:1.35"
stray=$(docker ps -a --filter label=quietus-test=1 --format '{{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.project.working_dir"}}' |
  awk -v d="$QT_RUN_DIR/" -v p="$PROJECT" 'index($2, d) == 1 && $1 != p { print $1 }' | sort -u)
[ -z "$stray" ] || qt_fail "containers from this stack folder under another project name: $stray"

content=$(docker exec "$id1" cat /etc/qtest/app.ini 2>&1) || qt_fail "relative file mount not readable in the container: $content"
[ "$content" = qtest-relmount-content-42 ] || qt_fail "relative file mount has the wrong content: $content"
qt_log "app ${id1:0:12} reads ./conf/app.ini: $content"

[ "$(qt_container "$PROJECT" sidecar)" = "$side0" ] || qt_fail "override service sidecar was removed or recreated"
[ "$(docker inspect -f '{{.State.Status}}' "$side0")" = running ] || qt_fail "override service sidecar is not running"
qt_log "override-only sidecar ${side0:0:12} still running"

shape "$id1" >"$QT_RUN_DIR/after.json"
if ! diff -u "$QT_RUN_DIR/before.json" "$QT_RUN_DIR/after.json"; then
  qt_fail "the recreate changed mounts, ports, env names, networks or limits"
fi
qt_log "before/after comparison: empty"
qt_log "PASS"
