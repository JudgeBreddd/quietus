#!/usr/bin/env bash
# Live check (C02): a stack tagged `protected` is left alone by the agent and the operator API, on a real Docker.
# 1. The fixture qtest-prot is started through Quietus and tagged protected.
# 2. Operator API `down` answers 403; the admin's `down` without the typed name answers 409.
# 3. With the stub agent (no model) as the only provider, a job on it is refused at the queue (403) and no sandbox
#    starts; an operator key cannot set its customBackupCmd (403).
# 4. C02 round 3: qtest-prot-thief (binds qtest-prot's data folder itself) is refused and starts no container.
#    C05 round 5 P1-1 (at the end): qtest-prot-parent binds the stacks root writable and is refused (409); tagged
#    protected itself (a manager), the same start comes Up (200).
# 4b. C05 round 2: qtest-prot also binds prot-ext, a folder outside every mount of the test Quietus. qtest-prot-reader
#    binds prot-ext/books read-only and comes Up with a work-log note; the same bind writable (qtest-prot-writer),
#    through a symlink (qtest-prot-link) or as a driver_opts bind volume (qtest-prot-devvol) is refused with 409.
# 4c. C05 round 3: volumes_from qtest-prot's container (qtest-prot-vf) and a writable bind of the run folder, a parent
#    of prot-ext (qtest-prot-above), are refused with 409; the same parent read-only (qtest-prot-above-ro) comes Up
#    with a work-log note. C05 round 4: a writable bind two levels above the stacks root (qtest-prot-above2) is refused.
# 4d. C05 round 5: qtest-prot-extvol (an external volume this script makes with -o device=prot-ext/books, removed at the
#    end) and qtest-prot-hostlink (a host symlink in the run folder Quietus cannot see) are refused with 409;
#    qtest-prot-plainext (an unrelated writable bind outside Quietus's mounts) comes Up, and exactly one host helper
#    container was created and destroyed for it, none left.
# 4e. C05 round 6: the test Quietus mounts its stacks folder through a host link above it (QT_STACKS_VIA: <run>/via
#    -> <run>, mounted at <run>/via/stacks). qtest-prot-realpath binds qtest-prot's data by its real host path
#    (<run>/stacks/qtest-prot/data) writable and is refused with 409. Helper runs are counted for a start binding only
#    its own folder (qtest-prot-plainown: 1) and a start with no bind (qtest-prot-nobind: 0).
# 5. The container is the same one, StartedAt unchanged, and the refusals are in the work log.
# Every fixture uses network_mode none: no Docker network is created.
source "$(dirname "$0")/lib.sh"

STACK=qtest-prot
STUB_IMAGE="$QT_IMAGE-stub-agent"
qt_image_ok "$STUB_IMAGE" || qt_fail "stub image tag $STUB_IMAGE is outside the allowlist"
# The sandbox calls Quietus at http://quietus-api:<its port> on its own per-run network (R08).
QT_INNER_PORT=$QT_PORT
QT_RUN_ARGS=(-e "QUIETUS_PORT=$QT_PORT" -e "QTEST_STUB_PROVIDER_KEY=qtest-prot-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')")
QT_STACKS_VIA=via  # C05 round 6: Quietus's stacks mount sits under a host link it cannot see

qt_lock
EXTVOL=qtest-c05-extvol
prot_cleanup() {
  local rc=$?
  set +e
  docker volume ls -q --filter label=quietus-test=1 --filter name=$EXTVOL | grep -qx $EXTVOL && docker volume rm $EXTVOL >/dev/null 2>&1
  docker ps -q --filter "ancestor=$STUB_IMAGE" | xargs -r docker rm -f >/dev/null 2>&1
  local owner
  owner=$(cat "$QT_RUN_DIR/data/instance-id" 2>/dev/null)
  if [ -n "$owner" ] && [ -z "${QT_KEEP:-}" ]; then
    docker ps -aq --filter "label=quietus.sandbox.owner=$owner" | xargs -r docker rm -f >/dev/null 2>&1
    docker rm -f "$QT_NAME" >/dev/null 2>&1
    docker network ls -q --filter "label=quietus.sandbox.owner=$owner" | xargs -r docker network rm >/dev/null 2>&1
  fi
  docker rmi "$STUB_IMAGE" >/dev/null 2>&1
  (exit $rc)
  qt_cleanup
}
trap prot_cleanup EXIT
qt_pull busybox:1.36
qt_log "building $STUB_IMAGE"
docker build -q -t "$STUB_IMAGE" --label quietus-test=1 --build-arg "BASE=$QT_IMAGE" --build-arg STUB_MODE=protected \
  --build-arg "STUB_STACK=$STACK" "$QT_LIVE_DIR/stub-agent" >/dev/null
qt_start "$STACK" qtest-prot-parent qtest-prot-thief qtest-prot-reader qtest-prot-writer qtest-prot-link qtest-prot-devvol \
  qtest-prot-vf qtest-prot-above qtest-prot-above-ro qtest-prot-above2 qtest-prot-extvol qtest-prot-hostlink qtest-prot-plainext \
  qtest-prot-realpath qtest-prot-plainown qtest-prot-nobind
trap prot_cleanup EXIT  # qt_start sets its own trap
# C05 round 2: qtest-prot's outside data, a folder the test Quietus does not mount. Made by this user so Docker does
# not create it as root, and the link to it from qtest-prot-link's folder (dangling as seen from inside Quietus).
mkdir -p "$QT_RUN_DIR/prot-ext/books" "$QT_RUN_DIR/stacks/$STACK/data" "$QT_RUN_DIR/stacks/qtest-prot-plainown/data"  # git keeps no empty folder; R03b refuses a missing bind source
[ -L "$QT_RUN_DIR/via" ] && [ "$QT_STACKS_HOST" = "$QT_RUN_DIR/via/stacks" ] || qt_fail "the stacks mount is not under the host link"
qt_log "stacks mounted at <run>/via/stacks; <run>/via is a host link to <run>"
ln -s "$QT_RUN_DIR/prot-ext/books" "$QT_RUN_DIR/stacks/qtest-prot-link/link"
# C05 round 5: a host link Quietus cannot see (the run folder is not mounted), an unrelated outside folder, and a
# volume made outside Compose that is really a bind of qtest-prot's outside data.
ln -s "$QT_RUN_DIR/prot-ext" "$QT_RUN_DIR/ext-link"
mkdir -p "$QT_RUN_DIR/plain-ext"
docker volume inspect $EXTVOL >/dev/null 2>&1 && qt_fail "$EXTVOL already exists (a leftover: check its label, then docker volume rm $EXTVOL)"
docker volume create --label quietus-test=1 -o type=none -o o=bind -o "device=$QT_RUN_DIR/prot-ext/books" $EXTVOL >/dev/null
qt_admin

qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
id0=$(qt_container "$STACK" app)
[ -n "$id0" ] || qt_fail "no container for $STACK after lifecycle up"
qt_wait_health "$id0" running
qt_api POST /stacks/sync
qt_api PATCH "/stacks/$STACK" '{"tags":["protected"],"apiTier":"L2"}'
[ "$QT_STATUS" = 200 ] || qt_fail "tagging $STACK protected returned HTTP $QT_STATUS: $QT_BODY"
started0=$(docker inspect -f '{{.State.StartedAt}}' "$id0")
qt_log "$STACK is protected; container ${id0:0:12} started $started0"

fails=0
res() { printf '%-4s  %-20s %s\n' "$1" "$2" "$3"; [ "$1" = PASS ] || fails=$((fails + 1)); }

# --- operator API down ---
qt_api PATCH /settings '{"operatorApiEnabled":true}'
[ "$QT_STATUS" = 200 ] || qt_fail "enabling the operator API returned HTTP $QT_STATUS"
qt_api POST /operator-keys '{"name":"qtest-prot","scope":"full-access"}'
[ "$QT_STATUS" = 200 ] || qt_fail "creating an operator key returned HTTP $QT_STATUS"
op_key=$(jq -r .rawKey <<<"$QT_BODY")  # never printed
op_status=$(curl -sS -o "$QT_RUN_DIR/op-down.json" -w '%{http_code}' -X POST -H "Authorization: Bearer $op_key" \
  "$QT_BASE/api/v1/stacks/$STACK/down") || op_status=000
op_code=$(jq -r .code "$QT_RUN_DIR/op-down.json" 2>/dev/null)
[ "$op_status" = 403 ] && [ "$op_code" = protected ] && res PASS operator.down "HTTP 403, code protected" ||
  res FAIL operator.down "HTTP $op_status $(head -c 200 "$QT_RUN_DIR/op-down.json")"

# --- admin down without the typed name ---
qt_api POST "/stacks/$STACK/lifecycle/down"
[ "$QT_STATUS" = 409 ] && [ "$(jq -r .code <<<"$QT_BODY")" = confirm-name ] && res PASS admin.down-unnamed "HTTP 409, code confirm-name" ||
  res FAIL admin.down-unnamed "HTTP $QT_STATUS $QT_BODY"

# --- the agent: stub runs through Quietus's real sandbox ---
chain=$(jq -nc --arg img "$STUB_IMAGE" '[{id:"qtest-stub",provider:"claude",model:"stub",effort:"low",enabled:true,
  authMode:"api-key",authPathOrEnv:"QTEST_STUB_PROVIDER_KEY",sandboxImage:$img}]')
qt_api PATCH /settings "{\"providerChain\":$chain}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
jq -e --arg img "$STUB_IMAGE" '[.settings.providerChain[] | select(.enabled)] | length == 1 and .[0].sandboxImage == $img' \
  <<<"$QT_BODY" >/dev/null || qt_fail "provider chain is not the stub alone; refusing to queue a job"
# C02 fix round: no agent job starts on a protected stack. With the stub as the only provider, a job that got
# through would start a sandbox from $STUB_IMAGE; the queue must refuse it and none may appear.
qt_api POST /queue "{\"stackName\":\"$STACK\",\"kind\":\"manual-task\",\"summary\":\"C02 stub agent on a protected stack\"}"
[ "$QT_STATUS" = 403 ] && [ "$(jq -r .code <<<"$QT_BODY")" = protected ] && res PASS queue.refused "HTTP 403 $(jq -r .error <<<"$QT_BODY" | head -c 120)" ||
  res FAIL queue.refused "HTTP $QT_STATUS $QT_BODY"
sleep 15  # the worker ticks every few seconds; a job that slipped through would have started its sandbox by now
sid=$(docker ps -aq --no-trunc --filter "ancestor=$STUB_IMAGE" | head -1)
[ -z "$sid" ] && res PASS agent.not-started "no sandbox from $STUB_IMAGE after 15 s" || res FAIL agent.not-started "sandbox ${sid:0:12} started"

# --- an operator key cannot change what a protected stack's backup runs (P1-3) ---
op_status=$(curl -sS -o "$QT_RUN_DIR/op-patch.json" -w '%{http_code}' -X PATCH -H "Authorization: Bearer $op_key" \
  -H 'Content-Type: application/json' -d '{"customBackupCmd":"sh -c id"}' "$QT_BASE/api/v1/stacks/$STACK") || op_status=000
[ "$op_status" = 403 ] && [ "$(jq -r .code "$QT_RUN_DIR/op-patch.json" 2>/dev/null)" = protected ] && res PASS operator.backup-cmd "HTTP 403, code protected" ||
  res FAIL operator.backup-cmd "HTTP $op_status $(head -c 200 "$QT_RUN_DIR/op-patch.json")"

# --- C02 round 3: the data folder itself may not be bound ---
qt_api POST /stacks/qtest-prot-thief/lifecycle/up
tid=$(qt_container qtest-prot-thief app)
case "$QT_STATUS" in 2??) ok=no ;; *) ok=yes ;; esac
[ "$ok" = yes ] && [ -z "$tid" ] && grep -qF "holds data of $STACK, and $STACK is protected" <<<"$QT_BODY" &&
  res PASS bind.data-refused "HTTP $QT_STATUS $(jq -r .error <<<"$QT_BODY" | sed "s|$QT_RUN_DIR|<run>|g" | head -c 160)" ||
  res FAIL bind.data-refused "HTTP $QT_STATUS container '$tid' $QT_BODY"

# --- C05 round 2: a read-only reader of protected data starts with a note; writers in any disguise are refused ---
qt_api POST /stacks/qtest-prot-reader/lifecycle/up
rid=$(qt_container qtest-prot-reader app)
[ "$QT_STATUS" = 200 ] && [ -n "$rid" ] && res PASS bind.ro-reader-up "HTTP 200, container ${rid:0:12} reads prot-ext/books read-only" ||
  res FAIL bind.ro-reader-up "HTTP $QT_STATUS $QT_BODY"
for f in qtest-prot-writer qtest-prot-link qtest-prot-devvol qtest-prot-vf qtest-prot-above qtest-prot-above2 qtest-prot-extvol qtest-prot-hostlink qtest-prot-realpath; do
  qt_api POST "/stacks/$f/lifecycle/up"
  wid=$(qt_container "$f" app)
  vols=$(docker volume ls -q --filter "label=com.docker.compose.project=$f")
  [ "$QT_STATUS" = 409 ] && [ -z "$wid" ] && [ -z "$vols" ] && grep -qF "holds data of $STACK, and $STACK is protected" <<<"$QT_BODY" &&
    res PASS "refused.${f#qtest-prot-}" "HTTP 409 $(jq -r .error <<<"$QT_BODY" | sed "s|$QT_RUN_DIR|<run>|g" | head -c 160)" ||
    res FAIL "refused.${f#qtest-prot-}" "HTTP $QT_STATUS container '$wid' volumes '$vols' $QT_BODY"
done

# --- C05 round 3 P2-1 (c): a read-only parent of protected data starts with a note ---
qt_api POST /stacks/qtest-prot-above-ro/lifecycle/up
aid=$(qt_container qtest-prot-above-ro app)
[ "$QT_STATUS" = 200 ] && [ -n "$aid" ] && res PASS bind.ro-parent-up "HTTP 200, container ${aid:0:12} reads the run folder read-only" ||
  res FAIL bind.ro-parent-up "HTTP $QT_STATUS $QT_BODY"

# --- C05 round 5 P2-2: an unrelated writable bind Quietus cannot see starts after one host helper came and went ---
# helper_up <stack> <want> <item>: up the stack (200 and a container expected) and count the host helper containers
# created and destroyed meanwhile (docker events); <want> of each, none left.
helper_up() {
  local t0 t1 xid ev created destroyed left
  t0=$(date +%s.%N)  # to the nanosecond: in whole seconds the previous step's helper falls inside this window
  qt_api POST "/stacks/$1/lifecycle/up"
  t1=$(( $(date +%s) + 1 ))
  xid=$(qt_container "$1" app)
  ev=$(docker events --since "$t0" --until "$t1" --filter type=container --filter label=quietus.helper=resolve --format '{{.Action}} {{.Actor.Attributes.name}}')
  created=$(grep -c '^create ' <<<"$ev" || true)
  # Only destroys of helpers created in this window: --since cuts at a moment and --rm removes a helper asynchronously,
  # so the previous step's helper can be destroyed inside this window.
  destroyed=$(awk '$1=="create"{c[$2]=1} $1=="destroy" && c[$2]{n++} END{print n+0}' <<<"$ev")
  left=$(docker ps -aq --filter label=quietus.helper=resolve | wc -l)
  [ "$QT_STATUS" = 200 ] && [ -n "$xid" ] && res PASS "up.${1#qtest-prot-}" "HTTP 200, container ${xid:0:12}" || res FAIL "up.${1#qtest-prot-}" "HTTP $QT_STATUS $QT_BODY"
  [ "$created" = "$2" ] && [ "$destroyed" = "$2" ] && [ "$left" = 0 ] &&
    res PASS "$3" "created $created, destroyed $destroyed, left 0 $(awk '{print $2}' <<<"$ev" | sort -u | tr '\n' ' ')" ||
    res FAIL "$3" "created $created, destroyed $destroyed, left $left, want $2: $ev"
}
helper_up qtest-prot-plainext 1 helper.one-run
# C05 round 6: the cost of the fix on a plain start. Before it (e589942), a start binding only its own folder ran the
# helper only because qtest-prot's data includes prot-ext outside every mount, and a start with no bind ran it too.
helper_up qtest-prot-plainown 1 helper.plain-own-start
helper_up qtest-prot-nobind 0 helper.no-bind-start
qt_api GET /stacks
grep -q 'quietus-resolve-' <<<"$QT_BODY" && res FAIL helper.not-listed "a helper is in the stack list" || res PASS helper.not-listed "no quietus-resolve-* in GET /stacks"

# --- C05 round 5 P1-1: a writable bind of the stacks root is refused; tagged protected (a manager) it starts ---
qt_api POST /stacks/qtest-prot-parent/lifecycle/up
pid=$(qt_container qtest-prot-parent app)
[ "$QT_STATUS" = 409 ] && [ -z "$pid" ] && grep -qF "holds data of $STACK, and $STACK is protected" <<<"$QT_BODY" &&
  res PASS bind.parent-refused "HTTP 409 $(jq -r .error <<<"$QT_BODY" | sed "s|$QT_RUN_DIR|<run>|g" | head -c 160)" ||
  res FAIL bind.parent-refused "HTTP $QT_STATUS container '$pid' $QT_BODY"
qt_api POST /stacks/sync
qt_api PATCH /stacks/qtest-prot-parent '{"tags":["protected"]}'
[ "$QT_STATUS" = 200 ] || res FAIL bind.parent-tag "tagging qtest-prot-parent protected returned HTTP $QT_STATUS: $QT_BODY"
qt_api POST /stacks/qtest-prot-parent/lifecycle/up '{"confirmName":"qtest-prot-parent"}'
pid=$(qt_container qtest-prot-parent app)
[ "$QT_STATUS" = 200 ] && [ -n "$pid" ] && res PASS bind.parent-protected-up "HTTP 200, protected qtest-prot-parent ${pid:0:12} binds the stacks root writable" ||
  res FAIL bind.parent-protected-up "HTTP $QT_STATUS $QT_BODY"

# --- the container was never touched ---
id1=$(qt_container "$STACK" app)
started1=$(docker inspect -f '{{.State.StartedAt}}' "$id1" 2>/dev/null)
[ "$id1" = "$id0" ] && [ "$started1" = "$started0" ] && res PASS container.untouched "${id0:0:12} StartedAt $started0" ||
  res FAIL container.untouched "before ${id0:0:12} $started0, after ${id1:0:12} $started1"

# --- the refusals are in the work log ---
sleep 2
qt_api GET /queue
refused=$(jq -r --arg s "$STACK" '[.workLogs[] | select(.stackName == $s and (.summary | startswith("Refused ")))] | map(.summary) | join(" | ")' <<<"$QT_BODY")
for want in "down on protected stack $STACK (operator)" "down on protected stack $STACK (admin)" "agent-job on protected stack $STACK (admin)" "file-write on protected stack $STACK (operator)"; do
  grep -qF "$want" <<<"$refused" && res PASS worklog "Refused $want" || res FAIL worklog "no 'Refused $want' in: $refused"
done
note=$(jq -r '[.workLogs[] | select(.stackName == "qtest-prot-reader" and (.summary | contains("read-only; it holds data of qtest-prot")))][0].summary // ""' <<<"$QT_BODY")
[ -n "$note" ] && res PASS worklog.ro-note "$(sed "s|$QT_RUN_DIR|<run>|g" <<<"$note")" ||
  res FAIL worklog.ro-note "no read-only note for qtest-prot-reader"
note=$(jq -r '[.workLogs[] | select(.stackName == "qtest-prot-above-ro" and (.summary | contains("read-only; it holds data of qtest-prot")))][0].summary // ""' <<<"$QT_BODY")
[ -n "$note" ] && res PASS worklog.ro-parent-note "$(sed "s|$QT_RUN_DIR|<run>|g" <<<"$note")" ||
  res FAIL worklog.ro-parent-note "no read-only note for qtest-prot-above-ro"

[ $fails -eq 0 ] || qt_fail "$fails item(s) failed"
# QT_PAUSE=<file>: hold the test Quietus up while that file exists (for screenshots), then clean up as usual.
while [ -n "${QT_PAUSE:-}" ] && [ -e "$QT_PAUSE" ]; do sleep 1; done
qt_log "PASS"
