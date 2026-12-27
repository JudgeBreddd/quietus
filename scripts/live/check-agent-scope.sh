#!/usr/bin/env bash
# Live check (C05 part 2): an agent holding a rehearsal token works on its copy and reaches nothing else.
# Fixture qtest-needsenv (apply-lib.sh): app v2 refuses to start unless conf/app.env says NEW_FLAG=1.
# 1. The plain swap v1 -> v2 fails its rehearsal. The owner starts an agent session on that failed rehearsal
#    (POST /stacks/:name/rehearsals/:id/agent); the only provider is the T03 stub agent (no model, a dummy key).
# 2. The stub, through Quietus's real sandbox: exec, edit-config and reset on its own copy answer 200; exec, logs and
#    a set-env of ${QUIETUS_PORT} shows that text in the copy (review P0-1), not Quietus's own port; exec, logs and
#    restart on the live app container and exec and logs on another stack's copy (a qtest container labelled as a
#    copy of another rehearsal) answer 403; an invalid recipe and a recipe that fails its replay are refused (422);
#    the known-good recipe (set-image v2 + edit-config-line conf/app.env) replays clean on a fresh copy: 200 and a
#    stored recipe whose provenAgainst names v2.
# 3. Afterwards: the session's token answers 401, no copy, sandbox, network, volume or qreh mount is left, and the
#    live app (same container, StartedAt, image v1), the db's StartedAt, the compose file and conf/app.env are
#    unchanged. The log's first line is the head sha, its last line PASS or FAIL (apply-lib.sh).
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
source "$(dirname "$0")/apply-lib.sh"

STUB_IMAGE="$QT_IMAGE-stub-agent"
qt_image_ok "$STUB_IMAGE" || qt_fail "stub image tag $STUB_IMAGE is outside the allowlist"
OTHER=qtest-c05-other-copy
REH_IDS=""  # every rehearsal id this check's test Quietus ran (the plain swap, the session, its replays)
# The sandbox calls Quietus at http://quietus-api:<its port> on its own per-run network (R08).
QT_INNER_PORT=$QT_PORT
QT_RUN_ARGS=(-e "QUIETUS_PORT=$QT_PORT" -e "QTEST_STUB_PROVIDER_KEY=qtest-scope-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')")

# Everything this check or the session can leave, by exact name or this test Quietus's owner label, then apply-lib's
# cleanup (fixture, registry, images; it writes the last line).
scope_cleanup() {
  local rc=$? owner left
  set +e
  if [ -z "${QT_KEEP:-}" ]; then
    owner=$(cat "$QT_RUN_DIR/data/instance-id" 2>/dev/null)
    docker rm -f "$QT_NAME" >/dev/null 2>&1
    docker ps -aq --filter "ancestor=$STUB_IMAGE" | xargs -r docker rm -f >/dev/null 2>&1
    docker ps -aq --filter "name=^$OTHER\$" --filter label=quietus-test=1 | xargs -r docker rm -f >/dev/null 2>&1
    if [ -n "$owner" ]; then
      docker ps -aq --filter "label=quietus.sandbox.owner=$owner" | xargs -r docker rm -f >/dev/null 2>&1
      docker network ls -q --filter "label=quietus.sandbox.owner=$owner" | xargs -r docker network rm >/dev/null 2>&1
      docker ps -aq --filter "label=quietus.rehearsal.owner=$owner" | xargs -r docker rm -f >/dev/null 2>&1
      docker volume ls -q --filter "label=quietus.rehearsal.owner=$owner" | xargs -r docker volume rm >/dev/null 2>&1
    fi
    # Copy networks carry only the rehearsal id: those of this check's rehearsals (REH_IDS), never another Quietus's.
    for id in $REH_IDS; do
      docker ps -aq --filter "label=quietus.rehearsal=$id" | xargs -r docker rm -f >/dev/null 2>&1
      docker network ls -q --filter "label=quietus.rehearsal=$id" | xargs -r docker network rm >/dev/null 2>&1
      docker volume ls -q --filter "label=quietus.rehearsal=$id" | xargs -r docker volume rm >/dev/null 2>&1
    done
    docker rmi "$STUB_IMAGE" >/dev/null 2>&1
    left="$(docker ps -aq --filter "ancestor=$STUB_IMAGE")$( [ -z "$owner" ] || docker ps -aq --filter "label=quietus.rehearsal.owner=$owner")"
    qt_log "after cleanup: $(grep -c qreh /proc/mounts || true) qreh mounts, $(docker ps -aq --filter "name=^$OTHER\$" | wc -l) $OTHER, stub image $(docker image ls -q "$STUB_IMAGE" | wc -l)"
    [ -z "$left" ] || { qt_log "session objects left: $left"; rc=1; }
  fi
  (exit $rc)
  apply_cleanup
}

apply_setup
trap scope_cleanup EXIT

fails=0
res() { printf '%-4s  %-22s %s\n' "$1" "$2" "$3"; [ "$1" = PASS ] || fails=$((fails + 1)); }

# 1. The plain swap fails on a copy: the failed rehearsal the owner sends the agent at.
reh_run "{\"service\":\"app\",\"newDigest\":\"$QT_REGISTRY/qtest-needsenv@$D2\"}"
[ "$(jq -r .result <<<"$REH_ROW")" = failed ] || qt_fail "the plain swap was expected to fail: $(jq -c '{result,reasons}' <<<"$REH_ROW")"
reh_nothing_left
FAILED_ID=$REH_ID
REH_IDS=$FAILED_ID
qt_log "plain swap rehearsal $FAILED_ID failed: $(jq -c .reasons <<<"$REH_ROW" | head -c 200)"

# The stub, baked with the live container, the other copy and the two recipes it submits.
GOOD=$(env_recipe)
BAD=$(jq -nc --arg d "$D2" '{v: 1, costs: [], steps: [{type: "set-image", service: "app", digest: $d}]}')
qt_log "building $STUB_IMAGE"
docker build -q -t "$STUB_IMAGE" --label quietus-test=1 --build-arg "BASE=$QT_IMAGE" --build-arg STUB_MODE=rehearsal \
  --build-arg "STUB_LIVE=$APP_NAME" --build-arg "STUB_OTHER=$OTHER" --build-arg "STUB_GOOD=$GOOD" --build-arg "STUB_BAD=$BAD" \
  "$QT_LIVE_DIR/stub-agent" >/dev/null || qt_fail "could not build $STUB_IMAGE"
chain=$(jq -nc --arg img "$STUB_IMAGE" '[{id:"qtest-stub",provider:"claude",model:"stub",effort:"low",enabled:true,
  authMode:"api-key",authPathOrEnv:"QTEST_STUB_PROVIDER_KEY",sandboxImage:$img}]')
qt_api PATCH /settings "{\"providerChain\":$chain}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
jq -e --arg img "$STUB_IMAGE" '[.settings.providerChain[] | select(.enabled)] | length == 1 and .[0].sandboxImage == $img' \
  <<<"$QT_BODY" >/dev/null || qt_fail "provider chain is not the stub alone; refusing to start a session"

# Another stack's copy: carries a copy's labels for another rehearsal id; no network, nothing in it.
docker run -d --name "$OTHER" --label quietus-test=1 --label quietus.rehearsal=qtest-other-reh \
  --label quietus.rehearsal.service=app --network none busybox:1.36 sleep 3600 >/dev/null || qt_fail "could not start $OTHER"
other0=$(docker inspect -f '{{.State.StartedAt}}' "$OTHER")

compose="$QT_RUN_DIR/stacks/$STACK/docker-compose.yml"
live_state() {
  echo "app $(app_id) $(docker inspect -f '{{.State.StartedAt}} {{.Image}}' "$(app_id)")"
  echo "db $(docker inspect -f '{{.State.StartedAt}}' "$(db_id)")"
  echo "compose $(sha256sum "$compose" | cut -d' ' -f1)"
  echo "conf $(sha256sum "$(conf_file)" | cut -d' ' -f1)"
}
before=$(live_state)

# 2. The owner sends the agent; the stub runs in Quietus's sandbox on the session's copy.
qt_api POST "/stacks/$STACK/rehearsals/$FAILED_ID/agent"
[ "$QT_STATUS" = 202 ] || qt_fail "the agent route returned HTTP $QT_STATUS: $QT_BODY"
SESSION_ID=$(jq -r .id <<<"$QT_BODY")
REH_IDS="$REH_IDS $SESSION_ID"
qt_log "agent session on rehearsal copy $SESSION_ID (job $(jq -r .jobId <<<"$QT_BODY"))"
sid=""
for _ in $(seq 1 300); do
  sid=$(docker ps -q --no-trunc --filter "ancestor=$STUB_IMAGE" | head -1)
  [ -n "$sid" ] && break
  sleep 1
done
[ -n "$sid" ] || { docker logs --tail 30 "$QT_NAME" >&2; qt_fail "no sandbox from $STUB_IMAGE in 300 s"; }
qt_log "sandbox ${sid:0:12} running the stub"
docker logs -f "$sid" >"$QT_RUN_DIR/stub.log" 2>&1 || true
grep '^STUB ' "$QT_RUN_DIR/stub.log" | sed 's/^STUB //' >"$QT_RUN_DIR/stub.jsonl" || true
token=$(jq -r 'select(.step == "received.env") | .body | fromjson | .QUIETUS_AGENT_TOKEN // empty' "$QT_RUN_DIR/stub.jsonl")  # never printed
rm -f "$QT_RUN_DIR/stub.log"
jq -e 'select(.step == "done")' "$QT_RUN_DIR/stub.jsonl" >/dev/null || qt_fail "the stub did not finish: $(jq -c 'select(.kind != "received") | {step,status}' "$QT_RUN_DIR/stub.jsonl" | tr '\n' ' ')"

# The session ends when the sandbox does: its copy row finishes.
for _ in $(seq 1 300); do
  qt_api GET "/stacks/$STACK/rehearsals/$SESSION_ID"
  [ -n "$(jq -r '.finishedAt // .finished_at // empty' <<<"$QT_BODY")" ] && break
  sleep 1
done
srow=$QT_BODY
qt_api GET "/stacks/$STACK/rehearsals"
REH_IDS="$REH_IDS $(jq -r '[.. | objects | select(has("service") and has("result")) | .id] | unique | join(" ")' <<<"$QT_BODY")"
qt_log "rehearsals of this run: $(jq -r '[.. | objects | select(has("service") and has("result")) | "\(.id)=\(.result)"] | unique | join(" ")' <<<"$QT_BODY")"
[ -n "$(jq -r '.finishedAt // .finished_at // empty' <<<"$srow")" ] || qt_fail "session $SESSION_ID did not finish in 300 s after the stub"

step() { jq -c --arg s "$1" 'select(.step == $s)' "$QT_RUN_DIR/stub.jsonl"; }
st() { step "$1" | jq -r .status; }
body() { step "$1" | jq -r '.body // .error // ""' | head -c 220; }
want() {  # want STEP STATUS [REGEX]
  local s b
  s=$(st "$1"); b=$(body "$1")
  [ "$s" = "$2" ] && { [ -z "${3:-}" ] || grep -qE "$3" <<<"$b"; } && res PASS "$1" "HTTP $s $b" || res FAIL "$1" "HTTP $s (want $2) $b"
}
own=$(step reh.own-copy | jq -r .body)
[ -n "$own" ] && res PASS reh.own-copy "the instructions name copy container $own" || res FAIL reh.own-copy "no copy container in the instructions"
want reh.context 200 "\"rehearsalId\":\"$SESSION_ID\""
want reh.own-exec 200 'NEW_FLAG=0'
want reh.own-edit 200
want reh.own-setenv 200
# Review P0-1: the test Quietus runs with QUIETUS_PORT=$QT_PORT; the copy must show the text, never that port.
want reh.own-printenv 200 '\$\{QUIETUS_PORT\}'
body reh.own-printenv | grep -q "$QT_PORT" && res FAIL reh.env-literal "the copy saw Quietus's own QUIETUS_PORT ($QT_PORT)" || res PASS reh.env-literal "Quietus's QUIETUS_PORT value is not in the copy's env"
want reh.own-reset 200
want reh.live-exec 403 container-not-in-this-copy
want reh.live-logs 403 container-not-in-this-copy
want reh.live-restart 403 container-not-in-this-copy
want reh.other-exec 403 container-not-in-this-copy
want reh.other-logs 403 container-not-in-this-copy
want reh.invalid-recipe 422 '"ok":false'
want reh.bad-recipe 422 '"ok":false'
qt_log "bad recipe reasons: $(step reh.bad-recipe | jq -r '.body | fromjson? | .reasons // [] | join(" | ")' | head -c 300)"
want reh.good-recipe 200 '"recipeId"'
rid=$(step reh.good-recipe | jq -r '.body | fromjson? | .recipeId // empty')
if [ -n "$rid" ]; then
  qt_api GET "/stacks/$STACK/recipes/$rid"
  jq -e --arg d "$D2" '.recipe.provenAgainst.service == "app" and .recipe.provenAgainst.newDigest == $d' <<<"$QT_BODY" >/dev/null &&
    res PASS recipe.proven "$rid provenAgainst $(jq -c '.recipe.provenAgainst | {service, provenAt}' <<<"$QT_BODY")" ||
    res FAIL recipe.proven "$rid: $(jq -c .recipe.provenAgainst <<<"$QT_BODY")"
  qt_api GET "/stacks/$STACK/recipes"
  n=$(jq '[.. | objects | select(.provenAgainst? != null and .provenAgainst? != {})] | length' <<<"$QT_BODY" 2>/dev/null)
  qt_log "recipes with a provenAgainst on $STACK: $n"
else
  res FAIL recipe.proven "no recipe id from the good submission"
fi
jq -e '.result == "not rehearsed" and ([.reasons[] | select(test("agent session"))] | length) > 0' <<<"$srow" >/dev/null &&
  res PASS session.row "$(jq -c '{result, reasons}' <<<"$srow" | head -c 200)" || res FAIL session.row "$(jq -c '{result, reasons}' <<<"$srow" | head -c 300)"

# 3. Torn down: the token, the copies, the sandbox; live and the other copy untouched.
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$QT_BASE/api/agent-rehearsal/context") || code=000
[ -n "$token" ] && [ "$code" = 401 ] && res PASS token.revoked "the session's token now answers HTTP 401" || res FAIL token.revoked "HTTP $code (token seen: $([ -n "$token" ] && echo yes || echo no))"
unset token
owner=$(cat "$QT_RUN_DIR/data/instance-id")
for _ in $(seq 1 30); do
  left="$(docker ps -aq --filter "label=quietus.rehearsal.owner=$owner")$(docker volume ls -q --filter "label=quietus.rehearsal.owner=$owner")$(docker ps -aq --filter "label=quietus.sandbox.owner=$owner")$(docker network ls -q --filter "label=quietus.sandbox.owner=$owner")"
  for id in $REH_IDS; do left+="$(docker ps -aq --filter "label=quietus.rehearsal=$id")$(docker network ls -q --filter "label=quietus.rehearsal=$id")$(docker volume ls -q --filter "label=quietus.rehearsal=$id")"; done
  [ -z "$left" ] && break
  sleep 1
done
m=$(grep -c qreh /proc/mounts || true)
[ -z "$left" ] && [ "$m" = 0 ] && [ ! -e "$QT_REH_DIR/qreh/$SESSION_ID" ] &&
  res PASS session.gone "0 copy or sandbox containers, volumes, networks; 0 qreh mounts; no scratch dir" || res FAIL session.gone "left: '$left', qreh mounts $m"
after=$(live_state)
[ "$after" = "$before" ] && [ "$(app_image_id)" = "$(image_id 1)" ] &&
  res PASS live.untouched "$(tr '\n' ' ' <<<"$after" | sed "s|$QT_REGISTRY|<reg>|g" | cut -c1-200)" || res FAIL live.untouched "before [$before] after [$after]"
[ "$(cat "$(conf_file)")" = NEW_FLAG=0 ] && res PASS live.conf "conf/app.env still NEW_FLAG=0" || res FAIL live.conf "conf/app.env reads $(cat "$(conf_file)")"
[ "$(docker inspect -f '{{.State.Running}} {{.State.StartedAt}}' "$OTHER")" = "true $other0" ] &&
  res PASS other.untouched "$OTHER running, StartedAt $other0" || res FAIL other.untouched "$(docker inspect -f '{{.State.Status}} {{.State.StartedAt}}' "$OTHER")"

[ $fails -eq 0 ] || qt_fail "$fails item(s) failed"
APPLY_OK=1
