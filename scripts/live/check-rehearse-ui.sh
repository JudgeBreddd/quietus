#!/usr/bin/env bash
# Live check (C01 branch 6): the Rehearse button, result badge and report drawer in StacksView, in a real browser
# (T04 method: playwright-core and the Chromium already in the Playwright cache; no browser, no pass).
# 1. Fixture qtest-recipe up; a custom-watcher webhook gives web a pending update with the registry digest.
# 2. ui-rehearse.mjs at 1440 px: Rehearse, the badge runs then reads "Rehearsal passed[ with notes] · same image" (neutral: the
#    fixture compares its image with itself), the drawer shows mounts, one image format,
#    services and the log; at 390 px the badge and drawer again (fits, no sideways scroll). Screenshots in OUT.
# 3. Live StartedAt unchanged; nothing labelled with the rehearsal is left. The drawer's old is the live digest.
# 4. A draft recipe holds the update: the click is refused 409, pendingUpdate.recipeHold carries the reason and way out,
#    and the row's hold badge shows both at 1440 and 390 px.
# QT_PLAYWRIGHT: path of an installed playwright-core package (default: this repo's node_modules).
# OUT: where the screenshots go (default the run folder; removed with it unless QT_KEEP).
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
STACK=qtest-recipe

started_at() {
  local svc
  for svc in web app; do echo "$svc $(docker inspect -f '{{.State.StartedAt}}' "$(qt_container "$STACK" "$svc")")"; done
}

ui_cleanup() {
  local rc=$? id
  set +e
  if [ -z "${QT_KEEP:-}" ] && [ -n "$QT_RUN_DIR" ]; then
    qt_api GET "/stacks/$STACK/rehearsals"
    for id in $(jq -r '.rehearsals[]?.id' <<<"$QT_BODY" 2>/dev/null); do
      docker ps -aq --filter "label=quietus.rehearsal=$id" | xargs -r docker rm -f >/dev/null
      docker network ls -q --filter "label=quietus.rehearsal=$id" | xargs -r docker network rm >/dev/null
      docker volume ls -q --filter "label=quietus.rehearsal=$id" | xargs -r docker volume rm >/dev/null
    done
  fi
  (exit $rc)
  qt_cleanup
}

mkdir -p "$QT_REH_DIR"
[ -z "$(ls -A "$QT_REH_DIR")" ] || qt_fail "rehearsal dir $QT_REH_DIR is not fresh"
QT_RUN_ARGS=(-v "$QT_REH_DIR:$QT_REH_DIR")
qt_registry nginx:alpine busybox:1.36
qt_start "$STACK"
trap ui_cleanup EXIT
qt_admin
qt_api POST /stacks/sync
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
qt_wait_health "$(qt_container "$STACK" web)" healthy 90
qt_wait_health "$(qt_container "$STACK" app)" running 30
qt_api POST /stacks/sync
secret="qtest-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
qt_api PATCH /settings "{\"rehearsalDir\":\"$QT_REH_DIR\",\"rehearsalFastfailS\":30,\"rehearsalCopyMaxMb\":0,\"rehearsalSubnetPool\":\"10.213.0.0/16\",\"watcherWebhookSecret\":\"$secret\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS: $QT_BODY"

digest=$(reh_digest nginx:alpine)
[ -n "$digest" ] || qt_fail "no registry digest for nginx:alpine"
web=$(docker inspect -f '{{.Name}}' "$(qt_container "$STACK" web)")
web=${web#/}
code=$(curl -sS -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H @- \
  -d "{\"container\":\"$web\",\"image\":\"$QT_REGISTRY/nginx\",\"currentTag\":\"alpine\",\"newTag\":\"alpine\",\"digest\":\"${digest#*@}\"}" \
  "$QT_BASE/api/webhooks/watcher/custom" <<<"X-Quietus-Secret: $secret")  # header on stdin: not in ps
[ "$code" = 200 ] || qt_fail "watcher webhook returned HTTP $code"
qt_api GET /stacks
jq -e --arg s "$STACK" '.stacks[] | select(.name == $s) | .pendingUpdate.digest' <<<"$QT_BODY" >/dev/null || qt_fail "no pending update with a digest on $STACK"
qt_log "pending update on $web with ${digest#*@}"

before=$(started_at)
OUT=${OUT:-$QT_RUN_DIR/shots}
mkdir -p "$OUT"
# TMPDIR=/tmp for Chromium only: a long TMPDIR overflows its singleton socket path (108 bytes) and it aborts.
TMPDIR=/tmp QT_BASE=$QT_BASE QT_COOKIES=$QT_COOKIES STACK=$STACK OUT=$OUT node "$(dirname "$0")/ui-rehearse.mjs" || qt_fail "browser check failed"

qt_api GET "/stacks/$STACK/rehearsals"
REH_ID=$(jq -r '.rehearsals[0].id' <<<"$QT_BODY")
[ "$(jq '.rehearsals | length' <<<"$QT_BODY")" = 1 ] || qt_fail "expected exactly one rehearsal, got $(jq '.rehearsals | length' <<<"$QT_BODY")"
qt_log "rehearsal $REH_ID: $(jq -c '.rehearsals[0] | {result, newDigest}' <<<"$QT_BODY")"
after=$(started_at)
[ "$after" = "$before" ] || qt_fail "a live container restarted: before [$before] after [$after]"
reh_nothing_left
qt_log "live StartedAt equal: $(tr '\n' ' ' <<<"$after"); nothing left; screenshots in $OUT"

# 4. A draft recipe (never rehearsed) holds the update: the click is refused and the row shows why and the way out.
qt_api POST "/stacks/$STACK/recipes" '{"v":1,"costs":[],"steps":[{"type":"exec","service":"web","cmd":["true"]}]}'
[ "$QT_STATUS" = 201 ] || qt_fail "save draft recipe returned HTTP $QT_STATUS: $QT_BODY"
qt_api POST "/stacks/$STACK/update" '{"serviceName":"web","newTag":"alpine","force":true}'
[ "$QT_STATUS" = 409 ] || qt_fail "the click on a draft recipe returned HTTP $QT_STATUS, not 409: $QT_BODY"
qt_api GET /stacks
hold=$(jq -c --arg s "$STACK" '.stacks[] | select(.name == $s) | .pendingUpdate.recipeHold' <<<"$QT_BODY")
jq -e '.reason and (.wayOut | index("delete"))' <<<"$hold" >/dev/null || qt_fail "no recipeHold with a way out in the API: $hold"
qt_log "held: $hold"
TMPDIR=/tmp HOLD=1 QT_BASE=$QT_BASE QT_COOKIES=$QT_COOKIES STACK=$STACK OUT=$OUT node "$(dirname "$0")/ui-rehearse.mjs" || qt_fail "browser hold check failed"
[ "$(started_at)" = "$before" ] || qt_fail "a live container restarted on the refused click"
qt_log "PASS"
