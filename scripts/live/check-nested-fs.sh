#!/usr/bin/env bash
# Live check (R07 round 3 P1-1): a folder that holds another file system is refused, never half saved or half emptied.
# Fixture qtest-r07f binds ./data:/data (outer.txt). It is backed up while plain; then a qtest mounter puts a tmpfs at
# data/inner (MARKER.txt) with rshared propagation, so the host holds it, and is removed (the mount stays on the host).
# The test Quietus is restarted so its own view holds the tmpfs too, as an install started after the host mounted it.
# 1. The restore of the earlier backup is refused before anything is stopped, naming /data/inner: outer.txt keeps its
#    newer content, the app still runs, the stack is not held.
# 2. A new backup is refused before anything is copied, naming /data/inner and the backup:skip= tag.
# 3. The image's archive script and restore-load script, each in a fresh helper over the folder, exit 3 on the tmpfs.
# The tmpfs is unmounted by a second rshared container at cleanup, which propagates back to the host.
source "$(dirname "$0")/lib.sh"

qt_lock
qt_pull busybox:1.36
mkdir -p "$QT_LAB_DIR"
case "$(findmnt -no PROPAGATION -T "$QT_LAB_DIR")" in
  shared*) ;;
  *) echo "skip: the filesystem holding $QT_LAB_DIR is not a shared mount (WSL's / is private), so a mount cannot reach the host. As root: mount --bind DIR DIR && mount --make-shared DIR" >&2; exit 77 ;;
esac
qt_start
st="$QT_RUN_DIR/stacks/qtest-r07f"
mkdir -p "$st/data/inner"
echo outer-v1 >"$st/data/outer.txt"
printf '%s\n' \
  'services:' \
  '  app:' \
  '    image: busybox:1.36' \
  '    command: ["sh", "-c", "exec sleep 86400"]' \
  '    stop_grace_period: 1s' \
  '    mem_limit: 64m' \
  '    network_mode: none' \
  '    labels:' \
  '      quietus-test: "1"' \
  '    volumes:' \
  '      - ./data:/data' >"$st/docker-compose.yml"
M=qtest-r07f-mounter
QT_MINE+=("$M")
umount_inner() {
  [ -d "$st/data" ] || return 0
  docker run --rm --name qtest-r07f-unmounter --label quietus-test=1 --network none --memory 64m --cap-add SYS_ADMIN \
    --security-opt apparmor=unconfined --mount "type=bind,source=$st/data,target=/d,bind-propagation=rshared" busybox:1.36 \
    sh -c 'umount /d/inner 2>/dev/null; true' >/dev/null 2>&1 || true
  qt_log "after cleanup: $(findmnt -no FSTYPE -T "$st/data/inner" 2>/dev/null) at data/inner"
}
trap 'umount_inner; qt_cleanup' EXIT

qt_admin
qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
qt_api POST /stacks/qtest-r07f/lifecycle/up
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
qt_wait_health "$(qt_container qtest-r07f app)" running 30
qt_api POST /stacks/sync
qt_api POST /stacks/qtest-r07f/backup
[ "$QT_STATUS" = 200 ] || qt_fail "the plain backup returned HTTP $QT_STATUS: $QT_BODY"
bk=$(jq -r .backup.id <<<"$QT_BODY")
qt_log "plain backup $bk taken"

docker run -d --name "$M" --label quietus-test=1 --network none --memory 64m --cap-add SYS_ADMIN \
  --security-opt apparmor=unconfined \
  --mount "type=bind,source=$st/data,target=/d,bind-propagation=rshared" busybox:1.36 \
  sh -c 'mount -t tmpfs -o size=1m tmpfs /d/inner && echo inner-marker > /d/inner/MARKER.txt && exec sleep 3600' >/dev/null
sleep 2
[ "$(findmnt -no FSTYPE -T "$st/data/inner")" = tmpfs ] || qt_fail "the tmpfs did not propagate to the host"
docker rm -f "$M" >/dev/null
qt_log "host holds: $(findmnt -no FSTYPE -T "$st/data/inner") at data/inner"
echo outer-v2 >"$st/data/outer.txt"
docker restart -t 2 "$QT_NAME" >/dev/null
for _ in $(seq 1 60); do curl -fsS "$QT_BASE/api/health" >/dev/null 2>&1 && break; sleep 1; done
qt_api POST /stacks/sync  # the session is kept in the database, so the cookie still holds after the restart
[ "$QT_STATUS" = 200 ] || qt_fail "sync after the restart returned HTTP $QT_STATUS"

# 1. The restore: read-only monitors of / on this host are allowed as the refusal names them; then the nested refusal.
allowed=()
for _ in 1 2 3 4 5; do
  qt_api POST "/stacks/qtest-r07f/backups/$bk/restore"
  name=$(grep -o 'to allow it, add [^ ]* to Settings' <<<"$QT_BODY" | awk '{print $5}' || true)
  [ -n "$name" ] || break
  allowed+=("$name")
  qt_api PATCH /settings "$(printf '%s\n' "${allowed[@]}" | jq -Rnc '{restoreAllowedReaders: [inputs]}')"
done
qt_log "restore: HTTP $QT_STATUS $QT_BODY"
[ "$QT_STATUS" = 400 ] || qt_fail "the restore was not refused"
grep -q 'it holds another filesystem at /data/inner; Quietus cannot restore that' <<<"$QT_BODY" || qt_fail "the restore refusal does not name /data/inner"
[ "$(cat "$st/data/outer.txt")" = outer-v2 ] || qt_fail "outer.txt was touched: $(cat "$st/data/outer.txt" 2>/dev/null || echo MISSING)"
[ -f "$st/data/inner/MARKER.txt" ] || qt_fail "the inner file system lost MARKER.txt"
state=$(docker inspect -f '{{.State.Status}}' "$(qt_container qtest-r07f app)")
[ "$state" = running ] || qt_fail "the app was stopped: $state"
qt_api GET /stacks
held=$(jq -c '.stacks[] | select(.name == "qtest-r07f") | .hold // empty' <<<"$QT_BODY")
[ -z "$held" ] || qt_fail "the stack is held: $held"
qt_log "PASS restore refused before anything was stopped; outer.txt=outer-v2, inner MARKER.txt there, app running, no hold"

# 2. The backup.
qt_api POST /stacks/qtest-r07f/backup
qt_log "backup: HTTP $QT_STATUS $QT_BODY"
[ "$QT_STATUS" = 400 ] || qt_fail "the backup was not refused"
grep -q 'app /data holds another filesystem at /data/inner; Quietus cannot restore that. Tag the folder backup:skip=/data' <<<"$QT_BODY" || qt_fail "the backup refusal does not name /data/inner and the tag"
qt_api GET /stacks/qtest-r07f/backups
[ "$(jq '.backups | length' <<<"$QT_BODY")" = 1 ] || qt_fail "a backup was recorded: $(jq -c '[.backups[].id]' <<<"$QT_BODY")"
qt_log "PASS backup refused before anything was copied; only the plain backup is listed"

# 3. Round 4: the archive and restore-load scripts check again themselves, for a mount made after the measure or the
# check. The app path cannot be timed between its two helpers here, so each script of the image under test is run the
# way Quietus runs it (a fresh helper from the same image, the folder mounted from the host) over the real tmpfs.
helper_sh() {
  docker run --rm --name "qtest-r07f-$1" --label quietus-test=1 --network none --memory 256m --entrypoint node "$QT_IMAGE" \
    -e "import('/app/dist/server/$2.js').then((m) => process.stdout.write(m.$3))"
}
archive_sh=$(helper_sh script-a docker ARCHIVE_MOUNT_SH)
load_sh=$(helper_sh script-l backups RESTORE_LOAD_SH)
[ -n "$archive_sh" ] && [ -n "$load_sh" ] || qt_fail "could not read the scripts out of $QT_IMAGE"
set +e
docker run --rm --name qtest-r07f-archive --label quietus-test=1 --network none --memory 256m --user 0:0 \
  --mount "type=bind,source=$st/data,target=/m,readonly" --entrypoint sh "$QT_IMAGE" -c "$archive_sh" sh /m \
  >"$QT_RUN_DIR/archive.out" 2>"$QT_RUN_DIR/archive.err"
code=$?
set -e
qt_log "archive helper: exit $code, $(wc -c <"$QT_RUN_DIR/archive.out") bytes out, stderr: $(cat "$QT_RUN_DIR/archive.err")"
[ "$code" = 3 ] || qt_fail "the archive script did not refuse (exit $code)"
[ ! -s "$QT_RUN_DIR/archive.out" ] || qt_fail "the archive script wrote an archive"
grep -q 'another filesystem is mounted at ./inner; nothing was archived' "$QT_RUN_DIR/archive.err" || qt_fail "the archive refusal does not name ./inner"
set +e
docker run --rm -i --name qtest-r07f-load --label quietus-test=1 --network none --memory 256m --user 0:0 \
  --mount "type=bind,source=$st/data,target=/r" --entrypoint sh "$QT_IMAGE" -c "$load_sh" sh /r --zstd \
  </dev/null >"$QT_RUN_DIR/load.out" 2>"$QT_RUN_DIR/load.err"
code=$?
set -e
qt_log "restore-load helper: exit $code, stderr: $(cat "$QT_RUN_DIR/load.err")"
[ "$code" = 3 ] || qt_fail "the restore-load script did not refuse (exit $code)"
grep -q 'another filesystem is mounted at ./inner; nothing was deleted' "$QT_RUN_DIR/load.err" || qt_fail "the load refusal does not name ./inner"
[ "$(cat "$st/data/outer.txt")" = outer-v2 ] || qt_fail "the load script touched outer.txt"
[ -f "$st/data/inner/MARKER.txt" ] || qt_fail "the load script touched the inner file system"
qt_log "PASS archive script refused (exit 3, no bytes) and restore-load script refused (exit 3, outer.txt and MARKER.txt kept) in fresh helpers"
