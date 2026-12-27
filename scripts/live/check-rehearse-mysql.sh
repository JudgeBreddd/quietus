#!/usr/bin/env bash
# Live check (C01 branch 4): MariaDB 11 and MySQL 8 rehearsals dump and load as a non-root user (random root password).
# For each engine:
# 1. Seed 300 rows in the live database (our own fixture), then rehearse db (no new digest: the copy itself is tested).
# 2. While it runs: the copy's row count is read until it answers; the fixture password never shows in any host
#    process's argv, nor in the Cmd/Args of any container the rehearsal made.
# 3. Result passed with an ok load check; the copy's row count equals the live one; live StartedAt unchanged.
# 4. The password is not in the stored report nor in the test Quietus's logs; nothing labelled is left.
# The copy inherits the service's own environment (so its init creates the same user): that is the live
# container's env, not a new place for the secret, and is not checked here.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"

# sql CONTAINER QUERY: run a query as the app user, the password read from the container's own env (never argv).
sql() {
  docker exec "$1" sh -c 'MYSQL_PWD="${MYSQL_PASSWORD:-$MARIADB_PASSWORD}" exec $(command -v mariadb || command -v mysql) -N -uqtapp qtapp -e "$0"' "$2"
}

COPY_ROWS=""
LEAK=""
probe() {
  local c="qreh-$REH_ID-db" n
  if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ]; then
    n=$(sql "$c" "select count(*) from t1" 2>>"${PROBE_LOG:-$QT_RUN_DIR/probe.err}") && COPY_ROWS=$n
    echo "$(date +%T) rows=${n:-none}" >>"${PROBE_LOG:-$QT_RUN_DIR/probe.err}"
  fi
  ps -eo args | grep -F -- "$PASS" | grep -v grep >/dev/null && LEAK+="argv "
  docker ps -aq --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker inspect -f '{{json .Config.Cmd}} {{json .Args}}' | grep -qF -- "$PASS" && LEAK+="cmd "
  return 0
}
REH_PROBE=probe

mkdir -p "$QT_REH_DIR"
QT_RUN_ARGS=(-v "$QT_REH_DIR:$QT_REH_DIR")
qt_registry mariadb:11 mysql:8
qt_start qtest-reh-maria qtest-reh-mysql
qt_admin
qt_api PATCH /settings "{\"rehearsalDir\":\"$QT_REH_DIR\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
qt_api POST /stacks/sync

for STACK in ${REH_STACKS:-qtest-reh-maria qtest-reh-mysql}; do
  PASS=$(grep -o 'qtest-reh-[a-z]*-pass-[0-9a-f]*' "$QT_RUN_DIR/stacks/$STACK/docker-compose.yml")
  qt_api POST "/stacks/$STACK/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "$STACK: lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
  live=$(qt_container "$STACK" db)
  qt_wait_health "$live" healthy 180
  for i in $(seq 1 60); do
    sql "$live" "create table if not exists t1(id int); insert into t1 select seq from seq_1_to_300;" 2>/dev/null && break
    # MySQL has no seq_ tables: a recursive CTE.
    sql "$live" "create table if not exists t1(id int); insert into t1 with recursive s(n) as (select 1 union all select n+1 from s where n < 300) select n from s;" 2>/dev/null && break
    [ "$i" = 60 ] && qt_fail "$STACK: could not seed the fixture database"
    sleep 1
  done
  live_rows=$(sql "$live" "select count(*) from t1")
  qt_api POST /stacks/sync
  before=$(docker inspect -f '{{.State.StartedAt}}' "$live")
  COPY_ROWS="" LEAK=""

  reh_run '{"service":"db"}'
  jq -r '.report.log[]?' <<<"$REH_ROW" | sed "s/^/  $STACK log: /"
  [ "$(jq -r .result <<<"$REH_ROW")" = passed ] || qt_fail "$STACK: result is $(jq -c '{result,reasons}' <<<"$REH_ROW"), not passed"
  jq -e '.report.log[] | select(test("^load check db: ok"))' <<<"$REH_ROW" >/dev/null || qt_fail "$STACK: no ok load check"
  [ "$COPY_ROWS" = "$live_rows" ] || qt_fail "$STACK: copy rows '$COPY_ROWS', live rows '$live_rows' (probe record: $(grep -v rows=none "${PROBE_LOG:-$QT_RUN_DIR/probe.err}" | tail -8 | tr '\n' ' '))"
  [ -z "$LEAK" ] || qt_fail "$STACK: the password showed in: $LEAK"
  grep -qF -- "$PASS" <<<"$REH_ROW" && qt_fail "$STACK: the password is in the stored report"
  docker logs "$QT_NAME" 2>&1 | grep -qF -- "$PASS" && qt_fail "$STACK: the password is in the test Quietus's logs"
  [ "$(docker inspect -f '{{.State.StartedAt}}' "$live")" = "$before" ] || qt_fail "$STACK: the live database restarted"
  reh_nothing_left
  qt_log "$STACK: rehearsal $REH_ID passed; $COPY_ROWS rows in the copy = live; no password in argv, cmd, report or logs"
done
qt_log "PASS"
