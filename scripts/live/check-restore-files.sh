#!/usr/bin/env bash
# Live check (R33): a failed update of a database stack puts back the files the new version wrote, with the dump.
# Fixture qtest-needsenv (app with the bind conf/ and the volume appdata, Postgres sidecar; see apply-lib.sh). No
# recipe: the check drops /data/rewrite-conf into the live app volume, so v2 rewrites /conf/app.env itself, adds
# /conf/written-by-v2, and exits 1. The watcher webhook runs the update unattended; it fails and rolls back.
# A row is written to the database during the update too (review P3-5). The app image is busybox and has no database
# client, so the check writes it in v2's place, the moment it sees v2's rewrite: after the backup, before the rollback.
# Afterwards: the backup's record lists /conf and /data as saved, conf/app.env has the sha256 from before the update,
# written-by-v2 is gone, the row written during the update is gone and the row counts are equal (neither can be true
# unless the dump was loaded), app is healthy on v1 and the compose file says :1.
# The log's first line is the head sha, its last line PASS or FAIL; cleanup removes the fixture images.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
source "$(dirname "$0")/apply-lib.sh"

# v2_rows: how many rows the update left in the database (the one this check writes during it).
v2_rows() { docker exec "$(db_id)" psql -U qtest -d qtest -XAt -c "select count(*) from t2 where name = 'written-during-v2'"; }

apply_setup

docker exec "$(app_id)" touch /data/rewrite-conf
rows0=$(row_counts)
qt_log "before the update: conf/app.env sha256 $CONF0_SUM ($(cat "$(conf_file)")), rows [$(tr '\n' ' ' <<<"$rows0")]"

qt_api PATCH "/stacks/$STACK" '{"tags":[]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH tags returned HTTP $QT_STATUS: $QT_BODY"
webhook 1 2 "$D2"
# v2 must be seen to rewrite the file (it stays rewritten for the health wait), or the equal sha below proves nothing.
mid=""
for _ in $(seq 1 600); do
  grep -q REWRITTEN_BY_V2 "$(conf_file)" 2>/dev/null && { mid=$(sha256sum "$(conf_file)" | cut -d' ' -f1); break; }
  sleep 0.2
done
[ -n "$mid" ] && [ "$mid" != "$CONF0_SUM" ] || qt_fail "v2 never rewrote conf/app.env within 120 s, so there is nothing to restore"
# The row v2 would write: in the database after the backup's dump, so only a loaded dump takes it away again.
docker exec "$(db_id)" psql -U qtest -d qtest -XAt -v ON_ERROR_STOP=1 -c "insert into t2 values ('written-during-v2')" >/dev/null || qt_fail "could not write the row of the update into the database"
during=$(v2_rows)
[ "$during" = 1 ] || qt_fail "the row written during the update is not in the database ($during found), so its absence below would prove nothing"
[ "$(row_counts)" != "$rows0" ] || qt_fail "the row counts did not change with the row written during the update"
qt_log "during the update: v2 rewrote conf/app.env (sha256 $mid); 1 row written to t2 after the backup"
wait_note '^(Rolled back app|Rollback of app)' 300
work_logs | tac | grep -E '^(Created|Restored|Rolled back|Rollback|Saved:|Not restored|Health check)' | sed 's/^/  work log: /'
summaries | grep -q '^Rolled back app' || qt_fail "the rollback did not restore everything"

qt_api GET "/stacks/$STACK/backups"
[ "$QT_STATUS" = 200 ] || qt_fail "GET backups returned HTTP $QT_STATUS: $QT_BODY"
saved=$(jq -c '[(.backups // .)[0].mounts[]? | "\(.service) \(.destination)"] | sort' <<<"$QT_BODY")
qt_log "the backup: $(jq -c '(.backups // .)[0] | {driver, verified, sizeBytes}' <<<"$QT_BODY"), folders saved $saved"
[ "$saved" = '["app /conf","app /data"]' ] || qt_fail "the backup saved $saved, wanted app /conf and app /data beside the dump"

qt_wait_health "$(app_id)" healthy 60
[ "$(app_image_id)" = "$(image_id 1)" ] || qt_fail "app does not run qtest-needsenv:1 after the rollback"
[ "$(compose_tag)" = qtest-needsenv:1 ] || qt_fail "the compose file says $(compose_tag), not qtest-needsenv:1"
conf1=$(sha256sum "$(conf_file)" | cut -d' ' -f1)
qt_log "conf/app.env sha256 before $CONF0_SUM, after the restore $conf1 ($(cat "$(conf_file)"))"
[ "$conf1" = "$CONF0_SUM" ] || qt_fail "conf/app.env is not back byte for byte: '$(cat "$(conf_file)")'"
[ ! -e "$(dirname "$(conf_file)")/written-by-v2" ] || qt_fail "conf/written-by-v2 (added by v2) is still there after the restore"
left=$(v2_rows)
[ "$left" = 0 ] || qt_fail "the row written during the update is still in the database ($left found): the dump was not loaded"
rows1=$(row_counts)
[ "$rows0" = "$rows1" ] || qt_fail "row counts changed: before [$rows0], after [$rows1]"
qt_log "restored with the dump: conf/app.env sha equal, written-by-v2 gone, the row written during the update gone, rows [$(tr '\n' ' ' <<<"$rows1")], app healthy on $(compose_tag)"
APPLY_OK=1
