# Shared setup for the rehearsal live checks (check-rehearse-sealed.sh, check-rehearse-fail.sh). Source after lib.sh.
#
# QT_REH_DIR: the rehearsal dir (default a new $QT_LAB_DIR/reh-<time>-<pid>). Mounted into the test Quietus at the
# same path; it must not be on the host's / filesystem on a real install, and copies and dumps land there. It must be
# a folder this check made that holds nothing else (Quietus sweeps only its own qreh/ inside it, but a check never
# points a sweeping Quietus at a folder with anything else in it).
# QT_REH_COPY_MAX_MB: the rehearsalCopyMaxMb setting (default 5000); 0 makes every bind dir an overlay.

STACK=qtest-reh
QT_REH_DIR=${QT_REH_DIR:-$QT_LAB_DIR/reh-$(date +%Y%m%d-%H%M%S)-$$}
REH_ID=""

# reh_setup: registry, test Quietus, admin, the fixture up and healthy, a table with rows in postgres, the rehearsal dir set.
reh_setup() {
  mkdir -p "$QT_REH_DIR"
  [ -z "$(ls -A "$QT_REH_DIR" | grep -vx qreh)" ] || qt_fail "rehearsal dir $QT_REH_DIR holds something other than qreh/"
  QT_RUN_ARGS=(-v "$QT_REH_DIR:$QT_REH_DIR")
  qt_registry nginx:alpine postgres:16-alpine busybox:1.36 busybox:1.37 busybox:1.35
  qt_start "$STACK"
  qt_admin
  qt_api POST /stacks/sync
  [ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
  qt_api POST "/stacks/$STACK/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
  local svc
  for svc in web db; do qt_wait_health "$(qt_container "$STACK" "$svc")" healthy 90; done
  # Our own fixture database: two tables with rows, so the load check has something to count. pg_isready is healthy
  # while the image's init server is still shutting down, so retry (one -c is one transaction: no half seed).
  local i
  for i in $(seq 1 30); do
    docker exec "$(qt_container "$STACK" db)" psql -q -U qtest -d qtest \
      -c "create table t1(id int); insert into t1 select generate_series(1,500); create table t2(name text); insert into t2 values ('a'),('b');" 2>/dev/null && break
    [ "$i" = 30 ] && qt_fail "could not seed the fixture database"
    sleep 1
  done
  qt_api POST /stacks/sync
  # QT_REH_COPY_MAX_MB=0 turns the web service's ./site bind dir (1 MB by du -sm) into a read-only overlay.
  qt_api PATCH /settings "{\"rehearsalDir\":\"$QT_REH_DIR\",\"rehearsalFastfailS\":30,\"rehearsalCopyMaxMb\":${QT_REH_COPY_MAX_MB:-5000}}"
  [ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
}

# reh_started_at: "service StartedAt" for every live fixture container (compared before and after a rehearsal).
reh_started_at() {
  local svc
  for svc in web db app; do echo "$svc $(docker inspect -f '{{.State.StartedAt}}' "$(qt_container "$STACK" "$svc")")"; done
}

# reh_digest REF: the fixture-registry digest of an image pushed by qt_registry.
reh_digest() {
  local digest; digest=$(qt_registry_digest "${1%%:*}" "${1##*:}") && [ -n "$digest" ] && echo "$QT_REGISTRY/${1%%:*}@$digest"
}

# reh_run JSON [PATH]: start a rehearsal (POST PATH, default the stack's /rehearse), record its networks while it runs, wait for it to finish (REH_ID, REH_ROW, REH_NETS).
# REH_MAX_S: how many polls (1 s apart, plus the calls) to wait, default 600.
# REH_SOFT=1: a refused start or a rehearsal that does not finish is not fatal: REH_ERR says why and reh_run returns 1
# (call it as `reh_run ... || ...`). A rehearsal that ran over is cancelled first; REH_ROW is then its cancelled row.
REH_ROW=""
REH_NETS=""
REH_ERR=""
reh_run() {
  local w
  # A fresh Quietus sweeps old rehearsals once at boot, under the rehearsal lock: wait that out (up to 120 s).
  for w in $(seq 1 120); do
    qt_api POST "${2:-/stacks/$STACK/rehearse}" "$1"
    [ "$QT_STATUS" = 409 ] && [ "$(jq -r .running <<<"$QT_BODY" 2>/dev/null)" = "rehearsal startup sweep" ] || break
    [ "$w" -gt 1 ] || qt_log "the startup sweep holds the rehearsal lock; waiting"
    sleep 1
  done
  REH_ERR=""
  if [ "$QT_STATUS" != 202 ]; then
    [ -n "${REH_SOFT:-}" ] || qt_fail "rehearse returned HTTP $QT_STATUS: $QT_BODY"
    REH_ERR="the rehearse call returned HTTP $QT_STATUS: $QT_BODY" REH_ID="" REH_ROW=""
    return 1
  fi
  REH_ID=$(jq -r .id <<<"$QT_BODY")
  qt_log "rehearsal $REH_ID started"
  local i n
  for i in $(seq 1 "${REH_MAX_S:-600}"); do
    for n in $(docker network ls -q --filter "label=quietus.rehearsal=$REH_ID"); do
      grep -q "$n" <<<"$REH_NETS" ||
        REH_NETS+="$n $(docker network inspect -f '{{.Name}} internal={{.Internal}} subnet={{range .IPAM.Config}}{{.Subnet}}{{end}} gateway={{range .IPAM.Config}}{{.Gateway}}{{end}} nohostaddr={{index .Options "com.docker.network.bridge.inhibit_ipv4"}}' "$n")"$'\n'
    done
    [ -z "${REH_PROBE:-}" ] || "$REH_PROBE"
    qt_api GET "/stacks/$STACK/rehearsals/$REH_ID"
    REH_ROW=$QT_BODY
    if [ "$(jq -r '.finishedAt // .finished_at // empty' <<<"$REH_ROW")" != "" ]; then
      qt_log "rehearsal $REH_ID finished: $(jq -c '.result' <<<"$REH_ROW")"
      return 0
    fi
    sleep 1
  done
  [ -n "${REH_SOFT:-}" ] || qt_fail "rehearsal $REH_ID did not finish in ${REH_MAX_S:-600} s"
  # Soft: end it through Quietus's own cancel (its normal cleanup), so the next row can start. Still running 300 s
  # after the cancel = the rehearsal lock is stuck: nothing more can run, so that is fatal.
  REH_ERR="the rehearsal did not finish in ${REH_MAX_S:-600} polls of 1 s or more; the check cancelled it"
  qt_api POST "/stacks/$STACK/rehearsals/$REH_ID/cancel"
  qt_log "rehearsal $REH_ID: $REH_ERR (cancel returned HTTP $QT_STATUS)"
  for i in $(seq 1 300); do
    qt_api GET "/stacks/$STACK/rehearsals/$REH_ID"
    REH_ROW=$QT_BODY
    [ "$(jq -r '.finishedAt // empty' <<<"$REH_ROW")" = "" ] || return 1
    sleep 1
  done
  qt_fail "rehearsal $REH_ID did not end within 300 s of its cancel"
}

# reh_nothing_left: no container, network or volume labelled with this rehearsal, and no scratch dir.
reh_nothing_left() {
  local left
  left="$(docker ps -aq --filter "label=quietus.rehearsal=$REH_ID")$(docker network ls -q --filter "label=quietus.rehearsal=$REH_ID")$(docker volume ls -q --filter "label=quietus.rehearsal=$REH_ID")"
  [ -z "$left" ] || qt_fail "rehearsal $REH_ID left labelled objects: $left"
  [ ! -e "$QT_REH_DIR/qreh/$REH_ID" ] || qt_fail "rehearsal $REH_ID left its scratch dir $QT_REH_DIR/qreh/$REH_ID"
}
