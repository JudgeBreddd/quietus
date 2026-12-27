#!/usr/bin/env bash
# Live check (phase 12): one backup-then-restore round trip per driver (postgres, mysql, sqlite, volume-tar), driven
# only through Quietus's HTTP API on a real Docker daemon. For each: fill the data, checksum it, back up, CHANGE the
# data (update, insert, delete) and check the checksum moved, restore, checksum again. The same command takes the
# checksum each time:
#   postgres  sha256 of COPY (SELECT id, v FROM qtest_rows ORDER BY id) TO STDOUT
#   mysql     sha256 of mysql -N -B "SELECT id, v FROM qtest_rows ORDER BY id"
#   sqlite    sha256 of "sha256sum of every file under the bind folder, sorted by name" (a real SQLite file, via python3)
#   volume    sha256 of "sha256sum of every file under /data, sorted by name", read inside the container
# Ends with a 4-line table: driver, checksum before, checksum after, equal. No container env is ever printed.
source "$(dirname "$0")/lib.sh"

qt_lock
qt_pull busybox:1.36
qt_pull postgres:16-alpine
qt_pull mysql:8
command -v python3 >/dev/null || qt_fail "python3 is needed on the host to write the SQLite file"

mkdir -p "$QT_LAB_DIR"
qt_start qtest-p12pg qtest-p12my qtest-rsql qtest-rvol
mkdir -p "$QT_RUN_DIR/stacks/qtest-rsql/data"  # made by this user, not by Docker as root, so the restore may empty it
qt_admin
qt_log "head $(git -C "$QT_REPO" rev-parse HEAD), image $QT_IMAGE $(docker image inspect -f '{{.Id}}' "$QT_IMAGE")"

up() {
  local stack=$1 svc=$2 want=$3 id
  qt_api POST "/stacks/$stack/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up $stack returned HTTP $QT_STATUS: $QT_BODY"
  id=$(qt_container "$stack" "$svc")
  [ -n "$id" ] || qt_fail "no $svc container in $stack after lifecycle up"
  qt_wait_health "$id" "$want" 120
  echo "$id"
}
backup() {  # backup STACK DRIVER: prints the backup id; fails unless Quietus used DRIVER
  qt_api POST "/stacks/$1/backup"
  [ "$QT_STATUS" = 200 ] || qt_fail "backup of $1 returned HTTP $QT_STATUS: $QT_BODY"
  qt_log "backup of $1: $(jq -c '.backup | {id, driver, sizeBytes}' <<<"$QT_BODY")" >&2
  [ "$(jq -r .backup.driver <<<"$QT_BODY")" = "$2" ] || qt_fail "backup of $1 used driver $(jq -r .backup.driver <<<"$QT_BODY"), wanted $2"
  jq -r .backup.id <<<"$QT_BODY"
}
restore() {  # restore STACK ID; a read-only reader of / or Docker's data root (a host monitor) is named in Settings first
  local allowed=() name i
  for i in 1 2 3 4 5; do
    qt_api POST "/stacks/$1/backups/$2/restore"
    [ "$QT_STATUS" = 400 ] || break
    name=$(grep -o 'to allow it, add [^ ]* to Settings' <<<"$QT_BODY" | awk '{print $5}')
    [ -n "$name" ] || qt_fail "restore of $1 refused: $QT_BODY"
    qt_log "restore of $1 refused until $name is an allowed reader; adding it"
    allowed+=("$name")
    qt_api PATCH /settings "$(printf '%s\n' "${allowed[@]}" | jq -Rnc '{restoreAllowedReaders: [inputs]}')"
    [ "$QT_STATUS" = 200 ] || qt_fail "PATCH restoreAllowedReaders returned HTTP $QT_STATUS: $QT_BODY"
  done
  qt_log "restore of $1: HTTP $QT_STATUS $(jq -c '{ok, message}' <<<"$QT_BODY" 2>/dev/null || echo "$QT_BODY")"
  [ "$QT_STATUS" = 200 ] || qt_fail "restore of $1 returned HTTP $QT_STATUS: $QT_BODY"
}
ROWS=()
row() {  # row DRIVER BEFORE CHANGED AFTER
  [ "$3" != "$2" ] || qt_fail "$1: the change after the backup did not move the checksum ($2), so the round trip proves nothing"
  local eq=no
  [ "$4" = "$2" ] && eq=yes
  qt_log "$1: before $2, changed $3, after restore $4, equal $eq"
  ROWS+=("$(printf '%-9s %s %s %s' "$1" "$2" "$4" "$eq")")
}
sum() { sha256sum | cut -c1-64; }

qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"

# --- postgres ---
pg=$(up qtest-p12pg db healthy)
pgq() { docker exec -i "$(qt_container qtest-p12pg db)" psql -v ON_ERROR_STOP=1 -U postgres -d postgres -tAq "$@"; }
pgsum() { pgq -c 'COPY (SELECT id, v FROM qtest_rows ORDER BY id) TO STDOUT' | sum; }
pgq -c "CREATE TABLE qtest_rows (id int PRIMARY KEY, v text); INSERT INTO qtest_rows SELECT n, md5(n::text) FROM generate_series(1, 5000) n;"
before=$(pgsum)
qt_api POST /stacks/sync
bk=$(backup qtest-p12pg postgres)
pgq -c "UPDATE qtest_rows SET v = 'changed' WHERE id % 7 = 0; DELETE FROM qtest_rows WHERE id > 4900; INSERT INTO qtest_rows VALUES (9001, 'late');"
changed=$(pgsum)
restore qtest-p12pg "$bk"
qt_wait_health "$(qt_container qtest-p12pg db)" healthy 120
row postgres "$before" "$changed" "$(pgsum)"

# --- mysql ---
my=$(up qtest-p12my db healthy)
myq() { docker exec -i "$(qt_container qtest-p12my db)" sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -u"$MYSQL_USER" -N -B qtapp'; }
mysum() { echo 'SELECT id, v FROM qtest_rows ORDER BY id;' | myq | sum; }
myq <<'SQL'
CREATE TABLE qtest_rows (id int PRIMARY KEY, v varchar(64));
SET SESSION cte_max_recursion_depth = 10000;
INSERT INTO qtest_rows WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 5000) SELECT n, MD5(n) FROM s;
SQL
before=$(mysum)
qt_api POST /stacks/sync
bk=$(backup qtest-p12my mysql)
echo "UPDATE qtest_rows SET v = 'changed' WHERE id % 7 = 0; DELETE FROM qtest_rows WHERE id > 4900; INSERT INTO qtest_rows VALUES (9001, 'late');" | myq
changed=$(mysum)
restore qtest-p12my "$bk"
qt_wait_health "$(qt_container qtest-p12my db)" healthy 120
row mysql "$before" "$changed" "$(mysum)"

# --- sqlite (a real SQLite file in a bind folder) ---
data="$QT_RUN_DIR/stacks/qtest-rsql/data"
sqlq() { python3 -c 'import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.commit(); c.close()' "$data/app.db" "$1"; }
sqlq "CREATE TABLE qtest_rows (id integer PRIMARY KEY, v text); WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 5000) INSERT INTO qtest_rows SELECT n, hex(randomblob(16)) FROM s;"
qt_api PATCH /stacks/qtest-rsql '{"backupDriver":"sqlite"}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH backupDriver returned HTTP $QT_STATUS: $QT_BODY"
up qtest-rsql app running >/dev/null
# The backup holds a snapshot of the database, not a copy of its bytes, so the rows are compared, and the other files.
litesum() {
  { python3 -c 'import sqlite3, sys; print("\n".join(sqlite3.connect(sys.argv[1]).iterdump()))' "$data/app.db"
    (cd "$data" && find . -type f ! -name 'app.db' ! -name 'app.db-*' | sort | xargs -r sha256sum); } | sum
}
before=$(litesum)
qt_api POST /stacks/sync
bk=$(backup qtest-rsql sqlite)
sqlq "UPDATE qtest_rows SET v = 'changed' WHERE id % 7 = 0; DELETE FROM qtest_rows WHERE id > 4900; INSERT INTO qtest_rows VALUES (9001, 'late');"
printf 'late' >"$data/new.txt"
changed=$(litesum)
restore qtest-rsql "$bk"
qt_wait_health "$(qt_container qtest-rsql app)" running 60
row sqlite "$before" "$changed" "$(litesum)"
n=$(python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("SELECT count(*) FROM qtest_rows").fetchone()[0])' "$data/app.db")
qt_log "sqlite after restore: the file opens and holds $n rows"
[ "$n" = 5000 ] || qt_fail "sqlite after restore holds $n rows, wanted 5000"

# --- volume-tar (a named volume, restored through the helper container) ---
vol=$(up qtest-rvol app running)
volsum() { docker exec "$(qt_container qtest-rvol app)" sh -c 'cd /data && find . -type f | sort | xargs -r sha256sum' | sum; }
docker exec "$vol" sh -c 'mkdir -p /data/sub && dd if=/dev/urandom of=/data/blob.bin bs=64k count=16 2>/dev/null && echo v1 > /data/keep.txt && echo nested > /data/sub/n.txt'
before=$(volsum)
qt_api POST /stacks/sync
bk=$(backup qtest-rvol volume-tar)
docker exec "$vol" sh -c 'dd if=/dev/urandom of=/data/blob.bin bs=64k count=1 seek=3 conv=notrunc 2>/dev/null && echo v2 > /data/keep.txt && rm /data/sub/n.txt && echo late > /data/new.txt'
changed=$(volsum)
restore qtest-rvol "$bk"
qt_wait_health "$(qt_container qtest-rvol app)" running 60
row volume "$before" "$changed" "$(volsum)"

qt_log "driver    checksum before (sha256)                                         checksum after (sha256)                                          equal"
for r in "${ROWS[@]}"; do qt_log "$r"; done
[ "$(printf '%s\n' "${ROWS[@]}" | grep -c ' yes$')" = 4 ] || qt_fail "not 4 of 4 round trips equal"
qt_log "PASS 4 of 4"
