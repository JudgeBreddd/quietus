#!/usr/bin/env bash
# Live check (C01 branch 4, § a11): kill -9 the test Quietus while a rehearsal's copies run, start the same
# container again (same data folder, so the same instance id, and the same rehearsal dir), and its startup sweep must
# leave 0 copy containers, 0 qreh networks and volumes, 0 overlay mounts and 0 scratch or dump folders for that
# rehearsal; the row reads "not rehearsed" with the restart reason, and every live container's StartedAt is unchanged.
# The fixture web dir is forced to an overlay (rehearsalCopyMaxMb 0), so >= 1 overlay mount must exist at the kill.
# QT_EVIDENCE_DIR (optional): a folder to write the before/after evidence file to.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"

# The web service's ./site bind dir becomes a read-only overlay, so one is mounted at the kill.
QT_REH_COPY_MAX_MB=0
reh_setup
before=$(reh_started_at)
digest=$(reh_digest busybox:1.36)
[ -n "$digest" ] || qt_fail "no registry digest for busybox:1.36"

qt_api POST "/stacks/$STACK/rehearse" "{\"service\":\"app\",\"newDigest\":\"$digest\"}"
[ "$QT_STATUS" = 202 ] || qt_fail "rehearse returned HTTP $QT_STATUS: $QT_BODY"
REH_ID=$(jq -r .id <<<"$QT_BODY")
qt_log "rehearsal $REH_ID started; waiting for its copies to run with the overlay mounted"
for i in $(seq 1 300); do
  [ -n "$(docker ps -q --filter "label=quietus.rehearsal=$REH_ID" --filter status=running)" ] &&
    grep -q "$QT_REH_DIR/qreh/$REH_ID" /proc/mounts && break
  [ "$i" = 300 ] && qt_fail "no copy container of $REH_ID ran with an overlay mounted in 300 s"
  sleep 1
done

state() {
  echo "containers: $(docker ps -aq --filter "label=quietus.rehearsal=$REH_ID" | wc -l)"
  echo "networks: $(docker network ls -q --filter "label=quietus.rehearsal=$REH_ID" | wc -l)"
  echo "volumes: $(docker volume ls -q --filter "label=quietus.rehearsal=$REH_ID" | wc -l)"
  echo "overlay mounts: $(grep -c "$QT_REH_DIR/qreh/$REH_ID" /proc/mounts)"
  echo "scratch: $([ -e "$QT_REH_DIR/qreh/$REH_ID" ] && echo 1 || echo 0)"
}
at_kill=$(state)
qt_log "at the kill: $(tr '\n' ';' <<<"$at_kill")"
grep -q '^containers: 0$' <<<"$at_kill" && qt_fail "nothing to clean up at the kill: the check proves nothing"
grep -q '^overlay mounts: 0$' <<<"$at_kill" && qt_fail "no overlay mounted at the kill: the check proves nothing about overlays"

docker kill -s KILL "$QT_NAME" >/dev/null || qt_fail "could not kill $QT_NAME"
qt_log "killed $QT_NAME (SIGKILL); starting the same container again"
docker start "$QT_NAME" >/dev/null || qt_fail "could not start $QT_NAME again"
for i in $(seq 1 60); do
  curl -fsS "$QT_BASE/api/health" >/dev/null 2>&1 && break
  [ "$i" = 60 ] && qt_fail "test Quietus did not answer /api/health in 60 s after the restart"
  sleep 1
done

# The startup sweep runs in the background after boot: give it up to 120 s.
for i in $(seq 1 120); do
  after=$(state)
  [ "$(grep -c ': 0$' <<<"$after")" = 5 ] && break
  sleep 1
done
qt_log "after the restart: $(tr '\n' ';' <<<"$after")"
[ "$(grep -c ': 0$' <<<"$after")" = 5 ] || qt_fail "the startup sweep left: $(tr '\n' ';' <<<"$after")"
qreh_nets=$(docker network ls --format '{{.Name}}' | grep -c "^qreh-$REH_ID" || true)
[ "$qreh_nets" = 0 ] || qt_fail "$qreh_nets qreh networks left"
after_started=$(reh_started_at)
[ "$after_started" = "$before" ] || qt_fail "a live container restarted"

qt_api GET "/stacks/$STACK/rehearsals/$REH_ID"
jq -e '.reasons[] | select(test("restarted"))' <<<"$QT_BODY" >/dev/null || qt_fail "row is $(jq -c '{result,reasons}' <<<"$QT_BODY"), not the restart reason"

if [ -n "${QT_EVIDENCE_DIR:-}" ]; then
  mkdir -p "$QT_EVIDENCE_DIR"
  ev="$QT_EVIDENCE_DIR/kill-$REH_ID-$(date +%Y%m%d-%H%M%S).txt"
  {
    echo "rehearsal $REH_ID, rehearsal dir $QT_REH_DIR, image $QT_IMAGE"
    echo "== at the kill"; echo "$at_kill"
    echo "== after the restart"; echo "$after"; echo "qreh networks: $qreh_nets"
    echo "== live StartedAt before"; echo "$before"
    echo "== live StartedAt after"; echo "$after_started"
    echo "== row"; jq -c '{result,reasons}' <<<"$QT_BODY"
  } >"$ev"
  qt_log "evidence: $ev"
fi
qt_log "PASS"
