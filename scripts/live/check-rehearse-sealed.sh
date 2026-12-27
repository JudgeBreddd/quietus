#!/usr/bin/env bash
# Live check (C01 branch 4): a sealed rehearsal of a real stack, driven only through Quietus's HTTP API.
# Fixture qtest-reh: nginx serving a bind dir, postgres with a named volume (dumped and loaded), a busybox app.
# 1. Rehearse web with an explicit repo@digest (the same image): the result is passed.
# 2. While it runs, every rehearsal network is internal and has a subnet from the rehearsal pool (10.213.0.0/16).
# 3. The dump loaded: the report's db mount is db-dump and the load check said ok.
# 4. The live containers' StartedAt are unchanged; the database password is nowhere in the stored report.
# 5. Afterwards nothing labelled quietus.rehearsal=<id> is left, and no scratch dir.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"

reh_setup
before=$(reh_started_at)
digest=$(reh_digest nginx:alpine)
[ -n "$digest" ] || qt_fail "no registry digest for nginx:alpine"

reh_run "{\"service\":\"web\",\"newDigest\":\"$digest\",\"network\":\"sealed\"}"
printf '%s' "$REH_NETS" | sed 's/^/  net: /'
jq -r '.report.log[]?' <<<"$REH_ROW" | sed 's/^/  log: /'
jq -r '.report.summary[]?' <<<"$REH_ROW" | sed 's/^/  summary: /'

[ "$(jq -r .result <<<"$REH_ROW")" = passed ] || qt_fail "result is $(jq -c '{result,reasons}' <<<"$REH_ROW"), not passed"
[ -n "$REH_NETS" ] || qt_fail "never saw a rehearsal network"
grep -v 'internal=true' <<<"${REH_NETS%$'\n'}" && qt_fail "a rehearsal network was not internal"
grep -v 'subnet=10\.213\.' <<<"${REH_NETS%$'\n'}" && qt_fail "a rehearsal network has no subnet from 10.213.0.0/16"
jq -e '.report.mounts[] | select(.svc == "db" and .cls == "db-dump")' <<<"$REH_ROW" >/dev/null || qt_fail "the db mount was not a db-dump"
jq -e '.report.log[] | select(test("^load check db: ok"))' <<<"$REH_ROW" >/dev/null || qt_fail "no ok load check for db"
[ "$(reh_started_at)" = "$before" ] || qt_fail "a live container restarted: before [$before] after [$(reh_started_at)]"
grep -q 'qtest-reh-db-pass' <<<"$REH_ROW" && qt_fail "the database password is in the stored report"
reh_nothing_left
qt_log "sealed rehearsal $REH_ID passed; live StartedAt unchanged; nothing left"
qt_log "PASS"
