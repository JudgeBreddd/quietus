#!/usr/bin/env bash
# Live check (R17): a database of about 200 MB is backed up without the dump passing through Quietus's memory, and
# the backup restores tables and roles. Fixture qtest-p12pg (Postgres 16, no network), driven through the HTTP API.
#   1. Fill: table qtest_big with 210000 rows (QT_BIG_ROWS) of about 1 kB that do not compress away, a small table qtest_rows, and
#      the role qtest_big_reader (LOGIN, CONNECTION LIMIT 3). The database must report at least 200 MB.
#   2. Back up while the memory of the test Quietus's cgroup is measured (memory.peak, and samples of memory.current
#      and page cache). The rise must stay under 64 MiB; the exact rule is written at step 2, before the measuring.
#   3. Change: drop qtest_big, change qtest_rows, drop the role. Restore. The checksums of both tables (sha256 of an
#      ordered COPY) must equal those from before the backup, and the role must be back with its settings.
# Disk: everything it writes is the fixture's volume and the run folder under QT_LAB_DIR. Both are removed on exit,
# also after a failure and also with QT_KEEP set (this check never leaves its data), and the log says what went.
source "$(dirname "$0")/lib.sh"

big_cleanup() {
  local rc=$? vols dir_size
  set +e
  [ -z "${SAMPLER:-}" ] || kill "$SAMPLER" 2>/dev/null
  [ -z "${QT_KEEP:-}" ] || qt_log "QT_KEEP is ignored by this check: its data is removed"
  unset QT_KEEP
  vols=$(docker volume ls -q --filter label=com.docker.compose.project=qtest-p12pg --filter label=quietus-test=1 | tr '\n' ' ')
  dir_size=$([ -n "$QT_RUN_DIR" ] && du -sh "$QT_RUN_DIR" 2>/dev/null | cut -f1)
  (exit $rc)
  qt_cleanup
  if [ -n "$QT_RUN_DIR" ]; then
    qt_log "removed: run folder $QT_RUN_DIR (${dir_size:-?}), volumes [${vols}]"
    vols=$(docker volume ls -q --filter label=com.docker.compose.project=qtest-p12pg --filter label=quietus-test=1 | tr '\n' ' ')
    if [ -e "$QT_RUN_DIR" ] || [ -n "$vols" ]; then
      qt_log "FAIL (left behind: $([ -e "$QT_RUN_DIR" ] && echo "$QT_RUN_DIR") $vols)"
      exit 1
    fi
  fi
  if [ $rc -eq 0 ] && [ -n "${BIG_OK:-}" ]; then qt_log PASS; else qt_log "FAIL (exit $rc)"; fi
  exit $rc
}

qt_lock
qt_pull busybox:1.36
qt_pull postgres:16-alpine
mkdir -p "$QT_LAB_DIR"
free_mb=$(df -Pm "$QT_LAB_DIR" | awk 'NR == 2 { print $4 }')
[ "$free_mb" -ge 2048 ] || { qt_log "SKIP: $free_mb MB free under $QT_LAB_DIR, this check wants 2048"; exit 77; }
qt_start qtest-p12pg
trap big_cleanup EXIT
qt_admin
qt_api POST /stacks/sync
qt_api POST /stacks/qtest-p12pg/lifecycle/up
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
db() { qt_container qtest-p12pg db; }
qt_wait_health "$(db)" healthy 120
pgq() { docker exec -i "$(db)" psql -v ON_ERROR_STOP=1 -U postgres -d postgres -tAq "$@"; }
tsum() { pgq -c "COPY (SELECT * FROM $1 ORDER BY id) TO STDOUT" | sha256sum | cut -c1-64; }
role() { pgq -c "SELECT rolname || ' login=' || rolcanlogin || ' limit=' || rolconnlimit FROM pg_roles WHERE rolname = 'qtest_big_reader'"; }

ROWS=${QT_BIG_ROWS:-210000}  # QT_BIG_ROWS=420000 doubles the dump: a rise that grows with it is buffering, one that stays is a fixed cost
# 1. Fill. Each row is 30 different md5 strings (960 characters), kept inline, so the dump is about as big as the table.
pgq -c "CREATE TABLE qtest_rows (id int PRIMARY KEY, v text); INSERT INTO qtest_rows SELECT n, md5(n::text) FROM generate_series(1, 5000) n;
  CREATE TABLE qtest_big (id int PRIMARY KEY, v text);
  INSERT INTO qtest_big SELECT n, (SELECT string_agg(md5((n::bigint * 31 + i)::text), '') FROM generate_series(1, 30) i) FROM generate_series(1, $ROWS) n;
  CREATE ROLE qtest_big_reader LOGIN CONNECTION LIMIT 3; GRANT SELECT ON qtest_rows TO qtest_big_reader; CHECKPOINT;"
size_mb=$(pgq -c "SELECT pg_database_size('postgres') / 1048576")
[ "$size_mb" -ge 200 ] || qt_fail "the database holds $size_mb MB, wanted at least 200"
big0=$(tsum qtest_big); rows0=$(tsum qtest_rows); role0=$(role)
qt_log "filled: database $size_mb MB, qtest_big $big0, qtest_rows $rows0, role [$role0]"
qt_api POST /stacks/sync

# 2. Back up, measuring the memory of the test Quietus's cgroup. The pass rule, fixed here before anything is measured:
#    for a database of at least 200 MB, memory rises by less than LIMIT_MIB during the backup. 64 MiB is the in-memory
#    dump buffer limit R17 removed; a dump held in memory would add its 200 MB.
#    The rise is the kernel's own high-water mark (memory.peak) after the backup minus memory.current just before, so
#    no sample can miss it, however fast the backup is. That mark also counts page cache: the dump file Quietus writes
#    and reads back to verify, which the kernel drops on demand and which is not the dump held by a process. So a mark
#    over the limit is not passed or failed on its own: memory.current minus the "file" line of memory.stat (all
#    memory but page cache), sampled about 20 times a second inside the container, must then stay under the same
#    limit, on at least 20 samples, and the log says how much page cache there was. Without memory.peak (an older
#    kernel) the highest sampled memory.current stands in for it.
LIMIT_MIB=64
cg() { docker exec "$QT_NAME" cat "/sys/fs/cgroup/$1" 2>/dev/null; }
cur0=$(cg memory.current || true)
[ -n "$cur0" ] || qt_fail "no /sys/fs/cgroup/memory.current inside $QT_NAME: this check needs cgroup v2"
file0=$(cg memory.stat | awk '$1 == "file" { print $2 }')
peak0=$(cg memory.peak || true)
docker exec "$QT_NAME" sh -c 'rm -f /tmp/qt-mem-stop; n=0
  while [ ! -e /tmp/qt-mem-stop ] && [ $n -lt 12000 ]; do
    read -r c </sys/fs/cgroup/memory.current; f=0
    while read -r k v; do [ "$k" = file ] && { f=$v; break; }; done </sys/fs/cgroup/memory.stat
    echo "$c $f"; n=$((n + 1)); sleep 0.05
  done' >"$QT_RUN_DIR/mem.log" &
SAMPLER=$!
qt_api POST /stacks/qtest-p12pg/backup
docker exec "$QT_NAME" touch /tmp/qt-mem-stop || true
wait "$SAMPLER" 2>/dev/null || true; SAMPLER=""
peak1=$(cg memory.peak || true)
[ "$QT_STATUS" = 200 ] || qt_fail "backup returned HTTP $QT_STATUS: $QT_BODY"
bk=$(jq -r .backup.id <<<"$QT_BODY")
bytes=$(jq -r .backup.sizeBytes <<<"$QT_BODY")
qt_log "backup: $(jq -c '.backup | {id, driver, verified, sizeBytes}' <<<"$QT_BODY"); on disk: $(du -sm "$QT_RUN_DIR/backups" | cut -f1) MB under $QT_RUN_DIR/backups"
[ "$(jq -r .backup.driver <<<"$QT_BODY")" = postgres ] && [ "$(jq -r .backup.verified <<<"$QT_BODY")" = true ] || qt_fail "the backup is not a verified postgres backup"
# md5 text is hex, which zstd about halves: a backup near 100 MB is expected.
[ "$bytes" -ge 50000000 ] || qt_fail "the backup holds $bytes bytes: too small for a $size_mb MB database, so the memory reading proves nothing"
m=1048576
# Sampled highs, in MiB: memory.current, memory.current minus page cache, page cache.
read -r samples s_cur s_rest s_file < <(awk -v m=$m '{ if ($1 > c) c = $1; if ($1 - $2 > r) r = $1 - $2; if ($2 > f) f = $2 } END { printf "%d %d %d %d\n", NR, c / m, r / m, f / m }' "$QT_RUN_DIR/mem.log")
rest0=$(( (cur0 - file0) / m ))
if [ -n "$peak1" ]; then top=$((peak1 / m)); src=memory.peak; else top=$s_cur; src="highest of $samples samples of memory.current (no memory.peak here)"; fi
rise=$((top - cur0 / m)); [ "$rise" -ge 0 ] || rise=0
rest_rise=$((s_rest - rest0)); [ "$rest_rise" -ge 0 ] || rest_rise=0
qt_log "memory of $QT_NAME (cgroup) before the backup: current $((cur0 / m)) MiB, of it page cache $((file0 / m)) MiB, the rest $rest0 MiB; memory.peak $([ -n "$peak0" ] && echo "$((peak0 / m)) MiB" || echo missing)"
qt_log "memory during the backup: high-water mark $top MiB ($src), a rise of $rise MiB; $samples samples: highest current $s_cur MiB, highest page cache $s_file MiB, highest rest $s_rest MiB (a rise of $rest_rise MiB); limit $LIMIT_MIB MiB"
[ -n "$peak1" ] || [ "$samples" -ge 20 ] || qt_fail "no memory.peak and only $samples samples of memory.current: the peak is not known"
if [ "$rise" -ge "$LIMIT_MIB" ]; then
  [ "$samples" -ge 20 ] || qt_fail "memory rose $rise MiB (limit $LIMIT_MIB) and only $samples samples say what held it"
  [ "$rest_rise" -lt "$LIMIT_MIB" ] || qt_fail "memory outside page cache rose $rest_rise MiB (limit $LIMIT_MIB) during a $((bytes / m)) MiB backup: the dump is not streaming"
  qt_log "the high-water mark rose $rise MiB, over the limit, and page cache held it (up to $s_file MiB, $((file0 / m)) MiB before); memory outside page cache rose $rest_rise MiB, under the limit"
fi

# 3. Change, restore, compare.
pgq -c "REVOKE ALL ON qtest_rows FROM qtest_big_reader; DROP ROLE qtest_big_reader; DROP TABLE qtest_big;
  UPDATE qtest_rows SET v = 'changed' WHERE id % 7 = 0; DELETE FROM qtest_rows WHERE id > 4900;"
[ "$(tsum qtest_rows)" != "$rows0" ] && [ -z "$(role)" ] || qt_fail "the change after the backup did not take, so the round trip proves nothing"
allowed=()
for _ in 1 2 3 4 5; do  # a read-only reader of / or Docker's data root (a host monitor) is named in Settings first
  qt_api POST "/stacks/qtest-p12pg/backups/$bk/restore"
  [ "$QT_STATUS" = 400 ] || break
  name=$(grep -o 'to allow it, add [^ ]* to Settings' <<<"$QT_BODY" | awk '{print $5}')
  [ -n "$name" ] || qt_fail "restore refused: $QT_BODY"
  allowed+=("$name")
  qt_api PATCH /settings "$(printf '%s\n' "${allowed[@]}" | jq -Rnc '{restoreAllowedReaders: [inputs]}')"
done
[ "$QT_STATUS" = 200 ] || qt_fail "restore returned HTTP $QT_STATUS: $QT_BODY"
qt_wait_health "$(db)" healthy 120
big1=$(tsum qtest_big); rows1=$(tsum qtest_rows); role1=$(role)
qt_log "after the restore: qtest_big $big1, qtest_rows $rows1, role [$role1]"
[ "$big1" = "$big0" ] || qt_fail "qtest_big differs after the restore: before $big0, after $big1"
[ "$rows1" = "$rows0" ] || qt_fail "qtest_rows differs after the restore: before $rows0, after $rows1"
[ -n "$role0" ] && [ "$role1" = "$role0" ] || qt_fail "the role is not back as it was: before [$role0], after [$role1]"
[ "$(pgq -c "SELECT has_table_privilege('qtest_big_reader', 'qtest_rows', 'SELECT')")" = t ] || qt_fail "the role's SELECT on qtest_rows is not back"
BIG_OK=1
