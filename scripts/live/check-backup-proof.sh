#!/usr/bin/env bash
# Live check (U03): every new backup is restored in a throwaway copy before it counts.
# 1. Postgres, MySQL as its app user, MySQL and MariaDB as root (every database, the accounts too) and a folder with odd
#    names: each is filled, backed up through the API, and its record must say "restored" with the counts seeded here.
# 2. While it runs, a copy's container has no network, no mount from the host and not the live password.
# 3. Afterwards nothing of a copy is left (container, volume, temp folder) and no live container restarted.
# 5. The MySQL and MariaDB backups go through the real Restore too (MySQL 8 refused every root dump before).
# 4. A Postgres database whose dump really does not load (an index on a function that needs the search_path) is refused:
#    HTTP error, no record, no files.
source "$(dirname "$0")/lib.sh"

qt_pull busybox:1.36
qt_pull postgres:16-alpine
qt_pull mysql:8
qt_pull mariadb:11
qt_start qtest-p12pg qtest-p12my qtest-prf-mysql qtest-prf-maria qtest-rsql
qt_admin
mkdir -p "$QT_RUN_DIR/stacks/qtest-rsql/data/sub"
for f in 'Café.txt' 'back\slash.txt' 'sub/two words'; do echo "$f" >"$QT_RUN_DIR/stacks/qtest-rsql/data/$f"; done
qt_api POST /stacks/sync
STACKS="qtest-p12pg qtest-p12my qtest-prf-mysql qtest-prf-maria qtest-rsql"
for s in $STACKS; do
  qt_api POST "/stacks/$s/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "$s: lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
done
for s in qtest-p12pg qtest-p12my qtest-prf-mysql qtest-prf-maria; do qt_wait_health "$(qt_container $s db)" healthy 180; done
qt_api POST /stacks/sync

pgq() { docker exec -i "$(qt_container qtest-p12pg db)" psql -v ON_ERROR_STOP=1 -U postgres -d "$1" -tAq -c "$2"; }
# my STACK: SQL from stdin, as the user Quietus dumps with; the password is read inside the container.
my() {
  docker exec -i "$(qt_container "$1" db)" sh -c 'P="${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"; U=root; [ -n "$P" ] || { P=$MYSQL_PASSWORD; U=$MYSQL_USER; }
    MYSQL_PWD="$P" exec $(command -v mariadb || command -v mysql) -u"$U"'
}
pgq postgres "create role reader login; create table a(id int); create table b(id int) partition by range (id); create table b1 partition of b for values from (0) to (10); insert into b values (1)"
pgq postgres "create database second owner reader"
pgq second "create table c(id int); grant select on c to reader"
my qtest-p12my <<<"use qtapp; create table t1(id int); create table t2(id int); create view v as select * from t1;"
for s in qtest-prf-mysql qtest-prf-maria; do
  my $s <<'SQL'
create database shop; create database other; use shop;
create table t1(id int); create table t2(id int);
create user 'clerk'@'%' identified by 'qtest-clerk'; grant select on shop.* to 'clerk'@'%';
delimiter ;;
create procedure p() begin
create table made_by_p(id int);
end;;
delimiter ;
use other; create table t3(id int);
SQL
done
qt_log "filled: Postgres 4 tables in 2 databases, MySQL 2 as a user, MySQL and MariaDB 3 as root"

started() { for s in $STACKS; do docker ps -aq --filter "label=com.docker.compose.project=$s" | xargs docker inspect -f '{{.Name}} {{.State.StartedAt}}'; done | sort; }
copies() { docker ps -aq --filter label=quietus.helper=proof; }
volumes() { docker volume ls -q | sort; }
vol0=$(volumes); start0=$(started | grep -v rsql)  # the folder stack is stopped for its archive, as always

# proved STACK WANT: back up, look at the copy while it lives, and compare the record's proof.
proved() {
  local s=$1 want=$2 id seen="" state t0=$SECONDS
  rm -f "$QT_RUN_DIR/copy.json"
  (for _ in $(seq 1 1200); do id=$(copies); [ -n "$id" ] && docker inspect "$id" >"$QT_RUN_DIR/copy.json" 2>/dev/null && [ -s "$QT_RUN_DIR/copy.json" ] && break; sleep 0.1; done) 9>&- &
  local watcher=$!
  QT_API_MAX=600 qt_api POST "/stacks/$s/backup"
  kill $watcher 2>/dev/null || true; wait $watcher 2>/dev/null || true
  [ "$QT_STATUS" = 200 ] || qt_fail "$s: backup returned HTTP $QT_STATUS: $QT_BODY"
  state=$(jq -r '.backup.proof | "\(.state): \(.detail)"' <<<"$QT_BODY")
  qt_log "$s: $state ($((SECONDS - t0)) s)"
  [ "$state" = "restored: $want" ] || qt_fail "$s: the record says '$state', wanted 'restored: $want'"
  if [ "$s" != qtest-rsql ]; then
    [ -s "$QT_RUN_DIR/copy.json" ] || qt_fail "$s: no copy was ever seen running, so nothing was checked about it"
    seen=$(jq -c '.[0] | [.HostConfig.NetworkMode, (.HostConfig.Binds // []), (.HostConfig.PortBindings // {}), ([.Mounts[]? | select(.Type != "volume")] | length)]' "$QT_RUN_DIR/copy.json")
    [ "$seen" = '["none",[],{},0]' ] || qt_fail "$s: the copy ran with $seen"
    grep -qE 'qtest-(p12my|prf-(mysql|maria))-pass' "$QT_RUN_DIR/copy.json" && qt_fail "$s: the live password was given to the copy"
  fi
  [ -z "$(copies)" ] || qt_fail "$s: a copy is still there"
}
proved qtest-p12pg "3 databases loaded, 4 tables"  # postgres, second and the image's own template1
proved qtest-p12my "the dump loaded, 2 tables"
proved qtest-prf-mysql "the dump loaded, 3 tables"
proved qtest-prf-maria "the dump loaded, 3 tables"
proved qtest-rsql "1 folder unpacked (4 files and folders)"

# 5. The same dumps through the real Restore, as root: what came later goes, the data and the accounts are there.
for s in qtest-prf-mysql qtest-prf-maria; do
  my $s <<<"create table shop.later(id int); insert into shop.t1 values (7); drop table shop.t2"
  qt_api GET "/stacks/$s/backups"
  QT_API_MAX=600 qt_api POST "/stacks/$s/backups/$(jq -r '(.backups // .)[0].id' <<<"$QT_BODY")/restore"
  [ "$QT_STATUS" = 200 ] || qt_fail "$s: restore returned HTTP $QT_STATUS: $(cut -c1-300 <<<"$QT_BODY")"
  got=$(my $s <<<"select group_concat(table_name order by table_name) from information_schema.tables where table_schema='shop'; select count(*) from shop.t1; select user from mysql.user where user='clerk'" | grep -vE '^(group_concat|count|user|User)' | tr '\n' ' ')
  [ "$got" = "t1,t2 0 clerk " ] || qt_fail "$s: after the restore: $got"
  qt_log "$s: restored for real"
done

# 4. The function finds `lookup` through the search_path, which a dump sets to nothing.
pgq postgres "create table lookup(id int); create function f(i int) returns int language plpgsql immutable as 'begin return (select count(*) from lookup); end'; create table bad(i int); insert into bad values (1); create index on bad (f(i))"
before=$(ls "$QT_RUN_DIR/backups/qtest-p12pg")
qt_api POST /stacks/qtest-p12pg/backup
qt_log "a dump that does not load: HTTP $QT_STATUS $(cut -c1-300 <<<"$QT_BODY")"
[ "$QT_STATUS" != 200 ] || qt_fail "a backup that cannot be restored was kept"
grep -q 'could not be restored: .*lookup' <<<"$QT_BODY" || qt_fail "the reason is not in the answer"
[ "$(ls "$QT_RUN_DIR/backups/qtest-p12pg")" = "$before" ] || qt_fail "the refused backup left files"
qt_api GET /stacks/qtest-p12pg/backups
[ "$(jq '(.backups // .) | length' <<<"$QT_BODY")" = 1 ] || qt_fail "the refused backup was recorded"

# 3. Nothing left, nothing restarted.
[ -z "$(copies)" ] || qt_fail "a copy is still there"
[ -z "$(find "$QT_RUN_DIR/backups" -maxdepth 1 -name '.proof-*')" ] || qt_fail "an unpacked folder is still there"
[ "$(volumes)" = "$vol0" ] || qt_fail "the volumes changed: $(diff <(echo "$vol0") <(volumes) | tr '\n' ' ')"
[ "$(started | grep -v rsql)" = "$start0" ] || qt_fail "a live database restarted"
qt_log PASS
