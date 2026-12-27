#!/usr/bin/env bash
# Live check (R05): a restore gives back exactly the backup, driven only through Quietus's HTTP API.
# 1. Postgres, once as postgres and once with a non-default POSTGRES_USER: row A, backup, row B, restore; then A is
#    there, B is not, and the restore's psql (ON_ERROR_STOP) passed.
# 2. volume-tar on a named qtest volume (restored through the helper container): a file and a -wal added after the
#    backup are gone and a changed file is back. A read-only reader of / or Docker's data root on this host is refused
#    with the fix named until it is listed in Settings (restoreAllowedReaders); then the restore runs.
# 3. sqlite on a bind folder inside the run folder (restored by the test Quietus itself): the same.
#    3b. Failure after the stop and before the folder is emptied: stack held, data unchanged (md5). Its archive copy in
#    the test Quietus's backups folder is overwritten with random bytes, so the listing fails; its restart: always
#    container has restart policy no while held, the hold records always, and clearing the hold gives always back.
#    (The load runs in a root helper, so a root-made folder no longer makes it fail.) A failure inside the empty/load
#    window is covered by unit tests only: test/r05-round3.test.ts "a helper that hangs is killed after the time limit
#    and removed by name; the stack is held".
# 4. Neighbours under one parent folder (rshared): qtest-rpar mounts the parent, qtest-rnest mounts nest and nest/media,
#    qtest-rsib mounts the sibling sib. The parent and nested restores are refused before anything stops or is emptied,
#    and leave no hold; the sibling is refused too while qtest-rpar writes the parent, then runs once qtest-rpar is down,
#    leaving nest alone.
# 5. Rollback of a database: an update of Postgres 16 to 19 cannot start on the 16 data; the rollback recreates it on
#    16 first, waits for it to be healthy, then loads the dump taken before the update. Row A is there and no hold.
# QT_LAB_DIR (default ~/quietus-live) must not sit inside a folder another container on this host mounts, other than / and
# Docker's data root (a monitor's, named in part 2): Quietus rightly refuses to empty a folder such a reader sees
# (a dashboard that reads a whole data disk read-only), so the folder restores would fail. Checked first, below.
source "$(dirname "$0")/lib.sh"

mkdir -p "$QT_LAB_DIR"
lab=$(realpath "$QT_LAB_DIR")
droot=$(docker info -f '{{.DockerRootDir}}')
above=$(docker ps --format '{{.Names}}' | while read -r n; do
  docker inspect -f '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' "$n" | while read -r s; do
    case "$s" in "" | / | "$droot") continue ;; esac
    case "$lab/" in "${s%/}"/*) echo "$n ($s)" ;; esac
  done
done | sort -u | tr '\n' ' ')
[ -z "$above" ] || qt_fail "QT_LAB_DIR $lab is inside a folder other containers mount: $above; point QT_LAB_DIR elsewhere"

qt_lock
qt_registry postgres:16-alpine postgres:19-alpine
qt_pull busybox:1.36

mkdir -p "$QT_LAB_DIR"
qt_start qtest-rpg qtest-rpg2 qtest-rvol qtest-rsql qtest-rpar qtest-rnest qtest-rsib qtest-rupg
mkdir -p "$QT_RUN_DIR/stacks/qtest-rsql/data"  # made by this user, not by Docker as root, so the restore may empty it
mkdir -p "$QT_RUN_DIR/stacks/rshared/nest/media" "$QT_RUN_DIR/stacks/rshared/sib"
qt_admin

up() {
  local stack=$1 svc=$2 want=$3 id
  qt_api POST "/stacks/$stack/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up $stack returned HTTP $QT_STATUS: $QT_BODY"
  id=$(qt_container "$stack" "$svc")
  [ -n "$id" ] || qt_fail "no $svc container in $stack after lifecycle up"
  qt_wait_health "$id" "$want" 60
  echo "$id"
}
backup() {
  qt_api POST "/stacks/$1/backup"
  [ "$QT_STATUS" = 200 ] || qt_fail "backup of $1 returned HTTP $QT_STATUS: $QT_BODY"
  qt_log "backup of $1: $(jq -c '.backup | {id, driver, location, sizeBytes, target}' <<<"$QT_BODY")" >&2
  jq -r .backup.id <<<"$QT_BODY"
}
restore() {
  qt_api POST "/stacks/$1/backups/$2/restore"
  qt_log "restore of $1: HTTP $QT_STATUS $QT_BODY"
  [ "$QT_STATUS" = 200 ] || qt_fail "restore of $1 returned HTTP $QT_STATUS: $QT_BODY"
}

qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"

# --- 1. Postgres (default role, then a non-default POSTGRES_USER) ---
pg_check() {
  local stack=$1 user=$2 db=$3 pg bk rows code
  pg=$(up "$stack" db healthy)
  psql() { docker exec -i "$pg" psql -v ON_ERROR_STOP=1 -U "$user" -d "$db" -tA "$@"; }
  psql -c "CREATE TABLE qtest_rows (v text); INSERT INTO qtest_rows VALUES ('A');" >/dev/null
  qt_api POST /stacks/sync
  bk=$(backup "$stack")
  psql -c "INSERT INTO qtest_rows VALUES ('B');" >/dev/null
  qt_log "$stack ($user) before restore: rows $(psql -c 'SELECT v FROM qtest_rows ORDER BY v' | tr '\n' ' ')"
  restore "$stack" "$bk"
  pg=$(qt_container "$stack" db)
  qt_wait_health "$pg" healthy 60
  set +e
  rows=$(psql -c 'SELECT v FROM qtest_rows ORDER BY v' 2>&1)
  code=$?
  set -e
  qt_log "$stack ($user) after restore: psql exit $code, rows: $(tr '\n' ' ' <<<"$rows")"
  [ "$code" = 0 ] && [ "$rows" = "A" ] || qt_fail "$stack after restore: wanted only row A, psql exit 0; got exit $code, rows: $rows"
}
pg_check qtest-rpg postgres postgres
pg_check qtest-rpg2 qtestowner qtestdb

# --- 2. volume-tar on a named volume ---
vol=$(up qtest-rvol app running)
docker exec "$vol" sh -c 'echo v1 > /data/keep.txt && mkdir -p /data/sub && echo nested > /data/sub/n.txt'
qt_api POST /stacks/sync
bk=$(backup qtest-rvol)
docker exec "$vol" sh -c 'echo v2 > /data/keep.txt && echo late > /data/new.txt && echo wal > /data/app.db-wal'
# A read-only reader of / or Docker's data root (a host monitor) is refused, with the fix in the message, until it
# is named in Settings; each one the refusal names is added, then the restore runs.
allowed=()
for i in 1 2 3 4 5; do
  qt_api POST "/stacks/qtest-rvol/backups/$bk/restore"
  [ "$QT_STATUS" = 400 ] || break
  qt_log "restore of qtest-rvol, allowed readers [${allowed[*]}]: HTTP $QT_STATUS $QT_BODY"
  name=$(grep -o 'to allow it, add [^ ]* to Settings' <<<"$QT_BODY" | awk '{print $5}')
  [ -n "$name" ] || qt_fail "restore of qtest-rvol refused without the allowed-readers fix: $QT_BODY"
  [ "$(docker inspect -f '{{.State.Running}}' "$vol")" = true ] || qt_fail "qtest-rvol was stopped by a refused restore"
  allowed+=("$name")
  qt_api PATCH /settings "$(printf '%s\n' "${allowed[@]}" | jq -Rnc '{restoreAllowedReaders: [inputs]}')"
  [ "$QT_STATUS" = 200 ] || qt_fail "PATCH restoreAllowedReaders returned HTTP $QT_STATUS: $QT_BODY"
done
qt_log "restore of qtest-rvol, allowed readers [${allowed[*]}]: HTTP $QT_STATUS $QT_BODY"
[ "$QT_STATUS" = 200 ] || qt_fail "restore of qtest-rvol returned HTTP $QT_STATUS: $QT_BODY"
vol=$(qt_container qtest-rvol app)
qt_wait_health "$vol" running 30
listing=$(docker exec "$vol" sh -c 'cd /data && find . -mindepth 1 | sort | tr "\n" " "; echo; cat keep.txt')
qt_log "qtest-rvol /data after restore: $(tr '\n' '|' <<<"$listing")"
[ "$listing" = "$(printf './keep.txt ./sub ./sub/n.txt \nv1')" ] || qt_fail "qtest-rvol /data is not the backup: $listing"
# Read-only readers of / or Docker's data root on this host (a monitor) are left running and named here.
qt_api GET /queue
qt_log "qtest-rvol restore work log: $(jq -r '[.workLogs[] | select(.stackName == "qtest-rvol" and .outcome == "rolled-back")][0].details' <<<"$QT_BODY")"

# --- 3. sqlite on a bind folder ---
data="$QT_RUN_DIR/stacks/qtest-rsql/data"
printf 'db-v1' >"$data/app.db"
qt_api PATCH /stacks/qtest-rsql '{"backupDriver":"sqlite"}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH backupDriver returned HTTP $QT_STATUS: $QT_BODY"
up qtest-rsql app running >/dev/null
qt_api POST /stacks/sync
bk=$(backup qtest-rsql)
printf 'db-v2' >"$data/app.db"
printf 'wal' >"$data/app.db-wal"
printf 'late' >"$data/new.txt"
restore qtest-rsql "$bk"
listing="$(cd "$data" && find . -mindepth 1 | sort | tr '\n' ' ')$(cat "$data/app.db")"
qt_log "qtest-rsql data after restore: $listing"
[ "$listing" = "./app.db db-v1" ] || qt_fail "qtest-rsql data is not the backup: $listing"
id=$(qt_container qtest-rsql app)
qt_wait_health "$id" running 30

# --- 3b. failure after the stop and before the folder is emptied: stack held, data unchanged (md5); policy no ---
policy() { docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$1"; }
hold() { qt_api GET /stacks; jq -c --arg s "$1" '.stacks[] | select(.name == $s) | .hold // empty' <<<"$QT_BODY"; }
[ "$(policy "$id")" = always ] || qt_fail "qtest-rsql app starts with restart policy $(policy "$id"), wanted always"
# A second backup whose archive copy in the test Quietus's own backups folder is overwritten with random bytes: the
# restore stops the stack, then fails listing the archive, before anything is emptied.
bk2=$(backup qtest-rsql)
qt_api GET /stacks/qtest-rsql/backups
loc=$(jq -r --arg b "$bk2" '.backups[] | select(.id == $b) | .location' <<<"$QT_BODY")
damaged=0
for f in "$(dirname "$loc")"/*.tar.zst "$(dirname "$loc")"/*.tar.gz; do
  [ -f "$f" ] || continue
  head -c 4096 /dev/urandom >"$f"
  damaged=$((damaged + 1))
done
[ "$damaged" -gt 0 ] || qt_fail "no archive found beside $loc to damage"
printf 'db-live' >"$data/app.db"
sums() { (cd "$data" && find . -type f -exec md5sum {} + | sort); }
before=$(sums)
qt_log "damaged $damaged archive file(s) of backup $bk2; live qtest-rsql data before: $(tr '\n' ' ' <<<"$before")"
qt_api POST "/stacks/qtest-rsql/backups/$bk2/restore"
qt_log "failing restore of qtest-rsql: HTTP $QT_STATUS $QT_BODY"
[ "$QT_STATUS" != 200 ] && grep -q 'on hold until an operator clears it' <<<"$QT_BODY" || qt_fail "the restore of qtest-rsql did not fail into a hold: HTTP $QT_STATUS $QT_BODY"
after=$(sums)
qt_log "live qtest-rsql data after: $(tr '\n' ' ' <<<"$after")"
[ "$after" = "$before" ] || qt_fail "the failed restore changed the live data: before $before, after $after"
qt_log "3b: failure after the stop and before the folder is emptied: stack held, data unchanged (md5)"
h=$(hold qtest-rsql)
qt_log "qtest-rsql hold: $h; app running=$(docker inspect -f '{{.State.Running}}' "$id") restart policy=$(policy "$id")"
jq -e '.restartPolicies | to_entries | length == 1 and .[0].value == "always"' <<<"$h" >/dev/null || qt_fail "the hold does not record the old policy: $h"
[ "$(policy "$id")" = no ] || qt_fail "held qtest-rsql app has restart policy $(policy "$id"), wanted no"
[ "$(docker inspect -f '{{.State.Running}}' "$id")" = false ] || qt_fail "held qtest-rsql app is running"
qt_api POST /stacks/qtest-rsql/hold/clear
qt_log "hold clear: HTTP $QT_STATUS $QT_BODY; restart policy now $(policy "$id")"
[ "$QT_STATUS" = 200 ] || qt_fail "hold clear returned HTTP $QT_STATUS: $QT_BODY"
[ "$(policy "$id")" = always ] || qt_fail "after the clear qtest-rsql app has restart policy $(policy "$id"), wanted always"
[ -z "$(hold qtest-rsql)" ] || qt_fail "qtest-rsql still on hold after the clear"
up qtest-rsql app running >/dev/null

# --- 4. neighbours under one parent ---
shared="$QT_RUN_DIR/stacks/rshared"
for st in qtest-rpar qtest-rnest qtest-rsib; do up "$st" app running >/dev/null; done
echo nest-v1 >"$shared/nest/marker.txt"; echo media-v1 >"$shared/nest/media/marker.txt"; echo sib-v1 >"$shared/sib/marker.txt"
qt_api POST /stacks/sync
bk_par=$(backup qtest-rpar); bk_nest=$(backup qtest-rnest); bk_sib=$(backup qtest-rsib)
echo late >"$shared/late.txt"; echo nest-v2 >"$shared/nest/marker.txt"; echo media-v2 >"$shared/nest/media/marker.txt"
echo sib-v2 >"$shared/sib/marker.txt"; echo late >"$shared/sib/late.txt"
tree() { (cd "$shared" && find . -type f | sort | while read -r f; do printf '%s=%s ' "$f" "$(cat "$f")"; done); }
before=$(tree)
qt_log "rshared before the refused restores: $before"
refused() {
  local stack=$1 bk=$2 want=$3 id
  qt_api POST "/stacks/$stack/backups/$bk/restore"
  qt_log "restore of $stack: HTTP $QT_STATUS $QT_BODY"
  [ "$QT_STATUS" = 400 ] && grep -q "$want" <<<"$QT_BODY" || qt_fail "restore of $stack: wanted HTTP 400 matching '$want', got $QT_STATUS: $QT_BODY"
  id=$(qt_container "$stack" app)
  [ "$(docker inspect -f '{{.State.Running}}' "$id")" = true ] || qt_fail "$stack was stopped by a refused restore"
  qt_api GET /stacks
  [ "$(jq -r --arg s "$stack" '.stacks[] | select(.name == $s) | .hold // empty' <<<"$QT_BODY")" = "" ] || qt_fail "$stack is on hold after a refused restore"
}
refused qtest-rpar "$bk_par" 'a folder inside it; restore this one by hand from'
refused qtest-rnest "$bk_nest" 'restore this one by hand from'
refused qtest-rsib "$bk_sib" 'a folder above it; restore this one by hand from'  # qtest-rpar writes the parent
after=$(tree)
[ "$after" = "$before" ] || qt_fail "a refused restore changed rshared: before $before, after $after"
qt_api POST /stacks/qtest-rpar/lifecycle/down
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle down qtest-rpar returned HTTP $QT_STATUS: $QT_BODY"
restore qtest-rsib "$bk_sib"  # with no parent mount left, the sibling restore runs
after=$(tree)
qt_log "rshared after the sibling restore: $after"
want=$(printf '%s' "$before" | sed 's|./sib/late.txt=late ||; s|./sib/marker.txt=sib-v2|./sib/marker.txt=sib-v1|')
[ "$after" = "$want" ] || qt_fail "sibling restore: wanted $want, got $after"
qt_wait_health "$(qt_container qtest-rsib app)" running 30

# --- 5. rollback of a database ---
pg=$(up qtest-rupg db healthy)
docker exec -i "$pg" psql -v ON_ERROR_STOP=1 -U postgres -tA -c "CREATE TABLE qtest_rows (v text); INSERT INTO qtest_rows VALUES ('A');" >/dev/null
qt_api PATCH /stacks/qtest-rupg '{"startupGraceSec":20}'  # the failed update gives up in ~20 s
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH qtest-rupg returned HTTP $QT_STATUS"
qt_api POST /stacks/sync
qt_api POST /stacks/qtest-rupg/update '{"serviceName":"db","newTag":"19-alpine","force":true}'; body=$QT_BODY
qt_log "update of qtest-rupg to 19: HTTP $QT_STATUS $(jq -c '{ok,rolledBack,message}' <<<"$body")"
[ "$QT_STATUS" = 500 ] && jq -e '.ok == false and .rolledBack == true' <<<"$body" >/dev/null || qt_fail "the update to 19 was not reported as rolled back"
jq -e '.message | test("Health check failed")' <<<"$body" >/dev/null || qt_fail "19 was not rejected by its healthcheck"
pg=$(qt_container qtest-rupg db)
[ "$(wc -w <<<"$pg")" = 1 ] || qt_fail "expected one db container in qtest-rupg, found: $pg"
[ "$(docker inspect -f '{{.Config.Image}}' "$pg")" = "$QT_REGISTRY/postgres:16-alpine" ] || qt_fail "after the rollback qtest-rupg runs $(docker inspect -f '{{.Config.Image}}' "$pg")"
qt_wait_health "$pg" healthy 60
rows=$(docker exec -i "$pg" psql -v ON_ERROR_STOP=1 -U postgres -tA -c 'SELECT v FROM qtest_rows ORDER BY v' 2>&1) || qt_fail "qtest-rupg after the rollback: $rows"
[ "$rows" = "A" ] || qt_fail "qtest-rupg after the rollback: wanted row A, got: $rows"
qt_api GET /stacks
[ "$(jq -r '.stacks[] | select(.name == "qtest-rupg") | .hold // empty' <<<"$QT_BODY")" = "" ] || qt_fail "qtest-rupg is on hold after a rollback that worked"
qt_api GET /queue
wl=$(jq -c '[.workLogs[] | select(.stackName == "qtest-rupg") | {outcome, summary}]' <<<"$QT_BODY")
qt_log "qtest-rupg rolled back on 16, healthy, rows: $rows; work log: $wl"
jq -e 'any(.[]; .outcome == "rolled-back") and all(.[]; .outcome != "rollback-failed")' <<<"$wl" >/dev/null || qt_fail "qtest-rupg work log has no rolled-back entry: $wl"

qt_log "PASS"
